/**
 * #867 review round 2, the one-time JSON -> SQLite import: B2, S1, S5, N3.
 *
 *  B2 one unparseable file made every later start resume the whole import
 *     insert-only, which brought back entries purged or removed since.
 *  S1 a `pending:` claim left by a crashed import froze the first tool call
 *     for 120 s on every start for 10 minutes. Round 3: the preparation lock
 *     replaces owner checks and waiting; N3: a failed import is resumed.
 *  S5 usage was merged twice after a SQLite-to-JSON export wrote a snapshot.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { SqliteStore } from '../../../services/storage/sqliteStore.js';
import { importJsonOnce, MIGRATED_AT_KEY } from '../../../services/storage/jsonImportOnce.js';
import { SqliteUsageStore } from '../../../services/storage/sqliteUsageStore.js';

let root: string, dir: string, dbPath: string;
const savedUsagePath = process.env.INDEX_SERVER_USAGE_SNAPSHOT_PATH;

function record(id: string, body = `body ${id}`): Record<string, unknown> {
  return { id, title: `T ${id}`, body, priority: 50, audience: 'all', requirement: 'recommended', categories: ['x'], contentType: 'instruction', schemaVersion: '9', createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z', sourceHash: '' };
}
const writeRecord = (id: string, body?: string) => fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(record(id, body), null, 2));
/** One server start's import, on a fresh connection. */
function start(): ReturnType<typeof importJsonOnce> {
  const s = new SqliteStore(dbPath);
  try { return importJsonOnce(s, dir, dbPath); } finally { s.close(); }
}
function activeIds(): string[] {
  const s = new SqliteStore(dbPath);
  try { return s.load().entries.map(e => e.id).sort(); } finally { s.close(); }
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue867-r2-import-'));
  dir = path.join(root, 'instructions');
  fs.mkdirSync(dir);
  dbPath = path.join(root, 'data', 'index.db');
  fs.mkdirSync(path.dirname(dbPath));
  process.env.INDEX_SERVER_USAGE_SNAPSHOT_PATH = path.join(root, 'elsewhere', 'data', 'usage-snapshot.json');
});
afterEach(() => {
  vi.restoreAllMocks();
  if (savedUsagePath === undefined) delete process.env.INDEX_SERVER_USAGE_SNAPSHOT_PATH; else process.env.INDEX_SERVER_USAGE_SNAPSHOT_PATH = savedUsagePath;
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows */ }
});

describe('#867 B2: a retry never brings back removed or purged entries', () => {
  it('an unparseable file does not resurrect a purged or removed entry on later starts', () => {
    for (const id of ['keep', 'purged', 'removed']) writeRecord(id);
    fs.writeFileSync(path.join(dir, 'broken.json'), '{not json');
    start();
    expect(activeIds()).toEqual(['keep', 'purged', 'removed']);
    const s = new SqliteStore(dbPath);
    s.load();
    s.archive('purged', { archiveReason: 'manual' } as never);
    s.purge('purged');
    s.remove('removed');
    s.close();
    for (let i = 0; i < 3; i++) start(); // three more starts, broken.json still broken
    expect(activeIds(), 'a later start brought a purged or removed entry back').toEqual(['keep']);
  });

  it('the failed file itself is imported once it is fixed, and only its ids', () => {
    writeRecord('keep');
    fs.writeFileSync(path.join(dir, 'late.json'), '{not json');
    start();
    const s = new SqliteStore(dbPath); s.load(); s.remove('keep'); s.close();
    fs.writeFileSync(path.join(dir, 'late.json'), JSON.stringify(record('late'), null, 2));
    start();
    expect(activeIds()).toEqual(['late']);
  });

  it('an entry whose write failed is retried, and it alone', () => {
    for (const id of ['a', 'bad']) writeRecord(id);
    const real = SqliteStore.prototype.write;
    const spy = vi.spyOn(SqliteStore.prototype, 'write').mockImplementation(function (this: SqliteStore, ...args: Parameters<SqliteStore['write']>) {
      if (args[0].id === 'bad') throw new Error('disk I/O error (injected)');
      return real.apply(this, args);
    });
    start();
    spy.mockRestore();
    const s = new SqliteStore(dbPath); s.load(); s.remove('a'); s.close();
    start();
    expect(activeIds(), 'the retry re-added a removed id, or missed the failed one').toEqual(['bad']);
  });
});

describe('#867 B2: a failed file whose id was created and removed since is not re-added', () => {
  it('the retry skips an id the catalog has held since (high-water), even though its file never imported', () => {
    for (const id of ['a', 'bad']) writeRecord(id);
    const real = SqliteStore.prototype.write;
    const spy = vi.spyOn(SqliteStore.prototype, 'write').mockImplementation(function (this: SqliteStore, ...args: Parameters<SqliteStore['write']>) {
      if (args[0].id === 'bad') throw new Error('disk I/O error (injected)');
      return real.apply(this, args);
    });
    start();
    spy.mockRestore();
    // The user then adds 'bad' through the server and removes it again.
    const s = new SqliteStore(dbPath); s.load();
    s.write({ ...(record('bad') as object), schemaVersion: '4' } as never);
    s.remove('bad');
    s.close();
    start();
    expect(activeIds(), 'the retry brought back an id removed since').toEqual(['a']);
  });
});

describe('#867 S1/N3 (round 3): under the preparation lock a pending claim is always resumed', () => {
  // The caller holds the catalog's preparation lock (catalogPreparation.ts), which the OS releases when
  // its holder dies, so any `pending:` claim found here belongs to a process that is gone.
  for (const [label, at] of [['just now', new Date()], ['in the future (clock moved, review L4)', new Date(Date.now() + 3_600_000)], ['from long ago', new Date(Date.now() - 86_400_000)]] as const) {
    it(`a claim stamped ${label} is resumed at once, with no waiting`, () => {
      for (const id of ['a', 'b']) writeRecord(id);
      const s = new SqliteStore(dbPath);
      s.load();
      s.write({ ...(record('a') as object), schemaVersion: '4' } as never); // the dead import wrote one row
      s.setMeta(MIGRATED_AT_KEY, `pending:${at.toISOString()}`);
      s.close();
      const t0 = Date.now();
      const out = start();
      expect(Date.now() - t0, 'it waited on a claim nobody holds').toBeLessThan(3_000);
      expect(out.claim).toBe('resume');
      expect(activeIds()).toEqual(['a', 'b']);
    });
  }

  it('N3: a failed import keeps its claim, so the next attempt resumes it instead of adopting the half-filled DB', () => {
    for (const id of ['a', 'b', 'c']) writeRecord(id);
    // The rows are written, then the import's own bookkeeping fails (a full disk, a lock): it throws.
    const real = SqliteStore.prototype.setMeta;
    const spy = vi.spyOn(SqliteStore.prototype, 'setMeta').mockImplementation(function (this: SqliteStore, key: string, value: string) {
      if (key === 'json_import_failed_files') throw new Error('disk full (injected)');
      return real.call(this, key, value);
    });
    expect(() => start()).toThrow(/disk full/);
    spy.mockRestore();
    const s = new SqliteStore(dbPath);
    try { expect(s.getMeta(MIGRATED_AT_KEY), 'the failed import was marked done').toMatch(/^pending:/); } finally { s.close(); }
    const out = start();
    expect(out.claim, 'the half-filled DB was adopted (review N3)').toBe('resume');
    expect(activeIds()).toEqual(['a', 'b', 'c']);
  });
});

describe('#867 S5: a snapshot written after the import is never merged', () => {
  it('a usage snapshot written later (an export) leaves the counters alone', () => {
    writeRecord('a');
    start(); // no snapshot found
    const u = new SqliteUsageStore(dbPath);
    u.applyDeltas({ a: { retrieved: 1, applied: 3 } });
    u.close();
    const snap = process.env.INDEX_SERVER_USAGE_SNAPSHOT_PATH!;
    fs.mkdirSync(path.dirname(snap), { recursive: true });
    fs.writeFileSync(snap, JSON.stringify({ a: { usageCount: 4, retrievedCount: 1, appliedCount: 3 } })); // what an export writes
    start();
    const after = new SqliteUsageStore(dbPath);
    try { expect(after.readAll().a, 'the export was counted twice').toMatchObject({ usageCount: 4, appliedCount: 3 }); } finally { after.close(); }
  });
});
