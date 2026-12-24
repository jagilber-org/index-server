/**
 * @vitest-environment jsdom
 *
 * Epic #668 S10 — a read-only runtime must not look like an auth failure.
 *
 * Under INDEX_SERVER_MUTATION=0 the dashboard's /api gate (#673,
 * readOnlyMutationGate.ts) refuses writes with `403 { error: 'mutation_disabled' }`.
 * adminFetch prompted for an admin API key on every 401/403, so the page-load
 * `POST /api/admin/sessions` put a login modal over the whole dashboard of a
 * read-only server, including the revision history pane. A key cannot change
 * a read-only runtime, so that 403 is returned as-is. Genuine auth refusals
 * (401, and a 403 with any other error) still prompt.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const AUTH_JS = path.resolve(__dirname, '..', 'dashboard', 'client', 'js', 'admin.auth.js');

type W = Window & typeof globalThis & Record<string, any>;

function load(status: number, body: Record<string, unknown>) {
  const w = window as unknown as W;
  document.body.innerHTML = '<div class="admin-container"></div>';
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));
  w.fetch = fetchMock as unknown as typeof fetch;
  w.eval(fs.readFileSync(AUTH_JS, 'utf8'));
  return { w, fetchMock };
}

const modalShown = () => {
  const ov = document.querySelector('.auth-overlay') as HTMLElement | null;
  return !!ov && ov.style.display !== 'none';
};

async function settle() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

afterEach(() => {
  document.body.innerHTML = '';
  const w = window as unknown as W;
  delete w.adminAuth;
  vi.restoreAllMocks();
});

describe('adminFetch under a read-only runtime (#668 S10)', () => {
  it('returns a 403 mutation_disabled refusal without prompting for a key', async () => {
    const { w, fetchMock } = load(403, { success: false, error: 'mutation_disabled', message: 'read-only' });
    const res = await Promise.race([
      w.adminAuth.adminFetch('/api/admin/sessions', { method: 'POST' }),
      new Promise((r) => setTimeout(() => r('blocked on the login modal'), 2000)),
    ]);
    expect(modalShown()).toBe(false);
    expect(res).not.toBe('blocked on the login modal');
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe('mutation_disabled');
    expect(modalShown()).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1); // no retry
  });

  it('still prompts on a 403 that is an access refusal', async () => {
    const { w } = load(403, { error: 'Admin access restricted to localhost' });
    void w.adminAuth.adminFetch('/api/tools/index_dispatch', { method: 'POST' });
    await settle();
    expect(modalShown()).toBe(true);
  });

  it('still prompts on a 401', async () => {
    const { w } = load(401, { error: 'Admin API key required.' });
    void w.adminAuth.adminFetch('/api/tools/index_dispatch', { method: 'POST' });
    await settle();
    expect(modalShown()).toBe(true);
  });
});

describe('a wrong admin key is not shown as signed in (#867 round 4, found in Chrome)', () => {
  it('when the retry with the entered key is refused too, the key is dropped and the badge is cleared', async () => {
    const { w, fetchMock } = load(401, { error: 'unauthorized' });
    document.body.insertAdjacentHTML('afterbegin', '<span id="auth-indicator"></span>');
    const pending = w.adminAuth.adminFetch('/api/admin/config');
    await settle();
    (document.querySelector('.auth-key-input') as HTMLInputElement).value = 'wrong-key';
    (document.querySelector('.auth-submit-btn') as HTMLButtonElement).click();
    const res = await pending;
    expect(res.status).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(2); // the request, then one retry with the key
    expect(w.adminAuth.isAuthenticated()).toBe(false);
    expect(document.getElementById('auth-indicator')!.textContent).not.toMatch(/Authenticated/);
  });
});
