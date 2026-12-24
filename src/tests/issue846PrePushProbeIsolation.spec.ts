/**
 * #846 end to end: the pre-push integrity probes must not write the per-user
 * state root (where the production dashboard's metrics/activity.db lives).
 *
 * scripts/hooks/pre-push-integrity.ps1 runs both probes with plain `node`, so
 * neither VITEST nor the #689 test-run marker reaches their servers. Each row
 * runs one probe that way: runner variables and the marker stripped, and
 * LOCALAPPDATA / XDG_STATE_HOME pointed at a sandbox profile that stands in for
 * the real one. Anything that lands under <sandbox>/index-server is a leak.
 *
 * Measured on main f7a275c2 with the same setup: the mutation probe wrote 28
 * activity rows and the concurrent probe 80 activity rows plus 4
 * catalog_samples into <profile>/index-server/metrics/activity.db.
 *
 * Slow (each row runs a full probe), so it is listed in
 * scripts/testing/slow-tests.mjs. Fast rows: unit/issue846MetricsDbIsolation.spec.ts.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const REPO = path.join(__dirname, '../..');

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

/** The environment the pre-push hook gives a probe, with a sandbox standing in for the real profile. */
function hookLikeEnv(profile: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('VITEST')) delete env[k];
  for (const k of ['NODE_ENV', 'TEST', 'INDEX_SERVER_TEST_RUN', 'INDEX_SERVER_TEST_REAL_STATE_ROOT',
    'INDEX_SERVER_STATE_ROOT', 'INDEX_SERVER_METRICS_DIR', 'INDEX_SERVER_ACTIVITY_DB']) delete env[k];
  env.LOCALAPPDATA = path.join(profile, 'AppData', 'Local');
  env.XDG_STATE_HOME = path.join(profile, '.local', 'state');
  env.INDEX_SERVER_MUTATION = '1';
  // The concurrent probe writes entries into INDEX_SERVER_DIR (default <cwd>/instructions); keep them out of the repo.
  env.INDEX_SERVER_DIR = tempDir('catalog-846-');
  return env;
}

function sandboxStateRoot(env: NodeJS.ProcessEnv): string {
  return process.platform === 'win32'
    ? path.join(env.LOCALAPPDATA!, 'index-server')
    : path.join(env.XDG_STATE_HOME!, 'index-server');
}

describe('#846: pre-push integrity probes leave the per-user state root untouched', { timeout: 180_000 }, () => {
  it('adhoc-mutation-integrity.mjs: passes, and writes nothing under the profile\'s index-server state root', () => {
    const env = hookLikeEnv(tempDir('profile-846-mut-'));
    const r = spawnSync(process.execPath, [path.join('scripts', 'diagnostics', 'adhoc-mutation-integrity.mjs')], {
      cwd: REPO, env, encoding: 'utf8', timeout: 150_000,
    });
    expect(r.status, `probe failed (so the leak check below would be vacuous)\n${r.stdout}\n${r.stderr}`).toBe(0);
    // Every case the probe ran passed (no fixed count, so adding a case to the probe does not red this row).
    expect(r.stdout).toMatch(/Results: (\d+)\/\1 passed, 0 failed/);
    const leaked = filesUnder(sandboxStateRoot(env));
    expect(leaked, `the mutation probe wrote into the per-user state root:\n${leaked.join('\n')}`).toEqual([]);
  });

  it('adhoc-concurrent-integrity.mjs: passes, and writes nothing under the profile\'s index-server state root', () => {
    const env = hookLikeEnv(tempDir('profile-846-conc-'));
    const r = spawnSync(process.execPath, [path.join('scripts', 'perf', 'adhoc-concurrent-integrity.mjs'), '--concurrency', '4', '--ops-per-client', '10'], {
      cwd: REPO, env, encoding: 'utf8', timeout: 150_000,
    });
    expect(r.status, `probe failed (so the leak check below would be vacuous)\n${r.stdout}\n${r.stderr}`).toBe(0);
    expect(r.stdout).toMatch(/PASS — All concurrent writes verified/);
    const leaked = filesUnder(sandboxStateRoot(env));
    expect(leaked, `the concurrent probe wrote into the per-user state root:\n${leaked.join('\n')}`).toEqual([]);
  });
});
