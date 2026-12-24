/**
 * #846: tests and dev clones wrote into the shared per-user metrics DB
 * (<LOCALAPPDATA>/index-server/metrics/activity.db, the file the production
 * dashboard charts from).
 *
 * Measured on main f7a275c2 against a copy of the real file: 97 catalogs in
 * catalog_samples, and 81 of the 198 `instance` cwd groups in `activity` hold an
 * exact multiple of 108 rows. One pre-push integrity run writes exactly 108
 * activity rows (28 from adhoc-mutation-integrity.mjs + 80 from
 * adhoc-concurrent-integrity.mjs) and 4 catalog_samples keyed
 * `json:<clone>/instructions`. Both probes run OUTSIDE vitest
 * (scripts/hooks/pre-push-integrity.ps1), so setupStateIsolation.ts never
 * applies to them and their servers resolved the real state root.
 *
 * Two holes, one row group each:
 *   1. The #689 refusal (config/configUtils.ts) checked STATE_ROOT only. An
 *      explicit INDEX_SERVER_ACTIVITY_DB or INDEX_SERVER_METRICS_DIR override
 *      inside a real root was accepted silently under the test-run marker.
 *   2. Harnesses that run outside vitest gave their servers no state root of
 *      their own. scripts/testing/isolated-state-env.mjs now does, and every
 *      probe the pre-push integrity hook runs must use it.
 * The end-to-end proof (both probes run the way the hook runs them, against a
 * sandbox profile) is src/tests/issue846PrePushProbeIsolation.spec.ts.
 */
import { describe, it, expect, afterAll, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { resolveActivityDbPath } from '../../config/serviceEnv';
import { parseMetricsConfig } from '../../config/serverConfig';

const REPO = path.join(__dirname, '../../..');
const DIST = path.join(REPO, 'dist');
const SERVER = path.join(DIST, 'server', 'index-server.js');
const HELPER = path.join(REPO, 'scripts', 'testing', 'isolated-state-env.mjs');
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

// Rows set env for one call and restore it, so nothing leaks into later specs.
const ENV_KEYS = ['INDEX_SERVER_ACTIVITY_DB', 'INDEX_SERVER_METRICS_DIR', 'INDEX_SERVER_TEST_RUN', 'INDEX_SERVER_TEST_REAL_STATE_ROOT'] as const;
const saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
});
/** A stand-in production root, listed as real for this row only. The real one is never touched. */
function fakeProdRoot(): string {
  const fakeProd = tempDir('fake-prod-root-846-');
  process.env.INDEX_SERVER_TEST_REAL_STATE_ROOT = [saved.INDEX_SERVER_TEST_REAL_STATE_ROOT, fakeProd].filter(Boolean).join(path.delimiter);
  return fakeProd;
}

describe('#846: this worker resolves its metrics dir and activity DB outside every real state root', () => {
  it('resolveActivityDbPath() and the metrics dir both land outside each recorded real root', () => {
    expect(process.env.INDEX_SERVER_TEST_RUN).toBe('1');
    expect(realRoots().length, 'the real production root was not recorded').toBeGreaterThan(0);
    const db = resolveActivityDbPath();
    const metricsDir = parseMetricsConfig().dir;
    for (const real of realRoots()) {
      expect(under(db, real), `this worker's activity DB ${db} is inside the real state root ${real}`).toBe(false);
      expect(under(metricsDir, real), `this worker's metrics dir ${metricsDir} is inside the real state root ${real}`).toBe(false);
    }
  });
});

describe('#846: a marked test run refuses an explicit metrics/activity override inside a real state root', () => {
  it('INDEX_SERVER_ACTIVITY_DB inside a real root throws, naming the variable and the path', () => {
    const fakeProd = fakeProdRoot();
    const target = path.join(fakeProd, 'metrics', 'activity.db');
    process.env.INDEX_SERVER_ACTIVITY_DB = target;
    expect(() => resolveActivityDbPath()).toThrow(/Refusing to use INDEX_SERVER_ACTIVITY_DB .*test run.*#846/);
    expect(() => resolveActivityDbPath()).toThrow(target);
  });

  it('INDEX_SERVER_METRICS_DIR inside a real root throws from both resolvers (activity DB and metrics dir)', () => {
    const fakeProd = fakeProdRoot();
    process.env.INDEX_SERVER_METRICS_DIR = path.join(fakeProd, 'metrics');
    expect(() => resolveActivityDbPath()).toThrow(/Refusing to use INDEX_SERVER_METRICS_DIR .*#846/);
    expect(() => parseMetricsConfig()).toThrow(/Refusing to use INDEX_SERVER_METRICS_DIR .*#846/);
  });

  it.runIf(process.platform === 'win32')('on Windows, the real root listed in a different case is still refused', () => { // SKIP_OK: win32-only: case-insensitive paths
    const fakeProd = tempDir('fake-prod-root-846-');
    process.env.INDEX_SERVER_TEST_REAL_STATE_ROOT = fakeProd.toUpperCase();
    process.env.INDEX_SERVER_ACTIVITY_DB = path.join(fakeProd.toLowerCase(), 'metrics', 'activity.db');
    expect(() => resolveActivityDbPath()).toThrow(/Refusing to use INDEX_SERVER_ACTIVITY_DB/);
  });

  it('control: the same overrides without the marker resolve normally (a production server is unaffected)', () => {
    const fakeProd = fakeProdRoot();
    delete process.env.INDEX_SERVER_TEST_RUN;
    process.env.INDEX_SERVER_ACTIVITY_DB = path.join(fakeProd, 'metrics', 'activity.db');
    expect(fold(resolveActivityDbPath())).toBe(fold(path.join(fakeProd, 'metrics', 'activity.db')));
    delete process.env.INDEX_SERVER_ACTIVITY_DB;
    process.env.INDEX_SERVER_METRICS_DIR = path.join(fakeProd, 'metrics');
    expect(fold(parseMetricsConfig().dir)).toBe(fold(path.join(fakeProd, 'metrics')));
  });

  it('control: under the marker, overrides OUTSIDE every real root resolve normally (specs that redirect telemetry keep working)', () => {
    fakeProdRoot();
    const elsewhere = tempDir('metrics-846-ok-');
    process.env.INDEX_SERVER_ACTIVITY_DB = path.join(elsewhere, 'activity.db');
    expect(fold(resolveActivityDbPath())).toBe(fold(path.join(elsewhere, 'activity.db')));
    delete process.env.INDEX_SERVER_ACTIVITY_DB;
    process.env.INDEX_SERVER_METRICS_DIR = elsewhere;
    expect(fold(resolveActivityDbPath())).toBe(fold(path.join(elsewhere, 'activity.db')));
    expect(fold(parseMetricsConfig().dir)).toBe(fold(elsewhere));
  });
});

describe('#846: the server entry point refuses a metrics dir inside a real root', { timeout: 30_000 }, () => {
  it('a marked server with a temp state root but INDEX_SERVER_METRICS_DIR inside a real root exits before writing there', () => {
    const fakeProd = tempDir('fake-prod-root-846-');
    const r = spawnSync(process.execPath, [SERVER], {
      encoding: 'utf8', timeout: 20_000, input: '',
      env: {
        ...process.env,
        INDEX_SERVER_STATE_ROOT: tempDir('state-846-'),
        INDEX_SERVER_METRICS_DIR: path.join(fakeProd, 'metrics'),
        INDEX_SERVER_TEST_REAL_STATE_ROOT: fakeProd,
        INDEX_SERVER_TEST_RUN: '1',
      },
    });
    expect(r.status, `a marked server accepted a metrics dir inside the real root\n${r.stderr}`).not.toBe(0);
    expect(r.stderr).toMatch(/Refusing to use INDEX_SERVER_METRICS_DIR/);
    const leaked = filesUnder(fakeProd);
    expect(leaked, `the refused server still wrote into the real root:\n${leaked.join('\n')}`).toEqual([]);
  });
});

type IsolatedServerEnv = (base?: NodeJS.ProcessEnv) => { env: NodeJS.ProcessEnv; stateRoot: string; cleanup: () => void };
// Variable path, so a missing helper is a red row rather than a collection error.
async function loadHelper(): Promise<{ isolatedServerEnv: IsolatedServerEnv }> {
  const href = pathToFileURL(HELPER).href;
  return import(/* @vite-ignore */ href);
}

describe('#846: harnesses outside vitest give their servers an isolated, marked state root', () => {
  it('isolatedServerEnv() returns a temp state root, the marker, the base env\'s real root(s), and drops metrics overrides', async () => {
    expect(fs.existsSync(HELPER), `missing ${path.relative(REPO, HELPER)}`).toBe(true);
    const { isolatedServerEnv } = await loadHelper();
    const profile = tempDir('profile-846-');
    const inheritedRoot = tempDir('inherited-root-846-');
    const base: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      LOCALAPPDATA: path.join(profile, 'AppData', 'Local'),
      XDG_STATE_HOME: path.join(profile, '.local', 'state'),
      INDEX_SERVER_STATE_ROOT: inheritedRoot,
      INDEX_SERVER_METRICS_DIR: path.join(profile, 'shared-metrics'),
      INDEX_SERVER_ACTIVITY_DB: path.join(profile, 'shared.db'),
      INDEX_SERVER_DIR: path.join(profile, 'catalog'),
      KEEP_ME: 'yes',
    };
    const frozen = JSON.stringify(base);
    const { env, stateRoot, cleanup } = isolatedServerEnv(base);
    scratch.push(stateRoot);
    expect(JSON.stringify(base), 'isolatedServerEnv mutated its input').toBe(frozen);
    expect(fold(env.INDEX_SERVER_STATE_ROOT!)).toBe(fold(stateRoot));
    expect(under(stateRoot, os.tmpdir()), 'the harness state root is not under the temp dir').toBe(true);
    expect(fs.statSync(stateRoot).isDirectory()).toBe(true);
    expect(env.INDEX_SERVER_TEST_RUN).toBe('1');
    const listed = (env.INDEX_SERVER_TEST_REAL_STATE_ROOT ?? '').split(path.delimiter).map(fold);
    const defaultRoot = process.platform === 'win32'
      ? path.join(base.LOCALAPPDATA!, 'index-server')
      : path.join(base.XDG_STATE_HOME!, 'index-server');
    expect(listed, 'the base env\'s default state root is not listed as real').toContain(fold(defaultRoot));
    expect(listed, 'an inherited INDEX_SERVER_STATE_ROOT is not listed as real').toContain(fold(inheritedRoot));
    expect(env.INDEX_SERVER_METRICS_DIR, 'a shell metrics-dir override would bypass the temp state root').toBeUndefined();
    expect(env.INDEX_SERVER_ACTIVITY_DB, 'a shell activity-DB override would bypass the temp state root').toBeUndefined();
    expect(env.INDEX_SERVER_DIR).toBe(base.INDEX_SERVER_DIR);
    expect(env.KEEP_ME).toBe('yes');
    cleanup();
    expect(fs.existsSync(stateRoot), 'cleanup() left the harness state root behind').toBe(false);
  });

  it('a child given that env resolves its state root, metrics dir and activity DB inside the harness root', async () => {
    expect(fs.existsSync(HELPER), `missing ${path.relative(REPO, HELPER)}`).toBe(true);
    const { isolatedServerEnv } = await loadHelper();
    const { env, stateRoot } = isolatedServerEnv(process.env);
    scratch.push(stateRoot);
    const probe = `const c=require(${JSON.stringify(path.join(DIST, 'config', 'configUtils.js'))});`
      + `const s=require(${JSON.stringify(path.join(DIST, 'config', 'serviceEnv.js'))});`
      + `const m=require(${JSON.stringify(path.join(DIST, 'config', 'serverConfig.js'))});`
      + 'process.stdout.write(JSON.stringify([c.STATE_ROOT,s.resolveActivityDbPath(),m.parseMetricsConfig().dir]))';
    const r = spawnSync(process.execPath, ['-e', probe], { encoding: 'utf8', env });
    expect(r.status, r.stderr).toBe(0);
    for (const p of JSON.parse(r.stdout) as string[]) {
      expect(under(p, stateRoot), `${p} is outside the harness state root ${stateRoot}`).toBe(true);
      for (const real of realRoots()) expect(under(p, real), `${p} is inside the real state root ${real}`).toBe(false);
    }
  });

  it('every server-spawning probe the pre-push integrity hook runs builds its server env with isolatedServerEnv()', () => {
    const hook = fs.readFileSync(path.join(REPO, 'scripts', 'hooks', 'pre-push-integrity.ps1'), 'utf8');
    const probes = [...hook.matchAll(/Join-Path \$repoRoot ((?:'[^']+'\s*)+)/g)]
      .map(m => [...m[1].matchAll(/'([^']+)'/g)].map(x => x[1]))
      .filter(parts => parts[parts.length - 1].endsWith('.mjs'))
      .map(parts => path.join(...parts));
    expect(probes.length, 'no probe scripts found in pre-push-integrity.ps1; the row would be vacuous').toBeGreaterThanOrEqual(2);
    const offenders = probes.filter(rel => {
      const src = fs.readFileSync(path.join(REPO, rel), 'utf8');
      return /index-server\.js/.test(src) && !/\bisolatedServerEnv\(/.test(src);
    });
    expect(offenders, `these probes spawn servers on the real per-user state root (#846): ${offenders.join(', ')}`).toEqual([]);
  });
});
