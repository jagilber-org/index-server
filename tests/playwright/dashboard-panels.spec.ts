/* eslint-disable @typescript-eslint/no-explicit-any */
import { test, expect, Page } from '@playwright/test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';

/**
 * 1.50.0 release review (#867): every dashboard panel in a real browser, against
 * a sandbox server per storage backend seeded with the screenshot demo content.
 *
 *  - no CSP violation, no console error or warning, no failed request;
 *  - no "NaN" / "undefined" shown, every visible form control has a name;
 *  - D-S1 Configuration edits survive a refresh; D-S3 section toggle by keyboard;
 *  - D-S2 Run Groom confirms first, session paging works;
 *  - help links render and resolve.
 *
 * The server is started by this file (ports 4210/4211, all data under a temp dir)
 * and stopped in afterAll. PW_CHANNEL=chrome|msedge uses an installed browser.
 */

if (process.env.PW_CHANNEL) test.use({ channel: process.env.PW_CHANNEL });

const SECTIONS = ['overview', 'config', 'sessions', 'maintenance', 'monitoring', 'instructions', 'revisions', 'graph', 'embeddings', 'messaging', 'feedback', 'sqlite'];

async function loadCapture(): Promise<any> {
  return import(pathToFileURL(path.join(process.cwd(), 'scripts', 'testing', 'capture-screenshots.mjs')).href);
}

function watch(page: Page, base: string) {
  const problems: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') problems.push(`${m.type()}: ${m.text().slice(0, 200)}`); });
  page.on('pageerror', (e) => problems.push(`pageerror: ${String(e).slice(0, 200)}`));
  page.on('response', (r) => { if (r.status() >= 400) problems.push(`${r.status()} ${r.url().replace(base, '')}`); });
  return problems;
}

/**
 * WCAG AA text contrast in one panel: each text element's colour, faded by the
 * product of ancestor opacities and composited over the effective background,
 * must reach 4.5:1 (3:1 for large text). Returns the failures.
 */
const CONTRAST_SCAN = "(rootSel) => {\n  const root = document.querySelector(rootSel);\n  if (!root) return [];\n  const parse = (c) => { const m = c.match(/rgba?\\(([^)]+)\\)/); if (!m) return null; const p = m[1].split(',').map((x) => parseFloat(x)); return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 }; };\n  const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b); };\n  const over = (fg, bg) => ({ r: fg.r * fg.a + bg.r * (1 - fg.a), g: fg.g * fg.a + bg.g * (1 - fg.a), b: fg.b * fg.a + bg.b * (1 - fg.a), a: 1 });\n  const bgOf = (el) => {\n    const layers = [];\n    for (let e = el; e; e = e.parentElement) { const c = parse(getComputedStyle(e).backgroundColor); if (c && c.a > 0) { layers.push(c); if (c.a >= 1) break; } }\n    let bg = { r: 17, g: 18, b: 23, a: 1 };\n    for (let i = layers.length - 1; i >= 0; i--) bg = over(layers[i], bg);\n    return bg;\n  };\n  const out = [];\n  const seen = new Set();\n  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);\n  for (let n = walker.nextNode(); n; n = walker.nextNode()) {\n    const text = (n.nodeValue || '').trim();\n    if (!text || text.length < 2) continue;\n    const el = n.parentElement;\n    if (!el || seen.has(el)) continue;\n    seen.add(el);\n    const r = el.getBoundingClientRect();\n    const cs = getComputedStyle(el);\n    if (r.width === 0 || r.height === 0 || cs.visibility === 'hidden') continue;\n    if (el.closest('svg, canvas, button:disabled, [disabled], option, .mermaid')) continue;\n    // placeholder-like empty-state text is still text users must read: keep it\n    let op = 1;\n    for (let e = el; e; e = e.parentElement) op *= parseFloat(getComputedStyle(e).opacity || '1');\n    const fg0 = parse(cs.color); if (!fg0) continue;\n    const bg = bgOf(el);\n    const fg = over({ ...fg0, a: fg0.a * op }, bg);\n    const L1 = lum(fg), L2 = lum(bg);\n    const ratio = (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);\n    const size = parseFloat(cs.fontSize); const bold = parseInt(cs.fontWeight, 10) >= 700;\n    const large = size >= 24 || (bold && size >= 18.66);\n    const need = large ? 3 : 4.5;\n    if (ratio < need) out.push({ text: text.slice(0, 40), ratio: Math.round(ratio * 100) / 100, need, opacity: Math.round(op * 100) / 100, color: cs.color, cls: (el.className && typeof el.className === 'string' ? el.className : el.tagName).slice(0, 50) });\n  }\n  return out;\n}";
async function lowContrast(page: Page, section: string): Promise<string[]> {
  const fails: any[] = await page.evaluate(`(${CONTRAST_SCAN})('#${section}-section')`);
  return fails.map((x) => `${section}: "${x.text}" ${x.ratio}:1 < ${x.need} (${x.cls}, opacity ${x.opacity})`);
}

async function unnamedControls(page: Page, section: string): Promise<string[]> {
  return page.evaluate((sec) => {
    const root = document.getElementById(`${sec}-section`)!;
    const shown = (el: Element) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const named = (el: Element) => {
      if ((el.getAttribute('aria-label') || '').trim() || (el.getAttribute('title') || '').trim()) return true;
      const by = el.getAttribute('aria-labelledby');
      if (by && by.split(/\s+/).some((i) => (document.getElementById(i)?.textContent || '').trim())) return true;
      if (el.id && document.querySelector(`label[for="${el.id}"]`)) return true;
      const w = el.closest('label');
      return !!(w && (w.textContent || '').trim());
    };
    return Array.from(root.querySelectorAll('input:not([type=hidden]), select, textarea'))
      .filter((el) => shown(el) && !named(el)).map((el) => el.outerHTML.slice(0, 120));
  }, section);
}

for (const backend of ['sqlite', 'json'] as const) {
  test.describe(`dashboard panels (${backend}) @release`, () => {
    test.describe.configure({ mode: 'serial' });
    let cap: any;
    let srv: any = null;
    let root = '';

    test.beforeAll(async () => {
      test.setTimeout(120_000);
      cap = await loadCapture();
      const o = cap.parseArgs(['--backend', backend, '--port', backend === 'sqlite' ? '4210' : '4211']);
      root = fs.mkdtempSync(path.join(os.tmpdir(), `pw-panels-${backend}-`));
      o.sandbox = path.join(root, 'sandbox');
      cap.prepareSandbox(o.sandbox);
      srv = await cap.startServer(o, o.sandbox);
      await cap.seed(srv.base, backend);
    });

    test.afterAll(async () => {
      if (cap) await cap.stopServer(srv);
      try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows may hold a handle briefly */ }
    });

    test('every panel opens with no console problem, failed request, NaN, unnamed control or text below WCAG AA contrast', async ({ page }) => {
      test.setTimeout(180_000);
      const problems = watch(page, srv.base);
      await page.goto(`${srv.base}/admin`, { waitUntil: 'networkidle' });
      const report: string[] = [];
      for (const sec of SECTIONS) {
        const btn = page.locator(`.nav-btn[data-section="${sec}"]`);
        if (sec === 'sqlite' && backend === 'json') { await expect(btn).toBeHidden(); continue; }
        await btn.click();
        await expect(page.locator(`#${sec}-section`)).toBeVisible();
        await page.waitForLoadState('networkidle').catch(() => {});
        await page.waitForTimeout(sec === 'graph' ? 3000 : 800);
        const text = await page.locator(`#${sec}-section`).innerText();
        for (const bad of ['NaN', 'undefined', '[object Object]']) { const line = text.split("\n").find((l) => l.includes(bad)); if (line && new RegExp(`\\b${bad.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(line)) report.push(`${sec}: shows "${line.trim().slice(0, 120)}"`); }
        for (const u of await unnamedControls(page, sec)) report.push(`${sec}: unnamed ${u}`);
        report.push(...await lowContrast(page, sec));
        report.push(...problems.splice(0).map((p) => `${sec}: ${p}`));
      }
      expect(report).toEqual([]);
    });

    test('Configuration keeps an unsaved edit across a refresh, and its sections toggle from the keyboard', async ({ page }) => {
      await page.goto(`${srv.base}/admin`, { waitUntil: 'networkidle' });
      await page.click('.nav-btn[data-section="config"]');
      const field = page.locator('.cfg-flag-input[data-flag-key="INDEX_SERVER_BOOTSTRAP_TOKEN_TTL_SEC"]');
      await field.fill('12345');
      await page.evaluate(() => (window as any).loadConfiguration());
      await expect(field).toHaveValue('12345');
      await expect(field).toBeFocused();
      await expect(field).toHaveAttribute('aria-label', 'INDEX_SERVER_BOOTSTRAP_TOKEN_TTL_SEC');

      const toggle = page.locator('#cfg-section-advanced .cfg-section-toggle');
      await toggle.focus();
      await page.keyboard.press('Enter');
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await expect(page.locator('#cfg-section-advanced-body')).toBeHidden();
      await page.keyboard.press('Space');
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    });

    test('Run Groom asks first; dismissing sends nothing, accepting runs a real groom', async ({ page }) => {
      await page.goto(`${srv.base}/admin`, { waitUntil: 'networkidle' });
      await page.click('.nav-btn[data-section="maintenance"]');
      const grooms: string[] = [];
      page.on('request', (r) => { if (r.url().endsWith('/api/tools/index_groom')) grooms.push(r.postData() || ''); });
      const dialogs: string[] = [];
      page.once('dialog', (d) => { dialogs.push(d.message()); d.dismiss(); });
      await page.click('#btn-run-groom');
      await page.waitForTimeout(500);
      expect(dialogs).toHaveLength(1);
      expect(grooms).toEqual([]);
      page.once('dialog', (d) => d.accept());
      await page.click('#btn-run-groom');
      await expect(page.locator('#signal-groom-status')).not.toBeEmpty();
      expect(grooms.map((g) => JSON.parse(g))).toEqual([{ mode: { dryRun: false } }]);
    });

    test('session paging moves to page 2 and back', async ({ page }) => {
      for (let i = 0; i < 27; i++) await cap.api(srv.base, 'POST', '/api/admin/sessions', { userId: `demo-${i}` });
      await page.goto(`${srv.base}/admin`, { waitUntil: 'networkidle' });
      await page.click('.nav-btn[data-section="sessions"]');
      const info = page.locator('#sessions-pagination [data-role="page-info"]');
      await expect(info).toHaveText(/Page 1 \/ 2/);
      await page.click('#sessions-pagination [data-role="next-page"]');
      await expect(info).toHaveText(/Page 2 \/ 2/);
      await page.click('#sessions-pagination [data-role="prev-page"]');
      await expect(info).toHaveText(/Page 1 \/ 2/);
    });

    test('hidden nav badges take no space, so the tab gaps are even (#867 item 9)', async ({ page }) => {
      await page.goto(`${srv.base}/admin`, { waitUntil: 'networkidle' });
      const hiddenWidths = await page.locator('.nav-bubble[hidden]').evaluateAll((els) => els.map((e) => e.getBoundingClientRect().width));
      expect(hiddenWidths.every((w) => w === 0), JSON.stringify(hiddenWidths)).toBe(true);
      const gaps = await page.locator('.nav-btn:visible').evaluateAll((els) => {
        const r = els.map((e) => e.getBoundingClientRect());
        return r.slice(1).map((b, i) => Math.round(b.left - r[i].right));
      });
      expect(Math.max(...gaps) - Math.min(...gaps), JSON.stringify(gaps)).toBeLessThanOrEqual(1);
    });

    test('tree view footer counts what is shown', async ({ page }) => {
      await page.goto(`${srv.base}/admin`, { waitUntil: 'networkidle' });
      await page.click('.nav-btn[data-section="instructions"]');
      await page.evaluate(() => (window as any).setInstructionViewMode('tree'));
      await page.fill('#instruction-filter', 'retry');
      await expect(page.locator('[data-instr-count]')).toHaveText(/^Showing 1 of \d+$/);
    });

    test('an edit with "What changed?" shows that summary in history, and the diff lists changeLog entries (#867 round 3)', async ({ page }) => {
      const id = 'timeouts-on-every-call';
      await page.goto(`${srv.base}/admin`, { waitUntil: 'networkidle' });
      await page.click('.nav-btn[data-section="instructions"]');
      await page.evaluate((i) => (window as any).editInstruction(i), id);
      const summary = page.locator('#instruction-summary');
      await expect(summary).toBeVisible();
      await expect(page.getByLabel(/What changed\?/)).toHaveCount(1);
      const ta = page.locator('#instruction-content');
      const json = JSON.parse(await ta.inputValue());
      json.body = `${json.body}\n\nSet a budget for the whole call chain, not only each hop.`;
      await ta.fill(JSON.stringify(json, null, 2));
      await summary.fill('Budget the whole call chain');
      const put = page.waitForRequest((r) => r.method() === 'PUT' && r.url().endsWith(`/api/instructions/${id}`));
      await page.click('#instruction-save-btn');
      expect(JSON.parse((await put).postData() || '{}').summary).toBe('Budget the whole call chain');
      await expect(summary).toHaveValue('');

      await page.evaluate(() => (window as any).setInstructionViewMode('tree'));
      await page.fill('#instruction-filter', id);
      await page.locator(`[data-tree-leaf="${id}"]`).click();
      await page.click('#instruction-detail-history-btn');
      const newest = page.locator('[data-rev-panel] [data-rev-revision]').first();
      await expect(newest.locator('[data-rev-change]')).toContainText('Budget the whole call chain');
      await newest.locator('[data-rev-diff-current]').click();
      const changeLog = page.locator('[data-rev-field="changeLog"]');
      await expect(changeLog.locator('[data-rev-side="to"] li[data-rev-item-new]')).toContainText(['Budget the whole call chain']);
      await expect(changeLog).not.toContainText('{"version"');
    });

    test('the header shows one storage badge naming the backend, and no warning banner (#867 round 4)', async ({ page }) => {
      await page.goto(`${srv.base}/admin`, { waitUntil: 'networkidle' });
      await expect(page.locator('#storage-badge')).toHaveText(backend === 'sqlite' ? /SQLite$/ : /JSON$/);
      await expect(page.locator('.header-chip', { hasText: 'Storage:' })).toHaveCount(0);
      await expect(page.locator('#storage-warning-banner')).toBeHidden();
      await expect(page.locator('#storage-unusable-banner')).toBeHidden();
    });

    test('panel help pages render and their links resolve', async ({ request }) => {
      for (const name of ['overview', 'config', 'revisions', 'lifecycle-hooks']) {
        const res = await request.get(`${srv.base}/api/docs/${name}`);
        expect(res.status()).toBe(200);
        const body = await res.text();
        for (const m of body.matchAll(/href="(\/api\/docs\/[^"#]+)/g)) expect((await request.get(srv.base + m[1])).status()).toBe(200);
        expect(body).not.toMatch(/href="\.\.?\//);
      }
    });
  });
}

test.describe('SQLite tab buttons against a real server, with data and empty (#867 round 3) @release', () => {
  test.describe.configure({ mode: 'serial' });
  let cap: any;
  let srv: any = null;
  let root = '';
  let firstPreReset = '';

  test.beforeAll(async () => {
    test.setTimeout(120_000);
    cap = await loadCapture();
    const o = cap.parseArgs(['--backend', 'sqlite', '--port', '4213']);
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-sqlite-buttons-'));
    o.sandbox = path.join(root, 'sandbox');
    cap.prepareSandbox(o.sandbox);
    srv = await cap.startServer(o, o.sandbox);
    await cap.seed(srv.base, 'sqlite');
  });

  test.afterAll(async () => {
    if (cap) await cap.stopServer(srv);
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows may hold a handle briefly */ }
  });

  const counts = async () => (await cap.api(srv.base, 'GET', '/api/sqlite/info')).tableStats;

  async function openTab(page: Page) {
    await page.goto(`${srv.base}/admin`, { waitUntil: 'networkidle' });
    await page.click('.nav-btn[data-section="sqlite"]');
    await expect(page.locator('#sqlite-section')).toBeVisible();
  }

  /** Click a SQLite button, answering its dialogs in order; returns their messages. */
  async function press(page: Page, action: string, replies: Array<boolean | string> = []): Promise<string[]> {
    const seen: string[] = [];
    const handler = async (d: any) => {
      seen.push(d.message());
      const r = replies.shift();
      if (r === undefined || r === false) await d.dismiss();
      else if (typeof r === 'string') await d.accept(r);
      else await d.accept();
    };
    page.on('dialog', handler);
    await page.click(`[data-sqlite-action="${action}"]`);
    await page.waitForLoadState('networkidle').catch(() => {});
    await page.waitForTimeout(400);
    page.off('dialog', handler);
    return seen;
  }

  async function maintenanceAndBackupWork(page: Page) {
    for (const [action, done] of [['vacuum', /VACUUM completed/], ['optimize', /FTS5 index optimized/], ['integrity', /integrity OK/], ['analyze', /ANALYZE completed/], ['reindex', /REINDEX completed/], ['groom', /Grooming completed/]] as const) {
      await press(page, action);
      await expect(page.locator('#sqlite-maintenance-result'), action).toContainText(done);
      await expect(page.locator('#sqlite-maintenance-result'), action).not.toContainText(/Error|\{/);
    }
    await press(page, 'backup');
    await expect(page.locator('#sqlite-backup-result')).toContainText(/Backup created: manual-backup-/);
    const made = ((await page.locator('#sqlite-backup-result').innerText()).match(/manual-backup-[\d-]+/) || [''])[0];
    await expect(page.locator(`#sqlite-backups-list [data-backup-name="${made}"]`)).toHaveCount(1);
    await press(page, 'wal-checkpoint');
    await expect(page.locator('#sqlite-backup-result')).toContainText(/WAL checkpoint completed/);
  }

  test('with data: maintenance and backup buttons work, Import refuses and says why, Export writes the catalog', async ({ page }) => {
    await openTab(page);
    await maintenanceAndBackupWork(page);

    const asked = await press(page, 'migrate', [true]);
    expect(asked[0]).toMatch(/EMPTY SQLite catalog/);
    await expect(page.locator('#sqlite-migration-result')).toContainText(/^Not imported: The JSON catalog was already imported/);
    expect((await counts()).instructions).toBe(15);

    const askedExport = await press(page, 'export', [true]);
    expect(askedExport[0]).toMatch(/overwriting files with the same id/);
    await expect(page.locator('#sqlite-migration-result')).toContainText('Exported 15 entries and 2 archived entries to JSON');
  });

  test('Reset names what it deletes, needs RESET typed, and its backup restores everything', async ({ page }) => {
    const before = await counts();
    await openTab(page);
    const resets: string[] = [];
    page.on('request', (r) => { if (r.url().endsWith('/api/sqlite/reset')) resets.push(r.method()); });

    const asked = await press(page, 'reset', [false]);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain(`${before.instructions} active entries`);
    expect(asked[0]).toContain(`${before.instructions_archive} archived entries`);
    expect(asked[0]).toContain(`${before.instruction_revisions} kept revisions`);
    expect(asked[0]).toMatch(/pre-reset-<time>[\s\S]*Restore/);
    await press(page, 'reset', ['yes']);
    await expect(page.locator('#sqlite-migration-result')).toContainText('Nothing was changed');
    expect(resets).toEqual([]);
    expect((await counts()).instructions).toBe(before.instructions);

    await press(page, 'reset', ['RESET']);
    expect(resets).toEqual(['POST']);
    await expect(page.locator('#sqlite-migration-result')).toContainText(/Database reset\. Backup taken first: pre-reset-/);
    firstPreReset = ((await page.locator('#sqlite-migration-result').innerText()).match(/pre-reset-[\d-]+/) || [''])[0];
    expect((await counts())).toMatchObject({ instructions: 0, instructions_archive: 0, instruction_revisions: 0 });
    const restore = page.locator(`#sqlite-backups-list [data-backup-name="${firstPreReset}"]`);
    await expect(restore).toHaveCount(1); // listed without leaving the tab

    // Empty catalog: the same buttons, and the two that cannot run say why.
    await maintenanceAndBackupWork(page);
    await press(page, 'export', [true]);
    await expect(page.locator('#sqlite-migration-result')).toContainText(/^Not exported: Export refused: .* holds \d+ id\(s\) that the export does not contain[\s\S]*Nothing was written/);

    const restoreAsked: string[] = [];
    page.once('dialog', (d) => { restoreAsked.push(d.message()); d.accept(); });
    await restore.click();
    await expect(page.locator('#sqlite-backup-result')).toContainText(`Restored from ${firstPreReset}`);
    expect(restoreAsked[0]).toContain(firstPreReset);
    expect(await counts()).toMatchObject({ instructions: before.instructions, instructions_archive: before.instructions_archive, instruction_revisions: before.instruction_revisions });
  });

  test('empty catalog: Import from JSON imports the folder once, then refuses', async ({ page }) => {
    await openTab(page);
    await press(page, 'reset', ['RESET']);
    // Wait for the reset's own answer: under load it can take longer than the click wait.
    await expect(page.locator('#sqlite-migration-result')).toContainText(/Database reset\.|Not reset:/, { timeout: 30_000 });
    await expect(page.locator('#sqlite-migration-result')).toContainText('Database reset.');
    expect((await counts()).instructions).toBe(0);
    await press(page, 'migrate', [true]);
    await expect(page.locator('#sqlite-migration-result')).toContainText(/Imported 15 entries \(2 archived entries\)/);
    expect((await counts()).instructions).toBe(15);
    await press(page, 'migrate', [true]);
    await expect(page.locator('#sqlite-migration-result')).toContainText(/^Not imported:/);
  });
});

test.describe('header storage status with a storage warning (#867 round 4) @release', () => {
  let cap: any;
  let srv: any = null;
  let root = '';

  test.beforeAll(async () => {
    test.setTimeout(120_000);
    cap = await loadCapture();
    const o = cap.parseArgs(['--backend', 'json', '--port', '4214']);
    // An invalid backend value is one of the conditions the server reports as a storage warning.
    o.extraEnv = { INDEX_SERVER_STORAGE_BACKEND: 'not-a-backend' };
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-storage-warn-'));
    o.sandbox = path.join(root, 'sandbox');
    cap.prepareSandbox(o.sandbox);
    srv = await cap.startServer(o, o.sandbox);
  });

  test.afterAll(async () => {
    if (cap) await cap.stopServer(srv);
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows may hold a handle briefly */ }
  });

  test('one storage badge; the warning is shown in full in a banner that Dismiss hides for the session', async ({ page }) => {
    const warning: string = (await cap.api(srv.base, 'GET', '/api/status')).paths.storageBackendWarning;
    expect(warning).toBeTruthy();
    await page.goto(`${srv.base}/admin`, { waitUntil: 'networkidle' });
    await expect(page.locator('#storage-badge')).toBeVisible();
    await expect(page.locator('#storage-badge')).toHaveText(/JSON ⚠/);
    await expect(page.locator('.header-chip', { hasText: 'Storage:' })).toHaveCount(0);
    const banner = page.locator('#storage-warning-banner');
    await expect(banner).toBeVisible();
    await expect(banner.locator('[data-storage-warning-text]')).toHaveText(warning);
    await page.getByRole('button', { name: /Dismiss the storage warning/ }).click();
    await expect(banner).toBeHidden();
    await page.reload({ waitUntil: 'networkidle' });
    await expect(page.locator('#storage-badge')).toHaveText(/⚠/);
    await expect(banner).toBeHidden(); // dismissed for this session
  });
});

test.describe('header when the catalog database cannot be used (#867 round 4) @release', () => {
  let cap: any;
  let srv: any = null;
  let root = '';

  test.beforeAll(async () => {
    test.setTimeout(120_000);
    cap = await loadCapture();
    const o = cap.parseArgs(['--backend', 'sqlite', '--port', '4224']);
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-storage-unusable-'));
    const bad = path.join(root, 'not-a-database.db');
    fs.writeFileSync(bad, 'this is not a sqlite database '.repeat(200)); // health_check reports degraded
    o.extraEnv = { INDEX_SERVER_SQLITE_PATH: bad };
    o.sandbox = path.join(root, 'sandbox');
    cap.prepareSandbox(o.sandbox);
    srv = await cap.startServer(o, o.sandbox);
  });

  test.afterAll(async () => {
    if (cap) await cap.stopServer(srv);
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows may hold a handle briefly */ }
  });

  test('a prominent banner names the reason and cannot be dismissed; it stays after a reload', async ({ page }) => {
    const unusable: string = (await cap.api(srv.base, 'GET', '/api/status')).paths.storageBackendUnusable;
    expect(unusable).toBeTruthy();
    await page.goto(`${srv.base}/admin`, { waitUntil: 'networkidle' });
    const alert = page.locator('#storage-unusable-banner');
    await expect(alert).toBeVisible();
    await expect(alert).toHaveAttribute('role', 'alert');
    await expect(alert.locator('[data-storage-unusable-text]')).toHaveText(unusable);
    await expect(alert.getByRole('button')).toHaveCount(0);
    await expect(page.locator('#storage-badge')).toHaveText(/SQLite ⛔/);
    // The detailed warning banner can be dismissed; the degraded banner stays.
    await page.getByRole('button', { name: /Dismiss the storage warning/ }).click();
    await page.reload({ waitUntil: 'networkidle' });
    await expect(alert).toBeVisible();
  });
});

test.describe('dashboard with an admin key configured @release', () => {
  test.describe.configure({ mode: 'serial' });
  let cap: any;
  let srv: any = null;
  let root = '';
  // A throwaway key for this sandbox only, generated per run.
  const key = `test-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;

  test.beforeAll(async () => {
    test.setTimeout(120_000);
    cap = await loadCapture();
    const o = cap.parseArgs(['--backend', 'sqlite', '--port', '4212']);
    o.adminKey = key;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-adminkey-'));
    o.sandbox = path.join(root, 'sandbox');
    cap.prepareSandbox(o.sandbox);
    srv = await cap.startServer(o, o.sandbox);
    await cap.seed(srv.base, 'sqlite');
  });

  test.afterAll(async () => {
    if (cap) await cap.stopServer(srv);
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows may hold a handle briefly */ }
  });

  test('Feedback lists entries after the admin key is entered (#867 item 7)', async ({ page }) => {
    const unauthorized: string[] = [];
    page.on('response', (r) => { if (r.url().includes('/api/admin/feedback') && r.status() === 401) unauthorized.push(r.url()); });
    await page.goto(`${srv.base}/admin`, { waitUntil: 'domcontentloaded' });
    // The Overview's first keyless request already prompts for the key.
    const input = page.locator('.auth-overlay .auth-key-input');
    await expect(input).toBeVisible({ timeout: 15_000 });
    await input.fill(key);
    await input.press('Enter');
    await expect(page.locator('.auth-overlay')).toBeHidden();
    unauthorized.length = 0; // keyless polls before the key was entered (nav badges) are expected
    await page.click('.nav-btn[data-section="feedback"]');
    await expect(page.locator('.feedback-row')).toHaveCount(3, { timeout: 15_000 });
    expect(unauthorized).toEqual([]); // once the key is known, no feedback call goes out without it
  });
});
