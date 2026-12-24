// admin.revisions.js
// Revision history for the instruction detail pane (Epic #668 S10; design §9).
//
//  - Timeline: listRevisions newest first, paged (limit capped at 200), with
//    capture gaps and lifecycle events (revisionStatus) placed by time, and a
//    banner when capture is off.
//  - Revision view (getRevision) and diff view (diffRevisions: content fields
//    plus the bounded body diff, truncation shown).
//  - Restore (restoreRevision) conditioned on the projection hash the timeline
//    was loaded with (CAS). Shown only when the server reports mutations
//    enabled; the dispatcher refuses it under INDEX_SERVER_MUTATION=0 anyway.
//
// Two hosts share this one panel: the instruction detail pane (claim, via the
// 🕘 History button) and the Revisions tab (open, #842), which can also reach
// archived ids and removed ids whose history is kept. `owner` says which host
// is live, so one never paints into the other.
//
// Every call goes through the dashboard tools bridge (POST /api/tools/index_dispatch).
// Purge is deliberately absent (design §11): it stays an admin tool action.
//
// Revision content is untrusted. This file builds DOM with textContent only,
// never innerHTML, and never writes a body, field value or response to the console.
(function(window){
  'use strict';

  const MAX_LIMIT = 200;              // the server's listRevisions cap (§9)
  const PAGE_SIZES = [20, 50, 100];   // +1 boundary row per page stays within MAX_LIMIT
  const BODY_LIMIT = 20000;           // chars of a revision body shown in the revision view
  const DIFF_LINES = 200;             // diffRevisions default maxBodyLines
  const DIFF_MAX_LINES = 2000;        // diffRevisions cap
  const REASON_MAX = 500;             // restoreRevision reason cap
  const EVENT_LABELS = {
    archived: 'Archived', restored: 'Restored from archive', removed: 'Removed',
    pruned: 'Pruned', 'recovered-aborted': 'Aborted write recovered',
  };

  const state = {
    active: false, id: null, host: null, seq: 0,
    owner: null,           // 'detail' (instruction detail pane) | 'tab' (Revisions tab)
    includeArchived: false, // the tab opens archived ids; the detail pane lists active ones
    onChange: null,         // the tab's callback after a restore, so its catalog row is not stale
    limit: PAGE_SIZES[0], offset: 0,
    page: null,            // { list, items, upperTs, status }
    mutationEnabled: null, // from capabilities; null = unknown, restore hidden
    view: null,            // { kind: 'revision'|'diff', data, from?, to?, maxLines? }
    notice: null,          // { kind: 'error'|'info'|'success', text, reload? }
    draft: null,           // { revision, reason, bump } open restore form
    busy: false,
  };

  // ── pure helpers (exported for unit rows) ─────────────────────────────

  /** A page size as the server will honour it: an integer in [1, MAX_LIMIT]. */
  function clampLimit(n) {
    const v = Math.trunc(Number(n));
    if (!Number.isFinite(v) || v < 1) return PAGE_SIZES[0];
    return Math.min(v, MAX_LIMIT);
  }

  /**
   * The listRevisions window for a page. Past page one it also fetches the row
   * just before the page, so the page's upper time bound is known and every
   * lifecycle event lands on exactly one page.
   */
  function pageRequest(offset, limit) {
    const lim = clampLimit(limit);
    if (offset <= 0) return { offset: 0, limit: lim, boundary: false };
    return { offset: offset - 1, limit: clampLimit(lim + 1), boundary: true };
  }

  /**
   * Timeline rows for one page: revisions in server order (newest first), each
   * followed by its declared capture gap, with lifecycle events merged by time.
   * Events newer than `upperTs` belong to an earlier page; events older than
   * the page's oldest revision belong to a later one unless this is the last.
   */
  function timelineRows(items, events, upperTs, isLastPage) {
    const lowerTs = !isLastPage && items.length ? items[items.length - 1].capturedAt : null;
    const pending = (events || [])
      .filter((e) => (upperTs == null || e.ts < upperTs) && (lowerTs == null || e.ts >= lowerTs))
      .slice()
      .sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : (b.seq || 0) - (a.seq || 0)));
    const rows = [];
    let e = 0;
    items.forEach((item, i) => {
      while (e < pending.length && pending[e].ts > item.capturedAt) rows.push({ kind: 'event', event: pending[e++] });
      rows.push({ kind: 'revision', item, prev: items[i + 1] || null });
      if (item.gap) rows.push({ kind: 'gap', gap: item.gap });
    });
    while (e < pending.length) rows.push({ kind: 'event', event: pending[e++] });
    return rows;
  }

  function eventLabel(ev) {
    return EVENT_LABELS[ev && ev.kind] || String((ev && ev.kind) || 'event');
  }

  /** The restoreRevision params: CAS on the loaded projection hash, or "no active record" for a tombstone. */
  function restoreParams(list, revision, reason, bump) {
    const p = { action: 'restoreRevision', id: list.id, revision, reason: String(reason || '').trim(), bump: bump || 'patch' };
    if (list.current && list.current.projectionHash) p.expectedCurrentHash = list.current.projectionHash;
    else p.expectedRevision = 0;
    return p;
  }

  /** The notice for a restoreRevision response. */
  function restoreOutcome(resp, revision) {
    const r = resp || {};
    if (r.changed === true) {
      return { kind: 'success', text: `Restored r${revision} as new revision r${r.contentRevision} (version ${r.version}). Nothing was deleted.` };
    }
    if (r.error === 'precondition_failed') {
      const now = r.actualRevision == null ? 'it no longer has a current record' : `it is now at r${r.actualRevision}`;
      return { kind: 'error', reload: true, text: `Not restored: this instruction changed after the history was loaded (${now}). Reload the history, check the change, then try again.` };
    }
    if (r.error === 'noop') return { kind: 'info', text: `Nothing to restore: r${revision} has the same content as the current record.` };
    if (r.error === 'mutation_blocked') return { kind: 'error', readOnly: r.reason === 'mutation_disabled', text: 'Not restored: the server is read-only (INDEX_SERVER_MUTATION=0) or awaiting bootstrap confirmation.' };
    if (r.error === 'archived') return { kind: 'error', text: 'Not restored: the instruction is archived. Restore it from the archive first.' };
    if (r.notFound) return { kind: 'error', reload: true, text: `Not restored: r${revision} is no longer kept (pruned or purged).` };
    if (r.error === 'invalid_params') return { kind: 'error', text: `Not restored: ${r.reason || 'invalid request'}` };
    return { kind: 'error', text: 'Not restored: the server returned an unexpected response.' };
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
    return el('button', Object.assign({ type: 'button', className: 'action-btn', text: label, onClick }, attrs || {}));
  }

  function fmtTime(iso) {
    const d = new Date(iso);
    return Number.isFinite(d.getTime()) ? d.toLocaleString() : String(iso || '');
  }

  function fmtBytes(n) {
    const f = window.adminUtils && window.adminUtils.formatBytes;
    return f ? f(n) : `${n} B`;
  }

  function fieldText(v) {
    if (v == null) return '(none)';
    return typeof v === 'string' ? v : JSON.stringify(v);
  }

  // Structured content fields (changeLog, categories, links, teamIds,
  // extensions) are shown as lists, one readable line per item, not as JSON.
  // A value the server cut at 2,000 characters arrives as JSON text and stays text.

  function isChange(x) { return !!x && typeof x === 'object' && !Array.isArray(x) && ('version' in x || 'changedAt' in x || 'summary' in x); }
  function isLink(x) { return !!x && typeof x === 'object' && !Array.isArray(x) && typeof x.target === 'string'; }

  /** The items of a structured value, each with a comparison key; null for a scalar or string. */
  function structuredItems(v) {
    if (Array.isArray(v)) return v.map((x) => ({ key: typeof x === 'string' ? x : JSON.stringify(x), value: x }));
    if (v && typeof v === 'object') {
      return Object.keys(v).sort().map((k) => {
        const text = `${k}: ${typeof v[k] === 'string' ? v[k] : JSON.stringify(v[k])}`;
        return { key: text, value: text };
      });
    }
    return null;
  }

  /** One item as text nodes and elements: a change is "v1.1.0 · <date> · summary". */
  function itemParts(x) {
    if (isChange(x)) {
      const parts = [
        x.version != null ? el('span', { className: 'rev-item-version', text: `v${x.version}` }) : null,
        x.changedAt ? el('time', { datetime: String(x.changedAt), text: fmtTime(x.changedAt) }) : null,
        x.summary != null ? el('span', { className: 'rev-item-summary', text: String(x.summary) }) : null,
      ].filter(Boolean);
      return parts.flatMap((p, i) => (i ? [' · ', p] : [p]));
    }
    if (isLink(x)) return [x.rel ? `${x.rel} → ` : '', x.target, x.label ? ` (${x.label})` : ''];
    return [typeof x === 'string' ? x : JSON.stringify(x)];
  }

  /**
   * A field value as DOM. With `other` (the value on the other side of a diff),
   * items missing from it are marked in words: "new" on the newer side,
   * "removed" on the older one, so the change does not depend on colour.
   */
  function fieldNode(v, other, side) {
    const list = structuredItems(v);
    if (!list) return document.createTextNode(fieldText(v));
    if (!list.length) return document.createTextNode('(none)');
    let otherKeys = null;
    if (side) {
      const o = structuredItems(other);
      if (o) otherKeys = new Set(o.map((i) => i.key));
      else if (other == null) otherKeys = new Set(); // absent on the other side: every item differs
    }
    const ul = el('ul', { className: 'rev-items' });
    for (const it of list) {
      const differs = !!otherKeys && !otherKeys.has(it.key);
      const isNew = differs && side === 'to';
      const attrs = { className: differs ? `rev-item ${isNew ? 'rev-item-new' : 'rev-item-removed'}` : 'rev-item' };
      if (differs) attrs[isNew ? 'data-rev-item-new' : 'data-rev-item-removed'] = true;
      ul.appendChild(el('li', attrs, [differs ? el('span', { className: 'rev-item-mark', text: isNew ? 'new' : 'removed' }) : null].concat(itemParts(it.value))));
    }
    return ul;
  }

  // ── server calls ──────────────────────────────────────────────────────

  /** includeArchived for the id-scoped reads, when the open id may be archived. */
  function scoped(params) {
    return state.includeArchived ? Object.assign({ includeArchived: true }, params) : params;
  }

  async function dispatch(params) {
    const res = await window.adminAuth.adminFetch('/api/tools/index_dispatch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    });
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    if (!res.ok) {
      const why = res.status === 401 ? 'admin key required'
        : res.status === 403 ? 'admin access is restricted to localhost'
        : res.status === 429 ? 'rate limited' : `HTTP ${res.status}`;
      throw new Error(why);
    }
    return data || {};
  }

  async function load() {
    const id = state.id;
    const token = ++state.seq;
    const req = pageRequest(state.offset, state.limit);
    state.busy = true;
    render();
    try {
      const [list, status, caps] = await Promise.all([
        dispatch(scoped({ action: 'listRevisions', id, offset: req.offset, limit: req.limit })),
        dispatch(scoped({ action: 'revisionStatus', id })),
        state.mutationEnabled === null ? dispatch({ action: 'capabilities' }).catch(() => null) : Promise.resolve(undefined),
      ]);
      if (token !== state.seq || id !== state.id) return;
      if (caps !== undefined) state.mutationEnabled = !!(caps && caps.mutationEnabled === true);
      const raw = Array.isArray(list.items) ? list.items : [];
      const items = req.boundary ? raw.slice(1, 1 + clampLimit(state.limit)) : raw.slice(0, clampLimit(state.limit));
      const upperTs = req.boundary && raw.length ? raw[0].capturedAt : null;
      state.page = { list, items, upperTs, status };
    } catch (err) {
      if (token !== state.seq) return;
      state.page = null;
      state.notice = { kind: 'error', text: `Could not load revision history: ${err && err.message ? err.message : 'request failed'}` };
    } finally {
      if (token === state.seq) { state.busy = false; render(); }
    }
  }

  async function openRevision(revision) {
    const id = state.id;
    state.notice = null;
    try {
      const data = await dispatch(scoped({ action: 'getRevision', id, revision, bodyLimit: BODY_LIMIT }));
      if (id !== state.id) return;
      state.view = data.error || data.notFound
        ? null
        : { kind: 'revision', data };
      if (!state.view) state.notice = { kind: 'error', text: data.notFound ? `r${revision} is no longer kept.` : `Could not read r${revision}: ${data.reason || data.error}` };
    } catch (err) {
      state.notice = { kind: 'error', text: `Could not read r${revision}: ${err.message}` };
    }
    render();
  }

  async function openDiff(from, to, maxLines) {
    const id = state.id;
    const lines = Math.min(maxLines || DIFF_LINES, DIFF_MAX_LINES);
    state.notice = null;
    try {
      const data = await dispatch(scoped({ action: 'diffRevisions', id, from, to, maxBodyLines: lines }));
      if (id !== state.id) return;
      if (data.error || data.notFound) {
        state.view = null;
        state.notice = { kind: 'error', text: `Could not diff: ${data.hint || data.reason || (data.notFound ? 'revision no longer kept' : data.error)}` };
      } else {
        state.view = { kind: 'diff', data, from, to, maxLines: lines };
      }
    } catch (err) {
      state.notice = { kind: 'error', text: `Could not diff: ${err.message}` };
    }
    render();
  }

  async function submitRestore() {
    const d = state.draft;
    const list = state.page && state.page.list;
    if (!d || !list || state.busy) return;
    if (!d.reason.trim()) { state.notice = { kind: 'error', text: 'Give a reason for the restore; it is recorded in the changeLog.' }; render(); return; }
    state.busy = true;
    render();
    let outcome;
    try {
      outcome = restoreOutcome(await dispatch(restoreParams(list, d.revision, d.reason, d.bump)), d.revision);
    } catch (err) {
      outcome = { kind: 'error', text: `Not restored: ${err.message}` };
    }
    state.busy = false;
    state.draft = null;
    if (outcome.readOnly) state.mutationEnabled = false;
    state.notice = outcome;
    if (outcome.kind === 'success') {
      state.view = null; await load(); state.notice = outcome; render();
      if (state.onChange) { try { state.onChange(); } catch { /* the host's refresh must not break the panel */ } }
      return;
    }
    render();
  }

  // ── rendering ─────────────────────────────────────────────────────────

  function render() {
    const host = state.host;
    if (!host || !state.active) return;
    const root = el('div', { className: 'rev-panel', 'data-rev-panel': state.id || '' });
    const page = state.page;
    if (page && page.list && page.list.captureEnabled === false) {
      root.appendChild(el('div', { className: 'rev-banner', role: 'status', 'data-rev-capture-off': true,
        text: 'Revision capture is off (INDEX_SERVER_REVISION_HISTORY_ENABLED=0). History already recorded is shown; new edits are not recorded.' }));
    }
    if (state.notice) root.appendChild(renderNotice(state.notice));
    if (!page) {
      root.appendChild(el('div', { className: 'instr-detail-hint', text: state.busy ? 'Loading revision history…' : 'No revision history loaded.' }));
      host.replaceChildren(root);
      return;
    }
    const list = page.list;
    if (list.notFound || list.error) {
      root.appendChild(el('div', { className: 'instr-detail-hint', text: list.notFound ? (list.hint || 'No revision history for this instruction.') : `Could not load revision history: ${list.reason || list.error}` }));
      host.replaceChildren(root);
      return;
    }
    root.appendChild(renderSummary(list, page.status));
    if (state.view) root.appendChild(state.view.kind === 'diff' ? renderDiff(state.view) : renderRevision(state.view.data));
    root.appendChild(renderTimeline(page));
    root.appendChild(renderPager(list));
    host.replaceChildren(root);
  }

  function renderNotice(n) {
    const box = el('div', { className: `rev-notice rev-notice-${n.kind}`, role: n.kind === 'error' ? 'alert' : 'status', 'data-rev-notice': n.kind }, [
      el('span', { text: n.text }),
    ]);
    if (n.reload) box.appendChild(button('↻ Reload history', { 'data-rev-reload': true }, () => { state.notice = null; state.view = null; load(); }));
    return box;
  }

  function renderSummary(list, status) {
    const cur = list.current;
    const parts = [
      cur ? `Current r${cur.contentRevision}` : 'No current record (removed); history is kept',
      `${list.total} kept revision${list.total === 1 ? '' : 's'}`,
    ];
    if (status && typeof status.bytes === 'number') parts.push(fmtBytes(status.bytes));
    if (list.retention && list.retention.pendingPrune) parts.push(`${list.retention.pendingPrune} due for pruning`);
    const bar = el('div', { className: 'rev-summary' }, [el('span', { className: 'rev-summary-text', text: parts.join(' · ') })]);
    const tools = el('div', { className: 'rev-summary-tools' }, [
      renderCompare(list),
      button('↻', { title: 'Reload history', 'aria-label': 'Reload history', 'data-rev-reload': true }, () => { state.notice = null; load(); }),
    ]);
    bar.appendChild(tools);
    if (state.mutationEnabled === false) {
      bar.appendChild(el('div', { className: 'rev-readonly', 'data-rev-readonly': true, text: 'Read-only server (INDEX_SERVER_MUTATION=0): restore is unavailable.' }));
    }
    return bar;
  }

  function renderCompare(list) {
    const items = (state.page && state.page.items) || [];
    if (!items.length) return el('span');
    const fromSel = el('select', { 'aria-label': 'Compare from revision', 'data-rev-compare-from': true },
      items.map((it) => el('option', { value: String(it.revision), text: `r${it.revision}` })));
    const toOptions = (list.current ? [el('option', { value: 'current', text: 'current' })] : [])
      .concat(items.map((it) => el('option', { value: String(it.revision), text: `r${it.revision}` })));
    const toSel = el('select', { 'aria-label': 'Compare to revision', 'data-rev-compare-to': true }, toOptions);
    const go = button('Compare', { 'data-rev-compare': true }, () => {
      const to = toSel.value === 'current' ? 'current' : Number(toSel.value);
      openDiff(Number(fromSel.value), to);
    });
    return el('span', { className: 'rev-compare' }, [fromSel, el('span', { text: '→' }), toSel, go]);
  }

  function renderTimeline(page) {
    const list = page.list;
    const status = page.status || {};
    const events = (status.events && Array.isArray(status.events.recent)) ? status.events.recent : [];
    const isLast = state.offset + page.items.length >= (list.total || 0);
    const ol = el('ol', { className: 'rev-timeline', 'aria-label': 'Revision timeline, newest first' });
    if (state.offset === 0) {
      // The newest kept revision was replaced by the write that produced the
      // current content, so its capture meta is the current content's last change.
      const last = page.items[0];
      ol.appendChild(el('li', { className: 'rev-row rev-row-current', 'data-rev-current': true }, [
        el('span', { className: 'rev-badge rev-badge-current', text: list.current ? `r${list.current.contentRevision}` : '—' }),
        el('div', { className: 'rev-row-main' }, [
          el('span', { className: 'rev-row-title', text: list.current ? 'Current content' : 'No current record' }),
          list.current && last ? el('span', { className: 'rev-summary-line', 'data-rev-change': true, text: changeText('Last changed', last) }) : null,
        ]),
      ]));
    }
    const rows = timelineRows(page.items, events, page.upperTs, isLast);
    if (!page.items.length && state.offset === 0) {
      ol.appendChild(el('li', { className: 'rev-row rev-row-empty', text: 'No earlier revisions are kept for this instruction.' }));
    }
    for (const row of rows) {
      if (row.kind === 'revision') ol.appendChild(renderRevisionRow(row.item, row.prev, list));
      else if (row.kind === 'gap') ol.appendChild(el('li', { className: 'rev-row rev-row-gap', 'data-rev-gap': `${row.gap.from}-${row.gap.to}` }, [
        el('span', { className: 'rev-badge rev-badge-gap', text: 'gap' }),
        el('span', { text: `${row.gap.from === row.gap.to ? `r${row.gap.from}` : `r${row.gap.from}–r${row.gap.to}`}: no snapshot recorded (declared gap: capture was off, or an archive/restore renumbered the entry)` }),
      ]));
      else ol.appendChild(el('li', { className: `rev-row rev-row-event rev-event-${row.event.kind}`, 'data-rev-event': row.event.kind }, [
        el('span', { className: 'rev-badge rev-badge-event', text: eventLabel(row.event) }),
        el('span', { className: 'rev-meta', text: [fmtTime(row.event.ts), row.event.revision != null ? `at r${row.event.revision}` : null, row.event.actor].filter(Boolean).join(' · ') }),
      ]));
    }
    const total = status.events && typeof status.events.total === 'number' ? status.events.total : events.length;
    if (total > events.length) {
      ol.appendChild(el('li', { className: 'rev-row rev-row-note', text: `Showing the newest ${events.length} of ${total} lifecycle events.` }));
    }
    return ol;
  }

  /**
   * A kept revision is the pre-image of a write: its capturedAt, mutationType,
   * actor and summary describe the write that REPLACED it, not the revision's
   * own content. Say so, so r1 never reads as if it were the first change.
   */
  function changeText(lead, item) {
    const who = [item.mutationType, item.actor].filter(Boolean).join(', ');
    return `${lead} ${fmtTime(item.capturedAt)}${who ? ` by ${who}` : ''}${item.summary ? `: ${item.summary}` : ''}`;
  }

  function renderRevisionRow(item, prev, list) {
    const li = el('li', { className: 'rev-row rev-row-revision', 'data-rev-revision': String(item.revision) }, [
      el('span', { className: 'rev-badge', text: `r${item.revision}` }),
      el('div', { className: 'rev-row-main' }, [
        el('span', { className: 'rev-meta' }, [
          item.semanticVersion ? el('span', { className: 'rev-version', 'data-rev-version': true, text: `v${item.semanticVersion}` }) : null,
          el('span', { text: `${item.semanticVersion ? ' · ' : ''}${fmtBytes(item.snapshotBytes)}` }),
        ]),
        el('span', { className: 'rev-summary-line', 'data-rev-change': true, text: changeText('Replaced', item) }),
      ]),
    ]);
    const actions = el('div', { className: 'rev-row-actions' }, [
      button('View', { 'data-rev-view': String(item.revision) }, () => openRevision(item.revision)),
      list.current ? button('Diff vs current', { 'data-rev-diff-current': String(item.revision) }, () => openDiff(item.revision, 'current')) : null,
      prev ? button(`Diff vs r${prev.revision}`, { 'data-rev-diff-prev': String(item.revision) }, () => openDiff(prev.revision, item.revision)) : null,
      state.mutationEnabled === true ? button('Restore…', { className: 'action-btn btn-info', 'data-rev-restore': String(item.revision) }, () => {
        state.draft = { revision: item.revision, reason: '', bump: 'patch' };
        state.notice = null;
        render();
      }) : null,
    ]);
    li.appendChild(actions);
    if (state.draft && state.draft.revision === item.revision && state.mutationEnabled === true) li.appendChild(renderRestoreForm(state.draft));
    return li;
  }

  function renderRestoreForm(d) {
    const reason = el('textarea', { className: 'rev-reason', rows: 2, maxlength: REASON_MAX, 'aria-label': 'Reason for restoring', placeholder: 'Why restore this revision? (required, recorded in the changeLog)', 'data-rev-reason': true });
    reason.value = d.reason;
    reason.addEventListener('input', () => { d.reason = reason.value; });
    const bump = el('select', { 'aria-label': 'Version bump', 'data-rev-bump': true },
      ['patch', 'minor', 'major'].map((b) => el('option', { value: b, text: `${b} bump`, selected: b === d.bump })));
    bump.addEventListener('change', () => { d.bump = bump.value; });
    return el('div', { className: 'rev-restore-form', 'data-rev-restore-form': String(d.revision) }, [
      el('p', { className: 'rev-restore-note', text: `Restore writes r${d.revision}'s content as a new revision; the current content stays in history. It is refused if the instruction changed after this history was loaded.` }),
      reason,
      el('div', { className: 'rev-restore-actions' }, [
        bump,
        button(state.busy ? 'Restoring…' : `Restore r${d.revision}`, { className: 'action-btn btn-green', disabled: state.busy, 'data-rev-restore-confirm': String(d.revision) }, submitRestore),
        button('Cancel', { 'data-rev-restore-cancel': true }, () => { state.draft = null; render(); }),
      ]),
    ]);
  }

  function closeButton() {
    return button('✕ Close', { 'data-rev-close': true }, () => { state.view = null; render(); });
  }

  function renderRevision(data) {
    const entry = data.entry || {};
    const fields = Object.keys(entry).filter((k) => k !== 'body').sort();
    const dl = el('dl', { className: 'rev-fields' });
    for (const k of fields) { dl.appendChild(el('dt', { text: k })); dl.appendChild(el('dd', { 'data-rev-entry-field': k }, [fieldNode(entry[k])])); }
    const body = el('pre', { className: 'instr-detail-raw rev-body', 'data-rev-body': String(data.revision), text: typeof entry.body === 'string' ? entry.body : '' });
    return el('section', { className: 'rev-view', 'data-rev-view-pane': String(data.revision), 'aria-label': `Revision ${data.revision}` }, [
      el('div', { className: 'rev-view-header' }, [
        el('strong', { text: `r${data.revision}` }),
        el('span', { className: 'rev-badge rev-badge-readonly', text: 'historical · read-only' }),
        el('span', { className: 'rev-meta', text: [fmtTime(data.capturedAt), data.mutationType, data.actor, data.summary].filter(Boolean).join(' · ') }),
        closeButton(),
      ]),
      data.bodyTruncated ? el('div', { className: 'rev-truncated', 'data-rev-truncated': 'body', text: `Showing the first ${body.textContent.length.toLocaleString()} of ${Number(data.bodyLength).toLocaleString()} body characters.` }) : null,
      body,
      el('details', { className: 'rev-fields-wrap' }, [el('summary', { text: `Other fields (${fields.length})` }), dl]),
    ]);
  }

  function renderDiff(view) {
    const d = view.data;
    const toLabel = d.to === 'current' ? `current (r${d.toRevision})` : `r${d.to}`;
    const sec = el('section', { className: 'rev-view rev-diff', 'data-rev-diff-pane': `${d.from}..${d.to}`, 'aria-label': `Diff r${d.from} to ${toLabel}` }, [
      el('div', { className: 'rev-view-header' }, [el('strong', { text: `r${d.from} → ${toLabel}` }), closeButton()]),
    ]);
    const fields = Array.isArray(d.fields) ? d.fields : [];
    if (!fields.length) sec.appendChild(el('div', { className: 'rev-meta', text: 'No content field differs apart from the body.' }));
    else {
      const table = el('table', { className: 'rev-field-diff', 'data-rev-field-diff': true }, [
        el('thead', null, [el('tr', null, [el('th', { text: 'Field' }), el('th', { text: `r${d.from}` }), el('th', { text: toLabel })])]),
      ]);
      const tb = el('tbody');
      for (const f of fields) {
        tb.appendChild(el('tr', { 'data-rev-field': f.field }, [
          el('td', { text: f.field }),
          el('td', { className: 'rev-del', 'data-rev-side': 'from' }, [fieldNode(f.from, f.to, 'from')]),
          el('td', { className: 'rev-add', 'data-rev-side': 'to' }, [fieldNode(f.to, f.from, 'to')]),
        ]));
        if (f.truncated) tb.appendChild(el('tr', null, [el('td', { colspan: 3, className: 'rev-truncated', 'data-rev-truncated': 'field', text: `${f.field}: values cut at 2,000 characters.` })]));
      }
      table.appendChild(tb);
      sec.appendChild(table);
    }
    const b = d.body || {};
    if (!b.changed) {
      sec.appendChild(el('div', { className: 'rev-meta', 'data-rev-body-unchanged': true, text: 'Body unchanged.' }));
      return sec;
    }
    sec.appendChild(el('div', { className: 'rev-meta', text: `Body: ${Number(b.fromLength).toLocaleString()} → ${Number(b.toLength).toLocaleString()} characters` }));
    const pre = el('pre', { className: 'rev-hunks', 'data-rev-hunks': true });
    for (const h of (b.hunks || [])) {
      pre.appendChild(el('span', { className: 'rev-hunk-head', text: `@@ -${h.fromStart},${h.fromLines} +${h.toStart},${h.toLines} @@\n` }));
      for (const line of (h.lines || [])) {
        const s = String(line);
        const cls = s[0] === '+' ? 'rev-add' : s[0] === '-' ? 'rev-del' : 'rev-ctx';
        pre.appendChild(el('span', { className: `rev-line ${cls}`, text: `${s}\n` }));
      }
    }
    sec.appendChild(pre);
    if (b.truncated) {
      const note = el('div', { className: 'rev-truncated', 'data-rev-truncated': 'body-diff' }, [
        el('span', { text: `Body diff truncated at ${view.maxLines.toLocaleString()} lines.` }),
      ]);
      if (view.maxLines < DIFF_MAX_LINES) note.appendChild(button(`Show up to ${DIFF_MAX_LINES.toLocaleString()} lines`, { 'data-rev-diff-more': true }, () => openDiff(view.from, view.to, DIFF_MAX_LINES)));
      sec.appendChild(note);
    }
    return sec;
  }

  function renderPager(list) {
    const total = list.total || 0;
    const shown = (state.page && state.page.items.length) || 0;
    const sizeSel = el('select', { 'aria-label': 'Revisions per page', 'data-rev-page-size': true },
      PAGE_SIZES.map((s) => el('option', { value: String(s), text: `${s} / page`, selected: s === state.limit })));
    sizeSel.addEventListener('change', () => { state.limit = clampLimit(sizeSel.value); state.offset = 0; load(); });
    const from = total ? state.offset + 1 : 0;
    return el('div', { className: 'rev-pager' }, [
      button('‹ Newer', { 'data-rev-newer': true, disabled: state.offset <= 0 || state.busy }, () => { state.offset = Math.max(0, state.offset - state.limit); state.view = null; load(); }),
      el('span', { className: 'rev-meta', 'data-rev-range': true, text: `${from}–${state.offset + shown} of ${total}` }),
      button('Older ›', { 'data-rev-older': true, disabled: state.offset + shown >= total || state.busy }, () => { state.offset += state.limit; state.view = null; load(); }),
      sizeSel,
    ]);
  }

  // ── detail-pane integration ───────────────────────────────────────────

  function syncModeButtons() {
    const h = document.getElementById('instruction-detail-history-btn');
    const on = state.active && state.owner === 'detail';
    if (h) { h.classList.toggle('btn-active', on); h.setAttribute('aria-pressed', String(on)); }
    if (!on) return;
    ['instruction-detail-preview-btn', 'instruction-detail-raw-btn'].forEach((id) => {
      const b = document.getElementById(id);
      if (b) b.classList.remove('btn-active');
    });
  }

  /**
   * Called by selectInstructionPreview before it loads a preview. In history
   * mode this renders `name`'s history into `host` and returns true. A
   * re-render of the same id (the tree's background refresh) repaints from
   * the loaded page, keeping the open view, the page and a half-typed reason.
   */
  function claim(name, host) {
    if (!state.active || state.owner !== 'detail') return false;
    state.host = host;
    syncModeButtons();
    if (name !== state.id) {
      state.id = name; state.offset = 0; state.page = null; state.view = null; state.notice = null; state.draft = null;
      load();
    } else if (state.page) render();
    else load();
    return true;
  }

  function activate() { state.active = true; state.owner = 'detail'; state.includeArchived = false; state.onChange = null; state.id = null; syncModeButtons(); }

  /**
   * The Revisions tab's entry point (#842): render `id`'s history into `host`,
   * whether the id is active, archived (opts.includeArchived) or removed with
   * its history kept. Takes the panel from the detail pane, which then shows
   * its preview again on the next selection. opts.onChange runs after a
   * successful restore (a removed id is active again).
   */
  function open(id, host, opts) {
    state.active = true; state.owner = 'tab'; state.host = host;
    state.includeArchived = !!(opts && opts.includeArchived);
    state.onChange = opts && typeof opts.onChange === 'function' ? opts.onChange : null;
    state.seq++; state.id = id; state.offset = 0; state.page = null; state.view = null; state.notice = null; state.draft = null;
    syncModeButtons();
    load();
  }

  /** Release the panel if the tab holds it. */
  function close() { if (state.owner === 'tab') deactivate(); }
  function deactivate() {
    state.active = false; state.owner = null; state.includeArchived = false; state.onChange = null; state.seq++; state.busy = false; state.draft = null; state.view = null; state.notice = null;
    syncModeButtons();
  }

  // Capture phase: runs before the detail pane's own Preview/Raw handlers, so
  // history mode is off by the time they call selectInstructionPreview.
  function onDocumentClick(ev) {
    const t = ev.target && ev.target.closest ? ev.target.closest('[data-detail-history], [data-detail-mode]') : null;
    if (!t) return;
    if (!t.hasAttribute('data-detail-history')) { if (state.active && state.owner === 'detail') deactivate(); return; }
    activate();
    if (window.instructionPreviewSelected && typeof window.selectInstructionPreview === 'function') window.selectInstructionPreview(window.instructionPreviewSelected);
  }
  document.addEventListener('click', onDocumentClick, true);

  window.adminRevisions = {
    claim, activate, deactivate, open, close,
    isActive: () => state.active,
    owner: () => state.owner,
    _detach: () => { document.removeEventListener('click', onDocumentClick, true); deactivate(); },
    _pure: { clampLimit, pageRequest, timelineRows, restoreParams, restoreOutcome, eventLabel, structuredItems, MAX_LIMIT },
  };
})(window);
