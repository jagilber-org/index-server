# Index Deployment & Troubleshooting Guide

Running Index Server beyond a single workstation: deployment profiles, promotion, operations and
troubleshooting.

> Purpose: Provide a single, opinionated, end-to-end reference for standing up, promoting, operating, and troubleshooting Index instances across development, staging, and production while preserving governance guarantees and observability.

---
## 1. Deployment Profiles


| Profile | Goal | Characteristics | Typical Settings |
|---------|------|-----------------|------------------|
| Dev (workbench) | Rapid iteration & feature validation | Local filesystem, verbose logs, mutation enabled | `INDEX_SERVER_VERBOSE_LOGGING=1`, `INDEX_SERVER_DEBUG=1`, `INDEX_SERVER_DASHBOARD=1` |
| Shared Dev / Integration | Cross-developer validation & test harness | Stable path, persistent metrics, controlled mutation | `INDEX_SERVER_METRICS_FILE_STORAGE=1`, optional `INDEX_SERVER_BOOTSTRAP_AUTOCONFIRM=1` (tests) |
| Staging / Pre-Prod | Release candidate soak | Mirrors prod paths & policies, seeded baseline | Same as prod + extra diagnostics `INDEX_SERVER_LOG_DIAG=1` if needed |
| Production | Stable Index serving & governance | Locked paths, minimal verbosity, audit logging | Default writes + bootstrap gating, no verbose/diag unless incident |
| Reference / Read-Only | Immutable published snapshot | All mutation permanently disabled | `INDEX_SERVER_REFERENCE_MODE=1` |

---
 
## 2. Filesystem Layout (Recommended)

```text
<mcp-root>/
  index-server/
    instructions/           # Auto-created by server on first startup (canonical seeds)
    dist/                   # Built server artifacts
    logs/ (optional)        # Central log aggregation target (if not using default)
    metrics/ (optional)     # If using file-backed metrics ring
  index-server-stage/   # Staging mirror
  index-server-archive/ # Historical snapshots (optional)
```

Keep dev working copy separate: e.g. `<root>/index-server` pointing `INDEX_SERVER_DIR` to an external folder to avoid accidental mutation of production index during debugging. The repo root does **not** contain an `instructions/` directory — it is only created at the deployment target.

---
 
## 3. Bootstrap & Auto-Seeding

On startup the server guarantees presence of two baseline governance instructions:

- `000-bootstrapper`
- `001-lifecycle-bootstrap`

They are auto-created (idempotent, non-destructive) if missing unless you set:

```bash
INDEX_SERVER_AUTO_SEED=0
```

Verbose seeding diagnostics:

```bash
INDEX_SERVER_SEED_VERBOSE=1
```
 
Structured log event: `seed_summary` with fields: `created`, `existing`, `disabled`, `hash` (deterministic canonical hash for auditing).

 
### When Copying Production Instructions to Dev

If you copy `instructions/` from production into a dev directory:

- The seeding system detects both seeds already exist and emits `seed_summary` with `created=[]`, `existing=[...]`.
- No overwrites occur.
- If you *only* copy a subset and omit a seed, the missing one will be recreated—this is safe and expected.

 
### Bootstrap Confirmation Flow Recap

1. Fresh workspace (only seeds) → mutation gated: `bootstrap_confirmation_required`.
2. Call `index_dispatch` with `action: "bootstrapRequest"` (or the extended `bootstrap` tool with `action: "request"`) → get a one-time token.
3. Human approves; call `index_dispatch` with `action: "bootstrapConfirm"` and the token (or `bootstrap` with `action: "confirm"`).
4. Confirmation artifact `bootstrap.confirmed.json` persists.
5. Any additional instruction beyond the seeds implicitly means existing workspace (confirmation optional).
6. `INDEX_SERVER_REFERENCE_MODE=1` refuses the 17 tools that change the catalog for as long as it is set.

The token is returned to the agent, so step 3 depends on the agent asking. This is a prompt,
not a lock: to stop writes, run with `INDEX_SERVER_MUTATION=0`.

Test harness shortcut: `INDEX_SERVER_BOOTSTRAP_AUTOCONFIRM=1` (never use in prod).

---
 
## 4. Environment Variable Matrix (Key Operational Controls)

| Variable | Purpose | Typical Prod | Typical Dev | Migration Notes |
|----------|---------|--------------|-------------|----------------|
| `INDEX_SERVER_DIR` | Index root | Stable prod path | `devinstructions/` | (Will be normalized to `INDEX_SERVER_DIR` alias internally) |
| `INDEX_SERVER_MUTATION` | Force read-only override | unset / `1` | unset / `1` | Set `0` when a deployment must be explicitly read-only |
| `INDEX_SERVER_MESSAGING_ENABLED` | Enable inter-agent messaging subsystem | `1` | `1` | Set `0` to remove all `messaging_*` MCP tools, skip the dashboard REST routes, and hide the Messaging tab. |
| `INDEX_SERVER_REFERENCE_MODE` | Force read-only | 0 | 0 or 1 (testing) | Unchanged |
| `INDEX_SERVER_AUTO_SEED` | Auto-create baseline seeds | 1 | 1 | Unchanged |
| `INDEX_SERVER_SEED_VERBOSE` | Extra stderr seed log | 0 | 1 | Unchanged |
| `INDEX_SERVER_LOG_LEVEL` | Unified log level | `info` | `debug` | Consolidates verbose/diag flags over time |
| `INDEX_SERVER_VERBOSE_LOGGING` | Legacy verbose toggle | 0 | 1 | Deprecated (maps to `INDEX_SERVER_LOG_LEVEL=debug`) |
| `INDEX_SERVER_LOG_DIAG` | Legacy diagnostic toggle | 0 | 1 | Deprecated (maps to `INDEX_SERVER_LOG_LEVEL=trace`) |
| `INDEX_SERVER_TRACE` | Fine-grained trace tokens | `manifest` selectively | `manifest,bootstrap` | Use tokens instead of new booleans |
| `INDEX_SERVER_TRACE_FILE` | Structured tracing file | 0 | 1 (targeted) | Unchanged |
| `INDEX_SERVER_METRICS_FILE_STORAGE` | Persist metrics ring | 1 | 1 or 0 | Unchanged |
| `INDEX_SERVER_METRICS_MAX_FILES` | Metrics rotation depth | 720 | 120 | Unchanged |
| `INDEX_SERVER_BOOTSTRAP_AUTOCONFIRM` | Test auto-confirm | 0 | 1 | Test only |
| `INDEX_SERVER_LOG_SYNC` | Synchronous log fsync (tests) | 0 | 1 | Test determinism only |
| `INDEX_SERVER_TIMING_JSON` | Structured timing overrides | Minimal | Rich (tests) | Replaces ad-hoc `MANIFEST_TEST_WAIT_*` vars |
| `INDEX_SERVER_TEST_MODE` | Test/coverage mode | (unset) | `coverage-fast` | Replaces `FAST_COVERAGE=1` |
| `INDEX_SERVER_COVERAGE_HARD_MIN` | Coverage gate (hard fail) | e.g. 50 | e.g. 50 | Accessed via runtime config |
| `INDEX_SERVER_COVERAGE_TARGET` | Advisory coverage target | e.g. 60 | e.g. 60 | Accessed via runtime config |

Consolidation Note: Introduce no new top-level environment variables without first attempting to express the need via `INDEX_SERVER_TIMING_JSON`, `INDEX_SERVER_TRACE`, or an extension of `runtimeConfig`. File `src/config/runtimeConfig.ts` is the single source of truth for mapping and deprecation warnings.

Example structured timing override (PowerShell):

```powershell
$env:INDEX_SERVER_TIMING_JSON = '{"manifest.waitDisabled":18000,"manifest.waitRepair":20000,"manifest.postKill":300}'
```

Then in a spec under `src/tests/`:

```ts
import { getRuntimeConfig } from '../config/runtimeConfig';
const cfg = getRuntimeConfig();
const waitRepair = cfg.timing('manifest.waitRepair', 20000);
```

Legacy Timing Flags (still honored with one-time warnings):

- `MANIFEST_TEST_WAIT_DISABLED_MS` → `INDEX_SERVER_TIMING_JSON: manifest.waitDisabled`
- `MANIFEST_TEST_WAIT_REPAIR_MS` → `INDEX_SERVER_TIMING_JSON: manifest.waitRepair`

Fast coverage path migration:

- Old: `FAST_COVERAGE=1`
- New: `INDEX_SERVER_TEST_MODE=coverage-fast`

Mutation control migration:

- Old habit: `INDEX_SERVER_MUTATION=1`
- New default: leave `INDEX_SERVER_MUTATION` unset for normal writes
- Read-only override: `INDEX_SERVER_MUTATION=0`

---
 
## 5. Deployment Workflow

 
### 5.1 Build Artifact

 
```bash
npm ci
npm run build
```
Artifacts: `dist/server/index-server.js` plus dashboard assets (copied by `scripts/build/copy-dashboard-assets.mjs`).

 
### 5.2 Promote to Target

For a shared or long-lived install, install a pinned version from npm instead of
copying a build:

```powershell
npm install -g @jagilber-org/index-server@1.50.0
index-server --setup
```

Before upgrading an existing install, stop every process that uses the catalog
and back it up; see [Upgrade to a new release](quickstart.md#upgrade-to-a-new-release).

> **Maintainers:** `scripts/deploy/deploy-local.ps1 -Rebuild` copies a build into
> an install folder. **Never pass `-Overwrite` for an install whose data lives under
> the target folder:** it keeps only `instructions/`, `backups/`, `.certs/` and
> `node_modules/` and deletes everything else, including `data/`, which holds the
> SQLite catalogs.

 
### Semantic Search

To enable embedding-based semantic search, set the environment variable before starting:

```bash
export INDEX_SERVER_SEMANTIC_ENABLED=1
```

```powershell
$env:INDEX_SERVER_SEMANTIC_ENABLED = '1'
```

The first search request downloads a ~90MB embedding model (one-time). Subsequent requests use the cached model.

#### Vector Embedding Storage (sqlite-vec)

The sqlite-vec embedding store is experimental; the SQLite storage backend it runs alongside is stable. When using the SQLite storage backend, embeddings are stored in a sqlite-vec `vec0` virtual table for native KNN search automatically. The `INDEX_SERVER_SQLITE_VEC_ENABLED` flag is **auto-enabled when `backend=sqlite`** — explicit `=1` is optional, and `=0` opts out:

```bash
export INDEX_SERVER_STORAGE_BACKEND=sqlite
export INDEX_SERVER_SEMANTIC_ENABLED=1
# INDEX_SERVER_SQLITE_VEC_ENABLED defaults to on; set =0 to opt out
```

```powershell
$env:INDEX_SERVER_STORAGE_BACKEND = 'sqlite'
$env:INDEX_SERVER_SEMANTIC_ENABLED = '1'
# INDEX_SERVER_SQLITE_VEC_ENABLED defaults to on; set '0' to opt out
```

**Requirements:**
- Node.js ≥ 22.13.0 (for `DatabaseSync.loadExtension()`)
- `sqlite-vec` npm package (bundled in production dependencies)

If sqlite-vec fails to load (e.g., missing native binary on Alpine Linux), embeddings fall back to JSON storage automatically.

#### Node.js Version Matrix

| Feature | Minimum Node.js | Reason |
|---------|----------------|--------|
| JSON backend | 22.22.2+, 24.15.0+ or 26+ | Standard Node.js APIs; package `engines` floor |
| SQLite backend (stable, default for new installs) and the activity database (both backends) | the package `engines` range: 22.22.2+, 24.15.0+ or 26+ | Built-in `node:sqlite` module; without it the server stops at startup with one line naming the range |
| sqlite-vec embeddings | ≥ 22.13.0 | `DatabaseSync.loadExtension()` API |

### 5.3 First Start (Prod)

 
```bash
# Normally your MCP client starts the server. To start it by hand:
node dist/server/index-server.js --dashboard-port=8787
```
 
Verify logs (stderr) contain:

- `[startup] Dashboard server started successfully` (if dashboard enabled)
- `seed_summary` (first start or hash check) – confirm `existing` vs `created`
- `server_started`

 
### 5.4 Validation Checklist
 
| Item | Command / Tool | Expectation |
|------|----------------|-------------|
| Seed Summary | logs / `seed_summary` | created=4 (fresh) or created=0 (existing) |
| Mutation Gate | tools/call `bootstrap` `{ "action": "status" }` (extended tool set) | requireConfirmation=false (existing) or true (fresh) |
| Server Health | tools/call `health_check` | status=ok |
| Metrics Snapshot | tools/call metrics_snapshot | tool counts increment on calls |

---
 
## 6. Copying Production Instructions to Dev (Troubleshooting Scenario)

You mentioned copying production instructions into dev to reproduce an issue. Recommended steps:

1. Decide isolation path: create `devinstructions-prod-clone/`.
2. Copy: `robocopy <production-install-root>\instructions <root>\index-server\devinstructions /E`
3. Point your dev MCP entry (`.mcp.json`) `INDEX_SERVER_DIR` at the cloned folder.
4. Start server with verbose flags: `INDEX_SERVER_VERBOSE_LOGGING=1 INDEX_SERVER_LOG_DIAG=1`.
5. Run targeted test or reproduce workflow.
6. Compare logs vs prod baseline. Key events: `Index-summary`, `tool_start/tool_end`, `seed_summary`, `bootstrap_status`.
7. After debugging, discard clone to avoid accidental mutation of real prod snapshot.

If you *only* copied some files and lost a seed, auto-seed reintroduces it—this is safe. To detect divergence, compare the `hash` in `seed_summary` between environments; mismatch after manual edits signals drift.

---
 
## 7. Troubleshooting Matrix

| Symptom | Likely Cause | Action |
|---------|--------------|-------|
| All logs show `[warning] [server stderr]` | MCP log bridge not activating | Verify `mcpLogBridge` is the first import in `index-server.ts`. Check handshake completion: look for `activateMcpLogBridge()` call in logs. See [mcp_stdio_logging.md](mcp_stdio_logging.md). |
| No log output in VS Code Output panel | Output channel not selected or server not started | Open **View → Output**, select the index-server channel from the dropdown. Verify server is running (check status bar). |
| Logs show wrong severity levels | Custom `inferLevel` or NDJSON format mismatch | Check that log lines are valid NDJSON with a `"level"` field. The `defaultInferLevel()` function reads the `"level"` field first, then falls back to keyword matching. |
| `INDEX_SERVER_LOG_FILE` not producing output | Path doesn't exist or no write permission | Set `INDEX_SERVER_LOG_FILE=1` for default path (`logs/mcp-server.log`), or set to absolute path. Ensure `logs/` directory exists or is auto-created. |
| Startup logs missing (only post-handshake visible) | Buffer overflow or early crash | Increase `maxBufferSize` (default 500 lines). Check for early exceptions in stderr before bridge activates. |
| Mutation blocked unexpectedly | Missing confirmation or reference mode | Call `bootstrap` with `action: "status"`; if `requireConfirmation=true`, complete token flow. Check `INDEX_SERVER_REFERENCE_MODE`. |
| Seeds recreated on existing workspace | Seeds deleted manually | Accept recreation; investigate deletion; enable `INDEX_SERVER_SEED_VERBOSE=1` for audit timing. |
| No `seed_summary` line | Logging misconfigured or very early crash | Ensure `INDEX_SERVER_LOG_FILE=1`; confirm `autoSeedBootstrap()` runs before Index usage; inspect stderr for stack traces. |
| Tool calls lack `tool_end` | Asynchronous logging flush race in tests | Use `INDEX_SERVER_LOG_SYNC=1` (test only) or increase polling window. |
| Drift in governance hash | Manual edits without bumping version | Run `governanceHash` tests; re-export canonical spec; version increment. |
| Dashboard won’t start | Port in use / blocked | Use `--dashboard-port=<free>` or set `INDEX_SERVER_DASHBOARD_PORT`; check firewall. |
| Index shows zero instructions | Wrong `INDEX_SERVER_DIR` | Confirm path & permissions; check stderr `[startup] toolsRegistered... instructionsDir="..."`. |

---
 
## 8. Observability Signals

Key structured events (JSON logs):

- `logger_init` – file log path, size
- `seed_summary` – seeding outcome
- `Index-summary` – counts (scanned / accepted / skipped) + salvage
- `tool_start` / `tool_end` / `tool_error` – lifecycle timing + correlation
- `bootstrap` `action: "status"` (via tool) – current gating state

Aggregate or forward these into your logging system for RUM or audit trails. Correlate by timestamp or add a future correlation ID if centralization requires cross-instance stitching.

---
 
## 9. Hardening Recommendations

| Area | Control |
|------|---------|
| Integrity | Periodic integrity job computes canonical seed hash & compares to `seed_summary.hash`. |
| Backup | Snapshot `instructions/` + `metrics/` nightly. |
| Promotion | Git-based PR review for instruction changes; promote via controlled import tool. |
| Drift Detection | Scheduled tool invoking `Index-summary` & diffing against last baseline snapshot. |
| Access | File ACL restrict write to service account; devs mutate via controlled workflow only. |
| Dashboard TLS | For local/internal/dev: `index-server --init-cert --start --dashboard` bootstraps a self-signed cert+key (see [`cert_init.md`](cert_init.md)). **For internet-exposed or production services use a CA-issued cert from your existing PKI** — `--init-cert` is intentionally a developer/internal-loopback convenience and v1 does not auto-install into OS trust stores. |

---
 
## 10. FAQ

**Q:** How do I fully reset a dev workspace?  
**A:** Delete the dev instructions directory contents; restart server. Seeds auto-reappear; confirmation gating re-engages (unless non-seed files added).

**Q:** How do I simulate production read-only mode?  
**A:** Set `INDEX_SERVER_REFERENCE_MODE=1`; seeds load but mutation tools return block reason `reference_mode_read_only`.

**Q:** Can I disable seeding for a forensic run?  
**A:** Yes: `INDEX_SERVER_AUTO_SEED=0`; if seeds absent you may hit gating conditions; manually copy seeds if needed for consistent bootstrap path.

---
 
## 11. Future Enhancements (Planned / Optional)

- Seed integrity enforcement: warn if on-disk seed differs from canonical JSON (without overwriting).
- Signed Index manifests for tamper detection.
- Distributed lock / notification for multi-node Index mutation coordination (post baseline).

---
 
## 12. Quick Reference Commands

 
```powershell
# Install or upgrade a pinned release (back up the catalog first)
npm install -g @jagilber-org/index-server@1.50.0

# Start dev with verbose logging
$env:INDEX_SERVER_DIR='<root>/index-server/devinstructions'; \
$env:INDEX_SERVER_VERBOSE_LOGGING='1'; $env:INDEX_SERVER_DASHBOARD='1'; node dist/server/index-server.js --dashboard-port=8787

# Check bootstrap status (example RPC via client tooling)
# tools/call name=bootstrap arguments={"action":"status"}

# Metrics snapshot
# tools/call name=metrics_snapshot
```

---
 
## 13. Change Log (Document)

- v1.0: Initial creation with auto-seeding & troubleshooting guidance (2025-09-15)

---
Happy deploying – this guide should give you everything needed to reproduce prod locally, ensure seeds are present, and safely iterate.
