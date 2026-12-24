/**
 * Regression for #774: the catalog/signals history mixed conflicting snapshots
 * from several server instances into one series.
 *
 * Live symptom (2026-10-15): GET /api/system/resources returned 3,646 samples
 * with 833 adjacent jumps of >= 100 entries, the count bouncing 1543 <-> 1727
 * every few seconds while no catalog mutation happened.
 *
 * Two causes, both covered here:
 *   1. catalog_samples rows carried no catalog or instance identity, so every
 *      process sharing one metrics DB read every other process's samples back
 *      as one timeline (instances pointed at different catalogs interleave).
 *   2. The sampler trusted process-local `getRawIndexState()`, which another
 *      process's writes never refresh, so instances sharing ONE catalog wrote
 *      stale and current counts side by side.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { IndexState } from '../../services/indexContext';
import type { CatalogSampleRow } from '../../services/storage/sqliteActivityStore';

function makeIndexState(count: number): IndexState {
  const list = Array.from({ length: count }, (_, i) => ({
    id: `entry-${i}`,
    title: `Entry ${i}`,
    body: '',
    retrievedCount: 0,
    appliedCount: 0,
  }));
  return {
    loadedAt: '2026-01-01T00:00:00Z',
    hash: 'h',
    byId: new Map(list.map((e) => [e.id, e as never])),
    list: list as never[],
    fileCount: count,
    versionMTime: 0,
    versionToken: '',
  };
}

function writeInstruction(dir: string, id: string): void {
  fs.writeFileSync(
    path.join(dir, `${id}.json`),
    JSON.stringify({
      id,
      title: `Test ${id}`,
      body: 'body',
      priority: 4,
      priorityTier: 'P4',
      audience: 'all',
      requirement: 'optional',
      contentType: 'instruction',
      status: 'draft',
    }),
    'utf8',
  );
}

let tmpDir: string;
let openStores: Array<{ close(): void }>;
let now: number;
const ORIG_DIR = process.env.INDEX_SERVER_DIR;

beforeEach(() => {
  vi.resetModules();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-scope-'));
  openStores = [];
  // Samples are keyed on ts; drive the clock so each sample gets its own row.
  now = 1_790_000_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const s of openStores) {
    try { s.close(); } catch { /* already closed */ }
  }
  if (ORIG_DIR === undefined) delete process.env.INDEX_SERVER_DIR;
  else process.env.INDEX_SERVER_DIR = ORIG_DIR;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function openStore(dbPath = path.join(tmpDir, 'activity.db')) {
  const { SqliteActivityStore } = await import('../../services/storage/sqliteActivityStore.js');
  const store = new SqliteActivityStore(dbPath);
  openStores.push(store);
  return store;
}

describe('#774 catalog samples are scoped to one catalog', () => {
  it('two instances on different catalogs sharing a metrics DB do not interleave', async () => {
    const { CatalogSampler } = await import('../../dashboard/server/CatalogSampler.js');
    const store = await openStore();
    const wiring = {
      loadUsageSnapshot: () => ({}),
      isSettling: () => false,
      recordSample: (s: CatalogSampleRow) => store.recordSample(s),
      readSamples: (o: { since?: number; limit?: number; catalog?: string }) => store.getSamples(o),
    };
    const big = new CatalogSampler({ ...wiring, getRawIndexState: () => makeIndexState(200), catalogId: 'json:/catalog-a', instanceId: '1@a' });
    const small = new CatalogSampler({ ...wiring, getRawIndexState: () => makeIndexState(17), catalogId: 'json:/catalog-b', instanceId: '2@b' });

    // The issue's synthetic reproduction: alternating writers, 200,17,200,17.
    for (const sampler of [big, small, big, small]) {
      sampler.sample();
      now += 5_000;
    }

    expect(big.getDurableHistory().map((s) => s.indexCount)).toEqual([200, 200]);
    expect(small.getDurableHistory().map((s) => s.indexCount)).toEqual([17, 17]);
  });

  it('records which catalog and instance wrote each row', async () => {
    const { CatalogSampler } = await import('../../dashboard/server/CatalogSampler.js');
    const store = await openStore();
    const sampler = new CatalogSampler({
      getRawIndexState: () => makeIndexState(3),
      loadUsageSnapshot: () => ({}),
      isSettling: () => false,
      recordSample: (s) => store.recordSample(s),
      readSamples: (o) => store.getSamples(o),
      catalogId: 'json:/catalog-a',
      instanceId: '4242@a',
    });
    sampler.sample();

    const [row] = store.getSamples();
    expect(row.catalog).toBe('json:/catalog-a');
    expect(row.instance).toBe('4242@a');
  });

  it('defaults the catalog identity to the configured instructions dir', async () => {
    process.env.INDEX_SERVER_DIR = path.join(tmpDir, 'instructions-a');
    const a = (await import('../../dashboard/server/CatalogSampler.js')).resolveCatalogId();
    vi.resetModules();
    process.env.INDEX_SERVER_DIR = path.join(tmpDir, 'instructions-b');
    const b = (await import('../../dashboard/server/CatalogSampler.js')).resolveCatalogId();

    expect(a).not.toBe(b);
    expect(a.startsWith('json:')).toBe(true);
  });

  it('upgrades a pre-#774 database and keeps unattributed rows out of a catalog series', async () => {
    const dbPath = path.join(tmpDir, 'legacy.db');
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`CREATE TABLE catalog_samples (
      ts INTEGER PRIMARY KEY, index_count INTEGER NOT NULL, usage_total INTEGER NOT NULL,
      signal_count INTEGER NOT NULL, sig_applied INTEGER NOT NULL DEFAULT 0,
      sig_helpful INTEGER NOT NULL DEFAULT 0, sig_not_relevant INTEGER NOT NULL DEFAULT 0,
      sig_outdated INTEGER NOT NULL DEFAULT 0, retrieved_only INTEGER NOT NULL DEFAULT 0,
      never_used INTEGER NOT NULL DEFAULT 0)`);
    legacy.exec('INSERT INTO catalog_samples (ts, index_count, usage_total, signal_count) VALUES (1, 1543, 0, 0)');
    legacy.close();

    const store = await openStore(dbPath);
    store.recordSample({
      ts: 2, indexCount: 1727, usageTotal: 0, signalCount: 0,
      sigApplied: 0, sigHelpful: 0, sigNotRelevant: 0, sigOutdated: 0,
      retrievedOnly: 0, neverUsed: 0, catalog: 'json:/catalog-a', instance: '1@a',
    });

    // The legacy row cannot be attributed to any writer, so it is not part of
    // catalog-a's timeline...
    expect(store.getSamples({ catalog: 'json:/catalog-a' }).map((r) => r.indexCount)).toEqual([1727]);
    // ...but it is not deleted either.
    expect(store.getSamples().map((r) => r.catalog ?? null)).toEqual([null, 'json:/catalog-a']);
  });
});

describe('#774 samples reflect the persisted catalog, not stale process state', () => {
  it('sees another process add and remove an entry once, without bouncing', async () => {
    const dir = path.join(tmpDir, 'instructions');
    fs.mkdirSync(dir);
    writeInstruction(dir, 'alpha');
    writeInstruction(dir, 'bravo');
    process.env.INDEX_SERVER_DIR = dir;

    const ctx = await import('../../services/indexContext.js');
    const { CatalogSampler, currentIndexState } = await import('../../dashboard/server/CatalogSampler.js');
    ctx._resetIndexContextStateForTests();
    ctx.ensureLoaded();

    const store = await openStore();
    const wiring = {
      loadUsageSnapshot: () => ({}),
      isSettling: () => false,
      recordSample: (s: CatalogSampleRow) => store.recordSample(s),
      readSamples: (o: { since?: number; limit?: number; catalog?: string }) => store.getSamples(o),
    };
    // Production wiring (fresh) and the pre-fix wiring (raw process state),
    // written to separate catalogs so each series can be read back alone.
    const fresh = new CatalogSampler({ ...wiring, getRawIndexState: currentIndexState, catalogId: 'fresh' });
    const raw = new CatalogSampler({ ...wiring, getRawIndexState: ctx.getRawIndexState, catalogId: 'raw' });
    const tick = (sampler: { sample(): void }) => { sampler.sample(); now += 5_000; };

    tick(fresh);
    // Another process adds an entry: it writes the file and bumps the shared
    // version signal. Nothing in this process's memory changes.
    writeInstruction(dir, 'charlie');
    fs.writeFileSync(path.join(dir, '.index-version'), 'other-process-add', 'utf8');
    // Falsification, sampled before anything here reloads: process-local
    // state still holds the old count. That stale view, written beside a
    // current instance's, is what put 1543 next to 1727 on the live install.
    tick(raw);
    tick(fresh);
    tick(fresh);
    // ...then removes it again.
    fs.rmSync(path.join(dir, 'charlie.json'));
    fs.writeFileSync(path.join(dir, '.index-version'), 'other-process-remove', 'utf8');
    tick(fresh);

    expect(raw.getDurableHistory().map((s) => s.indexCount)).toEqual([2]);
    // One +1 and one -1, each recorded once.
    expect(fresh.getDurableHistory().map((s) => s.indexCount)).toEqual([2, 3, 3, 2]);
  });

  it('returns null instead of throwing when the catalog cannot be loaded', async () => {
    vi.doMock('../../services/indexContext.js', async (orig) => ({
      ...(await orig<object>()),
      ensureLoaded: () => { throw new Error('locked'); },
    }));
    const { currentIndexState } = await import('../../dashboard/server/CatalogSampler.js');
    expect(currentIndexState()).toBeNull();
    vi.doUnmock('../../services/indexContext.js');
  });
});
