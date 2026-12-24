/**
 * index_add overwrite where only `changeLog` changes (Morpheus's R3a ruling on
 * #814; addresses #668). Written red first: on main a
 * changeLog-only overwrite returns `skipped: true` and writes nothing, because
 * `changeLog` is merged into the entry but never reaches the no-op check, and an
 * equal `version` on an edit that leaves the body alone is `version_not_bumped`.
 *
 * Ruling, as pinned here:
 *  - changeLog is material: a changeLog-only overwrite is written and the
 *    displaced entry is captured as a revision.
 *  - Incoming changeLog is normalized as the write normalizes it (trimmed,
 *    entries without version+summary dropped) and compared in order on version
 *    and summary. changedAt is compared only when the incoming entry carries an
 *    ISO string; a missing one would be stamped `now` and must not defeat a no-op.
 *  - An edit that leaves the body alone: version omitted or equal = unchanged and
 *    accepted; greater = bump; lower = version_not_bumped; not semver =
 *    invalid_semver. Body edits keep today's rule.
 *
 * Rows (a)–(e) are the ruling's; the rest pin comparison detail or guard
 * existing behaviour the fix must keep. Every row runs on BOTH backends. Writes
 * go through the real index_add handler with revision capture on; reads go
 * through index_dispatch (Q-8). The revision store is read directly only as
 * ground truth.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { getHandler } from '../../../server/registry.js';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig.js';
import { forceBootstrapConfirmForTests } from '../../../services/bootstrapGating.js';
import { invalidate, ensureLoaded, touchIndexVersion, _resetIndexContextProcessLatches } from '../../../services/indexContext.js';
import { closeUsagePersistence } from '../../../services/usagePersistence.js';
import { JsonRevisionStore } from '../../../services/storage/jsonRevisionStore.js';
import { closeStoreHandles, getCatalogSqliteStore } from '../../../services/storage/storeHandles.js';
import type { IRevisionStore } from '../../../services/storage/revisionTypes.js';

type Rec = Record<string, unknown>;
type ChangeLogEntry = { version: string; changedAt: string; summary: string };

const FLAG = 'INDEX_SERVER_REVISION_HISTORY_ENABLED';
const ENV_KEYS = [FLAG, 'INDEX_SERVER_DIR', 'INDEX_SERVER_MUTATION', 'INDEX_SERVER_AUTO_SEED', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH'];
// Under the repo's tmp/ (as the S5/S6 specs): fewer Windows EPERM renames than %TEMP%.
const TMP = path.join(process.cwd(), 'tmp');

const saved: Record<string, string | undefined> = {};
let sandbox = '';
let dir = '';

async function call(tool: string, params: Rec): Promise<Rec> {
  const h = getHandler(tool);
  if (!h) throw new Error(`${tool} handler is not registered`);
  return await h(params) as Rec;
}

/** The agent's surface (Q-8): one index_dispatch call. */
const dispatch = (action: string, params: Rec = {}): Promise<Rec> => call('index_dispatch', { action, ...params });

function refresh(): void { touchIndexVersion(); invalidate(); ensureLoaded(); }

const ISO = (minute: number): string => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();

/** The stored changeLog after the fixture: two entries, both with explicit ISO changedAt. */
const STORED_LOG: ChangeLogEntry[] = [
  { version: '1.0.0', changedAt: ISO(0), summary: 'initial import' },
  { version: '1.1.0', changedAt: ISO(1), summary: 'first release' },
];
const STORED_VERSION = '1.1.0';

/** The full entry an agent round-trips; only the fields in `extra` differ from the stored record. */
const AUTHOR = (id: string, extra: Rec = {}): Rec => ({
  id, title: `T:${id}`, body: `body of ${id}`, rationale: 'old why', priority: 50, audience: 'all', requirement: 'optional', categories: ['general'], ...extra,
});

/** STORED_LOG with entry `i`'s summary replaced. */
function withSummary(i: number, summary: string): ChangeLogEntry[] {
  return STORED_LOG.map((c, k) => (k === i ? { ...c, summary } : { ...c }));
}

interface Backend {
  name: 'json' | 'sqlite';
  enter(): void;
  leave(): void;
  /** Ground truth: the backend's own revision store over the catalog. */
  revs(): IRevisionStore;
}

const BACKENDS: Backend[] = [
  {
    name: 'json',
    enter: () => {},
    leave: () => {},
    revs: () => new JsonRevisionStore(dir),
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
  },
];

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.INDEX_SERVER_AUTO_SEED = '0';
  await import('../../../services/handlers.instructions.js');
  await import('../../../services/instructions.dispatcher.js');
  forceBootstrapConfirmForTests('changelog-only-overwrite');
});

afterAll(() => {
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  reloadRuntimeConfig();
  invalidate();
});

for (const b of BACKENDS) {
  describe(`index_add changeLog-only overwrite (${b.name})`, () => {
    beforeEach(() => {
      fs.mkdirSync(TMP, { recursive: true });
      sandbox = fs.mkdtempSync(path.join(TMP, `cl-overwrite-${b.name}-`));
      dir = path.join(sandbox, 'catalog');
      fs.mkdirSync(dir);
      process.env.INDEX_SERVER_DIR = dir;
      process.env.INDEX_SERVER_MUTATION = '1';
      process.env[FLAG] = '1';
      reloadRuntimeConfig();
      b.enter();
      invalidate();
    });

    afterEach(() => {
      invalidate();
      b.leave();
      try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ }
    });

    const revNums = (id: string): number[] => b.revs().list(id).items.map(i => i.revision);

    async function current(id: string): Promise<Rec> {
      const r = await dispatch('get', { id });
      expect(r.error, JSON.stringify(r)).toBeUndefined();
      // JSON round trip: the in-process handler can hand back the live index object.
      return JSON.parse(JSON.stringify(r.item)) as Rec;
    }

    async function add(id: string, extra: Rec): Promise<Rec> {
      const r = await call('index_add', { entry: AUTHOR(id, extra), overwrite: true, lax: true });
      refresh();
      return r;
    }

    /**
     * create, then one version bump that sets STORED_LOG through a real write.
     * Leaves version 1.1.0, changeLog === STORED_LOG and one captured revision.
     */
    async function seed(id: string): Promise<Rec> {
      const c = await call('index_add', { entry: AUTHOR(id), lax: true });
      expect(c.error, JSON.stringify(c)).toBeUndefined();
      refresh();
      const u = await add(id, { version: STORED_VERSION, changeLog: STORED_LOG });
      expect(u.error, JSON.stringify(u)).toBeUndefined();
      expect(u.overwritten, 'fixture: the bump is written').toBe(true);
      const item = await current(id);
      expect(item.version, 'fixture: version').toBe(STORED_VERSION);
      expect(item.changeLog, 'fixture: the stored changeLog is exactly STORED_LOG').toEqual(STORED_LOG);
      expect(typeof item.contentRevision, 'fixture: get returns contentRevision').toBe('number');
      expect(revNums(id), 'fixture: one captured revision').toEqual([1]);
      return item;
    }

    /** Nothing was written: the record and the revision history are as `before`. */
    async function expectUnchanged(id: string, before: Rec): Promise<void> {
      const after = await current(id);
      expect(after.changeLog, 'stored changeLog unchanged').toEqual(before.changeLog);
      expect(after.version, 'stored version unchanged').toBe(before.version);
      expect(after.rationale, 'stored rationale unchanged').toBe(before.rationale);
      expect(after.contentRevision, 'contentRevision unchanged').toBe(before.contentRevision);
      expect(after.updatedAt, 'updatedAt unchanged').toBe(before.updatedAt);
      expect(revNums(id), 'no revision captured').toEqual([1]);
    }

    /** Written: the displaced entry is captured, and its changeLog and rationale are the old ones. */
    async function expectCapturedPreImage(id: string, before: Rec): Promise<void> {
      expect(revNums(id), 'the displaced entry is captured').toEqual([2, 1]);
      const pre = b.revs().get(id, 2);
      expect(pre, 'revision 2 is readable').not.toBeNull();
      const snap = pre!.snapshot as unknown as Rec;
      expect(snap.changeLog, 'the pre-image holds the old changeLog').toEqual(before.changeLog);
      expect(snap.rationale, 'the pre-image holds the old rationale').toBe(before.rationale);
      expect((await current(id)).contentRevision, 'contentRevision advanced').toBe((before.contentRevision as number) + 1);
    }

    // ── ruling rows ──────────────────────────────────────────────────────
    // Red at main: skipped:true, overwritten:false, nothing written.
    it('(a) a changeLog summary edit with version omitted is overwritten, persisted, and the pre-image holds the old changeLog', async () => {
      const before = await seed('cl-a');
      const edited = withSummary(1, 'first release (cleaned)');
      const r = await add('cl-a', { changeLog: edited });
      expect(r.error, JSON.stringify(r)).toBeUndefined();
      expect(r.skipped, 'a changeLog-only edit is not a no-op').toBe(false);
      expect(r.overwritten).toBe(true);
      const after = await current('cl-a');
      expect(after.changeLog, 'the edited changeLog is persisted').toEqual(edited);
      expect(after.version, 'no bump is needed or applied').toBe(STORED_VERSION);
      await expectCapturedPreImage('cl-a', before);
    });

    // Red at main: skipped:true (changeLog never compared; equal version is no change).
    it('(b) the same edit with version equal to the stored one is overwritten, not version_not_bumped', async () => {
      const before = await seed('cl-b');
      const edited = withSummary(1, 'first release (cleaned)');
      const r = await add('cl-b', { version: STORED_VERSION, changeLog: edited });
      expect(r.error, JSON.stringify(r)).toBeUndefined();
      expect(r.skipped).toBe(false);
      expect(r.overwritten).toBe(true);
      const after = await current('cl-b');
      expect(after.changeLog).toEqual(edited);
      expect(after.version).toBe(STORED_VERSION);
      await expectCapturedPreImage('cl-b', before);
    });

    // Guard (passes at main: changeLog is ignored). Red under a raw, un-normalized compare (Morpheus's
    // one-line attempt) and under the mutant that compares changedAt when the incoming entry has none.
    it('(c) an identical changeLog with extra whitespace and one entry without changedAt, version equal, is skipped', async () => {
      const before = await seed('cl-c');
      const resent = [
        { version: ' 1.0.0 ', summary: '  initial import  ' },
        { version: '1.1.0', changedAt: ISO(1), summary: 'first release\t' },
      ];
      const r = await add('cl-c', { version: STORED_VERSION, changeLog: resent });
      expect(r.error, JSON.stringify(r)).toBeUndefined();
      expect(r.skipped, 'normalizes equal to the stored changeLog: a no-op').toBe(true);
      expect(r.overwritten).toBe(false);
      await expectUnchanged('cl-c', before);
    });

    it('(c) the same re-send with version omitted is skipped', async () => {
      const before = await seed('cl-c2');
      const resent = [
        { version: '1.0.0', summary: 'initial import ' },
        { version: ' 1.1.0', changedAt: ISO(1), summary: 'first release' },
      ];
      const r = await add('cl-c2', { changeLog: resent });
      expect(r.error, JSON.stringify(r)).toBeUndefined();
      expect(r.skipped).toBe(true);
      await expectUnchanged('cl-c2', before);
    });

    // Guard (passes at main): a lower version on a non-body edit is still refused, and nothing is written.
    it('(d) a changeLog edit with a lower version is version_not_bumped and writes nothing', async () => {
      const before = await seed('cl-d');
      const r = await add('cl-d', { version: '1.0.5', changeLog: withSummary(1, 'first release (cleaned)') });
      expect(r.error).toBe('version_not_bumped');
      await expectUnchanged('cl-d', before);
    });

    // Red at main: version_not_bumped (an equal version on a non-body edit is read as a bump request).
    it('(e) a rationale-only edit with an equal version is overwritten', async () => {
      const before = await seed('cl-e');
      const r = await add('cl-e', { version: STORED_VERSION, rationale: 'new why' });
      expect(r.error, JSON.stringify(r)).toBeUndefined();
      expect(r.skipped).toBe(false);
      expect(r.overwritten).toBe(true);
      const after = await current('cl-e');
      expect(after.rationale).toBe('new why');
      expect(after.version).toBe(STORED_VERSION);
      expect(after.changeLog, 'no bump: the changeLog is not appended to').toEqual(STORED_LOG);
      await expectCapturedPreImage('cl-e', before);
    });

    // ── comparison detail (ruling §2) ────────────────────────────────────
    // Red at main: skipped:true. An incoming ISO changedAt is compared; red under a mutant that never compares it.
    it('an incoming ISO changedAt that differs from the stored one is a change', async () => {
      const before = await seed('cl-ts');
      const edited = STORED_LOG.map((c, k) => (k === 0 ? { ...c, changedAt: ISO(30) } : { ...c }));
      const r = await add('cl-ts', { changeLog: edited });
      expect(r.error, JSON.stringify(r)).toBeUndefined();
      expect(r.overwritten).toBe(true);
      expect((await current('cl-ts')).changeLog).toEqual(edited);
      await expectCapturedPreImage('cl-ts', before);
    });

    // Red at main: skipped:true. Entries compare in order; red under a set/sorted compare.
    it('the same entries in a different order are a change', async () => {
      const before = await seed('cl-ord');
      const r = await add('cl-ord', { changeLog: [{ ...STORED_LOG[1] }, { ...STORED_LOG[0] }] });
      expect(r.error, JSON.stringify(r)).toBeUndefined();
      expect(r.overwritten).toBe(true);
      await expectCapturedPreImage('cl-ord', before);
    });

    // ── guards on existing behaviour ─────────────────────────────────────
    it('guard: a plain re-send of the stored entry (version and changeLog as get returns them) is skipped', async () => {
      const before = await seed('cl-rs');
      const r = await add('cl-rs', { version: before.version, changeLog: before.changeLog });
      expect(r.error, JSON.stringify(r)).toBeUndefined();
      expect(r.skipped).toBe(true);
      await expectUnchanged('cl-rs', before);
    });

    // Every other row's stored changeLog went through repairChangeLog on write, so a compare that skips
    // normalizing the STORED side cannot be told apart. index_import stores changeLog as sent: red under
    // that mutant (m7), because the normalized incoming list no longer equals the raw stored one.
    it('guard: a plain re-send of an imported, un-normalized changeLog is skipped', async () => {
      const raw = [
        { version: '1.0.0', changedAt: ISO(0), summary: '  initial import  ' },
        { version: '1.0.1', changedAt: ISO(2), summary: '   ' },
        { version: '1.1.0', changedAt: ISO(1), summary: 'first release\t' },
      ];
      const imp = await call('index_import', { entries: [AUTHOR('cl-raw', { version: STORED_VERSION, changeLog: raw })], mode: 'overwrite' });
      refresh();
      expect(imp.error, JSON.stringify(imp)).toBeUndefined();
      expect(imp.imported, `fixture: the import is written ${JSON.stringify(imp)}`).toBe(1);
      const before = await current('cl-raw');
      expect(before.changeLog, 'fixture: the stored changeLog is raw (padded, with an entry the rule drops)').toEqual(raw);
      const revsBefore = revNums('cl-raw');
      const r = await add('cl-raw', { version: before.version, changeLog: before.changeLog });
      expect(r.error, JSON.stringify(r)).toBeUndefined();
      expect(r.skipped, 'the stored side is normalized too: a no-op').toBe(true);
      expect(r.overwritten).toBe(false);
      const after = await current('cl-raw');
      expect(after.changeLog, 'stored changeLog unchanged').toEqual(raw);
      expect(after.contentRevision, 'contentRevision unchanged').toBe(before.contentRevision);
      expect(after.updatedAt, 'updatedAt unchanged').toBe(before.updatedAt);
      expect(revNums('cl-raw'), 'no revision captured').toEqual(revsBefore);
    });

    it('guard: a plain re-send with no version and no changeLog is skipped', async () => {
      const before = await seed('cl-rs2');
      const r = await add('cl-rs2', {});
      expect(r.error, JSON.stringify(r)).toBeUndefined();
      expect(r.skipped).toBe(true);
      await expectUnchanged('cl-rs2', before);
    });

    it('guard: a changeLog edit with a higher version is a bump', async () => {
      const before = await seed('cl-up');
      const edited = [...STORED_LOG, { version: '1.2.0', changedAt: ISO(5), summary: 'second release' }];
      const r = await add('cl-up', { version: '1.2.0', changeLog: edited });
      expect(r.error, JSON.stringify(r)).toBeUndefined();
      expect(r.overwritten).toBe(true);
      const after = await current('cl-up');
      expect(after.version).toBe('1.2.0');
      expect(after.changeLog).toEqual(edited);
      await expectCapturedPreImage('cl-up', before);
    });

    it('guard: a changeLog edit with a non-semver version is invalid_semver and writes nothing', async () => {
      const before = await seed('cl-sv');
      const r = await add('cl-sv', { version: 'one.two', changeLog: withSummary(1, 'first release (cleaned)') });
      expect(r.error).toBe('invalid_semver');
      await expectUnchanged('cl-sv', before);
    });

    it('guard: a body edit with an equal version is still version_not_bumped', async () => {
      const before = await seed('cl-body');
      const r = await add('cl-body', { version: STORED_VERSION, body: 'a different body' });
      expect(r.error).toBe('version_not_bumped');
      await expectUnchanged('cl-body', before);
      expect((await current('cl-body')).body).toBe('body of cl-body');
    });

    it('guard: a rationale-only edit with version omitted is overwritten', async () => {
      const before = await seed('cl-rat');
      const r = await add('cl-rat', { rationale: 'new why' });
      expect(r.error, JSON.stringify(r)).toBeUndefined();
      expect(r.overwritten).toBe(true);
      expect((await current('cl-rat')).rationale).toBe('new why');
      await expectCapturedPreImage('cl-rat', before);
    });
  });
}
