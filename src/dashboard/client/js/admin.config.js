/* eslint-disable */
/**
 * admin.config — Configuration tab orchestrator.
 *
 * Issue #359: rewritten to be driven entirely by the FLAG_REGISTRY surfaced
 * through GET /api/admin/config. The bespoke top form is gone. All rendering
 * lives in admin.config.render.js (so Tank's T5 jsdom tests can exercise pure
 * helpers); this file owns fetch, DOM mutation, event wiring, and POST.
 *
 * Marks `window.__configExternalLoaded = true` to suppress the inline fallback
 * in admin.html (which now shows a hard error if this module fails to load).
 */
(function(){
    window.__configExternalLoaded = true;

    var render = window.adminConfigRender;
    if (!render) {
        console.error('[admin.config] adminConfigRender helpers missing — admin.config.render.js failed to load before admin.config.js.');
        return;
    }

    var _configRefreshTimer = null;
    var _lastSnapshot = { allFlags: [], byKey: {} };
    // D-S1: what the last render put in each control, keyed by flag. A control
    // whose value differs from this is an unsaved user edit.
    var _renderedValues = {};
    var _renderedHookSettings = {};
    // Flags whose server value changed while the user was editing them:
    // key -> server value shown in the row's notice until the edit is resolved.
    var _conflicts = {};
    var _lastFlagsJson = null;

    function snapshotFlags(allFlags) {
        var byKey = {};
        // Backend serializes FLAG_REGISTRY with `name`; tolerate `key` for legacy callers.
        (allFlags || []).forEach(function(f){
            if (!f) return;
            var k = f.name || f.key;
            if (k) byKey[k] = f;
        });
        _lastSnapshot = { allFlags: allFlags || [], byKey: byKey };
    }

    function coerceForType(raw, type) {
        if (type === 'boolean') return raw === true || raw === 'true' || raw === '1' || raw === 1;
        if (type === 'number') {
            if (raw === '' || raw === null || raw === undefined) return raw;
            var n = Number(raw);
            return Number.isFinite(n) ? n : raw;
        }
        return raw;
    }

    function collectEdits(rootEl) {
        var edits = {};
        var inputs = (rootEl || document).querySelectorAll('.cfg-flag-input');
        inputs.forEach(function(el){
            if (el.disabled) return;
            var key = el.getAttribute('data-flag-key');
            var type = el.getAttribute('data-flag-type') || 'string';
            if (!key) return;
            var raw = (el.tagName === 'SELECT') ? el.value : el.value;
            var current = _lastSnapshot.byKey[key];
            if (!current) return;
            var coerced = coerceForType(raw, type);
            var prior = current.value;
            // Only include if the user actually changed it (string-compare avoids
            // sending the entire registry on every Save).
            if (String(coerced) === String(prior === undefined || prior === null ? '' : prior)) return;
            edits[key] = coerced;
        });
        return edits;
    }

    function applyFilter() {
        var input = document.getElementById('cfg-flag-search');
        if (!input) return;
        var term = (input.value || '').toLowerCase();
        var rows = document.querySelectorAll('.cfg-flag-row');
        rows.forEach(function(row){
            var key = (row.getAttribute('data-flag-key') || '').toLowerCase();
            var desc = ((row.querySelector('.cfg-flag-desc') || {}).textContent || '').toLowerCase();
            row.style.display = (!term || key.indexOf(term) !== -1 || desc.indexOf(term) !== -1) ? '' : 'none';
        });
    }

    function attachFilter() {
        var input = document.getElementById('cfg-flag-search');
        if (!input) return;
        input.addEventListener('input', applyFilter);
    }

    function setSectionCollapsed(section, collapsed) {
        var body = section.querySelector('.cfg-section-body');
        if (!body) return;
        section.setAttribute('data-collapsed', collapsed ? 'true' : 'false');
        if (collapsed) body.setAttribute('hidden', ''); else body.removeAttribute('hidden');
        var toggle = section.querySelector('.cfg-section-toggle');
        if (toggle) toggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    }

    function attachSectionToggles() {
        var headers = document.querySelectorAll('.cfg-section-header');
        headers.forEach(function(h){
            h.style.cursor = 'pointer';
            // Click on the header or its button; the button also gets Enter/Space natively.
            h.addEventListener('click', function(){
                var section = h.parentElement;
                if (!section) return;
                setSectionCollapsed(section, section.getAttribute('data-collapsed') !== 'true');
            });
        });
    }

    function attachSaveAll() {
        var btn = document.getElementById('cfg-save-all-btn');
        if (!btn) return;
        btn.addEventListener('click', function(){ saveAllChanges(); });
    }

    function effectiveSnapshotValue(key, fallback) {
        var flag = _lastSnapshot.byKey[key] || {};
        if (flag.value !== undefined && flag.value !== null && String(flag.value) !== '') return flag.value;
        if (flag.default !== undefined && flag.default !== null && String(flag.default) !== '') return flag.default;
        return fallback;
    }

    function collectLifecycleHookEdits() {
        var edits = {};
        document.querySelectorAll('.cfg-hook-command-input').forEach(function(input){
            var key = input.getAttribute('data-hook-key');
            if (!key) return;
            if (input.getAttribute('data-clear-pending') === 'true') {
                edits[key] = '';
                return;
            }
            var value = String(input.value || '').trim();
            if (value) edits[key] = value;
        });
        document.querySelectorAll('[data-hook-setting-key]').forEach(function(input){
            var key = input.getAttribute('data-hook-setting-key');
            var type = input.getAttribute('data-hook-setting-type') || 'string';
            if (!key) return;
            var value = coerceForType(input.value, type);
            var prior = effectiveSnapshotValue(key, type === 'boolean' ? false : '');
            if (String(value) !== String(coerceForType(prior, type))) edits[key] = value;
        });
        return edits;
    }

    function attachLifecycleHookManager() {
        document.querySelectorAll('.cfg-hook-command-input').forEach(function(input){
            input.addEventListener('input', function(){
                input.setAttribute('data-clear-pending', 'false');
                var key = input.getAttribute('data-hook-key');
                var btn = key ? document.querySelector('[data-hook-clear="' + key + '"]') : null;
                if (btn) btn.textContent = 'Clear';
            });
        });
        document.querySelectorAll('.cfg-hook-clear-btn').forEach(function(btn){
            btn.addEventListener('click', function(){
                var key = btn.getAttribute('data-hook-clear');
                var input = key ? document.querySelector('.cfg-hook-command-input[data-hook-key="' + key + '"]') : null;
                if (!input) return;
                var pending = input.getAttribute('data-clear-pending') === 'true';
                input.value = '';
                input.setAttribute('data-clear-pending', pending ? 'false' : 'true');
                input.placeholder = pending ? 'Enter a replacement command' : 'Will be disabled when saved';
                btn.textContent = pending ? 'Clear' : 'Undo clear';
            });
        });
        var save = document.getElementById('cfg-hook-save-btn');
        if (save) save.addEventListener('click', function(){ saveLifecycleHooks(); });
    }

    function attachResetButtons() {
        // Per-row reset is not currently rendered — handled by the POST
        // /api/admin/config/reset/:flag endpoint. Reserved for follow-up UI work.
    }

    function controlSelector(el) {
        if (!el || !el.getAttribute) return null;
        var flagKey = el.getAttribute('data-flag-key');
        if (flagKey && el.classList.contains('cfg-flag-input')) return '.cfg-flag-input[data-flag-key="' + flagKey + '"]';
        var hookKey = el.getAttribute('data-hook-key');
        if (hookKey) return '.cfg-hook-command-input[data-hook-key="' + hookKey + '"]';
        if (el.id) return '#' + el.id;
        return null;
    }

    function recordRenderedValues(target) {
        _renderedValues = {};
        _renderedHookSettings = {};
        target.querySelectorAll('.cfg-flag-input').forEach(function(el){
            var key = el.getAttribute('data-flag-key');
            if (key) _renderedValues[key] = el.value;
        });
        target.querySelectorAll('[data-hook-setting-key]').forEach(function(el){
            _renderedHookSettings[el.getAttribute('data-hook-setting-key')] = el.value;
        });
    }

    /** Everything the user may be in the middle of, read before a re-render. */
    function captureFormState(target) {
        var state = { edits: {}, hookCommands: {}, hookSettings: {}, filter: null, collapsed: {}, focus: null, scrollY: 0 };
        target.querySelectorAll('.cfg-flag-input').forEach(function(el){
            var key = el.getAttribute('data-flag-key');
            if (!key || !Object.prototype.hasOwnProperty.call(_renderedValues, key)) return;
            if (el.value !== _renderedValues[key]) state.edits[key] = { value: el.value, baseline: _renderedValues[key] };
        });
        target.querySelectorAll('.cfg-hook-command-input').forEach(function(el){
            var key = el.getAttribute('data-hook-key');
            var pending = el.getAttribute('data-clear-pending') === 'true';
            if (key && (el.value || pending)) state.hookCommands[key] = { value: el.value, clearPending: pending, placeholder: el.placeholder };
        });
        target.querySelectorAll('[data-hook-setting-key]').forEach(function(el){
            var key = el.getAttribute('data-hook-setting-key');
            if (key && el.value !== _renderedHookSettings[key]) state.hookSettings[key] = el.value;
        });
        var search = document.getElementById('cfg-flag-search');
        if (search) state.filter = search.value;
        target.querySelectorAll('.cfg-section[id]').forEach(function(sec){
            state.collapsed[sec.id] = sec.getAttribute('data-collapsed') === 'true';
        });
        var active = document.activeElement;
        if (active && target.contains(active)) {
            var sel = controlSelector(active);
            if (sel) {
                state.focus = { selector: sel, start: null, end: null };
                try { state.focus.start = active.selectionStart; state.focus.end = active.selectionEnd; } catch (_) { /* number/select inputs have no selection */ }
            }
        }
        state.scrollY = (typeof window.scrollY === 'number') ? window.scrollY : 0;
        return state;
    }

    function setConflictNotice(input, key, serverValue) {
        var cell = input.closest('.cfg-flag-value') || input.parentElement;
        if (!cell) return;
        var old = cell.querySelector('.cfg-flag-conflict');
        if (old) old.remove();
        if (serverValue === undefined) return;
        var note = document.createElement('div');
        note.className = 'cfg-flag-conflict';
        note.setAttribute('role', 'status');
        note.textContent = 'Changed on the server to "' + serverValue + '" while you were editing. Your unsaved value is kept; Save to overwrite it.';
        cell.appendChild(note);
    }

    /** Put the user's in-progress state back after a re-render (D-S1). */
    function restoreFormState(target, state, opts) {
        var discard = (opts && opts.discardKeys) || {};
        var nextConflicts = {};
        Object.keys(state.edits).forEach(function(key){
            if (discard[key]) return;
            var el = target.querySelector('.cfg-flag-input[data-flag-key="' + key + '"]');
            if (!el || el.disabled) return;
            var edit = state.edits[key];
            var serverNow = el.value;
            if (serverNow === edit.value) return; // the server caught up with the edit
            if (serverNow !== edit.baseline) nextConflicts[key] = serverNow;
            else if (Object.prototype.hasOwnProperty.call(_conflicts, key)) nextConflicts[key] = _conflicts[key];
            el.value = edit.value;
        });
        _conflicts = nextConflicts;
        Object.keys(_conflicts).forEach(function(key){
            var el = target.querySelector('.cfg-flag-input[data-flag-key="' + key + '"]');
            if (el) setConflictNotice(el, key, _conflicts[key]);
        });
        Object.keys(state.hookCommands).forEach(function(key){
            var el = target.querySelector('.cfg-hook-command-input[data-hook-key="' + key + '"]');
            if (!el) return;
            var h = state.hookCommands[key];
            el.value = h.value;
            if (h.clearPending) {
                el.setAttribute('data-clear-pending', 'true');
                el.placeholder = h.placeholder;
                var btn = target.querySelector('[data-hook-clear="' + key + '"]');
                if (btn) btn.textContent = 'Undo clear';
            }
        });
        Object.keys(state.hookSettings).forEach(function(key){
            var el = target.querySelector('[data-hook-setting-key="' + key + '"]');
            if (el) el.value = state.hookSettings[key];
        });
        Object.keys(state.collapsed).forEach(function(id){
            var sec = document.getElementById(id);
            if (sec && target.contains(sec)) setSectionCollapsed(sec, state.collapsed[id]);
        });
        if (state.filter !== null) {
            var search = document.getElementById('cfg-flag-search');
            if (search) { search.value = state.filter; applyFilter(); }
        }
        if (state.focus) {
            var f = target.querySelector(state.focus.selector);
            if (f && typeof f.focus === 'function') {
                try { f.focus({ preventScroll: true }); } catch (_) { f.focus(); }
                if (state.focus.start !== null && state.focus.start !== undefined) {
                    try { f.setSelectionRange(state.focus.start, state.focus.end); } catch (_) { /* not a text control */ }
                }
            }
        }
        if (state.scrollY && typeof window.scrollTo === 'function') {
            try { window.scrollTo(window.scrollX || 0, state.scrollY); } catch (_) { /* jsdom */ }
        }
    }

    /** Drop a conflict notice once the field again matches the server value. */
    function attachConflictResolver(target) {
        if (target.__cfgConflictResolver) return;
        var onEdit = function(ev){
            var el = ev.target;
            if (!el || !el.classList || !el.classList.contains('cfg-flag-input')) return;
            var key = el.getAttribute('data-flag-key');
            if (!key || !Object.prototype.hasOwnProperty.call(_conflicts, key)) return;
            if (el.value === _renderedValues[key]) { delete _conflicts[key]; setConflictNotice(el, key, undefined); }
        };
        target.addEventListener('input', onEdit);
        target.addEventListener('change', onEdit);
        Object.defineProperty(target, '__cfgConflictResolver', { value: true });
    }

    function updateRefreshedMeta(target, timestamp, count) {
        var meta = target.querySelector('.cfg-meta');
        if (!meta) return;
        var at = timestamp ? new Date(timestamp).toLocaleTimeString() : new Date().toLocaleTimeString();
        meta.textContent = 'Last refreshed: ' + at + ' · ' + count + ' flags';
    }

    /**
     * Fetch and render the Configuration tab.
     * @param {{discardKeys?: Object<string, boolean>}} [opts] flags whose local
     *   edits are dropped on this render (they were just saved).
     */
    async function loadConfiguration(opts) {
        var target = document.getElementById('config-form');
        if (!target) return;
        var rendered = !!target.querySelector('.cfg-panel');
        if (!rendered) target.classList.add('loading');
        try {
            var res = await adminAuth.adminFetch('/api/admin/config');
            var data = await res.json();
            if (!data || !data.success) throw new Error((data && data.error) || 'Failed to load /api/admin/config');
            var allFlags = Array.isArray(data.allFlags) ? data.allFlags : [];
            var json = JSON.stringify(allFlags);
            var discarding = opts && opts.discardKeys && Object.keys(opts.discardKeys).length;
            if (rendered && json === _lastFlagsJson && !discarding) {
                // Nothing changed on the server: leave the form (and the user's
                // focus, caret and edits) exactly as it is.
                updateRefreshedMeta(target, data.timestamp, allFlags.length);
                return;
            }
            var state = rendered ? captureFormState(target) : null;
            snapshotFlags(allFlags);
            _lastFlagsJson = json;
            target.innerHTML = render.buildConfigPanel(allFlags, { timestamp: data.timestamp });
            recordRenderedValues(target);
            attachConflictResolver(target);
            attachFilter();
            attachSectionToggles();
            attachSaveAll();
            attachLifecycleHookManager();
            attachResetButtons();
            if (state) restoreFormState(target, state, opts);
        } catch (e) {
            console.error('[admin.config] load failed', e);
            target.innerHTML = '<div class="error" role="alert">Failed to load configuration: '
                + render.escapeHtml(e && e.message ? e.message : String(e)) + '</div>';
        } finally {
            // 'config-loading' centres and dims the placeholder (opacity .7); it must not
            // outlive it, or the whole rendered panel stays at 70% and fails contrast.
            target.classList.remove('loading', 'config-loading');
        }
    }

    function summarizeResults(results) {
        var applied = 0, errors = 0, restart = 0;
        var errLines = [];
        Object.keys(results || {}).forEach(function(k){
            var r = results[k];
            if (!r) return;
            if (r.applied) applied++;
            if (r.requiresRestart) restart++;
            if (r.error) { errors++; errLines.push(k + ': ' + r.error); }
        });
        return { applied: applied, errors: errors, restart: restart, errLines: errLines };
    }

    async function saveAllChanges() {
        var edits = collectEdits(document.getElementById('config-form'));
        if (!Object.keys(edits).length) {
            if (typeof showSuccess === 'function') showSuccess('No changes to save.');
            return;
        }
        try {
            var res = await adminAuth.adminFetch('/api/admin/config', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ updates: edits })
            });
            var data = await res.json();
            if (!data || !data.success) {
                if (typeof showError === 'function') showError((data && data.error) || 'Update failed');
                return;
            }
            var summary = summarizeResults(data.results);
            var msg = summary.applied + ' applied';
            if (summary.restart) msg += ', ' + summary.restart + ' require restart';
            if (summary.errors) msg += ', ' + summary.errors + ' rejected';
            if (summary.errors && typeof showError === 'function') {
                showError(msg + '\n' + summary.errLines.join('\n'));
            } else if (typeof showSuccess === 'function') {
                showSuccess(msg);
            }
            var saved = {};
            Object.keys(edits).forEach(function(k){ saved[k] = true; delete _conflicts[k]; });
            loadConfiguration({ discardKeys: saved });
        } catch (e) {
            console.error('[admin.config] save failed', e);
            if (typeof showError === 'function') showError('Save failed: ' + (e && e.message ? e.message : String(e)));
        }
    }

    async function saveLifecycleHooks() {
        var edits = collectLifecycleHookEdits();
        if (!Object.keys(edits).length) {
            if (typeof showSuccess === 'function') showSuccess('No hook changes to save.');
            return;
        }
        try {
            var res = await adminAuth.adminFetch('/api/admin/config', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ updates: edits })
            });
            var data = await res.json();
            if (!data || !data.success) {
                if (typeof showError === 'function') showError((data && data.error) || 'Hook update failed');
                return;
            }
            var summary = summarizeResults(data.results);
            var msg = summary.applied + ' hook setting' + (summary.applied === 1 ? '' : 's') + ' saved';
            if (summary.restart) msg += '; restart required';
            if (summary.errors && typeof showError === 'function') showError(msg + '\n' + summary.errLines.join('\n'));
            else if (typeof showSuccess === 'function') showSuccess(msg);
            loadConfiguration();
        } catch (e) {
            console.error('[admin.config] hook save failed', e);
            if (typeof showError === 'function') showError('Hook save failed: ' + (e && e.message ? e.message : String(e)));
        }
    }

    async function resetFlag(key) {
        if (!key) return;
        try {
            var res = await adminAuth.adminFetch('/api/admin/config/reset/' + encodeURIComponent(key), { method: 'POST' });
            var data = await res.json();
            if (data && data.success) {
                if (typeof showSuccess === 'function') showSuccess(data.message || ('Reset ' + key));
                loadConfiguration();
            } else if (typeof showError === 'function') {
                showError((data && data.error) || 'Reset failed');
            }
        } catch (e) {
            if (typeof showError === 'function') showError('Reset failed: ' + (e && e.message ? e.message : String(e)));
        }
    }

    function startConfigAutoRefresh() {
        stopConfigAutoRefresh();
        _configRefreshTimer = setInterval(function(){
            var section = document.getElementById('config-section');
            if (section && !section.classList.contains('hidden')) loadConfiguration();
        }, 15000);
    }

    function stopConfigAutoRefresh() {
        if (_configRefreshTimer) { clearInterval(_configRefreshTimer); _configRefreshTimer = null; }
    }

    window.loadConfiguration = loadConfiguration;
    window.saveAllChanges = saveAllChanges;
    window.saveLifecycleHooks = saveLifecycleHooks;
    window.resetFlag = resetFlag;
    window.startConfigAutoRefresh = startConfigAutoRefresh;
    window.stopConfigAutoRefresh = stopConfigAutoRefresh;
})();
