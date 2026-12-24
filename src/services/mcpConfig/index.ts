import fs from 'fs';
import path from 'path';
import { resolveMcpConfigRoot } from '../../config/serviceEnv';
import { restoreBackup } from './backup';
import { listCopilotDisabledServers, type DisabledServersResult } from './copilotSettings';
import { BARE_FORMAT_NOTE, BARE_USER_FILE_ERROR, bareEmptiedWarnings, bareInvalidEntryWarning, buildServerEntry, getBareInvalidKeys, getBareServerMap, getMixedTopLevelServers, getServerMap, isBareFormat, isCopilotWorkspaceTarget, isEmptyConfigObject, mixedTopLevelMessage, parseConfigText, readConfigFile, removeConfigText, renderConfig, resolveServerLaunch, upsertConfigText, type McpServerEntry, type ServerBuildConfig } from './formats';
import { buildEnvCatalog, resolveDataPaths, type McpProfile } from './flagCatalog';
import { isWorkspaceTarget, resolveConfigTargets, resolveCopilotHome, type McpClientTarget, type McpConfigFormat, type McpScope, type McpTargetInfo } from './paths';
import { assertEditable, validateConfigObject, type ValidationResult } from './validate';
import { atomicWriteText } from './backup';
import { commitClientEdit } from './safeWrite';
import { WorkspaceSecretError, workspaceSecretFields } from './secretValues';
import { listCodexServers, readCodexServer, removeCodexText, renderCodexServer, upsertCodexText } from './codexToml';
import {
  assertLaunchEntryExists,
  checkLaunchEntryPoint,
  resolveLaunchEntryAbsolute,
  verifyServerLaunch,
  type EntryPointCheck,
  type LaunchSpec,
  type VerifyServerOptions,
  type VerifyServerResult,
} from './launchEntryPoint';

export type { McpClientTarget, McpConfigFormat, McpScope, McpTargetInfo, McpServerEntry, ServerBuildConfig, ValidationResult, McpProfile };
export type { EntryPointCheck, LaunchSpec, VerifyServerOptions, VerifyServerResult };
export type { DisabledServersResult };
export { buildEnvCatalog, listCopilotDisabledServers, resolveConfigTargets, resolveDataPaths, resolveServerLaunch };
export { buildServerEntry };
export { assertLaunchEntryExists, checkLaunchEntryPoint, resolveLaunchEntryAbsolute, verifyServerLaunch };

export interface McpOperationOptions {
  target?: McpClientTarget;
  targets?: McpClientTarget[];
  scope?: McpScope;
  root?: string;
  /** `--mcp-precedence` only: the working directory to resolve from. Default: process.cwd(). */
  cwd?: string;
  /**
   * Explicit home / Copilot CLI home / %APPDATA%. Default: the OS values. Pass
   * them in-process instead of overriding env: in a worker thread a
   * `process.env.HOME` change does not reach `os.homedir()`, which still
   * returns the real home (measured, #704).
   */
  home?: string;
  copilotHome?: string;
  appData?: string;
  /** Claude Code's config dir (holds `.claude.json`). Default: CLAUDE_CONFIG_DIR, else home. */
  claudeConfigDir?: string;
  /** Codex home (holds `config.toml`). Default: CODEX_HOME, else `<home>/.codex`. */
  codexHome?: string;
  name?: string;
  profile?: McpProfile;
  port?: number;
  host?: string;
  tls?: boolean;
  mutation?: boolean;
  logLevel?: string;
  storageBackend?: 'json' | 'sqlite';
  /** Plan as if the runtime were already deployed into `root` (the setup wizard deploys before writing). */
  assumeDeployed?: boolean;
  semanticEnabled?: boolean;
  backupsDir?: string;
  env?: Record<string, string>;
  dryRun?: boolean;
  /**
   * Write a literal secret into a workspace file anyway (`--allow-workspace-secrets`).
   * Without it, an upsert whose entry would store one there throws
   * WorkspaceSecretError and writes nothing (#872).
   */
  allowWorkspaceSecrets?: boolean;
  backup?: string;
  /**
   * Pre-resolved target. When supplied, bypasses target/scope resolution.
   * Required for callers that need to write to a specific flavor (e.g. both
   * VS Code stable and Insiders), since `resolveConfigTargets` may return
   * multiple `vscode-global` entries.
   */
  targetInfo?: McpTargetInfo;
}

export interface McpOperationResult {
  ok: boolean;
  action: string;
  target: McpClientTarget;
  format: McpConfigFormat;
  path: string;
  name?: string;
  server?: McpServerEntry | null;
  servers?: string[];
  /**
   * Copilot CLI targets only: names listed in `disabledMcpServers` in
   * `settings.json`. Reported beside `servers`, never merged into it: a
   * disabled server is still defined.
   */
  disabled?: string[];
  /**
   * Copilot CLI bare-format workspace file (#754): `servers` lists its
   * top-level server entries, and upsert/remove edit it in its own form.
   */
  bareFormat?: true;
  note?: string;
  /**
   * Copilot CLI files: one line per top-level key the CLI skips (a bare file's
   * non-server keys) or ignores (top-level servers beside `mcpServers`).
   */
  warnings?: string[];
  validation?: ValidationResult;
  backupPath?: string;
  dryRun?: boolean;
}

function firstTarget(options: McpOperationOptions): McpTargetInfo {
  if (options.targetInfo) return options.targetInfo;
  return resolveConfigTargets({
    target: options.target,
    targets: options.targets,
    scope: options.scope,
    root: options.root,
    home: options.home,
    copilotHome: options.copilotHome,
    appData: options.appData,
    claudeConfigDir: options.claudeConfigDir,
    codexHome: options.codexHome,
  })[0];
}

/** The deprecated VS Code Local harness formats: read, migrate and remove only (#872). */
export function isLegacyVsCodeFormat(format: McpConfigFormat): boolean {
  return format === 'vscode' || format === 'vscode-global';
}

export const LEGACY_WRITE_REFUSED =
  'index-server no longer writes VS Code Local harness files (.vscode/mcp.json, the profile mcp.json): VS Code removes the Local harness in February 2027. ' +
  'Write the native GitHub Copilot file instead (target copilot-cli for the user, copilot-cli-workspace for <root>/.mcp.json), ' +
  'and move an existing entry with the setup wizard\'s --migrate-legacy';

/**
 * Claude Desktop and Claude Code keep other settings in the same file
 * (`preferences`, `projects`, ...), and a fresh one may have no `mcpServers`
 * yet. That file is valid to add to; the upsert writes the root key.
 */
function needsRootKeyOnly(format: McpConfigFormat, config: Record<string, unknown>): boolean {
  return format === 'claude' && !Object.hasOwn(config, 'mcpServers') && !Object.hasOwn(config, 'servers');
}

function defaultName(options: McpOperationOptions): string {
  return options.name ?? 'index-server';
}

function buildConfig(options: McpOperationOptions): ServerBuildConfig {
  const profile = options.profile ?? 'default';
  const tls = options.tls ?? (profile === 'enhanced' || profile === 'experimental');
  return {
    profile,
    // #611: env fallback resolved by `config/serviceEnv`.
    root: resolveMcpConfigRoot(options.root),
    port: options.port ?? 8787,
    host: options.host ?? '127.0.0.1',
    tls,
    mutation: options.mutation ?? true,
    logLevel: options.logLevel ?? (profile === 'experimental' ? 'debug' : 'info'),
    serverName: defaultName(options),
    storageBackend: options.storageBackend,
    semanticEnabled: options.semanticEnabled,
    backupsDir: options.backupsDir,
    assumeDeployed: options.assumeDeployed,
  };
}

function readExistingText(filePath: string, format: McpConfigFormat): string {
  if (fs.existsSync(filePath)) return fs.readFileSync(filePath, 'utf8');
  return renderConfig(format, '__placeholder__', {
    command: 'node',
    args: ['dist/server/index-server.js'],
  }).split('__placeholder__').join('index-server');
}

type LayoutFields = Pick<McpOperationResult, 'bareFormat' | 'note' | 'warnings'>;

export const SHADOWED_TARGET_WARNING = 'Copilot CLI ignores this file because .mcp.json exists in the same folder';

/**
 * `.github/mcp.json` with a sibling `.mcp.json`: the CLI loads nothing from it
 * (#755, measured on 1.0.105), so an edit there would never be seen.
 */
function shadowedTargetWarnings(target: McpTargetInfo): string[] {
  if (target.target !== 'copilot-cli-github') return [];
  return fs.existsSync(path.join(path.dirname(path.dirname(target.path)), '.mcp.json')) ? [SHADOWED_TARGET_WARNING] : [];
}

function withWarnings(...lists: Array<string[] | undefined>): Pick<McpOperationResult, 'warnings'> {
  const warnings = lists.flatMap(list => list ?? []);
  return warnings.length > 0 ? { warnings } : {};
}

/**
 * How list/get report a Copilot CLI file's layout (#754). A bare workspace file
 * is read in its own form. A bare user file is invalid (the CLI reads no bare
 * user file), so it is read as wrapped and lists nothing. A mixed file lists
 * `mcpServers`, which is all the CLI loads, and warns about the rest.
 */
function describeLayout(target: McpTargetInfo, config: Record<string, unknown>): { bare: boolean; fields: LayoutFields } {
  if (isBareFormat(target.format, config)) {
    if (!isCopilotWorkspaceTarget(target.target)) return { bare: false, fields: { note: `invalid: ${BARE_USER_FILE_ERROR}` } };
    const warnings = getBareInvalidKeys(config).map(bareInvalidEntryWarning);
    return { bare: true, fields: { bareFormat: true, note: BARE_FORMAT_NOTE, ...(warnings.length > 0 ? { warnings } : {}) } };
  }
  const mixed = getMixedTopLevelServers(target.format, config);
  return { bare: false, fields: mixed.length > 0 ? { warnings: mixed.map(mixedTopLevelMessage) } : {} };
}

/**
 * After an edit. A bare file is checked as bare even when a remove took out its
 * last server: the CLI reads the result as an empty config, and requiring
 * `mcpServers` there would refuse the remove (#754).
 */
/**
 * After an edit: structure plus our entry only (validateForEdit). A bare file
 * is checked as bare even when a remove took out its last server (#754).
 */
function assertValidAfterEdit(target: McpTargetInfo, config: Record<string, unknown>, phase: string, bare: boolean, name: string): void {
  if (bare && !isBareFormat(target.format, config)) return;
  assertEditable(target.format, config, phase, target.target, name);
}

/** The nearest directory at or above `cwd` with a `.git` entry (a directory, or a worktree's file). */
function findGitRoot(cwd: string): string | null {
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    if (path.dirname(dir) === dir) return null;
  }
}

export function listServers(options: McpOperationOptions = {}): McpOperationResult {
  const target = firstTarget(options);
  if (target.format === 'codex') {
    const text = fs.existsSync(target.path) ? fs.readFileSync(target.path, 'utf8') : '';
    return { ok: true, action: 'list', ...target, servers: listCodexServers(text) };
  }
  const config = readConfigFile(target.format, target.path);
  const { bare, fields } = describeLayout(target, config);
  const servers = Object.keys(bare ? getBareServerMap(config) : getServerMap(config, target.format));
  if (target.format !== 'copilot-cli') return { ok: true, action: 'list', ...target, servers };
  const workspace = target.target === 'copilot-cli-workspace' || target.target === 'copilot-cli-github';
  // The repository settings files as the CLI reads them, and as --mcp-precedence
  // does: at the git root, never in a subdirectory, none without a git root (#755).
  const settings = listCopilotDisabledServers({
    home: options.home,
    copilotHome: options.copilotHome,
    root: workspace ? findGitRoot(resolveMcpConfigRoot(options.root)) ?? undefined : undefined,
  });
  return { ok: true, action: 'list', ...target, servers, disabled: settings.disabled, ...fields, ...withWarnings(shadowedTargetWarnings(target), fields.warnings, settings.warnings) };
}

/**
 * `--mcp-list` without `--json` (#872): the server names, each disabled one
 * marked `[disabled]` as `--mcp-precedence` marks it, then any name the settings
 * disable that this file does not define. A disabled server is still defined.
 */
export function formatListedServers(result: Pick<McpOperationResult, 'servers' | 'disabled'>): string[] {
  const servers = result.servers ?? [];
  const disabled = result.disabled ?? [];
  const lines = [`Servers: ${servers.map(name => (disabled.includes(name) ? `${name} [disabled]` : name)).join(', ')}`];
  const elsewhere = disabled.filter(name => !servers.includes(name));
  if (elsewhere.length > 0) lines.push(`Disabled in settings, not defined in this file: ${elsewhere.join(', ')}`);
  return lines;
}

type CopilotTarget = 'copilot-cli' | 'copilot-cli-workspace' | 'copilot-cli-github';

/** One Copilot CLI MCP file that exists, as `--mcp-precedence` reports it (#755). */
export interface CopilotPrecedenceLayer {
  scope: 'user' | 'workspace';
  target: CopilotTarget;
  path: string;
  /** False when the CLI does not load the file: `reason` says why. */
  loaded: boolean;
  reason?: string;
  servers: string[];
  bareFormat?: true;
  note?: string;
  warnings?: string[];
}

export interface CopilotPrecedenceServer {
  name: string;
  /** Path of the definition the CLI uses; null when no loaded file defines it. */
  winner: string | null;
  /** Every file that defines the name, highest precedence first. */
  definedIn: Array<{ path: string; target: CopilotTarget; loaded: boolean }>;
  disabled: boolean;
}

export interface CopilotPrecedenceResult {
  ok: true;
  action: 'precedence';
  cwd: string;
  gitRoot: string | null;
  /** Highest precedence first: the working directory up to the git root, then the user file. */
  layers: CopilotPrecedenceLayer[];
  servers: CopilotPrecedenceServer[];
  disabled: string[];
  note?: string;
  warnings?: string[];
}

export const SHADOWED_GITHUB_REASON =
  'shadowed: Copilot CLI ignores .github/mcp.json whenever .mcp.json exists in the same folder, even if .mcp.json is empty or invalid';

export const NO_GIT_ROOT_NOTE =
  'no git root above the working directory: only its own .mcp.json / .github/mcp.json were read, and no repository settings';

function readPrecedenceLayer(target: McpTargetInfo, scope: CopilotPrecedenceLayer['scope']): CopilotPrecedenceLayer {
  const layer = { scope, target: target.target as CopilotTarget, path: target.path };
  let config: Record<string, unknown>;
  try {
    config = readConfigFile(target.format, target.path);
  } catch (error) {
    return { ...layer, loaded: false, reason: `malformed: ${error instanceof Error ? error.message : String(error)}`, servers: [] };
  }
  const { bare, fields } = describeLayout(target, config);
  // A bare user file: the CLI fails on it and loads nothing (#754).
  if (!bare && isBareFormat(target.format, config)) return { ...layer, loaded: false, reason: BARE_USER_FILE_ERROR, servers: [] };
  const servers = Object.keys(bare ? getBareServerMap(config) : getServerMap(config, target.format));
  return { ...layer, loaded: true, servers, ...fields };
}

/**
 * Read-only report of which Copilot CLI definition wins for each server name
 * (#755). Order measured on CLI 1.0.105: the files in each directory from the
 * working directory up to the nearest git root, closest first, then
 * `$COPILOT_HOME/mcp-config.json`. In one directory `.mcp.json` takes the place
 * of `.github/mcp.json`: when `.mcp.json` exists, even empty or malformed, the
 * CLI does not load `.github/mcp.json` at all. The docs describe that as name
 * precedence, but a name defined only in `.github/mcp.json` does not load either.
 * Folder trust is not checked: an untrusted folder loads no workspace file.
 */
export function listCopilotPrecedence(options: Pick<McpOperationOptions, 'cwd' | 'home' | 'copilotHome'> = {}): CopilotPrecedenceResult {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  // A typo or a file path would otherwise report the layers of whatever lies above it.
  if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`--cwd must be an existing directory: ${cwd}`);
  const gitRoot = findGitRoot(cwd);
  const dirs: string[] = [];
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    dirs.push(dir);
    if (!gitRoot || dir === gitRoot) break;
  }
  const layers: CopilotPrecedenceLayer[] = [];
  for (const dir of dirs) {
    const dotMcp = path.join(dir, '.mcp.json');
    const githubMcp = path.join(dir, '.github', 'mcp.json');
    if (fs.existsSync(dotMcp)) layers.push(readPrecedenceLayer({ target: 'copilot-cli-workspace', format: 'copilot-cli', path: dotMcp }, 'workspace'));
    if (!fs.existsSync(githubMcp)) continue;
    const layer = readPrecedenceLayer({ target: 'copilot-cli-github', format: 'copilot-cli', path: githubMcp }, 'workspace');
    layers.push(fs.existsSync(dotMcp) ? { ...layer, loaded: false, reason: SHADOWED_GITHUB_REASON } : layer);
  }
  const userFile = path.join(resolveCopilotHome(options), 'mcp-config.json');
  if (fs.existsSync(userFile)) layers.push(readPrecedenceLayer({ target: 'copilot-cli', format: 'copilot-cli', path: userFile }, 'user'));

  const settings = listCopilotDisabledServers({ home: options.home, copilotHome: options.copilotHome, root: gitRoot ?? undefined });
  const names = [...new Set(layers.flatMap(layer => layer.servers))].sort();
  const servers = names.map(name => {
    const definedIn = layers.filter(layer => layer.servers.includes(name)).map(layer => ({ path: layer.path, target: layer.target, loaded: layer.loaded }));
    return { name, winner: definedIn.find(entry => entry.loaded)?.path ?? null, definedIn, disabled: settings.disabled.includes(name) };
  });
  return {
    ok: true,
    action: 'precedence',
    cwd,
    gitRoot,
    layers,
    servers,
    disabled: settings.disabled,
    ...(gitRoot ? {} : { note: NO_GIT_ROOT_NOTE }),
    ...(settings.warnings.length > 0 ? { warnings: settings.warnings } : {}),
  };
}

/** `--mcp-precedence` without `--json`: one line per server, then the files not loaded, the note and the warnings. */
export function formatCopilotPrecedence(report: CopilotPrecedenceResult): string[] {
  const lines = [`MCP config precedence for ${report.cwd} (git root: ${report.gitRoot ?? 'none'})`];
  for (const server of report.servers) {
    const others = server.definedIn.filter(entry => entry.path !== server.winner).map(entry => (entry.loaded ? entry.path : `${entry.path} (not loaded)`));
    const winner = server.winner ?? 'not loaded';
    const label = server.winner ? 'also defined in' : 'defined in';
    lines.push(`${server.name}: ${winner}${server.disabled ? ' [disabled]' : ''}${others.length > 0 ? `; ${label} ${others.join(', ')}` : ''}`);
  }
  for (const layer of report.layers.filter(entry => !entry.loaded)) lines.push(`Not loaded: ${layer.path}: ${layer.reason}`);
  if (report.note) lines.push(`Note: ${report.note}`);
  for (const warning of [...report.layers.flatMap(layer => layer.warnings ?? []), ...(report.warnings ?? [])]) lines.push(`Warning: ${warning}`);
  return lines;
}

export function getServer(options: McpOperationOptions = {}): McpOperationResult {
  const target = firstTarget(options);
  const name = defaultName(options);
  if (target.format === 'codex') {
    const text = fs.existsSync(target.path) ? fs.readFileSync(target.path, 'utf8') : '';
    return { ok: true, action: 'get', ...target, name, server: (readCodexServer(text, name) as McpServerEntry | null) };
  }
  const config = readConfigFile(target.format, target.path);
  // Own keys only: `constructor` must not resolve to Object.prototype's.
  const lookup = (map: Record<string, McpServerEntry>) => (Object.hasOwn(map, name) ? map[name] : null);
  const { bare, fields } = describeLayout(target, config);
  const server = lookup(bare ? getBareServerMap(config) : getServerMap(config, target.format));
  return { ok: true, action: 'get', ...target, name, server, ...fields };
}

export function upsertServer(options: McpOperationOptions = {}): McpOperationResult {
  const target = firstTarget(options);
  if (isLegacyVsCodeFormat(target.format)) throw new Error(LEGACY_WRITE_REFUSED);
  const config = buildConfig(options);
  const paths = resolveDataPaths(config.root);
  const entry = buildServerEntry(target.format, config, paths, options.env);
  const userTarget = target.format === 'codex' ? 'codex' : 'copilot-cli';
  return writeServerEntry(target, config.serverName, entry, options.dryRun === true, { allowWorkspaceSecrets: options.allowWorkspaceSecrets, userScopeHint: `--target ${userTarget}` });
}

/** How a write treats a literal secret bound for a workspace file (#872). */
export interface WriteEntryOptions {
  allowWorkspaceSecrets?: boolean;
  /** Shown in the refusal as the user-scope way forward, e.g. "--scope user". */
  userScopeHint?: string;
}

/**
 * Writes one server entry, as given, into a native file, through the guarded
 * write in safeWrite.ts: the result must parse, only this entry may differ,
 * the file must not have changed meanwhile; then backup and atomic write.
 * Every other server, key and comment of the file is left alone. Used by
 * upsert, the setup wizard and legacy migration (#872).
 *
 * A write that changes a workspace file and leaves a literal secret in the
 * entry (secretValues.ts) throws WorkspaceSecretError unless
 * `allowWorkspaceSecrets` is set; an entry already identical in the file is
 * not a write and passes (#872).
 */
export function writeServerEntry(target: McpTargetInfo, name: string, entry: McpServerEntry, dryRun = false, options: WriteEntryOptions = {}): McpOperationResult {
  if (isLegacyVsCodeFormat(target.format)) throw new Error(LEGACY_WRITE_REFUSED);
  const warningFields = withWarnings(shadowedTargetWarnings(target));
  const secretFields = options.allowWorkspaceSecrets ? [] : workspaceSecretFields(target, entry);
  const refuseSecrets = (existingText: string, nextText: string): string => {
    if (secretFields.length > 0 && nextText !== existingText) throw new WorkspaceSecretError(target, secretFields, { userScopeHint: options.userScopeHint });
    return nextText;
  };
  const result = commitClientEdit({
    target, name, operation: 'upsert', dryRun, expected: expectedEntry(target.format, entry),
    build: existingText => refuseSecrets(existingText, buildUpsertText(target, name, entry, existingText)),
  });
  return { ok: true, action: 'upsert', ...target, name, server: entry, ...(dryRun ? { dryRun: true } : { backupPath: result.backupPath }), ...warningFields };
}

function buildUpsertText(target: McpTargetInfo, name: string, entry: McpServerEntry, existingText: string): string {
  if (target.format === 'codex') return upsertCodexText(existingText, name, entry);
  let bare = false;
  if (existingText) {
    const existing = parseConfigText(target.format, existingText);
    // Refuses a bare user file and a mixed file; accepts a bare workspace file.
    // `{}` has no form to preserve: the upsert writes the format's wrapper,
    // which also repairs an empty Copilot CLI user file (#754).
    if (!isEmptyConfigObject(existing) && !needsRootKeyOnly(target.format, existing)) {
      assertEditable(target.format, existing, 'read', target.target, name);
    }
    bare = isBareFormat(target.format, existing);
  }
  const nextText = upsertConfigText(target.format, existingText, name, entry);
  assertValidAfterEdit(target, parseConfigText(target.format, nextText), 'write', bare, name);
  return nextText;
}

/** The entry as the written file will parse it back: undefined fields dropped; Codex omits an empty env. */
function expectedEntry(format: McpConfigFormat, entry: McpServerEntry): unknown {
  const plain = JSON.parse(JSON.stringify(entry)) as Record<string, unknown>;
  if (format === 'codex' && plain.env && Object.keys(plain.env as object).length === 0) delete plain.env;
  if (format === 'codex') delete plain.type;
  return plain;
}

export function removeServer(options: McpOperationOptions = {}): McpOperationResult {
  const target = firstTarget(options);
  const name = defaultName(options);
  let warnings: string[] = [];
  const result = commitClientEdit({
    target, name, operation: 'remove', dryRun: options.dryRun, expected: undefined,
    build: currentText => {
      if (target.format === 'codex') return removeCodexText(currentText, name);
      const existingText = currentText || readExistingText(target.path, target.format);
      const existing = parseConfigText(target.format, existingText);
      assertEditable(target.format, existing, 'read', target.target, name);
      const bare = isBareFormat(target.format, existing);
      const nextText = removeConfigText(target.format, existingText, name);
      const nextConfig = parseConfigText(target.format, nextText);
      assertValidAfterEdit(target, nextConfig, 'write', bare, name);
      // The file is kept even when no server is left; say what the CLI makes of it.
      warnings = bare ? bareEmptiedWarnings(nextConfig) : [];
      return nextText;
    },
  });
  const warningFields = warnings.length > 0 ? { warnings } : {};
  return { ok: true, action: 'remove', ...target, name, ...(options.dryRun ? { dryRun: true } : result.backupPath ? { backupPath: result.backupPath } : {}), ...warningFields };
}

export function restoreLatestBackup(options: McpOperationOptions = {}): McpOperationResult {
  const target = firstTarget(options);
  // A workspace file's preimage goes under the state root, like its other backups (#872).
  const restored = restoreBackup(target.path, options.backup, { outOfTree: isWorkspaceTarget(target) });
  if (target.format === 'codex') {
    const validation = validateCodexFile(target.path);
    if (!validation.ok) throw new Error(`MCP config validation failed during restore: ${validation.errors.join('; ')}`);
    return { ok: true, action: 'restore', ...target, backupPath: restored.backupPath };
  }
  assertEditable(target.format, readConfigFile(target.format, target.path), 'restore', target.target, defaultName(options));
  return { ok: true, action: 'restore', ...target, backupPath: restored.backupPath };
}

export function restoreServer(options: McpOperationOptions = {}): McpOperationResult {
  return restoreLatestBackup(options);
}

export function validateFile(options: McpOperationOptions = {}): McpOperationResult {
  const target = firstTarget(options);
  if (target.format === 'codex') return { ok: true, action: 'validate', ...target, validation: validateCodexFile(target.path) };
  const config = readConfigFile(target.format, target.path);
  const validation = validateConfigObject(target.format, config, target.target);
  const bareFields = validation.bareFormat ? { bareFormat: true as const, note: validation.note } : {};
  const warnings = withWarnings(shadowedTargetWarnings(target), validation.bareFormat ? validation.warnings : undefined);
  return { ok: validation.ok, action: 'validate', ...target, validation, ...bareFields, ...warnings };
}

/** The entry index-server would write to `target` for these options, without writing it. */
export function buildEntryForTarget(target: McpTargetInfo, options: McpOperationOptions = {}): { name: string; entry: McpServerEntry } {
  const config = buildConfig({ ...options, target: target.target, scope: target.format === 'vscode-global' ? 'global' : options.scope });
  const paths = resolveDataPaths(config.root);
  return { name: config.serverName, entry: buildServerEntry(target.format, config, paths, options.env) };
}

/** The text a client file would hold for this one entry (a preview). */
export function renderEntryForTarget(target: McpTargetInfo, name: string, entry: McpServerEntry): string {
  if (target.format === 'codex') return renderCodexServer(name, entry);
  return renderConfig(target.format, name, entry);
}

export function renderServerConfigForTarget(target: McpTargetInfo, options: McpOperationOptions = {}): string {
  const { name, entry } = buildEntryForTarget(target, options);
  if (target.format === 'codex') return renderCodexServer(name, entry);
  return renderConfig(target.format, name, entry);
}

export function writeGeneratedConfig(filePath: string, content: string): void {
  atomicWriteText(filePath, content);
}

/**
 * Codex: every `[mcp_servers.*]` server this adapter can read must have a
 * string `command`. A server written in a form it does not edit is an error,
 * because index-server would refuse to change it.
 */
function validateCodexFile(filePath: string): ValidationResult {
  if (!fs.existsSync(filePath)) return { ok: true, errors: [] };
  const text = fs.readFileSync(filePath, 'utf8');
  const errors: string[] = [];
  for (const name of listCodexServers(text)) {
    try {
      const server = readCodexServer(text, name);
      if (server && typeof server.command !== 'string' && !(server.unparsed ?? []).includes('command') && typeof (server as Record<string, unknown>).url !== 'string') {
        errors.push(`mcp_servers.${name}: missing "command"`);
      }
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  return { ok: errors.length === 0, errors };
}
