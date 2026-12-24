/**
 * 1.50.0: with INDEX_SERVER_STORAGE_BACKEND unset, a NEW catalog gets SQLite and
 * an EXISTING JSON catalog stays on JSON, and the answer is recorded so every
 * later start gives the same one. One row per case in the design
 * (docs/configuration.md, "Storage backend"). Real code throughout: temp state
 * roots and catalogs on disk, no mocks except the node:sqlite probe result.
 *
 * "A new process" is simulated by resetStorageBackendChoiceCache(), which drops
 * the per-process memo; everything the next process would read is on disk.
 * Real concurrent processes: storageBackendDefault.processes.spec.ts.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  resolveStorageBackend, persistStorageBackendChoice, resetStorageBackendChoiceCache,
  _setSqliteProbeForTests, catalogRecordFile, defaultCatalogDbPath, legacyDbPath, describeStorageBackend,
  type StorageBackendInputs,
} from '../../../config/storageBackendChoice';
import { parseStorageConfig } from '../../../config/featureConfig';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig';

let tmp: string;
let stateRoot: string;
let catalog: string;
let sqlitePath: string;
const saved = { backend: process.env.INDEX_SERVER_STORAGE_BACKEND, dir: process.env.INDEX_SERVER_DIR, sqlite: process.env.INDEX_SERVER_SQLITE_PATH };

const inputs = (over: Partial<StorageBackendInputs> = {}): StorageBackendInputs =>
  ({ env: undefined, sqlitePathEnv: undefined, catalogDir: catalog, stateRoot, ...over });
const writeEntry = (dir: string, id: string, sub = ''): void => {
  fs.mkdirSync(path.join(dir, sub), { recursive: true });
  fs.writeFileSync(path.join(dir, sub, `${id}.json`), JSON.stringify({ id, title: id, body: `body of ${id}` }));
};
/** Start, record, and forget: what one server start leaves on disk. */
const start = (over: Partial<StorageBackendInputs> = {}, mutationEnabled = true) => {
  resetStorageBackendChoiceCache();
  return persistStorageBackendChoice(inputs(over), { mutationEnabled });
};
const nextStart = (over: Partial<StorageBackendInputs> = {}) => { resetStorageBackendChoiceCache(); return resolveStorageBackend(inputs(over)); };

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'backend-default-'));
  stateRoot = path.join(tmp, 'state');
  catalog = path.join(tmp, 'instructions');
  sqlitePath = legacyDbPath(stateRoot); // the shared pre-1.50 database
  fs.mkdirSync(path.join(stateRoot, 'data'), { recursive: true });
  resetStorageBackendChoiceCache();
});
afterEach(() => {
  resetStorageBackendChoiceCache();
  for (const [k, v] of [['INDEX_SERVER_STORAGE_BACKEND', saved.backend], ['INDEX_SERVER_DIR', saved.dir], ['INDEX_SERVER_SQLITE_PATH', saved.sqlite]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  reloadRuntimeConfig();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('parseStorageConfig with INDEX_SERVER_STORAGE_BACKEND unset', () => {
  it('gives SQLite to a new (empty) catalog and JSON to an existing one, and says why', () => {
    delete process.env.INDEX_SERVER_STORAGE_BACKEND;
    process.env.INDEX_SERVER_SQLITE_PATH = sqlitePath;
    process.env.INDEX_SERVER_DIR = catalog;
    fs.mkdirSync(catalog, { recursive: true });
    const fresh = parseStorageConfig();
    expect(fresh.backend).toBe('sqlite');
    expect(fresh.backendSource).toBe('detected');
    expect(fresh.backendReason).toMatch(/new catalog/);

    const existing = path.join(tmp, 'existing');
    writeEntry(existing, 'my-rule');
    process.env.INDEX_SERVER_DIR = existing;
    resetStorageBackendChoiceCache();
    const old = parseStorageConfig();
    expect(old.backend).toBe('json');
    expect(old.backendReason).toMatch(/existing JSON catalog/);
  });

  it('treats an empty variable as unset (docker compose passes ${VAR:-})', () => {
    process.env.INDEX_SERVER_STORAGE_BACKEND = '';
    process.env.INDEX_SERVER_SQLITE_PATH = sqlitePath;
    process.env.INDEX_SERVER_DIR = catalog;
    expect(parseStorageConfig().backend).toBe('sqlite');
  });
});

describe('storage backend default: one row per design case', () => {
  it('existing JSON catalog (active, archived-only, or history-only) stays on JSON and is recorded as JSON', () => {
    writeEntry(catalog, 'user-entry');
    const o = start();
    expect(o.choice.backend).toBe('json');
    expect(o.recorded).toBe(true);
    expect(JSON.parse(fs.readFileSync(catalogRecordFile(stateRoot, catalog), 'utf8')).backend).toBe('json');

    const archivedOnly = path.join(tmp, 'archived-only');
    writeEntry(archivedOnly, 'old', '.archive');
    expect(nextStart({ catalogDir: archivedOnly }).backend).toBe('json');

    const historyOnly = path.join(tmp, 'history-only');
    fs.mkdirSync(path.join(historyOnly, '.revisions', 'gone-id'), { recursive: true });
    // Round 3 (N8): an empty history folder is not an entry; one holding a revision file is.
    expect(nextStart({ catalogDir: historyOnly }).backend).toBe('sqlite');
    fs.writeFileSync(path.join(historyOnly, '.revisions', 'gone-id', 'r1.json'), '{}');
    expect(nextStart({ catalogDir: historyOnly }).backend).toBe('json');
  });

  it('a 1.42.4-shaped catalog (seeds plus a user entry, _manifest.json) stays on JSON', () => {
    writeEntry(catalog, '000-bootstrapper');
    writeEntry(catalog, '001-lifecycle-bootstrap');
    writeEntry(catalog, 'team-deploy-rule');
    fs.writeFileSync(path.join(catalog, '_manifest.json'), '{}');
    expect(start().choice.backend).toBe('json');
  });

  // Round 2: database claims are gone; every catalog has its own database on the default path.
  it('empty or missing catalog directory: SQLite, recorded, on its own database', () => {
    fs.mkdirSync(catalog);
    const empty = start();
    expect(empty.choice.backend).toBe('sqlite');
    expect(empty.recorded).toBe(true);
    expect(empty.choice.sqlitePath).toBe(defaultCatalogDbPath(stateRoot, catalog));

    const missing = path.join(tmp, 'never-created');
    const other = path.join(tmp, 'other-state');
    resetStorageBackendChoiceCache();
    expect(resolveStorageBackend({ env: undefined, sqlitePathEnv: undefined, catalogDir: missing, stateRoot: other }).backend).toBe('sqlite');
    expect(fs.existsSync(missing)).toBe(false); // deciding does not create the catalog
    // Round 4 (n6): the startup step does, to write the marker before a first-run folder can be moved.
    expect(start({ catalogDir: missing, stateRoot: other }).choice.backend).toBe('sqlite');
    expect(fs.existsSync(path.join(missing, '.index-server-catalog'))).toBe(true);
  });

  // Round 2: with entries in the database, a restored JSON file no longer flips it; the restored ids are named in a
  // warning. (With an EMPTY database the restored entries are shown instead: storageBackendRound2.spec.ts.)
  it('new SQLite install with entries does not flip to JSON when JSON files later appear (seeds, restore, import)', async () => {
    const first = start();
    expect(first.choice.backend).toBe('sqlite');
    const { SqliteStore } = await import('../../../services/storage/sqliteStore.js');
    fs.mkdirSync(path.dirname(first.choice.sqlitePath), { recursive: true });
    const st = new SqliteStore(first.choice.sqlitePath);
    st.write({ id: 'in-db', title: 't', body: 'b', priority: 50, audience: 'all', requirement: 'recommended', categories: [], sourceHash: '', schemaVersion: '1', createdAt: '', updatedAt: '' } as never);
    st.close();
    writeEntry(catalog, '000-bootstrapper');
    writeEntry(catalog, 'restored-from-backup');
    writeEntry(catalog, 'archived', '.archive');
    const later = nextStart();
    expect(later.backend).toBe('sqlite');
    expect(later.source).toBe('recorded');
    expect(later.warning).toMatch(/restored-from-backup/);
  });

  it('tried SQLite (variable set), then unset it: old DB plus current JSON files stays on JSON', () => {
    writeEntry(catalog, 'live-entry');
    // the explicit run: SQLite, never recorded, and it created a database
    const explicit = start({ env: 'sqlite' });
    expect(explicit.choice.backend).toBe('sqlite');
    expect(explicit.choice.source).toBe('env');
    expect(fs.existsSync(catalogRecordFile(stateRoot, catalog))).toBe(false);
    fs.mkdirSync(path.dirname(explicit.choice.sqlitePath), { recursive: true });
    fs.writeFileSync(explicit.choice.sqlitePath, 'stand-in for the database the explicit run created');
    // unset again: the database the explicit run created is this catalog's own, and it cannot be read, so it is kept
    // (degraded: reads from the folder, writes refused) rather than replaced (review round 3, R3-3)
    const unset = start();
    expect(unset.choice.sqlitePath).toBe(explicit.choice.sqlitePath);
    expect(unset.choice.unusable).toBeDefined();
    expect(nextStart().sqlitePath).toBe(explicit.choice.sqlitePath);
  });

  // Round 2 (owner): seed files are never evidence of a user's catalog. This row used to expect json.
  it('a catalog holding only seeded entries is a new catalog: SQLite', () => {
    for (const id of ['000-bootstrapper', '001-lifecycle-bootstrap', '002-content-model', '003-content-types']) writeEntry(catalog, id);
    const o = start();
    expect(o.choice.backend).toBe('sqlite');
    expect(o.choice.reason).toMatch(/holds no entries/);
  });

  // Round 2: rewritten. The old row relied on seeds flipping B's guess; seeds are no longer evidence. What it
  // protects is unchanged: a record another process wrote after this one looked is adopted, never overwritten.
  it('two processes deciding at once agree: a record written after this process looked wins and is not overwritten', () => {
    writeEntry(catalog, 'user-entry');
    resetStorageBackendChoiceCache();
    expect(resolveStorageBackend(inputs()).source).toBe('detected'); // B looked: no record yet
    const rec = catalogRecordFile(stateRoot, catalog);
    fs.mkdirSync(path.dirname(rec), { recursive: true });
    fs.writeFileSync(rec, JSON.stringify({ catalogDir: catalog, backend: 'json', reason: 'process A', decidedAt: 'A-time', version: 2 }));
    const b = persistStorageBackendChoice(inputs(), { mutationEnabled: true });
    expect(b.choice.source).toBe('recorded');
    expect(b.choice.reason).toMatch(/A-time/);
    expect(JSON.parse(fs.readFileSync(rec, 'utf8')).decidedAt).toBe('A-time');
  });

  // Round 2: this row expected the second catalog to get json (the default database was claimed). Each catalog now
  // has its own database file, so both get sqlite and never share.
  it('several servers on one state root with different catalogs: each gets its own database', () => {
    const a = path.join(tmp, 'project-a', 'instructions');
    const b = path.join(tmp, 'project-b', 'instructions');
    const oa = start({ catalogDir: a }), ob = start({ catalogDir: b });
    expect([oa.choice.backend, ob.choice.backend]).toEqual(['sqlite', 'sqlite']);
    expect(oa.choice.sqlitePath).not.toBe(ob.choice.sqlitePath);
    expect(nextStart({ catalogDir: a }).sqlitePath).toBe(oa.choice.sqlitePath);
    expect(nextStart({ catalogDir: b }).sqlitePath).toBe(ob.choice.sqlitePath);
  });

  // Round 2: an unreadable shared database is not adopted; the new catalog gets its own (this row expected json).
  // Round 3 (R3-3): an unreadable shared database is kept like a locked one (it may hold this user's entries), degraded.
  it('an unreadable shared pre-1.50 database is kept, degraded, never replaced by a new database', () => {
    fs.writeFileSync(sqlitePath, 'pre-1.50 explicit sqlite database');
    const o = start();
    expect(o.choice.backend).toBe('sqlite');
    expect(o.choice.sqlitePath).toBe(sqlitePath);
    expect(o.choice.unusable).toBeDefined();
    expect(o.recorded).toBe(false);
  });

  // Round 2 (owner: prefer the place that holds the user's entries): this row expected json with a WARN.
  it('1.42.4 explicit-SQLite user drops the variable (empty catalog, shared DB with entries): SQLite on that DB, naming it in the startup line', async () => {
    const { createStore } = await import('../../../services/storage/factory.js');
    const store = createStore('sqlite', catalog, sqlitePath);
    for (const id of ['kept-a', 'kept-b', 'kept-c']) {
      store.write({ id, title: id, body: `body ${id}`, priority: 50, audience: 'all', requirement: 'recommended', categories: [], sourceHash: '', schemaVersion: '1', createdAt: '', updatedAt: '' } as never);
    }
    store.close();
    const o = start();
    expect(o.choice.backend).toBe('sqlite');
    expect(o.choice.sqlitePath).toBe(sqlitePath);
    // Round 3: every entry is shown, so no warning (rule A); the startup line names the database.
    expect(o.choice.warning).toBeUndefined();
    expect(describeStorageBackend(o)).toContain(sqlitePath);
  });

  it('read-only run (MUTATION=0) writes nothing and the next writable start gives the same answer', () => {
    const ro = start({}, false);
    expect(ro.choice.backend).toBe('sqlite');
    expect(ro.recorded).toBe(false);
    expect(ro.note).toMatch(/MUTATION=0/);
    expect(fs.existsSync(path.join(stateRoot, 'data', 'storage-backend'))).toBe(false);
    expect(start().choice.backend).toBe('sqlite');

    const jsonCatalog = path.join(tmp, 'ro-json');
    writeEntry(jsonCatalog, 'e1');
    expect(start({ catalogDir: jsonCatalog }, false).choice.backend).toBe('json');
    expect(start({ catalogDir: jsonCatalog }).choice.backend).toBe('json');
  });

  it('a record that cannot be written does not fail the start, and the next start agrees', () => {
    fs.writeFileSync(path.join(stateRoot, 'data', 'storage-backend'), 'a file where the directory should be');
    const o = start();
    expect(o.recorded).toBe(false);
    expect(o.note).toMatch(/not recorded/);
    expect(o.choice.backend).toBe('sqlite');
    expect(start().choice.backend).toBe('sqlite');
    expect(describeStorageBackend(o)).toMatch(/^\[storage\] backend=sqlite db=\S+ \(.*not recorded/);
  });

  it('node:sqlite unavailable before a decision: JSON, recorded, with the reason', () => {
    resetStorageBackendChoiceCache();
    _setSqliteProbeForTests('node:sqlite is not usable on Node 0.0.0: test');
    const o = persistStorageBackendChoice(inputs(), { mutationEnabled: true });
    expect(o.choice.backend).toBe('json');
    expect(o.choice.reason).toMatch(/SQLite is unavailable/);
    expect(o.recorded).toBe(true);
  });

  it('node:sqlite unavailable AFTER the catalog started on SQLite: still SQLite, never a silent switch to JSON', () => {
    expect(start().choice.backend).toBe('sqlite');
    resetStorageBackendChoiceCache();
    _setSqliteProbeForTests('node:sqlite is not usable on Node 0.0.0: test');
    expect(resolveStorageBackend(inputs()).backend).toBe('sqlite');
  });

  it('an explicit variable always wins over the record and is never recorded', () => {
    expect(start().choice.backend).toBe('sqlite');
    const j = start({ env: 'json' });
    expect(j.choice.backend).toBe('json');
    expect(j.choice.source).toBe('env');
    expect(JSON.parse(fs.readFileSync(catalogRecordFile(stateRoot, catalog), 'utf8')).backend).toBe('sqlite');
    expect(start({ env: 'SQLite' }).choice.backend).toBe('sqlite');
  });
});
