/**
 * Capture and precondition rules for the two lifecycle writes that replace
 * content: restore with overwrite, and an archived-entry edit (Epic #668 S5;
 * design §5.3, §8). Shared by both backends so they decide identically.
 */
import type { InstructionEntry } from '../../models/instruction.js';
import { contentHash, PreconditionFailedError, revisionOf } from './contentRevision.js';
import { revisionCaptureEnabled } from './revisionRecord.js';
import { noteRevisionMetric } from './revisionMetrics.js';
import type { CaptureMeta } from './revisionTypes.js';

/**
 * The capture a lifecycle replace performs, if any: only with capture on
 * (§8.3), only when there is a displaced record, and only when the content
 * projection changes (a no-op stores no duplicate snapshot).
 * @param meta - The caller's capture request.
 * @param displaced - The record being replaced, read inside the critical section.
 * @param next - The record replacing it.
 * @returns `meta` when the displaced record must be captured, else undefined.
 */
export function lifecycleCapture(meta: CaptureMeta | undefined, displaced: InstructionEntry | null, next: InstructionEntry): CaptureMeta | undefined {
  if (!meta || !displaced || !revisionCaptureEnabled()) return undefined;
  if (contentHash(displaced) !== contentHash(next)) return meta;
  noteRevisionMetric('noop'); // Epic #668 S10: inside the caller's section, so it applies on commit
  return undefined;
}

/**
 * Compare-and-swap for an archived edit (§5.2: a client read-modify-write).
 * @param id - Instruction id.
 * @param stored - The archived record as persisted, read inside the critical section.
 * @param expected - The caller's expectedRevision; undefined skips the check.
 * @throws PreconditionFailedError when the stored revision differs.
 */
export function assertArchivedRevision(id: string, stored: InstructionEntry | null, expected: number | undefined): void {
  if (expected === undefined) return;
  const actual = stored ? revisionOf(stored) : null;
  if ((actual ?? 0) !== expected) throw new PreconditionFailedError(id, expected, actual);
}
