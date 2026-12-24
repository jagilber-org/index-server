/**
 * Detect and repair a SQLite catalog that a pre-#682 build wrote after S1 had
 * migrated it (Morpheus ruling on #795, decision morpheus-795-s1-downgrade-ruling;
 * design_668_revision_history.md §7, §13).
 *
 * A pre-S1 build opens an S1 DB silently: it re-stamps `schema_version` 3,
 * and every row it writes gets `content_revision` 1 (the column DEFAULT). A
 * token from before the downgrade could then match different content after
 * the roll-forward (ABA). It ignores `instruction_revision_hwm`, which S1
 * raises eagerly on every allocation, so the table still holds the highest
 * number each id ever had.
 *
 * Signature: the `content_revision` column already exists (S1 migrated this
 * DB) AND `schema_version` is below 4 or missing. A fresh v3 -> v4 upgrade
 * has no such column yet, and a brand-new DB has no table at all, so neither
 * triggers it.
 *
 * Repair, before the store serves anything, in ONE transaction: each id's
 * active and archived rows are renumbered past max(own, high-water), one
 * sequence per id (active first, then archived), the high-water mark is
 * raised to match, and `schema_version` goes back to 4. Every outstanding
 * token is invalidated: clients get precondition_failed and re-read, which is
 * the safe direction. Rows the old build never touched are bumped too; they
 * cannot be told apart. The supported rollback across S1 is still restoring
 * the pre-upgrade backup; this is a safety net.
 */
import type { DatabaseSync } from 'node:sqlite';
import { raiseSqliteHighWater, sqliteHighWater } from './sqliteCasWrite.js';

/** What a repair changed: counts only, never ids or content. */
export interface DowngradeRepairReport {
  activeRows: number;
  archivedRows: number;
}

/**
 * Call BEFORE the schema DDL runs (the DDL would create the column on a fresh DB).
 * @param db - Read-write handle.
 * @returns True when a pre-#682 build has written this S1-migrated DB.
 */
export function detectDowngrade(db: DatabaseSync): boolean {
  const cols = db.prepare('PRAGMA table_info(instructions)').all() as Array<{ name?: string }>;
  if (!cols.some(c => c.name === 'content_revision')) return false;
  const hasMeta = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'metadata'").get();
  const row = hasMeta ? db.prepare("SELECT value FROM metadata WHERE key = 'schema_version'").get() as { value: string } | undefined : undefined;
  const version = row ? Number(row.value) : NaN;
  return !(Number.isFinite(version) && version >= 4);
}

/**
 * Call AFTER the schema DDL (the high-water table and both columns exist), inside
 * the caller's transaction: SqliteStore.initSchema holds one BEGIN IMMEDIATE across
 * detection, DDL, this repair and the version stamp.
 * @param db - Read-write handle.
 * @param schemaVersion - The current sqlite schema version to stamp back.
 * @returns The row counts renumbered.
 */
export function repairDowngrade(db: DatabaseSync, schemaVersion: string): DowngradeRepairReport {
  {
    const revOf = (table: 'instructions' | 'instructions_archive', id: string): number | null => {
      const r = db.prepare(`SELECT content_revision AS r FROM ${table} WHERE id = ?`).get(id) as { r: number | null } | undefined;
      return r ? (r.r ?? 1) : null;
    };
    // Only content_revision changes, which FTS does not index. The FTS update
    // trigger is dropped for the repair and recreated from its exact stored SQL
    // in the same transaction: on a DB whose rows predate the FTS table, its
    // 'delete' of an unindexed row fails as "database disk image is malformed".
    const auTrigger = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'instructions_au'").get() as { sql: string } | undefined;
    if (auTrigger) db.exec('DROP TRIGGER instructions_au');
    const ids = (db.prepare('SELECT id FROM instructions UNION SELECT id FROM instructions_archive').all() as Array<{ id: string }>).map(r => r.id);
    const report: DowngradeRepairReport = { activeRows: 0, archivedRows: 0 };
    for (const id of ids) {
      const active = revOf('instructions', id);
      const archived = revOf('instructions_archive', id);
      let next = Math.max(sqliteHighWater(db, id), active ?? 0, archived ?? 0);
      if (active !== null) {
        db.prepare('UPDATE instructions SET content_revision = ? WHERE id = ?').run(++next, id);
        report.activeRows++;
      }
      if (archived !== null) {
        db.prepare('UPDATE instructions_archive SET content_revision = ? WHERE id = ?').run(++next, id);
        report.archivedRows++;
      }
      raiseSqliteHighWater(db, id, next);
    }
    if (auTrigger) db.exec(auTrigger.sql);
    db.prepare("INSERT INTO metadata (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(schemaVersion);
    return report;
  }
}
