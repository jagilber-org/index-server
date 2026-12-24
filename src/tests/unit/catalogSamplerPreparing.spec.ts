/**
 * #867: on the first start of a new catalog, the dashboard's catalog sampler
 * takes its first sample while the catalog is still being prepared.
 * `ensureLoaded()` then refuses with the retryable `CatalogPreparingError`.
 *
 * Measured before the fix (fresh SQLite sandbox, capture-screenshots.mjs):
 * the first sample cycle ran ~390 ms before "[storage] Catalog prepared",
 * logged `WARN CatalogSampler: getRawIndexState() returned null`, and the
 * Monitoring tab showed a warning badge "1" on every new install.
 *
 * Preparing is a busy state, not a failure: no WARN, and the sample is tried
 * again until one lands. A preparation that failed is still a real problem and
 * still warns.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

function entryJson(id: string): string {
  return JSON.stringify({
    id, title: `Test ${id}`, body: 'body', priority: 4, priorityTier: 'P4',
    audience: 'all', requirement: 'optional', contentType: 'instruction', status: 'draft',
  });
}

let tmpDir: string;
const ORIG_DIR = process.env.INDEX_SERVER_DIR;

beforeEach(() => {
  vi.resetModules();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-preparing-'));
  const dir = path.join(tmpDir, 'instructions');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'alpha.json'), entryJson('alpha'));
  fs.writeFileSync(path.join(dir, 'bravo.json'), entryJson('bravo'));
  // Last change a minute ago: a settled catalog, so only preparation can make it busy.
  fs.writeFileSync(path.join(dir, '.index-version'), `${Date.now() - 60_000}-seed`);
  process.env.INDEX_SERVER_DIR = dir;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (ORIG_DIR === undefined) delete process.env.INDEX_SERVER_DIR;
  else process.env.INDEX_SERVER_DIR = ORIG_DIR;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function loadModules() {
  const ctx = await import('../../services/indexContext.js');
  ctx._resetIndexContextStateForTests();
  ctx._resetBulkMutationGuard();
  const prep = await import('../../services/storage/catalogPreparation.js');
  prep._resetCatalogPreparationForTests();
  const sampler = await import('../../dashboard/server/CatalogSampler.js');
  return { prep, ...sampler };
}

describe('#867 the catalog sampler during start-up preparation', () => {
  it('a sample taken while the catalog is being prepared logs no WARN and is tried again until one lands', async () => {
    const { prep, CatalogSampler, productionSamplerOptions } = await loadModules();
    prep._holdCatalogStateForTests('preparing');
    // Falsification: the production read really is refused at this point.
    const { ensureLoaded } = await import('../../services/indexContext.js');
    expect(() => ensureLoaded()).toThrow(prep.CatalogPreparingError);

    vi.useFakeTimers({ now: Date.now(), toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const warns: string[] = [];
    const recorded: Array<{ indexCount: number }> = [];
    const sampler = new CatalogSampler({
      ...productionSamplerOptions({ loadUsageSnapshot: () => ({}), onLogWarn: (m) => warns.push(m) }),
      recordSample: (s) => recorded.push(s),
    });
    sampler.start();
    try {
      expect(warns).toEqual([]);
      expect(recorded).toEqual([]);

      // Still preparing a while later: still quiet, still nothing recorded.
      await vi.advanceTimersByTimeAsync(25_000);
      expect(warns).toEqual([]);
      expect(recorded).toEqual([]);

      // Preparation ends; the next retry records the catalog without a restart.
      prep._holdCatalogStateForTests('ready');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(warns).toEqual([]);
      expect(recorded.length).toBeGreaterThanOrEqual(1);
      expect(recorded[0].indexCount).toBe(2);
    } finally {
      sampler.stop();
    }
  });

  it('sample() reports a catalog that is being prepared as busy, not failed', async () => {
    const { prep, CatalogSampler, productionSamplerOptions } = await loadModules();
    prep._holdCatalogStateForTests('preparing');
    const warns: string[] = [];
    const sampler = new CatalogSampler({
      ...productionSamplerOptions({ loadUsageSnapshot: () => ({}), onLogWarn: (m) => warns.push(m) }),
      recordSample: () => undefined,
    });
    expect(sampler.sample()).toBe('busy');
    prep._holdCatalogStateForTests('waiting');
    expect(sampler.sample()).toBe('busy');
    expect(warns).toEqual([]);
  });

  it('a preparation that failed is still a failed sample with one WARN', async () => {
    const { prep, CatalogSampler, productionSamplerOptions } = await loadModules();
    prep._holdCatalogStateForTests('failed', 'disk full');
    const warns: string[] = [];
    const sampler = new CatalogSampler({
      ...productionSamplerOptions({ loadUsageSnapshot: () => ({}), onLogWarn: (m) => warns.push(m) }),
      recordSample: () => undefined,
    });
    expect(sampler.sample()).toBe('failed');
    expect(sampler.sample()).toBe('failed');
    expect(warns).toHaveLength(1);
  });
});
