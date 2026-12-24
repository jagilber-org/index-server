/**
 * Review round 2 of the SQLite default (#867), one named row per finding. The
 * exhaustive check is storageBackendMatrix.*.spec.ts (slow suite); these rows
 * keep each reported case in the fast suite.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import {
  resolveStorageBackend, persistStorageBackendChoice, resetStorageBackendChoiceCache, catalogRecordFile, defaultCatalogDbPath,
  legacyDbPath, describeStorageBackend, CANONICAL_SEED_IDS, NEW_CATALOG_BACKEND, type StorageBackendInputs,
} from '../../../config/storageBackendChoice';
import { userJsonIds, dbUserIds, CATALOG_SCHEMA_VERSION } from '../../../config/catalogEvidence';
import { SqliteStore } from '../../../services/storage/sqliteStore';
import { SqliteUsageStore } from '../../../services/storage/sqliteUsageStore';
import { SCHEMA_VERSION } from '../../../services/storage/sqliteSchema';

let tmp: string, stateRoot: string, catalog: string;
const inputs = (over: Partial<StorageBackendInputs> = {}): StorageBackendInputs => ({ env: undefined, sqlitePathEnv: undefined, catalogDir: catalog, stateRoot, ...over });
const fileEntry = (dir: string, id: string): void => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, title: id, body: `folder ${id}` })); };
const dbWith = (db: string, ids: string[], marked = true): void => {
  fs.mkdirSync(path.dirname(db), { recursive: true });
  const s = new SqliteStore(db);
  try {
    for (const id of ids) s.write({ id, title: id, body: `db ${id}`, priority: 50, audience: 'all', requirement: 'recommended', categories: [], sourceHash: '', schemaVersion: '1', createdAt: '', updatedAt: '' } as never);
    if (marked) s.setMeta('migrated_at', new Date().toISOString());
  } finally { s.close(); }
};
const start = (over: Partial<StorageBackendInputs> = {}) => { resetStorageBackendChoiceCache(); return persistStorageBackendChoice(inputs(over), { mutationEnabled: true }); };
const record = (body: object | string): void => {
  const f = catalogRecordFile(stateRoot, catalog);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, typeof body === 'string' ? body : JSON.stringify(body));
};

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'backend-r3-'));
  stateRoot = path.join(tmp, 'state');
  catalog = path.join(tmp, 'cat', 'instructions');
  fs.mkdirSync(path.join(stateRoot, 'data'), { recursive: true });
  resetStorageBackendChoiceCache();
});
afterEach(() => {
  resetStorageBackendChoiceCache();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows may hold a closed DB briefly */ }
});

describe('review round 2', () => {
  it('N1: a version-1 sqlite record (no path) means the shared data/index.db', () => {
    dbWith(legacyDbPath(stateRoot), ['d1', 'd2', 'd3']);
    record({ catalogDir: catalog, backend: 'sqlite', reason: 'default for a new catalog', decidedAt: '2026-11-01T00:00:00.000Z', version: 1 });
    const o = start();
    expect(o.choice.sqlitePath).toBe(legacyDbPath(stateRoot));
    expect(o.choice.warning).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(catalogRecordFile(stateRoot, catalog), 'utf8')).sqlitePath).toBe(legacyDbPath(stateRoot));
  });

  it('N1: a version-1 record is followed to data/index.db even when the folder also holds an entry', () => {
    dbWith(legacyDbPath(stateRoot), ['d1', 'd2']);
    fileEntry(catalog, 'restored');
    record({ catalogDir: catalog, backend: 'sqlite', reason: 'default for a new catalog', decidedAt: '2026-11-01T00:00:00.000Z', version: 1 });
    const o = start();
    expect(o.choice.backend).toBe('sqlite');
    expect(o.choice.sqlitePath).toBe(legacyDbPath(stateRoot));
    expect(o.choice.warning).toMatch(/1 entry not in .*restored/);
  });

  it('N2: explicit sqlite, a 1.4x shared database and a stray folder file: stays on data/index.db and names the file', () => {
    dbWith(legacyDbPath(stateRoot), ['j1', 'j3', 's4']);
    for (const id of ['j1', 'j3', 'bad-id']) fileEntry(catalog, id);
    const o = start({ env: 'sqlite' });
    expect(o.choice.sqlitePath).toBe(legacyDbPath(stateRoot));
    expect(o.choice.warning).toContain(catalog);
    expect(o.choice.warning).toMatch(/1 entry not in .*bad-id/);
  });

  it('N3: a locked database never flips or rewrites the record, and the catalog is degraded', () => {
    const first = start();
    dbWith(first.choice.sqlitePath, ['n1', 'n2']);
    fileEntry(catalog, 'restored');
    const before = fs.readFileSync(catalogRecordFile(stateRoot, catalog), 'utf8');
    const lock = new DatabaseSync(first.choice.sqlitePath);
    lock.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; INSERT OR REPLACE INTO metadata (key, value) VALUES ('lock', '1'); COMMIT;");
    try {
      const o = start();
      expect(o.choice.backend).toBe('sqlite');
      expect(o.choice.sqlitePath).toBe(first.choice.sqlitePath);
      expect(o.choice.unusable).toMatch(/locked/);
      expect(o.choice.warning).toMatch(/could not be read/);
      expect(o.recorded).toBe(true);
      expect(fs.readFileSync(catalogRecordFile(stateRoot, catalog), 'utf8')).toBe(before);
    } finally { lock.close(); }
    expect(start().choice.sqlitePath).toBe(first.choice.sqlitePath);
  });

  it('N3: a recorded JSON catalog with an empty folder stays JSON while its database is locked', () => {
    fs.mkdirSync(catalog, { recursive: true });
    record({ catalogDir: catalog, backend: 'json', reason: 'existing JSON catalog', decidedAt: '2026-11-01T00:00:00.000Z', version: 2 });
    const db = defaultCatalogDbPath(stateRoot, catalog);
    dbWith(db, ['own-1']);
    const lock = new DatabaseSync(db);
    lock.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; INSERT OR REPLACE INTO metadata (key, value) VALUES ('lock', '1'); COMMIT;");
    try {
      const o = start();
      expect(o.choice.backend).toBe('json');
      expect(o.choice.warning).toContain(db);
    } finally { lock.close(); }
    // once it can be read, its entries win (the recorded folder holds none) and the record follows
    expect(start().choice.sqlitePath).toBe(db);
  });

  it('N3: with no record, nothing is recorded while a database is locked', () => {
    dbWith(legacyDbPath(stateRoot), ['l1']);
    const lock = new DatabaseSync(legacyDbPath(stateRoot));
    lock.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; INSERT OR REPLACE INTO metadata (key, value) VALUES ('lock', '1'); COMMIT;");
    try {
      const o = start();
      expect(o.recorded).toBe(false);
      expect(o.note).toMatch(/could not be read/);
      expect(fs.existsSync(catalogRecordFile(stateRoot, catalog))).toBe(false);
    } finally { lock.close(); }
  });

  // Round 3 (R3-1): replaces round 2's N4 rule. Holding the folder's ids and more does not make a database newer.
  it('R3-1: a JSON folder stays JSON even when data/index.db holds all its ids and more; the database is named', () => {
    dbWith(legacyDbPath(stateRoot), ['m1', 'm2', 'owner-added']);
    fileEntry(catalog, 'm1'); fileEntry(catalog, 'm2');
    const o = start();
    expect(o.choice.backend).toBe('json');
    expect(o.choice.warning).toContain(legacyDbPath(stateRoot));
    expect(o.choice.warning).toMatch(/1 entry not shown .*owner-added.*INDEX_SERVER_SQLITE_PATH/);
    expect(start().choice.backend).toBe('json');
  });

  it('N5: entries in three places: every place not shown is named with its count', () => {
    fileEntry(catalog, 'folder-one');
    dbWith(defaultCatalogDbPath(stateRoot, catalog), ['own-one']);
    dbWith(legacyDbPath(stateRoot), ['legacy-one', 'legacy-two']);
    const o = start();
    expect(o.choice.sqlitePath).toBe(defaultCatalogDbPath(stateRoot, catalog));
    expect(o.choice.warning).toContain(catalog);
    expect(o.choice.warning).toContain(legacyDbPath(stateRoot));
    expect(o.choice.warning).toMatch(/2 entries not shown/);
    // still there after a write to the shown database
    dbWith(defaultCatalogDbPath(stateRoot, catalog), ['written']);
    expect(start().choice.warning).toContain(legacyDbPath(stateRoot));
  });

  it('N7: a database stamped by a newer build is refused by every opener and left byte-for-byte', () => {
    const db = defaultCatalogDbPath(stateRoot, catalog);
    dbWith(db, ['n1']);
    const h = new DatabaseSync(db);
    h.exec("PRAGMA journal_mode=DELETE; UPDATE metadata SET value = '99' WHERE key = 'schema_version';");
    h.close();
    const bytes = fs.readFileSync(db);
    expect(() => new SqliteStore(db)).toThrow(/newer index-server .*schema 99.*nothing in it was changed/);
    expect(() => new SqliteStore(db, { readOnly: true })).toThrow(/newer index-server/);
    expect(() => new SqliteUsageStore(db)).toThrow(/newer index-server/);
    expect(fs.readFileSync(db).equals(bytes)).toBe(true);
    const c = dbUserIds(db);
    expect(c.state).toBe('unreadable');
    const o = start();
    expect(o.choice.sqlitePath).toBe(db);
    expect(o.choice.unusable).toMatch(/newer index-server/);
    expect(describeStorageBackend(o)).toMatch(/newer index-server/);
    expect(fs.readFileSync(db).equals(bytes)).toBe(true);
  });

  it('N7: the decision layer and the store agree on the schema version', () => {
    expect(CATALOG_SCHEMA_VERSION).toBe(Number(SCHEMA_VERSION));
  });

  it('N8: an array file or an empty history folder is not a catalog; one revision file is', () => {
    fs.mkdirSync(catalog, { recursive: true });
    fs.writeFileSync(path.join(catalog, 'strings.json'), JSON.stringify([{ id: 't1', body: 'x', lang: 'fr' }]));
    fs.mkdirSync(path.join(catalog, '.revisions', 'foo'), { recursive: true });
    expect(userJsonIds(catalog).size).toBe(0);
    fs.writeFileSync(path.join(catalog, '.revisions', 'foo', 'r1.json'), '{}');
    expect(userJsonIds(catalog).has('foo')).toBe(true);
  });

  it('N10: a reason nested by earlier builds is stored and shown bare', () => {
    fileEntry(catalog, 'x');
    record({ catalogDir: catalog, backend: 'json', reason: 'recorded 2026-12-17T21:46:05.000Z: recorded now: existing JSON catalog: x', decidedAt: '2026-12-17T21:46:05.000Z', version: 2 });
    const kept = start();
    expect(kept.choice.reason).toBe('recorded 2026-12-17T21:46:05.000Z: existing JSON catalog: x');
    record({ catalogDir: catalog, backend: 'sqlite', sqlitePath: path.join(tmp, 'gone', 'index.db'), reason: 'recorded 2026-12-17T21:46:05.000Z: recorded 2026-12-17T21:34:04.000Z: default for a new catalog: x', decidedAt: '2026-12-17T21:46:05.000Z', version: 2 });
    const o = start();
    expect(o.choice.reason).not.toMatch(/recorded .*recorded/);
    const stored = JSON.parse(fs.readFileSync(catalogRecordFile(stateRoot, catalog), 'utf8')).reason as string;
    expect(stored).not.toMatch(/^recorded/);
    resetStorageBackendChoiceCache();
    expect(resolveStorageBackend(inputs()).reason).toMatch(/^recorded \S+: existing JSON catalog/);
  });

  it('N11: the startup line says an unreadable record was moved aside', () => {
    record('{"catalogDir":');
    const o = start();
    expect(o.choice.reason).toMatch(/earlier record could not be read and was moved to .*unreadable-/);
  });

  it('R3-3: a corrupt own database is kept like a locked one: degraded, nothing recorded, never another database', () => {
    dbWith(legacyDbPath(stateRoot), ['sq-one', 'sq-two']);
    const db = defaultCatalogDbPath(stateRoot, catalog);
    fs.mkdirSync(path.dirname(db), { recursive: true });
    fs.writeFileSync(db, Buffer.alloc(8192, 0x5a));
    const o = start();
    expect(o.choice.sqlitePath).toBe(db);
    expect(o.choice.unusable).toMatch(/not a database/);
    expect(o.choice.warning).toContain(db);
    expect(o.recorded).toBe(false);
  });

  it('R3-L1: a recorded database that cannot be read while another is served reports degraded', () => {
    const db = path.join(tmp, 'elsewhere', 'index.db');
    fs.mkdirSync(path.dirname(db), { recursive: true });
    fs.writeFileSync(db, Buffer.alloc(8192, 0x5a));
    record({ catalogDir: catalog, backend: 'sqlite', sqlitePath: db, reason: 'x', decidedAt: '2026-11-01T00:00:00.000Z', version: 2 });
    const o = start({ env: 'sqlite', sqlitePathEnv: legacyDbPath(stateRoot) });
    expect(o.choice.sqlitePath).toBe(legacyDbPath(stateRoot));
    expect(o.choice.unusable).toMatch(/is served instead/);
  });

  it('R3-2: a folder copied back to its old name never shares a database with its renamed twin', () => {
    const cat1 = path.join(tmp, 'cat1'), cat2 = path.join(tmp, 'cat2');
    const s1 = start({ catalogDir: cat1 });
    fs.mkdirSync(cat1, { recursive: true });
    dbWith(s1.choice.sqlitePath, ['m1', 'm2']);
    start({ catalogDir: cat1 }); // writes the marker
    fs.renameSync(cat1, cat2);
    const moved = start({ catalogDir: cat2 });
    expect(moved.choice.sqlitePath).toBe(s1.choice.sqlitePath);
    fs.cpSync(cat2, cat1, { recursive: true });
    const back = start({ catalogDir: cat1 });
    expect(back.choice.sqlitePath).not.toBe(s1.choice.sqlitePath);
    expect(back.choice.warning).toContain(back.choice.sqlitePath);
    expect(back.choice.warning).toMatch(/copy of/);
    const twin = start({ catalogDir: cat2 });
    expect(twin.choice.sqlitePath).toBe(s1.choice.sqlitePath);
    expect(twin.choice.warning ?? '').not.toMatch(/copy of/);
    // stable at the next start of the copy
    expect(start({ catalogDir: cat1 }).choice.sqlitePath).toBe(back.choice.sqlitePath);
  });

  it('H: an explicit setting that serves another place than the last start names entries the last place lacks', () => {
    fileEntry(catalog, 'm1'); fileEntry(catalog, 'm2');
    expect(start().choice.backend).toBe('json'); // recorded json
    const explicitDb = path.join(tmp, 'explicit', 'custom.db');
    dbWith(explicitDb, ['m1', 'm2', 'm3']);
    const o = start({ env: 'sqlite', sqlitePathEnv: explicitDb });
    expect(o.choice.sqlitePath).toBe(explicitDb);
    expect(o.choice.warning).toContain(catalog);
    expect(o.choice.warning).toMatch(/1 entry here is not there \(e\.g\. m3\) \(perhaps removed there\)/);
    expect(o.choice.warning).toMatch(/Unset INDEX_SERVER_STORAGE_BACKEND and INDEX_SERVER_SQLITE_PATH/);
  });

  it('the explicit sqlite warning offers INDEX_SERVER_SQLITE_PATH for a new file', () => {
    dbWith(legacyDbPath(stateRoot), ['other']);
    fileEntry(catalog, 'mine');
    expect(start({ env: 'sqlite' }).choice.warning).toMatch(/INDEX_SERVER_SQLITE_PATH to a new file/);
  });

  it('NEW_CATALOG_BACKEND is the one switch for new catalogs, and it is sqlite', () => {
    expect(NEW_CATALOG_BACKEND).toBe('sqlite');
  });

  it('seed rows are never entries', () => {
    dbWith(legacyDbPath(stateRoot), [...CANONICAL_SEED_IDS]);
    const c = dbUserIds(legacyDbPath(stateRoot));
    expect(c.state === 'ok' && c.ids.size).toBe(0);
    expect(start({ env: 'sqlite' }).choice.sqlitePath).toBe(defaultCatalogDbPath(stateRoot, catalog));
  });
});
