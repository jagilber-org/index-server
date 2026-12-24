import { registerHandler } from '../server/registry';
import { getBooleanEnv } from '../utils/envUtils';
import { readOverlay, shadowedEnv, registerReadonlyFlags } from '../config/runtimeOverrides';
import { MAX_CHUNK_ROWS_PER_TX } from './storage/types';

/**
 * dashboard_config
 * Returns a deterministic snapshot of all recognized environment / feature flags regardless of current value.
 * This consolidates scattered documentation, enabling the dashboard (and tests) to surface:
 *  - Current value (raw)
 *  - Parsed boolean (when applicable)
 *  - Default semantics
 *  - Category (core | dashboard | instructions | manifest | tracing | diagnostics | stress | usage | validation | auth | metrics | experimental)
 *  - Description
 *  - Stability (stable | diagnostic | experimental | reserved)
 *  - Since (version first introduced when known – best effort)
 *
 * The list is curated (not discovered dynamically) to ensure ordering stability and to include flags
 * that might not appear in code paths when disabled. Additions should append (not reorder) to maintain
 * predictable client diffing.
 */

/**
 * Reload-behavior tier for a flag (plan §2.1, issue #359).
 *
 *   - dynamic           re-read on every consumer call site; safe to change at runtime
 *   - next-request      picked up by the next operation; not retroactive
 *   - restart-required  captured at boot/init; consumers cache; needs process restart
 *
 * Default classification when audit evidence is inconclusive: `restart-required`
 * (safe choice — never lies about effect). Promotion to `dynamic` requires
 * explicit `dynamicReadSite:true` evidence (T1 schema spec enforces this).
 *
 * NOTE for future maintainers: do not invent a fourth tier for WS-reconnect or
 * TLS-reload semantics. Both currently map to `restart-required` — see
 * `src/config/runtimeConfig.ts` header comment for the rationale.
 */
export type ReloadBehavior = 'dynamic' | 'next-request' | 'restart-required';

/**
 * Discriminated union for flag editability (Morpheus §2.1 revision #1).
 * `readonlyReason` is required for any non-editable flag; `readonlyDetail`
 * is an optional human-readable expansion surfaced as the row tooltip.
 */
export type FlagEditability =
  | { editable: true }
  | {
      editable: false;
      readonlyReason: 'derived' | 'deprecated' | 'reserved' | 'sensitive' | 'legacy';
      readonlyDetail?: string;
    };

/**
 * Validation/coercion constraints (Morpheus §2.1 revision #3).
 * `format` adds high-level semantic checks beyond min/max/pattern/enum.
 * v1 implements `url` and `port`; `path` falls back to `pattern`,
 * `duration-ms` to `min:0 + unit:'ms'`. No byte-size suffix parsing.
 */
export interface FlagValidation {
  min?: number;
  max?: number;
  pattern?: string;
  enum?: string[];
  format?: 'url' | 'port' | 'path' | 'duration-ms' | 'host';
  unit?: string;
}

export type FlagMeta = {
  name: string;
  category: string;
  description: string;
  // 'deprecated' added by #588: the catalog had no way to say "this variable
  // is recognized but no longer does anything", so INDEX_SERVER_BODY_MAX_LENGTH
  // sat at 'stable' with editable:true long after it was removed.
  stability: 'stable' | 'diagnostic' | 'experimental' | 'reserved' | 'deprecated';
  since?: string;
  default?: string;
  type?: 'boolean' | 'string' | 'number';
  reloadBehavior: ReloadBehavior;
  /** Optional UI surface hint (Morpheus §2.1 revision #2). */
  surfaces?: ('pinned' | 'advanced')[];
  validation?: FlagValidation;
  /** Value is sensitive and must never be returned by configuration reads. */
  sensitive?: boolean;
  /** Dashboard accepts replacements but never pre-populates or echoes the value. */
  writeOnly?: boolean;
  /**
   * Opt-in marker that promotes a `dynamic` / `next-request` classification.
   * Required by the T1 boot-time-read audit when a flag is read in a
   * constructor or load/init/setup/build function AND classified as
   * anything other than `restart-required`.
   */
  dynamicReadSite?: boolean;
} & FlagEditability;

export type FlagRuntime = FlagMeta & {
  value?: string;
  enabled?: boolean;
  parsed?: unknown;
  docAnchor?: string;
  /**
   * True when an overlay entry exists for this flag AND a different `process.env`
   * value was present at boot (silent shadow). Surfaced by the dashboard so
   * operators can recognize when overlay state diverges from inherited ENV.
   * Plan §3.1 Morpheus revision #4.
   */
  overlayShadowsEnv: boolean;
  /**
   * For sensitive readonly flags (`editable:false` + `readonlyReason:'sensitive'`),
   * `value`/`parsed`/`enabled` are omitted from the snapshot to prevent secret
   * leakage into HTTP logs, browser DevTools, dashboard render state, and
   * session-history backups (#359 C2). `present` exposes the boolean
   * "configured / not configured" signal the UI needs.
   *
   * For non-sensitive flags this field is undefined.
   */
  present?: boolean;
};

// Curated registry. Order is intentional for grouping high-value operational flags first.
export const FLAG_REGISTRY: FlagMeta[] = [
  // Core operation & dashboard
  { name:'INDEX_SERVER_DIR', category:'core', description:'Instructions catalog directory. Unset: a <cwd>/instructions that holds your own entries (seed files do not count), otherwise <STATE_ROOT>/instructions (1.50.0). A leading ~ means the home directory.', stability:'stable', default:'<cwd>/instructions if it holds your entries, else <STATE_ROOT>/instructions', type:'string', since:'1.0.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_MUTATION', category:'core', description:'Override mutation tools (unset or 1 = enabled, 0 = read-only).', stability:'stable', default:'on', type:'boolean', since:'1.0.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_VERBOSE_LOGGING', category:'core', description:'Verbose logging (handshake, dispatch timings).', stability:'stable', default:'off', type:'boolean', since:'1.0.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_LOG_DIAG', category:'diagnostics', description:'Diagnostic logging (lower-level/internal).', stability:'diagnostic', default:'off', type:'boolean', since:'1.0.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_DASHBOARD', category:'dashboard', description:'Enable admin dashboard HTTP server (loopback-only).', stability:'stable', default:'on', type:'boolean', since:'1.0.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_DASHBOARD_PORT', category:'dashboard', description:'Dashboard port.', stability:'stable', default:'8787', type:'number', since:'1.0.0', reloadBehavior:'restart-required', editable:true, validation:{ min:1, max:65535, format:'port' } },
  // Registered so the Configuration panel SHOWS where mutable state lives, but
  // deliberately NOT editable. STATE_ROOT is resolved once at module load
  // (configUtils.ts), before applyOverlay() runs, and the overlay works by
  // mutating process.env — so an admin-config write cannot relocate the audit
  // log, activity DB or trace logs today. Making it editable would hand an
  // authenticated admin write an audit-log redirection primitive: point
  // STATE_ROOT elsewhere and the audit trail for everything after it follows.
  // `editable:false` routes through registerReadonlyFlags(), so writeOverride()
  // refuses it rather than relying on the UI to not offer it. See #607.
  { name:'INDEX_SERVER_STATE_ROOT', category:'storage', description:'Root directory for all mutable server state (logs, metrics, data, feedback, snapshots). Defaults to the OS user-data dir.', stability:'stable', default:'%LOCALAPPDATA%/index-server or $XDG_STATE_HOME/index-server', type:'string', since:'1.42.0', reloadBehavior:'restart-required', editable:false, readonlyReason:'sensitive', readonlyDetail:'Resolved at process start, before the overrides overlay is applied. Editable only via the environment or CLI, so an admin-config write cannot redirect the audit log. See issue #607.' },
  { name:'INDEX_SERVER_DASHBOARD_HOST', category:'dashboard', description:'Dashboard bind host.', stability:'stable', default:'127.0.0.1', type:'string', since:'1.0.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_DASHBOARD_TRIES', category:'dashboard', description:'Dashboard port retry attempts.', stability:'stable', default:'10', type:'number', since:'1.0.0', reloadBehavior:'restart-required', editable:true, validation:{ min:1, max:100 } },
  // #672: widening the Host allowlist re-opens DNS rebinding for the named
  // hosts, so it must not be writable through the dashboard it protects.
  { name:'INDEX_SERVER_DASHBOARD_ALLOWED_HOSTS', category:'dashboard', description:'Comma-separated extra hostnames accepted in the dashboard Host header. Loopback names, IP literals and the bind host are always accepted; any other Host is refused as DNS rebinding.', stability:'stable', default:'(unset)', type:'string', since:'1.42.5', reloadBehavior:'restart-required', editable:false, readonlyReason:'sensitive', readonlyDetail:'Security boundary against DNS rebinding. Set via env only so an admin-config write cannot widen it. See issue #672.' },

  // Post-mutation lifecycle hooks. Commands are write-only: authenticated
  // operators may replace/disable them, but configuration reads expose only
  // presence and command text never returns to the browser.
  { name:'INDEX_SERVER_HOOK_ON_CREATE', category:'lifecycle-hooks', description:'Command run after a new instruction is durably created.', stability:'stable', default:'(unset)', type:'string', reloadBehavior:'restart-required', editable:true, sensitive:true, writeOnly:true },
  { name:'INDEX_SERVER_HOOK_ON_UPDATE', category:'lifecycle-hooks', description:'Command run after an existing instruction is durably overwritten.', stability:'stable', default:'(unset)', type:'string', reloadBehavior:'restart-required', editable:true, sensitive:true, writeOnly:true },
  { name:'INDEX_SERVER_HOOK_ON_REMOVE', category:'lifecycle-hooks', description:'Command run after one or more instructions are durably removed.', stability:'stable', default:'(unset)', type:'string', reloadBehavior:'restart-required', editable:true, sensitive:true, writeOnly:true },
  { name:'INDEX_SERVER_HOOK_ON_CHANGE', category:'lifecycle-hooks', description:'Catch-all command run after any committed mutation, including import and promotion.', stability:'stable', default:'(unset)', type:'string', reloadBehavior:'restart-required', editable:true, sensitive:true, writeOnly:true },
  { name:'INDEX_SERVER_HOOK_BLOCKING', category:'lifecycle-hooks', description:'Wait for hook completion before returning the mutation response. Off uses fire-and-forget dispatch.', stability:'stable', default:'off', type:'boolean', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_HOOK_TIMEOUT_MS', category:'lifecycle-hooks', description:'Maximum wall-clock runtime for each hook process.', stability:'stable', default:'10000', type:'number', reloadBehavior:'restart-required', editable:true, validation:{ min:1, unit:'ms' } },
  { name:'INDEX_SERVER_HOOK_MAX_CONCURRENT', category:'lifecycle-hooks', description:'Maximum concurrent hook processes; excess dispatches are dropped with a warning.', stability:'stable', default:'4', type:'number', reloadBehavior:'restart-required', editable:true, validation:{ min:1 } },

  // Manifest & index
  { name:'INDEX_SERVER_MANIFEST_WRITE', category:'manifest', description:'Allow writing index manifest (set 0 to disable).', stability:'stable', default:'on', type:'boolean', since:'1.1.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_MANIFEST_FASTLOAD', category:'manifest', description:'Preview fastload path (currently reserved).', stability:'reserved', default:'off', type:'boolean', since:'1.1.0', reloadBehavior:'restart-required', editable:false, readonlyReason:'reserved', readonlyDetail:'Reserved for future use' },
  { name:'INDEX_SERVER_ENABLE_INDEX_SERVER_POLLER', category:'manifest', description:'Enable background version marker poller (cross-process propagation).', stability:'diagnostic', default:'off', type:'boolean', since:'1.1.1', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_POLL_MS', category:'manifest', description:'Index poll interval ms when poller enabled.', stability:'diagnostic', default:'10000', type:'number', since:'1.1.1', reloadBehavior:'restart-required', editable:true, validation:{ min:100, unit:'ms' } },
  { name:'INDEX_SERVER_POLL_PROACTIVE', category:'manifest', description:'Proactive reload on poll interval even if version unchanged.', stability:'diagnostic', default:'off', type:'boolean', since:'1.1.1', reloadBehavior:'restart-required', editable:true },

  // Registered by #611, when the S-4 sweep moved these reads into the config
  // layer. `dashboardConfigCoverage.spec.ts` requires every INDEX_SERVER_* var
  // referenced under src/config/ to be either registered here or excluded with
  // a rationale -- so relocating a read into the config layer is also a
  // commitment to surface it to operators, which is the right trade: these were
  // undocumented in the Configuration panel while being read on every call.
  //
  // `dynamic` rather than `restart-required` where the accessor in
  // `config/serviceEnv.ts` re-reads process.env per call: writeOverride()
  // mutates process.env synchronously, so those genuinely take effect without a
  // restart and saying otherwise would make the panel lie.
  { name:'INDEX_SERVER_MANIFEST_PATH', category:'manifest', description:'Explicit index manifest location. Relative values resolve against STATE_ROOT, not CWD; the reader (integrity_manifest) uses the same resolver, so both sides move together.', stability:'diagnostic', default:'<STATE_ROOT>/snapshots/index-manifest.json', type:'string', since:'1.42.0', reloadBehavior:'dynamic', editable:true, validation:{ format:'path' } },

  // Instructions strictness / visibility / creation controls
  { name:'INDEX_SERVER_STRICT_CREATE', category:'index', description:'After add, perform strict visibility verification chain.', stability:'diagnostic', default:'off', type:'boolean', since:'1.1.1', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_STRICT_REMOVE', category:'index', description:'After remove, enforce strict verification of absence.', stability:'diagnostic', default:'off', type:'boolean', since:'1.1.1', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_TEST_STRICT_VISIBILITY', category:'instructions', description:'Test-only strict fallback path for immediate get/query discoverability.', stability:'diagnostic', default:'off', type:'boolean', since:'1.1.1', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_REQUIRE_CATEGORY', category:'instructions', description:'Reject instructions missing category unless lax override set.', stability:'stable', default:'off', type:'boolean', since:'1.0.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_CANONICAL_DISABLE', category:'instructions', description:'Disable canonical sourceHash persistence (forces runtime recompute).', stability:'diagnostic', default:'off', type:'boolean', since:'1.1.1', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_SEARCH_OMIT_ZERO_QUERY', category:'instructions', description:'Omit echoed query metadata from zero-result search responses.', stability:'diagnostic', default:'off', type:'boolean', since:'1.28.2', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_DEFAULT_PAGE_SIZE', category:'instructions', description:'Default result count for list/search/query when limit is omitted (clamped 1-100). Pass limit:0 on list to return all.', stability:'stable', default:'50', type:'number', since:'1.33.0', reloadBehavior:'restart-required', editable:true, validation:{ min:1, max:100 } },
  { name:'INDEX_SERVER_READ_RETRIES', category:'instructions', description:'Retries for post-add disk visibility checks.', stability:'diagnostic', default:'3', type:'number', since:'1.1.1', reloadBehavior:'restart-required', editable:true, validation:{ min:0, max:100 } },
  { name:'INDEX_SERVER_READ_BACKOFF_MS', category:'instructions', description:'Backoff ms between read retries.', stability:'diagnostic', default:'8', type:'number', since:'1.1.1', reloadBehavior:'restart-required', editable:true, validation:{ min:0, unit:'ms' } },

  // Tracing & logging advanced
  { name:'INDEX_SERVER_TRACE_LEVEL', category:'tracing', description:'Explicit trace level (off|core|perf|files|verbose).', stability:'stable', default:'off', type:'string', since:'1.1.2', reloadBehavior:'restart-required', editable:true, validation:{ enum:['off','core','perf','files','verbose'] } },
  { name:'INDEX_SERVER_TRACE_ALL', category:'tracing', description:'Force maximum trace verbosity.', stability:'diagnostic', default:'off', type:'boolean', since:'1.1.2', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_TRACE_PERSIST', category:'tracing', description:'Enable persistent JSONL trace output (auto file).', stability:'stable', default:'off', type:'boolean', since:'1.1.2', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_TRACE_FILE', category:'tracing', description:'Explicit trace output file path.', stability:'stable', default:'(unset)', type:'string', since:'1.1.2', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_TRACE_DIR', category:'tracing', description:'Directory for auto trace files.', stability:'stable', default:'./logs/trace', type:'string', since:'1.1.2', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_TRACE_MAX_FILE_SIZE', category:'tracing', description:'Rotate trace file after exceeding N bytes (0=off).', stability:'stable', default:'0', type:'number', since:'1.1.2', reloadBehavior:'restart-required', editable:true, validation:{ min:0, unit:'bytes' } },
  { name:'INDEX_SERVER_TRACE_CATEGORIES', category:'tracing', description:'Comma/space list of allowed trace categories (filter).', stability:'stable', default:'(all)', type:'string', since:'1.1.2', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_TRACE_SESSION', category:'tracing', description:'Explicit trace session id.', stability:'stable', default:'(random)', type:'string', since:'1.1.2', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_TRACE_CALLSITE', category:'tracing', description:'Include emitting function callsite (verbose or explicit).', stability:'diagnostic', default:'off', type:'boolean', since:'1.1.2', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_TRACE_FSYNC', category:'tracing', description:'fsync after each trace write (heavy, diagnostics only).', stability:'diagnostic', default:'off', type:'boolean', since:'1.1.2', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_TRACE_BUFFER_SIZE', category:'tracing', description:'Enable in-memory ring buffer of last N trace frames.', stability:'experimental', default:'0', type:'number', since:'1.1.2', reloadBehavior:'restart-required', editable:true, validation:{ min:0 } },
  { name:'INDEX_SERVER_TRACE_BUFFER_FILE', category:'tracing', description:'Explicit file path for buffer dump. No default — the buffer is not written unless this is set.', stability:'experimental', default:'(unset)', type:'string', since:'1.1.2', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_TRACE_BUFFER_DUMP_ON_EXIT', category:'tracing', description:'Dump ring buffer automatically on process exit.', stability:'experimental', default:'off', type:'boolean', since:'1.1.2', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_VISIBILITY_DIAG', category:'tracing', description:'Force core trace level for visibility diagnostics.', stability:'diagnostic', default:'off', type:'boolean', since:'1.1.1', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_FILE_TRACE', category:'tracing', description:'Promote index file events to trace level (files).', stability:'diagnostic', default:'off', type:'boolean', since:'1.1.1', reloadBehavior:'restart-required', editable:true },

  // Usage & metrics
  { name:'INDEX_SERVER_RATE_LIMIT', category:'usage', description:'Dashboard HTTP API and usage-tracking rate limit, in requests per minute. 0 (default) disables rate limiting. Bulk import/export/backup/restore routes are unconditionally exempt.', stability:'stable', default:'0', type:'number', since:'1.27.0', reloadBehavior:'restart-required', editable:true, validation:{ min:0, unit:'req/min' } },
  { name:'INDEX_SERVER_DISABLE_USAGE_CLAMP', category:'usage', description:'Disable initial usage count clamp logic.', stability:'diagnostic', default:'off', type:'boolean', since:'1.1.1', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_USAGE_FLUSH_MS', category:'usage', description:'Override usage flush debounce interval.', stability:'diagnostic', default:'75', type:'number', since:'1.1.1', reloadBehavior:'restart-required', editable:true, validation:{ min:0, unit:'ms' } },

  // Validation / schema
  { name:'INDEX_SERVER_VALIDATION_MODE', category:'validation', description:'Schema validation engine selection (ajv|zod|auto).', stability:'stable', default:'zod', type:'string', since:'1.1.2', reloadBehavior:'restart-required', editable:true, validation:{ enum:['ajv','zod','auto'] } },

  // Handshake / transport / performance diagnostics
  { name:'INDEX_SERVER_DISABLE_EARLY_STDIN_BUFFER', category:'diagnostics', description:'Disable early stdin buffering (compare fragmentation behavior).', stability:'diagnostic', default:'off', type:'boolean', since:'1.1.1', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_FATAL_EXIT_DELAY_MS', category:'diagnostics', description:'Delay before forced fatal exit (ms).', stability:'diagnostic', default:'15', type:'number', since:'1.1.1', reloadBehavior:'restart-required', editable:true, validation:{ min:0, unit:'ms' } },
  { name:'INDEX_SERVER_IDLE_KEEPALIVE_MS', category:'diagnostics', description:'Keepalive interval for idle transports.', stability:'stable', default:'30000', type:'number', since:'1.0.0', reloadBehavior:'restart-required', editable:true, validation:{ min:1000, unit:'ms' } },
  { name:'INDEX_SERVER_DISABLE_PPID_WATCHDOG', category:'diagnostics', description:'Disable parent-process watchdog. Required for dev sandbox launchers that spawn through a transient shell (e.g. cmd /c start /B node).', stability:'experimental', default:'off', type:'boolean', since:'1.28.14', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_ADD_TIMING', category:'diagnostics', description:'Embed per-tool timing phase marks in response envelope.', stability:'diagnostic', default:'off', type:'boolean', since:'1.1.1', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_TRACE_DISPATCH_DIAG', category:'diagnostics', description:'Extra dispatcher timing/phase logs (use INDEX_SERVER_TRACE=dispatchDiag).', stability:'diagnostic', default:'off', type:'boolean', since:'1.1.1', reloadBehavior:'restart-required', editable:true },

  // Stress / adversarial
  { name:'INDEX_SERVER_STRESS_DIAG', category:'stress', description:'Enable stress suite & escalated diagnostic loops.', stability:'diagnostic', default:'off', type:'boolean', since:'1.1.0', reloadBehavior:'restart-required', editable:true },

  // Auth / security (placeholders for future expansion)
  { name:'INDEX_SERVER_REQUIRE_AUTH_ALL', category:'auth', description:'Require auth for all tool calls (future integration).', stability:'experimental', default:'off', type:'boolean', since:'1.1.2', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_AUTH_KEY', category:'auth', description:'Static auth key / token (development only).', stability:'experimental', default:'(unset)', type:'string', since:'1.1.2', reloadBehavior:'restart-required', editable:false, readonlyReason:'sensitive', readonlyDetail:'Secret — set via env or secret manager only' },

  // Metrics collection (file-based)
  { name:'INDEX_SERVER_METRICS_FILE_STORAGE', category:'metrics', description:'Persist metrics snapshots to files for dashboard aggregation.', stability:'experimental', default:'off', type:'boolean', since:'1.1.2', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_METRICS_DIR', category:'metrics', description:'Directory for metrics file storage.', stability:'experimental', default:'./metrics', type:'string', since:'1.1.2', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_METRICS_MAX_FILES', category:'metrics', description:'DEPRECATED — never implemented. Metrics file rotation does not exist; nothing reads this variable. 720 is a MetricsCollector constructor default, not a configurable limit.', stability:'deprecated', default:'(ignored)', type:'number', since:'1.1.2', reloadBehavior:'restart-required', editable:false, validation:{ min:1 }, readonlyReason:'deprecated', readonlyDetail:'Not implemented — setting this has no effect' },

  // Debug / developer ergonomics
  { name:'INDEX_SERVER_DEBUG', category:'diagnostics', description:'Enable developer diagnostics bundle (memory, internals).', stability:'diagnostic', default:'off', type:'boolean', since:'1.1.0', reloadBehavior:'restart-required', editable:true },
  // Read during module evaluation of the entry point's FIRST import, above
  // applyOverlay() -- so an overlay write is recorded but only takes effect on
  // the next boot. 'restart-required' is the honest label (#611).
  { name:'INDEX_SERVER_ENABLE_STDERR_BRIDGE', category:'diagnostics', description:'Route server logs through MCP notifications/message instead of raw stderr. Off by default: VS Code Insiders renders no visible channel for those notifications, so enabling it there produces complete log silence.', stability:'stable', default:'off', type:'boolean', since:'1.42.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_MEMORY_MONITOR', category:'diagnostics', description:'Enable periodic memory usage sampling/logging.', stability:'diagnostic', default:'off', type:'boolean', since:'1.1.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_LOG_MUTATION', category:'diagnostics', description:'Emit mutation-specific verbose logs.', stability:'diagnostic', default:'off', type:'boolean', since:'1.1.0', reloadBehavior:'restart-required', editable:true },

  // Legacy / removed (for awareness; not parsed at runtime)

  // Multi-instance / leader-follower
  { name:'INDEX_SERVER_MODE', category:'multi-instance', description:'Instance mode: standalone (default), leader, follower, auto.', stability:'experimental', default:'standalone', type:'string', since:'1.8.5', reloadBehavior:'restart-required', editable:true, validation:{ enum:['standalone','leader','follower','auto'] } },
  { name:'INDEX_SERVER_LEADER_PORT', category:'multi-instance', description:'HTTP port for leader MCP transport (thin clients connect here).', stability:'experimental', default:'9090', type:'number', since:'1.8.5', reloadBehavior:'restart-required', editable:true, validation:{ min:1, max:65535, format:'port' } },
  { name:'INDEX_SERVER_HEARTBEAT_MS', category:'multi-instance', description:'Leader heartbeat interval (ms).', stability:'experimental', default:'5000', type:'number', since:'1.8.5', reloadBehavior:'restart-required', editable:true, validation:{ min:100, unit:'ms' } },
  { name:'INDEX_SERVER_STALE_THRESHOLD_MS', category:'multi-instance', description:'Stale leader threshold (ms) before follower promotes.', stability:'experimental', default:'15000', type:'number', since:'1.8.5', reloadBehavior:'restart-required', editable:true, validation:{ min:100, unit:'ms' } },

  // Semantic / embeddings
  { name:'INDEX_SERVER_SEMANTIC_ENABLED', category:'semantic', description:'Enable semantic search & embedding compute.', stability:'experimental', default:'off', type:'boolean', since:'1.20.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_SEMANTIC_MODEL', category:'semantic', description:'HuggingFace embedding model id (e.g. Xenova/all-MiniLM-L6-v2).', stability:'experimental', default:'(default)', type:'string', since:'1.20.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_SEMANTIC_DEVICE', category:'semantic', description:'Inference device: cpu | cuda | dml.', stability:'experimental', default:'cpu', type:'string', since:'1.20.0', reloadBehavior:'restart-required', editable:true, validation:{ enum:['cpu','cuda','dml'] } },
  { name:'INDEX_SERVER_SEMANTIC_CACHE_DIR', category:'semantic', description:'Directory for downloaded model artifacts.', stability:'experimental', default:'./data/models', type:'string', since:'1.20.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_SEMANTIC_LOCAL_ONLY', category:'semantic', description:'Disallow remote model downloads (offline mode).', stability:'experimental', default:'on', type:'boolean', since:'1.20.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_EMBEDDING_PATH', category:'semantic', description:'Path to embeddings JSON cache file.', stability:'experimental', default:'./data/embeddings.json', type:'string', since:'1.20.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_AUTO_EMBED_ON_IMPORT', category:'semantic', description:'Auto-compute embeddings after zip import / restore (when semantic enabled).', stability:'experimental', default:'on', type:'boolean', since:'1.27.3', reloadBehavior:'restart-required', editable:true },
  // #676 body chunks (design_676_body_vectors.md §10). 'reserved' until the builder and scoring slices consume them.
  { name:'INDEX_SERVER_SEMANTIC_BODY_CHUNKS', category:'semantic', description:'Embed entry bodies as token chunks and score max(summary, best chunk). Off by default: summary-only, exactly as before.', stability:'reserved', default:'off', type:'boolean', reloadBehavior:'restart-required', editable:false, readonlyReason:'reserved', readonlyDetail:'Read at startup now; takes effect when body chunks ship (#676). Set via the environment until then.' },
  { name:'INDEX_SERVER_SEMANTIC_CHUNK_TOKENS', category:'semantic', description:'Content tokens per body chunk. 254 is the default model\'s trained length minus [CLS]/[SEP]. Changing it rebuilds every chunk.', stability:'reserved', default:'254', type:'number', reloadBehavior:'restart-required', validation:{ min:16 }, editable:false, readonlyReason:'reserved', readonlyDetail:'Read at startup now; takes effect when body chunks ship (#676). Set via the environment until then.' },
  { name:'INDEX_SERVER_SEMANTIC_CHUNK_OVERLAP', category:'semantic', description:'Tokens shared by consecutive body chunks; must be less than INDEX_SERVER_SEMANTIC_CHUNK_TOKENS. Changing it rebuilds every chunk.', stability:'reserved', default:'32', type:'number', reloadBehavior:'restart-required', validation:{ min:0 }, editable:false, readonlyReason:'reserved', readonlyDetail:'Read at startup now; takes effect when body chunks ship (#676). Set via the environment until then.' },
  { name:'INDEX_SERVER_SEMANTIC_MAX_CHUNKS', category:'semantic', description:'Most body chunks per entry; the rest of a longer body is not embedded. Changing it rebuilds every chunk.', stability:'reserved', default:'32', type:'number', reloadBehavior:'restart-required', validation:{ min:1, max:MAX_CHUNK_ROWS_PER_TX }, editable:false, readonlyReason:'reserved', readonlyDetail:'Read at startup now; takes effect when body chunks ship (#676). Set via the environment until then.' },

  // Storage backend
  { name:'INDEX_SERVER_STORAGE_BACKEND', category:'storage', description:'Instruction store backend: json | sqlite. Set, it always wins. Unset (1.50.0): sqlite for a new catalog, json for an existing one, decided once per catalog and recorded under <STATE_ROOT>/data/storage-backend/. health_check shows which and why.', stability:'stable', default:'(unset: sqlite for new catalogs, json for existing)', type:'string', since:'1.25.0', reloadBehavior:'restart-required', editable:true, validation:{ enum:['json','sqlite'] } },
  { name:'INDEX_SERVER_SQLITE_PATH', category:'storage', description:'SQLite database file path; set, it always wins. Unset: the catalog\'s own database (data/catalogs/default/index.db for the state-root catalog, data/catalogs/<hash>/index.db for others; the shared pre-1.50 data/index.db only for a catalog whose entries are in it). Relative paths resolve against the state root.', stability:'stable', default:'<STATE_ROOT>/data/catalogs/<catalog>/index.db', type:'string', since:'1.25.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_SQLITE_WAL', category:'storage', description:'No effect: SQLite always uses WAL journaling (every store opens with journal_mode=WAL). Kept so existing configurations still load.', stability:'deprecated', default:'(ignored)', type:'boolean', since:'1.25.0', reloadBehavior:'restart-required', editable:false, readonlyReason:'deprecated', readonlyDetail:'WAL is always on; this setting changes nothing' },
  { name:'INDEX_SERVER_SQLITE_MIGRATE_ON_START', category:'storage', description:'Import INDEX_SERVER_DIR JSON files into an empty SQLite catalog once, on the first start; recorded as migrated_at in the DB, so it never re-imports. Use index_import after that.', stability:'stable', default:'on', type:'boolean', since:'1.25.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_UPGRADE_WITHOUT_SNAPSHOT', category:'storage', description:'Upgrade an older catalog (1.42.4 records, an older index.db schema, the one-time JSON import) even when no pre-upgrade snapshot can be written to the backups folder. Off (default): such a catalog is not upgraded; every catalog call gets a retryable refusal that names the backups folder and the reason, and health_check says the same. On: the upgrade goes on with no way back to the older version.', stability:'stable', default:'off', type:'boolean', since:'1.50.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_SQLITE_VEC_ENABLED', category:'storage', description:'Enable sqlite-vec extension for embeddings. Auto-enabled when INDEX_SERVER_STORAGE_BACKEND=sqlite; set 0 to opt out. Falls back to JSON if native extension fails.', stability:'experimental', default:'on (when backend=sqlite), off otherwise', type:'boolean', since:'1.25.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_SQLITE_VEC_PATH', category:'storage', description:'sqlite-vec embeddings database file. Relative paths resolve against the state root (1.50.0; earlier versions used <cwd>/data/embeddings.db). Not the extension binary, which is found through the sqlite-vec package.', stability:'experimental', default:'<STATE_ROOT>/data/embeddings.db', type:'string', since:'1.25.0', reloadBehavior:'restart-required', editable:true },
  // Epic #668 revision history (design §13). Capture is live since S5; the retention four since S8's scheduler.
  { name:'INDEX_SERVER_REVISION_HISTORY_ENABLED', category:'storage', description:'Capture a revision of the prior content on every content-changing write. On by default since Epic #668 S11; set 0 to stop capture (deletes no history). Editing does not erase history: the retention pass prunes it by the four INDEX_SERVER_REVISION_* policy values, and every purge path (index_remove mode:"purge", purgeArchive, pruneRevisions purgeAll) erases it from the live index on demand, on both backends, with capture on or off. Purging does not reach backups or exports.', stability:'stable', default:'on', type:'boolean', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_REVISION_MAX_PER_ENTRY', category:'storage', description:'Count floor: the newest N revisions of a live or archived entry are kept with no time limit.', stability:'stable', default:'50', type:'number', reloadBehavior:'restart-required', validation:{ min:1 }, editable:true },
  { name:'INDEX_SERVER_REVISION_RETENTION_DAYS', category:'storage', description:'Revisions outside the newest MAX_PER_ENTRY are pruned once older than this many days.', stability:'stable', default:'365', type:'number', reloadBehavior:'restart-required', validation:{ min:1 }, editable:true },
  { name:'INDEX_SERVER_REVISION_HARD_CAP_PER_ENTRY', category:'storage', description:'Per-entry revision ceiling, pruned oldest-first even inside the window. Must be >= INDEX_SERVER_REVISION_MAX_PER_ENTRY.', stability:'stable', default:'1000', type:'number', reloadBehavior:'restart-required', validation:{ min:1 }, editable:true },
  { name:'INDEX_SERVER_REVISION_CLEANUP_INTERVAL_MS', category:'storage', description:'Revision retention pass interval.', stability:'stable', default:'86400000', type:'number', reloadBehavior:'restart-required', validation:{ min:60000, max:2 ** 31 - 1, unit:'ms' }, editable:true },
  { name:'INDEX_SERVER_USAGE_SNAPSHOT_PATH', category:'storage', description:'JSON usage-counter snapshot file. For the JSON backend this file, not the instruction entries, holds accumulated usage counts. Resolves against CWD when relative — unlike the other state paths, pending its own migration.', stability:'stable', default:'./data/usage-snapshot.json', type:'string', since:'1.42.0', reloadBehavior:'dynamic', editable:true, validation:{ format:'path' } },
  { name:'INDEX_SERVER_MCP_CONFIG_ROOT', category:'storage', description:'Root directory written into generated MCP client configs. An explicit root passed to the operation wins over this.', stability:'stable', default:'(current working directory)', type:'string', since:'1.42.0', reloadBehavior:'dynamic', editable:true, validation:{ format:'path' } },
  { name:'INDEX_SERVER_MCP_BACKUP_RETAIN', category:'storage', description:'Backups retained per managed MCP client config file. Non-positive and unparseable values fall back to the default.', stability:'stable', default:'10', type:'number', since:'1.42.0', reloadBehavior:'dynamic', editable:true, validation:{ min:1 } },

  // Feedback & messaging
  { name:'INDEX_SERVER_FEEDBACK_DIR', category:'feedback', description:'Feedback storage directory.', stability:'stable', default:'./feedback', type:'string', since:'1.10.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_FEEDBACK_MAX_ENTRIES', category:'feedback', description:'Maximum retained feedback entries.', stability:'stable', default:'1000', type:'number', since:'1.10.0', reloadBehavior:'restart-required', editable:true, validation:{ min:1 } },
  { name:'INDEX_SERVER_MESSAGING_ENABLED', category:'messaging', description:'Enable inter-agent messaging subsystem (kill-switch). When 0/false, all messaging_* MCP tools, dashboard tab, and REST routes are disabled.', stability:'stable', default:'1', type:'boolean', since:'1.27.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_MESSAGING_DIR', category:'messaging', description:'Inter-agent messaging storage dir. Shared across every client. Relative values resolve against STATE_ROOT, never CWD. Must not resolve inside the instruction catalog.', stability:'experimental', default:'<STATE_ROOT>/data/messaging', type:'string', since:'1.18.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_MESSAGING_MAX', category:'messaging', description:'Max retained messages.', stability:'experimental', default:'10000', type:'number', since:'1.18.0', reloadBehavior:'restart-required', editable:true, validation:{ min:1 } },
  { name:'INDEX_SERVER_MESSAGING_SWEEP_MS', category:'messaging', description:'Messaging sweep interval (ms).', stability:'experimental', default:'60000', type:'number', since:'1.18.0', reloadBehavior:'restart-required', editable:true, validation:{ min:1000, unit:'ms' } },

  // Dashboard / TLS
  { name:'INDEX_SERVER_DASHBOARD_TLS', category:'dashboard', description:'Enable HTTPS for the admin dashboard.', stability:'stable', default:'off', type:'boolean', since:'1.20.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_DASHBOARD_TLS_CERT', category:'dashboard', description:'TLS certificate path.', stability:'stable', default:'(unset)', type:'string', since:'1.20.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_DASHBOARD_TLS_KEY', category:'dashboard', description:'TLS private key path.', stability:'stable', default:'(unset)', type:'string', since:'1.20.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_DASHBOARD_TLS_CA', category:'dashboard', description:'Optional TLS CA bundle path.', stability:'stable', default:'(unset)', type:'string', since:'1.20.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_DASHBOARD_GRAPH', category:'dashboard', description:'Enable dashboard graph rendering.', stability:'stable', default:'off', type:'boolean', since:'1.18.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_HTTP_METRICS', category:'dashboard', description:'Expose Prometheus-style HTTP metrics.', stability:'stable', default:'on', type:'boolean', since:'1.20.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_REQUEST_TIMEOUT', category:'dashboard', description:'HTTP request timeout (ms).', stability:'stable', default:'30000', type:'number', since:'1.20.0', reloadBehavior:'restart-required', editable:true, validation:{ min:0, unit:'ms' } },
  { name:'INDEX_SERVER_MAX_CONNECTIONS', category:'dashboard', description:'Max concurrent HTTP connections.', stability:'stable', default:'100', type:'number', since:'1.20.0', reloadBehavior:'restart-required', editable:true, validation:{ min:1, max:100000 } },
  { name:'INDEX_SERVER_ADMIN_API_KEY', category:'auth', description:'Bearer token for admin endpoints.', stability:'stable', default:'(unset)', type:'string', since:'1.20.0', reloadBehavior:'restart-required', editable:false, readonlyReason:'sensitive', readonlyDetail:'Secret — set via env or secret manager only' },
  { name:'INDEX_SERVER_ADMIN_MAX_SESSION_HISTORY', category:'dashboard', description:'Max retained admin session history.', stability:'stable', default:'200', type:'number', since:'1.20.0', reloadBehavior:'restart-required', editable:true, validation:{ min:1 } },
  { name:'INDEX_SERVER_BACKUPS_DIR', category:'dashboard', description:'Directory for backup zips.', stability:'stable', default:'./backups', type:'string', since:'1.20.0', reloadBehavior:'restart-required', editable:true },
  // Default corrected with #611: relative values have anchored to STATE_ROOT
  // since #577, not to CWD. The panel was still advertising the pre-#577 path,
  // which is exactly the divergence that made the thin client look in a
  // directory the leader never writes to.
  { name:'INDEX_SERVER_STATE_DIR', category:'dashboard', description:'Persistent dashboard state directory; also holds the leader lock file the thin client discovers. Relative values resolve against STATE_ROOT.', stability:'stable', default:'<STATE_ROOT>/data/state', type:'string', since:'1.20.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_LEADER_URL', category:'dashboard', description:'Explicit leader URL for the thin client (e.g. http://127.0.0.1:9090/mcp). Unset means auto-discover from the lock file in INDEX_SERVER_STATE_DIR.', stability:'experimental', default:'(unset)', type:'string', since:'1.42.0', reloadBehavior:'restart-required', editable:true, validation:{ format:'url' } },

  // Backup / mutation safety
  { name:'INDEX_SERVER_AUTO_BACKUP', category:'index', description:'Auto-create backup before risky mutations.', stability:'stable', default:'on', type:'boolean', since:'1.20.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_AUTO_BACKUP_INTERVAL_MS', category:'index', description:'Auto-backup interval ms.', stability:'stable', default:'3600000', type:'number', since:'1.20.0', reloadBehavior:'restart-required', editable:true, validation:{ min:0, unit:'ms' } },
  { name:'INDEX_SERVER_AUTO_BACKUP_MAX_COUNT', category:'index', description:'Max retained auto-backups.', stability:'stable', default:'10', type:'number', since:'1.20.0', reloadBehavior:'restart-required', editable:true, validation:{ min:0 } },
  { name:'INDEX_SERVER_AUTO_BACKUP_EMBEDDINGS_MAX_COUNT', category:'index', description:'Of the retained auto-backups, how many keep their embeddings.db snapshot (regenerable; a restore re-embeds).', stability:'stable', default:'2', type:'number', since:'1.51.0', reloadBehavior:'restart-required', editable:true, validation:{ min:0 } },
  { name:'INDEX_SERVER_AUTO_BACKUP_ALLOW_IMPLICIT_DIR', category:'index', description:'Allow auto-backup when INDEX_SERVER_BACKUPS_DIR is set but INDEX_SERVER_DIR is not (source falls back to cwd).', stability:'stable', default:'off', type:'boolean', since:'1.41.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_BACKUP_BEFORE_BULK_DELETE', category:'index', description:'Snapshot before bulk delete.', stability:'stable', default:'on', type:'boolean', since:'1.20.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_MAX_BULK_DELETE', category:'index', description:'Ids per bulk delete or purge above which `force:true` is required.', stability:'stable', default:'5', type:'number', since:'1.20.0', reloadBehavior:'restart-required', editable:true, validation:{ min:1 } },
  { name:'INDEX_SERVER_BODY_WARN_LENGTH', category:'index', description:'Warn-then-reject threshold for instruction body length.', stability:'stable', default:'50000', type:'number', since:'1.20.0', reloadBehavior:'restart-required', editable:true, validation:{ min:1, unit:'bytes' } },
  { name:'INDEX_SERVER_AUTO_SPLIT_OVERSIZED', category:'index', description:'Auto-split oversized instruction bodies on add.', stability:'experimental', default:'off', type:'boolean', since:'1.20.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_AUTO_USAGE_TRACK', category:'usage', description:'Auto-track usage for tool invocations.', stability:'stable', default:'on', type:'boolean', since:'1.20.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_USAGE_ENABLED', category:'usage', description:'Usage tracking master switch. On by default for every profile; set 0 to opt out. Takes precedence over INDEX_SERVER_FEATURES.', stability:'stable', default:'on', type:'boolean', since:'1.41.0', reloadBehavior:'restart-required', editable:true },

  // Bootstrap & seed
  { name:'INDEX_SERVER_AUTO_SEED', category:'bootstrap', description:'Auto-seed canonical bootstrap instructions on first start.', stability:'stable', default:'on', type:'boolean', since:'1.10.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_SEED_VERBOSE', category:'bootstrap', description:'Verbose seed-bootstrap logging.', stability:'diagnostic', default:'off', type:'boolean', since:'1.10.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_BOOTSTRAP_AUTOCONFIRM', category:'bootstrap', description:'Auto-confirm bootstrap (skip token prompt).', stability:'stable', default:'off', type:'boolean', since:'1.10.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_BOOTSTRAP_TOKEN_TTL_SEC', category:'bootstrap', description:'Bootstrap token TTL (seconds).', stability:'stable', default:'900', type:'number', since:'1.10.0', reloadBehavior:'restart-required', editable:true, validation:{ min:10, unit:'s' } },

  // Logging surface
  { name:'INDEX_SERVER_LOG_FILE', category:'core', description:'NDJSON log file path, or 1 for the default path; 0, false, no or off turn it off. File logging is ON by default: every runtime profile sets this to 1.', stability:'stable', default:'<STATE_ROOT>/logs/mcp-server.log (enabled on every profile)', type:'string', since:'1.0.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_LOG_LEVEL', category:'core', description:'Minimum log level: trace|debug|info|warn|error.', stability:'stable', default:'info', type:'string', since:'1.20.0', reloadBehavior:'restart-required', editable:true, validation:{ enum:['trace','debug','info','warn','error'] } },
  { name:'INDEX_SERVER_LOG_MAX_BYTES', category:'core', description:'Rotate the server log and the audit log when the active file reaches N bytes (0 = never rotate). Rotated files are <file>.1 (newest) .. <file>.N.', stability:'stable', default:'52428800 (50 MiB)', type:'number', since:'1.42.5', reloadBehavior:'restart-required', editable:false, readonlyReason:'sensitive', readonlyDetail:'Env only: it bounds how much audit history is kept, so an admin-config write must not be able to shrink it. See issue #689 and #607.', validation:{ min:0, unit:'bytes' } },
  { name:'INDEX_SERVER_LOG_MAX_FILES', category:'core', description:'Number of rotated files kept per log (server log and audit log). Older files are deleted.', stability:'stable', default:'5', type:'number', since:'1.42.5', reloadBehavior:'restart-required', editable:false, readonlyReason:'sensitive', readonlyDetail:'Env only: it bounds how much audit history is kept, so an admin-config write must not be able to shrink it. See issue #689 and #607.', validation:{ min:1 } },
  { name:'INDEX_SERVER_LOG_JSON', category:'core', description:'(Reserved) Force JSON log mode.', stability:'reserved', default:'off', type:'boolean', since:'1.0.0', reloadBehavior:'restart-required', editable:false, readonlyReason:'reserved', readonlyDetail:'Reserved for future use' },
  { name:'INDEX_SERVER_LOG_SYNC', category:'diagnostics', description:'Fsync after each log write (test determinism).', stability:'diagnostic', default:'off', type:'boolean', since:'1.0.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_LOG_PROTOCOL', category:'diagnostics', description:'Log MCP protocol frames.', stability:'diagnostic', default:'off', type:'boolean', since:'1.0.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_EVENT_BUFFER_SIZE', category:'diagnostics', description:'Capacity of in-memory WARN/ERROR ring buffer surfaced in dashboard Events panel.', stability:'stable', default:'500', type:'number', since:'1.27.3', reloadBehavior:'restart-required', editable:true, validation:{ min:1 } },
  { name:'INDEX_SERVER_EVENT_SILENT', category:'diagnostics', description:'Suppress redundant index-event logs.', stability:'diagnostic', default:'off', type:'boolean', since:'1.20.0', reloadBehavior:'restart-required', editable:true },

  // Profile / dev mode
  { name:'INDEX_SERVER_PROFILE', category:'core', description:'Runtime profile selector (default | dev | prod).', stability:'stable', default:'default', type:'string', since:'1.20.0', reloadBehavior:'restart-required', editable:true, validation:{ enum:['default','dev','prod'] } },

  // Operationally-meaningful additions surfaced by the catalog drift test.
  // #588: was offered as `stability:'stable', editable:true`, so the panel let
  // an operator type a value into a control whose only runtime effect is a
  // "no longer recognized" warning (`runtimeConfig.ts:343-345`). Kept as a
  // deprecated, non-editable row rather than deleted: an operator who already
  // has it in an mcp.json needs to see that it is inert, and a silent
  // disappearance from the panel teaches them nothing.
  { name:'INDEX_SERVER_BODY_MAX_LENGTH', category:'index', description:'DEPRECATED — no longer recognized. Setting this has no effect beyond a startup warning. The configurable limit is INDEX_SERVER_BODY_WARN_LENGTH; the hard ceiling is not configurable.', stability:'deprecated', default:'(ignored)', type:'number', since:'1.20.0', reloadBehavior:'restart-required', editable:false, readonlyReason:'deprecated', readonlyDetail:'Removed setting — use INDEX_SERVER_BODY_WARN_LENGTH' },
  { name:'INDEX_SERVER_MAX_FILES', category:'index', description:'Soft cap on number of indexed instruction files.', stability:'stable', default:'(unset)', type:'number', since:'1.20.0', reloadBehavior:'restart-required', editable:true, validation:{ min:1 } },
  { name:'INDEX_SERVER_LOAD_WARN_MS', category:'diagnostics', description:'Emit WARN if initial index load exceeds this many ms.', stability:'diagnostic', default:'(unset)', type:'number', since:'1.20.0', reloadBehavior:'restart-required', editable:true, validation:{ min:0, unit:'ms' } },
  { name:'INDEX_SERVER_AGENT_ID', category:'core', description:'Logical agent identity for audit/attestation trailers.', stability:'stable', default:'(unset)', type:'string', since:'1.20.0', reloadBehavior:'restart-required', editable:false, readonlyReason:'derived', readonlyDetail:'Assigned by launcher / runtime' },
  { name:'INDEX_SERVER_FLAGS_FILE', category:'core', description:'Path to feature-flag persistence file.', stability:'stable', default:'./flags.json', type:'string', since:'1.10.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_HEALTH_MEMORY_THRESHOLD', category:'diagnostics', description:'Heap-used fraction above which /health reports degraded. A ratio 0-1, not bytes.', stability:'diagnostic', default:'0.95', type:'number', since:'1.20.0', reloadBehavior:'restart-required', editable:true, validation:{ min:0, max:1 } },
  { name:'INDEX_SERVER_HEALTH_ERROR_THRESHOLD', category:'diagnostics', description:'Error-rate threshold for /health degraded status.', stability:'diagnostic', default:'10', type:'number', since:'1.20.0', reloadBehavior:'restart-required', editable:true, validation:{ min:0 } },
  { name:'INDEX_SERVER_HEALTH_MIN_UPTIME', category:'diagnostics', description:'Minimum uptime (s) before /health reports healthy.', stability:'diagnostic', default:'1000', type:'number', since:'1.20.0', reloadBehavior:'restart-required', editable:true, validation:{ min:0, unit:'s' } },
  { name:'INDEX_SERVER_RESOURCE_CAPACITY', category:'diagnostics', description:'In-memory resource sample buffer capacity.', stability:'diagnostic', default:'720', type:'number', since:'1.20.0', reloadBehavior:'restart-required', editable:true, validation:{ min:1 } },
  { name:'INDEX_SERVER_RESOURCE_SAMPLE_INTERVAL_MS', category:'diagnostics', description:'Resource sampler interval (ms).', stability:'diagnostic', default:'5000', type:'number', since:'1.20.0', reloadBehavior:'restart-required', editable:true, validation:{ min:100, unit:'ms' } },
  { name:'INDEX_SERVER_TOOLCALL_CHUNK_SIZE', category:'diagnostics', description:'Tool-call ring buffer chunk size.', stability:'diagnostic', default:'250', type:'number', since:'1.20.0', reloadBehavior:'restart-required', editable:true, validation:{ min:1 } },
  { name:'INDEX_SERVER_TOOLCALL_FLUSH_MS', category:'diagnostics', description:'Tool-call ring buffer flush interval (ms).', stability:'diagnostic', default:'5000', type:'number', since:'1.20.0', reloadBehavior:'restart-required', editable:true, validation:{ min:0, unit:'ms' } },
  { name:'INDEX_SERVER_TOOLCALL_COMPACT_MS', category:'diagnostics', description:'Tool-call ring buffer compaction interval (ms).', stability:'diagnostic', default:'300000', type:'number', since:'1.20.0', reloadBehavior:'restart-required', editable:true, validation:{ min:0, unit:'ms' } },
  { name:'INDEX_SERVER_TOOLCALL_APPEND_LOG', category:'diagnostics', description:'Append-only tool-call log path.', stability:'diagnostic', default:'(unset)', type:'string', since:'1.20.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_AUDIT_LOG', category:'diagnostics', description:'Audit log for instruction mutations. ON by default — an unset value means enabled, not disabled. A falsy value disables it; any other value is a path.', stability:'diagnostic', default:'<STATE_ROOT>/logs/audit.log (enabled)', type:'string', since:'1.10.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_ACTIVITY_LOG', category:'diagnostics', description:'Record semantic catalog activity (added/modified/archived/removed/signaled) and periodic catalog samples for the dashboard charts. Set 0/off to disable.', stability:'stable', default:'on', type:'boolean', since:'1.41.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_ACTIVITY_DB', category:'diagnostics', description:'SQLite database for activity events and catalog samples. Independent of INDEX_SERVER_STORAGE_BACKEND so chart history exists in both json and sqlite modes. Precedence: this, then <INDEX_SERVER_METRICS_DIR>/activity.db, then the default.', stability:'stable', default:'<STATE_ROOT>/metrics/activity.db', type:'string', since:'1.41.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_ACTIVITY_RETENTION_DAYS', category:'diagnostics', description:'Age at which activity events and catalog samples are pruned. Time-based so the chart x-range stays predictable regardless of event volume.', stability:'stable', default:'90', type:'number', since:'1.41.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_NORMALIZATION_LOG', category:'diagnostics', description:'Normalization log file path.', stability:'diagnostic', default:'(unset)', type:'string', since:'1.10.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_TRACE', category:'diagnostics', description:'Enable verbose trace logging.', stability:'diagnostic', default:'off', type:'boolean', since:'1.0.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_TIMING_JSON', category:'diagnostics', description:'Emit timing data as JSON-NDJSON.', stability:'diagnostic', default:'off', type:'boolean', since:'1.20.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_MINIMAL_DEBUG', category:'diagnostics', description:'Minimal debug surface (reduces verbosity).', stability:'diagnostic', default:'off', type:'boolean', since:'1.20.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_STRESS_MODE', category:'diagnostics', description:'Enable stress-test instrumentation.', stability:'diagnostic', default:'off', type:'boolean', since:'1.20.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_GRAPH_INCLUDE_PRIMARY_EDGES', category:'index', description:'Include primary edges in graph export.', stability:'experimental', default:'on', type:'boolean', since:'1.18.0', reloadBehavior:'restart-required', editable:true },
  { name:'INDEX_SERVER_GRAPH_LARGE_CATEGORY_CAP', category:'index', description:'Cap large-category fanout in graph export.', stability:'experimental', default:'(unset)', type:'number', since:'1.18.0', reloadBehavior:'restart-required', editable:true, validation:{ min:1 } },

  // Runtime overrides overlay (meta-flags — control the overlay layer itself; not themselves overlay-able).
  { name:'INDEX_SERVER_OVERRIDES_FILE', category:'core', description:'Path to the runtime overrides overlay JSON file (default data/runtime-overrides.json).', stability:'stable', default:'./data/runtime-overrides.json', type:'string', since:'1.29.0', reloadBehavior:'restart-required', editable:false, readonlyReason:'derived', readonlyDetail:'Pointing the dashboard at a different overlay file would be a chicken-and-egg — set via env or launcher.' },
  { name:'INDEX_SERVER_DISABLE_OVERRIDES', category:'core', description:'Kill-switch for the runtime overrides overlay (1 = ignore overlay file at boot).', stability:'stable', default:'off', type:'boolean', since:'1.29.0', reloadBehavior:'restart-required', editable:false, readonlyReason:'derived', readonlyDetail:'Cannot be set via overlay; controls whether the overlay is loaded.' },
];

// #359 H1 — register the readonly flag set with the runtime overrides layer so
// `writeOverride()` has defense-in-depth coverage even for future callers that
// bypass the admin route's validateFlagUpdate() gate. Side-effect at module
// load: by the time any consumer (admin route, CLI tool) imports this file,
// runtimeOverrides has the authoritative blocklist.
registerReadonlyFlags(FLAG_REGISTRY.filter(f => f.editable === false).map(f => f.name));

function parseValue(meta: FlagMeta): { value?:string; enabled?:boolean; parsed?:unknown; present?:boolean } {
  const raw = process.env[meta.name];
  // #359 C2 — sensitive readonly flags: never return plaintext. Emit only
  // a boolean `present` signal so the UI can render "configured /
  // not configured" without exposing the secret in HTTP logs, DevTools,
  // dashboard render state, or session-history backups.
  if (meta.sensitive === true || (meta.editable === false && meta.readonlyReason === 'sensitive')) {
    const isLifecycleCommand = meta.name.startsWith('INDEX_SERVER_HOOK_ON_');
    return { present: isLifecycleCommand ? Boolean(raw?.trim()) : raw !== undefined };
  }
  if(raw === undefined) return {};
  if(meta.type === 'boolean'){
    const enabled = getBooleanEnv(meta.name);
    return { value: raw, enabled, parsed: enabled };
  }
  if(meta.type === 'number'){
    const n = parseInt(raw,10); return { value: raw, parsed: Number.isFinite(n)? n : undefined };
  }
  return { value: raw, parsed: raw };
}

export function getFlagRegistrySnapshot(): FlagRuntime[] {
  // Compute overlay/shadow context once per snapshot.
  let overlay: Record<string, string> = {};
  try { overlay = readOverlay(); } catch { overlay = {}; }
  const shadow = shadowedEnv();
  return FLAG_REGISTRY
    .slice()
    .sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name))
    .map(m => {
      const inOverlay = Object.prototype.hasOwnProperty.call(overlay, m.name);
      const overlayShadowsEnv = inOverlay && shadow[m.name] !== undefined && shadow[m.name] !== overlay[m.name];
      return {
        ...m,
        ...parseValue(m),
        docAnchor: m.name.toLowerCase().replace(/_/g, '-'),
        overlayShadowsEnv,
      };
    });
}

registerHandler('dashboard_config', () => {
  const flags: FlagRuntime[] = getFlagRegistrySnapshot();
  return {
    generatedAt: new Date().toISOString(),
    lastRefreshed: Date.now(),
    total: flags.length,
    flags,
  };
});

export {}; // ensure module scope
