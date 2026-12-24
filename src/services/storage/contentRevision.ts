/**
 * contentRevision: the per-entry compare-and-swap token (#682, Epic #668 S1).
 *
 * Every active row carries an integer `contentRevision` >= 1. Only the store
 * assigns it, inside the same critical section as the write (sqlite: BEGIN
 * IMMEDIATE, see sqliteCasWrite.ts; JSON: a per-id lock file, see
 * jsonCasWrite.ts). It moves by exactly one when the canonical content
 * projection below changes. A no-op or telemetry-only write keeps it.
 *
 * Callers pass `expectedRevision` to refuse a write when another writer moved
 * the row since they read it (PreconditionFailedError). A contentRevision on
 * the caller's entry is ignored: import/export payloads carry the source
 * catalog's number, which means nothing here.
 *
 * Revision history (S3/S4) stores projectSnapshot() of the same table, so it
 * is deliberately an explicit per-field classification rather than "every
 * field except".
 */
import crypto from 'crypto';
import type { InstructionEntry } from '../../models/instruction.js';
import type { WriteOutcome } from './types.js';
import type { RevisionSnapshot } from './revisionTypes.js';

/**
 * The five field classes of design §4.1 (Epic #668 S2 widened S1's binary
 * content/excluded table to these, Trinity A6):
 *  - key: the id; in every snapshot, never compared (equal on both sides);
 *  - content: in the snapshot and in the projection hash, so a change bumps
 *    contentRevision and (with capture on) creates a revision;
 *  - snapshot: stored with every revision but never creating one by itself;
 *  - lifecycle: archive state, recorded as timeline events, not snapshotted;
 *  - telemetry: usage and signals, never captured.
 */
export const FIELD_CLASSES = ['key', 'content', 'snapshot', 'lifecycle', 'telemetry'] as const;
export type FieldClass = (typeof FIELD_CLASSES)[number];

/**
 * Classification of every persisted instruction field: the ONE canonical
 * field table. Typed as a total Record so adding a field to InstructionEntry
 * without classifying it here fails the build; contentFieldClassGuard.spec.ts
 * fails CI when the JSON schema and this table disagree (design §4.3).
 */
export const CONTENT_FIELD_CLASS: Readonly<Record<keyof InstructionEntry, FieldClass>> = {
  id: 'key',
  title: 'content', body: 'content', rationale: 'content',
  priority: 'content', audience: 'content', requirement: 'content',
  categories: 'content', primaryCategory: 'content', contentType: 'content',
  deprecatedBy: 'content', supersedes: 'content',
  version: 'content', status: 'content', owner: 'content', priorityTier: 'content', classification: 'content',
  lastReviewedAt: 'content', nextReviewDue: 'content', reviewIntervalDays: 'content',
  changeLog: 'content', riskScore: 'content', semanticSummary: 'content', links: 'content', extensions: 'content',
  workspaceId: 'content', userId: 'content', teamIds: 'content',
  createdByAgent: 'content', sourceWorkspace: 'content',
  // Derived or write stamps: sourceHash is recomputed from body (#684);
  // updatedAt moves on every write, so including it would bump every write.
  // createdAt is a server-managed snapshot field, not content (#793 T4a).
  sourceHash: 'snapshot', schemaVersion: 'snapshot', contentRevision: 'snapshot', updatedAt: 'snapshot', createdAt: 'snapshot',
  // Usage telemetry: excluded from snapshots too (backend parity, free-text
  // signal comments, read-driven churn; design §4.2).
  usageCount: 'telemetry', retrievedCount: 'telemetry', appliedCount: 'telemetry', firstSeenTs: 'telemetry',
  lastUsedAt: 'telemetry', lastRetrievedAt: 'telemetry', lastAppliedAt: 'telemetry',
  signalHistory: 'telemetry', lastSignaledAt: 'telemetry',
  // Archive lifecycle: archive/restore are timeline events (S7), not content revisions.
  archivedAt: 'lifecycle', archivedBy: 'lifecycle', archiveReason: 'lifecycle', archiveSource: 'lifecycle', restoreEligible: 'lifecycle',
};

const fieldsIn = (...classes: FieldClass[]): (keyof InstructionEntry)[] =>
  (Object.keys(CONTENT_FIELD_CLASS) as (keyof InstructionEntry)[])
    .filter(k => classes.includes(CONTENT_FIELD_CLASS[k]))
    .sort();

const CONTENT_FIELDS = fieldsIn('content');
const SNAPSHOT_FIELDS = fieldsIn('key', 'content', 'snapshot');

/** undefined, null and [] are all "absent": the backends round-trip them differently. */
function isAbsent(v: unknown): boolean {
  return v === undefined || v === null || (Array.isArray(v) && v.length === 0);
}

/** JSON with object keys sorted at every depth, so key order never changes the hash. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') {
    const obj = v as Record<string, unknown>;
    return `{${Object.keys(obj).sort().filter(k => obj[k] !== undefined).map(k => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

/**
 * The canonical content projection of an entry: only `content` fields, absent
 * values dropped.
 * @param entry - Instruction entry (active or archived).
 * @returns A plain object holding the fields that define the revision.
 */
export function projectContent(entry: InstructionEntry): Record<string, unknown> {
  const rec = entry as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of CONTENT_FIELDS) if (!isAbsent(rec[k])) out[k] = rec[k];
  return out;
}

/**
 * The snapshot projection a revision stores (design §4.1): the key, content
 * and snapshot fields, absent values dropped by the same rule as the hash.
 * Lifecycle and telemetry fields are never part of it.
 * @param entry - Instruction entry (active or archived).
 * @returns A deep copy holding only snapshot-class fields.
 */
export function projectSnapshot(entry: InstructionEntry): RevisionSnapshot {
  const rec = entry as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of SNAPSHOT_FIELDS) if (!isAbsent(rec[k])) out[k] = structuredClone(rec[k]);
  return out as RevisionSnapshot;
}

/**
 * sha256 of the canonical content projection.
 * @param entry - Instruction entry.
 * @returns Hex digest; equal for entries whose content fields are equal.
 */
export function contentHash(entry: InstructionEntry): string {
  return crypto.createHash('sha256').update(canonicalJson(projectContent(entry)), 'utf8').digest('hex');
}

/**
 * Whether `v` is a valid revision number (an integer >= 1).
 * @param v - Candidate value.
 * @returns True for positive safe integers.
 */
export function isValidRevision(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;
}

/**
 * The revision an entry is at. Rows and files from before schema v10 have
 * none and read as 1 (no fabricated history).
 * @param entry - Stored entry, or null/undefined.
 * @returns The stored revision, 1 when missing or invalid.
 */
export function revisionOf(entry: Pick<InstructionEntry, 'contentRevision'> | null | undefined): number {
  return isValidRevision(entry?.contentRevision) ? entry!.contentRevision as number : 1;
}

/**
 * A write refused because the stored revision is not the one the caller
 * expected. Nothing was written. `actualRevision` is null when the row does
 * not exist.
 */
export class PreconditionFailedError extends Error {
  readonly code = 'precondition_failed';
  constructor(readonly id: string, readonly expectedRevision: number, readonly actualRevision: number | null) {
    super(`precondition_failed: instruction "${id}" is at contentRevision ${actualRevision ?? '(missing)'}, expected ${expectedRevision}`);
    this.name = 'PreconditionFailedError';
  }
}

/**
 * Whether `v` is a valid expectedRevision: a revision, or 0 for "no active
 * record for this id" (#793 T4f, the createOnly precondition).
 */
export function isValidExpectedRevision(v: unknown): v is number {
  return v === 0 || isValidRevision(v);
}

/**
 * Decide the revision for a write, given the currently PERSISTED row. Call it
 * inside the store's critical section and persist the result in the same one.
 *
 * One monotonic sequence per id, including across purges (design §5.1, #793
 * Trinity B1 / Morpheus T5), so an old token can never match different
 * content (ABA):
 *  - a new row (create, re-add) takes 1 + high-water;
 *  - a material change to an existing row takes max(stored, high-water) + 1;
 *  - a no-op or telemetry-only write keeps the stored number.
 *
 * @param id - Entry id (for the error).
 * @param current - The row as persisted right now, or null when absent.
 * @param next - The entry about to be written.
 * @param opts.expectedRevision - Refuse unless the persisted row is at this
 *   revision; 0 refuses unless there is no active row.
 * @param opts.preserveRevision - Migration only: keep next.contentRevision verbatim, no CAS.
 * @param highWater - Highest revision the id has had outside the active row:
 *   its archived copy and the high-water record (0 when none).
 * @returns The revision to persist and whether the content changed.
 * @throws PreconditionFailedError when expectedRevision does not match.
 */
export function resolveRevision(
  id: string,
  current: InstructionEntry | null,
  next: InstructionEntry,
  opts: { expectedRevision?: number; preserveRevision?: boolean } = {},
  highWater = 0,
): WriteOutcome {
  if (opts.preserveRevision) {
    return { contentRevision: revisionOf(next), contentChanged: !current || contentHash(current) !== contentHash(next) };
  }
  if (opts.expectedRevision !== undefined) {
    const actual = current ? revisionOf(current) : null;
    if ((actual ?? 0) !== opts.expectedRevision) throw new PreconditionFailedError(id, opts.expectedRevision, actual);
  }
  if (!current) return { contentRevision: highWater + 1, contentChanged: true };
  const rev = revisionOf(current);
  return contentHash(current) === contentHash(next)
    ? { contentRevision: rev, contentChanged: false }
    : { contentRevision: Math.max(rev, highWater) + 1, contentChanged: true };
}

/**
 * The revision for an in-place edit of an archived entry (design §5.1):
 * 1 + high-water on a material change, unchanged otherwise.
 * @param stored - The archived entry as persisted.
 * @param next - The edited archived entry.
 * @param highWater - max(active twin, archived, high-water record) for the id.
 * @returns The revision to persist.
 */
export function archivedEditRevision(stored: InstructionEntry, next: InstructionEntry, highWater: number): number {
  return contentHash(stored) === contentHash(next) ? revisionOf(stored) : Math.max(revisionOf(stored), highWater) + 1;
}
