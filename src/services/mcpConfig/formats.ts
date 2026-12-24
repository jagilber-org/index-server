import fs from 'fs';
import path from 'path';
import child_process from 'child_process';
import { applyJsoncEdit, parseJsonc, parseStrictJson } from './jsoncEdit';
import { activeEnvFromCatalog, buildEnvCatalog, McpDataPaths, McpProfileConfig, toForwardSlashes } from './flagCatalog';
import type { McpClientTarget, McpConfigFormat } from './paths';

export interface McpServerEntry {
  type?: string;
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  tools?: string[];
}

export interface ServerBuildConfig extends McpProfileConfig {
  serverName: string;
  /**
   * The setup wizard will deploy the runtime into `root` before writing (#872).
   * Plan with `<root>/dist/server/index-server.js` even though it does not
   * exist yet, so the plan shows the path the apply writes.
   */
  assumeDeployed?: boolean;
}

export function rootKeyForFormat(format: McpConfigFormat): 'servers' | 'mcpServers' {
  return format === 'vscode' || format === 'vscode-global' ? 'servers' : 'mcpServers';
}

/**
 * The other client's root key. Its presence means the file was written for the
 * wrong client: Copilot CLI ignores `servers` ("unsupported top-level key"), and
 * VS Code's `mcp.json` uses `servers`, not `mcpServers`.
 */
export function wrongRootKeyForFormat(format: McpConfigFormat): 'servers' | 'mcpServers' {
  return rootKeyForFormat(format) === 'servers' ? 'mcpServers' : 'servers';
}

function isJsoncFormat(format: McpConfigFormat): boolean {
  return format === 'vscode' || format === 'vscode-global';
}

export function emptyConfigForFormat(format: McpConfigFormat): Record<string, unknown> {
  const rootKey = rootKeyForFormat(format);
  const value: Record<string, unknown> = { [rootKey]: {} };
  if (rootKey === 'servers') value.inputs = [];
  return value;
}

export function parseConfigText(format: McpConfigFormat, text: string): Record<string, unknown> {
  if (text.trim().length === 0) return emptyConfigForFormat(format);
  if (isJsoncFormat(format)) return parseJsonc(text);
  // Position only on a parse error: a malformed file's bytes never reach output (#755).
  const parsed = parseStrictJson(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid MCP config: expected a JSON object at the root');
  }
  return parsed as Record<string, unknown>;
}

export function readConfigFile(format: McpConfigFormat, filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return emptyConfigForFormat(format);
  return parseConfigText(format, fs.readFileSync(filePath, 'utf8'));
}

export function getServerMap(config: Record<string, unknown>, format: McpConfigFormat): Record<string, McpServerEntry> {
  const rootKey = rootKeyForFormat(format);
  const servers = config[rootKey];
  if (servers === undefined) return {};
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
    throw new Error(`Invalid MCP config: ${rootKey} must be an object`);
  }
  return servers as Record<string, McpServerEntry>;
}

/** Reported by list/get/validate for a bare-format workspace file. */
export const BARE_FORMAT_NOTE = 'bare format (server entries at the top level, no "mcpServers" wrapper); edits keep it bare';

/** Per non-server top-level key of a bare file: what the Copilot CLI does with it. */
export const BARE_INVALID_ENTRY_WARNING = 'invalid entry, skipped by the Copilot CLI';

/** A bare user file: Copilot CLI reads the bare layout only from the workspace files. */
export const BARE_USER_FILE_ERROR =
  'the user file must use "mcpServers": Copilot CLI reads the bare format only from .mcp.json and .github/mcp.json, ' +
  'and a bare user file makes `copilot mcp list` fail with "mcpServers: Required"';

function looksLikeServerEntry(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.command === 'string' || typeof entry.url === 'string' || typeof entry.type === 'string';
}

/** The project files where Copilot CLI accepts the bare layout. */
export function isCopilotWorkspaceTarget(target: McpClientTarget | undefined): boolean {
  return target === 'copilot-cli-workspace' || target === 'copilot-cli-github';
}

/**
 * Copilot CLI also reads a BARE project file, `.mcp.json` or `.github/mcp.json`
 * where each top-level key is a server name with no `mcpServers` wrapper
 * (https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers).
 * Measured on Copilot CLI 1.0.89-4 and 1.0.105 (#754): with no `mcpServers` key
 * every top-level key is a server, invalid ones are skipped with a warning, and
 * valid ones load. Any `mcpServers` key makes the file wrapped, even when its
 * value is itself server-shaped.
 *
 * Bare means: a Copilot CLI format, no `mcpServers` key, and at least one
 * top-level value shaped like a server entry (an object with command, url or
 * type). `servers` means nothing special to the CLI: a server-shaped `servers`
 * is a server with that name, and any other `servers` value is an invalid entry
 * it skips. A file with no server entry (`{}`, a VS Code `servers` wrapper
 * alone) is not bare. Only the workspace targets may be bare; a bare user file
 * is invalid.
 */
export function isBareFormat(format: McpConfigFormat, config: Record<string, unknown>): boolean {
  if (format !== 'copilot-cli') return false;
  if (Object.hasOwn(config, 'mcpServers')) return false;
  return Object.values(config).some(looksLikeServerEntry);
}

/**
 * `{}`: an empty config with no form to preserve. Copilot CLI loads nothing from
 * an empty workspace file and no warning, so an upsert into one writes the
 * format's own wrapper (#754). An empty USER file still fails `copilot mcp list`
 * ("mcpServers: Required", measured on 1.0.105), so validation reports it.
 */
export function isEmptyConfigObject(config: Record<string, unknown>): boolean {
  return Object.keys(config).length === 0;
}

/** An empty Copilot CLI user file: the CLI fails on it until the wrapper is written. */
export const EMPTY_USER_FILE_ERROR =
  'the user file must have "mcpServers": Copilot CLI fails `copilot mcp list` on an empty {} user file with "mcpServers: Required"; --mcp-upsert writes the wrapper';

/** The warning for one non-server top-level key of a bare file. */
export function bareInvalidEntryWarning(key: string): string {
  const hint = key === 'servers'
    ? ' (this looks like a VS Code "servers" wrapper; Copilot CLI reads servers at the top level or under "mcpServers")'
    : '';
  return `"${key}": ${BARE_INVALID_ENTRY_WARNING}${hint}`;
}

/** After a remove from a bare file: what the CLI makes of a file left with no server entry. */
export function bareEmptiedWarnings(config: Record<string, unknown>): string[] {
  if (Object.values(config).some(looksLikeServerEntry)) return [];
  return [isEmptyConfigObject(config)
    ? 'no servers left; the Copilot CLI loads nothing from this file'
    : 'no servers left; the Copilot CLI reports this file as malformed (mcpServers: Required) until a server is added or the file is removed by hand'];
}

/** The bare file's server entries, keyed by name; non-server keys are left out. */
export function getBareServerMap(config: Record<string, unknown>): Record<string, McpServerEntry> {
  return Object.fromEntries(Object.entries(config).filter(([, value]) => looksLikeServerEntry(value))) as Record<string, McpServerEntry>;
}

/** The bare file's top-level keys that are not server entries: the CLI skips each with a warning. */
export function getBareInvalidKeys(config: Record<string, unknown>): string[] {
  return Object.entries(config).filter(([, value]) => !looksLikeServerEntry(value)).map(([key]) => key);
}

/**
 * A MIXED file: an `mcpServers` key plus top-level server entries. The CLI
 * loads only `mcpServers` and ignores the top-level entries without a warning
 * (measured, #754), so validation fails and upsert/remove refuse to edit it.
 */
export function getMixedTopLevelServers(format: McpConfigFormat, config: Record<string, unknown>): string[] {
  if (format !== 'copilot-cli' || !Object.hasOwn(config, 'mcpServers')) return [];
  return Object.entries(config).filter(([key, value]) => key !== 'mcpServers' && looksLikeServerEntry(value)).map(([key]) => key);
}

export function mixedTopLevelMessage(name: string): string {
  return `top-level server "${name}" sits beside "mcpServers": Copilot CLI loads only "mcpServers" and silently ignores it; move it into "mcpServers" or remove it`;
}

/**
 * Returns true when `p` lies under an npx ephemeral cache (e.g.
 * `~/.npm/_npx/<hash>/...` on POSIX or `%LocalAppData%\npm-cache\_npx\<hash>\...`
 * on Windows). Such paths are not safe to bake into an mcp.json: npx may evict
 * them between wizard run and first MCP-client launch.
 */
export function isEphemeralNpxPath(p: string): boolean {
  const normalized = toForwardSlashes(p);
  return /\/_npx\//i.test(normalized);
}

/**
 * Probes whether `npx` is reachable from the current environment. Used by
 * `resolveServerLaunch` (issue #386) to avoid baking a `command: 'npx'` entry
 * into `mcp.json` when the host cannot actually launch npx (offline machine,
 * stripped PATH, locked-down CI runner). We spawn `npx --version` rather than
 * parsing PATH ourselves so that platform-specific resolution (PATHEXT, .cmd
 * shims, shell builtins) is handled by the OS.
 */
export function isNpxReachable(): boolean {
  try {
    // Pass the full command as a single shell string to avoid the DEP0190
    // shell+args concatenation warning. Args are static (`--version`) and
    // never include user input, so this is safe.
    const result = child_process.spawnSync('npx --version', {
      stdio: 'ignore',
      shell: true,
      timeout: 5000,
    });
    return result.status === 0;
  } catch {
    return false;
  }
}

export function resolveServerLaunch(config: { root: string; assumeDeployed?: boolean }): { command: string; args: string[]; cwd?: string; source: 'local' | 'packaged' | 'npx' } {
  const packageRoot = path.resolve(__dirname, '..', '..', '..');
  const entryRelative = path.join('dist', 'server', 'index-server.js');
  const localEntry = path.join(config.root, entryRelative);
  const packagedEntry = path.join(packageRoot, entryRelative);
  if (config.assumeDeployed || fs.existsSync(localEntry)) {
    return { command: 'node', args: [toForwardSlashes(entryRelative)], cwd: config.root, source: 'local' };
  }
  // Reject npx ephemeral cache locations — those paths are not durable. Fall
  // through to the `npx` launch form, which re-resolves the package on each
  // start (the wizard once wrote such a path, and the server then failed to start).
  if (fs.existsSync(packagedEntry) && !isEphemeralNpxPath(packagedEntry)) {
    return { command: 'node', args: [toForwardSlashes(packagedEntry)], source: 'packaged' };
  }
  // Pre-validation gate (issue #386): only return the npx descriptor when npx
  // is actually reachable. Otherwise we'd write an unlaunchable mcp.json.
  if (isNpxReachable()) {
    return { command: 'npx', args: ['-y', '@jagilber-org/index-server'], source: 'npx' };
  }
  throw new Error(
    `setup-wizard: no viable launch mode for index-server. Tried:\n` +
      `  - local entry-point:    ${toForwardSlashes(localEntry)} (missing)\n` +
      `  - packaged entry-point: ${toForwardSlashes(packagedEntry)} (missing)\n` +
      `  - npx fallback:         not reachable on PATH\n` +
      `Remediation: run \`npm install\` and \`npm run build\` in the repo root, ` +
      `reinstall \`@jagilber-org/index-server\`, or pass \`--root <path>\` pointing ` +
      `at a directory containing \`${toForwardSlashes(entryRelative)}\`.`,
  );
}

export function buildServerEntry(format: McpConfigFormat, config: ServerBuildConfig, paths: McpDataPaths, envOverrides: Record<string, string> = {}): McpServerEntry {
  const launch = resolveServerLaunch(config);
  const catalog = buildEnvCatalog(config, paths);
  const env = { ...activeEnvFromCatalog(catalog), ...envOverrides };
  const entry: McpServerEntry = {
    command: launch.command,
    args: launch.args,
    env,
  };
  if (format === 'vscode' || format === 'vscode-global') entry.type = 'stdio';
  if (format === 'vscode' && launch.cwd) entry.cwd = toForwardSlashes(launch.cwd);
  // Native Copilot (CLI and the VS Code Copilot harness): VS Code documents only
  // `stdio` for a command server (the CLI also accepts `local`), and the CLI
  // reference lists `tools` as required. `["*"]` exposes this server's own
  // tools; it does not bypass tool approvals (#872).
  // Applied last, below, so `type` leads the entry as in the vendor examples.
  // Every non-workspace format must carry an ABSOLUTE node entry path. Only the
  // repo-scoped `vscode` format has a workspace `cwd` to anchor a relative
  // `dist/server/index-server.js`; for `vscode-global`, `copilot-cli`, and
  // `claude` the launching client's working directory is the user's home (or
  // arbitrary), and Copilot CLI / Claude Desktop do not reliably honor a `cwd`
  // field. A relative path there is unlaunchable ("Cannot find module
  // dist/server/index-server.js"). Anchor to config.root (the user-chosen
  // install root), never to __dirname — under npx __dirname resolves into the
  // ephemeral `_npx/<hash>/` cache. See setup-wizard RCA.
  if (
    (format === 'vscode-global' || format === 'copilot-cli' || format === 'claude' || format === 'codex') &&
    launch.command === 'node'
  ) {
    const firstArg = launch.args[0] ?? '';
    entry.args = [path.isAbsolute(firstArg)
      ? toForwardSlashes(firstArg)
      : toForwardSlashes(path.resolve(launch.cwd ?? config.root, firstArg))];
    // Pin the node binary to an ABSOLUTE path. A bare `node` command is resolved
    // by the launching client (VS Code, Copilot CLI, Claude Desktop) against the
    // PATH of ITS OWN process, inherited at launch time — NOT the user's current
    // shell. A client started before Node was added to PATH, or from a launcher
    // with a stripped environment, fails with "command 'node' not found" even
    // though `node` runs fine in a fresh terminal. `process.execPath` is the
    // absolute path of the Node binary currently running the wizard, so it is
    // guaranteed to exist and be launchable on this machine. The repo-scoped
    // `vscode` (workspace) format deliberately keeps bare `node` above so a
    // committed workspace config stays portable across machines/contributors.
    entry.command = toForwardSlashes(process.execPath);
    // vscode-global additionally pins cwd; copilot-cli/claude rely solely on the
    // absolute args path (self-sufficient regardless of client cwd support).
    if (format === 'vscode-global') entry.cwd = toForwardSlashes(config.root);
  }
  if (format === 'copilot-cli') return { type: 'stdio', ...entry, tools: ['*'] };
  return entry;
}

export function renderConfig(format: McpConfigFormat, serverName: string, entry: McpServerEntry): string {
  const config = emptyConfigForFormat(format);
  const rootKey = rootKeyForFormat(format);
  (config[rootKey] as Record<string, McpServerEntry>)[serverName] = entry;
  return format === 'vscode' || format === 'vscode-global'
    ? JSON.stringify(config, null, 2)
    : `${JSON.stringify(config, null, 2)}\n`;
}

/**
 * Every format is edited at the text level through jsonc-parser, touching only
 * the bytes of `<rootKey>.<serverName>`. Other servers, unknown top-level keys,
 * key order, indentation, comments (JSONC formats) and the trailing newline all
 * survive untouched (#704). Strict-JSON formats are parsed with `JSON.parse`
 * first, so a commented or trailing-comma file is rejected rather than
 * silently accepted and written back as non-strict JSON.
 *
 * A bare file keeps its own form (#754): the edit is the top-level
 * `<serverName>` key, `mcpServers` is never introduced, and the top-level keys
 * that are not server entries are never touched.
 */
function editServerText(format: McpConfigFormat, existingText: string, serverName: string, entry: McpServerEntry | undefined): string {
  if (existingText.trim().length === 0) {
    if (entry) return renderConfig(format, serverName, entry);
    const empty = JSON.stringify(emptyConfigForFormat(format), null, 2);
    return isJsoncFormat(format) ? empty : `${empty}\n`;
  }
  // Parses (strictly, for non-JSONC formats) and rejects a non-object root key.
  const config = parseConfigText(format, existingText);
  if (isBareFormat(format, config)) return editBareServerText(format, existingText, config, serverName, entry);
  getServerMap(config, format);
  return applyJsoncEdit(existingText, [rootKeyForFormat(format), serverName], entry);
}

function editBareServerText(format: McpConfigFormat, existingText: string, config: Record<string, unknown>, serverName: string, entry: McpServerEntry | undefined): string {
  // An `mcpServers` key would turn the whole file into a wrapped one for the CLI.
  if (serverName === 'mcpServers') {
    throw new Error('a bare MCP config file cannot hold a server named "mcpServers": Copilot CLI would read the file as wrapped');
  }
  if (Object.hasOwn(config, serverName) && getBareInvalidKeys(config).includes(serverName)) {
    throw new Error(`top-level key "${serverName}" is not a server entry (${BARE_INVALID_ENTRY_WARNING}); index-server leaves it unchanged`);
  }
  const nextText = applyJsoncEdit(existingText, [serverName], entry);
  if (entry && !isBareFormat(format, parseConfigText(format, nextText))) {
    throw new Error(`editing "${serverName}" would change the file's bare format; left unchanged`);
  }
  return nextText;
}

export function upsertConfigText(format: McpConfigFormat, existingText: string, serverName: string, entry: McpServerEntry): string {
  return editServerText(format, existingText, serverName, entry);
}

export function removeConfigText(format: McpConfigFormat, existingText: string, serverName: string): string {
  return editServerText(format, existingText, serverName, undefined);
}
