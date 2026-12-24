/**
 * Real-HOME guard for the MCP config adapters (#704).
 *
 * `setupStateIsolation.ts` (#739) redirects index-server's own state, not the
 * MCP client files under the user's home. Those are resolved from
 * `os.homedir()`, `%APPDATA%` and `COPILOT_HOME`, and in the threads pool a
 * `process.env.HOME` override does NOT reach `os.homedir()` (measured: a worker
 * that sets HOME/USERPROFILE still gets the real home). A spec that "isolates"
 * by env alone can therefore write to the real `~/.copilot/mcp-config.json`.
 *
 * The guard snapshots every MCP config surface on the REAL machine (sha256 per
 * file, recursively under `.mcp-backups/`) and diffs it afterwards. It watches
 * config files by name, not whole directories: `~/.copilot` also holds logs and
 * session state that a live Copilot session rewrites every second.
 */
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Captured at import, before any spec can override them.
const ENV_AT_IMPORT = {
  COPILOT_HOME: process.env.COPILOT_HOME,
  APPDATA: process.env.APPDATA,
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  CODEX_HOME: process.env.CODEX_HOME,
};

const BACKUP_DIR = '.mcp-backups';

/**
 * A config file, its legacy `.backup.<ts>` / `.bak` siblings, the adapter's
 * `.<name>.<hex>.tmp` atomic-write files, and the `.mcp-backups/` directory.
 */
function configNamed(...files: string[]): (name: string) => boolean {
  return name => name === BACKUP_DIR || files.some(file => name === file || name.startsWith(`${file}.`) || name.startsWith(`.${file}.`));
}

export interface WatchedDir {
  dir: string;
  match: (name: string) => boolean;
}

/** The MCP config directories of the machine's real user and the repo cwd. */
export interface SurfaceRoots {
  /** Default: the real account's home, via os.userInfo(), not HOME/USERPROFILE. */
  home?: string;
  /** Default: APPDATA as captured at import, else <home>/AppData/Roaming. */
  appData?: string;
}

/**
 * The MCP config directories of the machine's real user and the repo cwd.
 * `roots` exists only so a spec can prove the matchers against a sandbox. The
 * guard itself always runs with the defaults.
 */
export function realConfigSurfaces(cwd: string = process.cwd(), roots: SurfaceRoots = {}): WatchedDir[] {
  const home = roots.home ?? os.userInfo().homedir;
  const appData = roots.appData ?? ENV_AT_IMPORT.APPDATA ?? path.join(home, 'AppData', 'Roaming');
  const userDir = (product: string) => process.platform === 'win32'
    ? path.join(appData, product)
    : process.platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support', product)
      : path.join(home, '.config', product);
  const copilotHomes = new Set([path.join(home, '.copilot')]);
  if (ENV_AT_IMPORT.COPILOT_HOME && !roots.home) copilotHomes.add(path.resolve(ENV_AT_IMPORT.COPILOT_HOME));
  const claudeDirs = new Set([home]);
  if (ENV_AT_IMPORT.CLAUDE_CONFIG_DIR && !roots.home) claudeDirs.add(path.resolve(ENV_AT_IMPORT.CLAUDE_CONFIG_DIR));
  const codexHomes = new Set([path.join(home, '.codex')]);
  if (ENV_AT_IMPORT.CODEX_HOME && !roots.home) codexHomes.add(path.resolve(ENV_AT_IMPORT.CODEX_HOME));
  return [
    // settings.json: the adapters must never write Copilot CLI's disabled state.
    ...[...copilotHomes].map(dir => ({ dir, match: configNamed('mcp-config.json', 'settings.json') })),
    // #872 (kept after the Copilot entry: realHomeGuard.spec reads [0] as Copilot's matcher): Claude Code's user file and Codex's config.
    // Exact names only: Claude Code keeps its own `.claude.json.backup*` files beside it.
    ...[...claudeDirs].map(dir => ({ dir, match: (name: string) => name === '.claude.json' || name === BACKUP_DIR || name.startsWith('..claude.json.') })),
    ...[...codexHomes].map(dir => ({ dir, match: configNamed('config.toml') })),
    { dir: path.join(cwd, '.codex'), match: configNamed('config.toml') },
    { dir: path.join(userDir('Code'), 'User'), match: configNamed('mcp.json') },
    { dir: path.join(userDir('Code - Insiders'), 'User'), match: configNamed('mcp.json') },
    { dir: userDir('Claude'), match: configNamed('claude_desktop_config.json') },
    // Not `mcp.json.generated` here, in the repo checkout only. setupWizard.spec.ts
    // runs the wizard at the package root, which writes its preview to
    // <checkout>/.vscode/mcp.json.generated (gitignored) by design. In a parallel
    // run that write landed inside mcpConfigCrudRoundTrip.spec.ts's snapshot
    // window and tripped this guard. The VS Code user dirs above keep flagging
    // it: a .generated file THERE would be a leak.
    { dir: path.join(cwd, '.vscode'), match: name => name !== 'mcp.json.generated' && configNamed('mcp.json')(name) },
    { dir: cwd, match: configNamed('.mcp.json') },
    { dir: path.join(cwd, '.github'), match: configNamed('mcp.json') },
    { dir: path.join(cwd, '.github', 'copilot'), match: configNamed('settings.json', 'settings.local.json') },
  ];
}

function hashFile(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/**
 * Config files their own app rewrites (Claude Desktop rewrote its
 * claude_desktop_config.json at 14:47 on a day no test touched it). They are
 * compared by content only, so an app's no-op rewrite is not a false trip.
 */
const APP_OWNED = new Set(['mcp-config.json', 'settings.json', 'mcp.json', '.mcp.json', 'claude_desktop_config.json', 'config.toml']);

/**
 * `~/.claude.json` is rewritten by every running Claude Code session (startup
 * counters, project state), so its bytes change while a test runs. Only its MCP
 * definitions are compared: the top-level `mcpServers` and each project's.
 */
function claudeJsonMcpHash(file: string): string {
  for (let attempt = 0; ; attempt++) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { mcpServers?: unknown; projects?: Record<string, { mcpServers?: unknown }> };
      const projects = Object.fromEntries(Object.entries(parsed.projects ?? {}).map(([key, value]) => [key, value?.mcpServers ?? null]));
      return crypto.createHash('sha256').update(JSON.stringify({ mcpServers: parsed.mcpServers ?? null, projects })).digest('hex');
    } catch (error) {
      // A read can land mid-write by Claude Code; a file that stays unparseable is hashed raw.
      if (attempt >= 3) return `unparsed:${hashFile(file)}`;
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
}

function walk(target: string, out: Map<string, string>): void {
  const stat = fs.statSync(target);
  if (!stat.isDirectory()) {
    // Everything else (.generated, .backup.<ts>, .tmp, .mcp-backups/*) is only
    // ever written by our own code, so the mtime counts too. Content alone
    // missed an identical-bytes rewrite: setupWizard.spec.ts rewrote the real
    // %APPDATA%\Claude\claude_desktop_config.json.generated with the same bytes
    // and the guard stayed green (#758).
    if (path.basename(target) === '.claude.json') {
      out.set(target, claudeJsonMcpHash(target));
      return;
    }
    const hash = hashFile(target);
    out.set(target, APP_OWNED.has(path.basename(target)) ? hash : `${hash}@${stat.mtimeMs}`);
    return;
  }
  out.set(target, 'dir');
  for (const name of fs.readdirSync(target)) walk(path.join(target, name), out);
}

export function snapshotConfigSurfaces(watched: WatchedDir[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const { dir, match } of watched) {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
    for (const name of fs.readdirSync(dir)) {
      if (match(name)) walk(path.join(dir, name), out);
    }
  }
  return out;
}

/** Human-readable differences; empty when nothing changed. */
export function diffConfigSurfaces(before: Map<string, string>, after: Map<string, string>): string[] {
  const changes: string[] = [];
  for (const [file, hash] of after) {
    if (!before.has(file)) changes.push(`created: ${file}`);
    else if (before.get(file) !== hash) changes.push(`modified: ${file}`);
  }
  for (const file of before.keys()) if (!after.has(file)) changes.push(`deleted: ${file}`);
  return changes.sort();
}
