/**
 * #759 item 1, the second-process half (Tank's red rows; the in-process rows
 * are in unit/issue759SqliteRestore.spec.ts).
 *
 * A real server process B has the shared catalog DB open and loaded. The
 * dashboard's POST /sqlite/restore runs in this (the test) process, which
 * holds no catalog handle of its own. After the restore:
 *  1. B's next read returns the restored rows, not the catalog it had loaded.
 *  2. A write through B after the restore does not resurrect pre-restore rows:
 *     the DB holds the backup's rows plus B's new one.
 *  B-3 (Morpheus R5): the same for POST /sqlite/reset. B serves 0 rows within
 *     the poll window, and a write through B lands without bringing back a
 *     pre-reset row.
 * Falsify (the issue's): skip the index_version bump and B serves stale data.
 */
import { describe, it, expect, afterEach } from 'vitest';
import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import { createSqliteRoutes } from '../../dashboard/server/routes/sqlite.routes.js';
import { createTestClient, type TestClient } from '../helpers/mcpTestClient.js';
import { createTestContext, waitFor, type ConcurrentTestContext } from './concurrentTestHelpers.js';

const ENV_KEYS = ['INDEX_SERVER_DIR', 'INDEX_SERVER_BACKUPS_DIR', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH',
  'INDEX_SERVER_SQLITE_VEC_PATH', 'INDEX_SERVER_MUTATION', 'INDEX_SERVER_ADMIN_API_KEY'] as const;
const saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));

/** Server B: standalone, bound to the shared DB, with its own state root (as #683's rows). */
async function spawnSqliteServer(ctx: ConcurrentTestContext, dbPath: string): Promise<TestClient> {
  const stateDir = path.join(ctx.tmpDir, 'state-b');
  const instructionsDir = path.join(ctx.tmpDir, 'instructions-b');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(instructionsDir, { recursive: true });
  return createTestClient({
    instructionsDir,
    forceMutation: true,
    extraEnv: {
      INDEX_SERVER_MODE: 'standalone',
      INDEX_SERVER_STATE_DIR: stateDir,
      INDEX_SERVER_STATE_ROOT: stateDir,
      INDEX_SERVER_STORAGE_BACKEND: 'sqlite',
      INDEX_SERVER_SQLITE_PATH: dbPath,
      INDEX_SERVER_SQLITE_MIGRATE_ON_START: '0',
      INDEX_SERVER_AUTO_SEED: '0',
      INDEX_SERVER_AUTO_BACKUP: '0',
      INDEX_SERVER_USAGE_SNAPSHOT_PATH: path.join(stateDir, 'usage-snapshot.json'),
      INDEX_SERVER_DASHBOARD: '0',
      INDEX_SERVER_MEMOIZE: '0',
      INDEX_SERVER_MANIFEST_WRITE: '0',
    },
    connectTimeoutMs: 20_000,
    readinessTimeoutMs: 15_000,
  });
}

const entry = (id: string) => ({ id, title: `Catalog entry ${id}`, body: `Instruction ${id} for the #759 restore rows`, categories: ['issue759'], priority: 50, audience: 'all', requirement: 'optional' });

async function add(client: TestClient, id: string): Promise<void> {
  const res = await client.callToolJSON('index_dispatch', { action: 'add', entry: entry(id), overwrite: true, lax: true });
  expect(res?.error, `add ${id} failed: ${JSON.stringify(res)}`).toBeUndefined();
}
async function serves(client: TestClient, id: string): Promise<boolean> {
  const r = await client.callToolJSON('index_dispatch', { action: 'get', id });
  return !!r?.item && !r?.notFound;
}

function dbIds(dbPath: string): string[] {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return (db.prepare("SELECT id FROM instructions WHERE id LIKE 'r759-%' ORDER BY id").all() as { id: string }[]).map(r => r.id);
  } finally { db.close(); }
}

type Post = (route: string, body?: unknown) => Promise<{ status: number; body: Record<string, unknown> }>;

describe('#759 item 1: POST /sqlite/restore and a second server process', { timeout: 120_000 }, () => {
  let ctx: ConcurrentTestContext | undefined;
  let b: TestClient | undefined;
  let web: http.Server | undefined;

  afterEach(async () => {
    try { await b?.close(); } catch { /* best effort */ }
    b = undefined;
    if (web) await new Promise<void>(r => web!.close(() => r()));
    web = undefined;
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    reloadRuntimeConfig();
    await ctx?.cleanup();
    ctx = undefined;
  });

  /** The dashboard routes in this process and server B, both on one shared DB. */
  async function dashboardAndB(label: string): Promise<{ dbPath: string; b: TestClient; post: Post }> {
    ctx = createTestContext(`i759-${label}-`);
    const dbPath = path.join(ctx.tmpDir, 'shared.db');
    const backups = path.join(ctx.tmpDir, 'backups');
    Object.assign(process.env, {
      INDEX_SERVER_DIR: path.join(ctx.tmpDir, 'instructions-dashboard'), INDEX_SERVER_BACKUPS_DIR: backups,
      INDEX_SERVER_STORAGE_BACKEND: 'sqlite', INDEX_SERVER_SQLITE_PATH: dbPath,
      INDEX_SERVER_SQLITE_VEC_PATH: path.join(ctx.tmpDir, 'embeddings.db'), INDEX_SERVER_MUTATION: '1',
    });
    delete process.env.INDEX_SERVER_ADMIN_API_KEY; // loopback, no key: dashboardAdminAuth lets it through
    reloadRuntimeConfig();
    const app = express();
    app.use(express.json());
    app.use('/api', createSqliteRoutes());
    web = await new Promise<http.Server>(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const api = `http://127.0.0.1:${(web.address() as { port: number }).port}/api`;
    const post: Post = async (route, body) => {
      const res = await fetch(`${api}${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, body: await res.json() as Record<string, unknown> };
    };
    b = await spawnSqliteServer(ctx, dbPath);
    return { dbPath, b, post };
  }

  /** B wrote a, b; backup; B wrote c and has it loaded; the dashboard (this process) restores. */
  async function restoreUnderB(label: string): Promise<{ dbPath: string; b: TestClient }> {
    const { dbPath, b: server, post } = await dashboardAndB(label);
    await add(server, 'r759-a');
    await add(server, 'r759-b');
    const bk = await post('/sqlite/backup');
    expect(bk.body.success, `POST /sqlite/backup failed: ${JSON.stringify(bk.body)}`).toBe(true);
    await add(server, 'r759-c');
    expect(await serves(server, 'r759-c'), 'precondition: B has loaded the post-backup row').toBe(true);

    const rs = await post('/sqlite/restore', { backupName: path.basename(String(bk.body.backupDir)) });
    expect({ status: rs.status, success: rs.body.success }, `POST /sqlite/restore failed: ${JSON.stringify(rs.body)}`).toEqual({ status: 200, success: true });
    return { dbPath, b: server };
  }

  it('1. B\'s next read after the restore returns the restored rows', async () => {
    const { dbPath, b: server } = await restoreUnderB('read');
    expect(dbIds(dbPath), 'the restore reported success, but the DB does not hold the backup\'s rows while B has it open').toEqual(['r759-a', 'r759-b']);
    let stale = true;
    await waitFor(async () => { stale = await serves(server, 'r759-c'); return !stale; }, 5_000, 250);
    expect(stale, 'B still serves r759-c, a row the restore removed, 5 s after the restore').toBe(false);
  });

  it('2. a write through B after the restore does not resurrect pre-restore rows', async () => {
    const { dbPath, b: server } = await restoreUnderB('write');
    await add(server, 'r759-d');
    expect(dbIds(dbPath), 'the DB after the restore and one write through B').toEqual(['r759-a', 'r759-b', 'r759-d']);
  });

  it('B-3. after a reset B serves 0 rows within the poll window, and a write through B resurrects no pre-reset row (R5)', async () => {
    const { dbPath, b: server, post } = await dashboardAndB('reset');
    await add(server, 'r759-a');
    await add(server, 'r759-b');
    expect(await serves(server, 'r759-a'), 'precondition: B has loaded the pre-reset rows').toBe(true);

    const rs = await post('/sqlite/reset');
    expect({ status: rs.status, success: rs.body.success }, `POST /sqlite/reset failed: ${JSON.stringify(rs.body)}`).toEqual({ status: 200, success: true });

    expect(dbIds(dbPath), 'the reset reported success, but the DB still holds pre-reset rows while B has it open').toEqual([]);
    let still: string[] = ['r759-a', 'r759-b'];
    await waitFor(async () => {
      const left: string[] = [];
      for (const id of ['r759-a', 'r759-b']) if (await serves(server, id)) left.push(id);
      still = left;
      return left.length === 0;
    }, 5_000, 250);
    expect(still, 'B still serves pre-reset rows 5 s after the reset').toEqual([]);
    await add(server, 'r759-n');
    expect(dbIds(dbPath), 'the DB after the reset and one write through B: the write was lost, or a pre-reset row came back').toEqual(['r759-n']);
  });
});
