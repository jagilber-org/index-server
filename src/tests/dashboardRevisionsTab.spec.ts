/**
 * @vitest-environment jsdom
 *
 * #842 — the dashboard Revisions tab. Loads the REAL admin.revisions.js and
 * admin.revisions.tab.js into jsdom, inside the REAL #revisions-section markup
 * taken from admin.html, with adminAuth.adminFetch answered in memory for
 * GET /api/revisions/catalog, GET /api/metrics and POST /api/tools/index_dispatch.
 *
 * The client files are read inside each row, not at import, so a missing
 * module fails each row on its own rather than failing collection.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const CLIENT = path.resolve(__dirname, '..', 'dashboard', 'client');
const HTML = path.join(CLIENT, 'admin.html');
const PANEL = path.join(CLIENT, 'js', 'admin.revisions.js');
const TAB = path.join(CLIENT, 'js', 'admin.revisions.tab.js');

type W = Window & typeof globalThis & Record<string, any>;
type Rec = Record<string, any>;

const XSS = '<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>';

interface Fixture {
  items: Rec[];
  recent: Rec[];
  captureEnabled: boolean;
  status: Rec;
  metrics: Rec | null;
  mutationEnabled: boolean;
  catalogStatus?: number;
  wouldPrune: Rec[];
  prune?: Rec;
}

let calls: Rec[] = [];
let urls: string[] = [];

function iso(minute: number): string {
  return new Date(Date.UTC(2026, 10, 21, 9, minute, 0)).toISOString();
}

function baseFixture(over: Partial<Fixture> = {}): Fixture {
  return {
    items: [
      { id: 'alpha', status: 'active', revisions: 3, bytes: 3000, newestRevision: 3, newestCapturedAt: iso(30), oldestCapturedAt: iso(1), lastMutationType: 'patch', events: 0, lastEvent: null },
      { id: 'bravo', status: 'archived', revisions: 1, bytes: 900, newestRevision: 1, newestCapturedAt: iso(10), oldestCapturedAt: iso(10), lastMutationType: 'add-overwrite', events: 1, lastEvent: { kind: 'archived', ts: iso(11), revision: 2 } },
      { id: 'charlie', status: 'removed', revisions: 7, bytes: 12000, newestRevision: 7, newestCapturedAt: iso(20), oldestCapturedAt: iso(2), lastMutationType: 'remove', events: 1, lastEvent: { kind: 'removed', ts: iso(20), revision: 8 } },
    ],
    recent: [
      { type: 'revision', id: 'alpha', ts: iso(30), revision: 3, mutationType: 'patch', actor: 'agent-a', summary: 'tightened wording' },
      { type: 'event', id: 'charlie', ts: iso(20), revision: 8, kind: 'removed', actor: null },
    ],
    captureEnabled: true,
    status: {
      captureEnabled: true,
      policy: { maxPerEntry: 50, retentionDays: 365, hardCapPerEntry: 1000, cleanupIntervalMs: 86_400_000 },
      totals: { ids: 3, revisions: 11, bytes: 15900 },
      pendingPrune: 2,
      lastCleanup: { at: iso(5), durationMs: 12, pruned: 4 },
      journal: { pendingIntents: 0, quarantined: 0 },
      captureStateWindows: [],
      integrity: { lastRun: null, findings: null },
    },
    metrics: { captured: { count: 9, bytes: 8000 }, noop: { count: 0 }, failed: { count: 0 }, pruned: { count: 4, bytes: 100 }, purged: { count: 0, bytes: 0 }, restored: { count: 1, bytes: 10 }, hardCapped: { count: 0 }, cleanup: { runs: 2, failed: 0 } },
    mutationEnabled: true,
    wouldPrune: [{ id: 'charlie', revisions: [1, 2] }],
    ...over,
  };
}

function reply(status: number, body: Rec) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function server(fx: Fixture) {
  return async (url: string, init: Rec = {}) => {
    urls.push(url);
    if (url.startsWith('/api/revisions/catalog')) {
      if (fx.catalogStatus) return reply(fx.catalogStatus, { error: 'denied' });
      return reply(200, { captureEnabled: fx.captureEnabled, totals: fx.status.totals, items: fx.items, recent: fx.recent, recentLimit: 50 });
    }
    if (url === '/api/metrics') return reply(200, fx.metrics ? { revisions: fx.metrics } : {});
    expect(url).toBe('/api/tools/index_dispatch');
    expect(init.method).toBe('POST');
    const p = JSON.parse(init.body);
    calls.push(p);
    switch (p.action) {
      case 'revisionStatus':
        return reply(200, p.id ? { id: p.id, count: 1, bytes: 10, declaredGaps: [], events: { total: 0, recent: [] }, captureEnabled: fx.captureEnabled } : fx.status);
      case 'capabilities':
        return reply(200, { mutationEnabled: fx.mutationEnabled });
      case 'pruneRevisions':
        if (p.dryRun) return reply(200, { dryRun: true, wouldPrune: fx.wouldPrune, hardCapped: [] });
        return reply(200, fx.prune ?? { dryRun: false, pruned: fx.wouldPrune, hardCapped: [], kept: 9, verified: true });
      case 'restoreRevision':
        // A tombstone restore brings the id back: the catalog now reports it active.
        fx.items = fx.items.map((it) => (it.id === p.id ? { ...it, status: 'active' } : it));
        return reply(200, { id: p.id, restoredFrom: p.revision, contentRevision: 8, version: '1.0.0', changed: true });
      case 'listRevisions':
        return reply(200, { id: p.id, current: p.id === 'alpha' ? { contentRevision: 4, projectionHash: 'h4' } : null, total: 1, items: [{ revision: 1, capturedAt: iso(1), mutationType: 'patch', actor: null, summary: null, semanticVersion: '1.0.0', sourceHash: 's', snapshotHash: 'h', snapshotBytes: 10 }], retention: { kept: 1, oldestCapturedAt: iso(1), pendingPrune: 0 }, captureEnabled: true });
      default:
        return reply(200, { error: `unexpected action ${p.action}` });
    }
  };
}

/** The real #revisions-section from admin.html (parsed, never executed). */
function sectionMarkup(): string {
  const doc = new DOMParser().parseFromString(fs.readFileSync(HTML, 'utf8'), 'text/html');
  const section = doc.getElementById('revisions-section');
  expect(section, 'admin.html has #revisions-section').not.toBeNull();
  section!.classList.remove('hidden');
  return section!.outerHTML;
}

function mount(fx: Fixture): W {
  const w = window as unknown as W;
  w.adminRevisions?._detach?.();
  w.adminRevisionsTab?._detach?.();
  delete w.__xss;
  document.body.innerHTML = `
    <div id="instruction-detail-body"></div>
    <button type="button" id="instruction-detail-history-btn" data-detail-history>History</button>
    ${sectionMarkup()}`;
  calls = []; urls = [];
  w.adminAuth = { adminFetch: vi.fn(server(fx)) };
  w.adminUtils = { formatBytes: (n: number) => `${n} B` };
  w.showSection = vi.fn();
  w.eval(fs.readFileSync(PANEL, 'utf8'));
  w.eval(fs.readFileSync(TAB, 'utf8'));
  return w;
}

const q = (sel: string): HTMLElement | null => document.querySelector(sel);
const qa = (sel: string): HTMLElement[] => [...document.querySelectorAll(sel)] as HTMLElement[];
const until = (fn: () => void): Promise<void> => vi.waitFor(fn, { timeout: 3000, interval: 5 });
const click = (sel: string): void => { const b = q(sel); expect(b, sel).not.toBeNull(); (b as HTMLButtonElement).click(); };
const entryIds = (): string[] => qa('[data-revtab-entry]').map((r) => r.getAttribute('data-revtab-entry') as string);

async function openTab(fx: Fixture): Promise<W> {
  const w = mount(fx);
  w.adminRevisionsTab.show();
  await until(() => expect(q('[data-revtab-entry]')).not.toBeNull());
  return w;
}

afterEach(() => {
  (window as unknown as W).adminRevisions?._detach?.();
  (window as unknown as W).adminRevisionsTab?._detach?.();
  vi.useRealTimers();
});

describe('#842 Revisions tab: wiring in admin.html', () => {
  it('has a top-level nav button, the section, the script after admin.revisions.js, and a loadSectionData case', () => {
    const html = fs.readFileSync(HTML, 'utf8');
    expect(html).toMatch(/<button class="nav-btn" data-section="revisions"[^>]*>Revisions<\/button>/);
    const panel = html.indexOf('js/admin.revisions.js'), tab = html.indexOf('js/admin.revisions.tab.js');
    expect(tab, 'tab script present').toBeGreaterThan(-1);
    expect(tab, 'tab script loads after the shared panel').toBeGreaterThan(panel);
    expect(html).toMatch(/case 'revisions':\s*\n\s*if \(window\.adminRevisionsTab\) window\.adminRevisionsTab\.show\(\);/);
    for (const id of ['revtab-policy', 'revtab-retention', 'revtab-entries', 'revtab-detail', 'revtab-recent']) {
      expect(html, `#${id}`).toContain(`id="${id}"`);
    }
  });
});

describe('#842 Revisions tab: entries, filter and sort', () => {
  it('lists every id from the catalog with its status, newest capture first, including removed ids', async () => {
    await openTab(baseFixture());
    expect(entryIds()).toEqual(['alpha', 'charlie', 'bravo']);
    const charlie = q('[data-revtab-entry="charlie"]')!;
    expect(charlie.textContent).toContain('Removed · history kept');
    expect(charlie.textContent).toContain('remove · removed');
    expect(q('[data-revtab-entry="bravo"]')!.textContent).toContain('Archived');
    expect(q('#revtab-entry-count')!.textContent).toBe('3 entries with history');
    expect(q('[data-revtab-goto="alpha"]'), 'active rows link to Instructions').not.toBeNull();
    expect(q('[data-revtab-goto="charlie"]'), 'a removed id has no Instructions entry').toBeNull();
    expect(urls).toContain('/api/revisions/catalog?recent=50');
  });

  it('filters by id text and by status, and sorts by a column (toggling direction)', async () => {
    await openTab(baseFixture());
    const search = q('[data-revtab-filter]') as HTMLInputElement;
    search.value = 'CHAR';
    search.dispatchEvent(new Event('input'));
    expect(entryIds()).toEqual(['charlie']);
    expect(q('#revtab-entry-count')!.textContent).toBe('1 of 3 entries shown');
    search.value = '';
    search.dispatchEvent(new Event('input'));
    const sel = q('[data-revtab-status-filter]') as HTMLSelectElement;
    sel.value = 'archived';
    sel.dispatchEvent(new Event('change'));
    expect(entryIds()).toEqual(['bravo']);
    sel.value = 'all';
    sel.dispatchEvent(new Event('change'));
    click('[data-revtab-sort="revisions"]');
    expect(entryIds(), 'revisions, descending first').toEqual(['charlie', 'alpha', 'bravo']);
    expect(q('[data-revtab-sort="revisions"]')!.closest('th')!.getAttribute('aria-sort')).toBe('descending');
    click('[data-revtab-sort="revisions"]');
    expect(entryIds(), 'then ascending').toEqual(['bravo', 'alpha', 'charlie']);
  });

  it('a large catalog draws a bounded number of rows, while filter and sort still cover every id', async () => {
    const big = Array.from({ length: 1200 }, (_, i) => ({ id: `e-${String(i).padStart(4, '0')}`, status: i % 3 === 0 ? 'removed' : 'active', revisions: i, bytes: i, newestRevision: i, newestCapturedAt: iso(i % 60), lastMutationType: 'patch', events: 0, lastEvent: null }));
    const w = await openTab(baseFixture({ items: big }));
    const max = w.adminRevisionsTab._pure.RENDER_MAX;
    expect(entryIds().length).toBe(max);
    expect(q('#revtab-entry-count')!.textContent).toMatch(new RegExp(`first ${max} of 1\\D?200 matching`)); // locale-neutral separator
    click('[data-revtab-sort="revisions"]');
    expect(entryIds()[0], 'sort covers ids beyond the drawn rows').toBe('e-1199');
    const search = q('[data-revtab-filter]') as HTMLInputElement;
    search.value = 'e-0999';
    search.dispatchEvent(new Event('input'));
    expect(entryIds()).toEqual(['e-0999']);
  });

  it('renders untrusted ids, actors and summaries as text only', async () => {
    const fx = baseFixture({
      items: [{ id: XSS, status: 'removed', revisions: 1, bytes: 1, newestRevision: 1, newestCapturedAt: iso(1), lastMutationType: XSS, events: 0, lastEvent: null }],
      recent: [{ type: 'revision', id: XSS, ts: iso(1), revision: 1, mutationType: 'patch', actor: XSS, summary: XSS }],
    });
    const w = mount(fx);
    w.adminRevisionsTab.show();
    await until(() => expect(q('.revtab-id')).not.toBeNull());
    const section = q('#revisions-section')!;
    expect(section.querySelector('img'), 'no element built from data').toBeNull();
    expect(section.querySelectorAll('script').length).toBe(0);
    expect(q('.revtab-id')!.textContent).toBe(XSS);
    expect(q('#revtab-recent .rev-summary-line')!.textContent).toBe(XSS);
    await new Promise((r) => setTimeout(r, 0));
    expect(w.__xss).toBeUndefined();
  });

  it('says why the catalog is missing instead of showing an empty list', async () => {
    const w = mount(baseFixture({ catalogStatus: 403 }));
    w.adminRevisionsTab.show();
    await until(() => expect(q('#revtab-entries')!.textContent).toContain('Could not load the revision catalog: admin access is restricted to localhost'));
    expect(q('[data-revtab-entry]')).toBeNull();
  });
});

describe('#842 Revisions tab: policy and health', () => {
  it('shows capture state, totals, pending prunes, policy, last cleanup and the metrics counters', async () => {
    await openTab(baseFixture());
    expect(q('[data-revtab-capture]')!.getAttribute('data-revtab-capture')).toBe('on');
    expect(q('[data-revtab-totals]')!.textContent).toContain('11 across 3 entries · 15900 B');
    expect(q('[data-revtab-pending] .value')!.textContent).toBe('2');
    expect(q('[data-revtab-policy]')!.textContent).toContain('newest 50 per entry (hard cap 1000)');
    expect(q('[data-revtab-policy]')!.textContent).toContain('365 days');
    expect(q('[data-revtab-policy]')!.textContent).toContain('1 d');
    expect(q('[data-revtab-cleanup] .value')!.textContent).toContain('4 pruned');
    expect(q('[data-revtab-metrics]')!.textContent).toContain('9 · 8000 B');
    expect(q('[data-revtab-failed]'), 'no failure emphasis at 0').toBeNull();
  });

  it('flags capture off and capture failures', async () => {
    const fx = baseFixture();
    fx.status = { ...fx.status, captureEnabled: false };
    fx.metrics = { ...fx.metrics!, failed: { count: 3 } };
    await openTab(fx);
    expect(q('[data-revtab-capture]')!.getAttribute('data-revtab-capture')).toBe('off');
    expect(q('[data-revtab-capture]')!.textContent).toContain('INDEX_SERVER_REVISION_HISTORY_ENABLED=0');
    expect(q('[data-revtab-failed] .value')!.textContent).toBe('3');
  });

  it('Retention settings opens Configuration filtered to the revision settings', async () => {
    const w = await openTab(baseFixture());
    vi.useFakeTimers();
    click('[data-revtab-settings]');
    expect(w.showSection).toHaveBeenCalledWith('config');
    const input = document.createElement('input');
    input.id = 'cfg-flag-search';
    const seen: string[] = [];
    input.addEventListener('input', () => seen.push(input.value));
    document.body.appendChild(input); // the flag table renders after its own fetch
    vi.advanceTimersByTime(300);
    expect(seen).toEqual(['REVISION_']);
  });
});

describe('#842 Revisions tab: retention preview and prune', () => {
  it('preview is a dry run and lists what would be deleted', async () => {
    await openTab(baseFixture());
    click('[data-revtab-preview]');
    await until(() => expect(q('[data-revtab-would="charlie"]')).not.toBeNull());
    expect(calls.filter((c) => c.action === 'pruneRevisions')).toEqual([{ action: 'pruneRevisions', dryRun: true }]);
    expect(q('[data-revtab-would="charlie"]')!.textContent).toBe('charlier1–r2');
  });

  it('prune needs a dry run first, then a typed PRUNE, and sends only the policy pass', async () => {
    await openTab(baseFixture());
    expect(q('[data-revtab-prune]'), 'no prune before a preview').toBeNull();
    click('[data-revtab-preview]');
    await until(() => expect(q('[data-revtab-prune]')).not.toBeNull());
    click('[data-revtab-prune]');
    const go = q('[data-revtab-prune-confirm]') as HTMLButtonElement;
    expect(go.disabled, 'disabled until confirmed').toBe(true);
    go.click();
    const input = q('[data-revtab-confirm-input]') as HTMLInputElement;
    input.value = 'prune';
    input.dispatchEvent(new Event('input'));
    expect(go.disabled, 'case-sensitive word').toBe(true);
    expect(calls.some((c) => c.action === 'pruneRevisions' && c.dryRun === false), 'nothing sent before the word').toBe(false);
    input.value = 'PRUNE';
    input.dispatchEvent(new Event('input'));
    expect(go.disabled).toBe(false);
    go.click();
    await until(() => expect(q('[data-revtab-notice="success"]')).not.toBeNull());
    const real = calls.filter((c) => c.action === 'pruneRevisions' && c.dryRun === false);
    expect(real, 'exactly the scheduler pass: no id, keepLatest, before or purgeAll').toEqual([{ action: 'pruneRevisions', dryRun: false }]);
    expect(q('[data-revtab-notice]')!.textContent).toContain('Pruned revision ranges on 1 entry; 9 revisions kept.');
    await until(() => expect(calls.filter((c) => c.action === 'revisionStatus' && !c.id).length, 'reloaded after the prune').toBe(2));
  });

  it('a read-only server gets the preview but no prune control', async () => {
    await openTab(baseFixture({ mutationEnabled: false }));
    click('[data-revtab-preview]');
    await until(() => expect(q('[data-revtab-would="charlie"]')).not.toBeNull());
    expect(q('[data-revtab-prune]')).toBeNull();
    expect(q('[data-revtab-readonly]')!.textContent).toContain('INDEX_SERVER_MUTATION=0');
  });

  it('a prune refused by the server reports it and does not claim success', async () => {
    const fx = baseFixture({ prune: { error: 'mutation_blocked', reason: 'mutation_disabled' } });
    await openTab(fx);
    click('[data-revtab-preview]');
    await until(() => expect(q('[data-revtab-prune]')).not.toBeNull());
    click('[data-revtab-prune]');
    const input = q('[data-revtab-confirm-input]') as HTMLInputElement;
    input.value = 'PRUNE';
    input.dispatchEvent(new Event('input'));
    click('[data-revtab-prune-confirm]');
    await until(() => expect(q('[data-revtab-notice="error"]')!.textContent).toContain('Not pruned: the server is read-only'));
    expect(q('[data-revtab-notice="success"]')).toBeNull();
  });
});

describe('#842 Revisions tab: per-entry history', () => {
  it('History opens the shared panel in the tab: removed ids without includeArchived, archived ids with it', async () => {
    const w = await openTab(baseFixture());
    click('[data-revtab-open="charlie"]');
    await until(() => expect(q('#revtab-detail [data-rev-panel="charlie"] [data-rev-current]')).not.toBeNull());
    expect((q('#revtab-detail-card') as HTMLElement).hidden).toBe(false);
    expect(q('#revtab-detail-title')!.textContent).toBe('History · charlie (removed, history kept)');
    expect(calls.find((c) => c.action === 'listRevisions' && c.id === 'charlie')).not.toHaveProperty('includeArchived');
    expect(q('#revtab-detail [data-rev-current] .rev-row-title')!.textContent).toBe('No current record');

    click('[data-revtab-open="bravo"]');
    await until(() => expect(q('#revtab-detail [data-rev-panel="bravo"]')).not.toBeNull());
    expect(calls.find((c) => c.action === 'listRevisions' && c.id === 'bravo')).toMatchObject({ includeArchived: true });
    expect(calls.find((c) => c.action === 'revisionStatus' && c.id === 'bravo')).toMatchObject({ includeArchived: true });
    expect(q('[data-revtab-entry="bravo"]')!.classList.contains('is-selected')).toBe(true);

    // While the tab holds the panel, the Instructions detail pane keeps its own preview.
    expect(w.adminRevisions.claim('alpha', q('#instruction-detail-body'))).toBe(false);
    expect(q('#instruction-detail-history-btn')!.getAttribute('aria-pressed')).not.toBe('true');

    click('[data-revtab-detail-close]');
    expect((q('#revtab-detail-card') as HTMLElement).hidden).toBe(true);
    expect(w.adminRevisions.isActive()).toBe(false);
  });

  it('a restore from the tab reloads the catalog, so a restored removed id shows as active', async () => {
    await openTab(baseFixture());
    click('[data-revtab-open="charlie"]');
    await until(() => expect(q('#revtab-detail [data-rev-restore="1"]')).not.toBeNull());
    click('#revtab-detail [data-rev-restore="1"]');
    const reason = q('#revtab-detail [data-rev-reason]') as HTMLTextAreaElement;
    reason.value = 'bring it back';
    reason.dispatchEvent(new Event('input'));
    const catalogReads = urls.filter((u) => u.startsWith('/api/revisions/catalog')).length;
    click('#revtab-detail [data-rev-restore-confirm="1"]');
    await until(() => expect(q('[data-revtab-entry="charlie"]')!.textContent).toContain('Active'));
    expect(calls.find((c) => c.action === 'restoreRevision'), 'tombstone restore: the existing path, unchanged').toEqual({ action: 'restoreRevision', id: 'charlie', revision: 1, reason: 'bring it back', bump: 'patch', expectedRevision: 0 });
    expect(urls.filter((u) => u.startsWith('/api/revisions/catalog')).length, 'catalog re-read after the restore').toBe(catalogReads + 1);
    expect(q('#revtab-detail-title')!.textContent).toBe('History · charlie');
    expect(q('[data-revtab-goto="charlie"]'), 'now reachable in Instructions').not.toBeNull();
  });

  it('a recent-activity id opens its history', async () => {
    await openTab(baseFixture());
    click('[data-revtab-recent-open="alpha"]');
    await until(() => expect(q('#revtab-detail [data-rev-panel="alpha"] [data-rev-current]')).not.toBeNull());
    expect(q('#revtab-detail [data-rev-current] .rev-badge')!.textContent).toBe('r4');
  });

  it('the detail pane History button still takes the panel back for the Instructions tab', async () => {
    const w = await openTab(baseFixture());
    click('[data-revtab-open="alpha"]');
    await until(() => expect(q('#revtab-detail [data-rev-panel="alpha"]')).not.toBeNull());
    w.instructionPreviewSelected = 'alpha';
    w.selectInstructionPreview = (name: string) => { w.adminRevisions.claim(name, q('#instruction-detail-body')); };
    click('#instruction-detail-history-btn');
    await until(() => expect(q('#instruction-detail-body [data-rev-panel="alpha"]')).not.toBeNull());
    expect(w.adminRevisions.owner()).toBe('detail');
    expect(calls.filter((c) => c.action === 'listRevisions' && c.id === 'alpha').pop()).not.toHaveProperty('includeArchived');
  });
});
