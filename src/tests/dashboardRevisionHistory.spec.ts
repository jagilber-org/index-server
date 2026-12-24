/**
 * @vitest-environment jsdom
 *
 * Epic #668 S10 — revision timeline, diff view and restore on the instruction
 * detail pane (design §9, §11). Loads the REAL admin.revisions.js into jsdom
 * and drives it through the same detail-pane DOM the dashboard renders, with
 * adminAuth.adminFetch answered by an in-memory index_dispatch.
 *
 * The client file is read inside each row, not at import, so before the module
 * exists every row fails on its own (red at main) rather than the file failing
 * to collect.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const CLIENT = path.resolve(__dirname, '..', 'dashboard', 'client');
const MODULE = path.join(CLIENT, 'js', 'admin.revisions.js');

type W = Window & typeof globalThis & Record<string, any>;
type Rec = Record<string, any>;

const SENTINEL = 'S10-SECRET-BODY-SENTINEL';
const XSS = '<script>window.__xss=1</script><img src=x onerror="window.__xss=2">';

interface Fixture {
  items: Rec[];
  current: Rec | null;
  captureEnabled: boolean;
  events: Rec[];
  eventsTotal?: number;
  mutationEnabled: boolean | 'fail';
  restore?: Rec;
  diff?: Rec;
  revision?: Rec;
}

let calls: Rec[] = [];

function iso(minute: number): string {
  return new Date(Date.UTC(2026, 10, 19, 12, minute, 0)).toISOString();
}

/** n revisions, newest first: r(n)..r1, one minute apart. */
function revisions(n: number, extra: (r: number) => Rec = () => ({})): Rec[] {
  const out: Rec[] = [];
  for (let r = n; r >= 1; r--) {
    out.push({ revision: r, capturedAt: iso(r * 2), mutationType: 'patch', actor: null, summary: null, semanticVersion: '1.0.0', sourceHash: `s${r}`, snapshotHash: `h${r}`, snapshotBytes: 700, ...extra(r) });
  }
  return out;
}

function baseFixture(over: Partial<Fixture> = {}): Fixture {
  return {
    items: revisions(2),
    current: { contentRevision: 3, projectionHash: 'proj-3' },
    captureEnabled: true,
    events: [],
    mutationEnabled: true,
    ...over,
  };
}

function server(fx: Fixture) {
  return async (url: string, init: Rec) => {
    expect(url).toBe('/api/tools/index_dispatch');
    expect(init.method).toBe('POST');
    const p = JSON.parse(init.body);
    calls.push(p);
    let body: Rec;
    switch (p.action) {
      case 'listRevisions': {
        const off = p.offset ?? 0, lim = p.limit ?? 20;
        body = { id: p.id, current: fx.current, total: fx.items.length, items: fx.items.slice(off, off + lim), retention: { kept: fx.items.length, oldestCapturedAt: null, pendingPrune: 0 }, captureEnabled: fx.captureEnabled };
        break;
      }
      case 'revisionStatus':
        body = { id: p.id, count: fx.items.length, bytes: 1400, declaredGaps: [], events: { total: fx.eventsTotal ?? fx.events.length, recent: fx.events }, captureEnabled: fx.captureEnabled };
        break;
      case 'capabilities':
        if (fx.mutationEnabled === 'fail') return { ok: false, status: 500, json: async () => ({ error: 'boom' }) };
        body = { mutationEnabled: fx.mutationEnabled };
        break;
      case 'getRevision':
        body = fx.revision ?? { id: p.id, revision: p.revision, historical: true, readOnly: true, capturedAt: iso(1), mutationType: 'patch', actor: null, summary: null, entry: { id: p.id, title: 'T', body: `${SENTINEL} r${p.revision}` }, bodyLength: 30, bodyOffset: 0, bodyTruncated: false };
        break;
      case 'diffRevisions':
        body = fx.diff ?? { id: p.id, from: p.from, to: p.to, toRevision: 3, fields: [], body: { changed: true, fromLength: 10, toLength: 12, hunks: [{ fromStart: 1, fromLines: 1, toStart: 1, toLines: 1, lines: [`-${SENTINEL} old`, `+${SENTINEL} new`] }], truncated: false } };
        break;
      case 'restoreRevision':
        body = fx.restore ?? { id: p.id, restoredFrom: p.revision, contentRevision: 4, version: '1.0.1', changed: true };
        break;
      default:
        body = { error: 'unexpected action in test server' };
    }
    return { ok: true, status: 200, json: async () => body };
  };
}

function mount(fx: Fixture): { w: W; body: HTMLElement } {
  const w = window as unknown as W;
  w.adminRevisions?._detach?.(); // one module instance per mount: no stacked document listeners
  document.body.innerHTML = `
    <div class="admin-container"></div>
    <div class="instr-detail" id="instruction-detail">
      <div class="instr-detail-header">
        <span id="instruction-detail-title"></span>
        <div class="instr-detail-actions">
          <button type="button" id="instruction-detail-preview-btn" class="action-btn btn-active" data-detail-mode="preview">Preview</button>
          <button type="button" id="instruction-detail-raw-btn" class="action-btn" data-detail-mode="raw">Raw</button>
          <button type="button" id="instruction-detail-history-btn" class="action-btn" data-detail-history>History</button>
        </div>
      </div>
      <div id="instruction-detail-body"></div>
    </div>`;
  const body = document.getElementById('instruction-detail-body') as HTMLElement;
  calls = [];
  w.adminAuth = { adminFetch: vi.fn(server(fx)) };
  w.adminUtils = { formatBytes: (n: number) => `${n} B` };
  // The detail pane's own loader, reduced to the hook admin.instructions.js calls.
  w.selectInstructionPreview = (name: string) => {
    w.instructionPreviewSelected = name;
    const host = document.getElementById('instruction-detail-body') as HTMLElement;
    if (w.adminRevisions && w.adminRevisions.claim(name, host)) return;
    host.textContent = 'PREVIEW';
  };
  w.instructionPreviewSelected = 'alpha';
  w.eval(fs.readFileSync(MODULE, 'utf8'));
  return { w, body };
}

async function flush(times = 20) {
  for (let i = 0; i < times; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

async function openHistory(fx: Fixture) {
  const m = mount(fx);
  (document.getElementById('instruction-detail-history-btn') as HTMLButtonElement).click();
  await flush();
  return m;
}

const q = (sel: string) => document.querySelector(sel) as HTMLElement | null;
const qa = (sel: string) => Array.from(document.querySelectorAll(sel)) as HTMLElement[];
const click = async (sel: string) => { const b = q(sel); expect(b, sel).not.toBeNull(); b!.click(); await flush(); };
const actions = () => calls.map((c) => c.action);

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
  const w = window as unknown as W;
  w.adminRevisions?._detach?.();
  delete w.adminRevisions; delete w.adminAuth; delete w.__xss;
});

describe('#668 S10 revision timeline', () => {
  it('History loads listRevisions, revisionStatus and capabilities for the selected id and renders newest first', async () => {
    await openHistory(baseFixture());
    expect(new Set(actions())).toEqual(new Set(['listRevisions', 'revisionStatus', 'capabilities']));
    expect(calls.find((c) => c.action === 'listRevisions')).toMatchObject({ id: 'alpha', offset: 0, limit: 20 });
    expect(qa('[data-rev-revision]').map((e) => e.getAttribute('data-rev-revision'))).toEqual(['2', '1']);
    expect(q('[data-rev-current]')!.textContent).toContain('r3');
    expect(q('#instruction-detail-history-btn')!.classList.contains('btn-active')).toBe(true);
    expect(q('#instruction-detail-history-btn')!.getAttribute('aria-pressed')).toBe('true');
    expect(q('#instruction-detail-preview-btn')!.classList.contains('btn-active')).toBe(false);
  });

  it('caps the page size at 200 and fetches one boundary row past page one', () => {
    mount(baseFixture());
    const pure = (window as unknown as W).adminRevisions._pure;
    expect(pure.MAX_LIMIT).toBe(200);
    expect(pure.clampLimit(500)).toBe(200);
    expect(pure.clampLimit(0)).toBe(20);
    expect(pure.clampLimit('abc')).toBe(20);
    expect(pure.pageRequest(0, 999)).toEqual({ offset: 0, limit: 200, boundary: false });
    expect(pure.pageRequest(20, 20)).toEqual({ offset: 19, limit: 21, boundary: true });
    expect(pure.pageRequest(400, 200).limit).toBe(200);
  });

  it('pages newest first, and every lifecycle event lands on exactly one page', async () => {
    const items = revisions(45);
    // One event between each pair of revisions 3 apart, plus one newer and one older than all.
    const events = [iso(200), iso(31), iso(41), iso(51), iso(61), iso(1)].map((ts, i) => ({ id: 'alpha', seq: i + 1, ts, kind: 'archived', revision: null, opId: null, actor: null, detail: null }));
    await openHistory(baseFixture({ items, events }));
    const seen: string[] = [];
    const pages: string[][] = [];
    for (let guard = 0; guard < 5; guard++) {
      pages.push(qa('[data-rev-revision]').map((e) => e.getAttribute('data-rev-revision')!));
      qa('[data-rev-event]').forEach((e) => seen.push(e.textContent || ''));
      const older = q('[data-rev-older]') as HTMLButtonElement;
      if (older.disabled) break;
      await click('[data-rev-older]');
    }
    expect(pages.map((p) => p.length)).toEqual([20, 20, 5]);
    expect(pages.flat()).toEqual(items.map((i) => String(i.revision)));
    expect(seen).toHaveLength(events.length);
    const later = calls.filter((c) => c.action === 'listRevisions').slice(1);
    expect(later.map((c) => [c.offset, c.limit])).toEqual([[19, 21], [39, 21]]);
    await click('[data-rev-newer]');
    expect(qa('[data-rev-revision]')[0].getAttribute('data-rev-revision')).toBe('25');
  });

  it('shows a banner when capture is off, and none when it is on', async () => {
    await openHistory(baseFixture({ captureEnabled: false }));
    expect(q('[data-rev-capture-off]')!.textContent).toContain('INDEX_SERVER_REVISION_HISTORY_ENABLED=0');
    expect(qa('[data-rev-revision]')).toHaveLength(2); // history stays readable
    document.body.innerHTML = '';
    await openHistory(baseFixture({ captureEnabled: true }));
    expect(q('[data-rev-capture-off]')).toBeNull();
  });

  it('renders declared capture gaps and archived/restored/pruned/removed events', async () => {
    const items = revisions(3).map((r) => (r.revision === 3 ? { ...r, gap: { from: 1, to: 2 } } : r)).filter((r) => r.revision === 3);
    const ev = (kind: string, minute: number, seq: number) => ({ id: 'alpha', seq, ts: iso(minute), kind, revision: 3, opId: null, actor: null, detail: null });
    const events = [ev('archived', 10, 1), ev('restored', 11, 2), ev('pruned', 1, 3), ev('removed', 12, 4)];
    await openHistory(baseFixture({ items, events, eventsTotal: 25 }));
    expect(q('[data-rev-gap="1-2"]')!.textContent).toContain('r1–r2: no snapshot recorded');
    expect(qa('[data-rev-event]').map((e) => e.getAttribute('data-rev-event'))).toEqual(['removed', 'restored', 'archived', 'pruned']);
    expect(q('[data-rev-event="archived"]')!.textContent).toContain('Archived');
    expect(document.body.textContent).toContain('Showing the newest 4 of 25 lifecycle events');
  });
});

describe('#668 S10 revision and diff views', () => {
  it('diff vs current shows the field diff and body hunks', async () => {
    const diff = { id: 'alpha', from: 1, to: 'current', toRevision: 3, fields: [{ field: 'title', from: 'Old', to: 'New' }], body: { changed: true, fromLength: 5, toLength: 7, hunks: [{ fromStart: 1, fromLines: 2, toStart: 1, toLines: 2, lines: [' same', '-gone', '+came'] }], truncated: false } };
    await openHistory(baseFixture({ diff }));
    await click('[data-rev-diff-current="1"]');
    expect(calls.at(-1)).toMatchObject({ action: 'diffRevisions', id: 'alpha', from: 1, to: 'current', maxBodyLines: 200 });
    expect(q('[data-rev-field="title"]')!.textContent).toBe('titleOldNew');
    expect(qa('[data-rev-hunks] .rev-del').map((e) => e.textContent)).toEqual(['-gone\n']);
    expect(qa('[data-rev-hunks] .rev-add').map((e) => e.textContent)).toEqual(['+came\n']);
    expect(q('[data-rev-truncated]')).toBeNull();
  });

  it('diff vs the previous kept revision, and the compare picker', async () => {
    await openHistory(baseFixture());
    await click('[data-rev-diff-prev="2"]');
    expect(calls.at(-1)).toMatchObject({ action: 'diffRevisions', from: 1, to: 2 });
    (q('[data-rev-compare-from]') as HTMLSelectElement).value = '1';
    (q('[data-rev-compare-to]') as HTMLSelectElement).value = 'current';
    await click('[data-rev-compare]');
    expect(calls.at(-1)).toMatchObject({ action: 'diffRevisions', from: 1, to: 'current' });
  });

  it('flags a truncated body diff and cut field values, and offers the 2,000-line view', async () => {
    const diff = { id: 'alpha', from: 1, to: 'current', toRevision: 3, fields: [{ field: 'rationale', from: 'a', to: 'b', truncated: true }], body: { changed: true, fromLength: 9000, toLength: 9100, hunks: [{ fromStart: 1, fromLines: 1, toStart: 1, toLines: 1, lines: ['-x', '+y'] }], truncated: true } };
    await openHistory(baseFixture({ diff }));
    await click('[data-rev-diff-current="2"]');
    expect(q('[data-rev-truncated="body-diff"]')!.textContent).toContain('truncated at 200 lines');
    expect(q('[data-rev-truncated="field"]')!.textContent).toContain('2,000 characters');
    await click('[data-rev-diff-more]');
    expect(calls.at(-1)).toMatchObject({ action: 'diffRevisions', maxBodyLines: 2000 });
  });

  it('views a revision read-only, as text, with body truncation shown', async () => {
    const revision = { id: 'alpha', revision: 2, historical: true, readOnly: true, capturedAt: iso(4), mutationType: 'patch', entry: { id: 'alpha', title: 'T', body: '# Heading\n**bold**' }, bodyLength: 50000, bodyOffset: 0, bodyTruncated: true };
    await openHistory(baseFixture({ revision }));
    await click('[data-rev-view="2"]');
    expect(calls.at(-1)).toMatchObject({ action: 'getRevision', id: 'alpha', revision: 2 });
    expect(q('[data-rev-body="2"]')!.textContent).toBe('# Heading\n**bold**');
    expect(q('[data-rev-view-pane="2"] h1')).toBeNull(); // not rendered as markdown
    expect(q('[data-rev-view-pane="2"]')!.textContent).toContain('read-only');
    expect(q('[data-rev-truncated="body"]')!.textContent).toContain('of 50,000');
  });

  it('renders untrusted revision content inert (XSS)', async () => {
    const items = revisions(2, () => ({ summary: XSS, actor: XSS, mutationType: XSS }));
    const revision = { id: 'alpha', revision: 2, historical: true, readOnly: true, capturedAt: iso(4), mutationType: XSS, actor: XSS, summary: XSS, entry: { id: 'alpha', title: XSS, categories: [XSS], body: XSS }, bodyLength: XSS.length, bodyOffset: 0, bodyTruncated: false };
    const diff = { id: 'alpha', from: 1, to: 'current', toRevision: 3, fields: [{ field: 'title', from: XSS, to: XSS + '!' }], body: { changed: true, fromLength: 1, toLength: 2, hunks: [{ fromStart: 1, fromLines: 1, toStart: 1, toLines: 1, lines: [`-${XSS}`, `+${XSS}`] }], truncated: false } };
    const events = [{ id: 'alpha', seq: 1, ts: iso(3), kind: 'archived', revision: 1, opId: null, actor: XSS, detail: null }];
    await openHistory(baseFixture({ items, revision, diff, events }));
    await click('[data-rev-view="2"]');
    expect(q('[data-rev-body="2"]')!.textContent).toBe(XSS);
    await click('[data-rev-close]');
    await click('[data-rev-diff-current="1"]');
    const panel = q('[data-rev-panel]')!;
    expect(panel.querySelectorAll('script, img, iframe, [onerror]')).toHaveLength(0);
    expect(panel.textContent).toContain('<script>window.__xss=1</script>');
    expect((window as unknown as W).__xss).toBeUndefined();
  });
});

describe('#668 S10 restore', () => {
  it('restore sends the loaded projection hash (CAS), the reason and the bump, then reloads', async () => {
    await openHistory(baseFixture());
    await click('[data-rev-restore="1"]');
    const reason = q('[data-rev-reason]') as HTMLTextAreaElement;
    reason.value = 'roll back the bad edit';
    reason.dispatchEvent(new Event('input'));
    const bump = q('[data-rev-bump]') as HTMLSelectElement;
    bump.value = 'minor';
    bump.dispatchEvent(new Event('change'));
    const before = calls.length;
    await click('[data-rev-restore-confirm="1"]');
    const sent = calls[before];
    expect(sent).toEqual({ action: 'restoreRevision', id: 'alpha', revision: 1, reason: 'roll back the bad edit', bump: 'minor', expectedCurrentHash: 'proj-3' });
    expect(q('[data-rev-notice="success"]')!.textContent).toContain('as new revision r4');
    expect(calls.slice(before + 1).map((c) => c.action)).toContain('listRevisions');
  });

  it('refuses an empty reason without calling the server', async () => {
    await openHistory(baseFixture());
    await click('[data-rev-restore="2"]');
    const before = calls.length;
    await click('[data-rev-restore-confirm="2"]');
    expect(calls.length).toBe(before);
    expect(q('[data-rev-notice="error"]')!.textContent).toContain('reason');
  });

  it('shows precondition_failed clearly, offers a reload, and reports no success', async () => {
    const restore = { id: 'alpha', error: 'precondition_failed', expectedCurrentHash: 'proj-3', actualRevision: 7, hint: 'x' };
    await openHistory(baseFixture({ restore }));
    await click('[data-rev-restore="1"]');
    const reason = q('[data-rev-reason]') as HTMLTextAreaElement;
    reason.value = 'r'; reason.dispatchEvent(new Event('input'));
    await click('[data-rev-restore-confirm="1"]');
    const alert = q('[data-rev-notice="error"]')!;
    expect(alert.getAttribute('role')).toBe('alert');
    expect(alert.textContent).toContain('Not restored');
    expect(alert.textContent).toContain('changed after the history was loaded');
    expect(alert.textContent).toContain('r7');
    expect(q('[data-rev-notice="success"]')).toBeNull();
    expect(q('[data-rev-notice] [data-rev-reload]')).not.toBeNull();
  });

  it('reports noop and a read-only refusal; mutation_blocked hides restore', async () => {
    mount(baseFixture());
    const { restoreOutcome } = (window as unknown as W).adminRevisions._pure;
    expect(restoreOutcome({ error: 'noop' }, 2).text).toContain('same content');
    document.body.innerHTML = '';
    await openHistory(baseFixture({ restore: { error: 'mutation_blocked', reason: 'mutation_disabled', mutationEnabled: false } }));
    await click('[data-rev-restore="1"]');
    const reason = q('[data-rev-reason]') as HTMLTextAreaElement;
    reason.value = 'r'; reason.dispatchEvent(new Event('input'));
    await click('[data-rev-restore-confirm="1"]');
    expect(q('[data-rev-notice="error"]')!.textContent).toContain('read-only');
    expect(qa('[data-rev-restore]')).toHaveLength(0);
  });

  it('hides restore when the server reports mutations disabled (MUTATION=0)', async () => {
    await openHistory(baseFixture({ mutationEnabled: false }));
    expect(qa('[data-rev-revision]')).toHaveLength(2);
    expect(qa('[data-rev-restore]')).toHaveLength(0);
    expect(q('[data-rev-readonly]')!.textContent).toContain('INDEX_SERVER_MUTATION=0');
  });

  it('hides restore when the mutation state cannot be read (fail closed)', async () => {
    await openHistory(baseFixture({ mutationEnabled: 'fail' }));
    expect(qa('[data-rev-revision]')).toHaveLength(2);
    expect(qa('[data-rev-restore]')).toHaveLength(0);
  });

  it('uses expectedRevision 0 for a removed (tombstoned) id', () => {
    mount(baseFixture());
    const { restoreParams } = (window as unknown as W).adminRevisions._pure;
    expect(restoreParams({ id: 'gone', current: null }, 2, ' why ', undefined)).toEqual({ action: 'restoreRevision', id: 'gone', revision: 2, reason: 'why', bump: 'patch', expectedRevision: 0 });
  });
});

describe('#668 S10 detail-pane integration and hygiene', () => {
  it('a background re-render of the same id repaints from the loaded page and keeps a half-typed reason', async () => {
    const { w } = await openHistory(baseFixture());
    await click('[data-rev-restore="1"]');
    const reason = q('[data-rev-reason]') as HTMLTextAreaElement;
    reason.value = 'half typed'; reason.dispatchEvent(new Event('input'));
    const before = calls.length;
    // The tree's refresh rebuilds the pane and calls selectInstructionPreview again.
    const fresh = document.createElement('div');
    fresh.id = 'instruction-detail-body';
    document.getElementById('instruction-detail-body')!.replaceWith(fresh);
    w.selectInstructionPreview('alpha');
    await flush();
    expect(calls.length).toBe(before);
    expect((q('[data-rev-reason]') as HTMLTextAreaElement).value).toBe('half typed');
  });

  it('selecting another instruction loads its history; Preview leaves history mode', async () => {
    const { w, body } = await openHistory(baseFixture());
    w.selectInstructionPreview('beta');
    await flush();
    expect(calls.filter((c) => c.action === 'listRevisions').map((c) => c.id)).toEqual(['alpha', 'beta']);
    await click('#instruction-detail-preview-btn');
    w.selectInstructionPreview('beta');
    expect(body.textContent).toBe('PREVIEW');
    expect(q('#instruction-detail-history-btn')!.classList.contains('btn-active')).toBe(false);
    expect(q('#instruction-detail-history-btn')!.getAttribute('aria-pressed')).toBe('false');
  });

  it('never writes revision content to the console', async () => {
    const c = console as unknown as Record<string, (...a: unknown[]) => void>;
    const spies = Object.keys(c).filter((m) => typeof c[m] === 'function').map((m) => vi.spyOn(c, m).mockImplementation(() => {}));
    await openHistory(baseFixture({ restore: { error: 'precondition_failed', actualRevision: 9 } }));
    await click('[data-rev-view="2"]');
    await click('[data-rev-diff-current="1"]');
    await click('[data-rev-restore="1"]');
    const reason = q('[data-rev-reason]') as HTMLTextAreaElement;
    reason.value = SENTINEL; reason.dispatchEvent(new Event('input'));
    await click('[data-rev-restore-confirm="1"]');
    expect(document.body.textContent).toContain(SENTINEL); // the content was rendered…
    for (const s of spies) for (const args of s.mock.calls) expect(JSON.stringify(args)).not.toContain(SENTINEL); // …and never logged
    const src = fs.readFileSync(MODULE, 'utf8');
    expect(src).not.toMatch(/\.innerHTML\s*=|insertAdjacentHTML|outerHTML\s*=|document\.write/);
    expect(src).not.toMatch(/\bconsole\s*(\.\s*[A-Za-z_$]|\[)/); // any console member access, not the word in prose
  });

  it('has no purge or prune UI: only the four reads, capabilities and restoreRevision are dispatched', async () => {
    await openHistory(baseFixture());
    await click('[data-rev-view="2"]');
    await click('[data-rev-diff-current="1"]');
    await click('[data-rev-restore="1"]');
    const allowed = new Set(['listRevisions', 'revisionStatus', 'capabilities', 'getRevision', 'diffRevisions', 'restoreRevision']);
    for (const a of actions()) expect(allowed.has(a)).toBe(true);
    const src = fs.readFileSync(MODULE, 'utf8');
    expect(src).not.toMatch(/['"](pruneRevisions|purgeArchive)['"]|purgeAll/);
  });

  it('is wired into the detail pane and loaded by admin.html', () => {
    const instr = fs.readFileSync(path.join(CLIENT, 'js', 'admin.instructions.js'), 'utf8');
    const html = fs.readFileSync(path.join(CLIENT, 'admin.html'), 'utf8');
    expect(instr).toContain('id="instruction-detail-history-btn"');
    expect(instr).toContain('data-detail-history');
    expect(instr).toMatch(/adminRevisions\.claim\(name, bodyEl\)/);
    const i = html.indexOf('js/admin.instructions.js'), r = html.indexOf('js/admin.revisions.js');
    expect(r).toBeGreaterThan(i);
    expect(html).toContain('css/admin.revisions.css');
    const css = fs.readFileSync(path.join(CLIENT, 'css', 'admin.revisions.css'), 'utf8');
    expect(css).toMatch(/#instruction-detail-history-btn\.btn-active\s*\{/); // the active mode is visible
  });
});

describe('timeline says what each change was (release review #867)', () => {
  it('puts a summary on the change it describes: a row shows its own version and what replaced it; current shows the last change', async () => {
    // A kept revision is the PRE-image of a write; its capture meta (time, type,
    // summary) describes the write that replaced it. r1 v1.0.0 was replaced by
    // "Add backoff", r2 v1.1.0 by "Cap retries"; current is r3.
    const items = [
      { revision: 2, capturedAt: iso(10), mutationType: 'patch', actor: null, summary: 'Cap retries', semanticVersion: '1.1.0', sourceHash: 's2', snapshotHash: 'h2', snapshotBytes: 900 },
      { revision: 1, capturedAt: iso(5), mutationType: 'patch', actor: null, summary: 'Add backoff', semanticVersion: '1.0.0', sourceHash: 's1', snapshotHash: 'h1', snapshotBytes: 800 },
    ];
    const { body } = await openHistory(baseFixture({ items }));
    const row = (r: number) => body.querySelector(`[data-rev-revision="${r}"]`) as HTMLElement;
    const current = body.querySelector('[data-rev-current]') as HTMLElement;

    expect(current.querySelector('[data-rev-change]')!.textContent).toContain('Cap retries');
    expect(row(2).querySelector('[data-rev-version]')!.textContent).toBe('v1.1.0');
    expect(row(2).querySelector('[data-rev-change]')!.textContent).toMatch(/^Replaced .* by patch: Cap retries$/);
    expect(row(1).querySelector('[data-rev-change]')!.textContent).toMatch(/Add backoff$/);
    // r1 must not read as if it were the "Add backoff" version.
    expect(row(1).querySelector('[data-rev-version]')!.textContent).toBe('v1.0.0');
  });
});

describe('structured fields read as lists, not JSON (release review #867 round 3)', () => {
  const e1 = { version: '1.0.0', changedAt: '2026-12-17T21:13:42.709Z', summary: 'initial import' };
  const e2 = { version: '1.1.0', changedAt: '2026-12-17T21:13:44.002Z', summary: 'Add backoff with jitter' };
  const e3 = { version: '1.1.1', changedAt: '2026-12-17T21:13:45.210Z', summary: XSS };
  const cell = (field: string, side: 'from' | 'to') => q(`[data-rev-field="${field}"] [data-rev-side="${side}"]`)!;
  const items = (el: HTMLElement) => Array.from(el.querySelectorAll('li')) as HTMLElement[];

  it('changeLog is a list of version, date and summary, and the entries the newer side added are marked new in words', async () => {
    const diff = { id: 'alpha', from: 1, to: 'current', toRevision: 3, fields: [{ field: 'changeLog', from: [e1], to: [e1, e2, e3] }], body: { changed: false } };
    await openHistory(baseFixture({ diff }));
    await click('[data-rev-diff-current="1"]');
    const row = q('[data-rev-field="changeLog"]')!;
    expect(row.textContent).not.toContain('{"version"');
    expect(row.textContent).not.toContain('changedAt');
    const to = items(cell('changeLog', 'to'));
    expect(to).toHaveLength(3);
    expect(to[1].textContent).toContain('v1.1.0');
    expect(to[1].textContent).toContain('Add backoff with jitter');
    expect(to[1].querySelector('time')!.getAttribute('datetime')).toBe(e2.changedAt);
    // New lines are marked in text (not colour only) and old ones are not.
    expect(to.map((li) => li.hasAttribute('data-rev-item-new'))).toEqual([false, true, true]);
    expect(to[1].querySelector('.rev-item-mark')!.textContent).toMatch(/new/i);
    expect(to[0].querySelector('.rev-item-mark')).toBeNull();
    expect(items(cell('changeLog', 'from')).map((li) => li.hasAttribute('data-rev-item-removed'))).toEqual([false]);
    // Untrusted summary text stays text.
    expect(to[2].textContent).toContain('<script>window.__xss=1</script>');
    expect(row.querySelectorAll('script, img')).toHaveLength(0);
  });

  it('categories and links are lists; additions and removals are marked on their own side', async () => {
    const diff = { id: 'alpha', from: 1, to: 'current', toRevision: 3, body: { changed: false }, fields: [
      { field: 'categories', from: ['http', 'retry'], to: ['retry', 'backoff'] },
      { field: 'links', from: [], to: [{ target: 'timeouts-on-every-call', rel: 'see-also', label: 'Timeouts' }] },
    ] };
    await openHistory(baseFixture({ diff }));
    await click('[data-rev-diff-current="1"]');
    const from = items(cell('categories', 'from'));
    const to = items(cell('categories', 'to'));
    expect(from.map((li) => [li.textContent!.replace(/^\s*(removed|new)\s*/i, '').trim(), li.hasAttribute('data-rev-item-removed')])).toEqual([['http', true], ['retry', false]]);
    expect(to.map((li) => [li.textContent!.replace(/^\s*(removed|new)\s*/i, '').trim(), li.hasAttribute('data-rev-item-new')])).toEqual([['retry', false], ['backoff', true]]);
    const link = items(cell('links', 'to'));
    expect(link).toHaveLength(1);
    expect(link[0].textContent).toContain('see-also');
    expect(link[0].textContent).toContain('timeouts-on-every-call');
    expect(link[0].textContent).toContain('Timeouts');
    expect(link[0].textContent).not.toContain('{');
    expect(cell('links', 'from').textContent).toBe('(none)');
  });

  it('a value cut at 2,000 characters (JSON text) is shown as text, with the cut flagged', async () => {
    const cut = JSON.stringify([e1, e2]).slice(0, 40);
    const diff = { id: 'alpha', from: 1, to: 'current', toRevision: 3, body: { changed: false }, fields: [{ field: 'changeLog', from: [e1], to: cut, truncated: true }] };
    await openHistory(baseFixture({ diff }));
    await click('[data-rev-diff-current="1"]');
    expect(cell('changeLog', 'to').textContent).toBe(cut);
    expect(q('[data-rev-truncated="field"]')).not.toBeNull();
  });

  it('a plain string field is still one line of text', async () => {
    const diff = { id: 'alpha', from: 1, to: 'current', toRevision: 3, body: { changed: false }, fields: [{ field: 'title', from: 'Old', to: 'New' }] };
    await openHistory(baseFixture({ diff }));
    await click('[data-rev-diff-current="1"]');
    expect(q('[data-rev-field="title"]')!.textContent).toBe('titleOldNew');
    expect(q('[data-rev-field="title"] li')).toBeNull();
  });

  it('the revision view lists changeLog and categories the same way', async () => {
    const revision = { id: 'alpha', revision: 2, historical: true, readOnly: true, capturedAt: iso(4), mutationType: 'patch', entry: { id: 'alpha', title: 'T', body: 'b', categories: ['http', 'retry'], changeLog: [e1, e2] }, bodyLength: 1, bodyOffset: 0, bodyTruncated: false };
    await openHistory(baseFixture({ revision }));
    await click('[data-rev-view="2"]');
    const dd = (k: string) => q(`[data-rev-view-pane="2"] [data-rev-entry-field="${k}"]`)!;
    expect(items(dd('changeLog')).map((li) => li.textContent)).toEqual([expect.stringContaining('initial import'), expect.stringContaining('Add backoff with jitter')]);
    expect(dd('changeLog').textContent).not.toContain('{"version"');
    expect(items(dd('categories')).map((li) => li.textContent)).toEqual(['http', 'retry']);
    expect(dd('title').textContent).toBe('T');
  });
});
