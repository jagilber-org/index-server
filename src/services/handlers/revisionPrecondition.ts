// expectedRevision handling shared by the mutation handlers (#682, Epic #668 S1).
//
// Every read-modify-write handler passes a revision to writeEntry: the
// caller's `expectedRevision` when given, otherwise the revision this process
// read (implicit CAS). The store compares it with the PERSISTED row under its
// lock, so a concurrent write from another process is refused instead of
// being overwritten from a stale in-memory copy. The refusal shape matches
// index_patch's expectedSourceHash failure.
import type { InstructionEntry } from '../../models/instruction';
import { PreconditionFailedError, isValidExpectedRevision, revisionOf } from '../storage/contentRevision';
import { invalidate } from '../indexContext';
import { logAudit } from '../auditLog';
import { REVISION_CONFLICT_RECOVERY, RevisionConflictError } from '../storage/revisionRecord';

const HINT = 'The instruction changed since it was read. Re-read it (get) and retry against the current contentRevision.';

/** A refused write, in the shape index_patch uses for expectedSourceHash. */
export interface RevisionFailure {
  id: string;
  error: 'precondition_failed';
  expectedRevision: number;
  actualRevision: number | null;
  hint: string;
}

/**
 * Validate the optional `expectedRevision` tool parameter.
 * @param v - Raw parameter value.
 * @returns `{ value }` (undefined when omitted) or `{ invalid }` with a reason.
 */
export function parseExpectedRevision(v: unknown): { value?: number; invalid?: string } {
  if (v === undefined) return {};
  return isValidExpectedRevision(v) ? { value: v } : { invalid: 'expectedRevision must be the contentRevision returned by get (an integer >= 1), or 0 for "the entry must not exist"' };
}

/**
 * Build (and audit) a precondition_failed response.
 * @param audit - logAudit action name of the calling tool.
 * @param id - Instruction id.
 * @param expectedRevision - Revision the write was conditioned on.
 * @param actualRevision - Revision found, or null when the entry is missing.
 * @returns The client-facing failure.
 */
export function revisionFailure(audit: string, id: string, expectedRevision: number, actualRevision: number | null): RevisionFailure {
  logAudit(audit, id, { changed: false, error: 'precondition_failed', expectedRevision, actualRevision });
  return { id, error: 'precondition_failed', expectedRevision, actualRevision, hint: HINT };
}

/**
 * Fast check of the caller's expectation against the copy this process holds,
 * before any work. The store re-checks against the persisted row on write.
 * @returns A failure, or null when there is nothing to refuse.
 */
export function checkExpectedRevision(audit: string, existing: InstructionEntry, expected: number | undefined): RevisionFailure | null {
  if (expected === undefined) return null;
  const actual = revisionOf(existing);
  return actual === expected ? null : revisionFailure(audit, existing.id, expected, actual);
}

/**
 * The revision to condition a read-modify-write on: the caller's, else the
 * one that was read (implicit CAS).
 */
export function casRevisionFor(existing: InstructionEntry, expected: number | undefined): number {
  return expected ?? revisionOf(existing);
}

/**
 * Map a writeEntry error to a precondition_failed response. The in-memory
 * index is dropped, since it was evidently behind the store, so the caller's
 * re-read sees the current revision.
 * @returns The failure, or null when `err` is not a revision conflict.
 */
export function revisionFailureFromError(audit: string, err: unknown): RevisionFailure | null {
  if (!(err instanceof PreconditionFailedError)) return null;
  invalidate();
  return revisionFailure(audit, err.id, err.expectedRevision, err.actualRevision);
}

/**
 * A write refused because the id's history already used the displaced revision
 * with other content, or pruned it (Epic #668 S11, Morpheus R1/R2 on #820).
 * `message` names the id, both numbers and the recovery; `hint` is the recovery alone.
 */
export interface RevisionConflictFailure {
  id: string;
  error: 'revision_conflict';
  /** The displaced revision N. */
  revision: number;
  /** The id's newest kept revision. */
  newestKept: number;
  message: string;
  hint: string;
}

/**
 * Map a writeEntry error to a revision_conflict response, audited. Nothing was
 * written, so the in-memory index stays as it is.
 * @returns The failure, or null when `err` is not a RevisionConflictError.
 */
export function revisionConflictFromError(audit: string, err: unknown): RevisionConflictFailure | null {
  if (!(err instanceof RevisionConflictError)) return null;
  logAudit(audit, err.id, { changed: false, error: err.code, revision: err.revision, newestKept: err.newestKept });
  return { id: err.id, error: err.code, revision: err.revision, newestKept: err.newestKept, message: err.message, hint: REVISION_CONFLICT_RECOVERY };
}

/**
 * An id a server-driven transform skipped (design §5.2): another writer changed
 * it, or its history already used its revision (S11 R2).
 */
export type RevisionConflict = {
  id: string;
  error: 'precondition_failed';
  expectedRevision: number;
  actualRevision: number | null;
} | RevisionConflictFailure;

/**
 * Map a writeEntry error inside a server-driven transform (enrich, repair,
 * groom, normalize, promote) to a per-entry conflict. The transform skips the
 * id, reports it and continues the batch; it never retries, because it runs
 * again on its next pass or invocation (Morpheus T2). The in-memory index is
 * dropped, since it was behind the store.
 * @param audit - logAudit action name of the calling tool.
 * @param err - The error writeEntry threw.
 * @returns The conflict, or null when `err` is not a revision conflict.
 */
export function conflictFromError(audit: string, err: unknown): RevisionConflict | null {
  const historyConflict = revisionConflictFromError(audit, err);
  if (historyConflict) return historyConflict;
  if (!(err instanceof PreconditionFailedError)) return null;
  invalidate();
  logAudit(audit, err.id, { changed: false, skipped: true, error: 'precondition_failed', expectedRevision: err.expectedRevision, actualRevision: err.actualRevision });
  return { id: err.id, error: 'precondition_failed', expectedRevision: err.expectedRevision, actualRevision: err.actualRevision };
}
