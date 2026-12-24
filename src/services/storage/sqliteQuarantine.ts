/**
 * Corruption handling for shared SQLite files (#702).
 *
 * Several server processes share one data dir (one server per MCP client), so
 * a DB another process has open must never be deleted, and a lock is not
 * corruption. Measured on Node 24 (node:sqlite): a lock surfaces as errcode 5
 * (SQLITE_BUSY, "database is locked"); real damage as 11 (SQLITE_CORRUPT,
 * "database disk image is malformed") or 26 (SQLITE_NOTADB, "file is not a
 * database"). Only the latter two, or an integrity_check result other than
 * "ok", count as corruption.
 *
 * A corrupt DB is quarantined without deleting anything, and without touching
 * any of its files until exclusivity is proven:
 *  1. take the quarantine lock `<db>.quarantine-lock` (store constructors
 *     treat a held lock as "not available now"). It is fileLock's (#729), so
 *     it names its holder: a lock whose holder died (a crash mid-quarantine)
 *     is reclaimed at once, one nobody can be identified from (an empty
 *     pre-#729 lock) once it is 30 s old, and a live holder's is honoured;
 *     only fileLock's 10-minute ceiling (Windows pid reuse) overrides that;
 *  2. take an exclusive SQLite lock (locking_mode=EXCLUSIVE + BEGIN EXCLUSIVE)
 *     and keep holding it; if another connection has the DB open this fails
 *     and nothing has been touched (on Linux a held file CAN be renamed, so the
 *     order matters: moving a live DB's -wal strands every committed frame);
 *  3. while holding it, COPY the DB, -wal and -shm to `<db>.corrupt-<ts>`;
 *  4. roll back and close the probe (its close may checkpoint and delete the
 *     side files, which is why the copy comes first);
 *  5. rename whatever remains to `<db>.corrupt-<ts>.post-close`, so a fresh DB
 *     can take the path.
 * A file SQLite cannot lock at all (NOTADB) is one no other connection can be
 * using, so step 2 is skipped for it. Windows refuses to rename a file any
 * handle holds (measured: EBUSY), which is why the rename is after the close.
 */
import { DatabaseSync } from 'node:sqlite';
import fs from 'fs';
import path from 'path';
import { BUSY_TIMEOUT_MS } from './sqliteSchema.js';
import { isFileLockHeld, tryWithFileLock, type FileLockOptions } from '../fileLock.js';
import { log, logWarn } from '../logger.js';

const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;
const SIDE_FILES = ['-wal', '-shm'];

/** True only for SQLITE_CORRUPT / SQLITE_NOTADB (primary code, so extended codes count). */
export function isSqliteCorruption(err: unknown): boolean {
  const code = (err as { errcode?: unknown } | null)?.errcode;
  return typeof code === 'number' && [SQLITE_CORRUPT, SQLITE_NOTADB].includes(code & 0xff);
}

/** The lock file a quarantine holds; while a live holder has it, the DB is "not available now". */
export const quarantineLockPath = (dbPath: string): string => `${dbPath}.quarantine-lock`;

/**
 * fileLock's 'catalog' rules (#729): a dead local holder at once, an
 * unidentifiable one after 30 s, a live one only past the 10-minute ceiling. A
 * quarantine holds the lock for at most its busy_timeout plus three file
 * copies, so a live holder is never robbed in practice.
 */
const QUARANTINE_LOCK: FileLockOptions = {
  policy: 'catalog',
  // Fires for any lock older than the ceiling, so also for a crash's lock found
  // after a restart, not only for a live holder robbed past the ceiling.
  onCeilingBreak: () => log('WARN', '[sqlite] reclaimed a quarantine lock older than the 10-minute ceiling: its holder crashed, or ran past the ceiling (#729)'),
};

/**
 * Is a quarantine of `dbPath` in progress? True only while a live process
 * holds its quarantine lock; a lock a crash left behind is reclaimed and does
 * not count (#729).
 */
export function quarantineInProgress(dbPath: string): boolean {
  return isFileLockHeld(quarantineLockPath(dbPath), QUARANTINE_LOCK);
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * Copy a corrupt DB aside and move it out of the way, never deleting anything
 * and touching no file of the DB until an exclusive lock proves no other
 * connection has it open. Throws, with every file of the DB where it was, if
 * a live process holds the quarantine lock or another connection has the DB
 * open. A quarantine lock a crashed process left behind is reclaimed (#729).
 * @returns The path of the copy taken under the lock.
 */
export function quarantineCorruptDatabase(dbPath: string, opts: { busyTimeoutMs?: number; now?: Date } = {}): string {
  const name = path.basename(dbPath);
  const lockPath = quarantineLockPath(dbPath);
  const held = tryWithFileLock(lockPath, () => quarantineHolding(dbPath, opts), `${name} quarantine`, QUARANTINE_LOCK);
  if (!held.acquired) {
    throw new Error(`${name} is corrupt but ${path.basename(lockPath)} is held by a live process; not quarantining it`);
  }
  return held.value;
}

/** quarantineCorruptDatabase's work, run while holding the quarantine lock. */
function quarantineHolding(dbPath: string, opts: { busyTimeoutMs?: number; now?: Date }): string {
  const name = path.basename(dbPath);
  if (!fs.existsSync(dbPath)) throw new Error(`${name} disappeared before it could be quarantined`);
  const target = `${dbPath}.corrupt-${(opts.now ?? new Date()).toISOString().replace(/[:.]/g, '-')}`;

  const probe = new DatabaseSync(dbPath);
  try {
    probe.exec(`PRAGMA busy_timeout = ${opts.busyTimeoutMs ?? BUSY_TIMEOUT_MS}`);
    probe.exec('PRAGMA locking_mode = EXCLUSIVE');
    let locked = false;
    try {
      probe.exec('BEGIN EXCLUSIVE');
      locked = true;
    } catch (err) {
      if (!isSqliteCorruption(err)) {
        throw new Error(`${name} is corrupt but another connection has it open (${message(err)}); not quarantining it`);
      }
    }
    // Snapshot while holding the lock: nothing else can write now.
    for (const suffix of ['', ...SIDE_FILES]) {
      if (fs.existsSync(dbPath + suffix)) fs.copyFileSync(dbPath + suffix, target + suffix);
    }
    if (locked) probe.exec('ROLLBACK');
  } finally {
    probe.close();
  }

  // Move the remainder out of the way so a fresh DB can take the path. Side
  // files first (a stale -wal beside a fresh DB could be replayed into it);
  // if the DB itself will not move, put them back.
  const remainder = `${target}.post-close`;
  const moved: Array<[string, string]> = [];
  try {
    for (const suffix of [...SIDE_FILES, '']) {
      if (!fs.existsSync(dbPath + suffix)) continue;
      fs.renameSync(dbPath + suffix, remainder + suffix);
      moved.push([dbPath + suffix, remainder + suffix]);
    }
  } catch (err) {
    for (const [from, to] of moved.reverse()) {
      try { fs.renameSync(to, from); } catch { /* reported below; nothing is deleted either way */ }
    }
    throw new Error(`copied ${name} to ${path.basename(target)} but could not move it aside (${message(err)}); nothing was deleted`);
  }
  logWarn(`[sqlite] quarantined corrupt ${name}: copy ${path.basename(target)}, original ${path.basename(remainder)}`);
  return target;
}
