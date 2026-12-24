/**
 * #867 round 3: the same entry has the same shape on both backends.
 *
 * SQLite returned eight unset fields as `null` (rationale, deprecatedBy,
 * supersedes, archivedAt, workspaceId, userId, createdByAgent,
 * sourceWorkspace) where the JSON backend leaves them out. An agent that sent
 * such an entry back was refused by index_add and index_dispatch add
 * ("expected string, received null") and index_import reported imported: 0.
 *
 * Each backend gets one entry with only the basic fields. It is read through
 * every read action, the results are compared field by field across the two
 * backends, and each result is sent back through add and import.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { SERVER_MANAGED_KEYS } from '../../../schemas/instructionSchema';

/** Read-only fields of an archived read (index_restore manages them). */
const ARCHIVE_ONLY = new Set(['archived', 'archivedBy', 'archiveReason', 'archiveSource', 'restoreEligible', 'archivedAt']);

type Handler = (params: unknown) => unknown;
let getHandler: (name: string) => Handler | undefined;
let reloadRuntimeConfig: () => unknown;
let invalidate: () => void;
let closeStoreHandles: () => void;
let resetLatches: () => void;

const ENV_KEYS = ['INDEX_SERVER_STATE_ROOT', 'INDEX_SERVER_DIR', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH', 'INDEX_SERVER_MUTATION', 'INDEX_SERVER_BOOTSTRAP_AUTOCONFIRM'] as const;
const priorEnv: Record<string, string | undefined> = {};
let root = '';
/** Server-managed or time-dependent: differ between two separate adds by design. */
const VOLATILE = new Set(['createdAt', 'updatedAt', 'firstSeenTs', 'lastUsedAt', 'lastRetrievedAt', 'lastAppliedAt', 'usageCount', 'retrievedCount', 'appliedCount', 'archivedAt', 'loadedAt',
  // stamped at write time from the clock: differ between the two adds
  'changeLog', 'lastReviewedAt', 'nextReviewDue']);
const BASIC = { id: 'shape-probe', title: 'Shape probe', body: 'An entry with only the basic fields.', priority: 50, audience: 'all', requirement: 'recommended', categories: ['probe'] };

function useBackend(backend: 'json' | 'sqlite'): void {
  closeStoreHandles();
  process.env.INDEX_SERVER_STORAGE_BACKEND = backend;
  process.env.INDEX_SERVER_DIR = path.join(root, backend, 'instructions');
  process.env.INDEX_SERVER_SQLITE_PATH = path.join(root, backend, 'index.db');
  fs.mkdirSync(process.env.INDEX_SERVER_DIR, { recursive: true });
  reloadRuntimeConfig();
  resetLatches();
  invalidate();
}
const call = async (tool: string, args: unknown): Promise<Record<string, unknown>> => {
  // What a client receives: the wire form (a key whose value is undefined is not sent).
  const out = JSON.parse(JSON.stringify(await Promise.resolve(getHandler(tool)!(args)) ?? null)) as Record<string, unknown>;
  return (out && typeof out === 'object' && 'result' in out && Object.keys(out).length <= 3 ? out.result : out) as Record<string, unknown>;
};
const nullKeys = (e: Record<string, unknown>) => Object.entries(e).filter(([, v]) => v === null).map(([k]) => k);
const stable = (e: Record<string, unknown>) => Object.fromEntries(Object.entries(e).filter(([k]) => !VOLATILE.has(k)));

/** Every read the catalog offers for one entry, active then archived. */
async function readEverywhere(): Promise<Record<string, Record<string, unknown>>> {
  const reads: Record<string, Record<string, unknown>> = {};
  const g = await call('index_dispatch', { action: 'get', id: BASIC.id });
  reads.get = g.item as Record<string, unknown>;
  const l = await call('index_dispatch', { action: 'list' });
  reads.list = (l.items as Array<Record<string, unknown>>).find(i => i.id === BASIC.id)!;
  const x = await call('index_dispatch', { action: 'export', ids: [BASIC.id] });
  reads.export = (x.items as Array<Record<string, unknown>>).find(i => i.id === BASIC.id)!;
  await call('index_dispatch', { action: 'archive', ids: [BASIC.id] });
  const ga = await call('index_dispatch', { action: 'getArchived', id: BASIC.id });
  reads.getArchived = (ga.item ?? ga.entry) as Record<string, unknown>;
  const la = await call('index_dispatch', { action: 'listArchived' });
  reads.listArchived = ((la.items ?? la.entries) as Array<Record<string, unknown>>).find(i => i.id === BASIC.id)!;
  await call('index_dispatch', { action: 'restore', ids: [BASIC.id] });
  return reads;
}

const results: Record<'json' | 'sqlite', Record<string, Record<string, unknown>>> = { json: {}, sqlite: {} };

beforeAll(async () => {
  for (const k of ENV_KEYS) priorEnv[k] = process.env[k];
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'idx-867-shape-'));
  process.env.INDEX_SERVER_STATE_ROOT = path.join(root, 'state');
  process.env.INDEX_SERVER_MUTATION = '1';
  process.env.INDEX_SERVER_BOOTSTRAP_AUTOCONFIRM = '1';
  // @ts-expect-error dynamic side-effect import — registers every handler
  await import('../../../services/toolHandlers');
  ({ getHandler } = await import('../../../server/registry.js') as unknown as { getHandler: typeof getHandler });
  ({ reloadRuntimeConfig } = await import('../../../config/runtimeConfig.js'));
  ({ invalidate, _resetIndexContextProcessLatches: resetLatches } = await import('../../../services/indexContext.js'));
  ({ closeStoreHandles } = await import('../../../services/storage/storeHandles.js'));
  const { forceBootstrapConfirmForTests } = await import('../../../services/bootstrapGating.js');
  for (const backend of ['json', 'sqlite'] as const) {
    useBackend(backend);
    forceBootstrapConfirmForTests('shape spec');
    const added = await call('index_add', { entry: BASIC, lax: true });
    expect(added.success, JSON.stringify(added)).toBe(true);
    results[backend] = await readEverywhere();
  }
}, 60_000);

afterAll(() => {
  closeStoreHandles();
  for (const k of ENV_KEYS) { if (priorEnv[k] === undefined) delete process.env[k]; else process.env[k] = priorEnv[k]; }
  reloadRuntimeConfig();
  invalidate();
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows */ }
});

describe('#867: one entry, one shape, on both backends', () => {
  for (const action of ['get', 'list', 'export', 'getArchived', 'listArchived']) {
    it(`${action}: SQLite returns no null field, and the same fields as JSON`, () => {
      const j = results.json[action], s = results.sqlite[action];
      expect(j, `json ${action} found no entry`).toBeTruthy();
      expect(s, `sqlite ${action} found no entry`).toBeTruthy();
      expect(nullKeys(s), `sqlite ${action} returns null fields`).toEqual([]);
      expect(nullKeys(j), `json ${action} returns null fields`).toEqual([]);
      const onlyS = Object.keys(stable(s)).filter(k => !(k in j)).map(k => `${k}=${JSON.stringify(s[k])}`), onlyJ = Object.keys(stable(j)).filter(k => !(k in s)).map(k => `${k}=${JSON.stringify(j[k])}`);
      expect({ onlySqlite: onlyS, onlyJson: onlyJ }, `${action}: the two backends return different fields`).toEqual({ onlySqlite: [], onlyJson: [] });
      for (const k of Object.keys(stable(j))) expect(s[k], `${action}.${k} differs between the backends`).toEqual(j[k]);
    });
  }

  for (const backend of ['json', 'sqlite'] as const) {
    it(`${backend}: every read can be sent back through index_add, index_dispatch add and index_import`, async () => {
      useBackend(backend);
      // list and listArchived are summaries (no body, or bodyPreview), not entries to send back
      for (const [action, entry] of Object.entries(results[backend]).filter(([a]) => a !== 'list' && a !== 'listArchived')) {
        const back = { ...entry, id: `${BASIC.id}-${action}`.toLowerCase() };
        // An agent sends back what it may edit: the add tools refuse server-managed fields on both backends.
        const editable = Object.fromEntries(Object.entries(back).filter(([k]) => !SERVER_MANAGED_KEYS.has(k) && !ARCHIVE_ONLY.has(k)));
        const a = await call('index_add', { entry: editable, overwrite: true, lax: true });
        expect(a.success, `index_add refused the ${action} result: ${JSON.stringify(a.validationErrors ?? a).slice(0, 600)}`).toBe(true);
        const d = await call('index_dispatch', { action: 'add', entry: { ...editable, id: `${back.id}-d` }, overwrite: true, lax: true });
        expect(d.success, `index_dispatch add refused the ${action} result: ${JSON.stringify(d).slice(0, 300)}`).toBe(true);
        // index_import takes server-managed fields too; `archived: true` only marks an archived read (refused on both backends alike).
        const { archived: _archived, ...importable } = back as Record<string, unknown>;
        const im = await call('index_import', { entries: [{ ...importable, id: `${back.id}-i` }], mode: 'overwrite' });
        expect(im.imported, `index_import refused the ${action} result: ${JSON.stringify(im).slice(0, 300)}`).toBe(1);
      }
    });
  }
});
