/**
 * #679: the `usage` table gains `impression_count` (search/query top-k
 * appearances), kept apart from `retrieved_count` (explicit get/export).
 *
 * The column is added by a forward, additive migration on a read-write open:
 * every pre-existing row keeps its counters exactly, and its impression_count
 * stays NULL ("unknown": a legacy retrieved_count already mixes impressions in
 * and cannot be split). A read-only open (#705, #836) never migrates and still
 * serves a pre-#679 table.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { DatabaseSync } from 'node:sqlite';
import { SqliteUsageStore, type UsageDelta } from '../../../services/storage/sqliteUsageStore.js';

/** The `usage` table exactly as shipped before #679. */
const PRE_679_USAGE_DDL = `
CREATE TABLE usage (
  instruction_id TEXT PRIMARY KEY,
  usage_count INTEGER DEFAULT 0,
  first_seen_ts TEXT,
  last_used_at TEXT,
  last_action TEXT,
  last_signal TEXT,
  last_comment TEXT,
  retrieved_count INTEGER,
  applied_count INTEGER,
  last_retrieved_at TEXT,
  last_applied_at TEXT
);`;

const delta = (over: Record<string, unknown> = {}): UsageDelta => ({ retrieved: 0, applied: 0, ...over }) as UsageDelta;

describe('SqliteUsageStore impression_count (#679)', () => {
  let tmpDir: string;
  let dbPath: string;
  const open: SqliteUsageStore[] = [];
  const store = (opts?: { readOnly?: boolean }) => { const s = new SqliteUsageStore(dbPath, opts); open.push(s); return s; };

  const columns = (): string[] => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try { return (db.prepare('PRAGMA table_info(usage)').all() as Array<{ name: string }>).map(r => r.name); } finally { db.close(); }
  };

  /** A pre-#679 DB holding a split row, a legacy usage_count-only row and a signal-only row. */
  function seedPre679Db(): void {
    const db = new DatabaseSync(dbPath);
    db.exec(PRE_679_USAGE_DDL);
    db.prepare(`INSERT INTO usage (instruction_id, usage_count, first_seen_ts, last_used_at, last_action, last_signal, last_comment, retrieved_count, applied_count, last_retrieved_at, last_applied_at)
      VALUES ('split', 45, '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z', 'search', 'helpful', 'good', 40, 5, '2026-02-01T00:00:00.000Z', '2026-01-15T00:00:00.000Z')`).run();
    db.prepare(`INSERT INTO usage (instruction_id, usage_count) VALUES ('legacy', 7)`).run();
    db.prepare(`INSERT INTO usage (instruction_id, usage_count, last_signal) VALUES ('signal-only', 0, 'outdated')`).run();
    db.close();
  }

  const PRE_679_RECORDS = {
    split: { usageCount: 45, retrievedCount: 40, appliedCount: 5, firstSeenTs: '2026-01-01T00:00:00.000Z', lastUsedAt: '2026-02-01T00:00:00.000Z', lastRetrievedAt: '2026-02-01T00:00:00.000Z', lastAppliedAt: '2026-01-15T00:00:00.000Z', lastAction: 'search', lastSignal: 'helpful', lastComment: 'good' },
    legacy: { usageCount: 7 },
    'signal-only': { usageCount: 0, lastSignal: 'outdated' },
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-impressions-'));
    dbPath = path.join(tmpDir, 'index.db');
  });

  afterEach(() => {
    for (const s of open.splice(0)) { try { s.close(); } catch { /* already closed */ } }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('migration: a read-write open adds impression_count and preserves every pre-existing counter exactly', () => {
    seedPre679Db();
    expect(columns()).not.toContain('impression_count');

    const s = store();
    expect(columns(), 'the forward migration adds the column').toContain('impression_count');
    // Exact equality: no counter moved, and no legacy row gained an impressionCount (NULL = unknown).
    expect(s.readAll()).toEqual(PRE_679_RECORDS);
    s.close();

    // Idempotent: a second open neither fails nor changes anything.
    expect(store().readAll()).toEqual(PRE_679_RECORDS);
  });

  it('migration: impressions then accumulate on a legacy row without touching its retrieved/applied/usage counters', () => {
    seedPre679Db();
    const s = store();
    const merged = s.applyDeltas({ split: delta({ impressions: 3 }), legacy: delta({ impressions: 1 }) });
    expect(merged.split).toMatchObject({ impressionCount: 3, retrievedCount: 40, appliedCount: 5, usageCount: 45, lastAction: 'search', lastUsedAt: '2026-02-01T00:00:00.000Z' });
    expect(merged.legacy).toMatchObject({ impressionCount: 1, usageCount: 7 });
  });

  it('a retrieval-only delta leaves a legacy NULL impression_count NULL (unknown, not 0)', () => {
    seedPre679Db();
    const s = store();
    const merged = s.applyDeltas({ split: delta({ retrieved: 1 }) });
    expect(merged.split).toMatchObject({ retrievedCount: 41, usageCount: 46 });
    expect(merged.split).not.toHaveProperty('impressionCount');
  });

  it('new row: impressions seed from base + delta and never count toward usage_count', () => {
    const s = store();
    const merged = s.applyDeltas({ fresh: delta({ impressions: 2, baseImpressions: 5 }) });
    expect(merged.fresh).toMatchObject({ impressionCount: 7, retrievedCount: 0, appliedCount: 0, usageCount: 0 });
  });

  it('concurrent: two connections adding impressions to one id compose, base is not double-counted', () => {
    const a = store();
    const b = store();
    for (let i = 0; i < 10; i++) {
      a.applyDeltas({ shared: delta({ impressions: 3, baseImpressions: 4 }) });
      b.applyDeltas({ shared: delta({ impressions: 3, baseImpressions: 4 }) });
    }
    expect(a.readAll().shared).toMatchObject({ impressionCount: 64, usageCount: 0 });
  });

  it('writeAll round-trips impressionCount (reset/import path)', () => {
    const s = store();
    s.writeAll({ w: { usageCount: 2, retrievedCount: 2, appliedCount: 0, impressionCount: 9 } as never });
    expect(s.readAll().w).toMatchObject({ impressionCount: 9, retrievedCount: 2 });
  });

  it('read-only (#705/#836): a pre-#679 DB is served unchanged and is not migrated', () => {
    seedPre679Db();
    const before = fs.statSync(dbPath).mtimeMs;
    const ro = store({ readOnly: true });
    expect(ro.readAll()).toEqual(PRE_679_RECORDS);
    expect(columns(), 'a read-only open must not ALTER the table').not.toContain('impression_count');
    expect(fs.statSync(dbPath).mtimeMs).toBe(before);
  });

  it('read-only (#705/#836): a migrated DB serves impressionCount', () => {
    store().applyDeltas({ seen: delta({ impressions: 4, retrieved: 1 }) });
    expect(store({ readOnly: true }).readAll().seen).toMatchObject({ impressionCount: 4, retrievedCount: 1, usageCount: 1 });
  });
});
