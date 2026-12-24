/**
 * Epic #668 S6: the four revision read actions on index_dispatch (design §9,
 * §8.2, §8.3, §6.1; plan S6). Written red first (TS-8): until S6 lands, every
 * row fails at its first read with "Unknown action: <action>". The fixture
 * precheck before that call proves the setup itself is sound.
 *
 * Every row runs unconditionally on BOTH backends (JSON and SQLite). History is
 * built through the REAL write handlers with capture on (TS-7) and read only
 * through index_dispatch, the agent's own surface (Q-8). The revision store is
 * read directly only as ground truth to compare against.
 *
 *  listRevisions  newest first, metadata only, current/retention/captureEnabled,
 *                 limit (default 20, max 200), offset, since/until, a tombstoned
 *                 id (current: null, no flag), archived needs includeArchived
 *  getRevision    historical + readOnly, the stored snapshot, bodyOffset/bodyLimit
 *                 windows as `get`'s (clamping, surrogate pairs), notFound for an
 *                 unknown revision, invalid_params for an invalid one
 *  diffRevisions  content fields only, `to` defaults to current, a bounded body
 *                 diff (maxBodyLines default 200, max 2000), long values cut
 *  revisionStatus per id (count, bytes, declared gaps) and global (policy, totals)
 *  flag off       reads still answer with captureEnabled:false; reads write nothing;
 *                 reads are not refused under INDEX_SERVER_MUTATION=0
 *  id safety      malformed and traversal ids are invalid_params before any disk
 *                 access; a record planted outside the revisions root is never served
 *  isolation      history read back through getRevision never appears in list,
 *                 search, categories or counts
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { getHandler } from '../../../server/registry.js';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig.js';
import { forceBootstrapConfirmForTests } from '../../../services/bootstrapGating.js';
import { invalidate, ensureLoaded, touchIndexVersion, _resetIndexContextProcessLatches } from '../../../services/indexContext.js';
import { closeUsagePersistence } from '../../../services/usagePersistence.js';
import { computeBodyIntegrityHash } from '../../../services/bodyHash.js';
import { JsonRevisionStore } from '../../../services/storage/jsonRevisionStore.js';
import { closeStoreHandles, getCatalogSqliteStore } from '../../../services/storage/storeHandles.js';
import { buildRevisionRecord } from '../../../services/storage/revisionRecord.js';
import { revisionFile } from '../../../services/storage/revisionPaths.js';
import { CONTENT_FIELD_CLASS, contentHash } from '../../../services/storage/contentRevision.js';
import type { InstructionEntry } from '../../../models/instruction.js';
import type { IRevisionStore, RevisionRecord, RevisionSummary } from '../../../services/storage/revisionTypes.js';

type Rec = Record<string, unknown>;

const FLAG = 'INDEX_SERVER_REVISION_HISTORY_ENABLED';
const POLICY_ENV = {
  INDEX_SERVER_REVISION_MAX_PER_ENTRY: '7',
  INDEX_SERVER_REVISION_RETENTION_DAYS: '30',
  INDEX_SERVER_REVISION_HARD_CAP_PER_ENTRY: '9',
};
const ENV_KEYS = [FLAG, 'INDEX_SERVER_DIR', 'INDEX_SERVER_MUTATION', 'INDEX_SERVER_AUTO_SEED', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH', ...Object.keys(POLICY_ENV)];
// Under the repo's tmp/ (as the S5 specs): fewer Windows EPERM renames than %TEMP%.
const TMP = path.join(process.cwd(), 'tmp');
const READ_ACTIONS = ['listRevisions', 'getRevision', 'diffRevisions', 'revisionStatus'] as const;

const saved: Record<string, string | undefined> = {};
let sandbox = '';
let dir = '';

function setFlag(on: boolean): void { process.env[FLAG] = on ? '1' : '0'; reloadRuntimeConfig(); }

async function call(tool: string, params: Rec): Promise<Rec> {
  const h = getHandler(tool);
  if (!h) throw new Error(`${tool} handler is not registered`);
  return await h(params) as Rec;
}

/** The agent's surface (Q-8): one index_dispatch call. */
const dispatch = (action: string, params: Rec = {}): Promise<Rec> => call('index_dispatch', { action, ...params });

function refresh(): void { touchIndexVersion(); invalidate(); ensureLoaded(); }

const AUTHOR = (id: string, extra: Rec = {}): Rec => ({ id, title: `T:${id}`, body: `body of ${id}`, priority: 50, audience: 'all', requirement: 'optional', categories: ['general'], ...extra });

async function create(id: string, extra: Rec = {}): Promise<void> {
  const r = await call('index_add', { entry: AUTHOR(id, extra), lax: true });
  expect(r.error, JSON.stringify(r)).toBeUndefined();
  refresh();
}

/** A material change through add-overwrite: captures the displaced revision when the flag is on. */
async function overwrite(id: string, extra: Rec): Promise<void> {
  const r = await call('index_add', { entry: AUTHOR(id, extra), overwrite: true, lax: true });
  expect(r.error, JSON.stringify(r)).toBeUndefined();
  refresh();
}

/** Every file under `root` (posix, relative) with its content; `skip` filters relative paths. */
function tree(root: string, skip: (rel: string) => boolean = () => false): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (d: string): void => {
    if (!fs.existsSync(d)) return;
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (skip(rel)) continue;
      if (ent.isDirectory()) walk(full);
      else out.set(rel, fs.readFileSync(full, 'utf8'));
    }
  };
  walk(root);
  return out;
}

const ISO = (minute: number): string => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();

/** A revision record for `id` at `revision`, built by the shared builder (both backends store exactly this). */
function seedRecord(id: string, revision: number, latest: RevisionSummary | null, body = `seeded body ${revision}`): RevisionRecord {
  const pre = {
    id, title: `T:${id} r${revision}`, body, priority: 50, audience: 'all', requirement: 'optional', categories: ['general'],
    contentType: 'instruction', schemaVersion: '10', version: '1.0.0', contentRevision: revision,
    createdAt: ISO(0), updatedAt: ISO(revision),
  } as unknown as InstructionEntry;
  return buildRevisionRecord(pre, { opId: `seed-${revision}`, mutationType: 'patch' }, latest, ISO(revision));
}

interface Backend {
  name: 'json' | 'sqlite';
  enter(): void;
  leave(): void;
  /** Ground truth: the backend's own revision store over the catalog. */
  revs(): IRevisionStore;
  /** Store a record as the backend would, bypassing id validation where the store itself does not validate. */
  plant(record: RevisionRecord): void;
}

const BACKENDS: Backend[] = [
  {
    name: 'json',
    enter: () => {},
    leave: () => {},
    revs: () => new JsonRevisionStore(dir),
    plant: (record) => {
      // Raw file write: JsonRevisionStore.insert's per-insert opId scan is O(n), too slow for 205 seeds.
      const file = path.join(dir, '.revisions', record.id, `${String(record.revision).padStart(10, '0')}.json`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(record));
    },
  },
  {
    name: 'sqlite',
    enter: () => {
      fs.mkdirSync(path.join(sandbox, 'db'));
      process.env.INDEX_SERVER_STORAGE_BACKEND = 'sqlite';
      process.env.INDEX_SERVER_SQLITE_PATH = path.join(sandbox, 'db', 'index.db');
      reloadRuntimeConfig();
      invalidate();
    },
    // Close every handle on the DB before the sandbox is removed (Windows holds open files).
    leave: () => {
      _resetIndexContextProcessLatches();
      closeStoreHandles();
      closeUsagePersistence();
      process.env.INDEX_SERVER_STORAGE_BACKEND = 'json'; // 1.50: unset now means the new-install default
      delete process.env.INDEX_SERVER_SQLITE_PATH;
      reloadRuntimeConfig();
    },
    revs: () => {
      const s = getCatalogSqliteStore(dir, { open: true });
      if (!s) throw new Error('the SQLite catalog store did not open: the row is not running on the SQLite backend');
      return s.revisions();
    },
    plant: (record) => {
      const s = getCatalogSqliteStore(dir, { open: true });
      if (!s) throw new Error('the SQLite catalog store did not open');
      s.revisions().insert(record);
    },
  },
];

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.INDEX_SERVER_AUTO_SEED = '0';
  await import('../../../services/handlers.instructions.js');
  await import('../../../services/instructions.dispatcher.js');
  await import('../../../services/handlers.integrity.js');
  forceBootstrapConfirmForTests('s6-revision-reads');
});

afterAll(() => {
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  reloadRuntimeConfig();
  invalidate();
});

for (const b of BACKENDS) {
  describe(`S6 #668 revision read actions (${b.name})`, () => {
    beforeEach(() => {
      fs.mkdirSync(TMP, { recursive: true });
      // The catalog sits one level down so "outside the catalog" is still a directory this test owns.
      sandbox = fs.mkdtempSync(path.join(TMP, `s6-reads-${b.name}-`));
      dir = path.join(sandbox, 'catalog');
      fs.mkdirSync(dir);
      process.env.INDEX_SERVER_DIR = dir;
      process.env.INDEX_SERVER_MUTATION = '1';
      for (const k of Object.keys(POLICY_ENV)) delete process.env[k];
      setFlag(true);
      b.enter();
      invalidate();
    });

    afterEach(() => {
      invalidate();
      b.leave();
      try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ }
    });

    const revNums = (id: string): number[] => b.revs().list(id).items.map(i => i.revision);

    /** create + five add-overwrites: history 5..1 (revision k holds body "v<k-1> body"), current at 6. */
    async function fiveRevisions(id: string): Promise<void> {
      await create(id, { body: 'v0 body', title: `T:${id} v0` });
      for (let i = 1; i <= 5; i++) await overwrite(id, { body: `v${i} body`, title: `T:${id} v${i}` });
      expect(revNums(id), 'fixture: five captures through real writes').toEqual([5, 4, 3, 2, 1]);
    }

    /** `count` seeded revisions of an id with no current record (a tombstone), capturedAt = ISO(revision). */
    function seedTombstone(id: string, count: number): void {
      let latest: RevisionSummary | null = null;
      for (let r = 1; r <= count; r++) {
        const rec = seedRecord(id, r, latest);
        b.plant(rec);
        const { snapshot: _s, ...summary } = rec;
        latest = summary;
      }
      expect(b.revs().list(id).total, 'fixture: seeded history').toBe(count);
    }

    // ── listRevisions ────────────────────────────────────────────────────
    describe('listRevisions', () => {
      it('lists every kept revision newest first, matching the store, with current, retention and captureEnabled', async () => {
        await fiveRevisions('lr1');
        const truth = b.revs().list('lr1').items;
        const r = await dispatch('listRevisions', { id: 'lr1' });
        expect(r.error, JSON.stringify(r)).toBeUndefined();
        expect(r.id).toBe('lr1');
        expect(r.total).toBe(5);
        expect(r.captureEnabled).toBe(true);
        const items = r.items as Rec[];
        expect(items.map(i => i.revision)).toEqual([5, 4, 3, 2, 1]);
        for (const [i, item] of items.entries()) {
          for (const k of ['revision', 'capturedAt', 'mutationType', 'actor', 'summary', 'semanticVersion', 'sourceHash', 'snapshotHash', 'snapshotBytes'] as const) {
            expect(item[k], `items[${i}].${k}`).toEqual(truth[i][k]);
          }
        }
        const current = (await dispatch('get', { id: 'lr1' })).item as InstructionEntry;
        expect(r.current).toEqual({ contentRevision: 6, projectionHash: contentHash(current) });
        const retention = r.retention as Rec;
        expect(retention.kept).toBe(5);
        expect(retention.oldestCapturedAt).toBe(truth[4].capturedAt);
        expect(retention.pendingPrune, 'defaults 50/365: nothing is due').toBe(0);
      });

      it('never returns snapshot bodies', async () => {
        await fiveRevisions('lr2');
        const r = await dispatch('listRevisions', { id: 'lr2' });
        for (const item of r.items as Rec[]) {
          for (const k of ['snapshot', 'entry', 'body']) expect(item, `items carry no ${k}`).not.toHaveProperty(k);
        }
        const text = JSON.stringify(r);
        for (let i = 0; i <= 4; i++) expect(text, `old body v${i} leaked into the listing`).not.toContain(`v${i} body`);
      });

      it('pages with limit/offset: default limit 20, total counts every match, an offset past the end is empty', async () => {
        seedTombstone('lr3', 25);
        const def = await dispatch('listRevisions', { id: 'lr3' });
        expect(def.total).toBe(25);
        expect((def.items as Rec[]).map(i => i.revision)).toEqual(Array.from({ length: 20 }, (_, i) => 25 - i));
        const page = await dispatch('listRevisions', { id: 'lr3', limit: 2, offset: 1 });
        expect((page.items as Rec[]).map(i => i.revision)).toEqual([24, 23]);
        expect(page.total).toBe(25);
        const past = await dispatch('listRevisions', { id: 'lr3', offset: 30 });
        expect(past.items).toEqual([]);
        expect(past.total).toBe(25);
      });

      it('limit is bounded at 200: a larger limit never returns more (clamped, or refused as invalid_params)', async () => {
        seedTombstone('lr4', 205);
        const at = await dispatch('listRevisions', { id: 'lr4', limit: 200 });
        expect((at.items as Rec[]).length).toBe(200);
        const over = await dispatch('listRevisions', { id: 'lr4', limit: 500 });
        if (over.error !== undefined) expect(over.error).toBe('invalid_params');
        else expect((over.items as Rec[]).length).toBe(200);
      });

      it('since/until filter on capturedAt, both bounds inclusive', async () => {
        seedTombstone('lr5', 25);
        const until = await dispatch('listRevisions', { id: 'lr5', until: ISO(3) });
        expect((until.items as Rec[]).map(i => i.revision)).toEqual([3, 2, 1]);
        expect(until.total).toBe(3);
        const since = await dispatch('listRevisions', { id: 'lr5', since: ISO(23) });
        expect((since.items as Rec[]).map(i => i.revision)).toEqual([25, 24, 23]);
        const both = await dispatch('listRevisions', { id: 'lr5', since: ISO(10), until: ISO(12) });
        expect((both.items as Rec[]).map(i => i.revision)).toEqual([12, 11, 10]);
      });

      it('a tombstoned id answers with current: null and needs no includeArchived (§8.2)', async () => {
        await create('lr6', { body: 'first' });
        await overwrite('lr6', { body: 'second' });
        await overwrite('lr6', { body: 'third' });
        const rm = await call('index_remove', { ids: ['lr6'] });
        expect(rm.error, JSON.stringify(rm)).toBeUndefined();
        refresh();
        expect((await dispatch('get', { id: 'lr6' })).notFound, 'fixture: the record is gone').toBe(true);
        // S7 (#811, design §8.1): the default remove also keeps the removed record, as revision 3.
        expect(revNums('lr6'), 'fixture: history survives index_remove').toEqual([3, 2, 1]);
        const r = await dispatch('listRevisions', { id: 'lr6' });
        expect(r.current).toBeNull();
        expect(r.total).toBe(3);
        const g = await dispatch('getRevision', { id: 'lr6', revision: 1 });
        expect((g.entry as Rec).body).toBe('first');
      });

      it('an archived current needs includeArchived: true, as get does', async () => {
        await create('lr7', { body: 'before archive' });
        await overwrite('lr7', { body: 'archived content' });
        const ar = await call('index_archive', { ids: ['lr7'], reason: 'manual' });
        expect(ar.error, JSON.stringify(ar)).toBeUndefined();
        refresh();
        expect(revNums('lr7'), 'fixture: archive keeps history').toEqual([1]);
        expect((await dispatch('listRevisions', { id: 'lr7' })).notFound).toBe(true);
        expect((await dispatch('getRevision', { id: 'lr7', revision: 1 })).notFound).toBe(true);
        const r = await dispatch('listRevisions', { id: 'lr7', includeArchived: true });
        expect(r.total).toBe(1);
        expect((r.current as Rec).contentRevision, 'the archived record keeps its revision').toBe(2);
        const g = await dispatch('getRevision', { id: 'lr7', revision: 1, includeArchived: true });
        expect((g.entry as Rec).body).toBe('before archive');
        const d = await dispatch('diffRevisions', { id: 'lr7', from: 1, includeArchived: true });
        expect((d.body as Rec).changed).toBe(true);
      });
    });

    // ── getRevision ──────────────────────────────────────────────────────
    describe('getRevision', () => {
      it('returns the stored snapshot, marked historical and readOnly, with the record metadata', async () => {
        await fiveRevisions('gr1');
        const truth = b.revs().get('gr1', 2)!;
        const r = await dispatch('getRevision', { id: 'gr1', revision: 2 });
        expect(r.error, JSON.stringify(r)).toBeUndefined();
        expect(r.id).toBe('gr1');
        expect(r.revision).toBe(2);
        expect(r.historical).toBe(true);
        expect(r.readOnly).toBe(true);
        for (const k of ['capturedAt', 'mutationType', 'actor', 'summary', 'snapshotHash', 'prevHash'] as const) expect(r[k], k).toEqual(truth[k]);
        expect(r.entry, 'the entry is the stored snapshot, not the current record').toEqual(truth.snapshot);
        expect((r.entry as Rec).body).toBe('v1 body');
        for (const k of Object.keys(r.entry as Rec)) {
          expect(['key', 'content', 'snapshot'], `${k} is not a snapshot-class field`).toContain(CONTENT_FIELD_CLASS[k as keyof InstructionEntry]);
        }
        expect(r.bodyLength).toBe('v1 body'.length);
        expect(r.bodyOffset).toBe(0);
        expect(r.bodyTruncated).toBe(false);
      });

      it('bodyOffset/bodyLimit window the snapshot body as get does: clamped, never splitting a surrogate pair', async () => {
        const body = 'ab\u{1F600}cdefgh'; // 10 UTF-16 units; the pair is at 2..3
        await create('gr2', { body });
        await overwrite('gr2', { body: 'later' });
        expect(revNums('gr2'), 'fixture').toEqual([1]);
        const win = async (p: Rec) => dispatch('getRevision', { id: 'gr2', revision: 1, ...p });

        const head = await win({ bodyOffset: 0, bodyLimit: 2 });
        expect([(head.entry as Rec).body, head.bodyOffset, head.bodyLength, head.bodyTruncated]).toEqual(['ab', 0, 10, true]);

        const split = await win({ bodyOffset: 0, bodyLimit: 3 });
        expect((split.entry as Rec).body, 'the window end snaps back before the pair').toBe('ab');

        const low = await win({ bodyOffset: 3, bodyLimit: 4 });
        expect(low.bodyOffset, 'an offset on the low surrogate steps back to the pair').toBe(2);
        expect((low.entry as Rec).body).toBe('\u{1F600}cd');

        const neg = await win({ bodyOffset: -5, bodyLimit: 2 });
        expect([(neg.entry as Rec).body, neg.bodyOffset]).toEqual(['ab', 0]);

        const past = await win({ bodyOffset: 9999 });
        expect([(past.entry as Rec).body, past.bodyOffset, past.bodyLength, past.bodyTruncated]).toEqual(['', 10, 10, false]);

        const rest = await win({ bodyOffset: 4, bodyLimit: 0 });
        expect((rest.entry as Rec).body, 'bodyLimit 0 means the rest of the body, as get').toBe('cdefgh');

        const full = await win({});
        expect([(full.entry as Rec).body, full.bodyTruncated]).toEqual([body, false]);
      });

      it('a well-formed revision that is not kept is notFound, naming the id and revision', async () => {
        await fiveRevisions('gr3');
        const r = await dispatch('getRevision', { id: 'gr3', revision: 99 });
        expect(r).toMatchObject({ notFound: true, id: 'gr3', revision: 99 });
        expect(r).not.toHaveProperty('entry');
      });

      it('an invalid revision is invalid_params, returned, not thrown', async () => {
        await fiveRevisions('gr4');
        for (const revision of [0, -1, 1.5, 'one', null, Number.MAX_SAFE_INTEGER + 2]) {
          const r = await dispatch('getRevision', { id: 'gr4', revision });
          expect(r.error, `revision ${JSON.stringify(revision)}: ${JSON.stringify(r)}`).toBe('invalid_params');
        }
        const missing = await dispatch('getRevision', { id: 'gr4' });
        expect(missing.error, 'revision is required').toBe('invalid_params');
      });
    });

    // ── diffRevisions ────────────────────────────────────────────────────
    describe('diffRevisions', () => {
      it('diffs content fields only, `to` defaults to current, and the body diff names both sides', async () => {
        await create('df1', { title: 'Old title', body: 'line A\nline B\nline C', rationale: 'same why' });
        await overwrite('df1', { title: 'New title', body: 'line A\nline B2\nline C', rationale: 'same why' });
        expect(revNums('df1'), 'fixture').toEqual([1]);
        const truth = b.revs().get('df1', 1)!;
        const r = await dispatch('diffRevisions', { id: 'df1', from: 1 });
        expect(r.error, JSON.stringify(r)).toBeUndefined();
        expect(r.id).toBe('df1');
        expect(r.from).toBe(1);
        expect(['current', 2]).toContain(r.to);
        const fields = r.fields as Array<{ field: string; from: unknown; to: unknown }>;
        expect(fields.find(f => f.field === 'title')).toEqual({ field: 'title', from: 'Old title', to: 'New title' });
        expect(fields.map(f => f.field), 'an unchanged field is not listed').not.toContain('rationale');
        for (const f of fields) expect(CONTENT_FIELD_CLASS[f.field as keyof InstructionEntry], `${f.field} is not a content field`).toBe('content');
        const body = r.body as Rec;
        expect(body.changed).toBe(true);
        expect(body.truncated).toBe(false);
        expect(body.fromSourceHash).toBe(truth.sourceHash);
        expect(body.toSourceHash).toBe(computeBodyIntegrityHash('line A\nline B2\nline C'));
        expect([body.fromLength, body.toLength]).toEqual([20, 21]);
        const hunks = JSON.stringify(body.hunks);
        expect(hunks).toContain('line B2');
        expect(hunks).toMatch(/line B(?!2)/);
      });

      it('diffs two historical revisions, and a revision against itself is empty', async () => {
        await fiveRevisions('df2');
        const r = await dispatch('diffRevisions', { id: 'df2', from: 2, to: 4 });
        expect([r.from, r.to]).toEqual([2, 4]);
        expect((r.fields as Rec[]).find(f => f.field === 'title')).toEqual({ field: 'title', from: 'T:df2 v1', to: 'T:df2 v3' });
        expect(JSON.stringify((r.body as Rec).hunks)).toContain('v3 body');
        const same = await dispatch('diffRevisions', { id: 'df2', from: 3, to: 3 });
        expect(same.fields).toEqual([]);
        expect((same.body as Rec).changed).toBe(false);
      });

      it('the body diff is bounded: maxBodyLines default 200, honoured when lower, never above 2000', async () => {
        const lines = (p: string) => Array.from({ length: 1100 }, (_, i) => `${p}${String(i).padStart(4, '0')}`).join('\n');
        await create('df3', { body: lines('a') });
        await overwrite('df3', { body: lines('b') }); // every line changes: 2200 diff lines
        expect(revNums('df3'), 'fixture').toEqual([1]);
        const shown = (r: Rec): number => (JSON.stringify((r.body as Rec).hunks).match(/\b[ab]\d{4}\b/g) ?? []).length;

        const def = await dispatch('diffRevisions', { id: 'df3', from: 1 });
        expect((def.body as Rec).truncated).toBe(true);
        expect(shown(def)).toBeGreaterThan(0);
        expect(shown(def)).toBeLessThanOrEqual(200);

        const ten = await dispatch('diffRevisions', { id: 'df3', from: 1, maxBodyLines: 10 });
        expect((ten.body as Rec).truncated).toBe(true);
        expect(shown(ten)).toBeLessThanOrEqual(10);

        const over = await dispatch('diffRevisions', { id: 'df3', from: 1, maxBodyLines: 5000 });
        if (over.error !== undefined) expect(over.error).toBe('invalid_params');
        else { expect((over.body as Rec).truncated).toBe(true); expect(shown(over)).toBeLessThanOrEqual(2000); }
      });

      it('field values over 2000 chars are cut and flagged', async () => {
        await create('df4', { rationale: 'x'.repeat(3000) });
        await overwrite('df4', { rationale: 'y'.repeat(3000) });
        const r = await dispatch('diffRevisions', { id: 'df4', from: 1 });
        const f = (r.fields as Rec[]).find(x => x.field === 'rationale');
        expect(f, JSON.stringify(r.fields)).toBeDefined();
        expect((String(f!.from).match(/x/g) ?? []).length).toBeLessThanOrEqual(2000);
        expect((String(f!.to).match(/y/g) ?? []).length).toBeLessThanOrEqual(2000);
        expect(JSON.stringify(f), 'a cut value is flagged').toMatch(/truncat/i);
      });

      it('an unknown revision is notFound; an invalid from/to is invalid_params', async () => {
        await fiveRevisions('df5');
        expect(await dispatch('diffRevisions', { id: 'df5', from: 99 })).toMatchObject({ notFound: true, id: 'df5' });
        for (const p of [{ from: 0 }, { from: 'abc' }, { from: 1, to: 'latest' }, { from: 1, to: -2 }, {}]) {
          const r = await dispatch('diffRevisions', { id: 'df5', ...p });
          expect(r.error, `${JSON.stringify(p)}: ${JSON.stringify(r)}`).toBe('invalid_params');
        }
      });
    });

    // ── revisionStatus ───────────────────────────────────────────────────
    describe('revisionStatus', () => {
      it('per id: count, bytes and no declared gaps for an unbroken history', async () => {
        await fiveRevisions('rs1');
        const r = await dispatch('revisionStatus', { id: 'rs1' });
        expect(r.error, JSON.stringify(r)).toBeUndefined();
        expect(r.count).toBe(5);
        expect(r.bytes).toBe(b.revs().stats('rs1').bytes);
        expect(r.bytes).toBeGreaterThan(0);
        expect(r.declaredGaps).toEqual([]);
        for (const k of ['oldest', 'newest', 'pendingPrune', 'events']) expect(r, k).toHaveProperty(k);
      });

      it('a revision allocated while capture was off is a declared gap, in revisionStatus and on the listRevisions item', async () => {
        await create('rs2', { body: 'one' });
        await overwrite('rs2', { body: 'two' });   // captures 1
        setFlag(false);
        await overwrite('rs2', { body: 'three' }); // 2 -> 3, not captured
        setFlag(true);
        await overwrite('rs2', { body: 'four' });  // captures 3, declares 2..2
        expect(revNums('rs2'), 'fixture').toEqual([3, 1]);
        expect(b.revs().get('rs2', 3)!.gap, 'fixture: the store recorded the gap').toEqual({ from: 2, to: 2 });
        const s = await dispatch('revisionStatus', { id: 'rs2' });
        expect(s.declaredGaps).toEqual([{ from: 2, to: 2 }]);
        const items = (await dispatch('listRevisions', { id: 'rs2' })).items as Rec[];
        expect(items[0]).toMatchObject({ revision: 3, gap: { from: 2, to: 2 } });
        expect(items[1].gap ?? null).toBeNull();
      });

      it('global: captureEnabled, the configured policy, totals equal to the store, and the operator fields', async () => {
        Object.assign(process.env, POLICY_ENV);
        reloadRuntimeConfig();
        await fiveRevisions('rs3');
        await create('rs4', { body: 'a' });
        await overwrite('rs4', { body: 'b' });
        const truth = b.revs().stats();
        expect(truth.revisions, 'fixture').toBe(6);
        const ranFrom = Date.now();
        const verified = await call('integrity_verify', {});
        expect(verified.revisions, 'integrity_verify checks the history (S9)').toBeDefined();
        const r = await dispatch('revisionStatus');
        expect(r.error, JSON.stringify(r)).toBeUndefined();
        expect(r.captureEnabled).toBe(true);
        const leaves = JSON.stringify(r.policy).match(/-?\d+/g)?.map(Number) ?? [];
        for (const v of [7, 30, 9]) expect(leaves, `policy carries the configured ${v}`).toContain(v);
        expect(r.totals).toEqual({ ids: truth.ids, revisions: truth.revisions, bytes: truth.bytes });
        expect(r.journal).toMatchObject({ pendingIntents: 0, quarantined: 0 });
        for (const k of ['pendingPrune', 'lastCleanup']) expect(r, k).toHaveProperty(k);
        // S9 (Morpheus, #811 gate): real values, not just the keys, which pass while S6 hard-codes null.
        // Capture was never off in this catalog, and integrity_verify has just run over a clean history.
        expect(r.captureStateWindows).toEqual([]);
        const integrity = r.integrity as { lastRun: unknown; findings: unknown };
        expect(typeof integrity.lastRun, 'integrity.lastRun records the run').toBe('string');
        expect(Date.parse(String(integrity.lastRun))).toBeGreaterThanOrEqual(ranFrom - 1000);
        expect(integrity.findings, 'the findings count of that run').toBe(0);
      });

      // Morpheus #806 ruling 3: pendingPrune is S8's dry run, counted in KEPT revisions. Policy 7/30/9;
      // ISO(rev) is 2026-01-01, so every seeded revision is past 30 days. A gap inside the prefix
      // makes a range's end - start + 1 overcount.
      function seedRevs(id: string, revs: number[]): void {
        let latest: RevisionSummary | null = null;
        for (const r of revs) {
          const rec = seedRecord(id, r, latest);
          b.plant(rec);
          const { snapshot: _s, ...summary } = rec;
          latest = summary;
        }
        expect(b.revs().list(id).total, 'fixture: seeded history').toBe(revs.length);
      }
      const span = (a: number, z: number): number[] => Array.from({ length: z - a + 1 }, (_, i) => a + i);

      it('pendingPrune is the retention engine\'s dry run in kept revisions, across a declared gap (S8 reconcile)', async () => {
        Object.assign(process.env, POLICY_ENV);
        reloadRuntimeConfig();
        // Live: 1..3, gap 4..8, 9..20 = 15 kept; the newest 7 are the floor, so the 8 oldest go: [1,13].
        seedRevs('pp-live', [...span(1, 3), ...span(9, 20)]);
        await create('pp-live');
        expect(b.revs().get('pp-live', 9)!.gap, 'fixture: the gap is declared inside the prefix').toEqual({ from: 4, to: 8 });
        // Tombstone: 101..103, gap 104..108, 109..112 = 7 kept, age only, so all go: [101,112]. (SQLite op_id is
        // unique catalog-wide and seedRecord's is seed-<rev>, so its numbers stay clear of pp-live's.)
        seedRevs('pp-tomb', [...span(101, 103), ...span(109, 112)]);

        const live = await dispatch('listRevisions', { id: 'pp-live' });
        expect(live.error, JSON.stringify(live)).toBeUndefined();
        expect((live.retention as Rec).pendingPrune).toBe(8);
        expect((await dispatch('revisionStatus', { id: 'pp-live' })).pendingPrune).toBe(8);
        expect(((await dispatch('listRevisions', { id: 'pp-tomb' })).retention as Rec).pendingPrune).toBe(7);
        expect((await dispatch('revisionStatus', { id: 'pp-tomb' })).pendingPrune).toBe(7);
        expect((await dispatch('revisionStatus')).pendingPrune).toBe(15);
        expect(b.revs().stats().revisions, 'a read prunes nothing').toBe(22);
      });

      it('lastCleanup is the last scheduled retention pass, once one has run (S8 reconcile)', async () => {
        const { lastRevisionCleanup, startRevisionRetention } = await import('../../../services/storage/revisionRetention.js');
        const { getStoreForWrite } = await import('../../../services/storage/storeHandles.js');
        await create('lc1');
        const handle = startRevisionRetention(() => getStoreForWrite(dir));
        expect(handle, 'fixture: MUTATION=1, so the scheduler starts').not.toBeNull();
        try {
          for (let i = 0; i < 100 && !lastRevisionCleanup(); i++) await new Promise(r => setTimeout(r, 10));
        } finally { handle!.stop(); }
        const recorded = lastRevisionCleanup();
        expect(recorded, 'fixture: the first pass ran').not.toBeNull();
        expect((await dispatch('revisionStatus')).lastCleanup).toEqual(recorded);
      });
    });

    // ── flag off (§8.3) ──────────────────────────────────────────────────
    describe('capture flag off', () => {
      it('every read still answers from existing history, with captureEnabled: false', async () => {
        await fiveRevisions('fo1');
        setFlag(false);
        const l = await dispatch('listRevisions', { id: 'fo1' });
        expect([l.total, l.captureEnabled]).toEqual([5, false]);
        expect(((await dispatch('getRevision', { id: 'fo1', revision: 2 })).entry as Rec).body).toBe('v1 body');
        expect(((await dispatch('diffRevisions', { id: 'fo1', from: 1 })).body as Rec).changed).toBe(true);
        expect((await dispatch('revisionStatus', { id: 'fo1' })).count).toBe(5);
        expect((await dispatch('revisionStatus')).captureEnabled).toBe(false);
      });

      it('reads write nothing: no catalog or history file changes, flag on or off', async () => {
        await fiveRevisions('fo2');
        await dispatch('list'); // settle loader bookkeeping before the baseline
        // A CAS lock file is infrastructure, not history: its presence is not asserted either way.
        const skip = (rel: string): boolean => rel.startsWith('.revisions/_locks');
        const before = tree(dir, skip);
        const statsBefore = b.revs().stats();
        for (const on of [true, false]) {
          setFlag(on);
          await dispatch('listRevisions', { id: 'fo2' });
          await dispatch('getRevision', { id: 'fo2', revision: 1 });
          await dispatch('diffRevisions', { id: 'fo2', from: 1, to: 3 });
          await dispatch('revisionStatus', { id: 'fo2' });
          await dispatch('revisionStatus');
        }
        const after = tree(dir, skip);
        const changed = [...new Set([...before.keys(), ...after.keys()])].filter(k => before.get(k) !== after.get(k));
        expect(changed, 'files a read created or changed').toEqual([]);
        expect(b.revs().stats()).toEqual(statsBefore);
      });

      it('reads are not refused under INDEX_SERVER_MUTATION=0 (they are not mutations)', async () => {
        await fiveRevisions('fo3');
        process.env.INDEX_SERVER_MUTATION = '0';
        reloadRuntimeConfig();
        closeStoreHandles();
        invalidate();
        const results = [
          await dispatch('listRevisions', { id: 'fo3' }),
          await dispatch('getRevision', { id: 'fo3', revision: 1 }),
          await dispatch('diffRevisions', { id: 'fo3', from: 1 }),
          await dispatch('revisionStatus', { id: 'fo3' }),
        ];
        for (const r of results) expect(r.error, JSON.stringify(r)).toBeUndefined();
        expect(results[0].total).toBe(5);
      });
    });

    // ── id safety (§6.1, SH-4) ───────────────────────────────────────────
    describe('id safety', () => {
      const BAD_IDS: unknown[] = [
        '../x', '..\\x', 'a/../../b', '/etc/passwd', 'C:\\Windows', '.revisions', '_journal', '_locks', '_hwm',
        'UPPER', ' a', 'a.b', 'a\u0000b', 'a'.repeat(121), 123, ['a'],
      ];
      const paramsFor = (action: typeof READ_ACTIONS[number], id: unknown): Rec =>
        action === 'getRevision' ? { id, revision: 1 } : action === 'diffRevisions' ? { id, from: 1 } : { id };

      it('a malformed or traversal id is invalid_params on every action, leaks no path, and touches no file', async () => {
        await fiveRevisions('ok-id');
        const before = tree(sandbox);
        for (const action of READ_ACTIONS) {
          for (const id of BAD_IDS) {
            const r = await dispatch(action, paramsFor(action, id));
            expect(r.error, `${action} ${JSON.stringify(id)}: ${JSON.stringify(r)}`).toBe('invalid_params');
            expect(JSON.stringify(r), 'the response names a filesystem path').not.toContain(path.basename(sandbox));
          }
        }
        for (const action of ['listRevisions', 'getRevision', 'diffRevisions'] as const) {
          for (const id of ['', null]) {
            expect((await dispatch(action, paramsFor(action, id))).error, `${action} id ${JSON.stringify(id)}`).toBe('invalid_params');
          }
          const { id: _omit, ...noId } = paramsFor(action, 'x');
          expect((await dispatch(action, noId)).error, `${action} without id`).toBe('invalid_params');
        }
        expect([...tree(sandbox).keys()].filter(k => !before.has(k)), 'a refused read created a file').toEqual([]);
      });

      it('a record planted outside the revisions root is never served (the id is checked before the store)', async () => {
        const evil = seedRecord('../evil', 1, null, 'SENTINEL-TRAVERSAL');
        if (b.name === 'json') {
          // Where an unchecked path.resolve('.revisions', '../evil') would land.
          const file = path.join(dir, 'evil', `${'1'.padStart(10, '0')}.json`);
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, JSON.stringify(evil));
          expect(() => revisionFile(dir, '../evil', 1), 'fixture: the path function refuses it').toThrow();
        } else {
          b.plant(evil);
          expect(b.revs().get('../evil', 1)?.snapshot.body, 'fixture: the raw SQLite store would serve it').toBe('SENTINEL-TRAVERSAL');
        }
        for (const action of READ_ACTIONS) {
          const r = await dispatch(action, paramsFor(action, '../evil'));
          expect(r.error, `${action}: ${JSON.stringify(r)}`).toBe('invalid_params');
          expect(JSON.stringify(r)).not.toContain('SENTINEL-TRAVERSAL');
        }
      });

      it('Windows reserved names are valid ids (§6.1): answered as notFound, not refused', async () => {
        for (const id of ['con', 'nul', 'aux', 'lpt1']) {
          const r = await dispatch('listRevisions', { id });
          expect(r, `${id}: ${JSON.stringify(r)}`).toMatchObject({ notFound: true, id });
        }
      });

      it('an id with no record and no history is notFound on every action, and creates nothing', async () => {
        await create('present');
        const before = tree(sandbox);
        for (const action of READ_ACTIONS) {
          const r = await dispatch(action, paramsFor(action, 'never-was'));
          expect(r, `${action}: ${JSON.stringify(r)}`).toMatchObject({ notFound: true, id: 'never-was' });
        }
        expect([...tree(sandbox).keys()].filter(k => !before.has(k))).toEqual([]);
      });
    });

    // ── isolation (§7, §14 S3; plan S6) ──────────────────────────────────
    it('history read back through getRevision never appears in list, search, categories or counts', async () => {
      // semanticSummary and primaryCategory are pinned: add-overwrite keeps a summary derived from the
      // first body, so without them the CURRENT record would still carry the token.
      const pinned = { semanticSummary: 'a fixed summary', primaryCategory: 'general' };
      await create('ghost-entry', { body: 'zyxghostword lives only in the past', categories: ['ghostcat', 'general'], ...pinned });
      await overwrite('ghost-entry', { body: 'clean body now', categories: ['general'], ...pinned });
      const cur = JSON.stringify((await dispatch('get', { id: 'ghost-entry' })).item);
      expect(cur, 'fixture: the current record no longer holds the old content').not.toMatch(/zyxghostword|ghostcat/);
      const g = await dispatch('getRevision', { id: 'ghost-entry', revision: 1 });
      expect((g.entry as Rec).body, 'the old content is readable as history').toContain('zyxghostword');
      // index_add stores categories normalized (sorted), and the snapshot is the stored record.
      expect([...((g.entry as Rec).categories as string[])].sort()).toEqual(['general', 'ghostcat']);

      for (const includeArchived of [false, true]) {
        const extra = includeArchived ? { includeArchived } : {};
        const list = await dispatch('list', extra);
        expect(list.count, `list count (includeArchived ${includeArchived})`).toBe(1);
        expect(JSON.stringify(list)).not.toContain('zyxghostword');
        const search = await dispatch('search', { q: 'zyxghostword', ...extra });
        expect(JSON.stringify(search), 'dispatch search found history').not.toContain('ghost-entry');
        const cats = await dispatch('categories', extra);
        expect(JSON.stringify(cats)).not.toContain('ghostcat');
      }
      const direct = await call('index_search', { keywords: ['zyxghostword'] });
      expect(JSON.stringify(direct), 'index_search found history').not.toContain('ghost-entry');
    });
  });
}
