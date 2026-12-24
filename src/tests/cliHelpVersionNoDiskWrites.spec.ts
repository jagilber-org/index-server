/**
 * `--help` and `--version` must print and exit without touching the disk (#867).
 *
 * Measured on 1.50.0 in an empty working directory with a temp home:
 *  - `--help` created ./instructions with the four seed files and a log file
 *    under the state root before printing, because the logger and the startup
 *    path ran first.
 *  - `--version` was not a flag at all: it started the server, which seeded
 *    ./instructions, wrote _manifest.json, logs and metrics/activity.db.
 *  - `--setup` printed the server's JSON log lines and seeded ./instructions
 *    before the wizard's first prompt.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const ROOT = path.join(__dirname, '..', '..');
const DIST = path.join(ROOT, 'dist', 'server', 'index-server.js');
const VERSION = (JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { version: string }).version;
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function listFiles(dir: string): string[] {
  const out: string[] = [];
  (function walk(d: string) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p); else out.push(path.relative(dir, p));
    }
  })(dir);
  return out;
}

function runIsolated(args: string[]) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-nodisk-'));
  dirs.push(base);
  const cwd = path.join(base, 'cwd'); const home = path.join(base, 'home');
  fs.mkdirSync(cwd); fs.mkdirSync(home);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith('INDEX_SERVER_')) env[k] = v;
  Object.assign(env, {
    USERPROFILE: home, HOME: home, LOCALAPPDATA: path.join(home, 'AppData', 'Local'), APPDATA: path.join(home, 'AppData', 'Roaming'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'), XDG_CACHE_HOME: path.join(home, '.cache'), XDG_CONFIG_HOME: path.join(home, '.config'),
  });
  const r = spawnSync(process.execPath, [DIST, ...args], { cwd, env, encoding: 'utf8', timeout: 20000, input: '' });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, files: listFiles(base) };
}

describe('CLI flags that only print', () => {
  it.each([['--help'], ['-h']])('%s prints the help, exits 0 and writes nothing', (flag) => {
    const r = runIsolated([flag]);
    expect(r.status).toBe(0);
    expect(`${r.stdout}${r.stderr}`).toMatch(/index-server - Model Context Protocol Server/);
    expect(r.files).toEqual([]);
  });

  it('--version prints the package version, exits 0 and writes nothing', () => {
    const r = runIsolated(['--version']);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe(VERSION);
    expect(r.files).toEqual([]);
  });

  it('--setup hands over to the wizard before any server module logs or writes', () => {
    // No terminal here, so the wizard refuses to ask questions and exits 2 (#872).
    // What matters is that the refusal comes from the wizard, and that the server
    // printed nothing and created nothing first.
    const r = runIsolated(['--setup']);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/terminal/i);
    expect(r.stderr).not.toMatch(/"level":"/);
    expect(r.files).toEqual([]);
  });

  it('--help wins over other flags without starting anything', () => {
    const r = runIsolated(['--dashboard', '--help']);
    expect(r.status).toBe(0);
    expect(r.files).toEqual([]);
  });
});
