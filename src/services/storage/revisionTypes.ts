/**
 * Revision history: the backend-neutral record types and store interface
 * (Epic #668 S2; design specs/internal/design_668_revision_history.md).
 *
 * Types only. The SQLite store (S3, sqliteRevisionStore.ts) and the JSON store
 * (S4, jsonRevisionStore.ts) implement {@link IRevisionStore}; capture is wired
 * through the S1 write primitive in S5 and stays behind
 * INDEX_SERVER_REVISION_HISTORY_ENABLED (default on since S11).
 *
 * Field names follow the §7 DDL in camelCase; the JSON backend stores the same
 * fields per revision file (§6.1). Nothing here may hold telemetry or
 * lifecycle fields: a snapshot is exactly projectSnapshot() (contentRevision.ts).
 */
import type { InstructionEntry } from '../../models/instruction.js';

/**
 * Which write path produced a revision. A persisted closed enum: the values
 * are the right-hand column of design §5.3, and changing one changes stored
 * data (revisionTypes.spec.ts pins it).
 */
export const MUTATION_TYPES = [
  'add-overwrite',
  'patch',
  'governance',
  'import',
  'enrich',
  'repair',
  'groom',
  'normalize',
  'promote',
  'dashboard',
  'archive-edit',
  'restore-revision',
  'restore-overwrite',
  'remove',
  'seed-upgrade',
  'auto-split',
] as const;
export type MutationType = (typeof MUTATION_TYPES)[number];

/**
 * Whether `v` is a member of {@link MUTATION_TYPES}.
 * @param v - Candidate value (e.g. read back from storage or import input).
 * @returns True only for an exact enum member.
 */
export function isMutationType(v: unknown): v is MutationType {
  return typeof v === 'string' && (MUTATION_TYPES as readonly string[]).includes(v);
}

/** Timeline event kinds (design §7). Events carry no content snapshot. */
export const REVISION_EVENT_KINDS = ['archived', 'restored', 'removed', 'pruned', 'recovered-aborted'] as const;
export type RevisionEventKind = (typeof REVISION_EVENT_KINDS)[number];

/**
 * Maximum length of `actor` on a revision or event (§11.4). An actor comes only
 * from explicit caller input or the client's self-reported identity, never
 * from the OS account, hostname or IP address.
 */
export const REVISION_ACTOR_MAX_CHARS = 200;

/**
 * Capture request carried by a write when capture is on (design §5.2). The
 * store records it on the revision that holds the displaced pre-image.
 */
export interface CaptureMeta {
  /** Unique per operation; the revision's `opId` (UNIQUE in storage). */
  opId: string;
  mutationType: MutationType;
  /** At most {@link REVISION_ACTOR_MAX_CHARS} chars; see that constant for provenance. */
  actor?: string;
  summary?: string;
}

/**
 * The content of one revision: the §4.1 snapshot projection (key, content and
 * snapshot fields; never lifecycle or telemetry). Produced by projectSnapshot().
 */
export type RevisionSnapshot = Partial<InstructionEntry> & Pick<InstructionEntry, 'id'>;

/** A declared, uncaptured revision range (design §8.3): `from`..`to` inclusive. */
export interface RevisionGap {
  from: number;
  to: number;
}

/**
 * Revision metadata without the snapshot: what list operations return, so a
 * listing never reads snapshot bodies (§7 places `snapshot` last for this).
 */
export interface RevisionSummary {
  id: string;
  /** The contentRevision this snapshot was at. Unique per id. */
  revision: number;
  opId: string;
  /** ISO timestamp. Not guaranteed monotonic across processes (§10.1). */
  capturedAt: string;
  mutationType: MutationType;
  actor: string | null;
  summary: string | null;
  /** The snapshot's semver `version`. */
  semanticVersion: string | null;
  /** Recomputed from the snapshot body (#684), never copied. */
  sourceHash: string;
  /** Projection hash of the snapshot (contentHash). */
  projectionHash: string;
  /** sha256 of the canonical snapshot JSON. */
  snapshotHash: string;
  /** snapshotHash of the previous kept revision of this id; null for the first. */
  prevHash: string | null;
  gap: RevisionGap | null;
  snapshotBytes: number;
}

/** One stored revision: metadata plus its snapshot. */
export interface RevisionRecord extends RevisionSummary {
  snapshot: RevisionSnapshot;
}

/** A timeline event on an id (design §7, `instruction_revision_events`). */
export interface RevisionEvent {
  id: string;
  /** Per-id sequence, assigned by the store. */
  seq: number;
  /** ISO timestamp. */
  ts: string;
  kind: RevisionEventKind;
  revision: number | null;
  opId: string | null;
  actor: string | null;
  /** Bounded metadata; never content. */
  detail: Record<string, unknown> | null;
}

/** Filters for {@link IRevisionStore.list} (the §9 `listRevisions` params). */
export interface RevisionListQuery {
  limit?: number;
  offset?: number;
  /** ISO lower bound on capturedAt, inclusive. */
  since?: string;
  /** ISO upper bound on capturedAt, inclusive. */
  until?: string;
}

/** A page of revision metadata, newest first. */
export interface RevisionPage {
  /** Revisions of the id that match the query, before limit/offset. */
  total: number;
  items: RevisionSummary[];
}

/** Totals for one id or the whole catalog (the §9 `revisionStatus` counts). */
export interface RevisionStats {
  ids: number;
  revisions: number;
  bytes: number;
}

/** What a purge deleted, for `historyErased` and the audit row (§8.1). */
export interface RevisionPurgeResult {
  revisions: number;
  events: number;
}

/**
 * Backend-neutral revision store (implemented by S3 SQLite and S4 JSON).
 *
 * Concurrency contract (design §5.2): every method that writes for an id runs
 * inside that id's critical section, which the caller owns: the SQLite
 * `BEGIN IMMEDIATE` of the instruction write, or the JSON per-id lock at
 * `.revisions/_locks/<id>.lock`. The store never opens its own.
 *
 * The high-water record (design §5.1) is not part of this interface: it is
 * owned by the instruction store (S1) and is always on, independent of capture.
 * A prune or purge that deletes the id's highest kept revision must raise it in
 * the same critical section (S7/S8).
 *
 * Every `id` passes the §6.1 path function (regex plus resolved-path
 * containment) before any read or write.
 */
export interface IRevisionStore {
  /**
   * Store one revision.
   * @param record - Complete record; hashes, gap and prevHash already computed.
   * @throws when (id, revision) or opId already exists; nothing is written.
   */
  insert(record: RevisionRecord): void;

  /**
   * Metadata of the newest kept revision of an id, for prevHash and gap
   * computation at capture.
   * @param id - Instruction id.
   * @returns The newest summary, or null when the id has no history.
   */
  latest(id: string): RevisionSummary | null;

  /**
   * List an id's revision metadata, newest first. Never returns snapshots.
   * @param id - Instruction id.
   * @param query - Paging and capturedAt bounds.
   * @returns The matching page.
   */
  list(id: string, query?: RevisionListQuery): RevisionPage;

  /**
   * An id's kept revision numbers, ascending, read without parsing any record,
   * so a revision that cannot be read is still counted (S9 integrity).
   * @param id - Instruction id.
   * @returns Revision numbers, oldest first.
   */
  revisionNumbers(id: string): number[];

  /**
   * Read one revision with its snapshot.
   * @param id - Instruction id.
   * @param revision - Revision number.
   * @returns The record, or null when not kept.
   */
  get(id: string, revision: number): RevisionRecord | null;

  /**
   * Append a timeline event; the store assigns `seq`.
   * @param event - Event without seq.
   * @returns The stored event.
   */
  appendEvent(event: Omit<RevisionEvent, 'seq'>): RevisionEvent;

  /**
   * An id's timeline events in seq order.
   * @param id - Instruction id.
   * @returns Events, oldest first.
   */
  listEvents(id: string): RevisionEvent[];

  /**
   * The id's highest-seq event, of `kind` when given, without reading the
   * rest of its timeline: the capture path's view (S12 R-A(4) ruling 3), so
   * an at-cap capture does not cost one more line of history per edit.
   * @param id - Instruction id.
   * @param kind - Only events of this kind.
   * @returns The event, or null when there is none.
   */
  newestEvent(id: string, kind?: RevisionEventKind): RevisionEvent | null;

  /**
   * Delete the id's revisions numbered `throughRevision` and below: prefix-only
   * pruning, so a hole is never cut in the middle (§10.1). Raises the id's
   * high-water record to the highest revision deleted (§5.1), on both backends.
   * @param id - Instruction id.
   * @param throughRevision - Highest revision to delete.
   * @returns Number of revisions deleted.
   */
  pruneThrough(id: string, throughRevision: number): number;

  /**
   * Delete the named timeline events of an id (retention, §10.5). Does not
   * touch the high-water record: the caller raises it for any revision the
   * deleted events were the last evidence of.
   * @param id - Instruction id.
   * @param seqs - Event sequence numbers to delete; unknown ones are ignored.
   * @returns Number of events deleted.
   */
  deleteEvents(id: string, seqs: readonly number[]): number;

  /**
   * Delete every revision and event of an id (explicit purge, purgeArchive,
   * pruneRevisions purgeAll; §8.1). Logical erasure only (§11.5).
   * @param id - Instruction id.
   * @returns Counts deleted.
   */
  purge(id: string): RevisionPurgeResult;

  /**
   * Ids that have any revision or event, for the retention scheduler (§10.6).
   * @returns Instruction ids, sorted.
   */
  ids(): string[];

  /**
   * Counts and snapshot bytes for one id, or for the whole store.
   * @param id - Optional instruction id.
   * @returns Totals.
   */
  stats(id?: string): RevisionStats;
}

/**
 * What the retention engine (S8, revisionRetention.ts) needs from an
 * instruction store: its history, the per-id critical section every history
 * write runs in (§5.2), and the two record facts retention depends on.
 */
export interface RevisionAccess {
  history: IRevisionStore;
  /**
   * Run `fn` inside the id's critical section: SQLite `BEGIN IMMEDIATE`, JSON
   * per-id catalog lock. Reentrant.
   */
  inIdSection<T>(id: string, fn: () => T): T;
  /** Whether the id has a current or archived record, read as persisted now. */
  hasRecord(id: string): boolean;
  /** Raise the id's high-water record to at least `revision` (MAX, §5.1). Call inside the section. */
  raiseHighWater(id: string, revision: number): void;
  /** The id's high-water record, 0 when it has none (S9 integrity: an id with one is not an orphan). */
  highWater(id: string): number;
  /**
   * Delete every revision and event of the id, never its current or archived
   * record (pruneRevisions purgeAll, Epic #668 S7). Raises the high-water record
   * to the newest kept revision first, takes the id's section itself, and is
   * journaled on JSON (§6.2). Logical erasure only (§11.5).
   */
  purgeHistory(id: string): RevisionPurgeResult;
  /**
   * Retention's prune of one id (S12 B6): append `anchor` (when given), then
   * delete revisions through `through`. Call inside the section. JSON journals
   * the two; without it they run in order inside the section (SQLite: one
   * transaction).
   * @returns Revisions deleted.
   */
  prunePrefix?(id: string, through: number, anchor: Omit<RevisionEvent, 'seq'> | null): number;
}
