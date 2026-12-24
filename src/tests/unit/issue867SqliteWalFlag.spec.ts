/**
 * Release review (#867) item 6: INDEX_SERVER_SQLITE_WAL was listed as an
 * "experimental" switch, but every SQLite store opens with journal_mode=WAL and
 * nothing reads the setting except the SQLite tab, which echoed it as
 * "WAL Enabled". Setting it to 0 changed the label, not the database.
 */
import { describe, it, expect, afterEach } from 'vitest';
import express from 'express';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import { _resetIndexContextStateForTests } from '../../services/indexContext';
import { SqliteStore } from '../../services/storage/sqliteStore';
import { FLAG_REGISTRY } from '../../services/handlers.dashboardConfig';
import { createSqliteRoutes } from '../../dashboard/server/routes/sqlite.routes.js';

const KEYS = ['INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH', 'INDEX_SERVER_SQLITE_WAL', 'INDEX_SERVER_SQLITE_MIGRATE_ON_START', 'INDEX_SERVER_DIR'] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));

describe('INDEX_SERVER_SQLITE_WAL is described as it is (#867)', () => {
  let root = '';
  afterEach(() => {
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    reloadRuntimeConfig();
    _resetIndexContextStateForTests();
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows */ }
  });

  it('the Configuration panel marks it deprecated, read-only and says WAL is always on', () => {
    const f = FLAG_REGISTRY.find((x) => x.name === 'INDEX_SERVER_SQLITE_WAL')!;
    expect(f.stability).toBe('deprecated');
    expect(f.editable).toBe(false);
    expect(f.description).toMatch(/always/i);
  });

  it('the SQLite tab reports the journal mode the database really uses, even with the setting at 0', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue867-wal-'));
    const dbPath = path.join(root, 'index.db');
    Object.assign(process.env, { INDEX_SERVER_STORAGE_BACKEND: 'sqlite', INDEX_SERVER_SQLITE_PATH: dbPath, INDEX_SERVER_SQLITE_WAL: '0', INDEX_SERVER_SQLITE_MIGRATE_ON_START: '0', INDEX_SERVER_DIR: path.join(root, 'instructions') });
    reloadRuntimeConfig();
    _resetIndexContextStateForTests();
    const s = new SqliteStore(dbPath); s.load(); s.close();
    const app = express();
    app.use('/api', createSqliteRoutes());
    const server = await new Promise<http.Server>((r) => { const srv = app.listen(0, '127.0.0.1', () => r(srv)); });
    try {
      const body = await (await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/sqlite/info`)).json() as { walEnabled: boolean; pragmas: { journalMode: string } };
      expect(body.pragmas.journalMode).toBe('wal');
      expect(body.walEnabled).toBe(true);
    } finally { await new Promise<void>((r) => server.close(() => r())); }
  });
});
