/**
 * Lifecycle writes and the revision history they keep or erase (Epic #668 S7;
 * design specs/internal/design_668_revision_history.md §8, §8.1, §8.3, §11.5).
 *
 *  archive / restore  the store's own move, plus an `archived` / `restored`
 *                     timeline event in the same critical section
 *  remove (default)   the deleted record is kept as a `remove` revision, with a
 *                     `removed` event: a tombstone that history can undo
 *  remove (purge)     the record, every revision and every event, together
 *  purgeArchive       the archived record, every revision and every event
 *  purgeAll           every revision and event; the current and archived
 *                     records and their contentRevision are untouched
 *
 * Every erasure re-reads afterwards and reports `verified` only when nothing of
 * the id's history is readable through the store. That is a logical guarantee,
 * not erasure from disk (§11.5). The high-water record is raised before any
 * deletion and never deleted (§5.1), so numbering continues after a purge.
 *
 * Capture and events follow the capture flag; erasure does not (§8.3): with
 * capture off, every purge path still deletes history. An id that fails the
 * §6.1 path function (a legacy id, which only index_repair still removes) has
 * no history tree, so it gets the plain store operation and nothing else.
 */
import { log } from '../logger.js';
import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import type { InstructionEntry } from '../../models/instruction.js';
import { mintCapture } from './captureMeta.js';
import { revisionOf } from './contentRevision.js';
import { isRevisionId } from './revisionPaths.js';
import { revisionCaptureEnabled } from './revisionRecord.js';
import { noteRevisionMetric } from './revisionMetrics.js';
import type { RevisionAccess, RevisionEventKind } from './revisionTypes.js';
import type { ArchiveMeta, IInstructionStore, RestoreMode, RestoreOptions } from './types.js';

/** What index_remove does with the id's history: keep it (the default) or erase it (an explicit purge). */
export type RemoveHistory = 'retain' | 'erase';

/** What an erasure deleted, and whether the re-read found nothing left. */
export interface HistoryErasure {
  /** Revisions deleted. */
  erased: number;
  /** Timeline events deleted. */
  events: number;
  /** No revision and no event of the id is readable after the erasure (§11.5). */
  verified: boolean;
}

/** What a remove did to the id's history. */
export interface RemoveOutcome {
  /** Revisions kept for the id after a default remove. */
  retained?: number;
  /** Set by an explicit purge. */
  erasure?: HistoryErasure;
}

function hasHistoryTree(id: string): boolean { return isRevisionId(id); }

function appendEvent(access: RevisionAccess, id: string, kind: RevisionEventKind, revision: number | null, detail: Record<string, unknown> | null = null): void {
  if (!revisionCaptureEnabled() || !hasHistoryTree(id)) return;
  access.history.appendEvent({ id, ts: new Date().toISOString(), kind, revision, opId: `${kind}-${randomUUID()}`, actor: null, detail });
}

/** Revisions, their snapshot bytes, and events of the id readable through the store now. */
function leftOf(access: RevisionAccess, id: string): { revisions: number; bytes: number; events: number } {
  return { revisions: access.history.list(id).total, bytes: access.history.stats(id).bytes, events: access.history.listEvents(id).length };
}

/**
 * Revisions the id keeps now (0 for an id without a history tree). Reads only.
 * @param store - Catalog store.
 * @param id - Instruction id.
 * @returns The count a purge would erase, or a remove would retain.
 */
export function historyCount(store: IInstructionStore, id: string): number {
  return hasHistoryTree(id) ? store.revisionAccess().history.list(id).total : 0;
}

/**
 * Archive an active entry and append an `archived` event (§8).
 * @param store - Catalog store.
 * @param id - Active id.
 * @param meta - Archive metadata.
 * @returns The archived entry.
 */
export function archiveWithHistory(store: IInstructionStore, id: string, meta?: ArchiveMeta): InstructionEntry {
  const access = store.revisionAccess();
  return access.inIdSection(id, () => {
    const archived = store.archive(id, meta);
    appendEvent(access, id, 'archived', revisionOf(archived), meta?.archiveReason ? { reason: meta.archiveReason } : null);
    return archived;
  });
}

/**
 * Restore an archived entry and append a `restored` event at its new revision (§8).
 * @param store - Catalog store.
 * @param id - Archived id.
 * @param mode - Collision mode.
 * @param opts - The overwrite capture request.
 * @returns The restored entry.
 */
export function restoreWithHistory(store: IInstructionStore, id: string, mode: RestoreMode, opts?: RestoreOptions): InstructionEntry {
  const access = store.revisionAccess();
  return access.inIdSection(id, () => {
    const restored = store.restore(id, mode, opts);
    appendEvent(access, id, 'restored', revisionOf(restored), { mode });
    return restored;
  });
}

/**
 * Remove an active record (§8.1). With `history` omitted the store removes the
 * record and nothing else (groom, repair and the dashboard). A JSON file left
 * beside a SQLite catalog after migration is unlinked too, so a later reload
 * under the JSON backend cannot resurrect it.
 * @param store - Catalog store.
 * @param dir - Instructions directory.
 * @param id - Active id.
 * @param history - 'retain' (index_remove's default) or 'erase' (explicit purge).
 * @returns What happened to the id's history.
 */
export function removeRecord(store: IInstructionStore, dir: string, id: string, history?: RemoveHistory): RemoveOutcome {
  let out: RemoveOutcome = {};
  if (history && hasHistoryTree(id)) out = removeWithHistory(store, id, history);
  else store.remove(id);
  const file = path.join(dir, `${id}.json`);
  // A leftover beside SQLite. The record is already removed from the store, so
  // failing here would report a done remove as failed; say so instead (#867 F006).
  try { fs.unlinkSync(file); } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log('WARN', `[storage] removed ${id}, but could not delete its leftover JSON file ${file} (${(err as Error).message}); a later start on the JSON backend would serve it again`);
  }
  return out;
}

function removeWithHistory(store: IInstructionStore, id: string, history: RemoveHistory): RemoveOutcome {
  const access = store.revisionAccess();
  return access.inIdSection(id, () => {
    if (history === 'erase') {
      const before = leftOf(access, id);
      store.remove(id, { eraseHistory: true });
      return { erasure: erasureOf(access, id, before) };
    }
    const newest = access.history.latest(id)?.revision ?? 0;
    store.remove(id, { capture: mintCapture('remove') });
    const captured = access.history.latest(id)?.revision ?? 0;
    if (captured > newest) appendEvent(access, id, 'removed', captured);
    return { retained: access.history.list(id).total };
  });
}

function erasureOf(access: RevisionAccess, id: string, before: { revisions: number; bytes: number; events: number }): HistoryErasure {
  const left = leftOf(access, id);
  noteRevisionMetric('purged', before.revisions - left.revisions, before.bytes - left.bytes); // Epic #668 S10, inside the id's section
  return { erased: before.revisions - left.revisions, events: before.events - left.events, verified: left.revisions === 0 && left.events === 0 };
}

/**
 * Delete an archived record with every revision and event of its id (§8.1).
 * @param store - Catalog store.
 * @param id - Archived id.
 * @returns The erasure, verified by a re-read.
 */
export function purgeArchivedWithHistory(store: IInstructionStore, id: string): HistoryErasure {
  if (!hasHistoryTree(id)) { store.purge(id); return { erased: 0, events: 0, verified: true }; }
  const access = store.revisionAccess();
  return access.inIdSection(id, () => {
    const before = leftOf(access, id);
    store.purge(id);
    return erasureOf(access, id, before);
  });
}

/**
 * Erase every revision and event of any id, live, archived or tombstoned,
 * leaving its records and their contentRevision untouched (§8.1 purgeAll).
 * @param store - Catalog store.
 * @param id - Instruction id; must pass the §6.1 path function.
 * @returns The erasure, verified by a re-read.
 */
export function purgeAllHistory(store: IInstructionStore, id: string): HistoryErasure {
  const access = store.revisionAccess();
  return access.inIdSection(id, () => {
    const before = leftOf(access, id);
    access.purgeHistory(id);
    return erasureOf(access, id, before);
  });
}
