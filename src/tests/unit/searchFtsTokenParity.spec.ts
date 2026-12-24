/**
 * #791 B1 (Trinity co-review, Morpheus's ruling): FTS5's unicode61 tokenizer
 * (Unicode 6.1 tables, its own folding) and the keyword ranker split and fold
 * some text differently. Before the fix the FTS candidate filter dropped such
 * entries, and its document frequencies counted FTS hits the ranker rejects:
 *  - "Run the 🧪harness" (an emoji newer than 6.1 is a token char to FTS):
 *    "harness" found it on JSON, not on sqlite;
 *  - "한국어" (the ranker matches NFD jamo, FTS indexes syllables) and
 *    "йогурт" (the ranker strips the breve, FTS keeps "й"): same;
 *  - "οδοσ" and "gc_grace": FTS also hits "ΟΔΟΣ" and "gc, grace", which the
 *    ranker does not match, so sqlite scored with a larger df.
 * Each such entry is now a candidate on every query and df is counted over the
 * candidates: every query returns the same ids, order AND scores on both
 * backends, with the FTS filter in use.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import { _resetIndexContextStateForTests } from '../../services/indexContext';
import { closeStoreHandles } from '../../services/storage/storeHandles';
import { SqliteStore } from '../../services/storage/sqliteStore';
import { migrateJsonToSqlite } from '../../services/storage/migrationEngine';
import { handleInstructionsSearch } from '../../services/handlers.search';

const KEYS = ['INDEX_SERVER_DIR', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH', 'INDEX_SERVER_MUTATION',
  'INDEX_SERVER_AUTO_SEED', 'INDEX_SERVER_SQLITE_MIGRATE_ON_START', 'INDEX_SERVER_SEMANTIC_ENABLED'] as const;
const saved = Object.fromEntries(KEYS.map(k => [k, process.env[k]]));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fts-token-parity-'));
const dir = path.join(root, 'catalog');
const dbPath = path.join(root, 'index.db');
const now = '2026-11-14T00:00:00.000Z';
// Each entry has its own summary, so a divergent char sits in one field only (body, title, summary or categories).
const mk = (id: string, body: string, extra: Record<string, unknown> = {}) => ({
  id, title: `Entry ${id}`, body, semanticSummary: `Summary for ${id}.`, priority: 50, audience: 'all', requirement: 'recommended',
  categories: ['probe'], contentType: 'instruction', createdAt: now, updatedAt: now, ...extra,
});
const CATALOG = [
  mk('emoji-glued', 'Run the \u{1F9EA}harness before every merge.'),
  mk('harness-plain', 'The harness lives under scripts.'),
  mk('melt-glued', 'Recovery after a \u{1FAE0}meltdown of the queue.'),
  mk('sigma-upper', 'ΟΔΟΣ is the road naming rule.'),
  mk('sigma-lower', 'οδοσ is the path naming rule.'),
  mk('gc-ident', 'Set gc_grace_seconds per table.'),
  mk('gc-comma', 'Notes on gc, grace periods and tombstones.'),
  mk('hangul', '한국어 검색 가이드'),
  mk('cyrillic', 'Рецепт: йогурт без сахара.'),
  mk('title-glued', 'Plain body words.', { title: 'The 🧪checklist' }),
  mk('category-glued', 'Plain body words.', { categories: ['🧪ops'] }),
  mk('summary-glued', 'Plain body words.', { semanticSummary: 'The 🧪linting gate.' }),
  mk('control', 'Unrelated gardening advice.'),
];
type Q = { q: string; includeCategories?: boolean };
const QUERIES: Q[] = ['harness', 'meltdown', 'οδος', 'οδοσ', 'gc_grace', '한국어', 'йогурт', 'naming rule', 'scripts', 'checklist', 'linting']
  .map((q): Q => ({ q })).concat([{ q: 'ops', includeCategories: true }]);
const at = (q: string) => QUERIES.findIndex(x => x.q === q);

function use(backend: 'json' | 'sqlite'): void {
  closeStoreHandles();
  Object.assign(process.env, { INDEX_SERVER_DIR: dir, INDEX_SERVER_STORAGE_BACKEND: backend, INDEX_SERVER_SQLITE_PATH: dbPath, INDEX_SERVER_MUTATION: '1' });
  reloadRuntimeConfig();
  _resetIndexContextStateForTests();
}
async function run(): Promise<Array<Array<{ id: string; score: number }>>> {
  const out: Array<Array<{ id: string; score: number }>> = [];
  for (const { q, includeCategories } of QUERIES) {
    const r = await handleInstructionsSearch({ searchString: q, mode: 'keyword', limit: 20, ...(includeCategories ? { includeCategories } : {}) });
    out.push(r.results.map(x => ({ id: x.instructionId, score: x.relevanceScore })));
  }
  return out;
}

beforeAll(() => {
  Object.assign(process.env, { INDEX_SERVER_AUTO_SEED: '0', INDEX_SERVER_SQLITE_MIGRATE_ON_START: '0', INDEX_SERVER_SEMANTIC_ENABLED: '0' });
  fs.mkdirSync(dir, { recursive: true });
  for (const e of CATALOG) fs.writeFileSync(path.join(dir, `${e.id}.json`), JSON.stringify(e, null, 2));
  expect(migrateJsonToSqlite(dir, dbPath, { usageSnapshotPath: null }).errors).toEqual([]);
});
afterAll(() => {
  closeStoreHandles();
  for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  reloadRuntimeConfig();
  _resetIndexContextStateForTests();
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ }
});

describe('#791 B1: entries FTS5 tokenizes differently from the ranker keep JSON/SQLite parity', () => {
  it(`all ${QUERIES.length} queries: same ids, order and scores on both backends, with the FTS filter in use`, async () => {
    use('json');
    const json = await run();
    const ids = (i: number) => json[i].map(r => r.id);
    expect(ids(at('harness')), 'precondition: JSON finds the emoji-glued entry').toContain('emoji-glued');
    expect(ids(at('한국어')), 'precondition: JSON finds the Hangul entry').toContain('hangul');
    expect(ids(at('йогурт')), 'precondition: JSON finds the Cyrillic entry').toContain('cyrillic');
    expect(ids(at('οδοσ')), 'precondition: the ranker does not match ΟΔΟΣ for "οδοσ"').toEqual(['sigma-lower']);
    expect(ids(at('checklist')), 'precondition: JSON finds the title-glued entry').toContain('title-glued');
    expect(ids(at('linting')), 'precondition: JSON finds the summary-glued entry').toContain('summary-glued');
    expect(ids(at('ops')), 'precondition: JSON finds the category-glued entry').toContain('category-glued');
    const spy = vi.spyOn(SqliteStore.prototype, 'ftsMatchIds' as never);
    use('sqlite');
    const sqlite = await run();
    expect(spy, 'the sqlite backend never queried FTS: the candidate filter is not in use').toHaveBeenCalled();
    spy.mockRestore();
    QUERIES.forEach((q, i) => expect(sqlite[i], `query ${JSON.stringify(q.q)} differs on sqlite`).toEqual(json[i]));
  });
});
