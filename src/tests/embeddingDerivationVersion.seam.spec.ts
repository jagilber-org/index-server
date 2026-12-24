/**
 * embeddingDerivationVersion.seam.spec.ts — issue #674.
 *
 * The bug: SqliteEmbeddingStore.save() never persisted `derivationVersion` and
 * load() never returned it. getInstructionEmbeddings() only treats a cache as a
 * full hit when `cached.derivationVersion === DERIVATION_VERSION`, and discards
 * every cached vector when it differs. Under the sqlite backend the value always
 * came back `undefined`, so EVERY semantic search re-embedded the whole catalog
 * (measured in production: ~358 embedText calls per query, p50 3.9 s, zero
 * cache hits across 542 searches).
 *
 * Why the existing suites missed it: embeddingIncremental.spec.ts asserts the
 * derivationVersion round-trip only against JsonEmbeddingStore, and the store
 * contract suite never checked the field at all. The store was tested and the
 * service was tested; the store *feeding* the service was not.
 *
 * So this spec tests the seam: a real store handed to the real consumer, with a
 * stub embedder whose call count is the assertion (not timing).
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { hasSqliteVec } from './unit/storage/sqliteVecAvailable.js';
import { JsonEmbeddingStore } from '../services/storage/jsonEmbeddingStore.js';
import { SqliteEmbeddingStore } from '../services/storage/sqliteEmbeddingStore.js';
import type { IEmbeddingStore } from '../services/storage/types.js';
import { getInstructionEmbeddings, DERIVATION_VERSION } from '../services/embeddingService.js';
import type { InstructionEntry } from '../models/instruction.js';

const DIM = 384; // must match the sqlite-vec table width used in production
const N = 25;

const mkInstructions = (n: number): InstructionEntry[] =>
  Array.from({ length: n }, (_, i) => ({
    id: `inst-${i}`,
    title: `Title ${i}`,
    semanticSummary: `Summary ${i}`,
    sourceHash: `hash-${i}`,
    body: 'body',
  })) as unknown as InstructionEntry[];

/** Deterministic stub: vector depends on the text, so reuse vs recompute is observable. */
const mkEmbedFn = () =>
  vi.fn(async (text: string) => {
    const v = new Float32Array(DIM);
    for (let i = 0; i < DIM; i++) v[i] = ((text.charCodeAt(i % text.length) + i) % 97) / 97;
    return v;
  });

interface Backend {
  name: string;
  skip: boolean;
  open: (dir: string) => IEmbeddingStore;
}

const backends: Backend[] = [
  { name: 'json', skip: false, open: dir => new JsonEmbeddingStore(path.join(dir, 'embeddings.json')) },
  { name: 'sqlite', skip: !hasSqliteVec, open: dir => new SqliteEmbeddingStore(path.join(dir, 'embeddings.db'), DIM) },
];

for (const backend of backends) {
  describe.skipIf(backend.skip)(`#674 derivationVersion survives the store -> service seam (${backend.name})`, () => { // SKIP_OK: environment-gated: sqlite-vec native module required for the sqlite backend
    let tmpDir: string;
    let store: IEmbeddingStore;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `emb-674-${backend.name}-`));
      store = backend.open(tmpDir);
    });

    afterEach(() => {
      try { store.close(); } catch { /* already closed */ }
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* windows lock */ }
    });

    it('store round-trips derivationVersion', () => {
      store.save({
        indexHash: 'idx', modelName: 'm', entryHashes: {}, embeddings: {}, derivationVersion: DERIVATION_VERSION,
      });
      expect(store.load()?.derivationVersion).toBe(DERIVATION_VERSION);
    });

    it('second identical search makes 0 embed calls (full cache HIT)', async () => {
      const instructions = mkInstructions(N);
      const embedFn = mkEmbedFn();
      const call = () => getInstructionEmbeddings(instructions, 'idx-hash', tmpDir, 'test-model', tmpDir, 'cpu', false, embedFn, store);

      const first = await call();
      const firstCalls = embedFn.mock.calls.length;
      expect(firstCalls).toBe(N); // cold cache: every entry embedded once

      const second = await call();
      const secondCalls = embedFn.mock.calls.length - firstCalls;
      console.log(`[#674 ${backend.name}] embed calls: first search=${firstCalls}, second search=${secondCalls}`);
      expect(secondCalls, 'second identical search re-embedded the catalog: derivationVersion lost in the store').toBe(0);
      expect(Object.keys(second).sort()).toEqual(Object.keys(first).sort());
    });

    it('survives a process restart (fresh store instance on the same file)', async () => {
      const instructions = mkInstructions(N);
      const embedFn = mkEmbedFn();
      await getInstructionEmbeddings(instructions, 'idx-hash', tmpDir, 'test-model', tmpDir, 'cpu', false, embedFn, store);
      store.close();
      store = backend.open(tmpDir);

      const before = embedFn.mock.calls.length;
      await getInstructionEmbeddings(instructions, 'idx-hash', tmpDir, 'test-model', tmpDir, 'cpu', false, embedFn, store);
      expect(embedFn.mock.calls.length - before).toBe(0);
    });

    it('an index change re-embeds only the changed entry (incremental path reuses vectors)', async () => {
      const instructions = mkInstructions(N);
      const embedFn = mkEmbedFn();
      await getInstructionEmbeddings(instructions, 'idx-v1', tmpDir, 'test-model', tmpDir, 'cpu', false, embedFn, store);

      const changed = instructions.map((inst, i) => (i === 3 ? { ...inst, sourceHash: 'hash-3-changed', semanticSummary: 'new' } : inst));
      const before = embedFn.mock.calls.length;
      await getInstructionEmbeddings(changed, 'idx-v2', tmpDir, 'test-model', tmpDir, 'cpu', false, embedFn, store);
      expect(embedFn.mock.calls.length - before).toBe(1);
    });
  });
}

/**
 * Upgrade path for an embeddings.db written by a pre-#674 build: the metadata
 * table has index hash + model name but no derivation version. The vectors'
 * derivation is genuinely unknown, so the deterministic rule is "absent ==
 * stale": exactly one full re-embed, which then stamps the current version,
 * after which searches are hits.
 */
describe.skipIf(!hasSqliteVec)('#674 legacy sqlite embeddings.db upgrade', () => { // SKIP_OK: environment-gated: sqlite-vec native module required
  let tmpDir: string;
  let dbPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emb-674-legacy-'));
    dbPath = path.join(tmpDir, 'embeddings.db');
  });

  afterEach(() => {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* windows lock */ }
  });

  /**
   * Simulate a legacy DB: remove the derivation-version key after a normal
   * save, and the #743 generation key and #676 schema stamp, which a pre-#674
   * DB predates too.
   */
  const makeLegacyDb = (instructions: InstructionEntry[]) => {
    const s = new SqliteEmbeddingStore(dbPath, DIM);
    s.save({
      indexHash: 'idx-hash',
      modelName: 'test-model',
      entryHashes: Object.fromEntries(instructions.map(i => [i.id, i.sourceHash as string])),
      embeddings: Object.fromEntries(instructions.map(i => [i.id, new Array(DIM).fill(0.5)])),
    });
    s.close();
    const raw = new DatabaseSync(dbPath);
    raw.prepare("DELETE FROM metadata WHERE key IN ('embedding_derivation_version', 'embedding_generation', 'embedding_schema_version')").run();
    const keys = (raw.prepare('SELECT key FROM metadata ORDER BY key').all() as Array<{ key: string }>).map(r => r.key);
    raw.close();
    expect(keys).toEqual(['embedding_index_hash', 'embedding_model_name']);
  };

  it('opens in place without losing vectors and reports derivationVersion as undefined', () => {
    const instructions = mkInstructions(5);
    makeLegacyDb(instructions);
    const s = new SqliteEmbeddingStore(dbPath, DIM);
    try {
      const loaded = s.load();
      expect(loaded).not.toBeNull();
      expect(Object.keys(loaded!.embeddings)).toHaveLength(5);
      expect(loaded!.derivationVersion).toBeUndefined();
    } finally {
      s.close();
    }
  });

  it('re-embeds exactly once, then hits', async () => {
    const instructions = mkInstructions(N);
    makeLegacyDb(instructions);
    const s = new SqliteEmbeddingStore(dbPath, DIM);
    try {
      const embedFn = mkEmbedFn();
      await getInstructionEmbeddings(instructions, 'idx-hash', tmpDir, 'test-model', tmpDir, 'cpu', false, embedFn, s);
      expect(embedFn.mock.calls.length).toBe(N);
      expect(s.load()?.derivationVersion).toBe(DERIVATION_VERSION);

      await getInstructionEmbeddings(instructions, 'idx-hash', tmpDir, 'test-model', tmpDir, 'cpu', false, embedFn, s);
      expect(embedFn.mock.calls.length).toBe(N);
    } finally {
      s.close();
    }
  });
});
