/**
 * SqliteUsageStore.applyDeltas — the usage flush path (#681).
 *
 * Several server processes share one DB, so the flush must ADD this process's
 * deltas to the stored row with an atomic upsert, never delete the table and
 * never write a total. Two DatabaseSync connections on one file stand in for
 * two processes: each has its own connection and its own transaction.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { DatabaseSync } from 'node:sqlite';
import { SqliteUsageStore, type UsageDelta } from '../../../services/storage/sqliteUsageStore.js';

const delta = (over: Partial<UsageDelta> = {}): UsageDelta => ({ retrieved: 0, applied: 0, ...over });

describe('SqliteUsageStore.applyDeltas (#681)', () => {
  let tmpDir: string;
  let dbPath: string;
  const open: SqliteUsageStore[] = [];
  const store = () => { const s = new SqliteUsageStore(dbPath); open.push(s); return s; };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-deltas-'));
    dbPath = path.join(tmpDir, 'index.db');
  });

  afterEach(() => {
    for (const s of open.splice(0)) { try { s.close(); } catch { /* already closed */ } }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('normal: inserts a new row from base + delta and returns the merged row', () => {
    const s = store();
    const merged = s.applyDeltas({
      alpha: delta({ retrieved: 2, applied: 1, baseRetrieved: 5, firstSeenTs: '2026-01-01T00:00:00.000Z', lastUsedAt: '2026-02-01T00:00:00.000Z', lastAppliedAt: '2026-02-01T00:00:00.000Z', lastAction: 'applied' }),
    });
    expect(merged.alpha).toMatchObject({ usageCount: 8, retrievedCount: 7, appliedCount: 1, lastAction: 'applied', lastUsedAt: '2026-02-01T00:00:00.000Z' });
    expect(s.get('alpha')).toMatchObject({ usageCount: 8, retrievedCount: 7, appliedCount: 1, firstSeenTs: '2026-01-01T00:00:00.000Z' });
  });

  it('concurrent: two connections each adding 100 applied to one id total 200, base is not double-counted', () => {
    const a = store();
    const b = store();
    // Interleaved flushes, as two processes on a 75 ms timer would produce.
    for (let i = 0; i < 10; i++) {
      a.applyDeltas({ shared: delta({ applied: 10, baseApplied: 3 }) });
      b.applyDeltas({ shared: delta({ applied: 10, baseApplied: 3 }) });
    }
    // The base seeds only the first INSERT; every later write adds the delta alone.
    expect(a.get('shared')).toMatchObject({ appliedCount: 203, usageCount: 203, retrievedCount: 0 });
  });

  it('never deletes: a row this process did not write survives its flush, untouched', () => {
    const b = store();
    b.applyDeltas({ onlyB: delta({ applied: 3, lastSignal: 'helpful' }) });
    const a = store();
    a.applyDeltas({ knownToA: delta({ retrieved: 1 }) });
    expect(a.count()).toBe(2);
    expect(a.get('onlyB')).toMatchObject({ appliedCount: 3, lastSignal: 'helpful' });
  });

  it('merge rules: timestamps take MAX, firstSeenTs MIN, text fields only overwrite when the delta carries one', () => {
    const s = store();
    s.applyDeltas({ t: delta({ retrieved: 1, firstSeenTs: '2026-03-01T00:00:00.000Z', lastUsedAt: '2026-03-05T00:00:00.000Z', lastRetrievedAt: '2026-03-05T00:00:00.000Z', lastSignal: 'helpful', lastComment: 'kept' }) });
    // A process with an older clock view flushes later: must not move timestamps backwards.
    s.applyDeltas({ t: delta({ applied: 1, firstSeenTs: '2026-02-01T00:00:00.000Z', lastUsedAt: '2026-03-01T00:00:00.000Z', lastAppliedAt: '2026-03-01T00:00:00.000Z', lastSignal: 'applied' }) });
    expect(s.get('t')).toMatchObject({
      firstSeenTs: '2026-02-01T00:00:00.000Z',
      lastUsedAt: '2026-03-05T00:00:00.000Z',
      lastRetrievedAt: '2026-03-05T00:00:00.000Z',
      lastAppliedAt: '2026-03-01T00:00:00.000Z',
      lastSignal: 'applied',
      lastComment: 'kept',
      retrievedCount: 1,
      appliedCount: 1,
      usageCount: 2,
    });
  });

  it('edge: a legacy row with only usage_count (no split) is read as all-retrieved before adding', () => {
    const s = store();
    const raw = new DatabaseSync(dbPath);
    raw.prepare('INSERT INTO usage (instruction_id, usage_count) VALUES (?, ?)').run('legacy', 7);
    raw.close();
    const merged = s.applyDeltas({ legacy: delta({ retrieved: 1, applied: 2, baseRetrieved: 99 }) });
    expect(merged.legacy).toMatchObject({ usageCount: 10, retrievedCount: 8, appliedCount: 2 });
  });

  it('boundary: an empty batch writes nothing; a signal-only delta leaves counters unchanged', () => {
    const s = store();
    expect(s.applyDeltas({})).toEqual({});
    expect(s.count()).toBe(0);
    s.applyDeltas({ sig: delta({ applied: 4 }) });
    const merged = s.applyDeltas({ sig: delta({ lastSignal: 'outdated', baseApplied: 50 }) });
    expect(merged.sig).toMatchObject({ appliedCount: 4, usageCount: 4, lastSignal: 'outdated' });
  });

  it('error: a failing id rolls back the whole batch and throws, so the caller can keep its deltas', () => {
    const s = store();
    s.applyDeltas({ ok: delta({ applied: 1 }) });
    const raw = new DatabaseSync(dbPath);
    raw.exec(`CREATE TRIGGER block_bad BEFORE INSERT ON usage WHEN NEW.instruction_id = 'bad' BEGIN SELECT RAISE(ABORT, 'blocked for test'); END;`);
    raw.close();
    expect(() => s.applyDeltas({ ok: delta({ applied: 5 }), bad: delta({ applied: 1 }) })).toThrow(/blocked for test/);
    // `ok` was written first inside the same transaction; it must not have stuck.
    expect(s.get('ok')?.appliedCount).toBe(1);
    expect(s.get('bad')).toBeNull();
  });
});
