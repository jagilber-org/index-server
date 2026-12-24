/**
 * Every combination of states a catalog's storage can be in, checked against
 * the rules the owner set for 1.50.0 (#867, review round 3). Used by
 * storageBackendMatrix.*.matrix.ts (npm run test:storage-matrix).
 *
 * The rules (docs/configuration.md, "Storage backend"):
 *  A. If the user has entries anywhere the server can see for this catalog,
 *     the server never serves a store that lacks some of them without a
 *     warning naming where they are, how many, and the setting that shows
 *     them; in the startup line and health_check, on every start, also after
 *     new writes. A place that cannot be read is named as such.
 *  B. An upgrade serves at least every entry 1.42.4 served with the same
 *     settings. 1.42.4's answer: INDEX_SERVER_STORAGE_BACKEND=sqlite gave
 *     INDEX_SERVER_SQLITE_PATH or <state>/data/index.db, anything else JSON.
 *     A user with entries in the shared data/index.db on SQLite stays on it
 *     (seed rows alone are not entries, rule E).
 *  C. A temporary problem (locked, corrupt, newer schema) never changes a
 *     recorded decision, and nothing is recorded while one exists.
 *  D. The same state gives the same answer at every start.
 *  E. Seed files and seed rows are never evidence of a user's catalog.
 *  F. An explicit setting always wins.
 *  G. (the owner's decision) An existing JSON catalog stays on JSON until the
 *     user switches: with the variable unset, a folder holding the user's
 *     entries is served as JSON unless 1.50 put this catalog on SQLite (a
 *     record says sqlite, or its own per-catalog database, which only 1.50
 *     creates, holds entries or cannot be read).
 *  H. The server never serves content older than what the previous version
 *     served, and never brings back an entry the user removed, without a
 *     warning naming the place it previously served. The previous version
 *     served the recorded place when a record can be read, 1.42.4's answer
 *     when there is no record, and is unknown when the record is unreadable
 *     or its place is gone (H is not checked then).
 *
 * Copies have an age. Folder states `stale` and `extra` hold copies older
 * than the database's (import leftovers after the database took over);
 * `staleNewer` and `extraNewer` hold copies newer than any database's (the
 * user went back to JSON, edited, and removed m3 from the folder).
 *
 * The expected results are computed here from the fixture, never from the
 * code under test: the harness knows which ids it put where. What the server
 * serves after a start is modelled on the real store: JSON serves the folder;
 * SQLite serves its database, which a missing or empty unmarked database
 * first fills from the folder (the one-time import, jsonImportOnce.ts), and
 * a database that cannot be used falls back to the folder (reads only).
 */
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import {
  persistStorageBackendChoice, resetStorageBackendChoiceCache, catalogRecordFile, defaultCatalogDbPath,
  legacyDbPath, CANONICAL_SEED_IDS, type StorageBackendInputs, type StorageBackendChoice,
} from '../../../config/storageBackendChoice';
import { SqliteStore } from '../../../services/storage/sqliteStore';

export const ENV_VALUES = ['unset', 'json', 'sqlite', 'invalid'] as const;
export const PATH_VALUES = ['unset', 'set'] as const;
export const FOLDER_VALUES = ['missing', 'seeds', 'user', 'stale', 'staleNewer', 'extra', 'extraNewer'] as const;
export const DB_VALUES = ['absent', 'empty', 'seeds', 'mine', 'other', 'both', 'locked', 'corrupt', 'newer'] as const;
export const RECORD_VALUES = ['none', 'json', 'sqliteOwn', 'sqliteShared', 'sqliteV1', 'unreadable', 'gone'] as const;

export type Env = typeof ENV_VALUES[number];
export type PathSetting = typeof PATH_VALUES[number];
export type Folder = typeof FOLDER_VALUES[number];
export type DbState = typeof DB_VALUES[number];
export type RecordState = typeof RECORD_VALUES[number];
/** `own` is this catalog's own database, or the INDEX_SERVER_SQLITE_PATH file when that is set. */
export interface State { env: Env; path: PathSetting; folder: Folder; own: DbState; shared: DbState; record: RecordState }

export const stateName = (s: State): string =>
  `env=${s.env} path=${s.path} folder=${s.folder} own=${s.own} shared=${s.shared} record=${s.record}`;

export function* allStates(envs: readonly Env[] = ENV_VALUES, paths: readonly PathSetting[] = PATH_VALUES): Generator<State> {
  for (const env of envs) for (const p of paths) for (const folder of FOLDER_VALUES)
    for (const own of DB_VALUES) for (const shared of DB_VALUES) for (const record of RECORD_VALUES)
      yield { env, path: p, folder, own, shared, record };
}

const SEEDS = new Set<string>(CANONICAL_SEED_IDS);
const M = ['m1', 'm2', 'm3'];
const FOLDER_IDS: Record<Folder, string[]> = { missing: [], seeds: [], user: ['u1', 'u2'], stale: ['m1', 'm2'], staleNewer: ['m1', 'm2'], extra: ['m1', 'm2', 'x1'], extraNewer: ['m1', 'm2', 'x1'] };
/** Age of the folder's copies: older (0) or newer (2) than every database copy (1). Entries written during the run are 3. */
const FOLDER_AGE: Record<Folder, number> = { missing: 0, seeds: 0, user: 0, stale: 0, staleNewer: 2, extra: 0, extraNewer: 2 };
/** Ids the user removed from the folder after the database last saw them (only where the folder is the newer side). */
const REMOVED: Record<Folder, string[]> = { missing: [], seeds: [], user: [], stale: [], staleNewer: ['m3'], extra: [], extraNewer: ['m3'] };
const dbIds = (place: 'own' | 'shared', st: DbState): string[] => {
  const mine = [...M, place === 'own' ? 'o-new' : 'l-new'];
  const other = place === 'own' ? ['q1', 'q2'] : ['k1', 'k2'];
  switch (st) {
    case 'mine': case 'locked': case 'newer': return mine;
    case 'other': return other;
    case 'both': return [...mine, ...other];
    default: return [];
  }
};
const unusable = (st: DbState): boolean => st === 'locked' || st === 'corrupt' || st === 'newer';

// ---------------------------------------------------------------- fixtures

let templates: string;
const tpl = (name: string): string => path.join(templates, `${name}.db`);

/** A copy's content and stamps by age: the body differs between ages, and updatedAt orders them (R4-1). */
const AT = ['2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'];
const bodyAt = (id: string, age: number): string => `body of ${id} at age ${age}`;
const hashOf = (body: string): string => crypto.createHash('sha256').update(body).digest('hex');
/** Rows at an age (database copies are 1; imported rows keep the folder's age; written rows are 3). */
function rawInsert(db: DatabaseSync, ids: string[], ageOf: (id: string) => number = () => 1): void {
  const ins = db.prepare('INSERT OR REPLACE INTO instructions (id, title, body, source_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)');
  for (const id of ids) { const age = ageOf(id); const b = bodyAt(id, age); ins.run(id, id, b, hashOf(b), AT[0], AT[age]); }
}
const setMeta = (db: DatabaseSync, key: string, value: string): void => {
  db.prepare('INSERT INTO metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
};

/** Template databases, written once with the real store's schema. */
export function buildTemplates(root: string): void {
  templates = path.join(root, 'templates');
  fs.mkdirSync(templates, { recursive: true });
  const make = (name: string, ids: string[], marked: boolean, schema?: string): void => {
    const p = tpl(name);
    new SqliteStore(p).close();
    const db = new DatabaseSync(p);
    try {
      db.exec('PRAGMA journal_mode=DELETE');
      rawInsert(db, ids);
      if (marked) setMeta(db, 'migrated_at', '2026-01-01T00:00:00.000Z');
      if (schema) setMeta(db, 'schema_version', schema);
    } finally { db.close(); }
  };
  make('empty', [], false);
  for (const place of ['own', 'shared'] as const) {
    for (const st of ['seeds', 'mine', 'other', 'both'] as const) make(`${place}-${st}`, [...CANONICAL_SEED_IDS, ...dbIds(place, st)], true);
    make(`${place}-newer`, [...CANONICAL_SEED_IDS, ...dbIds(place, 'newer')], true, '99');
  }
}

export interface Layout { tmp: string; stateRoot: string; catalog: string; own: string; shared: string; explicit: string; gone: string; recordFile: string }

const entryFile = (dir: string, id: string, age: number): void => {
  fs.mkdirSync(dir, { recursive: true });
  const body = bodyAt(id, age);
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, title: id, body, sourceHash: hashOf(body), createdAt: AT[0], updatedAt: AT[age] }));
};

/** Lay out one state on disk. Returns the layout and the locks to release. */
export function build(root: string, n: number, s: State): { lay: Layout; locks: DatabaseSync[] } {
  const tmp = path.join(root, `s${n}`);
  const stateRoot = path.join(tmp, 'state');
  const catalog = path.join(tmp, 'cat', 'instructions');
  fs.mkdirSync(path.join(stateRoot, 'data'), { recursive: true });
  const lay: Layout = {
    tmp, stateRoot, catalog,
    own: defaultCatalogDbPath(stateRoot, catalog),
    shared: legacyDbPath(stateRoot),
    explicit: path.join(tmp, 'explicit', 'custom.db'),
    gone: path.join(tmp, 'gone', 'index.db'),
    recordFile: catalogRecordFile(stateRoot, catalog),
  };
  if (s.folder !== 'missing') {
    fs.mkdirSync(catalog, { recursive: true });
    for (const id of CANONICAL_SEED_IDS) entryFile(catalog, id, 0);
    for (const id of FOLDER_IDS[s.folder]) entryFile(catalog, id, FOLDER_AGE[s.folder]);
  }
  const locks: DatabaseSync[] = [];
  const place = (file: string, which: 'own' | 'shared', st: DbState): void => {
    if (st === 'absent') return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (st === 'corrupt') { fs.writeFileSync(file, Buffer.alloc(8192, 0x5a)); return; }
    const src = st === 'empty' ? tpl('empty') : st === 'locked' ? tpl(`${which}-mine`) : tpl(`${which}-${st}`);
    fs.copyFileSync(src, file);
    if (st === 'locked') {
      const h = new DatabaseSync(file);
      h.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; INSERT OR REPLACE INTO metadata (key, value) VALUES ('lock_probe', '1'); COMMIT;");
      locks.push(h);
    }
  };
  place(s.path === 'set' ? lay.explicit : lay.own, 'own', s.own);
  place(lay.shared, 'shared', s.shared);
  const rec = (body: object | string): void => {
    fs.mkdirSync(path.dirname(lay.recordFile), { recursive: true });
    fs.writeFileSync(lay.recordFile, typeof body === 'string' ? body : JSON.stringify(body));
  };
  const base = { catalogDir: catalog, reason: 'fixture', decidedAt: '2026-01-01T00:00:00.000Z' };
  switch (s.record) {
    case 'json': rec({ ...base, backend: 'json', version: 2 }); break;
    case 'sqliteOwn': rec({ ...base, backend: 'sqlite', sqlitePath: lay.own, version: 2 }); break;
    case 'sqliteShared': rec({ ...base, backend: 'sqlite', sqlitePath: lay.shared, version: 2 }); break;
    case 'sqliteV1': rec({ catalogDir: catalog, backend: 'sqlite', reason: 'default for a new catalog', decidedAt: base.decidedAt, version: 1 }); break;
    case 'unreadable': rec('{"catalogDir":'); break;
    case 'gone': rec({ ...base, backend: 'sqlite', sqlitePath: lay.gone, version: 2 }); break;
    default: break;
  }
  return { lay, locks };
}

// ---------------------------------------------------------------- model of what is on disk

interface DbModel { file: string; label: 'own' | 'shared' | 'gone'; state: DbState; ids: Set<string>; ages: Map<string, number>; marked: boolean; rows: number }
interface Model { folder: Set<string>; folderAges: Map<string, number>; dbs: DbModel[] }

function initialModel(s: State, lay: Layout): Model {
  const db = (file: string, label: 'own' | 'shared', st: DbState): DbModel => ({
    file, label, state: st, ids: new Set(dbIds(label, st)), ages: new Map(dbIds(label, st).map(id => [id, 1])),
    marked: !['absent', 'empty', 'corrupt'].includes(st), rows: ['absent', 'empty', 'corrupt'].includes(st) ? 0 : CANONICAL_SEED_IDS.length + dbIds(label, st).length,
  });
  return {
    folder: new Set(FOLDER_IDS[s.folder]),
    folderAges: new Map(FOLDER_IDS[s.folder].map(id => [id, FOLDER_AGE[s.folder]])),
    dbs: [db(s.path === 'set' ? lay.explicit : lay.own, 'own', s.own), db(lay.shared, 'shared', s.shared),
      { file: lay.gone, label: 'gone', state: 'absent', ids: new Set(), ages: new Map(), marked: false, rows: 0 }],
  };
}

const norm = (p: string): string => path.resolve(p).toLowerCase();
const findDb = (m: Model, file: string): DbModel | undefined => m.dbs.find(d => norm(d.file) === norm(file));

/** The user ids served after a start chose `c`, applying what the real store does on open. Mutates the model and disk. */
function openAndServe(m: Model, c: StorageBackendChoice, lay: Layout): Map<string, number> {
  // seedBootstrap writes the seeds into the folder on either backend
  if (!fs.existsSync(lay.catalog) || !CANONICAL_SEED_IDS.every(id => fs.existsSync(path.join(lay.catalog, `${id}.json`)))) {
    for (const id of CANONICAL_SEED_IDS) entryFile(lay.catalog, id, 0);
  }
  if (c.backend === 'json') return new Map(m.folderAges);
  let d = findDb(m, c.sqlitePath);
  if (!d) {
    d = { file: c.sqlitePath, label: 'gone', state: 'absent', ids: new Set(), ages: new Map(), marked: false, rows: 0 };
    m.dbs.push(d);
  }
  if (unusable(d.state)) return new Map(m.folderAges); // reads fall back to the folder, writes refused
  if (d.state === 'absent') {
    fs.mkdirSync(path.dirname(d.file), { recursive: true });
    fs.copyFileSync(tpl('empty'), d.file);
    d.state = 'empty';
  }
  if (!d.marked) {
    const db = new DatabaseSync(d.file);
    try {
      if (d.rows === 0) {
        rawInsert(db, [...CANONICAL_SEED_IDS, ...m.folder], id => m.folderAges.get(id) ?? 0);
        for (const id of m.folder) { d.ids.add(id); d.ages.set(id, m.folderAges.get(id) ?? 0); }
        d.rows = CANONICAL_SEED_IDS.length + m.folder.size;
      }
      setMeta(db, 'migrated_at', '2026-02-01T00:00:00.000Z');
      d.marked = true;
    } finally { db.close(); }
  }
  return new Map(d.ages);
}

/** A new entry written by the user to wherever the server serves. */
function writeEntry(m: Model, c: StorageBackendChoice, lay: Layout, id: string): void {
  if (c.backend === 'json') { entryFile(lay.catalog, id, 3); m.folder.add(id); m.folderAges.set(id, 3); return; }
  const d = findDb(m, c.sqlitePath);
  if (!d || unusable(d.state)) return; // writes refused
  const db = new DatabaseSync(d.file);
  try { rawInsert(db, [id], () => 3); } finally { db.close(); }
  d.ids.add(id); d.ages.set(id, 3); d.rows++;
}

// ---------------------------------------------------------------- one state, three starts

/** `where`: json, or the database as a place name (own, shared, explicit, gone), so states can be compared. */
export interface Observed { backend: string; where: string; sqlitePath: string; warning?: string; served: string[] }
export interface Result { state: State; starts: Observed[]; violations: string[] }

const inputsFor = (s: State, lay: Layout): StorageBackendInputs => ({
  env: s.env === 'unset' ? undefined : s.env === 'invalid' ? 'sqlite3' : s.env,
  sqlitePathEnv: s.path === 'set' ? lay.explicit : undefined,
  catalogDir: lay.catalog, stateRoot: lay.stateRoot,
});

const placeName = (lay: Layout, file: string): string => {
  const f = norm(file);
  if (f === norm(lay.catalog)) return 'folder';
  for (const k of ['own', 'shared', 'explicit', 'gone'] as const) if (f === norm(lay[k])) return k;
  return `other:${path.relative(lay.tmp, file)}`;
};
/** The warning without the one-time notice of a switch (said at the start that switches, rule H). */
const lasting = (w: string | undefined): string => (w ?? '').replace(/The last start \([^)]*\) served .*? to go back to it\./, '').trim();
const readOr = (f: string): string | null => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };
const entriesRe = (n: number): RegExp => new RegExp(`(^|\\D)${n} entr(y|ies)\\b`);
const SETTING_RE = /INDEX_SERVER_[A-Z_]+|index_import/;

/**
 * Rule H: the place the previous version served, with its copies' ages and
 * the ids removed from it; null when unknown (record unreadable or gone) or
 * when it cannot be read.
 */
function previousPlace(s: State, lay: Layout, m0: Model): { file: string; ages: Map<string, number>; removed: Set<string> } | null {
  const folder = { file: lay.catalog, ages: m0.folderAges, removed: new Set(REMOVED[s.folder]) };
  const db = (d: DbModel) => (unusable(d.state) ? null : { file: d.file, ages: d.ages, removed: new Set<string>() });
  const own = m0.dbs[0], shared = m0.dbs[1];
  switch (s.record) {
    case 'json': return folder;
    case 'sqliteOwn': return db(own);
    case 'sqliteShared': case 'sqliteV1': return s.path === 'set' ? db(own) : db(shared);
    case 'none': {
      if (s.path === 'unset' && s.own !== 'absent') return null; // a per-catalog database exists only from 1.50: the last place is unknown
      if (s.env !== 'sqlite') return folder;
      const d = s.path === 'set' ? own : shared;
      if (unusable(d.state)) return null;
      return d.rows > 0 ? db(d) : folder;
    }
    default: return null;
  }
}

/** 1.42.4's answer for this state (rule B), as the user ids it served; null when B does not apply. */
function served142(s: State, m0: Model): Set<string> | null {
  if (s.record !== 'none') return null; // a 1.50 record: not an upgrade from 1.42.4
  if (s.path === 'unset' && s.own !== 'absent') return null; // a per-catalog database exists only from 1.50
  if (s.env !== 'sqlite') return new Set(m0.folder);
  const d = m0.dbs[s.path === 'set' ? 0 : 1];
  if (unusable(d.state)) return null; // 1.42.4 could not open it either
  return d.rows > 0 ? new Set(d.ids) : new Set(m0.folder);
}

export function runState(root: string, n: number, s: State): Result {
  const { lay, locks } = build(root, n, s);
  const v: string[] = [];
  const starts: Observed[] = [];
  try {
    const m = initialModel(s, lay);
    const m0: Model = { folder: new Set(m.folder), folderAges: new Map(m.folderAges), dbs: m.dbs.map(d => ({ ...d, ids: new Set(d.ids), ages: new Map(d.ages) })) };
    const recordBefore = readOr(lay.recordFile);
    const anyUnusable = unusable(s.own) || unusable(s.shared);
    const inp = inputsFor(s, lay);
    const start = (label: string): Observed => {
      resetStorageBackendChoiceCache();
      const o = persistStorageBackendChoice(inp, { mutationEnabled: true });
      const c = o.choice;
      const servedAges = openAndServe(m, c, lay);
      const served = new Set(servedAges.keys());
      if (label === '1') firstServed = servedAges;
      const obs: Observed = { backend: c.backend, where: c.backend === 'json' ? 'json' : placeName(lay, c.sqlitePath), sqlitePath: c.sqlitePath, warning: c.warning, served: [...served].sort() };
      // A: every visible user id is served, or its place is named with a count and a setting.
      const places: Array<{ file: string; ids: Set<string>; unusable: boolean; exists: boolean }> = [
        { file: lay.catalog, ids: m.folder, unusable: false, exists: m.folder.size > 0 },
        ...m.dbs.map(d => ({ file: d.file, ids: d.ids, unusable: unusable(d.state), exists: d.state !== 'absent' })),
      ];
      const w = c.warning ?? '';
      const wl = w.toLowerCase();
      for (const p of places) {
        const hidden = [...p.ids].filter(id => !SEEDS.has(id) && !served.has(id));
        const chosen = c.backend === 'sqlite' && norm(c.sqlitePath) === norm(p.file);
        if (p.unusable && p.exists && (hidden.length || chosen || p.ids.size === 0)) {
          if (!wl.includes(p.file.toLowerCase())) v.push(`A@${label}: unusable ${placeName(lay, p.file)} not named`);
          else if (!/could not be read|newer/i.test(w)) v.push(`A@${label}: unusable place named without saying it cannot be read`);
          continue;
        }
        if (!hidden.length) continue;
        if (!wl.includes(p.file.toLowerCase())) { v.push(`A@${label}: entries hidden in ${placeName(lay, p.file)} not named`); continue; }
        if (!entriesRe(hidden.length).test(w)) v.push(`A@${label}: count for ${placeName(lay, p.file)} not in warning`);
        if (!SETTING_RE.test(w)) v.push(`A@${label}: no setting named`);
      }
      // H (newer copies, every state, every start): a served id whose copy in another readable place is newer must be
      // named, with the place, the word "newer" and the count.
      const servedFile = c.backend === 'json' || unusable(findDb(m, c.sqlitePath)?.state ?? 'absent') ? lay.catalog : c.sqlitePath;
      const others: Array<{ file: string; ages: Map<string, number> }> = [
        ...(norm(servedFile) === norm(lay.catalog) ? [] : [{ file: lay.catalog, ages: m.folderAges }]),
        ...m.dbs.filter(d => !unusable(d.state) && d.state !== 'absent' && norm(d.file) !== norm(servedFile)).map(d => ({ file: d.file, ages: d.ages })),
      ];
      for (const o of others) {
        const newer = [...servedAges].filter(([id, age]) => !SEEDS.has(id) && (o.ages.get(id) ?? -1) > age).length;
        if (!newer) continue;
        if (!wl.includes(o.file.toLowerCase()) || !/newer/.test(w)) v.push(`H@${label}: newer copies in ${placeName(lay, o.file)} not named`);
        else if (!entriesRe(newer).test(w)) v.push(`H@${label}: count of newer copies in ${placeName(lay, o.file)} not in warning`);
      }
      return obs;
    };
    let firstServed = new Map<string, number>();
    const s1 = start('1');
    starts.push(s1);
    const s2 = start('2');
    starts.push(s2);
    writeEntry(m, { backend: s2.backend, sqlitePath: s2.sqlitePath } as StorageBackendChoice, lay, 'w-new');
    const s3 = start('3');
    starts.push(s3);
    // B
    const b = served142(s, m0);
    if (b) {
      const lost = [...b].filter(id => !SEEDS.has(id) && !s1.served.includes(id));
      if (lost.length) v.push(`B: 1.42.4 served ${lost.join(',')} which this start does not`);
      if (s.env === 'sqlite' && s.path === 'unset' && m0.dbs[1].ids.size > 0 && !unusable(s.shared) && norm(s1.sqlitePath) !== norm(lay.shared)) {
        v.push('B: an explicit-SQLite user of the shared data/index.db was moved off it');
      }
    }
    // G
    const ownEvidence = s.path === 'unset' && ['mine', 'other', 'both', 'locked', 'corrupt', 'newer'].includes(s.own);
    if (s.env === 'unset' && m0.folder.size > 0 && ['none', 'json', 'unreadable'].includes(s.record) && !ownEvidence && s1.backend !== 'json') {
      v.push(`G: an existing JSON catalog was moved to ${s1.where}`);
    }
    // H
    const prev = previousPlace(s, lay, m0);
    if (prev) {
      const older = [...firstServed].filter(([id, age]) => !SEEDS.has(id) && prev.ages.has(id) && age < prev.ages.get(id)!).map(([id]) => id);
      const back = [...firstServed.keys()].filter(id => !SEEDS.has(id) && !prev.ages.has(id) && prev.removed.has(id));
      const named = !!s1.warning && s1.warning.toLowerCase().includes(prev.file.toLowerCase());
      if ((older.length || back.length) && !named) {
        v.push(`H: ${older.length ? `older copies of ${older.join(',')}` : ''}${older.length && back.length ? ' and ' : ''}${back.length ? `removed ${back.join(',')} brought back` : ''} from ${s1.where}, without naming ${placeName(lay, prev.file)}`);
      }
    }
    // C
    if (anyUnusable) {
      if (readOr(lay.recordFile) !== recordBefore) v.push('C: the record changed while a database could not be read');
      const recPath = s.record === 'sqliteOwn' ? lay.own : s.record === 'sqliteShared' || s.record === 'sqliteV1' ? lay.shared : null;
      const recFile = recPath && s.path === 'set' ? lay.explicit : recPath;
      const recDb = recFile ? m0.dbs.find(d => norm(d.file) === norm(recFile)) : undefined;
      if (recDb && unusable(recDb.state) && (s.env === 'unset' || s.env === 'sqlite') && (s1.backend !== 'sqlite' || norm(s1.sqlitePath) !== norm(recFile!))) {
        v.push('C: the recorded database could not be read and the decision moved off it');
      }
    }
    // D
    const same = (a: Observed, b2: Observed): boolean => a.where === b2.where;
    if (!same(s1, s2)) v.push(`D: start 2 differs (${s1.where} -> ${s2.where})`);
    else if (!!lasting(s1.warning) !== !!lasting(s2.warning)) v.push('D: the warning comes and goes between starts');
    if (!same(s2, s3)) v.push(`D: a write moved the catalog (${s2.where} -> ${s3.where})`);
    // F
    if ((s.env === 'json' || s.env === 'invalid') && starts.some(o => o.backend !== 'json')) v.push(`F: env=${s.env} did not give json`);
    if (s.env === 'invalid' && !s1.warning) v.push('F: an invalid value gives no warning');
    if (s.env === 'sqlite' && starts.some(o => o.backend !== 'sqlite')) v.push('F: env=sqlite did not give sqlite');
    if (s.path === 'set' && starts.some(o => o.backend === 'sqlite' && norm(o.sqlitePath) !== norm(lay.explicit))) v.push('F: INDEX_SERVER_SQLITE_PATH not used');
  } catch (err) {
    v.push(`threw: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    for (const h of locks) { try { h.close(); } catch { /* closed */ } }
    resetStorageBackendChoiceCache();
  }
  return { state: s, starts, violations: v };
}

/** E: the seed-only twin of a state (folder, own or shared database) must get the same answer as the absent one. */
export function seedTwinViolations(results: Map<string, Result>): Array<{ state: string; violation: string }> {
  const out: Array<{ state: string; violation: string }> = [];
  for (const r of results.values()) {
    const twins: Array<[keyof State, string, string]> = [['folder', 'seeds', 'missing'], ['own', 'seeds', 'absent'], ['shared', 'seeds', 'absent']];
    for (const [k, seedVal, plainVal] of twins) {
      if (r.state[k] !== seedVal) continue;
      // A record naming that database makes its absence a different state (a record whose place is gone), not a seed twin.
      if (k === 'shared' && ['sqliteShared', 'sqliteV1'].includes(r.state.record)) continue;
      if (k === 'own' && r.state.record === 'sqliteOwn' && r.state.path === 'unset') continue;
      const twin = results.get(stateName({ ...r.state, [k]: plainVal }));
      if (!twin || !r.starts[0] || !twin.starts[0]) continue;
      const a = r.starts[0], b = twin.starts[0];
      if (a.where !== b.where) {
        out.push({ state: stateName(r.state), violation: `E: seeds in ${k} change the answer (${a.where} vs ${b.where})` });
      }
    }
  }
  return out;
}

export function newRoot(tag: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `backend-matrix-${tag}-`));
}

/**
 * Run every state for one value of INDEX_SERVER_STORAGE_BACKEND. Returns one
 * line per failing state, and per seed-twin (rule E) failure. MATRIX_LIMIT=<n>
 * runs only the first n states (a quick look, never in CI); MATRIX_OUT=<file>
 * writes the failing states as JSON.
 */
export async function runShard(env: Env, pathSetting?: PathSetting): Promise<{ states: number; failing: string[]; e: string[] }> {
  const root = newRoot(`${env}-${pathSetting ?? 'all'}`);
  const limit = Number(process.env.MATRIX_LIMIT) || 0;
  const results = new Map<string, Result>();
  const failing: string[] = [];
  try {
    buildTemplates(root);
    let n = 0;
    for (const s of allStates([env], pathSetting ? [pathSetting] : PATH_VALUES)) {
      const r = runState(root, n, s);
      try { fs.rmSync(path.join(root, `s${n}`), { recursive: true, force: true }); } catch { /* removed with the root */ }
      n++;
      results.set(stateName(s), r);
      if (r.violations.length) failing.push(`${stateName(s)}: ${r.violations.join('; ')}`);
      if (limit && n >= limit) break;
      // Yield now and then: a worker that never returns to its event loop misses vitest's RPC heartbeat
      // ("Timeout calling onTaskUpdate") on a minutes-long shard.
      if (n % 50 === 0) await new Promise(resolve => setImmediate(resolve));
    }
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows may hold a closed DB briefly */ }
  }
  const e = seedTwinViolations(results).map(x => `${x.state}: ${x.violation}`);
  if (process.env.MATRIX_OUT) {
    fs.writeFileSync(process.env.MATRIX_OUT.replace(/(\.json)?$/, `.${env}${pathSetting ? `.${pathSetting}` : ''}.json`), JSON.stringify({
      states: results.size, failing: failing.length, e,
      rows: [...results.values()].filter(r => r.violations.length).map(r => ({ state: stateName(r.state), violations: r.violations, starts: r.starts })),
    }, null, 1));
  }
  return { states: results.size, failing, e };
}
