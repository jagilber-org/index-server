# index-server 1.50.0 release notes

1.50.0 is the first public release since 1.42.4 (15 September 2026). There were no 1.43 to 1.49 releases, so these notes cover everything between the two. If you are coming from 1.32.0, also read [Coming from 1.32.0](#coming-from-1320).

[CHANGELOG.md](../CHANGELOG.md) has the same changes in short form. [migration.md](migration.md) is the step-by-step upgrade and rollback guide.

## Contents

- [What this release is about](#what-this-release-is-about)
- [Before you upgrade](#before-you-upgrade)
- [Going back to 1.42.4](#going-back-to-1424)
- [Storage: SQLite by default for new installs](#storage-sqlite-by-default-for-new-installs)
- [Revision history](#revision-history)
- [Setting up clients](#setting-up-clients)
- [Tools and agents](#tools-and-agents)
- [Command-line options](#command-line-options)
- [Backups](#backups)
- [Dashboard](#dashboard)
- [Fixes](#fixes)
- [Security](#security)
- [Dependencies and install size](#dependencies-and-install-size)
- [Performance](#performance)
- [Known issues](#known-issues)
- [Coming from 1.32.0](#coming-from-1320)

## What this release is about

- **SQLite is stable, and new installs use it.** An existing JSON catalog stays on JSON until you switch it. JSON remains fully supported.
- **Revision history.** When an instruction is edited or removed, the server keeps the content it replaced. You can list, compare and restore earlier versions, retention is bounded, and history can be erased.
- **Native client setup.** The setup and uninstall wizard writes the configuration for GitHub Copilot (Copilot CLI and Copilot in VS Code), Claude Code, Claude Desktop and OpenAI Codex. It no longer writes the VS Code "Local" harness format, which Microsoft removes in February 2027, and it offers to move an existing Local entry.
- **Several servers sharing one catalog are now safe.** Concurrent edits no longer overwrite each other, usage counts add up, and read-only mode writes nothing.
- **A smaller default tool list:** 6 tools, with `index_dispatch` covering the everyday catalog actions.

## Before you upgrade

### Back up, and stop every process

1. **Stop every index-server process that uses the catalog.** That means one per MCP client, the dashboard, and any process in `leader` or `follower` mode. Every process that shares a catalog or a messaging directory must run 1.50.0 or later. An older process does not take part in the new compare-and-swap check, so it can overwrite newer edits.
2. **Copy the catalog** to a place the server cannot write to:
   - **JSON:** the whole instructions folder (`INDEX_SERVER_DIR`), including `.archive/`, and `data/usage-snapshot.json` if you want usage counts back after a rollback.
   - **SQLite:** the database file and its `-wal` and `-shm` files.
3. **Pin the version** in your client configuration (`@jagilber-org/index-server@1.50.0` instead of `@latest`), so that the next release does not upgrade the catalog before you are ready.

### What the first start does

The first start of 1.50.0 with writes enabled upgrades the catalog in place:

| Backend | What changes |
|---|---|
| JSON | Every record is rewritten with `schemaVersion` 10 and a new `contentRevision` field. |
| SQLite | The database schema moves from 3 to 5. This adds revision tables, a `contentRevision` column, and a full-text index that now covers `semanticSummary`. |
| Both | `metrics/activity.db` is rebuilt. Rows from before 1.50.0 record no catalog, so they no longer appear in the dashboard chart. |

A server started with `INDEX_SERVER_MUTATION=0` upgrades nothing and writes nothing. Turning revision history off does not prevent the upgrade.

**A snapshot comes first.** Before 1.50.0 first changes an older catalog, it copies it to `pre-upgrade-1.50.0-<time>-<id>/` in the backups folder, which by default sits beside the catalog folder. The snapshot holds:

- the records and `.archive/`, as they were, so the folder is itself a catalog that 1.42.4 can read;
- JSON usage counts;
- for an older SQLite database, a consistent copy of `index.db`;
- `RESTORE.txt`, with the steps back to 1.42.4 and this catalog's paths.

The server logs one INFO line with its path. A snapshot is taken whenever an older catalog is about to be upgraded and no snapshot of that exact state exists, so a second upgrade after a rollback to 1.42.4 gets its own, and earlier snapshots are kept. Keep your own backup as well: the snapshot is on the same disk as the catalog. If it cannot be written (a full disk, or a backups folder the server cannot write to), the server does not upgrade the catalog. Every tool that uses the catalog gets a retryable error, and `health_check` reports the same (`catalog.failure.code: "snapshot_unwritable"`), naming the backups folder, the reason and the two ways forward: fix the folder, or set `INDEX_SERVER_UPGRADE_WITHOUT_SNAPSHOT=1` to upgrade without a way back.

**Nothing reads or writes the catalog until it is prepared.** Preparation is the snapshot, the starter entries, and then either the upgrade of older JSON records or the one-time import of a JSON catalog into SQLite.

- **One process at a time.** One process prepares a catalog, under a lock beside the catalog: `.index-server-prepare.lock` in the folder on JSON, or `<database>.prepare.lock` on SQLite. The operating system releases the lock when that process ends, so a crashed process never delays the next start. Other processes wait.
- **Answers while preparing.** Until the catalog is prepared, a tool that uses it waits up to 1.5 s, then answers JSON-RPC error `-32010`, for example: "The catalog is still being prepared (this server is preparing it; snapshot: 1750 of 20000). Nothing was read or written. Retry in about 2 s." The error carries `data.reason: "catalog_preparing"`, `retryable: true` and `retryAfterMs: 2000`, so a client can retry after that time. Over HTTP the same error comes with status 503 and `Retry-After`. Dashboard routes that read or write the catalog also answer 503 with `Retry-After` until the catalog is prepared, so a restore or reset cannot run into an import.
- **What answers at once:** `initialize`, `tools/list` and `health_check`. During preparation, `health_check` reports `status: "degraded"` with `catalog.reason: "catalog_preparing"` and the current step.
- **If preparation fails,** that step is not marked done. The next call, or the next start, runs it again. A preparation that makes no progress for 10 minutes is stopped (`catalog.failure.code: "worker_timeout"`) and retried the same way. While older JSON records are upgraded, the answer counts them ("N of M").
- **How long it takes:** see [Known issues](#known-issues).

### Other things to check

- **Node.js:** the supported range is now `^22.22.2 || ^24.15.0 || >=26` (it was `>=22`). Node 23, Node 25, Node 22 before 22.22.2 and Node 24 before 24.15.0 are no longer supported. On a runtime without `node:sqlite`, the server stops at startup with one line naming the supported range.
- **Revision history is on by default.** See [Revision history](#revision-history). On JSON, exclude the new `.revisions/` folder from any sync or version control before you start 1.50.0.
- **Dashboard HTTP clients:** a non-browser client that sends `POST`, `PUT`, `PATCH` or `DELETE` without an `Origin` header must send `X-Index-Server: 1` or an `Authorization` header, or it gets `403`. If you reach the dashboard by a DNS name, list that name in `INDEX_SERVER_DASHBOARD_ALLOWED_HOSTS`.
- **Read-only mode (`INDEX_SERVER_MUTATION=0`) now writes nothing:**
  - every tool that writes is refused, including `usage_track`, feedback and messaging writes;
  - every non-GET dashboard `/api` route returns `403 mutation_disabled`;
  - searches no longer save usage counts;
  - a SQLite catalog is opened read-only and is not migrated.
- **Logs rotate by size:** 50 MiB, with 5 files kept. Set `INDEX_SERVER_LOG_MAX_BYTES=0` to turn rotation off.
- **Linux x64:** set `ONNXRUNTIME_NODE_INSTALL_CUDA=skip` before `npx` or `npm install -g`. See [Known issues](#known-issues).

## Going back to 1.42.4

1.42.4 cannot read a catalog that 1.50.0 has upgraded:

- **JSON:** 1.42.4 loads none of the rewritten records, because its schema does not allow `contentRevision`.
- **SQLite:** 1.42.4 opens the database, but it re-stamps the schema version and resets `contentRevision` on every row it writes. 1.50.0 detects this when it opens the database again, and logs an ERROR. That repair is a safety net, not a way back.
- Exporting with `--storage-export-json` and loading the export in 1.42.4 does not work either, because the export keeps `contentRevision`.

To go back:

1. Stop every 1.50.0 process.
2. Move the catalog aside: the instructions folder, or the database and its `-wal` and `-shm` files. Do not copy a backup on top of it, because that leaves `.revisions/` behind with every kept version in it.
3. Restore your own pre-upgrade copy, or follow the `RESTORE.txt` in the pre-upgrade snapshot. The release review followed `RESTORE.txt` literally for three catalogs created by 1.42.4: a JSON catalog, a SQLite catalog, and a JSON catalog that 1.50.0 had imported into SQLite. Each time, 1.42.4 served the same entries afterwards. [migration.md](migration.md#2-rolling-back-to-1424) has the steps.
4. Install 1.42.4. Every edit made under 1.50.0 is lost. Once 1.42.4 runs correctly, delete what you moved aside: it holds all the history kept since the upgrade.

## Storage: SQLite by default for new installs

- **SQLite is stable.** The "experimental" notices are gone, and the dashboard badge reads `SQLite`. The sqlite-vec embedding store (`INDEX_SERVER_SQLITE_VEC_*`) is still experimental. It now loads in an npm or `npx` install; before, every such install fell back to JSON vectors.
- **Choosing SQLite in the wizard** no longer selects the `experimental` profile, so it no longer turns on TLS, debug logging, file logging, metrics files or a model download.

### Which backend a catalog uses

The full rules are in [configuration.md](configuration.md#which-backend-a-catalog-uses). In short:

- **An explicit setting wins.** `INDEX_SERVER_STORAGE_BACKEND=json` or `=sqlite` is always used, and is never recorded. An invalid value means `json`, with a WARN. A 1.42 SQLite install, which set `sqlite`, keeps using its shared `data/index.db`.
- **An existing JSON catalog stays on JSON,** whatever any database holds.
- **A new catalog uses SQLite, with a database of its own:** `data/catalogs/default/index.db` under the state root for the default catalog, and `data/catalogs/<id>/index.db` for others, unless `INDEX_SERVER_SQLITE_PATH` is set.
- **Moved folders keep their database.** A `.index-server-catalog` file in the catalog folder names the database, so a moved or renamed folder finds it again. A new catalog gets this file at its first start. A copy of a folder gets a database of its own, also when several copies start at once.
- **One warning names every place with entries that are not shown,** and every place that holds a newer copy of an entry that is shown. It gives where they are, how many there are, a few ids, and the setting that shows them. A start that serves a different place than the last start also names the entries that place lacks. It appears in the startup line and in `health_check.storage.warning` on every start, until you resolve it. When nothing is hidden, there is no warning.
- **The decision is recorded.** With the variable unset, the server records its decision at the first start, under `<state root>/data/storage-backend/`, so later starts agree.
- **A database that cannot be used** (locked, busy, corrupt, or written by a newer version) is never replaced by another one. If it is the catalog's own and the JSON folder holds entries, the catalog is served read-only from the folder: every read answer (`index_search`, `index_dispatch` list, get, search and the rest) carries `catalogWarning` with `resultsMayBeIncomplete: true`, writes are refused, and `health_check` reports `degraded` with `catalog.reason: "read_only_fallback"` and what to do. If the folder holds no entries, the catalog is unavailable (`catalog.failure.code: "catalog_db_unusable"`) until you repair or restore the database.
- **A catalog folder synced between machines** should stay on JSON. A SQLite catalog keeps its entries in a database on each machine, not in the folder. Exclude the server's own files in a catalog folder from git and sync tools: `.revisions/`, `.index-server-*` and `.index-version`. [configuration.md](configuration.md#revision-history) lists them.
- **Where to see the decision:** the startup log has one `[storage] backend=… db=… catalog=…` line that says which backend was chosen and why. `health_check` reports the same under `storage`, and the dashboard header shows it.

### Where a new install keeps its data

- With `INDEX_SERVER_DIR` unset, a new install keeps its catalog under the state root (`<state root>/instructions`), not in the folder the MCP client starts the server in. An existing `instructions/` folder that holds your own entries is still used.
- `embeddings.db` defaults to `<state root>/data/embeddings.db`.
- A leading `~` in a path setting means your home folder. MCP clients pass values without a shell, so before, `~/x` became `<working folder>/~/x`.
- **Docker:** the compose file no longer forces JSON, and the image and compose set `INDEX_SERVER_STATE_ROOT=/app`. A volume that already holds JSON entries stays on JSON.

### Switching between backends

- **JSON to SQLite:** back up, then start with `INDEX_SERVER_STORAGE_BACKEND=sqlite`. The first start against an empty database imports the JSON folder once, including archived entries, revision history and usage counts. After that, the database is the only source of truth. Later changes to the JSON files are reported in a WARN but not imported; use `index_import` to bring files in on purpose.
- **SQLite to JSON:** run `index-server --storage-export-json <dir>`. It writes active and archived entries, revision history and usage counts to `<dir>`, and prints the two settings to switch. It reads a copy of the database and never changes the source, and it refuses a catalog whose one-time import has not finished. It refuses a folder that holds ids the export does not contain. The dashboard route `POST /api/sqlite/export` does the same.

## Revision history

Revision history is **on by default**.

- **What is kept:** every write that changes content keeps the content it replaced. A write that changes nothing keeps nothing.
- **Removing entries:** `index_remove` with no `mode` keeps the removed content, returns `historyRetained`, and reports `mode: "delete"`. Pass `mode: "purge"` to remove an entry together with its history. Deleting from the dashboard keeps history the same way.
- **History is not back-filled.** The first revision kept for an entry edited before the upgrade records the missing numbers as a declared gap.
- **Reading and restoring:** the `index_dispatch` actions are `listRevisions`, `getRevision`, `diffRevisions` and `revisionStatus` (reads), `restoreRevision` (creates a new version from a kept one), and `pruneRevisions` (preview or apply retention, or erase one entry's history with `purgeAll`). The admin-tier tools `index_restoreRevision` and `index_pruneRevisions` do the same.
- **Retention:**
  - by default, the newest 50 revisions of each entry are kept indefinitely, and older ones are pruned once they are more than 365 days old;
  - no entry keeps more than 1,000;
  - a cleanup pass runs shortly after start and then daily;
  - the settings are `INDEX_SERVER_REVISION_MAX_PER_ENTRY`, `_RETENTION_DAYS`, `_HARD_CAP_PER_ENTRY` and `_CLEANUP_INTERVAL_MS`;
  - an invalid value stops startup.
- **Everywhere else history goes:** `integrity_verify` checks it, backups include it, export (`includeHistory: true`) and import (`history: true`) carry it, and JSON ↔ SQLite migration copies it. `metrics_snapshot` reports revision counters.
- **Opting out:** set `INDEX_SERVER_REVISION_HISTORY_ENABLED=0` before the first start. Turning it off later deletes nothing.
- **Privacy:** earlier content stays readable by any client that can call the server. A purge removes history from the live catalog only, not from backups or exports. If the content was a credential, rotate it. [revision_history.md](revision_history.md) has the incident runbook.
- **Storage:** at the edit rate measured on a 603-entry catalog, history takes about 72 MB after one year (about 1.2 times that on SQLite). Use SQLite for a catalog whose entries are edited hundreds of times.

## Setting up clients

The setup wizard (`npx -y @jagilber-org/index-server@latest --setup`) and the uninstall wizard (`--uninstall`) were rewritten.

- **Targets:**

  | Target | User scope | Workspace scope |
  |---|---|---|
  | `copilot` (default) | `$COPILOT_HOME/mcp-config.json` (`~/.copilot/mcp-config.json`) | `<workspace>/.mcp.json` |
  | `claude-code` | `~/.claude.json` | `<workspace>/.mcp.json` |
  | `claude-desktop` | `claude_desktop_config.json` | — |
  | `codex` | `~/.codex/config.toml` | `<workspace>/.codex/config.toml` |

  One Copilot entry serves both Copilot CLI and the Copilot harness in VS Code.
- **The VS Code Local harness is no longer written.** Microsoft deprecated it and removes it in February 2027. `--target vscode` exits 2 and writes nothing. `--migrate-legacy` moves an existing `index-server` entry from `.vscode/mcp.json` to `.mcp.json`, and from the VS Code profile `mcp.json` to the Copilot user file. Fields that cannot be carried over stop the move and are listed. The old entry is removed only with `--remove-legacy`. The interactive wizard offers the move first.
- **Plan, then apply.** Without `--write` (or `--apply`), the wizard prints every file and every key it would add, change or remove, and writes nothing. The interactive wizard shows the plan, then offers Plan only (the default), Apply (with a confirmation), Back or Cancel. Before it writes, it checks that each edited file still parses, that only the `index-server` entry differs, and that the file did not change in the meantime. Other servers and comments are kept, and each file is backed up first.
- **Running it again keeps what you set:** disabled flags, tool allow lists, and custom env values such as an admin key. It never moves an existing install to another catalog or database. A run that would hide entries a client shows today needs `--replace` or a confirmation.
- **Setup does not write a secret into a project's `.mcp.json`.** `.mcp.json`, `.github/mcp.json` and `.codex/config.toml` live in the project folder and are often committed. When index-server's entry for one of them would hold a literal secret, `--setup`, `--setup --migrate-legacy` and `--mcp-upsert` name the key, never its value, and write nothing unless you add `--allow-workspace-secrets` (the interactive wizard asks, default No). A secret here is an env or header value whose name looks like a key, token, secret, password or credential, such as `INDEX_SERVER_ADMIN_API_KEY`. Use the user scope instead, or write the value as `${NAME}` and set `NAME` in your environment; a migrated `${env:NAME}` becomes `${NAME}`. Backups of these project files are kept in index-server's state folder (`backups/mcp-config`), not beside the file, so no copy lands in your checkout, and `--mcp-restore` still finds older backups. If an earlier version left `.mcp.json.backup.*` files or a `.mcp-backups` folder in a project, delete them or add them to `.gitignore`.
- **Storage:** a new install gets SQLite, an existing install keeps its backend, and `--storage` wins. For a new install, the database follows `--root`.
- **Safer data folders:** setup refuses the home folder, a drive root, a repository, a system folder, or a folder that holds other files. A global npm install no longer keeps the catalog inside `node_modules`.
- **Uninstall** removes the `index-server` entry from every client file, including the legacy VS Code files, and keeps everything else. It deletes the catalog, history and backups only after a separate confirmation or `--delete-data`, and only from a folder it can prove is index-server's. It never deletes outside that folder.
- The wizard's runtime deploy skips the Linux CUDA download unless you chose the `cuda` device.
- **Copilot CLI files:** `--mcp-precedence` reports every Copilot CLI file that defines each server, and which one wins. `.github/copilot/settings.local.json` counts for `disabledMcpServers`, and `.github/copilot/settings.json` is read as strict JSON, as the CLI reads it. Bare-format `.mcp.json` files are edited in their own format.

See [interactive_setup_walkthrough.md](interactive_setup_walkthrough.md) and [mcp_configuration.md](mcp_configuration.md).

## Tools and agents

- **6 default tools:** `index_search`, `index_dispatch`, `health_check`, `help_overview`, `usage_track` and `feedback_submit`.
  - `bootstrap` and `prompt_review` moved to the extended tier.
  - Set `INDEX_SERVER_FLAG_TOOLS_EXTENDED=1` to list dedicated tools such as `index_add`, or `INDEX_SERVER_FLAG_TOOLS_ADMIN=1` for maintenance tools as well. Every tool can still be called by name.
  - The default `tools/list` payload is about 11,700 characters, down from 52,763 in 1.42.4. `index_dispatch {"action":"capabilities"}` returns the full search `fields` schema and parameter descriptions.
- **First-write approval applies to every tool that changes the catalog,** on every route: stdio, HTTP, the dashboard tool bridge and `index_dispatch`.
  - On a catalog that holds only its starter entries, the first write is refused, and nothing is written, until a person approves it.
  - From a default install, call `index_dispatch {"action":"bootstrapRequest"}`, ask the user, then call `index_dispatch {"action":"bootstrapConfirm","token":"…"}`. This happens once per catalog.
  - With `INDEX_SERVER_REFERENCE_MODE=1`, every catalog write is refused, including the dashboard's edit routes (`403 reference_mode_read_only`).
- **Behaviour changes:**
  - **Keyword search** ranks entries that match any query word (BM25), at the start of a word, and ignores English stopwords. Expect more results, in a different order.
  - **`index_dispatch` search** no longer searches categories by default, the same as `index_search`.
  - **`index_patch`** bumps the patch version and adds a `changeLog` line on a body change, unless you pass `bump: "none"`.
  - **A body edit re-derives `semanticSummary`** unless the call sends one. This also replaces a hand-written summary.
  - **`index_add` with `overwrite`** no longer needs a higher `version` when the body is unchanged.
  - **Concurrent edits:** `index_patch`, `index_governanceUpdate` and `index_add` with `overwrite` accept `expectedRevision`. A write based on stale content returns `precondition_failed` and writes nothing.
  - **`index_groom`** no longer changes `priority` or `requirement` from usage signals. It lists entries with `outdated` signals under `recommendations` instead.
  - **`promote_from_repo`** run on an id that already exists merges onto the existing entry. It no longer adds the repository id as a category.
  - **Usage:** search results count `impressionCount`. Only an explicit retrieval counts `retrievedCount`.
  - **`index_add`** accepts an entry that links to a missing id, and reports `linkWarnings`.
  - **Errors:** a `tools/call` that fails carries `isError: true`, and client mistakes are logged at INFO with their real message.
  - **Protocol versions:** the server answers each MCP protocol version its SDK supports, including `2025-03-26` and `2025-11-25`.
  - **`prompt_review`** with no review criteria reports `reviewed: false` and `error: "no_review_criteria"`. Before, it answered "no issues".
- **Agent learning loop example:** [examples/agent_learning_loop](examples/agent_learning_loop/README.md) is a ready-to-use agent configuration for Copilot, Claude Code and Codex. The agent searches the catalog before it works, applies what it finds, records what helped, and proposes new entries.

## Command-line options

- `--storage-export-json <dir>`: export a SQLite catalog to JSON files. See [Switching between backends](#switching-between-backends).
- `--version` prints the version and exits. It used to start the server.
- `--help`, `--version`, `--setup` and `--uninstall` write nothing before they run. Before, `--help` created a catalog folder and a log file.
- `--storage sqlite|json` on the `--mcp-*` commands.
- `--mcp-precedence [--cwd DIR] [--json]`: see [Setting up clients](#setting-up-clients).
- `--help` now says the dashboard is on by default (on `127.0.0.1`), and names `--no-dashboard`.

## Backups

- **The backup taken before a bulk remove, an archive purge or a groom purge** now holds the entries about to be deleted, on both backends. A backup interrupted mid-copy no longer leaves a folder that looks complete. On SQLite it is a consistent database snapshot, and on JSON it includes `.archive/`. Each id is checked in the written backup, and the operation stops and deletes nothing if any is missing.
- **SQLite auto-backups** are consistent snapshots (`VACUUM INTO`), not raw copies of a live database.
  - Only one process takes the backup for each interval, and none is taken under `INDEX_SERVER_MUTATION=0`.
  - They include `embeddings.db`, which only the newest 2 backups keep (`INDEX_SERVER_AUTO_BACKUP_EMBEDDINGS_MAX_COUNT`).
- **JSON auto-backups** include `.revisions/` and `.archive/`.
- **Backup names** include seconds and milliseconds, so prune no longer removes the newest backups first, and a second restore within a minute no longer overwrites the first safety copy.
- **Restores:**
  - Restoring or resetting a SQLite catalog is atomic. It keeps revision numbers moving forward, refuses a backup from a newer version, and answers `catalog_busy` instead of half-applying.
  - A backup zip's contents are size-checked before they are expanded.
  - The dashboard lists SQLite backups with their entry count and schema.

## Dashboard

- **New:** a Revisions tab, a history view with diff and restore on each entry, and an optional "What changed?" field in the editor. An edit in the dashboard bumps the version.
- **Storage:** one storage badge (SQLite or JSON), with a readable warning banner when the server reports a storage problem.
- **Fixed controls:**
  - the editor can save an existing entry on SQLite;
  - Run Groom, Start Tail and session paging work;
  - every SQLite tab button reports what it did, and Reset requires typing `RESET` and names the backup that undoes it;
  - the SQL console cannot write;
  - the Configuration tab's refresh no longer discards what you are typing.
- **Sign-in and feedback:** a wrong admin key is no longer shown as authenticated, and the Feedback tab works with an admin key. The Feedback tab also gains select-all, sort and capped bulk delete.
- **Accessibility:** no content-security-policy errors in the browser console. Every panel meets WCAG AA contrast, form controls have accessible names, and Configuration sections work from the keyboard.
- **Charts and numbers:**
  - charts cover the time window you pick, mark gaps in sampling, and keep history per catalog;
  - the Overview counts only real skipped files;
  - the header shows the server's version, not the client's.
- **Help in npm installs:** panel help ("?") works, because the package now ships `docs/panels/`.

## Fixes

- **Several servers on one catalog:** concurrent edits no longer overwrite each other, and usage counts are added, not overwritten. Messaging edits and deletes reach every process, and a crashed lock holder no longer blocks writers. A second process no longer serves an empty catalog while the first one imports.
- **SQLite:**
  - An unopenable database refuses writes instead of writing to JSON files nobody reads.
  - Entries read from SQLite no longer carry `null` for unset fields, so an entry you read can be sent back to `index_add` or `index_import`.
  - A database written by a newer version is refused and left unchanged.
  - `index_repair` and `index_normalize` no longer write the JSON folder over the database.
  - `POST /api/sqlite/migrate` no longer overwrites a catalog that holds data.
  - Groom keeps the usage counts of archived entries.
  - Two processes opening a new database no longer fail with "database is locked".
- **One-time import:** entries that failed to import are retried without bringing back deleted ones, usage counts are found beside the catalog, and later JSON changes are reported.
- **Data integrity:**
  - `index_repair` no longer corrupts `sourceHash` values, and it honours `dryRun`.
  - `sourceHash` is recomputed on every write.
  - Several tools now return responses that match their published output schemas.
  - Direct `index_remove` and `index_groom` calls accept the parameters `tools/list` advertises.
- **Starter entries:** an edited starter entry is no longer overwritten on restart. The `000-bootstrapper` quick start describes the native Copilot setup and the first-write approval.
- **Embeddings:**
  - Changing a title or summary updates its embedding.
  - SQLite no longer re-embeds the whole catalog on every search.
  - A locked `embeddings.db` is not treated as corrupt, and a corrupt one is copied aside, never deleted.
  - `INDEX_SERVER_SEMANTIC_DEVICE=cuda` falls back to CPU when CUDA is not installed.
  - A downloaded model is recognised as cached.
- **Logging:** `INDEX_SERVER_LOG_FILE=0` turns file logging off, and a log path that cannot be created is reported once, with its stack.
- **Guidance:** the built-in setup prompts and guides recommend the native Copilot configuration, not the VS Code Local harness. `meta_activation_guide` no longer points at documents that do not exist.

## Security

These fixes affect 1.42.4 and earlier. Upgrade to 1.50.0.

| Issue | Who is affected | Fix |
|---|---|---|
| Instruction ids could reach outside the catalog folder. Several tools that act on an existing entry did not validate its id, so a crafted id could delete, move or read `.json` files outside the instructions folder. | Any client that can call the tools, with writes enabled for delete and move | Ids are validated before any file path is built. |
| The dashboard accepted requests from other websites (cross-site requests and DNS rebinding). A web page open in the same browser could change the catalog or the server configuration. | Dashboard on (the default) with no admin key set (the default) | The `Host` and `Origin` of every request are checked. Non-browser clients send `X-Index-Server: 1`. |
| The leader-mode MCP endpoint lacked the same checks. | `INDEX_SERVER_MODE=leader` or `auto` only (experimental, off by default) | Same checks as the dashboard. |
| Read-only mode did not prevent writes. Several tools and dashboard routes still changed data, and a SQLite catalog was migrated when it was opened. | `INDEX_SERVER_MUTATION=0` users | Every write path is refused. |
| `index_import` followed links that pointed outside the allowed folders. | Writes enabled, and a link already placed under an allowed folder | The real path is checked. |
| A crafted backup zip could exhaust memory on restore. | Dashboard admin access | Zip contents are size-checked before they are expanded. |
| Dashboard help and screenshot routes followed links out of their folders. | A link placed inside the install folder | Real paths are checked. |

See also [Dependencies and install size](#dependencies-and-install-size).

## Dependencies and install size

- Updated: `@modelcontextprotocol/sdk` 1.30.0 → 1.32.2, `zod` 3 → 4.6.7, `express` 5.2.1 → 5.3.0, `ws` 8.21.3 → 8.23.0, `sharp` 0.35.5 and `body-parser` 2.4.0. Transitive updates for `cross-spawn`, `hono`, `fast-uri`, `ip-address`, `protobufjs` and `semver` are also included. For an install from this repository, `npm audit --omit=dev` reports no vulnerabilities.
- `@mermaid-js/layout-elk`, with mermaid and its dependencies, is needed only to build the dashboard, so it is no longer installed with the package. The production dependency tree drops from 323 to 201 packages, counted from `package-lock.json`.
- The npm package includes `THIRD-PARTY-LICENSES.md`. The container image no longer includes native binaries for other operating systems, and it ships its license notices.
- **Installs of the published package** do not get this repository's `overrides`, so `tar` (through `onnxruntime-node`) and `sharp` (through `@huggingface/transformers` 3.8.1) still carry published advisories there:
  - index-server never calls `tar`. `onnxruntime-node` uses it only during install, to unpack the Linux CUDA download, which the documented install skips.
  - The `sharp` advisories are in image decoding, and index-server never passes images to it.
  - Both go away with the move to `@huggingface/transformers` 4.

## Performance

These figures come from measurements recorded in the repository.

- **`tools/list`:** the default payload is about 11,700 characters, down from 52,763 in 1.42.4. Measured over stdio with `scripts/diagnostics/measure-tools-list.mjs`.
- **Keyword search:** on the repository's search evaluation (`npm run eval:search`: 43 known-answer queries against a 358-entry fixture), keyword hit@1 rose from 23 to 38 of 43, and zero-result queries fell from 20 to 0.
- **Semantic search under `INDEX_SERVER_MUTATION=0`:** embeddings are cached in memory. On the same evaluation, the median query time fell from 1,805 ms to 9.8 ms.

## Known issues

- **Linux x64 installs:** set `ONNXRUNTIME_NODE_INSTALL_CUDA=skip` before `npx` or `npm install -g`. For example: `ONNXRUNTIME_NODE_INSTALL_CUDA=skip npx -y @jagilber-org/index-server@latest --setup`. Without it, the install of `onnxruntime-node` 1.21.0 tries to download a CUDA package that returns 404, and `npx` exits 1 with no message. This also affects 1.42.4. Windows and macOS are not affected.
- **Large JSON catalogs start slowly.** On a JSON catalog of 20,000 entries, the first tool call after a start takes about 11 seconds. On the first start after the upgrade, it takes about 84 seconds, while the snapshot and the record upgrade run. `initialize`, `tools/list` and `health_check` answer at once during that time, and other tools answer "still being prepared" with a retry time. Smaller catalogs are quick: about 4 seconds on the first start for 650 entries.
- **Node 22** prints `ExperimentalWarning: SQLite is an experimental feature` the first time `node:sqlite` loads. That is Node's label for its own module. Node 24 does not print it.
- **Body-chunk embedding settings** (`INDEX_SERVER_SEMANTIC_BODY_CHUNKS` and related) exist, but have no effect yet.
- **Under `INDEX_SERVER_MUTATION=0`, a refused write** still returns JSON-RPC code `-32601`, as documented.

## Coming from 1.32.0

The 1.40.0 to 1.42.4 releases also changed upgrade-relevant behaviour. The details are in [CHANGELOG.md](../CHANGELOG.md):

- **1.42.0:** the activity database, logs, metrics and backups moved from the client's working folder to the per-user state folder. To keep the old activity history, run `node scripts/deploy/merge-activity-dbs.mjs` from a clone of the repository before the first start. The script is not in the npm package.
- **1.42.0:** `index_dispatch` refuses write actions under `INDEX_SERVER_MUTATION=0`, and tools that are not declared in the tool registry can no longer be called.
- **1.41.0:** usage tracking is on by default in every profile.
- **1.40.0:** `index_dispatch list` returns at most 50 entries by default; pass `limit: 0` for all. The dashboard WebSocket no longer accepts the admin key as a URL query parameter.
