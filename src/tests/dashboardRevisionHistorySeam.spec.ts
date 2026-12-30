/**
 * Epic #668 S10 seam row (Morpheus gate on #815): the REAL admin.revisions.js
 * against the REAL index_dispatch handler, in process. dashboardRevisionHistory
 * answers adminFetch from hand-written fixtures, and the Playwright rows run
 * only locally (no PR workflow runs Playwright), so without this row a renamed
 * response field (current.projectionHash, events.recent, toRevision, ...)
 * would leave every CI row green while the panel showed nothing.
 *
 * adminFetch is answered exactly as tools.routes.ts does: getLocalHandler(name)
 * then res.json(result), so the client sees the handler's own JSON.
 *
 * History is built through real writes with capture on, and includes an
 * archive -> restore -> edit, which declares a gap with capture ON: reject-mode
 * restore renumbers without a snapshot (design §5.1, §8), so the archived
 * number is never captured. Its content is the restored revision's.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { getLocalHandler } from '../server/registry.js';
import { reloadRuntimeConfig } from '../config/runtimeConfig.js';
import { forceBootstrapConfirmForTests } from '../services/bootstrapGating.js';
import { ensureLoaded, invalidate, touchIndexVersion } from '../services/indexContext.js';
import { resetAuditLogCache } from '../services/auditLog.js';

type W = Window & typeof globalThis & Record<string, any>;
type Rec = Record<string, any>;

const window = new JSDOM('', { runScripts: 'outside-only' }).window as unknown as W;
const { document, Event } = window;
const MODULE = path.resolve(__dirname, '..', 'dashboard', 'client', 'js', 'admin.revisions.js');
const ENV_KEYS = ['INDEX_SERVER_REVISION_HISTORY_ENABLED', 'INDEX_SERVER_DIR', 'INDEX_SERVER_MUTATION', 'INDEX_SERVER_AUTO_SEED', 'INDEX_SERVER_AUDIT_LOG', 'INDEX_SERVER_BACKUPS_DIR'];
const TMP = path.join(process.cwd(), 'tmp');
const ID = 'seam-s10';
const saved: Record<string, string | undefined> = {};
let sandbox = '';

async function dispatch(params: Rec): Promise<Rec> {
  const h = getLocalHandler('index_dispatch');
  if (!h) throw new Error('index_dispatch is not registered');
  return await h(params) as Rec;
}

function refresh(): void { touchIndexVersion(); invalidate(); ensureLoaded(); }

async function write(body: string, overwrite: boolean): Promise<void> {
  const h = getLocalHandler('index_add');
  if (!h) throw new Error('index_add is not registered');
  const r = await h({ entry: { id: ID, title: `T ${body}`, body, priority: 50, audience: 'all', requirement: 'optional', categories: ['general'] }, overwrite, lax: true }) as Rec;
  expect(r.error, JSON.stringify(r)).toBeUndefined();
  refresh();
}

async function mutate(params: Rec): Promise<Rec> { const r = await dispatch(params); refresh(); return r; }

/** The tools bridge, minus HTTP: the handler's result as JSON. */
async function bridge(url: string, init: Rec): Promise<Rec> {
  expect(url).toBe('/api/tools/index_dispatch');
  const result = await dispatch(JSON.parse(init.body));
  const json = JSON.parse(JSON.stringify(result));
  return { ok: true, status: 200, json: async () => json };
}

function mount(): HTMLElement {
  const w = window as unknown as W;
  w.adminRevisions?._detach?.();
  document.body.innerHTML = `
    <div class="instr-detail-actions">
      <button type="button" id="instruction-detail-preview-btn" class="action-btn btn-active" data-detail-mode="preview">Preview</button>
      <button type="button" id="instruction-detail-history-btn" class="action-btn" data-detail-history>History</button>
    </div>
    <div id="instruction-detail-body"></div>`;
  w.adminAuth = { adminFetch: vi.fn(bridge) };
  w.adminUtils = { formatBytes: (n: number) => `${n} B` };
  w.selectInstructionPreview = (name: string) => {
    const host = document.getElementById('instruction-detail-body') as HTMLElement;
    if (!w.adminRevisions.claim(name, host)) host.textContent = 'PREVIEW';
  };
  w.instructionPreviewSelected = ID;
  w.eval(fs.readFileSync(MODULE, 'utf8'));
  (document.getElementById('instruction-detail-history-btn') as HTMLButtonElement).click();
  return document.getElementById('instruction-detail-body') as HTMLElement;
}

const q = (host: HTMLElement, sel: string): HTMLElement | null => host.querySelector(sel);
const click = (host: HTMLElement, sel: string): void => { const b = q(host, sel); expect(b, sel).not.toBeNull(); (b as HTMLButtonElement).click(); };
const until = (fn: () => void): Promise<void> => vi.waitFor(fn, { timeout: 5000, interval: 10 });

async function current(): Promise<Rec> { return (await dispatch({ action: 'get', id: ID })).item as Rec; }

describe('S10 seam: admin.revisions.js against the real index_dispatch (json)', () => {
  beforeAll(async () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    process.env.INDEX_SERVER_AUTO_SEED = '0';
    await import('../services/handlers.instructions.js');
    await import('../services/instructions.dispatcher.js');
    forceBootstrapConfirmForTests('s10-seam');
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
    sandbox = fs.mkdtempSync(path.join(TMP, 's10-seam-'));
    const dir = path.join(sandbox, 'catalog');
    fs.mkdirSync(dir);
    process.env.INDEX_SERVER_DIR = dir;
    process.env.INDEX_SERVER_MUTATION = '1';
    process.env.INDEX_SERVER_REVISION_HISTORY_ENABLED = '1';
    process.env.INDEX_SERVER_AUDIT_LOG = path.join(sandbox, 'audit.jsonl');
    process.env.INDEX_SERVER_BACKUPS_DIR = path.join(sandbox, 'backups');
    reloadRuntimeConfig();
    resetAuditLogCache();
    invalidate();
    // r1 v0 -> r2 v1 -> archive (r2) -> restore (r3, no snapshot) -> r4 v2: kept [3, 1], gap 2..2 on r3.
    await write('v0 seam body', false);
    await write('v1 seam body', true);
    expect((await mutate({ action: 'archive', ids: [ID] })).archived, 'fixture: archived').toBe(1);
    await mutate({ action: 'restore', ids: [ID] });
    await write('v2 seam body', true);
    const list = await dispatch({ action: 'listRevisions', id: ID });
    expect(list.items.map((i: Rec) => i.revision), 'fixture: kept revisions').toEqual([3, 1]);
    expect(list.items[0].gap, 'fixture: declared gap with capture on').toEqual({ from: 2, to: 2 });
    expect(list.current.contentRevision, 'fixture: current').toBe(4);
  });

  afterEach(() => {
    (window as unknown as W).adminRevisions?._detach?.();
    invalidate();
    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ }
  });

  it('timeline renders the real listRevisions + revisionStatus: current, kept revisions, the gap and the lifecycle events', async () => {
    const host = mount();
    await until(() => expect(q(host, '[data-rev-revision="1"]')).not.toBeNull());
    expect(q(host, '[data-rev-current] .rev-badge')?.textContent).toBe('r4');
    const rows = [...host.querySelectorAll('.rev-timeline > li')].map((li) =>
      li.getAttribute('data-rev-revision') ?? li.getAttribute('data-rev-gap') ?? li.getAttribute('data-rev-event') ?? (li.hasAttribute('data-rev-current') ? 'current' : '?'));
    expect(rows).toEqual(['current', '3', '2-2', 'restored', 'archived', '1']);
    // §8.3 (Morpheus on #815): a gap with capture on is a restore renumber, so the label must not say capture was off.
    expect(q(host, '[data-rev-gap="2-2"]')?.textContent).toContain('or an archive/restore renumbered the entry');
    expect(q(host, '[data-rev-capture-off]')).toBeNull();
    expect(q(host, '[data-rev-restore="1"]'), 'mutations enabled: restore offered').not.toBeNull();
  });

  it('revision view and diff vs current render the real getRevision / diffRevisions shapes', async () => {
    const host = mount();
    await until(() => expect(q(host, '[data-rev-view="3"]')).not.toBeNull());
    click(host, '[data-rev-view="3"]');
    await until(() => expect(q(host, '[data-rev-body="3"]')?.textContent).toBe('v1 seam body'));
    click(host, '[data-rev-diff-current="1"]');
    await until(() => expect(q(host, '[data-rev-hunks]')).not.toBeNull());
    expect(q(host, '[data-rev-diff-pane]')?.getAttribute('aria-label')).toBe('Diff r1 to current (r4)');
    const lines = [...host.querySelectorAll('[data-rev-hunks] .rev-line')].map((s) => s.textContent);
    expect(lines).toEqual(['-v0 seam body\n', '+v2 seam body\n']);
    expect(q(host, '[data-rev-field="title"]'), 'title differs: field table from the real fields[]').not.toBeNull();
  });

  it('restore: a stale projection hash is refused and writes nothing; after reload the same restore succeeds', async () => {
    const host = mount();
    await until(() => expect(q(host, '[data-rev-restore="1"]')).not.toBeNull());
    await write('v3 seam body', true); // another client edits after the history was loaded
    click(host, '[data-rev-restore="1"]');
    const reason = q(host, '[data-rev-reason]') as HTMLTextAreaElement;
    reason.value = 'seam: roll back';
    reason.dispatchEvent(new Event('input'));
    click(host, '[data-rev-restore-confirm="1"]');
    await until(() => expect(q(host, '[data-rev-notice="error"]')?.textContent).toContain('it is now at r5'));
    const after = await current();
    expect([after.contentRevision, after.body], 'precondition_failed wrote nothing').toEqual([5, 'v3 seam body']);

    click(host, '[data-rev-notice] [data-rev-reload]');
    await until(() => expect(q(host, '[data-rev-current] .rev-badge')?.textContent).toBe('r5'));
    click(host, '[data-rev-restore="1"]');
    const reason2 = q(host, '[data-rev-reason]') as HTMLTextAreaElement;
    reason2.value = 'seam: roll back';
    reason2.dispatchEvent(new Event('input'));
    click(host, '[data-rev-restore-confirm="1"]');
    await until(() => expect(q(host, '[data-rev-notice="success"]')?.textContent).toContain('as new revision r6'));
    refresh();
    const restored = await current();
    expect([restored.contentRevision, restored.body]).toEqual([6, 'v0 seam body']);
  });
});
