/**
 * #677 item 3 on #791 (Tank, red-first), per Morpheus's ruling: on the SQLite
 * backend FTS5 is a CANDIDATE FILTER only and the shared ranker still scores,
 * so keyword search returns the same ids in the same order on both backends.
 * Run over the committed eval fixture (358 entries) and its 43 queries, plus
 * a compound identifier and a category query. Also: the filter is really used
 * on sqlite (else the parity is vacuous), and MUTATION=0 keeps the in-memory
 * path (no FTS query).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import { _resetIndexContextStateForTests } from '../../services/indexContext';
import { closeStoreHandles } from '../../services/storage/storeHandles';
import { migrateJsonToSqlite } from '../../services/storage/migrationEngine';
import { SqliteStore } from '../../services/storage/sqliteStore';
import { handleInstructionsSearch } from '../../services/handlers.search';

const KEYS = ['INDEX_SERVER_DIR', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH', 'INDEX_SERVER_MUTATION',
  'INDEX_SERVER_AUTO_SEED', 'INDEX_SERVER_SQLITE_MIGRATE_ON_START', 'INDEX_SERVER_SEMANTIC_ENABLED'] as const;
const saved = Object.fromEntries(KEYS.map(k => [k, process.env[k]]));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fts-parity-'));
const dir = path.join(root, 'catalog');
const dbPath = path.join(root, 'index.db');

type Q = { q: string; includeCategories?: boolean };
const fixtureQueries = (JSON.parse(fs.readFileSync(path.join(process.cwd(), 'eval', 'queries.json'), 'utf8')) as { queries?: Array<{ q: string }> } | Array<{ q: string }>);
const QUERIES: Q[] = [
  ...(Array.isArray(fixtureQueries) ? fixtureQueries : fixtureQueries.queries ?? []).map(x => ({ q: x.q })),
  { q: 'gc_grace' },
  { q: 'retry backoff', includeCategories: true },
];

function use(backend: 'json' | 'sqlite', mutation: '0' | '1'): void {
  closeStoreHandles();
  Object.assign(process.env, { INDEX_SERVER_DIR: dir, INDEX_SERVER_STORAGE_BACKEND: backend, INDEX_SERVER_SQLITE_PATH: dbPath, INDEX_SERVER_MUTATION: mutation });
  reloadRuntimeConfig();
  _resetIndexContextStateForTests();
}
async function run(): Promise<string[][]> {
  const out: string[][] = [];
  for (const { q, includeCategories } of QUERIES) {
    const r = await handleInstructionsSearch({ searchString: q, mode: 'keyword', limit: 10, ...(includeCategories ? { includeCategories } : {}) });
    out.push(r.results.map(x => x.instructionId));
  }
  return out;
}

beforeAll(() => {
  Object.assign(process.env, { INDEX_SERVER_AUTO_SEED: '0', INDEX_SERVER_SQLITE_MIGRATE_ON_START: '0', INDEX_SERVER_SEMANTIC_ENABLED: '0' });
  fs.mkdirSync(dir, { recursive: true });
  const catalog = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'eval', 'fixture', 'catalog.json'), 'utf8')) as Array<{ id: string }>;
  for (const e of catalog) fs.writeFileSync(path.join(dir, `${e.id}.json`), JSON.stringify(e, null, 2));
  // Built by migrateJsonToSqlite, the path an existing JSON catalog takes. It must derive semanticSummary
  // like the JSON loader (#791 F1), or summary-less entries rank differently on sqlite.
  const res = migrateJsonToSqlite(dir, dbPath, { usageSnapshotPath: null });
  expect(res.errors, 'precondition: the fixture migrates cleanly').toEqual([]);
});
afterAll(() => {
  closeStoreHandles();
  for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  reloadRuntimeConfig();
  _resetIndexContextStateForTests();
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ }
});

describe('#677 item 3: SQLite FTS5 candidate filter keeps JSON/SQLite parity', () => {
  it(`all ${QUERIES.length} queries: same ids in the same order on both backends, and the FTS filter is used on sqlite`, async () => {
    use('json', '1');
    const json = await run();
    expect(json.filter(r => r.length > 0).length, 'precondition: the JSON backend finds results').toBeGreaterThan(30);
    const spy = vi.spyOn(SqliteStore.prototype, 'ftsMatchIds' as never);
    use('sqlite', '1');
    const sqlite = await run();
    expect(spy, 'the sqlite backend never queried FTS: the candidate filter is not in use').toHaveBeenCalled();
    spy.mockRestore();
    QUERIES.forEach((q, i) => expect(sqlite[i], `query ${JSON.stringify(q.q)} ranks differently on sqlite`).toEqual(json[i]));
  });

  it('MUTATION=0 on sqlite keeps the in-memory path: no FTS query, same results', async () => {
    use('json', '1');
    const json = await run();
    const spy = vi.spyOn(SqliteStore.prototype, 'ftsMatchIds' as never);
    use('sqlite', '0');
    const ro = await run();
    expect(spy, 'a read-only (MUTATION=0) search queried FTS').not.toHaveBeenCalled();
    spy.mockRestore();
    expect(ro).toEqual(json);
  });
});
