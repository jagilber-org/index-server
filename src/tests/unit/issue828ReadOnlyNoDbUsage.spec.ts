/**
 * Follow-up of #828 ruling 4 (#683, #747, #673): under the sqlite backend the
 * `usage` table is the only counter store. #747 removed every error-path
 * fallback to usage-snapshot.json but left one: a read-only runtime
 * (INDEX_SERVER_MUTATION=0) with no DB file read the JSON snapshot.
 *
 * #673 only needs that runtime not to CREATE the DB. Reading the snapshot was
 * the fall-through, and it is a second source of truth: a read-only process
 * started before the DB exists loads the snapshot's counters as its last good
 * state, and keeps reporting them after the DB appears with an empty `usage`
 * table (loadUsageSnapshot keeps the last good state on an empty read). So the
 * no-DB read is `{}`, as the usage table it stands for, and no DB is created.
 *
 * The JSON backend still reads the snapshot; a read-only sqlite runtime with a
 * DB still reads the table (issue705SqliteReadOnlyOpen.spec.ts).
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'issue828-ro-nodb-'));
const INSTR_DIR = path.join(ROOT, 'instructions');
const DB_PATH = path.join(ROOT, 'index.db');
const SNAP_PATH = path.join(ROOT, 'usage-snapshot.json');
fs.mkdirSync(INSTR_DIR, { recursive: true });
process.env.INDEX_SERVER_DIR = INSTR_DIR;
process.env.INDEX_SERVER_STORAGE_BACKEND = 'sqlite';
process.env.INDEX_SERVER_SQLITE_PATH = DB_PATH;
process.env.INDEX_SERVER_SQLITE_MIGRATE_ON_START = '0';
process.env.INDEX_SERVER_USAGE_SNAPSHOT_PATH = SNAP_PATH;
process.env.INDEX_SERVER_MUTATION = '0';

import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import { loadUsageSnapshot, __testResetUsageState } from '../../services/indexContext';
import { readPersistedUsage, closeUsagePersistence } from '../../services/usagePersistence';
import { SqliteUsageStore } from '../../services/storage/sqliteUsageStore';

/** A counter only the JSON snapshot holds; under sqlite it must never surface. */
const STALE = { 'ro-stale': { usageCount: 50, retrievedCount: 50, appliedCount: 0 } };
const ENV_KEYS = ['INDEX_SERVER_DIR', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH', 'INDEX_SERVER_SQLITE_MIGRATE_ON_START', 'INDEX_SERVER_USAGE_SNAPSHOT_PATH', 'INDEX_SERVER_MUTATION'];

const dbFiles = (): string[] => [DB_PATH, `${DB_PATH}-wal`, `${DB_PATH}-shm`, `${DB_PATH}-journal`].filter(f => fs.existsSync(f));

function useBackend(backend: 'sqlite' | 'json'): void {
  process.env.INDEX_SERVER_STORAGE_BACKEND = backend;
  reloadRuntimeConfig();
}

/** A DB with the `usage` table, written by a read-write store (another process), then closed. */
function createDb(rows: string[] = []): void {
  const store = new SqliteUsageStore(DB_PATH);
  for (const id of rows) store.increment(id);
  store.close();
}

beforeEach(() => {
  useBackend('sqlite');
  closeUsagePersistence();
  for (const f of dbFiles()) fs.rmSync(f, { force: true });
  __testResetUsageState(); // MUTATION=0: clears the snapshot file and the last good state, writes nothing
  fs.writeFileSync(SNAP_PATH, JSON.stringify(STALE));
});

afterAll(() => {
  closeUsagePersistence();
  for (const k of ENV_KEYS) delete process.env[k];
  reloadRuntimeConfig();
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ }
});

describe('#828 ruling 4: sqlite + MUTATION=0 + no DB reads no usage-snapshot.json', () => {
  it('readPersistedUsage reads {}, not the JSON snapshot, and creates no DB', () => {
    const snapBefore = fs.readFileSync(SNAP_PATH, 'utf8');
    const got = readPersistedUsage();
    expect(got, `the read-only no-DB read returned the JSON snapshot: ${JSON.stringify(got)}`).toEqual({});
    expect(dbFiles(), '#673: a read-only runtime must not create the DB').toEqual([]);
    expect(fs.readFileSync(SNAP_PATH, 'utf8'), 'the snapshot is not rewritten').toBe(snapBefore);
  });

  it('a read-only process started before the DB existed does not keep the snapshot counters once the DB appears', () => {
    loadUsageSnapshot(); // no DB yet
    createDb(); // another process creates the DB; its usage table is empty
    closeUsagePersistence();
    const after = loadUsageSnapshot() as Record<string, unknown>;
    expect(after['ro-stale'], `the JSON snapshot outlived the DB appearing: ${JSON.stringify(after)}`).toBeUndefined();
    expect(after).toEqual({});
  });

  it('control: with the DB present, a read-only runtime reads the usage table', () => {
    createDb(['in-db']);
    expect(Object.keys(readPersistedUsage())).toEqual(['in-db']);
  });

  it('control: the JSON backend, read-only, still reads usage-snapshot.json', () => {
    useBackend('json');
    expect(readPersistedUsage()).toMatchObject(STALE);
    expect(dbFiles()).toEqual([]);
  });
});
