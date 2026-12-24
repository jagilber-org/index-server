/**
 * #867 review round 2: the catalog is prepared before ANY read or write (B4),
 * so a bulk-delete backup always holds what the user's catalog holds (B3), and
 * the backup check itself is pinned (S6 survivors M1, M2, M6, M7).
 *
 *  B4 on SQLite, a first call that WROTE (index_add) landed in the empty DB;
 *     the lazy import then saw a non-empty DB, "adopted" it, and the JSON
 *     catalog was never imported: `list` showed 1 entry.
 *  B3 a first call that was a bulk index_remove backed up the empty DB, passed
 *     its check (nothing to check against), then the import ran and the
 *     entries were deleted with no copy in the reported backup.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import AdmZip from 'adm-zip';
import { DatabaseSync } from 'node:sqlite';
import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import { getHandler } from '../../server/registry';
import { invalidate, _resetIndexContextProcessLatches, _resetIndexContextStateForTests, ensureLoaded, listArchivedEntries } from '../../services/indexContext';
import { forceBootstrapConfirmForTests } from '../../services/bootstrapGating';
import { JsonFileStore } from '../../services/storage/jsonFileStore';
import { _setAfterBackupWrittenForTests } from '../../services/instructionsBackup';

const ENV_KEYS = ['INDEX_SERVER_DIR', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH', 'INDEX_SERVER_MUTATION', 'INDEX_SERVER_BACKUPS_DIR', 'INDEX_SERVER_MAX_BULK_DELETE', 'INDEX_SERVER_SQLITE_MIGRATE_ON_START', 'INDEX_SERVER_USAGE_SNAPSHOT_PATH'] as const;
type Handler = (p?: unknown) => Promise<Record<string, unknown>>;
type Backend = 'json' | 'sqlite';
let saved: Record<string, string | undefined> = {};
let root: string, dir: string, dbPath: string, backups: string;
const IDS = ['alpha', 'beta', 'gamma'];

function legacy(id: string): Record<string, unknown> {
  return { id, title: `T ${id}`, body: `body ${id}`, priority: 50, audience: 'all', requirement: 'recommended', categories: ['t'], contentType: 'instruction', schemaVersion: '9', createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z', sourceHash: '' };
}
const h = (name: string): Handler => { const fn = getHandler(name) as Handler | undefined; if (!fn) throw new Error(`${name} not registered`); return fn; };
/** Ids a backup (zip or index.db folder) holds, active or archived. */
function heldBy(p: string): string[] {
  if (fs.statSync(p).isDirectory()) {
    const db = new DatabaseSync(path.join(p, 'index.db'), { readOnly: true });
    try {
      return [...db.prepare('SELECT id FROM instructions').all() as Array<{ id: string }>, ...db.prepare('SELECT id FROM instructions_archive').all() as Array<{ id: string }>].map(r => r.id).sort();
    } finally { db.close(); }
  }
  return new AdmZip(p).getEntries().map(e => e.entryName.replace(/\\/g, '/')).filter(n => /^(\.archive\/)?[^/]+\.json$/.test(n))
    .map(n => path.basename(n, '.json')).filter(id => IDS.includes(id)).sort();
}
/** Remove one id from a written backup (the S6 survivors: the check must catch it). */
function dropFromBackup(p: string, id: string): void {
  if (fs.statSync(p).isDirectory()) {
    const db = new DatabaseSync(path.join(p, 'index.db'));
    try { db.prepare('DELETE FROM instructions WHERE id = ?').run(id); db.prepare('DELETE FROM instructions_archive WHERE id = ?').run(id); } finally { db.close(); }
    return;
  }
  const zip = new AdmZip(p);
  for (const n of [`${id}.json`, `.archive/${id}.json`]) if (zip.getEntry(n)) zip.deleteFile(n);
  zip.writeZip(p);
}

function useBackend(backend: Backend): void {
  Object.assign(process.env, {
    INDEX_SERVER_DIR: dir, INDEX_SERVER_STORAGE_BACKEND: backend, INDEX_SERVER_SQLITE_PATH: dbPath, INDEX_SERVER_MUTATION: '1',
    INDEX_SERVER_BACKUPS_DIR: backups, INDEX_SERVER_MAX_BULK_DELETE: '1', INDEX_SERVER_SQLITE_MIGRATE_ON_START: '1',
    INDEX_SERVER_USAGE_SNAPSHOT_PATH: path.join(root, 'usage', 'usage-snapshot.json'),
  });
  reloadRuntimeConfig();
  _resetIndexContextProcessLatches(); // a fresh "process": nothing read or imported yet
  _resetIndexContextStateForTests();
  invalidate();
}

beforeAll(async () => {
  process.env.INDEX_SERVER_MUTATION = '1';
  reloadRuntimeConfig();
  forceBootstrapConfirmForTests('issue867-r2');
  await import('../../services/handlers/instructions.add.js');
  await import('../../services/handlers/instructions.remove.js');
  await import('../../services/handlers/instructions.archive.js');
});
beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue867-r2-first-'));
  dir = path.join(root, 'instructions');
  fs.mkdirSync(dir);
  for (const id of IDS) fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(legacy(id), null, 2)); // a 1.42.4 JSON catalog
  dbPath = path.join(root, 'data', 'index.db'); // no DB yet: the first start imports
  backups = path.join(root, 'backups');
});
afterEach(() => {
  _setAfterBackupWrittenForTests(undefined);
  _resetIndexContextProcessLatches();
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  reloadRuntimeConfig();
  invalidate();
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows */ }
});

describe('#867 B4: a first call that writes still sees the imported catalog (sqlite)', () => {
  it('index_add first: list holds the JSON catalog and the new entry', async () => {
    useBackend('sqlite');
    const r = await h('index_add')({ entry: { id: 'new-first', title: 'N', body: 'new', priority: 50, audience: 'all', requirement: 'recommended', categories: ['t'] }, lax: true });
    expect(r.success, JSON.stringify(r)).toBe(true);
    invalidate();
    expect([...ensureLoaded().byId.keys()].sort(), 'the JSON catalog was never imported').toEqual([...IDS, 'new-first'].sort());
  });
});

describe('#867 B3: a first call that bulk-deletes backs up the real catalog (sqlite)', () => {
  it('index_remove first: the backup holds the removed ids', async () => {
    useBackend('sqlite');
    const r = await h('index_remove')({ ids: ['alpha', 'beta'], force: true });
    expect(r.removed, JSON.stringify(r)).toBe(2);
    expect(heldBy(String(r.backupDir)), 'the reported backup does not hold the catalog it deleted from').toEqual(IDS);
  });
});

describe.each<Backend>(['json', 'sqlite'])('#867 S6 survivors: a backup missing an id stops the delete (%s)', (backend) => {
  it('index_remove (M1/M2 assertHeld, M6 ids passed)', async () => {
    useBackend(backend);
    ensureLoaded();
    _setAfterBackupWrittenForTests(p => dropFromBackup(p, 'beta'));
    const r = await h('index_remove')({ ids: ['alpha', 'beta'], force: true });
    expect(r.backupFailed, `a backup without beta was accepted: ${JSON.stringify(r)}`).toBe(true);
    invalidate();
    expect([...ensureLoaded().byId.keys()].sort(), 'deleted without a good backup').toEqual(IDS);
  });

  it('index_purgeArchive (M7 ids passed)', async () => {
    useBackend(backend);
    if (backend === 'json') {
      const s = new JsonFileStore(dir); s.load();
      for (const id of ['alpha', 'beta']) s.archive(id, { archiveReason: 'manual' } as never);
      s.close();
    } else {
      ensureLoaded();
      await h('index_archive')({ ids: ['alpha', 'beta'], reason: 'manual' });
    }
    invalidate();
    _setAfterBackupWrittenForTests(p => dropFromBackup(p, 'alpha'));
    const r = await h('index_purgeArchive')({ ids: ['alpha', 'beta'], force: true });
    expect(r.backupFailed, `a backup without alpha was accepted: ${JSON.stringify(r)}`).toBe(true);
    invalidate();
    expect(listArchivedEntries().map(e => e.id).sort(), 'purged without a good backup').toEqual(['alpha', 'beta']);
  });
});
