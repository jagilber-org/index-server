/**
 * R2-B1 end to end, with real servers: a setup re-run must never change which
 * catalog an existing install uses. Each layout is built by a real 1.50 server
 * writing where the older install kept its entries, the client entry is given
 * the shape that install wrote, the wizard re-runs, and the entries are listed
 * again through the entry the wizard wrote. Isolated sandbox homes: every
 * client file, state root and data folder is under the test's temp folder.
 *
 * The same check against the real 1.42.4 wizard and server, for eight layouts,
 * is recorded in the #872 round-3 report (it needs a 1.42.4 build, which CI
 * does not have).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createTestClient } from '../helpers/mcpTestClient';
import { diffConfigSurfaces, realConfigSurfaces, snapshotConfigSurfaces } from '../helpers/realConfigGuard';

const ROOT = path.resolve(__dirname, '..', '..', '..');
const SETUP = path.join(ROOT, 'scripts', 'build', 'setup-wizard.mjs');
const SERVER = path.join(ROOT, 'dist', 'server', 'index-server.js');
const fwd = (p: string) => p.split(path.sep).join('/');
let port = 4760;

interface Box { base: string; home: string; ws: string; root: string; state: string; copilot: string; env: Record<string, string> }
const boxes: Box[] = [];
function box(tag: string): Box {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `wizard-r3-${tag}-`));
  const home = path.join(base, 'home');
  const ws = path.join(base, 'ws');
  for (const d of [home, ws]) fs.mkdirSync(d, { recursive: true });
  const local = path.join(home, 'AppData', 'Local');
  const env: Record<string, string> = {
    HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: local,
    XDG_CONFIG_HOME: path.join(home, '.config'), XDG_STATE_HOME: path.join(home, '.local', 'state'), XDG_DATA_HOME: path.join(home, '.local', 'share'),
    COPILOT_HOME: path.join(home, '.copilot'), CLAUDE_CONFIG_DIR: home, CODEX_HOME: path.join(home, '.codex'),
    INDEX_SERVER_MCP_CONFIG_ROOT: ws, INDEX_SERVER_STATE_ROOT: '', INDEX_SERVER_DIR: '', INDEX_SERVER_STORAGE_BACKEND: '', INDEX_SERVER_SQLITE_PATH: '',
    INDEX_SERVER_SEMANTIC_ENABLED: '0',
  };
  const state = process.platform === 'win32' ? path.join(local, 'index-server') : path.join(home, '.local', 'state', 'index-server');
  const b = { base, home, ws, root: path.join(base, 'custom-root'), state, copilot: path.join(home, '.copilot', 'mcp-config.json'), env };
  boxes.push(b);
  return b;
}

async function withServer<T>(b: Box, env: Record<string, unknown>, fn: (c: Awaited<ReturnType<typeof createTestClient>>) => Promise<T>): Promise<T> {
  const client = await createTestClient({ command: process.execPath, args: [SERVER], cwd: b.ws, extraEnv: { ...b.env, ...(env as Record<string, string>), INDEX_SERVER_DASHBOARD_PORT: String(port++), INDEX_SERVER_MUTATION: '1' } });
  try { return await fn(client); } finally { await client.close(); }
}
const SEEDS = /^00[0-3]-/;
async function listIds(b: Box, env: Record<string, unknown>): Promise<string[]> {
  return withServer(b, env, async c => (await c.list()).items.map(i => (i as { id: string }).id).filter(id => !SEEDS.test(id)).sort());
}
async function addEntries(b: Box, env: Record<string, unknown>): Promise<void> {
  await withServer(b, env, async c => { await c.create({ id: 'user-alpha', body: 'a' }); await c.create({ id: 'user-beta', body: 'b' }); });
}
function writeEntry(b: Box, env: Record<string, string>): void {
  fs.mkdirSync(path.dirname(b.copilot), { recursive: true });
  fs.writeFileSync(b.copilot, JSON.stringify({ mcpServers: { 'index-server': { type: 'stdio', command: process.execPath, args: [fwd(SERVER)], tools: ['*'], env } } }, null, 2));
}
const entryEnv = (b: Box) => JSON.parse(fs.readFileSync(b.copilot, 'utf8')).mcpServers['index-server'].env as Record<string, string>;
function rerun(b: Box, args: string[]) {
  const r = spawnSync(process.execPath, [SETUP, '--non-interactive', '--target', 'copilot', '--no-deploy', '--no-preview', '--write', '--replace', ...args], { cwd: b.ws, env: { ...process.env, ...b.env }, encoding: 'utf8', timeout: 120_000 });
  return { status: r.status, out: `${r.stdout}\n${r.stderr}` };
}

const realSurfaces = realConfigSurfaces();
let realBefore: Map<string, string>;
beforeAll(() => { realBefore = snapshotConfigSurfaces(realSurfaces); });
afterAll(() => { for (const b of boxes) fs.rmSync(b.base, { recursive: true, force: true }); });

describe('R2-B1: every layout lists the same entries before and after a setup re-run (real servers)', () => {
  const layouts: Array<{ name: string; build: (b: Box) => Promise<Record<string, string>> }> = [
    {
      // 1.42 with --storage sqlite --root: the database was the shared <state>/data/index.db.
      name: '1.42 SQLite with --root, no INDEX_SERVER_SQLITE_PATH',
      build: async b => {
        const dir = fwd(path.join(b.root, 'instructions'));
        await addEntries(b, { INDEX_SERVER_DIR: dir, INDEX_SERVER_STORAGE_BACKEND: 'sqlite', INDEX_SERVER_SQLITE_PATH: fwd(path.join(b.state, 'data', 'index.db')) });
        return { INDEX_SERVER_PROFILE: 'experimental', INDEX_SERVER_DIR: dir, INDEX_SERVER_STORAGE_BACKEND: 'sqlite', INDEX_SERVER_MUTATION: '1' };
      },
    },
    {
      name: '1.50 database per catalog (INDEX_SERVER_DIR only)',
      build: async b => {
        const env = { INDEX_SERVER_DIR: fwd(path.join(b.root, 'instructions')), INDEX_SERVER_MUTATION: '1' };
        await addEntries(b, env);
        return env;
      },
    },
    {
      name: '1.42 JSON with --root, no backend variable',
      build: async b => {
        const env = { INDEX_SERVER_DIR: fwd(path.join(b.root, 'instructions')), INDEX_SERVER_STORAGE_BACKEND: 'json', INDEX_SERVER_MUTATION: '1' };
        await addEntries(b, env);
        return { INDEX_SERVER_DIR: env.INDEX_SERVER_DIR, INDEX_SERVER_MUTATION: '1' };
      },
    },
  ];
  for (const layout of layouts) {
    it(layout.name, async () => {
      const b = box(layout.name.slice(0, 8).replace(/\W/g, ''));
      const env = await layout.build(b);
      writeEntry(b, env);
      const before = await listIds(b, env);
      expect(before).toEqual(['user-alpha', 'user-beta']);
      for (const args of [[], ['--root', b.root]]) {
        const r = rerun(b, args);
        expect(r.status, r.out).toBe(0);
        expect(r.out).toMatch(/catalog: .*2 entries\), unchanged/);
        expect(await listIds(b, entryEnv(b)), `after re-run ${args.join(' ')}`).toEqual(before);
      }
    }, 240_000);
  }
});

describe('round-3 real-profile guard', () => {
  it('left the real client files untouched', () => {
    expect(diffConfigSurfaces(realBefore, snapshotConfigSurfaces(realSurfaces))).toEqual([]);
  });
});
