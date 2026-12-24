#!/usr/bin/env node
/**
 * uninstall-wizard.mjs — uninstall / clean wizard for Index Server (#872).
 *
 * Removes the index-server entry from every MCP client file the setup wizard
 * writes (GitHub Copilot user and workspace, Claude Code user and project,
 * Claude Desktop, Codex user and project) and from the legacy VS Code Local
 * files; deletes data under the base directory; uninstalls the package.
 * Plan first: nothing is removed until Apply is chosen and confirmed, or
 * --write is given. The catalog, revision history, database and backups are
 * protected: deleted only after a separate confirmation or --delete-data.
 * The plan and the removals live in src/services/mcpConfig/uninstallPlan.ts.
 *
 * Usage:
 *   npx @jagilber-org/index-server --uninstall
 *   index-server --uninstall
 *   node scripts/build/uninstall-wizard.mjs --non-interactive --remove mcp --write
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import * as inquirer from '@inquirer/prompts';
import { defaultUserRoot } from './setup-wizard-paths.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const require = createRequire(import.meta.url);
const uninstallPlan = require(path.join(ROOT, 'dist', 'services', 'mcpConfig', 'uninstallPlan'));
const setupPlan = require(path.join(ROOT, 'dist', 'services', 'mcpConfig', 'setupPlan'));
const wizardLock = require(path.join(ROOT, 'dist', 'services', 'mcpConfig', 'wizardLock'));

const PKG_NAME = '@jagilber-org/index-server';

function fwd(p) { return p.replace(/\\/g, '/'); }

function findNpmCli() {
  if (process.env.npm_execpath) return process.env.npm_execpath;
  const candidates = [
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function runNpm(args, opts = {}) {
  const npmCli = findNpmCli();
  if (npmCli) return execFileSync(process.execPath, [npmCli, ...args], opts);
  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  return execFileSync(npmBin, args, opts);
}

const NOTHING_REMOVED = 'Nothing was removed.';

/** Ctrl+C, end of input, or an aborted prompt: inquirer's own error names. */
function isPromptExit(err) {
  return ['ExitPromptError', 'AbortPromptError', 'CancelPromptError'].includes(err?.name);
}

const HELP = `Usage: uninstall-wizard.mjs [options]

Interactive mode (needs a terminal):
  npx @jagilber-org/index-server --uninstall
  index-server --uninstall
  node scripts/build/uninstall-wizard.mjs

  Lists every MCP client file that registers index-server, asks what to remove,
  shows the plan, then Plan only (default), Apply (asks to confirm), Back or
  Cancel. Cancel, Ctrl+C or end of input remove nothing.

Non-interactive mode (prints the plan; removes only with --write):
  node scripts/build/uninstall-wizard.mjs --non-interactive [options]
    --root <dir>         Base directory (default: platform user dir)
    --workspace <dir>    Folder for .mcp.json, .codex/config.toml and .vscode/mcp.json
                         (default: INDEX_SERVER_MCP_CONFIG_ROOT, else the current folder)
    --all                Every client entry, the unprotected data, the global package
                         and the stale local install. Never the protected data.
    --remove <list>      Comma-separated:
                           clients   mcp (all), mcp-copilot, mcp-claude-code,
                                     mcp-claude-desktop, mcp-codex, mcp-vscode-legacy
                                     (old names mcp-copilot-cli, mcp-claude, mcp-vscode-global)
                           data      env, certs, logs, metrics, model-cache, embeddings,
                                     state, feedback, messaging, audit
                           protected instructions, sqlite, backups, base  (need --delete-data)
                                     base = everything index-server created in --root,
                                     by name, then the folder only if it is left empty
                           packages  npm-global, stale-local
    --delete-data        Allow deleting the catalog, revision history, database and backups
    --write              Apply. Alias --apply. Without it nothing is removed.

Data is deleted only from a recognisable index-server data folder, never from a
drive root, your home folder or a folder containing it, the current folder, a
repository or a system folder. Links are removed, never followed. Every path is
listed in the plan.

Only the index-server entry is removed from a client file; other servers and
comments stay, and the file is backed up first.

Exit codes: 0 done (or plan printed), 1 a removal failed, 2 bad option or no terminal, 130 cancelled.`;

/** L2: one wizard applies at a time. */
function applyLocked(plan) {
  const lock = wizardLock.acquireWizardLock('index-server uninstall');
  if ('heldBy' in lock) {
    console.error(`Another index-server wizard is applying changes: ${lock.heldBy}. ${NOTHING_REMOVED} Run the uninstaller again when it has finished.`);
    return 1;
  }
  try {
    return applyPlan(plan);
  } finally {
    lock.release();
  }
}

function applyPlan(plan) {
  const results = uninstallPlan.applyUninstallPlan(plan, { workspace: workspaceRoot() });
  let failed = 0;
  for (const r of results) {
    if (r.ok) {
      console.log(`  ✅ ${r.kind === 'client' ? 'Removed index-server from' : 'Deleted'} ${fwd(r.path)}${r.backupPath ? `\n     📦 backup: ${fwd(r.backupPath)}` : ''}`);
    } else {
      failed++;
      console.error(`  ❌ ${fwd(r.path)}: ${r.error ?? 'failed'}`);
    }
  }
  if (plan.packages.includes('npm-global')) {
    try {
      console.log(`  🔧 npm uninstall -g ${PKG_NAME} …`);
      runNpm(['uninstall', '-g', PKG_NAME], { stdio: 'inherit', timeout: 120_000 });
      console.log(`  ✅ Uninstalled global package ${PKG_NAME}`);
    } catch (err) {
      failed++;
      console.error(`  ❌ Global uninstall failed: ${err.message}`);
    }
  }
  if (plan.packages.includes('stale-local')) {
    const staleLocal = path.join(os.homedir(), 'node_modules', '@jagilber-org', 'index-server');
    if (fs.existsSync(staleLocal)) {
      try {
        fs.rmSync(staleLocal, { recursive: true, force: true });
        console.log(`  ✅ Deleted stale local install: ${fwd(staleLocal)}`);
      } catch (err) {
        failed++;
        console.error(`  ❌ ${fwd(staleLocal)}: ${err.message}`);
      }
    }
  }
  console.log('\n  To re-run setup later: npx -y @jagilber-org/index-server@latest --setup\n');
  return failed > 0 ? 1 : 0;
}

function workspaceRoot(explicit) {
  return path.resolve(explicit || process.env.INDEX_SERVER_MCP_CONFIG_ROOT || process.cwd());
}

export async function main(argv = process.argv.slice(2)) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(HELP);
    return 0;
  }
  const args = uninstallPlan.parseUninstallArgs(argv);
  if (args.nonInteractive) {
    const root = args.root ?? defaultUserRoot();
    const plan = uninstallPlan.planUninstall({ root, workspace: workspaceRoot(args.workspace) }, args.selection);
    console.log('\n🗑️  Removal plan');
    for (const line of uninstallPlan.formatUninstallPlan(plan)) console.log(`  ${line}`);
    if (plan.refused) {
      // Review B1: data was asked for in a folder index-server will not delete from.
      console.error(`\n${plan.refused} ${NOTHING_REMOVED} Pass the index-server data folder with --root.`);
      return 2;
    }
    if (!args.write) {
      console.log(`\nPlan only. ${NOTHING_REMOVED} Add --write to apply.`);
      return 0;
    }
    console.log('');
    return applyLocked(plan);
  }
  if (!process.stdin.isTTY) {
    console.error('No terminal: the interactive uninstall needs one. Nothing was removed.');
    console.error('For automation: index-server --uninstall --non-interactive --remove mcp [--write]. See --uninstall --help.');
    return 2;
  }
  let outcome;
  try {
    outcome = await uninstallPlan.runUninstallInteractive(inquirer, console, { defaultRoot: defaultUserRoot(), workspace: workspaceRoot() });
  } catch (err) {
    if (!isPromptExit(err)) throw err;
    console.log(`\nCancelled. ${NOTHING_REMOVED}`);
    return 130;
  }
  if (outcome.action !== 'apply') {
    console.log(`\n${outcome.action === 'plan' ? 'Plan only.' : 'Cancelled.'} ${NOTHING_REMOVED}`);
    return 0;
  }
  console.log('');
  return applyLocked(outcome.plan);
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
    if (err instanceof uninstallPlan.SetupUsageError || err?.constructor?.name === 'SetupUsageError') {
      console.error(err.message);
      process.exitCode = 2;
      return;
    }
    // R2-S2: one line, no stack: a parser's message can quote a client file's secrets.
    console.error(`Uninstall wizard error: ${setupPlan.describeParseError(err)}`);
    process.exitCode = 1;
  });
}
