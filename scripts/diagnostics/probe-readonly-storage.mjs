#!/usr/bin/env node
// Read-only runtime probe for the storage and semantic-search layers
// (INDEX_SERVER_MUTATION=0). Every claim in the "Storage and semantic search
// under read-only" part of docs/configuration.md comes from one of these
// scenarios, each run against the real server (dist/server/index-server.js)
// over stdio, in its own temp state root:
//
//   S1  build      MUTATION=1: sqlite catalog imported from INDEX_SERVER_DIR, plus one add
//   S2  readonly   MUTATION=0 on S1's state: reads work, writes refused, and
//                  every file under the state root and catalog dir is
//                  byte-identical afterwards (logs and metrics excluded)
//   S3  no-db      MUTATION=0, sqlite backend, no index.db: what is served,
//                  whether index.db gets created, and the WARN that says so
//                  (#764). ASSERTED: the probe exits 1 when that line is missing.
//   S4  no-table   MUTATION=0 with an index.db that has no instructions table.
//                  ASSERTED: the open is retried, then a stale-data WARN (#769).
//   S5  semantic   --semantic: MUTATION=0 semantic search
//                  a) no embeddings.db: embed passes per search (#743)
//                  b) embeddings built by a MUTATION=1 run: reused, file unchanged
//                  c) corrupt embeddings.db: no quarantine rename; what is served
//   S6  unopenable MUTATION=1 with an index.db that is not a database (#769).
//                  ASSERTED: index_add refused with catalog_store_unavailable;
//                  no <id>.json written; catalog dir and index.db unchanged.
//
// The probe exits 1 when an ASSERTED check fails, and prints why.
//
//   npm run build && node scripts/diagnostics/probe-readonly-storage.mjs [--semantic] [--json]
//
// --semantic needs the embedding model in --model-cache (default: the #678
// eval cache) and never downloads (INDEX_SERVER_SEMANTIC_LOCAL_ONLY=1).
// Inherited INDEX_SERVER_* variables are stripped; nothing outside the temp
// dirs is read or written.

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SERVER = path.join(REPO_ROOT, 'dist', 'server', 'index-server.js');
const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const flag = n => args.includes(`--${n}`);
const MODEL_CACHE = path.resolve(opt('model-cache', path.join(os.tmpdir(), 'index-server-eval-models')));

const ENTRIES = [
  { id: 'ro-alpha', title: 'Alpha retry policy', body: 'Retry failed HTTP calls with exponential backoff and jitter so clients do not stampede the server.', semanticSummary: 'Exponential backoff with jitter for HTTP retries.' },
  { id: 'ro-beta', title: 'Beta cache invalidation', body: 'Invalidate a cached value when its source row changes, using a generation counter checked on every read.', semanticSummary: 'Generation-counter cache invalidation.' },
  { id: 'ro-gamma', title: 'Gamma log rotation', body: 'Rotate the server log by size and keep a fixed number of old files so the disk never fills.', semanticSummary: 'Size-based log rotation with retention.' },
];

function envFor(root, extra) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('INDEX_SERVER_')) env[k] = v;
  const p = (...s) => path.join(root, ...s);
  return {
    ...env,
    INDEX_SERVER_MODE: 'standalone',
    INDEX_SERVER_STATE_ROOT: p('state'),
    INDEX_SERVER_DIR: p('catalog'),
    INDEX_SERVER_STORAGE_BACKEND: 'sqlite',
    INDEX_SERVER_SQLITE_PATH: p('state', 'data', 'index.db'),
    INDEX_SERVER_SQLITE_VEC_ENABLED: '1',
    INDEX_SERVER_SQLITE_VEC_PATH: p('state', 'data', 'embeddings.db'),
    INDEX_SERVER_EMBEDDING_PATH: p('state', 'data', 'embeddings.json'),
    INDEX_SERVER_USAGE_SNAPSHOT_PATH: p('state', 'data', 'usage-snapshot.json'),
    INDEX_SERVER_FEEDBACK_DIR: p('state', 'feedback'),
    INDEX_SERVER_MESSAGING_DIR: p('state', 'messaging'),
    INDEX_SERVER_METRICS_DIR: p('state', 'metrics'),
    INDEX_SERVER_BACKUPS_DIR: p('state', 'backups'),
    INDEX_SERVER_TRACE_DIR: p('state', 'logs', 'trace'),
    INDEX_SERVER_LOG_FILE: p('logs', 'server.log'),
    INDEX_SERVER_LOG_LEVEL: 'info',
    INDEX_SERVER_AUDIT_LOG: p('logs', 'audit.jsonl'),
    INDEX_SERVER_FLAGS_FILE: p('state', 'flags.json'),
    INDEX_SERVER_DISABLE_OVERRIDES: '1',
    INDEX_SERVER_DASHBOARD: '0',
    INDEX_SERVER_AUTO_SEED: '0',
    INDEX_SERVER_AUTO_BACKUP: '0',
    INDEX_SERVER_AUTO_USAGE_TRACK: '0',
    INDEX_SERVER_SEMANTIC_ENABLED: '0',
    INDEX_SERVER_SEMANTIC_DEVICE: 'cpu',
    INDEX_SERVER_SEMANTIC_CACHE_DIR: MODEL_CACHE,
    INDEX_SERVER_SEMANTIC_LOCAL_ONLY: '1',
    ...extra,
  };
}

/** One server process: initialize, then the calls in order. Resolves after exit. */
function session(env, cwd, calls) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '', stderr = '', failed;
    const out = [];
    const timer = setTimeout(() => { failed = new Error(`timeout\n${stderr.slice(-2000)}`); child.kill(); }, 300000);
    const send = m => child.stdin.write(JSON.stringify(m) + '\n');
    const next = () => {
      if (out.length === calls.length) { child.stdin.end(); setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, 3000).unref(); return; }
      const [name, a] = calls[out.length];
      send({ jsonrpc: '2.0', id: 100 + out.length, method: 'tools/call', params: { name, arguments: a } });
    };
    child.stderr.on('data', d => { stderr = (stderr + d).slice(-20000); });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      buf += chunk;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop();
      for (const line of lines) {
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1) { send({ jsonrpc: '2.0', method: 'notifications/initialized' }); next(); }
        else if (msg.id === 100 + out.length) { out.push(msg); next(); }
      }
    });
    child.on('exit', code => {
      clearTimeout(timer);
      if (failed) reject(failed);
      else if (out.length === calls.length) resolve({ out, stderr });
      else reject(new Error(`server exited ${code} after ${out.length}/${calls.length} calls\n${stderr.slice(-3000)}`));
    });
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'probe-readonly-storage', version: '1' } } });
  });
}

function outcome(msg) {
  if (msg.error) return { ok: false, text: `rpc ${msg.error.code}: ${msg.error.message}`.slice(0, 220), reason: msg.error.data?.reason };
  const text = msg.result?.content?.[0]?.text ?? '';
  let body;
  try { body = JSON.parse(text); } catch { body = undefined; }
  if (msg.result?.isError || body?.error) return { ok: false, text: String(body?.error ?? body?.message ?? text).slice(0, 220), reason: body?.reason, body };
  return { ok: true, body };
}

/** sha256 of every file under dir, keyed by relative path. */
function snapshot(dir, skip = () => false) {
  const out = {};
  const walk = d => {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      const rel = path.relative(dir, p).replace(/\\/g, '/');
      if (skip(rel)) continue;
      if (e.isDirectory()) walk(p);
      else out[rel] = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex').slice(0, 16);
    }
  };
  walk(dir);
  return out;
}
function diffSnap(a, b) {
  const created = Object.keys(b).filter(k => !(k in a));
  const deleted = Object.keys(a).filter(k => !(k in b));
  const modified = Object.keys(a).filter(k => k in b && a[k] !== b[k]);
  return { created, deleted, modified, unchanged: created.length + deleted.length + modified.length === 0 };
}
const exempt = rel => rel.startsWith('metrics/') || rel.startsWith('logs/');

function newRoot(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `probe-ro-${tag}-`));
  fs.mkdirSync(path.join(root, 'catalog'), { recursive: true });
  fs.mkdirSync(path.join(root, 'state', 'data'), { recursive: true });
  fs.mkdirSync(path.join(root, 'logs'), { recursive: true });
  for (const e of ENTRIES) fs.writeFileSync(path.join(root, 'catalog', `${e.id}.json`), JSON.stringify({ ...e, priority: 50, audience: 'all', requirement: 'recommended', categories: ['probe'] }, null, 2));
  return root;
}
const logLines = (root, re) => {
  const f = path.join(root, 'logs', 'server.log');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split(/\r?\n/).filter(l => re.test(l)).length : 0;
};
/** Distinct WARN/ERROR log messages (first 200 chars) matching re: the evidence a scenario prints. */
const logEvidence = (root, re) => {
  const f = path.join(root, 'logs', 'server.log');
  if (!fs.existsSync(f)) return [];
  const msgs = new Set();
  for (const l of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
    let j;
    try { j = JSON.parse(l); } catch { continue; }
    if ((j.level === 'WARN' || j.level === 'ERROR') && re.test(j.msg)) msgs.add(`${j.level} ${String(j.msg).slice(0, 200)}`);
  }
  return [...msgs];
};
/** Fail the probe unless the server logged a WARN that starts with prefix and ends with suffix. */
const expectWarn = (root, scenario, prefix, suffix = '') => {
  const f = path.join(root, 'logs', 'server.log');
  const warns = [];
  for (const l of fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split(/\r?\n/) : []) {
    let j;
    try { j = JSON.parse(l); } catch { continue; }
    if (j.level === 'WARN') warns.push(String(j.msg));
  }
  if (!warns.some(w => w.startsWith(prefix) && w.endsWith(suffix))) {
    failures.push(`${scenario}: no WARN ${JSON.stringify(prefix + (suffix ? '…' + suffix : ''))}; catalog WARNs: ${JSON.stringify(warns.filter(w => w.includes('catalog')))}`);
  }
};
const STALE = 'Under the sqlite backend they are not the source of truth and may be stale.';
const listCount = o => o.ok ? (o.body?.items?.length ?? o.body?.count ?? o.body?.total) : null;

const ADD = ['index_add', { entry: { id: 'ro-delta', title: 'Delta added', body: 'Added through MCP in the writable build.', priority: 50, audience: 'all', requirement: 'recommended', categories: ['probe'] }, lax: true }];
const LIST = ['index_dispatch', { action: 'list' }];

async function buildState(root, extra = {}) {
  const { out } = await session(envFor(root, { INDEX_SERVER_MUTATION: '1', ...extra }), root, [LIST, ADD, LIST]);
  return { listBefore: listCount(outcome(out[0])), add: outcome(out[1]).ok, listAfter: listCount(outcome(out[2])) };
}

const report = {};
const failures = [];
const cleanup = [];
try {
  // S1 + S2
  {
    const root = newRoot('s2'); cleanup.push(root);
    const build = await buildState(root);
    const before = snapshot(root, exempt);
    const { out } = await session(envFor(root, { INDEX_SERVER_MUTATION: '0' }), root, [
      LIST,
      ['index_search', { keywords: ['backoff'], mode: 'keyword' }],
      ['index_dispatch', { action: 'get', id: 'ro-delta' }],
      ['usage_track', { id: 'ro-alpha', action: 'applied' }],
      ADD,
      ['index_dispatch', { action: 'remove', ids: ['ro-alpha'] }],
    ]);
    const o = out.map(outcome);
    const after = snapshot(root, exempt);
    report.S1_build = build;
    report.S2_readonly = {
      list: listCount(o[0]), keywordSearchHits: o[1].body?.results?.length ?? null, getAddedEntry: o[2].ok,
      usage_track: o[3].ok ? 'accepted' : `refused (${o[3].reason ?? o[3].text})`,
      index_add: o[4].ok ? 'accepted' : `refused (${o[4].reason ?? o[4].text})`,
      dispatchRemove: o[5].ok ? 'accepted' : `refused (${o[5].reason ?? o[5].text})`,
      filesUnderRootExceptLogsMetrics: diffSnap(before, after),
      dataFilesAfter: Object.keys(after).filter(k => k.startsWith('state/data/')),
    };
  }
  // S3: no index.db
  {
    const root = newRoot('s3'); cleanup.push(root);
    const before = snapshot(root, exempt);
    const { out, stderr } = await session(envFor(root, { INDEX_SERVER_MUTATION: '0' }), root, [LIST]);
    const after = snapshot(root, exempt);
    const dbPath = path.join(root, 'state', 'data', 'index.db');
    const logs = logEvidence(root, /sqlite|index\.db|store|read-only|MUTATION/i);
    report.S3_no_db = {
      list: listCount(outcome(out[0])), servedIds: (outcome(out[0]).body?.items ?? []).map(i => i.id),
      indexDbCreated: fs.existsSync(dbPath),
      files: diffSnap(before, after),
      logs,
      stderrBytes: stderr.length,
    };
    expectWarn(root, 'S3 (#764)', `[storage] catalog DB ${dbPath} does not exist; using the JSON catalog files: ${path.join(root, 'catalog')}. ${STALE} To fix: start once with INDEX_SERVER_MUTATION=1, or fix INDEX_SERVER_SQLITE_PATH.`);
    if (fs.existsSync(dbPath)) failures.push('S3: index.db was created');
  }
  // S4: index.db without instructions table
  {
    const root = newRoot('s4'); cleanup.push(root);
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(root, 'state', 'data', 'index.db'));
    db.exec('CREATE TABLE unrelated (x INTEGER)');
    db.close();
    const before = snapshot(root, exempt);
    const { out } = await session(envFor(root, { INDEX_SERVER_MUTATION: '0' }), root, [LIST]);
    const after = snapshot(root, exempt);
    const o = outcome(out[0]);
    report.S4_no_instructions_table = { list: o.ok ? listCount(o) : null, outcome: o.ok ? 'ok' : o.text, servedIds: (o.body?.items ?? []).map(i => i.id), files: diffSnap(before, after), logs: logEvidence(root, /sqlite|index\.db|store|instructions table|MUTATION/i) };
    expectWarn(root, 'S4 (#769 read rule)', `[storage] catalog DB ${path.join(root, 'state', 'data', 'index.db')} could not be opened (tried twice): `,
      `; using the JSON catalog files: ${path.join(root, 'catalog')}. ${STALE} To fix: fix INDEX_SERVER_SQLITE_PATH, or make sure the file is a readable SQLite DB that no other process holds locked.`);
  }
  // S6: MUTATION=1 with an index.db that is not a database (#769, the writable case)
  {
    const root = newRoot('s6'); cleanup.push(root);
    const dbPath = path.join(root, 'state', 'data', 'index.db');
    fs.writeFileSync(dbPath, 'this is not a sqlite database'.repeat(200));
    const before = snapshot(root, exempt);
    const { out } = await session(envFor(root, { INDEX_SERVER_MUTATION: '1' }), root, [LIST, ADD]);
    const after = snapshot(root, exempt);
    const [list, add] = out.map(outcome);
    report.S6_writable_unopenable_db = {
      list: listCount(list), servedIds: (list.body?.items ?? []).map(i => i.id),
      index_add: add.ok ? 'accepted' : { error: add.body?.error ?? add.text, errorCode: add.body?.errorCode, message: add.body?.message },
      deltaJsonWritten: fs.existsSync(path.join(root, 'catalog', 'ro-delta.json')),
      files: diffSnap(before, after),
      logs: logEvidence(root, /catalog DB|index\.db/i),
    };
    if (add.ok) failures.push('S6: index_add was accepted against an unopenable DB');
    else if (add.body?.errorCode !== 'catalog_store_unavailable') failures.push(`S6: index_add errorCode ${JSON.stringify(add.body?.errorCode)}, expected catalog_store_unavailable`);
    if (report.S6_writable_unopenable_db.deltaJsonWritten) failures.push('S6: the refused write landed in catalog/ro-delta.json');
    const touched = Object.entries(diffSnap(before, after)).filter(([k]) => k !== 'unchanged').flatMap(([, v]) => v).filter(k => k.startsWith('catalog/') || k.startsWith('state/data/index.db'));
    if (touched.length) failures.push(`S6: catalog or index.db files changed: ${touched.join(', ')}`);
  }
  // S5: semantic
  if (flag('semantic')) {
    const sem = { INDEX_SERVER_SEMANTIC_ENABLED: '1' };
    const q = (t) => ['index_search', { searchString: t, mode: 'semantic' }];
    const searches = [q('how should clients retry failed requests'), q('when to invalidate a cache'), q('stop logs from filling the disk')];
    const MISS = /Embedding cache MISS/;
    // a) no embeddings.db
    {
      const root = newRoot('s5a'); cleanup.push(root);
      await buildState(root);
      const before = snapshot(root, exempt);
      const { out } = await session(envFor(root, { INDEX_SERVER_MUTATION: '0', ...sem }), root, searches);
      const after = snapshot(root, exempt);
      report.S5a_semantic_no_embeddings = { searches: out.length, searchesOk: out.map(outcome).filter(x => x.ok).length, embedPasses: logLines(root, MISS), top1: out.map(m => outcome(m).body?.results?.[0]?.instructionId), files: diffSnap(before, after) };
    }
    // b) embeddings built by a writable run
    {
      const root = newRoot('s5b'); cleanup.push(root);
      await buildState(root);
      await session(envFor(root, { INDEX_SERVER_MUTATION: '1', ...sem }), root, [q('warm the embedding store')]);
      const missesAfterBuild = logLines(root, MISS);
      const before = snapshot(root, exempt);
      const { out } = await session(envFor(root, { INDEX_SERVER_MUTATION: '0', ...sem }), root, searches);
      const after = snapshot(root, exempt);
      report.S5b_semantic_prebuilt = { embeddingsDbExists: fs.existsSync(path.join(root, 'state', 'data', 'embeddings.db')), searchesOk: out.map(outcome).filter(x => x.ok).length, embedPassesUnderReadOnly: logLines(root, MISS) - missesAfterBuild, top1: out.map(m => outcome(m).body?.results?.[0]?.instructionId), files: diffSnap(before, after) };
    }
    // c) corrupt embeddings.db
    {
      const root = newRoot('s5c'); cleanup.push(root);
      await buildState(root);
      fs.writeFileSync(path.join(root, 'state', 'data', 'embeddings.db'), 'this is not a sqlite database'.repeat(200));
      const before = snapshot(root, exempt);
      const { out } = await session(envFor(root, { INDEX_SERVER_MUTATION: '0', ...sem }), root, searches.slice(0, 2));
      const after = snapshot(root, exempt);
      report.S5c_semantic_corrupt_embeddings = { searchesOk: out.map(outcome).filter(x => x.ok).length, embedPasses: logLines(root, MISS), quarantineFiles: Object.keys(after).filter(k => /corrupt|quarantine/i.test(k)), files: diffSnap(before, after), logs: logEvidence(root, /embedding|sqlite-vec|JSON|corrupt|quarantine/i) };
    }
  }
} finally {
  if (!flag('keep')) for (const r of cleanup) { try { fs.rmSync(r, { recursive: true, force: true }); } catch { /* best effort */ } }
}

if (flag('json')) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
else for (const [k, v] of Object.entries(report)) console.log(`${k}: ${JSON.stringify(v)}`);
for (const f of failures) console.error(`FAIL ${f}`);
if (failures.length) process.exitCode = 1;
