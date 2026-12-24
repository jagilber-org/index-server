/**
 * Review round 2 (reports/review-sqlite-default.md): the server must never show
 * an empty or different catalog while the user's entries exist where it can
 * see them, unless it says so (startup line + health_check warning). Seed files
 * are never evidence of a user's catalog. Each catalog on the default path gets
 * its own database file, so no catalog can land in another's database.
 *
 * Real code, real files: SQLite databases are written with the real store.
 * "Next start" = resetStorageBackendChoiceCache(); all state is on disk.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  resolveStorageBackend, persistStorageBackendChoice, resetStorageBackendChoiceCache,
  catalogRecordFile, defaultCatalogDbPath, legacyDbPath, describeStorageBackend,
  CANONICAL_SEED_IDS, type StorageBackendInputs,
} from '../../../config/storageBackendChoice';
import { defaultInstructionsDir, resetDefaultInstructionsDirCache } from '../../../config/pathResolution';
import { SqliteStore } from '../../../services/storage/sqliteStore';
import { _getCanonicalSeeds } from '../../../services/seedBootstrap';

let tmp: string;
let stateRoot: string;
let catalog: string;

const inputs = (over: Partial<StorageBackendInputs> = {}): StorageBackendInputs =>
  ({ env: undefined, sqlitePathEnv: undefined, catalogDir: catalog, stateRoot, ...over });
const fileEntry = (dir: string, id: string, sub = ''): void => {
  fs.mkdirSync(path.join(dir, sub), { recursive: true });
  fs.writeFileSync(path.join(dir, sub, `${id}.json`), JSON.stringify({ id, title: id, body: `body of ${id}` }));
};
const seeds = (dir: string): void => { for (const id of CANONICAL_SEED_IDS) fileEntry(dir, id); };
const dbWith = (dbPath: string, ids: string[]): void => {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const s = new SqliteStore(dbPath);
  for (const id of ids) {
    s.write({ id, title: id, body: `db body ${id}`, priority: 50, audience: 'all', requirement: 'recommended', categories: [], sourceHash: '', schemaVersion: '1', createdAt: '', updatedAt: '' } as never);
  }
  s.close();
};
const start = (over: Partial<StorageBackendInputs> = {}, mutationEnabled = true) => {
  resetStorageBackendChoiceCache();
  return persistStorageBackendChoice(inputs(over), { mutationEnabled });
};
const next = (over: Partial<StorageBackendInputs> = {}) => { resetStorageBackendChoiceCache(); return resolveStorageBackend(inputs(over)); };

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'backend-r2-'));
  stateRoot = path.join(tmp, 'state');
  catalog = path.join(stateRoot, 'instructions');
  fs.mkdirSync(path.join(stateRoot, 'data'), { recursive: true });
  resetStorageBackendChoiceCache();
  resetDefaultInstructionsDirCache();
});
afterEach(() => {
  resetStorageBackendChoiceCache();
  resetDefaultInstructionsDirCache();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows may hold a closed DB briefly */ }
});

describe('seed files are never evidence', () => {
  it('the canonical seed id list matches what seedBootstrap writes', () => {
    expect([...CANONICAL_SEED_IDS].sort()).toEqual(_getCanonicalSeeds().map(s => s.id).sort());
  });

  it('a folder holding only seeds is a new catalog (sqlite)', () => {
    seeds(catalog);
    expect(start().choice.backend).toBe('sqlite');
  });
});

describe('F1: a SQLite catalog never turns into an empty JSON catalog', () => {
  const sqliteCatalog = () => {
    const first = start();
    expect(first.choice.backend).toBe('sqlite');
    seeds(catalog); // the server seeds the folder after deciding
    dbWith(first.choice.sqlitePath, ['new-sq', 'mine-1']);
    return first.choice.sqlitePath;
  };

  it('record deleted (the documented reset): still sqlite, same database', () => {
    const db = sqliteCatalog();
    fs.rmSync(path.join(stateRoot, 'data', 'storage-backend'), { recursive: true, force: true });
    const o = start();
    expect(o.choice.backend).toBe('sqlite');
    expect(o.choice.sqlitePath).toBe(db);
    expect(o.choice.warning).toBeUndefined();
  });

  it('record truncated to 0 bytes: sqlite, and the record is repaired (the torn one is kept aside)', () => {
    sqliteCatalog();
    const rec = catalogRecordFile(stateRoot, catalog);
    fs.writeFileSync(rec, '');
    const o = start();
    expect(o.choice.backend).toBe('sqlite');
    expect(o.recorded).toBe(true);
    expect(JSON.parse(fs.readFileSync(rec, 'utf8')).backend).toBe('sqlite');
    expect(fs.readdirSync(path.dirname(rec)).some(f => f.includes('.unreadable-'))).toBe(true);
  });

  it('state folder copied to another path: the default catalog keeps its database', () => {
    sqliteCatalog();
    const moved = path.join(tmp, 'other-user', 'state');
    fs.cpSync(stateRoot, moved, { recursive: true });
    const o = start({ stateRoot: moved, catalogDir: path.join(moved, 'instructions') });
    expect(o.choice.backend).toBe('sqlite');
    expect(o.choice.sqlitePath).toBe(defaultCatalogDbPath(moved, path.join(moved, 'instructions')));
    expect(o.choice.sqlitePath.startsWith(moved)).toBe(true);
  });

  it('1.42.4 started once in the project folder (seed-only <cwd>/instructions) does not take over the catalog', () => {
    const project = path.join(tmp, 'project');
    seeds(path.join(project, 'instructions'));
    expect(defaultInstructionsDir(project, stateRoot).dir).toBe(path.join(stateRoot, 'instructions'));
  });

  it('an unrelated *.json in <cwd>/instructions is not a catalog', () => {
    const project = path.join(tmp, 'project2');
    fs.mkdirSync(path.join(project, 'instructions'), { recursive: true });
    fs.writeFileSync(path.join(project, 'instructions', 'settings.json'), JSON.stringify({ name: 'unrelated tool config' }));
    expect(defaultInstructionsDir(project, stateRoot).dir).toBe(path.join(stateRoot, 'instructions'));
  });

  it('a real <cwd>/instructions catalog is used, and a warning names the state-root catalog that also holds entries', () => {
    sqliteCatalog();
    const project = path.join(tmp, 'project3');
    fileEntry(path.join(project, 'instructions'), 'team-rule');
    const d = defaultInstructionsDir(project, stateRoot);
    expect(d.dir).toBe(path.join(project, 'instructions'));
    expect(d.note).toMatch(/2 entr/);
    expect(d.note).toContain(path.join(stateRoot, 'instructions'));
  });
});

describe('F2: switching JSON -> SQLite never lands in another catalog\'s database', () => {
  it('each catalog on the default path has its own database file', () => {
    const a = path.join(tmp, 'A', 'instructions');
    expect(defaultCatalogDbPath(stateRoot, a)).not.toBe(defaultCatalogDbPath(stateRoot, catalog));
    expect(defaultCatalogDbPath(stateRoot, catalog)).not.toBe(legacyDbPath(stateRoot));
  });

  it('A (JSON, alpha-one) set to sqlite after B filled its own database: A gets an empty database of its own (so it imports), not B\'s', () => {
    const b = start(); seeds(catalog); dbWith(b.choice.sqlitePath, ['b-entry']);
    const a = path.join(tmp, 'A', 'instructions');
    fileEntry(a, 'alpha-one'); seeds(a);
    const o = start({ env: 'sqlite', catalogDir: a });
    expect(o.choice.backend).toBe('sqlite');
    expect(o.choice.sqlitePath).not.toBe(b.choice.sqlitePath);
    expect(fs.existsSync(o.choice.sqlitePath)).toBe(false);
  });

  // Round 3: a 1.50 JSON catalog (it has a json record) switched to sqlite gets its own database, which imports it.
  it('switching a recorded JSON catalog to sqlite: its own database, never the shared one; the shared one is named', () => {
    dbWith(legacyDbPath(stateRoot), ['other-catalog-entry']);
    const a = path.join(tmp, 'A', 'instructions');
    fileEntry(a, 'alpha-one');
    expect(start({ catalogDir: a }).choice.backend).toBe('json');
    const o = start({ env: 'sqlite', catalogDir: a });
    expect(o.choice.sqlitePath).toBe(defaultCatalogDbPath(stateRoot, a));
    expect(o.choice.warning).toContain(legacyDbPath(stateRoot));
  });

  // Round 3 (rule B): with no 1.50 record, an explicit sqlite is what 1.42.4 did: the shared data/index.db.
  // The folder's entries it lacks are named, with the settings that show them.
  it('explicit sqlite with no record: the shared database (as 1.42.4), the folder entries it lacks named', () => {
    dbWith(legacyDbPath(stateRoot), ['other-catalog-entry']);
    const a = path.join(tmp, 'A', 'instructions');
    fileEntry(a, 'alpha-one');
    const o = start({ env: 'sqlite', catalogDir: a });
    expect(o.choice.sqlitePath).toBe(legacyDbPath(stateRoot));
    expect(o.choice.warning).toContain(a);
    expect(o.choice.warning).toMatch(/1 entry not in/);
    expect(o.choice.warning).toMatch(/index_import/);
  });

  it('a 1.4x explicit-sqlite user keeps the shared legacy database (it holds this catalog\'s entries)', () => {
    dbWith(legacyDbPath(stateRoot), ['sq-one', 'sq-two']);
    const a = path.join(tmp, 'A', 'instructions');
    fileEntry(a, 'sq-one'); seeds(a); // the original JSON files that were imported
    expect(start({ env: 'sqlite', catalogDir: a }).choice.sqlitePath).toBe(legacyDbPath(stateRoot));
  });
});

describe('F3: a 1.42.x SQLite user who removes the variable', () => {
  // Round 3: nothing is hidden, so no warning (rule A); the reason names the database.
  it('seed-only folder + legacy database with entries: sqlite on that database, and the reason says so', () => {
    seeds(catalog);
    dbWith(legacyDbPath(stateRoot), ['sq-one', 'sq-two']);
    const o = start();
    expect(o.choice.backend).toBe('sqlite');
    expect(o.choice.sqlitePath).toBe(legacyDbPath(stateRoot));
    expect(o.choice.warning).toBeUndefined();
    expect(o.choice.reason).toContain(legacyDbPath(stateRoot));
    expect(next().sqlitePath).toBe(legacyDbPath(stateRoot));
  });

  it('JSON folder with user entries + legacy database with entries: json (the legacy default), with a warning naming the database', () => {
    fileEntry(catalog, 'live');
    dbWith(legacyDbPath(stateRoot), ['sq-one']);
    const o = start();
    expect(o.choice.backend).toBe('json');
    expect(o.choice.warning).toContain(legacyDbPath(stateRoot));
    expect(o.choice.warning).toMatch(/INDEX_SERVER_STORAGE_BACKEND=sqlite/);
  });
});

describe('both places hold entries / the recorded place is empty', () => {
  it('recorded sqlite, folder holds ids the database lacks: sqlite (last used), with a warning', () => {
    const o1 = start(); dbWith(o1.choice.sqlitePath, ['in-db']);
    fileEntry(catalog, 'only-in-folder');
    const o = start();
    expect(o.choice.backend).toBe('sqlite');
    expect(o.choice.warning).toMatch(/1 entry not in/);
  });

  // Round 3: nothing is hidden, so no warning; the reason says the record was not followed.
  it('recorded sqlite but the database is gone, folder holds user entries: json, decided again', () => {
    const o1 = start();
    fileEntry(catalog, 'restored');
    expect(fs.existsSync(o1.choice.sqlitePath)).toBe(false);
    const o = start();
    expect(o.choice.backend).toBe('json');
    expect(o.choice.warning).toBeUndefined();
    expect(o.choice.reason).toMatch(/was sqlite/);
  });

  it('recorded json, folder empty, this catalog\'s database holds entries: sqlite, and the record follows', () => {
    fileEntry(catalog, 'x');
    expect(start().choice.backend).toBe('json');
    fs.rmSync(path.join(catalog, 'x.json'));
    dbWith(defaultCatalogDbPath(stateRoot, catalog), ['db-only']);
    const o = start();
    expect(o.choice.backend).toBe('sqlite');
    expect(o.choice.warning).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(catalogRecordFile(stateRoot, catalog), 'utf8')).backend).toBe('sqlite');
  });

  it('an empty catalog says so when other catalog databases on this machine hold entries', () => {
    const other = path.join(tmp, 'B', 'instructions');
    dbWith(defaultCatalogDbPath(stateRoot, other), ['b1', 'b2']);
    fs.mkdirSync(path.dirname(defaultCatalogDbPath(stateRoot, other)), { recursive: true });
    fs.writeFileSync(path.join(path.dirname(defaultCatalogDbPath(stateRoot, other)), 'catalog.json'), JSON.stringify({ catalogDir: other }));
    const o = start();
    expect(o.choice.backend).toBe('sqlite');
    expect(o.choice.warning).toMatch(/2 entries/);
    expect(o.choice.warning).toContain(other);
  });
});

describe('round 2 end-to-end findings', () => {
  it('F2 follow-up: a catalog switched to sqlite whose folder will be imported is not called empty', () => {
    const other = path.join(tmp, 'B', 'instructions');
    dbWith(defaultCatalogDbPath(stateRoot, other), ['b-entry']);
    const a = path.join(tmp, 'A', 'instructions');
    fileEntry(a, 'alpha-one');
    const o = start({ env: 'sqlite', catalogDir: a });
    expect(o.choice.warning ?? '').not.toMatch(/holds no entries/);
  });

  it('bootstrap gating files are not user entries', () => {
    fs.mkdirSync(catalog, { recursive: true });
    fs.writeFileSync(path.join(catalog, 'bootstrap.confirmed.json'), JSON.stringify({ id: 'x', body: 'looks like an entry' }));
    const o = start();
    expect(o.choice.backend).toBe('sqlite');
    expect(o.choice.reason).toMatch(/holds no entries/);
  });
});

describe('corrupt or unreadable things', () => {
  it('a corrupt database file with an empty folder: sqlite (the store reports it), with a warning that it could not be read', () => {
    const db = defaultCatalogDbPath(stateRoot, catalog);
    fs.mkdirSync(path.dirname(db), { recursive: true });
    fs.writeFileSync(db, 'this is not a sqlite database');
    const o = start();
    expect(o.choice.backend).toBe('sqlite');
    expect(o.choice.warning).toMatch(/could not be read/);
  });

  // Round 3 (R3-3): a corrupt database is treated like a locked one: kept, degraded, nothing recorded.
  it('a corrupt own database with user JSON entries: kept and degraded, with a warning', () => {
    const db = defaultCatalogDbPath(stateRoot, catalog);
    fs.mkdirSync(path.dirname(db), { recursive: true });
    fs.writeFileSync(db, 'garbage');
    fileEntry(catalog, 'live');
    const o = start();
    expect(o.choice.sqlitePath).toBe(db);
    expect(o.choice.unusable).toBeDefined();
    expect(o.choice.warning).toContain(db);
    expect(o.recorded).toBe(false);
  });

  it('a record folder that cannot be written: no failure, not recorded, and the next start agrees', () => {
    fs.writeFileSync(path.join(stateRoot, 'data', 'storage-backend'), 'a file, not a folder');
    const o = start();
    expect(o.recorded).toBe(false);
    expect(o.note).toMatch(/not recorded/);
    expect(start().choice.backend).toBe(o.choice.backend);
  });

  it('read-only first start writes nothing and gives the same answer as the next writable start', () => {
    const ro = start({}, false);
    expect(fs.existsSync(path.join(stateRoot, 'data', 'storage-backend'))).toBe(false);
    expect(start().choice).toMatchObject({ backend: ro.choice.backend, sqlitePath: ro.choice.sqlitePath });
  });
});

describe('explicit values (L1, L2, L3)', () => {
  it('L1: json set on a catalog whose database holds entries while the folder has none: a warning', () => {
    const o1 = start(); dbWith(o1.choice.sqlitePath, ['db-entry']);
    const o = start({ env: 'json' });
    expect(o.choice.backend).toBe('json');
    expect(o.choice.warning).toMatch(/1 entr/);
  });

  it('L2: an invalid value is json with a warning, not sqlite and not silent', () => {
    const o = start({ env: 'sqlite3' });
    expect(o.choice.backend).toBe('json');
    expect(o.choice.warning).toMatch(/sqlite3/);
  });

  it('L3: a value set by INDEX_SERVER_PROFILE=experimental says so', () => {
    expect(start({ env: 'sqlite', envFromProfile: 'experimental' }).choice.reason).toMatch(/INDEX_SERVER_PROFILE=experimental/);
  });

  it('an explicit sqlite on a catalog recorded on sqlite keeps the recorded database', () => {
    const o1 = start(); dbWith(o1.choice.sqlitePath, ['e']);
    expect(start({ env: 'sqlite' }).choice.sqlitePath).toBe(o1.choice.sqlitePath);
  });

  it('INDEX_SERVER_SQLITE_PATH always wins for the database path, whatever the backend variable says', () => {
    const p = path.join(tmp, 'mine.db');
    for (const env of [undefined, 'sqlite', 'json', 'bogus']) expect(start({ sqlitePathEnv: p, env }).choice.sqlitePath).toBe(p);
  });
});

describe('F5, L4, F7 survivors', () => {
  it('L4: after the start that writes the record, the answer reads as recorded', () => {
    const o = start();
    expect(o.choice.source).toBe('recorded');
    expect(resolveStorageBackend(inputs()).source).toBe('recorded');
    expect(describeStorageBackend(o)).toMatch(/recorded in/);
  });

  it('memo: a running process does not flip when the folder changes', () => {
    expect(resolveStorageBackend(inputs()).backend).toBe('sqlite');
    fileEntry(catalog, 'appeared');
    expect(resolveStorageBackend(inputs()).backend).toBe('sqlite');
  });

  it.runIf(process.platform === 'win32')('win32: the same folder in another letter case keys the same record and database', () => { // SKIP_OK: Windows-only, paths are case-sensitive elsewhere
    const o = start();
    const upper = catalog.toUpperCase();
    expect(catalogRecordFile(stateRoot, upper)).toBe(catalogRecordFile(stateRoot, catalog));
    expect(start({ catalogDir: upper }).choice.source).toBe('recorded');
    expect(start({ catalogDir: upper }).choice.sqlitePath.toLowerCase()).toBe(o.choice.sqlitePath.toLowerCase());
  });
});
