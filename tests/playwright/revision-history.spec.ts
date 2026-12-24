/* eslint-disable @typescript-eslint/no-explicit-any */
import { test, expect, Page } from '@playwright/test';
import { spawn, ChildProcess } from 'child_process';
import fs from 'fs';
import http from 'http';
import net from 'net';
import os from 'os';
import path from 'path';

/**
 * Epic #668 S10 — revision timeline, diff view and restore on the dashboard
 * instruction detail pane (TS-11). Each backend gets its own server, started
 * here on a temporary catalog with revision capture on, so the rows exercise
 * the real listRevisions / revisionStatus / diffRevisions / getRevision /
 * restoreRevision through the dashboard tools bridge. No row skips: a server
 * that does not start fails the suite.
 *
 * The last row per backend restarts the same catalog with
 * INDEX_SERVER_MUTATION=0 and capture off: history stays readable, the
 * capture-off banner shows, and restore is not offered.
 */

const ID = 's10-rev-e2e';
const BODY_1 = 'line one\nline two';
if (process.env.PW_CHANNEL) test.use({ channel: process.env.PW_CHANNEL }); // an installed chrome/msedge instead of the bundled chromium

const XSS_BODY = 'line one\n<script>window.__xss=1</script><img src=x onerror="window.__xss=2">';
const BODY_3 = 'line one\nline three';
const STARTUP_MS = 45_000;

/** A free dashboard port in 4000-4999, the range kept for sandbox servers (not an ephemeral port). */
async function freePort(): Promise<number> {
  const tryPort = (port: number) => new Promise<boolean>((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
  });
  const start = 4000 + Math.floor(Math.random() * 1000);
  for (let i = 0; i < 1000; i++) {
    const port = 4000 + ((start - 4000 + i) % 1000);
    if (port === 4045 || port === 4190) continue; // WHATWG bad ports: fetch() refuses them
    if (await tryPort(port)) return port;
  }
  throw new Error('no free port in 4000-4999');
}

async function waitUp(port: number): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < STARTUP_MS) {
    const ok = await new Promise<boolean>((resolve) => {
      const req = http.get(`http://127.0.0.1:${port}/admin`, (res) => { res.resume(); resolve((res.statusCode ?? 500) < 500); });
      req.on('error', () => resolve(false));
      req.setTimeout(2000, () => { req.destroy(); resolve(false); });
    });
    if (ok) return true;
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

interface Srv { proc: ChildProcess; base: string; log: string[] }

async function startServer(backend: 'json' | 'sqlite', root: string, opts: { mutation: boolean; capture: boolean }): Promise<Srv> {
  const port = await freePort();
  const log: string[] = [];
  const proc = spawn(process.execPath, [path.join(process.cwd(), 'dist', 'server', 'index-server.js')], {
    env: {
      ...process.env,
      INDEX_SERVER_DASHBOARD: '1',
      INDEX_SERVER_DASHBOARD_PORT: String(port),
      INDEX_SERVER_DIR: path.join(root, 'instructions'),
      INDEX_SERVER_STATE_DIR: path.join(root, 'state'),
      INDEX_SERVER_SQLITE_PATH: path.join(root, 'state', 'index.db'),
      INDEX_SERVER_STORAGE_BACKEND: backend,
      INDEX_SERVER_REVISION_HISTORY_ENABLED: opts.capture ? '1' : '0',
      INDEX_SERVER_MUTATION: opts.mutation ? '1' : '0',
      INDEX_SERVER_SEMANTIC_ENABLED: '0',
      INDEX_SERVER_ADMIN_API_KEY: '',
      NODE_ENV: 'test',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  proc.stderr?.on('data', (d: Buffer) => { log.push(d.toString()); if (log.length > 200) log.shift(); });
  if (!(await waitUp(port))) {
    proc.kill();
    throw new Error(`${backend} server did not start:\n${log.join('').slice(-3000)}`);
  }
  return { proc, base: `http://127.0.0.1:${port}`, log };
}

async function stopServer(s: Srv | null): Promise<void> {
  if (!s || s.proc.exitCode !== null) return;
  const exited = new Promise((r) => s.proc.once('exit', r));
  s.proc.stdin?.end();
  s.proc.kill();
  await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
}

async function api(base: string, method: string, p: string, body?: object): Promise<any> {
  const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', 'X-Index-Server': '1' }, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${p} -> ${res.status} ${JSON.stringify(json)}`);
  return json;
}

const dispatch = (base: string, body: object) => api(base, 'POST', '/api/tools/index_dispatch', body);
const currentBody = async (base: string) => (await api(base, 'GET', `/api/instructions/${ID}`)).content.body as string;

/** Open the dashboard, select ID in the tree view, and switch the detail pane to History. */
async function openHistory(page: Page, base: string) {
  await page.goto(`${base}/admin`);
  await page.evaluate(() => { (window as any).showSection?.('instructions'); });
  await page.click('.nav-btn[data-section="instructions"]', { timeout: 5_000 }).catch(() => {});
  await expect(page.locator('.auth-overlay')).toBeHidden(); // a login modal would block every row
  await page.waitForSelector('#instructions-list', { timeout: 15_000 });
  await page.evaluate(() => (window as any).setInstructionViewMode?.('tree'));
  await page.locator('#instruction-filter').fill(ID);
  await page.locator(`[data-tree-leaf="${ID}"]`).click();
  await page.locator('#instruction-detail-history-btn').click();
  await expect(page.locator('[data-rev-panel]')).toBeVisible();
  await expect(page.locator('[data-rev-current]')).toBeVisible();
}

for (const backend of ['json', 'sqlite'] as const) {
  test.describe(`Revision history panel (${backend}) @revisions`, () => {
    test.describe.configure({ mode: 'serial' });
    let root = '';
    let srv: Srv | null = null;

    test.beforeAll(async () => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), `s10-pw-${backend}-`));
      fs.mkdirSync(path.join(root, 'instructions'), { recursive: true });
      srv = await startServer(backend, root, { mutation: true, capture: true });
      await api(srv.base, 'POST', '/api/instructions', { name: ID, content: { id: ID, title: 'S10 revisions', body: BODY_1, priority: 50, categories: ['s10'] } });
      await api(srv.base, 'PUT', `/api/instructions/${ID}`, { content: { body: XSS_BODY } }); // captures r1
      await api(srv.base, 'PUT', `/api/instructions/${ID}`, { content: { body: BODY_3, title: 'S10 revisions v3' } }); // captures r2
      await api(srv.base, 'POST', `/api/instructions/${ID}/archive`, { reason: 'manual' });
      await api(srv.base, 'POST', `/api/instructions_archived/${ID}/restore`, {});
    });

    test.afterAll(async () => {
      await stopServer(srv);
      srv = null;
      try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort on Windows */ }
    });

    test('timeline lists kept revisions newest first, with lifecycle events and no capture-off banner', async ({ page }) => {
      const list = await dispatch(srv!.base, { action: 'listRevisions', id: ID });
      await openHistory(page, srv!.base);
      const revs = await page.locator('[data-rev-revision]').evaluateAll((els) => els.map((e) => Number(e.getAttribute('data-rev-revision'))));
      expect(revs).toEqual(list.items.map((i: any) => i.revision));
      expect(revs).toEqual([...revs].sort((a, b) => b - a));
      expect(revs.length).toBeGreaterThanOrEqual(2);
      await expect(page.locator('[data-rev-current]')).toContainText(`r${list.current.contentRevision}`);
      await expect(page.locator('[data-rev-event="archived"]')).toHaveCount(1);
      await expect(page.locator('[data-rev-event="restored"]')).toHaveCount(1);
      await expect(page.locator('[data-rev-capture-off]')).toHaveCount(0);
      await expect(page.locator('[data-rev-range]')).toContainText(`of ${list.total}`);
    });

    test('diff vs current shows the field diff and the body hunks', async ({ page }) => {
      await openHistory(page, srv!.base);
      await page.locator('[data-rev-diff-current="1"]').click();
      const pane = page.locator('[data-rev-diff-pane]');
      await expect(pane).toBeVisible();
      await expect(pane.locator('[data-rev-field="title"]')).toContainText('S10 revisions v3');
      // r1 is BODY_1; current is BODY_3 (or later, after the restore rows): line two -> line three.
      await expect(pane.locator('[data-rev-hunks] .rev-del')).toHaveText(['-line two']);
      await expect(pane.locator('[data-rev-hunks] .rev-add')).toHaveText(['+line three']);
    });

    test('a revision body containing <script> renders inert', async ({ page }) => {
      await page.addInitScript(() => { (window as any).__xss = undefined; });
      await openHistory(page, srv!.base);
      await page.locator('[data-rev-view="2"]').click();
      const body = page.locator('[data-rev-body="2"]');
      await expect(body).toHaveText(XSS_BODY);
      await page.locator('[data-rev-close]').click();
      await page.locator('[data-rev-diff-current="2"]').click();
      await expect(page.locator('[data-rev-diff-pane]')).toBeVisible();
      await page.waitForTimeout(300); // let a stray onerror fire, if any were rendered
      expect(await page.evaluate(() => (window as any).__xss)).toBeUndefined();
      expect(await page.locator('[data-rev-panel] script, [data-rev-panel] img').count()).toBe(0);
    });

    test('restore with a stale projection hash shows precondition_failed and writes nothing', async ({ page }) => {
      await openHistory(page, srv!.base);
      await page.locator('[data-rev-restore="1"]').click();
      await page.locator('[data-rev-reason]').fill('e2e stale restore');
      // Another writer changes the entry after the timeline was loaded.
      await api(srv!.base, 'PUT', `/api/instructions/${ID}`, { content: { body: 'changed out of band' } });
      await page.locator('[data-rev-restore-confirm="1"]').click();
      const alert = page.locator('[data-rev-notice="error"]');
      await expect(alert).toContainText('Not restored');
      await expect(alert).toContainText('changed after the history was loaded');
      await expect(page.locator('[data-rev-notice="success"]')).toHaveCount(0);
      expect(await currentBody(srv!.base)).toBe('changed out of band');
    });

    test('restore with a fresh hash writes r1 back as a new revision', async ({ page }) => {
      await openHistory(page, srv!.base);
      const before = await dispatch(srv!.base, { action: 'listRevisions', id: ID });
      await page.locator('[data-rev-restore="1"]').click();
      await page.locator('[data-rev-reason]').fill('e2e restore r1');
      await page.locator('[data-rev-restore-confirm="1"]').click();
      await expect(page.locator('[data-rev-notice="success"]')).toContainText('Restored r1');
      expect(await currentBody(srv!.base)).toBe(BODY_1);
      const after = await dispatch(srv!.base, { action: 'listRevisions', id: ID });
      expect(after.current.contentRevision).toBeGreaterThan(before.current.contentRevision);
      await expect(page.locator('[data-rev-current]')).toContainText(`r${after.current.contentRevision}`);
    });

    test('read-only server (MUTATION=0, capture off): history readable, banner shown, no restore', async ({ page }) => {
      await stopServer(srv);
      srv = await startServer(backend, root, { mutation: false, capture: false });
      await openHistory(page, srv.base);
      await expect(page.locator('[data-rev-capture-off]')).toBeVisible();
      expect(await page.locator('[data-rev-revision]').count()).toBeGreaterThanOrEqual(2);
      await expect(page.locator('[data-rev-readonly]')).toBeVisible();
      await expect(page.locator('[data-rev-restore]')).toHaveCount(0);
      // Server-side gate holds even if the UI were bypassed.
      const r = await dispatch(srv.base, { action: 'restoreRevision', id: ID, revision: 1, expectedRevision: 1, reason: 'bypass' });
      expect(r.error).toBe('mutation_blocked');
    });
  });
}
