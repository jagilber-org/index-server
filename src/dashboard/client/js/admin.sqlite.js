/* global adminAuth */
/**
 * admin.sqlite.js — SQLite dashboard tab controller.
 *
 * Shows backend badge, DB stats, query console, maintenance,
 * backup/restore, WAL management, migration, grooming.
 * Only renders when INDEX_SERVER_STORAGE_BACKEND=sqlite.
 */

(function () {
  'use strict';

  // ── SQLite nav tab ───────────────────────────────────────────────────────
  // The header storage badge is drawn by admin.storage.js from /api/status
  // (#867 round 4); this only shows the SQLite tab when that backend is active.
  async function initSqliteTab(attempt) {
    attempt = attempt || 0;
    try {
      const res = await adminAuth.adminFetch('/api/sqlite/info');
      if (res.status === 429 && attempt < 3) {
        const delay = (parseInt(res.headers.get('retry-after'), 10) || 2) * 1000;
        setTimeout(function() { initSqliteTab(attempt + 1); }, delay);
        return;
      }
      if (!res.ok) return;
      const data = await res.json();
      const navBtn = document.getElementById('nav-sqlite');
      if (data.active && navBtn) navBtn.style.display = '';
    } catch { /* ignore — the tab stays hidden */ }
  }

  // ── Format helpers ──────────────────────────────────────────────────────
  function fmtBytes(bytes) {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
  }

  function esc(s) { const d = document.createElement('div'); d.textContent = s; return d.innerHTML; }

  /** The backup directory name from a snapshot path (…/backups/<name>/index.db) or a backup dir. */
  function backupNameOf(p) {
    const parts = String(p || '').split(/[\\/]+/).filter(Boolean);
    if (parts.length && /\.db$/i.test(parts[parts.length - 1])) parts.pop();
    return parts.length ? parts[parts.length - 1] : '';
  }

  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }

  // ── Load DB Info ────────────────────────────────────────────────────────
  async function loadSqliteInfo() {
    const infoEl = document.getElementById('sqlite-info');
    const tablesEl = document.getElementById('sqlite-tables');
    if (!infoEl) return;

    try {
      const res = await adminAuth.adminFetch('/api/sqlite/info');
      if (!res.ok) throw new Error('Failed to fetch');
      const data = await res.json();

      if (!data.active) {
        infoEl.classList.remove('loading');
        infoEl.innerHTML = '<div class="stat-row"><span class="stat-label">Status</span><span class="stat-value" style="color:#f59e0b">Inactive — JSON backend in use</span></div>';
        if (tablesEl) tablesEl.innerHTML = '<div style="color:var(--admin-text-dim)">N/A — SQLite not active</div>';
        return;
      }

      infoEl.classList.remove('loading'); // the placeholder dims the card (opacity .5)
      infoEl.innerHTML = `
        <div class="stat-row"><span class="stat-label">Backend</span><span class="stat-value">SQLite (node:sqlite)</span></div>
        <div class="stat-row"><span class="stat-label">Database Path</span><span class="stat-value" style="font-family:monospace;font-size:12px">${esc(data.dbPath)}</span></div>
        <div class="stat-row"><span class="stat-label">File Size</span><span class="stat-value">${fmtBytes(data.fileSize)}</span></div>
        <div class="stat-row"><span class="stat-label">WAL Size</span><span class="stat-value">${fmtBytes(data.walSize)}</span></div>
        <div class="stat-row"><span class="stat-label">SHM Size</span><span class="stat-value">${fmtBytes(data.shmSize || 0)}</span></div>
        <div class="stat-row"><span class="stat-label">Total Disk</span><span class="stat-value" style="font-weight:600">${fmtBytes(data.fileSize + (data.walSize || 0) + (data.shmSize || 0))}</span></div>
        <div class="stat-row"><span class="stat-label">WAL Enabled</span><span class="stat-value">${data.walEnabled ? '✅ Yes' : '❌ No'}</span></div>
        <div class="stat-row"><span class="stat-label">Journal Mode</span><span class="stat-value">${esc(String(data.pragmas?.journalMode ?? '—'))}</span></div>
        <div class="stat-row"><span class="stat-label">Page Size</span><span class="stat-value">${data.pragmas?.pageSize ?? '—'}</span></div>
        <div class="stat-row"><span class="stat-label">Page Count</span><span class="stat-value">${data.pragmas?.pageCount ?? '—'}</span></div>
        <div class="stat-row"><span class="stat-label">Freelist Pages</span><span class="stat-value">${data.pragmas?.freelistCount ?? '—'}</span></div>
      `;

      if (tablesEl && data.tableStats) {
        let html = '';
        for (const [table, count] of Object.entries(data.tableStats)) {
          html += `<div class="stat-row"><span class="stat-label">${esc(table)}</span><span class="stat-value">${count} rows</span></div>`;
        }
        tablesEl.innerHTML = html || '<div style="color:var(--admin-text-dim)">No tables found</div>';
      }
    } catch (err) {
      infoEl.innerHTML = '<div class="error-message">Failed to load SQLite info: ' + esc(err.message) + '</div>';
    }
  }

  // ── Maintenance Actions ─────────────────────────────────────────────────
  async function runMaintenance(action) {
    const resultEl = document.getElementById('sqlite-maintenance-result');
    if (resultEl) resultEl.innerHTML = '<span style="color:var(--admin-text-dim)">Running…</span>';

    try {
      const res = await adminAuth.adminFetch('/api/sqlite/' + action, { method: 'POST' });
      const data = await res.json();
      if (data.success) {
        let msg = data.message || 'Done';
        if (data.ok !== undefined) msg = data.ok ? '✅ Database integrity OK' : '⚠️ Issues found';
        if (data.sizeAfter !== undefined) msg += ' — DB size: ' + fmtBytes(data.sizeAfter);
        if (data.results && Array.isArray(data.results) && typeof data.results[0] === 'string') {
          msg += '<ul style="margin:6px 0 0 16px;font-size:12px">' + data.results.map(function(r) { return '<li>' + esc(r) + '</li>'; }).join('') + '</ul>';
        } else if (Array.isArray(data.results) && data.ok === undefined) {
          msg += '<pre style="margin-top:4px;font-size:12px;max-height:200px;overflow:auto">' + esc(JSON.stringify(data.results, null, 2)) + '</pre>';
        } else if (Array.isArray(data.results) && data.ok === false) {
          // integrity_check rows: one finding per line, as SQLite words them.
          msg += '<ul style="margin:6px 0 0 16px;font-size:12px">' + data.results.map(function(r) { return '<li>' + esc(r && typeof r === 'object' ? Object.values(r).join(' ') : String(r)) + '</li>'; }).join('') + '</ul>';
        }
        resultEl.innerHTML = '<span style="color:#22c55e">' + msg + '</span>';
      } else {
        resultEl.innerHTML = '<span style="color:#ef4444">Error: ' + esc(data.error) + '</span>';
      }
    } catch (err) {
      if (resultEl) resultEl.innerHTML = '<span style="color:#ef4444">Request failed: ' + esc(err.message) + '</span>';
    }
    loadSqliteInfo();
  }

  // ── Backup / Restore ────────────────────────────────────────────────────
  async function createBackup() {
    const resultEl = document.getElementById('sqlite-backup-result');
    if (resultEl) resultEl.innerHTML = '<span style="color:var(--admin-text-dim)">Creating backup…</span>';
    try {
      const res = await adminAuth.adminFetch('/api/sqlite/backup', { method: 'POST' });
      const data = await res.json();
      if (data.success) {
        const name = backupNameOf(data.backupDir);
        resultEl.innerHTML = '<span style="color:#22c55e">✅ ' + esc(data.message) + (name ? ': ' + esc(name) : '') + ' (' + fmtBytes(data.backupSize) + ')</span>';
      } else {
        resultEl.innerHTML = '<span style="color:#ef4444">Error: ' + esc(data.error) + '</span>';
      }
    } catch (err) {
      if (resultEl) resultEl.innerHTML = '<span style="color:#ef4444">' + esc(err.message) + '</span>';
    }
    loadBackupsList();
  }

  async function loadBackupsList() {
    const listEl = document.getElementById('sqlite-backups-list');
    if (!listEl) return;
    try {
      const res = await adminAuth.adminFetch('/api/sqlite/backups');
      const data = await res.json();
      if (!data.success || !data.backups || data.backups.length === 0) {
        listEl.innerHTML = '<div style="color:var(--admin-text-dim)">No backups found</div>';
        return;
      }
      let html = '<div style="display:flex;flex-direction:column;gap:6px">';
      for (const b of data.backups) {
        const date = new Date(b.created).toLocaleString();
        html += '<div style="display:flex;justify-content:space-between;align-items:center;padding:6px 8px;background:var(--admin-card-bg,#1e293b);border:1px solid var(--admin-border,#334155);border-radius:6px">';
        html += '<div><span style="font-family:monospace;font-size:12px">' + esc(b.name) + '</span>';
        html += '<span style="margin-left:8px;font-size:11px;color:var(--admin-text-dim)">' + esc(date) + ' · ' + fmtBytes(b.dbSize) + '</span></div>';
        html += '<button class="action-btn" style="font-size:11px;padding:2px 8px" data-sqlite-action="restore" data-backup-name="' + esc(b.name) + '">↩ Restore</button>';
        html += '</div>';
      }
      html += '</div>';
      listEl.innerHTML = html;
    } catch (err) {
      listEl.innerHTML = '<div style="color:#ef4444">' + esc(err.message) + '</div>';
    }
  }

  async function restoreBackup(backupName) {
    if (!confirm('Restore database from "' + backupName + '"?\n\nCurrent DB will be auto-backed up before restore.')) return;
    const resultEl = document.getElementById('sqlite-backup-result');
    if (resultEl) resultEl.innerHTML = '<span style="color:var(--admin-text-dim)">Restoring…</span>';
    try {
      const res = await adminAuth.adminFetch('/api/sqlite/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ backupName }),
      });
      const data = await res.json();
      if (data.success) {
        resultEl.innerHTML = '<span style="color:#22c55e">✅ ' + esc(data.message) + '</span>';
      } else {
        resultEl.innerHTML = '<span style="color:#ef4444">Error: ' + esc(data.error) + '</span>';
      }
    } catch (err) {
      if (resultEl) resultEl.innerHTML = '<span style="color:#ef4444">' + esc(err.message) + '</span>';
    }
    loadSqliteInfo();
    loadBackupsList();
  }

  // ── WAL Checkpoint ──────────────────────────────────────────────────────
  async function walCheckpoint() {
    const resultEl = document.getElementById('sqlite-backup-result');
    if (resultEl) resultEl.innerHTML = '<span style="color:var(--admin-text-dim)">Running WAL checkpoint…</span>';
    try {
      const res = await adminAuth.adminFetch('/api/sqlite/wal-checkpoint', { method: 'POST' });
      const data = await res.json();
      if (data.success) {
        resultEl.innerHTML = '<span style="color:#22c55e">✅ ' + esc(data.message) + ' — WAL: ' + fmtBytes(data.walSizeAfter) + '</span>';
      } else {
        resultEl.innerHTML = '<span style="color:#ef4444">Error: ' + esc(data.error) + '</span>';
      }
    } catch (err) {
      if (resultEl) resultEl.innerHTML = '<span style="color:#ef4444">' + esc(err.message) + '</span>';
    }
    loadSqliteInfo();
  }

  // ── Migration / Reset ───────────────────────────────────────────────────

  // Resolve instructions dir + SQLite path from the registry-driven
  // /api/admin/config surface so overlay-shadowed env values are respected
  // (see #354). Falls back to '?' so the UI can still render a label on error.
  async function getResolvedSqlitePaths() {
    try {
      const res = await adminAuth.adminFetch('/api/admin/config');
      if (!res.ok) throw new Error('config fetch failed: ' + res.status);
      const data = await res.json();
      const flags = Array.isArray(data.allFlags) ? data.allFlags : [];
      function read(name) {
        const f = flags.find(function (x) { return x && x.name === name; });
        if (!f) return null;
        if (f.parsed != null && f.parsed !== '') return String(f.parsed);
        if (f.value != null && f.value !== '') return String(f.value);
        return null;
      }
      return {
        instructionsDir: read('INDEX_SERVER_DIR') || '(default ./instructions)',
        sqlitePath: read('INDEX_SERVER_SQLITE_PATH') || '(default ./data/index.db)',
      };
    } catch (err) {
      return {
        instructionsDir: '?',
        sqlitePath: '?',
        error: err && err.message ? err.message : String(err),
      };
    }
  }

  function formatPathBlock(action, paths) {
    const isImport = action === 'migrate';
    const fromLabel = isImport ? '📥 Read from (JSON)' : '📥 Read from (SQLite)';
    const toLabel = isImport ? '📤 Wrote to (SQLite)' : '📤 Wrote to (JSON)';
    const fromPath = isImport ? paths.instructionsDir : paths.sqlitePath;
    const toPath = isImport ? paths.sqlitePath : paths.instructionsDir;
    return ''
      + '<div class="sqlite-migration-paths" style="margin-top:6px;padding:6px 8px;background:var(--admin-card-bg,#1e293b);'
      + 'border:1px solid var(--admin-border,#334155);border-radius:6px;font-size:12px">'
      + '<div><span style="color:var(--admin-text-dim,#94a3b8)">' + fromLabel + ':</span> '
      + '<span style="font-family:monospace">' + esc(fromPath) + '</span></div>'
      + '<div><span style="color:var(--admin-text-dim,#94a3b8)">' + toLabel + ':</span> '
      + '<span style="font-family:monospace">' + esc(toPath) + '</span></div>'
      + '</div>';
  }

  // Native confirm dialog that lists source + destination paths so the operator
  // sees exactly what will be read/written before the action runs (#354).
  async function confirmSqliteIo(action, paths) {
    const isImport = action === 'migrate';
    const verb = isImport ? 'Import JSON → SQLite' : 'Export SQLite → JSON';
    const fromPath = isImport ? paths.instructionsDir : paths.sqlitePath;
    const toPath = isImport ? paths.sqlitePath : paths.instructionsDir;
    const what = isImport
      ? 'Imports only into an EMPTY SQLite catalog (after Reset Database, or when INDEX_SERVER_SQLITE_MIGRATE_ON_START=0).\n'
        + 'If the catalog already holds entries, nothing is changed; use index_import to bring in chosen files.'
      : 'Writes <id>.json for every entry, overwriting files with the same id, and archived entries under .archive.\n'
        + 'If the folder holds an id the catalog does not have, nothing is written.';
    const msg = verb + '?\n\n'
      + 'Reads from: ' + fromPath + '\n'
      + 'Writes to:  ' + toPath + '\n\n'
      + what + '\n\n'
      + (paths.error ? '⚠️ Could not resolve paths from /api/admin/config: ' + paths.error + '\n\n' : '')
      + 'Continue?';
    return confirm(msg);
  }

  async function runMigration(action, paths) {
    const resultEl = document.getElementById('sqlite-migration-result');
    if (resultEl) resultEl.innerHTML = '<span style="color:var(--admin-text-dim)">Running…</span>';
    try {
      const res = await adminAuth.adminFetch('/api/sqlite/' + action, { method: 'POST' });
      const data = await res.json();
      if (res.status === 409) {
        // Refused before anything changed: say so, with the server's reason.
        const verb = action === 'migrate' ? 'Not imported' : action === 'export' ? 'Not exported' : 'Not done';
        resultEl.innerHTML = '<span class="text-warn">' + verb + ': ' + esc(data.error) + '</span>';
        loadSqliteInfo();
        return;
      }
      if (data.success) {
        let msg = '✅ ' + esc(data.message);
        if (action === 'migrate' && typeof data.migrated === 'number') {
          msg = '✅ Imported ' + plural(data.migrated, 'entry', 'entries')
            + ' (' + plural(data.archivedMigrated || 0, 'archived entry', 'archived entries') + ')';
          const skipped = Array.isArray(data.skipped) ? data.skipped.length : 0;
          if (skipped) msg += '; ' + plural(skipped, 'file', 'files') + ' skipped (not entries, or ignored by design)';
        }
        if (data.errors && data.errors.length > 0) {
          msg += '<br><span style="color:#f59e0b">⚠️ ' + data.errors.length + ' error(s):</span>';
          msg += '<pre style="font-size:11px;max-height:150px;overflow:auto">' + esc(JSON.stringify(data.errors, null, 2)) + '</pre>';
        }
        if (paths && (action === 'migrate' || action === 'export')) {
          msg += formatPathBlock(action, paths);
        }
        resultEl.innerHTML = '<span style="color:#22c55e">' + msg + '</span>';
      } else {
        resultEl.innerHTML = '<span style="color:#ef4444">Error: ' + esc(data.error) + '</span>';
      }
    } catch (err) {
      if (resultEl) resultEl.innerHTML = '<span style="color:#ef4444">' + esc(err.message) + '</span>';
    }
    loadSqliteInfo();
  }

  // Wrap import/export with a path-aware confirm modal so the operator sees the
  // resolved instructions dir + SQLite path before running (#354).
  async function runMigrationWithPathPrompt(action) {
    const paths = await getResolvedSqlitePaths();
    const ok = await confirmSqliteIo(action, paths);
    if (!ok) return;
    runMigration(action, paths);
  }

  const RESET_WORD = 'RESET';

  /** What a reset deletes, from /api/sqlite/info tableStats; kinds only when counts are unknown. */
  function resetLossLines(t) {
    if (!t || typeof t.instructions !== 'number') {
      return ['• all active entries and archived entries', '• all kept revisions (history)', '• all usage counters', '(the counts could not be read)'];
    }
    const n = function (k) { return typeof t[k] === 'number' ? t[k] : 0; };
    return [
      '• ' + plural(n('instructions'), 'active entry', 'active entries'),
      '• ' + plural(n('instructions_archive'), 'archived entry', 'archived entries'),
      '• ' + plural(n('instruction_revisions'), 'kept revision', 'kept revisions') + ' (history)',
      '• ' + plural(n('usage'), 'usage counter', 'usage counters'),
    ];
  }

  // Reset empties the catalog. The server snapshots it first (pre-reset-<time>),
  // so the confirmation names what goes, where, and how to bring it back, and
  // needs the word typed rather than an OK click.
  async function resetDatabase() {
    const resultEl = document.getElementById('sqlite-migration-result');
    let info = null;
    try {
      const r = await adminAuth.adminFetch('/api/sqlite/info');
      if (r.ok) info = await r.json();
    } catch { /* counts unknown: the message says so */ }
    const where = info && info.dbPath ? ' at ' + info.dbPath : '';
    const msg = '⚠️ RESET DATABASE?\n\n'
      + 'This empties the SQLite catalog' + where + '. It deletes:\n'
      + resetLossLines(info && info.tableStats).join('\n') + '\n\n'
      + 'A backup (pre-reset-<time>) is taken first. To undo, use ↩ Restore on it under Backup & Restore.\n'
      + 'Revision numbers are kept, so a re-added id never reuses one.\n\n'
      + 'Type ' + RESET_WORD + ' to confirm.';
    const typed = window.prompt(msg, '');
    if (typed === null) return;
    if (typed.trim() !== RESET_WORD) {
      if (resultEl) resultEl.innerHTML = '<span class="text-warn">Reset cancelled: you did not type ' + RESET_WORD + '. Nothing was changed.</span>';
      return;
    }
    if (resultEl) resultEl.innerHTML = '<span style="color:var(--admin-text-dim)">Resetting…</span>';
    try {
      const res = await adminAuth.adminFetch('/api/sqlite/reset', { method: 'POST' });
      const data = await res.json();
      if (data.success) {
        const name = backupNameOf(data.preResetSnapshot);
        resultEl.innerHTML = '<span class="status-ok">✅ Database reset. Backup taken first: <code>' + esc(name || '(unknown)')
          + '</code>. To undo, use ↩ Restore on it under Backup &amp; Restore.</span>';
      } else {
        resultEl.innerHTML = '<span class="text-danger">Not reset: ' + esc(data.error) + '</span>';
      }
    } catch (err) {
      if (resultEl) resultEl.innerHTML = '<span class="text-danger">Request failed: ' + esc(err.message) + '</span>';
    }
    loadSqliteInfo();
    loadBackupsList();
  }

  // ── Query Console ───────────────────────────────────────────────────────
  async function runQuery() {
    const input = document.getElementById('sqlite-query-input');
    const resultEl = document.getElementById('sqlite-query-result');
    const statusEl = document.getElementById('sqlite-query-status');
    if (!input || !resultEl) return;

    const sql = input.value.trim();
    if (!sql) { statusEl.textContent = 'Enter a query'; return; }

    statusEl.textContent = 'Running…';
    resultEl.innerHTML = '';

    try {
      const start = performance.now();
      const res = await adminAuth.adminFetch('/api/sqlite/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sql }),
      });
      const elapsed = (performance.now() - start).toFixed(0);
      const data = await res.json();

      if (!data.success) {
        statusEl.textContent = 'Error';
        resultEl.innerHTML = '<div style="color:#ef4444;font-family:monospace;font-size:13px">' + esc(data.error) + '</div>';
        return;
      }

      statusEl.textContent = data.rowCount + ' row' + (data.rowCount !== 1 ? 's' : '') + ' · ' + elapsed + 'ms';

      if (data.rowCount === 0) {
        resultEl.innerHTML = '<div style="color:var(--admin-text-dim)">No results</div>';
        return;
      }

      // Build HTML table
      let html = '<table class="sqlite-result-table"><thead><tr>';
      for (const col of data.columns) {
        html += '<th>' + esc(col) + '</th>';
      }
      html += '</tr></thead><tbody>';
      const maxRows = Math.min(data.rows.length, 500);
      for (let i = 0; i < maxRows; i++) {
        html += '<tr>';
        for (const col of data.columns) {
          const val = data.rows[i][col];
          const display = val === null ? '<span style="color:var(--admin-text-dim)">NULL</span>' : esc(String(val));
          html += '<td>' + display + '</td>';
        }
        html += '</tr>';
      }
      html += '</tbody></table>';
      if (data.rowCount > 500) {
        html += '<div style="margin-top:4px;font-size:12px;color:var(--admin-text-dim)">Showing 500 of ' + data.rowCount + ' rows</div>';
      }
      resultEl.innerHTML = html;
    } catch (err) {
      statusEl.textContent = 'Error';
      resultEl.innerHTML = '<div style="color:#ef4444">' + esc(err.message) + '</div>';
    }
  }

  // ── Event Delegation (CSP-safe) ─────────────────────────────────────────
  document.addEventListener('click', function (e) {
    const btn = e.target.closest('[data-sqlite-action]');
    if (!btn) return;
    const action = btn.getAttribute('data-sqlite-action');
    switch (action) {
      case 'vacuum': case 'optimize': case 'integrity': case 'analyze': case 'reindex': case 'groom':
        runMaintenance(action === 'integrity' ? 'integrity-check' : action);
        break;
      case 'run-query': runQuery(); break;
      case 'backup': createBackup(); break;
      case 'wal-checkpoint': walCheckpoint(); break;
      case 'restore': restoreBackup(btn.getAttribute('data-backup-name')); break;
      case 'migrate': runMigrationWithPathPrompt('migrate'); break;
      case 'export': runMigrationWithPathPrompt('export'); break;
      case 'reset': resetDatabase(); break;
    }
  });

  // Ctrl+Enter or Enter to run query (Enter only when not Shift+Enter for newline)
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') {
      const input = document.getElementById('sqlite-query-input');
      if (input && document.activeElement === input) {
        if (e.shiftKey) return; // Shift+Enter = newline
        e.preventDefault();
        runQuery();
      }
    }
  });

  // ── Section observer ────────────────────────────────────────────────────
  const observer = new MutationObserver(function () {
    const section = document.getElementById('sqlite-section');
    if (section && !section.classList.contains('hidden')) {
      loadSqliteInfo();
      loadBackupsList();
    }
  });

  function startObserver() {
    const section = document.getElementById('sqlite-section');
    if (section) {
      observer.observe(section, { attributes: true, attributeFilter: ['class'] });
    }
  }

  // ── Init ────────────────────────────────────────────────────────────────
  window.loadSqliteInfo = loadSqliteInfo;

  function init() {
    initSqliteTab();
    // #867: during start-up preparation /api/sqlite/info answers 503; show the tab once the catalog is ready.
    window.addEventListener('index-server:catalog-ready', function() { initSqliteTab(); });
    startObserver();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  // ── CSS for result table ────────────────────────────────────────────────
  const style = document.createElement('style');
  style.textContent = `
    .sqlite-result-table { width:100%; border-collapse:collapse; font-size:13px; font-family:monospace; }
    .sqlite-result-table th { text-align:left; padding:6px 10px; background:var(--admin-card-bg,#1e293b); color:var(--admin-accent,#60a5fa); font-weight:600; border-bottom:2px solid var(--admin-border,#334155); position:sticky; top:0; }
    .sqlite-result-table td { padding:4px 10px; border-bottom:1px solid var(--admin-border,#334155); color:var(--admin-text,#e2e8f0); max-width:400px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .sqlite-result-table tr:hover td { background:rgba(96,165,250,0.05); }
  `;
  document.head.appendChild(style);
})();
