/**
 * @vitest-environment jsdom
 *
 * Release review #867 round 3: every SQLite tab button does what its label
 * says, or says clearly why it did not. Loads the REAL admin.sqlite.js against
 * the SQLite section of admin.html, with adminFetch answered by a fake server
 * whose answers are the ones a real 1.50.0 server gave (recorded against a
 * sandbox catalog, empty and seeded).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const CLIENT = path.resolve(__dirname, '..', 'dashboard', 'client');
type W = Window & typeof globalThis & Record<string, any>;
type Rec = Record<string, any>;

const INFO = { success: true, active: true, backend: 'sqlite', dbPath: '/demo/state/data/index.db', exists: true, fileSize: 208896, walSize: 0, shmSize: 0, walEnabled: true,
  tableStats: { instructions: 15, instructions_archive: 2, instruction_revisions: 8, usage: 8, metadata: 5 }, pragmas: { journalMode: 'wal', pageSize: 4096, pageCount: 51, freelistCount: 0 } };
const PRE_RESET = 'pre-reset-2026-12-17-213106-791';

let calls: Array<{ url: string; method: string; body: Rec | null }> = [];
let answers: Record<string, { status: number; body: Rec }> = {};

function section(): string {
  const html = fs.readFileSync(path.join(CLIENT, 'admin.html'), 'utf8');
  const start = html.indexOf('<div id="sqlite-section"');
  const end = html.indexOf('<script>', start);
  return html.slice(start, end);
}

function mount(over: Record<string, { status: number; body: Rec }> = {}): W {
  const w = window as unknown as W;
  document.body.innerHTML = `<span id="storage-badge"></span><button id="nav-sqlite"></button>${section()}`;
  calls = [];
  answers = {
    'GET /api/sqlite/info': { status: 200, body: INFO },
    'GET /api/sqlite/backups': { status: 200, body: { success: true, backups: [] } },
    'GET /api/admin/config': { status: 200, body: { allFlags: [{ name: 'INDEX_SERVER_DIR', value: '/demo/instructions' }, { name: 'INDEX_SERVER_SQLITE_PATH', value: '/demo/state/data/index.db' }] } },
    'POST /api/sqlite/reset': { status: 200, body: { success: true, message: 'Database reset — schema reinitialized, revision high-water records kept', preResetSnapshot: `C:\\demo\\backups\\${PRE_RESET}\\index.db`, idsCarried: 17 } },
    ...over,
  };
  w.adminAuth = {
    adminFetch: async (url: string, init: Rec = {}) => {
      const method = init.method || 'GET';
      calls.push({ url, method, body: init.body ? JSON.parse(init.body) : null });
      const a = answers[`${method} ${url}`] ?? { status: 500, body: { success: false, error: `unexpected ${method} ${url}` } };
      return { ok: a.status < 400, status: a.status, headers: { get: () => null }, json: async () => a.body };
    },
  };
  // One module instance per mount: record its document listeners so afterEach removes them.
  const add = document.addEventListener.bind(document);
  document.addEventListener = ((type: string, fn: EventListener, opts?: unknown) => { listeners.push([type, fn, opts]); add(type, fn, opts as boolean); }) as typeof document.addEventListener;
  try { w.eval(fs.readFileSync(path.join(CLIENT, 'js', 'admin.sqlite.js'), 'utf8')); } finally { document.addEventListener = add; }
  return w;
}

const listeners: Array<[string, EventListener, unknown]> = [];

async function flush(times = 30) {
  for (let i = 0; i < times; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

async function press(action: string) {
  (document.querySelector(`[data-sqlite-action="${action}"]`) as HTMLButtonElement).click();
  await flush();
}

const posts = (p: string) => calls.filter((c) => c.method === 'POST' && c.url === p);
const text = (id: string) => (document.getElementById(id)!.textContent || '').replace(/\s+/g, ' ').trim();

afterEach(() => {
  vi.restoreAllMocks();
  for (const [type, fn, opts] of listeners.splice(0)) document.removeEventListener(type, fn, opts as boolean);
  document.body.innerHTML = '';
});

describe('SQLite tab: Reset Database (#867 round 3)', () => {
  it('names what will be lost, where, the backup and how to undo it, and needs RESET typed', async () => {
    const w = mount();
    const prompt = vi.spyOn(w, 'prompt').mockReturnValue(null);
    const confirm = vi.spyOn(w, 'confirm').mockReturnValue(true);
    await press('reset');
    expect(prompt).toHaveBeenCalledTimes(1);
    const msg = String(prompt.mock.calls[0][0]);
    expect(msg).toContain('/demo/state/data/index.db');
    expect(msg).toMatch(/15 active entries/);
    expect(msg).toMatch(/2 archived entries/);
    expect(msg).toMatch(/8 kept revisions/);
    expect(msg).toMatch(/8 usage/);
    expect(msg).toMatch(/pre-reset-/);
    expect(msg).toMatch(/Restore/);
    expect(msg).toMatch(/Type RESET/);
    expect(msg).not.toMatch(/cannot be undone/i); // the backup undoes it
    expect(confirm).not.toHaveBeenCalled(); // a bare OK cannot reset
    expect(posts('/api/sqlite/reset')).toHaveLength(0); // cancelled: nothing sent
  });

  it('anything but RESET sends nothing and says so', async () => {
    const w = mount();
    vi.spyOn(w, 'prompt').mockReturnValue('ok');
    await press('reset');
    expect(posts('/api/sqlite/reset')).toHaveLength(0);
    expect(text('sqlite-migration-result')).toMatch(/cancelled.*nothing was changed/i);
  });

  it('RESET resets, names the backup to restore from, and refreshes the backup list', async () => {
    const w = mount();
    vi.spyOn(w, 'prompt').mockReturnValue('RESET');
    const before = calls.filter((c) => c.url === '/api/sqlite/backups').length;
    await press('reset');
    expect(posts('/api/sqlite/reset')).toHaveLength(1);
    expect(text('sqlite-migration-result')).toContain(PRE_RESET);
    expect(text('sqlite-migration-result')).toMatch(/Restore/);
    expect(calls.filter((c) => c.url === '/api/sqlite/backups').length).toBeGreaterThan(before);
  });

  it('when the counts cannot be read it still says what kinds of data are lost', async () => {
    const w = mount({ 'GET /api/sqlite/info': { status: 500, body: { success: false, error: 'boom' } } });
    const prompt = vi.spyOn(w, 'prompt').mockReturnValue(null);
    await press('reset');
    const msg = String(prompt.mock.calls[0][0]);
    expect(msg).toMatch(/active entries/);
    expect(msg).toMatch(/archived entries/);
    expect(msg).toMatch(/revision/);
    expect(msg).not.toMatch(/undefined|NaN/);
  });

  it('a busy catalog (503) is reported with the server reason', async () => {
    const w = mount({ 'POST /api/sqlite/reset': { status: 503, body: { success: false, error: 'catalog busy: another process holds it' } } });
    vi.spyOn(w, 'prompt').mockReturnValue('RESET');
    await press('reset');
    expect(text('sqlite-migration-result')).toMatch(/catalog busy/);
    expect(text('sqlite-migration-result')).not.toContain('✅');
  });
});

describe('SQLite tab: Import from JSON and Export to JSON (#867 round 3)', () => {
  it('Import says before it runs that it only imports into an empty catalog', async () => {
    const w = mount();
    const confirm = vi.spyOn(w, 'confirm').mockReturnValue(false);
    await press('migrate');
    expect(String(confirm.mock.calls[0][0])).toMatch(/empty/i);
    expect(posts('/api/sqlite/migrate')).toHaveLength(0);
  });

  it('Import on a catalog that holds entries (409) says it was not imported and why, not "Error"', async () => {
    const w = mount({ 'POST /api/sqlite/migrate': { status: 409, body: { success: false, error: 'The JSON catalog was already imported into SQLite; nothing was changed. To bring specific JSON files in, use index_import.', claim: 'done' } } });
    vi.spyOn(w, 'confirm').mockReturnValue(true);
    await press('migrate');
    expect(posts('/api/sqlite/migrate')).toHaveLength(1);
    const t = text('sqlite-migration-result');
    expect(t).toMatch(/^Not imported: The JSON catalog was already imported/);
    expect(t).toContain('index_import');
    expect(t).not.toMatch(/Error/);
  });

  it('Import into an empty catalog reports entries, archived entries and skipped support files', async () => {
    const w = mount({ 'POST /api/sqlite/migrate': { status: 200, body: { success: true, message: 'Migrated 15 instructions', migrated: 15, archivedMigrated: 2, skipped: [{ file: '000-bootstrapper.json', reason: 'ignored:governance-denylist', ids: ['000-bootstrapper'] }, { file: '001-lifecycle-bootstrap.json', reason: 'ignored:governance-denylist', ids: ['001-lifecycle-bootstrap'] }], errors: [] } } });
    vi.spyOn(w, 'confirm').mockReturnValue(true);
    await press('migrate');
    const t = text('sqlite-migration-result');
    expect(t).toMatch(/15 entries/);
    expect(t).toMatch(/2 archived/);
    expect(t).toMatch(/2 files skipped/);
    expect(t).toContain('/demo/instructions');
  });

  it('Export says it overwrites files for the ids it holds, and a 409 refusal shows the reason', async () => {
    const reason = 'Export refused: /demo/instructions holds 2 id(s) that the export does not contain (002-content-model, 003-content-types). They were deleted or never existed in SQLite, and the JSON backend would serve them again. Nothing was written or deleted. Export into an empty directory, or move those files out first.';
    const w = mount({ 'POST /api/sqlite/export': { status: 409, body: { success: false, error: reason } } });
    const confirm = vi.spyOn(w, 'confirm').mockReturnValue(true);
    await press('export');
    expect(String(confirm.mock.calls[0][0])).toMatch(/overwrit/i);
    const t = text('sqlite-migration-result');
    expect(t).toMatch(/^Not exported: Export refused/);
    expect(t).toContain('Nothing was written');
  });
});

describe('SQLite tab: maintenance and backup results read as text (#867 round 3)', () => {
  it('Integrity Check shows the check result, not JSON', async () => {
    mount({ 'POST /api/sqlite/integrity-check': { status: 200, body: { success: true, ok: true, results: [{ integrity_check: 'ok' }] } } });
    await press('integrity');
    const t = text('sqlite-maintenance-result');
    expect(t).toMatch(/integrity OK/);
    expect(t).not.toContain('{');
  });

  it('Create Backup names the backup it made', async () => {
    mount({ 'POST /api/sqlite/backup': { status: 200, body: { success: true, message: 'Backup created', backupDir: 'C:\\demo\\backups\\manual-backup-2026-12-17-213106-528', backupSize: 208896 } } });
    await press('backup');
    expect(text('sqlite-backup-result')).toContain('manual-backup-2026-12-17-213106-528');
  });
});
