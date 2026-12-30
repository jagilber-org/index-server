/**
 * Unit tests for checkModelReadiness() — Issue 3 fix.
 *
 * Validates that LOCAL_ONLY mode is checked against the model cache,
 * and appropriate remediation messages are provided.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';

const MOCK_LOGGING = { level: 'warn', verbose: false, json: false, sync: false, diagnostics: false, protocol: false, sentinelRequested: false };

describe('checkModelReadiness', () => {
  let checkModelReadiness: typeof import('../../services/embeddingService').checkModelReadiness;
  let embedText: typeof import('../../services/embeddingService').embedText;
  let tmpDir: string;

  beforeEach(async () => {
    vi.resetModules();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emb-readiness-'));

    vi.doMock('../../config/runtimeConfig', () => ({
      getRuntimeConfig: () => ({ logging: MOCK_LOGGING }),
    }));

    const mod = await import('../../services/embeddingService.js');
    checkModelReadiness = mod.checkModelReadiness;
    embedText = mod.embedText;
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns ready=true when localOnly is false (can download on demand)', () => {
    const result = checkModelReadiness('Xenova/all-MiniLM-L6-v2', tmpDir, false);
    expect(result.ready).toBe(true);
    expect(result.cached).toBe(false);
    // Informational message present when uncached (model will download on first use).
    expect(result.message).toBeDefined();
    expect(result.message).toContain('not yet cached');
  });

  it('returns ready=true with no message when model is cached and localOnly=false', () => {
    const modelDir = path.join(tmpDir, 'models--Xenova--all-MiniLM-L6-v2');
    fs.mkdirSync(modelDir, { recursive: true });
    fs.writeFileSync(path.join(modelDir, 'config.json'), '{}');
    const result = checkModelReadiness('Xenova/all-MiniLM-L6-v2', tmpDir, false);
    expect(result.ready).toBe(true);
    expect(result.cached).toBe(true);
    expect(result.message).toBeUndefined();
  });

  it('returns ready=true when localOnly is true and model files exist in cache', () => {
    // Create the expected HuggingFace cache directory structure
    const modelDir = path.join(tmpDir, 'models--Xenova--all-MiniLM-L6-v2');
    fs.mkdirSync(modelDir, { recursive: true });
    fs.writeFileSync(path.join(modelDir, 'config.json'), '{}');

    const result = checkModelReadiness('Xenova/all-MiniLM-L6-v2', tmpDir, true);
    expect(result.ready).toBe(true);
  });

  it('returns ready=false with remediation when localOnly is true and model not cached', () => {
    const result = checkModelReadiness('Xenova/all-MiniLM-L6-v2', tmpDir, true);
    expect(result.ready).toBe(false);
    expect(result.message).toBeDefined();
    expect(result.message).toContain('LOCAL_ONLY');
    expect(result.message).toContain('INDEX_SERVER_SEMANTIC_LOCAL_ONLY=0');
  });

  it('returns ready=false when model directory exists but is empty', () => {
    const modelDir = path.join(tmpDir, 'models--Xenova--all-MiniLM-L6-v2');
    fs.mkdirSync(modelDir, { recursive: true });

    const result = checkModelReadiness('Xenova/all-MiniLM-L6-v2', tmpDir, true);
    expect(result.ready).toBe(false);
    expect(result.message).toContain('not found in cache');
  });

  // #867: transformers.js (what this server downloads with) caches at <cacheDir>/<org>/<name>/,
  // not the Python hub layout, so a model it had downloaded was reported missing.
  it('recognises the transformers.js cache layout <cacheDir>/<org>/<name>/', () => {
    const modelDir = path.join(tmpDir, 'Xenova', 'all-MiniLM-L6-v2');
    fs.mkdirSync(path.join(modelDir, 'onnx'), { recursive: true });
    fs.writeFileSync(path.join(modelDir, 'config.json'), '{}');
    const result = checkModelReadiness('Xenova/all-MiniLM-L6-v2', tmpDir, true);
    expect(result.cached, 'a model transformers.js downloaded is reported missing').toBe(true);
    expect(result.ready).toBe(true);
    expect(result.modelPath).toBe(modelDir);
  });

  it('an empty transformers.js directory is not a cached model', () => {
    fs.mkdirSync(path.join(tmpDir, 'Xenova', 'all-MiniLM-L6-v2'), { recursive: true });
    expect(checkModelReadiness('Xenova/all-MiniLM-L6-v2', tmpDir, true).cached).toBe(false);
  });

  it('rejects an absent or incomplete offline model without calling fetch', async () => {
    const model = 'Xenova/all-MiniLM-L6-v2';
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network access'));
    try {
      await expect(embedText('sample', model, tmpDir, 'cpu', true)).rejects.toThrow('local_files_only=true');
      const modelDir = path.join(tmpDir, ...model.split('/'));
      fs.mkdirSync(path.join(modelDir, 'onnx'), { recursive: true });
      fs.writeFileSync(path.join(modelDir, 'config.json'), '{}');
      fs.writeFileSync(path.join(modelDir, 'onnx', 'model.onnx'), '');
      await expect(embedText('sample', model, tmpDir, 'cpu', true)).rejects.toThrow('local_files_only=true');
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('states the measured download size (90,387,606 bytes for model.onnx), not 25 MB', () => {
    const result = checkModelReadiness('Xenova/all-MiniLM-L6-v2', tmpDir, false);
    expect(result.message).toContain('~90 MB');
    expect(result.message).not.toContain('25 MB');
  });
});
