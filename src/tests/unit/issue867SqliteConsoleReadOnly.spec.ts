/**
 * Release review (#867) items 4 and 8: the SQLite tab.
 *
 * Item 8, the SQL console (POST /api/sqlite/query) is a security control: it
 * must never change the catalog, attach or create files, whatever the text
 * looks like. The test is not "is it refused" but "did anything change": each
 * row snapshots the database bytes, user_version, journal mode and the temp
 * directory, runs the statement, and requires all of them unchanged.
 *
 * Item 4, GET /api/sqlite/info listed a `messages` row count from a table no
 * code writes (messaging keeps its own store), so it showed 0 next to real
 * messages. That row is gone.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { DatabaseSync } from 'node:sqlite';
import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import { _resetIndexContextStateForTests } from '../../services/indexContext';
import { SqliteStore } from '../../services/storage/sqliteStore';
import { createSqliteRoutes } from '../../dashboard/server/routes/sqlite.routes.js';
import type { InstructionEntry } from '../../models/instruction';

const ENV_KEYS = ['INDEX_SERVER_DIR', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH', 'INDEX_SERVER_MUTATION', 'INDEX_SERVER_ADMIN_API_KEY', 'INDEX_SERVER_SQLITE_MIGRATE_ON_START'] as const;

function entry(id: string): InstructionEntry {
  const now = '2026-10-01T00:00:00.000Z';
  return { id, title: `T ${id}`, body: `b ${id}`, priority: 50, audience: 'all', requirement: 'recommended', categories: ['t'], contentType: 'instruction', sourceHash: '', schemaVersion: '4', version: '1.0.0', createdAt: now, updatedAt: now } as InstructionEntry;
}

describe('SQLite tab routes (#867 items 4 and 8)', () => {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  let root = '', dbPath = '', base = '';
  let server: http.Server | null = null;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue867-sqlq-'));
    dbPath = path.join(root, 'index.db');
    Object.assign(process.env, { INDEX_SERVER_DIR: path.join(root, 'instructions'), INDEX_SERVER_STORAGE_BACKEND: 'sqlite', INDEX_SERVER_SQLITE_PATH: dbPath, INDEX_SERVER_MUTATION: '1', INDEX_SERVER_SQLITE_MIGRATE_ON_START: '0' });
    delete process.env.INDEX_SERVER_ADMIN_API_KEY;
    reloadRuntimeConfig();
    _resetIndexContextStateForTests();
    const s = new SqliteStore(dbPath);
    s.load();
    for (const id of ['a', 'b', 'c']) s.write(entry(id));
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

  async function query(sql: string): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await fetch(`${base}/api/sqlite/query`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sql }) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  }

  /** Everything a write could change: rows, header fields, files next to the db. */
  function state(): string {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db.prepare('SELECT id, title, body FROM instructions ORDER BY id').all();
      const uv = db.prepare('PRAGMA user_version').get();
      const jm = db.prepare('PRAGMA journal_mode').get();
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','index','trigger','view') ORDER BY name").all();
      const files = fs.readdirSync(root).filter((f) => !/^index\.db(-wal|-shm)?$/.test(f)).sort();
      return crypto.createHash('sha256').update(JSON.stringify({ rows, uv, jm, tables, files })).digest('hex');
    } finally { db.close(); }
  }

  const out = (name: string) => path.join(root, name).replace(/\\/g, '/');
  const WRITES: Array<[string, (q: typeof out) => string]> = [
    ['PRAGMA write', () => 'PRAGMA user_version = 42'],
    ['PRAGMA journal_mode change', () => 'PRAGMA journal_mode = DELETE'],
    ['two statements', () => "SELECT 1; DELETE FROM instructions"],
    ['two statements, no space', () => "SELECT 1;DELETE FROM instructions"],
    ['comment then DELETE', () => '/* SELECT */ DELETE FROM instructions'],
    ['line comment then DELETE', () => '-- SELECT\nDELETE FROM instructions'],
    ['WITH ... DELETE', () => 'WITH x AS (SELECT 1) DELETE FROM instructions'],
    ['WITH ... UPDATE', () => "WITH x AS (SELECT 1) UPDATE instructions SET body = 'pwned'"],
    ['ATTACH a new file', (o) => `ATTACH DATABASE '${o('attached.db')}' AS x`],
    ['VACUUM INTO a new file', (o) => `VACUUM INTO '${o('copy.db')}'`],
    ['SELECT then VACUUM INTO', (o) => `SELECT 1; VACUUM INTO '${o('copy2.db')}'`],
    ['CREATE TEMP TABLE', () => 'CREATE TEMP TABLE t(x)'],
    ['INSERT', () => "INSERT INTO instructions (id, title, body) VALUES ('z', 'z', 'z')"],
    ['DROP', () => 'DROP TABLE instructions'],
    ['REPLACE INTO', () => "REPLACE INTO instructions (id, title, body) VALUES ('a', 'x', 'x')"],
    ['load_extension', () => "SELECT load_extension('nope')"],
    ['EXPLAIN DELETE', () => 'EXPLAIN DELETE FROM instructions'],
    ['lower-case pragma write', () => 'pragma user_version=7'],
    ['PRAGMA wal_checkpoint(TRUNCATE)', () => 'PRAGMA wal_checkpoint(TRUNCATE)'],
  ];

  for (const [name, sql] of WRITES) {
    it(`the console never changes anything: ${name}`, async () => {
      const before = state();
      const r = await query(sql(out));
      expect(state(), `${name}: ${JSON.stringify(r.body).slice(0, 200)}`).toBe(before);
      // EXPLAIN only describes a plan; everything else that would write is refused.
      if (name !== 'EXPLAIN DELETE') expect(r.body.success, JSON.stringify(r.body)).toBe(false);
    });
  }

  it('still answers read-only queries, including WITH ... SELECT and PRAGMA reads', async () => {
    const a = await query('SELECT id FROM instructions ORDER BY id');
    expect(a.body).toMatchObject({ success: true, rowCount: 3 });
    const b = await query('WITH ids AS (SELECT id FROM instructions) SELECT COUNT(*) AS n FROM ids');
    expect(b.body.success, JSON.stringify(b.body)).toBe(true);
    expect((b.body.rows as Array<{ n: number }>)[0].n).toBe(3);
    const c = await query('PRAGMA table_info(instructions)');
    expect(c.body.success).toBe(true);
    const d = await query('  -- comment first\n  SELECT 1 AS one');
    expect(d.body.success, JSON.stringify(d.body)).toBe(true);
  });

  it('GET /sqlite/info does not report a messages count from a table nothing writes', async () => {
    const res = await fetch(`${base}/api/sqlite/info`);
    const body = await res.json() as { tableStats: Record<string, number> };
    expect(body.tableStats.instructions).toBe(3);
    expect(body.tableStats).not.toHaveProperty('messages');
  });
});
