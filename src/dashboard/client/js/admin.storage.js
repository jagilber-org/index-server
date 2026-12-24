// admin.storage.js — the header's storage status (#867 round 4).
//
// One badge says which backend serves the catalog (SQLite or JSON), with the
// reason it was chosen as its tooltip. When /api/status reports
// paths.storageBackendWarning (for example, entries that exist but are not
// shown), the badge is marked and the full text appears in a banner under the
// header. Dismiss hides that banner for this browser session; a different
// warning shows again. Text from the server is set with textContent only.
(function(window){
  'use strict';

  const DISMISS_KEY = 'index-server.storageWarningDismissed';

  function dismissed(text) {
    try { return window.sessionStorage.getItem(DISMISS_KEY) === text; } catch { return false; }
  }

  function render(p) {
    p = p || {};
    const badge = document.getElementById('storage-badge');
    const banner = document.getElementById('storage-warning-banner');
    const isSqlite = p.storageBackend === 'sqlite';
    const warning = typeof p.storageBackendWarning === 'string' ? p.storageBackendWarning.trim() : '';
    const unusable = typeof p.storageBackendUnusable === 'string' ? p.storageBackendUnusable.trim() : '';
    const note = typeof p.storageNote === 'string' ? p.storageNote.trim() : '';
    if (badge && p.storageBackend) {
      badge.textContent = (isSqlite ? '🗄️ SQLite' : '📄 JSON') + (unusable ? ' ⛔' : warning ? ' ⚠' : '');
      badge.title = [p.storageBackendReason, unusable, warning, note].filter(Boolean).join('\n');
      badge.setAttribute('aria-label', 'Storage backend: ' + (isSqlite ? 'SQLite' : 'JSON')
        + (unusable ? ' (the database cannot be used; writes are refused)' : '') + (warning ? ' (storage warning)' : ''));
      badge.classList.toggle('storage-unusable', !!unusable);
      badge.classList.toggle('storage-sqlite', isSqlite);
      badge.classList.toggle('storage-json', !isSqlite);
      badge.classList.toggle('storage-warn', !!warning);
      badge.hidden = false;
    }
    // Degraded: the catalog's database cannot be used. Shown while it lasts; no Dismiss.
    const alertEl = document.getElementById('storage-unusable-banner');
    if (alertEl) {
      const t = alertEl.querySelector('[data-storage-unusable-text]');
      if (t) t.textContent = unusable;
      alertEl.hidden = !unusable;
    }
    // Plain information (another catalog on this machine, ...): quiet, not a warning.
    const noteEl = document.getElementById('storage-note');
    if (noteEl) { noteEl.textContent = note ? 'ℹ ' + note : ''; noteEl.hidden = !note; }
    if (!banner) return;
    const textEl = banner.querySelector('[data-storage-warning-text]');
    if (textEl) textEl.textContent = warning;
    banner.hidden = !warning || dismissed(warning);
    const btn = banner.querySelector('[data-storage-warning-dismiss]');
    if (btn && !btn.dataset.wired) {
      btn.dataset.wired = '1';
      btn.addEventListener('click', function () {
        const current = textEl ? textEl.textContent : '';
        try { window.sessionStorage.setItem(DISMISS_KEY, current); } catch { /* storage off: hide for this page only */ }
        banner.hidden = true;
      });
    }
  }

  window.adminStorage = { render: render };
  // The header's /api/status fetch may have answered before this script ran.
  if (window.__storageStatus) render(window.__storageStatus);
})(window);
