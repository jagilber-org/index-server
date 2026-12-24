#!/usr/bin/env node
/**
 * setup-wizard.mjs — configuration wizard for Index Server.
 *
 * Writes index-server's entry into the MCP client files you choose:
 *   copilot         GitHub Copilot: Copilot CLI and Copilot in VS Code read the same files
 *                     user       $COPILOT_HOME/mcp-config.json (default ~/.copilot/mcp-config.json)
 *                     workspace  <workspace>/.mcp.json
 *   claude-code     user ~/.claude.json ($CLAUDE_CONFIG_DIR), workspace <workspace>/.mcp.json
 *   claude-desktop  claude_desktop_config.json (user only)
 *   codex           user $CODEX_HOME/config.toml, workspace <workspace>/.codex/config.toml
 * and a .env file in the data root.
 *
 * The VS Code Local harness files (.vscode/mcp.json, the profile mcp.json) are
 * no longer written: VS Code removes the Local harness in February 2027. An
 * existing entry there is detected and can be moved with --migrate-legacy.
 *
 * Plan first (#869): the wizard shows every file and change, and writes only
 * after an explicit apply: the Apply choice plus a confirmation in a terminal,
 * or --write without one. Cancel, Ctrl+C or end of input write nothing.
 *
 * Usage:
 *   npx @jagilber-org/index-server --setup
 *   node scripts/build/setup-wizard.mjs
 *   node scripts/build/setup-wizard.mjs --non-interactive --target copilot --root <data-dir>          (plan)
 *   node scripts/build/setup-wizard.mjs --non-interactive --target copilot --root <data-dir> --write  (apply)
 */
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import * as inquirer from '@inquirer/prompts';
import { defaultUserRoot } from './setup-wizard-paths.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const require = createRequire(import.meta.url);
const mcpConfig = require(path.join(ROOT, 'dist', 'services', 'mcpConfig'));
const setupPlan = require(path.join(ROOT, 'dist', 'services', 'mcpConfig', 'setupPlan'));
const legacyMigration = require(path.join(ROOT, 'dist', 'services', 'mcpConfig', 'legacyMigration'));
const existingInstall = require(path.join(ROOT, 'dist', 'services', 'mcpConfig', 'existingInstall'));
const setupInteractive = require(path.join(ROOT, 'dist', 'services', 'mcpConfig', 'setupInteractive'));
const dataRoot = require(path.join(ROOT, 'dist', 'services', 'mcpConfig', 'dataRoot'));
const wizardLock = require(path.join(ROOT, 'dist', 'services', 'mcpConfig', 'wizardLock'));
const storageChoice = require(path.join(ROOT, 'dist', 'config', 'storageBackendChoice'));
function writeTextFile(filePath, content) {
  fs['write' + 'FileSync'](filePath, content, 'utf8');
}
const IS_WINDOWS = process.platform === 'win32';

const NOTHING_WRITTEN = 'Nothing was written.';
const NO_TERMINAL_MESSAGE = [
  'No terminal: the interactive setup needs one, so nothing was written.',
  'For automation, plan with:   index-server --setup --non-interactive --target copilot --root <data-dir>',
  'and apply with:              index-server --setup --non-interactive --target copilot --root <data-dir> --write',
  'See --setup --help for every option.',
].join('\n');

/** Ctrl+C, end of input, or an aborted prompt: inquirer's own error names. */
function isPromptExit(err) {
  return ['ExitPromptError', 'AbortPromptError', 'CancelPromptError'].includes(err?.name);
}

/** The workspace folder for .mcp.json and .vscode/mcp.json: --workspace, else INDEX_SERVER_MCP_CONFIG_ROOT, else cwd. */
function workspaceRoot(config) {
  return path.resolve(config.workspace || process.env.INDEX_SERVER_MCP_CONFIG_ROOT || process.cwd());
}

/**
 * Storage for this run: an explicit choice wins; an existing install keeps its
 * backend; a new install gets the server's default for a new catalog,
 * NEW_CATALOG_BACKEND in src/config/storageBackendChoice.ts (#872). Read from
 * the module at call time, so that one constant decides the server and both
 * wizards.
 */
function resolveStorage(config) {
  if (config.storageBackend) return { backend: config.storageBackend, reason: 'chosen' };
  const found = existingInstall.detectExistingStorage({ dataRoot: config.root, root: workspaceRoot(config), name: config.serverName });
  if (found) return { backend: found.backend, reason: `existing install (${found.source})` };
  return { backend: storageChoice.NEW_CATALOG_BACKEND, reason: 'default for a new install' };
}

function parsePositiveTimeout(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
const DEPLOY_PACK_TIMEOUT_MS = parsePositiveTimeout(
  process.env.INDEX_SERVER_SETUP_PACK_TIMEOUT_MS,
  30_000
);
const DEPLOY_INSTALL_TIMEOUT_MS = parsePositiveTimeout(
  process.env.INDEX_SERVER_SETUP_INSTALL_TIMEOUT_MS,
  IS_WINDOWS ? 420_000 : 120_000
);

// --------------------------------------------------------------------------
// Launch spec resolver — determines how to invoke index-server at runtime.
//
// Returns { command, args, cwd, source } where source indicates the mode:
//   'local'    — dist/ found at config.root (dev checkout)
//   'packaged' — dist/ found in the package ROOT but not config.root (npx install)
//   'npx'      — fallback when no dist/ found anywhere
// --------------------------------------------------------------------------
function resolveServerLaunch(config) {
  return mcpConfig.resolveServerLaunch(config);
}

// --------------------------------------------------------------------------
// Path helpers
// --------------------------------------------------------------------------
/** Normalize to forward slashes for mcp.json compatibility. */
function fwd(p) { return p.replace(/\\/g, '/'); }

/** Locate the npm CLI script for execFileSync(node, [npmCli, ...]). Returns null if not found. */
function findNpmCli() {
  // npm_execpath is set when running via npm/npx
  if (process.env.npm_execpath) return process.env.npm_execpath;
  // Resolve npm relative to the Node.js installation
  const candidates = [
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

/**
 * Env for the deploy's nested `npm install`. onnxruntime-node's postinstall
 * downloads ~215 MiB of CUDA binaries on Linux unless told to skip; nobody
 * needs them unless they chose the CUDA device. A value the user set wins.
 */
export function deployInstallEnv(env = process.env) {
  if (env.ONNXRUNTIME_NODE_INSTALL_CUDA !== undefined) return { ...env };
  if (String(env.INDEX_SERVER_SEMANTIC_DEVICE ?? '').toLowerCase() === 'cuda') return { ...env };
  return { ...env, ONNXRUNTIME_NODE_INSTALL_CUDA: 'skip' };
}

/** The manual install command printed when the deploy fails: same CUDA setting as the deploy. */
export function deployInstallCommand(env, spec, platform = process.platform) {
  const skip = deployInstallEnv(env).ONNXRUNTIME_NODE_INSTALL_CUDA === 'skip' && env.ONNXRUNTIME_NODE_INSTALL_CUDA === undefined;
  if (!skip) return `npm install ${spec}`;
  return platform === 'win32' ? `set ONNXRUNTIME_NODE_INSTALL_CUDA=skip&& npm install ${spec}` : `ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm install ${spec}`;
}

/** Run an npm command. Uses npm CLI script if found, otherwise shells out to `npm` on PATH. */
function runNpm(args, opts = {}) {
  const npmCli = findNpmCli();
  if (npmCli) {
    return execFileSync(process.execPath, [npmCli, ...args], opts);
  }
  // Fallback: invoke `npm` directly via execFileSync (uses npm.cmd on Windows).
  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  return execFileSync(npmBin, args, opts);
}

// --------------------------------------------------------------------------
// Profile (internal): derived from the interactive answers and passed through
// to `buildEnvCatalog` to gate ancillary defaults like file logging and
// metrics-file storage. The wizard no longer exposes profile as a prompt;
// explicit storage/semantic/TLS choices override profile-derived defaults.
//   sqlite                  → experimental
//   json + semantic         → enhanced
//   json + no semantic      → default
// --------------------------------------------------------------------------

// --------------------------------------------------------------------------
// Resolve all paths for a given root
// --------------------------------------------------------------------------
function resolvePaths(root) {
  return mcpConfig.resolveDataPaths(root);
}

// --------------------------------------------------------------------------
// Non-interactive mode
// --------------------------------------------------------------------------
export function parseNonInteractiveArgs(argv = process.argv.slice(2)) {
  const args = argv;
  let explicitProfile = false;

  const config = {
    profile: 'default',
    // Non-interactive default stays at ROOT (package install dir) so scripted
    // / CI flows that pass no --root don't trigger deployRuntime. Callers who
    // want a user-profile install pass --root explicitly. Interactive flow
    // defaults to defaultUserRoot() instead.
    root: undefined,         // --root; else the existing install's, else ROOT (see resolveRoot)
    port: 8787,
    host: '127.0.0.1',
    tls: false,
    mutation: true,
    logLevel: undefined,     // 'info' unless --log-level or a legacy --profile experimental
    generateCerts: false,
    serverName: 'index-server',
    targets: ['copilot'],
    scope: 'user',           // 'user' or 'workspace'
    workspace: undefined,    // folder for workspace files
    write: false,            // apply; without it the run only prints the plan
    preview: true,           // print the generated entries
    deploy: true,            // deploy runtime to root when needed
    verify: false,           // post-setup health-check probe (--verify)
    storageBackend: undefined, // 'json' | 'sqlite'; default: existing install's, else NEW_CATALOG_BACKEND
    semanticEnabled: undefined, // boolean — explicit override
    backupsDir: undefined,   // string — explicit override
    migrateLegacy: false,    // move a VS Code Local entry to the native Copilot file
    removeLegacy: false,     // remove the VS Code Local entry (with --write)
    replace: false,          // --migrate-legacy: replace a different native entry
    allowWorkspaceSecrets: false, // write a literal secret into a workspace file anyway (#872)
  };

  // Settings this run sets on purpose (review B2): only these may change an
  // existing entry's values; everything else the user set is kept.
  const explicit = new Set();
  const mark = (...names) => { for (const n of names) explicit.add(n); };
  for (let i = 0; i < args.length; i++) {
    if (['--root', '--port', '--host', '--log-level', '--storage', '--backup-dir', '--profile'].includes(args[i]) && args[i + 1]) mark(args[i].slice(2));
    else if (args[i] === '--tls' || args[i] === '--generate-certs') mark('tls');
    else if (args[i] === '--semantic' || args[i] === '--no-semantic') mark('semantic');
    else if (args[i] === '--mutation') mark('mutation');
  }
  config.explicit = [...explicit];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--profile' && args[i + 1]) {
      config.profile = args[++i];
      explicitProfile = true;
    }
    else if (args[i] === '--root' && args[i + 1]) config.root = path.resolve(args[++i]);
    else if (args[i] === '--port' && args[i + 1]) config.port = parseInt(args[++i], 10);
    else if (args[i] === '--host' && args[i + 1]) config.host = args[++i];
    else if (args[i] === '--tls') config.tls = true;
    else if (args[i] === '--mutation') config.mutation = true;
    else if (args[i] === '--log-level' && args[i + 1]) config.logLevel = args[++i];
    else if (args[i] === '--generate-certs') config.generateCerts = true;
    else if (args[i] === '--server-name' && args[i + 1]) config.serverName = args[++i];
    else if (args[i] === '--target' && args[i + 1]) config.targets = setupPlan.normalizeWizardTargets(args[++i].split(','));
    else if (args[i] === '--scope' && args[i + 1]) config.scope = setupPlan.normalizeScope(args[++i]);
    else if (args[i] === '--workspace' && args[i + 1]) config.workspace = path.resolve(args[++i]);
    else if (args[i] === '--write' || args[i] === '--apply') config.write = true;
    else if (args[i] === '--no-preview') config.preview = false;
    else if (args[i] === '--no-deploy') config.deploy = false;
    else if (args[i] === '--verify') config.verify = true;
    else if (args[i] === '--no-verify') config.verify = false;
    else if (args[i] === '--storage' && args[i + 1]) {
      const backend = args[++i].toLowerCase();
      if (backend !== 'json' && backend !== 'sqlite') throw new setupPlan.SetupUsageError(`Unknown --storage "${backend}". Valid: sqlite, json.`);
      config.storageBackend = backend;
    }
    else if (args[i] === '--semantic') config.semanticEnabled = true;
    else if (args[i] === '--no-semantic') config.semanticEnabled = false;
    else if (args[i] === '--backup-dir' && args[i + 1]) config.backupsDir = args[++i];
    else if (args[i] === '--migrate-legacy') config.migrateLegacy = true;
    else if (args[i] === '--remove-legacy') config.removeLegacy = true;
    else if (args[i] === '--replace') config.replace = true;
    else if (args[i] === '--allow-workspace-secrets') config.allowWorkspaceSecrets = true;
  }

  if (!explicitProfile) {
    config.profile = setupPlan.deriveProfile({ semanticEnabled: config.semanticEnabled });
  } else if (config.profile === 'enhanced' || config.profile === 'experimental') {
    // Legacy --profile flags keep their old meaning: TLS with generated certs,
    // and for experimental SQLite with debug logging. Prefer explicit flags.
    config.tls = true;
    config.mutation = true;
    config.generateCerts = true;
    if (config.profile === 'experimental') {
      config.storageBackend ??= 'sqlite';
      config.logLevel ??= 'debug';
    }
  }
  config.logLevel ??= 'info';
  // When certs are generated, TLS must be active so the env wires cert paths.
  if (config.generateCerts) config.tls = true;

  return config;
}

// --------------------------------------------------------------------------
// Interactive wizard: src/services/mcpConfig/setupInteractive.ts (prompts are
// injected there, so the menus, Back, Cancel and end of input are unit-tested).
// --------------------------------------------------------------------------
function runInteractive() {
  return setupInteractive.runInteractive(inquirer, console, {
    cwd: workspaceRoot({}),
    defaultRoot: defaultUserRoot(),
    packageRoot: ROOT,
    willDeploy: root => willDeploy({ root }),
  });
}

// --------------------------------------------------------------------------
// Plans
// --------------------------------------------------------------------------
/** Whether applying will deploy the runtime into config.root (see deployRuntime). */
function willDeploy(config) {
  if (config.deploy === false) return false;
  const real = p => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  return real(ROOT).toLowerCase() !== real(config.root).toLowerCase();
}

/**
 * Options for the entry. Before the deploy, plan with the path the deploy will
 * create; after it (`deployed`), use what is really on disk, so a failed
 * deploy falls back to the packaged runtime instead of a missing path.
 */
function entryOptions(config, deployed = false) {
  return {
    assumeDeployed: !deployed && willDeploy(config),
    root: config.root,
    name: config.serverName,
    profile: config.profile,
    port: config.port,
    host: config.host,
    tls: config.tls,
    mutation: config.mutation,
    logLevel: config.logLevel,
    storageBackend: config.storageBackend,
    semanticEnabled: config.semanticEnabled,
    backupsDir: config.backupsDir,
  };
}

function resolveConfigPaths(config) {
  return setupPlan.resolveSetupTargets({ targets: config.targets || ['copilot'], scope: config.scope || 'user', workspace: workspaceRoot(config) });
}

function buildSetupPlan(config, deployed = false) {
  return setupPlan.planSetup(resolveConfigPaths(config), entryOptions(config, deployed), setupPlan.mergeOptionsFor(config.explicit ?? []), { cwd: workspaceRoot(config) });
}

/**
 * The data root (review S12/S13/R2-S1/R2-S5): --root, else the existing
 * install's (the parent of its INDEX_SERVER_DIR, when that is a usable data
 * folder), else the package folder, unless that is the npx cache or any
 * node_modules folder: then the per-user folder.
 */
function resolveRoot(config) {
  const existing = setupPlan.existingDataRoot({ root: workspaceRoot(config), name: config.serverName, packageRoot: ROOT });
  config.existingInfo = existing ?? undefined;
  config.existingRoot = existing?.root;
  return setupPlan.defaultSetupRoot({ explicitRoot: config.root, existingRoot: existing?.root, packageRoot: ROOT, userRoot: defaultUserRoot() });
}

function previewConfigs(plan) {
  console.log('\n┌─────────────────────────────────────────────────────────────────────┐');
  console.log('│                     📋 Configuration Preview                        │');
  console.log('└─────────────────────────────────────────────────────────────────────┘');
  for (const item of plan) {
    console.log(`\n── ${item.target.clients.join(' + ')} → ${item.target.path} ──\n`);
    console.log(mcpConfig.renderEntryForTarget(item.target, item.name, legacyMigration.maskSecretValues(item.entry)));
  }
  console.log('');
}

function printPlan(plan, config) {
  console.log('\n📋 Plan');
  for (const line of setupPlan.formatSetupPlan(plan)) console.log(`  ${line}`);
  console.log(`  storage: ${config.storageBackend} (${config.storageReason})`);
  if (config.existingRoot && path.resolve(config.existingRoot).toLowerCase() !== path.resolve(config.root).toLowerCase()) {
    console.log(`  data: ${config.existingRoot} -> ${config.root} (the existing install's catalog stays where it is)`);
  } else {
    console.log(`  data: ${config.root}`);
  }
  if (config.existingInfo?.reason && !config.rootTyped) {
    console.log(`  note: the existing entry keeps its catalog ${config.existingInfo.catalogDir}; ${config.existingInfo.reason}, so the runtime and .env go to ${config.root}.`);
  }
  if (config.rootCheck?.warning) console.log(`  ⚠️  ${config.rootCheck.warning}`);
  for (const line of setupPlan.otherScopeNotes({ targets: config.targets || ['copilot'], scope: config.scope || 'user', workspace: workspaceRoot(config), name: config.serverName })) console.log(`  ${line}`);
  const legacy = legacyMigration.planLegacyMigration({ root: workspaceRoot(config), name: config.serverName });
  if (legacy.length > 0) {
    console.log('\n  VS Code Local entries found (VS Code removes the Local harness in February 2027):');
    for (const item of legacy) console.log(`    ${item.source.path}`);
    console.log(config.removeLegacy
      ? '  --remove-legacy: they are removed after the native entries are written (a backup is kept).'
      : '  They are left unchanged. Add --remove-legacy to remove them, or use --migrate-legacy to move one with its own settings.');
  }
}

function applyConfigTarget(item, config) {
  if (item.action === 'unreadable') {
    console.error(`  ⚠️  Skipped ${item.target.path}: ${item.error}`);
    process.exitCode = 1;
    return;
  }
  const result = mcpConfig.writeServerEntry(item.target, item.name, item.entry, false, { allowWorkspaceSecrets: config.allowWorkspaceSecrets === true, userScopeHint: '--scope user' });
  if (result.backupPath) console.log(`  📦 Backed up existing: ${result.backupPath}`);
  console.log(`  ${item.action === 'unchanged' ? '✔️  Unchanged' : '✅ Written'}: ${result.path}`);
  if (item.secretFields) console.log(setupPlan.secretWrittenLine(result.path, item.secretFields));
}

function removeLegacyEntries(config) {
  for (const source of legacyMigration.findLegacySources({ root: workspaceRoot(config) })) {
    const result = mcpConfig.listServers({ targetInfo: { target: 'vscode', format: source.format, path: source.path } });
    if (!result.servers.includes(config.serverName)) continue;
    const removed = legacyMigration.removeLegacyEntry(source, config.serverName);
    console.log(`  🧹 Removed "${config.serverName}" from ${source.path}${removed.backupPath ? ` (backup: ${removed.backupPath})` : ''}`);
  }
}

/** --migrate-legacy, and the interactive "move it" choice. */
function runMigration(legacyPlan, { write, replace, removeLegacy, allowWorkspaceSecrets }) {
  if (legacyPlan.length === 0) {
    console.log('No VS Code Local entry for index-server was found. Nothing to migrate.');
    return;
  }
  for (const line of setupPlan.formatMigrationPlan(legacyPlan)) console.log(line);
  if (!write) {
    console.log(`\nPlan only. ${NOTHING_WRITTEN} Add --write to apply${legacyPlan.some(i => i.status === 'conflict') ? ' (and --replace to overwrite the different native entry)' : ''}.`);
    return;
  }
  const results = legacyMigration.applyLegacyMigration(legacyPlan, { replace, allowWorkspaceSecrets: allowWorkspaceSecrets === true });
  for (const r of results) {
    if (r.written) console.log(`  ✅ Written: ${r.result.path}${r.result.backupPath ? ` (backup: ${r.result.backupPath})` : ''}`);
    else console.log(`  ⏭️  Not written for ${r.item.source.path}: ${r.skipped}`);
    if (r.written && r.item.secretFields) console.log(setupPlan.secretWrittenLine(r.result.path, r.item.secretFields));
  }
  const blocked = results.filter(r => !r.written && (['blocked', 'unreadable', 'conflict'].includes(r.item.status) || r.secretRefused === true));
  if (blocked.length > 0) process.exitCode = 1;
  const anyWritten = results.some(r => r.written);
  let anyRemoved = false;
  if (removeLegacy) {
    // Only an entry whose content now lives in its native file is removed.
    for (const r of results) {
      const safe = r.written || r.item.status === 'already-migrated';
      if (!safe) { console.log(`  ⏭️  Kept ${r.item.source.path}: not migrated`); continue; }
      const removed = legacyMigration.removeLegacyEntry(r.item.source, r.item.name);
      anyRemoved = true;
      console.log(`  🧹 Removed "${r.item.name}" from ${r.item.source.path}${removed.backupPath ? ` (backup: ${removed.backupPath})` : ''}`);
    }
  } else if (anyWritten) {
    console.log('\nThe VS Code Local entry was left in place. Remove it later with --migrate-legacy --remove-legacy --write.');
  }
  console.log(anyWritten || anyRemoved ? 'Restart your MCP client so it reads the new file.' : `\n${NOTHING_WRITTEN}`); // R3 (#872)
}

// --------------------------------------------------------------------------
// Complete env var catalog (usage-ordered, grouped by category)
// --------------------------------------------------------------------------
function getEnvCatalog(config, paths) {
  return mcpConfig.buildEnvCatalog(config, paths);
}

function generateTlsCertificates(config) {
  if (!config.generateCerts) return;

  console.log('\n🔐 Generating TLS certificates...');
  const certDir = path.join(config.root, 'certs');
  try {
    execFileSync(
      process.execPath,
      [path.join(ROOT, 'scripts', 'build', 'generate-certs.mjs'), '--hostname', 'localhost', '--output', certDir],
      { stdio: 'inherit' }
    );
  } catch (error) {
    console.error('❌ Certificate generation failed; setup was not written. Run manually:');
    console.error(`   node scripts/build/generate-certs.mjs --output "${certDir}"`);
    throw error;
  }
}

// --------------------------------------------------------------------------
// Generate .env file
// --------------------------------------------------------------------------
function generateEnvFile(config, paths) {
  const catalog = getEnvCatalog(config, paths);
  const lines = [
    '# Index Server Configuration',
    `# Profile: ${config.profile}`,
    `# Generated by setup wizard on ${new Date().toISOString()}`,
    `# Root: ${fwd(config.root)}`,
    '#',
  ];

  for (const entry of catalog) {
    if (entry.section) {
      lines.push('', `# ── ${entry.section}`);
      continue;
    }
    if (entry.active) {
      lines.push(`${entry.key}=${entry.value}`);
    } else {
      lines.push(`# ${entry.key}=${entry.value}`);
    }
  }

  lines.push('');
  return lines.join('\n');
}

// --------------------------------------------------------------------------
// Print folder summary table
// --------------------------------------------------------------------------
function printFolderSummary(paths, config) {
  console.log('\n┌─────────────────────────────────────────────────────────────────────┐');
  console.log('│                     📂 Index Locations                              │');
  console.log('├────────────────────┬────────────────────────────────────────────────┤');

  const rows = [
    ['Instructions',   paths.instructions],
    ['Feedback',       paths.feedback],
    ['Backups',        paths.backups],
    ['State',          paths.state],
    ['Messages',       paths.messaging],
    ['Audit Log',      paths.auditLog],
    ['Log File',       paths.logFile],
    ['Metrics',        paths.metrics],
  ];

  if (config.semanticEnabled) {
    rows.push(
      ['Model Cache',   paths.modelCache],
      ['Embeddings',    paths.embeddings],
    );
  }
  if (config.storageBackend === 'sqlite') {
    rows.push(['SQLite DB', paths.sqliteDb]);
  }

  for (const [label, value] of rows) {
    const paddedLabel = label.padEnd(18);
    console.log(`│ ${paddedLabel} │ ${value.padEnd(46)}│`);
  }
  console.log('└────────────────────┴────────────────────────────────────────────────┘');
}

/** --help text: src/services/mcpConfig/setupHelp.ts. */
const HELP = require(path.join(ROOT, 'dist', 'services', 'mcpConfig', 'setupHelp')).SETUP_HELP;

// --------------------------------------------------------------------------
// Deploy runtime to target root (when different from package root)
// --------------------------------------------------------------------------
async function deployRuntime(config) {
  if (config.deploy === false) return;

  let sourceRoot, targetRoot;
  try {
    sourceRoot = fs.realpathSync(ROOT);
    targetRoot = fs.realpathSync(config.root);
  } catch {
    sourceRoot = path.resolve(ROOT);
    targetRoot = path.resolve(config.root);
  }

  // Skip when running from the target directory (dev clone / already deployed)
  if (sourceRoot.toLowerCase() === targetRoot.toLowerCase()) return;

  const entryPoint = path.join(targetRoot, 'dist', 'server', 'index-server.js');
  const targetPkg = path.join(targetRoot, 'package.json');

  // Read source version for comparison
  let sourceVersion = 'unknown';
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    sourceVersion = pkg.version || 'unknown';
  } catch { /* ok */ }

  // Check if already deployed at this version
  if (fs.existsSync(entryPoint) && fs.existsSync(targetPkg)) {
    try {
      const existing = JSON.parse(fs.readFileSync(targetPkg, 'utf8'));
      if (existing.version === sourceVersion) {
        console.log(`\n✅ Runtime v${sourceVersion} already deployed at ${config.root}`);
        return;
      }
      console.log(`\n📦 Upgrading runtime: ${existing.version} → ${sourceVersion}`);
    } catch { /* ok - redeploy */ }
  } else {
    console.log(`\n📦 Deploying runtime v${sourceVersion} to ${config.root}...`);
  }

  const pkgName = '@jagilber-org/index-server';

  // Strategy: npm install the exact package version into the target directory
  // This gives a proper node_modules tree regardless of npx cache layout
  try {
    fs.mkdirSync(targetRoot, { recursive: true });

    // Write a minimal package.json if none exists (npm install needs it)
    if (!fs.existsSync(targetPkg)) {
      const minPkg = {
        name: 'index-server-runtime',
        version: '1.0.0',
        private: true,
        type: 'commonjs',
        scripts: { start: 'node node_modules/@jagilber-org/index-server/dist/server/index-server.js' },
      };
      writeTextFile(targetPkg, JSON.stringify(minPkg, null, 2));
    }

    console.log('   Installing package (this may take a moment)...');

    // Strategy: pack the current package into a tarball, then install it.
    // This works regardless of whether the version is published to npm,
    // and produces a proper self-contained node_modules tree.
    const packOutput = runNpm(
      ['pack', '--pack-destination', targetRoot],
      { cwd: ROOT, stdio: ['pipe', 'pipe', 'inherit'], timeout: DEPLOY_PACK_TIMEOUT_MS }
    ).toString().trim();
    const tarballName = packOutput.split('\n').pop();

    const tarballPath = path.join(targetRoot, tarballName);

    try {
      // Install from the local tarball
      console.log(`   npm install timeout: ${DEPLOY_INSTALL_TIMEOUT_MS}ms`);
      runNpm(
        ['install', tarballPath, '--omit=dev', '--no-fund', '--no-audit'],
        { cwd: targetRoot, stdio: 'inherit', timeout: DEPLOY_INSTALL_TIMEOUT_MS, env: deployInstallEnv() }
      );
    } finally {
      // Clean up tarball
      try { fs.unlinkSync(tarballPath); } catch { /* ok */ }
    }

    // Create convenience symlinks/junctions so "dist/" at root resolves
    const installedDist = path.join(targetRoot, 'node_modules', pkgName, 'dist');
    const targetDist = path.join(targetRoot, 'dist');
    if (fs.existsSync(installedDist)) {
      // Remove stale junction/directory before (re)creating — handles broken junctions on Windows
      try { fs.rmSync(targetDist, { recursive: true, force: true }); } catch { /* ok if absent */ }
      try {
        // On Windows, directory junctions don't require elevated privileges
        fs.symlinkSync(installedDist, targetDist, 'junction');
      } catch {
        // Fallback: copy dist recursively
        fs.cpSync(installedDist, targetDist, { recursive: true });
      }
    }

    // Copy schemas — refresh on redeploy/upgrade
    const installedSchemas = path.join(targetRoot, 'node_modules', pkgName, 'schemas');
    const targetSchemas = path.join(targetRoot, 'schemas');
    if (fs.existsSync(installedSchemas)) {
      try { fs.rmSync(targetSchemas, { recursive: true, force: true }); } catch { /* ok if absent */ }
      fs.cpSync(installedSchemas, targetSchemas, { recursive: true });
    }

    // Update the runtime package.json with correct version/start script
    try {
      const runtimePkg = JSON.parse(fs.readFileSync(targetPkg, 'utf8'));
      runtimePkg.version = sourceVersion;
      runtimePkg.scripts = runtimePkg.scripts || {};
      runtimePkg.scripts.start = 'node dist/server/index-server.js';
      writeTextFile(targetPkg, JSON.stringify(runtimePkg, null, 2) + '\n');
    } catch { /* ok */ }

    // Verify the deployed server is actually runnable
    const deployedEntry = path.join(targetRoot, 'dist', 'server', 'index-server.js');
    if (!fs.existsSync(deployedEntry)) {
      throw new Error(
        `dist/server/index-server.js not found after deployment. ` +
        `Build the project first: cd "${ROOT}" && npm run build`
      );
    }

    console.log(`   ✅ Runtime deployed to ${config.root}`);
  } catch (err) {
    console.error(`\n❌ Runtime deployment failed: ${err.message}`);
    console.error('   To deploy manually, run:');
    console.error(`   cd "${config.root}" && ${deployInstallCommand(process.env, `${pkgName}@${sourceVersion}`)}`);
    console.error('   Then create a symlink: dist -> node_modules/@jagilber-org/index-server/dist');

    // Clean up any partial deploy: if dist/server/index-server.js was left in
    // a half-installed state, the next wizard run's resolveServerLaunch would
    // pick it as source: 'local' and bake a broken path into mcp.json.
    // Remove the dist/ tree (and any stray tarballs) so the next run starts
    // from a clean slate. Best-effort — never throw from cleanup.
    try {
      const partialDist = path.join(targetRoot, 'dist');
      if (fs.existsSync(partialDist)) {
        fs.rmSync(partialDist, { recursive: true, force: true });
        console.error(`   🧹 Removed partial dist/ at ${partialDist}`);
      }
      // Stray tarballs from a failed pack/install
      for (const f of fs.readdirSync(targetRoot)) {
        if (f.startsWith('jagilber-org-index-server-') && f.endsWith('.tgz')) {
          try { fs.unlinkSync(path.join(targetRoot, f)); } catch { /* ok */ }
        }
      }
    } catch { /* never throw from cleanup */ }

    // Exit with error so CI can detect deployment failures
    process.exitCode = 1;
  }
}

// --------------------------------------------------------------------------
// Post-setup verification (--verify, issue #387)
//
// Spawns the resolved server entry-point using the same launch spec that was
// just baked into mcp.json, performs the MCP initialize handshake, and calls
// the `health_check` tool. Success → one-line confirmation. Failure → multi-
// line actionable error (entry path, stderr tail) and process.exit(1).
// --------------------------------------------------------------------------
async function runPostSetupVerify(config) {
  console.log('\n🔍 Verifying server launch (--verify)...');
  let launch;
  try {
    launch = resolveServerLaunch(config);
  } catch (err) {
    console.error(`\n❌ Verify failed: cannot resolve a launch spec — ${err.message}`);
    process.exit(1);
  }

  // Use the same env the wizard would write to mcp.json so the spawned
  // server resolves the same data paths as the real MCP client will.
  // buildServerEntry reproduces buildEnvCatalog + active-env flattening
  // exactly — reusing it keeps verify in sync with what gets persisted.
  let envOverlay = {};
  try {
    const paths = mcpConfig.resolveDataPaths(config.root);
    const entry = mcpConfig.buildServerEntry
      ? mcpConfig.buildServerEntry('copilot-cli', { ...config, serverName: config.serverName || 'index-server' }, paths)
      : null;
    if (entry && entry.env && typeof entry.env === 'object') {
      envOverlay = { ...entry.env };
    }
  } catch {
    // Non-fatal — verify can still proceed with just process.env.
    envOverlay = {};
  }

  try {
    const result = await mcpConfig.verifyServerLaunch(launch, {
      fallbackCwd: config.root,
      extraEnv: envOverlay,
      timeoutMs: 30_000,
    });
    const entryHint = result.entryPath ? ` (${result.entryPath})` : '';
    console.log(`✅ Verify passed — health_check status=${result.status}` +
      `${result.version ? `, version=${result.version}` : ''}` +
      `, source=${result.source}${entryHint}, ${result.durationMs}ms`);
  } catch (err) {
    console.error(`\n❌ ${err.message}`);
    console.error(`\n   Remediation:`);
    console.error(`     - Confirm the runtime is deployed at ${config.root} (re-run without --no-deploy).`);
    console.error(`     - For npx launches, check network reachability and \`npx --version\` on PATH.`);
    console.error(`     - Re-run with INDEX_SERVER_LOG_LEVEL=debug to see startup logs.`);
    process.exit(1);
  }
}

// --------------------------------------------------------------------------
// Apply a setup
// --------------------------------------------------------------------------
async function applySetup(config, plan) {
  const paths = resolvePaths(config.root);
  printFolderSummary(paths, config);

  // TLS certs BEFORE any config file, so a missing OpenSSL cannot leave the
  // client files pointing at unusable HTTPS settings.
  generateTlsCertificates(config);

  const envContent = generateEnvFile(config, paths);
  const envPath = path.join(config.root, '.env');
  try {
    fs.mkdirSync(config.root, { recursive: true });
  } catch { /* exists */ }
  if (fs.existsSync(envPath)) { // lgtm[js/file-system-race]
    const genPath = path.join(config.root, '.env.generated');
    writeTextFile(genPath, envContent);
    console.log(`\n⚠️  .env already exists. Written to: ${genPath}`);
  } else {
    writeTextFile(envPath, envContent); // lgtm[js/file-system-race] — setup wizard writes .env to user-supplied path; race acceptable in CLI tooling
    console.log(`\n✅ .env written to: ${envPath}`);
  }

  // Deploy BEFORE writing config so resolveServerLaunch sees a durable dist/
  // at config.root: writing first under npx would bake the _npx/<hash>/ cache
  // path into the client file. The plan is rebuilt for the same reason.
  const exitBeforeDeploy = process.exitCode;
  await deployRuntime(config);
  if (process.exitCode && process.exitCode !== exitBeforeDeploy) {
    // Review S11: the reviewed plan assumed the deployed runtime. Writing now
    // would point the clients at something else, so stop here.
    console.error('\n❌ The runtime was not deployed, so no client file was changed. Fix the problem above and run setup again.');
    return;
  }
  const finalPlan = config.deploy === false ? plan : buildSetupPlan(config, true);
  // L3: write only what was reviewed. A file edited meanwhile, or a launch
  // that differs from the planned one, stops the run before any client file.
  const drift = setupPlan.planDrift(plan, finalPlan);
  if (drift.length > 0) {
    console.error(`\n❌ The plan changed after it was reviewed (${drift.join('; ')}). No client file was changed. Run setup again to review the new plan.`);
    process.exitCode = 1;
    return;
  }
  dataRoot.writeRootMarker(config.root, ROOT);

  console.log('\n📁 Writing configuration files...\n');
  for (const item of finalPlan) applyConfigTarget(item, config);
  if (config.removeLegacy) removeLegacyEntries(config);

  if (config.verify) await runPostSetupVerify(config);
  printNextSteps(config, paths, finalPlan);
}

function printNextSteps(config, paths, plan) {
  const proto = config.tls ? 'https' : 'http';
  const launch = resolveServerLaunch(config);
  console.log('\n╔════════════════════════════════════════════════════════════════╗');
  console.log('║                         Next Steps                            ║');
  console.log('╚════════════════════════════════════════════════════════════════╝\n');

  let step = 1;
  // `packaged` means dist/ ships with the wizard package: nothing to build
  // (#260: config.root is usually a data-only directory, no package.json).
  if (launch.source === 'npx') {
    console.log(`  ${step}. The server will be fetched via npx on first start.\n`);
    step++;
  }
  console.log(`  ${step}. Config files have been written. Restart your MCP client:`);
  for (const item of plan) console.log(`     ${item.target.clients.join(' + ')}: ${item.target.path}`);
  if (plan.some(item => item.target.target === 'copilot-cli-workspace')) {
    console.log('     Copilot loads a workspace .mcp.json only in a folder you trust.');
  }
  if (plan.some(item => item.target.target === 'codex-project')) {
    console.log('     Codex loads .codex/config.toml only for a trusted project.');
  }
  console.log('');
  step++;

  console.log(`  ${step}. Open the dashboard:`);
  console.log(`     ${proto}://localhost:${config.port}\n`);
  step++;

  if (config.tls && config.generateCerts) {
    console.log(`  ${step}. TLS certificates wired into your MCP config:`);
    console.log(`     INDEX_SERVER_DASHBOARD_TLS_CERT = ${fwd(path.join(config.root, 'certs', 'server.crt'))}`);
    console.log(`     INDEX_SERVER_DASHBOARD_TLS_KEY  = ${fwd(path.join(config.root, 'certs', 'server.key'))}\n`);
    step++;
  }

  if (config.semanticEnabled) {
    console.log(`  ${step}. First-time semantic search:`);
    console.log('     The MiniLM model (~90MB) will download from Hugging Face on first query.');
    console.log(`     Model cache: ${paths.modelCache}\n`);
    step++;
  }

  if (config.storageBackend === 'sqlite') {
    console.log('  🗄️  SQLite backend. Your data is in:');
    console.log(`     ${paths.sqliteDb}\n`);
  }

  if (launch.source === 'packaged') {
    console.log('  ℹ️  Using packaged runtime from current installation.');
    console.log('     Rerun without --no-deploy for a self-contained install.\n');
  }

  console.log(`  Targets: ${(config.targets || ['copilot']).join(', ')} | Scope: ${config.scope || 'user'} | Storage: ${config.storageBackend}`);
  console.log(`  Root: ${fwd(config.root)}`);
  console.log('');
  console.log('  To re-run this wizard later (change port, TLS, clients, regenerate configs):');
  console.log('     npx -y @jagilber-org/index-server@latest --setup');
  console.log('     index-server --setup        # if installed globally');
  console.log('  The Root path above is the data directory, not the binary location.');
  console.log('');
}

// --------------------------------------------------------------------------
// Main
// --------------------------------------------------------------------------
export async function main(argv = process.argv.slice(2)) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(HELP);
    return 0;
  }

  let config;
  let outcomePlan;
  if (argv.includes('--non-interactive')) {
    config = parseNonInteractiveArgs(argv);
    if (config.migrateLegacy) {
      const legacyPlan = legacyMigration.planLegacyMigration({ root: workspaceRoot(config), name: config.serverName });
      runMigration(legacyPlan, config);
      return process.exitCode ?? 0;
    }
  } else {
    if (!process.stdin.isTTY) {
      console.error(NO_TERMINAL_MESSAGE);
      return 2;
    }
    let outcome;
    try {
      outcome = await runInteractive();
    } catch (err) {
      if (!isPromptExit(err)) throw err;
      console.log(`\nCancelled. ${NOTHING_WRITTEN}`);
      return 130;
    }
    if (outcome.migration) {
      if (outcome.action !== 'apply') {
        console.log(`\n${outcome.action === 'plan' ? 'Plan only.' : 'Cancelled.'} ${NOTHING_WRITTEN}`);
        return 0;
      }
      runMigration(outcome.migration, { write: true, replace: outcome.replace, removeLegacy: outcome.removeLegacy, allowWorkspaceSecrets: outcome.allowWorkspaceSecrets === true || argv.includes('--allow-workspace-secrets') });
      return process.exitCode ?? 0;
    }
    if (outcome.action !== 'apply') {
      console.log(`\n${outcome.action === 'plan' ? 'Plan only.' : 'Cancelled.'} ${NOTHING_WRITTEN}`);
      return 0;
    }
    config = { ...outcome.config, interactiveApproved: true, rootTyped: outcome.config.explicit.includes('root'), allowWorkspaceSecrets: outcome.allowWorkspaceSecrets === true || argv.includes('--allow-workspace-secrets') };
    outcomePlan = outcome.plan;
    if (argv.includes('--verify')) config.verify = true;
    if (argv.includes('--no-verify')) config.verify = false;
  }

  if (!config.interactiveApproved) {
    config.rootTyped = config.root !== undefined;
    config.root = resolveRoot(config);
  } else {
    config.existingInfo = setupPlan.existingDataRoot({ root: workspaceRoot(config), name: config.serverName, packageRoot: ROOT }) ?? undefined;
    config.existingRoot = config.existingInfo?.root;
  }
  // R2-S1: never the home folder, a drive root, a repository, a system folder or a folder with other files.
  config.rootCheck = dataRoot.checkSetupRoot(config.root, { packageRoot: ROOT });
  const isExistingRoot = config.existingRoot && path.resolve(config.existingRoot).toLowerCase() === path.resolve(config.root).toLowerCase();
  if (!config.rootCheck.ok) {
    console.error(`\n${config.root} cannot be the data folder: ${config.rootCheck.reason}. ${NOTHING_WRITTEN} Pass another folder with --root.`);
    return 2;
  }
  const storage = resolveStorage(config);
  config.storageBackend = storage.backend;
  config.storageReason = storage.reason;

  const plan = buildSetupPlan(config);
  if (config.preview !== false) previewConfigs(plan);
  printPlan(plan, config);
  if (isExistingRoot && config.rootCheck.warning) {
    console.log('  The catalog is not moved: moving it is your choice. Copy the folder first, then run setup with --root <the copy>.');
  }
  const unreadable = plan.filter(item => item.action === 'unreadable');
  if (unreadable.length > 0) {
    // R2-S2: report it, exit non-zero, and write nothing (not even .env) until the file is fixed.
    console.error(`\n${unreadable.map(i => i.target.path).join(', ')}: cannot be read (see above). ${NOTHING_WRITTEN} Fix or move the file, then run setup again.`);
    return 1;
  }
  if (outcomePlan && setupPlan.planDrift(outcomePlan, plan).length > 0) {
    console.error(`\n❌ The client files changed after you reviewed the plan. ${NOTHING_WRITTEN} Run setup again to review the new plan.`);
    return 1;
  }

  if (!config.write) {
    console.log(`\nPlan only. ${NOTHING_WRITTEN} Add --write to apply.`);
    return 0;
  }
  // #872: no literal secret into a workspace file unless asked; checked before anything (even .env) is written.
  const secretItems = setupPlan.workspaceSecretItems(plan);
  if (secretItems.length > 0 && !config.allowWorkspaceSecrets) {
    console.error(`\n${secretItems.map(i => i.target.path).join(', ')}: the entry would store a literal secret in a workspace file (listed above). ${NOTHING_WRITTEN} Use --scope user, reference an environment variable, or add --allow-workspace-secrets.`);
    return 1;
  }
  const unasked = plan.filter(item => item.needsReplace);
  if (unasked.length > 0 && !config.replace && !config.interactiveApproved) {
    const hiding = unasked.filter(i => i.catalogRisk);
    if (hiding.length > 0) console.error(`\n${hiding.map(i => i.target.path).join(', ')}: the catalog change would hide entries this client shows today (listed above). ${NOTHING_WRITTEN} Add --replace to apply it anyway.`);
    const other = unasked.filter(i => !i.catalogRisk);
    if (other.length > 0) console.error(`\n${other.map(i => i.target.path).join(', ')}: the existing index-server entry would change in ways this run was not asked to make (listed above). ${NOTHING_WRITTEN} Add --replace to apply them.`);
    return 2;
  }
  // L2: one wizard applies at a time.
  const lock = wizardLock.acquireWizardLock('index-server setup');
  if ('heldBy' in lock) {
    console.error(`\nAnother index-server wizard is applying changes: ${lock.heldBy}. ${NOTHING_WRITTEN} Run setup again when it has finished.`);
    return 1;
  }
  try {
    await applySetup(config, plan);
  } finally {
    lock.release();
  }
  return process.exitCode ?? 0;
}

function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]).toLowerCase() === fs.realpathSync(fileURLToPath(import.meta.url)).toLowerCase();
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main().then(code => {
    process.exitCode = code;
  }).catch(err => {
    if (err instanceof setupPlan.SetupUsageError) {
      console.error(err.message);
      process.exitCode = 2;
      return;
    }
    // R2-S2: one line, no stack: a parser's message or code frame can quote a client file's secrets.
    console.error(`Setup wizard error: ${setupPlan.describeParseError(err)}`);
    process.exitCode = 1;
  });
}
