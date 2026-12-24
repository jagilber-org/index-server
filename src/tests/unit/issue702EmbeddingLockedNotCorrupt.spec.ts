/**
 * Issue #702: SqliteEmbeddingStore treated "database is locked" as corruption
 * and unlinked the shared embeddings.db (+ -wal, -shm). Several servers share
 * one data dir, so a startup race became an attempted wipe.
 *
 * Pinned here:
 *  - busy_timeout is set before any other statement, so a short lock is waited out;
 *  - a lock that outlasts the timeout is an error, never corruption: nothing renamed or deleted;
 *  - real corruption (NOTADB, CORRUPT) is renamed to `<db>.corrupt-<ts>` with its
 *    -wal/-shm, never deleted, and only when no other connection holds the DB and
 *    no other process holds the quarantine lock;
 *  - a read-only (MUTATION=0, #705) open never quarantines.
 * Lock holders are separate processes, as in the incident.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'child_process';
import { SqliteEmbeddingStore } from '../../services/storage/sqliteEmbeddingStore';
import { isSqliteCorruption, quarantineCorruptDatabase } from '../../services/storage/sqliteQuarantine';
import { hasSqliteVec } from './storage/sqliteVecAvailable';

const ROOT = path.join(process.cwd(), 'tmp', `issue702-${process.pid}-${Date.now()}`);
const DIMS = 3;
let n = 0;
let dir = '';
beforeEach(() => { dir = path.join(ROOT, String(++n)); fs.mkdirSync(dir, { recursive: true }); });

const sha = (p: string) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const quarantined = () => fs.readdirSync(dir).filter(f => f.includes('.corrupt-'));
const lockFiles = () => fs.readdirSync(dir).filter(f => f.endsWith('.quarantine-lock'));

/** A valid embeddings DB holding vector `a`, converted to rollback-journal mode so an EXCLUSIVE lock blocks readers. */
function validDb(): string {
  const p = path.join(dir, 'embeddings.db');
  const s = new SqliteEmbeddingStore(p, DIMS);
  s.save({ indexHash: 'h', modelName: 'm', entryHashes: { a: 'k' }, embeddings: { a: [1, 0, 0] } });
  s.close();
  const db = new DatabaseSync(p);
  db.exec('PRAGMA journal_mode=DELETE');
  db.close();
  return p;
}

/** Not a database at all: SQLITE_NOTADB. */
function notADb(): string {
  const p = path.join(dir, 'embeddings.db');
  fs.writeFileSync(p, Buffer.alloc(8192, 0x5a));
  return p;
}

/** A valid header with damaged pages: SQLITE_CORRUPT, but lockable and readable at page 1. */
function malformedDb(): string {
  const p = path.join(dir, 'embeddings.db');
  const db = new DatabaseSync(p);
  db.exec('PRAGMA journal_mode=DELETE; CREATE TABLE t(x);');
  db.exec('BEGIN'); // one transaction: 400 autocommits are 400 fsyncs, ~15 s on a Linux CI runner
  for (let i = 0; i < 400; i++) db.prepare('INSERT INTO t VALUES (?)').run('x'.repeat(200));
  db.exec('COMMIT');
  db.close();
  const buf = fs.readFileSync(p);
  buf.fill(0xff, 4096 * 3, 4096 * 6);
  fs.writeFileSync(p, buf);
  return p;
}

/** Another process holding a lock on `p` for `ms`: 'exclusive' blocks readers; 'shared' blocks EXCLUSIVE. */
async function holdLock(p: string, mode: 'exclusive' | 'shared', ms: number): Promise<{ done: Promise<void> }> {
  const script = `
    const { DatabaseSync } = require('node:sqlite');
    const [p, mode, ms] = process.argv.slice(1);
    const d = new DatabaseSync(p);
    d.exec(mode === 'exclusive' ? 'BEGIN EXCLUSIVE' : 'BEGIN');
    if (mode === 'shared') d.prepare('SELECT count(*) FROM sqlite_master').get();
    process.stdout.write('locked\\n');
    setTimeout(() => { d.exec('ROLLBACK'); d.close(); process.exit(0); }, Number(ms));`;
  const child = spawn(process.execPath, ['-e', script, p, mode, String(ms)], { stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  child.stderr.on('data', d => { err += String(d); });
  const done = new Promise<void>(resolve => child.once('exit', () => resolve()));
  await new Promise<void>((resolve, reject) => {
    child.stdout.on('data', d => { if (String(d).includes('locked')) resolve(); });
    child.once('exit', code => reject(new Error(`lock holder exited ${code} before locking: ${err}`)));
  });
  return { done };
}

describe('isSqliteCorruption', () => {
  it('counts SQLITE_CORRUPT and SQLITE_NOTADB (and their extended codes), not BUSY or LOCKED', () => {
    expect(isSqliteCorruption({ errcode: 11 })).toBe(true);
    expect(isSqliteCorruption({ errcode: 26 })).toBe(true);
    expect(isSqliteCorruption({ errcode: 267 }), 'SQLITE_CORRUPT_VTAB').toBe(true);
    expect(isSqliteCorruption({ errcode: 5 }), 'SQLITE_BUSY').toBe(false);
    expect(isSqliteCorruption({ errcode: 6 }), 'SQLITE_LOCKED').toBe(false);
    expect(isSqliteCorruption(new Error('database is locked'))).toBe(false);
    expect(isSqliteCorruption(null)).toBe(false);
  });
});

describe.skipIf(!hasSqliteVec)('issue #702: a locked embeddings.db is not corrupt', () => { // SKIP_OK: environment-gated: sqlite-vec native module required
  it('waits out another process\'s short EXCLUSIVE lock (busy_timeout is set first) and opens normally', async () => {
    const p = validDb();
    const lock = await holdLock(p, 'exclusive', 500);
    const started = Date.now();
    const s = new SqliteEmbeddingStore(p, DIMS);
    const waited = Date.now() - started;
    try {
      expect(s.load()?.embeddings, 'the existing vectors must survive').toEqual({ a: [1, 0, 0] });
    } finally {
      s.close();
      await lock.done;
    }
    expect(waited, 'the open did not wait on the lock, so the probe never contended').toBeGreaterThan(200);
    expect(quarantined(), 'a locked DB was quarantined').toEqual([]);
  });

  it('a lock that outlasts busy_timeout is an error: nothing is renamed, deleted or reported corrupt', async () => {
    const p = validDb();
    const before = sha(p);
    const lock = await holdLock(p, 'exclusive', 1500);
    let error: unknown;
    try { new SqliteEmbeddingStore(p, DIMS, { busyTimeoutMs: 150 }); } catch (err) { error = err; }
    await lock.done;
    expect(String(error), 'construction should fail with the lock error').toMatch(/database is locked/);
    expect(String(error), 'the lock was treated as corruption').not.toMatch(/corrupt/i);
    expect(fs.existsSync(p), 'embeddings.db was deleted').toBe(true);
    expect(sha(p), 'embeddings.db was rewritten').toBe(before);
    expect(quarantined(), 'a locked DB was quarantined').toEqual([]);
    expect(lockFiles(), 'a quarantine lock was taken or left behind').toEqual([]);
  });
});

describe.skipIf(!hasSqliteVec)('issue #702: real corruption is quarantined, never deleted', () => { // SKIP_OK: environment-gated: sqlite-vec native module required
  it('a file that is not a database is renamed to embeddings.db.corrupt-<ts> with its bytes, and a fresh store opens', () => {
    const p = notADb();
    const before = sha(p);
    const s = new SqliteEmbeddingStore(p, DIMS);
    try {
      s.save({ indexHash: 'v2', embeddings: { b: [0, 1, 0] } });
      expect(s.load()?.indexHash, 'the fresh store must work').toBe('v2');
    } finally {
      s.close();
    }
    const q = quarantined().filter(f => /^embeddings\.db\.corrupt-[\dT-]+Z$/.test(f));
    expect(q, 'the corrupt file was not kept as embeddings.db.corrupt-<ts>').toHaveLength(1);
    expect(sha(path.join(dir, q[0])), 'the quarantined copy is not the original bytes').toBe(before);
    expect(lockFiles(), 'the quarantine lock was left behind').toEqual([]);
    expect(fs.existsSync(path.join(dir, `${q[0]}.post-close`)), 'the original was not moved aside as .post-close').toBe(true);
  });

  // The -wal holds frames and must be kept byte for byte. The -shm is SQLite's
  // derived WAL index: the read-only integrity check rebuilds it in place, so
  // it is only required to travel with the DB, not to keep its bytes.
  it('a malformed DB is quarantined together with its -wal (byte for byte) and -shm', () => {
    const p = malformedDb();
    fs.writeFileSync(`${p}-wal`, 'stale-wal');
    fs.writeFileSync(`${p}-shm`, 'stale-shm');
    const before = sha(p);
    new SqliteEmbeddingStore(p, DIMS).close();
    const main = quarantined().find(f => /\.corrupt-[\dT-]+Z$/.test(f));
    expect(main, 'the malformed DB was not quarantined').toBeTruthy();
    expect(sha(path.join(dir, main!))).toBe(before);
    expect(fs.readFileSync(path.join(dir, `${main}-wal`), 'utf8'), 'the -wal was not kept beside it').toBe('stale-wal');
    expect(fs.existsSync(path.join(dir, `${main}-shm`)), 'the -shm was not kept beside it').toBe(true);
    expect(fs.existsSync(`${p}-wal`) && fs.readFileSync(`${p}-wal`, 'utf8') === 'stale-wal', 'the stale -wal was left beside the fresh DB').toBe(false);
  });

  it('a corrupt DB another process still has open is left alone', async () => {
    const p = malformedDb();
    const before = sha(p);
    const lock = await holdLock(p, 'shared', 1500);
    let error: unknown;
    try { new SqliteEmbeddingStore(p, DIMS, { busyTimeoutMs: 150 }); } catch (err) { error = err; }
    await lock.done;
    expect(String(error)).toMatch(/another connection has it open/);
    expect(sha(p), 'the corrupt DB was touched while another process had it open').toBe(before);
    expect(quarantined()).toEqual([]);
    expect(lockFiles()).toEqual([]);
  });

  it('a corrupt DB is left alone while another process holds the quarantine lock', () => {
    const p = notADb();
    const before = sha(p);
    fs.writeFileSync(`${p}.quarantine-lock`, '');
    expect(() => new SqliteEmbeddingStore(p, DIMS)).toThrow(/being quarantined/);
    expect(sha(p)).toBe(before);
    expect(quarantined()).toEqual([]);
    expect(fs.existsSync(`${p}.quarantine-lock`), "another process's lock was removed").toBe(true);
  });

  it('control: a valid DB is never quarantined', () => {
    const p = validDb();
    new SqliteEmbeddingStore(p, DIMS).close();
    expect(quarantined()).toEqual([]);
  });

  it('MUTATION=0 (read-only open, #705) never quarantines a corrupt DB', () => {
    const p = notADb();
    const before = sha(p);
    expect(() => new SqliteEmbeddingStore(p, DIMS, { readOnly: true })).toThrow();
    expect(sha(p), 'a read-only open rewrote the corrupt DB').toBe(before);
    expect(quarantined(), 'a read-only open quarantined the DB').toEqual([]);
    expect(lockFiles()).toEqual([]);
  });
});

// Morpheus's POSIX blocker on 8ef5647: on Linux a held file CAN be renamed, so
// quarantine must touch no file of the DB until an exclusive lock proves no
// other connection has it open. These call quarantineCorruptDatabase directly
// against a live WAL holder (no sqlite-vec needed) and must pass on Linux.
describe('issue #702: quarantine never disturbs a DB another process has open', () => {
  /** A live WAL holder: 3 committed rows kept in -wal frames (autocheckpoint off); writes row 4 on 'write'. */
  async function liveHolder(p: string) {
    const script = `
      const { DatabaseSync } = require('node:sqlite');
      const d = new DatabaseSync(process.argv[1]);
      d.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE IF NOT EXISTS t(x);');
      for (let i = 1; i <= 3; i++) d.prepare('INSERT INTO t VALUES (?)').run(i);
      process.stdout.write('ready\\n');
      process.stdin.on('data', b => {
        const cmd = String(b).trim();
        if (cmd === 'write') { d.prepare('INSERT INTO t VALUES (4)').run(); process.stdout.write('count ' + d.prepare('SELECT count(*) n FROM t').get().n + '\\n'); }
        if (cmd === 'exit') { d.close(); process.exit(0); }
      });`;
    const child = spawn(process.execPath, ['-e', script, p], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', d => { out += String(d); });
    child.stderr.on('data', d => { err += String(d); });
    const waitFor = (re: RegExp) => new Promise<string>((resolve, reject) => {
      const t = setInterval(() => { const m = out.match(re); if (m) { clearInterval(t); resolve(m[0]); } }, 10);
      child.once('exit', code => { clearInterval(t); reject(new Error(`holder exited ${code}: ${err}`)); });
    });
    await waitFor(/ready/);
    return {
      write: async () => { child.stdin.write('write\n'); return waitFor(/count \d+/); },
      exit: () => new Promise<void>(resolve => { child.once('exit', () => resolve()); child.stdin.write('exit\n'); }),
    };
  }

  /** A third process that opens the DB `delayMs` after start and reports what it sees. */
  function thirdReader(p: string, delayMs: number): Promise<string> {
    const script = `
      const { DatabaseSync } = require('node:sqlite');
      setTimeout(() => {
        try { const d = new DatabaseSync(process.argv[1]); d.exec('PRAGMA busy_timeout = 2000');
          process.stdout.write('rows ' + d.prepare('SELECT count(*) n FROM t').get().n); d.close(); }
        catch (e) { process.stdout.write('ERR ' + e.message); }
      }, Number(process.argv[2]));`;
    const child = spawn(process.execPath, ['-e', script, p, String(delayMs)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', d => { out += String(d); });
    return new Promise(resolve => child.once('exit', () => resolve(out)));
  }

  const files = (p: string) => ['', '-wal', '-shm'].map(s => ({ s, sha: sha(p + s), ino: fs.statSync(p + s).ino }));

  it('a live holder: quarantine refuses, all three files are byte-identical and the same inode, and the holder can still write', async () => {
    const p = path.join(dir, 'live.db');
    const holder = await liveHolder(p);
    try {
      const before = files(p);
      expect(fs.statSync(`${p}-wal`).size, 'precondition: the rows live in -wal frames').toBeGreaterThan(0);
      expect(() => quarantineCorruptDatabase(p, { busyTimeoutMs: 300 })).toThrow(/another connection has it open/);
      expect(files(p), 'quarantine touched a file of a DB another process has open').toEqual(before);
      expect(quarantined(), 'a copy or remainder was made of a held DB').toEqual([]);
      expect(lockFiles(), 'the quarantine lock was left behind').toEqual([]);
      expect(await holder.write(), 'the holder could not write after the attempt').toBe('count 4');
    } finally {
      await holder.exit();
    }
  });

  it('a third connection opened during the attempt sees every committed row', async () => {
    const p = path.join(dir, 'live3.db');
    const holder = await liveHolder(p);
    try {
      const seen = thirdReader(p, 150); // opens while the probe below is still waiting on its lock
      expect(() => quarantineCorruptDatabase(p, { busyTimeoutMs: 1200 })).toThrow(/another connection has it open/);
      expect(await seen, 'a reader during the attempt lost committed rows').toBe('rows 3');
    } finally {
      await holder.exit();
    }
  });

  // The constructor stops at an existing lock, so this calls quarantine directly:
  // two processes that both passed that check race here, and only the O_EXCL
  // create keeps the second from proceeding (and from removing the first's lock).
  it('quarantine refuses while another process holds the quarantine lock, and leaves that lock alone', () => {
    const p = path.join(dir, 'raced.db');
    const db = new DatabaseSync(p);
    db.exec('PRAGMA journal_mode=DELETE; CREATE TABLE t(x);');
    db.close();
    const before = sha(p);
    fs.writeFileSync(`${p}.quarantine-lock`, 'held by another process');
    expect(() => quarantineCorruptDatabase(p)).toThrow(/quarantine-lock is held/);
    expect(sha(p), 'the DB was touched while another quarantine held the lock').toBe(before);
    expect(quarantined(), 'a copy was made while another quarantine held the lock').toEqual([]);
    expect(fs.readFileSync(`${p}.quarantine-lock`, 'utf8'), "the other process's lock was overwritten or removed").toBe('held by another process');
  });

  it('control: with no holder, the same DB is copied aside and moved, nothing deleted', () => {
    const p = path.join(dir, 'idle.db');
    const db = new DatabaseSync(p);
    db.exec('PRAGMA journal_mode=DELETE; CREATE TABLE t(x); INSERT INTO t VALUES (1);');
    db.close();
    const before = sha(p);
    const copy = quarantineCorruptDatabase(p);
    expect(sha(copy), 'the copy is not the original bytes').toBe(before);
    expect(sha(`${copy}.post-close`), 'the original was not moved aside intact').toBe(before);
    expect(fs.existsSync(p), 'the path was not freed for a fresh DB').toBe(false);
  });
});
