/**
 * Feature domain config: feature flags, feedback, messaging, semantic search,
 * minimal mode, bootstrap seed, validation, dynamic config, and graph settings.
 */
import { getBooleanEnv, parseBooleanEnv } from '../utils/envUtils';
import {
  toStateAbsolute,
  numberFromEnv,
  parseCsvEnv,
  STATE_ROOT,
  profileDefaultSource,
} from './configUtils';
import { DIR } from './dirConstants';
import { resolveMessagingDir, resolveInstructionsDir } from './pathResolution';
import { resolveStorageBackend, type StorageBackendSource, type StorageBackendInputs } from './storageBackendChoice';
import { DEFAULT_LIMITS, DEFAULT_TIMEOUTS_MS, DEFAULT_SEMANTIC } from './defaultValues';
import { MAX_CHUNK_ROWS_PER_TX } from '../services/storage/types';

export interface FeatureFlagsConfig {
  file: string;
  envNamespace: Record<string, string>;
  indexFeatures: Set<string>;
}

export interface FeedbackConfig {
  dir: string;
  maxEntries: number;
}

export interface MessagingConfig {
  /**
   * When `false` the messaging subsystem is disabled at boot: messaging_* MCP
   * tools are removed from the registry, dashboard REST routes are skipped,
   * and the Messaging tab is hidden. Defaults to `true` (enabled). Gated by
   * the `INDEX_SERVER_MESSAGING_ENABLED` env var. Issue #353.
   *
   * Optional in the interface so test fixtures that construct partial configs
   * for `AgentMailbox` (which only consumes `dir`/`maxMessages`/`sweepIntervalMs`)
   * remain compatible. Treat `undefined` as enabled (the default).
   */
  enabled?: boolean;
  dir: string;
  maxMessages: number;
  sweepIntervalMs: number;
}

type SemanticDevice = 'cpu' | 'cuda' | 'dml';

export interface SemanticConfig {
  enabled: boolean;
  model: string;
  cacheDir: string;
  embeddingPath: string;
  device: SemanticDevice;
  localOnly: boolean;
  /** Auto-compute embeddings after import/restore when semantic is enabled (INDEX_SERVER_AUTO_EMBED_ON_IMPORT, default true). */
  autoEmbedOnImport: boolean;
  /**
   * Body-chunk vectors (#676, INDEX_SERVER_SEMANTIC_BODY_CHUNKS, default off).
   * Search scores stored chunks as max(summary, best chunk) (#676 S5); nothing
   * builds them until the background builder slice lands.
   */
  bodyChunks: boolean;
  /** Chunk geometry (INDEX_SERVER_SEMANTIC_CHUNK_TOKENS / _CHUNK_OVERLAP / _MAX_CHUNKS). */
  chunkGeometry: ChunkGeometry;
}

/**
 * Token windows over an entry body (#676): `tokens` content tokens per chunk,
 * consecutive chunks sharing `overlap` tokens, at most `maxChunks` per entry.
 */
export interface ChunkGeometry {
  tokens: number;
  overlap: number;
  maxChunks: number;
}

export const DEFAULT_CHUNK_GEOMETRY: Readonly<ChunkGeometry> = Object.freeze({
  tokens: DEFAULT_SEMANTIC.CHUNK_TOKENS,
  overlap: DEFAULT_SEMANTIC.CHUNK_OVERLAP,
  maxChunks: DEFAULT_SEMANTIC.MAX_CHUNKS,
});

/**
 * Why `g` is not a usable geometry, or undefined when it is. The single rule
 * shared by the config parser and the chunker: integers, tokens >=
 * CHUNK_TOKENS_MIN, 0 <= overlap < tokens (so every window advances), and
 * 1 <= maxChunks <= MAX_CHUNK_ROWS_PER_TX (an entry's chunks are written in
 * one store transaction, which refuses more rows).
 */
export function chunkGeometryProblem(g: ChunkGeometry): string | undefined {
  const min = DEFAULT_SEMANTIC.CHUNK_TOKENS_MIN;
  if (!Number.isSafeInteger(g.tokens) || g.tokens < min) return `chunk tokens must be an integer >= ${min} (got ${g.tokens})`;
  if (!Number.isSafeInteger(g.overlap) || g.overlap < 0) return `chunk overlap must be an integer >= 0 (got ${g.overlap})`;
  if (g.overlap >= g.tokens) return `chunk overlap (${g.overlap}) must be less than chunk tokens (${g.tokens})`;
  if (!Number.isSafeInteger(g.maxChunks) || g.maxChunks < 1) return `max chunks must be an integer >= 1 (got ${g.maxChunks})`;
  if (g.maxChunks > MAX_CHUNK_ROWS_PER_TX) {
    return `max chunks must be at most ${MAX_CHUNK_ROWS_PER_TX}, the most chunk rows one store write accepts (got ${g.maxChunks})`;
  }
  return undefined;
}

const CHUNK_ENV = {
  tokens: 'INDEX_SERVER_SEMANTIC_CHUNK_TOKENS',
  overlap: 'INDEX_SERVER_SEMANTIC_CHUNK_OVERLAP',
  maxChunks: 'INDEX_SERVER_SEMANTIC_MAX_CHUNKS',
} as const;

/** Warnings already printed, so a config reload does not repeat them. */
const chunkGeometryWarned = new Set<string>();

/**
 * The geometry from the environment. All-or-nothing: the three values only make
 * sense together (overlap is bounded by tokens), so any invalid or non-integer
 * value falls back to the whole default geometry with one WARN naming the
 * values. Chunk vectors are derived and regenerable, so a fallback costs a
 * rebuild at worst, never data; that is why this warns instead of failing
 * startup the way the revision-history settings do.
 *
 * The WARN goes straight to stderr in the logger's JSON shape: the logger
 * reads runtime config, so the config layer cannot call it.
 */
export function parseChunkGeometry(): ChunkGeometry {
  const read = (name: string, fallback: number): number => {
    const v = process.env[name]?.trim();
    if (!v) return fallback;
    return /^[0-9]+$/.test(v) ? Number(v) : NaN;
  };
  const g: ChunkGeometry = {
    tokens: read(CHUNK_ENV.tokens, DEFAULT_CHUNK_GEOMETRY.tokens),
    overlap: read(CHUNK_ENV.overlap, DEFAULT_CHUNK_GEOMETRY.overlap),
    maxChunks: read(CHUNK_ENV.maxChunks, DEFAULT_CHUNK_GEOMETRY.maxChunks),
  };
  const problem = chunkGeometryProblem(g);
  if (!problem) return g;
  const given = Object.values(CHUNK_ENV).map(n => `${n}=${JSON.stringify(process.env[n] ?? null)}`).join(' ');
  const msg = `[config] ${problem}; using the default chunk geometry ${DEFAULT_CHUNK_GEOMETRY.tokens}/${DEFAULT_CHUNK_GEOMETRY.overlap}/${DEFAULT_CHUNK_GEOMETRY.maxChunks}. Given: ${given}`;
  if (!chunkGeometryWarned.has(msg)) {
    chunkGeometryWarned.add(msg);
    try { process.stderr.write(JSON.stringify({ ts: new Date().toISOString(), level: 'WARN', msg, pid: process.pid }) + '\n'); } catch { /* ignore */ }
  }
  return { ...DEFAULT_CHUNK_GEOMETRY };
}

export interface MinimalConfig {
  debugOrdering: boolean;
}

export interface BootstrapSeedConfig {
  autoSeed: boolean;
  verbose: boolean;
}

export interface ValidationConfig {
  mode: string;
}

export interface DynamicConfig {
  dashboardConfig: Record<string, string>;
  apiIntegration: Record<string, string>;
}

export interface GraphConfig {
  includePrimaryEdges: boolean;
  largeCategoryCap: number;
  explicitIncludePrimaryEnv: boolean;
  explicitLargeCategoryEnv: boolean;
  signature: string;
}

/**
 * The raw, unparsed `INDEX_SERVER_FEATURES` value, or null when unset.
 *
 * Diagnostic only (#611). `incrementUsage()` reports it verbatim when it
 * refuses a call because the `usage` feature is off, so the operator can see
 * what the gate actually observed. The parsed `indexFeatures` set is the wrong
 * thing to echo there: it has already had `usage` added or removed by
 * `INDEX_SERVER_USAGE_ENABLED`, so it would show a value nobody configured.
 */
export function rawIndexFeaturesSetting(): string | null {
  const raw = process.env.INDEX_SERVER_FEATURES;
  return raw === undefined ? null : raw;
}

export function parseFeatureFlagsConfig(): FeatureFlagsConfig {
  const envNamespace: Record<string, string> = {};
  for(const [key, value] of Object.entries(process.env)){
    if(key.startsWith('INDEX_SERVER_FLAG_') && typeof value === 'string'){
      envNamespace[key.substring('INDEX_SERVER_FLAG_'.length).toLowerCase()] = value;
    }
  }
  // Usage tracking is on for every profile (#495). It is local-only — see PRIVACY.md —
  // and its history cannot be backfilled, so a silent default-off is unrecoverable.
  // INDEX_SERVER_USAGE_ENABLED is the dedicated switch and wins over the CSV list.
  const indexFeatures = new Set(parseCsvEnv('INDEX_SERVER_FEATURES'));
  if (parseBooleanEnv(process.env.INDEX_SERVER_USAGE_ENABLED, true)) indexFeatures.add('usage');
  else indexFeatures.delete('usage');
  return {
    file: toStateAbsolute(process.env.INDEX_SERVER_FLAGS_FILE, DIR.FLAGS),
    envNamespace,
    indexFeatures,
  };
}

export function parseFeedbackConfig(): FeedbackConfig {
  return {
    dir: toStateAbsolute(process.env.INDEX_SERVER_FEEDBACK_DIR, DIR.FEEDBACK),
    maxEntries: numberFromEnv('INDEX_SERVER_FEEDBACK_MAX_ENTRIES', DEFAULT_LIMITS.MAX_FEEDBACK_ENTRIES),
  };
}

export function parseMessagingConfig(): MessagingConfig {
  const enabled = parseBooleanEnv(process.env.INDEX_SERVER_MESSAGING_ENABLED, true);
  return {
    enabled,
    // Anchored to STATE_ROOT (#577), never to CWD: every MCP client launches the
    // server from a different working directory, so a cwd-relative default gives
    // each client a private store and messages silently stop crossing between
    // them. STATE_ROOT is per-user and machine-wide, so every client converges on
    // one store — which also closes this PR's own residual, where an unset
    // INDEX_SERVER_DIR still put the store at `<cwd>/index-messaging`.
    //
    // resolveMessagingDir() rather than a bare toStateAbsolute() because the
    // containment guard is still load-bearing: the DEFAULT can no longer land
    // inside the catalog, but an explicit INDEX_SERVER_MESSAGING_DIR still can,
    // and message files inside the catalog are loaded as malformed instructions
    // and corrupt the index.
    //
    // Validation is gated on `enabled` so the kill-switch actually works. The
    // guard throws, and this literal is evaluated during getRuntimeConfig() at
    // boot — ungated, a bad messaging path exits the process before the MCP
    // handshake, so the client sees a bare "server exited" and
    // INDEX_SERVER_MESSAGING_ENABLED=0 could not rescue it.
    dir: resolveMessagingDir(enabled),
    maxMessages: numberFromEnv('INDEX_SERVER_MESSAGING_MAX', DEFAULT_LIMITS.MAX_MESSAGES),
    sweepIntervalMs: numberFromEnv('INDEX_SERVER_MESSAGING_SWEEP_MS', DEFAULT_TIMEOUTS_MS.MESSAGING_SWEEP),
  };
}

export function parseSemanticConfig(): SemanticConfig {
  const validDevices: SemanticDevice[] = ['cpu', 'cuda', 'dml'];
  const rawDevice = (process.env.INDEX_SERVER_SEMANTIC_DEVICE || 'cpu').toLowerCase() as SemanticDevice;
  const device = validDevices.includes(rawDevice) ? rawDevice : 'cpu';
  return {
    enabled: getBooleanEnv('INDEX_SERVER_SEMANTIC_ENABLED'),
    model: process.env.INDEX_SERVER_SEMANTIC_MODEL || DEFAULT_SEMANTIC.MODEL,
    cacheDir: toStateAbsolute(process.env.INDEX_SERVER_SEMANTIC_CACHE_DIR, DIR.DATA_MODELS),
    embeddingPath: toStateAbsolute(process.env.INDEX_SERVER_EMBEDDING_PATH, DIR.DATA_EMBEDDINGS),
    device,
    localOnly: getBooleanEnv('INDEX_SERVER_SEMANTIC_LOCAL_ONLY', true),
    autoEmbedOnImport: getBooleanEnv('INDEX_SERVER_AUTO_EMBED_ON_IMPORT', true),
    bodyChunks: getBooleanEnv('INDEX_SERVER_SEMANTIC_BODY_CHUNKS'),
    chunkGeometry: parseChunkGeometry(),
  };
}

export function parseMinimalConfig(): MinimalConfig {
  return {
    debugOrdering: getBooleanEnv('INDEX_SERVER_MINIMAL_DEBUG'),
  };
}

/**
 * Optional lifecycle hooks (#447): operator-configured commands run after a
 * committed instruction CRUD mutation. Off by default; enabled only when at
 * least one hook command is set. Commands come from trusted operator env only
 * (never from instruction content or tool params).
 */
export interface LifecycleHooksConfig {
  /** True when at least one hook command is configured. */
  enabled: boolean;
  /** Command run when a new instruction is created (index_add of a new id). */
  onCreate?: string;
  /** Command run when an existing instruction is updated (index_add overwrite). */
  onUpdate?: string;
  /** Command run when instructions are removed (index_remove). */
  onRemove?: string;
  /** Catch-all command run for any committed mutation (incl. import/promote). */
  onChange?: string;
  /** When true, await hook completion before the mutation returns (default false = fire-and-forget). */
  blocking: boolean;
  /** Per-hook wall-clock timeout (ms). */
  timeoutMs: number;
  /** Max concurrent in-flight hook processes; excess dispatches are dropped with a WARN. */
  maxConcurrent: number;
}

export function parseLifecycleHooksConfig(): LifecycleHooksConfig {
  const onCreate = process.env.INDEX_SERVER_HOOK_ON_CREATE?.trim() || undefined;
  const onUpdate = process.env.INDEX_SERVER_HOOK_ON_UPDATE?.trim() || undefined;
  const onRemove = process.env.INDEX_SERVER_HOOK_ON_REMOVE?.trim() || undefined;
  const onChange = process.env.INDEX_SERVER_HOOK_ON_CHANGE?.trim() || undefined;
  return {
    enabled: Boolean(onCreate || onUpdate || onRemove || onChange),
    onCreate,
    onUpdate,
    onRemove,
    onChange,
    blocking: getBooleanEnv('INDEX_SERVER_HOOK_BLOCKING'),
    timeoutMs: Math.max(1, numberFromEnv('INDEX_SERVER_HOOK_TIMEOUT_MS', 10_000)),
    maxConcurrent: Math.max(1, numberFromEnv('INDEX_SERVER_HOOK_MAX_CONCURRENT', 4)),
  };
}

export function parseBootstrapSeedConfig(): BootstrapSeedConfig {
  return {
    autoSeed: process.env.INDEX_SERVER_AUTO_SEED === undefined ? true : process.env.INDEX_SERVER_AUTO_SEED !== '0',
    verbose: getBooleanEnv('INDEX_SERVER_SEED_VERBOSE'),
  };
}

export function parseValidationConfig(): ValidationConfig {
  return {
    mode: (process.env.INDEX_SERVER_VALIDATION_MODE || 'zod').toLowerCase(),
  };
}

export function parseDynamicConfig(): DynamicConfig {
  return {
    dashboardConfig: {},
    apiIntegration: {},
  };
}

export function parseGraphConfig(): GraphConfig {
  const includeRaw = process.env.INDEX_SERVER_GRAPH_INCLUDE_PRIMARY_EDGES;
  const includePrimaryEdges = includeRaw === undefined ? true : parseBooleanEnv(includeRaw, true);
  const largeRaw = process.env.INDEX_SERVER_GRAPH_LARGE_CATEGORY_CAP;
  let largeCategoryCap = Number.POSITIVE_INFINITY;
  let explicitLargeCategoryEnv = false;
  if(largeRaw && largeRaw.trim().length){
    const parsed = Number.parseInt(largeRaw, 10);
    if(Number.isFinite(parsed) && parsed >= 0){
      largeCategoryCap = parsed;
    }
    explicitLargeCategoryEnv = true;
  }
  const explicitIncludePrimaryEnv = includeRaw !== undefined;
  const signature = `${includePrimaryEdges ? 'P1' : 'P0'}:${explicitLargeCategoryEnv ? largeCategoryCap : 'INF'}`;
  return {
    includePrimaryEdges,
    largeCategoryCap,
    explicitIncludePrimaryEnv,
    explicitLargeCategoryEnv,
    signature,
  };
}

// StorageConfig is defined here and re-exported from runtimeConfig.ts for public API compatibility.
export interface StorageConfig {
  backend: 'json' | 'sqlite';
  /** Who decided `backend`: the variable, an earlier start's record, or this start's look at disk. */
  backendSource: StorageBackendSource;
  /** One sentence: why this backend (shown at startup, in health_check and the dashboard). */
  backendReason: string;
  /** Where the catalog's default decision is (or would be) recorded. */
  backendRecordFile: string;
  /** Set when the operator should act (logged as WARN at startup, shown in health_check). */
  backendWarning?: string;
  /** Set when this catalog's database cannot be used (unreadable, locked, newer schema): health_check says degraded. */
  backendUnusable?: string;
  sqlitePath: string;
  sqliteWal: boolean;
  sqliteMigrateOnStart: boolean;
  /**
   * INDEX_SERVER_UPGRADE_WITHOUT_SNAPSHOT (#867 round 4, review R3-3): upgrade an
   * older catalog even when no pre-upgrade snapshot can be written. Off: such a
   * catalog is not upgraded, and every catalog call gets a retryable refusal
   * that names the backups folder and the reason.
   */
  upgradeWithoutSnapshot: boolean;
  sqliteVecEnabled: boolean;
  sqliteVecPath: string;
}

/**
 * The inputs of the backend decision, read from the environment here (the
 * config layer) so callers never read INDEX_SERVER_STORAGE_BACKEND directly.
 */
export function storageBackendInputs(): StorageBackendInputs {
  const rawPath = process.env.INDEX_SERVER_SQLITE_PATH;
  const profile = profileDefaultSource('INDEX_SERVER_STORAGE_BACKEND');
  return {
    env: process.env.INDEX_SERVER_STORAGE_BACKEND,
    sqlitePathEnv: rawPath && rawPath.trim() ? toStateAbsolute(rawPath) : undefined,
    catalogDir: resolveInstructionsDir(),
    stateRoot: STATE_ROOT,
    ...(profile ? { envFromProfile: profile } : {}),
  };
}

/**
 * Storage config. The backend is INDEX_SERVER_STORAGE_BACKEND when set; unset,
 * it is SQLite for a new catalog and JSON for an existing one, recorded once per
 * catalog (see storageBackendChoice.ts). This only reads.
 */
export function parseStorageConfig(): StorageConfig {
  const choice = resolveStorageBackend(storageBackendInputs());
  const backend = choice.backend;
  return {
    backend,
    backendSource: choice.source,
    backendReason: choice.reason,
    backendRecordFile: choice.recordFile,
    ...(choice.warning ? { backendWarning: choice.warning } : {}),
    ...(choice.unusable ? { backendUnusable: choice.unusable } : {}),
    // INDEX_SERVER_SQLITE_PATH when set; otherwise this catalog's database (storageBackendChoice.ts).
    sqlitePath: choice.sqlitePath,
    sqliteWal: parseBooleanEnv(process.env.INDEX_SERVER_SQLITE_WAL, true),
    sqliteMigrateOnStart: parseBooleanEnv(process.env.INDEX_SERVER_SQLITE_MIGRATE_ON_START, true),
    upgradeWithoutSnapshot: parseBooleanEnv(process.env.INDEX_SERVER_UPGRADE_WITHOUT_SNAPSHOT, false),
    sqliteVecEnabled: parseBooleanEnv(
      process.env.INDEX_SERVER_SQLITE_VEC_ENABLED,
      // Default to enabled when the storage backend is already sqlite;
      // factory.ts falls back to JSON automatically if the native extension fails.
      backend === 'sqlite',
    ),
    // S4: state-root relative like index.db; it used to be '' and resolve to <cwd>/data/embeddings.db.
    sqliteVecPath: toStateAbsolute(process.env.INDEX_SERVER_SQLITE_VEC_PATH, DIR.DATA_EMBEDDINGS_DB),
  };
}
