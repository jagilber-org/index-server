/**
 * Bounded revision-history metrics (Epic #668 S10; design
 * specs/internal/design_668_revision_history.md §10.2, §11.2).
 *
 * Counts, bytes and durations only. Every counter has a fixed name, so no
 * metric is ever keyed by an id, actor or content (§11.2): a catalog of any
 * size has the same set of counters. They are kept here rather than in
 * features.ts, which reads runtime config when it loads: every storage module
 * imports this one, and must not inherit that.
 *
 * Counted on commit. A count raised inside a critical section is held until
 * that section returns. If it throws instead, a held capture becomes `failed`
 * and every other held count is dropped: a rolled-back capture, prune or purge
 * never shows as done. Counts raised outside any section apply at once.
 *
 * The sections are an owned SQLite BEGIN IMMEDIATE, whose ROLLBACK undoes
 * everything in it, and the JSON store writes that decide a noop before they
 * write. A JSON catalog lock is NOT a section: JSON has no rollback past a
 * journal's commit point, a prune's unlink or a purge, so a later throw under the
 * same lock (a lifecycle event append, say) must not turn a persisted capture
 * into `failed` (Morpheus gate on #817).
 */
/** Counts and bytes since process start; durations in ms. */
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

/** The events a write path reports; `count` and `bytes` go to the event's two counters. */
export type RevisionMetricEvent = 'captured' | 'noop' | 'pruned' | 'purged' | 'restored';

const C = {
  captured: 'revisions:captured', capturedBytes: 'revisions:capturedBytes',
  noop: 'revisions:noop', failed: 'revisions:failed',
  pruned: 'revisions:pruned', prunedBytes: 'revisions:prunedBytes',
  purged: 'revisions:purged', purgedBytes: 'revisions:purgedBytes',
  restored: 'revisions:restored', restoredBytes: 'revisions:restoredBytes',
  journalRecoveries: 'revisions:journalRecoveries', journalFindings: 'revisions:journalFindings',
  integrityRuns: 'revisions:integrityRuns', integrityFindings: 'revisions:integrityFindings',
  hardCap: 'revisions:hardCap',
  cleanupRuns: 'revisions:cleanupRuns', cleanupFailed: 'revisions:cleanupFailed', cleanupMs: 'revisions:cleanupMs',
} as const;

const BYTES: Partial<Record<RevisionMetricEvent, string>> = { captured: C.capturedBytes, pruned: C.prunedBytes, purged: C.purgedBytes, restored: C.restoredBytes };

const counts: Record<string, number> = {};
function add(name: string, by: number): void { if (by > 0) counts[name] = (counts[name] ?? 0) + by; }

function apply(event: RevisionMetricEvent, count: number, bytes: number): void {
  add(C[event], count);
  const b = BYTES[event];
  if (b) add(b, bytes);
}

interface Held { event: RevisionMetricEvent; count: number; bytes: number }
/** Counts raised inside the open section, or null when none is open. Sections are synchronous, so one is enough. */
let held: Held[] | null = null;

/**
 * Run `fn` as a critical section: counts raised inside it apply only if it
 * returns. Nested sections join the outermost one, which decides.
 * @param fn - The section body (synchronous).
 * @returns Whatever `fn` returns.
 */
export function inMetricsSection<T>(fn: () => T): T {
  if (held) return fn();
  const mine: Held[] = [];
  held = mine;
  try {
    const out = fn();
    held = null;
    for (const h of mine) apply(h.event, h.count, h.bytes);
    return out;
  } catch (err) {
    held = null;
    add(C.failed, mine.filter(h => h.event === 'captured').reduce((n, h) => n + h.count, 0));
    throw err;
  }
}

/**
 * Count `count` events of one kind, with their snapshot bytes. Held until the
 * open section returns, if one is open.
 */
export function noteRevisionMetric(event: RevisionMetricEvent, count = 1, bytes = 0): void {
  if (count <= 0) return;
  if (held) held.push({ event, count, bytes });
  else apply(event, count, bytes);
}

/** Count one capture attempt that threw. Never held: the attempt failed whatever the section does next. */
export function noteCaptureFailed(): void { add(C.failed, 1); }

/**
 * Run one step of a capture, counting a throw as a failed capture.
 * @param fn - The step (building or storing the revision).
 * @returns Whatever `fn` returns.
 */
export function captureAttempt<T>(fn: () => T): T {
  try { return fn(); } catch (err) { noteCaptureFailed(); throw err; }
}

/**
 * Count journal intents recovered (rolled forward or back) and the findings recovery
 * reported. Kept apart from integrity_verify's findings, so `integrity.findings`
 * is always something integrity_verify itself lists.
 */
export function noteJournalRecovery(recovered: number, findings: number): void {
  add(C.journalRecoveries, recovered);
  add(C.journalFindings, findings);
}

/** Count one id the hard cap pruned in a real pass (§10.2). */
export function noteHardCap(): void { add(C.hardCap, 1); }

/** Count one integrity_verify run and its findings. */
export function noteIntegrityRun(findings: number): void {
  add(C.integrityRuns, 1);
  add(C.integrityFindings, findings);
}

let cleanupLastMs: number | null = null;
let cleanupMaxMs = 0;

/** Record one scheduled retention pass, failed or not, and its duration. */
export function noteCleanupPass(durationMs: number, ok: boolean): void {
  const ms = Math.max(0, Math.round(durationMs));
  add(C.cleanupRuns, 1);
  if (!ok) add(C.cleanupFailed, 1);
  add(C.cleanupMs, ms);
  cleanupLastMs = ms;
  cleanupMaxMs = Math.max(cleanupMaxMs, ms);
}

/**
 * The revision metrics now (metrics_snapshot `revisions`, GET /api/metrics).
 * @returns Counts, bytes and durations; the same keys whatever the catalog holds.
 */
export function getRevisionMetrics(): RevisionMetrics {
  const v = (name: string): number => counts[name] ?? 0;
  return {
    captured: { count: v(C.captured), bytes: v(C.capturedBytes) },
    noop: { count: v(C.noop) },
    failed: { count: v(C.failed) },
    pruned: { count: v(C.pruned), bytes: v(C.prunedBytes) },
    purged: { count: v(C.purged), bytes: v(C.purgedBytes) },
    restored: { count: v(C.restored), bytes: v(C.restoredBytes) },
    journalRecoveries: { count: v(C.journalRecoveries), findings: v(C.journalFindings) },
    integrity: { runs: v(C.integrityRuns), findings: v(C.integrityFindings) },
    hardCapped: { count: v(C.hardCap) },
    cleanup: { runs: v(C.cleanupRuns), failed: v(C.cleanupFailed), totalMs: v(C.cleanupMs), maxMs: cleanupMaxMs, lastMs: cleanupLastMs },
  };
}
