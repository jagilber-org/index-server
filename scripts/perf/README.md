# scripts/perf

Performance baselines, trend tracking, benchmarks, and stress tests. Results are
stored in `data/performance-baseline-*.json` and compared across runs to detect
regressions.

## Scripts

| Script | Purpose |
|--------|---------|
| `backend-compare.mjs` | Passively compare warm live-read latency between two JSON/SQLite dashboard targets |
| `perf-baseline.mjs` | Capture a new performance baseline snapshot |
| `perf-compare.mjs` | Compare the current run against the last baseline; fail on regression |
| `perf-summary-md.mjs` | Render baseline data as a Markdown summary table |
| `perf-trend.mjs` | Plot performance trend across all stored baselines |
| `benchmark-search.ps1` | PowerShell benchmark: search throughput at varying corpus sizes |
| `adhoc-concurrent-integrity.mjs` | Concurrent mutation probe: N parallel add/remove cycles with integrity check |
| `stress-test.ps1` | Full stress test: sustained CRUD load over configurable duration |
| `stress-test-crud.ps1` | CRUD-focused stress: rapid sequential add/update/remove cycles |
| `stress-test-backup.ps1` | Backup-focused stress: repeated backup/restore under live load |

## Quick start

```pwsh
# Capture today's baseline
node scripts/perf/perf-baseline.mjs

# Compare live JSON and SQLite targets without search or mutations
node scripts/perf/backend-compare.mjs `
	--left-url https://localhost:8787 `
	--left-label json `
	--right-url https://localhost:8687 `
	--right-label sqlite `
	--insecure `
	--output backend-comparison.json

# Compare to last baseline (exits non-zero on regression)
node scripts/perf/perf-compare.mjs

# 60-second concurrent stress test
node scripts/perf/adhoc-concurrent-integrity.mjs --duration 60
```

> Baseline files live in `data/performance-baseline-<date>.json`.
> See `docs/stress_testing.md` for the full stress-test runbook.

## Choosing JSON or SQLite

`backend-compare.mjs` measures warm dashboard reads from the already-loaded index:
status, full catalog metadata, categories, and one known instruction. Requests are
sequential and interleaved to reduce ordering bias. The script rejects search,
query-string, mutation, migration, reload, and repair routes because those may
write usage or catalog state. It exits with code `2` when catalog drift exceeds
5%, since that is not a representative comparison.

Use the report as one input, not the decision by itself:

| Concern | JSON | SQLite |
|---------|------|--------|
| Operational simplicity and inspectable files | Strong default | More moving parts (DB, WAL, checkpoints) |
| Warm read latency | Usually cache-dominated | Usually cache-dominated |
| Atomic multi-record state and concurrent writers | Limited | Better fit |
| FTS/query capability | In-memory index | Native FTS5 and SQL diagnostics |
| Backup/restore | Copy/version JSON files | Back up DB plus WAL/SHM or checkpoint first |
| Current stability | Stable, default backend | Stable, opt-in backend |

Before switching a real catalog:

1. Compare the same server version, feature flags, host, and instruction set.
2. Verify exact ID/body parity after migration; do not compare raw file counts.
3. Run SQLite integrity, FTS row parity, required-field, duplicate, and orphan checks.
4. Benchmark warm reads with this script.
5. Separately test cold startup, migration duration, writes, concurrent mutation,
   backup/restore, crash recovery, and rollback in an isolated copy. This script
   deliberately does not exercise those destructive boundaries.

Two migration regressions are especially important when changing backend code:

- **Accepted-set parity:** seed JSON with valid instructions plus parseable files
	rejected by `IndexLoader`; SQLite migration must contain exactly the JSON
	backend's accepted IDs, not every parseable file.
- **Transport export/import round trip:** send an actual `index_dispatch export`
	payload through transport-level `index_import`; server-managed fields must be
	stripped or restored according to policy instead of being rejected before the
	import handler runs.

Strictly passive tests must not call instruction search or MCP get while
`INDEX_SERVER_AUTO_USAGE_TRACK=1`; those reads advance usage telemetry. This
benchmark uses dashboard routes that do not auto-track.
