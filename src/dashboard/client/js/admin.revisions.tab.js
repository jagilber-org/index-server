// admin.revisions.tab.js
// The Revisions tab (#842): catalog-wide view of revision history (Epic #668).
//
//  - Policy & health: revisionStatus (no id) and the `revisions` block of /api/metrics,
//    with a link to the revision settings in the Configuration panel.
//  - Retention preview: pruneRevisions { dryRun: true }. "Prune now" runs the same
//    policy pass the scheduled cleanup runs (pruneRevisions { dryRun: false }, no
//    overrides), only after a dry run, a typed confirmation, and only when the
//    server reports mutations enabled. Purge stays an admin tool action (design §11).
//  - Entries with history: GET /api/revisions/catalog, the one catalog-wide read no
//    index_dispatch action answers. Includes archived ids and removed ids whose
//    history is kept; "History" opens the shared per-entry panel (admin.revisions.js)
//    here, with its view, diff and CAS-guarded restore.
//  - Recent activity: the newest captures and lifecycle events from the same read.
//
// Revision metadata (ids, actors, summaries) is untrusted: textContent only, never
// innerHTML, and nothing from a response is written to the console.
(function(window){
  'use strict';

  const RECENT = 50;
  const RENDER_MAX = 500; // rows drawn at once; filter and sort still cover every id
  const CONFIRM_WORD = 'PRUNE';
  const STATUS_LABELS = { active: 'Active', archived: 'Archived', removed: 'Removed · history kept' };
  const EVENT_LABELS = {
    archived: 'Archived', restored: 'Restored from archive', removed: 'Removed',
    pruned: 'Pruned', 'recovered-aborted': 'Aborted write recovered',
  };
  const COLUMNS = [
    { key: 'id', label: 'Instruction' },
    { key: 'status', label: 'Status' },
    { key: 'revisions', label: 'Revisions', numeric: true },
    { key: 'bytes', label: 'Size', numeric: true },
    { key: 'newestCapturedAt', label: 'Last captured' },
    { key: 'lastMutationType', label: 'Last change' },
  ];

  const state = {
    seq: 0, busy: false, loaded: false,
    catalog: null, catalogError: null,
    status: null, statusError: null,
    metrics: null,
    mutationEnabled: null,
    filter: { text: '', status: 'all' },
    sort: { key: 'newestCapturedAt', dir: 'desc' },
    preview: null,      // pruneRevisions dry-run response
    previewBusy: false,
    confirmOpen: false, confirmText: '',
    notice: null,       // { kind, text }
    selected: null,     // { id, status }
  };

  // ── pure helpers (exported for unit rows) ─────────────────────────────

  /** Catalog rows matching the filter, sorted; ties keep id order. */
  function filterAndSort(items, filter, sort) {
    const text = String((filter && filter.text) || '').trim().toLowerCase();
    const status = (filter && filter.status) || 'all';
    const key = (sort && sort.key) || 'id';
    const dir = sort && sort.dir === 'asc' ? 1 : -1;
    const rows = (items || []).filter((it) => (status === 'all' || it.status === status) && (!text || String(it.id).toLowerCase().includes(text)));
    return rows.slice().sort((a, b) => {
      const x = a[key], y = b[key];
      if (x !== y) {
        if (x == null) return 1;   // empty values last, either direction
        if (y == null) return -1;
        return (x < y ? -1 : 1) * dir;
      }
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  }

  /** The next sort when a column header is activated: same column flips, a new one starts descending (ids ascending). */
  function nextSort(sort, key) {
    if (sort && sort.key === key) return { key, dir: sort.dir === 'asc' ? 'desc' : 'asc' };
    return { key, dir: key === 'id' ? 'asc' : 'desc' };
  }

  /** The policy pass the tab runs for "Prune now": the scheduler's own, with no keepLatest/before/purgeAll. */
  function pruneParams() {
    return { action: 'pruneRevisions', dryRun: false };
  }

  /** The notice for a real pruneRevisions response. */
  function pruneOutcome(resp) {
    const r = resp || {};
    if (r.error === 'mutation_blocked') return { kind: 'error', readOnly: r.reason === 'mutation_disabled', text: 'Not pruned: the server is read-only (INDEX_SERVER_MUTATION=0) or awaiting bootstrap confirmation.' };
    if (r.error) return { kind: 'error', text: `Not pruned: ${r.reason || r.error}` };
    if (r.dryRun !== false) return { kind: 'error', text: 'Not pruned: the server returned an unexpected response.' };
    const pruned = Array.isArray(r.pruned) ? r.pruned : [];
    if (!pruned.length) return { kind: 'info', text: 'Nothing was due for pruning; no revision was deleted.' };
    const verified = r.verified === false ? ' Verification FAILED: a pruned revision is still readable; see the server log.' : '';
    return { kind: r.verified === false ? 'error' : 'success', text: `Pruned revision ranges on ${pruned.length} entr${pruned.length === 1 ? 'y' : 'ies'}; ${Number(r.kept || 0).toLocaleString()} revisions kept.${verified}` };
  }

  function rangeText(range) {
    const [from, to] = Array.isArray(range) ? range : [];
    return from === to ? `r${from}` : `r${from}–r${to}`;
  }

  function eventLabel(kind) {
    return EVENT_LABELS[kind] || String(kind || 'event');
  }

  // ── DOM helpers (textContent only) ────────────────────────────────────

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const k of Object.keys(attrs)) {
        const v = attrs[k];
        if (v == null || v === false) continue;
        if (k === 'text') node.textContent = String(v);
        else if (k === 'className') node.className = v;
        else if (k === 'onClick') node.addEventListener('click', v);
        else node.setAttribute(k, v === true ? '' : String(v));
      }
    }
    (children || []).forEach((c) => { if (c != null) node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return node;
  }

  function button(label, attrs, onClick) {
    return el('button', Object.assign({ type: 'button', className: 'action-btn sm', text: label, onClick }, attrs || {}));
  }

  function fmtTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    return Number.isFinite(d.getTime()) ? d.toLocaleString() : String(iso);
  }

  function fmtBytes(n) {
    const f = window.adminUtils && window.adminUtils.formatBytes;
    return f ? f(Number(n) || 0) : `${Number(n) || 0} B`;
  }

  function fmtMs(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return '—';
    if (n % 86400000 === 0) return `${n / 86400000} d`;
    if (n % 3600000 === 0) return `${n / 3600000} h`;
    if (n % 60000 === 0) return `${n / 60000} min`;
    return `${n.toLocaleString()} ms`;
  }

  function metricRow(label, value, attrs) {
    return el('div', Object.assign({ className: 'metrics-row' }, attrs || {}), [
      el('span', { className: 'label', text: label }),
      el('span', { className: 'value', text: value }),
    ]);
  }

  function host(id) { return document.getElementById(id); }

  // ── server calls ──────────────────────────────────────────────────────

  function httpError(res) {
    return res.status === 401 ? 'admin key required'
      : res.status === 403 ? 'admin access is restricted to localhost'
      : res.status === 429 ? 'rate limited' : `HTTP ${res.status}`;
  }

  async function getJson(url) {
    const res = await window.adminAuth.adminFetch(url, { method: 'GET' });
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    if (!res.ok) throw new Error((data && data.reason) || httpError(res));
    return data || {};
  }

  async function dispatch(params) {
    const res = await window.adminAuth.adminFetch('/api/tools/index_dispatch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    });
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    if (!res.ok) throw new Error(httpError(res));
    return data || {};
  }

  async function load() {
    const token = ++state.seq;
    state.busy = true;
    renderAll();
    const [catalog, status, metrics, caps] = await Promise.allSettled([
      getJson(`/api/revisions/catalog?recent=${RECENT}`),
      dispatch({ action: 'revisionStatus' }),
      getJson('/api/metrics'),
      state.mutationEnabled === null ? dispatch({ action: 'capabilities' }) : Promise.resolve(undefined),
    ]);
    if (token !== state.seq) return;
    state.busy = false;
    state.loaded = true;
    state.catalog = catalog.status === 'fulfilled' ? catalog.value : null;
    state.catalogError = catalog.status === 'rejected' ? (catalog.reason && catalog.reason.message) || 'request failed' : null;
    const st = status.status === 'fulfilled' ? status.value : null;
    state.status = st && !st.error ? st : null;
    state.statusError = status.status === 'rejected' ? (status.reason && status.reason.message) || 'request failed'
      : st && st.error ? (st.reason || st.error) : null;
    state.metrics = metrics.status === 'fulfilled' && metrics.value && metrics.value.revisions ? metrics.value.revisions : null;
    if (caps.status === 'fulfilled' && caps.value !== undefined) state.mutationEnabled = !!(caps.value && caps.value.mutationEnabled === true);
    else if (caps.status === 'rejected') state.mutationEnabled = false;
    if (state.selected) {
      const row = (state.catalog && state.catalog.items || []).find((it) => it.id === state.selected.id);
      if (row) state.selected.status = row.status;
      const title = host('revtab-detail-title');
      if (row && title) title.textContent = historyTitle(state.selected.id, row.status);
    }
    renderAll();
  }

  async function runPreview() {
    if (state.previewBusy) return;
    state.previewBusy = true; state.confirmOpen = false; state.confirmText = ''; state.notice = null;
    renderRetention();
    try {
      const r = await dispatch({ action: 'pruneRevisions', dryRun: true });
      state.preview = r && !r.error ? r : null;
      if (!state.preview) state.notice = { kind: 'error', text: `Could not preview retention: ${(r && (r.reason || r.error)) || 'unexpected response'}` };
    } catch (err) {
      state.preview = null;
      state.notice = { kind: 'error', text: `Could not preview retention: ${err.message}` };
    }
    state.previewBusy = false;
    renderRetention();
  }

  async function runPrune() {
    if (state.previewBusy || state.confirmText.trim() !== CONFIRM_WORD || state.mutationEnabled !== true) return;
    state.previewBusy = true;
    renderRetention();
    let outcome;
    try { outcome = pruneOutcome(await dispatch(pruneParams())); } catch (err) { outcome = { kind: 'error', text: `Not pruned: ${err.message}` }; }
    if (outcome.readOnly) state.mutationEnabled = false;
    state.previewBusy = false; state.confirmOpen = false; state.confirmText = ''; state.preview = null;
    state.notice = outcome;
    await load();
  }

  // ── rendering ─────────────────────────────────────────────────────────

  function renderAll() {
    renderPolicy();
    renderRetention();
    renderEntries();
    renderRecent();
  }

  function renderPolicy() {
    const box = host('revtab-policy');
    if (!box) return;
    const st = state.status;
    const nodes = [];
    if (!st) {
      nodes.push(el('div', { className: 'revtab-hint', text: state.busy ? 'Loading…' : `Could not load revision status: ${state.statusError || 'no response'}` }));
      box.replaceChildren(...nodes);
      return;
    }
    nodes.push(el('div', { className: `revtab-capture ${st.captureEnabled ? 'is-on' : 'is-off'}`, 'data-revtab-capture': st.captureEnabled ? 'on' : 'off',
      text: st.captureEnabled ? 'Capture on: every content edit keeps the replaced version.' : 'Capture off (INDEX_SERVER_REVISION_HISTORY_ENABLED=0): history already kept is shown; new edits are not recorded.' }));
    const p = st.policy || {};
    const t = st.totals || {};
    const list = el('div', { className: 'metrics-list', 'data-revtab-policy': true }, [
      metricRow('Kept revisions', `${Number(t.revisions || 0).toLocaleString()} across ${Number(t.ids || 0).toLocaleString()} entr${t.ids === 1 ? 'y' : 'ies'} · ${fmtBytes(t.bytes)}`, { 'data-revtab-totals': true }),
      metricRow('Due for pruning', Number(st.pendingPrune || 0).toLocaleString(), { 'data-revtab-pending': true }),
      metricRow('Always kept', `newest ${p.maxPerEntry ?? '—'} per entry (hard cap ${p.hardCapPerEntry ?? '—'})`),
      metricRow('Older ones pruned after', p.retentionDays ? `${p.retentionDays} days` : '—'),
      metricRow('Cleanup every', fmtMs(p.cleanupIntervalMs)),
      metricRow('Last cleanup', st.lastCleanup ? `${fmtTime(st.lastCleanup.at)} · ${Number(st.lastCleanup.pruned || 0).toLocaleString()} pruned` : 'not run in this process', { 'data-revtab-cleanup': true }),
    ]);
    if (st.journal && (st.journal.pendingIntents || st.journal.quarantined)) {
      list.appendChild(metricRow('Journal', `${st.journal.pendingIntents} pending · ${st.journal.quarantined} quarantined`, { className: 'metrics-row emphasis', 'data-revtab-journal': true }));
    }
    if (st.integrity && st.integrity.lastRun) {
      const findings = Number(st.integrity.findings || 0);
      list.appendChild(metricRow('Last integrity check', `${fmtTime(st.integrity.lastRun)} · ${findings} finding${findings === 1 ? '' : 's'}`, findings ? { className: 'metrics-row emphasis revtab-warn' } : null));
    }
    nodes.push(list);
    const m = state.metrics;
    if (m) {
      const c = (o, k) => Number((o && o[k]) || 0).toLocaleString();
      nodes.push(el('div', { className: 'revtab-subtitle', text: 'Since server start' }));
      nodes.push(el('div', { className: 'metrics-list', 'data-revtab-metrics': true }, [
        metricRow('Captured', `${c(m.captured, 'count')} · ${fmtBytes(m.captured && m.captured.bytes)}`),
        metricRow('Restored', c(m.restored, 'count')),
        metricRow('Pruned / purged', `${c(m.pruned, 'count')} / ${c(m.purged, 'count')}`),
        metricRow('Capture failures', c(m.failed, 'count'), Number(m.failed && m.failed.count) > 0 ? { className: 'metrics-row emphasis revtab-warn', 'data-revtab-failed': true } : null),
        metricRow('Hard-capped', c(m.hardCapped, 'count')),
        metricRow('Cleanup runs', `${c(m.cleanup, 'runs')} (${c(m.cleanup, 'failed')} failed)`),
      ]));
    }
    nodes.push(el('div', { className: 'revtab-links' }, [
      button('⚙ Retention settings', { 'data-revtab-settings': true, title: 'INDEX_SERVER_REVISION_* in the Configuration panel (restart required)' }, openSettings),
      el('span', { className: 'revtab-hint', text: 'Changes take effect after a restart.' }),
    ]));
    box.replaceChildren(...nodes);
  }

  function renderRetention() {
    const box = host('revtab-retention');
    if (!box) return;
    const nodes = [];
    if (state.notice) nodes.push(el('div', { className: `rev-notice rev-notice-${state.notice.kind}`, role: state.notice.kind === 'error' ? 'alert' : 'status', 'data-revtab-notice': state.notice.kind }, [el('span', { text: state.notice.text })]));
    nodes.push(el('p', { className: 'revtab-hint', text: 'A dry run lists what the retention policy would delete now. It writes nothing.' }));
    nodes.push(el('div', { className: 'revtab-links' }, [
      button(state.previewBusy ? 'Working…' : '🔍 Preview retention (dry run)', { className: 'action-btn sm', disabled: state.previewBusy, 'data-revtab-preview': true }, runPreview),
    ]));
    const pv = state.preview;
    if (pv) {
      const rows = Array.isArray(pv.wouldPrune) ? pv.wouldPrune : [];
      if (!rows.length) {
        nodes.push(el('div', { className: 'revtab-hint', 'data-revtab-preview-empty': true, text: 'Nothing is due for pruning.' }));
      } else {
        const tb = el('tbody');
        for (const r of rows) tb.appendChild(el('tr', { 'data-revtab-would': r.id }, [el('td', { text: r.id }), el('td', { text: rangeText(r.revisions) })]));
        nodes.push(el('table', { className: 'revtab-table', 'data-revtab-preview-table': true }, [
          el('thead', null, [el('tr', null, [el('th', { text: 'Instruction' }), el('th', { text: 'Would delete' })])]), tb,
        ]));
        if (Array.isArray(pv.hardCapped) && pv.hardCapped.length) {
          nodes.push(el('div', { className: 'revtab-hint revtab-warn', text: `${pv.hardCapped.length} entr${pv.hardCapped.length === 1 ? 'y is' : 'ies are'} over the hard cap.` }));
        }
        if (state.mutationEnabled === true) nodes.push(renderPruneConfirm(rows));
        else if (state.mutationEnabled === false) nodes.push(el('div', { className: 'rev-readonly', 'data-revtab-readonly': true, text: 'Read-only server (INDEX_SERVER_MUTATION=0): pruning is unavailable here.' }));
      }
    }
    box.replaceChildren(...nodes);
  }

  function renderPruneConfirm(rows) {
    if (!state.confirmOpen) {
      return el('div', { className: 'revtab-links' }, [
        button('✂ Prune now…', { className: 'action-btn sm danger', 'data-revtab-prune': true }, () => { state.confirmOpen = true; state.confirmText = ''; renderRetention(); }),
      ]);
    }
    const input = el('input', { type: 'text', className: 'form-input revtab-confirm-input', 'aria-label': `Type ${CONFIRM_WORD} to confirm`, placeholder: CONFIRM_WORD, autocomplete: 'off', 'data-revtab-confirm-input': true });
    input.value = state.confirmText;
    const go = button(state.previewBusy ? 'Pruning…' : 'Delete these revisions', { className: 'action-btn sm danger', disabled: state.previewBusy || state.confirmText.trim() !== CONFIRM_WORD, 'data-revtab-prune-confirm': true }, runPrune);
    input.addEventListener('input', () => { state.confirmText = input.value; go.disabled = state.previewBusy || input.value.trim() !== CONFIRM_WORD; });
    return el('div', { className: 'rev-restore-form', 'data-revtab-confirm': true }, [
      el('p', { className: 'rev-restore-note', text: `This permanently deletes the old revisions listed above on ${rows.length} entr${rows.length === 1 ? 'y' : 'ies'}: the same pass the scheduled cleanup runs, applied now under the current policy. Current content is not touched. Type ${CONFIRM_WORD} to confirm.` }),
      input,
      el('div', { className: 'rev-restore-actions' }, [go, button('Cancel', { 'data-revtab-prune-cancel': true }, () => { state.confirmOpen = false; state.confirmText = ''; renderRetention(); })]),
    ]);
  }

  function renderEntries() {
    const box = host('revtab-entries');
    if (!box) return;
    const cat = state.catalog;
    if (!cat) {
      box.replaceChildren(el('div', { className: 'revtab-hint', text: state.busy ? 'Loading…' : `Could not load the revision catalog: ${state.catalogError || 'no response'}` }));
      return;
    }
    const items = Array.isArray(cat.items) ? cat.items : [];
    const counts = { all: items.length, active: 0, archived: 0, removed: 0 };
    for (const it of items) if (counts[it.status] != null) counts[it.status]++;
    const search = el('input', { type: 'search', className: 'form-input revtab-search', placeholder: 'Filter by instruction id…', 'aria-label': 'Filter by instruction id', 'data-revtab-filter': true });
    search.value = state.filter.text;
    search.addEventListener('input', () => { state.filter.text = search.value; renderEntryRows(); });
    const statusSel = el('select', { className: 'revtab-select', 'aria-label': 'Filter by status', 'data-revtab-status-filter': true },
      ['all', 'active', 'archived', 'removed'].map((s) => el('option', { value: s, selected: s === state.filter.status, text: `${s === 'all' ? 'All' : STATUS_LABELS[s]} (${counts[s]})` })));
    statusSel.addEventListener('change', () => { state.filter.status = statusSel.value; renderEntryRows(); });
    const reload = button(state.busy ? 'Loading…' : '🔄 Refresh', { disabled: state.busy, 'data-revtab-reload': true }, load);
    const head = el('tr', null, COLUMNS.map((c) => {
      const on = state.sort.key === c.key;
      const th = el('th', { scope: 'col', 'aria-sort': on ? (state.sort.dir === 'asc' ? 'ascending' : 'descending') : 'none', className: c.numeric ? 'num' : null });
      th.appendChild(el('button', { type: 'button', className: 'revtab-sort', 'data-revtab-sort': c.key, text: `${c.label}${on ? (state.sort.dir === 'asc' ? ' ▲' : ' ▼') : ''}`,
        onClick: () => { state.sort = nextSort(state.sort, c.key); renderEntries(); } }));
      return th;
    }).concat([el('th', { scope: 'col', text: '' })]));
    const table = el('table', { className: 'revtab-table', 'data-revtab-entries': true }, [el('thead', null, [head]), el('tbody', { id: 'revtab-entry-rows' })]);
    box.replaceChildren(
      el('div', { className: 'revtab-toolbar' }, [search, statusSel, reload]),
      items.length ? el('div', { className: 'revtab-table-wrap' }, [table]) : el('div', { className: 'revtab-hint', 'data-revtab-empty': true,
        text: cat.captureEnabled === false ? 'No revision history is kept, and capture is off.' : 'No revision history yet: the first content edit of an instruction keeps its previous version.' }),
      el('div', { className: 'revtab-hint', id: 'revtab-entry-count', 'aria-live': 'polite' }),
    );
    if (items.length) renderEntryRows();
  }

  function renderEntryRows() {
    const tbody = host('revtab-entry-rows');
    if (!tbody || !state.catalog) return;
    const items = Array.isArray(state.catalog.items) ? state.catalog.items : [];
    const rows = filterAndSort(items, state.filter, state.sort);
    tbody.replaceChildren(...rows.slice(0, RENDER_MAX).map((it) => el('tr', { 'data-revtab-entry': it.id, className: state.selected && state.selected.id === it.id ? 'is-selected' : null }, [
      el('td', { className: 'revtab-id', text: it.id }),
      el('td', null, [el('span', { className: `revtab-status revtab-status-${it.status}`, text: STATUS_LABELS[it.status] || String(it.status) })]),
      el('td', { className: 'num', text: Number(it.revisions || 0).toLocaleString() }),
      el('td', { className: 'num', text: fmtBytes(it.bytes) }),
      el('td', { text: fmtTime(it.newestCapturedAt) }),
      el('td', { text: [it.lastMutationType, it.lastEvent ? eventLabel(it.lastEvent.kind).toLowerCase() : null].filter(Boolean).join(' · ') || '—' }),
      el('td', { className: 'revtab-row-actions' }, [
        button('🕘 History', { 'data-revtab-open': it.id }, () => openHistory(it.id, it.status)),
        it.status === 'active' ? button('Open', { title: 'Open in the Instructions tab', 'data-revtab-goto': it.id }, () => gotoInstruction(it.id)) : null,
      ]),
    ])));
    const count = host('revtab-entry-count');
    if (!count) return;
    count.textContent = rows.length > RENDER_MAX
      ? `Showing the first ${RENDER_MAX} of ${rows.length.toLocaleString()} matching entries (${items.length.toLocaleString()} with history): filter or sort to narrow.`
      : rows.length === items.length ? `${items.length} entr${items.length === 1 ? 'y' : 'ies'} with history` : `${rows.length} of ${items.length} entries shown`;
  }

  function renderRecent() {
    const box = host('revtab-recent');
    if (!box) return;
    const cat = state.catalog;
    if (!cat) { box.replaceChildren(el('div', { className: 'revtab-hint', text: state.busy ? 'Loading…' : 'Unavailable.' })); return; }
    const recent = Array.isArray(cat.recent) ? cat.recent : [];
    if (!recent.length) { box.replaceChildren(el('div', { className: 'revtab-hint', text: 'No activity recorded.' })); return; }
    const ol = el('ol', { className: 'rev-timeline revtab-recent', 'aria-label': 'Recent revision activity, newest first' });
    for (const a of recent) {
      const isEvent = a.type === 'event';
      const idBtn = el('button', { type: 'button', className: 'revtab-link', 'data-revtab-recent-open': a.id, text: a.id, onClick: () => {
        const row = (cat.items || []).find((it) => it.id === a.id);
        openHistory(a.id, row ? row.status : 'removed');
      } });
      ol.appendChild(el('li', { className: `rev-row ${isEvent ? `rev-row-event rev-event-${a.kind}` : 'rev-row-revision'}`, 'data-revtab-activity': isEvent ? `event:${a.kind}` : `revision:${a.revision}` }, [
        el('span', { className: isEvent ? 'rev-badge rev-badge-event' : 'rev-badge', text: isEvent ? eventLabel(a.kind) : `r${a.revision}` }),
        el('div', { className: 'rev-row-main' }, [
          el('span', null, [idBtn]),
          el('span', { className: 'rev-meta', text: [fmtTime(a.ts), isEvent ? (a.revision != null ? `at r${a.revision}` : null) : a.mutationType, a.actor].filter(Boolean).join(' · ') }),
          !isEvent && a.summary ? el('span', { className: 'rev-summary-line', text: a.summary }) : null,
        ]),
      ]));
    }
    box.replaceChildren(ol);
  }

  // ── actions ───────────────────────────────────────────────────────────

  function openHistory(id, status) {
    const card = host('revtab-detail-card');
    const body = host('revtab-detail');
    const title = host('revtab-detail-title');
    if (!card || !body || !window.adminRevisions || typeof window.adminRevisions.open !== 'function') return;
    state.selected = { id, status };
    if (title) title.textContent = historyTitle(id, status);
    card.hidden = false;
    // A restore can bring a removed id back: reload so its row and status are current.
    window.adminRevisions.open(id, body, { includeArchived: status === 'archived', onChange: load });
    renderEntryRows();
    if (typeof card.scrollIntoView === 'function') { try { card.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch { /* jsdom */ } }
  }

  function historyTitle(id, status) {
    return `History · ${id}${status === 'removed' ? ' (removed, history kept)' : status === 'archived' ? ' (archived)' : ''}`;
  }

  function closeHistory() {
    const card = host('revtab-detail-card');
    if (card) card.hidden = true;
    if (window.adminRevisions && typeof window.adminRevisions.close === 'function') window.adminRevisions.close();
    state.selected = null;
    renderEntryRows();
  }

  function gotoInstruction(id) {
    if (typeof window.showSection === 'function') window.showSection('instructions');
    // The Instructions tree loads asynchronously; select the entry once its preview hook is there.
    let tries = 0;
    const timer = setInterval(() => {
      tries++;
      if (typeof window.selectInstructionPreview === 'function') { clearInterval(timer); try { window.selectInstructionPreview(id); } catch { /* ignore */ } }
      else if (tries >= 30) clearInterval(timer);
    }, 100);
  }

  function openSettings() {
    if (typeof window.showSection === 'function') window.showSection('config');
    // The flag table renders after its fetch: filter it to the revision settings when it appears (bounded wait).
    // 'REVISION_' matches exactly the INDEX_SERVER_REVISION_* keys; a bare prefix would read as an env var to the parity gates.
    let tries = 0;
    const timer = setInterval(() => {
      tries++;
      const input = document.getElementById('cfg-flag-search');
      if (input) {
        clearInterval(timer);
        input.value = 'REVISION_';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        try { input.focus(); } catch { /* ignore */ }
      } else if (tries >= 50) clearInterval(timer);
    }, 100);
  }

  /** Called by loadSectionData('revisions'): load, and re-open the history the tab last showed. */
  function show() {
    load();
    if (state.selected && window.adminRevisions && window.adminRevisions.owner && window.adminRevisions.owner() !== 'tab') {
      openHistory(state.selected.id, state.selected.status);
    }
  }

  function onDocumentClick(ev) {
    const t = ev.target && ev.target.closest ? ev.target.closest('[data-revtab-detail-close]') : null;
    if (t) closeHistory();
  }
  document.addEventListener('click', onDocumentClick);

  window.adminRevisionsTab = {
    load, show, openHistory, closeHistory,
    _state: state,
    _detach: () => { document.removeEventListener('click', onDocumentClick); state.seq++; },
    _pure: { filterAndSort, nextSort, pruneParams, pruneOutcome, rangeText, CONFIRM_WORD, RENDER_MAX },
  };
})(window);
