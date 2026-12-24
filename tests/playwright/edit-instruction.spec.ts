/* eslint-disable @typescript-eslint/no-explicit-any */
import { test, expect, Page } from '@playwright/test';
import { startSandbox, Sandbox } from './sandbox';

/**
 * Dashboard instruction editing in a real browser (TS-11), rewritten for the
 * current page (#867 round 4): the Instructions panel opens in tree view, where
 * an entry is edited from its detail pane; the flat view keeps per-row Edit and
 * Delete buttons. Each backend gets its own seeded sandbox server.
 *
 * Covers: the row buttons pass the entry id (not the click Event, the original
 * regression of jagilber-org/index-server#5), the editor opens with the entry,
 * a save persists through PUT on both backends, diagnostics, and Cancel.
 * The "What changed?" summary and history are covered in dashboard-panels.spec.ts.
 */

if (process.env.PW_CHANNEL) test.use({ channel: process.env.PW_CHANNEL });

for (const [backend, port] of [['sqlite', 4220], ['json', 4221]] as const) {
  test.describe(`Dashboard instruction editing (${backend}) @baseline`, () => {
    test.describe.configure({ mode: 'serial' });
    let sb: Sandbox;
    const id = `e2e-edit-${backend}`;

    test.beforeAll(async () => {
      test.setTimeout(120_000);
      sb = await startSandbox(backend, port, { seed: false });
    });
    test.afterAll(async () => { if (sb) await sb.stop(); });

    test.beforeEach(async () => {
      await sb.api('DELETE', `/api/instructions/${id}`).catch(() => {});
      await sb.api('POST', '/api/instructions', { name: id, content: { id, title: 'Edit Test', body: 'Original body', priority: 50, audience: 'all', requirement: 'recommended', categories: ['test'] } });
    });

    async function openInstructions(page: Page, mode: 'tree' | 'flat') {
      await page.goto(`${sb.base}/admin`, { waitUntil: 'networkidle' });
      await page.click('.nav-btn[data-section="instructions"]');
      await page.evaluate((m) => (window as any).setInstructionViewMode(m), mode);
      await page.fill('#instruction-filter', id);
    }

    test('tree view: the detail pane Edit opens the editor with the entry, id locked', async ({ page }) => {
      await openInstructions(page, 'tree');
      await page.locator(`[data-tree-leaf="${id}"]`).click();
      await page.click('#instruction-detail-edit-btn');
      await expect(page.locator('#instruction-editor')).toBeVisible();
      expect(JSON.parse(await page.locator('#instruction-content').inputValue())).toMatchObject({ id, title: 'Edit Test' });
      await expect(page.locator('#instruction-filename')).toHaveValue(id);
      await expect(page.locator('#instruction-filename')).toBeDisabled();
    });

    test('flat view: the row Edit and Delete act on that entry (the id, not the click event, reaches them)', async ({ page }) => {
      await openInstructions(page, 'flat');
      const row = page.locator(`.instruction-item[data-instruction="${id}"]`);
      await expect(row).toBeVisible();
      await row.locator('[data-instruction-action="edit"]').click();
      await expect(page.locator('#instruction-editor')).toBeVisible();
      await expect(page.locator('#instruction-filename')).toHaveValue(id);
      const asked: string[] = [];
      page.once('dialog', (d) => { asked.push(d.message()); d.dismiss(); });
      await row.locator('[data-instruction-action="delete"]').click();
      await expect.poll(() => asked.length).toBe(1);
      expect(asked[0]).toBe(`Delete instruction ${id}?`);
      expect((await sb.api('GET', `/api/instructions/${id}`)).content.id).toBe(id); // dismissed: still there
    });

    test('a body edit saved in the editor persists through PUT', async ({ page }) => {
      await openInstructions(page, 'tree');
      await page.evaluate((i) => (window as any).editInstruction(i), id);
      const ta = page.locator('#instruction-content');
      const json = JSON.parse(await ta.inputValue());
      json.body = `Updated body from Playwright (${backend})`;
      await ta.fill(JSON.stringify(json, null, 2));
      const put = page.waitForResponse((r) => r.request().method() === 'PUT' && r.url().endsWith(`/api/instructions/${id}`));
      await page.click('#instruction-save-btn');
      expect((await put).status()).toBe(200);
      const saved = (await sb.api('GET', `/api/instructions/${id}`)).content;
      expect(saved.body).toBe(`Updated body from Playwright (${backend})`);
      expect(saved.version).toBe('1.0.1'); // a body change bumps the patch version
    });

    test('diagnostics follow the JSON, and Cancel closes the editor', async ({ page }) => {
      await openInstructions(page, 'tree');
      await page.evaluate((i) => (window as any).editInstruction(i), id);
      const diag = page.locator('#instruction-diagnostics');
      await expect(diag).toContainText('Schema');
      await page.locator('#instruction-content').fill('{ invalid json }');
      await expect(diag).toContainText('Invalid JSON');
      await page.click('#instruction-cancel-btn');
      await expect(page.locator('#instruction-editor')).toBeHidden();
    });
  });
}
