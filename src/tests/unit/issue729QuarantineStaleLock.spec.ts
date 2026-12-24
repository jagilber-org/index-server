/**
 * #729: a crash during quarantineCorruptDatabase() left `<db>.quarantine-lock`
 * behind for good. Every SqliteEmbeddingStore constructor then threw, so the
 * factory fell back to the JSON embedding store, and every later quarantine
 * refused, until an operator deleted the file. The lock is now fileLock's
 * (#723): it names its holder, a dead holder's lock is reclaimed at once, an
 * unidentifiable one (a pre-#729 empty lock) once it is old, and a live
 * holder's is honoured.
 *
 *  - R1 a quarantine SIGKILLed while it holds the lock: the next store opens
 *    as the sqlite store, and the dead owner's lock is gone.
 *  - R2 an empty lock (a pre-#729 server's crash) aged past the threshold is
 *    taken over: quarantine of a corrupt DB proceeds, and the store opens.
 *  - R3 a LIVE quarantine's lock, aged past every unidentified-holder
 *    threshold, is never stolen: the store falls back, a second quarantine
 *    refuses, the lock bytes are unchanged, and the owner still finishes and
 *    releases its own lock.
 *  - R4 six processes racing for one dead owner's lock: exactly one gets in,
 *    the other five see its live lock and refuse.
 *  - R5 (in process, fileLock's test hooks) the store's probe finds a stale
 *    lock, and another process breaks it and takes the lock first: the probe
 *    reports a quarantine in progress and leaves the new lock alone.
 *
 * R1-R4 run the built modules (dist) in other processes, as #702 L3 does:
 * in-process under vitest the factory's require() of the sqlite store cannot
 * resolve from src, so it always falls back to JSON and a store row there
 * could never fail. Run `npm run build` first.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { threadId } from 'worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { SqliteEmbeddingStore } from '../../services/storage/sqliteEmbeddingStore';
import { quarantineInProgress } from '../../services/storage/sqliteQuarantine';
import { _setLockTestHooks } from '../../services/fileLock';
import { hasSqliteVec } from './storage/sqliteVecAvailable';

const DIST = path.join(__dirname, '../../../dist/services/storage');
const DIST_QUARANTINE = path.join(DIST, 'sqliteQuarantine.js');
const DIST_FACTORY = path.join(DIST, 'factory.js');
const SIDE = ['', '-wal', '-shm'] as const;

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'issue729-'));
afterAll(() => { fs.rmSync(ROOT, { recursive: true, force: true }); });
let n = 0;
const freshDir = () => { const d = path.join(ROOT, String(++n)); fs.mkdirSync(d, { recursive: true }); return d; };
const lockOf = (p: string) => `${p}.quarantine-lock`;
const quarantineFiles = (dir: string) => fs.readdirSync(dir).filter(f => f.includes('.corrupt-')).sort();
const sha = (p: string) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const waitFor = async (cond: () => boolean, ms: number, what: string) => {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await new Promise(r => setTimeout(r, 10));
  }
};

/** A pid that existed and has exited (spawnSync reaps it). */
const deadPid = (): number => {
  const r = spawnSync(process.execPath, ['-e', '']);
  expect(r.status, 'precondition: the throwaway process ran').toBe(0);
  return r.pid as number;
};

/** A valid embeddings.db with one vector. */
function populated(dir: string): string {
  const p = path.join(dir, 'embeddings.db');
  const s = new SqliteEmbeddingStore(p, 384);
  s.save({ indexHash: 'h', modelName: 'm', entryHashes: { a: 'k' }, embeddings: { a: new Array(384).fill(0.1) } });
  s.close();
  return p;
}

/** The class the real factory (dist) returns for `p`, built in its own process. */
function factoryStore(p: string): string {
  const r = spawnSync(process.execPath, ['-e', `
    const s = require(${JSON.stringify(DIST_FACTORY)}).createEmbeddingStore('sqlite', ${JSON.stringify(p)});
    process.stdout.write(s.constructor.name);
    if (typeof s.close === 'function') s.close();`], {
    encoding: 'utf8',
    env: { ...process.env, INDEX_SERVER_STORAGE_BACKEND: 'sqlite', INDEX_SERVER_SQLITE_VEC_ENABLED: '1', INDEX_SERVER_MUTATION: '1',
      INDEX_SERVER_EMBEDDING_PATH: path.join(path.dirname(p), 'fallback.json') },
  });
  expect(r.status, `factory process failed: ${r.stderr}`).toBe(0);
  return r.stdout.trim();
}

/**
 * A connection holding the write lock: a quarantine's BEGIN EXCLUSIVE waits on
 * it. (A read transaction is not enough: in WAL mode BEGIN EXCLUSIVE is BEGIN
 * IMMEDIATE, which a reader does not block; measured, the quarantine ran.)
 */
function writeHolder(p: string): { release(): void } {
  const db = new DatabaseSync(p);
  db.exec('BEGIN IMMEDIATE');
  return { release: () => { try { db.exec('ROLLBACK'); } catch { /* none */ } db.close(); } };
}

type Outcome = { ok: boolean; message: string };

/**
 * quarantineCorruptDatabase(p) from the built module in another process. It
 * prints `ready`, waits for `goFile` to exist (if given), then runs.
 */
function quarantineProcess(p: string, busyTimeoutMs: number, goFile?: string): { child: ChildProcess; ready: Promise<void>; result: Promise<Outcome> } {
  const child = spawn(process.execPath, ['-e', `
    const fs = require('fs');
    const { quarantineCorruptDatabase } = require(${JSON.stringify(DIST_QUARANTINE)});
    process.stdout.write('ready\\n');
    const go = ${JSON.stringify(goFile ?? null)};
    while (go && !fs.existsSync(go)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
    let out;
    try { out = { ok: true, message: quarantineCorruptDatabase(${JSON.stringify(p)}, { busyTimeoutMs: ${busyTimeoutMs} }) }; }
    catch (e) { out = { ok: false, message: e.message }; }
    process.stdout.write(JSON.stringify(out) + '\\n');`], { stdio: ['ignore', 'pipe', 'pipe'] });
  let buf = '';
  let err = '';
  let onReady: () => void = () => {};
  const ready = new Promise<void>(r => { onReady = r; });
  const result = new Promise<Outcome>((resolve, reject) => {
    child.stdout!.on('data', d => {
      buf += String(d);
      if (buf.includes('ready\n')) onReady();
      const line = buf.split('\n').find(l => l.startsWith('{'));
      if (line) resolve(JSON.parse(line));
    });
    child.stderr!.on('data', d => { err += String(d); });
    child.once('exit', (code, signal) => reject(new Error(`quarantine process exited ${code ?? signal} without a result: ${err.slice(-400)}`)));
  });
  result.catch(() => { /* awaited where it matters */ });
  return { child, ready, result };
}

const age = (file: string, ms: number) => { const t = new Date(Date.now() - ms); fs.utimesSync(file, t, t); };
const dbShas = (p: string) => Object.fromEntries(SIDE.filter(s => fs.existsSync(p + s)).map(s => [s, sha(p + s)]));

describe.skipIf(!hasSqliteVec)('#729: a stale .quarantine-lock no longer disables the sqlite embedding store', { timeout: 90_000 }, () => { // SKIP_OK: environment-gated: sqlite-vec native module required
  beforeAll(() => {
    expect(fs.existsSync(DIST_QUARANTINE) && fs.existsSync(DIST_FACTORY), 'build first: dist storage modules missing').toBe(true);
  });

  it('R1: a quarantine SIGKILLed while holding the lock: the next store opens as sqlite and the dead owner\'s lock is gone', async () => {
    const dir = freshDir();
    const p = populated(dir);
    const holder = writeHolder(p);
    const q = quarantineProcess(p, 60_000);
    try {
      await waitFor(() => fs.existsSync(lockOf(p)), 20_000, 'the quarantine to take its lock');
      await new Promise(r => setTimeout(r, 300)); // inside BEGIN EXCLUSIVE's busy wait
      const exited = new Promise(r => q.child.once('exit', r));
      q.child.kill('SIGKILL');
      await exited;
    } finally {
      holder.release();
    }
    expect(fs.existsSync(lockOf(p)), 'precondition: the crash left the quarantine lock behind').toBe(true);

    expect(factoryStore(p), 'a dead quarantine\'s lock still made the factory fall back to JSON').toBe('SqliteEmbeddingStore');
    expect(fs.existsSync(lockOf(p)), 'the dead owner\'s lock is still there').toBe(false);
    expect(quarantineFiles(dir), 'the valid DB was quarantined').toEqual([]);
  });

  it('R2a: an empty pre-#729 lock aged past the threshold is taken over and quarantine of a corrupt DB proceeds', async () => {
    const dir = freshDir();
    const p = path.join(dir, 'embeddings.db');
    fs.writeFileSync(p, 'this is not a database, it is damage');
    const damage = sha(p);
    fs.writeFileSync(lockOf(p), '');
    age(lockOf(p), 120_000);

    const outcome = await quarantineProcess(p, 2_000).result;

    expect(outcome.ok, `quarantine refused a stale lock: ${outcome.message}`).toBe(true);
    expect(fs.existsSync(p), 'the corrupt DB is still in the way').toBe(false);
    expect(fs.existsSync(lockOf(p)), 'the quarantine left a lock behind').toBe(false);
    expect(sha(outcome.message), 'the copy taken under the lock is not the corrupt DB').toBe(damage);
  });

  it('R2b: the store opens as sqlite past an empty lock aged past the threshold', () => {
    const p = populated(freshDir());
    fs.writeFileSync(lockOf(p), '');
    age(lockOf(p), 120_000);

    expect(factoryStore(p), 'an old lock nobody can be identified from still disables the sqlite store').toBe('SqliteEmbeddingStore');
    expect(fs.existsSync(lockOf(p)), 'the stale lock is still there').toBe(false);
  });

  it('R3: a LIVE quarantine\'s lock, aged two minutes, is never stolen; its owner finishes and releases it', async () => {
    const dir = freshDir();
    const p = populated(dir);
    const before = dbShas(p);
    const holder = writeHolder(p); // held until the owner gives up, so it is live for the whole row
    const owner = quarantineProcess(p, 6_000);
    try {
      await waitFor(() => fs.existsSync(lockOf(p)), 20_000, 'the quarantine to take its lock');
      const lockBytes = fs.readFileSync(lockOf(p), 'utf8');
      age(lockOf(p), 120_000); // past 30 s: an age-only or live-after-30 s rule would break it

      expect(factoryStore(p), 'the store opened a DB a live process is quarantining').toBe('JsonEmbeddingStore');
      const second = await quarantineProcess(p, 1_000).result;
      expect(second.ok, 'a second quarantine ran beside a live one').toBe(false);
      expect(second.message).toMatch(/quarantine-lock is held/);
      expect(fs.readFileSync(lockOf(p), 'utf8'), 'the live owner\'s lock was replaced or removed').toBe(lockBytes);

      const own = await owner.result;
      expect(own.ok, `precondition: the owner was still waiting on the DB: ${own.message}`).toBe(false);
      expect(own.message).toMatch(/another connection has it open/);
    } finally {
      holder.release();
    }
    expect(fs.existsSync(lockOf(p)), 'the owner did not release its own lock').toBe(false);
    expect(quarantineFiles(dir), 'a quarantine moved the DB').toEqual([]);
    expect(dbShas(p), 'the DB changed').toEqual(before);
  });

  it('R4: six processes racing for one dead owner\'s lock: exactly one gets in, five refuse', async () => {
    const dir = freshDir();
    const p = populated(dir);
    fs.writeFileSync(lockOf(p), `${deadPid()}:0 ${os.hostname()} ${new Date().toISOString()} 0123456789abcdef`);
    const go = path.join(dir, 'go');
    const holder = writeHolder(p); // whoever gets in waits on the DB, holding the lock, while the others try
    let outcomes: Outcome[];
    try {
      const racers = Array.from({ length: 6 }, () => quarantineProcess(p, 4_000, go));
      await Promise.all(racers.map(r => r.ready));
      fs.writeFileSync(go, '');
      outcomes = await Promise.all(racers.map(r => r.result));
    } finally {
      holder.release();
    }
    const inside = outcomes.filter(o => /another connection has it open/.test(o.message));
    const refused = outcomes.filter(o => /quarantine-lock is held/.test(o.message));
    expect(inside.length, `racers that got in: ${JSON.stringify(outcomes)}`).toBe(1);
    expect(refused.length, `racers that refused: ${JSON.stringify(outcomes)}`).toBe(5);
    expect(fs.existsSync(lockOf(p)), 'the winner did not release its lock').toBe(false);
    expect(quarantineFiles(dir), 'a racer quarantined the DB').toEqual([]);
  });
});

describe('#729 R5: the store\'s probe, when another process breaks the stale lock and takes it first', () => {
  afterEach(() => { _setLockTestHooks(); });

  it('reports the quarantine in progress (the new holder\'s lock is live), and leaves that lock alone', () => {
    const p = path.join(freshDir(), 'embeddings.db');
    fs.writeFileSync(lockOf(p), `${deadPid()}:0 ${os.hostname()} ${new Date().toISOString()} 0123456789abcdef`);
    // A live holder line from another thread of this process: same pid, other thread id.
    const fresh = `${process.pid}:${threadId + 1000} ${os.hostname()} ${new Date().toISOString()} fedcba9876543210`;
    let replaced = false;
    // Between this probe's read of the stale lock and its claim's re-read, another process
    // breaks the stale lock and takes the quarantine lock itself.
    _setLockTestHooks({ afterClaim: lockPath => { fs.unlinkSync(lockPath); fs.writeFileSync(lockPath, fresh); replaced = true; } });

    const inProgress = quarantineInProgress(p);

    expect(replaced, 'precondition: the probe tried to break the stale lock').toBe(true);
    expect(inProgress, 'the probe reported no quarantine while another process had just taken the lock').toBe(true);
    expect(fs.readFileSync(lockOf(p), 'utf8'), 'the probe removed or replaced the new holder\'s lock').toBe(fresh);
  });
});
