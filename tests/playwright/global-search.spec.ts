import { test, expect, Page } from '@playwright/test';

/**
 * Dashboard global search e2e tests.
 * Validates: literal search, regex search, error handling, result display.
 * Requires a running dashboard server at baseURL (default http://127.0.0.1:8787).
 * Tests skip gracefully if the server is not reachable.
 * Fixes: https://github.com/jagilber-org/index-server/issues/6
 */

const TEST_ID = `e2e-search-test-${Date.now()}`;

async function tryConnect(page: Page): Promise<boolean> {
  try {
    const resp = await page.goto('/admin', { timeout: 5000 });
    if (!resp || resp.status() >= 400) return false;
    await page.waitForSelector('body', { timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

async function apiRequest(page: Page, method: string, urlPath: string, body?: object): Promise<{ status: number; json: unknown }> {
  const baseURL = page.url().replace(/\/admin.*$/, '');
  const resp = await page.request.fetch(`${baseURL}${urlPath}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Index-Server': '1' },
    data: body ? JSON.stringify(body) : undefined,
  });
  let json: unknown = null;
  try { json = await resp.json(); } catch { /* non-JSON response */ }
  return { status: resp.status(), json };
}

async function navigateToInstructions(page: Page) {
  await page.goto('/admin');
  await page.waitForSelector('.admin-root, body', { timeout: 8000 });
  await page.click('.nav-btn[data-section="instructions"]');
  await page.waitForSelector('#instructions-list', { timeout: 10000 });
  await page.waitForFunction(() => {
    const list = document.getElementById('instructions-list');
    if (!list) return false;
    if (list.querySelector('.instruction-item')) return true;
    const dbg = document.getElementById('admin-debug');
    return !!dbg && /"stage"\s*:\s*"loadInstructions"/.test(dbg.textContent || '');
  }, { timeout: 12000 });
}

test.describe('Dashboard Global Search @baseline', () => {

  test.beforeEach(async ({ page }) => {
    const reachable = await tryConnect(page);
    test.skip(!reachable, 'Dashboard server not reachable -- skipping global search tests');
  });

  test.afterEach(async ({ page }) => {
    try { await apiRequest(page, 'DELETE', `/api/instructions/${TEST_ID}`); } catch { /* cleanup */ }
  });

  test('global literal search finds a body phrase with and without quotes', async ({ page }) => {
    // Create a test instruction with a unique keyword
    const phrase = 'unique search marker xyzzy';
    const created = await apiRequest(page, 'POST', '/api/instructions', {
      name: TEST_ID,
      content: { id: TEST_ID, title: 'Playwright Search Validation', body: `${phrase} for global search test`, priority: 50, categories: ['test-search'], schemaVersion: '4' },
    });
    expect(created.status).toBe(200);

    await navigateToInstructions(page);

    const searchInput = page.locator('#instruction-global-search');
    const resultsEl = page.locator('#instruction-global-results');
    for (const query of [phrase, `"${phrase}"`]) {
      await searchInput.fill(query);
      await page.click('#instruction-global-search-btn');
      await expect(resultsEl.locator('.instruction-global-result')).toHaveCount(1);
      await expect(resultsEl).toContainText(TEST_ID);
      await expect(resultsEl.locator('mark')).toHaveText(phrase);
    }
  });

  test('global keyword search does not return error', async ({ page }) => {
    await navigateToInstructions(page);

    // Search for a common term that should not fail
    const searchInput = page.locator('#instruction-global-search');
    await searchInput.fill('instruction');
    await page.click('#instruction-global-search-btn');

    // Wait for response
    await page.waitForFunction(() => {
      const el = document.getElementById('instruction-global-results');
      return el && !el.textContent!.includes('Searching');
    }, { timeout: 10000 });

    const resultsEl = page.locator('#instruction-global-results');
    const text = await resultsEl.textContent();

    // Should NOT contain error messages
    expect(text).not.toContain('Global search error');
    expect(text).not.toContain('Search failed');
  });

  test('global regex search finds and highlights body-only matches', async ({ page }) => {
    await apiRequest(page, 'POST', '/api/instructions', {
      name: TEST_ID,
      content: { id: TEST_ID, title: 'Regex Search Target', body: 'regex-marker-abc123', priority: 50, categories: ['test-regex'], schemaVersion: '4' },
    });

    await navigateToInstructions(page);

    // Enable regex mode
    const regexToggle = page.locator('#instruction-global-regex-toggle');
    await regexToggle.check();

    // Search with regex pattern
    const searchInput = page.locator('#instruction-global-search');
    await searchInput.fill('regex-marker-abc\\d+');
    await page.click('#instruction-global-search-btn');

    // Wait for results
    await page.waitForFunction(() => {
      const el = document.getElementById('instruction-global-results');
      return el && !el.textContent!.includes('Searching');
    }, { timeout: 10000 });

    const resultsEl = page.locator('#instruction-global-results');
    await expect(resultsEl).toContainText('[regex]');
    await expect(resultsEl).toContainText(TEST_ID);
    await expect(resultsEl.locator('mark')).toHaveText('regex-marker-abc123');
  });

  test('global search Enter key triggers search', async ({ page }) => {
    await navigateToInstructions(page);

    const searchInput = page.locator('#instruction-global-search');
    await searchInput.fill('instruction');
    await searchInput.press('Enter');

    // Wait for response (should not error)
    await page.waitForFunction(() => {
      const el = document.getElementById('instruction-global-results');
      return el && !el.textContent!.includes('Searching');
    }, { timeout: 10000 });

    const text = await page.locator('#instruction-global-results').textContent();
    expect(text).not.toContain('Global search error');
  });

  test('global search with short query shows validation message', async ({ page }) => {
    await navigateToInstructions(page);

    const searchInput = page.locator('#instruction-global-search');
    await searchInput.fill('a');
    await page.click('#instruction-global-search-btn');

    await page.waitForTimeout(500);
    const text = await page.locator('#instruction-global-results').textContent();
    expect(text).toContain('2+ chars');
  });

  test('instructions_search API endpoint returns valid response', async ({ page }) => {
    // Direct API test to verify the endpoint URL is correct
    await page.goto('/admin');
    const resp = await apiRequest(page, 'GET', '/api/instructions_search?q=instruction');
    expect(resp.status).toBe(200);
    const data = resp.json as { success?: boolean; results?: unknown[] };
    expect(data.success).toBe(true);
    expect(Array.isArray(data.results)).toBe(true);
  });
});
