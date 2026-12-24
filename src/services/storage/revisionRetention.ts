/**
 * Revision retention engine and scheduler (Epic #668 S8; design
 * specs/internal/design_668_revision_history.md §3, §5.1, §8.3, §10).
 *
 * Policy, per id, from runtime config (`revision.*`):
 *  - a historical revision is pruned only when it is BOTH older than
 *    retentionDays (strict: exactly retentionDays old is kept) AND outside the
 *    newest maxPerEntry KEPT revisions. The current record is not a revision and
 *    never counts. Tombstoned ids (no current, no archived record) are age-only;
 *  - pruning is prefix-only: the longest run of oldest eligible revisions, so a
 *    young revision from a skewed clock, or a pin, stops it (§10.1, §10.4);
 *  - more than hardCapPerEntry kept revisions are pruned oldest-first down to the
 *    cap even inside the window and even past a pin, with one log('WARN') (never
 *    logWarn: stack budget) and one content-free audit row per id per pass (§10.2).
 *    A capture holds its id to the cap before it returns (revisionHardCap.ts, S12 R-A);
 *  - events are pruned by age alone except the newest `pruned` anchor; once an id
 *    has no revisions and no record, its events follow them out (§10.5).
 *
 * Every write for an id runs in that id's critical section (RevisionAccess,
 * design §5.2): an id with work is re-planned inside it, and a quiet id takes
 * no lock at all. A real prune first appends
 * the `pruned {through, lastPrunedHash}` anchor, then deletes oldest-first,
 * never leaving a pruned prefix without one. On JSON the two are journaled
 * (S12 B6): a crash between them is finished by recovery, where it used to
 * leave an anchor over revisions still on disk. Deleting history never lowers the high-water
 * record (§5.1): pruneThrough raises it, and so does deleting the events that
 * were the last evidence of a revision.
 */
import { getRuntimeConfig } from '../../config/runtimeConfig.js';
import { incrementCounter } from '../features.js';
import { log } from '../logger.js';
import { isCatalogReady } from './catalogPreparation.js';
import { hardCapNotice, prunePrefixAnchored, resetCaptureCapNotices } from './revisionHardCap.js';
import { noteCleanupPass } from './revisionMetrics.js';
import type { RevisionAccess, RevisionEvent, RevisionSummary } from './revisionTypes.js';
import type { IInstructionStore } from './types.js';

const DAY_MS = 86_400_000;

/** An id's pruned prefix, `[first, last]` inclusive (design §9 `revisions: [a..b]`). */
export interface PrunedRange { id: string; revisions: [number, number] }

/** What a pass pruned, or with dryRun what it would prune. Lists are sorted by id. */
export interface PruneReport {
  dryRun: boolean;
  /** Dry run only: exactly what a real run with the same inputs would prune. */
  wouldPrune?: PrunedRange[];
  /** Real run only: what was deleted. */
  pruned?: PrunedRange[];
  /** Ids the hard cap pruned (or would prune) this pass. */
  hardCapped: string[];
}

/** Options for {@link pruneRevisions}. */
export interface PruneOptions {
  /** Required, no default (design §9). */
  dryRun: boolean;
  /** Restrict the pass to one id; no other id is read or touched. */
  id?: string;
  /** Clock, ms since epoch. Default Date.now. */
  now?: () => number;
  /** Pin seam (§10.4); default {@link unpinned}. A pinned revision stops the window's prefix, never the hard cap's. */
  unpinned?: (id: string, revision: number) => boolean;
  /**
   * Explicit prune (Epic #668 S7 `pruneRevisions`, Morpheus D7): keep only the newest N kept revisions.
   * Replaces the count floor (tombstones included) and drops the age test.
   */
  keepLatest?: number;
  /**
   * Explicit prune (S7, D7): prune revisions captured strictly before this time, ms since epoch. Replaces
   * the age test and keeps the floor. With keepLatest, a revision goes only when it matches both.
   */
  beforeMs?: number;
}

/** The last scheduled pass (§9 `revisionStatus.lastCleanup`). */
export interface RetentionPassRecord { at: string; durationMs: number; pruned: number }

/**
 * The MVP pin seam (§10.4): there are no pins, so every revision is unpinned.
 * Any future pin must still lose to every purge and to the hard cap.
 */
export function unpinned(_id: string, _revision: number): boolean { return true; }

interface Policy { floor: number; maxAgeMs: number; cap: number }

/** The S7 overrides of one pass (D7); an empty object is S8's policy pass. */
type Overrides = Pick<PruneOptions, 'keepLatest' | 'beforeMs'>;

interface IdPlan {
  /** Prunable prefix, oldest first; empty when nothing goes. */
  prefix: RevisionSummary[];
  /** The cap, not the window, set the prefix's end. */
  capped: boolean;
  /** Kept revisions before the pass. */
  kept: number;
  /** No revision and no record left afterwards: every event goes too. */
  vacated: boolean;
  /** The newest `pruned` anchor already records this prefix (a resumed pass). */
  anchorDone: boolean;
  /** Events deleted by the pass. */
  expiredEvents: RevisionEvent[];
}

function policyOf(): Policy {
  const r = getRuntimeConfig().revision;
  return { floor: r.maxPerEntry, maxAgeMs: r.retentionDays * DAY_MS, cap: r.hardCapPerEntry };
}

/** Strictly older than the window. An unparseable time is never old: it stops the prefix. */
const isOld = (iso: string, nowMs: number, maxAgeMs: number): boolean => nowMs - Date.parse(iso) > maxAgeMs;

/** Whether a revision passes the time test: `before` when given (strict; unparseable never), none with keepLatest alone, else the window. */
function timeEligible(iso: string, nowMs: number, policy: Policy, over: Overrides): boolean {
  if (over.beforeMs !== undefined) return Date.parse(iso) < over.beforeMs;
  return over.keepLatest !== undefined || isOld(iso, nowMs, policy.maxAgeMs);
}

function planFor(access: RevisionAccess, id: string, nowMs: number, policy: Policy, isUnpinned: (id: string, rev: number) => boolean, over: Overrides = {}): IdPlan {
  const revs = access.history.list(id).items.reverse(); // oldest first
  const live = access.hasRecord(id);
  const floor = over.keepLatest ?? (live ? policy.floor : 0); // §10.3: tombstones are age-only
  let k = 0;
  while (k < revs.length - floor && isUnpinned(id, revs[k].revision) && timeEligible(revs[k].capturedAt, nowMs, policy, over)) k++;
  // The cap ignores pins (§10.4): a pin may hold a revision past the window, never past the cap.
  let capped = false;
  while (revs.length - k > policy.cap) { k++; capped = true; }

  const prefix = revs.slice(0, k);
  const vacated = !live && k === revs.length;
  const events = access.history.listEvents(id);
  const anchors = events.filter(e => e.kind === 'pruned');
  const newestAnchor = anchors.length ? anchors[anchors.length - 1] : null;
  const through = prefix.length ? prefix[prefix.length - 1].revision : null;
  const anchorDone = through !== null && newestAnchor?.detail?.through === through;
  // The newest anchor is exempt (§10.5) unless this pass appends a newer one.
  const exempt = through !== null && !anchorDone ? null : newestAnchor?.seq ?? null;
  const expiredEvents = vacated ? events : events.filter(e => e.seq !== exempt && isOld(e.ts, nowMs, policy.maxAgeMs));
  return { prefix, capped, kept: revs.length, vacated, anchorDone, expiredEvents };
}

/** The highest revision an event names, as `revision` or as an anchor's `through`. */
function evidenceOf(e: RevisionEvent): number {
  const through = e.detail?.through;
  return Math.max(e.revision ?? 0, typeof through === 'number' ? through : 0);
}

function applyPlan(access: RevisionAccess, id: string, plan: IdPlan, nowMs: number): number {
  const { history } = access;
  let deleted = 0;
  // The anchor, then the deletes, raising the high-water record (§5.1); journaled on JSON (S12 B6).
  if (plan.prefix.length) deleted = prunePrefixAnchored(access, id, plan.prefix, plan.vacated || plan.anchorDone, nowMs);
  if (plan.expiredEvents.length) {
    const evidence = Math.max(0, ...plan.expiredEvents.map(evidenceOf));
    if (evidence > 0) access.raiseHighWater(id, evidence);
    history.deleteEvents(id, plan.expiredEvents.map(e => e.seq));
  }
  return deleted;
}

function rangeOf(id: string, plan: IdPlan): PrunedRange {
  return { id, revisions: [plan.prefix[0].revision, plan.prefix[plan.prefix.length - 1].revision] };
}

function warnHardCap(id: string, plan: IdPlan, policy: Policy): void {
  hardCapNotice(id, plan.kept, policy.cap, plan.prefix);
  incrementCounter('revisions:hardCap', plan.prefix.length); // S8 process counter: pruned revisions, as at capture (S12 R-A(3a))
}

function runPass(store: IInstructionStore, opts: PruneOptions): { report: PruneReport; deleted: number } {
  if (!opts.dryRun) resetCaptureCapNotices(); // S12 R-A 3: a new interval for capture-time cap notices
  const access = store.revisionAccess();
  const nowMs = (opts.now ?? Date.now)();
  const isUnpinned = opts.unpinned ?? unpinned;
  const policy = policyOf();
  const over: Overrides = { keepLatest: opts.keepLatest, beforeMs: opts.beforeMs };
  const ids = opts.id !== undefined ? [opts.id] : access.history.ids();
  const ranges: PrunedRange[] = [];
  const hardCapped: string[] = [];
  let deleted = 0;
  for (const id of [...ids].sort()) {
    let plan = planFor(access, id, nowMs, policy, isUnpinned, over);
    // An id with work is re-planned and applied inside its critical section; a quiet id takes no lock.
    if (!opts.dryRun && (plan.prefix.length || plan.expiredEvents.length)) {
      plan = access.inIdSection(id, () => {
        const locked = planFor(access, id, nowMs, policy, isUnpinned, over);
        deleted += applyPlan(access, id, locked, nowMs);
        return locked;
      });
    }
    if (!plan.prefix.length) continue;
    ranges.push(rangeOf(id, plan));
    if (plan.capped) {
      hardCapped.push(id);
      if (!opts.dryRun) warnHardCap(id, plan, policy);
    }
  }
  const report: PruneReport = opts.dryRun ? { dryRun: true, wouldPrune: ranges, hardCapped } : { dryRun: false, pruned: ranges, hardCapped };
  return { report, deleted };
}

/**
 * Apply the retention policy to one id or the whole catalog (§10). Idempotent:
 * a second real pass with the same clock prunes nothing and appends nothing.
 * This is the only prune path: S7's explicit `pruneRevisions` calls it with
 * its keepLatest / before overrides.
 * @param store - Instruction store whose history is pruned.
 * @param opts - dryRun (required), id scope, clock, pin seam and S7 overrides.
 * @returns What was (or would be) pruned, and which ids the hard cap bound.
 */
export function pruneRevisions(store: IInstructionStore, opts: PruneOptions): PruneReport {
  return runPass(store, opts).report;
}

let lastCleanup: RetentionPassRecord | null = null;

/** The last scheduled pass in this process, or null before the first (§9 `revisionStatus`). */
export function lastRevisionCleanup(): RetentionPassRecord | null { return lastCleanup; }

/**
 * Start the retention scheduler (§10.6): one pass shortly after start, then
 * every `revision.cleanupIntervalMs`, with capture on or off (§8.3). Never under
 * INDEX_SERVER_MUTATION=0. A failed pass is logged and the schedule continues.
 * @param store - The store, or a getter resolved on each pass (the server's
 *   catalog handle can be closed and reopened between passes).
 * @param opts - Injectable clock.
 * @returns A handle whose stop() clears every timer, or null under MUTATION=0.
 */
export function startRevisionRetention(
  store: IInstructionStore | (() => IInstructionStore),
  opts: { now?: () => number } = {},
): { stop(): void } | null {
  const cfg = getRuntimeConfig();
  if (cfg.mutation?.enabled === false) return null;
  const now = opts.now ?? Date.now;
  let stopped = false;
  const pass = (): void => {
    // #867 round 3: not before the catalog is prepared; look again shortly instead of failing.
    if (stopped) return;
    if (!isCatalogReady()) { setTimeout(pass, 5_000).unref?.(); return; }
    const started = Date.now();
    try {
      const target = typeof store === 'function' ? store() : store;
      const { report, deleted } = runPass(target, { dryRun: false, now });
      lastCleanup = { at: new Date(now()).toISOString(), durationMs: Date.now() - started, pruned: deleted };
      noteCleanupPass(lastCleanup.durationMs, true); // Epic #668 S10
      if (deleted) log('INFO', `[revisions] retention pass pruned ${deleted} revision(s) across ${report.pruned?.length ?? 0} id(s)`);
    } catch (err) {
      noteCleanupPass(Date.now() - started, false);
      log('WARN', `[revisions] retention pass failed: ${err instanceof Error ? err.message : String(err)}. It retries on the next interval.`);
    }
  };
  const first = setTimeout(pass, 0);
  const every = setInterval(pass, cfg.revision.cleanupIntervalMs);
  first.unref?.();
  every.unref?.();
  return { stop: () => { stopped = true; clearTimeout(first); clearInterval(every); } };
}
