/**
 * RED -> GREEN: Issue #673 — `INDEX_SERVER_MUTATION=0` is not read-only.
 *
 * #580 closed the dispatcher path only. Measured on a sandbox with
 * `INDEX_SERVER_MUTATION=0`, these still returned success AND wrote to disk:
 * `feedback_submit`, `messaging_send` (MCP and `POST /api/messages`),
 * `usage_track`, `manifest_refresh`, `promote_from_repo`,
 * `POST /api/instructions` and `POST /api/admin/maintenance/backup`.
 *
 * Acceptance (from the issue): a table-driven test enumerates every registered
 * tool and every non-GET dashboard route under MUTATION=0 and asserts no file
 * in the state dir or catalog changes, by hashing the directories before and
 * after each call.
 *
 * TRAP CONDITIONS this spec defends against — each would give a false green:
 *
 *  a) A probe that cannot write. A write-path case whose arguments are wrong
 *     leaves the disk untouched for a reason unrelated to the gate, so it
 *     passes on the unfixed code. Every write-path row therefore ALSO runs with
 *     mutation enabled and must change the disk (the "control" half). A row
 *     whose control stops writing fails loudly instead of going vacuous.
 *  b) Probing the wrong directory. Every store is redirected under one temp
 *     root, and a sanity test asserts the resolved runtime paths really are
 *     inside it before any diff is trusted.
 *  c) Response-shape assertions. The unfixed server answers with clean
 *     success envelopes, so the load-bearing assertion is always the
 *     filesystem diff; the refusal shape is checked in addition, never instead.
 *
 * Exempt from the diff, by design and documented in docs/configuration.md:
 * operational telemetry — the server log, the audit log, `<STATE_ROOT>/logs` and `<STATE_ROOT>/metrics`
 * (dashboard metrics snapshots and the activity DB, which are written on a
 * timer independent of any request).
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'child_process';

// ── Environment: every store under one temp root, set BEFORE module import ──
const ENV = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const p = require('path') as typeof import('path');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const f = require('fs') as typeof import('fs');
  // Under <cwd>/tmp (gitignored) rather than os.tmpdir(): trace_dump refuses
  // any file outside the working directory, so the tracked root must be inside it.
  const root = p.join(process.cwd(), 'tmp', `issue673-${process.pid}-${Date.now()}`);
  const tracked = p.join(root, 'tracked');
  const state = p.join(tracked, 'state');
  const catalog = p.join(tracked, 'catalog');
  const logs = p.join(root, 'logs');
  const fixtureRepo = p.join(root, 'fixture-repo');
  for (const d of [state, catalog, logs, fixtureRepo]) f.mkdirSync(d, { recursive: true });
  const set: Record<string, string> = {
    INDEX_SERVER_STATE_ROOT: state,
    INDEX_SERVER_DIR: catalog,
    INDEX_SERVER_FEEDBACK_DIR: p.join(state, 'feedback'),
    INDEX_SERVER_MESSAGING_DIR: p.join(state, 'data', 'messaging'),
    INDEX_SERVER_MANIFEST_PATH: p.join(state, 'snapshots', 'index-manifest.json'),
    INDEX_SERVER_USAGE_SNAPSHOT_PATH: p.join(state, 'data', 'usage-snapshot.json'),
    INDEX_SERVER_BACKUPS_DIR: p.join(state, 'backups'),
    INDEX_SERVER_METRICS_DIR: p.join(state, 'metrics'),
    INDEX_SERVER_STATE_DIR: p.join(state, 'data', 'state'),
    INDEX_SERVER_EMBEDDING_PATH: p.join(state, 'data', 'embeddings.json'),
    INDEX_SERVER_SEMANTIC_CACHE_DIR: p.join(state, 'data', 'models'),
    INDEX_SERVER_TRACE_BUFFER_FILE: p.join(state, 'trace-buffer.json'),
    INDEX_SERVER_LOG_FILE: p.join(logs, 'server.log'),
    INDEX_SERVER_AUDIT_LOG: p.join(logs, 'audit.jsonl'),
    // Flush usage promptly so a write cannot slip in after the "after" hash.
    INDEX_SERVER_USAGE_FLUSH_MS: '5',
    INDEX_SERVER_MUTATION: '0',
  };
  const previous: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(set)) { previous[k] = process.env[k]; process.env[k] = v; }
  return { root, tracked, state, catalog, logs, fixtureRepo, previous };
});

import { reloadRuntimeConfig, getRuntimeConfig } from '../../config/runtimeConfig';
import { getLocalHandler, getHandler, listRegisteredMethods } from '../../server/registry';
import { forceBootstrapConfirmForTests } from '../../services/bootstrapGating';
import { MUTATION } from '../../services/toolRegistry';
import { READ_ONLY_NON_GET_ROUTES } from '../../dashboard/server/middleware/readOnlyMutationGate';
import { invalidate, _resetIndexContextProcessLatches } from '../../services/indexContext';
import { AgentMailbox } from '../../services/messaging/agentMailbox';
import { SqliteStore } from '../../services/storage/sqliteStore';
import { SCHEMA_VERSION } from '../../services/storage/sqliteSchema';
import { closeUsagePersistence } from '../../services/usagePersistence';
import type { InstructionEntry } from '../../models/instruction';

type Outcome = { ok: true; value: unknown } | { ok: false; error: unknown };

// ── Filesystem snapshot ──────────────────────────────────────────────────
/** Relative paths excluded from the diff: telemetry, not state (see header). */
const EXEMPT = [path.join('state', 'metrics'), path.join('state', 'logs')];

function snapshot(): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const abs = path.join(dir, e.name);
      const rel = path.relative(ENV.tracked, abs);
      if (EXEMPT.some(x => rel === x || rel.startsWith(x + path.sep))) continue;
      if (e.isDirectory()) { walk(abs); continue; }
      try { out.set(rel, crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex')); }
      catch { out.set(rel, 'unreadable'); }
    }
  };
  walk(ENV.tracked);
  return out;
}

function diff(a: Map<string, string>, b: Map<string, string>): string[] {
  const changes: string[] = [];
  for (const [k, v] of b) { if (!a.has(k)) changes.push(`+ ${k}`); else if (a.get(k) !== v) changes.push(`~ ${k}`); }
  for (const k of a.keys()) if (!b.has(k)) changes.push(`- ${k}`);
  return changes.sort();
}

/**
 * diff() minus sqlite file churn, for the whole-tree rows placed after the
 * blocker-1 sqlite control. Superseded read-write SqliteStore handles are
 * closed when they are finalized, at an arbitrary time, and that close
 * checkpoints -wal into .db (fixed by #705; see releaseSqliteHandles). None of these rows' writers
 * touch sqlite, so ignoring *.db/-wal/-shm/-journal keeps them sensitive to
 * every write they are actually about.
 */
const SQLITE_FILE = /\.db(-wal|-shm|-journal)?$/;
function diffIgnoringSqlite(a: Map<string, string>, b: Map<string, string>): string[] {
  return diff(a, b).filter(c => !SQLITE_FILE.test(c));
}

/**
 * Run `fn` against a copy of a sqlite DB (plus its -wal) in os.tmpdir(). Any
 * open of the DB itself can create -wal/-shm beside it: a plain
 * `{ readOnly: true }` does on a WAL DB, and openSqliteReadOnly is code under
 * test (#705). So no probe here ever opens the file a row is measuring.
 */
function readDbCopy<T>(dbPath: string, fn: (db: DatabaseSync) => T): T {
  const copy = path.join(os.tmpdir(), `issue673-probe-${process.pid}-${crypto.randomUUID()}.db`);
  fs.copyFileSync(dbPath, copy);
  if (fs.existsSync(`${dbPath}-wal`)) fs.copyFileSync(`${dbPath}-wal`, `${copy}-wal`);
  const db = new DatabaseSync(copy);
  try {
    return fn(db);
  } finally {
    db.close();
    for (const f of [copy, `${copy}-wal`, `${copy}-shm`]) fs.rmSync(f, { force: true });
  }
}

/**
 * Every create/delete of a messaging `.messages.lock` file while `fn` runs
 * (#708). The lock is created and removed inside one call, so a before/after
 * snapshot can never see it; this watches the fs calls themselves. A
 * read-only runtime must take no lock at all, not merely leave none behind.
 * Since #682 a lock is created by hard-linking a fully written temp file onto
 * the lock path (fileLock.ts), so that link is recorded as the `open` too.
 */
async function lockFileOps(fn: () => Promise<void>): Promise<string[]> {
  const ops: string[] = [];
  const isLock = (p: unknown) => String(p).endsWith('.messages.lock');
  const realOpen = fs.openSync;
  const realUnlink = fs.unlinkSync;
  const realLink = fs.linkSync;
  const linkSpy = vi.spyOn(fs, 'linkSync').mockImplementation(((existing: fs.PathLike, target: fs.PathLike) => {
    if (isLock(target)) ops.push(`open ${path.basename(String(target))}`);
    return realLink(existing, target);
  }) as typeof fs.linkSync);
  const openSpy = vi.spyOn(fs, 'openSync').mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
    if (isLock(p)) ops.push(`open ${path.basename(String(p))}`);
    return (realOpen as (...a: unknown[]) => number)(p, ...rest);
  }) as typeof fs.openSync);
  const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation(((p: fs.PathLike) => {
    if (isLock(p)) ops.push(`unlink ${path.basename(String(p))}`);
    return realUnlink(p);
  }) as typeof fs.unlinkSync);
  try {
    await fn();
  } finally {
    openSpy.mockRestore();
    linkSpy.mockRestore();
    unlinkSpy.mockRestore();
  }
  return ops;
}

async function settle() {
  // Deferred writers: setImmediate manifest updates, the usage flush timer.
  await new Promise(r => setImmediate(r));
  await new Promise(r => setTimeout(r, 60));
  await new Promise(r => setImmediate(r));
}

function setMutation(enabled: boolean) {
  process.env.INDEX_SERVER_MUTATION = enabled ? '1' : '0';
  reloadRuntimeConfig();
}

/**
 * Close every sqlite handle this process holds: the catalog handle
 * (_resetIndexContextProcessLatches -> closeStoreHandles) AND the usage handle,
 * which that reset does not close. A read-write handle left open by a control
 * row is otherwise closed lazily by the next row's first usage read, and that
 * close checkpoints its DB inside the next row's measured window (#705).
 */
function releaseSqliteHandles() {
  _resetIndexContextProcessLatches();
  closeUsagePersistence();
}

/**
 * setMutation() for code imported dynamically after vi.resetModules(): that
 * graph has its own runtimeConfig instance with its own cached config, which
 * the static reloadRuntimeConfig above never touches. Without this the
 * fresh-graph writers stay pinned at the mode they first read, so a control
 * row cannot write and goes vacuous (trap a).
 */
async function setMutationFresh(enabled: boolean) {
  setMutation(enabled);
  (await import('../../config/runtimeConfig.js')).reloadRuntimeConfig();
}

async function callTool(name: string, args: Record<string, unknown>): Promise<Outcome> {
  const h = getLocalHandler(name);
  if (!h) throw new Error(`tool not registered: ${name}`);
  try { return { ok: true, value: await h(args) }; } catch (error) { return { ok: false, error }; }
}

/** Did the invocation come back as a read-only refusal (thrown or enveloped)? */
function isReadOnlyRefusal(o: Outcome): boolean {
  const reasonOf = (x: unknown): unknown => {
    if (!x || typeof x !== 'object') return undefined;
    const r = x as { reason?: unknown; data?: { reason?: unknown } };
    return r.data?.reason ?? r.reason;
  };
  return reasonOf(o.ok ? o.value : o.error) === 'mutation_disabled';
}

// ── Seed data ────────────────────────────────────────────────────────────
const SEED_IDS = ['issue673-seed-a', 'issue673-seed-b', 'issue673-seed-c', 'issue673-seed-d', 'issue673-seed-e'];
const seeded: { feedbackId?: string; messageId?: string } = {};

function entry(id: string) {
  return { id, title: `Issue673 ${id}`, body: `body for ${id}`, priority: 50, audience: 'all', requirement: 'optional', categories: ['test'] };
}

// ── The write-path table ─────────────────────────────────────────────────
// Each row names a real write path. `args` is a thunk so rows can reference
// seed ids that exist only after beforeAll. Rows run in order; later rows may
// depend on state earlier CONTROL runs created (e.g. archive before restore).
// `prepare` runs with mutation ENABLED before each half, to (re)create the
// precondition the write needs — e.g. a feedback entry to delete, or removing
// the manifest so an idempotent refresh has something to change.
interface WriteCase { name: string; tool: string; args: () => Record<string, unknown>; prepare?: () => Promise<void> }
const WRITE_CASES: WriteCase[] = [
  // Listed in #673
  { name: 'feedback_submit', tool: 'feedback_submit', args: () => ({ type: 'bug-report', severity: 'low', title: 'issue673', description: 'probe' }) },
  { name: 'messaging_send', tool: 'messaging_send', args: () => ({ channel: 'issue673', sender: 'probe', recipients: ['*'], body: 'probe', persistent: true }) },
  { name: 'usage_track', tool: 'usage_track', args: () => ({ id: SEED_IDS[0], action: 'applied', signal: 'helpful' }) },
  { name: 'manifest_refresh', tool: 'manifest_refresh', args: () => ({}), prepare: async () => { fs.rmSync(process.env.INDEX_SERVER_MANIFEST_PATH!, { force: true }); } },
  { name: 'promote_from_repo', tool: 'promote_from_repo', args: () => ({ repoPath: ENV.fixtureRepo, force: true }) },
  // Other members of the same class found by enumeration
  { name: 'feedback_manage submit', tool: 'feedback_manage', args: () => ({ action: 'submit', type: 'other', severity: 'low', title: 'issue673', description: 'probe' }) },
  { name: 'feedback_manage update', tool: 'feedback_manage', args: () => ({ action: 'update', id: seeded.feedbackId, status: 'acknowledged' }) },
  { name: 'messaging_manage send', tool: 'messaging_manage', args: () => ({ action: 'send', channel: 'issue673', sender: 'probe', recipients: ['*'], body: 'probe', persistent: true }) },
  { name: 'messaging_read markRead', tool: 'messaging_read', args: () => ({ channel: 'issue673', reader: `reader-${crypto.randomUUID()}`, markRead: true }) },
  { name: 'messaging_manage read markRead', tool: 'messaging_manage', args: () => ({ action: 'read', channel: 'issue673', reader: `reader-${crypto.randomUUID()}`, markRead: true }) },
  { name: 'messaging_ack', tool: 'messaging_ack', args: () => ({ messageIds: [seeded.messageId], reader: `acker-${crypto.randomUUID()}` }) },
  { name: 'messaging_update', tool: 'messaging_update', args: () => ({ messageId: seeded.messageId, body: `updated ${crypto.randomUUID()}` }) },
  { name: 'messaging_reply', tool: 'messaging_reply', args: () => ({ parentId: seeded.messageId, sender: 'probe', body: 'reply' }) },
  { name: 'index_add', tool: 'index_add', args: () => ({ entry: entry(`issue673-add-${crypto.randomUUID().slice(0, 8)}`), lax: true }) },
  { name: 'index_patch', tool: 'index_patch', args: () => ({ id: SEED_IDS[1], op: 'append', text: ` ${crypto.randomUUID()}` }) },
  { name: 'index_governanceUpdate', tool: 'index_governanceUpdate', args: () => ({ id: SEED_IDS[1], owner: `owner-${crypto.randomUUID().slice(0, 8)}` }) },
  { name: 'index_archive', tool: 'index_archive', args: () => ({ ids: [SEED_IDS[2]], reason: 'manual' }) },
  { name: 'index_restore', tool: 'index_restore', args: () => ({ ids: [SEED_IDS[2]] }) },
  { name: 'index_remove', tool: 'index_remove', args: () => ({ ids: [SEED_IDS[3]], mode: 'purge' }) },
  { name: 'index_dispatch add', tool: 'index_dispatch', args: () => ({ action: 'add', ...entry(`issue673-disp-${crypto.randomUUID().slice(0, 8)}`), lax: true }) },
  // messaging_purge last among messaging rows: its control empties the store.
  { name: 'messaging_purge', tool: 'messaging_purge', args: () => ({ all: true }) },
  { name: 'feedback_manage delete', tool: 'feedback_manage', args: () => ({ action: 'delete', id: seeded.feedbackId }), prepare: seedFeedback },
];

/** Create a fresh feedback entry (with writes enabled) and remember its id. */
async function seedFeedback(): Promise<void> {
  const fb = await callTool('feedback_submit', { type: 'other', severity: 'low', title: 'seed', description: 'seed' });
  if (!fb.ok) throw new Error(`feedback seed failed: ${JSON.stringify(fb.error)}`);
  const v = fb.value as { feedbackId?: string; id?: string };
  seeded.feedbackId = v.feedbackId ?? v.id;
}

/** Run `fn` with writes enabled, restoring read-only afterwards. */
async function withWrites(fn: () => Promise<void>): Promise<void> {
  setMutation(true);
  try { await fn(); await settle(); } finally { setMutation(false); }
}

// File-level, not per-describe: the dashboard describe below must still see the
// sandbox. (An earlier revision restored env in the first describe's afterAll,
// so every dashboard write landed outside the hashed root and the dashboard
// controls reported "wrote nothing" — trap (a) catching the test itself.)
afterAll(() => {
  for (const [k, v] of Object.entries(ENV.previous)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  reloadRuntimeConfig();
  try { fs.rmSync(ENV.root, { recursive: true, force: true }); } catch { /* ignore */ }
});

/** Tools that burn CPU/memory on purpose; excluded from the blind `{}` sweep. */
const SWEEP_SKIP = new Set(['diagnostics_block', 'diagnostics_microtaskFlood', 'diagnostics_memoryPressure']);

describe('issue #673: INDEX_SERVER_MUTATION=0 performs no durable writes', () => {
  beforeAll(async () => {
    // @ts-expect-error dynamic side-effect import registers every tool handler
    await import('../../services/toolHandlers');
    setMutation(true);
    forceBootstrapConfirmForTests('issue673');
    // Seed via the real write path while writes are enabled.
    for (const id of SEED_IDS) {
      const r = await callTool('index_add', { entry: entry(id), lax: true });
      if (!r.ok) throw new Error(`seed ${id} failed: ${JSON.stringify(r.error)}`);
    }
    await seedFeedback();
    const msg = await callTool('messaging_send', { channel: 'issue673', sender: 'seed', recipients: ['*'], body: 'seed', persistent: true });
    seeded.messageId = msg.ok ? (msg.value as { messageId?: string }).messageId : undefined;
    // Fixture repo for promote_from_repo.
    fs.mkdirSync(path.join(ENV.fixtureRepo, 'instructions'), { recursive: true });
    fs.writeFileSync(path.join(ENV.fixtureRepo, 'instructions', 'issue673-promoted.json'),
      JSON.stringify({ id: 'issue673-promoted', title: 'Promoted', body: 'promoted body', categories: ['test'] }));
    await settle();
    setMutation(false);
  }, 60_000);

  it('sanity: every store resolves inside the sandbox (trap b)', () => {
    const cfg = getRuntimeConfig();
    expect(cfg.mutation.enabled).toBe(false);
    for (const p of [cfg.index.baseDir, cfg.feedback.dir, cfg.messaging.dir ?? process.env.INDEX_SERVER_MESSAGING_DIR!]) {
      expect(path.resolve(String(p)).startsWith(ENV.tracked)).toBe(true);
    }
    expect(seeded.feedbackId, 'feedback seed failed').toBeTruthy();
    expect(seeded.messageId, 'messaging seed failed').toBeTruthy();
  });

  describe.each(WRITE_CASES)('write path: $name', (c) => {
    it('is refused under MUTATION=0 and leaves the disk untouched', async () => {
      if (c.prepare) await withWrites(c.prepare);
      setMutation(false);
      const before = snapshot();
      const outcome = await callTool(c.tool, c.args());
      await settle();
      expect(diff(before, snapshot()), `${c.name} wrote under MUTATION=0`).toEqual([]);
      expect(isReadOnlyRefusal(outcome), `${c.name} did not say it was refused: ${JSON.stringify(outcome).slice(0, 300)}`).toBe(true);
    });

    it('control: the same call DOES write when mutation is enabled (trap a)', async () => {
      if (c.prepare) await withWrites(c.prepare);
      setMutation(true);
      try {
        const before = snapshot();
        const outcome = await callTool(c.tool, c.args());
        await settle();
        expect(diff(before, snapshot()).length, `${c.name} control wrote nothing — probe is vacuous: ${JSON.stringify(outcome).slice(0, 300)}`).toBeGreaterThan(0);
      } finally {
        setMutation(false);
      }
    });
  });

  it('the registry-wrapped handler (stdio path) is gated too, not only the local one', async () => {
    const before = snapshot();
    const wrapped = getHandler('feedback_submit')!;
    await expect(wrapped({ type: 'other', severity: 'low', title: 'wrapped', description: 'x' }))
      .rejects.toMatchObject({ code: -32601, data: { reason: 'mutation_disabled' } });
    await settle();
    expect(diff(before, snapshot())).toEqual([]);
  });

  it('every registered MUTATION-class tool, plus the STABLE writers, is refused under MUTATION=0', async () => {
    // bootstrap / index_dispatch gate their resolved action themselves (#358,
    // #580); feedback_manage / messaging_manage refuse only their write
    // actions. Those are covered by the write table and the sweep instead.
    // bootstrap_request / bootstrap_confirmFinalize return the #358 hint
    // envelope instead of throwing; the sweep asserts they write nothing.
    const actionRouted = new Set(['bootstrap', 'bootstrap_request', 'bootstrap_confirmFinalize', 'index_dispatch', 'feedback_manage', 'messaging_manage']);
    // Writers outside the MUTATION tier set. trace_dump has no write-table row
    // because with the trace buffer off its control writes nothing; its
    // refusal is asserted here.
    const stableWriters = ['feedback_submit', 'usage_track', 'trace_dump'];
    const refusedWrongly: string[] = [];
    const candidates = [...listRegisteredMethods().filter(t => MUTATION.has(t) && !actionRouted.has(t)), ...stableWriters];
    expect(candidates.length).toBeGreaterThan(20);
    for (const tool of candidates) {
      const o = await callTool(tool, {});
      if (!isReadOnlyRefusal(o)) refusedWrongly.push(`${tool}: ${JSON.stringify(o).slice(0, 160)}`);
    }
    expect(refusedWrongly).toEqual([]);
  });

  it('sweep: no registered tool writes when called with empty or read-shaped args', async () => {
    const reads: Array<[string, Record<string, unknown>]> = [
      ['index_search', { keywords: ['issue673'] }],
      ['index_dispatch', { action: 'get', id: SEED_IDS[0] }],
      ['index_dispatch', { action: 'search', q: 'issue673' }],
      ['index_dispatch', { action: 'list' }],
      ['index_dispatch', { action: 'manifestRefresh' }],
      ['bootstrap', { action: 'status' }],
      ['bootstrap', { action: 'request' }],
      ['bootstrap', { action: 'confirm', token: 'not-a-token' }],
      ['messaging_read', { channel: 'issue673', reader: 'sweep' }],
      ['feedback_manage', { action: 'list' }],
      ['feedback_manage', { action: 'stats' }],
      ['messaging_manage', { action: 'stats' }],
    ];
    const tools = listRegisteredMethods().filter(t => !SWEEP_SKIP.has(t));
    const offenders: string[] = [];
    const calls: Array<[string, Record<string, unknown>]> = [...tools.map(t => [t, {}] as [string, Record<string, unknown>]), ...reads];
    for (const [tool, args] of calls) {
      const before = snapshot();
      await callTool(tool, args);
      await settle();
      const d = diff(before, snapshot());
      if (d.length) offenders.push(`${tool} ${JSON.stringify(args)} -> ${d.join(', ')}`);
    }
    expect(offenders).toEqual([]);
  }, 120_000);

  it('startup seed bootstrap writes nothing under MUTATION=0, and does write when enabled', async () => {
    const { autoSeedBootstrap, _getCanonicalSeeds } = await import('../../services/seedBootstrap.js');
    const removeSeeds = () => { for (const s of _getCanonicalSeeds()) fs.rmSync(path.join(ENV.catalog, s.file), { force: true }); };
    removeSeeds();
    let before = snapshot();
    const summary = autoSeedBootstrap();
    expect(diff(before, snapshot())).toEqual([]);
    expect(summary.reason).toBe('mutation_disabled');
    // Control (trap a): the same call seeds the catalog once writes are enabled.
    setMutation(true);
    try {
      before = snapshot();
      const enabled = autoSeedBootstrap();
      expect(enabled.created.length).toBeGreaterThan(0);
      expect(diff(before, snapshot()).length).toBeGreaterThan(0);
    } finally {
      setMutation(false);
    }
  });

  it('reads still work under MUTATION=0 (falsifier for an over-broad gate)', async () => {
    const got = await callTool('index_dispatch', { action: 'get', id: SEED_IDS[0] });
    expect(got.ok).toBe(true);
    expect(((got as { value: { item?: { id?: string } } }).value.item?.id)).toBe(SEED_IDS[0]);
    const fbList = await callTool('feedback_manage', { action: 'list' });
    expect(isReadOnlyRefusal(fbList)).toBe(false);
    const read = await callTool('messaging_read', { channel: 'issue673', reader: 'r' });
    expect(isReadOnlyRefusal(read)).toBe(false);
    const status = await callTool('bootstrap', { action: 'status' });
    expect(isReadOnlyRefusal(status)).toBe(false);
  });
});

// ── Dashboard: every non-GET route under /api ────────────────────────────
interface RouteRef { method: string; path: string }

function collectRoutes(router: unknown, prefix = ''): RouteRef[] {
  const out: RouteRef[] = [];
  const stack = (router as { stack?: unknown[] }).stack ?? [];
  for (const layer of stack as Array<{ route?: { path: string | string[]; methods: Record<string, boolean> }; handle?: { stack?: unknown[] } }>) {
    if (layer.route) {
      const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
      for (const p of paths) for (const [m, on] of Object.entries(layer.route.methods)) {
        if (on) out.push({ method: m.toUpperCase(), path: prefix + p });
      }
    } else if (layer.handle?.stack) {
      out.push(...collectRoutes(layer.handle, prefix));
    }
  }
  return out;
}

function request(url: string, method: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> | null }> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = http.request(url, { method, headers: data ? { 'content-type': 'application/json', 'content-length': String(data.length) } : {} }, (res) => {
      let text = '';
      res.on('data', (c: Buffer) => { text += c.toString(); });
      res.on('end', () => {
        let json: Record<string, unknown> | null = null;
        try { json = JSON.parse(text); } catch { /* non-JSON */ }
        resolve({ status: res.statusCode ?? 0, json });
      });
    });
    req.on('error', reject);
    req.setTimeout(20_000, () => req.destroy(new Error(`timeout ${method} ${url}`)));
    if (data) req.write(data);
    req.end();
  });
}

describe('issue #673: dashboard non-GET routes perform no durable writes under MUTATION=0', () => {
  let server: http.Server;
  let base = '';
  let routes: RouteRef[] = [];
  /**
   * Restated here on purpose rather than read back from the middleware: an
   * exemption must be argued in both places, so widening the allowlist cannot
   * silently widen what this test tolerates.
   */
  const READ_ONLY_POST_ALLOWLIST: ReadonlySet<string> = new Set([
    'POST /sqlite/query', 'POST /sqlite/integrity-check', 'POST /tools/:name', 'POST /system/reveal-path',
  ]);

  beforeAll(async () => {
    setMutation(false);
    const express = (await import('express')).default;
    const { createApiRoutes } = await import('../../dashboard/server/ApiRoutes.js');
    const api = createApiRoutes({ enableCors: false, rateLimitPerMinute: 0 });
    routes = collectRoutes(api).filter(r => r.method !== 'GET' && r.method !== 'HEAD' && r.method !== '_ALL' && !r.path.includes('*'));
    const app = express();
    app.use('/api', api);
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${(server.address() as { port: number }).port}`; resolve(); });
    });
  }, 60_000);

  afterAll(() => { server?.close(); });

  /** Real bodies for the routes the issue measured writing. */
  const BODIES: Record<string, () => unknown> = {
    'POST /instructions': () => ({ name: `issue673-dash-${crypto.randomUUID().slice(0, 8)}`, content: { title: 'dash', body: 'dash body', categories: ['test'] } }),
    'POST /messages': () => ({ channel: 'issue673', sender: 'dash', recipients: ['*'], body: 'dash', persistent: true }),
    'POST /admin/feedback': () => ({ type: 'other', severity: 'low', title: 'dash', description: 'dash' }),
    'POST /knowledge': () => ({ key: `issue673-${crypto.randomUUID().slice(0, 8)}`, content: 'dash' }),
    'POST /tools/:name': () => ({ type: 'other', severity: 'low', title: 'via tools route', description: 'x' }),
  };
  const PARAMS: Record<string, string> = { name: 'feedback_submit', id: 'issue673-seed-e', sessionId: 'nope', flag: 'INDEX_SERVER_LOG_LEVEL' };

  function urlFor(r: RouteRef): string {
    // /tools/:name targets feedback_submit so the per-tool gate is exercised end to end.
    return base + '/api' + r.path.replace(/:([A-Za-z]+)/g, (_m, k: string) => encodeURIComponent(PARAMS[k] ?? 'x'));
  }

  it('the middleware allowlist is exactly the one this test tolerates, and every entry is a real route', () => {
    expect([...READ_ONLY_NON_GET_ROUTES].sort()).toEqual([...READ_ONLY_POST_ALLOWLIST].sort());
    for (const key of READ_ONLY_NON_GET_ROUTES) {
      expect(routes.some(r => `${r.method} ${r.path}` === key), `${key} is not a mounted route`).toBe(true);
    }
  });

  it('sanity: the dashboard stores still resolve inside the sandbox (trap b)', () => {
    const cfg = getRuntimeConfig();
    for (const p of [cfg.index.baseDir, cfg.feedback.dir, process.env.INDEX_SERVER_MESSAGING_DIR!, cfg.dashboard.admin.backupsDir]) {
      expect(path.resolve(String(p)).startsWith(ENV.tracked), String(p)).toBe(true);
    }
  });

  it('discovers the non-GET surface (guards against an empty, vacuous sweep)', () => {
    expect(routes.length).toBeGreaterThan(40);
    expect(routes.some(r => r.method === 'POST' && r.path === '/instructions')).toBe(true);
    expect(routes.some(r => r.method === 'POST' && r.path === '/admin/maintenance/backup')).toBe(true);
  });

  it('no non-GET route changes the state dir or catalog; non-allowlisted routes say mutation_disabled', async () => {
    const offenders: string[] = [];
    const notRefused: string[] = [];
    for (const r of routes) {
      const key = `${r.method} ${r.path}`;
      const before = snapshot();
      const res = await request(urlFor(r), r.method, (BODIES[key] ?? (() => ({})))());
      await settle();
      const d = diff(before, snapshot());
      if (d.length) offenders.push(`${key} [${res.status}] -> ${d.join(', ')}`);
      if (!READ_ONLY_POST_ALLOWLIST.has(key)) {
        if (!(res.status === 403 && res.json?.error === 'mutation_disabled')) notRefused.push(`${key} -> ${res.status} ${JSON.stringify(res.json).slice(0, 120)}`);
      }
    }
    expect(offenders).toEqual([]);
    expect(notRefused).toEqual([]);
  }, 180_000);

  it.each([
    ['POST /instructions'],
    ['POST /messages'],
    ['POST /admin/maintenance/backup'],
  ])('control: %s DOES write with mutation enabled (trap a)', async (key) => {
    setMutation(true);
    try {
      const [method, p] = key.split(' ');
      const before = snapshot();
      const res = await request(urlFor({ method, path: p }), method, (BODIES[key] ?? (() => ({})))());
      await settle();
      expect(diff(before, snapshot()).length, `${key} control wrote nothing (${res.status} ${JSON.stringify(res.json).slice(0, 200)})`).toBeGreaterThan(0);
    } finally {
      setMutation(false);
    }
  });

  // ── Blocker 2: GET /api/messages/:channel?markRead=true writes under MUTATION=0 ──
  it('GET /api/messages/:channel?markRead=true does not write messaging state under MUTATION=0', async () => {
    setMutation(false);
    const before = snapshot();
    let status = 0;
    const lockOps = await lockFileOps(async () => {
      const res = await request(
        `${base}/api/messages/issue673?reader=blocker2-probe&markRead=true`,
        'GET',
      );
      status = res.status;
      await settle();
    });
    expect(status).toBe(200);
    expect(diff(before, snapshot()), 'GET markRead=true wrote under MUTATION=0').toEqual([]);
    expect(lockOps, 'GET markRead=true took the messaging lock under MUTATION=0').toEqual([]);
  });

  it('control: GET /api/messages/:channel?markRead=true DOES write when mutation is enabled', async () => {
    setMutation(true);
    try {
      const before = snapshot();
      let status = 0;
      const lockOps = await lockFileOps(async () => {
        const res = await request(
          `${base}/api/messages/issue673?reader=blocker2-control-${crypto.randomUUID().slice(0, 8)}&markRead=true`,
          'GET',
        );
        status = res.status;
        await settle();
      });
      expect(status).toBe(200);
      expect(diff(before, snapshot()).length, 'control: GET markRead=true wrote nothing — probe is vacuous').toBeGreaterThan(0);
      expect(lockOps, 'control: markRead took no lock — the lock probe is vacuous').toEqual(expect.arrayContaining(['open .messages.lock', 'unlink .messages.lock']));
    } finally {
      setMutation(false);
    }
  });
});

// ── Blocker 1: SQLite backend read creates index.db under MUTATION=0 ──────
describe('issue #673 blocker: sqlite backend read creates index.db under MUTATION=0', () => {
  afterEach(() => {
    process.env.INDEX_SERVER_STORAGE_BACKEND = 'json'; // 1.50: unset now means the new-install default
    delete process.env.INDEX_SERVER_SQLITE_PATH;
    reloadRuntimeConfig();
    invalidate();
    releaseSqliteHandles();
  });

  it('a read on the sqlite backend does not create index.db under MUTATION=0', async () => {
    // Use a dedicated path so the db file lock from DatabaseSync does not
    // interfere with the control test's precondition check.
    const dbPath = path.join(ENV.state, 'data', 'blocker-sqlite-ro.db');
    expect(fs.existsSync(dbPath), 'precondition: db must not exist').toBe(false);

    process.env.INDEX_SERVER_STORAGE_BACKEND = 'sqlite';
    process.env.INDEX_SERVER_SQLITE_PATH = dbPath;
    setMutation(false);
    invalidate();
    releaseSqliteHandles();

    const before = snapshot();
    await callTool('index_search', { keywords: ['issue673'] });
    await settle();

    expect(diff(before, snapshot()), 'sqlite read created files under MUTATION=0').toEqual([]);
  });

  it('control: sqlite read DOES create index.db when mutation is enabled', async () => {
    const dbPath = path.join(ENV.state, 'data', 'blocker-sqlite-rw.db');
    expect(fs.existsSync(dbPath), 'precondition: db must not exist').toBe(false);

    process.env.INDEX_SERVER_STORAGE_BACKEND = 'sqlite';
    process.env.INDEX_SERVER_SQLITE_PATH = dbPath;
    setMutation(true);
    invalidate();
    releaseSqliteHandles();

    try {
      const before = snapshot();
      await callTool('index_search', { keywords: ['issue673'] });
      await settle();
      expect(diff(before, snapshot()).length, 'control: sqlite read should create db files').toBeGreaterThan(0);
    } finally {
      setMutation(false);
    }
  });
});

// ── #705: an existing sqlite DB is opened read-only under MUTATION=0 ────────
// The blocker-1 rows above start with no DB. These start with one, built by
// the real SqliteStore and cleanly closed, so it has no -wal/-shm. Each
// read-only row drives the read tools end-to-end (catalog load, usage store,
// archive listing) and asserts the DB's bytes are unchanged and no side file
// appeared. Each row has a MUTATION=1 control on its own copy that must change
// the disk. The read-only rows also require the DB-only entries to come back,
// so a row cannot pass by silently falling back to the JSON catalog.
//
// Deliberately not at the end of the file: since #705 a superseded catalog
// handle is closed when it is replaced, so these rows no longer depend on
// position. afterEach releases the catalog and the usage handle
// (releaseSqliteHandles), so a control's read-write handle cannot checkpoint
// into its DB inside a later row's window. The read-only rows diff the whole
// state tree, so a handle another row leaked would fail them here.
describe('issue #705: an existing sqlite DB is opened read-only under MUTATION=0', () => {
  const DB_ACTIVE = 'issue705-db-only-active';
  const DB_ARCHIVED = 'issue705-db-only-archived';
  const SIDE = ['-wal', '-shm', '-journal'];
  /** Columns initSchema() adds with ensureColumn: extensions, links and the #418 split counters. */
  const LATER_COLUMNS = ['extensions', 'links', 'retrieved_count', 'applied_count', 'last_retrieved_at', 'last_applied_at'];

  const dbSha = (p: string) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  /** Header bytes 18/19: 1 = rollback journal, 2 = WAL. */
  const journalHeader = (p: string) => [...fs.readFileSync(p).subarray(18, 20)];
  /** The DB's bytes, journal-mode header, -wal (hash and size) and which side files exist. */
  const footprint = (p: string) => {
    const wal = fs.existsSync(`${p}-wal`) ? dbSha(`${p}-wal`) : null;
    return { db: dbSha(p), header: journalHeader(p), wal, walBytes: wal ? fs.statSync(`${p}-wal`).size : 0, side: SIDE.filter(s => fs.existsSync(p + s)) };
  };

  /**
   * What a MUTATION=0 read did that the #705 ruling forbids, one line each.
   * index.db sha256 and its journal header must not change; a rollback-journal
   * DB gets no side file; on a WAL DB a -wal the read creates must be 0 bytes
   * (no frames), a pre-existing -wal byte-identical, and -shm is allowed.
   */
  function readOnlyViolations(p: string, before: ReturnType<typeof footprint>): string[] {
    const now = footprint(p), name = path.basename(p), out: string[] = [];
    if (now.db !== before.db) out.push(`${name}: index.db bytes changed`);
    if (now.header.join() !== before.header.join()) out.push(`${name}: journal header ${before.header} -> ${now.header}`);
    if (now.side.includes('-journal') && !before.side.includes('-journal')) out.push(`${name}: -journal created`);
    if (before.header[0] === 1) {
      for (const s of ['-wal', '-shm']) if (now.side.includes(s) && !before.side.includes(s)) out.push(`${name}: ${s} created on a rollback-journal DB`);
    } else if (before.wal !== null) {
      if (now.wal !== before.wal) out.push(`${name}: pre-existing -wal changed`);
    } else if (now.wal !== null && now.walBytes > 0) {
      out.push(`${name}: -wal created with ${now.walBytes} bytes (frames written)`);
    }
    return out;
  }

  /** Schema facts, read from a copy (see readDbCopy). */
  function schemaOf(p: string): { columns: string[]; version: string | undefined } {
    return readDbCopy(p, db => {
      const columns = (db.prepare('PRAGMA table_info(instructions)').all() as Array<{ name: string }>).map(r => r.name);
      const row = db.prepare("SELECT value FROM metadata WHERE key = 'schema_version'").get() as { value?: string } | undefined;
      return { columns, version: row?.value };
    });
  }

  function dbEntry(id: string) {
    const now = new Date().toISOString();
    return {
      id, title: `Issue705 ${id}`, body: `body for ${id}`, priority: 50, audience: 'all', requirement: 'optional',
      categories: ['issue705'], sourceHash: '', schemaVersion: '4', createdAt: now, updatedAt: now,
    } as unknown as InstructionEntry;
  }

  /** A current-schema catalog DB as the server writes it (WAL), cleanly closed. Holds two DB-only entries. */
  function currentSchemaDb(name: string): string {
    const p = path.join(ENV.state, 'data', `${name}.db`);
    fs.mkdirSync(path.dirname(p), { recursive: true }); // no earlier row may be relied on to create it
    const s = new SqliteStore(p);
    s.write(dbEntry(DB_ACTIVE));
    s.write(dbEntry(DB_ARCHIVED));
    s.archive(DB_ARCHIVED);
    s.close();
    return p;
  }

  /** A real current DB with the later columns dropped and schema_version set back to 2. */
  function olderSchemaDb(name: string): string {
    const p = currentSchemaDb(name);
    const db = new DatabaseSync(p);
    try {
      for (const table of ['instructions', 'instructions_archive']) {
        for (const col of LATER_COLUMNS) db.exec(`ALTER TABLE ${table} DROP COLUMN ${col}`);
      }
      db.exec("UPDATE metadata SET value = '2' WHERE key = 'schema_version'");
    } finally {
      db.close();
    }
    return p;
  }

  /** A current-schema DB converted to rollback-journal mode. */
  function rollbackJournalDb(name: string): string {
    const p = currentSchemaDb(name);
    const db = new DatabaseSync(p);
    try { db.exec('PRAGMA journal_mode=DELETE'); } finally { db.close(); }
    return p;
  }

  const FIXTURES: Array<{ name: string; build: (name: string) => string; check: (p: string) => void }> = [
    {
      name: 'current-schema WAL DB',
      build: currentSchemaDb,
      check: p => expect(journalHeader(p), 'precondition: WAL header').toEqual([2, 2]),
    },
    {
      name: 'older-schema DB (no extensions/links/#418 columns, schema_version 2)',
      build: olderSchemaDb,
      check: p => {
        const s = schemaOf(p);
        expect(s.columns, 'precondition: the later columns are gone').not.toContain('extensions');
        expect(s.version, 'precondition: old schema_version').toBe('2');
      },
    },
    {
      name: 'rollback-journal DB',
      build: rollbackJournalDb,
      check: p => expect(journalHeader(p), 'precondition: rollback-journal header').toEqual([1, 1]),
    },
  ];

  function useDb(dbPath: string, mutation: boolean) {
    process.env.INDEX_SERVER_STORAGE_BACKEND = 'sqlite';
    process.env.INDEX_SERVER_SQLITE_PATH = dbPath;
    setMutation(mutation);
    invalidate();
    releaseSqliteHandles();
  }

  /** The read tools that open the catalog, usage and archive paths. Returns what the listings saw. */
  async function readAll(): Promise<{ listed: string; archived: string }> {
    const search = await callTool('index_search', { keywords: ['issue705'] });
    expect(search.ok, 'index_search failed').toBe(true);
    const list = await callTool('index_dispatch', { action: 'list', includeArchived: true });
    expect(list.ok, 'index_dispatch list failed').toBe(true);
    await callTool('index_dispatch', { action: 'get', id: DB_ACTIVE });
    const archived = await callTool('index_listArchived', {});
    await settle();
    // Listings only: their arguments never name the DB-only ids, so a miss cannot echo them back.
    return { listed: JSON.stringify(list.ok ? list.value : list.error), archived: JSON.stringify(archived.ok ? archived.value : archived.error) };
  }

  // Self-sufficient, so the block also runs alone (-t) or shuffled: the import is idempotent.
  beforeAll(async () => {
    // @ts-expect-error dynamic side-effect import registers every tool handler
    await import('../../services/toolHandlers');
  });

  afterEach(() => {
    process.env.INDEX_SERVER_STORAGE_BACKEND = 'json'; // 1.50: unset now means the new-install default
    delete process.env.INDEX_SERVER_SQLITE_PATH;
    setMutation(false);
    invalidate();
    releaseSqliteHandles();
  });

  FIXTURES.forEach((fx, i) => {
    it(`${fx.name}: MUTATION=0 reads it without changing index.db or its header, and writes no WAL frames`, async () => {
      const dbPath = fx.build(`r705-ro-${i}`);
      fx.check(dbPath);
      const before = footprint(dbPath);
      expect(before.side, 'precondition: cleanly closed, no side files').toEqual([]);
      const schemaBefore = schemaOf(dbPath);
      const tree = snapshot();

      useDb(dbPath, false);
      const { listed, archived } = await readAll();

      expect(readOnlyViolations(dbPath, before).join('; '), 'a MUTATION=0 read broke the #705 read-only rules').toBe('');
      // Every file in the tree, not only this DB: a handle left open by another
      // row that is closed inside this window shows up here too. This DB's own
      // -wal/-shm are judged by readOnlyViolations above (a 0-byte -wal and a
      // -shm are allowed on a WAL DB, #705 ruling).
      const own = (c: string) => c.endsWith(`${path.basename(dbPath)}-wal`) || c.endsWith(`${path.basename(dbPath)}-shm`);
      expect(diff(tree, snapshot()).filter(c => !own(c)), 'a MUTATION=0 read changed files in the state tree').toEqual([]);
      expect(schemaOf(dbPath), 'a MUTATION=0 read migrated the schema').toEqual(schemaBefore);
      // Not vacuous: the reads went through this DB, not the JSON fallback.
      expect(listed, 'the DB-only entry was not listed, so the read never used the DB').toContain(DB_ACTIVE);
      expect(archived, 'the DB-only archived entry did not come back').toContain(DB_ARCHIVED);
    });

    it(`control: ${fx.name}: the same reads with MUTATION=1 change the disk`, async () => {
      const dbPath = fx.build(`r705-rw-${i}`);
      fx.check(dbPath);
      const before = footprint(dbPath);

      useDb(dbPath, true);
      await readAll();
      const during = footprint(dbPath);
      releaseSqliteHandles();

      expect(during, 'control: a MUTATION=1 read left the DB untouched — probe is vacuous').not.toEqual(before);
      if (fx.build === olderSchemaDb) {
        const after = schemaOf(dbPath);
        expect(after.columns, 'control: the read-write open did not add the later columns').toContain('extensions');
        expect(after.version, 'control: schema_version was not stamped').toBe(SCHEMA_VERSION);
      }
      if (fx.build === rollbackJournalDb) {
        expect(journalHeader(dbPath), 'control: the read-write open did not switch the DB to WAL').toEqual([2, 2]);
      }
    });
  });

  // The correctness immutable=1 would have broken (#705 ruling): a writable
  // server's process commits while this server has the DB open, and still
  // holds its connection, so the new row exists only as -wal frames. The
  // writer bumps the DB's index_version row as a writable server does (#683),
  // which is what makes the reading server reload. The footprint is taken
  // after the commit, so the -wal is pre-existing for the search under test:
  // read-only must leave it byte-identical.
  async function otherProcessCommits(name: string, mutation: boolean) {
    const dbPath = currentSchemaDb(name);
    const lateId = `issue705-late-${crypto.randomUUID().slice(0, 8)}`;
    useDb(dbPath, mutation);
    const first = await callTool('index_search', { keywords: ['issue705'] });
    expect(JSON.stringify(first.ok ? first.value : first.error), 'precondition: not there yet').not.toContain(lateId);

    const writer = spawn(process.execPath, ['-e', `
      const { DatabaseSync } = require('node:sqlite');
      const [dbPath, id] = process.argv.slice(1);
      const db = new DatabaseSync(dbPath); db.exec('PRAGMA busy_timeout = 5000');
      const now = new Date().toISOString();
      db.prepare("INSERT INTO instructions (id, title, body, priority, audience, requirement, categories, content_type, source_hash, schema_version, created_at, updated_at) VALUES (?, ?, ?, 50, 'all', 'optional', '[\\"issue705\\"]', 'instruction', '', '4', ?, ?)").run(id, 'Issue705 ' + id, 'body for ' + id, now, now);
      db.prepare("INSERT INTO metadata (key, value) VALUES ('index_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(Date.now() + '-writer');
      process.stdout.write('committed\\n');
      process.stdin.once('data', () => { db.close(); process.exit(0); });`, dbPath, lateId], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    writer.stderr.on('data', d => { stderr += String(d); });
    try {
      await new Promise<void>((resolve, reject) => {
        writer.stdout.on('data', d => { if (String(d).includes('committed')) resolve(); });
        writer.on('exit', code => reject(new Error(`writer exited ${code} before committing: ${stderr}`)));
      });
      const committed = footprint(dbPath);
      expect(committed.walBytes, 'precondition: the commit lives in -wal frames').toBeGreaterThan(0);
      const next = await callTool('index_search', { keywords: ['issue705'] });
      expect(next.ok, 'the search after the commit failed').toBe(true);
      await settle();
      return { dbPath, lateId, committed, seen: JSON.stringify(next.ok ? next.value : next.error) };
    } finally {
      await new Promise<void>(resolve => { writer.once('exit', () => resolve()); writer.stdin.write('go\n'); });
    }
  }

  it('a row another process commits while the MUTATION=0 server is open shows up in the next read-only search', async () => {
    const { dbPath, lateId, committed, seen } = await otherProcessCommits('r705-writer', false);
    expect(seen, "the read-only server did not see the other process's commit").toContain(lateId);
    expect(readOnlyViolations(dbPath, committed).join('; '), 'the read-only search after the commit broke the #705 read-only rules').toBe('');
  });

  it("control: with MUTATION=1 the same search sees the other process's commit and writes to the disk", async () => {
    const { dbPath, lateId, committed, seen } = await otherProcessCommits('r705-writer-rw', true);
    expect(seen).toContain(lateId);
    expect(footprint(dbPath), 'control: the MUTATION=1 search wrote nothing — probe is vacuous').not.toEqual(committed);
  });
});

// ── Blocker 1b: Mailbox TTL sweep deletes messages under MUTATION=0 ───────
describe('issue #673 blocker: mailbox TTL sweep deletes messages from disk under MUTATION=0', () => {
  const sweepDir = path.join(ENV.tracked, 'state', 'data', 'messaging-sweep');
  let mailbox: AgentMailbox;

  afterAll(() => {
    // Stop the sweep timer
    mailbox?.destroy?.();
    try { fs.rmSync(sweepDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('expired messages are not deleted from disk by TTL sweep under MUTATION=0', async () => {
    fs.mkdirSync(sweepDir, { recursive: true });
    mailbox = new AgentMailbox({ dir: sweepDir, maxMessages: 100, sweepIntervalMs: 200 });

    // Send a non-persistent message with 1s TTL while writes are enabled
    setMutation(true);
    await mailbox.send({
      channel: 'sweep-probe', sender: 'probe', recipients: ['*'],
      body: 'expires-soon', ttlSeconds: 1, persistent: false,
    });
    await settle();

    // Switch to read-only and wait for the TTL to expire + sweep to fire
    setMutation(false);
    const before = snapshot();
    const lockOps = await lockFileOps(async () => {
      await new Promise(r => setTimeout(r, 1800));
      await settle();
    });

    expect(diffIgnoringSqlite(before, snapshot()), 'TTL sweep deleted messages under MUTATION=0').toEqual([]);
    expect(lockOps, 'the TTL sweep took the messaging lock under MUTATION=0').toEqual([]);
  }, 10_000);

  it('control: TTL sweep DOES delete expired messages when mutation is enabled', async () => {
    const controlDir = path.join(ENV.tracked, 'state', 'data', 'messaging-sweep-ctrl');
    fs.mkdirSync(controlDir, { recursive: true });
    const controlMailbox = new AgentMailbox({ dir: controlDir, maxMessages: 100, sweepIntervalMs: 200 });

    setMutation(true);
    await controlMailbox.send({
      channel: 'sweep-ctrl', sender: 'probe', recipients: ['*'],
      body: 'expires-soon', ttlSeconds: 1, persistent: false,
    });
    await settle();

    try {
      const before = snapshot();
      const lockOps = await lockFileOps(async () => {
        await new Promise(r => setTimeout(r, 1800));
        await settle();
      });
      expect(diffIgnoringSqlite(before, snapshot()).length, 'control: TTL sweep wrote nothing — probe is vacuous').toBeGreaterThan(0);
      expect(lockOps, 'control: the sweep took no lock — the lock probe is vacuous').toEqual(expect.arrayContaining(['open .messages.lock', 'unlink .messages.lock']));
    } finally {
      controlMailbox?.destroy?.();
      setMutation(false);
      try { fs.rmSync(controlDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }, 10_000);
});

// ── Blocker 3: bootstrap_request writes pending file under MUTATION=0 ─────
describe('issue #673 blocker: bootstrap_request writes catalog/bootstrap.pending.json under MUTATION=0', () => {
  const confirmFile = path.join(ENV.catalog, 'bootstrap.confirmed.json');
  const pendingFile = path.join(ENV.catalog, 'bootstrap.pending.json');

  afterAll(async () => {
    // Restore confirmed state for any later tests
    forceBootstrapConfirmForTests('re-confirm-after-blocker3');
    await setMutationFresh(false);
  });

  it('bootstrap_request does not write pending file under MUTATION=0 when unconfirmed', async () => {
    // Remove confirmation and pending artifacts to simulate unconfirmed state
    fs.rmSync(confirmFile, { force: true });
    fs.rmSync(pendingFile, { force: true });

    // Get a fresh module instance where bootstrap is not confirmed in memory
    vi.resetModules();
    const bg = await import('../../services/bootstrapGating.js');

    // Precondition: bootstrap is NOT confirmed in the fresh module
    expect(bg.isBootstrapConfirmed(), 'precondition: bootstrap must be unconfirmed').toBe(false);

    await setMutationFresh(false);
    const before = snapshot();
    bg.requestBootstrapToken('unconfirmed-probe');
    await settle();

    expect(diffIgnoringSqlite(before, snapshot()), 'bootstrap_request wrote catalog/bootstrap.pending.json under MUTATION=0').toEqual([]);
  });

  it('control: bootstrap_request DOES write pending file when mutation enabled and unconfirmed', async () => {
    fs.rmSync(confirmFile, { force: true });
    fs.rmSync(pendingFile, { force: true });

    vi.resetModules();
    const bg = await import('../../services/bootstrapGating.js');
    expect(bg.isBootstrapConfirmed(), 'precondition: bootstrap must be unconfirmed').toBe(false);

    await setMutationFresh(true);
    try {
      const before = snapshot();
      bg.requestBootstrapToken('control-probe');
      await settle();
      expect(diffIgnoringSqlite(before, snapshot()).length, 'control: bootstrap_request wrote nothing — probe is vacuous').toBeGreaterThan(0);
    } finally {
      await setMutationFresh(false);
    }
  });
});

// ── Blocker 4: WebSocket connects write session files under MUTATION=0 ────
describe('issue #673 blocker: WebSocket connects write session files under MUTATION=0', () => {
  let wsServer: http.Server;
  let wsManager: InstanceType<typeof import('../../dashboard/server/WebSocketManager').WebSocketManager>;
  let wsPort: number;

  afterAll(async () => {
    wsManager?.close();
    wsServer?.close();
  });

  it('a WebSocket connection does not write session files under MUTATION=0', async () => {
    await setMutationFresh(false);

    const { WebSocketManager } = await import('../../dashboard/server/WebSocketManager.js');
    wsManager = new WebSocketManager();
    wsServer = http.createServer();
    wsManager.initialize(wsServer);

    await new Promise<void>(resolve => {
      wsServer.listen(0, '127.0.0.1', () => {
        wsPort = (wsServer.address() as { port: number }).port;
        resolve();
      });
    });

    const before = snapshot();

    // Connect a WebSocket client
    const { WebSocket: WsClient } = await import('ws');
    const ws = new WsClient(`ws://127.0.0.1:${wsPort}/ws`);
    await new Promise<void>((resolve, reject) => {
      ws.on('open', resolve);
      ws.on('error', reject);
      setTimeout(() => reject(new Error('ws connect timeout')), 5000);
    });

    // Give persistence time to fire
    await settle();
    await new Promise(r => setTimeout(r, 500));
    await settle();

    ws.close();
    await new Promise(r => setTimeout(r, 200));
    await settle();

    expect(diffIgnoringSqlite(before, snapshot()), 'WebSocket connect wrote session files under MUTATION=0').toEqual([]);
  }, 15_000);

  it('control: WebSocket connection DOES write session files when mutation is enabled', async () => {
    // Use a separate server for the control test
    const { WebSocketManager: WsManagerCtrl } = await import('../../dashboard/server/WebSocketManager.js');
    const ctrlManager = new WsManagerCtrl();
    const ctrlServer = http.createServer();
    ctrlManager.initialize(ctrlServer);

    await setMutationFresh(true);
    const ctrlPort = await new Promise<number>(resolve => {
      ctrlServer.listen(0, '127.0.0.1', () => {
        resolve((ctrlServer.address() as { port: number }).port);
      });
    });

    try {
      const before = snapshot();

      const { WebSocket: WsClient } = await import('ws');
      const ws = new WsClient(`ws://127.0.0.1:${ctrlPort}/ws`);
      await new Promise<void>((resolve, reject) => {
        ws.on('open', resolve);
        ws.on('error', reject);
        setTimeout(() => reject(new Error('ws connect timeout')), 5000);
      });

      await settle();
      await new Promise(r => setTimeout(r, 500));
      await settle();

      ws.close();
      await new Promise(r => setTimeout(r, 200));
      await settle();

      expect(diffIgnoringSqlite(before, snapshot()).length, 'control: WebSocket wrote nothing — probe is vacuous').toBeGreaterThan(0);
    } finally {
      ctrlManager.close();
      ctrlServer.close();
      await setMutationFresh(false);
    }
  }, 15_000);
});

// ── Round 2 (block 4): bootstrap_confirmFinalize under MUTATION=0 ──────────
// Round 1 covered request only. The read-only request now hands out a real
// token, and finalizeBootstrapToken() writes bootstrap.confirmed.json with no
// check of its own, so the handler's read-only refusal is the only guard.
// Placed ABOVE the archive block, whose MUTATION=1 controls leave read-write
// sqlite handles open (see releaseSqliteHandles); its diff is scoped to catalog/ too.
describe('issue #673 round 2: bootstrap_confirmFinalize writes nothing under MUTATION=0', () => {
  const confirmFile = path.join(ENV.catalog, 'bootstrap.confirmed.json');
  const pendingFile = path.join(ENV.catalog, 'bootstrap.pending.json');

  /** Fresh graph, unconfirmed, with a real pending token issued in memory. */
  async function finalizeWith(mutation: boolean) {
    fs.rmSync(confirmFile, { force: true });
    fs.rmSync(pendingFile, { force: true });
    vi.resetModules();
    const bg = await import('../../services/bootstrapGating.js');
    await import('../../services/handlers.bootstrap.js');
    const reg = await import('../../server/registry.js');
    expect(bg.isBootstrapConfirmed(), 'precondition: bootstrap must be unconfirmed').toBe(false);
    await setMutationFresh(mutation);
    const issued = bg.requestBootstrapToken('finalize-probe') as { token?: string };
    expect(issued.token && issued.token !== '(reissued)', 'precondition: a real token was issued').toBeTruthy();
    const finalize = reg.getLocalHandler('bootstrap_confirmFinalize');
    if (!finalize) throw new Error('bootstrap_confirmFinalize not registered in the fresh graph');
    const before = snapshot();
    const value = await finalize({ token: issued.token });
    await settle();
    // Scoped to catalog/: finalize can only write there, and superseded sqlite
    // handles finalized under state/data must not be able to fail this row.
    const inCatalog = (c: string) => c.slice(2).startsWith(`catalog${path.sep}`);
    return { value, changes: diff(before, snapshot()).filter(inCatalog) };
  }

  afterAll(async () => {
    forceBootstrapConfirmForTests('re-confirm-after-finalize-rows');
    await setMutationFresh(false);
  });

  it('a valid token does not write bootstrap.confirmed.json under MUTATION=0', async () => {
    const { value, changes } = await finalizeWith(false);
    expect(changes, 'bootstrap_confirmFinalize wrote under MUTATION=0').toEqual([]);
    expect(JSON.stringify(value)).toContain('mutation_disabled');
  });

  it('control: the same finalize DOES write bootstrap.confirmed.json when mutation is enabled', async () => {
    const { changes } = await finalizeWith(true);
    expect(changes, 'control: finalize wrote nothing — probe is vacuous').toContain(`+ ${path.join('catalog', 'bootstrap.confirmed.json')}`);
  });
});

// ── Round 2 (S-696-R2-1): archive reads must not create index.db ───────────
// The blocker-1 rows above only reach ensureLoaded(). Every archive read goes
// through getStoreForDir() instead, and one call used to create an empty
// index.db, which then hid the JSON catalog from every later load (3 → 0).
// Assertions are scoped to each row's own DB path rather than the whole-tree
// diff: superseded sqlite handles from control rows are finalized at arbitrary
// times (see releaseSqliteHandles), and must not be able to turn these red.
describe('issue #673 round 2: archive reads on the sqlite backend do not create index.db under MUTATION=0', () => {
  const ARCHIVE_READS: Array<{ name: string; tool: string; args: Record<string, unknown> }> = [
    { name: 'index_listArchived', tool: 'index_listArchived', args: {} },
    { name: 'index_getArchived', tool: 'index_getArchived', args: { id: 'issue673-not-archived' } },
    { name: 'index_dispatch list includeArchived', tool: 'index_dispatch', args: { action: 'list', includeArchived: true } },
    { name: 'index_dispatch list onlyArchived', tool: 'index_dispatch', args: { action: 'list', onlyArchived: true } },
    // The archive hash is computed by the DISPATCHER (instructions.dispatcher.ts,
    // onlyArchived short-circuit and the governanceHash enrichment), not by the
    // standalone index_governanceHash tool, which ignores includeArchived and so
    // could not fail here. These four reach getStoreForDir() via
    // computeActiveAndArchiveHashes() / the archive listing.
    { name: 'index_dispatch governanceHash includeArchived', tool: 'index_dispatch', args: { action: 'governanceHash', includeArchived: true } },
    { name: 'index_dispatch governanceHash onlyArchived', tool: 'index_dispatch', args: { action: 'governanceHash', onlyArchived: true } },
    { name: 'index_dispatch diff onlyArchived', tool: 'index_dispatch', args: { action: 'diff', onlyArchived: true } },
    { name: 'index_dispatch categories onlyArchived', tool: 'index_dispatch', args: { action: 'categories', onlyArchived: true } },
  ];
  const dbFiles = (dbPath: string) => [dbPath, `${dbPath}-wal`, `${dbPath}-shm`].filter(f => fs.existsSync(f));

  function useSqlite(dbPath: string, mutation: boolean) {
    process.env.INDEX_SERVER_STORAGE_BACKEND = 'sqlite';
    process.env.INDEX_SERVER_SQLITE_PATH = dbPath;
    setMutation(mutation);
    invalidate();
    releaseSqliteHandles();
  }

  afterEach(() => {
    process.env.INDEX_SERVER_STORAGE_BACKEND = 'json'; // 1.50: unset now means the new-install default
    delete process.env.INDEX_SERVER_SQLITE_PATH;
    setMutation(false);
    invalidate();
    releaseSqliteHandles();
  });

  for (const row of ARCHIVE_READS) {
    const slug = row.name.replace(/\W+/g, '-');
    it(`${row.name} does not create index.db under MUTATION=0`, async () => {
      const dbPath = path.join(ENV.state, 'data', `r2-ro-${slug}.db`);
      expect(dbFiles(dbPath), 'precondition: no DB yet').toEqual([]);
      useSqlite(dbPath, false);
      await callTool(row.tool, row.args);
      await settle();
      expect(dbFiles(dbPath), `${row.name} created the DB under MUTATION=0`).toEqual([]);
    });

    it(`control: ${row.name} DOES create index.db when mutation is enabled`, async () => {
      const dbPath = path.join(ENV.state, 'data', `r2-rw-${slug}.db`);
      expect(dbFiles(dbPath), 'precondition: no DB yet').toEqual([]);
      useSqlite(dbPath, true);
      await callTool(row.tool, row.args);
      await settle();
      expect(dbFiles(dbPath).length, `control: ${row.name} opened no store — probe is vacuous`).toBeGreaterThan(0);
    });
  }

  it('an archive read under MUTATION=0 does not hide the JSON catalog from the next fresh load', async () => {
    const dbPath = path.join(ENV.state, 'data', 'r2-ro-fresh-load.db');
    const listCount = async () => {
      invalidate();
      releaseSqliteHandles();
      const out = await callTool('index_dispatch', { action: 'list', limit: 0 });
      expect(out.ok, 'list must succeed').toBe(true);
      return ((out as { value: { items?: unknown[] } }).value.items ?? []).length;
    };
    useSqlite(dbPath, false);
    const baseline = await listCount();
    expect(baseline, 'precondition: the JSON catalog has entries').toBeGreaterThan(0);

    await callTool('index_listArchived', {});
    await settle();

    expect(await listCount(), 'fresh load after an archive read lost the JSON catalog').toBe(baseline);
  });
});

// ── Round 2: a read-only load must not destroy a corrupt session file ──────
describe('issue #673 round 2: a corrupt session file survives a MUTATION=0 load', () => {
  const ORIGINAL = '{"shape":"rejected: admin sessions must be an array"}';

  /** Seed a valid manifest and a corrupt admin-sessions file, then load. */
  async function loadWithCorruptFile(mutation: boolean) {
    await setMutationFresh(mutation);
    const rc = await import('../../config/runtimeConfig.js');
    const dir = path.join(rc.getRuntimeConfig().dashboard.sessionPersistence.persistenceDir, 'sessions');
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const { SESSION_PERSISTENCE_FILES: F } = await import('../../models/SessionPersistence.js');
    fs.writeFileSync(path.join(dir, F.MANIFEST), JSON.stringify({ files: {
      adminSessions: F.ADMIN_SESSIONS, webSocketConnections: F.WEBSOCKET_CONNECTIONS, sessionHistory: F.SESSION_HISTORY,
    } }));
    const target = path.join(dir, F.ADMIN_SESSIONS);
    fs.writeFileSync(target, ORIGINAL);

    const { SessionPersistenceManager } = await import('../../dashboard/server/SessionPersistenceManager.js');
    const mgr = new SessionPersistenceManager();
    try {
      const data = await mgr.loadData();
      return { data, target, archived: fs.readdirSync(dir).filter(f => f.startsWith(`${F.ADMIN_SESSIONS}.corrupt-`)) };
    } finally {
      await mgr.cleanup();
    }
  }

  afterAll(async () => { await setMutationFresh(false); });

  it('the corrupt file keeps its original bytes and is served from the in-memory fallback under MUTATION=0', async () => {
    const { data, target, archived } = await loadWithCorruptFile(false);
    expect(data?.adminSessions, 'the load must still serve the fallback').toEqual([]);
    expect(fs.readFileSync(target, 'utf8'), 'a read-only load overwrote the corrupt session file').toBe(ORIGINAL);
    expect(archived, 'a read-only load renamed the corrupt session file').toEqual([]);
  });

  it('control: with mutation enabled the corrupt file is archived and replaced', async () => {
    const { target, archived } = await loadWithCorruptFile(true);
    expect(fs.readFileSync(target, 'utf8'), 'control: file not replaced — probe is vacuous').not.toBe(ORIGINAL);
    expect(archived.length, 'control: no .corrupt-* copy kept').toBe(1);
  });
});

// ── Existing sqlite DB: a read must not auto-migrate JSON → SQLite ─────────
// Pins the `!readOnly` guard on auto-migrate in indexContext.ensureLoaded().
// The blocker-1 rows above start with no DB, so the store is never opened and
// that guard is never reached: removing it left every row in this file green.
// Asserts on rows, not bytes. Opening an existing DB read-write still touches
// -wal/-shm and runs schema setup; that is #705's scope, not this guard's.
//
// No longer position-dependent (#705). This block used to have to stay LAST:
// ensureLoaded() opened a new SqliteStore on every call and never closed the
// one it replaced, so a superseded read-write handle was closed whenever the
// GC finalized it, checkpointing its WAL inside some later row's byte window.
// #705 closes the superseded catalog handle on replacement, and
// releaseSqliteHandles() also closes the usage handle, which the reset hook
// leaves open. Measured on the #705 branch: 98/98 with this block and the
// usage block moved up next to blocker-1, and with the #705 block at the top,
// middle or bottom of the file.
describe('issue #673: an existing sqlite DB is not auto-migrated under MUTATION=0', () => {
  const extraFiles: string[] = [];

  afterEach(() => {
    for (const f of extraFiles.splice(0)) fs.rmSync(f, { force: true });
    process.env.INDEX_SERVER_STORAGE_BACKEND = 'json'; // 1.50: unset now means the new-install default
    delete process.env.INDEX_SERVER_SQLITE_PATH;
    setMutation(false);
    invalidate();
    releaseSqliteHandles();
  });

  function rowExists(dbPath: string, id: string): boolean {
    return readDbCopy(dbPath, db => db.prepare('SELECT 1 FROM instructions WHERE id = ?').get(id) !== undefined);
  }

  async function readWithMutation(enabled: boolean) {
    setMutation(enabled);
    invalidate();
    releaseSqliteHandles();
    await callTool('index_search', { keywords: ['issue673'] });
    await settle();
  }

  function migratedAt(dbPath: string): string | undefined {
    return readDbCopy(dbPath, db => (db.prepare("SELECT value FROM metadata WHERE key = 'migrated_at'").get() as { value: string } | undefined)?.value);
  }

  /**
   * An existing, EMPTY and unmarked DB beside a catalog with a JSON entry: the
   * only state a start still imports into (#683). A DB with rows is never
   * imported into, read-only or not.
   */
  async function emptyUnmarkedDbBesideJson(name: string): Promise<{ dbPath: string; extraId: string }> {
    const dbPath = path.join(ENV.state, 'data', `${name}.db`);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    new SqliteStore(dbPath).close();
    process.env.INDEX_SERVER_STORAGE_BACKEND = 'sqlite';
    process.env.INDEX_SERVER_SQLITE_PATH = dbPath;
    _resetIndexContextProcessLatches();

    const extraId = `issue673-json-only-${crypto.randomUUID().slice(0, 8)}`;
    const extraFile = path.join(ENV.catalog, `${extraId}.json`);
    fs.writeFileSync(extraFile, JSON.stringify(entry(extraId)));
    extraFiles.push(extraFile);
    expect(rowExists(dbPath, extraId), 'precondition: the JSON entry is not yet a row').toBe(false);
    expect(migratedAt(dbPath), 'precondition: the DB is unmarked').toBeUndefined();
    return { dbPath, extraId };
  }

  it('a read under MUTATION=0 imports nothing and writes no marker into an empty, unmarked DB', async () => {
    const { dbPath, extraId } = await emptyUnmarkedDbBesideJson('existing-sqlite-ro');
    await readWithMutation(false);
    expect(rowExists(dbPath, extraId), 'auto-migrate wrote a row under MUTATION=0').toBe(false);
    expect(migratedAt(dbPath), 'MUTATION=0 stamped the migrated_at marker').toBeUndefined();
  });

  it('control: the same read DOES import the JSON entry and stamp migrated_at when mutation is enabled', async () => {
    const { dbPath, extraId } = await emptyUnmarkedDbBesideJson('existing-sqlite-rw');
    await readWithMutation(true);
    expect(rowExists(dbPath, extraId), 'control: auto-migrate did not run — probe is vacuous').toBe(true);
    expect(migratedAt(dbPath), 'control: the import left no migrated_at marker').toMatch(/^\d{4}-\d\d-\d\dT/);
  });
});

// ── Existing sqlite DB: a read-only search must not flush usage (#681) ─────
// #681 split SQLite usage persistence into two sinks: the additive delta upsert
// (applyPersistedUsageDeltas) that the flush timer calls first, and the
// whole-table writePersistedUsage it falls back to. The JSON-backend
// usage_track row above only reaches the second, so un-gating the first left
// every row in this file green while read-only searches doubled the usage
// counts. Its byte check covers this DB's -wal: the setup's read-write handles
// are closed before the baseline (existingDbWithUsage), so a MUTATION=0 search
// must leave it absent.
describe('issue #673: read-only searches do not persist usage to an existing sqlite DB', () => {
  afterEach(() => {
    process.env.INDEX_SERVER_STORAGE_BACKEND = 'json'; // 1.50: unset now means the new-install default
    delete process.env.INDEX_SERVER_SQLITE_PATH;
    setMutation(false);
    invalidate();
    releaseSqliteHandles();
  });

  function usageRows(dbPath: string): Record<string, unknown>[] {
    return readDbCopy(dbPath, db => db.prepare('SELECT * FROM usage ORDER BY instruction_id').all() as Record<string, unknown>[]);
  }

  /**
   * The -wal's frames. A missing and a 0-byte -wal are the same "no frames":
   * a read-only reader of a WAL DB creates the empty file (#705 ruling).
   */
  function walHash(dbPath: string): string {
    const wal = `${dbPath}-wal`;
    return fs.existsSync(wal) && fs.statSync(wal).size > 0 ? crypto.createHash('sha256').update(fs.readFileSync(wal)).digest('hex') : 'no frames';
  }

  async function searchWithMutation(enabled: boolean) {
    setMutation(enabled);
    invalidate();
    releaseSqliteHandles();
    const r = await callTool('index_search', { keywords: ['issue673'] });
    expect(r.ok, 'the search itself failed').toBe(true);
    await settle();
  }

  /** Build the DB from the catalog with writes on, so the usage table already has rows. */
  async function existingDbWithUsage(name: string): Promise<string> {
    const dbPath = path.join(ENV.state, 'data', `${name}.db`);
    process.env.INDEX_SERVER_STORAGE_BACKEND = 'sqlite';
    process.env.INDEX_SERVER_SQLITE_PATH = dbPath;
    await searchWithMutation(true);
    expect(fs.existsSync(dbPath), 'precondition: the DB exists before the search under test').toBe(true);
    expect(usageRows(dbPath).length, 'precondition: the search recorded usage rows').toBeGreaterThan(0);
    // Close the setup's read-write handles now, so their checkpoint lands before
    // the baseline rather than inside the window under test.
    releaseSqliteHandles();
    return dbPath;
  }

  it('a search under MUTATION=0 leaves the usage table and the WAL unchanged', async () => {
    const dbPath = await existingDbWithUsage('usage-sqlite-ro');
    const wal = walHash(dbPath);
    const rows = usageRows(dbPath);
    await searchWithMutation(false);
    expect(usageRows(dbPath), 'a read-only search changed the usage table').toEqual(rows);
    expect(walHash(dbPath), 'a read-only search wrote to the WAL').toBe(wal);
  });

  it('control: the same search DOES add usage when mutation is enabled', async () => {
    const dbPath = await existingDbWithUsage('usage-sqlite-rw');
    const wal = walHash(dbPath);
    const rows = usageRows(dbPath);
    await searchWithMutation(true);
    expect(usageRows(dbPath), 'control: the search added no usage — probe is vacuous').not.toEqual(rows);
    expect(walHash(dbPath), 'control: the usage flush did not reach the WAL').not.toBe(wal);
  });
});
