/**
 * A body change re-derives the semanticSummary unless the caller supplies one
 * (Morpheus ruling on the #806 finding; see #668, precondition for S7/S10).
 *
 * The defect: index_add with overwrite:true starts from a copy of the existing
 * record (instructions.add.ts `base = { ...existing }`) and index_patch body ops
 * do the same (instructions.bodyPatch.ts `{ ...existing, body: nextBody }`), so
 * a summary derived from the OLD body survives the edit. That falsifies design
 * §11.1 ("an edit that deletes a passage removes that text from the live
 * catalog") and defeats the §11.2 secret-purge control: purgeAll erases the
 * history but the live summary still carries the text, and keyword search
 * (summary field, SQLite FTS5 semantic_summary column) still finds it.
 *
 * Rows, each on the JSON and the SQLite backend:
 *  1. index_add overwrite, new body, no summary: the old-only token is gone
 *     from the summary, which equals the derivation of the new body.
 *  2. index_patch body edit (splice deleting the passage): as row 1.
 *  3. index_patch op "replace" on the passage: as row 1.
 *  4. a body change WITH a caller summary keeps the caller's summary.
 *  5. a metadata-only change keeps the summary (a curated one, so a fix that
 *     re-derives whenever no summary is sent goes red).
 *  6. a no-op write keeps the summary, writes nothing and captures no revision.
 *  7. keyword search (and FTS5 on SQLite) no longer hits on the old-only token.
 *  8. a summary that does not match the old body (hand-written, or derived from
 *     an earlier body) is re-derived too, in both handlers (Morpheus Q1 ruling:
 *     no isCuratedSummary guard; it cannot tell the two apart, so entries the
 *     defect already left stale would never heal).
 *
 * The summary is read twice: as persisted (entry file / SQLite row, which is
 * what purge has to reach) and as served by the reloaded index.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { getHandler } from '../../../server/registry.js';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig.js';
import { forceBootstrapConfirmForTests } from '../../../services/bootstrapGating.js';
import { invalidate, ensureLoaded, touchIndexVersion, _resetIndexContextProcessLatches } from '../../../services/indexContext.js';
import { closeUsagePersistence } from '../../../services/usagePersistence.js';
import { deriveSemanticSummary } from '../../../services/classificationService.js';
import { isCuratedSummary } from '../../../services/promoteMerge.js';
import { JsonRevisionStore } from '../../../services/storage/jsonRevisionStore.js';
import { closeStoreHandles, getCatalogSqliteStore } from '../../../services/storage/storeHandles.js';
import type { InstructionEntry } from '../../../models/instruction.js';
import type { RevisionSummary } from '../../../services/storage/revisionTypes.js';

type Rec = Record<string, unknown>;

const FLAG = 'INDEX_SERVER_REVISION_HISTORY_ENABLED';
const ENV_KEYS = [FLAG, 'INDEX_SERVER_DIR', 'INDEX_SERVER_MUTATION', 'INDEX_SERVER_AUTO_SEED', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH'];
// Under the repo's tmp/ (as the S5 specs): fewer Windows EPERM renames than %TEMP%.
const TMP = path.join(process.cwd(), 'tmp');

/** Appears only in the passage the edits remove; never in a title, id, category or the new text. */
const TOKEN = 'qzvoldonly';
const OLD_LINE = `Rotate the ${TOKEN} credential every night before the backup window.`;
const NEW_LINE = 'Rotate credentials through the vault every night.';
const KEEP_LINE = 'Keep the rotation log in the ops channel.';
const OLD_BODY = `${OLD_LINE}\n${KEEP_LINE}`;
const NEW_BODY = `${NEW_LINE}\n${KEEP_LINE}`;
const CURATED = 'Hand-written summary about nightly credential rotation.';
const CALLER_V2 = 'Caller summary sent with the new body.';
/** Row 8: quotes the removed passage but is not the old body's derivation, as a hand-written or stale summary is. */
const UNDERIVED = `Nightly ${TOKEN} credential rotation.`;

const saved: Record<string, string | undefined> = {};
let sandbox = '';
let dir = '';

function setFlag(on: boolean): void { process.env[FLAG] = on ? '1' : '0'; reloadRuntimeConfig(); }

async function call(tool: string, params: Rec): Promise<Rec> {
  const h = getHandler(tool);
  if (!h) throw new Error(`${tool} handler is not registered`);
  return await h(params) as Rec;
}

function refresh(): void { touchIndexVersion(); invalidate(); ensureLoaded(); }

interface Backend {
  name: string;
  /** The record as persisted: the entry file on JSON, the instructions row on SQLite. */
  persisted(id: string): InstructionEntry;
  history(id: string): RevisionSummary[];
  /** Ids whose FTS5 row matches the token; undefined where the backend has no FTS. */
  ftsIds?(token: string): string[];
}

const jsonBackend: Backend = {
  name: 'json',
  persisted: (id) => JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf8')) as InstructionEntry,
  history: (id) => new JsonRevisionStore(dir).list(id).items,
};

function sqlite() {
  const s = getCatalogSqliteStore(dir, { open: false });
  if (!s) throw new Error('the SQLite catalog store is not open: the write did not run on the SQLite backend');
  return s;
}

const sqliteBackend: Backend = {
  name: 'sqlite',
  persisted: (id) => {
    const e = sqlite().get(id);
    if (!e) throw new Error(`${id} is not in the SQLite catalog`);
    return e;
  },
  history: (id) => sqlite().revisions().list(id).items,
  ftsIds: (token) => sqlite().ftsMatchIds(`"${token}"`),
};

function served(id: string): InstructionEntry {
  invalidate();
  const e = ensureLoaded().byId.get(id);
  if (!e) throw new Error(`${id} is not in the loaded index`);
  return e;
}

async function create(b: Backend, id: string, semanticSummary?: string): Promise<void> {
  const entry: Rec = { id, title: `Stale summary ${id}`, body: OLD_BODY, priority: 50, audience: 'all', requirement: 'optional', categories: ['general'] };
  if (semanticSummary !== undefined) entry.semanticSummary = semanticSummary;
  const res = await call('index_add', { entry, lax: true });
  expect(res.error, JSON.stringify(res)).toBeUndefined();
  refresh();
  // Precondition: the setup is the state the defect needs, or the row is hollow.
  const want = semanticSummary ?? OLD_LINE;
  expect(b.persisted(id).semanticSummary, 'setup: persisted summary').toBe(want);
  expect(served(id).semanticSummary, 'setup: served summary').toBe(want);
  expect(b.history(id), 'a create captures nothing').toEqual([]);
}

async function overwrite(id: string, body: string, extra: Rec = {}): Promise<Rec> {
  const res = await call('index_add', {
    entry: { id, title: `Stale summary ${id}`, body, priority: 50, audience: 'all', requirement: 'optional', categories: ['general'], ...extra },
    overwrite: true, lax: true,
  });
  expect(res.error, JSON.stringify(res)).toBeUndefined();
  refresh();
  return res;
}

/** Rows 1–3: the summary no longer carries the token and is exactly the new body's derivation. */
function expectRederived(b: Backend, id: string, expectedLine: string): void {
  const recs = { persisted: b.persisted(id), served: served(id) };
  for (const [where, rec] of Object.entries(recs)) expect(rec.body.includes(TOKEN), `${where}: the edit removed the token from the body`).toBe(false);
  const summaries = { persisted: recs.persisted.semanticSummary ?? '', served: recs.served.semanticSummary ?? '' };
  expect(Object.entries(summaries).filter(([, s]) => s.includes(TOKEN)).map(([w]) => w), `semanticSummary still carries "${TOKEN}" from the old body: ${JSON.stringify(summaries)}`).toEqual([]);
  for (const [where, rec] of Object.entries(recs)) {
    const summary = rec.semanticSummary ?? '';
    expect(summary, `${where}: summary equals deriveSemanticSummary(new body, title)`).toBe(deriveSemanticSummary(rec.body, rec.title));
    expect(summary, `${where}: the new body's first prose line`).toBe(expectedLine);
  }
}

async function searchIds(token: string): Promise<string[]> {
  const r = await call('index_search', { keywords: [token], mode: 'keyword', limit: 50 });
  const results = (r.results ?? []) as Array<{ instructionId: string }>;
  return results.map(x => x.instructionId);
}

/** Row 7 control: before the edit the token IS findable, so "no hit" afterwards means something. */
async function expectFindable(b: Backend, id: string): Promise<void> {
  expect(await searchIds(TOKEN), 'control: index_search finds the token before the edit').toContain(id);
  if (b.ftsIds) expect(b.ftsIds(TOKEN), 'control: FTS5 matches the token before the edit').toContain(id);
}

async function expectNotFindable(b: Backend, id: string): Promise<void> {
  const hits: Record<string, boolean> = { index_search: (await searchIds(TOKEN)).includes(id) };
  if (b.ftsIds) hits.fts5 = b.ftsIds(TOKEN).includes(id);
  expect(Object.keys(hits).filter(k => hits[k]), `still hits ${id} on "${TOKEN}" after the edit removed it from the body`).toEqual([]);
}

function defineRows(b: Backend): void {
  it('row 1: index_add overwrite with a new body and no summary re-derives the summary from the new body', async () => {
    await create(b, 'r1');
    const res = await overwrite('r1', NEW_BODY);
    expect(res.overwritten, JSON.stringify(res)).toBe(true);
    expectRederived(b, 'r1', NEW_LINE);
  });

  it('row 2: index_patch deleting the passage (splice) re-derives the summary from the new body', async () => {
    await create(b, 'r2');
    const r = await call('index_patch', { id: 'r2', op: 'splice', bodyOffset: 0, bodyLength: OLD_LINE.length + 1, text: '' });
    expect(r.changed, JSON.stringify(r)).toBe(true);
    refresh();
    expectRederived(b, 'r2', KEEP_LINE);
  });

  it('row 3: index_patch op "replace" on the passage re-derives the summary from the new body', async () => {
    await create(b, 'r3');
    const r = await call('index_patch', { id: 'r3', op: 'replace', find: OLD_LINE, replaceWith: NEW_LINE });
    expect(r.changed, JSON.stringify(r)).toBe(true);
    refresh();
    expectRederived(b, 'r3', NEW_LINE);
  });

  it('row 4: a body change with a caller-supplied summary keeps the caller\'s summary', async () => {
    await create(b, 'r4');
    await overwrite('r4', NEW_BODY, { semanticSummary: CALLER_V2 });
    expect(b.persisted('r4').semanticSummary, 'persisted').toBe(CALLER_V2);
    expect(served('r4').semanticSummary, 'served').toBe(CALLER_V2);
  });

  it('row 5: a metadata-only change keeps the summary (index_add overwrite and index_patch op "metadata")', async () => {
    await create(b, 'r5', CURATED);
    // owner, not priority: on main a priority-only overwrite is skipped as a no-op (fixed separately on #806).
    const res = await overwrite('r5', OLD_BODY, { owner: 'stale-summary-owner' });
    expect(res.overwritten, `the owner change is a real write: ${JSON.stringify(res)}`).toBe(true);
    expect(b.persisted('r5').owner, 'the metadata change landed').toBe('stale-summary-owner');
    expect(b.persisted('r5').semanticSummary, 'add overwrite, metadata only: persisted').toBe(CURATED);
    expect(served('r5').semanticSummary, 'add overwrite, metadata only: served').toBe(CURATED);

    const r = await call('index_patch', { id: 'r5', op: 'metadata', categories: ['general', 'security'] });
    expect(r.changed, JSON.stringify(r)).toBe(true);
    refresh();
    expect(b.persisted('r5').categories, 'the metadata patch landed').toEqual(['general', 'security']);
    expect(b.persisted('r5').semanticSummary, 'index_patch metadata: persisted').toBe(CURATED);
    expect(served('r5').semanticSummary, 'index_patch metadata: served').toBe(CURATED);
  });

  it('row 6: a no-op write keeps the summary, rewrites nothing and captures no revision', async () => {
    await create(b, 'r6', CURATED);
    const before = b.persisted('r6');

    // index_add overwrite resending the same entry, without its summary.
    const res = await overwrite('r6', OLD_BODY);
    expect(res.skipped, `the identical overwrite is a no-op: ${JSON.stringify(res)}`).toBe(true);
    expect(b.persisted('r6'), 'add no-op: the persisted record is untouched').toEqual(before);
    expect(served('r6').semanticSummary, 'add no-op: served').toBe(CURATED);
    expect(b.history('r6'), 'add no-op: no revision captured').toEqual([]);

    // index_patch whose replacement equals the text it replaces.
    const r = await call('index_patch', { id: 'r6', op: 'replace', find: OLD_LINE, replaceWith: OLD_LINE });
    expect(r.changed, JSON.stringify(r)).toBe(false);
    refresh();
    expect(b.persisted('r6'), 'patch no-op: the persisted record is untouched').toEqual(before);
    expect(b.history('r6'), 'patch no-op: no revision captured').toEqual([]);
  });

  it('row 7a: after an index_add overwrite drops the token, search no longer hits on it (summary or FTS)', async () => {
    await create(b, 'r7a');
    await expectFindable(b, 'r7a');
    await overwrite('r7a', NEW_BODY);
    await expectNotFindable(b, 'r7a');
  });

  it('row 7b: after an index_patch deletes the passage, search no longer hits on the token (summary or FTS)', async () => {
    await create(b, 'r7b');
    await expectFindable(b, 'r7b');
    const r = await call('index_patch', { id: 'r7b', op: 'splice', bodyOffset: 0, bodyLength: OLD_LINE.length + 1, text: '' });
    expect(r.changed, JSON.stringify(r)).toBe(true);
    refresh();
    await expectNotFindable(b, 'r7b');
  });

  it('row 8: a summary that does not match the old body is re-derived on a body change too (index_add overwrite and index_patch)', async () => {
    for (const id of ['r8a', 'r8b']) {
      await create(b, id, UNDERIVED);
      // Precondition: promote_from_repo would keep this summary, so a fix
      // guarded by isCuratedSummary leaves the token in it.
      expect(isCuratedSummary(b.persisted(id)), `setup: ${id} reads as curated`).toBe(true);
      await expectFindable(b, id);
    }

    await overwrite('r8a', NEW_BODY);
    expectRederived(b, 'r8a', NEW_LINE);
    await expectNotFindable(b, 'r8a');

    const r = await call('index_patch', { id: 'r8b', op: 'splice', bodyOffset: 0, bodyLength: OLD_LINE.length + 1, text: '' });
    expect(r.changed, JSON.stringify(r)).toBe(true);
    refresh();
    expectRederived(b, 'r8b', KEEP_LINE);
    await expectNotFindable(b, 'r8b');
  });
}

describe('a body change re-derives a semanticSummary the caller did not supply (see #668 §11.1/§11.2)', () => {
  beforeAll(async () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    process.env.INDEX_SERVER_MUTATION = '1';
    process.env.INDEX_SERVER_AUTO_SEED = '0';
    await import('../../../services/handlers.instructions.js');
    await import('../../../services/handlers.search.js');
    forceBootstrapConfirmForTests('stale-summary');
  });

  afterAll(() => {
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    reloadRuntimeConfig();
    invalidate();
  });

  beforeEach(() => {
    fs.mkdirSync(TMP, { recursive: true });
    sandbox = fs.mkdtempSync(path.join(TMP, 'stale-summary-'));
    dir = path.join(sandbox, 'catalog');
    fs.mkdirSync(dir);
    process.env.INDEX_SERVER_DIR = dir;
    // History on, so row 6 can see a capture and the edit rows run the capturing write path.
    setFlag(true);
    invalidate();
  });

  afterEach(() => {
    invalidate();
    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ }
  });

  describe('JSON backend', () => {
    defineRows(jsonBackend);
  });

  describe('SQLite backend', () => {
    beforeEach(() => {
      fs.mkdirSync(path.join(sandbox, 'db'));
      process.env.INDEX_SERVER_STORAGE_BACKEND = 'sqlite';
      process.env.INDEX_SERVER_SQLITE_PATH = path.join(sandbox, 'db', 'index.db');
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

    defineRows(sqliteBackend);
  });
});
