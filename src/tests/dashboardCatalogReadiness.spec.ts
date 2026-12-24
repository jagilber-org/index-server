/**
 * @vitest-environment jsdom
 *
 * #867: a new user's first minute. On the first start of a new catalog every
 * catalog route answers 503 `catalog_preparing` until preparation ends.
 * Measured before the fix (8,000-entry catalog, 16 s preparation, page open
 * from the start): the Overview showed "Stats unavailable" and a CRITICAL
 * System Health card, the SQLite tab never appeared, and the panels stayed
 * like that ~28 s after preparation ended.
 *
 * Loads the real admin.readiness.js against the header from admin.html:
 * the first "preparing" answer shows a calm note and a PREPARING badge, the
 * module polls health_check, and fires 'index-server:catalog-ready' as soon as
 * the catalog is ready, without a page reload.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const CLIENT = path.resolve(__dirname, '..', 'dashboard', 'client');
const html = fs.readFileSync(path.join(CLIENT, 'admin.html'), 'utf8');
type W = Window & typeof globalThis & Record<string, any>;

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

let catalogState = 'preparing';
let calls: string[] = [];

function mount(): W {
  const w = window as unknown as W;
  const start = html.indexOf('<div class="admin-header">');
  const end = html.indexOf('<!-- Row 3: navigation -->', start);
  const block = (id: string) => { const i = html.indexOf(`<div id="${id}"`); return i < 0 ? '' : html.slice(i, html.indexOf('</div>', i) + 6); };
  document.body.innerHTML = `${html.slice(start, end)}</div>${block('storage-note')}${block('catalog-preparing-note')}`;
  w.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url.includes('/api/tools/health_check')) {
      return json(200, { status: catalogState === 'ready' ? 'ok' : 'degraded', catalog: { state: catalogState, reason: catalogState === 'ready' ? 'ready' : 'catalog_preparing', progress: { step: 'importing', done: 3, total: 8 } } });
    }
    if (url.includes('/api/admin/stats') && catalogState !== 'ready') {
      return json(503, { error: 'catalog_preparing', readiness: { state: 'preparing', progress: { step: 'importing' } } }, { 'Retry-After': '2' });
    }
    if (url.includes('/api/other-503')) return json(503, { error: 'something else' });
    return json(200, { success: true });
  }) as never;
  w.eval(fs.readFileSync(path.join(CLIENT, 'js', 'admin.readiness.js'), 'utf8'));
  return w;
}

const note = () => document.getElementById('catalog-preparing-note') as HTMLElement;
const badge = () => document.getElementById('health-badge') as HTMLElement;

beforeEach(() => { catalogState = 'preparing'; calls = []; vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); document.body.innerHTML = ''; delete (window as any).adminReadiness; });

describe('dashboard during catalog preparation (#867)', () => {
  it('admin.html loads admin.readiness.js first, not deferred, and has the note under the header', () => {
    const first = html.indexOf('<script');
    expect(html.slice(first, html.indexOf('</script>', first))).toContain('src="js/admin.readiness.js"');
    expect(html).toMatch(/<script src="js\/admin\.readiness\.js"><\/script>/);
    expect(html.match(/id="catalog-preparing-note"/g)).toHaveLength(1);
  });

  it('a 503 catalog_preparing answer shows a calm note and a PREPARING badge, not DEGRADED', async () => {
    const w = mount();
    expect(w.adminReadiness.preparing).toBe(false);
    expect(note().hidden).toBe(true);
    const res = await w.fetch('/api/admin/stats');
    expect(res.status).toBe(503); // the caller still gets the answer
    expect(w.adminReadiness.preparing).toBe(true);
    expect(note().hidden).toBe(false);
    expect(note().textContent).toMatch(/Preparing the catalog \(importing\)/);
    expect(badge().textContent).toBe('PREPARING');
    expect(badge().classList.contains('health-preparing')).toBe(true);
    expect(badge().classList.contains('health-bad')).toBe(false);
  });

  it('polls health_check, shows progress, and fires catalog-ready as soon as the catalog is ready', async () => {
    const w = mount();
    const ready = vi.fn();
    w.addEventListener('index-server:catalog-ready', ready);
    await w.fetch('/api/admin/stats');

    await vi.advanceTimersByTimeAsync(w.adminReadiness.POLL_MS);
    expect(calls.filter((c) => c.includes('health_check'))).toHaveLength(1);
    expect(note().textContent).toMatch(/importing, 3 of 8/);
    expect(ready).not.toHaveBeenCalled();

    catalogState = 'ready';
    await vi.advanceTimersByTimeAsync(w.adminReadiness.POLL_MS);
    expect(ready).toHaveBeenCalledTimes(1);
    expect(w.adminReadiness.preparing).toBe(false);
    expect(note().hidden).toBe(true);
    expect(badge().classList.contains('health-preparing')).toBe(false);

    // Polling stops once ready.
    const n = calls.length;
    await vi.advanceTimersByTimeAsync(w.adminReadiness.POLL_MS * 4);
    expect(calls.length).toBe(n);
  });

  it('a failed preparation says so and keeps checking', async () => {
    const w = mount();
    await w.fetch('/api/admin/stats');
    catalogState = 'failed';
    await vi.advanceTimersByTimeAsync(w.adminReadiness.POLL_MS);
    expect(note().textContent).toMatch(/Preparing the catalog failed/);
    expect(badge().textContent).toBe('DEGRADED');
    catalogState = 'ready';
    await vi.advanceTimersByTimeAsync(w.adminReadiness.POLL_MS);
    expect(w.adminReadiness.preparing).toBe(false);
  });

  it('other 503 answers, and ordinary answers, change nothing', async () => {
    const w = mount();
    await w.fetch('/api/other-503');
    await w.fetch('/api/status');
    expect(w.adminReadiness.preparing).toBe(false);
    expect(note().hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls.some((c) => c.includes('health_check'))).toBe(false);
  });
});
