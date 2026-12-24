/**
 * The setup wizard's interactive flow (#869), with the prompt functions
 * injected so tests drive the real menus.
 *
 *   1. An existing VS Code Local entry is offered for migration first.
 *   2. Questions: storage, transport, semantic search, data root, backups,
 *      port, host, clients, scope (and workspace folder).
 *   3. The plan: every file and the change in it.
 *   4. Plan only (the default), Apply (then a confirmation), Back, or Cancel.
 *
 * Nothing here writes. The caller (`scripts/build/setup-wizard.mjs`) applies
 * an `apply` outcome. A prompt that throws (Ctrl+C, end of input) propagates,
 * and the caller reports that nothing was written.
 */
import path from 'path';
import { detectExistingStorage, findExistingEntry } from './existingInstall';
import { planLegacyMigration, type MigrationPlanItem } from './legacyMigration';
import { checkSetupRoot } from './dataRoot';
import { countText } from './catalogLocation';
import { deriveProfile, existingDataRoot, explicitEnvKeysFor, formatMigrationPlan, formatSetupPlan, otherScopeNotes, planSetup, resolveSetupTargets, WIZARD_TARGETS, type SetupPlanItem, type SetupScope, type WizardTarget, workspaceSecretItems } from './setupPlan';
import type { McpProfile } from './flagCatalog';
import { NEW_CATALOG_BACKEND } from '../../config/storageBackendChoice';

interface Choice<T> { name: string; value: T; checked?: boolean }

/** The subset of `@inquirer/prompts` the flow uses. */
export interface SetupPrompts {
  select<T>(options: { message: string; choices: Array<Choice<T>>; default?: T }): Promise<T>;
  checkbox<T>(options: { message: string; choices: Array<Choice<T>> }): Promise<T[]>;
  confirm(options: { message: string; default?: boolean }): Promise<boolean>;
  input(options: { message: string; default?: string; validate?: (value: string) => boolean | string }): Promise<string>;
}

export interface SetupIo {
  log(message?: string): void;
}

/** The settings the interactive questions ask: their values are this run's choices (review B2). */
export const INTERACTIVE_SETTINGS = ['root', 'port', 'host', 'tls', 'storage', 'semantic', 'backup-dir'];

export interface SetupAnswers {
  profile: McpProfile;
  root: string;
  serverName: string;
  port: number;
  host: string;
  tls: boolean;
  mutation: boolean;
  logLevel: string;
  generateCerts: boolean;
  targets: WizardTarget[];
  scope: SetupScope;
  workspace?: string;
  storageBackend: 'json' | 'sqlite';
  semanticEnabled: boolean;
  backupsDir?: string;
  write: boolean;
  preview: boolean;
  deploy: boolean;
  /**
   * Settings set on purpose: the questions whose answer differs from what was
   * offered for this install (R2-B1). Pressing Enter on an offered value
   * changes nothing that is already set.
   */
  explicit: string[];
}

export type SetupOutcome =
  | { action: 'apply' | 'plan' | 'cancel'; config?: SetupAnswers; migration?: undefined; plan?: SetupPlanItem[]; allowWorkspaceSecrets?: boolean }
  | { action: 'apply' | 'plan' | 'cancel'; migration: MigrationPlanItem[]; replace?: boolean; removeLegacy?: boolean; allowWorkspaceSecrets?: boolean };

/** #872: the interactive form of --allow-workspace-secrets, default No. */
function secretConfirmMessage(paths: string[]): string {
  return `${paths.join(', ')}: write the literal secret(s) listed above into this workspace file anyway? Teams commonly commit it; answer No to change the plan instead.`;
}

export interface InteractiveOptions {
  /** Folder searched for `.vscode/mcp.json`; the default workspace folder. */
  cwd: string;
  /** Default data root. */
  defaultRoot: string;
  /** Whether applying will deploy the runtime into this data root; the plan then shows the deployed path. */
  willDeploy?: (root: string) => boolean;
  /** The running package, which may be its own data folder (a source checkout). */
  packageRoot?: string;
  /** State root for the catalog decision; default: this process's. */
  stateRoot?: string;
  /** Test seams for the user files; default: the OS values. */
  home?: string;
  appData?: string;
  copilotHome?: string;
  claudeConfigDir?: string;
  codexHome?: string;
}

function homeOptions(options: InteractiveOptions) {
  return { home: options.home, appData: options.appData, copilotHome: options.copilotHome, claudeConfigDir: options.claudeConfigDir, codexHome: options.codexHome };
}

/** The plan for a set of answers. */
export function planForAnswers(answers: SetupAnswers, options: InteractiveOptions): SetupPlanItem[] {
  const targets = resolveSetupTargets({ targets: answers.targets, scope: answers.scope, workspace: answers.workspace ?? options.cwd, ...homeOptions(options) });
  return planSetup(targets, {
    root: answers.root,
    name: answers.serverName,
    profile: answers.profile,
    port: answers.port,
    host: answers.host,
    tls: answers.tls,
    mutation: answers.mutation,
    logLevel: answers.logLevel,
    storageBackend: answers.storageBackend,
    semanticEnabled: answers.semanticEnabled,
    backupsDir: answers.backupsDir,
    assumeDeployed: options.willDeploy?.(answers.root) ?? false,
  }, { explicitEnvKeys: explicitEnvKeysFor(answers.explicit), explicitLaunch: true }, { stateRoot: options.stateRoot, cwd: options.cwd });
}

async function askQuestions(prompts: SetupPrompts, io: SetupIo, options: InteractiveOptions, previous?: SetupAnswers): Promise<SetupAnswers> {
  // Review S12: a re-run starts from the existing install's answers, so
  // pressing Enter keeps its data folder, port and host.
  const existing = findExistingEntry({ root: options.cwd, ...homeOptions(options) });
  const existingEnv = (existing?.env ?? {}) as Record<string, unknown>;
  const existingInfo = existingDataRoot({ root: options.cwd, packageRoot: options.packageRoot, ...homeOptions(options) });
  const existingRoot = existingInfo?.root;
  if (existingInfo?.reason && !previous) {
    io.log(`  The existing index-server entry (${existingInfo.source}) keeps its catalog ${existingInfo.catalogDir}.`);
    io.log(`  ${existingInfo.reason}; the base directory below defaults to ${options.defaultRoot} instead.`);
  }
  if (existingInfo?.warning && !previous) io.log(`  ⚠️  ${existingInfo.warning}`);
  const envString = (key: string) => (typeof existingEnv[key] === 'string' ? existingEnv[key] as string : undefined);
  const detected = detectExistingStorage({ dataRoot: previous?.root ?? options.defaultRoot, root: options.cwd, ...homeOptions(options) });
  const current = (backend: 'json' | 'sqlite') => {
    if (detected?.backend === backend) return backend === 'json' ? ' (your current backend; switching needs a migration)' : ' (your current backend)';
    return backend === NEW_CATALOG_BACKEND && !detected ? ' (default for new installs)' : '';
  };
  const storageBackend = await prompts.select<'json' | 'sqlite'>({
    message: 'Storage backend',
    choices: [
      { name: `sqlite — one database file with revision history${current('sqlite')}`, value: 'sqlite' },
      { name: `json — one file per instruction${current('json')}`, value: 'json' },
    ],
    // A new install gets the server's own default for a new catalog: one constant decides both.
    default: previous?.storageBackend ?? detected?.backend ?? NEW_CATALOG_BACKEND,
  });

  const transport = await prompts.select<'http' | 'https'>({
    message: 'Dashboard transport',
    choices: [
      { name: 'http — plain HTTP (localhost only)', value: 'http' },
      { name: 'https — TLS with self-signed certs (auto-generated)', value: 'https' },
    ],
    default: (previous?.tls ?? envString('INDEX_SERVER_DASHBOARD_TLS') === '1') ? 'https' : 'http',
  });
  const tls = transport === 'https';

  const semanticEnabled = await prompts.confirm({
    message: 'Enable semantic search? It downloads the MiniLM model (~90 MB) from Hugging Face on first use',
    default: previous?.semanticEnabled ?? (envString('INDEX_SERVER_SEMANTIC_ENABLED') === undefined ? true : envString('INDEX_SERVER_SEMANTIC_ENABLED') === '1'),
  });

  const offeredRoot = existingRoot ?? options.defaultRoot;
  const root = path.resolve(await prompts.input({
    message: 'Base directory (all data paths resolve under this root)',
    default: previous?.root ?? offeredRoot,
    // R2-S1: never the home folder, a drive root, a repository, a system folder or a folder with other files.
    validate: (value: string) => {
      const check = checkSetupRoot(path.resolve(value || offeredRoot), { home: options.home, packageRoot: options.packageRoot });
      return check.ok ? true : `Not usable: ${check.reason}.`;
    },
  }));

  io.log('\n  ⚠️  Strongly recommended: place backups on a DIFFERENT drive or path than the base directory.');
  io.log('     Same-disk backups will not protect against drive failure, encryption, or volume loss.\n');
  const defaultBackup = path.join(root, 'backups').split(path.sep).join('/');
  const backupAnswer = (await prompts.input({
    message: 'Backup directory (defaults to <base>/backups; enter a path to override)',
    default: previous?.backupsDir ?? defaultBackup,
  })).trim();
  const normalizedBackup = backupAnswer.split('\\').join('/');
  const backupsDir = (!backupAnswer || normalizedBackup === defaultBackup) ? undefined : backupAnswer;

  const port = parseInt(await prompts.input({
    message: 'Dashboard port',
    default: String(previous?.port ?? envString('INDEX_SERVER_DASHBOARD_PORT') ?? 8787),
    validate: (v: string) => /^\d+$/.test(v) && +v > 0 && +v < 65536 ? true : 'Enter a valid port (1-65535)',
  }), 10);

  const host = await prompts.select<string>({
    message: 'Dashboard host',
    choices: [
      { name: '127.0.0.1 — localhost only (recommended)', value: '127.0.0.1' },
      { name: '0.0.0.0 — all network interfaces', value: '0.0.0.0' },
    ],
    default: previous?.host ?? envString('INDEX_SERVER_DASHBOARD_HOST') ?? '127.0.0.1',
  });

  const previousTargets = previous?.targets ?? ['copilot'];
  const targets = await prompts.checkbox<WizardTarget>({
    message: 'Which MCP clients should use index-server?',
    choices: (Object.keys(WIZARD_TARGETS) as WizardTarget[]).map(value => ({
      name: value === 'copilot' ? `${WIZARD_TARGETS[value].label} — recommended` : WIZARD_TARGETS[value].label,
      value,
      checked: previousTargets.includes(value),
    })),
  });
  if (targets.length === 0) targets.push('copilot');

  let scope: SetupScope = 'user';
  let workspace: string | undefined;
  if (targets.some(t => t !== 'claude-desktop')) {
    scope = await prompts.select<SetupScope>({
      message: 'Configuration scope',
      choices: [
        { name: 'User — your account, every folder (recommended)', value: 'user' },
        { name: 'Workspace — one project folder (.mcp.json, .codex/config.toml)', value: 'workspace' },
      ],
      default: previous?.scope ?? 'user',
    });
    if (scope === 'workspace') {
      workspace = path.resolve(await prompts.input({ message: 'Workspace folder', default: previous?.workspace ?? options.cwd }));
    }
  }

  // What this install already had, or the defaults for a new one: answering with these changes nothing.
  const same = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  const offered: Record<string, boolean> = {
    root: same(root, offeredRoot),
    storage: storageBackend === (detected?.backend ?? 'sqlite'),
    tls: tls === (envString('INDEX_SERVER_DASHBOARD_TLS') === '1'),
    semantic: semanticEnabled === (envString('INDEX_SERVER_SEMANTIC_ENABLED') === undefined ? true : envString('INDEX_SERVER_SEMANTIC_ENABLED') === '1'),
    'backup-dir': backupsDir === undefined,
    port: String(port) === (envString('INDEX_SERVER_DASHBOARD_PORT') ?? '8787'),
    host: host === (envString('INDEX_SERVER_DASHBOARD_HOST') ?? '127.0.0.1'),
  };
  const explicit = INTERACTIVE_SETTINGS.filter(setting => !offered[setting]);
  return {
    profile: deriveProfile({ semanticEnabled }),
    root, serverName: 'index-server', port, host, tls, mutation: true, logLevel: 'info', generateCerts: tls,
    targets, scope, workspace, storageBackend, semanticEnabled, backupsDir,
    write: false, preview: true, deploy: true, explicit,
  };
}

async function reviewMigration(prompts: SetupPrompts, io: SetupIo, legacyPlan: MigrationPlanItem[]): Promise<SetupOutcome> {
  io.log('');
  for (const line of formatMigrationPlan(legacyPlan)) io.log(line);
  io.log('');
  const action = await prompts.select<'plan' | 'apply' | 'cancel'>({
    message: 'Review the move above. What next?',
    choices: [
      { name: 'Plan only — write nothing', value: 'plan' },
      { name: 'Apply — write the native entry (backups are made first; the old entry stays)', value: 'apply' },
      { name: 'Cancel', value: 'cancel' },
    ],
    default: 'plan',
  });
  if (action !== 'apply') return { action, migration: legacyPlan };
  const conflict = legacyPlan.find(item => item.status === 'conflict');
  let replace = false;
  if (conflict) {
    replace = await prompts.confirm({
      message: `${conflict.destination.path} already has a different "${conflict.name}". Replace it with the migrated entry?`,
      default: false,
    });
  }
  const ok = await prompts.confirm({ message: 'Write the migrated entry now?', default: true });
  if (!ok) return { action: 'cancel', migration: legacyPlan };
  const secretItems = legacyPlan.filter(item => item.secretFields && (item.status === 'ready' || (item.status === 'conflict' && replace)));
  let allowWorkspaceSecrets = false;
  if (secretItems.length > 0) {
    allowWorkspaceSecrets = await prompts.confirm({ message: secretConfirmMessage(secretItems.map(i => i.destination.path)), default: false });
    if (!allowWorkspaceSecrets) return { action: 'cancel', migration: legacyPlan };
  }
  const removable = legacyPlan.find(item => item.status !== 'blocked' && item.status !== 'unreadable');
  let removeLegacy = false;
  if (removable) {
    removeLegacy = await prompts.confirm({
      message: `After writing, remove "${removable.name}" from the old VS Code Local file(s)? (a backup is kept; other servers stay)`,
      default: false,
    });
  }
  return { action: 'apply', migration: legacyPlan, replace, removeLegacy, ...(allowWorkspaceSecrets ? { allowWorkspaceSecrets } : {}) };
}

/** Runs the interactive flow and returns what the user chose. Writes nothing. */
export async function runInteractive(prompts: SetupPrompts, io: SetupIo, options: InteractiveOptions): Promise<SetupOutcome> {
  io.log('\n╔════════════════════════════════════════════════════════════════╗');
  io.log('║             Index Server — Configuration Wizard               ║');
  io.log('║      MCP instruction indexing for AI governance               ║');
  io.log('╚════════════════════════════════════════════════════════════════╝\n');

  const legacyPlan = planLegacyMigration({ root: options.cwd, home: options.home, appData: options.appData, copilotHome: options.copilotHome });
  if (legacyPlan.length > 0) {
    io.log('Found index-server in the VS Code Local harness, which VS Code removes in February 2027:');
    for (const item of legacyPlan) io.log(`  ${item.source.path}`);
    const choice = await prompts.select<'migrate' | 'setup' | 'cancel'>({
      message: 'What should happen to it?',
      choices: [
        { name: 'Move it to GitHub Copilot, keeping its settings (recommended)', value: 'migrate' },
        { name: 'Set up index-server with new settings instead', value: 'setup' },
        { name: 'Cancel', value: 'cancel' },
      ],
      default: 'migrate',
    });
    if (choice === 'cancel') return { action: 'cancel' };
    if (choice === 'migrate') return reviewMigration(prompts, io, legacyPlan);
  }

  let answers: SetupAnswers | undefined;
  for (;;) {
    answers = await askQuestions(prompts, io, options, answers);
    const plan = planForAnswers(answers, options);
    io.log('');
    for (const line of formatSetupPlan(plan)) io.log(line);
    for (const line of otherScopeNotes({ targets: answers.targets, scope: answers.scope, workspace: answers.workspace ?? options.cwd, name: answers.serverName, ...homeOptions(options) })) io.log(line);
    io.log('');
    const action = await prompts.select<'plan' | 'apply' | 'back' | 'cancel'>({
      message: 'Review the changes above. What next?',
      choices: [
        { name: 'Plan only — show the changes and write nothing', value: 'plan' },
        { name: 'Apply — write the changes (backups are made first)', value: 'apply' },
        { name: 'Back — change the answers', value: 'back' },
        { name: 'Cancel', value: 'cancel' },
      ],
      default: 'plan',
    });
    if (action === 'back') continue;
    if (action !== 'apply') return { action, config: answers, plan };
    // R3-1: a catalog change that could hide entries needs its own answer, default No, per client.
    for (const item of plan.filter(i => i.catalogRisk)) {
      const r = item.catalogRisk!;
      const keep = await prompts.confirm({
        message: `${item.target.clients.join(' + ')}: change this client's catalog from ${r.before.catalogDir} (${countText(r.before)}) to ${r.after.catalogDir} (${countText(r.after)})? It would no longer show ${r.lost === 'unknown' ? 'an unknown number of' : r.lost.length} of its entries (nothing is deleted).`,
        default: false,
      });
      if (!keep) return { action: 'cancel', config: answers, plan };
    }
    const secretItems = workspaceSecretItems(plan);
    let allowWorkspaceSecrets = false;
    if (secretItems.length > 0) {
      allowWorkspaceSecrets = await prompts.confirm({ message: secretConfirmMessage(secretItems.map(i => i.target.path)), default: false });
      if (!allowWorkspaceSecrets) return { action: 'cancel', config: answers, plan };
    }
    const replacing = plan.filter(item => item.action === 'replace entry').length;
    const writes = plan.filter(item => item.action !== 'unchanged' && item.action !== 'unreadable').length;
    const ok = await prompts.confirm({
      message: `Write ${writes} file(s)${replacing > 0 ? `, replacing ${replacing} existing index-server entr${replacing === 1 ? 'y' : 'ies'}` : ''}?`,
      default: replacing === 0,
    });
    if (!ok) return { action: 'cancel', config: answers };
    return { action: 'apply', config: { ...answers, write: true }, plan, ...(allowWorkspaceSecrets ? { allowWorkspaceSecrets } : {}) };
  }
}
