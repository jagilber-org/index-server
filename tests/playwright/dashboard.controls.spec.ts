/* eslint-disable @typescript-eslint/no-explicit-any */
import { test, expect, Page } from '@playwright/test';
import { startSandbox, Sandbox } from './sandbox';

/**
 * Dashboard controls in a real browser (TS-11), rewritten for the current page
 * (#867 round 4): navigation, the Instructions tree and its detail pane, the
 * Monitoring log tail, the Graph options, and the Overview cards. Runs against
 * its own seeded SQLite sandbox (graph tab on).
 */

if (process.env.PW_CHANNEL) test.use({ channel: process.env.PW_CHANNEL });

test.describe('Dashboard Control Functionality @baseline', () => {
  test.describe.configure({ mode: 'serial' });
  let sb: Sandbox;

  test.beforeAll(async () => { test.setTimeout(120_000); sb = await startSandbox('sqlite', 4222); });
  test.afterAll(async () => { if (sb) await sb.stop(); });

  async function goto(page: Page) {
    await page.goto(`${sb.base}/admin`, { waitUntil: 'networkidle' });
  }

  test('navigation buttons switch sections and mark the active one', async ({ page }) => {
    await goto(page);
    for (const sec of ['instructions', 'graph', 'monitoring', 'config', 'overview']) {
      const btn = page.locator(`.nav-btn[data-section="${sec}"]`);
      await btn.click();
      await expect(page.locator(`#${sec}-section`)).toBeVisible();
      await expect(btn).toHaveClass(/\bactive\b/);
    }
  });

  test('Instructions: Refresh reloads the tree, a leaf opens its detail pane, Edit opens the editor', async ({ page }) => {
    await goto(page);
    await page.click('.nav-btn[data-section="instructions"]');
    await page.evaluate(() => (window as any).setInstructionViewMode('tree'));
    const reload = page.waitForResponse((r) => /\/api\/instructions(\?|$)/.test(r.url()) && r.request().method() === 'GET');
    await page.locator('#instructions-section button', { hasText: 'Refresh' }).first().click();
    await reload;
    const leaf = page.locator('[data-tree-leaf]').first();
    const id = await leaf.getAttribute('data-tree-leaf');
    await leaf.click();
    await expect(page.locator('#instruction-detail-title')).toHaveText(id!);
    await page.click('#instruction-detail-edit-btn');
    await expect(page.locator('#instruction-editor')).toBeVisible();
  });

  test('Monitoring: the log tail starts and stops', async ({ page }) => {
    await goto(page);
    await page.click('.nav-btn[data-section="monitoring"]');
    const btn = page.locator('#log-tail-btn');
    await expect(btn).toHaveText(/Start Tail/);
    const urls: string[] = [];
    page.on('request', (r) => urls.push(r.url()));
    await btn.click();
    await expect(btn).toHaveText(/Stop Tail/);
    await expect.poll(() => urls.some((u) => u.includes('/api/logs/stream'))).toBe(true);
    await btn.click();
    await expect(btn).toHaveText(/Start Tail/);
  });

  test('Graph: the diagram renders and the Enrich / Categories / Usage options toggle', async ({ page }) => {
    await goto(page);
    await page.click('.nav-btn[data-section="graph"]');
    await expect(page.locator('#graph-mermaid-svg svg')).toBeVisible({ timeout: 30_000 });
    await page.locator('#graph-section summary', { hasText: 'Advanced Options' }).click(); // the options are collapsed by default
    for (const sel of ['#graph-enrich', '#graph-categories', '#graph-usage']) {
      const box = page.locator(sel);
      const before = await box.isChecked();
      await box.click();
      await expect(box).toBeChecked({ checked: !before });
      await box.click();
      await expect(box).toBeChecked({ checked: before });
    }
  });

  test('Overview: System Health and Performance cards are shown', async ({ page }) => {
    await goto(page);
    await expect(page.locator('#system-health')).toBeVisible();
    await expect(page.locator('#system-health')).not.toHaveText(/Loading system health/);
    await expect(page.locator('.admin-card .card-title', { hasText: 'Performance' }).first()).toBeVisible();
  });
});
