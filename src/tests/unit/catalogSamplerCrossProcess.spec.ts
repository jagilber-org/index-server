/**
 * #778 round-1 Quality HIGH: another process's bulk import persisted partial
 * catalog counts into this catalog's series.
 *
 * The settling guard (`isIndexSettling()`, a module-level depth counter) sees
 * only this process's bulk mutations. While process A runs `index_import`, the
 * shared version signal moves once per entry; process B's guard stays open,
 * B's `ensureLoaded()` sees the signal move, reloads a partial catalog, and B
 * records that count under the same catalog id. Measured by the 3P review with
 * two real processes: 58 and 57 partial counts persisted per 600-entry import.
 *
 * Fix under test: the production sampler also reads the shared signal. It skips
 * while the signal moved within a quiet period, and discards a sample when the
 * signal moved during the state read.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { IndexState } from '../../services/indexContext';

type Recorded = { indexCount: number };

function entryJson(id: string): string {
  return JSON.stringify({
    id,
    title: `Test ${id}`,
    body: 'body',
    priority: 4,
    priorityTier: 'P4',
    audience: 'all',
    requirement: 'optional',
    contentType: 'instruction',
    status: 'draft',
  });
}

function makeIndexState(count: number): IndexState {
  const list = Array.from({ length: count }, (_, i) => ({ id: `entry-${i}`, retrievedCount: 0, appliedCount: 0 }));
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

const OLD = 60_000;
let tmpDir: string;
let dir: string;
const ORIG_DIR = process.env.INDEX_SERVER_DIR;

beforeEach(() => {
  vi.resetModules();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-xproc-'));
  dir = path.join(tmpDir, 'instructions');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'alpha.json'), entryJson('alpha'));
  fs.writeFileSync(path.join(dir, 'bravo.json'), entryJson('bravo'));
  // The catalog's last change was a minute ago: a settled catalog.
  fs.writeFileSync(path.join(dir, '.index-version'), `${Date.now() - OLD}-seed`);
  process.env.INDEX_SERVER_DIR = dir;
});

afterEach(() => {
  vi.restoreAllMocks();
  if (ORIG_DIR === undefined) delete process.env.INDEX_SERVER_DIR;
  else process.env.INDEX_SERVER_DIR = ORIG_DIR;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function loadModules() {
  const ctx = await import('../../services/indexContext.js');
  ctx._resetIndexContextStateForTests();
  ctx._resetBulkMutationGuard();
  const sampler = await import('../../dashboard/server/CatalogSampler.js');
  return { ctx, ...sampler };
}

describe('#778 another process\'s bulk import never reaches this catalog\'s series', () => {
  it('a per-entry import sampled on every entry records only settled counts', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const { CatalogSampler, productionSamplerOptions, currentIndexState } = await loadModules();
    const recorded: Recorded[] = [];
    const sampler = new CatalogSampler({
      ...productionSamplerOptions({ loadUsageSnapshot: () => ({}) }),
      recordSample: (s) => recorded.push(s),
    });

    sampler.sample();
    // "Process A": files and the shared signal written straight to disk, never
    // through this process's indexContext, so its bulk guard stays open.
    const partials: number[] = [];
    for (let i = 0; i < 30; i++) {
      now += 13;
      fs.writeFileSync(path.join(dir, `imp-${i}.json`), entryJson(`imp-${i}`));
      fs.writeFileSync(path.join(dir, '.index-version'), `${now}-import${i}`);
      sampler.sample();
      // Falsification, after the sample: the persisted catalog really was
      // partial at this tick, so a sampler that reloaded here would record it.
      partials.push(currentIndexState()?.list.length ?? -1);
    }
    expect(partials.filter((n) => n > 2 && n < 32).length).toBeGreaterThan(20);

    now += 20_000;
    sampler.sample();
    expect(recorded.map((r) => r.indexCount)).toEqual([2, 32]);
  });

  it('two real processes: a child importing entry by entry leaves no partial count', async () => {
    const { CatalogSampler, productionSamplerOptions, currentIndexState } = await loadModules();
    const N = 150;
    const recorded: Recorded[] = [];
    const sampler = new CatalogSampler({
      // A short quiet period keeps the row fast; the child moves the signal
      // every ~2 ms, far inside it, as the real import (~13 ms) is inside 15 s.
      ...productionSamplerOptions({ loadUsageSnapshot: () => ({}) }),
      signalQuietMs: 400,
      recordSample: (s) => recorded.push(s),
    });
    sampler.sample();

    const child = spawn(process.execPath, ['-e', `
      const fs = require('fs'), path = require('path');
      const [dir, n] = [process.argv[1], Number(process.argv[2])];
      const pause = new Int32Array(new SharedArrayBuffer(4));
      for (let i = 0; i < n; i++) {
        const id = 'child-' + i;
        fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify({
          id, title: 'Test ' + id, body: 'body', priority: 4, priorityTier: 'P4',
          audience: 'all', requirement: 'optional', contentType: 'instruction', status: 'draft',
        }));
        fs.writeFileSync(path.join(dir, '.index-version'), Date.now() + '-child' + i);
        Atomics.wait(pause, 0, 0, 2);
      }`, dir, String(N)], { stdio: 'inherit' });
    let exited = false;
    const done = new Promise<number | null>((resolve) => child.on('exit', (code) => { exited = true; resolve(code); }));

    const observed: number[] = [];
    while (!exited) {
      sampler.sample();
      observed.push(currentIndexState()?.list.length ?? -1);
      await new Promise((r) => setTimeout(r, 3));
    }
    expect(await done).toBe(0);
    // The race was live: this process did see the catalog mid-import.
    expect(observed.some((n) => n > 2 && n < N + 2)).toBe(true);

    await new Promise((r) => setTimeout(r, 500));
    sampler.sample();
    const counts = recorded.map((r) => r.indexCount);
    expect(counts.filter((n) => n !== 2 && n !== N + 2)).toEqual([]);
    expect(counts.at(-1)).toBe(N + 2);
  }, 20_000);

  it('a signal that moves during the state read discards the sample', async () => {
    const { CatalogSampler } = await loadModules();
    const tokens = [`${Date.now() - OLD}-before`, `${Date.now()}-moved`];
    const recorded: Recorded[] = [];
    const sampler = new CatalogSampler({
      getRawIndexState: () => makeIndexState(7),
      loadUsageSnapshot: () => ({}),
      isSettling: () => false,
      readSignal: () => tokens.shift() ?? 'exhausted',
      recordSample: (s) => recorded.push(s),
    });
    sampler.sample();
    expect(recorded).toEqual([]);
    expect(sampler.getHistory()).toEqual([]);
  });

  it('a signal unchanged across the read records the sample', async () => {
    const { CatalogSampler } = await loadModules();
    const token = `${Date.now() - OLD}-still`;
    const recorded: Recorded[] = [];
    const sampler = new CatalogSampler({
      getRawIndexState: () => makeIndexState(7),
      loadUsageSnapshot: () => ({}),
      isSettling: () => false,
      readSignal: () => token,
      recordSample: (s) => recorded.push(s),
    });
    sampler.sample();
    expect(recorded.map((r) => r.indexCount)).toEqual([7]);
  });

  it('a recently moved signal skips before the state is read', async () => {
    const { CatalogSampler } = await loadModules();
    const getter = vi.fn(() => makeIndexState(7));
    const recorded: Recorded[] = [];
    const sampler = new CatalogSampler({
      getRawIndexState: getter,
      loadUsageSnapshot: () => ({}),
      isSettling: () => false,
      readSignal: () => `${Date.now() - 1_000}-fresh`,
      recordSample: (s) => recorded.push(s),
    });
    sampler.sample();
    // The production getter is ensureLoaded(): calling it would reload the
    // partial catalog even though the sample is then dropped.
    expect(getter).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
  });

  it('a token that carries no time is not treated as recent', async () => {
    const { CatalogSampler, signalAgeMs } = await loadModules();
    expect(signalAgeMs('other-process-add', Date.now())).toBeNull();
    expect(signalAgeMs('', Date.now())).toBeNull();
    expect(signalAgeMs('1790000000000-ab12cd', 1_790_000_005_000)).toBe(5_000);
    const recorded: Recorded[] = [];
    const sampler = new CatalogSampler({
      getRawIndexState: () => makeIndexState(4),
      loadUsageSnapshot: () => ({}),
      isSettling: () => false,
      readSignal: () => 'other-process-add',
      recordSample: (s) => recorded.push(s),
    });
    sampler.sample();
    expect(recorded.map((r) => r.indexCount)).toEqual([4]);
  });
});

describe('#778 a write that lands during a reload is not masked', () => {
  // ensureLoaded() stamped the reloaded state with the token read AFTER the
  // load. Another process's write landing mid-load is then in the token but not
  // in the state, and every later call short-circuits on the partial catalog:
  // measured in the two-process row above as 151 of 152 recorded after the
  // import had finished and the signal was quiet.
  for (const variant of ['ensureLoaded', 'ensureLoadedAsync'] as const) {
    it(`${variant} reloads after a write that landed during its load`, async () => {
      const { ctx } = await loadModules();
      const { IndexLoader } = await import('../../services/indexLoader.js');
      const realLoad = IndexLoader.prototype.load;
      const realLoadAsync = IndexLoader.prototype.loadAsync;
      let landed = false;
      const landMidLoad = () => {
        if (landed) return;
        landed = true;
        // After the loader listed the dir, before the post-load token read.
        fs.writeFileSync(path.join(dir, 'late.json'), entryJson('late'));
        fs.writeFileSync(path.join(dir, '.index-version'), `${Date.now()}-late`);
      };
      vi.spyOn(IndexLoader.prototype, 'load').mockImplementation(function (this: InstanceType<typeof IndexLoader>) {
        const result = realLoad.call(this);
        landMidLoad();
        return result;
      });
      vi.spyOn(IndexLoader.prototype, 'loadAsync').mockImplementation(async function (this: InstanceType<typeof IndexLoader>) {
        const result = await realLoadAsync.call(this);
        landMidLoad();
        return result;
      });

      const first = variant === 'ensureLoaded' ? ctx.ensureLoaded() : await ctx.ensureLoadedAsync();
      expect(first.list.length).toBe(2);
      const second = variant === 'ensureLoaded' ? ctx.ensureLoaded() : await ctx.ensureLoadedAsync();
      expect(second.list.map((e) => e.id).sort()).toEqual(['alpha', 'bravo', 'late']);
    });
  }
});

describe('#778 the dashboard samples through the production wiring', () => {
  it('DashboardServer samples the persisted catalog and honours the shared signal', async () => {
    // Moved a second ago: the dashboard's first tick must skip.
    fs.writeFileSync(path.join(dir, '.index-version'), `${Date.now() - 1_000}-recent`);
    const { getCatalogSampler } = await loadModules();
    const { DashboardServer } = await import('../../dashboard/server/DashboardServer.js');
    const server = new DashboardServer({ host: '127.0.0.1', port: 0 });
    await server.start();
    try {
      const sampler = getCatalogSampler();
      expect(sampler).not.toBeNull();
      expect(sampler!.getHistory()).toEqual([]);

      fs.writeFileSync(path.join(dir, '.index-version'), `${Date.now() - OLD}-settled`);
      sampler!.sample();
      // 2 is the count on disk: sampled through ensureLoaded(), not a stub or
      // this process's never-loaded raw state.
      expect(sampler!.getHistory().map((s) => s.indexCount)).toEqual([2]);
    } finally {
      await server.stop();
    }
  });
});
