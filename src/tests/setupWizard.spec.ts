/**
 * Setup Wizard Tests — TDD RED Phase
 *
 * Tests the non-interactive mode of the setup wizard script.
 * Validates .env file generation with correct configuration.
 *
 * Constitution: TS-9 (test real code), TS-12 (>=5 cases)
 */
import { describe, it, expect, afterAll, afterEach, beforeAll } from 'vitest';
import { guardRepoEnvFiles } from './helpers/repoEnvFileGuard';
import { execFile, execSync, ExecSyncOptions, spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { diffConfigSurfaces, realConfigSurfaces, snapshotConfigSurfaces } from './helpers/realConfigGuard';

const EXEC_OPTS: ExecSyncOptions = { stdio: 'pipe', timeout: 60_000 };

// #758: every child this spec starts gets a temp profile. Overriding only
// HOME/USERPROFILE was not enough: on Windows the wizard derives the Claude
// Desktop and VS Code user paths from APPDATA. Measured: one run of this spec
// rewrote the real %APPDATA%Claudeclaude_desktop_config.json.generated.
// Every variable the wizard (via mcpConfig/paths.ts and config/configUtils.ts)
// can turn into a real path is set here. The env is built per call, not at
// module load, because the cert rows add Git's OpenSSL to process.env.PATH at
// runtime and the child must inherit that.
const SPEC_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-wizard-spec-home-'));

function tempProfileEnv(home: string): Record<string, string> {
  return {
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
    COPILOT_HOME: path.join(home, '.copilot'),
    // #872: Claude Code's and Codex's user files, and the workspace folder for
    // .mcp.json / .vscode/mcp.json, which defaults to the cwd (this checkout).
    CLAUDE_CONFIG_DIR: home,
    CODEX_HOME: path.join(home, '.codex'),
    INDEX_SERVER_MCP_CONFIG_ROOT: path.join(home, 'workspace'),
  };
}

function childEnv(home: string = SPEC_HOME, extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return { ...process.env, ...extra, ...tempProfileEnv(home) };
}

// The real-profile guard watches the real account's MCP config files for the
// whole file. Its final row fails on any create, modify or delete.
const realSurfaces = realConfigSurfaces();
let realBefore: Map<string, string>;
beforeAll(() => { realBefore = snapshotConfigSurfaces(realSurfaces); });
afterAll(() => { fs.rmSync(SPEC_HOME, { recursive: true, force: true }); });
// The wizard writes .env into this checkout when no --root is given; remove what this spec created.
const cleanRepoEnv = guardRepoEnvFiles(path.resolve(__dirname, '..', '..'));
afterEach(() => { cleanRepoEnv(); });
// Runtime deploy invokes nested `npm install` inside a temp dir. The wizard itself
// budgets 420s on Windows for that nested install (see setup-wizard.mjs); the outer
// execSync timeout must comfortably exceed that to avoid spawnSync ETIMEDOUT on
// slow Windows GitHub runners. Linux runners are dramatically faster, so a smaller
// budget is fine there.
const IS_WINDOWS = process.platform === 'win32';
const DEPLOY_EXEC_TIMEOUT_MS = IS_WINDOWS ? 600_000 : 180_000;
const DEPLOY_TEST_TIMEOUT_MS = IS_WINDOWS ? 720_000 : 240_000;
// #748: the two deploy rows `npm install` the packed tarball's production
// dependencies (~680 MB, ~300 MB of it onnxruntime) into a fresh directory.
// That is bandwidth-bound. In test:fast on the self-hosted runner it hit
// spawnSync ETIMEDOUT at 141-182 s on two unrelated PRs (#739, #742), so the
// rows are opt-in. They run in the `wizard-deploy-rows` job of
// .github/workflows/setup-wizard-e2e.yml, which sets this to '1'. Every other
// row in this file stays in test:fast.
const DEPLOY_E2E = process.env.INDEX_SERVER_WIZARD_DEPLOY_E2E === '1';
const ROOT = path.resolve(__dirname, '..', '..');
const WIZARD_SCRIPT = path.join(ROOT, 'scripts', 'build', 'setup-wizard.mjs');

// #707: the deploy runs override HOME, and on Linux npm's cache lives under
// HOME (~/.npm). That moved the wizard's nested `npm install` onto a cold,
// empty cache in os.tmpdir(), so every run re-downloaded every tarball through
// the registry proxy, even though the job's own `npm ci` had just filled the
// real cache. Point the nested install back at the real cache, offline-first.
// Measured on the CI registry proxy, 5 runs each, nested install only:
//   cold cache (previous behaviour)            25.6-32.5 s, median 29.0
//   npm ci-warmed cache + prefer-offline       21.3-24.4 s, median 22.5
// The wizard's 120 s Linux install cap (setup-wizard.mjs) is unchanged: the
// slowest healthy run above is 32.5 s, and the runner's whole deploy test
// peaked at 55 s across 9 healthy jobs. The one failure (2026-09-25) came during
// a proxy degradation that no reasonable cap absorbs.
const NPM_CACHE_DIR = (() => {
  try {
    return execSync('npm config get cache', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
})();
const WIZARD_NPM_ENV: Record<string, string> = NPM_CACHE_DIR
  ? { npm_config_cache: NPM_CACHE_DIR, npm_config_prefer_offline: 'true' }
  : {};

function hasOpenSsl(): boolean {
  try {
    execSync('openssl version', { stdio: 'pipe' });
    return true;
  } catch {
    if (process.platform !== 'win32') return false;
    const gitSslDir = 'C:\\Program Files\\Git\\usr\\bin';
    if (!fs.existsSync(path.join(gitSslDir, 'openssl.exe'))) return false;
    process.env.PATH = `${gitSslDir}${path.delimiter}${process.env.PATH}`;
    return true;
  }
}

function runWizard(args: string, opts?: ExecSyncOptions): string {
  return execSync(
    `node "${WIZARD_SCRIPT}" --non-interactive ${args}`,
    { ...EXEC_OPTS, ...opts, cwd: ROOT, env: childEnv() }
  ).toString();
}

function runWizardAsync(args: string[], timeoutMs: number): Promise<string> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [WIZARD_SCRIPT, '--non-interactive', ...args],
      {
        cwd: ROOT,
        env: childEnv(SPEC_HOME, WIZARD_NPM_ENV),
        encoding: 'utf8',
        maxBuffer: 10 * 1024 * 1024,
        timeout: timeoutMs,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        // Recorded in the CI log so the install cap can be re-judged from runner data.
        console.log(`[setupWizard #707] deploy run took ${Date.now() - started} ms (exit ${error ? 'error' : 0})`);
        if (error) {
          reject(new Error(`${error.message}\nSTDOUT: ${stdout}\nSTDERR: ${stderr}`, { cause: error }));
          return;
        }
        resolve(stdout);
      },
    );
  });
}

function readGeneratedEnv(): string {
  // Wizard writes to .env or .env.generated
  const envPath = path.join(ROOT, '.env.generated');
  const mainPath = path.join(ROOT, '.env');
  if (fs.existsSync(envPath)) return fs.readFileSync(envPath, 'utf8');
  if (fs.existsSync(mainPath)) return fs.readFileSync(mainPath, 'utf8');
  return '';
}

describe('Setup Wizard Non-Interactive Mode', () => {
  afterEach(() => {
    // Cleanup generated files
    try { fs.unlinkSync(path.join(ROOT, '.env.generated')); } catch { /* ok */ }
  });

  it('should generate .env file with default settings', () => {
    runWizard('--write --no-preview');
    const env = readGeneratedEnv();
    expect(env).toContain('INDEX_SERVER_DASHBOARD=1');
    expect(env).toContain('INDEX_SERVER_DASHBOARD_PORT=8787');
    expect(env).toContain('INDEX_SERVER_MUTATION=1');
  });

  it('should respect --port flag', () => {
    runWizard('--port 9999 --write --no-preview');
    const env = readGeneratedEnv();
    expect(env).toContain('INDEX_SERVER_DASHBOARD_PORT=9999');
  });

  it('should enable TLS when --tls flag is set', () => {
    runWizard('--tls --write --no-preview');
    const env = readGeneratedEnv();
    expect(env).toContain('INDEX_SERVER_DASHBOARD_TLS=1');
    expect(env).toContain('INDEX_SERVER_DASHBOARD_TLS_CERT=');
    expect(env).toContain('INDEX_SERVER_DASHBOARD_TLS_KEY=');
  });

  it('should enable mutation when --mutation flag is set', () => {
    runWizard('--mutation --write --no-preview');
    const env = readGeneratedEnv();
    expect(env).toContain('INDEX_SERVER_MUTATION=1');
  });

  it('should set log level when --log-level is specified', () => {
    runWizard('--log-level debug --write --no-preview');
    const env = readGeneratedEnv();
    expect(env).toContain('INDEX_SERVER_LOG_LEVEL=debug');
  });

  it('should show help with --help flag', () => {
    try {
      const output = execSync(`node "${WIZARD_SCRIPT}" --help`, { ...EXEC_OPTS, env: childEnv() }).toString();
      expect(output).toContain('setup-wizard');
    } catch (e) {
      // --help may exit with code 0 but execSync might throw
      const output = (e as { stdout?: Buffer }).stdout?.toString() || '';
      expect(output).toContain('setup-wizard');
    }
  });

  it('should include comments and timestamps in .env', () => {
    runWizard('--write --no-preview');
    const env = readGeneratedEnv();
    expect(env).toContain('# Index Server Configuration');
    expect(env).toContain('# Generated by setup wizard');
  });
});

describe('Setup Wizard Multi-Target Config', () => {
  const tmpDir = path.join(os.tmpdir(), `wizard-multi-${Date.now()}`);

  afterEach(() => {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ok */ }
    try { fs.unlinkSync(path.join(ROOT, '.env.generated')); } catch { /* ok */ }
  });

  it('should accept --target copilot-cli flag', () => {
    const output = runWizard('--target copilot-cli');
    // Should run without error; generates env + copilot-cli config
    expect(output).toBeDefined();
  });

  it('should accept --target claude flag', () => {
    const output = runWizard('--target claude');
    expect(output).toBeDefined();
  });

  it('should accept multiple targets', () => {
    const output = runWizard('--target copilot,claude-code,claude-desktop,codex');
    for (const label of ['GitHub Copilot', 'Claude Code', 'Claude Desktop', 'OpenAI Codex']) expect(output).toContain(label);
  });

  it('should accept --scope global flag', () => {
    const output = runWizard('--scope global');
    expect(output).toBeDefined();
  });

  // #872: VS Code removes the Local harness in February 2027. Mapping vscode
  // to another file would write somewhere the caller did not name, so the
  // wizard refuses, names the replacement, and writes nothing.
  it('rejects --target vscode with exit 2, names --target copilot and --migrate-legacy, and writes nothing', () => {
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wizard-vscode-refused-'));
    try {
      for (const scope of ['global', 'repo']) {
        const result = spawnSync(process.execPath, [WIZARD_SCRIPT, '--non-interactive', '--target', 'vscode', '--scope', scope, '--root', fakeHome, '--write', '--no-deploy'], {
          cwd: ROOT, encoding: 'utf8', timeout: 60_000, env: childEnv(fakeHome),
        });
        const out = `${result.stdout}\n${result.stderr}`;
        expect(result.status, out).toBe(2);
        expect(out).toContain('February 2027');
        expect(out).toContain('--target copilot');
        expect(out).toContain('--migrate-legacy');
      }
      expect(fs.readdirSync(fakeHome)).toEqual([]);
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('should accept --no-preview flag', () => {
    const output = runWizard('--no-preview');
    // Should suppress preview output
    expect(output).not.toContain('Configuration Preview');
  });

  it('should show preview by default', () => {
    const output = runWizard('');
    expect(output).toContain('Configuration Preview');
  });

  it('should generate copilot-cli format with mcpServers key', () => {
    const output = runWizard('--target copilot-cli');
    // Preview output should contain mcpServers format
    expect(output).toContain('mcpServers');
  });

  it('should generate claude format with mcpServers key', () => {
    const output = runWizard('--target claude');
    expect(output).toContain('mcpServers');
  });

  it('should write config files with --write flag', () => {
    fs.mkdirSync(tmpDir, { recursive: true });
    runWizard(`--root "${tmpDir}" --target copilot --scope workspace --workspace "${tmpDir}" --write --no-deploy`);
    const mcpPath = path.join(tmpDir, '.mcp.json');
    expect(fs.existsSync(mcpPath)).toBe(true);
    const config = JSON.parse(fs.readFileSync(mcpPath, 'utf8')) as { mcpServers?: Record<string, { type?: string; tools?: string[] }> };
    expect(config.mcpServers?.['index-server']?.type).toBe('stdio');
    expect(config.mcpServers?.['index-server']?.tools).toEqual(['*']);
    expect(fs.existsSync(path.join(tmpDir, '.vscode'))).toBe(false);
  });

  it('without --write it prints the plan and writes nothing at all (#869)', () => {
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wizard-plan-only-'));
    const dataRoot = path.join(fakeHome, 'data');
    try {
      const result = spawnSync(process.execPath, [WIZARD_SCRIPT, '--non-interactive', '--target', 'copilot,claude-code,claude-desktop,codex', '--root', dataRoot], {
        cwd: ROOT, encoding: 'utf8', timeout: 60_000, env: childEnv(fakeHome),
      });
      const out = `${result.stdout}\n${result.stderr}`;
      expect(result.status, out).toBe(0);
      expect(out).toContain('Plan only. Nothing was written. Add --write to apply.');
      expect(out).toContain(path.join(fakeHome, '.copilot', 'mcp-config.json'));
      expect(fs.readdirSync(fakeHome)).toEqual([]);
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('should keep HTTP transport when semantic search derives the enhanced profile', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wizard-http-semantic-'));
    try {
      const result = spawnSync(
        process.execPath,
        [
          WIZARD_SCRIPT,
          '--non-interactive',
          '--storage',
          'json',
          '--semantic',
          '--root',
          root,
          '--target',
          'copilot',
          '--scope',
          'workspace',
          '--workspace',
          root,
          '--write',
          '--no-deploy',
          '--no-preview',
        ],
        {
          cwd: ROOT,
          encoding: 'utf8',
          timeout: 60_000,
          env: childEnv(),
        },
      );

      const combinedOutput = `${result.stdout}\n${result.stderr}`;
      expect(result.status, combinedOutput).toBe(0);

      const mcpPath = path.join(root, '.mcp.json');
      const config = JSON.parse(fs.readFileSync(mcpPath, 'utf8')) as {
        mcpServers?: Record<string, { env?: Record<string, string> }>;
      };
      const env = config.mcpServers?.['index-server']?.env ?? {};
      expect(env.INDEX_SERVER_PROFILE).toBe('enhanced');
      expect(env.INDEX_SERVER_SEMANTIC_ENABLED).toBe('1');
      expect(env.INDEX_SERVER_DASHBOARD_TLS).toBeUndefined();
      expect(combinedOutput).toContain('http://localhost:8787');
      expect(combinedOutput).not.toContain('https://localhost:8787');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('should merge an existing workspace .mcp.json and back it up outside the workspace (#872)', () => {
    fs.mkdirSync(tmpDir, { recursive: true });
    const mcpPath = path.join(tmpDir, '.mcp.json');
    const existing = `${JSON.stringify({ mcpServers: { 'existing-server': { command: 'node', args: ['existing.js'] } }, note: 'kept' }, null, 2)}\n`;
    fs.writeFileSync(mcpPath, existing, 'utf8');

    // R2-S1: a project folder that already holds files cannot also be the data folder, so the data goes to its own folder.
    const out = runWizard(`--root "${path.join(tmpDir, 'index-data')}" --target copilot --scope workspace --workspace "${tmpDir}" --write --no-deploy --no-preview`);

    const merged = JSON.parse(fs.readFileSync(mcpPath, 'utf8')) as { mcpServers?: Record<string, { command?: string }>; note?: string };
    expect(merged.mcpServers?.['existing-server']?.command).toBe('node');
    expect(merged.mcpServers?.['index-server']?.command).toBeDefined();
    expect(merged.note).toBe('kept');

    // #872: .mcp.json is commonly committed, so no backup lands beside it; the wizard names the backup it made.
    expect(fs.readdirSync(tmpDir).filter(name => name.includes('backup'))).toEqual([]);
    const backupPath = /Backed up existing: (.+)/.exec(out)?.[1]?.trim();
    expect(backupPath, out).toBeDefined();
    expect(path.resolve(backupPath!).startsWith(path.resolve(tmpDir))).toBe(false);
    expect(fs.readFileSync(backupPath!, 'utf8')).toBe(existing);
  });

  it('should write Copilot CLI config to the .copilot directory', () => {
    const fakeHome = path.join(os.tmpdir(), `wizard-home-${Date.now()}`);
    fs.mkdirSync(fakeHome, { recursive: true });

    execSync(
      `node "${WIZARD_SCRIPT}" --non-interactive --target copilot-cli --write`,
      {
        ...EXEC_OPTS,
        cwd: ROOT,
        env: childEnv(fakeHome),
      },
    );

    const mcpPath = path.join(fakeHome, '.copilot', 'mcp-config.json');
    expect(fs.existsSync(mcpPath)).toBe(true);
    const content = fs.readFileSync(mcpPath, 'utf8');
    expect(content).toContain('"mcpServers"');

    fs.rmSync(fakeHome, { recursive: true, force: true });
  });

  it('should merge existing Copilot CLI mcp-config.json and create a backup', () => {
    const fakeHome = path.join(os.tmpdir(), `wizard-home-${Date.now()}`);
    const copilotDir = path.join(fakeHome, '.copilot');
    const mcpPath = path.join(copilotDir, 'mcp-config.json');
    const existing = JSON.stringify({
      mcpServers: {
        'existing-server': {
          command: 'node',
          args: ['existing.js'],
          env: { EXISTING: '1' },
        },
      },
    }, null, 2);

    try {
      fs.mkdirSync(copilotDir, { recursive: true });
      fs.writeFileSync(mcpPath, existing, 'utf8');

      execSync(
        `node "${WIZARD_SCRIPT}" --non-interactive --target copilot-cli --write --no-deploy --no-preview`,
        {
          ...EXEC_OPTS,
          cwd: ROOT,
          env: childEnv(fakeHome),
        },
      );

      const merged = JSON.parse(fs.readFileSync(mcpPath, 'utf8')) as {
        mcpServers?: Record<string, { command?: string; args?: string[] }>;
      };
      expect(merged.mcpServers?.['existing-server']?.command).toBe('node');
      // index-server is (re)generated by buildServerEntry for copilot-cli, which
      // pins the node binary to an absolute path; the pre-existing entry is
      // preserved verbatim. See fix/mcp-absolute-node-command.
      const cliCmd = merged.mcpServers?.['index-server']?.command ?? '';
      expect(path.isAbsolute(cliCmd), `command must be absolute: ${cliCmd}`).toBe(true);
      expect(/node(\.exe)?$/i.test(cliCmd), `command must point at node: ${cliCmd}`).toBe(true);

      const backups = fs.readdirSync(copilotDir).filter(name => name.startsWith('mcp-config.json.backup.'));
      expect(backups).toHaveLength(1);
      expect(fs.readFileSync(path.join(copilotDir, backups[0]), 'utf8')).toBe(existing);
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('should include help text for --target flag', () => {
    try {
      const output = execSync(`node "${WIZARD_SCRIPT}" --help`, { ...EXEC_OPTS, env: childEnv() }).toString();
      expect(output).toContain('--target');
      expect(output).toContain('--scope');
      expect(output).toContain('--write');
    } catch (e) {
      const output = (e as { stdout?: Buffer }).stdout?.toString() || '';
      expect(output).toContain('--target');
    }
  });
});

describe('Setup Wizard Next Steps — Build Step Skip', () => {
  const distFile = path.join(ROOT, 'dist', 'server', 'index-server.js');

  afterEach(() => {
    try { fs.unlinkSync(path.join(ROOT, '.env.generated')); } catch { /* ok */ }
  });

  it('should skip "Build the server" step when dist exists', () => {
    // In a dev repo after `npm run build`, dist/server/index-server.js exists
    if (!fs.existsSync(distFile)) {
      console.log('dist not built — skipping (run npm run build first)');
      return;
    }
    // Round 2 (B2): SPEC_HOME already holds an entry from earlier rows with another
    // data root; this row is about Next Steps, so it accepts that change with --replace.
    const output = runWizard('--write --no-preview --replace');
    expect(output).toContain('Next Steps');
    expect(output).not.toContain('Build the server');
    expect(output).not.toContain('npm run build');
  });

  it('should NOT show "Build the server" step when --root is a data-only directory (#260)', () => {
    // Issue #260: when --root points to a data-only directory (no package.json),
    // the build prompt is unreachable (`npm run build` ENOENTs there). The wizard
    // is using a packaged runtime — there is nothing for the user to build at the
    // data root. Show the packaged-runtime info banner instead.
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wizard-test-'));
    try {
      const output = runWizard(`--root "${tmpRoot}" --no-deploy --write --replace`); // --replace: an earlier row's entry in the shared test home may point at another catalog
      expect(output).not.toContain('Build the server');
      expect(output).not.toContain('npm run build');
      // Should mention the packaged runtime so the user knows nothing more is needed.
      expect(output).toContain('packaged runtime');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('should number steps correctly when build step is skipped', () => {
    if (!fs.existsSync(distFile)) {
      console.log('dist not built — skipping');
      return;
    }
    const output = runWizard('--write --no-preview --replace');
    // Without build step, first step should be "1. Copy generated config" or "1. Config files"
    // and dashboard should be "2. Open the dashboard"
    expect(output).toMatch(/1\.\s+(Copy generated config|Config files have been written)/);
    expect(output).toMatch(/2\.\s+Open the dashboard/);
  });

  it('should number steps correctly when --root is a data-only directory (#260)', () => {
    // Issue #260: with packaged runtime there is no build step, so step 1 is the
    // copy/config step and step 2 is the dashboard URL.
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wizard-test-'));
    try {
      const output = runWizard(`--root "${tmpRoot}" --no-deploy --write --replace`); // --replace: an earlier row's entry in the shared test home may point at another catalog
      expect(output).toMatch(/1\.\s+(Copy generated config|Config files have been written)/);
      expect(output).toMatch(/2\.\s+Open the dashboard/);
      expect(output).not.toMatch(/Build the server/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('should show semantic search step when semantic search is chosen, regardless of dist', () => {
    const output = runWizard('--semantic --write --no-preview --replace');
    expect(output).toContain('First-time semantic search');
    expect(output).toContain('MiniLM model');
  });
});

describe('Setup Wizard TLS Certificate Integration', () => {
  it('should fail without writing config when OpenSSL is unavailable for requested cert generation', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wizard-no-openssl-'));
    try {
      const missingOpenSsl = path.join(tmpRoot, process.platform === 'win32' ? 'missing-openssl.exe' : 'missing-openssl');
      const result = spawnSync(
        process.execPath,
        [
          WIZARD_SCRIPT,
          '--non-interactive',
          '--generate-certs',
          '--root',
          tmpRoot,
          '--target',
          'copilot',
          '--scope',
          'workspace',
          '--workspace',
          tmpRoot,
          '--write',
          '--replace', // an earlier row's entry in the shared test home may point at another catalog
          '--no-deploy',
          '--no-preview',
        ],
        {
          cwd: ROOT,
          encoding: 'utf8',
          timeout: 60_000,
          env: childEnv(SPEC_HOME, { INDEX_SERVER_OPENSSL_BIN: missingOpenSsl }),
        },
      );

      const combinedOutput = `${result.stdout}\n${result.stderr}`;
      expect(result.status, combinedOutput).not.toBe(0);
      expect(combinedOutput).toContain('OpenSSL is not installed or not in PATH');
      expect(combinedOutput).toContain('Certificate generation failed; setup was not written');
      expect(fs.existsSync(path.join(tmpRoot, '.env'))).toBe(false);
      expect(fs.existsSync(path.join(tmpRoot, '.mcp.json'))).toBe(false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('should generate certs for enhanced profile using the packaged script path', () => {
    if (!hasOpenSsl()) {
      console.log('OpenSSL not available — skipping enhanced profile cert integration test');
      return;
    }

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wizard-tls-'));
    try {
      const result = spawnSync(
        process.execPath,
        [
          WIZARD_SCRIPT,
          '--non-interactive',
          '--profile',
          'enhanced',
          '--root',
          tmpRoot,
          '--write',
          '--replace', // an earlier row's entry in the shared test home may point at another catalog
          '--no-deploy',
          '--no-preview',
        ],
        {
          cwd: ROOT,
          encoding: 'utf8',
          timeout: 60_000,
          env: childEnv(),
        },
      );

      const combinedOutput = `${result.stdout}\n${result.stderr}`;
      expect(result.status, combinedOutput).toBe(0);
      expect(combinedOutput).not.toContain('MODULE_NOT_FOUND');
      expect(combinedOutput).not.toContain('Cannot find module');
      expect(fs.existsSync(path.join(tmpRoot, 'certs', 'ca.crt'))).toBe(true);
      expect(fs.existsSync(path.join(tmpRoot, 'certs', 'server.crt'))).toBe(true);
      expect(fs.existsSync(path.join(tmpRoot, 'certs', 'server.key'))).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 90_000);
});

describe('Setup Wizard Runtime Deployment', () => {
  const tmpDir = path.join(os.tmpdir(), `wizard-deploy-${Date.now()}`);

  afterEach(() => {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ok */ }
  });

  it.skipIf(!DEPLOY_E2E)('should deploy runtime when root differs from package root', async () => { // SKIP_OK: opt-in network e2e (#748), ~680 MB npm install; runs in setup-wizard-e2e.yml wizard-deploy-rows with INDEX_SERVER_WIZARD_DEPLOY_E2E=1
    const output = await runWizardAsync(
      ['--root', tmpDir, '--no-preview', '--write'],
      DEPLOY_EXEC_TIMEOUT_MS,
    );
    expect(output).toContain('Deploying runtime');
    expect(output).toContain('Runtime deployed');
    // dist/ should exist at target
    expect(fs.existsSync(path.join(tmpDir, 'dist', 'server', 'index-server.js'))).toBe(true);
    // schemas/ should exist
    expect(fs.existsSync(path.join(tmpDir, 'schemas'))).toBe(true);
  }, DEPLOY_TEST_TIMEOUT_MS);

  it('should skip deploy when root equals package root', () => {
    const output = runWizard('--no-preview');
    expect(output).not.toContain('Deploying runtime');
  });

  it.skipIf(!DEPLOY_E2E)('should skip "Build the server" step after successful deploy', async () => { // SKIP_OK: opt-in network e2e (#748), ~680 MB npm install; runs in setup-wizard-e2e.yml wizard-deploy-rows with INDEX_SERVER_WIZARD_DEPLOY_E2E=1
    const output = await runWizardAsync(
      ['--root', tmpDir, '--no-preview', '--write'],
      DEPLOY_EXEC_TIMEOUT_MS,
    );
    expect(output).toContain('Runtime deployed');
    // Next steps should NOT show build step since dist was just deployed
    expect(output).not.toContain('Build the server');
    expect(output).not.toContain('npm run build');
  }, DEPLOY_TEST_TIMEOUT_MS);
});

describe('Setup Wizard Runtime Deployment Timeouts', () => {
  const wizardSource = fs.readFileSync(WIZARD_SCRIPT, 'utf8');
  const smokeSource = fs.readFileSync(path.join(ROOT, 'scripts', 'ci', 'clean-install-smoke.mjs'), 'utf8');

  it('should allow the runtime npm install timeout to be overridden by environment', () => {
    expect(wizardSource).toContain('INDEX_SERVER_SETUP_INSTALL_TIMEOUT_MS');
    expect(wizardSource).toContain('parsePositiveTimeout');
    expect(wizardSource).toContain('DEPLOY_INSTALL_TIMEOUT_MS');
  });

  it('should give Windows clean-install deployment enough time for nested npm install', () => {
    expect(wizardSource).toContain('IS_WINDOWS ? 420_000 : 120_000');
    expect(smokeSource).toContain('runtimeDeployInstallTimeoutMs = isWindows ? 420_000 : 180_000');
    expect(smokeSource).toContain('INDEX_SERVER_SETUP_INSTALL_TIMEOUT_MS');
    expect(smokeSource).toContain('setupTimeoutMs = isWindows ? 600_000 : 240_000');
  });
});

describe('Setup Wizard Launch Resolution', () => {
  const dataDir = path.join(os.tmpdir(), `wizard-launch-${Date.now()}`);

  afterEach(() => {
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ok */ }
    try { fs.unlinkSync(path.join(ROOT, '.env.generated')); } catch { /* ok */ }
  });

  it('should use absolute path to dist/ when --root is a data-only directory', () => {
    fs.mkdirSync(dataDir, { recursive: true });
    runWizard(`--root "${dataDir}" --target copilot --scope workspace --workspace "${dataDir}" --write --no-deploy`);
    const mcpPath = path.join(dataDir, '.mcp.json');
    expect(fs.existsSync(mcpPath)).toBe(true);
    const content = fs.readFileSync(mcpPath, 'utf8');
    // Should NOT contain bare relative dist path since dataDir has no dist/
    expect(content).not.toContain('"args": ["dist/server/index-server.js"]');
    // Should contain absolute path to the actual dist or npx command
    const hasAbsoluteDist = content.includes('dist/server/index-server.js') && !content.includes('"args": ["dist/server/index-server.js"]');
    const hasNpx = content.includes('"command": "npx"');
    expect(hasAbsoluteDist || hasNpx).toBe(true);
  });

  it('should use relative dist path when running from dev checkout root', () => {
    // When root = ROOT (the repo itself with dist/), command should be node + relative path
    const output = runWizard('');
    // Preview output should contain the relative dist path since ROOT has dist/
    expect(output).toContain('dist/server/index-server.js');
  });

  it('should generate working copilot-cli config for external data directory', () => {
    fs.mkdirSync(dataDir, { recursive: true });
    const output = runWizard(`--root "${dataDir}" --target copilot-cli --no-deploy`);
    // Preview should show mcpServers with absolute path or npx, not relative dist
    expect(output).toContain('mcpServers');
    // The args should not be the bare relative path
    const previewSection = output.split('copilot-cli')[1] || '';
    if (previewSection.includes('dist/server/index-server.js')) {
      // If it has dist path, it should be absolute (contains the ROOT path)
      expect(previewSection).toContain(ROOT.replace(/\\/g, '/'));
    }
  });

  it('should point a workspace .mcp.json at the package runtime for data-only roots', () => {
    fs.mkdirSync(dataDir, { recursive: true });
    runWizard(`--root "${dataDir}" --target copilot --scope workspace --workspace "${dataDir}" --write --no-deploy`);
    const mcpPath = path.join(dataDir, '.mcp.json');
    const content = fs.readFileSync(mcpPath, 'utf8');
    expect(content).toContain(ROOT.replace(/\\/g, '/'));
    expect(content).not.toContain(`"args": ["dist/server/index-server.js"]`);
  });
});


describe('Certificate Generation', () => {
  const certDir = path.join(os.tmpdir(), `cert-test-${Date.now()}`);
  const CERT_SCRIPT = path.join(ROOT, 'scripts', 'build', 'generate-certs.mjs');

  afterEach(() => {
    try { fs.rmSync(certDir, { recursive: true, force: true }); } catch { /* ok */ }
  });

  it('should generate CA and server certificates', () => {
    let hasOpenssl = false;
    try { execSync('openssl version', { stdio: 'pipe' }); hasOpenssl = true; } catch { /* ok */ }
    // Fallback: check well-known Git-bundled OpenSSL on Windows
    if (!hasOpenssl && process.platform === 'win32') {
      const gitSslDir = 'C:\\Program Files\\Git\\usr\\bin';
      if (fs.existsSync(path.join(gitSslDir, 'openssl.exe'))) {
        process.env.PATH = `${gitSslDir}${path.delimiter}${process.env.PATH}`;
        hasOpenssl = true;
      }
    }
    if (!hasOpenssl) {
      console.log('OpenSSL not available — skipping cert generation test');
      return;
    }

    execSync(
      `node "${CERT_SCRIPT}" --hostname localhost --days 1 --output "${certDir}"`,
      { ...EXEC_OPTS, timeout: 30_000, env: childEnv() }
    );

    expect(fs.existsSync(path.join(certDir, 'ca.crt'))).toBe(true);
    expect(fs.existsSync(path.join(certDir, 'ca.key'))).toBe(true);
    expect(fs.existsSync(path.join(certDir, 'server.crt'))).toBe(true);
    expect(fs.existsSync(path.join(certDir, 'server.key'))).toBe(true);
  });

  it('should create certs with correct SAN entries', () => {
    let hasOpenssl = false;
    try { execSync('openssl version', { stdio: 'pipe' }); hasOpenssl = true; } catch { /* ok */ }
    // Fallback: check well-known Git-bundled OpenSSL on Windows
    if (!hasOpenssl && process.platform === 'win32') {
      const gitSslDir = 'C:\\Program Files\\Git\\usr\\bin';
      if (fs.existsSync(path.join(gitSslDir, 'openssl.exe'))) {
        process.env.PATH = `${gitSslDir}${path.delimiter}${process.env.PATH}`;
        hasOpenssl = true;
      }
    }
    if (!hasOpenssl) return;

    execSync(
      `node "${CERT_SCRIPT}" --hostname myhost.local --days 1 --output "${certDir}"`,
      { ...EXEC_OPTS, timeout: 30_000, env: childEnv() }
    );

    const certInfo = execSync(
      `openssl x509 -in "${path.join(certDir, 'server.crt')}" -text -noout`,
      { stdio: 'pipe' }
    ).toString();

    expect(certInfo).toContain('myhost.local');
    expect(certInfo).toContain('127.0.0.1');
  });
});

// #758: runs last in this file. Fails if any child above wrote a real-profile
// MCP config file (the real ~/.copilot, VS Code / Insiders and Claude Desktop
// dirs, and the checkout's workspace MCP files).
describe('#758 real-profile guard', () => {
  it('left the real ~/.copilot, VS Code, Claude, Claude Code, Codex and workspace MCP configs untouched', () => {
    expect(diffConfigSurfaces(realBefore, snapshotConfigSurfaces(realSurfaces))).toEqual([]);
  });
});
