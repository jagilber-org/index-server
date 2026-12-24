/**
 * SqliteStore — SQLite storage backend using Node.js built-in node:sqlite.
 *
 * Stable, opt-in: selected with INDEX_SERVER_STORAGE_BACKEND=sqlite (the
 * default backend is json).
 *
 * Uses DatabaseSync (synchronous API) — zero third-party dependencies.
 * Requires Node.js >= 22.5.0.
 *
 * Implements IInstructionStore for the storage abstraction layer.
 */

import { DatabaseSync } from 'node:sqlite';
import { InstructionEntry } from '../../models/instruction.js';
import { rowToEntry, archiveRowToEntry, val, audienceVal } from './sqliteRowCodec.js';
import { computeGovernanceHashFromEntries, computeArchiveHashFromEntries } from './hashUtils.js';
import { withRecomputedSourceHash } from '../bodyHash.js';
import { INSTRUCTIONS_DDL, FTS5_DDL, FTS5_REBUILD, PRAGMAS, SCHEMA_VERSION, prepareFtsMigration, assertSchemaNotNewer } from './sqliteSchema.js';
import { openSqliteReadOnly, sqliteTableNames } from './sqliteReadOnly.js';
import { log, logWarn } from '../logger.js';
import { logAudit } from '../auditLog.js';
import { detectDowngrade, repairDowngrade, type DowngradeRepairReport } from './sqliteDowngradeRepair.js';
import { revisionOf } from './contentRevision.js';
import { captureSqliteRevision, SqliteRevisionStore, sqlitePurgeArchived, sqliteRemove, sqliteRevisionAccess } from './sqliteRevisionStore.js';
import type { IRevisionStore, RevisionAccess } from './revisionTypes.js';
import { inImmediate, listSqliteHighWater, raiseSqliteHighWater, recordSqliteHighWater, sqliteArchivedEditRevision, sqliteCasWrite, sqliteRestoreAllocate } from './sqliteCasWrite.js';
import { assertArchivedRevision, lifecycleCapture } from './lifecycleCapture.js';
import type {
  ArchivedEditOptions,
  IInstructionStore,
  ListOptions,
  QueryOptions,
  ScopedListOptions,
  SearchOptions,
  SearchResult,
  LoadResult,
  ArchiveMeta,
  ListArchivedOpts,
  RestoreMode,
  RemoveOptions,
  RestoreOptions,
  WriteOptions,
  WriteOutcome,
} from './types.js';

/** SqliteStore.claimJsonImport outcome (#683). */
export type JsonImportClaim = 'import' | 'done' | 'adopted' | 'resume' | 'busy';

// Column mapping (rowToEntry, archiveRowToEntry, val, audienceVal) lives in sqliteRowCodec.ts.

function isDuplicateColumnError(error: unknown, column: string): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message.toLowerCase();
  const columnName = column.toLowerCase();
  return (message.includes('duplicate column') || message.includes('duplicate column name')) && message.includes(columnName);
}

// ── SqliteStore ──────────────────────────────────────────────────────────────

/** #677: upsert keeps the rowid, so the FTS UPDATE trigger fires (INSERT OR REPLACE left stale FTS postings). */
const INSTRUCTIONS_UPSERT = ' ON CONFLICT(id) DO UPDATE SET title = excluded.title, body = excluded.body, rationale = excluded.rationale, priority = excluded.priority, audience = excluded.audience, requirement = excluded.requirement, categories = excluded.categories, content_type = excluded.content_type, primary_category = excluded.primary_category, source_hash = excluded.source_hash, schema_version = excluded.schema_version, deprecated_by = excluded.deprecated_by, created_at = excluded.created_at, updated_at = excluded.updated_at, version = excluded.version, status = excluded.status, owner = excluded.owner, priority_tier = excluded.priority_tier, classification = excluded.classification, last_reviewed_at = excluded.last_reviewed_at, next_review_due = excluded.next_review_due, review_interval_days = excluded.review_interval_days, change_log = excluded.change_log, supersedes = excluded.supersedes, archived_at = excluded.archived_at, workspace_id = excluded.workspace_id, user_id = excluded.user_id, team_ids = excluded.team_ids, semantic_summary = excluded.semantic_summary, created_by_agent = excluded.created_by_agent, source_workspace = excluded.source_workspace, extensions = excluded.extensions, links = excluded.links, risk_score = excluded.risk_score, usage_count = excluded.usage_count, first_seen_ts = excluded.first_seen_ts, last_used_at = excluded.last_used_at, retrieved_count = excluded.retrieved_count, applied_count = excluded.applied_count, last_retrieved_at = excluded.last_retrieved_at, last_applied_at = excluded.last_applied_at, content_revision = excluded.content_revision';

export class SqliteStore implements IInstructionStore {
  private db: DatabaseSync;
  private loaded = false;
  private cache: Map<string, InstructionEntry> = new Map();
  /**
   * Set when this open detected and repaired a pre-#682 build's writes
   * (sqliteDowngradeRepair.ts); the opener audits it. Null otherwise.
   */
  downgradeRepair: DowngradeRepairReport | null = null;
  /** False only on a read-only open of a DB that predates the archive table. */
  private hasArchiveTable = true;

  /**
   * `readOnly` (#705, INDEX_SERVER_MUTATION=0): open without writing, and skip
   * PRAGMAs, DDL, column migration and the schema_version stamp. An older
   * schema is read as-is; a DB with no instructions table is refused.
   */
  constructor(dbPath: string, opts: { readOnly?: boolean } = {}) {
    if (opts.readOnly) {
      this.db = openSqliteReadOnly(dbPath);
      try { assertSchemaNotNewer(this.db, dbPath); } catch (err) { this.db.close(); throw err; }
      this.checkReadableSchema(dbPath);
    } else {
      this.db = new DatabaseSync(dbPath);
      // A failed open must not leave the handle to GC: getStoreForDir retries the open (#769).
      // N7: checked before PRAGMAS, which already write (journal_mode).
      try { assertSchemaNotNewer(this.db, dbPath); this.initSchema(); } catch (err) { try { this.db.close(); } catch { /* not open */ } throw err; }
    }
  }

  /** Drop the row cache so a reused handle reads the DB again, like a fresh store. */
  resetCache(): void {
    this.cache.clear();
    this.loaded = false;
  }

  private checkReadableSchema(dbPath: string): void {
    const tables = sqliteTableNames(this.db);
    if (!tables.has('instructions')) {
      this.db.close();
      throw new Error(
        `${dbPath} has no instructions table. INDEX_SERVER_MUTATION=0 opens the catalog DB read-only and never creates or migrates its schema. ` +
          'Start once with INDEX_SERVER_MUTATION=1 to initialize it, or point INDEX_SERVER_SQLITE_PATH at a current catalog DB.',
      );
    }
    this.hasArchiveTable = tables.has('instructions_archive');
    const row = tables.has('metadata')
      ? (this.db.prepare('SELECT value FROM metadata WHERE key = ?').get('schema_version') as { value: string } | undefined)
      : undefined;
    if (row?.value !== SCHEMA_VERSION) {
      logWarn(
        `[storage] ${dbPath} is at schema_version ${row?.value ?? '(unstamped)'}; current is ${SCHEMA_VERSION}. ` +
          `INDEX_SERVER_MUTATION=0 reads it as-is without migrating: columns it lacks read as unset${this.hasArchiveTable ? '' : ' and it has no archive'}. ` +
          'Start once with INDEX_SERVER_MUTATION=1 to migrate it.',
      );
    }
  }

  private initSchema(): void {
    this.db.exec(PRAGMAS);
    // #682: schema setup, downgrade detection, the repair and the version stamp
    // are ONE transaction. Otherwise a second process opening a brand-new DB can
    // land between the first one's DDL and its stamp, see the column with no
    // schema_version, and take it for a downgrade. IMMEDIATE waits out
    // busy_timeout while another process initializes.
    let repaired: DowngradeRepairReport | null = null;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Checked before the DDL, which would create the column on a fresh DB.
      const downgraded = detectDowngrade(this.db);
      this.db.exec(INSTRUCTIONS_DDL);
      this.ensureColumn('instructions', 'extensions', 'TEXT');
      this.ensureColumn('instructions', 'links', 'TEXT');
      this.ensureColumn('instructions_archive', 'links', 'TEXT');
      // Split usage counters (issue #418) — added without a DEFAULT so that rows
      // predating these columns read back NULL ("unknown") instead of a fabricated
      // 0/0 split. write() always binds an explicit value for new/updated rows.
      for (const table of ['instructions', 'instructions_archive']) {
        this.ensureColumn(table, 'retrieved_count', 'INTEGER');
        this.ensureColumn(table, 'applied_count', 'INTEGER');
        this.ensureColumn(table, 'last_retrieved_at', 'TEXT');
        this.ensureColumn(table, 'last_applied_at', 'TEXT');
        // #682: existing rows become revision 1 (no fabricated history).
        this.ensureColumn(table, 'content_revision', 'INTEGER NOT NULL DEFAULT 1');
      }
      // FTS5 for full-text search (with content sync triggers)
      // #677 (schema 5): FTS gains semantic_summary. Rebuilt when the table is replaced or the DB was
      // stamped by another schema version, whose INSERT OR REPLACE writes leave stale postings.
      const stamped = (this.db.prepare('SELECT value FROM metadata WHERE key = ?').get('schema_version') as { value: string } | undefined)?.value;
      const rebuildFts = prepareFtsMigration(this.db, stamped);
      let ftsReady = true;
      try {
        this.db.exec(FTS5_DDL);
      } catch (err) {
        // IF NOT EXISTS makes a re-run a no-op, so this is a real failure (e.g. no FTS5 in this SQLite build).
        // The catalog still opens; keyword search ranks in memory (searchFtsFilter.ts).
        ftsReady = false;
        log('WARN', `[storage] FTS5 setup failed (${(err as Error).message}); keyword search ranks in memory`);
      }
      if (rebuildFts && ftsReady) this.db.exec(FTS5_REBUILD);
      if (downgraded) repaired = repairDowngrade(this.db, SCHEMA_VERSION);
      // Stamp / migrate schema version. CREATE TABLE IF NOT EXISTS makes the
      // archive table appear on previously-v1 DBs without touching active rows.
      const meta = this.db.prepare('SELECT value FROM metadata WHERE key = ?').get('schema_version') as
        | { value: string } | undefined;
      if (!meta) {
        this.db.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)').run('schema_version', SCHEMA_VERSION);
      } else if (meta.value !== SCHEMA_VERSION) {
        this.db.prepare('UPDATE metadata SET value = ? WHERE key = ?').run(SCHEMA_VERSION, 'schema_version');
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* no transaction left to roll back */ }
      throw err;
    }
    // Reported only once the repair has committed.
    if (repaired) {
      this.downgradeRepair = repaired;
      log('ERROR', `[storage] A build older than #682 wrote this catalog DB after it was migrated to schema ${SCHEMA_VERSION}: contentRevision may have gone backwards. Renumbered ${repaired.activeRows} active and ${repaired.archivedRows} archived entries past their high-water marks, so every outstanding expectedRevision now fails and clients re-read. Rollback across #682 is supported only by restoring the pre-upgrade backup.`);
      // Audited here, beside the ERROR, so every opener records it (A-5): the restamp means no later open repairs, or audits, again. Counts only, no ids or content.
      logAudit('catalog_downgrade_repair', undefined, { activeRows: repaired.activeRows, archivedRows: repaired.archivedRows });
    }
  }
  private ensureColumn(table: string, column: string, ddl: string): void {
    const rows = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
    if (rows.some(row => row.name === column)) return;
    try {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
    } catch (error) {
      if (!isDuplicateColumnError(error, column)) throw error;
    }
  }

  // ── Lifecycle ──────────────────────────────────────────────────────

  load(): LoadResult {
    const rows = this.db.prepare('SELECT * FROM instructions').all();
    const entries: InstructionEntry[] = [];
    const errors: { file: string; error: string }[] = [];

    for (const row of rows) {
      try {
        entries.push(rowToEntry(row));
      } catch (err) {
        errors.push({
          file: (row.id as string) ?? 'unknown',
          error: err instanceof Error ? err.message : 'Row parse error',
        });
      }
    }

    this.cache.clear();
    for (const e of entries) {
      this.cache.set(e.id, e);
    }
    this.loaded = true;

    return {
      entries,
      hash: computeGovernanceHashFromEntries(entries),
      errors,
      debug: { scanned: rows.length, accepted: entries.length, skipped: errors.length },
      summary: {
        scanned: rows.length,
        accepted: entries.length,
        skipped: errors.length,
        reasons: errors.length > 0 ? { 'row-parse-error': errors.length } : {},
      },
    };
  }

  close(): void {
    this.cache.clear();
    this.loaded = false;
    this.db.close();
  }

  // ── CRUD ───────────────────────────────────────────────────────────

  get(id: string): InstructionEntry | null {
    this.ensureLoaded();
    return this.cache.get(id) ?? null;
  }

  write(entry: InstructionEntry, opts?: WriteOptions): WriteOutcome {
    // #682: read, compare, assign contentRevision and write in one BEGIN IMMEDIATE.
    // Epic #668 S3: with capture on, the pre-image is stored in that same transaction.
    const { outcome } = sqliteCasWrite(this.db, entry, opts, id => this.readActiveRow(id), row => this.insertActiveRow(row, opts?.createOnly), (pre, meta) => captureSqliteRevision(this.db, pre, meta));
    return outcome;
  }

  /** Revision history on this catalog DB (Epic #668 S3). Reads and purge work with capture off. */
  revisions(): IRevisionStore { return new SqliteRevisionStore(this.db); }
  revisionAccess(): RevisionAccess { return sqliteRevisionAccess(this.db); } // Epic #668 S8: retention

  /** Raise an id's high-water record (MAX upsert). Migration copies only (design §5.1). */
  raiseHighWater(id: string, revision: number): void { raiseSqliteHighWater(this.db, id, revision); }

  /** Every high-water record, for migration copies. */
  listHighWater(): Array<{ id: string; revision: number }> { return listSqliteHighWater(this.db); }

  private readActiveRow(id: string): InstructionEntry | null {
    const row = this.db.prepare('SELECT * FROM instructions WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? rowToEntry(row) : null;
  }

  private insertActiveRow(entry: InstructionEntry, createOnly?: boolean): void {
    const sql = `INSERT INTO instructions (
      id, title, body, rationale, priority, audience, requirement,
      categories, content_type, primary_category, source_hash,
      schema_version, deprecated_by, created_at, updated_at,
      version, status, owner, priority_tier, classification,
      last_reviewed_at, next_review_due, review_interval_days,
      change_log, supersedes, archived_at, workspace_id, user_id,
      team_ids, semantic_summary, created_by_agent, source_workspace,
      extensions, links,
      risk_score, usage_count, first_seen_ts, last_used_at,
      retrieved_count, applied_count, last_retrieved_at, last_applied_at,
      content_revision
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?
    )${createOnly ? '' : INSTRUCTIONS_UPSERT}`;

    const safeAudience = audienceVal(entry.audience);
    this.db.prepare(sql).run(
      entry.id,
      entry.title,
      entry.body,
      val(entry.rationale),
      val(entry.priority) ?? 0,
      safeAudience,
      val(entry.requirement) ?? 'may',
      JSON.stringify(entry.categories ?? []),
      val(entry.contentType) ?? 'instruction',
      val(entry.primaryCategory),
      entry.sourceHash ?? '',
      entry.schemaVersion ?? '4',
      val(entry.deprecatedBy),
      val(entry.createdAt) ?? new Date().toISOString(),
      val(entry.updatedAt) ?? new Date().toISOString(),
      val(entry.version),
      val(entry.status),
      val(entry.owner),
      val(entry.priorityTier),
      val(entry.classification),
      val(entry.lastReviewedAt),
      val(entry.nextReviewDue),
      val(entry.reviewIntervalDays),
      JSON.stringify(entry.changeLog ?? []),
      val(entry.supersedes),
      val(entry.archivedAt),
      val(entry.workspaceId),
      val(entry.userId),
      JSON.stringify(entry.teamIds ?? []),
      val(entry.semanticSummary),
      val(entry.createdByAgent),
      val(entry.sourceWorkspace),
      entry.extensions === undefined ? null : JSON.stringify(entry.extensions),
      JSON.stringify(entry.links ?? []),
      val(entry.riskScore),
      val(entry.usageCount) ?? 0,
      val(entry.firstSeenTs),
      val(entry.lastUsedAt),
      val(entry.retrievedCount),
      val(entry.appliedCount),
      val(entry.lastRetrievedAt),
      val(entry.lastAppliedAt),
      revisionOf(entry),
    );
    raiseSqliteHighWater(this.db, entry.id, revisionOf(entry)); // #682: eager high-water mark, same transaction

    // Update in-memory cache with normalized audience
    const cached = entry.audience === safeAudience ? entry : { ...entry, audience: safeAudience as InstructionEntry['audience'] };
    this.cache.set(entry.id, cached);
    this.loaded = true;
  }

  remove(id: string, opts?: RemoveOptions): void {
    sqliteRemove(this.db, id, rid => this.readActiveRow(rid), opts); // design §5.1/§8.1: high-water, history and delete in one transaction
    this.cache.delete(id);
  }

  // ── Queries ────────────────────────────────────────────────────────

  list(opts?: ListOptions): InstructionEntry[] {
    this.ensureLoaded();
    let result = Array.from(this.cache.values());

    if (opts?.category) {
      result = result.filter(e => e.categories?.includes(opts.category!));
    }
    if (opts?.contentType) {
      result = result.filter(e => e.contentType === opts.contentType);
    }

    return result;
  }

  query(opts: QueryOptions): InstructionEntry[] {
    this.ensureLoaded();
    let result = Array.from(this.cache.values());

    if (opts.text) {
      const lower = opts.text.toLowerCase();
      result = result.filter(e =>
        e.title.toLowerCase().includes(lower) ||
        e.body.toLowerCase().includes(lower) ||
        (e.semanticSummary && e.semanticSummary.toLowerCase().includes(lower))
      );
    }

    if (opts.categoriesAny?.length) {
      const set = new Set(opts.categoriesAny);
      result = result.filter(e => e.categories?.some(c => set.has(c)));
    }

    if (opts.categoriesAll?.length) {
      result = result.filter(e =>
        opts.categoriesAll!.every(c => e.categories?.includes(c))
      );
    }

    if (opts.excludeCategories?.length) {
      const excl = new Set(opts.excludeCategories);
      result = result.filter(e => !e.categories?.some(c => excl.has(c)));
    }

    if (opts.contentType) {
      result = result.filter(e => e.contentType === opts.contentType);
    }

    if (opts.priorityMin !== undefined) {
      result = result.filter(e => e.priority >= opts.priorityMin!);
    }

    if (opts.priorityMax !== undefined) {
      result = result.filter(e => e.priority <= opts.priorityMax!);
    }

    if (opts.priorityTiers?.length) {
      const tiers = new Set(opts.priorityTiers);
      result = result.filter(e => e.priorityTier && tiers.has(e.priorityTier));
    }

    if (opts.requirements?.length) {
      const reqs = new Set(opts.requirements);
      result = result.filter(e => reqs.has(e.requirement));
    }

    if (opts.offset) {
      result = result.slice(opts.offset);
    }
    if (opts.limit) {
      result = result.slice(0, opts.limit);
    }

    return result;
  }

  listScoped(opts: ScopedListOptions): InstructionEntry[] {
    this.ensureLoaded();
    let result = Array.from(this.cache.values());

    if (opts.userId) {
      result = result.filter(e => e.userId === opts.userId || e.audience === 'all');
    }
    if (opts.workspaceId) {
      result = result.filter(e => e.workspaceId === opts.workspaceId || e.audience === 'all');
    }
    if (opts.teamIds?.length) {
      const teams = new Set(opts.teamIds);
      result = result.filter(e =>
        e.audience === 'all' ||
        e.teamIds?.some(t => teams.has(t))
      );
    }

    return result;
  }

  search(opts: SearchOptions): SearchResult[] {
    this.ensureLoaded();
    const results: SearchResult[] = [];

    for (const entry of this.cache.values()) {
      let score = 0;
      const titleLower = entry.title.toLowerCase();
      const bodyLower = entry.body.toLowerCase();
      const catStr = (entry.categories ?? []).join(' ').toLowerCase();

      for (const kw of opts.keywords) {
        const kwLower = opts.caseSensitive ? kw : kw.toLowerCase();
        const title = opts.caseSensitive ? entry.title : titleLower;
        const body = opts.caseSensitive ? entry.body : bodyLower;

        if (title.includes(kwLower)) score += 3;
        if (body.includes(kwLower)) score += 1;
        if (opts.includeCategories && catStr.includes(kwLower)) score += 2;
      }

      if (score > 0) {
        results.push({ id: entry.id, score });
      }
    }

    results.sort((a, b) => b.score - a.score);
    if (opts.limit) {
      return results.slice(0, opts.limit);
    }
    return results;
  }

  categories(): Map<string, number> {
    this.ensureLoaded();
    const counts = new Map<string, number>();
    for (const entry of this.cache.values()) {
      for (const cat of entry.categories ?? []) {
        counts.set(cat, (counts.get(cat) ?? 0) + 1);
      }
    }
    return counts;
  }

  // ── FTS5 Search ────────────────────────────────────────────────────

  /**
   * #677: ids whose FTS row matches `match` (an FTS5 query). Reads the FTS
   * index only: no row load and no ensureLoaded(), so keyword search can use
   * it as a candidate filter on every query (searchFtsFilter.ts).
   * @throws When FTS5 rejects the query or is unavailable; the caller ranks in memory.
   */
  ftsMatchIds(match: string): string[] {
    return (this.db.prepare('SELECT id FROM instructions_fts WHERE instructions_fts MATCH ?').all(match) as Array<{ id: string }>).map(r => r.id);
  }

  /**
   * Full-text search using FTS5 with BM25 ranking.
   * More efficient than in-memory scan for large instruction sets.
   * Falls back to in-memory search if FTS5 is unavailable.
   */
  searchFts(opts: SearchOptions): SearchResult[] {
    this.ensureLoaded();
    try {
      // Build FTS5 MATCH query: OR all keywords
      const matchTerms = opts.keywords
        .map(kw => `"${kw.replace(/"/g, '""')}"`)
        .join(' OR ');

      const sql = `
        SELECT id, bm25(instructions_fts, 0, 10.0, 5.0, 1.0) as rank
        FROM instructions_fts
        WHERE instructions_fts MATCH ?
        ORDER BY rank
        ${opts.limit ? 'LIMIT ?' : ''}
      `;

      const params: unknown[] = [matchTerms];
      if (opts.limit) params.push(opts.limit);

      const rows = this.db.prepare(sql).all(...params);
      return rows.map(row => {
        const r = row as Record<string, unknown>;
        return {
          id: r.id as string,
          // BM25 returns negative scores (lower = better), negate for positive ranking
          score: -(r.rank as number),
        };
      });
    } catch {
      // FTS5 unavailable — fall back to in-memory search
      return this.search(opts);
    }
  }

  // ── Integrity ──────────────────────────────────────────────────────

  computeHash(): string {
    this.ensureLoaded();
    return computeGovernanceHashFromEntries(Array.from(this.cache.values()));
  }

  count(): number {
    this.ensureLoaded();
    return this.cache.size;
  }

  // ── Metadata (#683) ────────────────────────────────────────────────

  /** A `metadata` value, or undefined when absent (or on a read-only DB that predates the table). */
  getMeta(key: string): string | undefined {
    try {
      const row = this.db.prepare('SELECT value FROM metadata WHERE key = ?').get(key) as { value: string } | undefined;
      return row?.value;
    } catch {
      return undefined;
    }
  }

  /** Insert or update a `metadata` value. Throws on a read-only handle. */
  setMeta(key: string, value: string): void {
    this.db.prepare('INSERT INTO metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  /**
   * #683: decide the one-time JSON import under the write lock, so two
   * processes starting together cannot both import. With no marker, an EMPTY
   * DB (no active or archived rows) is claimed with `pending:<now>` and the
   * caller imports; a non-empty DB is marked done without importing, because
   * it is already the source of truth (the caller reports, never imports). A
   * `pending:` marker younger than `staleMs` is another process's import in
   * progress ('busy'). An older one is an import that died: it is re-claimed,
   * as a full import while the DB is still empty, or as 'resume' (insert only
   * the missing ids, never overwrite) once it has rows.
   */
  claimJsonImport(key: string, now: string, staleMs: number): JsonImportClaim {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const marker = this.getMeta(key);
      const pendingSince = marker?.startsWith('pending:') ? Date.parse(marker.slice('pending:'.length)) : undefined;
      let outcome: JsonImportClaim;
      if (marker !== undefined && pendingSince === undefined) {
        outcome = 'done';
      } else if (pendingSince !== undefined && Date.parse(now) - pendingSince < staleMs) {
        outcome = 'busy';
      } else {
        const active = (this.db.prepare('SELECT COUNT(*) AS n FROM instructions').get() as { n: number }).n;
        const archived = this.hasArchiveTable
          ? (this.db.prepare('SELECT COUNT(*) AS n FROM instructions_archive').get() as { n: number }).n
          : 0;
        outcome = active + archived === 0 ? 'import' : marker === undefined ? 'adopted' : 'resume';
        this.setMeta(key, outcome === 'adopted' ? now : `pending:${now}`);
      }
      this.db.exec('COMMIT');
      return outcome;
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* swallow */ }
      throw err;
    }
  }

  /** Drop this process's `pending:` claim after an import that threw, so a later start can retry. */
  releaseJsonImport(key: string, claimedAt: string): void {
    this.db.prepare('DELETE FROM metadata WHERE key = ? AND value = ?').run(key, `pending:${claimedAt}`);
  }

  // ── Archive Lifecycle ──────────────────────────────────────────────

  /**
   * Insert a row into `instructions_archive`. Uses the same column order as
   * the active table plus the four archive metadata columns. Designed to be
   * called inside a transaction.
   */
  private insertArchiveRow(entry: InstructionEntry): void {
    const sql = `INSERT INTO instructions_archive (
      id, title, body, rationale, priority, audience, requirement,
      categories, content_type, primary_category, source_hash,
      schema_version, deprecated_by, created_at, updated_at,
      version, status, owner, priority_tier, classification,
      last_reviewed_at, next_review_due, review_interval_days,
      change_log, supersedes, archived_at, workspace_id, user_id,
      team_ids, semantic_summary, created_by_agent, source_workspace,
      extensions, links, risk_score, usage_count, first_seen_ts, last_used_at,
      retrieved_count, applied_count, last_retrieved_at, last_applied_at,
      archived_by, archive_reason, archive_source, restore_eligible,
      content_revision
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?
    )`;
    this.db.prepare(sql).run(
      entry.id,
      entry.title,
      entry.body,
      val(entry.rationale),
      val(entry.priority) ?? 0,
      audienceVal(entry.audience),
      val(entry.requirement) ?? 'recommended',
      JSON.stringify(entry.categories ?? []),
      val(entry.contentType) ?? 'instruction',
      val(entry.primaryCategory),
      entry.sourceHash ?? '',
      entry.schemaVersion ?? '8',
      val(entry.deprecatedBy),
      val(entry.createdAt) ?? new Date().toISOString(),
      val(entry.updatedAt) ?? new Date().toISOString(),
      val(entry.version),
      val(entry.status),
      val(entry.owner),
      val(entry.priorityTier),
      val(entry.classification),
      val(entry.lastReviewedAt),
      val(entry.nextReviewDue),
      val(entry.reviewIntervalDays),
      JSON.stringify(entry.changeLog ?? []),
      val(entry.supersedes),
      val(entry.archivedAt),
      val(entry.workspaceId),
      val(entry.userId),
      JSON.stringify(entry.teamIds ?? []),
      val(entry.semanticSummary),
      val(entry.createdByAgent),
      val(entry.sourceWorkspace),
      entry.extensions === undefined ? null : JSON.stringify(entry.extensions),
      JSON.stringify(entry.links ?? []),
      val(entry.riskScore),
      val(entry.usageCount) ?? 0,
      val(entry.firstSeenTs),
      val(entry.lastUsedAt),
      val(entry.retrievedCount),
      val(entry.appliedCount),
      val(entry.lastRetrievedAt),
      val(entry.lastAppliedAt),
      val(entry.archivedBy),
      val(entry.archiveReason),
      val(entry.archiveSource),
      (entry.restoreEligible ?? true) ? 1 : 0,
      revisionOf(entry),
    );
    raiseSqliteHighWater(this.db, entry.id, revisionOf(entry)); // #682: eager high-water mark
  }

  archive(id: string, meta?: ArchiveMeta): InstructionEntry {
    const activeRow = this.db.prepare('SELECT * FROM instructions WHERE id = ?').get(id) as
      | Record<string, unknown> | undefined;
    if (!activeRow) {
      throw new Error(`archive: no active entry with id "${id}"`);
    }
    const active = rowToEntry(activeRow);
    const archived: InstructionEntry = {
      ...active,
      archivedAt: meta?.archivedAt ?? new Date().toISOString(),
      archivedBy: meta?.archivedBy,
      archiveReason: meta?.archiveReason,
      archiveSource: meta?.archiveSource,
      restoreEligible: meta?.restoreEligible ?? true,
    };

    // Joins a caller's open transaction (Epic #668 S7: the archived event is appended in the same one).
    inImmediate(this.db, () => {
      // Overwrite any prior archive copy of this id (parity with JsonFileStore).
      // Its revision raises the high-water mark first (design §5.1, Morpheus gate item 5).
      recordSqliteHighWater(this.db, 'instructions_archive', id);
      this.db.prepare('DELETE FROM instructions_archive WHERE id = ?').run(id);
      this.insertArchiveRow(archived);
      this.db.prepare('DELETE FROM instructions WHERE id = ?').run(id);
    });

    this.cache.delete(id);
    return archived;
  }

  /**
   * Insert (or replace) an archived entry directly into `instructions_archive`,
   * in one transaction. Used by JSON → SQLite migration, which holds the
   * archived content itself, so no active row is written first (#775).
   *
   * @param entry - the archived entry, with its archive metadata.
   * @param opts.dropActive - also delete any active row with this id in the
   *   same transaction: archive()'s move, with the caller's content. Without
   *   it the active table is not touched, so an id that is also active keeps
   *   its active row.
   * @throws if `entry.id` is empty or the write fails (rolled back).
   */
  insertArchived(entry: InstructionEntry, opts?: { dropActive?: boolean }): void {
    if (!entry.id) throw new Error('insertArchived: entry.id is required');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM instructions_archive WHERE id = ?').run(entry.id);
      this.insertArchiveRow({ ...entry, archivedAt: entry.archivedAt ?? new Date().toISOString() });
      if (opts?.dropActive) this.db.prepare('DELETE FROM instructions WHERE id = ?').run(entry.id);
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* swallow */ }
      throw err;
    }
    if (opts?.dropActive) this.cache.delete(entry.id);
  }

  restore(id: string, mode: RestoreMode = 'reject', opts?: RestoreOptions): InstructionEntry {
    const archivedRow = this.db.prepare('SELECT * FROM instructions_archive WHERE id = ?').get(id) as
      | Record<string, unknown> | undefined;
    if (!archivedRow) {
      throw new Error(`restore: no archived entry with id "${id}"`);
    }
    const archived = archiveRowToEntry(archivedRow);
    if (archived.restoreEligible === false) {
      throw new Error(`restore: entry "${id}" is marked restoreEligible=false (ineligible)`);
    }
    const collision = this.db.prepare('SELECT 1 FROM instructions WHERE id = ?').get(id);
    if (collision && mode !== 'overwrite') {
      throw new Error(`restore: active entry with id "${id}" already exists (collision)`);
    }

    // #684: restore is a write to the active catalog -- recompute, never trust the archived hash.
    const restored: InstructionEntry = withRecomputedSourceHash(archived);
    delete restored.archivedAt;
    delete restored.archivedBy;
    delete restored.archiveReason;
    delete restored.archiveSource;
    delete restored.restoreEligible;

    // Joins a caller's open transaction (Epic #668 S7: the restored event is appended in the same one).
    inImmediate(this.db, () => {
      // design §5.1: a restore in either mode takes 1 + high-water.
      restored.contentRevision = sqliteRestoreAllocate(this.db, id);
      // Epic #668 S5: overwrite keeps the displaced active record, in this transaction (§8).
      const displaced = mode === 'overwrite' ? this.readActiveRow(id) : null;
      const capture = lifecycleCapture(opts?.capture, displaced, restored);
      if (capture) captureSqliteRevision(this.db, displaced!, capture);
      // An upsert (ON CONFLICT(id) DO UPDATE) — fine for both branches, and it keeps the rowid FTS indexes.
      this.writeActiveRowFromEntry(restored);
      this.db.prepare('DELETE FROM instructions_archive WHERE id = ?').run(id);
    });

    this.cache.set(id, restored);
    return restored;
  }

  purge(id: string): void {
    sqlitePurgeArchived(this.db, id); // design §5.1, §8.1: high-water, history, events and the archived row
  }

  updateArchived(entry: InstructionEntry, opts?: ArchivedEditOptions): InstructionEntry {
    const id = entry.id;
    if (!id) throw new Error('updateArchived: entry.id is required');
    const existing = this.db.prepare('SELECT 1 FROM instructions_archive WHERE id = ?').get(id);
    if (!existing) {
      throw new Error(`updateArchived: no archived entry with id "${id}"`);
    }
    // inImmediate, not a bare BEGIN: its capture and noop counts apply on COMMIT (Epic #668 S10).
    return inImmediate(this.db, () => {
      const stored = this.getArchived(id);
      assertArchivedRevision(id, stored, opts?.expectedRevision); // design §5.2
      entry = { ...entry, contentRevision: sqliteArchivedEditRevision(this.db, entry) }; // #793 B1
      const capture = lifecycleCapture(opts?.capture, stored, entry); // Epic #668 S5, §8
      if (capture) captureSqliteRevision(this.db, stored!, capture);
      this.db.prepare('DELETE FROM instructions_archive WHERE id = ?').run(id);
      this.insertArchiveRow(entry);
      return entry;
    });
  }

  getArchived(id: string): InstructionEntry | null {
    if (!this.hasArchiveTable) return null;
    const row = this.db.prepare('SELECT * FROM instructions_archive WHERE id = ?').get(id) as
      | Record<string, unknown> | undefined;
    if (!row) return null;
    return archiveRowToEntry(row);
  }

  listArchived(opts?: ListArchivedOpts): InstructionEntry[] {
    if (!this.hasArchiveTable) return [];
    const where: string[] = [];
    const params: unknown[] = [];
    if (opts?.reason) { where.push('archive_reason = ?'); params.push(opts.reason); }
    if (opts?.source) { where.push('archive_source = ?'); params.push(opts.source); }
    if (opts?.archivedBy) { where.push('archived_by = ?'); params.push(opts.archivedBy); }
    if (opts?.restoreEligible !== undefined) {
      where.push('restore_eligible = ?');
      params.push(opts.restoreEligible ? 1 : 0);
    }
    let sql = 'SELECT * FROM instructions_archive';
    if (where.length) sql += ' WHERE ' + where.join(' AND ');
    sql += ' ORDER BY COALESCE(archived_at, \'\') ASC, id ASC';
    if (opts?.limit !== undefined) {
      sql += ' LIMIT ?';
      params.push(opts.limit);
      if (opts.offset !== undefined) {
        sql += ' OFFSET ?';
        params.push(opts.offset);
      }
    } else if (opts?.offset !== undefined) {
      // SQLite requires LIMIT before OFFSET; use a large sentinel.
      sql += ' LIMIT -1 OFFSET ?';
      params.push(opts.offset);
    }
    const rows = this.db.prepare(sql).all(...params) as Record<string, unknown>[];
    return rows.map(archiveRowToEntry);
  }

  countArchived(): number {
    if (!this.hasArchiveTable) return 0;
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM instructions_archive').get() as
      | { n: number } | undefined;
    return row?.n ?? 0;
  }

  computeArchiveHash(): string {
    return computeArchiveHashFromEntries(this.listArchived());
  }

  /** @internal Active-row writer used by restore() to avoid touching cache twice. */
  private writeActiveRowFromEntry(entry: InstructionEntry): void {
    const sql = `INSERT INTO instructions (
      id, title, body, rationale, priority, audience, requirement,
      categories, content_type, primary_category, source_hash,
      schema_version, deprecated_by, created_at, updated_at,
      version, status, owner, priority_tier, classification,
      last_reviewed_at, next_review_due, review_interval_days,
      change_log, supersedes, archived_at, workspace_id, user_id,
      team_ids, semantic_summary, created_by_agent, source_workspace,
      extensions, links,
      risk_score, usage_count, first_seen_ts, last_used_at,
      retrieved_count, applied_count, last_retrieved_at, last_applied_at,
      content_revision
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?
    )${INSTRUCTIONS_UPSERT}`;
    this.db.prepare(sql).run(
      entry.id,
      entry.title,
      entry.body,
      val(entry.rationale),
      val(entry.priority) ?? 0,
      audienceVal(entry.audience),
      val(entry.requirement) ?? 'recommended',
      JSON.stringify(entry.categories ?? []),
      val(entry.contentType) ?? 'instruction',
      val(entry.primaryCategory),
      entry.sourceHash ?? '',
      entry.schemaVersion ?? '8',
      val(entry.deprecatedBy),
      val(entry.createdAt) ?? new Date().toISOString(),
      val(entry.updatedAt) ?? new Date().toISOString(),
      val(entry.version),
      val(entry.status),
      val(entry.owner),
      val(entry.priorityTier),
      val(entry.classification),
      val(entry.lastReviewedAt),
      val(entry.nextReviewDue),
      val(entry.reviewIntervalDays),
      JSON.stringify(entry.changeLog ?? []),
      val(entry.supersedes),
      val(entry.archivedAt),
      val(entry.workspaceId),
      val(entry.userId),
      JSON.stringify(entry.teamIds ?? []),
      val(entry.semanticSummary),
      val(entry.createdByAgent),
      val(entry.sourceWorkspace),
      entry.extensions === undefined ? null : JSON.stringify(entry.extensions),
      JSON.stringify(entry.links ?? []),
      val(entry.riskScore),
      val(entry.usageCount) ?? 0,
      val(entry.firstSeenTs),
      val(entry.lastUsedAt),
      val(entry.retrievedCount),
      val(entry.appliedCount),
      val(entry.lastRetrievedAt),
      val(entry.lastAppliedAt),
      revisionOf(entry),
    );
    raiseSqliteHighWater(this.db, entry.id, revisionOf(entry)); // #682: eager high-water mark
  }

  // ── Internal ───────────────────────────────────────────────────────

  private ensureLoaded(): void {
    if (!this.loaded) {
      this.load();
    }
  }
}
