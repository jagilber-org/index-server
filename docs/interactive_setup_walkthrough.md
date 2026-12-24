# Index Server — Interactive Setup Walkthrough

A walkthrough of the bundled setup wizard, from launch to a working MCP client. The prompts are reproduced as text so they stay in step with `scripts/build/setup-wizard.mjs` and `src/services/mcpConfig/setupInteractive.ts`.

```powershell
npx -y @jagilber-org/index-server@latest --setup
```

`--configure` is an alias for `--setup`. The wizard can be re-run at any time to change settings or rewrite client files. To remove an install, see the [`--uninstall` wizard](quickstart.md#wizard-driven-uninstall-recommended).

**Nothing is written until you choose Apply and confirm.** The wizard asks its questions, shows every file it would change, and then offers *Plan only* (the default), *Apply*, *Back* or *Cancel*. Ctrl+C or closing the input at any prompt ends the run with `Cancelled. Nothing was written.`

The wizard needs a terminal. Without one (a pipe, CI) it writes nothing and exits with code 2; use the [non-interactive mode](#non-interactive-mode) there.

---

## 0. Existing VS Code Local entry (only if one is found)

VS Code removes its **Local harness** in **February 2027** ([Move from Local to Copilot](https://code.visualstudio.com/docs/agents/run/move-to-copilot)). Its files, `.vscode/mcp.json` and the VS Code profile `mcp.json`, are no longer written by index-server. If the wizard finds an `index-server` entry in either, it asks first:

```
Found index-server in the VS Code Local harness, which VS Code removes in February 2027:
  C:\work\project\.vscode\mcp.json
? What should happen to it?
❯ Move it to GitHub Copilot, keeping its settings (recommended)
  Set up index-server with new settings instead
  Cancel
```

*Move it* converts that entry to the native GitHub Copilot format (see [Moving from the VS Code Local harness](#moving-from-the-vs-code-local-harness)), shows the result with secret values hidden, and asks Plan only / Apply / Cancel. After writing, it asks separately whether to remove the old entry; the default is to keep it.

---

## 1. Storage backend

```
? Storage backend (Use arrow keys)
❯ sqlite — one database file with revision history (default for new installs)
  json — one file per instruction
```

- **sqlite** — one database at `<base>/data/index.db`. The default for a new install.
- **json** — one file per instruction under `<base>/instructions/`.

An existing install keeps its backend: when the wizard finds an `index-server` entry in a client file, or an existing catalog in the base directory, that backend is preselected and marked *(your current backend)*. The wizard asks the server's own decision code which backend and database the entry uses today, so an entry without `INDEX_SERVER_STORAGE_BACKEND` whose entries are in a SQLite database is recognised as SQLite. Switching an existing JSON catalog to SQLite is a migration you choose; re-running setup never does it on its own.

Choosing a backend sets only the backend. It does not change TLS, logging, or semantic search.

---

## 2. Dashboard transport

```
? Dashboard transport (Use arrow keys)
❯ http — plain HTTP (localhost only)
  https — TLS with self-signed certs (auto-generated)
```

With **https**, the wizard generates a self-signed certificate chain with OpenSSL under `<base>/certs` when you apply. If OpenSSL is missing, it stops before writing any client file.

---

## 3. Semantic search

```
? Enable semantic search? It downloads the MiniLM model (~90 MB) from Hugging Face on first use (Y/n)
```

*Yes* writes `INDEX_SERVER_SEMANTIC_ENABLED=1` and `INDEX_SERVER_SEMANTIC_LOCAL_ONLY=0`, so the model can be downloaded on first use into `<base>/data/models`. *No* writes `INDEX_SERVER_SEMANTIC_ENABLED=0`; search is keyword-only.

---

## 4. Base directory

Every data path (instructions, SQLite database, embeddings, certificates) resolves under this folder. The default is `%LOCALAPPDATA%\index-server` on Windows, `~/Library/Application Support/index-server` on macOS and `~/.local/share/index-server` on Linux.

```
? Base directory (all data paths resolve under this root) (C:\Users\<you>\AppData\Local\index-server)
```

---

## 5. Backup directory

```
  ⚠️  Strongly recommended: place backups on a DIFFERENT drive or path than the base directory.
     Same-disk backups will not protect against drive failure, encryption, or volume loss.

? Backup directory (defaults to <base>/backups; enter a path to override)
```

`INDEX_SERVER_BACKUPS_DIR` is written only when you choose a folder other than `<base>/backups`.

---

## 6. Dashboard port and host

```
? Dashboard port (8787)
? Dashboard host (Use arrow keys)
❯ 127.0.0.1 — localhost only (recommended)
  0.0.0.0 — all network interfaces
```

---

## 7. MCP clients

```
? Which MCP clients should use index-server?
❯◉ GitHub Copilot (Copilot CLI and VS Code) — recommended
 ◯ Claude Code
 ◯ Claude Desktop
 ◯ OpenAI Codex
```

| Client | User scope | Workspace scope |
|---|---|---|
| GitHub Copilot: Copilot CLI and Copilot in VS Code read the same files | `$COPILOT_HOME/mcp-config.json` (default `~/.copilot/mcp-config.json`) | `<workspace>/.mcp.json` |
| Claude Code | `$CLAUDE_CONFIG_DIR/.claude.json` (default `~/.claude.json`) | `<workspace>/.mcp.json` (shared with Copilot) |
| Claude Desktop | `claude_desktop_config.json` in `%APPDATA%\Claude` (Windows), `~/Library/Application Support/Claude` (macOS), `~/.config/Claude` (Linux) | user only |
| OpenAI Codex | `$CODEX_HOME/config.toml` (default `~/.codex/config.toml`) | `<workspace>/.codex/config.toml` |

All JSON files use a top-level `mcpServers` object; Codex uses a `[mcp_servers.index-server]` table. Every other server and setting in these files is left as it is, and each existing file is backed up before it is changed.

---

## 8. Scope

Asked unless Claude Desktop is the only client.

```
? Configuration scope (Use arrow keys)
❯ User — your account, every folder (recommended)
  Workspace — one project folder (.mcp.json, .codex/config.toml)
? Workspace folder (C:\work\project)
```

A workspace file is loaded only in a folder the client trusts: Copilot asks you to trust the folder, Codex loads `.codex/config.toml` only for a trusted project, and Claude Code asks you to approve a project server once.

---

## 9. Review, then Plan, Apply, Back or Cancel

The wizard prints each file and what would change in it:

```
GitHub Copilot (Copilot CLI and VS Code)
  file:   C:\Users\<you>\.copilot\mcp-config.json
  change: add "index-server"; other entries stay
  launch: C:/Program Files/nodejs/node.exe C:/Users/<you>/AppData/Local/index-server/dist/server/index-server.js

? Review the changes above. What next? (Use arrow keys)
❯ Plan only — show the changes and write nothing
  Apply — write the changes (backups are made first)
  Back — change the answers
  Cancel
```

- **Plan only** ends the run. Nothing is written.
- **Apply** asks once more, `Write 1 file(s)?`. When an existing `index-server` entry would be replaced, the question says so and its default is *No*.

**Running setup again keeps what you set.** When a client file already has an `index-server` entry, the wizard updates it instead of overwriting it: the launch command takes the new value, and every setting you changed takes your answer, but the entry's tool list, its enabled state, timeouts, and every other environment value (an admin key, a log level you set by hand) stay as they are. The questions start from the existing install's answers; pressing Enter on an offered answer changes nothing that the entry already sets.

**Running setup again keeps your catalog.** A re-run never changes which catalog folder or database an existing install uses unless you choose a different base directory or backend in that run. This covers a 1.42 SQLite install made with `--root`, whose entries are in the shared database under the state folder and whose entry has no `INDEX_SERVER_SQLITE_PATH`: the re-run does not add that variable. The plan shows the catalog the server will use and how many entries it holds:

```
  catalog: C:\index-data\instructions (sqlite, database C:\Users\<you>\AppData\Local\index-server\data\index.db; 12 entries), unchanged
```

**A run that would hide entries asks first.** When a run does change a client's catalog (you typed a different base directory, for example after moving your data folder, or `--root A` while a second client uses catalog B), and that client would then no longer show entries it shows today, the plan says so, names both folders, both entry counts and the missing entries, and the change is not applied without `--replace`. The interactive wizard asks a separate question for each such client, naming both folders and counts, with *No* as the default. A count that cannot be read (a locked, damaged or newer-schema database) counts as entries lost. A data folder you moved together with its `instructions/.index-server-catalog` file finds its database again: the wizard then leaves `INDEX_SERVER_SQLITE_PATH` unset so the server uses that database, and nothing is hidden or asked. When the old catalog was on SQLite, the plan names the database that still holds the entries and how to keep using it: set `INDEX_SERVER_SQLITE_PATH` to it in that client's entry, or copy it (with its `-wal` and `-shm` files) to the new database path before running setup again. Nothing is deleted either way.

The plan lists every key the write adds, changes or removes (`adds env.X: …`, `changes …: old -> new`, `removes …`), for every client file, with secrets shown as `<set>`. It is computed from the entry that Apply writes, so the two cannot differ. If a client file changes between the plan and the write, the wizard stops before writing any client file and asks you to run it again.

A client file that cannot be parsed is reported in the plan with its line and column only (never its content), the run exits 1, and nothing is written until the file is fixed.

**A secret is not written into a workspace file by default.** `.mcp.json` and `.codex/config.toml` are commonly committed. When the entry for one of them would hold a literal secret (an env or header value named like a key, token, secret or password, for example an admin key kept from an existing entry), the plan names the key, never the value, and says so. Apply then asks a separate question, default *No*; non-interactive apply exits 1 before writing anything unless you add `--allow-workspace-secrets`. The alternatives are the user scope, or `${NAME}` in place of the value. See [Secrets and workspace files](mcp_configuration.md#secrets-and-workspace-files).

**Registered in the other scope too.** When the same client already has `index-server` in the other scope, the plan adds one line naming that file and the entry the client will use, for example: `note: "index-server" is also registered for GitHub Copilot (Copilot CLI and VS Code) in user scope (…mcp-config.json). Copilot uses the workspace entry (…\.mcp.json) when it starts in that folder, …`.

Every write is checked before it happens: the new file must parse, nothing but the `index-server` entry may differ, and the file must not have changed since the wizard read it. Otherwise nothing is written and the wizard says why. Other servers in the file are never judged or changed, even ones index-server would consider invalid.
- **Back** asks every question again, with your previous answers as defaults.
- **Cancel** ends the run. Nothing is written.

On Apply the wizard generates TLS certificates (if chosen), writes `<base>/.env` (or `.env.generated` when `.env` exists) and a small marker file `<base>/.index-server-root.json`, installs the runtime into the base directory, writes each client file, and prints the next steps. Only one setup or uninstall wizard applies at a time; a second one stops with exit code 1 and writes nothing.

**The base directory must be safe to own.** The wizard refuses your home folder or any folder containing it, a drive root, a repository, a system folder, and an existing folder that holds other files and is not already an index-server data folder, whether you typed it, it was inferred from an existing install, or it was offered as the default. For an existing install whose catalog sits directly in such a folder (for example `~/instructions`), the catalog stays where it is and the runtime and `.env` go to your user folder instead; the plan says so.

---

## 10. After applying

Restart the client so it reads the new file. In VS Code, open Chat and select the **index-server** tools in the tools picker. Then open the dashboard at `http://localhost:8787` (or `https://…` with TLS; the browser warns about the self-signed certificate).

To re-run the wizard later:

```powershell
npx -y @jagilber-org/index-server@latest --setup    # works without a global install
index-server --setup                                # if installed globally
```

---

## Non-interactive mode

Without `--write`, the wizard prints the plan and writes nothing. With it, the wizard applies the plan.

```powershell
# Plan only
npx -y @jagilber-org/index-server@latest --setup --non-interactive --target copilot --root C:/index-data

# Apply: Copilot (CLI and VS Code) and Claude Code, user scope
npx -y @jagilber-org/index-server@latest --setup --non-interactive --target copilot,claude-code --root C:/index-data --write
```

| Option | Meaning |
|---|---|
| `--target <list>` | `copilot` (default), `claude-code`, `claude-desktop`, `codex`. Aliases: `copilot-cli`, `claude` (Claude Desktop). |
| `--scope user\|workspace` | Default `user`. `global` and `repo` are accepted as aliases. |
| `--workspace <dir>` | Folder for workspace files. Default: `INDEX_SERVER_MCP_CONFIG_ROOT`, else the current folder. |
| `--write` | Apply. Alias `--apply`. |
| `--storage sqlite\|json` | Default: an existing install's backend, else `sqlite`. |
| `--semantic`, `--no-semantic` | Semantic search on or off. |
| `--root <dir>` | Base directory. Default: the existing install's (the folder above its `INDEX_SERVER_DIR`, when that folder is usable); for a new install, your user folder when run through `npx` or from a global npm install (never inside `node_modules`, which `npm update -g` replaces), else the package folder. For a new install the generated config sets `INDEX_SERVER_SQLITE_PATH` to `<root>/data/index.db`, so the database and its revision history stay in the data folder; an existing install keeps the database it uses. An existing install whose data folder is inside `node_modules` is not moved, but the plan warns that `npm update -g` or `npm uninstall -g` would delete it. The refusals above apply. |
| `--replace` | Accept changes to an existing `index-server` entry that the run was not asked to make, such as a different launch command. Without it, such a run lists the changes, writes nothing and exits 2. |
| `--port`, `--host`, `--tls`, `--generate-certs`, `--backup-dir`, `--log-level`, `--server-name` | As in the interactive questions. |
| `--no-deploy` | Do not install the runtime into `--root`. |
| `--verify` | After writing, start the server from the written entry and call `health_check`. |

`--target vscode` is rejected with exit code 2 and writes nothing; the message names `--target copilot` and `--migrate-legacy`. Exit codes: 0 done or plan printed, 1 failed, 2 bad option or no terminal, 130 cancelled.

---

## Moving from the VS Code Local harness

`--migrate-legacy` moves the `index-server` entry:

| From | To |
|---|---|
| `<workspace>/.vscode/mcp.json` | `<workspace>/.mcp.json` |
| VS Code (and Insiders) profile `mcp.json` | `$COPILOT_HOME/mcp-config.json` |

```powershell
index-server --setup --non-interactive --migrate-legacy                   # plan
index-server --setup --non-interactive --migrate-legacy --write           # write the native entry
index-server --setup --non-interactive --migrate-legacy --remove-legacy --write   # and remove the old one
```

- The entry is converted field by field: `servers` becomes `mcpServers`, `${env:NAME}` becomes `${NAME}` (in both scopes), `${workspaceFolder}` becomes the folder's path, and a relative entry path becomes absolute because VS Code ignores `cwd` in a workspace `.mcp.json`. A Local entry has no tool list, so `"tools": ["*"]` is added, as VS Code's own migration does; an existing tool list is kept exactly.
- Fields that would make the entry fail to launch, or lose a restriction, stop the move and are listed: `${input:…}` prompts, `${command:…}`, `envFile`, and per-server sandbox settings. Fields with no native equivalent, such as `dev`, are listed as left out.
- Disabled state is stored in neither file. If you disabled the server in VS Code, disable it again after the move.
- Other servers in both files are never touched. Comments in the legacy file are kept. Each file is backed up before it changes, a workspace file's backup outside the checkout (under the state root's `backups/mcp-config` folder). Secret values are never printed.
- An entry with a literal secret, such as `"INDEX_SERVER_ADMIN_API_KEY": "<the key>"`, is not moved into `<workspace>/.mcp.json` by default, because teams commonly commit that file. The plan names each such key; `--write` skips the entry, keeps the legacy one and exits 1. Change the value in `.vscode/mcp.json` to `${env:INDEX_SERVER_ADMIN_API_KEY}` (and set that variable in your environment) and migrate again, or add `--allow-workspace-secrets` to move it as it is. See [Secrets and workspace files](mcp_configuration.md#secrets-and-workspace-files).
- Running it again changes nothing (`status: already-migrated`). If the native file already holds a different `index-server`, the move stops with `status: conflict` and exit code 1; add `--replace` to overwrite it.
- The legacy entry is removed only with `--remove-legacy` (or by answering *Yes* in the interactive wizard), and only after the native entry holds it.

**Going back.** Each file the migration changed has a backup, and `--mcp-restore` puts back the newest one. Run it in the workspace folder, once per file:

```powershell
index-server --mcp-restore --target copilot-cli-workspace   # <workspace>/.mcp.json as it was before the move
index-server --mcp-restore --target vscode                  # <workspace>/.vscode/mcp.json, if --remove-legacy changed it
```

Each prints `MCP config restore succeeded: <path>`, and the file is byte-for-byte what it was before the migration. The restore backs up the current file first, so it can itself be undone the same way. For a profile entry use `--target copilot-cli` and `--target vscode --scope global`. If the migration created `.mcp.json` (there was none before), there is nothing to restore: `--mcp-restore` says `No MCP backup available` and exits 2; delete the file, or remove just the entry with `index-server --mcp-remove --target copilot-cli-workspace`.

A normal setup run lists any legacy entries it finds and leaves them alone unless you pass `--remove-legacy`.

To uninstall, use the companion wizard. It follows the same rules: it finds index-server in every file above and in the legacy VS Code Local files, shows the plan, and removes only after Apply and a confirmation (or `--write`). Only the `index-server` entry is removed from each client file, with a backup. Your catalog, revision history, SQLite database and backups are kept unless you ask for them separately (a second confirmation, or `--delete-data`).

Data is deleted only from a folder that is recognisably an index-server data folder, and only the items index-server creates there, by name; every path is listed in the plan, links are removed rather than followed, and the folder itself goes only if nothing else is left in it. "Recognisably" means something only index-server creates: the marker file setup writes since 1.50, the `.env` the setup wizard writes, the deployed runtime's `package.json`, the server's own files in `instructions/` (such as `000-bootstrapper.json` or `.revisions/`), or an index-server database at `data/index.db`. A folder that merely has an `instructions/` folder is not enough. Inside a recognised folder, a folder index-server owns by name (`logs`, `certs`, `data`, `backups`, `metrics`, `feedback`, `instructions`) that also holds files index-server did not create is kept whole, and the plan names those files so you can decide; delete it by hand if nothing in it is yours. When the folder is not recognised, the plan lists the index-server names it found so you can remove them by hand. `npm-global` is skipped while your catalog is inside the global package folder, unless you add `--delete-data`. The uninstaller refuses a drive root, your home folder or any folder containing it, the current folder, a repository and system folders, and then removes no data at all (exit code 2). Removing `sqlite` covers `<root>/data/index.db` and this catalog's own database under the state folder (`data/catalogs/…`), where the server keeps it when `INDEX_SERVER_SQLITE_PATH` is not set. The shared database from before 1.50 (`data/index.db` in the state folder) is never removed, because other catalogs may be in it; the plan says so.

```powershell
index-server --uninstall                                               # interactive
index-server --uninstall --non-interactive --remove mcp                # plan: every client entry
index-server --uninstall --non-interactive --remove mcp --write        # remove them
index-server --uninstall --non-interactive --all --write               # entries, unprotected data, packages
index-server --uninstall --non-interactive --remove sqlite,backups --delete-data --write
```
