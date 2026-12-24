/**
 * @vitest-environment jsdom
 *
 * D-S2 (release review): the dashboard runs under a nonce-based CSP, so the
 * browser never executes an `on*=` attribute. admin.boot.js instead parses each
 * attribute and calls the named function. Handlers it could not parse were
 * dropped with a console warning (Run Groom), or called with `undefined`
 * arguments (session paging), and four buttons had no handler at all.
 *
 * These rows load the REAL admin.html markup and the REAL client modules into a
 * DOM and fire every control, so a handler that does not run fails here.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const CLIENT = path.resolve(__dirname, '..', 'dashboard', 'client');
const JS = path.join(CLIENT, 'js');
const html = fs.readFileSync(path.join(CLIENT, 'admin.html'), 'utf8');
const src = (f: string) => fs.readFileSync(path.join(JS, f), 'utf8');

type W = Window & typeof globalThis & Record<string, any>;

/**
 * Markup with every <script> element removed, by parsing it. A pattern misses
 * <SCRIPT> and </script > (CodeQL js/bad-tag-filter); the parser does not.
 */
function withoutScripts(markup: string, part: 'document' | 'body' = 'document'): string {
  const doc = new DOMParser().parseFromString(markup, 'text/html');
  for (const s of Array.from(doc.querySelectorAll('script'))) s.remove();
  return part === 'body' ? doc.body.innerHTML : doc.documentElement.outerHTML;
}

/** admin.html <body> without any <script> element. */
function bodyMarkup(): string {
  const body = html.slice(html.indexOf('<body'), html.lastIndexOf('</body>'));
  return withoutScripts(body.replace(/^<body[^>]*>/, ''), 'body');
}

// admin.html declares handlers as data-on* attributes: a real on* attribute is
// refused by the CSP and logged as a violation on every page load, even though
// admin.boot.js takes the handler over.
const EVENT_ATTRS = ['data-onclick', 'data-onchange', 'data-oninput', 'data-onsubmit'];
const EVENT_FOR: Record<string, string> = { 'data-onclick': 'click', 'data-onchange': 'change', 'data-oninput': 'input', 'data-onsubmit': 'submit' };
const RAW_HANDLER_RE = /<[a-z][^>]*\son(click|change|input|submit|keydown|keyup|load|error|blur|focus)\s*=/gi;
const NOT_HANDLERS = new Set(['if', 'function', 'confirm', 'parseInt', 'catch', 'try', 'return', 'stopPropagation', 'preventDefault', 'getElementById', 'warn']);

interface Fetch { url: string; method: string; body: unknown }
let fetches: Fetch[];
let warns: string[];
let errors: string[];

function jsonResponse(payload: unknown) {
  return { ok: true, status: 200, json: async () => payload, headers: { get: () => null } };
}

function mountPage(): W {
  const w = window as unknown as W;
  document.body.innerHTML = bodyMarkup();
  fetches = [];
  w.adminAuth = {
    adminFetch: async (url: string, init?: { method?: string; body?: string }) => {
      fetches.push({ url: String(url), method: (init && init.method) || 'GET', body: init && init.body ? JSON.parse(init.body) : undefined });
      if (String(url).startsWith('/api/admin/sessions') && (!init || !init.method)) {
        return jsonResponse({ success: true, sessions: [] });
      }
      if (String(url).startsWith('/api/admin/maintenance/backups')) return jsonResponse({ backups: [] });
      return jsonResponse({ success: true, result: { recommendations: [], dryRun: false }, history: [] });
    },
  };
  w.showSuccess = vi.fn();
  w.showError = vi.fn();
  w.escapeHtml = (s: unknown) => String(s ?? '');
  w.adminUtils = { escapeHtml: w.escapeHtml };
  return w;
}

// Document listeners the evaluated modules add, removed after each test so an
// earlier test's DOMContentLoaded handlers never wire up a later test's page.
const docListeners: Array<[string, EventListenerOrEventListenerObject, boolean | AddEventListenerOptions | undefined]> = [];

function loadModules(w: W, files: string[]) {
  stopBootTimers(w); // one admin.boot.js per page, as in the browser
  const add = document.addEventListener.bind(document);
  document.addEventListener = ((type: string, fn: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => { docListeners.push([type, fn, opts]); add(type, fn, opts); }) as typeof document.addEventListener;
  try { for (const f of files) w.eval(src(f)); } finally { document.addEventListener = add; }
  document.dispatchEvent(new Event('DOMContentLoaded'));
}

/**
 * Stop the intervals admin.boot.js starts. Left running, the 600 ms nav timer
 * fires after the jsdom environment is torn down and fails the whole run with
 * "document is not defined".
 */
function stopBootTimers(w: W) {
  for (const k of ['__adminNavActive', '__adminRefresh']) { if (w[k]) clearInterval(w[k]); delete w[k]; }
}

afterEach(() => {
  stopBootTimers(window as unknown as W);
  for (const [type, fn, opts] of docListeners.splice(0)) document.removeEventListener(type, fn, opts);
});

async function flush(times = 12) {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

function sessions(n: number) {
  return Array.from({ length: n }, (_, i) => ({
    id: `sess-${String(i + 1).padStart(3, '0')}`,
    userId: 'admin',
    ipAddress: '127.0.0.1',
    startTime: '2026-12-01T10:00:00Z',
    lastActivity: '2026-12-01T10:05:00Z',
  }));
}

function shownSessionIds(): string[] {
  return Array.from(document.querySelectorAll('#sessions-list [data-session]')).map((el) => el.getAttribute('data-session') || '');
}

describe('dashboard inline handlers all run (D-S2)', () => {
  beforeEach(() => {
    warns = [];
    errors = [];
    vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => { warns.push(a.map(String).join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errors.push(a.map(String).join(' ')); });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('admin.html and the client modules contain no on* handler attributes (CSP would log a violation)', () => {
    const offenders: string[] = [];
    const markup = withoutScripts(html);
    for (const m of markup.matchAll(RAW_HANDLER_RE)) offenders.push(`admin.html: ${m[0].slice(0, 80)}`);
    for (const f of fs.readdirSync(JS).filter((x) => /^admin\..*\.js$/.test(x))) {
      for (const m of src(f).matchAll(RAW_HANDLER_RE)) offenders.push(`${f}: ${m[0].slice(0, 80)}`);
    }
    expect(offenders).toEqual([]);
  });

  it('a data-on* attribute added after boot is never executed (only server-sent markup is trusted)', async () => {
    const w = mountPage();
    loadModules(w, ['admin.boot.js']);
    let called = 0;
    w.injectedTarget = () => { called++; };
    const div = document.createElement('div');
    div.innerHTML = '<button id="late" data-onclick="injectedTarget()">x</button>';
    document.body.appendChild(div);
    await flush();
    (document.getElementById('late') as HTMLButtonElement).click();
    expect(called).toBe(0);
  });

  it('every data-on* attribute in admin.html reaches a function with fully resolved arguments', () => {
    const w = mountPage();
    // Snapshot the handlers before admin.boot.js converts them.
    const found: Array<{ el: Element; attr: string; code: string }> = [];
    for (const attr of EVENT_ATTRS) {
      document.querySelectorAll(`[${attr}]`).forEach((el) => found.push({ el, attr, code: el.getAttribute(attr) || '' }));
    }
    expect(found.length).toBeGreaterThan(40);

    loadModules(w, ['admin.boot.js']);

    // A spy for every function name any handler mentions. Installed after boot,
    // which publishes the real window.showSection; handlers resolve at event time.
    const calls: Record<string, unknown[][]> = {};
    const names = new Set<string>();
    for (const h of found) {
      for (const m of h.code.matchAll(/([A-Za-z_$][\w$]*)\s*\(/g)) if (!NOT_HANDLERS.has(m[1])) names.add(m[1]);
    }
    for (const n of names) {
      calls[n] = [];
      w[n] = (...args: unknown[]) => { calls[n].push(args); };
    }
    w.confirm = () => true;

    const failures: string[] = [];
    for (const h of found) {
      const before = Object.values(calls).reduce((a, c) => a + c.length, 0);
      const ev = new Event(EVENT_FOR[h.attr], { bubbles: true, cancelable: true });
      h.el.dispatchEvent(ev);
      const after = Object.values(calls).reduce((a, c) => a + c.length, 0);
      if (after === before) { failures.push(`${h.attr}="${h.code}" did not run`); continue; }
      for (const [n, list] of Object.entries(calls)) {
        const last = list[list.length - 1];
        if (!last) continue;
        if (last.some((a) => a === undefined || (typeof a === 'number' && Number.isNaN(a)))) {
          failures.push(`${h.attr}="${h.code}" called ${n} with an unresolved argument: ${JSON.stringify(last)}`);
        }
      }
      for (const list of Object.values(calls)) list.length = 0;
    }
    expect(failures).toEqual([]);
    expect(warns.filter((m) => m.includes('Unrecognized inline handler'))).toEqual([]);
    expect(errors.filter((m) => m.includes('inline handler failed'))).toEqual([]);
  });

  it('every data-on* attribute in admin.html parses to a function some module puts on window', () => {
    const w = mountPage();
    loadModules(w, ['admin.boot.js']);
    const parse = w.adminInlineHandlers && w.adminInlineHandlers.parse;
    expect(typeof parse).toBe('function');
    const files = fs.readdirSync(JS).filter((f) => /^admin\..*\.js$/.test(f));
    const bad: string[] = [];
    let seen = 0;
    for (const f of ['admin.html']) {
      const text = html;
      for (const m of text.matchAll(/\sdata-on(click|change|input|submit)="([^"]*)"/g)) {
        seen++;
        const code = m[2].replace(/\$\{[^}]*\}/g, 'x');
        const parsed = parse(code);
        if (!parsed) { bad.push(`${f}: on${m[1]}="${m[2]}" does not parse`); continue; }
        const exported = new RegExp(`window\\.${parsed.name}\\s*=|\\b${parsed.name}\\s*[,:]|function ${parsed.name}\\b`).test(files.map(src).join('\n') + html);
        if (!exported) bad.push(`${f}: on${m[1]}="${m[2]}" calls ${parsed.name}, which no module puts on window`);
      }
    }
    expect(seen).toBeGreaterThan(0);
    expect(bad).toEqual([]);
  });

  it('the parser refuses what it cannot resolve instead of passing undefined', () => {
    const w = mountPage();
    loadModules(w, ['admin.boot.js']);
    const { parse } = w.adminInlineHandlers;
    expect(parse("showSection('graph')")).toEqual({ name: 'showSection', args: [{ kind: 'literal', value: 'graph' }] });
    expect(parse("window.showSection && window.showSection('graph')")).toEqual({ name: 'showSection', args: [{ kind: 'literal', value: 'graph' }] });
    expect(parse('handleBackupFileSelected(event)')).toEqual({ name: 'handleBackupFileSelected', args: [{ kind: 'event' }] });
    expect(parse('setSessionsPage(window.__sessionsPage-1)')).toBeNull();
    expect(parse('changeSessionsPageSize(parseInt(this.value,10))')).toBeNull();
    expect(parse("if(confirm('x')) run(false)")).toBeNull();
    expect(parse("first('a'); second('b')")).toBeNull();
    expect(parse('event.stopPropagation()')).toBeNull();
  });

  it('session paging moves between pages and the page size select applies', async () => {
    const w = mountPage();
    loadModules(w, ['admin.sessions.js', 'admin.boot.js']);
    w.displaySessions(sessions(60));
    expect(shownSessionIds()).toHaveLength(25);
    expect(shownSessionIds()[0]).toBe('sess-001');

    (document.querySelector('#sessions-pagination [data-role="next-page"]') as HTMLButtonElement).click();
    expect(shownSessionIds()[0]).toBe('sess-026');
    expect(document.querySelector('#sessions-pagination [data-role="page-info"]')!.textContent).toBe('Page 2 / 3');

    (document.querySelector('#sessions-pagination [data-role="prev-page"]') as HTMLButtonElement).click();
    expect(shownSessionIds()[0]).toBe('sess-001');

    const size = document.querySelector('#sessions-pagination [data-role="page-size"]') as HTMLSelectElement;
    size.value = '10';
    size.dispatchEvent(new Event('change', { bubbles: true }));
    expect(shownSessionIds()).toHaveLength(10);
    expect(document.querySelector('#sessions-pagination [data-role="page-info"]')!.textContent).toBe('Page 1 / 6');
  });

  it('Create Test Session, Refresh, Refresh History and Terminate are wired', async () => {
    const w = mountPage();
    loadModules(w, ['admin.sessions.js', 'admin.boot.js']);
    const btn = (label: string) => Array.from(document.querySelectorAll('#sessions-section button')).find((b) => (b.textContent || '').trim() === label) as HTMLButtonElement;

    btn('Create Test Session').click();
    await flush();
    expect(fetches.some((f) => f.url === '/api/admin/sessions' && f.method === 'POST')).toBe(true);

    fetches.length = 0;
    btn('🔄 Refresh').click();
    await flush();
    expect(fetches.some((f) => f.url === '/api/admin/sessions' && f.method === 'GET')).toBe(true);

    fetches.length = 0;
    btn('🔄 Refresh History').click();
    await flush();
    expect(fetches.some((f) => f.url.startsWith('/api/admin/sessions/history'))).toBe(true);

    w.displaySessions(sessions(2));
    fetches.length = 0;
    w.confirm = () => true;
    (document.querySelector('#sessions-list [data-session="sess-002"] button') as HTMLButtonElement).click();
    await flush();
    expect(fetches.some((f) => f.url === '/api/admin/sessions/sess-002' && f.method === 'DELETE')).toBe(true);
  });

  it('Run Groom asks first, does nothing when declined, and runs a real groom when confirmed', async () => {
    const w = mountPage();
    loadModules(w, ['admin.maintenance.js', 'admin.boot.js']);
    const run = Array.from(document.querySelectorAll('#maintenance-section button')).find((b) => (b.textContent || '').includes('Run Groom')) as HTMLButtonElement;
    expect(run).toBeTruthy();

    const asked: string[] = [];
    w.confirm = (m?: string) => { asked.push(String(m)); return false; };
    run.click();
    await flush();
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(/Dry Run/);
    expect(fetches.filter((f) => f.url === '/api/tools/index_groom')).toEqual([]);

    w.confirm = (m?: string) => { asked.push(String(m)); return true; };
    run.click();
    await flush();
    const groom = fetches.filter((f) => f.url === '/api/tools/index_groom');
    expect(groom).toHaveLength(1);
    expect(groom[0]).toMatchObject({ method: 'POST', body: { mode: { dryRun: false } } });
  });

  it('Dry Run grooms without asking and the backup Refresh button reloads backups', async () => {
    const w = mountPage();
    loadModules(w, ['admin.maintenance.js', 'admin.boot.js']);
    w.confirm = () => { throw new Error('dry run must not ask'); };
    const dry = Array.from(document.querySelectorAll('#maintenance-section button')).find((b) => (b.textContent || '').includes('Dry Run')) as HTMLButtonElement;
    dry.click();
    await flush();
    expect(fetches.filter((f) => f.url === '/api/tools/index_groom')[0]).toMatchObject({ body: { mode: { dryRun: true } } });

    fetches.length = 0;
    (document.querySelector('#maintenance-section .restore-header button') as HTMLButtonElement).click();
    await flush();
    expect(fetches.some((f) => f.url.startsWith('/api/admin/maintenance/backups'))).toBe(true);
  });

  it('feedback checkbox and action cells do not open the row editor and log no handler errors', async () => {
    const w = mountPage();
    const entry = { id: 'fb-0001-aaaa', title: 'Search misses synonyms', type: 'issue', severity: 'low', status: 'new', timestamp: '2026-12-01T10:00:00Z', description: 'x' };
    // admin.feedback.js goes through adminAuth.adminFetch (#867 round 2 item 7).
    w.adminAuth.adminFetch = (async (url: string, init?: { method?: string }) => {
      fetches.push({ url: String(url), method: (init && init.method) || 'GET', body: undefined });
      return { ok: true, status: 200, text: async () => JSON.stringify({ entries: [entry], total: 1 }) };
    }) as any;
    loadModules(w, ['admin.feedback.js', 'admin.boot.js']);
    await w.initFeedback();
    await flush();
    const cell = document.querySelector('.feedback-row .fb-check') as HTMLElement;
    expect(cell).toBeTruthy();
    expect(cell.hasAttribute('onclick')).toBe(false);
    cell.click();
    await flush();
    const detail = document.getElementById('feedback-detail');
    expect(detail && !detail.classList.contains('hidden') && detail.style.display !== 'none').toBe(false);
    expect(errors.filter((m) => m.includes('inline handler failed'))).toEqual([]);
  });
});

describe('generated controls are wired without inline handlers', () => {
  beforeEach(() => {
    warns = [];
    errors = [];
    vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => { warns.push(a.map(String).join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errors.push(a.map(String).join(' ')); });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('backup toolbar buttons and filter in Maintenance Control run their functions', async () => {
    const w = mountPage();
    loadModules(w, ['admin.maintenance.js', 'admin.boot.js']);
    w.displayMaintenanceStatus({ maintenanceMode: false, systemHealth: {}, backups: [] });
    const calls: string[] = [];
    for (const n of ['selectLatestBackup', 'deleteSelectedBackup', 'promptPruneBackups', 'filterBackupRows']) w[n] = () => { calls.push(n); };
    const btn = (t: string) => Array.from(document.querySelectorAll('#maintenance-control button')).find((b) => (b.textContent || '').trim().startsWith(t)) as HTMLButtonElement;
    btn('Select Latest').click();
    btn('Delete Selected').click();
    btn('Prune').click();
    const search = document.getElementById('backup-search') as HTMLInputElement;
    search.value = 'x';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    expect(calls).toEqual(['selectLatestBackup', 'deleteSelectedBackup', 'promptPruneBackups', 'filterBackupRows']);
    expect(search.getAttribute('aria-label')).toBeTruthy();
  });
});

describe('admin.boot.js timers can be stopped (#867 round 4)', () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('keeps every interval it starts on window, and a second boot replaces rather than adds one', () => {
    vi.useFakeTimers();
    const w = mountPage();
    w.eval(src('admin.boot.js'));
    document.dispatchEvent(new Event('DOMContentLoaded'));
    document.dispatchEvent(new Event('DOMContentLoaded'));
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    stopBootTimers(w);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('Monitoring log tail button (#867 round 4, found in Chrome)', () => {
  afterEach(() => { vi.restoreAllMocks(); delete (window as any).EventSource; });

  it('one click starts the tail and the next stops it (the handler runs once per click)', () => {
    const w = mountPage();
    const opened: string[] = [];
    w.EventSource = class { onmessage: unknown = null; onerror: unknown = null; constructor(url: string) { opened.push(url); } close() { /* closed */ } } as any;
    loadModules(w, ['admin.logs.js', 'admin.boot.js']);
    const btn = document.getElementById('log-tail-btn') as HTMLButtonElement;
    btn.click();
    expect(btn.textContent).toMatch(/Stop Tail/);
    expect(opened).toEqual(['/api/logs/stream']);
    btn.click();
    expect(btn.textContent).toMatch(/Start Tail/);
  });
});
