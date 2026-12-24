# Configuration Guide

Complete configuration and deployment reference for Index.

This guide covers:
- VS Code integration and troubleshooting
- **Agent Bootstrapping & P0 Instruction** (NEW)
- Local production deployment setup
- Security and mutation control
- Bootstrap confirmation workflow

---

## Agent Bootstrapping with P0 Instruction

### Overview

Index automatically seeds **canonical bootstrap-tier instructions** that provide comprehensive onboarding guidance for AI agents. These instructions are the foundation of the **knowledge flywheel** that enables agents to discover, learn, create, and share institutional knowledge.

The seeded set is:

| ID | Priority | Tier | Purpose |
|---|---|---|---|
| `000-bootstrapper` | 5 | P1 | Activation, essential tools, contribution workflow |
| `001-lifecycle-bootstrap` | 99 | P4 | Lifecycle handshake / index materialization |
| `002-content-model` | 95 | P4 | Required-field set, `contentType` decision matrix, pointer to `index_schema` (derived from `schemas/instruction.schema.json` at module load — single source of truth) |
| `003-content-types` | 94 | P4 | Canonical `contentType` taxonomy, also generated from `schemas/instruction.schema.json` |

`Priority` is the raw 1–100 ordering field (lower = more important) and `Tier` is
the `priorityTier` bucket derived from it by `computePriorityTier`
(`src/services/classificationService.ts`). The two must agree: `000-bootstrapper`
is the quick start every agent is told to read first, so it carries a low
priority number inside the P1 band rather than relying on the
`requirement: mandatory` promotion to reach P1.

### What is the P0 Bootstrap Instruction?

The bootstrap instruction (`id: "000-bootstrapper"`) is an auto-generated, comprehensive guide that teaches AI agents:

\u2705 **Activation** - How to verify Index is active and configure it if not  
\ud83c\udfaf **Essential Commands** - Core tools like `index_search`, `index_dispatch`, `health_check`  
\ud83d\udca1 **Real Examples** - Practical use cases with exact JSON-RPC commands  
\ud83d\udd04 **When to Use** - Clear guidance on when to query the index vs. other tools  
\ud83d\udce4 **Contributing Back** - How to promote validated local patterns to shared index  
\ud83c\udd98 **Troubleshooting** - Common issues and resolution steps  

### Auto-Seeding Process

**On First Launch:**
1. Server checks if `instructions/000-bootstrapper.json` exists
2. If missing (fresh install), auto-creates it with current best practices
3. Never overwrites existing file (preserves customizations)
4. Version field enables agents to detect updates

**Environment Control:**
- `INDEX_SERVER_AUTO_SEED=0` - Disables auto-seeding (default: enabled)
- Seed occurs only if directory is empty OR bootstrap files are missing

### How Agents Discover It

`000-bootstrapper` and `001-lifecycle-bootstrap` are written to the instructions
folder, but the loader never serves them: their ids are on the governance
denylist (`src/services/governanceDenylist.ts`), so the catalog cannot index its
own bootstrap material. `index_dispatch` `get` for either id returns
`notFound`, and `health_check` counts them under `ignored:governance-denylist`.
`002-content-model` and `003-content-types` are served like any other entry.

The onboarding guide an agent should read first is the `help_overview` tool,
which every client lists:

```json
{"method": "tools/call", "params": {"name": "help_overview", "arguments": {}}}
```

**User Command:**
To direct an agent to bootstrap a new repository:

```
Call index-server's help_overview and follow it. Then create a proper .instructions/ directory with JSON files for this repo's architecture and patterns.
```

### Knowledge Flywheel Workflow

The bootstrap instruction establishes a **local-first, promote-when-proven** workflow:

**Phase 1: Local Creation**
1. Agent encounters problem or pattern in repository
2. Creates `.instructions/` directory in repo
3. Documents solution as JSON instruction file
4. Tests over multiple sessions

**Phase 2: Validation**
1. Agent uses instruction successfully across sessions
2. Pattern proves valuable and stable
3. No repo-specific hardcoded paths/credentials

**Phase 3: Promotion** (Optional)
1. Agent determines pattern applies organization-wide
2. Uses `index_dispatch` with `action: "add"` (or `promote_from_repo`, extended tool set) to promote to the shared index
3. Leave writes enabled for governed production workflows, or set `INDEX_SERVER_MUTATION=0` when you need an explicit read-only production runtime
4. Other teams immediately benefit

**Phase 4: Amplification**
1. Other agents discover shared instruction
2. They apply it in their repos
3. They contribute new patterns
4. Institutional knowledge compounds

### Local-First Strategy (P0 Priority)

**Keep Local (.instructions/ in repo):**
\u274c Repo-specific build commands  
\u274c Team-only conventions  
\u274c Experimental patterns  
\u274c Sensitive paths or credentials  
\u274c Project-specific file structures  

**Promote to Shared Index:**
\u2705 Architectural patterns (microservices, event-driven, etc.)  
\u2705 Coding standards (error handling, logging, testing)  
\u2705 Security policies (authentication, input validation)  
\u2705 API design guidelines  
\u2705 Common troubleshooting procedures  

### Version Management

**Current Version:** v2 (as of February 2026)

**Version History:**
- **v1** - Initial release (focused on mutation token workflow)
- **v2** - Added activation guide, real examples, troubleshooting, contribution workflow, periodic update reminders

**Update Process:**
1. Update canonical seed in `src/services/seedBootstrap.ts`
2. Increment `version` field
3. Deploy to production
4. Agents auto-discover updated version when they query

**Agent Update Check:**
Agents should periodically re-query the bootstrap instruction to get latest guidance, especially:
- When starting work in new repository
- After Index updates
- When troubleshooting connection issues
- Every few weeks for active projects

### Configuration Examples

**Production Server (Read-Only + Bootstrap):**
```json
{
  "mcpServers": {
    "mcp-index-production": {
      "command": "node",
      "args": ["<user-data-dir>/index-server/dist/server/index-server.js"],
      "env": {
        "INDEX_SERVER_DIR": "<user-data-dir>/index-server/instructions",
        "INDEX_SERVER_AUTO_SEED": "1",
        "INDEX_SERVER_MUTATION": "0"
      }
    }
  }
}
```

**Development Server (Mutation Enabled):**
```json
{
  "mcpServers": {
    "mcp-index-dev": {
      "command": "node",
      "args": ["<repo-clone>/dist/server/index-server.js"],
      "env": {
        "INDEX_SERVER_DIR": "./instructions",
        "INDEX_SERVER_AUTO_SEED": "1"
      }
    }
  }
}
```

Use `INDEX_SERVER_DIR` for a stable data path outside editor or MCP client config/install folders so backups and reinstalls do not disturb your catalog.

Generated MCP configs also set `INDEX_SERVER_SEARCH_OMIT_ZERO_QUERY=1` so zero-result validation searches do not echo deleted test identifiers in the response metadata. Normal server configurations leave this unset and retain the standard `query` block in search responses.

### Related Documentation

- [Content Guidance](content_guidance.md) - Local-first P0 vs shared P1 strategy
- [Bootstrap Instruction Source](../src/services/seedBootstrap.ts) - Canonical seed definition
- [README](../README.md) - Knowledge flywheel overview
- [tools.md](tools.md) - Complete MCP tool reference

---
## Troubleshooting the Client Connection

If your MCP client lists the server but cannot connect (VS Code shows "Configured but Not Connected"):

1. **Build the server**: Ensure `dist/server/index-server.js` exists by running `npm run build`
2. **Check the path**: Use an absolute path to the server entry point in your MCP configuration (`.mcp.json` or `~/.copilot/mcp-config.json`)
3. **Restart the client**: most MCP clients read their configuration at startup
4. **Test manually**: Quick smoke (initialize then list tools):

  ```bash
  (echo {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","clientInfo":{"name":"manual-test","version":"0.0.0"},"capabilities":{"tools":{}}}}; ^
   timeout /t 1 >NUL & echo {"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}) | node dist/server/index-server.js
  ```

  (On PowerShell you can instead run two separate writes while the process is running.)

1. **Check logs**: Enable `INDEX_SERVER_VERBOSE_LOGGING=1` and read the server log (`<state root>/logs/mcp-server.log`) or your client's MCP log

---

## Running a Long-Lived Install

For a server that several MCP clients share, install a pinned version globally
and point every client at the same catalog:

```powershell
npm install -g @jagilber-org/index-server@1.50.0
index-server --setup
```

The setup wizard writes the client configuration with an absolute path to the
installed entry point, so every client runs the same copy. To upgrade, follow
[Upgrade to a new release](quickstart.md#upgrade-to-a-new-release): stop every
process, back up the catalog, then install the new version.

Backups: the server takes periodic auto-backups (see [Backup](#backup)), and the
dashboard **Maintenance** tab creates and restores them. On the SQLite backend
the **SQLite** tab does the same for the database.

> **Maintainers:** the source repository's `scripts/deploy/deploy-local.ps1`
> copies a build into an install folder. **Do not use its `-Overwrite` switch on
> an install whose data lives under the target folder:** it keeps only
> `instructions/`, `backups/`, `.certs/` and `node_modules/`, and deletes the rest,
> including `data/` (`data/catalogs/*/index.db`, the SQLite catalogs, and the pre-1.50 `data/index.db`).

### Admin Dashboard Usage (Optional)

```bash
# For administrators only - not for MCP clients
node dist/server/index-server.js --dashboard --dashboard-port=8787
# Dashboard accessible at http://localhost:8787
```

#### TLS Bootstrap (`--init-cert`)

To bootstrap a self-signed TLS certificate for the dashboard from the CLI (no
wizard required), use the `--init-cert` switch family. Requires `openssl` on
PATH.

```bash
# Generate cert+key under ~/.index-server/certs/, then exit
node dist/server/index-server.js --init-cert

# Generate AND continue startup with HTTPS auto-wired
node dist/server/index-server.js --init-cert --start --dashboard
```

Flag summary (`--init-cert`, `--cert-dir`, `--cert-file`, `--key-file`,
`--cn`, `--san`, `--days`, `--key-bits`, `--force`,
`--print-env[=posix|powershell|both|auto]`, `--start`). Path-traversal
guarded; private key permissions set to `0600` on POSIX. **No new
`INDEX_SERVER_*` env vars are introduced in v1** — the switch only writes
files and (with `--start`) feeds them into the running process. See
[`cert_init.md`](cert_init.md) for the full reference.

### Development

1. Install dependencies: `npm ci`
2. Build: `npm run build` (TypeScript -> `dist/`)
3. Test: `npm test`
4. Run: `npm start` (auto-builds first via `prestart`)

### Build & Scripts

| Script | Purpose |
|--------|---------|
| `npm run build` | One-shot TypeScript compile to `dist/` |
| `npm start` | Runs server after implicit build (`prestart`) |
| `npm run build:watch` | Continuous incremental compilation during development |
| `npm run dev` | Runs built server with Node's `--watch` (restarts on JS changes) |

Recommended dev workflow (two terminals):

```pwsh
# Terminal 1 - compiler
npm run build:watch

# Terminal 2 - run server (restarts on new compiled output if using an external watcher like nodemon)
npm start
```


#### Add / Remove Instructions (Mutation Examples)

```bash
node dist/server/index-server.js
# Remove via MCP tools/call:
# method: index_remove
# params: { "ids": ["obsolete-id-1", "deprecated-foo"] }

# Add (single entry) via MCP tools/call:
# method: index_add
# params: { "entry": { "id": "new-id", "body": "Instruction text" }, "lax": true }
```

#### Add Response Contract (1.0.7+)

`index_add` now enforces atomic visibility + readability before signaling success.

Success response (subset):

```jsonc
{
  "id": "example-id",
  "created": true,            // Only true if record was not pre-existing AND is now durably readable
  "overwritten": false,       // True only when overwrite path explicitly taken
  "skipped": false,           // True when duplicate without overwrite
  "hash": "<Index-hash>",
  "verified": true            // Additional guard: read-back + shape & non-empty title/body validated
}
```

Unified failure response:

```jsonc
{
  "created": false,
  "error": "mandatory/critical require owner",   // Stable machine-parsable reason
  "feedbackHint": "Submit feedback_submit with reproEntry to report add failure",
  "reproEntry": { "id": "bad-id", "title": "...", "body": "..." }
}
```

Failure reasons (non-exhaustive):

* `missing entry`
* `missing id`
* `missing required fields`
* `P1 requires category & owner`
* `mandatory/critical require owner`
* `write-failed`
* `atomic_readback_failed`
* `readback_invalid_shape`

Client guidance:

1. If `created:false`, inspect `error`.
2. Present human help text (map error → explanation) or prompt user to review governance requirements.
3. Offer one-click escalation: call `feedback_submit` including `reproEntry` + the server-reported `error` string.
4. Retry only after adjusting entry to satisfy governance or required field gaps.

Common troubleshooting:

* **"missing entry" error**: Ensure parameters are `{ "entry": { ... instruction ... } }`, not the instruction object directly
* **Backup restoration**: Extract individual instruction objects from backup files before calling add
* **Bulk import**: Use `index_import` for multiple entries, not repeated `index_add` calls

##### Schema-Aided Failure Guidance (1.1.0+)

For structural / shape errors (`missing entry`, `missing id`, `missing required fields`) the server now embeds the authoritative input schema directly in the failure response so clients can self-correct without an extra discovery round trip.

Example failure payload:

```jsonc
{
  "created": false,
  "error": "missing entry",
  "feedbackHint": "Submit feedback_submit with reproEntry to report add failure",
  "reproEntry": { "id": "bad-id", "body": "..." },
  "schemaRef": "index_add#input",          // Stable logical reference
  "inputSchema": {                                 // JSON Schema excerpt (may evolve additively)
    "type": "object",
    "required": ["entry"],
    "properties": {
      "entry": {
        "type": "object",
        "required": ["id", "body"],
        "properties": {
          "id": { "type": "string", "minLength": 1 },
          "body": { "type": "string", "minLength": 1 }
        }
      },
      "overwrite": { "type": "boolean" },
      "lax": { "type": "boolean" }
    }
  }
}
```


## 🖼️ UI Drift Detection & Snapshot Baseline

Automated Playwright snapshot tests guard critical dashboard regions (system health card, instruction list + semantic summaries). The workflow `UI Drift Detection` runs on every push / PR and nightly to surface unintended structural or visual regressions.

Maintenance:

1. Intentional UI change -> run locally:

   ```bash
   npm run build
   npm run pw:baseline   # updates baseline snapshots
   git add tests/playwright/baseline.spec.ts-snapshots
   git commit -m "test: refresh playwright baseline after <reason>"
   ```

2. CI failure triage:
   * Download `playwright-drift-artifacts` from the run
   * Open `playwright-report/index.html` for visual diffs
   * If change is expected, follow step (1); otherwise fix regression and re-run.

Environment overrides:
* `DASHBOARD_PORT` – choose port for local run-playwright server (default 8787)
* `PLAYWRIGHT_UPDATE_SNAPSHOTS` / `--update` flag handled automatically by `pw:baseline` script

Scope discipline keeps snapshots low-noise—avoid broad full-page screenshots unless necessary.

## 🐢 Slow Test Quarantine Strategy

Some high-value regression tests are currently unstable (multi-client coordination & governance hash timing). They are quarantined from the default `test:slow` run to restore push velocity while stabilization work proceeds.

Quarantined list lives in `scripts/testing/test-slow.mjs` under `unstable`. Run them explicitly with:

```bash
INCLUDE_UNSTABLE_SLOW=1 npm run test:slow
```

Once stabilized, remove from `unstable` to reincorporate into regular slow gate.

### Slow Test Environment Flags

| Variable | Purpose | Typical Usage |
|----------|---------|---------------|
| `ALLOW_FAILING_SLOW=1` | Temporarily bypass failing slow suite in pre-push or CI gating while keeping visibility | Set locally to unblock while investigating failures |
| `INCLUDE_UNSTABLE_SLOW=1` | Force inclusion of quarantined unstable specs listed in `scripts/testing/test-slow.mjs` | Periodic stabilization runs or targeted repro |

Governance: avoid committing code that permanently relies on these flags; they are short-term velocity aids. Document root cause and planned fix when using in PR descriptions.

Client remediation strategy:

1. If `schemaRef` present, prefer using `inputSchema` immediately for validation / UI hints.
2. If you had sent a flat object (e.g. `{ "id":"x", "body":"y" }`), wrap it: `{ "entry": { "id":"x", "body":"y" } }`.
3. Cache the schema per session (invalidate on `tools/list` change or version bump) rather than hard-coding shapes.
4. Continue to call `tools/list` for canonical schemas; the inline schema is a convenience, not a replacement for standard discovery.

Notes:

* Inline schema only appears for early shape gaps; governance / semantic failures (e.g. `mandatory/critical require owner`) do not echo the full schema.
* Fields may gain additive properties; treat unknown properties as forward-compatible.
* `schemaRef` is stable; you can key a local schema cache with it.

Backward compatibility: The additional fields (`verified`, `feedbackHint`, `reproEntry`) are additive; existing clients ignoring unknown keys continue working.

---

## Security & Mutation Control

* **INDEX_SERVER_MUTATION=0**: Forces read-only mode when you need to disable write operations explicitly. See [Read-only runtime](#read-only-runtime-index_server_mutation0) for exactly what is refused.
* **INDEX_SERVER_MAX_BULK_DELETE=N**: Caps bulk deletion at N IDs (default 5); exceeding requires `force: true` and triggers auto-backup
* **INDEX_SERVER_BACKUP_BEFORE_BULK_DELETE=1**: Auto-snapshots instructions before forced bulk deletes (default on)
* **INDEX_SERVER_AUTO_BACKUP=1**: Enables automatic periodic backup of the instruction index (default on). Backups are written to `backups/auto-backup-{timestamp}/` and old snapshots are pruned to `INDEX_SERVER_AUTO_BACKUP_MAX_COUNT`. Under the sqlite backend each backup is a consistent single-file snapshot (`VACUUM INTO`) of `index.db` and of `embeddings.db`, with no `-wal`/`-shm` sidecars: restore by putting the file back. Only one process writes a backup per interval, whichever claims the interval first; the others skip. Never under `INDEX_SERVER_MUTATION=0`.
* **INDEX_SERVER_AUTO_BACKUP_INTERVAL_MS=3600000**: Interval between automatic backups in milliseconds (default 1 hour)
* **INDEX_SERVER_AUTO_BACKUP_MAX_COUNT=10**: Maximum number of auto-backup snapshots to retain (default 10)
* **INDEX_SERVER_AUTO_BACKUP_EMBEDDINGS_MAX_COUNT=2**: Of the retained sqlite auto-backups, how many keep their `embeddings.db` snapshot (default 2; `index.db` stays in every retained backup). `embeddings.db` can be regenerated from the catalog, and its snapshot is about 128 MB at 10k entries. Restoring a backup never needs it: the restore puts back `index.db` and schedules a re-embed
* **INDEX_SERVER_AUTO_BACKUP_ALLOW_IMPLICIT_DIR=1**: Overrides the guard that refuses auto-backups when `INDEX_SERVER_BACKUPS_DIR` is set but `INDEX_SERVER_DIR` is not (see [Backup](#backup))
* **INDEX_SERVER_VERBOSE_LOGGING=1**: Detailed logging for debugging
* **Input validation**: AJV-based schema validation with fail-open fallback

### Read-only runtime (`INDEX_SERVER_MUTATION=0`)

`INDEX_SERVER_MUTATION=0` means **no durable writes** to the catalog or the
server state directory.
It is enforced at one choke point per surface rather than per handler:

| Surface | Enforcement | Behaviour under `MUTATION=0` |
|---|---|---|
| MCP tools (stdio, `POST /mcp/rpc`, dashboard `POST /api/tools/:name`) | `registerHandler()` wraps every handler with the gate in `src/services/mutationGate.ts` | Writing invocations throw JSON-RPC `-32601` with `data.reason: "mutation_disabled"`; reads run normally |
| `index_dispatch`, `bootstrap`, `bootstrap_request`, `bootstrap_confirmFinalize` | Gate their resolved action themselves | Write actions return `{ error: "mutation_blocked", reason: "mutation_disabled" }` (or bootstrap guidance); read actions run |
| Dashboard `/api` | `readOnlyMutationGate` middleware, deny-by-default | Every non-GET route returns `403 { error: "mutation_disabled" }` unless allowlisted |
| Deferred writers (no tool boundary) | Checked at the point of write | Usage persistence, index-loader side files and startup seeding become no-ops |

**Refused MCP invocations.** Every tool in the registry's mutation class
(`index_add`, `index_import`, `index_patch`, `index_remove`, `index_archive`,
`index_restore`, `index_purgeArchive`, `index_groom`, `index_enrich`,
`index_repair`, `index_reload`, `index_normalize`, `index_governanceUpdate`,
`usage_flush`, `manifest_refresh`, `manifest_repair`, `promote_from_repo`,
`messaging_send`, `messaging_ack`, `messaging_update`, `messaging_purge`,
`messaging_reply`, the `diagnostics_*` stress tools), plus three always-listed tools that persist state
on every call: `feedback_submit`, `usage_track` and `trace_dump`. Action-routed
tools refuse only their write actions: `feedback_manage` (`submit`, `update`,
`delete`), `messaging_manage` (`send`, `ack`, `update`, `purge`, `reply`, and
`read` with `markRead: true`), and `messaging_read` with `markRead: true`.

**Usage tracking is a refusal, not a silent no-op.** An explicit `usage_track`
is refused so the caller knows its signal was not recorded. The implicit
retrieval tracking that `index_search` and `index_dispatch get` perform still
moves the in-memory counters for the life of the process, but the usage
snapshot / SQLite usage table is never written. Under the sqlite backend the
counters are read from the `usage` table only: with no `index.db` yet they start
empty, and `usage-snapshot.json` is not read.

**Dashboard non-GET routes allowed under read-only** (each cannot write):

| Route | Why it is safe |
|---|---|
| `POST /api/sqlite/query` | Opens the DB read-only and admits only `SELECT` / `PRAGMA` / `EXPLAIN` |
| `POST /api/sqlite/integrity-check` | `PRAGMA integrity_check` on a read-only handle |
| `POST /api/tools/:name` | Bridges to MCP handlers, which are gated per tool as above |
| `POST /api/system/reveal-path` | Opens the OS file manager on a config-derived path |

Everything else — instruction CRUD, messaging, feedback, knowledge, backups and
restore, embeddings compute/reset, SQLite maintenance, admin config, sessions,
maintenance mode, cache/metrics/event clearing, alerts and synthetic activity —
is refused. Admin config edits are included: a read-only runtime cannot rewrite
its own overrides file, so re-enabling writes requires a restart without
`INDEX_SERVER_MUTATION=0`.

**Load-time side effects are skipped.** Loading the catalog normally rewrites
records migrated to a newer schema version, writes auto-split part files, and
refreshes `_manifest.json` and `_skipped.json` in `INDEX_SERVER_DIR`. Under
`MUTATION=0` the in-memory result is identical but none of these are written.
Startup seeding (`INDEX_SERVER_AUTO_SEED`) is skipped too, so an empty catalog
stays empty. Auto-backup never runs when mutation is disabled, even with `INDEX_SERVER_AUTO_BACKUP=1`.

**Exempt: operational telemetry.** Logs (`INDEX_SERVER_LOG_FILE`,
`<STATE_ROOT>/logs`), the audit log (`INDEX_SERVER_AUDIT_LOG`, which records
every refusal as `mutation_blocked`) and `<STATE_ROOT>/metrics` (dashboard
metrics snapshots and the activity DB, written on a timer) are still written.
They describe the server rather than its content.

The contract is pinned by `src/tests/unit/issue673ReadOnlyNoDurableWrites.spec.ts`,
which hashes the catalog and state directories before and after every
registered tool and every non-GET dashboard route, with a mutation-enabled
control per write path so a probe that cannot write fails instead of passing.

#### Storage and semantic search under read-only

The tool and route gates above say what is *refused*. This part covers what the storage layer *does* under `INDEX_SERVER_MUTATION=0`. With the sqlite backend, that depends on what is already on disk. Every row was measured with [`scripts/diagnostics/probe-readonly-storage.mjs`](../scripts/diagnostics/probe-readonly-storage.mjs). The probe runs the real server over stdio, with the sqlite backend, in a temp state root, and with inherited `INDEX_SERVER_*` variables stripped:

```bash
npm run build
node scripts/diagnostics/probe-readonly-storage.mjs              # catalog scenarios
node scripts/diagnostics/probe-readonly-storage.mjs --semantic   # + embeddings; needs the model already cached, never downloads
```

The probe exits 1, printing a `FAIL` line, when a logged WARN or a refused write in the rows below no longer matches.

**Catalog (`index.db`):**

| on disk, at start | what a read-only server does | measured |
|---|---|---|
| a current `index.db` | Opens it read-only: no PRAGMAs, DDL, column migration or `schema_version` stamp. `list`, keyword search and `get` work; `index_add`, `index_dispatch remove` and `usage_track` are refused with `mutation_disabled`. | `index.db` and `index.db-wal` byte-identical after the session; only `index.db-shm` changed (see below) |
| an `index.db` at an older schema | Reads it as it is and logs a warning. Never migrates it. | not exercised by the probe; pinned in CI (below) |
| an `index.db` with no `instructions` table | Tries the open twice, then **serves the JSON files in `INDEX_SERVER_DIR`** with a WARN: `[storage] catalog DB <path> could not be opened (tried twice): <reason>; using the JSON catalog files: <dir>. Under the sqlite backend they are not the source of truth and may be stale. To fix: fix INDEX_SERVER_SQLITE_PATH, or make sure the file is a readable SQLite DB that no other process holds locked.` Here `<reason>` says the DB has no `instructions` table and to start once with `INDEX_SERVER_MUTATION=1`. | the 3 JSON entries were served; WARN logged; no file changed. Probe S4 asserts the WARN. |
| **no `index.db`** | **Serves the JSON files in `INDEX_SERVER_DIR`** with a WARN: `[storage] catalog DB <path> does not exist; using the JSON catalog files: <dir>. Under the sqlite backend they are not the source of truth and may be stale. To fix: start once with INDEX_SERVER_MUTATION=1, or fix INDEX_SERVER_SQLITE_PATH.` Never creates `index.db`. | the 3 JSON entries were served; WARN logged; no file created. Probe S3 asserts the WARN verbatim. |

The one-time import of `INDEX_SERVER_DIR` into an empty DB never runs read-only. Neither does the migration marker it writes. Auto-backup writes nothing read-only either.

*Pinned in CI by:*
- current `index.db`: `src/tests/unit/issue705SqliteReadOnlyOpen.spec.ts`, `current-schema WAL DB: reads every entry; index.db, its header and the -wal stay clean`
- older schema: the same file, `older-schema DB: read as-is, never migrated (no ALTER TABLE, no schema_version stamp)`
- no `instructions` table: the same file, `a DB with no instructions table is refused with an actionable error, and not created into`; the retry and WARN: `src/tests/unit/storage/issue769StoreOpenFailure.spec.ts`, `<kind>: the open is tried twice, the JSON catalog is served, and the WARN says why and how to fix it`
- no `index.db`: `src/tests/unit/storage/issue769StoreOpenFailure.spec.ts`, `the JSON catalog is served with a WARN naming the missing DB, the JSON dir and the fix; no DB is created` and `a write under the same configuration refuses with the same hint instead of writing <id>.json`
- no import and no marker: `src/tests/unit/issue673ReadOnlyNoDurableWrites.spec.ts`, `a read under MUTATION=0 imports nothing and writes no marker into an empty, unmarked DB`
- no backup: `src/tests/unit/issue686ConsistentBackup.spec.ts`, `runAutoBackupOnce, the scheduled tick and the timer all write nothing`

> **Point a read-only server at an existing, current catalog DB.** Under the sqlite backend the JSON files in `INDEX_SERVER_DIR` are not authoritative and can be stale by any number of writes. A read-only server whose `INDEX_SERVER_SQLITE_PATH` is wrong (a typo, an unmounted volume) or whose DB has no `instructions` table serves those files instead. It keeps running, and logs the `may be stale` WARN, which names the DB and the fix, on each catalog reload (not on cached reads). Alert on `[storage] catalog DB` WARN lines, and check `index_dispatch list` against the count you expect after any path change.

**When the catalog DB will not open, writes refuse.** This applies under the sqlite backend with `INDEX_SERVER_MUTATION=1`: a DB file that is not a database, a path that is a directory, or a lock held past two `busy_timeout` waits. Reads follow the same rule as the table above: two open attempts, then the JSON files with the `may be stale` WARN. Reads never fail. Each attempt already waits out `busy_timeout` (5 s), so the retry can add one more wait. Archive reads follow the same rule. That fallback loads the JSON dir read-only, as `INDEX_SERVER_MUTATION=0` does. It never normalizes or splits entry files and never writes `_manifest.json` or `_skipped.json`, so if the one-time import later runs into an empty DB, it sees the files exactly as the operator left them. Writes never fall back to the JSON files, because since 1.50.0 nothing re-imports them, so a write there would be lost to every sqlite reader. `index_add` returns `write_failed` with `errorCode: catalog_store_unavailable` and a message that names the configured DB, the SQLite error and the fix, and ends `then retry.` The server also logs an ERROR (`[add] instruction write failed`) and audits `add_write_failed`. Remove, patch, groom and the archive operations also refuse and write nothing. Their handlers report the failure the way they report any other write error. Only `index_add` passes the actionable message to the client verbatim. Measured (probe S6, an `index.db` that is not a database, `list` then `index_add`): `index_add` refused, and every file in `INDEX_SERVER_DIR` and `index.db` byte-identical afterwards. The JSON backend has no catalog DB to fail, so a write there still lands in `<id>.json`. If the JSON store itself cannot be created, the write is refused the same way since 1.50.0: `CatalogStoreUnavailableError`, an ERROR log naming `INDEX_SERVER_DIR`, and nothing written, because no write may bypass the store's per-id lock and compare-and-swap.

*Pinned in CI by* `src/tests/unit/storage/issue769StoreOpenFailure.spec.ts`: `<kind>: index_add returns an actionable error, writes no <id>.json, and leaves the DB unchanged`, `every catalog mutation refuses the same way, and none of them falls back to the JSON files`, `archive reads follow the same rule`, `<kind>: ensureLoaded and a refused index_add leave INDEX_SERVER_DIR byte-identical` and `the sqlite read fallback does not split it: no part files, the catalog dir byte-identical` (the read-only fallback), and `the JSON backend is unchanged: a write still lands in <id>.json`; the JSON store-failure refusal by `src/tests/unit/storage/storeWriteRefusal.spec.ts`: `writeEntry throws CatalogStoreUnavailableError and writes no file` and `archive, restore, purge and updateArchived refuse too`. Here `<kind>` is `a DB file that is not a database` or `a DB path that is a directory`.

**The `-shm` file is not catalog data.** SQLite readers of a WAL-mode database record read marks in its shared-memory index file (`<db>-shm`). So a read-only process modifies `index.db-shm`, and `embeddings.db-shm` once it opens the embedding store. The database file and its `-wal` stay byte-identical. When you check a read-only runtime for writes, exclude `*-shm`.

**Semantic search (`embeddings.db`), with `INDEX_SERVER_SEMANTIC_ENABLED=1`:**

| on disk, at start | what a read-only server does | measured over 3 semantic searches |
|---|---|---|
| an `embeddings.db` built by a writable process | Opens it read-only and reuses the stored vectors | **0** embed passes; only `embeddings.db-shm` changed |
| **no `embeddings.db`** | Computes every vector on the first search and keeps them in the process for later searches. It never persists them, so every new process embeds the catalog again | 1 embed pass for 3 searches of 50 entries in one process (50 texts); no `embeddings.db` or `embeddings.json` created |
| a corrupt `embeddings.db` | Does **not** quarantine it (read-only never renames a file). Logs `WARN [storage] sqlite-vec embedding store failed to initialize: file is not a database. Falling back to JSON.` That JSON store holds nothing, so the server embeds the catalog once per process, as in the row above. | 2 embed passes for 2 searches; corrupt file left untouched; no `.corrupt-*` or quarantine file |

*Pinned in CI by:*
- vectors never persisted read-only: `src/tests/unit/issue705SqliteReadOnlyOpen.spec.ts`, `embeddingService does not persist vectors under MUTATION=0, but still returns them`
- no quarantine read-only: `src/tests/unit/issue702EmbeddingLockedNotCorrupt.spec.ts`, `MUTATION=0 (read-only open) never quarantines a corrupt DB`
- one embed pass per process with no persisted store: `src/tests/unit/issue743EmbeddingProcessCache.spec.ts`, `a1: the issue repro, a JSON store on an empty path, 3 searches of 50 entries embed 50 texts`
- **no CI pin:** reuse of a prebuilt `embeddings.db` with 0 embed passes. Only the probe measures it.

Each embed pass covers the whole catalog. A measurement before the 1.50.0 fix found a semantic-search p50 of about 4.3 s per query on the 358-entry eval fixture for this reason.

> **Build embeddings before you go read-only.** Run one semantic search under `INDEX_SERVER_MUTATION=1` against the same `INDEX_SERVER_SQLITE_VEC_PATH`; that builds and persists `embeddings.db`. Then start the read-only servers. Rebuild the same way after bulk catalog changes. A read-only server never updates vectors on disk, so entries added after the build are embedded in memory on every search until the store is rebuilt.

### Ownership Auto-Assignment

Provide an `owners.json` at repo root to auto-assign owners during add/import/bootstrap. Example:

```json
{
  "ownership": [
    { "pattern": "^auth_", "owner": "security-team" },
    { "pattern": "^db_", "owner": "data-team" },
    { "pattern": ".*", "owner": "unowned" }
  ]
}
```

First matching regex wins; fallback keeps `unowned`.

### Tool Name Compatibility (1.0.0 Simplification)

All legacy underscore alias method names were removed in 1.0.0. Only canonical slash-form tool names are supported and must be invoked via `tools/call`.

Migration examples:

| Legacy (pre-1.0) direct call | 1.0+ Required Form |
|------------------------------|--------------------|
| `{ "method":"health_check" }` | `{ "method":"tools/call", "params": { "name":"health_check", "arguments":{} } }` |
| `{ "method":"health_check" }` | (unsupported) use canonical above |
| `{ "method":"metrics_snapshot" }` | `{ "method":"tools/call", "params": { "name":"metrics_snapshot" } }` |
| `{ "method":"usage_track" }` | `{ "method":"tools/call", "params": { "name":"usage_track", "arguments": { "id":"sample" } } }` |

Rationale: a single execution pathway (tools/call) eliminates duplicate validation, reduces races, and clarifies capability negotiation.

### Governance Validation Script

`node scripts/governance/validate-governance.mjs` checks that every instruction JSON file in an `instructions/` folder includes the required governance and semantic fields. Run it by hand; no CI workflow runs it.

* **Gated mutations**: Write operations are enabled by default. On a catalog that holds only the seed entries, the first change to the catalog is refused until it is confirmed with `index_dispatch` `bootstrapRequest` / `bootstrapConfirm`; the token goes to the agent, so this is a prompt for the agent to ask its user, not a lock. `INDEX_SERVER_REFERENCE_MODE=1` refuses the 17 tools that change the catalog, and `INDEX_SERVER_MUTATION=0` refuses every write
* **Process isolation**: MCP clients communicate via stdio only (no network access)

### Environment Flags

#### Core Configuration

| Flag | Default | Scope | Description |
|------|---------|-------|-------------|
| `INDEX_SERVER_DIR` | a `<cwd>/instructions` that holds your own entries (not only seed files), else `<STATE_ROOT>/instructions` | runtime | The instruction catalog directory. A leading `~` means your home directory. Before 1.50.0 the default was always `<cwd>/instructions`; see [Which backend a catalog uses](#which-backend-a-catalog-uses). |
| `INDEX_SERVER_STATE_ROOT` | `%LOCALAPPDATA%\index-server` (Win) / `$XDG_STATE_HOME/index-server` (Linux/Mac) | restart | Root directory for all mutable server state (logs, metrics, data, feedback, flags). All state artifacts resolve under this path. Never cwd-relative. |
| `INDEX_SERVER_TEST_RUN` | unset | restart | **Test runs only; never set in production.** `1` marks a test process (set by `src/tests/setupStateIsolation.ts` and inherited by every child it spawns). Under the marker the server refuses to start if its state root is one of `INDEX_SERVER_TEST_REAL_STATE_ROOT`, and `isTestEnvironment()` is true, so activity logging stays off. |
| `INDEX_SERVER_TEST_REAL_STATE_ROOT` | unset | restart | **Test runs only.** The real (production) state root(s) a marked test process must not use, separated by the platform path delimiter. Recorded by the test setup before it redirects `LOCALAPPDATA` / `XDG_STATE_HOME` to a temp dir. Ignored unless `INDEX_SERVER_TEST_RUN=1`. |
| `INDEX_SERVER_CACHE_MODE` | `normal` | runtime | Index caching mode: `normal`, `memoize`, `memoize+hash`, `reload`, `reload+memo`. |
| `INDEX_SERVER_ALWAYS_RELOAD` | off | runtime | Force full reload on every Index access (disables caching). |
| `INDEX_SERVER_MEMOIZE` | off | runtime | Enable memoized Index caching (mtime/size heuristic). |
| `INDEX_SERVER_MEMOIZE_HASH` | off | runtime | Enable SHA-256 hash verification for memoized cache. |
| `INDEX_SERVER_WORKSPACE` | (none) | runtime | Workspace identifier for Index operations. Alt: `WORKSPACE_ID`. |
| `INDEX_SERVER_AGENT_ID` | (none) | runtime | Agent identifier for attribution tracking. |
| `INDEX_SERVER_PROFILE` | `default` | runtime | Runtime profile name. |
| `INDEX_SERVER_VALIDATION_MODE` | `zod` | runtime | Validation engine: `zod` or `ajv`. |
| `INDEX_SERVER_FEATURES` | `usage` | runtime | Comma-separated feature flags: `usage`, `window`, `hotness`, `drift`, `risk`. `usage` is enabled on every profile by default; set `INDEX_SERVER_USAGE_ENABLED=0` to opt out. |
| `INDEX_SERVER_USAGE_ENABLED` | on | runtime | Dedicated switch for usage tracking. Takes precedence over `INDEX_SERVER_FEATURES`. Usage data is local-only (see `PRIVACY.md`) and cannot be backfilled, so it defaults on. |
| `INDEX_SERVER_DEFAULT_PAGE_SIZE` | 50 | runtime | Default result count for read actions (`index_dispatch` `list`/`search`/`query`, `index_search`) when `limit` is omitted. Clamped 1–100. Pass `limit: 0` on `list` to return all items. |

#### Mutation Control

| Flag | Default | Scope | Description |
|------|---------|-------|-------------|
| `INDEX_SERVER_MUTATION` | on | runtime | Mutating tools are enabled by default. Set `0` to force read-only mode: no durable writes to the catalog or state dir from any MCP tool or dashboard route (see [Read-only runtime](#read-only-runtime-index_server_mutation0)). |
| `INDEX_SERVER_STRICT_CREATE` | off | runtime | Require atomic visibility after create operations. |
| `INDEX_SERVER_STRICT_REMOVE` | off | runtime | Require atomic visibility after remove operations. |
| `INDEX_SERVER_REQUIRE_CATEGORY` | off | runtime | Require category field on new entries. |
| `INDEX_SERVER_CANONICAL_DISABLE` | off | runtime | Hash instruction bodies with a raw SHA-256 instead of the canonical one (canonical normalizes CRLF to LF, strips per-line trailing whitespace, and trims outer blank lines). Applies to `sourceHash` on every read and write path, so the verifier and the repair tools stay in step. Not about IDs. |
| `INDEX_SERVER_MAX_BULK_DELETE` | 5 | runtime | Maximum number of IDs `index_remove` deletes without `force: true`. |
| `INDEX_SERVER_BACKUP_BEFORE_BULK_DELETE` | on | runtime | Snapshot instruction files before forced bulk delete. Set `0` to disable. |
| `INDEX_SERVER_AUTO_SPLIT_OVERSIZED` | off | runtime | Auto-split oversized entries on startup instead of truncating. |
| `INDEX_SERVER_BODY_WARN_LENGTH` | 50000 | runtime | Body warn/truncate threshold for instruction entries. Range: 1000 to 1000000. |

#### Backup

| Flag | Default | Scope | Description |
|------|---------|-------|-------------|
| `INDEX_SERVER_AUTO_BACKUP` | on | runtime | Enable automatic periodic backup. Set `0` to disable. |
| `INDEX_SERVER_AUTO_BACKUP_INTERVAL_MS` | 3600000 | runtime | Interval between automatic backups in milliseconds (default 1 hour). |
| `INDEX_SERVER_AUTO_BACKUP_MAX_COUNT` | 10 | runtime | Maximum auto-backup snapshots to retain. |
| `INDEX_SERVER_AUTO_BACKUP_EMBEDDINGS_MAX_COUNT` | 2 | runtime | How many of the retained sqlite auto-backups keep their `embeddings.db` snapshot; older ones keep `index.db` only. A restore re-embeds. |
| `INDEX_SERVER_BACKUPS_DIR` | `<INDEX_SERVER_DIR>/../backups` | runtime | Directory for backup snapshots. Defaults to a `backups` sibling of the resolved instruction directory, so it follows `INDEX_SERVER_DIR` automatically (and resolves to `<cwd>/backups` when `INDEX_SERVER_DIR` is unset). |
| `INDEX_SERVER_AUTO_BACKUP_ALLOW_IMPLICIT_DIR` | off | runtime | Overrides the source/target mismatch guard (see below). |

**Target follows source:** Neither `INDEX_SERVER_AUTO_BACKUP` nor `INDEX_SERVER_BACKUPS_DIR` has to be set for auto-backup to archive the right directory. Auto-backup is on by default whenever mutation is enabled, and the backup target is derived from the resolved instruction directory. Setting only `INDEX_SERVER_DIR` is sufficient.

**Source/target mismatch guard:** The one configuration that cannot be inferred is an explicit `INDEX_SERVER_BACKUPS_DIR` with no `INDEX_SERVER_DIR`. `INDEX_SERVER_DIR` silently falls back to `<cwd>/instructions` when unset, so auto-backup would archive whatever instruction files ship next to the server binary into the real backup store — snapshots that are indistinguishable from genuine backups by name and destructive if restored. Auto-backup refuses to start (and `runAutoBackupOnce()` returns `null`) in that configuration, logging an actionable `[auto-backup] not started: ...` message. Set `INDEX_SERVER_DIR`, drop `INDEX_SERVER_BACKUPS_DIR` to use the derived default, or set `INDEX_SERVER_AUTO_BACKUP_ALLOW_IMPLICIT_DIR=1` to opt out.

**Zip-based backups:** All backup operations (auto-backup, bulk-delete safety snapshots, admin panel exports) produce `.zip` archives via `adm-zip`. Backup files are named `auto-backup-{YYYY-MM-DD-HHMMSS-mmm}.zip` (UTC), with a `-N` suffix if that name is taken. The `manual-backup-`, `pre-restore-` and `pre-reset-` directories use the same stamp and suffix, so a second one in the same millisecond never overwrites the first. Backups written before 1.50.0 have a minute stamp (`auto-backup-2026-10-11-0200`).

* **JSON backend:** All `.json` instruction files are compressed into a single zip. Optionally includes a `manifest.json` entry with backup metadata.
* **SQLite backend:** Backups create a directory (not zip) holding a consistent single-file snapshot (`VACUUM INTO`) of `index.db` and of `embeddings.db`, with no `-wal`/`-shm` sidecars.
* **Retention:** After each backup cycle, snapshots exceeding `INDEX_SERVER_AUTO_BACKUP_MAX_COUNT` are pruned oldest-first, ordered by the time and `-N` suffix in the name, never by the raw name (`-0200-1.zip` sorts before `-0200.zip`, so a name sort pruned the newest). Then `embeddings.db` is removed from all but the newest `INDEX_SERVER_AUTO_BACKUP_EMBEDDINGS_MAX_COUNT` backups that hold one.
* **Timer behavior:** The backup timer is unreferenced (`unref()`) so it will not keep the Node.js process alive.

**Restore:** Use `extractZipBackup(zipPath, targetDir)` from `src/services/backupZip.ts` to extract `.json` files from a zip backup. Governance metadata (owner, status, sourceHash, changeLog) is preserved through the backup/restore cycle.

#### Dashboard

| Flag | Default | Scope | Description |
|------|---------|-------|-------------|
| `INDEX_SERVER_DASHBOARD` | on | runtime | Enable admin dashboard (0=disable, 1=enable). Binds to 127.0.0.1 only. |
| `INDEX_SERVER_DASHBOARD_PORT` | 8787 | runtime | Dashboard HTTP port. |
| `INDEX_SERVER_DASHBOARD_HOST` | 127.0.0.1 | runtime | Dashboard bind address. |
| `INDEX_SERVER_DASHBOARD_ALLOWED_HOSTS` | (none) | runtime | Comma-separated extra hostnames the dashboard accepts in the HTTP `Host` header. Loopback names (`localhost`), IP literals and the bind host are always accepted; any other `Host` is refused with 403 as a DNS-rebinding attempt. Set this when reaching the dashboard by a DNS name (reverse proxy, `0.0.0.0` bind addressed by machine name). Env-only: not writable from the dashboard. |
| `INDEX_SERVER_DASHBOARD_TRIES` | 10 | runtime | Maximum port retry attempts when port is busy. |
| `INDEX_SERVER_DASHBOARD_GRAPH` | off | runtime | Enable graph visualization in dashboard. |
| `INDEX_SERVER_DASHBOARD_TLS` | off | runtime | Enable TLS for dashboard. |
| `INDEX_SERVER_DASHBOARD_TLS_CERT` | (none) | runtime | Path to TLS certificate file. |
| `INDEX_SERVER_DASHBOARD_TLS_KEY` | (none) | runtime | Path to TLS private key file. |
| `INDEX_SERVER_DASHBOARD_TLS_CA` | (none) | runtime | Path to TLS CA certificate file. |
| `INDEX_SERVER_HTTP_METRICS` | **on** | runtime | Enable HTTP request metrics collection. Set `0` to disable. |

#### Logging & Tracing

| Flag | Default | Scope | Description |
|------|---------|-------|-------------|
| `INDEX_SERVER_LOG_LEVEL` | `info` | runtime | Log level: `error`, `warn`, `info`, `debug`, `trace`. |
| `INDEX_SERVER_VERBOSE_LOGGING` | off | runtime | Enables detailed diagnostic logging. |
| `INDEX_SERVER_FILE_TRACE` | off | runtime | Promote index file events to trace level. |
| `INDEX_SERVER_LOG_FILE` | `1` (set by every profile) | runtime | File logging. `1`, `true`, `yes` or `on`: the default file `<STATE_ROOT>/logs/mcp-server.log`. `0`, `false`, `no`, `off` or empty: off. Anything else: a file path (relative paths resolve against the state root). |
| `INDEX_SERVER_LOG_MAX_BYTES` | `52428800` (50 MiB) | runtime | Rotate the server log and the audit log when the active file reaches this many bytes. `0` disables rotation. Rotation renames `<file>` to `<file>.1`, shifting older files up; several servers sharing one state dir coordinate through a `<file>.rotate.lock` file. |
| `INDEX_SERVER_LOG_MAX_FILES` | `5` | runtime | Rotated files kept per log (`<file>.1` newest .. `<file>.N`); the oldest is deleted. Minimum 1. Reading the audit log (dashboard, `readAuditEntries`) spans the active and rotated files. |
| `INDEX_SERVER_LOG_JSON` | off | runtime | Emit logs in JSON format. |
| `INDEX_SERVER_LOG_SYNC` | off | runtime | Enable synchronous log writes. |
| `INDEX_SERVER_LOG_DIAG` | off | runtime | Enable runtime diagnostic logging. |
| `INDEX_SERVER_LOG_PROTOCOL` | off | runtime | Log protocol-level messages. |
| `INDEX_SERVER_NORMALIZATION_LOG` | (none) | runtime | Path for normalization audit log output. |
| `INDEX_SERVER_DEBUG` | off | runtime | Enable debug mode (sets log level to debug). |
| `INDEX_SERVER_TRACE` | (none) | runtime | Comma-separated trace categories to enable. |
| `INDEX_SERVER_TRACE_LEVEL` | (none) | runtime | Trace output level: `error`, `warn`, `info`, `debug`, `trace`, `verbose`. |
| `INDEX_SERVER_TRACE_FILE` | (none) | runtime | Trace output file path. |
| `INDEX_SERVER_TRACE_DIR` | `./logs/trace` | runtime | Directory for trace files. |
| `INDEX_SERVER_TRACE_PERSIST` | off | runtime | Persist trace data to disk. |
| `INDEX_SERVER_TRACE_FSYNC` | off | runtime | fsync trace writes for durability. |
| `INDEX_SERVER_TRACE_CALLSITE` | off | runtime | Include callsite information in traces. |
| `INDEX_SERVER_TRACE_CATEGORIES` | (none) | runtime | Comma-separated trace categories filter. |
| `INDEX_SERVER_TRACE_SESSION` | (none) | runtime | Trace session identifier. |
| `INDEX_SERVER_TRACE_BUFFER_FILE` | (none) | runtime | Trace ring buffer file path. |
| `INDEX_SERVER_TRACE_BUFFER_SIZE` | 0 (disabled) | runtime | Trace ring buffer capacity in **frames**, not bytes. `0` means no buffer. |
| `INDEX_SERVER_TRACE_BUFFER_DUMP_ON_EXIT` | off | runtime | Dump trace buffer on process exit. |
| `INDEX_SERVER_TRACE_MAX_FILE_SIZE` | (none) | runtime | Maximum trace file size before rotation. |
| `INDEX_SERVER_TRACE_QUERY_DIAG` | off | runtime | Enable query diagnostic tracing. |

#### Multi-Instance (Leader-Follower)

| Flag | Default | Scope | Description |
|------|---------|-------|-------------|
| `INDEX_SERVER_MODE` | `standalone` | runtime | Server instance mode: `standalone`, `leader`, `follower`, `auto`. |
| `INDEX_SERVER_LEADER_PORT` | 9090 (4090 under the `dev` profile) | runtime | HTTP port for leader's MCP transport. |
| `INDEX_SERVER_LEADER_URL` | (none) | runtime | Follower: URL of the leader to connect to. |
| `INDEX_SERVER_HEARTBEAT_MS` | 5000 | runtime | Leader heartbeat broadcast interval (ms). |
| `INDEX_SERVER_STALE_THRESHOLD_MS` | 15000 | runtime | Follower stale leader threshold before promotion (ms). |
| `INDEX_SERVER_SHARED_SERVER_SENTINEL` | (none) | runtime | Shared server sentinel for leader-follower sync. |

#### Metrics

| Flag | Default | Scope | Description |
|------|---------|-------|-------------|
| `INDEX_SERVER_METRICS_DIR` | `<STATE_ROOT>/metrics` | runtime | Directory for metrics files. |
| `INDEX_SERVER_METRICS_FILE_STORAGE` | off | runtime | Enable file-based metrics storage. |
| `INDEX_SERVER_TOOLCALL_CHUNK_SIZE` | (none) | runtime | Tool call metrics chunk size. |
| `INDEX_SERVER_TOOLCALL_FLUSH_MS` | (none) | runtime | Tool call metrics flush interval (ms). |
| `INDEX_SERVER_TOOLCALL_COMPACT_MS` | (none) | runtime | Tool call metrics compaction interval (ms). |
| `INDEX_SERVER_TOOLCALL_APPEND_LOG` | off | runtime | Enable tool call append log. |
| `INDEX_SERVER_RESOURCE_CAPACITY` | (none) | runtime | Resource capacity for metrics. |
| `INDEX_SERVER_RESOURCE_SAMPLE_INTERVAL_MS` | (none) | runtime | Resource sampling interval (ms). |
| `INDEX_SERVER_HEALTH_ERROR_THRESHOLD` | (none) | runtime | Error rate threshold for health checks. |
| `INDEX_SERVER_HEALTH_MEMORY_THRESHOLD` | (none) | runtime | Memory threshold for health checks. |
| `INDEX_SERVER_HEALTH_MIN_UPTIME` | (none) | runtime | Minimum uptime before health check is valid. |
| `INDEX_SERVER_MEMORY_MONITOR` | off | runtime | Enable memory usage monitoring. |

**Metrics storage.** The dashboard's metrics collector keeps its snapshots in memory and drops
those older than 60 minutes, so with file storage off (the default, except under the `enhanced` and
`experimental` profiles) the history is the last hour and is lost on restart. With
`INDEX_SERVER_METRICS_FILE_STORAGE=1` it keeps at most 60 snapshots in memory and also writes to the
metrics directory: one `metrics-<epoch-ms>.json` per snapshot (deleted after 60 minutes, at most
720 files), `historical-snapshots.json` (up to 720 snapshots over 12 hours, reloaded at start),
`tool-call-events.json` (up to 10,000 calls) and `performance-metrics.json` (up to 1,440 entries).
The directory also holds `activity.db`. `INDEX_SERVER_METRICS_DIR` defaults to
`<STATE_ROOT>/metrics`; a relative value resolves against the state root, not the working
directory. These limits are code defaults in `src/dashboard/server/MetricsCollector.ts` and
`FileMetricsStorage.ts`; `INDEX_SERVER_METRICS_MAX_FILES` is accepted but has no effect.

#### Semantic Search

| Flag | Default | Scope | Description |
|------|---------|-------|-------------|
| `INDEX_SERVER_SEMANTIC_ENABLED` | off | runtime | Enable semantic search with embeddings. |
| `INDEX_SERVER_SEMANTIC_MODEL` | `Xenova/all-MiniLM-L6-v2` | runtime | Embedding model name. |
| `INDEX_SERVER_SEMANTIC_CACHE_DIR` | `<STATE_ROOT>/data/models` | runtime | Local model cache directory; a relative value resolves against the state root. |
| `INDEX_SERVER_SEMANTIC_DEVICE` | `cpu` | runtime | Inference device: `cpu`, `cuda`, `dml`. |
| `INDEX_SERVER_SEMANTIC_LOCAL_ONLY` | **on** | runtime | Only use locally cached models (no downloads). On for the `default` profile; the `enhanced` and `experimental` profiles force it off. Set `0` to allow downloads. |
| `INDEX_SERVER_EMBEDDING_PATH` | `./data/embeddings.json` | runtime | Path to embeddings data file. |

##### Body chunks (not active yet)

Body-chunk vectors are **not active yet**. These variables are read at startup, but nothing builds or scores chunks until later releases ship it. Search stays summary-only.

| Flag | Default | Scope | Description |
|------|---------|-------|-------------|
| `INDEX_SERVER_SEMANTIC_BODY_CHUNKS` | off | restart | `1` embeds each entry body as token chunks and scores an entry by max(summary, best chunk). `0` is summary-only, exactly as before. |
| `INDEX_SERVER_SEMANTIC_CHUNK_TOKENS` | `254` | restart | Content tokens per chunk. Integer ≥ 16. The default, 254, is the default model's trained length (256) minus `[CLS]`/`[SEP]`. |
| `INDEX_SERVER_SEMANTIC_CHUNK_OVERLAP` | `32` | restart | Tokens shared by consecutive chunks, so a sentence that straddles a boundary appears whole in one chunk. Integer ≥ 0 and less than `INDEX_SERVER_SEMANTIC_CHUNK_TOKENS`. The overlap also absorbs the few tokens trimmed from a chunk whose decoded text re-encodes longer than the window; at `0`, those tokens are not embedded. |
| `INDEX_SERVER_SEMANTIC_MAX_CHUNKS` | `32` | restart | Most chunks per entry. The rest of a longer body is not embedded (at the defaults, a body past 7,136 tokens). Integer from 1 to 100: one entry's chunks are written in one store transaction, which takes at most 100 rows. |

- **The three geometry values form one setting.** If any of them is invalid (not an integer, out of range, or an overlap that is not less than the chunk size), all three fall back to `254`/`32`/`32`, and startup logs one WARN that names the values given. Startup does not fail: chunk vectors are derived from the catalog and can be rebuilt, so a fallback costs a rebuild at most and never loses data.
- **Changing any geometry value rebuilds every chunk.** The geometry is part of each chunk's key.

#### Governance

| Flag | Default | Scope | Description |
|------|---------|-------|-------------|
| `INDEX_SERVER_GOV_HASH_HARDENING` | on | runtime | Enable governance hash hardening. |
| `INDEX_SERVER_GOV_HASH_CANON_VARIANTS` | (none) | runtime | Number of canonical variants for hash computation. |
| `INDEX_SERVER_GOV_HASH_IMPORT_SET_SIZE` | (none) | runtime | Import set size for governance hash. |

#### Server

| Flag | Default | Scope | Description |
|------|---------|-------|-------------|
| `INDEX_SERVER_DISABLE_EARLY_STDIN_BUFFER` | off | runtime | Disable early stdin buffering. |
| `INDEX_SERVER_DISABLE_PPID_WATCHDOG` | off | runtime | Disable parent-process watchdog. Required for dev sandbox launchers that spawn through a transient shell. |
| `INDEX_SERVER_FATAL_EXIT_DELAY_MS` | (none) | runtime | Delay before process exit on fatal error (ms). |
| `INDEX_SERVER_IDLE_KEEPALIVE_MS` | 30000 | runtime | Keepalive echo interval for idle transports (ms). |
| `INDEX_SERVER_MAX_CONNECTIONS` | (none) | runtime | Maximum concurrent connections. |
| `INDEX_SERVER_REQUEST_TIMEOUT` | (none) | runtime | Request timeout (ms). |
| `INDEX_SERVER_PWS_EXIT_MS` | (none) | runtime | Graceful shutdown delay (ms). |

#### Bootstrap & Seed

| Flag | Default | Scope | Description |
|------|---------|-------|-------------|
| `INDEX_SERVER_AUTO_SEED` | on | runtime | Auto-seed bootstrap instruction on first launch. Set `0` to disable. |
| `INDEX_SERVER_SEED_VERBOSE` | off | runtime | Verbose seed logging. |
| `INDEX_SERVER_BOOTSTRAP_AUTOCONFIRM` | off | runtime | Auto-confirm bootstrap operations. |
| `INDEX_SERVER_BOOTSTRAP_TOKEN_TTL_SEC` | (none) | runtime | Bootstrap token time-to-live in seconds. |
| `INDEX_SERVER_REFERENCE_MODE` | off | runtime | Run server in reference mode. |

#### Index Polling

| Flag | Default | Scope | Description |
|------|---------|-------|-------------|
| `INDEX_SERVER_ENABLE_INDEX_SERVER_POLLER` | off | runtime | Enable background Index directory polling. |
| `INDEX_SERVER_POLL_MS` | 10000 | runtime | Index polling interval (ms). |
| `INDEX_SERVER_POLL_PROACTIVE` | off | runtime | Enable proactive reload on poll detection. |

#### Feature Flags

| Flag | Default | Scope | Description |
|------|---------|-------|-------------|
| `INDEX_SERVER_FLAG_TOOLS_EXTENDED` | off | runtime | Enable extended tool tier. |
| `INDEX_SERVER_FLAG_TOOLS_ADMIN` | off | runtime | Enable admin tool tier. |
| `INDEX_SERVER_FLAGS_FILE` | `./flags.json` | runtime | Path to feature flags JSON file. |
| `INDEX_SERVER_INIT_FEATURES` | (none) | runtime | Comma-separated initialization features. |

#### Atomic File Operations

| Flag | Default | Scope | Description |
|------|---------|-------|-------------|
| `INDEX_SERVER_ATOMIC_WRITE_RETRIES` | 5 | runtime | Retry count for atomic file writes. |
| `INDEX_SERVER_ATOMIC_WRITE_BACKOFF_MS` | 10 | runtime | Backoff delay between atomic write retries (ms). |
| `INDEX_SERVER_READ_RETRIES` | (none) | runtime | Read retry count. |
| `INDEX_SERVER_READ_BACKOFF_MS` | (none) | runtime | Read retry backoff delay (ms). |

#### Usage Tracking

| Flag | Default | Scope | Description |
|------|---------|-------|-------------|
| `INDEX_SERVER_AUTO_USAGE_TRACK` | on | runtime | Auto-track usage as *retrievals*. Records the returned `get` entry and the **top-3** results of `index_search`/`query` plus explicit-id `export`. `list`/`listScoped` are not auto-tracked. Inert when usage tracking is disabled via `INDEX_SERVER_USAGE_ENABLED=0`. |
| `INDEX_SERVER_RATE_LIMIT` | `0` | runtime | Dashboard HTTP API and usage-tracking rate limit, in requests per minute. `0` (default) disables rate limiting; any positive integer N enforces N requests/minute (fixed 60-second window). Bulk import/export/backup/restore routes are unconditionally exempt — see. |
| `INDEX_SERVER_USAGE_FLUSH_MS` | (none) | runtime | Usage data flush interval (ms). |
| `INDEX_SERVER_DISABLE_USAGE_CLAMP` | off | runtime | Disable usage rate clamping. |
| `INDEX_SERVER_USAGE_SNAPSHOT_PATH` | `<cwd>/data/usage-snapshot.json` | runtime | Usage snapshot file for the JSON backend. The default follows the working directory (as in 1.42.x), so a JSON catalog started from several folders splits its counts; set one absolute path to share them. |

#### Storage Backend

| Flag | Default | Scope | Description |
|------|---------|-------|-------------|
| `INDEX_SERVER_STORAGE_BACKEND` | (unset: `sqlite` for a new catalog, `json` for an existing one) | runtime | Storage backend: `sqlite` (single-file database) or `json` (file-per-instruction). Both are stable. Set, it always wins and is never recorded. Unset, the server decides once per catalog and records the decision; see [Which backend a catalog uses](#which-backend-a-catalog-uses). |
| `INDEX_SERVER_SQLITE_PATH` | (unset: the catalog's own database, `<STATE_ROOT>/data/catalogs/…/index.db`) | runtime | Path to the SQLite database file; set, it always wins. Relative paths resolve against the state root; a leading `~` means your home directory. The folder is created on the first writable start. See [Which backend a catalog uses](#which-backend-a-catalog-uses). |
| `INDEX_SERVER_SQLITE_WAL` | on | runtime | **Experimental; currently has no effect.** The catalog database always runs in WAL (Write-Ahead Logging) mode (`PRAGMA journal_mode=WAL` in `sqliteSchema.ts`). This flag only sets the `walEnabled` value that the dashboard's `GET /api/sqlite/info` reports. |
| `INDEX_SERVER_UPGRADE_WITHOUT_SNAPSHOT` | off | startup | Set it in the `env` of the server's entry in the MCP client configuration, then restart. Upgrade an older catalog (1.42 records, an older `index.db` schema, the one-time JSON import) even when no pre-upgrade snapshot can be written. Off: such a catalog is not upgraded; catalog calls get a retryable refusal that names the backups folder and the reason, and `health_check` reports `catalog.failure.code: "snapshot_unwritable"`. On: the upgrade goes on with no way back to the older version (`health_check.catalog.snapshotWarning`). |
| `INDEX_SERVER_SQLITE_MIGRATE_ON_START` | on | runtime | Import the JSON files in `INDEX_SERVER_DIR` into an empty SQLite catalog once, on the first start with backend `sqlite`. Recorded as `migrated_at` in the DB, so it never re-imports; a DB that already has rows is marked without importing. Use `index_import` after that. |
| `INDEX_SERVER_SQLITE_VEC_ENABLED` | on (sqlite backend) | runtime | **Experimental** (the SQLite backend itself is stable). Enable sqlite-vec extension for vector embedding storage. **Auto-enabled when `INDEX_SERVER_STORAGE_BACKEND=sqlite`**; set `0` to opt out. When enabled, embeddings are stored in a `vec0` virtual table with native KNN search. Requires Node.js ≥ 22.13.0 and `sqlite-vec` npm package. Falls back to JSON if initialization fails. |
| `INDEX_SERVER_SQLITE_VEC_PATH` | `<STATE_ROOT>/data/embeddings.db` | runtime | Path to the sqlite-vec **embeddings database** (not the extension binary, which is always found through the `sqlite-vec` package). Relative paths resolve against the state root. Before 1.50.0 the default was `data/embeddings.db` relative to the working directory; embeddings are regenerated, so nothing needs to move. |

#### Which backend a catalog uses

SQLite is the default for new catalogs only. A JSON catalog stays on JSON until you switch it,
and upgrading never moves, hides or loses your entries, and never serves older content or brings
back an entry you removed. (In the source, `NEW_CATALOG_BACKEND` in
`src/config/storageBackendChoice.ts` is the one place that makes a new catalog SQLite.) The seed entries the server writes
itself (`000-bootstrapper` … `003-content-types`) never count as your entries, as a file or as
a database row.

**Where the databases are.** With `INDEX_SERVER_SQLITE_PATH` unset, each catalog has its own
database: `<STATE_ROOT>/data/catalogs/default/index.db` for the catalog under the state root,
`<STATE_ROOT>/data/catalogs/<hash of its folder>/index.db` for any other. A `catalog.json` beside
the database names the folder, and a small `.index-server-catalog` file in the folder names the
database, so a catalog folder that you move or rename finds its database again. A folder copied
from another catalog that still exists never shares that catalog's database: it gets its own,
and the first start says so; this also holds when a renamed folder is copied back to its old name.
When several copies of a folder whose original is gone start at once, the first to claim the
database (an exclusive `adopted-<hash>.json` beside it) owns it and the others are copies.
`<STATE_ROOT>/data/index.db` is the database that
`INDEX_SERVER_STORAGE_BACKEND=sqlite` shared between all catalogs before 1.50.

**How the server decides,** in this order:

1. **`INDEX_SERVER_STORAGE_BACKEND` set** always wins and is never recorded. `json` serves the
   folder. Any other value than `json` or `sqlite` means `json`, with a WARN. With `sqlite`, the
   database is `INDEX_SERVER_SQLITE_PATH` when set; otherwise as in steps 2 and 3, except that a
   catalog whose record says JSON gets its own database (the switch imports its folder), and a
   catalog with entries in the shared `data/index.db` and no record stays on it, as in 1.42.x.
2. **The record.** With the variable unset, the server records what it used in
   `<STATE_ROOT>/data/storage-backend/catalog-<hash>.json`, and keeps using it while that place
   holds your entries, while nothing anywhere holds any, or while any database cannot be read
   (a locked or busy database never changes a decision).
3. **Where your entries are,** when there is no record, or its place no longer holds any while
   another place does: this catalog's own database, if it holds entries or cannot be read (only
   1.50 creates one); else the folder, if it holds entries (any 1.42.x JSON catalog): **json**,
   whatever any database holds; a database left behind by an earlier SQLite trial is named in
   the WARNING, never served instead, because it may hold older copies and entries you have
   since removed; else the shared `data/index.db`, if it holds entries; else a new catalog:
   **sqlite** on its own database (**json** if `node:sqlite` cannot open a database).

**Nothing older is served without a warning.** When the place served and another place hold
the same entry with different content (`sourceHash`), and the other copy was written later
(`updatedAt`), the WARNING says so: "<place> holds newer copies of N entries than the ones
served (e.g. …)", with the setting that shows them. A start that serves a different place than
the last start (for example after you set or unset `INDEX_SERVER_STORAGE_BACKEND`) also names
the entries served now that the last place does not hold, which you may have removed there;
that notice is given at the start that switches. Entry files are compared through a cache of
their stamps, so a start reads only the files that changed since; the first start of a large
catalog that both a folder and a database hold can take several seconds (about 9 s for 20,000
entries on Windows), later starts a fraction of a second.

**Nothing is hidden without a warning.** Whatever was chosen, every entry the server can see
for this catalog that it does not serve (in the folder, this catalog's database, the shared
`data/index.db`, a recorded database, or the database of a moved catalog folder) is named in
one WARNING: where it is, how many, a few ids, and the setting that shows it. A database that
cannot be read is named too. The warning is in the startup line and in
`health_check.storage.warning`, and it stays on every start, also after new writes, until you
resolve it (switch, import with `index_import`, or remove what you do not need). When every
entry is shown there is no warning, only the reason in the startup line.

**A database that cannot be used** (locked, busy, corrupt, or written by a newer index-server):
nothing is recorded and the decision stays; it is never replaced by a different database. If it
is this catalog's database, reads fall back to the JSON files (which may be stale), writes are
refused, and `health_check.status` is `degraded`; it is also `degraded` when this catalog's own or
recorded database cannot be read and another one is served. A database with a newer catalog
schema is refused with a message naming it and is never changed: run the newer build, or point
`INDEX_SERVER_SQLITE_PATH` elsewhere. Repair or restore a corrupt file from the backups.

**A catalog folder synced between machines** (git, OneDrive, Dropbox and the like). A JSON
catalog is its folder, so syncing the folder syncs the catalog. A SQLite catalog is not: its
entries are in a database under the state root of each machine, and its folder holds only the
seed files and the `.index-server-catalog` marker. A second machine that receives the folder
starts an empty catalog of its own, without a warning, because nothing there says otherwise.
For a synced catalog, set `INDEX_SERVER_STORAGE_BACKEND=json` on every machine (an existing
JSON catalog already stays JSON), or keep SQLite on one machine and move entries with
`index-server --storage-export-json <dir>` and `index_import`.

**The record** is written atomically (temp file, then link); the first of several servers
starting together wins, and the others adopt its decision. An unreadable record is moved aside
(`*.unreadable-<time>`) and written again, and the startup line says so. A read-only start
(`INDEX_SERVER_MUTATION=0`) writes nothing and reaches the same answer from the same files. The
server logs one line, for example:

```text
[storage] backend=sqlite db=<STATE_ROOT>/data/catalogs/default/index.db (recorded now: default for a new catalog: <STATE_ROOT>/instructions holds no entries; recorded in <STATE_ROOT>/data/storage-backend/catalog-….json) catalog=<STATE_ROOT>/instructions (INDEX_SERVER_DIR unset; no catalog of your own in the working directory, so the catalog lives under the state root)
```

It is a WARN, ending in `WARNING: …`, whenever there is something to act on. `health_check`
returns the same answer as `storage: { backend, source, reason, recordFile, catalogDir,
sqlitePath, warning?, note? }` (`source` is `env`, `recorded` or `detected`), and the dashboard
header shows it as the **Storage** chip. When `INDEX_SERVER_PROFILE=experimental` filled in the
variable, the reason says so.

**Where the catalog is when `INDEX_SERVER_DIR` is unset.** Up to 1.42.x it was always
`<cwd>/instructions`, so an MCP client starting the server inside a project created an
`instructions/` folder there, and each folder was a separate catalog. From 1.50.0 a
`<cwd>/instructions` that holds your own entries is still used. If the state-root catalog also
holds entries, that is a different catalog: the startup line notes it (a WARN on the catalog's
first start, then INFO) and `health_check.storage.note` carries it; a folder holding only seed files (which 1.42.x wrote on every
start) or unrelated JSON files is not a catalog, and the catalog is then
`<STATE_ROOT>/instructions`, one per user wherever the server starts. Set `INDEX_SERVER_DIR`
to choose explicitly. A leading `~` in this and the other path settings means your home
directory (MCP clients pass values without a shell). If an older version already created a
literal `~` folder for the same value and the home path does not exist, that folder keeps
being used and the server prints a `[paths]` WARN saying so.

**Usage counters on the JSON backend follow the working directory.** A JSON catalog keeps its
usage counters in `<cwd>/data/usage-snapshot.json` (as 1.42.x did), so starting the server from
two folders on the same JSON catalog splits the counts, and creates `data/` in each folder. Set
`INDEX_SERVER_USAGE_SNAPSHOT_PATH` to one absolute path to share them. On SQLite, usage lives in
the database.

#### Switching backends

Changing the setting alone never moves data.

**JSON to SQLite.** Start once without the variable (a JSON catalog is recorded as JSON), then
set `INDEX_SERVER_STORAGE_BACKEND=sqlite` and leave `INDEX_SERVER_SQLITE_PATH` unset. The catalog
gets a new database of its own, and the first start imports the JSON folder into it once
(entries, archive, revision history, and usage counts from the usage snapshot the server can
see; `INDEX_SERVER_SQLITE_MIGRATE_ON_START`, on by default). The JSON files are left in place.
Without a record (a catalog that 1.50 never started), `sqlite` means what it meant in 1.42.x:
the shared `data/index.db` when it holds entries, and the folder entries it lacks are named in
the WARNING, which also says to set `INDEX_SERVER_SQLITE_PATH` to a new file to import the folder
into a database of its own instead. A database that already holds entries is never
imported into (the WARNING names what it lacks; `index_import` brings it in).

**First start after an upgrade: catalog preparation.** Before anything reads or writes a catalog,
the server prepares it once: it takes the pre-upgrade snapshot (`<backups>/pre-upgrade-*`, with
`RESTORE.txt`), refreshes the starter entries, and then rewrites older JSON records to the current
schema or, on SQLite, imports the JSON folder. This runs in the background: `initialize`,
`tools/list`, prompts and `health_check` answer at once, and `health_check` reports
`status: degraded` with `catalog.reason: catalog_preparing` and its progress until it is done.
A tool that needs the catalog waits up to 1.5 s, then returns JSON-RPC error `-32010` "The catalog
is still being prepared (importing: N of M) ... Retry in about 2 s" (HTTP: 503 with `Retry-After`).
Nothing is read or written then, so retry. The dashboard answers the same way: every `/api`
route that reads or writes the catalog or opens its database (instructions, search, usage,
embeddings, backup, restore, reset, groom, the SQL console, the admin maintenance routes) returns
503 `catalog_preparing` with `Retry-After` until the catalog is prepared; status, metrics, logs,
messaging and feedback answer at once. A snapshot is taken whenever an older catalog is
about to be upgraded and no snapshot of that exact state exists (so a second upgrade after a
rollback gets its own). If it cannot be written, the catalog is not upgraded: preparation fails
with a retryable error naming the backups folder and the reason (`health_check`:
`catalog.failure.code: "snapshot_unwritable"`), retried at most every 30 s. Fix the folder, or
set `INDEX_SERVER_UPGRADE_WITHOUT_SNAPSHOT=1` to upgrade without a way back. The setting goes in
the `env` of the server's entry in the MCP client configuration, and takes effect only after the
client (or the server) is restarted: the retries re-check the backups folder, not the settings. If the catalog's own
database cannot be used (damaged, or written by a newer index-server) and the JSON folder holds
entries, the catalog is served read-only from that folder: reads work and may be older than the
database, every write is refused, and `health_check` reports `status: degraded` with
`catalog.reason: read_only_fallback` and what to do (restore the database from a backup, or run
the version that wrote it, then restart). With no entries in the folder, preparation fails with
`catalog.failure.code: "catalog_db_unusable"` and the same advice. Every step reports "N of M"
(files copied, records upgraded, rows imported); a preparation that shows no progress for
10 minutes is stopped and fails with `catalog.failure.code: "worker_timeout"`, and is retried
like any other failure. One process prepares a catalog at a time, under a
lock file beside the catalog (`<database>.prepare.lock`, or `.index-server-prepare.lock` in a JSON
catalog folder) that the operating system releases when that process ends; others wait for it.
Do not delete that file while a server runs: on Linux and macOS an open file can be deleted, and
the holder then stops its preparation before the next change (`catalog.failure.code:
"lock_lost"`) and retries, because another process could take a new lock at the same path. If preparation fails, writes stay refused and it is retried on the next call and the
next start. Like SQLite itself, this needs a file system with working locks: do not share a catalog
between machines over a network folder that does not support them.

**SQLite to JSON.** Export, then switch:

```bash
index-server --storage-export-json /path/to/new-json-catalog
# or, without a global install:
npx @jagilber-org/index-server --storage-export-json /path/to/new-json-catalog
```

Run it with the same `INDEX_SERVER_STATE_ROOT`, `INDEX_SERVER_DIR` (or from the same working
folder) and `INDEX_SERVER_SQLITE_PATH` as the server, so it exports this catalog's database; it
names the database it read. Run it with the same `INDEX_SERVER_USAGE_SNAPSHOT_PATH`, or from
the folder the JSON server will start in, so the usage snapshot lands where the JSON server
reads it (the counts are also kept in each exported entry). It writes active entries, archived
entries, revision history and usage counters and prints the two settings to start with:
`INDEX_SERVER_STORAGE_BACKEND=json` and `INDEX_SERVER_DIR=<that folder>`. It refuses a folder
that holds ids the export does not contain (entries deleted in SQLite would come back), and
deletes nothing: export into an empty folder. It reads a copy of the database, so the database
is not changed, not even an older one's schema; a catalog whose import has not finished is
refused. To go back,
start with `INDEX_SERVER_STORAGE_BACKEND=sqlite` and the original `INDEX_SERVER_DIR`.

**The record.** The startup line and `health_check.storage.recordFile` name it. Beside it,
`catalog-<hash>.served.json` holds what the last start actually served (explicit settings
included; it is never a decision), and `catalog-<hash>.stamps.json` caches the `updatedAt` and
`sourceHash` of entry files so a start does not read files that did not change. Do not delete
the record to "reset" a catalog: without it, a catalog that holds entries in more than one place
is decided again from where its entries are, which may not be the place you used last. Switch
with `INDEX_SERVER_STORAGE_BACKEND` instead.

**Backend selection example:**

```jsonc
{
  "mcpServers": {
    "Index": {
      "command": "node",
      "args": ["<user-data-dir>/index-server/dist/server/index-server.js"],
      "env": {
        "INDEX_SERVER_STORAGE_BACKEND": "sqlite",
        "INDEX_SERVER_SQLITE_PATH": "C:/mcp/data/index.db",
        "INDEX_SERVER_SQLITE_MIGRATE_ON_START": "1",
        "INDEX_SERVER_DIR": "<user-data-dir>/index-server/instructions"
      }
    }
  }
}
```

**SQLite with vector embeddings example:**

```jsonc
{
  "mcpServers": {
    "Index": {
      "command": "node",
      "args": ["<user-data-dir>/index-server/dist/server/index-server.js"],
      "env": {
        "INDEX_SERVER_STORAGE_BACKEND": "sqlite",
        "INDEX_SERVER_SQLITE_PATH": "C:/mcp/data/index.db",
        "INDEX_SERVER_SQLITE_VEC_ENABLED": "1",
        "INDEX_SERVER_SEMANTIC_ENABLED": "1",
        "INDEX_SERVER_DIR": "<user-data-dir>/index-server/instructions"
      }
    }
  }
}
```

**Notes:**

* With nothing configured, a new install uses `sqlite`; an install that already serves a JSON catalog stays on `json`.
* Both backends need the built-in `node:sqlite` module (the activity database uses it on either backend). Every Node version in the package `engines` range has it. Without it, the server stops at startup with one line naming the supported range.
* The `sqlite-vec` extension requires Node.js ≥ 22.13.0 (uses `DatabaseSync.loadExtension()`).
* When `INDEX_SERVER_SQLITE_VEC_ENABLED=1`, embeddings are stored in a separate SQLite database (`<STATE_ROOT>/data/embeddings.db`) using a `vec0` virtual table for native KNN search. If sqlite-vec fails to load, embeddings fall back to JSON storage automatically.
* When `INDEX_SERVER_SQLITE_MIGRATE_ON_START=1` (default), existing JSON instructions from `INDEX_SERVER_DIR` are imported into an empty SQLite database once, on first startup, and `migrated_at` is recorded in the DB. After that the DB is the only source of truth: the JSON files are never imported again, and the cross-process change signal is the DB's `index_version` row rather than `<dir>/.index-version` (#683).
* SQLite backend stores instructions, messages, and usage data in a single `.db` file.
* WAL mode creates two companion files (`*.db-wal` and `*.db-shm`) alongside the database — include all three in backups.
* To move back from SQLite to JSON, see [Switching backends](#switching-backends).

**SQLite backup considerations:**

* With WAL enabled, the database consists of three files: `index.db`, `index.db-wal`, and `index.db-shm`.
* For consistent backups, either: (a) use SQLite's `.backup` command, (b) copy all three files atomically, or (c) run `PRAGMA wal_checkpoint(TRUNCATE)` before copying the main `.db` file.
* Auto-backup (`INDEX_SERVER_AUTO_BACKUP`) covers the `sqlite` backend too (#686): each backup is a directory holding `VACUUM INTO` snapshots of `index.db` and, for the newest `INDEX_SERVER_AUTO_BACKUP_EMBEDDINGS_MAX_COUNT` backups, `embeddings.db` (see [Backup](#backup)). The dashboard restores such a directory, a manual backup, or a zip holding `index.db` through the shared restore primitive (#759, #765). The points above apply only when you copy the files yourself.

#### Choosing a storage backend

Both backends are stable and supported. SQLite is the default for new installs. JSON stays
available, and existing JSON catalogs are not converted automatically. SQLite is the better fit when atomic database state,
FTS5/SQL diagnostics, or concurrent mutation behavior matters more than
file-per-instruction inspectability, and it is recommended for catalogs whose entries
are edited heavily: it reads revision history faster and keeps it in the database
instead of one file per revision
([revision_history.md](revision_history.md#json-or-sqlite-for-heavily-edited-catalogs)).
Warm dashboard reads are largely served
from loaded index state, so a small latency difference alone is not proof that one
storage backend is generally faster.

Compare two live targets with the passive benchmark:

```pwsh
node scripts/perf/backend-compare.mjs `
  --left-url https://localhost:8787 --left-label json `
  --right-url https://localhost:8687 --right-label sqlite `
  --insecure --output backend-comparison.json
```

The report records backend/version metadata, catalog-count and payload drift, p50/p95/p99
latency, and limitations. Use equivalent catalogs and settings. Also validate cold start,
migration, writes, concurrency, backup/restore, recovery, and rollback on isolated copies;
the passive benchmark intentionally does not mutate either target. See
[`scripts/perf/README.md`](../scripts/perf/README.md) for the full decision checklist.

#### Revision History

Content revision history ([revision_history.md](revision_history.md)) is **on by default**; set `INDEX_SERVER_REVISION_HISTORY_ENABLED=0` to turn it off. With it on, every content-changing write keeps the content it replaced as a revision: `index_add` overwrite, `index_patch`, `index_governanceUpdate`, `index_import`, `index_enrich`, `index_repair`, `index_groom`, `index_normalize`, `promote_from_repo`, dashboard edits (active and archived), `index_restore` with `restoreMode: "overwrite"`, `restoreRevision`, `index_remove` with no `mode`, stale-seed upgrades and loader auto-split. A write that changes no content keeps nothing. Revisions are read through the `index_dispatch` actions `listRevisions`, `getRevision`, `diffRevisions` and `revisionStatus`, and changed through the admin-tier `restoreRevision` and `pruneRevisions` ([tools.md](tools.md#revision-history-reads)). What changes on upgrade, how to opt out and how to roll back are in [revision_history.md, "Upgrading"](revision_history.md#upgrading-revision-history-is-on-by-default); capacity planning and the incident runbook for a leaked secret or personal data are on the same page.

> **Editing current content does not erase history.**
>
> Editing or removing an instruction does not erase its earlier versions. With revision history on, previous content is kept and stays readable through `index_dispatch getRevision` by any client that can call this server.
>
> - **Entries that still exist, including archived entries** (`index_archive`, or `index_remove` with `mode: "archive"`): by default the newest 50 earlier versions are kept **with no time limit**, and older versions are pruned once they are more than 365 days old (`INDEX_SERVER_REVISION_MAX_PER_ENTRY`, `INDEX_SERVER_REVISION_RETENTION_DAYS`).
> - **Entries removed without archiving** (`index_remove` with no `mode`): the removed content is kept as one more earlier version, and earlier versions are pruned once they are more than 365 days old.
> - Pruning runs only while a server with mutations enabled is running. Turning revision history off stops new versions from being kept; it does not delete history that already exists.
>
> An edit that changes the body also replaces the live `semanticSummary` with one derived from the new body: always for an `index_patch` body op, and for `index_add` with `overwrite: true` unless that call sends its own `semanticSummary`. A hand-written summary is replaced too. This changes the live record only, and only the body and its summary. Text you edit out stays in history until you purge it, and stays in the live record in every field you did not clean yourself: `title`, `rationale`, `changeLog` summaries, and any `semanticSummary` you send with the edit.
>
> To erase an entry's earlier versions now and keep the entry, use `index_dispatch pruneRevisions { id, purgeAll: true, confirm: true, dryRun: false }` (see the [incident runbook](revision_history.md#incident-runbook-a-leaked-secret-or-personal-data)). That works for any entry, including one already removed. To remove an entry together with its history, use `index_remove` with `mode: "purge"`; for an archived entry, use `purgeArchive`.
>
> Purging removes history from the live index only. It does not reach backups, exports, or data the storage engine or file system may still hold. On the JSON backend, history is stored in `.revisions/` inside the instructions directory. If you sync, share or version-control that directory, exclude `.revisions/`, or history leaves the machine with it. **If the content was a credential, rotate it. Purging is not a substitute.**
>
> The retention defaults are engineering defaults, not a records-retention policy. The operator is the data controller and is responsible for retention and erasure obligations (see [PRIVACY.md](../PRIVACY.md#data-controller)).

| Flag | Default | Scope | Description |
|------|---------|-------|-------------|
| `INDEX_SERVER_REVISION_HISTORY_ENABLED` | on | restart | Capture a revision of the prior content on every content-changing write. Accepts `1/true/yes/on` and `0/false/no/off`; any other value fails startup, and an empty value counts as unset (on). `0` stops capture and deletes no history. Editable in the dashboard. |
| `INDEX_SERVER_REVISION_MAX_PER_ENTRY` | `50` | restart | Count floor: the newest N revisions of a live or archived entry are kept with no time limit. Integer ≥ 1. |
| `INDEX_SERVER_REVISION_RETENTION_DAYS` | `365` | restart | Revisions outside the newest `MAX_PER_ENTRY` are pruned once older than this. A revision is pruned only when it is both older than this and outside the newest `MAX_PER_ENTRY`. Integer ≥ 1. |
| `INDEX_SERVER_REVISION_HARD_CAP_PER_ENTRY` | `1000` | restart | Per-entry ceiling, pruned oldest-first even inside the window. Integer ≥ `INDEX_SERVER_REVISION_MAX_PER_ENTRY`. |
| `INDEX_SERVER_REVISION_CLEANUP_INTERVAL_MS` | `86400000` | restart | Retention pass interval. Integer from 60000 to 2^31−1 (about 24.8 days, the Node timer limit; a larger value would make the pass run every 1 ms). |

All five are editable in the dashboard Configuration panel, where they are marked experimental. Each is read at startup, so a change takes effect on the next restart.

**Validation.** An invalid value is **rejected, not replaced by the default**: these values decide how long edited or removed content is kept, so a typo must not silently change that. Numbers must be plain decimal digits, so `1.5`, `1e3` and `-5` are rejected; an empty value counts as unset. Startup fails with a message naming the variable and value. When the hard cap is below `MAX_PER_ENTRY`, the message names both values and says which one is the default. A bad value saved from the dashboard is ignored for that boot and named on stderr (boot overlay recovery). The values are validated even with capture off, because retention and purge run whenever history exists.

**Retention pass.** The server runs one pass shortly after it starts, then one every `INDEX_SERVER_REVISION_CLEANUP_INTERVAL_MS`, with capture on or off. It never runs under `INDEX_SERVER_MUTATION=0`, and nothing is pruned while the server is stopped.

- A revision is pruned only when it is **both** older than `RETENTION_DAYS` (exactly `RETENTION_DAYS` old is kept) **and** outside the newest `MAX_PER_ENTRY` kept revisions of its entry. The current record is not a revision and does not count. Because of this floor, an entry with `MAX_PER_ENTRY` or fewer revisions keeps its whole history with no time limit.
- An entry with no current and no archived record (removed without archiving) is pruned by age alone.
- Above `HARD_CAP_PER_ENTRY` kept revisions, the oldest are pruned down to the cap even inside the window, by the write that captured the extra revision and by every pass. Each capped entry gets one WARN log line and one `revision_hard_cap` audit row (counts only, no content) per pass, and at most one more between passes from capture-time pruning. The `revisions:hardCap` counter adds one per revision the cap prunes, in a pass or at capture; the `hardCapped` metric counts the WARN notices instead.
- **The cap bounds the number of an entry's revisions, not their bytes.** Every revision carries the entry's whole `changeLog`, so each further edit of an entry at the cap adds about `HARD_CAP_PER_ENTRY` × (one `changeLog` entry) bytes: about 98 kB per edit at the default 1,000 with auto-bump summaries. One entry edited 1,010 times with 50,000-character bodies holds 101.1 MB of history, and 295.6 MB after 3,000 edits. Two levers:
  - Per-entry bytes scale with `INDEX_SERVER_REVISION_HARD_CAP_PER_ENTRY`: lowering the cap lowers the growth per edit in proportion, and the bytes an entry holds at the cap by somewhat less (after 1,010 edits of 50,000-character bodies, about 63 MB at a cap of 500 against 101 MB at 1,000).
  - The byte metrics show the growth: `captured.bytes` against `pruned.bytes` in the `revisions` object of `metrics_snapshot` (and the dashboard's `GET /api/metrics`). See [revision_history.md](revision_history.md#metrics).
- **JSON limit: reading the history of an entry at the cap is slow.** On the JSON backend, `listRevisions` reads every kept revision file of the entry, so its cost grows with the kept count and the snapshot size: about 80 ms at 1,000 kept revisions of a 50,000-character body, against 4 ms at 50 (median, measured). **Use the SQLite backend for catalogs with entries edited hundreds of times.** This is mostly a read cost. On JSON, a write to an entry at the cap also prunes, and costs about 3 ms more (median) than an ordinary write.
- Pruning always takes the oldest revisions first, as one unbroken run, and appends a `pruned` timeline event recording where it stopped. Timeline events are pruned by age alone, except the newest `pruned` event. When a removed entry's last revision is pruned, all of its events go with it, the newest `pruned` event included.

**Previewing a policy (the dry-run report).** Check what retention would delete before you change a value: a lower value takes effect at the first pass after the restart, shortly after start.

| To see | Call | Returns |
|---|---|---|
| The policy in force, and how much it would prune now | `index_dispatch revisionStatus {}` | `policy` (the four retention values), `totals { ids, revisions, bytes }`, `pendingPrune` (revisions the policy would prune now), `lastCleanup { at, durationMs, pruned }` (`null` before this process's first pass) |
| Which revisions of which entries it would prune | `index_dispatch pruneRevisions { dryRun: true }` | `wouldPrune: [{ id, revisions: [first, last] }]` and `hardCapped`: exactly what a real pass with the same values would prune. Writes nothing. |
| One entry | either call with `id` | the same, for that entry |
| A proposed `MAX_PER_ENTRY` of N with a `RETENTION_DAYS` of D | `index_dispatch pruneRevisions { dryRun: true, keepLatest: N, before: "<now minus D days, ISO 8601>" }` | what a pass with those values would prune from **live and archived** entries. For removed entries it under-reports: `keepLatest` keeps their newest N too, where the policy prunes them by age alone. The hard cap stays at its current value. |

`pruneRevisions` is an admin-tier mutation, so even its dry run is refused under `INDEX_SERVER_MUTATION=0`; `revisionStatus` is a read and still answers. Neither reports the timeline events a pass would prune.

**With capture off** (`INDEX_SERVER_REVISION_HISTORY_ENABLED=0`), no write keeps a revision or appends a timeline event. Everything that keeps revision numbering safe, or stops retention from becoming permanent, still runs:

| Still runs with capture off | Why |
|---|---|
| `contentRevision` compare-and-swap, and the per-entry high-water record on every deletion | A removed and re-added entry never reuses a revision number, so an old `expectedRevision` cannot match new content. |
| Every purge path erases history: `index_remove` with `mode: "purge"` or `purge: true`, `purgeArchive`, and `pruneRevisions { purgeAll }` | Turning capture off never blocks erasure. |
| The retention pass, whenever history exists | Turning capture off never extends retention. |
| The read actions | History kept earlier stays readable. They report `captureEnabled: false`. |

Revision numbers still advance while capture is off, but the versions they number are not stored. The first revision kept for an entry afterwards declares the missing range as a gap (`listRevisions` item `gap`, `revisionStatus` `declaredGaps`). The same happens for an entry first edited before capture was ever on.

**Where history is stored.**

- **SQLite:** in the catalog database (`INDEX_SERVER_SQLITE_PATH`), tables `instruction_revisions`, `instruction_revision_events` and `instruction_revision_hwm`. History is not in the full-text index, so `index_search` never finds text that exists only in history.
- **JSON:** in `.revisions/` inside the instructions directory (`INDEX_SERVER_DIR`): one directory per entry holding a file per revision and an `events.jsonl`, plus `_hwm/` (high-water records: an id and a number), `_journal/` (crash-recovery intents) and `_locks/` (transient). The loader and the other directory scanners read only top-level `*.json`, so they never see it.
- **If a JSON instructions directory is synced, shared or version-controlled, exclude `.revisions/`.** Add a `.revisions/` line to that directory's `.gitignore`, or to the sync tool's exclude list. Otherwise every earlier version, including text you edited out or removed, leaves the machine with it.
- **Exclude the server's own dot files there too.** The server also writes these into a JSON instructions directory; they belong to this machine's server, not to the catalog:
  - `.index-server-prepare.lock`: the catalog's preparation lock. If `git clean` or a sync tool deletes it while a server prepares the catalog, a second process can start preparing too until the first notices (within about a quarter of a second) and stops with `lock_lost`.
  - `.index-server-prepare-progress`: the preparing process's "N of M", for other processes.
  - `.index-server-prepared`: the mark that the catalog was prepared (snapshot, upgrade, import) on this machine.
  - `.index-server-upgrading`: present while an upgrade is under way; it names the snapshot the upgrade started from.
  - `.index-server-catalog`: the marker that names this folder's SQLite database under the state root (SQLite backend).
  - `.index-version`: the change signal other processes watch.

  A `.gitignore` for a JSON catalog folder: `.revisions/`, `.index-server-*` and `.index-version`. Keep `.archive/`: it holds the archived entries.
- A revision or event has an `actor` field. This build never sets it (it is always `null`), and it is never derived from the OS account, host name or IP address.

**Backups and migration.** SQLite auto-backups (`VACUUM INTO`) copy the whole database, **including history**. JSON periodic auto-backups **also include history**: beside the top-level `*.json` they carry `.revisions/` (never `_locks/` or temporary files) and the archived records in `.archive/`. The pre-mutation zips written before a purge or a bulk change still copy only top-level `*.json`. A dashboard restore of a JSON backup that carries history **replaces** `.revisions/` rather than merging into it, after a pre-restore safety zip that includes the existing history. A JSON ↔ SQLite migration copies records with their `contentRevision`, the high-water records, every revision and event, and the capture-state log; it deletes nothing from the source. Details, including the history-inclusive export and import: [revision_history.md](revision_history.md#backups-export-import-and-migration).

#### Preflight

| Flag | Default | Scope | Description |
|------|---------|-------|-------------|
| `INDEX_SERVER_PREFLIGHT_MODULES` | `mime-db,ajv,ajv-formats` | runtime | Modules to verify during preflight. |
| `INDEX_SERVER_PREFLIGHT_STRICT` | off | runtime | Strict preflight mode (fail on missing modules). |

#### Diagnostic / Test Flags

| Flag | Default | Scope | Description |
|------|---------|-------|-------------|
| `INDEX_SERVER_STRESS_DIAG` | off | test harness | Activate heavy fuzz/fragmentation/stress tests. |
| `INDEX_SERVER_STRESS_MODE` | off | test harness | Enable stress mode (forces full list scan). |
| `INDEX_SERVER_MINIMAL_DEBUG` | off | diagnostic | Minimal debug mode. |
| `INDEX_SERVER_TEST_MODE` | (none) | test | Test mode: `coverage-fast`, `coverage-strict`, etc. |
| `INDEX_SERVER_TEST_STRICT_VISIBILITY` | off | test | Strict visibility checks in tests. |
| `INDEX_SERVER_ADD_TIMING` | off | test | Log timing for add operations. |
| `INDEX_SERVER_EVENT_SILENT` | off | runtime | Suppress Index event notifications. |
| `INDEX_SERVER_LOAD_WARN_MS` | (none) | runtime | Warn if index load exceeds this duration (ms). |
| `INDEX_SERVER_MAX_FILES` | (none) | runtime | Maximum Index files (JSON-backend performance limit). The JSON → SQLite migration ignores it: SQLite has no file cap. |

#### Session Persistence

| Flag | Default | Scope | Description |
|------|---------|-------|-------------|
| `INDEX_SERVER_SESSION_PERSISTENCE_ENABLED` | off | runtime | Enable session persistence to disk. |
| `INDEX_SERVER_SESSION_PERSISTENCE_DIR` | (none) | runtime | Session persistence directory. |
| `INDEX_SERVER_SESSION_PERSISTENCE_INTERVAL_MS` | (none) | runtime | Session save interval (ms). |
| `INDEX_SERVER_SESSION_DEDUPLICATION_ENABLED` | off | runtime | Enable session deduplication. |
| `INDEX_SERVER_SESSION_BACKUP_INTEGRATION` | off | runtime | Integrate sessions with backup system. |
| `INDEX_SERVER_SESSION_MAX_HISTORY_ENTRIES` | (none) | runtime | Max session history entries. |
| `INDEX_SERVER_SESSION_MAX_HISTORY_DAYS` | (none) | runtime | Max session history retention days. |
| `INDEX_SERVER_SESSION_MAX_CONNECTION_HISTORY_DAYS` | (none) | runtime | Max connection history days. |
| `INDEX_SERVER_ADMIN_MAX_SESSION_HISTORY` | (none) | runtime | Admin dashboard max session history. |

#### Miscellaneous

| Flag | Default | Scope | Description |
|------|---------|-------|-------------|
| `INDEX_SERVER_STATE_DIR` | `<STATE_ROOT>/data/state` | runtime | State directory for runtime data. |
| `INDEX_SERVER_TIMING_JSON` | (none) | runtime | Path to timing configuration JSON. |
| `INDEX_SERVER_FORCE_REBUILD` | off | runtime | Force Index rebuild on startup. |
| `INDEX_SERVER_ADMIN_API_KEY` | (none) | runtime | **The only authentication control that is enforced.** Admin API key for dashboard authentication. When set, all mutation endpoints (POST/PUT/DELETE) require `Authorization: Bearer <key>`. When unset, localhost requests pass through without auth; remote requests to mutation endpoints are blocked (403). GET routes are always open. Independently of the key, every dashboard request first meets the request-origin guard (`src/dashboard/server/middleware/requestOriginGuard.ts`): a `Host` that is not loopback, an IP literal, the bind host or listed in `INDEX_SERVER_DASHBOARD_ALLOWED_HOSTS` is refused (DNS rebinding), and a `POST`/`PUT`/`PATCH`/`DELETE` is refused unless its `Origin` (or, absent that, `Referer`) is same-origin or it carries an `X-Index-Server` or `Authorization` header (CSRF). Non-browser clients should send `X-Index-Server: 1`. Enforced at `src/dashboard/server/routes/adminAuth.ts:22` and `WebSocketManager.ts:148`. |
| `INDEX_SERVER_FEEDBACK_DIR` | `<STATE_ROOT>/feedback` | runtime | Directory for feedback data storage. |
| `INDEX_SERVER_FEEDBACK_MAX_ENTRIES` | 1000 | runtime | Maximum feedback entries to store before rotation. |

#### Removed / not implemented — setting these does nothing

These were documented as ordinary runtime settings. **No code path reads any of
them**. They are listed here rather than silently deleted, because an
operator who already has one in an `mcp.json` needs to know it is inert; the
`config-parity` gate now prevents a new one from appearing.

| Flag | Status |
|------|--------|
| `INDEX_SERVER_REQUIRE_AUTH_ALL` | **Never implemented.** Documented as "require authentication for all operations"; nothing consults it. Setting it to `1` authenticates nothing. Use `INDEX_SERVER_ADMIN_API_KEY`. |
| `INDEX_SERVER_AUTH_KEY` | **Never implemented.** Documented as an authentication API key; nothing consults it. `SECURITY.md` already calls it an "experimental placeholder"; this table said otherwise. Use `INDEX_SERVER_ADMIN_API_KEY`. |
| `INDEX_SERVER_LOG_SEARCH` | Removed. Appears only in the flag allow-list. |
| `INDEX_SERVER_LOG_TOOLS` | Removed. `src/server/registry.ts:34` records that tool lifecycle logging was "previously gated by" it and is now unconditional. |
| `INDEX_SERVER_LOG_MUTATION` | Removed. Catalog metadata only. |
| `INDEX_SERVER_METRICS_MAX_FILES` | **Never implemented.** Metrics file rotation does not exist; `720` is a `MetricsCollector` constructor default. Still offered as editable in the dashboard Configuration panel. |
| `INDEX_SERVER_TRACE_ALL` | Removed. Use `INDEX_SERVER_TRACE_CATEGORIES`. |
| `INDEX_SERVER_TRACE_DISPATCH_DIAG` | Superseded by `INDEX_SERVER_TRACE=dispatchDiag`. |
| `INDEX_SERVER_VISIBILITY_DIAG` | Removed. Referenced only in a comment. |
| `INDEX_SERVER_IDLE_READY_SENTINEL` | Never implemented. Referenced only in a comment describing what it *would* do. |
| `INDEX_SERVER_BODY_MAX_LENGTH` | Removed. `runtimeConfig.ts:343-345` logs "no longer recognized" and ignores it. The configurable limit is `INDEX_SERVER_BODY_WARN_LENGTH`; the hard ceiling is not configurable. |

> **Why two of these matter more than the rest.** `REQUIRE_AUTH_ALL` and
> `AUTH_KEY` are *authentication* controls. An operator following this table
> could set both, see no error, and believe the surface was locked down while
> nothing was enforced — the worst failure mode a configuration document has.

#### Activity Log

The activity database powers the dashboard's usage-over-time charts. None of
these were documented before 1.42.0.

| Flag | Default | Scope | Description |
|------|---------|-------|-------------|
| `INDEX_SERVER_ACTIVITY_LOG` | on (off under a test runner unless `_ACTIVITY_DB` is set) | restart | Record tool invocations to the activity database. `0`/`off`/`false`/`no` disables. |
| `INDEX_SERVER_ACTIVITY_DB` | `<STATE_ROOT>/metrics/activity.db` | restart | Explicit activity database path. Precedence: this → `<INDEX_SERVER_METRICS_DIR>/activity.db` → the default. |
| `INDEX_SERVER_ACTIVITY_RETENTION_DAYS` | 90 | restart | Days of activity history retained. Non-finite or non-positive values fall back to the default. |
| `INDEX_SERVER_AUDIT_LOG` | on, at `<STATE_ROOT>/logs/audit.log` | restart | Instruction mutation audit log. **On by default** — an unset value means enabled, not disabled. A falsy value disables it; any other value is treated as a path (relative values resolve against `STATE_ROOT`). |

**Recovering a legacy activity database.** Before 1.42.0 the database
lived at `<install root>/metrics/activity.db`. On first open the server imports
from that file only rows older than the current database's oldest event, and
only from its own install root. History written by a *different* install, such
as dev runs out of a source checkout, or history that overlaps the current
database in time, is never imported automatically. When the legacy file still
holds events the automatic import could not take, that retention would keep and
that the current database does not already hold, the first open logs one `WARN`
with their count and both paths. Otherwise it logs an `INFO` that the file has
nothing left to recover, so the `WARN` stops once the merge below has run. To
merge it, stop the
server writing the target, then from an index-server source checkout run:

```sh
node scripts/deploy/merge-activity-dbs.mjs --dry-run --target <STATE_ROOT>/metrics/activity.db <legacy>/metrics/activity.db
node scripts/deploy/merge-activity-dbs.mjs --target <STATE_ROOT>/metrics/activity.db <legacy>/metrics/activity.db
```

The legacy file is opened read-only. Events are deduplicated on
`(ts, type, instruction_id, instance, correlation_id)` and samples on
`(catalog, ts)`, so distinct events in the same millisecond are all kept and a
second run reports `0 new activity rows, 0 samples`. Merged events older than
`INDEX_SERVER_ACTIVITY_RETENTION_DAYS` (default 90) are removed by the next
prune sweep, which runs when the server opens the database and then at most
every 6 hours as activity is written. Back up
the target first.
Do not copy the legacy file over the current one: that replaces the newer history.

#### Messaging

The inter-agent messaging subsystem. None of these were documented before 1.42.0;
see [messaging.md](messaging.md) for the tools and REST surface.

| Flag | Default | Scope | Description |
|------|---------|-------|-------------|
| `INDEX_SERVER_MESSAGING_ENABLED` | on | restart | Master switch. `0` removes all 11 `messaging_*` tools from `tools/list`, skips the dashboard REST routes, and hides the Messaging tab. |
| `INDEX_SERVER_MESSAGING_DIR` | `<STATE_ROOT>/data/messaging` | restart | Message store directory. Relative values resolve against `STATE_ROOT`, never CWD. Rejected at startup if it resolves inside the instruction catalog. |
| `INDEX_SERVER_MESSAGING_MAX` | 10000 | restart | Maximum retained messages. |
| `INDEX_SERVER_MESSAGING_SWEEP_MS` | 60000 | restart | TTL sweep interval (ms). |

#### Runtime Overrides & MCP Config Management

| Flag | Default | Scope | Description |
|------|---------|-------|-------------|
| `INDEX_SERVER_DISABLE_OVERRIDES` | off | restart | Disable the runtime override overlay entirely. |
| `INDEX_SERVER_OVERRIDES_FILE` | `./data/runtime-overrides.json` | restart | Override file location. Unlike the other state paths this one resolves against **CWD**, not `STATE_ROOT`. |
| `INDEX_SERVER_MCP_CONFIG_ROOT` | (current working directory) | runtime | Root directory written into generated MCP client configs. An explicit root passed to the operation wins. |
| `INDEX_SERVER_MCP_BACKUP_RETAIN` | 10 | runtime | Backups retained per managed MCP client config file. Non-positive and unparseable values fall back to the default. |
| `INDEX_SERVER_MANIFEST_PATH` | `<STATE_ROOT>/snapshots/index-manifest.json` | runtime | Explicit index manifest location. |
| `INDEX_SERVER_MANIFEST_WRITE` | on | restart | Write the manifest after each load. Any falsy value disables. |
| `INDEX_SERVER_MANIFEST_FASTLOAD` | off | restart | Experimental manifest-driven fast load. |
| `INDEX_SERVER_EVENT_BUFFER_SIZE` | 500 | restart | Capacity of the in-memory event ring. |
| `INDEX_SERVER_ENABLE_STDERR_BRIDGE` | off | restart | Route server logs through MCP `notifications/message` instead of raw stderr. Off by default: VS Code Insiders renders no visible channel for those notifications, so enabling it there produces complete log silence. |
| `INDEX_SERVER_BUFFER_RING_APPEND` | on | restart | Append-mode BufferRing persistence. `0` disables, `1` forces on. |
| `INDEX_SERVER_BUFFER_RING_PRELOAD` | off | restart | Preload persisted BufferRing contents at startup. `1` enables. |
| `INDEX_SERVER_SEARCH_OMIT_ZERO_QUERY` | off | runtime | Omit zero-result queries from search telemetry. |
| `INDEX_SERVER_AUTO_EMBED_ON_IMPORT` | on | restart | Compute embeddings automatically after import/restore when semantic search is enabled. |
| `INDEX_SERVER_GRAPH_INCLUDE_PRIMARY_EDGES` | on | runtime | Include primary-category edges in `graph_export`. |
| `INDEX_SERVER_GRAPH_LARGE_CATEGORY_CAP` | unlimited | runtime | Cap on nodes emitted for a single large category. Unset means no cap. |

### Lifecycle Hooks

Optional operator-configured commands that run **after** a committed instruction
CRUD mutation is durably written. Off by default — hooks fire only when at
least one non-empty command is configured. Dispatch enters through the single
mutation audit point, independently of whether audit-file output is enabled, so
every supported mutation path (`index_add`, `index_import`, `index_remove`,
`promote_from_repo`) uses the same classification and failure-isolation logic.

| Variable | Default | Reload | Description |
|------|---------|-------|-------------|
| `INDEX_SERVER_HOOK_ON_CREATE` | (none) | restart-required | Command run when a new instruction is created. |
| `INDEX_SERVER_HOOK_ON_UPDATE` | (none) | restart-required | Command run when an existing instruction is overwritten. |
| `INDEX_SERVER_HOOK_ON_REMOVE` | (none) | restart-required | Command run when instructions are removed. |
| `INDEX_SERVER_HOOK_ON_CHANGE` | (none) | restart-required | Catch-all command run for any committed mutation (also the only hook for bulk `import`/`promote`). |
| `INDEX_SERVER_HOOK_BLOCKING` | off | restart-required | When on, synchronously await each selected hook before the mutation call returns. Default is fire-and-forget. |
| `INDEX_SERVER_HOOK_TIMEOUT_MS` | 10000 | restart-required | Per-hook wall-clock timeout (ms), minimum 1. |
| `INDEX_SERVER_HOOK_MAX_CONCURRENT` | 4 | restart-required | Max concurrent in-flight hook processes, minimum 1; excess non-blocking dispatches are dropped with a WARN. |

The mutation context is delivered to the hook process through a documented set
of child-process environment variables and a stdin JSON payload; mutation data
is never interpolated into the command. See the
[Hook Input Contract](lifecycle_hooks.md#hook-input-contract) for the exact
output-variable names, payload schema, and consumer examples. Those variables
are hook outputs, not Index Server configuration inputs, so they are
intentionally excluded from the configuration catalog.

> **Security boundary:** the hook **command** comes from trusted operator
> configuration (env) only. Instruction content and tool parameters are never
> interpolated into the command — they are passed exclusively via the env vars
> and stdin JSON above — so hostile instruction data cannot inject shell
> commands. Hook failures are logged at WARN and isolated: they never corrupt
> index state or change the mutation result. Hook commands are intentionally
> **not** editable from the dashboard.

Delivery is at-most-once per selected command within the running process. Hooks
are not backed by a durable queue and are not retried. A process crash between
the committed write and child creation can lose a notification, so integrations
that require durable delivery must periodically reconcile from Index Server and
should process hook events idempotently. An operation-specific command and
`ON_CHANGE` both run for create/update/remove unless their command strings are
identical, in which case dispatch is deduplicated.

Example (fire a re-index webhook whenever anything changes):

```bash
INDEX_SERVER_HOOK_ON_CHANGE='curl -fsS -X POST https://hooks.example.test/reindex -H "Content-Type: application/json" --data-binary @-'
```

#### Windows PowerShell

Configure the variables in the same process environment that launches Index
Server, then restart the server:

```powershell
$env:INDEX_SERVER_HOOK_ON_CHANGE = 'pwsh -NoProfile -File "C:\automation\index-changed.ps1"'
$env:INDEX_SERVER_HOOK_TIMEOUT_MS = '15000'
$env:INDEX_SERVER_HOOK_MAX_CONCURRENT = '2'
npm start
```

The hook script can deserialize the structured stdin or child-environment JSON
without parsing shell arguments. The canonical PowerShell consumer example is
in the [Hook Input Contract](lifecycle_hooks.md#hook-input-contract).

#### MCP Client Launcher

For an MCP-managed process, put the values in the server definition's `env`
object. JSON environment values are strings:

```json
{
  "mcpServers": {
    "index-server": {
      "command": "node",
      "args": ["C:\\path\\to\\index-server\\dist\\server\\index-server.js"],
      "env": {
        "INDEX_SERVER_HOOK_ON_CHANGE": "pwsh -NoProfile -File \"C:\\automation\\index-changed.ps1\"",
        "INDEX_SERVER_HOOK_BLOCKING": "0",
        "INDEX_SERVER_HOOK_TIMEOUT_MS": "15000",
        "INDEX_SERVER_HOOK_MAX_CONCURRENT": "2"
      }
    }
  }
}
```

Restart the MCP client or the individual MCP server after changing the launch
environment.

#### Dashboard Visibility and Editing

The existing dashboard **Configuration** tab includes a **Lifecycle hooks**
summary with enabled/disabled state, configured-command count, blocking mode,
timeout, and concurrency. Directly below it, **Manage lifecycle hooks** provides
blank write-only fields for replacing the four command values. Existing command
text is redacted by the server and never pre-populated. Use **Clear** to disable
a configured hook. Commands can also be set through the launcher environment or
a configuration manager.

`INDEX_SERVER_HOOK_BLOCKING`, `INDEX_SERVER_HOOK_TIMEOUT_MS`, and
`INDEX_SERVER_HOOK_MAX_CONCURRENT` are available in the same management card.
All saved hook values require a server restart before taking effect.

See [Lifecycle Hooks](lifecycle_hooks.md) for the architecture, exact event
mapping, delivery guarantees, dashboard security model, and troubleshooting.

Operational guidance:

* Keep all diagnostic flags OFF for production unless actively debugging an issue.
* Dashboard environment variables are overridden by command line arguments.
* For security, dashboard should only be enabled on localhost (127.0.0.1) for local administration.
* Enable `INDEX_SERVER_STRESS_DIAG=1` locally or in a dedicated CI job (e.g., nightly) to exercise adversarial workloads without destabilizing standard PR validations.
* Never enable `INDEX_SERVER_INIT_FEATURES=initFallback` in production; it is purely for reproducing initialize starvation scenarios and is guarded by compliance tests.

### Stress / Adversarial Test Suite

The following spec files (and selective cases inside some files) are gated behind `INDEX_SERVER_STRESS_DIAG=1` to keep the default test run deterministic and fast:

* `handshakeFlakeRepro.spec.ts`
* `healthMixedReproLoop.spec.ts`
* `healthHangExploration.spec.ts` (mixed workload + escalated scenarios only)
* `healthMultiProcessStress.spec.ts`
* `dispatcherStress.spec.ts`
* `dispatcherFlakeStress.spec.ts`
* `concurrencyFuzz.spec.ts`

Run only the core deterministic suite (default):

```pwsh
npm test
```

Run all tests including stress (local or nightly CI):

```pwsh
npm run test:stress
```

Focus just on the gated stress specs:

```pwsh
npm run test:stress:focus
```

Minimal diagnostic reproduction:

```pwsh
npm run test:diag
```

Rationale: Segregating heavy concurrency / fragmentation tests avoids intermittent initialize starvation or off-by-one health count flakes from masking real regressions in routine PR validation while retaining full reproduction power on-demand.

### Manifest & Opportunistic Materialization (1.4.x)

The server persists a lightweight Index manifest (`snapshots/index-manifest.json`) after Index‑mutating operations, maintained via a centralized helper (`attemptManifestUpdate()`). Opportunistic in-memory materialization ensures an immediately added instruction is visible without a forced reload, eliminating prior add→get race windows. A formal JSON Schema (`schemas/manifest.schema.json`) documents the manifest snapshot independently of the instruction schema (`schemas/instruction.schema.json`). See **[manifest.md](manifest.md)** for full lifecycle, invariants, drift categories, and fastload roadmap.

Counters (scrape via existing metrics interface):

* `manifest:write` – successful manifest persisted
* `manifest:writeFailed` – write attempt threw
* `manifest:hookError` – upstream hook invocation failed

Log Line (INFO):

```text
[manifest] wrote index-manifest.json count=<entries> ms=<latency>
```

Environment Flags:

* `INDEX_SERVER_MANIFEST_WRITE=0` – skip all writes (counters suppressed) but continue normal instruction functionality. Use for diagnostics or perf profiling only.
* `INDEX_SERVER_MANIFEST_FASTLOAD=1` – (preview) trust an up‑to‑date manifest on startup to short‑circuit full body re‑hash when computing drift. Falls back automatically to the normal path if the manifest is missing / invalid / drift > 0.

Design Rationale:

* Central helper `attemptManifestUpdate()` now performs an immediate synchronous manifest write (Phase F simplification). Previous debounce logic was removed to guarantee determinism and eliminate timing races. (A future high‑churn mode could reintroduce batching behind an env flag if needed.)
* Separation of concerns: instruction files validated by `instruction.schema.json` (schemaVersion `9` — see `src/versioning/schemaVersion.ts`, which is the source of truth; this line said `6` before 1.42.0), manifest snapshot validated by its own schema (`manifest.schema.json`). No need to bump instruction `schemaVersion` when altering internal manifest representation.
* Additive only – no change in existing mutation semantics or instruction schema.

### Handshake Reliability (1.1.1)

All tests and clients MUST use the canonical MCP SDK initialize sequence:

1. Client spawns server process.
2. Server buffers early stdin until SDK ready (guards against dropped initialize in fast clients).
3. Client sends a single `initialize` (id=1). Helper may resend once if no frame observed (idempotent per spec).
4. Server responds with initialize result, then emits exactly one `server/ready`, optionally followed by `tools/list_changed`.

Test harness specs requiring direct process spawn MUST use the shared helper `performHandshake()` in `src/tests/util/handshakeHelper.ts` rather than bespoke timing loops. This ensures consistent startup behavior and eliminates intermittent initialize timeouts under parallel suite load.

Diagnostic flags affecting handshake (`INDEX_SERVER_INIT_FEATURES=initFallback`, `INDEX_SERVER_INIT_FEATURES=disableSniff`, `INDEX_SERVER_TRACE=handshake`) are for investigation only and MUST remain unset in production deployments.
