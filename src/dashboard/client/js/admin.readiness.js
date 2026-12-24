/* eslint-disable */
// Catalog preparation in the dashboard (#867).
//
// On the first start of a new catalog, or after an upgrade, the server prepares
// the catalog before anything may read it, and every catalog route answers
// 503 { error: 'catalog_preparing', readiness } meanwhile. Without this module
// a new user saw "Stats unavailable", a CRITICAL health card and a missing
// SQLite tab, and the panels stayed that way for up to 30 s after preparation
// ended, until their own refresh timers ran.
//
// Loaded first and not deferred, so it sees every request the page makes. The
// first "preparing" answer shows a calm note under the header and a neutral
// PREPARING header badge; the module then asks health_check (which answers
// during preparation) every POLL_MS until the catalog is ready, and fires
// 'index-server:catalog-ready' so the panels reload at once, without a page
// reload. A preparation that failed says so and keeps checking: the server
// retries it by itself.
(function () {
  'use strict';
  if (window.adminReadiness) return;

  var POLL_MS = 1500;
  var BUSY = { idle: 1, preparing: 1, waiting: 1, failed: 1 };
  var state = { preparing: false, readiness: null, timer: null };
  var nativeFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : null;

  function describe(r) {
    if (r && r.state === 'failed') {
      return 'Preparing the catalog failed' + (r.error ? ': ' + r.error : '') + '. The server tries again by itself; the panels fill in when it succeeds.';
    }
    var p = r && r.progress;
    var step = p && p.step ? ' (' + p.step + (p.total ? ', ' + (p.done || 0) + ' of ' + p.total : '') + ')' : '';
    return 'Preparing the catalog' + step + '. This is normal on a first start or after an upgrade; the panels fill in by themselves when it is ready.';
  }

  function note() {
    var el = document.getElementById('catalog-preparing-note');
    if (!el && document.body) {
      el = document.createElement('div');
      el.id = 'catalog-preparing-note';
      el.className = 'catalog-preparing-note';
      el.setAttribute('role', 'status');
      el.hidden = true;
      var anchor = document.getElementById('storage-note');
      if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(el, anchor.nextSibling);
      else document.body.insertBefore(el, document.body.firstChild);
    }
    return el;
  }

  function render() {
    var el = note();
    if (el) {
      el.hidden = !state.preparing;
      el.textContent = state.preparing ? '⏳ ' + describe(state.readiness) : '';
    }
    var badge = document.getElementById('health-badge');
    if (!badge) return;
    if (state.preparing) {
      var failed = state.readiness && state.readiness.state === 'failed';
      badge.textContent = failed ? 'DEGRADED' : 'PREPARING';
      badge.classList.remove('health-ok');
      badge.classList.toggle('health-bad', !!failed);
      badge.classList.toggle('health-preparing', !failed);
      badge.title = failed ? 'Server health: catalog preparation failed; retrying' : 'Server health: the catalog is being prepared';
    } else {
      badge.classList.remove('health-preparing');
    }
  }

  function schedule() {
    if (state.timer) return;
    state.timer = setTimeout(poll, POLL_MS);
  }

  /** A response said the catalog is being prepared. */
  function enter(readiness) {
    if (readiness) state.readiness = readiness;
    var was = state.preparing;
    state.preparing = true;
    render();
    if (!was) schedule();
  }

  function exit() {
    state.preparing = false;
    state.readiness = null;
    render();
    try { window.dispatchEvent(new CustomEvent('index-server:catalog-ready')); } catch (e) { /* old browser */ }
  }

  async function poll() {
    state.timer = null;
    if (!state.preparing) return;
    var catalog = null;
    try {
      var call = window.adminAuth && window.adminAuth.adminFetch ? window.adminAuth.adminFetch : window.fetch;
      var res = await call('/api/tools/health_check', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      var j = await res.json();
      catalog = j && (j.catalog || (j.result && j.result.catalog)) || null;
    } catch (e) { /* server busy or restarting: ask again */ }
    if (catalog && catalog.state === 'ready') { exit(); return; }
    if (catalog && BUSY[catalog.state]) { state.readiness = catalog; render(); }
    schedule();
  }

  if (nativeFetch) {
    window.fetch = async function (input, init) {
      var res = await nativeFetch(input, init);
      if (res && res.status === 503) {
        try {
          var body = await res.clone().json();
          if (body && body.error === 'catalog_preparing') enter(body.readiness);
        } catch (e) { /* not JSON: not a preparation answer */ }
      }
      return res;
    };
  }

  window.adminReadiness = {
    get preparing() { return state.preparing; },
    get readiness() { return state.readiness; },
    describe: describe,
    /** Test seam: what a 503 catalog_preparing answer does. */
    _enter: enter,
    _poll: poll,
    POLL_MS: POLL_MS,
  };
})();
