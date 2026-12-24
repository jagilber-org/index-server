/**
 * embeddingTextHashKey.seam.spec.ts — issue #675.
 *
 * The bug: the embedder input is `title + ' ' + semanticSummary`, but cache
 * reuse was decided by `sourceHash`, which hashes the BODY only. The index hash
 * that gates the full-cache-hit shortcut is built from `id:sourceHash` too. So
 * an `index_patch op:metadata` that rewrites semanticSummary or title -- the
 * recommended way to improve semantic hits -- left the old vector in place
 * forever, while a body-only patch (which changes nothing that is embedded)
 * paid for a re-embed.
 *
 * This spec drives the real seam end to end: the REAL index_patch / index_remove
 * handlers mutate a REAL on-disk index, then the real `getInstructionEmbeddings`
 * runs with exactly the arguments performSemanticSearch passes
 * (handlers.search.ts: `state.list, state.hash, ..., getEmbeddingStore()`),
 * against a REAL embedding store, with a stub embedder whose call count and
 * text-dependent output are the assertions.
 */
import fs from 'fs';
import path from 'path';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { hasSqliteVec } from './unit/storage/sqliteVecAvailable.js';
import { JsonEmbeddingStore } from '../services/storage/jsonEmbeddingStore.js';
import { SqliteEmbeddingStore } from '../services/storage/sqliteEmbeddingStore.js';
import type { IEmbeddingStore } from '../services/storage/types.js';
import { getInstructionEmbeddings, DERIVATION_VERSION } from '../services/embeddingService.js';
import { getHandler } from '../server/registry.js';
import { reloadRuntimeConfig } from '../config/runtimeConfig.js';
import { forceBootstrapConfirmForTests } from '../services/bootstrapGating.js';
import { ensureLoaded, invalidate, restoreEntry, updateArchivedEntry, getArchivedEntry } from '../services/indexContext.js';

const DIM = 384; // must match the sqlite-vec table width used in production
const ROOT = path.join(process.cwd(), 'tmp', 'emb-675-text-hash');
const INSTR_DIR = path.join(ROOT, 'instructions');
const IDS = ['alpha', 'beta', 'gamma'];

type Rec = Record<string, unknown>;

/** Deterministic stub: the vector is a pure function of the text, so a stale vector is observable. */
const embedVec = (text: string): Float32Array => {
  const v = new Float32Array(DIM);
  for (let i = 0; i < DIM; i++) v[i] = ((text.charCodeAt(i % text.length) * (i + 1)) % 97) / 97 + 0.01;
  return v;
};
const mkEmbedFn = () => vi.fn(async (text: string) => embedVec(text));

function seed(id: string): void {
  const now = new Date().toISOString();
  fs.writeFileSync(path.join(INSTR_DIR, `${id}.json`), JSON.stringify({
    id,
    title: `Title ${id}`,
    semanticSummary: `Original summary for ${id}`,
    body: `Body of ${id}`,
    priority: 50,
    audience: 'all',
    requirement: 'optional',
    categories: ['general'],
    schemaVersion: '7',
    version: '1.0.0',
    contentType: 'instruction',
    createdAt: now,
    updatedAt: now,
  }, null, 2));
}

async function call(tool: string, params: Rec): Promise<Rec> {
  const h = getHandler(tool);
  if (!h) throw new Error(`${tool} handler is not registered`);
  return await h(params) as Rec;
}

interface Backend {
  name: string;
  skip: boolean;
  open: (dir: string) => IEmbeddingStore;
}

const backends: Backend[] = [
  { name: 'json', skip: false, open: dir => new JsonEmbeddingStore(path.join(dir, 'embeddings.json')) },
  { name: 'sqlite', skip: !hasSqliteVec, open: dir => new SqliteEmbeddingStore(path.join(dir, 'embeddings.db'), DIM) },
];

beforeAll(async () => {
  process.env.INDEX_SERVER_MUTATION = '1';
  process.env.INDEX_SERVER_DIR = INSTR_DIR;
  reloadRuntimeConfig();
  await import('../services/handlers.instructions.js');
  await import('../services/instructions.dispatcher.js');
  forceBootstrapConfirmForTests('emb-675-text-hash');
});

afterAll(() => {
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* windows lock */ }
});

for (const backend of backends) {
  describe.skipIf(backend.skip)(`#675 vectors are keyed on the embedded text, not the body (${backend.name})`, () => { // SKIP_OK: environment-gated: sqlite-vec native module required for the sqlite backend
    let storeDir: string;
    let store: IEmbeddingStore;
    let embedFn: ReturnType<typeof mkEmbedFn>;

    /** What performSemanticSearch does to get the index vectors (handlers.search.ts). */
    const searchEmbeddings = () => {
      const state = ensureLoaded();
      return getInstructionEmbeddings(state.list, state.hash, storeDir, 'test-model', storeDir, 'cpu', false, embedFn, store);
    };
    const callsDuring = async (fn: () => Promise<unknown>): Promise<number> => {
      const before = embedFn.mock.calls.length;
      await fn();
      return embedFn.mock.calls.length - before;
    };

    beforeEach(async () => {
      fs.rmSync(ROOT, { recursive: true, force: true });
      fs.mkdirSync(INSTR_DIR, { recursive: true });
      storeDir = path.join(ROOT, 'store');
      fs.mkdirSync(storeDir, { recursive: true });
      for (const id of IDS) seed(id);
      invalidate();
      ensureLoaded();
      store = backend.open(storeDir);
      embedFn = mkEmbedFn();
      // Cold cache: every entry embedded exactly once.
      expect(await callsDuring(searchEmbeddings)).toBe(IDS.length);
    });

    afterEach(() => {
      try { store.close(); } catch { /* already closed */ }
    });

    it('acceptance: a semanticSummary-only patch re-embeds that entry exactly once and the vector changes', async () => {
      const before = (await searchEmbeddings()).beta;
      const r = await call('index_patch', { id: 'beta', op: 'metadata', semanticSummary: 'A completely rewritten summary' });
      expect(r.changed).toBe(true);

      const calls = await callsDuring(async () => {
        const after = (await searchEmbeddings()).beta;
        expect(Array.from(after), 'beta still carries its pre-patch vector').not.toEqual(Array.from(before));
        expect(Array.from(after)).toEqual(Array.from(embedVec('Title beta A completely rewritten summary')));
      });
      console.log(`[#675 ${backend.name}] embed calls after semanticSummary-only patch: ${calls}`);
      expect(calls, 'summary-only patch must re-embed exactly the patched entry').toBe(1);
      expect(embedFn.mock.calls.at(-1)?.[0]).toBe('Title beta A completely rewritten summary');
      // And the fresh vector is what the store now serves (survives a restart).
      store.close();
      store = backend.open(storeDir);
      expect(await callsDuring(searchEmbeddings)).toBe(0);
      expect(Array.from(store.load()!.embeddings.beta)).toEqual(Array.from(embedVec('Title beta A completely rewritten summary')));
    });

    it('a title-only patch re-embeds that entry exactly once', async () => {
      await call('index_patch', { id: 'gamma', op: 'metadata', title: 'Renamed gamma' });
      const calls = await callsDuring(async () => {
        const after = (await searchEmbeddings()).gamma;
        expect(Array.from(after)).toEqual(Array.from(embedVec('Renamed gamma Original summary for gamma')));
      });
      expect(calls).toBe(1);
    });

    it('a category-only metadata patch does NOT re-embed', async () => {
      const r = await call('index_patch', { id: 'gamma', op: 'metadata', categories: ['other'] });
      expect(r.changed).toBe(true);
      expect(await callsDuring(searchEmbeddings)).toBe(0);
    });

    it('a body-only patch that leaves the embedded text unchanged does NOT re-embed', async () => {
      // #810: a body patch re-derives semanticSummary from the new body, so the
      // body reaches the embedded text through the summary. Start from the
      // derived summary and append below the line it is derived from.
      expect((await call('index_patch', { id: 'alpha', op: 'metadata', semanticSummary: 'Body of alpha' })).changed).toBe(true);
      const before = (await searchEmbeddings()).alpha;
      const r = await call('index_patch', { id: 'alpha', op: 'append', text: '\n\nappended body text' });
      expect(r.changed).toBe(true);
      const calls = await callsDuring(async () => {
        expect(Array.from((await searchEmbeddings()).alpha)).toEqual(Array.from(before));
      });
      expect(calls, 'body-only patch paid for a re-embed of unchanged embedded text').toBe(0);
    });

    it('a body patch that changes the derived summary re-embeds that entry exactly once (#810)', async () => {
      const before = (await searchEmbeddings()).alpha;
      const r = await call('index_patch', { id: 'alpha', op: 'append', text: ' -- appended body text' });
      expect(r.changed).toBe(true);
      const calls = await callsDuring(async () => {
        const after = (await searchEmbeddings()).alpha;
        expect(Array.from(after), 'alpha still carries its pre-patch vector').not.toEqual(Array.from(before));
        expect(Array.from(after)).toEqual(Array.from(embedVec('Title alpha Body of alpha -- appended body text')));
      });
      expect(calls).toBe(1);
    });

    it('an unchanged index makes 0 embed calls (full cache hit still works)', async () => {
      expect(await callsDuring(searchEmbeddings)).toBe(0);
      expect(store.load()?.derivationVersion).toBe(DERIVATION_VERSION);
    });

    it('a legacy store keyed on sourceHash re-embeds exactly once, never serves its stale vectors, then hits', async () => {
      // Simulate a pre-#675 store: entryHashes hold the body sourceHash, the
      // index hash matches the live index, derivationVersion is current -- and
      // the vectors were computed from text that has since changed.
      const state = ensureLoaded();
      const stale = Array.from(embedVec('stale text from before a metadata patch'));
      store.save({
        indexHash: state.hash,
        modelName: 'test-model',
        derivationVersion: DERIVATION_VERSION,
        entryHashes: Object.fromEntries(state.list.map(e => [e.id, e.sourceHash as string])),
        embeddings: Object.fromEntries(state.list.map(e => [e.id, stale])),
      });
      // A process starting on the legacy store: a new store object holds no
      // vectors in memory yet (#743). The next row covers a running process.
      store.close();
      store = backend.open(storeDir);

      const first = await callsDuring(async () => {
        const vecs = await searchEmbeddings();
        for (const id of IDS) expect(Array.from(vecs[id]), `${id} served a legacy vector`).not.toEqual(stale);
      });
      expect(first, 'legacy store must be re-embedded exactly once').toBe(IDS.length);
      expect(await callsDuring(searchEmbeddings), 'second search after upgrade must be a hit').toBe(0);
    });

    it('#743: a running process that holds the current vectors repairs a legacy store without re-embedding', async () => {
      const state = ensureLoaded();
      const stale = Array.from(embedVec('stale text from before a metadata patch'));
      store.save({
        indexHash: state.hash,
        modelName: 'test-model',
        derivationVersion: DERIVATION_VERSION,
        entryHashes: Object.fromEntries(state.list.map(e => [e.id, e.sourceHash as string])),
        embeddings: Object.fromEntries(state.list.map(e => [e.id, stale])),
      });

      const calls = await callsDuring(async () => {
        const vecs = await searchEmbeddings();
        for (const id of IDS) expect(Array.from(vecs[id]), `${id} served a legacy vector`).not.toEqual(stale);
      });
      expect(calls, 'the vectors this process embedded from the current text are reused').toBe(0);
      const repaired = store.load()!;
      for (const e of state.list) {
        expect(repaired.entryHashes?.[e.id], `${e.id} is stored under its text key again`).not.toBe(e.sourceHash);
        expect(repaired.embeddings[e.id], `${e.id} stored vector is no longer the legacy one`).not.toEqual(stale);
      }
    });

    it('archive and remove drop the vector on the next search without an eviction hook; restore of edited text re-embeds', async () => {
      const ar = await call('index_remove', { ids: ['beta'], mode: 'archive' });
      expect(ar.archived).toBe(1);
      const rm = await call('index_remove', { ids: ['gamma'], mode: 'purge' });
      expect(rm.removed).toBe(1);

      const calls = await callsDuring(async () => {
        const vecs = await searchEmbeddings();
        expect(Object.keys(vecs).sort()).toEqual(['alpha']);
      });
      expect(calls).toBe(0);
      expect(Object.keys(store.load()!.embeddings).sort(), 'archived/removed vectors left in the store').toEqual(['alpha']);

      // Edit the archived entry's summary, restore it: the next search must
      // embed the edited text (what markStale-on-restore used to promise).
      const archived = getArchivedEntry('beta')!;
      updateArchivedEntry({ ...archived, semanticSummary: 'Edited while archived' });
      restoreEntry('beta');
      const restoreCalls = await callsDuring(async () => {
        const vecs = await searchEmbeddings();
        expect(Array.from(vecs.beta)).toEqual(Array.from(embedVec('Title beta Edited while archived')));
      });
      expect(restoreCalls).toBe(1);
    });

    it('a prune-only pass releases the in-flight lock: an entry added afterwards is embedded', async () => {
      // A pass with nothing to embed used to settle synchronously and leave the
      // module lock holding a stale promise forever, so every later miss
      // returned the pre-add snapshot and nothing new was ever embedded.
      await call('index_remove', { ids: ['gamma'], mode: 'purge' });
      expect(await callsDuring(searchEmbeddings)).toBe(0);

      seed('delta');
      invalidate();
      const calls = await callsDuring(async () => {
        const vecs = await searchEmbeddings();
        expect(Object.keys(vecs).sort()).toEqual(['alpha', 'beta', 'delta']);
      });
      expect(calls).toBe(1);
      expect(Object.keys(store.load()!.embeddings).sort()).toEqual(['alpha', 'beta', 'delta']);
    });
  });
}
