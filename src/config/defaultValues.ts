/**
 * Centralized default values for timeouts, limits, thresholds, and other
 * numeric constants used across configuration modules.
 * Import from here instead of hardcoding magic numbers.
 */

// ── Timeouts (milliseconds) ──────────────────────────────────────────
export const DEFAULT_TIMEOUTS_MS = {
  FATAL_EXIT_DELAY: 15,
  IDLE_KEEPALIVE: 30000,
  REQUEST_TIMEOUT: 30000,
  HEARTBEAT: 5000,
  STALE_THRESHOLD: 15000,
  POLL_INTERVAL: 10000,
  TOOLCALL_FLUSH: 5000,
  TOOLCALL_COMPACT: 300000,
  HEALTH_MIN_UPTIME: 1000,
  MESSAGING_SWEEP: 60000,
  AUTO_BACKUP_INTERVAL: 3600000,
  SESSION_PERSISTENCE_INTERVAL: 30000,
  AUTO_REFRESH: 300000,
} as const;

// ── Limits ───────────────────────────────────────────────────────────
export const DEFAULT_LIMITS = {
  MAX_CONNECTIONS: 100,
  MAX_PORT_TRIES: 10,
  MAX_BULK_DELETE: 5,
  MAX_FEEDBACK_ENTRIES: 1000,
  MAX_MESSAGES: 10000,
  MAX_SESSION_HISTORY: 200,
  BODY_WARN_LENGTH: 50000,
  BODY_MIN_LENGTH: 1000,
  BODY_MAX_LENGTH: 1000000,
  AUTO_BACKUP_MAX_COUNT: 10,
  /** Auto-backups that keep their embeddings.db snapshot (#760): it is regenerable and ~128 MB at 10k entries. */
  AUTO_BACKUP_EMBEDDINGS_MAX_COUNT: 2,
  TOOLCALL_CHUNK_SIZE: 250,
  LIST_CONCURRENCY: 8,
  LIST_MAX_DURATION_MS: 7000,
  ATOMIC_WRITE_RETRIES: 5,
  ATOMIC_WRITE_BACKOFF_MS: 10,
  READ_RETRIES: 3,
  READ_BACKOFF_MS: 8,
  // Default number of items returned by read actions (list/search/query) when
  // the caller omits `limit`. Keeps large categories within MCP client
  // tool-result budgets. Mirrors the search tool's historical default of 50.
  DEFAULT_PAGE_SIZE: 50,
  // Hard ceiling for a configured/explicit page size.
  MAX_PAGE_SIZE: 100,
} as const;

// ── Resource / health thresholds ─────────────────────────────────────
export const DEFAULT_THRESHOLDS = {
  MEMORY_THRESHOLD: 0.95,
  ERROR_RATE_THRESHOLD: 10,
  RESOURCE_CAPACITY: 720,
  RESOURCE_SAMPLE_INTERVAL_MS: 5000,
} as const;

// ── Network ──────────────────────────────────────────────────────────
export const DEFAULT_PORTS = {
  DASHBOARD: 8787,
  DASHBOARD_DEV: 4000,
  LEADER: 9090,
  LEADER_DEV: 4090,
  BOOTSTRAP_TOKEN_TTL_SEC: 900,
} as const;

// ── Governance ───────────────────────────────────────────────────────
export const DEFAULT_GOVERNANCE = {
  HASH_CANON_VARIANTS: 1,
  HASH_CANON_VARIANTS_MAX: 8,
  HASH_IMPORT_SET_SIZE: 2,
  HASH_IMPORT_SET_SIZE_MAX: 5,
  USAGE_FLUSH_MS: 75,
} as const;

// ── Revision history (Epic #668, design §3 and §13) ──────────────────
export const DEFAULT_REVISION = {
  MAX_PER_ENTRY: 50,
  RETENTION_DAYS: 365,
  HARD_CAP_PER_ENTRY: 1000,
  CLEANUP_INTERVAL_MS: 86_400_000,
  CLEANUP_INTERVAL_MIN_MS: 60_000,
  /** Node timers overflow above 2^31-1 ms (TimeoutOverflowWarning) and fire after 1 ms instead. */
  CLEANUP_INTERVAL_MAX_MS: 2 ** 31 - 1,
} as const;

// ── Semantic search ──────────────────────────────────────────────────
export const DEFAULT_SEMANTIC = {
  MODEL: 'Xenova/all-MiniLM-L6-v2',
  DEVICE: 'cpu' as const,
  /**
   * Body-chunk geometry (#676, design_676_body_vectors.md §2.3): 254 content
   * tokens = the default model's trained max_seq_length (256) minus [CLS]/[SEP];
   * 32 tokens of overlap; at most 32 chunks per entry (93.4% of live body tokens).
   */
  CHUNK_TOKENS: 254,
  CHUNK_OVERLAP: 32,
  MAX_CHUNKS: 32,
  /** Smallest accepted INDEX_SERVER_SEMANTIC_CHUNK_TOKENS. */
  CHUNK_TOKENS_MIN: 16,
} as const;
