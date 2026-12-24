/**
 * Revision history mutations (Epic #668 S7; design specs/internal/design_668_revision_history.md
 * §9, §8.1, §8.2, §10, §11.4, §11.5; Morpheus rulings D1–D10 on #811).
 *
 *  index_restoreRevision  a kept revision becomes a NEW forward revision
 *                         (1 + high-water); the displaced current is captured
 *                         as `restore-revision`. Content comes from the snapshot
 *                         except version (bumped) and changeLog (appended).
 *  index_pruneRevisions   S8's retention pass, with optional keepLatest/before
 *                         overrides (one prune path), or `purgeAll`: every
 *                         revision and event of one id, records untouched.
 *
 * Admin-tier tools in MUTATION, surfaced via index_dispatch restoreRevision /
 * pruneRevisions; the dispatcher refuses both under INDEX_SERVER_MUTATION=0,
 * dry runs included (D9). index_dispatch is self-validating, so every param is
 * checked here and refused as `invalid_params`, never thrown, and a refusal
 * never echoes a filesystem path.
 *
 * Audit (A-5, D8): exactly one row per real mutation, after commit, carrying
 * ids, revisions, counts and an opId, never content. None for a dry run, a
 * noop, precondition_failed, integrity_failed (S12 B1), invalid_params or notFound.
 */
import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import type { InstructionEntry } from '../../models/instruction';
import { registerHandler } from '../../server/registry';
import { getRuntimeConfig } from '../../config/runtimeConfig';
import { ensureLoaded, getArchivedEntry, getInstructionsDir, invalidate, touchIndexVersion, writeEntry } from '../indexContext';
import { logAudit } from '../auditLog';
import { AUDIT_ACTIONS } from '../auditActions';
import { atomicWriteJson } from '../atomicFs';
import { withRecomputedSourceHash } from '../bodyHash';
import { REVISION_SUMMARY_MAX_CHARS } from '../storage/captureMeta';
import { CONTENT_FIELD_CLASS, PreconditionFailedError, contentHash, isValidExpectedRevision, isValidRevision, revisionOf } from '../storage/contentRevision';
import { recordHashesVerify } from '../storage/revisionIntegrity';
import { purgeAllHistory } from '../storage/revisionLifecycle';
import { noteRevisionMetric } from '../storage/revisionMetrics';
import { pruneRevisions as retentionPass } from '../storage/revisionRetention';
import type { IRevisionStore, RevisionSnapshot } from '../storage/revisionTypes';
import { getStoreForWrite } from '../storage/storeHandles';
import type { IInstructionStore } from '../storage/types';
import { bumpVersion, guard, INVALID_ID_REASON, isCallerInstructionId } from './instructions.shared';

type Rec = Record<string, unknown>;

const BUMPS = ['patch', 'minor', 'major'] as const;
type Bump = (typeof BUMPS)[number];
const CONFLICT_HINT = 'The instruction changed since it was read. Re-read listRevisions and retry against current.contentRevision or current.projectionHash.';
/** Content fields: restored from the snapshot, or dropped when the snapshot has none (§9, Trinity B5). */
const CONTENT_KEYS = (Object.keys(CONTENT_FIELD_CLASS) as (keyof InstructionEntry)[]).filter(k => CONTENT_FIELD_CLASS[k] === 'content');

class ParamError extends Error {}

/**
 * The caller's id, after isCallerInstructionId (§6.1 regex plus containment),
 * the check every id-to-path handler uses (#812). Empty and blank ids are refused (D10).
 */
function callerId(raw: unknown, dir: string): string {
  if (typeof raw !== 'string' || !raw.trim()) throw new ParamError('id must be a non-empty instruction id ([a-z0-9-_], at most 120 chars)');
  if (!isCallerInstructionId(raw, dir)) throw new ParamError(INVALID_ID_REASON);
  return raw;
}

function optional<T>(raw: unknown, ok: (v: unknown) => v is T, message: string): T | undefined {
  if (raw === undefined) return undefined;
  if (!ok(raw)) throw new ParamError(message);
  return raw;
}

const isBool = (v: unknown): v is boolean => typeof v === 'boolean';
const isBump = (v: unknown): v is Bump => (BUMPS as readonly unknown[]).includes(v);

/** A tool body that turns a ParamError into `invalid_params`. */
function withParams(action: string, fn: (p: Rec) => Rec): (p: Rec) => Rec {
  return (p: Rec) => {
    try { return fn(p ?? {}); } catch (err) {
      if (err instanceof ParamError) return { error: 'invalid_params', action, reason: err.message };
      throw err;
    }
  };
}

/** Whether the id has nothing at all: no current, no archived record, no revision and no event. */
function unknownId(id: string, history: IRevisionStore): boolean {
  return !ensureLoaded().byId.has(id) && !getArchivedEntry(id) && history.latest(id) === null && history.listEvents(id).length === 0;
}

// ── restoreRevision ──────────────────────────────────────────────────────

interface RestoreInput { id: string; revision: number; expectedRevision?: number; expectedCurrentHash?: string; reason: string; bump: Bump }

function restoreInput(p: Rec, dir: string): RestoreInput {
  const id = callerId(p.id, dir);
  if (!isValidRevision(p.revision)) throw new ParamError('revision must be an integer revision >= 1 (see listRevisions)');
  const expectedRevision = optional(p.expectedRevision, isValidExpectedRevision, 'expectedRevision must be the current contentRevision (an integer >= 1), or 0 for a removed id');
  const expectedCurrentHash = optional(p.expectedCurrentHash, (v): v is string => typeof v === 'string' && v.length > 0, 'expectedCurrentHash must be the projectionHash listRevisions reports as current');
  if (expectedRevision === undefined && expectedCurrentHash === undefined) throw new ParamError('expectedRevision or expectedCurrentHash is required (D1)');
  if (typeof p.reason !== 'string' || !p.reason.trim()) throw new ParamError('reason is required: say why the revision is restored');
  if (p.reason.length > REVISION_SUMMARY_MAX_CHARS) throw new ParamError(`reason must be at most ${REVISION_SUMMARY_MAX_CHARS} chars`);
  const bump = optional(p.bump, isBump, 'bump must be one of patch, minor, major') ?? 'patch';
  return { id, revision: p.revision, expectedRevision, expectedCurrentHash, reason: p.reason.trim(), bump };
}

function conflict(input: RestoreInput, actualRevision: number | null): Rec {
  return {
    id: input.id, error: 'precondition_failed',
    ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
    ...(input.expectedCurrentHash !== undefined ? { expectedCurrentHash: input.expectedCurrentHash } : {}),
    actualRevision, hint: CONFLICT_HINT,
  };
}

/** The projection minus version and changeLog, the two fields a restore always sets (§9 noop). */
function restoredContentHash(e: Partial<InstructionEntry>): string {
  return contentHash({ ...e, version: undefined, changeLog: undefined } as InstructionEntry);
}

/**
 * The record a restore writes: the current record (or, for a tombstone, the
 * snapshot) with every content field taken from the snapshot, version bumped
 * and one changeLog line appended. createdAt is the current record's, or the
 * snapshot's for a tombstone (T3); updatedAt is now.
 */
function restoredRecord(current: InstructionEntry | null, snapshot: RevisionSnapshot, input: RestoreInput, summary: string): InstructionEntry {
  const now = new Date().toISOString();
  const next: Rec = { ...(current ?? snapshot) };
  for (const k of CONTENT_KEYS) delete next[k];
  for (const k of CONTENT_KEYS) if (snapshot[k] !== undefined) next[k] = structuredClone(snapshot[k]);
  const version = bumpVersion((current ?? snapshot).version, input.bump);
  next.version = version;
  next.changeLog = [...((current ?? snapshot).changeLog ?? []), { version, changedAt: now, summary }];
  next.createdAt = (current ?? snapshot).createdAt;
  next.updatedAt = now;
  delete next.contentRevision; // the store assigns it (1 + high-water)
  return withRecomputedSourceHash(next as unknown as InstructionEntry);
}

function restoreRevision(p: Rec): Rec {
  const dir = getInstructionsDir();
  const input = restoreInput(p, dir);
  const { id, revision } = input;
  const store = getStoreForWrite(dir);
  const history = store.revisionAccess().history;
  const current = ensureLoaded().byId.get(id) ?? null;
  // D4: archived with or without includeArchived; never notFound, which would invite a re-create.
  if (!current && getArchivedEntry(id)) return { error: 'archived', id, hint: `"${id}" is archived: restore it from the archive first (index_dispatch restore), then call restoreRevision.` };
  if (!current && unknownId(id, history)) return { notFound: true, id };
  const kept = history.get(id, revision);
  if (!kept) return { notFound: true, id, revision }; // D3: never captured, pruned, or the current number
  // S12 B1: a snapshot that no longer recomputes to its stored hashes is what integrity_verify reports as
  // snapshot_hash_mismatch; restoring it would make tampered content current. Refused, nothing written.
  if (!recordHashesVerify(kept)) {
    return { error: 'integrity_failed', id, revision, reason: `revision ${revision} no longer matches its stored hash (integrity_verify reports snapshot_hash_mismatch); it is not restored` };
  }
  // D1: every supplied precondition is checked; either mismatch refuses, with actualRevision on both forms.
  const actual = current ? revisionOf(current) : null;
  if ((input.expectedRevision !== undefined && (actual ?? 0) !== input.expectedRevision)
    || (input.expectedCurrentHash !== undefined && (!current || contentHash(current) !== input.expectedCurrentHash))) {
    return conflict(input, actual);
  }
  if (current && restoredContentHash(current) === restoredContentHash(kept.snapshot)) {
    return { error: 'noop', id, revision, contentRevision: actual, reason: `revision ${revision} has the same content as the current record` };
  }
  const summary = `restoreRevision r${revision}: ${input.reason}`.slice(0, REVISION_SUMMARY_MAX_CHARS);
  const next = restoredRecord(current, kept.snapshot, input, summary);
  // writeEntry updates the in-memory record in place (Object.assign); drop the index first so a caller still
  // holding the record get returned keeps the content it read. The index is reloaded after the write.
  invalidate();
  let outcome;
  try {
    // The store re-checks against the persisted row: a writer that moved it since this read is refused.
    outcome = writeEntry(next, { expectedRevision: actual ?? 0, mutation: 'restore-revision', summary });
  } catch (err) {
    if (!(err instanceof PreconditionFailedError)) throw err;
    invalidate();
    return conflict(input, err.actualRevision);
  }
  touchIndexVersion(); invalidate(); ensureLoaded();
  noteRevisionMetric('restored', 1, kept.snapshotBytes); // Epic #668 S10: after the write committed
  const opId = (outcome.captured !== undefined ? history.get(id, outcome.captured)?.opId : undefined) ?? randomUUID();
  logAudit(AUDIT_ACTIONS.RESTORE_REVISION, id, { restoredFrom: revision, contentRevision: outcome.contentRevision, captured: outcome.captured ?? null, version: next.version, bump: input.bump, opId });
  return { id, restoredFrom: revision, contentRevision: outcome.contentRevision, version: next.version, changed: true };
}

// ── pruneRevisions ───────────────────────────────────────────────────────

interface PruneInput { id?: string; dryRun: boolean; keepLatest?: number; beforeMs?: number; before?: string; purgeAll: boolean; confirm: boolean; backupHistory: boolean }

function pruneInput(p: Rec, dir: string): PruneInput {
  if (!isBool(p.dryRun)) throw new ParamError('dryRun is required: true to preview, false to prune (no default)');
  const id = p.id === undefined ? undefined : callerId(p.id, dir); // D10: omitted is a catalog pass, empty is refused
  const keepLatest = optional(p.keepLatest, (v): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1, 'keepLatest must be an integer >= 1');
  const before = optional(p.before, (v): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v)), 'before must be an ISO 8601 timestamp');
  const purgeAll = optional(p.purgeAll, isBool, 'purgeAll must be a boolean') ?? false;
  const confirm = optional(p.confirm, isBool, 'confirm must be a boolean') ?? false;
  const backupHistory = optional(p.backupHistory, isBool, 'backupHistory must be a boolean') ?? false;
  if (purgeAll) {
    if (id === undefined) throw new ParamError('purgeAll requires id: it erases one entry\'s history');
    if (!confirm) throw new ParamError('purgeAll requires confirm: true (run it with dryRun: true first)');
    if (keepLatest !== undefined || before !== undefined) throw new ParamError('purgeAll erases all history: keepLatest and before do not apply');
  }
  // D7: a catalog-wide override trims every entry, so a real one needs confirm like purgeAll. A dry run writes nothing and needs none.
  if (id === undefined && (keepLatest !== undefined || before !== undefined) && !p.dryRun && !confirm) {
    throw new ParamError('keepLatest or before without id prunes every entry: pass confirm: true (run it with dryRun: true first)');
  }
  return { id, dryRun: p.dryRun, keepLatest, before, beforeMs: before === undefined ? undefined : Date.parse(before), purgeAll, confirm, backupHistory };
}

/** Write the id's history (revisions with snapshots, and events) to the backups dir; the path is returned (§9, T7). */
function writeHistoryBackup(id: string, history: IRevisionStore): string {
  const root = getRuntimeConfig().dashboard.admin.backupsDir;
  fs.mkdirSync(root, { recursive: true });
  const file = path.join(root, `revision-history-${id}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  const revisions = history.list(id).items.reverse().map(s => history.get(id, s.revision)).filter(Boolean);
  atomicWriteJson(file, { id, writtenAt: new Date().toISOString(), revisions, events: history.listEvents(id) });
  return file;
}

function purgeAll(input: PruneInput & { id: string }, store: IInstructionStore): Rec {
  const { id } = input;
  const history = store.revisionAccess().history;
  const items = history.list(id).items; // newest first
  const range = items.length ? [{ id, revisions: [items[items.length - 1].revision, items[0].revision] }] : [];
  if (input.dryRun) return { dryRun: true, purgeAll: true, wouldPrune: range, historyWouldErase: items.length };
  const backup = input.backupHistory && items.length ? writeHistoryBackup(id, history) : undefined;
  const erasure = purgeAllHistory(store, id);
  logAudit(AUDIT_ACTIONS.PRUNE_REVISIONS, id, {
    purgeAll: true, revisions: range[0]?.revisions ?? null, historyErased: erasure.erased, eventsErased: erasure.events,
    verified: erasure.verified, opId: randomUUID(), ...(backup ? { backup } : {}),
  });
  return { dryRun: false, purgeAll: true, pruned: range, historyErased: erasure.erased, kept: 0, verified: erasure.verified, ...(backup ? { backup } : {}) };
}

function pruneRevisionsAction(p: Rec): Rec {
  const dir = getInstructionsDir();
  const input = pruneInput(p, dir);
  const store = getStoreForWrite(dir);
  const history = store.revisionAccess().history;
  if (input.id !== undefined && unknownId(input.id, history)) return { notFound: true, id: input.id };
  if (input.purgeAll) return purgeAll(input as PruneInput & { id: string }, store);
  const report = retentionPass(store, { dryRun: input.dryRun, id: input.id, keepLatest: input.keepLatest, beforeMs: input.beforeMs });
  if (input.dryRun) return { dryRun: true, wouldPrune: report.wouldPrune ?? [], hardCapped: report.hardCapped };
  const pruned = report.pruned ?? [];
  // Logical verification (§11.5): no pruned revision is readable afterwards.
  const verified = pruned.every(r => history.list(r.id).items.every(s => s.revision > r.revisions[1]));
  const kept = input.id !== undefined ? history.list(input.id).total : history.stats().revisions;
  if (pruned.length) {
    logAudit(AUDIT_ACTIONS.PRUNE_REVISIONS, pruned.map(r => r.id), {
      pruned, hardCapped: report.hardCapped, scope: input.id !== undefined ? 'id' : 'catalog',
      ...(input.keepLatest !== undefined ? { keepLatest: input.keepLatest } : {}), ...(input.before !== undefined ? { before: input.before } : {}),
      verified, opId: randomUUID(),
    });
  }
  return { dryRun: false, pruned, hardCapped: report.hardCapped, kept, verified };
}

registerHandler('index_restoreRevision', guard('index_restoreRevision', withParams('restoreRevision', restoreRevision)));
registerHandler('index_pruneRevisions', guard('index_pruneRevisions', withParams('pruneRevisions', pruneRevisionsAction)));

export {};
