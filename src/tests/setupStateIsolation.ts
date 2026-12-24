/**
 * Redirect machine-wide server state to a per-worker temp directory.
 *
 * WHY THIS EXISTS
 *
 * Several config values — the messaging store, logs, metrics, the activity DB,
 * the instruction catalog — are resolved once into the MEMOIZED runtime config
 * (`getRuntimeConfig()` caches; only `reloadRuntimeConfig()` re-reads env).
 * Modules capture them at import time: `handlers.messaging.ts:28` reads config
 * at module scope, and `bootstrapGating.ts:32` resolves through
 * `getInstructionsDir()`.
 *
 * A spec that sets `process.env.INDEX_SERVER_MESSAGING_DIR` inside `beforeEach`
 * is therefore too late: the config was already built, pointing at the real
 * user store, and the override silently does nothing. The spec's `afterEach`
 * then deletes its unused temp dir and looks like it cleaned up.
 *
 * MEASURED, not theorised. Running the suite against a snapshot of real user
 * state showed it writing:
 *   - <STATE_ROOT>/data/messaging/messages.jsonl  (a live inter-agent message,
 *     visible in the running server's dashboard, surviving every manual clear
 *     because the next test run recreated it)
 *   - <INDEX_SERVER_DIR>/bootstrap.confirmed.json in the real catalog
 *
 * Fixing the offending specs one at a time is whack-a-mole: the sweep found 40+
 * specs that set an INDEX_SERVER_* var without reloading. This closes the class
 * instead, by making the real paths unreachable before any spec module loads.
 *
 * setupFiles run in the worker BEFORE the test file is imported, so the
 * defaults below are in place by the time any module memoizes config.
 *
 * Existing values are never overwritten — specs that deliberately exercise path
 * resolution (e.g. messagingDirResolution.spec.ts, stateRootImportOrder.spec.ts)
 * set their own and still win.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

const WORKER_TAG = `vitest-${process.pid}`;
const ROOT = path.join(os.tmpdir(), 'index-server-test-state', WORKER_TAG);

function defaultEnv(name: string, value: string): void {
  const current = process.env[name];
  if (typeof current === 'string' && current.trim().length > 0) return;
  process.env[name] = value;
}

try {
  fs.mkdirSync(ROOT, { recursive: true });

  // #689/#637/#714: the STATE ROOT itself. INDEX_SERVER_STATE_ROOT is not set
  // here, because four specs exist to assert the DEFAULT resolution (stateRoot,
  // stateRootCwdCleanliness, activityDbPath, adminConfigRoute). Instead the
  // INPUTS of the default are redirected: LOCALAPPDATA (Windows) and
  // XDG_STATE_HOME (POSIX). The default code path still runs, it just lands in
  // this worker's temp dir, and every child that inherits process.env (34 of
  // the suite's 35 server spawn sites) lands there too. Measured before this:
  // test servers wrote the production mcp-server.log, the audit log and
  // metrics/activity.db (#637: 91% of one real activity DB was test fixtures).
  //
  // The real root(s) are recorded first, with the test-run marker, so
  // config/configUtils.ts refuses to start any marked process that still
  // resolves to one of them (a spawn that overrides the redirect, or an
  // inherited INDEX_SERVER_STATE_ROOT pointing at real state).
  if (process.env.INDEX_SERVER_TEST_RUN !== '1') {
    const realRoots: string[] = [];
    const inherited = process.env.INDEX_SERVER_STATE_ROOT?.trim();
    if (inherited) realRoots.push(path.resolve(inherited));
    realRoots.push(process.platform === 'win32'
      ? path.resolve(process.env.LOCALAPPDATA?.trim() || path.join(os.homedir(), 'AppData', 'Local'), 'index-server')
      : path.resolve(process.env.XDG_STATE_HOME?.trim() || path.join(os.homedir(), '.local', 'state'), 'index-server'));
    process.env.INDEX_SERVER_TEST_REAL_STATE_ROOT = realRoots.join(path.delimiter);
    process.env.INDEX_SERVER_TEST_RUN = '1';
    // A developer shell that exports the real root must not leak into the run.
    delete process.env.INDEX_SERVER_STATE_ROOT;
  }
  process.env.LOCALAPPDATA = path.join(ROOT, 'localappdata');
  process.env.XDG_STATE_HOME = path.join(ROOT, 'xdg-state');

  // The messaging store is the one that leaked into a running server's
  // dashboard, so it is pinned explicitly rather than derived.
  defaultEnv('INDEX_SERVER_MESSAGING_DIR', path.join(ROOT, 'messaging'));

  // The instruction catalog. Without this, any spec that does not set
  // INDEX_SERVER_DIR reads — and bootstrap-gating WRITES — the operator's real
  // catalog.
  defaultEnv('INDEX_SERVER_DIR', path.join(ROOT, 'instructions'));

  // 1.50.0: with INDEX_SERVER_STORAGE_BACKEND unset, a NEW (empty) catalog gets
  // SQLite. The suite was written when unset meant JSON, and most specs build
  // an empty temp catalog, so they are pinned to the backend they were written
  // for. Specs that exercise the default itself delete the variable
  // (storageBackendDefault*.spec.ts, storageBackendStartup.spec.ts); specs for
  // SQLite set it, as before.
  defaultEnv('INDEX_SERVER_STORAGE_BACKEND', 'json');
  fs.mkdirSync(path.join(ROOT, 'instructions'), { recursive: true });
} catch {
  // Never let isolation setup fail a run outright; a broken temp dir should
  // surface as the specs' own failures, not an opaque setup crash.
}

const jsdomWindow = (globalThis as typeof globalThis & { jsdom?: { window: Window } }).jsdom?.window;
if (jsdomWindow) {
  for (const storage of ['localStorage', 'sessionStorage'] as const) {
    Object.defineProperty(globalThis, storage, {
      configurable: true,
      writable: true,
      value: jsdomWindow[storage],
    });
  }
}

export {};
