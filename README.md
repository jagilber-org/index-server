# Index Server

**A shared, versioned knowledge base that AI agents search and add to over the [Model Context Protocol (MCP)](https://modelcontextprotocol.io).**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![npm version](https://img.shields.io/npm/v/@jagilber-org/index-server)](https://www.npmjs.com/package/@jagilber-org/index-server)
[![Node.js Version](https://img.shields.io/badge/node-%5E22.22.2%20%7C%7C%20%5E24.15.0%20%7C%7C%20%3E%3D26-brightgreen)](package.json)
[![codecov](https://codecov.io/gh/jagilber-org/index-server/graph/badge.svg)](https://codecov.io/gh/jagilber-org/index-server)

## What it is, and why you would use it

An AI coding agent starts every session knowing nothing about what your team
learned last week: which build flag breaks CI, which API fails silently, how a
deployment is really done. Index Server gives agents a place to keep that
knowledge between sessions and across repositories.

- Agents **search** it before they start a task, and **read** the entries that match.
- When they learn something worth keeping, they **add** it, or update an existing entry.
- Every entry has an owner, a version and a change log, and earlier versions are kept,
  so you can see what changed and restore it.

It runs locally as an MCP server that your client (Claude Code, GitHub Copilot
in VS Code or the Copilot CLI, Claude Desktop, or any other MCP client) starts for
you. It
stores its catalog on your disk, makes no telemetry calls, and includes an
optional local dashboard for browsing and maintaining the catalog.

## How agents use it

```text
task arrives ──► index_search "what am I about to do"   (first, like a cache)
                    │
                    ▼
              index_dispatch get <id>  ──► apply the guidance
              (the top few hits, not only the first)
                    │
                    ▼
              usage_track <id> helpful | applied | outdated
                    │
learned something new and reusable? ──► index_dispatch add / patch
```

See the [agent learning loop example](docs/examples/agent_learning_loop/README.md)
for a complete agent configuration that follows this loop.

## Quick start

**1. Install Node.js** 22.22.2 or later on 22.x, 24.15.0 or later on 24.x, or 26
and newer (`engines`: `^22.22.2 || ^24.15.0 || >=26`). Download it from
[nodejs.org](https://nodejs.org/), or on Windows:

```powershell
winget install OpenJS.NodeJS.LTS
```

**2. Run the setup wizard.** It asks a few questions (storage, semantic search,
dashboard, data folder) and writes the MCP configuration for the clients you
choose:

```bash
npx -y @jagilber-org/index-server@latest --setup
```

> **Linux x64:** prefix the command with `ONNXRUNTIME_NODE_INSTALL_CUDA=skip`.
> Without it, installing `onnxruntime-node` (an embeddings dependency) also
> downloads its CUDA binaries, about 215 MiB, from a GitHub release. Index Server
> does not need them unless you set `INDEX_SERVER_SEMANTIC_DEVICE=cuda`, and when
> that download has failed in the past, `npx` exited 1 with no message. Windows
> and macOS are unaffected.

**3. Restart your MCP client and ask your agent** something like
*"use index-server's health_check"*, then *"search index-server for
onboarding"*. The dashboard is at `http://127.0.0.1:8787` (the port moves up if
8787 is busy).

New installs store the catalog in SQLite. Existing JSON catalogs stay on JSON.

### Or configure your client by hand

**One project file for Claude Code and GitHub Copilot.** Put this in `.mcp.json`
at the root of a project. Claude Code, the VS Code Copilot harness and the Copilot
CLI all read it. Claude Code ignores the `tools` field, and asks you to approve a
project's servers the first time it starts there.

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

No settings are needed. Every client you run as the same user then shares one
catalog, wherever it starts the server: it lives in your state folder
(`%LOCALAPPDATA%\index-server` on Windows, `$XDG_STATE_HOME/index-server` or
`~/.local/state/index-server` elsewhere). If the folder a client starts the server
in already holds an `instructions/` catalog from an earlier version, the server
keeps using that one, so an existing catalog never moves.

**For every project (user scope):**

- Copilot: add the same entry to `~/.copilot/mcp-config.json`
  (`$COPILOT_HOME/mcp-config.json` when `COPILOT_HOME` is set).
- Claude Code: run

  ```bash
  claude mcp add --transport stdio --scope user index-server -- npx -y @jagilber-org/index-server@latest
  ```

  Claude Code stores user-scope servers in `~/.claude.json`.

> VS Code's older "Local" harness format (`.vscode/mcp.json` or the profile
> `mcp.json`, with a top-level `servers` key) is deprecated, and Microsoft removes
> the Local harness in February 2027. The setup wizard can find old entries and
> move them to the files above.

<details>
<summary>Claude Desktop (<code>claude_desktop_config.json</code>)</summary>

The file is `%APPDATA%\Claude\claude_desktop_config.json` on Windows,
`~/Library/Application Support/Claude/claude_desktop_config.json` on macOS and
`~/.config/Claude/claude_desktop_config.json` on Linux.

```json
{
  "mcpServers": {
    "index-server": {
      "command": "npx",
      "args": ["-y", "@jagilber-org/index-server@latest"]
    }
  }
}
```

</details>

**To keep the catalog somewhere else**, for example in a folder you back up, add
an `env` block to the entry:

```json
"env": { "INDEX_SERVER_DIR": "~/index-data/instructions" }
```

A leading `~` means your home folder; absolute paths such as
`C:/mcp/index-data/instructions` work too. A relative path is resolved against the
folder the client starts the server in, so avoid it. For Claude Code at user
scope, pass it as `-e INDEX_SERVER_DIR=~/index-data/instructions` and keep another
option, such as `--transport stdio`, between that pair and the server name: the CLI
otherwise reads the name as another `KEY=value` pair and refuses it. More patterns:
[MCP Configuration Guide](docs/mcp_configuration.md).

## What is new in 1.50.0

- **Revision history, on by default.** Editing or removing an entry keeps the
  content it replaced. List, compare and restore earlier versions with
  `index_dispatch` or the dashboard's **Revisions** tab. See
  [Revision history](docs/revision_history.md).
- **SQLite is stable and the default for new installs.** Existing JSON catalogs
  stay on JSON.
- **The setup wizard writes native GitHub Copilot configuration**
  (`.mcp.json` and `~/.copilot/mcp-config.json`) and can migrate or remove old
  VS Code Local-harness entries.
- **A smaller default tool list.** A default install lists a few core tools, and
  `index_dispatch` covers the everyday catalog actions (get, add, patch, remove,
  revision history). Set
  `INDEX_SERVER_FLAG_TOOLS_EXTENDED=1` for the full set of dedicated tools.
- **Better keyword search** for natural-language queries, size-based rotation
  of the server and audit logs, and several security fixes (see the Security
  section of the changelog).

The full list is in [CHANGELOG.md](CHANGELOG.md).

## Upgrading from 1.42.x or earlier

> [!WARNING]
> 1.50.0 upgrades the catalog format in place the first time it starts with
> writes enabled. **Older versions cannot read the upgraded catalog, so you cannot
> downgrade except by restoring a backup.**

1. **Stop every index-server process** that uses the catalog. All processes that
   share a catalog must run 1.50.0 or later.
2. **Back up the catalog**: the whole catalog folder (`INDEX_SERVER_DIR`, or the
   `instructions/` folder where your client started the server if you never set
   it), including `.archive/`, and on SQLite the `data/index.db` file.
   1.50.0 also takes a snapshot of the catalog before it upgrades it, and does not
   upgrade if the snapshot cannot be written. Keep your own backup as well: the
   snapshot is on the same disk as the catalog.
3. **Pin the version in your client configuration** (`@jagilber-org/index-server@1.50.0`
   instead of `@latest`), so a future release cannot upgrade the catalog
   before you are ready.
4. If the instructions folder is synced or under version control, exclude the
   new `.revisions/` folder before you start 1.50.0. A catalog folder synced
   between machines should stay on JSON (set `INDEX_SERVER_STORAGE_BACKEND=json`
   on every machine), because a SQLite catalog keeps its entries in a database on
   each machine, not in the folder; see
   [Which backend a catalog uses](docs/configuration.md#which-backend-a-catalog-uses).

Read [Upgrading: revision history is on by default](docs/revision_history.md#upgrading-revision-history-is-on-by-default)
before upgrading a catalog you care about. To remove an old install or stale
copies, see [Upgrading and Uninstalling](docs/quickstart.md#upgrading-and-uninstalling).

## Other ways to run it

**Global install.** For a stable `index-server` command on `PATH`:

```bash
npm install -g @jagilber-org/index-server
index-server --setup
```

The package is also published to GitHub Packages, which requires a per-scope
`.npmrc` and a `GITHUB_TOKEN` with `read:packages`.

**Docker.** For an isolated runtime:

```bash
docker compose up                                   # HTTP dashboard on 127.0.0.1:8787, read-only
docker compose --profile tls up index-server-tls    # HTTPS; put server.crt and server.key in ./certs first
```

The compose file starts the server read-only (`INDEX_SERVER_MUTATION=0`). See the
[Docker Deployment Guide](docs/docker_deployment.md).

**From source.** To change the server or run its tests:

```bash
git clone https://github.com/jagilber-org/index-server.git
cd index-server
npm install
npm run build
npm run setup
```

## Teach your agents

Add instructions like these so agents use the knowledge base without being asked.
Where they go depends on the agent:

| Scope | Claude Code | GitHub Copilot | Other agents |
|---|---|---|---|
| One repository | `CLAUDE.md` at the repository root | `.github/copilot-instructions.md` or `AGENTS.md` | `AGENTS.md` (a cross-agent format; Codex and Copilot read it) |
| Every repository (you only) | `~/.claude/CLAUDE.md` | Copilot CLI: `~/.copilot/copilot-instructions.md` | see the agent's documentation |

A repository can carry `AGENTS.md` for most agents and a `CLAUDE.md` that points
to it, so one copy serves both.

```markdown
## Index Server
- Before a non-trivial task, search index-server first, the way you would check
  a cache: `index_search` with a sentence or 2-5 keywords describing what you
  are about to do.
- Read several results, not only the first: `index_dispatch` action="get" for
  the top 3-5 hits that could apply. The ranking is a word or meaning match,
  not a verdict. If nothing fits, search once more with different words.
- Current repository files win over index entries. Entries are validated
  snapshots, not a mirror of any repository.
- When an entry changed what you did, record it with `usage_track`
  (signal "applied" or "helpful"); flag a wrong one as "outdated".
- After learning something reusable and verified, write it back in the same
  session without being asked: search first, then update the existing entry
  (`index_dispatch` action="patch") or add a new one
  (`index_dispatch` action="add").
```

The [agent learning loop example](docs/examples/agent_learning_loop/README.md)
has a fuller version, and [Content Guidance](docs/content_guidance.md) explains
what belongs in the shared index and what belongs in a repository.

## Optional features

**Semantic search.** Embedding-based search finds entries by meaning rather than
by shared words. Add both variables to the `env` block; the second one lets the
server download the ~90 MB model from Hugging Face once:

```json
"env": {
  "INDEX_SERVER_SEMANTIC_ENABLED": "1",
  "INDEX_SERVER_SEMANTIC_LOCAL_ONLY": "0"
}
```

Without `INDEX_SERVER_SEMANTIC_LOCAL_ONLY=0` the server downloads nothing and
search stays in keyword mode; each search response then says so in its
`semanticFallback` field. After the first download you can set it back to
`1`. See the [Quick Start Guide](docs/quickstart.md#4-enable-semantic-search-optional)
for GPU and offline options.

**HTTPS for the dashboard.** `npx -y @jagilber-org/index-server@latest --init-cert --start`
generates a self-signed certificate under `~/.index-server/certs/` and starts
the dashboard with it. It needs `openssl` on `PATH`; on Windows, Git for Windows
ships one (`winget install --id Git.Git -e --source winget`). See
[`docs/cert_init.md`](docs/cert_init.md).

**More tools.** A default install lists six tools: `index_search`,
`index_dispatch`, `health_check`, `help_overview`, `usage_track` and
`feedback_submit`. `index_dispatch` covers the everyday catalog actions. Set
`INDEX_SERVER_FLAG_TOOLS_EXTENDED=1` to list dedicated tools such as `index_add`,
`promote_from_repo` and the `messaging_*` tools, or
`INDEX_SERVER_FLAG_TOOLS_ADMIN=1` for maintenance and diagnostic tools as well.

**Built-in setup help.** Clients that support MCP prompts and resources can use
the prompts `setup_index_server`, `configure_index_server` and
`verify_index_server`, and the resources `index://guides/quickstart`,
`index://guides/client-config` and `index://guides/verification`.

## Dashboard

The dashboard starts with the server and listens on `127.0.0.1` only. Turn it off
with `INDEX_SERVER_DASHBOARD=0` or `--no-dashboard`.

![Overview](docs/screenshots/panel-overview.png)

| Tab | What it shows |
|-----|---------------|
| **Overview** | Server health, catalog counts, catalog history and activity charts |
| **Configuration** | Runtime settings, overlay editing, lifecycle-hook status |
| **Sessions** | Admin sessions and WebSocket connections |
| **Maintenance** | Backup, restore and repair |
| **Monitoring** | Request metrics, synthetic activity, server log |
| **Instructions** | Browse, search, create and edit entries, with each entry's version history |
| **Revisions** | Revision history across the catalog, retention and restore |
| **Graph** | Relationship graph of the catalog |
| **Embeddings** | 2-D projection of the semantic embeddings |
| **Messaging** | Agent messaging channels (hidden when messaging is off) |
| **Feedback** | Feedback entries submitted by agents |
| **SQLite** | Database backups and status (shown on the SQLite backend) |

See the [Admin Dashboard Guide](docs/dashboard.md). For scripts and CI jobs that
cannot use MCP, `scripts/client/index-server-client.ps1` and
`scripts/client/index-server-client.sh` call the same operations over the
dashboard's REST API; see [tools.md](docs/tools.md#rest-client-scripts-agent-access-without-mcp).

## Security and privacy

- Index Server makes **no telemetry calls**. In normal operation it sends nothing
  to external services. The optional semantic model download and
  operator-configured lifecycle hooks are the exceptions, and both are off by
  default on the default profile.
- The dashboard binds to **localhost only** by default.
- Every change to the catalog is written to an audit log.
- **To make the server read-only, set `INDEX_SERVER_MUTATION=0`.** That is the
  switch that stops writes. `INDEX_SERVER_REFERENCE_MODE=1` also refuses every
  tool that changes the catalog (17 tools, on every route) while still allowing
  usage tracking and feedback.
- **First-write approval is a prompt, not a lock.** On a new catalog that holds
  only its starter entries, the first change is refused until it is approved:
  the agent calls `index_dispatch` with `bootstrapRequest`, gets a one-time token,
  is told to ask you, and confirms with `bootstrapConfirm`. Because the server
  gives the token to the agent, an agent that skips the question can approve the
  write itself. It happens once per catalog; a catalog that holds your own
  entries is never asked. See [First-write confirmation](docs/quickstart.md#first-write-confirmation).
- Optional subsystems can be switched off at startup. For example,
  `INDEX_SERVER_MESSAGING_ENABLED=0` removes the messaging tools and the
  Messaging tab.

See [SECURITY.md](SECURITY.md) for reporting vulnerabilities,
[PRIVACY.md](PRIVACY.md) for what is stored and every outbound connection, and the
[Network Privacy Guide](docs/network_privacy.md) for offline deployment.

## Documentation

| Document | Purpose |
|----------|---------|
| [Quick Start](docs/quickstart.md) | Install, configure a client, verify |
| [GitHub Copilot Setup](docs/copilot_setup.md) | Copilot CLI and VS Code, step by step |
| [Upgrading to 1.50.0](docs/migration.md) | Upgrade from 1.42.x, roll back, move between JSON and SQLite |
| [Use Cases](docs/use_cases.md) | Scenarios for support engineers, development teams and knowledge management |
| [Agent learning loop example](docs/examples/agent_learning_loop/README.md) | A complete agent configuration for the search, apply and learn loop |
| [Content Guidance](docs/content_guidance.md) | What belongs in the shared index and what stays in a repository |
| [MCP Configuration](docs/mcp_configuration.md) | Client configuration for every supported client |
| [Server Configuration](docs/configuration.md) | Environment variables and command-line options |
| [Revision History](docs/revision_history.md) | Upgrading, retention, restore, and erasing history |
| [API Reference](docs/tools.md) | Every MCP tool |
| [Admin Dashboard](docs/dashboard.md) | Dashboard tabs and operations |
| [Lifecycle Hooks](docs/lifecycle_hooks.md) | Running your own commands after catalog changes |
| [Architecture](docs/architecture.md) | How the server is built |
| [Network Privacy](docs/network_privacy.md) | Outbound connections and offline deployment |
| [Documentation Index](docs/docs_index.md) | Every document |

## Development

```bash
npm install          # Install dependencies
npm run build        # Build TypeScript
npm run setup        # Interactive configuration wizard
npm test             # Run the fast default suite
npm run test:slow    # Run heavy integration and performance tests
npm run test:all     # Run the full Vitest suite
npm run typecheck    # Type checking
npm run lint         # Linting
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the workflow, code standards and
testing requirements.

## License

MIT License. See [LICENSE](LICENSE).
