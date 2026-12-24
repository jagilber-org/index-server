/**
 * Where are a user's entries? Shared by the default catalog location
 * (pathResolution.ts) and the default storage backend (storageBackendChoice.ts),
 * so "holds the user's entries" means one thing. A leaf: node built-ins only,
 * plus node:sqlite loaded lazily for read-only row counts.
 *
 * Seed files are never evidence (review round 2, F1/F3): the server writes the
 * canonical seeds into the catalog folder on either backend, and 1.42.x did
 * too, so counting them made every SQLite catalog look like a JSON one.
 */
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';

/** Ids seedBootstrap writes (pinned against _getCanonicalSeeds() by a spec). */
export const CANONICAL_SEED_IDS: readonly string[] = ['000-bootstrapper', '001-lifecycle-bootstrap', '002-content-model', '003-content-types'];
const SEEDS = new Set(CANONICAL_SEED_IDS);

/** Runtime state files the bootstrap gate keeps in the catalog folder; never entries (indexLoader skips them too). */
export const CATALOG_STATE_FILES: readonly string[] = ['bootstrap.confirmed.json', 'bootstrap.pending.json'];
const STATE_FILES = new Set(CATALOG_STATE_FILES);
const idOf = (file: string): string => file.slice(0, -'.json'.length);
const isUserEntryFile = (f: string): boolean => f.endsWith('.json') && !f.startsWith('_') && !f.startsWith('.') && !SEEDS.has(idOf(f)) && !STATE_FILES.has(f);

/**
 * True when the file parses as one instruction entry: an object with a string
 * id and body. An array is not (the JSON loader of 1.42.x and later reads one
 * entry per file), so a localisation file of `[{id, body}]` is not a catalog
 * (review round 2, N8).
 */
function looksLikeEntry(file: string): boolean {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as unknown;
    return !!parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      && typeof (parsed as { id?: unknown }).id === 'string' && typeof (parsed as { body?: unknown }).body === 'string';
  } catch { return false; }
}

const list = (dir: string): string[] => { try { return fs.readdirSync(dir); } catch { return []; } };

/**
 * The user's entry ids in a JSON catalog folder: active and archived entry
 * files and ids with revision history, never the canonical seeds, and only if
 * at least one file actually parses as an entry (an unrelated `settings.json`
 * in `<cwd>/instructions` is not a catalog). Empty when there is none.
 */
export function userJsonIds(dir: string): Set<string> {
  const active = list(dir).filter(isUserEntryFile);
  const archived = list(path.join(dir, '.archive')).filter(f => f.endsWith('.json') && !SEEDS.has(idOf(f)));
  // History counts only when it holds a revision file: an empty `.revisions/<id>/` is not an entry (N8).
  const history = list(path.join(dir, '.revisions')).filter(f => !f.startsWith('_') && !SEEDS.has(f) && list(path.join(dir, '.revisions', f)).length > 0);
  const files = [...active.map(f => path.join(dir, f)), ...archived.map(f => path.join(dir, '.archive', f))];
  if (!history.length && !files.some(looksLikeEntry)) return new Set();
  return new Set([...active.map(idOf), ...archived.map(idOf), ...history]);
}

/** A short description of what `dir` holds for messages, or null when it holds no user entries. */
export function existingCatalogEvidence(dir: string): string | null {
  const n = userJsonIds(dir).size;
  return n ? `${n} entr${n === 1 ? 'y' : 'ies'}` : null;
}

/** Null when node:sqlite loads and opens an in-memory DB; otherwise why not. Memoized. */
let sqliteProbe: string | null | undefined;
export function sqliteUnavailableReason(): string | null {
  if (sqliteProbe !== undefined) return sqliteProbe;
  try {
    const { DatabaseSync } = createRequire(__filename)('node:sqlite') as { DatabaseSync: new (p: string) => { close(): void } };
    new DatabaseSync(':memory:').close();
    sqliteProbe = null;
  } catch (err) {
    sqliteProbe = `node:sqlite is not usable on Node ${process.versions.node}: ${err instanceof Error ? err.message : String(err)}`;
  }
  return sqliteProbe;
}
/** Test-only: forget the probe, or pretend node:sqlite is unavailable (a reason) or available (null). */
export function _setSqliteProbeForTests(reason: string | null | undefined): void { sqliteProbe = reason; }

/**
 * What a catalog database holds: user ids (seeds excluded), every row (seeds
 * included), and whether the one-time JSON import has run (`migrated_at`); or
 * why it cannot be used. A database stamped with a newer schema than this
 * build's is unusable: this build never opens it for writing (N7).
 */
export type DbContents = { state: 'missing' } | { state: 'unreadable'; error: string } | { state: 'ok'; ids: Set<string>; rows: number; marked: boolean; meta: Map<string, EntryStamp> };

/**
 * How new a copy of an entry is, and what it holds: `updatedAt` (ISO) and
 * `sourceHash` ('' when unknown). Two copies with the same non-empty hash
 * hold the same content, whatever their dates (review round 4, R4-1).
 */
export interface EntryStamp { updatedAt: string; sourceHash: string }

/** True when `a` holds different content than `b` and was written later. */
export function newerThan(a: EntryStamp | undefined, b: EntryStamp | undefined): boolean {
  if (!a || !b) return false;
  if (a.sourceHash && b.sourceHash && a.sourceHash === b.sourceHash) return false;
  const ta = Date.parse(a.updatedAt), tb = Date.parse(b.updatedAt);
  return Number.isFinite(ta) && Number.isFinite(tb) && ta > tb;
}

/** The stamps of the active entry files `<id>.json` in a catalog folder, for the ids asked (each file read once). */
export function folderStamps(dir: string, ids: Iterable<string>): Map<string, EntryStamp> {
  const out = new Map<string, EntryStamp>();
  for (const id of ids) {
    try {
      const r = JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf8').replace(/^\uFEFF/, '')) as { updatedAt?: unknown; sourceHash?: unknown };
      out.set(id, { updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : '', sourceHash: typeof r.sourceHash === 'string' ? r.sourceHash : '' });
    } catch { /* not an active file, or unreadable: no stamp */ }
  }
  return out;
}

/** The catalog schema this build writes (sqliteSchema.ts SCHEMA_VERSION, pinned by a spec; this module is a leaf). */
export const CATALOG_SCHEMA_VERSION = 5;

/** Read the user entry ids of a catalog database, read-only. Never creates or changes the file. */
export function dbUserIds(dbPath: string): DbContents {
  if (!fs.existsSync(dbPath)) return { state: 'missing' };
  if (sqliteUnavailableReason()) return { state: 'unreadable', error: sqliteUnavailableReason()! };
  try {
    type Db = { prepare(sql: string): { all(...a: unknown[]): unknown[]; get(...a: unknown[]): unknown }; close(): void };
    const { DatabaseSync } = createRequire(__filename)('node:sqlite') as { DatabaseSync: new (p: string, o?: { readOnly?: boolean }) => Db };
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map(r => r.name));
      const meta = (key: string): string | undefined => (tables.has('metadata')
        ? (db.prepare('SELECT value FROM metadata WHERE key = ?').get(key) as { value?: string } | undefined)?.value
        : undefined);
      const schema = Number(meta('schema_version'));
      if (schema > CATALOG_SCHEMA_VERSION) {
        return { state: 'unreadable', error: `it was written by a newer index-server (catalog schema ${schema}; this build reads ${CATALOG_SCHEMA_VERSION}) and is never opened for writing by this build` };
      }
      const ids = new Set<string>();
      const stamps = new Map<string, EntryStamp>();
      let rows = 0;
      for (const t of ['instructions', 'instructions_archive']) {
        if (!tables.has(t)) continue;
        const active = t === 'instructions';
        // Stamps only where the columns exist: a database from an older or foreign schema still counts its ids.
        const cols = active ? new Set((db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map(c => c.name)) : new Set<string>();
        const stamped = cols.has('updated_at') && cols.has('source_hash');
        const sql = stamped ? `SELECT id, updated_at AS u, source_hash AS h FROM ${t}` : `SELECT id FROM ${t}`;
        for (const r of db.prepare(sql).all() as { id: string; u?: string; h?: string }[]) {
          rows++;
          if (SEEDS.has(r.id)) continue;
          ids.add(r.id);
          if (stamped) stamps.set(r.id, { updatedAt: r.u ?? '', sourceHash: r.h ?? '' });
        }
      }
      const marker = meta('migrated_at');
      return { state: 'ok', ids, rows, marked: marker !== undefined && !marker.startsWith('pending:'), meta: stamps };
    } finally { db.close(); }
  } catch (err) {
    return { state: 'unreadable', error: err instanceof Error ? err.message : String(err) };
  }
}

export const countOf = (c: DbContents): number => (c.state === 'ok' ? c.ids.size : 0);
export const entries = (n: number): string => `${n} entr${n === 1 ? 'y' : 'ies'}`;
