/**
 * JSON-backend compare-and-swap write and per-id lock (#682, Epic #668 S1).
 *
 * Several server processes may share one instructions directory. Every
 * operation that touches `<id>` (write, remove, archive, restore,
 * updateArchived, purge) holds that id's lock, reads the files as persisted
 * NOW, and writes through the existing tmp+rename (atomicFs.ts). Two writers
 * of the same id therefore serialize, and the second one compares against
 * what the first one wrote.
 *
 * Layout (#793 T1), all under the catalog so every process that shares the
 * catalog shares the locks:
 *   <dir>/.revisions/_locks/<id>.lock  the per-id lock (fileLock.ts, 'catalog' policy)
 *   <dir>/.revisions/_hwm/<id>         content-free high-water mark a purge leaves (T5)
 * The loader reads only top-level *.json, and dot-dirs are skipped, so none of
 * this is ever loaded as an instruction.
 */
import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import type { InstructionEntry } from '../../models/instruction.js';
import { atomicCreateJson, atomicWriteJson } from '../atomicFs.js';
import { tryWithFileLock, withFileLock, type TryLockResult } from '../fileLock.js';
import { log } from '../logger.js';
import { resolveRevision, revisionOf } from './contentRevision.js';
import { revisionCaptureEnabled } from './revisionRecord.js';
import { noteRevisionMetric } from './revisionMetrics.js';
import type { RevisionAccess } from './revisionTypes.js';
import type { WriteOptions, WriteOutcome } from './types.js';
import { journaledPrune, journaledPurge, journaledReplace } from './jsonRevisionJournal.js';
import { JsonRevisionStore } from './jsonRevisionStore.js';
import { assertIdPathSegment, isRevisionId } from './revisionPaths.js';

const revisionsDir = (dir: string): string => path.join(dir, '.revisions');
const hwmPath = (dir: string, id: string): string => { assertIdPathSegment(id); return path.join(revisionsDir(dir), '_hwm', id); };
const archivedPath = (dir: string, id: string): string => path.join(dir, '.archive', `${id}.json`);

/**
 * Run `fn` holding the catalog lock for `id` (#793 T1). Not a revision-metrics
 * section (Epic #668 S10): JSON work done under it is not undone when `fn` throws.
 * @param dir - Instructions directory.
 * @param id - Instruction id.
 * @param fn - Critical section.
 * @returns Whatever `fn` returns.
 * @throws When another process holds the lock past the fileLock timeout.
 */
export function withCatalogLock<T>(dir: string, id: string, fn: () => T): T {
  return withFileLock(catalogLockPath(dir, id), fn, `Instruction "${id}"`, { policy: 'catalog', onCeilingBreak: warnCeilingBreakOnce });
}

/**
 * Try-acquire the catalog lock for `id` (design §5.2, S4): run `fn` only if
 * no live writer holds it, else return "held" at once. Journal recovery only.
 * @param dir - Instructions directory.
 * @param id - Instruction id.
 * @param fn - Critical section.
 * @returns `fn`'s value, or `{ acquired: false }`.
 */
export function tryCatalogLock<T>(dir: string, id: string, fn: () => T): TryLockResult<T> {
  return tryWithFileLock(catalogLockPath(dir, id), fn, `Instruction "${id}"`, { policy: 'catalog', onCeilingBreak: warnCeilingBreakOnce });
}

/** Every JSON store mutation takes this lock first, so the segment check here guards the whole store. */
function catalogLockPath(dir: string, id: string): string {
  assertIdPathSegment(id);
  const lockDir = path.join(revisionsDir(dir), '_locks');
  fs.mkdirSync(lockDir, { recursive: true });
  return path.join(lockDir, `${id}.lock`);
}

let ceilingWarned = false;
/** One WARN per process (#793 T1). Stackless (log, not logWarn), and no path or host: lock files are never logged. */
function warnCeilingBreakOnce(): void {
  if (ceilingWarned) return;
  ceilingWarned = true;
  log('WARN', '[storage] broke a catalog write lock held for over 10 min; its holder pid may have been reused. Further breaks are not logged.');
}

/**
 * The entry as persisted in `file`, or null when absent or unreadable.
 * @param file - Path of an active or archived entry file.
 * @param id - Expected id (a file may hold an array of entries).
 * @returns The persisted entry, or null.
 */
export function readPersisted(file: string, id: string): InstructionEntry | null {
  let raw: string;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return null; } // absent: a new entry
  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, '')) as unknown;
    const items = Array.isArray(parsed) ? parsed : [parsed];
    return (items.find(e => (e as InstructionEntry)?.id === id) as InstructionEntry | undefined) ?? null;
  } catch {
    // Unparseable: there is no revision to compare against. A CAS write is
    // refused (actual = missing); a blind write replaces it, as before #682.
    return null;
  }
}

/** The high-water mark a purge recorded for `id`, or 0. */
export function readHighWater(dir: string, id: string): number {
  try {
    const n = Number(fs.readFileSync(hwmPath(dir, id), 'utf8').trim());
    return Number.isSafeInteger(n) && n > 0 ? n : 0;
  } catch { return 0; } // no mark: the id was never purged
}

/**
 * Raise `id`'s high-water record to at least `revision`: read, take the max,
 * write, never a blind overwrite (design §5.1). Call it under the id's lock,
 * before deleting the record that carried that revision. The file holds only
 * a number; the id is its name, which audit rows retain anyway.
 */
export function recordHighWater(dir: string, id: string, revision: number): void {
  if (revision <= readHighWater(dir, id)) return;
  fs.mkdirSync(path.dirname(hwmPath(dir, id)), { recursive: true });
  atomicWriteJson(hwmPath(dir, id), revision);
}

/**
 * High-water for `id` outside its active file: its archived copy, the record,
 * and the newest kept revision (design §5.1: one read of the
 * `.revisions/<id>/` listing, names only).
 */
export function jsonRevisionFloor(dir: string, id: string): number {
  const archived = readPersisted(archivedPath(dir, id), id);
  const kept = isRevisionId(id) ? new JsonRevisionStore(dir).revisionNumbers(id) : [];
  return Math.max(archived ? revisionOf(archived) : 0, readHighWater(dir, id), kept[kept.length - 1] ?? 0);
}

/** max(active, archived, record) for `id`: the whole high-water mark. Call under the id's lock. */
export function jsonFullHighWater(dir: string, id: string): number {
  const active = readPersisted(path.join(dir, `${id}.json`), id);
  return Math.max(active ? revisionOf(active) : 0, jsonRevisionFloor(dir, id));
}

/**
 * Allocate a restore's revision, in either mode: 1 + high-water (design §5.1).
 * The archived copy the restore consumes, and any active file it overwrites,
 * raise the high-water record first. Call under the id's lock.
 */
export function jsonRestoreAllocate(dir: string, id: string): number {
  const hw = jsonFullHighWater(dir, id);
  recordHighWater(dir, id, hw);
  return hw + 1;
}

/**
 * {@link RevisionAccess} over a JSON catalog: the critical section is the id's
 * catalog lock (design §5.2), which is reentrant.
 * @param dir - Instructions directory.
 * @returns History, section, record presence and the high-water raise.
 */
export function jsonRevisionAccess(dir: string): RevisionAccess {
  const history = new JsonRevisionStore(dir);
  return {
    history,
    // Epic #668 S7 purgeAll: history only, journaled (§6.2); the mark covers the newest kept revision first (§5.1).
    purgeHistory: id => withCatalogLock(dir, id, () => {
      const kept = history.revisionNumbers(id);
      if (kept.length) recordHighWater(dir, id, kept[kept.length - 1]);
      return journaledPurge(dir, id, `purge-${randomUUID()}`, { history: true, archive: false, current: false });
    }),
    prunePrefix: (id, through, anchor) => journaledPrune(dir, id, through, anchor), // S12 B6
    inIdSection: (id, fn) => withCatalogLock(dir, id, fn),
    hasRecord: id => readPersisted(path.join(dir, `${id}.json`), id) !== null || readPersisted(archivedPath(dir, id), id) !== null,
    raiseHighWater: (id, revision) => recordHighWater(dir, id, revision),
    highWater: id => readHighWater(dir, id),
  };
}

/** Every high-water record in the catalog, for migration copies (design §5.1). */
export function listHighWater(dir: string): Array<{ id: string; revision: number }> {
  let names: string[];
  try { names = fs.readdirSync(path.join(revisionsDir(dir), '_hwm')); } catch { return []; } // none recorded yet
  return names.map(id => ({ id, revision: readHighWater(dir, id) })).filter(r => r.revision > 0);
}

/**
 * Write `<dir>/<id>.json` under compare-and-swap.
 * @param dir - Instructions directory.
 * @param entry - Entry to write; its contentRevision is replaced.
 * @param opts - createOnly / expectedRevision / preserveRevision.
 * @returns The outcome plus the entry exactly as written.
 * @throws PreconditionFailedError on a revision mismatch (nothing written).
 * @throws When another writer holds the lock past the fileLock timeout.
 */
export function jsonCasWrite(dir: string, entry: InstructionEntry, opts?: WriteOptions): { outcome: WriteOutcome; written: InstructionEntry } {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${entry.id}.json`);
  return withCatalogLock(dir, entry.id, () => {
    const current = readPersisted(file, entry.id);
    const outcome = resolveRevision(entry.id, current, entry, opts, jsonRevisionFloor(dir, entry.id));
    const written = { ...entry, contentRevision: outcome.contentRevision };
    // design §6.2: with capture on, a material change to an existing record is
    // journaled and keeps the displaced pre-image. Flag off (§8.3): no journal
    // write and no capture, even when the caller passes capture metadata
    // (checked at write time, as the SQLite store does).
    if (opts?.capture && current && outcome.contentChanged && !opts.createOnly && !opts.preserveRevision && revisionCaptureEnabled()) {
      const record = journaledReplace(dir, { op: 'update', capture: opts.capture, displaced: current, next: written, target: 'active' });
      return { outcome: record ? { ...outcome, captured: record.revision } : outcome, written };
    }
    if (opts?.createOnly) atomicCreateJson(file, written); else atomicWriteJson(file, written);
    if (opts?.capture && current && !opts.createOnly && !opts.preserveRevision && revisionCaptureEnabled()) noteRevisionMetric('noop'); // Epic #668 S10: once the write landed
    return { outcome, written };
  });
}
