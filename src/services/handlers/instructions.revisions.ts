/**
 * Revision read actions on index_dispatch (Epic #668 S6; design §9, §8.2, §8.3, §6.1).
 *
 *  listRevisions  an id's kept revisions, newest first, metadata only
 *  getRevision    one revision's snapshot, marked historical + readOnly, windowed as `get`
 *  diffRevisions  content fields that differ, plus a bounded line diff of the body
 *  revisionStatus per-id counts and gaps, or global policy, totals and journal state
 *
 * Dispatcher-local reads, like `get`: not registered tools, in neither mutation
 * set, not in tools/list, and answered whatever INDEX_SERVER_MUTATION and the
 * capture flag say (`captureEnabled` reports the flag). Nothing here writes.
 *
 * The caller's `id` passes the §6.1 path function before any store is touched,
 * on both backends, so a traversal id is refused even where the SQLite store
 * itself would serve it. Refusals are returned as `invalid_params`, never
 * thrown, and never echo the id or a filesystem path.
 */
import fs from 'fs';
import path from 'path';
import type { InstructionEntry } from '../../models/instruction';
import { getRuntimeConfig } from '../../config/runtimeConfig';
import { ensureLoaded, getArchivedEntry, getInstructionsDir } from '../indexContext';
import { computeBodyIntegrityHash } from '../bodyHash';
import { log } from '../logger';
import { JsonFileStore } from '../storage/jsonFileStore';
import { JsonRevisionStore } from '../storage/jsonRevisionStore';
import { lastRevisionCleanup, pruneRevisions } from '../storage/revisionRetention';
import { getCatalogSqliteStore } from '../storage/storeHandles';
import { journalDir, quarantineDir } from '../storage/revisionPaths';
import { revisionCaptureEnabled } from '../storage/revisionRecord';
import { captureStateWindows } from '../storage/revisionCaptureState';
import { lastRevisionIntegrityRun, recordHashesVerify } from '../storage/revisionIntegrity';
import { CONTENT_FIELD_CLASS, canonicalJson, contentHash, isValidRevision, revisionOf } from '../storage/contentRevision';
import type { IRevisionStore, RevisionGap, RevisionRecord, RevisionSummary } from '../storage/revisionTypes';
import type { IInstructionStore } from '../storage/types';
import { clampBodyOffset, INVALID_ID_REASON, isCallerInstructionId, snapWindowEnd } from './instructions.shared';

type Rec = Record<string, unknown>;

const LIST_DEFAULT_LIMIT = 20;
const LIST_MAX_LIMIT = 200;
const DIFF_DEFAULT_LINES = 200;
const DIFF_MAX_LINES = 2000;
const FIELD_MAX_CHARS = 2000;
const DIFF_CONTEXT = 3;
const STATUS_RECENT_EVENTS = 20;
/** Myers work bound: edit distance cap, and (lines x distance) cap. Past it the changed middle is shown as one replace. */
const MYERS_MAX_D = 1000;
const MYERS_MAX_WORK = 20_000_000;

/** Content fields compared by diffRevisions; body has its own line diff. */
const DIFF_FIELDS = (Object.keys(CONTENT_FIELD_CLASS) as (keyof InstructionEntry)[])
  .filter(k => CONTENT_FIELD_CLASS[k] === 'content' && k !== 'body').sort();

class ParamError extends Error {}

function invalid(action: string, reason: string): Rec {
  return { error: 'invalid_params', reason, action };
}

/** The caller's id, after the §6.1 regex and containment check. Throws ParamError without naming the id. */
function checkedId(raw: unknown, dir: string): string {
  if (typeof raw !== 'string' || !raw) throw new ParamError('id is required: a lowercase instruction id ([a-z0-9-_], at most 120 chars)');
  if (!isCallerInstructionId(raw, dir)) throw new ParamError(INVALID_ID_REASON);
  return raw;
}

function checkedRevision(raw: unknown, name: string): number {
  if (!isValidRevision(raw)) throw new ParamError(`${name} must be an integer revision >= 1`);
  return raw;
}

function checkedIso(raw: unknown, name: string): string | undefined {
  if (raw === undefined) return undefined;
  const t = typeof raw === 'string' ? Date.parse(raw) : NaN;
  if (!Number.isFinite(t)) throw new ParamError(`${name} must be an ISO 8601 timestamp`);
  return new Date(t).toISOString();
}

/** An optional integer in [min, +inf), clamped to `max`; `fallback` when absent. */
function checkedCount(raw: unknown, name: string, min: number, max: number, fallback: number): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < min) throw new ParamError(`${name} must be an integer >= ${min}`);
  return Math.min(raw, max);
}

/**
 * The revision store of the configured backend, read-only use. JSON history
 * lives under the catalog dir; SQLite history in the catalog DB (opened
 * read-only under INDEX_SERVER_MUTATION=0).
 */
function revisionStore(dir: string): IRevisionStore | null {
  if (getRuntimeConfig().storage?.backend !== 'sqlite') return new JsonRevisionStore(dir);
  return getCatalogSqliteStore(dir, { open: true })?.revisions() ?? null;
}

type Subject =
  | { kind: 'record'; entry: InstructionEntry }
  | { kind: 'tombstone' }
  | { kind: 'notFound'; archived: boolean };

/**
 * What `id` is now: an active record, an archived one (only with
 * includeArchived, as `get`), a tombstone (history but no record, §8.2), or
 * nothing.
 */
function subjectOf(id: string, store: IRevisionStore, includeArchived: boolean): Subject {
  const active = ensureLoaded().byId.get(id);
  if (active) return { kind: 'record', entry: active };
  const archived = getArchivedEntry(id);
  if (archived) return includeArchived ? { kind: 'record', entry: archived } : { kind: 'notFound', archived: true };
  if (store.latest(id) !== null || store.listEvents(id).length > 0) return { kind: 'tombstone' };
  return { kind: 'notFound', archived: false };
}

function notFound(id: string, s: { archived: boolean }, extra: Rec = {}): Rec {
  return s.archived
    ? { notFound: true, id, ...extra, hint: `"${id}" is archived: pass includeArchived: true to read its history.` }
    : { notFound: true, id, ...extra };
}

/**
 * The catalog store of the configured backend, for S8's dry run. Constructing
 * it and planning a dry run take no lock and write nothing.
 */
function catalogStore(dir: string): IInstructionStore | null {
  if (getRuntimeConfig().storage?.backend !== 'sqlite') return new JsonFileStore(dir);
  return getCatalogSqliteStore(dir, { open: true });
}

/**
 * How many kept revisions the retention engine would prune now, for one id or
 * the catalog. It is S8's own dry run (§10), so the rule is stated once. A
 * returned range is a prefix, so its count is the kept revisions up to its end,
 * not end - start + 1: a declared capture gap can sit inside it.
 */
function pendingPruneOf(dir: string, history: IRevisionStore, id?: string): number {
  const catalog = catalogStore(dir);
  if (!catalog) return 0;
  const { wouldPrune = [] } = pruneRevisions(catalog, { dryRun: true, ...(id !== undefined ? { id } : {}) });
  let n = 0;
  for (const { id: one, revisions: [, through] } of wouldPrune) n += history.list(one).items.filter(s => s.revision <= through).length;
  return n;
}

function listItem(s: RevisionSummary): Rec {
  return {
    revision: s.revision, capturedAt: s.capturedAt, mutationType: s.mutationType, actor: s.actor, summary: s.summary,
    semanticVersion: s.semanticVersion, sourceHash: s.sourceHash, snapshotHash: s.snapshotHash, snapshotBytes: s.snapshotBytes,
    ...(s.gap ? { gap: s.gap } : {}),
  };
}

function currentOf(subject: Subject): Rec | null {
  return subject.kind === 'record' ? { contentRevision: revisionOf(subject.entry), projectionHash: contentHash(subject.entry) } : null;
}

/**
 * A kept revision's snapshot. The stores return a record whose snapshot is not
 * an object as it is (integrity_verify reports it as snapshot_hash_mismatch),
 * so a read serves none of it: it fails as any unreadable revision does. So
 * does an object edited in place, which no longer recomputes to its stored
 * hashes: restoreRevision refuses it (integrity_failed), and a read does not
 * present it as history either (#836).
 */
function snapshotOf(rec: RevisionRecord, id: string, revision: number): Rec {
  const s: unknown = rec.snapshot;
  if (!s || typeof s !== 'object' || Array.isArray(s)) throw new Error(`revision ${revision} of "${id}" has no snapshot object`);
  if (!recordHashesVerify(rec)) throw new Error(`revision ${revision} of "${id}" no longer matches its stored hash (snapshot_hash_mismatch)`);
  return s as Rec;
}

// ── listRevisions ────────────────────────────────────────────────────────

function listRevisions(p: Rec, dir: string, store: IRevisionStore): Rec {
  const id = checkedId(p.id, dir);
  const limit = checkedCount(p.limit, 'limit', 1, LIST_MAX_LIMIT, LIST_DEFAULT_LIMIT);
  const offset = checkedCount(p.offset, 'offset', 0, Number.MAX_SAFE_INTEGER, 0);
  const since = checkedIso(p.since, 'since');
  const until = checkedIso(p.until, 'until');
  const subject = subjectOf(id, store, p.includeArchived === true);
  if (subject.kind === 'notFound') return notFound(id, subject);
  const all = store.list(id).items; // newest first
  const matching = all.filter(s => (!since || s.capturedAt >= since) && (!until || s.capturedAt <= until));
  return {
    id,
    current: currentOf(subject),
    total: matching.length,
    items: matching.slice(offset, offset + limit).map(listItem),
    retention: {
      kept: all.length,
      oldestCapturedAt: all.length ? all[all.length - 1].capturedAt : null,
      pendingPrune: pendingPruneOf(dir, store, id),
    },
    captureEnabled: revisionCaptureEnabled(),
  };
}

// ── getRevision ──────────────────────────────────────────────────────────

function getRevision(p: Rec, dir: string, store: IRevisionStore): Rec {
  const id = checkedId(p.id, dir);
  const revision = checkedRevision(p.revision, 'revision');
  const subject = subjectOf(id, store, p.includeArchived === true);
  if (subject.kind === 'notFound') return notFound(id, subject, { revision });
  const rec = store.get(id, revision);
  if (!rec) return { notFound: true, id, revision };
  const snapshot = snapshotOf(rec, id, revision);
  const body = typeof snapshot.body === 'string' ? snapshot.body : '';
  // The same window as `get` (applyBodyPagination): clamped, surrogate-safe, bodyLimit <= 0 = the rest.
  const bo = typeof p.bodyOffset === 'number' && Number.isFinite(p.bodyOffset) ? p.bodyOffset : undefined;
  const bl = typeof p.bodyLimit === 'number' && Number.isFinite(p.bodyLimit) ? p.bodyLimit : undefined;
  const offset = clampBodyOffset(body, bo);
  const end = snapWindowEnd(body, offset, bl !== undefined && bl > 0 ? offset + Math.trunc(bl) : body.length);
  return {
    id, revision, historical: true, readOnly: true,
    capturedAt: rec.capturedAt, mutationType: rec.mutationType, actor: rec.actor, summary: rec.summary,
    snapshotHash: rec.snapshotHash, prevHash: rec.prevHash,
    entry: { ...snapshot, body: body.slice(offset, end) },
    bodyLength: body.length, bodyOffset: offset, bodyTruncated: end < body.length,
  };
}

// ── diffRevisions ────────────────────────────────────────────────────────

/** A field value, cut to FIELD_MAX_CHARS (non-strings as canonical JSON). */
function cutValue(v: unknown): { value: unknown; cut: boolean } {
  if (typeof v === 'string') {
    if (v.length <= FIELD_MAX_CHARS) return { value: v, cut: false };
    return { value: v.slice(0, snapWindowEnd(v, 0, FIELD_MAX_CHARS)), cut: true };
  }
  if (v === undefined) return { value: null, cut: false };
  const json = canonicalJson(v);
  return json.length <= FIELD_MAX_CHARS ? { value: v, cut: false } : { value: json.slice(0, FIELD_MAX_CHARS), cut: true };
}

/** The content fields whose values differ; absent, null and [] are equal (as the projection hash). */
function fieldDiff(from: Rec, to: Rec): Rec[] {
  const absent = (v: unknown) => v === undefined || v === null || (Array.isArray(v) && v.length === 0);
  const out: Rec[] = [];
  for (const field of DIFF_FIELDS) {
    const a = absent(from[field]) ? undefined : from[field];
    const b = absent(to[field]) ? undefined : to[field];
    if (canonicalJson(a ?? null) === canonicalJson(b ?? null)) continue;
    const ca = cutValue(a), cb = cutValue(b);
    out.push({ field, from: ca.value, to: cb.value, ...(ca.cut || cb.cut ? { truncated: true } : {}) });
  }
  return out;
}

type Op = { kind: ' ' | '-' | '+'; a: number; b: number };

/**
 * Myers' O((N+M)D) shortest edit script between line arrays, or null when the
 * edit distance passes `maxD` (the caller then falls back to a block replace).
 */
function myers(A: string[], B: string[], maxD: number): Op[] | null {
  const N = A.length, M = B.length, max = N + M;
  if (max === 0) return [];
  const off = max + 1;
  const V = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  for (let d = 0; d <= max; d++) {
    if (d > maxD) return null;
    trace.push(V.slice(off - d - 1, off + d + 2)); // k in [-d-1, d+1], stored at k + d + 1
    for (let k = -d; k <= d; k += 2) {
      let x = (k === -d || (k !== d && V[off + k - 1] < V[off + k + 1])) ? V[off + k + 1] : V[off + k - 1] + 1;
      let y = x - k;
      while (x < N && y < M && A[x] === B[y]) { x++; y++; }
      V[off + k] = x;
      if (x >= N && y >= M) return backtrack(trace, N, M);
    }
  }
  return null;
}

function backtrack(trace: Int32Array[], N: number, M: number): Op[] {
  const ops: Op[] = [];
  let x = N, y = M;
  for (let d = trace.length - 1; d >= 0; d--) {
    const v = trace[d];
    const at = (k: number) => v[k + d + 1];
    const k = x - y;
    const prevK = (k === -d || (k !== d && at(k - 1) < at(k + 1))) ? k + 1 : k - 1;
    const prevX = at(prevK), prevY = prevX - prevK;
    while (x > prevX && y > prevY) { ops.push({ kind: ' ', a: x - 1, b: y - 1 }); x--; y--; }
    if (d > 0) {
      if (x === prevX) ops.push({ kind: '+', a: x, b: y - 1 });
      else ops.push({ kind: '-', a: x - 1, b: y });
    }
    x = prevX; y = prevY;
  }
  return ops.reverse();
}

/** Line edit script: common prefix and suffix trimmed, Myers on the rest, bounded. */
function editScript(a: string[], b: string[]): Op[] {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const A = a.slice(pre, a.length - suf), B = b.slice(pre, b.length - suf);
  const maxD = Math.min(MYERS_MAX_D, Math.floor(MYERS_MAX_WORK / (A.length + B.length + 1)));
  let mid = myers(A, B, maxD);
  if (!mid) mid = [...A.map((_, i) => ({ kind: '-' as const, a: i, b: 0 })), ...B.map((_, j) => ({ kind: '+' as const, a: A.length, b: j }))];
  const ops: Op[] = [];
  for (let i = 0; i < pre; i++) ops.push({ kind: ' ', a: i, b: i });
  for (const o of mid) ops.push({ kind: o.kind, a: o.a + pre, b: o.b + pre });
  for (let i = 0; i < suf; i++) ops.push({ kind: ' ', a: a.length - suf + i, b: b.length - suf + i });
  return ops;
}

/**
 * Unified-style hunks (DIFF_CONTEXT lines of context), at most `maxLines`
 * lines in total, context included. Starts are 1-based line numbers.
 */
function bodyHunks(a: string[], b: string[], maxLines: number): { hunks: Rec[]; truncated: boolean } {
  const ops = editScript(a, b);
  const changed = ops.map((o, i) => (o.kind === ' ' ? -1 : i)).filter(i => i >= 0);
  const ranges: Array<[number, number]> = [];
  for (const i of changed) {
    const lo = Math.max(0, i - DIFF_CONTEXT), hi = Math.min(ops.length - 1, i + DIFF_CONTEXT);
    const last = ranges[ranges.length - 1];
    if (last && lo <= last[1] + 1) last[1] = Math.max(last[1], hi); else ranges.push([lo, hi]);
  }
  const hunks: Rec[] = [];
  let budget = maxLines;
  for (const [lo, hi] of ranges) {
    if (budget <= 0) return { hunks, truncated: true };
    const take = Math.min(hi - lo + 1, budget);
    const slice = ops.slice(lo, lo + take);
    const lines = slice.map(o => o.kind === '+' ? `+${b[o.b]}` : `${o.kind}${a[o.a]}`);
    hunks.push({
      fromStart: ops[lo].a + 1, fromLines: slice.filter(o => o.kind !== '+').length,
      toStart: ops[lo].b + 1, toLines: slice.filter(o => o.kind !== '-').length,
      lines,
    });
    budget -= take;
    if (take < hi - lo + 1) return { hunks, truncated: true };
  }
  return { hunks, truncated: false };
}

function diffRevisions(p: Rec, dir: string, store: IRevisionStore): Rec {
  const id = checkedId(p.id, dir);
  const from = checkedRevision(p.from, 'from');
  const toRaw = p.to === undefined ? 'current' : p.to;
  const to = toRaw === 'current' ? 'current' : checkedRevision(toRaw, 'to (a revision, or "current")');
  const maxLines = checkedCount(p.maxBodyLines, 'maxBodyLines', 1, DIFF_MAX_LINES, DIFF_DEFAULT_LINES);
  const subject = subjectOf(id, store, p.includeArchived === true);
  if (subject.kind === 'notFound') return notFound(id, subject);
  const fromRec = store.get(id, from);
  if (!fromRec) return { notFound: true, id, revision: from };
  const fromSnapshot = snapshotOf(fromRec, id, from);
  let toSide: { content: Rec; body: string; sourceHash: string; revision: number };
  if (to === 'current') {
    if (subject.kind !== 'record') return { notFound: true, id, to: 'current', hint: `"${id}" has no current record (removed); diff two revisions with to: <revision>.` };
    const body = typeof subject.entry.body === 'string' ? subject.entry.body : '';
    toSide = { content: subject.entry as unknown as Rec, body, sourceHash: computeBodyIntegrityHash(body), revision: revisionOf(subject.entry) };
  } else {
    const toRec = store.get(id, to);
    if (!toRec) return { notFound: true, id, revision: to };
    const toSnapshot = snapshotOf(toRec, id, to);
    const body = typeof toSnapshot.body === 'string' ? toSnapshot.body : '';
    toSide = { content: toSnapshot, body, sourceHash: toRec.sourceHash, revision: to };
  }
  const fromBody = typeof fromSnapshot.body === 'string' ? fromSnapshot.body : '';
  const changed = fromBody !== toSide.body;
  const { hunks, truncated } = changed ? bodyHunks(fromBody.split('\n'), toSide.body.split('\n'), maxLines) : { hunks: [], truncated: false };
  return {
    id, from, to, ...(to === 'current' ? { toRevision: toSide.revision } : {}),
    fields: fieldDiff(fromSnapshot, toSide.content),
    body: {
      changed, fromSourceHash: fromRec.sourceHash, toSourceHash: toSide.sourceHash,
      fromLength: fromBody.length, toLength: toSide.body.length, hunks, truncated,
    },
  };
}

// ── revisionStatus ───────────────────────────────────────────────────────

function gapsOf(items: RevisionSummary[]): RevisionGap[] {
  return items.filter(s => s.gap).map(s => ({ from: s.gap!.from, to: s.gap!.to })).sort((x, y) => x.from - y.from);
}

const edge = (s: RevisionSummary | undefined): Rec | null => (s ? { revision: s.revision, capturedAt: s.capturedAt } : null);

/** JSON journal state: pending write-ahead intents and quarantined ones. SQLite commits in one transaction and has none. */
function journalState(dir: string): { pendingIntents: number; quarantined: number } {
  if (getRuntimeConfig().storage?.backend === 'sqlite') return { pendingIntents: 0, quarantined: 0 };
  const count = (d: string) => { try { return fs.readdirSync(d).filter(n => n.endsWith('.json') && fs.statSync(path.join(d, n)).isFile()).length; } catch { return 0; } };
  return { pendingIntents: count(journalDir(dir)), quarantined: count(quarantineDir(dir)) };
}

function revisionStatus(p: Rec, dir: string, store: IRevisionStore): Rec {
  if (p.id !== undefined) {
    const id = checkedId(p.id, dir);
    const subject = subjectOf(id, store, p.includeArchived === true);
    if (subject.kind === 'notFound') return notFound(id, subject);
    const items = store.list(id).items;
    const stats = store.stats(id);
    const events = store.listEvents(id);
    return {
      id, count: stats.revisions, bytes: stats.bytes,
      oldest: edge(items[items.length - 1]), newest: edge(items[0]),
      pendingPrune: pendingPruneOf(dir, store, id),
      declaredGaps: gapsOf(items),
      events: { total: events.length, recent: events.slice(-STATUS_RECENT_EVENTS).reverse() },
      captureEnabled: revisionCaptureEnabled(),
    };
  }
  const { enabled, maxPerEntry, retentionDays, hardCapPerEntry, cleanupIntervalMs } = getRuntimeConfig().revision;
  const totals = store.stats();
  return {
    captureEnabled: enabled,
    policy: { maxPerEntry, retentionDays, hardCapPerEntry, cleanupIntervalMs },
    totals: { ids: totals.ids, revisions: totals.revisions, bytes: totals.bytes },
    pendingPrune: pendingPruneOf(dir, store),
    lastCleanup: lastRevisionCleanup(),
    journal: journalState(dir),
    captureStateWindows: captureStateWindows(dir), // S9: windows when capture was off
    integrity: lastRevisionIntegrityRun(dir), // S9: the last integrity_verify run in this process
  };
}

// ── revisionCatalog (dashboard Revisions tab, #842) ──────────────────────

const CATALOG_RECENT_DEFAULT = 50;
const CATALOG_RECENT_MAX = 200;

type Activity = { row: Rec; ts: string; id: string; order: number };

/** Newest first by time; ties by id, then the higher revision or event seq, so the order is stable. */
function newestFirst(a: Activity, b: Activity): number {
  if (a.ts !== b.ts) return a.ts < b.ts ? 1 : -1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return b.order - a.order;
}

/**
 * Every id with kept history, and the newest captures and lifecycle events
 * across the catalog: the question no index_dispatch revision action answers,
 * since each takes an id. Metadata only, never a snapshot; nothing here writes.
 * `status` says whether the id has a current record, an archived one, or none
 * (removed with its history kept, which the Instructions list cannot reach).
 */
export function revisionCatalog(opts: { recent?: number } = {}): Rec {
  const recentLimit = Math.min(Math.max(1, Math.trunc(opts.recent ?? CATALOG_RECENT_DEFAULT)), CATALOG_RECENT_MAX);
  const dir = getInstructionsDir();
  try {
    const store = revisionStore(dir);
    if (!store) return { error: 'catalog_store_unavailable', reason: 'the SQLite catalog DB could not be opened; see the server log' };
    const active = ensureLoaded().byId;
    const items: Rec[] = [];
    let recent: Activity[] = [];
    for (const id of store.ids()) {
      const kept = store.list(id).items; // newest first
      const events = store.listEvents(id); // oldest first
      const stats = store.stats(id);
      const newest = kept[0];
      const lastEvent = events[events.length - 1];
      items.push({
        id,
        status: active.has(id) ? 'active' : getArchivedEntry(id) ? 'archived' : 'removed',
        revisions: stats.revisions, bytes: stats.bytes,
        newestRevision: newest ? newest.revision : null,
        newestCapturedAt: newest ? newest.capturedAt : null,
        oldestCapturedAt: kept.length ? kept[kept.length - 1].capturedAt : null,
        lastMutationType: newest ? newest.mutationType : null,
        events: events.length,
        lastEvent: lastEvent ? { kind: lastEvent.kind, ts: lastEvent.ts, revision: lastEvent.revision } : null,
      });
      for (const s of kept.slice(0, recentLimit)) {
        recent.push({ ts: s.capturedAt, id, order: s.revision, row: { type: 'revision', id, ts: s.capturedAt, revision: s.revision, mutationType: s.mutationType, actor: s.actor, summary: s.summary } });
      }
      for (const e of events.slice(-recentLimit)) {
        recent.push({ ts: e.ts, id, order: e.seq, row: { type: 'event', id, ts: e.ts, revision: e.revision, kind: e.kind, actor: e.actor } });
      }
      // Only the newest recentLimit can survive the final cut: keep the buffer bounded.
      if (recent.length > recentLimit * 4) recent = recent.sort(newestFirst).slice(0, recentLimit);
    }
    const totals = store.stats();
    return {
      captureEnabled: revisionCaptureEnabled(),
      totals: { ids: totals.ids, revisions: totals.revisions, bytes: totals.bytes },
      items,
      recent: recent.sort(newestFirst).slice(0, recentLimit).map(a => a.row),
      recentLimit,
    };
  } catch (err) {
    // Store errors can carry absolute paths: log them, return none.
    log('ERROR', `[revisions] revisionCatalog failed: ${err instanceof Error ? err.message : String(err)}`);
    return { error: 'revision_read_failed', reason: 'reading revision history failed; see the server log' };
  }
}

// ── dispatch entry ───────────────────────────────────────────────────────

type ReadAction = (p: Rec, dir: string, store: IRevisionStore) => Rec;

function run(action: string, fn: ReadAction, p: Rec): Rec {
  const dir = getInstructionsDir();
  try {
    // Validate the id before opening any store: a refused read touches nothing.
    if (p.id !== undefined || action !== 'revisionStatus') checkedId(p.id, dir);
    const store = revisionStore(dir);
    if (!store) return { error: 'catalog_store_unavailable', action, reason: 'the SQLite catalog DB could not be opened; see the server log' };
    return fn(p, dir, store);
  } catch (err) {
    if (err instanceof ParamError) return invalid(action, err.message);
    // Store errors can carry absolute paths: log them, return none.
    log('ERROR', `[revisions] ${action} failed: ${err instanceof Error ? err.message : String(err)}`);
    return { error: 'revision_read_failed', action, reason: 'reading revision history failed; see the server log' };
  }
}

/** Merged into instructionActions (instructions.query.ts), so the dispatcher treats them as reads like `get`. */
export const revisionReadActions = {
  listRevisions: (p: Rec) => run('listRevisions', listRevisions, p),
  getRevision: (p: Rec) => run('getRevision', getRevision, p),
  diffRevisions: (p: Rec) => run('diffRevisions', diffRevisions, p),
  revisionStatus: (p: Rec) => run('revisionStatus', revisionStatus, p ?? {}),
};
