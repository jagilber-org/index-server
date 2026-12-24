# MCP Client Configuration Reference

Where each MCP client (GitHub Copilot, Claude Code, Claude Desktop, Codex) keeps its server
entries, how index-server reads and writes them, and the `--mcp-*` commands that manage them.
Checked against index-server 1.50.0.

## 📖 Overview

This guide provides comprehensive configuration patterns for the index across different deployment scenarios. All configurations follow enterprise security best practices and MCP protocol standards.

## 🏗️ Configuration Architecture

### Config File Formats

Different MCP clients use different configuration file formats. Choose the right one for your setup:

| Client | Config File | Root Key | Extra Fields | Notes |
|--------|-------------|----------|--------------|-------|
| **GitHub Copilot** (Copilot CLI and VS Code Copilot harness), user | `$COPILOT_HOME/mcp-config.json`, default `~/.copilot/mcp-config.json` | `mcpServers` | `type`, `tools` | `COPILOT_HOME` replaces `~/.copilot`; VS Code does not check both. All env values are quoted strings |
| **GitHub Copilot**, workspace | `.mcp.json` (Copilot CLI also reads `.github/mcp.json`) | `mcpServers` | `type`, `tools` | VS Code ignores `cwd` in a workspace `.mcp.json`. Often committed: index-server does not write a literal secret into it by default (see [Secrets and workspace files](#secrets-and-workspace-files)) |
| **Claude Code**, user | `$CLAUDE_CONFIG_DIR/.claude.json`, default `~/.claude.json` | `mcpServers` | `type` | Same file holds Claude Code's other settings; they are left alone |
| **Claude Code**, project | `.mcp.json` | `mcpServers` | `type` | The same file as the Copilot workspace file |
| **Claude Desktop** | `claude_desktop_config.json` | `mcpServers` | — | `%APPDATA%\Claude` (Windows), `~/Library/Application Support/Claude` (macOS), `~/.config/Claude` (Linux) |
| **OpenAI Codex**, user | `$CODEX_HOME/config.toml`, default `~/.codex/config.toml` | `[mcp_servers.<name>]` | — | TOML |
| **OpenAI Codex**, project | `.codex/config.toml` | `[mcp_servers.<name>]` | — | Loaded only for a trusted project |
| **VS Code Local harness** (deprecated, removed February 2027) | `.vscode/mcp.json`, profile `User/mcp.json` | `servers` | — | Read, migrated and removed by index-server; never written. See [Moving from the VS Code Local harness](interactive_setup_walkthrough.md#moving-from-the-vs-code-local-harness) |

Sources: [VS Code MCP configuration reference](https://code.visualstudio.com/docs/agents/reference/mcp-configuration), [Move from Local to Copilot](https://code.visualstudio.com/docs/agents/run/move-to-copilot), [Adding MCP servers for Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers), [Copilot CLI configuration directory](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-config-dir-reference), [Claude Code MCP](https://code.claude.com/docs/en/mcp), [Codex MCP](https://learn.chatgpt.com/docs/extend/mcp?surface=cli).

Copilot CLI keeps disabled state apart from definitions. `disabledMcpServers` in `~/.copilot/settings.json`, the repository's `.github/copilot/settings.json` or its personal `.github/copilot/settings.local.json` lists servers that are "configured but not started", and those servers stay defined in `mcp-config.json`. `--mcp-list` on a Copilot CLI target reports those names as `disabled`, beside `servers`; the plain-text output marks each one `[disabled]` (`Servers: other [disabled]`) and names any disabled server the file does not define. index-server never writes any of these settings files. The rules follow what Copilot CLI 1.0.105 does:

- **The lists are merged as a union.** The docs say later settings files override earlier ones, but for `disabledMcpServers` the CLI adds the names from every file: an empty list in `settings.local.json` does not re-enable a server another file disables.
- **Repository settings are read at the git root only.** A `.github/copilot/` folder in a subdirectory is not read, and neither is `settings.local.json` in `~/.copilot`. `--mcp-list` walks up from the configured root to the nearest `.git` to find them, and reads none when there is no git root.
- **The repository files are strict JSON.** These are `.github/copilot/settings.json` and `settings.local.json`. A comment, a trailing comma, or a `disabledMcpServers` that is not an array of strings makes the CLI skip the whole file with a warning, so the servers that file lists are started. `--mcp-list` does the same and adds a warning, `"<path>": Copilot CLI skips this file (…); its disabledMcpServers are not applied`. A parse error is reported by position only (`Invalid JSON: <error> at offset N`), never with the file's text.
- **The user `settings.json` is lenient.** It accepts comments and trailing commas. When it cannot be parsed, or its `disabledMcpServers` is malformed, the CLI applies none of its names and prints no warning. `--mcp-list` applies none of them either, but it does add a warning.
- These files belong to the CLI, and none of them makes an index-server command fail.

When the same server name is defined in more than one place, Copilot CLI's rule is: "definitions in files closer to your working directory take precedence. Project-level definitions also take precedence over those in `~/.copilot/mcp-config.json`." `--mcp-list` shows the servers in one target file. `--mcp-precedence` resolves the precedence: for each server name it reports every file that defines it and which definition wins. It is read-only and applies to Copilot CLI only. The setup plan uses the same order: when index-server is already registered for a client in the other scope (user or workspace), it prints one line naming that file and the entry the client will use. Copilot and Claude Code use the workspace `.mcp.json` in that folder (Claude Code documents project scope over user scope); for Codex, whose documentation does not give an order, the line says so.

```bash
node dist/server/index-server.js --mcp-precedence --cwd path/to/workdir --json
```

The order follows what Copilot CLI 1.0.105 loads, measured with `copilot mcp list --json` in a trusted sandbox:

- The CLI reads the files from the working directory (`--cwd`, default the current directory) up to the nearest directory with a `.git` folder or file. The closest file wins, and nothing above the git root is read. The user file `$COPILOT_HOME/mcp-config.json` comes last.
- **In one directory, one file wins as a whole: `.mcp.json` takes the place of `.github/mcp.json`.** The choice is per file, not per server. When `.mcp.json` exists, even empty or malformed, the CLI does not load that directory's `.github/mcp.json` at all, so a name defined only there does not load either. The upstream docs say only that "`.mcp.json` takes precedence". The report lists that `.github/mcp.json` with `"loaded": false` and the reason, and a name that it alone defines with `"winner": null`. `--mcp-list`, `--mcp-validate` and `--mcp-upsert` with `--target copilot-cli-github` also warn when a `.mcp.json` sits beside the `.github` folder: "Copilot CLI ignores this file because .mcp.json exists in the same folder".
- Each file is read with the bare/wrapped rules above. A bare user file loads nothing, and a workspace file that does not parse is reported as not loaded.
- `disabled` comes from the settings files above, read at the git root.
- With no git root, the CLI reads only the working directory's files and no repository settings, even when a parent folder is trusted. The report does the same and carries a note.
- The report does not check folder trust. In an untrusted folder the CLI loads no workspace file (see below).

With `--json` the result has `gitRoot`, `layers` (each file, highest precedence first, with `loaded`, `reason`, `servers` and the bare-format fields), `servers` (`name`, `winner`, `definedIn`, `disabled`), `disabled` and `warnings`. Plain text prints one line per server, then the files that are not loaded.

> **Tip:** VS Code's Copilot harness reads the same `.mcp.json` and `~/.copilot/mcp-config.json` files as the Copilot CLI, so one entry serves both. `index-server --setup` writes it.

#### Legacy VS Code Local harness format (`servers`) — deprecated

VS Code's Local harness used `.vscode/mcp.json` and the profile `mcp.json` with a top-level `servers` key, `${env:NAME}` and `${input:...}` variables. VS Code removes the Local harness in February 2027. index-server no longer writes this format; `--setup --non-interactive --migrate-legacy` converts an existing `index-server` entry to the `mcpServers` format below. `${env:NAME}` becomes `${NAME}` in either scope; an entry that would carry a literal secret into a workspace `.mcp.json` is not moved unless you ask (see [Secrets and workspace files](#secrets-and-workspace-files)).

#### `mcpServers` format (GitHub Copilot, Claude Code, Claude Desktop)

```json
{
  "mcpServers": {
    "index-server": {
      "type": "stdio",
      "command": "C:/Program Files/nodejs/node.exe",
      "args": ["C:/Users/<you>/AppData/Local/index-server/dist/server/index-server.js"],
      "env": {
        "INDEX_SERVER_STORAGE_BACKEND": "sqlite"
      },
      "tools": ["*"]
    }
  }
}
```

> **Important:** In the `mcpServers` format, `tools` restricts which tools are exposed (`["*"]` for all; it does not bypass tool approvals). The Copilot CLI reference lists it as required, so generated Copilot entries always carry it, with `"type": "stdio"`. Generated entries do not rely on `cwd`: they use an absolute node binary and an absolute entry-point path, because VS Code ignores `cwd` in a workspace `.mcp.json` and other clients do not reliably honour it. Copilot CLI accepts `local`/`stdio` and `http`/`sse` as `type`; VS Code documents `stdio`, `http` and `sse`. In `mcpServers` files, the Copilot user file and a workspace `.mcp.json` alike, reference environment variables as `${NAME}` (or `${NAME:-default}` for a value that is not secret): the VS Code MCP configuration reference, Claude Code and Copilot CLI document it, and VS Code reads a bare `$NAME` literally.
>
> VS Code's legacy Local-harness `mcp.json` uses `servers`, and Copilot CLI does not read `servers` (its docs call it an "unsupported top-level key"). `--mcp-validate` rejects a file that carries the other client's key, such as a `.mcp.json` copied from `.vscode/mcp.json` that still says `servers`. Edits change only the bytes of the server being written. Other servers, top-level keys that index-server does not model (for example VS Code's `sandbox`), comments (VS Code) and formatting are left as they were.
>
> **Bare format (workspace files).** Upstream, a project-level `.mcp.json` or `.github/mcp.json` may also use a bare format: each top-level key is a server name, with no `mcpServers` wrapper. index-server reads and edits a bare workspace file in its own form. These rules follow what Copilot CLI itself does, measured with `copilot mcp list` on CLI 1.0.89-4 and 1.0.105 in a trusted sandbox workspace.
>
> - **What counts as bare.** A `copilot-cli-workspace` or `copilot-cli-github` file with no `mcpServers` key and at least one top-level server entry (an object with `command`, `url` or `type`). Any `mcpServers` key makes the file wrapped, even when its value is itself server-shaped, because that is how the CLI reads it. `servers` means nothing special to the CLI: a server-shaped `servers` value is a server named `servers`, and a VS Code `servers` wrapper beside a bare server is an invalid entry the CLI skips (its warning says it looks like a VS Code wrapper). A file with no server entry is not bare: a VS Code `servers` wrapper alone is rejected as the wrong top-level key, and the CLI skips that file as malformed.
> - **`{}`.** An empty object has no form to preserve: `--mcp-upsert` writes the `mcpServers` wrapper into it. On a workspace file `--mcp-validate` reports `{}` as valid with no servers, which is how the CLI reads it. On the user file it reports an error, because the CLI fails `copilot mcp list` on an empty user file with `mcpServers: Required`; `--mcp-upsert` repairs it.
> - **Reading.** `--mcp-list`, `--mcp-get` and `--mcp-validate` treat bare entries as servers. Each server entry gets the full schema check, and errors name the entry in their path (for example `/my-server/args must be array`). Every other top-level key gets a warning, `"<key>": invalid entry, skipped by the Copilot CLI`, because the CLI skips it with a warning and still loads the valid servers. With `--json`, the result carries `"bareFormat": true`, `"note"` and `"warnings"`. The plain-text output prints the same as `Note:` and `Warning:` lines.
> - **Writing.** `--mcp-upsert` adds or replaces only the top-level key of the server being written, and `--mcp-remove` removes only that key. The file stays bare: `mcpServers` is never added. Every other byte is left as it was, including the invalid keys, which are never modified or removed. Upsert or remove naming an invalid key is refused, and so is a server named `mcpServers` (it would make the CLI read the file as wrapped). Removing the last server is allowed: the file is kept, with its invalid keys, and the result carries a warning (`Warning:` in plain text). An emptied `{}` gets "no servers left; the Copilot CLI loads nothing from this file". A file left with only invalid keys gets "… the Copilot CLI reports this file as malformed (mcpServers: Required) until a server is added or the file is removed by hand", and an upsert into it is refused. There is no command that wraps a bare file; to convert one, wrap its entries in `"mcpServers": { … }` by hand.
> - **The user file must use `mcpServers`.** Copilot CLI reads the bare format only from the workspace files. A bare `$COPILOT_HOME/mcp-config.json` makes every `copilot mcp list` fail with `Error: mcpServers: Required`, so `--mcp-validate` reports it as invalid, `--mcp-list` lists nothing with a note saying so, and upsert and remove refuse it.
> - **Mixed files are refused.** In a file with `mcpServers` plus top-level server entries, the CLI loads only `mcpServers` and ignores the top-level entries without any warning. `--mcp-validate` reports each one as an error that says so, `--mcp-list` lists the `mcpServers` servers with a warning per ignored entry, and upsert and remove refuse the file, leaving it byte-identical.
>
> A refusal exits with code 2 and leaves the file byte-identical.
>
> **When a workspace file does not load.** Copilot CLI loads `.mcp.json` and `.github/mcp.json` only for a trusted folder. CLI 1.0.89-4 and 1.0.105 read folder trust from `$COPILOT_HOME/config.json` (`trustedFolders`, or `trusted_folders` on 1.0.89-4), not from `settings.json`, even though `copilot help config` lists `trustedFolders` as a setting: the same key in `settings.json` loaded nothing. If `copilot mcp list` does not show a workspace server, check that the workspace folder is listed there. index-server never writes trust settings.

### Architecture Diagram

```mermaid
---
config:
    layout: elk
---
graph TD
    subgraph "MCP Client (VS Code/Claude)"
        A[mcp.json Configuration]
    end
    
    subgraph "Server Configuration"
        B[Command & Args]
        C[Environment Variables]
        D[Transport Settings]
        E[Security Controls]
    end
    
    subgraph "Data Sources"
        F[Instructions Directory]
        G[Usage Analytics]
        H[Audit Logs]
    end
    
    A --> B
    A --> C
    A --> D
    A --> E
    B --> F
    C --> G
    E --> H
    
    style A fill:#1f6feb
    style E fill:#f85149
    style F fill:#238636
```

## How to Invoke Tools

Once configured, how you invoke index-server tools depends on your MCP client:

### VS Code (Copilot Chat)

With index-server in `~/.copilot/mcp-config.json` or the workspace `.mcp.json`, select its tools in the Chat tools picker, or type `#index-server` to attach them, then ask naturally:

```
#index-server search for logging best practices
```

### Copilot CLI

Tools are discovered from the same files. Ask in a session, or non-interactively:

```
copilot -p "search index-server for deployment patterns"
```

## Read-Only MCP Prompts And Resources

Index Server now exposes a minimal read-only MCP guidance surface in addition to tools. Use it when your client supports prompts/resources natively:

- **Prompts**: `setup_index_server`, `configure_index_server`, `verify_index_server`
- **Resources**: `index://guides/quickstart`, `index://guides/client-config`, `index://guides/verification`

Recommended usage:

1. `prompts/list` to discover available setup/config/troubleshooting prompts
2. `prompts/get` with `setup_index_server` or `configure_index_server` when you want client-specific guidance
3. `resources/list` and `resources/read` for stable markdown references

If your MCP client does not yet expose prompts/resources in the UI, keep using the normal tool flow (`tools/list`, `health_check`, bootstrap status) until the client adds that surface.

### Claude Desktop

Tools are auto-discovered from the Claude Desktop config. Use them naturally in conversation:

```
Search the index for security guidelines
```

### Setup Wizard

Generate config for any target client with the setup wizard. It shows every file and change first and writes only after you choose Apply and confirm (interactive) or pass `--write` (non-interactive). Full prompt-by-prompt guide: [interactive_setup_walkthrough.md](interactive_setup_walkthrough.md).

```bash
# Global install (recommended)
npm install -g @jagilber-org/index-server
index-server --setup

# Or one-shot via npx (no clone required)
npx -y @jagilber-org/index-server@latest --setup

# Via npm script (from repo)
npm run setup

# Direct
node scripts/build/setup-wizard.mjs

# Non-interactive plan (writes nothing), then apply
node scripts/build/setup-wizard.mjs --non-interactive --target copilot,claude-code,claude-desktop,codex --root C:/index-data
node scripts/build/setup-wizard.mjs --non-interactive --target copilot,claude-code,claude-desktop,codex --root C:/index-data --write

# Move an existing VS Code Local (.vscode/mcp.json) entry to .mcp.json
node scripts/build/setup-wizard.mjs --non-interactive --migrate-legacy --write

# Via the server entry point
node dist/server/index-server.js --setup
```

Re-running setup keeps an existing install's catalog and database: the wizard asks the server's own decision code where the entries are, never adds `INDEX_SERVER_SQLITE_PATH` or another storage key that would point the entry somewhere else, and shows the catalog with its entry count in the plan. The plan lists every key it adds, changes or removes for every client file, from the same entry it writes. `--root` refuses the home folder, a drive root, a repository, a system folder and a folder that holds other files; from a global npm install without `--root` the data goes to your user folder, never into `node_modules`. A client file that cannot be parsed is reported by line and column, without its content, and the run exits 1 without writing.

A shared MCP configuration backend is used by both `--setup` and the non-interactive CLI. The shared path structurally edits existing config files, preserves JSONC comments, validates the result, writes a manifest-backed backup before mutations, and supports restore.

### Secrets and workspace files

A workspace file (`.mcp.json`, `.github/mcp.json`, `.codex/config.toml`) lives in a project folder, and teams commonly commit it. GitHub's own guidance for project-level MCP configuration is not to commit credentials in it. index-server applies one rule to every path that writes such a file: setup, `--migrate-legacy` and `--mcp-upsert`.

- **What counts as a secret.** An `env` or `headers` value whose name contains `key`, `token`, `secret`, `password`, `passwd`, `pwd`, `auth` or `credential`, and a value after a flag such as `--api-key` or `-p`. These are the names the plan already masks as `<set>`. A value made only of environment references, such as `${INDEX_SERVER_ADMIN_API_KEY}` or `Bearer ${TOKEN}`, is not a literal secret. Values are never printed.
- **The plan** names each such key and says that the file is commonly committed.
- **Apply** does not write it. The wizard exits 1 before it writes anything, not even `.env`; `--migrate-legacy` skips that entry and keeps the legacy one; `--mcp-upsert` exits 2. The message names the file, the keys and the options:
  1. use the user scope (`--scope user`, or `--target copilot-cli` / `--target codex`), which keeps the value in your profile, outside the checkout;
  2. reference an environment variable instead of the value: `${NAME}` in `.mcp.json` (documented by VS Code, Claude Code and Copilot CLI). For a migration, change the value in `.vscode/mcp.json` to `${env:NAME}` and migrate again; it is written as `${NAME}`. For `.codex/config.toml`, leave the key out of `env` and list its name in `env_vars`, which Codex forwards from your environment;
  3. add `--allow-workspace-secrets` to write it anyway (interactive: answer Yes to the question, default No), and keep the file out of source control.
- **An entry already identical in the file** is not a write, so a re-run that changes nothing passes.

**Backups.** Every write and remove backs the file up first. For a workspace file the backup goes under the state root, in `<state root>/backups/mcp-config/<folder>-<file>-<hash>/` (state root: `INDEX_SERVER_STATE_ROOT`, default `%LOCALAPPDATA%\index-server` on Windows, `~/.local/state/index-server` elsewhere), owner-only, with its own `manifest.json`. Nothing is written beside the file, so no copy of the file lands in the checkout. That covers the uninstall wizard and `--remove-legacy` too: the backup of a removed entry, secret included, is outside the working tree. `--mcp-restore` finds these backups and the in-tree `.mcp-backups/` ones made before 1.50.0. User files (`~/.copilot/mcp-config.json`, `~/.claude.json`, `~/.codex/config.toml`, Claude Desktop's file) keep their backups beside them, in `.mcp-backups/` plus up to three `<file>.backup.<timestamp>` copies, as before: they are already in your profile, not in a checkout. A backup keeps the file's extension (`config.toml.<timestamp>.toml`); older `config.toml.<timestamp>.json` backups still restore.

Non-interactive MCP config commands:

```bash
node dist/server/index-server.js --mcp-list --target copilot-cli-workspace --json
node dist/server/index-server.js --mcp-get --target copilot-cli-workspace --name index-server --json
node dist/server/index-server.js --mcp-upsert --target copilot-cli-workspace --name index-server --from-profile default --json
node dist/server/index-server.js --mcp-remove --target copilot-cli-workspace --name index-server --json
node dist/server/index-server.js --mcp-restore --target copilot-cli-workspace --json
node dist/server/index-server.js --mcp-validate --target copilot-cli-workspace --json
node dist/server/index-server.js --mcp-precedence --cwd . --json
```

Shared options:

| Option | Values |
| --- | --- |
| `--target` | `copilot-cli` (user file), `copilot-cli-workspace` (`.mcp.json`), `copilot-cli-github` (`.github/mcp.json`), `claude` (Claude Desktop), `claude-code` (`~/.claude.json`), `codex` (`$CODEX_HOME/config.toml`), `codex-project` (`.codex/config.toml`), `vscode` (legacy Local harness: list, get, validate, remove and restore only; `--mcp-upsert` exits 2). Default: `copilot-cli-workspace`, or `copilot-cli` with `--scope global` |
| `--scope` | `repo` (default), `global`: picks the default target, and the VS Code Local file to read |
| `--name` | MCP server entry name, default `index-server` |
| `--from-profile` | `default`, `enhanced`, `experimental` |
| `--env` | repeatable `INDEX_SERVER_KEY=value` override |
| `--backup` | explicit backup path for `--mcp-restore` |
| `--cwd` | working directory for `--mcp-precedence`, default the current directory; must be an existing directory, else exit 2 |
| `--dry-run` | validate and report without writing |
| `--allow-workspace-secrets` | let `--mcp-upsert` write a literal secret into a workspace file; see [Secrets and workspace files](#secrets-and-workspace-files) |
| `--json` | emit a machine-readable result to stdout |

## 🚀 Quick Start Configurations

> **Note:** The examples below use the `mcpServers` format, which GitHub Copilot (CLI and VS Code), Claude Code and Claude Desktop all read. Run `index-server --setup` (after `npm install -g @jagilber-org/index-server`) to generate an entry for your client.
>
> **Best practice:** keep `INDEX_SERVER_DIR` in a stable data folder outside MCP client config paths and application install folders so backups and reinstalls do not disturb your catalog.

### Recommended: High-Security Read-Only Production

**Use Case**: Enterprise environments that require an explicit read-only runtime, shared access without direct writes, or stricter separation between production readers and trusted mutation workflows

```json
{
  "mcpServers": {
    "mcp-index-production": {
      "command": "node",
      "args": [
        "<user-data-dir>/index-server/dist/server/index-server.js"
      ],
      "transport": "stdio",
      "cwd": "<user-data-dir>/index-server",
      "env": {
        "INDEX_SERVER_DIR": "<user-data-dir>/index-server/instructions",
        "INDEX_SERVER_MUTATION": "0",
        "INDEX_SERVER_VERBOSE_LOGGING": "0"
      }
    }
  }
}
```

Use this profile when production must remain explicitly read-only. Governed production deployments that need trusted write flows can leave mutation enabled by default and rely on bootstrap gating, admin controls, and operator policy instead.

### Development: Full Mutation Access

**Use Case**: Local development, testing, content management

```json
{
  "mcpServers": {
    "mcp-index-development": {
      "command": "node", 
      "args": [
        "<root>/index-server/dist/server/index-server.js",
        "--dashboard"
      ],
      "transport": "stdio",
      "cwd": "<root>/index-server",
      "env": {
        "INDEX_SERVER_DIR": "<root>/index-server/instructions",
        "INDEX_SERVER_VERBOSE_LOGGING": "1",
        "INDEX_SERVER_LOG_MUTATION": "1"
      }
    }
  }
}
```

### Enterprise: External Data Directory

**Use Case**: Enterprise deployment with separated data and code

```json
{
  "mcpServers": {
    "mcp-index-enterprise": {
      "command": "node",
      "args": [
        "C:/Program Files/Server-Index/dist/server/index-server.js"
      ],
      "transport": "stdio", 
      "cwd": "C:/Program Files/Server-Index",
      "env": {
        "INDEX_SERVER_DIR": "D:/MCPData/instructions",
        "INDEX_SERVER_VERBOSE_LOGGING": "0",
        "USAGE_ANALYTICS_DIR": "D:/MCPData/analytics"
      }
    }
  }
}
```

## Environment Variables Reference

### Core Configuration

| Variable | Type | Default | Description | Security Impact |
|----------|------|---------|-------------|-----------------|
| `INDEX_SERVER_DIR` | Path | `./instructions` | Directory containing instruction JSON files | **HIGH** - Controls data access |
| `INDEX_SERVER_MUTATION` | Boolean | `true` | Write operations are enabled by default; set `0` for read-only | **CRITICAL** - Enables data modification |
| `INDEX_SERVER_CACHE_MODE` | String | `normal` | Index caching mode: `normal`, `memoize`, `memoize+hash`, `reload`, `reload+memo` | Low |
| `INDEX_SERVER_WORKSPACE` | String | - | Workspace identifier for Index operations | Low |
| `INDEX_SERVER_MODE` | String | `standalone` | Server mode: `standalone`, `leader`, `follower`, `auto` | Medium |
| `INDEX_SERVER_VALIDATION_MODE` | String | `zod` | Validation engine: `zod` or `ajv` | Low |

### Dashboard

| Variable | Type | Default | Description | Security Impact |
|----------|------|---------|-------------|-----------------|
| `INDEX_SERVER_DASHBOARD` | Boolean | `true` (every profile) | Enable admin dashboard; `0` turns it off | Medium |
| `INDEX_SERVER_DASHBOARD_PORT` | Number | `8787` | Dashboard HTTP port | Low |
| `INDEX_SERVER_DASHBOARD_HOST` | String | `127.0.0.1` | Dashboard bind address | **HIGH** - Network exposure |
| `INDEX_SERVER_DASHBOARD_TLS` | Boolean | `false` | Enable TLS for dashboard | **HIGH** - Transport security |
| `INDEX_SERVER_DASHBOARD_TLS_CERT` | Path | - | TLS certificate file | **HIGH** |
| `INDEX_SERVER_DASHBOARD_TLS_KEY` | Path | - | TLS private key file | **CRITICAL** |
| `INDEX_SERVER_AUTH_KEY` | String | - | **Not enforced.** Nothing reads it; it does not protect anything. Use `INDEX_SERVER_ADMIN_API_KEY` | None |
| `INDEX_SERVER_ADMIN_API_KEY` | String | - | Admin API key for dashboard | **CRITICAL** |

### Logging & Diagnostics

| Variable | Type | Default | Description | Performance Impact |
|----------|------|---------|-------------|-------------------|
| `INDEX_SERVER_LOG_LEVEL` | String | `info` | Log level: error, warn, info, debug, trace | Low |
| `INDEX_SERVER_VERBOSE_LOGGING` | Boolean | `false` | Enable detailed logging to stderr | Low |
| `INDEX_SERVER_LOG_MUTATION` | Boolean | `false` | Log only mutation operations | Low |
| `INDEX_SERVER_LOG_DIAG` | Boolean | `false` | Enable diagnostic startup logging | None |
| `INDEX_SERVER_LOG_JSON` | Boolean | `false` | Output structured JSON logs instead of text | None |
| `INDEX_SERVER_LOG_FILE` | Path | `1` (every profile) | File logging: `1` writes `<state root>/logs/mcp-server.log`, a path logs there, an empty value turns it off (`0` is read as a file name) | Low |
| `INDEX_SERVER_DEBUG` | Boolean | `false` | Enable debug mode (sets log level to debug) | Medium |

### Performance & Behavior

| Variable | Type | Default | Description | Use Case |
|----------|------|---------|-------------|----------|
| `INDEX_SERVER_ALWAYS_RELOAD` | Boolean | `false` | Disable caching, reload on every request | Development/Testing |
| `INDEX_SERVER_MEMOIZE` | Boolean | `false` | Enable memoized Index caching | Production optimization |
| `INDEX_SERVER_BODY_WARN_LENGTH` | Number | `50000` | Warn/truncate threshold for instruction body length | Content limits |
| `INDEX_SERVER_SEMANTIC_ENABLED` | Boolean | `false` | Enable semantic search with embeddings | Feature toggle |
| `INDEX_SERVER_SQLITE_VEC_ENABLED` | Boolean | `true` when `backend=sqlite`, `false` otherwise | Enable sqlite-vec vector embedding storage (requires SQLite backend, Node.js ≥ 22.13.0). Auto-enabled for sqlite backend; set `0` to opt out. Falls back to JSON if native extension fails. | Feature toggle |
| `INDEX_SERVER_SQLITE_VEC_PATH` | Path | `<state root>/data/embeddings.db` | Path to the sqlite-vec embeddings database (not the extension binary, which the `sqlite-vec` package locates). Relative paths resolve against the state root | Deployment |
| `GOV_HASH_TRAILING_NEWLINE` | Boolean | `false` | Hash compatibility mode | Legacy Compatibility |

### Backup & Recovery

| Variable | Type | Default | Description | Use Case |
|----------|------|---------|-------------|----------|
| `INDEX_SERVER_AUTO_BACKUP` | Boolean | `true` | Enable periodic Index backups | Data protection |
| `INDEX_SERVER_AUTO_BACKUP_INTERVAL_MS` | Number | `3600000` | Backup interval (ms) | Frequency tuning |
| `INDEX_SERVER_AUTO_BACKUP_MAX_COUNT` | Number | `10` | Max backup snapshots retained | Storage management |
| `INDEX_SERVER_AUTO_BACKUP_EMBEDDINGS_MAX_COUNT` | Number | `2` | Retained sqlite auto-backups that keep their `embeddings.db` snapshot | Storage management |
| `INDEX_SERVER_BACKUPS_DIR` | Path | `<INDEX_SERVER_DIR>/../backups` | Backup storage directory (derived from the instruction directory when unset) | Deployment |

### Analytics & Usage Tracking

| Variable | Type | Default | Description | Privacy Impact |
|----------|------|---------|-------------|----------------|
| `INDEX_SERVER_AUTO_USAGE_TRACK` | Boolean | `true` | Auto-track retrievals: returned `get` entry + top-3 search/query results + explicit-id export. Inert when usage tracking is opted out. | Medium |
| `INDEX_SERVER_FEATURES` | String | `"usage"` | Enable feature flags (e.g., "usage"). `usage` is on by default for every profile. | Medium - Usage tracking |
| `INDEX_SERVER_USAGE_ENABLED` | Boolean | `true` | Dedicated usage-tracking switch; set `0` to opt out. Takes precedence over `INDEX_SERVER_FEATURES`. | Medium - Usage tracking |
| `USAGE_ANALYTICS_DIR` | Path | `./data` | Directory for usage analytics storage | Medium - Analytics data |

## 🛡️ Security Configurations

### High Security (Government/Finance)

```json
{
  "mcpServers": {
    "mcp-index-secure": {
      "command": "node",
      "args": [
        "<user-data-dir>/index-server/dist/server/index-server.js"
      ],
      "transport": "stdio",
      "cwd": "<user-data-dir>/index-server",
      "env": {
        "INDEX_SERVER_DIR": "<user-data-dir>/index-server/instructions",
        "INDEX_SERVER_MUTATION": "0",
        "INDEX_SERVER_VERBOSE_LOGGING": "0",
        "INDEX_SERVER_LOG_MUTATION": "0"
      }
    }
  }
}
```

### Medium Security (Corporate)

```json
{
  "mcpServers": {
    "mcp-index-corporate": {
      "command": "node",
      "args": [
        "C:/CorporateApps/MCP-Index/dist/server/index-server.js"
      ],
      "transport": "stdio",
      "cwd": "C:/CorporateApps/MCP-Index",
      "env": {
        "INDEX_SERVER_DIR": "C:/CorporateData/MCP/instructions",
        "INDEX_SERVER_VERBOSE_LOGGING": "0",
        "INDEX_SERVER_LOG_MUTATION": "1"
      }
    }
  }
}
```

## 🚀 Performance Optimized Configurations

### High Performance (Large Datasets)

```json
{
  "mcpServers": {
    "mcp-index-performance": {
      "command": "node",
      "args": [
        "C:/index-server/dist/server/index-server.js",
        "--max-old-space-size=2048"
      ],
      "transport": "stdio",
      "cwd": "C:/index-server",
      "env": {
        "INDEX_SERVER_DIR": "E:/FastSSD/mcp-instructions",
        "INDEX_SERVER_VERBOSE_LOGGING": "0",
        "NODE_OPTIONS": "--max-old-space-size=2048"
      }
    }
  }
}
```

## 🔍 Development & Testing Configurations

> 🧩 Multi‑Process / Multi‑Worker Requirement
>
> When you run more than one instance of the index server (parallel test runners, editor + background job, clustered PM2/containers, or any sidecar mutation process), you MUST ensure every process sees the latest on‑disk instruction state immediately. The in‑process cache is intentionally lightweight and only invalidated on detected mtime/signature changes inside a single process. Cross‑process visibility is therefore guaranteed ONLY if you either:
>
> 1. Set `INDEX_SERVER_ALWAYS_RELOAD=1` (strongest consistency: disables caching, forces fresh disk read each operation), or
> 2. Constrain all writes to a single authoritative process and route reads there (harder operationally), or
> 3. Implement an external invalidation signal (e.g., file watcher broadcast) – not yet bundled here.
>
> For most multi‑process/editor scenarios, set `INDEX_SERVER_ALWAYS_RELOAD=1` in the `env` block of your `mcp.json` until a coordinated cache invalidation layer is introduced. This flag converts the server into a stateless read‑through layer and prevents phantom stale reads that can otherwise appear momentarily under concurrent mutation.


### Full Debug Mode

```json
{
  "mcpServers": {
    "mcp-index-debug": {
      "command": "node",
      "args": [
        "./dist/server/index-server.js",
        "--dashboard",
        "--dashboard-port=9000"
      ],
      "transport": "stdio",
      "cwd": "./",
      "env": {
        "INDEX_SERVER_DIR": "./instructions",
        "INDEX_SERVER_VERBOSE_LOGGING": "1",
        "INDEX_SERVER_LOG_MUTATION": "1",
        "INDEX_SERVER_LOG_DIAG": "1",
        "INDEX_SERVER_LOG_FILE": "./logs/mcp-server.log",
        "INDEX_SERVER_ALWAYS_RELOAD": "1"
      }
    }
  }
}
```

### Testing & CI/CD

```json
{
  "mcpServers": {
    "mcp-index-testing": {
      "command": "node",
      "args": [
        "dist/server/index-server.js"
      ],
      "transport": "stdio",
      "env": {
        "INDEX_SERVER_DIR": "./test-instructions",
        "INDEX_SERVER_VERBOSE_LOGGING": "1"
      }
    }
  }
}
```

## 🌍 Multi-Environment Setup

### Global Configuration with Multiple Servers

```json
{
  "mcpServers": {
    "mcp-index-production": {
      "command": "node",
      "args": ["C:/mcp/production/dist/server/index-server.js"],
      "transport": "stdio",
      "cwd": "C:/mcp/production",
      "env": {
        "INDEX_SERVER_DIR": "C:/mcp/data/production/instructions"
      }
    },
    
    "mcp-index-staging": {
      "command": "node", 
      "args": ["C:/mcp/staging/dist/server/index-server.js"],
      "transport": "stdio",
      "cwd": "C:/mcp/staging",
      "env": {
        "INDEX_SERVER_DIR": "C:/mcp/data/staging/instructions",
        "INDEX_SERVER_LOG_MUTATION": "1"
      }
    },
    
    "mcp-index-development": {
      "command": "node",
      "args": ["./dist/server/index-server.js", "--dashboard"],
      "transport": "stdio",
      "cwd": "./",
      "env": {
        "INDEX_SERVER_DIR": "./instructions",
        "INDEX_SERVER_VERBOSE_LOGGING": "1"
      }
    }
  }
}
```

## 🚨 Troubleshooting Guide

### Common Issues & Solutions

| Issue | Symptom | Solution |
|-------|---------|----------|
| **Server won't start** | No response to MCP calls | Check `npm run build` completed successfully |
| **Permission denied** | File access errors | Verify `INDEX_SERVER_DIR` permissions |
| **Mutation disabled** | Add/update operations fail | Remove `INDEX_SERVER_MUTATION=0` or set it to `1` |
| **Dashboard not accessible** | Dashboard URL not working | Check `--dashboard` flag and port availability |
| **High memory usage** | Performance degradation | Set `NODE_OPTIONS=--max-old-space-size=2048` |

### Diagnostic Commands

```bash
# Check that a client file starts the server: initialize + health_check
index-server --setup --non-interactive --target copilot --root <data-dir> --write --verify

# Validate a client file
node dist/server/index-server.js --mcp-validate --target copilot-cli --json

# Test with verbose logging
INDEX_SERVER_VERBOSE_LOGGING=1 node dist/server/index-server.js

# Validate configuration
node dist/server/index-server.js --help
```

### Log Analysis

**Startup Success Indicators:**

```text
[server] Ready (version=1.0.4)
[server] Instructions loaded: 42 entries
[server] Dashboard: http://localhost:3000
```

**Common Error Patterns:**

```text
Error: ENOENT: no such file or directory, scandir 'instructions'
Error: Mutations are disabled: this server was started with INDEX_SERVER_MUTATION=0 (explicit read-only runtime). index_add is refused, and so is every other write path including index_dispatch. Restart the server without INDEX_SERVER_MUTATION=0 to re-enable writes.
```

## 📊 Performance Monitoring

### Recommended Monitoring Configuration

```json
{
  "mcpServers": {
    "mcp-index-monitored": {
      "command": "node",
      "args": [
        "dist/server/index-server.js",
        "--dashboard"
      ],
      "transport": "stdio",
      "env": {
        "INDEX_SERVER_DIR": "/data/instructions",
        "INDEX_SERVER_FEATURES": "usage",
        "NODE_OPTIONS": "--enable-source-maps"
      }
    }
  }
}
```

### Key Metrics to Monitor

- **Response Time**: P95 < 120ms for read operations
- **Memory Usage**: < 512MB under normal load
- **Error Rate**: < 1% of requests
- **Instruction Count**: Track Index growth
- **Usage Patterns**: Most accessed instructions

## 🔐 Security Best Practices

### 1. **Principle of Least Privilege**

- Use read-only configuration by default
- Enable mutation only when necessary
- Separate data directories from application code

### 2. **Environment Isolation**

- Use different configurations for dev/staging/prod
- Separate instruction directories by environment
- Never share mutation-enabled configs across environments

### 3. **Audit & Compliance**

- Enable mutation logging in production
- Regular backup of instruction directories
- Monitor file system permissions

### 4. **Network Security**

- Dashboard bound to localhost by default
- Use `--dashboard-host` carefully in production
- Consider firewall rules for dashboard access

## 📚 Advanced Configuration

### Custom Instruction Validation

```json
{
  "mcpServers": {
    "mcp-index-custom": {
      "command": "node",
      "args": ["dist/server/index-server.js"],
      "transport": "stdio",
      "env": {
        "INDEX_SERVER_DIR": "./custom-instructions",
        "CUSTOM_SCHEMA_PATH": "./custom-schemas",
        "VALIDATION_STRICT": "1"
      }
    }
  }
}
```

### Integration with CI/CD

```yaml
# GitHub Actions example
- name: Test Index
  env:
    INDEX_SERVER_DIR: "./test-data/instructions"
    INDEX_SERVER_VERBOSE_LOGGING: "1"
  run: |
    npm run build
    npm run test
    node scripts/build/setup-wizard.mjs --non-interactive --target copilot --scope workspace --workspace ./test-data --root ./test-data --no-deploy --write --verify
```

## 📝 Configuration Validation

### Validation Checklist

- [ ] **Path Validation**: All paths are absolute and accessible
- [ ] **Permission Check**: Write permissions for mutation-enabled configs
- [ ] **Security Review**: Mutation only enabled where necessary
- [ ] **Environment Separation**: Different configs for different environments
- [ ] **Monitoring Setup**: Logging and analytics configured appropriately
- [ ] **Backup Strategy**: Data directories included in backup plans

### Automated Validation Script

```powershell
# Validate MCP configuration
function Test-MCPConfig {
    param($ConfigPath)
    
    $config = Get-Content $ConfigPath | ConvertFrom-Json
    
    foreach ($server in $config.mcpServers.PSObject.Properties) {
        $serverConfig = $server.Value
        
        # Check required fields
        if (-not $serverConfig.command) { 
            Write-Error "Missing command for $($server.Name)" 
        }
        
        # Validate paths
        if ($serverConfig.env.INDEX_SERVER_DIR) {
            if (-not (Test-Path $serverConfig.env.INDEX_SERVER_DIR)) {
                Write-Warning "Instructions directory not found: $($serverConfig.env.INDEX_SERVER_DIR)"
            }
        }
        
        # Security check
        if ($serverConfig.env.INDEX_SERVER_MUTATION -eq "0") {
            Write-Warning "Read-only override enabled for $($server.Name)"
        }
    }
}
```

---

## 📞 Support & Resources

- **Documentation index**: [docs_index.md](./docs_index.md)
- **API Reference**: [tools.md](./tools.md)
- **Architecture**: [architecture.md](./architecture.md)
- **Security**: [SECURITY.md](../SECURITY.md)

**Need Help?**

- Create GitHub issue with `[configuration]` label
- Include your mcp.json (redact sensitive paths)
- Provide error logs with timestamps

---

*This configuration guide ensures proper deployment of the index with security, performance, and maintainability considerations.*
