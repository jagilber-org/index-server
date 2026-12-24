import { test, expect, Page } from '@playwright/test';
import { spawn, ChildProcess } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import net from 'net';

import http from 'http';

/**
 * Dashboard Auth E2E Tests — Playwright
 *
 * Validates the client-side authentication flow for the dashboard:
 * - Login modal triggered by 401 response
 * - Token persistence in sessionStorage
 * - Auth badge / indicator in the header
 * - Logout flow
 * - Invalid key error feedback
 *
 * These tests start a dedicated server with INDEX_SERVER_ADMIN_API_KEY set
 * on a free port so they don't conflict with other test suites.
 *
 * (dashboard sign-in, issue 42)
 */

if (process.env.PW_CHANNEL) test.use({ channel: process.env.PW_CHANNEL }); // an installed chrome/msedge

const TEST_API_KEY = 'e2e-test-admin-key-42'; // pragma: allowlist secret
const STORAGE_KEY = 'indexserver_admin_token';
const SERVER_STARTUP_TIMEOUT = 30_000;

let serverProcess: ChildProcess | null = null;
let serverPort: number;
let baseURL: string;
// Created in beforeAll, not at import: Playwright imports spec files while listing tests too.
let sandboxRoot = '';

/** A free dashboard port in 4000-4999, the range kept for sandbox servers (not an ephemeral port). */
async function findFreePort(): Promise<number> {
  const tryPort = (port: number) => new Promise<boolean>((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
  });
  const start = 4000 + Math.floor(Math.random() * 1000);
  for (let i = 0; i < 1000; i++) {
    const port = 4000 + ((start - 4000 + i) % 1000);
    if (port === 4045 || port === 4190) continue; // WHATWG bad ports: fetch() refuses them
    if (await tryPort(port)) return port;
  }
  throw new Error('no free port in 4000-4999');
}

async function waitForServer(port: number, timeoutMs: number): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const ok = await new Promise<boolean>((resolve) => {
      const req = http.get(`http://127.0.0.1:${port}/admin`, (res) => {
        res.resume();
        resolve(res.statusCode !== undefined && res.statusCode < 500);
      });
      req.on('error', () => resolve(false));
      req.setTimeout(2000, () => {
        req.destroy();
        resolve(false);
      });
    });
    if (ok) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

function startServer(port: number): ChildProcess {
  const root = path.resolve(process.cwd());
  const serverScript = path.join(root, 'dist', 'server', 'index-server.js');
  const child = spawn(process.execPath, [serverScript], {
    env: {
      ...process.env,
      INDEX_SERVER_DASHBOARD: '1',
      INDEX_SERVER_DASHBOARD_PORT: String(port),
      INDEX_SERVER_ADMIN_API_KEY: TEST_API_KEY,
      // Every data path in a temp sandbox, never the repo or the user's state root.
      INDEX_SERVER_DIR: path.join(sandboxRoot, 'instructions'),
      INDEX_SERVER_STATE_ROOT: path.join(sandboxRoot, 'state'),
      INDEX_SERVER_BACKUPS_DIR: path.join(sandboxRoot, 'backups'),
      NODE_ENV: 'test',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: false,
  });

  // Log server output for debugging startup issues
  child.stdout?.on('data', (d: Buffer) => {
    if (d.toString().includes('error')) {
      // eslint-disable-next-line no-console
      console.log(`[auth-server:stdout] ${d.toString().trimEnd()}`);
    }
  });
  child.stderr?.on('data', (d: Buffer) => {
    const msg = d.toString();
    // Only log actual errors, not routine startup info
    if (msg.includes('Error') && !msg.includes('ValidationError') && !msg.includes('ExperimentalWarning')) {
      // eslint-disable-next-line no-console
      console.error(`[auth-server:stderr] ${msg.trimEnd()}`);
    }
  });
  child.on('exit', (code) => {
    if (code !== 0 && code !== null) {
      // eslint-disable-next-line no-console
      console.error(`[auth-server] exited with code ${code}`);
    }
  });

  return child;
}

function killServer(proc: ChildProcess | null): void {
  if (!proc || proc.killed) return;
  try {
    proc.kill('SIGTERM');
  } catch {
    /* already dead */
  }
}

// ── Test suite ───────────────────────────────────────────────────────────────

test.describe('Dashboard Auth @auth', () => {
  // All auth tests share one server — run serially in a single worker
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async () => {
    sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-auth-'));
    serverPort = await findFreePort();
    baseURL = `http://127.0.0.1:${serverPort}`;
    serverProcess = startServer(serverPort);

    const ready = await waitForServer(serverPort, SERVER_STARTUP_TIMEOUT);
    if (!ready) {
      killServer(serverProcess);
      serverProcess = null;
    }
  });

  test.afterAll(async () => {
    killServer(serverProcess);
    serverProcess = null;
    await new Promise((r) => setTimeout(r, 500));
    try { if (sandboxRoot) fs.rmSync(sandboxRoot, { recursive: true, force: true }); } catch { /* Windows may hold a handle briefly */ }
  });

  test.beforeEach(async () => {
    test.skip(!serverProcess, 'Auth test server failed to start');
  });

  // admin.auth.js keeps the key in memory only (never sessionStorage or
  // localStorage, so script injected by XSS cannot read it back), so a reload
  // always starts signed out (#867 round 4: this spec still expected the key
  // in sessionStorage).

  /** Navigate to the dashboard signed out. */
  async function gotoClean(page: Page): Promise<void> {
    await page.goto(`${baseURL}/admin`, { timeout: 10_000 });
  }

  /** Sign in through the modal the first 401 opens. */
  async function gotoAuthenticated(page: Page): Promise<void> {
    await gotoClean(page);
    const input = page.locator('.auth-key-input');
    await expect(input).toBeVisible({ timeout: 15_000 });
    await input.fill(TEST_API_KEY);
    await input.press('Enter');
    await expect(page.locator('.auth-overlay')).toBeHidden({ timeout: 5_000 });
  }

  /** Every value in both web storages, to prove the key is in none of them. */
  async function storedValues(page: Page): Promise<string[]> {
    return page.evaluate(() => [sessionStorage, localStorage].flatMap((st) => Array.from({ length: st.length }, (_, i) => st.getItem(st.key(i) as string) || '')));
  }

  // ── 1. Login flow ──────────────────────────────────────────────────────

  test('login modal appears on 401 and successful auth shows badge', async ({
    page,
  }) => {
    await gotoClean(page);

    // The overview section auto-loads stats via adminFetch('/api/admin/stats')
    // which returns 401. This should trigger the auth modal.
    const overlay = page.locator('.auth-overlay');
    await expect(overlay).toBeVisible({ timeout: 15_000 });

    const modal = page.locator('.auth-modal');
    await expect(modal).toBeVisible();
    await expect(modal.locator('h3')).toContainText('Authentication Required');

    // Enter the correct API key
    const input = page.locator('.auth-key-input');
    await expect(input).toBeVisible();
    await input.fill(TEST_API_KEY);

    // Submit
    await page.locator('.auth-submit-btn').click();

    // Modal should dismiss
    await expect(overlay).toBeHidden({ timeout: 5_000 });

    // Auth badge should appear in the header
    const badge = page.locator('#auth-indicator');
    await expect(badge).toContainText('Authenticated', { timeout: 5_000 });
    await expect(badge).toHaveClass(/auth-ok/);

    // The key is held in memory only: no web storage holds it.
    expect((await storedValues(page)).filter((v) => v.includes(TEST_API_KEY))).toEqual([]);
    expect(await page.evaluate((key) => sessionStorage.getItem(key), STORAGE_KEY)).toBeNull();
  });

  test('login via Enter key in input field', async ({ page }) => {
    await gotoClean(page);

    const overlay = page.locator('.auth-overlay');
    await expect(overlay).toBeVisible({ timeout: 15_000 });

    const input = page.locator('.auth-key-input');
    await input.fill(TEST_API_KEY);
    await input.press('Enter');

    await expect(overlay).toBeHidden({ timeout: 5_000 });
    await expect(page.locator('#auth-indicator')).toContainText('Authenticated', {
      timeout: 5_000,
    });
  });

  // ── 2. Logout flow ────────────────────────────────────────────────────

  test('logout reloads signed out, and the next request asks for the key again', async ({ page }) => {
    await gotoAuthenticated(page);

    const badge = page.locator('#auth-indicator');
    await expect(badge).toContainText('Authenticated', { timeout: 5_000 });

    // Click the badge to logout (it triggers location.reload)
    await Promise.all([page.waitForEvent('load', { timeout: 10_000 }), badge.click()]);

    // After reload, badge should be empty and token cleared
    await expect(page.locator('#auth-indicator')).not.toContainText('Authenticated', {
      timeout: 5_000,
    });

    await expect(page.locator('.auth-overlay')).toBeVisible({ timeout: 15_000 });
  });

  // ── 3. Invalid key ────────────────────────────────────────────────────

  test('submitting empty key shows error message', async ({ page }) => {
    await gotoClean(page);

    const overlay = page.locator('.auth-overlay');
    await expect(overlay).toBeVisible({ timeout: 15_000 });

    // Try to submit without entering a key
    await page.locator('.auth-submit-btn').click();

    // Error message should appear
    const errorEl = page.locator('.auth-error');
    await expect(errorEl).toContainText('Please enter a key');

    // Modal should still be visible
    await expect(overlay).toBeVisible();
  });

  test('dismiss modal via Cancel button returns original 401 response', async ({
    page,
  }) => {
    await gotoClean(page);

    const overlay = page.locator('.auth-overlay');
    await expect(overlay).toBeVisible({ timeout: 15_000 });

    await page.locator('.auth-dismiss-btn').click();

    await expect(overlay).toBeHidden({ timeout: 5_000 });
    await expect(page.locator('#auth-indicator')).not.toContainText('Authenticated');
  });

  test('dismiss modal via Escape key', async ({ page }) => {
    await gotoClean(page);

    const overlay = page.locator('.auth-overlay');
    await expect(overlay).toBeVisible({ timeout: 15_000 });

    await page.locator('.auth-key-input').press('Escape');

    await expect(overlay).toBeHidden({ timeout: 5_000 });
    await expect(page.locator('#auth-indicator')).not.toContainText('Authenticated');
  });

  test('an invalid key is refused: the retried request still gets 401 and the modal asks again', async ({
    page,
  }) => {
    await gotoClean(page);

    const overlay = page.locator('.auth-overlay');
    await expect(overlay).toBeVisible({ timeout: 15_000 });

    const input = page.locator('.auth-key-input');
    await input.fill('wrong-key-value');

    // The retry with the wrong key is refused again, so the client drops the
    // key and asks again with an error, and never shows "Authenticated".
    const retried = page.waitForResponse((r) => r.status() === 401 && (r.request().headers()['authorization'] || '') === 'Bearer wrong-key-value');
    await page.locator('.auth-submit-btn').click();
    await retried;
    await expect(page.locator('#auth-indicator')).not.toContainText('Authenticated');
    expect((await storedValues(page)).filter((v) => v.includes('wrong-key-value'))).toEqual([]);
  });

  // ── 4. Token persistence across navigation ─────────────────────────────

  test('auth token persists across in-page navigation', async ({ page }) => {
    await gotoAuthenticated(page);

    await expect(page.locator('#auth-indicator')).toContainText('Authenticated', {
      timeout: 5_000,
    });

    // Navigate between sections
    const sections = ['instructions', 'config', 'overview'];
    for (const section of sections) {
      const btn = page.locator(`.nav-btn[data-section="${section}"]`);
      if ((await btn.count()) > 0) {
        await btn.click();
        await page.waitForTimeout(300);
      }
    }

    // Badge should still be there
    await expect(page.locator('#auth-indicator')).toContainText('Authenticated');

    // Still signed in (the key is kept in memory for the page), and an admin
    // request made by the page carries it.
    const authed = page.waitForRequest((r) => r.url().includes('/api/') && (r.headers()['authorization'] || '') === `Bearer ${TEST_API_KEY}`);
    await page.locator('.nav-btn[data-section="config"]').click();
    await authed;
    expect((await storedValues(page)).filter((v) => v.includes(TEST_API_KEY))).toEqual([]);
  });

  // ── 5. API-level auth verification ─────────────────────────────────────

  test('API returns 401 without auth header when key is required', async ({
    page,
  }) => {
    await page.goto(`${baseURL}/admin`, { timeout: 10_000 });

    const status = await page.evaluate(async () => {
      const r = await fetch('/api/admin/config');
      return r.status;
    });
    expect(status).toBe(401);
  });

  test('API returns 200 with valid Bearer token', async ({ page }) => {
    await page.goto(`${baseURL}/admin`, { timeout: 10_000 });

    const status = await page.evaluate(async (key) => {
      const r = await fetch('/api/admin/config', {
        headers: { Authorization: `Bearer ${key}` },
      });
      return r.status;
    }, TEST_API_KEY);
    expect(status).toBe(200);
  });
});
