/**
 * A consistent, single-file snapshot of a live SQLite DB (#686).
 *
 * Auto-backup used to `copyFileSync` index.db, then -wal, then -shm while
 * other connections were writing. Three copies taken at three moments are not
 * a snapshot: a checkpoint or commit between them restores to a torn or
 * corrupt state, and the main file alone can lack whole tables (on a WAL DB,
 * recent pages, the schema included, live only in the -wal). Measured:
 * a writer holding 500 rows in a 2 MB -wal, main file 4 KB; a raw copy of the
 * main file fails with "no such table".
 *
 * `VACUUM INTO` runs inside one read transaction, so it sees exactly the
 * committed state at that instant, WAL frames included, and writes it as one
 * self-contained file (journal_mode=delete, no -wal/-shm sidecars). It works
 * on a read-only connection, so the source is never written, and on
 * embeddings.db's vec0 tables without the sqlite-vec extension loaded (their
 * data lives in ordinary shadow tables).
 *
 * The copy is written to `<dest>.partial`, checked with `PRAGMA
 * integrity_check`, then renamed into place: a backup that exists is complete.
 */
import fs from 'fs';
import { DatabaseSync } from 'node:sqlite';
import { openSqliteReadOnly } from './sqliteReadOnly';

export interface SqliteSnapshot { path: string; bytes: number }

const quote = (p: string): string => `'${p.replace(/'/g, "''")}'`;

export function snapshotSqliteDb(srcPath: string, destPath: string): SqliteSnapshot {
  const partial = `${destPath}.partial`;
  fs.rmSync(partial, { force: true });
  const src = openSqliteReadOnly(srcPath);
  try {
    src.exec(`VACUUM INTO ${quote(partial)}`);
  } finally {
    src.close();
  }
  try {
    const check = new DatabaseSync(partial, { readOnly: true });
    let result: string | undefined;
    try {
      result = (check.prepare('PRAGMA integrity_check').get() as { integrity_check?: string } | undefined)?.integrity_check;
    } finally {
      check.close();
    }
    if (result !== 'ok') throw new Error(`snapshot of ${srcPath} failed integrity_check: ${result ?? '(no result)'}`);
    fs.renameSync(partial, destPath);
  } catch (err) {
    fs.rmSync(partial, { force: true });
    throw err;
  }
  return { path: destPath, bytes: fs.statSync(destPath).size };
}
