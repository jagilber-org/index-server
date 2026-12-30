/**
 * Embedding Service for Semantic Search
 *
 * Lazy-loaded embedding model — zero startup cost.
 * Model is loaded only on first embedText() call via dynamic import.
 * Vectors cached to disk for cross-instance sharing.
 *
 * Key design:
 * - cosineSimilarity, isStale, load/saveCachedEmbeddings are pure functions (no model needed)
 * - embedText and getInstructionEmbeddings trigger lazy model load
 * - Uses @huggingface/transformers (optional dep) via dynamic ESM import
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { log, logDebug, logInfo, logWarn } from './logger';
import { getRuntimeConfig } from '../config/runtimeConfig';
import { InstructionEntry } from '../models/instruction';
import type { EmbeddingCacheData, EmbeddingChunkSnapshot, EmbeddingChunkStamp, IEmbeddingStore } from './storage/types';

/**
 * Bumped whenever the text fed to the embedder changes shape (see #537).
 * A cache carrying a different (or absent) value cannot be reused and
 * forces a one-time full re-embed. Exported so tests seed the current
 * value rather than hardcoding it.
 */
export const DERIVATION_VERSION = 2;

// Re-export for backwards compatibility
export type { EmbeddingCacheData } from './storage/types';

// Lazy model state — never loaded at import time
let pipeline: unknown = null;
let extractor: unknown = null;
let modelLoading: Promise<void> | null = null;

// Concurrency lock for index embedding computation — prevents N concurrent cache-miss
// requests from each independently computing embeddings for all index entries.
let indexEmbeddingComputing: Promise<Record<string, Float32Array>> | null = null;
// Identifies which computation holds the lock, so a finished one never clears a newer one's.
let indexEmbeddingGeneration = 0;

/**
 * Cosine similarity between two vectors.
 * Pure math — no dependencies, no model needed.
 */
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom === 0) return 0;
  return dot / denom;
}

/**
 * Check if cached embeddings are stale (index has changed since last embed).
 */
export function isStale(indexHash: string, embeddingHash: string): boolean {
  return indexHash !== embeddingHash;
}

/**
 * Load cached embeddings from disk.
 * Returns null if file doesn't exist or is invalid.
 */
export function loadCachedEmbeddings(filePath: string): EmbeddingCacheData | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf-8');
    const data = JSON.parse(raw);
    // Backwards-compat: older caches used 'catalogHash' instead of 'indexHash'
    if (data && typeof data.catalogHash === 'string' && typeof data.indexHash !== 'string') {
      data.indexHash = data.catalogHash;
      delete data.catalogHash;
    }
    if (!data || typeof data.indexHash !== 'string' || typeof data.embeddings !== 'object') return null;
    return data as EmbeddingCacheData;
  } catch {
    return null;
  }
}

/**
 * Save embeddings to disk for cross-instance sharing.
 */
export function saveCachedEmbeddings(filePath: string, data: EmbeddingCacheData): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(filePath, JSON.stringify(data), 'utf-8'); // lgtm[js/http-to-file-access] — filePath is config-controlled embedding cache path
}

// Helper: dynamic ESM import (same pattern as sdkServer.ts)
const dynamicImport = (specifier: string) => (Function('m', 'return import(m);'))(specifier);

/**
 * Lazily initialize the embedding model.
 * Only called on first semantic search request — never at import/startup time.
 *
 * @param device - 'cpu' (default WASM), 'cuda' (NVIDIA GPU), 'dml' (DirectML/Windows GPU)
 * @param localOnly - When true, disables remote model downloads (model must already be cached)
 */
async function ensureModel(modelName: string, cacheDir: string, device: string = 'cpu', localOnly: boolean = false): Promise<void> {
  if (extractor) {
    // DEBUG (#689): this runs on every embedText call once the model is loaded.
    logDebug('[embeddingService] Embedding model already loaded, skipping init');
    return;
  }
  if (modelLoading) {
    logInfo('[embeddingService] Embedding model load in progress, waiting...');
    await modelLoading;
    return;
  }
  modelLoading = (async () => {
    try {
      // Validate requested device against available ONNX Runtime providers
      const resolvedDevice = await resolveDevice(device);
      logInfo(`[embeddingService] Loading embedding model: ${modelName} (device=${resolvedDevice}, localOnly=${localOnly})`);
      const cachedModel = path.resolve(cacheDir, ...modelName.split('/'));
      const relativeModel = path.relative(path.resolve(cacheDir), cachedModel);
      const insideCache = relativeModel !== '' && relativeModel !== '..' &&
        !relativeModel.startsWith(`..${path.sep}`) && !path.isAbsolute(relativeModel);
      const hasModelMetadata = insideCache && ['config.json', 'tokenizer.json', 'tokenizer_config.json']
        .every(filename => fs.existsSync(path.join(cachedModel, filename)));
      const hasFullModel = hasModelMetadata && fs.existsSync(path.join(cachedModel, 'onnx', 'model.onnx'));
      const hasQuantizedModel = hasModelMetadata && fs.existsSync(path.join(cachedModel, 'onnx', 'model_quantized.onnx'));
      const useCachedModel = hasFullModel || hasQuantizedModel;
      if (localOnly && !useCachedModel) {
        throw new Error(`Embedding model '${modelName}' was not found locally in '${cacheDir}' (local_files_only=true).`);
      }

      const transformers = await dynamicImport('@huggingface/transformers');
      pipeline = transformers.pipeline;
      const pipelineOpts: Record<string, unknown> = {
        cache_dir: cacheDir,
        local_files_only: useCachedModel,
      };
      if (useCachedModel) {
        pipelineOpts.dtype = hasFullModel ? 'fp32' : 'q8';
      }
      // Set device: 'cpu' uses default WASM; 'cuda'/'dml' use GPU execution providers
      if (resolvedDevice !== 'cpu') {
        pipelineOpts.device = resolvedDevice;
      }
      const allowRemoteModels = transformers.env.allowRemoteModels;
      if (useCachedModel) {
        transformers.env.allowRemoteModels = false;
      }
      try {
        extractor = await (pipeline as CallableFunction)(
          'feature-extraction', useCachedModel ? cachedModel : modelName, pipelineOpts,
        );
      } finally {
        transformers.env.allowRemoteModels = allowRemoteModels;
      }
      logInfo(`[embeddingService] Embedding model loaded successfully (device=${resolvedDevice})`);
    } catch (err) {
      modelLoading = null;
      throw err;
    }
  })();
  await modelLoading;
}

/** ORT module shape accepted by resolveDevice for testability. */
export interface OrtModule {
  listSupportedBackends?: () => Array<{ name: string; bundled: boolean }>;
}

/** Platform/filesystem seam for the CUDA provider-library probe (injectable for testability). */
export interface CudaProviderProbe {
  platform: NodeJS.Platform;
  arch: string;
  fileExists: (p: string) => boolean;
}

const CUDA_PROVIDER_LIBRARY = 'libonnxruntime_providers_cuda.so';

/**
 * Where onnxruntime-node would load its CUDA provider from: next to its native
 * binding in bin/napi-v6/<platform>/<arch>/. The Linux library name is probed on
 * every platform, so an unbundled cuda on win32/darwin always falls back to cpu.
 */
function cudaProviderLibraryPath(probe: CudaProviderProbe): string {
  let root: string;
  try {
    root = path.dirname(require.resolve('onnxruntime-node/package.json'));
  } catch {
    root = path.join('node_modules', 'onnxruntime-node');
  }
  return path.join(root, 'bin', 'napi-v6', probe.platform, probe.arch, CUDA_PROVIDER_LIBRARY);
}

const hostCudaProviderProbe = (): CudaProviderProbe => ({
  platform: process.platform,
  arch: process.arch,
  fileExists: fs.existsSync,
});

/**
 * Check available ONNX Runtime execution providers and resolve the best device.
 * A cuda backend ORT lists as bundled:false is only used when its provider
 * library is on disk; otherwise cpu. Other unavailable requests fall back to
 * dml → cpu.
 *
 * @param probe - Platform/filesystem seam for the CUDA provider-library check (defaults to the host).
 * @returns The resolved device string ('cpu', 'cuda', or 'dml').
 */
export async function resolveDevice(requested: string, ortModule?: OrtModule, probe: CudaProviderProbe = hostCudaProviderProbe()): Promise<string> {
  if (requested === 'cpu') return 'cpu';
  try {
    const ort: OrtModule = ortModule ?? await dynamicImport('onnxruntime-node');
    if (typeof ort.listSupportedBackends === 'function') {
      const backends: Array<{ name: string; bundled: boolean }> = ort.listSupportedBackends();
      const available = backends.map((b: { name: string }) => b.name);
      logInfo(`[embeddingService] ONNX Runtime backends available: [${available.join(', ')}]`);
      // onnxruntime-node lists cuda as bundled:false whether or not the provider
      // library is installed, so the list alone cannot be trusted (#809).
      const cuda = requested === 'cuda' ? backends.find(b => b.name === 'cuda') : undefined;
      if (cuda && !cuda.bundled) {
        const library = cudaProviderLibraryPath(probe);
        if (probe.fileExists(library)) return 'cuda';
        log('WARN', `[embeddingService] CUDA provider listed by onnxruntime-node but not bundled, and ${library} is absent. Falling back to cpu.`);
        return 'cpu';
      }
      if (available.includes(requested)) return requested;
      // Requested provider not available — try fallback chain
      if (requested === 'cuda' && available.includes('dml')) {
        logWarn(`[embeddingService] CUDA provider not available (onnxruntime-node does not bundle CUDA). Falling back to DML.`);
        logWarn(`[embeddingService] To enable CUDA: install CUDA Toolkit + cuDNN, then copy onnxruntime_providers_cuda.dll into node_modules/onnxruntime-node/bin/`);
        return 'dml';
      }
      logWarn(`[embeddingService] ${requested} provider not available. Available: [${available.join(', ')}]. Falling back to cpu.`);
      return 'cpu';
    } else {
      logWarn(`[embeddingService] onnxruntime-node does not expose listSupportedBackends(). Falling back to cpu.`);
      return 'cpu';
    }
  } catch {
    logWarn(`[embeddingService] Could not probe ONNX Runtime backends (onnxruntime-node not installed or import failed). Falling back to cpu.`);
  }
  return 'cpu';
}

/**
 * Test seam: install a stand-in feature extractor (or clear it with null) so
 * embedText runs its real code path without loading an ONNX model.
 *
 * @param fn - Callable with the transformers.js extractor signature, or null
 */
export function __setEmbeddingExtractorForTests(fn: ((text: string, opts: unknown) => Promise<{ data: ArrayLike<number> }>) | null): void {
  extractor = fn;
  modelLoading = null;
}

/**
 * Embed a single text string into a vector.
 * Triggers lazy model loading on first call.
 */
export async function embedText(text: string, modelName: string, cacheDir: string, device: string = 'cpu', localOnly: boolean = false): Promise<Float32Array> {
  const start = performance.now();
  await ensureModel(modelName, cacheDir, device, localOnly);
  const output = await (extractor as CallableFunction)(text, { pooling: 'mean', normalize: true });
  const vec = new Float32Array(output.data);
  // DEBUG (#689): one line per embedded text; INFO wrote ~358 per search before #674.
  logDebug(`[embeddingService] embedText completed in ${(performance.now() - start).toFixed(1)}ms (${text.substring(0, 60)}${text.length > 60 ? '...' : ''})`);
  return vec;
}

/**
 * Check if the embedding model is ready for use.
 * When localOnly is true, verifies model files exist in the cache directory.
 *
 * @returns Object with `ready` flag and optional remediation `message`.
 */
export function checkModelReadiness(
  modelName: string,
  cacheDir: string,
  localOnly: boolean,
): { ready: boolean; cached: boolean; modelPath: string; message?: string } {
  // #867: two cache layouts. transformers.js, which this server downloads
  // with, writes <cacheDir>/<org>/<name>/ (measured: config.json, tokenizer
  // files and onnx/model.onnx). The Python hub layout is models--<org>--<name>.
  // Checking only the latter reported a downloaded model as missing. Same rule
  // as buildSemanticFallbackNotice (searchSemanticFallback.ts).
  const jsLayout = path.join(cacheDir, ...modelName.split('/'));
  const hubLayout = path.join(cacheDir, `models--${modelName.replace(/\//g, '--')}`);
  const nonEmpty = (dir: string): boolean => {
    try { return fs.existsSync(dir) && fs.readdirSync(dir).length > 0; } catch { return false; } // unreadable: not cached
  };
  const found = [jsLayout, hubLayout].find(nonEmpty);
  const cached = found !== undefined;
  const modelPath = found ?? jsLayout; // where a download will land

  if (cached) {
    return { ready: true, cached: true, modelPath };
  }

  if (!localOnly) {
    return {
      ready: true,
      cached: false,
      modelPath,
      message:
        `Embedding model '${modelName}' is not yet cached. ` +
        `It will be downloaded to '${cacheDir}' on first compute (~90 MB).`,
    };
  }

  return {
    ready: false,
    cached: false,
    modelPath,
    message:
      `Embedding model '${modelName}' not found in cache (${cacheDir}). ` +
      `LOCAL_ONLY is enabled, so the model cannot be downloaded automatically. ` +
      `To fix: set INDEX_SERVER_SEMANTIC_LOCAL_ONLY=0 to allow download, ` +
      `or manually place the model in the cache directory.`,
  };
}

/** Signature for the embed function (injectable for testing). */
export type EmbedFn = (text: string, modelName: string, cacheDir: string, device: string, localOnly: boolean) => Promise<Float32Array>;

/**
 * The exact string handed to the embedder for an entry. Single definition so
 * the cache key below can never drift from what was actually embedded.
 */
export function embeddingTextFor(inst: Pick<InstructionEntry, 'title' | 'semanticSummary'>): string {
  return [inst.title, inst.semanticSummary].join(' ');
}

/**
 * Cache key for one entry's vector (issue #675): sha256 of the derivation
 * version plus the exact embedder input.
 *
 * Reuse used to be decided by `sourceHash`, which hashes the BODY -- but the
 * body is not embedded. A metadata patch that rewrote title or semanticSummary
 * kept the old vector forever, while a body-only patch paid for a re-embed of
 * unchanged text. Keying on the embedded text makes reuse correct by
 * construction: same key, same input, same vector. A store written by an older
 * build holds sourceHash values here, which never equal a text key, so it is
 * re-embedded exactly once and then hits.
 */
export function embeddingKeyFor(text: string): string {
  return crypto.createHash('sha256').update(`${DERIVATION_VERSION}:${text}`, 'utf8').digest('hex');
}

/**
 * Which cached vectors can be reused for `instructions`, and which must be
 * (re)embedded or pruned. The single freshness decision shared by
 * {@link getInstructionEmbeddings} and the dashboard compute route, so the
 * route's cache-hit report can never disagree with what the service does: it
 * used to compare stored keys against the body `sourceHash` and reported every
 * genuine hit as a full recompute (#716).
 */
export function planEmbeddingReuse(
  instructions: InstructionEntry[],
  cached: Pick<EmbeddingCacheData, 'modelName' | 'derivationVersion' | 'entryHashes' | 'embeddings'> | null | undefined,
  modelName: string,
) {
  // Model or derivation changed -> cannot reuse any cached entries.
  const modelChanged = !!cached && cached.modelName !== modelName;
  const derivationChanged = !!cached && cached.derivationVersion !== DERIVATION_VERSION;
  const reusable = !!cached && !modelChanged && !derivationChanged;
  const existingEmbeddings: Record<string, number[]> = (reusable && cached.embeddings) ? cached.embeddings : {};
  const existingKeys: Record<string, string> = (reusable && cached.entryHashes) ? cached.entryHashes : {};

  const currentIds = new Set(instructions.map(i => i.id));
  const toCompute = instructions
    .map(inst => {
      const text = embeddingTextFor(inst);
      return { inst, text, key: embeddingKeyFor(text) };
    })
    .filter(w => existingKeys[w.inst.id] !== w.key || !existingEmbeddings[w.inst.id]);
  const prunable = Object.keys(existingEmbeddings).filter(id => !currentIds.has(id));
  // Full cache hit: every entry's vector was embedded from its current text and
  // there is nothing to prune.
  const fullHit = reusable && toCompute.length === 0 && prunable.length === 0;
  return { modelChanged, derivationChanged, existingEmbeddings, existingKeys, currentIds, toCompute, prunable, fullHit };
}

/**
 * One process's copy of the vectors in one store (issue #743).
 *
 * Without it, every call re-read the whole store (`store.load()`, 58.7 ms at
 * 2k vectors, #750 section 5) and kept nothing it computed: under
 * INDEX_SERVER_MUTATION=0 the save is skipped (#705), so a store with no
 * reusable vectors meant every semantic search re-embedded the whole catalog
 * (measured: 150 embed calls over 3 searches of 50 entries, against 50).
 *
 * Reuse is still decided by the #716 text key: a cached vector serves an
 * entry only while its key equals the key of the entry's current text, so
 * the cache can never serve a vector for text that is no longer embedded.
 *
 * Cross-process freshness (#750 section 5.2): `store.generation()` moves when
 * a process saves (on every save for sqlite, best-effort for the JSON file).
 * Each call compares it with the generation this cache last absorbed and
 * re-loads only when it moved, so process B picks up vectors process A wrote
 * without a restart. A missed move costs re-embeds, never a stale vector,
 * since the text key still gates every reuse. A store without generation()
 * is re-loaded on every call, as before.
 *
 * Keyed by store object: getEmbeddingStore() hands every caller the same store
 * until the mutation mode changes, and a new store starts a new cache.
 */
interface ProcessVectorCache {
  modelName: string;
  /** id -> the text key and the vector embedded from that text. */
  vectors: Map<string, { key: string; vec: Float32Array }>;
  /** store.generation() at the last load; undefined forces a load. */
  seenGeneration: string | undefined;
  /** At the last load: the store's reusable id -> key, or null when it held nothing reusable. */
  storeKeys: Map<string, string> | null;
  /** Why the last load could not be reused (for the MISS log line). */
  storeMissReason: string | undefined;
}

const processVectorCaches = new WeakMap<IEmbeddingStore, ProcessVectorCache>();

function storeGeneration(store: IEmbeddingStore): string | undefined {
  if (typeof store.generation !== 'function') return undefined;
  try {
    return store.generation();
  } catch (err) {
    // Unknown generation: load, which is what every call did before #743.
    logDebug(`[embeddingService] store generation unavailable: ${err instanceof Error ? err.message : 'unknown'}`);
    return undefined;
  }
}

/** Load the store into `cache`, keeping only vectors embedded from an entry's current text. */
function absorbStore(cache: ProcessVectorCache, cached: EmbeddingCacheData | null, modelName: string, wantedKeys: Map<string, string>): void {
  const modelChanged = !!cached && cached.modelName !== modelName;
  const derivationChanged = !!cached && cached.derivationVersion !== DERIVATION_VERSION;
  cache.storeMissReason = !cached ? 'no cache'
    : derivationChanged ? 'derivation version changed'
    : modelChanged ? `model changed (${cached.modelName} -> ${modelName})`
    : undefined;
  if (!cached || modelChanged || derivationChanged) {
    cache.storeKeys = null;
    return;
  }
  const storeKeys = new Map<string, string>();
  for (const [id, key] of Object.entries(cached.entryHashes ?? {})) {
    const vec = cached.embeddings?.[id];
    if (!vec) continue;
    storeKeys.set(id, key);
    if (wantedKeys.get(id) === key && cache.vectors.get(id)?.key !== key) {
      cache.vectors.set(id, { key, vec: new Float32Array(vec) });
    }
  }
  cache.storeKeys = storeKeys;
}

/**
 * What this process's cache for `store` holds, or null when it has none yet.
 * Test seam (#743) and health_check `semantic` (#676 S6a). `bytes` is the
 * float32 payload, the sum of each vector's byteLength (vectors x dims x 4);
 * Map and key overhead are not counted.
 */
export function embeddingCacheStats(store: IEmbeddingStore): { vectors: number; bytes: number; lastSeenGeneration: string | undefined } | null {
  const cache = processVectorCaches.get(store);
  if (!cache) return null;
  let bytes = 0;
  for (const { vec } of cache.vectors.values()) bytes += vec.byteLength;
  return { vectors: cache.vectors.size, bytes, lastSeenGeneration: cache.seenGeneration };
}

/**
 * Get or compute embeddings for all index instructions.
 *
 * Vectors come from this process's cache for `store` (see
 * {@link ProcessVectorCache}), which is refilled from the store whenever its
 * generation moves. Freshness is decided per entry by {@link embeddingKeyFor},
 * never by `indexHash`: the index hash is built from `id:sourceHash` (body
 * only), so it does not change when the embedded title/summary does.
 * `indexHash` is still persisted for diagnostics (dashboard), but it gates
 * nothing.
 *
 * Incremental update: only entries with no vector for their current key are
 * embedded. When the store does not hold exactly the current vectors (new or
 * changed entries, ids that left the catalog, or vectors computed only in
 * memory), it is rewritten -- except under INDEX_SERVER_MUTATION=0 (#705),
 * where the vectors serve this process only.
 *
 * Concurrency lock: concurrent cache-miss requests share a single in-flight computation
 * rather than each independently recomputing the full index.
 *
 * @param embedFn - Injectable embed function (defaults to module embedText; override in tests).
 */
export async function getInstructionEmbeddings(
  instructions: InstructionEntry[],
  indexHash: string,
  embeddingPath: string,
  modelName: string,
  cacheDir: string,
  device: string = 'cpu',
  localOnly: boolean = false,
  embedFn: EmbedFn = embedText,
  /**
   * Destination/source for cached vectors. REQUIRED by design (issue #572).
   *
   * This was optional, and two of three production call sites omitted it. The
   * fallback silently wrote `embeddings.json` regardless of
   * INDEX_SERVER_STORAGE_BACKEND, while the dashboard read `embeddings.db` --
   * 284 entries in one store, 78 in the other, diverging for two weeks with no
   * error. Making it required turns that mistake into a compile error instead
   * of a silent backend switch. Callers should pass `getEmbeddingStore()`.
   */
  store: IEmbeddingStore,
): Promise<Record<string, Float32Array>> {
  const wanted = instructions.map(inst => {
    const text = embeddingTextFor(inst);
    return { inst, text, key: embeddingKeyFor(text) };
  });
  const wantedKeys = new Map(wanted.map(w => [w.inst.id, w.key]));

  let cache = processVectorCaches.get(store);
  if (!cache || cache.modelName !== modelName) {
    cache = { modelName, vectors: new Map(), seenGeneration: undefined, storeKeys: null, storeMissReason: undefined };
    processVectorCaches.set(store, cache);
  }
  // Re-read the store only when a write may have changed it (#750 section 5.2).
  const generation = storeGeneration(store);
  if (generation === undefined || generation !== cache.seenGeneration) {
    absorbStore(cache, store.load(), modelName, wantedKeys);
    cache.seenGeneration = generation;
  }
  const processCache = cache;

  for (const id of [...processCache.vectors.keys()]) {
    if (!wantedKeys.has(id)) processCache.vectors.delete(id);
  }
  const toCompute = wanted.filter(w => processCache.vectors.get(w.inst.id)?.key !== w.key);
  const storeKeys = processCache.storeKeys;
  const storeCurrent = !!storeKeys && storeKeys.size === wanted.length
    && wanted.every(w => storeKeys.get(w.inst.id) === w.key);
  const persist = getRuntimeConfig().mutation?.enabled !== false;

  const snapshot = (): Record<string, Float32Array> => {
    const result: Record<string, Float32Array> = {};
    for (const { inst } of wanted) {
      const hit = processCache.vectors.get(inst.id);
      if (hit) result[inst.id] = new Float32Array(hit.vec);
    }
    return result;
  };

  // Nothing to embed, and nothing to write: serve from memory without locking.
  if (toCompute.length === 0 && (storeCurrent || !persist)) {
    logInfo(`[embeddingService] Embedding cache HIT: ${instructions.length} entries from ${storeCurrent ? embeddingPath : 'process memory'} (model=${modelName})`);
    return snapshot();
  }

  // Concurrency lock: if another call is already computing, wait for it.
  if (indexEmbeddingComputing) {
    logInfo('[embeddingService] Embedding computation already in progress, waiting...');
    // #867 F009: that computation is for ITS caller's entries. Returning its
    // snapshot gave this caller missing or stale vectors. Wait for it, then
    // plan again: what it embedded is in the process cache, so only this
    // caller's remainder is computed.
    try { await indexEmbeddingComputing; } catch { /* its caller sees its error; this call computes its own */ }
    return getInstructionEmbeddings(instructions, indexHash, embeddingPath, modelName, cacheDir, device, localOnly, embedFn, store);
  }

  const reuseCount = instructions.length - toCompute.length;
  const missReason = toCompute.length === 0 ? 'store behind process memory'
    : processCache.storeMissReason && reuseCount === 0 ? processCache.storeMissReason
    : toCompute.length === instructions.length ? 'no reusable vectors'
    : `incremental (${toCompute.length} new/changed, ${reuseCount} reused)`;
  logInfo(`[embeddingService] Embedding cache MISS (${missReason}). Computing embeddings for ${toCompute.length}/${instructions.length} instructions`);

  const computation = (async (): Promise<Record<string, Float32Array>> => {
    for (const { inst, text, key } of toCompute) {
      const vec = await embedFn(text, modelName, cacheDir, device, localOnly);
      processCache.vectors.set(inst.id, { key, vec: new Float32Array(vec) });
    }

    // Persist updated cache. Not under INDEX_SERVER_MUTATION=0 (#705): the
    // vectors still serve this process, but a read-only runtime writes no
    // embeddings.json and opens embeddings.db read-only.
    if (persist) try {
      const embeddings: Record<string, number[]> = {};
      const entryHashes: Record<string, string> = {};
      for (const { inst } of wanted) {
        const hit = processCache.vectors.get(inst.id);
        if (!hit) continue;
        embeddings[inst.id] = Array.from(hit.vec); // lgtm[js/remote-property-injection] — id is schema-validated before reaching index
        entryHashes[inst.id] = hit.key; // lgtm[js/remote-property-injection] — id is schema-validated before reaching index
      }
      const cacheData: EmbeddingCacheData = { indexHash, modelName, entryHashes, embeddings, derivationVersion: DERIVATION_VERSION };
      store.save(cacheData);
      // This write moved the generation. Re-load once rather than trust a
      // generation read after the commit, which another process may already
      // have moved again.
      processCache.seenGeneration = undefined;
      logInfo('[embeddingService] Embeddings cached to disk');
    } catch (err) {
      logWarn(`[embeddingService] Failed to cache embeddings: ${err instanceof Error ? err.message : 'unknown'}`);
    }

    return snapshot();
  })();

  // Release the lock from OUTSIDE the computation. It used to be cleared in a
  // `finally` inside the async body; when there was nothing to embed (a
  // prune-only pass after an archive/remove) that body ran synchronously, so
  // the `finally` fired before the promise was assigned here, and the lock
  // then held a settled promise for the life of the process: every later cache
  // miss returned that stale snapshot and nothing was embedded or saved (#675).
  const lockGeneration = ++indexEmbeddingGeneration;
  indexEmbeddingComputing = computation;
  try {
    return await computation;
  } finally {
    if (indexEmbeddingGeneration === lockGeneration) indexEmbeddingComputing = null;
  }
}

/**
 * One process's copy of the body-chunk vectors in one store (#676 S5).
 *
 * Packed (#750 section 5.1): `vectors` is the single Float32Array that
 * loadChunks() returned, row i at [i * dims, (i + 1) * dims), held as is.
 * A per-vector layout costs 31-45% more memory at 10k vectors and above.
 * Scoring reads the buffer in place, so chunks never go through the per-query
 * copy that {@link getInstructionEmbeddings} makes of each summary vector.
 *
 * Freshness follows #743: the cache reloads only when `store.generation()`
 * moved, and then through one loadChunks() call, which reads the rows and
 * their generation in one read transaction (S3). The generation recorded is
 * the snapshot's own, so a commit landing right after the load still moves it
 * and is picked up on the next search. Each row keeps its text key; a set
 * whose stamp is not the expected one (another model, geometry or derivation)
 * is dropped, never scored. The cache is keyed on the expected stamp too, so a
 * query under another model never reuses a load checked against the old one.
 *
 * Search only reads: chunks are written by the background builder.
 */
interface ProcessChunkCache {
  /** The loaded snapshot's generation; undefined forces a load. */
  seenGeneration: string | undefined;
  /** The expected stamp the load was checked against ({@link chunkStampKey}). */
  stampKey: string;
  dims: number;
  /** Instruction id and text key of each row. */
  ids: string[];
  textKeys: string[];
  vectors: Float32Array;
  /** Euclidean norm of each row, computed once per load. */
  norms: Float64Array;
}

const processChunkCaches = new WeakMap<IEmbeddingStore, ProcessChunkCache>();
/** Summary-only reasons already warned about, per store (#750 section 7.3: once per process and store). */
const chunkWarnings = new WeakMap<IEmbeddingStore, Set<string>>();

function warnChunksOnce(store: IEmbeddingStore, reason: string): void {
  let seen = chunkWarnings.get(store);
  if (!seen) chunkWarnings.set(store, seen = new Set());
  if (seen.has(reason)) return;
  seen.add(reason);
  log('WARN', `[embeddingService] Body chunks not scored: ${reason}. Semantic search is summary-only for this store.`);
}

/** Why a loaded stamp cannot be scored against `expected`, or undefined when it can. */
function chunkStampMismatch(stored: Partial<EmbeddingChunkStamp>, expected: EmbeddingChunkStamp): string | undefined {
  const fields = Object.keys(expected) as Array<keyof EmbeddingChunkStamp>;
  const bad = fields.filter(f => stored[f] !== expected[f]);
  return bad.length === 0 ? undefined
    : `chunk stamp ${bad.map(f => `${f} ${stored[f] ?? '(none)'} != ${expected[f]}`).join(', ')}`;
}

function chunkStampKey(s: EmbeddingChunkStamp): string {
  return JSON.stringify([s.model, s.geometry, s.derivation]);
}

function refreshChunkCache(store: IEmbeddingStore, expected: EmbeddingChunkStamp): ProcessChunkCache | undefined {
  if (typeof store.loadChunks !== 'function') {
    warnChunksOnce(store, 'the embedding store has no chunk tables (JSON store or fallback)');
    return undefined;
  }
  let cache = processChunkCaches.get(store);
  const generation = storeGeneration(store);
  const stampKey = chunkStampKey(expected);
  // Same generation and same expected stamp (as getInstructionEmbeddings keys on modelName).
  if (cache && generation !== undefined && generation === cache.seenGeneration && cache.stampKey === stampKey) return cache;
  let snap: EmbeddingChunkSnapshot | null;
  try {
    snap = store.loadChunks();
  } catch (err) {
    // Summary-only for this search; nothing is cached, so the next one retries.
    warnChunksOnce(store, `loading them failed (${err instanceof Error ? err.message : String(err)})`);
    return undefined;
  }
  cache = { seenGeneration: snap?.generation ?? generation, stampKey, dims: 0, ids: [], textKeys: [], vectors: new Float32Array(0), norms: new Float64Array(0) };
  processChunkCaches.set(store, cache);
  if (!snap) {
    warnChunksOnce(store, 'embeddings.db has no chunk tables (read-only, schema 1)');
    return cache;
  }
  const mismatch = snap.rows.length > 0 ? chunkStampMismatch(snap.stamp, expected) : undefined;
  if (mismatch) {
    warnChunksOnce(store, `${mismatch} (stale until the builder re-stamps)`);
    return cache;
  }
  const { dims, vectors } = snap;
  const norms = new Float64Array(snap.rows.length);
  for (let r = 0, off = 0; r < norms.length; r++, off += dims) {
    let sq = 0;
    for (let i = 0; i < dims; i++) sq += vectors[off + i] * vectors[off + i];
    norms[r] = Math.sqrt(sq);
  }
  Object.assign(cache, { dims, vectors, norms, ids: snap.rows.map(r => r.instructionId), textKeys: snap.rows.map(r => r.textKey) });
  return cache;
}

/**
 * Best body-chunk cosine similarity per entry for `queryVec` (#676 S5,
 * #750 section 6.1); entries with no current chunk are absent. The caller
 * scores an entry as max(summary, best chunk). Empty, with one WARN per
 * store, when the store keeps no chunks; empty when the stored stamp is not
 * `expected`, so a model or geometry change never serves old chunk vectors.
 */
export function bestChunkSimilarities(queryVec: Float32Array, store: IEmbeddingStore, expected: EmbeddingChunkStamp): Map<string, number> {
  const best = new Map<string, number>();
  const cache = refreshChunkCache(store, expected);
  if (!cache || cache.ids.length === 0 || cache.dims !== queryVec.length) return best;
  const { dims, ids, vectors, norms } = cache;
  let sq = 0;
  for (let i = 0; i < dims; i++) sq += queryVec[i] * queryVec[i];
  const queryNorm = Math.sqrt(sq);
  for (let r = 0, off = 0; r < ids.length; r++, off += dims) {
    let dot = 0;
    for (let i = 0; i < dims; i++) dot += queryVec[i] * vectors[off + i];
    // The same arithmetic as cosineSimilarity, without a per-row subarray.
    const denom = queryNorm * norms[r];
    const sim = denom === 0 ? 0 : dot / denom;
    // A NaN/Infinity value read back below the write validation would make the
    // entry's max NaN and drop it from results; skip the chunk instead.
    if (!Number.isFinite(sim)) continue;
    const prev = best.get(ids[r]);
    if (prev === undefined || sim > prev) best.set(ids[r], sim);
  }
  return best;
}

/**
 * Test seam (#676 S5): this process's chunk cache for `store`, or null when it
 * has none. `bytes` is the float32 payload, chunks x dims x 4, the same meaning
 * as {@link embeddingCacheStats}; ids, keys and norms are not counted. Counts
 * only: the vector buffer never leaves this module, so a caller that
 * serializes the result (health_check) cannot emit every float.
 */
export function embeddingChunkCacheStats(store: IEmbeddingStore): { chunks: number; dims: number; bytes: number; lastSeenGeneration: string | undefined } | null {
  const cache = processChunkCaches.get(store);
  return cache ? { chunks: cache.ids.length, dims: cache.dims, bytes: cache.vectors.byteLength, lastSeenGeneration: cache.seenGeneration } : null;
}
