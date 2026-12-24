/**
 * Review round 4 of the SQLite default (#867): R4-1 (an older copy served
 * without a warning, after a period on SQLite) and R4-3 (two copies of a
 * deleted folder adopting its database at the same moment). Real code, real
 * files; "next start" = resetStorageBackendChoiceCache().
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { spawn } from 'child_process';
import { DatabaseSync } from 'node:sqlite';
import {
  resolveStorageBackend, persistStorageBackendChoice, resetStorageBackendChoiceCache, catalogRecordFile, defaultCatalogDbPath, lastServedFile,
  stampCacheFile, type StorageBackendInputs,
} from '../../../config/storageBackendChoice';
import { SqliteStore } from '../../../services/storage/sqliteStore';

let tmp: string, stateRoot: string, catalog: string;
const inputs = (over: Partial<StorageBackendInputs> = {}): StorageBackendInputs => ({ env: undefined, sqlitePathEnv: undefined, catalogDir: catalog, stateRoot, ...over });
const sha = (b: string): string => crypto.createHash('sha256').update(b).digest('hex');
/** An entry file with its stamps; the file's modification time is its updatedAt, as when the server writes it. */
const fileEntry = (id: string, body: string, updatedAt: string): void => {
  fs.mkdirSync(catalog, { recursive: true });
  const f = path.join(catalog, `${id}.json`);
  fs.writeFileSync(f, JSON.stringify({ id, title: id, body, sourceHash: sha(body), updatedAt }));
  fs.utimesSync(f, new Date(updatedAt), new Date(updatedAt));
};
const row = (db: string, id: string, body: string, updatedAt: string): void => {
  fs.mkdirSync(path.dirname(db), { recursive: true });
  new SqliteStore(db).close();
  const h = new DatabaseSync(db);
  try {
    h.prepare('INSERT OR REPLACE INTO instructions (id, title, body, source_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, id, body, sha(body), updatedAt, updatedAt);
    h.prepare("INSERT INTO metadata (key, value) VALUES ('migrated_at', 'x') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
  } finally { h.close(); }
};
const start = (over: Partial<StorageBackendInputs> = {}) => { resetStorageBackendChoiceCache(); return persistStorageBackendChoice(inputs(over), { mutationEnabled: true }); };

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'backend-r4-'));
  stateRoot = path.join(tmp, 'state');
  catalog = path.join(tmp, 'cat', 'instructions');
  fs.mkdirSync(path.join(stateRoot, 'data'), { recursive: true });
});
afterEach(() => {
  resetStorageBackendChoiceCache();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows may hold a closed DB briefly */ }
});

describe('R4-1: an older copy is never served without a warning', () => {
  it('s37 step 4: the record is lost, the own database is chosen, and the folder\'s newer copy is named', () => {
    const own = defaultCatalogDbPath(stateRoot, catalog);
    row(own, 'a1', 'a1 EDITED IN SQLITE', '2026-02-01T00:00:00.000Z');
    fileEntry('a1', 'a1 JSON v3 NEWEST', '2026-03-01T00:00:00.000Z');
    const o = start();
    expect(o.choice.sqlitePath).toBe(own); // rule 3: the own database holds entries (1.50 put it there)
    expect(o.choice.warning).toContain(catalog);
    expect(o.choice.warning).toMatch(/holds newer copies of 1 entry than the ones served \(e\.g\. a1\)/);
    expect(start().choice.warning).toMatch(/newer copies of 1 entry/); // also at the next start
  });

  it('s37 step 3: the variable dropped, JSON served, and the database\'s newer copy is named', () => {
    fileEntry('a1', 'body of a1', '2026-01-01T00:00:00.000Z');
    expect(start().choice.backend).toBe('json');
    const sq = start({ env: 'sqlite' });
    row(sq.choice.sqlitePath, 'a1', 'a1 EDITED IN SQLITE', '2026-02-01T00:00:00.000Z');
    const back = start();
    expect(back.choice.backend).toBe('json');
    expect(back.choice.warning).toContain(sq.choice.sqlitePath);
    expect(back.choice.warning).toMatch(/holds newer copies of 1 entry than the ones served \(e\.g\. a1\)/);
  });

  it('copies with the same content are never "newer", whatever their dates', () => {
    const own = defaultCatalogDbPath(stateRoot, catalog);
    row(own, 'a1', 'same body', '2026-01-01T00:00:00.000Z');
    fileEntry('a1', 'same body', '2026-05-01T00:00:00.000Z');
    expect(start().choice.warning ?? '').not.toMatch(/newer/);
  });

  it('every start records what it served, an explicit setting too, without turning it into a decision', () => {
    fileEntry('a1', 'body', '2026-01-01T00:00:00.000Z');
    const sq = start({ env: 'sqlite' });
    expect(fs.existsSync(catalogRecordFile(stateRoot, catalog))).toBe(false); // an explicit choice is never a default
    const served = JSON.parse(fs.readFileSync(lastServedFile(catalogRecordFile(stateRoot, catalog)), 'utf8'));
    expect(served.backend).toBe('sqlite');
    expect(served.sqlitePath).toBe(sq.choice.sqlitePath);
  });

  it('a database without stamp columns (an older or foreign schema) still counts its entries', () => {
    const db = defaultCatalogDbPath(stateRoot, catalog);
    fs.mkdirSync(path.dirname(db), { recursive: true });
    const h = new DatabaseSync(db);
    h.exec('CREATE TABLE instructions (id TEXT PRIMARY KEY, body TEXT)');
    h.prepare('INSERT INTO instructions (id, body) VALUES (?, ?)').run('old-1', 'b');
    h.close();
    const o = start();
    expect(o.choice.sqlitePath).toBe(db);
    expect(o.choice.unusable).toBeUndefined();
  });

  it('the stamp cache: a second start reads no entry file that did not change', () => {
    const own = defaultCatalogDbPath(stateRoot, catalog);
    row(own, 'a1', 'row', '2026-01-01T00:00:00.000Z');
    fileEntry('a1', 'file', '2026-01-01T00:00:00.000Z');
    fs.utimesSync(path.join(catalog, 'a1.json'), new Date(), new Date()); // touched later: the file must be read
    start();
    const cache = JSON.parse(fs.readFileSync(stampCacheFile(catalogRecordFile(stateRoot, catalog)), 'utf8'));
    expect(cache.a1[3]).toBe(sha('file'));
  });
});

describe('R4-3: adopting a moved folder\'s database is exclusive, with real processes', () => {
  /** cat1 with one entry in its own database and a marker naming it; returns that database. */
  const movedAway = (sr: string, cat1: string): string => {
    fs.mkdirSync(path.join(sr, 'data'), { recursive: true });
    resetStorageBackendChoiceCache();
    const first = persistStorageBackendChoice({ env: undefined, sqlitePathEnv: undefined, catalogDir: cat1, stateRoot: sr }, { mutationEnabled: true });
    fs.mkdirSync(cat1, { recursive: true });
    row(first.choice.sqlitePath, 'orig1', 'orig', '2026-01-01T00:00:00.000Z');
    resetStorageBackendChoiceCache();
    persistStorageBackendChoice({ env: undefined, sqlitePathEnv: undefined, catalogDir: cat1, stateRoot: sr }, { mutationEnabled: true }); // the marker
    resetStorageBackendChoiceCache();
    return first.choice.sqlitePath;
  };

  it('round 5: the loser decided "moved" when its config loaded, then the winner claimed and named itself first', () => {
    const sr = path.join(tmp, 'state5'), cat1 = path.join(tmp, 'cat1');
    const orig = movedAway(sr, cat1);
    const [c2, c3] = ['c2', 'c3'].map(n => path.join(tmp, n));
    for (const c of [c2, c3]) fs.cpSync(cat1, c, { recursive: true });
    fs.rmSync(cat1, { recursive: true, force: true });
    const at = (c: string): StorageBackendInputs => ({ env: undefined, sqlitePathEnv: undefined, catalogDir: c, stateRoot: sr });
    expect(resolveStorageBackend(at(c3)).sqlitePath).toBe(orig); // c3's config load: the folder was moved, its database is orig
    expect(persistStorageBackendChoice(at(c2), { mutationEnabled: true }).choice.sqlitePath).toBe(orig); // c2 claims it and names itself
    const loser = persistStorageBackendChoice(at(c3), { mutationEnabled: true }).choice;
    expect(loser.sqlitePath).not.toBe(orig);
    expect(loser.warning).toMatch(/is a copy of/);
    expect(resolveStorageBackend(at(c3)).sqlitePath).toBe(loser.sqlitePath); // what the reloaded config serves
    resetStorageBackendChoiceCache();
    expect(persistStorageBackendChoice(at(c3), { mutationEnabled: true }).choice.sqlitePath).toBe(loser.sqlitePath); // and the next start
  });

  it('two copies of a deleted folder started together: one adopts its database, the other gets its own', async () => {
    const dist = path.resolve('dist', 'config', 'storageBackendChoice.js');
    expect(fs.existsSync(dist), 'run npm run build first').toBe(true);
    for (let round = 0; round < 6; round++) {
      const base = path.join(tmp, `r${round}`);
      const sr = path.join(base, 'state');
      const cat1 = path.join(base, 'cat1');
      const first = { choice: { sqlitePath: movedAway(sr, cat1) } };
      const copies = ['c2', 'c3', 'c4'].map(n => path.join(base, n));
      for (const c of copies) fs.cpSync(cat1, c, { recursive: true });
      fs.rmSync(cat1, { recursive: true, force: true });
      // Like a server: every process decides when its config loads, then records at startup. Even rounds record at
      // the same instant; odd rounds one after another, so a later process finds the database already claimed and
      // named by the first, after its own config load decided "moved" (review round 5).
      const at = Date.now() + 1500;
      const script = `const c=require(${JSON.stringify(dist)});const inp={env:undefined,sqlitePathEnv:undefined,catalogDir:process.argv[1],stateRoot:process.argv[2]};`
        + `c.resolveStorageBackend(inp);const w=${at}+Number(process.argv[3])-Date.now();if(w>0)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,w);`
        + `const o=c.persistStorageBackendChoice(inp,{mutationEnabled:true});`
        + `process.stdout.write(JSON.stringify({db:o.choice.sqlitePath,warning:o.choice.warning||''}));`;
      const results = await Promise.all(copies.map((c, i) => new Promise<{ db: string; warning: string }>((resolve, reject) => {
        const p = spawn(process.execPath, ['-e', script, c, sr, String(round % 2 ? i * 400 : 0)], { env: { ...process.env, INDEX_SERVER_LOG_FILE: '0' } });
        let out = '';
        p.stdout.on('data', d => { out += d; });
        p.on('exit', code => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`exit ${code}`))));
      })));
      const dbs = results.map(r => path.resolve(r.db).toLowerCase());
      expect(new Set(dbs).size, `round ${round}: ${dbs.join(' | ')}`).toBe(copies.length);
      expect(dbs.filter(d => d === path.resolve(first.choice.sqlitePath).toLowerCase())).toHaveLength(1);
      expect(results.filter(r => /is a copy of/.test(r.warning))).toHaveLength(copies.length - 1);
    }
  }, 120_000);
});
