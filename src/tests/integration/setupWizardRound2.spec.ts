/**
 * Round-2 review, end to end through the wizards (isolated sandbox homes):
 * B1 uninstall refuses a home folder as the base, B2 a re-run keeps what the
 * user set and needs --replace for a change nobody asked for, S11 a failed
 * deploy writes no client file, S12 a re-run keeps the existing data folder.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { parseTomlText as parseToml } from '../../services/mcpConfig/toml';
import { diffConfigSurfaces, realConfigSurfaces, snapshotConfigSurfaces } from '../helpers/realConfigGuard';
import { guardRepoEnvFiles } from '../helpers/repoEnvFileGuard';

const ROOT = path.resolve(__dirname, '..', '..', '..');
// Without --root the wizard writes .env into this checkout; remove what this spec created.
const cleanRepoEnv = guardRepoEnvFiles(ROOT);
afterEach(() => { cleanRepoEnv(); });
const SETUP = path.join(ROOT, 'scripts', 'build', 'setup-wizard.mjs');
const UNINSTALL = path.join(ROOT, 'scripts', 'build', 'uninstall-wizard.mjs');

interface Box { base: string; home: string; ws: string; data: string; env: NodeJS.ProcessEnv }
const boxes: Box[] = [];
function box(tag: string): Box {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `wizard-r2-${tag}-`));
  const home = path.join(base, 'home');
  const ws = path.join(base, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  const b = { base, home, ws, data: path.join(base, 'data'), env: {
    ...process.env, HOME: home, USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(home, '.config'), COPILOT_HOME: path.join(home, '.copilot'), CLAUDE_CONFIG_DIR: home,
    CODEX_HOME: path.join(home, '.codex'), INDEX_SERVER_MCP_CONFIG_ROOT: ws,
  } };
  boxes.push(b);
  return b;
}
function run(b: Box, script: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
  const r = spawnSync(process.execPath, [script, ...args], { cwd: b.ws, env: { ...b.env, ...extraEnv }, encoding: 'utf8', timeout: 120_000 });
  return { status: r.status, out: `${r.stdout}\n${r.stderr}` };
}

const realSurfaces = realConfigSurfaces();
let realBefore: Map<string, string>;
beforeAll(() => { realBefore = snapshotConfigSurfaces(realSurfaces); });
afterAll(() => { for (const b of boxes) fs.rmSync(b.base, { recursive: true, force: true }); });

describe('B1: uninstall never deletes a home folder', () => {
  it('--remove base --delete-data --root <home> --write is refused (exit 2) and the home folder and its files stay', () => {
    const b = box('b1');
    fs.writeFileSync(path.join(b.home, 'thesis.docx'), 'mine');
    fs.writeFileSync(path.join(b.home, '.env'), '# Index Server Configuration\n');
    fs.mkdirSync(path.join(b.home, 'instructions'));
    const r = run(b, UNINSTALL, ['--non-interactive', '--remove', 'base,env,certs,logs', '--delete-data', '--root', b.home, '--write']);
    expect(r.status, r.out).toBe(2);
    expect(r.out).toMatch(/not removed/);
    expect(fs.readFileSync(path.join(b.home, 'thesis.docx'), 'utf8')).toBe('mine');
    expect(fs.existsSync(path.join(b.home, '.env'))).toBe(true);
  });
});

describe('B2: a setup re-run keeps what the user set', () => {
  it('keeps a tools allowlist, custom env and a hand-set log level; Codex keeps enabled = false and enabled_tools', () => {
    const b = box('b2');
    const first = run(b, SETUP, ['--non-interactive', '--target', 'copilot,codex', '--root', b.data, '--no-deploy', '--no-preview', '--write']);
    expect(first.status, first.out).toBe(0);
    const copilot = path.join(b.home, '.copilot', 'mcp-config.json');
    const cfg = JSON.parse(fs.readFileSync(copilot, 'utf8'));
    const e = cfg.mcpServers['index-server'];
    e.tools = ['index_search', 'index_dispatch'];
    e.env.INDEX_SERVER_ADMIN_API_KEY = 'ADMIN_SECRET_222'; // pragma: allowlist secret
    e.env.INDEX_SERVER_LOG_LEVEL = 'debug';
    fs.writeFileSync(copilot, JSON.stringify(cfg, null, 2));
    const codex = path.join(b.home, '.codex', 'config.toml');
    fs.writeFileSync(codex, fs.readFileSync(codex, 'utf8').replace(/^(args = .*)$/m, '$1\nenabled = false\nenabled_tools = ["index_search"]'));

    const again = run(b, SETUP, ['--non-interactive', '--target', 'copilot,codex', '--root', b.data, '--no-deploy', '--no-preview', '--write']);
    expect(again.status, again.out).toBe(0);
    expect(again.out).not.toContain('ADMIN_SECRET_222');
    const after = JSON.parse(fs.readFileSync(copilot, 'utf8')).mcpServers['index-server'];
    expect(after.tools).toEqual(['index_search', 'index_dispatch']);
    expect(after.env.INDEX_SERVER_ADMIN_API_KEY).toBe('ADMIN_SECRET_222');
    expect(after.env.INDEX_SERVER_LOG_LEVEL).toBe('debug');
    const toml = parseToml(fs.readFileSync(codex, 'utf8')) as { mcp_servers: Record<string, Record<string, unknown>> };
    expect(toml.mcp_servers['index-server']).toMatchObject({ enabled: false, enabled_tools: ['index_search'] });
  });

  it('a launch change nobody asked for: the plan names it, --write alone exits 2 and writes nothing, --replace applies it', () => {
    const b = box('b2r');
    const copilot = path.join(b.home, '.copilot', 'mcp-config.json');
    fs.mkdirSync(path.dirname(copilot), { recursive: true });
    const text = JSON.stringify({ mcpServers: { 'index-server': { type: 'stdio', command: 'npx', args: ['-y', '@jagilber-org/index-server@1.42.4'], tools: ['*'], env: { INDEX_SERVER_DIR: `${b.data.split(path.sep).join('/')}/instructions` } } } }, null, 2);
    fs.writeFileSync(copilot, text);
    const r = run(b, SETUP, ['--non-interactive', '--target', 'copilot', '--no-deploy', '--no-preview', '--write']);
    expect(r.status, r.out).toBe(2);
    expect(r.out).toContain('--replace');
    expect(r.out).toMatch(/command: npx -> /);
    expect(fs.readFileSync(copilot, 'utf8')).toBe(text);
    const ok = run(b, SETUP, ['--non-interactive', '--target', 'copilot', '--no-deploy', '--no-preview', '--write', '--replace']);
    expect(ok.status, ok.out).toBe(0);
    expect(fs.readFileSync(copilot, 'utf8')).not.toBe(text);
  });
});

describe('S11: a failed deploy writes no client file', () => {
  it('exit 1 and no Copilot file when npm pack fails', () => {
    const b = box('s11');
    const r = run(b, SETUP, ['--non-interactive', '--target', 'copilot', '--root', b.data, '--no-preview', '--write'], { INDEX_SERVER_SETUP_PACK_TIMEOUT_MS: '1' });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain('Runtime deployment failed');
    expect(fs.existsSync(path.join(b.home, '.copilot', 'mcp-config.json'))).toBe(false);
  });
});

describe('S12: a re-run keeps the existing data folder', () => {
  it('without --root, the existing entry\'s data folder is used and shown', () => {
    const b = box('s12');
    expect(run(b, SETUP, ['--non-interactive', '--target', 'copilot', '--root', b.data, '--no-deploy', '--no-preview', '--write']).status).toBe(0);
    const before = JSON.parse(fs.readFileSync(path.join(b.home, '.copilot', 'mcp-config.json'), 'utf8')).mcpServers['index-server'].env.INDEX_SERVER_DIR;
    const r = run(b, SETUP, ['--non-interactive', '--target', 'copilot', '--no-deploy', '--no-preview']);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain(`data: ${b.data}`);
    expect(r.out).not.toMatch(/INDEX_SERVER_DIR:/);
    expect(before).toBe(`${b.data.split(path.sep).join('/')}/instructions`);
  });
});

describe('round-2 real-profile guard', () => {
  it('left the real client files untouched', () => {
    expect(diffConfigSurfaces(realBefore, snapshotConfigSurfaces(realSurfaces))).toEqual([]);
  });
});
