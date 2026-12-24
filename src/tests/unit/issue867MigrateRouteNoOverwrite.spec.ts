/**
 * #867 S2: POST /api/sqlite/migrate must never write INDEX_SERVER_DIR over a
 * SQLite catalog that already holds data.
 *
 * Before the fix the route ran migrateJsonToSqlite without insertOnly on every
 * call. After the startup import, a second call overwrote an entry edited in
 * SQLite with its stale JSON body, re-created an entry removed in SQLite, and
 * made an archived entry active again beside its archive row, and answered
 * `success: true`.
 *
 * Now the route is the same governed one-time import the server runs at start
 * (jsonImportOnce): it imports into an empty, unmarked DB once and otherwise
 * refuses with 409, pointing at index_import.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import { _resetIndexContextStateForTests } from '../../services/indexContext';
import { SqliteStore } from '../../services/storage/sqliteStore';
import { createSqliteRoutes } from '../../dashboard/server/routes/sqlite.routes.js';
import type { InstructionEntry } from '../../models/instruction';

const ENV_KEYS = ['INDEX_SERVER_DIR', 'INDEX_SERVER_BACKUPS_DIR', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH',
  'INDEX_SERVER_SQLITE_VEC_PATH', 'INDEX_SERVER_AUTO_SEED', 'INDEX_SERVER_SQLITE_MIGRATE_ON_START', 'INDEX_SERVER_MUTATION',
  'INDEX_SERVER_ADMIN_API_KEY'] as const;

function instruction(id: string, body: string): InstructionEntry {
  const now = '2026-10-01T00:00:00.000Z';
  return { id, title: `T ${id}`, body, priority: 50, audience: 'all', requirement: 'optional', categories: ['test'],
    contentType: 'instruction', createdAt: now, updatedAt: now, schemaVersion: '4', sourceHash: '' } as InstructionEntry;
}

function rows(dbPath: string): { active: Record<string, string>; archived: string[] } {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const active = Object.fromEntries((db.prepare('SELECT id, body FROM instructions').all() as Array<{ id: string; body: string }>).map(r => [r.id, r.body]));
    const archived = (db.prepare('SELECT id FROM instructions_archive').all() as Array<{ id: string }>).map(r => r.id).sort();
    return { active, archived };
  } finally { db.close(); }
}

describe('#867 S2: POST /sqlite/migrate never overwrites a SQLite catalog', () => {
  const saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  let root: string, dir: string, dbPath: string;
  const cleanup: Array<() => void> = [];

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue867-s2-'));
    dir = path.join(root, 'instructions');
    dbPath = path.join(root, 'data', 'index.db');
    for (const d of [dir, path.dirname(dbPath)]) fs.mkdirSync(d, { recursive: true });
    Object.assign(process.env, {
      INDEX_SERVER_DIR: dir, INDEX_SERVER_BACKUPS_DIR: path.join(root, 'backups'), INDEX_SERVER_STORAGE_BACKEND: 'sqlite',
      INDEX_SERVER_SQLITE_PATH: dbPath, INDEX_SERVER_SQLITE_VEC_PATH: path.join(root, 'data', 'embeddings.db'),
      INDEX_SERVER_AUTO_SEED: '0', INDEX_SERVER_SQLITE_MIGRATE_ON_START: '0', INDEX_SERVER_MUTATION: '1',
    });
    delete process.env.INDEX_SERVER_ADMIN_API_KEY; // loopback, no key: dashboardAdminAuth lets the request through
    reloadRuntimeConfig();
    _resetIndexContextStateForTests();
  });

  afterEach(() => {
    for (const c of cleanup.splice(0).reverse()) { try { c(); } catch { /* best effort */ } }
    _resetIndexContextStateForTests();
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    reloadRuntimeConfig();
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows lock */ }
  });

  async function migrate(): Promise<{ status: number; body: Record<string, unknown> }> {
    const app = express();
    app.use('/api', createSqliteRoutes());
    const server = await new Promise<http.Server>(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    cleanup.push(() => server.close());
    const port = (server.address() as { port: number }).port;
    const res = await fetch(`http://127.0.0.1:${port}/api/sqlite/migrate`, { method: 'POST' });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  }

  const writeJson = (e: InstructionEntry) => fs.writeFileSync(path.join(dir, `${e.id}.json`), JSON.stringify(e, null, 2));

  it('a second call after the import refuses and leaves edits, removals and archives alone', async () => {
    for (const id of ['keep', 'gone', 'arch']) writeJson(instruction(id, `${id} v1`));
    const first = await migrate();
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.migrated).toBe(3);

    const s = new SqliteStore(dbPath);
    s.load();
    s.write(instruction('keep', 'keep v2 edited in sqlite'));
    s.remove('gone');
    s.archive('arch', { archiveReason: 'manual' } as never);
    s.close();
    const before = rows(dbPath);

    const second = await migrate();
    expect(second.status, `the stale JSON was written over SQLite: ${JSON.stringify(second.body)}`).toBe(409);
    expect(String(second.body.error)).toMatch(/index_import/);
    expect(rows(dbPath), 'the catalog changed').toEqual(before);
  });

  it('an unmarked DB that already holds rows is not overwritten either', async () => {
    const s = new SqliteStore(dbPath);
    s.load();
    s.write(instruction('keep', 'sqlite body'));
    s.close();
    writeJson(instruction('keep', 'stale json body'));
    writeJson(instruction('extra', 'only in json'));
    const before = rows(dbPath);

    const r = await migrate();
    expect(r.status, JSON.stringify(r.body)).toBe(409);
    expect(rows(dbPath), 'the catalog changed').toEqual(before);
  });
});
