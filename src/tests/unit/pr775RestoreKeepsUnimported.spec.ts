/**
 * #775 re-gate item 1 (Morpheus's re-gate comment at ef08bd3; items 2–5 are in
 * storage/migrationEngine.pr775.spec.ts): under the SQLite backend a backup
 * restore re-ingests the extracted JSON and then deletes it. It deleted every
 * per-instruction file whenever the ingest had zero errors, including files
 * the migration skipped (bundle files, and files over INDEX_SERVER_MAX_FILES),
 * so those ids ended up neither in the DB nor on disk while restore reported
 * success. Only files whose ids were migrated may be deleted, and `skipped`
 * must be surfaced in the restore result (`sqliteIngest.skipped`) and in the
 * POST /sqlite/migrate response.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import { _resetIndexContextStateForTests } from '../../services/indexContext';
import { createZipBackupWithManifest } from '../../services/backupZip';
import { SqliteStore } from '../../services/storage/sqliteStore';
import { AdminPanel } from '../../dashboard/server/AdminPanel';
import { createSqliteRoutes } from '../../dashboard/server/routes/sqlite.routes.js';
import { createAdminRoutes } from '../../dashboard/server/routes/admin.routes.js';
import { MetricsCollector } from '../../dashboard/server/MetricsCollector.js';

const ENV_KEYS = ['INDEX_SERVER_DIR', 'INDEX_SERVER_BACKUPS_DIR', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH',
  'INDEX_SERVER_SQLITE_VEC_PATH', 'INDEX_SERVER_AUTO_SEED', 'INDEX_SERVER_SQLITE_MIGRATE_ON_START', 'INDEX_SERVER_MAX_FILES',
  'INDEX_SERVER_MUTATION', 'INDEX_SERVER_ADMIN_API_KEY'] as const;

function instruction(id: string): Record<string, unknown> {
  const now = '2026-10-01T00:00:00.000Z';
  return {
    id, title: `Test instruction ${id}`, body: `Body for ${id}`, priority: 50, audience: 'all', requirement: 'optional',
    categories: ['test'], contentType: 'instruction', createdAt: now, updatedAt: now, schemaVersion: '4',
  };
}

/** Every instruction id held by a .json file in dir (single-entry or bundle). */
function idsOnDisk(dir: string): Set<string> {
  const ids = new Set<string>();
  for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.json') && !n.startsWith('_'))) {
    const v = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as unknown;
    for (const e of Array.isArray(v) ? v : [v]) if (e && typeof (e as { id?: unknown }).id === 'string') ids.add((e as { id: string }).id);
  }
  return ids;
}

describe('#775 item 1: SQLite restore deletes only the files it ingested', () => {
  const saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  let root: string;
  let instructionsDir: string;
  let backupsDir: string;
  let sqlitePath: string;
  const cleanup: Array<() => void> = [];

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pr775-restore-'));
    instructionsDir = path.join(root, 'instructions');
    backupsDir = path.join(root, 'backups');
    sqlitePath = path.join(root, 'data', 'index.db');
    for (const d of [instructionsDir, backupsDir, path.dirname(sqlitePath)]) fs.mkdirSync(d, { recursive: true });
    Object.assign(process.env, {
      INDEX_SERVER_DIR: instructionsDir, INDEX_SERVER_BACKUPS_DIR: backupsDir, INDEX_SERVER_STORAGE_BACKEND: 'sqlite',
      INDEX_SERVER_SQLITE_PATH: sqlitePath, INDEX_SERVER_SQLITE_VEC_PATH: path.join(root, 'data', 'embeddings.db'),
      INDEX_SERVER_AUTO_SEED: '0', INDEX_SERVER_SQLITE_MIGRATE_ON_START: '0', INDEX_SERVER_MUTATION: '1',
    });
    delete process.env.INDEX_SERVER_MAX_FILES;
    // Loopback with no admin key configured: dashboardAdminAuth lets the request through.
    delete process.env.INDEX_SERVER_ADMIN_API_KEY;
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

  /** A backup holding r1..r3 as single-entry files and bundle-a/bundle-b in one bundle (array) file. */
  function buildBackup(): string {
    const staging = path.join(root, 'staging');
    fs.mkdirSync(staging);
    for (const id of ['r1', 'r2', 'r3']) fs.writeFileSync(path.join(staging, `${id}.json`), JSON.stringify(instruction(id), null, 2));
    fs.writeFileSync(path.join(staging, 'bundle.json'), JSON.stringify([instruction('bundle-a'), instruction('bundle-b')], null, 2));
    const backupId = `backup_${Date.now()}_pr775`;
    createZipBackupWithManifest(staging, path.join(backupsDir, `${backupId}.zip`), {
      type: 'test', createdAt: new Date().toISOString(), source: 'unit-test', originalCount: 4,
    });
    return backupId;
  }

  it('a bundle file plus files over INDEX_SERVER_MAX_FILES: every restored id ends up in the DB or on disk, and skipped is reported', async () => {
    process.env.INDEX_SERVER_MAX_FILES = '2';
    reloadRuntimeConfig();
    const all = ['r1', 'r2', 'r3', 'bundle-a', 'bundle-b'];

    const result = await new AdminPanel().restoreBackup(buildBackup()) as Awaited<ReturnType<AdminPanel['restoreBackup']>> & {
      sqliteIngest?: { migrated: number; skipped?: Array<{ file: string; reason: string; ids?: string[] }> };
    };
    expect(result.success, result.message).toBe(true);

    const sq = new SqliteStore(sqlitePath);
    let inDb: Set<string>;
    try { inDb = new Set(sq.list().map(e => e.id)); } finally { sq.close(); }
    const onDisk = idsOnDisk(instructionsDir);
    const lost = all.filter(id => !inDb.has(id) && !onDisk.has(id));
    expect(lost, `restore reported success but these ids are neither in sqlite nor on disk (db: [${[...inDb]}], disk: [${[...onDisk]}])`).toEqual([]);

    // Files whose ids were migrated are still cleaned up; the skipped bundle file is kept.
    for (const id of ['r1', 'r2', 'r3']) {
      if (inDb.has(id)) expect(fs.existsSync(path.join(instructionsDir, `${id}.json`)), `${id}.json was migrated but not cleaned up`).toBe(false);
    }
    expect(fs.existsSync(path.join(instructionsDir, 'bundle.json')), 'bundle.json was never ingested but was deleted').toBe(true);

    const skipped = result.sqliteIngest?.skipped;
    expect(skipped, `restore result does not surface sqliteIngest.skipped: ${JSON.stringify(result)}`).toBeDefined();
    const bundle = skipped?.find(s => s.file === 'bundle.json');
    expect(bundle?.ids?.slice().sort()).toEqual(['bundle-a', 'bundle-b']);
  });

  it('POST /sqlite/migrate returns the skipped files with their ids', async () => {
    fs.writeFileSync(path.join(instructionsDir, 'plain.json'), JSON.stringify(instruction('plain'), null, 2));
    fs.writeFileSync(path.join(instructionsDir, 'bundle.json'), JSON.stringify([instruction('bundle-a'), instruction('bundle-b')], null, 2));

    const app = express();
    app.use('/api', createSqliteRoutes());
    const server = await new Promise<http.Server>(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    cleanup.push(() => server.close());
    const port = (server.address() as { port: number }).port;
    const res = await fetch(`http://127.0.0.1:${port}/api/sqlite/migrate`, { method: 'POST' });
    const body = await res.json() as { success: boolean; migrated?: number; skipped?: Array<{ file: string; reason: string; ids?: string[] }> };

    expect({ status: res.status, success: body.success, migrated: body.migrated }, JSON.stringify(body)).toEqual({ status: 200, success: true, migrated: 1 });
    expect(body.skipped, `/sqlite/migrate response does not surface skipped: ${JSON.stringify(body)}`).toBeDefined();
    const bundle = body.skipped?.find(s => s.file === 'bundle.json');
    expect(bundle?.reason).toBe('ignored:non-instruction-config');
    expect(bundle?.ids?.slice().sort()).toEqual(['bundle-a', 'bundle-b']);
  });
});

/**
 * Round 3 of the #775 re-gate, item 5: the operator-facing half of item 1.
 * Both admin restore routes must pass AdminPanel's `sqliteIngest` through to
 * the response. A mutant that drops the passthrough spread in admin.routes.ts
 * must turn these rows red.
 */
describe('#775 round 3 item 5: the admin restore routes return sqliteIngest', () => {
  const keys = [...ENV_KEYS, 'INDEX_SERVER_DASHBOARD_ADMIN_API_KEY'] as const;
  const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  let root: string;
  let backupsDir: string;
  let base: string;
  let server: http.Server | undefined;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pr775-routes-'));
    const instructionsDir = path.join(root, 'instructions');
    backupsDir = path.join(root, 'backups');
    for (const d of [instructionsDir, backupsDir, path.join(root, 'data')]) fs.mkdirSync(d, { recursive: true });
    Object.assign(process.env, {
      INDEX_SERVER_DIR: instructionsDir, INDEX_SERVER_BACKUPS_DIR: backupsDir, INDEX_SERVER_STORAGE_BACKEND: 'sqlite',
      INDEX_SERVER_SQLITE_PATH: path.join(root, 'data', 'index.db'), INDEX_SERVER_SQLITE_VEC_PATH: path.join(root, 'data', 'embeddings.db'),
      INDEX_SERVER_AUTO_SEED: '0', INDEX_SERVER_SQLITE_MIGRATE_ON_START: '0', INDEX_SERVER_MUTATION: '1',
    });
    for (const k of ['INDEX_SERVER_MAX_FILES', 'INDEX_SERVER_ADMIN_API_KEY', 'INDEX_SERVER_DASHBOARD_ADMIN_API_KEY']) delete process.env[k];
    reloadRuntimeConfig();
    _resetIndexContextStateForTests();
    const app = express();
    app.use(express.json({ limit: '10mb' }));
    app.use('/api', createAdminRoutes(new MetricsCollector()));
    server = await new Promise<http.Server>(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/admin/maintenance`;
  });

  afterEach(async () => {
    if (server) await new Promise<void>(r => server!.close(() => r()));
    server = undefined;
    _resetIndexContextStateForTests();
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    reloadRuntimeConfig();
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows lock */ }
  });

  type IngestBody = { success: boolean; sqliteIngest?: { migrated: number; skipped?: Array<{ file: string; ids?: string[] }> } };
  const files = (): Record<string, unknown> => ({ 'r1.json': instruction('r1'), 'bundle.json': [instruction('bundle-a'), instruction('bundle-b')] });

  function expectIngest(body: IngestBody, route: string): void {
    expect(body.success, `${route}: ${JSON.stringify(body)}`).toBe(true);
    expect(body.sqliteIngest, `${route} dropped sqliteIngest from its response: ${JSON.stringify(body)}`).toBeDefined();
    expect(body.sqliteIngest?.migrated).toBe(1);
    expect(body.sqliteIngest?.skipped?.find(s => s.file === 'bundle.json')?.ids?.slice().sort()).toEqual(['bundle-a', 'bundle-b']);
  }

  it('POST /admin/maintenance/restore', async () => {
    const staging = path.join(root, 'staging');
    fs.mkdirSync(staging);
    for (const [f, v] of Object.entries(files())) fs.writeFileSync(path.join(staging, f), JSON.stringify(v, null, 2));
    const backupId = `backup_${Date.now()}_pr775route`;
    createZipBackupWithManifest(staging, path.join(backupsDir, `${backupId}.zip`), { type: 'test', createdAt: new Date().toISOString() });

    const res = await fetch(`${base}/restore`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ backupId }) });
    expectIngest(await res.json() as IngestBody, 'POST /admin/maintenance/restore');
  });

  it('POST /admin/maintenance/backup/import?restore=1', async () => {
    const res = await fetch(`${base}/backup/import?restore=1`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ files: files() }),
    });
    expectIngest(await res.json() as IngestBody, 'POST /admin/maintenance/backup/import?restore=1');
  });
});
