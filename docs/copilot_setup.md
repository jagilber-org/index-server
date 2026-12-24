# GitHub Copilot Setup (Copilot CLI and VS Code)

A walkthrough for wiring `index-server` into GitHub Copilot: the Copilot CLI and GitHub Copilot in
VS Code (the **Copilot harness**). The screenshots are captured on Windows / PowerShell but the same
flow works on macOS and Linux. For other clients (Claude Code, Claude Desktop, Codex) and the
`--mcp-*` configuration commands, see [mcp_configuration.md](mcp_configuration.md).

The Copilot CLI and GitHub Copilot in VS Code (the Copilot harness) read the same files, so one entry serves both: `~/.copilot/mcp-config.json` for your user (`$COPILOT_HOME/mcp-config.json` when `COPILOT_HOME` is set), or `.mcp.json` in a project folder. Both use a top-level `mcpServers` object.

## Prerequisites

- Node.js 22.22.2+, 24.15.0+ or 26+ on `PATH` (verify with `node -v`).
- GitHub Copilot subscription tied to the account you'll authenticate with.
- The Copilot CLI installed: `npm install -g @github/copilot`.
- An empty directory you want the `index-server` to use for its persistent state (the value you'll set as `INDEX_SERVER_DIR`).

## Method A: Command-line setup (outside Copilot)

Run the built-in setup wizard from a terminal; Copilot does not need to be running. It asks about storage, transport, semantic search and the base directory, then which clients to configure (GitHub Copilot is preselected), shows every file it would change, and writes only after you choose **Apply** and confirm. See the [setup walkthrough](interactive_setup_walkthrough.md) for every prompt.

```pwsh
npx -y @jagilber-org/index-server@latest --setup
```

For scripts, the same setup without prompts (drop `--write` to see the plan without writing anything):

```pwsh
npx -y @jagilber-org/index-server@latest --setup --non-interactive --target copilot --root C:/index-data --write
```

Start (or restart) Copilot CLI afterwards; `copilot mcp list` shows `index-server` with `source: user`. If you used `--scope workspace`, the entry is in `.mcp.json` and Copilot loads it once you trust that folder.

`--root` must be a new or empty folder, or one index-server already uses: the wizard refuses your home folder, a drive root, a repository, a system folder and a folder with other files. Running the same command again (after an upgrade, for example) keeps your existing catalog and database; the plan shows the catalog with its entry count and lists every key it adds or changes.

## Method B: Configure inside Copilot CLI

Use this method if you prefer the Copilot CLI's interactive `/mcp add` form.

### 1. Launch Copilot CLI

```pwsh
copilot --yolo
```

`--yolo` approves tool calls automatically so the setup does not pause on every call. It is fine for a trusted local setup; leave it out to approve each call yourself.

### 2. Add the index-server MCP

Inside the CLI, run `/mcp add index-server` and fill in the form:

- **Server Type:** press `1` for STDIO.
- **Command:** `npx -y @jagilber-org/index-server@1.50.0` (a pinned version; `@latest` would move to each new release on its own).
- **Environment Variables:** `{"INDEX_SERVER_DIR":"C:/index-data/instructions"}`, the folder that holds your instruction catalog. Keep it on a local disk, out of any auto-syncing folder (OneDrive, Dropbox, and so on).
- **Tools:** `*`.

Save with `ctrl+s`.

### 3. Smoke-test the server

Ask Copilot to run a quick create, read, update and delete test with the index-server tools, and check that every step passes:

![A CRUD smoke test against index-server, all steps passed](screenshots/copilot-cli-crud-smoke-test.png)

If you see all CRUD operations passing, you're done — the CLI will reconnect automatically on subsequent launches.

## Method C: VS Code

VS Code reads the same two files, so an entry written by Method A or B already works there. After
adding or editing it, restart the server from the MCP view or reload the window, then pick the
**index-server** tools in the Chat tools picker (or type `#index-server` in chat).

- In the user file, reference an environment variable as `${NAME}` (or `${NAME:-default}`). VS Code
  reads a bare `$NAME` as literal text.
- A workspace `.mcp.json` must use literal values: VS Code rejects `${...}` there and ignores `cwd`.
  VS Code offers it in guided setup only when `chat.mcp.workspaceRootConfig.enabled` is on, and
  loads it only for a trusted folder.

Reference: [VS Code MCP configuration](https://code.visualstudio.com/docs/agents/reference/mcp-configuration).

### Moving from the VS Code Local harness (removed February 2027)

VS Code's older **Local harness** used `.vscode/mcp.json` and the VS Code profile `mcp.json`, with a
top-level `servers` key. VS Code removes it in **February 2027**
([Move from Local to Copilot](https://code.visualstudio.com/docs/agents/run/move-to-copilot)). The
Copilot harness and the Copilot CLI do not read those files, and index-server no longer writes them.
To move an existing `index-server` entry:

```powershell
index-server --setup --non-interactive --migrate-legacy           # show the plan; writes nothing
index-server --setup --non-interactive --migrate-legacy --write   # write .mcp.json / mcp-config.json
```

`${env:NAME}` becomes `${NAME}`, `${workspaceFolder}` becomes the folder's path, a relative entry
path becomes absolute, and `tools: ["*"]` is added. Fields that cannot be carried over
(`${input:...}` prompts, `envFile`, per-server sandbox settings) stop the move and are listed. The
old entry stays until you add `--remove-legacy`. Details:
[Moving from the VS Code Local harness](interactive_setup_walkthrough.md#moving-from-the-vs-code-local-harness).

## Resulting config

Method B (`/mcp add`) writes an entry like the one below to `~/.copilot/mcp-config.json`. The setup wizard (Method A) writes an equivalent entry that starts the copy it installed in your base directory, with an absolute `node` path, and adds its generated settings (`INDEX_SERVER_STORAGE_BACKEND`, dashboard port, and so on) to `env`. You can edit the file by hand to change the path or pin a version.

```json
{
  "mcpServers": {
    "index-server": {
      "type": "stdio",
      "command": "npx",
      "tools": [
        "*"
      ],
      "args": [
        "-y",
        "@jagilber-org/index-server@latest"
      ],
      "env": {
        "INDEX_SERVER_DIR": "C:/Users/<you>/index-server"
      }
    }
  }
}
```

### Field reference

| Field | Purpose |
| --- | --- |
| `type` | Transport. `stdio` is what the wizard configures; the server is launched as a child process and piped over stdin/stdout. |
| `command` / `args` | How to launch the server. `npx -y @jagilber-org/index-server@latest` always pulls the latest published version; pin a version (e.g. `@1.50.0`) for reproducibility. |
| `tools` | Tool allow-list. `"*"` exposes every tool the server advertises. Replace with an array of tool names to restrict. |
| `env.INDEX_SERVER_DIR` | Directory that holds the instruction catalog. Logs and runtime state live under the state root (`INDEX_SERVER_STATE_ROOT`, default `%LOCALAPPDATA%\index-server` on Windows). Use forward slashes on Windows to avoid JSON escaping. |

### SQLite and semantic search example

SQLite is the storage the setup wizard picks for a new install. Semantic search needs both flags
below: with `INDEX_SERVER_SEMANTIC_LOCAL_ONLY` left at its default, the model is not downloaded and
search stays keyword-only.

```json
{
  "mcpServers": {
    "index-server": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@jagilber-org/index-server@1.50.0"],
      "tools": ["*"],
      "env": {
        "INDEX_SERVER_DIR": "C:/index-data/instructions",
        "INDEX_SERVER_STORAGE_BACKEND": "sqlite",
        "INDEX_SERVER_SEMANTIC_ENABLED": "1",
        "INDEX_SERVER_SEMANTIC_LOCAL_ONLY": "0"
      }
    }
  }
}
```

Use a stable `INDEX_SERVER_DIR` outside client config and install folders, so the catalog is easy
to back up and survives reinstalls. Set `INDEX_SERVER_MUTATION=0` for a read-only server in shared
or tightly controlled environments.

### Dashboard flags

The admin dashboard is on by default, bound to `127.0.0.1` (it also serves `/tools.json`). Pass
these in `args` to change it; `index-server --help` lists them all.

| Flag | Description |
|------|-------------|
| `--dashboard-port=PORT` | Preferred port, default 8787 (tries the next ports if busy) |
| `--dashboard-host=HOST` | Bind address, default `127.0.0.1` |
| `--dashboard-tries=N` | Number of successive ports to try |
| `--no-dashboard` | Do not start the dashboard |

## Troubleshooting

- **`npx` hangs on first launch** — the package is downloading. Subsequent launches use the npm cache and are fast.
- **`INDEX_SERVER_DIR` errors** — confirm the path is writable.
- **Server not listed** — run `copilot mcp list`. A workspace `.mcp.json` is loaded only in a trusted folder. A file with a top-level `servers` key (the VS Code Local format) is not read; move it with `index-server --setup --non-interactive --migrate-legacy --write`.
- **Stale tool list** — exit the CLI and relaunch; MCP servers are started lazily per session.
- **Pin a version** — replace `@latest` with an explicit version in `args` and restart the CLI.
- **Server not listed in VS Code** — the entry must be under `mcpServers` in `~/.copilot/mcp-config.json` or the workspace `.mcp.json`, not under `servers` in `.vscode/mcp.json`.
- **Port conflicts** — the dashboard tries the next ports; stderr shows the one it chose.
- **More detail** — set `INDEX_SERVER_VERBOSE_LOGGING=1`; see [tracing.md](tracing.md).
- **Running from a local checkout** — run `npm run build` first, and give the entry an absolute path to `dist/server/index-server.js`: a workspace `.mcp.json` has no working directory to resolve a relative one against.

## Related docs

- [quickstart.md](quickstart.md) — Index Server quick start.
- [interactive_setup_walkthrough.md](interactive_setup_walkthrough.md) — every setup wizard prompt, the non-interactive options, and moving from the VS Code Local harness.
- [mcp_configuration.md](mcp_configuration.md) — client file locations and formats.
