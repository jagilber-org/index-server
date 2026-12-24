/**
 * The hard cap at capture time, and the anchored prefix prune it shares with
 * the retention pass (Epic #668 S12 R-A; design §10.2, §11.2).
 *
 * Invariant (Morpheus R-A 1): when a capturing write returns, the id keeps at
 * most `hardCapPerEntry` revisions. A crash between the capture and its prune
 * can leave cap + 1 until the next capture or pass.
 *
 * The capture paths (jsonRevisionJournal.ts, sqliteRevisionStore.ts) import
 * this module, so it must not import features.ts, which reads runtime config
 * when it loads (the reason S10's counters live in revisionMetrics.ts,
 * 4699b7ae); the `revisions:hardCap` process counter comes from
 * processCounters.ts, which reads none.
 */
import { randomUUID } from 'crypto';
import { getRuntimeConfig } from '../../config/runtimeConfig.js';
import { logAudit } from '../auditLog.js';
import { log } from '../logger.js';
import { incrementCounter } from '../processCounters.js';
import { noteHardCap, noteRevisionMetric } from './revisionMetrics.js';
import type { RevisionAccess, RevisionSummary } from './revisionTypes.js';

/**
 * Prune `prefix` (oldest first, non-empty): append the `pruned {through,
 * lastPrunedHash}` anchor unless `skipAnchor`, then delete through its last
 * revision, raising the high-water record (§5.1). Call inside the id's
 * section. JSON journals the two (S12 B6); otherwise they run in order inside
 * the section (SQLite: one transaction).
 * @returns Revisions deleted.
 */
export function prunePrefixAnchored(access: RevisionAccess, id: string, prefix: readonly RevisionSummary[], skipAnchor: boolean, nowMs: number): number {
  const last = prefix[prefix.length - 1];
  const anchor = skipAnchor ? null : { id, ts: new Date(nowMs).toISOString(), kind: 'pruned' as const, revision: last.revision,
    opId: `prune-${randomUUID()}`, actor: null, detail: { through: last.revision, lastPrunedHash: last.snapshotHash } };
  let deleted: number;
  if (access.prunePrefix) deleted = access.prunePrefix(id, last.revision, anchor);
  else {
    if (anchor) access.history.appendEvent(anchor);
    deleted = access.history.pruneThrough(id, last.revision);
  }
  noteRevisionMetric('pruned', deleted, prefix.reduce((n, s) => n + s.snapshotBytes, 0)); // Epic #668 S10, in the id's section
  return deleted;
}

/**
 * One WARN line and one content-free `revision_hard_cap` audit row for a cap
 * prune (§10.2; log('WARN'), never logWarn: stack budget), and the S10
 * `hardCapped` metric.
 */
export function hardCapNotice(id: string, kept: number, cap: number, prefix: readonly RevisionSummary[]): void {
  const first = prefix[0].revision, last = prefix[prefix.length - 1].revision;
  log('WARN', `[revisions] "${id}" kept ${kept} revisions, over the hard cap of ${cap}: pruned ${first}..${last} inside the retention window. Raise INDEX_SERVER_REVISION_HARD_CAP_PER_ENTRY to keep more.`);
  logAudit('revision_hard_cap', id, { kept, hardCap: cap, pruned: [first, last], count: prefix.length });
  noteHardCap();
}

/**
 * `<catalog>|<id>` keys whose capture-time cap prune has warned and audited
 * since the last real pass (R-A 3). Keyed by catalog too: one process can
 * serve more than one, and the same id in another catalog is another entry.
 */
const noticed = new Set<string>();

/** A real retention pass starts a new interval: capture-time cap prunes warn again (R-A 3). */
export function resetCaptureCapNotices(): void { noticed.clear(); }

/**
 * Hold an id to the hard cap right after a capture (R-A 2): prune its oldest
 * revisions down to the cap through {@link prunePrefixAnchored}, pins included
 * (§10.4). Call inside the id's section, after the capture. The first cap
 * prune of an id per process per pass interval logs one WARN and writes one
 * audit row (R-A 3); `revisions:hardCap` counts every revision it prunes. Never throws: the
 * capture has committed, and a missed prune is the next capture's or pass's.
 * @param catalog - Names the catalog (JSON: its dir; SQLite: its DB file), read only when the cap prunes.
 * @returns Revisions pruned.
 */
export function capAfterCapture(access: RevisionAccess, id: string, catalog: () => string): number {
  try {
    const cap = getRuntimeConfig().revision.hardCapPerEntry;
    const nums = access.history.revisionNumbers(id); // names only on JSON; the snapshots below are the prefix's
    if (nums.length <= cap) return 0;
    const prefix: RevisionSummary[] = [];
    for (const n of nums.slice(0, nums.length - cap)) {
      const r = access.history.get(id, n);
      if (!r) break; // prefix-only: stop at a revision that is not there
      const { snapshot: _snapshot, ...summary } = r;
      prefix.push(summary);
    }
    if (!prefix.length) return 0;
    const newest = access.history.newestEvent(id, 'pruned'); // the tail, not the whole timeline (R-A(4) ruling 3)
    const deleted = prunePrefixAnchored(access, id, prefix, newest?.detail?.through === prefix[prefix.length - 1].revision, Date.now());
    incrementCounter('revisions:hardCap', deleted); // R-A 3: every pruned revision, WARN or not
    const key = `${catalog()}|${id}`;
    if (!noticed.has(key)) { noticed.add(key); hardCapNotice(id, nums.length, cap, prefix); }
    return deleted;
  } catch (err) {
    log('WARN', `[revisions] capture-time hard cap for "${id}" failed: ${err instanceof Error ? err.message : String(err)}. The next capture or pass retries.`);
    return 0;
  }
}
