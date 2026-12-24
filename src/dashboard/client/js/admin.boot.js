/* eslint-disable */
// admin.boot.js
(function(){
  'use strict';

  // Minimal bootstrapping for the admin UI. Keep this file small so it can be loaded early.
  function showSection(section){
    document.querySelectorAll('.admin-section').forEach(s => s.classList.add('hidden'));
    let activeSection = document.getElementById(section + '-section');
    // Fallback resolution: allow passing full id (e.g. 'overview-section') or data-section name
    if(!activeSection){
      if(section.endsWith('-section')) activeSection = document.getElementById(section);
      if(!activeSection){
        // Try match by prefix (id starts with section)
        activeSection = Array.from(document.querySelectorAll('.admin-section')).find(s=>s.id === section || s.id === section+'-section' || s.id.startsWith(section));
      }
    }
    if (activeSection) {
      activeSection.classList.remove('hidden');
    } else {
      // Lightweight debug log; keep from spamming
      if(!(window.__lastMissingSection === section)) {
        console.warn('[admin] section not found', section);
        window.__lastMissingSection = section;
      }
    }
    // Update nav buttons
    document.querySelectorAll('.nav-btn').forEach(btn => {
      const ds = btn.getAttribute('data-section');
      if(ds === section) btn.classList.add('active'); else btn.classList.remove('active');
    });
    window.currentSection = section;
    // Lazy-load graph module when needed (mermaid + elk heavy). This keeps initial boot small.
    if(section === 'graph'){
      ensureGraphModule().then(()=>{
        if(typeof window.initGraphScopeDefaults === 'function') { try { window.initGraphScopeDefaults(); } catch(_){} }
        // Deterministic ready chain replacing earlier ad-hoc reload
        if(typeof window.graphEnsureReadyAndReload === 'function') {
          try { window.graphEnsureReadyAndReload(); } catch{}
        } else if(typeof window.reloadGraphMermaid === 'function') {
          // Fallback
          try { window.reloadGraphMermaid(); } catch{}
        }
      }).catch(()=>{});
    } else if(section === 'instructions') {
      // Ensure instructions module script loaded and then invoke loadInstructions directly as fail-safe.
      ensureInstructionsModule().then(()=>{
        if(typeof window.loadSectionData === 'function') window.loadSectionData(section);
        if(typeof window.loadInstructions === 'function') {
          try { window.loadInstructions(); } catch(e){ /* ignore */ }
        }
      }).catch(()=>{
        if(typeof window.loadInstructions === 'function') {
          try { window.loadInstructions(); } catch(e){ }
        }
      });
    } else {
      if (typeof window.loadSectionData === 'function') window.loadSectionData(section);
    }
    // Config panel auto-refresh lifecycle
    if (section === 'config') {
      if (typeof window.startConfigAutoRefresh === 'function') window.startConfigAutoRefresh();
    } else {
      if (typeof window.stopConfigAutoRefresh === 'function') window.stopConfigAutoRefresh();
    }
  }

  // Ensure graph/drilldown heavy module is loaded only once.
  let __graphModuleLoad = null;
  function loadGraphModule(){
    if(__graphModuleLoad) return __graphModuleLoad;
    __graphModuleLoad = (async ()=>{
      try{
        // Scripts are already referenced with defer in admin.html; they may already have executed.
        if(typeof window.reloadGraphMermaid === 'function' && typeof window.initGraphScopeDefaults === 'function') return;
        // Attempt dynamic import fallback for environments that prefer it.
        try { await import('./admin.graph.js'); } catch(e) { /* ignore import failures */ }
        try { await import('./admin.drilldown.js'); } catch(e) { /* ignore */ }
      }catch(e){ /* swallow */ }
    })();
    return __graphModuleLoad;
  }

  // Public ensure wrapper for symmetry / future retries
  function ensureGraphModule(){ return loadGraphModule(); }

  // Lightweight loader for instructions module in case defer script failed to execute before navigation.
  let __instructionsModuleLoad = null;
  function ensureInstructionsModule(){
    if(typeof window.loadInstructions === 'function') return Promise.resolve();
    if(__instructionsModuleLoad) return __instructionsModuleLoad;
    __instructionsModuleLoad = (async ()=>{
      // Attempt dynamic import; ignore errors (the static defer script may already exist or path may differ in dist build)
      try { await import('./admin.instructions.js'); } catch(e) { /* ignore */ }
    })();
    return __instructionsModuleLoad;
  }

  function startAutoRefresh(){
    if(window.__adminRefresh) clearInterval(window.__adminRefresh);
    window.__adminRefresh = setInterval(()=>{
      if(window.currentSection === 'overview' && typeof window.loadOverviewData === 'function') window.loadOverviewData();
      if(window.currentSection === 'sessions' && typeof window.loadSessions === 'function') window.loadSessions();
      if(window.currentSection === 'maintenance' && typeof window.loadMaintenanceStatus === 'function') window.loadMaintenanceStatus();
      if(window.currentSection === 'instructions' && typeof window.refreshInstructionsIfVisible === 'function') window.refreshInstructionsIfVisible();
    }, 30000);
  }

  document.addEventListener('DOMContentLoaded', function(){
    // expose showSection for inline handlers expected by existing markup
  window.showSection = showSection;
  window.ensureGraphModule = ensureGraphModule;
    window.startAutoRefresh = startAutoRefresh;
    try { showSection('overview'); } catch(e){ /* ignore */ }
    try { startAutoRefresh(); } catch(e){ /* ignore */ }
    try { wireAdminControls(); } catch(e) { /* ignore wiring errors */ }
  });

  // Attach event listeners to commonly interacted controls. This reduces reliance on inline attributes.
  function wireAdminControls(){
    // Set defaults before any list rendering (avoid undefined page size causing slice logic oddities)
    if(!window.instructionPageSize) window.instructionPageSize = 25;
    // Wire nav buttons (previously relied on inline onclick attributes)
    document.querySelectorAll('.nav-btn').forEach((btn) => {
      try {
        btn.addEventListener('click', (ev) => {
          // Determine target section by button text or aria/data attribute if present
          let target = btn.getAttribute('data-section');
          if(!target){
            const txt = (btn.textContent || '').toLowerCase();
            if(txt.includes('overview')) target = 'overview';
            else if(txt.includes('config')) target = 'config';
            else if(txt.includes('session')) target = 'sessions';
            else if(txt.includes('maintenance')) target = 'maintenance';
            else if(txt.includes('monitor')) target = 'monitoring';
            else if(txt.includes('instruction')) target = 'instructions';
            else if(txt.includes('graph')) target = 'graph';
          }
          if(target) {
            try { showSection(target); } catch(e){ /* ignore */ }
          }
        });
      } catch(e){}
    });

    // Delegated fallback: if an event bubbles from a button inside .admin-nav, handle it.
    const nav = document.querySelector('.admin-nav');
    if(nav && !nav.__delegatedTabs){
      nav.addEventListener('click', (e) => {
        const targetEl = (e.target instanceof HTMLElement) ? (e.target.closest('.nav-btn')) : null;
        if(!targetEl) return;
        const section = targetEl.getAttribute('data-section');
        if(section){
          e.preventDefault();
          try { showSection(section); } catch(err){ /* ignore */ }
        }
      });
      Object.defineProperty(nav,'__delegatedTabs',{value:true, enumerable:false});
    }

    // Expose a small debug utility for manual diagnosis in browser console.
    if(!window._debugTabs){
      window._debugTabs = function(){
        const buttons = Array.from(document.querySelectorAll('.nav-btn')).map(function(b){
          return {
            text: (b.textContent || '').trim(),
            ds: b.getAttribute('data-section'),
            hasClick: !!(b._listenerAttached),
            classes: b.className
          };
        });
        return { currentSection: window.currentSection, buttons: buttons };
      };
    }

    // Ensure active state of nav buttons maps to currentSection correctly
    const updateNavActive = () => {
      document.querySelectorAll('.nav-btn').forEach(btn => {
        const target = btn.getAttribute('data-section');
        if(target === window.currentSection) btn.classList.add('active'); else btn.classList.remove('active');
      });
    };
    // Periodically refresh nav active state in case other code changes currentSection.
    // Kept on window, like __adminRefresh, so a second boot replaces it and it can be stopped.
    if(window.__adminNavActive) clearInterval(window.__adminNavActive);
    window.__adminNavActive = setInterval(updateNavActive, 600);

    // Log tail toggle
    // #log-tail-btn is wired by its data-onclick (converted above). A second
    // listener here toggled the tail twice per click: on, then straight off (#867).

    // Log reload (if input for lines exists)
    const linesInput = document.getElementById('log-lines');
    if(linesInput) linesInput.addEventListener('change', () => { if(typeof window.loadLogs === 'function') window.loadLogs(); });

    // Backup filter input
    const backupSearch = document.getElementById('backup-search');
    if(backupSearch) backupSearch.addEventListener('input', () => { if(typeof window.filterBackupRows === 'function') window.filterBackupRows(); });

    // Delegate maintenance control buttons (enable/disable) inside maintenance-control
    const maint = document.getElementById('maintenance-control');
    if(maint) maint.addEventListener('click', (ev) => {
      const el = ev.target;
      if(!(el instanceof HTMLElement)) return;
      if(el.matches('[data-toggle-maint]')){
        const enable = el.getAttribute('data-toggle-maint') === '1';
        if(typeof window.toggleMaintenanceMode === 'function') window.toggleMaintenanceMode(enable);
      }
    });

    // System Operations action buttons delegation
    const sysOps = document.querySelector('#maintenance-section .action-buttons');
    if(sysOps && !sysOps.__sysOpsWired){
      sysOps.addEventListener('click', (ev)=>{
        const el = ev.target instanceof HTMLElement ? ev.target.closest('[data-op]') : null;
        if(!el) return;
        const op = el.getAttribute('data-op');
        if(op === 'create-backup' && typeof window.performBackup === 'function') { try { window.performBackup(); } catch(_){} }
        else if(op === 'clear-caches' && typeof window.clearCaches === 'function') { try { window.clearCaches(); } catch(_){} }
        else if(op === 'restart-server' && typeof window.restartServer === 'function') { try { window.restartServer(); } catch(_){} }
        else if(op === 'restore-backup') {
          const sel = document.getElementById('backup-select');
            if(sel && sel.value){
              if(typeof window.restoreBackup === 'function') { try { window.restoreBackup(sel.value); } catch(_){} }
            }
        }
      });
      Object.defineProperty(sysOps,'__sysOpsWired',{value:true});
    }
    // admin.html declares its handlers as data-on* (a real on* attribute is refused by the
    // CSP and logged as a violation on every load). Only the markup the server sent is
    // trusted: data-on* added later, e.g. inside rendered catalog content, is never run.
    convertInlineHandlers(document, true);
    // Legacy on* attributes are still taken over, now and in content added later.
    convertInlineHandlers(document);
    const mo = new MutationObserver((records) => {
      for(const r of records){
        r.addedNodes.forEach(n => {
          if(!(n instanceof HTMLElement)) return;
          convertInlineHandlers(n);
        });
      }
    });
    mo.observe(document.documentElement || document.body, { childList: true, subtree: true });
  }

  // Replace inline attributes (onclick, oninput, onchange, onsubmit) with event listeners.
  // The dashboard CSP is nonce-based, so the browser never runs an on* attribute itself.
  // Security: no eval / new Function (Issue #34). An attribute must be exactly one call
  // of a global function, optionally guarded, with literal arguments only:
  //   fn('a', 2, true, null, event, this)      window.fn && window.fn('a')
  // Anything else (expressions, several statements, member calls such as
  // event.stopPropagation()) is refused with a warning instead of being run with
  // undefined arguments (D-S2). Wire such controls with addEventListener instead.
  var CALL_RE = /^\s*(?:(?:window\.)?([A-Za-z_$][\w$]*)\s*&&\s*)?(?:window\.)?([A-Za-z_$][\w$]*)\s*\(([^()]*)\)\s*;?\s*$/;
  var ARG_RE = /\s*(?:'([^'\\]*)'|"([^"\\]*)"|(-?\d+(?:\.\d+)?)|(event|e|this|true|false|null))\s*(,|$)/y;

  function parseInlineHandler(code){
    if (typeof code !== 'string') return null;
    var m = code.match(CALL_RE);
    if (!m) return null;
    var guard = m[1], name = m[2], argsStr = m[3];
    if (guard && guard !== name) return null;
    if (name === 'event' || name === 'this' || name === 'e') return null;
    var args = [];
    if (argsStr.trim()) {
      ARG_RE.lastIndex = 0;
      while (ARG_RE.lastIndex < argsStr.length) {
        var at = ARG_RE.lastIndex;
        var a = ARG_RE.exec(argsStr);
        if (!a || a.index !== at || a[0] === '') return null;
        if (a[1] !== undefined) args.push({ kind: 'literal', value: a[1] });
        else if (a[2] !== undefined) args.push({ kind: 'literal', value: a[2] });
        else if (a[3] !== undefined) args.push({ kind: 'literal', value: Number(a[3]) });
        else if (a[4] === 'event' || a[4] === 'e') args.push({ kind: 'event' });
        else if (a[4] === 'this') args.push({ kind: 'element' });
        else args.push({ kind: 'literal', value: a[4] === 'true' ? true : (a[4] === 'false' ? false : null) });
        if (a[5] === '') break;
      }
    }
    return { name: name, args: args };
  }

  function safeExecInlineCode(el, code, event) {
    if (/^\s*return\s+false\s*;?\s*$/.test(code)) { event.preventDefault(); return; }
    var parsed = parseInlineHandler(code);
    if (!parsed) {
      console.warn('[admin.boot] Unrecognized inline handler, skipped for security:', String(code).substring(0, 60));
      return;
    }
    var fn = window[parsed.name];
    if (typeof fn !== 'function') {
      console.warn('[admin.boot] Inline handler target is not loaded:', parsed.name);
      return;
    }
    var args = parsed.args.map(function(a){
      if (a.kind === 'event') return event;
      if (a.kind === 'element') return el;
      return a.value;
    });
    try { fn.apply(el, args); } catch (e) { console.error('inline handler failed:', e); }
  }

  window.adminInlineHandlers = { parse: parseInlineHandler };

  function convertTrustedDataHandlers(root){
    ['click', 'change', 'input', 'submit'].forEach(function(type){
      root.querySelectorAll('[data-on' + type + ']').forEach(function(el){
        var code = el.getAttribute('data-on' + type);
        el.removeAttribute('data-on' + type);
        if (!code) return;
        el.addEventListener(type, function(event){ safeExecInlineCode(this, code, event); });
      });
    });
  }

  function convertInlineHandlers(root, trustedDataAttrs){
    if(!root || !(root.querySelectorAll)) return;
    if(trustedDataAttrs){ convertTrustedDataHandlers(root); return; }
    // onclick
    root.querySelectorAll('[onclick]').forEach(el => {
      try {
        const code = el.getAttribute('onclick');
        if(!code) return;
        el.removeAttribute('onclick');
        el.addEventListener('click', function(event){
          safeExecInlineCode(this, code, event);
        });
      } catch(e){ /* ignore */ }
    });
    // oninput
    root.querySelectorAll('[oninput]').forEach(el => {
      try {
        const code = el.getAttribute('onput') || el.getAttribute('oninput');
        if(!code) return;
        el.removeAttribute('oninput');
        el.removeAttribute('onput');
        el.addEventListener('input', function(event){
          safeExecInlineCode(this, code, event);
        });
      } catch(e){ /* ignore */ }
    });
    // onchange
    root.querySelectorAll('[onchange]').forEach(el => {
      try {
        const code = el.getAttribute('onchange');
        if(!code) return;
        el.removeAttribute('onchange');
        el.addEventListener('change', function(event){
          safeExecInlineCode(this, code, event);
        });
      } catch(e){ /* ignore */ }
    });
    // onsubmit (for forms) - execute and honor returned false
    root.querySelectorAll('form[onsubmit]').forEach(form => {
      try {
        const code = form.getAttribute('onsubmit');
        if(!code) return;
        form.removeAttribute('onsubmit');
        form.addEventListener('submit', function(event){
          safeExecInlineCode(this, code, event);
        });
      } catch(e){ /* ignore */ }
    });
  }

})();
