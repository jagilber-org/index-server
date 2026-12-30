/**
 * A catalog folder that was moved, renamed or copied (#867; storage review
 * round 2, N6; sqlite review round 2, N6). A catalog's own database is keyed
 * by a hash of its folder path, so the folder's new path maps to a new, empty
 * database. The folder's marker (`.index-server-catalog`, naming the database
 * directory) lets a moved folder find its database again; a copy, whose
 * original folder still exists, never shares it, and says so.
 *
 * Every combination of: INDEX_SERVER_STORAGE_BACKEND (unset, sqlite, json) x
 * marker (present, absent) x the original folder (gone = moved, still there =
 * copied) x what the folder holds (seeds only, stale copies of the database's
 * rows, stale copies plus one file the database lacks): 36 states, three
 * starts each (start, restart, a write, restart). Rules A and B as in
 * storageBackendMatrix.harness.ts; B here: the move must not lose what the
 * catalog showed before it (it was on its own database).
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  persistStorageBackendChoice, resetStorageBackendChoiceCache, CATALOG_MARKER, CANONICAL_SEED_IDS, type StorageBackendInputs,
} from '../../../config/storageBackendChoice';
import { dbUserIds } from '../../../config/catalogEvidence';
import { SqliteStore } from '../../../services/storage/sqliteStore';

const M = ['m1', 'm2', 'm3', 'o-new'];
type Env = 'unset' | 'sqlite' | 'json';
type Folder = 'seeds' | 'stale' | 'extra';
const FOLDER: Record<Folder, string[]> = { seeds: [], stale: ['m1', 'm2'], extra: ['m1', 'm2', 'x1'] };

const entry = (dir: string, id: string, body = `folder ${id}`): void => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, title: id, body }));
};
const rows = (db: string, ids: string[]): void => {
  fs.mkdirSync(path.dirname(db), { recursive: true });
  const s = new SqliteStore(db);
  try {
    for (const id of ids) s.write({ id, title: id, body: `db ${id}`, priority: 50, audience: 'all', requirement: 'recommended', categories: [], sourceHash: '', schemaVersion: '1', createdAt: '', updatedAt: '' } as never);
    s.setMeta('migrated_at', new Date().toISOString());
  } finally { s.close(); }
};
const idsOf = (db: string): Set<string> => { const c = dbUserIds(db); return c.state === 'ok' ? c.ids : new Set(); };

function run(env: Env, marker: boolean, copied: boolean, folder: Folder): string[] {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'backend-moved-'));
  const v: string[] = [];
  try {
    const stateRoot = path.join(tmp, 'state');
    const oldDir = path.join(tmp, 'old', 'instructions');
    const newDir = path.join(tmp, 'new', 'instructions');
    fs.mkdirSync(path.join(stateRoot, 'data'), { recursive: true });
    // The original catalog: a new catalog on the default, with entries written to its own database.
    resetStorageBackendChoiceCache();
    const first = persistStorageBackendChoice({ env: undefined, sqlitePathEnv: undefined, catalogDir: oldDir, stateRoot }, { mutationEnabled: true });
    if (first.choice.backend !== 'sqlite') throw new Error('fixture: the original catalog is not on sqlite');
    const oldDb = first.choice.sqlitePath;
    for (const id of CANONICAL_SEED_IDS) entry(oldDir, id, `seed ${id}`);
    rows(oldDb, [...CANONICAL_SEED_IDS, ...M]);
    for (const id of FOLDER[folder]) entry(oldDir, id);
    // Its next start writes the folder's marker (the first start does not create the folder).
    resetStorageBackendChoiceCache();
    persistStorageBackendChoice({ env: undefined, sqlitePathEnv: undefined, catalogDir: oldDir, stateRoot }, { mutationEnabled: true });
    if (!fs.existsSync(path.join(oldDir, CATALOG_MARKER))) throw new Error('fixture: no marker was written');
    if (!marker) fs.rmSync(path.join(oldDir, CATALOG_MARKER));
    fs.mkdirSync(path.dirname(newDir), { recursive: true });
    if (copied) fs.cpSync(oldDir, newDir, { recursive: true }); else fs.renameSync(oldDir, newDir);

    const inp: StorageBackendInputs = { env: env === 'unset' ? undefined : env, sqlitePathEnv: undefined, catalogDir: newDir, stateRoot };
    const folderIds = (): Set<string> => new Set(fs.readdirSync(newDir).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)).filter(id => !CANONICAL_SEED_IDS.includes(id)));
    const starts: Array<{ backend: string; db: string; warning?: string }> = [];
    const start = (label: string): Set<string> => {
      resetStorageBackendChoiceCache();
      const c = persistStorageBackendChoice(inp, { mutationEnabled: true }).choice;
      starts.push({ backend: c.backend, db: c.sqlitePath, warning: c.warning });
      let served: Set<string>;
      if (c.backend === 'json') served = folderIds();
      else {
        if (!fs.existsSync(c.sqlitePath) || idsOf(c.sqlitePath).size === 0) {
          // the one-time import of a new database (only when it holds no rows at all)
          const fresh = !fs.existsSync(c.sqlitePath);
          if (fresh) rows(c.sqlitePath, [...CANONICAL_SEED_IDS, ...folderIds()]);
        }
        served = idsOf(c.sqlitePath);
      }
      const w = (c.warning ?? '').toLowerCase();
      // Never two folders on one database without saying so.
      if (copied && c.backend === 'sqlite' && path.resolve(c.sqlitePath).toLowerCase() === path.resolve(oldDb).toLowerCase()) v.push(`${label}: the copy shares the original's database`);
      // A: the original database's entries are this catalog's when the folder was moved; a copy the marker
      // recognises says so at its first start. A copy without a marker is a new catalog the server cannot tell
      // apart from any other (it still never shares the original's database).
      const hidden = [...idsOf(oldDb)].filter(id => !served.has(id));
      if (hidden.length && (!copied || (marker && label === '1'))) {
        if (!w.includes(oldDb.toLowerCase())) v.push(`A@${label}: ${hidden.length} entries in the original database hidden without naming it`);
        else if (!copied && !new RegExp(`(^|\\D)${hidden.length} entr`).test(w)) v.push(`A@${label}: the count ${hidden.length} is not in the warning`);
      }
      const folderHidden = [...folderIds()].filter(id => !served.has(id));
      if (folderHidden.length && !w.includes(newDir.toLowerCase())) v.push(`A@${label}: ${folderHidden.length} folder entries hidden without naming the folder`);
      return served;
    };
    const s1 = start('1');
    // B: a moved catalog (on its own database before) shows everything it showed, unless json is set explicitly.
    if (!copied && env !== 'json' && marker && !M.every(id => s1.has(id))) v.push('B: the moved catalog does not show its database');
    start('2');
    const s2 = starts[1];
    if (s2.backend === 'json') entry(newDir, 'w-new'); else rows(s2.db, ['w-new']);
    start('3');
    if (starts[0].db !== starts[1].db || starts[1].db !== starts[2].db || starts[0].backend !== starts[2].backend) v.push(`D: ${starts.map(s => `${s.backend}@${path.relative(tmp, s.db)}`).join(' -> ')}`);
  } finally {
    resetStorageBackendChoiceCache();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows may hold a closed DB briefly */ }
  }
  return v;
}

describe('a moved, renamed or copied catalog folder', () => {
  const states: Array<[Env, boolean, boolean, Folder]> = [];
  for (const env of ['unset', 'sqlite', 'json'] as const) for (const marker of [true, false]) for (const copied of [false, true]) for (const folder of ['seeds', 'stale', 'extra'] as const) states.push([env, marker, copied, folder]);
  it.each(states)('env=%s marker=%s copied=%s folder=%s', (env, marker, copied, folder) => {
    expect(run(env, marker, copied, folder)).toEqual([]);
  });
});

/**
 * The whole data folder moved (installer review round 3, D2): the state root
 * and the catalog under it move together, so the per-catalog database, keyed
 * by the old catalog path, moves too but no longer matches the new path. The
 * folder's marker finds it.
 */
describe('the whole data folder moved (state root and catalog together)', () => {
  it.each([['unset'], ['sqlite']] as const)('env=%s: every entry is still shown, on the same database', async (env) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'backend-rootmove-'));
    try {
      const oldRoot = path.join(tmp, 'old');
      const newRoot = path.join(tmp, 'new');
      const at = (root: string): StorageBackendInputs => ({ env: env === 'unset' ? undefined : env, sqlitePathEnv: undefined, catalogDir: path.join(root, 'catalog', 'instructions'), stateRoot: path.join(root, 'state') });
      fs.mkdirSync(path.join(oldRoot, 'state', 'data'), { recursive: true });
      resetStorageBackendChoiceCache();
      const first = persistStorageBackendChoice(at(oldRoot), { mutationEnabled: true });
      for (const id of CANONICAL_SEED_IDS) entry(at(oldRoot).catalogDir, id, `seed ${id}`);
      rows(first.choice.sqlitePath, [...CANONICAL_SEED_IDS, ...M]);
      resetStorageBackendChoiceCache();
      persistStorageBackendChoice(at(oldRoot), { mutationEnabled: true }); // a later start writes the marker
      const deadline = Date.now() + 2000;
      for (;;) {
        try {
          await fs.promises.rename(oldRoot, newRoot);
          break;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes(code ?? '') || Date.now() >= deadline) throw error;
          await delay(50);
        }
      }
      resetStorageBackendChoiceCache();
      const moved = persistStorageBackendChoice(at(newRoot), { mutationEnabled: true }).choice;
      expect(moved.backend).toBe('sqlite');
      expect(path.relative(newRoot, moved.sqlitePath)).toBe(path.relative(oldRoot, first.choice.sqlitePath));
      expect([...idsOf(moved.sqlitePath)].sort()).toEqual([...M].sort());
      expect(moved.warning).toBeUndefined();
      resetStorageBackendChoiceCache();
      expect(persistStorageBackendChoice(at(newRoot), { mutationEnabled: true }).choice.sqlitePath).toBe(moved.sqlitePath);
    } finally {
      resetStorageBackendChoiceCache();
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows may hold a closed DB briefly */ }
    }
  });
});

/**
 * The first run of a new install (review round 4, the n6 case): the folder does
 * not exist before the first start, so the startup step creates it to write the
 * marker; a move before the second start then finds the database. And a folder
 * that has no marker never gets one naming a new, empty database while a
 * database whose folder is gone holds entries.
 */
describe('a brand-new catalog moved before its second start', () => {
  it.each([['unset'], ['sqlite']] as const)('env=%s: the moved folder finds its database at the second start', (env) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'backend-n6-'));
    try {
      const stateRoot = path.join(tmp, 'state');
      const X = path.join(tmp, 'X', 'instructions'), Y = path.join(tmp, 'Y', 'instructions');
      fs.mkdirSync(path.join(stateRoot, 'data'), { recursive: true });
      const at = (dir: string): StorageBackendInputs => ({ env: env === 'unset' ? undefined : env, sqlitePathEnv: undefined, catalogDir: dir, stateRoot });
      resetStorageBackendChoiceCache();
      const first = persistStorageBackendChoice(at(X), { mutationEnabled: true });
      expect(fs.existsSync(path.join(X, CATALOG_MARKER)), 'the first start writes the marker').toBe(true);
      rows(first.choice.sqlitePath, [...CANONICAL_SEED_IDS, ...M]);
      fs.mkdirSync(path.dirname(Y), { recursive: true });
      fs.renameSync(X, Y);
      resetStorageBackendChoiceCache();
      const second = persistStorageBackendChoice(at(Y), { mutationEnabled: true }).choice;
      expect(second.sqlitePath).toBe(first.choice.sqlitePath);
      expect([...idsOf(second.sqlitePath)].sort()).toEqual([...M].sort());
    } finally {
      resetStorageBackendChoiceCache();
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows may hold a closed DB briefly */ }
    }
  });

  it('without a marker, no marker naming an empty database is written while an orphaned database holds entries', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'backend-n6b-'));
    try {
      const stateRoot = path.join(tmp, 'state');
      const X = path.join(tmp, 'X', 'instructions'), Y = path.join(tmp, 'Y', 'instructions');
      fs.mkdirSync(path.join(stateRoot, 'data'), { recursive: true });
      const at = (dir: string): StorageBackendInputs => ({ env: undefined, sqlitePathEnv: undefined, catalogDir: dir, stateRoot });
      resetStorageBackendChoiceCache();
      const first = persistStorageBackendChoice(at(X), { mutationEnabled: true });
      rows(first.choice.sqlitePath, [...CANONICAL_SEED_IDS, ...M]);
      fs.rmSync(path.join(X, CATALOG_MARKER)); // as an earlier build left it
      fs.mkdirSync(path.dirname(Y), { recursive: true });
      fs.renameSync(X, Y);
      for (let k = 0; k < 2; k++) {
        resetStorageBackendChoiceCache();
        const o = persistStorageBackendChoice(at(Y), { mutationEnabled: true }).choice;
        expect(fs.existsSync(path.join(Y, CATALOG_MARKER)), 'no marker tying it to the empty database').toBe(false);
        expect(o.warning).toContain(first.choice.sqlitePath);
        expect(o.warning).toMatch(/4 entries not shown/);
      }
    } finally {
      resetStorageBackendChoiceCache();
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows may hold a closed DB briefly */ }
    }
  });
});
