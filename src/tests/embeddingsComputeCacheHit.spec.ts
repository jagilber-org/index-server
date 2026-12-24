/**
 * POST /embeddings/compute cache-hit reporting (PR #716 review block).
 *
 * The route pre-flights the store to report computed / reused / cacheHit. After
 * #675 the stored per-entry keys are embedded-text keys, but the pre-flight
 * still compared them against the body sourceHash, so a genuine full cache hit
 * (service embeds nothing) was reported as computed:N, reused:0, cacheHit:false.
 *
 * These run the real route against the real getInstructionEmbeddings and a real
 * JsonEmbeddingStore; only the model is replaced (a counting fake embedFn), so
 * the report is checked against what the service actually embedded.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import express from 'express';
import type { InstructionEntry } from '../models/instruction.js';

interface ComputeReport {
  success: boolean;
  count: number;
  computed: number;
  reused: number;
  cacheHit: boolean;
}

function post(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'POST' }, (res) => {
      let data = '';
      res.on('data', (chunk: Buffer) => { data += chunk.toString(); });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }));
    });
    req.on('error', reject);
    req.setTimeout(10000, () => { req.destroy(new Error('timeout')); });
    req.end();
  });
}

function entry(n: number, overrides: Partial<InstructionEntry> = {}): InstructionEntry {
  return {
    id: `cache-hit-${n}`,
    title: `Title ${n}`,
    semanticSummary: `Summary ${n}`,
    body: `Body ${n}`,
    sourceHash: `body-hash-${n}`,
    ...overrides,
  } as InstructionEntry;
}

describe('POST /embeddings/compute reports cache hits from embedded-text keys (#716)', () => {
  let server: http.Server;
  let url: string;
  let tmpDir: string;
  let list: InstructionEntry[];
  let embedCalls = 0;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emb-cache-hit-'));
    vi.resetModules();
    vi.doMock('../config/runtimeConfig.js', async () => {
      const actual = await vi.importActual<typeof import('../config/runtimeConfig.js')>('../config/runtimeConfig.js');
      return {
        ...actual,
        getRuntimeConfig: () => {
          const real = actual.getRuntimeConfig();
          return {
            ...real,
            semantic: {
              ...real.semantic,
              enabled: true,
              embeddingPath: path.join(tmpDir, 'embeddings.json'),
              model: 'test-model',
              cacheDir: tmpDir,
              device: 'cpu',
              localOnly: true,
            },
            dashboard: { ...real.dashboard, http: { ...real.dashboard.http, adminApiKey: undefined } },
          };
        },
      };
    });
    vi.doMock('../services/embeddingService.js', async () => {
      const actual = await vi.importActual<typeof import('../services/embeddingService.js')>('../services/embeddingService.js');
      const fakeEmbed = async (text: string) => {
        embedCalls++;
        return new Float32Array([text.length, 1, 2, 3]);
      };
      return {
        ...actual,
        getInstructionEmbeddings: (...args: Parameters<typeof actual.getInstructionEmbeddings>) => {
          args[7] = fakeEmbed;
          return actual.getInstructionEmbeddings(...args);
        },
      };
    });

    const { createEmbeddingsRoutes } = await import('../dashboard/server/routes/embeddings.routes.js');
    const { JsonEmbeddingStore } = await import('../services/storage/jsonEmbeddingStore.js');
    const store = new JsonEmbeddingStore(path.join(tmpDir, 'embeddings.json'));

    const app = express();
    app.use((_req, res, next) => {
      res.locals.indexState = { list, hash: 'index-hash' };
      next();
    });
    app.use('/api', createEmbeddingsRoutes(undefined, store));
    server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/embeddings/compute`;
  });

  afterAll(() => {
    vi.doUnmock('../config/runtimeConfig.js');
    vi.doUnmock('../services/embeddingService.js');
    vi.resetModules();
    if (server) server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    fs.rmSync(path.join(tmpDir, 'embeddings.json'), { force: true });
    list = [entry(1), entry(2), entry(3)];
    embedCalls = 0;
  });

  async function compute(): Promise<ComputeReport & { embedded: number }> {
    const before = embedCalls;
    const res = await post(url);
    expect(res.status, res.body).toBe(200);
    return { ...(JSON.parse(res.body) as ComputeReport), embedded: embedCalls - before };
  }

  it('a second compute on an unchanged catalog is a full cache hit', async () => {
    const first = await compute();
    expect(first).toMatchObject({ success: true, count: 3, computed: 3, reused: 0, cacheHit: false, embedded: 3 });

    const second = await compute();
    expect(second).toMatchObject({ success: true, count: 3, computed: 0, reused: 3, cacheHit: true, embedded: 0 });
  });

  it('a body-only change is still a full cache hit (the body is not embedded)', async () => {
    await compute();
    list = [entry(1, { body: 'Body 1 rewritten', sourceHash: 'body-hash-1-v2' }), entry(2), entry(3)];

    const after = await compute();
    expect(after).toMatchObject({ count: 3, computed: 0, reused: 3, cacheHit: true, embedded: 0 });
  });

  it('control: one changed summary is recomputed and reported as such', async () => {
    await compute();
    list = [entry(1), entry(2, { semanticSummary: 'Summary 2 rewritten' }), entry(3)];

    const after = await compute();
    expect(after).toMatchObject({ count: 3, computed: 1, reused: 2, cacheHit: false, embedded: 1 });
  });
});
