/**
 * History-inclusive export and import (Epic #668 S9; design §12, gate 4;
 * Morpheus rulings R9, R10 on #813).
 *
 * Export (`index_dispatch export` with `includeHistory: true`) returns the
 * versioned `index-server/revision-export` document for 1 to 50 ids, whose
 * ids the caller has already passed through the §6.1 path function. Each
 * item holds the id's current record (null for a tombstone; with
 * `includeArchived`, the archived record, flagged `archived: true`), every
 * kept revision as stored, and every event as stored minus `seq`. Ids with
 * nothing to export, and archived ids without `includeArchived`, are listed
 * in `notFound`. Items are never cut: the 50-id cap is the bound, and the
 * document is not passed through limitResponseSize (R9).
 *
 * Import (`index_import` with `history: true`) takes that document and
 * nothing else. Per item, before anything of it is written:
 *  - `history_invalid` when the item alone fails {@link checkIdHistory} (the
 *    integrity_verify checker; there is no second validator), when a
 *    revision, event or the current record is malformed, or when the current
 *    record's contentRevision is not above the newest imported revision;
 *  - `history_conflict` when a local revision has the same number and other
 *    content, when the local current record matches neither the imported
 *    current nor the imported revision at its own number (it was edited
 *    outside the imported history), or when the item cannot replace the local
 *    record (a tombstone or archived item over a local record, or any item
 *    over a local archived-only record, which would leave a twin);
 *  - `duplicate_op_id` when an opId it adds is held by another local revision;
 *  - `skipped`, writing nothing, when the catalog already holds every imported
 *    revision and more, or the same history and current record.
 * Otherwise the missing revisions and events are appended, the high-water
 * record is raised, and the current record is written at max(its source
 * contentRevision, 1 + max(local high-water, newest imported revision)). An
 * accepted item counts as `imported` (a new id) or `overwritten` (a
 * fast-forward). Nothing is captured: the local current an import displaces
 * is, by the check above, already in the imported history.
 *
 * Every refusal is decided before the item's first write. A store failure
 * after it rolls the item back on SQLite; on JSON it can leave the item
 * part-imported, and importing it again fast-forwards over what landed.
 */
import { InstructionEntry } from '../models/instruction';
import { SCHEMA_VERSION } from '../versioning/schemaVersion';
import { findPackageVersion } from '../utils/version';
import { withRecomputedSourceHash } from './bodyHash';
import { isGovernanceDeniedId } from './governanceDenylist';
import { validateInstructionRecord } from './instructionRecordValidation';
import { log } from './logger';
import { canonicalJson, contentHash, isValidRevision, revisionOf } from './storage/contentRevision';
import { checkIdHistory, duplicateFindings, keptRecords, sortFindings, type CheckedEvent, type IntegrityFinding } from './storage/revisionIntegrity';
import { OP_ID_PATTERN } from './storage/revisionRecord';
import { isMutationType, REVISION_ACTOR_MAX_CHARS, REVISION_EVENT_KINDS, type RevisionRecord } from './storage/revisionTypes';
import type { ArchiveMeta, IInstructionStore } from './storage/types';

export const REVISION_EXPORT_FORMAT = 'index-server/revision-export';
export const REVISION_EXPORT_VERSION = 1;
/** Ids per history export call (§12). */
export const REVISION_EXPORT_MAX_IDS = 50;

type Rec = Record<string, unknown>;

export interface ExportItem {
  id: string;
  current: InstructionEntry | null;
  archived: boolean;
  revisions: RevisionRecord[];
  events: CheckedEvent[];
}

let serverVersion: string | undefined;

/**
 * Whether `ids` is a valid id list for a history export: 1 to 50 strings.
 * @returns The refusal (R9: `invalid_params`), or null.
 */
export function exportIdsRefusal(ids: unknown): Rec | null {
  return Array.isArray(ids) && ids.length >= 1 && ids.length <= REVISION_EXPORT_MAX_IDS && ids.every(i => typeof i === 'string')
    ? null
    : { error: 'invalid_params', action: 'export', reason: `includeHistory requires ids: 1 to ${REVISION_EXPORT_MAX_IDS} instruction ids per call` };
}

/**
 * The §12 document. Reads only.
 * @param store - The catalog store.
 * @param ids - 1 to 50 ids, already checked by {@link exportIdsRefusal} and the §6.1 path function.
 * @param active - The served record of an id (the loaded index), or undefined.
 * @param includeArchived - Export an archived-only id with its archived record (§9 common rule).
 */
export function exportRevisionHistory(store: IInstructionStore, ids: string[], active: (id: string) => InstructionEntry | undefined, includeArchived: boolean): Rec {
  const history = store.revisionAccess().history;
  const items: ExportItem[] = [];
  const notFound: string[] = [];
  for (const id of [...new Set(ids)]) {
    const live = active(id) ?? null;
    const archived = live ? null : store.getArchived(id);
    const events = history.listEvents(id).map(({ seq: _seq, id: _id, ...e }) => e);
    const revisions = keptRecords(history, id);
    if (archived && !includeArchived) { notFound.push(id); continue; }
    if (!live && !archived && !revisions.length && !events.length) { notFound.push(id); continue; }
    items.push({ id, current: live ?? archived, archived: archived !== null, revisions, events });
  }
  serverVersion ??= findPackageVersion(__dirname);
  return {
    format: REVISION_EXPORT_FORMAT,
    formatVersion: REVISION_EXPORT_VERSION,
    exportedAt: new Date().toISOString(),
    source: { serverVersion, schemaVersion: SCHEMA_VERSION },
    items,
    notFound,
  };
}

// ── import ───────────────────────────────────────────────────────────────

export type ImportErrorCode = 'history_invalid' | 'history_conflict' | 'duplicate_op_id' | 'history_import_failed';

/** One accepted item, for the caller's audit row (A-5: id and counts, never content). */
export interface AcceptedItem { id: string; outcome: 'imported' | 'overwritten'; revisions: number; events: number; contentRevision: number | null }

export interface HistoryImportResult {
  imported: number;
  overwritten: number;
  skipped: number;
  total: number;
  /** As index_import reports refusals: each `error` starts with its code (R10). */
  errors: Array<{ id: string; error: string }>;
  accepted: AcceptedItem[];
}

class Refusal extends Error {
  constructor(readonly code: ImportErrorCode, reason: string) { super(reason); }
}

const isIso = (v: unknown): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v));
const isObject = (v: unknown): v is Rec => !!v && typeof v === 'object' && !Array.isArray(v);
const isNullableString = (v: unknown, max = Infinity): boolean => v === null || (typeof v === 'string' && v.length <= max);

/** Shape checks on one exported revision; hashes, numbering and chain are the checker's. */
function checkRecordShape(id: string, r: unknown): RevisionRecord {
  if (!isObject(r)) throw new Refusal('history_invalid', 'a revision is not an object');
  const rec = r as unknown as RevisionRecord;
  if (rec.id !== id || !isObject(rec.snapshot) || rec.snapshot.id !== id) throw new Refusal('history_invalid', 'a revision names another id');
  if (!isValidRevision(rec.revision)) throw new Refusal('history_invalid', 'a revision number is not an integer >= 1');
  if (typeof rec.opId !== 'string' || !OP_ID_PATTERN.test(rec.opId)) throw new Refusal('history_invalid', `revision ${rec.revision} has a malformed opId`);
  if (!isMutationType(rec.mutationType)) throw new Refusal('history_invalid', `revision ${rec.revision} has an unknown mutationType`);
  if (!isIso(rec.capturedAt)) throw new Refusal('history_invalid', `revision ${rec.revision} has no ISO capturedAt`);
  if (!isNullableString(rec.actor, REVISION_ACTOR_MAX_CHARS) || !isNullableString(rec.summary) || !isNullableString(rec.semanticVersion)) {
    throw new Refusal('history_invalid', `revision ${rec.revision} has a malformed actor, summary or semanticVersion`);
  }
  if (typeof rec.sourceHash !== 'string' || typeof rec.projectionHash !== 'string' || typeof rec.snapshotHash !== 'string' || !isNullableString(rec.prevHash)) {
    throw new Refusal('history_invalid', `revision ${rec.revision} is missing a hash`);
  }
  const gap = rec.gap;
  if (gap !== null && !(isObject(gap) && isValidRevision(gap.from) && isValidRevision(gap.to) && gap.from <= gap.to && gap.to < rec.revision)) {
    throw new Refusal('history_invalid', `revision ${rec.revision} declares a malformed gap`);
  }
  if (typeof rec.snapshotBytes !== 'number' || !Number.isSafeInteger(rec.snapshotBytes) || rec.snapshotBytes < 0) {
    throw new Refusal('history_invalid', `revision ${rec.revision} has a malformed snapshotBytes`);
  }
  return rec;
}

function checkEvents(raw: unknown): CheckedEvent[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Refusal('history_invalid', 'events is not an array');
  return raw.map(e => {
    if (!isObject(e) || !(REVISION_EVENT_KINDS as readonly unknown[]).includes(e.kind) || !isIso(e.ts)
      || !(e.revision === null || isValidRevision(e.revision)) || !(e.opId === undefined || isNullableString(e.opId, 128))
      || !(e.actor === undefined || isNullableString(e.actor, REVISION_ACTOR_MAX_CHARS)) || !(e.detail === undefined || e.detail === null || isObject(e.detail))) {
      throw new Refusal('history_invalid', 'an event is malformed');
    }
    return { kind: e.kind as CheckedEvent['kind'], ts: e.ts as string, revision: e.revision as number | null, opId: (e.opId as string | null | undefined) ?? null, actor: (e.actor as string | null | undefined) ?? null, detail: (e.detail as Rec | null | undefined) ?? null };
  });
}

interface CheckedItem { id: string; revisions: RevisionRecord[]; events: CheckedEvent[]; current: InstructionEntry | null; archived: boolean }

const describe = (f: IntegrityFinding): string => `${f.kind}${f.revision !== undefined ? ` at revision ${f.revision}` : f.from !== undefined ? ` ${f.from}..${f.to}` : ''}`;

/** Everything about an item that does not depend on the catalog: its shape, then the integrity checker on it alone. */
function checkItem(item: Rec, id: string): CheckedItem {
  if (!Array.isArray(item.revisions)) throw new Refusal('history_invalid', 'revisions is not an array');
  const revisions = item.revisions.map(r => checkRecordShape(id, r)).sort((a, z) => a.revision - z.revision);
  for (let i = 1; i < revisions.length; i++) {
    if (revisions[i].revision === revisions[i - 1].revision) throw new Refusal('history_invalid', `revision ${revisions[i].revision} appears twice`);
  }
  const events = checkEvents(item.events);
  const archived = item.archived === true;
  let current: InstructionEntry | null = null;
  if (item.current !== null && item.current !== undefined) {
    if (!isObject(item.current) || item.current.id !== id) throw new Refusal('history_invalid', 'current is not a record of this id');
    if (!isValidRevision(item.current.contentRevision)) throw new Refusal('history_invalid', 'current has no contentRevision');
    current = withRecomputedSourceHash({ ...(item.current as unknown as InstructionEntry), body: typeof item.current.body === 'string' ? item.current.body : '' });
    const v = validateInstructionRecord(current);
    if (v.validationErrors.length) throw new Refusal('history_invalid', `current is not a valid record: ${v.validationErrors.slice(0, 3).join('; ')}`);
  } else if (archived) {
    throw new Refusal('history_invalid', 'an archived item needs its archived record in current');
  }
  const newest = revisions.length ? revisions[revisions.length - 1].revision : 0;
  const currentRevision = current ? revisionOf(current) : null;
  // The item alone, as integrity_verify would see it once imported: the import raises its high-water record to `newest`.
  const findings = sortFindings([
    ...checkIdHistory({ id, records: revisions, unreadable: [], events, active: archived ? null : currentRevision, archived: archived ? currentRevision : null, highWater: newest }).findings,
    ...duplicateFindings(revisions.map(r => ({ id, revision: r.revision, opId: r.opId }))),
  ]);
  if (findings.length) throw new Refusal('history_invalid', `the item does not verify: ${findings.slice(0, 3).map(describe).join('; ')}`);
  return { id, revisions, events, current, archived };
}

const ARCHIVE_META_KEYS = ['archivedAt', 'archivedBy', 'archiveReason', 'archiveSource', 'restoreEligible'] as const;
const eventKey = (e: CheckedEvent): string => canonicalJson([e.kind, e.ts, e.revision, e.opId, e.actor, e.detail]);

/** Import one checked item inside its section. @returns the accepted item, or null when it was skipped. */
function importItem(store: IInstructionStore, it: CheckedItem, held: Map<string, string>): AcceptedItem | null {
  const access = store.revisionAccess();
  const { id } = it;
  const local = new Map(access.history.list(id).items.map(s => [s.revision, s] as const));
  const clash = it.revisions.find(r => local.has(r.revision) && local.get(r.revision)!.snapshotHash !== r.snapshotHash);
  if (clash) throw new Refusal('history_conflict', `revision ${clash.revision} is held locally with other content; purge it locally to take the imported history`);
  const fresh = it.revisions.filter(r => !local.has(r.revision));
  if (!fresh.length && local.size > it.revisions.length) return null; // behind the catalog
  const localActive = store.get(id);
  const localArchived = store.getArchived(id);
  const localCurrent = localActive ?? localArchived;
  if (localCurrent) {
    // Only an active item replaces, and only an active record: written over an archived-only id, it would leave an active+archived twin.
    if (!it.current || it.archived || !localActive) {
      throw new Refusal('history_conflict', localActive ? `the catalog holds a record of this id that a ${it.current ? 'archived' : 'removed'} item cannot replace` : 'the id is archived in this catalog; restore it before importing over it');
    }
    const mine = contentHash(localCurrent);
    if (!fresh.length && contentHash(it.current) === mine) return null; // the same history and record
    const atMine = it.revisions.find(r => r.revision === revisionOf(localCurrent));
    if (contentHash(it.current) !== mine && atMine?.projectionHash !== mine) {
      throw new Refusal('history_conflict', 'the local record was edited outside the imported history (it matches neither the imported current nor the imported revision at its number)');
    }
  }
  const seen = new Set<string>();
  for (const r of fresh) {
    const owner = held.get(r.opId);
    if ((owner !== undefined && owner !== `${id}#${r.revision}`) || seen.has(r.opId)) throw new Refusal('duplicate_op_id', `the opId of revision ${r.revision} is already held by another revision`);
    seen.add(r.opId);
  }
  const newest = it.revisions.length ? it.revisions[it.revisions.length - 1].revision : 0;
  const localMark = Math.max(access.highWater(id), localActive ? revisionOf(localActive) : 0, localArchived ? revisionOf(localArchived) : 0);
  if (newest) access.raiseHighWater(id, newest);
  for (const r of fresh) access.history.insert(r);
  const have = new Map<string, number>();
  for (const e of access.history.listEvents(id)) have.set(eventKey(e), (have.get(eventKey(e)) ?? 0) + 1);
  let events = 0;
  for (const e of it.events) {
    const k = eventKey(e);
    const n = have.get(k) ?? 0;
    if (n > 0) { have.set(k, n - 1); continue; }
    access.history.appendEvent({ id, ...e });
    events++;
  }
  let contentRevision: number | null = null;
  if (it.current) {
    contentRevision = Math.max(revisionOf(it.current), 1 + Math.max(localMark, newest));
    writeCurrent(store, it, contentRevision);
    access.raiseHighWater(id, contentRevision);
  }
  for (const r of fresh) held.set(r.opId, `${id}#${r.revision}`);
  return { id, outcome: local.size || localCurrent ? 'overwritten' : 'imported', revisions: fresh.length, events, contentRevision };
}

/** The current record at `contentRevision`: active, or written and archived (only into a catalog without a record of the id). */
function writeCurrent(store: IInstructionStore, it: CheckedItem, contentRevision: number): void {
  if (!it.archived) {
    store.write({ ...it.current!, contentRevision }, { preserveRevision: true });
    return;
  }
  const meta: Rec = {};
  const record: Rec = { ...it.current!, contentRevision };
  for (const k of ARCHIVE_META_KEYS) { if (record[k] !== undefined) meta[k] = record[k]; delete record[k]; }
  store.write(record as unknown as InstructionEntry, { preserveRevision: true });
  store.archive(it.id, meta as ArchiveMeta);
}

/**
 * Import a §12 document.
 * @param store - The catalog store (for writes).
 * @param doc - The caller's `entries`.
 * @param validId - The §6.1 path function the caller's ids must pass (#812).
 * @returns The outcome, or `{ error }` when `doc` is not the §12 document.
 */
export function importRevisionHistory(store: IInstructionStore, doc: unknown, validId: (id: string) => boolean): HistoryImportResult | { error: string; reason: string } {
  if (!isObject(doc) || doc.format !== REVISION_EXPORT_FORMAT || doc.formatVersion !== REVISION_EXPORT_VERSION || !Array.isArray(doc.items)) {
    return { error: 'invalid_history_document', reason: `history: true imports the ${REVISION_EXPORT_FORMAT} document (formatVersion ${REVISION_EXPORT_VERSION}) that export with includeHistory returns, and nothing else` };
  }
  const access = store.revisionAccess();
  const held = new Map<string, string>();
  for (const id of access.history.ids()) for (const s of access.history.list(id).items) held.set(s.opId, `${id}#${s.revision}`);
  const result: HistoryImportResult = { imported: 0, overwritten: 0, skipped: 0, total: doc.items.length, errors: [], accepted: [] };
  for (const raw of doc.items) {
    const id = isObject(raw) && typeof raw.id === 'string' ? raw.id : '';
    const refuse = (code: ImportErrorCode, reason: string): void => { result.errors.push({ id, error: `${code}: ${reason}` }); };
    if (!id || !validId(id)) { refuse('history_invalid', 'the item id is not a valid instruction id'); continue; }
    if (isGovernanceDeniedId(id)) { refuse('history_invalid', 'the item id is reserved for governance'); continue; }
    try {
      const it = checkItem(raw as Rec, id);
      const done = access.inIdSection(id, () => importItem(store, it, held));
      if (!done) { result.skipped++; continue; }
      result.accepted.push(done);
      if (done.outcome === 'imported') result.imported++; else result.overwritten++;
    } catch (err) {
      if (err instanceof Refusal) { refuse(err.code, err.message); continue; }
      // Store errors can carry absolute paths: log them, return none.
      log('ERROR', `[import] history item ${id} failed: ${err instanceof Error ? err.message : String(err)}`);
      refuse('history_import_failed', 'writing the item failed; see the server log');
    }
  }
  return result;
}
