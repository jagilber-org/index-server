# ARCHITECTURE

How Index Server 1.50.0 is built: components, data flow, hashing, write safety, storage, revision history and the dashboard security model.

## High-Level Components

Professional styled architecture with color-coded components:

```mermaid
---
config:
    layout: elk
---
graph TD
    Index[(Instruction Files)] --> Loader
    Loader --> Classifier
    Classifier --> Migrator
    Migrator --> Cache[IndexContext]
    Cache --> ManifestMgr[Manifest Manager]
    ManifestMgr --> ManifestFile[(index-manifest.json)]
    Cache --> Tools[ToolHandlers]
    Tools --> Transport
    Transport --> Client
    Tools --> Governance
    Tools --> Integrity
    Tools --> Gates
    Tools --> Metrics
    Tools --> UsageTrack
    Tools --> Feedback[Feedback System]
    Tools --> AuditDispatch[Audit Dispatch]
    AuditDispatch --> LifecycleHooks[Lifecycle Hooks]
    UsageTrack --> UsageSnap[(usage-snapshot.json)]
    Feedback --> FeedbackStore[(feedback-data.json)]
    Cache --> Dashboard
    Dashboard --> DashAPI["/api/* Endpoints"]
    Dashboard --> DashWS["WebSocket"]
    
    style Index fill:#4caf50,stroke:#2e7d32,stroke-width:2px,color:#fff
    style UsageSnap fill:#4caf50,stroke:#2e7d32,stroke-width:2px,color:#fff
    style FeedbackStore fill:#4caf50,stroke:#2e7d32,stroke-width:2px,color:#fff
    style ManifestFile fill:#4caf50,stroke:#2e7d32,stroke-width:2px,color:#fff
    style Loader fill:#2196f3,stroke:#0d47a1,stroke-width:2px,color:#fff
    style Classifier fill:#2196f3,stroke:#0d47a1,stroke-width:2px,color:#fff
    style Migrator fill:#2196f3,stroke:#0d47a1,stroke-width:2px,color:#fff
    style Cache fill:#ff9800,stroke:#e65100,stroke-width:2px,color:#fff
    style Tools fill:#9c27b0,stroke:#6a1b9a,stroke-width:2px,color:#fff
    style Transport fill:#f44336,stroke:#c62828,stroke-width:2px,color:#fff
    style Client fill:#607d8b,stroke:#37474f,stroke-width:2px,color:#fff
    style Dashboard fill:#00bcd4,stroke:#006064,stroke-width:2px,color:#fff
    style Feedback fill:#e91e63,stroke:#880e4f,stroke-width:2px,color:#fff
    style AuditDispatch fill:#ff9800,stroke:#e65100,stroke-width:2px,color:#fff
    style LifecycleHooks fill:#9c27b0,stroke:#6a1b9a,stroke-width:2px,color:#fff
    style ManifestMgr fill:#ff9800,stroke:#e65100,stroke-width:2px,color:#fff
```

## Data Lifecycle

```mermaid
---
config:
    layout: elk
---
graph LR
    Files --> Validate --> Normalize --> Enrich --> Migrate --> Index --> Serve --> Track --> Persist --> Index
    Serve --> Metrics
    Serve --> GovernanceHash
    
    style Files fill:#66bb6a,stroke:#2e7d32,stroke-width:2px,color:#fff
    style Validate fill:#42a5f5,stroke:#1565c0,stroke-width:2px,color:#fff
    style Normalize fill:#42a5f5,stroke:#1565c0,stroke-width:2px,color:#fff
    style Enrich fill:#42a5f5,stroke:#1565c0,stroke-width:2px,color:#fff
    style Migrate fill:#29b6f6,stroke:#0277bd,stroke-width:2px,color:#fff
    style Index fill:#ffa726,stroke:#e65100,stroke-width:2px,color:#fff
    style Serve fill:#ab47bc,stroke:#6a1b9a,stroke-width:3px,color:#fff
    style Track fill:#26a69a,stroke:#00695c,stroke-width:2px,color:#fff
    style Persist fill:#66bb6a,stroke:#2e7d32,stroke-width:2px,color:#fff
    style Metrics fill:#ef5350,stroke:#c62828,stroke-width:2px,color:#fff
    style GovernanceHash fill:#ef5350,stroke:#c62828,stroke-width:2px,color:#fff
```

## Component Descriptions

| Component | Responsibility | Notes |
|-----------|----------------|-------|
| Catalog | Instruction entries in a SQLite database or one JSON file per entry ([Storage Abstraction Layer](#storage-abstraction-layer)) | Enriched placeholders persisted lazily (owner, review dates, schemaVersion) |
| IndexLoader | Read + schema validate + minimal defaults | Computes index hash (id:sourceHash) |
| Classification | Normalize (trim, dedupe, scope derivation), risk, priority tier | Derives semantic summary + review cadence |
| Migration | Ensure `schemaVersion` matches current constant | Rewrites file if version upgraded |
| IndexContext | Caching, mtime + signature invalidation, enrichment persistence, opportunistic materialization | Uses `.index-version` for cross‑process invalidation; in‑memory write path avoids reload race |
| Governance Projection | Deterministic subset for governance hash | Fields: id,title,version,owner,priorityTier,nextReviewDue,semanticSummarySha256,changeLogLength |
| Tool Registry | Central schemas + stable flags + dynamic listing (`meta_tools`) | Exposes machine-consumable tool metadata |
| Tool Handlers | JSON-RPC implementation (instructions/*, feedback/*, governanceHash, usage, integrity, gates, metrics) | Write tools are enabled by default and can be forced read-only with INDEX_SERVER_MUTATION=0 |
| MCP SDK Transport | Standard MCP over stdio | Emits `server/ready`, handles capabilities |
| Usage Tracking | usage_track increments with firstSeenTs + debounced persistence | On by default; `INDEX_SERVER_USAGE_ENABLED=0` turns it off |
| Feedback / Emit System | `feedback_submit` MCP tool + dashboard feedback CRUD | Persistent JSON store + feedback audit & security logging |
| Lifecycle Hooks | Post-commit operator automation dispatched from `logAudit` | Optional create/update/remove/change commands; command data is delivered through env/stdin, never shell interpolation |
| Metrics Snapshot | Aggregate per-method counts + feature counters | Lightweight in-memory aggregation |
| Integrity Verify | Recompute vs stored sourceHash | Detects tampering or stale placeholders |
| Gates Evaluate | Evaluate gating rules from `instructions/gates.json` | Summarizes pass/fail severities |
| Dashboard | Optional visualization, admin REST API & /tools.json | Enabled via CLI flags. **Not read-only**: 53 `POST`/`PUT`/`PATCH`/`DELETE` handlers across 11 route modules under `src/dashboard/server/routes/`, including instruction CRUD, archive edit, messaging and SQLite operations. 52 require `dashboardAdminAuth` (36 inline, 16 router-level) and 1 has no auth check. See [Dashboard HTTP Authentication](#dashboard-http-authentication) for the measured breakdown, what "auth" means with and without an admin key, and where the request-origin guard does and does not apply. |
| Leader Election | [EXPERIMENTAL] Port-based leader election for multi-instance deployments | See [multi_instance_design.md](multi_instance_design.md) |
| ThinClient | [EXPERIMENTAL] Stdio-to-HTTP bridge forwarding JSON-RPC to leader | Follower mode entry point |
| Optimizer | Hotset selection / ranking | Implemented: `usage_hotset` is a registered extended-tier tool returning the most-used entries |
| Revision History | Keeps the content a write replaces, with retention, restore and purge | See [Revision History](#revision-history) |
| Activity Database | Activity events and catalog-size samples for the dashboard charts | See [Activity Database](#activity-database) |

## Data Flow Summary

1. The loader reads every entry (JSON backend: `instructions/*.json`; SQLite: the `instructions` table), applies Ajv validation (draft-07) and minimal bootstrap defaults.
2. Classification normalizes + derives governance fields (version/status/owner/priorityTier/review dates/semantic summary) & risk score.
3. Migration hook updates schemaVersion if older (current schemaVersion: 10, `src/versioning/schemaVersion.ts`; see [Schema Versions](#schema-versions)).
4. index hash (id:sourceHash) and governance hash (projection set) computed.
5. Entries cached (map + sorted list); enrichment persistence pass rewrites placeholders once.
6. Tools served: diff / list / governanceHash / integrity / gates / prompt review / usage / metrics.
7. usage_track increments a sub-counter (retrieved/applied); first increment forces immediate flush; subsequent increments debounced.
8. metrics_snapshot reflects cumulative method invocation stats + feature counters.
9. gates_evaluate and integrity_verify provide governance & integrity control loops.

## Mutation Lifecycle Hooks

Lifecycle hooks provide an optional post-commit integration boundary for
instruction CRUD. Mutation handlers complete their durable write before calling
the central mutation audit point. That point classifies the event and selects an
operation-specific command plus the change command when configured.

`onChange` is **not** a catch-all for every committed mutation. Only four audit
actions — `add`, `remove`, `import`, `promote_from_repo` — classify to a
lifecycle operation; `archive`, `restore`, `archive_edit`, `purge`, `groom`,
`governanceUpdate`, `patch`, `normalize`, `enrich`, `repair`, `restore_revision` and
`prune_revisions` dispatch nothing at all. Full table in [lifecycle_hooks.md](lifecycle_hooks.md).

```mermaid
---
config:
  layout: elk
---
flowchart LR
  Handler["Mutation handler"] --> Durable["Durable instruction write"]
  Durable --> Audit["logAudit mutation dispatch point"]
  Audit --> Classify{"Committed CRUD change?"}
  Classify -->|No| End["No lifecycle hook"]
  Classify -->|Yes| Resolve["Resolve operation-specific and on-change commands"]
  Resolve --> Bound{"Below concurrency limit?"}
  Bound -->|No| Warn["WARN and drop dispatch"]
  Bound -->|Yes| Spawn["Spawn trusted operator command"]
  Spawn --> Context["Context through environment and stdin JSON"]
  Spawn --> Observe["Timeout, exit, and stderr logging"]
  Audit -.-> AuditFile[("Optional audit JSONL")]
  Spawn --> Mode{"Blocking mode?"}
  Mode -->|Off| Return["Mutation response does not wait"]
  Mode -->|On| Await["Await completion; never roll back mutation"]
```

Design invariants:

- **Off by default:** no child process is created until at least one
  `INDEX_SERVER_HOOK_ON_*` command is non-empty.
- **Single dispatch point:** committed mutation events enter through
  `logAudit(..., kind: 'mutation')`, independent of whether audit-file output is
  enabled.
- **Post-commit isolation:** hook failure, timeout, or concurrency rejection
  never changes the committed mutation result.
- **Trusted command, untrusted data:** the command comes only from operator
  configuration. Mutation context is delivered through environment variables
  and stdin JSON and is never interpolated into the command string.
- **Bounded execution:** every child has a timeout and dispatch is constrained
  by a process-wide in-flight limit.
- **At-most-once notification:** there is no durable hook queue or retry. A
  consumer requiring durable delivery must reconcile from the index and make
  its handler idempotent.
- **Server-side dashboard redaction:** the Configuration API exposes command
  presence but never command text. Authenticated operators can submit write-only
  replacements or clear a command, and no read or write response echoes it.

See [Lifecycle Hooks](lifecycle_hooks.md) for event mapping, configuration,
security boundaries, delivery semantics, dashboard behavior, and
troubleshooting.

## Write-Path Validation

Two distinct checks guard an instruction write (`src/services/indexContext.ts`,
`writeEntry` and `writeEntryAsync`). They have **different strengths**, and the
difference matters to callers (neither was documented anywhere).

| Check | When | On failure |
|---|---|---|
| Pre-write loader-schema validation | Before the file is written, against the *same* JSON schema the loader uses at reload time | **Throws.** The write does not happen; the error carries `validationErrors` and `isInstructionValidation`. |
| Post-write read-back | After the write, re-reads the file from disk and re-validates it | **Logs a warning only.** The call still returns success. |

The asymmetry is the point: the pre-write check is a guarantee, the read-back is
an alarm. A caller that gets a successful `index_add` has been told the record
passed the loader schema *before* the write, not that the bytes on disk were
verified afterwards.

Two further limits, both easy to misread:

- **The read-back is skipped entirely when a storage backend is active.** Both
  functions guard it with `if (!store)`, so the SQLite path has no post-write
  read-back at all — only the JSON-file path does.
- A read-back failure produces a `[writeEntry] Post-write validation FAILED`
  warning in the log. Nothing surfaces it through the MCP response, so it is
  invisible to an agent that only reads tool results. If you are diagnosing an
  entry that will not reload, grep the log for that string.

## Hashing & Integrity Layers

| Layer | Purpose | Input | Output |
|-------|---------|-------|--------|
| sourceHash | Per-entry body immutability check | Trimmed body | sha256 hex (64) |
| index hash | Fast structural change detection | Sorted `id:sourceHash` list | sha256 hex |
| governance hash | Governance metadata drift detection | Sorted governance projections | sha256 hex |
| integrity_verify | Detect body tamper vs stored sourceHash | Recompute each entry | Issues list |

```mermaid
---
config:
    layout: elk
---
graph TD
    subgraph Hashing Layers
        SH["sourceHash<br/>per-entry body SHA-256"]
        CH["index hash<br/>sorted id:sourceHash list SHA-256"]
        GH["governance hash<br/>sorted governance projections SHA-256"]
        IV["integrity_verify<br/>recompute vs stored sourceHash"]
    end

    Entry["Instruction Entry"] --> SH
    SH --> CH
    SH --> IV
    Entry --> GP["Governance Projection<br/>(id, title, version, owner,<br/>priorityTier, nextReviewDue,<br/>semanticSummarySha256,<br/>changeLogLength)"]
    GP --> GH

    CH --> DriftDetect["Structural Drift Detection"]
    GH --> MetaDrift["Metadata Drift Detection"]
    IV --> TamperAlert["Tamper / Stale Alert"]

    style SH fill:#42a5f5,stroke:#1565c0,stroke-width:2px,color:#fff
    style CH fill:#66bb6a,stroke:#2e7d32,stroke-width:2px,color:#fff
    style GH fill:#ffa726,stroke:#e65100,stroke-width:2px,color:#fff
    style IV fill:#ef5350,stroke:#c62828,stroke-width:2px,color:#fff
    style GP fill:#ab47bc,stroke:#6a1b9a,stroke-width:2px,color:#fff
```

`governanceHash` ignores body churn; use with index hash for layered drift diagnostics.

## Diff Evolution

Current: structured incremental diff (added / updated / removed) when client supplies hash + known set.

Future: extend to include governance-only delta classification and optional streaming for very large Indexs.

## Prompt Governance

`prompt_review` reads its patterns from `docs/PROMPT-CRITERIA.json`, looked up in the working
directory and then relative to the installed package:

- Pattern rules (regex) produce issues on match (policy violations).
- MustContain rules produce issues on absence (missing required guidance).

Results summarize counts, highest severity enabling fast gating flows. When no criteria file is
found, the server logs `[promptReviewService] WARN: Could not locate PROMPT-CRITERIA.json ...`
once and `prompt_review` reports no issues for any prompt.


## Error Handling Philosophy

- Loader isolates schema & logical validation errors per file; faulty files skipped with error list preserved.
- Handlers return `{ notFound:true }` patterns over errors for absence cases.
- JSON-RPC errors standardized (-32601 unknown method, -32602 validation, -32603 internal).
- `index_add` shape failures embed authoritative input schema (schema‑aided remediation) when id / body / entry wrapper gaps detected (1.1.0+).

## Security & Governance

- Mutations are enabled by default; use `INDEX_SERVER_MUTATION=0` when you need an explicit read-only runtime.
- Feature counters via `INDEX_SERVER_FEATURES`, reported by `feature_status`. Usage tracking has its own switch, `INDEX_SERVER_USAGE_ENABLED` (on by default).
- Governance projection enables reproducible policy diffing; hash reproducibility flag `GOV_HASH_TRAILING_NEWLINE` optional.
- Prompt review and search regexes are screened to avoid catastrophic patterns; search also caps explicit regex patterns at 200 characters.
- Integrity verification & diff support tamper detection.

### Dashboard HTTP Authentication

Measured at `main` 2d8e944. Line references are to that commit. To re-measure:

```bash
# Mutating handlers per route module (53 total, 11 modules)
grep -rcE "router\.(post|put|patch|delete)\(" src/dashboard/server/routes/ | grep -v ':0$'
# Of those, handlers that name dashboardAdminAuth inline (36)
grep -rhE "router\.(post|put|patch|delete)\(" src/dashboard/server/routes/ | grep -c dashboardAdminAuth
# Router-level auth (admin.routes.ts:34, synthetic.routes.ts:16)
grep -rnE "router\.use\(" src/dashboard/server/routes/
```

The `router\.` anchor matters. A looser `\.delete\(` pattern also counts four `Map.delete()` calls in `api.instructions.routes.ts:280-293`, which are not handlers.

| Coverage | Handlers | Modules |
|----------|---------:|---------|
| Inline `dashboardAdminAuth` | 36 | `admin.feedback` 4, `alerts` 2, `embeddings` 2, `instructions` 7, `knowledge` 1, `messaging` 6, `sqlite` 13, `tools` 1 |
| Router-level `dashboardAdminAuth` | 16 | `admin` 15 (`router.use` at `admin.routes.ts:34`), `synthetic` 1 (`synthetic.routes.ts:16`) |
| None | 1 | `POST /api/system/reveal-path` (`status.routes.ts:225`) |

**What `dashboardAdminAuth` checks** (`routes/adminAuth.ts:21-42`):

- **No `INDEX_SERVER_ADMIN_API_KEY` (the default):** the request passes if its socket address is loopback, and is refused with 403 otherwise (`adminAuth.ts:23-30`). A browser on the same machine also connects from a loopback socket, so this check alone cannot tell the dashboard UI from a hostile page. The request-origin guard (below) is what draws that line.
- **Key set:** `Authorization: Bearer <key>` is required (constant-time compare), and anything else gets 401 (`adminAuth.ts:33-41`).

**Router-level reach.** `router.use(dashboardAdminAuth)` at `admin.routes.ts:34` has no path prefix, and the admin router is mounted at the root of the `/api` router (`ApiRoutes.ts:194`). The check therefore runs for every `/api` request that reaches the admin router. That includes every route in the modules mounted after it (`ApiRoutes.ts:195-221`), GETs included. Modules mounted ahead of it (`status` at `ApiRoutes.ts:192`, `metrics` at `:193`) are outside its reach. Measured with an admin key set, using a throwaway probe against the real `createApiRoutes()`:

| Request (no `Authorization`) | Status |
|------------------------------|-------:|
| `GET /api/status` | 200 |
| `GET /api/instructions` | 401 (200 with the bearer key) |
| `GET /api/graph/mermaid` | 401 |
| `POST /api/system/reveal-path` `{"key":"bogus"}` | 400, so the handler ran |

**The unauthenticated handler.** `POST /api/system/reveal-path` opens a folder in the OS file manager on the server host. It accepts only the keys `instructions`, `sqlite` and `backups`, and it resolves the actual path from runtime config (`status.routes.ts:230-235`), so the client never supplies a path. Its comment says it is "loopback-only by virtue of the dashboard binding to 127.0.0.1" (`status.routes.ts:223`). That holds only while the dashboard is bound to loopback. Any client that passes the request-origin guard can call it.

**Request-origin guard.** `createRequestOriginGuard()` is the first middleware on the dashboard app (`DashboardServer.ts:192`), and the same check runs on the WebSocket upgrade (`WebSocketManager.ts:152`). It applies two checks, in order:

1. **Every method:** the `Host` hostname must be a loopback name, an IP literal, the bind host, or a name listed in `INDEX_SERVER_DASHBOARD_ALLOWED_HOSTS` (`requestOriginGuard.ts:95-104`). This refuses DNS-rebound hostnames.
2. **State-changing methods:** the request needs a same-origin `Origin` (`null` is refused) or a same-origin `Referer`. If it sends neither, it needs the `x-index-server` header or an `Authorization` header (`requestOriginGuard.ts:149-175`; header name at `:43`). This refuses cross-site requests (CSRF).

**Leader transport.** In `INDEX_SERVER_MODE=leader` or `auto` (EXPERIMENTAL, off by default), the leader serves `POST /mcp/rpc` from its own express app. That app mounts the same request-origin guard ahead of its routes (`src/server/multiInstanceStartup.ts:27-29`), then `mcpTransportAuth`, which admits a loopback socket when no admin key is set and requires the bearer key when one is. In the default `standalone` mode that listener is never started: `createMcpTransportRoutes(` has one call site, `multiInstanceStartup.ts:29`.

### Path Traversal Defense

Dashboard HTTP endpoints sanitize instruction identifiers via the `safeName()` utility in `instructions.routes.ts`:

1. Regex strips non-alphanumeric characters (except hyphens and underscores)
2. `path.normalize()` collapses any `../` sequences
3. `path.resolve()` comparison verifies the resolved path stays within the instructions directory

This defense-in-depth approach prevents directory traversal even if the regex is bypassed.

### ensureLoaded Middleware

The `ensureLoadedMiddleware` (mounted in `ApiRoutes.ts`) calls `ensureLoaded()` once per HTTP request and stores the result in `res.locals.indexState`. This eliminates redundant per-handler filesystem checks (N × `fs.existsSync`/`statSync`/`readFileSync` reduced to 1 per request).

## Observability

- `metrics_snapshot` returns per-method counts, feature counters, env feature list.
- Optional verbose logging to stderr (`INDEX_SERVER_VERBOSE_LOGGING`).
- Structured tracing (1.1.2+): each line `[trace:category[:sub]] { json }` persisted to rotating JSONL (env controlled categories via `INDEX_SERVER_TRACE_CATEGORIES`).
- Future: latency buckets & richer trace event taxonomy.

## Scaling Notes

- Single process in-memory suitable through O(10k) entries (<50ms list/search target P95).
- Potential future: shard by id prefix, or memory-map large Indexs.
- Governance hash projection size is linear, but cheap (small JSON per entry).

## Caching & Invalidation

- Directory meta signature (file name + mtime + size) + latest mtime used to detect changes.
- `.index-version` file touched on each mutation for robust cross-process invalidation.
- `INDEX_SERVER_ALWAYS_RELOAD=1` disables caching (test/debug determinism).
- Enrichment persistence rewrites placeholder fields once; subsequent loads stable.

## Write Confirmation and Read-Only Mode

Three gates decide whether a write may run. They are checked before any handler touches the
catalog, and a refused write writes nothing.

| Gate | Trigger | Result through `index_dispatch` |
|------|---------|--------------------------------|
| Read-only runtime | `INDEX_SERVER_MUTATION=0` | `{ "error": "mutation_blocked", "reason": "mutation_disabled" }`; a direct write tool fails with `-32601`; every non-GET dashboard `/api` route returns `403 mutation_disabled` |
| Reference mode | `INDEX_SERVER_REFERENCE_MODE=1` | `reason: "reference_mode_read_only"` |
| First-write confirmation | The catalog holds only the bootstrap seed entries and writes have not been confirmed | `reason: "bootstrap_confirmation_required"`; confirmed once with `index_dispatch` `bootstrapRequest`, then `bootstrapConfirm` with the token (the extended `bootstrap` tool does the same). The token is returned to the agent, so this is a prompt for the agent to ask its user, not a lock |

First-write confirmation ends by itself once the catalog holds any non-seed entry
(`src/services/bootstrapGating.ts`, `shouldRequireConfirmation`).

Reference mode and first-write confirmation apply to the 17 tools in `CATALOG_WRITE_TOOLS`
(`src/services/mutationGate.ts`) on every route: stdio, `POST /mcp/rpc`, the dashboard tool
bridge and `index_dispatch`. Usage tracking, feedback and messaging are not catalog writes and
stay available in reference mode; `INDEX_SERVER_MUTATION=0` refuses them too.

Under `INDEX_SERVER_MUTATION=0` the server also skips its own background writes: no schema
migration, no auto-backup, no revision retention pass, no saved usage counters or embeddings.
Logs, the audit log and the metrics directory are still written.

| Env Var | Purpose |
|---------|---------|
| INDEX_SERVER_MUTATION | `0` makes the runtime read-only |
| INDEX_SERVER_REFERENCE_MODE | `1` serves a read-only reference catalog |
| INDEX_SERVER_USAGE_ENABLED | Usage tracking (default on) |
| INDEX_SERVER_FEATURES | Extra feature counters (`window,hotness,drift,risk`) |
| INDEX_SERVER_VERBOSE_LOGGING | Verbose diagnostic logging |
| GOV_HASH_TRAILING_NEWLINE=1 | Optional governance hash newline sentinel |


## Usage Persistence Flow

1. usage_track resolves a usage *kind* (retrieved vs applied) from the action/signal, sets firstSeenTs if absent, updates lastUsedAt, and increments the matching sub-counter (`retrievedCount` or `appliedCount`). `usageCount` is the derived total `retrievedCount + appliedCount`. It was deprecated earlier and marked "kept one minor version"; that window closed many minors ago and it is still emitted, so treat it as **deprecated but indefinitely retained** rather than about to be removed. Removing it is a breaking change for any consumer reading the field and needs its own issue, not a quiet drop. Signal-only calls (e.g. `signal:'helpful'`) record the signal without incrementing either counter.
   Impressions are a third, separate counter (`impressionCount`, column `usage.impression_count`): the search/query auto-track records them, and they move nothing else (not `usageCount`, `lastUsedAt`, `lastAction` or a signal). They are kept in the usage records only, never on the instruction entry. The column is added to an existing `usage` table on a read-write open; pre-existing rows keep their counters and read `impression_count` NULL, because their `retrievedCount` already mixes impressions with retrievals (legacy) and cannot be split. A read-only open does not add the column and reads a table from before 1.50.0 as before.
2. First usage forces immediate flush to `data/usage-snapshot.json`.
3. Subsequent usages debounced (500ms) unless process exits (beforeExit/SIGINT/SIGTERM flush).
4. On startup, snapshot merged into in-memory entries.

## Governance & Migration

- Governance projection & `index_governanceHash` enable metadata-only drift detection.
- Schema version constant centralizes on-disk version; migration hook rewrites outdated files.
- [migration.md](migration.md) covers upgrading, rollback and verification.

## Storage Abstraction Layer

The storage layer is decoupled behind the `IInstructionStore` interface, allowing pluggable backends selected at startup via the factory pattern.

```mermaid
---
config:
    layout: elk
---
graph TD
    Factory["createStore()"] -->|backend=json| JsonFS["JsonFileStore"]
    Factory -->|backend=sqlite| SqliteS["SqliteStore"]
    JsonFS --> IStore["IInstructionStore"]
    SqliteS --> IStore
    IStore --> IndexCtx["IndexContext"]
    SqliteS --> FTS5["FTS5 Full-Text Search"]
    SqliteS --> MsgStore["SqliteMessageStore"]
    SqliteS --> UsageStore["SqliteUsageStore"]
    MigEngine["Migration Engine"] --> JsonFS
    MigEngine --> SqliteS

    style Factory fill:#ff9800,stroke:#e65100,stroke-width:2px,color:#fff
    style JsonFS fill:#4caf50,stroke:#2e7d32,stroke-width:2px,color:#fff
    style SqliteS fill:#2196f3,stroke:#0d47a1,stroke-width:2px,color:#fff
    style IStore fill:#9c27b0,stroke:#6a1b9a,stroke-width:2px,color:#fff
    style FTS5 fill:#00bcd4,stroke:#006064,stroke-width:2px,color:#fff
    style MsgStore fill:#e91e63,stroke:#880e4f,stroke-width:2px,color:#fff
    style UsageStore fill:#e91e63,stroke:#880e4f,stroke-width:2px,color:#fff
    style MigEngine fill:#ffa726,stroke:#e65100,stroke-width:2px,color:#fff
```

### IInstructionStore Interface

All storage backends implement `IInstructionStore` (`src/services/storage/types.ts`):

| Method | Purpose |
|--------|---------|
| `load(): LoadResult` | Read all entries, compute hash, collect errors/diagnostics |
| `close(): void` | Release resources (DB connections, file handles) |
| `get(id): InstructionEntry \| null` | Retrieve single entry by ID |
| `write(entry): void` | Atomic insert or update |
| `remove(id): void` | Idempotent deletion |
| `list(opts?): InstructionEntry[]` | List entries with optional category/content-type filter |
| `query(opts): InstructionEntry[]` | Multi-filter query with pagination |
| `listScoped(opts): InstructionEntry[]` | Scoped listing (workspace/audience) |
| `search(opts): SearchResult[]` | Keyword search with relevance scoring |
| `categories(): Map<string, number>` | Category names → entry counts |
| `computeHash(): string` | Deterministic SHA-256 over governance projections |
| `count(): number` | Total entry count |

### JsonFileStore

File-per-instruction backend (`src/services/storage/jsonFileStore.ts`). Each instruction is stored as `{id}.json` in the catalog directory (`INDEX_SERVER_DIR`; unset, an existing `<cwd>/instructions` with entries, else `<STATE_ROOT>/instructions`). Existing JSON catalogs stay on this backend unless the variable says otherwise.

- **Atomic writes**: Temp-file + rename pattern prevents partial writes
- **In-memory cache**: `Map<string, InstructionEntry>` populated on first `load()`
- **No external dependencies**: Uses Node.js built-in `fs` and `crypto`
- **Deduplication**: Last-write-wins on duplicate IDs across files
- **UTF-8 BOM handling**: Gracefully strips BOM when parsing

### SqliteStore

Single-file SQLite backend (`src/services/storage/sqliteStore.ts`). Stable, and the default for new catalogs since 1.50.0. Uses the built-in `node:sqlite` `DatabaseSync` API, present in every Node version in the package `engines` range. Each catalog has its own database by default (`<STATE_ROOT>/data/catalogs/default/index.db` for the state-root catalog, `data/catalogs/<hash>/index.db` for others; `data/index.db` is the shared pre-1.50 database); the store factory creates its folder on the first writable open.

- **WAL mode**: Write-Ahead Logging for concurrent read performance (`PRAGMA journal_mode=WAL`)
- **Pragmas**: `busy_timeout=5000`, `synchronous=NORMAL`, `foreign_keys=ON`
- **Schema**: DDL and pragmas defined in `src/services/storage/sqliteSchema.ts`
- **Indexes**: Columns indexed on `content_type`, `status`, `priority`, `priority_tier`, `audience`
- **Atomic upserts**: Uses `INSERT OR REPLACE` for write operations

### FTS5 Full-Text Search (SQLite-only)

When using the SQLite backend, full-text search is powered by FTS5 virtual tables:

- **Indexed columns**: `id`, `title`, `body`, `categories`
- **Content sync**: Database triggers keep FTS5 table in sync with the `instructions` table on INSERT/UPDATE/DELETE
- **BM25 ranking**: Custom column weights — title (10.0), body (5.0), categories (1.0)
- **Fallback**: If FTS5 is unavailable, reverts to in-memory keyword scan (same as JsonFileStore)
- **Access**: Via `SqliteStore.searchFts(opts)` method

### SqliteMessageStore

Persistent message storage (`src/services/storage/sqliteMessageStore.ts`) using the shared SQLite database.

- **Threading**: Hierarchical conversations via `parentId`
- **Lifecycle**: TTL, persistent flag, ACK tracking with deadlines
- **Read receipts**: Per-reader tracking via `readBy` column
- **Indexes**: On `channel`, `sender`, `parent_id`, `created_at`

### SqliteUsageStore

Usage tracking persistence (`src/services/storage/sqliteUsageStore.ts`) using the shared SQLite database.

- **Atomic increment**: SQL `usage_count + 1` with metadata capture
- **Signals**: Tracks `lastAction`, `lastSignal`, `lastComment` per instruction
- **Timestamps**: `firstSeenTs` and `lastUsedAt` for lifecycle tracking
- **Snapshot export**: Bulk `snapshot()` for analytics and dashboard display

### Migration Engine

Bidirectional migration between backends (`src/services/storage/migrationEngine.ts`):

| Function | Direction | Purpose |
|----------|-----------|---------|
| `migrateJsonToSqlite(jsonDir, dbPath, opts?)` | JSON → SQLite | Import file-per-instruction into SQLite database |
| `migrateSqliteToJson(dbPath, jsonDir, opts?)` | SQLite → JSON | Export active and archived entries, history and usage to JSON files. Archived entries go straight to `.archive/`. Refuses a target that holds ids the export does not contain (governance seed files excepted); never deletes. A usage-table read failure is an `errors` row with id `(usage)`. Shipped as `index-server --storage-export-json <dir>` (`src/server/storageCli.ts`). |

- **Idempotent**: Uses `INSERT OR REPLACE`; safe to re-run
- **Progress callback**: Optional `onProgress(current, total)` for UI feedback
- **Error collection**: Returns per-entry error details without aborting the batch
- **Auto-migrate**: When `INDEX_SERVER_SQLITE_MIGRATE_ON_START=1` (default) and the backend is `sqlite`, JSON instructions are imported into an empty database once, on the first start, and `migrated_at` is recorded so they are never re-imported

### Factory Pattern

Backend selection (`src/services/storage/factory.ts`):

```
createStore(backend?, dir?, sqlitePath?) → IInstructionStore
createEmbeddingStore(backend?, embeddingPath?) → IEmbeddingStore
```

Resolution priority:
1. Function parameter (programmatic override)
2. `config.storage.backend`, which is:
   1. `INDEX_SERVER_STORAGE_BACKEND` when set (never recorded);
   2. else this catalog's record in `<STATE_ROOT>/data/storage-backend/catalog-<hash>.json`;
   3. else decided from where the user's entries are (seed files never count): this catalog's own database, then the catalog folder, then the shared pre-1.50 `data/index.db`; nothing anywhere is a new `sqlite` catalog. A record whose place holds nothing while the other place holds entries yields to the entries, with a warning.

   `src/config/storageBackendChoice.ts` reads only, memoized per process; `src/server/storageBackendStartup.ts` writes the record (backend and database) once at startup, before seeding, atomically and exclusively (a later process adopts the first record verbatim), and logs one `[storage] backend=…` line. `health_check.storage`, `/api/status` and the dashboard header report the same `backend`, `source`, `reason`, `sqlitePath` and any `warning`. Every consumer (store, dashboard, backup, revisions, groom, search) reads `getRuntimeConfig().storage.backend`, so they cannot disagree.

### Embedding Store Abstraction

Instruction embeddings (for semantic search) are stored behind the `IEmbeddingStore` interface, decoupled from instruction storage:

```mermaid
---
config:
    layout: elk
---
graph TD
    EmbFactory["createEmbeddingStore()"] -->|vec disabled or json backend| JsonEmb["JsonEmbeddingStore"]
    EmbFactory -->|vec enabled + sqlite backend| SqliteEmb["SqliteEmbeddingStore"]
    JsonEmb --> IEmb["IEmbeddingStore"]
    SqliteEmb --> IEmb
    IEmb --> EmbService["EmbeddingService"]
    SqliteEmb --> Vec0["vec0 Virtual Table (KNN)"]

    style EmbFactory fill:#ff9800,stroke:#e65100,stroke-width:2px,color:#fff
    style JsonEmb fill:#4caf50,stroke:#2e7d32,stroke-width:2px,color:#fff
    style SqliteEmb fill:#2196f3,stroke:#0d47a1,stroke-width:2px,color:#fff
    style IEmb fill:#9c27b0,stroke:#6a1b9a,stroke-width:2px,color:#fff
    style Vec0 fill:#00bcd4,stroke:#006064,stroke-width:2px,color:#fff
    style EmbService fill:#e91e63,stroke:#880e4f,stroke-width:2px,color:#fff
```

#### IEmbeddingStore Interface

All embedding backends implement `IEmbeddingStore` (`src/services/storage/types.ts`):

| Method | Purpose |
|--------|---------|
| `load(): EmbeddingData` | Load all embeddings and metadata |
| `save(data): void` | Persist embeddings (transactional for SQLite) |
| `search(query, k): SearchResult[]` | KNN vector similarity search |
| `close(): void` | Release resources |

#### JsonEmbeddingStore (Default)

File-based embedding storage (`src/services/storage/jsonEmbeddingStore.ts`). Stores all embeddings in a single JSON file (default `data/embeddings.json`).

- **Brute-force cosine similarity** search (adequate for small-to-medium indexes)
- **No native dependencies** — pure JavaScript
- **Automatic fallback** — used when sqlite-vec is unavailable or disabled

#### SqliteEmbeddingStore (Experimental)

sqlite-vec backed embedding storage (`src/services/storage/sqliteEmbeddingStore.ts`). Uses a `vec0` virtual table for native KNN search.

- **Native KNN search** via sqlite-vec extension
- **Separate database** — uses `data/embeddings.db` (not shared with instruction store)
- **Configurable dimensions** — default 384 (MiniLM-L6-v2)
- **Transaction-based save** — rollback on error
- **Requires** Node.js ≥ 22.13.0 + `sqlite-vec` npm package
- **Config**: `INDEX_SERVER_SQLITE_VEC_ENABLED=1` (auto-enabled when `INDEX_SERVER_STORAGE_BACKEND=sqlite`; set `=0` to opt out)

#### Embedding Device Probe

`resolveDevice()` (`src/services/embeddingService.ts`) probes ONNX Runtime for available compute backends with an injectable fallback chain:

1. Try requested backend (e.g., `cuda`)
2. Fall back to `dml` (DirectML on Windows)
3. Fall back to `cpu` (always available)
4. Log warnings when falling back from a requested backend

#### Model Readiness Check

`checkModelReadiness()` (`src/services/embeddingService.ts`) validates that the embedding model is available in the local HuggingFace cache before first use. When `INDEX_SERVER_SEMANTIC_LOCAL_ONLY=true` (default), warns users if the model is missing and provides remediation steps.

### Backend Comparison

| Feature | JsonFileStore | SqliteStore |
|---------|---------------|-------------|
| Storage format | Individual `.json` files | Single `.db` file (+ WAL/SHM) |
| Node.js requirement | 22.22.2+, 24.15.0+ or 26+ (package `engines`) | ≥ 22.5.0 (`node:sqlite`) |
| Full-text search | In-memory keyword scan | FTS5 with BM25 ranking |
| Write atomicity | Temp-file rename | SQLite transactions |
| Concurrency | File-level locking | WAL mode (readers don't block writers) |
| Message/usage stores | JSON file-based | Integrated SQLite tables |
| Embedding storage | JSON file (cosine similarity) | sqlite-vec `vec0` KNN (opt-in, ≥ 22.13.0) |
| Best for | Development, small indexes | Production, large indexes |

## Related Documents

- Tools: `docs/tools.md`
- Migration & Verification: `docs/migration.md`
- Versioning Policy: `docs/versioning.md`
- Prompt Criteria: `docs/PROMPT-CRITERIA.json`
- Revision History operations: `docs/revision_history.md`
- Multi-Instance Design: `docs/multi_instance_design.md`
- Change Log: `CHANGELOG.md`

## Archive Lifecycle

Instruction records have a first-class **archive lifecycle** that decouples
*"retire from the active surface"* from *"permanent deletion"*. Retirement
paths (`index_groom` deprecated/duplicate cleanup, `index_remove`) move
entries to an archive store that preserves payload, provenance, and audit
context with a reversible `restore` path. Permanent deletion is reserved for
the explicit `purge` semantics and is gated by the existing bulk-delete
safeguards.


### Lifecycle State Machine

```text
draft → review → approved → deprecated → archived → purged
                                ↑           ↓
                                └── restore ┘
```

- `archived` is reversible via `index_restore` (dispatcher action `restore`)
  unless the entry has `restoreEligible: false`.
- `purged` is terminal — `index_purgeArchive` (or `index_groom`
  `mode.purgeArchive`) destroys the archived record and its provenance.
- `deprecated` remains discoverable in active queries; `archived` does not.

### Storage Segregation

The archive surface is segregated from the active surface in both backends:

| Backend  | Active                         | Archive                              |
|----------|--------------------------------|--------------------------------------|
| JSON     | `<instructionsDir>/<id>.json`  | `<instructionsDir>/.archive/<id>.json` |
| SQLite   | `instructions` table           | `instructions_archive` table         |

The leading-dot `.archive/` directory is skipped by the JSON loader's
dot-directory convention so archived entries cannot leak into the active
index by mistake. The SQLite `instructions_archive` table has **no FTS5
projection** by contract — semantic and full-text search are active-only.

### `IInstructionStore` Archive Surface

The storage interface gained seven archive methods, implemented by both
`JsonFileStore` and `SqliteStore` with parity verified by the archive
contract suite:

```ts
interface IInstructionStore {
  // ...existing active-surface methods...
  archive(id: string, meta?: ArchiveMeta): InstructionEntry;
  restore(id: string, mode: RestoreMode): InstructionEntry;
  purge(id: string): void;
  getArchived(id: string): InstructionEntry | null;
  listArchived(opts?: ListArchivedOptions): InstructionEntry[];
  computeArchiveHash(): string;
  hasArchived(id: string): boolean;
}
```

Archive-store mutations are atomic with the matching active-store mutation
(SQLite: single transaction; JSON: atomic rename of two files inside a
backup window).

### IndexContext + Embedding Eviction

`IndexContext` exposes `archiveEntry`, `restoreEntry`, `purgeEntry`,
`getArchivedEntry`, `listArchivedEntries`, and
`computeActiveAndArchiveHashes` as the canonical accessors for handlers.
None of them notifies the embedding store; vectors stay coherent with
the active surface by construction:

- Semantic search scores only active entries, so an archived or purged id
  never surfaces even while its vector is still on disk.
- The next `getInstructionEmbeddings` pass prunes vectors for ids that left
  the active set and rewrites the store, so it cannot grow past the active set.
- Each vector is keyed on `sha256(derivationVersion + embedded text)`, so a
  restored or metadata-patched entry is re-embedded exactly when its
  title/semanticSummary changed, and never otherwise.

### Active vs Archive Query Surface

All read dispatcher actions (`list`, `query`, `search`, `categories`, `get`,
`export`, `diff`) operate on the active surface by default. Two flags
broaden the scope:

- `includeArchived: true` → result set is `active ∪ archive`.
- `onlyArchived: true`    → result set is archive only.

Archive-only reads with full archive metadata projection are served by the
dedicated `listArchived` / `getArchived` actions (see `docs/tools.md`).

### Audit Actions

Archive lifecycle operations emit dedicated audit actions (centralized in
`src/services/auditActions.ts`):

| Action                          | When                                                          |
|---------------------------------|---------------------------------------------------------------|
| `archive`                       | Entry archived (any source)                                   |
| `restore`                       | Archived entry restored to active                             |
| `archive_edit`                  | Archived entry edited in place without a restore round-trip (dashboard `PUT /api/instructions_archived/:name`) |
| `purge`                         | Archived entry permanently deleted                            |
| `purge_blocked`                 | Bootstrap mutation gate or bulk limit denied a purge attempt  |
| `purge_backup`                  | Pre-purge zip backup of `instructionsDir` succeeded           |
| `purge_backup_failed`           | Pre-purge backup failed; purge aborted                        |
| `remove_default_change_warning` | `index_remove` invoked without explicit `mode` (transition)   |

### Schema Version Bump (v6 → v7)

The instruction record schema introduces the new archive metadata fields
(`archivedBy`, `archiveReason`, `archiveSource`, `restoreEligible`;
`archivedAt` was already present). The loader is **lax-accept** on v6/v7 —
older records are accepted as-is — and the writer promotes records to v7 on
the next write (no big-bang migration; promotion is opportunistic).

## Structured Links (schema v7 → v8)

Schema v8 adds an optional `links` array to instruction entries, enabling
machine-readable cross-references between instructions. Each link has a
required `target` (instruction ID), an optional `rel` (relationship type:
`related`, `prerequisite`, `sequel`, `part-of`, `see-also`; default `related`),
and an optional `label` (max 120 chars). Max 25 links per entry.

Links are stored one-way on the source entry. Inverse edges are materialized
at query time by graph export — they are never persisted. The existing
`deprecatedBy`/`supersedes` fields remain as separate first-class fields and
are not migrated into `links`.

The v7-to-v8 migration is a no-op: `links` is optional and absent on legacy
records (semantically equivalent to `[]`). First write promotes
`schemaVersion` to `'8'`.

Write-time validation on `index_add` and `index_import`:

- Self-referencing links (`target` = own `id`) are rejected.
- Duplicate links (same `target` + same `rel`) are deduplicated silently.
- Dead-link detection: if a `target` does not exist, a **warning** is emitted
  (not a rejection).
- Cycle detection for ordered rels (`prerequisite`, `sequel`, `part-of`):
  cycles are rejected with the cycle path in the error.

Graph export emits a `link` edge type from each entry's `links` array. In
enriched mode, inverse edges per the relationship type semantics are also
emitted (with `inverse: true` metadata).

`index_groom` auto-cleans dangling links whose targets no longer exist in the
active index.

## Schema Versions

| What | Version in 1.50.0 | Defined in |
|------|-------------------|------------|
| Instruction record (`schemaVersion` on each entry) | `10` (adds `contentRevision`) | `src/versioning/schemaVersion.ts`, `schemas/instruction.schema.json` (accepts 6 to 10) |
| SQLite catalog database (`index.db`) | `5` (1.42.4 used `3`) | `src/services/storage/sqliteSchema.ts` |
| SQLite embedding store (`embeddings.db`) | `2` | `src/services/storage/sqliteEmbeddingStore.ts` |
| Revision export document | `index-server/revision-export`, `formatVersion: 1` | `src/services/revisionExchange.ts` |
| Index manifest | `version: 1` | `schemas/manifest.schema.json` |

A record is migrated when it is read and stamped with the current version on its next write. A
SQLite database is migrated when it is first opened with writes enabled. Neither migration is
reversible; [migration.md](migration.md#2-rolling-back-to-1424) explains rollback.

## Revision History

When a write changes an entry's content, the server first keeps the content it is replacing as a
**revision**. Reads, retention, restore and purge are described for operators in
[revision_history.md](revision_history.md) and for clients in
[tools.md](tools.md#revision-history-reads).

**What is captured.** Every content-changing write: `add` with `overwrite`, `patch` (body or
metadata), `governanceUpdate`, `import` overwrites, `promote_from_repo` updates, `remove`
without `mode: "purge"`, and `restoreRevision` itself. Archive and restore append timeline
events but no revision. A write that changes nothing keeps nothing. Capture is on by default (`INDEX_SERVER_REVISION_HISTORY_ENABLED`).

**Numbering and compare-and-swap.** Each entry carries `contentRevision`, which every
content-changing write increments. A high-water record per id makes sure a number is never reused,
even after a purge or a re-created id. Writers that pass `expectedRevision` are refused with
`precondition_failed` when the stored number has moved, which is how several processes sharing a
catalog avoid overwriting each other.

**Storage.**

| Backend | Layout |
|---------|--------|
| JSON | `<instructionsDir>/.revisions/<id>/<revision>.json` (one immutable file per revision, 10-digit zero-padded), `<id>/events.jsonl` (timeline events), `_journal/` (write-ahead intents; recovery runs before the first load, undecidable intents go to `_journal/_quarantine/`), `_hwm/` and `_locks/` (high-water records and write locks), and a capture-state log |
| SQLite | Tables `instruction_revisions`, `instruction_revision_events` and `instruction_revision_hwm` in `index.db`; history is written in the same transaction as the change |

The JSON loader skips dot-directories, so `.revisions/` never loads as entries. Archived entries
keep their history; a removed entry's history stays readable until it is purged.

**Retention.** A cleanup pass runs shortly after start and then every
`INDEX_SERVER_REVISION_CLEANUP_INTERVAL_MS` (default one day). It keeps the newest
`INDEX_SERVER_REVISION_MAX_PER_ENTRY` (50) revisions of each entry, prunes older ones past
`INDEX_SERVER_REVISION_RETENTION_DAYS` (365), and never keeps more than
`INDEX_SERVER_REVISION_HARD_CAP_PER_ENTRY` (1,000). It never runs under `INDEX_SERVER_MUTATION=0`.

**Erasure.** `index_remove` with `mode: "purge"`, `purgeArchive` and `pruneRevisions` with
`purgeAll` erase history from the live catalog and report `verified`. Erasure does not reach
backups, exports or data the storage engine may still hold.

**Integrity, backup and migration.** `integrity_verify` has a separate `revisions` section
(gaps, hash mismatches, chain breaks); history never feeds the governance hash. JSON
auto-backups include `.revisions/`; SQLite snapshots include the revision tables. JSON ↔ SQLite
migration moves history with the records.

## Activity Database

The dashboard's activity feed and catalog-size charts read a separate SQLite database,
`activity.db`, whatever the catalog backend is (`src/services/storage/sqliteActivityStore.ts`).

- **Location:** `INDEX_SERVER_ACTIVITY_DB`, else `<INDEX_SERVER_METRICS_DIR>/activity.db`, else
  `<STATE_ROOT>/metrics/activity.db`.
- **Tables:** `activity` (one row per event: timestamp, type such as added, modified, archived,
  restored, removed or signaled, instruction id, signal, instance) and `catalog_samples`
  (periodic counts: entries, usage total, signals by value, never-used entries, keyed by catalog
  and instance).
- **History is kept per catalog.** Each sample names the catalog it came from, so several catalogs
  sharing a state root keep separate chart series, and switching storage backend starts a new
  series. Rows written before 1.50.0 name no catalog and are not charted. 1.50.0 rebuilds the
  database the first time it opens it.
- Activity rows are retained for `INDEX_SERVER_ACTIVITY_RETENTION_DAYS`.

## Dashboard Asset Refresh & Cache Strategy (1.4.x)

The admin dashboard now separates structural HTML (admin.html) from functional modules (admin.*.js) and styling (admin.css). During the extraction we observed a UX issue: after upgrading the markup for the instruction index (chip‑based meta layout + dual ring card accent) some browsers kept rendering the pre‑extraction stacked layout. Root cause analysis:

1. Legacy inline implementation of `renderInstructionList` was previously embedded in `admin.html`.
2. New implementation lives in `js/admin.instructions.js` (deferred). If a cached older JS file (or the inline legacy function) remained dominant, stale DOM would persist.
3. No cache‑busting headers or query fingerprints were present; long‑lived browser tabs reused cached resources.

Mitigation implemented:

- External script now force‑overrides any legacy `window.renderInstructionList` and triggers a zero‑delay re‑render when `window.allInstructions` already populated.
- Style / structure changes are contained entirely in external assets so future visual upgrades do not require editing `admin.html` unless adding new sections.

Recommended future hardening (optional, low risk):

- Add build version query param: `<script defer src="js/admin.instructions.js?v=${BUILD_VERSION}"></script>` emitted by a tiny build step that injects package.json version (or short git sha).
- Serve dashboard static assets with `Cache-Control: no-cache` or a short `max-age=60` to balance freshness vs network.
- Integrate a lightweight integrity stamp (e.g. `data-build-hash` attribute on `<html>`) so automated tests can assert the expected asset revision loaded.

Rationale for override approach vs immediate query param injection: minimal surface change; avoids altering copy script or requiring HTML rewrite during patch. Query params can be layered later without breaking existing deployments.

Testing Guidance:

- Open DevTools Network tab, disable cache, reload: chips (`.meta-chip > .chip-label/.chip-value`) should appear.
- Confirm `window.renderInstructionList.toString()` contains `meta-chip` to verify override JS loaded.
- Validation automation can scrape `#instructions-list .meta-chip` count after seeding one instruction to assert modern layout active.

This section documents the adopted pattern so future contributors avoid re‑introducing inline render code that could mask upgraded external modules.

### Reusable Index List Styling (1.4.x)

The instruction index card styling has been generalized:

- `.Index-list` wraps any grouped entities (sessions, history, future logs).
- `.Index-item` mirrors `.instruction-item` (shadow, dual ring hover, gradient accent overlay).
- Shared sub-classes: `.Index-item-header`, `.Index-item-name`, `.Index-item-meta`, `.Index-item-summary`.
- Instruction-specific classes remain (`.instruction-item*`) for backward compatibility; both point to unified rules.

When adding a new list, apply `class="Index-list"` to the container and emit `.Index-item` blocks with optional `.meta-chip` children to inherit full theming automatically.

## Manifest Manager & Historical Snapshot Flows (1.5.x) — PROPOSAL, NOT IMPLEMENTED

> **This section is a design proposal, not a description of the system**.
> It sits inside an architecture document and reads as current architecture; it
> is not. Its "Proposed Configuration Flags" and "Rollout Plan" subsections give
> it away, but only if you reach them.
>
> None of `INDEX_SERVER_BUFFER_RING_PERSIST_DEBOUNCE_MS`,
> `_PERSIST_MIN_ADDS`, `_MAX_PERSIST`, `_LAZY_LOAD` or `_EXIT_FLUSH` exists
> anywhere in `src/` — verified by grep over the whole tree. Setting any of them
> does nothing.
>
> The BufferRing persistence path itself *does* exist
> (`src/dashboard/server/MetricsCollector.ts`); what does not exist is the
> tuning surface and the rollout described below. Do not cite this section as
> evidence of a configuration option.

Recent additions introduced a lightweight manifest write helper plus a historical snapshot persistence path (BufferRing-based). This section documents the flows, performance considerations, and optimization roadmap to resolve observed startup latency caused by synchronous snapshot rewrites.

### Components (New / Clarified)

| Component | Purpose | Interaction Points |
|-----------|---------|--------------------|
| Manifest Manager | Maintains summarized Index manifest (id, version markers, counts) for dashboard / backup routines | Triggered after successful mutation (`add`, `import`, `remove`, `groom`, integrity repair) via deferred `attemptManifestUpdate()` unless forced sync by `INDEX_SERVER_MANIFEST_WRITE=1` |
| Historical Snapshot Writer | Persists rolling window of Index state or activity metrics (BufferRing) | Currently writes full JSON on each `entry-added` when `autoPersist` enabled |
| BufferRing (persistence mode) | Generic circular buffer (logs, metrics, snapshots) | Emits `persisted` events; synchronous atomic file rewrite per add (current) |

### Current (Baseline) Flow

```mermaid
---
config:
    layout: elk
---
sequenceDiagram
  participant Mutator as Mutation Tool
  participant Index as IndexContext
  participant Manifest as Manifest Manager
  participant Ring as BufferRing
  participant Disk as Disk

  Mutator->>Index: apply change (add/remove/import/...)
  Index-->>Mutator: ok
  Mutator->>Manifest: schedule attemptManifestUpdate()
  Manifest->>Disk: write index-manifest.json (deferred setImmediate)
  Note over Ring: On instrumented events (e.g. snapshots)
  Ring->>Ring: add(entry)
  Ring->>Disk: saveToDisk() (full JSON rewrite)
```

ASCII summary:

```text
Mutation -> IndexContext -> (defer) ManifestUpdate -> manifest.json
Instrumented Event -> BufferRing.add -> synchronous full rewrite (historical-snapshots.json)
```

### Observed Issue

- Repeated log lines: `BufferRing: Persisted N entries ...` (incrementing each single addition) during startup / dashboard usage.
- Each addition triggers full JSON serialization + fs write + rename, amplifying I/O.
- Large historical windows (500+ entries) cause cumulative startup delay when many early events occur in rapid succession.

### Optimization Goals

| Goal | Target | Rationale |
|------|--------|-----------|
| Reduce synchronous I/O frequency | <= 1 write / 250ms burst | Amortize cost under load |
| Bound persisted window size | Configurable cap (e.g. 300) | Avoid unbounded growth & large JSON writes |
| Lazy initial load | Only read snapshot file on first explicit access | Faster cold startup when feature unused |
| Safe shutdown flush | Guarantee latest buffered entries persisted | Durability without constant writes |
| Integrity preserved | Optional checksum retained | Maintain tamper detection |

### Proposed Configuration Flags

| Env Var | Default | Meaning |
|---------|---------|---------|
| BUFFER_RING_PERSIST_DEBOUNCE_MS | 250 | Debounce window before batch write (0 = immediate / legacy) |
| BUFFER_RING_PERSIST_MIN_ADDS | 5 | Minimum new additions to trigger a pending flush earlier than debounce timeout |
| BUFFER_RING_MAX_PERSIST | 300 | Hard cap of entries serialized (oldest trimmed) |
| BUFFER_RING_LAZY_LOAD=1 | off | Skip loadFromDisk until first consumer `get*()` call |
| BUFFER_RING_EXIT_FLUSH=1 | on | Force final flush on process exit signals / beforeExit |

### Revised Flow (After Optimization)

```mermaid
---
config:
    layout: elk
---
sequenceDiagram
  participant Event as Event Producer
  participant Ring as BufferRing
  participant Debounce as Debounce Scheduler
  participant Disk as Disk

  Event->>Ring: add(entry)
  Ring->>Debounce: schedule (if threshold met)
  Debounce-->>Ring: timer fires or min-add threshold
  Ring->>Disk: batched save (trim -> checksum -> atomic write)
  Note over Ring,Disk: Exit signal => immediate flush (if pending)
```

### Complexity & Tradeoffs

- Debounce introduces at most `BUFFER_RING_PERSIST_DEBOUNCE_MS` durability lag; acceptable for non-critical telemetry / snapshot data.
- Batch trimming (cap) sacrifices very old history; governance baseline unaffected if snapshots are informational.
- Lazy load defers integrity check; on-demand read executes once and caches result.

### Implementation Sketch (High-Level)

```text
class BufferRing {
  private pending = false; private timer?: NodeJS.Timeout; private addsSinceFlush = 0;
  add(entry) { coreAdd(); addsSinceFlush++; if(autoPersist) schedule(); }
  schedule(){ if(!pending){ pending=true; timer=setTimeout(flush, DEBOUNCE_MS);} else if(addsSinceFlush >= MIN_ADDS){ flush(); }
  flush(){ clearTimeout(timer); pending=false; addsSinceFlush=0; saveToDisk(); }
  installExitHooks(){ ['beforeExit','SIGINT','SIGTERM'].forEach(sig=>process.on(sig, ()=> pending && flush())); }
  getAll(){ if(lazy && !loaded) loadOnDemand(); return orderedEntries; }
}
```

### Manifest Diagram Augmentation

Updated high-level component diagram (add Manifest & Historical Snapshot nodes):

```mermaid
---
config:
    layout: elk
---
graph TD
  Index[(Instruction Files)] --> Loader
  Loader --> Classifier
  Classifier --> Migrator
  Migrator --> Cache[IndexContext]
  Cache --> ManifestMgr[Manifest Manager]
  ManifestMgr --> ManifestFile[(index-manifest.json)]
  Cache --> SnapshotRing[Historical BufferRing]
  SnapshotRing --> SnapshotFile[(historical-snapshots.json)]
  Cache --> Tools[ToolHandlers]
  Tools --> Transport
  Transport --> Client
  Tools --> Governance
  Tools --> Integrity
  Tools --> Gates
  Tools --> Metrics
  Tools --> UsageTrack
  UsageTrack --> UsageSnap[(usage-snapshot.json)]
  Cache --> Dashboard
```

### Rollout Plan

1. Introduce env flags + non-breaking internal scheduler (feature guarded; legacy path if flags unset).
2. Add tests for: (a) debounced flush timing, (b) min-add early flush, (c) exit flush, (d) lazy load deferral.
3. Update docs & dashboard config listing with new flags (manifest category or new persistence category).
4. Monitor: measure average snapshot file writes per minute pre vs post optimization (target ≥90% reduction during bursts).
5. Optional: extend to usage snapshot if similar pattern emerges.

### Acceptance Criteria

- Startup without requesting historical snapshots performs zero snapshot file reads.
- Burst of 50 additions within 100ms results in ≤1 disk write.
- Manual SIGINT after pending additions flushes within 100ms.
- Historical snapshot file never exceeds `BUFFER_RING_MAX_PERSIST` entries.

---

This section formalizes current state and optimization pathway; implementation should be tracked under a minor version (e.g. 1.5.x) with CHANGELOG entry referencing these acceptance criteria.
