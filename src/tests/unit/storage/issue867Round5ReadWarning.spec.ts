/**
 * #867 storage round 5, review R4-1: while the catalog is served read-only
 * from its JSON folder because its own database cannot be used, every read
 * answer says so.
 *
 * Reproduced by the reviewer on a catalog created on 1.50.0's default SQLite
 * backend with its database damaged: `index_dispatch list` returned the two
 * starter entries and `index_search` 0 matches, with no warning, so an agent
 * concluded the catalog knew nothing. The read tools now carry
 * `catalogWarning` { code, message, resultsMayBeIncomplete }, attached in one
 * place (the registry), with the text health_check shows. The published
 * output schemas include the field. /api/status carries it too, so the
 * dashboard's storage banner shows it.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import http from 'node:http';
import Ajv from 'ajv';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig';
import { invalidate, _resetIndexContextProcessLatches } from '../../../services/indexContext';
import { armCatalogPreparation, startCatalogPreparation, waitForCatalogReady, catalogReadiness, _resetCatalogPreparationForTests } from '../../../services/storage/catalogPreparation';
import { getHandler } from '../../../server/registry';
import { schemas } from '../../../schemas/index';
import { createApiRoutes } from '../../../dashboard/server/ApiRoutes';

const ENV_KEYS = ['INDEX_SERVER_DIR', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH', 'INDEX_SERVER_SQLITE_MIGRATE_ON_START', 'INDEX_SERVER_MUTATION', 'INDEX_SERVER_BACKUPS_DIR', 'INDEX_SERVER_STATE_ROOT'] as const;
let saved: Record<string, string | undefined> = {};
let root: string, dir: string, dbPath: string;

function seed(id: string): Record<string, unknown> {
  return { id, title: `T ${id}`, body: `body ${id}`, priority: 50, audience: 'all', requirement: 'recommended', categories: ['x'], contentType: 'instruction', schemaVersion: '10', contentRevision: 1, createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z', sourceHash: '' };
}

beforeAll(async () => {
  // @ts-expect-error dynamic side-effect import: registers every handler
  await import('../../../services/toolHandlers');
});

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue867-r5w-'));
  dir = path.join(root, 'instructions');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'starter-a.json'), JSON.stringify(seed('starter-a'), null, 2));
  dbPath = path.join(root, 'data', 'index.db');
  Object.assign(process.env, {
    INDEX_SERVER_DIR: dir, INDEX_SERVER_STORAGE_BACKEND: 'sqlite', INDEX_SERVER_SQLITE_PATH: dbPath, INDEX_SERVER_SQLITE_MIGRATE_ON_START: '1',
    INDEX_SERVER_MUTATION: '1', INDEX_SERVER_BACKUPS_DIR: path.join(root, 'backups'), INDEX_SERVER_STATE_ROOT: path.join(root, 'state'),
  });
  reloadRuntimeConfig();
  _resetIndexContextProcessLatches();
  invalidate();
  _resetCatalogPreparationForTests();
});
afterEach(() => {
  _resetCatalogPreparationForTests();
  _resetIndexContextProcessLatches();
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  reloadRuntimeConfig();
  invalidate();
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows may hold a file briefly */ }
});

async function prepare(damaged: boolean): Promise<void> {
  if (damaged) { fs.mkdirSync(path.dirname(dbPath), { recursive: true }); fs.writeFileSync(dbPath, Buffer.alloc(8192, 0x5a)); }
  armCatalogPreparation({ seed: () => undefined });
  startCatalogPreparation();
  expect(await waitForCatalogReady(5_000)).toBe(true);
}

type Warned = { catalogWarning?: { code: string; message: string; resultsMayBeIncomplete: boolean } };
const unwrap = (r: unknown): Record<string, unknown> & Warned => {
  const o = r as Record<string, unknown>;
  return (o && typeof o === 'object' && 'data' in o && 'version' in o ? o.data : o) as Record<string, unknown> & Warned;
};
const READS: Array<[string, Record<string, unknown>]> = [
  ['index_search', { keywords: ['alpha'] }],
  ['index_dispatch', { action: 'list' }],
  ['index_dispatch', { action: 'get', id: 'starter-a' }],
  ['index_dispatch', { action: 'query', keyword: 'alpha' }],
  ['index_dispatch', { action: 'search', keywords: ['alpha'] }],
  ['index_dispatch', { action: 'export' }],
];

describe('R4-1: read answers say when the catalog is served from its read-only fallback', () => {
  it('every read form carries catalogWarning with the health_check text, and still matches its published schema', async () => {
    await prepare(true);
    const health = catalogReadiness().readOnlyFallback;
    expect(health).toBeTruthy();
    const ajv = new Ajv({ strict: false, allErrors: true });
    for (const [tool, args] of READS) {
      const out = unwrap(await getHandler(tool)!(args));
      const label = `${tool} ${JSON.stringify(args)}`;
      expect(out.catalogWarning, `${label} gave no sign the catalog is incomplete`).toMatchObject({ code: 'read_only_fallback', resultsMayBeIncomplete: true });
      expect(out.catalogWarning!.message, label).toBe(health);
      expect(out.catalogWarning!.message).toMatch(/may be incomplete/);
      expect(out.catalogWarning!.message).toMatch(/restore .* from a backup/);
      const schema = schemas[tool];
      if (schema) {
        const ok = ajv.validate(schema as object, out);
        expect(ok, `${label} no longer matches its published schema: ${ajv.errorsText()}`).toBe(true);
      }
    }
  });

  it('a healthy catalog carries no catalogWarning', async () => {
    await prepare(false);
    for (const [tool, args] of READS) {
      expect(unwrap(await getHandler(tool)!(args)).catalogWarning, `${tool} ${JSON.stringify(args)}`).toBeUndefined();
    }
  });

  it('the dashboard status carries the same text, so the storage banner shows it', async () => {
    await prepare(true);
    const app = express();
    app.use('/api', createApiRoutes({ enableCors: false, rateLimitPerMinute: 0 }));
    const server = await new Promise<http.Server>(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    try {
      const port = (server.address() as { port: number }).port;
      const body = await new Promise<string>((resolve, reject) => {
        http.get(`http://127.0.0.1:${port}/api/status`, res => { let b = ''; res.on('data', c => { b += c; }); res.on('end', () => resolve(b)); }).on('error', reject);
      });
      const paths = (JSON.parse(body) as { paths: { storageBackendWarning?: string; storageBackendUnusable?: string } }).paths;
      expect(paths.storageBackendWarning, 'the banner reads storageBackendWarning').toContain(catalogReadiness().readOnlyFallback!);
      expect(paths.storageBackendUnusable).toBeTruthy();
    } finally { await new Promise<void>(r => server.close(() => r())); }
  });
});
