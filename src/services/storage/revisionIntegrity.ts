/**
 * Revision history integrity (Epic #668 S9; design §5.1, §5.2, §7, §8.3, §10,
 * §14 S9; Morpheus rulings R1-R5, R8 on #813).
 *
 * integrity_verify reports this as its own `revisions` section, with its own
 * digest. History never feeds integrity_verify's `hash`, `issues` or
 * `issueCount` (records only) or the governance hash.
 *
 * Findings, one per (kind, id, revision):
 *  undeclared_gap          {id, from, to}         a hole no capture gap and no prune anchor explains
 *  snapshot_hash_mismatch  {id, revision}         snapshotHash or sourceHash does not recompute
 *  chain_break             {id, revision}         prevHash is not the STORED snapshotHash of the
 *                                                 previous kept revision (or the anchor's hash)
 *  unreadable_revision     {id, revision}         the revision cannot be read; never thrown, and
 *                                                 the next revision is not chain-checked against it
 *  orphan                  {id}                   history with no active record, no archived record
 *                                                 and no high-water record; the id's only finding
 *  high_water_behind       {id, highWater, newest} max(high-water record, active, archived) is below
 *                                                 the newest kept revision: a re-add would collide
 *  duplicate_op_id         {opId, ids, holders}   one opId on more than one revision, within one id
 *                                                 or across ids (JSON enforces it only per id, §5.2)
 *  current_inconsistent    {id, revision}         a kept revision at or above the current record's
 *                                                 contentRevision (active, else archived; R5)
 *  invalid_gap             {id, revision, from, to} a declared gap that is not exactly the hole it
 *                                                 sits on (from > to, over a kept revision, or not
 *                                                 starting where the hole does; S12 R-C). Not listed
 *                                                 in `declaredGaps`; a jump under it is also undeclared_gap
 *
 * A valid capture gap (§8.3) is information, listed in `declaredGaps`. The NEWEST
 * `pruned` event explains a pruned prefix (R3) when through + 1 is the oldest
 * kept revision or its gap.from, and its lastPrunedHash is that revision's
 * prevHash. A chain that restarted from nothing (oldest prevHash null, gap
 * from 1) needs no anchor. The span from the newest kept revision to the current record is
 * never a gap: transitions into current renumber without capture (§5.1).
 *
 * {@link checkIdHistory} is the one per-id checker: integrity_verify runs it
 * over the catalog, and history import (revisionExchange.ts) over each item.
 *
 * The digest (R1) is the sha256 hex of the canonical JSON of every id with
 * history or events, sorted by id: `{ id, revisions: [{ revision, opId,
 * capturedAt, snapshotHash, prevHash, gap }], events: [{ kind, ts, revision,
 * opId, actor, detail }] }`, revisions ascending, events in seq order. It
 * leaves out seq and snapshotBytes, which a store assigns, and the high-water
 * record, which the backends raise at different times (§5.1), so the same
 * history has the same digest on either backend.
 */
import crypto from 'crypto';
import path from 'path';
import { getRuntimeConfig } from '../../config/runtimeConfig.js';
import { computeBodyIntegrityHash } from '../bodyHash.js';
import { log } from '../logger.js';
import { canonicalJson, revisionOf } from './contentRevision.js';
import { snapshotHashOf } from './revisionRecord.js';
import { noteIntegrityRun } from './revisionMetrics.js';
import { sqliteDbPath } from './storeHandles.js';
import type { IRevisionStore, RevisionEvent, RevisionRecord } from './revisionTypes.js';
import type { IInstructionStore } from './types.js';

export type IntegrityFindingKind =
  | 'undeclared_gap' | 'snapshot_hash_mismatch' | 'chain_break' | 'unreadable_revision' | 'orphan'
  | 'high_water_behind' | 'duplicate_op_id' | 'current_inconsistent' | 'invalid_gap';

export interface IntegrityFinding {
  kind: IntegrityFindingKind;
  /** Absent on duplicate_op_id, which names `ids` and `holders`. */
  id?: string;
  revision?: number;
  from?: number;
  to?: number;
  highWater?: number;
  newest?: number;
  opId?: string;
  ids?: string[];
  holders?: Array<{ id: string; revision: number }>;
}

export interface DeclaredGap { id: string; from: number; to: number }

export interface RevisionIntegrityReport {
  digest: string;
  findings: IntegrityFinding[];
  declaredGaps: DeclaredGap[];
}

/** The fields of an event the checker and the digest read. */
export type CheckedEvent = Pick<RevisionEvent, 'kind' | 'ts' | 'revision' | 'opId' | 'actor' | 'detail'>;

/** One id's history and record facts, as {@link checkIdHistory} takes them. */
export interface IdHistory {
  id: string;
  /** Readable kept revisions, oldest first. */
  records: RevisionRecord[];
  /** Kept revision numbers that could not be read. */
  unreadable: number[];
  /** Events in seq order. */
  events: CheckedEvent[];
  /** contentRevision of the active record, or null. */
  active: number | null;
  /** contentRevision of the archived record, or null. */
  archived: number | null;
  /** The high-water RECORD (0 when there is none), not the derived mark. */
  highWater: number;
}

/**
 * An id's kept revisions with their snapshots, oldest first; an unreadable one
 * throws (export and migration report it on the id).
 */
export function keptRecords(history: IRevisionStore, id: string): RevisionRecord[] {
  return history.revisionNumbers(id).map(n => {
    const r = history.get(id, n);
    if (!r) throw new Error(`revision ${n} of "${id}" cannot be read`);
    return r;
  });
}

/** Whether snapshotHash and sourceHash recompute from the snapshot (#684: never trusted as stored). */
export function recordHashesVerify(r: RevisionRecord): boolean {
  if (!r.snapshot || typeof r.snapshot !== 'object') return false;
  const body = typeof r.snapshot.body === 'string' ? r.snapshot.body : '';
  return snapshotHashOf(r.snapshot) === r.snapshotHash && computeBodyIntegrityHash(body) === r.sourceHash;
}

/** The newest `pruned` event's anchor, or null (R3). */
function newestAnchor(events: readonly CheckedEvent[]): { through: number; lastPrunedHash: unknown } | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.kind !== 'pruned') continue;
    const through = e.detail?.through;
    return typeof through === 'number' ? { through, lastPrunedHash: e.detail?.lastPrunedHash } : null;
  }
  return null;
}

/**
 * Every finding about one id except duplicate_op_id across ids (see
 * {@link duplicateFindings}), and its declared gaps.
 */
export function checkIdHistory(h: IdHistory): { findings: IntegrityFinding[]; declaredGaps: DeclaredGap[] } {
  const { id } = h;
  const findings: IntegrityFinding[] = [];
  const declaredGaps: DeclaredGap[] = [];
  if (!h.records.length && !h.unreadable.length && !h.events.length) return { findings, declaredGaps };
  if (h.active === null && h.archived === null && h.highWater === 0) return { findings: [{ kind: 'orphan', id }], declaredGaps };
  const unreadable = new Set(h.unreadable);
  const byNumber = new Map(h.records.map(r => [r.revision, r] as const));
  const numbers = [...new Set([...byNumber.keys(), ...unreadable])].sort((a, z) => a - z);
  const oldest = byNumber.get(numbers[0]);
  // A capture with no kept history starts a new chain (prevHash null, gap from 1: revisionRecord.ts), so the
  // anchor of a prefix pruned to nothing before it explains nothing (a tombstone age-pruned, then re-added).
  const restarted = oldest !== undefined && oldest.prevHash === null && oldest.gap?.from === 1;
  const anchor = restarted ? null : newestAnchor(h.events);
  const current = h.active ?? h.archived; // R5: the active record; the archived one only when there is no active
  for (let i = 0; i < numbers.length; i++) {
    const n = numbers[i];
    if (unreadable.has(n)) { findings.push({ kind: 'unreadable_revision', id, revision: n }); continue; }
    const r = byNumber.get(n)!;
    const prevNumber = i > 0 ? numbers[i - 1] : null;
    const start = prevNumber !== null ? prevNumber + 1 : anchor ? anchor.through + 1 : 1;
    // R-C (S12): a declared gap is valid only when it is exactly the hole it sits on (§8.3's writer rule).
    const validGap = !!r.gap && n > start && r.gap.from === start && r.gap.to === n - 1;
    if (r.gap && validGap) declaredGaps.push({ id, from: r.gap.from, to: r.gap.to });
    else if (r.gap) findings.push({ kind: 'invalid_gap', id, revision: n, from: r.gap.from, to: r.gap.to });
    if (n > start && !validGap) findings.push({ kind: 'undeclared_gap', id, from: start, to: n - 1 });
    if (!recordHashesVerify(r)) findings.push({ kind: 'snapshot_hash_mismatch', id, revision: n });
    // Chain to the STORED hash of the previous kept revision; nothing is checked against an unreadable one.
    if (prevNumber === null || !unreadable.has(prevNumber)) {
      const expected = prevNumber !== null ? byNumber.get(prevNumber)!.snapshotHash : anchor ? anchor.lastPrunedHash : null;
      if (r.prevHash !== expected) findings.push({ kind: 'chain_break', id, revision: n });
    }
    if (current !== null && n >= current) findings.push({ kind: 'current_inconsistent', id, revision: n });
  }
  const newest = numbers[numbers.length - 1];
  const mark = Math.max(h.highWater, h.active ?? 0, h.archived ?? 0);
  if (newest !== undefined && mark < newest) findings.push({ kind: 'high_water_behind', id, highWater: mark, newest });
  return { findings, declaredGaps };
}

/**
 * duplicate_op_id findings over a set of revisions: one per opId held by
 * more than one revision, within one id or across ids.
 */
export function duplicateFindings(held: ReadonlyArray<{ id: string; revision: number; opId: string }>): IntegrityFinding[] {
  const byOp = new Map<string, Array<{ id: string; revision: number }>>();
  for (const h of held) byOp.set(h.opId, [...(byOp.get(h.opId) ?? []), { id: h.id, revision: h.revision }]);
  const out: IntegrityFinding[] = [];
  for (const [opId, holders] of byOp) {
    if (holders.length < 2) continue;
    holders.sort((a, z) => (a.id < z.id ? -1 : a.id > z.id ? 1 : a.revision - z.revision));
    out.push({ kind: 'duplicate_op_id', opId, ids: [...new Set(holders.map(x => x.id))], holders });
  }
  return out;
}

/** R1 order: by id (a duplicate's first id), then revision, then kind. */
export function sortFindings(findings: IntegrityFinding[]): IntegrityFinding[] {
  const idOf = (f: IntegrityFinding): string => f.id ?? f.ids?.[0] ?? '';
  const revOf = (f: IntegrityFinding): number => f.revision ?? f.from ?? f.newest ?? f.holders?.[0]?.revision ?? 0;
  return findings.sort((a, z) => (idOf(a) < idOf(z) ? -1 : idOf(a) > idOf(z) ? 1 : revOf(a) - revOf(z) || (a.kind < z.kind ? -1 : a.kind > z.kind ? 1 : 0)));
}

/** Read one id's history from the catalog; an unreadable revision is recorded, never thrown. */
function readIdHistory(store: IInstructionStore, id: string): IdHistory {
  const access = store.revisionAccess();
  const records: RevisionRecord[] = [];
  const unreadable: number[] = [];
  for (const n of access.history.revisionNumbers(id)) {
    let r: RevisionRecord | null = null;
    try { r = access.history.get(id, n); } catch { /* reported below */ }
    if (r) records.push(r); else unreadable.push(n);
  }
  let events: RevisionEvent[] = [];
  try { events = access.history.listEvents(id); } catch (err) {
    log('WARN', `[integrity] events of an id could not be read: ${err instanceof Error ? err.message : String(err)}`);
  }
  const active = store.get(id);
  const archived = store.getArchived(id);
  return { id, records, unreadable, events, active: active ? revisionOf(active) : null, archived: archived ? revisionOf(archived) : null, highWater: access.highWater(id) };
}

/**
 * Check every id's history in `store` and compute the digest. Reads only, and
 * writes nothing to the catalog (it runs under INDEX_SERVER_MUTATION=0).
 * @param store - The catalog store.
 * @param dir - The instructions dir `store` serves, to key the last run (R8).
 */
export function verifyRevisionIntegrity(store: IInstructionStore, dir: string): RevisionIntegrityReport {
  const findings: IntegrityFinding[] = [];
  const declaredGaps: DeclaredGap[] = [];
  const held: Array<{ id: string; revision: number; opId: string }> = [];
  const digestItems: unknown[] = [];
  for (const id of [...store.revisionAccess().history.ids()].sort()) {
    const h = readIdHistory(store, id);
    const checked = checkIdHistory(h);
    findings.push(...checked.findings);
    declaredGaps.push(...checked.declaredGaps);
    for (const r of h.records) held.push({ id, revision: r.revision, opId: r.opId });
    const revisions = [
      ...h.records.map(r => ({ revision: r.revision, opId: r.opId, capturedAt: r.capturedAt, snapshotHash: r.snapshotHash, prevHash: r.prevHash, gap: r.gap })),
      ...h.unreadable.map(revision => ({ revision, unreadable: true })),
    ].sort((a, z) => a.revision - z.revision);
    const events = h.events.map(e => ({ kind: e.kind, ts: e.ts, revision: e.revision, opId: e.opId, actor: e.actor, detail: e.detail }));
    digestItems.push({ id, revisions, events });
  }
  findings.push(...duplicateFindings(held));
  sortFindings(findings);
  lastRuns.set(catalogKey(dir), { lastRun: new Date().toISOString(), findings: findings.length });
  noteIntegrityRun(findings.length); // Epic #668 S10
  return { digest: crypto.createHash('sha256').update(canonicalJson(digestItems), 'utf8').digest('hex'), findings, declaredGaps };
}

// ── the last run, for revisionStatus (R8: process-local, keyed by catalog) ──

const lastRuns = new Map<string, { lastRun: string; findings: number }>();

/** History lives in the instructions dir (JSON) or the catalog DB (SQLite). */
function catalogKey(dir: string): string {
  return getRuntimeConfig().storage?.backend === 'sqlite' ? `sqlite|${path.resolve(sqliteDbPath())}` : `json|${path.resolve(dir)}`;
}

/**
 * The last integrity_verify run over the catalog at `dir`, in this process.
 * @returns `{ lastRun: ISO, findings: <count> }`, or nulls before the first run.
 */
export function lastRevisionIntegrityRun(dir: string): { lastRun: string | null; findings: number | null } {
  return lastRuns.get(catalogKey(dir)) ?? { lastRun: null, findings: null };
}
