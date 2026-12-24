/**
 * The steps of catalog preparation (#867 storage round 3), run by the process
 * that holds the catalog's preparation lock, off the event loop
 * (catalogPreparationWorker.ts) or inline where there is no worker.
 *
 * In order, each skipped when an earlier start already did it:
 *  1. the pre-upgrade snapshot (preUpgradeSnapshot.ts);
 *  2. bootstrap seeding;
 *  3. JSON backend: the loader's one-time record upgrade (contentRevision,
 *     schema 10), which is itself a write and so belongs here, not in the
 *     first read (rule: no write before the preparation is complete);
 *     SQLite backend: opening the DB (its schema upgrade) and the one-time
 *     JSON import (jsonImportOnce.ts);
 *  4. the marker that the catalog is prepared.
 * Any step that throws leaves the marker unwritten, so the next attempt (the
 * next access or the next start) runs the steps again; each is idempotent.
 */
import fs from 'fs';
import path from 'path';
import { ensurePreUpgradeSnapshot, jsonCatalogNeedsUpgrade, jsonFolderHasRecords, markCatalogPrepared, markUpgradeBegun, readPreparedMarker, sqliteState, type PreUpgradeInputs } from './preUpgradeSnapshot';
import { SCHEMA_VERSION as SQLITE_SCHEMA_VERSION } from './sqliteSchema';
import { importJsonOnce, afterJsonImport } from './jsonImportOnce';
import { SqliteStore } from './sqliteStore';
import { PreparationLock } from './preparationLock';
import { preparationLockPath } from './preUpgradeSnapshot';
import { IndexLoader } from '../indexLoader';
import { log } from '../logger';
import { getRuntimeConfig } from '../../config/runtimeConfig';

const migrateOnStart = (): boolean => getRuntimeConfig().storage?.sqliteMigrateOnStart !== false;

/** What the preparing process reports, in this process and to others (progress file). */
export interface PreparationProgress {
  step: 'snapshot' | 'seeding' | 'upgrading records' | 'importing' | 'checking';
  done?: number;
  total?: number;
}

/** Whether every step finished for this catalog on an earlier start (cheap: one small file, and the DB's metadata). */
export function isCatalogPrepared(i: PreUpgradeInputs): boolean {
  if (!readPreparedMarker(i)) return false;
  if (i.backend !== 'sqlite') return true;
  // The DB is the catalog: one that was replaced or removed since is prepared again (the snapshot stays decided).
  let st: ReturnType<typeof sqliteState>;
  try { st = sqliteState(i.sqlitePath); } catch { return false; } // damaged or busy: the steps decide (R4-2)
  return !!st && (st.migrated || !migrateOnStart()) && st.schema === Number(SQLITE_SCHEMA_VERSION);
}

/** SQLite says the file is not a database, or is damaged: no retry will change that. */
function isDamaged(err: unknown): boolean {
  const e = err as { errcode?: number; message?: string };
  return e?.errcode === 26 || e?.errcode === 11 || /file is not a database|malformed|database disk image|corrupt/i.test(String(e?.message ?? ''));
}

/**
 * Why this catalog's own database cannot be used at all, or null (review
 * R4-2): it is damaged, or a newer index-server wrote it. A lock or another
 * passing error is not such a reason; it is thrown and retried.
 */
export function unusableCatalogDb(dbPath: string): string | null {
  let st: ReturnType<typeof sqliteState>;
  try { st = sqliteState(dbPath); } catch (err) {
    if (!isDamaged(err)) throw err;
    return `it cannot be read (${String((err as Error)?.message ?? err).split(/\r?\n/)[0]})`;
  }
  if (st && st.schema !== null && st.schema > Number(SQLITE_SCHEMA_VERSION)) {
    return `a newer index-server wrote it (catalog schema ${st.schema}; this version reads schema ${SQLITE_SCHEMA_VERSION})`;
  }
  return null;
}

/** The catalog's own database cannot be used and the JSON folder holds nothing to serve instead (R4-2). */
export class CatalogDbUnusableError extends Error {
  readonly code = 'catalog_db_unusable';
  constructor(message: string) { super(message); this.name = 'CatalogDbUnusableError'; }
}

/**
 * Stop before the next change when the lock file the caller took was deleted
 * or replaced (Linux and macOS allow deleting an open file; preparationLock.ts).
 */
export function assertPreparationLockHeld(i: PreUpgradeInputs): void {
  if (!i.lockIdentity || PreparationLock.pathStillIs(preparationLockPath(i), i.lockIdentity)) return;
  throw Object.assign(new Error('the catalog\'s preparation lock file was deleted or replaced while this process held it, so another process may be preparing the catalog too; stopped before the next change'), { code: 'lock_lost' });
}

const unusableFix = (i: PreUpgradeInputs): string =>
  `To fix: restore ${i.sqlitePath} from a backup (the dashboard's backups, in ${i.backupsDir}), or run the index-server version that wrote it; then restart`;

/**
 * Run the steps. The caller holds the preparation lock.
 * @returns `readOnlyFallback`: the catalog's database cannot be used; reads are
 *   served from the JSON folder, writes are refused, nothing is marked prepared.
 * @throws When a step fails; nothing is marked prepared.
 */
export function runPreparationSteps(i: PreUpgradeInputs, seed: () => unknown, report: (p: PreparationProgress) => void): { importedRows: number; readOnlyFallback?: string } {
  if (i.backend === 'sqlite') {
    // R4-2: a damaged or newer database is not retried for ever. Nothing is changed: no snapshot, seeding or import.
    const why = unusableCatalogDb(i.sqlitePath);
    if (why) {
      if (!jsonFolderHasRecords(i.instructionsDir)) {
        throw new CatalogDbUnusableError(`The catalog database ${i.sqlitePath} cannot be used: ${why}, and ${i.instructionsDir} holds no JSON entries to serve instead. Nothing was read or written. ${unusableFix(i)}`);
      }
      return { importedRows: 0, readOnlyFallback: `The catalog database ${i.sqlitePath} cannot be used: ${why}. Reads are served read-only from the JSON files in ${i.instructionsDir}, which may be older than the database or lack entries it holds, so results may be incomplete; every write is refused. Nothing was changed. ${unusableFix(i)}.` };
    }
  }
  assertPreparationLockHeld(i);
  report({ step: 'snapshot' });
  // Throws SnapshotUnwritableError when an older catalog needs an upgrade and no snapshot can be written (R3-3).
  const snap = ensurePreUpgradeSnapshot(i, (done, total) => report({ step: 'snapshot', done, total }));
  const snapPath = snap.path ?? snap.existing ?? null;
  const snapMark = { path: snapPath, ...(snap.error ? { error: snap.error } : {}) };
  assertPreparationLockHeld(i);
  if (snapPath) markUpgradeBegun(i, snapPath); // a stop from here on resumes from this snapshot (R3-2)
  report({ step: 'seeding' });
  try { seed(); } catch (err) { log('WARN', `[storage] bootstrap seeding failed (${err instanceof Error ? err.message : String(err)}); the catalog is served without the missing seeds`); }
  let importedRows = 0;
  if (i.backend === 'json') {
    if (jsonCatalogNeedsUpgrade(i.instructionsDir)) {
      report({ step: 'upgrading records' });
      const t0 = Date.now();
      // Writes: the one-time rewrite of older records. In the worker, so "N of M" reaches clients while the loop stays free.
      const r = new IndexLoader(i.instructionsDir, undefined, { onProgress: (done, total) => report({ step: 'upgrading records', done, total }) }).load();
      log('INFO', `[storage] Upgraded the JSON catalog ${i.instructionsDir} to the current record schema (${r.entries.length} entries) in ${Date.now() - t0} ms.`);
    }
  } else {
    report({ step: 'importing' });
    fs.mkdirSync(path.dirname(path.resolve(i.sqlitePath)), { recursive: true });
    const store = new SqliteStore(i.sqlitePath); // opening upgrades an older schema: after the snapshot, under the lock
    try {
      // INDEX_SERVER_SQLITE_MIGRATE_ON_START=0: the import is left to POST /sqlite/migrate, as before.
      if (!migrateOnStart()) { assertPreparationLockHeld(i); markCatalogPrepared(i, new Date(), snapMark); return { importedRows: 0 }; }
      const out = importJsonOnce(store, i.instructionsDir, i.sqlitePath, { onProgress: (done, total) => report({ step: 'importing', done, total }) });
      importedRows = out.result ? out.result.migrated + out.result.archivedMigrated : 0;
    } finally { store.close(); }
  }
  assertPreparationLockHeld(i);
  markCatalogPrepared(i, new Date(), snapMark);
  return { importedRows };
}

/**
 * On a prepared SQLite catalog: retry files that failed the import, merge
 * usage found late, and report JSON changed since (jsonImportOnce.ts). Writes
 * only what was never in the DB, so it needs no lock. Off the event loop:
 * the drift check reads the whole JSON folder (review L2, L3).
 */
export function runPreparedMaintenance(i: PreUpgradeInputs): void {
  if (i.backend !== 'sqlite' || !i.mutationEnabled) return;
  const store = new SqliteStore(i.sqlitePath);
  try { afterJsonImport(store, i.instructionsDir, i.sqlitePath); } finally { store.close(); }
}
