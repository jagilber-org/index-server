/**
 * #679: auto-tracking used to count every search impression (the top 3 hits)
 * AND every explicit get as `retrieved`, so a normal search -> get counted an
 * entry twice and left no denominator for an applied-rate prior.
 *
 * Now an impression (an entry in the auto-tracked top-k of a search or query)
 * advances only the impressions counter, and an explicit get advances only
 * the retrievals counter (`retrievedCount`). Neither auto-tracked event is
 * positive feedback: appliedCount, usageCount, signals and usage_hotset are
 * untouched by an impression.
 *
 * JSON backend, handler level. The SQLite seam and the schema migration are in
 * unit/issue679ImpressionsSqliteSeam.spec.ts and
 * unit/storage/sqliteUsageStore.impressions.spec.ts.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';

const INSTR_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'index-server-test-679-'));
const SNAP_PATH = path.join(INSTR_DIR, 'usage-snapshot.json');
process.env.INDEX_SERVER_DIR = INSTR_DIR;
process.env.INDEX_SERVER_USAGE_SNAPSHOT_PATH = SNAP_PATH;
process.env.INDEX_SERVER_FEATURES = 'usage';
process.env.INDEX_SERVER_AUTO_USAGE_TRACK = '1';
process.env.INDEX_SERVER_USAGE_FLUSH_MS = '10';

import { reloadRuntimeConfig } from '../config/runtimeConfig.js';
import { getHandler } from '../server/registry.js';
import { writeEntry, __testResetUsageState, getIndexState, invalidate } from '../services/indexContext.js';
import * as usageModule from '../services/indexUsage.js';
import { enableFeature } from '../services/features.js';
import { CatalogSampler } from '../dashboard/server/CatalogSampler.js';

const TOKEN = 'zzimpressiontoken';

function makeEntry(id: string, body = `Sample body ${TOKEN}`) {
  return { id, title: `Title ${id} ${TOKEN}`, body, version: '1.0.0', categories: ['workspace-unit', 'testing'] } as any;
}

/**
 * Read through the module namespace so a build without the accessor reports
 * each row as a wrong count (0), not as one whole-file import failure.
 */
function impressionsOf(id: string): number {
  const fn = (usageModule as unknown as { getImpressionCount?: (id: string) => number }).getImpressionCount;
  return fn ? fn(id) : 0;
}

function countsOf(id: string) {
  const e = getIndexState().byId.get(id);
  return { impressions: impressionsOf(id), retrievals: e?.retrievedCount ?? 0, applied: e?.appliedCount ?? 0, usage: e?.usageCount ?? 0 };
}

async function search(keyword: string): Promise<string[]> {
  const res = (await Promise.resolve(getHandler('index_search')!({ keywords: [keyword], mode: 'keyword', limit: 50 }))) as { results?: Array<{ instructionId: string }> };
  return (res.results || []).map(r => r.instructionId);
}

async function get(id: string) {
  return Promise.resolve(getHandler('index_dispatch')!({ action: 'get', id }));
}

describe('#679 impressions vs retrievals', () => {
  beforeAll(async () => {
    reloadRuntimeConfig();
    enableFeature('usage');
    await import('../services/handlers.search.js');
    await import('../services/handlers.instructions.js');
    await import('../services/instructions.dispatcher.js');
    await import('../services/handlers.usage.js');
  });

  beforeEach(() => {
    __testResetUsageState();
    invalidate();
    enableFeature('usage');
  });

  afterAll(() => {
    __testResetUsageState();
    try { fs.rmSync(INSTR_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
    for (const k of ['INDEX_SERVER_AUTO_USAGE_TRACK', 'INDEX_SERVER_USAGE_FLUSH_MS']) delete process.env[k];
  });

  it('one search: impressions +1 on each of the top 3 (total +3), retrievals +0', async () => {
    const ids = ['imp_s1', 'imp_s2', 'imp_s3', 'imp_s4', 'imp_s5'];
    for (const id of ids) writeEntry(makeEntry(id));
    invalidate();

    const ranked = await search(TOKEN);
    expect(ranked.length).toBeGreaterThanOrEqual(5);

    const total = ids.reduce((n, id) => n + countsOf(id).impressions, 0);
    expect(total, 'one search adds exactly 3 impressions').toBe(3);
    for (const id of ranked.slice(0, 3)) expect(countsOf(id), `top-3 hit ${id}`).toMatchObject({ impressions: 1, retrievals: 0, applied: 0, usage: 0 });
    for (const id of ranked.slice(3)) expect(countsOf(id).impressions, `rank > 3 hit ${id}`).toBe(0);
  });

  it('one get: retrievals +1, impressions +0', async () => {
    writeEntry(makeEntry('imp_g1'));
    invalidate();

    await get('imp_g1');
    expect(countsOf('imp_g1')).toMatchObject({ impressions: 0, retrievals: 1, applied: 0, usage: 1 });
  });

  it('search -> get on the same id: impressions 1, retrievals 1 (no double count)', async () => {
    writeEntry(makeEntry('imp_sg1', `only ${TOKEN}sg`));
    invalidate();

    expect(await search(`${TOKEN}sg`)).toEqual(['imp_sg1']);
    await get('imp_sg1');
    expect(countsOf('imp_sg1')).toMatchObject({ impressions: 1, retrievals: 1, applied: 0, usage: 1 });
  });

  it('T4: dispatch export of explicit ids is a retrieval, not an impression', async () => {
    for (const id of ['imp_e1', 'imp_e2']) writeEntry(makeEntry(id));
    invalidate();

    await Promise.resolve(getHandler('index_dispatch')!({ action: 'export', ids: ['imp_e1'] }));
    expect(countsOf('imp_e1')).toMatchObject({ impressions: 0, retrievals: 1 });
    expect(countsOf('imp_e2')).toMatchObject({ impressions: 0, retrievals: 0 });
  });

  it('dispatch query top-3 are impressions, not retrievals', async () => {
    const ids = ['imp_q1', 'imp_q2', 'imp_q3', 'imp_q4'];
    for (const id of ids) writeEntry({ ...makeEntry(id), categories: ['workspace-unit', 'impquery'] });
    invalidate();

    await Promise.resolve(getHandler('index_dispatch')!({ action: 'query', categoriesAny: ['impquery'], limit: 100 }));
    expect(ids.reduce((n, id) => n + countsOf(id).impressions, 0)).toBe(3);
    for (const id of ids) expect(countsOf(id).retrievals, id).toBe(0);
  });

  it('auto-tracked events are never positive feedback: no applied, no signal, an impression-only entry is not in usage_hotset', async () => {
    writeEntry(makeEntry('imp_pf1', `only ${TOKEN}pf`));
    invalidate();

    for (let i = 0; i < 4; i++) await search(`${TOKEN}pf`);
    expect(countsOf('imp_pf1')).toMatchObject({ impressions: 4, retrievals: 0, applied: 0, usage: 0 });
    const hot = (await Promise.resolve(getHandler('usage_hotset')!({ limit: 100 }))) as { items: Array<{ id: string }> };
    expect(hot.items.map(i => i.id)).not.toContain('imp_pf1');

    await get('imp_pf1');
    const e = getIndexState().byId.get('imp_pf1');
    expect(e?.appliedCount ?? 0).toBe(0);
    expect(e?.signalHistory ?? []).toEqual([]);
  });

  it('T5: an impression-only entry is counted neverUsed by the dashboard CatalogSampler', async () => {
    writeEntry(makeEntry('imp_cs1', `only ${TOKEN}cs`));
    invalidate();

    const sampler = new CatalogSampler({ getRawIndexState: () => getIndexState(), loadUsageSnapshot: () => ({}), recordSample: () => { /* no durable metrics writes */ }, isSettling: () => false } as never);
    expect(sampler.sample()).toBe('recorded');
    for (let i = 0; i < 3; i++) await search(`${TOKEN}cs`);
    expect(countsOf('imp_cs1')).toMatchObject({ impressions: 3, usage: 0 });
    expect(sampler.sample()).toBe('recorded');
    // Other rows' entries share this catalog, so compare the two samples: three
    // impressions must not move imp_cs1 out of "never used".
    const [before, after] = sampler.getHistory().slice(-2);
    expect({ neverUsed: after.neverUsed, retrievedOnly: after.retrievedOnly, usageTotal: after.usageTotal })
      .toEqual({ neverUsed: before.neverUsed, retrievedOnly: before.retrievedOnly, usageTotal: before.usageTotal });
  });

  it('usage_hotset reports impressionCount, omitted while unknown; usage_track output is unchanged', async () => {
    writeEntry(makeEntry('imp_out1', `only ${TOKEN}out`));
    writeEntry(makeEntry('imp_out2'));
    invalidate();

    await search(`${TOKEN}out`);
    await search(`${TOKEN}out`);
    const tracked = (await Promise.resolve(getHandler('usage_track')!({ id: 'imp_out1', action: 'applied' }))) as Record<string, unknown>;
    expect(tracked).toMatchObject({ retrievedCount: 0, appliedCount: 1, usageCount: 1 });
    expect(tracked, 'ruling R2-5: only usage_hotset exposes impressionCount').not.toHaveProperty('impressionCount');
    await Promise.resolve(getHandler('usage_track')!({ id: 'imp_out2', action: 'applied' }));

    const hot = (await Promise.resolve(getHandler('usage_hotset')!({ limit: 100 }))) as { items: Array<Record<string, unknown>> };
    expect(hot.items.find(i => i.id === 'imp_out1')).toMatchObject({ impressionCount: 2, retrievedCount: 0, appliedCount: 1 });
    expect(hot.items.find(i => i.id === 'imp_out2'), 'no impression known: omitted, not 0').not.toHaveProperty('impressionCount');
  });

  it('T8: with the rate limiter on, a burst of searches does not rate-limit an explicit applied that follows', async () => {
    writeEntry(makeEntry('imp_rl1', `only ${TOKEN}rl`));
    invalidate();
    const prevRl = process.env.INDEX_SERVER_RATE_LIMIT;
    process.env.INDEX_SERVER_RATE_LIMIT = '600';
    reloadRuntimeConfig();
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 10, 21, 12, 0, 0, 100)); // one 1-second window
    try {
      await get('imp_rl1');
      await get('imp_rl1'); // retrieved 2: past the limiter's early bypass for new entries
      for (let i = 0; i < 12; i++) await search(`${TOKEN}rl`);
      const applied = (await Promise.resolve(getHandler('usage_track')!({ id: 'imp_rl1', action: 'applied' }))) as Record<string, unknown>;
      expect(applied.rateLimited, `impressions used the per-id budget: ${JSON.stringify(applied)}`).toBeUndefined();
      expect(applied).toMatchObject({ appliedCount: 1, retrievedCount: 2 });
      expect(countsOf('imp_rl1').impressions).toBe(12);
    } finally {
      now.mockRestore();
      if (prevRl === undefined) delete process.env.INDEX_SERVER_RATE_LIMIT; else process.env.INDEX_SERVER_RATE_LIMIT = prevRl;
      reloadRuntimeConfig();
    }
  });

  it('impressions persist to the JSON usage snapshot without moving the retrieved counter', async () => {
    writeEntry(makeEntry('imp_p1', `only ${TOKEN}persist`));
    invalidate();

    for (let i = 0; i < 3; i++) await search(`${TOKEN}persist`);
    await vi.waitFor(() => {
      const raw = fs.existsSync(SNAP_PATH) ? JSON.parse(fs.readFileSync(SNAP_PATH, 'utf8')) : {};
      expect(raw.imp_p1?.impressionCount).toBe(3);
    }, { timeout: 2000, interval: 20 });
    const raw = JSON.parse(fs.readFileSync(SNAP_PATH, 'utf8'));
    expect(raw.imp_p1?.retrievedCount ?? 0).toBe(0);
  });
});
