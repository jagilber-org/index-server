/**
 * Semantic search must say when it fell back to keyword mode (#867).
 *
 * With INDEX_SERVER_SEMANTIC_ENABLED=1 and INDEX_SERVER_SEMANTIC_LOCAL_ONLY on
 * (the default profile's value) and no cached model, semantic search cannot
 * load its model. handleInstructionsSearch used to fall back to keyword mode
 * and report only `query.mode: "keyword"`, so a caller who asked for semantic
 * search could not tell that it was not used, why, or how to fix it.
 *
 * Rows:
 *  - LOCAL_ONLY with no cached model: `semanticFallback` names the reason and
 *    the setting that changes it.
 *  - any other semantic failure: `semanticFallback` says keyword mode was used
 *    and points at the server log; no setting is suggested.
 *  - semantic never requested (disabled, or explicit keyword mode): no notice.
 *  - every response, including the existing `autoTokenized`, `hints` and
 *    `_meta` fields, validates against the published index_search output schema.
 *
 * All embedding calls are mocked; no model is downloaded or loaded.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Ajv from 'ajv';

const MOCK_LOGGING = { level: 'warn', verbose: false, json: false, sync: false, diagnostics: false, protocol: false, sentinelRequested: false };

type SearchFn = typeof import('../../services/handlers.search').handleInstructionsSearch;

const ENTRY = {
  id: 'deploy-guide',
  title: 'Deployment guide',
  body: 'Steps for deployment content and rollback.',
  priority: 10,
  audience: 'all',
  requirement: 'recommended',
  categories: ['ops'],
  contentType: 'instruction',
  sourceHash: 'h1',
  schemaVersion: '1',
  createdAt: '2025-01-01T00:00:00Z',
  updatedAt: '2025-01-01T00:00:00Z',
};

let cacheDir: string;

async function loadSearch(semantic: { enabled: boolean; localOnly: boolean }, embedError?: Error): Promise<SearchFn> {
  vi.resetModules();
  vi.doMock('../../services/indexContext', () => ({
    ensureLoaded: () => ({
      loadedAt: new Date().toISOString(),
      hash: 'h1',
      byId: new Map([[ENTRY.id, ENTRY]]),
      list: [ENTRY],
      fileCount: 1,
      versionMTime: 0,
      versionToken: 'v1',
    }),
    incrementUsage: () => undefined,
  }));
  vi.doMock('../../config/runtimeConfig', () => ({
    getRuntimeConfig: () => ({
      instructions: { defaultPageSize: 50 },
      logging: MOCK_LOGGING,
      index: { omitZeroResultQuery: false, autoUsageTrack: false },
      semantic: {
        enabled: semantic.enabled,
        model: 'Xenova/all-MiniLM-L6-v2',
        cacheDir,
        embeddingPath: path.join(cacheDir, 'embeddings.json'),
        device: 'cpu',
        localOnly: semantic.localOnly,
      },
    }),
  }));
  if (embedError) {
    vi.doMock('../../services/embeddingService', async () => {
      const actual = await vi.importActual('../../services/embeddingService');
      return {
        ...(actual as object),
        embedText: vi.fn().mockRejectedValue(embedError),
        getInstructionEmbeddings: vi.fn().mockRejectedValue(embedError),
      };
    });
  }
  const mod = await import('../../services/handlers.search.js');
  return mod.handleInstructionsSearch;
}

async function validateAgainstPublishedSchema(result: unknown): Promise<void> {
  const { schemas } = await import('../../schemas/index.js');
  const validate = new Ajv({ strict: false }).compile(schemas['index_search'] as object);
  const ok = validate(result);
  expect(validate.errors ?? [], JSON.stringify(validate.errors)).toEqual([]);
  expect(ok).toBe(true);
}

describe('index_search semantic fallback notice (#867)', () => {
  beforeEach(() => {
    cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sem-fallback-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
    fs.rmSync(cacheDir, { recursive: true, force: true });
  });

  it('LOCAL_ONLY with no cached model: keyword mode is reported with the reason and the setting', async () => {
    const search = await loadSearch(
      { enabled: true, localOnly: true },
      new Error('Could not locate file: "https://huggingface.co/Xenova/all-MiniLM-L6-v2/resolve/main/tokenizer.json".'),
    );
    const result = await search({ keywords: ['deployment'], mode: 'semantic' });

    expect(result.query.mode).toBe('keyword');
    expect(result.results.map(r => r.instructionId)).toContain('deploy-guide');
    expect(result.semanticFallback).toBeDefined();
    expect(result.semanticFallback!.usedMode).toBe('keyword');
    expect(result.semanticFallback!.reason).toBe('model_not_cached_local_only');
    expect(result.semanticFallback!.setting).toBe('INDEX_SERVER_SEMANTIC_LOCAL_ONLY=0');
    expect(result.semanticFallback!.message).toMatch(/keyword/i);
    expect(result.semanticFallback!.message).toContain('INDEX_SERVER_SEMANTIC_LOCAL_ONLY');
    await validateAgainstPublishedSchema(result);
  });

  it('default mode under SEMANTIC_ENABLED=1 counts as asking for semantic search', async () => {
    const search = await loadSearch({ enabled: true, localOnly: true }, new Error('model missing'));
    const result = await search({ keywords: ['deployment'] });

    expect(result.query.mode).toBe('keyword');
    expect(result.semanticFallback?.reason).toBe('model_not_cached_local_only');
    await validateAgainstPublishedSchema(result);
  });

  it('any other semantic failure: keyword mode is reported, the log is named, no setting is suggested', async () => {
    const search = await loadSearch({ enabled: true, localOnly: false }, new Error('Model loading failed: out of memory'));
    const result = await search({ keywords: ['deployment'], mode: 'semantic' });

    expect(result.query.mode).toBe('keyword');
    expect(result.semanticFallback?.reason).toBe('semantic_search_failed');
    expect(result.semanticFallback?.setting).toBeUndefined();
    expect(result.semanticFallback?.message).toMatch(/server log/i);
    // The raw error text can carry local paths; it stays in the server log.
    expect(result.semanticFallback?.message).not.toContain('out of memory');
    await validateAgainstPublishedSchema(result);
  });

  it('LOCAL_ONLY with the model cached (transformers.js layout): the failure is not blamed on LOCAL_ONLY', async () => {
    // transformers.js writes <cacheDir>/Xenova/all-MiniLM-L6-v2/{config.json,onnx/model.onnx,...},
    // measured with a real download into an empty cache.
    const modelDir = path.join(cacheDir, 'Xenova', 'all-MiniLM-L6-v2');
    fs.mkdirSync(modelDir, { recursive: true });
    fs.writeFileSync(path.join(modelDir, 'config.json'), '{}');
    const search = await loadSearch({ enabled: true, localOnly: true }, new Error('onnx session failed'));
    const result = await search({ keywords: ['deployment'], mode: 'semantic' });

    expect(result.semanticFallback?.reason).toBe('semantic_search_failed');
    expect(result.semanticFallback?.setting).toBeUndefined();
    await validateAgainstPublishedSchema(result);
  });

  it('semantic disabled and no mode given: no notice', async () => {
    const search = await loadSearch({ enabled: false, localOnly: true });
    const result = await search({ keywords: ['deployment content'] });

    expect(result.query.mode).toBe('keyword');
    expect(result.semanticFallback).toBeUndefined();
    expect(result.autoTokenized).toBe(true);
    await validateAgainstPublishedSchema(result);
  });

  it('explicit keyword mode with semantic enabled: no notice', async () => {
    const search = await loadSearch({ enabled: true, localOnly: true }, new Error('must not be called'));
    const result = await search({ keywords: ['deployment'], mode: 'keyword' });

    expect(result.query.mode).toBe('keyword');
    expect(result.semanticFallback).toBeUndefined();
    await validateAgainstPublishedSchema(result);
  });

  it('a zero-result keyword search with hints still validates', async () => {
    const search = await loadSearch({ enabled: false, localOnly: true });
    const result = await search({ keywords: ['nonexistentzzz'] });

    expect(result.totalMatches).toBe(0);
    expect(result.hints?.length).toBeGreaterThan(0);
    await validateAgainstPublishedSchema(result);
  });
});
