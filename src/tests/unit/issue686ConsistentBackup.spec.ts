/**
 * #686: auto-backup writes a consistent snapshot of each sqlite DB, from one
 * process per interval, never under MUTATION=0, and never copies #702's
 * quarantine files. A restored snapshot keeps #683's migrated_at marker, so it
 * is not re-imported from a stale JSON dir.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, spawnSync } from 'child_process';
import { DatabaseSync } from 'node:sqlite';
import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import { runAutoBackupOnce, runScheduledAutoBackup, startAutoBackup, stopAutoBackup } from '../../services/autoBackup';
import { SqliteStore } from '../../services/storage/sqliteStore';
import { ensureLoaded, invalidate, _resetIndexContextProcessLatches } from '../../services/indexContext';
import { MIGRATED_AT_KEY } from '../../services/storage/jsonImportOnce';
import type { InstructionEntry } from '../../models/instruction';

const ENV_KEYS = ['INDEX_SERVER_DIR', 'INDEX_SERVER_BACKUPS_DIR', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH', 'INDEX_SERVER_SQLITE_VEC_PATH',
  'INDEX_SERVER_SQLITE_VEC_ENABLED', 'INDEX_SERVER_MUTATION', 'INDEX_SERVER_AUTO_BACKUP', 'INDEX_SERVER_AUTO_BACKUP_INTERVAL_MS', 'INDEX_SERVER_SQLITE_MIGRATE_ON_START'] as const;
const DIST_AUTO_BACKUP = path.join(__dirname, '../../../dist/services/autoBackup.js');
let saved: Record<string, string | undefined> = {};
let root: string, dir: string, backups: string, dbPath: string, embPath: string;
const open: Array<{ close(): void }> = [];

function entry(id: string, body = `body of ${id}`): InstructionEntry {
  const now = '2026-10-01T00:00:00.000Z';
  return { id, title: `T ${id}`, body, priority: 50, audience: 'all', requirement: 'recommended', categories: ['test'], contentType: 'instruction', sourceHash: '', schemaVersion: '4', createdAt: now, updatedAt: now } as InstructionEntry;
}
const ids = (file: string): string[] => {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return (db.prepare('SELECT id FROM instructions ORDER BY id').all() as { id: string }[]).map(r => r.id); } finally { db.close(); }
};
const integrity = (file: string): string => {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return (db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check; } finally { db.close(); }
};
const metaOf = (file: string, key: string): string | undefined => {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return (db.prepare('SELECT value FROM metadata WHERE key = ?').get(key) as { value: string } | undefined)?.value; } finally { db.close(); }
};
const backupDirs = (): string[] => (fs.existsSync(backups) ? fs.readdirSync(backups).filter(f => f.startsWith('auto-backup-')).sort() : []);

/**
 * A live catalog: marked, with `n` rows written by a connection that stays
 * open, so they are committed but live only in the -wal (no checkpoint yet).
 */
function liveCatalogWithWalRows(n: number): SqliteStore {
  const seed = new SqliteStore(dbPath);
  seed.setMeta(MIGRATED_AT_KEY, '2026-10-01T00:00:00.000Z');
  seed.close();
  const writer = new SqliteStore(dbPath);
  open.push(writer);
  for (let i = 0; i < n; i++) writer.write(entry(`w${String(i).padStart(3, '0')}`));
  return writer;
}

/** embeddings.db with one vector, written by a connection that stays open. */
function liveEmbeddings(): void {
  const db = new DatabaseSync(embPath, { allowExtension: true } as Record<string, unknown>);
  open.push(db);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  (require('sqlite-vec') as { load(d: DatabaseSync): void }).load(db);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE VIRTUAL TABLE embeddings USING vec0(id text primary key, embedding float[4]); CREATE TABLE metadata(key TEXT PRIMARY KEY, value TEXT)');
  db.prepare('INSERT INTO embeddings(id, embedding) VALUES (?, ?)').run('e1', new Float32Array([1, 0, 0, 0]));
}

function setEnv(extra: Record<string, string> = {}): void {
  Object.assign(process.env, {
    INDEX_SERVER_DIR: dir, INDEX_SERVER_BACKUPS_DIR: backups, INDEX_SERVER_STORAGE_BACKEND: 'sqlite', INDEX_SERVER_SQLITE_PATH: dbPath,
    INDEX_SERVER_SQLITE_VEC_PATH: embPath, INDEX_SERVER_SQLITE_VEC_ENABLED: '1', INDEX_SERVER_MUTATION: '1', INDEX_SERVER_AUTO_BACKUP: '1',
    INDEX_SERVER_AUTO_BACKUP_INTERVAL_MS: '3600000', ...extra,
  });
  reloadRuntimeConfig();
}

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue686-'));
  dir = path.join(root, 'catalog'); fs.mkdirSync(dir);
  backups = path.join(root, 'backups');
  dbPath = path.join(root, 'index.db');
  embPath = path.join(root, 'embeddings.db');
  setEnv();
});

afterEach(() => {
  stopAutoBackup();
  for (const h of open.splice(0)) { try { h.close(); } catch { /* closed */ } }
  _resetIndexContextProcessLatches();
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  reloadRuntimeConfig();
  invalidate();
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows may hold a file briefly */ }
});

describe('#686: a backup is a consistent snapshot of each sqlite DB', () => {
  it('the backup index.db, ALONE, passes integrity_check and holds every row committed before it while a writer still holds them in its WAL', () => {
    liveCatalogWithWalRows(40);
    expect(fs.statSync(`${dbPath}-wal`).size, 'precondition: the rows are in the -wal').toBeGreaterThan(0);
    const rawMain = path.join(root, 'raw-main.db');
    fs.copyFileSync(dbPath, rawMain);
    let rawRows = -1;
    try { rawRows = ids(rawMain).length; } catch { rawRows = 0; }
    expect(rawRows, 'precondition: the main file alone does not hold the rows (they live only in the -wal)').toBeLessThan(40);

    const out = runAutoBackupOnce();

    expect(out, 'no backup was written').toBeTruthy();
    const files = fs.readdirSync(out!).sort();
    expect(files, 'the backup is not one self-contained file per DB (no -wal/-shm sidecars)').toEqual(['index.db']);
    // Restore = place that one file; open it on its own, away from any sidecar.
    const restored = path.join(root, 'restored.db');
    fs.copyFileSync(path.join(out!, 'index.db'), restored);
    expect(integrity(restored)).toBe('ok');
    expect(ids(restored), 'rows committed before the backup are missing from it').toEqual(Array.from({ length: 40 }, (_, i) => `w${String(i).padStart(3, '0')}`));
    expect(metaOf(restored, MIGRATED_AT_KEY), "the snapshot dropped #683's migrated_at marker").toBe('2026-10-01T00:00:00.000Z');
  });

  it('embeddings.db is snapshotted too, consistent and queryable (vec0)', () => {
    liveCatalogWithWalRows(1);
    liveEmbeddings();

    const out = runAutoBackupOnce()!;

    expect(fs.readdirSync(out).sort()).toEqual(['embeddings.db', 'index.db']);
    const db = new DatabaseSync(path.join(out, 'embeddings.db'), { readOnly: true, allowExtension: true } as Record<string, unknown>);
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      (require('sqlite-vec') as { load(d: DatabaseSync): void }).load(db);
      expect((db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check).toBe('ok');
      expect(db.prepare('SELECT id FROM embeddings WHERE embedding MATCH ? AND k = 1').all(new Float32Array([1, 0, 0, 0]))).toEqual([{ id: 'e1' }]);
    } finally { db.close(); }
  });
});

describe('#686: quarantine files (#702) never reach a backup', () => {
  it('leftover .corrupt-* / .post-close files beside embeddings.db are not copied', () => {
    liveCatalogWithWalRows(1);
    liveEmbeddings();
    for (const f of ['.corrupt-2026-10-01T00-00-00-000Z', '.corrupt-2026-10-01T00-00-00-000Z-wal', '.corrupt-2026-10-01T00-00-00-000Z.post-close']) fs.writeFileSync(embPath + f, 'x');

    const out = runAutoBackupOnce()!;

    expect(fs.readdirSync(out).sort(), 'a quarantine file was copied into the backup').toEqual(['embeddings.db', 'index.db']);
  });

  it('while a quarantine is in progress (.quarantine-lock), embeddings.db is skipped for that backup', () => {
    liveCatalogWithWalRows(1);
    liveEmbeddings();
    fs.writeFileSync(`${embPath}.quarantine-lock`, `${process.pid}`);

    const out = runAutoBackupOnce()!;

    expect(fs.readdirSync(out).sort(), 'embeddings.db was snapshotted mid-quarantine').toEqual(['index.db']);
  });

  it('#729: a quarantine lock left by a dead process does not skip embeddings.db', () => {
    liveCatalogWithWalRows(1);
    liveEmbeddings();
    const dead = spawnSync(process.execPath, ['-e', '']);
    expect(dead.status, 'precondition: the throwaway process ran').toBe(0);
    fs.writeFileSync(`${embPath}.quarantine-lock`, `${dead.pid}:0 ${os.hostname()} ${new Date().toISOString()} 0123456789abcdef`);

    const out = runAutoBackupOnce()!;

    expect(fs.readdirSync(out).sort(), 'a dead quarantine\'s lock still skipped embeddings.db').toEqual(['embeddings.db', 'index.db']);
  });
});

describe('#686: exactly one process backs up per interval', () => {
  it('two processes ticking in the same interval slot write ONE backup; the next slot writes another', async () => {
    liveCatalogWithWalRows(3);
    const now = Date.now();
    const tick = (at: number) => new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', `process.stdout.write(String(require(${JSON.stringify(DIST_AUTO_BACKUP)}).runScheduledAutoBackup(${at})))`], { env: process.env });
      let out = '', err = '';
      child.stdout.on('data', d => { out += d; });
      child.stderr.on('data', d => { err += d; });
      child.on('exit', code => (code === 0 ? resolve(out) : reject(new Error(`tick exited ${code}: ${err}`))));
    });

    const results = await Promise.all([tick(now), tick(now)]);

    expect(results.filter(r => r !== 'null'), `processes that backed up in one slot: ${JSON.stringify(results)}`).toHaveLength(1);
    expect(backupDirs()).toHaveLength(1);
    await new Promise(r => setTimeout(r, 1100)); // a distinct second, so the stamp differs
    expect(runScheduledAutoBackup(now + 3_600_000), 'the next slot did not back up').toBeTruthy();
    expect(backupDirs()).toHaveLength(2);
  }, 30_000);
});

describe('#686: MUTATION=0 never writes a backup', () => {
  it('runAutoBackupOnce, the scheduled tick and the timer all write nothing', () => {
    liveCatalogWithWalRows(1);
    setEnv({ INDEX_SERVER_MUTATION: '0', INDEX_SERVER_AUTO_BACKUP: '1' });

    expect(runAutoBackupOnce()).toBeNull();
    expect(runScheduledAutoBackup()).toBeNull();
    expect(startAutoBackup(), 'the timer started under MUTATION=0').toBeNull();
    expect(fs.existsSync(backups), 'MUTATION=0 created the backups dir or a claim file').toBe(false);
  });
});

describe('#686 + #683: a restored snapshot is not re-imported from a stale JSON dir', () => {
  it('restoring the backup index.db over a dir of stale JSON files leaves every row as backed up (migrated_at carried)', () => {
    liveCatalogWithWalRows(3);
    const out = runAutoBackupOnce()!;
    for (const h of open.splice(0)) h.close();
    // Restore: the snapshot becomes the catalog DB; the dir holds stale JSON that outnumbers its rows.
    const restoredDb = path.join(root, 'restored-index.db');
    fs.copyFileSync(path.join(out, 'index.db'), restoredDb);
    for (const id of ['w000', 'w001', 'w002', 'x1', 'x2']) fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(entry(id, 'STALE')));
    const dump = (f: string) => { const d = new DatabaseSync(f, { readOnly: true }); try { return JSON.stringify(d.prepare('SELECT * FROM instructions ORDER BY id').all()); } finally { d.close(); } };
    const before = dump(restoredDb);
    setEnv({ INDEX_SERVER_SQLITE_PATH: restoredDb, INDEX_SERVER_SQLITE_MIGRATE_ON_START: '1' });
    _resetIndexContextProcessLatches();
    invalidate();

    const st = ensureLoaded();

    _resetIndexContextProcessLatches();
    expect(dump(restoredDb), 'the restored catalog was re-imported from the stale JSON dir').toBe(before);
    expect(st.byId.get('w000')?.body).toBe('body of w000');
    expect(st.byId.has('x1')).toBe(false);
  });
});
