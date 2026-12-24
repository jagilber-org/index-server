/**
 * One line decides the backend of a brand-new catalog: NEW_CATALOG_BACKEND in
 * src/config/storageBackendChoice.ts (#867 release check). The server, the
 * non-interactive setup wizard and the interactive wizard must all follow it,
 * so flipping that constant flips all three. Each row runs both values: the
 * shipped 'sqlite' (control) and 'json' patched in.
 *
 * The wizard and the server rows run the compiled code in a child process and
 * patch the constant on the module's exports before anything reads it; the
 * compiled module reads its own export (`exports.NEW_CATALOG_BACKEND`), so the
 * server row also proves the patch reaches the decision code. Temp dirs only.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { SetupPrompts } from '../../../services/mcpConfig/setupInteractive';

const ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const WIZARD = path.join(ROOT, 'scripts', 'build', 'setup-wizard.mjs');
const CHOICE_JS = path.join(ROOT, 'dist', 'config', 'storageBackendChoice.js');

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function tmp(tag: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `new-catalog-backend-${tag}-`));
  dirs.push(d);
  return d;
}

/** A CommonJS preload that sets the constant before the wizard or server code reads it. */
function preload(value: 'json' | 'sqlite'): string {
  const file = path.join(tmp('preload'), 'patch.cjs');
  fs.writeFileSync(file, `require(${JSON.stringify(CHOICE_JS)}).NEW_CATALOG_BACKEND = ${JSON.stringify(value)};\n`);
  return file;
}

function sandboxEnv(base: string): NodeJS.ProcessEnv {
  const home = path.join(base, 'home');
  const ws = path.join(base, 'ws');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
    COPILOT_HOME: path.join(home, '.copilot'),
    CLAUDE_CONFIG_DIR: home,
    CODEX_HOME: path.join(home, '.codex'),
    INDEX_SERVER_MCP_CONFIG_ROOT: ws,
  };
}

describe('NEW_CATALOG_BACKEND decides every new-catalog default', () => {
  it.each(['sqlite', 'json'] as const)('the non-interactive wizard plans %s for a new install', value => {
    expect(fs.existsSync(CHOICE_JS), 'dist/ is missing — run `npm run build` first').toBe(true);
    const base = tmp(`wizard-${value}`);
    const env = sandboxEnv(base);
    const data = path.join(base, 'data');
    const r = spawnSync(process.execPath, ['-r', preload(value), WIZARD, '--non-interactive', '--root', data, '--port', '4867', '--no-deploy', '--no-preview'], {
      cwd: path.join(base, 'ws'), env, encoding: 'utf8', timeout: 90_000,
    });
    const out = `${r.stdout}\n${r.stderr}`;
    expect(r.status, out).toBe(0);
    expect(out).toContain(`storage: ${value} (default for a new install)`);
    expect(fs.existsSync(data), 'a plan-only run wrote the data folder').toBe(false);
  }, 120_000);

  it.each(['sqlite', 'json'] as const)('the server chooses %s for a new, empty catalog', value => {
    const base = tmp(`server-${value}`);
    const catalogDir = path.join(base, 'instructions');
    const stateRoot = path.join(base, 'state');
    const expr = `process.stdout.write(require(${JSON.stringify(CHOICE_JS)}).resolveStorageBackend(${JSON.stringify({ catalogDir, stateRoot })}).backend)`;
    const r = spawnSync(process.execPath, ['-r', preload(value), '-e', expr], { encoding: 'utf8', timeout: 30_000 });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe(value);
  }, 60_000);

  it.each(['sqlite', 'json'] as const)('the interactive wizard offers %s as the default for a new install', async value => {
    vi.resetModules();
    vi.doMock('../../../config/storageBackendChoice', async importOriginal => ({
      ...(await importOriginal<typeof import('../../../config/storageBackendChoice')>()),
      NEW_CATALOG_BACKEND: value,
    }));
    try {
      const { runInteractive } = await import('../../../services/mcpConfig/setupInteractive.js');
      const base = tmp(`interactive-${value}`);
      const home = path.join(base, 'home');
      const cwd = path.join(base, 'ws');
      fs.mkdirSync(cwd, { recursive: true });
      const asked: Array<{ message: string; default?: unknown; label?: string }> = [];
      const stop = Object.assign(new Error('stop after the storage question'), { name: 'ExitPromptError' });
      const prompts: SetupPrompts = {
        select: async o => {
          asked.push({ message: o.message, default: o.default, label: o.choices.find(c => c.value === value)?.name });
          throw stop;
        },
        checkbox: async () => { throw stop; },
        confirm: async () => { throw stop; },
        input: async () => { throw stop; },
      };
      await runInteractive(prompts, { log: () => undefined }, { cwd, defaultRoot: path.join(base, 'data'), home, appData: path.join(home, 'AppData', 'Roaming') })
        .catch((error: unknown) => { if (error !== stop) throw error; });
      const storage = asked.find(a => /^Storage backend/.test(a.message));
      expect(storage, JSON.stringify(asked)).toBeDefined();
      expect(storage!.default).toBe(value);
      expect(storage!.label).toContain('(default for new installs)');
    } finally {
      vi.doUnmock('../../../config/storageBackendChoice');
      vi.resetModules();
    }
  });
});
