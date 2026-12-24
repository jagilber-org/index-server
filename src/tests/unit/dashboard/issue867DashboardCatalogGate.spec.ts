/**
 * #867 storage round 4, review R3-1: no dashboard route reads or writes the
 * catalog, or opens its database, before the catalog is prepared.
 *
 * Round 3 gated the catalog accessors only. `POST /api/sqlite/restore` opens
 * the database itself, so during an import it answered success, the import
 * went on writing into the restored database, and the catalog ended with
 * about 8,300 of 20,005 entries missing. The gate is now one deny-by-default
 * middleware on the `/api` router (middleware/catalogGate.ts).
 *
 * This spec walks EVERY registered route. Each must be either on GATED below
 * (and answer 503 catalog_preparing while the catalog is prepared, before
 * its handler runs) or on the source's catalog-free list with a reason. A
 * route added later with no decision fails here.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import express, { type Express, type Router } from 'express';
import http from 'node:http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createApiRoutes } from '../../../dashboard/server/ApiRoutes.js';
import { mountDashboardRoutes } from '../../../dashboard/server/routes/index.js';
import { createMcpTransportRoutes } from '../../../dashboard/server/HttpTransport.js';
import { getMetricsCollector } from '../../../dashboard/server/MetricsCollector.js';
import { CATALOG_FREE_API_ROUTES, CATALOG_FREE_TOP_LEVEL_ROUTES, catalogFreeApiRoute } from '../../../dashboard/server/middleware/catalogGate.js';
import { _holdCatalogStateForTests, _resetCatalogPreparationForTests, _setPreparationWaitMsForTests } from '../../../services/storage/catalogPreparation.js';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig.js';
import { PreparationLock } from '../../../services/storage/preparationLock.js';
import { preparationLockPath, preUpgradeInputs } from '../../../services/storage/preUpgradeSnapshot.js';

/** Every /api route that must wait for the catalog. Adding a route means adding it here or to CATALOG_FREE_API_ROUTES. */
const GATED: readonly string[] = [
  'POST /system/reveal-path',
  'POST /admin/config',
  'POST /admin/config/reset/:flag',
  'POST /admin/sessions',
  'DELETE /admin/sessions/:sessionId',
  'GET /admin/maintenance',
  'POST /admin/maintenance/mode',
  'POST /admin/maintenance/normalize',
  'POST /admin/maintenance/backup',
  'GET /admin/maintenance/backups',
  'POST /admin/maintenance/restore',
  'DELETE /admin/maintenance/backup/:id',
  'POST /admin/maintenance/backups/prune',
  'GET /admin/maintenance/backup/:id/export',
  'POST /admin/maintenance/backup/import',
  'GET /admin/stats',
  'POST /admin/restart',
  'POST /admin/cache/clear',
  'POST /admin/clear-metrics',
  'DELETE /admin/events',
  'GET /graph/mermaid',
  'GET /graph/categories',
  'GET /graph/instructions',
  'GET /graph/relations',
  'GET /instructions',
  'GET /instructions_search',
  'GET /instructions_categories',
  'GET /instructions/:name',
  'POST /instructions',
  'PUT /instructions/:name',
  'DELETE /instructions/:name',
  'GET /instructions_archived',
  'GET /instructions_archived/:name',
  'PUT /instructions_archived/:name',
  'POST /instructions/:name/archive',
  'POST /instructions_archived/:name/restore',
  'DELETE /instructions_archived/:name',
  'POST /knowledge',
  'GET /knowledge/search',
  'GET /knowledge/:key',
  'POST /alerts/:id/resolve',
  'POST /alerts/generate',
  'POST /admin/synthetic/activity',
  'GET /embeddings/projection',
  'GET /embeddings/status',
  'POST /embeddings/compute',
  'POST /embeddings/reset',
  'GET /usage/snapshot',
  'GET /usage/activity',
  'GET /usage/growth',
  'GET /usage/activity/instances',
  'GET /usage/activity/events',
  'GET /sqlite/info',
  'POST /sqlite/query',
  'POST /sqlite/vacuum',
  'POST /sqlite/optimize',
  'POST /sqlite/integrity-check',
  'POST /sqlite/backup',
  'GET /sqlite/backups',
  'POST /sqlite/restore',
  'POST /sqlite/reset',
  'POST /sqlite/migrate',
  'POST /sqlite/export',
  'POST /sqlite/wal-checkpoint',
  'POST /sqlite/analyze',
  'POST /sqlite/reindex',
  'POST /sqlite/groom',
  'GET /sqlite/validate',
  'GET /revisions/catalog',
];

interface Layer { route?: { path: string | string[]; methods: Record<string, boolean> }; handle?: { stack?: Layer[] }; name?: string }

/** `METHOD path` for every route registered on a router, nested routers included. */
function routesOf(stack: Layer[], prefix = ''): string[] {
  const out: string[] = [];
  for (const l of stack) {
    if (l.route) {
      const p = Array.isArray(l.route.path) ? l.route.path.join(',') : l.route.path;
      for (const m of Object.keys(l.route.methods)) out.push(`${m === '_all' ? 'ALL' : m.toUpperCase()} ${prefix}${p}`);
    } else if (l.handle?.stack) out.push(...routesOf(l.handle.stack, prefix));
  }
  return [...new Set(out)];
}
const stackOf = (r: Router | Express): Layer[] => ((r as unknown as { stack?: Layer[] }).stack ?? (r as unknown as { router: { stack: Layer[] } }).router.stack);

/** A concrete path for a route pattern. */
const concrete = (p: string): string => p.split(',')[0].replace(/\{\*[A-Za-z0-9_]+\}/g, 'x').replace(/:[A-Za-z0-9_]+/g, 'x1');

function request(port: number, method: string, urlPath: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const payload = method === 'GET' || method === 'HEAD' ? undefined : '{}';
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method, headers: payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {} }, res => {
      let body = '';
      res.on('data', (c: Buffer) => { body += c.toString(); });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error(`timeout ${method} ${urlPath}`)));
    if (payload) req.write(payload);
    req.end();
  });
}

const ENV = ['INDEX_SERVER_DIR', 'INDEX_SERVER_MUTATION', 'INDEX_SERVER_STORAGE_BACKEND'] as const;
let saved: Record<string, string | undefined> = {};
let root = '';
let server: http.Server;
let port = 0;
let prevWait = 0;

beforeAll(async () => {
  saved = Object.fromEntries(ENV.map(k => [k, process.env[k]]));
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue867-gate-'));
  process.env.INDEX_SERVER_DIR = path.join(root, 'instructions');
  process.env.INDEX_SERVER_MUTATION = '1';
  process.env.INDEX_SERVER_STORAGE_BACKEND = 'json';
  fs.mkdirSync(process.env.INDEX_SERVER_DIR, { recursive: true });
  reloadRuntimeConfig();
  prevWait = _setPreparationWaitMsForTests(20);
  const app = express();
  app.use('/api', createApiRoutes({ enableCors: false, rateLimitPerMinute: 0 }));
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => { port = (server.address() as { port: number }).port; resolve(); }); });
});
afterEach(() => { _resetCatalogPreparationForTests(); });
afterAll(async () => {
  _setPreparationWaitMsForTests(prevWait);
  await new Promise<void>(r => server.close(() => r()));
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  reloadRuntimeConfig();
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows may hold a file briefly */ }
});

describe('every registered dashboard route has a gate decision (R3-1)', () => {
  it('every /api route is either gated or catalog-free with a reason; none is both, none is neither', () => {
    const registered = routesOf(stackOf(createApiRoutes({ enableCors: false, rateLimitPerMinute: 0 })));
    const free = new Set(CATALOG_FREE_API_ROUTES.map(r => `${r.method} ${r.path}`));
    const gated = new Set(GATED);
    const undecided = registered.filter(r => !free.has(r) && !gated.has(r));
    expect(undecided, 'a route with no gate decision: add it to GATED in this spec, or to CATALOG_FREE_API_ROUTES (catalogGate.ts) with the reason it never touches the catalog').toEqual([]);
    expect([...free].filter(r => gated.has(r)), 'a route on both lists').toEqual([]);
    expect([...free, ...gated].filter(r => !registered.includes(r)), 'a decision for a route that no longer exists').toEqual([]);
    for (const r of CATALOG_FREE_API_ROUTES) expect(r.reason.length, `${r.method} ${r.path} has no reason`).toBeGreaterThan(10);
  });

  it('every route outside /api is catalog-free with a reason, and the only router mounted there is /api', () => {
    const app = express();
    mountDashboardRoutes(app, { metricsCollector: getMetricsCollector(), enableWebSockets: true, enableCors: false, graphEnabled: true, wsProtocol: 'ws', getServerInfo: () => null });
    const top = stackOf(app);
    const nested = top.filter(l => !l.route && l.handle?.stack);
    expect(nested, 'a second router mounted outside /api: it is outside the gate').toHaveLength(1);
    const own = top.filter(l => l.route).flatMap(l => routesOf([l]));
    const mcp = routesOf(stackOf(createMcpTransportRoutes({})), '/mcp');
    const free = new Set(CATALOG_FREE_TOP_LEVEL_ROUTES.map(r => `${r.method} ${r.path}`));
    expect([...own, ...mcp].filter(r => !free.has(r)), 'a top-level route with no decision: add it to CATALOG_FREE_TOP_LEVEL_ROUTES with a reason, or mount it under /api').toEqual([]);
  });
});

describe('while the catalog is prepared', () => {
  for (const state of ['preparing', 'waiting', 'failed'] as const) {
    it(`${state}: every gated route answers 503 catalog_preparing before its handler runs`, async () => {
      _holdCatalogStateForTests(state, state === 'failed' ? 'disk full' : undefined);
      const wrong: string[] = [];
      for (const r of GATED) {
        const [method, p] = r.split(' ');
        expect(catalogFreeApiRoute(method, concrete(p)), `${r} is matched by a catalog-free pattern`).toBeUndefined();
        const res = await request(port, method, `/api${concrete(p)}`);
        if (res.status !== 503 || !res.body.includes('catalog_preparing')) wrong.push(`${r} -> ${res.status} ${res.body.slice(0, 120)}`);
      }
      expect(wrong, 'gated routes that ran during preparation').toEqual([]);
    });
  }

  it('the restore that mixed a backup with an import is refused, and says so in words', async () => {
    _holdCatalogStateForTests('preparing');
    const res = await request(port, 'POST', '/api/sqlite/restore');
    expect(res.status).toBe(503);
    const body = JSON.parse(res.body) as { error: string; message: string; retryAfterMs: number };
    expect(body).toMatchObject({ error: 'catalog_preparing', retryAfterMs: expect.any(Number) });
    expect(body.message).toMatch(/still being prepared.*importing: 1 of 2.*Nothing was read or written/);
  });

  it('catalog-free routes still answer: status, messaging, feedback', async () => {
    _holdCatalogStateForTests('preparing');
    for (const [method, p] of [['GET', '/status'], ['GET', '/messages/channels'], ['GET', '/admin/feedback'], ['GET', '/metrics']] as const) {
      const res = await request(port, method, `/api${p}`);
      expect(res.status, `${method} ${p}: ${res.body.slice(0, 200)}`).not.toBe(503);
    }
  });

  it('once ready, a restore is still refused while another process holds the catalog\'s preparation lock', async () => {
    const held = PreparationLock.tryAcquire(preparationLockPath(preUpgradeInputs()))!;
    try {
      const res = await request(port, 'POST', '/api/admin/maintenance/restore');
      expect(res.status, res.body).toBe(503);
      expect(res.body).toMatch(/Another index-server process is preparing or importing this catalog now\. Nothing was changed/);
    } finally { held.release(); }
  });

  it('once ready, a gated route runs again', async () => {
    const res = await request(port, 'GET', '/api/sqlite/backups');
    expect(res.status).not.toBe(503);
  });
});
