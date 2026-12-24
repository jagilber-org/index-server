/**
 * Version signals torn mid-write (found while fixing a catalogSamplerCrossProcess
 * flake seen on #829).
 *
 * The JSON backend's `.index-version` was written in place with
 * fs.writeFileSync: the file is truncated at open
 * and filled by a later write, so a reader in between gets ''. The catalog
 * sampler then read '' before and after its state read, took '' === '' as
 * "unchanged", and recorded a partial catalog that another process was still
 * importing (a diagnostic run: all 4 partial counts were read with an empty
 * token on both sides).
 *
 * Writer rows hold the gap open on purpose: every fs.writeFileSync first
 * truncates its target, lets the reader look, then fills it. Reader rows build
 * the torn file by hand and drive the production sampler.
 *
 * The mailbox's `.messages-version` is still written in place. The mailbox
 * must load without the config chain (#706), and atomicFs reads its retry
 * policy from runtimeConfig. Its readers compare the token to a stamp, so a
 * torn '' costs a reload and never hides a change.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { IndexState } from '../../services/indexContext';

const OLD = 60_000;
const realWriteFileSync = fs.writeFileSync;
let tmpDir: string;
let dir: string;
const ORIG_DIR = process.env.INDEX_SERVER_DIR;

function entryJson(id: string): string {
  return JSON.stringify({
    id, title: `Test ${id}`, body: 'body', priority: 4, priorityTier: 'P4',
    audience: 'all', requirement: 'optional', contentType: 'instruction', status: 'draft',
  });
}

function makeIndexState(count: number): IndexState {
  const list = Array.from({ length: count }, (_, i) => ({ id: `entry-${i}`, retrievedCount: 0, appliedCount: 0 }));
  return {
    loadedAt: '2026-01-01T00:00:00Z', hash: 'h', byId: new Map(list.map((e) => [e.id, e as never])),
    list: list as never[], fileCount: count, versionMTime: 0, versionToken: '',
  };
}

/**
 * Every fs.writeFileSync truncates its target, calls `observe`, then fills it:
 * the window an in-place write leaves between open(O_TRUNC) and write().
 */
function holdWriteGapOpen(observe: () => void): void {
  vi.spyOn(fs, 'writeFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, opts?: fs.WriteFileOptions) => {
    realWriteFileSync(file, '');
    observe();
    realWriteFileSync(file, data, opts);
  }) as typeof fs.writeFileSync);
}

beforeEach(() => {
  vi.resetModules();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'signal-torn-'));
  dir = path.join(tmpDir, 'instructions');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'alpha.json'), entryJson('alpha'));
  fs.writeFileSync(path.join(dir, 'bravo.json'), entryJson('bravo'));
  process.env.INDEX_SERVER_DIR = dir;
});

afterEach(() => {
  vi.restoreAllMocks();
  if (ORIG_DIR === undefined) delete process.env.INDEX_SERVER_DIR;
  else process.env.INDEX_SERVER_DIR = ORIG_DIR;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('a version signal is never visible half-written', () => {
  it('.index-version: a reader inside the write sees the old token, then the new one', async () => {
    const { touchVersionSignal, readVersionToken } = await import('../../services/indexVersionSignal.js');
    const seed = `${Date.now() - OLD}-seed`;
    fs.writeFileSync(path.join(dir, '.index-version'), seed);
    const seen: string[] = [];
    holdWriteGapOpen(() => seen.push(readVersionToken(dir)));

    touchVersionSignal(dir);

    expect(seen, 'a reader caught .index-version truncated before its token was written').toEqual([seed]);
    const after = readVersionToken(dir);
    expect(after).toMatch(/^\d{10,}-[a-z0-9]+$/);
    expect(after).not.toBe(seed);
    expect(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), 'no temp file left behind').toEqual([]);
  });

});

describe('the catalog sampler treats a torn signal as unknown, not unchanged', () => {
  async function productionSampler(recorded: number[]) {
    const ctx = await import('../../services/indexContext.js');
    ctx._resetIndexContextStateForTests();
    ctx._resetBulkMutationGuard();
    const { CatalogSampler, productionSamplerOptions } = await import('../../dashboard/server/CatalogSampler.js');
    return new CatalogSampler({
      ...productionSamplerOptions({ loadUsageSnapshot: () => ({}) }),
      recordSample: (s) => recorded.push(s.indexCount),
    });
  }

  it('an .index-version truncated by a writer still in progress skips the sample', async () => {
    // What an in-place writer (any server from before this fix, sharing the
    // dir) leaves between open(O_TRUNC) and write(): an empty file, just now.
    fs.writeFileSync(path.join(dir, '.index-version'), '');
    const recorded: number[] = [];
    const sampler = await productionSampler(recorded);

    expect(sampler.sample(), "the empty token read '' on both sides of the state read and passed as unchanged").toBe('busy');
    expect(recorded).toEqual([]);
  });

  it('a signal that cannot be read whole skips the sample, before or after the state read', async () => {
    const { CatalogSampler } = await import('../../dashboard/server/CatalogSampler.js');
    const settled = `${Date.now() - OLD}-settled`;
    // null = the signal exists but did not read as a token.
    for (const reads of [[null, null], [settled, null], [null, settled]]) {
      const label = JSON.stringify(reads);
      const recorded: number[] = [];
      const sampler = new CatalogSampler({
        getRawIndexState: () => makeIndexState(7),
        loadUsageSnapshot: () => ({}),
        isSettling: () => false,
        readSignal: (() => reads.shift()) as unknown as () => string,
        recordSample: (s) => recorded.push(s.indexCount),
      });
      expect(sampler.sample(), `reads ${label}`).toBe('busy');
      expect(recorded, `reads ${label}`).toEqual([]);
    }
  });

  it('control: with no .index-version at all, the catalog is sampled', async () => {
    const recorded: number[] = [];
    const sampler = await productionSampler(recorded);
    expect(sampler.sample()).toBe('recorded');
    expect(recorded).toEqual([2]);
  });

  it('control: an empty .index-version left long ago (a crash mid-write) does not block sampling', async () => {
    const file = path.join(dir, '.index-version');
    fs.writeFileSync(file, '');
    const longAgo = new Date(Date.now() - OLD);
    fs.utimesSync(file, longAgo, longAgo);
    const recorded: number[] = [];
    const sampler = await productionSampler(recorded);
    expect(sampler.sample()).toBe('recorded');
    expect(recorded).toEqual([2]);
  });
});
