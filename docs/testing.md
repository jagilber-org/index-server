# Testing

How the test suite is organized and run, how tests stay isolated from your machine, and the
evaluation harnesses for search and storage. For load testing a running server see
[stress_testing.md](stress_testing.md).

## Running the tests

| Command | What it runs |
|---------|--------------|
| `npm test` / `npm run test:fast` | The fast lane (`scripts/testing/test-fast.mjs`): stateful HTTP/TLS specs one per process, then the main batch. Every stage runs before the verdict, so one failure does not hide the rest |
| `npm run test:slow` | The slow and pre-push suite, listed in `scripts/testing/slow-tests.mjs` (multi-client reproductions, live-server and TLS integration, CLI-spawn tests) |
| `npm run test:unit` | Unit tests only (`vitest.config.unit.ts`) |
| `npm run test:all` | Every spec in one vitest run |
| `npm run test:contracts` | Tool contract schemas only |
| `npm run test:property` | Property-based / concurrency fuzz specs |
| `npm run test:stress`, `test:stress:focus` | Stress and handshake-flake suites with diagnostics on |
| `npm run coverage:ci` | Coverage run plus the coverage floor check |
| `npm run build:verify` | typecheck, build, fast lane, and the env and declaration guards |
| `npx vitest run <spec>` | One spec file |

Slow-suite rule of thumb: a spec moves to `slow-tests.mjs` when it takes more than about 10 s, binds
real servers that collide in the parallel batch, or reproduces a known intermittent problem. Each
entry says why. When a slow spec gets fast, move it back.

The pre-push hook runs the slow suite for code pushes (`scripts/hooks/pre-push.ps1`).

## Test layers

1. **Unit:** pure logic, such as classification normalization, governance hash projection and risk scoring.
2. **Service (in-process):** handlers (add, import, get, list, remove, groom, governance update) and how they surface loader and schema errors.
3. **Protocol (black-box):** a spawned server over JSON-RPC: initialize, tool calls, shutdown, and persistence across a restart.
4. **Concurrency and stress:** duplicate adds and overwrites, multi-client visibility.
5. **Property-based:** `fast-check` over generated instructions (category normalization, priority tiers, hashing). Keep each property under 100 runs in CI.

Principles:

- Every bug gets a failing test before the fix, in the lowest layer that can show it, plus a
  protocol-level guard when the bug came from layers interacting.
- Keep protocol tests deterministic: poll for a condition instead of sleeping.
- A test must exercise real production code. See [pr_review_checklist.md](pr_review_checklist.md).

Authentication tests: `src/tests/integration/dashboardAuth.spec.ts` (Bearer token, loopback
bypass, 401/403 on protected routes) and `tests/playwright/dashboard-auth.spec.ts` (the dashboard
login flow).

## Talking to the server from a test

`src/tests/helpers/mcpTestClient.ts` wraps the MCP SDK client. `createTestClient()` spawns a server
over stdio and returns a connected client; `src/tests/helpers/mcpTestClient.spec.ts` checks the
helper itself. For interactive checks against a configured server, the GitHub Copilot CLI works
too, for example `copilot -p "call index_search with keywords build"`.

## Test isolation

**Key principle:** Tests MUST NOT write to the repo root. All test suites use isolated
temporary directories (via `os.tmpdir()` or `process.cwd()/tmp/`) for instruction files.
The repo root does not contain an `instructions/` directory.

### 1. Temp Directory Isolation (PRIMARY)

All test suites that create instruction files use isolated temp directories:

```typescript
import os from 'os';
import path from 'path';
import fs from 'fs';

describe('myTestSuite', () => {
  const TEST_DIR = path.join(os.tmpdir(), `index-server-test-mysuite-${process.pid}`);

  beforeAll(() => {
    fs.mkdirSync(TEST_DIR, { recursive: true });
  });

  afterAll(() => {
    try { fs.rmSync(TEST_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('creates test file', () => {
    // Pass TEST_DIR via extraEnv for handshake tests:
    const { server, parser } = await performHandshake({
      extraEnv: { INDEX_SERVER_DIR: TEST_DIR }
    });
    // Or set process.env for direct-import tests:
    process.env.INDEX_SERVER_DIR = TEST_DIR;
  });
});
```

### 2. Handshake Tests (spawn child server)

Tests using `performHandshake()` must pass `INDEX_SERVER_DIR` via `extraEnv`:

| Test Suite | Isolation |
|-----------|-----------|
| `createReadSmoke.spec.ts` | `extraEnv: { INDEX_SERVER_DIR }` |
| `addVisibilityInvariant.spec.ts` | `extraEnv: { INDEX_SERVER_DIR }` |
| `manifestEdgeCases.spec.ts` | `extraEnv: { INDEX_SERVER_DIR }` |
| `governanceRecursionGuard.spec.ts` | Passes to `spawnServer()` |

### 3. Direct-Import Tests

Tests that import `indexContext` directly set `process.env.INDEX_SERVER_DIR` before the import:

| Test Suite | Notes |
|-----------|-------|
| `indexContext.usage.unit.spec.ts` | Sets env before importing indexContext |
| `usageSignal.unit.spec.ts` | Sets env before importing indexContext |
| `metaHints.unit.spec.ts` | Sets env before importing handlers |

### 4. Tests Using `createTestClient()`

Tests using the MCP test client helper pass `instructionsDir` option, which sets
`INDEX_SERVER_DIR` internally:

```typescript
const client = await createTestClient({ instructionsDir: tmpDir });
```

## .gitignore Safety Net

The `.gitignore` retains patterns as a secondary defense against repo root writes:

```gitignore
instructions/
```

This prevents any accidental repo-root instruction directory from being committed.

## Best Practices

### DO ✅

1. **Use `os.tmpdir()` for test directories** — never write to repo root
2. **Pass `INDEX_SERVER_DIR` to child processes** — via `extraEnv` or env
3. **Clean up in afterAll** — use `fs.rmSync(dir, { recursive: true, force: true })`
4. **Use `process.pid` in dir names** — prevents collision between parallel test runs

### DON'T ❌

1. **Don't hardcode `process.cwd()/instructions`** — use temp dirs
2. **Don't skip INDEX_SERVER_DIR** — all test servers need explicit dirs
3. **Don't create directories in repo root** — use `tmp/` or `os.tmpdir()`
4. **Don't rely on .gitignore alone** — isolation is the primary defense

## External-Tool Gating Pattern

Some integration tests need an external binary (e.g., `openssl`) that may
not be present on every CI image. These tests use a `spawnSync` probe in
`beforeAll` and gate each case with `it.skipIf(!available)` so missing
prerequisites produce **clean skips, not failures**.

Examples:

- `src/tests/dashboardTls.spec.ts` — original openssl-gated TLS smoke.
- `src/tests/certInit.spec.ts` — `--init-cert` integration tests; logs
  `[certInit.spec] opensslAvailable=<bool> reason="..."` to make the gate
  decision visible in CI output.
- `src/tests/unit/certInit.unit.spec.ts` and
  `src/tests/unit/cliParseInitCert.unit.spec.ts` — pure unit tests for the
  same module; do not require openssl and run on every image.

## Search Quality Evaluation (`npm run eval:search`)

`scripts/eval/search-eval.mjs` runs the known-answer query set in `eval/queries.json` against the synthetic catalog in `eval/fixture/catalog.json`, then reports hit@1/3/10, MRR, zero-result count and p50/max latency for each search mode. It runs on demand and is not a required CI check. Any change that alters default ranking  attaches a before/after table from it.

```bash
npm run eval:search                                 # tsc, then keyword + semantic, table
npm run eval:search -- --modes keyword              # one mode
npm run eval:search -- --out eval-report.json       # also write the JSON report (CI diffing)
node scripts/eval/search-eval.mjs --json            # JSON on stdout (npm prints a banner, so use node directly)
npm run eval:search -- --falsify drop-top           # break the ranking on purpose; the run must fail (exit 1)
npm run eval:search -- --no-thresholds              # report only, without gating on the floors
```

- **Isolation.** Each mode gets its own server process. Its catalog copy, DBs, embeddings, usage snapshot, logs, messaging, feedback and its cwd all live under one temp dir. Inherited `INDEX_SERVER_*` variables are stripped. Auto usage tracking, the dashboard and mutation are off. The run fails if the committed fixture or query set changes (sha256), or if a usage snapshot is written. The semantic model cache is the one path outside the temp dir: a dedicated `<tmp>/index-server-eval-models`, seeded by copying an installed cache if one exists, so the model is not downloaded on every run.
- **Integrity checks fail the run instead of skewing it.** The server must load exactly the fixture's entry count. Every response must echo the requested mode, because `index_search` silently degrades from semantic to keyword when the model cannot load.
- **Thresholds.** After a clean run, each mode is checked against the floors in `eval/thresholds.json` (hit@1 rate = hit@1 / queries, and MRR). A metric below its floor, or a mode with no floors at all, prints `BELOW THRESHOLD` and exits 1 after the report is printed. An unknown metric name in the file is an error, so a typo cannot switch a floor off. The floors sit just below the committed baseline. A change that intentionally moves the baseline updates them in the same PR, next to its before/after table.
- **Headline and per-class floors**. Each mode's headline summary, and the `floors` above, cover the five original classes only (43 queries). The `long-body` class is gated on its own by `classFloors` (`hitAt3Rate` = hit@3 / queries, and MRR). A class with floors but no queries in the report, or a mode that ran with no `long-body` floors, is a violation too, so the class cannot drop out of the gate silently. The semantic `long-body` floors are 0 until body vectors land (a later release raises them), so for now only that presence check can turn them red. The JSON report also carries an ungated `summaryAll` per mode, over every query, so the scoped headline is never read as the all-query rate.
- **Known characteristic: keyword scores fall as catalog bodies get longer.** BM25 body-length normalization (`BM25_B`, `src/services/searchAnyTerm.ts`) divides by the pool's average body length, so longer bodies elsewhere in the catalog favour body matches in short entries over title and summary matches. Adding the 20 long-body entries raised that average from 42.7 to 133.7 words and moved the keyword headline from hit@1 38/43, MRR 0.899 to 35/43, MRR 0.853 with no ranking change; the same 20 entries with short bodies measure exactly 38/43, MRR 0.899. The keyword floors were re-baselined to 0.79 / 0.83 for that reason. Real catalogs have far longer bodies than the fixture (measured 2026-11-21: average 841 words, p50 481), so keyword eval numbers here are likely flattering.
- **Metrics.** rank = position of the first wanted id in the results, so a multi-intent query counts as a hit if any wanted id appears. MRR is the mean of 1/rank and is bounded by `--limit` (default 10).
- **Query set.** Each entry is `{ class, q, want: [ids] }`, with class one of `paraphrase`, `exact-id`, `rare-term`, `body-only`, `multi-intent` or `long-body`. Before any server starts, the harness rejects unknown ids, an exact-id query that is not one of its wanted ids, and a body-only term that also appears in the title or `semanticSummary`.
- **Long-body queries** paraphrase one section buried in a long body, so the query text cannot show where the answer lives. Each one carries an `answer`: the verbatim phrase that does. The harness rejects a long-body query unless its `answer` is in the wanted entry's body, starts after word 540 of a body of at least 1,500 words, and appears in no title or `semanticSummary`, in no other entry, and not in the query itself. Words are a lower bound on the model's wordpiece tokens. The 20 committed handbook entries measure 2,033–2,089 tokens, with their answers at tokens 751–1,781.
- **Fixture.** The fixture is generated, not hand-edited. Change `scripts/eval/build-fixture.mjs`, run `node scripts/eval/build-fixture.mjs`, and commit both. A test asserts that the committed file matches the generator.
- **Adding a mode** (hybrid): add an entry to `MODES` in the harness with its server env and request arguments.

## Storage Decision Matrix (`npm run test:storage-matrix`)

Which backend and database a catalog uses is checked over every combination of
`INDEX_SERVER_STORAGE_BACKEND`, `INDEX_SERVER_SQLITE_PATH`, the catalog folder, the
catalog's own database, the shared `data/index.db` and the record: 31,752 states in 8
shards (`src/tests/unit/storage/storageBackendMatrix.*.matrix.ts`), each started,
restarted, written to and restarted, against rules A-H stated in
`storageBackendMatrix.harness.ts`. Expected results come from the fixture, never from the
code under test.

The files are named `*.matrix.ts`, so neither `test:fast`, the full suite nor the
push lane's coverage run includes them; the whole matrix takes about 13 minutes with 4 workers (799 s measured on Windows). Run it with
`npm run test:storage-matrix` (`MATRIX_OUT=<file>` writes the failing states as JSON,
`MATRIX_LIMIT=<n>` runs the first n states of each shard). The `storage-matrix` workflow
runs it on demand and when `storageBackendChoice.ts`, `catalogEvidence.ts` or the matrix
changes. Every rule also has named rows in the fast suite
(`storageBackendRound2/3/4.spec.ts`, `storageBackendDefault.spec.ts`,
`storageBackendMoved.spec.ts`), so a regression fails on every pull request.

## Environment-gated reproductions

Two intermittent reproductions only run when their variable is set, so they do not block routine
pushes while the anomaly is investigated. CI deep-diagnostic runs should set them.

| Spec | Variable |
|------|----------|
| `src/tests/importDuplicateAddVisibility.red.spec.ts` | `INDEX_SERVER_RUN_RED_IMPORT_DUP_ADD=1` |
| `src/tests/instructionsAddSkipVisibility.spec.ts` | `INDEX_SERVER_RUN_SKIP_VISIBILITY_RELIABILITY=1` |

Gate a reproduction only after it has blocked routine pushes repeatedly, document the variable at
the top of the spec, and remove the gate once the cause is fixed.

## Search filter coverage

`index_search` `fields` filters are covered in two places. Value matching is tested in-process in
`src/tests/search.spec.ts` (the FL-35 to FL-60 rows: enum scalars and OR-sets for `audience`,
`requirement`, `contentType`, `status`, `priorityTier` and `classification`; `teamIds` any/all/none;
numeric and date ranges, including inverted-range rejection; `workspaceId`, `version`,
`supersedes`). `src/tests/instructionSearchFieldsSchema.spec.ts` pins the advertised filter schema,
including `additionalProperties:false` and `minProperties:1`.

The live probe `scripts/dev/integrity/search-probe.mjs` (steps S8.x) repeats the enum checks
against a running server. Each step scopes its query with `fields.idPrefix` set to the run's own
prefix, so other records cannot displace the fixtures. Steps on server-managed or
server-recomputed fields (`usageCount`, `lastUsedAt`, `riskScore`) and on `teamIds` are marked
`[advisory:query-shape]`: they check only that the server accepts the query.

## Related Files

- `.gitignore`: Safety-net patterns
- `scripts/governance/validate-no-test-artifacts.mjs`: CI validation script
- `src/tests/helpers/mcpTestClient.ts`: Test client helper (passes INDEX_SERVER_DIR)
- `CONTRIBUTING.md`: Repo root policy
