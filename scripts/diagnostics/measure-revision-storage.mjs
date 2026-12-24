#!/usr/bin/env node
// Revision-history storage probe (epic #668, design slice S0). Measures, does
// not estimate. Every number in specs/internal/design_668_revision_history.md comes from
// one of these subcommands:
//
//   fields    [--schema <instruction.schema.json>]
//             Classifies every persisted property of the canonical schema into
//             key / content / snapshot / lifecycle / telemetry (§4 of the doc)
//             and exits 1 if a property is unclassified, or a classified name
//             is missing from the schema. Prototype of the S2 guard test.
//   snapshot  --from <index.db | instructions dir> --out <catalog.json> [--at <ISO>]
//             Read-only copy of the active entries. A sqlite source is copied
//             with VACUUM INTO from a readOnly connection first, so the live
//             file (and its WAL) is never opened for write. --at overrides the
//             state time (default: newest mtime of the db and its -wal).
//   census    --catalog <catalog.json> [--json]
//             Per-entry snapshot size (canonical JSON of the §4 snapshot
//             projection), its deflate-raw size, body size, and the changeLog-derived edit rate.
//   editrate  --catalogs <a.json,b.json,...>
//             Diffs consecutive distinct catalog states by content-projection
//             hash: entries changed / added / removed per day, how many changed
//             only outside the projection (would be no-op captures), and the
//             changeLog-predicted count for the same window (calibration).
//   project   --catalog <catalog.json> [--multiplier <k>] [--json]
//             Retained revisions and bytes under the 50 / 365 d / 1000 policy
//             at 1 and 3 years, at the measured catalog size and scaled to 1.6k
//             and 10k entries, for the measured rate, k x the measured rate,
//             uniform weekly / daily editing, and a saturated hard cap.
//   sqlite    --catalog <catalog.json> [--revs <n>] [--iters <n>] [--dist <dir>]
//             Builds a scratch index.db from the server's own DDL, PRAGMAS and
//             FTS5 triggers (dist/services/storage/sqliteSchema.js) plus the
//             proposed instruction_revisions table, both rowid and WITHOUT
//             ROWID. Times today's write vs the proposed CAS+capture
//             transaction, fills <n> revisions per entry, and reports bytes on
//             disk per revision and listRevisions/getRevision latency. Also
//             checks that capture never touches instructions_fts.
//
// Nothing here writes to a live index or state root: every inherited
// INDEX_SERVER_* variable is dropped first, and scratch files go under
// os.tmpdir(). The one exception is `snapshot --out`, which writes the catalog
// copy to the path given (it holds full entry content: keep it out of git).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
for (const k of Object.keys(process.env)) if (k.startsWith('INDEX_SERVER_')) delete process.env[k];
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'measure-revision-storage-'));

// ── §4 field classification ─────────────────────────────────────────────────
// These lists and the absent rule below mirror CONTENT_FIELD_CLASS and
// projectContent in src/services/storage/contentRevision.ts; that table wins.
// key:       identity, never a change by itself
// content:   the canonical content projection; a change here is a revision
// snapshot:  carried in every revision snapshot, but a change here alone is not
//            a revision (derived from content, or server bookkeeping)
// lifecycle: archive state; recorded as timeline events, not snapshot content
// telemetry: usage/signal data; never in a snapshot, never a revision
export const FIELD_CLASSES = {
  key: ['id'],
  content: [
    'title', 'body', 'rationale', 'priority', 'audience', 'requirement',
    'categories', 'primaryCategory', 'contentType', 'deprecatedBy', 'riskScore',
    'reviewIntervalDays', 'workspaceId', 'userId', 'teamIds', 'version', 'status',
    'owner', 'priorityTier', 'classification', 'lastReviewedAt', 'nextReviewDue',
    'changeLog', 'supersedes', 'semanticSummary', 'sourceWorkspace',
    'createdByAgent', 'links', 'extensions',
  ],
  snapshot: ['sourceHash', 'schemaVersion', 'createdAt', 'updatedAt', 'contentRevision'],
  lifecycle: ['archivedAt', 'archivedBy', 'archiveReason', 'archiveSource', 'restoreEligible'],
  telemetry: [
    'usageCount', 'retrievedCount', 'appliedCount', 'firstSeenTs', 'lastUsedAt',
    'lastRetrievedAt', 'lastAppliedAt', 'signalHistory', 'lastSignaledAt',
  ],
};
// Classified ahead of the schema: S1 adds contentRevision to the schema.
const NOT_YET_IN_SCHEMA = new Set(['contentRevision']);

const SNAPSHOT_FIELDS = [...FIELD_CLASSES.key, ...FIELD_CLASSES.content, ...FIELD_CLASSES.snapshot];

// ── helpers ─────────────────────────────────────────────────────────────────
function args() {
  const out = { _: [] };
  const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i++) {
    if (a[i].startsWith('--')) {
      const k = a[i].slice(2);
      const v = a[i + 1] && !a[i + 1].startsWith('--') ? a[++i] : true;
      out[k] = v;
    } else out._.push(a[i]);
  }
  return out;
}
/** Canonical JSON: object keys sorted recursively, array order kept. Below the
 *  top level, null and [] are content; only an undefined object value is
 *  dropped, as JSON drops it. The top-level absent rule is in pick(). */
export function canonicalJson(v) {
  if (Array.isArray(v)) return '[' + v.map(x => canonicalJson(x === undefined ? null : x)).join(',') + ']';
  if (v && typeof v === 'object') {
    const keys = Object.keys(v).filter(k => v[k] !== undefined).sort();
    return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalJson(v[k])).join(',') + '}';
  }
  return JSON.stringify(v);
}
const sha256 = s => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
/** S1's absent rule, top level only: undefined, null and [] are dropped (the
 *  backends round-trip empty arrays differently). */
const absent = x => x === undefined || x === null || (Array.isArray(x) && x.length === 0);
const pick = (e, fields) => { const o = {}; for (const f of fields) if (!absent(e[f])) o[f] = e[f]; return o; };
export const projectContent = e => pick(e, FIELD_CLASSES.content);
export const projectSnapshot = e => pick(e, SNAPSHOT_FIELDS);
const projectionHash = e => sha256(canonicalJson(projectContent(e)));
const bytes = s => Buffer.byteLength(s, 'utf8');
function pct(sorted, p) { if (!sorted.length) return 0; return sorted[Math.min(sorted.length - 1, Math.floor(p / 100 * sorted.length))]; }
function dist(values) {
  const s = [...values].sort((a, b) => a - b);
  const total = s.reduce((a, b) => a + b, 0);
  return { n: s.length, p50: pct(s, 50), p90: pct(s, 90), p99: pct(s, 99), max: s[s.length - 1] ?? 0, mean: s.length ? total / s.length : 0, total };
}
const fmtB = n => n >= 1e9 ? (n / 1e9).toFixed(2) + ' GB' : n >= 1e6 ? (n / 1e6).toFixed(2) + ' MB' : n >= 1e3 ? (n / 1e3).toFixed(1) + ' kB' : n + ' B';
const DAY = 86400e3, YEAR = 365 * DAY;
function readCatalog(p) { return JSON.parse(fs.readFileSync(p, 'utf8')); }

// ── fields ──────────────────────────────────────────────────────────────────
function cmdFields(o) {
  const schemaPath = o.schema || path.join(REPO_ROOT, 'schemas', 'instruction.schema.json');
  const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
  const props = Object.keys(schema.properties);
  const classOf = new Map();
  const dupes = [];
  for (const [cls, names] of Object.entries(FIELD_CLASSES)) for (const n of names) { if (classOf.has(n)) dupes.push(n); classOf.set(n, cls); }
  const unclassified = props.filter(p => !classOf.has(p));
  const missing = [...classOf.keys()].filter(n => !props.includes(n) && !NOT_YET_IN_SCHEMA.has(n));
  console.log(`schema: ${path.relative(REPO_ROOT, schemaPath)}  properties: ${props.length}`);
  for (const [cls, names] of Object.entries(FIELD_CLASSES)) {
    console.log(`  ${cls.padEnd(9)} ${names.length.toString().padStart(2)}  ${names.map(n => {
      const sm = schema.properties[n]?.['x-fieldClass'] === 'server-managed' ? '*' : '';
      return NOT_YET_IN_SCHEMA.has(n) && !props.includes(n) ? `${n}(S1)` : n + sm;
    }).join(', ')}`);
  }
  console.log('  (* = x-fieldClass server-managed in the schema)');
  // Cross-check against the existing server-managed annotation: no content
  // field may be server-managed, every telemetry/lifecycle field except
  // restoreEligible must be.
  const smContent = FIELD_CLASSES.content.filter(n => schema.properties[n]?.['x-fieldClass'] === 'server-managed');
  const nonSmExcluded = [...FIELD_CLASSES.telemetry, ...FIELD_CLASSES.lifecycle].filter(n => schema.properties[n] && schema.properties[n]['x-fieldClass'] !== 'server-managed');
  console.log(`  content fields marked server-managed: ${smContent.length ? smContent.join(', ') : 'none'}`);
  console.log(`  excluded fields NOT server-managed: ${nonSmExcluded.length ? nonSmExcluded.join(', ') : 'none'}`);
  let bad = false;
  if (unclassified.length) { console.log(`FAIL unclassified schema properties: ${unclassified.join(', ')}`); bad = true; }
  if (missing.length) { console.log(`FAIL classified but not in schema: ${missing.join(', ')}`); bad = true; }
  if (dupes.length) { console.log(`FAIL classified twice: ${dupes.join(', ')}`); bad = true; }
  if (bad) process.exit(1);
  console.log('OK every schema property is classified exactly once');
}

// ── snapshot ────────────────────────────────────────────────────────────────
const JSON_COLS = new Set(['categories', 'change_log', 'team_ids', 'links', 'extensions']);
const camel = s => s.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
function rowToEntry(row) {
  const e = {};
  for (const [k, v] of Object.entries(row)) {
    if (v === null || v === undefined) continue;
    if (JSON_COLS.has(k)) { try { e[camel(k)] = JSON.parse(v); } catch { e[camel(k)] = v; } }
    else e[camel(k)] = v;
  }
  return e;
}
function cmdSnapshot(o) {
  if (!o.from || !o.out) throw new Error('snapshot needs --from and --out');
  const src = path.resolve(o.from);
  let entries = [], archived = 0, at;
  if (fs.statSync(src).isDirectory()) {
    for (const f of fs.readdirSync(src)) {
      if (!f.endsWith('.json') || f.startsWith('_') || f.startsWith('.')) continue;
      try { const e = JSON.parse(fs.readFileSync(path.join(src, f), 'utf8')); if (e && e.id && typeof e.body === 'string') entries.push(e); } catch { /* not an entry */ }
    }
    at = o.at || new Date(Math.max(...fs.readdirSync(src).map(f => fs.statSync(path.join(src, f)).mtimeMs))).toISOString();
  } else {
    const copy = path.join(SCRATCH, `snap-${Date.now()}.db`);
    const ro = new DatabaseSync(src, { readOnly: true });
    ro.exec(`VACUUM INTO '${copy.replace(/'/g, "''")}'`);
    ro.close();
    const db = new DatabaseSync(copy, { readOnly: true });
    entries = db.prepare('SELECT * FROM instructions ORDER BY id').all().map(rowToEntry);
    try { archived = db.prepare('SELECT count(*) AS n FROM instructions_archive').get().n; } catch { archived = 0; }
    db.close();
    const mt = [src, src + '-wal'].filter(p => fs.existsSync(p)).map(p => fs.statSync(p).mtimeMs);
    at = o.at || new Date(Math.max(...mt)).toISOString();
  }
  const catalogHash = sha256(entries.map(e => e.id + ':' + projectionHash(e)).sort().join('\n'));
  fs.writeFileSync(o.out, JSON.stringify({ source: path.basename(path.dirname(src)) + '/' + path.basename(src), takenAt: at, archived, catalogHash, entries }));
  console.log(`snapshot: ${entries.length} active, ${archived} archived, at ${at}, projection-catalog sha256 ${catalogHash.slice(0, 12)} -> ${o.out}`);
}

// ── census ──────────────────────────────────────────────────────────────────
function entryStats(c) {
  const now = Date.parse(c.takenAt);
  return c.entries.map(e => {
    const snap = canonicalJson(projectSnapshot(e));
    const created = Date.parse(e.createdAt) || now;
    const ageMs = Math.max(30 * DAY, now - created); // floor: avoid inflating rates of brand-new entries
    const cl = Array.isArray(e.changeLog) ? e.changeLog : [];
    const edits = Math.max(0, cl.length - 1);
    const editsLast365 = cl.slice(1).filter(x => now - Date.parse(x.changedAt) < YEAR).length;
    return { id: e.id, snapBytes: bytes(snap), deflateBytes: zlib.deflateRawSync(Buffer.from(snap, 'utf8')).length, bodyBytes: bytes(e.body || ''), fullBytes: bytes(JSON.stringify(e)), edits, editsLast365, ageDays: (now - created) / DAY, ratePerYear: edits / (ageMs / YEAR) };
  });
}
function cmdCensus(o) {
  const c = readCatalog(o.catalog);
  const s = entryStats(c);
  const res = {
    source: c.source, takenAt: c.takenAt, entries: s.length, archived: c.archived,
    snapshotBytes: dist(s.map(x => x.snapBytes)), deflatedSnapshotBytes: dist(s.map(x => x.deflateBytes)), bodyBytes: dist(s.map(x => x.bodyBytes)),
    fullRecordBytes: dist(s.map(x => x.fullBytes)),
    changeLogEdits: dist(s.map(x => x.edits)), editsLast365: dist(s.map(x => x.editsLast365)),
    ratePerYear: dist(s.map(x => x.ratePerYear)), ageDays: dist(s.map(x => x.ageDays)),
    entriesWithAnyEdit: s.filter(x => x.edits > 0).length,
    entriesOver50InLast365: s.filter(x => x.editsLast365 > 50).length,
  };
  if (o.json) { console.log(JSON.stringify(res, null, 2)); return; }
  console.log(`catalog ${c.source} at ${c.takenAt}: ${res.entries} active, ${res.archived} archived`);
  const row = (name, d, f = fmtB) => console.log(`  ${name.padEnd(26)} p50 ${f(d.p50)}  p90 ${f(d.p90)}  p99 ${f(d.p99)}  max ${f(d.max)}  mean ${f(Math.round(d.mean))}  total ${f(d.total)}`);
  row('snapshot bytes', res.snapshotBytes); row('snapshot bytes, deflated', res.deflatedSnapshotBytes); row('body bytes', res.bodyBytes); row('full record bytes', res.fullRecordBytes);
  const n = v => (Math.round(v * 100) / 100).toString();
  row('changeLog edits (lifetime)', res.changeLogEdits, n); row('changeLog edits (365 d)', res.editsLast365, n);
  row('edits / entry / year', res.ratePerYear, n); row('entry age (days)', res.ageDays, n);
  console.log(`  entries with >=1 recorded edit: ${res.entriesWithAnyEdit}; with >50 edits in the last 365 d: ${res.entriesOver50InLast365}`);
}

// ── editrate ────────────────────────────────────────────────────────────────
function cmdEditrate(o) {
  const cats = String(o.catalogs).split(',').map(readCatalog).sort((a, b) => Date.parse(a.takenAt) - Date.parse(b.takenAt));
  const distinct = [];
  for (const c of cats) if (!distinct.length || distinct[distinct.length - 1].catalogHash !== c.catalogHash || canonicalJson(distinct[distinct.length - 1].entries.map(e => e.updatedAt)) !== canonicalJson(c.entries.map(e => e.updatedAt))) distinct.push(c);
  console.log(`${cats.length} catalogs, ${distinct.length} distinct states`);
  let totChanged = 0, totAdded = 0, totRemoved = 0, totNoop = 0, totPred = 0, totDays = 0;
  for (let i = 1; i < distinct.length; i++) {
    const a = distinct[i - 1], b = distinct[i];
    const A = new Map(a.entries.map(e => [e.id, e])), B = new Map(b.entries.map(e => [e.id, e]));
    let changed = 0, added = 0, removed = 0, noop = 0, predicted = 0;
    for (const [id, eb] of B) {
      const ea = A.get(id);
      if (!ea) { added++; continue; }
      if (projectionHash(ea) !== projectionHash(eb)) changed++;
      else if (canonicalJson(ea) !== canonicalJson(eb)) noop++;
    }
    for (const id of A.keys()) if (!B.has(id)) removed++;
    const t0 = Date.parse(a.takenAt), t1 = Date.parse(b.takenAt);
    for (const eb of B.values()) for (const x of (eb.changeLog || []).slice(1)) { const t = Date.parse(x.changedAt); if (t > t0 && t <= t1) predicted++; }
    const days = (t1 - t0) / DAY;
    totChanged += changed; totAdded += added; totRemoved += removed; totNoop += noop; totPred += predicted; totDays += days;
    console.log(`  ${a.takenAt.slice(0, 16)} -> ${b.takenAt.slice(0, 16)} (${days.toFixed(2)} d): content-changed ${changed}, added ${added}, removed ${removed}, changed outside projection only ${noop}, changeLog entries in window ${predicted}`);
  }
  const n = distinct.length ? distinct[distinct.length - 1].entries.length : 0;
  console.log(`  total over ${totDays.toFixed(2)} d: content-changed ${totChanged}, added ${totAdded}, removed ${totRemoved}, outside-projection-only ${totNoop}, changeLog-predicted ${totPred}`);
  if (totDays > 0 && n) {
    console.log(`  observed: ${(totChanged / totDays).toFixed(2)} content-changed entries/day = ${(totChanged / totDays * 365 / n).toFixed(2)} captures/entry/year (lower bound: two edits of one entry between snapshots count once)`);
    console.log(`  calibration: observed/changeLog-predicted = ${totPred ? (totChanged / totPred).toFixed(2) : 'n/a'}`);
  }
}

// ── project ─────────────────────────────────────────────────────────────────
const POLICY = { floor: 50, days: 365, cap: 1000 };
/** Steady-state retained historical revisions for one entry under the union policy. */
export function retained(lifetimeEdits, editsLastWindow, p = POLICY) {
  return Math.min(lifetimeEdits, p.cap, Math.max(p.floor, editsLastWindow));
}
function cmdProject(o) {
  const c = readCatalog(o.catalog);
  const s = entryStats(c);
  const k = Number(o.multiplier || 1);
  const n0 = s.length;
  const meanSnap = s.reduce((a, x) => a + x.snapBytes, 0) / n0;
  const scenarios = [
    ['changeLog rate', x => x.ratePerYear],
    [`${k} x changeLog rate`, x => x.ratePerYear * k],
    ['uniform weekly (52/yr)', () => 52],
    ['uniform daily (365/yr)', () => 365],
    ['every entry at hard cap', () => Infinity],
  ];
  const rows = [];
  for (const [name, rate] of scenarios) {
    for (const years of [1, 3]) {
      let revs = 0, b = 0;
      for (const x of s) {
        const r = rate(x);
        const life = r === Infinity ? POLICY.cap : r * years;
        const last = r === Infinity ? POLICY.cap : r * Math.min(years, 1);
        const keep = Math.floor(retained(life, last));
        revs += keep; b += keep * x.snapBytes;
      }
      rows.push({ scenario: name, years, revisions: revs, bytes: b, per1600: b / n0 * 1600, per10k: b / n0 * 10000, files10k: revs / n0 * 10000 });
    }
  }
  const worst = { body: 50000, snapOverhead: Math.round(meanSnap - s.reduce((a, x) => a + x.bodyBytes, 0) / n0) };
  if (o.json) { console.log(JSON.stringify({ entries: n0, meanSnapshotBytes: meanSnap, rows, worst }, null, 2)); return; }
  console.log(`catalog ${c.source}: ${n0} entries, mean snapshot ${fmtB(Math.round(meanSnap))}; policy floor ${POLICY.floor} / ${POLICY.days} d / cap ${POLICY.cap}`);
  console.log('  scenario                    yrs  revisions   bytes(catalog)   bytes@1.6k   bytes@10k   revision files@10k');
  for (const r of rows) console.log(`  ${r.scenario.padEnd(27)} ${String(r.years).padStart(3)}  ${String(r.revisions).padStart(9)}   ${fmtB(r.bytes).padStart(12)}   ${fmtB(r.per1600).padStart(10)}   ${fmtB(r.per10k).padStart(9)}   ${Math.round(r.files10k).toLocaleString('en-US').padStart(12)}`);
  console.log(`  one abusive entry at the hard cap with a ${worst.body}-char body (bodyWarnLength default): ${POLICY.cap} x ~${fmtB(worst.body + worst.snapOverhead)} = ${fmtB(POLICY.cap * (worst.body + worst.snapOverhead))}`);
}

// ── sqlite ──────────────────────────────────────────────────────────────────
const REVISION_DDL = rowid => `
CREATE TABLE instruction_revisions (
  instruction_id   TEXT    NOT NULL,
  revision         INTEGER NOT NULL,
  op_id            TEXT    NOT NULL UNIQUE,
  captured_at      TEXT    NOT NULL,
  mutation_type    TEXT    NOT NULL,
  actor            TEXT,
  summary          TEXT,
  semantic_version TEXT,
  source_hash      TEXT    NOT NULL,
  projection_hash  TEXT    NOT NULL,
  snapshot_hash    TEXT    NOT NULL,
  prev_hash        TEXT,
  snapshot_bytes   INTEGER NOT NULL,
  snapshot         TEXT    NOT NULL${rowid ? ',\n  UNIQUE (instruction_id, revision)\n)' : ',\n  PRIMARY KEY (instruction_id, revision)\n) WITHOUT ROWID'};
CREATE INDEX idx_instruction_revisions_captured_at ON instruction_revisions(captured_at);`;

function timeit(fn) { const t = process.hrtime.bigint(); fn(); return Number(process.hrtime.bigint() - t) / 1e6; }
const ms = d => `p50 ${d.p50.toFixed(3)} ms  p90 ${d.p90.toFixed(3)}  p99 ${d.p99.toFixed(3)}  max ${d.max.toFixed(3)}`;

async function cmdSqlite(o) {
  const distDir = path.resolve(o.dist || path.join(REPO_ROOT, 'dist'));
  const schemaMod = await import(pathToFileURL(path.join(distDir, 'services', 'storage', 'sqliteSchema.js')).href);
  const { INSTRUCTIONS_DDL, FTS5_DDL, PRAGMAS } = schemaMod;
  const c = readCatalog(o.catalog);
  const revs = Number(o.revs || 50), iters = Number(o.iters || 2000);
  for (const variant of ['rowid', 'without-rowid']) {
    const file = path.join(SCRATCH, `rev-${variant}.db`);
    const db = new DatabaseSync(file);
    db.exec(PRAGMAS); db.exec(INSTRUCTIONS_DDL); db.exec(FTS5_DDL);
    db.exec('ALTER TABLE instructions ADD COLUMN content_revision INTEGER NOT NULL DEFAULT 1');
    db.exec(REVISION_DDL(variant === 'rowid'));
    const cols = db.prepare('PRAGMA table_info(instructions)').all().map(r => r.name);
    const toRow = e => cols.map(col => {
      const v = e[camel(col)];
      if (v === undefined || v === null) return col === 'content_revision' ? 1 : null;
      return typeof v === 'object' ? JSON.stringify(v) : (typeof v === 'boolean' ? (v ? 1 : 0) : v);
    });
    const insertSql = `INSERT OR REPLACE INTO instructions (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`;
    const ins = db.prepare(insertSql);
    db.exec('BEGIN'); for (const e of c.entries) ins.run(...toRow(e)); db.exec('COMMIT');
    const ftsBefore = db.prepare('SELECT count(*) AS n FROM instructions_fts').get().n;
    const getCur = db.prepare('SELECT * FROM instructions WHERE id = ?');
    const insRev = db.prepare(`INSERT INTO instruction_revisions (instruction_id, revision, op_id, captured_at, mutation_type, actor, summary, semantic_version, source_hash, projection_hash, snapshot_hash, prev_hash, snapshot_bytes, snapshot) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const lastHash = db.prepare('SELECT snapshot_hash FROM instruction_revisions WHERE instruction_id = ? ORDER BY revision DESC LIMIT 1');
    const cas = db.prepare('UPDATE instructions SET body = ?, source_hash = ?, updated_at = ?, content_revision = content_revision + 1 WHERE id = ? AND content_revision = ?');
    const entries = c.entries;
    let seq = 0;
    const captureOnce = (e, mutate) => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const cur = rowToEntry(getCur.get(e.id));
        const pre = projectSnapshot(cur);
        const snap = canonicalJson(pre);
        const prev = lastHash.get(e.id)?.snapshot_hash ?? null;
        insRev.run(e.id, cur.contentRevision, `op-${variant}-${++seq}`, new Date().toISOString(), 'patch', 'probe', null, cur.version ?? null, cur.sourceHash ?? '', projectionHash(cur), sha256(snap), prev, bytes(snap), snap);
        const body = cur.body.replace(/( \[rev \d+\])?$/, ` [rev ${mutate}]`);
        const r = cas.run(body, sha256(body), new Date().toISOString(), e.id, cur.contentRevision);
        if (r.changes !== 1) throw new Error('CAS lost');
        db.exec('COMMIT');
      } catch (err) { db.exec('ROLLBACK'); throw err; }
    };
    // Latency: today's write (INSERT OR REPLACE of the full row) vs CAS + capture.
    const today = [], proposed = [];
    for (let i = 0; i < iters; i++) {
      const e = entries[i % entries.length];
      const row = toRow({ ...rowToEntry(getCur.get(e.id)), body: e.body + ` [w ${i}]` });
      today.push(timeit(() => ins.run(...row)));
    }
    for (let i = 0; i < iters; i++) { const e = entries[i % entries.length]; proposed.push(timeit(() => captureOnce(e, i))); }
    // Fill to `revs` revisions per entry for size + read latency.
    const have = Math.floor(iters / entries.length);
    for (let r = have; r < revs; r++) for (const e of entries) captureOnce(e, 100000 + r);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const revCount = db.prepare('SELECT count(*) AS n FROM instruction_revisions').get().n;
    const rawSnap = db.prepare('SELECT sum(snapshot_bytes) AS b FROM instruction_revisions').get().b;
    const ftsAfter = db.prepare('SELECT count(*) AS n FROM instructions_fts').get().n;
    // A marker that exists only in history (the first fill round, since overwritten
    // in the current body) must not match; the current body's marker must (control).
    const histMarker = `rev ${100000 + have}`, curMarker = `rev ${100000 + revs - 1}`;
    const ftsCount = m => db.prepare(`SELECT count(*) AS n FROM instructions_fts WHERE instructions_fts MATCH ?`).get(`"${m}"`).n;
    const histRows = db.prepare('SELECT count(*) AS n FROM instruction_revisions WHERE snapshot LIKE ?').get(`%[${histMarker}]%`).n;
    const ftsHist = ftsCount(histMarker), ftsCur = ftsCount(curMarker);
    let dbstat = null;
    try { dbstat = db.prepare(`SELECT sum(pgsize) AS b FROM dbstat WHERE name IN ('instruction_revisions','idx_instruction_revisions_captured_at') OR name LIKE 'sqlite_autoindex_instruction_revisions%'`).get().b; } catch { dbstat = null; }
    const list = db.prepare('SELECT revision, op_id, captured_at, mutation_type, actor, summary, semantic_version, source_hash, snapshot_hash, prev_hash, snapshot_bytes FROM instruction_revisions WHERE instruction_id = ? ORDER BY revision DESC LIMIT 50');
    const get1 = db.prepare('SELECT snapshot FROM instruction_revisions WHERE instruction_id = ? AND revision = ?');
    const tl = [], tg = [];
    for (let i = 0; i < 2000; i++) { const e = entries[i % entries.length]; tl.push(timeit(() => list.all(e.id))); }
    for (let i = 0; i < 2000; i++) { const e = entries[i % entries.length]; tg.push(timeit(() => get1.get(e.id, 1 + (i % revs)))); }
    db.close();
    const fileBytes = fs.statSync(file).size;
    console.log(`[${variant}] ${entries.length} entries, ${revCount} revisions (${(revCount / entries.length).toFixed(1)}/entry)`);
    console.log(`  today's write (INSERT OR REPLACE, ${iters}x): ${ms(dist(today))}`);
    console.log(`  CAS + capture (BEGIN IMMEDIATE .. COMMIT, ${iters}x): ${ms(dist(proposed))}`);
    console.log(`  db file ${fmtB(fileBytes)}; revision table+indexes ${dbstat ? fmtB(dbstat) : 'n/a (no dbstat)'}; raw snapshot JSON ${fmtB(rawSnap)}; on-disk/raw ${dbstat ? (dbstat / rawSnap).toFixed(3) : 'n/a'}`);
    console.log(`  listRevisions(limit 50, no snapshot column): ${ms(dist(tl))}`);
    console.log(`  getRevision(full snapshot): ${ms(dist(tg))}`);
    console.log(`  instructions_fts rows before ${ftsBefore}, after ${ftsAfter}; history-only marker "${histMarker}": in ${histRows} revision rows, FTS matches ${ftsHist}; current marker "${curMarker}" (control): FTS matches ${ftsCur}`);
  }
}

// ── main ────────────────────────────────────────────────────────────────────
const o = args();
const cmd = o._[0];
const cmds = { fields: cmdFields, snapshot: cmdSnapshot, census: cmdCensus, editrate: cmdEditrate, project: cmdProject, sqlite: cmdSqlite };
try {
  if (!cmds[cmd]) { console.error(`usage: measure-revision-storage.mjs <${Object.keys(cmds).join('|')}> [options]`); process.exitCode = 2; }
  else await cmds[cmd](o);
} finally {
  fs.rmSync(SCRATCH, { recursive: true, force: true });
}
