/**
 * Read-only SQLite opens for `INDEX_SERVER_MUTATION=0` (#705).
 *
 * `new DatabaseSync(path)` opens read-write, and every store then ran its
 * schema setup: `journal_mode=WAL`, `CREATE TABLE`, `ALTER TABLE ... ADD
 * COLUMN` and the `schema_version` stamp. A read-only server pointed at an
 * older index.db therefore migrated it. Under MUTATION=0 the catalog, usage and
 * embedding stores open through here instead and skip all of that.
 *
 * On a WAL-mode database the first read creates SQLite's `-shm` and a 0-byte
 * `-wal` beside the DB (measured on Node 24), and a read-only connection
 * cannot remove them. That is accepted (#705 ruling): neither holds catalog
 * content, and both are what a correct concurrent WAL reader needs, because a
 * read-only server normally shares the DB with writable ones. `immutable=1`
 * would avoid the files only by promising SQLite the file never changes, and a
 * concurrent writer would then make reads return stale rows or SQLITE_CORRUPT.
 * The DB file itself and its journal-mode header are never changed.
 */
import { DatabaseSync } from 'node:sqlite';
import fs from 'fs';
import { BUSY_TIMEOUT_MS } from './sqliteSchema.js';

/**
 * Open an existing database without writing to it. Never creates the file:
 * a missing DB throws, so callers fall back exactly as they do for any open
 * failure.
 *
 * The read-only path skips PRAGMAS, but busy_timeout is a per-connection
 * setting, not a write, and without it a read fails "database is locked" the
 * moment another process holds a lock (measured: 18 ms against a 500 ms
 * EXCLUSIVE writer, vs 508 ms and success with the timeout).
 */
export function openSqliteReadOnly(dbPath: string, opts: { allowExtension?: boolean; busyTimeoutMs?: number } = {}): DatabaseSync {
  if (!fs.existsSync(dbPath)) {
    throw new Error(`${dbPath} does not exist, and INDEX_SERVER_MUTATION=0 does not create it`);
  }
  const db = new DatabaseSync(dbPath, { allowExtension: opts.allowExtension, readOnly: true } as Record<string, unknown>);
  db.exec(`PRAGMA busy_timeout = ${opts.busyTimeoutMs ?? BUSY_TIMEOUT_MS}`);
  return db;
}

/** Names of the tables and virtual tables present in the schema. */
export function sqliteTableNames(db: DatabaseSync): Set<string> {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
  return new Set(rows.map(r => r.name));
}
