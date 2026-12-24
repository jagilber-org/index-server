/**
 * Epic #668 S8 (design_668_revision_history.md §3, §5.1, §8.3, §10, §14 S8):
 * the retention engine and explicit prune, on BOTH backends.
 *
 * Written red-first (TS-8). Every row seeds its store through the merged S3/S4
 * APIs and checks the seed BEFORE it loads the engine, so until
 * services/storage/revisionRetention.ts exists each row fails on the module
 * load, never on setup. The engine is loaded through a path held in a
 * variable: `tsc` (which covers src/tests) stays green while the module is
 * missing. {@link RetentionModule} is the contract the rows pin.
 *
 * Policy under test (the S2 defaults, read from runtime config):
 *  - a historical revision is pruned only when it is BOTH older than
 *    RETENTION_DAYS (365, strict: exactly 365 d is kept) AND outside the newest
 *    MAX_PER_ENTRY (50) KEPT revisions of the id. The current record is not a
 *    revision and never counts toward the 50;
 *  - pruning is prefix-only: the longest run of oldest eligible revisions;
 *  - HARD_CAP_PER_ENTRY (1000): an id with more kept revisions is pruned
 *    oldest-first down to the cap even inside the window, with one
 *    log('WARN') (never logWarn) and one audit row per id per pass;
 *  - tombstoned ids (no current, no archived record) are pruned by age only;
 *  - events are pruned by age only, except the newest `pruned` anchor; a
 *    tombstone's events follow its last revision out;
 *  - the scheduler runs every CLEANUP_INTERVAL_MS with capture off too, and
 *    never under INDEX_SERVER_MUTATION=0.
 *
 * Time is injected (`now`); no row reads the wall clock for an age.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { DatabaseSync } from 'node:sqlite';
import { SqliteStore } from '../../../services/storage/sqliteStore';
import { JsonFileStore } from '../../../services/storage/jsonFileStore';
import { JsonRevisionStore } from '../../../services/storage/jsonRevisionStore';
import { buildRevisionRecord } from '../../../services/storage/revisionRecord';
import { revisionFile } from '../../../services/storage/revisionPaths';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig';
import { getCounters } from '../../../services/processCounters';
import type { IInstructionStore } from '../../../services/storage/types';
import type { IRevisionStore, RevisionEvent, RevisionRecord, RevisionSummary } from '../../../services/storage/revisionTypes';
import type { InstructionEntry } from '../../../models/instruction';

const spies = vi.hoisted(() => ({ log: vi.fn(), logWarn: vi.fn(), logAudit: vi.fn() }));
vi.mock('../../../services/logger', async orig => ({ ...(await orig<Record<string, unknown>>()), log: spies.log, logWarn: spies.logWarn }));
vi.mock('../../../services/auditLog', async orig => ({ ...(await orig<Record<string, unknown>>()), logAudit: spies.logAudit }));

// ---------------------------------------------------------------- contract --

/** An id's pruned prefix, `[first, last]` inclusive (design §9 `revisions: [a..b]`). */
interface PrunedRange { id: string; revisions: [number, number] }

interface PruneReport {
  dryRun: boolean;
  /** Dry run only: exactly what a real run with the same inputs would prune. */
  wouldPrune?: PrunedRange[];
  /** Real run only: what was deleted, sorted by id. */
  pruned?: PrunedRange[];
  /** Ids the hard cap pruned (or would prune) this pass, sorted. */
  hardCapped: string[];
}

interface RetentionOptions {
  /** Required, no default (design §9). */
  dryRun: boolean;
  /** Restrict the pass to one id; other ids are not read or touched. */
  id?: string;
  /** Injectable clock, ms since epoch. */
  now?: () => number;
  /** The pin seam (§10.4); defaults to {@link RetentionModule.unpinned}. */
  unpinned?: (id: string, revision: number) => boolean;
}

interface RetentionModule {
  pruneRevisions(store: IInstructionStore, opts: RetentionOptions): PruneReport | Promise<PruneReport>;
  /** MVP seam: no pins, so every revision is unpinned. */
  unpinned(id: string, revision: number): boolean;
  /** Null (and no timer) under INDEX_SERVER_MUTATION=0. */
  startRevisionRetention(store: IInstructionStore, opts?: { now?: () => number }): { stop(): void } | null;
}

const ENGINE = '../../../services/storage/revisionRetention.js';
const engine = async (): Promise<RetentionModule> => (await import(/* @vite-ignore */ ENGINE)) as RetentionModule;

// ---------------------------------------------------------------- fixtures --

const DAY = 86_400_000;
const NOW = Date.parse('2026-11-19T00:00:00.000Z');
const clock = (): number => NOW;
const OLD = 400 * DAY; // past the 365 d window
const YOUNG = 1 * DAY;

interface Fixture {
  /** Concrete stores: listHighWater() is not on IInstructionStore. */
  store: SqliteStore | JsonFileStore;
  history: IRevisionStore;
  /** Store revisions verbatim (ascending), bypassing capture; returns the records. */
  seed(id: string, revs: Array<{ rev: number; ageMs: number }>): RevisionRecord[];
}

const dirs: string[] = [];
const closers: Array<() => void> = [];
const ENV_KEYS = ['INDEX_SERVER_MUTATION', 'INDEX_SERVER_REVISION_HISTORY_ENABLED', 'INDEX_SERVER_REVISION_CLEANUP_INTERVAL_MS', 'INDEX_SERVER_REVISION_HARD_CAP_PER_ENTRY'];
const savedEnv = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));

beforeEach(() => { vi.clearAllMocks(); });
afterEach(() => {
  vi.useRealTimers();
  for (const c of closers.splice(0)) { try { c(); } catch { /* closed */ } }
  for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ } }
  for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
  reloadRuntimeConfig();
});

function setEnv(vars: Record<string, string>): void {
  for (const [k, v] of Object.entries(vars)) process.env[k] = v;
  reloadRuntimeConfig();
}

function entry(id: string, rev: number, body: string): InstructionEntry {
  const at = '2026-01-01T00:00:00.000Z';
  return { id, title: `T ${id}`, body, priority: 50, audience: 'all', requirement: 'optional', categories: ['general'],
    contentType: 'instruction', sourceHash: 'a'.repeat(64), schemaVersion: '10', createdAt: at, updatedAt: at,
    version: '1.0.0', contentRevision: rev } as InstructionEntry;
}

/** Build the chain the way capture does (prevHash, declared gaps), with an injected capturedAt. */
function chain(id: string, revs: Array<{ rev: number; ageMs: number }>): RevisionRecord[] {
  const out: RevisionRecord[] = [];
  let latest: RevisionSummary | null = null;
  for (const { rev, ageMs } of revs) {
    const rec = buildRevisionRecord(entry(id, rev, `body ${id} ${rev}`), { opId: `op-${id}-${rev}`, mutationType: 'patch' }, latest,
      new Date(NOW - ageMs).toISOString());
    const { snapshot: _s, ...summary } = rec;
    latest = summary;
    out.push(rec);
  }
  return out;
}

const BACKENDS: Array<{ name: string; open: () => Fixture }> = [
  {
    name: 'sqlite',
    open: () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev668-s8-sql-')); dirs.push(dir);
      const store = new SqliteStore(path.join(dir, 'index.db')); closers.push(() => store.close());
      const db = (store as unknown as { db: DatabaseSync }).db;
      const history = store.revisions();
      return {
        store, history,
        seed: (id, revs) => {
          const recs = chain(id, revs);
          db.exec('BEGIN IMMEDIATE'); // one transaction: 1,001 autocommits would dominate the row
          try { for (const r of recs) history.insert(r); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
          return recs;
        },
      };
    },
  },
  {
    name: 'json',
    open: () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev668-s8-json-')); dirs.push(dir);
      const store = new JsonFileStore(dir);
      const history = new JsonRevisionStore(dir);
      return {
        store, history,
        seed: (id, revs) => {
          const recs = chain(id, revs);
          // The store's own file format at its own path, written directly: faster than 1,001 inserts.
          for (const r of recs) {
            const file = revisionFile(dir, r.id, r.revision);
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, JSON.stringify(r, null, 2));
          }
          return recs;
        },
      };
    },
  },
];

const ages = (n: number, ageMs: number, from = 1): Array<{ rev: number; ageMs: number }> =>
  Array.from({ length: n }, (_, i) => ({ rev: from + i, ageMs }));

/** A live id: current record at max(rev)+1, history as given. Checks the seed. */
function live(f: Fixture, id: string, revs: Array<{ rev: number; ageMs: number }>): RevisionRecord[] {
  const top = revs.length ? revs[revs.length - 1].rev : 0;
  f.store.write(entry(id, top + 1, `current ${id}`), { preserveRevision: true });
  const recs = f.seed(id, revs);
  expect(f.store.get(id)?.contentRevision).toBe(top + 1);
  expect(f.history.list(id).total).toBe(revs.length);
  return recs;
}

/** A tombstoned id: history only, no current or archived record. Checks the seed. */
function tombstone(f: Fixture, id: string, revs: Array<{ rev: number; ageMs: number }>): RevisionRecord[] {
  const recs = f.seed(id, revs);
  expect(f.store.get(id)).toBeNull();
  expect(f.store.getArchived(id)).toBeNull();
  expect(f.history.list(id).total).toBe(revs.length);
  return recs;
}

const kept = (f: Fixture, id: string): number[] => f.history.list(id).items.map(i => i.revision).reverse();
const range = (a: number, b: number): number[] => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const state = (f: Fixture, ids: string[]) => ids.map(id => ({ id, revs: kept(f, id), events: f.history.listEvents(id) }));
const prunedOf = (r: PruneReport): PrunedRange[] | undefined => (r.dryRun ? r.wouldPrune : r.pruned);
const mentions = (call: unknown[], id: string): boolean => JSON.stringify(call).includes(id);
const warnsFor = (id: string): unknown[][] => spies.log.mock.calls.filter(c => c[0] === 'WARN' && mentions(c, id));
const capAuditsFor = (id: string): unknown[][] => spies.logAudit.mock.calls.filter(c => mentions(c, id) && /hard.?cap/i.test(JSON.stringify(c)));

// ------------------------------------------------------------------- rows --

describe.each(BACKENDS)('S8 revision retention ($name backend)', ({ open }) => {
  describe('count floor: newest 50 kept revisions, all older than 365 d (§3, §10.1)', () => {
    it.each([
      [49, []],
      [50, []],
      [51, [{ id: 'floor', revisions: [1, 1] }]],
    ])('%i historical revisions + current: prunes %j', async (n, expected) => {
      const f = open();
      live(f, 'floor', ages(n, OLD));
      const { pruneRevisions } = await engine();
      const report = await pruneRevisions(f.store, { dryRun: false, now: clock });
      expect(report.pruned).toEqual(expected);
      expect(kept(f, 'floor')).toEqual(range(n === 51 ? 2 : 1, n));
    });

    it('the current record never counts toward the 50 and is never pruned', async () => {
      const f = open();
      live(f, 'cur', ages(51, OLD));
      const { pruneRevisions } = await engine();
      await pruneRevisions(f.store, { dryRun: false, now: clock });
      expect(kept(f, 'cur')).toEqual(range(2, 51)); // 50 historical kept beside the current
      const current = f.store.get('cur');
      expect(current?.contentRevision).toBe(52);
      expect(current?.body).toBe('current cur');
      expect(f.history.get('cur', 52)).toBeNull(); // the current is never written into history
    });

    it('counts KEPT revisions across a declared capture gap, not revision numbers (§8.3)', async () => {
      const f = open();
      // 1..30, then capture off for 31..60 (declared on 61), then 61..90; current 91. 60 kept.
      const recs = live(f, 'gap', [...ages(30, OLD), ...ages(30, OLD, 61)]);
      expect(recs[30].gap).toEqual({ from: 31, to: 60 });
      const { pruneRevisions } = await engine();
      const report = await pruneRevisions(f.store, { dryRun: false, now: clock });
      // The 10 oldest kept are outside the newest 50. Numbering by current-50 would prune 1..30.
      expect(report.pruned).toEqual([{ id: 'gap', revisions: [1, 10] }]);
      expect(kept(f, 'gap')).toEqual([...range(11, 30), ...range(61, 90)]);
      expect(f.history.get('gap', 61)?.gap).toEqual({ from: 31, to: 60 }); // the declaration survives
    });

    it('an archived id keeps the count floor; only tombstones are age-only (§10.3)', async () => {
      const f = open();
      live(f, 'arch', ages(51, OLD));
      f.store.archive('arch');
      expect(f.store.getArchived('arch')).not.toBeNull();
      const { pruneRevisions } = await engine();
      const report = await pruneRevisions(f.store, { dryRun: false, now: clock });
      expect(report.pruned).toEqual([{ id: 'arch', revisions: [1, 1] }]);
      expect(kept(f, 'arch')).toEqual(range(2, 51));
    });
  });

  describe('age window: outside the floor, pruned only when OLDER than 365 d (§3)', () => {
    it.each([
      ['364 d', 364 * DAY, false],
      ['exactly 365 d', 365 * DAY, false],
      ['365 d + 1 ms', 365 * DAY + 1, true],
      ['366 d', 366 * DAY, true],
    ])('revision 1 aged %s (%i ms), outside the newest 50: pruned=%s', async (_label, ageMs, prunes) => {
      const f = open();
      live(f, 'age', [{ rev: 1, ageMs }, ...ages(50, OLD, 2)]);
      const { pruneRevisions } = await engine();
      const report = await pruneRevisions(f.store, { dryRun: false, now: clock });
      expect(report.pruned).toEqual(prunes ? [{ id: 'age', revisions: [1, 1] }] : []);
      expect(kept(f, 'age')[0]).toBe(prunes ? 2 : 1);
    });

    it('nothing inside the newest 50 is pruned however old it is', async () => {
      const f = open();
      live(f, 'ancient', ages(50, 3000 * DAY));
      const { pruneRevisions } = await engine();
      expect((await pruneRevisions(f.store, { dryRun: false, now: clock })).pruned).toEqual([]);
      expect(kept(f, 'ancient')).toEqual(range(1, 50));
    });
  });

  describe('prefix-only pruning and the pin seam (§10.1, §10.4)', () => {
    it('a young revision with a skewed clock stops the prefix; no hole is cut behind it', async () => {
      const f = open();
      const revs = ages(60, OLD);
      revs[4] = { rev: 5, ageMs: YOUNG }; // another process's clock ran behind
      live(f, 'skew', revs);
      const { pruneRevisions } = await engine();
      const report = await pruneRevisions(f.store, { dryRun: false, now: clock });
      expect(report.pruned).toEqual([{ id: 'skew', revisions: [1, 4] }]);
      expect(kept(f, 'skew')).toEqual(range(5, 60)); // 6..10 are eligible but behind 5, so kept
    });

    it('MVP has no pins: the default seam answers unpinned for every revision', async () => {
      const { unpinned } = await engine();
      for (const [id, rev] of [['x', 1], ['y', 50], ['z', 1001]] as const) expect(unpinned(id, rev)).toBe(true);
    });

    it('an injected pin halts the prefix like any ineligible revision', async () => {
      const f = open();
      live(f, 'pin', ages(60, OLD));
      const { pruneRevisions } = await engine();
      const report = await pruneRevisions(f.store, { dryRun: false, now: clock, unpinned: (_id, rev) => rev !== 3 });
      expect(report.pruned).toEqual([{ id: 'pin', revisions: [1, 2] }]);
      expect(kept(f, 'pin')[0]).toBe(3);
    });
  });

  describe('hard cap 1000: deterministic, inside the window, WARN + audit on crossing (§10.2)', () => {
    it.each([999, 1000])('%i young revisions: nothing pruned, no WARN, no audit', async n => {
      const f = open();
      live(f, 'edit-loop', ages(n, YOUNG));
      const { pruneRevisions } = await engine();
      const report = await pruneRevisions(f.store, { dryRun: false, now: clock });
      expect(report.pruned).toEqual([]);
      expect(report.hardCapped).toEqual([]);
      expect(f.history.list('edit-loop').total).toBe(n);
      expect(warnsFor('edit-loop')).toHaveLength(0);
      expect(capAuditsFor('edit-loop')).toHaveLength(0);
    }, 20_000);

    it('1001 young revisions: dry run reports the cap prune; the real pass prunes exactly it with one log(WARN) and one audit row; a second pass is a no-op', async () => {
      const f = open();
      live(f, 'edit-loop', ages(1001, YOUNG));
      const { pruneRevisions } = await engine();

      const dry = await pruneRevisions(f.store, { dryRun: true, now: clock });
      expect(dry.wouldPrune).toEqual([{ id: 'edit-loop', revisions: [1, 1] }]);
      expect(dry.hardCapped).toEqual(['edit-loop']);
      expect(f.history.list('edit-loop').total).toBe(1001); // dry run deletes nothing
      expect(capAuditsFor('edit-loop')).toHaveLength(0); // ...and audits nothing

      spies.log.mockClear(); spies.logWarn.mockClear(); spies.logAudit.mockClear();
      const real = await pruneRevisions(f.store, { dryRun: false, now: clock });
      expect(real.pruned).toEqual(dry.wouldPrune);
      expect(real.hardCapped).toEqual(['edit-loop']);
      expect(f.history.list('edit-loop').total).toBe(1000);
      expect(kept(f, 'edit-loop')[0]).toBe(2);
      expect(f.store.get('edit-loop')?.contentRevision).toBe(1002);
      expect(warnsFor('edit-loop')).toHaveLength(1); // log('WARN'), one per id per pass
      expect(spies.logWarn.mock.calls.filter(c => mentions(c, 'edit-loop'))).toHaveLength(0); // never logWarn (stack budget)
      const audits = capAuditsFor('edit-loop');
      expect(audits).toHaveLength(1);
      expect(JSON.stringify(audits[0])).not.toContain('body edit-loop'); // ids and counts, never content

      spies.log.mockClear(); spies.logAudit.mockClear();
      const again = await pruneRevisions(f.store, { dryRun: false, now: clock });
      expect(again.pruned).toEqual([]);
      expect(again.hardCapped).toEqual([]);
      expect(f.history.list('edit-loop').total).toBe(1000);
      expect(warnsFor('edit-loop')).toHaveLength(0);
      expect(capAuditsFor('edit-loop')).toHaveLength(0);
    }, 20_000);

    it('a pass under a lowered cap counts pruned revisions, not capped ids: 1000 kept, cap 995 → revisions:hardCap +5, one WARN, one audit row (S12 round 2 (3a))', async () => {
      const f = open();
      live(f, 'lowered', ages(1000, YOUNG));
      setEnv({ INDEX_SERVER_REVISION_HARD_CAP_PER_ENTRY: '995' }); // after the seed: the operator lowers the cap
      const { pruneRevisions } = await engine();
      const before = getCounters()['revisions:hardCap'] ?? 0;
      const real = await pruneRevisions(f.store, { dryRun: false, now: clock });
      expect(real.pruned).toEqual([{ id: 'lowered', revisions: [1, 5] }]);
      expect(real.hardCapped).toEqual(['lowered']);
      expect(f.history.list('lowered').total).toBe(995);
      // One unit everywhere (Morpheus round 2 (3a) on #818): the capture path adds what it prunes, so the
      // pass does too. The S8 pass added 1 per capped id; S10's hardCapped metric keeps counting notices.
      expect((getCounters()['revisions:hardCap'] ?? 0) - before, 'revisions:hardCap after one pass that prunes 5').toBe(5);
      expect(warnsFor('lowered').filter(c => String(c[1]).includes('over the hard cap of 995'))).toHaveLength(1);
      expect(capAuditsFor('lowered')).toHaveLength(1);
    }, 20_000);

    it('the cap wins over a pin (§10.4, Morpheus S8 ruling 1): a pinned oldest revision is still pruned down to the cap', async () => {
      const f = open();
      live(f, 'pinned-loop', ages(1001, YOUNG));
      const { pruneRevisions } = await engine();
      const pinFirst = (_id: string, rev: number): boolean => rev !== 1;
      const dry = await pruneRevisions(f.store, { dryRun: true, now: clock, unpinned: pinFirst });
      expect(dry.wouldPrune).toEqual([{ id: 'pinned-loop', revisions: [1, 1] }]);
      const real = await pruneRevisions(f.store, { dryRun: false, now: clock, unpinned: pinFirst });
      expect(real.pruned).toEqual([{ id: 'pinned-loop', revisions: [1, 1] }]);
      expect(real.hardCapped).toEqual(['pinned-loop']);
      expect(f.history.list('pinned-loop').total).toBe(1000);
      expect(kept(f, 'pinned-loop')[0]).toBe(2);
    }, 20_000);
  });

  describe('dry run, idempotence and isolation', () => {
    /** x: floor prune; y: skewed prefix; t: tombstone age-only; quiet: nothing to do. */
    function mixed(f: Fixture): string[] {
      live(f, 'x', ages(51, OLD));
      const y = ages(60, OLD); y[4] = { rev: 5, ageMs: YOUNG }; live(f, 'y', y);
      tombstone(f, 't', [...ages(3, OLD), ...ages(2, YOUNG, 4)]);
      live(f, 'quiet', ages(10, OLD));
      return ['quiet', 't', 'x', 'y'];
    }
    const EXPECTED: PrunedRange[] = [
      { id: 't', revisions: [1, 3] },
      { id: 'x', revisions: [1, 1] },
      { id: 'y', revisions: [1, 4] },
    ];

    it('dry run reports exactly what the real run then prunes, and changes nothing itself', async () => {
      const f = open();
      const ids = mixed(f);
      const before = state(f, ids);
      const { pruneRevisions } = await engine();
      const dry = await pruneRevisions(f.store, { dryRun: true, now: clock });
      expect(dry.dryRun).toBe(true);
      expect(prunedOf(dry)).toEqual(EXPECTED);
      expect(state(f, ids)).toEqual(before); // no revision or event written or deleted
      const real = await pruneRevisions(f.store, { dryRun: false, now: clock });
      expect(real.dryRun).toBe(false);
      expect(real.pruned).toEqual(dry.wouldPrune);
    });

    it('a second real pass is a no-op, and a dry run after it reports nothing', async () => {
      const f = open();
      const ids = mixed(f);
      const { pruneRevisions } = await engine();
      expect((await pruneRevisions(f.store, { dryRun: false, now: clock })).pruned).toEqual(EXPECTED); // the first pass did work
      const after = state(f, ids);
      expect((await pruneRevisions(f.store, { dryRun: false, now: clock })).pruned).toEqual([]);
      expect(state(f, ids)).toEqual(after); // no second `pruned` anchor either
      expect((await pruneRevisions(f.store, { dryRun: true, now: clock })).wouldPrune).toEqual([]);
    });

    it('a catalog pass leaves an id with nothing eligible byte-for-byte untouched', async () => {
      const f = open();
      live(f, 'x', ages(51, OLD));
      live(f, 'y', ages(50, OLD));
      f.history.appendEvent({ id: 'y', ts: new Date(NOW - YOUNG).toISOString(), kind: 'restored', revision: 50, opId: null, actor: null, detail: null });
      const before = state(f, ['y']);
      const { pruneRevisions } = await engine();
      const report = await pruneRevisions(f.store, { dryRun: false, now: clock });
      expect(report.pruned).toEqual([{ id: 'x', revisions: [1, 1] }]);
      expect(state(f, ['y'])).toEqual(before);
      expect(f.store.get('y')?.contentRevision).toBe(51);
    });

    it('an id-scoped pass touches only that id, even when others are eligible', async () => {
      const f = open();
      live(f, 'x', ages(51, OLD));
      live(f, 'y', ages(51, OLD));
      tombstone(f, 't', ages(3, OLD));
      const before = state(f, ['y', 't']);
      const { pruneRevisions } = await engine();
      const dry = await pruneRevisions(f.store, { dryRun: true, id: 'x', now: clock });
      expect(dry.wouldPrune).toEqual([{ id: 'x', revisions: [1, 1] }]);
      const report = await pruneRevisions(f.store, { dryRun: false, id: 'x', now: clock });
      expect(report.pruned).toEqual([{ id: 'x', revisions: [1, 1] }]);
      expect(state(f, ['y', 't'])).toEqual(before);
    });
  });

  describe('timeline events and the high-water record (§10.1, §10.5, §5.1)', () => {
    it('a real prune appends one `pruned` anchor {through, lastPrunedHash}; dry run and a repeat append none', async () => {
      const f = open();
      const recs = live(f, 'anchor', ages(53, OLD));
      const { pruneRevisions } = await engine();
      await pruneRevisions(f.store, { dryRun: true, now: clock });
      expect(f.history.listEvents('anchor')).toEqual([]);
      await pruneRevisions(f.store, { dryRun: false, now: clock });
      const anchors = f.history.listEvents('anchor').filter(e => e.kind === 'pruned');
      expect(anchors).toHaveLength(1);
      expect(anchors[0].detail).toMatchObject({ through: 3, lastPrunedHash: recs[2].snapshotHash });
      await pruneRevisions(f.store, { dryRun: false, now: clock });
      expect(f.history.listEvents('anchor').filter(e => e.kind === 'pruned')).toHaveLength(1);
    });

    it('live-id events are pruned by age alone, keeping the newest `pruned` anchor', async () => {
      const f = open();
      // An earlier pass pruned 1..10, so 11..13 carry the declared gap; nothing is eligible now.
      live(f, 'ev', ages(3, YOUNG, 11));
      const ev = (ageMs: number, kind: RevisionEvent['kind'], detail: Record<string, unknown> | null): RevisionEvent =>
        f.history.appendEvent({ id: 'ev', ts: new Date(NOW - ageMs).toISOString(), kind, revision: null, opId: null, actor: 'someone', detail });
      ev(500 * DAY, 'archived', null);
      ev(450 * DAY, 'pruned', { through: 5, lastPrunedHash: 'a'.repeat(64) });
      const newestAnchor = ev(400 * DAY, 'pruned', { through: 10, lastPrunedHash: 'b'.repeat(64) });
      const young = ev(10 * DAY, 'restored', null);
      const { pruneRevisions } = await engine();
      await pruneRevisions(f.store, { dryRun: true, now: clock });
      expect(f.history.listEvents('ev')).toHaveLength(4); // dry run deletes no event
      await pruneRevisions(f.store, { dryRun: false, now: clock });
      expect(f.history.listEvents('ev').map(e => e.seq)).toEqual([newestAnchor.seq, young.seq]);
      expect(kept(f, 'ev')).toEqual([11, 12, 13]);
    });

    it('tombstone: age only, no count floor', async () => {
      const f = open();
      tombstone(f, 'gone', [...ages(3, OLD), ...ages(2, YOUNG, 4)]);
      const { pruneRevisions } = await engine();
      const report = await pruneRevisions(f.store, { dryRun: false, now: clock });
      expect(report.pruned).toEqual([{ id: 'gone', revisions: [1, 3] }]);
      expect(kept(f, 'gone')).toEqual([4, 5]);
    });

    it('tombstone: its last revision going takes its events with it, raises the high-water record, and a re-add continues above it', async () => {
      const f = open();
      tombstone(f, 'gone', ages(5, OLD));
      f.history.appendEvent({ id: 'gone', ts: new Date(NOW - YOUNG).toISOString(), kind: 'removed', revision: 5, opId: null, actor: null, detail: null });
      expect(f.store.listHighWater().find(h => h.id === 'gone')).toBeUndefined(); // seeded without a mark
      const { pruneRevisions } = await engine();
      const report = await pruneRevisions(f.store, { dryRun: false, now: clock });
      expect(report.pruned).toEqual([{ id: 'gone', revisions: [1, 5] }]);
      expect(f.history.list('gone').total).toBe(0);
      expect(f.history.listEvents('gone')).toEqual([]); // events follow the revisions out (§10.5)
      expect(f.history.ids()).not.toContain('gone');
      expect(f.store.listHighWater().find(h => h.id === 'gone')?.revision).toBeGreaterThanOrEqual(5);
      expect(f.store.write(entry('gone', 1, 'back again')).contentRevision).toBe(6); // never reuses 1..5
    });
  });

  describe('scheduler (§10.6, §8.3)', () => {
    it('never starts under INDEX_SERVER_MUTATION=0: no timer, nothing pruned', async () => {
      const f = open();
      live(f, 'ro', ages(51, OLD));
      setEnv({ INDEX_SERVER_MUTATION: '0', INDEX_SERVER_REVISION_CLEANUP_INTERVAL_MS: '60000' }); // after the seed writes
      const { startRevisionRetention } = await engine();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      const handle = startRevisionRetention(f.store, { now: clock });
      expect(handle).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(3 * 60_000);
      expect(f.history.list('ro').total).toBe(51);
    });

    it('with capture OFF, prunes every CLEANUP_INTERVAL_MS on the injected clock, and stop() clears the timer', async () => {
      setEnv({ INDEX_SERVER_REVISION_HISTORY_ENABLED: '0', INDEX_SERVER_REVISION_CLEANUP_INTERVAL_MS: '60000' });
      const f = open();
      // Revision 1 is 300 d old: ineligible until the clock moves past 365 d.
      live(f, 'sched', [{ rev: 1, ageMs: 300 * DAY }, ...ages(50, OLD, 2)]);
      let t = NOW;
      const { startRevisionRetention } = await engine();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      const handle = startRevisionRetention(f.store, { now: () => t });
      expect(handle).not.toBeNull();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.history.list('sched').total).toBe(51); // a pass ran; nothing was eligible yet
      t = NOW + 100 * DAY;
      await vi.advanceTimersByTimeAsync(59_999);
      expect(f.history.list('sched').total).toBe(51); // no pass before the interval elapses
      await vi.advanceTimersByTimeAsync(1);
      expect(kept(f, 'sched')[0]).toBe(2);
      handle!.stop();
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
