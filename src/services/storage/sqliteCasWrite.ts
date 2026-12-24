/**
 * SQLite compare-and-swap write for the instructions table (#682, Epic #668 S1).
 * Lives outside sqliteStore.ts, which sits near its CQ-1 line cap.
 *
 * Read-current, check, decide-revision and write all run in one BEGIN
 * IMMEDIATE transaction. IMMEDIATE takes the database's write lock before the
 * SELECT, and a write transaction always reads the latest committed state
 * (WAL included), so no other connection or process can commit between the
 * check and the write. That makes the SELECT-then-upsert below
 * equivalent to a row-count-checked `UPDATE ... WHERE content_revision = ?`,
 * without restating the 40-column row a second time. A writer that finds the
 * lock held waits out busy_timeout (#768), then fails loudly.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { InstructionEntry } from '../../models/instruction.js';
import { revisionCaptureEnabled } from './revisionRecord.js';
import { inMetricsSection, noteRevisionMetric } from './revisionMetrics.js';
import type { CaptureMeta } from './revisionTypes.js';
import { archivedEditRevision, resolveRevision, revisionOf } from './contentRevision.js';
import { archiveRowToEntry } from './sqliteRowCodec.js';
import type { WriteOptions, WriteOutcome } from './types.js';

function revisionIn(db: DatabaseSync, table: 'instructions' | 'instructions_archive', id: string): number | null {
  const row = db.prepare(`SELECT content_revision AS r FROM ${table} WHERE id = ?`).get(id) as { r: number | null } | undefined;
  return row ? (row.r ?? 1) : null;
}

/** The high-water record for `id` (`instruction_revision_hwm`), or 0. */
export function sqliteHighWater(db: DatabaseSync, id: string): number {
  const row = db.prepare('SELECT max_revision AS m FROM instruction_revision_hwm WHERE instruction_id = ?').get(id) as { m: number } | undefined;
  return row?.m ?? 0;
}

/**
 * Raise `id`'s high-water record to at least `revision` with a MAX upsert,
 * never a blind overwrite (design §5.1: a blind upsert of 6 then 1 leaves 1).
 */
export function raiseSqliteHighWater(db: DatabaseSync, id: string, revision: number): void {
  db.prepare('INSERT INTO instruction_revision_hwm (instruction_id, max_revision) VALUES (?, ?) ON CONFLICT(instruction_id) DO UPDATE SET max_revision = MAX(max_revision, excluded.max_revision)').run(id, revision);
}

/**
 * Before a row of `table` is deleted, raise `id`'s high-water record to that
 * row's revision (design §5.1). A no-op when the row does not exist.
 */
export function recordSqliteHighWater(db: DatabaseSync, table: 'instructions' | 'instructions_archive', id: string): void {
  const rev = revisionIn(db, table, id);
  if (rev !== null) raiseSqliteHighWater(db, id, rev);
}

/**
 * Run `fn` in one BEGIN IMMEDIATE (or inside the caller's transaction, if one
 * is open). isTransaction is absent on Node < 22.16 and read as "none".
 * An owned transaction is a revision-metrics section (Epic #668 S10): what it
 * counts applies on COMMIT, and a rolled-back capture counts as failed.
 */
export function inImmediate<T>(db: DatabaseSync, fn: () => T): T {
  const own = (db as unknown as { isTransaction?: boolean }).isTransaction !== true;
  if (!own) return fn();
  return inMetricsSection(() => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* no transaction left to roll back */ }
      throw err;
    }
  });
}

/**
 * Delete `id` from `table`, raising its high-water record to the deleted
 * row's revision in the SAME transaction (design §5.1). Otherwise a write from
 * another connection landing between the raise and the DELETE would be
 * deleted at a number above the mark, and the next re-add would reuse it.
 */
export function sqliteDeleteWithHighWater(db: DatabaseSync, table: 'instructions' | 'instructions_archive', id: string): void {
  inImmediate(db, () => {
    recordSqliteHighWater(db, table, id);
    db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id);
  });
}

/** Every high-water record, for migration copies (design §5.1: migration copies it). */
export function listSqliteHighWater(db: DatabaseSync): Array<{ id: string; revision: number }> {
  return (db.prepare('SELECT instruction_id AS id, max_revision AS revision FROM instruction_revision_hwm').all() as Array<{ id: string; revision: number }>);
}

/** High-water for `id` outside the active row: its archived copy and the record. */
export function sqliteRevisionFloor(db: DatabaseSync, id: string): number {
  return Math.max(revisionIn(db, 'instructions_archive', id) ?? 0, sqliteHighWater(db, id));
}

/** max(active, archived, record) for `id`: the whole high-water mark. */
function fullHighWater(db: DatabaseSync, id: string): number {
  return Math.max(revisionIn(db, 'instructions', id) ?? 0, sqliteRevisionFloor(db, id));
}

/** An archived edit's revision: 1 + high-water on a material change. Call inside updateArchived's transaction. */
export function sqliteArchivedEditRevision(db: DatabaseSync, next: InstructionEntry): number {
  const row = db.prepare('SELECT * FROM instructions_archive WHERE id = ?').get(next.id) as Record<string, unknown> | undefined;
  return row ? archivedEditRevision(archiveRowToEntry(row), next, fullHighWater(db, next.id)) : revisionOf(next);
}

/**
 * Allocate a restore's revision, in either mode: 1 + high-water (design §5.1).
 * The archived copy the restore consumes, and any active row it overwrites,
 * raise the high-water record first. Call inside restore's transaction.
 */
export function sqliteRestoreAllocate(db: DatabaseSync, id: string): number {
  recordSqliteHighWater(db, 'instructions_archive', id);
  recordSqliteHighWater(db, 'instructions', id);
  return fullHighWater(db, id) + 1;
}

/**
 * Write one active row under compare-and-swap.
 * @param db - Open read-write handle.
 * @param entry - Entry to write; its contentRevision is replaced.
 * @param opts - createOnly / expectedRevision / preserveRevision.
 * @param readCurrent - Reads the persisted active row for an id (inside the transaction).
 * @param insert - Persists the row (INSERT, or an ON CONFLICT(id) DO UPDATE upsert).
 * @param capture - Stores the displaced pre-image as a revision (Epic #668 S3).
 *   Called inside the transaction and BEFORE insert, only when opts.capture is
 *   set, capture is enabled, the row exists, the content changed, and
 *   preserveRevision is off; a throw from either rolls back both.
 * @returns The outcome plus the entry exactly as written.
 * @throws PreconditionFailedError on a revision mismatch (rolled back, nothing written).
 */
export function sqliteCasWrite(
  db: DatabaseSync,
  entry: InstructionEntry,
  opts: WriteOptions | undefined,
  readCurrent: (id: string) => InstructionEntry | null,
  insert: (row: InstructionEntry) => void,
  capture?: (preImage: InstructionEntry, meta: CaptureMeta) => number | undefined,
): { outcome: WriteOutcome; written: InstructionEntry } {
  // Joins a caller's transaction rather than failing on a nested BEGIN; no caller opens one today.
  return inImmediate(db, () => {
    const current = readCurrent(entry.id);
    const outcome = resolveRevision(entry.id, current, entry, opts, sqliteRevisionFloor(db, entry.id));
    const written = { ...entry, contentRevision: outcome.contentRevision };
    if (capture && opts?.capture && !opts.preserveRevision && current && revisionCaptureEnabled()) {
      if (outcome.contentChanged) {
        const captured = capture(current, opts.capture); // undefined: history already held it (S11 R1)
        if (captured !== undefined) outcome.captured = captured;
      }
      else noteRevisionMetric('noop'); // Epic #668 S10: asked to capture, nothing changed
    }
    insert(written);
    return { outcome, written };
  });
}
