/**
 * index_groom vs usage signals (#680).
 *
 * Before #680, groom read the last-write-wins `lastSignal` from the usage
 * snapshot on every run and rewrote `priority` from it, with the signs
 * inverted (lower priority = MORE important, so a helpful signal added 5 and
 * demoted the entry, while a not-relevant signal subtracted 10 and promoted it). Because `lastSignal` is never consumed,
 * every groom applied the same signal again: two grooms, two demotions. A
 * single `outdated` from any one caller set `requirement=deprecated`.
 *
 * Current contract:
 *   - groom never derives `priority` from usage signals. Priority is authored;
 *     a bounded, query-time prior is #662's job.
 *   - `outdated` never auto-deprecates. The usage store records signal events
 *     as `{ signal, ts, comment? }` with no agent or session identity (and the
 *     SQLite usage table keeps only `last_signal`), so it cannot show that two
 *     `outdated` signals came from independent callers -- one agent calling
 *     usage_track twice is indistinguishable from two agents. Groom reports
 *     the entry in `recommendations` instead and leaves it untouched.
 *   - groom is idempotent: a second run over the same state writes nothing.
 *
 * Uses the real handlers through index_dispatch (TS-10); no handler mocks.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import { getHandler } from '../../server/registry.js';
import { reloadRuntimeConfig } from '../../config/runtimeConfig.js';
import { forceBootstrapConfirmForTests } from '../../services/bootstrapGating.js';
import { USAGE_SIGNALS } from '../../services/protocolEnums.js';

const TMP_DIR = path.join(process.cwd(), 'tmp', 'groom-signal-feedback');
const SNAP_PATH = path.join(process.cwd(), 'tmp', 'groom-signal-feedback-snap.json');

type GroomResult = Record<string, unknown> & {
  signalApplied?: number;
  filesRewritten?: number;
  hash?: string;
  previousHash?: string;
  recommendations?: Array<{ id: string; reason: string; count: number; lastSignal?: string }>;
};

function writeInstruction(id: string, extra: Record<string, unknown> = {}): void {
  const entry = {
    id,
    title: `Test: ${id}`,
    body: `Body for ${id}`,
    priority: 50,
    audience: 'all',
    requirement: 'optional',
    categories: ['uncategorized'],
    schemaVersion: '4',
    version: '1.0.0',
    contentType: 'instruction',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...extra,
  };
  fs.writeFileSync(path.join(TMP_DIR, `${id}.json`), JSON.stringify(entry, null, 2));
}

function readInstruction(id: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(TMP_DIR, `${id}.json`), 'utf8'));
}

/** Every instruction file in the catalog dir, verbatim, keyed by file name. */
function catalogState(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of fs.readdirSync(TMP_DIR).filter(n => n.endsWith('.json') && !n.startsWith('_')).sort()) {
    out[f] = fs.readFileSync(path.join(TMP_DIR, f), 'utf8');
  }
  return out;
}

async function load(): Promise<void> {
  const { invalidate, ensureLoaded } = await import('../../services/indexContext.js');
  invalidate();
  ensureLoaded();
}

async function groom(mode?: Record<string, unknown>): Promise<GroomResult> {
  const dispatch = getHandler('index_dispatch')!;
  return await dispatch(mode ? { action: 'groom', mode } : { action: 'groom' }) as GroomResult;
}

describe('index_groom - usage signals do not mutate priority or requirement (#680)', () => {
  beforeAll(async () => {
    process.env.INDEX_SERVER_MUTATION = '1';
    process.env.INDEX_SERVER_DIR = TMP_DIR;
    process.env.INDEX_SERVER_USAGE_SNAPSHOT_PATH = SNAP_PATH;
    reloadRuntimeConfig();

    fs.rmSync(TMP_DIR, { recursive: true, force: true });
    fs.mkdirSync(TMP_DIR, { recursive: true });

    await import('../../services/handlers.instructions.js');
    await import('../../services/handlers.usage.js');
    await import('../../services/instructions.dispatcher.js');
    forceBootstrapConfirmForTests('groom-signal-feedback-test');
  });

  beforeEach(async () => {
    process.env.INDEX_SERVER_MUTATION = '1';
    reloadRuntimeConfig();
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
    fs.mkdirSync(TMP_DIR, { recursive: true });
    if (fs.existsSync(SNAP_PATH)) fs.unlinkSync(SNAP_PATH);

    const { __testResetUsageState, invalidate } = await import('../../services/indexContext.js');
    __testResetUsageState();
    invalidate();
  });

  afterAll(() => {
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
    if (fs.existsSync(SNAP_PATH)) fs.unlinkSync(SNAP_PATH);
    delete process.env.INDEX_SERVER_USAGE_SNAPSHOT_PATH;
    delete process.env.INDEX_SERVER_DIR;
  });

  // The issue's acceptance test. On main this went 80 -> 85 -> 90.
  it('helpful: priority is unchanged after two grooms', async () => {
    writeInstruction('sig-helpful', { priority: 80 });
    await load();
    fs.writeFileSync(SNAP_PATH, JSON.stringify({ 'sig-helpful': { lastSignal: 'helpful' } }, null, 2));

    const first = await groom();
    const afterFirst = readInstruction('sig-helpful').priority;
    const second = await groom();
    const afterSecond = readInstruction('sig-helpful').priority;

    expect({ afterFirst, afterSecond }).toEqual({ afterFirst: 80, afterSecond: 80 });
    expect(first.signalApplied).toBe(0);
    expect(second.signalApplied).toBe(0);
  });

  it('applied: priority is unchanged after two grooms', async () => {
    writeInstruction('sig-applied', { priority: 80 });
    await load();
    fs.writeFileSync(SNAP_PATH, JSON.stringify({ 'sig-applied': { lastSignal: 'applied' } }, null, 2));

    await groom();
    await groom();
    expect(readInstruction('sig-applied').priority).toBe(80);
  });

  // On main this went 50 -> 40 -> 30: "not relevant" PROMOTED the entry.
  it('not-relevant: priority is unchanged after two grooms', async () => {
    writeInstruction('sig-not-relevant', { priority: 50 });
    await load();
    fs.writeFileSync(SNAP_PATH, JSON.stringify({ 'sig-not-relevant': { lastSignal: 'not-relevant' } }, null, 2));

    await groom();
    await groom();
    expect(readInstruction('sig-not-relevant').priority).toBe(50);
  });

  it('single outdated: not deprecated, reported as a recommendation', async () => {
    writeInstruction('sig-outdated', { priority: 50, requirement: 'optional' });
    await load();
    fs.writeFileSync(SNAP_PATH, JSON.stringify({ 'sig-outdated': { lastSignal: 'outdated' } }, null, 2));

    const result = await groom();

    const disk = readInstruction('sig-outdated');
    expect(disk.requirement).toBe('optional');
    expect(disk.priority).toBe(50);
    expect(result.signalApplied).toBe(0);
    expect(result.recommendations).toEqual([
      { id: 'sig-outdated', reason: 'outdated-signal', count: 1, lastSignal: 'outdated' },
    ]);
  });

  // Several outdated EVENTS are still not several independent callers: the
  // store records no agent/session identity. Groom counts the distinct events
  // it can see and still refuses to deprecate.
  it('multiple outdated events: still not deprecated; count is distinct recorded events', async () => {
    writeInstruction('sig-outdated-many', { priority: 50, requirement: 'recommended' });
    await load();
    fs.writeFileSync(SNAP_PATH, JSON.stringify({
      'sig-outdated-many': {
        lastSignal: 'outdated',
        lastSignaledAt: '2026-10-09T12:00:03.000Z',
        signalHistory: [
          { signal: 'outdated', ts: '2026-10-09T12:00:03.000Z' },
          { signal: 'helpful', ts: '2026-10-09T12:00:02.000Z' },
          { signal: 'outdated', ts: '2026-10-09T12:00:01.000Z' },
          // exact duplicate event: counted once, not twice
          { signal: 'outdated', ts: '2026-10-09T12:00:01.000Z' },
        ],
      },
    }, null, 2));

    const result = await groom();

    expect(readInstruction('sig-outdated-many').requirement).toBe('recommended');
    expect(result.recommendations).toEqual([
      { id: 'sig-outdated-many', reason: 'outdated-signal', count: 2, lastSignal: 'outdated' },
    ]);
  });

  it('already-deprecated entries are not recommended again', async () => {
    writeInstruction('sig-already-deprecated', { requirement: 'deprecated' });
    await load();
    fs.writeFileSync(SNAP_PATH, JSON.stringify({ 'sig-already-deprecated': { lastSignal: 'outdated' } }, null, 2));

    const result = await groom();
    expect(result.recommendations).toEqual([]);
  });

  // One entry per canonical signal (derived from USAGE_SIGNALS, so a signal
  // added later is covered without editing this test) plus one with none.
  it('idempotent: a second groom over the same signals writes nothing and leaves identical files', async () => {
    const authored = new Map(USAGE_SIGNALS.map((sig, i) => [`idem-${sig}`, { priority: 20 + i * 15, requirement: 'mandatory' }]));
    for (const [id, fields] of authored) writeInstruction(id, fields);
    writeInstruction('idem-none', { priority: 55 });
    await load();
    fs.writeFileSync(SNAP_PATH, JSON.stringify(
      Object.fromEntries(USAGE_SIGNALS.map(sig => [`idem-${sig}`, { lastSignal: sig }])), null, 2));

    const first = await groom();
    const afterFirst = catalogState();
    const second = await groom();
    const afterSecond = catalogState();

    expect(afterSecond).toEqual(afterFirst);
    expect(second.filesRewritten).toBe(0);
    expect(second.hash).toBe(second.previousHash);
    expect(second.hash).toBe(first.hash);
    expect(second.recommendations).toEqual(first.recommendations);

    for (const [id, fields] of authored) {
      const disk = readInstruction(id);
      expect({ id, priority: disk.priority, requirement: disk.requirement }).toEqual({ id, ...fields });
    }
  });

  it('no signal: no change, no recommendations', async () => {
    writeInstruction('sig-none', { priority: 55 });
    await load();

    const result = await groom();

    expect(result.signalApplied).toBe(0);
    expect(result.recommendations).toEqual([]);
    expect(readInstruction('sig-none').priority).toBe(55);
  });

  it('dryRun reports the same recommendations and writes nothing', async () => {
    writeInstruction('sig-dryrun', { priority: 50, requirement: 'optional' });
    await load();
    fs.writeFileSync(SNAP_PATH, JSON.stringify({ 'sig-dryrun': { lastSignal: 'outdated' } }, null, 2));
    const before = catalogState();

    const result = await groom({ dryRun: true });

    expect(result.dryRun).toBe(true);
    expect(result.signalApplied).toBe(0);
    expect(result.recommendations).toEqual([
      { id: 'sig-dryrun', reason: 'outdated-signal', count: 1, lastSignal: 'outdated' },
    ]);
    expect(catalogState()).toEqual(before);
  });

  it('INDEX_SERVER_MUTATION=0 still refuses groom and writes nothing', async () => {
    writeInstruction('sig-readonly', { priority: 50 });
    await load();
    fs.writeFileSync(SNAP_PATH, JSON.stringify({ 'sig-readonly': { lastSignal: 'outdated' } }, null, 2));
    const before = catalogState();

    process.env.INDEX_SERVER_MUTATION = '0';
    reloadRuntimeConfig();
    try {
      const handler = getHandler('index_groom')!;
      let thrown: unknown;
      try { await handler({}); } catch (err) { thrown = err; }
      expect(thrown).toMatchObject({ data: { method: 'index_groom', reason: 'mutation_disabled' } });
    } finally {
      process.env.INDEX_SERVER_MUTATION = '1';
      reloadRuntimeConfig();
    }
    expect(catalogState()).toEqual(before);
  });
});
