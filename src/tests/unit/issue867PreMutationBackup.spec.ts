/**
 * #867 S1: the backup taken before a bulk remove, an archive purge or a groom
 * purge must hold the entries about to be deleted, on both backends, and a
 * backup that cannot be written (or does not hold them) stops the operation.
 *
 * Before the fix, on SQLite the "backup" zipped INDEX_SERVER_DIR, which under
 * that backend holds no records: a 6-id bulk remove wrote a 0-entry zip and
 * still reported its path. On JSON the zip left out `.archive/`, so a purge's
 * backup did not hold the archived records it purged. Groom purged anyway
 * when its backup failed.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import AdmZip from 'adm-zip';
import { DatabaseSync } from 'node:sqlite';
import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import { getHandler } from '../../server/registry';
import { invalidate, _resetIndexContextProcessLatches, ensureLoaded } from '../../services/indexContext';
import { forceBootstrapConfirmForTests } from '../../services/bootstrapGating';
import { SqliteStore } from '../../services/storage/sqliteStore';
import { JsonFileStore } from '../../services/storage/jsonFileStore';
import { MIGRATED_AT_KEY } from '../../services/storage/jsonImportOnce';
import type { InstructionEntry } from '../../models/instruction';

const ENV_KEYS = ['INDEX_SERVER_DIR', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH', 'INDEX_SERVER_MUTATION', 'INDEX_SERVER_BACKUPS_DIR', 'INDEX_SERVER_MAX_BULK_DELETE', 'INDEX_SERVER_REVISION_HISTORY_ENABLED'] as const;
type Backend = 'json' | 'sqlite';
type Handler = (p?: unknown) => Promise<Record<string, unknown>>;

let saved: Record<string, string | undefined> = {};
let root: string, dir: string, dbPath: string, backups: string;

const IDS = ['bk1', 'bk2', 'bk3', 'bk4', 'bk5', 'bk6'];

function entry(id: string): InstructionEntry {
  const now = '2026-10-01T00:00:00.000Z';
  return { id, title: `T ${id}`, body: `body of ${id}`, priority: 50, audience: 'all', requirement: 'recommended', categories: ['test'], contentType: 'instruction', sourceHash: '', schemaVersion: '4', version: '1.0.0', createdAt: now, updatedAt: now } as InstructionEntry;
}

function seed(backend: Backend, opts: { archive?: boolean } = {}): void {
  if (backend === 'sqlite') {
    const s = new SqliteStore(dbPath);
    for (const id of IDS) s.write(entry(id));
    if (opts.archive) for (const id of IDS) s.archive(id, { archiveReason: 'manual' } as never);
    s.setMeta(MIGRATED_AT_KEY, '2026-10-01T00:00:00.000Z');
    s.close();
  } else {
    const s = new JsonFileStore(dir);
    s.load();
    for (const id of IDS) s.write(entry(id));
    if (opts.archive) for (const id of IDS) s.archive(id, { archiveReason: 'manual' } as never);
    s.close();
  }
}

/** Ids the backup at `p` holds, active or archived, read straight from the file. */
function heldBy(p: string): string[] {
  if (fs.statSync(p).isDirectory()) {
    const db = new DatabaseSync(path.join(p, 'index.db'), { readOnly: true });
    try {
      const a = db.prepare('SELECT id FROM instructions').all() as Array<{ id: string }>;
      const b = db.prepare('SELECT id FROM instructions_archive').all() as Array<{ id: string }>;
      return [...a, ...b].map(r => r.id).sort();
    } finally { db.close(); }
  }
  return new AdmZip(p).getEntries().map(e => e.entryName.replace(/\\/g, '/'))
    .filter(n => /^(\.archive\/)?[^/]+\.json$/.test(n) && !n.startsWith('_'))
    .map(n => path.basename(n, '.json')).filter(id => IDS.includes(id)).sort();
}

function useBackend(backend: Backend, extra: Record<string, string> = {}): void {
  Object.assign(process.env, {
    INDEX_SERVER_DIR: dir, INDEX_SERVER_STORAGE_BACKEND: backend, INDEX_SERVER_SQLITE_PATH: dbPath,
    INDEX_SERVER_MUTATION: '1', INDEX_SERVER_BACKUPS_DIR: backups, INDEX_SERVER_MAX_BULK_DELETE: '5', ...extra,
  });
  reloadRuntimeConfig();
  _resetIndexContextProcessLatches();
  invalidate();
  ensureLoaded();
}

const h = (name: string): Handler => { const fn = getHandler(name) as Handler | undefined; if (!fn) throw new Error(`${name} not registered`); return fn; };

beforeAll(async () => {
  process.env.INDEX_SERVER_MUTATION = '1';
  reloadRuntimeConfig();
  forceBootstrapConfirmForTests('issue867-s1');
  await import('../../services/handlers/instructions.remove.js');
  await import('../../services/handlers/instructions.archive.js');
  await import('../../services/handlers/instructions.groom.js');
});

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue867-s1-'));
  dir = path.join(root, 'catalog');
  fs.mkdirSync(dir);
  dbPath = path.join(root, 'data', 'index.db');
  fs.mkdirSync(path.dirname(dbPath));
  backups = path.join(root, 'backups');
});

afterEach(() => {
  _resetIndexContextProcessLatches();
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  reloadRuntimeConfig();
  invalidate();
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows may hold the DB briefly */ }
});

describe.each<Backend>(['json', 'sqlite'])('#867 S1 pre-mutation backup holds what is deleted (%s)', (backend) => {
  it('bulk index_remove: the backup holds all 6 removed ids', async () => {
    seed(backend);
    useBackend(backend);
    const r = await h('index_remove')({ ids: IDS, force: true });
    expect(r.removed, JSON.stringify(r)).toBe(6);
    expect(typeof r.backupDir).toBe('string');
    expect(heldBy(String(r.backupDir)), 'the safety backup does not hold the removed entries').toEqual(IDS);
  });

  it('bulk index_purgeArchive: the backup holds all 6 purged archived ids', async () => {
    seed(backend, { archive: true });
    useBackend(backend);
    const r = await h('index_purgeArchive')({ ids: IDS, force: true });
    expect(r.purged, JSON.stringify(r)).toBe(6);
    const backupPath = String(r.backupDir ?? r.backupZip ?? '');
    expect(backupPath, JSON.stringify(r)).not.toBe('');
    expect(heldBy(backupPath), 'the safety backup does not hold the purged archived entries').toEqual(IDS);
  });

  it('index_groom purgeArchive: a failed backup stops the purge', async () => {
    seed(backend, { archive: true });
    fs.writeFileSync(backups, 'not a directory'); // mkdir of the backups root fails
    useBackend(backend);
    const r = await h('index_groom')({ ids: IDS, force: true, mode: { purgeArchive: true } });
    expect(r.backupFailed, JSON.stringify(r)).toBe(true);
    invalidate();
    const { listArchivedEntries } = await import('../../services/indexContext.js');
    expect(listArchivedEntries().map((e: InstructionEntry) => e.id).sort(), 'groom purged with no backup').toEqual(IDS);
  });

  it('bulk index_remove: a failed backup stops the remove', async () => {
    seed(backend);
    fs.writeFileSync(backups, 'not a directory');
    useBackend(backend);
    const r = await h('index_remove')({ ids: IDS, force: true });
    expect(r.backupFailed, JSON.stringify(r)).toBe(true);
    invalidate();
    expect([...ensureLoaded().byId.keys()].filter(id => IDS.includes(id)).sort()).toEqual(IDS);
  });
});
