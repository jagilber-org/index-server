/**
 * Recovering activity history from a legacy database that the automatic
 * migration cannot reach (#638).
 *
 * Two install roots wrote two activity databases: dev runs out of the repo
 * wrote `<repo>/metrics/activity.db`, the deployed server writes
 * `<STATE_ROOT>/metrics/activity.db`. Their history overlaps in time, so the
 * one-shot `importFrom` (rows older than the target's oldest) takes nothing,
 * and it only looks under its own INSTALL_ROOT anyway. The recovery path is
 * the explicit, operator-run `scripts/deploy/merge-activity-dbs.mjs`, which
 * dedupes on the event tuple instead of a time cutoff. These rows pin that it
 * actually recovers such a database and that a second run imports nothing.
 * The L rows pin when the server tells the operator about it: only when events
 * are left that the import could not take and retention would keep, naming
 * the script rather than advising a move that would overwrite the newer
 * database.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SqliteActivityStore, type ActivityEvent } from '../services/storage/sqliteActivityStore.js';

const MERGE_SCRIPT = path.resolve(__dirname, '..', '..', 'scripts', 'deploy', 'merge-activity-dbs.mjs');
const DAY = 24 * 60 * 60_000;
const T0 = Date.UTC(2026, 8, 6, 10, 0, 0);

let tmpDir: string;
let open: SqliteActivityStore[];

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'activity-legacy-import-'));
  open = [];
});

afterEach(() => {
  // Windows holds the db + WAL until close; an open handle turns cleanup into EPERM.
  for (const s of open) s.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function openStore(dbPath: string): SqliteActivityStore {
  const s = new SqliteActivityStore(dbPath);
  open.push(s);
  return s;
}

function closeAll(): void {
  for (const s of open.splice(0)) s.close();
}

const ev = (ts: number, instructionId: string, instance = 'dev@repo'): ActivityEvent =>
  ({ ts, type: 'modified', instructionId, instance });

/**
 * The #638 shape: the target's history starts before the legacy rows, and
 * the two overlap on one day. The legacy side holds a burst of distinct events
 * in a single millisecond, and one event the target already has.
 */
function seed(): { legacy: string; target: string; legacyOnly: ActivityEvent[] } {
  const legacy = path.join(tmpDir, 'repo', 'metrics', 'activity.db');
  const target = path.join(tmpDir, 'state', 'metrics', 'activity.db');
  fs.mkdirSync(path.dirname(legacy), { recursive: true });
  fs.mkdirSync(path.dirname(target), { recursive: true });

  const shared = ev(T0 + 5 * DAY, 'both-sides', 'prod@state');
  const burst = T0 + 2 * DAY;
  const legacyOnly = [
    ev(T0 + 1 * DAY, 'day-2'),
    ev(burst, 'burst-a'), ev(burst, 'burst-b'), ev(burst, 'burst-c'),
    ev(T0 + 4 * DAY, 'day-5'),
  ];

  const l = openStore(legacy);
  l.recordActivities([...legacyOnly, shared]);
  l.recordSample({
    ts: T0 + 1 * DAY, indexCount: 120, usageTotal: 3, signalCount: 1,
    sigApplied: 1, sigHelpful: 0, sigNotRelevant: 0, sigOutdated: 0,
    retrievedOnly: 0, neverUsed: 119, catalog: null, instance: null,
  });

  const t = openStore(target);
  t.recordActivities([ev(T0, 'older-than-all-legacy', 'prod@state'), shared, ev(T0 + 6 * DAY, 'later', 'prod@state')]);
  closeAll();
  return { legacy, target, legacyOnly };
}

function merge(target: string, ...args: string[]): string {
  return execFileSync(process.execPath, [MERGE_SCRIPT, '--target', target, ...args], { encoding: 'utf8' });
}

const ids = (store: SqliteActivityStore): string[] =>
  store.listActivity({ limit: 1000 }).map((e) => String(e.instructionId)).sort();

describe('#638 legacy activity history that overlaps the target in time', () => {
  it('R1: the automatic importFrom takes none of its activity (why the explicit merge is the recovery path)', () => {
    const { legacy, target } = seed();
    const store = openStore(target);
    expect(store.importFrom(legacy).activity).toBe(0);
    expect(store.countActivity()).toBe(3);
  });

  it('R2: merge-activity-dbs.mjs imports every event the target lacks, including distinct events in one millisecond', () => {
    const { legacy, target, legacyOnly } = seed();
    const out = merge(target, legacy);

    expect(out).toMatch(/6 activity \(5 new, 1 dup\), 1 samples/);
    expect(out).toMatch(/merged 5 new activity rows, 1 samples/);
    const store = openStore(target);
    expect(store.countActivity()).toBe(3 + legacyOnly.length);
    expect(ids(store)).toEqual(['both-sides', 'burst-a', 'burst-b', 'burst-c', 'day-2', 'day-5', 'later', 'older-than-all-legacy']);
    expect(store.countSamples()).toBe(1);
  });

  it('R3: a second run imports nothing and says so, for activity and samples alike', () => {
    const { legacy, target } = seed();
    merge(target, legacy);
    const second = merge(target, legacy);

    expect(second).toMatch(/6 activity \(0 new, 6 dup\), 0 samples/);
    expect(second).toMatch(/merged 0 new activity rows, 0 samples/);
    const store = openStore(target);
    expect(store.countActivity()).toBe(8);
    expect(store.countSamples()).toBe(1);
  });

  it('R4: --dry-run reports the activity it would take and writes nothing', () => {
    const { legacy, target } = seed();
    const before = fs.readFileSync(target);
    const out = merge(target, '--dry-run', legacy);

    expect(out).toMatch(/would merge 5 new activity rows/);
    expect(fs.readFileSync(target).equals(before)).toBe(true);
    expect(openStore(target).countActivity()).toBe(3);
  });

  it('R5: the legacy source is opened read-only and left untouched', () => {
    const { legacy, target } = seed();
    const before = fs.readFileSync(legacy);
    merge(target, legacy);
    expect(fs.readFileSync(legacy).equals(before)).toBe(true);
  });
});

/**
 * The notice for a legacy `<install root>/metrics/activity.db` fires from the
 * activity log's one-shot legacy import, and only when the database still holds
 * events that import could not take and that would survive the next retention
 * sweep. INSTALL_ROOT is pointed at a temp dir; the logger is captured.
 */
describe('#638 legacy activity.db notice', () => {
  const saved = {
    db: process.env.INDEX_SERVER_ACTIVITY_DB,
    retention: process.env.INDEX_SERVER_ACTIVITY_RETENTION_DAYS,
    stateRoot: process.env.INDEX_SERVER_STATE_ROOT,
  };
  let logs: Array<{ level: string; msg: string }>;
  let activityLog: typeof import('../services/activityLog.js') | undefined;

  beforeEach(() => {
    logs = [];
    activityLog = undefined;
    delete process.env.INDEX_SERVER_ACTIVITY_RETENTION_DAYS;
  });

  afterEach(() => {
    // Close the store before the outer afterEach removes tmpDir (EPERM on Windows).
    activityLog?.resetActivityLog();
    vi.doUnmock('../services/logger');
    vi.doUnmock('../config/configUtils.js');
    vi.resetModules();
    for (const [key, env] of [['db', 'INDEX_SERVER_ACTIVITY_DB'], ['retention', 'INDEX_SERVER_ACTIVITY_RETENTION_DAYS'], ['stateRoot', 'INDEX_SERVER_STATE_ROOT']] as const) {
      if (saved[key] === undefined) delete process.env[env];
      else process.env[env] = saved[key];
    }
  });

  const now = Date.now();
  const daysAgo = (n: number): number => now - n * DAY;

  /** Seed a legacy DB under a temp install root and a target, then open the activity log on the target. */
  async function openWith(legacyEvents: ActivityEvent[], targetEvents: ActivityEvent[]): Promise<{ legacy: string; target: string; store: () => number }> {
    const installRoot = path.join(tmpDir, 'install');
    const legacy = path.join(installRoot, 'metrics', 'activity.db');
    const target = path.join(tmpDir, 'state', 'metrics', 'activity.db');
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.mkdirSync(path.dirname(target), { recursive: true });
    openStore(legacy).recordActivities(legacyEvents);
    openStore(target).recordActivities(targetEvents);
    closeAll();

    process.env.INDEX_SERVER_ACTIVITY_DB = target;
    process.env.INDEX_SERVER_STATE_ROOT = path.join(tmpDir, 'state');
    vi.resetModules();
    vi.doMock('../config/configUtils.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../config/configUtils.js')>()),
      INSTALL_ROOT: installRoot,
    }));
    vi.doMock('../services/logger', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../services/logger.js')>()),
      log: (level: string, msg: string) => { logs.push({ level, msg }); },
      logWarn: (msg: string) => { logs.push({ level: 'WARN', msg }); },
      logInfo: (msg: string) => { logs.push({ level: 'INFO', msg }); },
    }));
    activityLog = await import('../services/activityLog.js');
    activityLog.resetActivityLog();
    const count = (): number => activityLog!.listActivity({ limit: 10_000 }).length;
    count(); // first use opens the store and runs the legacy import
    return { legacy, target, store: count };
  }

  const legacyNotice = (): Array<{ level: string; msg: string }> =>
    logs.filter((l) => l.msg.includes('legacy activity events') || l.msg.includes('Legacy activity.db'));

  it('L1: a legacy DB wholly older than the target is imported and raises no WARN', async () => {
    const { store } = await openWith(
      [ev(daysAgo(20), 'old-a'), ev(daysAgo(19), 'old-b')],
      [ev(daysAgo(10), 'current', 'prod@state')],
    );
    expect(store()).toBe(3);
    expect(legacyNotice().filter((l) => l.level === 'WARN')).toEqual([]);
    expect(legacyNotice().map((l) => l.level)).toEqual(['INFO']);
  });

  it('L2: overlapping events inside the retention window raise one WARN with the count, the script and both paths', async () => {
    const { legacy, target, store } = await openWith(
      [ev(daysAgo(12), 'older-imported'), ev(daysAgo(5), 'overlap-a'), ev(daysAgo(4), 'overlap-b'), ev(daysAgo(3), 'overlap-c')],
      [ev(daysAgo(10), 'current', 'prod@state'), ev(daysAgo(1), 'latest', 'prod@state')],
    );
    expect(store()).toBe(3);
    const warns = legacyNotice().filter((l) => l.level === 'WARN');
    expect(warns).toHaveLength(1);
    const msg = warns[0].msg;
    expect(msg).toMatch(/^\[activity\] 3 legacy activity events /);
    expect(msg).toContain('merge-activity-dbs.mjs');
    expect(msg).toContain(legacy);
    expect(msg).toContain(target);
    expect(msg).toContain('90 days');
    expect(msg).not.toMatch(/move/i);
  });

  it('L3: overlapping events that are all past the retention cutoff raise no WARN', async () => {
    const { store } = await openWith(
      [ev(daysAgo(150), 'overlap-expired-a'), ev(daysAgo(120), 'overlap-expired-b')],
      [ev(daysAgo(200), 'current', 'prod@state'), ev(daysAgo(1), 'latest', 'prod@state')],
    );
    // Neither legacy event is imported (both overlap), and the open's prune drops the 200-day-old target row.
    expect(store()).toBe(1);
    expect(legacyNotice().filter((l) => l.level === 'WARN')).toEqual([]);
  });

  it('L4: the retention cutoff follows INDEX_SERVER_ACTIVITY_RETENTION_DAYS', async () => {
    process.env.INDEX_SERVER_ACTIVITY_RETENTION_DAYS = '365';
    await openWith(
      [ev(daysAgo(150), 'overlap-a'), ev(daysAgo(120), 'overlap-b')],
      [ev(daysAgo(200), 'current', 'prod@state')],
    );
    const warns = legacyNotice().filter((l) => l.level === 'WARN');
    expect(warns).toHaveLength(1);
    expect(warns[0].msg).toMatch(/^\[activity\] 2 legacy activity events /);
    expect(warns[0].msg).toContain('365 days');
  });

  /** Close and re-open the activity log, as a server restart does. */
  function restart(): void {
    activityLog!.resetActivityLog();
    logs.length = 0;
    activityLog!.listActivity({ limit: 1 });
  }

  it('L5: a restart after the automatic import took everything raises no WARN', async () => {
    const { store } = await openWith(
      [ev(daysAgo(20), 'old-a'), ev(daysAgo(19), 'old-b')],
      [ev(daysAgo(10), 'current', 'prod@state')],
    );
    expect(store()).toBe(3);
    // The import moved the target's oldest event back to the legacy rows'.
    restart();
    expect(store()).toBe(3);
    expect(legacyNotice().filter((l) => l.level === 'WARN')).toEqual([]);
    expect(legacyNotice().map((l) => l.level)).toEqual(['INFO']);
  });

  it('L6: a restart after the merge script recovered the rest raises no WARN', async () => {
    const { legacy, target, store } = await openWith(
      [ev(daysAgo(12), 'older-imported'), ev(daysAgo(5), 'overlap-a'), ev(daysAgo(4), 'overlap-b')],
      [ev(daysAgo(10), 'current', 'prod@state'), ev(daysAgo(4), 'overlap-b')],
    );
    // overlap-b is already in the target, so only overlap-a is left to recover.
    expect(legacyNotice().filter((l) => l.level === 'WARN').map((l) => l.msg)).toEqual([
      expect.stringMatching(/^\[activity\] 1 legacy activity events /),
    ]);
    activityLog!.resetActivityLog();
    merge(target, legacy);
    restart();
    // current + overlap-b, older-imported from the automatic import, overlap-a from the merge.
    expect(store()).toBe(4);
    expect(legacyNotice().filter((l) => l.level === 'WARN')).toEqual([]);
    expect(legacyNotice().map((l) => l.level)).toEqual(['INFO']);
  });
});

describe('#638 startup no longer warns on a legacy activity.db by its mere existence', () => {
  const savedRoot = process.env.INDEX_SERVER_STATE_ROOT;

  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
    if (savedRoot === undefined) delete process.env.INDEX_SERVER_STATE_ROOT;
    else process.env.INDEX_SERVER_STATE_ROOT = savedRoot;
  });

  it('R6: ensureStateDirectories emits no legacy activity.db notice', async () => {
    process.env.INDEX_SERVER_STATE_ROOT = path.join(tmpDir, 'state-root');
    vi.resetModules();
    const fsMod = (await import('fs')).default;
    const cfg = await import('../config/configUtils.js');
    const legacy = path.join(cfg.INSTALL_ROOT, 'metrics', 'activity.db');
    const realExists = fsMod.existsSync.bind(fsMod);
    vi.spyOn(fsMod, 'existsSync').mockImplementation((p) => path.resolve(String(p)) === path.resolve(legacy) || realExists(p));
    const lines: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    });

    cfg.ensureStateDirectories();

    expect(lines.some((l) => l.includes('State root'))).toBe(true);
    expect(lines.filter((l) => l.includes('activity.db'))).toEqual([]);
  });
});
