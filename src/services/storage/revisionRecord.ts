/**
 * Backend-neutral revision capture (Epic #668; design §5.2, §6.2 step 2, §7,
 * §8.3). Builds the record a store persists for a displaced pre-image. The
 * SQLite store (S3) and the JSON store (S4) both persist exactly this record,
 * so the two backends produce the same snapshot_hash and prevHash chain for
 * the same content (S9 migration and integrity compare them).
 *
 * This file is byte-identical on the S3 and S4 branches (Morpheus, #797 R1 /
 * #798 R4).
 */
import crypto from 'crypto';
import type { InstructionEntry } from '../../models/instruction.js';
import { getRuntimeConfig } from '../../config/runtimeConfig.js';
import { computeBodyIntegrityHash } from '../bodyHash.js';
import { canonicalJson, contentHash, projectSnapshot, revisionOf } from './contentRevision.js';
import { isMutationType, REVISION_ACTOR_MAX_CHARS, type CaptureMeta, type IRevisionStore, type RevisionRecord, type RevisionSnapshot, type RevisionSummary } from './revisionTypes.js';

/**
 * The opId format both backends accept. JSON stores the journal under a
 * file named after the opId, so SQLite must refuse what JSON cannot store,
 * or a SQLite catalog could fail to migrate to JSON (S9).
 */
export const OP_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/**
 * Whether the update path captures revisions (INDEX_SERVER_REVISION_HISTORY_ENABLED).
 * Read per write. Off means no capture only: reads, purge and retention still
 * run (design §8.3, Morpheus B1).
 */
export function revisionCaptureEnabled(): boolean {
  return getRuntimeConfig().revision.enabled;
}

/**
 * Deepest nesting a stored revision record may have (S12 B2). Every reader
 * (canonicalJson, the digest, diffs, JSON.stringify) recurses per level; a
 * tampered record nested past this is unreadable, so one file cannot overflow
 * the stack of a catalog-wide read. A captured record nests a few levels.
 */
export const REVISION_MAX_DEPTH = 1000;

/** Whether `v` nests deeper than {@link REVISION_MAX_DEPTH}, checked without recursion. */
export function nestedTooDeep(v: unknown): boolean {
  const stack: Array<[unknown, number]> = [[v, 0]];
  while (stack.length) {
    const [x, depth] = stack.pop()!;
    if (!x || typeof x !== 'object') continue;
    if (depth >= REVISION_MAX_DEPTH) return true;
    for (const child of Object.values(x)) stack.push([child, depth + 1]);
  }
  return false;
}

/**
 * sha256 of the canonical snapshot JSON (the §7 `snapshot_hash`, and the next
 * revision's `prevHash`).
 * @param snapshot - A projectSnapshot() result.
 * @returns Hex digest.
 */
export function snapshotHashOf(snapshot: RevisionSnapshot): string {
  return crypto.createHash('sha256').update(canonicalJson(snapshot), 'utf8').digest('hex');
}

/**
 * A capture refused because the id's history already holds a revision at or
 * above the displaced revision N, and its revision N is not this pre-image:
 * N was pruned, or it holds other content (Epic #668 S11, Morpheus R1 on #820).
 * Reached when a record comes back out of band (a file restored from git, a
 * row re-inserted by SQL) at a number its history has already used. Nothing is
 * written. The message names the id and the numbers, never content or paths,
 * so handlers return it to clients as the actionable error.
 */
export class RevisionConflictError extends Error {
  readonly code = 'revision_conflict';
  /**
   * @param id - Instruction id.
   * @param revision - The displaced revision N.
   * @param newestKept - The id's newest kept revision (>= N).
   * @param reason - Whether history's revision N was pruned or holds other content.
   */
  constructor(readonly id: string, readonly revision: number, readonly newestKept: number, readonly reason: 'pruned' | 'different') {
    super(`revision_conflict: "${id}" is at revision ${revision}, but its history already holds revision ${newestKept}, and its revision ${revision} there ${reason === 'pruned' ? 'was pruned' : 'holds different content'}. Nothing was written. ${REVISION_CONFLICT_RECOVERY}`);
    this.name = 'RevisionConflictError';
  }
}

/** The recovery a {@link RevisionConflictError} names (design §5.1, §8; measured on both backends for #820 R3: the restore lands at 1 + high-water and the next edit captures). */
export const REVISION_CONFLICT_RECOVERY = 'To recover, run index_archive then index_restore to renumber it with its history kept, or erase its history with pruneRevisions {id, purgeAll:true, confirm:true, dryRun:false}.';

function assertCaptureMeta(meta: CaptureMeta): void {
  if (typeof meta.opId !== 'string' || !meta.opId) throw new Error('revision capture: opId is required');
  if (!OP_ID_PATTERN.test(meta.opId)) throw new Error('revision capture: opId must match [A-Za-z0-9][A-Za-z0-9_-]{0,127}');
  if (!isMutationType(meta.mutationType)) throw new Error(`revision capture: unknown mutationType "${String(meta.mutationType)}"`);
}

/**
 * A pre-image's snapshot. #684, §7 "never copied": the snapshot carries the
 * hash recomputed from its body, never the stored one, which may be stale.
 */
function preImageSnapshot(preImage: InstructionEntry): { snapshot: RevisionSnapshot; sourceHash: string } {
  const snapshot = projectSnapshot(preImage);
  const sourceHash = computeBodyIntegrityHash(typeof preImage.body === 'string' ? preImage.body : '');
  snapshot.sourceHash = sourceHash;
  return { snapshot, sourceHash };
}

/**
 * Decide what a write keeps of the row it displaces (Epic #668 S11, Morpheus
 * R1 on #820). Every capture path on both backends calls this rather than
 * {@link buildRevisionRecord}.
 *
 * - History is below the pre-image's revision N: the record to store.
 * - History holds N with this pre-image's snapshot hash: `'preserved'`. The
 *   pre-image is already kept, byte for byte (a file the server wrote, brought
 *   back unchanged), so the caller stores nothing, counts a noop and lets its
 *   write proceed with its revision allocated as always.
 * - Anything else (N pruned, or held with other content): RevisionConflictError.
 * @param preImage - The persisted row, read inside the write's critical section.
 * @param meta - The write's capture request.
 * @param history - The id's revision store.
 * @param capturedAt - ISO timestamp; defaults to now.
 * @throws when meta is malformed, or {@link RevisionConflictError}.
 */
export function resolveCapture(preImage: InstructionEntry, meta: CaptureMeta, history: Pick<IRevisionStore, 'latest' | 'get'>, capturedAt = new Date().toISOString()): RevisionRecord | 'preserved' {
  assertCaptureMeta(meta);
  const latest = history.latest(preImage.id);
  const revision = revisionOf(preImage);
  if (!latest || latest.revision < revision) return buildRevisionRecord(preImage, meta, latest, capturedAt);
  const held = history.get(preImage.id, revision);
  if (held && held.snapshotHash === snapshotHashOf(preImageSnapshot(preImage).snapshot)) return 'preserved';
  throw new RevisionConflictError(preImage.id, revision, latest.revision, held ? 'different' : 'pruned');
}

/**
 * The revision record for `preImage`, the row a write is about to displace.
 * Capture paths call {@link resolveCapture}, which decides first.
 * @param preImage - The persisted row, read inside the write's critical section.
 * @param meta - The write's capture request.
 * @param latest - The id's newest kept revision, or null when it has none.
 * @param capturedAt - ISO timestamp; defaults to now.
 * @returns The complete record: its revision is the pre-image's contentRevision,
 *   and every hash is recomputed from the snapshot, never copied (#684).
 * @throws when meta is malformed (missing or badly formatted opId, unknown
 *   mutationType), or when history already holds a revision at or above the
 *   pre-image's (the numbering invariant of §5.1 is broken; the backstop
 *   behind resolveCapture).
 */
export function buildRevisionRecord(preImage: InstructionEntry, meta: CaptureMeta, latest: RevisionSummary | null, capturedAt = new Date().toISOString()): RevisionRecord {
  assertCaptureMeta(meta);
  const revision = revisionOf(preImage);
  const kept = latest?.revision ?? 0;
  if (kept >= revision) {
    throw new Error(`revision capture: "${preImage.id}" already has revision ${kept} in history, at or above the displaced revision ${revision}`);
  }
  const { snapshot, sourceHash } = preImageSnapshot(preImage);
  const json = canonicalJson(snapshot);
  return {
    id: preImage.id,
    revision,
    opId: meta.opId,
    capturedAt,
    mutationType: meta.mutationType,
    actor: meta.actor ? meta.actor.slice(0, REVISION_ACTOR_MAX_CHARS) : null,
    summary: meta.summary ?? null,
    semanticVersion: typeof snapshot.version === 'string' ? snapshot.version : null,
    sourceHash,
    projectionHash: contentHash(preImage),
    snapshotHash: snapshotHashOf(snapshot),
    prevHash: latest?.snapshotHash ?? null,
    // §8.3: revisions allocated while capture was off (or before rollout) are declared, not silent.
    gap: revision - 1 > kept ? { from: kept + 1, to: revision - 1 } : null,
    snapshotBytes: Buffer.byteLength(json, 'utf8'),
    snapshot,
  };
}
