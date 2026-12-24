/**
 * Catalog store handle lifecycle (#705). Moved out of indexContext.ts, which
 * sits at its CQ-1 line cap.
 *
 * Every getStoreForDir() call used to construct a new SqliteStore and never
 * close it. The superseded handle was closed only when it was garbage
 * collected, and that close checkpoints the WAL into index.db at an arbitrary
 * time, under INDEX_SERVER_MUTATION=0 too. Now one sqlite handle is kept per
 * (DB path, mode), and a different path or mode closes the old handle before
 * opening the next. A reused handle drops its row cache, so each caller still
 * gets the fresh read a new store used to give it, including rows another
 * process committed since.
 */
import fs from 'fs';
import path from 'path';
import { getRuntimeConfig } from '../../config/runtimeConfig';
import { createStore } from './factory';
import type { SqliteStore } from './sqliteStore';
import type { IInstructionStore } from './types';
import { log } from '../logger';
import { assertCatalogReady, prepareSqliteStore, CatalogPreparingError } from './catalogPreparation';

export const sqliteDbPath = (): string =>
  getRuntimeConfig().storage?.sqlitePath ?? path.join(process.cwd(), 'data', 'index.db');

let cached: { key: string; store: SqliteStore } | null = null;
const handleKey = (dbPath: string, readOnly: boolean): string => `${path.resolve(dbPath)}|${readOnly ? 'ro' : 'rw'}`;

/**
 * The sqlite catalog handle for the change signal (#683), or null when the
 * backend is not sqlite or there is no DB to use. Unlike getStoreForDir, a
 * reused handle keeps its row cache, since this is read on every
 * ensureLoaded(). `open: false` only returns an already-open handle, so a DB
 * that fails to open is not retried (and logged) on every read.
 */
export function getCatalogSqliteStore(dir: string, opts: { open: boolean }): SqliteStore | null {
  const cfg = getRuntimeConfig();
  if (cfg.storage?.backend !== 'sqlite') return null;
  if (cached && cached.key === handleKey(sqliteDbPath(), cfg.mutation?.enabled === false)) return cached.store;
  return opts.open ? getStoreForDir(dir) as SqliteStore | null : null;
}

/** Close the cached catalog DB handle, if any. Safe to call repeatedly. */
export function closeStoreHandles(): void {
  if (cached) {
    try { cached.store.close(); } catch { /* already closed */ }
  }
  cached = null;
}

/**
 * A catalog write refused because the sqlite store cannot be opened (#769).
 * The message names only the configured DB path and the SQLite error, so
 * handlers may return it to clients as the actionable error.
 */
export class CatalogStoreUnavailableError extends Error {
  readonly code = 'catalog_store_unavailable';
}

/**
 * Unarmed processes (specs, scripts): the one-time import, inline, before the
 * first use (catalogPreparation.ts). A failed import is thrown, never served
 * past (review N3): a write is refused with CatalogStoreUnavailableError.
 */
function importBeforeUse(dir: string, store: SqliteStore, use: 'read' | 'write'): void {
  try { prepareSqliteStore(dir, sqliteDbPath(), store); } catch (err) {
    if (err instanceof CatalogPreparingError) throw err;
    const msg = `the one-time JSON import of ${dir} into ${sqliteDbPath()} failed (${err instanceof Error ? err.message : String(err)}). It is not marked done and is retried on the next access`;
    log('ERROR', `[storage] ${msg}.`);
    throw new CatalogStoreUnavailableError(use === 'write' ? `${msg}. The write was refused and nothing was written; retry.` : `${msg}. Nothing was read; retry.`);
  }
}

type SqliteOpen = { store: SqliteStore } | { store: null; problem: string; fix: string };

/**
 * Open (or reuse) the sqlite catalog handle, or say why there is none.
 *
 * #673 (S-696-R2-1): opening a read-write SqliteStore creates index.db, and an
 * empty DB then hides the JSON catalog from every later load, so read-only
 * with no DB file opens nothing. Read-only with a DB opens it read-only (#705).
 * A failed open is retried once (#769). Each attempt already waits out
 * busy_timeout (#768), so a second failure is a lock held past two timeouts or
 * a DB that cannot be opened at all.
 */
function openCatalogSqlite(dir: string): SqliteOpen {
  const dbPath = sqliteDbPath();
  const readOnly = getRuntimeConfig().mutation?.enabled === false;
  if (readOnly && !fs.existsSync(dbPath)) {
    return { store: null, problem: `catalog DB ${dbPath} does not exist`, fix: 'start once with INDEX_SERVER_MUTATION=1, or fix INDEX_SERVER_SQLITE_PATH' };
  }
  const key = handleKey(dbPath, readOnly);
  if (cached && cached.key === key) {
    cached.store.resetCache();
    return { store: cached.store };
  }
  closeStoreHandles();
  let lastError: unknown;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      cached = { key, store: createStore('sqlite', dir, dbPath) as SqliteStore };
      return { store: cached.store };
    } catch (err) { lastError = err; }
  }
  return {
    store: null,
    problem: `catalog DB ${dbPath} could not be opened (tried twice): ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    fix: 'fix INDEX_SERVER_SQLITE_PATH, or make sure the file is a readable SQLite DB that no other process holds locked',
  };
}

/**
 * The catalog store for `dir`, for READS, or null when there is none to use.
 *
 * Under the sqlite backend a null means the caller serves the JSON catalog
 * files, which since #683 are not the source of truth and can be stale by any
 * number of writes. That is never silent (#764, #769): every null comes with a
 * WARN naming the DB, the JSON dir it falls back to, and the fix. Writers must
 * use getStoreForWrite, which refuses instead.
 */
export function getStoreForDir(dir: string): IInstructionStore | null {
  assertCatalogReady(); // #867: no access before the catalog is prepared (catalogPreparation.ts)
  if (getRuntimeConfig().storage?.backend !== 'sqlite') {
    closeStoreHandles();
    try { return createStore(undefined, dir); } catch (err) {
      // Reads then use the JSON loader directly; writes refuse (getStoreForWrite, #793 B3).
      // ERROR, not WARN: design_668 §5.2 (CQ-6, OB-5).
      log('ERROR', `[storage] JSON catalog store for ${dir} could not be created (${err instanceof Error ? err.message : String(err)}); reads use the JSON files directly and writes are refused.`);
      return null;
    }
  }
  const open = openCatalogSqlite(dir);
  if (open.store) { importBeforeUse(dir, open.store, 'read'); return open.store; } // #867 B4: imported before any read
  // Stackless WARN (log, not logWarn): the message says what and how to fix, and the
  // log-hygiene gate counts every WARN that carries a stack against its budget.
  log('WARN', `[storage] ${open.problem}; using the JSON catalog files: ${dir}. Under the sqlite backend they are not the source of truth and may be stale. To fix: ${open.fix}.`);
  return null;
}

/**
 * The catalog store for `dir`, for WRITES. A store that cannot be created or
 * opened throws CatalogStoreUnavailableError, and nothing is written anywhere.
 * - sqlite (#769): a write diverted to the JSON files is invisible to every
 *   sqlite reader, since the one-time import (#683) never runs again.
 * - JSON (#793 B3): the store is what holds the per-id lock and the
 *   compare-and-swap (#682); writing the files around it would silently turn
 *   both off.
 */
export function getStoreForWrite(dir: string): IInstructionStore {
  assertCatalogReady(); // #867: no write before the catalog is prepared
  if (getRuntimeConfig().storage?.backend !== 'sqlite') {
    const store = getStoreForDir(dir);
    if (store) return store;
    const msg = `the JSON catalog store for ${dir} could not be created. The write was refused and nothing was written: writes never bypass the store's lock and compare-and-swap. To fix: make sure INDEX_SERVER_DIR is a writable directory, then retry.`;
    log('ERROR', `[storage] ${msg}`);
    throw new CatalogStoreUnavailableError(msg);
  }
  const open = openCatalogSqlite(dir);
  if (open.store) { importBeforeUse(dir, open.store, 'write'); return open.store; } // #867 B4: imported before any write
  throw new CatalogStoreUnavailableError(`${open.problem}. The write was refused and nothing was written: under the sqlite backend a write never falls back to the JSON catalog files. To fix: ${open.fix}, then retry.`);
}
