/**
 * R3-1 end to end, with real servers: a run that would point a client at a
 * catalog without the entries it shows today is stopped without --replace.
 * A moved folder that keeps its .index-server-catalog marker finds its
 * database again and is not stopped. Gated
 * per client, and for a moved data folder the plan names the database that
 * still holds the entries; following its advice brings them back. Isolated
 * sandbox homes: every client file, state root and data folder is under the
 * test's temp folder.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createTestClient } from '../helpers/mcpTestClient';
import { CATALOG_MARKER } from '../../config/storageBackendChoice';
import { diffConfigSurfaces, realConfigSurfaces, snapshotConfigSurfaces } from '../helpers/realConfigGuard';

const ROOT = path.resolve(__dirname, '..', '..', '..');
const SETUP = path.join(ROOT, 'scripts', 'build', 'setup-wizard.mjs');
const SERVER = path.join(ROOT, 'dist', 'server', 'index-server.js');
const fwd = (p: string) => p.split(path.sep).join('/');
let port = 4820;

interface Box { base: string; home: string; ws: string; root: string; state: string; copilot: string; env: Record<string, string> }
const boxes: Box[] = [];
function box(tag: string): Box {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `wizard-r4-${tag}-`));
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
async function addEntry(b: Box, env: Record<string, unknown>, id: string): Promise<void> {
  await withServer(b, { ...env, INDEX_SERVER_BOOTSTRAP_AUTOCONFIRM: '1' }, async c => { await c.create({ id, body: id }); });
}
function writeEntry(file: string, env: Record<string, string>): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { 'index-server': { type: 'stdio', command: process.execPath, args: [fwd(SERVER)], tools: ['*'], env } } }, null, 2));
}
const entryEnv = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers['index-server'].env as Record<string, string>;
function setup(b: Box, args: string[]) {
  const r = spawnSync(process.execPath, [SETUP, '--non-interactive', '--no-deploy', '--no-preview', '--write', ...args], { cwd: b.ws, env: { ...process.env, ...b.env }, encoding: 'utf8', timeout: 120_000 });
  return { status: r.status, out: `${r.stdout}\n${r.stderr}` };
}

const realSurfaces = realConfigSurfaces();
let realBefore: Map<string, string>;
beforeAll(() => { realBefore = snapshotConfigSurfaces(realSurfaces); });
afterAll(() => { for (const b of boxes) fs.rmSync(b.base, { recursive: true, force: true }); });

describe('R3-1: a catalog change that would hide entries is gated (real servers)', () => {
  it('moved data folder: the server finds its database again (.index-server-catalog), so --root <new> applies with no gate and every entry is still shown', async () => {
    const b = box('movedok');
    const oldDir = path.join(b.base, 'C', 'instructions');
    const env = { INDEX_SERVER_DIR: fwd(oldDir), INDEX_SERVER_MUTATION: '1' };
    await addEntry(b, env, 'user-charlie');
    writeEntry(b.copilot, env);
    // A new catalog gets its marker at its next start (storageBackendChoice writeSidecar).
    expect(await listIds(b, env)).toEqual(['user-charlie']);
    expect(fs.existsSync(path.join(oldDir, CATALOG_MARKER))).toBe(true);
    const newRoot = path.join(b.base, 'C2');
    fs.renameSync(path.join(b.base, 'C'), newRoot);
    const r = setup(b, ['--target', 'copilot', '--root', newRoot]);
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toMatch(/would hide entries/);
    expect(r.out).toMatch(/catalog: .*1 entry\) -> .*C2.*1 entry\)/);
    expect(entryEnv(b.copilot).INDEX_SERVER_SQLITE_PATH).toBeUndefined();
    expect(await listIds(b, entryEnv(b.copilot))).toEqual(['user-charlie']);
  }, 300_000);

  it('moved data folder whose marker is gone (entries really lost): --root <new> without --replace writes nothing and names the old database; following the advice shows the entries again', async () => {
    const b = box('moved');
    const oldDir = path.join(b.base, 'C', 'instructions');
    const env = { INDEX_SERVER_DIR: fwd(oldDir), INDEX_SERVER_MUTATION: '1' };
    await addEntry(b, env, 'user-charlie');
    writeEntry(b.copilot, env);
    expect(await listIds(b, env)).toEqual(['user-charlie']);
    // The user moves the data folder without the marker. The database per catalog stays under the state folder.
    fs.rmSync(path.join(oldDir, CATALOG_MARKER));
    const newRoot = path.join(b.base, 'C2');
    fs.renameSync(path.join(b.base, 'C'), newRoot);
    const before = fs.readFileSync(b.copilot, 'utf8');
    const gated = setup(b, ['--target', 'copilot', '--root', newRoot]);
    expect(gated.status, gated.out).toBe(2);
    expect(fs.readFileSync(b.copilot, 'utf8')).toBe(before);
    expect(gated.out).toMatch(/would hide entries/);
    expect(gated.out).toMatch(/1 entry\) to .*0 entries\)/);
    const oldDb = /still in the database (\S+?)\. To keep using it/.exec(gated.out)?.[1];
    expect(oldDb, gated.out).toBeDefined();
    expect(fs.existsSync(oldDb!)).toBe(true);
    expect(path.resolve(oldDb!).toLowerCase().startsWith(path.resolve(b.state).toLowerCase())).toBe(true);
    // --replace applies it: the client now serves the new, empty catalog.
    const applied = setup(b, ['--target', 'copilot', '--root', newRoot, '--replace']);
    expect(applied.status, applied.out).toBe(0);
    expect(await listIds(b, entryEnv(b.copilot))).toEqual([]);
    // The advice: point INDEX_SERVER_SQLITE_PATH at the old database. The entries are back, and a re-run keeps them.
    const cfg = JSON.parse(fs.readFileSync(b.copilot, 'utf8'));
    Object.assign(cfg.mcpServers['index-server'].env, { INDEX_SERVER_SQLITE_PATH: fwd(oldDb!), INDEX_SERVER_STORAGE_BACKEND: 'sqlite' });
    fs.writeFileSync(b.copilot, JSON.stringify(cfg, null, 2));
    expect(await listIds(b, entryEnv(b.copilot))).toEqual(['user-charlie']);
    const again = setup(b, ['--target', 'copilot', '--root', newRoot]);
    expect(again.status, again.out).toBe(0);
    expect(await listIds(b, entryEnv(b.copilot))).toEqual(['user-charlie']);
  }, 300_000);

  it('two clients on different catalogs: --root A does not move the client on B, and nothing is written', async () => {
    const b = box('two');
    const claude = path.join(b.home, '.claude.json');
    const envA = { INDEX_SERVER_DIR: fwd(path.join(b.base, 'A', 'instructions')), INDEX_SERVER_MUTATION: '1' };
    const envB = { INDEX_SERVER_DIR: fwd(path.join(b.base, 'B', 'instructions')), INDEX_SERVER_MUTATION: '1' };
    await addEntry(b, envA, 'user-alpha');
    await addEntry(b, envB, 'user-bravo');
    writeEntry(b.copilot, envA);
    writeEntry(claude, envB);
    const before = [fs.readFileSync(b.copilot, 'utf8'), fs.readFileSync(claude, 'utf8')];
    const r = setup(b, ['--target', 'copilot,claude-code', '--root', path.join(b.base, 'A')]);
    expect(r.status, r.out).toBe(2);
    expect(r.out).toContain(`${claude}: the catalog change would hide entries`);
    expect(r.out).not.toContain(`${b.copilot}: the catalog change`);
    expect(r.out).toMatch(/Not in the new catalog: user-bravo/);
    expect([fs.readFileSync(b.copilot, 'utf8'), fs.readFileSync(claude, 'utf8')]).toEqual(before);
    expect(await listIds(b, entryEnv(b.copilot))).toEqual(['user-alpha']);
    expect(await listIds(b, entryEnv(claude))).toEqual(['user-bravo']);
    // Without --root each client keeps its own catalog, and the run applies.
    const plain = setup(b, ['--target', 'copilot,claude-code', '--replace']);
    expect(plain.status, plain.out).toBe(0);
    expect(await listIds(b, entryEnv(b.copilot))).toEqual(['user-alpha']);
    expect(await listIds(b, entryEnv(claude))).toEqual(['user-bravo']);
  }, 300_000);
});

describe('round-4 real-profile guard', () => {
  it('left the real client files untouched', () => {
    expect(diffConfigSurfaces(realBefore, snapshotConfigSurfaces(realSurfaces))).toEqual([]);
  });
});
