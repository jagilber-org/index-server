/**
 * Caller ids never address a file outside the catalog (security; found by Tank
 * on #811, predates #668). On f08d17dc, `remove {ids:["../outside"], mode:"purge"}`
 * unlinked `<dir>/../outside.json` and reported `removed: 1` on both backends.
 *
 * Every handler that turns a caller's id into a path refuses an id that fails
 * the S6 check (§6.1 regex + containment) with `invalid_params`, before any
 * file is touched, without echoing the id or a path. Under that, the store's
 * own path builders refuse an id that is not one path segment (the backstop
 * for internal callers).
 *
 * Every row runs on BOTH backends through index_dispatch, the agent's surface
 * (Q-8). A sentinel is planted wherever an unchecked path would land, and the
 * whole sandbox outside the catalog is compared byte for byte after each call.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import Ajv from 'ajv';
import { getHandler } from '../../../server/registry.js';
import { getToolRegistry } from '../../../services/toolRegistry.js';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig.js';
import { forceBootstrapConfirmForTests } from '../../../services/bootstrapGating.js';
import { invalidate, ensureLoaded, touchIndexVersion, removeEntry, _resetIndexContextProcessLatches } from '../../../services/indexContext.js';
import { closeUsagePersistence } from '../../../services/usagePersistence.js';
import { resetAuditLogCache } from '../../../services/auditLog.js';
import { JsonFileStore } from '../../../services/storage/jsonFileStore.js';
import { closeStoreHandles } from '../../../services/storage/storeHandles.js';
import { readHighWater } from '../../../services/storage/jsonCasWrite.js';

type Rec = Record<string, unknown>;

const ENV_KEYS = ['INDEX_SERVER_DIR', 'INDEX_SERVER_MUTATION', 'INDEX_SERVER_AUTO_SEED', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH',
  'INDEX_SERVER_AUDIT_LOG', 'INDEX_SERVER_BACKUPS_DIR', 'INDEX_SERVER_MAX_BULK_DELETE', 'INDEX_SERVER_FEATURES', 'INDEX_SERVER_USAGE_SNAPSHOT_PATH'];
// Under the repo's tmp/ (as the S5-S7 specs): fewer Windows EPERM renames than %TEMP%.
const TMP = path.join(process.cwd(), 'tmp');
const LEGIT = 'legit-id';

const saved: Record<string, string | undefined> = {};
let sandbox = '';
/** sandbox/a/b: the catalog's parent, so `../` and `../../` stay inside the sandbox. */
let home = '';
let dir = '';

/**
 * Traversal and malformed ids. `abs` is filled per test (an absolute path in the sandbox).
 * `..\\outside` escapes on Windows only; `legit-id.` and `legit-id ` alias `legit-id` in
 * Windows names that carry no suffix (`_hwm/<id>`). All must be refused on every OS.
 */
function badIds(): string[] {
  return ['../outside', '../../outside', '..\\outside', 'x/../../outside', path.join(sandbox, 'abs-target'),
    '%2e%2e%2foutside', '%2e%2e/outside', '../outside\u0000', 'ok\u0000id', `${LEGIT}.`, `${LEGIT} `];
}

async function call(tool: string, params: Rec): Promise<Rec> {
  const h = getHandler(tool);
  if (!h) throw new Error(`${tool} handler is not registered`);
  return await h(params) as Rec;
}

const dispatch = (action: string, params: Rec = {}): Promise<Rec> => call('index_dispatch', { action, ...params });

function refresh(): void { touchIndexVersion(); invalidate(); ensureLoaded(); }

async function create(id: string): Promise<void> {
  const r = await call('index_add', { entry: { id, title: `T:${id}`, body: `body of ${id}`, priority: 50, audience: 'all', requirement: 'optional', categories: ['general'] }, lax: true });
  expect(r.error, `fixture: add ${id}: ${JSON.stringify(r)}`).toBeUndefined();
  refresh();
}

/** Where an unchecked `<base>/<id>.json` lands, if outside the catalog; NUL ids have no path. */
function escapeTargets(id: string): string[] {
  if (id.includes('\u0000')) return [];
  const out: string[] = [];
  for (const base of [dir, path.join(dir, '.archive')]) {
    const t = path.resolve(base, `${id}.json`);
    if (!t.startsWith(dir + path.sep)) out.push(t);
  }
  return out;
}

/** Plant a parseable instruction carrying `id` at every escape target, so an unchecked read would serve it. */
function plantSentinels(): void {
  for (const id of badIds()) {
    for (const t of escapeTargets(id)) {
      fs.mkdirSync(path.dirname(t), { recursive: true });
      fs.writeFileSync(t, JSON.stringify({ id, title: 'SENTINEL', body: 'SENTINEL-OUTSIDE-BODY', priority: 50, audience: 'all', requirement: 'optional', categories: ['general'] }));
    }
  }
  fs.writeFileSync(path.join(home, 'keep.txt'), 'keep');
}

/** Every file in the sandbox outside the catalog, the DB, the audit log and backups: relative path -> content. */
function outside(): Map<string, string> {
  const skip = new Set([dir, path.join(home, 'db'), path.join(home, 'backups'), path.join(home, 'audit.jsonl')]);
  const out = new Map<string, string>();
  const walk = (d: string): void => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name);
      if (skip.has(full)) continue;
      if (ent.isDirectory()) walk(full); else out.set(path.relative(sandbox, full), fs.readFileSync(full, 'utf8'));
    }
  };
  walk(sandbox);
  return out;
}

/** The refusal contract: invalid_params, and neither the id nor a path in the response. */
function expectRefused(r: Rec, what: string, id: string): void {
  expect(r.error, `${what}: ${JSON.stringify(r)}`).toBe('invalid_params');
  const text = JSON.stringify(r);
  expect(text, `${what}: the refusal names the sandbox`).not.toContain(path.basename(sandbox));
  expect(text, `${what}: the refusal echoes the id`).not.toContain(JSON.stringify(id).slice(1, -1));
  expect(text, `${what}: the refusal leaks the sentinel`).not.toContain('SENTINEL');
}

interface Backend { name: 'json' | 'sqlite'; enter(): void; leave(): void }

const BACKENDS: Backend[] = [
  { name: 'json', enter: () => {}, leave: () => {} },
  {
    name: 'sqlite',
    enter: () => {
      fs.mkdirSync(path.join(home, 'db'));
      process.env.INDEX_SERVER_STORAGE_BACKEND = 'sqlite';
      process.env.INDEX_SERVER_SQLITE_PATH = path.join(home, 'db', 'index.db');
      reloadRuntimeConfig();
      invalidate();
    },
    leave: () => {
      _resetIndexContextProcessLatches();
      closeStoreHandles();
      closeUsagePersistence();
      process.env.INDEX_SERVER_STORAGE_BACKEND = 'json'; // 1.50: unset now means the new-install default
      delete process.env.INDEX_SERVER_SQLITE_PATH;
      reloadRuntimeConfig();
    },
  },
];

/** Each id-taking mutation path, as the agent calls it. */
const MUTATIONS: Array<[string, (id: string) => [string, Rec]]> = [
  ['remove mode purge', id => ['remove', { ids: [id], mode: 'purge' }]],
  ['remove purge:true', id => ['remove', { ids: [id], purge: true }]],
  ['remove default mode', id => ['remove', { ids: [id] }]],
  ['remove mode archive', id => ['remove', { ids: [id], mode: 'archive' }]],
  ['archive', id => ['archive', { ids: [id] }]],
  ['restore reject', id => ['restore', { ids: [id] }]],
  ['restore overwrite', id => ['restore', { ids: [id], restoreMode: 'overwrite' }]],
  ['purgeArchive', id => ['purgeArchive', { ids: [id] }]],
  ['groom purgeArchive', id => ['groom', { ids: [id], mode: { purgeArchive: true } }]],
];

/** Each id-taking read that probes the filesystem. */
const READS: Array<[string, (id: string) => [string, Rec]]> = [
  ['remove dryRun purge', id => ['remove', { ids: [id], mode: 'purge', dryRun: true }]],
  ['remove dryRun archive', id => ['remove', { ids: [id], mode: 'archive', dryRun: true }]],
  ['purgeArchive dryRun', id => ['purgeArchive', { ids: [id], dryRun: true }]],
  ['getArchived', id => ['getArchived', { id }]],
  ['get onlyArchived', id => ['get', { id, onlyArchived: true }]],
  ['get includeArchived', id => ['get', { id, includeArchived: true }]],
  ['inspect', id => ['inspect', { id }]],
];

/** Each refusing tool that publishes an outputSchema, called directly (its own contract, not index_dispatch's). */
const PUBLISHED_REFUSALS: Array<[string, (ids: string[]) => Rec]> = [
  ['index_remove', ids => ({ ids, mode: 'purge' })],
  ['index_groom', ids => ({ ids, mode: { purgeArchive: true } })],
];

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.INDEX_SERVER_AUTO_SEED = '0';
  await import('../../../services/handlers.instructions.js');
  await import('../../../services/instructions.dispatcher.js');
  await import('../../../services/handlers.usage.js');
  forceBootstrapConfirmForTests('id-path-safety');
});

afterAll(() => {
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  reloadRuntimeConfig();
  resetAuditLogCache();
  invalidate();
});

for (const b of BACKENDS) {
  describe(`caller ids never address a file outside the catalog (${b.name})`, () => {
    beforeEach(() => {
      fs.mkdirSync(TMP, { recursive: true });
      sandbox = fs.mkdtempSync(path.join(TMP, `idpath-${b.name}-`));
      home = path.join(sandbox, 'a', 'b');
      dir = path.join(home, 'catalog');
      fs.mkdirSync(dir, { recursive: true });
      process.env.INDEX_SERVER_DIR = dir;
      process.env.INDEX_SERVER_MUTATION = '1';
      process.env.INDEX_SERVER_AUDIT_LOG = path.join(home, 'audit.jsonl');
      process.env.INDEX_SERVER_BACKUPS_DIR = path.join(home, 'backups');
      delete process.env.INDEX_SERVER_MAX_BULK_DELETE;
      reloadRuntimeConfig();
      resetAuditLogCache();
      b.enter();
      invalidate();
    });

    afterEach(() => {
      invalidate();
      b.leave();
      resetAuditLogCache();
      try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ }
    });

    it('fixture: every traversal id has a planted sentinel where an unchecked path escapes', () => {
      plantSentinels();
      for (const id of ['../outside', '../../outside', 'x/../../outside', path.join(sandbox, 'abs-target')]) {
        expect(escapeTargets(id).length, `${JSON.stringify(id)} escapes nowhere`).toBeGreaterThan(0);
        for (const t of escapeTargets(id)) expect(fs.existsSync(t), `sentinel for ${JSON.stringify(id)}`).toBe(true);
      }
    });

    for (const [name, build] of MUTATIONS) {
      it(`${name}: a traversal id is invalid_params and nothing outside the catalog changes`, async () => {
        await create(LEGIT);
        plantSentinels();
        const before = outside();
        for (const id of badIds()) {
          const [action, params] = build(id);
          const r = await dispatch(action, params);
          refresh();
          expectRefused(r, `${name} ${JSON.stringify(id)}`, id);
          expect(outside(), `${name} ${JSON.stringify(id)} changed a file outside the catalog`).toEqual(before);
        }
        expect((await dispatch('get', { id: LEGIT })).item, `${name}: the legit entry was touched`).toBeTruthy();
      });
    }

    for (const [name, build] of READS) {
      it(`${name}: a traversal id is invalid_params and serves nothing from outside the catalog`, async () => {
        await create(LEGIT);
        plantSentinels();
        const before = outside();
        for (const id of badIds()) {
          const [action, params] = build(id);
          expectRefused(await dispatch(action, params), `${name} ${JSON.stringify(id)}`, id);
        }
        expect(outside(), `${name}: a read changed a file outside the catalog`).toEqual(before);
      });
    }

    it('a batch with one traversal id is refused whole: the valid id is kept, and the bad one is named by position only', async () => {
      await create(LEGIT);
      plantSentinels();
      const before = outside();
      const r = await dispatch('remove', { ids: [LEGIT, '../outside'], mode: 'purge' });
      refresh();
      expectRefused(r, 'mixed batch', '../outside');
      expect(r.invalidIndexes).toEqual([1]);
      expect((await dispatch('get', { id: LEGIT })).item, 'the valid id in a refused batch was removed').toBeTruthy();
      expect(outside()).toEqual(before);
    });

    // Follow-up of a finding on #828: a tool that publishes a closed outputSchema
    // must declare the refusal too, or a correct refusal breaks its own contract.
    for (const [tool, params] of PUBLISHED_REFUSALS) {
      it(`${tool}: the invalid_params refusal satisfies the tool's published outputSchema`, async () => {
        await create(LEGIT);
        const r = await call(tool, params([LEGIT, '../outside']));
        expectRefused(r, tool, '../outside');
        expect(r.invalidIndexes).toEqual([1]);
        const outputSchema = getToolRegistry({ tier: 'admin' }).find(t => t.name === tool)?.outputSchema;
        expect(outputSchema, `${tool} publishes no outputSchema`).toBeDefined();
        const validate = new Ajv({ strict: false }).compile(outputSchema as object);
        expect(validate(r), `${tool} broke its published outputSchema: ${JSON.stringify(validate.errors)}`).toBe(true);
        expect(validate({ ...r, undeclared: true }), `${tool}: the refusal branch accepts an undeclared field`).toBe(false);
      });
    }

    it('legit ids, Windows reserved names included (§6.1), still add, archive, restore and purge', async () => {
      for (const id of ['con', 'nul', 'aux', 'lpt1', 'a', 'x_y-z1']) {
        await create(id);
        expect((await dispatch('inspect', { id })).error, `inspect ${id}`).toBeUndefined();
        const a = await dispatch('archive', { ids: [id] }); refresh();
        expect(a.archivedIds, `archive ${id}: ${JSON.stringify(a)}`).toEqual([id]);
        expect(((await dispatch('getArchived', { id })).item as Rec | undefined)?.id, `getArchived ${id}`).toBe(id);
        expect(((await dispatch('get', { id, includeArchived: true })).item as Rec | undefined)?.id, `get includeArchived ${id}`).toBe(id);
        const rs = await dispatch('restore', { ids: [id] }); refresh();
        expect(rs.restoredIds, `restore ${id}: ${JSON.stringify(rs)}`).toEqual([id]);
        const rm = await dispatch('remove', { ids: [id], mode: 'purge' }); refresh();
        expect(rm.removedIds, `remove ${id}: ${JSON.stringify(rm)}`).toEqual([id]);
        await create(id);
        await dispatch('archive', { ids: [id] }); refresh();
        const pa = await dispatch('purgeArchive', { ids: [id] }); refresh();
        expect(pa.purgedIds, `purgeArchive ${id}: ${JSON.stringify(pa)}`).toEqual([id]);
      }
    });

    it('usage_track: a traversal id never materializes a file from outside the catalog', async () => {
      // usage on, snapshot under backups/ (outside() skips it)
      process.env.INDEX_SERVER_FEATURES = 'usage';
      process.env.INDEX_SERVER_USAGE_SNAPSHOT_PATH = path.join(home, 'backups', 'usage.json');
      reloadRuntimeConfig();
      plantSentinels();
      const before = outside();
      for (const id of badIds()) {
        const r = await call('usage_track', { id, action: 'retrieved' });
        expect(r.notFound, `usage_track ${JSON.stringify(id)}: ${JSON.stringify(r)}`).toBe(true);
        expect(JSON.stringify(r)).not.toContain('SENTINEL');
      }
      expect(outside()).toEqual(before);
    });

    it('readHighWater never reads a mark from outside the catalog', () => {
      fs.writeFileSync(path.join(home, 'hwm-outside'), '99');
      // <dir>/.revisions/_hwm/../../../hwm-outside == <home>/hwm-outside
      expect(readHighWater(dir, '../../../hwm-outside')).toBe(0);
    });

    // The backstop: internal callers (repair, the dashboard, S7) reach the store without the handler check.
    it('removeEntry refuses an id that is not one path segment, and the file it would unlink survives', () => {
      plantSentinels();
      const before = outside();
      for (const id of ['../outside', '../../outside', path.join(sandbox, 'abs-target'), '..', 'ok\u0000id']) {
        expect(() => removeEntry(id), `removeEntry ${JSON.stringify(id)}`).toThrow(/single path segment/);
      }
      expect(outside()).toEqual(before);
    });

    it('removeEntry still retires a pre-migration id that fails the regex but is one path segment (repair)', () => {
      const legacy = 'Legacy File';
      fs.writeFileSync(path.join(dir, `${legacy}.json`), '{}');
      expect(() => removeEntry(legacy)).not.toThrow();
      expect(fs.existsSync(path.join(dir, `${legacy}.json`))).toBe(false);
    });

    if (b.name === 'json') {
      it('the JSON store refuses a traversal id on every path it builds, before touching a file', () => {
        plantSentinels();
        const before = outside();
        const store = new JsonFileStore(dir);
        for (const id of ['../outside', '../../outside', '../../../outside', path.join(sandbox, 'abs-target')]) {
          const ops: Array<[string, () => unknown]> = [
            ['getArchived', () => store.getArchived(id)],
            ['remove', () => store.remove(id)],
            ['archive', () => store.archive(id)],
            ['restore', () => store.restore(id, 'overwrite')],
            ['purge', () => store.purge(id)],
            ['raiseHighWater', () => store.raiseHighWater(id, 7)],
          ];
          for (const [op, fn] of ops) expect(fn, `${op} ${JSON.stringify(id)}`).toThrow(/single path segment/);
        }
        expect(outside(), 'the JSON store wrote or deleted outside the catalog').toEqual(before);
      });
    }
  });
}
