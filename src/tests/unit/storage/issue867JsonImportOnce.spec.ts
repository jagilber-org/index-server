/**
 * #867 S5, S6, S7, S8: the one-time JSON -> SQLite import (jsonImportOnce.ts).
 *
 *  S8 an import with per-file errors stamped `migrated_at` anyway, so the
 *     failed entries were never retried.
 *  S7 a second process starting during the import saw the `pending:` claim,
 *     imported nothing, and served an empty catalog until it next reloaded
 *     (measured: `list count 0` for about 3 s, 4 of 4 runs).
 *  S5 usage counters came only from `<cwd>/data/usage-snapshot.json`; a first
 *     start from another working directory imported none, and the marker kept
 *     a later start from the right directory from ever merging them.
 *  S6 JSON edited or added after the import was ignored with no log line.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { SqliteStore } from '../../../services/storage/sqliteStore.js';
import { importJsonOnce } from '../../../services/storage/jsonImportOnce.js';
import { SqliteUsageStore } from '../../../services/storage/sqliteUsageStore.js';

let root: string, dir: string, dbPath: string;
const savedUsagePath = process.env.INDEX_SERVER_USAGE_SNAPSHOT_PATH;

function record(id: string, body = `body ${id}`): Record<string, unknown> {
  return { id, title: `T ${id}`, body, priority: 50, audience: 'all', requirement: 'recommended', categories: ['x'], contentType: 'instruction', schemaVersion: '9', createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z', sourceHash: '' };
}
const writeRecord = (id: string, body?: string) => fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(record(id, body), null, 2));
function run(): ReturnType<typeof importJsonOnce> {
  const s = new SqliteStore(dbPath);
  try { return importJsonOnce(s, dir, dbPath); } finally { s.close(); }
}
function ids(): string[] {
  const s = new SqliteStore(dbPath);
  try { return s.load().entries.map(e => e.id).sort(); } finally { s.close(); }
}
function usage(id: string): Record<string, unknown> | undefined {
  const u = new SqliteUsageStore(dbPath);
  try { return u.readAll()[id] as Record<string, unknown> | undefined; } finally { u.close(); }
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue867-import-'));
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

describe('#867 S8: an import with errors is retried, not marked done', () => {
  it('a file that failed to import is imported on the next start', () => {
    for (const id of ['a', 'b', 'bad']) writeRecord(id);
    const real = SqliteStore.prototype.write;
    const spy = vi.spyOn(SqliteStore.prototype, 'write').mockImplementation(function (this: SqliteStore, ...args: Parameters<SqliteStore['write']>) {
      if (args[0].id === 'bad') throw new Error('disk I/O error (injected)');
      return real.apply(this, args);
    });
    run();
    spy.mockRestore();
    expect(ids(), 'fixture: bad failed').toEqual(['a', 'b']);

    run(); // the next start
    expect(ids(), 'the failed entry was never retried').toEqual(['a', 'b', 'bad']);
  });
});

// #867 S7 (a second process waits for the first one's import) moved to catalog preparation in round 3:
// the waiting process never calls importJsonOnce while another holds the preparation lock
// (issue867Round3Preparation.spec.ts and the multi-process harness).

describe('#867 S5: usage counters are merged once, even when the first start could not find them', () => {
  it('a later start whose usage snapshot exists merges it, exactly once', () => {
    writeRecord('a');
    run(); // first start: no snapshot at the configured path
    expect(usage('a')?.usageCount ?? 0).toBe(0);

    const snap = process.env.INDEX_SERVER_USAGE_SNAPSHOT_PATH!;
    fs.mkdirSync(path.dirname(snap), { recursive: true });
    fs.writeFileSync(snap, JSON.stringify({ a: { usageCount: 5, retrievedCount: 4, appliedCount: 1, lastSignal: 'helpful', lastUsedAt: '2026-09-02T00:00:00.000Z' } }));
    const before = new Date(Date.now() - 3_600_000); // the JSON backend wrote it before the import (review S5: a later file is our own export)
    fs.utimesSync(snap, before, before);
    run();
    expect(usage('a'), 'the JSON-backend counters never reached SQLite').toMatchObject({ usageCount: 5, retrievedCount: 4, appliedCount: 1, lastSignal: 'helpful' });
    run();
    expect(usage('a')?.usageCount, 'merged twice').toBe(5);
  });

  it('the first start finds the snapshot beside the catalog when the working directory has none', () => {
    const workingDir = fs.mkdtempSync(path.join(root, 'cwd-'));
    vi.spyOn(process, 'cwd').mockReturnValue(workingDir);
    delete process.env.INDEX_SERVER_USAGE_SNAPSHOT_PATH;
    writeRecord('a');
    const beside = path.join(root, 'data', 'usage-snapshot.json'); // <dirname(INDEX_SERVER_DIR)>/data
    fs.writeFileSync(beside, JSON.stringify({ a: { usageCount: 3, retrievedCount: 3, appliedCount: 0 } }));
    run();
    expect(usage('a')?.usageCount).toBe(3);
  });
});

describe('#867 S6: JSON changed after the import is reported', () => {
  it('reports the drift once per change', () => {
    writeRecord('a');
    run();
    expect(run().drift, 'nothing changed: no report').toBeUndefined();

    writeRecord('a', 'edited by hand after the import');
    writeRecord('b');
    const out = run();
    expect(out.drift?.differing).toEqual(['a']);
    expect(out.drift?.missing).toEqual(['b']);
    expect(ids(), 'still never imported').toEqual(['a']);
    expect(run().drift, 'reported again with no further change').toBeUndefined();
  });
});
