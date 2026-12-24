/**
 * #676 S6a: health_check reports the in-process embedding cache (design
 * specs/internal/design_676_body_vectors.md section 5.1; the #853 ruling routed these
 * fields here). On main, health_check has no `semantic` key at all.
 *
 *   semantic.loaded              false until a search has loaded the cache, so
 *                                "not loaded yet" is not reported as 0 vectors
 *   semantic.cacheVectors        vectors this process holds for the active store
 *   semantic.cacheBytes          their float32 payload: the sum of each cached
 *                                vector's byteLength, i.e. vectors x dims x 4
 *                                (the #743 cache is the section 5.1 `map` layout,
 *                                one Float32Array per id; Map and key overhead
 *                                are not counted)
 *   semantic.lastSeenGeneration  store.generation() at the cache's last load,
 *                                null before the first load
 *   semantic.recommendation      only above 20,000 vectors in standalone mode
 *
 * Rows:
 *  (r1) after N searches the vectors and bytes equal the cache's, and follow it
 *       when the catalog shrinks; bytes follow the vector width, not 384.
 *  (r2) lastSeenGeneration equals the store's after a load, stays put while the
 *       cache has not absorbed another process's write, and moves on the next
 *       search after it. Process A is a child writing through dist/.
 *  (r3) a read-only (MUTATION=0) process reports the same values and health
 *       writes nothing; health never constructs a store either.
 *  (r4) the recommendation fires above 20,000 vectors in standalone mode, and
 *       not at 20,000, nor in auto mode.
 *  (r5) `semantic` validates against health_check's published output schema,
 *       which is closed.
 *  (r6) a resolved store that no search has loaded reports loaded:false; a
 *       loaded cache of 0 vectors reports loaded:true (Morpheus S6a ruling 1).
 *
 * Falsification (recorded in the PR): lastSeenGeneration memoized on the first
 * health call (stale) or hardcoded turns r2 red; cacheBytes computed from the
 * catalog size, or as vectors x 384 x 4, turns r1 red; the recommendation at
 * >= 20,000 or without the mode check turns r4 red; health resolving the store
 * through getEmbeddingStore() turns r3 red; loaded hardcoded true, or derived
 * from the store instead of the cache, turns r6 red; an unconditional
 * recommendation turns r4 red.
 *
 * (r2) and (r3a) need a fresh `npm run build`: process A runs dist/.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import Ajv from 'ajv';

vi.mock('../../services/indexContext', () => ({ getIndexStateAsync: async () => ({ loadSummary: undefined }) }));
vi.mock('../../dashboard/server/InstanceManager', () => ({ getActiveInstances: () => [] }));

import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import * as svc from '../../services/embeddingService';
import { getEmbeddingStore, peekEmbeddingStore, resetEmbeddingStore } from '../../services/storage/factory';
import { getLocalHandler } from '../../server/registry';
import { schemas } from '../../schemas/index';
import '../../services/handlers.metrics';
import type { IEmbeddingStore } from '../../services/storage/types';
import type { InstructionEntry } from '../../models/instruction';
import { hasSqliteVec } from './storage/sqliteVecAvailable';

const ROOT = path.join(process.cwd(), 'tmp', `issue676-s6a-${process.pid}-${Date.now()}`);
const DIST = path.join(__dirname, '../../../dist/services');
const DIMS = 384;
const THRESHOLD = 20_000;
const ENV_KEYS = [
  'INDEX_SERVER_MUTATION', 'INDEX_SERVER_STATE_ROOT', 'INDEX_SERVER_LOG_FILE', 'INDEX_SERVER_MODE',
  'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_VEC_PATH', 'INDEX_SERVER_SQLITE_VEC_ENABLED', 'INDEX_SERVER_EMBEDDING_PATH',
];
const saved: Record<string, string | undefined> = {};
const itVec = hasSqliteVec ? it : it.skip; // SKIP_OK: environment-gated: sqlite-vec native module required

interface Spec { id: string; title: string; semanticSummary: string }
interface SemanticHealth { loaded: boolean; cacheVectors: number; cacheBytes: number; lastSeenGeneration: string | null; recommendation?: string }

const catalog = (n: number): Spec[] => Array.from({ length: n }, (_, i) => ({ id: `e${i}`, title: `t${i}`, semanticSummary: `s${i}` }));
const entries = (specs: Spec[]): InstructionEntry[] => specs.map(s => ({ ...s, body: `body ${s.id}` } as InstructionEntry));

function setEnv(values: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(values)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  reloadRuntimeConfig();
}

const embedWidth = (dims: number): svc.EmbedFn => async () => new Float32Array(dims).fill(0.75);
const search = (list: InstructionEntry[], store: IEmbeddingStore, fn: svc.EmbedFn = embedWidth(DIMS)) =>
  svc.getInstructionEmbeddings(list, 'h', 'p', 'm', 'c', 'cpu', true, fn, store);

async function health(): Promise<Record<string, unknown>> {
  const handler = getLocalHandler('health_check');
  if (!handler) throw new Error('health_check handler not registered');
  return await handler({}) as Record<string, unknown>;
}
async function semantic(): Promise<SemanticHealth> {
  const h = await health();
  expect(h.semantic, 'health_check carries a `semantic` object').toBeTypeOf('object');
  return h.semantic as SemanticHealth;
}

/** Process A: a separate node process, MUTATION=1, that embeds `specs` into the sqlite store at `db` and saves. */
function processA(db: string, specs: Spec[], dir: string): string {
  const script = `
    const svc = require(${JSON.stringify(path.join(DIST, 'embeddingService.js'))});
    const { SqliteEmbeddingStore } = require(${JSON.stringify(path.join(DIST, 'storage/sqliteEmbeddingStore.js'))});
    const store = new SqliteEmbeddingStore(${JSON.stringify(db)});
    const list = JSON.parse(process.argv[1]).map(s => ({ ...s, body: 'body ' + s.id }));
    const fake = async () => new Float32Array(${DIMS}).fill(0.25);
    svc.getInstructionEmbeddings(list, 'h', ${JSON.stringify(db)}, 'm', 'c', 'cpu', true, fake, store).then(() => {
      const gen = store.generation();
      store.close();
      process.stdout.write(JSON.stringify({ gen }));
    }, (err) => { console.error(err); process.exit(2); });
  `;
  expect(fs.existsSync(path.join(DIST, 'embeddingService.js')), 'process A runs dist/: run `npm run build` first').toBe(true);
  const r = spawnSync(process.execPath, ['-e', script, JSON.stringify(specs)], {
    encoding: 'utf8',
    env: { ...process.env, INDEX_SERVER_MUTATION: '1', INDEX_SERVER_STATE_ROOT: path.join(dir, 'state-a'), INDEX_SERVER_LOG_FILE: path.join(ROOT, `a-${n}.log`) },
  });
  expect(r.status, `process A failed: ${r.stderr}`).toBe(0);
  return String((JSON.parse(r.stdout) as { gen: string }).gen);
}

/** name -> size:mtimeMs for every file under `dir`, to show that nothing was written. */
function snapshotDir(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of fs.readdirSync(dir, { recursive: true }) as string[]) {
    const st = fs.statSync(path.join(dir, name));
    if (st.isFile()) out[name] = `${st.size}:${st.mtimeMs}`;
  }
  return out;
}

beforeAll(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  fs.mkdirSync(ROOT, { recursive: true });
});

afterAll(() => {
  setEnv(saved);
  resetEmbeddingStore();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

let dir: string;
let n = 0;
beforeEach(() => {
  dir = path.join(ROOT, `case-${++n}`);
  fs.mkdirSync(dir, { recursive: true });
  resetEmbeddingStore();
  setEnv({
    INDEX_SERVER_STATE_ROOT: path.join(ROOT, `state-${n}`), INDEX_SERVER_LOG_FILE: path.join(ROOT, `b-${n}.log`),
    INDEX_SERVER_EMBEDDING_PATH: path.join(dir, 'embeddings.json'), INDEX_SERVER_SQLITE_VEC_PATH: path.join(dir, 'embeddings.db'),
  });
});
afterEach(() => {
  peekEmbeddingStore()?.close(); // an open sqlite handle blocks the afterAll rmSync on Windows (EPERM)
  resetEmbeddingStore();
  setEnv({ INDEX_SERVER_MUTATION: undefined, INDEX_SERVER_MODE: undefined, INDEX_SERVER_STORAGE_BACKEND: undefined, INDEX_SERVER_SQLITE_VEC_ENABLED: undefined });
});

describe('#676 S6a (r1) cache vectors and bytes match the cache', () => {
  itVec('r1a: after 3 searches of 12 entries the health shows 12 vectors and 12 x 384 x 4 bytes, and follows a shrink to 7', async () => {
    setEnv({ INDEX_SERVER_STORAGE_BACKEND: 'sqlite', INDEX_SERVER_MUTATION: '1' });
    const store = getEmbeddingStore();
    expect(store.constructor.name, 'fixture: the sqlite store was resolved').toBe('SqliteEmbeddingStore');
    for (let i = 0; i < 3; i++) await search(entries(catalog(12)), store);
    expect(svc.embeddingCacheStats(store)?.vectors, 'fixture: the cache holds 12 vectors').toBe(12);
    let s = await semantic();
    expect(s.cacheVectors, 'cacheVectors is the cache size').toBe(12);
    expect(s.cacheBytes, 'cacheBytes = 12 x 384 x 4').toBe(12 * DIMS * 4);

    await search(entries(catalog(7)), store);
    s = await semantic();
    expect(s.cacheVectors, 'cacheVectors follows the cache after 5 ids leave it').toBe(7);
    expect(s.cacheBytes, 'cacheBytes = 7 x 384 x 4').toBe(7 * DIMS * 4);
  });

  it('r1b: bytes follow the vector width (8-dim vectors, read-only JSON store): 5 x 8 x 4', async () => {
    setEnv({ INDEX_SERVER_STORAGE_BACKEND: 'json', INDEX_SERVER_MUTATION: '0' });
    const store = getEmbeddingStore();
    await search(entries(catalog(5)), store, embedWidth(8));
    const s = await semantic();
    expect(s.cacheVectors).toBe(5);
    expect(s.cacheBytes, 'cacheBytes is the cached payload, not vectors x 384 x 4').toBe(5 * 8 * 4);
    expect(s.loaded, 'a search loaded the cache').toBe(true);
  });
});

describe('#676 S6a (r2) lastSeenGeneration tracks the generation the cache absorbed', () => {
  itVec("r2: equals the store's after a load, holds until the cache absorbs A's write, then moves", async () => {
    const db = path.join(dir, 'embeddings.db');
    const v1 = catalog(5);
    const gen1 = processA(db, v1, dir);

    setEnv({ INDEX_SERVER_STORAGE_BACKEND: 'sqlite', INDEX_SERVER_MUTATION: '0' });
    const store = getEmbeddingStore();
    expect(store.constructor.name, 'fixture: the read-only sqlite store was resolved').toBe('SqliteEmbeddingStore');
    await search(entries(v1), store);
    const first = await semantic();
    expect(first.lastSeenGeneration, "after a load it is the store's generation").toBe(gen1);
    expect(first.lastSeenGeneration).toBe(store.generation!());

    const v2: Spec[] = [{ ...v1[0], semanticSummary: 's0 v2' }, ...v1.slice(1)];
    const gen2 = processA(db, v2, dir);
    expect(gen2, "fixture: A's write moved the generation").not.toBe(gen1);
    expect((await semantic()).lastSeenGeneration, 'the cache has not absorbed gen2 yet, and health says so').toBe(gen1);

    await search(entries(v2), store);
    expect((await semantic()).lastSeenGeneration, "after B's next search it is A's generation").toBe(gen2);
    expect(svc.embeddingCacheStats(store)?.lastSeenGeneration, 'and equals the seam').toBe(gen2);
  });
});

describe('#676 S6a (r3) a read-only process reports the same, and health writes nothing', () => {
  itVec('r3a: MUTATION=0 reports the seam values, and N health calls change no file', async () => {
    const db = path.join(dir, 'embeddings.db');
    const gen = processA(db, catalog(6), dir);
    setEnv({ INDEX_SERVER_STORAGE_BACKEND: 'sqlite', INDEX_SERVER_MUTATION: '0' });
    const store = getEmbeddingStore();
    await search(entries(catalog(6)), store);

    const before = snapshotDir(dir);
    let s: SemanticHealth | undefined;
    for (let i = 0; i < 5; i++) s = await semantic();
    expect(snapshotDir(dir), 'five health calls wrote nothing').toEqual(before);
    expect(s).toEqual({ loaded: true, cacheVectors: 6, cacheBytes: 6 * DIMS * 4, lastSeenGeneration: gen });
  });

  itVec('r3b: before any search, health reports nothing loaded and does not construct the store (no embeddings.db, no DDL)', async () => {
    setEnv({ INDEX_SERVER_STORAGE_BACKEND: 'sqlite', INDEX_SERVER_MUTATION: '1' });
    const s = await semantic();
    expect(s).toEqual({ loaded: false, cacheVectors: 0, cacheBytes: 0, lastSeenGeneration: null });
    expect(fs.existsSync(path.join(dir, 'embeddings.db')), 'health created no embeddings.db').toBe(false);
  });
});

describe('#676 S6a (r4) the size recommendation fires above 20,000 vectors in standalone mode', () => {
  // A read-only JSON store with 1-dim vectors: the threshold counts vectors, so the width only keeps this fast.
  async function fill(count: number): Promise<SemanticHealth> {
    const store = getEmbeddingStore();
    await search(entries(catalog(count)), store, embedWidth(1));
    return semantic();
  }

  it('r4a: 20,000 vectors (the threshold) carry no recommendation; 20,001 do, naming INDEX_SERVER_MODE=auto', async () => {
    setEnv({ INDEX_SERVER_STORAGE_BACKEND: 'json', INDEX_SERVER_MUTATION: '0' });
    const at = await fill(THRESHOLD);
    expect(at.cacheVectors, 'fixture').toBe(THRESHOLD);
    expect(at, 'no recommendation at the threshold').not.toHaveProperty('recommendation');

    const above = await fill(THRESHOLD + 1);
    expect(above.cacheVectors, 'fixture').toBe(THRESHOLD + 1);
    expect(above.recommendation, 'a recommendation above the threshold').toBeTypeOf('string');
    expect(above.recommendation).toContain('INDEX_SERVER_MODE=auto');
    expect(above.recommendation).toContain(String(THRESHOLD + 1));
    expect(above.recommendation, 'never a flag #676 cut (owner call C)').not.toContain('SEMANTIC_KNN');
    expect(above.recommendation, 'conditional: health cannot count the processes on the host').toContain('If several index-server processes run on this host');

    const back = await fill(THRESHOLD);
    expect(back, 'it clears when the cache drops back to the threshold').not.toHaveProperty('recommendation');
  }, 60_000);

  it('r4b: no recommendation above the threshold when the server already runs INDEX_SERVER_MODE=auto', async () => {
    setEnv({ INDEX_SERVER_STORAGE_BACKEND: 'json', INDEX_SERVER_MUTATION: '0', INDEX_SERVER_MODE: 'auto' });
    const above = await fill(THRESHOLD + 1);
    expect(above.cacheVectors, 'fixture').toBe(THRESHOLD + 1);
    expect(above, 'auto mode already shares one cache').not.toHaveProperty('recommendation');
  }, 60_000);
});

describe('#676 S6a (r5) the published output schema', () => {
  it("r5: `semantic` validates against health_check's output schema, which is closed", async () => {
    setEnv({ INDEX_SERVER_STORAGE_BACKEND: 'json', INDEX_SERVER_MUTATION: '0' });
    await search(entries(catalog(3)), getEmbeddingStore());
    const schema = ((schemas as Record<string, { properties: Record<string, object> }>)['health_check']).properties.semantic;
    expect(schema, 'health_check publishes `semantic`').toBeDefined();
    const validate = new Ajv({ strict: false }).compile(schema);
    const s = await semantic();
    expect(validate(s), JSON.stringify(validate.errors)).toBe(true);
    expect(validate({ ...s, recommendation: 'x' }), 'recommendation is declared').toBe(true);
    expect(validate({ ...s, cacheMegabytes: 1 }), 'no undeclared key').toBe(false);
    expect(validate({ loaded: false, cacheVectors: 0, cacheBytes: 0, lastSeenGeneration: null }), 'null before the first load').toBe(true);
    expect(validate({ cacheVectors: 0, cacheBytes: 0, lastSeenGeneration: null }), '`loaded` is required').toBe(false);
  });
});

describe('#676 S6a (r6) "not loaded yet" is reported, not shown as 0 vectors', () => {
  it('r6: a resolved store with no search reports loaded:false; a loaded cache of 0 vectors reports loaded:true', async () => {
    setEnv({ INDEX_SERVER_STORAGE_BACKEND: 'json', INDEX_SERVER_MUTATION: '0' });
    const store = getEmbeddingStore();
    expect(peekEmbeddingStore(), 'fixture: health sees the resolved store').toBe(store);
    expect(await semantic(), 'resolved, never searched').toEqual({ loaded: false, cacheVectors: 0, cacheBytes: 0, lastSeenGeneration: null });

    await search([], store);
    expect(svc.embeddingCacheStats(store)?.vectors, 'fixture: the cache exists and holds 0 vectors').toBe(0);
    const s = await semantic();
    expect(s.loaded, 'a loaded cache of 0 vectors is loaded').toBe(true);
    expect(s.cacheVectors).toBe(0);
  });
});
