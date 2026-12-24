/**
 * Moving an index-server entry out of the VS Code Local harness files (#872).
 *
 * VS Code removes the Local harness in February 2027
 * (https://code.visualstudio.com/docs/agents/run/move-to-copilot). Its files,
 * `.vscode/mcp.json` and the profile `mcp.json`, use a `servers` root key and
 * editor-only syntax. The native Copilot files read by Copilot CLI and the VS
 * Code Copilot harness use `mcpServers`
 * (https://code.visualstudio.com/docs/agents/reference/mcp-configuration):
 *
 *   workspace  <root>/.vscode/mcp.json   ->  <root>/.mcp.json
 *   user       <profile>/User/mcp.json   ->  $COPILOT_HOME/mcp-config.json
 *
 * One named entry is converted field by field. Nothing is guessed: a field that
 * cannot be carried over either blocks the entry (it would not launch, or a
 * restriction would be lost) or is reported as dropped. Other servers in either
 * file are never touched. The legacy entry is only removed by an explicit,
 * separate call. Secret values are never part of a description.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { parseJsonc } from './jsoncEdit';
import { getServerMap, readConfigFile, type McpServerEntry } from './formats';
import { resolveConfigTargets, type McpTargetInfo } from './paths';
import { removeServer, writeServerEntry, type McpOperationResult } from './index';
import { maskArgs, maskSecretText, SECRET_NAME, workspaceSecretFields } from './secretValues';

export interface LegacySource {
  scope: 'workspace' | 'user';
  /** The legacy file. */
  path: string;
  format: 'vscode' | 'vscode-global';
}

export interface FieldNote {
  field: string;
  reason: string;
}

export interface LegacyConversion {
  /** The native entry; absent when a blocker stops the conversion. */
  entry?: McpServerEntry & Record<string, unknown>;
  /** Fields that need a person: the entry is not migrated while any exist. */
  blockers: FieldNote[];
  /** Fields left out or changed; the entry is still migrated. */
  notes: FieldNote[];
}

export type MigrationStatus = 'ready' | 'already-migrated' | 'conflict' | 'blocked' | 'unreadable';

export interface MigrationPlanItem {
  source: LegacySource;
  name: string;
  destination: McpTargetInfo;
  status: MigrationStatus;
  conversion: LegacyConversion;
  /** Set for `unreadable`: why the legacy file could not be read. */
  error?: string;
  /**
   * Fields of the converted entry that hold a literal secret while the
   * destination is a workspace file (#872): names only, never values. Apply
   * does not write such an item unless allowWorkspaceSecrets is set.
   */
  secretFields?: string[];
}

export interface LegacyOptions {
  /** Workspace folder holding `.vscode/mcp.json`; the `.mcp.json` destination goes here too. */
  root?: string;
  home?: string;
  appData?: string;
  copilotHome?: string;
  /** Server name to migrate. Default: index-server. */
  name?: string;
}

/** Fields the native files do not have, and what dropping them would do. */
const BLOCKING_FIELDS: Record<string, string> = {
  envFile: 'envFile is not read from native files: export the variables and reference them from "env" as ${NAME}',
  sandboxEnabled: 'per-server sandbox settings do not transfer to the Copilot session sandbox; migrating would remove a restriction',
  sandbox: 'per-server sandbox rules do not transfer to the Copilot session sandbox; migrating would remove a restriction',
};
const DROPPED_FIELDS: Record<string, string> = {
  dev: 'editor development metadata (watch/debug) has no native equivalent; left out',
};
const CARRIED_FIELDS = new Set(['type', 'command', 'args', 'env', 'cwd', 'tools', 'url', 'headers']);

/** Every legacy file that exists for these options: the workspace file, then each installed VS Code flavor's profile file. */
export function findLegacySources(options: LegacyOptions = {}): LegacySource[] {
  const sources: LegacySource[] = [];
  const base = { root: options.root, home: options.home, appData: options.appData };
  for (const info of resolveConfigTargets({ ...base, target: 'vscode', scope: 'repo' })) {
    if (fs.existsSync(info.path)) sources.push({ scope: 'workspace', path: info.path, format: 'vscode' });
  }
  for (const info of resolveConfigTargets({ ...base, target: 'vscode', scope: 'global' })) {
    if (fs.existsSync(info.path)) sources.push({ scope: 'user', path: info.path, format: 'vscode-global' });
  }
  return sources;
}

const VARIABLE = /\$\{([^}]*)\}/g;

/**
 * Rewrites the editor-only variables in one string value. `${env:NAME}` becomes
 * the portable `${NAME}` in both scopes: the VS Code MCP configuration
 * reference documents `${NAME}` for the portable `mcpServers` format, in
 * command, args and env (and header values), and Claude Code and Copilot CLI
 * expand it too (#872: the way to keep a secret out of a committed `.mcp.json`).
 * `${workspaceFolder}` and `${userHome}` become literal paths where they are
 * known. Anything else (`${input:...}`, `${command:...}`, `${config:...}`)
 * cannot be resolved without the editor and blocks.
 */
function convertString(value: string, field: string, ctx: ConvertContext, blockers: FieldNote[]): string {
  let blocked = false;
  const out = value.replace(VARIABLE, (match, inner: string) => {
    if (inner === 'workspaceFolder' && ctx.workspaceFolder) return ctx.workspaceFolder;
    if (inner === 'userHome') return ctx.userHome;
    if (inner.startsWith('env:') && /^[A-Za-z_][A-Za-z0-9_]*$/.test(inner.slice(4))) return '${' + inner.slice(4) + '}';
    blocked = true;
    const why = inner.startsWith('input:')
      ? 'an editor input prompt (${input:...}) has no native equivalent; set the value as an environment variable and reference it as ${env:NAME}, which is written as ${NAME}'
      : inner.startsWith('env:')
        ? `${match} is not a plain variable name`
        : `${match} can only be resolved by the editor`;
    blockers.push({ field, reason: why });
    return match;
  });
  return blocked ? value : out;
}

interface ConvertContext {
  scope: 'workspace' | 'user';
  workspaceFolder?: string;
  userHome: string;
}

function looksLikePath(arg: string): boolean {
  return !arg.startsWith('-') && (arg.includes('/') || arg.includes('\\') || /\.(c|m)?js$/i.test(arg));
}

/**
 * Converts one legacy entry for the destination scope. Pure: reads the disk
 * only to check whether a relative argument exists under the entry's `cwd`.
 */
export function convertLegacyEntry(raw: unknown, ctx: ConvertContext): LegacyConversion {
  const blockers: FieldNote[] = [];
  const notes: FieldNote[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { blockers: [{ field: '(entry)', reason: 'not an object' }], notes };
  }
  const source = raw as Record<string, unknown>;
  for (const [field, reason] of Object.entries(BLOCKING_FIELDS)) {
    if (Object.hasOwn(source, field) && source[field] !== false) blockers.push({ field, reason });
  }
  for (const [field, reason] of Object.entries(DROPPED_FIELDS)) {
    if (Object.hasOwn(source, field)) notes.push({ field, reason });
  }
  for (const field of Object.keys(source)) {
    if (!CARRIED_FIELDS.has(field) && !(field in BLOCKING_FIELDS) && !(field in DROPPED_FIELDS)) {
      notes.push({ field, reason: 'not part of the native format; left out' });
    }
  }

  const type = typeof source.type === 'string' ? source.type : (typeof source.command === 'string' ? 'stdio' : undefined);
  const entry: Record<string, unknown> = {};
  if (type === 'stdio') {
    if (typeof source.command !== 'string' || source.command.length === 0) blockers.push({ field: 'command', reason: 'missing' });
    entry.type = 'stdio';
    entry.command = convertString(String(source.command ?? ''), 'command', ctx, blockers);
    const args = Array.isArray(source.args) ? source.args : [];
    if (!args.every(a => typeof a === 'string')) blockers.push({ field: 'args', reason: 'every argument must be a string' });
    let cwd = typeof source.cwd === 'string' ? convertString(source.cwd, 'cwd', ctx, blockers) : undefined;
    entry.args = args.map((a, i) => convertString(String(a), `args[${i}]`, ctx, blockers));
    if (cwd !== undefined) {
      // A relative path argument only works from the entry's own cwd. Make the
      // ones that exist there absolute, so the entry no longer depends on cwd.
      const resolvedCwd = path.resolve(ctx.workspaceFolder ?? ctx.userHome, cwd);
      let relativeLeft = false;
      entry.args = (entry.args as string[]).map(arg => {
        if (!looksLikePath(arg) || path.isAbsolute(arg)) return arg;
        const absolute = path.resolve(resolvedCwd, arg);
        if (fs.existsSync(absolute)) return absolute.split(path.sep).join('/');
        relativeLeft = true;
        return arg;
      });
      if (ctx.scope === 'workspace') {
        if (relativeLeft) blockers.push({ field: 'cwd', reason: 'VS Code ignores cwd in a workspace .mcp.json, and a relative argument still depends on it' });
        else notes.push({ field: 'cwd', reason: 'VS Code ignores cwd in a workspace .mcp.json; relative arguments were made absolute instead' });
        cwd = undefined;
      }
      if (cwd !== undefined) entry.cwd = resolvedCwd.split(path.sep).join('/');
    }
  } else if (type === 'http' || type === 'sse') {
    if (typeof source.url !== 'string') blockers.push({ field: 'url', reason: 'missing' });
    entry.type = type;
    entry.url = convertString(String(source.url ?? ''), 'url', ctx, blockers);
    if (source.headers && typeof source.headers === 'object') {
      entry.headers = Object.fromEntries(Object.entries(source.headers as Record<string, unknown>).map(([k, v]) => [k, convertString(String(v), `headers.${k}`, ctx, blockers)]));
    }
  } else {
    blockers.push({ field: 'type', reason: `"${String(source.type)}" is not a type the native files accept (stdio, http, sse)` });
  }
  if (source.env !== undefined) {
    if (!source.env || typeof source.env !== 'object' || Array.isArray(source.env)) {
      blockers.push({ field: 'env', reason: 'must be an object of strings' });
    } else {
      entry.env = Object.fromEntries(Object.entries(source.env as Record<string, unknown>).map(([k, v]) => [k, convertString(String(v), `env.${k}`, ctx, blockers)]));
    }
  }
  if (Array.isArray(source.tools)) {
    entry.tools = [...source.tools];
  } else {
    // A Local entry has no per-server tool list: tool selection lived in the
    // chat UI. ["*"] is what VS Code's own migration writes; tool approvals
    // still apply. A restriction that existed is never widened: see above.
    entry.tools = ['*'];
    notes.push({ field: 'tools', reason: 'added ["*"], as VS Code\'s own migration does; the Local file had no per-server tool list. Tool approvals still apply' });
  }
  notes.push({ field: '(disabled state)', reason: 'not stored in either file; if you disabled this server in VS Code, disable it again after the move (Copilot CLI: disabledMcpServers in settings.json)' });
  if (blockers.length > 0) return { blockers, notes };
  return { entry: entry as McpServerEntry & Record<string, unknown>, blockers, notes };
}

function sameEntry(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * What a migration of `name` would do, per legacy file. Read-only.
 * Destination: `.mcp.json` in `root` for the workspace file, the Copilot user
 * file for a profile file. Several sources aimed at one destination (VS Code
 * stable and Insiders) resolve in order: the first is migrated, an identical
 * later one reports `already-migrated`, a different one `conflict`.
 */
export function planLegacyMigration(options: LegacyOptions = {}): MigrationPlanItem[] {
  const name = options.name ?? 'index-server';
  const home = options.home ?? os.homedir();
  const root = path.resolve(options.root ?? process.cwd());
  const planned = new Map<string, unknown>();
  const items: MigrationPlanItem[] = [];
  for (const source of findLegacySources(options)) {
    const destination = resolveConfigTargets({
      target: source.scope === 'workspace' ? 'copilot-cli-workspace' : 'copilot-cli',
      root,
      home: options.home,
      copilotHome: options.copilotHome,
    })[0];
    let raw: unknown;
    try {
      const servers = getServerMap(parseJsonc(fs.readFileSync(source.path, 'utf8')), source.format);
      if (!Object.hasOwn(servers, name)) continue;
      raw = servers[name];
    } catch (error) {
      items.push({ source, name, destination, status: 'unreadable', conversion: { blockers: [], notes: [] }, error: error instanceof Error ? error.message : String(error) });
      continue;
    }
    const conversion = convertLegacyEntry(raw, { scope: source.scope, workspaceFolder: source.scope === 'workspace' ? root : undefined, userHome: home });
    let status: MigrationStatus = conversion.entry ? 'ready' : 'blocked';
    if (conversion.entry) {
      const key = path.resolve(destination.path).toLowerCase();
      let existing: unknown;
      try {
        existing = planned.has(key) ? planned.get(key) : readExisting(destination, name);
      } catch (error) {
        // A destination index-server cannot read is reported, never a crash (review S5).
        items.push({ source, name, destination, status: 'unreadable', conversion, error: `${destination.path}: ${error instanceof Error ? error.message : String(error)}` });
        continue;
      }
      if (existing !== undefined) status = sameEntry(existing, conversion.entry) ? 'already-migrated' : 'conflict';
      if (!planned.has(key)) planned.set(key, existing ?? conversion.entry);
    }
    const secretFields = workspaceSecretFields(destination, conversion.entry);
    items.push({ source, name, destination, status, conversion, ...(secretFields.length > 0 ? { secretFields } : {}) });
  }
  return items;
}

function readExisting(destination: McpTargetInfo, name: string): unknown {
  if (!fs.existsSync(destination.path)) return undefined;
  const servers = getServerMap(readConfigFile(destination.format, destination.path), destination.format);
  return Object.hasOwn(servers, name) ? servers[name] : undefined;
}

export interface MigrationApplyResult {
  item: MigrationPlanItem;
  written: boolean;
  result?: McpOperationResult;
  skipped?: string;
  /** Not written: the entry holds a literal secret and the destination is a workspace file (#872). */
  secretRefused?: true;
}


/**
 * Writes each `ready` item, and each `conflict` item when `replace` is set,
 * into its native file (backup first, other servers untouched). An item with
 * `secretFields` is not written unless `allowWorkspaceSecrets` is set (#872).
 * Never removes the legacy entry; see `removeLegacyEntry`.
 */
export function applyLegacyMigration(plan: MigrationPlanItem[], options: { replace?: boolean; allowWorkspaceSecrets?: boolean } = {}): MigrationApplyResult[] {
  const done = new Set<string>();
  return plan.map(item => {
    const key = path.resolve(item.destination.path).toLowerCase();
    const writable = item.status === 'ready' || (item.status === 'conflict' && options.replace === true);
    if (!writable || !item.conversion.entry) return { item, written: false, skipped: item.status };
    if (item.secretFields && !options.allowWorkspaceSecrets) {
      return { item, written: false, secretRefused: true, skipped: `the entry holds a literal secret in ${item.secretFields.join(', ')} and ${item.destination.path} is a workspace file, commonly committed (options above)` };
    }
    if (done.has(key)) return { item, written: false, skipped: 'an earlier source already wrote this destination' };
    done.add(key);
    const result = writeServerEntry(item.destination, item.name, item.conversion.entry, false, { allowWorkspaceSecrets: options.allowWorkspaceSecrets });
    return { item, written: true, result };
  });
}

/** Removes the named entry from one legacy file, keeping its comments and other servers. Backed up first. */
export function removeLegacyEntry(source: LegacySource, name = 'index-server'): McpOperationResult {
  return removeServer({ targetInfo: { target: 'vscode', format: source.format, path: source.path }, name });
}

/**
 * A copy for display: env and header VALUES are replaced, and so are secret
 * values in arguments (`--api-key=…`, `--token …`) and a URL's query string
 * (review S6), so a secret in an entry never reaches a terminal or a log.
 * Keys stay visible. The name and argument rules live in secretValues.ts.
 */
export { maskArgs, maskSecretText, SECRET_NAME };

/** A URL with its query string and any user info masked. */
function maskUrl(url: string): string {
  const q = url.indexOf('?');
  const base = q >= 0 ? `${url.slice(0, q)}?<set>` : url;
  const scheme = base.indexOf('//');
  if (scheme < 0) return base;
  const hostEnd = base.indexOf('/', scheme + 2);
  const at = base.lastIndexOf('@', hostEnd < 0 ? base.length : hostEnd);
  return at > scheme ? `${base.slice(0, scheme + 2)}<set>${base.slice(at)}` : base;
}

export function maskEntry(entry: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!entry) return entry;
  const copy: Record<string, unknown> = { ...entry };
  if (Array.isArray(copy.args)) copy.args = maskArgs(copy.args);
  if (typeof copy.url === 'string') copy.url = maskUrl(copy.url);
  for (const key of ['env', 'headers']) {
    const value = copy[key];
    if (value && typeof value === 'object') {
      copy[key] = Object.fromEntries(Object.keys(value as Record<string, unknown>).map(k => [k, '<set>']));
    }
  }
  return copy;
}

/**
 * A copy for display that hides only what looks secret: env and header values
 * whose name looks like a key, token, secret or password, secret arguments,
 * and a URL's query string. Generated settings (paths, ports) stay readable.
 */
export function maskSecretValues<T>(entry: T): T {
  if (!entry || typeof entry !== 'object') return entry;
  const copy: Record<string, unknown> = { ...(entry as Record<string, unknown>) };
  if (Array.isArray(copy.args)) copy.args = maskArgs(copy.args);
  if (typeof copy.url === 'string') copy.url = maskUrl(copy.url);
  for (const key of ['env', 'headers']) {
    const value = copy[key];
    if (value && typeof value === 'object') {
      copy[key] = Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, SECRET_NAME.test(k) ? '<set>' : typeof v === 'string' ? maskSecretText(v) : v]));
    }
  }
  return copy as T;
}
