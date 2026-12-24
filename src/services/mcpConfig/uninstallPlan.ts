/**
 * The uninstall wizard's plan (#872): where index-server is registered, what
 * data exists, and what a removal would do. The same rules as setup: plan
 * first, explicit apply, only the index-server entry is removed from a client
 * file (other servers and comments stay, the file is backed up), and nothing
 * is written without a terminal unless explicit options say so.
 *
 * Client files covered: every file the installer writes (Copilot user and
 * workspace, Claude Code user and project, Claude Desktop, Codex user and
 * project) and the legacy VS Code Local files (workspace `.vscode/mcp.json`,
 * the VS Code and Insiders profile `mcp.json`), so Local-harness users can
 * clean up.
 *
 * Protected data: the instruction catalog (with its `.revisions` history),
 * the SQLite database (which holds revision history for that backend), the
 * backups, and the whole base folder. They are removed only when the user
 * asks for them separately: `deleteProtected` (interactive: a second, default
 * No confirmation; non-interactive: `--delete-data`).
 */
import fs from 'fs';
import path from 'path';
import { getServer, removeServer, type McpOperationResult } from './index';
import { resolveDataPaths } from './flagCatalog';
import { STATE_ROOT } from '../../config/configUtils';
import { catalogRecordFile, defaultCatalogDbPath, legacyDbPath, storageChoiceDir } from '../../config/storageBackendChoice';
import { resolveConfigTargets, type McpClientTarget, type McpTargetInfo } from './paths';
import { SetupUsageError } from './setupPlan';
import { findExistingEntry } from './existingInstall';
import { WIZARD_ENV_HEADER, RUNTIME_PACKAGE_NAME, ROOT_MARKER, checkDataRoot, firstLine, foreignFiles, isInsideNodeModules, isInsideOrSame, isRuntimePackage, realOrResolved, samePath, type DataRootCheck } from './dataRoot';

export { SetupUsageError };
import type { SetupIo, SetupPrompts } from './setupInteractive';

export type UninstallClient = 'copilot' | 'claude-code' | 'claude-desktop' | 'codex' | 'vscode-legacy';
export const UNINSTALL_CLIENTS: UninstallClient[] = ['copilot', 'claude-code', 'claude-desktop', 'codex', 'vscode-legacy'];

const CLIENT_LABELS: Record<UninstallClient, string> = {
  copilot: 'GitHub Copilot',
  'claude-code': 'Claude Code',
  'claude-desktop': 'Claude Desktop',
  codex: 'OpenAI Codex',
  'vscode-legacy': 'VS Code Local (legacy)',
};

/** Each client's files: the mcpConfig target and scope that resolves them. */
const CLIENT_TARGETS: Record<UninstallClient, Array<{ target: McpClientTarget; scope?: 'repo' | 'global' }>> = {
  copilot: [{ target: 'copilot-cli' }, { target: 'copilot-cli-workspace' }],
  'claude-code': [{ target: 'claude-code' }, { target: 'copilot-cli-workspace' }],
  'claude-desktop': [{ target: 'claude' }],
  codex: [{ target: 'codex' }, { target: 'codex-project' }],
  'vscode-legacy': [{ target: 'vscode', scope: 'repo' }, { target: 'vscode', scope: 'global' }],
};

export interface UninstallLocations {
  /** Folder for workspace files (.mcp.json, .codex/config.toml, .vscode/mcp.json). Default: INDEX_SERVER_MCP_CONFIG_ROOT, else cwd. */
  workspace?: string;
  home?: string;
  appData?: string;
  copilotHome?: string;
  claudeConfigDir?: string;
  codexHome?: string;
  /** Server name. Default: index-server. */
  name?: string;
  /** The current folder, for the data-root guard. Default: process.cwd(). */
  cwd?: string;
}

export interface ClientFile {
  target: McpTargetInfo;
  /** Every client that reads this file (the workspace .mcp.json is shared). */
  clients: UninstallClient[];
  status: 'present' | 'absent' | 'unreadable';
  error?: string;
}

/** Every client file that exists on disk, with whether it holds the entry. Read-only. */
export function findClientFiles(loc: UninstallLocations): ClientFile[] {
  const name = loc.name ?? 'index-server';
  const files: ClientFile[] = [];
  for (const client of UNINSTALL_CLIENTS) {
    for (const { target, scope } of CLIENT_TARGETS[client]) {
      const infos = resolveConfigTargets({
        target, scope, root: loc.workspace, home: loc.home, appData: loc.appData,
        copilotHome: loc.copilotHome, claudeConfigDir: loc.claudeConfigDir, codexHome: loc.codexHome,
      });
      for (const info of infos) {
        if (!fs.existsSync(info.path)) continue;
        const known = files.find(f => path.resolve(f.target.path).toLowerCase() === path.resolve(info.path).toLowerCase());
        if (known) {
          if (!known.clients.includes(client)) known.clients.push(client);
          continue;
        }
        try {
          const got = getServer({ targetInfo: info, name });
          files.push({ target: info, clients: [client], status: got.server ? 'present' : 'absent' });
        } catch (error) {
          files.push({ target: info, clients: [client], status: 'unreadable', error: error instanceof Error ? error.message : String(error) });
        }
      }
    }
  }
  return files;
}

export type DataId = 'env' | 'certs' | 'logs' | 'metrics' | 'model-cache' | 'embeddings' | 'state' | 'feedback' | 'messaging' | 'audit' | 'instructions' | 'sqlite' | 'backups' | 'base';
export const PROTECTED_DATA: DataId[] = ['instructions', 'sqlite', 'backups', 'base'];
export type PackageId = 'npm-global' | 'stale-local';

export interface DataItem {
  id: DataId;
  label: string;
  paths: string[];
  protected: boolean;
  exists: boolean;
  /**
   * Folders outside the data folder that a path of this item may lie in: this
   * catalog's own database folder under the state root (S1). Every other path
   * must lie inside the data folder.
   */
  bases?: string[];
}

export { WIZARD_ENV_HEADER, RUNTIME_PACKAGE_NAME, checkDataRoot, type DataRootCheck };

/** The top-level folders whose contents are checked before they are deleted (R2-S3). */
const CHECKED_FOLDERS = ['certs', 'logs', 'metrics', 'feedback', 'backups', 'instructions', 'data'];

/** For a path directly in the data folder that index-server owns by name: files in it index-server did not write. */
function foreignIn(p: string, realRoot: string): string[] {
  const name = path.basename(p);
  if (!CHECKED_FOLDERS.includes(name) || !samePath(realOrResolved(path.dirname(p)), realRoot)) return [];
  return foreignFiles(p, name);
}

/** Every data path under the base folder, in display order, protected items last. Only names index-server creates. */
export function listDataItems(root: string): DataItem[] {
  const realRoot = realOrResolved(root);
  const p = resolveDataPaths(realRoot);
  const under = (...segments: string[]) => path.join(realRoot, ...segments);
  // .env files only when the wizard wrote them (S7): a .env of something else stays.
  const envFiles = ['.env', '.env.generated'].map(n => under(n)).filter(f => firstLine(f) === WIZARD_ENV_HEADER);
  // The deployed runtime only when its package.json is the wizard's.
  // S1: with INDEX_SERVER_SQLITE_PATH unset the server keeps this catalog's
  // database under the state root; ask the server's own path function where.
  // The shared pre-1.50 database (legacyDbPath) is never listed: other
  // catalogs may be in it.
  const catalogDb = defaultCatalogDbPath(STATE_ROOT, p.instructions);
  const catalogDbDir = path.dirname(catalogDb);
  const runtime = isRuntimePackage(under('package.json'))
    ? [under('package.json'), under('package-lock.json'), under('node_modules'), under('dist'), under('schemas')]
    : [];
  const items: Array<[DataId, string, string[]]> = [
    ['env', '.env file (written by setup)', envFiles],
    ['certs', 'TLS certificates', [under('certs')]],
    ['logs', 'Log files', [path.dirname(p.logFile)]],
    ['metrics', 'Metrics', [p.metrics]],
    ['model-cache', 'Semantic model cache', [p.modelCache]],
    ['embeddings', 'Embeddings (rebuilt on demand)', [p.embeddings, under('data', 'embeddings.db')]],
    ['state', 'Runtime state', [p.state]],
    ['feedback', 'Feedback entries', [p.feedback]],
    ['messaging', 'Messages', [p.messaging, under('data', 'messaging')]],
    ['audit', 'Audit log', [p.auditLog]],
    ['instructions', 'Instruction catalog and its revision history', [p.instructions]],
    ['sqlite', 'SQLite database (catalog and revision history)', [p.sqliteDb, `${p.sqliteDb}-wal`, `${p.sqliteDb}-shm`,
      catalogDb, `${catalogDb}-wal`, `${catalogDb}-shm`, path.join(catalogDbDir, 'catalog.json')]],
    ['backups', 'Backups', [p.backups]],
    ['base', 'Everything else index-server created in the base folder, then the folder if it is empty', [
      ...envFiles, under('certs'), under('logs'), p.metrics, under('data'), p.feedback, p.messaging, p.instructions, p.backups,
      p.flags, under(ROOT_MARKER), ...runtime, catalogDbDir, catalogRecordFile(STATE_ROOT, p.instructions),
    ]],
  ];
  return items.map(([id, label, paths]) => {
    const normalized = [...new Set(paths.map(x => path.resolve(x)))];
    const bases = id === 'sqlite' ? [catalogDbDir] : id === 'base' ? [path.dirname(catalogDbDir), storageChoiceDir(STATE_ROOT)] : undefined;
    return { id, label, paths: normalized, protected: PROTECTED_DATA.includes(id), exists: normalized.some(x => fs.existsSync(x)), ...(bases ? { bases } : {}) };
  });
}

export interface UninstallSelection {
  clients: UninstallClient[];
  data: DataId[];
  packages: PackageId[];
  /** The user asked separately to delete protected data. */
  deleteProtected: boolean;
}

export interface UninstallPlan {
  root: string;
  /** Files that hold the entry and belong to a selected client. */
  clientFiles: ClientFile[];
  /** Files of selected clients that could not be read: reported, never changed. */
  unreadable: ClientFile[];
  data: DataItem[];
  /** Protected items that were selected without deleteProtected: kept. */
  skippedProtected: DataId[];
  packages: PackageId[];
  /** Set when data was asked for but the base folder is refused: why nothing in it is removed. */
  refused?: string;
  /** What is deliberately kept, and why (the shared pre-1.50 database). */
  notes?: string[];
  /** Folders kept because they hold files index-server did not create (R2-S3), with up to five of those files. */
  kept?: Array<{ path: string; files: string[] }>;
}

/** What a removal would do. Read-only. */
export function planUninstall(loc: UninstallLocations & { root: string }, selection: UninstallSelection): UninstallPlan {
  const files = findClientFiles(loc).filter(f => f.clients.some(c => selection.clients.includes(c)));
  const check = selection.data.length > 0 ? checkDataRoot(loc.root, { home: loc.home, cwd: loc.cwd }) : { ok: true, real: loc.root };
  const items = check.ok ? listDataItems(loc.root) : [];
  const wanted = items.filter(i => selection.data.includes(i.id));
  const skippedProtected = selection.deleteProtected ? [] : wanted.filter(i => i.protected).map(i => i.id);
  // R2-S3: a folder index-server owns by name but that also holds other files is kept whole.
  const kept: Array<{ path: string; files: string[] }> = [];
  const data: DataItem[] = [];
  for (const item of wanted.filter(i => i.exists && (selection.deleteProtected || !i.protected))) {
    const paths = item.paths.filter(p => {
      const files = foreignIn(p, check.real);
      if (files.length === 0) return true;
      if (!kept.some(k => samePath(k.path, p))) kept.push({ path: p, files });
      return false;
    });
    if (paths.some(p => lexists(p))) data.push({ ...item, paths });
  }
  // R2-S5: a catalog inside the global package folder goes with `npm uninstall -g`; keep the package unless data deletion was asked.
  const packages = [...selection.packages];
  const inPackage = catalogInsidePackage(loc);
  const notes: string[] = keptShared(selection) ? [keptShared(selection)!] : [];
  if (inPackage && packages.includes('npm-global') && !selection.deleteProtected) {
    packages.splice(packages.indexOf('npm-global'), 1);
    notes.push(`Kept the global package: your catalog ${inPackage} is inside it, and npm uninstall -g would delete it. Copy the catalog elsewhere first, or add --delete-data.`);
  }
  return {
    root: loc.root,
    clientFiles: files.filter(f => f.status === 'present'),
    unreadable: files.filter(f => f.status === 'unreadable'),
    data,
    skippedProtected,
    packages,
    ...(check.ok ? {} : { refused: refusedText(loc.root, check) }),
    ...(notes.length ? { notes } : {}),
    ...(kept.length ? { kept } : {}),
  };
}

/** The catalog folder (from --root or the registered entry) when it lies inside an installed index-server package. */
function catalogInsidePackage(loc: UninstallLocations & { root: string }): string | undefined {
  const inside = (p: string) => isInsideNodeModules(p) && /[\\/]@jagilber-org[\\/]index-server([\\/]|$)/i.test(path.resolve(p));
  const fromEntry = findExistingEntry({ root: loc.workspace, home: loc.home, appData: loc.appData, copilotHome: loc.copilotHome, claudeConfigDir: loc.claudeConfigDir, codexHome: loc.codexHome, name: loc.name })?.env.INDEX_SERVER_DIR;
  for (const dir of [typeof fromEntry === 'string' ? fromEntry : undefined, path.join(loc.root, 'instructions')]) {
    if (dir && inside(dir) && fs.existsSync(dir)) return path.resolve(dir);
  }
  return undefined;
}

/** Why nothing in the folder is removed, and which index-server names in it the user can delete by hand. */
function refusedText(root: string, check: DataRootCheck): string {
  const known = ['.env', '.env.generated', 'package.json', 'node_modules', 'dist', 'schemas', 'instructions', 'data', 'backups', 'certs', 'logs', 'metrics', 'feedback', 'index-messaging', 'flags.json']
    .filter(n => lexists(path.join(check.real, n)));
  const hint = known.length > 0 && !/home folder|drive|system|repository|current folder/.test(check.reason ?? '')
    ? ` If it is an index-server folder, check and delete these by hand: ${known.join(', ')}.`
    : '';
  return `Data in ${root} not removed: ${check.reason}.${hint}`;
}

/** The shared pre-1.50 database is never removed: other catalogs may be in it. Said in the plan when it exists. */
function keptShared(selection: UninstallSelection): string | undefined {
  const shared = legacyDbPath(STATE_ROOT);
  if (!selection.data.some(d => d === 'sqlite' || d === 'base') || !fs.existsSync(shared)) return undefined;
  return `Kept: ${shared}, the shared database from before 1.50; other catalogs may be in it. Remove it by hand only if no catalog uses it.`;
}

export function formatUninstallPlan(plan: UninstallPlan): string[] {
  const lines: string[] = [...(plan.notes ?? [])];
  if (plan.clientFiles.length > 0) {
    lines.push('Remove the index-server entry from (other servers stay; each file is backed up first):');
    for (const f of plan.clientFiles) lines.push(`  ${f.clients.map(c => CLIENT_LABELS[c]).join(' + ')}: ${f.target.path}`);
  }
  for (const f of plan.unreadable) lines.push(`Cannot read ${f.target.path} (${f.error}); it will not be changed.`);
  if (plan.refused) lines.push(plan.refused);
  for (const k of plan.kept ?? []) {
    lines.push(`Kept ${k.path}: it also holds files index-server did not create (${k.files.join(', ')}${k.files.length >= 5 ? ', …' : ''}). Delete it by hand only if nothing in it is yours.`);
  }
  if (plan.data.length > 0) {
    lines.push('Delete (cannot be undone), only these paths; links are removed, never followed:');
    for (const d of plan.data) {
      lines.push(`  ${d.protected ? '⚠️  ' : ''}${d.label}:`);
      for (const p of d.paths.filter(x => lexists(x))) lines.push(`      ${p}`);
    }
    if (plan.data.some(d => d.id === 'base')) lines.push(`  then ${plan.root} itself, only if nothing else is left in it`);
  }
  if (plan.skippedProtected.length > 0) {
    lines.push(`Kept (protected; needs --delete-data or the separate confirmation): ${plan.skippedProtected.join(', ')}`);
  }
  for (const pkg of plan.packages) lines.push(pkg === 'npm-global' ? 'Run: npm uninstall -g @jagilber-org/index-server' : 'Delete the stale local install under ~/node_modules/@jagilber-org/index-server');
  if (lines.length === 0) lines.push('Nothing to remove.');
  return lines;
}

export interface UninstallResult {
  kind: 'client' | 'data';
  path: string;
  ok: boolean;
  backupPath?: string;
  error?: string;
}

/**
 * Removes the planned client entries and data paths. Packages are left to the
 * caller (they shell out to npm). A failure on one item is recorded and the
 * rest still run. Data: the root is checked again, each path must still lie
 * inside it, links and junctions are removed as links and never followed,
 * and the base folder itself is removed only when it is left empty.
 */
export function applyUninstallPlan(plan: UninstallPlan, loc: UninstallLocations & { home?: string; cwd?: string }): UninstallResult[] {
  const results: UninstallResult[] = [];
  for (const f of plan.clientFiles) {
    try {
      const r: McpOperationResult = removeServer({ targetInfo: f.target, name: loc.name ?? 'index-server' });
      results.push({ kind: 'client', path: f.target.path, ok: r.ok, backupPath: r.backupPath });
    } catch (error) {
      results.push({ kind: 'client', path: f.target.path, ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }
  if (plan.data.length === 0) return results;
  const check = checkDataRoot(plan.root, { home: loc.home, cwd: loc.cwd });
  if (!check.ok) {
    results.push({ kind: 'data', path: plan.root, ok: false, error: `not removed: ${check.reason}` });
    return results;
  }
  const done = new Set<string>();
  for (const d of plan.data) {
    for (const p of d.paths) {
      const key = path.resolve(p).toLowerCase();
      if (done.has(key) || !lexists(p)) continue;
      done.add(key);
      try {
        const foreign = foreignIn(p, check.real);
        if (foreign.length > 0) {
          results.push({ kind: 'data', path: p, ok: false, error: `kept: it now holds files index-server did not create (${foreign.join(', ')})` });
          continue;
        }
        const base = (d.bases ?? []).map(b => realOrResolved(b)).find(b => isInsideOrSame(realOrResolved(path.dirname(p)), b) || samePath(realOrResolved(p), b));
        removeInside(p, base && !isInsideOrSame(realOrResolved(path.dirname(p)), check.real) ? base : check.real);
        results.push({ kind: 'data', path: p, ok: true });
      } catch (error) {
        results.push({ kind: 'data', path: p, ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }
  if (plan.data.some(d => d.id === 'base') && fs.existsSync(check.real) && fs.readdirSync(check.real).length === 0) {
    fs.rmdirSync(check.real);
    results.push({ kind: 'data', path: check.real, ok: true });
  }
  return results;
}

function lexists(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/** Removes a link itself: a file link with unlink, a directory link or junction with rmdir. Its target is untouched. */
function removeLink(p: string): void {
  try {
    fs.unlinkSync(p);
  } catch {
    fs.rmdirSync(p);
  }
}

/**
 * Deletes `p`, which must lie inside `realRoot` (its parent is resolved and
 * checked). A link or junction is removed as a link; a directory is emptied
 * entry by entry with the same rules, then removed.
 */
function removeInside(p: string, realRoot: string): void {
  const parent = realOrResolved(path.dirname(p));
  if (!isInsideOrSame(parent, realRoot)) throw new Error(`${p} is outside ${realRoot}; not removed`);
  const target = path.join(parent, path.basename(p));
  const stat = fs.lstatSync(target);
  if (stat.isSymbolicLink()) {
    removeLink(target);
    return;
  }
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(target)) removeInside(path.join(target, name), realRoot);
    fs.rmdirSync(target);
    return;
  }
  fs.unlinkSync(target);
}

const CLIENT_ALIASES: Record<string, UninstallClient[]> = {
  mcp: UNINSTALL_CLIENTS,
  'mcp-copilot': ['copilot'], 'mcp-copilot-cli': ['copilot'],
  'mcp-claude-code': ['claude-code'],
  'mcp-claude-desktop': ['claude-desktop'], 'mcp-claude': ['claude-desktop'],
  'mcp-codex': ['codex'],
  'mcp-vscode-legacy': ['vscode-legacy'], 'mcp-vscode-global': ['vscode-legacy'], 'mcp-vscode': ['vscode-legacy'],
};
const DATA_IDS: DataId[] = ['env', 'certs', 'logs', 'metrics', 'model-cache', 'embeddings', 'state', 'feedback', 'messaging', 'audit', 'instructions', 'sqlite', 'backups', 'base'];

export interface UninstallArgs {
  nonInteractive: boolean;
  root?: string;
  workspace?: string;
  write: boolean;
  selection: UninstallSelection;
}

/** Parses the uninstall flags. Throws SetupUsageError (exit 2) for an unknown name or a protected one without --delete-data. */
export function parseUninstallArgs(argv: string[]): UninstallArgs {
  const selection: UninstallSelection = { clients: [], data: [], packages: [], deleteProtected: false };
  const out: UninstallArgs = { nonInteractive: argv.includes('--non-interactive'), write: false, selection };
  const names: string[] = [];
  let all = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root' && argv[i + 1]) out.root = path.resolve(argv[++i]);
    else if (a === '--workspace' && argv[i + 1]) out.workspace = path.resolve(argv[++i]);
    else if (a === '--write' || a === '--apply') out.write = true;
    else if (a === '--delete-data') selection.deleteProtected = true;
    else if (a === '--all') all = true;
    else if (a === '--remove' && argv[i + 1]) names.push(...argv[++i].split(',').map(s => s.trim()).filter(Boolean));
  }
  const add = <T>(list: T[], items: T[]) => { for (const item of items) if (!list.includes(item)) list.push(item); };
  if (all) {
    add(selection.clients, UNINSTALL_CLIENTS);
    add(selection.data, DATA_IDS.filter(id => !PROTECTED_DATA.includes(id)));
    add(selection.packages, ['npm-global', 'stale-local'] as PackageId[]);
  }
  for (const name of names) {
    if (CLIENT_ALIASES[name]) add(selection.clients, CLIENT_ALIASES[name]);
    else if ((DATA_IDS as string[]).includes(name)) add(selection.data, [name as DataId]);
    else if (name === 'npm-global' || name === 'stale-local') add(selection.packages, [name]);
    else throw new SetupUsageError(`Unknown --remove "${name}". Valid: mcp, ${Object.keys(CLIENT_ALIASES).filter(k => k !== 'mcp').join(', ')}, ${DATA_IDS.join(', ')}, npm-global, stale-local.`);
  }
  const protectedAsked = selection.data.filter(id => PROTECTED_DATA.includes(id));
  if (protectedAsked.length > 0 && !selection.deleteProtected) {
    throw new SetupUsageError(`${protectedAsked.join(', ')} hold your catalog, revision history or backups. To delete them, add --delete-data as well. Nothing was removed.`);
  }
  return out;
}

export type UninstallOutcome = { action: 'apply' | 'plan' | 'cancel'; root?: string; selection?: UninstallSelection; plan?: UninstallPlan };

export interface UninstallInteractiveOptions extends UninstallLocations {
  defaultRoot: string;
}

/**
 * The interactive flow. Writes nothing; an `apply` outcome carries the plan
 * for the caller to apply. A prompt that throws (Ctrl+C, end of input)
 * propagates.
 */
export async function runUninstallInteractive(prompts: SetupPrompts, io: SetupIo, options: UninstallInteractiveOptions): Promise<UninstallOutcome> {
  io.log('\n╔════════════════════════════════════════════════════════════════╗');
  io.log('║             Index Server — Uninstall / Clean Wizard           ║');
  io.log('╚════════════════════════════════════════════════════════════════╝\n');
  io.log('  Nothing is removed until you review the plan, choose Apply and confirm.\n');
  let previous: { root?: string; selection?: UninstallSelection } = {};
  for (;;) {
    const root = path.resolve(await prompts.input({ message: 'Base directory used by Index Server (data root)', default: previous.root ?? options.defaultRoot }));
    const loc = { ...options, root };
    const found = findClientFiles(loc);
    const present = found.filter(f => f.status === 'present');
    for (const f of found.filter(x => x.status === 'unreadable')) io.log(`  Cannot read ${f.target.path} (${f.error}); it will not be changed.`);
    let clients: UninstallClient[] = [];
    if (present.length === 0) {
      io.log('  index-server is not registered in any MCP client file.');
    } else {
      const chosen = await prompts.checkbox<string>({
        message: 'Remove the index-server entry from these files? (other servers stay; each file is backed up)',
        choices: present.map(f => ({ name: `${f.clients.map(c => CLIENT_LABELS[c]).join(' + ')} — ${f.target.path}`, value: f.target.path, checked: previous.selection ? previous.selection.clients.some(c => f.clients.includes(c)) : true })),
      });
      clients = UNINSTALL_CLIENTS.filter(c => present.some(f => chosen.includes(f.target.path) && f.clients.includes(c)));
    }

    const items = listDataItems(root);
    let protectedChosen: DataId[] = [];
    const wantProtected = await prompts.confirm({
      message: 'Also delete your catalog data (instructions, revision history, SQLite database, backups)?',
      default: false,
    });
    if (wantProtected) {
      protectedChosen = await prompts.checkbox<DataId>({
        message: 'Select catalog data to delete',
        choices: items.filter(i => i.protected).map(i => ({ name: `${i.label} — ${i.paths[0]}${i.exists ? '' : ' (not present)'}`, value: i.id })),
      });
      if (protectedChosen.length > 0) {
        const sure = await prompts.confirm({ message: `Permanently delete ${protectedChosen.join(', ')}? This cannot be undone.`, default: false });
        if (!sure) protectedChosen = [];
      }
    }
    const otherData = await prompts.checkbox<DataId>({
      message: 'Select other data to delete',
      choices: items.filter(i => !i.protected).map(i => ({ name: `${i.label} — ${i.paths[0]}${i.exists ? '' : ' (not present)'}`, value: i.id })),
    });
    const packages = await prompts.checkbox<PackageId>({
      message: 'Select package installations to remove',
      choices: [
        { name: 'Global npm package — npm uninstall -g @jagilber-org/index-server', value: 'npm-global' },
        { name: 'Stale local install under ~/node_modules', value: 'stale-local' },
      ],
    });

    const selection: UninstallSelection = { clients, data: [...protectedChosen, ...otherData], packages, deleteProtected: protectedChosen.length > 0 };
    const plan = planUninstall(loc, selection);
    io.log('');
    for (const line of formatUninstallPlan(plan)) io.log(line);
    io.log('');
    const action = await prompts.select<'plan' | 'apply' | 'back' | 'cancel'>({
      message: 'Review the removal above. What next?',
      choices: [
        { name: 'Plan only — remove nothing', value: 'plan' },
        { name: 'Apply — remove the items above', value: 'apply' },
        { name: 'Back — change the answers', value: 'back' },
        { name: 'Cancel', value: 'cancel' },
      ],
      default: 'plan',
    });
    if (action === 'back') { previous = { root, selection }; continue; }
    if (action !== 'apply') return { action, root, selection, plan };
    const count = plan.clientFiles.length + plan.data.length + plan.packages.length;
    const ok = await prompts.confirm({ message: `Remove ${count} item(s)? Client files are backed up; deleted data cannot be recovered.`, default: false });
    return ok ? { action: 'apply', root, selection, plan } : { action: 'cancel', root, selection, plan };
  }
}
