/**
 * Release review #867 round 3: the SQLite tab's buttons say what they did, or
 * why they did not.
 *
 *  - GET /sqlite/info counts archived entries and kept revisions too, so the
 *    Reset Database confirmation can name everything a reset deletes.
 *  - POST /sqlite/export refusing a folder that holds ids SQLite does not have
 *    is a refusal (409), not a server failure (500), and writes nothing.
 *  - A successful export reports the archived entries it wrote as well.
 *
 * Mounts the real router on a temp SQLite catalog (TS-7, TS-10).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig';
import { _resetIndexContextStateForTests } from '../../../services/indexContext';
import { SqliteStore } from '../../../services/storage/sqliteStore';
import { createSqliteRoutes } from '../../../dashboard/server/routes/sqlite.routes.js';
import type { InstructionEntry } from '../../../models/instruction';

const ENV_KEYS = ['INDEX_SERVER_DIR', 'INDEX_SERVER_BACKUPS_DIR', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH',
  'INDEX_SERVER_SQLITE_VEC_PATH', 'INDEX_SERVER_AUTO_SEED', 'INDEX_SERVER_SQLITE_MIGRATE_ON_START', 'INDEX_SERVER_MUTATION',
  'INDEX_SERVER_ADMIN_API_KEY'] as const;

function entry(id: string, body = `b ${id}`): InstructionEntry {
  const now = '2026-10-01T00:00:00.000Z';
  return { id, title: `T ${id}`, body, priority: 50, audience: 'all', requirement: 'recommended', categories: ['t'], contentType: 'instruction', sourceHash: '', schemaVersion: '4', version: '1.0.0', createdAt: now, updatedAt: now } as InstructionEntry;
}

function count(dbPath: string, table: string): number {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n; } finally { db.close(); }
}

describe('SQLite tab routes report what a button did (#867 round 3)', () => {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  let root = '', dir = '', dbPath = '', base = '';
  let server: http.Server | null = null;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-tab-'));
    dir = path.join(root, 'instructions');
    dbPath = path.join(root, 'data', 'index.db');
    for (const d of [dir, path.dirname(dbPath)]) fs.mkdirSync(d, { recursive: true });
    Object.assign(process.env, {
      INDEX_SERVER_DIR: dir, INDEX_SERVER_BACKUPS_DIR: path.join(root, 'backups'), INDEX_SERVER_STORAGE_BACKEND: 'sqlite',
      INDEX_SERVER_SQLITE_PATH: dbPath, INDEX_SERVER_SQLITE_VEC_PATH: path.join(root, 'data', 'embeddings.db'),
      INDEX_SERVER_AUTO_SEED: '0', INDEX_SERVER_SQLITE_MIGRATE_ON_START: '0', INDEX_SERVER_MUTATION: '1',
    });
    delete process.env.INDEX_SERVER_ADMIN_API_KEY;
    reloadRuntimeConfig();
    _resetIndexContextStateForTests();
    const s = new SqliteStore(dbPath);
    s.load();
    for (const id of ['a', 'b', 'c']) s.write(entry(id));
    s.write(entry('a', 'b a, edited'));
    s.archive('c');
    s.close();
    const app = express();
    app.use(express.json());
    app.use('/api', createSqliteRoutes());
    server = await new Promise<http.Server>((r) => { const srv = app.listen(0, '127.0.0.1', () => r(srv)); });
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
    _resetIndexContextStateForTests();
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    reloadRuntimeConfig();
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows lock */ }
  });

  it('GET /sqlite/info counts active and archived entries, usage and kept revisions', async () => {
    const body = await (await fetch(`${base}/api/sqlite/info`)).json() as { tableStats: Record<string, number> };
    expect(body.tableStats).toMatchObject({
      instructions: 2,
      instructions_archive: 1,
      instruction_revisions: count(dbPath, 'instruction_revisions'),
      usage: count(dbPath, 'usage'),
    });
  });

  it('POST /sqlite/export refuses a folder holding ids SQLite does not have with 409, and writes nothing', async () => {
    fs.writeFileSync(path.join(dir, 'zombie.json'), JSON.stringify(entry('zombie')));
    const res = await fetch(`${base}/api/sqlite/export`, { method: 'POST' });
    const body = await res.json() as { success: boolean; error: string };
    expect(res.status).toBe(409);
    expect(body.success).toBe(false);
    expect(body.error).toMatch(/^Export refused: .*zombie/);
    expect(fs.readdirSync(dir)).toEqual(['zombie.json']);
  });

  it('POST /sqlite/export reports active and archived entries written', async () => {
    const res = await fetch(`${base}/api/sqlite/export`, { method: 'POST' });
    const body = await res.json() as Record<string, unknown>;
    expect(res.status).toBe(200);
    expect(body).toMatchObject({ success: true, exported: 2, archivedExported: 1 });
    expect(body.message).toBe('Exported 2 entries and 1 archived entry to JSON');
  });
});
