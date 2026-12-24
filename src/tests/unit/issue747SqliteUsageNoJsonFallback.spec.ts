/**
 * #747 (#683 follow-up): under the sqlite backend the `usage` table is the
 * only counter store. A failed usage read or write is surfaced, never hidden
 * behind usage-snapshot.json:
 *
 *  - read failure: the in-memory counters are kept, nothing is read from the
 *    JSON snapshot, and the failure is logged once per streak;
 *  - write failure (including a store that won't open): the deltas stay
 *    pending for the next flush and nothing is written to the JSON snapshot.
 *
 * The JSON backend keeps reading and writing the snapshot file.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { DatabaseSync } from 'node:sqlite';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'issue747-'));
const INSTR_DIR = path.join(ROOT, 'instructions');
const DB_PATH = path.join(ROOT, 'index.db');
const SNAP_PATH = path.join(ROOT, 'usage-snapshot.json');
fs.mkdirSync(INSTR_DIR, { recursive: true });
process.env.INDEX_SERVER_DIR = INSTR_DIR;
process.env.INDEX_SERVER_STORAGE_BACKEND = 'sqlite';
process.env.INDEX_SERVER_SQLITE_PATH = DB_PATH;
process.env.INDEX_SERVER_SQLITE_MIGRATE_ON_START = '0';
process.env.INDEX_SERVER_USAGE_SNAPSHOT_PATH = SNAP_PATH;
process.env.INDEX_SERVER_USAGE_FLUSH_MS = '10';
process.env.INDEX_SERVER_FEATURES = 'usage';
process.env.INDEX_SERVER_MUTATION = '1';

import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import { writeEntry, incrementUsage, ensureLoaded, invalidate, __testResetUsageState, _resetIndexContextStateForTests } from '../../services/indexContext';
import { enableFeature } from '../../services/features';
import { readPersistedUsage, writePersistedUsage, applyPersistedUsageDeltas, closeUsagePersistence } from '../../services/usagePersistence';
import { SqliteUsageStore } from '../../services/storage/sqliteUsageStore';

/** A stale counter the JSON snapshot holds; it must never surface under sqlite. */
const SENTINEL = { 'stale-json-only': { usageCount: 99, retrievedCount: 99, appliedCount: 0 } };

function appliedInDb(id: string): number | undefined {
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  try {
    const row = db.prepare('SELECT applied_count FROM usage WHERE instruction_id = ?').get(id) as { applied_count: number } | undefined;
    return row?.applied_count;
  } finally { db.close(); }
}
/** Every console.error line (the logger's sink) while fn runs. */
function logsDuring(fn: () => void): string {
  const lines: string[] = [];
  const spy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); });
  try { fn(); } finally { spy.mockRestore(); }
  return lines.join('\n');
}
const failRead = () => vi.spyOn(SqliteUsageStore.prototype, 'readAll').mockImplementation(() => { throw new Error('disk I/O error (test)'); });
/** Make the store fail to open while `blocked.on` is set (the constructor's column migration throws). */
function failOpen(blocked: { on: boolean }) {
  const proto = SqliteUsageStore.prototype as unknown as { ensureColumn: (c: string, d: string) => void };
  const real = proto.ensureColumn;
  return vi.spyOn(proto, 'ensureColumn').mockImplementation(function (this: unknown, c: string, d: string) {
    if (blocked.on) throw new Error('unable to open database file (test)');
    return real.call(this, c, d);
  });
}

beforeAll(() => {
  reloadRuntimeConfig();
  enableFeature('usage');
  __testResetUsageState();
  _resetIndexContextStateForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
  closeUsagePersistence();
  try { fs.rmSync(SNAP_PATH, { force: true }); } catch { /* absent */ }
});

afterAll(() => {
  __testResetUsageState();
  for (const k of ['INDEX_SERVER_DIR', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH', 'INDEX_SERVER_SQLITE_MIGRATE_ON_START', 'INDEX_SERVER_USAGE_SNAPSHOT_PATH', 'INDEX_SERVER_USAGE_FLUSH_MS']) delete process.env[k];
  reloadRuntimeConfig();
  // The instruction store keeps its DB handle open for the process (Windows: EPERM).
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
});

describe('#747 usagePersistence under sqlite: no JSON snapshot fallback', () => {
  it('U1 readAll throws: readPersistedUsage throws, it does not return the JSON snapshot', () => {
    fs.writeFileSync(SNAP_PATH, JSON.stringify(SENTINEL));
    failRead();

    let got: unknown;
    expect(() => { got = readPersistedUsage(); }, `read fell back to the JSON snapshot: ${JSON.stringify(got)}`).toThrow(/usage read failed/);
  });

  it('U2 the store will not open: readPersistedUsage throws, it does not return the JSON snapshot', () => {
    fs.writeFileSync(SNAP_PATH, JSON.stringify(SENTINEL));
    closeUsagePersistence();
    failOpen({ on: true });

    let got: unknown;
    expect(() => { got = readPersistedUsage(); }, `read fell back to the JSON snapshot: ${JSON.stringify(got)}`).toThrow(/usage read failed/);
  });

  it('U3 writeAll throws: writePersistedUsage throws and writes no JSON snapshot', () => {
    readPersistedUsage(); // open the store
    vi.spyOn(SqliteUsageStore.prototype, 'writeAll').mockImplementation(() => { throw new Error('disk full (test)'); });

    expect(() => writePersistedUsage({ x: { usageCount: 1, retrievedCount: 1, appliedCount: 0 } })).toThrow(/usage write failed/);
    expect(fs.existsSync(SNAP_PATH), 'a failed sqlite write was diverted into usage-snapshot.json').toBe(false);
  });

  it('U4 the store will not open: applyPersistedUsageDeltas throws instead of handing the flush to the JSON path', () => {
    closeUsagePersistence();
    failOpen({ on: true });

    expect(() => applyPersistedUsageDeltas({ y: { retrieved: 1, applied: 0 } })).toThrow(/usage store unavailable/);
  });

  it('U7 one warning per failure streak: a good read ends the streak, so the next failure is logged again', () => {
    readPersistedUsage(); // open the store
    const spy = failRead();
    const first = logsDuring(() => { for (let i = 0; i < 3; i++) expect(() => readPersistedUsage()).toThrow(); });
    spy.mockRestore();
    readPersistedUsage(); // the streak ends
    failRead();
    const second = logsDuring(() => { expect(() => readPersistedUsage()).toThrow(); });

    expect(first.match(/usage read failed/g)?.length ?? 0, first).toBe(1);
    expect(second.match(/usage read failed/g)?.length ?? 0, `a new failure streak after a good read was not logged:\n${second}`).toBe(1);
  });

  it('U8 a good delta flush, or a good whole-table write, also ends the streak', () => {
    readPersistedUsage(); // open the store
    const failedReadLogs = () => {
      const spy = failRead();
      try { return logsDuring(() => { expect(() => readPersistedUsage()).toThrow(); }).match(/usage read failed/g)?.length ?? 0; } finally { spy.mockRestore(); }
    };
    failedReadLogs(); // a streak is open

    applyPersistedUsageDeltas({ u8: { retrieved: 1, applied: 0 } });
    expect(failedReadLogs(), 'a good delta flush did not end the failure streak').toBe(1);

    writePersistedUsage({ u8: { usageCount: 1, retrievedCount: 1, appliedCount: 0 } });
    expect(failedReadLogs(), 'a good whole-table write did not end the failure streak').toBe(1);
  });
});

describe('#747 indexUsage under sqlite: failures keep counters, never touch the JSON snapshot', () => {
  it('U5 a failed read keeps the in-memory counters through reloads and the next flush, logged once', async () => {
    const id = 'u747-read';
    writeEntry({ id, title: 'Read failure', body: 'Body', version: '1.0.0', categories: ['type-test'] } as never);
    incrementUsage(id, { action: 'applied' });
    incrementUsage(id, { action: 'applied' }); // usageCount <= 2 flushes immediately
    expect(appliedInDb(id)).toBe(2);
    // A stale, higher count in the JSON snapshot: a fallback read would raise the counter to it.
    fs.writeFileSync(SNAP_PATH, JSON.stringify({ [id]: { usageCount: 50, retrievedCount: 0, appliedCount: 50 } }));

    const spy = failRead();
    const logs = logsDuring(() => { invalidate(); ensureLoaded(); invalidate(); ensureLoaded(); });
    expect(ensureLoaded().byId.get(id)?.appliedCount, 'a failed sqlite read let the JSON snapshot overwrite the in-memory counter').toBe(2);
    expect(logs.match(/usage read failed/g)?.length ?? 0, `expected one warning for the failure streak:\n${logs}`).toBe(1);
    spy.mockRestore();

    const r = incrementUsage(id, { action: 'applied' }) as { appliedCount: number };
    expect(r.appliedCount).toBe(3);
    await vi.waitFor(() => expect(appliedInDb(id)).toBe(3), { timeout: 5_000, interval: 25 });
  });

  it('U6 the store fails to open for a flush, then recovers: no increment is lost and no JSON snapshot is written', async () => {
    const id = 'u747-write';
    writeEntry({ id, title: 'Write failure', body: 'Body', version: '1.0.0', categories: ['type-test'] } as never);
    incrementUsage(id, { action: 'applied' });
    expect(appliedInDb(id)).toBe(1);

    closeUsagePersistence();
    const blocked = { on: true };
    failOpen(blocked);
    incrementUsage(id, { action: 'applied' }); // usageCount 2: flushes immediately, and the open fails
    await new Promise(r => setTimeout(r, 60));
    expect(fs.existsSync(SNAP_PATH), 'a failed sqlite flush was diverted into usage-snapshot.json').toBe(false);

    blocked.on = false;
    await vi.waitFor(() => expect(appliedInDb(id), 'the increment made while the store was down was lost').toBe(2), { timeout: 5_000, interval: 25 });
    expect(fs.existsSync(SNAP_PATH)).toBe(false);
  });
});

describe('#747 JSON backend: the snapshot file is still the counter store', () => {
  it('J1 readPersistedUsage reads usage-snapshot.json and writePersistedUsage writes it', () => {
    process.env.INDEX_SERVER_STORAGE_BACKEND = 'json';
    reloadRuntimeConfig();
    try {
      fs.writeFileSync(SNAP_PATH, JSON.stringify(SENTINEL));
      expect(readPersistedUsage()).toEqual(SENTINEL);
      writePersistedUsage({ z: { usageCount: 2, retrievedCount: 2, appliedCount: 0 } });
      expect(JSON.parse(fs.readFileSync(SNAP_PATH, 'utf8')).z.usageCount).toBe(2);
    } finally {
      process.env.INDEX_SERVER_STORAGE_BACKEND = 'sqlite';
      reloadRuntimeConfig();
    }
  });
});
