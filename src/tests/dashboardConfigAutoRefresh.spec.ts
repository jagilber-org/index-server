/**
 * @vitest-environment jsdom
 *
 * D-S1 (#867 F010): the Configuration tab re-fetches /api/admin/config every
 * 15 s. Before this fix the refresh replaced #config-form wholesale, so an
 * unsaved edit, the focused field, the filter text and collapsed sections were
 * thrown away, and a later "Save all changes" saved nothing.
 *
 * Loads the REAL admin.config.render.js + admin.config.js into a DOM and drives
 * the real 15 s timer with fake timers. The contract:
 *   - nothing the user is doing is lost across a refresh;
 *   - when nothing changed on the server the form is not re-rendered at all;
 *   - when the server value of a field the user is editing changes, the edit
 *     is kept AND the new server value is shown next to it, never hidden.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const JS_DIR = path.resolve(__dirname, '..', 'dashboard', 'client', 'js');
const renderSrc = fs.readFileSync(path.join(JS_DIR, 'admin.config.render.js'), 'utf8');
const configSrc = fs.readFileSync(path.join(JS_DIR, 'admin.config.js'), 'utf8');

type W = Window & typeof globalThis & Record<string, any>;

interface Flag {
  name: string;
  category: string;
  description: string;
  stability: string;
  type: string;
  editable: boolean;
  value: unknown;
  default?: unknown;
  surfaces?: string[];
  reloadBehavior?: string;
  validation?: { enum?: string[] };
}

let flags: Flag[];
let posts: Array<Record<string, unknown>>;
let fetchCount: number;

function baseFlags(): Flag[] {
  return [
    { name: 'INDEX_SERVER_BOOTSTRAP_TOKEN_TTL_SEC', category: 'bootstrap', description: 'Token TTL', stability: 'stable', type: 'number', editable: true, value: 900, default: 900 },
    { name: 'INDEX_SERVER_LOG_LEVEL', category: 'logging', description: 'Log level', stability: 'stable', type: 'string', editable: true, value: 'info', default: 'info', validation: { enum: ['debug', 'info', 'warn'] } },
    { name: 'INDEX_SERVER_MUTATION', category: 'core', description: 'Allow writes', stability: 'stable', type: 'boolean', editable: true, value: true, default: true, surfaces: ['pinned'] },
    { name: 'INDEX_SERVER_HOOK_ON_CREATE', category: 'hooks', description: 'Create hook', stability: 'stable', type: 'string', editable: true, value: '', default: '' },
  ];
}

function jsonResponse(payload: unknown) {
  return { ok: true, status: 200, json: async () => payload };
}

function loadModules(): W {
  const w = window as unknown as W;
  document.body.innerHTML = `
    <div id="config-section" class="admin-section">
      <div id="config-form" class="loading">Loading configuration...</div>
    </div>`;
  w.showSuccess = vi.fn();
  w.showError = vi.fn();
  w.adminAuth = {
    adminFetch: async (url: string, init?: { method?: string; body?: string }) => {
      if (init && init.method === 'POST') {
        posts.push(JSON.parse(String(init.body || '{}')));
        return jsonResponse({ success: true, results: {} });
      }
      fetchCount++;
      return jsonResponse({ success: true, allFlags: flags.map((f) => ({ ...f })), timestamp: Date.now() });
    },
  };
  w.eval(renderSrc);
  w.eval(configSrc);
  return w;
}

async function flush(times = 12) {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

/** Advance past one auto-refresh tick and let the async load settle. */
async function tick(w: W) {
  await vi.advanceTimersByTimeAsync(15_000);
  await flush();
  void w;
}

function input(key: string): HTMLInputElement | HTMLSelectElement {
  const el = document.querySelector(`.cfg-flag-input[data-flag-key="${key}"]`);
  if (!el) throw new Error(`no control for ${key}`);
  return el as HTMLInputElement | HTMLSelectElement;
}

function typeInto(el: HTMLInputElement | HTMLSelectElement, value: string) {
  el.focus();
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('config tab auto refresh keeps what the user is doing (D-S1)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    flags = baseFlags();
    posts = [];
    fetchCount = 0;
  });

  afterEach(() => {
    const w = window as unknown as W;
    try { w.stopConfigAutoRefresh?.(); } catch { /* module may not have loaded */ }
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function open(): Promise<W> {
    const w = loadModules();
    await w.loadConfiguration();
    w.startConfigAutoRefresh();
    return w;
  }

  it('keeps an unsaved edit, the focused element and the caret when nothing changed on the server', async () => {
    const w = await open();
    const ttl = input('INDEX_SERVER_BOOTSTRAP_TOKEN_TTL_SEC') as HTMLInputElement;
    typeInto(ttl, '12345');
    const before = fetchCount;

    await tick(w);

    expect(fetchCount).toBeGreaterThan(before); // the refresh really ran
    const after = input('INDEX_SERVER_BOOTSTRAP_TOKEN_TTL_SEC') as HTMLInputElement;
    expect(after.value).toBe('12345');
    expect(document.activeElement).toBe(after);
    // No server change: the form must not have been rebuilt underneath the user.
    expect(after).toBe(ttl);
  });

  it('keeps edit, focus and caret when a DIFFERENT flag changed on the server', async () => {
    const w = await open();
    const ttl = input('INDEX_SERVER_BOOTSTRAP_TOKEN_TTL_SEC') as HTMLInputElement;
    typeInto(ttl, '12345');
    // jsdom number inputs do not support selection; caret is checked on a text-like flag below.
    flags[1].value = 'warn'; // someone else changed the log level

    await tick(w);

    expect((input('INDEX_SERVER_LOG_LEVEL') as HTMLSelectElement).value).toBe('warn');
    const after = input('INDEX_SERVER_BOOTSTRAP_TOKEN_TTL_SEC') as HTMLInputElement;
    expect(after.value).toBe('12345');
    expect(document.activeElement).toBe(after);
  });

  it('Save all changes after a refresh still sends the edit', async () => {
    const w = await open();
    typeInto(input('INDEX_SERVER_BOOTSTRAP_TOKEN_TTL_SEC'), '12345');
    flags[1].value = 'warn';
    await tick(w);

    await w.saveAllChanges();

    expect(posts).toHaveLength(1);
    expect(posts[0]).toEqual({ updates: { INDEX_SERVER_BOOTSTRAP_TOKEN_TTL_SEC: 12345 } });
  });

  it('shows a server-side change to the field being edited instead of hiding it', async () => {
    const w = await open();
    typeInto(input('INDEX_SERVER_BOOTSTRAP_TOKEN_TTL_SEC'), '12345');
    flags[0].value = 1800; // changed elsewhere while the user was typing

    await tick(w);

    const after = input('INDEX_SERVER_BOOTSTRAP_TOKEN_TTL_SEC') as HTMLInputElement;
    expect(after.value).toBe('12345'); // the user's edit wins locally...
    const row = after.closest('.cfg-flag-row') as HTMLElement;
    const notice = row.querySelector('.cfg-flag-conflict') as HTMLElement | null;
    expect(notice).not.toBeNull(); // ...but the change is announced on the row
    expect(notice!.textContent).toContain('1800');
    expect(notice!.getAttribute('role')).toBe('status');

    // Saving sends the user's value, which now differs from the server's 1800.
    await w.saveAllChanges();
    expect(posts[0]).toEqual({ updates: { INDEX_SERVER_BOOTSTRAP_TOKEN_TTL_SEC: 12345 } });
  });

  it('drops the conflict notice once the user discards the edit', async () => {
    const w = await open();
    const ttl = input('INDEX_SERVER_BOOTSTRAP_TOKEN_TTL_SEC');
    typeInto(ttl, '12345');
    flags[0].value = 1800;
    await tick(w);
    // User accepts the server's value by typing it.
    typeInto(input('INDEX_SERVER_BOOTSTRAP_TOKEN_TTL_SEC'), '1800');
    await tick(w);

    const row = input('INDEX_SERVER_BOOTSTRAP_TOKEN_TTL_SEC').closest('.cfg-flag-row') as HTMLElement;
    expect(row.querySelector('.cfg-flag-conflict')).toBeNull();
  });

  it('keeps the filter text applied and collapsed sections collapsed across a re-render', async () => {
    const w = await open();
    const search = document.getElementById('cfg-flag-search') as HTMLInputElement;
    search.value = 'log level';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    const pinnedHeader = document.querySelector('#cfg-section-pinned .cfg-section-header') as HTMLElement;
    pinnedHeader.click();
    expect(document.getElementById('cfg-section-pinned')!.getAttribute('data-collapsed')).toBe('true');
    flags[2].value = false; // force a real re-render

    await tick(w);

    const search2 = document.getElementById('cfg-flag-search') as HTMLInputElement;
    expect(search2.value).toBe('log level');
    const ttlRow = document.querySelector('.cfg-flag-row[data-flag-key="INDEX_SERVER_BOOTSTRAP_TOKEN_TTL_SEC"]') as HTMLElement;
    expect(ttlRow.style.display).toBe('none');
    const pinned = document.getElementById('cfg-section-pinned')!;
    expect(pinned.getAttribute('data-collapsed')).toBe('true');
    expect(pinned.querySelector('.cfg-section-body')!.hasAttribute('hidden')).toBe(true);
    expect((input('INDEX_SERVER_MUTATION') as HTMLSelectElement).value).toBe('false');
  });

  it('keeps the caret position in a text field across a re-render', async () => {
    flags.push({ name: 'INDEX_SERVER_DIR', category: 'core', description: 'Catalog dir', stability: 'stable', type: 'string', editable: true, value: '/data/a', default: '' });
    const w = await open();
    const dir = input('INDEX_SERVER_DIR') as HTMLInputElement;
    typeInto(dir, '/data/abc');
    dir.setSelectionRange(3, 5);
    flags[1].value = 'warn';

    await tick(w);

    const after = input('INDEX_SERVER_DIR') as HTMLInputElement;
    expect(document.activeElement).toBe(after);
    expect(after.value).toBe('/data/abc');
    expect([after.selectionStart, after.selectionEnd]).toEqual([3, 5]);
  });

  it('keeps a typed lifecycle hook command across a re-render', async () => {
    const w = await open();
    const hook = document.querySelector('.cfg-hook-command-input[data-hook-key="INDEX_SERVER_HOOK_ON_CREATE"]') as HTMLInputElement;
    hook.value = 'node notify.js';
    hook.dispatchEvent(new Event('input', { bubbles: true }));
    flags[1].value = 'warn';

    await tick(w);

    const after = document.querySelector('.cfg-hook-command-input[data-hook-key="INDEX_SERVER_HOOK_ON_CREATE"]') as HTMLInputElement;
    expect(after.value).toBe('node notify.js');
  });

  it('a refresh with no edits still picks up server changes', async () => {
    const w = await open();
    flags[0].value = 60;
    await tick(w);
    expect((input('INDEX_SERVER_BOOTSTRAP_TOKEN_TTL_SEC') as HTMLInputElement).value).toBe('60');
    expect(document.querySelector('.cfg-flag-conflict')).toBeNull();
  });
});
