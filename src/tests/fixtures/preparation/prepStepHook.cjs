/* global require, process */
/* eslint-disable @typescript-eslint/no-require-imports */
// Preloaded (--require) into an index-server process by the preparation harness.
// Pauses the thread that reaches HARNESS_POINT (the Nth time, HARNESS_NTH) until
// <HARNESS_CTL>/<pid>.go exists, after writing <HARNESS_CTL>/<pid>.at. The harness
// then kills, stops or releases the process. Implementation-independent: it wraps
// cross-module exports and fs calls, so it works on the code before and after the fix.
'use strict';
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { isMainThread, threadId } = require('worker_threads');

const POINT = process.env.HARNESS_POINT || '';
const CTL = process.env.HARNESS_CTL || '';
const NTH = Number(process.env.HARNESS_NTH || '1');
if (!POINT || !CTL) return;

const counts = new Map();
let fired = false;
function reach(point, info) {
  if (fired || point !== POINT) return;
  const n = (counts.get(point) || 0) + 1;
  counts.set(point, n);
  if (n < NTH) return;
  fired = true;
  try { fs.writeFileSync(path.join(CTL, `${process.pid}.at`), JSON.stringify({ point, info: info || null, main: isMainThread, threadId, at: Date.now() })); } catch { /* ctl gone */ }
  const go = path.join(CTL, `${process.pid}.go`);
  const end = Date.now() + Number(process.env.HARNESS_MAX_PAUSE_MS || 180000);
  const cell = new Int32Array(new SharedArrayBuffer(4));
  while (!fs.existsSync(go) && Date.now() < end) Atomics.wait(cell, 0, 0, 20);
}

// --- fs-level points -------------------------------------------------------
const realCopy = fs.copyFileSync;
fs.copyFileSync = function (src, dst, ...rest) {
  const d = String(dst);
  const inSnapshot = /pre-upgrade-/.test(d) && /\.partial/.test(d);
  if (inSnapshot) reach('snapshot:during', d);
  return realCopy.call(this, src, dst, ...rest);
};
const realRename = fs.renameSync;
fs.renameSync = function (from, to) {
  const f = String(from);
  const isMarker = /pre-upgrade-[0-9a-f]{12}\.done$/.test(String(to));
  if (isMarker) reach('snapshot-mark:before', String(to));
  const out = realRename.call(this, from, to);
  if (/pre-upgrade-.*\.partial$/.test(f)) reach('snapshot:after', String(to));
  if (isMarker) reach('snapshot-mark:after', String(to));
  return out;
};
const realWrite = fs.writeFileSync;
fs.writeFileSync = function (file, ...rest) {
  const f = String(file);
  const isMarker = /pre-upgrade-[0-9a-f]{12}\.done$/.test(f);
  if (isMarker) reach('snapshot-mark:before', f);
  const out = realWrite.call(this, file, ...rest);
  if (isMarker) reach('snapshot-mark:after', f);
  return out;
};

// --- module-export points --------------------------------------------------
let inImport = false;
const patched = new WeakSet();
function wrapExport(mod, name, before, after) {
  const orig = mod.exports[name];
  if (typeof orig !== 'function' || orig.__harness) return;
  const w = function (...args) {
    if (before) reach(before);
    const out = orig.apply(this, args);
    if (after) reach(after);
    return out;
  };
  w.__harness = true;
  try { mod.exports[name] = w; } catch { /* frozen */ }
}
const realLoad = Module._load;
Module._load = function (request, parent, isMain) {
  const exp = realLoad.apply(this, arguments);
  try {
    const file = Module._resolveFilename(request, parent, isMain);
    const mod = require.cache[file];
    if (!mod || patched.has(mod)) return mod ? mod.exports : exp;
    const f = file.replace(/\\/g, '/');
    if (f.endsWith('/services/seedBootstrap.js')) { patched.add(mod); wrapExport(mod, 'autoSeedBootstrap', 'seed:before', 'seed:after'); }
    else if (f.endsWith('/services/storage/preUpgradeSnapshot.js')) { patched.add(mod); wrapExport(mod, 'ensurePreUpgradeSnapshot', 'snapshot:before', null); }
    else if (f.endsWith('/services/storage/sqliteSnapshot.js')) {
      patched.add(mod);
      const orig = mod.exports.snapshotSqliteDb;
      if (typeof orig === 'function') mod.exports.snapshotSqliteDb = function (src, dst, ...r) { if (/pre-upgrade-/.test(String(dst))) reach('snapshot:during', String(dst)); return orig.call(this, src, dst, ...r); };
    } else if (f.endsWith('/services/storage/migrationEngine.js')) {
      patched.add(mod);
      const orig = mod.exports.migrateJsonToSqlite;
      if (typeof orig === 'function') mod.exports.migrateJsonToSqlite = function (...a) { reach('import:before'); inImport = true; try { return orig.apply(this, a); } finally { inImport = false; reach('import:after'); } };
    } else if (f.endsWith('/services/storage/migrationRewrite.js')) {
      patched.add(mod);
      const orig = mod.exports.rewriteMigratedRecord;
      if (typeof orig === 'function') mod.exports.rewriteMigratedRecord = function (...a) { const out = orig.apply(this, a); reach('rewrite:during', String(a[1])); return out; };
    } else if (f.endsWith('/services/storage/sqliteStore.js')) {
      patched.add(mod);
      const proto = mod.exports.SqliteStore && mod.exports.SqliteStore.prototype;
      if (proto && !proto.__harness) {
        proto.__harness = true;
        const w = proto.write, sm = proto.setMeta;
        proto.write = function (...a) { const out = w.apply(this, a); if (inImport) reach('import:during'); return out; };
        if (typeof sm === 'function') proto.setMeta = function (k, v) {
          const done = k === 'migrated_at' && typeof v === 'string' && !v.startsWith('pending:');
          if (done) reach('import-mark:before');
          const out = sm.apply(this, arguments);
          if (done) reach('import-mark:after');
          return out;
        };
      }
    }
    return mod.exports;
  } catch { return exp; }
};
