/**
 * Flags that never start the server: `--help` / `-h`, `--version`, and the
 * wizard launchers `--setup` / `--configure` and `--uninstall` / `--remove` /
 * `--clean`. Imported FIRST by
 * index-server.ts, before the log bridge, logger, runtime config or any module
 * with side effects, so these exit without writing anything (#867). Measured on
 * 1.50.0: `--help` created ./instructions with the seed files and a log file
 * before it printed, `--version` was not a flag and started the server, and
 * `--setup` printed JSON log lines and seeded ./instructions before the wizard
 * appeared.
 *
 * Keep this module's imports free of side effects: only node built-ins, the
 * constant table in config/defaultValues and utils/version.
 */
import path from 'path';
import { execFileSync } from 'child_process';
import { DEFAULT_PORTS } from '../config/defaultValues';
import { findPackageVersion } from '../utils/version';

/** The `--help` text. */
export function helpText(): string {
  return `index-server - Model Context Protocol Server

MCP TRANSPORT (Client Communication):
  Primary transport: JSON-RPC 2.0 over stdio (stdin/stdout)
  Purpose: VS Code, Claude, and other MCP clients
  Security: Process-isolated, no network exposure

SETUP:
  --setup                  Launch interactive configuration wizard
  --configure              Alias for --setup
  --uninstall              Launch interactive uninstall / clean wizard
  --remove                 Alias for --uninstall
  --clean                  Alias for --uninstall

MCP CONFIGURATION CRUD:
  --mcp-list               List configured MCP servers for a target
  --mcp-get                Get one configured MCP server entry
  --mcp-upsert             Create or update one MCP server entry
  --mcp-remove             Remove one MCP server entry
  --mcp-restore            Restore the latest MCP config backup, or --backup PATH
  --mcp-validate           Validate one MCP config file
  --mcp-precedence         Copilot CLI: report every file that defines each server
                           and which one wins (read-only; --cwd DIR, default cwd)
  --target TARGET          copilot-cli-workspace (.mcp.json) | copilot-cli
                           (~/.copilot/mcp-config.json) | copilot-cli-github |
                           claude-code | claude (Claude Desktop) | codex |
                           codex-project. Default: copilot-cli-workspace, or
                           copilot-cli with --scope global. vscode (the VS Code
                           Local harness, removed February 2027) is no longer written;
                           move it with --setup --non-interactive --migrate-legacy
  --scope SCOPE            repo | global (default: repo)
  --name NAME              MCP server name (default: index-server)
  --from-profile PROFILE   default | enhanced | experimental
  --env KEY=VALUE          Add or override one INDEX_SERVER_* env value; repeatable
  --storage BACKEND        sqlite | json; same as --env INDEX_SERVER_STORAGE_BACKEND=BACKEND
  --backup PATH            Restore this explicit backup path with --mcp-restore
  --dry-run                Validate and report without writing
  --allow-workspace-secrets
                           Let --mcp-upsert write a literal secret into a workspace
                           file (.mcp.json, .github/mcp.json, .codex/config.toml);
                           refused by default because those files are often committed
  --json                   Emit JSON result to stdout

ADMIN DASHBOARD (on by default, 127.0.0.1 only):
  --dashboard              Enable the admin dashboard (default on; it can edit the
                           catalog unless INDEX_SERVER_MUTATION=0)
  --dashboard-port=PORT    Dashboard port (default 8787)
  --dashboard-host=HOST    Dashboard host (default 127.0.0.1)
  --dashboard-tries=N      Port retry attempts (default 10)
  --no-dashboard           Do not start the dashboard (same as INDEX_SERVER_DASHBOARD=0)
  --dashboard-tls          Enable HTTPS/WSS for dashboard
  --dashboard-tls-cert=PATH  TLS certificate file (PEM)
  --dashboard-tls-key=PATH   TLS private key file (PEM)
  --dashboard-tls-ca=PATH    Optional CA certificate file (PEM)
  Purpose: Local administrator monitoring only

CERTIFICATE BOOTSTRAP (Optional, Self-Signed TLS):
  --init-cert              Generate a self-signed TLS cert+key.
                           Requires openssl on PATH (Windows: C:\\Program Files\\Git\\usr\\bin).
                           See docs/cert_init.md for setup.
                           Exits after generation unless --start is also given.
  --cert-dir PATH          Output directory (default: ~/.index-server/certs)
  --cert-file PATH         Override cert output path (must be under --cert-dir)
  --key-file PATH          Override key output path (must be under --cert-dir)
  --cn NAME                CommonName subject (default: localhost)
  --san LIST               Comma-separated SAN entries (default: DNS:localhost,IP:127.0.0.1)
  --days N                 Validity in days, 1..3650 (default: 365)
  --key-bits N             RSA key size, 2048 or 4096 (default: 2048)
  --force                  Overwrite existing cert/key files
  --print-env[=FMT]        Print INDEX_SERVER_DASHBOARD_TLS_* env lines after generation.
                           FMT = posix | powershell | both | auto (default: auto)
  --start                  After --init-cert, start the server with the generated material
                           (sets --dashboard-tls and feeds the new cert/key automatically)
  See docs/cert_init.md for full reference, examples, and security notes.

ENVIRONMENT VARIABLES:
  INDEX_SERVER_DASHBOARD=0          Do not start the dashboard (default 1, on)
  INDEX_SERVER_DASHBOARD_PORT=PORT  Dashboard port (default 8787)
  INDEX_SERVER_DASHBOARD_HOST=HOST  Dashboard host (default 127.0.0.1)
  INDEX_SERVER_DASHBOARD_TRIES=N    Port retry attempts (default 10)
  INDEX_SERVER_DASHBOARD_TLS=1      Enable HTTPS/WSS for dashboard
  INDEX_SERVER_DASHBOARD_TLS_CERT   TLS certificate file path (PEM)
  INDEX_SERVER_DASHBOARD_TLS_KEY    TLS private key file path (PEM)
  INDEX_SERVER_DASHBOARD_TLS_CA     Optional CA certificate file path (PEM)

  Other environment variables:
  INDEX_SERVER_VERBOSE_LOGGING=1   Verbose RPC/transport logging
  INDEX_SERVER_LOG_DIAG=1           Diagnostic logging
  INDEX_SERVER_MUTATION=0           Force read-only mode (writes enabled by default)
  INDEX_SERVER_IDLE_KEEPALIVE_MS    Keepalive interval (default 30000ms)
  NODE_ENV=development              Use dev ports (dashboard=${DEFAULT_PORTS.DASHBOARD_DEV}, leader=${DEFAULT_PORTS.LEADER_DEV})

STORAGE:
  --storage-export-json <dir>  Export the SQLite catalog to JSON files in <dir> (the way
                               back to JSON), print the settings to switch, and exit

GENERAL:
  -h, --help               Show this help and exit
  --version                Print the version and exit
  (legacy transport removed; SDK only)

IMPORTANT:
- MCP clients connect via stdio only, not HTTP dashboard
- Dashboard is for admin monitoring, not client communication
- All MCP protocol frames output to stdout; logs to stderr
- Command line arguments override environment variables`;
}

/** Print the help on stderr (stdout is reserved for protocol frames) and exit 0. */
export function printHelpAndExit(): never {
  process.stderr.write(helpText() + '\n');
  process.exit(0);
}

/**
 * Run a wizard script with the arguments that follow its trigger flag, then
 * exit with its status.
 */
export function launchWizardAndExit(script: 'setup-wizard.mjs' | 'uninstall-wizard.mjs', argv: readonly string[], triggerIndex: number): never {
  const wizardPath = path.join(__dirname, '..', '..', 'scripts', 'build', script);
  try {
    execFileSync(process.execPath, [wizardPath, ...argv.slice(triggerIndex + 1)], { stdio: 'inherit' });
  } catch (e) {
    process.exit((e as { status?: number }).status ?? 1);
  }
  process.exit(0);
}

const SETUP_FLAGS = new Set(['--setup', '--configure']);
const UNINSTALL_FLAGS = new Set(['--uninstall', '--remove', '--clean']);

/**
 * Handle the flags that never start the server, in argv order: the first one
 * wins, so `--setup --help` passes `--help` to the wizard. Exits the process
 * when one is present; returns otherwise.
 *
 * @param argv - process.argv.slice(2)
 */
export function handleNonServerFlags(argv: readonly string[]): void {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') printHelpAndExit();
    if (a === '--version') {
      process.stdout.write(findPackageVersion(__dirname) + '\n');
      process.exit(0);
    }
    if (SETUP_FLAGS.has(a)) launchWizardAndExit('setup-wizard.mjs', argv, i);
    if (UNINSTALL_FLAGS.has(a)) launchWizardAndExit('uninstall-wizard.mjs', argv, i);
  }
}

handleNonServerFlags(process.argv.slice(2));
