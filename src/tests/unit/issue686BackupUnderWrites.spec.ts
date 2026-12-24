/**
 * #686 (Tank's rows; Trinity's are in issue686ConsistentBackup.spec.ts):
 * backups taken while another process keeps writing.
 *
 *  1. A child process inserts rows with ids 1, 2, 3, ... into a WAL database,
 *     one row per transaction, with auto-checkpoint off and a PASSIVE
 *     checkpoint every 25 rows, so the -wal is constantly growing and being
 *     folded back. While it runs, the parent takes snapshots through
 *     snapshotSqliteDb. Every snapshot must be a usable database on its own:
 *     integrity_check is ok and its ids are exactly 1..max, a gap-free prefix
 *     of what the writer committed.
 *  2. Control for row 1: the same check rejects the old raw copy when a
 *     checkpoint lands between copying index.db and copying its -wal. Done
 *     deterministically here, because the race is timing-bound: under row 1's
 *     writer the old copy tore 0-1 of 40 copies when copying index.db was
 *     instant, and 3-15 of 40 when it took 50 ms (Windows and Linux, see #757).
 *  3. POST /sqlite/backup through the real route, while a writer holds rows in
 *     its -wal: the backup directory holds index.db alone, with no -wal or
 *     -shm, and that file holds every committed row.
 */
import { describe, it, expect, afterAll, afterEach } from 'vitest';
import { spawn } from 'child_process';
import express from 'express';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import { createSqliteRoutes } from '../../dashboard/server/routes/sqlite.routes.js';
import { snapshotSqliteDb } from '../../services/storage/sqliteSnapshot';
import { SqliteStore } from '../../services/storage/sqliteStore';
import type { InstructionEntry } from '../../models/instruction';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue686-writes-'));
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }); });

const WRITER = `
  const { DatabaseSync } = require('node:sqlite');
  const fs = require('fs');
  const [dbPath, stopFile] = process.argv.slice(1);
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA wal_autocheckpoint = 0;');
  const ins = db.prepare('INSERT INTO t (id, pad) VALUES (?, ?)');
  const pad = 'x'.repeat(600);
  let id = 0;
  process.stdout.write('ready\\n');
  while (!fs.existsSync(stopFile)) {
    id++;
    ins.run(id, pad);
    if (id % 25 === 0) db.exec('PRAGMA wal_checkpoint(PASSIVE)');
  }
  db.close();
  process.stdout.write('wrote ' + id + '\\n');`;

/**
 * Why a copy of the database is not usable on its own, or null when it is:
 * integrity_check is ok and the ids of t are exactly 1..max. Opening a copy
 * that carries a -wal runs WAL recovery over it, as a restore would.
 */
function tornReason(p: string): string | null {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(p);
    const integrity = (db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check;
    if (integrity !== 'ok') return `integrity_check: ${integrity}`;
    const r = db.prepare('SELECT count(*) n, min(id) lo, max(id) hi FROM t').get() as { n: number; lo: number | null; hi: number | null };
    if (r.n === 0) return 'no rows';
    if (r.lo !== 1 || r.n !== r.hi) return `ids are not a gap-free prefix (count ${r.n}, min ${r.lo}, max ${r.hi})`;
    return null;
  } catch (e) {
    return `unreadable: ${(e as Error).message}`;
  } finally {
    try { db?.close(); } catch { /* already closed */ }
  }
}

function maxId(p: string): number {
  const db = new DatabaseSync(p, { readOnly: true });
  try { return (db.prepare('SELECT max(id) hi FROM t').get() as { hi: number }).hi; } finally { db.close(); }
}

describe('#686: snapshots taken while another process keeps writing', { timeout: 60_000 }, () => {
  it('1. 20 snapshots during continuous inserts and PASSIVE checkpoints: each passes integrity_check and holds a gap-free prefix of ids', async () => {
    const dir = fs.mkdtempSync(path.join(root, 'run-'));
    const dbPath = path.join(dir, 'index.db');
    const stopFile = path.join(dir, 'stop');
    const init = new DatabaseSync(dbPath);
    init.exec('PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, pad TEXT NOT NULL);');
    init.close();

    const writer = spawn(process.execPath, ['-e', WRITER, dbPath, stopFile], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    writer.stdout!.on('data', d => { out += String(d); });
    writer.stderr!.on('data', d => { err += String(d); });
    const exited = new Promise<number | null>(r => writer.once('exit', code => r(code)));
    try {
      const deadline = Date.now() + 10_000;
      while (!out.includes('ready') && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
      // Let the writer get going so the -wal holds frames when the first snapshot runs.
      await new Promise(r => setTimeout(r, 200));

      const snaps: string[] = [];
      for (let i = 0; i < 20; i++) {
        const dest = path.join(dir, `snap-${i}.db`);
        snapshotSqliteDb(dbPath, dest);
        snaps.push(dest);
        await new Promise(r => setTimeout(r, 30));
      }

      for (const s of snaps) expect(tornReason(s), `${path.basename(s)} is not a consistent database`).toBeNull();
      // Not vacuous: the writer kept committing while the snapshots were taken.
      expect(maxId(snaps[snaps.length - 1]), 'the writer made no progress across the snapshots').toBeGreaterThan(maxId(snaps[0]));
    } finally {
      fs.writeFileSync(stopFile, '');
      const code = await exited;
      expect(code, `writer failed: ${err}`).toBe(0);
    }
  });

  it('2. control: the same check rejects a raw 3-file copy that straddles a checkpoint', () => {
    const dir = fs.mkdtempSync(path.join(root, 'control-'));
    const src = path.join(dir, 'live.db');
    const dst = path.join(dir, 'raw.db');
    const db = new DatabaseSync(src);
    try {
      db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE t (id INTEGER PRIMARY KEY, pad TEXT NOT NULL);');
      const ins = db.prepare('INSERT INTO t (id, pad) VALUES (?, ?)');
      let id = 0;
      const write = (n: number) => {
        db.exec('BEGIN');
        for (let i = 0; i < n; i++) ins.run(++id, 'x'.repeat(600));
        db.exec('COMMIT');
      };
      write(200);
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      // The old backup, one file at a time: index.db first ...
      fs.copyFileSync(src, dst);
      // ... while the writer commits, checkpoints, and restarts its -wal ...
      write(200);
      db.exec('PRAGMA wal_checkpoint(PASSIVE)');
      write(20);
      // ... then the -wal and -shm.
      for (const s of ['-wal', '-shm']) fs.copyFileSync(src + s, dst + s);
      expect(tornReason(src), 'precondition: the live database itself is consistent').toBeNull();
    } finally {
      db.close();
    }
    expect(tornReason(dst), 'a raw copy that straddles a checkpoint passed as consistent: row 1 could not catch a torn backup').not.toBeNull();
  });
});

describe('#686: POST /sqlite/backup through the dashboard route', { timeout: 30_000 }, () => {
  const ENV_KEYS = ['INDEX_SERVER_DIR', 'INDEX_SERVER_BACKUPS_DIR', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH',
    'INDEX_SERVER_SQLITE_VEC_PATH', 'INDEX_SERVER_MUTATION', 'INDEX_SERVER_ADMIN_API_KEY'] as const;
  const saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  const cleanup: Array<() => void> = [];
  afterEach(() => {
    for (const c of cleanup.splice(0).reverse()) { try { c(); } catch { /* best effort */ } }
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    reloadRuntimeConfig();
  });

  it('3. with a writer holding rows in its -wal, the backup dir holds index.db alone (no -wal, no -shm) and every committed row', async () => {
    const dir = fs.mkdtempSync(path.join(root, 'route-'));
    const dbPath = path.join(dir, 'index.db');
    const backups = path.join(dir, 'backups');
    fs.mkdirSync(path.join(dir, 'catalog'));
    Object.assign(process.env, {
      INDEX_SERVER_DIR: path.join(dir, 'catalog'), INDEX_SERVER_BACKUPS_DIR: backups, INDEX_SERVER_STORAGE_BACKEND: 'sqlite',
      INDEX_SERVER_SQLITE_PATH: dbPath, INDEX_SERVER_SQLITE_VEC_PATH: path.join(dir, 'embeddings.db'), INDEX_SERVER_MUTATION: '1',
    });
    // Loopback with no admin key configured: dashboardAdminAuth lets the request through.
    delete process.env.INDEX_SERVER_ADMIN_API_KEY;
    reloadRuntimeConfig();

    const writer = new SqliteStore(dbPath);
    cleanup.push(() => writer.close());
    const now = '2026-10-01T00:00:00.000Z';
    const written: string[] = [];
    for (let i = 0; i < 30; i++) {
      const id = `r${String(i).padStart(2, '0')}`;
      writer.write({ id, title: `T ${id}`, body: `body of ${id}`, priority: 50, audience: 'all', requirement: 'recommended', categories: ['test'],
        contentType: 'instruction', sourceHash: '', schemaVersion: '4', createdAt: now, updatedAt: now } as InstructionEntry);
      written.push(id);
    }
    expect(fs.statSync(`${dbPath}-wal`).size, 'precondition: the rows are still in the writer\'s -wal').toBeGreaterThan(0);

    const app = express();
    app.use('/api', createSqliteRoutes());
    const server = await new Promise<http.Server>(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    cleanup.push(() => server.close());
    const port = (server.address() as { port: number }).port;
    const res = await fetch(`http://127.0.0.1:${port}/api/sqlite/backup`, { method: 'POST' });
    const body = await res.json() as { success: boolean; backupDir?: string; error?: string };
    expect({ status: res.status, success: body.success }, `POST /sqlite/backup failed: ${JSON.stringify(body)}`).toEqual({ status: 200, success: true });

    const backupDir = body.backupDir!;
    expect(path.dirname(backupDir), 'the backup was written outside INDEX_SERVER_BACKUPS_DIR').toBe(backups);
    // Listed before anything opens the backup, so no -wal/-shm could come from this test.
    expect(fs.readdirSync(backupDir).sort(), 'the backup is not a single self-contained index.db').toEqual(['index.db']);
    const db = new DatabaseSync(path.join(backupDir, 'index.db'), { readOnly: true });
    try {
      expect((db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check).toBe('ok');
      const ids = (db.prepare('SELECT id FROM instructions ORDER BY id').all() as { id: string }[]).map(r => r.id);
      expect(ids, 'the backup is missing rows the writer had committed').toEqual(written);
    } finally {
      db.close();
    }
  });
});
