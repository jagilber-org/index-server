/**
 * @vitest-environment jsdom
 *
 * Release review #867 round 4: the header showed the storage backend twice (a
 * "🗄️ SQLite" badge and a "Storage: SQLite" chip), and a storage warning (the
 * server's `paths.storageBackendWarning` from /api/status, e.g. entries that
 * exist but are not shown) only as "(check)" plus a tooltip. Now: one storage
 * badge, and the full warning in a visible banner that can be dismissed for the
 * session. Loads the real admin.storage.js against the header from admin.html.
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const CLIENT = path.resolve(__dirname, '..', 'dashboard', 'client');
const html = fs.readFileSync(path.join(CLIENT, 'admin.html'), 'utf8');
type W = Window & typeof globalThis & Record<string, any>;

const WARNING = 'The SQLite catalog holds 12 entries that are not shown: INDEX_SERVER_DIR points at a different folder than the one the database was imported from.';
const XSS = '<img src=x onerror="window.__xss=1">';

function mount(): W {
  const w = window as unknown as W;
  const start = html.indexOf('<div class="admin-header">');
  const end = html.indexOf('<!-- Row 3: navigation -->', start);
  const block = (id: string) => { const i = html.indexOf(`<div id="${id}"`); return i < 0 ? '' : html.slice(i, html.indexOf('</div>', i) + 6); };
  document.body.innerHTML = `${html.slice(start, end)}</div>${block('storage-unusable-banner')}${block('storage-warning-banner')}${block('storage-note')}`;
  w.eval(fs.readFileSync(path.join(CLIENT, 'js', 'admin.storage.js'), 'utf8'));
  return w;
}

const badge = () => document.getElementById('storage-badge') as HTMLElement;
const banner = () => document.getElementById('storage-warning-banner') as HTMLElement;
const visible = (el: HTMLElement | null) => !!el && !el.hidden && el.style.display !== 'none';

afterEach(() => { sessionStorage.clear(); document.body.innerHTML = ''; delete (window as any).__xss; });

describe('header storage status (#867 round 4)', () => {
  it('admin.html has one storage badge and no "Storage:" chip or "(check)" marker', () => {
    expect(html.match(/id="storage-badge"/g)).toHaveLength(1);
    expect(html).not.toContain('storage-backend-chip');
    expect(html).not.toContain('(check)');
    expect(html).toMatch(/<script defer src="js\/admin\.storage\.js"><\/script>/);
  });

  it('shows SQLite or JSON in the one badge, with the reason as its tooltip, and no banner without a warning', () => {
    const w = mount();
    w.adminStorage.render({ storageBackend: 'sqlite', storageBackendReason: 'new catalog: SQLite by default' });
    expect(visible(badge())).toBe(true);
    expect(badge().textContent).toMatch(/SQLite/);
    expect(badge().title).toContain('new catalog');
    expect(visible(banner())).toBe(false);
    w.adminStorage.render({ storageBackend: 'json', storageBackendReason: 'existing JSON catalog' });
    expect(badge().textContent).toMatch(/JSON/);
    expect(badge().textContent).not.toMatch(/SQLite/);
  });

  it('a warning shows its full text in a visible banner, and the badge says there is one', () => {
    const w = mount();
    w.adminStorage.render({ storageBackend: 'sqlite', storageBackendWarning: WARNING });
    expect(visible(banner())).toBe(true);
    expect(banner().textContent).toContain(WARNING);
    expect(banner().getAttribute('role')).toBe('status');
    expect(badge().textContent).toMatch(/⚠/);
    expect(badge().getAttribute('aria-label')).toMatch(/warning/i);
  });

  it('Dismiss hides it for the session; the same warning stays hidden, a different one shows again', () => {
    const w = mount();
    w.adminStorage.render({ storageBackend: 'sqlite', storageBackendWarning: WARNING });
    const dismiss = banner().querySelector('button') as HTMLButtonElement;
    expect(dismiss.getAttribute('aria-label')).toMatch(/dismiss/i);
    dismiss.click();
    expect(visible(banner())).toBe(false);
    w.adminStorage.render({ storageBackend: 'sqlite', storageBackendWarning: WARNING });
    expect(visible(banner())).toBe(false);
    expect(badge().textContent).toMatch(/⚠/); // still marked, so it can be found again
    w.adminStorage.render({ storageBackend: 'sqlite', storageBackendWarning: `${WARNING} (2)` });
    expect(visible(banner())).toBe(true);
  });

  it('the warning text is shown as text', () => {
    const w = mount();
    w.adminStorage.render({ storageBackend: 'json', storageBackendWarning: XSS });
    expect(banner().textContent).toContain(XSS);
    expect(banner().querySelector('img')).toBeNull();
    expect((window as any).__xss).toBeUndefined();
  });

  it('the SQLite tab no longer hides or rewrites the badge (one source: /api/status)', () => {
    const src = fs.readFileSync(path.join(CLIENT, 'js', 'admin.sqlite.js'), 'utf8');
    expect(src).not.toMatch(/getElementById\('storage-badge'\)/);
  });

  it('an unusable database is shown in a prominent banner that cannot be dismissed while it lasts', () => {
    const w = mount();
    const reason = 'database is locked by another process';
    w.adminStorage.render({ storageBackend: 'sqlite', storageBackendUnusable: reason });
    const alert = document.getElementById('storage-unusable-banner') as HTMLElement;
    expect(visible(alert)).toBe(true);
    expect(alert.getAttribute('role')).toBe('alert');
    expect(alert.textContent).toContain(reason);
    expect(alert.textContent).toMatch(/writes are refused/i);
    expect(alert.querySelector('button')).toBeNull(); // no Dismiss
    expect(badge().getAttribute('aria-label')).toMatch(/cannot be used/i);
    w.adminStorage.render({ storageBackend: 'sqlite' });
    expect(visible(alert)).toBe(false); // gone once the server no longer reports it
  });

  it('a note is shown quietly, in the normal text colour class, never as a warning', () => {
    const w = mount();
    const note = 'Another catalog on this machine holds 12 entries.';
    w.adminStorage.render({ storageBackend: 'sqlite', storageNote: note });
    const el = document.getElementById('storage-note') as HTMLElement;
    expect(visible(el)).toBe(true);
    expect(el.textContent).toContain(note);
    expect(el.className).not.toMatch(/warn|danger|alert/);
    expect(visible(banner())).toBe(false);
    expect(badge().textContent).not.toMatch(/⚠/);
  });

  it('renders a status that arrived before the script loaded (the header fetch can win the race)', () => {
    const w = window as unknown as W;
    w.__storageStatus = { storageBackend: 'sqlite', storageBackendWarning: WARNING };
    try {
      mount();
      expect(badge().textContent).toMatch(/SQLite ⚠/);
      expect(visible(banner())).toBe(true);
    } finally { delete w.__storageStatus; }
  });

  it('the header script hands the status over even when admin.storage.js is not loaded yet', () => {
    expect(html).toMatch(/window\.__storageStatus = p;/);
  });
});
