#!/usr/bin/env node
/* global window, document */ // used inside page.evaluate callbacks (browser context)
/**
 * Capture the dashboard screenshots used by README / docs (docs-user D3 list).
 *
 * Repeatable by design:
 *  - starts its OWN sandbox server (built dist/, SQLite backend by default) with
 *    every data path inside one sandbox directory, on a dashboard port in 4000-4999;
 *  - seeds the same neutral demo catalog every run (short engineering lessons,
 *    edits that create revisions, archived entries, usage, feedback, messages,
 *    backups, embeddings);
 *  - fixed viewport, device scale, colour scheme, locale and time zone;
 *  - stops the server it started on success, failure or Ctrl+C.
 *
 * Privacy: the dashboard displays paths (catalog dir, SQLite file, embedding
 * cache, log file). So the sandbox lives at a neutral, fixed location
 * (<system drive>\demo\index-server on Windows, /tmp/demo/index-server
 * elsewhere), the server runs with that directory as its cwd and home, and
 * before each shot the page text and every form value are scanned for the
 * current user name, host name, home directory, temp directory and repo path.
 * A hit fails the run and the image is not written.
 *
 * Usage:
 *   npm run build
 *   node scripts/testing/capture-screenshots.mjs [options]
 *
 * Options:
 *   --out <dir>          output directory (default docs/screenshots)
 *   --backend <b>        sqlite (default) | json
 *   --port <n>           dashboard port, 4000-4999 (default 4180)
 *   --sandbox <dir>      sandbox root (default above); must be new or a previous sandbox
 *   --model-cache <dir>  copy an existing embedding model cache into the sandbox
 *                        (else the model is downloaded into the sandbox on Compute);
 *                        env CAPTURE_MODEL_CACHE works too
 *   --only <a,b>         capture only these shot names (without .png)
 *   --warmup-min <n>     wait n minutes after seeding so the 5-minute catalog
 *                        sampler adds points to the Overview charts (default 0)
 *   --channel <name>     browser: Playwright's bundled chromium (default), or an
 *                        installed chrome / msedge; env CAPTURE_BROWSER_CHANNEL
 *   --viewport <WxH>     window size (default 1440x900, the size the docs use)
 *   --keep               leave the sandbox on disk (it still stops the server)
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const VIEWPORT = { width: 1440, height: 900 };
const MARKER = '.capture-sandbox';

// ---------------------------------------------------------------- arguments
function parseArgs(argv) {
  const o = { out: path.join(REPO, 'docs', 'screenshots'), backend: 'sqlite', port: 4180, sandbox: null,
    modelCache: process.env.CAPTURE_MODEL_CACHE || null, only: null, warmupMin: 0, keep: false, viewport: { ...VIEWPORT }, channel: process.env.CAPTURE_BROWSER_CHANNEL || null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { const v = argv[++i]; if (v === undefined) throw new Error(`${a} needs a value`); return v; };
    if (a === '--out') o.out = path.resolve(next());
    else if (a === '--backend') o.backend = next();
    else if (a === '--port') o.port = Number(next());
    else if (a === '--sandbox') o.sandbox = path.resolve(next());
    else if (a === '--model-cache') o.modelCache = path.resolve(next());
    else if (a === '--only') o.only = new Set(next().split(',').map((s) => s.trim()).filter(Boolean));
    else if (a === '--warmup-min') o.warmupMin = Number(next());
    else if (a === '--keep') o.keep = true;
    else if (a === '--channel') o.channel = next();
    else if (a === '--viewport') {
      const m = /^(\d{3,4})x(\d{3,4})$/.exec(next());
      if (!m) throw new Error('--viewport must look like 1280x800');
      o.viewport = { width: Number(m[1]), height: Number(m[2]) };
    }
    else throw new Error(`unknown option ${a}`);
  }
  if (!['sqlite', 'json'].includes(o.backend)) throw new Error('--backend must be sqlite or json');
  if (!(o.port >= 4000 && o.port <= 4999)) throw new Error('--port must be 4000-4999');
  if (o.port === 4045 || o.port === 4190) throw new Error('--port: fetch() refuses ports 4045 and 4190 (WHATWG bad ports)');
  if (!o.sandbox) {
    o.sandbox = process.platform === 'win32'
      ? path.join(`${process.env.SystemDrive || 'C:'}\\`, 'demo', 'index-server')
      : path.join('/tmp', 'demo', 'index-server');
  }
  return o;
}

// ---------------------------------------------------------------- sandbox
function prepareSandbox(root) {
  if (fs.existsSync(root)) {
    if (!fs.existsSync(path.join(root, MARKER))) {
      throw new Error(`${root} exists and was not created by this script; choose another --sandbox`);
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
  fs.mkdirSync(path.join(root, 'instructions'), { recursive: true });
  fs.mkdirSync(path.join(root, 'state'), { recursive: true });
  fs.writeFileSync(path.join(root, MARKER), 'created by scripts/testing/capture-screenshots.mjs\n');
}

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name), d = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(s, d); else fs.copyFileSync(s, d);
  }
}

/** Strings that must never appear in an image. */
function forbiddenStrings() {
  const out = new Set();
  const add = (v) => { if (v && String(v).length >= 3) out.add(String(v)); };
  try { add(os.userInfo().username); } catch { /* no user info */ }
  add(os.hostname());
  add(os.homedir());
  add(os.tmpdir());
  add(REPO);
  add(process.env.USERDOMAIN);
  add(process.env.COMPUTERNAME);
  // Also the forward-slash and escaped forms of paths.
  for (const v of [...out]) { if (v.includes('\\')) { add(v.replace(/\\/g, '/')); add(v.replace(/\\/g, '\\\\')); } }
  return [...out];
}

// ---------------------------------------------------------------- server
function serverEnv(o, root) {
  const state = path.join(root, 'state');
  const env = { ...process.env };
  // Never inherit index-server settings from the calling shell.
  for (const k of Object.keys(env)) if (k.startsWith('INDEX_SERVER_')) delete env[k];
  return {
    ...env,
    HOME: root, USERPROFILE: root,
    INDEX_SERVER_DASHBOARD: '1',
    INDEX_SERVER_DASHBOARD_GRAPH: '1', // the Graph tab is off by default
    INDEX_SERVER_DASHBOARD_PORT: String(o.port),
    INDEX_SERVER_DIR: path.join(root, 'instructions'),
    INDEX_SERVER_STATE_ROOT: state,
    // No INDEX_SERVER_SQLITE_PATH / EMBEDDING_PATH: the images show the 1.50.0 defaults
    // (per-catalog databases under <STATE_ROOT>/data/catalogs/), all inside the sandbox.
    INDEX_SERVER_SEMANTIC_CACHE_DIR: path.join(state, 'data', 'models'),
    INDEX_SERVER_BACKUPS_DIR: path.join(root, 'backups'),
    INDEX_SERVER_STORAGE_BACKEND: o.backend,
    INDEX_SERVER_SEMANTIC_ENABLED: '1',
    // With a copied model cache, never reach the network; without one, the model
    // is downloaded into the sandbox on Compute.
    INDEX_SERVER_SEMANTIC_LOCAL_ONLY: o.modelCache ? '1' : '0',
    INDEX_SERVER_REVISION_HISTORY_ENABLED: '1',
    INDEX_SERVER_MUTATION: '1',
    // Tests may set o.adminKey to exercise the dashboard with an admin key.
    INDEX_SERVER_ADMIN_API_KEY: o.adminKey || '',
    // Tests may set o.extraEnv to start a sandbox in a particular state (e.g. a storage warning).
    ...(o.extraEnv || {}),
  };
}

function get(url) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: 2000 }, (res) => { res.resume(); resolve(res.statusCode || 0); });
    req.on('error', () => resolve(0));
    req.on('timeout', () => { req.destroy(); resolve(0); });
  });
}

async function startServer(o, root) {
  const entry = path.join(REPO, 'dist', 'server', 'index-server.js');
  if (!fs.existsSync(entry)) throw new Error('dist/ is missing; run npm run build first');
  const log = [];
  apiKey = o.adminKey || '';
  const proc = spawn(process.execPath, [entry], { cwd: root, env: serverEnv(o, root), stdio: ['pipe', 'pipe', 'pipe'] });
  const keep = (d) => { log.push(String(d)); if (log.length > 400) log.shift(); };
  proc.stdout.on('data', keep);
  proc.stderr.on('data', keep);
  const base = `http://127.0.0.1:${o.port}`;
  const t0 = Date.now();
  while (Date.now() - t0 < 60_000) {
    if (proc.exitCode !== null) break;
    if ((await get(`${base}/admin`)) === 200) return { proc, base, log };
    await new Promise((r) => setTimeout(r, 400));
  }
  await stopServer({ proc });
  throw new Error(`server did not start on ${base}:\n${log.join('').slice(-3000)}`);
}

async function stopServer(srv) {
  if (!srv || !srv.proc || srv.proc.exitCode !== null) return;
  const exited = new Promise((r) => srv.proc.once('exit', r));
  try { srv.proc.stdin.end(); } catch { /* already closed */ }
  srv.proc.kill();
  const done = await Promise.race([exited.then(() => true), new Promise((r) => setTimeout(() => r(false), 8000))]);
  if (!done) srv.proc.kill('SIGKILL');
}

/** Admin key for api() calls, set by startServer() when the sandbox has one. */
let apiKey = '';

async function api(base, method, p, body) {
  const headers = { 'Content-Type': 'application/json', 'X-Index-Server': '1', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) };
  const res = await fetch(base + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (!res.ok) throw new Error(`${method} ${p} -> ${res.status} ${text.slice(0, 300)}`);
  return json;
}
const tool = (base, name, args) => api(base, 'POST', `/api/tools/${name}`, args);

// ---------------------------------------------------------------- demo content
/**
 * Protocol values come from the built shared sources, never hand-typed copies
 * (contentTypeSourceOfTruth.spec.ts). Both modules are side-effect free: they
 * import nothing but zod, so loading them here starts no logger and writes no
 * state. Picked by position in the canonical tuple:
 *   USAGE_ACTIONS  = [retrieved, applied, cited]
 *   USAGE_SIGNALS  = [helpful, not-relevant, outdated, applied]
 *   MESSAGE_PRIORITIES = [low, normal, high, critical]
 */
function sharedEnums() {
  const req = createRequire(import.meta.url);
  const dist = (p) => path.join(REPO, 'dist', ...p.split('/'));
  const { USAGE_ACTIONS, USAGE_SIGNALS } = req(dist('services/protocolEnums.js'));
  const { MESSAGE_PRIORITIES } = req(dist('services/messaging/messagingTypes.js'));
  const [RETRIEVED, APPLIED] = USAGE_ACTIONS;
  const [HELPFUL, , OUTDATED] = USAGE_SIGNALS;
  const [, , PRIORITY_HIGH] = MESSAGE_PRIORITIES;
  return { RETRIEVED, APPLIED, HELPFUL, OUTDATED, PRIORITY_HIGH };
}

const LESSONS = [
  ['retry-idempotent-writes', 'Retry only idempotent writes', ['reliability', 'http'], 'Retry a failed write only when the request carries an idempotency key. Without one, a timeout can hide a write that succeeded, and a retry creates a duplicate.'],
  ['timeouts-on-every-call', 'Set a timeout on every outbound call', ['reliability', 'http'], 'Every network call needs an explicit timeout shorter than the caller\'s own deadline. A missing timeout turns one slow dependency into a stuck worker pool.'],
  ['pin-tool-versions', 'Pin build tool versions in CI', ['ci', 'build'], 'Pin compilers, linters and package managers to exact versions in CI. A floating "latest" makes yesterday\'s green build fail today with no code change.'],
  ['flaky-test-quarantine', 'Quarantine a flaky test with an owner and a date', ['testing', 'ci'], 'Move a flaky test to a quarantine list that names an owner and a review date. Never delete it silently and never retry it until it passes.'],
  ['structured-logging', 'Log structured events, not sentences', ['observability', 'logging'], 'Emit one JSON object per event with timestamp, level, message and a request id. Free-text log lines cannot be filtered or joined across services.'],
  ['alert-on-symptoms', 'Alert on user-facing symptoms', ['observability', 'alerting'], 'Page on error rate and latency that users feel. Alerts on internal causes such as CPU belong on a dashboard, not on a pager.'],
  ['schema-migrations-forward', 'Make schema migrations forward-compatible', ['database', 'deployment'], 'Add columns as nullable, deploy readers, backfill, then enforce. Each step must work with both the previous and the next version of the code.'],
  ['sqlite-wal-checkpoint', 'Checkpoint the SQLite WAL after bulk loads', ['database', 'sqlite'], 'After a large import, run a WAL checkpoint so the write-ahead log does not grow without bound and readers see a compact file.'],
  ['secrets-out-of-config', 'Keep secrets out of config files', ['security', 'configuration'], 'Read secrets from the platform secret store or the process environment at start-up. A secret in a committed config file is a leaked secret.'],
  ['least-privilege-tokens', 'Scope tokens to the least privilege', ['security', 'identity'], 'Issue tokens for one audience and the narrowest set of permissions, with a short lifetime. Broad, long-lived tokens turn one leak into a full compromise.'],
  ['feature-flag-cleanup', 'Remove a feature flag once it is fully rolled out', ['deployment', 'code-quality'], 'Every flag gets an expiry. When a flag has been on everywhere for two releases, delete it and the dead branch it guards.'],
  ['review-small-changes', 'Keep pull requests small', ['code-review', 'process'], 'A change that a reviewer can read in fifteen minutes gets a real review. Split refactors from behaviour changes.'],
  ['backup-restore-drill', 'Test restores, not just backups', ['operations', 'backup'], 'A backup is only proven by a restore. Run a restore drill on a schedule and record how long it took.'],
  ['cache-invalidation-keys', 'Version cache keys with the data shape', ['performance', 'caching'], 'Include a schema or derivation version in every cache key, so a format change reads as a miss instead of returning stale or malformed data.'],
  ['graceful-shutdown', 'Drain in-flight work on shutdown', ['reliability', 'operations'], 'On SIGTERM stop accepting new work, finish or hand back what is in flight, flush buffers, then exit within the platform\'s grace period.'],
];

/**
 * Edits made the way agents make them: index_dispatch patch calls with a
 * summary and a version bump, a little apart in time. Each becomes a revision
 * whose timeline row says what changed.
 */
const EDITS = {
  'retry-idempotent-writes': [
    { op: 'append', text: '\n\nUse exponential backoff with jitter between attempts.', summary: 'Add backoff with jitter', bump: 'minor' },
    { op: 'replace', find: 'with jitter between attempts.', replaceWith: "with jitter, and cap the total retry time at the caller's deadline.", summary: "Cap retries at the caller's deadline", bump: 'patch' },
    { op: 'append', text: '\n\nLog each retry with the attempt number and the idempotency key.', summary: 'Log every retry attempt', bump: 'patch' },
  ],
  'structured-logging': [
    { op: 'append', text: '\n\nKeep field names stable between releases; dashboards and alerts depend on them.', summary: 'Keep field names stable', bump: 'patch' },
  ],
  'flaky-test-quarantine': [
    { op: 'append', text: '\n\nTrack the size of the quarantine list as a metric.', summary: 'Track quarantine size', bump: 'minor' },
    { op: 'replace', find: 'as a metric.', replaceWith: 'as a metric, and fail the build when an entry is past its review date.', summary: 'Fail the build on overdue quarantine entries', bump: 'patch' },
  ],
  'secrets-out-of-config': [
    { op: 'append', text: '\n\nIf one was committed, rotate it; deleting the line does not un-leak it.', summary: 'Rotate leaked secrets', bump: 'patch' },
  ],
};

async function seed(base, backend) {
  const E = sharedEnums();
  for (const [id, title, categories, body] of LESSONS) {
    await api(base, 'POST', '/api/instructions', { name: id, content: {
      id, title, body, categories, primaryCategory: categories[0], priority: 40, audience: 'all',
      requirement: 'recommended', owner: 'platform-team', contentType: 'instruction',
      semanticSummary: body.split('. ')[0] + '.',
    } });
  }
  for (const [id, edits] of Object.entries(EDITS)) {
    for (const e of edits) {
      // Real time passes between edits; the timeline shows real timestamps.
      await new Promise((r) => setTimeout(r, 1200));
      const res = await tool(base, 'index_dispatch', { action: 'patch', id, ...e });
      if (res && (res.error || res.success === false)) throw new Error(`patch ${id}: ${JSON.stringify(res).slice(0, 300)}`);
    }
  }
  await tool(base, 'index_dispatch', { action: 'patch', id: 'retry-idempotent-writes', op: 'metadata', title: 'Retry only idempotent writes, with backoff', summary: 'Retitle to mention backoff', bump: 'patch' });
  for (const id of ['feature-flag-cleanup', 'cache-invalidation-keys']) {
    await api(base, 'POST', `/api/instructions/${id}/archive`, { reason: 'superseded' });
  }
  const used = ['retry-idempotent-writes', 'timeouts-on-every-call', 'structured-logging', 'secrets-out-of-config', 'pin-tool-versions', 'alert-on-symptoms', 'graceful-shutdown'];
  for (let i = 0; i < used.length; i++) {
    for (let n = 0; n < used.length - i + 1; n++) await tool(base, 'usage_track', { id: used[i], action: n % 3 === 0 ? E.APPLIED : E.RETRIEVED, signal: n % 3 === 0 ? E.HELPFUL : undefined });
  }
  await tool(base, 'usage_track', { id: 'backup-restore-drill', action: E.RETRIEVED, signal: E.OUTDATED, comment: 'Restore steps changed with the new storage layout' });
  for (const fb of [
    { type: 'feature-request', severity: 'low', title: 'Show revision count in search results', description: 'It would help to see how often an entry has changed before applying it.' },
    { type: 'issue', severity: 'medium', title: 'Search misses plural forms', description: 'A query for "timeouts" does not rank the entry titled "timeout" first.' },
    { type: 'usability', severity: 'low', title: 'Group categories by prefix', description: 'Categories such as ci and ci-cache could be grouped in the filter list.' },
  ]) await tool(base, 'feedback_submit', fb);
  for (const m of [
    { channel: 'release-coordination', sender: 'build-agent', recipients: ['*'], body: 'Nightly build passed. Integration suite: 412 passed, 0 failed.' },
    { channel: 'release-coordination', sender: 'review-agent', recipients: ['build-agent'], body: 'Please re-run the migration tests against the SQLite backend before tagging.', priority: E.PRIORITY_HIGH },
    { channel: 'catalog-maintenance', sender: 'curator-agent', recipients: ['*'], body: 'Archived two superseded entries: feature-flag-cleanup and cache-invalidation-keys.' },
  ]) await api(base, 'POST', '/api/messages', m);
  await api(base, 'POST', '/api/admin/maintenance/backup', {});
  if (backend === 'sqlite') await api(base, 'POST', '/api/sqlite/backup', {});
}

// ---------------------------------------------------------------- browser
async function settle(page, ms = 1200) {
  await page.waitForLoadState('networkidle').catch(() => {});
  await page.waitForTimeout(ms);
}

async function showTab(page, section) {
  await page.click(`.nav-btn[data-section="${section}"]`);
  await page.waitForSelector(`#${section}-section:not(.hidden)`, { timeout: 15_000 });
  await settle(page);
}

async function openEntry(page, id) {
  await showTab(page, 'instructions');
  await page.evaluate(() => window.setInstructionViewMode && window.setInstructionViewMode('tree'));
  await page.fill('#instruction-filter', id);
  await page.locator(`[data-tree-leaf="${id}"]`).click();
  await page.waitForSelector('#instruction-detail-history-btn', { timeout: 10_000 });
}

/** Shots in docs-user D3 order (Monitoring last: synthetic activity adds catalog entries). */
function shots(backend) {
  return [
    { name: 'panel-overview', run: async (p) => {
      await showTab(p, 'overview');
      // The sandbox's samples are all from the last few minutes; on the default
      // 30-day window they collapse onto the right edge and the charts look empty.
      await p.click('.catalog-chart-tw-btn[data-days="1"]', { timeout: 15_000 });
      await settle(p, 2500);
    } },
    { name: 'panel-config', run: async (p) => { await showTab(p, 'config'); await p.waitForSelector('.cfg-lifecycle-summary'); } },
    { name: 'panel-sessions', run: async (p) => { await showTab(p, 'sessions'); await p.waitForSelector('#sessions-list [data-session]', { timeout: 10_000 }); } },
    { name: 'panel-maintenance', run: async (p) => { await showTab(p, 'maintenance'); await p.waitForFunction(() => { const s = document.getElementById('backup-select'); return s && s.options.length && s.options[0].value; }, null, { timeout: 10_000 }); } },
    // With an entry open, as docs/dashboard.md describes the panel (an empty
    // "Select an instruction" pane says nothing).
    { name: 'panel-instructions', run: async (p) => { await openEntry(p, 'timeouts-on-every-call'); await p.fill('#instruction-filter', ''); await p.mouse.move(700, 600); await settle(p, 800); } },
    { name: 'panel-instructions-history', run: async (p) => {
      await openEntry(p, 'retry-idempotent-writes');
      await p.click('#instruction-detail-history-btn');
      await p.waitForSelector('[data-rev-panel] [data-rev-revision]', { timeout: 10_000 });
      await settle(p, 600);
      await p.locator('[data-rev-panel]').scrollIntoViewIfNeeded();
    } },
    { name: 'panel-instructions-diff', run: async (p) => {
      await openEntry(p, 'retry-idempotent-writes');
      await p.click('#instruction-detail-history-btn');
      await p.waitForSelector('[data-rev-panel] [data-rev-revision]', { timeout: 10_000 });
      await p.locator('[data-rev-diff-current="1"]').click();
      await p.waitForSelector('[data-rev-diff-pane] [data-rev-hunks]', { timeout: 10_000 });
      await settle(p, 600);
      await p.locator('[data-rev-diff-pane]').scrollIntoViewIfNeeded();
    } },
    { name: 'panel-revisions', run: async (p) => {
      await showTab(p, 'revisions');
      await p.getByRole('button', { name: /Preview retention/ }).click().catch(() => {});
      await settle(p, 1500);
    } },
    { name: 'panel-graph', run: async (p) => { await showTab(p, 'graph'); await p.waitForSelector('#graph-mermaid-svg svg, #graph-mermaid svg', { timeout: 30_000 }).catch(() => {}); await settle(p, 3000); } },
    { name: 'panel-embeddings', run: async (p) => {
      await showTab(p, 'embeddings');
      // Compute asks before a first model load; the sandbox has nothing to lose.
      const accept = (d) => d.accept().catch(() => {});
      p.on('dialog', accept);
      await p.click('[data-emb-action="compute"]');
      await p.waitForFunction(() => /embeddings|points|computed/i.test(document.getElementById('emb-status')?.textContent || '') && !/computing/i.test(document.getElementById('emb-status')?.textContent || ''), null, { timeout: 240_000 }).catch(() => {});
      p.off('dialog', accept);
      await settle(p, 2000);
    } },
    { name: 'panel-messaging', run: async (p) => { await showTab(p, 'messaging'); await p.waitForSelector('#messaging-message-list .msg-card', { timeout: 10_000 }); } },
    { name: 'panel-feedback', run: async (p) => { await showTab(p, 'feedback'); await p.waitForSelector('.feedback-row', { timeout: 10_000 }); } },
    ...(backend === 'sqlite' ? [{ name: 'panel-sqlite', run: async (p) => { await showTab(p, 'sqlite'); await settle(p, 1500); } }] : []),
    { name: 'panel-monitoring', run: async (p, base) => {
      await api(base, 'POST', '/api/admin/synthetic/activity', { iterations: 25, concurrency: 2 });
      await showTab(p, 'monitoring');
      await settle(p, 2500);
    } },
  ];
}

/**
 * A startup or runtime problem must not end up in a public image: the server's
 * WARN/ERROR event buffer must be empty, and the page must not show a warning
 * badge (the Monitoring count bubble) or a health badge other than HEALTHY.
 * @returns Problems found, empty when the page is clean.
 */
async function warningProblems(page, base) {
  const out = [];
  try {
    const counts = await api(base, 'GET', '/api/admin/events/counts');
    const c = counts.counts || counts;
    if ((c.warn || 0) + (c.error || 0) > 0) {
      const ev = await api(base, 'GET', '/api/admin/events?limit=20');
      const list = (ev.events || []).filter((e) => /WARN|ERROR/i.test(e.level || '')).map((e) => `${e.level}: ${String(e.msg || e.message || '').slice(0, 160)}`);
      out.push(`server logged ${c.warn || 0} warning(s) and ${c.error || 0} error(s)${list.length ? ': ' + list.join(' | ') : ''}`);
    }
  } catch (e) { out.push(`could not read /api/admin/events/counts: ${e.message}`); }
  const dom = await page.evaluate(() => {
    const r = [];
    const bubble = document.getElementById('nav-events-bubble');
    if (bubble && !bubble.hidden && bubble.getBoundingClientRect().width > 0) r.push(`warning badge on Monitoring shows "${bubble.textContent}"`);
    const health = document.getElementById('health-badge');
    const ht = health ? (health.textContent || '').trim() : '';
    if (health && ht && ht !== 'HEALTHY' && ht !== '…') r.push(`health badge shows "${ht}"`);
    // Storage (1.50.0): one badge, marked when the server reports a storage
    // warning or an unusable database, with the full text in a banner.
    const storage = document.getElementById('storage-badge');
    if (storage && !storage.hidden && (storage.classList.contains('storage-warn') || storage.classList.contains('storage-unusable'))) {
      r.push(`storage badge is marked "${(storage.textContent || '').trim()}"`);
    }
    for (const id of ['storage-unusable-banner', 'storage-warning-banner']) {
      const el = document.getElementById(id);
      if (el && !el.hidden && el.getBoundingClientRect().height > 0) r.push(`${id} shows "${(el.textContent || '').trim().slice(0, 160)}"`);
    }
    return r;
  });
  return out.concat(dom);
}

async function scanForPrivateText(page, forbidden) {
  const text = await page.evaluate(() => {
    const parts = [document.body.innerText];
    document.querySelectorAll('input, textarea, select').forEach((el) => parts.push(el.value || ''));
    document.querySelectorAll('[title]').forEach((el) => parts.push(el.getAttribute('title') || ''));
    return parts.join('\n');
  });
  const lower = text.toLowerCase();
  return forbidden.filter((f) => lower.includes(f.toLowerCase()));
}

// ---------------------------------------------------------------- main
async function main() {
  const o = parseArgs(process.argv.slice(2));
  const { chromium } = await import('playwright');
  prepareSandbox(o.sandbox);
  if (o.modelCache) copyDir(o.modelCache, path.join(o.sandbox, 'state', 'data', 'models'));
  fs.mkdirSync(o.out, { recursive: true });
  const forbidden = forbiddenStrings();

  let srv = null, browser = null;
  const onSignal = async () => { await stopServer(srv); process.exit(130); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  const problems = [];
  try {
    srv = await startServer(o, o.sandbox);
    console.log(`[capture] server ${srv.base} (${o.backend}), sandbox ${o.sandbox}`);
    await seed(srv.base, o.backend);
    console.log('[capture] demo content seeded');
    if (o.warmupMin > 0) {
      console.log(`[capture] waiting ${o.warmupMin} min for catalog samples`);
      await new Promise((r) => setTimeout(r, o.warmupMin * 60_000));
    }

    browser = await chromium.launch({ headless: true, ...(o.channel ? { channel: o.channel } : {}) });
    const context = await browser.newContext({ viewport: o.viewport, deviceScaleFactor: 1, colorScheme: 'dark',
      locale: 'en-US', timezoneId: 'UTC', reducedMotion: 'reduce' });
    const page = await context.newPage();
    page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') problems.push(`console.${m.type()}: ${m.text().slice(0, 200)}`); });
    page.on('pageerror', (e) => problems.push(`pageerror: ${String(e).slice(0, 200)}`));
    await page.goto(`${srv.base}/admin`, { waitUntil: 'networkidle' });
    await settle(page, 2000);

    for (const shot of shots(o.backend)) {
      if (o.only && !o.only.has(shot.name)) continue;
      await page.evaluate(() => window.scrollTo(0, 0));
      await shot.run(page, srv.base);
      const warnings = await warningProblems(page, srv.base);
      if (warnings.length) throw new Error(`${shot.name}: ${warnings.join('; ')}; not written`);
      const leaks = await scanForPrivateText(page, forbidden);
      if (leaks.length) throw new Error(`${shot.name}: page shows private text (${leaks.length} match${leaks.length > 1 ? 'es' : ''}); not written`);
      const file = path.join(o.out, `${shot.name}.png`);
      await page.screenshot({ path: file, fullPage: false });
      console.log(`[capture] ${path.relative(REPO, file)}`);
    }
    if (problems.length) {
      console.log(`[capture] ${problems.length} console problem(s):`);
      for (const p of [...new Set(problems)]) console.log('  ' + p);
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    await stopServer(srv);
    if (!o.keep) { try { fs.rmSync(o.sandbox, { recursive: true, force: true }); } catch (e) { console.warn(`[capture] could not remove ${o.sandbox}: ${e.message}`); } }
  }
}

// Reusable by other dashboard tooling (e.g. a browser audit) without capturing.
export { parseArgs, prepareSandbox, startServer, stopServer, seed, api, shots, showTab, warningProblems };

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(`[capture] FAILED: ${e && e.message ? e.message : e}`); process.exitCode = 1; });
}
