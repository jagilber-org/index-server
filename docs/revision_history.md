# Revision history: rollout, capacity and incident runbook

> **Editing current content does not erase history.**
>
> Revision history is **on by default**. Editing or removing an instruction does not erase its earlier versions: they are kept on this machine and stay readable through `index_dispatch getRevision` by any client that can call this server. `index_remove` with no `mode` keeps the removed content too; pass `mode: "purge"` to erase it.
>
> To erase history, follow the [incident runbook](#incident-runbook-a-leaked-secret-or-personal-data) below. A purge removes history from the live index only: it does not reach backups, exports, or data the storage engine or file system may still hold, and if the content was a credential, rotate it; purging is not a substitute. To stop keeping new versions, set `INDEX_SERVER_REVISION_HISTORY_ENABLED=0` ([Opting out](#opting-out)); that deletes nothing already kept. The full notice, with the retention defaults, is in [configuration.md](configuration.md#revision-history).

Revision history keeps earlier versions of an instruction when its content changes. This page is for the operator who upgrades to a version with it on, runs a server with it on, or has history left over from a time it was on.

- Settings, validation, the retention pass, the dry-run report and what "capture off" means: [configuration.md, Revision History](configuration.md#revision-history).
- The read actions and the two admin tools: [tools.md](tools.md#revision-history-reads).
- How it is stored and numbered: [architecture.md, Revision History](architecture.md#revision-history).

## Upgrading: revision history is on by default

From 1.50.0, revision history is **on unless you turn it off**. Read this section before you upgrade a server whose catalog you care about.

### What changes on upgrade

- **Every content-changing write keeps the content it replaced** as a revision, on both backends: the write paths listed in [configuration.md](configuration.md#revision-history). A write that changes no content keeps nothing.
- **`index_remove` with no `mode` no longer erases the removed content.** It keeps the entry's history, adds the removed content as one more revision, and returns `historyRetained`. Pass `mode: "purge"` to remove an entry together with its history.
- **History is not back-filled.** Earlier edits were never captured, so the first revision kept for an entry edited before the upgrade declares the missing numbers as a gap (`1..N−1`). `integrity_verify` lists it in `declaredGaps`, as information, not a finding.
- **On JSON, `.revisions/` appears** inside the instructions directory at the first capture. If that directory is synced, shared or version-controlled, exclude `.revisions/` **before** you upgrade.
- **The first load of each catalog records that capture is on**, as one entry in `.revisions/_capture-state.jsonl` on JSON or in the `metadata` table on SQLite, so that `revisionStatus` can later show when capture was off. A load under `INDEX_SERVER_MUTATION=0` records nothing.
- **Writes cost slightly more.** We measured an ordinary write with capture at +0.30 to +0.36 ms (p50) and +1.6 to +3.5 ms (p99) over the same write without it. A write to an entry already at the hard cap also prunes one revision. That case has its own allowance, +5 ms (p50) and +15 ms (p99), and measured +0.86 to +0.91 ms and +1.4 to +2.6 ms on SQLite, +2.9 ms and +5.6 to +11.7 ms on JSON.
- **Upgrading from 1.42.4 or earlier also migrates the catalog**, whatever the capture setting. JSON records are rewritten at the first load with mutations on, with `schemaVersion` 10 and a `contentRevision`, and a SQLite catalog moves from schema 3 to 5. This is what makes a downgrade unsafe ([Downgrading](#downgrading-to-an-older-version)).

### How much storage to expect

The figures, and how to bound them, are in [Capacity guidance](#capacity-guidance) below. In short:

- At the measured edit rate of a 603-entry catalog, history is **72.1 MB after one year and 150 MB after three** (raw snapshot bytes; on SQLite multiply by 1.21). Nothing is pruned from that catalog in either period, because no entry passes the floor of 50 revisions.
- Bytes keep growing after the revision count stops, because every revision carries the entry's whole `changeLog`. One entry at the hard cap of 1,000, with 50,000-character bodies, measured **100.1 MB after 1,000 edits and 101.1 MB after 1,010**, and each further edit adds about 98 kB.
- An edit-heavy catalog of 10,000 or more entries should plan for the "daily" and "hard cap" rows of the capacity table, not the measured-rate rows.
- To see what you actually have, call `index_dispatch revisionStatus {}` (`totals.bytes`), and compare `captured.bytes` with `pruned.bytes` in `metrics_snapshot`.

### Opting out

Set `INDEX_SERVER_REVISION_HISTORY_ENABLED=0` (or `false`, `no`, `off`) in the server's environment, or in the dashboard Configuration panel, **before the first start of the new version**. The setting is read at startup, so a change takes effect on the next restart. Any value other than `1/true/yes/on` or `0/false/no/off` fails startup; an empty value counts as unset, which is now on.

With capture off from the first start, no write keeps a revision and no capture state is recorded. Compare-and-swap, the high-water records, purge and the retention pass still run ([configuration.md, "With capture off"](configuration.md#revision-history)).

### JSON or SQLite for heavily edited catalogs

**Use SQLite for a catalog whose entries are edited hundreds of times.** Both backends are stable and supported; SQLite is the default for new installs. A JSON catalog stays on JSON until you switch it (`INDEX_SERVER_STORAGE_BACKEND=sqlite`, [configuration.md](configuration.md#switching-backends)). Measured for one entry with 1,000 kept revisions of a 50,000-character body:

| | SQLite | JSON |
|---|---|---|
| `listRevisions(50)` for that entry | p99 ≤ 0.6 ms | median 79 to 82 ms (4 ms at 50 kept) |
| a write that also prunes at the cap, over an ordinary write | +0.9 ms (median) | +2.9 ms (median) |
| where history lives | three tables in the catalog database, about 1.2 × the raw snapshot bytes on disk | one file per revision under `.revisions/<id>/` |

- JSON keeps one file per revision: 42,023 files for 10,000 entries after a year at the measured rate, and 3.65 million if every entry is edited daily.
- The JSON startup recovery scan measured 164 to 192 ms at 615 entries × 50 revisions, against a 200 ms target, and held it only on a quiet machine.
- A JSON ↔ SQLite migration copies history ([Migration](#migration)), so you can move a catalog after the upgrade.

### Back up before you upgrade

A downgrade across this release is not supported (next section), so the backup you take now is your rollback.

1. **Stop every server that uses the catalog.** Mixed versions on one catalog are not supported: every process sharing it must run this version or later.
2. **Copy the catalog:**
   - **JSON:** the whole instructions directory (`INDEX_SERVER_DIR`), including `.archive/`. A periodic auto-backup taken by 1.42.4 or earlier copies only the top-level `*.json`, so it does not hold archived entries.
   - **SQLite:** the database file (`INDEX_SERVER_SQLITE_PATH`, default the catalog's own `<STATE_ROOT>/data/catalogs/…/index.db`; `health_check.storage.sqlitePath` names it) and its `-wal` and `-shm` files if they exist.
3. Keep the copy where the server cannot write until you have run the new version long enough to trust it.

## Seeing history in the dashboard

The dashboard's **Revisions** tab lists every instruction with kept history, including archived entries and removed entries whose history is kept, with revision counts, size and the last change. It shows recent captures and lifecycle events across the catalog, the retention policy and counters, and a dry-run preview of what retention would delete. **History** on a row opens the same timeline, diff and restore as the per-entry **🕘 History** button in the Instructions tab. See [the Revisions panel](panels/revisions.md).

## Turning it off and rolling back

### Turning capture off after running with it on

Set `INDEX_SERVER_REVISION_HISTORY_ENABLED=0` and restart. This is the supported way to back out of revision history.

- **Nothing is deleted.** History kept so far stays readable through the read actions, which report `captureEnabled: false`.
- **Retention and purge keep running.** The retention pass still prunes on its schedule, and every purge path still erases, so turning capture off never extends retention or blocks erasure.
- **A capture-off window is recorded** at the next catalog load with mutations on. `revisionStatus` reports it in `captureStateWindows` as `{ from, to: null }` until capture is turned back on, then closes it. A load under `INDEX_SERVER_MUTATION=0` records nothing.
- **Revision numbers still advance while capture is off**, but the versions they number are not stored. When capture is turned back on, the first revision kept for each entry edited in the meantime declares the missing numbers as a gap. `integrity_verify` lists it in `declaredGaps`, not as a finding.
- **To erase the history as well**, purge it for each entry: `index_dispatch pruneRevisions { id, purgeAll: true, confirm: true, dryRun: true }` to preview, then the same call with `dryRun: false`. A purge removes history from the live index only. The [incident runbook](#incident-runbook-a-leaked-secret-or-personal-data) has the full procedure, including backups and copies.

### Downgrading to an older version

**Do not run 1.42.4 or any earlier version against a catalog 1.50.0 or later has opened.** Roll back by restoring the backup you took before the upgrade, as described in [Restoring the pre-upgrade backup](#restoring-the-pre-upgrade-backup). Every edit made since the upgrade is lost.

- **JSON:** this version rewrites every record at its first load with mutations on, with `schemaVersion` 10 and a `contentRevision`. 1.42.4's loader schema does not allow `contentRevision`, so it skips every such record as schema-invalid (`[index:skip] ... must NOT have additional properties`) and serves the catalog without them.
- **SQLite:** an older build opens the catalog and restamps its schema version, and its writes reset `contentRevision` and leave stale full-text postings. When this version next opens the catalog, it detects the restamp and renumbers every entry past its high-water mark, with an ERROR line and a `catalog_downgrade_repair` audit row, so every outstanding `expectedRevision` fails. That repair is a safety net, not a rollback path.
- Turning capture off does not make a downgrade safe: the schema migration happens whatever the capture setting.

#### Restoring the pre-upgrade backup

Stop every server that uses the catalog, and restore the backup **in place of** the catalog, not on top of it. Rolling back does not erase the history this version kept: 1.42.4 and earlier never read, prune or purge it, so any history left on disk stays there, and no server you then run can erase it.

- **JSON:** move the instructions directory aside, then copy the backup into its place. Copying the backup over the existing directory leaves `.revisions/`, and every earlier version in it, where it was.
- **SQLite:** move the database file and its `-wal` and `-shm` files aside, then copy the backup's files into their place.
- Once the older version runs correctly on the restored catalog, delete what you moved aside: it holds every edit and all the history since the upgrade. Make sure your backup copy is not inside it.
- Backups and exports this version made still hold history. Rolling back does not touch them; see steps 4 to 6 of the [incident runbook](#incident-runbook-a-leaked-secret-or-personal-data).

## Capacity guidance

Every figure here was measured with `scripts/diagnostics/measure-revision-storage.mjs` on a 603-entry catalog in daily use (i9-13900K, Windows 11, Node 24.19.0). Rerun that script against your own catalog for your own numbers: `snapshot --from <index.db or instructions dir> --out catalog.json` copies the catalog read-only, then `census`, `editrate` and `project --catalog catalog.json` report sizes, edit rates and a projection (the script header lists every option). The script multiplies by each entry's current snapshot size, so add the `changeLog` term below to what it prints.

**Every revision carries the entry's whole `changeLog`.** Each edit appends one `changeLog` entry, and each snapshot holds all of them, so an entry's revisions get larger as it is edited. With *c* the bytes of one `changeLog` entry, *K* revisions kept out of *L* lifetime edits carry *c* · (*K*·(*L* − *K*) + *K*(*K* + 1)/2) bytes of `changeLog` on top of *K* × the snapshot size. In the measured catalog *c* averages 200 B (an `index_add` auto-bump entry is about 97 B). Nothing in the schema limits a summary's length, so long summaries make *c* larger.

**What decides how much is kept.** A revision is pruned only when it is both older than `INDEX_SERVER_REVISION_RETENTION_DAYS` (365) **and** outside the newest `INDEX_SERVER_REVISION_MAX_PER_ENTRY` (50). So the floor, not the window, sets what a live or archived entry keeps: an entry with 50 or fewer revisions keeps all of them, however old. The window prunes only an entry edited more than 50 times a year. `INDEX_SERVER_REVISION_HARD_CAP_PER_ENTRY` (1,000) bounds the worst single entry, inside the window too.

**Per entry.** One revision is about the size of the entry's snapshot (the entry minus usage telemetry and archive fields). In the measured catalog:

| snapshot size, per entry | p50 | p90 | p99 | max |
|---|---:|---:|---:|---:|
| one revision | 4.0 kB | 12.6 kB | 54.3 kB | 68.3 kB |
| at the floor, 50 revisions, 50 lifetime edits (50 × the size + 255 kB of `changeLog` at *c* = 200 B) | 455 kB | 885 kB | 2.96 MB | 3.66 MB |
| at the hard cap, 1,000 revisions, 1,000 lifetime edits (1,000 × the size + 100.1 MB of `changeLog` at *c* = 200 B) | 104 MB | 113 MB | 154 MB | 168 MB |

Measured directly: one entry with a 50,000-character body, edited through `index_add` with auto-bump summaries, holds **100.1 MB** of history at the cap after 1,000 edits and 101.1 MB after 1,010. Each further edit adds about 98 kB: 197.6 MB after 2,000 edits and 295.6 MB after 3,000. The hard cap bounds how many revisions an entry keeps, not their bytes.

**Whole catalog.** Projected from each entry's own measured edit rate and size, keeping `min(lifetime edits, 1000, max(50, edits in the last 365 days))` revisions per entry, plus the `changeLog` term at *c* = 200 B. The 1.6k and 10k columns scale the measured distribution linearly. Bytes are raw snapshot JSON. Once the floor, the window or the cap fixes the count, the bytes keep growing: each further edit adds *K* · *c*.

| scenario | after | revisions kept (603 entries) | 603 entries | 1.6k entries | 10k entries | revision files at 10k (JSON) |
|---|---|---:|---:|---:|---:|---:|
| measured edit rate | 1 year | 2,534 | 72.1 MB | 191 MB | 1.19 GB | 42,023 |
| measured edit rate | 3 years | 4,981 | 150 MB | 397 MB | 2.48 GB | 82,604 |
| 10 × measured | 1 year | 25,364 | 1.54 GB | 4.09 GB | 25.6 GB | 420,630 |
| 10 × measured | 3 years | 25,677 | 5.15 GB | 13.7 GB | 85.4 GB | 425,821 |
| every entry edited weekly | 1 year | 31,356 | 366 MB | 972 MB | 6.08 GB | 520,000 |
| every entry edited weekly | 3 years | 31,356 | 1.02 GB | 2.70 GB | 16.9 GB | 520,000 |
| every entry edited daily | 1 year | 220,095 | 9.46 GB | 25.1 GB | 157 GB | 3,650,000 |
| every entry edited daily | 3 years | 220,095 | 41.6 GB | 110 GB | 690 GB | 3,650,000 |
| every entry at the hard cap | 1,000 edits each | 603,000 | 64.2 GB | 170 GB | 1.06 TB | 10,000,000 |

- **SQLite** stores history in the catalog database. On disk the revision table and its indexes took **1.21 ×** the raw snapshot bytes (235.3 MB for 194.7 MB at 50 revisions per entry), so multiply the table by 1.21.
- **JSON** stores one file per revision under `.revisions/<id>/`; the last column is the file count to plan for.
- At the measured rate the catalog's history grows from year 1 to year 3 even though nothing is pruned at either point: every entry is still under the floor of 50. At that rate a year of history (72.1 MB) was 19 × the catalog's 3.85 MB of snapshot content.
- An operator with an edit-heavy catalog of 10k or more entries should plan for the "daily" and "hard cap" rows, not the measured ones.

**Watching it.** `index_dispatch revisionStatus {}` reports `totals { ids, revisions, bytes }`, where `bytes` is the raw snapshot bytes kept (on SQLite, about 1.21 × that on disk), and `lastCleanup` for the last retention pass. With an `id` it reports one entry's `count` and `bytes`.

**Bounding it.**

- To bound history **in time** for live entries, lower `INDEX_SERVER_REVISION_MAX_PER_ENTRY`: with the default floor, an entry edited 50 times or fewer keeps its history indefinitely.
- To bound the worst single entry's revision count, lower `INDEX_SERVER_REVISION_HARD_CAP_PER_ENTRY` (it must stay ≥ `MAX_PER_ENTRY`). Its bytes at the cap still grow with every edit, by the cap × *c*.
- Preview either change with the dry-run report in [configuration.md](configuration.md#revision-history) before restarting with it. The first retention pass after the restart prunes to the new values.
- A runaway or malicious edit loop is bounded per entry by the hard cap **in revision count only**. The cap is applied when each edit is captured, so no retention pass is needed. Bytes are not bounded: with max-size bodies, one entry at the cap holds about 100 MB and grows by about 98 kB per further edit, and more with long `changeLog` summaries. Total growth is bounded only by who may write (`INDEX_SERVER_MUTATION`, bootstrap gating); there is no rate limit.

## Incident runbook: a leaked secret or personal data

Use this when a credential, personal data or other sensitive text was written into an instruction and must be erased from the live index. Do the steps in order and skip none.

**Before you start.**

- The purge tools are admin-tier mutations, called through `index_dispatch`. They are refused under `INDEX_SERVER_MUTATION=0` (dry runs included) and are bootstrap-gated like `index_patch`.
- The capture setting does not matter: every purge path erases history with capture on or off.
- Never paste the sensitive text into a `summary`, `reason` or `changeLog` line while you clean up. Those are stored too.

### 1. Rotate any exposed credential first

Purging is hygiene, not remediation. Once a credential has been written to the index, assume it has been read: rotate or revoke it before anything else.

### 2. The entry is still wanted (the most common case)

The secret was committed and has been, or will be, fixed by an edit, and the entry should stay.

1. **Clean the current record, in every field.** A pasted secret is often repeated in the `title`, `rationale`, `semanticSummary` or a `changeLog` summary, and those are content fields too. The purge in the next step erases earlier versions, not the current record, so whatever this edit leaves stays.
   - A body edit with `index_patch` re-derives `semanticSummary` from the new body, and so does `index_add` with `overwrite: true` when you send no `semanticSummary`. Neither touches `title`, `rationale` or `changeLog`.
   - `index_patch` with `op: "metadata"` sets `title` and `semanticSummary`. To rewrite `rationale` or `changeLog`, send the whole cleaned entry with `index_add` and `overwrite: true`. No `version` bump is needed: an edit that leaves the body alone is written with `version` omitted or equal to the stored one, and a `changeLog`-only edit is written and captured like any other content edit. A lower `version` is refused with `version_not_bumped`. Re-sending the stored `changeLog` unchanged, even with extra whitespace or without `changedAt`, is still `skipped: true`, so check `overwritten: true` in the response.
   - Then `get` the entry and read every field.

   With capture on, this edit keeps the dirty version as a revision. The next step erases it.
2. **Preview the erasure:** `index_dispatch pruneRevisions { id, purgeAll: true, confirm: true, dryRun: true }`. It writes nothing and returns `historyWouldErase` (the revision count) and `wouldPrune` (the revision range).
3. **Erase:** the same call with `dryRun: false`. It returns `historyErased` and `verified`.
4. **Check `verified: true`.** It means a re-read through the server found no revision and no event left for the id. Confirm with `index_dispatch revisionStatus { id }` (add `includeArchived: true` for an archived entry): `count` 0 and `events.total` 0. For a removed entry it returns `notFound: true`, because nothing of the entry is left to read. If `verified` is `false`, do not treat the history as erased: check the server log and rerun step 3.

The entry is **not** removed. It keeps its `createdAt`, its usage counters and its `contentRevision`, and later edits continue the numbering. **Every earlier version of the entry is erased**, not only the dirty one, along with its timeline events.

### 3. The entry is removed or archived, or should be

- **Already removed** (with `index_remove` and no `mode`, so its history was kept): run the same `pruneRevisions { id, purgeAll: true, ... }` as in step 2; it works for any id. `index_remove` with `mode: "purge"` does not help here: it reports an id that has no record as `missing` and erases nothing.
- **Archived:** `purgeAll` erases its history and keeps the archived record. To delete the archived record as well, use `index_dispatch purgeArchive { ids, dryRun: true }` and then without `dryRun`. It deletes the record with its history and events, and returns `historyErased` and `verified`. `index_groom` with `mode.purgeArchive` erases and reports the same way, but purges every archived entry unless you pass `ids`.
- **Live, and should go:** `index_remove { ids, mode: "purge" }` (or `purge: true`) deletes the record with its history and events, and returns `historyErased` and `verified`. Its `dryRun` returns `historyWouldErase`. **Pass the mode explicitly:** with no `mode`, `index_remove` keeps the entry's history (and, with capture on, the removed content as one more revision) and returns `historyRetained` instead.

In every case, check `verified: true` as in step 2.4.

### 4. Destroy any copy the purge itself wrote

- **The history backup**, if you passed `backupHistory: true` to `pruneRevisions`: the path is returned as `backup` (a `revision-history-<id>-<time>.json` file in the backups directory, `INDEX_SERVER_BACKUPS_DIR`). It holds every erased version. Delete it once `verified` is true.
- **The pre-mutation zip.** `index_remove` or `purgeArchive` over more than `INDEX_SERVER_MAX_BULK_DELETE` ids (with `force: true`) writes one and returns its path as `backupDir`. `index_groom` with `mode.purgeArchive` writes one on **every** real run, whatever the count, and returns it as `backupZip`. Each is an `instructions-<time>.zip` in the backups directory holding the instructions directory's top-level records as they were before the purge, so it can hold the purged content. (`INDEX_SERVER_BACKUP_BEFORE_BULK_DELETE`, on by default, controls both.)

No purge path writes a copy of history unless `backupHistory: true` is passed.

### 5. Clean up what the storage engine keeps

Purging is logical. The deleted bytes can remain on disk.

- **SQLite:** the server runs the database in WAL mode and does not set `secure_delete`, so deleted rows can remain in the `-wal` file and in unused space inside the database file. The full-text index can also keep the words of text you cleaned out of the current record until its segments are merged. In a maintenance window, with every server using the catalog stopped, open the catalog database (`INDEX_SERVER_SQLITE_PATH`) with a SQLite client and run, in this order:

  ```sql
  PRAGMA wal_checkpoint(TRUNCATE);
  INSERT INTO instructions_fts(instructions_fts) VALUES('rebuild');
  VACUUM;
  PRAGMA wal_checkpoint(TRUNCATE);
  ```

  The second checkpoint matters: in WAL mode `VACUUM` writes through the WAL, so until it is checkpointed the database file still holds the old pages. Afterwards the `-wal` file should be empty. With semantic search on, run the two checkpoints and `VACUUM` on `embeddings.db` too: it can hold vectors computed from the text before you cleaned it.
- **JSON:** deleting or replacing a file does not overwrite its blocks.
- **Both backends:** these steps remove the content from the files the server uses. They do not overwrite disk blocks the file system has already released (for example when `VACUUM` shrinks the database), and on SSDs and copy-on-write or snapshotting file systems no application step can. Where that matters, rely on full-disk encryption and on rotating the secret (step 1).

### 6. Rotate or scrub every backup and copy taken since the content was added

- **SQLite auto-backups** (`auto-backup-*` directories in the backups directory: `VACUUM INTO` copies of the catalog database and, with semantic search on, `embeddings.db`) contain the history **and** the current record as they were at backup time.
- **JSON periodic auto-backups** (zips in the backups directory) contain the history (`.revisions/`), the archived records and the current records as they were at backup time. So do **pre-restore safety zips** (`pre_restore_*.zip`), which a dashboard restore takes of the catalog it replaces.
- **Pre-mutation zips** (written before a purge or a bulk change) contain only the current records, but one taken before step 2.1 holds the dirty current record.
- **A `.revisions-replaced-*` directory** in the instructions directory is history left behind by a restore the server did not finish. Check it and delete it.
- **Exports** (`index_dispatch export`) that left the machine hold the records as they were exported. A history export (`includeHistory: true`) also holds every kept revision and event of its ids, and so does any catalog it was imported into.
- **A synced or version-controlled copy of a JSON instructions directory** holds `.revisions/` (unless it was excluded) and the record files. A version-control system keeps them in its own history: removing them needs that system's procedure for purging sensitive data, not just a new commit.
- **After a JSON ↔ SQLite migration**, both backends hold the history: migration copies revisions and events and deletes none from the source. Purge in both, or delete the old store.

### 7. Finding content for an erasure request

History is deliberately not searchable: `index_search` never finds text that exists only in history. So a request such as "erase everything that mentions this person" cannot be scoped with the server's tools. Scope it outside the server, read-only:

- **SQLite:** open the database read-only (for example `sqlite3 -readonly <path>`) and search the revision snapshots, summaries and actors, and the event details:

  ```sql
  SELECT instruction_id, revision, captured_at FROM instruction_revisions
   WHERE snapshot LIKE '%<text>%' OR summary LIKE '%<text>%' OR actor LIKE '%<text>%';
  SELECT instruction_id, seq, kind FROM instruction_revision_events
   WHERE detail LIKE '%<text>%' OR actor LIKE '%<text>%';
  ```

- **JSON:** search the files under `<INDEX_SERVER_DIR>/.revisions/`, for example `grep -rl -- '<text>' .revisions/`.

Snapshots are stored as JSON, so search for the text as JSON writes it: a quote is `\"`, a backslash `\\` and a newline `\n`. Then purge each id you find, from step 2 or 3.

### 8. What remains after a purge

- **Audit rows** record the id and counts, plus revision numbers and an operation id for `restoreRevision` and `pruneRevisions`, never content. They live in the audit log (`INDEX_SERVER_AUDIT_LOG`).
- **The high-water record** keeps the id and its highest revision number, with no content. It is never pruned or purged, so a re-added id never reuses a revision number.
- **JSON only: quarantined journal intents** in `.revisions/_journal/_quarantine/` name the id, with hashes and no content. `revisionStatus` reports how many there are (`journal.quarantined`).

Do not put personal data in instruction ids. **If an id itself is personal data**, delete its high-water record by hand, with every server using the catalog stopped:

- JSON: delete `<INDEX_SERVER_DIR>/.revisions/_hwm/<id>`.
- JSON: also delete any file in `<INDEX_SERVER_DIR>/.revisions/_journal/_quarantine/` whose `id` is that id.
- SQLite: `DELETE FROM instruction_revision_hwm WHERE instruction_id = '<id>';`

Do it only after the record and its history are purged, and **never re-add that id**: its numbering would restart, and an old `expectedRevision` could then match new content. The audit log still holds the id.

### What a purge does and does not mean

- `verified: true` is a **logical** guarantee: nothing of the id's history is readable through the server. It is not secure deletion, and it is not erasure from disk, backups, exports or copies (steps 4 to 6).
- No retention default or purge makes an operator compliant with GDPR, CCPA, HIPAA or any other regime. The operator is the data controller ([PRIVACY.md](../PRIVACY.md#data-controller)).

## Backups, export, import and migration

### Backups

- **SQLite auto-backups include history**: they are `VACUUM INTO` copies of the whole database.
- **JSON periodic auto-backups include history.** Beside the top-level `*.json`, the zip carries `.revisions/`: kept revisions and `events.jsonl`, the high-water records (`_hwm/`), the journal with its quarantine (`_journal/`) and the capture-state log (`_capture-state.jsonl`). It also carries the archived records (`.archive/`), whose history it is. It never carries `_locks/` or temporary files. A periodic backup runs without the catalog lock and can catch a write in flight; the journal is included so that recovery on the restored catalog finishes or undoes it.
- **Pre-mutation zips do not include history**: the zips written before a purge or a bulk change copy only top-level `*.json`.

**Restoring a JSON backup from the dashboard replaces history; it never merges.**

- The pre-restore safety zip (`pre_restore_<time>.zip` in the backups directory) is taken first, whenever the catalog has records or history, and it includes the existing history. Revisions captured after the backup are in it and nowhere else.
- When the backup carries `.revisions/`, the existing tree (except `_locks/`) is moved aside, the backup's tree is written, and the moved copy is deleted.
- High-water records never go down: each is raised back to its value before the restore, so a later write never reuses a revision number the safety zip still holds.
- If writing the backup's history fails, the existing tree is put back and the records are not restored either. The restore reports failure, and the catalog is as it was.
- Archived records in the backup are written over local ones, as top-level records are.
- A backup taken before this release has no `.revisions/`. Restoring it leaves the existing history in place, so `integrity_verify` can report `current_inconsistent` for an id whose history is newer than the restored record.
- If the server stops during a restore, a `.revisions-replaced-<pid>-<time>` directory can remain in the instructions directory. It holds the history from before the restore, which the safety zip also holds. Check the catalog, then delete it: it holds the same personal data as `.revisions/`.

In SQLite mode, restoring a zip of JSON files re-ingests it through migration (below). The backup's history is copied in. A revision the database already holds with other content is reported as an error and not overwritten, and the extracted JSON files are kept for triage. A zip that carries `index.db` restores as described next.

**Restoring or resetting an SQLite catalog from the dashboard replaces the whole database; it never merges.** This covers `POST /sqlite/restore`, `POST /sqlite/reset`, and the admin panel restoring a backup zip that carries `index.db`. Under SQLite, the admin panel's Create Backup adds consistent snapshots of `index.db`, and of `embeddings.db` when it exists, to the zip. The manifest's `instructionCount` is counted from that snapshot.

- **History included.** The backup's rows, history and usage replace the live ones. Revisions captured after the backup are in the safety copy and nowhere else.
- **Safety copy first.** It is a `VACUUM INTO` snapshot of the live database, `pre-restore-<time>/index.db` (or `pre-reset-<time>/index.db`) in the backups directory. That one file holds every committed row, including rows still in the `-wal`.
- **High-water records never go down.** Before publishing, each id's high-water record is raised to the highest revision it had in the live database: active, archived, high-water or history. Ids the restore removes are included. A later write never reuses a revision number the safety copy holds, and an `expectedRevision` taken before the restore is refused rather than matched against different content. The revisions in between are declared gaps in `integrity_verify`, not findings.
- **A reset keeps the high-water records.** It is a restore from an empty catalog, so a re-added id continues above its old revisions.
- **Every process reloads.** The restored database carries a new `index_version`, and all of it (rows, high-water records and token) is published in one step through SQLite's backup API, under the database lock. Every server with the database open sees the restored rows on its next read. The file is never copied over the live one, and no open handle is closed.
- **An older backup is migrated in a staged copy**, never in the live database. A backup written by a newer schema is refused, and nothing changes.
- **Residual window.** A write that commits between reading the high-water records and the publish is overwritten, and its revision number can be issued again. The window lasts milliseconds, inside an operator action that already discards every write made after the safety copy.
- **A busy database is retried, then refused.** While another writer holds the lock, a restore or reset retries for about 5 seconds, then refuses with `Restore not applied` (or `Reset not applied`), names the safety copy, and changes nothing. The 5 seconds are checked between attempts, so an attempt already under way when they run out finishes first, and the refusal can come up to one attempt later.
- **Node 22.16 or later is required.** On an older Node the restore and the reset refuse with an error and change nothing.
- **Under the JSON backend**, the admin panel refuses a zip that carries `index.db` and names the backend it needs.
- Each operation writes one audit entry: `sqlite/restore` or `sqlite/reset`, or the matching `_failed` entry.

### Putting a file back outside the server

This covers a record that something other than the server puts back at a `contentRevision` its kept history already holds: a `git checkout`, a sync or a copy of an entry's file on JSON, or a direct SQL re-insert or partial table restore on SQLite. The usual case is an entry removed with its history kept whose file is then checked out again.

- **The server's own file, brought back unchanged, just works.** Its content is already in history, byte for byte, so it is not captured again. The next write keeps nothing new and lands at the high-water mark plus one, and the edit after it captures as usual. Until that first write, `integrity_verify` reports `current_inconsistent` for the id; the write clears it.
- **A copy with different content, or one whose revision has been pruned, is refused.** Every edit and every `index_remove` with no `mode` returns `revision_conflict`, naming the id, the copy's revision and the newest kept revision, and writes nothing; `index_add` reports it as `errorCode`. `integrity_verify` reports `current_inconsistent` until it is resolved. There are two ways to resolve it:
  1. **Keep the history:** `index_archive` the entry, then `index_restore` it. The restore renumbers it to the high-water mark plus one, which clears `current_inconsistent`, and the next edit keeps the content that was put back as a revision.
  2. **Erase the history:** `index_dispatch pruneRevisions { id, purgeAll: true, confirm: true, dryRun: true }` to preview, then the same call with `dryRun: false`. The next write then succeeds.
- With capture off, these writes succeed and capture nothing.

### Export

`index_dispatch export` with `includeHistory: true` returns a versioned document, `format: "index-server/revision-export"`, `formatVersion: 1`, for 1 to 50 `ids` per call (otherwise `invalid_params`).

- Each item holds the id's current record (`null` for a removed entry), every kept revision as stored and every event as stored, without the store-assigned `seq`.
- An archived id is exported only with `includeArchived: true`; its item has `archived: true`, and `current` is the archived record.
- Ids with nothing to export, and archived ids without `includeArchived`, are listed in `notFound`. The other items are still returned.
- The document is never cut to fit a response limit. Ask for fewer ids instead.
- If one of the ids has a revision that cannot be read, the export fails. `integrity_verify` names the revision.

Export without `includeHistory` is unchanged and carries no history.

### Import

`index_import` with `history: true` takes that document, passed as the `entries` object, and nothing else; `mode` is ignored. Each item is first checked with the same checks as `integrity_verify`, then applied by these rules:

| Local state of the id | Result |
|---|---|
| No record and no history | Imported as is: revision numbers, operation ids, timestamps, hashes and events are kept (`imported`). |
| History that the imported history extends (the same `snapshotHash` at every shared number), and a current record equal to the imported current or to the imported revision at its own number | The newer revisions and events are appended, and the current record is replaced (`overwritten`). |
| Already holds every imported revision and more, or the same history and current record | Nothing is written (`skipped`). |
| A shared revision number with other content | `history_conflict` |
| A current record edited outside the imported history, for example with capture off | `history_conflict` |
| Any record, under a removed or archived item; or an archived-only record, under any item | `history_conflict` |
| An imported operation id already held by another local revision | `duplicate_op_id` |
| (any) The item fails the integrity checks, or its current record is not above its newest revision | `history_invalid` |

- Refusals are listed in `errors` as `{ id, error }`, the error starting with its code. Nothing is written for a refused item, and the other items still import.
- An archived item imports only into a catalog with no record of that id.
- Import captures nothing. The written current record keeps its source `contentRevision` unless the catalog is already above it.
- Each accepted item writes one audit row (the id and counts, never content).

Import without `history: true` is unchanged: it accepts records only. An import that overwrites an entry keeps the version it replaced as a revision, like any other edit.

**Importing history brings in another operator's content.** That includes earlier versions of an entry, which can hold text the source has since cleaned from its current record. The operator who imports it becomes the controller of that data in this catalog ([PRIVACY.md](../PRIVACY.md#data-controller)). Read the document before importing it. Afterwards, purge what you do not want to keep (incident runbook, step 2 or 3).

### Migration

JSON ↔ SQLite migration copies history. After the records and high-water records, every kept revision and event moves as stored, together with the capture-state log. Migration captures nothing and deletes nothing from the source.

- A rerun after an interruption converges: a revision the target already holds with the same operation id and content is not copied again.
- A target revision with the same number and other content is reported in the migration's `errors` as `history_conflict`, and is never overwritten.
- An operation id the target already holds on another revision is reported as `duplicate_op_id`. Of two ids that share an operation id, the lower id (in byte order) keeps its history.
- In either case that id's history is not copied, while its record is.
- A target that already has its own capture-state log keeps it.

## Integrity

`integrity_verify` returns a `revisions` section beside its record checks: `{ digest, findings, declaredGaps }`. Its `hash`, `issues` and `issueCount` still cover the current records only. History never feeds them, or the governance hash.

There is one finding per kind, id and revision:

| `kind` | Meaning |
|---|---|
| `snapshot_hash_mismatch` | A revision's stored hashes do not match its snapshot. |
| `chain_break` | A revision's `prevHash` is not the stored hash of the kept revision before it, or of the newest prune anchor. |
| `undeclared_gap` | Revision numbers are missing, and no declared capture gap or prune explains them. |
| `invalid_gap` | A revision declares a capture gap that is not exactly the hole it sits on: `from` above `to`, a range over a revision that is still kept, or a range that does not start where the hole does. `{ id, revision, from, to }`. The gap is not listed in `declaredGaps`, and a hole under it is also an `undeclared_gap`. |
| `unreadable_revision` | A revision file or row cannot be parsed. It is reported, never thrown, and the check goes on. |
| `orphan` | History for an id that has no current, archived or high-water record. |
| `high_water_behind` | The id's high-water mark is below its newest kept revision, so re-adding the id would collide with that revision. |
| `duplicate_op_id` | One operation id on more than one revision, within one id or across ids: `{ opId, ids, holders }`. |
| `current_inconsistent` | A kept revision at or above the current record's `contentRevision`. The current record is the active one, or the archived one when there is no active record. |

`declaredGaps` lists the valid revision ranges a capture declared it did not keep: while capture was off, or across an archive and restore. They are information, not findings. A prefix removed by retention is explained by the newest `pruned` event and is neither.

`digest` is a SHA-256 over every id's revisions and events. It leaves out store-assigned fields (event `seq`, `snapshotBytes`) and the high-water records, so the same history has the same digest on either backend. Compare it to confirm that a migrated, imported or restored catalog holds the same history as its source.

**The hash chain detects corruption and naive edits. It is not tamper-proof:** anyone who can write the catalog can rewrite a revision and recompute every hash after it. Protect the catalog with file-system permissions, and keep backups where the server cannot write.

`integrity_verify` only reads, and it runs under `INDEX_SERVER_MUTATION=0`. Its cost grows with the amount of history.

`revisionStatus` (without `id`) reports two related values:

- **`integrity`**: this process's last `integrity_verify` run on this catalog, `{ lastRun, findings }`, where `findings` counts the findings (declared gaps are not counted). It is `{ lastRun: null, findings: null }` before the first run. It is kept in memory only, so a restart resets it.
- **`captureStateWindows`**: the periods when capture was off after it had been on, `[{ from, to }]`, with `to` `null` while capture is still off.
  - A flag change is recorded when the catalog is next loaded, so `from` and `to` are load times, not the moment the setting changed.
  - A catalog that never had capture on records nothing, and a read-only load records nothing.
  - JSON keeps the log in `.revisions/_capture-state.jsonl`, SQLite in its `metadata` table. Backups and migration carry it.
  - Two servers that share a catalog with different capture settings each record their own setting at every load. That is unsupported.

## Metrics

`metrics_snapshot` and the dashboard's `GET /api/metrics` both return a `revisions` object. It holds counts, bytes and durations only. No metric is keyed by an instruction id, an actor or any content, so its size does not grow with the catalog.

| field | what it counts |
|---|---|
| `captured` `{ count, bytes }` | Revisions stored for a displaced earlier version, with their snapshot bytes. Counted when the write commits. |
| `noop` `{ count }` | Writes that asked for a capture, with capture on, where the content did not change. Nothing was stored. |
| `failed` `{ count }` | Captures that did not persist: building or storing the revision threw, or the write rolled back after storing it. The write itself failed too. A `precondition_failed` write never got as far as a capture and is not counted. On JSON a capture past its journal commit point has persisted, so a later failure in the same operation leaves it under `captured`; on SQLite that failure rolls the whole transaction back and the capture counts as `failed`. |
| `pruned` `{ count, bytes }` | Revisions deleted by the retention pass, a real `pruneRevisions` run, or the hard cap at capture time. Against `captured.bytes`, it shows how fast history grows. |
| `purged` `{ count, bytes }` | Revisions erased by a purge: `index_remove` with `mode: "purge"`, `purgeArchive`, or `pruneRevisions` with `purgeAll`. |
| `restored` `{ count, bytes }` | `restoreRevision` calls that wrote, with the bytes of the restored revision. The displaced current version also counts once under `captured`. |
| `journalRecoveries` `{ count, findings }` | JSON only: write-ahead journal intents that recovery rolled forward or back, and the findings recovery reported (a quarantined intent, a pre-image that is not the op's own). |
| `integrity` `{ runs, findings }` | `integrity_verify` runs, and the findings they reported. A finding that persists is counted again on every run. |
| `hardCapped` `{ count }` | Hard-cap notices: one per capped id per pass, and at most one more per id between passes from capture-time pruning. It counts notices, not revisions; the `revisions:hardCap` counter counts the revisions the cap pruned. |
| `cleanup` `{ runs, failed, totalMs, maxMs, lastMs }` | Scheduled retention passes, including failed ones, and their durations in ms. `lastMs` is `null` before the first pass. |

The counts are kept in memory and start from zero when the process starts. Each process that shares a catalog counts only its own work. Counts move whether capture is on or off: with capture off, `captured`, `noop` and `failed` stay still, while pruning, purging, integrity checks and the cleanup pass are still counted.
