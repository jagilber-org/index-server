# Logging, Tracing & Diagnostics

How Index Server logs, how to turn on tracing for a short investigation, what the process does on
a crash or a signal, and a triage checklist. Checked against 1.50.0.

## NDJSON Structured Logging

All server log output uses **strict NDJSON** (newline-delimited JSON) — one JSON object per line on stderr and optional log files. This format is machine-parseable while remaining human-readable.

### Log Record Schema

```json
{"ts":"2026-04-03T18:52:12.000Z","level":"ERROR","msg":"[rpc] readSession failed","detail":"Error: ENOENT\n    at readSession (server/rpc.ts:42:9)","pid":12345}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `ts` | string | ✓ | ISO 8601 timestamp |
| `level` | string | ✓ | Uppercase severity: `TRACE`, `DEBUG`, `INFO`, `WARN`, `ERROR` |
| `msg` | string | ✓ | Human-readable message. Prefix with `[module]` for source-file heatmap matching |
| `detail` | string | | Stack trace or serialized data. Auto-populated on WARN/ERROR via V8 `Error.captureStackTrace` |
| `tool` | string | | Tool identifier (populated for tool lifecycle events) |
| `ms` | number | | Duration in milliseconds |
| `pid` | number | | Process ID |
| `port` | string | | Server port |
| `correlationId` | string | | 16-hex request correlation ID (from `newCorrelationId()`) |

### Log Levels

Priority (lower = more verbose): TRACE (0) < DEBUG (1) < INFO (2) < WARN (3) < ERROR (4).

Configured via `INDEX_SERVER_LOG_LEVEL` (default: `info`). Records below the configured level are suppressed.

Level escalation shortcuts:

* `INDEX_SERVER_DEBUG=1` or `INDEX_SERVER_VERBOSE_LOGGING=1` → elevates to DEBUG
* `INDEX_SERVER_TRACE=verbose` → elevates to TRACE

### Logging API

```typescript
import { logTrace, logDebug, logInfo, logWarn, logError, log, newCorrelationId } from './services/logger';

logInfo('Server started');                              // simple message
logError('Request failed', new Error('timeout'));       // auto-captures stack
logDebug('[handler] cache miss', { key: 'abc' });      // module-prefixed with detail
log('INFO', 'custom', { tool: 'index_search', ms: 42 }); // low-level with extra fields
```

### Function Call Tracing Convention

At TRACE level, use arrow prefixes for call-graph support:

```
→ IndexContext.ensureLoaded    (entry)
← IndexContext.ensureLoaded    (exit)
```

### Example NDJSON Output

```jsonl
{"ts":"2026-04-03T18:52:12.000Z","level":"INFO","msg":"[server] listening","port":"3000","pid":12345}
{"ts":"2026-04-03T18:52:12.100Z","level":"DEBUG","msg":"[handler] index_search invoked","tool":"index_search","correlationId":"a1b2c3d4e5f6a7b8","pid":12345}  # pragma: allowlist secret
{"ts":"2026-04-03T18:52:12.142Z","level":"INFO","msg":"[handler] index_search complete","tool":"index_search","ms":42,"pid":12345}
{"ts":"2026-04-03T18:52:13.000Z","level":"ERROR","msg":"[rpc] readSession failed","detail":"Error: ENOENT\n    at readSession (server/rpc.ts:42:9)","pid":12345}
```

### Logging Environment Variables

| Flag | Default | Description |
|------|---------|-------------|
| `INDEX_SERVER_LOG_LEVEL` | `info` | Minimum level: `trace`, `debug`, `info`, `warn`, `error` |
| `INDEX_SERVER_LOG_FILE` | `1` (set by every profile) | File logging: `1` → `<STATE_ROOT>/logs/mcp-server.log`, `0` → off, anything else → that path |
| `INDEX_SERVER_LOG_SYNC` | off | fsync after each write (deterministic for tests) |
| `INDEX_SERVER_LOG_DIAG` | off | Include runtime diagnostics |
| `INDEX_SERVER_LOG_PROTOCOL` | off | Log protocol-level messages |
| `INDEX_SERVER_VERBOSE_LOGGING` | off | Elevate to DEBUG |
| `INDEX_SERVER_DEBUG` | off | Elevate to DEBUG |

---

## Viewing Logs in VS Code

### Output Channel

1. Open **View → Output** (or `Ctrl+Shift+U`)
2. In the dropdown, select the index-server output channel (named after your `mcp.json` key, e.g., `index-server` or `index-server-dev`)
3. All MCP protocol log messages appear here with proper severity levels: `[info]`, `[debug]`, `[warning]`, `[error]`

### How Log Levels Work

Index-server routes ALL output through the MCP `notifications/message` protocol via `McpStdioLogger` (see [mcp_stdio_logging.md](mcp_stdio_logging.md)). This means:

- **After handshake**: Every log line is sent with the correct MCP level (`info`, `debug`, `warning`, `error`). VS Code's `translateMcpLogMessage()` maps these correctly.
- **During startup**: Lines are buffered in memory and replayed with inferred levels after the handshake completes. Zero bytes reach stderr directly.
- **On transport failure**: Falls back to stderr (shows as `[warning] [server stderr]` — this indicates a problem with the MCP connection itself).

If you see `[warning] [server stderr]` lines, it means either:
- The MCP log bridge failed to activate (check handshake issues)
- The transport dropped mid-session (check process health)
- A module wrote to stderr before `mcpLogBridge` was imported (import order bug)

### Filtering in VS Code Output

The output channel doesn't have built-in filtering, but you can:

1. **Use the search bar**: `Ctrl+F` in the output panel to search for specific terms
2. **Copy and filter externally**: Click the copy icon to copy all output, then `grep`/`Select-String`
3. **Use log files**: file logging is on by default (`INDEX_SERVER_LOG_FILE=1`), so the same lines are in `<STATE_ROOT>/logs/mcp-server.log` as NDJSON

### Filtering NDJSON Log Files

Log files are NDJSON (one JSON object per line), which makes them easy to filter. The examples run
from the state root (`INDEX_SERVER_STATE_ROOT`; by default `%LOCALAPPDATA%\index-server` on Windows
and `$XDG_STATE_HOME/index-server` elsewhere), where `INDEX_SERVER_LOG_FILE=1` writes
`logs/mcp-server.log`:

```powershell
# Show only errors
Get-Content logs/mcp-server.log | ConvertFrom-Json | Where-Object level -eq 'ERROR'

# Show warnings and errors
Get-Content logs/mcp-server.log | ConvertFrom-Json | Where-Object { $_.level -in 'WARN','ERROR' }

# Filter by module (msg prefix)
Get-Content logs/mcp-server.log | ConvertFrom-Json | Where-Object { $_.msg -like '[handler]*' }

# Filter by tool name
Get-Content logs/mcp-server.log | ConvertFrom-Json | Where-Object tool -eq 'index_search'

# Filter by time range
Get-Content logs/mcp-server.log | ConvertFrom-Json | Where-Object {
  [datetime]$_.ts -gt '2026-04-23T10:00:00Z' -and [datetime]$_.ts -lt '2026-04-23T11:00:00Z'
}

# Show slow operations (> 500ms)
Get-Content logs/mcp-server.log | ConvertFrom-Json | Where-Object { $_.ms -gt 500 }
```

```bash
# bash/zsh equivalents
# Show only errors
cat logs/mcp-server.log | jq 'select(.level == "ERROR")'

# Filter by module
cat logs/mcp-server.log | jq 'select(.msg | startswith("[handler]"))'

# Show slow operations
cat logs/mcp-server.log | jq 'select(.ms > 500)'

# Tail with filter
tail -f logs/mcp-server.log | jq 'select(.level == "ERROR" or .level == "WARN")'
```

### Dashboard Log Viewer

If the admin dashboard is enabled (`--dashboard` or `INDEX_SERVER_DASHBOARD=1`), the monitoring panel provides a live log viewer at `http://localhost:<port>/`. The dashboard displays recent log events with severity coloring and can filter by level.

---

## Quick Start

Set minimal core tracing:

```powershell
$env:INDEX_SERVER_TRACE_LEVEL='core'
```

Enable persistent JSONL trace with rotation:

```powershell
$env:INDEX_SERVER_TRACE_PERSIST='1'
$env:INDEX_SERVER_TRACE_DIR='C:\logs\mcp-trace'
$env:INDEX_SERVER_TRACE_MAX_FILE_SIZE='5000000' # ~5 MB per segment
```

Filter to specific categories (comma/space/semicolon delimited):

```powershell
$env:INDEX_SERVER_TRACE_CATEGORIES='ensureLoaded,list,get,add,test'
```

Assign a stable session id:

```powershell
$env:INDEX_SERVER_TRACE_SESSION='sessionA'
```

## Trace Levels

Hierarchy (superset accumulation):

* off (0) – disabled
* core (1) – high‑level Index + ensureLoaded events
* perf (2) – performance envelopes (load durations)
* files (3) – per‑file index load + disk scan entries
* verbose (4) – callsites (if INDEX_SERVER_TRACE_CALLSITE=1) and maximal detail

Explicit level via INDEX_SERVER_TRACE_LEVEL overrides convenience flags. Convenience boosting flags (applied if set):

* INDEX_SERVER_VISIBILITY_DIAG=1 -> at least core
* INDEX_SERVER_FILE_TRACE=1 -> at least files
* INDEX_SERVER_TRACE_ALL=1 -> verbose

## Trace Environment Flags

| Flag | Purpose | Example |
|------|---------|---------|
| INDEX_SERVER_TRACE_LEVEL | Explicit base level (off/core/perf/files/verbose) | core |
| INDEX_SERVER_TRACE_PERSIST | Enable JSONL persistent file logging (1 = on) | 1 |
| INDEX_SERVER_TRACE_DIR | Directory for trace files (default `<STATE_ROOT>/logs/trace`) | C:\logs\mcp |
| INDEX_SERVER_TRACE_FILE | Explicit file path override | C:\logs\trace.jsonl |
| INDEX_SERVER_TRACE_MAX_FILE_SIZE | Rotate after N bytes (0=off) | 5000000 |
| INDEX_SERVER_TRACE_FSYNC | fsync after each write (1 = on) | 1 |
| INDEX_SERVER_TRACE_SESSION | Stable session id | repro123 |
| INDEX_SERVER_TRACE_CATEGORIES | Inclusive filter tokens | list,get,add |
| INDEX_SERVER_TRACE_CALLSITE | Capture function name (1 = on) | 1 |

## Categories

Category inference derives from the label bracket content e.g. `[trace:ensureLoaded:cache-hit]` yields tokens: `trace`, `ensureLoaded`, `cache-hit`. Filtering matches any token (excluding the literal `trace` helper prefix). Example: `INDEX_SERVER_TRACE_CATEGORIES='ensureLoaded add'`.

## Rotation Strategy

When INDEX_SERVER_TRACE_MAX_FILE_SIZE > 0 the initial file (trace-TIMESTAMP.jsonl) rotates to suffix `.1`, `.2`, ... once size threshold reached. Each rotation resets byte counter; session id remains constant.

## Record Schema

```json
{
  "ts": "2025-08-31T15:22:00.000Z",
  "t": 1693495320000,
  "lvl": 2,
  "label": "[trace:ensureLoaded:cache-hit]",
  "data": {"listCount": 23, "diskCount": 23},
  "func": "ensureLoaded",
  "pid": 12345,
  "session": "repro123"
}
```

## Startup Summary

With INDEX_SERVER_VERBOSE_LOGGING=1 server stderr now includes a `[startup] trace ...` line summarizing: level, session, file, categories, maxFileSize, rotationIndex.

## Reproducing Multi‑Client CRUD Anomalies

1. Enable persistent tracing & categories:

```powershell
$env:INDEX_SERVER_TRACE_PERSIST='1'
$env:INDEX_SERVER_TRACE_CATEGORIES='ensureLoaded list get add test'
```

2. Run the multi-client suites (for example `src/tests/feedbackReproduction.multiClient.spec.ts`).
3. Correlate events by `session` and wall-clock order.

## Performance Guidance

* Prefer category filters + core/perf levels for baseline.
* Escalate to files/verbose only for short targeted repro runs.
* Use rotation + session id in CI to isolate parallel job traces.

## Process-Level Diagnostics (Crashes, Rejections, Signals)

The server installs one set of process handlers at startup (`src/server/index-server.ts`, guarded so
they register once). Each writes one NDJSON record to stderr, never to stdout, so the JSON-RPC
stream is not corrupted:

| Event | Record | What happens next |
|-------|--------|-------------------|
| Uncaught exception | `ERROR` `[indexServer] Uncaught exception`, stack in `detail` | Shutdown cleanup runs, then the process exits after `INDEX_SERVER_FATAL_EXIT_DELAY_MS` (default 15 ms) so the line can flush |
| Unhandled promise rejection | `ERROR` `[indexServer] Unhandled rejection` | Logged; the process keeps running |
| Node.js process warning | `WARN` `[indexServer] Process warning` | Logged |
| `SIGINT` / `SIGTERM` | `INFO` `[indexServer] Signal received: <signal>` | Graceful shutdown |
| stdin closed (the MCP client went away) | `INFO` `[indexServer] Parent disconnected (stdin closed)` | Graceful shutdown |
| Parent process gone (checked every 30 s) | `WARN` `[indexServer] Parent pid=<pid> no longer exists` | Graceful shutdown |

The last two stop orphaned servers: on Windows, a client that kills its child does not reliably
deliver `SIGTERM`, and without them the dashboard's HTTP listener would keep the process alive.
`INDEX_SERVER_DISABLE_PPID_WATCHDOG=1` turns the parent-process check off, for launchers that start
the server through a short-lived shell.

---

## Triage Cheat Sheet

Quick steps for investigating index-server issues:

### 1. Check VS Code Output Channel First

Open **View → Output → select index-server channel**. Look for:
- `[error]` lines — immediate failures
- `[warning]` lines — degraded operations
- `[info] [server] listening` — confirms server started
- `[info] seed_summary` — confirms index loaded

### 2. Enable File Logging for Persistent Analysis

```powershell
# In your mcp.json env block or shell:
$env:INDEX_SERVER_LOG_FILE = '1'          # writes to <STATE_ROOT>/logs/mcp-server.log
$env:INDEX_SERVER_LOG_LEVEL = 'debug'     # capture debug-level detail
```

Restart the server. Reproduce the issue. Then filter:

```powershell
# Quick error summary
Get-Content logs/mcp-server.log | ConvertFrom-Json | Where-Object level -eq 'ERROR' |
  Select-Object ts, msg, detail | Format-Table -AutoSize

# Tool execution timeline
Get-Content logs/mcp-server.log | ConvertFrom-Json | Where-Object tool |
  Select-Object ts, tool, level, ms | Format-Table -AutoSize
```

### 3. Enable Tracing for Deep Investigation

```powershell
$env:INDEX_SERVER_TRACE = 'handshake'     # handshake-specific tracing
$env:INDEX_SERVER_TRACE_LEVEL = 'verbose' # maximum detail
$env:INDEX_SERVER_TRACE_PERSIST = '1'     # write to <STATE_ROOT>/logs/trace/
```

### 4. Common Triage Patterns

| What to Check | How |
|---------------|-----|
| Server started? | `[indexServer] Server started`; with the dashboard on, `[DashboardServer] Server started on <url>` |
| Catalog loaded? | `[storage] Catalog prepared in <ms>`, `[seedBootstrap] Seed summary`, and the loader's `index-summary` event (scanned, accepted, skipped, salvage; see [index_normalization.md](index_normalization.md)) |
| Handshake completed? | Log lines arrive in the client as `[info]`/`[debug]` rather than `[warning] [server stderr]` (the log bridge activates after the handshake) |
| Tool invocation failed? | `[rpc] tools/call error` with matching `tool` field |
| Slow operations? | Filter for `ms > 1000` in NDJSON logs |
| Process crashed or exited? | The `[indexServer]` records in [Process-Level Diagnostics](#process-level-diagnostics-crashes-rejections-signals) |
| File I/O issues? | Filter for `ENOENT`, `EACCES`, `EPERM` in error details |

### 5. Cross-Reference Documentation

| Topic | Document |
|-------|----------|
| MCP protocol logging fix | [mcp_stdio_logging.md](mcp_stdio_logging.md) |
| Environment variable reference | [configuration.md](configuration.md) |
| Deployment & operational troubleshooting | [deployment.md](deployment.md) |
