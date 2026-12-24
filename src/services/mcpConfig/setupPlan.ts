/**
 * The setup wizard's plan (#869): which client files a setup would touch, what
 * would change in each, and the text shown for review before anything is
 * written. Read-only; `scripts/build/setup-wizard.mjs` applies a plan through
 * `upsertServer`.
 */
import fs from 'fs';
import path from 'path';
import { readCodexServer } from './codexToml';
import { getServerMap, isEphemeralNpxPath, readConfigFile, type McpServerEntry } from './formats';
import { findExistingEntry, type ExistingStorageOptions } from './existingInstall';
import { canonical } from './safeWrite';
import { buildEntryForTarget, type McpOperationOptions } from './index';
import { maskEntry, type MigrationPlanItem } from './legacyMigration';
import { describeWorkspaceSecrets, maskArgs, maskSecretText, SECRET_NAME, workspaceSecretFields } from './secretValues';
import { countText, describeCatalog, entriesLost, locateCatalog, LOCATION_ENV_KEYS, sameCatalog, type CatalogLocation } from './catalogLocation';
import { parseTomlText } from './toml';
import { checkSetupRoot, isInsideNodeModules } from './dataRoot';
import { resolveConfigTargets, type McpClientTarget, type McpTargetInfo } from './paths';
import { MCP_PROFILES, type McpProfile } from './flagCatalog';

export type SetupScope = 'user' | 'workspace';
export type WizardTarget = 'copilot' | 'claude-code' | 'claude-desktop' | 'codex';

/**
 * Each wizard target and the file it writes per scope. Copilot CLI and the VS
 * Code Copilot harness read the same files. Claude Code's project scope is the
 * same `.mcp.json`. Claude Desktop has only a user file.
 */
export const WIZARD_TARGETS: Record<WizardTarget, { user: McpClientTarget; workspace: McpClientTarget; label: string }> = {
  copilot: { user: 'copilot-cli', workspace: 'copilot-cli-workspace', label: 'GitHub Copilot (Copilot CLI and VS Code)' },
  'claude-code': { user: 'claude-code', workspace: 'copilot-cli-workspace', label: 'Claude Code' },
  'claude-desktop': { user: 'claude', workspace: 'claude', label: 'Claude Desktop' },
  codex: { user: 'codex', workspace: 'codex-project', label: 'OpenAI Codex' },
};

export const TARGET_ALIASES: Record<string, WizardTarget> = { 'copilot-cli': 'copilot', claude: 'claude-desktop' };

export const LEGACY_TARGET_MESSAGE = [
  '--target vscode is no longer supported: VS Code removes the Local harness (.vscode/mcp.json and the profile mcp.json) in February 2027.',
  '  Use --target copilot instead. GitHub Copilot in VS Code and the Copilot CLI read the same native files:',
  '    --scope user       $COPILOT_HOME/mcp-config.json (default ~/.copilot/mcp-config.json)',
  '    --scope workspace  .mcp.json in the workspace folder',
  '  To move an existing VS Code Local entry instead, run with --migrate-legacy. Nothing was written.',
].join('\n');

/** A bad flag: the wizard prints the message and exits 2 without writing. */
export class SetupUsageError extends Error {}

/** Wizard target names, aliases resolved, duplicates dropped. Throws SetupUsageError for vscode or an unknown name. */
export function normalizeWizardTargets(list: string[]): WizardTarget[] {
  const out: WizardTarget[] = [];
  for (const raw of list) {
    const name = raw.trim().toLowerCase();
    if (!name) continue;
    if (name === 'vscode' || name === 'vscode-global') throw new SetupUsageError(LEGACY_TARGET_MESSAGE);
    const resolved = (TARGET_ALIASES[name] ?? name) as WizardTarget;
    if (!Object.hasOwn(WIZARD_TARGETS, resolved)) {
      throw new SetupUsageError(`Unknown --target "${raw}". Valid targets: ${Object.keys(WIZARD_TARGETS).join(', ')}.`);
    }
    if (!out.includes(resolved)) out.push(resolved);
  }
  return out.length > 0 ? out : ['copilot'];
}

const SCOPE_ALIASES: Record<string, SetupScope> = { user: 'user', global: 'user', workspace: 'workspace', repo: 'workspace' };

export function normalizeScope(raw: string): SetupScope {
  const scope = SCOPE_ALIASES[raw.trim().toLowerCase()];
  if (!scope) throw new SetupUsageError(`Unknown --scope "${raw}". Valid scopes: user, workspace.`);
  return scope;
}

/**
 * The internal profile for the generated env. Storage no longer selects a
 * profile (#872): the SQLite-implying profile also turned on TLS, debug
 * logging, file logging, metrics files and a model download. Only semantic
 * search selects the semantic profile; profile names come from MCP_PROFILES.
 */
export function deriveProfile(choice: { semanticEnabled?: boolean }): McpProfile {
  const [plain, semantic] = MCP_PROFILES;
  return choice.semanticEnabled === true ? semantic : plain;
}

export interface SetupTarget extends McpTargetInfo {
  /** Labels of the wizard targets that share this file. */
  clients: string[];
}

export interface ResolveSetupOptions {
  targets: string[];
  scope: SetupScope;
  /** Folder for workspace files. Default: INDEX_SERVER_MCP_CONFIG_ROOT, else cwd. */
  workspace?: string;
  home?: string;
  appData?: string;
  copilotHome?: string;
  claudeConfigDir?: string;
  codexHome?: string;
}

/** The files a setup writes: one per distinct path, labelled with every client that reads it. */
export function resolveSetupTargets(options: ResolveSetupOptions): SetupTarget[] {
  const out: SetupTarget[] = [];
  for (const wizardTarget of normalizeWizardTargets(options.targets)) {
    const spec = WIZARD_TARGETS[wizardTarget];
    const target = spec[options.scope];
    const infos = resolveConfigTargets({
      target,
      scope: options.scope === 'workspace' ? 'repo' : 'global',
      root: options.workspace,
      home: options.home,
      appData: options.appData,
      copilotHome: options.copilotHome,
      claudeConfigDir: options.claudeConfigDir,
      codexHome: options.codexHome,
    });
    for (const info of infos) {
      const existing = out.find(o => path.resolve(o.path).toLowerCase() === path.resolve(info.path).toLowerCase());
      if (existing) existing.clients.push(spec.label);
      else out.push({ ...info, clients: [spec.label] });
    }
  }
  return out;
}

export type PlanAction = 'create file' | 'add entry' | 'replace entry' | 'unchanged' | 'unreadable';

export interface SetupPlanItem {
  target: SetupTarget;
  name: string;
  action: PlanAction;
  /** What will be written: for an existing entry, the merge that keeps what the user set. Apply writes exactly this. */
  entry: McpServerEntry;
  error?: string;
  /** Every key the write adds, changes or removes, from `entry` against the file (secrets masked). */
  changes?: FieldChange[];
  /** A change the run was not asked to make: non-interactive needs --replace. */
  needsReplace?: boolean;
  /** The catalog the entry uses before and after the write, as the server decides it (R2-B1). */
  catalog?: { before?: CatalogLocation; after: CatalogLocation; kept?: boolean };
  /**
   * R3-1: the write points this client at another catalog, and it could then
   * show fewer entries (or a count cannot be read). Apply needs --replace, or
   * the interactive confirmation.
   */
  catalogRisk?: CatalogRisk;
  /**
   * #872: the entry would store a literal secret in a workspace file. Names
   * only (`env.INDEX_SERVER_ADMIN_API_KEY`), never values. Apply refuses
   * unless --allow-workspace-secrets (interactive: a confirmation).
   */
  secretFields?: string[];
}

export interface CatalogRisk {
  before: CatalogLocation;
  after: CatalogLocation;
  /** Ids the client would no longer show, or 'unknown'. */
  lost: string[] | 'unknown';
  /** The database that still holds the entries, when the old catalog was on SQLite. */
  oldDatabase?: string;
}

/** R3-1: the risk of a catalog change, or undefined when every entry the client shows today stays visible. */
export function catalogRiskOf(before: CatalogLocation | undefined, after: CatalogLocation): CatalogRisk | undefined {
  if (!before || !before.exists || sameCatalog(before, after)) return undefined;
  const lost = entriesLost(before, after);
  if (lost !== 'unknown' && lost.length === 0) return undefined;
  const oldDatabase = before.backend === 'sqlite' && fs.existsSync(before.sqlitePath) ? before.sqlitePath : undefined;
  return { before, after, lost, ...(oldDatabase ? { oldDatabase } : {}) };
}

/** The plan's lines for a risky catalog change: both folders and counts, what is lost, and how to keep it. */
export function describeCatalogRisk(risk: CatalogRisk): string[] {
  const { before, after, lost } = risk;
  const lines = [`⚠️  this client would no longer show entries it shows today: its catalog changes from ${before.catalogDir} (${countText(before)}) to ${after.catalogDir} (${countText(after)}).`];
  if (lost === 'unknown') {
    lines.push(`   ${before.unreadable ?? after.unreadable}, so the wizard cannot tell how many entries would be hidden; it counts them as lost.`);
  } else {
    lines.push(`   Not in the new catalog: ${lost.slice(0, 5).join(', ')}${lost.length > 5 ? `, and ${lost.length - 5} more` : ''}. Nothing is deleted.`);
  }
  if (risk.oldDatabase) {
    const db = risk.oldDatabase.split(path.sep).join('/');
    lines.push(`   The entries are still in the database ${risk.oldDatabase}. To keep using it, set INDEX_SERVER_SQLITE_PATH=${db} and INDEX_SERVER_STORAGE_BACKEND=sqlite in this client's entry after applying, or copy that file (with its -wal and -shm files) to ${after.sqlitePath} before running setup again.`);
  } else {
    lines.push(`   The entries are still in ${before.catalogDir}. To keep using them, run setup with --root ${path.dirname(before.catalogDir)}, or copy them into ${after.catalogDir} first.`);
  }
  lines.push('   Applying needs --replace (interactive: a confirmation).');
  return lines;
}

/** One key an entry gains, loses or changes. `from`/`to` are display strings, secrets masked. */
export interface FieldChange {
  field: string;
  kind?: 'add' | 'change' | 'remove';
  from?: string;
  to?: string;
}

export interface MergeOptions {
  format: McpTargetInfo['format'];
  /** Env keys this run sets on purpose (its flags or questions); other existing values are kept. */
  explicitEnvKeys: string[];
  /** The run chose the launch (a --root or the interactive answers): a launch change needs no --replace. */
  explicitLaunch?: boolean;
}

export interface MergeResult {
  entry: McpServerEntry & Record<string, unknown>;
  changes: FieldChange[];
  needsReplace: boolean;
}

/** Fields index-server owns: how the server starts. Everything else in an existing entry is the user's. */
const LAUNCH_FIELDS = ['type', 'command', 'args', 'cwd'];
/** Object-valued fields whose keys are listed one by one. */
const MAP_FIELDS = ['env', 'headers'];

function show(field: string, value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (field === 'args' && Array.isArray(value)) return (maskArgs(value) as unknown[]).join(' ');
  const leaf = field.includes('.') ? field.slice(field.indexOf('.') + 1) : field;
  if ((field.startsWith('env.') || field.startsWith('headers.')) && SECRET_NAME.test(leaf)) return '<set>';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return maskSecretText(text);
}

/**
 * R2-S4: every key `after` adds, changes or removes against `before`
 * (undefined: a new entry, so every key is an add). The plan prints exactly
 * this list, and apply writes `after`, so the two cannot differ.
 */
export function diffEntry(before: Record<string, unknown> | undefined, after: Record<string, unknown>): FieldChange[] {
  const out: FieldChange[] = [];
  const b = before ?? {};
  const keys = [...new Set([...Object.keys(b), ...Object.keys(after)])].filter(k => k !== 'unparsed');
  for (const key of keys) {
    const was = b[key];
    const now = after[key];
    if (MAP_FIELDS.includes(key) && (was === undefined || isPlainObject(was)) && (now === undefined || isPlainObject(now))) {
      const w = (was ?? {}) as Record<string, unknown>;
      const n = (now ?? {}) as Record<string, unknown>;
      for (const k of [...new Set([...Object.keys(w), ...Object.keys(n)])]) {
        const f = `${key}.${k}`;
        if (!Object.hasOwn(n, k)) out.push({ field: f, kind: 'remove', from: show(f, w[k]) });
        else if (!Object.hasOwn(w, k)) out.push({ field: f, kind: 'add', to: show(f, n[k]) });
        else if (canonical(w[k]) !== canonical(n[k])) out.push({ field: f, kind: 'change', from: show(f, w[k]), to: show(f, n[k]) });
      }
      continue;
    }
    if (now === undefined) { if (was !== undefined) out.push({ field: key, kind: 'remove', from: show(key, was) }); continue; }
    if (was === undefined) { out.push({ field: key, kind: 'add', to: show(key, now) }); continue; }
    if (canonical(was) !== canonical(now)) out.push({ field: key, kind: 'change', from: show(key, was), to: show(key, now) });
  }
  return out;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Review round 2, B2: a re-run keeps what the user set. Starting from the
 * existing entry, in its key order:
 * - launch fields (type, command, args, cwd) take the generated values;
 * - env: a generated key is added when missing, changed only when this run
 *   sets it on purpose, and kept otherwise; a key the run sets on purpose but
 *   no longer generates is removed; every other existing key stays;
 * - everything else (tools, enabled, enabled_tools, disabled_tools, timeouts,
 *   unknown keys) stays as it is; a key missing from the entry is added from
 *   the generated one (so a first write still gets tools ["*"]).
 * `changes` lists every key added, changed or removed (diffEntry). A launch
 * change the run was not asked for, or a Codex value that cannot be carried
 * over, needs --replace.
 */
export function mergeWithExisting(existing: Record<string, unknown>, generated: McpServerEntry, options: MergeOptions): MergeResult {
  const gen = generated as unknown as Record<string, unknown>;
  const entry: Record<string, unknown> = {};
  let launchChanged = false;
  const unparsed = Array.isArray(existing.unparsed) ? existing.unparsed as string[] : [];
  for (const [key, value] of Object.entries(existing)) {
    if (key === 'unparsed') continue;
    if (LAUNCH_FIELDS.includes(key)) {
      if (!Object.hasOwn(gen, key) || canonical(gen[key]) !== canonical(value)) launchChanged = true;
      if (Object.hasOwn(gen, key)) entry[key] = gen[key];
      continue;
    }
    if (key === 'env' && isPlainObject(value)) {
      const env: Record<string, string> = {};
      const generatedEnv = (gen.env ?? {}) as Record<string, string>;
      for (const [k, v] of Object.entries(value as Record<string, string>)) {
        const explicit = options.explicitEnvKeys.includes(k);
        if (explicit && !Object.hasOwn(generatedEnv, k)) continue;
        env[k] = explicit ? generatedEnv[k] : v;
      }
      for (const [k, v] of Object.entries(generatedEnv)) {
        if (!Object.hasOwn(value, k)) env[k] = v;
      }
      entry.env = env;
      continue;
    }
    entry[key] = value;
  }
  for (const [key, value] of Object.entries(gen)) {
    if (Object.hasOwn(entry, key) || value === undefined) continue;
    // A launch field the existing entry had but this launch does not use stays gone.
    if (LAUNCH_FIELDS.includes(key) && Object.hasOwn(existing, key)) continue;
    if (LAUNCH_FIELDS.includes(key)) launchChanged = true;
    entry[key] = value;
  }
  const changes = diffEntry(existing, entry);
  for (const key of unparsed) changes.push({ field: key, kind: 'remove', from: '(a value index-server cannot carry over)' });
  return { entry: entry as McpServerEntry & Record<string, unknown>, changes, needsReplace: unparsed.length > 0 || (launchChanged && !options.explicitLaunch) };
}

/** Env keys each setting writes; a flag or question for that setting makes them explicit. */
export const SETTING_ENV_KEYS: Record<string, string[]> = {
  root: ['INDEX_SERVER_DIR', 'INDEX_SERVER_MESSAGING_DIR', 'INDEX_SERVER_SQLITE_PATH', 'INDEX_SERVER_DASHBOARD_TLS_CERT', 'INDEX_SERVER_DASHBOARD_TLS_KEY', 'INDEX_SERVER_BACKUPS_DIR'],
  port: ['INDEX_SERVER_DASHBOARD_PORT'],
  host: ['INDEX_SERVER_DASHBOARD_HOST'],
  tls: ['INDEX_SERVER_DASHBOARD_TLS', 'INDEX_SERVER_DASHBOARD_TLS_CERT', 'INDEX_SERVER_DASHBOARD_TLS_KEY'],
  storage: ['INDEX_SERVER_STORAGE_BACKEND'],
  semantic: ['INDEX_SERVER_SEMANTIC_ENABLED', 'INDEX_SERVER_SEMANTIC_LOCAL_ONLY', 'INDEX_SERVER_PROFILE', 'INDEX_SERVER_FEATURES', 'INDEX_SERVER_METRICS_FILE_STORAGE', 'INDEX_SERVER_LOG_FILE'],
  'log-level': ['INDEX_SERVER_LOG_LEVEL'],
  'backup-dir': ['INDEX_SERVER_BACKUPS_DIR'],
  mutation: ['INDEX_SERVER_MUTATION'],
};

/** Merge options for the settings a run sets on purpose; a --root (or legacy --profile) also chooses the launch. */
export function mergeOptionsFor(settings: string[]): Omit<MergeOptions, 'format'> {
  return { explicitEnvKeys: explicitEnvKeysFor(settings), explicitLaunch: settings.includes('root') || settings.includes('profile') };
}

/** The explicit env keys for a set of settings; the legacy 'profile' makes every generated key explicit. */
export function explicitEnvKeysFor(settings: string[], generatedEnv: Record<string, string> = {}): string[] {
  if (settings.includes('profile')) return [...new Set([...Object.values(SETTING_ENV_KEYS).flat(), ...Object.keys(generatedEnv)])];
  return [...new Set(settings.flatMap(setting => SETTING_ENV_KEYS[setting] ?? []))];
}

export interface ExistingRoot {
  /** The data folder to use: the parent of the catalog. Absent when it cannot be used (see `reason`). */
  root?: string;
  /** The client file the entry came from. */
  source: string;
  /** The existing entry's catalog folder (INDEX_SERVER_DIR). */
  catalogDir: string;
  /** Why the parent is not used as the data folder. */
  reason?: string;
  /** The folder is used, but the user should know something (R2-S5). */
  warning?: string;
}

/**
 * The data folder an existing install uses: the parent of its INDEX_SERVER_DIR,
 * from the first client file that has the entry. The parent is used only when
 * the catalog folder is named `instructions`, still exists (L4: not a deleted
 * install), and the parent passes the setup guard (R2-S1: never the home
 * folder, a drive root, a repository or a system folder).
 */
export function existingDataRoot(options: ExistingStorageOptions & { packageRoot?: string }): ExistingRoot | null {
  const found = findExistingEntry(options);
  const dir = found?.env.INDEX_SERVER_DIR;
  if (!found || typeof dir !== 'string' || dir.length === 0) return null;
  const catalogDir = path.resolve(dir);
  const parent = path.dirname(catalogDir);
  const base = { source: found.source, catalogDir };
  if (path.basename(catalogDir).toLowerCase() !== 'instructions') return { ...base, reason: `its catalog folder ${catalogDir} is not named "instructions", so the folder above it is not an index-server data folder` };
  // L4: a deleted install (neither the catalog nor its folder is left) is not recreated as the default.
  if (!fs.existsSync(catalogDir) && !fs.existsSync(parent)) return { ...base, reason: `its folder ${parent} no longer exists` };
  const check = checkSetupRoot(parent, { home: options.home, packageRoot: options.packageRoot, existingCatalog: true });
  if (!check.ok) return { ...base, reason: `${parent} cannot be the data folder: ${check.reason}` };
  return { ...base, root: path.resolve(parent), ...(check.warning ? { warning: check.warning } : {}) };
}

/**
 * The non-interactive data root (S12/S13/R2-S5): an explicit --root, else the
 * existing install's, else the package folder, except when the package runs
 * from the npx cache or any node_modules folder (a global npm install), whose
 * contents npm replaces or deletes: then the user's folder.
 */
export function defaultSetupRoot(options: { explicitRoot?: string; existingRoot?: string; packageRoot: string; userRoot: string }): string {
  if (options.explicitRoot) return options.explicitRoot;
  if (options.existingRoot) return options.existingRoot;
  return isEphemeralNpxPath(options.packageRoot) || isInsideNodeModules(options.packageRoot) ? options.userRoot : options.packageRoot;
}

function readExistingEntry(target: McpTargetInfo, name: string): unknown {
  const text = fs.readFileSync(target.path, 'utf8');
  if (target.format === 'codex') {
    // R2-S2: the hand-written reader below tolerates a broken file; the real parser does not, so the plan reports it.
    if (text.trim().length > 0) parseTomlText(text);
    return readCodexServer(text, name) ?? undefined;
  }
  const servers = getServerMap(readConfigFile(target.format, target.path), target.format);
  return Object.hasOwn(servers, name) ? servers[name] : undefined;
}

export interface PlanContext {
  /** State root for the catalog decision when an entry does not set one. Default: this process's. */
  stateRoot?: string;
  /** The folder the client starts the server in, for an entry without INDEX_SERVER_DIR. Default: process.cwd(). */
  cwd?: string;
}

const envOf = (entry: unknown): Record<string, unknown> => {
  const env = (entry as { env?: unknown } | undefined)?.env;
  return isPlainObject(env) ? env : {};
};

/**
 * R2-B1: keep the catalog an existing entry uses. Unless the run asked for a
 * different catalog folder (a root whose catalog differs) or a different
 * backend, the keys that pick the catalog and database keep their existing
 * values (or stay absent). If the server would still decide differently, the
 * backend and database are pinned to what it uses today.
 */
function keepCatalog(existing: Record<string, unknown>, merged: Record<string, unknown>, generated: McpServerEntry, merge: Omit<MergeOptions, 'format'>, ctx: PlanContext): { entry: Record<string, unknown>; before: CatalogLocation; after: CatalogLocation; kept: boolean } {
  const opts = { cwd: typeof existing.cwd === 'string' ? existing.cwd : ctx.cwd, stateRoot: ctx.stateRoot };
  const before = locateCatalog(envOf(existing), opts);
  let after = locateCatalog(envOf(merged), opts);
  if (sameCatalog(before, after) || !before.exists) return { entry: merged, before, after, kept: sameCatalog(before, after) };
  const genEnv = envOf(generated);
  const genDir = typeof genEnv.INDEX_SERVER_DIR === 'string' ? locateCatalog({ INDEX_SERVER_DIR: genEnv.INDEX_SERVER_DIR }, opts).catalogDir : undefined;
  const fold = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const rootAsked = merge.explicitEnvKeys.includes('INDEX_SERVER_DIR') && genDir !== undefined && fold(genDir) !== fold(before.catalogDir);
  const storageAsked = merge.explicitEnvKeys.includes('INDEX_SERVER_STORAGE_BACKEND') && genEnv.INDEX_SERVER_STORAGE_BACKEND !== undefined && genEnv.INDEX_SERVER_STORAGE_BACKEND !== before.backend;
  const oldEnv = envOf(existing);
  if (rootAsked && !storageAsked && catalogRiskOf(before, after)) {
    // A moved data folder: with the entry's own storage keys (and no new INDEX_SERVER_SQLITE_PATH) the
    // server may find the folder's database by itself (.index-server-catalog). Use that when it shows
    // every entry the client shows today; the server's decision code answers, not the wizard.
    const alt: Record<string, unknown> = { ...envOf(merged) };
    for (const key of LOCATION_ENV_KEYS.filter(k => k !== 'INDEX_SERVER_DIR')) {
      if (Object.hasOwn(oldEnv, key)) alt[key] = oldEnv[key];
      else delete alt[key];
    }
    const altAfter = locateCatalog(alt, opts);
    if (!catalogRiskOf(before, altAfter)) return { entry: { ...merged, env: alt }, before, after: altAfter, kept: false };
  }
  if (rootAsked || storageAsked) return { entry: merged, before, after, kept: false };
  const env: Record<string, unknown> = { ...envOf(merged) };
  for (const key of LOCATION_ENV_KEYS) {
    if (Object.hasOwn(oldEnv, key)) env[key] = oldEnv[key];
    else delete env[key];
  }
  after = locateCatalog(env, opts);
  if (!sameCatalog(before, after)) {
    env.INDEX_SERVER_STORAGE_BACKEND = before.backend;
    if (before.backend === 'sqlite') env.INDEX_SERVER_SQLITE_PATH = before.sqlitePath.split(path.sep).join('/');
    after = locateCatalog(env, opts);
  }
  return { entry: { ...merged, env }, before, after, kept: sameCatalog(before, after) };
}

/**
 * What writing the entry to each target would do. Read-only. An existing entry
 * is merged with the generated one so that what the user set is kept (B2) and
 * its catalog stays the same (R2-B1); `merge` says which settings this run
 * sets on purpose (default: none). `changes` is computed from the entry that
 * apply will write, so the plan and the write cannot differ (R2-S4).
 */
export function planSetup(targets: SetupTarget[], options: McpOperationOptions, merge: Omit<MergeOptions, 'format'> = { explicitEnvKeys: [] }, ctx: PlanContext = {}): SetupPlanItem[] {
  return planEntries(targets, options, merge, ctx).map(item => {
    if (item.action === 'unchanged' || item.action === 'unreadable') return item;
    const secretFields = workspaceSecretFields(item.target, item.entry);
    return secretFields.length > 0 ? { ...item, secretFields } : item;
  });
}

function planEntries(targets: SetupTarget[], options: McpOperationOptions, merge: Omit<MergeOptions, 'format'>, ctx: PlanContext): SetupPlanItem[] {
  return targets.map(target => {
    const { name, entry } = buildEntryForTarget(target, options);
    const fresh = (action: PlanAction): SetupPlanItem => ({
      target, name, action, entry, changes: diffEntry(undefined, entry as unknown as Record<string, unknown>),
      catalog: { after: locateCatalog(envOf(entry), { cwd: ctx.cwd, stateRoot: ctx.stateRoot }) },
    });
    if (!fs.existsSync(target.path)) return fresh('create file');
    let existing: unknown;
    try {
      existing = readExistingEntry(target, name);
    } catch (error) {
      return { target, name, action: 'unreadable', entry, error: describeParseError(error) };
    }
    if (!existing || typeof existing !== 'object') return fresh('add entry');
    const old = existing as Record<string, unknown>;
    const merged = mergeWithExisting(old, entry, { ...merge, format: target.format });
    const kept = keepCatalog(old, merged.entry, entry, merge, ctx);
    const final = kept.entry as McpServerEntry & Record<string, unknown>;
    const changes = diffEntry(old, final);
    for (const key of Array.isArray(old.unparsed) ? old.unparsed as string[] : []) changes.push({ field: key, kind: 'remove', from: '(a value index-server cannot carry over)' });
    const current = { ...old };
    delete current.unparsed;
    const action: PlanAction = canonical(current) === canonical(final) ? 'unchanged' : 'replace entry';
    const catalogRisk = catalogRiskOf(kept.before, kept.after);
    return {
      target, name, action, entry: final, changes, needsReplace: merged.needsReplace || catalogRisk !== undefined,
      catalog: { before: kept.before, after: kept.after, kept: kept.kept }, ...(catalogRisk ? { catalogRisk } : {}),
    };
  });
}

/**
 * A parse error without any of the file's text (R2-S2): parsers quote the
 * offending line in their message and code frame, which can hold a secret.
 * Keeps the file path (when the message starts with it), the line and column
 * or offset, and nothing else.
 */
const QUOTED = /(["'`]).*?\1/g;
const UNCLOSED_QUOTE = /["'`].*$/;
export function describeParseError(error: unknown): string {
  const e = error as { message?: unknown; line?: unknown; column?: unknown } | undefined;
  const message = typeof e?.message === 'string' ? e.message : String(error);
  const where = typeof e?.line === 'number' ? `line ${e.line}${typeof e.column === 'number' ? `, column ${e.column}` : ''}` : undefined;
  const nl = message.indexOf('\n');
  const first = nl < 0 ? message : message.slice(0, nl);
  // Our own messages (formats.ts, toml.ts) carry positions only; anything quoted is cut out.
  const safe = first.replace(QUOTED, '<text>').replace(UNCLOSED_QUOTE, '<text>');
  return where && !safe.includes('line ') ? `${safe} (${where})` : safe;
}

function describeAction(item: SetupPlanItem): string {
  switch (item.action) {
    case 'create file': return `new file with "${item.name}"`;
    case 'add entry': return `add "${item.name}"; other entries stay`;
    case 'replace entry': return `update the existing "${item.name}", keeping your other settings in it; other entries stay`;
    case 'unchanged': return `none, "${item.name}" is already up to date`;
    default: return `none: the file cannot be read (${item.error}); it will not be changed. Fix or move it, then run setup again`;
  }
}

/** Review text for a setup plan: every key added, changed or removed, secrets masked. */
export function formatSetupPlan(plan: SetupPlanItem[]): string[] {
  const lines: string[] = [];
  for (const item of plan) {
    lines.push(`${item.target.clients.join(' + ')}`);
    lines.push(`  file:   ${item.target.path}`);
    lines.push(`  change: ${describeAction(item)}`);
    if (item.action === 'unreadable') continue;
    lines.push('  launch: ' + item.entry.command + ' ' + (maskArgs(item.entry.args ?? []) as unknown[]).join(' '));
    const c = item.catalog;
    if (c?.before && c.kept) lines.push(`  catalog: ${describeCatalog(c.after)}, unchanged`);
    else if (c?.before) lines.push(`  catalog: ${describeCatalog(c.before)} -> ${describeCatalog(c.after)}`);
    else if (c) lines.push(`  catalog: ${describeCatalog(c.after)}`);
    for (const change of item.changes ?? []) {
      const kind = change.kind ?? (change.to === undefined ? 'remove' : change.from === undefined ? 'add' : 'change');
      if (kind === 'add') lines.push(`  adds ${change.field}: ${change.to}`);
      else if (kind === 'remove') lines.push(`  removes ${change.field}: ${change.from ?? '(none)'}`);
      else lines.push(`  changes ${change.field}: ${change.from} -> ${change.to}`);
    }
    if (item.catalogRisk) for (const line of describeCatalogRisk(item.catalogRisk)) lines.push(`  ${line}`);
    else if (item.needsReplace) lines.push('  this changes values the run was not asked to change: needs --replace (or Apply and confirm)');
    if (item.secretFields) for (const line of describeWorkspaceSecrets(item.target, item.secretFields, { userScopeHint: '--scope user' })) lines.push(`  ⚠️  ${line}`);
  }
  return lines;
}

/** After a write with --allow-workspace-secrets: the file and the keys, never the values (#872). */
export function secretWrittenLine(file: string, fields: string[]): string {
  return `  ⚠️  ${file} now holds a literal secret in ${fields.join(', ')} (--allow-workspace-secrets). It is a workspace file, commonly committed: keep it out of source control.`;
}

/** The setup plan items that would write a literal secret into a workspace file (#872). */
export function workspaceSecretItems(plan: SetupPlanItem[]): SetupPlanItem[] {
  return plan.filter(item => (item.secretFields?.length ?? 0) > 0);
}

export interface ScopeNoteOptions extends Omit<ResolveSetupOptions, 'scope'> {
  scope: SetupScope;
  name?: string;
}

/**
 * One line per wizard target whose entry is already registered in the OTHER
 * scope (user vs workspace), saying which of the two that client will use once
 * this run has written its own (#872). Copilot: the order `--mcp-precedence`
 * reports (listCopilotPrecedence): files from the working directory up, closest
 * first, then `$COPILOT_HOME/mcp-config.json`, so the workspace `.mcp.json`
 * wins when the client starts in that folder. Claude Code documents project
 * scope over user scope. Codex documents neither order, only that it reads the
 * project file for a trusted project. Claude Desktop has no workspace file.
 */
export function otherScopeNotes(options: ScopeNoteOptions): string[] {
  const name = options.name ?? 'index-server';
  const other: SetupScope = options.scope === 'user' ? 'workspace' : 'user';
  const lines: string[] = [];
  for (const wizardTarget of normalizeWizardTargets(options.targets)) {
    const spec = WIZARD_TARGETS[wizardTarget];
    if (spec.user === spec.workspace) continue;
    const [otherFile] = resolveSetupTargets({ ...options, targets: [wizardTarget], scope: other });
    const [thisFile] = resolveSetupTargets({ ...options, targets: [wizardTarget], scope: options.scope });
    let defined = false;
    try {
      defined = fs.existsSync(otherFile.path) && readExistingEntry(otherFile, name) !== undefined;
    } catch {
      defined = false; // an unreadable file is reported by its own plan line when it is a target
    }
    if (!defined) continue;
    const workspaceFile = options.scope === 'workspace' ? thisFile.path : otherFile.path;
    const userFile = options.scope === 'user' ? thisFile.path : otherFile.path;
    const which =
      wizardTarget === 'copilot' ? `Copilot uses the workspace entry (${workspaceFile}) when it starts in that folder, because files closer to the working directory take precedence over ${userFile}; elsewhere it uses the user entry`
        : wizardTarget === 'claude-code' ? `Claude Code uses the project entry (${workspaceFile}) in that folder, because project scope takes precedence over user scope (${userFile}); elsewhere it uses the user entry`
          : `Codex reads ${workspaceFile} only for a trusted project, and its documentation does not say which definition of the same name wins over ${userFile}`;
    lines.push(`note: "${name}" is also registered for ${spec.label} in ${other} scope (${otherFile.path}). ${which}.`);
  }
  return lines;
}

/** L3: the files whose entry or action differs between the reviewed plan and the one about to be applied. */
export function planDrift(reviewed: SetupPlanItem[], final: SetupPlanItem[]): string[] {
  const key = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const out: string[] = [];
  for (const item of final) {
    const before = reviewed.find(r => key(r.target.path) === key(item.target.path));
    if (!before) out.push(`${item.target.path} was not in the reviewed plan`);
    else if (before.action !== item.action || canonical(before.entry) !== canonical(item.entry)) out.push(item.target.path);
  }
  return out;
}

/** Review text for a legacy migration. Env and header values are masked. */
export function formatMigrationPlan(plan: MigrationPlanItem[]): string[] {
  const lines: string[] = [];
  for (const item of plan) {
    lines.push(`VS Code Local ${item.source.scope} entry "${item.name}"`);
    lines.push(`  from:   ${item.source.path}`);
    lines.push(`  to:     ${item.destination.path}`);
    lines.push(`  status: ${item.status}${item.error ? ` (${item.error})` : ''}`);
    for (const blocker of item.conversion.blockers) lines.push(`  needs attention: ${blocker.field}: ${blocker.reason}`);
    for (const note of item.conversion.notes) lines.push(`  note: ${note.field}: ${note.reason}`);
    if (item.conversion.entry) lines.push(`  entry:  ${JSON.stringify(maskEntry(item.conversion.entry))}`);
    if (item.secretFields) {
      // #872: names only; the value is never printed.
      for (const line of describeWorkspaceSecrets(item.destination, item.secretFields, { userScopeHint: 'index-server --setup --scope user writes the Copilot user file' })) lines.push(`  ⚠️  ${line}`);
      lines.push(`  ⚠️  To migrate with a reference instead, change each value in ${item.source.path} to \${env:NAME}, set NAME in your environment, and run the migration again: it is written as \${NAME}.`);
    }
  }
  return lines;
}
