/**
 * Usage flush on the SQLite backend keeps its deltas when the write fails (#681).
 *
 * In-memory counters hold DELTAS since the last successful flush. A failed
 * flush must keep them (not drop them, and not divert them into the JSON
 * snapshot), and the retry must apply them exactly once.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { DatabaseSync } from 'node:sqlite';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-flush-retain-'));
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

import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import { writeEntry, incrementUsage, __testResetUsageState, _resetIndexContextStateForTests } from '../../services/indexContext';
import { enableFeature } from '../../services/features';

function appliedInDb(id: string): number | undefined {
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  try {
    const row = db.prepare('SELECT applied_count FROM usage WHERE instruction_id = ?').get(id) as { applied_count: number } | undefined;
    return row?.applied_count;
  } finally { db.close(); }
}

function setWriteBlock(on: boolean) {
  const db = new DatabaseSync(DB_PATH);
  try {
    if (on) {
      db.exec(`CREATE TRIGGER IF NOT EXISTS block_usage_ins BEFORE INSERT ON usage BEGIN SELECT RAISE(ABORT, 'blocked for test'); END;`);
      db.exec(`CREATE TRIGGER IF NOT EXISTS block_usage_upd BEFORE UPDATE ON usage BEGIN SELECT RAISE(ABORT, 'blocked for test'); END;`);
    } else {
      db.exec('DROP TRIGGER IF EXISTS block_usage_ins; DROP TRIGGER IF EXISTS block_usage_upd;');
    }
  } finally { db.close(); }
}

describe('SQLite usage flush retains deltas on failure (#681)', () => {
  beforeAll(() => {
    reloadRuntimeConfig();
    enableFeature('usage');
    __testResetUsageState();
    _resetIndexContextStateForTests();
  });

  afterAll(() => {
    try { setWriteBlock(false); } catch { /* db may be gone */ }
    __testResetUsageState();
    // The instruction store keeps its DB handle open for the process (Windows: EPERM).
    try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  it('a failed flush keeps the counts, and the retry lands each one exactly once', async () => {
    const id = 'flush-retain-target';
    writeEntry({ id, title: 'Flush retain', body: 'Body', version: '1.0.0', categories: ['type-test'] } as never);

    incrementUsage(id, { action: 'applied' }); // usageCount 1 flushes immediately
    expect(appliedInDb(id)).toBe(1);

    setWriteBlock(true);
    for (let i = 0; i < 4; i++) incrementUsage(id, { action: 'applied' });
    // Give the retry timer a chance to run (and fail) a few times.
    await new Promise(r => setTimeout(r, 150));
    expect(appliedInDb(id)).toBe(1);

    setWriteBlock(false);
    await vi.waitFor(() => expect(appliedInDb(id)).toBe(5), { timeout: 10_000, interval: 25 });

    // Nothing pending any more: a further flush must not re-add the 4.
    const r = incrementUsage(id, { action: 'applied' }) as { appliedCount: number };
    await vi.waitFor(() => expect(appliedInDb(id)).toBe(6), { timeout: 5_000, interval: 25 });
    await new Promise(res => setTimeout(res, 100));
    expect(appliedInDb(id)).toBe(6);
    expect(r.appliedCount).toBe(6);
    // The failure never diverted counts into the JSON snapshot.
    expect(fs.existsSync(SNAP_PATH)).toBe(false);
  });
});
