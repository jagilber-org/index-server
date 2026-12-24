/**
 * #842: GET /api/revisions/catalog, the catalog-wide read behind the dashboard
 * Revisions tab. History is built through REAL writes with capture on (JSON
 * backend), and the route is served by the REAL router over HTTP, so a renamed
 * store field or a status mis-derived from the catalog shows up here.
 *
 * Fixture (one catalog):
 *   cat-active    v0 -> v1          active,   kept [r1]
 *   cat-archived  v0 -> v1 -> archive   archived, kept [r1], event archived
 *   cat-removed   v0 -> v1 -> remove    removed (history kept), kept [r2, r1], event removed
 *   cat-plain     v0 only           no history: must not be listed
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';
import { getLocalHandler } from '../server/registry.js';
import { reloadRuntimeConfig } from '../config/runtimeConfig.js';
import { forceBootstrapConfirmForTests } from '../services/bootstrapGating.js';
import { ensureLoaded, invalidate, touchIndexVersion } from '../services/indexContext.js';
import { resetAuditLogCache } from '../services/auditLog.js';
import { createRevisionsRoutes } from '../dashboard/server/routes/revisions.routes.js';

type Rec = Record<string, any>;

const ENV_KEYS = ['INDEX_SERVER_REVISION_HISTORY_ENABLED', 'INDEX_SERVER_DIR', 'INDEX_SERVER_MUTATION', 'INDEX_SERVER_AUTO_SEED', 'INDEX_SERVER_AUDIT_LOG', 'INDEX_SERVER_BACKUPS_DIR', 'INDEX_SERVER_ADMIN_API_KEY'];
const TMP = path.join(process.cwd(), 'tmp');
const SENTINEL = 'CAT842-BODY-SENTINEL';
const saved: Record<string, string | undefined> = {};
let sandbox = '';
let catalogDir = '';
let server: http.Server | null = null;
let base = '';

function refresh(): void { touchIndexVersion(); invalidate(); ensureLoaded(); }

async function call(tool: string, params: Rec): Promise<Rec> {
  const h = getLocalHandler(tool);
  if (!h) throw new Error(`${tool} is not registered`);
  const r = await h(params) as Rec;
  refresh();
  return r;
}

async function write(id: string, body: string, overwrite: boolean): Promise<void> {
  const r = await call('index_add', { entry: { id, title: `T ${id} ${body}`, body: `${SENTINEL} ${body}`, priority: 50, audience: 'all', requirement: 'optional', categories: ['general'] }, overwrite, lax: true });
  expect(r.error, JSON.stringify(r)).toBeUndefined();
}

function get(urlPath: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string; json: Rec }> {
  return new Promise((resolve, reject) => {
    const req = http.get(`${base}${urlPath}`, { headers }, (res) => {
      let body = '';
      res.on('data', (c: Buffer) => { body += c.toString(); });
      res.on('end', () => {
        let json: Rec = {};
        try { json = JSON.parse(body); } catch { /* non-JSON */ }
        resolve({ status: res.statusCode ?? 0, body, json });
      });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('timeout')));
  });
}

/** sha256 over every file under dir (path + bytes), to prove a read wrote nothing. */
function treeHash(dir: string): string {
  const h = crypto.createHash('sha256');
  const walk = (d: string) => {
    for (const name of fs.readdirSync(d).sort()) {
      const full = path.join(d, name);
      const st = fs.statSync(full);
      if (st.isDirectory()) walk(full);
      else { h.update(path.relative(dir, full)); h.update(fs.readFileSync(full)); }
    }
  };
  walk(dir);
  return h.digest('hex');
}

const byId = (items: Rec[]): Record<string, Rec> => Object.fromEntries(items.map((i) => [i.id, i]));

describe('#842 GET /api/revisions/catalog (json, real writes)', () => {
  beforeAll(async () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    process.env.INDEX_SERVER_AUTO_SEED = '0';
    await import('../services/handlers.instructions.js');
    await import('../services/instructions.dispatcher.js');
    forceBootstrapConfirmForTests('842-catalog');
  });

  afterAll(() => {
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    reloadRuntimeConfig();
    resetAuditLogCache();
    invalidate();
  });

  beforeEach(async () => {
    fs.mkdirSync(TMP, { recursive: true });
    sandbox = fs.mkdtempSync(path.join(TMP, 'cat842-'));
    catalogDir = path.join(sandbox, 'catalog');
    fs.mkdirSync(catalogDir);
    process.env.INDEX_SERVER_DIR = catalogDir;
    process.env.INDEX_SERVER_MUTATION = '1';
    process.env.INDEX_SERVER_REVISION_HISTORY_ENABLED = '1';
    process.env.INDEX_SERVER_AUDIT_LOG = path.join(sandbox, 'audit.jsonl');
    process.env.INDEX_SERVER_BACKUPS_DIR = path.join(sandbox, 'backups');
    delete process.env.INDEX_SERVER_ADMIN_API_KEY;
    reloadRuntimeConfig();
    resetAuditLogCache();
    invalidate();

    await write('cat-active', 'v0', false);
    await write('cat-active', 'v1', true);
    await write('cat-archived', 'v0', false);
    await write('cat-archived', 'v1', true);
    expect((await call('index_dispatch', { action: 'archive', ids: ['cat-archived'] })).archived, 'fixture: archived').toBe(1);
    await write('cat-removed', 'v0', false);
    await write('cat-removed', 'v1', true);
    const removed = await call('index_remove', { ids: ['cat-removed'] });
    expect(removed.error, `fixture: removed ${JSON.stringify(removed)}`).toBeUndefined();
    await write('cat-plain', 'v0', false);

    const app = express();
    app.use('/api', createRevisionsRoutes());
    server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const addr = server.address();
    base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  });

  afterEach(async () => {
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    server = null;
    invalidate();
    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ }
  });

  it('lists every id with kept history, with its status, counts and newest change; an id without history is absent', async () => {
    const r = await get('/api/revisions/catalog');
    expect(r.status, r.body).toBe(200);
    const items = byId(r.json.items);
    expect(Object.keys(items).sort(), 'ids with history').toEqual(['cat-active', 'cat-archived', 'cat-removed']);
    expect(items['cat-active']).toMatchObject({ status: 'active', revisions: 1, newestRevision: 1, lastMutationType: 'add-overwrite', events: 0, lastEvent: null });
    expect(items['cat-archived']).toMatchObject({ status: 'archived', revisions: 1, newestRevision: 1, lastEvent: { kind: 'archived' } });
    expect(items['cat-removed']).toMatchObject({ status: 'removed', revisions: 2, newestRevision: 2, lastMutationType: 'remove', lastEvent: { kind: 'removed' } });
    for (const it of Object.values(items)) {
      expect(it.bytes, `${it.id}: bytes`).toBeGreaterThan(0);
      expect(typeof it.newestCapturedAt, `${it.id}: newestCapturedAt`).toBe('string');
    }
    // Totals agree with the per-id rows, and with revisionStatus (the policy card's source).
    const status = await call('index_dispatch', { action: 'revisionStatus' });
    expect(r.json.totals).toEqual(status.totals);
    expect(r.json.totals.revisions).toBe(4);
    expect(r.json.captureEnabled).toBe(true);
  });

  it('recent: captures and lifecycle events across the catalog, newest first, capped by ?recent', async () => {
    const all = await get('/api/revisions/catalog');
    const recent: Rec[] = all.json.recent;
    expect(recent.length, 'every capture and event').toBe(4 + 2);
    const ts = recent.map((a) => a.ts);
    expect(ts, 'newest first').toEqual([...ts].sort().reverse());
    expect(recent.filter((a) => a.type === 'event').map((a) => `${a.id}:${a.kind}`).sort()).toEqual(['cat-archived:archived', 'cat-removed:removed']);
    expect(recent.filter((a) => a.type === 'revision').map((a) => `${a.id}:r${a.revision}`).sort()).toEqual(['cat-active:r1', 'cat-archived:r1', 'cat-removed:r1', 'cat-removed:r2']);
    expect(all.json.recentLimit).toBe(50);

    const two = await get('/api/revisions/catalog?recent=2');
    expect(two.status).toBe(200);
    expect(two.json.recent, 'the 2 newest of the full list').toEqual(recent.slice(0, 2));
    expect(two.json.items.length, 'recent does not cap the entry list').toBe(3);
    expect((await get('/api/revisions/catalog?recent=9999')).json.recentLimit, 'clamped to 200').toBe(200);
  });

  it('returns metadata only: no snapshot, no body, no content text', async () => {
    const r = await get('/api/revisions/catalog');
    expect(r.status).toBe(200);
    expect(r.body).not.toContain(SENTINEL);
    expect(r.body).not.toContain('"snapshot"');
    expect(r.body).not.toContain('"body"');
    expect(r.body, 'no absolute path leaks').not.toContain(catalogDir.replace(/\\/g, '\\\\'));
  });

  it('writes nothing: the catalog dir, history included, is byte-identical after the read', async () => {
    const before = treeHash(catalogDir);
    expect((await get('/api/revisions/catalog')).status).toBe(200);
    expect(treeHash(catalogDir)).toBe(before);
  });

  it('refuses an invalid ?recent with 400 and a reason', async () => {
    for (const bad of ['abc', '0', '-1', '1.5', '']) {
      const r = await get(`/api/revisions/catalog?recent=${encodeURIComponent(bad)}`);
      expect(r.status, `recent=${bad}`).toBe(400);
      expect(r.json).toMatchObject({ error: 'invalid_params' });
      expect(r.json.reason).toContain('recent must be an integer');
    }
  });

  it('is admin-gated like the tools bridge: with an admin key set, no bearer is 401 and the key is 200', async () => {
    process.env.INDEX_SERVER_ADMIN_API_KEY = 'cat842-test-key'; // pragma: allowlist secret
    reloadRuntimeConfig();
    const denied = await get('/api/revisions/catalog');
    expect(denied.status).toBe(401);
    expect(denied.body).not.toContain('cat-active');
    const ok = await get('/api/revisions/catalog', { Authorization: 'Bearer cat842-test-key' }); // pragma: allowlist secret
    expect(ok.status).toBe(200);
    expect(ok.json.items.length).toBe(3);
  });
});
