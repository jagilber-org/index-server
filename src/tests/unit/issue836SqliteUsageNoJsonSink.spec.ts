/**
 * #836 gate, scope (c): under sqlite neither usage writer reaches
 * usage-snapshot.json. getSqliteUsageStore() returns null only for a read-only
 * runtime with no DB (#673), and both writers return before that when
 * read-only, so their `store === null` fall-through to the JSON snapshot was
 * unreachable, but not impossible: the mode is read twice (the writer's gate,
 * then the store open). A null store is now a UsageStoreError (#747) in both
 * writers. These rows flip the mode between the two reads on purpose.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';

const gate = vi.hoisted(() => ({ seq: [] as boolean[] }));
vi.mock('../../services/mutationGate', async importOriginal => {
  const actual = await importOriginal<typeof import('../../services/mutationGate')>();
  return { ...actual, isMutationEnabled: () => (gate.seq.length ? gate.seq.shift()! : actual.isMutationEnabled()) };
});

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'issue836-no-json-sink-'));
const INSTR_DIR = path.join(ROOT, 'instructions');
const DB_PATH = path.join(ROOT, 'index.db');
const SNAP_PATH = path.join(ROOT, 'usage-snapshot.json');
fs.mkdirSync(INSTR_DIR, { recursive: true });
process.env.INDEX_SERVER_DIR = INSTR_DIR;
process.env.INDEX_SERVER_STORAGE_BACKEND = 'sqlite';
process.env.INDEX_SERVER_SQLITE_PATH = DB_PATH;
process.env.INDEX_SERVER_SQLITE_MIGRATE_ON_START = '0';
process.env.INDEX_SERVER_USAGE_SNAPSHOT_PATH = SNAP_PATH;
process.env.INDEX_SERVER_MUTATION = '1';

import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import { writePersistedUsage, applyPersistedUsageDeltas, closeUsagePersistence, UsageStoreError } from '../../services/usagePersistence';

const ENV_KEYS = ['INDEX_SERVER_DIR', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH', 'INDEX_SERVER_SQLITE_MIGRATE_ON_START', 'INDEX_SERVER_USAGE_SNAPSHOT_PATH', 'INDEX_SERVER_MUTATION'];
const dbFiles = (): string[] => [DB_PATH, `${DB_PATH}-wal`, `${DB_PATH}-shm`, `${DB_PATH}-journal`].filter(f => fs.existsSync(f));

beforeEach(() => {
  reloadRuntimeConfig();
  closeUsagePersistence();
  for (const f of [...dbFiles(), SNAP_PATH]) fs.rmSync(f, { force: true });
  gate.seq = [];
});

afterAll(() => {
  closeUsagePersistence();
  for (const k of ENV_KEYS) delete process.env[k];
  reloadRuntimeConfig();
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ }
});

describe('#836 (c): a null sqlite usage store is an error, never the JSON snapshot', () => {
  it('writePersistedUsage throws UsageStoreError and writes no usage-snapshot.json', () => {
    gate.seq = [true, false]; // writer gate: writable; store open: read-only, no DB
    expect(() => writePersistedUsage({ x: { usageCount: 7 } as never })).toThrow(UsageStoreError);
    expect(gate.seq, 'both mode reads happened (the row exercised the null store)').toEqual([]);
    expect(fs.existsSync(SNAP_PATH), 'the totals went to the JSON snapshot').toBe(false);
    expect(dbFiles()).toEqual([]);
  });

  it('applyPersistedUsageDeltas throws UsageStoreError instead of returning null (the JSON flush signal)', () => {
    gate.seq = [true, false];
    expect(() => applyPersistedUsageDeltas({ x: { retrieved: 1, applied: 0 } })).toThrow(UsageStoreError);
    expect(gate.seq).toEqual([]);
    expect(fs.existsSync(SNAP_PATH)).toBe(false);
    expect(dbFiles()).toEqual([]);
  });

  it('control: writable all the way, both writers reach the usage table', () => {
    writePersistedUsage({ x: { usageCount: 7 } as never });
    expect(applyPersistedUsageDeltas({ x: { retrieved: 1, applied: 0 } })).toHaveProperty('x');
    expect(fs.existsSync(SNAP_PATH)).toBe(false);
    expect(dbFiles()).toContain(DB_PATH);
  });
});
