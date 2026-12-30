/**
 * #842 seam row: the REAL admin.revisions.tab.js (and the shared
 * admin.revisions.js) against the REAL routes over HTTP — GET
 * /api/revisions/catalog and POST /api/tools/index_dispatch on an express app
 * built from revisions.routes.ts and tools.routes.ts — backed by real writes
 * with capture on (JSON backend). dashboardRevisionsTab answers from fixtures;
 * without this row a renamed field (items[].status, wouldPrune, totals, ...)
 * would leave every row green while the tab showed nothing.
 *
 * Retention: INDEX_SERVER_REVISION_MAX_PER_ENTRY=1 and the clock moved two
 * years ahead (Date only), so the policy pass really has something to prune.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { JSDOM } from 'jsdom';
import { getLocalHandler } from '../server/registry.js';
import { reloadRuntimeConfig } from '../config/runtimeConfig.js';
import { forceBootstrapConfirmForTests } from '../services/bootstrapGating.js';
import { ensureLoaded, invalidate, touchIndexVersion } from '../services/indexContext.js';
import { resetAuditLogCache } from '../services/auditLog.js';
import { createRevisionsRoutes } from '../dashboard/server/routes/revisions.routes.js';
import { createToolsRoutes } from '../dashboard/server/routes/tools.routes.js';
import { requestLoopback } from './util/loopbackHttp.js';

type W = Window & typeof globalThis & Record<string, any>;
type Rec = Record<string, any>;

const window = new JSDOM('', { runScripts: 'outside-only' }).window as unknown as W;
const { document, DOMParser, Event } = window;
const CLIENT = path.resolve(__dirname, '..', 'dashboard', 'client');
const ENV_KEYS = ['INDEX_SERVER_REVISION_HISTORY_ENABLED', 'INDEX_SERVER_REVISION_MAX_PER_ENTRY', 'INDEX_SERVER_DIR', 'INDEX_SERVER_MUTATION', 'INDEX_SERVER_AUTO_SEED', 'INDEX_SERVER_AUDIT_LOG', 'INDEX_SERVER_BACKUPS_DIR', 'INDEX_SERVER_ADMIN_API_KEY'];
const TMP = path.join(process.cwd(), 'tmp');
const saved: Record<string, string | undefined> = {};
let sandbox = '';
let server: http.Server | null = null;
let port = 0;
const posted: Rec[] = [];

function refresh(): void { touchIndexVersion(); invalidate(); ensureLoaded(); }

async function call(tool: string, params: Rec): Promise<Rec> {
  const h = getLocalHandler(tool);
  if (!h) throw new Error(`${tool} is not registered`);
  const r = await h(params) as Rec;
  refresh();
  return r;
}

async function write(id: string, body: string, overwrite: boolean): Promise<void> {
  const r = await call('index_add', { entry: { id, title: `T ${body}`, body, priority: 50, audience: 'all', requirement: 'optional', categories: ['general'] }, overwrite, lax: true });
  expect(r.error, JSON.stringify(r)).toBeUndefined();
}

/** adminFetch over real HTTP to the real routers (node http: independent of the jsdom fetch). */
async function realFetch(url: string, init: Rec = {}): Promise<Rec> {
  if (init.body) posted.push(JSON.parse(init.body));
  const method = init.method || 'GET';
  const response = await requestLoopback({
    url: `http://127.0.0.1:${port}${url}`,
    method,
    headers: init.headers,
    body: init.body,
    attempts: method === 'GET' ? 3 : 1,
    timeoutMs: method === 'GET' ? 2000 : 5000,
  });
  if (init.body && JSON.parse(init.body).dryRun === false) refresh();
  return { ok: response.status >= 200 && response.status < 300, status: response.status, json: async () => JSON.parse(response.body) };
}

const q = (sel: string): HTMLElement | null => document.querySelector(sel);
const until = (fn: () => void): Promise<void> => vi.waitFor(fn, { timeout: 8000, interval: 10 });
const click = (sel: string): void => { const b = q(sel); expect(b, sel).not.toBeNull(); (b as HTMLButtonElement).click(); };

function mount(): W {
  const w = window as unknown as W;
  w.adminRevisions?._detach?.();
  w.adminRevisionsTab?._detach?.();
  const doc = new DOMParser().parseFromString(fs.readFileSync(path.join(CLIENT, 'admin.html'), 'utf8'), 'text/html');
  const section = doc.getElementById('revisions-section')!;
  section.classList.remove('hidden');
  document.body.innerHTML = section.outerHTML;
  w.adminAuth = { adminFetch: vi.fn(realFetch) };
  w.adminUtils = { formatBytes: (n: number) => `${n} B` };
  w.eval(fs.readFileSync(path.join(CLIENT, 'js', 'admin.revisions.js'), 'utf8'));
  w.eval(fs.readFileSync(path.join(CLIENT, 'js', 'admin.revisions.tab.js'), 'utf8'));
  w.adminRevisionsTab.show();
  return w;
}

describe('#842 seam: Revisions tab against the real catalog route and index_dispatch (json)', () => {
  beforeAll(async () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    process.env.INDEX_SERVER_AUTO_SEED = '0';
    await import('../services/handlers.instructions.js');
    await import('../services/instructions.dispatcher.js');
    forceBootstrapConfirmForTests('842-seam');
  });

  afterAll(() => {
    window.close();
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    reloadRuntimeConfig();
    resetAuditLogCache();
    invalidate();
  });

  beforeEach(async () => {
    fs.mkdirSync(TMP, { recursive: true });
    sandbox = fs.mkdtempSync(path.join(TMP, 'tab842-seam-'));
    const dir = path.join(sandbox, 'catalog');
    fs.mkdirSync(dir);
    process.env.INDEX_SERVER_DIR = dir;
    process.env.INDEX_SERVER_MUTATION = '1';
    process.env.INDEX_SERVER_REVISION_HISTORY_ENABLED = '1';
    process.env.INDEX_SERVER_REVISION_MAX_PER_ENTRY = '1';
    process.env.INDEX_SERVER_AUDIT_LOG = path.join(sandbox, 'audit.jsonl');
    process.env.INDEX_SERVER_BACKUPS_DIR = path.join(sandbox, 'backups');
    delete process.env.INDEX_SERVER_ADMIN_API_KEY;
    reloadRuntimeConfig();
    resetAuditLogCache();
    invalidate();
    posted.length = 0;

    // seam-live: r1, r2 kept (max 1 per entry: r1 is due once old). seam-gone: removed, r1 + r2 kept, age-only.
    await write('seam-live', 'v0', false);
    await write('seam-live', 'v1', true);
    await write('seam-live', 'v2', true);
    await write('seam-gone', 'v0', false);
    await write('seam-gone', 'v1', true);
    expect((await call('index_remove', { ids: ['seam-gone'] })).error).toBeUndefined();

    const app = express();
    app.use('/api', express.json(), createRevisionsRoutes(), createToolsRoutes());
    server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const addr = server.address();
    port = typeof addr === 'object' && addr ? addr.port : 0;
  });

  afterEach(async () => {
    vi.useRealTimers();
    (window as unknown as W).adminRevisions?._detach?.();
    (window as unknown as W).adminRevisionsTab?._detach?.();
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    server = null;
    invalidate();
    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ }
  });

  it('entries, policy and recent activity render the real response shapes', async () => {
    mount();
    await until(() => expect(q('[data-revtab-entry="seam-gone"]')).not.toBeNull());
    expect(q('[data-revtab-entry="seam-live"]')!.textContent).toContain('Active');
    expect(q('[data-revtab-entry="seam-gone"]')!.textContent).toContain('Removed · history kept');
    expect(q('[data-revtab-entry="seam-gone"]')!.textContent).toContain('remove · removed');
    await until(() => expect(q('[data-revtab-totals]')).not.toBeNull());
    expect(q('[data-revtab-totals]')!.textContent).toMatch(/^Kept revisions4 across 2 entries/);
    expect(q('[data-revtab-capture]')!.getAttribute('data-revtab-capture')).toBe('on');
    expect(q('[data-revtab-policy]')!.textContent).toContain('newest 1 per entry');
    expect(q('[data-revtab-activity="event:removed"]')).not.toBeNull();
    expect(q('[data-revtab-activity="revision:2"]')).not.toBeNull();
  });

  it('History on a removed id renders its real timeline in the tab', async () => {
    mount();
    await until(() => expect(q('[data-revtab-open="seam-gone"]')).not.toBeNull());
    click('[data-revtab-open="seam-gone"]');
    await until(() => expect(q('#revtab-detail [data-rev-revision="1"]')).not.toBeNull());
    expect(q('#revtab-detail [data-rev-current] .rev-row-title')!.textContent).toBe('No current record');
    expect(q('#revtab-detail [data-rev-revision="2"]')!.textContent).toContain('remove');
    expect(q('#revtab-detail [data-rev-event="removed"]')).not.toBeNull();
  });

  it('preview lists the real dry run; a confirmed prune deletes exactly that through the real handler', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 2 * 366 * 86_400_000 });
    mount();
    await until(() => expect(q('[data-revtab-pending] .value')?.textContent, q('#revisions-section')?.textContent ?? '').toBe('3'));
    click('[data-revtab-preview]');
    await until(() => expect(q('[data-revtab-would="seam-gone"]')).not.toBeNull());
    expect(q('[data-revtab-would="seam-live"]')!.textContent).toBe('seam-liver1');
    expect(q('[data-revtab-would="seam-gone"]')!.textContent).toBe('seam-goner1–r2');
    expect((await call('index_dispatch', { action: 'revisionStatus' })).totals.revisions, 'preview wrote nothing').toBe(4);

    click('[data-revtab-prune]');
    const input = q('[data-revtab-confirm-input]') as HTMLInputElement;
    input.value = 'PRUNE';
    input.dispatchEvent(new Event('input'));
    click('[data-revtab-prune-confirm]');
    await until(() => expect(q('[data-revtab-notice="success"]')).not.toBeNull());
    expect(q('[data-revtab-notice]')!.textContent).toContain('Pruned revision ranges on 2 entries; 1 revisions kept.');
    expect(posted.filter((p) => p.action === 'pruneRevisions')).toEqual([{ action: 'pruneRevisions', dryRun: true }, { action: 'pruneRevisions', dryRun: false }]);
    const after = await call('index_dispatch', { action: 'listRevisions', id: 'seam-live' });
    expect(after.items.map((i: Rec) => i.revision), 'only the policy excess went').toEqual([2]);
    await until(() => expect(q('[data-revtab-entry="seam-live"]')!.textContent).toMatch(/Active1/));
  });
});
