# Index Manifest & Materialization Architecture

Manifest file format `version: 1`, checked against 1.50.0.

This document specifies the index manifest subsystem, its lifecycle, invariants, fast‑load shortcut, and the opportunistic in‑memory materialization semantics that eliminate historical add→get race windows.

## Purpose

The manifest provides a lightweight persisted snapshot of Index structural state to:

* Support rapid drift detection without re‑reading all instruction files when unchanged.
* Enable future fastload optimizations (hash/mtime short‑circuit) guarded by `INDEX_SERVER_MANIFEST_FASTLOAD`.
* Supply deterministic debug evidence (entry count + stable ordering) for support.
* Facilitate integrity / governance hash troubleshooting by surfacing count discrepancies early.

## File Format

`<STATE_ROOT>/snapshots/index-manifest.json` by default; `INDEX_SERVER_MANIFEST_PATH` overrides
it (`src/config/serviceEnv.ts`). Example written by a 1.50.0 server (hashes shortened):

```jsonc
{
  "$schema": "../schemas/manifest.schema.json",
  "version": 1,
  "generatedAt": "2026-12-17T19:07:41.354Z",
  "count": 4,
  "entries": [
    { "id": "002-content-model", "sourceHash": "59c82dfb…", "bodyHash": "59c82dfb…" },
    { "id": "003-content-types", "sourceHash": "93d4c9ac…", "bodyHash": "93d4c9ac…" }
    // ... stable lexicographical ordering by id
  ]
}
```

The schema is `schemas/manifest.schema.json`.


### Invariants

| Invariant | Rationale |
|-----------|-----------|
| `entries` sorted by `id` | Deterministic diff & binary search potential |
| `count === entries.length` | Sanity check for partial writes |
| Write is atomic (temp + rename) | Crash safety |

## Generation Lifecycle

1. Any successful mutation (add/import/remove/governanceUpdate/groom/enrich) calls a unified helper `attemptManifestUpdate()`.
2. Helper computes projection: `[{id, sourceHash}]` from current in‑memory Index.
3. Hash of `id:sourceHash` lines computed (sha256) – matches internal index hash basis.
4. JSON serialized with stable formatting and written atomically.
5. Metric counters incremented (`manifest:write`, failures → `manifest:writeFailed`).

## Environment Flags

| Flag | Effect | Use Case |
|------|--------|----------|
| `INDEX_SERVER_MANIFEST_WRITE=0` | Skips all writes silently (helper returns early). | Read‑only diagnostics, perf profiling |
| `INDEX_SERVER_MANIFEST_FASTLOAD=1` | Reserved preview: drift checks trust the manifest when its count equals the index count, and report the result as `verified: false` (nothing was compared). | Faster drift checks on large catalogs |

When `INDEX_SERVER_MANIFEST_WRITE=0`, internal memory state & normal operations continue unaffected; only persisted manifest is suppressed.

## Drift Detection Flow

```mermaid
---
config:
    layout: elk
---
sequenceDiagram
    participant Loader
    participant FS as File System
    participant Manifest as Manifest Helper
    Loader->>FS: Enumerate instruction *.json
    Loader->>Loader: Build id:sourceHash list
    alt Drift Check Enabled
        Loader->>Manifest: Compute new hash
        Manifest-->>Loader: Existing manifest signature
        Loader->>Loader: Compare (count/hash)
        Note over Loader: If mismatch -> emit drift trace
    end
    Loader-->>Caller: Index state
```

### Drift Categories

| Category | Condition | Example Action |
|----------|-----------|----------------|
| None | count & hash identical | No log beyond normal startup |
| Count Only | count differs, hash differs | Recompute manifest (mutation path) |
| Hash Only | count same, hash differs | Potential body edits / governance hash unaffected |
| Missing Manifest | file absent | Generate after first mutation |
| Disabled | `INDEX_SERVER_MANIFEST_WRITE=0` | Suppress writes; drift still detectable in memory |

## Opportunistic In‑Memory Materialization (Race Elimination)

Prior behavior: Mutations always invalidated Index, forcing a reload; on Windows a timing gap could allow an immediate follow‑up list/get to miss the just‑added entry.

Current (1.4.1+) behavior:

| Scenario | Path |
|----------|------|
| Index already loaded | Direct in-memory update: if id exists update fields; else push to list & map. No dirty mark. |
| Index not yet loaded | Falls back to lazy load on first read (unchanged). |

After in‑memory insertion the `.index-version` file is touched AND the version token/mtime are synchronized back into `state` to avoid a spurious immediate reload.

Benefits:
 
* Zero window where new id is absent from subsequent operations in same process.
* Reduced disk churn (no reload necessary for each single add).
* Predictable behavior for test harnesses expecting immediate visibility.

## Fastload Shortcut (Design; only the count shortcut exists)

When enabled via `INDEX_SERVER_MANIFEST_FASTLOAD=1` and a valid manifest exists:

1. Compute directory signature (file list + mtime + size aggregate hash).
2. If signature unchanged since last run and manifest present:
   * Load manifest JSON → materialize skeleton entries with `id` & `sourceHash` only.
   * Mark state as provisional; lazily hydrate full entries on first access (list/get/search) OR run background hydration.
3. If any validation fails (hash mismatch, manifest parse error) fallback to full load.

Of this design, only the count shortcut in drift checks exists (`computeManifestDrift` in `src/services/manifestManager.ts`); loading still reads every entry.

## Failure Modes & Handling

| Failure | Handling | Severity |
|---------|----------|----------|
| Write throws (IO) | Increment `manifest:writeFailed`, continue (non-fatal) | Warn |
| Corrupted existing manifest | Logged, regenerated on next mutation | Warn |
| Hash mismatch under fastload (future) | Fallback full load | Info |
| Disabled but file exists and stale | Ignored until re-enabled | Info |

## Testing Strategy

| Test Focus | Assertion |
|------------|----------|
| Disabled Write Mode | No manifest file created/modified during mutations |
| Corruption Repair | Manual file corruption fixed after next mutation |
| Count Drift | Adding N entries increases `count` appropriately |
| Hash Stability | Re-adding identical files does not change hash |
| Opportunistic Add | writeEntry path surfaces new id without reload |

## Related Documents

* [architecture.md](architecture.md) – High level component & data lifecycle
* [configuration.md](configuration.md) – Environment flag descriptions
* [tools.md](tools.md) – `manifest_status`, `manifest_refresh`, `manifest_repair` and the dispatch `manifest*` actions
* [migration.md](migration.md) – Schema migration impacts (none for the manifest)

---
Maintainer Note: Keep this document updated when enabling fastload or altering manifest schema fields.
