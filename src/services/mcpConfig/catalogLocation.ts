/**
 * Where a client entry's catalog is (review round 2, R2-B1).
 *
 * A setup re-run must never change which catalog folder or database an
 * existing install uses, unless the user asks for that in the run. Deriving the
 * place from the data root is not enough: a 1.42 install that used SQLite with
 * `--root` keeps its entries in the shared `<state root>/data/index.db`, and a
 * 1.50 install without INDEX_SERVER_SQLITE_PATH keeps them in a database per
 * catalog. So this asks the server's own decision code (resolveStorageBackend
 * and defaultInstructionsDir), with the entry's env as the server would see it.
 * Read-only: nothing is created or recorded.
 */
import fs from 'fs';
import path from 'path';
import { STATE_ROOT, expandHome } from '../../config/configUtils';
import { defaultInstructionsDir } from '../../config/pathResolution';
import { legacyDbPath, resolveStorageBackend } from '../../config/storageBackendChoice';
import { countOf, dbUserIds, userJsonIds } from '../../config/catalogEvidence';

export interface CatalogLocation {
  /** Absolute catalog folder. */
  catalogDir: string;
  backend: 'json' | 'sqlite';
  /** The database the server would use (or would use on sqlite). */
  sqlitePath: string;
  /** The server's one-line reason. */
  reason: string;
  /** User entries the server would show (seeds excluded). */
  entries: number;
  /** The catalog folder or its database exists on disk. */
  exists: boolean;
  /** The user entry ids the server would show; undefined when they cannot be read (R3-1). */
  ids?: Set<string>;
  /** Why the entries cannot be counted (a locked or damaged database): treat as "could lose entries". */
  unreadable?: string;
}

export interface LocateOptions {
  /** The folder the client starts the server in. Default: process.cwd(). */
  cwd?: string;
  /** The state root when the entry does not set INDEX_SERVER_STATE_ROOT. Default: this process's STATE_ROOT. */
  stateRoot?: string;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim().length > 0 && v !== 'undefined' ? v : undefined);
const abs = (raw: string, base: string): string => {
  const pick = expandHome(raw, base);
  return path.isAbsolute(pick) ? path.normalize(pick) : path.resolve(base, pick);
};

/** The catalog an entry with this env would serve, decided by the server's own code. */
export function locateCatalog(env: Record<string, unknown> | undefined, options: LocateOptions = {}): CatalogLocation {
  const e = env ?? {};
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const stateRoot = str(e.INDEX_SERVER_STATE_ROOT) ? abs(str(e.INDEX_SERVER_STATE_ROOT)!, cwd) : path.resolve(options.stateRoot ?? STATE_ROOT);
  const dirRaw = str(e.INDEX_SERVER_DIR);
  const catalogDir = dirRaw ? abs(dirRaw, cwd) : defaultInstructionsDir(cwd, stateRoot).dir;
  const sqliteRaw = str(e.INDEX_SERVER_SQLITE_PATH);
  let backendEnv = str(e.INDEX_SERVER_STORAGE_BACKEND);
  let envFromProfile: string | undefined;
  // The 'experimental' profile turns sqlite on when the variable is unset (runtimeConfig applyProfileDefaults).
  if (!backendEnv && String(e.INDEX_SERVER_PROFILE ?? '').toLowerCase() === 'experimental') {
    backendEnv = 'sqlite';
    envFromProfile = 'experimental';
  }
  const choice = resolveStorageBackend({
    env: backendEnv,
    sqlitePathEnv: sqliteRaw ? abs(sqliteRaw, stateRoot) : undefined,
    catalogDir,
    stateRoot,
    ...(envFromProfile ? { envFromProfile } : {}),
  });
  const db = dbUserIds(choice.sqlitePath);
  const folderIds = userJsonIds(catalogDir);
  const folder = folderIds.size;
  // On sqlite an empty database is filled from the folder on the first start, so the folder counts there too.
  const entries = choice.unusable ? 0 : choice.backend === 'sqlite' ? (countOf(db) || folder) : folder;
  let ids: Set<string> | undefined = choice.backend === 'sqlite' ? (db.state === 'ok' && db.ids.size > 0 ? db.ids : folderIds) : folderIds;
  // R3-1: a database that cannot be read (locked, damaged) leaves the count unknown.
  // Whether the CHOSEN database can be used is the server's call: it reports `unusable` (unreadable,
  // corrupt, or written by a newer schema), so that is read here, never re-derived by opening the file.
  let unreadable: string | undefined = choice.unusable ? `the database ${choice.sqlitePath} cannot be used (${firstLineOf(choice.unusable)})` : undefined;
  // The shared pre-1.50 database counts too when it is not the chosen one: the decision reads it, and an
  // unreadable one can make it look like there is nothing.
  const legacy = legacyDbPath(stateRoot);
  if (!unreadable && !(choice.backend === 'sqlite' && fold(legacy) === fold(choice.sqlitePath))) {
    const c = dbUserIds(legacy);
    if (c.state === 'unreadable') unreadable = `the database ${legacy} could not be read (${firstLineOf(c.error)})`;
  }
  if (unreadable) ids = undefined;
  return {
    ...(ids ? { ids } : {}),
    ...(unreadable ? { unreadable } : {}),
    catalogDir,
    backend: choice.backend,
    sqlitePath: choice.sqlitePath,
    reason: choice.reason,
    entries,
    exists: fs.existsSync(catalogDir) || fs.existsSync(choice.sqlitePath),
  };
}

const firstLineOf = (t: string): string => (t.includes('\n') ? t.slice(0, t.indexOf('\n')) : t);

const fold = (p: string): string => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));

/** Same folder, same backend, and on sqlite the same database. */
export function sameCatalog(a: CatalogLocation, b: CatalogLocation): boolean {
  if (fold(a.catalogDir) !== fold(b.catalogDir) || a.backend !== b.backend) return false;
  return a.backend === 'json' || fold(a.sqlitePath) === fold(b.sqlitePath);
}

/** One line for the plan: folder, backend, database and how many entries the server would show. */
export function describeCatalog(c: CatalogLocation): string {
  const db = c.backend === 'sqlite' ? `, database ${c.sqlitePath}` : '';
  return `${c.catalogDir} (${c.backend}${db}; ${countText(c)})`;
}

/** "N entries", or why the number is unknown. */
export function countText(c: CatalogLocation): string {
  return c.unreadable ? 'entries unknown: a database could not be read' : `${c.entries} entr${c.entries === 1 ? 'y' : 'ies'}`;
}

/**
 * R3-1: the entries a client shows today that it would not show after the
 * change, or 'unknown' when either side cannot be read. Empty: nothing lost.
 */
export function entriesLost(before: CatalogLocation, after: CatalogLocation): string[] | 'unknown' {
  if (!before.ids || !after.ids) return 'unknown';
  return [...before.ids].filter(id => !after.ids!.has(id)).sort();
}

/** Env keys that decide which catalog and database a server uses. */
export const LOCATION_ENV_KEYS = ['INDEX_SERVER_DIR', 'INDEX_SERVER_SQLITE_PATH', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_STATE_ROOT', 'INDEX_SERVER_PROFILE'];
