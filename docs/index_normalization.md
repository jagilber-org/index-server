# Index Loading: Normalization, Salvage and Quality Gates

What the loader (`src/services/indexLoader.ts`) does to each instruction file when it reads the
catalog: which files it skips and why, which harmless authoring drift it repairs, when it rewrites
a file, and how to see each decision. Checked against 1.50.0 (instruction `schemaVersion` 10).

## Goals

- Every scanned file is either accepted or skipped with a reason: `scanned == accepted + skipped`.
- Common drift (legacy enum values, casing, punctuation in categories, slightly oversized bodies)
  is repaired and counted rather than rejected.
- The same file always loads to the same in-memory record, so the index hash only moves when
  content really changes.

The loader never edits titles or bodies, except truncating or splitting an oversized body (below).
Except for schema migration, everything on this page happens **in memory**: the file on disk is
left as written.

## Skip reasons

Each skipped file is counted under one reason in the load summary:

| Reason | Meaning | Action |
|--------|---------|--------|
| `ignored:governance-denylist` | Governance seed or bootstrap file, excluded on purpose | None |
| `ignored:non-instruction-config` | Operational JSON that is not shaped like an instruction | Move it out of the catalog folder if accidental |
| `ignored:template` | A `_templates` placeholder | None |
| `schema: <detail>` | Failed JSON schema validation after salvage | Fix the file |
| `classification` | Failed classification validation (for example a missing `deprecatedBy`) | Fix the file |
| `error` | Exception while loading | Investigate |

Skipped files and their reasons are also written to `_skipped.json` in the catalog folder.

## Salvage: drift the loader repairs

Salvage turns an otherwise hard reject into a normalized acceptance and increments a counter in the
summary's `salvage` object. The repaired value is kept in memory only, so the same counter fires on
every load until the file itself is fixed.

| Counter | Before | After |
|---------|--------|-------|
| `audience` | A legacy audience value (table below) | Mapped value |
| `audienceMissing` / `audienceInvalid` | Missing, or not `individual`/`group`/`all` | `all` |
| `requirement` | A legacy requirement value (table below) | Mapped value |
| `requirementFreeform` | A short sentence (under 300 characters, contains whitespace) | `recommended` |
| `requirementMissing` / `requirementInvalid` | Missing, or not a valid value | `recommended` |
| `priorityInvalid` | Below 1, above 100, or not a number | `50` |
| `priorityTierInvalid` | Not `P1`–`P4` | Removed and recomputed |
| `riskScoreNull` | `riskScore: null` | Field removed (it is optional) |
| `bodyTruncated` | Body longer than the body limit | Truncated to the limit |
| `bodySplit` / `bodySplitConflict` | Body longer than the limit, with auto-split on | Split into cross-linked parts (or the split lost a write race) |

### Legacy audience values

| Input (case-insensitive) | Output |
|--------------------------|--------|
| `system` | `all` |
| `developers`, `devs`, `team`, `teams`, `users`, `testers`, `admins`, `administrators`, `agents`, `powershell script authors` | `group` |
| `developer`, `dev` | `individual` |
| any other value containing `author` | `individual` |

### Legacy requirement values

| Input (any case) | Output |
|------------------|--------|
| `MUST`, `REQUIRED`, `MANDATORY` | `mandatory` |
| `SHOULD` | `recommended` |
| `MAY`, `OPTIONAL` | `optional` |
| `CRITICAL` | `critical` |
| `DEPRECATED` | `deprecated` |

### Content type

Valid values: `agent`, `skill`, `instruction`, `prompt`, `workflow`, `knowledge`, `template`,
`integration`. Anything else fails validation and is skipped; it is not salvaged.

## Body size

`INDEX_SERVER_BODY_WARN_LENGTH` sets the body limit: default 50,000 characters, clamped to
1,000–1,000,000. The schema's own ceiling is 1,000,000.

| Path | Body over the limit |
|------|---------------------|
| `index_add` / `index_import` | Rejected with `body_too_large` and advice to split into linked entries |
| Loader | Truncated (`bodyTruncated`, soft warning `body:truncated`) |
| Loader with `INDEX_SERVER_AUTO_SPLIT_OVERSIZED=1` | Split into cross-linked parts (`bodySplit`) |
| Any path, body at 90–100% of the limit | Accepted, soft warning `body:near-limit` |

## Normalization

Before validation the loader also maps legacy audience and requirement values (the tables above),
sanitizes categories, `primaryCategory` and an invalid `id`. Like salvage, these changes are made
in memory on every load and are not written back.

**The only load-time rewrite is schema migration.** When `schemaVersion` is missing or older than
the current one, `migrateInstructionRecord` (`src/versioning/schemaVersion.ts`) runs, and if it
changed the record the file is rewritten, only over the exact text that was read. A migrated file
is not rewritten again.

**A read-only server (`INDEX_SERVER_MUTATION=0`) writes nothing while loading**: migration
rewrites, auto-split part files, `_manifest.json` and `_skipped.json` are all skipped. The
in-memory result is the same.

### Category and `primaryCategory` sanitization

For each category: lowercase; trim; replace any character outside `[a-z0-9-_]` with `-`; collapse
runs of `-` and of `_`; strip leading and trailing `-`; truncate to 49 characters; if it still does
not start with a letter or digit, strip the leading characters that are not, and use
`uncategorized` if nothing is left. Then drop empty values, de-duplicate (first occurrence wins)
and keep at most 25.

`primaryCategory` gets the same treatment. If it is not in `categories` it is appended; if it
becomes empty it is dropped.

### `id` sanitization

Only applied when the id fails this pattern:

```regex
^[a-z0-9](?:[a-z0-9-_]{0,118}[a-z0-9])?$
```

Then: lowercase, trim,
replace invalid characters with `-`, collapse runs, strip leading and trailing `-`, truncate to 120
characters. If the result starts and ends with a letter or digit it replaces the id; otherwise the
original id is kept (and the file may still be skipped by schema validation).

## Seeing what the loader did

- **Load summary.** Each load logs one `index-summary` event with the scanned, accepted and skipped
  counts, the skip reasons and the salvage counters.
- **Skips.** Each skip is logged at WARN as `[index:skip] <file>: <reason>`.
- **Per-file trace.** `INDEX_SERVER_FILE_TRACE=1` emits `[trace:index:file-end]` with the file,
  whether it was accepted, and the reason. See [tracing.md](tracing.md).
- **Normalization audit.** `INDEX_SERVER_NORMALIZATION_LOG=1` appends one JSON line per normalized
  file and load to `<STATE_ROOT>/logs/index-normalization.log`; set it to a path to write elsewhere.
  Each record has `ts`, `file`, `originalId`, `finalId` and `changes`, which lists only the changed
  fields (`id`, `audience`, `requirement`, `categories`, `primaryCategory`) with `before` and
  `after`. Because normalization is in memory, an unfixed file is logged again on every load: the
  log is a list of files to fix at the source. Logging never blocks a load.

## The catalog `_manifest.json`

After a successful load the loader writes `_manifest.json` into the catalog folder (not in
read-only mode). It is excluded from later scans and validated against
`schemas/manifest.schema.json`; a mismatch is logged and never blocks the load.

| Field | Meaning |
|-------|---------|
| `version` | Manifest format version (1) |
| `generatedAt` | When it was written |
| `count` | Accepted entries; equals `entries.length` |
| `hash` | Index hash over `id:sourceHash` in stable order |
| `summary` | The load summary (acceptance, salvage, reasons) |
| `entries[]` | `id`, `title`, `priority`, `priorityTier`, `audience`, `requirement`, `sourceHash`, `bodyHash` |

This is separate from the state-root index manifest described in [manifest.md](manifest.md).

## Writing instructions that load cleanly

1. `audience`: `individual`, `group` or `all`.
2. `requirement`: `mandatory`, `critical`, `recommended`, `optional` or `deprecated`.
3. `priority` 1–100, lower is more important.
4. Keep `body` under 90% of the limit (45,000 characters by default); split larger content into
   linked entries.
5. Keep governance bootstrap and other operational files out of the catalog folder.

The tests that hold these rules are `src/tests/IndexQuality.spec.ts` (`scanned == accepted +
skipped`, no enum-drift rejects, salvage counters present, no body over the limit) and
`src/tests/manifest.spec.ts`. A new salvage rule needs its own counter, a test, and a row in the
salvage table above.
