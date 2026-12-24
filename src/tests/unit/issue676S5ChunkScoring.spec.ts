/**
 * #676 S5 (design_676_body_vectors.md §5.1, §5.2, §6.1, §7.3): with
 * INDEX_SERVER_SEMANTIC_BODY_CHUNKS=1, semantic search scores an entry by
 * max(summary similarity, best body-chunk similarity). The chunk vectors come
 * from one packed Float32Array per process and store, filled by S3's
 * single-transaction loadChunks() and refreshed only when the store
 * generation moves. Search only reads chunks; S4's builder writes them.
 *
 * Rows:
 *  F   flag off: results byte-identical to the summary-only ranking, and the
 *      chunk tables are never read.
 *  B   flag on: a body-only query ranks the entry whose best chunk matches first.
 *  X   the score is the max: not a sum, not a mean, not best-chunk-only.
 *  N   an entry with no chunks keeps its summary score.
 *  G   no generation move, no reload; a move by another connection reloads
 *      once and serves the new vector.
 *  T   a commit that lands right after loadChunks() is served on the next
 *      search: the cache records the snapshot's own generation.
 *  P   packed: one Float32Array of chunks x dims, `bytes` = chunks x dims x 4
 *      (S6a's meaning), the very buffer loadChunks() returned, reused by
 *      every search. The stats seam returns counts only, never the buffer.
 *  RO  a read-only store scores chunks and writes nothing.
 *  S   a missing or different stamp (model, geometry) scores summary-only,
 *      and the cache is keyed on the expected stamp as well as the generation:
 *      a model, geometry or derivation change at the same generation misses.
 *  U   JSON store or read-only schema 1: summary-only, one WARN per store.
 *  E   a loadChunks() that throws scores summary-only (one WARN), not keyword;
 *      a persistent failure is retried each search and still WARNs once.
 *  NF  a NaN or Infinity chunk is skipped; it never removes its entry.
 *  M   the cosine arithmetic: dims mismatch, zero vectors, non-unit vectors.
 *
 * Mutants (red/green evidence in the PR): mean instead of max (X), best chunk
 * only (X), flag ignored (F), no generation check (G), generation read after
 * the load (T), unpacked per-vector cache (P), stale-stamp chunks used (S),
 * WARN not latched (U), stamp left out of the cache hit (S), buffer returned
 * by the stats seam (P), loadChunks() unguarded (E), non-finite similarity
 * kept (NF), dims guard, zero-denominator guard or either norm replaced (M),
 * stamp key missing geometry or derivation (S), load-failure WARN not latched (E).
 *
 * Every vector is [s, sqrt(1 - s^2), 0, 0] against the query [1, 0, 0, 0], so
 * its cosine similarity is s to float32 precision. Row M scales both sides.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { hasSqliteVec } from './storage/sqliteVecAvailable';
import { SqliteEmbeddingStore } from '../../services/storage/sqliteEmbeddingStore';
import { JsonEmbeddingStore } from '../../services/storage/jsonEmbeddingStore';
import type { EmbeddingChunkRow, EmbeddingChunkStamp, IEmbeddingStore } from '../../services/storage/types';
import { CHUNK_DERIVATION_VERSION, chunkGeometryKey } from '../../services/embeddingChunker';
import { DEFAULT_CHUNK_GEOMETRY } from '../../config/featureConfig';
import { compareByScoreThenId } from '../../services/searchAnyTerm';

const DIMS = 4;
const MODEL = 'Xenova/all-MiniLM-L6-v2';
const Q = new Float32Array([1, 0, 0, 0]);
const ROOT = path.join(process.cwd(), 'tmp', `issue676-s5-${process.pid}-${Date.now()}`);
/** The stamp the handler expects at the default config, from S2's own exports (no restated literals). */
const STAMP: EmbeddingChunkStamp = {
  geometry: chunkGeometryKey(DEFAULT_CHUNK_GEOMETRY),
  derivation: String(CHUNK_DERIVATION_VERSION),
  model: MODEL,
};
const MOCK_LOGGING = { level: 'warn', verbose: false, json: false, sync: false, diagnostics: false, protocol: false, sentinelRequested: false };

type ChunkStats = { chunks: number; dims: number; bytes: number; lastSeenGeneration: string | undefined };
/** The S5 exports, typed here so this spec compiles against main, where they do not exist yet. */
interface S5Service {
  cosineSimilarity(a: Float32Array, b: Float32Array): number;
  bestChunkSimilarities?(queryVec: Float32Array, store: IEmbeddingStore, expected: EmbeddingChunkStamp): Map<string, number>;
  embeddingChunkCacheStats?(store: IEmbeddingStore): ChunkStats | null;
}
interface S5Chunker { chunkStampFor?(model: string, geometry: typeof DEFAULT_CHUNK_GEOMETRY): EmbeddingChunkStamp }

function vecFor(s: number, scale = 1): Float32Array {
  return new Float32Array([s * scale, Math.sqrt(1 - s * s) * scale, 0, 0]);
}

function chunks(id: string, sims: number[], tag = 'k', scale = 1): EmbeddingChunkRow[] {
  return sims.map((s, ix) => ({ instructionId: id, chunkIx: ix, textKey: `${tag}-${id}-${ix}`, tokenStart: ix * 222, tokenEnd: ix * 222 + 254, vector: vecFor(s, scale) }));
}

function entry(id: string) {
  return {
    id, title: `Entry ${id}`, body: `${id} body`, priority: 50, audience: 'all', requirement: 'recommended',
    categories: ['test'], contentType: 'instruction', sourceHash: `h-${id}`, schemaVersion: '1',
    createdAt: '2025-01-01T00:00:00Z', updatedAt: '2025-01-01T00:00:00Z',
  };
}

let n = 0;
const opened: IEmbeddingStore[] = [];
function track<T extends IEmbeddingStore>(s: T): T { opened.push(s); return s; }
function newDbPath(): string { return path.join(ROOT, `e${n++}.db`); }

/** A writable store on a fresh DB, stamped `stamp` (or unstamped), holding `sets`. */
function seed(sets: Record<string, number[]>, stamp: EmbeddingChunkStamp | null = STAMP, dbPath = newDbPath()): { dbPath: string; writer: SqliteEmbeddingStore } {
  const writer = track(new SqliteEmbeddingStore(dbPath, DIMS));
  if (stamp) writer.setChunkStamp(stamp);
  for (const [id, sims] of Object.entries(sets)) writer.replaceChunksForEntry(id, chunks(id, sims));
  return { dbPath, writer };
}

async function freshService(): Promise<S5Service> {
  vi.resetModules();
  return await import('../../services/embeddingService.js') as unknown as S5Service;
}

let embedText: ReturnType<typeof vi.fn>;
let getInstructionEmbeddings: ReturnType<typeof vi.fn>;

/** handleInstructionsSearch over `summaries` (id -> summary similarity), searching `store`. */
async function loadHandler(store: IEmbeddingStore, summaries: Record<string, number>, bodyChunks: boolean) {
  vi.resetModules();
  const list = Object.keys(summaries).map(entry);
  vi.doMock('../../services/indexContext', () => ({
    ensureLoaded: () => ({
      loadedAt: new Date().toISOString(), hash: 'hash-676-s5', byId: new Map(list.map(e => [e.id, e])),
      list, fileCount: list.length, versionMTime: 0, versionToken: 'v1',
    }),
  }));
  vi.doMock('../../config/runtimeConfig', () => ({
    getRuntimeConfig: () => ({
      instructions: { defaultPageSize: 50 },
      index: { autoUsageTrack: false, omitZeroResultQuery: false },
      logging: MOCK_LOGGING,
      mutation: { enabled: true },
      semantic: {
        enabled: true, model: MODEL, cacheDir: path.join(ROOT, 'models'), embeddingPath: path.join(ROOT, 'embeddings.json'),
        device: 'cpu', localOnly: true, bodyChunks, chunkGeometry: { ...DEFAULT_CHUNK_GEOMETRY },
      },
    }),
  }));
  vi.doMock('../../services/storage/factory', async () => ({
    ...(await vi.importActual('../../services/storage/factory') as object), getEmbeddingStore: () => store,
  }));
  embedText = vi.fn().mockResolvedValue(Q);
  getInstructionEmbeddings = vi.fn().mockResolvedValue(Object.fromEntries(Object.entries(summaries).map(([id, s]) => [id, vecFor(s)])));
  vi.doMock('../../services/embeddingService', async () => ({
    ...(await vi.importActual('../../services/embeddingService') as object), embedText, getInstructionEmbeddings,
  }));
  const mod = await import('../../services/handlers.search.js');
  // The actual module the mock spreads: the same chunk cache, without the strict mock's missing-export throw.
  const svc = await vi.importActual('../../services/embeddingService') as unknown as S5Service;
  const search = async () => {
    const r = await mod.handleInstructionsSearch({ keywords: ['anything'], mode: 'semantic' });
    return { ids: r.results.map(x => x.instructionId), scores: Object.fromEntries(r.results.map(x => [x.instructionId, x.relevanceScore])), r };
  };
  return { search, svc };
}

/** What the summary-only handler returns (S1 on main): float sort, id tie-break, then the integer score. */
function summaryOnlyOracle(svc: S5Service, summaries: Record<string, number>) {
  const scored = Object.entries(summaries)
    .map(([id, s]) => ({ instructionId: id, relevanceScore: svc.cosineSimilarity(Q, vecFor(s)), matchedFields: ['body'] }))
    .filter(x => x.relevanceScore > 0);
  scored.sort(compareByScoreThenId);
  return { results: scored.map(r => ({ ...r, relevanceScore: Math.round(r.relevanceScore * 100) })), totalMatches: scored.length };
}

function chunkWarns(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls.filter(c => c[0] === 'WARN' && /chunk/i.test(String(c[1]))).map(c => String(c[1]));
}

const SUMMARIES = { 'a-summary': 0.8, 'b-body': 0.2, 'c-mid': 0.5 };
const CHUNKS = { 'a-summary': [0.1], 'b-body': [0.3, 0.95] };

describe.skipIf(!hasSqliteVec)('#676 S5: packed chunk cache and max(summary, best chunk)', () => { // SKIP_OK: environment-gated: requires sqlite-vec native module
  beforeAll(() => fs.mkdirSync(ROOT, { recursive: true }));
  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('../../services/indexContext');
    vi.doUnmock('../../config/runtimeConfig');
    vi.doUnmock('../../services/storage/factory');
    vi.doUnmock('../../services/embeddingService');
    while (opened.length) { try { opened.pop()!.close(); } catch { /* already closed */ } }
  });
  afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

  it('F: flag off gives results byte-identical to the summary-only ranking and never reads the chunk tables', async () => {
    const { dbPath } = seed(CHUNKS);
    const reader = track(new SqliteEmbeddingStore(dbPath, DIMS));
    const load = vi.spyOn(reader, 'loadChunks');
    const { search, svc } = await loadHandler(reader, SUMMARIES, false);
    const { r } = await search();
    const oracle = summaryOnlyOracle(svc, SUMMARIES);
    expect(JSON.stringify(r.results)).toBe(JSON.stringify(oracle.results));
    expect(r.totalMatches).toBe(oracle.totalMatches);
    expect(r.results.map(x => x.instructionId), 'fixture: summary order').toEqual(['a-summary', 'c-mid', 'b-body']);
    expect(load, 'flag off: the chunk tables are never read').not.toHaveBeenCalled();
    expect(svc.embeddingChunkCacheStats?.(reader) ?? null, 'flag off: no chunk cache').toBeNull();
  });

  it('B: flag on, a body-only query ranks the entry whose best chunk matches first', async () => {
    const { dbPath } = seed(CHUNKS);
    const { search } = await loadHandler(track(new SqliteEmbeddingStore(dbPath, DIMS)), SUMMARIES, true);
    const { ids, scores } = await search();
    expect(ids).toEqual(['b-body', 'a-summary', 'c-mid']);
    expect(scores).toEqual({ 'b-body': 95, 'a-summary': 80, 'c-mid': 50 });
  });

  it('X: the entry score is the max of summary and best chunk (not a sum, a mean, or the best chunk alone)', async () => {
    // single-strong: summary 0.6, chunks 0.9/0.1/0.1 -> 0.9. Mean of top-2 gives 0.75, a sum > 1, a chunk mean 0.37.
    // paraphrase: summary 0.88 beats its own best chunk 0.3 -> 0.88. Best-chunk-only gives 0.3.
    const summaries = { 'single-strong': 0.6, paraphrase: 0.88, 'summary-085': 0.85 };
    const { dbPath } = seed({ 'single-strong': [0.9, 0.1, 0.1], paraphrase: [0.3] });
    const { search } = await loadHandler(track(new SqliteEmbeddingStore(dbPath, DIMS)), summaries, true);
    const { ids, scores } = await search();
    expect(scores).toEqual({ 'single-strong': 90, paraphrase: 88, 'summary-085': 85 });
    expect(ids).toEqual(['single-strong', 'paraphrase', 'summary-085']);
  });

  it('N: an entry with no chunks falls back to its summary score', async () => {
    const { dbPath } = seed({ 'b-body': [0.95] });
    const { search, svc } = await loadHandler(track(new SqliteEmbeddingStore(dbPath, DIMS)), SUMMARIES, true);
    const { scores } = await search();
    expect(scores['a-summary']).toBe(80);
    expect(scores['c-mid']).toBe(50);
    expect(scores['b-body'], 'control: chunks are scored in this run').toBe(95);
    expect(svc.embeddingChunkCacheStats?.(track(new SqliteEmbeddingStore(dbPath, DIMS))) ?? null, 'cache is per store object').toBeNull();
  });

  it('G: no generation move means no reload; a move by another connection reloads once and serves the new vector', async () => {
    const { dbPath, writer } = seed({ 'b-body': [0.3] });
    const reader = track(new SqliteEmbeddingStore(dbPath, DIMS));
    const load = vi.spyOn(reader, 'loadChunks');
    const { search, svc } = await loadHandler(reader, SUMMARIES, true);
    expect((await search()).scores['b-body']).toBe(30);
    expect((await search()).scores['b-body']).toBe(30);
    expect(load, 'two searches, generation unchanged: one load').toHaveBeenCalledTimes(1);
    writer.replaceChunksForEntry('b-body', chunks('b-body', [0.9], 'v2'));
    const moved = await search();
    expect(moved.ids[0]).toBe('b-body');
    expect(moved.scores['b-body']).toBe(90);
    expect(load, 'the move reloads once').toHaveBeenCalledTimes(2);
    await search();
    expect(load, 'and not again until the next move').toHaveBeenCalledTimes(2);
    expect(svc.embeddingChunkCacheStats?.(reader)?.lastSeenGeneration).toBe(writer.generation());
  });

  it('T: a commit that lands right after loadChunks() is served on the next search', async () => {
    const { dbPath, writer } = seed({ 'b-body': [0.3] });
    const reader = track(new SqliteEmbeddingStore(dbPath, DIMS));
    const original = reader.loadChunks.bind(reader);
    const load = vi.spyOn(reader, 'loadChunks').mockImplementationOnce(() => {
      const snap = original();
      writer.replaceChunksForEntry('b-body', chunks('b-body', [0.9], 'v2'));
      return snap;
    });
    const { search, svc } = await loadHandler(reader, SUMMARIES, true);
    expect((await search()).scores['b-body'], 'the first search serves the snapshot it read').toBe(30);
    const genAfterCommit = writer.generation();
    expect(svc.embeddingChunkCacheStats?.(reader)?.lastSeenGeneration, 'the cache records the snapshot generation, not a later read').not.toBe(genAfterCommit);
    expect((await search()).scores['b-body'], 'the commit after the snapshot is served next').toBe(90);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('P: one packed Float32Array of chunks x dims, bytes = chunks x dims x 4, the loaded buffer reused by every search', async () => {
    const { dbPath } = seed({ 'a-summary': [0.1, 0.2], 'b-body': [0.3, 0.95], 'c-mid': [0.4] });
    const reader = track(new SqliteEmbeddingStore(dbPath, DIMS));
    const load = vi.spyOn(reader, 'loadChunks');
    const { search, svc } = await loadHandler(reader, SUMMARIES, true);
    expect((await search()).scores['b-body']).toBe(95);
    const stats = svc.embeddingChunkCacheStats?.(reader);
    expect(stats, 'the chunk cache seam exists').toBeTruthy();
    expect(stats!.chunks).toBe(5);
    expect(stats!.dims).toBe(DIMS);
    const snap = load.mock.results[0].value as { vectors: Float32Array };
    expect(snap.vectors).toBeInstanceOf(Float32Array);
    expect(snap.vectors.length, 'one buffer holds every vector').toBe(5 * DIMS);
    expect(stats!.bytes, 'bytes is the float32 payload (S6a)').toBe(5 * DIMS * 4);
    expect(stats!.bytes).toBe(snap.vectors.byteLength);
    // Identity, checked here because the seam returns counts only: write another
    // unit vector over b-body#1 (row 3; rows sort by id, then chunkIx) in the
    // snapshot's own buffer. With no reload, the next search sees it only if
    // the cache holds that very buffer.
    snap.vectors.set(vecFor(0.6), 3 * DIMS);
    expect((await search()).scores['b-body'], 'the snapshot buffer itself: no copy at load or per query').toBe(60);
    expect(load, 'no reload').toHaveBeenCalledTimes(1);
  });

  it('P: the stats seam returns counts only, never the vector buffer', async () => {
    const { dbPath } = seed(CHUNKS);
    const reader = track(new SqliteEmbeddingStore(dbPath, DIMS));
    const svc = await freshService();
    expect(svc.bestChunkSimilarities!(Q, reader, STAMP).size, 'control: chunks loaded').toBe(2);
    const stats = svc.embeddingChunkCacheStats!(reader)!;
    expect(Object.keys(stats).sort()).toEqual(['bytes', 'chunks', 'dims', 'lastSeenGeneration']);
    expect(Object.values(stats).some(v => ArrayBuffer.isView(v)), 'no typed array leaves the module').toBe(false);
    expect(stats).toEqual({ chunks: 3, dims: DIMS, bytes: 3 * DIMS * 4, lastSeenGeneration: reader.generation() });
  });

  it('RO: a read-only store scores chunks and writes nothing', async () => {
    const { dbPath, writer } = seed(CHUNKS);
    const genBefore = writer.generation();
    writer.close();
    const sha = (p: string) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
    const before = sha(dbPath);
    const ro = track(new SqliteEmbeddingStore(dbPath, DIMS, { readOnly: true }));
    const writes = (['save', 'replaceChunksForEntry', 'deleteChunksForEntries', 'setChunkStamp'] as const).map(m => vi.spyOn(ro, m));
    const svc = await freshService();
    const best = svc.bestChunkSimilarities!(Q, ro, STAMP);
    expect(best.get('b-body')).toBeCloseTo(0.95, 6);
    expect(best.get('a-summary')).toBeCloseTo(0.1, 6);
    svc.bestChunkSimilarities!(Q, ro, STAMP);
    for (const w of writes) expect(w).not.toHaveBeenCalled();
    expect(ro.generation()).toBe(genBefore);
    ro.close();
    expect(sha(dbPath), 'embeddings.db byte-equal').toBe(before);
  });

  it.each([
    ['a different model (model change)', { ...STAMP, model: 'Xenova/other-model' }],
    ['a different geometry', { ...STAMP, geometry: '128/16/32' }],
    ['no stamp at all', null],
  ] as const)('S: %s scores summary-only, never the stale chunk vectors', async (_label, stamp) => {
    const { dbPath } = seed(CHUNKS, stamp);
    const reader = track(new SqliteEmbeddingStore(dbPath, DIMS));
    expect(reader.loadChunks()!.rows.length, 'fixture: the stale rows are there').toBe(3);
    const { search, svc } = await loadHandler(reader, SUMMARIES, true);
    const { r } = await search();
    expect(JSON.stringify(r.results)).toBe(JSON.stringify(summaryOnlyOracle(svc, SUMMARIES).results));
    expect(svc.bestChunkSimilarities!(Q, reader, STAMP).size).toBe(0);
    expect(svc.embeddingChunkCacheStats!(reader)!.bytes, 'stale vectors are not held either').toBe(0);
  });

  it('S: the stamp the handler expects is chunkStampFor(model, geometry), equal to S2\'s exports', async () => {
    vi.resetModules();
    const chunker = await import('../../services/embeddingChunker.js') as unknown as S5Chunker;
    expect(chunker.chunkStampFor?.(MODEL, DEFAULT_CHUNK_GEOMETRY)).toEqual(STAMP);
    expect(chunker.chunkStampFor?.('m2', { tokens: 128, overlap: 16, maxChunks: 8 })).toEqual({ geometry: '128/16/8', derivation: STAMP.derivation, model: 'm2' });
  });

  const MODEL_B: EmbeddingChunkStamp = { ...STAMP, model: 'Xenova/other-model' };

  it('S: model-A chunks are not served for a model-B query at the same generation (the cache hit checks the stamp)', async () => {
    const { dbPath } = seed(CHUNKS);
    const reader = track(new SqliteEmbeddingStore(dbPath, DIMS));
    const load = vi.spyOn(reader, 'loadChunks');
    const gen = reader.generation();
    const svc = await freshService();
    expect(svc.bestChunkSimilarities!(Q, reader, STAMP).get('b-body'), 'control: model A scores its chunks').toBeCloseTo(0.95, 6);
    expect(svc.bestChunkSimilarities!(Q, reader, MODEL_B).size, 'model B: no model-A vectors').toBe(0);
    expect(svc.bestChunkSimilarities!(Q, reader, MODEL_B).size).toBe(0);
    expect(reader.generation(), 'fixture: the generation never moved').toBe(gen);
    expect(load, 'one load per stamp, cached under it').toHaveBeenCalledTimes(2);
  });

  it('S: a cache emptied under a mismatched stamp refills once the expected stamp is corrected, at the same generation', async () => {
    const { dbPath } = seed(CHUNKS);
    const reader = track(new SqliteEmbeddingStore(dbPath, DIMS));
    const gen = reader.generation();
    const svc = await freshService();
    expect(svc.bestChunkSimilarities!(Q, reader, MODEL_B).size, 'misconfigured: summary-only').toBe(0);
    expect(svc.embeddingChunkCacheStats!(reader)!.bytes).toBe(0);
    const best = svc.bestChunkSimilarities!(Q, reader, STAMP);
    expect(best.get('b-body'), 'config corrected: the chunks score again').toBeCloseTo(0.95, 6);
    expect(best.get('a-summary')).toBeCloseTo(0.1, 6);
    expect(reader.generation(), 'fixture: the generation never moved').toBe(gen);
  });

  it('U: a JSON store scores summary-only with one WARN per store', async () => {
    const json = track(new JsonEmbeddingStore(path.join(ROOT, `j${n++}.json`)));
    const svc = await freshService();
    const logger = await import('../../services/logger.js');
    const spy = vi.spyOn(logger, 'log');
    for (let i = 0; i < 3; i++) expect(svc.bestChunkSimilarities!(Q, json, STAMP).size).toBe(0);
    expect(chunkWarns(spy), 'one WARN, latched').toHaveLength(1);
    expect(chunkWarns(spy)[0]).toMatch(/summary-only/);
  });

  it('U: a read-only schema-1 DB (no chunk tables) scores summary-only with one WARN, across generation moves', async () => {
    const dbPath = newDbPath();
    const raw = new DatabaseSync(dbPath, { allowExtension: true } as Record<string, unknown>);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    (raw as DatabaseSync & { loadExtension(p: string): void }).loadExtension((require('sqlite-vec') as { getLoadablePath: () => string }).getLoadablePath());
    raw.exec('PRAGMA journal_mode = WAL');
    raw.exec('CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT)');
    raw.exec(`CREATE VIRTUAL TABLE embeddings USING vec0(instruction_id TEXT PRIMARY KEY, embedding float[${DIMS}])`);
    raw.exec('CREATE TABLE embedding_meta (instruction_id TEXT PRIMARY KEY, model_name TEXT NOT NULL, source_hash TEXT NOT NULL, index_hash TEXT NOT NULL, computed_at TEXT NOT NULL)');
    raw.exec("INSERT INTO metadata (key, value) VALUES ('embedding_generation', '7')");
    try {
      const ro = track(new SqliteEmbeddingStore(dbPath, DIMS, { readOnly: true }));
      expect(ro.chunksAvailable(), 'fixture: schema 1').toBe(false);
      const load = vi.spyOn(ro, 'loadChunks');
      const svc = await freshService();
      const logger = await import('../../services/logger.js');
      const spy = vi.spyOn(logger, 'log');
      for (let i = 0; i < 3; i++) {
        expect(svc.bestChunkSimilarities!(Q, ro, STAMP).size).toBe(0);
        raw.exec(`UPDATE metadata SET value = '${8 + i}' WHERE key = 'embedding_generation'`);
      }
      expect(load, 'each generation move re-checks').toHaveBeenCalledTimes(3);
      expect(chunkWarns(spy), 'one WARN, latched per store').toHaveLength(1);
      expect(chunkWarns(spy)[0]).toMatch(/summary-only/);
    } finally {
      raw.close();
    }
  });

  it('E: a loadChunks() that throws scores summary-only with one WARN, not the keyword fallback, and the next search retries', async () => {
    const { dbPath } = seed(CHUNKS);
    const reader = track(new SqliteEmbeddingStore(dbPath, DIMS));
    const load = vi.spyOn(reader, 'loadChunks').mockImplementationOnce(() => { throw new Error('database disk image is malformed'); });
    const { search, svc } = await loadHandler(reader, SUMMARIES, true);
    const logger = await import('../../services/logger.js');
    const spy = vi.spyOn(logger, 'log');
    const { r } = await search();
    expect(JSON.stringify(r.results), 'summary-scored, not keyword (which matches nothing here)').toBe(JSON.stringify(summaryOnlyOracle(svc, SUMMARIES).results));
    expect(chunkWarns(spy)).toHaveLength(1);
    expect(chunkWarns(spy)[0]).toMatch(/malformed/);
    expect((await search()).scores['b-body'], 'a failed load is not cached: the next search loads').toBe(95);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['-Infinity', -Infinity],
  ] as const)('NF: a %s chunk value is skipped and never removes its entry', async (_label, bad) => {
    // Writes reject non-finite values (validateChunkRows), so poke the loaded
    // buffer: bytes written below the API read back the same way.
    const { dbPath } = seed({ 'b-body': [0.3, 0.95], 'c-mid': [0.4] });
    const reader = track(new SqliteEmbeddingStore(dbPath, DIMS));
    const original = reader.loadChunks.bind(reader);
    vi.spyOn(reader, 'loadChunks').mockImplementation(() => {
      const snap = original()!;
      snap.vectors[0] = bad; // b-body#0, the first row: a later good chunk still counts
      snap.vectors[2 * DIMS] = bad; // c-mid#0, its only chunk: the summary score stands
      return snap;
    });
    const { search } = await loadHandler(reader, SUMMARIES, true);
    const { scores } = await search();
    expect(scores).toEqual({ 'b-body': 95, 'a-summary': 80, 'c-mid': 50 });
  });

  it('M: a query of other dims scores no chunk', async () => {
    const { dbPath } = seed(CHUNKS);
    const reader = track(new SqliteEmbeddingStore(dbPath, DIMS));
    const svc = await freshService();
    expect(svc.bestChunkSimilarities!(Q, reader, STAMP).size, 'control: the dims match').toBe(2);
    expect(svc.bestChunkSimilarities!(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0]), reader, STAMP).size, 'longer query').toBe(0);
    expect(svc.bestChunkSimilarities!(new Float32Array([1, 0, 0]), reader, STAMP).size, 'shorter query').toBe(0);
  });

  it('M: non-unit and zero vectors score exactly as cosineSimilarity does', async () => {
    const dbPath = newDbPath();
    const writer = track(new SqliteEmbeddingStore(dbPath, DIMS));
    writer.setChunkStamp(STAMP);
    writer.replaceChunksForEntry('scaled', [...chunks('scaled', [0.3], 'k', 2), ...chunks('scaled', [0.7], 'k2', 5).map(c => ({ ...c, chunkIx: 1 }))]);
    writer.replaceChunksForEntry('zero', [{ ...chunks('zero', [0])[0], vector: new Float32Array(DIMS) }]);
    const reader = track(new SqliteEmbeddingStore(dbPath, DIMS));
    const svc = await freshService();
    const q3 = new Float32Array([3, 0, 0, 0]);
    const best = svc.bestChunkSimilarities!(q3, reader, STAMP);
    expect(best.get('scaled'), 'both norms divide out: |q| = 3, |chunk| = 5').toBeCloseTo(0.7, 6);
    expect(best.get('scaled')).toBeCloseTo(svc.cosineSimilarity(q3, vecFor(0.7, 5)), 6);
    expect(best.get('zero'), 'a zero chunk scores 0, as cosineSimilarity does').toBe(0);
    expect(svc.cosineSimilarity(q3, new Float32Array(DIMS))).toBe(0);
    const zeroQuery = svc.bestChunkSimilarities!(new Float32Array(DIMS), reader, STAMP);
    expect(Object.fromEntries(zeroQuery), 'a zero query scores 0 everywhere').toEqual({ scaled: 0, zero: 0 });
  });
  it.each([
    ['geometry', { ...STAMP, geometry: '128/16/8' }],
    ['derivation', { ...STAMP, derivation: `${STAMP.derivation}-next` }],
  ] as const)('S (gate): a %s change at the same generation is not a cache hit', async (_f, other) => {
    const { dbPath } = seed(CHUNKS);
    const reader = track(new SqliteEmbeddingStore(dbPath, DIMS));
    const gen = reader.generation();
    const svc = await freshService();
    expect(svc.bestChunkSimilarities!(Q, reader, STAMP).size, 'control').toBe(2);
    expect(svc.bestChunkSimilarities!(Q, reader, other).size, 'other stamp: no stale vectors').toBe(0);
    expect(reader.generation()).toBe(gen);
  });

  it('E (gate): a persistent loadChunks() failure WARNs once across searches', async () => {
    const { dbPath } = seed(CHUNKS);
    const reader = track(new SqliteEmbeddingStore(dbPath, DIMS));
    const load = vi.spyOn(reader, 'loadChunks').mockImplementation(() => { throw new Error('database disk image is malformed'); });
    const svc = await freshService();
    const logger = await import('../../services/logger.js');
    const spy = vi.spyOn(logger, 'log');
    for (let i = 0; i < 3; i++) expect(svc.bestChunkSimilarities!(Q, reader, STAMP).size).toBe(0);
    expect(load, 'each search retries').toHaveBeenCalledTimes(3);
    expect(chunkWarns(spy)).toHaveLength(1);
  });
});
