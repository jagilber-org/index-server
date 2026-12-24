/**
 * Server environment for test harnesses that run OUTSIDE vitest (#846).
 *
 * src/tests/setupStateIsolation.ts isolates every vitest worker, but a probe
 * started with plain `node` (scripts/hooks/pre-push-integrity.ps1 runs two)
 * never loads it. Their servers resolved the real per-user state root, and
 * one pre-push run wrote 108 activity rows and 4 catalog_samples into
 * <LOCALAPPDATA>/index-server/metrics/activity.db, the database the
 * production dashboard charts from.
 *
 * isolatedServerEnv() gives the servers a temp INDEX_SERVER_STATE_ROOT and the
 * same test-run marker the vitest setup uses (INDEX_SERVER_TEST_RUN=1 plus the
 * real root(s) in INDEX_SERVER_TEST_REAL_STATE_ROOT), so config/configUtils.ts
 * refuses to start a server that still resolves the real root, and activity
 * telemetry stays off (activityLog.isEnabled). INDEX_SERVER_METRICS_DIR and
 * INDEX_SERVER_ACTIVITY_DB are dropped: an override exported by a developer
 * shell names the real metrics dir directly and would bypass the temp root.
 *
 * Everything else in the base env (INDEX_SERVER_DIR, storage backend, ...) is
 * kept, so a probe still tests what it was pointed at.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** The default state root config/configUtils.ts resolves for `env` (no INDEX_SERVER_STATE_ROOT). */
export function defaultStateRoot(env = process.env, platform = process.platform) {
  if (platform === 'win32') {
    return path.resolve(env.LOCALAPPDATA?.trim() || path.join(os.homedir(), 'AppData', 'Local'), 'index-server');
  }
  return path.resolve(env.XDG_STATE_HOME?.trim() || path.join(os.homedir(), '.local', 'state'), 'index-server');
}

/**
 * @param {NodeJS.ProcessEnv} [baseEnv] env to derive from; not mutated
 * @param {{ prefix?: string }} [opts]
 * @returns {{ env: NodeJS.ProcessEnv, stateRoot: string, cleanup: () => void }}
 */
export function isolatedServerEnv(baseEnv = process.env, { prefix = 'index-server-harness-' } = {}) {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const env = { ...baseEnv };

  const realRoots = [];
  const inherited = env.INDEX_SERVER_STATE_ROOT?.trim();
  if (inherited) realRoots.push(path.resolve(inherited));
  realRoots.push(defaultStateRoot(env));
  // Started from inside a marked run (a vitest spec): keep the real roots it already lists.
  if (env.INDEX_SERVER_TEST_RUN === '1') {
    for (const p of (env.INDEX_SERVER_TEST_REAL_STATE_ROOT ?? '').split(path.delimiter)) {
      if (p.trim()) realRoots.push(path.resolve(p.trim()));
    }
  }

  delete env.INDEX_SERVER_METRICS_DIR;
  delete env.INDEX_SERVER_ACTIVITY_DB;
  env.INDEX_SERVER_STATE_ROOT = stateRoot;
  env.INDEX_SERVER_TEST_RUN = '1';
  env.INDEX_SERVER_TEST_REAL_STATE_ROOT = [...new Set(realRoots)].join(path.delimiter);

  const cleanup = () => {
    try { fs.rmSync(stateRoot, { recursive: true, force: true }); } catch { /* best effort: a server may still hold a file */ }
  };
  return { env, stateRoot, cleanup };
}
