import path from 'path';
import { DIR } from '../../config/dirConstants';
import { STATE_ROOT } from '../../config/configUtils.js';

/** Canonical MCP profile names — single source of truth. */
export const MCP_PROFILES = ['default', 'enhanced', 'experimental'] as const;
export type McpProfile = (typeof MCP_PROFILES)[number];

export interface McpDataPaths {
  instructions: string;
  feedback: string;
  backups: string;
  state: string;
  auditLog: string;
  logFile: string;
  metrics: string;
  messaging: string;
  embeddings: string;
  modelCache: string;
  sqliteDb: string;
  certs: string;
  flags: string;
}

export interface McpEnvCatalogSection {
  section: string;
}

export interface McpEnvCatalogVariable {
  key: string;
  desc: string;
  active: boolean;
  value: string;
  defaultByProfile: Record<McpProfile, string>;
  mcpEnvVisibility: 'always' | 'when-set' | 'never';
  validate: string;
  [key: string]: unknown;
}

export type McpEnvCatalogEntry = McpEnvCatalogSection | McpEnvCatalogVariable;
interface RawMcpEnvCatalogVariable {
  key: string;
  desc: string;
  active: boolean;
  value: string;
}
type RawMcpEnvCatalogEntry = McpEnvCatalogSection | RawMcpEnvCatalogVariable;

export interface McpProfileConfig {
  profile: McpProfile;
  root: string;
  port: number;
  host: string;
  tls: boolean;
  mutation: boolean;
  logLevel: string;
  /** Explicit storage backend, always written to the generated env. Unset: profile-derived (the 'experimental' profile → sqlite, else json). The setup wizard always sets it, so choosing sqlite no longer selects the 'experimental' profile (#872). */
  storageBackend?: 'json' | 'sqlite';
  /** Explicit semantic search toggle; falls back to profile-derived (enhanced/experimental on, default off). */
  semanticEnabled?: boolean;
  /** Custom backups directory; when set, INDEX_SERVER_BACKUPS_DIR is emitted as active. */
  backupsDir?: string;
}

export const DOCUMENTED_INDEX_SERVER_FLAGS = [
  'INDEX_SERVER_ACTIVITY_DB',
  'INDEX_SERVER_ACTIVITY_LOG',
  'INDEX_SERVER_ACTIVITY_RETENTION_DAYS',
  'INDEX_SERVER_ADD_TIMING',
  'INDEX_SERVER_ADMIN_API_KEY',
  'INDEX_SERVER_ADMIN_MAX_SESSION_HISTORY',
  'INDEX_SERVER_AGENT_ID',
  'INDEX_SERVER_ALWAYS_RELOAD',
  'INDEX_SERVER_ATOMIC_WRITE_BACKOFF_MS',
  'INDEX_SERVER_ATOMIC_WRITE_RETRIES',
  'INDEX_SERVER_AUDIT_LOG',
  'INDEX_SERVER_AUTH_KEY',
  'INDEX_SERVER_AUTO_BACKUP',
  'INDEX_SERVER_AUTO_BACKUP_INTERVAL_MS',
  'INDEX_SERVER_AUTO_BACKUP_MAX_COUNT',
  'INDEX_SERVER_AUTO_BACKUP_EMBEDDINGS_MAX_COUNT',
  'INDEX_SERVER_AUTO_BACKUP_ALLOW_IMPLICIT_DIR',
  'INDEX_SERVER_AUTO_EMBED_ON_IMPORT',
  'INDEX_SERVER_AUTO_SEED',
  'INDEX_SERVER_AUTO_SPLIT_OVERSIZED',
  'INDEX_SERVER_AUTO_USAGE_TRACK',
  'INDEX_SERVER_USAGE_ENABLED',
  'INDEX_SERVER_BACKUP_BEFORE_BULK_DELETE',
  'INDEX_SERVER_BACKUPS_DIR',
  'INDEX_SERVER_BODY_MAX_LENGTH',
  'INDEX_SERVER_BODY_WARN_LENGTH',
  'INDEX_SERVER_BOOTSTRAP_AUTOCONFIRM',
  'INDEX_SERVER_BOOTSTRAP_TOKEN_TTL_SEC',
  'INDEX_SERVER_BUFFER_RING_APPEND',
  'INDEX_SERVER_BUFFER_RING_PRELOAD',
  'INDEX_SERVER_CACHE_MODE',
  'INDEX_SERVER_CANONICAL_DISABLE',
  'INDEX_SERVER_DASHBOARD',
  'INDEX_SERVER_DASHBOARD_ALLOWED_HOSTS',
  'INDEX_SERVER_DASHBOARD_GRAPH',
  'INDEX_SERVER_DASHBOARD_HOST',
  'INDEX_SERVER_DASHBOARD_PORT',
  'INDEX_SERVER_DASHBOARD_TLS',
  'INDEX_SERVER_DASHBOARD_TLS_CA',
  'INDEX_SERVER_DASHBOARD_TLS_CERT',
  'INDEX_SERVER_DASHBOARD_TLS_KEY',
  'INDEX_SERVER_DASHBOARD_TRIES',
  'INDEX_SERVER_DEBUG',
  'INDEX_SERVER_DEFAULT_PAGE_SIZE',
  'INDEX_SERVER_DIR',
  'INDEX_SERVER_DISABLE_EARLY_STDIN_BUFFER',
  'INDEX_SERVER_DISABLE_PPID_WATCHDOG',
  'INDEX_SERVER_DISABLE_OVERRIDES',
  'INDEX_SERVER_DISABLE_STDERR_BRIDGE',
  'INDEX_SERVER_DISABLE_USAGE_CLAMP',
  'INDEX_SERVER_EMBEDDING_PATH',
  'INDEX_SERVER_ENABLE_INDEX_SERVER_POLLER',
  'INDEX_SERVER_ENABLE_STDERR_BRIDGE',
  'INDEX_SERVER_EVENT_BUFFER_SIZE',
  'INDEX_SERVER_EVENT_SILENT',
  'INDEX_SERVER_FATAL_EXIT_DELAY_MS',
  'INDEX_SERVER_FEATURES',
  'INDEX_SERVER_FEEDBACK_DIR',
  'INDEX_SERVER_FEEDBACK_MAX_ENTRIES',
  'INDEX_SERVER_FILE_TRACE',
  'INDEX_SERVER_FLAG_TOOLS_ADMIN',
  'INDEX_SERVER_FLAG_TOOLS_EXTENDED',
  'INDEX_SERVER_FLAGS',
  'INDEX_SERVER_FLAGS_FILE',
  'INDEX_SERVER_FORCE_REBUILD',
  'INDEX_SERVER_GOV_HASH_CANON_VARIANTS',
  'INDEX_SERVER_GOV_HASH_HARDENING',
  'INDEX_SERVER_GOV_HASH_IMPORT_SET_SIZE',
  'INDEX_SERVER_GRAPH_INCLUDE_PRIMARY_EDGES',
  'INDEX_SERVER_GRAPH_LARGE_CATEGORY_CAP',
  'INDEX_SERVER_HEALTH_ERROR_THRESHOLD',
  'INDEX_SERVER_HEALTH_MEMORY_THRESHOLD',
  'INDEX_SERVER_HEALTH_MIN_UPTIME',
  'INDEX_SERVER_HEARTBEAT_MS',
  'INDEX_SERVER_HOOK_BLOCKING',
  'INDEX_SERVER_HOOK_MAX_CONCURRENT',
  'INDEX_SERVER_HOOK_ON_CHANGE',
  'INDEX_SERVER_HOOK_ON_CREATE',
  'INDEX_SERVER_HOOK_ON_REMOVE',
  'INDEX_SERVER_HOOK_ON_UPDATE',
  'INDEX_SERVER_HOOK_TIMEOUT_MS',
  'INDEX_SERVER_HTTP_METRICS',
  'INDEX_SERVER_IDLE_KEEPALIVE_MS',
  'INDEX_SERVER_IDLE_READY_SENTINEL',
  'INDEX_SERVER_INIT_FEATURES',
  'INDEX_SERVER_ISSUE_317_COUNTER',
  'INDEX_SERVER_LEADER_PORT',
  'INDEX_SERVER_LEADER_URL',
  'INDEX_SERVER_LOAD_WARN_MS',
  'INDEX_SERVER_LOG_DIAG',
  'INDEX_SERVER_LOG_FILE',
  'INDEX_SERVER_LOG_JSON',
  'INDEX_SERVER_LOG_LEVEL',
  'INDEX_SERVER_LOG_MAX_BYTES',
  'INDEX_SERVER_LOG_MAX_FILES',
  'INDEX_SERVER_LOG_MUTATION',
  'INDEX_SERVER_LOG_PROTOCOL',
  'INDEX_SERVER_LOG_SEARCH',
  'INDEX_SERVER_LOG_SYNC',
  'INDEX_SERVER_LOG_TOOLS',
  'INDEX_SERVER_MANIFEST_FASTLOAD',
  'INDEX_SERVER_MANIFEST_PATH',
  'INDEX_SERVER_MANIFEST_WRITE',
  'INDEX_SERVER_MAX_BULK_DELETE',
  'INDEX_SERVER_MAX_CONNECTIONS',
  'INDEX_SERVER_MAX_FILES',
  'INDEX_SERVER_MCP_BACKUP_RETAIN',
  'INDEX_SERVER_MCP_CONFIG_ROOT',
  'INDEX_SERVER_MEMOIZE',
  'INDEX_SERVER_MEMOIZE_HASH',
  'INDEX_SERVER_MEMORY_MONITOR',
  'INDEX_SERVER_MESSAGING_DIR',
  'INDEX_SERVER_MESSAGING_ENABLED',
  'INDEX_SERVER_MESSAGING_MAX',
  'INDEX_SERVER_MESSAGING_SWEEP_MS',
  'INDEX_SERVER_METRICS_DIR',
  'INDEX_SERVER_METRICS_FILE_STORAGE',
  'INDEX_SERVER_METRICS_MAX_FILES',
  'INDEX_SERVER_MINIMAL_DEBUG',
  'INDEX_SERVER_MODE',
  'INDEX_SERVER_MUTATION',
  'INDEX_SERVER_NORMALIZATION_LOG',
  'INDEX_SERVER_OVERRIDES_FILE',
  'INDEX_SERVER_POLL_MS',
  'INDEX_SERVER_POLL_PROACTIVE',
  'INDEX_SERVER_PREFLIGHT_MODULES',
  'INDEX_SERVER_PREFLIGHT_STRICT',
  'INDEX_SERVER_PROFILE',
  'INDEX_SERVER_PWS_EXIT_MS',
  'INDEX_SERVER_RATE_LIMIT',
  'INDEX_SERVER_READ_BACKOFF_MS',
  'INDEX_SERVER_READ_RETRIES',
  'INDEX_SERVER_REFERENCE_MODE',
  'INDEX_SERVER_REQUEST_TIMEOUT',
  'INDEX_SERVER_REQUIRE_AUTH_ALL',
  'INDEX_SERVER_REQUIRE_CATEGORY',
  'INDEX_SERVER_RESOURCE_CAPACITY',
  'INDEX_SERVER_RESOURCE_SAMPLE_INTERVAL_MS',
  'INDEX_SERVER_REVISION_CLEANUP_INTERVAL_MS',
  'INDEX_SERVER_REVISION_HARD_CAP_PER_ENTRY',
  'INDEX_SERVER_REVISION_HISTORY_ENABLED',
  'INDEX_SERVER_REVISION_MAX_PER_ENTRY',
  'INDEX_SERVER_REVISION_RETENTION_DAYS',
  'INDEX_SERVER_SEED_VERBOSE',
  'INDEX_SERVER_SEMANTIC_BODY_CHUNKS',
  'INDEX_SERVER_SEMANTIC_CACHE_DIR',
  'INDEX_SERVER_SEMANTIC_CHUNK_OVERLAP',
  'INDEX_SERVER_SEMANTIC_CHUNK_TOKENS',
  'INDEX_SERVER_SEMANTIC_DEVICE',
  'INDEX_SERVER_SEMANTIC_ENABLED',
  'INDEX_SERVER_SEMANTIC_LOCAL_ONLY',
  'INDEX_SERVER_SEMANTIC_MAX_CHUNKS',
  'INDEX_SERVER_SEMANTIC_MODEL',
  'INDEX_SERVER_SEARCH_OMIT_ZERO_QUERY',
  'INDEX_SERVER_SESSION_BACKUP_INTEGRATION',
  'INDEX_SERVER_SESSION_DEDUPLICATION_ENABLED',
  'INDEX_SERVER_SESSION_MAX_CONNECTION_HISTORY_DAYS',
  'INDEX_SERVER_SESSION_MAX_HISTORY_DAYS',
  'INDEX_SERVER_SESSION_MAX_HISTORY_ENTRIES',
  'INDEX_SERVER_SESSION_PERSISTENCE_DIR',
  'INDEX_SERVER_SESSION_PERSISTENCE_ENABLED',
  'INDEX_SERVER_SESSION_PERSISTENCE_INTERVAL_MS',
  'INDEX_SERVER_SHARED_SERVER_SENTINEL',
  'INDEX_SERVER_SQLITE_MIGRATE_ON_START',
  'INDEX_SERVER_SQLITE_PATH',
  'INDEX_SERVER_SQLITE_VEC_ENABLED',
  'INDEX_SERVER_SQLITE_VEC_PATH',
  'INDEX_SERVER_SQLITE_WAL',
  'INDEX_SERVER_STALE_THRESHOLD_MS',
  'INDEX_SERVER_STATE_DIR',
  'INDEX_SERVER_STATE_ROOT',
  'INDEX_SERVER_STORAGE_BACKEND',
  'INDEX_SERVER_UPGRADE_WITHOUT_SNAPSHOT',
  'INDEX_SERVER_STRESS_DIAG',
  'INDEX_SERVER_STRESS_MODE',
  'INDEX_SERVER_STRICT_',
  'INDEX_SERVER_STRICT_CREATE',
  'INDEX_SERVER_STRICT_REMOVE',
  'INDEX_SERVER_TEST_MODE',
  'INDEX_SERVER_TEST_REAL_STATE_ROOT',
  'INDEX_SERVER_TEST_RUN',
  'INDEX_SERVER_TEST_STRICT_VISIBILITY',
  'INDEX_SERVER_TIMING_JSON',
  'INDEX_SERVER_TOOLCALL_APPEND_LOG',
  'INDEX_SERVER_TOOLCALL_CHUNK_SIZE',
  'INDEX_SERVER_TOOLCALL_COMPACT_MS',
  'INDEX_SERVER_TOOLCALL_FLUSH_MS',
  'INDEX_SERVER_TRACE',
  'INDEX_SERVER_TRACE_',
  'INDEX_SERVER_TRACE_ALL',
  'INDEX_SERVER_TRACE_BUFFER_',
  'INDEX_SERVER_TRACE_BUFFER_DUMP_ON_EXIT',
  'INDEX_SERVER_TRACE_BUFFER_FILE',
  'INDEX_SERVER_TRACE_BUFFER_SIZE',
  'INDEX_SERVER_TRACE_CALLSITE',
  'INDEX_SERVER_TRACE_CATEGORIES',
  'INDEX_SERVER_TRACE_DIR',
  'INDEX_SERVER_TRACE_DISPATCH_DIAG',
  'INDEX_SERVER_TRACE_FILE',
  'INDEX_SERVER_TRACE_FSYNC',
  'INDEX_SERVER_TRACE_LEVEL',
  'INDEX_SERVER_TRACE_MAX_FILE_SIZE',
  'INDEX_SERVER_TRACE_PERSIST',
  'INDEX_SERVER_TRACE_QUERY_DIAG',
  'INDEX_SERVER_TRACE_SESSION',
  'INDEX_SERVER_USAGE_FLUSH_MS',
  'INDEX_SERVER_USAGE_SNAPSHOT_PATH',
  'INDEX_SERVER_VALIDATION_MODE',
  'INDEX_SERVER_VERBOSE_LOGGING',
  'INDEX_SERVER_VISIBILITY_DIAG',
  'INDEX_SERVER_WARN_BUDGET',
  'INDEX_SERVER_WORKSPACE',
] as const;

/**
 * Still accepted in an existing config (validation passes and a setup re-run
 * keeps the value), but never offered or written for a new install.
 * INDEX_SERVER_SQLITE_WAL never had an effect: SQLite always runs in WAL mode.
 */
export const DEPRECATED_INDEX_SERVER_FLAGS: readonly string[] = ['INDEX_SERVER_SQLITE_WAL'];

export function toForwardSlashes(value: string): string {
  return value.split(path.sep).join('/');
}

export function resolveDataPaths(root: string): McpDataPaths {
  const resolveUnder = (...segments: string[]) => toForwardSlashes(path.resolve(root, ...segments));
  return {
    instructions: resolveUnder('instructions'),
    feedback: resolveUnder('feedback'),
    backups: resolveUnder('backups'),
    state: resolveUnder('data', 'state'),
    auditLog: resolveUnder('logs', 'instruction-transactions.log.jsonl'),
    logFile: resolveUnder('logs', 'mcp-server.log'),
    metrics: resolveUnder('metrics'),
    // Sibling of the instruction catalog, mirroring resolveMessagingDir(). Must
    // stay outside `instructions/` — message files inside the catalog are read
    // back as malformed instructions.
    messaging: resolveUnder(DIR.MESSAGING),
    embeddings: resolveUnder('data', 'embeddings.json'),
    modelCache: resolveUnder('data', 'models'),
    sqliteDb: resolveUnder('data', 'index.db'),
    certs: resolveUnder('certs'),
    flags: resolveUnder('flags.json'),
  };
}

export function buildEnvCatalog(config: McpProfileConfig, paths: McpDataPaths): McpEnvCatalogEntry[] {
  const isEnhanced = config.profile === 'enhanced' || config.profile === 'experimental';
  const isSqliteProfile = config.profile === 'experimental';
  const storageBackend = config.storageBackend ?? (isSqliteProfile ? 'sqlite' : 'json');
  const isSqlite = storageBackend === 'sqlite';
  const semanticEnabled = config.semanticEnabled ?? isEnhanced;
  const backupsDir = config.backupsDir ?? paths.backups;
  const backupsCustom = config.backupsDir !== undefined && config.backupsDir !== paths.backups;
  const entries: RawMcpEnvCatalogEntry[] = [
    { section: 'Core Paths - where your data lives' },
    { key: 'INDEX_SERVER_PROFILE', desc: 'Configuration profile: default | enhanced | experimental', active: true, value: config.profile },
    { key: 'INDEX_SERVER_ALWAYS_RELOAD', desc: 'Reload index on each read for generated config verification', active: true, value: '1' },
    // ACTIVE on purpose. The messaging store is validated AGAINST this
    // directory, so if it is not pinned the guard's PARENT operand varies per
    // client: one process sees a store as outside the catalog and writes to it
    // while another sees the same store as inside and refuses to boot. Pinning
    // it makes containment a property of the layout rather than of who
    // launched. Still true after the store moved to STATE_ROOT (#577) — the
    // guard's parent operand is unchanged.
    { key: 'INDEX_SERVER_DIR', desc: 'Instruction catalog directory', active: true, value: paths.instructions },
    // Inactive by contrast: STATE_ROOT is derived per-user from the OS
    // user-data dir, so every client on one account already converges on the
    // same value without being told. Emitting it would pin a path that is
    // correct by construction, and pinning it in a generated config would
    // freeze a machine-specific absolute path into a file that gets copied.
    { key: 'INDEX_SERVER_STATE_ROOT', desc: 'Root for all mutable state (logs, metrics, data)', active: false, value: STATE_ROOT },
    { key: 'INDEX_SERVER_FEEDBACK_DIR', desc: 'Feedback entries storage directory', active: false, value: paths.feedback },
    { key: 'INDEX_SERVER_BACKUPS_DIR', desc: 'Backup snapshots directory', active: backupsCustom, value: backupsDir },
    { key: 'INDEX_SERVER_STATE_DIR', desc: 'Runtime state files directory', active: false, value: paths.state },
    // ACTIVE on purpose: only `active` entries are emitted into the generated
    // client env (see activeEnvFromCatalog). Left inactive, each client fell
    // back to a cwd-relative default and silently got its own private store, so
    // a broadcast from VS Code was invisible to Claude Code. Pinning the same
    // absolute path in every generated config is what makes them one store.
    { key: 'INDEX_SERVER_MESSAGING_DIR', desc: 'Message queue storage directory (shared across all clients)', active: true, value: paths.messaging },
    { section: 'Dashboard - HTTP/HTTPS admin interface' },
    { key: 'INDEX_SERVER_DASHBOARD', desc: 'Enable the web dashboard', active: true, value: '1' },
    { key: 'INDEX_SERVER_DASHBOARD_PORT', desc: 'Dashboard listen port', active: true, value: String(config.port) },
    { key: 'INDEX_SERVER_DASHBOARD_HOST', desc: 'Dashboard bind address', active: true, value: config.host },
    { key: 'INDEX_SERVER_DASHBOARD_GRAPH', desc: 'Enable graph visualization', active: false, value: '0' },
    { section: 'Security - mutation control and TLS' },
    { key: 'INDEX_SERVER_MUTATION', desc: 'Enable write operations', active: true, value: config.mutation ? '1' : '0' },
    { key: 'INDEX_SERVER_ADMIN_API_KEY', desc: 'Dashboard admin API key', active: false, value: '' },
    { key: 'INDEX_SERVER_DASHBOARD_TLS', desc: 'Enable HTTPS dashboard', active: config.tls, value: config.tls ? '1' : '0' },
    { key: 'INDEX_SERVER_DASHBOARD_TLS_CERT', desc: 'Path to TLS certificate file', active: config.tls, value: `${paths.certs}/server.crt` },
    { key: 'INDEX_SERVER_DASHBOARD_TLS_KEY', desc: 'Path to TLS private key file', active: config.tls, value: `${paths.certs}/server.key` },
    { key: 'INDEX_SERVER_DASHBOARD_TLS_CA', desc: 'Path to CA certificate', active: false, value: '' },
    { section: 'Semantic Search - embeddings' },
    // An explicit "off" is written too: the 'enhanced' and 'experimental'
    // runtime profiles default it on, so leaving it out did not disable it.
    { key: 'INDEX_SERVER_SEMANTIC_ENABLED', desc: 'Enable semantic search', active: semanticEnabled || config.semanticEnabled !== undefined, value: semanticEnabled ? '1' : '0' },
    { key: 'INDEX_SERVER_SEMANTIC_MODEL', desc: 'HuggingFace model name', active: false, value: 'Xenova/all-MiniLM-L6-v2' },
    { key: 'INDEX_SERVER_SEMANTIC_DEVICE', desc: 'Compute device', active: false, value: 'cpu' },
    { key: 'INDEX_SERVER_SEMANTIC_CACHE_DIR', desc: 'Downloaded model cache directory', active: false, value: paths.modelCache },
    { key: 'INDEX_SERVER_EMBEDDING_PATH', desc: 'Cached embeddings file', active: false, value: paths.embeddings },
    // Active when semantic search is on: with LOCAL_ONLY left at the runtime
    // default (1) no model is downloaded and search silently falls back to
    // keywords, whatever the profile (#872).
    { key: 'INDEX_SERVER_SEMANTIC_LOCAL_ONLY', desc: 'Block remote model downloads', active: semanticEnabled, value: semanticEnabled ? '0' : '1' },
    { section: 'Semantic body chunks - not yet active (#676)' },
    { key: 'INDEX_SERVER_SEMANTIC_BODY_CHUNKS', desc: 'Embed entry bodies as token chunks and score max(summary, best chunk) (no effect until body chunks ship)', active: false, value: '0' },
    { key: 'INDEX_SERVER_SEMANTIC_CHUNK_TOKENS', desc: 'Content tokens per body chunk (>= 16); changing it rebuilds every chunk', active: false, value: '254' },
    { key: 'INDEX_SERVER_SEMANTIC_CHUNK_OVERLAP', desc: 'Tokens shared by consecutive chunks (< CHUNK_TOKENS); changing it rebuilds every chunk', active: false, value: '32' },
    { key: 'INDEX_SERVER_SEMANTIC_MAX_CHUNKS', desc: 'Most chunks per entry (1-100); changing it rebuilds every chunk', active: false, value: '32' },
    { section: 'Storage Backend - JSON or SQLite' },
    // An explicit choice is always written, json included: a config generated
    // for json must stay json if the runtime default changes (#872).
    { key: 'INDEX_SERVER_STORAGE_BACKEND', desc: 'Storage engine', active: isSqlite || config.storageBackend !== undefined, value: storageBackend },
    // ACTIVE on purpose (review S1): without it the database, and with it the
    // revision history, lands under the per-user state root, outside the data
    // folder the user chose, backs up and moves. The wizard, the uninstaller
    // and existing-install detection all use this same <root>/data/index.db.
    { key: 'INDEX_SERVER_SQLITE_PATH', desc: 'SQLite database file path', active: true, value: paths.sqliteDb },
    { key: 'INDEX_SERVER_UPGRADE_WITHOUT_SNAPSHOT', desc: 'Upgrade an older catalog even when no pre-upgrade snapshot can be written (no way back to the older version). Off: such a catalog is not upgraded, and catalog calls get a retryable refusal naming the backups folder and the reason.', active: false, value: '0' },
    { key: 'INDEX_SERVER_SQLITE_MIGRATE_ON_START', desc: 'Import INDEX_SERVER_DIR JSON files into an empty SQLite catalog once, on the first start; recorded as migrated_at in the DB, so it never re-imports. Use index_import after that.', active: false, value: '1' },
    { section: 'Revision history (Epic #668)' },
    { key: 'INDEX_SERVER_REVISION_HISTORY_ENABLED', desc: 'Capture prior content on content-changing writes (on by default; 0 stops capture and deletes nothing; editing does not erase history: retention prunes it, purge erases it from the live index, not from backups)', active: false, value: '1' },
    { key: 'INDEX_SERVER_REVISION_MAX_PER_ENTRY', desc: 'Revisions per entry kept with no time limit', active: false, value: '50' },
    { key: 'INDEX_SERVER_REVISION_RETENTION_DAYS', desc: 'Age after which revisions beyond the newest MAX_PER_ENTRY are pruned', active: false, value: '365' },
    { key: 'INDEX_SERVER_REVISION_HARD_CAP_PER_ENTRY', desc: 'Per-entry revision ceiling (>= MAX_PER_ENTRY)', active: false, value: '1000' },
    { key: 'INDEX_SERVER_REVISION_CLEANUP_INTERVAL_MS', desc: 'Retention pass interval in ms (60000 to 2^31-1, the Node timer limit)', active: false, value: '86400000' },
    { section: 'Logging and diagnostics' },
    { key: 'INDEX_SERVER_LOG_LEVEL', desc: 'Log level', active: true, value: config.logLevel },
    { key: 'INDEX_SERVER_LOG_FILE', desc: 'Enable file logging', active: isEnhanced, value: isEnhanced ? '1' : '0' },
    { key: 'INDEX_SERVER_VERBOSE_LOGGING', desc: 'Verbose stderr output', active: false, value: '0' },
    { key: 'INDEX_SERVER_LOG_JSON', desc: 'JSON-formatted logs', active: false, value: '0' },
    { key: 'INDEX_SERVER_LOG_DIAG', desc: 'Diagnostic startup logging', active: false, value: '0' },
    { key: 'INDEX_SERVER_AUDIT_LOG', desc: 'Audit log path', active: false, value: paths.auditLog },
    { section: 'Backup and recovery' },
    { key: 'INDEX_SERVER_AUTO_BACKUP', desc: 'Enable instruction backups', active: false, value: config.mutation ? '1' : '0' },
    { key: 'INDEX_SERVER_AUTO_BACKUP_INTERVAL_MS', desc: 'Backup interval in ms', active: false, value: '3600000' },
    { key: 'INDEX_SERVER_AUTO_BACKUP_MAX_COUNT', desc: 'Max instruction backups retained', active: false, value: '10' },
    { key: 'INDEX_SERVER_AUTO_BACKUP_EMBEDDINGS_MAX_COUNT', desc: 'Auto-backups that keep their embeddings.db snapshot', active: false, value: '2' },
    { key: 'INDEX_SERVER_AUTO_BACKUP_ALLOW_IMPLICIT_DIR', desc: 'Allow auto-backup when INDEX_SERVER_DIR is unset', active: false, value: '0' },
    { key: 'INDEX_SERVER_BACKUP_BEFORE_BULK_DELETE', desc: 'Backup before bulk delete', active: false, value: '1' },
    { section: 'Features and flags' },
    { key: 'INDEX_SERVER_FEATURES', desc: 'Comma-separated feature flags', active: isEnhanced, value: isEnhanced ? 'usage' : '' },
    { key: 'INDEX_SERVER_FLAG_TOOLS_EXTENDED', desc: 'Expose extended index mutation tools', active: true, value: '1' },
    { key: 'INDEX_SERVER_SEARCH_OMIT_ZERO_QUERY', desc: 'Omit echoed query metadata on zero-result search responses', active: true, value: '1' },
    { key: 'INDEX_SERVER_METRICS_FILE_STORAGE', desc: 'Persist metrics to disk', active: isEnhanced, value: isEnhanced ? '1' : '0' },
    { key: 'INDEX_SERVER_METRICS_DIR', desc: 'Metrics storage directory', active: false, value: paths.metrics },
    { key: 'INDEX_SERVER_FLAGS_FILE', desc: 'Feature flags JSON file path', active: false, value: paths.flags },
    { section: 'Server and transport' },
    { key: 'INDEX_SERVER_MODE', desc: 'Instance mode', active: false, value: 'standalone' },
    { key: 'INDEX_SERVER_DISABLE_EARLY_STDIN_BUFFER', desc: 'Disable stdin handshake hardening', active: false, value: '0' },
    { key: 'INDEX_SERVER_DISABLE_PPID_WATCHDOG', desc: 'Disable parent-process watchdog (dev sandbox launchers)', active: false, value: '0' },
    { key: 'INDEX_SERVER_IDLE_KEEPALIVE_MS', desc: 'Keepalive interval in ms', active: false, value: '30000' },
    { key: 'INDEX_SERVER_POLL_MS', desc: 'Index filesystem poll interval', active: false, value: '10000' },
    { section: 'Advanced tuning' },
    { key: 'INDEX_SERVER_BODY_WARN_LENGTH', desc: 'Instruction body warning length', active: false, value: '50000' },
    { key: 'INDEX_SERVER_AUTO_SPLIT_OVERSIZED', desc: 'Auto-split oversized entries', active: false, value: '0' },
    { key: 'INDEX_SERVER_READ_RETRIES', desc: 'File read retry attempts', active: false, value: '3' },
    { key: 'INDEX_SERVER_MAX_BULK_DELETE', desc: 'Max bulk delete entries', active: false, value: '5' },
    { key: 'INDEX_SERVER_FEEDBACK_MAX_ENTRIES', desc: 'Max feedback entries', active: false, value: '1000' },
    { key: 'INDEX_SERVER_MESSAGING_MAX', desc: 'Max messages in queue', active: false, value: '10000' },
    { key: 'INDEX_SERVER_MAX_CONNECTIONS', desc: 'Max dashboard connections', active: false, value: '100' },
    { key: 'INDEX_SERVER_CACHE_MODE', desc: 'Index cache mode', active: false, value: 'normal' },
    { key: 'INDEX_SERVER_WORKSPACE', desc: 'Workspace identifier', active: false, value: '' },
    { key: 'INDEX_SERVER_AGENT_ID', desc: 'Agent identifier', active: false, value: '' },
  ];
  const seen = new Set(entries.flatMap(entry => 'key' in entry ? [entry.key] : []));
  for (const flag of DOCUMENTED_INDEX_SERVER_FLAGS) {
    if (DEPRECATED_INDEX_SERVER_FLAGS.includes(flag)) continue;
    if (!seen.has(flag)) entries.push({ key: flag, desc: 'Documented runtime configuration flag', active: false, value: '' });
  }
  return entries.map((entry): McpEnvCatalogEntry => {
    if ('section' in entry) return entry;
    const value = String(entry.value);
    const variable: McpEnvCatalogVariable = {
      ...entry,
      value,
      defaultByProfile: {
        default: value,
        enhanced: value,
        experimental: value,
      },
      mcpEnvVisibility: entry.active ? 'always' : 'when-set',
      validate: 'string',
    };
    return variable;
  });
}

export function activeEnvFromCatalog(catalog: McpEnvCatalogEntry[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const entry of catalog) {
    if ('key' in entry && entry.active) env[entry.key] = entry.value;
  }
  return env;
}
