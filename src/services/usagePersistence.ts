/**
 * Usage persistence adapter — routes usage counter I/O to the active backend.
 *
 * Historically the usage subsystem always persisted to `data/usage-snapshot.json`
 * regardless of `storage.backend`. That made the snapshot file the authoritative
 * counter store even when instructions lived in SQLite, which is why migrating
 * JSON → SQLite silently lost every counter: the migration copied instructions
 * but nothing ever moved the snapshot.
 *
 * This module keeps the record *shape* identical (UsageSnapshotRecord) and swaps
 * only the sink/source:
 *   - backend 'json'   → data/usage-snapshot.json  (unchanged behaviour)
 *   - backend 'sqlite' → the `usage` table in the instruction DB
 *
 * All the invariant-repair, monotonic-authority and rate-limiting logic in
 * indexUsage.ts is untouched and continues to operate on the same in-memory
 * records.
 *
 * Flushing differs by backend (#681). SQLite is shared by every server process
 * on the machine, so it receives per-id DELTAS as additive upserts
 * (applyPersistedUsageDeltas). The JSON snapshot still receives a whole-file
 * rewrite of one process's totals (writePersistedUsage): last writer wins, so
 * concurrent processes on the JSON backend can still lose each other's counts.
 *
 * Under SQLite the `usage` table is the only counter store (#747, after #683).
 * A failed open, read or write throws UsageStoreError; nothing falls back to
 * the JSON snapshot, which is stale and which the next good read ignores. A
 * read-only runtime with no DB file reads `{}`, not the snapshot (#828).
 */

import fs from 'fs';
import { getRuntimeConfig } from '../config/runtimeConfig.js';
import { log } from './logger.js';
import {
  resolveUsageSnapshotPath,
  readUsageSnapshotFile,
  writeUsageSnapshotFile,
  type UsageSnapshotRecord,
} from './storage/usageSnapshotFile.js';
import { SqliteUsageStore, type UsageDelta } from './storage/sqliteUsageStore.js';
import { isMutationEnabled } from './mutationGate.js';

export type { UsageSnapshotRecord, UsageDelta };

/** The SQLite usage store could not be opened, read or written (#747). */
export class UsageStoreError extends Error {
  constructor(message: string) { super(message); this.name = 'UsageStoreError'; }
}

const errMessage = (err: unknown): string => err instanceof Error ? err.message : String(err);

// One warning per failure streak: retries and repeated reads stay quiet until
// a SQLite usage operation succeeds again.
let failureLogged = false;
function sqliteUsageFailure(op: 'read' | 'write', err: unknown): UsageStoreError {
  const failure = new UsageStoreError(`SQLite usage ${op} failed (${errMessage(err)})`);
  if (!failureLogged) {
    failureLogged = true;
    log('WARN', `[usage] ${failure.message}; the JSON snapshot is not used under sqlite (#747).`);
  }
  return failure;
}

/** Resolve the active storage backend, defaulting to 'json'. */
function activeBackend(): 'json' | 'sqlite' {
  try {
    return (getRuntimeConfig().storage?.backend as 'json' | 'sqlite') ?? 'json';
  } catch {
    return 'json';
  }
}

/** Resolve the instruction DB path used for the `usage` table. */
function sqliteDbPath(): string {
  try {
    return getRuntimeConfig().storage?.sqlitePath ?? 'data/index.db';
  } catch {
    return 'data/index.db';
  }
}

// A single long-lived connection per DB path — flushes are frequent, and
// reopening DatabaseSync on every flush would thrash WAL and file handles.
let cachedStore: SqliteUsageStore | null = null;
let cachedPath: string | null = null;

function getSqliteUsageStore(): SqliteUsageStore | null {
  const readOnly = !isMutationEnabled();
  // #705: the key includes the mode, so a mode change reopens (and closes the old handle).
  const dbPath = sqliteDbPath(), key = `${dbPath}|${readOnly ? 'ro' : 'rw'}`;
  if (cachedStore && cachedPath === key) return cachedStore;
  // #673: opening DatabaseSync creates the file. A read-only runtime with no
  // DB yet opens nothing rather than materializing an empty DB.
  if (readOnly && !fs.existsSync(dbPath)) return null;
  try {
    closeUsagePersistence();
    cachedStore = new SqliteUsageStore(dbPath, { readOnly });
    cachedPath = key;
    return cachedStore;
  } catch (err) {
    cachedStore = null;
    cachedPath = null;
    throw new UsageStoreError(`SQLite usage store unavailable (${errMessage(err)})`);
  }
}

/** Close any cached usage DB handle. Safe to call repeatedly. */
export function closeUsagePersistence(): void {
  if (cachedStore) {
    try { cachedStore.close(); } catch { /* already closed */ }
  }
  cachedStore = null;
  cachedPath = null;
}

/**
 * Read all persisted usage records from the active backend.
 *
 * Under SQLite a store that won't open or a failed read throws UsageStoreError
 * (logged once per streak) rather than returning the JSON snapshot (#747): the
 * caller keeps the counters it already holds. A read-only runtime with no DB
 * file yet (#673) reads `{}`, as the empty table it stands for: no SQLite path
 * reads the snapshot (#828 ruling 4). Otherwise a process started before the
 * DB exists keeps the snapshot's counters as its last good state after the DB
 * appears with an empty table.
 */
export function readPersistedUsage(): Record<string, UsageSnapshotRecord> {
  if (activeBackend() === 'sqlite') {
    try {
      const store = getSqliteUsageStore();
      if (!store) return {};
      const all = store.readAll();
      failureLogged = false;
      return all;
    } catch (err) {
      throw sqliteUsageFailure('read', err);
    }
  }
  return readUsageSnapshotFile(resolveUsageSnapshotPath());
}

/**
 * Add per-id usage deltas to the SQLite `usage` table (#681).
 *
 * Returns the merged rows for the ids written (every process's counts), or
 * `null` on the JSON backend, which has no atomic delta sink: the caller writes
 * a full snapshot instead. A SQLite store that cannot be opened throws
 * UsageStoreError (#747), so the caller keeps its deltas and retries.
 *
 * No-op under `INDEX_SERVER_MUTATION=0` (#673), like writePersistedUsage: it
 * returns an empty merge, so the caller drops its deltas and does not fall
 * through to the snapshot path either. This and writePersistedUsage are the
 * only two usage sinks; both must stay gated.
 *
 * Throws when the SQLite write fails. Unlike writePersistedUsage this does NOT
 * fall back to the JSON file: that would split counters across two stores. The
 * caller keeps its deltas and retries.
 */
export function applyPersistedUsageDeltas(deltas: Record<string, UsageDelta>): Record<string, UsageSnapshotRecord> | null {
  if (activeBackend() !== 'sqlite') return null;
  if (!isMutationEnabled()) return {};
  const store = getSqliteUsageStore();
  // Null only for a read-only runtime with no DB, which returned above: never
  // hand the deltas to the JSON snapshot path (#836).
  if (!store) throw new UsageStoreError('SQLite usage store unavailable (read-only, no DB)');
  const merged = store.applyDeltas(deltas);
  failureLogged = false;
  return merged;
}

/**
 * Replace all usage records in the active backend. The JSON flush path, and
 * wholesale resets; on SQLite it is never used to flush (see above).
 *
 * No-op under `INDEX_SERVER_MUTATION=0` (#673). Together with
 * applyPersistedUsageDeltas this covers every usage write — the flush timer,
 * shutdown flush and reset — so the implicit tracking that reads (search, get)
 * trigger is never persisted by a read-only runtime. Counters still move in
 * memory for the life of the process.
 *
 * Under SQLite a failed open or write throws UsageStoreError (#747); the
 * totals are not diverted to the JSON snapshot.
 */
export function writePersistedUsage(data: Record<string, UsageSnapshotRecord>): void {
  if (!isMutationEnabled()) return;
  if (activeBackend() === 'sqlite') {
    try {
      const store = getSqliteUsageStore();
      // Null only for a read-only runtime with no DB, which returned above: the
      // totals never fall through to the JSON snapshot (#836).
      if (!store) throw new Error('read-only, no DB');
      store.writeAll(data);
      failureLogged = false;
      return;
    } catch (err) {
      throw sqliteUsageFailure('write', err);
    }
  }
  writeUsageSnapshotFile(resolveUsageSnapshotPath(), data);
}
