/**
 * #689 (test half) + #637 + the #714 advisory: test runs never touch the real
 * state root.
 *
 * src/tests/setupStateIsolation.ts redirects LOCALAPPDATA / XDG_STATE_HOME
 * (the inputs of the default state root) into the worker's temp dir, records
 * the real root(s) in INDEX_SERVER_TEST_REAL_STATE_ROOT and marks the run with
 * INDEX_SERVER_TEST_RUN=1. config/configUtils.ts refuses to start a marked
 * process whose state root is a real one. These rows pin each piece. The
 * whole-suite proof is scripts/testing/verify-state-root-isolation.mjs.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { STATE_ROOT } from '../../config/configUtils';

const DIST = path.join(__dirname, '../../../dist');
const SERVER = path.join(DIST, 'server', 'index-server.js');
const fold = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
const realRoots = () => (process.env.INDEX_SERVER_TEST_REAL_STATE_ROOT ?? '').split(path.delimiter).filter(Boolean);
const under = (p: string, root: string) => fold(p) === fold(root) || fold(p).startsWith(fold(root) + path.sep);

const scratch: string[] = [];
afterAll(() => { for (const d of scratch) fs.rmSync(d, { recursive: true, force: true }); });
function tempDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  scratch.push(d);
  return d;
}
function filesUnder(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else out.push(p); }
  };
  walk(dir);
  return out;
}

describe('#689: the test run itself is marked and isolated', () => {
  it('this worker carries the marker and the real root(s), and its STATE_ROOT is under the redirected temp default, not a real root', () => {
    expect(process.env.INDEX_SERVER_TEST_RUN).toBe('1');
    expect(realRoots().length, 'the real production root was not recorded').toBeGreaterThan(0);
    for (const real of realRoots()) expect(under(STATE_ROOT, real), `this worker resolved the real state root ${real}`).toBe(false);
    const defaultBase = process.platform === 'win32' ? process.env.LOCALAPPDATA! : process.env.XDG_STATE_HOME!;
    expect(fold(STATE_ROOT)).toBe(fold(path.join(defaultBase, 'index-server')));
    expect(under(STATE_ROOT, os.tmpdir()), 'the redirected root is not a temp dir').toBe(true);
  });

  it('a child that inherits process.env (as 34 of the 35 server spawn sites do) resolves the same temp root', () => {
    const r = spawnSync(process.execPath, ['-e', `process.stdout.write(require(${JSON.stringify(path.join(DIST, 'config', 'configUtils.js'))}).STATE_ROOT)`], { encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    expect(fold(r.stdout)).toBe(fold(STATE_ROOT));
    for (const real of realRoots()) expect(under(r.stdout, real)).toBe(false);
  });
});

describe('#689: a marked process refuses to start on a real state root', { timeout: 30_000 }, () => {
  it('the server entry point exits before writing anything when the marker is set and the state root is a real one', () => {
    const fakeProd = tempDir('fake-prod-root-');
    const r = spawnSync(process.execPath, [SERVER], {
      encoding: 'utf8', timeout: 20_000,
      env: { ...process.env, INDEX_SERVER_STATE_ROOT: fakeProd, INDEX_SERVER_TEST_REAL_STATE_ROOT: fakeProd, INDEX_SERVER_TEST_RUN: '1' },
    });
    expect(r.status, 'the server started on a real state root during a test run').not.toBe(0);
    expect(r.stderr).toMatch(/Refusing to start: this is a test run/);
    expect(filesUnder(fakeProd), 'the refused server still wrote into the real root').toEqual([]);
  });

  // Trinity's #739 review: the two matching rules the guard claims (inside a real
  // root, and case-insensitive on win32) each need a row that can fail.
  it('a state root INSIDE a real root is refused too (an inherited INDEX_SERVER_STATE_ROOT pointing at a subfolder)', () => {
    const fakeProd = tempDir('fake-prod-root-');
    const r = spawnSync(process.execPath, [SERVER], {
      encoding: 'utf8', timeout: 20_000,
      env: { ...process.env, INDEX_SERVER_STATE_ROOT: path.join(fakeProd, 'nested'), INDEX_SERVER_TEST_REAL_STATE_ROOT: fakeProd, INDEX_SERVER_TEST_RUN: '1' },
    });
    expect(r.status, 'a state root nested inside the real root was accepted').not.toBe(0);
    expect(r.stderr).toMatch(/Refusing to start: this is a test run/);
    expect(filesUnder(fakeProd), 'the refused server still wrote into the real root').toEqual([]);
  });

  it.runIf(process.platform === 'win32')('on Windows, the real root listed in a different case is still refused', () => { // SKIP_OK: win32-only: case-insensitive paths
    const fakeProd = tempDir('fake-prod-root-');
    const r = spawnSync(process.execPath, [SERVER], {
      encoding: 'utf8', timeout: 20_000,
      env: { ...process.env, INDEX_SERVER_STATE_ROOT: fakeProd, INDEX_SERVER_TEST_REAL_STATE_ROOT: fakeProd.toUpperCase(), INDEX_SERVER_TEST_RUN: '1' },
    });
    expect(r.status, 'a case variant of the real root was accepted on win32').not.toBe(0);
    expect(filesUnder(fakeProd), 'the refused server still wrote into the real root').toEqual([]);
  });

  it('control: without the marker the same server starts and writes its log into that root', async () => {
    const fakeProd = tempDir('fake-prod-root-');
    const env: NodeJS.ProcessEnv = { ...process.env, INDEX_SERVER_STATE_ROOT: fakeProd, INDEX_SERVER_TEST_REAL_STATE_ROOT: fakeProd };
    delete env.INDEX_SERVER_TEST_RUN;
    const child = spawn(process.execPath, [SERVER], { env, stdio: ['pipe', 'ignore', 'ignore'] });
    try {
      const log = path.join(fakeProd, 'logs', 'mcp-server.log');
      const deadline = Date.now() + 15_000;
      while (!fs.existsSync(log) && Date.now() < deadline) await new Promise(r => setTimeout(r, 100));
      expect(fs.existsSync(log), 'control: an unmarked server did not write its log, so the refusal row is vacuous').toBe(true);
    } finally {
      child.kill();
      await new Promise(r => child.once('exit', r));
    }
  });
});

describe('#637: the marker turns test-only behaviour on in children that lose VITEST and NODE_ENV', () => {
  function isTestEnvironmentIn(env: NodeJS.ProcessEnv): string {
    const r = spawnSync(process.execPath, ['-e', `process.stdout.write(String(require(${JSON.stringify(path.join(DIST, 'utils', 'envUtils.js'))}).isTestEnvironment()))`], { encoding: 'utf8', env });
    expect(r.status, r.stderr).toBe(0);
    return r.stdout;
  }
  const withoutRunnerVars = () => { const env = { ...process.env }; delete env.VITEST; delete env.NODE_ENV; delete env.TEST; return env; };

  it('with only INDEX_SERVER_TEST_RUN=1, isTestEnvironment() is true (so activity logging stays off)', () => {
    expect(isTestEnvironmentIn({ ...withoutRunnerVars(), INDEX_SERVER_TEST_RUN: '1' })).toBe('true');
  });

  it('control: with neither the marker nor VITEST/NODE_ENV it is false', () => {
    const env = withoutRunnerVars();
    delete env.INDEX_SERVER_TEST_RUN;
    expect(isTestEnvironmentIn(env)).toBe('false');
  });
});
