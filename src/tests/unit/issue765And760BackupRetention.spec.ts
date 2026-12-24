/**
 * #765: backup names had minute resolution
 * (`toISOString().replace(/[:.]/g, '').replace('T', '-').slice(0, 15)`, the
 * date's dashes use up the slice), so backups in one minute got `-1`, `-2`
 * suffixes, and prune sorted the names lexicographically: `-` (0x2d) sorts
 * before `.` (0x2e), so the newer suffixed backups sorted ahead of the older
 * base and were pruned first. The same stamp named the manual-backup-*,
 * pre-restore-* and pre-reset-* directories with no collision check, so a
 * second one in the same minute was written over the first (the snapshot
 * renames into place): a second restore within a minute replaced the safety
 * copy of the original catalog with a copy of the first restore.
 *   1. An auto-backup name carries the second and millisecond it was taken.
 *   2. Three auto-backups a few seconds apart in one minute, maxCount=2: the
 *      oldest is pruned (the issue's row).
 *   3. Three auto-backups at the same instant (suffixed), maxCount=2: the
 *      oldest is pruned. Falsified by restoring the lexicographic sort.
 *   4. Legacy minute-stamp names already on disk prune oldest first.
 *   5-8. Two manual backups, restores, resets, or panel restores at the same
 *      instant keep two distinct directories; neither overwrites the other.
 *  12-13. The panel lists sqlite backup directories (auto-, manual-,
 *      pre-restore-, pre-reset-), but its restore copied their *.json (none)
 *      and reported success. A directory holding index.db now restores through
 *      the shared primitive, and is refused under the JSON backend.
 *
 * #760 (Morpheus's ruling): embeddings.db is regenerable and large (~128.6 MB
 * at 10k entries), so its snapshots get their own retention,
 * INDEX_SERVER_AUTO_BACKUP_EMBEDDINGS_MAX_COUNT, default 2. index.db retention
 * is unchanged. A restore never depends on a pruned embeddings snapshot:
 * restoring index.db without one restores the catalog and schedules the
 * embedding rebuild.
 *   9. N auto-backups: index.db kept in maxCount, embeddings.db in the newest 2.
 *  10. The env var sets the embeddings count independently of maxCount.
 *  11. POST /sqlite/restore of a backup whose embeddings.db was pruned: the
 *      catalog is restored, and the embedding rebuild is scheduled.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import { runAutoBackupOnce } from '../../services/autoBackup';
import { SqliteStore } from '../../services/storage/sqliteStore';
import { closeStoreHandles } from '../../services/storage/storeHandles';
import { invalidate, _resetIndexContextProcessLatches } from '../../services/indexContext';
import { createSqliteRoutes } from '../../dashboard/server/routes/sqlite.routes.js';
import { AdminPanel } from '../../dashboard/server/AdminPanel';
import type { InstructionEntry } from '../../models/instruction';

/** Row 11's seam: the rebuild a restore schedules, recorded instead of run. */
const rebuild = vi.hoisted(() => ({ reasons: [] as string[] }));
vi.mock('../../services/embeddingTrigger', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../services/embeddingTrigger')>();
  return { ...real, scheduleEmbeddingComputeAfterImport: (reason: string) => { rebuild.reasons.push(reason); } };
});

const ENV_KEYS = ['INDEX_SERVER_DIR', 'INDEX_SERVER_BACKUPS_DIR', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH',
  'INDEX_SERVER_SQLITE_VEC_PATH', 'INDEX_SERVER_SQLITE_VEC_ENABLED', 'INDEX_SERVER_MUTATION', 'INDEX_SERVER_ADMIN_API_KEY',
  'INDEX_SERVER_AUTO_SEED', 'INDEX_SERVER_SQLITE_MIGRATE_ON_START', 'INDEX_SERVER_AUTO_BACKUP_MAX_COUNT',
  'INDEX_SERVER_AUTO_BACKUP_EMBEDDINGS_MAX_COUNT'] as const;
const saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));

const TMP = path.join(process.cwd(), 'tmp');
/** 2026-11-20T02:00:10.000Z: ten seconds into a minute, so +20 s stays inside it. */
const T0 = Date.UTC(2026, 10, 20, 2, 0, 10, 0);
let sandbox = '', catalogDir = '', backups = '', dbPath = '', embPath = '';
let server: http.Server | null = null;
let base = '';

function entry(id: string): InstructionEntry {
  const now = '2026-11-01T00:00:00.000Z';
  return { id, title: `T ${id}`, body: `body of ${id}`, priority: 50, audience: 'all', requirement: 'recommended', categories: ['test'], contentType: 'instruction', sourceHash: '', schemaVersion: '4', createdAt: now, updatedAt: now } as InstructionEntry;
}

function setEnv(extra: Record<string, string> = {}): void {
  Object.assign(process.env, {
    INDEX_SERVER_DIR: catalogDir, INDEX_SERVER_BACKUPS_DIR: backups, INDEX_SERVER_STORAGE_BACKEND: 'json',
    INDEX_SERVER_SQLITE_PATH: dbPath, INDEX_SERVER_SQLITE_VEC_PATH: embPath, INDEX_SERVER_SQLITE_VEC_ENABLED: '1',
    INDEX_SERVER_MUTATION: '1', INDEX_SERVER_AUTO_SEED: '0', INDEX_SERVER_SQLITE_MIGRATE_ON_START: '0', ...extra,
  });
  delete process.env.INDEX_SERVER_ADMIN_API_KEY; // loopback, no key: dashboardAdminAuth lets the request through
  reloadRuntimeConfig();
  _resetIndexContextProcessLatches();
  invalidate();
}

/** Write rows into a catalog DB through a connection opened and closed here. */
function writeRows(p: string, ids: string[]): void {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const s = new SqliteStore(p);
  try { for (const id of ids) s.write(entry(id)); } finally { s.close(); }
}
function dbIds(p: string): string[] {
  const db = new DatabaseSync(p, { readOnly: true });
  try { return (db.prepare('SELECT id FROM instructions ORDER BY id').all() as { id: string }[]).map(r => r.id); } finally { db.close(); }
}
/** A plain sqlite file at the embeddings path: what the snapshot copies needs no sqlite-vec. */
function liveEmbeddings(): void {
  const db = new DatabaseSync(embPath);
  try { db.exec('CREATE TABLE IF NOT EXISTS vectors (id TEXT PRIMARY KEY, v BLOB)'); } finally { db.close(); }
}

const autoBackups = (): string[] => fs.readdirSync(backups).filter(f => f.startsWith('auto-backup-')).sort();
const dirsOf = (prefix: string): string[] => (fs.existsSync(backups) ? fs.readdirSync(backups).filter(d => d.startsWith(prefix)) : []);

/** One auto-backup at `at` (the clock is frozen there); returns its basename. */
function autoBackupAt(at: number): string {
  vi.setSystemTime(at);
  const out = runAutoBackupOnce();
  expect(out, `no auto-backup was written at ${new Date(at).toISOString()}`).toBeTruthy();
  return path.basename(out!);
}

async function post(route: string, body?: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${base}/api${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}
async function startRoutes(): Promise<void> {
  const app = express();
  app.use(express.json());
  app.use('/api', createSqliteRoutes());
  server = await new Promise<http.Server>(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

beforeEach(() => {
  fs.mkdirSync(TMP, { recursive: true });
  sandbox = fs.mkdtempSync(path.join(TMP, 'issue765-760-'));
  catalogDir = path.join(sandbox, 'catalog');
  backups = path.join(sandbox, 'backups');
  dbPath = path.join(sandbox, 'db', 'index.db');
  embPath = path.join(sandbox, 'db', 'embeddings.db');
  fs.mkdirSync(catalogDir, { recursive: true });
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.writeFileSync(path.join(catalogDir, 'r765-a.json'), JSON.stringify(entry('r765-a')));
  rebuild.reasons.length = 0;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
});

afterEach(async () => {
  vi.useRealTimers();
  if (server) await new Promise<void>(r => server!.close(() => r()));
  server = null;
  _resetIndexContextProcessLatches();
  closeStoreHandles();
  invalidate();
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  reloadRuntimeConfig();
  try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* Windows may hold a file briefly; the dir is under tmp/ */ }
});

describe('#765: auto-backup names and prune order', { timeout: 30_000 }, () => {
  it('1. an auto-backup name carries the second and millisecond it was taken', () => {
    setEnv();
    expect(autoBackupAt(Date.UTC(2026, 10, 20, 2, 0, 30, 123))).toBe('auto-backup-2026-11-20-020030-123.zip');
  });

  it('2. three auto-backups seconds apart in one minute, maxCount=2: the oldest is pruned, the newest two kept', () => {
    setEnv({ INDEX_SERVER_AUTO_BACKUP_MAX_COUNT: '2' });
    const made = [autoBackupAt(T0), autoBackupAt(T0 + 10_000), autoBackupAt(T0 + 20_000)];
    expect(autoBackups(), `created in order ${JSON.stringify(made)}`).toEqual([made[1], made[2]].sort());
  });

  it('3. three auto-backups at the same instant (suffixed), maxCount=2: the oldest is pruned, the newest two kept', () => {
    setEnv({ INDEX_SERVER_AUTO_BACKUP_MAX_COUNT: '2' });
    const made = [autoBackupAt(T0), autoBackupAt(T0), autoBackupAt(T0)];
    expect(new Set(made).size, `fixture: three distinct names ${JSON.stringify(made)}`).toBe(3);
    expect(autoBackups(), `created in order ${JSON.stringify(made)}`).toEqual([made[1], made[2]].sort());
  });

  it('4. legacy minute-stamp names already on disk prune oldest first (base, then -1, then -2)', () => {
    setEnv({ INDEX_SERVER_AUTO_BACKUP_MAX_COUNT: '3' });
    fs.mkdirSync(backups, { recursive: true });
    const legacy = ['auto-backup-2026-10-11-0200.zip', 'auto-backup-2026-10-11-0200-1.zip', 'auto-backup-2026-10-11-0200-2.zip'];
    for (const f of legacy) fs.writeFileSync(path.join(backups, f), 'legacy');
    const made = autoBackupAt(T0);
    expect(autoBackups(), 'the legacy base (the oldest) was not the one pruned').toEqual([legacy[1], legacy[2], made].sort());
  });
});

describe('#765: same-instant manual backups and safety copies never overwrite each other', { timeout: 30_000 }, () => {
  beforeEach(async () => {
    setEnv({ INDEX_SERVER_STORAGE_BACKEND: 'sqlite' });
    await startRoutes();
  });

  it('5. two POST /sqlite/backup at the same instant write two directories', async () => {
    writeRows(dbPath, ['r765-a']);
    const a = await post('/sqlite/backup');
    writeRows(dbPath, ['r765-b']);
    const b = await post('/sqlite/backup');
    expect([a.status, b.status], JSON.stringify([a.body, b.body])).toEqual([200, 200]);
    expect(b.body.backupDir, 'the second manual backup was written over the first').not.toBe(a.body.backupDir);
    expect([dbIds(path.join(String(a.body.backupDir), 'index.db')), dbIds(path.join(String(b.body.backupDir), 'index.db'))])
      .toEqual([['r765-a'], ['r765-a', 'r765-b']]);
  });

  it('6. two POST /sqlite/restore at the same instant keep both pre-restore copies; the original catalog survives', async () => {
    writeRows(path.join(backups, 'manual-src', 'index.db'), ['r765-a']);
    writeRows(dbPath, ['r765-a', 'r765-b']);
    for (let i = 0; i < 2; i++) {
      const r = await post('/sqlite/restore', { backupName: 'manual-src' });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
    }
    const copies = dirsOf('pre-restore-').map(d => dbIds(path.join(backups, d, 'index.db')));
    expect(copies.map(c => c.join(',')).sort(), 'a pre-restore copy was overwritten: the original catalog (a,b) is gone')
      .toEqual(['r765-a', 'r765-a,r765-b']);
  });

  it('7. two POST /sqlite/reset at the same instant keep both pre-reset copies', async () => {
    writeRows(dbPath, ['r765-a', 'r765-b']);
    for (let i = 0; i < 2; i++) {
      const r = await post('/sqlite/reset');
      expect(r.status, JSON.stringify(r.body)).toBe(200);
    }
    const copies = dirsOf('pre-reset-').map(d => dbIds(path.join(backups, d, 'index.db')));
    expect(copies.map(c => c.join(',')).sort(), 'a pre-reset copy was overwritten: the original catalog (a,b) is gone')
      .toEqual(['', 'r765-a,r765-b']);
  });

  it('8. two AdminPanel restores of a sqlite backup zip at the same instant keep both pre-restore copies', async () => {
    writeRows(dbPath, ['r765-a']);
    const panel = new AdminPanel();
    const made = await panel.performBackup();
    expect(made.success, `performBackup failed: ${made.message}`).toBe(true);
    writeRows(dbPath, ['r765-b']);
    for (let i = 0; i < 2; i++) {
      const r = await panel.restoreBackup(made.backupId!);
      expect(r.success, `restoreBackup failed: ${r.message}`).toBe(true);
    }
    const copies = dirsOf('pre-restore-').map(d => dbIds(path.join(backups, d, 'index.db')));
    expect(copies.map(c => c.join(',')).sort(), 'a pre-restore copy was overwritten: the original catalog (a,b) is gone')
      .toEqual(['r765-a', 'r765-a,r765-b']);
  });

  it('12. an AdminPanel restore of a sqlite auto-backup directory restores its catalog through the shared primitive', async () => {
    writeRows(dbPath, ['r765-a']);
    const made = autoBackupAt(T0);
    writeRows(dbPath, ['r765-b']);
    const r = await new AdminPanel().restoreBackup(made);
    expect({ success: r.success, restored: r.restored }, r.message).toEqual({ success: true, restored: 1 });
    expect(dbIds(dbPath), 'the panel copied the directory\'s *.json (none) and left the catalog as it was').toEqual(['r765-a']);
    expect(dirsOf('pre-restore-').map(d => dbIds(path.join(backups, d, 'index.db')).join(',')), 'no snapshot safety copy of the live catalog')
      .toEqual(['r765-a,r765-b']);
  });

  it('13. under the JSON backend, an AdminPanel restore of a sqlite backup directory is refused and nothing changes', async () => {
    writeRows(path.join(backups, 'auto-backup-2026-11-20-020000-000', 'index.db'), ['r765-z']);
    setEnv(); // json
    const r = await new AdminPanel().restoreBackup('auto-backup-2026-11-20-020000-000');
    expect(r.success, r.message).toBe(false);
    expect(r.message).toMatch(/holds a sqlite catalog \(index\.db\)/);
    expect(fs.readdirSync(catalogDir), 'the JSON catalog was touched').toEqual(['r765-a.json']);
  });
});

describe('#760: embeddings.db snapshots have their own retention', { timeout: 30_000 }, () => {
  /** Four sqlite auto-backups 10 s apart, a row added before each; returns the names oldest first. */
  function fourBackups(): string[] {
    liveEmbeddings();
    const made: string[] = [];
    for (let i = 0; i < 4; i++) {
      writeRows(dbPath, [`r760-${i}`]);
      made.push(autoBackupAt(T0 + i * 10_000));
    }
    return made;
  }
  const holds = (name: string, file: string): boolean => fs.existsSync(path.join(backups, name, file));

  it('9. N auto-backups: index.db kept in maxCount (3), embeddings.db only in the newest 2 (the default)', () => {
    setEnv({ INDEX_SERVER_STORAGE_BACKEND: 'sqlite', INDEX_SERVER_AUTO_BACKUP_MAX_COUNT: '3' });
    const made = fourBackups();
    const kept = made.slice(1);
    expect(autoBackups(), 'index.db retention changed').toEqual(kept);
    expect(kept.map(n => holds(n, 'index.db')), 'a kept backup lost its index.db').toEqual([true, true, true]);
    expect(kept.map(n => holds(n, 'embeddings.db')), `embeddings.db per kept backup, oldest first: ${JSON.stringify(kept)}`).toEqual([false, true, true]);
  });

  it('10. INDEX_SERVER_AUTO_BACKUP_EMBEDDINGS_MAX_COUNT=1 keeps embeddings.db in the newest backup only', () => {
    setEnv({ INDEX_SERVER_STORAGE_BACKEND: 'sqlite', INDEX_SERVER_AUTO_BACKUP_MAX_COUNT: '3', INDEX_SERVER_AUTO_BACKUP_EMBEDDINGS_MAX_COUNT: '1' });
    const kept = fourBackups().slice(1);
    expect(autoBackups()).toEqual(kept);
    expect(kept.map(n => holds(n, 'embeddings.db')), `embeddings.db per kept backup, oldest first: ${JSON.stringify(kept)}`).toEqual([false, false, true]);
  });

  it('11. POST /sqlite/restore of a backup whose embeddings.db was pruned restores the catalog and schedules the embedding rebuild', async () => {
    setEnv({ INDEX_SERVER_STORAGE_BACKEND: 'sqlite', INDEX_SERVER_AUTO_BACKUP_MAX_COUNT: '3' });
    const oldestKept = fourBackups()[1];
    // As row 9's prune leaves it; removed here so this row measures the restore alone.
    fs.rmSync(path.join(backups, oldestKept, 'embeddings.db'), { force: true });
    expect(fs.readdirSync(path.join(backups, oldestKept)), 'fixture: the restored backup holds index.db alone').toEqual(['index.db']);
    await startRoutes();

    const r = await post('/sqlite/restore', { backupName: oldestKept });

    expect({ status: r.status, success: r.body.success }, JSON.stringify(r.body)).toEqual({ status: 200, success: true });
    expect(dbIds(dbPath), 'the catalog was not restored to the backup').toEqual(['r760-0', 'r760-1']);
    expect(rebuild.reasons, 'the restore did not schedule the embedding rebuild').toEqual([`restore:${oldestKept}`]);
  });
});
