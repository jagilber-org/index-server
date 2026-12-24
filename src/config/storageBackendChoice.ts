/**
 * Which storage backend, and which SQLite database, a catalog uses (1.50.0).
 *
 * SQLite is the default for new catalogs only. An existing JSON catalog stays
 * on JSON until the user switches. Upgrading never moves, hides or loses
 * anyone's entries. The rules, in the order they apply (docs/configuration.md,
 * "Storage backend"):
 *
 *  1. INDEX_SERVER_STORAGE_BACKEND wins (an invalid value means json, with a
 *     warning); INDEX_SERVER_SQLITE_PATH, when set, is the database. Neither
 *     is ever recorded.
 *  2. Otherwise an earlier start's record (`data/storage-backend/catalog-
 *     <hash>.json`) says where this catalog was: it is kept while that place
 *     holds entries, while nothing anywhere holds any, or while any database
 *     cannot be read (a temporary problem never changes a decision).
 *  3. Without a usable record, the entries decide, first match:
 *     this catalog's own database (`data/catalogs/...`) holds entries or
 *     cannot be read: it (only 1.50 creates one);
 *     the folder holds entries: json (an existing JSON catalog stays JSON,
 *     whatever any database holds; review round 3, R3-1);
 *     an explicit sqlite switching a recorded JSON catalog: its own database,
 *     which imports the folder;
 *     the shared `data/index.db` holds entries: it (1.4x's explicit-SQLite
 *     database; a user on it stays on it);
 *     otherwise a new catalog: NEW_CATALOG_BACKEND (json if node:sqlite is
 *     unusable).
 *  4. Whatever was chosen, any entry the server can see for this catalog that
 *     is not served is named in `warning` (where, how many, which setting
 *     shows it), on every start, until it is resolved. A database that cannot
 *     be read is named too.
 *
 * A database that cannot be read (locked, busy, corrupt, a newer schema) is
 * treated as holding entries: it is kept as the choice, reads fall back to
 * the folder, writes are refused, health_check says degraded. Two folders
 * never share a per-catalog database: a copy of a folder that still exists
 * gets its own. Seed files and seed rows are never entries. Nothing is
 * recorded while a database cannot be read. Reading (resolveStorageBackend) writes nothing;
 * the server records once at startup (persistStorageBackendChoice), before
 * seeding. Every case is checked by storageBackendMatrix.*.spec.ts.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { DIR } from './dirConstants';
import { realpathNearest } from './pathResolution';
import {
  userJsonIds, dbUserIds, entries, sqliteUnavailableReason, _setSqliteProbeForTests as setProbe,
  CANONICAL_SEED_IDS, folderStamps, newerThan, type DbContents, type EntryStamp,
} from './catalogEvidence';

export { CANONICAL_SEED_IDS, sqliteUnavailableReason };

export type StorageBackendName = 'json' | 'sqlite';
/** `env`: the variable decided. `recorded`: a record says so. `detected`: decided from disk at this start, not recorded. */
export type StorageBackendSource = 'env' | 'recorded' | 'detected';

export interface StorageBackendChoice {
  backend: StorageBackendName;
  source: StorageBackendSource;
  /** One sentence for logs, health_check and the dashboard. */
  reason: string;
  /** Where this catalog's decision is (or would be) recorded. */
  recordFile: string;
  /** The SQLite database this catalog uses (or would use if switched to sqlite). */
  sqlitePath: string;
  /** Set when the user should know something: logged as WARN, shown in health_check. */
  warning?: string;
  /** The reason without any "recorded ..." prefix: what a record stores. */
  basis?: string;
  /** Why this decision must not be recorded now (a database that cannot be read). */
  holdRecord?: string;
  /** Set when the chosen database cannot be used: why (health_check reports degraded). */
  unusable?: string;
}

export interface StorageBackendInputs {
  /** Raw INDEX_SERVER_STORAGE_BACKEND (undefined or blank = unset). */
  env: string | undefined;
  /** Raw INDEX_SERVER_SQLITE_PATH (undefined or blank = unset). */
  sqlitePathEnv: string | undefined;
  catalogDir: string;
  stateRoot: string;
  /** Set when `env` was filled in by INDEX_SERVER_PROFILE (its name). */
  envFromProfile?: string;
}

interface CatalogRecord { catalogDir: string; backend: StorageBackendName; sqlitePath?: string; reason: string; decidedAt: string; version: number }
/**
 * What a start actually served, explicit settings included: `catalog-<hash>.served.json` beside the record. It is
 * not a decision and never becomes one (an explicit choice must not turn into a default); it only tells the next
 * start which place the user last saw (review round 4, R4-1).
 */
export interface LastServed { catalogDir: string; backend: StorageBackendName; sqlitePath?: string; at: string }
export function lastServedFile(recordFile: string): string { return recordFile.replace(/\.json$/, '.served.json'); }
function readLastServed(file: string): LastServed | null {
  try {
    const r = JSON.parse(fs.readFileSync(file, 'utf8')) as LastServed;
    return r && (r.backend === 'json' || (r.backend === 'sqlite' && typeof r.sqlitePath === 'string')) ? r : null;
  } catch { return null; }
}

const RECORD_VERSION = 2;
/** A file and a database row written within this many ms of each other are the same write (an import, an export). */
const STAMP_SLACK_MS = 2000;

/**
 * The backend a brand-new catalog gets when nothing is set: the owner's
 * decision for 1.50.0, SQLite for new installs only. This is the one place
 * that decides it; set it to 'json' and SQLite becomes opt-in, with nothing
 * else changing (existing catalogs follow their entries either way).
 */
export const NEW_CATALOG_BACKEND: StorageBackendName = 'sqlite';
export const STORAGE_CHOICE_DIR = path.join(DIR.DATA, 'storage-backend');

const fold = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
const canonical = (p: string): string => fold(realpathNearest(p));
const hash = (p: string): string => crypto.createHash('sha256').update(canonical(p), 'utf8').digest('hex').slice(0, 16);

export function storageChoiceDir(stateRoot: string): string { return path.join(stateRoot, STORAGE_CHOICE_DIR); }
export function catalogRecordFile(stateRoot: string, catalogDir: string): string {
  return path.join(storageChoiceDir(stateRoot), `catalog-${hash(catalogDir)}.json`);
}
/** The shared database an explicit INDEX_SERVER_STORAGE_BACKEND=sqlite used before 1.50. */
export function legacyDbPath(stateRoot: string): string { return path.join(stateRoot, DIR.DATA_SQLITE); }
/** This catalog's own database on the default path. */
export function defaultCatalogDbPath(stateRoot: string, catalogDir: string): string {
  const isStateCatalog = canonical(catalogDir) === canonical(path.join(stateRoot, DIR.INSTRUCTIONS));
  return path.join(stateRoot, DIR.DATA_CATALOGS, isStateCatalog ? 'default' : hash(catalogDir), 'index.db');
}

/**
 * The file in a catalog folder that names its own database's directory under
 * `data/catalogs/` (`{ "db": "<dir>" }`), so a moved or renamed folder still
 * finds its database (storage review round 2, N6). No `.json` extension: the
 * JSON loader of 1.42.x and later never reads it.
 */
export const CATALOG_MARKER = '.index-server-catalog';

interface OwnDb { db: string; movedFrom?: string; copiedFrom?: { owner: string; db: string } }

/** The catalog folder a per-catalog database belongs to (its `catalog.json`), or null when unknown. */
function ownerOf(stateRoot: string, dbFile: string): string | null {
  const dir = path.dirname(dbFile);
  if (!sameFile(path.dirname(dir), path.join(stateRoot, DIR.DATA_CATALOGS))) return null;
  const named = path.basename(dir) === 'default' ? path.join(stateRoot, DIR.INSTRUCTIONS) : sidecarCatalog(dir);
  // A folder that adopted this database after its own folder was moved away owns it, until the sidecar names it (R4-3).
  if (named && !fs.existsSync(named)) return readClaim(path.join(dir, `adopted-${hash(named)}.json`)) ?? named;
  return named;
}
/** The other, still existing catalog folder a per-catalog database belongs to; null when it is this folder's, nobody's, or its folder is gone. */
function ownedElsewhere(stateRoot: string, catalogDir: string, dbFile: string): string | null {
  const owner = ownerOf(stateRoot, dbFile);
  return owner && !sameFile(owner, catalogDir) && fs.existsSync(owner) ? owner : null;
}

/**
 * This catalog's own database. Candidates: the database the folder's marker
 * names, then the path-keyed one. A candidate is this folder's when its
 * `catalog.json` names this folder (or nothing); it is followed when it names
 * a folder that is gone (the folder was moved or renamed); it is never used
 * when it names another folder that still exists (this folder is a copy, or
 * the original was restored next to its renamed twin; review round 3, R3-2).
 * A copy gets a database of its own: the path-keyed one if free, else the
 * first free `<dir>-<n>`, which its marker then names.
 */
export function resolveOwnDb(stateRoot: string, catalogDir: string): OwnDb {
  const root = path.join(stateRoot, DIR.DATA_CATALOGS);
  const O = defaultCatalogDbPath(stateRoot, catalogDir);
  const candidates: string[] = [];
  try {
    const dir = (JSON.parse(fs.readFileSync(path.join(catalogDir, CATALOG_MARKER), 'utf8')) as { db?: unknown }).db;
    if (typeof dir === 'string' && /^(default|[0-9a-f]{16})(-\d+)?$/.test(dir)) candidates.push(path.join(root, dir, 'index.db'));
  } catch { /* no marker */ }
  if (!candidates.some(c => sameFile(c, O))) candidates.push(O);
  let copiedFrom: OwnDb['copiedFrom'];
  for (const db of candidates) {
    if (!fs.existsSync(db)) continue;
    const owner = ownerOf(stateRoot, db);
    if (!owner || sameFile(owner, catalogDir)) return { db };
    if (!fs.existsSync(owner)) return { db, movedFrom: owner };
    copiedFrom ??= { owner, db };
  }
  if (!copiedFrom) return { db: O };
  const base = path.basename(path.dirname(O));
  for (let n = 1; ; n++) {
    const db = n === 1 ? O : path.join(root, `${base}-${n}`, 'index.db');
    const owner = ownerOf(stateRoot, db);
    if (!fs.existsSync(path.dirname(db)) || (owner !== null && sameFile(owner, catalogDir)) || (!fs.existsSync(db) && owner === null)) return { db, copiedFrom };
  }
}

/** Per entry file: [size, mtimeMs, updatedAt, sourceHash], as last read. */
type StampCache = Record<string, [number, number, string, string]>;
/** The stamp cache beside the record: lets a start skip reading entry files that did not change (R4-1). */
export function stampCacheFile(recordFile: string): string { return recordFile.replace(/\.json$/, '.stamps.json'); }
function readStampCache(file: string): StampCache {
  try { const c = JSON.parse(fs.readFileSync(file, 'utf8')) as StampCache; return c && typeof c === 'object' ? c : {}; } catch { return {}; }
}
/** Stamps a decision read from files, waiting for the startup step to write them (deciding writes nothing). */
const pendingStamps = new Map<string, StampCache>();

/** A reason as stored, without the prefixes earlier builds nested into it (review round 2, N10). */
const bareReason = (r: string): string => r.replace(/^(?:(?:recorded \S+(?: by another process)?|recorded now(?: \([^)]*\))?|record unreadable, decided again): )+/, '');

function readRecord(file: string): { record: CatalogRecord | null; unreadable: boolean } {
  if (!fs.existsSync(file)) return { record: null, unreadable: false };
  try {
    const r = JSON.parse(fs.readFileSync(file, 'utf8')) as CatalogRecord;
    if (r && (r.backend === 'json' || r.backend === 'sqlite')) return { record: { ...r, reason: bareReason(String(r.reason ?? '')) }, unreadable: false };
  } catch { /* fall through */ }
  return { record: null, unreadable: true };
}

const resolveAbs = (raw: string, stateRoot: string): string => (path.isAbsolute(raw) ? raw : path.resolve(stateRoot, raw));
const sameFile = (a: string, b: string): boolean => canonical(a) === canonical(b);
const examples = (ids: string[]): string => (ids.length ? ` (e.g. ${ids.slice(0, 5).join(', ')}${ids.length > 5 ? ', …' : ''})` : '');
/** A file that is not a SQLite database at all: it holds nothing this build can show, now or later. */
/**
 * May hold entries: it does, or it exists and cannot be read (locked, busy,
 * corrupt, a newer schema), so it is treated as holding them, kept as the
 * choice, and nothing is recorded until it can be read (rule C; a corrupt
 * file is treated like a locked one, review round 3, R3-3).
 */
const holds = (c: DbContents): boolean => c.state === 'unreadable' || (c.state === 'ok' && c.ids.size > 0);
/** True when opening this database on sqlite fills it from the folder first (the one-time import). */
const importsFolder = (c: DbContents): boolean => c.state === 'missing' || (c.state === 'ok' && c.rows === 0 && !c.marked);

/** Everything the decision reads, read once. */
class Disk {
  private readonly dbs = new Map<string, { file: string; c: DbContents }>();
  readonly folder: Set<string>;
  readonly own: OwnDb;
  constructor(readonly inp: StorageBackendInputs) { this.folder = userJsonIds(inp.catalogDir); this.own = resolveOwnDb(inp.stateRoot, inp.catalogDir); }
  db(file: string): DbContents {
    const key = canonical(file);
    let hit = this.dbs.get(key);
    if (!hit) { hit = { file, c: dbUserIds(file) }; this.dbs.set(key, hit); }
    return hit.c;
  }
  /** User ids served on `backend` at `db`: the folder on json, an unusable database's fallback, or an empty database's import. */
  served(backend: StorageBackendName, db: string): Set<string> {
    if (backend === 'json') return this.folder;
    const c = this.db(db);
    return c.state === 'ok' && !importsFolder(c) ? c.ids : this.folder;
  }
  private readonly stampCache = new Map<string, EntryStamp | null>();
  private readonly times = new Map<string, { mtimeMs: number; size: number }>();
  private saved: StampCache | undefined;
  /** Stamps read from files at this decision, for the stamp cache the startup step writes. */
  readonly fresh: StampCache = {};
  private savedCache(): StampCache {
    this.saved ??= readStampCache(stampCacheFile(catalogRecordFile(this.inp.stateRoot, this.inp.catalogDir)));
    return this.saved;
  }
  /**
   * Stamps of these active entry files, each read at most once: from the stamp cache when the file's size and
   * modification time are unchanged since it was read, otherwise from the file (review round 4, R4-1: reading
   * 20,000 files costs seconds on Windows).
   */
  folderStamps(ids: string[]): Map<string, EntryStamp> {
    const missing = ids.filter(id => !this.stampCache.has(id));
    if (missing.length) {
      this.fileTimes(missing);
      const cache = this.savedCache();
      const read: string[] = [];
      for (const id of missing) {
        const ft = this.times.get(id), c = cache[id];
        if (ft && c && c[0] === ft.size && c[1] === ft.mtimeMs) this.stampCache.set(id, { updatedAt: c[2], sourceHash: c[3] });
        else read.push(id);
      }
      const got = folderStamps(this.inp.catalogDir, read);
      for (const id of read) {
        const st = got.get(id) ?? null, ft = this.times.get(id);
        this.stampCache.set(id, st);
        if (st && ft) this.fresh[id] = [ft.size, ft.mtimeMs, st.updatedAt, st.sourceHash];
      }
    }
    const out = new Map<string, EntryStamp>();
    for (const id of ids) { const st = this.stampCache.get(id); if (st) out.set(id, st); }
    return out;
  }
  /** Modification times (ms) of these active entry files. */
  fileTimes(ids: string[]): Map<string, number> {
    const out = new Map<string, number>();
    for (const id of ids) {
      let t = this.times.get(id);
      if (!t) {
        try { const st = fs.statSync(path.join(this.inp.catalogDir, `${id}.json`)); t = { mtimeMs: st.mtimeMs, size: st.size }; this.times.set(id, t); } catch { continue; }
      }
      out.set(id, t.mtimeMs);
    }
    return out;
  }
  /** The databases read so far that could not be read. */
  unreadable(): string[] {
    return [...this.dbs.values()].filter(d => d.c.state === 'unreadable').map(d => d.file);
  }
}

interface Pick { backend: StorageBackendName; db: string; basis: string; recorded?: boolean }

/** Rules 1-3: which backend and database. Reads only. */
function pick(inp: StorageBackendInputs, disk: Disk, rec: CatalogRecord | null, explicit: StorageBackendName | undefined): Pick {
  const S = inp.sqlitePathEnv ? resolveAbs(inp.sqlitePathEnv, inp.stateRoot) : undefined;
  const O = disk.own.db;
  const L = legacyDbPath(inp.stateRoot);
  const own = S ?? O;
  const by = inp.envFromProfile ? ` (set by INDEX_SERVER_PROFILE=${inp.envFromProfile})` : '';
  const set = explicit ? `INDEX_SERVER_STORAGE_BACKEND=${explicit}${by}; ` : '';
  const F = disk.folder;
  if (explicit === 'json') return { backend: 'json', db: own, basis: `INDEX_SERVER_STORAGE_BACKEND=json${by}` };

  // 2. The record. A version-1 record (no path, an unreleased 1.50 build) meant data/index.db (review round 2, N1).
  // A record naming a per-catalog database that another existing folder owns (this folder is a copy) is not followed (R3-2).
  const recShared = rec?.backend === 'sqlite' && !S && rec.sqlitePath ? ownedElsewhere(inp.stateRoot, inp.catalogDir, rec.sqlitePath) : null;
  if (rec && !recShared && (!explicit || explicit === rec.backend)) {
    const db = rec.backend === 'sqlite' ? S ?? rec.sqlitePath ?? L : own;
    const c = rec.backend === 'sqlite' ? disk.db(db) : null;
    const servesEntries = c ? holds(c) || (c.state === 'ok' && importsFolder(c) && F.size > 0) : F.size > 0;
    const anyEntries = F.size > 0 || holds(disk.db(own)) || (!S && holds(disk.db(L)));
    const gone = c?.state === 'missing' && !sameFile(db, own);
    if (servesEntries || (!anyEntries && !gone) || disk.unreadable().length) return { backend: rec.backend, db, basis: rec.reason, recorded: true };
  }
  // 3. The entries decide.
  if (!S && holds(disk.db(O))) {
    return { backend: 'sqlite', db: O, basis: `${set}this catalog's database ${O} holds entries${disk.own.movedFrom ? ` (the folder was moved from ${disk.own.movedFrom})` : ''}` };
  }
  const shared = S ?? L;
  const sharedC = disk.db(shared);
  // An existing JSON catalog stays on JSON until the user switches (the owner's decision, rule G). A database holding
  // the same ids and more is no proof it is newer: 1.42.4 left one behind for any user who tried SQLite once (R3-1).
  if (explicit !== 'sqlite' && F.size > 0) return { backend: 'json', db: own, basis: `existing JSON catalog: ${inp.catalogDir} holds ${entries(F.size)}` };
  if (explicit === 'sqlite' && !S && rec?.backend === 'json' && F.size > 0) {
    return { backend: 'sqlite', db: O, basis: `${set}a database of this catalog's own, so the JSON catalog ${inp.catalogDir} is imported` };
  }
  if (holds(sharedC)) {
    return { backend: 'sqlite', db: shared, basis: S ? `${set}INDEX_SERVER_SQLITE_PATH=${S}` : `${set}the shared database ${L} (INDEX_SERVER_STORAGE_BACKEND=sqlite before 1.50) holds entries` };
  }
  if (S && explicit) return { backend: 'sqlite', db: S, basis: `${set}INDEX_SERVER_SQLITE_PATH=${S}` };
  if (!explicit) {
    if (NEW_CATALOG_BACKEND === 'json') return { backend: 'json', db: own, basis: `new catalog: ${inp.catalogDir} holds no entries (JSON is the default for a new catalog)` };
    const unavailable = sqliteUnavailableReason();
    if (unavailable) return { backend: 'json', db: own, basis: `new catalog, but SQLite is unavailable (${unavailable})` };
  }
  return { backend: 'sqlite', db: own, basis: `${set}${explicit ? 'a new database for this catalog' : `default for a new catalog: ${inp.catalogDir} holds no entries`}` };
}

/** `catalog.json` next to a per-catalog database names its catalog. */
function sidecarCatalog(dbDir: string): string | null {
  try { return (JSON.parse(fs.readFileSync(path.join(dbDir, 'catalog.json'), 'utf8')) as { catalogDir?: string }).catalogDir ?? null; } catch { return null; }
}

/**
 * Rule 4: every entry this catalog could show that the chosen place does not,
 * and every database that cannot be read, in one warning. Per-catalog
 * databases whose catalog folder is gone (a renamed or moved catalog, review
 * round 2, N6) are named on every start; other catalogs' databases only while
 * this catalog shows nothing.
 */
function warningFor(inp: StorageBackendInputs, disk: Disk, p: Pick, explicitInvalid: string | undefined, recDb: string | undefined, explicitSqlite = false, prevServed?: LastServed, explicitSet = false): string | undefined {
  const S = inp.sqlitePathEnv ? resolveAbs(inp.sqlitePathEnv, inp.stateRoot) : undefined;
  const O = disk.own.db;
  const L = legacyDbPath(inp.stateRoot);
  const served = disk.served(p.backend, p.db);
  const parts: string[] = [];
  const copied = disk.own.copiedFrom;
  if (copied) {
    parts.push(`This folder is a copy of ${copied.owner}, which still exists, so it does not share that catalog's database ${copied.db}; `
      + (p.backend === 'sqlite' ? `it uses ${p.db}.` : 'it is served from its JSON files.'));
  }
  // The place the last start served (rule H). When this start serves another one, the entries served here that the
  // other place does not hold may be entries the user removed there: said once, at the start that switches.
  if (prevServed) {
    const prevFile = prevServed.backend === 'json' ? inp.catalogDir : prevServed.sqlitePath!;
    const prevC = prevServed.backend === 'json' ? null : disk.db(prevFile);
    const prevIds = prevServed.backend === 'json' ? disk.folder : prevC && prevC.state === 'ok' ? prevC.ids : null;
    const nowFile = p.backend === 'json' ? inp.catalogDir : p.db;
    if (prevIds && prevIds.size && !sameFile(prevFile, nowFile)) {
      const onlyNow = [...served].filter(id => !prevIds.has(id)).sort();
      if (onlyNow.length) {
        parts.push(`The last start (${prevServed.at}) served ${prevFile}; ${nowFile} is served now, and ${entries(onlyNow.length)} here ${onlyNow.length === 1 ? 'is' : 'are'} not there${examples(onlyNow)} (perhaps removed there). `
          + `${explicitSet ? `Unset INDEX_SERVER_STORAGE_BACKEND${S ? ' and INDEX_SERVER_SQLITE_PATH' : ''} to go back to it.` : `Set INDEX_SERVER_STORAGE_BACKEND=${prevServed.backend}${prevServed.backend === 'sqlite' ? ` with INDEX_SERVER_SQLITE_PATH=${prevFile}` : ''} to go back to it.`}`);
      }
    }
  }
  if (explicitInvalid) parts.push(`INDEX_SERVER_STORAGE_BACKEND=${explicitInvalid} is not a valid value (json or sqlite); using json.`);
  const notShown = (ids: Set<string>): string[] => [...ids].filter(id => !served.has(id)).sort();
  const show = (db: string): string => `INDEX_SERVER_STORAGE_BACKEND=sqlite with INDEX_SERVER_SQLITE_PATH=${db} shows them`;
  const chosenC = p.backend === 'sqlite' ? disk.db(p.db) : null;
  if (chosenC?.state === 'unreadable') {
    // Matches what catalog preparation does (health_check.catalog): a read-only fallback while the folder holds
    // entries, otherwise no catalog until the database is repaired.
    parts.push(disk.folder.size
      ? `This catalog's database ${p.db} could not be read (${chosenC.error}). Reads fall back to the JSON files in ${inp.catalogDir}, which may be stale, and writes are refused until it can be read.`
      : `This catalog's database ${p.db} could not be read (${chosenC.error}), and ${inp.catalogDir} holds no entries to fall back to: the catalog cannot be read, and writes are refused, until the database is repaired, restored from a backup, or replaced.`);
  }
  if (p.backend === 'sqlite') {
    const lost = notShown(disk.folder);
    const fresh = explicitSqlite && !S ? `, or set INDEX_SERVER_SQLITE_PATH to a new file to import this folder into a database of its own` : '';
    if (lost.length) parts.push(`${inp.catalogDir} holds ${entries(lost.length)} not in ${p.db}${examples(lost)}, not shown: INDEX_SERVER_STORAGE_BACKEND=json shows them, and index_import brings them into this database${fresh}.`);
  }
  const seen = new Set<string>(p.backend === 'sqlite' ? [canonical(p.db)] : []);
  const candidates = [S, O, L, recDb, copied?.db].filter((x): x is string => !!x);
  for (const db of candidates) {
    const key = canonical(db);
    if (seen.has(key)) continue;
    seen.add(key);
    const c = disk.db(db);
    if (c.state === 'missing') continue;
    if (c.state === 'unreadable') { parts.push(`The database ${db} could not be read (${c.error}); entries it holds are not shown.`); continue; }
    const lost = notShown(c.ids);
    if (lost.length) parts.push(`${db} holds ${entries(lost.length)} not shown${examples(lost)}: ${show(db)}.`);
  }
  // Newer copies not shown (rule H, review round 4 R4-1): an id served here whose copy in another place holds
  // different content (sourceHash) and was written later (updatedAt). Reading 20,000 entry files costs seconds on
  // Windows. When a database is served, a file can hold a newer copy only if it was modified after the row's
  // updatedAt (a file is never modified before its content was written), so only those are read. When the folder is
  // served, every file shared with a database is compared, through the stamp cache.
  // An empty database is filled from the folder at this start (the one-time import): its content is the folder's.
  const folderServed = p.backend === 'json' || chosenC?.state === 'unreadable' || (!!chosenC && importsFolder(chosenC));
  const servedDb = folderServed ? null : disk.db(p.db);
  const servedDbStamps = servedDb?.state === 'ok' ? servedDb.meta : null;
  const freshOthers: Array<{ db: string; how: string }> = [];
  for (const db of [S, O, L, recDb, copied?.db]) {
    if (!db || (!folderServed && sameFile(db, p.db)) || freshOthers.some(o => sameFile(o.db, db))) continue;
    freshOthers.push({ db, how: show(db) });
  }
  const report = (place: string, newer: string[], how: string): void => {
    if (newer.length) parts.push(`${place} holds newer copies of ${entries(newer.length)} than the ones served${examples(newer.sort())}: ${how}.`);
  };
  if (servedDbStamps) {
    // Served from a database: the folder's copies, then the other databases'.
    const overlap = [...served].filter(id => disk.folder.has(id));
    const times = disk.fileTimes(overlap);
    const maybe = overlap.filter(id => (times.get(id) ?? 0) > (Date.parse(servedDbStamps.get(id)?.updatedAt ?? '') || 0) + STAMP_SLACK_MS);
    const st = disk.folderStamps(maybe);
    report(inp.catalogDir, maybe.filter(id => newerThan(st.get(id), servedDbStamps.get(id))), 'INDEX_SERVER_STORAGE_BACKEND=json shows them, and index_import brings them into this database');
    for (const o of freshOthers) {
      const oc = disk.db(o.db);
      if (oc.state !== 'ok') continue;
      report(o.db, [...served].filter(id => newerThan(oc.meta.get(id), servedDbStamps.get(id))), o.how);
    }
  } else if (folderServed) {
    // Served from the folder: the databases' copies.
    for (const o of freshOthers) {
      const oc = disk.db(o.db);
      if (oc.state !== 'ok') continue;
      const overlap = [...served].filter(id => oc.meta.has(id));
      if (!overlap.length) continue;
      // A file's modification time is no bound on its content's age here (a copy or a checkout makes an old file look
      // new), so every shared file is compared; the stamp cache keeps that to files that changed since.
      const st = disk.folderStamps(overlap);
      report(o.db, overlap.filter(id => newerThan(oc.meta.get(id), st.get(id))), o.how);
    }
  }
  // Per-catalog databases of other catalogs.
  const root = path.join(inp.stateRoot, DIR.DATA_CATALOGS);
  let dirs: string[] = [];
  try { dirs = fs.readdirSync(root); } catch { /* none */ }
  const others: string[] = [];
  for (const d of dirs) {
    const db = path.join(root, d, 'index.db');
    if (seen.has(canonical(db)) || !fs.existsSync(db)) continue;
    const owner = d === 'default' ? path.join(inp.stateRoot, DIR.INSTRUCTIONS) : sidecarCatalog(path.join(root, d));
    const orphan = !owner || !fs.existsSync(owner);
    if (!orphan && served.size > 0) continue;
    const c = disk.db(db);
    const lost = c.state === 'ok' ? notShown(c.ids) : [];
    if (!lost.length) continue;
    if (orphan) parts.push(`${db} holds ${entries(lost.length)} not shown${examples(lost)}, of a catalog whose folder ${owner ?? '(unknown)'} no longer exists (moved or renamed?): ${show(db)}.`);
    else others.push(`${db} (${entries(lost.length)}, catalog ${owner})`);
  }
  if (others.length) parts.push(`This catalog (${inp.catalogDir}) holds no entries, but other catalogs on this machine do: ${others.join('; ')}. INDEX_SERVER_DIR or INDEX_SERVER_SQLITE_PATH chooses one of them.`);
  return parts.length ? parts.join(' ') : undefined;
}

const memo = new Map<string, StorageBackendChoice>();
/** The record each memoized decision read (its decidedAt, or null): a different one at persist time is another process's. */
const seenRecord = new Map<string, string | null>();
/** This catalog's own database as each memoized decision saw it: a different one at persist time makes that decision stale (R4-3). */
const seenOwn = new Map<string, string>();
const memoKey = (i: StorageBackendInputs): string => [i.env ?? '', i.sqlitePathEnv ?? '', i.envFromProfile ?? '', canonical(i.catalogDir), i.stateRoot].join('\u0000');

/** The decision for `inp` with `rec` as the record. Reads only. */
function decide(inp: StorageBackendInputs, recordFile: string, rec: CatalogRecord | null, recUnreadable: boolean): StorageBackendChoice {
  const raw = (inp.env ?? '').trim().toLowerCase();
  const invalid = raw && raw !== 'json' && raw !== 'sqlite' ? (inp.env ?? '').trim() : undefined;
  const explicit: StorageBackendName | undefined = invalid ? 'json' : (raw || undefined) as StorageBackendName | undefined;
  const disk = new Disk(inp);
  const recDb = rec?.backend === 'sqlite' ? rec.sqlitePath ?? legacyDbPath(inp.stateRoot) : undefined;
  // Every database this catalog could use is read first, so one that cannot be read holds the record (rule C).
  for (const db of [inp.sqlitePathEnv ? resolveAbs(inp.sqlitePathEnv, inp.stateRoot) : undefined, disk.own.db, legacyDbPath(inp.stateRoot), recDb]) if (db) disk.db(db);
  const p = invalid ? { backend: 'json' as const, db: inp.sqlitePathEnv ? resolveAbs(inp.sqlitePathEnv, inp.stateRoot) : disk.own.db, basis: `INDEX_SERVER_STORAGE_BACKEND=${invalid}${inp.envFromProfile ? ` (set by INDEX_SERVER_PROFILE=${inp.envFromProfile})` : ''} is not json or sqlite; using json` }
    : pick(inp, disk, rec, explicit);
  const last = readLastServed(lastServedFile(recordFile));
  const prevServed: LastServed | undefined = last ?? (rec ? { catalogDir: inp.catalogDir, backend: rec.backend, ...(rec.backend === 'sqlite' ? { sqlitePath: rec.sqlitePath ?? legacyDbPath(inp.stateRoot) } : {}), at: rec.decidedAt } : undefined);
  const warning = warningFor(inp, disk, p, invalid, recDb, explicit === 'sqlite', prevServed, !!explicit);
  if (Object.keys(disk.fresh).length) pendingStamps.set(memoKey(inp), disk.fresh);
  seenOwn.set(memoKey(inp), disk.own.db);
  const blocked = disk.unreadable();
  const chosen = p.backend === 'sqlite' ? disk.db(p.db) : null;
  // Degraded when the chosen database cannot be used, or when this catalog's own or recorded database cannot be and
  // another database is served in its place (review round 3, R3-L1).
  const mine = [disk.own.db, ...(recDb ? [recDb] : [])].find(db => disk.db(db).state === 'unreadable');
  const unusable = chosen?.state === 'unreadable' ? chosen.error
    : mine && p.backend === 'sqlite' && !sameFile(mine, p.db) ? `this catalog's database ${mine} could not be read (${(disk.db(mine) as { error: string }).error}); ${p.db} is served instead` : undefined;
  const prefix = explicit ? '' : p.recorded && rec ? `recorded ${rec.decidedAt}: ` : recUnreadable ? 'the record could not be read, decided again: ' : rec ? `recorded ${rec.backend}, decided again: ` : '';
  return {
    backend: p.backend, source: explicit ? 'env' : p.recorded ? 'recorded' : 'detected', reason: prefix + p.basis, basis: p.basis,
    recordFile, sqlitePath: p.db, ...(warning ? { warning } : {}),
    ...(blocked.length ? { holdRecord: `not recorded: ${blocked.join(', ')} could not be read` } : {}),
    ...(unusable ? { unusable } : {}),
  };
}

/**
 * The backend and database for this catalog. Reads the environment, the
 * record, the catalog folder and the databases; writes nothing. Memoized per
 * process, so a config reload cannot flip a running server.
 */
export function resolveStorageBackend(inp: StorageBackendInputs): StorageBackendChoice {
  const key = memoKey(inp);
  const hit = memo.get(key);
  if (hit) return hit;
  const recordFile = catalogRecordFile(inp.stateRoot, inp.catalogDir);
  const { record, unreadable } = readRecord(recordFile);
  const choice = decide(inp, recordFile, record, unreadable);
  memo.set(key, choice);
  seenRecord.set(key, record?.decidedAt ?? null);
  return choice;
}

/** Test-only: forget memoized decisions and the node:sqlite probe. */
export function resetStorageBackendChoiceCache(): void { memo.clear(); seenRecord.clear(); seenOwn.clear(); pendingStamps.clear(); setProbe(undefined); }
/** Test-only: pretend node:sqlite is unavailable (a reason) or available (null). */
export function _setSqliteProbeForTests(reason: string | null): void { setProbe(reason); }

/**
 * Create `file` atomically and exclusively: write a temp file, then link it to
 * the final name (link fails with EEXIST like `wx`, but a reader never sees a
 * torn file). True when created, false when it already existed.
 */
function createAtomicExclusive(file: string, body: unknown): boolean {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(body, null, 2) + '\n', { flag: 'wx' });
  try {
    fs.linkSync(tmp, file);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
  }
}
/** Replace `file` atomically (temp + rename). */
function replaceAtomic(file: string, body: unknown): void {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(body, null, 2) + '\n', { flag: 'wx' });
  fs.renameSync(tmp, file);
}

/**
 * Another process recorded after this one looked: its decision is the answer,
 * taken verbatim and never overwritten. It is not re-decided from disk here,
 * because what that process has written since (a database it has not filled
 * yet, files it imported) would make this process answer differently. The
 * warning is worked out again for that answer.
 */
function adoptWinner(inp: StorageBackendInputs, key: string, rec: CatalogRecord): StorageBackendChoice {
  const S = inp.sqlitePathEnv ? resolveAbs(inp.sqlitePathEnv, inp.stateRoot) : undefined;
  const disk = new Disk(inp);
  seenOwn.set(key, disk.own.db);
  const db = rec.backend === 'sqlite' ? S ?? rec.sqlitePath ?? legacyDbPath(inp.stateRoot) : S ?? disk.own.db;
  const warning = warningFor(inp, disk, { backend: rec.backend, db, basis: rec.reason, recorded: true }, undefined, rec.backend === 'sqlite' ? db : undefined);
  const choice: StorageBackendChoice = {
    backend: rec.backend, source: 'recorded', recordFile: catalogRecordFile(inp.stateRoot, inp.catalogDir), sqlitePath: db,
    reason: `recorded ${rec.decidedAt} by another process: ${rec.reason}`, basis: rec.reason, ...(warning ? { warning } : {}),
  };
  memo.set(key, choice);
  return choice;
}

export interface PersistOutcome { choice: StorageBackendChoice; recorded: boolean; note?: string }

/**
 * Tie a per-catalog database and its folder together: `catalog.json` beside
 * the database names the folder (for other catalogs' warnings, and to tell a
 * moved folder from a copied one), and the folder's marker names the
 * database's directory (so a moved folder finds it).
 */
function writeSidecar(stateRoot: string, dbPath: string, catalogDir: string): void {
  const dir = path.dirname(dbPath);
  if (!sameFile(path.dirname(dir), path.join(stateRoot, DIR.DATA_CATALOGS))) return;
  // Never take over a database another existing folder owns (an explicit INDEX_SERVER_SQLITE_PATH may point at one).
  if (ownedElsewhere(stateRoot, catalogDir, dbPath)) return;
  try {
    if (sidecarCatalog(dir) !== catalogDir) {
      fs.mkdirSync(dir, { recursive: true });
      // Replaced atomically: a copy deciding at the same moment must never read it torn, which reads as "nobody's"
      // and lets that copy take the database too (review round 5).
      replaceAtomic(path.join(dir, 'catalog.json'), { catalogDir });
    }
    const marker = path.join(catalogDir, CATALOG_MARKER);
    let named: unknown;
    try { named = (JSON.parse(fs.readFileSync(marker, 'utf8')) as { db?: unknown }).db; } catch { /* none yet */ }
    if (named === path.basename(dir)) return;
    // A marker naming a new, empty database is never written while a database whose folder is gone holds entries:
    // that may be this folder's, moved before it ever had a marker, and the marker would tie it to the empty one for
    // good. The orphan stays named in the warning; the marker is written once this catalog's own database holds
    // entries (review round 4, the n6 case).
    const c = dbUserIds(dbPath);
    if (!(c.state === 'ok' && c.ids.size > 0) && orphansWithEntries(stateRoot, dbPath).length) return;
    // The startup step runs before seeding: the folder of a brand-new catalog may not exist yet, and its marker
    // must be written now, or a move before the second start loses it (the n6 case).
    fs.mkdirSync(catalogDir, { recursive: true });
    replaceAtomic(marker, { db: path.basename(dir) });
  } catch { /* informational only */ }
}

/** Per-catalog databases other than `except` whose catalog folder is gone (or unknown) and that hold entries. */
function orphansWithEntries(stateRoot: string, except: string): string[] {
  const root = path.join(stateRoot, DIR.DATA_CATALOGS);
  let dirs: string[] = [];
  try { dirs = fs.readdirSync(root); } catch { return []; }
  const out: string[] = [];
  for (const d of dirs) {
    const db = path.join(root, d, 'index.db');
    if (sameFile(db, except) || !fs.existsSync(db)) continue;
    const owner = ownerOf(stateRoot, db);
    if (owner && fs.existsSync(owner)) continue;
    const c = dbUserIds(db);
    if (c.state === 'ok' && c.ids.size > 0) out.push(db);
  }
  return out;
}

/**
 * Record this catalog's decision at server startup. An explicit variable is
 * never recorded. Nothing is recorded while a database cannot be read, or
 * with INDEX_SERVER_MUTATION=0. A missing record is created exclusively (the
 * first process wins; others adopt its record). An unreadable record is moved
 * aside and re-created. A record whose place no longer holds the entries is
 * updated to what is now used.
 */
export function persistStorageBackendChoice(inp: StorageBackendInputs, opts: { mutationEnabled: boolean }): PersistOutcome {
  if (opts.mutationEnabled) claimMovedDatabase(inp);
  const out = persistDecision(inp, opts);
  if (opts.mutationEnabled && !out.choice.holdRecord) { noteServed(inp, out.choice); saveStamps(inp, out.choice.recordFile); }
  return out;
}

/** Merge the stamps this start read into the stamp cache (only entry files that still exist are kept). */
function saveStamps(inp: StorageBackendInputs, recordFile: string): void {
  const fresh = pendingStamps.get(memoKey(inp));
  if (!fresh) return;
  pendingStamps.delete(memoKey(inp));
  const file = stampCacheFile(recordFile);
  const merged: StampCache = { ...readStampCache(file), ...fresh };
  for (const id of Object.keys(merged)) if (!fs.existsSync(path.join(inp.catalogDir, `${id}.json`))) delete merged[id];
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); replaceAtomic(file, merged); } catch { /* a cache: the next start reads the files */ }
}

/** Write what this start serves (`<record>.served.json`) when it changed. Never a decision; explicit settings too. */
function noteServed(inp: StorageBackendInputs, c: StorageBackendChoice): void {
  const file = lastServedFile(c.recordFile);
  const was = readLastServed(file);
  if (was && was.backend === c.backend && (c.backend === 'json' || (!!was.sqlitePath && sameFile(was.sqlitePath, c.sqlitePath)))) return;
  const body: LastServed = { catalogDir: inp.catalogDir, backend: c.backend, ...(c.backend === 'sqlite' ? { sqlitePath: c.sqlitePath } : {}), at: new Date().toISOString() };
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); replaceAtomic(file, body); } catch { /* informational: the next start compares with the record instead */ }
}

/**
 * Adopting the database of a moved folder is exclusive (review round 4, R4-3): two copies of a deleted folder that
 * start together must not both take it. The first to link `adopted-<hash of the old folder>.json` into the
 * database's folder owns it; for every other folder, ownerOf() then names the winner, so the loser is a copy and
 * decides again (a database of its own, with the copy warning).
 *
 * The decision memoized when the config loaded may be stale by now: a copy that started at the same moment may have
 * claimed the database and named itself in `catalog.json` since, so this folder is now a copy. Whenever this
 * folder's own database is no longer the one that decision saw, it is forgotten and made again (review round 5).
 */
function claimMovedDatabase(inp: StorageBackendInputs): void {
  const key = memoKey(inp);
  const forget = (): void => { memo.delete(key); seenRecord.delete(key); seenOwn.delete(key); };
  const own = resolveOwnDb(inp.stateRoot, inp.catalogDir);
  const seen = seenOwn.get(key);
  if (seen !== undefined && !sameFile(seen, own.db)) forget();
  if (!own.movedFrom) return;
  const claim = adoptionClaimFile(own.db, own.movedFrom);
  let won = false;
  try { won = createAtomicExclusive(claim, { catalogDir: inp.catalogDir, at: new Date().toISOString() }); } catch { forget(); return; }
  if (!won) {
    const holder = readClaim(claim);
    if (holder && !sameFile(holder, inp.catalogDir)) forget();
  }
}
const adoptionClaimFile = (dbFile: string, movedFrom: string): string => path.join(path.dirname(dbFile), `adopted-${hash(movedFrom)}.json`);
function readClaim(file: string): string | null {
  try { return (JSON.parse(fs.readFileSync(file, 'utf8')) as { catalogDir?: string }).catalogDir ?? null; } catch { return null; }
}

function persistDecision(inp: StorageBackendInputs, opts: { mutationEnabled: boolean }): PersistOutcome {
  const current = resolveStorageBackend(inp);
  const key = memoKey(inp);
  // Every writable start on a per-catalog database ties it to its folder (sidecar and marker), recorded or not.
  if (current.backend === 'sqlite' && opts.mutationEnabled && !current.holdRecord) writeSidecar(inp.stateRoot, current.sqlitePath, inp.catalogDir);
  if (current.source === 'env') return { choice: current, recorded: false };
  const { record, unreadable } = readRecord(current.recordFile);
  if (record && (seenRecord.get(key) ?? null) !== record.decidedAt) return { choice: adoptWinner(inp, key, record), recorded: true };
  const upToDate = record && record.backend === current.backend && (current.backend === 'json' || (!!record.sqlitePath && sameFile(record.sqlitePath, current.sqlitePath)));
  if (upToDate) return { choice: current, recorded: true };
  if (current.holdRecord) return { choice: current, recorded: false, note: current.holdRecord };
  if (!opts.mutationEnabled) return { choice: current, recorded: false, note: 'not recorded: INDEX_SERVER_MUTATION=0' };
  const basis = current.basis ?? bareReason(current.reason);
  const body: CatalogRecord = {
    catalogDir: inp.catalogDir, backend: current.backend, ...(current.backend === 'sqlite' ? { sqlitePath: current.sqlitePath } : {}),
    reason: basis, decidedAt: new Date().toISOString(), version: RECORD_VERSION,
  };
  try {
    let aside = '';
    if (unreadable) { aside = `${current.recordFile}.unreadable-${Date.now()}`; fs.renameSync(current.recordFile, aside); }
    if (record) {
      replaceAtomic(current.recordFile, body);
    } else if (!createAtomicExclusive(current.recordFile, body)) {
      const won = readRecord(current.recordFile).record;
      if (won) return { choice: adoptWinner(inp, key, won), recorded: true };
      return { choice: current, recorded: false, note: 'not recorded: another process is writing the record' };
    }
    const how = aside ? `recorded now (the earlier record could not be read and was moved to ${aside})` : record ? `recorded now (was ${record.backend})` : 'recorded now';
    const choice: StorageBackendChoice = { ...current, source: 'recorded', reason: `${how}: ${basis}` };
    memo.set(key, choice);
    return { choice, recorded: true };
  } catch (err) {
    return { choice: current, recorded: false, note: `not recorded: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** The startup line: which backend, and why. */
export function describeStorageBackend(o: PersistOutcome): string {
  const where = o.choice.source === 'env' ? '' : o.recorded ? `; recorded in ${o.choice.recordFile}` : o.note ? `; ${o.note}` : '; not recorded';
  const db = o.choice.backend === 'sqlite' ? ` db=${o.choice.sqlitePath}` : '';
  return `[storage] backend=${o.choice.backend}${db} (${o.choice.reason}${where})${o.choice.warning ? ` WARNING: ${o.choice.warning}` : ''}`;
}
