import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const cjsRequire = createRequire(resolve(__dirname, 'backendCompareScript.spec.ts'));
const adapter = readFileSync(
  resolve(__dirname, '..', '..', '..', 'scripts', 'perf', 'backend-compare.mjs'),
  'utf8',
);
const benchmark = cjsRequire('../../../scripts/perf/backend-compare-core.cjs') as {
  PASSIVE_WORKLOADS: Array<{ name: string; method: string; path: string; validate: (payload: unknown) => boolean }>;
  assertPassiveWorkloads: (workloads: Array<{ name: string; method?: string; path: string; validate: (payload: unknown) => boolean }>) => void;
  compareCatalogs: (left: { count: number; responseBytes: number }, right: { count: number; responseBytes: number }) => unknown;
  percentile: (values: number[], percent: number) => number;
  summarize: (values: number[]) => unknown;
  validateWorkloadResponse: (name: string, statusCode: number, payload: unknown) => unknown;
};

describe('backend-compare passive benchmark contract', () => {
  it('keeps the executable adapter wired to the tested contract core', () => {
    expect(adapter).toContain("import benchmarkCore from './backend-compare-core.cjs'");
  });

  it('uses only dashboard routes that do not auto-track instruction usage', () => {
    expect(() => benchmark.assertPassiveWorkloads(benchmark.PASSIVE_WORKLOADS)).not.toThrow();
    expect(benchmark.PASSIVE_WORKLOADS.map((workload) => workload.path)).toEqual([
      '/api/status',
      '/api/instructions',
      '/api/instructions_categories',
      '/api/instructions/002-content-model',
    ]);
  });

  it('rejects search, MCP retrieval, mutation, migration, reload, and repair routes', () => {
    const unsafeWorkloads = [
      { method: 'GET', path: '/api/instructions_search?q=test' },
      { method: 'POST', path: '/api/sqlite/migrate' },
      { method: 'POST', path: '/api/sqlite/repair' },
      { method: 'POST', path: '/api/admin/reload' },
      { method: 'POST', path: '/api/instructions/test' },
    ];

    for (const workload of unsafeWorkloads) {
      expect(() => benchmark.assertPassiveWorkloads([{ name: 'unsafe', ...workload, validate: () => true }])).toThrow(/not passive/i);
    }
  });

  it('computes nearest-rank latency statistics deterministically', () => {
    const values = [10, 1, 5, 20, 7];
    expect(benchmark.percentile([...values].sort((a, b) => a - b), 50)).toBe(7);
    expect(benchmark.percentile([...values].sort((a, b) => a - b), 95)).toBe(20);
    expect(benchmark.summarize(values)).toMatchObject({
      samples: 5,
      minMs: 1,
      meanMs: 8.6,
      p50Ms: 7,
      p95Ms: 20,
      maxMs: 20,
    });
  });

  it('reports catalog drift instead of pretending unequal catalogs are identical', () => {
    expect(benchmark.compareCatalogs(
      { count: 1386, responseBytes: 435901 },
      { count: 1384, responseBytes: 435312 },
    )).toEqual({
      comparable: true,
      exactCountMatch: false,
      countDelta: -2,
      countDeltaPercent: -0.14,
      responseBytesDelta: -589,
      warnings: ['Catalog counts differ (left=1386, right=1384).'],
    });
  });

  it('fails closed when endpoint payloads violate their workload contract', () => {
    expect(() => benchmark.validateWorkloadResponse('status', 200, { status: 'offline' })).toThrow(/validation failed/i);
    expect(() => benchmark.validateWorkloadResponse('catalog-list', 500, { success: false })).toThrow(/HTTP 500/i);
    expect(() => benchmark.validateWorkloadResponse('known-entry', 200, { success: true, content: { id: 'wrong' } })).toThrow(/validation failed/i);
  });
});
