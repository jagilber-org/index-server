/**
 * JSON revision write-ahead journal and crash recovery (Epic #668 S4; design
 * §6.2, reproduced by scripts/diagnostics/repro-json-revision-crash.mjs).
 *
 * A capture changes two or more files and the JSON backend has no
 * transactions, so every multi-file operation writes an intent first:
 *
 *   update / restore-overwrite (caller holds the id's catalog lock):
 *     1. `_journal/<opId>.json`  {op, id, from: N, to: M, oldHash, newHash, ...}
 *     2. pre-image `.revisions/<id>/<N>.json`
 *     3. the current record at revision M        <- commit point
 *     3b. restore-overwrite only: unlink the consumed archive copy
 *     4. unlink the intent
 *   remove (Epic #668 S7, the default index_remove; caller holds the lock):
 *     1. the intent {op, id, from: N, oldHash}
 *     2. pre-image `.revisions/<id>/<N>.json`
 *     3. unlink the current record                <- commit point
 *     4. unlink the intent
 *   purge: the intent is the commit point (purge is irreversible once
 *   requested); then delete what it names, then unlink it.
 *   move (S12 B4/B5: archive, and restore without capture; caller holds the lock):
 *     1. the intent {op, id, from: N, to: M, oldHash, newHash, source, current}
 *     2. the record at its destination, revision M  <- commit point
 *     3. unlink the source copy
 *     4. unlink the intent
 *   prune (S12 B6, retention on JSON): the intent is the commit point, as for
 *   purge; then the `pruned` anchor, the deletes oldest first, the unlink.
 *
 * Recovery ({@link recoverRevisionJournal}) runs before the loader and decides
 * each intent from what is on disk, holding the id's lock: committed (current
 * is at `newHash`) rolls forward, uncommitted (current still at `oldHash`)
 * rolls back with a `recovered-aborted` event, anything else is quarantined as
 * an integrity finding with the files left alone. It try-acquires the lock and
 * skips an intent whose lock a live writer holds (design §6.2, Trinity B7):
 * without that, it would delete a live writer's pre-image just before that
 * writer commits, and the commit would land without history.
 */
import { randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';
import type { InstructionEntry } from '../../models/instruction.js';
import { atomicCreateJson, atomicWriteJson } from '../atomicFs.js';
import { log } from '../logger.js';
import { contentHash, revisionOf } from './contentRevision.js';
import { jsonRevisionAccess, readPersisted, tryCatalogLock } from './jsonCasWrite.js';
import { atomicWriteJsonl, JsonRevisionStore } from './jsonRevisionStore.js';
import { resolveCapture } from './revisionRecord.js';
import { capAfterCapture } from './revisionHardCap.js';
import { captureAttempt, noteCaptureFailed, noteJournalRecovery, noteRevisionMetric } from './revisionMetrics.js';
import { eventsFile, isRevisionId, journalDir, journalFile, quarantineDir, recordFile, revisionFile, revisionsRoot } from './revisionPaths.js';
import type { CaptureMeta, RevisionEvent, RevisionRecord } from './revisionTypes.js';

/** What a purge intent deletes. Each target is bounded by the numbers recorded when it was written. */
export interface PurgeTargets {
  /** The id's revisions numbered `through` and below, and its events numbered `eventSeq` and below. */
  history: boolean;
  /** `.archive/<id>.json`, if its revision is at most `through`. */
  archive: boolean;
  /** `<id>.json`, if its revision is at most `through`. */
  current: boolean;
}

/** The write-ahead intent (design §6.2 step 1). */
export interface JournalIntent {
  v: 1;
  op: 'update' | 'restore-overwrite' | 'remove' | 'purge' | 'move' | 'prune';
  opId: string;
  id: string;
  /** ISO time the intent was written: recovery goes oldest first. */
  at: string;
  /** update / restore-overwrite: the displaced revision N and the new one M. */
  from?: number;
  to?: number;
  /** Projection hashes of the displaced and the new record. */
  oldHash?: string;
  newHash?: string;
  /** `<id>/<N>`: the pre-image this operation writes. */
  snapshot?: string;
  /** Which record the commit replaces. */
  current?: 'active' | 'archive';
  /** move: where the record was, unlinked after the commit. */
  source?: 'active' | 'archive';
  /** restore-overwrite: the archive copy step 3b unlinks, by its revision. */
  archiveRevision?: number;
  /** purge: what to delete, bounded by `through` and `eventSeq`. */
  purge?: PurgeTargets & { through: number; eventSeq: number };
  /** prune: delete revisions through `through`, after appending `anchor` (null: none to append). */
  prune?: { through: number; anchor: Omit<RevisionEvent, 'seq'> | null };
}

/**
 * Test seam: called after each filesystem step of a journaled operation, with
 * the step's name. A crash-point spec exits the process from it.
 * @internal Not part of the public API.
 */
let stepHook: ((step: string) => void) | undefined;
/** @internal Install (or, with no argument, clear) the step hook. */
export function _setJournalStepHook(fn?: (step: string) => void): void { stepHook = fn; }
const step = (name: string): void => { stepHook?.(name); };

/** Arguments of {@link journaledReplace}. */
export interface JournaledReplace {
  op: 'update' | 'restore-overwrite';
  capture: CaptureMeta;
  /** The record as persisted now (revision N): kept as the pre-image. */
  displaced: InstructionEntry;
  /** The record to commit, already numbered M. */
  next: InstructionEntry;
  /** Which file `next` replaces. */
  target: 'active' | 'archive';
  /** restore-overwrite: the archive copy being consumed (unlinked in step 3b). */
  consumedArchive?: InstructionEntry;
}

/**
 * Replace a record and keep its pre-image, journaled (design §6.2). The
 * caller holds the id's catalog lock.
 * @param dir - Instructions directory.
 * @param a - The operation.
 * @returns The revision record written for the pre-image, or null when history
 *   already held it (resolveCapture `'preserved'`): the write then lands with no capture.
 * @throws When a step before the commit point fails; the partial work is undone and nothing is committed.
 * @throws RevisionConflictError when history holds the displaced revision with other content, or pruned it; nothing is written.
 */
export function journaledReplace(dir: string, a: JournaledReplace): RevisionRecord | null {
  const id = a.next.id;
  const store = new JsonRevisionStore(dir);
  const from = revisionOf(a.displaced), to = revisionOf(a.next);
  // resolveCapture validates the capture (opId format, mutationType, numbering)
  // before anything is written or a path is derived from the opId, so both
  // backends refuse a bad capture in the same place (#797 R1 / #798 R4).
  const record = captureAttempt(() => resolveCapture(a.displaced, a.capture, store));
  if (record === 'preserved') {
    // S11 R1: the pre-image is already history's revision N, byte for byte; keep nothing new.
    if (a.consumedArchive) journaledMove(dir, { source: a.consumedArchive, from: 'archive', next: a.next, undoDestination: false });
    else atomicWriteJson(recordFile(dir, id, a.target), a.next);
    noteRevisionMetric('noop');
    return null;
  }
  const intent: JournalIntent = {
    v: 1, op: a.op, opId: a.capture.opId, id, at: new Date().toISOString(),
    from, to, oldHash: contentHash(a.displaced), newHash: contentHash(a.next),
    snapshot: `${id}/${from}`, current: a.target,
    ...(a.consumedArchive ? { archiveRevision: revisionOf(a.consumedArchive) } : {}),
  };
  const intentPath = journalFile(dir, intent.opId);
  let inserted = false;
  try {
    atomicCreateJson(intentPath, intent);
    step('intent');
    store.insert(record);
    inserted = true;
    step('pre-image');
    atomicWriteJson(recordFile(dir, id, a.target), a.next);
  } catch (err) {
    // Before the commit point: undo, so the id is exactly as it was.
    if (inserted) { try { fs.unlinkSync(revisionFile(dir, id, from)); } catch { /* already gone */ } }
    try { fs.unlinkSync(intentPath); } catch { /* never written */ }
    noteCaptureFailed();
    throw err;
  }
  noteRevisionMetric('captured', 1, record.snapshotBytes); // committed (Epic #668 S10)
  step('commit');
  try {
    if (a.consumedArchive) {
      unlinkIfAt(recordFile(dir, id, 'archive'), id, revisionOf(a.consumedArchive));
      step('archive');
    }
    fs.unlinkSync(intentPath);
    step('done');
  } catch (err) {
    // Committed. The intent stays, and recovery finishes the operation.
    log('WARN', `[storage] revision journal: ${a.op} of "${id}" committed but not finalized (${(err as Error).message}); recovery will finish it`);
  }
  capAfterCapture(jsonRevisionAccess(dir), id, () => `json|${path.resolve(dir)}`); // S12 R-A: kept <= the hard cap when a capture returns
  return record;
}

/**
 * Delete the current record and keep it as a revision, journaled (Epic #668 S7,
 * design §8.1). The caller holds the id's catalog lock and has raised its
 * high-water record to the record's revision.
 * @param dir - Instructions directory.
 * @param capture - The remove's capture request.
 * @param displaced - The current record as persisted now (revision N).
 * @returns The revision record written for it, or null when history already
 *   held it (resolveCapture `'preserved'`): the record is then deleted with no capture.
 * @throws When a step before the commit point fails; the partial work is undone.
 * @throws RevisionConflictError when history holds the displaced revision with other content, or pruned it; nothing is deleted.
 */
export function journaledRemove(dir: string, capture: CaptureMeta, displaced: InstructionEntry): RevisionRecord | null {
  const id = displaced.id;
  const store = new JsonRevisionStore(dir);
  const from = revisionOf(displaced);
  const record = captureAttempt(() => resolveCapture(displaced, capture, store)); // validates before any write
  if (record === 'preserved') { // S11 R1: already kept as revision N
    fs.unlinkSync(recordFile(dir, id, 'active'));
    noteRevisionMetric('noop');
    return null;
  }
  const intent: JournalIntent = { v: 1, op: 'remove', opId: capture.opId, id, at: new Date().toISOString(), from, oldHash: contentHash(displaced), snapshot: `${id}/${from}`, current: 'active' };
  const intentPath = journalFile(dir, intent.opId);
  let inserted = false;
  try {
    atomicCreateJson(intentPath, intent);
    step('intent');
    store.insert(record);
    inserted = true;
    step('pre-image');
    fs.unlinkSync(recordFile(dir, id, 'active'));
  } catch (err) {
    if (inserted) { try { fs.unlinkSync(revisionFile(dir, id, from)); } catch { /* already gone */ } }
    try { fs.unlinkSync(intentPath); } catch { /* never written */ }
    noteCaptureFailed();
    throw err;
  }
  noteRevisionMetric('captured', 1, record.snapshotBytes); // committed (Epic #668 S10)
  step('commit');
  try { fs.unlinkSync(intentPath); step('done'); } catch (err) {
    log('WARN', `[storage] revision journal: remove of "${id}" committed but not finalized (${(err as Error).message}); recovery will finish it`);
  }
  capAfterCapture(jsonRevisionAccess(dir), id, () => `json|${path.resolve(dir)}`); // S12 R-A
  return record;
}

/** Recover a remove intent: committed when the current record is gone, aborted when it is still at `from`. */
function decideRemove(dir: string, intentPath: string, intent: JournalIntent, store: JsonRevisionStore, report: RecoveryReport): boolean {
  const { id, from, oldHash } = intent;
  if (!isRev(from) || !oldHash) return false;
  const cur = readPersisted(recordFile(dir, id, 'active'), id);
  const pre = store.get(id, from);
  const preIsOurs = pre !== null && pre.opId === intent.opId;
  if (!cur) {
    if (!preIsOurs) report.findings.push(`"${id}" was removed without its pre-image ${from}; not fabricated`);
    fs.unlinkSync(intentPath);
    report.rolledForward++;
    return true;
  }
  if (revisionOf(cur) !== from || contentHash(cur) !== oldHash) return false;
  if (preIsOurs) fs.unlinkSync(revisionFile(dir, id, from));
  if (!store.listEvents(id).some(e => e.kind === 'recovered-aborted' && e.opId === intent.opId)) {
    store.appendEvent({ id, ts: new Date().toISOString(), kind: 'recovered-aborted', revision: from, opId: intent.opId, actor: null, detail: { op: 'remove' } });
  }
  fs.unlinkSync(intentPath);
  report.rolledBack++;
  return true;
}

/**
 * Purge, journaled (design §6.2): the intent is the commit point. The caller
 * holds the id's catalog lock and has raised its high-water record.
 * @param dir - Instructions directory.
 * @param id - Instruction id.
 * @param opId - Operation id (names the intent).
 * @param targets - What to delete.
 * @returns Revisions and events deleted.
 */
export function journaledPurge(dir: string, id: string, opId: string, targets: PurgeTargets): { revisions: number; events: number } {
  const store = new JsonRevisionStore(dir);
  const nums = store.revisionNumbers(id);
  const events = store.listEvents(id);
  const through = Math.max(nums[nums.length - 1] ?? 0, recordRevision(dir, id, 'active'), recordRevision(dir, id, 'archive'));
  const eventSeq = events.length ? events[events.length - 1].seq : 0;
  const intent: JournalIntent = { v: 1, op: 'purge', opId, id, at: new Date().toISOString(), purge: { ...targets, through, eventSeq } };
  const intentPath = journalFile(dir, opId);
  atomicCreateJson(intentPath, intent);
  step('intent');
  const result = applyPurge(dir, store, intent);
  fs.unlinkSync(intentPath);
  step('done');
  return result;
}

/**
 * The opId of an intent that names no caller operation (a move, an unanchored prune). Not randomUUID:
 * JSON alone writes these intents, and an opId a caller can see must not depend on how many were drawn.
 */
const internalOpId = (op: string): string => `${op}-${randomBytes(12).toString('hex')}`;

/** Arguments of {@link journaledMove}. */
export interface JournaledMove {
  /** The record as persisted where it is now (revision N). */
  source: InstructionEntry;
  /** Where it is now; the other side is its destination. */
  from: 'active' | 'archive';
  /** The record to write at the destination (revision M). */
  next: InstructionEntry;
  /** Whether a failed source unlink deletes the destination again (false when the write replaced a record). */
  undoDestination: boolean;
}

/**
 * Move a record between the catalog and its archive, journaled (S12 B4/B5):
 * archive, and restore without capture. Unjournaled, a crash between the write
 * and the unlink left the id both active and archived, with nothing on disk
 * saying which half to finish. The caller holds the id's catalog lock.
 * @throws When the write or the source unlink fails; the move is undone first.
 */
export function journaledMove(dir: string, m: JournaledMove): void {
  const id = m.next.id;
  const to = m.from === 'active' ? 'archive' : 'active';
  const intent: JournalIntent = {
    v: 1, op: 'move', opId: internalOpId('move'), id, at: new Date().toISOString(), from: revisionOf(m.source), to: revisionOf(m.next),
    oldHash: contentHash(m.source), newHash: contentHash(m.next), source: m.from, current: to,
  };
  const intentPath = journalFile(dir, intent.opId);
  const dest = recordFile(dir, id, to), src = recordFile(dir, id, m.from);
  atomicCreateJson(intentPath, intent);
  step('intent');
  let written = false;
  try {
    atomicWriteJson(dest, m.next);
    written = true;
    step('commit');
    if (fs.existsSync(src)) fs.unlinkSync(src);
  } catch (err) {
    if (written && m.undoDestination) { try { fs.unlinkSync(dest); } catch { /* gone */ } }
    try { fs.unlinkSync(intentPath); } catch { /* gone */ }
    throw err;
  }
  try { fs.unlinkSync(intentPath); step('done'); } catch (err) {
    log('WARN', `[storage] revision journal: move of "${id}" committed but not finalized (${(err as Error).message}); recovery will finish it`);
  }
}

/** Recover a move: committed when the destination holds the moved record, aborted when only the source does. */
function decideMove(dir: string, intentPath: string, intent: JournalIntent, report: RecoveryReport): boolean {
  const { id, from, to, oldHash, newHash, source, current } = intent;
  const side = (s: unknown): s is 'active' | 'archive' => s === 'active' || s === 'archive';
  if (!isRev(from) || !isRev(to) || !oldHash || !newHash || !side(source) || !side(current) || source === current) return false;
  const at = (where: 'active' | 'archive', rev: number, hash: string): boolean => {
    const rec = readPersisted(recordFile(dir, id, where), id);
    return rec !== null && revisionOf(rec) === rev && contentHash(rec) === hash;
  };
  const committed = at(current, to, newHash);
  if (!committed && !at(source, from, oldHash)) return false;
  if (committed && at(source, from, oldHash)) fs.unlinkSync(recordFile(dir, id, source));
  fs.unlinkSync(intentPath);
  if (committed) report.rolledForward++; else report.rolledBack++;
  return true;
}

/**
 * Prune an id's revisions through `through`, journaled (S12 B6). The anchor
 * goes first, then the deletes, oldest first; unjournaled, a crash between
 * them left an anchor over revisions still on disk, a chain_break no later
 * pass was bound to clear. As for purge, the intent is the commit point and
 * recovery finishes it. The caller holds the id's catalog lock.
 * @param anchor - The `pruned` event to append first, or null (a resumed pass, or a vacated id).
 * @returns Revisions deleted.
 */
export function journaledPrune(dir: string, id: string, through: number, anchor: Omit<RevisionEvent, 'seq'> | null): number {
  const store = new JsonRevisionStore(dir);
  const intent: JournalIntent = { v: 1, op: 'prune', opId: anchor?.opId ?? internalOpId('prune'), id, at: new Date().toISOString(), prune: { through, anchor } };
  const intentPath = journalFile(dir, intent.opId);
  atomicCreateJson(intentPath, intent);
  step('intent');
  const deleted = applyPrune(store, id, through, anchor);
  fs.unlinkSync(intentPath);
  step('done');
  return deleted;
}

/**
 * Append the anchor unless one already covers `through`, then delete through it. Idempotent.
 * Only the newest anchor is read (S12 R-A(4) ruling 3): prunes are monotone and retention keeps it.
 */
function applyPrune(store: JsonRevisionStore, id: string, through: number, anchor: Omit<RevisionEvent, 'seq'> | null): number {
  const newest = store.newestEvent(id, 'pruned')?.detail?.through;
  const covered = typeof newest === 'number' && newest >= through;
  if (anchor && !covered) store.appendEvent(anchor);
  return store.pruneThrough(id, through);
}

/** Delete what a purge intent names, never anything newer than it recorded. Idempotent. */
function applyPurge(dir: string, store: JsonRevisionStore, intent: JournalIntent): { revisions: number; events: number } {
  const p = intent.purge as NonNullable<JournalIntent['purge']>;
  const id = intent.id;
  let revisions = 0, events = 0;
  if (p.history) {
    revisions = store.pruneThrough(id, p.through);
    step('history');
    const all = store.listEvents(id);
    const keep = all.filter(e => e.seq > p.eventSeq);
    events = all.length - keep.length;
    const file = eventsFile(dir, id);
    if (!keep.length) { try { fs.unlinkSync(file); } catch { /* none */ } }
    else if (events) atomicWriteJsonl(file, keep);
    if (store.revisionNumbers(id).length === 0 && !keep.length) { try { fs.rmdirSync(path.dirname(file)); } catch { /* not empty or gone */ } }
    step('events');
  }
  if (p.archive) { unlinkIfAt(recordFile(dir, id, 'archive'), id, p.through, true); step('archive'); }
  if (p.current) { unlinkIfAt(recordFile(dir, id, 'active'), id, p.through, true); step('current'); }
  return { revisions, events };
}

/** What one recovery pass did. */
export interface RecoveryReport {
  rolledForward: number;
  rolledBack: number;
  quarantined: number;
  /** Intents whose id lock a live writer held: left for the next pass. */
  skippedHeld: number;
  tmpSwept: number;
  /** Integrity findings (logged at ERROR). Ids and counts only, never content. */
  findings: string[];
}

/** Options for {@link recoverRevisionJournal}. */
export interface RecoveryOptions {
  /**
   * Only sweep `*.tmp` files older than this. A fresh one may belong to a live
   * writer in another process that has not renamed it yet. Default 60 s.
   */
  tmpMinAgeMs?: number;
}

const ATOMIC_TMP = /^\..+\.[0-9a-f]{12}\.tmp$/; // atomicFs: .<name>.<12 hex>.tmp

/**
 * Recover the revision journal of one catalog (design §6.2). Safe to run
 * while other processes write: each intent is decided under its id's lock,
 * and one a live writer holds is skipped. A crash during recovery reruns the
 * same decision.
 * @param dir - Instructions directory.
 * @param opts - See {@link RecoveryOptions}.
 * @returns What was done.
 */
export function recoverRevisionJournal(dir: string, opts: RecoveryOptions = {}): RecoveryReport {
  const report: RecoveryReport = { rolledForward: 0, rolledBack: 0, quarantined: 0, skippedHeld: 0, tmpSwept: 0, findings: [] };
  report.tmpSwept = sweepTmp(dir, opts.tmpMinAgeMs ?? 60_000);
  let names: string[];
  try { names = fs.readdirSync(journalDir(dir)).filter(n => n.endsWith('.json')); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return report; // no journal: nothing in flight
    throw err;
  }
  const intents: Array<{ name: string; intent: JournalIntent | null }> = names.map(name => ({ name, intent: readIntent(path.join(journalDir(dir), name)) }));
  intents.sort((a, b) => (a.intent?.at ?? '').localeCompare(b.intent?.at ?? '') || a.name.localeCompare(b.name));
  for (const { name, intent } of intents) {
    if (!intent || !isRevisionId(intent.id) || `${intent.opId}.json` !== name) {
      quarantine(dir, name, report, 'unreadable or malformed intent');
      continue;
    }
    const res = tryCatalogLock(dir, intent.id, () => decide(dir, name, intent, report));
    if (!res.acquired) report.skippedHeld++;
  }
  if (report.rolledForward || report.rolledBack || report.quarantined || report.skippedHeld) {
    log('INFO', `[storage] revision journal recovery: rolledForward=${report.rolledForward} rolledBack=${report.rolledBack} quarantined=${report.quarantined} skippedHeld=${report.skippedHeld}`);
  }
  for (const f of report.findings) log('ERROR', `[storage] revision integrity finding: ${f}`);
  noteJournalRecovery(report.rolledForward + report.rolledBack, report.findings.length); // Epic #668 S10
  return report;
}

const recovered = new Set<string>();
/**
 * Run recovery once per catalog per process, before its first load.
 * @param dir - Instructions directory.
 */
export function recoverRevisionJournalOnce(dir: string): void {
  const key = path.resolve(dir);
  if (recovered.has(key)) return;
  recovered.add(key);
  try { recoverRevisionJournal(dir); } catch (err) {
    log('ERROR', `[storage] revision journal recovery failed: ${(err as Error).message}`);
  }
}

/** Decide one intent. Runs under the id's lock. */
function decide(dir: string, name: string, intent: JournalIntent, report: RecoveryReport): void {
  const intentPath = path.join(journalDir(dir), name);
  if (!fs.existsSync(intentPath)) return; // another recoverer finished it
  const store = new JsonRevisionStore(dir);
  if (intent.op === 'purge') {
    // #798 R1: a purge is unbounded deletion, so its bounds are validated before
    // anything is applied. `rev > undefined` is always false: an intent without
    // `through` would otherwise delete the whole history and report a clean
    // roll-forward. Anything malformed is quarantined (§6.2), files untouched.
    const p = intent.purge as Partial<PurgeTargets & { through: unknown; eventSeq: unknown }> | undefined;
    const bound = (v: unknown): boolean => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
    if (!p || !bound(p.through) || !bound(p.eventSeq) || typeof p.history !== 'boolean' || typeof p.archive !== 'boolean' || typeof p.current !== 'boolean') {
      quarantine(dir, name, report, `malformed purge intent for "${intent.id}"`);
      return;
    }
    applyPurge(dir, store, intent);
    fs.unlinkSync(intentPath);
    report.rolledForward++;
    return;
  }
  if (intent.op === 'remove') {
    if (!decideRemove(dir, intentPath, intent, store, report)) quarantine(dir, name, report, `"${intent.id}" is at neither side of remove ${intent.from}`);
    return;
  }
  if (intent.op === 'move') {
    if (!decideMove(dir, intentPath, intent, report)) quarantine(dir, name, report, `"${intent.id}" is at neither side of move ${intent.from}->${intent.to}`);
    return;
  }
  if (intent.op === 'prune') {
    // The intent is the commit point: finish it. A malformed one is quarantined, files untouched (#798 R1).
    const p = intent.prune;
    const anchorOk = p?.anchor === null || (typeof p?.anchor === 'object' && p.anchor.kind === 'pruned' && p.anchor.id === intent.id);
    if (!p || !isRev(p.through) || !anchorOk) { quarantine(dir, name, report, `malformed prune intent for "${intent.id}"`); return; }
    applyPrune(store, intent.id, p.through, p.anchor);
    fs.unlinkSync(intentPath);
    report.rolledForward++;
    return;
  }
  const { id, from, to, oldHash, newHash } = intent;
  if ((intent.op !== 'update' && intent.op !== 'restore-overwrite') || !isRev(from) || !isRev(to) || !oldHash || !newHash || (intent.current !== 'active' && intent.current !== 'archive')) {
    quarantine(dir, name, report, `malformed ${intent.op} intent for "${id}"`);
    return;
  }
  const cur = readPersisted(recordFile(dir, id, intent.current), id);
  const pre = store.get(id, from);
  const preIsOurs = pre !== null && pre.opId === intent.opId;
  if (cur && revisionOf(cur) === to && contentHash(cur) === newHash) {
    // Committed: roll forward.
    if (!preIsOurs) report.findings.push(`"${id}" committed revision ${to} without its pre-image ${from}; not fabricated`);
    if (intent.archiveRevision !== undefined) unlinkIfAt(recordFile(dir, id, 'archive'), id, intent.archiveRevision);
    fs.unlinkSync(intentPath);
    report.rolledForward++;
    return;
  }
  if (cur && revisionOf(cur) === from && contentHash(cur) === oldHash) {
    // Not committed: roll back. The caller never got an acknowledgement.
    if (preIsOurs) fs.unlinkSync(revisionFile(dir, id, from));
    if (!store.listEvents(id).some(e => e.kind === 'recovered-aborted' && e.opId === intent.opId)) {
      const ev: Omit<RevisionEvent, 'seq'> = { id, ts: new Date().toISOString(), kind: 'recovered-aborted', revision: from, opId: intent.opId, actor: null, detail: { op: intent.op, to } };
      store.appendEvent(ev);
    }
    fs.unlinkSync(intentPath);
    report.rolledBack++;
    return;
  }
  quarantine(dir, name, report, `"${id}" is at neither side of ${intent.op} ${from}->${to}`);
}

function quarantine(dir: string, name: string, report: RecoveryReport, why: string): void {
  fs.mkdirSync(quarantineDir(dir), { recursive: true });
  try { fs.renameSync(path.join(journalDir(dir), name), path.join(quarantineDir(dir), name)); } catch { /* already moved */ }
  report.quarantined++;
  report.findings.push(`${why}; intent quarantined`);
}

function readIntent(file: string): JournalIntent | null {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8')) as JournalIntent;
    return v && v.v === 1 && typeof v.id === 'string' && typeof v.opId === 'string' ? v : null;
  } catch { return null; } // torn or foreign: quarantined by the caller
}

/** Remove atomicFs temp files left by a crash, in the catalog, its archive and the revision tree. */
function sweepTmp(dir: string, minAgeMs: number): number {
  const now = Date.now();
  let n = 0;
  const sweepDir = (d: string, recurse: boolean): void => {
    let ents: fs.Dirent[];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; } // absent
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (recurse) sweepDir(p, true); continue; }
      if (!ATOMIC_TMP.test(e.name)) continue;
      try { if (now - fs.statSync(p).mtimeMs >= minAgeMs) { fs.unlinkSync(p); n++; } } catch { /* renamed meanwhile */ }
    }
  };
  sweepDir(dir, false);
  sweepDir(path.join(dir, '.archive'), false);
  sweepDir(revisionsRoot(dir), true);
  return n;
}

/** Unlink `file` if it holds `id` at exactly (or, with `atMost`, at most) `revision`. A later record is never touched. */
function unlinkIfAt(file: string, id: string, revision: number, atMost = false): void {
  const rec = readPersisted(file, id);
  if (!rec) return;
  const r = revisionOf(rec);
  if (atMost ? r <= revision : r === revision) { try { fs.unlinkSync(file); } catch { /* gone */ } }
}

function recordRevision(dir: string, id: string, where: 'active' | 'archive'): number {
  const rec = readPersisted(recordFile(dir, id, where), id);
  return rec ? revisionOf(rec) : 0;
}

const isRev = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 1;
