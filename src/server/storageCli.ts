/**
 * `index-server --storage-export-json <dir>`: the way back from SQLite to JSON
 * that works from an npm install (which ships only dist/). Exports the SQLite
 * catalog the server uses for this INDEX_SERVER_DIR (INDEX_SERVER_SQLITE_PATH,
 * or by default this catalog's own database under the state root): active and
 * archived entries, revision history and usage counters, into <dir>, then
 * prints the settings that switch to it.
 *
 * #867 review N5: the source database is never changed. Opening it read-write
 * upgraded an older schema (1.42.4 writes 3) with no snapshot, the very
 * rollback this command exists for, and then said it was "left as it was".
 * The export now reads a `VACUUM INTO` copy in a temporary folder, which a
 * read-only connection takes, and deletes the copy afterwards. A catalog that
 * a server is still preparing (its import unfinished) is refused: it would
 * export a part of the catalog as if it were all of it.
 *
 * Refuses a folder that holds ids the export does not contain (they would come
 * back as entries); never deletes anything. Exit codes: 0 exported, 1 refused
 * or errors, 2 usage.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import { getRuntimeConfig } from '../config/runtimeConfig';
import { toAbsolute } from '../config/configUtils';
import { migrateSqliteToJson } from '../services/storage/migrationEngine';
import { snapshotSqliteDb } from '../services/storage/sqliteSnapshot';
import { sqliteState } from '../services/storage/preUpgradeSnapshot';

export const STORAGE_EXPORT_FLAG = '--storage-export-json';

export function handleStorageCli(argv: string[]): void {
  const i = argv.indexOf(STORAGE_EXPORT_FLAG);
  if (i < 0) return;
  const target = argv[i + 1];
  if (!target || target.startsWith('--')) {
    process.stderr.write(`usage: index-server ${STORAGE_EXPORT_FLAG} <dir>\n  Exports the SQLite catalog the server uses for INDEX_SERVER_DIR (INDEX_SERVER_SQLITE_PATH, or by default this catalog's own database under the state root) into <dir> as JSON files. The database is not changed.\n`);
    process.exit(2);
  }
  const dir = toAbsolute(target);
  const dbPath = getRuntimeConfig().storage.sqlitePath;
  if (!fs.existsSync(dbPath)) {
    process.stderr.write(`Export refused: no SQLite catalog at ${dbPath}. Set INDEX_SERVER_DIR, INDEX_SERVER_SQLITE_PATH and INDEX_SERVER_STATE_ROOT as the server sees them.\n`);
    process.exit(1);
  }
  let tmp: string | null = null;
  try {
    const st = sqliteState(dbPath);
    if (st?.pending) {
      process.stderr.write(`Export refused: ${dbPath} is still being prepared (its one-time JSON import has not finished). Nothing was exported or changed. Start the server once and let it finish, then retry.\n`);
      process.exit(1);
    }
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'index-server-export-'));
    const copy = snapshotSqliteDb(dbPath, path.join(tmp, 'index.db')).path; // read-only on the source
    const result = migrateSqliteToJson(copy, dir);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (result.errors.length) {
      process.stderr.write(`Exported ${result.exported} entries and ${result.archivedExported} archived from ${dbPath} to ${dir}, with ${result.errors.length} error(s) (listed above). Check them before switching.\n`);
      process.exitCode = 1;
      return;
    }
    process.stderr.write(
      `Exported ${result.exported} entries, ${result.archivedExported} archived and ${result.usageExported} usage record(s) from ${dbPath} to ${dir}.\n` +
      `To switch this catalog to JSON, start the server with:\n  INDEX_SERVER_STORAGE_BACKEND=json\n  INDEX_SERVER_DIR=${dir}\n` +
      `The SQLite database was read from a copy and not changed.\n`,
    );
    process.exitCode = 0;
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  } finally {
    if (tmp) { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* a temp folder */ } }
    process.exit(process.exitCode ?? 0);
  }
}
