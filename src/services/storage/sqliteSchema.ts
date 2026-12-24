/**
 * SQLite schema DDL for instruction storage.
 *
 * Uses Node.js built-in node:sqlite (DatabaseSync). No third-party packages.
 * WAL mode enabled for concurrent read performance.
 */

/** Bumped to '3' when the split usage counters (retrieved/applied) were added, '4' for content_revision (#682). */
export const SCHEMA_VERSION = '5';

/**
 * N7 (review round 2): a catalog database stamped by a newer build is refused
 * before anything is written to it, by every opener (the store, read-only or
 * not, and the usage store). Opening it would restamp it with this build's
 * version and write rows a newer schema may not expect. Throws with a message
 * the user can act on; returns quietly for an unstamped, current or older DB.
 *
 * It runs before PRAGMAS, so it sets busy_timeout itself: busy_timeout must be
 * the first statement on a connection (see PRAGMAS below, #702). It is a
 * per-connection setting and writes nothing. Without it this read failed at
 * once with "database is locked" when another process held a lock on the same
 * catalog (revisionS12Race: five processes on one SQLite catalog).
 */
export function assertSchemaNotNewer(
  db: { exec(sql: string): void; prepare(sql: string): { get(...a: unknown[]): unknown } },
  dbPath: string,
): void {
  db.exec(`PRAGMA busy_timeout=${BUSY_TIMEOUT_MS}`);
  const hasMeta = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'metadata'").get();
  if (!hasMeta) return;
  const stamped = (db.prepare("SELECT value FROM metadata WHERE key = 'schema_version'").get() as { value?: string } | undefined)?.value;
  if (stamped === undefined || !(Number(stamped) > Number(SCHEMA_VERSION))) return;
  throw new Error(
    `${dbPath} was written by a newer index-server (catalog schema ${stamped}; this build reads schema ${SCHEMA_VERSION}). ` +
      'It was not opened for writing and nothing in it was changed. Run the newer index-server, or point INDEX_SERVER_SQLITE_PATH at another database.',
  );
}

export const INSTRUCTIONS_DDL = `
CREATE TABLE IF NOT EXISTS instructions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  rationale TEXT,
  priority INTEGER NOT NULL DEFAULT 50,
  audience TEXT NOT NULL DEFAULT 'all',
  requirement TEXT NOT NULL DEFAULT 'recommended',
  categories TEXT NOT NULL DEFAULT '[]',
  content_type TEXT NOT NULL DEFAULT 'instruction',
  primary_category TEXT,
  source_hash TEXT NOT NULL DEFAULT '',
  schema_version TEXT NOT NULL DEFAULT '4',
  deprecated_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version TEXT DEFAULT '1.0.0',
  status TEXT DEFAULT 'approved',
  owner TEXT,
  priority_tier TEXT,
  classification TEXT DEFAULT 'public',
  last_reviewed_at TEXT,
  next_review_due TEXT,
  review_interval_days INTEGER,
  change_log TEXT DEFAULT '[]',
  supersedes TEXT,
  archived_at TEXT,
  workspace_id TEXT,
  user_id TEXT,
  team_ids TEXT DEFAULT '[]',
  semantic_summary TEXT,
  created_by_agent TEXT,
  source_workspace TEXT,
  extensions TEXT,
  links TEXT,
  risk_score REAL,
  usage_count INTEGER DEFAULT 0,
  first_seen_ts TEXT,
  last_used_at TEXT,
  /* Split usage counters (issue #418). usage_count is the derived total and is
   * retained for backward compat; these four are the authoritative split. */
  retrieved_count INTEGER,
  applied_count INTEGER,
  last_retrieved_at TEXT,
  last_applied_at TEXT,
  /* Compare-and-swap token (#682): bumps when the content projection changes. */
  content_revision INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_instructions_content_type ON instructions(content_type);
CREATE INDEX IF NOT EXISTS idx_instructions_status ON instructions(status);
CREATE INDEX IF NOT EXISTS idx_instructions_priority ON instructions(priority);
CREATE INDEX IF NOT EXISTS idx_instructions_priority_tier ON instructions(priority_tier);
CREATE INDEX IF NOT EXISTS idx_instructions_audience ON instructions(audience);

CREATE TABLE IF NOT EXISTS usage (
  instruction_id TEXT PRIMARY KEY,
  usage_count INTEGER DEFAULT 0,
  first_seen_ts TEXT,
  last_used_at TEXT,
  last_action TEXT,
  last_signal TEXT,
  last_comment TEXT,
  retrieved_count INTEGER,
  applied_count INTEGER,
  last_retrieved_at TEXT,
  last_applied_at TEXT,
  /* #679: search/query top-k appearances, apart from retrieved_count. NULL on
   * a row that predates it: that row's retrieved_count mixes both (legacy). */
  impression_count INTEGER
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL,
  sender TEXT NOT NULL,
  recipients TEXT NOT NULL DEFAULT '[]',
  body TEXT NOT NULL,
  priority TEXT DEFAULT 'normal',
  tags TEXT DEFAULT '[]',
  parent_id TEXT,
  persistent INTEGER DEFAULT 0,
  ttl_seconds INTEGER,
  requires_ack INTEGER DEFAULT 0,
  ack_by_seconds INTEGER,
  read_by TEXT DEFAULT '[]',
  payload TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_channel ON messages(channel);
CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages(sender);
CREATE INDEX IF NOT EXISTS idx_messages_parent_id ON messages(parent_id);
CREATE INDEX IF NOT EXISTS idx_messages_created_at ON messages(created_at);

CREATE TABLE IF NOT EXISTS metadata (
  key TEXT PRIMARY KEY,
  value TEXT
);

/* Content-free high-water mark per id (#682, design_668 §5.1). Raised with
 * MAX on every record deletion, never overwritten, never pruned, so a
 * re-created id never reuses a contentRevision (no ABA across purges). A
 * dedicated INTEGER table, not a metadata row: metadata.value is TEXT, and
 * MAX(10, '9.0') is '9.0'. */
CREATE TABLE IF NOT EXISTS instruction_revision_hwm (
  instruction_id TEXT PRIMARY KEY,
  max_revision INTEGER NOT NULL
) WITHOUT ROWID;

/* Revision history (Epic #668 S3, design_668 §7). No triggers on either
 * table, so history never reaches instructions_fts; list, categories, counts
 * and embeddings read neither. snapshot is the LAST column so metadata reads
 * stop before its overflow pages. Written only inside the instruction write's
 * BEGIN IMMEDIATE (sqliteRevisionStore.ts). */
CREATE TABLE IF NOT EXISTS instruction_revisions (
  instruction_id   TEXT    NOT NULL,
  revision         INTEGER NOT NULL,
  op_id            TEXT    NOT NULL UNIQUE,
  captured_at      TEXT    NOT NULL,
  mutation_type    TEXT    NOT NULL,
  actor            TEXT,
  summary          TEXT,
  semantic_version TEXT,
  source_hash      TEXT    NOT NULL,
  projection_hash  TEXT    NOT NULL,
  snapshot_hash    TEXT    NOT NULL,
  prev_hash        TEXT,
  gap_from         INTEGER,
  gap_to           INTEGER,
  snapshot_bytes   INTEGER NOT NULL,
  snapshot         TEXT    NOT NULL,
  UNIQUE (instruction_id, revision)
);
CREATE INDEX IF NOT EXISTS idx_instruction_revisions_captured_at ON instruction_revisions(captured_at);

CREATE TABLE IF NOT EXISTS instruction_revision_events (
  instruction_id TEXT    NOT NULL,
  seq            INTEGER NOT NULL,
  ts             TEXT    NOT NULL,
  kind           TEXT    NOT NULL,
  revision       INTEGER,
  op_id          TEXT,
  actor          TEXT,
  detail         TEXT,
  PRIMARY KEY (instruction_id, seq)
);

/* ── Archive lifecycle (schema v7 / spec 006-archive-lifecycle) ─────────────
 * Segregated table mirroring instructions columns plus archive metadata.
 * No FTS5 triggers are attached: archived entries are excluded from active
 * full-text search by construction.
 */
CREATE TABLE IF NOT EXISTS instructions_archive (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  rationale TEXT,
  priority INTEGER NOT NULL DEFAULT 50,
  audience TEXT NOT NULL DEFAULT 'all',
  requirement TEXT NOT NULL DEFAULT 'recommended',
  categories TEXT NOT NULL DEFAULT '[]',
  content_type TEXT NOT NULL DEFAULT 'instruction',
  primary_category TEXT,
  source_hash TEXT NOT NULL DEFAULT '',
  schema_version TEXT NOT NULL DEFAULT '7',
  deprecated_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version TEXT DEFAULT '1.0.0',
  status TEXT DEFAULT 'approved',
  owner TEXT,
  priority_tier TEXT,
  classification TEXT DEFAULT 'public',
  last_reviewed_at TEXT,
  next_review_due TEXT,
  review_interval_days INTEGER,
  change_log TEXT DEFAULT '[]',
  supersedes TEXT,
  archived_at TEXT,
  workspace_id TEXT,
  user_id TEXT,
  team_ids TEXT DEFAULT '[]',
  semantic_summary TEXT,
  created_by_agent TEXT,
  source_workspace TEXT,
  extensions TEXT,
  links TEXT,
  risk_score REAL,
  usage_count INTEGER DEFAULT 0,
  first_seen_ts TEXT,
  last_used_at TEXT,
  retrieved_count INTEGER,
  applied_count INTEGER,
  last_retrieved_at TEXT,
  last_applied_at TEXT,
  archived_by TEXT,
  archive_reason TEXT,
  archive_source TEXT,
  restore_eligible INTEGER DEFAULT 1,
  content_revision INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_instructions_archive_archived_at ON instructions_archive(archived_at);
CREATE INDEX IF NOT EXISTS idx_instructions_archive_reason ON instructions_archive(archive_reason);
CREATE INDEX IF NOT EXISTS idx_instructions_archive_source ON instructions_archive(archive_source);
`;

/** FTS5 virtual table for full-text search. Created separately since it needs content sync. */
export const FTS5_DDL = `
CREATE VIRTUAL TABLE IF NOT EXISTS instructions_fts USING fts5(
  id, title, semantic_summary, body, categories,
  content='instructions',
  content_rowid='rowid'
);

-- Triggers to keep FTS5 in sync with instructions table
CREATE TRIGGER IF NOT EXISTS instructions_ai AFTER INSERT ON instructions BEGIN
  INSERT INTO instructions_fts(rowid, id, title, semantic_summary, body, categories) VALUES (new.rowid, new.id, new.title, new.semantic_summary, new.body, new.categories);
END;
CREATE TRIGGER IF NOT EXISTS instructions_ad AFTER DELETE ON instructions BEGIN
  INSERT INTO instructions_fts(instructions_fts, rowid, id, title, semantic_summary, body, categories) VALUES('delete', old.rowid, old.id, old.title, old.semantic_summary, old.body, old.categories);
END;
CREATE TRIGGER IF NOT EXISTS instructions_au AFTER UPDATE ON instructions BEGIN
  INSERT INTO instructions_fts(instructions_fts, rowid, id, title, semantic_summary, body, categories) VALUES('delete', old.rowid, old.id, old.title, old.semantic_summary, old.body, old.categories);
  INSERT INTO instructions_fts(rowid, id, title, semantic_summary, body, categories) VALUES (new.rowid, new.id, new.title, new.semantic_summary, new.body, new.categories);
END;
`;

/**
 * How long a connection waits on another process's lock before failing with
 * "database is locked". One value for read-write (PRAGMAS) and read-only
 * (openSqliteReadOnly, #705) connections: busy_timeout is per connection, and
 * a read-only open that skipped it failed within milliseconds of a writer.
 */
export const BUSY_TIMEOUT_MS = 5000;

/**
 * Enable WAL mode and recommended pragmas. busy_timeout MUST come first: the
 * WAL switch on a new DB needs an exclusive lock, and with no busy handler a
 * second process opening the same fresh DB made it fail at once with
 * "database is locked" (CI run 38104188031; the catalog then fell back to the
 * JSON files and the #683 import never ran).
 */
export const PRAGMAS = `
PRAGMA busy_timeout=${BUSY_TIMEOUT_MS};
PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
PRAGMA foreign_keys=ON;
`;

/**
 * #677 (schema 5): bring instructions_fts to the FTS5_DDL column set, idempotently, inside the caller's
 * initSchema transaction. A schema-4 table (no semantic_summary) is dropped with its triggers so FTS5_DDL
 * recreates it. Call before FTS5_DDL; then call rebuildFts when this returns true.
 * @returns Whether the FTS index must be rebuilt: the table was replaced, or the DB was stamped by another
 *   schema version (an S1 build writes with INSERT OR REPLACE, which leaves stale FTS postings).
 */
export function prepareFtsMigration(db: { prepare(sql: string): { get(...a: unknown[]): unknown } ; exec(sql: string): void }, stampedVersion: string | undefined): boolean {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'instructions_fts'").get();
  const hasSummary = exists ? db.prepare("SELECT 1 FROM pragma_table_info('instructions_fts') WHERE name = 'semantic_summary'").get() : undefined;
  if (exists && !hasSummary) {
    db.exec('DROP TRIGGER IF EXISTS instructions_ai; DROP TRIGGER IF EXISTS instructions_ad; DROP TRIGGER IF EXISTS instructions_au; DROP TABLE instructions_fts;');
    return true;
  }
  return stampedVersion !== undefined && stampedVersion !== SCHEMA_VERSION;
}

/** Re-derive every FTS posting from the instructions table (content table rebuild). */
export const FTS5_REBUILD = "INSERT INTO instructions_fts(instructions_fts) VALUES('rebuild');";
