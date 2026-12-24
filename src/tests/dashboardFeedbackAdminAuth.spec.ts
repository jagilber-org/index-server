/**
 * @vitest-environment jsdom
 *
 * Release review (#867) item 7: the Feedback tab called fetch() directly, so it
 * never sent the admin key. With INDEX_SERVER_ADMIN_API_KEY set, every
 * /api/admin/feedback call got 401 and the tab stayed empty, with no login
 * prompt. It now goes through adminAuth.adminFetch, which adds the key and
 * prompts on 401, like every other tab.
 */
import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const SRC = fs.readFileSync(path.resolve(__dirname, '..', 'dashboard', 'client', 'js', 'admin.feedback.js'), 'utf8');
type W = Window & typeof globalThis & Record<string, any>;

describe('Feedback tab uses the admin-key aware fetch (#867)', () => {
  it('loads entries through adminAuth.adminFetch, never bare fetch', async () => {
    const w = window as unknown as W;
    document.body.innerHTML = `<div id="feedback-section"><div id="feedback-table"></div><span id="fb-count"></span>
      <input id="feedback-filter"><select id="feedback-status-filter"></select><select id="feedback-sort" data-fb-action="sort"></select>
      <div id="feedback-detail" class="hidden"><span id="feedback-detail-title"></span></div></div>`;
    const calls: Array<{ url: string; method: string }> = [];
    w.adminAuth = { adminFetch: vi.fn(async (url: string, init?: { method?: string; headers?: Record<string, string> }) => {
      calls.push({ url, method: (init && init.method) || 'GET' });
      expect(init?.headers?.['X-Index-Server']).toBe('1'); // CSRF proof still sent (#672)
      return { ok: true, status: 200, text: async () => JSON.stringify({ entries: [{ id: 'fb-1', title: 't', type: 'issue', severity: 'low', status: 'new', timestamp: '2026-12-01T00:00:00Z' }], total: 1 }) };
    }) };
    const bare = vi.fn(async () => { throw new Error('bare fetch must not be used'); });
    w.fetch = bare as any;
    w.adminUtils = { escapeHtml: (s: unknown) => String(s ?? '') };
    w.eval(SRC);
    await w.initFeedback();
    expect(bare).not.toHaveBeenCalled();
    expect(calls[0]).toMatchObject({ url: '/api/admin/feedback', method: 'GET' });
    expect(document.querySelectorAll('.feedback-row').length).toBe(1);
  });
});
