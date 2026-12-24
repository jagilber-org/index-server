/**
 * Server startup records the default backend decision once, logs one line
 * saying which backend and why, and leaves the runtime config agreeing with the
 * record (a record another process wrote first wins). health_check reports the
 * same answer.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { getRuntimeConfig, reloadRuntimeConfig } from '../../../config/runtimeConfig';
import { resetStorageBackendChoiceCache, catalogRecordFile, _setSqliteProbeForTests } from '../../../config/storageBackendChoice';
import { STATE_ROOT } from '../../../config/configUtils';
import { applyStorageBackendChoiceAtStartup } from '../../../server/storageBackendStartup';
import * as logger from '../../../services/logger';

const saved = { backend: process.env.INDEX_SERVER_STORAGE_BACKEND, dir: process.env.INDEX_SERVER_DIR, sqlite: process.env.INDEX_SERVER_SQLITE_PATH, mut: process.env.INDEX_SERVER_MUTATION };
let tmp: string;
let lines: Array<[string, string]>;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'backend-startup-'));
  delete process.env.INDEX_SERVER_STORAGE_BACKEND;
  delete process.env.INDEX_SERVER_MUTATION;
  process.env.INDEX_SERVER_DIR = path.join(tmp, 'instructions');
  process.env.INDEX_SERVER_SQLITE_PATH = path.join(tmp, 'index.db');
  resetStorageBackendChoiceCache();
  reloadRuntimeConfig();
  lines = [];
  vi.spyOn(logger, 'log').mockImplementation(((level: string, msg: string) => { lines.push([level, msg]); }) as typeof logger.log);
});
afterEach(async () => {
  vi.restoreAllMocks();
  (await import('../../../services/storage/storeHandles.js')).closeStoreHandles();
  for (const [k, v] of Object.entries({ INDEX_SERVER_STORAGE_BACKEND: saved.backend, INDEX_SERVER_DIR: saved.dir, INDEX_SERVER_SQLITE_PATH: saved.sqlite, INDEX_SERVER_MUTATION: saved.mut })) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  resetStorageBackendChoiceCache();
  reloadRuntimeConfig();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('applyStorageBackendChoiceAtStartup', () => {
  it('records a new catalog as sqlite and logs exactly one line saying so and why', () => {
    const o = applyStorageBackendChoiceAtStartup();
    expect(o.choice.backend).toBe('sqlite');
    expect(getRuntimeConfig().storage.backend).toBe('sqlite');
    expect(fs.existsSync(catalogRecordFile(STATE_ROOT, process.env.INDEX_SERVER_DIR!))).toBe(true);
    const storageLines = lines.filter(([, m]) => m.startsWith('[storage] backend='));
    expect(storageLines).toEqual([['INFO', expect.stringMatching(/^\[storage\] backend=sqlite db=\S+ \(recorded now: default for a new catalog: .* holds no entries; recorded in .*catalog-[0-9a-f]{16}\.json\) catalog=.+ \(INDEX_SERVER_DIR\)$/)]]);
  });

  it('adopts a record another process wrote first and reloads config to match it', () => {
    const dir = process.env.INDEX_SERVER_DIR!;
    expect(getRuntimeConfig().storage.backend).toBe('sqlite'); // this process's own look
    const rec = catalogRecordFile(STATE_ROOT, dir);
    fs.mkdirSync(path.dirname(rec), { recursive: true });
    fs.writeFileSync(rec, JSON.stringify({ catalogDir: dir, backend: 'json', reason: 'other process', decidedAt: 'then', version: 1 }));
    const o = applyStorageBackendChoiceAtStartup();
    expect(o.choice.backend).toBe('json');
    expect(getRuntimeConfig().storage.backend).toBe('json');
    expect(getRuntimeConfig().storage.backendSource).toBe('recorded');
  });

  it('a catalog on sqlite whose node:sqlite is unusable logs an ERROR, not a quiet switch', () => {
    applyStorageBackendChoiceAtStartup();
    resetStorageBackendChoiceCache();
    _setSqliteProbeForTests('node:sqlite is not usable on Node 0.0.0: test');
    reloadRuntimeConfig();
    lines = [];
    const o = applyStorageBackendChoiceAtStartup();
    expect(o.choice.backend).toBe('sqlite');
    expect(lines.some(([lvl, m]) => lvl === 'ERROR' && /node:sqlite is not usable/.test(m) && /writes are refused/.test(m))).toBe(true);
  });

  it('health_check reports the same backend, source and reason', async () => {
    // an existing JSON catalog, so no sqlite handle outlives the test (Windows file locks)
    const dir = process.env.INDEX_SERVER_DIR!;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'kept.json'), JSON.stringify({ id: 'kept', title: 'kept', body: 'b' }));
    resetStorageBackendChoiceCache();
    reloadRuntimeConfig();
    const o = applyStorageBackendChoiceAtStartup();
    expect(o.choice.backend).toBe('json');
    await import('../../../services/handlers.metrics.js');
    const { getLocalHandler } = await import('../../../server/registry.js');
    const res = await getLocalHandler('health_check')!({}) as { storage?: { backend: string; source: string; reason: string } };
    // Round 2 (L4): the start that writes the record reports source 'recorded' (was 'detected'); sqlitePath added.
    expect(res.storage).toEqual({ backend: 'json', source: 'recorded', reason: o.choice.reason, recordFile: o.choice.recordFile, catalogDir: dir, sqlitePath: o.choice.sqlitePath });
    expect(res.storage!.reason).toMatch(/existing JSON catalog/);
  });
});
