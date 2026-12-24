/**
 * Shared helper for creating a pre-mutation backup of the catalog before
 * bulk-destructive operations (remove, purgeArchive, groom mode.purgeArchive).
 *
 * Phase E1 of spec 006-archive-lifecycle consolidates three near-identical
 * copies previously inlined in `instructions.remove.ts`,
 * `instructions.archive.ts`, and `instructions.groom.ts`.
 *
 * #867 S1: the backup must hold what the operation is about to delete.
 *  - JSON backend: a zip of the top-level records AND the archived records
 *    (`.archive/<id>.json`); a purge deletes archived records, which the zip
 *    used to leave out. Still history-free (Briggs N3).
 *  - SQLite backend: the catalog is `index.db`, not the instructions dir, so
 *    the backup is a `VACUUM INTO` snapshot in `instructions-<stamp>/index.db`
 *    (the same shape as a sqlite auto-backup, so the dashboard restores it).
 *    It used to zip the instructions dir, which on SQLite holds no records or
 *    stale pre-import copies: measured, a 6-id bulk remove wrote a 0-entry zip
 *    and still reported its path.
 * Every id the live catalog holds (active or archived) is then checked in the
 * written backup; a missing one throws, so the caller aborts the operation.
 */
import fs from 'fs';
import path from 'path';
import AdmZip from 'adm-zip';
import { DatabaseSync } from 'node:sqlite';
import { getRuntimeConfig } from '../config/runtimeConfig';
import { ensureLoaded, getArchivedEntry, getInstructionsDir } from './indexContext';
import { snapshotSqliteDb } from './storage/sqliteSnapshot';
import { openSqliteReadOnly } from './storage/sqliteReadOnly';
import { log } from './logger';

const logWarn = (msg: string): void => log('WARN', msg);

const ARCHIVE = '.archive';

function nextBackupPath(backupsRoot: string, ext: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '').replace('T', '-').slice(0, 15);
  let p = path.join(backupsRoot, `instructions-${stamp}${ext}`);
  let i = 1;
  while (fs.existsSync(p)) p = path.join(backupsRoot, `instructions-${stamp}-${i++}${ext}`);
  return p;
}

/** Zip the top-level records of `dir` and its archived records (`.archive/<id>.json`); no history. */
function writeRecordsZip(dir: string, zipPath: string): void {
  const zip = new AdmZip();
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.json'))) zip.addLocalFile(path.join(dir, f));
  const archiveDir = path.join(dir, ARCHIVE);
  if (fs.existsSync(archiveDir)) {
    for (const f of fs.readdirSync(archiveDir).filter(f => f.endsWith('.json'))) {
      zip.addFile(`${ARCHIVE}/${f}`, fs.readFileSync(path.join(archiveDir, f)));
    }
  }
  zip.writeZip(zipPath);
}

/**
 * Pre-mutation backups stay history-free (Briggs N3), as the JSON zip does:
 * empty the revision and event tables of the snapshot copy (never the live DB)
 * and VACUUM so their pages do not linger in the file. The high-water table
 * stays: it is numbering, not content.
 */
function dropHistory(snapshotPath: string): void {
  const db = new DatabaseSync(snapshotPath);
  try {
    const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(r => r.name));
    for (const t of ['instruction_revisions', 'instruction_revision_events']) if (tables.has(t)) db.exec(`DELETE FROM ${t}`);
    db.exec('VACUUM');
  } finally {
    db.close();
  }
}

/** Ids among `ids` that the sqlite DB at `dbPath` holds, active or archived. */
function sqliteHolds(dbPath: string, ids: string[], db?: DatabaseSync): Set<string> {
  const conn = db ?? openSqliteReadOnly(dbPath);
  try {
    const tables = new Set((conn.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(r => r.name));
    const held = new Set<string>();
    for (const table of ['instructions', 'instructions_archive']) {
      if (!tables.has(table)) continue;
      const stmt = conn.prepare(`SELECT 1 AS x FROM ${table} WHERE id = ?`);
      for (const id of ids) if (stmt.get(id)) held.add(id);
    }
    return held;
  } finally {
    if (!db) conn.close();
  }
}

/** Ids among `ids` that the JSON catalog dir holds, active or archived. */
function jsonDirHolds(dir: string, ids: string[]): Set<string> {
  return new Set(ids.filter(id => fs.existsSync(path.join(dir, `${id}.json`)) || fs.existsSync(path.join(dir, ARCHIVE, `${id}.json`))));
}

/** Ids among `ids` that the backup zip holds, active or archived. */
function zipHolds(zipPath: string, ids: string[]): Set<string> {
  const names = new Set(new AdmZip(zipPath).getEntries().map(e => e.entryName.replace(/\\/g, '/')));
  return new Set(ids.filter(id => names.has(`${id}.json`) || names.has(`${ARCHIVE}/${id}.json`)));
}

/** Unfinished bulk-delete backups older than this were left by a killed process (ms). */
export const STALE_PARTIAL_BACKUP_MS = 60 * 60_000;

/**
 * Remove `instructions-*.partial` folders a killed process left behind (#867
 * review L1). Only ones untouched for {@link STALE_PARTIAL_BACKUP_MS}: a live
 * backup of even a large catalog takes seconds, so an hour-old partial has no
 * writer. Failures are logged and retried by the next backup.
 */
function removeStalePartialBackups(backupsRoot: string, now: number = Date.now()): void {
  let names: string[] = [];
  try { names = fs.readdirSync(backupsRoot); } catch { return; }
  for (const n of names) {
    if (!n.startsWith('instructions-') || !n.endsWith('.partial')) continue;
    const full = path.join(backupsRoot, n);
    try {
      if (now - fs.statSync(full).mtimeMs < STALE_PARTIAL_BACKUP_MS) continue;
      fs.rmSync(full, { recursive: true, force: true });
    } catch (err) { logWarn(`[backup] could not remove the unfinished backup ${full}: ${err instanceof Error ? err.message : String(err)}`); }
  }
}

let afterBackupWritten: ((backupPath: string) => void) | undefined;
/** Test seam (#867 review S6): run after the backup is written and before it is checked. */
export function _setAfterBackupWrittenForTests(fn: ((backupPath: string) => void) | undefined): void { afterBackupWritten = fn; }

function assertHeld(backupPath: string, wanted: Set<string>, held: Set<string>): void {
  const missing = [...wanted].filter(id => !held.has(id));
  if (missing.length) {
    throw new Error(`pre-mutation backup ${backupPath} does not hold ${missing.length} of the ids to be changed (e.g. ${missing.slice(0, 5).join(', ')}); refusing to continue`);
  }
}

/**
 * Create a pre-mutation backup of the catalog (see the file comment).
 *
 * @param ids - The ids the caller is about to delete. Every one the live
 *   catalog holds must be in the backup, or this throws. Omitted: nothing is
 *   checked (callers that do not know the ids up front).
 * @returns The absolute path of the backup (a zip on JSON, a directory holding
 *   `index.db` on SQLite).
 * @throws When the backup cannot be written or does not hold the ids; callers
 *   must then abort and emit a `*_backup_failed` audit entry.
 */
export function backupInstructionsDir(ids?: string[]): string {
  const cfg = getRuntimeConfig();
  const base = getInstructionsDir();
  const backupsRoot = cfg.dashboard.admin.backupsDir;
  fs.mkdirSync(backupsRoot, { recursive: true });
  const wantedIds = [...new Set(ids ?? [])];
  // #867 review B3: what the user's catalog holds, read through the same path the
  // delete uses, so the catalog is prepared (the SQLite import done) before the copy.
  const st = ensureLoaded();
  const catalogHolds = new Set(wantedIds.filter(id => st.byId.has(id) || !!getArchivedEntry(id)));

  if ((cfg.storage?.backend ?? 'json') === 'sqlite') {
    const dbPath = cfg.storage?.sqlitePath;
    if (!dbPath || !fs.existsSync(dbPath)) {
      // Nothing to back up only when there is nothing to delete.
      if (wantedIds.length) throw new Error(`pre-mutation backup: the SQLite catalog ${dbPath ?? '(unset)'} does not exist`);
      const empty = nextBackupPath(backupsRoot, '');
      fs.mkdirSync(empty, { recursive: true });
      return empty;
    }
    const wanted = new Set([...catalogHolds, ...sqliteHolds(dbPath, wantedIds)]);
    removeStalePartialBackups(backupsRoot);
    const dir = nextBackupPath(backupsRoot, '');
    // #867 review L1: written as `<dir>.partial` and renamed when complete, so a process killed
    // mid-copy leaves no folder that looks like a backup (the dashboard lists every folder).
    const partial = `${dir}.partial`;
    fs.rmSync(partial, { recursive: true, force: true });
    fs.mkdirSync(partial, { recursive: true });
    try {
      const snap = snapshotSqliteDb(dbPath, path.join(partial, 'index.db')).path;
      dropHistory(snap);
      fs.renameSync(partial, dir);
    } catch (err) {
      fs.rmSync(partial, { recursive: true, force: true });
      throw err;
    }
    afterBackupWritten?.(dir);
    assertHeld(dir, wanted, sqliteHolds(path.join(dir, 'index.db'), wantedIds));
    return dir;
  }

  if (!fs.existsSync(base)) {
    // Empty source dir: write an empty zip rather than throwing. createZipBackup
    // requires the directory to exist for readdirSync, so synthesize it.
    fs.mkdirSync(base, { recursive: true });
  }
  const wanted = new Set([...catalogHolds, ...jsonDirHolds(base, wantedIds)]);
  const zipPath = nextBackupPath(backupsRoot, '.zip');
  writeRecordsZip(base, zipPath);
  afterBackupWritten?.(zipPath);
  assertHeld(zipPath, wanted, zipHolds(zipPath, wantedIds));
  return zipPath;
}
