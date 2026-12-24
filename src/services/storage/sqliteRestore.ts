/**
 * Restore (or reset) the live sqlite catalog DB in place, from a staged copy
 * (#759). The one primitive behind POST /sqlite/restore, POST /sqlite/reset
 * and AdminPanel.restoreBackup for an index.db zip.
 *
 * The dashboard restore used to copy the backup file over index.db. Every open
 * handle on the DB (this process's cached stores, #705, and every other server
 * sharing it) kept the old -wal: on Windows it overlaid the restored file, so
 * the restore never landed; on Linux the next write went into an unlinked -wal
 * and was lost. Nothing dropped the loaded catalog or moved the change signal
 * (#683), and the restore wound every id's revision back (design_668 §5.1).
 *
 * Order (Morpheus R6 on #825):
 *  1. Stage: `snapshotSqliteDb(source, staging)` (integrity-checked, folds in a
 *     raw-copy backup's -wal, never opens the backup read-write); reset stages
 *     an empty catalog. Staging is opened through SqliteStore, so an older
 *     backup is migrated in staging, never in the live DB. A backup stamped by
 *     a newer schema than this build is refused.
 *  2. Safety copy: `snapshotSqliteDb(live, safetyPath)`.
 *  3. Marks: per id, the max revision over active, archive,
 *     instruction_revision_hwm and history, read from the live DB in one read
 *     transaction, including ids the restore removes.
 *  4. Bake into staging: raiseSqliteHighWater for every mark (high-water never
 *     goes down, as the JSON restore), then a fresh index_version token.
 *  5. Publish: `await backup(staging, live)`, one step under the destination
 *     lock, so the restored rows, the carried marks and the new token become
 *     visible together to every connection. Never a file copy. A busy live DB
 *     rejects it at once, so steps 3-5 repeat with backoff for about
 *     `publishBudgetMs` (R7, publishWithRetry), then refuse with
 *     CatalogBusyError and change nothing.
 *  6. invalidate() this process's catalog. Open handles are left open: the
 *     page-level publish goes through SQLite locking, and closing shared
 *     handles under in-flight requests is a hazard.
 *
 * Residual window (accepted, R6/R7): a write committed between step 3 and the
 * publish lock of the same attempt is overwritten, and its revision number can
 * be reissued. It lasts milliseconds, inside an operator action that already
 * discards every write after its safety copy; closing it would need an
 * ATTACH-and-copy of every table under one BEGIN IMMEDIATE.
 *
 * `backup` was added to node:sqlite in Node 22.16.0. Without it the restore
 * refuses; it never falls back to the file copy, which is the bug.
 */
import fs from 'fs';
import path from 'path';
import * as nodeSqlite from 'node:sqlite';
import { DatabaseSync } from 'node:sqlite';
import { snapshotSqliteDb } from './sqliteSnapshot.js';
import { openSqliteReadOnly } from './sqliteReadOnly.js';
import { SqliteStore } from './sqliteStore.js';
import { SCHEMA_VERSION, BUSY_TIMEOUT_MS } from './sqliteSchema.js';
import { raiseSqliteHighWater } from './sqliteCasWrite.js';
import { INDEX_VERSION_KEY, mintVersionToken } from '../indexVersionSignal.js';
import { invalidate } from '../indexContext.js';
import { logAudit } from '../auditLog.js';
import { log } from '../logger.js';

export interface SqliteRestoreRequest {
  /** The live catalog DB. */
  livePath: string;
  /** The DB to restore from, or null for a reset (an empty catalog). */
  sourcePath: string | null;
  /** Where the pre-restore snapshot of the live DB goes (2a/2b). */
  safetyPath: string;
  /** Directory for the staged copy, deleted when done. */
  stagingDir: string;
  /** Audited as given, failures as `<auditAction>_failed`; names the operation in a refusal. */
  auditAction: SqliteRestoreAction;
  /** Audit ids: the backup name, or nothing for a reset. */
  auditIds?: string[];
  /**
   * How long the publish may retry a busy live DB, from its first attempt (R7). Default BUSY_TIMEOUT_MS.
   * Checked between attempts: an attempt already under way when it runs out finishes first, so a
   * refusal can come up to one attempt after it (measured: 643 ms against a 400 ms budget).
   */
  publishBudgetMs?: number;
}

export type SqliteRestoreAction = 'sqlite/restore' | 'sqlite/reset';

export interface SqliteRestoreResult {
  preRestoreSnapshot: string | null;
  idsCarried: number;
  previousToken: string | null;
  newToken: string;
  /** Publish attempts it took (R7). */
  attempts: number;
}

const MARK_SOURCES = [
  'SELECT id AS i, content_revision AS r FROM instructions',
  'SELECT id AS i, content_revision AS r FROM instructions_archive',
  'SELECT instruction_id AS i, max_revision AS r FROM instruction_revision_hwm',
  'SELECT instruction_id AS i, MAX(revision) AS r FROM instruction_revisions GROUP BY instruction_id',
];

/** Refuse before anything is written when this Node has no node:sqlite backup. */
export function assertSqliteBackupAvailable(): void {
  if (typeof nodeSqlite.backup !== 'function') {
    throw new Error(`restoring or resetting the sqlite catalog needs node:sqlite backup(), added in Node 22.16.0; this is Node ${process.versions.node}. Nothing was changed. Upgrade Node to 22.16 or later.`);
  }
}

const stamp = (): string => `${new Date().toISOString().replace(/[:.]/g, '').replace('T', '-').slice(0, 15)}-${Math.random().toString(36).slice(2, 6)}`;

/** The schema version stamped in `dbPath`, or undefined when it has none. */
function stampedSchema(dbPath: string): string | undefined {
  const db = openSqliteReadOnly(dbPath);
  try {
    return (db.prepare("SELECT value FROM metadata WHERE key = 'schema_version'").get() as { value?: string } | undefined)?.value;
  } catch { return undefined; /* no metadata table: a pre-stamp DB, migrated in staging */ } finally { db.close(); }
}

/** Step 1: a staged catalog DB at the current schema (empty when `sourcePath` is null). */
function stage(sourcePath: string | null, staging: string): void {
  if (sourcePath) {
    snapshotSqliteDb(sourcePath, staging);
    const stamped = stampedSchema(staging);
    if (stamped !== undefined && Number(stamped) > Number(SCHEMA_VERSION)) {
      throw new Error(`the backup ${sourcePath} is at catalog schema ${stamped}, newer than this build's ${SCHEMA_VERSION}. Nothing was changed. Restore it with the build that wrote it.`);
    }
  }
  new SqliteStore(staging).close();
}

/** Step 3: every id's highest revision in the live DB, and its current token. */
function readMarks(livePath: string): { marks: Map<string, number>; token: string | null } {
  const marks = new Map<string, number>();
  let token: string | null = null;
  if (!fs.existsSync(livePath)) return { marks, token };
  const db = openSqliteReadOnly(livePath);
  try {
    db.exec('BEGIN');
    for (const sql of MARK_SOURCES) {
      try {
        for (const row of db.prepare(sql).all() as Array<{ i: string; r: number | null }>) {
          marks.set(row.i, Math.max(marks.get(row.i) ?? 0, Number(row.r ?? 1)));
        }
      } catch { /* table absent in an older live DB */ }
    }
    try { token = (db.prepare('SELECT value FROM metadata WHERE key = ?').get(INDEX_VERSION_KEY) as { value?: string } | undefined)?.value ?? null; } catch { /* no metadata */ }
    db.exec('COMMIT');
  } finally { db.close(); }
  return { marks, token };
}

/** Step 4: carry the marks and a fresh token into staging, in one transaction. */
function bake(staging: string, marks: Map<string, number>): string {
  const token = mintVersionToken();
  const db = new DatabaseSync(staging);
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}; BEGIN IMMEDIATE`);
    try {
      for (const [id, revision] of marks) raiseSqliteHighWater(db, id, revision);
      db.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)').run(INDEX_VERSION_KEY, token);
      db.exec('COMMIT');
    } catch (err) { db.exec('ROLLBACK'); throw err; }
  } finally { db.close(); }
  return token;
}

/**
 * The publish could not take the live DB's write lock within the budget
 * (Morpheus R7). Nothing was published: the live DB is unchanged, and the
 * safety copy taken before the first attempt is kept.
 */
export class CatalogBusyError extends Error {
  readonly code = 'catalog_busy';
  constructor(action: SqliteRestoreAction, readonly attempts: number, readonly elapsedMs: number, readonly preRestoreSnapshot: string | null, readonly lastError?: string) {
    const [Op, op] = action === 'sqlite/reset' ? ['Reset', 'reset'] : ['Restore', 'restore'];
    // #867 S9: every rejection is retried as if it were the lock. A lock rejects
    // with node:sqlite's "not an error" (never shown, #759 R7); anything else is
    // named, since it is then the real cause and waiting will not fix it.
    super(`${Op} not applied: another connection held the catalog's write lock for ${elapsedMs} ms across ${attempts} attempts${lastError ? ` (last error: ${lastError}; that is not a lock, so fix it before retrying)` : ''}. The live catalog is unchanged. The pre-${op} safety copy is at ${preRestoreSnapshot ?? '(none: there was no live catalog to copy)'}. Retry when writes are quiet.`);
  }
}

/** A publish may make this many attempts, whatever the budget (R7). */
export const MAX_PUBLISH_ATTEMPTS = 16;
/**
 * Wait before attempt k+2: min(500, 25 * 2^k) ms, +/-20% jitter (R7). `jitter`
 * is in [0, 1); 0 gives the shortest wait. Exported so the R7 rows derive their
 * attempt bound from this schedule instead of restating it.
 */
export const publishBackoffMs = (k: number, jitter: number = Math.random()): number => Math.min(500, 25 * 2 ** k) * (0.8 + 0.4 * jitter);

/**
 * Steps 3-5, repeated until one publish lands (R7). node:sqlite backup() does
 * not wait on a busy destination: while another connection holds the live
 * DB's write lock it rejects within milliseconds (ERR_SQLITE_ERROR, errcode 0,
 * "not an error", measured on Node 22 and 24). Every rejection is retried,
 * without inspecting the error; a failure that does not clear only spends the
 * budget. Before every attempt the marks are read again and baked into staging
 * with a new token, so a write committed during the backoff is carried too and
 * the residual window stays one attempt wide. The backup is staged, and the
 * safety copy taken, once.
 */
async function publishWithRetry(req: SqliteRestoreRequest, staging: string, preRestoreSnapshot: string | null): Promise<SqliteRestoreResult> {
  const budgetMs = req.publishBudgetMs ?? BUSY_TIMEOUT_MS;
  const start = Date.now();
  let lastError: string | undefined;
  for (let attempt = 1; ; attempt++) {
    const { marks, token: previousToken } = readMarks(req.livePath);
    const newToken = bake(staging, marks);
    const src = new DatabaseSync(staging);
    try {
      await nodeSqlite.backup(src, req.livePath, { rate: 0x7fffffff });
      return { preRestoreSnapshot, idsCarried: marks.size, previousToken, newToken, attempts: attempt };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err); // retried below until the budget or the attempt cap runs out
      lastError = /not an error/i.test(msg) ? undefined : msg; // the lock's signature (#759 R7)
    } finally { src.close(); }
    const wait = publishBackoffMs(attempt - 1);
    const elapsedMs = Date.now() - start;
    if (attempt >= MAX_PUBLISH_ATTEMPTS || elapsedMs + wait > budgetMs) throw new CatalogBusyError(req.auditAction, attempt, elapsedMs, preRestoreSnapshot, lastError);
    await new Promise(r => setTimeout(r, wait));
  }
}

export async function restoreSqliteCatalog(req: SqliteRestoreRequest): Promise<SqliteRestoreResult> {
  const staging = path.join(req.stagingDir, `restore-staging-${stamp()}.db`);
  const action = req.auditAction;
  try {
    assertSqliteBackupAvailable();
    fs.mkdirSync(req.stagingDir, { recursive: true });
    stage(req.sourcePath, staging);
    let preRestoreSnapshot: string | null = null;
    if (fs.existsSync(req.livePath)) {
      fs.mkdirSync(path.dirname(req.safetyPath), { recursive: true });
      preRestoreSnapshot = snapshotSqliteDb(req.livePath, req.safetyPath).path;
    }
    const result = await publishWithRetry(req, staging, preRestoreSnapshot);
    invalidate();
    logAudit(action, req.auditIds, { ...result }, 'mutation');
    return result;
  } catch (err) {
    const meta = err instanceof CatalogBusyError
      ? { code: err.code, attempts: err.attempts, elapsedMs: err.elapsedMs, preRestoreSnapshot: err.preRestoreSnapshot }
      : { error: err instanceof Error ? err.message : String(err) };
    logAudit(`${action}_failed`, req.auditIds, meta, 'mutation');
    throw err;
  } finally {
    // #867 F007: each file on its own, and never a throw from here: a cleanup
    // failure used to replace the result of a restore already published (and
    // log restore_failed for it). A leftover staging file is harmless.
    for (const f of [staging, `${staging}-wal`, `${staging}-shm`, `${staging}-journal`, `${staging}.partial`]) {
      try { fs.rmSync(f, { force: true }); } catch (err) {
        log('WARN', `[sqlite-restore] could not remove staging file ${f} (${err instanceof Error ? err.message : String(err)}); delete it by hand`);
      }
    }
  }
}
