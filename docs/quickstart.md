# Quick Start Guide

Get Index Server running, connected to your MCP client, and verified.

## Prerequisites

- **Node.js** 22.22.2+ (22 LTS), 24.15.0+ (24 LTS) or 26+
- **npm** (included with Node.js)
- An MCP client: Claude Code, GitHub Copilot in VS Code or the Copilot CLI, Claude Desktop, or similar

> **Upgrading from 1.42.x or earlier?** Read [Upgrade to a new release](#upgrade-to-a-new-release)
> first. 1.50.0 upgrades the catalog in place, and older versions cannot read it afterwards.

## 1. Install

### Recommended: the published package and the setup wizard

```bash
npx -y @jagilber-org/index-server@latest --setup
```

The wizard asks about storage, semantic search, the dashboard and your data
folder, then writes the MCP configuration for the clients you choose: GitHub
Copilot (`.mcp.json` in a workspace, or `~/.copilot/mcp-config.json` for every
workspace) and Claude Desktop. It can also find entries in the old VS Code
Local-harness files and migrate or remove them.

New installs store the catalog in SQLite. An existing JSON catalog stays on JSON.

> **Linux x64:** prefix the command with `ONNXRUNTIME_NODE_INSTALL_CUDA=skip`, for
> example `ONNXRUNTIME_NODE_INSTALL_CUDA=skip npx -y @jagilber-org/index-server@latest --setup`.
> Without it, installing `onnxruntime-node` (an embeddings dependency) also
> downloads its CUDA binaries, about 215 MiB, from a GitHub release. Index Server
> does not need them unless you set `INDEX_SERVER_SEMANTIC_DEVICE=cuda`, and when
> that download has failed in the past, `npx` exited 1 with no message. Windows
> and macOS are unaffected.

> Prefer a stable command on `PATH`? Install globally instead:
> `npm install -g @jagilber-org/index-server`, then `index-server --setup`. Do not
> install it without `-g` in your home folder; see
> [Clean uninstall](#clean-uninstall-manual--fallback) for why.
> (The GitHub Packages mirror requires authentication.)

### Alternative: build from source

```bash
git clone https://github.com/jagilber-org/index-server.git
cd index-server
npm install
npm run build
npm run setup               # interactive configuration wizard
```

### Re-run setup later

The wizard is idempotent. Re-run it at any time to change settings or regenerate
client configuration. It updates the existing data folder in place.

```bash
npx -y @jagilber-org/index-server@latest --setup      # works without a global install
index-server --setup                                  # if installed globally
```

`--configure` is an alias for `--setup`. For scripted setup, pass
`--non-interactive` with an explicit data folder and `--write`; without `--write`
the wizard only previews the configuration:

```bash
npx -y @jagilber-org/index-server@latest --setup --non-interactive --root <data folder> --semantic --write
```

Run `node scripts/build/setup-wizard.mjs --help` in a source checkout for every option.

> The path printed as `Root:` at the end of setup (for example
> `C:/Users/<you>/AppData/Local/index-server`) is the server's **data folder**, not
> the program. The `index-server` command lives in npm's global bin folder. If it
> is not found after `npm i -g`, add the output of `npm prefix -g` to your `PATH`.

## 2. Configure the MCP client

If you ran `--setup`, this is done. Otherwise add the server by hand.

**Claude Code and GitHub Copilot, one project.** Put this in `.mcp.json` at the
root of the project. Claude Code, the VS Code Copilot harness and the Copilot CLI
all read it. Claude Code ignores `tools` and asks you to approve the project's
servers the first time it starts there.

```json
{
  "mcpServers": {
    "index-server": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@jagilber-org/index-server@latest"],
      "tools": ["*"]
    }
  }
}
```

**Every project (user scope).** For Copilot, put the same entry in
`~/.copilot/mcp-config.json` (`$COPILOT_HOME/mcp-config.json` when `COPILOT_HOME`
is set). For Claude Code, run:

```bash
claude mcp add --transport stdio --scope user index-server -- npx -y @jagilber-org/index-server@latest
```

**Claude Desktop.** Use the same `mcpServers` entry without `type` and `tools` in
`claude_desktop_config.json`.

**Where the catalog lives.** With no settings, every client you run as the same
user shares one catalog in your state folder (`%LOCALAPPDATA%\index-server` on
Windows, `$XDG_STATE_HOME/index-server` or `~/.local/state/index-server`
elsewhere), wherever the client starts the server. If the folder a client starts
the server in already holds an `instructions/` catalog from an earlier version,
that catalog keeps being used. To put the catalog somewhere else, for example in a
folder you back up, add `"env": { "INDEX_SERVER_DIR": "~/index-data/instructions" }`
to the entry (a leading `~` is your home folder; an absolute path works too; a
relative path resolves against the client's start folder, so avoid it). For Claude
Code, pass `-e INDEX_SERVER_DIR=...` and keep another option such as
`--transport stdio` between that pair and the server name, or the CLI refuses it.

> VS Code's older Local-harness files (`.vscode/mcp.json` and the profile
> `mcp.json`, with a top-level `servers` key) are deprecated, and Microsoft removes
> the Local harness in February 2027. Copilot CLI never reads them. Move entries
> from `servers` into `mcpServers` in one of the files above, or let the setup
> wizard do it. Other clients and formats are covered in
> [MCP Configuration](mcp_configuration.md).

## 3. Enable HTTPS for the dashboard (optional)

The dashboard is on by default at `http://127.0.0.1:8787`. To serve it over HTTPS
with a self-signed certificate:

```bash
# One step: generate a cert+key under ~/.index-server/certs/ and start with HTTPS
index-server --init-cert --start

# Or let the wizard generate certificates into <data folder>/certs/
node scripts/build/setup-wizard.mjs --non-interactive --root <data folder> --generate-certs --write
```

`--init-cert` needs `openssl` on `PATH`. See [cert_init.md](cert_init.md) for the
full reference.

To use your own certificate, set these in the server's `env`:

```bash
INDEX_SERVER_DASHBOARD_TLS=1
INDEX_SERVER_DASHBOARD_TLS_CERT=<path>/server.crt
INDEX_SERVER_DASHBOARD_TLS_KEY=<path>/server.key
```

## 4. Enable Semantic Search (Optional)

Add both variables to your MCP `env` block:

```json
{
  "env": {
    "INDEX_SERVER_SEMANTIC_ENABLED": "1",
    "INDEX_SERVER_SEMANTIC_LOCAL_ONLY": "0"
  }
}
```

`INDEX_SERVER_SEMANTIC_LOCAL_ONLY` blocks model downloads, and it is **on** by
default for the `default` profile. Without setting it to `0`, the server never
downloads the model, and search stays in keyword mode. The search response then
carries `semanticFallback` (`reason: "model_not_cached_local_only"`) naming the
setting to change. The setup wizard sets it for you when you answer yes to
semantic search.

| Variable | Default | Description |
|---|---|---|
| `INDEX_SERVER_SEMANTIC_ENABLED` | `0` | Enable semantic (embedding-based) search |
| `INDEX_SERVER_SEMANTIC_LOCAL_ONLY` | `1` on the `default` profile; `0` on `enhanced` and `experimental` | Use only a model already cached locally; never download |
| `INDEX_SERVER_SEMANTIC_MODEL` | `Xenova/all-MiniLM-L6-v2` | Hugging Face model for embeddings |
| `INDEX_SERVER_SEMANTIC_DEVICE` | `cpu` | Inference device: `cpu`, `dml` (DirectML/GPU on Windows), `cuda` |
| `INDEX_SERVER_SEMANTIC_CACHE_DIR` | `<state root>/data/models` | Directory for downloaded model files |
| `INDEX_SERVER_EMBEDDING_PATH` | `<state root>/data/embeddings.json` | Persisted embedding cache |

**Example with GPU acceleration (Windows DirectML):**

```json
{
  "env": {
    "INDEX_SERVER_SEMANTIC_ENABLED": "1",
    "INDEX_SERVER_SEMANTIC_LOCAL_ONLY": "0",
    "INDEX_SERVER_SEMANTIC_DEVICE": "dml",
    "INDEX_SERVER_SEMANTIC_CACHE_DIR": "C:/path/to/shared/model-cache"
  }
}
```

On the first search, the server downloads a ~90 MB model from Hugging Face. After
that, searches use semantic mode with no `mode` parameter. For air-gapped
machines, pre-cache the model, then set `INDEX_SERVER_SEMANTIC_LOCAL_ONLY=1`
(see [network_privacy.md](network_privacy.md)).

## 5. Verify

1. Restart VS Code or your MCP client.
2. The server should appear in the client's MCP server list.
3. Open `http://127.0.0.1:8787` (or `https://`) for the dashboard. If 8787 was
   busy, the server took the next free port; the server log names it.
4. Ask your agent: _"use health_check to verify index-server is running"_.
5. Ask your agent: _"use index_dispatch with action capabilities"_ to see the
   catalog actions.
6. If your client supports MCP prompts, `prompts/list` shows
   `setup_index_server`, `configure_index_server` and `verify_index_server`. If it
   supports MCP resources, read `index://guides/quickstart`.

A default install lists six tools: `index_search`, `index_dispatch`,
`health_check`, `help_overview`, `usage_track` and `feedback_submit`. Set
`INDEX_SERVER_FLAG_TOOLS_EXTENDED=1` to also list dedicated tools such as
`index_add`, `bootstrap` and `promote_from_repo`. The setup wizard sets it.

### First-write confirmation

On a new catalog that holds only its four starter entries, the first change to
the catalog is refused with `mutation_blocked` /
`bootstrap_confirmation_required`, and nothing is written. The refusal tells the
agent what to do, and the default tool set is enough:

1. The agent calls `index_dispatch` with
   `{"action": "bootstrapRequest", "rationale": "<what it wants to write>"}`.
   The server returns a one-time token.
2. The agent should show you what it wants to write and ask you to approve it.
3. After you approve, it calls `index_dispatch` with
   `{"action": "bootstrapConfirm", "token": "<the token>"}` and retries the write.

(The extended `bootstrap` tool does the same with `action: "request"` and
`"confirm"`.)

This is a prompt for the agent to ask you, not a lock. The server hands the token
to the agent, so an agent that does not ask can confirm on its own. It happens
once per catalog, and a catalog that already holds your own entries never asks.
To skip it on a machine you control, set `INDEX_SERVER_BOOTSTRAP_AUTOCONFIRM=1`.

**To stop writes, use `INDEX_SERVER_MUTATION=0`**, which refuses every write
whatever the confirmation state. `INDEX_SERVER_REFERENCE_MODE=1` refuses the 17
tools that change the catalog on every route, and still lets agents record usage
and feedback.

### Read-only setup guidance

Clients that support MCP prompts and resources can use these read-only guides:

- **Prompts**: `setup_index_server`, `configure_index_server`, `verify_index_server`
- **Resources**: `index://guides/quickstart`, `index://guides/client-config`, `index://guides/verification`

If your client does not show prompts or resources, use `health_check` as above.

## 6. Add Your First Instruction

Ask your agent:

```text
Use index_dispatch with action "add" to create an instruction with id
"my-first-guide", title "Getting Started Guide", and a body with your team's
onboarding steps.
```

Or in the dashboard: **Instructions** → **Create**.

Then check that it is found:

```text
Use index_search with keywords "getting started" to find the new instruction.
```

## How agents pick up the tools

| Client | What to do |
|--------|------------|
| **GitHub Copilot (VS Code or CLI)** | Nothing. Copilot discovers the tools from `.mcp.json` or `~/.copilot/mcp-config.json` and chooses them itself. Name "index-server" in a request to steer it. In the CLI, `copilot -p "search index-server for deployment patterns"` runs one prompt. |
| **Claude Code** | Nothing after you approve the project's servers. Run `/mcp` in a session to see the server and its tools. |
| **Claude Desktop** | Nothing. Tools are discovered from `claude_desktop_config.json`. |

To make agents use the index without being asked, add standing instructions;
see [Teach Your Agents](#teach-your-agents).

## Upgrading and Uninstalling

### Upgrade to a new release

> [!WARNING]
> Upgrading from 1.42.x or earlier changes the catalog format the first time
> 1.50.0 starts with writes enabled. Older versions cannot read it afterwards, so
> the only way back is a backup.

1. Stop every index-server process that uses the catalog, including every MCP
   client that starts one. All processes sharing a catalog must run 1.50.0 or later.
2. Back up the catalog: the whole catalog folder (`INDEX_SERVER_DIR`, or the
   `instructions/` folder where your client started the server if you never set
   it), including `.archive/`,
   and on SQLite the `data/index.db` file under the state root.
   1.50.0 also takes a snapshot of the catalog before it upgrades it, and does not
   upgrade if the snapshot cannot be written. Keep your own backup anyway: the
   snapshot is on the same disk as the catalog.
3. If the instructions folder is synced or under version control, exclude the new
   `.revisions/` folder.
4. Upgrade and pin the version:

   ```bash
   npm install -g @jagilber-org/index-server@1.50.0
   npm ls -g @jagilber-org/index-server      # shows the installed version
   ```

   If your client configuration runs `npx … @latest`, change it to
   `@jagilber-org/index-server@1.50.0`. With `@latest`, every future release
   upgrades the catalog as soon as it is published.

Details, storage estimates and the rollback procedure:
[Upgrading: revision history is on by default](revision_history.md#upgrading-revision-history-is-on-by-default).

### Wizard-driven uninstall (recommended)

The uninstall wizard removes selected parts. It never deletes your catalog unless
you say so explicitly, and without `--write` it only prints its plan.

```powershell
# Interactive (needs a terminal): lists every MCP client file that registers
# index-server, asks what to remove, shows the plan, then Plan only / Apply / Back / Cancel
index-server --uninstall              # aliases: --remove, --clean

# Non-interactive: print the plan for everything except your data
index-server --uninstall --non-interactive --all

# ...and apply it
index-server --uninstall --non-interactive --all --write

# Selected items (comma-separated keys)
index-server --uninstall --non-interactive --remove npm-global,stale-local,mcp-copilot --write

# Delete the catalog too (cannot be undone)
index-server --uninstall --non-interactive --remove base --delete-data --write
```

`--all` removes every client entry, the unprotected data (such as logs), the global
package and a stale local install. It never removes the protected data: the
catalog, its revision history, the SQLite database and backups. When your catalog
is inside the global package folder (a global npm install set up without `--root`
before 1.50), `npm-global` is skipped unless you add `--delete-data`, because
`npm uninstall -g` would delete the catalog with the package.

| Group | Keys |
|---|---|
| **MCP clients** | `mcp` (all of them), `mcp-copilot`, `mcp-claude-code`, `mcp-claude-desktop`, `mcp-codex`, `mcp-vscode-legacy` (the old VS Code Local-harness files). Each removes only the `index-server` entry, keeps other servers and comments, and backs the file up first. The old names `mcp-copilot-cli`, `mcp-claude` and `mcp-vscode-global` still work |
| **Data** | `env`, `certs`, `logs`, `metrics`, `model-cache`, `embeddings`, `state`, `feedback`, `messaging`, `audit` |
| **Protected data** (needs `--delete-data`) | `instructions`, `sqlite`, `backups`, `base` (everything index-server created in the data folder, by name, then the folder itself if it is empty; refused for a drive root, the home folder, the current folder, a repository, or any folder that is not an index-server data folder). `sqlite` also covers this catalog's own database under the state folder; the shared pre-1.50 database is never removed |

A data folder counts as index-server's only when it holds something only
index-server creates: the marker file `.index-server-root.json` (written by setup
since 1.50), the `.env` the setup wizard writes, the deployed runtime's
`package.json`, the server's own files in `instructions/` (such as
`000-bootstrapper.json` or `.revisions/`), or an index-server database at
`data/index.db`. An `instructions/` folder alone is not enough. When the folder is
not recognised, nothing in it is removed and the plan lists the index-server names
it found, so you can delete them by hand. Inside a recognised folder, a folder
such as `logs`, `certs`, `data`, `backups`, `metrics`, `feedback` or `instructions`
that also holds files index-server did not create is kept, and the plan names
those files.
| **Packages** | `npm-global` (runs `npm uninstall -g @jagilber-org/index-server`), `stale-local` (removes `$HOME/node_modules/@jagilber-org/index-server`) |

Other options: `--root <dir>` for the data folder (default: your user folder, the
setup wizard's default) and
`--workspace <dir>` for the folder whose `.mcp.json`, `.codex/config.toml` and
`.vscode/mcp.json` are checked (default: the current folder). Exit codes: `0` done
or plan printed, `1` a removal failed, `2` bad option or no terminal, `130`
cancelled.

> A client file is changed only through a checked write: the result must parse,
> nothing but the `index-server` entry may change, and the file must not have
> changed while the wizard worked. Other servers' entries are left exactly as they
> are, even ones index-server would reject.

### Clean uninstall (manual / fallback)

If `index-server --setup` fails with errors like `env contains unsupported INDEX_SERVER key: …` or `Cannot find module …\node_modules\@jagilber-org\index-server\dist\server\index-server.js`, a stale non-global install is probably shadowing the global one. The wizard above handles this with `--remove npm-global,stale-local --write`. To do it by hand:

```powershell
# 1. Remove the global install
npm uninstall -g @jagilber-org/index-server

# 2. Clear the npm cache (forces a fresh download)
npm cache clean --force

# 3. Remove any stray non-global install in your home directory
#    (left behind by an earlier `npm install` without -g)
Remove-Item "$env:USERPROFILE\node_modules\@jagilber-org" -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item "$env:USERPROFILE\index-server.ps1","$env:USERPROFILE\index-server.cmd","$env:USERPROFILE\index-server" -Force -ErrorAction SilentlyContinue

# 4. Reinstall
npm install -g @jagilber-org/index-server@latest

# 5. Check that the command resolves to your npm global prefix
Get-Command index-server -All | Format-Table Source
npm ls -g @jagilber-org/index-server
```

On macOS / Linux replace step 3 with `rm -rf ~/node_modules/@jagilber-org ~/.local/bin/index-server`.

> Why this happens: `npm install @jagilber-org/index-server` without `-g` creates `~/node_modules/@jagilber-org/index-server`. Node's CommonJS resolver walks parent directories from the current folder and finds that copy *before* the global prefix, so later global upgrades seem to have no effect. `npm uninstall -g` does not touch the home-directory copy.

## What's Next

- **[Use Case Scenarios](use_cases.md)**: real-world examples
- **[Agent learning loop example](examples/agent_learning_loop/README.md)**: a complete agent configuration
- **[MCP Configuration](mcp_configuration.md)**: every client and advanced patterns
- **[Tools Reference](tools.md)**: the tool catalog
- **[Docker Deployment](docker_deployment.md)**: container deployment with TLS
- **[Dashboard Guide](dashboard.md)**: the admin UI

## Teach Your Agents

Add this to your agent's standing instructions so it uses Index Server without
being asked: `CLAUDE.md` or `~/.claude/CLAUDE.md` for Claude Code,
`.github/copilot-instructions.md`, `AGENTS.md` or (Copilot CLI)
`~/.copilot/copilot-instructions.md` for Copilot, and `AGENTS.md` for other
agents that read it:

```markdown
## Index Server

- Use index-server for validated cross-repo knowledge, not for reading current file contents.
- Before a non-trivial task, check it first, like a cache: `index_search`, then `index_dispatch` action="get" for the top 3-5 hits that could apply, not only the first. If nothing fits, search once more with different words.
- Record entries that helped with `usage_track`; flag wrong ones as "outdated".
- After learning something reusable and verified, write it back in the same session: search first, then `index_dispatch` action="patch" or action="add".
- When sources disagree: repo files → .instructions/ → index-server → external docs.
```
