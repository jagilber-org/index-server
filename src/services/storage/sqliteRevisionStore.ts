/**
 * SQLite revision history store (Epic #668 S3; design §7).
 *
 * Tables `instruction_revisions` and `instruction_revision_events` (sqliteSchema.ts)
 * carry no triggers, so history never reaches `instructions_fts`, and nothing
 * that lists, counts, categorizes or embeds instructions reads them.
 *
 * Capture runs inside the instruction write's BEGIN IMMEDIATE (sqliteCasWrite.ts),
 * before the row is written, so a failure on either side rolls back both.
 * Reads, purge and pruning do not depend on the capture flag (§8.3, B1).
 */
import type { DatabaseSync } from 'node:sqlite';
import type { InstructionEntry } from '../../models/instruction.js';
import { nestedTooDeep, resolveCapture, REVISION_MAX_DEPTH } from './revisionRecord.js';
import { revisionCaptureEnabled } from './revisionRecord.js';
import { captureAttempt, noteRevisionMetric } from './revisionMetrics.js';
import { capAfterCapture } from './revisionHardCap.js';
import { inImmediate, raiseSqliteHighWater, sqliteDeleteWithHighWater, sqliteHighWater } from './sqliteCasWrite.js';
import type { RemoveOptions } from './types.js';
import { sqliteTableNames } from './sqliteReadOnly.js';
import type {
  CaptureMeta,
  IRevisionStore,
  RevisionAccess,
  RevisionEvent,
  RevisionEventKind,
  RevisionListQuery,
  RevisionPage,
  RevisionPurgeResult,
  RevisionRecord,
  RevisionStats,
  RevisionSummary,
} from './revisionTypes.js';

/** Upper bound on an event's serialized `detail` (design §7: bounded, never content). */
export const REVISION_EVENT_DETAIL_MAX_BYTES = 4096;

const SUMMARY_COLUMNS = `instruction_id, revision, op_id, captured_at, mutation_type, actor, summary,
  semantic_version, source_hash, projection_hash, snapshot_hash, prev_hash, gap_from, gap_to, snapshot_bytes`;

function toSummary(row: Record<string, unknown>): RevisionSummary {
  return {
    id: row.instruction_id as string,
    revision: Number(row.revision),
    opId: row.op_id as string,
    capturedAt: row.captured_at as string,
    mutationType: row.mutation_type as RevisionSummary['mutationType'],
    actor: (row.actor as string | null) ?? null,
    summary: (row.summary as string | null) ?? null,
    semanticVersion: (row.semantic_version as string | null) ?? null,
    sourceHash: row.source_hash as string,
    projectionHash: row.projection_hash as string,
    snapshotHash: row.snapshot_hash as string,
    prevHash: (row.prev_hash as string | null) ?? null,
    gap: row.gap_from === null || row.gap_from === undefined ? null : { from: Number(row.gap_from), to: Number(row.gap_to) },
    snapshotBytes: Number(row.snapshot_bytes),
  };
}

function toEvent(row: Record<string, unknown>): RevisionEvent {
  return {
    id: row.instruction_id as string,
    seq: Number(row.seq),
    ts: row.ts as string,
    kind: row.kind as RevisionEvent['kind'],
    revision: row.revision === null ? null : Number(row.revision),
    opId: (row.op_id as string | null) ?? null,
    actor: (row.actor as string | null) ?? null,
    detail: row.detail === null ? null : JSON.parse(row.detail as string) as Record<string, unknown>,
  };
}

/** {@link IRevisionStore} over the catalog DB's connection; the caller owns transactions for writes (§5.2). */
export class SqliteRevisionStore implements IRevisionStore {
  private tablesSeen = false;

  constructor(private readonly db: DatabaseSync) {}

  /** False only on a read-only open of a DB that predates S3: reads then return nothing. */
  private hasTables(): boolean {
    if (!this.tablesSeen) this.tablesSeen = sqliteTableNames(this.db).has('instruction_revisions');
    return this.tablesSeen;
  }

  insert(r: RevisionRecord): void {
    this.db.prepare(`INSERT INTO instruction_revisions (${SUMMARY_COLUMNS}, snapshot) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      r.id, r.revision, r.opId, r.capturedAt, r.mutationType, r.actor, r.summary,
      r.semanticVersion, r.sourceHash, r.projectionHash, r.snapshotHash, r.prevHash,
      r.gap?.from ?? null, r.gap?.to ?? null, r.snapshotBytes, JSON.stringify(r.snapshot),
    );
  }

  latest(id: string): RevisionSummary | null {
    if (!this.hasTables()) return null;
    const row = this.db.prepare(`SELECT ${SUMMARY_COLUMNS} FROM instruction_revisions WHERE instruction_id = ? ORDER BY revision DESC LIMIT 1`).get(id) as Record<string, unknown> | undefined;
    return row ? toSummary(row) : null;
  }

  list(id: string, query: RevisionListQuery = {}): RevisionPage {
    if (!this.hasTables()) return { total: 0, items: [] };
    const where = ['instruction_id = ?'];
    const args: Array<string | number> = [id];
    if (query.since !== undefined) { where.push('captured_at >= ?'); args.push(query.since); }
    if (query.until !== undefined) { where.push('captured_at <= ?'); args.push(query.until); }
    const clause = where.join(' AND ');
    const total = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM instruction_revisions WHERE ${clause}`).get(...args) as { n: number }).n);
    const limit = query.limit ?? -1; // SQLite: a negative LIMIT is no limit
    const rows = this.db.prepare(`SELECT ${SUMMARY_COLUMNS} FROM instruction_revisions WHERE ${clause} ORDER BY revision DESC LIMIT ? OFFSET ?`)
      .all(...args, limit, query.offset ?? 0) as Array<Record<string, unknown>>;
    return { total, items: rows.map(toSummary) };
  }

  revisionNumbers(id: string): number[] {
    if (!this.hasTables()) return [];
    return (this.db.prepare('SELECT revision FROM instruction_revisions WHERE instruction_id = ? ORDER BY revision').all(id) as Array<{ revision: number }>).map(r => Number(r.revision));
  }

  get(id: string, revision: number): RevisionRecord | null {
    if (!this.hasTables()) return null;
    const row = this.db.prepare(`SELECT ${SUMMARY_COLUMNS}, snapshot FROM instruction_revisions WHERE instruction_id = ? AND revision = ?`).get(id, revision) as Record<string, unknown> | undefined;
    if (!row) return null;
    const snapshot = JSON.parse(row.snapshot as string) as RevisionRecord['snapshot'];
    if (nestedTooDeep(snapshot)) throw new Error(`revision ${revision} of "${id}" nests deeper than ${REVISION_MAX_DEPTH} levels`); // S12 B2
    return { ...toSummary(row), snapshot };
  }

  appendEvent(event: Omit<RevisionEvent, 'seq'>): RevisionEvent {
    const detail = event.detail === null ? null : JSON.stringify(event.detail);
    if (detail !== null && Buffer.byteLength(detail, 'utf8') > REVISION_EVENT_DETAIL_MAX_BYTES) {
      throw new Error(`revision event detail for "${event.id}" exceeds ${REVISION_EVENT_DETAIL_MAX_BYTES} bytes`);
    }
    return inImmediate(this.db, () => {
      const seq = Number((this.db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM instruction_revision_events WHERE instruction_id = ?').get(event.id) as { s: number }).s);
      this.db.prepare('INSERT INTO instruction_revision_events (instruction_id, seq, ts, kind, revision, op_id, actor, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(event.id, seq, event.ts, event.kind, event.revision, event.opId, event.actor, detail);
      return { ...event, seq };
    });
  }

  listEvents(id: string): RevisionEvent[] {
    if (!this.hasTables()) return [];
    return (this.db.prepare('SELECT * FROM instruction_revision_events WHERE instruction_id = ? ORDER BY seq').all(id) as Array<Record<string, unknown>>).map(toEvent);
  }

  newestEvent(id: string, kind?: RevisionEventKind): RevisionEvent | null {
    if (!this.hasTables()) return null;
    const row = kind === undefined
      ? this.db.prepare('SELECT * FROM instruction_revision_events WHERE instruction_id = ? ORDER BY seq DESC LIMIT 1').get(id)
      : this.db.prepare('SELECT * FROM instruction_revision_events WHERE instruction_id = ? AND kind = ? ORDER BY seq DESC LIMIT 1').get(id, kind);
    return row ? toEvent(row as Record<string, unknown>) : null;
  }

  pruneThrough(id: string, throughRevision: number): number {
    return inImmediate(this.db, () => {
      this.raiseToKept(id, throughRevision);
      return Number(this.db.prepare('DELETE FROM instruction_revisions WHERE instruction_id = ? AND revision <= ?').run(id, throughRevision).changes);
    });
  }

  deleteEvents(id: string, seqs: readonly number[]): number {
    if (!seqs.length || !this.hasTables()) return 0;
    return inImmediate(this.db, () => {
      const del = this.db.prepare('DELETE FROM instruction_revision_events WHERE instruction_id = ? AND seq = ?');
      return seqs.reduce((n, seq) => n + Number(del.run(id, seq).changes), 0);
    });
  }

  purge(id: string): RevisionPurgeResult {
    return inImmediate(this.db, () => {
      this.raiseToKept(id, Number.MAX_SAFE_INTEGER);
      const revisions = Number(this.db.prepare('DELETE FROM instruction_revisions WHERE instruction_id = ?').run(id).changes);
      const events = Number(this.db.prepare('DELETE FROM instruction_revision_events WHERE instruction_id = ?').run(id).changes);
      // §11.5: logical verification, inside the same transaction.
      const left = this.db.prepare('SELECT (SELECT COUNT(*) FROM instruction_revisions WHERE instruction_id = ?) + (SELECT COUNT(*) FROM instruction_revision_events WHERE instruction_id = ?) AS n').get(id, id) as { n: number };
      if (Number(left.n) !== 0) throw new Error(`revision purge for "${id}" left ${left.n} rows`);
      return { revisions, events };
    });
  }

  ids(): string[] {
    if (!this.hasTables()) return [];
    return (this.db.prepare('SELECT instruction_id AS id FROM instruction_revisions UNION SELECT instruction_id FROM instruction_revision_events ORDER BY 1').all() as Array<{ id: string }>).map(r => r.id);
  }

  stats(id?: string): RevisionStats {
    if (!this.hasTables()) return { ids: 0, revisions: 0, bytes: 0 };
    const sql = 'SELECT COUNT(DISTINCT instruction_id) AS ids, COUNT(*) AS revisions, COALESCE(SUM(snapshot_bytes), 0) AS bytes FROM instruction_revisions';
    const row = (id === undefined ? this.db.prepare(sql).get() : this.db.prepare(`${sql} WHERE instruction_id = ?`).get(id)) as { ids: number; revisions: number; bytes: number };
    return { ids: Number(row.ids), revisions: Number(row.revisions), bytes: Number(row.bytes) };
  }

  /**
   * Raise the high-water record to the highest kept revision at or below
   * `through`, before deleting it (design §5.1: deletion never lowers the mark).
   */
  private raiseToKept(id: string, through: number): void {
    const row = this.db.prepare('SELECT MAX(revision) AS m FROM instruction_revisions WHERE instruction_id = ? AND revision <= ?').get(id, through) as { m: number | null };
    if (row.m !== null) raiseSqliteHighWater(this.db, id, Number(row.m));
  }
}

/**
 * {@link RevisionAccess} over the catalog DB: the critical section is the
 * id's `BEGIN IMMEDIATE` (design §5.2), reentrant through inImmediate.
 * @param db - The catalog DB's connection.
 * @returns History, section, record presence and the high-water raise.
 */
export function sqliteRevisionAccess(db: DatabaseSync): RevisionAccess {
  const history = new SqliteRevisionStore(db);
  return {
    history,
    purgeHistory: id => history.purge(id), // raises the high-water record to the kept revisions, in one transaction
    inIdSection: (_id, fn) => inImmediate(db, fn),
    hasRecord: id => db.prepare('SELECT 1 FROM instructions WHERE id = ? UNION ALL SELECT 1 FROM instructions_archive WHERE id = ? LIMIT 1').get(id, id) !== undefined,
    raiseHighWater: (id, revision) => raiseSqliteHighWater(db, id, revision),
    highWater: id => sqliteHighWater(db, id),
  };
}

/**
 * Delete `id`'s active row (Epic #668 S7, design §8.1) in one transaction with
 * what `opts` asks for: `eraseHistory` deletes every revision and event first;
 * `capture` (capture on only) keeps the deleted row as a revision. The
 * high-water record is raised to the deleted row either way (§5.1).
 * @param readActive - Reads the persisted active row inside the transaction.
 */
export function sqliteRemove(db: DatabaseSync, id: string, readActive: (id: string) => InstructionEntry | null, opts?: RemoveOptions): void {
  inImmediate(db, () => {
    if (opts?.eraseHistory) new SqliteRevisionStore(db).purge(id);
    else if (opts?.capture && revisionCaptureEnabled()) {
      const pre = readActive(id);
      if (pre) captureSqliteRevision(db, pre, opts.capture);
    }
    sqliteDeleteWithHighWater(db, 'instructions', id);
  });
}

/** Delete `id`'s archived row and every revision and event of the id, in one transaction (design §8.1, parity with JSON). */
export function sqlitePurgeArchived(db: DatabaseSync, id: string): void {
  inImmediate(db, () => {
    new SqliteRevisionStore(db).purge(id);
    sqliteDeleteWithHighWater(db, 'instructions_archive', id);
  });
}

/** The catalog DB's file (PRAGMA database_list): names the catalog for capture-time cap notices (S12 R-A). */
function sqliteCatalogKey(db: DatabaseSync): string {
  const main = (db.prepare('PRAGMA database_list').all() as Array<{ name: string; file: string }>).find(r => r.name === 'main');
  return `sqlite|${main?.file ?? ''}`;
}

/**
 * Store `preImage` as a revision. Call inside the write's BEGIN IMMEDIATE,
 * before the row is replaced.
 * @returns The captured revision number, or undefined when history already
 *   held the pre-image (resolveCapture `'preserved'`, S11 R1): nothing stored, a noop counted.
 * @throws RevisionConflictError when history holds the displaced revision with other content, or pruned it.
 */
export function captureSqliteRevision(db: DatabaseSync, preImage: InstructionEntry, meta: CaptureMeta): number | undefined {
  const store = new SqliteRevisionStore(db);
  const record = captureAttempt(() => {
    const r = resolveCapture(preImage, meta, store, new Date().toISOString());
    if (r !== 'preserved') store.insert(r);
    return r;
  });
  if (record === 'preserved') { noteRevisionMetric('noop'); return undefined; } // applies on the write's COMMIT
  noteRevisionMetric('captured', 1, record.snapshotBytes); // Epic #668 S10: applies on the write's COMMIT
  capAfterCapture(sqliteRevisionAccess(db), preImage.id, () => sqliteCatalogKey(db)); // S12 R-A: in the same transaction
  return record.revision;
}
