/**
 * Storage backend factory.
 *
 * Creates the appropriate IInstructionStore implementation based on config.
 * The backend comes from config.storage.backend: INDEX_SERVER_STORAGE_BACKEND
 * when set, otherwise SQLite for a new catalog and JSON for an existing one
 * (config/storageBackendChoice.ts).
 */

import fs from 'fs';
import path from 'path';
import { getRuntimeConfig } from '../../config/runtimeConfig.js';
import { JsonFileStore } from './jsonFileStore.js';
import { JsonEmbeddingStore } from './jsonEmbeddingStore.js';
import { SqliteEmbeddingStore } from './sqliteEmbeddingStore.js';
import { SqliteStore } from './sqliteStore.js';
import { log } from '../logger.js';
import type { IInstructionStore, IEmbeddingStore } from './types.js';

export type StorageBackend = 'json' | 'sqlite';

/**
 * Check that the current Node.js version meets the minimum requirement.
 * Throws a clear error if the version is too old.
 */
export function checkNodeVersion(minVersion: string, feature: string): void {
  const current = process.versions.node;
  const cur = current.split('.').map(Number);
  const min = minVersion.split('.').map(Number);

  for (let i = 0; i < 3; i++) {
    if ((cur[i] ?? 0) > (min[i] ?? 0)) return;
    if ((cur[i] ?? 0) < (min[i] ?? 0)) {
      throw new Error(
        `Node.js ${minVersion}+ required for ${feature} (current: ${current}). ` +
          `Please upgrade Node.js or switch to the JSON storage backend.`,
      );
    }
  }
}

/**
 * Create a storage backend instance.
 *
 * @param backend - Override backend type (default: from config).
 * @param dir - Override instruction directory (default: from config).
 * @param sqlitePath - Override SQLite DB path (default: from config).
 * @returns An IInstructionStore implementation.
 */
export function createStore(backend?: StorageBackend, dir?: string, sqlitePath?: string): IInstructionStore {
  const config = getRuntimeConfig();
  const resolvedBackend = backend ?? (config.storage?.backend as StorageBackend) ?? 'json';
  const resolvedDir = dir ?? config.index?.baseDir;

  switch (resolvedBackend) {
    case 'sqlite': {
      checkNodeVersion('22.5.0', 'SQLite storage backend (node:sqlite)');
      const dbPath = sqlitePath ?? config.storage.sqlitePath;
      const readOnly = config.mutation?.enabled === false;
      // A writer creates the DB's folder: SqliteStore does not, and a failed
      // first open let the usage store initialise the file first (false
      // downgrade report). Read-only never creates anything (#673).
      if (!readOnly) fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
      return new SqliteStore(dbPath, { readOnly });
    }

    case 'json':
    default:
      return new JsonFileStore(resolvedDir);
  }
}

/**
 * Create an embedding store instance.
 *
 * @param backend - Override backend type (default: from config).
 * @param embeddingPath - Override embedding file/db path (default: from config).
 * @returns An IEmbeddingStore implementation.
 */
/**
 * The embeddings.db path the sqlite embedding store uses, or null when
 * embeddings are not kept in sqlite (json backend, or sqlite-vec disabled).
 * Auto-backup snapshots this same file (#686).
 */
export function embeddingDbPath(): string | null {
  const config = getRuntimeConfig();
  if ((config.storage?.backend ?? 'json') !== 'sqlite' || config.storage?.sqliteVecEnabled === false) return null;
  return config.storage.sqliteVecPath; // <STATE_ROOT>/data/embeddings.db by default (S4)
}

export function createEmbeddingStore(backend?: StorageBackend, embeddingPath?: string): IEmbeddingStore {
  const config = getRuntimeConfig();
  const resolvedBackend = backend ?? (config.storage?.backend as StorageBackend) ?? 'json';

  switch (resolvedBackend) {
    case 'sqlite': {
      // Check if sqlite-vec is explicitly disabled via config
      if (config.storage?.sqliteVecEnabled === false) {
        const jsonPath = embeddingPath ?? config.semantic?.embeddingPath ?? 'data/embeddings.json';
        return new JsonEmbeddingStore(jsonPath);
      }
      checkNodeVersion('22.13.0', 'sqlite-vec extension (DatabaseSync.loadExtension)');
      const dbPath = embeddingPath ?? config.storage.sqliteVecPath; // same as embeddingDbPath()
      // #705: under MUTATION=0 the store opens read-only, which refuses a missing
      // embeddings.db instead of creating it; that lands in the JSON fallback below.
      const readOnly = config.mutation?.enabled === false;
      // #853: SqliteEmbeddingStore is imported statically. The lazy
      // require('./sqliteEmbeddingStore.js') never resolved under vitest (src is
      // .ts), so every "sqlite" store a spec built here was this JSON fallback.
      // The import loads no native code: sqlite-vec finds its platform binary in
      // getLoadablePath(), which the constructor calls, so a missing or
      // unsupported binary still lands in the catch below.
      try {
        return new SqliteEmbeddingStore(dbPath, undefined, { readOnly });
      } catch (err) {
        // Stackless WARN: the message names the file, the cause and the fallback.
        log('WARN', `[storage] sqlite-vec embedding store ${dbPath} failed to initialize: ${err instanceof Error ? err.message : 'unknown'}. Falling back to JSON embeddings at ${embeddingPath ?? config.semantic?.embeddingPath ?? 'data/embeddings.json'}.`);
        const jsonPath = embeddingPath ?? config.semantic?.embeddingPath ?? 'data/embeddings.json';
        return new JsonEmbeddingStore(jsonPath);
      }
    }

    case 'json':
    default: {
      const jsonPath = embeddingPath ?? config.semantic?.embeddingPath ?? 'data/embeddings.json';
      return new JsonEmbeddingStore(jsonPath);
    }
  }
}

/**
 * Process-scoped embedding store, resolved once from config.
 *
 * WHY THIS EXISTS (issue #572): `getInstructionEmbeddings` takes the store as a
 * parameter, and previously each call site decided for itself which store to
 * use. Two of the three production call sites simply omitted it, so automatic
 * regeneration silently persisted to `data/embeddings.json` no matter what
 * `INDEX_SERVER_STORAGE_BACKEND` said, while the dashboard read
 * `data/embeddings.db` through an independently hardcoded `'sqlite'`. Writer
 * and reader ended up on different files: 284 entries in the JSON store, 78 in
 * the SQLite one, frozen for two weeks. Nothing errored, because both stores
 * worked perfectly — they were just different stores.
 *
 * One resolution point means the backend cannot disagree with itself.
 */
let cachedEmbeddingStore: IEmbeddingStore | null = null;
let cachedEmbeddingReadOnly = false;

/**
 * Resolve the embedding store for this process, honouring `storage.backend`
 * (and the sqlite-vec fallbacks already implemented by `createEmbeddingStore`).
 *
 * Every production read and write of embeddings must go through this, so that
 * "which backend am I using" has exactly one answer.
 */
export function getEmbeddingStore(): IEmbeddingStore {
  // #705: a mode change re-resolves the store. The old one is dropped, not
  // closed: the dashboard holds the store it was built with (ApiRoutes).
  const readOnly = getRuntimeConfig().mutation?.enabled === false;
  if (!cachedEmbeddingStore || readOnly !== cachedEmbeddingReadOnly) {
    cachedEmbeddingStore = createEmbeddingStore();
    cachedEmbeddingReadOnly = readOnly;
  }
  return cachedEmbeddingStore;
}

/**
 * The store getEmbeddingStore() would return now, or null when it would have to
 * build one. Never constructs: health_check (#676 S6a) reads the cache of the
 * store searches already use, and building one here would run DDL in a writer.
 */
export function peekEmbeddingStore(): IEmbeddingStore | null {
  const readOnly = getRuntimeConfig().mutation?.enabled === false;
  return cachedEmbeddingStore && readOnly === cachedEmbeddingReadOnly ? cachedEmbeddingStore : null;
}

/** Test-only: drop the cached store so the next call re-resolves from config. */
export function resetEmbeddingStore(): void {
  cachedEmbeddingStore = null;
}
