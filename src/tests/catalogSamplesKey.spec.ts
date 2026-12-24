/**
 * catalog_samples is keyed per catalog (#781), and the shard merge script
 * keeps the catalog/instance identity (#782).
 *
 * #781: since #774 several servers pointed at different catalogs share one
 * metrics DB, but the table was still keyed on `ts` alone and written with
 * INSERT OR REPLACE. Two catalogs sampling in the same millisecond left one
 * row: the second write evicted the first catalog's sample.
 *
 * #782: scripts/deploy/merge-activity-dbs.mjs copied a fixed pre-#774 column
 * list, so every merged sample arrived with no catalog and vanished from every
 * catalog's dashboard history.
 *
 * Fixtures for "pre-fix" databases are raw DDL copied from the shapes main
 * wrote before this change, not built through the store: the store would
 * migrate them on open and the test would never see the old shape.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { DatabaseSync } from 'node:sqlite';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { SqliteActivityStore, type CatalogSampleRow } from '../services/storage/sqliteActivityStore.js';

const T = Date.UTC(2026, 9, 15, 12, 0, 0);
const MIN5 = 5 * 60_000;
const MERGE_SCRIPT = path.resolve(__dirname, '..', '..', 'scripts', 'deploy', 'merge-activity-dbs.mjs');

/** catalog_samples as written before #774: no identity columns. */
const PRE_774_DDL = `CREATE TABLE catalog_samples (
  ts INTEGER PRIMARY KEY, index_count INTEGER NOT NULL, usage_total INTEGER NOT NULL,
  signal_count INTEGER NOT NULL, sig_applied INTEGER NOT NULL DEFAULT 0,
  sig_helpful INTEGER NOT NULL DEFAULT 0, sig_not_relevant INTEGER NOT NULL DEFAULT 0,
  sig_outdated INTEGER NOT NULL DEFAULT 0, retrieved_only INTEGER NOT NULL DEFAULT 0,
  never_used INTEGER NOT NULL DEFAULT 0)`;
/** catalog_samples as written by #774 up to this fix: identity columns, still keyed on ts. */
const POST_774_DDL = PRE_774_DDL.replace(/\)$/, ', catalog TEXT, instance TEXT)');

function sample(ts: number, indexCount: number, catalog: string | null, instance: string | null = null): CatalogSampleRow {
  return {
    ts, indexCount, usageTotal: 0, signalCount: 0,
    sigApplied: 0, sigHelpful: 0, sigNotRelevant: 0, sigOutdated: 0,
    retrievedOnly: 0, neverUsed: 0, catalog, instance,
  };
}

let tmpDir: string;
let open: SqliteActivityStore[];

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-samples-key-'));
  open = [];
});

afterEach(() => {
  // Windows holds the db + WAL until close; an open handle turns cleanup into EPERM.
  for (const s of open) s.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function openStore(dbPath: string): SqliteActivityStore {
  const s = new SqliteActivityStore(dbPath);
  open.push(s);
  return s;
}

/** Write a raw pre-fix database. `rows` are inserted verbatim. */
function writeRawDb(dbPath: string, ddl: string, rows: Array<Record<string, string | number | null>>): void {
  const db = new DatabaseSync(dbPath);
  db.exec(ddl);
  for (const r of rows) {
    const cols = Object.keys(r);
    db.prepare(`INSERT INTO catalog_samples (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`)
      .run(...Object.values(r));
  }
  db.close();
}

function series(store: SqliteActivityStore, catalog: string): Array<[number, number]> {
  return store.getSamples({ catalog }).map((r) => [r.ts, r.indexCount]);
}

describe('#781 catalog_samples keyed per catalog', () => {
  it('keeps both samples when two catalogs write in the same millisecond', () => {
    const store = openStore(path.join(tmpDir, 'activity.db'));
    store.recordSample(sample(T, 200, 'json:/catalog-a', '1@a'));
    store.recordSample(sample(T, 17, 'json:/catalog-b', '2@b'));

    expect(series(store, 'json:/catalog-a')).toEqual([[T, 200]]);
    expect(series(store, 'json:/catalog-b')).toEqual([[T, 17]]);
    expect(store.countSamples()).toBe(2);
  });

  it('still upserts a re-sample of the same catalog at the same millisecond', () => {
    const store = openStore(path.join(tmpDir, 'activity.db'));
    store.recordSample(sample(T, 200, 'json:/catalog-a', '1@a'));
    store.recordSample(sample(T, 201, 'json:/catalog-a', '3@a'));

    expect(series(store, 'json:/catalog-a')).toEqual([[T, 201]]);
    expect(store.getSamples({ catalog: 'json:/catalog-a' })[0].instance).toBe('3@a');
    expect(store.countSamples()).toBe(1);
  });

  it('returns samples sharing a millisecond in catalog order, whatever order they were written', () => {
    const store = openStore(path.join(tmpDir, 'activity.db'));
    store.recordSample(sample(T, 17, 'json:/catalog-b'));
    store.recordSample(sample(T, 200, 'json:/catalog-a'));
    store.recordSample(sample(T, 1543, null));

    const order = [null, 'json:/catalog-a', 'json:/catalog-b'];
    expect(store.getSamples().map((r) => r.catalog)).toEqual(order);
    expect(store.getSampleWindow({ since: T, until: T, maxPoints: 10 }).rows.map((r) => r.catalog)).toEqual(order);
  });

  it('migrates a post-#774 database on open, then keys new writes per catalog', () => {
    const dbPath = path.join(tmpDir, 'activity.db');
    writeRawDb(dbPath, POST_774_DDL, [
      { ts: T - MIN5, index_count: 1543, usage_total: 0, signal_count: 0 },
      { ts: T, index_count: 200, usage_total: 9, signal_count: 4, sig_applied: 3, sig_helpful: 1, retrieved_only: 5, never_used: 191, catalog: 'json:/catalog-a', instance: '1@a' },
    ]);

    const store = openStore(dbPath);
    // Every existing row survives the rebuild with all its values.
    expect(store.getSamples({ catalog: 'json:/catalog-a' })).toEqual([{
      ts: T, indexCount: 200, usageTotal: 9, signalCount: 4,
      sigApplied: 3, sigHelpful: 1, sigNotRelevant: 0, sigOutdated: 0,
      retrievedOnly: 5, neverUsed: 191, catalog: 'json:/catalog-a', instance: '1@a',
    }]);
    expect(store.getSamples().map((r) => [r.ts, r.indexCount, r.catalog])).toEqual([
      [T - MIN5, 1543, null],
      [T, 200, 'json:/catalog-a'],
    ]);

    // The migrated table is keyed per catalog: B at A's millisecond is a new row.
    store.recordSample(sample(T, 17, 'json:/catalog-b', '2@b'));
    expect(series(store, 'json:/catalog-a')).toEqual([[T, 200]]);
    expect(series(store, 'json:/catalog-b')).toEqual([[T, 17]]);
  });

  it('migrates a pre-#774 database that has no identity columns at all', () => {
    const dbPath = path.join(tmpDir, 'activity.db');
    writeRawDb(dbPath, PRE_774_DDL, [
      { ts: T, index_count: 1727, usage_total: 0, signal_count: 0 },
    ]);

    const store = openStore(dbPath);
    store.recordSample(sample(T, 200, 'json:/catalog-a', '1@a'));

    expect(store.getSamples().map((r) => [r.ts, r.indexCount, r.catalog ?? null, r.instance ?? null])).toEqual([
      [T, 1727, null, null],
      [T, 200, 'json:/catalog-a', '1@a'],
    ]);
  });

  it('migration is idempotent: opening twice, or two stores at once, keeps every row once', () => {
    const dbPath = path.join(tmpDir, 'activity.db');
    writeRawDb(dbPath, POST_774_DDL, [
      { ts: T - MIN5, index_count: 1543, usage_total: 0, signal_count: 0 },
      { ts: T, index_count: 200, usage_total: 0, signal_count: 0, catalog: 'json:/catalog-a', instance: '1@a' },
    ]);

    const first = openStore(dbPath);
    const second = openStore(dbPath); // concurrent open: the table is already migrated
    first.recordSample(sample(T, 17, 'json:/catalog-b'));
    second.recordSample(sample(T + MIN5, 18, 'json:/catalog-b'));
    first.close();
    second.close();
    open = [];

    const reopened = openStore(dbPath);
    expect(reopened.countSamples()).toBe(4);
    expect(series(reopened, 'json:/catalog-a')).toEqual([[T, 200]]);
    expect(series(reopened, 'json:/catalog-b')).toEqual([[T, 17], [T + MIN5, 18]]);
    expect(reopened.getSamples().filter((r) => r.catalog == null).map((r) => r.indexCount)).toEqual([1543]);
  });

  it('opening an already-migrated database takes no write lock', () => {
    const dbPath = path.join(tmpDir, 'activity.db');
    openStore(dbPath).recordSample(sample(T, 200, 'json:/catalog-a'));

    // Another server is mid-write. A store that rebuilt the table on every
    // open would wait out busy_timeout here and then fail with SQLITE_BUSY.
    const writer = new DatabaseSync(dbPath);
    writer.exec('BEGIN IMMEDIATE');
    try {
      const started = Date.now();
      const reader = openStore(dbPath);
      expect(series(reader, 'json:/catalog-a')).toEqual([[T, 200]]);
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      writer.exec('ROLLBACK');
      writer.close();
    }
  });

  describe('NULL-catalog rule: unattributed rows are kept under the empty-string sentinel', () => {
    it('keeps a pre-#774 row through the migration, outside every catalog series', () => {
      const dbPath = path.join(tmpDir, 'activity.db');
      writeRawDb(dbPath, POST_774_DDL, [
        { ts: T, index_count: 1543, usage_total: 0, signal_count: 0, catalog: null },
      ]);

      const store = openStore(dbPath);
      // A catalog sampling at the legacy row's millisecond does not evict it.
      store.recordSample(sample(T, 200, 'json:/catalog-a'));

      expect(store.countSamples()).toBe(2);
      // Read back as null: the sentinel never leaks out of the store...
      expect(store.getSamples().map((r) => [r.indexCount, r.catalog])).toEqual([[1543, null], [200, 'json:/catalog-a']]);
      expect(series(store, 'json:/catalog-a')).toEqual([[T, 200]]);
      // ...and is what the key column actually holds.
      store.close();
      open = [];
      const raw = new DatabaseSync(dbPath, { readOnly: true });
      const stored = raw.prepare('SELECT catalog FROM catalog_samples WHERE index_count = 1543').all();
      raw.close();
      expect(stored.map((r) => r.catalog)).toEqual(['']);
    });

    it('stores a sample written without a catalog under the sentinel and upserts it on ts', () => {
      const store = openStore(path.join(tmpDir, 'activity.db'));
      store.recordSample(sample(T, 278, null));
      store.recordSample({ ...sample(T, 279, null), catalog: undefined });

      expect(store.countSamples()).toBe(1);
      expect(store.getSamples().map((r) => [r.indexCount, r.catalog])).toEqual([[279, null]]);
    });
  });

  it('a downsampled catalog window never picks up another catalog sharing its timestamps', () => {
    const store = openStore(path.join(tmpDir, 'activity.db'));
    // Both catalogs sample on the same 5-minute tick: every ts is shared.
    for (let i = 0; i < 300; i++) {
      store.recordSample(sample(T + i * MIN5, 100, 'json:/catalog-a'));
      store.recordSample(sample(T + i * MIN5, 17, 'json:/catalog-b'));
    }

    const a = store.getSampleWindow({ since: T, until: T + 300 * MIN5, maxPoints: 50, catalog: 'json:/catalog-a' });
    expect(a.bucketMs).toBeGreaterThan(0);
    expect(a.total).toBe(300);
    expect(a.rows.length).toBeGreaterThan(0);
    expect(a.rows.length).toBeLessThanOrEqual(50);
    expect(new Set(a.rows.map((r) => r.catalog))).toEqual(new Set(['json:/catalog-a']));
    expect(new Set(a.rows.map((r) => r.indexCount))).toEqual(new Set([100]));

    // Unscoped: still one row per bucket, not one per catalog sharing the bucket's ts.
    const all = store.getSampleWindow({ since: T, until: T + 300 * MIN5, maxPoints: 50 });
    expect(all.total).toBe(600);
    expect(all.rows.length).toBeGreaterThan(0);
    expect(all.rows.length).toBeLessThanOrEqual(50);
    const stamps = all.rows.map((r) => r.ts);
    expect(new Set(stamps).size).toBe(stamps.length);
  });

  it('importFrom carries a pre-#774 source row in as unattributed instead of dropping it', () => {
    const legacyPath = path.join(tmpDir, 'legacy.db');
    writeRawDb(legacyPath, PRE_774_DDL, [
      { ts: T - MIN5, index_count: 1543, usage_total: 0, signal_count: 0 },
    ]);
    const store = openStore(path.join(tmpDir, 'activity.db'));
    store.recordSample(sample(T, 200, 'json:/catalog-a'));

    expect(store.importFrom(legacyPath).samples).toBe(1);
    expect(store.getSamples().map((r) => [r.ts, r.indexCount, r.catalog])).toEqual([
      [T - MIN5, 1543, null],
      [T, 200, 'json:/catalog-a'],
    ]);
  });
});

/**
 * importFrom takes only source rows older than what the target already holds,
 * so a legacy database fills in history behind the live one. Since #781 the
 * target holds several catalogs' series side by side, so "older than the
 * target" has to mean older than that catalog's oldest row. Taken across the
 * whole table, one catalog's history (or one ancient unattributed row) hid
 * every other catalog's newer legacy rows. Follow-up of a finding on #827.
 */
describe('importFrom cuts off legacy samples per catalog', () => {
  const DAY = 24 * 60 * 60_000;
  const A = 'json:/catalog-a';
  const B = 'json:/catalog-b';

  /** A #781-shaped legacy source, written through the store. */
  function legacySource(rows: CatalogSampleRow[]): string {
    const legacyPath = path.join(tmpDir, 'legacy.db');
    const legacy = new SqliteActivityStore(legacyPath);
    for (const r of rows) legacy.recordSample(r);
    legacy.checkpoint();
    legacy.close();
    return legacyPath;
  }

  it('keeps legacy rows of a catalog the target has never sampled, at any age', () => {
    const store = openStore(path.join(tmpDir, 'activity.db'));
    store.recordSample(sample(T, 200, A));
    store.recordSample(sample(T + MIN5, 201, A));
    const legacyPath = legacySource([
      sample(T - MIN5, 17, B), // older than A's oldest row
      sample(T + MIN5, 18, B), // newer than A's oldest row, and in A's millisecond
      sample(T + DAY, 19, B), // newer than everything in the target
    ]);

    expect(store.importFrom(legacyPath).samples).toBe(3);
    expect(series(store, B)).toEqual([[T - MIN5, 17], [T + MIN5, 18], [T + DAY, 19]]);
    expect(series(store, A)).toEqual([[T, 200], [T + MIN5, 201]]);
  });

  it('one ancient unattributed row in the target does not block every catalog', () => {
    const dbPath = path.join(tmpDir, 'activity.db');
    // A pre-#774 row the rekey carries in under the '' sentinel.
    writeRawDb(dbPath, PRE_774_DDL, [{ ts: T - 10 * DAY, index_count: 1543, usage_total: 0, signal_count: 0 }]);
    const store = openStore(dbPath);
    const legacyPath = legacySource([sample(T, 200, A), sample(T + MIN5, 201, A)]);

    expect(store.importFrom(legacyPath).samples).toBe(2);
    expect(series(store, A)).toEqual([[T, 200], [T + MIN5, 201]]);
  });

  it('within one catalog, still takes only rows older than the target holds, and keeps the target values', () => {
    const store = openStore(path.join(tmpDir, 'activity.db'));
    store.recordSample(sample(T, 200, A));
    store.recordSample(sample(T + 2 * MIN5, 202, A));
    store.recordSample(sample(T - DAY, 17, B)); // B's older history must not lower A's cutoff
    const legacyPath = legacySource([
      sample(T - MIN5, 199, A),
      sample(T, 900, A), // same key as a target row: the target value stays
      sample(T + MIN5, 901, A), // inside A's live range: not history behind it
      sample(T + 3 * MIN5, 903, A),
    ]);

    expect(store.importFrom(legacyPath).samples).toBe(1);
    expect(series(store, A)).toEqual([[T - MIN5, 199], [T, 200], [T + 2 * MIN5, 202]]);
    expect(series(store, B)).toEqual([[T - DAY, 17]]);
  });

  it('re-importing the same mixed-catalog source adds nothing and reports nothing', () => {
    const store = openStore(path.join(tmpDir, 'activity.db'));
    store.recordSample(sample(T, 200, A));
    const legacyPath = legacySource([
      sample(T - MIN5, 199, A),
      sample(T - MIN5, 16, B),
      sample(T + MIN5, 18, B),
      sample(T + MIN5, 1543, null),
    ]);

    expect(store.importFrom(legacyPath).samples).toBe(4);
    const after = store.getSamples();
    expect(store.importFrom(legacyPath).samples).toBe(0);
    expect(store.getSamples()).toEqual(after);
    expect(store.countSamples()).toBe(5);
  });

  describe("unattributed ('') rows follow the same rule as a catalog", () => {
    it("are kept when only other catalogs' history is older", () => {
      const store = openStore(path.join(tmpDir, 'activity.db'));
      store.recordSample(sample(T - DAY, 200, A));
      const legacyPath = path.join(tmpDir, 'legacy.db');
      writeRawDb(legacyPath, PRE_774_DDL, [{ ts: T, index_count: 1543, usage_total: 0, signal_count: 0 }]);

      expect(store.importFrom(legacyPath).samples).toBe(1);
      expect(store.getSamples().map((r) => [r.ts, r.indexCount, r.catalog])).toEqual([
        [T - DAY, 200, A],
        [T, 1543, null],
      ]);
    });

    it("are cut off at the target's oldest unattributed row, whether the source wrote NULL or ''", () => {
      const store = openStore(path.join(tmpDir, 'activity.db'));
      store.recordSample(sample(T, 1543, null));
      const legacyPath = path.join(tmpDir, 'legacy.db');
      writeRawDb(legacyPath, POST_774_DDL, [
        { ts: T - 2 * MIN5, index_count: 1540, usage_total: 0, signal_count: 0, catalog: null },
        { ts: T - MIN5, index_count: 1541, usage_total: 0, signal_count: 0, catalog: '' },
        { ts: T + MIN5, index_count: 1544, usage_total: 0, signal_count: 0, catalog: null },
        { ts: T + 2 * MIN5, index_count: 1545, usage_total: 0, signal_count: 0, catalog: '' },
        { ts: T + 3 * MIN5, index_count: 17, usage_total: 0, signal_count: 0, catalog: B },
      ]);

      expect(store.importFrom(legacyPath).samples).toBe(3);
      expect(store.getSamples().map((r) => [r.ts, r.indexCount, r.catalog])).toEqual([
        [T - 2 * MIN5, 1540, null],
        [T - MIN5, 1541, null],
        [T, 1543, null],
        [T + 3 * MIN5, 17, B],
      ]);
    });
  });
});

describe('#782 merge-activity-dbs.mjs keeps catalog/instance', () => {
  function merge(target: string, ...shards: string[]): string {
    return execFileSync(process.execPath, [MERGE_SCRIPT, '--target', target, ...shards], { encoding: 'utf8' });
  }

  it('merges a post-#774 shard and the rows read back under their catalog', () => {
    const shard = path.join(tmpDir, 'shard.db');
    writeRawDb(shard, POST_774_DDL, [
      { ts: T, index_count: 200, usage_total: 9, signal_count: 4, sig_applied: 4, never_used: 196, catalog: 'json:/catalog-a', instance: '1@a' },
      { ts: T + MIN5, index_count: 17, usage_total: 0, signal_count: 0, catalog: 'json:/catalog-b', instance: '2@b' },
    ]);
    const target = path.join(tmpDir, 'merged', 'activity.db');
    merge(target, shard);

    const store = openStore(target);
    expect(store.getSamples({ catalog: 'json:/catalog-a' }).map((r) => [r.ts, r.indexCount, r.instance, r.sigApplied, r.neverUsed]))
      .toEqual([[T, 200, '1@a', 4, 196]]);
    expect(store.getSamples({ catalog: 'json:/catalog-b' }).map((r) => [r.ts, r.indexCount, r.instance]))
      .toEqual([[T + MIN5, 17, '2@b']]);
  });

  it('keeps two catalogs from different shards that sampled in the same millisecond', () => {
    const shardA = path.join(tmpDir, 'a.db');
    const shardB = path.join(tmpDir, 'b.db');
    writeRawDb(shardA, POST_774_DDL, [{ ts: T, index_count: 200, usage_total: 0, signal_count: 0, catalog: 'json:/catalog-a', instance: '1@a' }]);
    writeRawDb(shardB, POST_774_DDL, [{ ts: T, index_count: 17, usage_total: 0, signal_count: 0, catalog: 'json:/catalog-b', instance: '2@b' }]);
    const target = path.join(tmpDir, 'merged.db');
    merge(target, shardA, shardB);

    const store = openStore(target);
    expect(series(store, 'json:/catalog-a')).toEqual([[T, 200]]);
    expect(series(store, 'json:/catalog-b')).toEqual([[T, 17]]);
  });

  it('migrates an existing pre-fix target before inserting, so identities land', () => {
    const target = path.join(tmpDir, 'target.db');
    writeRawDb(target, PRE_774_DDL, [{ ts: T - MIN5, index_count: 1543, usage_total: 0, signal_count: 0 }]);
    const shard = path.join(tmpDir, 'shard.db');
    writeRawDb(shard, POST_774_DDL, [
      { ts: T - MIN5, index_count: 200, usage_total: 0, signal_count: 0, catalog: 'json:/catalog-a', instance: '1@a' },
    ]);
    merge(target, shard);

    const store = openStore(target);
    expect(store.getSamples().map((r) => [r.ts, r.indexCount, r.catalog])).toEqual([
      [T - MIN5, 1543, null],
      [T - MIN5, 200, 'json:/catalog-a'],
    ]);
  });

  it('still merges an older shard that has no identity columns, as unattributed rows', () => {
    const shard = path.join(tmpDir, 'old.db');
    writeRawDb(shard, PRE_774_DDL, [{ ts: T, index_count: 1543, usage_total: 2, signal_count: 1, sig_helpful: 1 }]);
    const target = path.join(tmpDir, 'merged.db');
    const out = merge(target, shard);

    expect(out).toMatch(/1 samples/);
    const store = openStore(target);
    expect(store.getSamples().map((r) => [r.ts, r.indexCount, r.usageTotal, r.sigHelpful, r.catalog, r.instance]))
      .toEqual([[T, 1543, 2, 1, null, null]]);
  });

  it('re-running the merge adds nothing', () => {
    const shard = path.join(tmpDir, 'shard.db');
    writeRawDb(shard, POST_774_DDL, [
      { ts: T - MIN5, index_count: 1543, usage_total: 0, signal_count: 0, catalog: null },
      { ts: T, index_count: 200, usage_total: 0, signal_count: 0, catalog: 'json:/catalog-a', instance: '1@a' },
    ]);
    const target = path.join(tmpDir, 'merged.db');
    merge(target, shard);
    merge(target, shard);

    const store = openStore(target);
    expect(store.getSamples().map((r) => [r.ts, r.indexCount, r.catalog])).toEqual([
      [T - MIN5, 1543, null],
      [T, 200, 'json:/catalog-a'],
    ]);
  });
});
