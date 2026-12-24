/**
 * Catalog preparation: what must happen before this process reads or writes
 * a catalog (#867), and the gate that holds every access until it has.
 *
 * Round 3 (#867 storage review round 2: N1-N4), the rules this module holds:
 *  1. A process writes to a catalog only once it has confirmed that the
 *     catalog's preparation is complete (pre-upgrade snapshot, seeding, the
 *     JSON record upgrade or the SQLite import, the "prepared" marker). Until
 *     then every write, including the loader's record upgrade, is refused
 *     with a retryable error (CatalogPreparingError).
 *  2. Reads wait a moment, then get the same clear "still preparing, N of M"
 *     answer; a partly imported catalog is never served as complete.
 *  3. Exactly one process prepares a catalog at a time, under the catalog's
 *     preparation lock (preparationLock.ts). The operating system releases
 *     it when that process ends, so a crash or a kill never leaves a claim
 *     behind and a reused pid never looks like a live owner. Others poll the
 *     lock and report the holder's progress (`prepare-<source>.progress.json`).
 *  4. A failed step is not marked done; the next access (at most every
 *     {@link RETRY_AFTER_MS}) or the next start runs the preparation again.
 *  5. The work runs in a worker thread (catalogPreparationWorker.ts), so the
 *     event loop keeps answering `initialize`, `tools/list`, prompts, `ping`
 *     and `health_check` whatever the size of the catalog.
 *
 * The server arms this in main() and starts it as soon as the MCP transport
 * is up. Outside the server (unit specs, scripts) nothing is armed: the store
 * handles run the SQLite import inline, under the same lock, before the first
 * read or write (prepareSqliteStore).
 */
import fs from 'fs';
import path from 'path';
import { Worker } from 'worker_threads';
import { getRuntimeConfig } from '../../config/runtimeConfig';
import { preUpgradeInputs, preparationLockPath, preparationProgressPath, readPreparedMarker, type PreUpgradeInputs } from './preUpgradeSnapshot';
import { PreparationLock } from './preparationLock';
import { isCatalogPrepared, runPreparationSteps, type PreparationProgress } from './catalogPreparationSteps';
import { importJsonOnce } from './jsonImportOnce';
import { touchVersionSignal } from '../indexVersionSignal';
import { log } from '../logger';
import type { SqliteStore } from './sqliteStore';

/** How long a tool call or route waits for the preparation before it answers "still preparing" (ms). */
export const PREPARATION_WAIT_MS = 1_500;
/** How often a process that does not hold the lock looks again (ms). */
export const LOCK_POLL_MS = 500;
/** The shortest time between two attempts after a failure (ms). */
export const RETRY_AFTER_MS = 2_000;
/** JSON-RPC code of the "catalog still being prepared" refusal. */
export const CATALOG_PREPARING_CODE = -32010;
/** The shortest time between two attempts after the snapshot could not be written (ms): each attempt copies the catalog again. */
export const SNAPSHOT_RETRY_AFTER_MS = 30_000;

export type PreparationState = 'idle' | 'preparing' | 'waiting' | 'ready' | 'failed';
export interface CatalogReadiness {
  state: PreparationState;
  /** What the preparing process (this one, or `holder: 'other'`) is doing. */
  progress?: PreparationProgress & { holder: 'this' | 'other'; pid?: number };
  error?: string;
  /** What failed, for agents and health_check: `snapshot_unwritable` names the backups folder (R3-3). */
  failure?: { code: string; folder?: string };
  /** When the next attempt may start after a failure (ms after the last one). */
  retryAfterMs?: number;
  /** The catalog's own database cannot be used: reads are served read-only from the JSON folder, writes are refused (R4-2). */
  readOnlyFallback?: string;
  /** The catalog was upgraded with no snapshot (INDEX_SERVER_UPGRADE_WITHOUT_SNAPSHOT=1), and why there is none. */
  snapshotWarning?: string;
  since: string;
  attempts: number;
}

/** A catalog access refused because the catalog is not prepared yet. Retryable. */
export class CatalogPreparingError extends Error {
  readonly code = 'catalog_preparing';
  readonly retryable = true;
  readonly retryAfterMs: number;
  constructor(readonly readiness: CatalogReadiness) { super(describeReadiness(readiness)); this.name = 'CatalogPreparingError'; this.retryAfterMs = readiness.retryAfterMs ?? RETRY_AFTER_MS; }
}

let armed = false;
let insideWorker = false;
let seedFn: () => unknown = () => undefined;
let state: PreparationState = 'idle';
let progress: CatalogReadiness['progress'];
let lastError: string | undefined;
let failure: CatalogReadiness['failure'];
let retryAfterMs = RETRY_AFTER_MS;
let snapshotWarning: string | undefined;
let readOnlyFallback: string | undefined;
let since = new Date().toISOString();
let attempts = 0;
let lastAttemptAt = 0;
let lock: PreparationLock | null = null;
let pollTimer: NodeJS.Timeout | null = null;
let waiters: Array<() => void> = [];
let inputs: PreUpgradeInputs | null = null;
let lastProgressWrite = 0;
const imported = new Set<string>(); // unarmed processes: catalogs imported inline
/** Unarmed processes: the last failed inline import per catalog, retried at most every RETRY_AFTER_MS (no re-import storm). */
const failedAt = new Map<string, { at: number; err: unknown }>();
/** Unarmed processes: how long an inline import waits for another process's preparation (ms). */
export const INLINE_LOCK_WAIT_MS = 30_000;
let inlineLockWaitMs = INLINE_LOCK_WAIT_MS;
let preparationWaitMs = PREPARATION_WAIT_MS;
/** Test seam: change how long a call waits before "still preparing"; returns the previous value. */
export function _setPreparationWaitMsForTests(ms: number): number { const prev = preparationWaitMs; preparationWaitMs = ms; return prev; }
/** Test seam: arm the gate and hold it in `s` without preparing anything (route coverage specs). */
export function _holdCatalogStateForTests(s: Exclude<PreparationState, 'idle'>, error?: string): void {
  armed = true; state = s; lastError = error; lastAttemptAt = Date.now();
  progress = s === 'preparing' ? { step: 'importing', done: 1, total: 2, holder: 'this' } : undefined;
}
/** Test seam: change the inline wait; returns the previous value. */
export function _setInlineLockWaitMsForTests(ms: number): number { const prev = inlineLockWaitMs; inlineLockWaitMs = ms; return prev; }

/** main(): this process is a server; catalog access waits for {@link startCatalogPreparation}. */
export function armCatalogPreparation(steps: { seed: () => unknown }): void {
  armed = true;
  seedFn = steps.seed;
  setState('idle');
}

/** The worker thread marks itself: it runs the steps, and never arms or imports inline. */
export function markInsidePreparationWorker(): void { insideWorker = true; }

/** Whether a catalog access may go ahead now. Always true outside the server. */
export function isCatalogReady(): boolean { return !armed || state === 'ready'; }

export function catalogReadiness(): CatalogReadiness {
  const failed = armed && state === 'failed';
  return {
    state: armed ? state : 'ready', ...(progress ? { progress } : {}), ...(lastError ? { error: lastError } : {}),
    ...(failed && failure ? { failure } : {}), ...(failed ? { retryAfterMs } : {}), ...(snapshotWarning ? { snapshotWarning } : {}), ...(readOnlyFallback && state === 'ready' ? { readOnlyFallback } : {}), since, attempts,
  };
}

function setState(s: PreparationState): void {
  if (s !== state) since = new Date().toISOString();
  state = s;
  if (s === 'ready') { progress = undefined; lastError = undefined; failure = undefined; }
  // A failure wakes the callers waiting too, so they answer it at once instead of after their wait.
  if (s === 'ready' || s === 'failed') { const w = waiters; waiters = []; for (const fn of w) fn(); }
}

/** What every read answer carries while the catalog cannot be served whole (review R4-1). */
export interface CatalogReadWarning {
  code: 'read_only_fallback' | 'catalog_db_unusable';
  /** The same text health_check shows: what is wrong, and what to do. */
  message: string;
  resultsMayBeIncomplete: true;
}

/**
 * The warning a read must carry now, or undefined (review R4-1): the catalog's
 * own database cannot be used, so reads come from the JSON folder and may miss
 * entries. Read tools attach it in the registry; /api/status shows it, so the
 * dashboard's storage banner does too.
 */
export function catalogReadWarning(): CatalogReadWarning | undefined {
  if (readOnlyFallback && (!armed || state === 'ready')) return { code: 'read_only_fallback', message: readOnlyFallback, resultsMayBeIncomplete: true };
  const s = getRuntimeConfig().storage;
  if (s?.backendUnusable) return { code: 'catalog_db_unusable', message: s.backendWarning ?? s.backendUnusable, resultsMayBeIncomplete: true };
  return undefined;
}

/** One sentence an agent can act on. */
export function describeReadiness(r: CatalogReadiness): string {
  const p = r.progress;
  const what = p ? `${p.step}${p.total ? `: ${p.done ?? 0} of ${p.total}` : ''}` : 'starting';
  if (r.state === 'failed') {
    // Round 5: the retries re-run the preparation with the settings this process started with; a changed setting needs a restart.
    const retries = r.failure?.code === 'snapshot_unwritable'
      ? `The server retries on the next call, at most every ${(r.retryAfterMs ?? RETRY_AFTER_MS) / 1000} s; the retries re-check the backups folder only and do not pick up a changed setting, which needs a restart.`
      : `It is retried on the next call, at most every ${(r.retryAfterMs ?? RETRY_AFTER_MS) / 1000} s, and on the next start.`;
    return `Preparing the catalog failed (${r.error ?? 'unknown error'}). Nothing was read or written; writes are refused until it succeeds. ${retries}`;
  }
  const who = p?.holder === 'other' ? `another index-server process${p.pid ? ` (pid ${p.pid})` : ''} is preparing it` : 'this server is preparing it';
  return `The catalog is still being prepared (${who}; ${what}). Nothing was read or written. Retry in about ${(r.retryAfterMs ?? RETRY_AFTER_MS) / 1000} s.`;
}

/**
 * Throw {@link CatalogPreparingError} unless the catalog may be accessed. On a
 * failed preparation this also starts the next attempt (rule 4).
 */
export function assertCatalogReady(): void {
  if (isCatalogReady()) return;
  if (state === 'idle' || (state === 'failed' && Date.now() - lastAttemptAt >= retryAfterMs)) startCatalogPreparation();
  if (isCatalogReady()) return;
  throw new CatalogPreparingError(catalogReadiness());
}

/** Wait up to `ms` for the catalog to be ready, starting (or retrying) the preparation if needed. */
export async function waitForCatalogReady(ms: number = preparationWaitMs): Promise<boolean> {
  if (isCatalogReady()) return true;
  if (state === 'idle' || (state === 'failed' && Date.now() - lastAttemptAt >= retryAfterMs)) startCatalogPreparation();
  if (isCatalogReady()) return true;
  if (state === 'failed') return false;
  await new Promise<void>(resolve => {
    const t = setTimeout(() => { waiters = waiters.filter(w => w !== done); resolve(); }, ms);
    const done = (): void => { clearTimeout(t); resolve(); };
    waiters.push(done);
  });
  return isCatalogReady();
}

/** The same refusal as a JSON-RPC error object for tool calls (code, message, data). */
export function catalogPreparingRpcError(): { code: number; message: string; data: Record<string, unknown>; __semantic: true } {
  const r = catalogReadiness();
  return { code: CATALOG_PREPARING_CODE, message: describeReadiness(r), data: { reason: 'catalog_preparing', retryable: true, retryAfterMs: r.retryAfterMs ?? RETRY_AFTER_MS, ...r }, __semantic: true };
}

/**
 * Start (or retry) the preparation of this process's catalog. Idempotent while
 * one is under way. Returns at once; {@link waitForCatalogReady} waits.
 */
export function startCatalogPreparation(): void {
  if (!armed || state === 'preparing' || state === 'ready') return;
  if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
  attempts++;
  lastAttemptAt = Date.now();
  try { attempt(); } catch (err) { fail(err); }
}

function attempt(): void {
  const i = inputs ?? (inputs = preUpgradeInputs());
  const lockFile = preparationLockPath(i);
  if (!i.mutationEnabled) {
    // A read-only server changes nothing and prepares nothing; it only waits while another process prepares.
    if (!isCatalogPrepared(i) && PreparationLock.isHeldElsewhere(lockFile)) return waitForOther(i);
    return setState('ready');
  }
  if (isCatalogPrepared(i)) return readyPrepared(i);
  const l = PreparationLock.tryAcquire(lockFile);
  if (!l) return waitForOther(i);
  if (isCatalogPrepared(i)) { l.release(); return readyPrepared(i); }
  lock = l;
  setState('preparing');
  progress = { step: 'checking', holder: 'this' };
  const t0 = Date.now();
  runSteps({ ...i, lockIdentity: l.identity }, 'prepare', (err, result) => {
    releaseLock(i);
    if (err) return fail(err);
    if (result?.readOnlyFallback) {
      // R4-2: served read-only from the JSON folder; not marked prepared, so the next start (after a repair) prepares it.
      readOnlyFallback = clientSafeMessage(result.readOnlyFallback, i);
      log('WARN', `[storage] ${result.readOnlyFallback}`);
      setState('ready');
      return;
    }
    log('INFO', `[storage] Catalog prepared in ${Date.now() - t0} ms (${i.backend}, ${i.backend === 'sqlite' ? i.sqlitePath : i.instructionsDir}).`);
    noteSnapshotWarning(i);
    setState('ready');
    touchVersionSignal(i.instructionsDir); // after 'ready': under SQLite it opens the store, which is gated
  });
}

/** Prepared on an earlier start: seed (idempotent, a few small files), serve, and run the SQLite upkeep off the loop. */
function readyPrepared(i: PreUpgradeInputs): void {
  noteSnapshotWarning(i);
  try { seedFn(); } catch (err) { log('WARN', `[storage] bootstrap seeding failed (${err instanceof Error ? err.message : String(err)})`); }
  setState('ready');
  if (i.backend === 'sqlite') runSteps(i, 'maintain', err => { if (err) log('WARN', `[storage] JSON import upkeep failed: ${err instanceof Error ? err.message : String(err)}; retried on the next start`); });
}

function waitForOther(i: PreUpgradeInputs): void {
  setState('waiting');
  let other: (PreparationProgress & { pid?: number }) | undefined;
  try { other = JSON.parse(fs.readFileSync(preparationProgressPath(i), 'utf8')) as PreparationProgress & { pid?: number }; } catch { /* not written yet */ }
  progress = { step: other?.step ?? 'checking', ...(other?.total ? { done: other.done, total: other.total } : {}), holder: 'other', ...(other?.pid ? { pid: other.pid } : {}) };
  pollTimer = setTimeout(() => { pollTimer = null; if (state === 'waiting') { try { attempt(); } catch (err) { fail(err); } } }, LOCK_POLL_MS);
  pollTimer.unref?.();
}

const KNOWN_FAILURES = new Set(['snapshot_unwritable', 'worker_timeout', 'catalog_db_unusable', 'lock_lost']);

function noteSnapshotWarning(i: PreUpgradeInputs): void {
  const m = readPreparedMarker(i);
  snapshotWarning = m && !m.snapshot && m.snapshotError
    ? `This catalog was upgraded by ${m.version} at ${m.at} without a pre-upgrade snapshot (${clientSafeMessage(m.snapshotError, i)}), because INDEX_SERVER_UPGRADE_WITHOUT_SNAPSHOT was set; there is no way back to the older version from that upgrade.`
    : undefined;
}

function fail(err: unknown): void {
  const e = err as { code?: unknown; folder?: unknown; detail?: unknown; stack?: unknown };
  const i = inputs;
  lastError = clientSafeMessage(err instanceof Error ? err.message : String(err), i);
  failure = { code: typeof e?.code === 'string' && KNOWN_FAILURES.has(e.code) ? e.code : 'preparation_failed', ...(typeof e?.folder === 'string' ? { folder: e.folder } : {}) };
  retryAfterMs = failure.code === 'snapshot_unwritable' ? SNAPSHOT_RETRY_AFTER_MS : RETRY_AFTER_MS;
  // The full detail (stack, every path) goes to the log only; clients get lastError (review R4-2).
  const detail = typeof e?.detail === 'string' ? e.detail : typeof e?.stack === 'string' ? e.stack : undefined;
  log('ERROR', `[storage] Catalog preparation failed: ${lastError}. Writes are refused and reads answer "preparing" until it succeeds; it is retried on the next call (at most every ${retryAfterMs / 1000} s) and on the next start.`, detail ? { detail } : undefined);
  setState('failed');
}

/**
 * The part of an error a client may see (review R4-2): its first line, no
 * stack frames, and no local path outside the catalog's own (its folder, its
 * database's folder, the backups folder, the usage snapshot's folder). The
 * full error goes to the log.
 */
export function clientSafeMessage(message: string, i: PreUpgradeInputs | null = inputs): string {
  const first = String(message).split(/\r?\n/)[0].replace(/\s+at\s+\S+\s+\(.*$/, '').trim();
  const roots = i ? [i.instructionsDir, i.sqlitePath ? path.dirname(i.sqlitePath) : '', i.backupsDir, i.usageSnapshotPath ? path.dirname(i.usageSnapshotPath) : '']
    .filter(Boolean).map(r => path.resolve(r).toLowerCase()) : [];
  const allowed = (p: string): boolean => { const abs = path.resolve(p).toLowerCase(); return roots.some(r => abs === r || abs.startsWith(r + path.sep) || abs.startsWith(r + '/')); };
  return first.replace(/(^|[\s'"(=])((?:[A-Za-z]:[\\/]|\\\\|\/)[^\s'"(),;]+)/g, (_m, pre: string, raw: string) => {
    const p = raw.replace(/[:.]+$/, ''); // "…\backups: ENOTDIR" ends a path with the sentence's colon
    return `${pre}${allowed(p) ? p : '<path>'}${raw.slice(p.length)}`;
  }) || 'unknown error';
}

function releaseLock(i: PreUpgradeInputs): void {
  try { fs.rmSync(preparationProgressPath(i), { force: true }); } catch { /* best effort */ }
  try { lock?.release(); } catch (err) { log('WARN', `[storage] could not release the preparation lock: ${err instanceof Error ? err.message : String(err)}`); }
  lock = null;
}

function onProgress(i: PreUpgradeInputs, p: PreparationProgress): void {
  progress = { ...p, holder: 'this' };
  const now = Date.now();
  if (now - lastProgressWrite < 250 && p.done !== p.total) return;
  lastProgressWrite = now;
  try {
    const file = preparationProgressPath(i);
    fs.writeFileSync(`${file}.${process.pid}.tmp`, JSON.stringify({ ...p, pid: process.pid, at: new Date().toISOString() }));
    fs.renameSync(`${file}.${process.pid}.tmp`, file);
  } catch { /* progress is informational */ }
}

let WORKER_JS = path.join(__dirname, 'catalogPreparationWorker.js');
/** Test seam: run another worker script (a fixture that hangs); returns the previous one. */
export function _setPreparationWorkerScriptForTests(file: string): string { const prev = WORKER_JS; WORKER_JS = file; return prev; }

/**
 * How long the preparation worker may go without a sign of progress before it
 * is stopped and the preparation fails, retryably (review round 3: a worker
 * that never finishes left the catalog "preparing" until a restart). Every
 * step reports progress (files copied, records upgraded, rows imported), so
 * this only trips on a worker that is stuck.
 */
export const PREPARATION_STALL_MS = 10 * 60_000;
/** How often the main thread checks that the preparation lock file is still the one it locked, while the worker runs (ms). */
export const LOCK_CHECK_MS = 250;
let stallMs = PREPARATION_STALL_MS;
/** Test seam: change the stall limit; returns the previous value. */
export function _setPreparationStallMsForTests(ms: number): number { const prev = stallMs; stallMs = ms; return prev; }

/** Run the steps in a worker thread; inline (blocking) only where the worker cannot start, with a WARN. */
function runSteps(i: PreUpgradeInputs, task: 'prepare' | 'maintain', done: (err?: unknown, result?: { readOnlyFallback?: string }) => void): void {
  let worker: Worker | null = null;
  if (fs.existsSync(WORKER_JS)) {
    try {
      const env: NodeJS.ProcessEnv = { ...process.env, INDEX_SERVER_STORAGE_BACKEND: i.backend, INDEX_SERVER_DIR: i.instructionsDir, INDEX_SERVER_BACKUPS_DIR: i.backupsDir };
      if (i.backend === 'sqlite') env.INDEX_SERVER_SQLITE_PATH = i.sqlitePath;
      worker = new Worker(WORKER_JS, { workerData: { inputs: i, task }, env });
    } catch (err) {
      log('WARN', `[storage] the catalog preparation worker could not start (${err instanceof Error ? err.message : String(err)}); preparing on the main thread`);
    }
  }
  if (!worker) {
    try {
      const result = task === 'prepare' ? runPreparationSteps(i, seedFn, p => onProgress(i, p)) : undefined;
      done(undefined, result);
    } catch (err) { done(err); }
    return;
  }
  let finished = false;
  let lastSign = Date.now();
  const w = worker;
  const watchdog = task === 'prepare' ? setInterval(() => {
    if (Date.now() - lastSign < stallMs) return;
    finish(Object.assign(new Error(`the preparation made no progress for ${Math.round(stallMs / 1000)} s and was stopped; nothing was marked prepared, and it is retried`), { code: 'worker_timeout' }));
    void w.terminate();
  }, Math.max(50, Math.min(5_000, Math.floor(stallMs / 4)))) : null;
  watchdog?.unref?.();
  // Round 5 (review round 4): the lock is checked on a timer too, not only when the worker reports. Some steps (the record
  // rewrite, the final mark) send nothing for a while, and on Linux a deleted lock file (git clean, a sync tool) lets another
  // process prepare until the holder notices. A stat every LOCK_CHECK_MS keeps that window short.
  const lockWatch = task === 'prepare' ? setInterval(() => {
    if (!lock || lock.stillHeld()) return;
    finish(Object.assign(new Error('the catalog\'s preparation lock file was deleted or replaced while this process held it; the preparation was stopped, and it is retried'), { code: 'lock_lost' }));
    void w.terminate();
  }, LOCK_CHECK_MS) : null;
  lockWatch?.unref?.();
  const finish = (err?: unknown, result?: { readOnlyFallback?: string }): void => { if (finished) return; finished = true; if (watchdog) clearInterval(watchdog); if (lockWatch) clearInterval(lockWatch); done(err, result); };
  worker.on('message', (m: { type: string; progress?: PreparationProgress; error?: string; code?: string; folder?: string; detail?: string; readOnlyFallback?: string }) => {
    lastSign = Date.now();
    if (task === 'prepare' && lock && !lock.stillHeld()) {
      // Linux/macOS: the lock file was deleted or replaced; another process may be preparing too. Stop at once.
      finish(Object.assign(new Error('the catalog\'s preparation lock file was deleted or replaced while this process held it; the preparation was stopped, and it is retried'), { code: 'lock_lost' }));
      void w.terminate();
      return;
    }
    if (m.type === 'progress' && m.progress && task === 'prepare') onProgress(i, m.progress);
    else if (m.type === 'done') finish(undefined, { ...(m.readOnlyFallback ? { readOnlyFallback: m.readOnlyFallback } : {}) });
    else if (m.type === 'failed') finish(Object.assign(new Error(m.error ?? 'the preparation worker failed'), { code: m.code, folder: m.folder, detail: m.detail }));
  });
  worker.on('error', err => finish(err));
  worker.on('exit', code => finish(code === 0 ? new Error('the preparation worker exited without a result') : new Error(`the preparation worker exited with code ${code}`)));
  if (task === 'maintain') worker.unref();
}

/**
 * Unarmed processes (unit specs, scripts, the CLI): before the first read or
 * write of a SQLite catalog, run the one-time import inline, under the same
 * lock, once per catalog. A failure is not remembered as done and is thrown,
 * so the caller refuses instead of writing into a half-filled DB (review N3).
 * In the server the worker did it; there this is a no-op.
 * @returns True when rows were imported (the caller's next load sees them).
 */
export function prepareSqliteStore(dir: string, dbPath: string, store: SqliteStore): boolean {
  if (armed || insideWorker) return false;
  const cfg = getRuntimeConfig();
  if (cfg.mutation?.enabled === false || !cfg.storage?.sqliteMigrateOnStart) return false;
  const key = `${dir}|${dbPath}`;
  if (imported.has(key)) return false;
  const failed = failedAt.get(key);
  if (failed && Date.now() - failed.at < RETRY_AFTER_MS) throw failed.err;
  const lockFile = preparationLockPath({ ...preUpgradeInputs(), instructionsDir: dir, sqlitePath: dbPath, backend: 'sqlite' });
  const deadline = Date.now() + inlineLockWaitMs;
  let l: PreparationLock | null;
  while (!(l = PreparationLock.tryAcquire(lockFile))) {
    if (Date.now() >= deadline) throw new CatalogPreparingError({ state: 'waiting', progress: { step: 'importing', holder: 'other' }, since: new Date().toISOString(), attempts: 1 });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  try {
    let out: ReturnType<typeof importJsonOnce>;
    try { out = importJsonOnce(store, dir, dbPath); } catch (err) { failedAt.set(key, { at: Date.now(), err }); throw err; }
    failedAt.delete(key);
    imported.add(key);
    if (out.imported) { store.resetCache(); touchVersionSignal(dir); }
    return out.imported;
  } finally { l.release(); }
}

/** What a route answers when another process holds this catalog's preparation lock. */
export const CATALOG_LOCK_BUSY_MESSAGE = 'Another index-server process is preparing or importing this catalog now. Nothing was changed. Retry in a few seconds.';

/**
 * Run a whole-catalog replacement (a restore or a reset) under this catalog's
 * preparation lock, without waiting for it (#867 round 4, review R3-1): no
 * other process can prepare or import the catalog while it is replaced.
 * @returns `{ busy: true }` when another process holds the lock; nothing ran.
 */
export async function withCatalogPreparationLock<T>(fn: () => Promise<T>): Promise<{ busy: true } | { busy: false; value: T }> {
  const l = PreparationLock.tryAcquire(preparationLockPath(preUpgradeInputs()));
  if (!l) return { busy: true };
  try { return { busy: false, value: await fn() }; } finally { l.release(); }
}

/** Test seam: make the held lock look replaced (a deleted and re-created lock file), as Linux allows. */
export function _loseHeldLockForTests(): void {
  if (lock) (lock as unknown as { identity: { dev: string; ino: string } }).identity = { dev: lock.identity.dev, ino: `${lock.identity.ino}0` };
}

/** Test-only: forget which catalogs this process imported (indexContext's latch reset calls it). */
export function _resetCatalogImportLatch(): void {
  imported.clear();
  failedAt.clear();
}

/** Test-only: disarm, and forget all state. */
export function _resetCatalogPreparationForTests(): void {
  _resetCatalogImportLatch();
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = null;
  try { lock?.release(); } catch { /* test reset */ }
  lock = null;
  armed = false; insideWorker = false; inputs = null; progress = undefined; lastError = undefined; attempts = 0; lastAttemptAt = 0;
  failure = undefined; retryAfterMs = RETRY_AFTER_MS; snapshotWarning = undefined; readOnlyFallback = undefined;
  state = 'idle'; waiters = [];
}
