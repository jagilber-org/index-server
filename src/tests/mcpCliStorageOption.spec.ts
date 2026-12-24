/**
 * `--mcp-upsert --storage sqlite|json` (#867, installer parity with the setup
 * wizard's --storage). Before, the storage backend could only be passed as
 * `--env INDEX_SERVER_STORAGE_BACKEND=...`.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const DIST = path.join(__dirname, '..', '..', 'dist', 'server', 'index-server.js');
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function upsert(extra: string[]) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-storage-'));
  dirs.push(base);
  const root = path.join(base, 'root'); const home = path.join(base, 'home');
  fs.mkdirSync(root); fs.mkdirSync(home);
  const r = spawnSync(process.execPath, [DIST, '--mcp-upsert', '--target', 'copilot-cli-workspace', '--dry-run', '--json', ...extra], {
    cwd: root, encoding: 'utf8', timeout: 20000,
    env: { ...process.env, HOME: home, USERPROFILE: home, INDEX_SERVER_MCP_CONFIG_ROOT: root, INDEX_SERVER_STATE_ROOT: path.join(base, 'state') },
  });
  let out: { ok?: boolean; error?: string; server?: { env?: Record<string, string> } } = {};
  try { out = JSON.parse(r.stdout); } catch { /* not JSON */ }
  return { status: r.status, out, stderr: r.stderr };
}

describe('--mcp-upsert --storage', () => {
  it.each(['sqlite', 'json'])('--storage %s sets INDEX_SERVER_STORAGE_BACKEND', (backend) => {
    const r = upsert(['--storage', backend]);
    expect(r.status).toBe(0);
    expect(r.out.server?.env?.INDEX_SERVER_STORAGE_BACKEND).toBe(backend);
  });

  it('accepts --storage=<backend>', () => {
    expect(upsert(['--storage=sqlite']).out.server?.env?.INDEX_SERVER_STORAGE_BACKEND).toBe('sqlite');
  });

  it('rejects an unknown backend with exit 2 and names the valid ones', () => {
    const r = upsert(['--storage', 'postgres']);
    expect(r.status).toBe(2);
    expect(r.out.ok).toBe(false);
    expect(r.out.error).toMatch(/sqlite/);
    expect(r.out.error).toMatch(/json/);
  });

  it('rejects --storage that contradicts --env INDEX_SERVER_STORAGE_BACKEND', () => {
    const r = upsert(['--storage', 'sqlite', '--env', 'INDEX_SERVER_STORAGE_BACKEND=json']);
    expect(r.status).toBe(2);
    expect(r.out.error).toMatch(/conflict/i);
  });
});
