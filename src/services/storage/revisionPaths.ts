/**
 * Path-safe layout of the JSON revision tree (Epic #668 S4; design §6.1).
 *
 *   <dir>/.revisions/<id>/<revision>.json   immutable revision record (10-digit, zero-padded)
 *   <dir>/.revisions/<id>/events.jsonl      timeline events, append-only
 *   <dir>/.revisions/_journal/<opId>.json   write-ahead intent
 *   <dir>/.revisions/_journal/_quarantine/  intents recovery could not decide
 *   <dir>/.revisions/_locks/, _hwm/         S1 (jsonCasWrite.ts)
 *
 * The directory name is the plain id (design §15 #6). Every per-id path is
 * built by {@link revisionIdDir}, which re-tests the id regex and checks that the
 * resolved path stays inside the revisions root (SH-4), so a caller-supplied id
 * can never address a file outside it. Ids start with [a-z0-9], so no id can
 * name a `_`-prefixed system directory.
 */
import path from 'path';
// opIds name journal files. The format is checked once, in the shared builder, and
// re-tested here: both backends accept and refuse the same opIds (#797 R1 / #798 R4).
import { OP_ID_PATTERN } from './revisionRecord.js';

/**
 * The instruction id pattern, as INSTRUCTION_ID_PATTERN in
 * instructionRecordValidation.ts (revisionPaths.spec.ts pins them equal). Kept
 * here so the storage layer does not import the validation module's chain.
 */
const ID_PATTERN = /^[a-z0-9](?:[a-z0-9-_]{0,118}[a-z0-9])?$/;
const REVISION_DIGITS = 10;

/** `<dir>/.revisions`. */
export function revisionsRoot(dir: string): string {
  return path.resolve(dir, '.revisions');
}

/**
 * The per-id revision directory, after validating `id`.
 * @param dir - Instructions directory.
 * @param id - Instruction id (untrusted).
 * @returns `<dir>/.revisions/<id>`.
 * @throws When `id` fails the id regex or resolves outside the revisions root.
 */
export function revisionIdDir(dir: string, id: string): string {
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) throw new Error('revision path: invalid instruction id');
  const root = revisionsRoot(dir);
  const resolved = path.resolve(root, id);
  if (!resolved.startsWith(root + path.sep)) throw new Error('revision path: id escapes the revisions directory');
  return resolved;
}

/**
 * Backstop for the catalog's own file paths (`<dir>/<id>.json`, `.archive/`,
 * `_locks/`, `_hwm/`): `id` must name one entry in its directory. Looser than
 * the id regex on purpose, because repair retires pre-migration ids that fail
 * it; callers' ids are held to the regex first (isCallerInstructionId).
 * @throws When `id` is empty, `.` or `..`, or holds a separator, `:` or a control character.
 */
export function assertIdPathSegment(id: string): void {
  // eslint-disable-next-line no-control-regex
  if (typeof id !== 'string' || !id || id === '.' || id === '..' || /[/\\:\x00-\x1f\x7f]/.test(id)) {
    throw new Error('instruction path: id is not a single path segment');
  }
}

/** Whether `id` passes the id regex (no throw). */
export function isRevisionId(id: string): boolean {
  return ID_PATTERN.test(id);
}

/** File name of a revision: zero-padded so names sort numerically. */
export function revisionFileName(revision: number): string {
  if (!Number.isSafeInteger(revision) || revision < 1) throw new Error('revision path: invalid revision number');
  return `${String(revision).padStart(REVISION_DIGITS, '0')}.json`;
}

/** The revision number a file name holds, or null for any other name. */
export function parseRevisionFileName(name: string): number | null {
  const m = /^(\d{10})\.json$/.exec(name);
  if (!m) return null;
  const n = Number(m[1]);
  return n >= 1 ? n : null;
}

/** `<dir>/.revisions/<id>/<revision>.json`. */
export function revisionFile(dir: string, id: string, revision: number): string {
  return path.join(revisionIdDir(dir, id), revisionFileName(revision));
}

/** `<dir>/.revisions/<id>/events.jsonl`. */
export function eventsFile(dir: string, id: string): string {
  return path.join(revisionIdDir(dir, id), 'events.jsonl');
}

/** `<dir>/.revisions/_journal`. */
export function journalDir(dir: string): string {
  return path.join(revisionsRoot(dir), '_journal');
}

/**
 * `<dir>/.revisions/_journal/<opId>.json`, after validating `opId`.
 * @throws When `opId` is not a safe file-name token.
 */
export function journalFile(dir: string, opId: string): string {
  if (typeof opId !== 'string' || !OP_ID_PATTERN.test(opId)) throw new Error('revision path: invalid opId');
  return path.join(journalDir(dir), `${opId}.json`);
}

/** `<dir>/.revisions/_journal/_quarantine`. */
export function quarantineDir(dir: string): string {
  return path.join(journalDir(dir), '_quarantine');
}

/** `<dir>/<id>.json` (current record) or `<dir>/.archive/<id>.json`, after validating `id`. */
export function recordFile(dir: string, id: string, where: 'active' | 'archive'): string {
  revisionIdDir(dir, id); // validates id
  return where === 'active' ? path.join(dir, `${id}.json`) : path.join(dir, '.archive', `${id}.json`);
}
