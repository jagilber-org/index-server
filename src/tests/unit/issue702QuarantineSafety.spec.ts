/**
 * #702 quarantine safety (Morpheus's HOLD on #727, posted on the PR).
 *
 * On Linux a rename of a file another process holds open succeeds. Moving a
 * live WAL DB's -wal/-shm aside before exclusivity is proven therefore leaves
 * the DB without its WAL for the whole busy_timeout: a third process opening
 * it then sees a stale main file ("no such table"), and the put-back can
 * clobber the side files that process created. Rule: no file of the DB is
 * moved, renamed or removed until exclusivity is proven.
 *
 * These rows are written to run on Linux (self-hosted CI runs Linux
 * containers); they also run on Windows, where a held file cannot be renamed.
 *  - L1 live holder + quarantine attempt (from another process): all three
 *    files byte-identical and the same inode, and the holder can still write.
 *    L1b: a third connection opened during the attempt sees every committed
 *    row, and -wal/-shm are polled every 5 ms for the whole attempt: neither
 *    may go missing or change inode at any point, not just be back afterwards. A reader records a read-mark in -shm (measured on Linux and Windows:
 *    a read-only SELECT changes the -shm bytes; a refused exclusive probe does
 *    not), so L1b compares -shm by inode only and the DB and -wal by bytes.
 *  - L2 a genuinely corrupt DB with no holder: quarantined, nothing deleted.
 *  - L3 the store honours an existing `<db>.quarantine-lock`: the factory
 *    falls back to JSON and leaves the DB alone.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { fork, spawn, spawnSync, type ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { quarantineCorruptDatabase } from '../../services/storage/sqliteQuarantine';
import { SqliteEmbeddingStore } from '../../services/storage/sqliteEmbeddingStore';
import { hasSqliteVec } from './storage/sqliteVecAvailable';

const DIST_QUARANTINE = path.join(__dirname, '../../../dist/services/storage/sqliteQuarantine.js');
const SIDE = ['', '-wal', '-shm'] as const;

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'issue702-q-'));
afterAll(() => { fs.rmSync(ROOT, { recursive: true, force: true }); });
let n = 0;
const freshDir = () => { const d = path.join(ROOT, String(++n)); fs.mkdirSync(d, { recursive: true }); return d; };
const sha = (p: string) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

/** sha256 and inode of the DB and each side file that exists. */
function identity(p: string): Record<string, { sha: string; ino: number }> {
  const out: Record<string, { sha: string; ino: number }> = {};
  for (const s of SIDE) if (fs.existsSync(p + s)) out[`embeddings.db${s}`] = { sha: sha(p + s), ino: fs.statSync(p + s).ino };
  return out;
}

/**
 * A live server's connection: WAL mode, auto-checkpoint off, 3 committed rows
 * that exist only as -wal frames. It stays open and answers 'write'/'count'.
 */
async function liveHolder(p: string): Promise<{ ask: (m: string) => Promise<string>; close: () => Promise<void> }> {
  const script = path.join(path.dirname(p), 'holder.cjs');
  fs.writeFileSync(script, `
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(process.argv[2]);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA busy_timeout=2000; CREATE TABLE t(a);');
    db.exec('INSERT INTO t VALUES (1); INSERT INTO t VALUES (2); INSERT INTO t VALUES (3);');
    process.send('open');
    process.on('message', m => {
      if (m === 'bye') { db.close(); process.exit(0); }
      try {
        if (m === 'write') { db.exec('INSERT INTO t VALUES (4)'); process.send('wrote'); }
        if (m === 'count') process.send(String(db.prepare('SELECT count(*) n FROM t').get().n));
      } catch (e) { process.send('ERR ' + e.message); }
    });`);
  const child: ChildProcess = fork(script, [p], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  const next = () => new Promise<string>((resolve, reject) => {
    child.once('message', m => resolve(String(m)));
    child.once('exit', code => reject(new Error(`holder exited ${code}`)));
  });
  expect(await next()).toBe('open');
  return {
    ask: (m: string) => { const r = next(); child.send(m); return r; },
    close: async () => { const done = new Promise(r => child.once('exit', r)); child.send('bye'); await done; },
  };
}

/** Run quarantineCorruptDatabase from another process (the built module); resolves with its outcome. */
function quarantineFromOtherProcess(p: string, busyTimeoutMs: number): { started: Promise<void>; result: Promise<{ ok: boolean; message: string }> } {
  const child = spawn(process.execPath, ['-e', `
    const { quarantineCorruptDatabase } = require(${JSON.stringify(DIST_QUARANTINE)});
    process.stdout.write('start\\n');
    let out;
    try { out = { ok: true, message: quarantineCorruptDatabase(${JSON.stringify(p)}, { busyTimeoutMs: ${busyTimeoutMs} }) }; }
    catch (e) { out = { ok: false, message: e.message }; }
    process.stdout.write(JSON.stringify(out) + '\\n');`], { stdio: ['ignore', 'pipe', 'pipe'] });
  let buf = '';
  let err = '';
  let onStart: () => void = () => {};
  const started = new Promise<void>(r => { onStart = r; });
  const result = new Promise<{ ok: boolean; message: string }>((resolve, reject) => {
    child.stdout!.on('data', d => {
      buf += String(d);
      if (buf.includes('start\n')) onStart();
      const line = buf.split('\n').find(l => l.startsWith('{'));
      if (line) resolve(JSON.parse(line));
    });
    child.stderr!.on('data', d => { err += String(d); });
    child.once('exit', code => reject(new Error(`quarantine process exited ${code} without a result: ${err.slice(-400)}`)));
  });
  return { started, result };
}

describe('#702 L1: a quarantine attempt on a DB a live server holds touches nothing', { timeout: 60_000 }, () => {
  beforeAll(() => {
    expect(fs.existsSync(DIST_QUARANTINE), 'build first: dist sqliteQuarantine missing').toBe(true);
  });

  it('files byte-identical with the same inodes (DB, -wal, -shm), and the holder still writes afterwards', async () => {
    const dir = freshDir();
    const p = path.join(dir, 'embeddings.db');
    const holder = await liveHolder(p);
    try {
      const before = identity(p);
      expect(Object.keys(before), 'precondition: the live DB has its -wal and -shm').toEqual(['embeddings.db', 'embeddings.db-wal', 'embeddings.db-shm']);
      const attempt = quarantineFromOtherProcess(p, 2_000);
      const outcome = await attempt.result;

      expect(outcome.ok, `quarantine went ahead while a live server held the DB: ${outcome.message}`).toBe(false);
      expect(identity(p), 'the quarantine attempt changed, moved or replaced a file of the live DB').toEqual(before);
      expect(fs.readdirSync(dir).filter(f => f.includes('.corrupt-') || f.endsWith('.quarantine-lock')), 'the attempt left quarantine files behind').toEqual([]);
      expect(await holder.ask('write'), 'the holder could not write after the attempt').toBe('wrote');
      expect(await holder.ask('count')).toBe('4');
    } finally {
      await holder.close();
    }
  });

  it('L1b: during the attempt a third connection sees every committed row, and -wal/-shm never leave their paths (polled)', async () => {
    const dir = freshDir();
    const p = path.join(dir, 'embeddings.db');
    const holder = await liveHolder(p);
    try {
      const before = identity(p);
      const attempt = quarantineFromOtherProcess(p, 3_000);
      // Poll the side files for the whole attempt: they must never leave their
      // paths or be replaced, not merely be back in place afterwards.
      const sideEvents: string[] = [];
      let polling = true;
      const poller = (async () => {
        while (polling) {
          for (const sfx of ['-wal', '-shm'] as const) {
            const key = `embeddings.db${sfx}`;
            try {
              const ino = fs.statSync(p + sfx).ino;
              if (ino !== before[key].ino) sideEvents.push(`${key} replaced`);
            } catch {
              sideEvents.push(`${key} missing`);
            }
          }
          await new Promise(r => setTimeout(r, 5));
        }
      })();
      await attempt.started;
      await new Promise(r => setTimeout(r, 500)); // well inside the 3 s busy wait
      // A third server opening the DB during the attempt.
      let seen: number | string;
      try {
        const third = new DatabaseSync(p, { readOnly: true });
        try {
          third.exec('PRAGMA busy_timeout = 500');
          seen = (third.prepare('SELECT count(*) n FROM t').get() as { n: number }).n;
        } finally {
          third.close();
        }
      } catch (e) {
        seen = `ERR ${(e as Error).message}`;
      }
      const outcome = await attempt.result;
      polling = false;
      await poller;
      const after = identity(p);

      // One assertion, so a failure shows both in-window signals together.
      expect({ rowsSeenByThirdConnection: seen, sideFileEventsDuringAttempt: [...new Set(sideEvents)] },
        'inside the quarantine window: a third connection must see every row, and -wal/-shm must never leave their paths')
        .toEqual({ rowsSeenByThirdConnection: 3, sideFileEventsDuringAttempt: [] });
      expect(outcome.ok, `quarantine went ahead while a live server held the DB: ${outcome.message}`).toBe(false);
      expect(Object.fromEntries(Object.entries(after).map(([k, v]) => [k, v.ino])), 'a file of the live DB was replaced (inode changed)')
        .toEqual(Object.fromEntries(Object.entries(before).map(([k, v]) => [k, v.ino])));
      expect([after['embeddings.db']?.sha, after['embeddings.db-wal']?.sha], 'the DB or its -wal changed').toEqual([before['embeddings.db'].sha, before['embeddings.db-wal'].sha]);
      expect(await holder.ask('write'), 'the holder could not write after the attempt').toBe('wrote');
      expect(await holder.ask('count')).toBe('4');
    } finally {
      await holder.close();
    }
  });
});

describe('#702 L2: a genuinely corrupt DB with no holder is quarantined, nothing deleted', () => {
  /** A WAL DB whose main file has damaged pages, with committed frames still in its -wal. */
  function corruptWalDb(dir: string): string {
    const p = path.join(dir, 'embeddings.db');
    const db = new DatabaseSync(p);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t(x);');
    db.exec('BEGIN'); // one transaction: 400 autocommits are 400 fsyncs, ~15 s on a Linux CI runner
    for (let i = 0; i < 400; i++) db.prepare('INSERT INTO t VALUES (?)').run('x'.repeat(200));
    db.exec('COMMIT');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.exec("INSERT INTO t VALUES ('only-in-wal')");
    // Copy the files out while the connection is open, so the -wal keeps its frames.
    const snap = path.join(dir, 'snap');
    fs.mkdirSync(snap);
    for (const s of SIDE) if (fs.existsSync(p + s)) fs.copyFileSync(p + s, path.join(snap, `embeddings.db${s}`));
    db.close();
    for (const s of SIDE) fs.rmSync(p + s, { force: true });
    for (const s of SIDE) if (fs.existsSync(path.join(snap, `embeddings.db${s}`))) fs.renameSync(path.join(snap, `embeddings.db${s}`), p + s);
    fs.rmdirSync(snap);
    const buf = fs.readFileSync(p);
    buf.fill(0xff, 4096 * 3, 4096 * 6);
    fs.writeFileSync(p, buf);
    return p;
  }

  it('the DB is moved out of the way and the bytes of the DB and its -wal survive somewhere in the dir', () => {
    const dir = freshDir();
    const p = corruptWalDb(dir);
    const originals = { db: sha(p), wal: sha(`${p}-wal`) };
    expect(fs.statSync(`${p}-wal`).size, 'precondition: the -wal holds frames').toBeGreaterThan(0);

    quarantineCorruptDatabase(p, { busyTimeoutMs: 500 });

    expect(fs.existsSync(p), 'the corrupt DB is still in place').toBe(false);
    const kept = new Set(fs.readdirSync(dir).filter(f => f !== 'holder.cjs').map(f => sha(path.join(dir, f))));
    expect(kept.has(originals.db), 'the corrupt DB\'s bytes were not kept anywhere: deleted').toBe(true);
    expect(kept.has(originals.wal), 'the -wal\'s bytes were not kept anywhere: deleted').toBe(true);
    expect(fs.readdirSync(dir).filter(f => f.endsWith('.quarantine-lock'))).toEqual([]);
  });
});

describe.skipIf(!hasSqliteVec)('#702 L3: an existing .quarantine-lock makes the store fall back to JSON', () => { // SKIP_OK: environment-gated: sqlite-vec native module required
  // The real factory, from dist, in its own process. In-process under vitest the
  // factory's require('./sqliteEmbeddingStore.js') cannot resolve from src, so
  // it ALWAYS falls back to JSON and a lock row there could never fail.
  const DIST_FACTORY = path.join(__dirname, '../../../dist/services/storage/factory.js');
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
  function populated(dir: string): string {
    const p = path.join(dir, 'embeddings.db');
    const s = new SqliteEmbeddingStore(p, 384);
    s.save({ indexHash: 'h', modelName: 'm', entryHashes: { a: 'k' }, embeddings: { a: new Array(384).fill(0.1) } });
    s.close();
    return p;
  }

  it('the factory returns the JSON store and leaves the DB and the lock untouched', () => {
    const p = populated(freshDir());
    fs.writeFileSync(`${p}.quarantine-lock`, '');
    const before = identity(p);
    expect(factoryStore(p), 'the store opened a DB another process is quarantining').toBe('JsonEmbeddingStore');
    expect(identity(p), 'opening the store touched a DB under a quarantine lock').toEqual(before);
    expect(fs.existsSync(`${p}.quarantine-lock`), 'the store removed another process\'s quarantine lock').toBe(true);
  });

  it('control: without the lock the same DB opens as the sqlite store', () => {
    const p = populated(freshDir());
    expect(factoryStore(p), 'control: the factory did not open the sqlite store, so the lock row is vacuous').toBe('SqliteEmbeddingStore');
  });
});
