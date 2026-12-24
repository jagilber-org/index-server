/**
 * #872: the uninstall wizard as users run it. Plan first, nothing written
 * without --write (or without a terminal), protected data only with
 * --delete-data. Isolated homes; the last row proves the real files were not
 * touched.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { diffConfigSurfaces, realConfigSurfaces, snapshotConfigSurfaces } from '../helpers/realConfigGuard';

const ROOT = path.resolve(__dirname, '..', '..', '..');
const UNINSTALL = path.join(ROOT, 'scripts', 'build', 'uninstall-wizard.mjs');

interface Box { base: string; home: string; ws: string; data: string; env: NodeJS.ProcessEnv }
const boxes: Box[] = [];

function box(tag: string): Box {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `uninstall-872-${tag}-`));
  const home = path.join(base, 'home');
  const ws = path.join(base, 'ws');
  const data = path.join(base, 'data');
  fs.mkdirSync(ws, { recursive: true });
  const b = {
    base, home, ws, data,
    env: {
      ...process.env,
      HOME: home, USERPROFILE: home,
      APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
      XDG_CONFIG_HOME: path.join(home, '.config'),
      COPILOT_HOME: path.join(home, '.copilot'), CLAUDE_CONFIG_DIR: home, CODEX_HOME: path.join(home, '.codex'),
      INDEX_SERVER_MCP_CONFIG_ROOT: ws,
    },
  };
  boxes.push(b);
  return b;
}

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function seed(b: Box): { copilot: string; legacy: string } {
  const copilot = path.join(b.home, '.copilot', 'mcp-config.json');
  const legacy = path.join(b.ws, '.vscode', 'mcp.json');
  write(copilot, JSON.stringify({ mcpServers: { other: { command: 'o', args: ['o'] }, 'index-server': { command: 'node', args: ['x.js'] } } }, null, 2));
  write(legacy, '{\n  // keep\n  "servers": {\n    "index-server": { "type": "stdio", "command": "node", "args": ["x.js"] }\n  }\n}\n');
  write(path.join(b.data, 'data', 'index.db'), 'db');
  write(path.join(b.data, 'instructions', '.revisions', 'a', '1.json'), '{}');
  write(path.join(b.data, 'certs', 'server.crt'), 'c');
  return { copilot, legacy };
}

function run(b: Box, args: string[], input?: string) {
  const r = spawnSync(process.execPath, [UNINSTALL, ...args], { cwd: b.ws, env: b.env, encoding: 'utf8', timeout: 60_000, input });
  return { status: r.status, out: `${r.stdout}\n${r.stderr}` };
}

const realSurfaces = realConfigSurfaces();
let realBefore: Map<string, string>;
beforeAll(() => { realBefore = snapshotConfigSurfaces(realSurfaces); });
afterAll(() => { for (const b of boxes) fs.rmSync(b.base, { recursive: true, force: true }); });

describe('#872 uninstall wizard', () => {
  it('without a terminal and without --non-interactive: exit 2, nothing removed', () => {
    const b = box('notty');
    const { copilot } = seed(b);
    const before = fs.readFileSync(copilot, 'utf8');
    const r = run(b, ['--root', b.data], '');
    expect(r.status, r.out).toBe(2);
    expect(r.out).toContain('Nothing was removed');
    expect(fs.readFileSync(copilot, 'utf8')).toBe(before);
  });

  it('--all without --write prints the plan and removes nothing', () => {
    const b = box('plan');
    const { copilot, legacy } = seed(b);
    const before = [fs.readFileSync(copilot, 'utf8'), fs.readFileSync(legacy, 'utf8')];
    const r = run(b, ['--non-interactive', '--root', b.data, '--all']);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain(copilot);
    expect(r.out).toContain(legacy);
    expect(r.out).toContain('Plan only. Nothing was removed.');
    expect([fs.readFileSync(copilot, 'utf8'), fs.readFileSync(legacy, 'utf8')]).toEqual(before);
    expect(fs.existsSync(path.join(b.data, 'certs'))).toBe(true);
  });

  it('--remove mcp,certs --write removes the entries (other servers and comments stay) and the certs, and keeps the catalog and database', () => {
    const b = box('write');
    const { copilot, legacy } = seed(b);
    const r = run(b, ['--non-interactive', '--root', b.data, '--remove', 'mcp,certs', '--write']);
    expect(r.status, r.out).toBe(0);
    expect(fs.readFileSync(copilot, 'utf8')).not.toContain('index-server');
    expect(fs.readFileSync(copilot, 'utf8')).toContain('"other"');
    expect(fs.readFileSync(legacy, 'utf8')).toContain('// keep');
    expect(fs.readFileSync(legacy, 'utf8')).not.toContain('index-server');
    expect(fs.existsSync(path.join(b.data, 'certs'))).toBe(false);
    expect(fs.existsSync(path.join(b.data, 'data', 'index.db'))).toBe(true);
    expect(fs.existsSync(path.join(b.data, 'instructions', '.revisions', 'a', '1.json'))).toBe(true);
  });

  it('a protected item without --delete-data: exit 2, nothing removed; with it, removed', () => {
    const b = box('protected');
    seed(b);
    const refused = run(b, ['--non-interactive', '--root', b.data, '--remove', 'sqlite', '--write']);
    expect(refused.status, refused.out).toBe(2);
    expect(refused.out).toContain('--delete-data');
    expect(fs.existsSync(path.join(b.data, 'data', 'index.db'))).toBe(true);
    const ok = run(b, ['--non-interactive', '--root', b.data, '--remove', 'sqlite', '--delete-data', '--write']);
    expect(ok.status, ok.out).toBe(0);
    expect(fs.existsSync(path.join(b.data, 'data', 'index.db'))).toBe(false);
  });

  it('left the real client files untouched', () => {
    expect(diffConfigSurfaces(realBefore, snapshotConfigSurfaces(realSurfaces))).toEqual([]);
  });
});
