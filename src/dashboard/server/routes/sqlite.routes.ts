/**
 * SQLite dashboard routes — DB info, ad-hoc query, maintenance,
 * backup/restore, WAL management, grooming, migration & export.
 *
 * Only active when INDEX_SERVER_STORAGE_BACKEND=sqlite.
 * All routes prefixed with /sqlite/.
 */

import { Router } from 'express';
import { dashboardAdminAuth } from './adminAuth.js';
import { getRuntimeConfig } from '../../../config/runtimeConfig.js';
import { DatabaseSync } from 'node:sqlite';
import { migrateSqliteToJson } from '../../../services/storage/migrationEngine.js';
import { importJsonOnce } from '../../../services/storage/jsonImportOnce.js';
import { catalogReadiness, describeReadiness, isCatalogReady, withCatalogPreparationLock, CATALOG_LOCK_BUSY_MESSAGE } from '../../../services/storage/catalogPreparation.js';
import { PreparationLock } from '../../../services/storage/preparationLock.js';
import { preparationLockPath, preUpgradeInputs } from '../../../services/storage/preUpgradeSnapshot.js';
import { SqliteStore } from '../../../services/storage/sqliteStore.js';
import { invalidate, touchIndexVersion } from '../../../services/indexContext.js';
import { snapshotSqliteCatalog } from '../../../services/autoBackup.js';
import { restoreSqliteCatalog, CatalogBusyError } from '../../../services/storage/sqliteRestore.js';
import { uniqueBackupPath } from '../../../services/backupNames.js';
import { scheduleEmbeddingComputeAfterImport } from '../../../services/embeddingTrigger.js';
import fs from 'fs';
import path from 'path';

/**
 * PRAGMAs the SQL console may run: reads only (#867 item 8). A PRAGMA with "="
 * sets something, and wal_checkpoint, optimize, incremental_vacuum and the like
 * act on files, so neither is offered even though the read-only connection
 * would refuse most of them.
 */
const READ_PRAGMAS = new Set([
  'table_info', 'table_xinfo', 'table_list', 'index_list', 'index_info', 'index_xinfo', 'foreign_key_list',
  'foreign_key_check', 'integrity_check', 'quick_check', 'database_list', 'collation_list', 'function_list',
  'module_list', 'pragma_list', 'compile_options', 'user_version', 'schema_version', 'application_id',
  'journal_mode', 'page_size', 'page_count', 'freelist_count', 'encoding', 'foreign_keys', 'auto_vacuum',
  'cache_size', 'synchronous', 'wal_autocheckpoint', 'busy_timeout', 'data_version',
]);

/** Strip leading whitespace and SQL comments so the first keyword can be read. */
function leadingKeywordText(sql: string): string {
  let t = sql;
  for (;;) {
    const next = t.replace(/^\s+/, '').replace(/^--[^\n]*(\n|$)/, '').replace(/^\/\*[\s\S]*?\*\//, '');
    if (next === t) return t;
    t = next;
  }
}

/**
 * Why the console refuses this text, or null. A first filter for clear errors
 * only: the enforcement is the connection (read-only file handle plus
 * query_only), which refuses any write whatever the text says.
 */
export function consoleRefusal(sql: string): string | null {
  const head = leadingKeywordText(sql);
  const kw = (/^[A-Za-z]+/.exec(head)?.[0] ?? '').toUpperCase();
  if (!['SELECT', 'WITH', 'VALUES', 'EXPLAIN', 'PRAGMA'].includes(kw)) return 'Only SELECT, WITH ... SELECT, VALUES, EXPLAIN and read-only PRAGMA statements are allowed';
  if (kw === 'PRAGMA') {
    const m = /^PRAGMA\s+(?:"?\w+"?\s*\.\s*)?"?(\w+)"?\s*(=)?/i.exec(head);
    if (!m || m[2] || !READ_PRAGMAS.has(m[1].toLowerCase())) return 'Only read-only PRAGMAs are allowed (no "=", no checkpoint, optimize or vacuum)';
  }
  if (/;\s*\S/.test(head.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, ''))) return 'Multi-statement queries are not allowed';
  return null;
}

/**
 * VDBE opcodes that write, or act on files: if the compiled program of a
 * statement contains one, the console refuses it. Measured (#867 item 8): a
 * read-only handle plus query_only still let "VACUUM INTO '<new file>'" create
 * a full copy of the catalog, so the connection alone is not enough.
 */
const WRITE_OPCODES = new Set([
  'OpenWrite', 'Insert', 'IdxInsert', 'Delete', 'IdxDelete', 'Clear', 'Destroy', 'CreateBtree', 'Vacuum', 'IncrVacuum',
  'ParseSchema', 'SetCookie', 'JournalMode', 'Checkpoint', 'DropTable', 'DropIndex', 'DropTrigger', 'VUpdate', 'Program',
]);

/**
 * Compile the statement with EXPLAIN (which never runs it) and report the first
 * opcode that would write or touch files, including a write transaction.
 * @returns the offending opcode, or null for a read-only program.
 */
export function consoleWriteOpcode(db: DatabaseSync, sql: string): string | null {
  const program = db.prepare(`EXPLAIN ${sql}`).all() as Array<{ opcode: string; p2: number }>;
  for (const op of program) {
    if (WRITE_OPCODES.has(op.opcode)) return op.opcode;
    if (op.opcode === 'Transaction' && Number(op.p2) !== 0) return 'Transaction(write)';
  }
  return null;
}

function getSqlitePath(): string {
  return getRuntimeConfig().storage?.sqlitePath ?? '';
}

function assertSqliteActive(): void {
  if ((getRuntimeConfig().storage?.backend ?? 'json') !== 'sqlite') {
    throw Object.assign(new Error('SQLite backend not active'), { statusCode: 400 });
  }
}

function sqliteTables(db: DatabaseSync): Set<string> {
  return new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(r => r.name));
}

/**
 * WHERE clause for usage rows nothing can bring back (#867): the id is not
 * active, not archived, and has no kept revision (restoreRevision recreates a
 * removed id from one). Tables an older DB lacks are left out.
 */
function usageOrphanWhere(tables: Set<string>): string {
  return ['instructions', 'instructions_archive']
    .filter(t => tables.has(t))
    .map(t => `instruction_id NOT IN (SELECT id FROM ${t})`)
    .concat(tables.has('instruction_revisions') ? ['instruction_id NOT IN (SELECT instruction_id FROM instruction_revisions)'] : [])
    .join(' AND ') || '0';
}

function getBackupsDir(): string {
  return getRuntimeConfig().dashboard.admin.backupsDir;
}

export function createSqliteRoutes(): Router {
  const router = Router();

  /** GET /sqlite/info — Database stats and config */
  router.get('/sqlite/info', (_req, res) => { // lgtm[js/missing-rate-limiting] — parent router applies rate-limit
    try {
      const config = getRuntimeConfig();
      const backend = config.storage?.backend ?? 'json';
      const sqlitePath = config.storage?.sqlitePath ?? '';
      // Reported from the database's journal mode below, not from INDEX_SERVER_SQLITE_WAL, which nothing applies (#867 item 6).
      let walEnabled = false;

      if (backend !== 'sqlite') {
        return res.json({
          success: true,
          active: false,
          backend: 'json',
          message: 'SQLite backend is not active. Set INDEX_SERVER_STORAGE_BACKEND=sqlite to enable.',
        });
      }

      // Get file size if DB exists
      let fileSize = 0;
      let walSize = 0;
      let shmSize = 0;
      let exists = false;
      try {
        if (fs.existsSync(sqlitePath)) {
          exists = true;
          fileSize = fs.statSync(sqlitePath).size;
          const walPath = sqlitePath + '-wal';
          const shmPath = sqlitePath + '-shm';
          if (fs.existsSync(walPath)) walSize = fs.statSync(walPath).size;
          if (fs.existsSync(shmPath)) shmSize = fs.statSync(shmPath).size;
        }
      } catch { /* ignore */ }

      // Query DB stats using node:sqlite
      const tableStats: Record<string, number> = {};
      const pragmas: Record<string, unknown> = {};
      try {
        const db = new DatabaseSync(sqlitePath, { readOnly: true });
        try {
          // Count rows in key tables
          // No 'messages': messaging keeps its own store, so that table is never written (#867 item 4).
          // Archived entries and kept revisions too, so Reset can name everything it deletes (#867 round 3).
          for (const table of ['instructions', 'instructions_archive', 'instruction_revisions', 'usage', 'metadata']) {
            try {
              const row = db.prepare(`SELECT COUNT(*) as cnt FROM ${table}`).get() as Record<string, unknown>;
              tableStats[table] = (row?.cnt as number) ?? 0;
            } catch { /* table may not exist */ }
          }
          // Read pragmas
          try {
            const jm = db.prepare('PRAGMA journal_mode').get() as Record<string, unknown>;
            pragmas.journalMode = jm?.journal_mode ?? 'unknown';
            walEnabled = String(pragmas.journalMode).toLowerCase() === 'wal';
          } catch { /* ignore */ }
          try {
            const ps = db.prepare('PRAGMA page_size').get() as Record<string, unknown>;
            pragmas.pageSize = ps?.page_size ?? 0;
          } catch { /* ignore */ }
          try {
            const pc = db.prepare('PRAGMA page_count').get() as Record<string, unknown>;
            pragmas.pageCount = pc?.page_count ?? 0;
          } catch { /* ignore */ }
          try {
            const fl = db.prepare('PRAGMA freelist_count').get() as Record<string, unknown>;
            pragmas.freelistCount = fl?.freelist_count ?? 0;
          } catch { /* ignore */ }
        } finally {
          db.close();
        }
      } catch { /* node:sqlite not available */ }

      return res.json({
        success: true,
        active: true,
        backend: 'sqlite',
        dbPath: sqlitePath,
        exists,
        fileSize,
        walSize,
        shmSize,
        walEnabled,
        tableStats,
        pragmas,
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  /** POST /sqlite/query — Execute read-only SQL query */
  router.post('/sqlite/query', dashboardAdminAuth, (req, res) => {
    try {
      assertSqliteActive();

      const { sql } = req.body as { sql?: string };
      if (!sql || typeof sql !== 'string') {
        return res.status(400).json({ success: false, error: 'Missing "sql" field in request body' });
      }

      if (sql.length > 10000) {
        return res.status(400).json({ success: false, error: 'Query exceeds maximum length (10000 chars)' });
      }
      const refusal = consoleRefusal(sql);
      if (refusal) return res.status(403).json({ success: false, error: refusal });

      // Enforcement (#867 item 8): a read-only file handle, and query_only so the
      // connection refuses writes to temp and attached databases as well.
      // Extension loading stays at node:sqlite's default (off).
      const sqlitePath = getSqlitePath();
      const db = new DatabaseSync(sqlitePath, { readOnly: true });
      try {
        db.exec('PRAGMA query_only = ON');
        // EXPLAIN text is a plan, never executed; anything else is checked by what it compiles to.
        const isExplain = /^EXPLAIN\b/i.test(leadingKeywordText(sql));
        const writeOp = isExplain ? null : consoleWriteOpcode(db, sql);
        if (writeOp) return res.status(403).json({ success: false, error: `Refused: the statement would write (${writeOp}). The console is read-only.` });
        const rows = db.prepare(sql).all();
        const columns = rows.length > 0 ? Object.keys(rows[0] as object) : [];
        return res.json({
          success: true,
          columns,
          rows,
          rowCount: rows.length,
        });
      } finally {
        db.close();
      }
    } catch (err) {
      const code = (err as { statusCode?: number }).statusCode ?? 400;
      return res.status(code).json({ success: false, error: (err as Error).message });
    }
  });

  /** POST /sqlite/vacuum — Run VACUUM to reclaim space */
  router.post('/sqlite/vacuum', dashboardAdminAuth, (_req, res) => { // lgtm[js/missing-rate-limiting] — parent router applies rate-limit
    try {
      assertSqliteActive();
      const sqlitePath = getSqlitePath();
      const db = new DatabaseSync(sqlitePath);
      try {
        db.exec('VACUUM');
        const sizeAfter = fs.existsSync(sqlitePath) ? fs.statSync(sqlitePath).size : 0;
        return res.json({ success: true, message: 'VACUUM completed', sizeAfter });
      } finally {
        db.close();
      }
    } catch (err) {
      const code = (err as { statusCode?: number }).statusCode ?? 500;
      return res.status(code).json({ success: false, error: (err as Error).message });
    }
  });

  /** POST /sqlite/optimize — Run FTS5 optimize */
  router.post('/sqlite/optimize', dashboardAdminAuth, (_req, res) => {
    try {
      assertSqliteActive();
      const sqlitePath = getSqlitePath();
      const db = new DatabaseSync(sqlitePath);
      try {
        db.exec("INSERT INTO instructions_fts(instructions_fts) VALUES('optimize')");
        return res.json({ success: true, message: 'FTS5 index optimized' });
      } finally {
        db.close();
      }
    } catch (err) {
      const code = (err as { statusCode?: number }).statusCode ?? 500;
      return res.status(code).json({ success: false, error: (err as Error).message });
    }
  });

  /** POST /sqlite/integrity-check — Run SQLite integrity check */
  router.post('/sqlite/integrity-check', dashboardAdminAuth, (_req, res) => {
    try {
      assertSqliteActive();
      const sqlitePath = getSqlitePath();
      const db = new DatabaseSync(sqlitePath, { readOnly: true });
      try {
        const rows = db.prepare('PRAGMA integrity_check').all();
        const ok = rows.length === 1 && (rows[0] as Record<string, unknown>).integrity_check === 'ok';
        return res.json({ success: true, ok, results: rows });
      } finally {
        db.close();
      }
    } catch (err) {
      const code = (err as { statusCode?: number }).statusCode ?? 500;
      return res.status(code).json({ success: false, error: (err as Error).message });
    }
  });

  // ── Backup / Restore ──────────────────────────────────────────────────

  /** POST /sqlite/backup — Create manual backup of the SQLite DB */
  router.post('/sqlite/backup', dashboardAdminAuth, (_req, res) => { // lgtm[js/missing-rate-limiting] — parent router applies rate-limit
    try {
      assertSqliteActive();
      const sqlitePath = getSqlitePath();
      if (!fs.existsSync(sqlitePath)) {
        return res.status(404).json({ success: false, error: 'Database file not found' });
      }

      const backupsRoot = getBackupsDir();
      fs.mkdirSync(backupsRoot, { recursive: true });

      const backupDir = uniqueBackupPath(backupsRoot, 'manual-backup-'); // #765: never over an earlier one

      // #686: consistent single-file snapshots (VACUUM INTO), not a checkpoint
      // plus raw copies of a live DB; embeddings.db too when present.
      snapshotSqliteCatalog(backupDir);

      const backupSize = fs.statSync(path.join(backupDir, 'index.db')).size;
      return res.json({ success: true, message: 'Backup created', backupDir, backupSize });
    } catch (err) {
      const code = (err as { statusCode?: number }).statusCode ?? 500;
      return res.status(code).json({ success: false, error: (err as Error).message });
    }
  });

  /** GET /sqlite/backups — List available backups */
  router.get('/sqlite/backups', (_req, res) => { // lgtm[js/missing-rate-limiting] — parent router applies rate-limit
    try {
      const backupsRoot = getBackupsDir();
      if (!fs.existsSync(backupsRoot)) {
        return res.json({ success: true, backups: [] });
      }

      const dirs = fs.readdirSync(backupsRoot)
        .filter(d => {
          const full = path.join(backupsRoot, d);
          return fs.statSync(full).isDirectory() && fs.existsSync(path.join(full, 'index.db'));
        })
        .map(d => {
          const full = path.join(backupsRoot, d);
          const dbSize = fs.statSync(path.join(full, 'index.db')).size;
          const created = fs.statSync(full).mtime.toISOString();
          return { name: d, path: full, dbSize, created };
        })
        .sort((a, b) => b.created.localeCompare(a.created));

      return res.json({ success: true, backups: dirs });
    } catch (err) {
      return res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  /**
   * POST /sqlite/restore — Restore from a named backup. #759: through the
   * shared primitive (storage/sqliteRestore.ts): staged, snapshot safety copy,
   * revision high-water carried forward, a new index_version, one page-level
   * publish that every open handle sees. Never a copy over the live file.
   */
  router.post('/sqlite/restore', dashboardAdminAuth, async (req, res) => { // lgtm[js/missing-rate-limiting] — parent router applies rate-limit
    try {
      assertSqliteActive();
      const { backupName } = req.body as { backupName?: string };
      if (!backupName || typeof backupName !== 'string') {
        return res.status(400).json({ success: false, error: 'Missing "backupName" field' });
      }

      // Sanitize: no path traversal
      if (backupName.includes('..') || backupName.includes('/') || backupName.includes('\\')) {
        return res.status(400).json({ success: false, error: 'Invalid backup name' });
      }

      const backupsRoot = getBackupsDir();
      const backupDb = path.join(backupsRoot, backupName, 'index.db');

      if (!fs.existsSync(backupDb)) {
        return res.status(404).json({ success: false, error: 'Backup not found: ' + backupName });
      }

      // #867 round 4 (R3-1): under the catalog's preparation lock, so no other process imports into it meanwhile.
      const locked = await withCatalogPreparationLock(() => restoreSqliteCatalog({
        livePath: getSqlitePath(),
        sourcePath: backupDb,
        safetyPath: path.join(uniqueBackupPath(backupsRoot, 'pre-restore-'), 'index.db'), // #765: never over an earlier safety copy
        stagingDir: backupsRoot,
        auditAction: 'sqlite/restore',
        auditIds: [backupName],
      }));
      if (locked.busy) return res.status(503).set('Retry-After', '2').json({ success: false, error: CATALOG_LOCK_BUSY_MESSAGE });
      const result = locked.value;
      // #760: embeddings.db is never restored (a backup may have none, its snapshot pruned): re-embed the restored catalog.
      try { scheduleEmbeddingComputeAfterImport(`restore:${backupName}`); } catch { /* never block restore */ }
      return res.json({ success: true, message: 'Restored from ' + backupName, preRestoreSnapshot: result.preRestoreSnapshot, idsCarried: result.idsCarried });
    } catch (err) {
      const code = err instanceof CatalogBusyError ? 503 : (err as { statusCode?: number }).statusCode ?? 500;
      return res.status(code).json({ success: false, error: (err as Error).message });
    }
  });

  // ── Reset / Migrate ───────────────────────────────────────────────────

  /**
   * POST /sqlite/reset — Empty the catalog. #759 (R5): a restore from an empty
   * catalog through the same primitive, so the revision high-water records are
   * kept (a re-added id never reuses a revision number) and every reader sees it.
   */
  router.post('/sqlite/reset', dashboardAdminAuth, async (_req, res) => { // lgtm[js/missing-rate-limiting] — parent router applies rate-limit
    try {
      assertSqliteActive();
      const backupsRoot = getBackupsDir();
      const locked = await withCatalogPreparationLock(() => restoreSqliteCatalog({ // #867 round 4 (R3-1), as /sqlite/restore
        livePath: getSqlitePath(),
        sourcePath: null,
        safetyPath: path.join(uniqueBackupPath(backupsRoot, 'pre-reset-'), 'index.db'), // #765: never over an earlier safety copy
        stagingDir: backupsRoot,
        auditAction: 'sqlite/reset',
      }));
      if (locked.busy) return res.status(503).set('Retry-After', '2').json({ success: false, error: CATALOG_LOCK_BUSY_MESSAGE });
      const result = locked.value;
      return res.json({ success: true, message: 'Database reset — schema reinitialized, revision high-water records kept', preResetSnapshot: result.preRestoreSnapshot, idsCarried: result.idsCarried });
    } catch (err) {
      const code = err instanceof CatalogBusyError ? 503 : (err as { statusCode?: number }).statusCode ?? 500;
      return res.status(code).json({ success: false, error: (err as Error).message });
    }
  });

  /**
   * POST /sqlite/migrate — the one-time JSON -> SQLite import, on demand.
   *
   * #867 S2: this is the same governed import the server runs at start
   * (jsonImportOnce): into an empty, unmarked DB, once. It used to run a full
   * INSERT OR REPLACE migration on every call, so after the import a second
   * call wrote stale JSON over SQLite: an edit reverted, a removed entry came
   * back, an archived one became active beside its archive row, all with
   * `success: true`. Any DB that already holds the catalog is now refused
   * with 409; index_import brings chosen files in deliberately. Kept rather
   * than removed for INDEX_SERVER_SQLITE_MIGRATE_ON_START=0 deployments,
   * whose only import path it is.
   */
  router.post('/sqlite/migrate', dashboardAdminAuth, async (_req, res) => {
    try {
      assertSqliteActive();
      const instrDir = getRuntimeConfig().index.baseDir;
      const sqlitePath = getSqlitePath();
      // #867 round 3 (review L3): under the catalog's preparation lock, never waiting for it:
      // another process preparing or importing this catalog is a 503 to retry, at once.
      if (!isCatalogReady()) return res.status(503).set('Retry-After', '2').json({ success: false, error: describeReadiness(catalogReadiness()) });
      const lock = PreparationLock.tryAcquire(preparationLockPath({ ...preUpgradeInputs(), instructionsDir: instrDir, sqlitePath, backend: 'sqlite' }));
      if (!lock) return res.status(503).set('Retry-After', '2').json({ success: false, error: 'Another index-server process is preparing or importing this catalog now. Nothing was changed. Retry in a few seconds.' });
      let outcome: ReturnType<typeof importJsonOnce>;
      try {
        const store = new SqliteStore(sqlitePath);
        try { outcome = importJsonOnce(store, instrDir, sqlitePath); } finally { store.close(); }
      } finally { lock.release(); }
      if (!outcome.result) {
        const why = outcome.claim === 'adopted'
          ? 'The SQLite catalog already holds entries, so it is the source of truth'
          : 'The JSON catalog was already imported into SQLite';
        return res.status(409).json({
          success: false,
          error: `${why}; nothing was changed. To bring specific JSON files in, use index_import.`,
          claim: outcome.claim,
          ...(outcome.drift ? { drift: outcome.drift } : {}),
        });
      }
      const result = outcome.result;
      touchIndexVersion();
      invalidate();
      return res.json({
        success: true,
        message: `Migrated ${result.migrated} instructions`,
        migrated: result.migrated,
        archivedMigrated: result.archivedMigrated,
        // Files the JSON runtime does not serve, so they were not migrated (#775).
        skipped: result.skipped,
        errors: result.errors,
      });
    } catch (err) {
      const code = (err as { statusCode?: number }).statusCode ?? 500;
      return res.status(code).json({ success: false, error: (err as Error).message });
    }
  });

  /** POST /sqlite/export — Export SQLite instructions back to JSON files */
  router.post('/sqlite/export', dashboardAdminAuth, async (_req, res) => {
    try {
      assertSqliteActive();
      const instrDir = getRuntimeConfig().index.baseDir;
      const sqlitePath = getSqlitePath();
      const result = await migrateSqliteToJson(sqlitePath, instrDir);
      const entries = (k: number, what: string) => `${k} ${what}${k === 1 ? 'entry' : 'entries'}`;
      return res.json({
        success: true,
        message: `Exported ${entries(result.exported, '')} and ${entries(result.archivedExported, 'archived ')} to JSON`,
        exported: result.exported,
        archivedExported: result.archivedExported,
        errors: result.errors,
      });
    } catch (err) {
      // The engine refuses a folder holding ids SQLite does not have, before
      // writing anything: a refusal the operator can act on, not a server fault.
      const refused = /^Export refused:/.test((err as Error).message);
      const code = refused ? 409 : (err as { statusCode?: number }).statusCode ?? 500;
      return res.status(code).json({ success: false, error: (err as Error).message });
    }
  });

  // ── WAL Management ────────────────────────────────────────────────────

  /** POST /sqlite/wal-checkpoint — Flush WAL to main database file */
  router.post('/sqlite/wal-checkpoint', dashboardAdminAuth, (_req, res) => { // lgtm[js/missing-rate-limiting] — parent router applies rate-limit
    try {
      assertSqliteActive();
      const sqlitePath = getSqlitePath();
      const db = new DatabaseSync(sqlitePath);
      try {
        const row = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as Record<string, unknown>;
        const walSizeAfter = fs.existsSync(sqlitePath + '-wal') ? fs.statSync(sqlitePath + '-wal').size : 0;
        return res.json({
          success: true,
          message: 'WAL checkpoint completed (TRUNCATE)',
          checkpoint: row,
          walSizeAfter,
        });
      } finally {
        db.close();
      }
    } catch (err) {
      const code = (err as { statusCode?: number }).statusCode ?? 500;
      return res.status(code).json({ success: false, error: (err as Error).message });
    }
  });

  /** POST /sqlite/analyze — Update query planner statistics */
  router.post('/sqlite/analyze', dashboardAdminAuth, (_req, res) => {
    try {
      assertSqliteActive();
      const sqlitePath = getSqlitePath();
      const db = new DatabaseSync(sqlitePath);
      try {
        db.exec('ANALYZE');
        return res.json({ success: true, message: 'ANALYZE completed — query planner stats updated' });
      } finally {
        db.close();
      }
    } catch (err) {
      const code = (err as { statusCode?: number }).statusCode ?? 500;
      return res.status(code).json({ success: false, error: (err as Error).message });
    }
  });

  /** POST /sqlite/reindex — Rebuild all indexes */
  router.post('/sqlite/reindex', dashboardAdminAuth, (_req, res) => {
    try {
      assertSqliteActive();
      const sqlitePath = getSqlitePath();
      const db = new DatabaseSync(sqlitePath);
      try {
        db.exec('REINDEX');
        return res.json({ success: true, message: 'REINDEX completed — all indexes rebuilt' });
      } finally {
        db.close();
      }
    } catch (err) {
      const code = (err as { statusCode?: number }).statusCode ?? 500;
      return res.status(code).json({ success: false, error: (err as Error).message });
    }
  });

  // ── Grooming ──────────────────────────────────────────────────────────

  /**
   * POST /sqlite/groom — remove orphaned usage rows, optimize FTS5, ANALYZE.
   *
   * #867 follow-up: the orphaned-message step (it joined `messages.recipient`,
   * which does not exist; `recipients` lists agents, not instruction ids) and
   * the deprecated-entry step (it read `instructions.data`, which does not
   * exist) could never run and always reported "skipped"; they are gone.
   * Retiring deprecated entries is index_groom's job, with archive and history.
   * The usage step deleted every row whose id was not active, so an archived
   * entry, or a removed one with kept revisions, came back from a restore with
   * no counts. A usage row is now an orphan only when its id is not active, not
   * archived, and has no kept revision to restore from.
   */
  router.post('/sqlite/groom', dashboardAdminAuth, (_req, res) => {
    try {
      assertSqliteActive();
      const sqlitePath = getSqlitePath();
      const db = new DatabaseSync(sqlitePath);
      const results: string[] = [];
      try {
        // 1. Remove orphaned usage records
        const tables = sqliteTables(db);
        if (tables.has('usage')) {
          const orphanUsage = db.prepare(`DELETE FROM usage WHERE ${usageOrphanWhere(tables)}`).run();
          results.push(`Orphaned usage records removed: ${orphanUsage.changes}`);
        }

        // 2. Optimize FTS5
        try {
          db.exec("INSERT INTO instructions_fts(instructions_fts) VALUES('optimize')");
          results.push('FTS5 index optimized');
        } catch { results.push('FTS5 optimize: skipped'); }

        // 3. ANALYZE for query planner
        db.exec('ANALYZE');
        results.push('ANALYZE completed');

        return res.json({ success: true, message: 'Grooming completed', results });
      } finally {
        db.close();
      }
    } catch (err) {
      const code = (err as { statusCode?: number }).statusCode ?? 500;
      return res.status(code).json({ success: false, error: (err as Error).message });
    }
  });

  // ── Validation ────────────────────────────────────────────────────────

  /** GET /sqlite/validate — Comprehensive database validation (read-only) */
  router.get('/sqlite/validate', dashboardAdminAuth, (_req, res) => {
    try {
      assertSqliteActive();
      const sqlitePath = getSqlitePath();
      const db = new DatabaseSync(sqlitePath, { readOnly: true });
      const checks: Array<{ name: string; pass: boolean; detail?: string }> = [];
      try {
        // 1. Integrity check
        const intRows = db.prepare('PRAGMA integrity_check').all() as Array<Record<string, unknown>>;
        const intOk = intRows.length === 1 && intRows[0].integrity_check === 'ok';
        checks.push({ name: 'integrity_check', pass: intOk, detail: intOk ? 'ok' : JSON.stringify(intRows) });

        // 2. Table counts
        const instrCount = (db.prepare('SELECT COUNT(*) as cnt FROM instructions').get() as Record<string, unknown>)?.cnt as number ?? 0;
        checks.push({ name: 'instructions_exist', pass: instrCount >= 0, detail: `count=${instrCount}` });

        // 3. FTS5 sync
        let ftsCount = -1;
        try {
          ftsCount = (db.prepare('SELECT COUNT(*) as cnt FROM instructions_fts').get() as Record<string, unknown>)?.cnt as number ?? -1;
          checks.push({ name: 'fts5_sync', pass: ftsCount === instrCount, detail: `instructions=${instrCount}, fts=${ftsCount}` });
        } catch {
          checks.push({ name: 'fts5_sync', pass: false, detail: 'FTS5 table not accessible' });
        }

        // 4. Orphaned usage records (same definition as /sqlite/groom)
        try {
          const orphanUsage = (db.prepare(`SELECT COUNT(*) as cnt FROM usage WHERE ${usageOrphanWhere(sqliteTables(db))}`).get() as Record<string, unknown>)?.cnt as number ?? 0;
          checks.push({ name: 'usage_no_orphans', pass: orphanUsage === 0, detail: `orphans=${orphanUsage}` });
        } catch {
          checks.push({ name: 'usage_no_orphans', pass: true, detail: 'usage table not present (ok)' });
        }

        // 5. Embedding consistency
        try {
          const embCount = (db.prepare('SELECT COUNT(*) as cnt FROM embeddings').get() as Record<string, unknown>)?.cnt as number ?? 0;
          const embMetaCount = (db.prepare('SELECT COUNT(*) as cnt FROM embedding_meta').get() as Record<string, unknown>)?.cnt as number ?? 0;
          checks.push({ name: 'embedding_meta_sync', pass: embCount === embMetaCount, detail: `embeddings=${embCount}, meta=${embMetaCount}` });

          const orphanEmb = (db.prepare('SELECT COUNT(*) as cnt FROM embedding_meta WHERE instruction_id NOT IN (SELECT id FROM instructions)').get() as Record<string, unknown>)?.cnt as number ?? 0;
          checks.push({ name: 'embedding_no_orphans', pass: orphanEmb === 0, detail: `orphans=${orphanEmb}` });
        } catch {
          checks.push({ name: 'embedding_meta_sync', pass: true, detail: 'embedding tables not present (ok)' });
        }

        // 6. NULL required fields
        const nullIds = (db.prepare("SELECT COUNT(*) as cnt FROM instructions WHERE id IS NULL OR id = ''").get() as Record<string, unknown>)?.cnt as number ?? 0;
        checks.push({ name: 'no_null_ids', pass: nullIds === 0, detail: `count=${nullIds}` });

        const nullTitles = (db.prepare("SELECT COUNT(*) as cnt FROM instructions WHERE title IS NULL OR title = ''").get() as Record<string, unknown>)?.cnt as number ?? 0;
        checks.push({ name: 'no_null_titles', pass: nullTitles === 0, detail: `count=${nullTitles}` });

        const nullBodies = (db.prepare("SELECT COUNT(*) as cnt FROM instructions WHERE body IS NULL OR body = ''").get() as Record<string, unknown>)?.cnt as number ?? 0;
        checks.push({ name: 'no_null_bodies', pass: nullBodies === 0, detail: `count=${nullBodies}` });

        // 7. WAL mode
        const jm = db.prepare('PRAGMA journal_mode').get() as Record<string, unknown>;
        const isWal = jm?.journal_mode === 'wal';
        checks.push({ name: 'wal_mode', pass: isWal, detail: `journal_mode=${jm?.journal_mode ?? 'unknown'}` });

        const allPass = checks.every(c => c.pass);
        return res.json({
          success: true,
          valid: allPass,
          totalChecks: checks.length,
          passed: checks.filter(c => c.pass).length,
          failed: checks.filter(c => !c.pass).length,
          checks,
        });
      } finally {
        db.close();
      }
    } catch (err) {
      const code = (err as { statusCode?: number }).statusCode ?? 500;
      return res.status(code).json({ success: false, error: (err as Error).message });
    }
  });

  return router;
}
