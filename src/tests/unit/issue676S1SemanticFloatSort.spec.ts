/**
 * #676 S1 (design_676_body_vectors.md §6.1): semantic search ranks on the
 * float cosine similarity, breaks exact ties on `id`, and still reports the
 * integer 0-100 `relevanceScore`.
 *
 * Before S1 the handler rounded the similarity to an integer and sorted on
 * that integer with no tie-break, so two entries whose similarities round to
 * the same integer came back in catalog list order, not score order.
 *
 * Every entry vector is [s, sqrt(1 - s^2), 0] against the query [1, 0, 0], so
 * its cosine similarity is s (to float32 precision). Identical vectors give
 * bit-identical similarities, which is how the exact-tie rows are built.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const MOCK_LOGGING = { level: 'warn', verbose: false, json: false, sync: false, diagnostics: false, protocol: false, sentinelRequested: false };
const QUERY_VEC = new Float32Array([1, 0, 0]);

type Fixture = Array<{ id: string; sim: number; title?: string }>;

function vecFor(sim: number): Float32Array {
  return new Float32Array([sim, Math.sqrt(1 - sim * sim), 0]);
}

function entry(id: string, title: string) {
  return {
    id, title, body: `${title} body text`, priority: 50, audience: 'all', requirement: 'recommended',
    categories: ['test'], contentType: 'instruction', sourceHash: `h-${id}`, schemaVersion: '1',
    createdAt: '2025-01-01T00:00:00Z', updatedAt: '2025-01-01T00:00:00Z',
  };
}

let stateRoot: string;
let embedText: ReturnType<typeof vi.fn>;
let getInstructionEmbeddings: ReturnType<typeof vi.fn>;

async function loadHandler(fixture: Fixture) {
  vi.resetModules();
  const list = fixture.map(f => entry(f.id, f.title ?? `Entry ${f.id}`));
  vi.doMock('../../services/indexContext', () => ({
    ensureLoaded: () => ({
      loadedAt: new Date().toISOString(), hash: 'hash-676-s1', byId: new Map(list.map(e => [e.id, e])),
      list, fileCount: list.length, versionMTime: 0, versionToken: 'v1',
    }),
  }));
  vi.doMock('../../config/runtimeConfig', () => ({
    getRuntimeConfig: () => ({
      instructions: { defaultPageSize: 50 },
      index: { autoUsageTrack: false, omitZeroResultQuery: false },
      logging: MOCK_LOGGING,
      semantic: {
        enabled: true, model: 'Xenova/all-MiniLM-L6-v2', cacheDir: path.join(stateRoot, 'models'),
        embeddingPath: path.join(stateRoot, 'embeddings.json'), device: 'cpu', localOnly: true,
      },
    }),
  }));
  embedText = vi.fn().mockResolvedValue(QUERY_VEC);
  getInstructionEmbeddings = vi.fn().mockResolvedValue(Object.fromEntries(fixture.map(f => [f.id, vecFor(f.sim)])));
  vi.doMock('../../services/embeddingService', async () => {
    const actual = await vi.importActual('../../services/embeddingService');
    return { ...(actual as object), embedText, getInstructionEmbeddings };
  });
  const mod = await import('../../services/handlers.search.js');
  const { cosineSimilarity } = await import('../../services/embeddingService.js');
  return { handleInstructionsSearch: mod.handleInstructionsSearch, cosineSimilarity };
}

async function semanticIds(fixture: Fixture, limit?: number): Promise<string[]> {
  const { handleInstructionsSearch } = await loadHandler(fixture);
  const r = await handleInstructionsSearch({ keywords: ['anything'], mode: 'semantic', ...(limit ? { limit } : {}) });
  return r.results.map(x => x.instructionId);
}

function permutations<T>(xs: T[]): T[][] {
  if (xs.length <= 1) return [xs];
  return xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map(p => [x, ...p]));
}

/** Deterministic PRNG so the shuffled-band row is reproducible. */
function mulberry32(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
  };
}

describe('#676 S1: semantic ranking on the float score', () => {
  beforeAll(() => {
    stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'is-676-s1-'));
    vi.stubEnv('INDEX_SERVER_STATE_ROOT', stateRoot);
  });
  afterEach(() => {
    vi.doUnmock('../../services/indexContext');
    vi.doUnmock('../../config/runtimeConfig');
    vi.doUnmock('../../services/embeddingService');
  });
  afterAll(() => {
    vi.unstubAllEnvs();
    fs.rmSync(stateRoot, { recursive: true, force: true });
  });

  it('S1-1: orders by the float similarity when the rounded integers tie', async () => {
    // Both round to 83. The lower one is listed first and has the lower id, so
    // an integer sort keeps it first with or without an id tie-break.
    const fixture: Fixture = [{ id: 'a-8339', sim: 0.8339 }, { id: 'b-8341', sim: 0.8341 }];
    const { handleInstructionsSearch } = await loadHandler(fixture);
    const r = await handleInstructionsSearch({ keywords: ['anything'], mode: 'semantic' });
    expect(r.results.map(x => x.instructionId)).toEqual(['b-8341', 'a-8339']);
    expect(r.results.map(x => x.relevanceScore)).toEqual([83, 83]);
  });

  it('S1-2: the float order decides which entry survives the limit', async () => {
    expect(await semanticIds([{ id: 'a-8339', sim: 0.8339 }, { id: 'b-8341', sim: 0.8341 }], 1)).toEqual(['b-8341']);
  });

  it('S1-3: a shuffled band of close scores comes back in exact float order', async () => {
    const rnd = mulberry32(676);
    // 12 similarities inside one rounding bucket [0.705, 0.715): all report 71.
    const fixture: Fixture = Array.from({ length: 12 }, (_, i) => ({ id: `band-${String(i).padStart(2, '0')}`, sim: 0.7051 + i * 0.0008 }));
    const shuffled = [...fixture].sort(() => rnd() - 0.5);
    const { handleInstructionsSearch, cosineSimilarity } = await loadHandler(shuffled);
    const r = await handleInstructionsSearch({ keywords: ['anything'], mode: 'semantic' });
    const expected = [...fixture]
      .map(f => ({ id: f.id, cos: cosineSimilarity(QUERY_VEC, vecFor(f.sim)) }))
      .sort((a, b) => b.cos - a.cos)
      .map(f => f.id);
    expect(shuffled.map(f => f.id)).not.toEqual(expected); // the input really is out of order
    expect(new Set(r.results.map(x => x.relevanceScore))).toEqual(new Set([71]));
    expect(r.results.map(x => x.instructionId)).toEqual(expected);
  });

  it('S1-4: exact float ties break on id ascending, whatever the list order', async () => {
    const ids = ['tie-c', 'tie-a', 'tie-b'];
    for (const order of permutations(ids)) {
      const fixture: Fixture = [...order.map(id => ({ id, sim: 0.5 })), { id: 'top', sim: 0.9 }];
      expect(await semanticIds(fixture)).toEqual(['top', 'tie-a', 'tie-b', 'tie-c']);
    }
  });

  it('S1-5: relevanceScore stays an integer on the 0-100 scale (no contract change)', async () => {
    const fixture: Fixture = [{ id: 'a', sim: 0.8341 }, { id: 'b', sim: 0.4449 }, { id: 'c', sim: 0.0051 }, { id: 'd', sim: 0.9999 }];
    const { handleInstructionsSearch, cosineSimilarity } = await loadHandler(fixture);
    const r = await handleInstructionsSearch({ keywords: ['anything'], mode: 'semantic' });
    expect(r.results.map(x => x.instructionId)).toEqual(['d', 'a', 'b', 'c']);
    expect(r.totalMatches).toBe(4);
    for (const res of r.results) {
      const sim = fixture.find(f => f.id === res.instructionId)!.sim;
      expect(Number.isInteger(res.relevanceScore)).toBe(true);
      expect(res.relevanceScore).toBe(Math.round(cosineSimilarity(QUERY_VEC, vecFor(sim)) * 100));
      expect(Object.keys(res).sort()).toEqual(['instructionId', 'matchedFields', 'relevanceScore']);
    }
  });

  // The handler accepts keyword | regex | semantic; there is no separate hybrid mode.
  it.each(['keyword', 'regex'] as const)('S1-6: %s mode never touches the embedding path', async (mode) => {
    const fixture: Fixture = [
      { id: 'kw-b', sim: 0.9, title: 'Deploy pipeline guide' },
      { id: 'kw-a', sim: 0.1, title: 'Deploy pipeline guide' },
    ];
    const { handleInstructionsSearch } = await loadHandler(fixture);
    const r = await handleInstructionsSearch({ keywords: ['deploy'], mode });
    expect(embedText).not.toHaveBeenCalled();
    expect(getInstructionEmbeddings).not.toHaveBeenCalled();
    // Equal keyword/regex scores already tie-break on id (compareByScoreThenId).
    expect(r.results.map(x => x.instructionId)).toEqual(['kw-a', 'kw-b']);
  });
});
