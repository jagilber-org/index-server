/** The setup wizard's --help text (scripts/build/setup-wizard.mjs). */
export const SETUP_HELP = `Usage: setup-wizard.mjs [options]

Interactive mode (needs a terminal):
  npx @jagilber-org/index-server --setup
  npm run setup
  node scripts/build/setup-wizard.mjs

  Choose clients and scope, review every file and change, then pick
  Plan only (the default), Apply (asks to confirm), Back or Cancel.
  Cancel, Ctrl+C or end of input write nothing.

Non-interactive mode (prints the plan; writes only with --write):
  node scripts/build/setup-wizard.mjs --non-interactive [options]
    --target <list>       Comma-separated clients (default: copilot):
                            copilot         GitHub Copilot: Copilot CLI and Copilot in VS Code
                            claude-code     Claude Code
                            claude-desktop  Claude Desktop (user scope only)
                            codex           OpenAI Codex
                          Aliases: copilot-cli = copilot, claude = claude-desktop.
                          vscode is not accepted: VS Code removes the Local harness
                          in February 2027 (see --migrate-legacy).
    --scope <s>           user | workspace (default: user; global/repo also accepted)
                            user       ~/.copilot/mcp-config.json ($COPILOT_HOME), ~/.claude.json
                                       ($CLAUDE_CONFIG_DIR), ~/.codex/config.toml ($CODEX_HOME)
                            workspace  <workspace>/.mcp.json, <workspace>/.codex/config.toml
    --workspace <dir>     Folder for workspace files and for finding .vscode/mcp.json.
                          Default: INDEX_SERVER_MCP_CONFIG_ROOT, else the current directory.
    --write               Apply: write the files (each existing file is backed up first).
                          Without it nothing is written. Alias: --apply
    --storage <backend>   sqlite | json. Default: an existing install keeps its backend;
                          a new install gets sqlite.
    --semantic            Enable semantic search (downloads the ~90 MB MiniLM model on first use)
    --no-semantic         Disable semantic search
    --backup-dir <dir>    Custom backups directory
    --root <dir>          Base directory for all data paths. Default: the existing
                          install's (the folder above its INDEX_SERVER_DIR), else
                          the platform user folder when run through npx or from a
                          global npm install (never inside node_modules). Refused:
                          the home folder, a drive root, a repository, a system
                          folder, or a folder that holds other files.
    --port <n>            Dashboard port (default: 8787)
    --host <addr>         Dashboard host (default: 127.0.0.1)
    --tls                 Enable TLS dashboard settings in generated config
    --mutation            Enable write operations
    --log-level <lvl>     Log level: error|warn|info|debug|trace
    --generate-certs      Generate self-signed TLS certificates
    --server-name <n>     MCP server name (default: index-server)
    --profile <name>      Legacy: default | enhanced | experimental. enhanced and
                          experimental also turn on TLS; prefer the explicit flags.
    --no-preview          Do not print the generated entries
    --no-deploy           Skip runtime deployment to target root
    --verify              After writing config, spawn the resolved server
                          entry-point, perform the MCP initialize handshake,
                          and call the health_check tool. Exits non-zero with
                          an actionable error (entry path, exit code, stderr
                          tail) if any step fails.
    --no-verify           Explicitly disable post-setup verification (default)

Moving from the VS Code Local harness (.vscode/mcp.json, the profile mcp.json):
    --migrate-legacy      Convert the index-server entry to the native Copilot file:
                          .vscode/mcp.json -> <workspace>/.mcp.json,
                          profile mcp.json -> $COPILOT_HOME/mcp-config.json.
                          Prints the plan; add --write to apply. Other servers in
                          both files are left alone; fields that cannot be carried
                          over are listed, and block the move when it would not
                          launch or would lose a restriction. Secret values are
                          never printed.
    --replace             Accept changes to an existing index-server entry that this
                          run was not asked to make (a different launch command, or
                          a Codex value that cannot be carried over). The plan lists
                          each one. With --migrate-legacy: replace a different
                          index-server entry already in the native file.

Re-running setup keeps what you set in an existing entry: its tool list, enabled
state, timeouts and every env value except those your flags set this run. It
never changes which catalog or database an existing install uses unless you ask
for a different --root or --storage; the plan names the catalog and its entry
count. The plan lists every key that is added, changed or removed (secrets
masked). A client file that cannot be read is reported and nothing is written.
    --remove-legacy       With --write: remove the index-server entry from the
                          VS Code Local file(s) after the native one is written.
                          A backup is kept. Never done without this flag.

Workspace files (.mcp.json, .codex/config.toml) are often committed:
    --allow-workspace-secrets
                          Write an env or header value that looks like a secret
                          (a name with key, token, secret, password, auth or
                          credential) into a workspace file anyway. Without it,
                          the plan names each such key and apply exits 1 without
                          writing. Instead: use --scope user, or reference an
                          environment variable (\${NAME} in .mcp.json). Backups of
                          workspace files go under the state root's
                          backups/mcp-config folder, never into the checkout.

Exit codes: 0 done (or plan printed), 1 failed, 2 bad option or no terminal, 130 cancelled.`;
