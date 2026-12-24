import { test, expect, Page } from '@playwright/test';
import { startSandbox, Sandbox } from './sandbox';

/**
 * The Messaging panel in a real browser: compose, send, list, search, refresh,
 * channels. Rewritten for the current panel (#867 round 4): messages are
 * .msg-card, channels .msg-sidebar-item[data-channel], and the buttons carry
 * data-action. Runs on its own empty sandbox, so counts are exact.
 */

if (process.env.PW_CHANNEL) test.use({ channel: process.env.PW_CHANNEL });

test.describe('Messaging Dashboard @baseline', () => {
  test.describe.configure({ mode: 'serial' });
  let sb: Sandbox;

  test.beforeAll(async () => { test.setTimeout(120_000); sb = await startSandbox('sqlite', 4223, { seed: false }); });
  test.afterAll(async () => { if (sb) await sb.stop(); });

  const section = (page: Page) => page.locator('#messaging-section');
  const cards = (page: Page) => page.locator('#messaging-message-list .msg-card');

  async function openMessaging(page: Page) {
    await page.goto(`${sb.base}/admin`, { waitUntil: 'networkidle' });
    await page.click('.nav-btn[data-section="messaging"]');
    await expect(section(page)).toBeVisible();
  }

  async function send(page: Page, channel: string, body: string, sender = 'playwright') {
    await page.fill('#msg-compose-channel', channel);
    await page.fill('#msg-compose-sender', sender);
    await page.fill('#msg-compose-body', body);
    const posted = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/api/messages'));
    await section(page).locator('[data-action="send"]').click();
    expect((await posted).status()).toBeLessThan(300);
  }

  test('the panel shows its channel list, message list and compose form', async ({ page }) => {
    await openMessaging(page);
    for (const id of ['#messaging-channel-list', '#messaging-message-list', '#msg-compose-channel', '#msg-compose-sender', '#msg-compose-recipients', '#msg-compose-body']) {
      await expect(page.locator(id), id).toBeVisible();
    }
  });

  test('a sent message appears in the list with its sender', async ({ page }) => {
    await openMessaging(page);
    await send(page, 'e2e-test', 'Hello from Playwright E2E test');
    await expect(cards(page)).toHaveCount(1);
    await expect(cards(page).first()).toContainText('Hello from Playwright E2E test');
    await expect(cards(page).first().locator('.msg-card-sender')).toHaveText('playwright');
  });

  test('search narrows the list', async ({ page }) => {
    await openMessaging(page);
    await send(page, 'filter-test', 'alpha message');
    await send(page, 'filter-test', 'beta message');
    await expect(cards(page)).toHaveCount(3);
    await page.fill('#msg-search', 'alpha');
    await expect(cards(page)).toHaveCount(1);
    await expect(cards(page).first()).toContainText('alpha message');
  });

  test('Refresh reloads the messages', async ({ page }) => {
    await openMessaging(page);
    await sb.api('POST', '/api/messages', { channel: 'e2e-test', sender: 'api', recipients: ['*'], body: 'sent behind the page' });
    const reload = page.waitForResponse((r) => r.request().method() === 'GET' && r.url().includes('/api/messages'));
    await section(page).locator('[data-action="refresh"]').click();
    await reload;
    await expect(page.locator('#messaging-message-list')).toContainText('sent behind the page');
  });

  test('each channel is listed with its message count', async ({ page }) => {
    await openMessaging(page);
    const ch = (name: string) => page.locator(`#messaging-channel-list .msg-sidebar-item[data-channel="${name}"]`);
    await expect(ch('e2e-test').locator('.msg-sidebar-badge')).toHaveText('2');
    await expect(ch('filter-test').locator('.msg-sidebar-badge')).toHaveText('2');
    await ch('filter-test').click();
    await expect(cards(page)).toHaveCount(2);
  });
});
