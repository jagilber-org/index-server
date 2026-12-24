/**
 * Epic #668 S5 (Morpheus #799 gate, item 3): capture metadata is server-owned.
 *
 * A client cannot choose the opId or the actor of a captured revision. The
 * opId names files on disk (`.revisions/_journal/<opId>.json`), so honouring a
 * caller's `opId: "../x"` would be a path-traversal write, and an actor must
 * never be caller-asserted or derived from the host (design §11.4).
 *
 * Each row sends `opId` and `actor` through a real write entry point with
 * capture on, then asserts on the stored revision record and on every file the
 * write created or changed:
 *  - the revision's opId is a server-minted UUID, never the caller's value;
 *  - its actor is null;
 *  - every written path is the entry file or under `.revisions/` in a
 *    server-named slot, and nothing appears outside the catalog directory.
 *
 * Entry points: index_patch (as the dispatcher delivers it), index_dispatch
 * action "patch" (the agent's own surface, Q-8), and the dashboard
 * PUT /api/instructions/:name (envelope and content). The direct
 * tools/call index_patch path refuses the extra keys at its schema. With the
 * flag off, the same calls write no file anywhere under `.revisions/`.
 *
 * SQLite parity: index_patch and the dashboard PUT repeat the opId/actor rows
 * on the SQLite backend, reading the stored revision back from the catalog DB.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { getHandler } from '../../../server/registry.js';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig.js';
import { forceBootstrapConfirmForTests } from '../../../services/bootstrapGating.js';
import { invalidate, ensureLoaded, touchIndexVersion, _resetIndexContextProcessLatches } from '../../../services/indexContext.js';
import { closeUsagePersistence } from '../../../services/usagePersistence.js';
import { JsonRevisionStore } from '../../../services/storage/jsonRevisionStore.js';
import { closeStoreHandles, getCatalogSqliteStore } from '../../../services/storage/storeHandles.js';
import { validateParams } from '../../../services/validationService.js';
import { createInstructionsRoutes } from '../../../dashboard/server/routes/instructions.routes.js';
import { ensureLoadedMiddleware } from '../../../dashboard/server/middleware/ensureLoadedMiddleware.js';
import { withTransientRetry } from '../../helpers/localhostRetry.js';
import type { RevisionSummary } from '../../../services/storage/revisionTypes.js';

type Rec = Record<string, unknown>;

const FLAG = 'INDEX_SERVER_REVISION_HISTORY_ENABLED';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ENV_KEYS = [FLAG, 'INDEX_SERVER_DIR', 'INDEX_SERVER_MUTATION', 'INDEX_SERVER_AUTO_SEED', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH'];
// Under the repo's tmp/ (as the other S5 specs): fewer Windows EPERM renames than %TEMP%.
const TMP = path.join(process.cwd(), 'tmp');
const TRAVERSAL = '../x';
const ACTOR = 'root';
/** Passes OP_ID_PATTERN, so a store that honoured it would accept it: the row that tells "ignored" from "refused by the pattern". */
const VALID_LOOKING = 'client-chosen-op-1';
const CATALOG_BOOKKEEPING = ['.index-version', '_manifest.json', '_skipped.json'];

const saved: Record<string, string | undefined> = {};
let sandbox = '';
let dir = '';

const history = (id: string): RevisionSummary[] => new JsonRevisionStore(dir).list(id).items;
const posix = (p: string): string => p.split(path.sep).join('/');

/** Every file under `root`, as posix paths relative to it, with its content. */
function snapshot(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (d: string): void => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) walk(full);
      else out.set(posix(path.relative(root, full)), fs.readFileSync(full, 'utf8'));
    }
  };
  walk(root);
  return out;
}

/** The paths a write created or changed. */
function written(before: Map<string, string>, after: Map<string, string>): string[] {
  return [...after.keys()].filter(k => before.get(k) !== after.get(k)).sort();
}

/**
 * The one capture the write made carries a server opId and no actor, and the
 * caller's values reached no file.
 */
function expectServerOwnedCapture(id: string, clientOpId: string, before: Map<string, string>): void {
  const items = history(id);
  expect(items, `history of ${id}`).toHaveLength(1);
  const rec = new JsonRevisionStore(dir).get(id, items[0].revision);
  expect(rec, 'the revision record is readable').not.toBeNull();
  expect(rec!.opId, 'opId is server-minted').toMatch(UUID);
  expect(rec!.opId).not.toBe(clientOpId);
  expect(rec!.actor, '§11.4: actor is never caller-supplied').toBeNull();

  const after = snapshot(sandbox);
  const changed = written(before, after);
  const catalog = posix(path.relative(sandbox, dir));
  const journal = new RegExp(`^${catalog}/\\.revisions/_journal/[0-9a-f-]{36}\\.json$`);
  const allowed = (p: string): boolean =>
    p === `${catalog}/${id}.json`
    // Catalog bookkeeping every write refreshes, under fixed names.
    || CATALOG_BOOKKEEPING.some(f => p === `${catalog}/${f}`)
    || p.startsWith(`${catalog}/.revisions/${id}/`)
    // S1 infrastructure slots, named by the server, never by the caller.
    || p.startsWith(`${catalog}/.revisions/_locks/`)
    || p.startsWith(`${catalog}/.revisions/_hwm/`)
    || journal.test(p);
  expect(changed.filter(p => !allowed(p)), `written: ${JSON.stringify(changed)}`).toEqual([]);
  expect(changed, 'the entry file was rewritten').toContain(`${catalog}/${id}.json`);
  expect(changed.some(p => p.startsWith(`${catalog}/.revisions/${id}/`)), 'a revision was written under .revisions/<id>/').toBe(true);
  for (const p of changed) {
    const text = after.get(p)!;
    expect(text.includes(clientOpId), `${p} carries the client opId`).toBe(false);
    expect(text.includes(`"${ACTOR}"`), `${p} carries the client actor`).toBe(false);
  }
}

function setFlag(on: boolean): void { process.env[FLAG] = on ? '1' : '0'; reloadRuntimeConfig(); }

async function call(tool: string, params: Rec): Promise<Rec> {
  const h = getHandler(tool);
  if (!h) throw new Error(`${tool} handler is not registered`);
  return await h(params) as Rec;
}

async function create(id: string, hist: (id: string) => RevisionSummary[] = history): Promise<void> {
  const res = await call('index_add', { entry: { id, title: `T:${id}`, body: `body of ${id}`, priority: 50, audience: 'all', requirement: 'optional', categories: ['general'] }, lax: true });
  expect(res.error, JSON.stringify(res)).toBeUndefined();
  touchIndexVersion(); invalidate(); ensureLoaded();
  expect(hist(id), 'a create captures nothing').toEqual([]);
}

/** Serve the dashboard instruction routes for the enclosing describe; returns its PUT. */
function useDashboard(): (id: string, payload: unknown) => Promise<{ status: number; body: Rec }> {
  let server: http.Server | undefined;
  let base = '';
  beforeEach(async () => {
    const app = express();
    app.use(express.json());
    app.use(ensureLoadedMiddleware);
    app.use('/api', createInstructionsRoutes());
    await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${(server!.address() as { port: number }).port}`; resolve(); }); });
  });
  afterEach(async () => { await new Promise<void>((resolve) => server ? server.close(() => resolve()) : resolve()); });
  return (id, payload) => withTransientRetry(() => new Promise((resolve, reject) => {
    const data = JSON.stringify(payload);
    const req = http.request(`${base}/api/instructions/${id}`, { method: 'PUT', agent: false, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (res) => {
      let body = '';
      res.on('data', (c: Buffer) => { body += c.toString(); });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: body ? JSON.parse(body) as Rec : {} }));
    });
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('timeout')));
    req.write(data);
    req.end();
  }));
}

describe('S5 #668 item 3: a client cannot choose a revision\'s opId or actor', () => {
  beforeAll(async () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    process.env.INDEX_SERVER_MUTATION = '1';
    process.env.INDEX_SERVER_AUTO_SEED = '0';
    await import('../../../services/handlers.instructions.js');
    await import('../../../services/instructions.dispatcher.js');
    forceBootstrapConfirmForTests('s5-client-meta');
  });

  afterAll(() => {
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    reloadRuntimeConfig();
    invalidate();
  });

  beforeEach(() => {
    fs.mkdirSync(TMP, { recursive: true });
    // The catalog sits one level down so "outside the catalog" is still inside a directory this test owns.
    sandbox = fs.mkdtempSync(path.join(TMP, 's5-client-meta-'));
    dir = path.join(sandbox, 'catalog');
    fs.mkdirSync(dir);
    process.env.INDEX_SERVER_DIR = dir;
    setFlag(true);
    invalidate();
  });

  afterEach(() => {
    invalidate();
    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ }
  });

  // ── MCP ────────────────────────────────────────────────────────────────
  for (const clientOpId of [TRAVERSAL, VALID_LOOKING]) {
    it(`index_patch ignores opId ${JSON.stringify(clientOpId)} and actor "root" in its params`, async () => {
      await create('cm1');
      const before = snapshot(sandbox);
      const r = await call('index_patch', { id: 'cm1', op: 'append', text: ' more', opId: clientOpId, actor: ACTOR });
      expect(r.changed, JSON.stringify(r)).toBe(true);
      expectServerOwnedCapture('cm1', clientOpId, before);
    });

    it(`index_dispatch action "patch" ignores opId ${JSON.stringify(clientOpId)} and actor "root"`, async () => {
      await create('cm2');
      const before = snapshot(sandbox);
      const r = await call('index_dispatch', { action: 'patch', id: 'cm2', op: 'append', text: ' more', opId: clientOpId, actor: ACTOR });
      expect(r.changed, JSON.stringify(r)).toBe(true);
      expectServerOwnedCapture('cm2', clientOpId, before);
    });
  }

  it('with the flag off, the same calls write no file under .revisions/ (§8.3)', async () => {
    setFlag(false);
    await create('cm5');
    await call('index_patch', { id: 'cm5', op: 'append', text: ' one', opId: TRAVERSAL, actor: ACTOR });
    const r = await call('index_dispatch', { action: 'patch', id: 'cm5', op: 'append', text: ' two', opId: VALID_LOOKING, actor: ACTOR });
    expect(r.changed, JSON.stringify(r)).toBe(true);
    // CAS stays on with the flag off, so its lock directory may exist; it holds no file.
    const files = [...snapshot(sandbox).keys()].filter(p => p.includes('/.revisions/'));
    expect(files).toEqual([]);
  });

  it('a direct tools/call index_patch refuses opId and actor at its schema (additionalProperties: false)', () => {
    expect(validateParams('index_patch', { id: 'cm1', op: 'append', text: ' more', opId: TRAVERSAL }).ok).toBe(false);
    expect(validateParams('index_patch', { id: 'cm1', op: 'append', text: ' more', actor: ACTOR }).ok).toBe(false);
    expect(validateParams('index_patch', { id: 'cm1', op: 'append', text: ' more' }).ok, 'control: the same call without them is valid').toBe(true);
  });

  // ── dashboard PUT /api/instructions/:name ──────────────────────────────
  describe('dashboard PUT', () => {
    const put = useDashboard();

    for (const clientOpId of [TRAVERSAL, VALID_LOOKING]) {
      it(`ignores opId ${JSON.stringify(clientOpId)} and actor "root" in the request body`, async () => {
        await create('cm3');
        const before = snapshot(sandbox);
        const r = await put('cm3', { content: { body: 'edited in the dashboard' }, opId: clientOpId, actor: ACTOR });
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        expectServerOwnedCapture('cm3', clientOpId, before);
      });
    }

    it('opId and actor inside content never reach the revision record', async () => {
      await create('cm4');
      const before = snapshot(sandbox);
      const r = await put('cm4', { content: { body: 'edited in the dashboard', opId: TRAVERSAL, actor: ACTOR } });
      expect(r.status, JSON.stringify(r.body)).toBe(400);
      expect(written(before, snapshot(sandbox)), 'a refused PUT writes nothing').toEqual([]);
    });
  });

  // ── SQLite backend: the same rows, read back from the catalog DB ─────────
  describe('SQLite backend', () => {
    const DB_DIR = 'db';
    const sqlite = () => {
      const s = getCatalogSqliteStore(dir, { open: false });
      if (!s) throw new Error('the SQLite catalog store is not open: the write did not run on the SQLite backend');
      return s;
    };
    const sqliteHistory = (id: string): RevisionSummary[] => sqlite().revisions().list(id).items;

    beforeEach(() => {
      fs.mkdirSync(path.join(sandbox, DB_DIR));
      process.env.INDEX_SERVER_STORAGE_BACKEND = 'sqlite';
      process.env.INDEX_SERVER_SQLITE_PATH = path.join(sandbox, DB_DIR, 'index.db');
      reloadRuntimeConfig();
      invalidate();
    });

    // Close every handle on the DB before the outer afterEach removes the sandbox (Windows holds open files).
    afterEach(() => {
      _resetIndexContextProcessLatches();
      closeStoreHandles();
      closeUsagePersistence();
      process.env.INDEX_SERVER_STORAGE_BACKEND = 'json'; // 1.50: unset now means the new-install default
      delete process.env.INDEX_SERVER_SQLITE_PATH;
      reloadRuntimeConfig();
    });

    /** As expectServerOwnedCapture, with the revision read from SQLite and no JSON revision tree at all. */
    function expectSqliteServerOwnedCapture(id: string, clientOpId: string, before: Map<string, string>): void {
      const items = sqliteHistory(id);
      expect(items, `SQLite history of ${id}`).toHaveLength(1);
      const rec = sqlite().revisions().get(id, items[0].revision);
      expect(rec, 'the revision record is readable').not.toBeNull();
      expect(rec!.opId, 'opId is server-minted').toMatch(UUID);
      expect(rec!.opId).not.toBe(clientOpId);
      expect(rec!.actor, '§11.4: actor is never caller-supplied').toBeNull();
      expect(history(id), 'the capture went to the JSON revision store instead').toEqual([]);

      const changed = written(before, snapshot(sandbox));
      const catalog = posix(path.relative(sandbox, dir));
      expect(changed.filter(p => p.includes('/.revisions/')), `written: ${JSON.stringify(changed)}`).toEqual([]);
      expect(changed.filter(p => !p.startsWith(`${DB_DIR}/`) && !p.startsWith(`${catalog}/`)), 'a file was written outside the catalog and its DB').toEqual([]);
      for (const p of changed.filter(c => !c.startsWith(`${DB_DIR}/`))) {
        const text = snapshot(sandbox).get(p)!;
        expect(text.includes(clientOpId), `${p} carries the client opId`).toBe(false);
        expect(text.includes(`"${ACTOR}"`), `${p} carries the client actor`).toBe(false);
      }
    }

    for (const clientOpId of [TRAVERSAL, VALID_LOOKING]) {
      it(`index_patch ignores opId ${JSON.stringify(clientOpId)} and actor "root" in its params`, async () => {
        await create('sq1', sqliteHistory);
        const before = snapshot(sandbox);
        const r = await call('index_patch', { id: 'sq1', op: 'append', text: ' more', opId: clientOpId, actor: ACTOR });
        expect(r.changed, JSON.stringify(r)).toBe(true);
        expectSqliteServerOwnedCapture('sq1', clientOpId, before);
      });
    }

    describe('dashboard PUT', () => {
      const put = useDashboard();

      for (const clientOpId of [TRAVERSAL, VALID_LOOKING]) {
        it(`ignores opId ${JSON.stringify(clientOpId)} and actor "root" in the request body`, async () => {
          await create('sq2', sqliteHistory);
          const before = snapshot(sandbox);
          const r = await put('sq2', { content: { body: 'edited in the dashboard' }, opId: clientOpId, actor: ACTOR });
          expect(r.status, JSON.stringify(r.body)).toBe(200);
          expectSqliteServerOwnedCapture('sq2', clientOpId, before);
        });
      }
    });
  });
});
