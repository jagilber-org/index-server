# Migration & Verification Guide

How to upgrade an existing Index Server install to 1.50.0, how to roll back, how to move a
catalog between the JSON and SQLite backends, and how to check the result.

1.50.0 is the first public release after 1.42.4. There were no 1.43 to 1.49 releases. If you
are on 1.32.0 or earlier, also read [Coming from 1.32.0](#4-coming-from-1320).

The release notes in [CHANGELOG.md](../CHANGELOG.md) list every behaviour change. This guide
covers only what you have to do, or decide, to upgrade safely.

## 1. Upgrading from 1.42.x to 1.50.0

### 1.1 Before you upgrade

1. **Stop every server process that uses the catalog.** That is one process per MCP client,
   plus the dashboard and any `leader` or `follower` process. Every process that shares a
   catalog, or a messaging directory, must run 1.50.0 or later: an older process does not take
   part in the new compare-and-swap check, so it can overwrite newer edits.
2. **Copy the catalog** somewhere the server cannot write to. This copy is your only rollback
   (see [Rolling back](#2-rolling-back-to-1424)).
   - **JSON:** the whole instructions directory (`INDEX_SERVER_DIR`), including `.archive/`.
     Auto-backups taken by 1.42.4 or earlier copy only the top-level `*.json` files, so they
     do not include archived entries.
   - **SQLite:** the database file (`INDEX_SERVER_SQLITE_PATH`, default `data/index.db` under
     the state root) and its `-wal` and `-shm` files, if they exist.
   - Usage counts on JSON live in `data/usage-snapshot.json` (`INDEX_SERVER_USAGE_SNAPSHOT_PATH`);
     copy it too if you want them back after a rollback.
3. **On JSON, exclude `.revisions/`** from any sync or version control of the instructions
   directory. 1.50.0 creates it at the first edit, and it holds every kept earlier version.
   Exclude the server's dot files there too (`.index-server-*` and `.index-version`; the list is
   in [configuration.md](configuration.md#revision-history)). A deleted preparation lock file
   lets a second process prepare the catalog at the same time until the first notices.
4. **Check the Node.js version.** The supported range is now `^22.22.2 || ^24.15.0 || >=26`
   (it was `>=22`).
5. **Decide about revision history.** It is on by default. To opt out, set
   `INDEX_SERVER_REVISION_HISTORY_ENABLED=0` **before** the first start of 1.50.0. Turning it
   off later deletes nothing. See [revision_history.md](revision_history.md#upgrading-revision-history-is-on-by-default).

1.50.0 also takes a snapshot of the catalog before it first changes it
([1.2](#12-what-the-first-start-of-1500-does)). Make your own copy anyway: the snapshot is
written to the same disk as the catalog. If it cannot be written, for example on a full disk or
with a backups folder the server cannot write to, **the server does not upgrade the catalog.**
Every tool that uses the catalog then answers with a retryable error, and `health_check` says
the same: it names the backups folder, the reason, and the two ways forward. Either fix the
folder (free space, permissions, or point `INDEX_SERVER_BACKUPS_DIR` at a writable folder), or
set `INDEX_SERVER_UPGRADE_WITHOUT_SNAPSHOT=1` to upgrade without a way back. Put it in the `env`
of the server's entry in your MCP client configuration and restart the client (or the server):
the server keeps retrying, but its retries do not pick up a changed setting.

### 1.2 What the first start of 1.50.0 does

The first start with writes enabled (the default) upgrades the catalog in place. A server
started with `INDEX_SERVER_MUTATION=0` upgrades nothing and writes nothing.

| Backend | What changes on disk |
|---------|----------------------|
| JSON | Every record is rewritten with `schemaVersion: "10"` and a new `contentRevision` field (the compare-and-swap counter, starting at `1`). Archived records in `.archive/` are not rewritten. |
| SQLite | The database schema is migrated from version 3 to version 5. This adds the revision tables, a `content_revision` column and a rebuilt full-text index that now covers `semanticSummary`. |
| Both | `metrics/activity.db` is rebuilt the first time it is opened. Rows from before 1.50.0 record no catalog, so they no longer appear in the dashboard chart. |

In a test, a catalog written by 1.42.4 (active entries, archived entries, an active and archived
id collision, a removed entry, and usage counts with a signal) was opened with 1.50.0 on each
backend. Every active entry, body, usage count and archived entry was served unchanged, and the
removed entry stayed removed. That held for JSON to JSON, SQLite to SQLite, and JSON to SQLite
through the first-start import.

**Preparation.** The server prepares a catalog before anything reads or writes it. Preparation
takes the pre-upgrade snapshot, adds the starter entries, upgrades the JSON records or runs the
one-time SQLite import, and then marks the catalog as prepared.

- **The snapshot** goes to `pre-upgrade-1.50.0-<time>-<id>/` in the backups folder, which by
  default sits beside the catalog folder. It holds the records and `.archive/` as they were, the
  JSON usage counts, a copy of an older SQLite `index.db`, and a `RESTORE.txt` with this
  catalog's paths. The server logs one INFO line with its path. A snapshot is taken whenever
  an older catalog is about to be upgraded and no snapshot of that exact state exists. So after
  a rollback to 1.42.4 and more work there, the next upgrade takes a second snapshot, and the
  first one is kept. The same state again (rolled back with nothing changed) takes none.
- **No snapshot, no upgrade.** If the snapshot cannot be written, nothing is changed and
  preparation fails with `catalog.failure.code: "snapshot_unwritable"` and
  `catalog.failure.folder` in `health_check`. It is retried at most every 30 s and on the next
  start. `INDEX_SERVER_UPGRADE_WITHOUT_SNAPSHOT=1` upgrades anyway; `health_check` then shows
  `catalog.snapshotWarning`.
- **One process prepares at a time.** It holds a lock beside the catalog:
  `.index-server-prepare.lock` in the folder on JSON, or `<database>.prepare.lock` on SQLite.
  The operating system releases the lock when the process ends, so a crashed process does not
  delay the next start. Other processes wait.
- **Until preparation finishes,** every tool that uses the catalog waits up to 1.5 s, then
  answers JSON-RPC error `-32010`, for example "The catalog is still being prepared (…
  snapshot: 1750 of 20000). Nothing was read or written. Retry in about 2 s." The error
  carries `data.reason: "catalog_preparing"`, `retryable: true` and `retryAfterMs`. Retry
  after that time.
- **What answers at once:** `initialize`, `tools/list` and `health_check`. While preparing,
  `health_check` reports `status: "degraded"` with `catalog.reason: "catalog_preparing"` and
  the current step.
- **How long it takes:** a few seconds for a catalog of hundreds of entries. On a JSON catalog
  of 20,000 entries the first start after the upgrade takes more than a minute; see
  [the release notes](release_notes_1.50.0.md#known-issues).


**Which backend an upgraded install uses.** Upgrading never moves a catalog to another backend.
The full rules are in [configuration.md](configuration.md#which-backend-a-catalog-uses). In short:

- **An explicit setting wins.** `INDEX_SERVER_STORAGE_BACKEND=json` or `=sqlite` is always used,
  and is never recorded. A 1.42 SQLite install, which set `sqlite`, keeps its shared
  `data/index.db`.
- **An existing JSON catalog stays on JSON,** whatever any database holds.
- **A new catalog uses SQLite,** with a database of its own under the state root
  (`data/catalogs/...`).
- **A moved or renamed catalog folder keeps its database.** A marker file in the folder names
  it. A copy of a folder that still exists gets a database of its own.
- **Nothing is hidden without a warning.** If entries exist anywhere the server can see for
  this catalog but are not served, one WARNING names every such place, with a count and the
  setting that shows them. It repeats on every start until you resolve it.

With the variable unset, the server records its decision at the first start, so later starts
agree. The startup log has one `[storage] backend=...` line that says which backend was chosen
and why, and `health_check` reports the same under `storage`.

### 1.3 Behaviour you will notice

The full list is in the 1.50.0 section of [CHANGELOG.md](../CHANGELOG.md). The ones that most
often need a client or operator change:

- **Revision history.** Every write that changes content keeps the content it replaced.
  `index_remove` with no `mode` keeps the removed content as one more revision and returns
  `historyRetained`; pass `mode: "purge"` to remove an entry together with its history.
  History is not back-filled: the first revision kept for an entry edited before the upgrade
  records the missing numbers as a declared gap.
- **An invalid `INDEX_SERVER_REVISION_*` value stops startup.** Before, invalid values fell back
  to their defaults.
- **Read-only mode writes nothing.** Under `INDEX_SERVER_MUTATION=0` every mutating tool and
  every non-GET dashboard `/api` route is refused.
- **Dashboard HTTP clients** that send `POST`, `PUT`, `PATCH` or `DELETE` without an `Origin`
  header must send `X-Index-Server: 1` or an `Authorization` header, or get `403`. A dashboard
  reached by a DNS name needs that name in `INDEX_SERVER_DASHBOARD_ALLOWED_HOSTS`.
- **Keyword search** ranks entries that match any query word (BM25), so expect more results in a
  different order.
- **`index_patch`** bumps the patch version on a body change unless you pass `bump: "none"`.
- **Concurrent edits:** `index_add` (overwrite), `index_patch` and `index_governanceUpdate`
  accept `expectedRevision`; a stale write returns `precondition_failed` and writes nothing.
- **`tools/list` is smaller.** A default install lists 6 tools: `index_search`,
  `index_dispatch`, `health_check`, `help_overview`, `usage_track` and `feedback_submit`. The full
  search `fields` schema and the per-action parameter text moved to
  `index_dispatch {"action":"capabilities"}`.
- **First-write approval covers every tool that changes the catalog.** On a catalog that holds
  only its starter entries, the first write is refused until a person approves it: call
  `index_dispatch {"action":"bootstrapRequest"}`, ask the user, then
  `index_dispatch {"action":"bootstrapConfirm","token":"…"}`. A catalog that already holds your
  entries is not affected.
- **The setup wizard no longer writes the VS Code Local harness.** `--target vscode` is
  refused. Use `--target copilot`, and `--setup --non-interactive --migrate-legacy --write` to
  move an existing entry. Microsoft removes the Local harness in February 2027.

### 1.4 Check the upgrade

Run these against the upgraded server, before you let clients back in:

| Step | Call | Expect |
|------|------|--------|
| 1 | `health_check` | `status: "ok"`, `version: "1.50.0"`, and `index.accepted` equal to the number of entries you had |
| 2 | `index_dispatch {"action":"list","limit":0}` | the same count, and your ids |
| 3 | `integrity_verify` | `issueCount: 0` |
| 4 | `index_dispatch {"action":"revisionStatus"}` | `captureEnabled` as you chose, and `policy` with your retention settings |
| 5 | `usage_hotset` | your most-used entries, with the counts they had before |
| 6 | `index_dispatch {"action":"listArchived"}` | your archived entries |

If any count is lower than before, stop the server and read the startup log for
`[index:skip]` lines before writing anything.

## 2. Rolling back to 1.42.4

1.50.0 does not convert a catalog back. To roll back, you restore a copy taken before the
upgrade: either the snapshot 1.50.0 took, or your own copy. Every edit made under 1.50.0 is
lost either way.

### 2.1 With the pre-upgrade snapshot

Find the snapshot folder from the startup log, or look for `pre-upgrade-1.50.0-*` in the backups
folder. If there are several for this catalog (you rolled back before and upgraded again), the
newest holds the latest state; each `RESTORE.txt` says when its snapshot was taken. Its
`RESTORE.txt` lists these steps with this catalog's paths:

1. Stop every index-server process that uses the catalog.
2. **JSON catalog:** move the instructions folder aside and create it again. Copy into it every
   `*.json` file from the snapshot except `manifest.json`, and the snapshot's `.archive` folder.
   To keep the usage counts, copy the snapshot's `data/usage-snapshot.json` to
   `data/usage-snapshot.json` under the working folder 1.42.4 starts in, or to
   `INDEX_SERVER_USAGE_SNAPSHOT_PATH`.
3. **If 1.50.0 imported that JSON catalog into SQLite,** also delete that `index.db` and its
   `-wal` and `-shm` files, or start 1.42.4 with `INDEX_SERVER_STORAGE_BACKEND=json`.
4. **SQLite catalog** (1.42.4 ran on SQLite): delete `index.db` and its `-wal` and `-shm` files,
   and copy the snapshot's `index.db` in their place.
5. Install and start 1.42.4.

The release review followed `RESTORE.txt` literally for three catalogs created by 1.42.4: a JSON
catalog, a SQLite catalog, and a JSON catalog that 1.50.0 had imported into SQLite. Each time,
1.42.4 served the same entries afterwards.

### 2.2 With your own copy

1. Stop every 1.50.0 process.
2. Move the catalog aside: the instructions folder, or the database and its `-wal` and `-shm`
   files. Do **not** copy the backup on top of it. On JSON that leaves `.revisions/` behind, with
   every kept earlier version in it.
3. Put the pre-upgrade copy in its place, and install 1.42.4.

### 2.3 What does not work

- **Opening a 1.50.0 JSON catalog with 1.42.4.** Tested: 1.42.4 loads **zero** active entries.
  It rejects every rewritten record, because its schema does not allow `contentRevision`, and
  logs `[index:skip] <id>.json: schema: (root): must NOT have additional properties` for each
  one. It also rewrites those files and `_manifest.json` and `_skipped.json`. Opening the
  catalog with 1.50.0 again serves everything, including edits made under 1.50.0.
- **Opening a 1.50.0 SQLite catalog with 1.42.4.** 1.42.4 serves the entries. But it re-stamps
  the schema version, resets `contentRevision` on every row it writes, and leaves stale full-text
  entries. 1.50.0 detects this the next time it opens the database and renumbers every entry,
  with an ERROR. That repair is a safety net, not a way back.
- **Exporting from 1.50.0 and loading the export with 1.42.4.** The export keeps
  `contentRevision`, so 1.42.4 skips every record.
- **Turning revision history off.** The upgrade happens whatever that setting is.

Once 1.42.4 runs correctly on the restored catalog, delete what you moved aside. It holds all
the history kept since the upgrade.

[revision_history.md](revision_history.md#downgrading-to-an-older-version) covers what rolling
back means for history that 1.50.0 kept.

## 3. Moving a catalog between JSON and SQLite

Both backends are stable and supported. `INDEX_SERVER_STORAGE_BACKEND` selects one; moving the
data is a separate step. Back up the catalog before either move.

**JSON to SQLite.** Start the server with `INDEX_SERVER_STORAGE_BACKEND=sqlite`. On the first
start against an empty database, the server imports the JSON files in `INDEX_SERVER_DIR` once
(`INDEX_SERVER_SQLITE_MIGRATE_ON_START`, on by default) and records that it did. The import
copies archived entries and revision history with the records. After that the database is the
only source of truth: the JSON files are never imported again, and later changes to them are
ignored. Use `index_import` to bring files in on purpose.

**SQLite to JSON.** Run `index-server --storage-export-json <dir>` with the same settings the server
uses. It writes active and archived entries, revision history and usage counts to `<dir>` as JSON
files, and prints the two settings to switch (`INDEX_SERVER_STORAGE_BACKEND=json` and
`INDEX_SERVER_DIR=<dir>`). It reads a copy of the database, so the database itself is never
changed. It refuses a folder that holds ids the export does not contain, so it cannot bring back
entries you deleted under SQLite, and it refuses a catalog whose one-time import has not finished.
The dashboard admin route `POST /api/sqlite/export`
([sqlite_admin_api.md](sqlite_admin_api.md#post-apisqliteexport)) does the same into the configured
`INDEX_SERVER_DIR`.

Without `INDEX_SERVER_STORAGE_BACKEND`, the server uses the backend it recorded for the catalog
at its first start (see [1.2](#12-what-the-first-start-of-1500-does)). To switch, set the
variable.

The settings for each backend are in [configuration.md](configuration.md), and how history moves
in a migration is in [revision_history.md](revision_history.md#migration).

## 4. Coming from 1.32.0

The 1.40.0 to 1.42.4 releases also changed upgrade-relevant behaviour. Read the matching
sections of [CHANGELOG.md](../CHANGELOG.md); in short:

- **1.42.0:** the activity database, logs, metrics and backups moved from the client's working
  directory to the per-user state directory (`INDEX_SERVER_STATE_ROOT`). To keep the old activity
  history, run `node scripts/deploy/merge-activity-dbs.mjs` from a clone of the repository
  before the first start. The script is not in the npm package.
- **1.42.0:** `index_dispatch` refuses write actions under `INDEX_SERVER_MUTATION=0`
  (`mutation_blocked`), and tools that are not declared in the tool registry can no longer be
  called.
- **1.41.0:** usage tracking is on by default in every profile (`INDEX_SERVER_USAGE_ENABLED=0`
  turns it off).
- **1.40.0:** `index_dispatch list` returns at most `INDEX_SERVER_DEFAULT_PAGE_SIZE` (50) entries
  by default; pass `limit: 0` for all. The dashboard WebSocket no longer accepts the admin key as
  a URL query parameter.

Then follow [section 1](#1-upgrading-from-142x-to-1500). The rollback rules in
[section 2](#2-rolling-back-to-1424) apply to 1.32.0 as well: keep the pre-upgrade copy.

## 5. Instruction schema versions

The record schema version is `schemaVersion` on each entry, and the constant is in
`src/versioning/schemaVersion.ts`. The loader migrates older records when it reads them, and a
writer stamps the current version on the next write.

| Version | Change | Data transform |
|---------|--------|----------------|
| 2 | `reviewIntervalDays` | Derived from priority tier and requirement |
| 3 | `primaryCategory` | First category, injected into `categories` if missing |
| 4 | Optional `sourceWorkspace` and `createdByAgent` | None |
| 6 | Canonical eight-value `contentType` (`agent`, `skill`, `instruction`, `prompt`, `workflow`, `knowledge`, `template`, `integration`) | None; other values fail validation |
| 7 | Archive metadata (`archivedBy`, `archiveReason`, `archiveSource`, `restoreEligible`) | None |
| 8 | Optional `links` array | None |
| 9 | Optional `signalHistory` and `lastSignaledAt` | None |
| 10 | `contentRevision` (compare-and-swap counter), 1.50.0 | Initialised to `1` |

`schemas/instruction.schema.json` accepts `schemaVersion` 6 to 10. Older builds reject fields
they do not know, so a record written by a newer schema version is not readable by an older
build (see [section 2](#2-rolling-back-to-1424)).

## 6. Governance hash reproducibility

`index_governanceHash` returns a hash over a projection of each entry's governance fields, so you
can detect metadata drift without hashing bodies. The projection, per entry and sorted by `id`:

```json
{ "id", "title", "version", "owner", "priorityTier", "nextReviewDue", "semanticSummarySha256", "changeLogLength" }
```

The projections are serialized, joined with `\n`, and hashed with SHA-256. With
`GOV_HASH_TRAILING_NEWLINE=1`, a final newline is added before hashing; set it the same way in
every process that compares hashes.

A useful CI check: call `index_governanceHash` twice in one process, and once after
`index_dispatch {"action":"reload"}`, and require the same hash when nothing was edited.
