#!/usr/bin/env node
/**
 * Epic #668 S12: revision-history capacity, measured on the REAL stores
 * against the S0 budget (specs/internal/design_668_revision_history.md §3, "Budget that
 * S12 must land inside"). S0's `measure-revision-storage.mjs sqlite` timed a
 * prototype transaction; this script drives the shipped SqliteStore and
 * JsonFileStore (bundled from src/ with esbuild, as the race and crash specs
 * do), so every number is the code S11 would turn on.
 *
 *   node scripts/diagnostics/measure-revision-capacity.mjs --catalog <catalog.json>
 *        [--revs 50] [--iters 2000] [--reads 2000] [--out <report.json>]
 *        [--budget-scale <k>] [--skip-json] [--synthetic <n>] [--cap <n>] [--at-cap <n>]
 *        [--lifetime <L>] [--skip-cap]
 *
 * --catalog is a `measure-revision-storage.mjs snapshot` file (it holds full
 * entry content: keep it under tmp/, out of git). --synthetic <n> builds n
 * entries with a body-size mix shaped like the S0 census instead (p50 ~2.5 kB,
 * p90 ~9.6 kB, p99 ~44 kB), for a run with no private catalog.
 * --budget-scale multiplies every budget limit (falsification: 0.001 must exit 1).
 *
 * Phases, each in a fresh scratch catalog under os.tmpdir():
 *   sqlite   seed; interleaved timing of today's write (the flag-off write:
 *            S1 CAS, no capture) against CAS + capture, same run; fill to
 *            --revs revisions per entry through store.write with capture;
 *            revision table + index bytes (dbstat) / raw snapshot JSON;
 *            listRevisions(limit 50) and getRevision latency.
 *   json     seed; fill to --revs per entry; listRevisions(limit 50) latency;
 *            startup recovery scan with no intents (recoverRevisionJournal).
 *   project  replay S0's one-year projection at the measured changeLog rate
 *            (min(lifetime, cap, max(floor, last 365 d)) captures per entry)
 *            through both stores and compare the stored snapshot bytes with
 *            S0's formula on the same catalog (budget: within ±25%).
 *   cap      one id edited --cap (1000) times with 50,000-char bodies;
 *            capture-write and listRevisions(50) latency at 50 and at --cap
 *            kept revisions (informational). Then --at-cap (300) more edits,
 *            each an at-cap capture (Morpheus R-A on #818: capture + one
 *            cap prune), interleaved with today's write (CAS, no capture) of
 *            a second id with the same body size. Budget (R-A 4, §3 "CAS +
 *            capture p99"): at-cap capture p99 <= today's p99 + 5 ms, per
 *            backend. --lifetime L (default --cap) first makes L - cap
 *            untimed at-cap edits, so the timed window starts at L lifetime
 *            edits: each at-cap edit appends a `pruned` anchor to the id's
 *            events, and the window must see the anchors a long-lived id has
 *            (Morpheus round 2 (1) on #818: L = 1,010 and 3,000).
 *            --skip-cap leaves it out.
 *
 * Exit 0: every metric inside budget. Exit 1: at least one outside (the table
 * says which). Exit 2: usage. Every inherited INDEX_SERVER_* variable is
 * dropped first; nothing outside os.tmpdir() is written except --out.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { buildSync } from 'esbuild';

const require = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
for (const k of Object.keys(process.env)) if (k.startsWith('INDEX_SERVER_')) delete process.env[k];
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'measure-revision-capacity-'));
// Keep every state write (logs, audit, usage) inside the scratch dir.
process.env.INDEX_SERVER_STATE_ROOT = path.join(SCRATCH, 'state');
process.env.INDEX_SERVER_DIR = path.join(SCRATCH, 'unused-catalog');
process.env.INDEX_SERVER_MUTATION = '1';
process.env.INDEX_SERVER_REVISION_HISTORY_ENABLED = '1';

function args() {
  const out = {};
  const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i++) {
    if (!a[i].startsWith('--')) { console.error(`unexpected argument ${a[i]}`); process.exit(2); }
    const k = a[i].slice(2);
    out[k] = a[i + 1] && !a[i + 1].startsWith('--') ? a[++i] : true;
  }
  return out;
}

const o = args();
if (!o.catalog && !o.synthetic) {
  console.error('usage: measure-revision-capacity.mjs --catalog <catalog.json> | --synthetic <n> [--revs 50] [--iters 2000] [--reads 2000] [--out f] [--budget-scale k] [--skip-json] [--cap n] [--at-cap n] [--lifetime L] [--skip-cap]');
  process.exit(2);
}
const REVS = Number(o.revs ?? 50);
const ITERS = Number(o.iters ?? 2000);
const READS = Number(o.reads ?? 2000);
const SCALE = Number(o['budget-scale'] ?? 1);

// ── helpers ─────────────────────────────────────────────────────────────────
const sha256 = s => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const fmtB = n => n >= 1e9 ? (n / 1e9).toFixed(2) + ' GB' : n >= 1e6 ? (n / 1e6).toFixed(2) + ' MB' : n >= 1e3 ? (n / 1e3).toFixed(1) + ' kB' : n + ' B';
function pct(sorted, p) { return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p / 100 * sorted.length))] : 0; }
function dist(values) {
  const s = [...values].sort((a, b) => a - b);
  return { n: s.length, p50: pct(s, 50), p90: pct(s, 90), p99: pct(s, 99), max: s[s.length - 1] ?? 0 };
}
function timeit(fn) { const t = process.hrtime.bigint(); fn(); return Number(process.hrtime.bigint() - t) / 1e6; }
const ms3 = d => `p50 ${d.p50.toFixed(3)} / p90 ${d.p90.toFixed(3)} / p99 ${d.p99.toFixed(3)} ms`;
function dirBytes(d) {
  let n = 0, files = 0;
  if (!fs.existsSync(d)) return { bytes: 0, files: 0 };
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) { const r = dirBytes(p); n += r.bytes; files += r.files; } else { n += fs.statSync(p).size; files++; }
  }
  return { bytes: n, files };
}

// ── the catalog ─────────────────────────────────────────────────────────────
const DAY = 86400e3, YEAR = 365 * DAY;
const POLICY = { floor: 50, cap: 1000 };
function syntheticCatalog(n) {
  // Body sizes shaped like the S0 census: mostly small, a long tail.
  const sizeAt = i => { const q = (i * 7919 % n) / n; return q < 0.5 ? 1500 + Math.round(q * 2000) : q < 0.9 ? 2500 + Math.round((q - 0.5) * 17500) : q < 0.99 ? 9600 + Math.round((q - 0.9) * 383000) : 44000 + Math.round((q - 0.99) * 600000); };
  const now = Date.now();
  const entries = [];
  for (let i = 0; i < n; i++) {
    const created = new Date(now - (30 + (i % 250)) * DAY).toISOString();
    const edits = i % 7 === 0 ? 1 + (i % 13) : 0;
    const changeLog = [{ version: '1.0.0', changedAt: created, summary: 'created' }];
    for (let k = 0; k < edits; k++) changeLog.push({ version: `1.0.${k + 1}`, changedAt: new Date(now - (k + 1) * 3 * DAY).toISOString(), summary: `edit ${k + 1}` });
    entries.push({ id: `cap-${String(i).padStart(5, '0')}`, title: `synthetic ${i}`, body: 'lorem ipsum dolor sit amet '.repeat(Math.ceil(sizeAt(i) / 27)).slice(0, sizeAt(i)),
      priority: 50, audience: 'all', requirement: 'optional', categories: ['capacity'], contentType: 'instruction', version: `1.0.${edits}`, changeLog, createdAt: created, updatedAt: created });
  }
  return { source: `synthetic(${n})`, takenAt: new Date(now).toISOString(), entries };
}
const catalog = o.catalog ? JSON.parse(fs.readFileSync(path.resolve(o.catalog), 'utf8')) : syntheticCatalog(Number(o.synthetic));
const takenAt = Date.parse(catalog.takenAt) || Date.now();

/** A catalog entry as a fresh record: no revision, schema 10, nothing the store assigns. */
function seedEntry(e) {
  const out = { ...e, schemaVersion: '10' };
  delete out.contentRevision;
  if (typeof out.sourceHash !== 'string' || !/^[0-9a-f]{64}$/.test(out.sourceHash)) out.sourceHash = sha256(out.body ?? '');
  return out;
}
/** A material edit: the body's trailing marker changes, nothing else grows. */
function edited(cur, tag) {
  const body = String(cur.body).replace(/( \[s12 [^\]]+\])?$/, ` [s12 ${tag}]`);
  return { ...cur, body, sourceHash: sha256(body), updatedAt: new Date().toISOString() };
}

// ── the stores, bundled from src/ (TS-10: the code that ships) ──────────────
const bundle = path.join(SCRATCH, 'stores.cjs');
buildSync({
  stdin: {
    contents: [
      "export { JsonFileStore } from './src/services/storage/jsonFileStore';",
      "export { SqliteStore } from './src/services/storage/sqliteStore';",
      "export { recoverRevisionJournal } from './src/services/storage/jsonRevisionJournal';",
      "export { projectSnapshot } from './src/services/storage/contentRevision';",
      "export { canonicalJson } from './src/services/storage/contentRevision';",
    ].join('\n'),
    resolveDir: REPO_ROOT, loader: 'ts',
  },
  bundle: true, platform: 'node', format: 'cjs', target: 'node22', outfile: bundle,
  external: ['node:sqlite'], nodePaths: [path.join(REPO_ROOT, 'node_modules')], logLevel: 'error',
});
const m = require(bundle);

const report = { catalog: catalog.source ?? o.catalog, entries: catalog.entries.length, takenAt: catalog.takenAt, revs: REVS, iters: ITERS, reads: READS,
  node: process.version, platform: `${os.platform()} ${os.release()}`, cpu: os.cpus()[0]?.model, budgetScale: SCALE, metrics: {} };
const entries = catalog.entries.map(seedEntry);
let opSeq = 0;
const capture = () => ({ opId: `s12cap-${++opSeq}`, mutationType: 'patch' });

// ── sqlite ──────────────────────────────────────────────────────────────────
function sqlitePhase() {
  const file = path.join(SCRATCH, 'sqlite', 'index.db');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const store = new m.SqliteStore(file);
  for (const e of entries) store.write(e, { createOnly: true });
  // Interleaved, same run: today's write (CAS, no capture) and CAS + capture, alternating ids.
  const today = [], capt = [];
  for (let i = 0; i < ITERS; i++) {
    const a = entries[(2 * i) % entries.length].id, b = entries[(2 * i + 1) % entries.length].id;
    const ca = store.get(a), cb = store.get(b);
    const na = edited(ca, `t${i}`), nb = edited(cb, `c${i}`);
    today.push(timeit(() => store.write(na, { expectedRevision: ca.contentRevision })));
    capt.push(timeit(() => store.write(nb, { expectedRevision: cb.contentRevision, capture: capture() })));
  }
  const tDist = dist(today), cDist = dist(capt);
  // Fill every entry to REVS kept revisions.
  const hist = store.revisions();
  for (const e of entries) {
    for (let have = hist.revisionNumbers(e.id).length; have < REVS; have++) {
      const cur = store.get(e.id);
      store.write(edited(cur, `f${have}`), { expectedRevision: cur.contentRevision, capture: capture() });
    }
  }
  store.close();
  const db = new DatabaseSync(file);
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const revCount = db.prepare('SELECT count(*) AS n FROM instruction_revisions').get().n;
  const raw = db.prepare('SELECT sum(snapshot_bytes) AS b, sum(length(CAST(snapshot AS BLOB))) AS s FROM instruction_revisions').get();
  const names = db.prepare("SELECT name FROM sqlite_master WHERE tbl_name = 'instruction_revisions'").all().map(r => r.name);
  const onDisk = db.prepare(`SELECT sum(pgsize) AS b FROM dbstat WHERE name IN (${names.map(() => '?').join(',')})`).get(...names).b;
  db.close();
  const reopened = new m.SqliteStore(file);
  const h = reopened.revisions();
  const tl = [], tg = [];
  for (let i = 0; i < READS; i++) { const id = entries[i % entries.length].id; tl.push(timeit(() => h.list(id, { limit: 50 }))); }
  const nums = new Map(entries.map(e => [e.id, h.revisionNumbers(e.id)]));
  for (let i = 0; i < READS; i++) { const id = entries[i % entries.length].id; const ns = nums.get(id); const n = ns[i % ns.length]; tg.push(timeit(() => h.get(id, n))); }
  reopened.close();
  const lDist = dist(tl), gDist = dist(tg);
  report.metrics.sqlite = { today: tDist, captured: cDist, revisions: revCount, perEntry: revCount / entries.length, rawSnapshotBytes: raw.b, storedSnapshotBytes: raw.s, revisionTableAndIndexBytes: onDisk, objects: names, list50: lDist, get: gDist, dbFileBytes: fs.statSync(file).size };
  console.log(`[sqlite] ${entries.length} entries, ${revCount} revisions (${(revCount / entries.length).toFixed(1)}/entry)`);
  console.log(`  today's write (CAS, no capture, ${ITERS}x): ${ms3(tDist)}`);
  console.log(`  CAS + capture (${ITERS}x, interleaved):      ${ms3(cDist)}`);
  console.log(`  revision table + indexes ${fmtB(onDisk)} (${names.join(', ')}); raw snapshot JSON ${fmtB(raw.b)}; ratio ${(onDisk / raw.b).toFixed(3)}`);
  console.log(`  listRevisions(limit 50): ${ms3(lDist)};  getRevision: ${ms3(gDist)}`);
}

// ── json ────────────────────────────────────────────────────────────────────
function jsonPhase() {
  const dir = path.join(SCRATCH, 'json');
  fs.mkdirSync(dir, { recursive: true });
  const store = new m.JsonFileStore(dir);
  for (const e of entries) store.write(e, { createOnly: true });
  const t0 = Date.now();
  const fill = [];
  for (const e of entries) {
    for (let have = 0; have < REVS; have++) {
      const cur = store.get(e.id);
      const next = edited(cur, `f${have}`);
      fill.push(timeit(() => store.write(next, { expectedRevision: cur.contentRevision, capture: capture() })));
    }
  }
  const fillSec = (Date.now() - t0) / 1000;
  store.close?.();
  const hist = new m.JsonFileStore(dir).revisionAccess().history;
  const tl = [];
  for (let i = 0; i < READS; i++) { const id = entries[i % entries.length].id; tl.push(timeit(() => hist.list(id, { limit: 50 }))); }
  const rec = [];
  for (let i = 0; i < 20; i++) rec.push(timeit(() => m.recoverRevisionJournal(dir)));
  const tree = dirBytes(path.join(dir, '.revisions'));
  const lDist = dist(tl), rDist = dist(rec), fDist = dist(fill);
  report.metrics.json = { captureWrite: fDist, fillSeconds: fillSec, list50: lDist, recoveryScan: rDist, revisionTree: tree };
  console.log(`[json] ${entries.length} entries x ${REVS} captured edits in ${fillSec.toFixed(1)} s; capture write ${ms3(fDist)}`);
  console.log(`  listRevisions(limit 50): ${ms3(lDist)};  startup recovery scan, no intents (20x): ${ms3(rDist)}`);
  console.log(`  .revisions tree ${fmtB(tree.bytes)} in ${tree.files} files`);
}

// ── projection replay ───────────────────────────────────────────────────────
function keptAtOneYear(e) {
  const cl = Array.isArray(e.changeLog) ? e.changeLog : [];
  const created = Date.parse(e.createdAt) || takenAt;
  const ageMs = Math.max(30 * DAY, takenAt - created);
  const rate = Math.max(0, cl.length - 1) / (ageMs / YEAR);
  return Math.floor(Math.min(rate, POLICY.cap, Math.max(POLICY.floor, rate)));
}
function projectPhase() {
  const plan = entries.map(e => ({ e, keep: keptAtOneYear(e) })).filter(p => p.keep > 0);
  // S0's formula on this catalog: keep x the entry's own snapshot size (canonical snapshot JSON).
  const predicted = plan.reduce((a, p) => a + p.keep * Buffer.byteLength(m.canonicalJson(m.projectSnapshot(p.e)), 'utf8'), 0);
  const revisions = plan.reduce((a, p) => a + p.keep, 0);
  const out = {};
  for (const backend of ['sqlite', 'json']) {
    if (backend === 'json' && o['skip-json']) continue;
    const base = path.join(SCRATCH, `project-${backend}`);
    fs.mkdirSync(base, { recursive: true });
    const store = backend === 'sqlite' ? new m.SqliteStore(path.join(base, 'index.db')) : new m.JsonFileStore(base);
    for (const e of entries) store.write(e, { createOnly: true });
    for (const p of plan) for (let k = 0; k < p.keep; k++) { const cur = store.get(p.e.id); store.write(edited(cur, `p${k}`), { expectedRevision: cur.contentRevision, capture: capture() }); }
    let stored;
    if (backend === 'sqlite') {
      store.close();
      const db = new DatabaseSync(path.join(base, 'index.db'));
      stored = db.prepare('SELECT sum(snapshot_bytes) AS b FROM instruction_revisions').get().b;
      db.close();
    } else stored = dirBytes(path.join(base, '.revisions')).bytes;
    out[backend] = stored;
  }
  report.metrics.project = { revisions, predictedBytes: predicted, storedBytes: out, s0DocumentedBytes: 62.3e6, s0DocumentedEntries: 603 };
  console.log(`[project] one year at the measured changeLog rate: ${revisions} revisions; S0 formula on this catalog ${fmtB(predicted)}; stored raw snapshot JSON: sqlite ${fmtB(out.sqlite)}${out.json !== undefined ? `, json files ${fmtB(out.json)}` : ''}`);
}

// ── one id at the hard cap ──────────────────────────────────────────────────
/**
 * Capture-write and listRevisions(50) latency for one id with max-size bodies, at 50 and at CAP kept
 * revisions (informational), then AT_CAP at-cap captures against today's write of the same body size.
 */
function capPhase() {
  const CAP = Number(o.cap ?? 1000);
  const AT_CAP = Number(o['at-cap'] ?? 300);
  const LIFETIME = Number(o.lifetime ?? CAP);
  if (!(LIFETIME >= CAP)) { console.error(`--lifetime ${o.lifetime} must be >= --cap ${CAP}`); process.exit(2); }
  const BODY = 50_000;
  const bodyOf = n => (`cap edit ${n} `.repeat(Math.ceil(BODY / 12))).slice(0, BODY);
  const out = {};
  for (const backend of ['sqlite', 'json']) {
    if (backend === 'json' && o['skip-json']) continue;
    const base = path.join(SCRATCH, `cap-${backend}`);
    fs.mkdirSync(base, { recursive: true });
    const store = backend === 'sqlite' ? new m.SqliteStore(path.join(base, 'index.db')) : new m.JsonFileStore(base);
    const id = 'cap-abuse';
    store.write(seedEntry({ id, title: 'cap', body: bodyOf(0), priority: 50, audience: 'all', requirement: 'optional', categories: ['capacity'], contentType: 'instruction', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }), { createOnly: true });
    const hist = () => (backend === 'sqlite' ? store.revisions() : store.revisionAccess().history);
    const at = {};
    const t0 = Date.now();
    for (let n = 1; n <= CAP; n++) {
      const cur = store.get(id);
      const next = { ...cur, body: bodyOf(n), sourceHash: sha256(bodyOf(n)) };
      const ms = timeit(() => store.write(next, { expectedRevision: cur.contentRevision, capture: capture() }));
      const kept = n; // one capture per edit; nothing prunes here
      for (const mark of [50, CAP]) if (kept > mark - 10 && kept <= mark) (at[mark] ??= { write: [], list: [] }).write.push(ms);
      if (kept === 50 || kept === CAP) for (let i = 0; i < 50; i++) at[kept].list.push(timeit(() => hist().list(id, { limit: 50 })));
    }
    // Untimed at-cap edits up to LIFETIME: the id's events gain one `pruned` anchor per edit.
    for (let n = CAP + 1; n <= LIFETIME; n++) {
      const cur = store.get(id);
      store.write({ ...cur, body: bodyOf(n), sourceHash: sha256(bodyOf(n)) }, { expectedRevision: cur.contentRevision, capture: capture() });
    }
    const loopSec = (Date.now() - t0) / 1000;
    // R-A 4: at-cap captures (each displaces one revision past the cap, so capture + one cap prune once
    // R-A lands), interleaved with today's write (CAS, no capture) of a second id with the same body size.
    const tid = 'cap-today';
    store.write(seedEntry({ id: tid, title: 'cap today', body: bodyOf(0), priority: 50, audience: 'all', requirement: 'optional', categories: ['capacity'], contentType: 'instruction', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }), { createOnly: true });
    const atCap = [], today = [];
    for (let k = 1; k <= AT_CAP; k++) {
      const cur = store.get(id);
      const next = { ...cur, body: bodyOf(LIFETIME + k), sourceHash: sha256(bodyOf(LIFETIME + k)) };
      atCap.push(timeit(() => store.write(next, { expectedRevision: cur.contentRevision, capture: capture() })));
      const tc = store.get(tid);
      const tn = { ...tc, body: bodyOf(LIFETIME + k), sourceHash: sha256(bodyOf(LIFETIME + k)) };
      today.push(timeit(() => store.write(tn, { expectedRevision: tc.contentRevision })));
    }
    const keptAfter = hist().revisionNumbers(id).length;
    store.close?.();
    out[backend] = { loopSeconds: loopSec, at: Object.fromEntries(Object.entries(at).map(([k, v]) => [k, { write: dist(v.write), list50: dist(v.list) }])),
      atCap: { capture: dist(atCap), today: dist(today), edits: AT_CAP, lifetime: LIFETIME, keptAfter } };
    console.log(`[cap ${backend}] ${LIFETIME} captured edits of one id with ${BODY}-char bodies in ${loopSec.toFixed(1)} s (cap ${CAP})`);
    for (const [k, v] of Object.entries(out[backend].at)) console.log(`  at ${k} kept: capture write ${ms3(v.write)}; listRevisions(50) ${ms3(v.list50)}`);
    console.log(`  ${AT_CAP} at-cap captures: ${ms3(out[backend].atCap.capture)}; today's write, same body size: ${ms3(out[backend].atCap.today)}; kept after: ${keptAfter} (cap ${CAP})`);
  }
  report.metrics.cap = out;
}

// ── budget ──────────────────────────────────────────────────────────────────
function verdicts() {
  const r = report.metrics;
  const rows = [];
  const add = (metric, budget, measured, ok, note = '') => rows.push({ metric, budget, measured, ok, note });
  const s = r.sqlite;
  if (s) {
    add('CAS + capture overhead over today\'s write, p50', `≤ +${(0.5 * SCALE).toFixed(3)} ms`, `${(s.captured.p50 - s.today.p50 >= 0 ? '+' : '')}${(s.captured.p50 - s.today.p50).toFixed(3)} ms`, s.captured.p50 - s.today.p50 <= 0.5 * SCALE);
    add('CAS + capture p99', `≤ today's p99 + ${(5 * SCALE).toFixed(3)} ms`, `${s.captured.p99.toFixed(3)} vs ${s.today.p99.toFixed(3)} ms (${(s.captured.p99 - s.today.p99 >= 0 ? '+' : '')}${(s.captured.p99 - s.today.p99).toFixed(3)})`, s.captured.p99 <= s.today.p99 + 5 * SCALE);
    const ratio = s.revisionTableAndIndexBytes / s.rawSnapshotBytes;
    add('SQLite revision bytes on disk ÷ raw snapshot JSON', `≤ ${(1.3 * SCALE).toFixed(3)}`, ratio.toFixed(3), ratio <= 1.3 * SCALE);
    add(`listRevisions(50) p99 at ${REVS} revisions/entry (SQLite)`, `≤ ${(2 * SCALE).toFixed(3)} ms`, `${s.list50.p99.toFixed(3)} ms`, s.list50.p99 <= 2 * SCALE);
    add('getRevision p99 (SQLite)', `≤ ${(1 * SCALE).toFixed(3)} ms`, `${s.get.p99.toFixed(3)} ms`, s.get.p99 <= 1 * SCALE);
  }
  const j = r.json;
  if (j) {
    add(`JSON listRevisions(50) p99 at ${entries.length} × ${REVS}`, `≤ ${(20 * SCALE).toFixed(3)} ms`, `${j.list50.p99.toFixed(3)} ms`, j.list50.p99 <= 20 * SCALE);
    add(`JSON startup recovery scan, no intents, at ${entries.length} × ${REVS} (max of 20)`, `≤ ${(200 * SCALE).toFixed(3)} ms`, `${j.recoveryScan.max.toFixed(3)} ms`, j.recoveryScan.max <= 200 * SCALE);
  }
  for (const [backend, c] of Object.entries(r.cap ?? {})) {
    const a = c.atCap;
    if (!a) continue;
    const sign = v => `${v >= 0 ? '+' : ''}${v.toFixed(3)}`;
    add(`at-cap capture (capture + cap prune) p99 vs today's p99, same body size, from ${a.lifetime} lifetime edits (${backend})`, `≤ today's p99 + ${(5 * SCALE).toFixed(3)} ms`,
      `${a.capture.p99.toFixed(3)} vs ${a.today.p99.toFixed(3)} ms (${sign(a.capture.p99 - a.today.p99)}); p50 ${a.capture.p50.toFixed(3)} vs ${a.today.p50.toFixed(3)} (${sign(a.capture.p50 - a.today.p50)}); n ${a.edits}; kept ${a.keptAfter}`,
      a.capture.p99 <= a.today.p99 + 5 * SCALE, 'Morpheus R-A 4 (#818)');
  }
  const p = r.project;
  if (p) {
    for (const [backend, stored] of Object.entries(p.storedBytes)) {
      const dev = stored / p.predictedBytes - 1;
      add(`one-year projection, measured rate, replayed (${backend})`, `within ±${(25 * SCALE).toFixed(1)}% of S0's formula on this catalog`, `${fmtB(stored)} vs ${fmtB(p.predictedBytes)} (${(dev * 100).toFixed(1)}%)`, Math.abs(dev) <= 0.25 * SCALE,
        backend === 'json' ? 'JSON stores files (record metadata + pretty JSON), so its bytes exceed raw snapshot JSON' : '');
    }
  }
  return rows;
}

try {
  sqlitePhase();
  if (!o['skip-json']) jsonPhase();
  projectPhase();
  if (!o['skip-cap']) capPhase();
  const rows = verdicts();
  report.verdicts = rows;
  console.log('\n| metric | budget | measured | verdict |\n|---|---|---|---|');
  for (const v of rows) console.log(`| ${v.metric} | ${v.budget} | ${v.measured} | ${v.ok ? 'inside' : '**OUTSIDE**'} |`);
  if (o.out) fs.writeFileSync(path.resolve(o.out), JSON.stringify(report, null, 2));
  const outside = rows.filter(v => !v.ok);
  if (outside.length) { console.log(`\n${outside.length} metric(s) OUTSIDE the S0 budget.`); process.exitCode = 1; }
  else console.log('\nEvery metric is inside the S0 budget.');
} finally {
  try { fs.rmSync(SCRATCH, { recursive: true, force: true }); } catch { /* Windows may hold a handle briefly */ }
}
