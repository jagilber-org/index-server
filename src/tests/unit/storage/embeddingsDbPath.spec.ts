/**
 * S4: the sqlite-vec embedding DB defaulted to `data/embeddings.db` relative to
 * the WORKING directory. MCP clients start the server from varying folders, so
 * a folder without `data/` failed to open it ("unable to open database file.
 * Falling back to JSON") and a folder with one grew its own embeddings.db. It
 * now follows the state root, like index.db and embeddings.json.
 */
import { describe, it, expect, afterEach } from 'vitest';
import path from 'path';
import { parseStorageConfig } from '../../../config/featureConfig';
import { STATE_ROOT } from '../../../config/configUtils';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig';
import { embeddingDbPath } from '../../../services/storage/factory';

const saved = { b: process.env.INDEX_SERVER_STORAGE_BACKEND, p: process.env.INDEX_SERVER_SQLITE_VEC_PATH };
afterEach(() => {
  if (saved.b === undefined) delete process.env.INDEX_SERVER_STORAGE_BACKEND; else process.env.INDEX_SERVER_STORAGE_BACKEND = saved.b;
  if (saved.p === undefined) delete process.env.INDEX_SERVER_SQLITE_VEC_PATH; else process.env.INDEX_SERVER_SQLITE_VEC_PATH = saved.p;
  reloadRuntimeConfig();
});

describe('embeddings.db default path', () => {
  it('is <STATE_ROOT>/data/embeddings.db, not relative to the working directory', () => {
    delete process.env.INDEX_SERVER_SQLITE_VEC_PATH;
    expect(parseStorageConfig().sqliteVecPath).toBe(path.join(STATE_ROOT, 'data', 'embeddings.db'));
    process.env.INDEX_SERVER_STORAGE_BACKEND = 'sqlite';
    reloadRuntimeConfig();
    expect(embeddingDbPath()).toBe(path.join(STATE_ROOT, 'data', 'embeddings.db'));
  });

  it('a relative INDEX_SERVER_SQLITE_VEC_PATH resolves against the state root, like INDEX_SERVER_SQLITE_PATH', () => {
    process.env.INDEX_SERVER_SQLITE_VEC_PATH = path.join('vec', 'e.db');
    expect(parseStorageConfig().sqliteVecPath).toBe(path.join(STATE_ROOT, 'vec', 'e.db'));
  });
});
