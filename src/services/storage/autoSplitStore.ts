/**
 * Loader auto-split through the store (Epic #668 S5; design §5.3 "loader
 * auto-split"): the parts are written through the JSON write primitive, and
 * the original is retired under its id's lock with its high-water record
 * raised and, with capture on, its pre-image kept as a revision plus a
 * `removed` event naming the parts.
 *
 * A server-driven transform (§5.2): it is conditioned on the revision the
 * loader read. A changed original is skipped and reported, never split from a
 * stale read; a gone one was already split by another process.
 */
import fs from 'fs';
import path from 'path';
import type { InstructionEntry } from '../../models/instruction.js';
import { PreconditionFailedError, revisionOf } from './contentRevision.js';
import { jsonCasWrite, readPersisted, recordHighWater, withCatalogLock } from './jsonCasWrite.js';
import { JsonRevisionStore } from './jsonRevisionStore.js';
import { resolveCapture, revisionCaptureEnabled } from './revisionRecord.js';
import { mintCapture } from './captureMeta.js';
import { captureAttempt, noteRevisionMetric } from './revisionMetrics.js';

/**
 * Write the parts, then retire the original. A no-op when the original is
 * gone, before the parts or under the lock: another process retired it.
 * @param dir - Instructions directory.
 * @param file - The original's file (renamed to `<file>.archived`, as before S5).
 * @param id - The original's id.
 * @param readRevision - The original's revision as the loader read it.
 * @param parts - The split parts. Each is conditioned on what its file held when read (absent = 0).
 * @throws PreconditionFailedError when the original's revision is no longer
 *   `readRevision` (before the parts: none written; under the lock: nothing
 *   retired), or when a part changed under the split; the original is then left in place.
 */
export function commitAutoSplit(dir: string, file: string, id: string, readRevision: number, parts: InstructionEntry[]): void {
  const before = readOriginal(file);
  if (before === undefined) return;
  assertUnmoved(id, readRevision, before);
  for (const part of parts) {
    const cur = readPersisted(path.join(dir, `${part.id}.json`), part.id);
    jsonCasWrite(dir, part, { expectedRevision: cur ? revisionOf(cur) : 0, capture: mintCapture('auto-split') });
  }
  withCatalogLock(dir, id, () => {
    const original = readOriginal(file);
    if (original === undefined) return;
    const unmoved = assertUnmoved(id, readRevision, original);
    // design §5.1: the original's revision becomes the id's high-water mark, so a re-created id never reuses it.
    recordHighWater(dir, id, readRevision);
    if (revisionCaptureEnabled()) captureOriginal(dir, { ...unmoved, id }, parts.map(p => p.id));
    fs.renameSync(file, file + '.archived');
  });
}

/**
 * The original as persisted now: undefined when its file is gone, null when it
 * is unreadable or not a single entry. Matched by file, not id: the loader may
 * have sanitized the id it holds.
 */
function readOriginal(file: string): InstructionEntry | null | undefined {
  let text: string;
  try { text = fs.readFileSync(file, 'utf8'); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  try {
    const parsed = JSON.parse(text.replace(/^\uFEFF/, '')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as InstructionEntry : null;
  } catch { return null; } // unparseable: no revision to compare, so it counts as changed
}

function assertUnmoved(id: string, readRevision: number, original: InstructionEntry | null): InstructionEntry {
  const actual = original ? revisionOf(original) : null;
  if (!original || actual !== readRevision) throw new PreconditionFailedError(id, readRevision, actual);
  return original;
}

/**
 * Keep the original's pre-image and a `removed` event. Idempotent, so a crash
 * between this and the rename re-runs cleanly on the next load.
 */
function captureOriginal(dir: string, original: InstructionEntry, splitInto: string[]): void {
  const store = new JsonRevisionStore(dir);
  const id = original.id;
  const rev = revisionOf(original);
  const meta = mintCapture('auto-split');
  // S11 R1: 'preserved' when this pre-image is already revision N (a re-run after a crash, or a
  // file brought back unchanged); RevisionConflictError, before anything is retired, when N holds other content.
  const record = captureAttempt(() => { const r = resolveCapture(original, meta, store); if (r !== 'preserved') store.insert(r); return r; });
  if (record !== 'preserved') noteRevisionMetric('captured', 1, record.snapshotBytes); // Epic #668 S10: stored, so counted now (a JSON lock is no metrics section)
  const last = store.listEvents(id).at(-1);
  if (!(last && last.kind === 'removed' && last.revision === rev)) {
    store.appendEvent({ id, ts: new Date().toISOString(), kind: 'removed', revision: rev, opId: meta.opId, actor: null, detail: { splitInto } });
  }
}
