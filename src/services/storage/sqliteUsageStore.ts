/**
 * SqliteUsageStore — Usage tracking backed by node:sqlite.
 *
 * Stores instruction usage counts, timestamps, and signals in the
 * usage table. Provides atomic increment, additive delta upserts (the flush
 * path, #681) and bulk snapshot operations.
 */

import fs from 'fs';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { INSTRUCTIONS_DDL, PRAGMAS, assertSchemaNotNewer } from './sqliteSchema.js';
import type { UsageSnapshotRecord } from './usageSnapshotFile.js';
import { openSqliteReadOnly, sqliteTableNames } from './sqliteReadOnly.js';

export interface UsageRecord {
  instructionId: string;
  usageCount: number;
  firstSeenTs: string | null;
  lastUsedAt: string | null;
  lastAction: string | null;
  lastSignal: string | null;
  lastComment: string | null;
  /** Split usage counters (issue #418). Null means "unknown", not "zero". */
  retrievedCount: number | null;
  appliedCount: number | null;
  lastRetrievedAt: string | null;
  lastAppliedAt: string | null;
  /**
   * #679: appearances in an auto-tracked search/query top-k. Null on a row
   * that predates the column ("unknown"); never part of usageCount.
   */
  impressionCount: number | null;
}

/**
 * Usage accumulated by ONE process since its last successful flush (#681).
 *
 * `retrieved` / `applied` are deltas, never totals: several server processes
 * share one DB, so only an additive write can avoid overwriting each other.
 * Timestamps merge by MAX (firstSeenTs by MIN); the last-* text fields are
 * last-writer-wins and only overwrite when this delta carries a value.
 */
export interface UsageDelta {
  retrieved: number;
  applied: number;
  /** #679: impression delta. Optional, so a delta without one adds nothing. */
  impressions?: number;
  /**
   * Counters this process held for the id before these deltas. Used only to
   * seed a row that does not exist yet (e.g. counts carried on the entry
   * record itself); ignored when the row exists, so it cannot double-count.
   */
  baseRetrieved?: number;
  baseApplied?: number;
  baseImpressions?: number;
  firstSeenTs?: string;
  lastUsedAt?: string;
  lastRetrievedAt?: string;
  lastAppliedAt?: string;
  lastAction?: string;
  lastSignal?: string;
  lastComment?: string;
}

export interface TrackOptions {
  action?: string;
  signal?: string;
  comment?: string;
}

/** Map a `usage` table row to a UsageRecord. */
function toRecord(r: Record<string, unknown>): UsageRecord {
  return {
    instructionId: r.instruction_id as string,
    usageCount: (r.usage_count as number) ?? 0,
    firstSeenTs: r.first_seen_ts as string | null,
    lastUsedAt: r.last_used_at as string | null,
    lastAction: r.last_action as string | null,
    lastSignal: r.last_signal as string | null,
    lastComment: r.last_comment as string | null,
    retrievedCount: (r.retrieved_count as number | null) ?? null,
    appliedCount: (r.applied_count as number | null) ?? null,
    lastRetrievedAt: (r.last_retrieved_at as string | null) ?? null,
    lastAppliedAt: (r.last_applied_at as string | null) ?? null,
    impressionCount: (r.impression_count as number | null | undefined) ?? null,
  };
}

/** Project a UsageRecord onto the snapshot record shape, omitting empty fields. */
function toSnapshotRecord(r: UsageRecord): UsageSnapshotRecord {
  const rec: UsageSnapshotRecord = {};
  if (r.usageCount != null) rec.usageCount = r.usageCount;
  if (r.retrievedCount != null) rec.retrievedCount = r.retrievedCount;
  if (r.appliedCount != null) rec.appliedCount = r.appliedCount;
  if (r.impressionCount != null) rec.impressionCount = r.impressionCount;
  if (r.firstSeenTs) rec.firstSeenTs = r.firstSeenTs;
  if (r.lastUsedAt) rec.lastUsedAt = r.lastUsedAt;
  if (r.lastRetrievedAt) rec.lastRetrievedAt = r.lastRetrievedAt;
  if (r.lastAppliedAt) rec.lastAppliedAt = r.lastAppliedAt;
  if (r.lastAction) rec.lastAction = r.lastAction;
  if (r.lastSignal) rec.lastSignal = r.lastSignal;
  if (r.lastComment) rec.lastComment = r.lastComment;
  return rec;
}

// SQLite's scalar MAX()/MIN() return NULL if either argument is NULL, so wrap
// them to keep whichever side is present.
const laterOf = (col: string) => `COALESCE(MAX(usage.${col}, excluded.${col}), usage.${col}, excluded.${col})`;
const earlierOf = (col: string) => `COALESCE(MIN(usage.${col}, excluded.${col}), usage.${col}, excluded.${col})`;

/**
 * Additive upsert for one id. The INSERT branch seeds a new row from
 * base + delta; the UPDATE branch adds only the delta to whatever is already
 * there, so concurrent processes compose their increments instead of
 * overwriting them. A legacy row with only usage_count (no split) is read as
 * all-retrieved, matching backfillLegacyCounters().
 *
 * Impressions (#679) are not usage: they never enter usage_count. A delta with
 * no impressions leaves impression_count as it was, so a legacy NULL
 * ("unknown") is not turned into a 0 by an unrelated retrieval.
 */
const UPSERT_DELTA_SQL = `
  INSERT INTO usage (
    instruction_id, usage_count, retrieved_count, applied_count,
    first_seen_ts, last_used_at, last_retrieved_at, last_applied_at,
    last_action, last_signal, last_comment, impression_count
  ) VALUES (
    :id, :seedRetrieved + :seedApplied, :seedRetrieved, :seedApplied,
    :firstSeenTs, :lastUsedAt, :lastRetrievedAt, :lastAppliedAt,
    :lastAction, :lastSignal, :lastComment, NULLIF(:seedImpressions, 0)
  )
  ON CONFLICT(instruction_id) DO UPDATE SET
    usage_count = COALESCE(usage.usage_count, 0) + :retrieved + :applied,
    retrieved_count = (CASE
      WHEN usage.retrieved_count IS NULL AND usage.applied_count IS NULL THEN COALESCE(usage.usage_count, 0)
      ELSE COALESCE(usage.retrieved_count, 0)
    END) + :retrieved,
    applied_count = COALESCE(usage.applied_count, 0) + :applied,
    first_seen_ts = ${earlierOf('first_seen_ts')},
    last_used_at = ${laterOf('last_used_at')},
    last_retrieved_at = ${laterOf('last_retrieved_at')},
    last_applied_at = ${laterOf('last_applied_at')},
    last_action = COALESCE(excluded.last_action, usage.last_action),
    last_signal = COALESCE(excluded.last_signal, usage.last_signal),
    last_comment = COALESCE(excluded.last_comment, usage.last_comment),
    impression_count = CASE WHEN :impressions = 0 THEN usage.impression_count
      ELSE COALESCE(usage.impression_count, 0) + :impressions END
  RETURNING *
`;

export class SqliteUsageStore {
  private db: DatabaseSync;
  /** False only on a read-only open of a DB that predates the usage table. */
  private hasUsageTable = true;

  /**
   * `readOnly` (#705, INDEX_SERVER_MUTATION=0): open the existing DB without
   * writing. No directory creation, PRAGMAs, DDL or column migration; split
   * counter columns a pre-#418 DB lacks read as null ("unknown").
   */
  constructor(dbPath: string, opts: { readOnly?: boolean } = {}) {
    if (opts.readOnly) {
      this.db = openSqliteReadOnly(dbPath);
      this.hasUsageTable = sqliteTableNames(this.db).has('usage');
      return;
    }
    // Create the parent directory first, matching JsonFileStore /
    // JsonEmbeddingStore / migrationEngine. Without this, a configured path
    // whose directory does not yet exist fails with "unable to open database
    // file", and the usage adapter silently falls back to the JSON snapshot —
    // splitting counters across two stores instead of failing loudly.
    const dir = path.dirname(dbPath);
    if (dir && dir !== '.' && !fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    // N7: a catalog DB stamped by a newer build is never written by this one.
    try { assertSchemaNotNewer(this.db, dbPath); } catch (err) { this.db.close(); throw err; }
    this.db.exec(PRAGMAS);
    this.db.exec(INSTRUCTIONS_DDL);
    this.ensureColumn('retrieved_count', 'INTEGER');
    this.ensureColumn('applied_count', 'INTEGER');
    this.ensureColumn('last_retrieved_at', 'TEXT');
    this.ensureColumn('last_applied_at', 'TEXT');
    // #679: additive, so every existing row keeps its counters; its
    // impression_count reads NULL ("unknown") until its next impression.
    this.ensureColumn('impression_count', 'INTEGER');
  }

  /** Additively add a column to the `usage` table if a pre-existing DB lacks it. */
  private ensureColumn(column: string, ddl: string): void {
    const rows = this.db.prepare('PRAGMA table_info(usage)').all() as Array<{ name?: string }>;
    if (rows.some(r => r.name === column)) return;
    try {
      this.db.exec(`ALTER TABLE usage ADD COLUMN ${column} ${ddl}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message.toLowerCase() : '';
      if (!msg.includes('duplicate column')) throw err;
    }
  }

  /**
   * Read the whole usage table in the snapshot record shape used by the usage
   * subsystem. This is the SQLite equivalent of reading usage-snapshot.json.
   */
  readAll(): Record<string, UsageSnapshotRecord> {
    if (!this.hasUsageTable) return {};
    const rows = this.db.prepare('SELECT * FROM usage').all();
    const out: Record<string, UsageSnapshotRecord> = {};
    for (const row of rows) {
      const r = toRecord(row as Record<string, unknown>);
      out[r.instructionId] = toSnapshotRecord(r);
    }
    return out;
  }

  /**
   * Add per-id usage deltas to the table in one transaction (#681).
   *
   * This is the flush path. It never deletes and never writes a total, so a
   * row this process never loaded is untouched, and two processes flushing
   * the same id both land. Returns the merged rows for the ids written, which
   * carry every process's counts, not only this one's.
   *
   * `BEGIN IMMEDIATE` takes the write lock up front, so contention waits on
   * busy_timeout instead of failing on a lock upgrade. On any error the whole
   * batch rolls back and the error propagates, so the caller can keep its
   * deltas and retry rather than half-apply them.
   */
  applyDeltas(deltas: Record<string, UsageDelta>): Record<string, UsageSnapshotRecord> {
    const ids = Object.keys(deltas);
    if (ids.length === 0) return {};
    const stmt = this.db.prepare(UPSERT_DELTA_SQL);
    const out: Record<string, UsageSnapshotRecord> = {};
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const id of ids) {
        const d = deltas[id];
        const rows = stmt.all({
          id,
          retrieved: d.retrieved,
          applied: d.applied,
          impressions: d.impressions ?? 0,
          seedRetrieved: (d.baseRetrieved ?? 0) + d.retrieved,
          seedApplied: (d.baseApplied ?? 0) + d.applied,
          seedImpressions: (d.baseImpressions ?? 0) + (d.impressions ?? 0),
          firstSeenTs: d.firstSeenTs ?? null,
          lastUsedAt: d.lastUsedAt ?? null,
          lastRetrievedAt: d.lastRetrievedAt ?? null,
          lastAppliedAt: d.lastAppliedAt ?? null,
          lastAction: d.lastAction ?? null,
          lastSignal: d.lastSignal ?? null,
          lastComment: d.lastComment ?? null,
        });
        const r = toRecord(rows[0] as Record<string, unknown>);
        out[r.instructionId] = toSnapshotRecord(r);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw err;
    }
    return out;
  }

  /**
   * Replace the usage table with `data`, in a single transaction.
   *
   * NOT the flush path (#681): replacing the table from one process's view
   * deletes every other process's counts. Wholesale reset or import only.
   */
  writeAll(data: Record<string, UsageSnapshotRecord>): void {
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO usage (
        instruction_id, usage_count, first_seen_ts, last_used_at,
        last_action, last_signal, last_comment,
        retrieved_count, applied_count, last_retrieved_at, last_applied_at,
        impression_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.db.exec('BEGIN');
    try {
      this.db.exec('DELETE FROM usage');
      for (const [id, rec] of Object.entries(data)) {
        stmt.run(
          id,
          rec.usageCount ?? 0,
          rec.firstSeenTs ?? null,
          rec.lastUsedAt ?? null,
          rec.lastAction ?? null,
          rec.lastSignal ?? null,
          rec.lastComment ?? null,
          rec.retrievedCount ?? null,
          rec.appliedCount ?? null,
          rec.lastRetrievedAt ?? null,
          rec.lastAppliedAt ?? null,
          rec.impressionCount ?? null,
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw err;
    }
  }

  /** Get usage record for an instruction. */
  get(instructionId: string): UsageRecord | null {
    const row = this.db.prepare(
      'SELECT * FROM usage WHERE instruction_id = ?'
    ).get(instructionId) as Record<string, unknown> | undefined;

    if (!row) return null;

    return toRecord(row);
  }

  /** Increment usage count and update timestamps/signals. */
  increment(instructionId: string, opts?: TrackOptions): UsageRecord {
    const now = new Date().toISOString();
    const existing = this.get(instructionId);

    if (existing) {
      this.db.prepare(`
        UPDATE usage SET
          usage_count = usage_count + 1,
          last_used_at = ?,
          last_action = COALESCE(?, last_action),
          last_signal = COALESCE(?, last_signal),
          last_comment = COALESCE(?, last_comment)
        WHERE instruction_id = ?
      `).run(now, opts?.action ?? null, opts?.signal ?? null, opts?.comment ?? null, instructionId);
    } else {
      this.db.prepare(`
        INSERT INTO usage (instruction_id, usage_count, first_seen_ts, last_used_at, last_action, last_signal, last_comment)
        VALUES (?, 1, ?, ?, ?, ?, ?)
      `).run(instructionId, now, now, opts?.action ?? null, opts?.signal ?? null, opts?.comment ?? null);
    }

    return this.get(instructionId)!;
  }

  /** Get all usage records as a snapshot. */
  snapshot(): Record<string, UsageRecord> {
    const rows = this.db.prepare('SELECT * FROM usage').all();
    const result: Record<string, UsageRecord> = {};
    for (const row of rows) {
      const r = toRecord(row as Record<string, unknown>);
      result[r.instructionId] = r;
    }
    return result;
  }

  /** Reset usage for a specific instruction or all. */
  flush(instructionId?: string): void {
    if (instructionId) {
      this.db.prepare('DELETE FROM usage WHERE instruction_id = ?').run(instructionId);
    } else {
      this.db.exec('DELETE FROM usage');
    }
  }

  /** Count of tracked instructions. */
  count(): number {
    const row = this.db.prepare('SELECT COUNT(*) as cnt FROM usage').get() as Record<string, unknown>;
    return (row?.cnt as number) ?? 0;
  }

  close(): void {
    this.db.close();
  }
}
