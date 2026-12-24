#!/usr/bin/env node
// Search eval harness (issue #678): runs a known-answer query set against an
// ISOLATED index-server and reports hit@1/3/10, MRR, zero-result count and
// p50/max latency per search mode.
//
//   npm run eval:search                         keyword + semantic, table
//   npm run eval:search -- --modes keyword      one mode
//   npm run eval:search -- --json               JSON on stdout (CI diffing)
//   npm run eval:search -- --falsify drop-top   falsification: breaks the
//                                               server's ranking before it is
//                                               scored; the run must fail
//
// Thresholds. After a clean run the summaries are checked against the per-mode
// floors in eval/thresholds.json (hit@1 rate and MRR). Any metric below its
// floor, or a mode with no floors, prints BELOW THRESHOLD and exits 1, after
// the table or JSON is printed. --no-thresholds reports without gating.
//
// Headline vs per-class (#676). The per-mode summary and its floors cover the
// #678 classes (HEADLINE_CLASSES) only, so they keep meaning what they meant
// when they were set. The long-body class is gated by its own per-class floors
// (classFloors in eval/thresholds.json). A class with floors but no queries in
// the report, or a long-body class with no floors for a mode that ran, is a
// violation too, so the class cannot drop out of the gate silently.
//
// Falsification modes (applied to the server's result list, not the server):
//   reverse   score results in reverse order. Moves every multi-result hit,
//             but is the identity on a one-result list. Before #677, keyword
//             mode returned exactly one result for every hit on the committed
//             set, which is why drop-top exists.
//   drop-top  discard the server's first result, i.e. a ranker that buries
//             the best answer. Goes red in every mode.
//
// Isolation. Each mode gets its own server process whose every state path --
// catalog copy, sqlite DB, embeddings, usage snapshot, logs, messaging,
// feedback, metrics, backups -- lives under one temp dir, and whose cwd is
// that temp dir (several stores still default to cwd). All inherited
// INDEX_SERVER_* variables are stripped first so a shell pointing at a real
// catalog cannot leak in. Usage auto-tracking, the dashboard and mutation are
// off. After the run the harness asserts the committed fixture and query set
// are byte-identical (sha256) and that no usage snapshot was written.
//
// Integrity checks that fail the run (exit 1) instead of skewing the numbers:
//   - the server must load exactly the fixture's entry count
//   - every response must echo the requested mode; index_search silently
//     degrades semantic -> keyword when the model cannot load, which would
//     otherwise be reported as semantic results
//   - every `want` id must exist in the fixture, and body-only probes must
//     really be body-only (checked before the server starts; exit 2)
//   - every long-body query's `answer` phrase must sit only in the body of its
//     wanted entry, deep in a long body, and nowhere else (same check, exit 2)
//
// Adding a mode (hybrid, #660): add an entry to MODES with its server env and
// request arguments. Nothing else in the harness is mode-specific.

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkClassThresholds, checkThresholds, firstRelevantRank, summarize } from './search-metrics.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEFAULTS = {
  fixture: path.join(REPO_ROOT, 'eval', 'fixture', 'catalog.json'),
  queries: path.join(REPO_ROOT, 'eval', 'queries.json'),
  thresholds: path.join(REPO_ROOT, 'eval', 'thresholds.json'),
  server: path.join(REPO_ROOT, 'dist', 'server', 'index-server.js'),
  modelCache: path.join(os.tmpdir(), 'index-server-eval-models'),
  limit: 10,
};
// The #678 set: the per-mode summary and floors cover these classes only.
const HEADLINE_CLASSES = ['paraphrase', 'exact-id', 'rare-term', 'body-only', 'multi-intent'];
const QUERY_CLASSES = [...HEADLINE_CLASSES, 'long-body'];
// Classes that must have per-class floors in every mode that runs.
const REQUIRED_CLASS_FLOORS = ['long-body'];
// Long-body (#676): the body must be long enough to need several chunks, and
// the answer must start past what a single 512-token window could hold. Words
// are a lower bound on MiniLM wordpiece tokens (each word is at least one).
export const LONG_BODY_MIN_WORDS = 1500;
export const LONG_BODY_MIN_ANSWER_OFFSET_WORDS = 540;

const wordCount = s => s.split(/\s+/).filter(Boolean).length;
const REQUEST_TIMEOUT_MS = 60_000;
const WARMUP_TIMEOUT_MS = 180_000;

const MODES = {
  keyword: {
    env: () => ({ INDEX_SERVER_SEMANTIC_ENABLED: '0' }),
    request: (q, limit) => ({ searchString: q, mode: 'keyword', limit }),
  },
  semantic: {
    env: opts => ({
      INDEX_SERVER_SEMANTIC_ENABLED: '1',
      INDEX_SERVER_SEMANTIC_DEVICE: 'cpu',
      INDEX_SERVER_SEMANTIC_CACHE_DIR: opts.modelCache,
      INDEX_SERVER_SEMANTIC_LOCAL_ONLY: opts.modelCached ? '1' : '0',
      ...(opts.model ? { INDEX_SERVER_SEMANTIC_MODEL: opts.model } : {}),
    }),
    request: (q, limit) => ({ searchString: q, mode: 'semantic', limit }),
    prepare: prepareModelCache,
  },
  // hybrid: lands with #660 -- { env, request } like the entries above.
};

const FALSIFIERS = {
  reverse: ids => [...ids].reverse(),
  'drop-top': ids => ids.slice(1),
};

function log(msg) { process.stderr.write(`[search-eval] ${msg}\n`); }

class UsageError extends Error {}

export function parseArgs(argv) {
  const opts = {
    modes: ['keyword', 'semantic'],
    json: false,
    out: undefined,
    fixture: DEFAULTS.fixture,
    queries: DEFAULTS.queries,
    thresholds: DEFAULTS.thresholds,
    server: DEFAULTS.server,
    modelCache: DEFAULTS.modelCache,
    model: undefined,
    limit: DEFAULTS.limit,
    falsify: undefined,
    keepTemp: false,
  };
  const value = (i, flag) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new UsageError(`${flag} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '--modes': opts.modes = value(i, a).split(',').map(s => s.trim()).filter(Boolean); i++; break;
      case '--json': opts.json = true; break;
      case '--out': opts.out = path.resolve(value(i, a)); i++; break;
      case '--fixture': opts.fixture = path.resolve(value(i, a)); i++; break;
      case '--queries': opts.queries = path.resolve(value(i, a)); i++; break;
      case '--thresholds': opts.thresholds = path.resolve(value(i, a)); i++; break;
      case '--no-thresholds': opts.thresholds = null; break;
      case '--server': opts.server = path.resolve(value(i, a)); i++; break;
      case '--model-cache': opts.modelCache = path.resolve(value(i, a)); i++; break;
      case '--model': opts.model = value(i, a); i++; break;
      case '--limit': opts.limit = Number(value(i, a)); i++; break;
      case '--falsify': opts.falsify = value(i, a); i++; break;
      case '--keep-temp': opts.keepTemp = true; break;
      case '--help': case '-h': opts.help = true; break;
      default: throw new UsageError(`unknown argument: ${a}`);
    }
  }
  if (!Number.isInteger(opts.limit) || opts.limit < 1 || opts.limit > 100) {
    throw new UsageError('--limit must be an integer 1..100');
  }
  for (const m of opts.modes) {
    if (!MODES[m]) {
      throw new UsageError(`unknown mode "${m}"; registered: ${Object.keys(MODES).join(', ')} (hybrid lands with #660)`);
    }
  }
  if (opts.modes.length === 0) throw new UsageError('--modes is empty');
  if (opts.falsify !== undefined && !FALSIFIERS[opts.falsify]) {
    throw new UsageError(`--falsify must be one of: ${Object.keys(FALSIFIERS).join(', ')}`);
  }
  return opts;
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** Rejects a query set that would silently score as misses. */
export function validateQuerySet(queries, catalog) {
  const byId = new Map(catalog.map(e => [e.id, e]));
  const problems = [];
  queries.forEach((qd, i) => {
    const where = `query #${i + 1} (${JSON.stringify(qd.q)})`;
    if (typeof qd.q !== 'string' || !qd.q.trim()) problems.push(`${where}: q must be a non-empty string`);
    if (!QUERY_CLASSES.includes(qd.class)) problems.push(`${where}: class must be one of ${QUERY_CLASSES.join(', ')}`);
    if (!Array.isArray(qd.want) || qd.want.length === 0) { problems.push(`${where}: want must list at least one id`); return; }
    for (const id of qd.want) if (!byId.has(id)) problems.push(`${where}: want id "${id}" is not in the fixture`);
    if (qd.class === 'exact-id' && !qd.want.includes(qd.q)) problems.push(`${where}: exact-id query must equal a wanted id`);
    if (qd.class === 'multi-intent' && qd.want.length < 2) problems.push(`${where}: multi-intent needs at least two wanted ids`);
    if (qd.class === 'body-only') {
      const term = qd.q.toLowerCase();
      for (const id of qd.want) {
        const e = byId.get(id);
        if (!e) continue;
        if (!e.body.toLowerCase().includes(term)) problems.push(`${where}: "${qd.q}" is not in the body of ${id}`);
        if (`${e.title}\n${e.semanticSummary ?? ''}`.toLowerCase().includes(term)) {
          problems.push(`${where}: "${qd.q}" appears in the title or semanticSummary of ${id}, so it is not body-only`);
        }
      }
    }
    if (qd.class === 'long-body') problems.push(...longBodyProblems(qd, where, catalog));
  });
  return problems;
}

/**
 * A long-body query is a paraphrase, so the query text itself proves nothing
 * about where its answer lives. `answer` is the verbatim phrase that does: it
 * must be in the wanted entry's body, past the first
 * LONG_BODY_MIN_ANSWER_OFFSET_WORDS words of a body of at least
 * LONG_BODY_MIN_WORDS, and nowhere else -- not in that entry's title or
 * semanticSummary, not in any other entry, and not in the query.
 */
function longBodyProblems(qd, where, catalog) {
  const problems = [];
  if (typeof qd.answer !== 'string' || !qd.answer.trim()) {
    return [`${where}: long-body query needs an "answer" phrase from the wanted body`];
  }
  const answer = qd.answer.toLowerCase();
  if (qd.q.toLowerCase().includes(answer)) problems.push(`${where}: the query contains its answer "${qd.answer}", so it is not a paraphrase`);
  const wanted = new Set(qd.want);
  for (const e of catalog) {
    const body = (e.body ?? '').toLowerCase();
    const head = `${e.title ?? ''}\n${e.semanticSummary ?? ''}`.toLowerCase();
    if (!wanted.has(e.id)) {
      if (head.includes(answer) || body.includes(answer)) problems.push(`${where}: answer "${qd.answer}" also appears in ${e.id}, which is not wanted`);
      continue;
    }
    if (head.includes(answer)) problems.push(`${where}: answer "${qd.answer}" appears in the title or semanticSummary of ${e.id}, so it is not body-only`);
    const at = body.indexOf(answer);
    if (at === -1) { problems.push(`${where}: answer "${qd.answer}" is not in the body of ${e.id}`); continue; }
    const words = wordCount(e.body);
    if (words < LONG_BODY_MIN_WORDS) problems.push(`${where}: body of ${e.id} has ${words} words; long-body needs at least ${LONG_BODY_MIN_WORDS}`);
    const offset = wordCount(e.body.slice(0, at));
    if (offset < LONG_BODY_MIN_ANSWER_OFFSET_WORDS) {
      problems.push(`${where}: answer "${qd.answer}" starts at word ${offset} of ${e.id}; long-body needs it past word ${LONG_BODY_MIN_ANSWER_OFFSET_WORDS}`);
    }
  }
  return problems;
}

/** Platform default model cache of a normal install; read, never written. */
function installedModelCache() {
  const root = process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'index-server')
    : path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'index-server');
  return path.join(root, 'data', 'models');
}

function hasModelFiles(dir) {
  if (!fs.existsSync(dir)) return false;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      if (ent.isDirectory()) stack.push(path.join(d, ent.name));
      else if (ent.name.endsWith('.onnx')) return true;
    }
  }
  return false;
}

/**
 * The model cache is the one path outside the per-run temp dir: re-downloading
 * the model every run would dominate the runtime. It is a dedicated eval cache,
 * seeded by copying an installed cache when one exists, and never the
 * installed cache itself.
 */
function prepareModelCache(opts) {
  if (hasModelFiles(opts.modelCache)) { opts.modelCached = true; return; }
  const sources = [process.env.INDEX_SERVER_SEMANTIC_CACHE_DIR, installedModelCache()].filter(Boolean);
  for (const src of sources) {
    if (path.resolve(src) !== path.resolve(opts.modelCache) && hasModelFiles(src)) {
      log(`seeding eval model cache from an installed cache (${src})`);
      fs.cpSync(src, opts.modelCache, { recursive: true });
      opts.modelCached = true;
      return;
    }
  }
  log('no cached model found; the server will download it into the eval model cache');
  opts.modelCached = false;
}

function isolatedEnv(stateRoot, modeEnv) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith('INDEX_SERVER_')) env[k] = v;
  }
  const p = (...s) => path.join(stateRoot, ...s);
  return {
    ...env,
    INDEX_SERVER_MODE: 'standalone',
    INDEX_SERVER_STATE_ROOT: p('state'),
    INDEX_SERVER_DIR: p('instructions'),
    INDEX_SERVER_STORAGE_BACKEND: 'json',
    INDEX_SERVER_SQLITE_PATH: p('state', 'data', 'index.db'),
    INDEX_SERVER_EMBEDDING_PATH: p('state', 'data', 'embeddings.json'),
    INDEX_SERVER_USAGE_SNAPSHOT_PATH: p('state', 'data', 'usage-snapshot.json'),
    INDEX_SERVER_FEEDBACK_DIR: p('state', 'feedback'),
    INDEX_SERVER_MESSAGING_DIR: p('state', 'messaging'),
    INDEX_SERVER_METRICS_DIR: p('state', 'metrics'),
    INDEX_SERVER_BACKUPS_DIR: p('state', 'backups'),
    INDEX_SERVER_TRACE_DIR: p('state', 'logs', 'trace'),
    INDEX_SERVER_LOG_FILE: p('state', 'logs', 'server.log'),
    INDEX_SERVER_AUDIT_LOG: p('state', 'logs', 'audit.jsonl'),
    INDEX_SERVER_FLAGS_FILE: p('state', 'flags.json'),
    INDEX_SERVER_DISABLE_OVERRIDES: '1',
    INDEX_SERVER_DASHBOARD: '0',
    INDEX_SERVER_MUTATION: '0',
    INDEX_SERVER_AUTO_USAGE_TRACK: '0',
    INDEX_SERVER_AUTO_SEED: '0',
    INDEX_SERVER_AUTO_BACKUP: '0',
    INDEX_SERVER_SEARCH_OMIT_ZERO_QUERY: '0',
    ...modeEnv,
  };
}

class McpStdioClient {
  constructor(serverPath, cwd, env) {
    this.nextId = 1;
    this.pending = new Map();
    this.stderr = '';
    this.exited = false;
    this.child = spawn(process.execPath, [serverPath], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', d => { this.stderr = (this.stderr + d).slice(-8000); });
    let buf = '';
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', chunk => {
      buf += chunk;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        const p = msg && msg.id !== undefined ? this.pending.get(msg.id) : undefined;
        if (!p) continue;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
        else p.resolve(msg.result);
      }
    });
    this.exitPromise = new Promise(resolve => {
      this.child.on('exit', code => {
        this.exited = true;
        for (const p of this.pending.values()) {
          clearTimeout(p.timer);
          p.reject(new Error(`server exited (code ${code}) during ${p.method}\n${this.stderr.slice(-2000)}`));
        }
        this.pending.clear();
        resolve(code);
      });
    });
  }

  request(method, params, timeoutMs = REQUEST_TIMEOUT_MS) {
    if (this.exited) return Promise.reject(new Error(`server already exited; cannot send ${method}`));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timeout after ${timeoutMs}ms waiting for ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  notify(method, params) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  async callTool(name, args, timeoutMs) {
    const result = await this.request('tools/call', { name, arguments: args }, timeoutMs);
    const text = result?.content?.[0]?.text;
    if (result?.isError) throw new Error(`${name} returned an error: ${String(text).slice(0, 500)}`);
    try { return JSON.parse(text); } catch { throw new Error(`${name} returned non-JSON content: ${String(text).slice(0, 200)}`); }
  }

  async close() {
    if (this.exited) return;
    try { this.child.stdin.end(); } catch { /* already closed */ }
    const timer = setTimeout(() => { try { this.child.kill(); } catch { /* gone */ } }, 3000);
    await this.exitPromise;
    clearTimeout(timer);
  }
}

function materializeCatalog(dir, catalog) {
  fs.mkdirSync(dir, { recursive: true });
  for (const e of catalog) fs.writeFileSync(path.join(dir, `${e.id}.json`), JSON.stringify(e, null, 2));
}

async function loadedEntryCount(client) {
  const res = await client.callTool('index_dispatch', { action: 'list', limit: 1 });
  const n = res.total ?? res.totalCount ?? res.count;
  if (typeof n !== 'number') throw new Error(`cannot read entry count from index_dispatch list: ${JSON.stringify(res).slice(0, 300)}`);
  return n;
}

async function runMode(mode, catalog, queries, opts, tempRoot) {
  const def = MODES[mode];
  const stateRoot = path.join(tempRoot, mode);
  materializeCatalog(path.join(stateRoot, 'instructions'), catalog);
  def.prepare?.(opts);
  const env = isolatedEnv(stateRoot, def.env(opts));
  const client = new McpStdioClient(opts.server, stateRoot, env);
  try {
    await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'search-eval', version: '1.0.0' },
    }, WARMUP_TIMEOUT_MS);
    client.notify('notifications/initialized', {});

    const loaded = await loadedEntryCount(client);
    if (loaded !== catalog.length) {
      throw new Error(`[${mode}] server loaded ${loaded} entries but the fixture has ${catalog.length}; the isolated catalog was not the one served`);
    }

    // Warm-up: the first semantic search embeds the whole catalog. Timed
    // separately so p50/max describe steady-state queries.
    const warmStart = performance.now();
    await client.callTool('index_search', def.request('warm up', opts.limit), WARMUP_TIMEOUT_MS);
    const warmupMs = performance.now() - warmStart;

    const perQuery = [];
    for (const qd of queries) {
      const t0 = performance.now();
      const res = await client.callTool('index_search', def.request(qd.q, opts.limit));
      const latencyMs = performance.now() - t0;
      const echoed = res?.query?.mode;
      if (echoed !== mode) {
        throw new Error(`[${mode}] query ${JSON.stringify(qd.q)} was answered in mode "${echoed}"; the server degraded instead of running ${mode} (see its log under ${stateRoot})`);
      }
      let ids = (res.results ?? []).map(r => r.instructionId);
      if (opts.falsify) ids = FALSIFIERS[opts.falsify](ids);
      perQuery.push({
        class: qd.class,
        q: qd.q,
        want: qd.want,
        rank: firstRelevantRank(ids, qd.want),
        resultCount: ids.length,
        latencyMs: Math.round(latencyMs * 10) / 10,
        top3: ids.slice(0, 3),
        autoTokenized: res.autoTokenized === true,
      });
    }
    return { warmupMs: Math.round(warmupMs), perQuery };
  } finally {
    await client.close();
  }
}

function byClass(perQuery) {
  const out = {};
  for (const cls of QUERY_CLASSES) {
    const subset = perQuery.filter(p => p.class === cls);
    if (subset.length) out[cls] = roundSummary(summarize(subset));
  }
  return out;
}

function roundSummary(s) {
  return {
    ...s,
    mrr: Math.round(s.mrr * 1000) / 1000,
    latencyP50Ms: Math.round(s.latencyP50Ms * 10) / 10,
    latencyMaxMs: Math.round(s.latencyMaxMs * 10) / 10,
  };
}

function pad(s, n) { s = String(s); return s.length >= n ? s : s + ' '.repeat(n - s.length); }

export function renderTable(report) {
  const lines = [];
  const n = report.queries.headline;
  lines.push(`fixture: ${report.fixture.entries} entries (sha256 ${report.fixture.sha256.slice(0, 12)}), queries: ${report.queries.count}, limit: ${report.limit}${report.falsify ? `, FALSIFIED RANKING (${report.falsify})` : ''}`);
  lines.push(`headline: the ${n} queries in ${report.queries.headlineClasses.join(', ')}; other classes are gated per class below`);
  lines.push('');
  const head = ['mode', 'hit@1', 'hit@3', 'hit@10', 'MRR', 'zero', 'p50 ms', 'max ms', 'warmup ms'];
  const widths = [10, 8, 8, 8, 7, 6, 8, 8, 9];
  lines.push(head.map((h, i) => pad(h, widths[i])).join(' '));
  for (const [mode, r] of Object.entries(report.modes)) {
    const s = r.summary;
    lines.push([mode, `${s.hitAt1}/${n}`, `${s.hitAt3}/${n}`, `${s.hitAt10}/${n}`, s.mrr.toFixed(3), s.zeroResult, s.latencyP50Ms, s.latencyMaxMs, r.warmupMs]
      .map((v, i) => pad(v, widths[i])).join(' '));
  }
  lines.push('');
  lines.push('per class (hit@3 / MRR):');
  const modes = Object.keys(report.modes);
  lines.push([pad('class', 14), ...modes.map(m => pad(m, 18))].join(' '));
  for (const cls of QUERY_CLASSES) {
    const cells = modes.map(m => {
      const c = report.modes[m].byClass[cls];
      return pad(c ? `${c.hitAt3}/${c.queries}  ${c.mrr.toFixed(3)}` : '-', 18);
    });
    lines.push([pad(cls, 14), ...cells].join(' '));
  }
  return lines.join('\n');
}

const HELP = `usage: node scripts/eval/search-eval.mjs [options]
  --modes <list>        comma-separated: ${Object.keys(MODES).join(', ')} (default keyword,semantic)
  --json                print the JSON report on stdout instead of the table
  --out <file>          also write the JSON report to <file>
  --limit <n>           results requested per query (default 10)
  --falsify <how>       break the ranking before scoring: ${Object.keys(FALSIFIERS).join(', ')}
  --fixture <file>      catalog fixture (default eval/fixture/catalog.json)
  --queries <file>      query set (default eval/queries.json)
  --thresholds <file>   per-mode and per-class floors; exit 1 below them (default eval/thresholds.json)
  --no-thresholds       report only; do not gate on floors
  --server <file>       server entry point (default dist/server/index-server.js)
  --model-cache <dir>   semantic model cache (default <tmp>/index-server-eval-models)
  --model <name>        semantic model override
  --keep-temp           keep the temp state dir for inspection`;

export async function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) { log(err.message); process.stderr.write(HELP + '\n'); return 2; }
    throw err;
  }
  if (opts.help) { process.stdout.write(HELP + '\n'); return 0; }
  if (!fs.existsSync(opts.server)) { log(`server not built: ${opts.server} (run npm run build)`); return 2; }
  if (opts.thresholds && !fs.existsSync(opts.thresholds)) { log(`thresholds file not found: ${opts.thresholds}`); return 2; }

  const fixtureHash = sha256File(opts.fixture);
  const queriesHash = sha256File(opts.queries);
  const catalog = JSON.parse(fs.readFileSync(opts.fixture, 'utf8'));
  const queries = JSON.parse(fs.readFileSync(opts.queries, 'utf8')).queries;
  const problems = validateQuerySet(queries, catalog);
  if (problems.length) {
    for (const p of problems) log(`query set: ${p}`);
    return 2;
  }

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'index-server-search-eval-'));
  log(`temp state root: ${tempRoot}`);
  const started = performance.now();
  const report = {
    harness: 'search-eval',
    schemaVersion: 1,
    fixture: { path: path.relative(REPO_ROOT, opts.fixture).replace(/\\/g, '/'), entries: catalog.length, sha256: fixtureHash },
    queries: {
      path: path.relative(REPO_ROOT, opts.queries).replace(/\\/g, '/'),
      count: queries.length,
      headline: queries.filter(q => HEADLINE_CLASSES.includes(q.class)).length,
      headlineClasses: HEADLINE_CLASSES,
      sha256: queriesHash,
    },
    limit: opts.limit,
    falsify: opts.falsify ?? null,
    modes: {},
    isolation: {},
  };
  let failure;
  try {
    for (const mode of opts.modes) {
      log(`running ${mode} (${queries.length} queries)`);
      const { warmupMs, perQuery } = await runMode(mode, catalog, queries, opts, tempRoot);
      const headline = perQuery.filter(p => HEADLINE_CLASSES.includes(p.class));
      // summaryAll covers every query and is never gated, so the scoped
      // headline cannot be mistaken for the all-query rate.
      report.modes[mode] = { summary: roundSummary(summarize(headline)), summaryAll: roundSummary(summarize(perQuery)), byClass: byClass(perQuery), warmupMs, perQuery };
    }
    const usageWritten = opts.modes.filter(m => fs.existsSync(path.join(tempRoot, m, 'state', 'data', 'usage-snapshot.json')));
    report.isolation = {
      fixtureUnchanged: sha256File(opts.fixture) === fixtureHash,
      queriesUnchanged: sha256File(opts.queries) === queriesHash,
      usageSnapshotWritten: usageWritten,
    };
    if (!report.isolation.fixtureUnchanged || !report.isolation.queriesUnchanged) {
      failure = 'the committed fixture or query set changed during the run';
    } else if (usageWritten.length) {
      failure = `a usage snapshot was written in mode(s) ${usageWritten.join(', ')}; auto-tracking was not off`;
    }
  } catch (err) {
    failure = err instanceof Error ? err.message : String(err);
  } finally {
    if (opts.keepTemp || failure) log(`kept temp state root for inspection: ${tempRoot}`);
    else fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  report.runtimeMs = Math.round(performance.now() - started);
  if (failure) { log(`FAILED: ${failure}`); return 1; }

  let violations = [];
  if (opts.thresholds) {
    const doc = JSON.parse(fs.readFileSync(opts.thresholds, 'utf8'));
    const floors = doc.floors ?? {};
    const classFloors = doc.classFloors ?? {};
    violations = gateReport(report, floors, classFloors);
    report.thresholds = { file: path.relative(REPO_ROOT, opts.thresholds).replace(/\\/g, '/'), floors, classFloors, violations };
  } else {
    report.thresholds = null;
  }

  const json = JSON.stringify(report, null, 2) + '\n';
  if (opts.out) fs.writeFileSync(opts.out, json, 'utf8');
  process.stdout.write(opts.json ? json : renderTable(report) + '\n');
  log(`done in ${(report.runtimeMs / 1000).toFixed(1)}s`);
  if (violations.length) {
    for (const v of violations) log(`BELOW THRESHOLD: ${describeViolation(v, report.thresholds.file)}`);
    return 1;
  }
  return 0;
}

/** Per-mode floors on the headline summary, then per-class floors on byClass. */
export function gateReport(report, floors, classFloors) {
  const summaries = Object.fromEntries(Object.entries(report.modes).map(([m, r]) => [m, r.summary]));
  const byClassByMode = Object.fromEntries(Object.entries(report.modes).map(([m, r]) => [m, r.byClass]));
  return [
    ...checkThresholds(summaries, floors),
    ...checkClassThresholds(byClassByMode, classFloors, REQUIRED_CLASS_FLOORS),
  ];
}

export function describeViolation(v, file) {
  const who = v.class ? `${v.mode}/${v.class}` : v.mode;
  if (v.metric === '(missing)') return `${who} has floors in ${file} but the report has no ${v.class} queries`;
  if (v.value === null) return `${who} ran with no floors in ${file}; add them`;
  return `${who} ${v.metric} ${v.value.toFixed(3)} < floor ${v.floor}`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, err => {
    log(`FAILED: ${err instanceof Error ? err.stack : err}`);
    process.exitCode = 1;
  });
}
