/**
 * #723: the messaging directory lock (withMessagesLock, #708) under a crashed
 * holder. Three advisories from the #719 review, each pinned here:
 *
 *  1. Stale-lock takeover race. The stale check was `stat` then `unlink`, so
 *     two waiters could both judge the same lock stale and the second deleted
 *     the first one's fresh lock: two holders at once (3P measured 6 of 50
 *     trials with 8 processes against a pre-aged lock).
 *  2. A crashed holder froze the server. Stale meant older than 10 s but a
 *     waiter gave up after 5 s, so a write that arrived within 10 s of a crash
 *     blocked the event loop for 5 s and then failed.
 *  3. The timeout error carried the lock's absolute path, which the dashboard
 *     `POST /api/tools/:name` bridge returns verbatim.
 *
 * Rows run against the BUILT module (`dist/`), in real processes where the
 * claim is about processes: a lock left by a killed process, and eight
 * processes racing for one stale lock.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import { withMessagesLock, _lockSeamForTests as seam } from '../../../services/messaging/messagingPersistence';
import type { AddressInfo } from 'net';

// The tool-bridge row runs the real messaging tools; point their store at a
// temp dir before any module reads the runtime config.
const ENV = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const p = require('path') as typeof import('path');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const f = require('fs') as typeof import('fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const o = require('os') as typeof import('os');
  const messagingDir = f.mkdtempSync(p.join(o.tmpdir(), 'mlock-route-'));
  const previous = { dir: process.env.INDEX_SERVER_MESSAGING_DIR, mutation: process.env.INDEX_SERVER_MUTATION };
  process.env.INDEX_SERVER_MESSAGING_DIR = messagingDir;
  process.env.INDEX_SERVER_MUTATION = '1';
  return { messagingDir, previous };
});

const DIST = path.join(__dirname, '../../../../dist/services/messaging/messagingPersistence.js');
const LOCK = '.messages.lock';
const WORKERS = 8;
const TRIALS = Number(process.env.ISSUE723_TRIALS ?? 50);

const tmpDirs: string[] = [];
function tmpDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}
afterAll(() => {
  for (const d of [...tmpDirs, ENV.messagingDir]) fs.rmSync(d, { recursive: true, force: true });
  for (const [k, v] of [['INDEX_SERVER_MESSAGING_DIR', ENV.previous.dir], ['INDEX_SERVER_MUTATION', ENV.previous.mutation]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

/** A pid that no longer exists: spawn a process and let it exit. */
function deadPid(): number {
  const r = spawnSync(process.execPath, ['-e', '']);
  return r.pid as number;
}

/** Plant a lock as a crashed holder leaves it: `<pid> <iso>`, optionally back-dated. */
function plantLock(dir: string, content: string, ageMs = 0): void {
  const p = path.join(dir, LOCK);
  fs.writeFileSync(p, content);
  if (ageMs > 0) {
    const t = (Date.now() - ageMs) / 1000;
    fs.utimesSync(p, t, t);
  }
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// ── 1. takeover race: eight processes, one stale lock ──────────────────────
describe('#723: exactly one waiter takes over a stale lock (8 processes)', { timeout: 180_000 }, () => {
  /**
   * Long-lived worker: for each trial it waits for `go-<t>`, then takes the
   * lock once. Two detectors run inside the critical section:
   *  - it creates `inside` exclusively; EEXIST means another process is
   *    inside at the same time (two holders, overlapping);
   *  - it checks that the lock file is still the one it created (same inode)
   *    from entry to exit; if another waiter deleted it, a second holder can
   *    get in at any moment, overlapping or not.
   */
  const WORKER = `
    const fs = require('fs'), path = require('path');
    const [dir, ctl, id, trials, preempt, impl] = process.argv.slice(2);
    const nap = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    if (preempt === '1') {
      // Fault injection: a stat of the lock returns after 0-10 ms, as if the
      // process were descheduled between its stale check and what follows.
      const realStat = fs.statSync;
      fs.statSync = function (p, ...rest) {
        const r = realStat.call(fs, p, ...rest);
        if (String(p).endsWith('.messages.lock')) nap(Math.floor(Math.random() * 11));
        return r;
      };
    }
    // 'pre723' = an inline copy of the lock as it was before #723 (stat then
    // unlink, 10 s stale, 5 s budget), used only by the positive control.
    const withMessagesLock = impl === 'pre723' ? (d, fn) => {
      const lp = path.join(d, '.messages.lock');
      const deadline = Date.now() + 5000;
      let fd;
      for (;;) {
        try { fd = fs.openSync(lp, 'wx'); break; } catch (err) {
          if (!['EEXIST', 'EPERM', 'EACCES', 'EBUSY'].includes(err.code)) throw err;
          if (err.code === 'EEXIST') { try { if (Date.now() - fs.statSync(lp).mtimeMs > 10000) fs.unlinkSync(lp); } catch {} }
          if (Date.now() > deadline) throw new Error('timeout');
          nap(1 + Math.floor(Math.random() * 6));
        }
      }
      try { return fn(); } finally { try { fs.closeSync(fd); } catch {} try { fs.unlinkSync(lp); } catch {} }
    } : require(process.argv[1]).withMessagesLock;
    fs.writeFileSync(path.join(ctl, 'ready-' + id), '');
    for (let t = 0; t < Number(trials); t++) {
      while (!fs.existsSync(path.join(ctl, 'go-' + t))) nap(1);
      let double = false, err = null;
      const hold = preempt === '1' ? 20 : 5;
      try {
        withMessagesLock(dir, () => {
          const lp = path.join(dir, '.messages.lock');
          let mine = -1;
          try { mine = fs.lstatSync(lp).ino; } catch { double = true; }
          let fd = null;
          try { fd = fs.openSync(path.join(dir, 'inside'), 'wx'); } catch { double = true; }
          const end = Date.now() + hold; while (Date.now() < end) { /* hold the lock */ }
          let now = -2;
          try { now = fs.lstatSync(lp).ino; } catch { /* deleted under us */ }
          if (now !== mine) double = true;
          if (fd !== null) { fs.closeSync(fd); fs.unlinkSync(path.join(dir, 'inside')); }
        });
      } catch (e) { err = String(e && e.message); }
      // Written under another name, then renamed: the parent lists done-* and
      // parses each, and one listed between create and write reads as ''
      // ("Unexpected end of JSON input" in a loaded full-suite run, #830).
      const tmp = path.join(ctl, 'tmp-done-' + t + '-' + id);
      fs.writeFileSync(tmp, JSON.stringify({ double, err }));
      fs.renameSync(tmp, path.join(ctl, 'done-' + t + '-' + id));
    }
  `;

  async function runTrials(agedLock: boolean, preempt: boolean, impl: 'dist' | 'pre723' = 'dist', trials = TRIALS): Promise<{ doubles: number; errors: string[]; trials: number }> {
    const dir = tmpDir('mlock-race-');
    const ctl = tmpDir('mlock-ctl-');
    const procs: ChildProcess[] = [];
    for (let i = 0; i < WORKERS; i++) {
      procs.push(spawn(process.execPath, ['-e', WORKER, DIST, dir, ctl, String(i), String(trials), preempt ? '1' : '0', impl], { stdio: ['ignore', 'ignore', 'pipe'] }));
    }
    let doubles = 0;
    const errors: string[] = [];
    try {
      const readyDeadline = Date.now() + 20_000;
      while (fs.readdirSync(ctl).filter(file => file.startsWith('ready-')).length < WORKERS) {
        if (Date.now() > readyDeadline) throw new Error('workers did not all reach the trial barrier');
        await sleep(5);
      }
      for (let t = 0; t < trials; t++) {
        if (agedLock) plantLock(dir, `${deadPid()} ${new Date(Date.now() - 60_000).toISOString()}`, 60_000);
        fs.writeFileSync(path.join(ctl, `go-${t}`), '');
        const deadline = Date.now() + 20_000;
        let done: string[] = [];
        while (done.length < WORKERS) {
          if (Date.now() > deadline) throw new Error(`trial ${t}: only ${done.length}/${WORKERS} workers finished`);
          await sleep(5);
          done = fs.readdirSync(ctl).filter(f => f.startsWith(`done-${t}-`));
        }
        const results = done.map(f => JSON.parse(fs.readFileSync(path.join(ctl, f), 'utf8')) as { double: boolean; err: string | null });
        if (results.some(r => r.double)) doubles++;
        for (const r of results) if (r.err) errors.push(`trial ${t}: ${r.err}`);
        if (impl === 'dist') expect(fs.existsSync(path.join(dir, LOCK)), `trial ${t}: a lock was left behind`).toBe(false);
      }
    } finally {
      for (const p of procs) p.kill();
    }
    return { doubles, errors, trials };
  }

  beforeAll(() => {
    expect(fs.existsSync(DIST), 'build first: dist messagingPersistence missing').toBe(true);
  });

  // Positive control (Trinity's #728 review): the 0-of-N rows above prove
  // nothing unless this harness can see a double holder at all. The same
  // harness, pauses injected, run against the lock as it was before #723 must
  // catch at least one. Measured: 38/50 trials with two holders.
  it('positive control: the same harness catches two holders with the pre-#723 stat+unlink lock (20 trials, pauses injected)', async () => {
    const r = await runTrials(true, true, 'pre723', 20);
    expect(r.doubles, 'the harness saw no double holder even with the old racy lock, so its 0/50 rows are vacuous').toBeGreaterThan(0);
  });

  for (const preempt of [true, false]) {
    const how = preempt ? 'with a 0-10 ms pause injected after each stat of the lock, 20 ms hold' : 'unperturbed, 5 ms hold';
    it(`pre-aged lock from a dead holder, ${how}: 0 trials with two holders at once, in ${TRIALS}`, async () => {
      const r = await runTrials(true, preempt);
      expect(r.errors, 'a worker failed to take the lock').toEqual([]);
      expect(r.doubles, `trials with two holders at once, out of ${r.trials}`).toBe(0);
    });

    it(`control, ${how}: no aged lock: 0 trials with two holders, in ${TRIALS}`, async () => {
      const r = await runTrials(false, preempt);
      expect(r.errors).toEqual([]);
      expect(r.doubles).toBe(0);
    });
  }
});

// ── 1b. the race, replayed deterministically (#728 review) ─────────────────
describe('#723: a waiter whose stale read is out of date cannot break the new lock (deterministic)', () => {
  /**
   * The exact interleaving behind the old double holder, replayed in one
   * process through the test seam, so the claim's re-read is proven on every
   * run, not with a probability:
   *  1. waiter B reads the stale lock X;
   *  2. waiter A takes the lock: it reads X, breaks it and creates Y;
   *  3. inside A's critical section, B tries its break of X.
   * B must get false and Y must still be there (same inode).
   */
  it('B\'s break of the stale lock X returns false and leaves A\'s fresh lock Y in place', async () => {
    const dir = tmpDir('mlock-interleave-');
    const lockPath = path.join(dir, LOCK);
    plantLock(dir, `${deadPid()} ${new Date(Date.now() - 60_000).toISOString()}`, 60_000);

    const staleSeenByB = seam.readLockInstance(lockPath);
    expect(staleSeenByB, 'precondition: B read the stale lock').toBeDefined();

    let bBroke: boolean | undefined;
    let yBefore = -1;
    let yAfter = -2;
    withMessagesLock(dir, () => {
      yBefore = fs.statSync(lockPath).ino; // A holds Y now
      bBroke = seam.breakStaleLock(lockPath, staleSeenByB!);
      try { yAfter = fs.statSync(lockPath).ino; } catch { /* deleted under A */ }
    });

    expect(bBroke, 'B broke a lock after A had already replaced the stale one').toBe(false);
    expect(yAfter, 'A\'s fresh lock was deleted or replaced by B\'s out-of-date break').toBe(yBefore);
    expect(fs.readdirSync(dir).filter(f => f.includes('.claim-')), 'a claim file was left behind').toEqual([]);
  });
});

// ── 2. an abandoned lock does not stall or fail the next write ─────────────
describe('#723: a lock abandoned by a crashed holder', { timeout: 30_000 }, () => {
  /** In a fresh process: take the lock once, report elapsed ms or the error. */
  function writeOnce(dir: string): { ms: number; err: string | null } {
    const script = `
      const { withMessagesLock } = require(${JSON.stringify(DIST)});
      const t0 = Date.now(); let err = null;
      try { withMessagesLock(${JSON.stringify(dir)}, () => {}); } catch (e) { err = e.message; }
      process.stdout.write(JSON.stringify({ ms: Date.now() - t0, err }));`;
    const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
    return JSON.parse(r.stdout);
  }

  it('a holder killed inside the lock: the next write takes over within 1 s, no multi-second stall', () => {
    const dir = tmpDir('mlock-killed-');
    // The holder takes the lock and dies inside it, leaving the lock file behind.
    const holder = spawnSync(process.execPath, ['-e', `
      const { withMessagesLock } = require(${JSON.stringify(DIST)});
      withMessagesLock(${JSON.stringify(dir)}, () => { process.exit(0); });`]);
    expect(holder.status).toBe(0);
    expect(fs.existsSync(path.join(dir, LOCK)), 'precondition: the killed holder left its lock').toBe(true);

    const r = writeOnce(dir);
    expect(r.err, 'the write after a crashed holder failed').toBeNull();
    expect(r.ms, 'the write after a crashed holder blocked for too long').toBeLessThan(1_000);
    expect(fs.existsSync(path.join(dir, LOCK))).toBe(false);
  });

  it('a lock with no readable holder (planted, fresh): taken over within the wait budget, never a timeout', () => {
    const dir = tmpDir('mlock-unknown-');
    plantLock(dir, '');
    const r = writeOnce(dir);
    expect(r.err, 'a waiter could not outlive a lock with no readable holder').toBeNull();
    expect(fs.existsSync(path.join(dir, LOCK))).toBe(false);
  });

  it('a live holder: the waiter times out with an error that names no path', () => {
    const dir = tmpDir('mlock-live-');
    const holder = spawn(process.execPath, ['-e', `
      const { withMessagesLock } = require(${JSON.stringify(DIST)});
      withMessagesLock(${JSON.stringify(dir)}, () => { process.stdout.write('held'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000); });`]);
    try {
      const t0 = Date.now();
      while (!fs.existsSync(path.join(dir, LOCK))) { if (Date.now() - t0 > 5000) throw new Error('holder never took the lock'); spawnSync(process.execPath, ['-e', '']); }
      const r = writeOnce(dir);
      expect(r.err, 'precondition: a live holder blocks the waiter').not.toBeNull();
      expect(r.err, 'the timeout error leaks the lock path').not.toContain(dir);
      expect(r.err).not.toContain(LOCK);
    } finally {
      holder.kill();
    }
  });
});

// ── 2b. worker threads share the pid (#728 review) ─────────────────────────
describe('#723: two worker threads in one process never hold the lock together', { timeout: 30_000 }, () => {
  /**
   * Trinity's probe as a row. Each worker loads its own instance of the built
   * module, so each has its own heldLocks, but both write the same pid into
   * the lock. A lock carrying our pid must never be treated as a dead
   * holder's. The workers count holders inside the critical section in a
   * shared buffer: [inside now, max inside].
   */
  it('2 threads x 2 s of withMessagesLock on one dir: max holders inside at once is 1, and both took the lock', async () => {
    const dir = tmpDir('mlock-threads-');
    const script = path.join(dir, 'worker.cjs');
    fs.writeFileSync(script, `
      const { workerData, parentPort } = require('worker_threads');
      const { withMessagesLock } = require(workerData.mod);
      const s = new Int32Array(workerData.buf);
      let iters = 0, errors = 0;
      const end = Date.now() + 2000;
      while (Date.now() < end) {
        try {
          withMessagesLock(workerData.dir, () => {
            const now = Atomics.add(s, 0, 1) + 1;
            if (now > Atomics.load(s, 1)) Atomics.store(s, 1, now);
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3);
            Atomics.sub(s, 0, 1);
          });
          iters++;
        } catch { errors++; }
      }
      parentPort.postMessage({ iters, errors });`);
    const { Worker } = await import('worker_threads');
    const shared = new Int32Array(new SharedArrayBuffer(8));
    const lockDir = tmpDir('mlock-threads-dir-');
    const results = await Promise.all([0, 1].map(() => new Promise<{ iters: number; errors: number }>((resolve, reject) => {
      const w = new Worker(script, { workerData: { dir: lockDir, mod: DIST, buf: shared.buffer } });
      w.once('message', resolve);
      w.once('error', reject);
    })));
    expect(results.map(r => r.iters > 0), 'precondition: both threads took the lock').toEqual([true, true]);
    expect(results.map(r => r.errors), 'a thread timed out waiting for the other').toEqual([0, 0]);
    expect(Atomics.load(shared, 1), 'two threads of one process held the lock at the same time').toBe(1);
  });
});

// ── 2c. a lock with our own pid: same thread is a leftover, legacy is live ──
describe('#723: a lock carrying the waiter\'s own pid (Morpheus\'s <pid>:<threadId> rule)', { timeout: 30_000 }, () => {
  /** In a fresh process: plant a fresh lock built from its own pid/thread id, then take the lock once. */
  function plantOwnThenWrite(dir: string, holderExpr: string): { ms: number; err: string | null } {
    const script = `
      const fs = require('fs'), path = require('path'), { threadId } = require('worker_threads');
      fs.writeFileSync(path.join(${JSON.stringify(dir)}, '.messages.lock'), ${holderExpr} + ' ' + new Date().toISOString());
      const { withMessagesLock } = require(${JSON.stringify(DIST)});
      const t0 = Date.now(); let err = null;
      try { withMessagesLock(${JSON.stringify(dir)}, () => {}); } catch (e) { err = e.message; }
      process.stdout.write(JSON.stringify({ ms: Date.now() - t0, err }));`;
    const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
    return JSON.parse(r.stdout);
  }

  it('same pid and same thread, not held by this module: a leftover, taken over within 1 s', () => {
    const r = plantOwnThenWrite(tmpDir('mlock-own-thread-'), "process.pid + ':' + threadId + ' ' + require('os').hostname()");
    expect(r.err, 'a leftover lock from this very thread was treated as live').toBeNull();
    expect(r.ms).toBeLessThan(1_000);
  });

  it('same pid, legacy format with no thread id: cannot be told from another live thread, so it is NOT broken', () => {
    const r = plantOwnThenWrite(tmpDir('mlock-own-legacy-'), 'String(process.pid)');
    expect(r.err, 'a legacy lock carrying our own pid was broken as if dead').not.toBeNull();
    expect(r.err).toMatch(/locked by process/);
  });
});

// ── 3. the timeout error, as the dashboard tool bridge returns it ──────────
describe('#723: POST /api/tools/:name returns the lock timeout without a path', { timeout: 30_000 }, () => {
  it('messaging_send while another process holds the lock: 500, and the error text names no path', async () => {
    // @ts-expect-error dynamic side-effect import registers the messaging tool handlers
    await import('../../../services/handlers.messaging');
    const { createToolsRoutes } = await import('../../../dashboard/server/routes/tools.routes.js');
    const { reloadRuntimeConfig, getRuntimeConfig } = await import('../../../config/runtimeConfig.js');
    reloadRuntimeConfig();
    expect(path.resolve(String(getRuntimeConfig().messaging.dir)), 'precondition: tools write to the temp dir').toBe(path.resolve(ENV.messagingDir));

    const app = express();
    app.use(express.json());
    app.use('/api', createToolsRoutes());
    const server = app.listen(0, '127.0.0.1');
    await new Promise(r => server.once('listening', r));
    const holder = spawn(process.execPath, ['-e', `
      const { withMessagesLock } = require(${JSON.stringify(DIST)});
      withMessagesLock(${JSON.stringify(ENV.messagingDir)}, () => { process.stdout.write('held'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000); });`]);
    try {
      await new Promise<void>((resolve, reject) => {
        holder.stdout!.once('data', () => resolve());
        holder.once('exit', code => reject(new Error(`holder exited ${code} before taking the lock`)));
      });
      const port = (server.address() as AddressInfo).port;
      const resp = await fetch(`http://127.0.0.1:${port}/api/tools/messaging_send`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ channel: 'lock723', sender: 's', recipients: ['*'], body: 'x' }),
      });
      const json = await resp.json() as { error?: string };
      expect(resp.status, 'precondition: the held lock made the tool fail').toBe(500);
      expect(json.error, 'precondition: it failed on the lock').toMatch(/locked/i);
      expect(json.error, 'the tool bridge returned the messaging dir path').not.toContain(ENV.messagingDir);
      expect(json.error).not.toContain(LOCK);
      expect([path.posix.sep, path.win32.sep].some(sep => (json.error ?? '').includes(sep)), `the error names a path: ${json.error}`).toBe(false);
    } finally {
      holder.kill();
      await new Promise(r => server.close(r));
    }
  });
});
