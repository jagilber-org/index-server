#!/usr/bin/env node
// Body-vector design probe (issue #676, absorbs the #647 spike). Measures, does
// not estimate. Every number in specs/internal/design_676_body_vectors.md comes from one
// of these subcommands:
//
//   snapshot  --from <index.db> --out <catalog.json>
//             Read-only copy of the active entries (id, title, semanticSummary,
//             body). Opens the DB with readOnly:true; never writes to it.
//   census    --catalog <catalog.json> [--json]
//             Token census with the server's own tokenizer: what reaches an
//             embedding today (title + semanticSummary, #716) vs the proposal,
//             entries over 512 tokens, and chunk counts per chunk size/overlap.
//   embed     --catalog <catalog.json> [--n 1000] [--all]
//             Embed time on CPU through dist/services/embeddingService.js
//             (the production embedText), per 1k chunks; --all re-embeds the
//             whole catalog (summary + every chunk) and times it.
//   dbsize    --catalog <catalog.json>
//             embeddings.db file size for today's schema and the proposed
//             chunk schema at 400 / 1.6k / 10k entries, chunk counts sampled
//             from the catalog's measured distribution.
//   latency   Query latency p50/p95: today's path (store.load() + JS cosine)
//             and in-memory JS cosine vs sqlite-vec KNN, at 2k / 20k / 100k
//             chunks. Synthetic vectors: both are exact scans, so the cost
//             does not depend on the vector values.
//   eval      --fixture <catalog.json> --queries <queries.json> [--json]
//             Offline prototype of chunk->entry score aggregation against the
//             #678 query set. First reproduces today's server numbers (the
//             validation gate), then scores each aggregation variant.
//   probe     --catalog <catalog.json> [--n 60] [--geometries a/b/c,...]
//             Deep-body known-answer probes built deterministically from the
//             catalog (one body sentence after a per-entry cut at token
//             540-939), scored per chunk geometry and aggregation.
//
// Geometry strings are <content tokens>/<overlap>/<max chunks per entry|none>.
//
// Common: --cache <dir> model cache (default: the #678 eval cache), --model
// <name> (default Xenova/all-MiniLM-L6-v2). Scratch files go under
// os.tmpdir(); nothing here writes to a live index or state root.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// Isolation, before any dist/ module loads: drop every inherited INDEX_SERVER_*
// variable and point the state root and log file into a temp dir, so loading
// the server's modules cannot write to a real state root or log (#689).
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'measure-body-vectors-'));
for (const k of Object.keys(process.env)) if (k.startsWith('INDEX_SERVER_')) delete process.env[k];
Object.assign(process.env, {
  INDEX_SERVER_STATE_ROOT: path.join(SCRATCH, 'state'),
  INDEX_SERVER_DIR: path.join(SCRATCH, 'instructions'),
  INDEX_SERVER_LOG_FILE: path.join(SCRATCH, 'server.log'),
  INDEX_SERVER_LOG_LEVEL: 'warn',
  INDEX_SERVER_MUTATION: '0',
  INDEX_SERVER_DASHBOARD: '0',
});
process.on('exit', () => { try { fs.rmSync(SCRATCH, { recursive: true, force: true }); } catch { /* best effort */ } });
const require = createRequire(path.join(REPO_ROOT, 'package.json'));
const args = process.argv.slice(2);
const cmd = args[0];
const opt = (name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : dflt; };
const flag = name => args.includes(`--${name}`);
const MODEL = opt('model', 'Xenova/all-MiniLM-L6-v2');
const CACHE = path.resolve(opt('cache', path.join(os.tmpdir(), 'index-server-eval-models')));

// Candidate chunk geometries (content tokens per chunk, overlap tokens). The
// model window is 512 incl. [CLS]/[SEP], so a chunk holds at most 510.
// 254 = the model's trained max_seq_length (256, sentence_bert_config.json)
// minus [CLS]/[SEP].
const GEOMETRIES = [[128, 16], [200, 32], [254, 32], [384, 48], [510, 64]];
const MAX_CHUNK_CAPS = [8, 16, 32, Infinity];

const pct = (sorted, p) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] : 0;
const sortNum = a => [...a].sort((x, y) => x - y);
const sum = a => a.reduce((s, x) => s + x, 0);
const out = obj => process.stdout.write(JSON.stringify(obj, null, 2) + '\n');

// Entries go through the server's own ClassificationService.normalize, as the
// loader does (indexLoader.ts): trimmed title/body, and a derived
// semanticSummary when it is missing, a bare heading or a title copy. Without
// this the offline ranking does not reproduce the server's.
function readCatalog(file) {
  const { ClassificationService } = require(path.join(REPO_ROOT, 'dist', 'services', 'classificationService.js'));
  const cls = new ClassificationService();
  const entries = JSON.parse(fs.readFileSync(file, 'utf8'));
  return entries.map(raw => {
    const e = cls.normalize({ ...raw, semanticSummary: raw.semanticSummary ?? undefined }, { preserveStoredSourceHash: true });
    return { id: e.id, title: e.title ?? '', semanticSummary: e.semanticSummary ?? '', body: e.body ?? '' };
  });
}

// Same derivation as embeddingTextFor() (src/services/embeddingService.ts).
const summaryText = e => [e.title, e.semanticSummary].join(' ');

async function loadTokenizer() {
  // Same specifier the server uses (embeddingService.ts dynamicImport).
  const t = await import('@huggingface/transformers');
  t.env.cacheDir = CACHE;
  t.env.allowRemoteModels = !flag('local-only');
  return t.AutoTokenizer.from_pretrained(MODEL, { cache_dir: CACHE });
}

// Content tokens (no [CLS]/[SEP]).
const contentTokens = (tok, text) => tok.encode(text, { add_special_tokens: false });

/** Token windows of `size` content tokens with `overlap`, at most `cap` windows. */
function windows(n, size, overlap, cap = Infinity) {
  if (n === 0) return [];
  const step = size - overlap;
  const w = [];
  for (let start = 0; start < n && w.length < cap; start += step) {
    w.push([start, Math.min(n, start + size)]);
    if (start + size >= n) break;
  }
  return w;
}

// ── snapshot ──────────────────────────────────────────────────────────────────
function snapshot() {
  const from = path.resolve(opt('from'));
  const to = path.resolve(opt('out'));
  const db = new DatabaseSync(from, { readOnly: true });
  try {
    const rows = db.prepare("SELECT id, title, semantic_summary AS semanticSummary, body FROM instructions WHERE archived_at IS NULL OR archived_at = '' ORDER BY id").all();
    fs.mkdirSync(path.dirname(to), { recursive: true });
    const text = JSON.stringify(rows);
    fs.writeFileSync(to, text);
    out({ from, out: to, entries: rows.length, sha256: crypto.createHash('sha256').update(text).digest('hex') });
  } finally {
    db.close();
  }
}

// ── census ────────────────────────────────────────────────────────────────────
async function census() {
  const catalog = readCatalog(opt('catalog'));
  const tok = await loadTokenizer();
  let chars = 0, summaryChars = 0, summaryCharsEmbedded = 0, tokensAll = 0, summaryTokensEmbedded = 0;
  const bodyTokens = [];
  const entryTokens = [];
  let summaryOver = 0;
  for (const e of catalog) {
    const s = summaryText(e);
    const st = contentTokens(tok, s).length;
    const bt = contentTokens(tok, e.body).length;
    chars += s.length + e.body.length;
    summaryChars += s.length;
    // A summary longer than 510 content tokens is truncated by the model; count
    // only the fraction that fits.
    summaryCharsEmbedded += st <= 510 ? s.length : Math.round(s.length * 510 / st);
    summaryTokensEmbedded += Math.min(st, 510);
    if (st > 510) summaryOver++;
    tokensAll += st + bt;
    bodyTokens.push(bt);
    entryTokens.push(st + bt);
  }
  const sortedBody = sortNum(bodyTokens);
  const sortedEntry = sortNum(entryTokens);
  const dist = a => ({ p50: pct(a, 50), p75: pct(a, 75), p90: pct(a, 90), p95: pct(a, 95), p99: pct(a, 99), max: a[a.length - 1] });
  const geometry = [];
  for (const [size, overlap] of GEOMETRIES) {
    for (const cap of MAX_CHUNK_CAPS) {
      let chunks = 0, covered = 0, capped = 0;
      const per = [];
      for (const bt of bodyTokens) {
        const w = windows(bt, size, overlap, cap);
        const full = windows(bt, size, overlap);
        if (w.length < full.length) capped++;
        chunks += w.length;
        per.push(w.length);
        covered += w.length ? w[w.length - 1][1] : 0;
      }
      const sp = sortNum(per);
      geometry.push({
        size, overlap, maxChunks: cap === Infinity ? 'none' : cap,
        totalChunks: chunks, chunksPerEntry: { p50: pct(sp, 50), p95: pct(sp, 95), max: sp[sp.length - 1] },
        entriesCapped: capped,
        bodyTokenCoverage: +(covered / Math.max(1, sum(bodyTokens))).toFixed(4),
      });
    }
  }
  const proposedCoverage = Object.fromEntries(geometry.filter(g => g.maxChunks === 'none' || g.maxChunks === 16).map(g => [`${g.size}/${g.overlap}/${g.maxChunks}`, +((summaryTokensEmbedded + g.bodyTokenCoverage * sum(bodyTokens)) / tokensAll).toFixed(4)]));
  const report = {
    catalog: opt('catalog'), entries: catalog.length, model: MODEL,
    chars: { total: chars, titleSummary: summaryChars, body: chars - summaryChars, embeddedToday: summaryCharsEmbedded, embeddedTodayShare: +(summaryCharsEmbedded / chars).toFixed(4) },
    tokens: { total: tokensAll, embeddedToday: summaryTokensEmbedded, embeddedTodayShare: +(summaryTokensEmbedded / tokensAll).toFixed(4), summariesOver510: summaryOver },
    bodyTokens: { total: sum(bodyTokens), ...dist(sortedBody), empty: bodyTokens.filter(x => x === 0).length },
    entryTokens: { ...dist(sortedEntry), over512: entryTokens.filter(x => x + 2 > 512).length, over2048: entryTokens.filter(x => x + 2 > 2048).length, over8192: entryTokens.filter(x => x + 2 > 8192).length },
    proposedTokenCoverage: proposedCoverage,
    geometry,
  };
  if (flag('json')) return out(report);
  console.log(`catalog ${report.catalog}: ${report.entries} entries, tokenizer ${MODEL}`);
  console.log(`chars: total ${chars}, title+summary ${summaryChars}, body ${chars - summaryChars}; reaching an embedding today ${summaryCharsEmbedded} (${(100 * report.chars.embeddedTodayShare).toFixed(1)}%)`);
  console.log(`tokens: total ${tokensAll}; embedded today ${summaryTokensEmbedded} (${(100 * report.tokens.embeddedTodayShare).toFixed(1)}%); summaries over 510 tokens: ${summaryOver}`);
  console.log(`body tokens: ${JSON.stringify(report.bodyTokens)}`);
  console.log(`entry tokens (title+summary+body): ${JSON.stringify(report.entryTokens)}`);
  console.log(`proposed token coverage (summary vector + chunks): ${JSON.stringify(proposedCoverage)}`);
  console.log('\n| chunk tokens | overlap | max chunks | total chunks | chunks/entry p50 | p95 | max | entries capped | body-token coverage |');
  console.log('|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const g of geometry) console.log(`| ${g.size} | ${g.overlap} | ${g.maxChunks} | ${g.totalChunks} | ${g.chunksPerEntry.p50} | ${g.chunksPerEntry.p95} | ${g.chunksPerEntry.max} | ${g.entriesCapped} | ${(100 * g.bodyTokenCoverage).toFixed(1)}% |`);
}

// ── embedding helpers ────────────────────────────────────────────────────────
// The production embedText (dist/services/embeddingService.js): same pipeline
// options, pooling and normalization as the server. Vectors are cached under
// os.tmpdir() by sha256(model, text) so repeated runs do not re-embed.
const VEC_CACHE_FILE = path.join(os.tmpdir(), 'index-server-676-vectors', `${MODEL.replace(/[^\w.-]+/g, '_')}.json`);
let vecCache;
function cacheGet(text) {
  if (!vecCache) vecCache = fs.existsSync(VEC_CACHE_FILE) ? JSON.parse(fs.readFileSync(VEC_CACHE_FILE, 'utf8')) : {};
  const k = crypto.createHash('sha256').update(`${MODEL}\0${text}`).digest('hex');
  const hit = vecCache[k];
  if (!hit) return { k, vec: undefined };
  // Buffer.from may return a view into a shared pool: copy exactly its bytes.
  const b = Buffer.from(hit, 'base64');
  return { k, vec: new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)) };
}
function cacheSave() {
  if (!vecCache) return;
  fs.mkdirSync(path.dirname(VEC_CACHE_FILE), { recursive: true });
  fs.writeFileSync(VEC_CACHE_FILE, JSON.stringify(vecCache));
}
let embedFn;
async function embed(text, { useCache = true } = {}) {
  if (!embedFn) {
    const svc = require(path.join(REPO_ROOT, 'dist', 'services', 'embeddingService.js'));
    embedFn = t => svc.embedText(t, MODEL, CACHE, 'cpu', flag('local-only'));
  }
  if (!useCache) return embedFn(text);
  const { k, vec } = cacheGet(text);
  if (vec) return vec;
  const v = await embedFn(text);
  vecCache[k] = Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64');
  return v;
}
const cos = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };

/** Body chunks as text: encode -> token windows -> decode (#647: the pipeline ignores max_length). */
function chunkTexts(tok, body, size, overlap, cap) {
  const ids = contentTokens(tok, body);
  return windows(ids.length, size, overlap, cap).map(([a, b]) => tok.decode(ids.slice(a, b), { skip_special_tokens: true }));
}
function parseGeometry() {
  const [size, overlap, cap] = (opt('geometry', '254/32/32')).split('/');
  return { size: +size, overlap: +overlap, cap: cap === 'none' ? Infinity : +cap, label: `${size}/${overlap}/${cap}` };
}

// ── embed: time per 1k chunks, and a full re-embed ───────────────────────────
async function embedTime() {
  const catalog = readCatalog(opt('catalog'));
  const tok = await loadTokenizer();
  const g = parseGeometry();
  const texts = [];
  for (const e of catalog) {
    texts.push(summaryText(e));
    texts.push(...chunkTexts(tok, e.body, g.size, g.overlap, g.cap));
  }
  const n = flag('all') ? texts.length : Math.min(texts.length, Number(opt('n', 1000)));
  await embed('warm up the model', { useCache: false });
  const times = [];
  const t0 = performance.now();
  for (let i = 0; i < n; i++) {
    const s = performance.now();
    await embed(texts[i], { useCache: false });
    times.push(performance.now() - s);
  }
  const totalMs = performance.now() - t0;
  const sorted = sortNum(times);
  out({
    catalog: opt('catalog'), model: MODEL, device: 'cpu', geometry: g.label, cpu: os.cpus()[0]?.model, cores: os.cpus().length,
    textsInCatalog: texts.length, embedded: n, totalSeconds: +(totalMs / 1000).toFixed(1),
    msPerText: { mean: +(totalMs / n).toFixed(1), p50: +pct(sorted, 50).toFixed(1), p95: +pct(sorted, 95).toFixed(1) },
    secondsPer1k: +((totalMs / n) * 1000 / 1000).toFixed(1),
  });
}

// ── eval: offline aggregation prototype on the #678 set ─────────────────────
// Ranks exactly like handlers.search.ts semantic mode: candidates in loader
// order (id localeCompare, indexLoader.ts), similarity > 0, stable sort.
const AGGREGATIONS = {
  'today (round(summary*100))': (s) => Math.round(s.summary * 100),
  'summary, float': (s) => s.summary,
  'max(summary, best chunk)': (s) => Math.max(s.summary, ...s.chunks),
  'best chunk only': (s) => s.chunks.length ? Math.max(...s.chunks) : s.summary,
  'mean of top-2 (summary + chunks)': (s) => { const a = [s.summary, ...s.chunks].sort((x, y) => y - x); return a.length > 1 ? (a[0] + a[1]) / 2 : a[0]; },
  '0.5*summary + 0.5*best chunk': (s) => s.chunks.length ? 0.5 * s.summary + 0.5 * Math.max(...s.chunks) : s.summary,
};

async function scoreSet(catalog, tok, g, queries, limit) {
  const entries = [...catalog].sort((a, b) => a.id.localeCompare(b.id));
  const vecs = [];
  for (const e of entries) {
    const chunks = [];
    for (const c of chunkTexts(tok, e.body, g.size, g.overlap, g.cap)) chunks.push(await embed(c));
    vecs.push({ id: e.id, summary: await embed(summaryText(e)), chunks });
  }
  const perVariant = Object.fromEntries(Object.keys(AGGREGATIONS).map(k => [k, []]));
  for (const q of queries) {
    const qv = await embed(q.q);
    const sims = vecs.map(v => ({ id: v.id, summary: cos(qv, v.summary), chunks: v.chunks.map(c => cos(qv, c)) }));
    for (const [name, agg] of Object.entries(AGGREGATIONS)) {
      const ranked = sims.map(s => ({ id: s.id, score: agg(s) })).filter(r => r.score > 0).sort((a, b) => b.score - a.score).slice(0, limit).map(r => r.id);
      perVariant[name].push({ class: q.class, q: q.q, want: q.want, ranked });
    }
  }
  cacheSave();
  return { perVariant, chunkCount: sum(vecs.map(v => v.chunks.length)) };
}

async function evalFixture() {
  const { firstRelevantRank, summarize } = await import(pathToFileURL(path.join(REPO_ROOT, 'scripts', 'eval', 'search-metrics.mjs')).href);
  const catalog = readCatalog(opt('fixture', path.join(REPO_ROOT, 'eval', 'fixture', 'catalog.json')));
  const queries = JSON.parse(fs.readFileSync(opt('queries', path.join(REPO_ROOT, 'eval', 'queries.json')), 'utf8')).queries;
  const tok = await loadTokenizer();
  const g = parseGeometry();
  const limit = Number(opt('limit', 10));
  const { perVariant, chunkCount } = await scoreSet(catalog, tok, g, queries, limit);
  const report = { fixture: catalog.length, queries: queries.length, geometry: g.label, chunks: chunkCount, variants: {} };
  for (const [name, rows] of Object.entries(perVariant)) {
    const scored = rows.map(r => ({ ...r, rank: firstRelevantRank(r.ranked, r.want), resultCount: r.ranked.length, latencyMs: 0 }));
    const byClass = {};
    for (const c of [...new Set(scored.map(s => s.class))]) byClass[c] = summarize(scored.filter(s => s.class === c));
    report.variants[name] = { summary: summarize(scored), byClass, ranks: scored.map(s => s.rank) };
  }
  // Validation gate: the 'today' variant must reproduce the server's per-query
  // ranks from a real `npm run eval:search -- --json` run.
  const cmp = opt('compare');
  if (cmp) {
    const server = JSON.parse(fs.readFileSync(cmp, 'utf8')).modes.semantic.perQuery.map(p => p.rank);
    const mine = report.variants['today (round(summary*100))'].ranks;
    const diffs = server.filter((r, i) => r !== mine[i]).length;
    report.validation = { against: cmp, perQueryRankDiffs: diffs, of: server.length, pass: diffs === 0 };
  }
  if (flag('json')) return out(report);
  if (report.validation) console.log(`validation vs ${cmp}: ${report.validation.perQueryRankDiffs}/${report.validation.of} per-query rank diffs -> ${report.validation.pass ? 'PASS' : 'FAIL'}`);
  console.log(`fixture ${report.fixture} entries, ${report.queries} queries, geometry ${g.label}, ${chunkCount} chunks\n`);
  const classes = Object.keys(Object.values(report.variants)[0].byClass);
  console.log(`| aggregation | hit@1 | hit@3 | hit@10 | MRR | ${classes.map(c => `${c} hit@3`).join(' | ')} |`);
  console.log(`|---|---:|---:|---:|---:|${classes.map(() => '---:').join('|')}|`);
  for (const [name, v] of Object.entries(report.variants)) {
    const s = v.summary;
    console.log(`| ${name} | ${s.hitAt1} | ${s.hitAt3} | ${s.hitAt10} | ${s.mrr} | ${classes.map(c => `${v.byClass[c].hitAt3}/${v.byClass[c].queries}`).join(' | ')} |`);
  }
}

// ── probe: deep-body known-answer queries on a real catalog ─────────────────
// The #678 fixture bodies are all <= 84 tokens, so they cannot exercise chunk
// geometry. This builds deterministic probes from the catalog itself: for each
// sampled entry, the query is one sentence of its body from past token 540
// (where today's model can never see it, even if bodies were embedded whole). Entries are sampled by sha256(id) order, so the probe set
// is stable for a given catalog snapshot.
// The cut point varies per entry (540 + sha256(id) mod 400). A fixed cut is an
// alignment artifact: with a cut at 560, geometries whose step divides 560
// (128/16 -> 112, 96/16 -> 80) always get a chunk that starts exactly at the
// probe sentence, and scored ~13 hit@3 points higher than they should. The
// first, possibly partial, sentence after the cut is skipped.
function probeSentence(tok, id, body) {
  const ids = contentTokens(tok, body);
  const cut = 540 + (parseInt(crypto.createHash('sha256').update(id).digest('hex').slice(0, 8), 16) % 400);
  if (ids.length < cut + 120) return undefined;
  const tail = tok.decode(ids.slice(cut), { skip_special_tokens: true });
  const sentences = tail.split(/(?<=[.!?])\s+/).slice(1).map(s => s.trim()).filter(s => s.split(/\s+/).length >= 8 && s.split(/\s+/).length <= 30 && /[a-z]{4,}/.test(s));
  return sentences[0];
}

async function probe() {
  const { firstRelevantRank, summarize } = await import(pathToFileURL(path.join(REPO_ROOT, 'scripts', 'eval', 'search-metrics.mjs')).href);
  const catalog = readCatalog(opt('catalog'));
  const tok = await loadTokenizer();
  const n = Number(opt('n', 60));
  const order = [...catalog].sort((a, b) => crypto.createHash('sha256').update(a.id).digest('hex').localeCompare(crypto.createHash('sha256').update(b.id).digest('hex')));
  const queries = [];
  for (const e of order) {
    if (queries.length >= n) break;
    const s = probeSentence(tok, e.id, e.body);
    if (s) queries.push({ class: 'deep-body', q: s, want: [e.id] });
  }
  const report = { catalog: opt('catalog'), entries: catalog.length, probes: queries.length, geometries: {} };
  const geos = (opt('geometries', '128/16/none,254/32/16,254/32/32,254/32/none,384/48/none')).split(',');
  for (const label of geos) {
    const [size, overlap, cap] = label.split('/');
    const g = { size: +size, overlap: +overlap, cap: cap === 'none' ? Infinity : +cap, label };
    const { perVariant, chunkCount } = await scoreSet(catalog, tok, g, queries, 400);
    const rows = {};
    for (const [name, list] of Object.entries(perVariant)) {
      const scored = list.map(r => ({ ...r, rank: firstRelevantRank(r.ranked, r.want), resultCount: r.ranked.length, latencyMs: 0 }));
      const ranks = sortNum(scored.map(s => s.rank ?? 9999));
      rows[name] = { ...summarize(scored), medianRank: pct(ranks, 50) };
    }
    report.geometries[label] = { chunks: chunkCount, variants: rows };
    console.error(`[probe] ${label}: ${chunkCount} chunks done`);
  }
  if (flag('json')) return out(report);
  console.log(`catalog ${report.catalog}: ${report.entries} entries, ${report.probes} deep-body probes (one body sentence after a per-entry cut at token 540-939)\n`);
  console.log('| geometry | chunks | aggregation | hit@1 | hit@3 | hit@10 | MRR | median rank |');
  console.log('|---|---:|---|---:|---:|---:|---:|---:|');
  for (const [label, gr] of Object.entries(report.geometries)) {
    for (const [name, r] of Object.entries(gr.variants)) console.log(`| ${label} | ${gr.chunks} | ${name} | ${r.hitAt1} | ${r.hitAt3} | ${r.hitAt10} | ${r.mrr} | ${r.medianRank} |`);
  }
}

// ── synthetic vectors (dbsize, latency) ─────────────────────────────────────
// Deterministic PRNG so runs are repeatable; unit-normalized like the model's
// output. Neither file size nor an exact scan depends on the values.
function prng(seed) {
  let s = seed >>> 0;
  return () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; };
}
function randomUnit(rand, dims) {
  const v = new Float32Array(dims);
  let n = 0;
  for (let i = 0; i < dims; i++) { v[i] = rand() * 2 - 1; n += v[i] * v[i]; }
  n = Math.sqrt(n);
  for (let i = 0; i < dims; i++) v[i] /= n;
  return v;
}
const vecBuf = v => Buffer.from(v.buffer, v.byteOffset, v.byteLength);
const fileMB = p => +(((fs.existsSync(p) ? fs.statSync(p).size : 0) + (fs.existsSync(`${p}-wal`) ? fs.statSync(`${p}-wal`).size : 0)) / 1048576).toFixed(2);

function openVecDb(file) {
  const { getLoadablePath } = require('sqlite-vec');
  const db = new DatabaseSync(file, { allowExtension: true });
  db.loadExtension(getLoadablePath());
  db.exec('PRAGMA journal_mode = WAL');
  return db;
}

// Proposed chunk tables (design §7): vec0 holds only (chunk_id, embedding);
// the per-chunk #716 text key and the owning entry live in a plain side table.
// --ddl picks the vec0 layout (Trinity, #676 Q3: metadata and partition-key
// columns work on sqlite-vec 0.1.9 under node:sqlite):
//   side       vec0(chunk_id, embedding); ownership only in the side table
//   meta       + instruction_id TEXT, chunk_ix INTEGER metadata columns
//   partition  + instruction_id TEXT PARTITION KEY, chunk_ix INTEGER
// The side table (with the #716 text key) exists in every layout.
const VEC0_COLUMNS = {
  side: '',
  meta: ', instruction_id TEXT, chunk_ix INTEGER',
  partition: ', instruction_id TEXT PARTITION KEY, chunk_ix INTEGER',
};
const DDL = opt('ddl', 'side');
if (!(DDL in VEC0_COLUMNS)) throw new Error(`--ddl must be one of ${Object.keys(VEC0_COLUMNS).join(', ')}`);
const CHUNK_DDL = dims => [
  `CREATE VIRTUAL TABLE IF NOT EXISTS embedding_chunks USING vec0(chunk_id TEXT PRIMARY KEY, embedding float[${dims}]${VEC0_COLUMNS[DDL]})`,
  `CREATE TABLE IF NOT EXISTS embedding_chunk_meta (chunk_id TEXT PRIMARY KEY, instruction_id TEXT NOT NULL, chunk_ix INTEGER NOT NULL, text_key TEXT NOT NULL, token_start INTEGER NOT NULL, token_end INTEGER NOT NULL, computed_at TEXT NOT NULL)`,
  'CREATE INDEX IF NOT EXISTS idx_chunk_meta_instruction ON embedding_chunk_meta(instruction_id)',
];

function insertChunks(db, rows, dims) {
  for (const s of CHUNK_DDL(dims)) db.exec(s);
  // node:sqlite binds a JS number as REAL, which vec0 rejects for an INTEGER
  // metadata column ("Expected integer ... received FLOAT"): bind a BigInt.
  const insV = DDL === 'side'
    ? db.prepare('INSERT INTO embedding_chunks(chunk_id, embedding) VALUES (?, ?)')
    : db.prepare('INSERT INTO embedding_chunks(chunk_id, embedding, instruction_id, chunk_ix) VALUES (?, ?, ?, ?)');
  const insM = db.prepare('INSERT INTO embedding_chunk_meta VALUES (?, ?, ?, ?, ?, ?, ?)');
  db.exec('BEGIN');
  for (const r of rows) {
    if (DDL === 'side') insV.run(r.chunkId, vecBuf(r.vec));
    else insV.run(r.chunkId, vecBuf(r.vec), r.id, BigInt(r.ix));
    insM.run(r.chunkId, r.id, r.ix, crypto.createHash('sha256').update(r.chunkId).digest('hex'), r.ix * 224, r.ix * 224 + 256, '2026-10-10T00:00:00.000Z');
  }
  db.exec('COMMIT');
}

async function dbsize() {
  const catalog = readCatalog(opt('catalog'));
  const tok = await loadTokenizer();
  const g = parseGeometry();
  const dims = Number(opt('dims', 384));
  const perEntry = catalog.map(e => windows(contentTokens(tok, e.body).length, g.size, g.overlap, g.cap).length);
  const { SqliteEmbeddingStore } = require(path.join(REPO_ROOT, 'dist', 'services', 'storage', 'sqliteEmbeddingStore.js'));
  const rand = prng(676);
  const rows = [];
  for (const n of (opt('sizes', '400,1600,10000')).split(',').map(Number)) {
    const dir = fs.mkdtempSync(path.join(SCRATCH, `dbsize-${n}-`));
    const today = path.join(dir, 'today.db');
    const proposed = path.join(dir, 'proposed.db');
    const embeddings = {}, entryHashes = {};
    const chunkRows = [];
    for (let i = 0; i < n; i++) {
      const id = `entry-${String(i).padStart(6, '0')}`;
      const v = randomUnit(rand, dims);
      embeddings[id] = Array.from(v);
      entryHashes[id] = crypto.createHash('sha256').update(id).digest('hex');
      const c = perEntry[Math.floor(rand() * perEntry.length)];
      for (let ix = 0; ix < c; ix++) chunkRows.push({ id, ix, chunkId: `${id}#${ix}`, vec: randomUnit(rand, dims) });
    }
    const data = { indexHash: 'x', modelName: MODEL, entryHashes, embeddings, derivationVersion: 2 };
    for (const file of [today, proposed]) {
      const store = new SqliteEmbeddingStore(file, dims);
      store.save(data);
      store.close();
    }
    const db = openVecDb(proposed);
    insertChunks(db, chunkRows, dims);
    for (const f of [today, proposed]) {
      const d = f === proposed ? db : openVecDb(f);
      d.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      if (d !== db) d.close();
    }
    db.close();
    // The JSON store (backend=json, or the sqlite-vec failure fallback in
    // storage/factory.ts) serializes every vector as JSON numbers.
    const jsonToday = JSON.stringify(data).length;
    // Summed per chunk: at 10k entries the whole object no longer fits in one
    // V8 string (max ~2^29 chars), so a single JSON.stringify would throw.
    let jsonChunks = jsonToday;
    for (const r of chunkRows) jsonChunks += JSON.stringify(r.chunkId).length + JSON.stringify(Array.from(r.vec)).length + 2;
    const V8_MAX_STRING = 0x1fffffe8;
    rows.push({ entries: n, chunks: chunkRows.length, todayMB: fileMB(today), proposedMB: fileMB(proposed), jsonTodayMB: +(jsonToday / 1048576).toFixed(2), jsonWithChunksMB: +(jsonChunks / 1048576).toFixed(2), jsonExceedsV8String: jsonChunks > V8_MAX_STRING });
  }
  const live = opt('live');
  const report = { geometry: g.label, dims, ddl: DDL, chunksPerEntrySampledFrom: opt('catalog'), rows, ...(live ? { liveEmbeddingsDbMB: fileMB(live) } : {}) };
  if (flag('json')) return out(report);
  if (live) console.log(`live ${live}: ${report.liveEmbeddingsDbMB} MB (db + wal, stat only)\n`);
  console.log(`geometry ${g.label}, ${dims} dims, vec0 layout --ddl ${DDL}, chunk counts sampled from ${opt('catalog')}\n`);
  console.log('| entries | chunks | embeddings.db today (MB) | with chunks (MB) | embeddings.json today (MB) | JSON with chunks (MB) |');
  console.log('|---:|---:|---:|---:|---:|---:|');
  for (const r of rows) console.log(`| ${r.entries} | ${r.chunks} | ${r.todayMB} | ${r.proposedMB} | ${r.jsonTodayMB} | ${r.jsonWithChunksMB}${r.jsonExceedsV8String ? ' (exceeds V8 max string)' : ''} |`);
}

// ── latency: brute force vs sqlite-vec KNN ──────────────────────────────────
async function latency() {
  const dims = Number(opt('dims', 384));
  const nq = Number(opt('queries', 100));
  const { SqliteEmbeddingStore } = require(path.join(REPO_ROOT, 'dist', 'services', 'storage', 'sqliteEmbeddingStore.js'));
  const { cosineSimilarity } = require(path.join(REPO_ROOT, 'dist', 'services', 'embeddingService.js'));
  const rows = [];
  for (const n of (opt('sizes', '2000,20000,100000')).split(',').map(Number)) {
    const rand = prng(n);
    const vecs = Array.from({ length: n }, () => randomUnit(rand, dims));
    const ids = vecs.map((_, i) => `c${i}`);
    const queries = Array.from({ length: nq }, () => randomUnit(rand, dims));
    const dir = fs.mkdtempSync(path.join(SCRATCH, `lat-${n}-`));
    // Today's path, faithfully: every semantic search calls store.load() (via
    // getInstructionEmbeddings) and then cosine-scores every vector in JS.
    const todayFile = path.join(dir, 'today.db');
    const store = new SqliteEmbeddingStore(todayFile, dims);
    store.save({ indexHash: 'x', modelName: MODEL, entryHashes: Object.fromEntries(ids.map(i => [i, i])), embeddings: Object.fromEntries(ids.map((id, i) => [id, Array.from(vecs[i])])), derivationVersion: 2 });
    const timeIt = (fn, count) => { const t = []; for (let i = 0; i < count; i++) { const s = performance.now(); fn(i); t.push(performance.now() - s); } const st = sortNum(t); return { p50: +pct(st, 50).toFixed(2), p95: +pct(st, 95).toFixed(2) }; };
    const loadCount = Math.min(nq, n >= 100000 ? 20 : 50);
    const todayPath = timeIt(i => {
      const data = store.load();
      const scored = [];
      for (const [id, arr] of Object.entries(data.embeddings)) scored.push([id, cosineSimilarity(queries[i], new Float32Array(arr))]);
      scored.sort((a, b) => b[1] - a[1]);
    }, loadCount);
    store.close();
    const memory = timeIt(i => {
      const scored = new Array(n);
      for (let j = 0; j < n; j++) scored[j] = [j, cosineSimilarity(queries[i], vecs[j])];
      scored.sort((a, b) => b[1] - a[1]);
    }, nq);
    const knnFile = path.join(dir, 'knn.db');
    const db = openVecDb(knnFile);
    const b0 = performance.now();
    insertChunks(db, ids.map((chunkId, i) => ({ id: chunkId, ix: 0, chunkId, vec: vecs[i] })), dims);
    const buildMs = performance.now() - b0;
    const knn = {};
    for (const k of [50, 200]) {
      const stmt = db.prepare('SELECT chunk_id, distance FROM embedding_chunks WHERE embedding MATCH ? AND k = ?');
      knn[k] = timeIt(i => stmt.all(vecBuf(queries[i]), k), nq);
    }
    // Same top-1 as brute force? (both exact; cosine on unit vectors is monotone in L2)
    const q0 = queries[0];
    let best = -1, bestJ = -1;
    for (let j = 0; j < n; j++) { const s = cosineSimilarity(q0, vecs[j]); if (s > best) { best = s; bestJ = j; } }
    const knnTop = db.prepare('SELECT chunk_id FROM embedding_chunks WHERE embedding MATCH ? AND k = 1').get(vecBuf(q0)).chunk_id;
    db.close();
    rows.push({ chunks: n, todayLoadPlusCosine: todayPath, todayQueries: loadCount, inMemoryCosine: memory, knnK50: knn[50], knnK200: knn[200], vecBuildSeconds: +(buildMs / 1000).toFixed(1), top1Agrees: knnTop === `c${bestJ}` });
  }
  const report = { dims, queries: nq, cpu: os.cpus()[0]?.model, rows };
  if (flag('json')) return out(report);
  console.log(`${dims} dims, ${nq} queries per row (store.load path: 50, or 20 at 100k), ${report.cpu}\n`);
  console.log('| chunks | today: store.load()+JS cosine p50 / p95 ms | in-memory JS cosine p50 / p95 | sqlite-vec KNN k=50 p50 / p95 | KNN k=200 p50 / p95 | vec0 build s | top-1 agrees |');
  console.log('|---:|---:|---:|---:|---:|---:|:---:|');
  for (const r of rows) console.log(`| ${r.chunks} | ${r.todayLoadPlusCosine.p50} / ${r.todayLoadPlusCosine.p95} | ${r.inMemoryCosine.p50} / ${r.inMemoryCosine.p95} | ${r.knnK50.p50} / ${r.knnK50.p95} | ${r.knnK200.p50} / ${r.knnK200.p95} | ${r.vecBuildSeconds} | ${r.top1Agrees ? 'yes' : 'NO'} |`);
}

// ── buildlatency: search latency while a chunk build runs (Trinity Q5) ─────
// A search (embed the query with the production embedText, then cosine over
// an in-process cache of --cache-vectors vectors) is issued every 250 ms. Its
// latency is measured from its scheduled start, so event-loop queueing counts.
// Three modes:
//   idle    no build running (baseline)
//   inline  the build embeds on the main thread, yielding (setImmediate)
//           between texts
//   worker  the build runs in a worker_thread with its own model instance
// Also reports event-loop delay (perf_hooks.monitorEventLoopDelay).
async function buildLatency() {
  const { Worker } = await import('node:worker_threads');
  const { monitorEventLoopDelay } = await import('node:perf_hooks');
  const catalog = readCatalog(opt('catalog'));
  const tok = await loadTokenizer();
  const g = parseGeometry();
  const nBuild = Number(opt('n', 300));
  const texts = [];
  for (const e of catalog) { for (const c of chunkTexts(tok, e.body, g.size, g.overlap, g.cap)) texts.push(c); if (texts.length >= nBuild) break; }
  texts.length = Math.min(texts.length, nBuild);
  const queries = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'eval', 'queries.json'), 'utf8')).queries.map(q => q.q);
  const rand = prng(743);
  const cacheVecs = Array.from({ length: Number(opt('cache-vectors', 3002)) }, () => randomUnit(rand, 384));
  await embed('warm up', { useCache: false });
  const search = async i => {
    const qv = await embed(`${queries[i % queries.length]} ${i}`, { useCache: false });
    let best = -1;
    for (const v of cacheVecs) { const s = cos(qv, v); if (s > best) best = s; }
    return best;
  };
  const runSearches = async (until) => {
    const lat = [];
    let i = 0;
    const t0 = performance.now();
    while (!until() || i < 8) {
      const scheduled = t0 + i * 250;
      const wait = scheduled - performance.now();
      if (wait > 0) await new Promise(r => setTimeout(r, wait));
      await search(i);
      lat.push(performance.now() - scheduled);
      i++;
      if (i > 400) break;
    }
    return lat;
  };
  const summarizeMode = (mode, lat, h, buildSeconds) => {
    const s = sortNum(lat);
    return { mode, searches: lat.length, buildSeconds, searchMs: { p50: +pct(s, 50).toFixed(1), p99: +pct(s, 99).toFixed(1), max: +s[s.length - 1].toFixed(1) }, eventLoopDelayMs: { p50: +(h.percentile(50) / 1e6).toFixed(1), p99: +(h.percentile(99) / 1e6).toFixed(1), max: +(h.max / 1e6).toFixed(1) } };
  };
  const rows = [];
  // child: the build runs in a separate node process (child_process.fork), as
  // a builder process would. worker: measured to abort the whole process with
  // onnxruntime-node 1.21.0 ("FATAL ERROR: HandleScope::HandleScope Entering
  // the V8 API without proper locking"), so it is not in the default set.
  for (const mode of (opt('modes', 'idle,inline,child')).split(',')) {
    if (!['idle', 'inline', 'child', 'worker'].includes(mode)) throw new Error(`unknown --modes entry: ${mode}`);
    const h = monitorEventLoopDelay({ resolution: 10 });
    let done = false, buildSeconds = null;
    let build;
    if (mode === 'idle') {
      done = true;
    } else if (mode === 'inline') {
      build = (async () => {
        const t = performance.now();
        for (const text of texts) { await embed(text, { useCache: false }); await new Promise(r => setImmediate(r)); }
        buildSeconds = +((performance.now() - t) / 1000).toFixed(1);
        done = true;
      })();
    } else if (mode === 'child') {
      const { fork } = await import('node:child_process');
      const script = path.join(SCRATCH, 'chunk-builder.cjs');
      fs.writeFileSync(script, `
        const svc = require(${JSON.stringify(path.join(REPO_ROOT, 'dist', 'services', 'embeddingService.js'))});
        process.on('message', async ({ texts, model, cache }) => {
          await svc.embedText('warm up', model, cache, 'cpu', true);
          process.send({ ready: true });
          const t = performance.now();
          for (const text of texts) await svc.embedText(text, model, cache, 'cpu', true);
          process.send({ done: true, seconds: (performance.now() - t) / 1000 });
        });`);
      const child = fork(script, [], { env: process.env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      const ready = new Promise(r => child.on('message', m => { if (m.ready) r(); }));
      child.send({ texts, model: MODEL, cache: CACHE });
      await ready;
      build = new Promise(r => child.on('message', m => { if (m.done) { buildSeconds = +m.seconds.toFixed(1); done = true; r(); } }));
      build.then(() => child.disconnect());
    } else if (mode === 'worker') {
      const svcPath = path.join(REPO_ROOT, 'dist', 'services', 'embeddingService.js');
      const w = new Worker(`
        const { parentPort, workerData } = require('node:worker_threads');
        const svc = require(workerData.svcPath);
        (async () => {
          await svc.embedText('warm up', workerData.model, workerData.cache, 'cpu', true);
          parentPort.postMessage({ ready: true });
          const t = performance.now();
          for (const text of workerData.texts) await svc.embedText(text, workerData.model, workerData.cache, 'cpu', true);
          parentPort.postMessage({ done: true, seconds: (performance.now() - t) / 1000 });
        })();`, { eval: true, workerData: { svcPath, model: MODEL, cache: CACHE, texts } });
      await new Promise(r => w.on('message', m => { if (m.ready) r(); }));
      build = new Promise(r => w.on('message', m => { if (m.done) { buildSeconds = +m.seconds.toFixed(1); done = true; r(); } }));
      build.then(() => w.terminate());
    }
    h.enable();
    const lat = await runSearches(() => done);
    if (build) await build;
    h.disable();
    rows.push(summarizeMode(mode, lat, h, buildSeconds));
    console.error(`[buildlatency] ${mode} done`);
  }
  const report = { geometry: g.label, buildTexts: texts.length, cacheVectors: cacheVecs.length, intervalMs: 250, cpu: os.cpus()[0]?.model, rows };
  if (flag('json')) return out(report);
  console.log(`build of ${texts.length} chunk texts (${g.label}); a search every 250 ms = embed query + cosine over ${cacheVecs.length} cached vectors; ${report.cpu}\n`);
  console.log('| mode | searches | build s | search p50 / p99 / max ms | event-loop delay p50 / p99 / max ms |');
  console.log('|---|---:|---:|---:|---:|');
  for (const r of rows) console.log(`| ${r.mode} | ${r.searches} | ${r.buildSeconds ?? '-'} | ${r.searchMs.p50} / ${r.searchMs.p99} / ${r.searchMs.max} | ${r.eventLoopDelayMs.p50} / ${r.eventLoopDelayMs.p99} / ${r.eventLoopDelayMs.max} |`);
}

// ── memory: resident cost of the in-process vector cache (Morpheus, #750) ──
// Each (layout, size) runs in a fresh child process with --expose-gc, so one
// measurement cannot inherit another's heap. Reported: the delta of rss,
// heapUsed and arrayBuffers after a forced GC. `model` measures the embedding
// model itself (load + one embed), which every server process already pays.
//   map     Map<id, Float32Array(384)>, one typed array per vector
//   packed  one Float32Array(n*384) plus an id array
async function memChild() {
  const layout = opt('layout');
  const n = Number(opt('n'));
  const dims = 384;
  globalThis.gc();
  const before = process.memoryUsage();
  let hold;
  if (layout === 'model') {
    hold = await embed('warm up the model', { useCache: false });
  } else {
    const rand = prng(n);
    if (layout === 'map') {
      hold = new Map();
      for (let i = 0; i < n; i++) hold.set(`entry-${i}#${i % 32}`, randomUnit(rand, dims));
    } else if (layout === 'packed') {
      const buf = new Float32Array(n * dims);
      const ids = new Array(n);
      for (let i = 0; i < n; i++) { buf.set(randomUnit(rand, dims), i * dims); ids[i] = `entry-${i}#${i % 32}`; }
      hold = { buf, ids };
    } else throw new Error(`unknown --layout ${layout}`);
  }
  globalThis.gc();
  const after = process.memoryUsage();
  const mb = k => +((after[k] - before[k]) / 1048576).toFixed(1);
  out({ layout, n, rssMB: mb('rss'), heapUsedMB: mb('heapUsed'), arrayBuffersMB: mb('arrayBuffers'), rawFloatMB: layout === 'model' ? null : +((n * dims * 4) / 1048576).toFixed(1), held: !!hold });
}

async function memory() {
  const { execFileSync } = await import('node:child_process');
  const self = fileURLToPath(import.meta.url);
  const procs = Number(opt('processes', 16));
  const run = extra => JSON.parse(execFileSync(process.execPath, ['--expose-gc', self, 'memchild', ...extra, ...(flag('local-only') ? ['--local-only'] : [])], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  // Vector counts: live catalog (402 summaries + 2,600 chunks), and the 1.6k /
  // 10k / 100k-chunk sizes from §3 and §5 (summaries + chunks).
  const sizes = (opt('sizes', '3002,11853,74168,100000')).split(',').map(Number);
  const rows = [];
  for (const n of sizes) for (const layout of ['map', 'packed']) rows.push(run(['--layout', layout, '--n', String(n)]));
  const model = run(['--layout', 'model', '--n', '0']);
  const report = { processes: procs, model, rows };
  if (flag('json')) return out(report);
  console.log(`model (load + one embed): rss +${model.rssMB} MB, heapUsed +${model.heapUsedMB} MB, arrayBuffers +${model.arrayBuffersMB} MB per process\n`);
  console.log(`| vectors | layout | raw float32 MB | rss delta MB | heapUsed + arrayBuffers MB | x ${procs} processes (rss) MB |`);
  console.log('|---:|---|---:|---:|---:|---:|');
  for (const r of rows) console.log(`| ${r.n} | ${r.layout} | ${r.rawFloatMB} | ${r.rssMB} | ${+(r.heapUsedMB + r.arrayBuffersMB).toFixed(1)} | ${+(r.rssMB * procs).toFixed(0)} |`);
}

// ── invalidation: cross-process cache freshness (Morpheus, #750) ────────────
// A long-lived process (B) caches vectors in memory; another process (A)
// writes new ones. Measured here:
//   1. per-query cost of the freshness check on a WAL embeddings.db:
//      PRAGMA data_version vs reading an `embedding_generation` metadata row
//   2. that B observes A's committed write on its next check (a forked child
//      bumps the generation and inserts a chunk in ONE transaction)
//   3. delta reload: rows with generation > lastSeen out of a large table
async function invalidation() {
  const { fork } = await import('node:child_process');
  const n = Number(opt('rows', 100000));
  const iters = Number(opt('iters', 20000));
  const dir = fs.mkdtempSync(path.join(SCRATCH, 'inval-'));
  const file = path.join(dir, 'embeddings.db');
  const db = openVecDb(file);
  db.exec('CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT)');
  db.exec("INSERT OR REPLACE INTO metadata VALUES ('embedding_generation', '1')");
  db.exec('CREATE TABLE chunk_meta (chunk_id TEXT PRIMARY KEY, instruction_id TEXT NOT NULL, generation INTEGER NOT NULL)');
  db.exec('CREATE INDEX idx_chunk_meta_generation ON chunk_meta(generation)');
  const ins = db.prepare('INSERT INTO chunk_meta VALUES (?, ?, ?)');
  db.exec('BEGIN');
  for (let i = 0; i < n; i++) ins.run(`e${i}#0`, `e${i}`, 1);
  db.exec('COMMIT');
  const timeIt = fn => { const t = []; for (let i = 0; i < iters; i++) { const s = process.hrtime.bigint(); fn(); t.push(Number(process.hrtime.bigint() - s) / 1000); } const st = sortNum(t); return { p50us: +pct(st, 50).toFixed(2), p95us: +pct(st, 95).toFixed(2), p99us: +pct(st, 99).toFixed(2) }; };
  const dv = db.prepare('PRAGMA data_version');
  const gen = db.prepare("SELECT value FROM metadata WHERE key = 'embedding_generation'");
  const cost = { dataVersion: timeIt(() => dv.get()), generationRow: timeIt(() => gen.get()) };

  // 2. Cross-process: the child is process A.
  const script = path.join(dir, 'writer.mjs');
  fs.writeFileSync(script, `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[2]);
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('BEGIN IMMEDIATE');
    db.prepare("UPDATE metadata SET value = CAST(value AS INTEGER) + 1 WHERE key = 'embedding_generation'").run();
    const g = Number(db.prepare("SELECT value FROM metadata WHERE key = 'embedding_generation'").get().value);
    db.prepare('INSERT OR REPLACE INTO chunk_meta VALUES (?, ?, ?)').run('e7#0', 'e7', g);
    db.exec('COMMIT');
    db.close();
    process.send({ committedAt: Date.now(), generation: g });
  `);
  const dvBefore = dv.get().data_version;
  const genBefore = Number(gen.get().value);
  const child = fork(script, [file], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const msg = await new Promise(r => child.on('message', r));
  await new Promise(r => child.on('exit', r));
  const t0 = performance.now();
  const dvAfter = dv.get().data_version;
  const genAfter = Number(gen.get().value);
  const detectMs = +(performance.now() - t0).toFixed(3);
  // Own-connection writes do NOT move data_version; a generation row does.
  db.exec("UPDATE metadata SET value = CAST(value AS INTEGER) + 1 WHERE key = 'embedding_generation'");
  const dvAfterOwn = dv.get().data_version;
  const genAfterOwn = Number(gen.get().value);

  // 3. Delta reload after 100 rows changed.
  db.exec('BEGIN');
  const up = db.prepare('UPDATE chunk_meta SET generation = ? WHERE chunk_id = ?');
  for (let i = 0; i < 100; i++) up.run(genAfterOwn, `e${i * 997 % n}#0`);
  db.exec('COMMIT');
  const delta = db.prepare('SELECT chunk_id, instruction_id FROM chunk_meta WHERE generation > ?');
  const deltaTime = timeIt(() => delta.all(genAfter));
  const deltaRows = delta.all(genAfter).length;
  db.close();
  const report = {
    rows: n, iters, checkCost: cost,
    crossProcess: { writerGeneration: msg.generation, dataVersionChanged: dvAfter !== dvBefore, generationBefore: genBefore, generationAfter: genAfter, generationSeen: genAfter === msg.generation, checkMs: detectMs },
    ownWrite: { dataVersionChanged: dvAfterOwn !== dvAfter, generationChanged: genAfterOwn !== genAfter },
    deltaReload: { changedRows: deltaRows, ...deltaTime },
  };
  if (flag('json')) return out(report);
  console.log(`WAL embeddings.db with ${n} chunk rows; ${iters} iterations per check\n`);
  console.log('| per-query freshness check | p50 µs | p95 µs | p99 µs |');
  console.log('|---|---:|---:|---:|');
  console.log(`| PRAGMA data_version | ${cost.dataVersion.p50us} | ${cost.dataVersion.p95us} | ${cost.dataVersion.p99us} |`);
  console.log(`| SELECT embedding_generation | ${cost.generationRow.p50us} | ${cost.generationRow.p95us} | ${cost.generationRow.p99us} |`);
  console.log(`\nprocess A (forked) committed generation ${msg.generation}; process B on its next check: data_version changed=${report.crossProcess.dataVersionChanged}, generation ${genBefore} -> ${genAfter} (seen=${report.crossProcess.generationSeen})`);
  console.log(`B's own write: data_version changed=${report.ownWrite.dataVersionChanged}, generation changed=${report.ownWrite.generationChanged}`);
  console.log(`delta reload (generation > lastSeen): ${deltaRows} of ${n} rows, p50 ${deltaTime.p50us} µs, p95 ${deltaTime.p95us} µs`);
}

const COMMANDS = { snapshot, census, embed: embedTime, eval: evalFixture, probe, dbsize, latency, buildlatency: buildLatency, memory, memchild: memChild, invalidation };
if (!COMMANDS[cmd]) {
  console.error(`usage: measure-body-vectors.mjs <${Object.keys(COMMANDS).join('|')}> [options]`);
  process.exit(2);
}
await COMMANDS[cmd]();
