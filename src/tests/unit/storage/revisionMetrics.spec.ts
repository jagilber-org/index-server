/**
 * Epic #668 S10: bounded revision metrics, on BOTH backends (plan S10; design
 * specs/internal/design_668_revision_history.md §10.2 "increments a counter", §11.2
 * "Metrics carry counts, bytes and durations only, with no id, actor or body
 * labels").
 *
 * Written red-first (TS-8). The metrics module is loaded through a path held in
 * a variable, so `tsc` (which covers src/tests) stays green while
 * services/storage/revisionMetrics.ts is missing and every row fails on the
 * module load, never on setup. {@link RevisionMetrics} is the contract the rows
 * pin.
 *
 * Exactly once: every row reads the whole metrics object before and after, and
 * asserts the delta of EVERY counter, not only the one it is about. A double
 * count, or a count in the wrong bucket, turns the row red.
 *
 * Counted only on commit: a capture whose write rolls back is `failed`, never
 * `captured`. SQLite rolls back the write's own BEGIN IMMEDIATE; JSON undoes the
 * journaled write before its commit point (§6.2).
 *
 * The published surfaces (metrics_snapshot, the dashboard /api/metrics) and the
 * `restored` counter, which only the restoreRevision handler drives, are in
 * src/tests/unit/handlers/revisionMetricsSurface.spec.ts.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { DatabaseSync } from 'node:sqlite';
import { SqliteStore } from '../../../services/storage/sqliteStore.js';
import { JsonFileStore } from '../../../services/storage/jsonFileStore.js';
import { JsonRevisionStore } from '../../../services/storage/jsonRevisionStore.js';
import { buildRevisionRecord } from '../../../services/storage/revisionRecord.js';
import { contentHash } from '../../../services/storage/contentRevision.js';
import { journalDir } from '../../../services/storage/revisionPaths.js';
import { _setJournalStepHook, recoverRevisionJournal } from '../../../services/storage/jsonRevisionJournal.js';
import { pruneRevisions, startRevisionRetention, lastRevisionCleanup } from '../../../services/storage/revisionRetention.js';
import { purgeAllHistory, removeRecord, restoreWithHistory } from '../../../services/storage/revisionLifecycle.js';
import { SqliteRevisionStore } from '../../../services/storage/sqliteRevisionStore.js';
import { verifyRevisionIntegrity } from '../../../services/storage/revisionIntegrity.js';
import { commitAutoSplit } from '../../../services/storage/autoSplitStore.js';
import { getCounters } from '../../../services/features.js';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig.js';
import type { InstructionEntry } from '../../../models/instruction.js';
import type { IInstructionStore } from '../../../services/storage/types.js';
import type { CaptureMeta, IRevisionStore, RevisionRecord } from '../../../services/storage/revisionTypes.js';

/**
 * JSON fault injection: while armed, the atomic JSON file write throws (the record write after a noop decision).
 * `only` narrows it to one path, so a write earlier in the operation (a high-water raise) does not take the fault.
 */
const fsFault = vi.hoisted(() => ({ armed: false, only: undefined as ((file: string) => boolean) | undefined }));
vi.mock('../../../services/atomicFs.js', async orig => {
  const real = await orig<typeof import('../../../services/atomicFs.js')>();
  return {
    ...real,
    atomicWriteJson: (...args: Parameters<typeof real.atomicWriteJson>) => {
      if (fsFault.armed && (!fsFault.only || fsFault.only(String(args[0])))) throw new Error('s10 injected failure');
      return real.atomicWriteJson(...args);
    },
  };
});

// ---------------------------------------------------------------- contract --

/** Counts and bytes since process start; durations in ms. No field is keyed by id, actor or content. */
export interface RevisionMetrics {
  /** Revisions stored for a displaced pre-image, counted when the write commits. */
  captured: { count: number; bytes: number };
  /** Writes that asked for a capture, with capture on, whose content did not change: nothing stored. */
  noop: { count: number };
  /** Capture attempts that did not persist: the capture threw, or its write rolled back. */
  failed: { count: number };
  /** Revisions deleted by retention or an explicit pruneRevisions pass. */
  pruned: { count: number; bytes: number };
  /** Revisions erased by a purge (remove purge, purgeArchive, pruneRevisions purgeAll). */
  purged: { count: number; bytes: number };
  /** Kept revisions restored as a new forward revision (restoreRevision). */
  restored: { count: number; bytes: number };
  /** JSON journal intents recovery rolled forward or back (§6.2), and the findings recovery reported. */
  journalRecoveries: { count: number; findings: number };
  /** integrity_verify runs, and the findings they reported. */
  integrity: { runs: number; findings: number };
  /** Ids the hard cap pruned (§10.2). */
  hardCapped: { count: number };
  /** Scheduled retention passes (§10.6): every pass, failed passes, and their durations. */
  cleanup: { runs: number; failed: number; totalMs: number; maxMs: number; lastMs: number | null };
}

interface MetricsModule { getRevisionMetrics(): RevisionMetrics }

const MODULE = '../../../services/storage/revisionMetrics.js';
const metricsModule = async (): Promise<MetricsModule> => (await import(/* @vite-ignore */ MODULE)) as MetricsModule;

/** The counters, as `bucket.field` -> value; the two gauges (lastMs, maxMs) are checked by name, never as deltas. */
function flat(m: RevisionMetrics): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [bucket, fields] of Object.entries(m)) {
    for (const [field, v] of Object.entries(fields as Record<string, unknown>)) {
      if (bucket === 'cleanup' && (field === 'lastMs' || field === 'maxMs')) continue;
      out[`${bucket}.${field}`] = v as number;
    }
  }
  return out;
}

const COUNTER_KEYS = [
  'captured.count', 'captured.bytes', 'noop.count', 'failed.count', 'pruned.count', 'pruned.bytes', 'purged.count', 'purged.bytes',
  'restored.count', 'restored.bytes', 'journalRecoveries.count', 'journalRecoveries.findings', 'integrity.runs', 'integrity.findings', 'hardCapped.count',
  'cleanup.runs', 'cleanup.failed', 'cleanup.totalMs',
];

/**
 * Run `act` and assert the delta of every counter: the named ones by value,
 * every other one zero.
 */
async function expectDelta(act: () => unknown, want: Record<string, number>): Promise<RevisionMetrics> {
  const { getRevisionMetrics } = await metricsModule();
  const before = flat(getRevisionMetrics());
  expect(Object.keys(before).sort(), 'the metrics object has exactly the contract counters').toEqual([...COUNTER_KEYS].sort());
  await act();
  const afterFull = getRevisionMetrics();
  const after = flat(afterFull);
  const delta = Object.fromEntries(COUNTER_KEYS.map(k => [k, after[k] - before[k]]));
  const expected = Object.fromEntries(COUNTER_KEYS.map(k => [k, want[k] ?? 0]));
  expect(delta).toEqual(expected);
  return afterFull;
}

// ---------------------------------------------------------------- fixtures --

const FLAG = 'INDEX_SERVER_REVISION_HISTORY_ENABLED';
const CAP_KEYS = ['INDEX_SERVER_REVISION_HARD_CAP_PER_ENTRY', 'INDEX_SERVER_REVISION_MAX_PER_ENTRY'];
const ENV_KEYS = [FLAG, 'INDEX_SERVER_MUTATION', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH', ...CAP_KEYS];
const savedEnv = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
const dirs: string[] = [];
const open: IInstructionStore[] = [];

afterEach(() => {
  vi.useRealTimers();
  _setJournalStepHook();
  fsFault.armed = false; fsFault.only = undefined;
  for (const k of CAP_KEYS) delete process.env[k];
  for (const s of open.splice(0)) { try { s.close(); } catch { /* closed */ } }
  for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ } }
});
afterAll(() => {
  for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
  reloadRuntimeConfig();
});

function flag(on: boolean): void { process.env[FLAG] = on ? '1' : '0'; reloadRuntimeConfig(); }

/** Distinctive id, actor and body tokens: the label row looks for each of them in every metric key and value. */
const PROBE_ID = 'zqprobeidmk';
const PROBE_ACTOR = 'zqprobeactormk';
const PROBE_BODY = 'zqprobebodymk';

interface Harness {
  name: 'sqlite' | 'json';
  store: IInstructionStore;
  dir: string;
  revs(): IRevisionStore;
  /** Make the next write of an existing active record fail AFTER its capture, inside that write. */
  failAfterCapture(): void;
  /** Make the next archived edit fail AFTER its capture, inside that edit. */
  failArchivedEditAfterCapture(): void;
  /** Make the next record write fail after its noop decision, inside that write. */
  failNoopWrite(): void;
}

interface Backend { name: 'sqlite' | 'json'; make(): Harness }
const BACKENDS: Backend[] = [
  { name: 'sqlite', make: () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's10-met-sql-')); dirs.push(dir);
    process.env.INDEX_SERVER_STORAGE_BACKEND = 'sqlite'; process.env.INDEX_SERVER_SQLITE_PATH = path.join(dir, 'index.db'); reloadRuntimeConfig();
    const store = new SqliteStore(path.join(dir, 'index.db')); open.push(store);
    return {
      name: 'sqlite', store, dir, revs: () => store.revisions(),
      // The active upsert's UPDATE aborts after the capture was inserted in the same transaction.
      failAfterCapture: () => (store as unknown as { db: DatabaseSync }).db.exec(
        "CREATE TRIGGER s10_abort BEFORE UPDATE ON instructions BEGIN SELECT RAISE(ABORT, 's10 injected failure'); END;"),
      // The archived row's re-insert aborts after the capture was inserted in the same transaction.
      failArchivedEditAfterCapture: () => (store as unknown as { db: DatabaseSync }).db.exec(
        "CREATE TRIGGER s10_abort_arch BEFORE INSERT ON instructions_archive BEGIN SELECT RAISE(ABORT, 's10 injected failure'); END;"),
      // A noop still upserts the row: its UPDATE aborts.
      failNoopWrite: () => (store as unknown as { db: DatabaseSync }).db.exec(
        "CREATE TRIGGER s10_abort_noop BEFORE UPDATE ON instructions BEGIN SELECT RAISE(ABORT, 's10 injected failure'); END;"),
    };
  } },
  { name: 'json', make: () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's10-met-json-')); dirs.push(dir);
    process.env.INDEX_SERVER_STORAGE_BACKEND = 'json'; // 1.50: unset now means the new-install default delete process.env.INDEX_SERVER_SQLITE_PATH; reloadRuntimeConfig();
    const store = new JsonFileStore(dir); open.push(store);
    return {
      name: 'json', store, dir, revs: () => new JsonRevisionStore(dir),
      // The journal step after the pre-image is stored, before the commit point (§6.2).
      failAfterCapture: () => _setJournalStepHook(step => { if (step === 'pre-image') throw new Error('s10 injected failure'); }),
      failArchivedEditAfterCapture: () => _setJournalStepHook(step => { if (step === 'pre-image') throw new Error('s10 injected failure'); }),
      failNoopWrite: () => { fsFault.armed = true; },
    };
  } },
];

function entry(id: string, body: string): InstructionEntry {
  const now = '2026-11-19T00:00:00.000Z';
  return {
    id, title: `T ${id}`, body, priority: 50, audience: 'all', requirement: 'optional',
    categories: ['general'], contentType: 'instruction', sourceHash: 'a'.repeat(64), schemaVersion: '10',
    createdAt: now, updatedAt: now, version: '1.0.0', status: 'approved', owner: 'tester',
  } as InstructionEntry;
}

let n = 0;
const cap = (mutationType: CaptureMeta['mutationType'], actor?: string): CaptureMeta => ({ opId: `s10-${process.pid}-${++n}`, mutationType, ...(actor ? { actor } : {}) });

/** Snapshot bytes of an id's kept revisions (all, or the named ones), read from the store. */
function bytesOf(revs: IRevisionStore, id: string, revisions?: number[]): number {
  return revs.list(id).items.filter(s => !revisions || revisions.includes(s.revision)).reduce((t, s) => t + s.snapshotBytes, 0);
}

/** Store `count` revisions of `id` verbatim, aged `ageMs`, bypassing capture (no counter moves). */
function seedHistory(h: Harness, id: string, count: number, ageMs: number): void {
  let latest: RevisionRecord | null = null;
  for (let r = 1; r <= count; r++) {
    const rec = buildRevisionRecord({ ...entry(id, `seed ${id} r${r} ${PROBE_BODY}`), contentRevision: r }, cap('patch'), latest, new Date(Date.now() - ageMs).toISOString());
    h.revs().insert(rec);
    latest = rec;
  }
}

const DAY = 86_400_000;

// -------------------------------------------------------------------- rows --

for (const b of BACKENDS) {
  describe(`S10 #668 revision metrics (${b.name})`, () => {
    beforeEach(() => { process.env.INDEX_SERVER_MUTATION = '1'; flag(true); });

    it('captured: a material change counts once, with the stored snapshot bytes; creating the record counts nothing', async () => {
      const h = b.make();
      await expectDelta(() => h.store.write(entry('cap', 'v1'), { capture: cap('patch') }), {}); // a create displaces nothing
      const { getRevisionMetrics } = await metricsModule();
      const before = flat(getRevisionMetrics());
      h.store.write(entry('cap', 'v2'), { capture: cap('patch') });
      const after = flat(getRevisionMetrics());
      const stored = bytesOf(h.revs(), 'cap');
      expect(h.revs().list('cap').total, 'ground truth: one revision stored').toBe(1);
      expect(stored, 'ground truth: a revision with bytes').toBeGreaterThan(0);
      for (const k of COUNTER_KEYS) {
        const want = k === 'captured.count' ? 1 : k === 'captured.bytes' ? stored : 0;
        expect(after[k] - before[k], k).toBe(want);
      }
    });

    it('noop: an unchanged write with a capture request counts noop once and never captured', async () => {
      const h = b.make();
      h.store.write(entry('nop', 'same'));
      await expectDelta(() => h.store.write(entry('nop', 'same'), { capture: cap('patch') }), { 'noop.count': 1 });
      expect(h.revs().list('nop').total, 'ground truth: nothing stored').toBe(0);
    });

    it('a write without a capture request counts nothing, changed or not', async () => {
      const h = b.make();
      h.store.write(entry('plain', 'v1'));
      await expectDelta(() => h.store.write(entry('plain', 'v2')), {});
      await expectDelta(() => h.store.write(entry('plain', 'v2')), {});
    });

    it('lifecycle: restore-overwrite and an archived edit each capture once; their unchanged forms are noops', async () => {
      const h = b.make();
      h.store.write(entry('lc', 'archived body'));
      h.store.archive('lc', { archiveReason: 'deprecated' });
      h.store.write(entry('lc', 'active body'));
      const { getRevisionMetrics } = await metricsModule();
      let before = flat(getRevisionMetrics());
      h.store.restore('lc', 'overwrite', { capture: cap('restore-overwrite') });
      let after = flat(getRevisionMetrics());
      expect(after['captured.count'] - before['captured.count'], 'restore-overwrite').toBe(1);
      expect(after['captured.bytes'] - before['captured.bytes']).toBe(bytesOf(h.revs(), 'lc'));

      h.store.write(entry('lc2', 'archived body'));
      h.store.archive('lc2', { archiveReason: 'deprecated' });
      h.store.write(entry('lc2', 'archived body'));
      await expectDelta(() => h.store.restore('lc2', 'overwrite', { capture: cap('restore-overwrite') }), { 'noop.count': 1 });

      h.store.write(entry('ae', 'v1'));
      h.store.archive('ae', { archiveReason: 'deprecated' });
      before = flat(getRevisionMetrics());
      h.store.updateArchived({ ...h.store.getArchived('ae')!, body: 'v2' }, { capture: cap('archive-edit') });
      after = flat(getRevisionMetrics());
      expect(after['captured.count'] - before['captured.count'], 'archived edit').toBe(1);
      expect(after['captured.bytes'] - before['captured.bytes']).toBe(bytesOf(h.revs(), 'ae'));
      expect(after['noop.count'] - before['noop.count']).toBe(0);
      await expectDelta(() => h.store.updateArchived({ ...h.store.getArchived('ae')! }, { capture: cap('archive-edit') }), { 'noop.count': 1 });
    });

    it('default remove captures once, with the removed record\'s snapshot bytes', async () => {
      const h = b.make();
      h.store.write(entry('rm', 'v1'));
      const { getRevisionMetrics } = await metricsModule();
      const before = flat(getRevisionMetrics());
      removeRecord(h.store, h.dir, 'rm', 'retain');
      const after = flat(getRevisionMetrics());
      expect(h.revs().list('rm').total, 'ground truth: the removed record is kept').toBe(1);
      for (const k of COUNTER_KEYS) {
        const want = k === 'captured.count' ? 1 : k === 'captured.bytes' ? bytesOf(h.revs(), 'rm') : 0;
        expect(after[k] - before[k], k).toBe(want);
      }
    });

    it('flag off: changed, unchanged and remove writes count nothing, and the metrics object is complete', async () => {
      const h = b.make();
      h.store.write(entry('off', 'v1'));
      flag(false);
      const m = await expectDelta(() => {
        h.store.write(entry('off', 'v2'), { capture: cap('patch') });
        h.store.write(entry('off', 'v2'), { capture: cap('patch') });
        removeRecord(h.store, h.dir, 'off', 'retain');
      }, {});
      expect(h.revs().list('off').total, 'ground truth: capture off stores nothing').toBe(0);
      for (const v of Object.values(flat(m))) expect(Number.isFinite(v)).toBe(true);
    });

    it('failed: a capture that throws counts failed once and never captured', async () => {
      const h = b.make();
      h.store.write(entry('bad', 'v1'));
      await expectDelta(() => {
        expect(() => h.store.write(entry('bad', 'v2'), { capture: { opId: 'not a valid op id!', mutationType: 'patch' } })).toThrow(/opId/);
      }, { 'failed.count': 1 });
      expect(h.revs().list('bad').total).toBe(0);
    });

    it('failed: a capture whose write rolls back after the pre-image is stored counts failed once and never captured', async () => {
      const h = b.make();
      h.store.write(entry('rb', 'v1'));
      h.failAfterCapture();
      await expectDelta(() => {
        expect(() => h.store.write(entry('rb', 'v2'), { capture: cap('patch') })).toThrow(/s10 injected failure/);
      }, { 'failed.count': 1 });
      expect(h.revs().list('rb').total, 'ground truth: the pre-image was rolled back with the write').toBe(0);
    });

    it('failed: an archived edit that rolls back after its capture counts failed once and never captured', async () => {
      const h = b.make();
      h.store.write(entry('arb', 'v1'));
      h.store.archive('arb', { archiveReason: 'deprecated' });
      const arch = h.store.getArchived('arb')!;
      h.failArchivedEditAfterCapture();
      await expectDelta(() => {
        expect(() => h.store.updateArchived({ ...arch, body: 'v2' }, { capture: cap('archive-edit') })).toThrow(/s10 injected failure/);
      }, { 'failed.count': 1 });
      expect(h.revs().list('arb').total, 'ground truth: the pre-image was rolled back with the edit').toBe(0);
      expect(h.store.getArchived('arb')?.body, 'ground truth: the archived record is unchanged').toBe('v1');
    });

    it('noop: a noop whose write then fails counts nothing', async () => {
      const h = b.make();
      h.store.write(entry('nrb', 'same'));
      h.failNoopWrite();
      await expectDelta(() => {
        expect(() => h.store.write(entry('nrb', 'same'), { capture: cap('patch') })).toThrow(/s10 injected failure/);
      }, {});
    });

    it('noop: a restore-overwrite or archived-edit noop whose write then fails counts nothing', async () => {
      const h = b.make();
      h.store.write(entry('rnf', 'same'));
      h.store.archive('rnf', { archiveReason: 'deprecated' });
      h.store.write(entry('rnf', 'same'));
      h.failNoopWrite();
      fsFault.only = file => file === path.join(h.dir, 'rnf.json'); // JSON: the active record's write, after the noop decision
      await expectDelta(() => {
        expect(() => h.store.restore('rnf', 'overwrite', { capture: cap('restore-overwrite') })).toThrow(/s10 injected failure/);
      }, {});
      expect(h.store.getArchived('rnf'), 'ground truth: the restore did not land').not.toBeNull();
      _setJournalStepHook(); fsFault.armed = false; fsFault.only = undefined;

      h.store.write(entry('anf', 'v1'));
      h.store.archive('anf', { archiveReason: 'deprecated' });
      const arch = h.store.getArchived('anf')!;
      if (h.name === 'sqlite') h.failArchivedEditAfterCapture(); else h.failNoopWrite(); // the archived row's write
      await expectDelta(() => {
        expect(() => h.store.updateArchived({ ...arch }, { capture: cap('archive-edit') })).toThrow(/s10 injected failure/);
      }, {});
    });

    // Morpheus gate on #817: a lifecycle wrapper's event append runs after the store write, in the id's
    // section. SQLite rolls the capture back with it; JSON is past its journal commit point and keeps it.
    for (const [op, act] of [
      ['remove', (h: Harness) => removeRecord(h.store, h.dir, 'pc', 'retain')],
      ['restore-overwrite', (h: Harness) => restoreWithHistory(h.store, 'pc', 'overwrite', { capture: cap('restore-overwrite') })],
    ] as const) {
      it(`a throw after the ${op} capture, outside the store write: captured if it persisted, failed if it rolled back`, async () => {
        const h = b.make();
        h.store.write(entry('pc', 'archived'));
        if (op === 'restore-overwrite') { h.store.archive('pc', { archiveReason: 'deprecated' }); h.store.write(entry('pc', 'v1')); }
        h.store.write(entry('pc', 'v2'), { capture: cap('patch') }); // the id now has a history tree
        const keptBytes = bytesOf(h.revs(), 'pc');
        const kept = h.revs().list('pc').total;
        const { getRevisionMetrics } = await metricsModule();
        const proto = (h.name === 'sqlite' ? SqliteRevisionStore : JsonRevisionStore).prototype as unknown as { appendEvent(): unknown };
        const spy = vi.spyOn(proto, 'appendEvent').mockImplementation(() => { throw new Error('s10 injected failure'); });
        const before = flat(getRevisionMetrics());
        try {
          expect(() => act(h)).toThrow(/s10 injected failure/);
        } finally { spy.mockRestore(); }
        const after = flat(getRevisionMetrics());
        const stored = h.revs().list('pc').total - kept;
        expect(stored, 'ground truth: SQLite rolled the capture back, JSON kept it').toBe(h.name === 'sqlite' ? 0 : 1);
        const want: Record<string, number> = stored ? { 'captured.count': 1, 'captured.bytes': bytesOf(h.revs(), 'pc') - keptBytes } : { 'failed.count': 1 };
        for (const k of COUNTER_KEYS) expect(after[k] - before[k], k).toBe(want[k] ?? 0);
      });
    }

    it('pruned: a real prune counts each deleted revision once with its bytes; the dry run and a second pass count nothing', async () => {
      const h = b.make();
      h.store.write(entry('pr', 'current'));
      seedHistory(h, 'pr', 3, 400 * DAY);
      const goneBytes = bytesOf(h.revs(), 'pr', [1, 2]);
      expect(goneBytes).toBeGreaterThan(0);
      await expectDelta(() => pruneRevisions(h.store, { dryRun: true, id: 'pr', keepLatest: 1 }), {});
      await expectDelta(() => pruneRevisions(h.store, { dryRun: false, id: 'pr', keepLatest: 1 }), { 'pruned.count': 2, 'pruned.bytes': goneBytes });
      expect(h.revs().list('pr').items.map(s => s.revision), 'ground truth').toEqual([3]);
      await expectDelta(() => pruneRevisions(h.store, { dryRun: false, id: 'pr', keepLatest: 1 }), {});
    });

    it('hard cap: an id over the cap counts hardCapped once, and its revisions as pruned', async () => {
      process.env.INDEX_SERVER_REVISION_HARD_CAP_PER_ENTRY = '2';
      process.env.INDEX_SERVER_REVISION_MAX_PER_ENTRY = '1';
      reloadRuntimeConfig();
      const h = b.make();
      h.store.write(entry('hc', 'current'));
      seedHistory(h, 'hc', 3, 1 * DAY); // young: only the cap prunes
      const goneBytes = bytesOf(h.revs(), 'hc', [1]);
      await expectDelta(() => pruneRevisions(h.store, { dryRun: false, id: 'hc' }), { 'pruned.count': 1, 'pruned.bytes': goneBytes, 'hardCapped.count': 1 });
    });

    it('purged: purgeAll and a purging remove count every erased revision once with its bytes, never as pruned', async () => {
      const h = b.make();
      h.store.write(entry('pa', 'current'));
      seedHistory(h, 'pa', 2, 1 * DAY);
      const paBytes = bytesOf(h.revs(), 'pa');
      await expectDelta(() => purgeAllHistory(h.store, 'pa'), { 'purged.count': 2, 'purged.bytes': paBytes });
      await expectDelta(() => purgeAllHistory(h.store, 'pa'), {}); // nothing left: nothing counted

      h.store.write(entry('rp', 'current'));
      seedHistory(h, 'rp', 3, 1 * DAY);
      const rpBytes = bytesOf(h.revs(), 'rp');
      await expectDelta(() => removeRecord(h.store, h.dir, 'rp', 'erase'), { 'purged.count': 3, 'purged.bytes': rpBytes });
      expect(h.revs().list('rp').total, 'ground truth').toBe(0);
    });

    it('integrity: each verify run counts one run and each finding once; a clean catalog counts a run and no finding', async () => {
      const h = b.make();
      h.store.write(entry('ok', 'v1'));
      h.store.write(entry('ok', 'v2'), { capture: cap('patch') });
      await expectDelta(() => verifyRevisionIntegrity(h.store, h.dir), { 'integrity.runs': 1 });
      seedHistory(h, 'ghost', 1, 1 * DAY); // a revision of an id with no record and no high-water: one orphan
      await expectDelta(() => {
        expect(verifyRevisionIntegrity(h.store, h.dir).findings.map(f => f.kind), 'ground truth: one finding').toEqual(['orphan']);
      }, { 'integrity.runs': 1, 'integrity.findings': 1 });
    });

    it('cleanup: a scheduled pass records its duration with capture on or off; a failed pass counts failed', async () => {
      const h = b.make();
      vi.useFakeTimers({ now: Date.parse('2026-11-19T00:00:00.000Z') });
      for (const on of [true, false]) {
        flag(on);
        const handle = startRevisionRetention(() => { vi.setSystemTime(Date.now() + 250); return h.store; });
        expect(handle, 'the scheduler starts (MUTATION=1)').not.toBeNull();
        const m = await expectDelta(() => vi.advanceTimersByTime(1), { 'cleanup.runs': 1, 'cleanup.totalMs': 250 });
        handle!.stop();
        expect(m.cleanup.lastMs, `the pass duration (capture ${on ? 'on' : 'off'})`).toBe(250);
        expect(m.cleanup.maxMs).toBeGreaterThanOrEqual(250);
        expect(lastRevisionCleanup()?.durationMs, 'the same duration revisionStatus reports').toBe(250);
      }
      const failing = startRevisionRetention(() => { vi.setSystemTime(Date.now() + 40); throw new Error('s10 store unavailable'); });
      const m = await expectDelta(() => vi.advanceTimersByTime(1), { 'cleanup.runs': 1, 'cleanup.failed': 1, 'cleanup.totalMs': 40 });
      failing!.stop();
      expect(m.cleanup.lastMs, 'a failed pass records its duration too').toBe(40);
    });

    it('label cardinality: no metric key or value carries an id, actor or body, and the key set does not grow with ids', async () => {
      const h = b.make();
      const { getRevisionMetrics } = await metricsModule();
      const exercise = (id: string): void => {
        h.store.write(entry(id, `v1 ${PROBE_BODY}`));
        h.store.write(entry(id, `v2 ${PROBE_BODY}`), { capture: cap('patch', PROBE_ACTOR) });
        h.store.write(entry(id, `v2 ${PROBE_BODY}`), { capture: cap('patch', PROBE_ACTOR) });
        try { h.store.write(entry(id, `v3 ${PROBE_BODY}`), { capture: { opId: `bad ${PROBE_ID}!`, mutationType: 'patch', actor: PROBE_ACTOR } }); } catch { /* the failed capture */ }
        verifyRevisionIntegrity(h.store, h.dir);
        pruneRevisions(h.store, { dryRun: false, id, keepLatest: 1 });
        purgeAllHistory(h.store, id);
      };
      exercise(PROBE_ID);
      const keys1 = Object.keys(getCounters()).filter(k => k.startsWith('revisions:')).sort();
      exercise(`${PROBE_ID}-two`);
      const keys2 = Object.keys(getCounters()).filter(k => k.startsWith('revisions:')).sort();
      expect(keys2, 'a second id adds no process counter').toEqual(keys1);
      const text = JSON.stringify({ metrics: getRevisionMetrics(), counters: getCounters() });
      for (const token of [PROBE_ID, PROBE_ACTOR, PROBE_BODY]) expect(text.includes(token), `metrics carry ${token}`).toBe(false);
      for (const k of keys1) expect(k, 'every revision counter is a fixed name').toMatch(/^revisions:[A-Za-z]+$/);
      expect(Object.keys(flat(getRevisionMetrics())).sort()).toEqual([...COUNTER_KEYS].sort());
    });

    if (b.name === 'json') {
      it('auto-split: the split original is captured once with its bytes; the new parts count nothing', async () => {
        const h = b.make();
        const written = h.store.write(entry('big', 'original body'));
        const file = path.join(h.dir, 'big.json');
        const parts = [entry('big-part-1', 'part one'), entry('big-part-2', 'part two')];
        const { getRevisionMetrics } = await metricsModule();
        const before = flat(getRevisionMetrics());
        commitAutoSplit(h.dir, file, 'big', written.contentRevision, parts);
        const after = flat(getRevisionMetrics());
        expect(h.revs().list('big').items.map(s => s.mutationType), 'ground truth: the original is kept').toEqual(['auto-split']);
        for (const k of COUNTER_KEYS) {
          const want = k === 'captured.count' ? 1 : k === 'captured.bytes' ? bytesOf(h.revs(), 'big') : 0;
          expect(after[k] - before[k], k).toBe(want);
        }
      });

      it('journal recoveries: each intent rolled forward or back counts once; a quarantined intent counts a recovery finding, not a recovery; neither is an integrity_verify finding', async () => {
        const h = b.make();
        h.store.write(entry('jr', 'v1'));
        h.store.write(entry('jr', 'v2'), { capture: cap('patch') });
        const cur = h.store.get('jr')!;
        // A committed update whose intent outlived a crash after the commit point: recovery rolls it forward.
        // Its pre-image belongs to another op, so recovery also reports one finding.
        const opId = `s10-jr-${process.pid}`;
        fs.mkdirSync(journalDir(h.dir), { recursive: true });
        fs.writeFileSync(path.join(journalDir(h.dir), `${opId}.json`), JSON.stringify({
          v: 1, op: 'update', opId, id: 'jr', at: new Date().toISOString(), from: 1, to: cur.contentRevision,
          oldHash: 'x'.repeat(64), newHash: contentHash(cur), snapshot: 'jr/1', current: 'active',
        }));
        await expectDelta(() => {
          expect(recoverRevisionJournal(h.dir, { tmpMinAgeMs: 0 }).rolledForward, 'ground truth').toBe(1);
        }, { 'journalRecoveries.count': 1, 'journalRecoveries.findings': 1 });
        await expectDelta(() => recoverRevisionJournal(h.dir), {}); // nothing left to recover

        fs.writeFileSync(path.join(journalDir(h.dir), 'garbage.json'), '{ torn');
        await expectDelta(() => {
          expect(recoverRevisionJournal(h.dir).quarantined, 'ground truth').toBe(1);
        }, { 'journalRecoveries.findings': 1 });
      });
    }
  });
}
