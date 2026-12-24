#!/usr/bin/env node
// tools/list size probe (issue #687). Measures, does not estimate.
//
//   npm run build && node scripts/diagnostics/measure-tools-list.mjs
//   node scripts/diagnostics/measure-tools-list.mjs --json
//   node scripts/diagnostics/measure-tools-list.mjs --tokenizer-dir C:\tmp\tok
//   node scripts/diagnostics/measure-tools-list.mjs --server <path/to/index-server.js>
//   node scripts/diagnostics/measure-tools-list.mjs --make-compact-dist tmp/687-compact [--shape named|open]
//   node scripts/diagnostics/measure-tools-list.mjs --probe-fields [--server <path>]
//
// For each tier (core / extended / admin) it spawns dist/server/index-server.js
// over stdio, sends initialize + notifications/initialized + tools/list, and
// reports:
//   - tool count
//   - payload chars: JSON.stringify(result.tools), the part a client turns
//     into model context; also the raw JSON-RPC response line length
//   - the largest inputSchemas and the size of every `fields` sub-schema
//   - optionally tokens, when js-tiktoken can be resolved (o200k_base and
//     cl100k_base). These are OpenAI tokenizers, used as a measured proxy;
//     Claude's tokenizer is not published, so treat token columns as
//     tokenizer-specific, and chars as the contract the budget test pins.
//
// Then, for the core tier only, it applies each #687 design option as an
// exact transform of the MEASURED payload and re-measures. The numbers
// therefore describe the option's real output on today's registry, not a
// guess. The transforms are the design, written down; the code PR must
// produce a payload no larger than the variant it implements.
//
// Isolation: every INDEX_SERVER_* variable inherited from the shell is
// stripped, and every state path points into one temp dir (same contract as
// scripts/eval/search-eval.mjs), so the probe cannot read or write a real
// catalog or state root. The temp dir is removed afterwards.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let SERVER = path.join(REPO_ROOT, 'dist', 'server', 'index-server.js');
const TIERS = {
  core: {},
  extended: { INDEX_SERVER_FLAG_TOOLS_EXTENDED: '1' },
  admin: { INDEX_SERVER_FLAG_TOOLS_ADMIN: '1' },
};

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const tokIdx = args.indexOf('--tokenizer-dir');
const tokenizerDir = tokIdx >= 0 ? args[tokIdx + 1] : undefined;

async function loadTokenizers() {
  const tries = [];
  if (tokenizerDir) tries.push(createRequire(path.join(path.resolve(tokenizerDir), 'package.json')));
  tries.push(createRequire(import.meta.url));
  for (const req of tries) {
    try {
      const resolved = req.resolve('js-tiktoken');
      const mod = await import(pathToFileURL(resolved).href);
      const o200k = mod.getEncoding('o200k_base');
      const cl100k = mod.getEncoding('cl100k_base');
      return { o200k: s => o200k.encode(s).length, cl100k: s => cl100k.encode(s).length };
    } catch { /* try next */ }
  }
  return undefined;
}

function isolatedEnv(root, tierEnv) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('INDEX_SERVER_')) env[k] = v;
  const p = (...s) => path.join(root, ...s);
  fs.mkdirSync(p('instructions'), { recursive: true });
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
    INDEX_SERVER_SEMANTIC_ENABLED: '0',
    ...tierEnv,
  };
}

// One server process: initialize, then each request in order, one at a time.
// Resolves with [{ msg, lineChars }] only after the child has exited: on
// Windows a live server still holds its log files and the temp dir cannot be
// removed.
function session(server, env, cwd, requests) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [server], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    let stderr = '';
    let failed;
    const out = [];
    const timer = setTimeout(() => { failed = new Error(`timeout\n${stderr.slice(-2000)}`); child.kill(); }, 120000);
    const send = m => child.stdin.write(JSON.stringify(m) + '\n');
    const next = () => {
      if (out.length === requests.length) {
        child.stdin.end();
        setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, 3000).unref();
        return;
      }
      send({ jsonrpc: '2.0', id: 100 + out.length, ...requests[out.length] });
    };
    child.stderr.on('data', d => { stderr = (stderr + d).slice(-8000); });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      buf += chunk;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1) {
          send({ jsonrpc: '2.0', method: 'notifications/initialized' });
          next();
        } else if (msg.id === 100 + out.length) {
          out.push({ msg, lineChars: line.length });
          next();
        }
      }
    });
    child.on('exit', code => {
      clearTimeout(timer);
      if (failed) reject(failed);
      else if (out.length === requests.length) resolve(out);
      else reject(new Error(`server exited ${code} after ${out.length}/${requests.length} responses\n${stderr.slice(-2000)}`));
    });
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'measure-tools-list', version: '1' } } });
  });
}

async function toolsList(env, cwd) {
  const [{ msg, lineChars }] = await session(SERVER, env, cwd, [{ method: 'tools/list', params: {} }]);
  if (msg.error) throw new Error(msg.error.message);
  return { tools: msg.result.tools, lineChars };
}

const len = v => JSON.stringify(v).length;
const clone = v => JSON.parse(JSON.stringify(v));
const find = (tools, name) => tools.find(t => t.name === name);

// ── #687 option transforms (applied to the measured core payload) ────────────

// Compact `fields`: one open object whose description names the accepted keys.
// Server-side, compileInstructionFieldFilter() still rejects unknown keys and
// bad values (src/services/instructionFieldFilters.ts), so the contract that
// is enforced is unchanged; only the advertised shape shrinks.
function compactFields(full, intro) {
  const keys = Object.keys(full.properties || {});
  return {
    type: 'object',
    minProperties: 1,
    additionalProperties: true,
    description: `${intro} Keys: ${keys.join(', ')}. Canonical fields take a value or an array (OR; contains-any for array fields). *Min/*Max take numbers, *After/*Before take ISO date-times. Unknown keys are rejected server-side. Full schema: index_dispatch action=capabilities (searchFields).`,
  };
}

// Named compact `fields` (Trinity, #687 Q2: published == validated). The key
// names are listed once, as a propertyNames enum, so ajv mode still rejects
// unknown names at the schema layer. Value checks stay in
// compileInstructionFieldFilter, which is the real gate in both modes.
function namedFields(full, intro) {
  return {
    type: 'object',
    minProperties: 1,
    propertyNames: { enum: Object.keys(full.properties || {}) },
    description: `${intro} Canonical fields take a value or an array (OR; contains-any for array fields). *Min/*Max take numbers, *After/*Before take ISO date-times. Value shapes: index_dispatch action=capabilities (searchFields).`,
  };
}

// Intra-schema $defs: replace every oneOf [X, {type:array, items:X}] pair with a
// $ref to one shared definition per distinct X. MCP inputSchemas are
// standalone documents, so $ref cannot point across tools; this is the only
// sharing $defs can buy.
function defsFields(full) {
  const out = clone(full);
  const defs = {};
  const byKey = new Map();
  for (const [name, prop] of Object.entries(out.properties)) {
    const o = prop.oneOf;
    if (!Array.isArray(o) || o.length !== 2 || o[1].type !== 'array') continue;
    const key = JSON.stringify(o[0]);
    if (!byKey.has(key)) { const id = `v${byKey.size}`; byKey.set(key, id); defs[id] = { oneOf: [o[0], { type: 'array', minItems: 1, items: o[0] }] }; }
    out.properties[name] = { $ref: `#/$defs/${byKey.get(key)}` };
  }
  return { out, defs };
}

// G1 keeps one short sentence (≤ 80 chars) on every index_dispatch param that
// is destructive or not inferable from its name, type and enum (Morpheus,
// review of #731). Every other param description is dropped. Checked at load so
// a description that grows past the cap fails the probe instead of being
// measured.
const CURATED_DISPATCH_PARAM_DOCS = {
  mode: 'remove: "purge" deletes, "archive" keeps. Also the search or import mode.',
  purge: 'Remove action: true deletes permanently instead of archiving.',
  force: 'Required to remove more than INDEX_SERVER_MAX_BULK_DELETE entries at once.',
  dryRun: 'Preview what remove or patch would do, without writing anything.',
  missingOk: 'Remove action: do not fail when an id does not exist.',
  overwrite: 'Add action: replace an existing entry that has the same id.',
  expectedSourceHash: 'Patch action: refuse the write unless the stored sourceHash matches.',
  op: 'Patch op: splice, append, prepend, replace, or metadata (body untouched).',
  find: 'Patch replace: literal substring to find. Never treated as a regex.',
  replaceWith: 'Patch replace: replacement text. Defaults to empty, deleting the match.',
  replaceAll: 'Patch replace: replace every occurrence, not only the first.',
  bodyOffset: 'Start offset in UTF-16 code units, for get paging and patch splice.',
  bodyLength: 'Patch splice: code units to remove at bodyOffset. Default 0 only inserts.',
  restoreMode: 'Restore action: "reject" (default) refuses collisions; "overwrite" replaces.',
  includeArchived: 'Read actions: also return archived entries. Exclusive with onlyArchived.',
  onlyArchived: 'Read actions: return only archived entries. Exclusive with includeArchived.',
  limit: 'Maximum results. On list, 0 returns every entry. Default page size is 50.',
};
for (const [name, text] of Object.entries(CURATED_DISPATCH_PARAM_DOCS)) {
  if (text.length > 80 || !text.endsWith('.')) throw new Error(`curated description for ${name} must be one sentence of at most 80 chars (${text.length})`);
}

// Same shape as the code PR's budget-test assertion: every curated param must
// exist on index_dispatch and carry exactly its curated description.
function missingCurated(tools) {
  const props = find(tools, 'index_dispatch').inputSchema.properties;
  return Object.entries(CURATED_DISPATCH_PARAM_DOCS).filter(([n, text]) => props[n]?.description !== text).map(([n]) => n);
}

function variants(core) {
  const v = [];
  const base = clone(core);
  v.push(['baseline (today)', base]);

  const a = clone(core);
  delete find(a, 'index_dispatch').inputSchema.properties.fields;
  v.push(['A. drop index_dispatch.fields (keep index_search copy)', a]);

  const fullFields = find(core, 'index_search').inputSchema.properties.fields;
  const b = clone(a);
  find(b, 'index_search').inputSchema.properties.fields = compactFields(fullFields, 'Structural predicates over canonical instruction fields.');
  v.push(['B. A + compact index_search.fields (open object, key list in description)', b]);

  const bn = clone(a);
  find(bn, 'index_search').inputSchema.properties.fields = namedFields(fullFields, 'Structural predicates over canonical instruction fields.');
  v.push(['Bn. A + compact index_search.fields (propertyNames enum; published == validated)', bn]);

  const c = clone(core);
  for (const name of ['index_search', 'index_dispatch']) {
    const s = find(c, name).inputSchema;
    const { out, defs } = defsFields(s.properties.fields);
    s.properties.fields = out;
    s.$defs = { ...(s.$defs || {}), ...defs };
  }
  v.push(['C. $defs inside each schema (no cross-tool sharing possible)', c]);

  const d = clone(core);
  for (const name of ['index_search', 'index_dispatch']) {
    find(d, name).inputSchema.properties.fields = compactFields(fullFields, 'Structural predicates.');
  }
  v.push(['D. compact fields on both tools (keep both)', d]);

  const e = clone(b);
  const dispatch = find(e, 'index_dispatch');
  dispatch.description = 'Unified dispatcher for instruction index operations. Required: "action". Use action="capabilities" for every action and its parameters; prefer index_search for search.';
  for (const p of Object.values(dispatch.inputSchema.properties)) {
    if (p && typeof p === 'object' && typeof p.description === 'string' && p.description.length > 60) {
      p.description = p.description.split(/(?<=\.)\s/)[0].slice(0, 60);
    }
  }
  v.push(['E. B + trim index_dispatch description and param docs to ≤60 chars', e]);

  // index_dispatch is SELF_VALIDATING (src/server/toolInvocationGuard.ts:45):
  // the guard never validates it against its inputSchema, so its per-param
  // descriptions are advisory text only, and the tool description already
  // lists the key params by action.
  const shortDispatch = find(e, 'index_dispatch').description;
  const dropParamDocs = tools => {
    const props = find(tools, 'index_dispatch').inputSchema.properties;
    // Nested descriptions go too, e.g. the body text that
    // withDynamicInstructionBodyLimits injects under entry.properties.body;
    // constraints such as maxLength stay.
    const strip = s => {
      if (!s || typeof s !== 'object') return;
      delete s.description;
      for (const v of Object.values(s)) {
        if (Array.isArray(v)) v.forEach(strip);
        else if (v && typeof v === 'object') strip(v);
      }
    };
    for (const [name, p] of Object.entries(props)) {
      if (!p || typeof p !== 'object') continue;
      strip(p);
      if (CURATED_DISPATCH_PARAM_DOCS[name]) p.description = CURATED_DISPATCH_PARAM_DOCS[name];
    }
    const missing = missingCurated(tools);
    if (missing.length) throw new Error(`curated index_dispatch params missing from the schema: ${missing.join(', ')}`);
    return tools;
  };
  const g1 = dropParamDocs(clone(b));
  v.push(['G1. B + index_dispatch param descriptions cut to the curated set (types/enums kept)', g1]);

  const g2 = clone(g1);
  find(g2, 'index_dispatch').description = shortDispatch;
  v.push(['G2. G1 + short index_dispatch tool description (pointer to capabilities)', g2]);

  const g1n = dropParamDocs(clone(bn));
  v.push(['G1n. Bn + index_dispatch param descriptions cut to the curated set', g1n]);

  const g2n = clone(g1n);
  find(g2n, 'index_dispatch').description = shortDispatch;
  v.push(['G2n. G1n + short index_dispatch tool description', g2n]);

  // Optional headroom trade: a shorter index_search description. Its mode
  // param already documents the default-mode rule, so the tool description
  // need not repeat it.
  const g3n = clone(g2n);
  find(g3n, 'index_search').description = '🔍 PRIMARY: Search instructions by keywords, phrase or structural fields; returns instruction IDs. Modes: keyword (substring), regex, semantic (embeddings); omit mode for the server default. Use this FIRST, then index_dispatch get for details.';
  v.push(['G3n. G2n + shorter index_search description (RECOMMENDED)', g3n]);

  // Falsification row for the CI budget test: the recommended shape with the
  // duplicated index_dispatch.fields copy put back must FAIL the 12k budget.
  const x = clone(g3n);
  find(x, 'index_dispatch').inputSchema.properties.fields = clone(find(core, 'index_dispatch').inputSchema.properties.fields);
  v.push(['X. falsify: G3n + re-add the full index_dispatch.fields copy (must FAIL)', x]);

  const f = clone(a);
  find(f, 'index_search').inputSchema.properties.fields = { type: 'object', minProperties: 1, additionalProperties: true, description: 'Structural predicates over canonical instruction fields. Keys and value shapes: index_dispatch action=capabilities (searchFields). Unknown keys are rejected.' };
  v.push(['F. A + fields reduced to a pointer (no key list; keys only via capabilities)', f]);

  return v;
}

function fieldsReport(tools) {
  return tools
    .filter(t => t.inputSchema?.properties?.fields?.properties)
    .map(t => ({ tool: t.name, fieldsChars: len(t.inputSchema.properties.fields), fieldsProps: Object.keys(t.inputSchema.properties.fields.properties).length, inputSchemaChars: len(t.inputSchema) }));
}

// ── --make-compact-dist <dir>: a scratch build of option Bn/B, no src change ─
// Copies dist/, schemas/ and package.json into <dir> (which must sit inside the repo so
// node_modules resolves) and patches the two `fields` sites in
// dist/services/toolRegistry.js: index_dispatch's copy is deleted and
// index_search's is replaced by namedFields() (--shape named, the default) or
// compactFields() (--shape open). Each patch must apply exactly once or the
// command fails, so a moved call site cannot yield a silently unpatched
// "compact" build.
function makeCompactDist(dir, shape) {
  if (shape !== 'named' && shape !== 'open') throw new Error(`--shape must be named or open, got ${shape}`);
  const shapeFn = shape === 'named' ? namedFields : compactFields;
  const target = path.resolve(dir);
  if (!target.startsWith(REPO_ROOT + path.sep)) throw new Error(`${target} must be inside ${REPO_ROOT} so node_modules resolves`);
  fs.rmSync(target, { recursive: true, force: true });
  fs.cpSync(path.join(REPO_ROOT, 'dist'), path.join(target, 'dist'), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'package.json'), path.join(target, 'package.json'));
  fs.cpSync(path.join(REPO_ROOT, 'schemas'), path.join(target, 'schemas'), { recursive: true });
  const req = createRequire(path.join(REPO_ROOT, 'package.json'));
  const full = req(path.join(REPO_ROOT, 'dist', 'schemas', 'instructionSchema.js')).buildInstructionSearchFieldsSchema();
  const file = path.join(target, 'dist', 'services', 'toolRegistry.js');
  let src = fs.readFileSync(file, 'utf8');
  const call = '{ ...(0, instructionSchema_1.buildInstructionSearchFieldsSchema)(), description: ';
  const dispatchSite = `fields: ${call}'Structural field predicates for search action. Unknown fields are rejected.' },`;
  const searchSite = `fields: ${call}'Structural predicates over canonical instruction fields. Scalar arrays use OR semantics; unknown fields are rejected.' }`;
  for (const [site, replacement] of [
    [dispatchSite, ''],
    [searchSite, `fields: ${JSON.stringify(shapeFn(full,'Structural predicates over canonical instruction fields.'))}`],
  ]) {
    const n = src.split(site).length - 1;
    if (n !== 1) throw new Error(`expected exactly 1 occurrence of a fields site in ${file}, found ${n}: ${site.slice(0, 80)}...`);
    src = src.replace(site, replacement);
  }
  fs.writeFileSync(file, src);
  return path.join(target, 'dist', 'server', 'index-server.js');
}

// ── --probe-fields: server-side validation of `fields`, per build and mode ───
// Sends the same malformed and valid `fields` payloads through index_search
// and index_dispatch(search) under the default zod validator and under
// INDEX_SERVER_VALIDATION_MODE=ajv, and prints the outcome of each call. Run
// it against today's build and the --make-compact-dist build; identical rows
// mean the compact published schema does not change what the server accepts
// or the error it returns.
const FIELD_CASES = [
  ['unknown key', { bogus: 1 }],
  ['empty object', {}],
  ['canonical wrong type', { priority: 'high' }],
  ['canonical bad enum', { audience: 'nobody' }],
  ['range wrong type', { priorityMin: 'a' }],
  ['date unparseable', { createdAfter: 'not-a-date' }],
  // #733: every non-object shape gets the same sentence from both tools.
  ['not an object', 'contentType=instruction'],
  ['not an object: number', 5],
  ['not an object: array', ['contentType']],
  ['not an object: null', null],
  ['valid scalar', { contentType: 'instruction' }],
  ['valid OR array', { audience: ['all', 'group'] }],
];

function outcome(msg) {
  if (msg.error) return `rpc ${msg.error.code}: ${msg.error.message}`;
  const text = msg.result?.content?.[0]?.text ?? '';
  let body;
  try { body = JSON.parse(text); } catch { body = undefined; }
  if (msg.result?.isError) return `isError: ${String(body?.error ?? body?.message ?? text).slice(0, 160)}`;
  if (body?.error) return `error: ${String(body.message ?? body.reason ?? body.error).slice(0, 160)}`;
  const n = body?.results?.length ?? body?.items?.length ?? body?.instructionIds?.length ?? body?.count;
  return `ok (${n ?? '?'} results)`;
}

async function probeFields(server) {
  const catalog = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'eval', 'fixture', 'catalog.json'), 'utf8'));
  const requests = [];
  for (const [, fields] of FIELD_CASES) {
    requests.push({ method: 'tools/call', params: { name: 'index_search', arguments: { keywords: ['build'], mode: 'keyword', fields } } });
    requests.push({ method: 'tools/call', params: { name: 'index_dispatch', arguments: { action: 'search', keywords: ['build'], mode: 'keyword', fields } } });
  }
  const rows = [];
  for (const mode of ['zod', 'ajv']) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-fields-'));
    try {
      const env = isolatedEnv(root, { INDEX_SERVER_VALIDATION_MODE: mode });
      for (const e of catalog) fs.writeFileSync(path.join(root, 'instructions', `${e.id}.json`), JSON.stringify(e));
      const out = await session(server, env, root, requests);
      FIELD_CASES.forEach(([label], i) => rows.push({ mode, case: label, index_search: outcome(out[2 * i].msg), index_dispatch: outcome(out[2 * i + 1].msg) }));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
  return rows;
}

const serverIdx = args.indexOf('--server');
const serverOverride = serverIdx >= 0 ? path.resolve(args[serverIdx + 1]) : undefined;
const compactIdx = args.indexOf('--make-compact-dist');
if (compactIdx >= 0) {
  const shapeIdx = args.indexOf('--shape');
  console.log(makeCompactDist(args[compactIdx + 1], shapeIdx >= 0 ? args[shapeIdx + 1] : 'named'));
  process.exit(0);
}
if (args.includes('--probe-fields')) {
  const rows = await probeFields(serverOverride ?? SERVER);
  if (asJson) process.stdout.write(JSON.stringify(rows, null, 2) + '\n');
  else {
    console.log(`server: ${path.relative(REPO_ROOT, serverOverride ?? SERVER)}\n`);
    console.log('| validator | fields case | index_search | index_dispatch action:search |');
    console.log('|---|---|---|---|');
    for (const r of rows) console.log(`| ${r.mode} | ${r.case} | ${r.index_search.replace(/[\\|]/g, '\\$&')} | ${r.index_dispatch.replace(/[\\|]/g, '\\$&')} |`);
  }
  process.exit(0);
}
if (serverOverride) SERVER = serverOverride;

const tok = await loadTokenizers();
const report = { server: path.relative(REPO_ROOT, SERVER), tokenizer: tok ? 'js-tiktoken o200k_base + cl100k_base' : 'none (chars only)', tiers: {}, variants: [] };
if (!fs.existsSync(SERVER)) { console.error(`missing ${SERVER}; run npm run build first`); process.exit(2); }

let coreTools;
for (const [tier, tierEnv] of Object.entries(TIERS)) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'measure-tools-list-'));
  try {
    const { tools, lineChars } = await toolsList(isolatedEnv(root, tierEnv), root);
    const payload = JSON.stringify(tools);
    const top = tools.map(t => ({ tool: t.name, inputSchemaChars: len(t.inputSchema), descriptionChars: (t.description || '').length })).sort((x, y) => y.inputSchemaChars - x.inputSchemaChars).slice(0, 5);
    report.tiers[tier] = {
      tools: tools.length,
      payloadChars: payload.length,
      responseLineChars: lineChars,
      ...(tok ? { o200kTokens: tok.o200k(payload), cl100kTokens: tok.cl100k(payload) } : {}),
      fields: fieldsReport(tools),
      largest: top,
    };
    if (tier === 'core') coreTools = tools;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// The transforms assume today's shape (full `fields` on both tools); on any
// other build, e.g. --make-compact-dist, only the tier table is meaningful.
const todayShape = ['index_search', 'index_dispatch'].every(n => find(coreTools, n)?.inputSchema?.properties?.fields?.properties);
for (const [label, tools] of todayShape ? variants(coreTools) : []) {
  const s = JSON.stringify(tools);
  if (label.includes('RECOMMENDED')) {
    // Falsify the curated-description assertion: delete one and it must fail.
    const broken = clone(tools);
    delete find(broken, 'index_dispatch').inputSchema.properties.purge.description;
    report.curatedCheck = { recommended: missingCurated(tools), withPurgeDescriptionDeleted: missingCurated(broken) };
    report.recommendedByTool = tools.map(t => ({ tool: t.name, chars: len(t), descriptionChars: (t.description || '').length, inputSchemaChars: len(t.inputSchema) })).sort((x, y) => y.chars - x.chars);
  }
  report.variants.push({ option: label, payloadChars: s.length, ...(tok ? { o200kTokens: tok.o200k(s) } : {}), budget12k: s.length <= 12000 ? 'PASS' : 'FAIL' });
}

if (asJson) {
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
} else {
  const t = report.tiers;
  console.log(`tokenizer: ${report.tokenizer}\n`);
  console.log('| tier | tools | payload chars | response line chars | o200k tokens | cl100k tokens |');
  console.log('|---|---:|---:|---:|---:|---:|');
  for (const [k, r] of Object.entries(t)) console.log(`| ${k} | ${r.tools} | ${r.payloadChars} | ${r.responseLineChars} | ${r.o200kTokens ?? '-'} | ${r.cl100kTokens ?? '-'} |`);
  console.log('\n`fields` sub-schemas (core):');
  console.log('| tool | inputSchema chars | fields chars | fields properties |');
  console.log('|---|---:|---:|---:|');
  for (const f of t.core.fields) console.log(`| ${f.tool} | ${f.inputSchemaChars} | ${f.fieldsChars} | ${f.fieldsProps} |`);
  console.log('\nlargest core inputSchemas:');
  for (const l of t.core.largest) console.log(`  ${l.tool}: inputSchema ${l.inputSchemaChars}, description ${l.descriptionChars}`);
  if (!todayShape) { console.log('\n(option transforms skipped: this build does not have the full `fields` schema on both tools)'); process.exit(0); }
  console.log('\n#687 options applied to the measured core payload:');
  console.log('| option | payload chars | o200k tokens | ≤12k |');
  console.log('|---|---:|---:|---|');
  for (const v of report.variants) console.log(`| ${v.option} | ${v.payloadChars} | ${v.o200kTokens ?? '-'} | ${v.budget12k} |`);
  const cc = report.curatedCheck;
  const n = Object.keys(CURATED_DISPATCH_PARAM_DOCS).length;
  console.log(`\ncurated index_dispatch descriptions on the recommended shape: ${n - cc.recommended.length}/${n} present (${cc.recommended.length ? 'FAIL: ' + cc.recommended.join(', ') : 'PASS'}); with purge's deleted: ${cc.withPurgeDescriptionDeleted.length ? 'FAIL: missing ' + cc.withPurgeDescriptionDeleted.join(', ') : 'PASS (check cannot fail!)'}`);
  console.log('\nrecommended shape, per tool:');
  console.log('| tool | chars | description | inputSchema |');
  console.log('|---|---:|---:|---:|');
  for (const r of report.recommendedByTool) console.log(`| ${r.tool} | ${r.chars} | ${r.descriptionChars} | ${r.inputSchemaChars} |`);
}
