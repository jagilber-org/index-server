/**
 * Epic #668 S12: child processes for the adversarial suites. A child runs the
 * REAL stores (TS-10) from one esbuild bundle of src/, as
 * contentRevisionRace.spec.ts and jsonRevisionCrashRecovery.spec.ts do, so a
 * plain `node -e` child can load the TypeScript sources.
 *
 * `crashHook` returns child-side source that terminates the process on the
 * k-th mutating call (a filesystem call on JSON, an `exec`/`run` on SQLite),
 * BEFORE that call runs. It terminates with SIGKILL, not process.exit: exit
 * runs 'exit' handlers and lets node:sqlite finalize, which a real crash
 * does not.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { buildSync } from 'esbuild';

/** Build the bundle the children load; returns its path. */
export function buildS12Bundle(work: string): string {
  const bundle = path.join(work, 'stores.cjs');
  buildSync({
    stdin: {
      contents: [
        "export { JsonFileStore } from './src/services/storage/jsonFileStore';",
        "export { SqliteStore } from './src/services/storage/sqliteStore';",
        "export { recoverRevisionJournal } from './src/services/storage/jsonRevisionJournal';",
        "export { pruneRevisions } from './src/services/storage/revisionRetention';",
        "export { verifyRevisionIntegrity } from './src/services/storage/revisionIntegrity';",
      ].join('\n'),
      resolveDir: process.cwd(), loader: 'ts',
    },
    bundle: true, platform: 'node', format: 'cjs', target: 'node22', outfile: bundle,
    external: ['node:sqlite'], logLevel: 'error',
  });
  return bundle;
}

export const mkWork = (tag: string): string => fs.mkdtempSync(path.join(os.tmpdir(), `rev668-s12-${tag}-`));
export const rmWork = (work: string): void => { try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ } };

/** Env for a child: capture on, mutation on, plus `extra`. */
export const childEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv =>
  ({ ...process.env, INDEX_SERVER_REVISION_HISTORY_ENABLED: '1', INDEX_SERVER_MUTATION: '1', ...extra });

/** Child-side source: open a store of `backend` on `target` (a dir for JSON, a DB path for SQLite). */
export const OPEN_STORE = `
  const openStore = (m, backend, target) => backend === 'sqlite' ? new m.SqliteStore(target) : new m.JsonFileStore(target);`;

/**
 * Child-side source: `armCrash(k)` makes the k-th mutating call (from the moment
 * it is armed) SIGKILL the process before it runs. `crashCalls()` is the count so far.
 */
export const CRASH_HOOK = `
  const __fs = require('fs');
  let __armed = false, __k = 0, __n = 0;
  const __hit = (what) => {
    if (!__armed) return;
    __n++;
    if (__n === __k) { try { __fs.writeSync(1, 'crash ' + __n + ' ' + what + '\\n'); } catch {} process.kill(process.pid, 'SIGKILL'); }
  };
  for (const name of ['writeFileSync', 'appendFileSync', 'renameSync', 'unlinkSync', 'rmSync', 'rmdirSync', 'mkdirSync', 'linkSync', 'copyFileSync', 'writeSync', 'ftruncateSync', 'truncateSync']) {
    const orig = __fs[name];
    if (typeof orig !== 'function') continue;
    __fs[name] = function (...a) { if (!(name === 'writeSync' && a[0] === 1)) __hit('fs.' + name + ' ' + (typeof a[0] === 'string' ? require('path').basename(a[0]) : '')); return orig.apply(this, a); };
  }
  { const orig = __fs.openSync; __fs.openSync = function (p, flags, ...rest) { if (typeof flags === 'string' && /[wax+]/.test(flags)) __hit('fs.openSync ' + require('path').basename(String(p)) + ' ' + flags); return orig.call(this, p, flags, ...rest); }; }
  {
    const sq = require('node:sqlite');
    const ex = sq.DatabaseSync.prototype.exec;
    sq.DatabaseSync.prototype.exec = function (sql) { __hit('exec ' + String(sql).trim().split(/\\s+/).slice(0, 3).join(' ')); return ex.call(this, sql); };
    const run = sq.StatementSync.prototype.run;
    sq.StatementSync.prototype.run = function (...a) { __hit('run ' + String(this.sourceSQL || '').trim().split(/\\s+/).slice(0, 4).join(' ')); return run.apply(this, a); };
  }
  const armCrash = (k) => { __armed = true; __k = k; __n = 0; };
  const crashCalls = () => __n;`;

/**
 * Run a one-shot child; resolves with stdout, stderr, exit status and signal.
 * Async on purpose: a spawnSync loop blocks the worker's event loop long enough
 * to trip vitest's RPC heartbeat ("Timeout calling onTaskUpdate").
 */
export function runChild(source: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ stdout: string; stderr: string; status: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', source, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`child timed out: ${stderr.slice(-1000)}`)); }, 60_000);
    child.stdout.on('data', d => { stdout += String(d); });
    child.stderr.on('data', d => { stderr += String(d); });
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.on('close', (status, signal) => { clearTimeout(timer); resolve({ stdout, stderr, status, signal }); });
  });
}

/** A long-lived child speaking a line protocol on stdin/stdout. */
export class LineChild {
  readonly proc: ChildProcessWithoutNullStreams;
  private buf = '';
  private waiters: Array<(line: string) => void> = [];
  private lines: string[] = [];
  private err = '';
  private exited: number | null | undefined = undefined;

  constructor(source: string, args: string[], env: NodeJS.ProcessEnv, readonly tag: string) {
    this.proc = spawn(process.execPath, ['-e', source, ...args], { stdio: ['pipe', 'pipe', 'pipe'], env });
    this.proc.stderr.on('data', d => { this.err += String(d); });
    this.proc.stdout.on('data', d => {
      this.buf += String(d);
      let i: number;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1);
        const w = this.waiters.shift();
        if (w) w(line); else this.lines.push(line);
      }
    });
    this.proc.on('exit', c => { this.exited = c; for (const w of this.waiters.splice(0)) w(`exit ${c}`); });
  }

  /** The next stdout line; rejects with stderr when the child has exited. */
  next(): Promise<string> {
    const l = this.lines.shift();
    if (l !== undefined) return Promise.resolve(l);
    if (this.exited !== undefined) return Promise.reject(new Error(`${this.tag} exited ${this.exited}: ${this.err.slice(-2000)}`));
    return new Promise((resolve, reject) => this.waiters.push(line => (line.startsWith('exit ') && this.exited !== undefined ? reject(new Error(`${this.tag} exited ${this.exited}: ${this.err.slice(-2000)}`)) : resolve(line))));
  }

  send(line: string): void { this.proc.stdin.write(line + '\n'); }

  async request(line: string): Promise<string> { this.send(line); return this.next(); }

  stderr(): string { return this.err; }

  async close(): Promise<void> {
    if (this.exited !== undefined) return;
    await new Promise<void>(resolve => { this.proc.once('exit', () => resolve()); this.proc.stdin.end(); });
  }
}
