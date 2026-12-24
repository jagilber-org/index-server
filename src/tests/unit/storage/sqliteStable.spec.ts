/**
 * The SQLite storage backend is stable (no longer experimental). Since 1.50.0
 * it is the default for new catalogs (existing JSON catalogs stay on JSON).
 *
 * These rows go red if the EXPERIMENTAL operator notice comes back on either
 * path that used to emit it (config parse and store creation), or if the
 * backend's flags drift back to 'experimental' in the dashboard registry.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const EXPERIMENTAL = /experimental/i;
// Node 22 itself prints "ExperimentalWarning: SQLite is an experimental feature"
// the first time node:sqlite loads (Node 24 does not). That is Node's stability
// label for the builtin, not this server's notice, so it is not a regression.
const ours = (line: string) => EXPERIMENTAL.test(line) && !/ExperimentalWarning/.test(line);

describe('SQLite backend emits no EXPERIMENTAL notice', () => {
  let tmp: string;
  let written: string[];
  const savedBackend = process.env.INDEX_SERVER_STORAGE_BACKEND;

  beforeEach(() => {
    vi.resetModules(); // fresh factory module: any warn-once latch starts unset
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-stable-'));
    written = [];
    const real = process.stderr.write.bind(process.stderr);
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
      written.push(String(chunk));
      return (real as (...a: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stderr.write);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (savedBackend === undefined) delete process.env.INDEX_SERVER_STORAGE_BACKEND;
    else process.env.INDEX_SERVER_STORAGE_BACKEND = savedBackend;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('parseStorageConfig selects sqlite without writing an EXPERIMENTAL line to stderr', async () => {
    process.env.INDEX_SERVER_STORAGE_BACKEND = 'sqlite';
    const { parseStorageConfig } = await import('../../../config/featureConfig.js');
    expect(parseStorageConfig().backend).toBe('sqlite');
    expect(written.filter(ours)).toEqual([]);
  });

  it('createStore("sqlite") opens a store without an EXPERIMENTAL warning (stderr or events ring)', async () => {
    const eventBuf = await import('../../../services/eventBuffer.js');
    eventBuf.clearEvents();
    const { createStore } = await import('../../../services/storage/factory.js');
    const store = createStore('sqlite', tmp, path.join(tmp, 'index.db'));
    try {
      expect(store.constructor.name).toBe('SqliteStore');
    } finally {
      store.close();
    }
    expect(written.filter(ours)).toEqual([]);
    const events = eventBuf.listEvents({}).filter((e: { msg: string }) => ours(e.msg));
    expect(events).toEqual([]);
  });
});

describe('SQLite backend flags are stable in the dashboard registry', () => {
  it.each([
    'INDEX_SERVER_STORAGE_BACKEND',
    'INDEX_SERVER_SQLITE_PATH',
    'INDEX_SERVER_SQLITE_MIGRATE_ON_START',
  ])('%s is stable and its description does not call it experimental', async name => {
    const { FLAG_REGISTRY } = await import('../../../services/handlers.dashboardConfig.js');
    const f = FLAG_REGISTRY.find(x => x.name === name);
    expect(f, `${name} is not in FLAG_REGISTRY`).toBeDefined();
    expect(f!.stability).toBe('stable');
    expect(f!.description).not.toMatch(EXPERIMENTAL);
  });

  // 1.50.0 (owner decision): unset means sqlite for a NEW catalog and json for an
  // existing one. This row used to pin default 'json' (opt-in SQLite).
  it('INDEX_SERVER_STORAGE_BACKEND documents the 1.50 default (sqlite for new catalogs, json for existing)', async () => {
    const { FLAG_REGISTRY } = await import('../../../services/handlers.dashboardConfig.js');
    expect(FLAG_REGISTRY.find(x => x.name === 'INDEX_SERVER_STORAGE_BACKEND')).toMatchObject({
      stability: 'stable', default: '(unset: sqlite for new catalogs, json for existing)', validation: { enum: ['json', 'sqlite'] },
    });
  });
});
