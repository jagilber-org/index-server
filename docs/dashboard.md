# Admin Dashboard Guide

The admin dashboard is the browser UI for monitoring and managing an Index Server catalog.

> Operational UI for monitoring and managing the index. Intended for administrators / maintainers – not general MCP clients. It is on by default and binds to `127.0.0.1`; turn it off with `INDEX_SERVER_DASHBOARD=0` or `--no-dashboard` where nobody uses it.

## Contents

- Overview
- Dashboard Panels
- Enabling the Dashboard
- Core Panels
  - System Health Card
  - instruction index
  - Instruction Editor
  - Live Log Tail
- Semantic Summaries
- UI Drift Snapshots (Playwright)
- Maintenance & Baseline Refresh
- Troubleshooting

---

## Overview

The dashboard exposes real‑time server metrics, instruction index state, and controlled mutation workflows. It is intentionally out-of-band from the MCP protocol to avoid polluting the runtime capability surface used by agents.

### Dashboard Architecture

```mermaid
---
config:
    layout: elk
---
graph TD
    Browser["Browser Client"] --> Express["Express Server<br/>(port 8787)"]
    Express --> Static["Static Assets<br/>admin.html / admin.css"]
    Express --> API["/api/* Endpoints"]
    Express --> WS["WebSocket<br/>(Live Updates)"]
    
    API --> Health["/api/health"]
    API --> GraphAPI["/api/graph/mermaid"]
    API --> Config["/api/admin/config"]
    API --> Tools["/api/tools.json"]
    
    WS --> LogStream["Log Tail Stream"]
    WS --> MetricsPush["Metrics Push"]
    
    Health --> IndexCtx["IndexContext"]
    GraphAPI --> IndexCtx
    Config --> RuntimeCfg["runtimeConfig"]
    
    subgraph Dashboard Tabs
        Overview["Overview"]
        ConfigTab["Configuration"]
        Sessions["Sessions"]
        Maintenance["Maintenance"]
        Monitoring["Monitoring"]
        Instructions["Instructions"]
        Graph["Graph"]
        Embeddings["Embeddings"]
        Messaging["Messaging"]
        Feedback["Feedback"]
        SQLite["SQLite"]
    end

    Static --> Overview
    Static --> ConfigTab
    Static --> Sessions
    Static --> Maintenance
    Static --> Monitoring
    Static --> Instructions
    Static --> Graph
    Static --> Embeddings
    Static --> Messaging
    Static --> Feedback
    Static --> SQLite

    style Browser fill:#607d8b,stroke:#37474f,stroke-width:2px,color:#fff
    style Express fill:#ff9800,stroke:#e65100,stroke-width:2px,color:#fff
    style API fill:#2196f3,stroke:#0d47a1,stroke-width:2px,color:#fff
    style WS fill:#9c27b0,stroke:#6a1b9a,stroke-width:2px,color:#fff
    style IndexCtx fill:#4caf50,stroke:#2e7d32,stroke-width:2px,color:#fff
    style RuntimeCfg fill:#4caf50,stroke:#2e7d32,stroke-width:2px,color:#fff
```

## Dashboard Panels

The admin dashboard features a Grafana-dark enterprise theme with up to twelve
navigation tabs: Overview, Configuration, Sessions, Maintenance, Monitoring,
Instructions, Revisions, Graph, Embeddings, Messaging, Feedback and SQLite.
Messaging is hidden when `INDEX_SERVER_MESSAGING_ENABLED=0`, and SQLite is shown
only on the SQLite storage backend.

### Overview Panel

Server health metrics, uptime, and system status at a glance.

![Overview Panel](screenshots/panel-overview.png)

### Configuration

Registry-driven environment flags, feature toggles, runtime-overlay editing,
reload-behavior guidance, and sensitive-value presence indicators. The panel
also provides a dedicated lifecycle-hook status summary without exposing hook
command text.

![Configuration Panel](screenshots/panel-config.png)

### Sessions

Connected client sessions and activity tracking.

![Sessions Panel](screenshots/panel-sessions.png)

### Maintenance

Index maintenance operations, backup management, and repair tools.

![Maintenance Panel](screenshots/panel-maintenance.png)

### Monitoring

Real-time performance metrics, request counts, and error rates.

![Monitoring Panel](screenshots/panel-monitoring.png)

### Instructions

instruction index browser with metadata, governance status, and search. Open an
entry to see its revision timeline, compare two versions, and restore one.

![Instructions Panel](screenshots/panel-instructions.png)

![An entry's revision timeline](screenshots/panel-instructions-history.png)

### Revisions

Revision history across the whole catalog: the retention policy and its health,
a retention preview, the entries that have history, and recent revision activity.
See [panels/revisions.md](panels/revisions.md) and
[revision_history.md](revision_history.md).

![Revisions Panel](screenshots/panel-revisions.png)

Comparing two versions shows each changed field side by side, structured
fields such as `changeLog` as readable lists, and then the body as a line diff:

![Diff of two versions](screenshots/panel-instructions-diff.png)

### Graph

Mermaid-rendered graph of instruction relationships, with a choice of the
Mermaid native or ELK hierarchical layout.

![Graph Panel](screenshots/panel-graph.png)

### Embeddings

A 2D PCA projection of the instruction embeddings, coloured by category. It
needs semantic search (`INDEX_SERVER_SEMANTIC_ENABLED=1`).

![Embeddings Panel](screenshots/panel-embeddings.png)

`GET /api/embeddings/projection` returns:

| Field | Meaning |
|-------|---------|
| `count`, `dimensions`, `model` | Size of the embedding set and the model that produced it |
| `indexHash` | Hash of the index the embeddings were computed against; empty string when the store records none. Rendered as **Index Hash** in the STATISTICS panel so a stale cache is visible at a glance |
| `points[]` | `{ id, x, y, category, norm, title? }` — `title` is present only for IDs that resolve against the currently loaded index |
| `stats`, `similarPairs` | Cosine similarity summary and the top-K nearest pairs |

#### Category derivation

Point colours come from `deriveCategory` in `src/services/categoryRules.ts`,
which resolves a label in a fixed, deterministic order:

1. **instruction ID**
2. **`primaryCategory`** — the governed, canonical field
3. **`categories[]`** — in array order, first match wins
4. **`title`** — prose, least authoritative
5. `Other`

The ID is deliberately rung 1, so any classification that was correct before
metadata was consulted stays byte-identical; metadata only ever rescues entries
that would otherwise fall into `Other`. Rungs 2-4 are matched case-insensitively.

Metadata is matched *through* `CATEGORY_RULES` and never surfaced verbatim: a
free-form `primaryCategory` such as `performance` yields `Other`, not a new
`performance` label. The returned label is therefore always one of the
`CATEGORY_RULES` labels or `Other` — a closed set, which is what lets the
client's `CAT_COLORS` map stay complete and hand-maintained.

`src/tests/unit/embeddingsCategoryColors.spec.ts` enforces that completeness:
adding a rule to `CATEGORY_RULES` without a colour in
`src/dashboard/client/js/admin.embeddings.js` fails the suite. Categories the
taxonomy has no rule for legitimately render as `Other`; widening the taxonomy
is a separate decision from fixing classification.

### Messaging, Feedback, and SQLite

- **Messaging** lists agent messaging channels and messages. Hidden when
  `INDEX_SERVER_MESSAGING_ENABLED=0`. See [messaging.md](messaging.md).
- **Feedback** lists entries agents submitted with `feedback_submit`, with
  select-all, bulk delete and sort controls. Bulk delete follows the same
  safety rules as other bulk deletes (`INDEX_SERVER_MAX_BULK_DELETE`, backup
  before a forced delete).
- **SQLite** shows the database status and its backups, and restores one. Shown
  only on the SQLite backend.

### Dashboard Data Flow

```mermaid
---
config:
    layout: elk
---
sequenceDiagram
    participant B as Browser
    participant E as Express Server
    participant C as IndexContext
    participant R as runtimeConfig
    participant M as Metrics

    B->>E: GET /
    E-->>B: admin.html + CSS + JS

    B->>E: GET /api/health
    E->>C: ensureLoaded()
    E->>M: getSnapshot()
    E-->>B: health + metrics JSON

    B->>E: GET /api/admin/config
    E->>R: getFlagRegistrySnapshot()
    E-->>B: configuration JSON

    B->>E: GET /api/graph/mermaid
    E->>C: exportGraph()
    E-->>B: mermaid source

    B->>E: WS connect
    E-->>B: live log stream
    E-->>B: metrics push
```

## Enabling the Dashboard

The dashboard starts with the server on every profile. To pick a port:

```bash
# Development (auto build via prestart)
INDEX_SERVER_DASHBOARD_PORT=8787 npm start

# Direct node invocation (built output)
node dist/server/index-server.js --dashboard-port=8787
```

Access at: `http://127.0.0.1:<port>` (default 8787; if the port is busy the server
tries the next ones, `--dashboard-tries`, default 10).

Environment variables / CLI flags:

- `INDEX_SERVER_DASHBOARD=0` or `--no-dashboard` – turn the UI off (it is on by default)
- `INDEX_SERVER_DASHBOARD_PORT` or `--dashboard-port` -- override port (default 8787)
- `INDEX_SERVER_HTTP_METRICS=1` – (optional) exposes per-route counters shown in health panel (if implemented)

## Configuration Panel

The existing **Configuration** tab is the operator-facing runtime-configuration
surface. It is generated from `FLAG_REGISTRY`, so metadata, validation,
editability, and reload behavior stay aligned with the server API.

### Read and Write Behavior

- `GET /api/admin/config` returns the complete flag catalog and current runtime
  state.
- Editable changes are posted as `{ "updates": { "INDEX_SERVER_*": value } }`
  to `POST /api/admin/config` and persisted to the runtime overrides file.
- The panel labels flags that apply dynamically or on the next request. All
  other saved changes require a server restart.
- Read-only flags explain why they cannot be changed. Sensitive flags omit
  `value`, `parsed`, and command/secret text at the API boundary.
- When an overlay value shadows a different process environment value, the row
  displays a warning so the effective source is visible.

Dashboard configuration mutations follow the dashboard admin authorization
policy. When `INDEX_SERVER_ADMIN_API_KEY` is set, send it as a Bearer token.
Without a key, mutation access is limited to loopback requests.

### Configuration API

Requests and responses, for scripts that call the API directly (a non-browser
client also sends `x-index-server: 1` or an `Authorization` header on every
`POST`):

- **`GET /api/admin/config`** returns `{ success, allFlags: [...], timestamp }`.
  Each flag has `name`, `value`, `parsed`, `meta` (label, `reloadBehavior`,
  `editable`, validation) and `overlayShadowsEnv`. Sensitive flags carry only
  `present: true|false`.
- **`POST /api/admin/config`** takes `{ "updates": { "INDEX_SERVER_*": value } }`,
  keyed by the full variable name. It answers `200` when every update applied,
  `207` when some did, and `400` when none did. Its `results` object has one
  entry per key with `applied`, and for a rejected key an error code: `READONLY`,
  `TYPE`, `RANGE`, `ENUM`, `PATTERN` or `FORMAT`. A body in the
  pre-1.28.22 shape (`serverSettings`, `indexSettings`, ...) is refused with
  `400 USE_FLAG_KEYS`.
- **`POST /api/admin/config/reset/<flag>`** removes the flag from the overlay
  and restores the value the process environment had at boot (or unsets it).
  The response says which: `shadowedEnvValue` holds that environment value, or
  `null` for the built-in default. A read-only flag answers `409` with
  `code: "READONLY"`.

The overlay is `data/runtime-overrides.json` **under the server's working
directory**, not the state root (override the path with
`INDEX_SERVER_OVERRIDES_FILE`, or turn the overlay off with
`INDEX_SERVER_DISABLE_OVERRIDES=1`). It is read once at boot, and the order is
overlay value, then process environment, then built-in default. The file is
replaced atomically, but the read-modify-write around it assumes one admin
writer at a time.

Every flag has a `meta.reloadBehavior`: `dynamic` (picked up on the next read),
`next-request` (on the next HTTP request) or `restart-required` (captured at
boot). Most flags are `restart-required`; after saving one, the panel shows a
**Pending restart** banner until the server restarts or the override is reset.

### Lifecycle Hook Management

The lifecycle summary reports:

- **Enabled/Disabled** — enabled when at least one non-empty create, update,
  remove, or change command is configured.
- **Commands configured** — a zero-to-four count; command text is never sent to
  the browser.
- **Blocking**, **Timeout**, and **Max concurrent** — the effective execution
  controls.

The **Manage lifecycle hooks** card appears directly below the summary. It has
write-only password-style inputs for create, update, remove, and catch-all change
commands plus blocking, timeout, and concurrency controls. Existing command text
is never returned or pre-populated. Enter a replacement, or use **Clear** to stage
an empty command that disables the hook, then save and restart. The process
environment and MCP launcher remain supported configuration alternatives.

See [Lifecycle Hooks](lifecycle_hooks.md) for command setup, event mapping,
delivery semantics, security constraints, and troubleshooting. The concise
panel reference is [Configuration Panel](panels/config.md).

### Enabling HTTPS for the Dashboard

Two paths:

1. **Bring your own cert.** Set `--dashboard-tls --dashboard-tls-cert <path>
   --dashboard-tls-key <path>` (or the matching `INDEX_SERVER_DASHBOARD_TLS*`
   env vars) to point the dashboard at an existing PEM cert + key.
2. **Bootstrap a self-signed cert from the CLI.** Run
   `index-server --init-cert --start --dashboard` to generate a self-signed
   cert+key under `~/.index-server/certs/` and start the dashboard with HTTPS
   in one step. Requires `openssl` on PATH. See [`cert_init.md`](cert_init.md)
   for the full reference (flags, security notes, troubleshooting,
   `--print-env` helper).

## Core Panels

### System Health Card

Shows process CPU %, memory RSS, uptime, and lightweight spark lines (CPU, memory). Designed for quick anomaly scanning rather than deep profiling.

Snapshot (example):

![System Health Card](screenshots/panel-overview.png)

### instruction index

Paginated (or streaming) list of instruction metadata including derived `semanticSummary` for quick scanning. Columns typically include id, title, priority, owner, status, riskScore, and truncated semantic summary.

Snapshot (example):

![Instruction List](screenshots/panel-instructions.png)

#### Archived Instructions

The instruction index toolbar includes **Active** and **Archived** views. Active is the default view and shows entries loaded into the live instruction index. Archived shows entries from the archive surface only; archived entries are hidden from the active list and from default instruction reads.

Archived rows show the instruction id, title, category, archive reason, archive source, archived timestamp, archived-by identity, and a `LOCKED` badge when `restoreEligible` is `false`. The Archived view supports the same name, regex, category, and page-size controls as the Active view.

Archive lifecycle actions available in the dashboard:

- **Archive**: In the Active view, select `Archive` on an instruction row. The dashboard prompts for an archive reason and optional `archivedBy` value, then calls `POST /api/instructions/:name/archive`.
- **Restore**: In the Archived view, select `Restore`. The confirmation chooses restore mode: OK uses `overwrite`; Cancel uses `reject`. The dashboard calls `POST /api/instructions_archived/:name/restore`.
- **Purge**: In the Archived view, select `Purge`. The dashboard requires typing the instruction id before calling `DELETE /api/instructions_archived/:name?confirm=true`. Purge is irreversible.

Read-only archive APIs are available at `GET /api/instructions_archived` and `GET /api/instructions_archived/:name`. Archive, restore, edit, and purge mutations require dashboard admin authentication.

Archived entries are editable in place from the archived view via `PUT /api/instructions_archived/:name`; the dashboard exposes an Edit button on every archived row. Edits write directly to the archive store — no restore/re-archive round trip — and emit a distinct `archive_edit` audit action. Entries marked `restoreEligible: false` are policy-locked: their Edit button is disabled and the endpoint rejects edits with HTTP 409 (`archive_locked`). To change locked content, purge the entry and recreate it.

### Instruction Editor

Appears when selecting an instruction for edit or creating a new one. Editing needs mutation, which is on by default; `INDEX_SERVER_MUTATION=0` makes the editor read-only. Transient validation / load flicker banner intentionally suppressed to reduce noise.

#### Markdown Preview

The instruction editor includes a built-in **Markdown Preview** panel for previewing the rendered `body` field of an instruction. Powered by [marked](https://github.com/markedjs/marked) with GitHub Flavored Markdown (GFM) enabled.

**Usage:**

1. Open an instruction in the editor (edit or create).
2. Click the **📖 Preview** button in the editor toolbar.
3. A preview panel appears below the textarea showing the rendered markdown from the instruction's `body` field.
4. The preview **auto-updates** as you type in the editor.
5. Click **📖 Hide Preview** to collapse the panel.

**Notes:**

- GFM features are supported: tables, fenced code blocks, task lists, strikethrough.
- Line breaks are not converted to `<br>` tags (standard markdown paragraph rules apply).
- If the instruction JSON is invalid or has no `body` field, the preview displays an informational message.

### Live Log Tail

Provides real-time server log streaming with start/stop controls (buttons styled to match action toolbar). Use for quick correlation during manual tests. Avoid leaving it running indefinitely in production.

### Snapshot Gallery (All Views / Cards)

Below is (or will be) a consolidated gallery of dashboard visual regression targets. Two are already captured by the baseline Playwright spec; the remainder can be added following the instructions further below.

| View / Card | Current Snapshot | Expected File Name (chromium / default OS) | Capture Status |
| --- | --- | --- | --- |
| System Health Card | ![System Health Card](screenshots/panel-overview.png) | `panel-overview.png` | Captured |
| Instruction List (Index) | ![Instruction List](screenshots/panel-instructions.png) | `panel-instructions.png` | Captured |
| Instruction Editor (panel open) | (skipped – no rows in seed run) | `instruction-editor-<browser>-<platform>.png` | Optional / Skipped |
| Log Tail (active streaming) | (skipped – button hidden in headless layout) | `log-tail-<browser>-<platform>.png` | Optional / Skipped |
| Dashboard Overview (top fold) | (optional) | `dashboard-overview-<browser>-<platform>.png` | Optional |
| Semantic Summary Row Focus (single row zoom) | (optional) | `instruction-row-focus-<browser>-<platform>.png` | Optional |

#### Adding Missing Snapshots

1. Open `tests/playwright/baseline.spec.ts`.
2. Add additional `test("instruction editor", ...)` style blocks using stable selectors.
3. Prefer scoping snapshots to minimal bounding containers to reduce drift noise (e.g. a specific card div rather than full page).

Steps:

- Run baseline generation:

  ```bash
  npm run pw:baseline
  ```

- Commit newly generated `.png` files under `tests/playwright/baseline.spec.ts-snapshots/`.

#### Example Playwright Snippet

```ts
// ...existing code...
test('instruction editor', async ({ page }) => {
  // Precondition: open editor (select first row, or click "New")
  await page.click('[data-test="instruction-row"]');
  await page.waitForSelector('[data-test="instruction-editor"]');
  const editor = await page.locator('[data-test="instruction-editor"]');
  expect(await editor.screenshot()).toMatchSnapshot('instruction-editor-chromium-win32.png');
});

test('log tail', async ({ page }) => {
  await page.click('[data-test="log-tail-toggle"]');
  await page.waitForSelector('[data-test="log-tail-active"]');
  const logPanel = await page.locator('[data-test="log-tail-panel"]');
  expect(await logPanel.screenshot()).toMatchSnapshot('log-tail-chromium-win32.png');
});
// ...existing code...
```

> Use parameterized naming (e.g. derive from `test.info().project.name`) if multi-browser to avoid hard‑coding browser names; the current baseline uses explicit file names for clarity.

#### Naming Guidance

Pattern: `<region-id>-<browser>-<platform>.png`

Where:

- `region-id` = kebab cased logical view (system-health-card, instructions-list, instruction-editor, log-tail, dashboard-overview)
- `browser` = playwright project name (chromium, firefox, webkit, etc.)
- `platform` = `process.platform` (win32, linux, darwin) for cross‑OS baselines when needed.

Keep region scope tight (card divs) unless an integrated layout regression must be tracked (use `dashboard-overview-*`).

#### Instruction for Reviewers

When a PR adds or updates snapshots:

- Ensure each new image corresponds to a documented row in the table above.
- Confirm diffs are intentional (layout / style purpose stated in PR summary).
- Reject additions of sprawling full‑page screenshots unless justified (increases flake risk).

#### Automated Drift Extension (Planned)

Future enhancement will auto‑comment on PRs summarizing which snapshot regions changed and link directly to diff artifacts. Once active, this section will be updated with comment format reference.

## Semantic Summaries

Each instruction row displays a concise semantic summary derived by fallback pipeline:

1. `meta.semanticSummary`
2. `semanticSummary`
3. `description`
4. First non-empty line of `body`

Server truncates to 400 chars (UI may further clamp). This ensures Index scanning remains performant and visually stable.

## UI Drift Snapshots (Playwright)

Drift detection guards against accidental removal or structural regression of critical UI regions. Narrow region snapshots minimize noise.

Key scripts:

- `npm run pw:baseline` – refresh golden snapshots
- `npm run pw:drift` – compare current render vs baseline

Snapshot directory: `tests/playwright/baseline.spec.ts-snapshots/`

Report output: `playwright-report/` (in CI artifact `playwright-drift-artifacts`).

### Stabilization Checklist Before Accepting Visual Change

1. Confirm intended UI change linked to an issue / PR description.
2. Run `npm run pw:drift` locally – ensure only expected regions differ.
3. Verify no accessibility regressions (landmarks, basic aria attributes) if structural.
4. Refresh baseline (`npm run pw:baseline`) and commit.
5. Observe one nightly cron pass clean before removing any related TODO.

Skips: Some regions are marked optional (editor, log tail) and tests auto-skip when prerequisites (at least one instruction row, visible tail button) are absent. This keeps baseline runs green while still documenting expected snapshot naming so teams can enable them later by seeding data or ensuring UI visibility.

### 1.4.x Baseline Expansion (Performance + Memory)

Version 1.4.x integrates memory sampling in parallel with CPU and promotes the Performance card (CPU + Memory sparklines) to a first-class visual baseline target. The Playwright suite (`baseline.spec.ts`) now captures:

- `system-health-card-*` (CPU + memory summary & status)
- `performance-card-*` (extended CPU + memory visualization panel)
- `instructions-list-*`
- `instruction-editor-*`
- `log-tail-*`
- `graph-mermaid-raw-*` (text snapshot)
- `graph-mermaid-rendered-*` (SVG render)

Deterministic seeding via `tests/playwright/global-setup.ts` ensures presence of at least one instruction and a log line, eliminating prior optional/skip logic for editor & tail captures. A short stabilization delay (≈1.2s) precedes performance card capture to mitigate sparkline initialization drift while maintaining tight diff thresholds (0.2% / 250px).

### When to Refresh Baseline

Refresh only when intentional UI changes alter the captured regions (layout/class changes or semantic summary rendering). Do NOT refresh for incidental color/font shifts unless expected.

### Local Refresh Flow

```bash
npm run build
npm run pw:baseline
git add tests/playwright/baseline.spec.ts-snapshots
git commit -m "test: refresh playwright baseline after <reason>"
```

## Maintenance & Operations

| Task | Recommendation |
| --- | --- |
| Port conflicts | Set `INDEX_SERVER_DASHBOARD_PORT` (or `--dashboard-port`) explicitly |
| High CPU spikes | Validate they align with indexing / backup tasks |
| Memory growth | Check large instruction bodies or leak via profiling |
| Missing instructions | Confirm on-disk JSON presence & restart with forced reload |

## Troubleshooting

| Symptom | Likely Cause | Action |
| --- | --- | --- |
| Dashboard not reachable | Turned off (`INDEX_SERVER_DASHBOARD=0` / `--no-dashboard`) or on another port | Remove the setting; check the server log for the port it bound |
| Empty instruction list | Read path issue or Index filtering | Check server logs & disk `instructions/` |
| Semantic summaries blank | All fallback fields empty | Add description or first line in body |
| Drift job failing | Legit layout change or stale baseline | Inspect artifact, decide to fix or refresh baseline |
| Log tail no output | Log level or buffering | Ensure server writes to stdout/stderr |

## Security Considerations

- Do not expose dashboard publicly. When `INDEX_SERVER_ADMIN_API_KEY` is set, the dashboard requires authentication via Bearer token with a login modal and sessionStorage-based session management. Without this variable, localhost access is allowed without auth; remote access is blocked with 403.
- All mutation endpoints (POST/PUT/DELETE) across instructions, tools, SQLite, knowledge, and messaging routes require admin auth when `INDEX_SERVER_ADMIN_API_KEY` is set. GET (read-only) routes remain open.
- Turn it off where nobody uses it (`INDEX_SERVER_DASHBOARD=0` or `--no-dashboard`) to reduce surface. Leaving the variable unset keeps it on.
- Snapshot artifacts may include metadata; treat CI artifacts as internal.

### Authentication Behavior Matrix

| `INDEX_SERVER_ADMIN_API_KEY` | Client Location | Mutation Routes | Read-Only Routes |
| --- | --- | --- | --- |
| Not set | Localhost | ✅ Allowed | ✅ Allowed |
| Not set | Remote | ❌ 403 Forbidden | ✅ Allowed |
| Set | Any (valid Bearer token) | ✅ Allowed | ✅ Allowed |
| Set | Any (missing/wrong token) | ❌ 401 Unauthorized | ✅ Allowed |

---

This guide complements: `configuration.md`, `mcp_configuration.md`, `tools.md`.

## Configuration Introspection (dashboard_config)

Version: Added in 1.1.2

When the server is running (dashboard optional), a new MCP tool `dashboard_config` returns a deterministic snapshot of ALL recognized environment / feature flags and their metadata – including those currently unset. This eliminates the need to manually cross‑reference README tables and scattered code comments.

### Why This Matters

- Central authoritative source for UI rendering of feature flag glossary.
- Enables clients / dashboards to diff configuration between processes (e.g. prod vs staging) without shell access.
- Surfaces experimental / diagnostic flags so they can be audited (e.g. detect if a diagnostic flag accidentally left on in production).
- Stabilizes tests: rather than pattern‑matching docs, tests can assert that specific flags exist with expected defaults & stability classification.

### Response Shape

```json
{
  "generatedAt": "2025-09-13T12:34:56.789Z",
  "total": 57,
  "flags": [
    {
      "name": "INDEX_SERVER_MUTATION",
      "category": "core",
      "description": "Optional read-only override for mutation tools (unset/1=enabled, 0=off).",
      "stability": "stable",
      "since": "1.0.0",
      "default": "on",
      "type": "boolean",
      "value": "1",          // present only if set
      "enabled": true,         // boolean flags include parsed enabled
      "parsed": true           // parsed/normalized representation (number/string otherwise)
    },
    { "name": "INDEX_SERVER_MANIFEST_FASTLOAD", ... }
  ]
}
```

### Field Semantics

| Field | Meaning |
| --- | --- |
| name | Environment variable identifier |
| category | Logical grouping (core, dashboard, manifest, tracing, instructions, usage, metrics, validation, diagnostics, stress, auth, experimental) |
| description | Concise human readable purpose |
| stability | Lifecycle classification (stable/diagnostic/experimental/reserved) |
| since | First version flag introduced (best effort) |
| default | Documented default behavior when unset |
| type | Expected value type (boolean/number/string) |
| value | Raw environment-provided value (only when set) |
| enabled | Boolean interpretation (boolean flags only) |
| parsed | Normalized value (e.g. number parse, boolean parse) |

### Example Invocation (MCP Client JSON-RPC)

```json
{ "method":"tools/call", "params": { "name":"dashboard_config" } }
```

### Usage Patterns

- Auditing: Compare two environments by diffing returned flag arrays; highlight mismatches for investigation.
- UI: Populate a feature flag matrix with grouping & stability badges.
- Testing: Assert required stable flags exist with expected defaults and that diagnostics stay inactive under production profiles.
- Hardening: Failsafe check in CI that no diagnostic flags are active in production build pipeline (e.g. assert all diagnostic flags have enabled=false under prod profile).

### Extension Guidance

When adding a new flag:

1. Implement runtime usage (code path).
2. Append entry to `handlers.dashboardConfig.ts` (do not reorder existing entries to keep diff minimal).
3. Update README environment table if user‑facing.
4. Add tests if behavior materially affects runtime semantics.

> The curated list avoids dynamic discovery so flag ordering and grouping remain stable for operators, tests, and UI diffs.
