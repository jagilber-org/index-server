/**
 * #702, end to end and on POSIX (Tank's rows; the store-level contract is in
 * issue702EmbeddingLockedNotCorrupt.spec.ts).
 *
 * (a) The incident shape: several server processes share one
 *     INDEX_SERVER_SQLITE_VEC_PATH and start together while another process
 *     holds embeddings.db. Each goes through the real factory
 *     (createEmbeddingStore, built dist). The losers must fall back to the
 *     JSON store and leave every file of the shared DB byte-identical, with
 *     no quarantine. On Windows an open DB cannot be renamed or deleted, which
 *     is why the incident's data survived, so the children also record every
 *     unlink/rename/rm ATTEMPT on the DB's files: an attempt is the bug even
 *     where the OS refuses it.
 * The POSIX quarantine-refusal row that used to be here (b) only checked the
 * files after quarantine had put them back, so it passed on code that moved a
 * live DB's -wal/-shm during the wait. It is superseded by L1b in
 * issue702QuarantineSafety.spec.ts, which checks inside the window.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { SqliteEmbeddingStore } from '../../services/storage/sqliteEmbeddingStore';
import { hasSqliteVec } from './storage/sqliteVecAvailable';

const DIST_FACTORY = path.join(__dirname, '../../../dist/services/storage/factory.js');
const STARTERS = 4;
const HOLD_MS = 9_000; // longer than BUSY_TIMEOUT_MS (5 s), so every starter loses

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'issue702-shared-'));
afterAll(() => { fs.rmSync(ROOT, { recursive: true, force: true }); });
let n = 0;
const freshDir = () => { const d = path.join(ROOT, String(++n)); fs.mkdirSync(d, { recursive: true }); return d; };

const sha = (p: string) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
/** Every file next to the DB, with its sha256: the whole footprint of the shared store. */
function footprint(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of fs.readdirSync(dir).sort()) if (f.startsWith('embeddings.db')) out[f] = sha(path.join(dir, f));
  return out;
}

/** Another process holding `p` so that nobody else can open it: EXCLUSIVE locking mode plus a write lock. */
async function holdExclusive(p: string, ms: number): Promise<{ child: ChildProcess; done: Promise<void> }> {
  const child = spawn(process.execPath, ['-e', `
    const { DatabaseSync } = require('node:sqlite');
    const [p, ms] = process.argv.slice(1);
    const d = new DatabaseSync(p);
    d.exec('PRAGMA locking_mode = EXCLUSIVE');
    d.exec('BEGIN EXCLUSIVE');
    d.prepare('SELECT count(*) FROM sqlite_master').get();
    process.stdout.write('locked\\n');
    setTimeout(() => { d.exec('ROLLBACK'); d.close(); process.exit(0); }, Number(ms));`, p, String(ms)], { stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  child.stderr!.on('data', d => { err += String(d); });
  const done = new Promise<void>(resolve => child.once('exit', () => resolve()));
  await new Promise<void>((resolve, reject) => {
    child.stdout!.once('data', () => resolve());
    child.once('exit', code => reject(new Error(`lock holder exited ${code}: ${err}`)));
  });
  return { child, done };
}

interface StarterResult { store: string; attempts: string[]; loaded: string[] | null; err: string | null }

/** Start `count` processes together; each builds the embedding store through the real factory. */
async function startTogether(dbPath: string, count: number): Promise<StarterResult[]> {
  const dir = path.dirname(dbPath);
  const gate = path.join(dir, 'go');
  const script = `
    const fs = require('fs');
    const [factory, dbPath, gate] = process.argv.slice(1);
    const attempts = [];
    const watch = name => { const real = fs[name]; fs[name] = function (p, ...rest) {
      if (String(p).startsWith(dbPath)) attempts.push(name + ' ' + require('path').basename(String(p)));
      return real.call(fs, p, ...rest); }; };
    ['unlinkSync', 'renameSync', 'rmSync'].forEach(watch);
    const nap = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    while (!fs.existsSync(gate)) nap(1);
    let store = null, loaded = null, err = null;
    try {
      const s = require(factory).createEmbeddingStore();
      store = s.constructor.name;
      const data = s.load();
      loaded = data ? Object.keys(data.embeddings || {}).sort() : null;
      if (typeof s.close === 'function') s.close();
    } catch (e) { err = String(e && e.message); }
    process.stdout.write(JSON.stringify({ store, attempts, loaded, err }));`;
  const env = {
    ...process.env,
    INDEX_SERVER_STORAGE_BACKEND: 'sqlite',
    INDEX_SERVER_SQLITE_VEC_PATH: dbPath,
    INDEX_SERVER_SQLITE_VEC_ENABLED: '1',
    INDEX_SERVER_EMBEDDING_PATH: path.join(dir, 'fallback-embeddings.json'),
    INDEX_SERVER_MUTATION: '1',
  };
  const runs = Array.from({ length: count }, () => new Promise<StarterResult>((resolve, reject) => {
    const c = spawn(process.execPath, ['-e', script, DIST_FACTORY, dbPath, gate], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    c.stdout!.on('data', d => { out += String(d); });
    c.stderr!.on('data', d => { err += String(d); });
    c.once('exit', code => {
      try { resolve(JSON.parse(out)); } catch { reject(new Error(`starter exited ${code} without a result: ${err.slice(-500)}`)); }
    });
  }));
  await new Promise(r => setTimeout(r, 300)); // let every starter reach the gate
  fs.writeFileSync(gate, '');
  try { return await Promise.all(runs); } finally { fs.rmSync(gate, { force: true }); }
}

/** A populated, cleanly closed embeddings.db as a server leaves it (WAL mode). */
function populatedDb(dir: string): string {
  const p = path.join(dir, 'embeddings.db');
  const s = new SqliteEmbeddingStore(p, 384);
  s.save({ indexHash: 'h', modelName: 'm', entryHashes: { alpha: 'k1', beta: 'k2' }, embeddings: { alpha: new Array(384).fill(0.1), beta: new Array(384).fill(0.2) } });
  s.close();
  return p;
}

describe.skipIf(!hasSqliteVec)('#702 (a): servers sharing one SQLITE_VEC_PATH start together', { timeout: 60_000 }, () => { // SKIP_OK: environment-gated: sqlite-vec native module required
  beforeAll(() => {
    expect(fs.existsSync(DIST_FACTORY), 'build first: dist storage factory missing').toBe(true);
  });

  it(`another process holds embeddings.db past busy_timeout: all ${STARTERS} starters fall back to JSON and touch none of its files`, async () => {
    const dir = freshDir();
    const dbPath = populatedDb(dir);
    const holder = await holdExclusive(dbPath, HOLD_MS);
    try {
      const before = footprint(dir);
      expect(Object.keys(before), 'precondition: the shared DB exists').toContain('embeddings.db');
      const results = await startTogether(dbPath, STARTERS);

      // Measured while the holder still has the DB: nothing a starter did may show.
      expect(footprint(dir), 'a starter changed, moved or removed a file of the shared DB').toEqual(before);
      expect(fs.readdirSync(dir).filter(f => f.includes('.corrupt-') || f.endsWith('.quarantine-lock')), 'a starter quarantined the shared DB').toEqual([]);
      expect(results.flatMap(r => r.attempts), 'a starter tried to delete or rename the shared DB').toEqual([]);
      expect(results.map(r => r.err), 'a starter crashed instead of falling back').toEqual(results.map(() => null));
      expect(results.map(r => r.store), 'precondition: the lock made every starter fall back').toEqual(results.map(() => 'JsonEmbeddingStore'));
    } finally {
      await holder.done;
    }
    // And the shared store is intact once the holder is gone.
    const s = new SqliteEmbeddingStore(dbPath, 384);
    try { expect(Object.keys(s.load()?.embeddings ?? {}).sort()).toEqual(['alpha', 'beta']); } finally { s.close(); }
  });

  it(`control: with no holder, all ${STARTERS} starters open the shared DB together and read every vector`, async () => {
    const dir = freshDir();
    const dbPath = populatedDb(dir);
    const results = await startTogether(dbPath, STARTERS);
    expect(results.map(r => r.err)).toEqual(results.map(() => null));
    expect(results.map(r => r.store), 'control: the starters did not use the sqlite store, so the row above is vacuous').toEqual(results.map(() => 'SqliteEmbeddingStore'));
    expect(results.map(r => r.loaded)).toEqual(results.map(() => ['alpha', 'beta']));
    expect(results.flatMap(r => r.attempts)).toEqual([]);
    expect(fs.readdirSync(dir).filter(f => f.includes('.corrupt-'))).toEqual([]);
  });
});
