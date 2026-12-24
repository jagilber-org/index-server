/**
 * Epic #668 S7: restore/rollback and archive/purge integration on both
 * backends (design §8, §8.1, §8.2, §8.3, §9, §11.4, §11.5, §14 S7; plan S7;
 * Morpheus T1–T8 and the S6/S8 rulings). Written red first (TS-8): Trinity
 * implements on this branch.
 *
 * Every row runs unconditionally on BOTH backends (JSON and SQLite). History is
 * built through the REAL write handlers with capture on (TS-7) and driven only
 * through index_dispatch, the agent's own surface (Q-8). The revision store,
 * the SQLite tables and the JSON tree are read directly only as ground truth.
 * Each row checks its fixture first, so a red row names the missing S7
 * behaviour, not a broken setup.
 *
 *  restoreRevision  a FORWARD revision (1 + high-water), never a rewind; the
 *                   displaced current is captured as `restore-revision`; content
 *                   from the snapshot except version (bumped) and changeLog
 *                   (appended); createdAt kept, updatedAt now; CAS on
 *                   expectedRevision or expectedCurrentHash; `noop` on identical
 *                   content; notFound for a pruned or unknown revision; `archived`
 *                   for an archived current; a tombstone re-created with
 *                   expectedRevision 0; semanticSummary follows the restored body
 *  lifecycle        archive keeps history + `archived` event; reject-mode restore
 *                   adds no revision + `restored` event; overwrite-mode restore
 *                   captures the displaced active; default remove keeps history
 *                   (`removed` event, historyRetained)
 *  erasure          explicit remove purge, purge:true and purgeArchive erase
 *                   history and events (historyErased, verified); pruneRevisions
 *                   purgeAll on a live, archived and tombstoned id erases history
 *                   only; the high-water record survives and numbering continues;
 *                   no orphans in revisions, events, FTS or the JSON journal; the
 *                   dry run equals the real run; no history backup by default
 *  pruneRevisions   dryRun required; S8's runPass (the same `pruned` anchor, the
 *                   same plan as S8's dry run); keepLatest / before, alone and
 *                   together; a catalog-wide override needs confirm:true, a plain
 *                   catalog-wide policy pass does not
 *  audit            one row per real mutation under an auditActions.ts constant,
 *                   none for a dry run, noop, refusal or blocked call; rows carry
 *                   ids, revisions and counts, never content
 *  archive reason   the archive handler itself enforces ARCHIVE_REASONS (D5)
 *  id safety        traversal and malformed ids are refused and delete nothing
 *  MUTATION=0       every S7 mutation is refused and writes nothing
 *  flag off         purge still erases history (§8.3)
 *
 * The published surface (enum, budget, admin-tier schemas, wording) is in
 * revisionMutationSurface.spec.ts.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import type { DatabaseSync } from 'node:sqlite';
import { getHandler } from '../../../server/registry.js';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig.js';
import { forceBootstrapConfirmForTests } from '../../../services/bootstrapGating.js';
import { invalidate, ensureLoaded, touchIndexVersion, _resetIndexContextProcessLatches } from '../../../services/indexContext.js';
import { closeUsagePersistence } from '../../../services/usagePersistence.js';
import { readAuditEntries, resetAuditLogCache } from '../../../services/auditLog.js';
import { bumpVersion } from '../../../services/handlers/instructions.shared.js';
import { JsonRevisionStore } from '../../../services/storage/jsonRevisionStore.js';
import { JsonFileStore } from '../../../services/storage/jsonFileStore.js';
import { closeStoreHandles, getCatalogSqliteStore } from '../../../services/storage/storeHandles.js';
import { journalDir, revisionFile, revisionFileName, revisionIdDir } from '../../../services/storage/revisionPaths.js';
import { pruneRevisions as s8Prune } from '../../../services/storage/revisionRetention.js';
import { purgeAllHistory, purgeArchivedWithHistory, removeRecord, type HistoryErasure } from '../../../services/storage/revisionLifecycle.js';
import { contentHash } from '../../../services/storage/contentRevision.js';
import { AUDIT_ACTIONS } from '../../../services/auditActions.js';
import { guardToolInvocation } from '../../../server/toolInvocationGuard.js';
import { ARCHIVE_REASONS, type InstructionEntry } from '../../../models/instruction.js';
import type { IRevisionStore, RevisionEvent } from '../../../services/storage/revisionTypes.js';
import type { IInstructionStore } from '../../../services/storage/types.js';

type Rec = Record<string, unknown>;

const FLAG = 'INDEX_SERVER_REVISION_HISTORY_ENABLED';
const POLICY_KEYS = ['INDEX_SERVER_REVISION_MAX_PER_ENTRY', 'INDEX_SERVER_REVISION_RETENTION_DAYS', 'INDEX_SERVER_REVISION_HARD_CAP_PER_ENTRY'];
const ENV_KEYS = [FLAG, 'INDEX_SERVER_DIR', 'INDEX_SERVER_MUTATION', 'INDEX_SERVER_AUTO_SEED', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH',
  'INDEX_SERVER_AUDIT_LOG', 'INDEX_SERVER_BACKUPS_DIR', 'INDEX_SERVER_MAX_BULK_DELETE', ...POLICY_KEYS];
// Under the repo's tmp/ (as the S5/S6 specs): fewer Windows EPERM renames than %TEMP%.
const TMP = path.join(process.cwd(), 'tmp');
/** Ids that must never reach the revision tree (§6.1): traversal, separators, case, the tree's own names, empty and blank (D10). */
const BAD_IDS = ['../outside', '../../outside', '..\\outside', 'x/../../outside', 'UPPER', '.revisions', '_hwm', '', '   '];

/**
 * D8 (Morpheus on #811): the S7 audit action names come from auditActions.ts (A-5), never inline strings.
 * Read through an index so the spec compiles before the constants exist; `auditAction` fails the row by name.
 * Their values are pinned in revisionMutationSurface.spec.ts.
 */
function auditAction(key: 'RESTORE_REVISION' | 'PRUNE_REVISIONS'): string {
  const v = (AUDIT_ACTIONS as Record<string, string>)[key];
  if (v === undefined) throw new Error(`AUDIT_ACTIONS.${key} is not defined in auditActions.ts (D8)`);
  return v;
}

const saved: Record<string, string | undefined> = {};
let sandbox = '';
let dir = '';

function setEnv(k: string, v: string | undefined): void { if (v === undefined) delete process.env[k]; else process.env[k] = v; reloadRuntimeConfig(); }
function setFlag(on: boolean): void { setEnv(FLAG, on ? '1' : '0'); }

async function call(tool: string, params: Rec): Promise<Rec> {
  const h = getHandler(tool);
  if (!h) throw new Error(`${tool} handler is not registered`);
  return await h(params) as Rec;
}

/** The agent's surface (Q-8): one index_dispatch call. */
const dispatch = (action: string, params: Rec = {}): Promise<Rec> => call('index_dispatch', { action, ...params });

function refresh(): void { touchIndexVersion(); invalidate(); ensureLoaded(); }

/** A one-token marker unique to `id` and `tag`, so FTS and audit scans can look for this content and nothing else. */
const marker = (id: string, tag: string): string => `zq${id.replace(/[^a-z0-9]/g, '')}${tag}mk`;

const AUTHOR = (id: string, extra: Rec = {}): Rec => ({ id, title: `T:${id}`, body: `body of ${id}`, priority: 50, audience: 'all', requirement: 'optional', categories: ['general'], ...extra });

async function create(id: string, extra: Rec = {}): Promise<Rec> {
  const r = await call('index_add', { entry: AUTHOR(id, extra), lax: true });
  expect(r.error, JSON.stringify(r)).toBeUndefined();
  refresh();
  return r;
}

/** A material change through add-overwrite: captures the displaced revision when the flag is on. */
async function overwrite(id: string, extra: Rec): Promise<Rec> {
  const r = await call('index_add', { entry: AUTHOR(id, extra), overwrite: true, lax: true });
  expect(r.error, JSON.stringify(r)).toBeUndefined();
  refresh();
  return r;
}

async function current(id: string, includeArchived = false): Promise<InstructionEntry | null> {
  const r = await dispatch('get', { id, ...(includeArchived ? { includeArchived: true } : {}) });
  return (r.item as InstructionEntry | undefined) ?? null;
}

async function mut(action: string, params: Rec): Promise<Rec> {
  const r = await dispatch(action, params);
  refresh();
  return r;
}

/** Audit rows that name `id`. */
function auditFor(id: string): Array<{ action: string; ids?: string[]; meta?: Rec }> {
  resetAuditLogCache();
  return (readAuditEntries(100_000).entries as Array<{ action: string; ids?: string[]; meta?: Rec }>).filter(e => e.ids?.includes(id));
}

function auditText(): string {
  const file = process.env.INDEX_SERVER_AUDIT_LOG!;
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

/** Every file under `root` (posix, relative). */
function files(root: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    if (!fs.existsSync(d)) return;
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) walk(full); else out.push(path.relative(root, full).split(path.sep).join('/'));
    }
  };
  walk(root);
  return out;
}

interface Orphans { revisions: number; events: number; fts: string[]; journal: number }

interface Backend {
  name: 'json' | 'sqlite';
  enter(): void;
  leave(): void;
  /** Ground truth: the backend's own revision store over the catalog. */
  revs(): IRevisionStore;
  /** The catalog store, for S8's own dry run. */
  catalog(): IInstructionStore;
  /** The persisted high-water record of an id, or null when there is none. */
  hwm(id: string): number | null;
  /** What is left of an id's history anywhere the backend keeps it. `ftsMarker` is searched in the FTS index (SQLite). */
  orphans(id: string, ftsMarker: string): Orphans;
  /** Set a kept revision's capturedAt (fixture ageing; capturedAt is outside every hash). */
  age(id: string, revision: number, iso: string): void;
}

function sqliteDb(): DatabaseSync {
  const s = getCatalogSqliteStore(dir, { open: true });
  if (!s) throw new Error('the SQLite catalog store did not open: the row is not running on the SQLite backend');
  return (s as unknown as { db: DatabaseSync }).db;
}

const BACKENDS: Backend[] = [
  {
    name: 'json',
    enter: () => {},
    leave: () => {},
    revs: () => new JsonRevisionStore(dir),
    catalog: () => new JsonFileStore(dir),
    hwm: (id) => {
      const f = path.join(dir, '.revisions', '_hwm', id);
      return fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8').trim()) : null;
    },
    orphans: (id) => {
      const idDir = revisionIdDir(dir, id);
      const left = files(idDir);
      const intents = files(journalDir(dir)).filter(f => f.endsWith('.json'))
        .filter(f => { try { return JSON.parse(fs.readFileSync(path.join(journalDir(dir), f), 'utf8')).id === id; } catch { return true; } });
      return {
        revisions: left.filter(f => /^\d+\.json$/.test(f)).length,
        events: left.filter(f => f.startsWith('events')).length,
        fts: [],
        journal: intents.length,
      };
    },
    age: (id, revision, iso) => {
      const f = revisionFile(dir, id, revision);
      const rec = JSON.parse(fs.readFileSync(f, 'utf8')) as Rec;
      rec.capturedAt = iso;
      fs.writeFileSync(f, JSON.stringify(rec));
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
    catalog: () => {
      const s = getCatalogSqliteStore(dir, { open: true });
      if (!s) throw new Error('the SQLite catalog store did not open');
      return s;
    },
    hwm: (id) => {
      const row = sqliteDb().prepare('SELECT max_revision AS m FROM instruction_revision_hwm WHERE instruction_id = ?').get(id) as { m: number } | undefined;
      return row ? Number(row.m) : null;
    },
    orphans: (id, ftsMarker) => {
      const db = sqliteDb();
      const n = (sql: string): number => Number((db.prepare(sql).get(id) as { n: number }).n);
      return {
        revisions: n('SELECT COUNT(*) AS n FROM instruction_revisions WHERE instruction_id = ?'),
        events: n('SELECT COUNT(*) AS n FROM instruction_revision_events WHERE instruction_id = ?'),
        fts: (db.prepare('SELECT id FROM instructions_fts WHERE instructions_fts MATCH ?').all(ftsMarker) as Array<{ id: string }>).map(r => r.id),
        journal: 0,
      };
    },
    age: (id, revision, iso) => {
      sqliteDb().prepare('UPDATE instruction_revisions SET captured_at = ? WHERE instruction_id = ? AND revision = ?').run(iso, id, revision);
    },
  },
];

const ISO = (minute: number): string => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.INDEX_SERVER_AUTO_SEED = '0';
  await import('../../../services/handlers.instructions.js');
  await import('../../../services/instructions.dispatcher.js');
  forceBootstrapConfirmForTests('s7-restore-purge');
});

afterAll(() => {
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  reloadRuntimeConfig();
  resetAuditLogCache();
  invalidate();
});

for (const b of BACKENDS) {
  describe(`S7 #668 restore, archive and purge integration (${b.name})`, () => {
    beforeEach(() => {
      fs.mkdirSync(TMP, { recursive: true });
      // The catalog sits one level down so "outside the catalog" is still a directory this test owns.
      sandbox = fs.mkdtempSync(path.join(TMP, `s7-${b.name}-`));
      dir = path.join(sandbox, 'catalog');
      fs.mkdirSync(dir);
      process.env.INDEX_SERVER_DIR = dir;
      process.env.INDEX_SERVER_MUTATION = '1';
      process.env.INDEX_SERVER_AUDIT_LOG = path.join(sandbox, 'audit.jsonl');
      process.env.INDEX_SERVER_BACKUPS_DIR = path.join(sandbox, 'backups');
      for (const k of [...POLICY_KEYS, 'INDEX_SERVER_MAX_BULK_DELETE']) delete process.env[k];
      setFlag(true);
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

    const revNums = (id: string): number[] => b.revs().list(id).items.map(i => i.revision);
    const events = (id: string): RevisionEvent[] => b.revs().listEvents(id);

    /** create + two add-overwrites: history [2, 1] (revision k holds body "v<k-1> ..."), current at 3 with body v2. */
    async function threeStates(id: string): Promise<InstructionEntry> {
      await create(id, { body: `v0 ${marker(id, 'a')}`, title: `T:${id} v0`, semanticSummary: `summary v0 of ${id}` });
      await overwrite(id, { body: `v1 ${marker(id, 'b')}`, title: `T:${id} v1`, semanticSummary: `summary v1 of ${id}` });
      await overwrite(id, { body: `v2 ${marker(id, 'c')}`, title: `T:${id} v2`, semanticSummary: `summary v2 of ${id}` });
      expect(revNums(id), 'fixture: two captures through real writes').toEqual([2, 1]);
      const cur = await current(id);
      expect(cur?.contentRevision, 'fixture: current at 3').toBe(3);
      return cur!;
    }

    /** create + five add-overwrites: history 5..1, current at 6. */
    async function fiveRevisions(id: string): Promise<void> {
      await create(id, { body: `v0 ${marker(id, 'v0')}` });
      for (let i = 1; i <= 5; i++) await overwrite(id, { body: `v${i} ${marker(id, `v${i}`)}` });
      expect(revNums(id), 'fixture: five captures through real writes').toEqual([5, 4, 3, 2, 1]);
    }

    // ── restoreRevision: the contract ────────────────────────────────────
    describe('restoreRevision', () => {
      it('creates a FORWARD revision (1 + high-water) with the snapshot content, capturing the displaced current as restore-revision', async () => {
        const before = await threeStates('rr1');
        const r = await mut('restoreRevision', { id: 'rr1', revision: 1, expectedRevision: 3, reason: 'roll back v2' });
        expect(r.error, JSON.stringify(r)).toBeUndefined();
        expect(r).toMatchObject({ id: 'rr1', restoredFrom: 1, contentRevision: 4, changed: true });
        const after = await current('rr1');
        expect(after?.contentRevision, 'never a rewind: 1 + high-water').toBe(4);
        expect(after?.body).toBe(`v0 ${marker('rr1', 'a')}`);
        expect(after?.title).toBe('T:rr1 v0');
        expect(r.version).toBe(after?.version);
        // The displaced current (revision 3, body v2) is now history, marked restore-revision.
        expect(revNums('rr1')).toEqual([3, 2, 1]);
        const displaced = b.revs().get('rr1', 3);
        expect(displaced?.mutationType).toBe('restore-revision');
        expect(displaced?.snapshot.body).toBe(before.body);
        // Through the agent's surface: the restored current differs from the snapshot only in version and changeLog.
        const diff = await dispatch('diffRevisions', { id: 'rr1', from: 1, to: 'current' });
        expect(diff.error, JSON.stringify(diff)).toBeUndefined();
        expect((diff.body as Rec).changed).toBe(false);
        expect((diff.fields as Rec[]).map(f => f.field).filter(f => f !== 'version' && f !== 'changeLog')).toEqual([]);
      });

      it('bumps version (default patch, or the bump given) and appends one changeLog line; never rewinds either (§9, T3/B5)', async () => {
        const before = await threeStates('rr2');
        const prior = before.changeLog ?? [];
        const r = await mut('restoreRevision', { id: 'rr2', revision: 1, expectedRevision: 3, reason: 'bad edit' });
        expect(r.error, JSON.stringify(r)).toBeUndefined();
        const after = (await current('rr2'))!;
        expect(after.version).toBe(bumpVersion(before.version, 'patch'));
        expect(after.changeLog?.slice(0, prior.length), 'the current changeLog is kept, not the snapshot\'s').toEqual(prior);
        expect(after.changeLog?.length).toBe(prior.length + 1);
        expect(after.changeLog?.[prior.length]).toMatchObject({ version: after.version, summary: 'restoreRevision r1: bad edit' });
        expect(Number.isFinite(Date.parse(String(after.changeLog?.[prior.length]?.changedAt)))).toBe(true);
        expect(after.createdAt, 'createdAt is kept from the current record (T3)').toBe(before.createdAt);
        expect(Date.parse(String(after.updatedAt))).toBeGreaterThanOrEqual(Date.parse(String(before.updatedAt)));

        const minor = await mut('restoreRevision', { id: 'rr2', revision: 2, expectedRevision: 4, reason: 'again', bump: 'minor' });
        expect(minor.error, JSON.stringify(minor)).toBeUndefined();
        expect((await current('rr2'))!.version).toBe(bumpVersion(after.version, 'minor'));
      });

      it('accepts expectedCurrentHash (the projection hash listRevisions reports) in place of expectedRevision', async () => {
        await threeStates('rr3');
        const listed = await dispatch('listRevisions', { id: 'rr3' });
        const hash = (listed.current as Rec).projectionHash as string;
        expect(hash, 'fixture: listRevisions reports the projection hash').toBe(contentHash((await current('rr3'))!));
        const r = await mut('restoreRevision', { id: 'rr3', revision: 1, expectedCurrentHash: hash, reason: 'by hash' });
        expect(r.error, JSON.stringify(r)).toBeUndefined();
        expect((await current('rr3'))?.contentRevision).toBe(4);
      });

      const STALE_HASH = '0'.repeat(64);
      /** `pre` may name the live projection hash as 'LIVE'; it is resolved after the fixture is built. */
      it.each([
        ['a stale expectedRevision', { expectedRevision: 2 }, { expectedRevision: 2, actualRevision: 3 }],
        // D1: actualRevision on BOTH forms, so an agent retrying after a hash conflict has it.
        ['a stale expectedCurrentHash', { expectedCurrentHash: STALE_HASH }, { expectedCurrentHash: STALE_HASH, actualRevision: 3 }],
        ['expectedRevision 0 on a live id', { expectedRevision: 0 }, { expectedRevision: 0, actualRevision: 3 }],
        // D1: both supplied -> both checked; either mismatch refuses.
        ['both supplied: matching expectedRevision, stale expectedCurrentHash', { expectedRevision: 3, expectedCurrentHash: STALE_HASH }, { actualRevision: 3 }],
        ['both supplied: stale expectedRevision, matching expectedCurrentHash', { expectedRevision: 2, expectedCurrentHash: 'LIVE' }, { actualRevision: 3 }],
      ])('CAS conflict: %s -> precondition_failed, nothing written, no audit row', async (_name, pre, shape) => {
        const before = await threeStates('rr4');
        const live = contentHash(before);
        const resolved = Object.fromEntries(Object.entries(pre).map(([k, v]) => [k, v === 'LIVE' ? live : v]));
        expect(live, 'fixture: the stale hash is not the live one').not.toBe(STALE_HASH);
        const auditBefore = auditFor('rr4');
        const r = await mut('restoreRevision', { id: 'rr4', revision: 1, reason: 'stale', ...resolved });
        expect(r).toMatchObject({ error: 'precondition_failed', ...shape });
        const after = await current('rr4');
        expect(after?.contentRevision).toBe(3);
        expect(after?.body).toBe(before.body);
        expect(after?.version).toBe(before.version);
        expect(revNums('rr4')).toEqual([2, 1]);
        expect(events('rr4')).toEqual([]);
        expect(auditFor('rr4'), 'no audit row for a refused restore (D8)').toEqual(auditBefore);
      });

      it('both supplied and both matching: the restore proceeds (D1)', async () => {
        const before = await threeStates('rr4b');
        const r = await mut('restoreRevision', { id: 'rr4b', revision: 1, expectedRevision: 3, expectedCurrentHash: contentHash(before), reason: 'both match' });
        expect(r.error, JSON.stringify(r)).toBeUndefined();
        expect((await current('rr4b'))?.contentRevision).toBe(4);
      });

      it.each([
        ['no precondition', { reason: 'r' }],
        ['no reason', { expectedRevision: 3 }],
        ['an empty reason', { expectedRevision: 3, reason: '' }],
        ['a reason over 500 chars', { expectedRevision: 3, reason: 'x'.repeat(501) }],
        ['revision 0', { expectedRevision: 3, reason: 'r', revision: 0 }],
        ['a fractional revision', { expectedRevision: 3, reason: 'r', revision: 1.5 }],
        ['a string revision', { expectedRevision: 3, reason: 'r', revision: '1' }],
        ['an unknown bump', { expectedRevision: 3, reason: 'r', bump: 'huge' }],
      ])('invalid_params for %s; nothing written', async (_name, params) => {
        await threeStates('rr5');
        const r = await mut('restoreRevision', { id: 'rr5', revision: 1, ...params });
        expect(r.error, JSON.stringify(r)).toBe('invalid_params');
        expect((await current('rr5'))?.contentRevision).toBe(3);
        expect(revNums('rr5')).toEqual([2, 1]);
      });

      it('a revision that was never captured, or was pruned, is notFound; nothing written', async () => {
        await threeStates('rr6');
        const never = await mut('restoreRevision', { id: 'rr6', revision: 99, expectedRevision: 3, reason: 'r' });
        expect(never).toMatchObject({ notFound: true, id: 'rr6', revision: 99 });
        expect(never.contentRevision).toBeUndefined();
        // The current revision is not a kept revision either.
        expect(await mut('restoreRevision', { id: 'rr6', revision: 3, expectedRevision: 3, reason: 'r' })).toMatchObject({ notFound: true, revision: 3 });
        expect(b.revs().pruneThrough('rr6', 1), 'fixture: revision 1 pruned').toBe(1);
        const pruned = await mut('restoreRevision', { id: 'rr6', revision: 1, expectedRevision: 3, reason: 'r' });
        expect(pruned).toMatchObject({ notFound: true, id: 'rr6', revision: 1 });
        expect((await current('rr6'))?.contentRevision).toBe(3);
        expect(revNums('rr6')).toEqual([2]);
      });

      it('an unknown id is notFound; nothing written', async () => {
        const r = await mut('restoreRevision', { id: 'nobody-here', revision: 1, expectedRevision: 0, reason: 'r' });
        expect(r).toMatchObject({ notFound: true, id: 'nobody-here' });
        expect(b.revs().list('nobody-here').total).toBe(0);
        expect(await current('nobody-here')).toBeNull();
      });

      it('restoring content identical to the current is a no-op: error "noop", no revision, no version bump, no event, no audit row (§9, D2, D8)', async () => {
        await create('rr7', { body: 'same body', title: 'T:rr7 same' });
        await overwrite('rr7', { body: 'other body', title: 'T:rr7 other' });
        await overwrite('rr7', { body: 'same body', title: 'T:rr7 same' });
        expect(revNums('rr7'), 'fixture').toEqual([2, 1]);
        const before = (await current('rr7'))!;
        expect(before.body, 'fixture: current content equals revision 1').toBe(b.revs().get('rr7', 1)?.snapshot.body);
        const eventsBefore = events('rr7');
        const auditBefore = auditFor('rr7');
        const r = await mut('restoreRevision', { id: 'rr7', revision: 1, expectedRevision: 3, reason: 'nothing to do' });
        expect(events('rr7'), 'a noop appends no event').toEqual(eventsBefore);
        expect(auditFor('rr7'), 'a noop writes no audit row').toEqual(auditBefore);
        expect(r.error, JSON.stringify(r)).toBe('noop');
        const after = (await current('rr7'))!;
        expect(after.contentRevision).toBe(3);
        expect(after.version).toBe(before.version);
        expect(after.changeLog ?? []).toEqual(before.changeLog ?? []);
        expect(revNums('rr7')).toEqual([2, 1]);
      });

      // D4: `archived` with or without includeArchived (a read-visibility flag); never notFound, which would invite a re-create.
      it.each([
        ['with includeArchived', { includeArchived: true }],
        ['without includeArchived', {}],
      ])('an archived current is refused with error "archived" %s (restore it from the archive first); nothing written', async (_name, flag) => {
        await threeStates('rr8');
        expect((await mut('archive', { ids: ['rr8'] })).archived, 'fixture: archived').toBe(1);
        const eventsBefore = events('rr8');
        const r = await mut('restoreRevision', { id: 'rr8', revision: 1, expectedRevision: 3, reason: 'r', ...flag });
        expect(r.error, JSON.stringify(r)).toBe('archived');
        expect(r.notFound, 'archived, not notFound').toBeUndefined();
        expect((await current('rr8', true))?.contentRevision).toBe(3);
        expect(await current('rr8'), 'still not active').toBeNull();
        expect(revNums('rr8')).toEqual([2, 1]);
        expect(events('rr8')).toEqual(eventsBefore);
      });

      it('re-creates a tombstoned id with expectedRevision 0: 1 + high-water, snapshot version bumped, snapshot createdAt (§8.2, T3)', async () => {
        await threeStates('rr9');
        const removed = await mut('remove', { ids: ['rr9'] }); // default mode keeps history (§8.1)
        expect(removed.errorCount ?? 0, JSON.stringify(removed)).toBe(0);
        expect(await current('rr9'), 'fixture: no current record').toBeNull();
        const snap = b.revs().get('rr9', 1);
        expect(snap, 'fixture: the default remove kept history (S7 §8.1)').not.toBeNull();
        const hw = Math.max(...revNums('rr9'));
        expect(await mut('restoreRevision', { id: 'rr9', revision: 1, expectedRevision: 2, reason: 'r' }), 'a tombstone has no current revision').toMatchObject({ error: 'precondition_failed' });
        const r = await mut('restoreRevision', { id: 'rr9', revision: 1, expectedRevision: 0, reason: 'bring it back' });
        expect(r.error, JSON.stringify(r)).toBeUndefined();
        const after = (await current('rr9'))!;
        expect(after.contentRevision).toBe(hw + 1);
        expect(after.body).toBe(snap!.snapshot.body);
        expect(after.version).toBe(bumpVersion(snap!.snapshot.version, 'patch'));
        expect(after.createdAt).toBe(snap!.snapshot.createdAt);
      });

      it('the live semanticSummary is the restored snapshot\'s, not the displaced one\'s (explicit summaries)', async () => {
        await threeStates('rs1');
        const r = await mut('restoreRevision', { id: 'rs1', revision: 1, expectedRevision: 3, reason: 'r' });
        expect(r.error, JSON.stringify(r)).toBeUndefined();
        const after = (await current('rs1'))!;
        expect(after.semanticSummary).toBe('summary v0 of rs1');
        expect(after.semanticSummary).not.toBe('summary v2 of rs1');
      });

      it('the live semanticSummary matches the restored body when summaries were derived (needs #810)', async () => {
        await create('rs2', { body: 'Alpha restores cleanly. First body of rs2.' });
        await overwrite('rs2', { body: 'Bravo replaces it entirely. Second body of rs2.' });
        const r1 = b.revs().get('rs2', 1)!;
        const displaced = (await current('rs2'))!;
        expect(displaced.semanticSummary, 'fixture: after a body change the derived summary changed too (#810 must be merged)').not.toBe(r1.snapshot.semanticSummary);
        const r = await mut('restoreRevision', { id: 'rs2', revision: 1, expectedRevision: 2, reason: 'r' });
        expect(r.error, JSON.stringify(r)).toBeUndefined();
        const after = (await current('rs2'))!;
        expect(after.body).toBe(r1.snapshot.body);
        expect(after.semanticSummary).toBe(r1.snapshot.semanticSummary);
        expect(after.semanticSummary).not.toBe(displaced.semanticSummary);
      });

      it('writes one audit row after commit, action AUDIT_ACTIONS.RESTORE_REVISION, with id, revisions and opId, and no content', async () => {
        await threeStates('ra1');
        const auditBefore = auditFor('ra1');
        const r = await mut('restoreRevision', { id: 'ra1', revision: 1, expectedRevision: 3, reason: 'audit me' });
        expect(r.error, JSON.stringify(r)).toBeUndefined();
        const added = auditFor('ra1').slice(auditBefore.length);
        expect(added.map(e => e.action), 'exactly one row for one real restore (D8)').toEqual([auditAction('RESTORE_REVISION')]);
        const rows = added;
        expect(rows[0].meta).toMatchObject({ restoredFrom: 1, contentRevision: 4 });
        expect(String(rows[0].meta?.opId ?? '')).toMatch(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
        for (const tag of ['a', 'b', 'c']) expect(JSON.stringify(rows), 'audit carries content').not.toContain(marker('ra1', tag));
      });
    });

    // ── lifecycle: archive, restore, default remove ──────────────────────
    describe('lifecycle', () => {
      it('index_archive keeps history and the record\'s revision, and appends an `archived` event', async () => {
        await threeStates('la1');
        expect((await mut('archive', { ids: ['la1'] })).archived).toBe(1);
        expect(revNums('la1')).toEqual([2, 1]);
        expect((await current('la1', true))?.contentRevision).toBe(3);
        expect(events('la1').map(e => ({ kind: e.kind, revision: e.revision }))).toEqual([{ kind: 'archived', revision: 3 }]);
      });

      it('index_restore (reject mode) adds no revision, renumbers to 1 + high-water, and appends a `restored` event', async () => {
        await threeStates('la2');
        await mut('archive', { ids: ['la2'] });
        const r = await mut('restore', { ids: ['la2'] });
        expect(r.restored, JSON.stringify(r)).toBe(1);
        expect(revNums('la2'), 'no duplicate snapshot').toEqual([2, 1]);
        expect((await current('la2'))?.contentRevision).toBe(4);
        expect(events('la2').map(e => e.kind)).toEqual(['archived', 'restored']);
        expect(events('la2')[1].revision).toBe(4);
      });

      it('index_restore (overwrite) captures the displaced active as restore-overwrite and appends a `restored` event', async () => {
        await threeStates('la3');
        await mut('archive', { ids: ['la3'] });
        await create('la3', { body: `active twin ${marker('la3', 'twin')}` });
        const twin = (await current('la3'))!;
        const r = await mut('restore', { ids: ['la3'], restoreMode: 'overwrite' });
        expect(r.restored, JSON.stringify(r)).toBe(1);
        const kept = b.revs().get('la3', twin.contentRevision!);
        expect(kept?.mutationType).toBe('restore-overwrite');
        expect(kept?.snapshot.body).toBe(twin.body);
        expect((await current('la3'))?.body).toBe(`v2 ${marker('la3', 'c')}`);
        expect(events('la3').map(e => e.kind)).toEqual(['archived', 'restored']);
      });

      it('default index_remove keeps history: pre-image captured as `remove`, a `removed` event, historyRetained per id (§8.1)', async () => {
        await threeStates('lr1');
        const r = await mut('remove', { ids: ['lr1'] });
        expect(r.errorCount ?? 0, JSON.stringify(r)).toBe(0);
        expect(revNums('lr1')).toEqual([3, 2, 1]);
        expect(b.revs().get('lr1', 3)?.mutationType).toBe('remove');
        expect(events('lr1').map(e => ({ kind: e.kind, revision: e.revision }))).toEqual([{ kind: 'removed', revision: 3 }]);
        const retained = (r.historyRetained as Record<string, Rec> | undefined)?.lr1;
        expect(retained, JSON.stringify(r)).toMatchObject({ revisions: 3 });
        expect(String(retained?.eraseWith)).toContain('pruneRevisions');
        expect(String(retained?.eraseWith)).toContain('mode');
        expect(r.historyErased).toBeUndefined();
        const listed = await dispatch('listRevisions', { id: 'lr1' });
        expect(listed.current, 'a tombstone answers listRevisions with current: null').toBeNull();
        // Tank gate on #811: no intent left in the journal, and the kept pre-image is not searchable.
        expect(b.orphans('lr1', marker('lr1', 'c'))).toMatchObject({ journal: 0, fts: [] });
      });

      // D5 (Morpheus on #811): the dispatch `reason` loses its enum, so the archive handler checks ARCHIVE_REASONS
      // itself. Red on main for a reason S7 did not introduce: index_dispatch is SELF_VALIDATING (the transport guard
      // skips its schema), so even WITH the enum `{action:"archive", reason:"not-a-reason"}` archives and stores
      // archiveReason "not-a-reason" (probed on 8001fb16, zod and ajv modes).
      it('an out-of-taxonomy archive reason is refused by the archive handler itself, on the dispatch and direct paths; nothing archived (D5)', async () => {
        await create('ar1');
        const bad = 'not-a-reason';
        expect((ARCHIVE_REASONS as readonly string[]).includes(bad), 'fixture: the reason is outside the taxonomy').toBe(false);
        // The server's own path for an agent call: the transport guard, then the handler it resolves.
        const viaDispatch = async (): Promise<Rec> => {
          const g = guardToolInvocation('index_dispatch', { action: 'archive', ids: ['ar1'], reason: bad }, { lookup: getHandler });
          if (!g.ok) return { error: 'invalid_params', guard: g.error };
          const r = await g.handler(g.args) as Rec;
          refresh();
          return r;
        };
        // The direct path, past the transport: the handler must refuse on its own.
        const direct = async (): Promise<Rec> => { const r = await call('index_archive', { ids: ['ar1'], reason: bad }); refresh(); return r; };
        for (const [name, attempt] of [['dispatch', viaDispatch], ['direct handler', direct]] as Array<[string, () => Promise<Rec>]>) {
          const r = await attempt();
          expect(r.error, `${name}: ${JSON.stringify(r)}`).toBe('invalid_params');
          for (const allowed of ARCHIVE_REASONS) expect(JSON.stringify(r), `${name}: the refusal names "${allowed}"`).toContain(allowed);
          expect(r.archived ?? 0, `${name} archived it`).toBe(0);
          expect(await current('ar1'), `${name}: still active`).not.toBeNull();
          const listed = await dispatch('listArchived', {});
          expect(JSON.stringify(listed), `${name}: in the archive`).not.toContain('"ar1"');
        }
        // Control: a reason inside the taxonomy still archives, through the same dispatch path.
        const ok = guardToolInvocation('index_dispatch', { action: 'archive', ids: ['ar1'], reason: 'manual' }, { lookup: getHandler });
        expect(ok.ok).toBe(true);
        if (ok.ok) expect((await ok.handler(ok.args) as Rec).archived).toBe(1);
        refresh();
        expect((await current('ar1', true))?.archiveReason).toBe('manual');
      });

      it('index_remove mode:"archive" keeps history and reports historyRetained', async () => {
        await threeStates('lr2');
        const r = await mut('remove', { ids: ['lr2'], mode: 'archive' });
        expect(revNums('lr2')).toEqual([2, 1]);
        expect((r.historyRetained as Record<string, Rec> | undefined)?.lr2, JSON.stringify(r)).toMatchObject({ revisions: 2 });
        expect(events('lr2').map(e => e.kind)).toEqual(['archived']);
      });
    });

    // ── erasure ──────────────────────────────────────────────────────────
    describe('erasure', () => {
      /**
       * Everything an erased id must not have left, plus the surviving high-water
       * record: at least `highest`, the highest number the purge deleted (a record
       * or a revision; JSON raises it only on deletion, §5.1). Revisions up to
       * `readable` must not be readable through the server.
       */
      async function expectErased(id: string, tag: string, highest: number, readable = highest): Promise<void> {
        const left = b.orphans(id, marker(id, tag));
        expect(left, `orphans of ${id}`).toEqual({ revisions: 0, events: 0, fts: [], journal: 0 });
        expect(b.revs().list(id).total).toBe(0);
        expect(events(id)).toEqual([]);
        expect(b.hwm(id), 'the high-water record survives every purge (T5)').toBeGreaterThanOrEqual(highest);
        // Logical verification through the server (§11.5): nothing readable.
        for (let r = 1; r <= readable; r++) {
          const got = await dispatch('getRevision', { id, revision: r, includeArchived: true });
          expect(got.entry, `revision ${r} still readable`).toBeUndefined();
        }
      }

      it.each([
        ['mode:"purge"', { mode: 'purge' }],
        ['purge:true', { purge: true }],
      ])('explicit index_remove %s erases history and events, returns historyErased + verified, audits the count', async (_name, mode) => {
        await threeStates('ep1');
        const r = await mut('remove', { ids: ['ep1'], ...mode });
        expect(r.errorCount ?? 0, JSON.stringify(r)).toBe(0);
        expect(r.historyErased, JSON.stringify(r)).toEqual({ ep1: 2 });
        expect(r.verified).toBe(true);
        expect(r.historyRetained).toBeUndefined();
        await expectErased('ep1', 'c', 3);
        expect(auditFor('ep1').some(e => (e.meta?.historyErased as Rec | undefined)?.ep1 === 2 || e.meta?.historyErased === 2), 'an audit row records the erased count').toBe(true);
      });

      it('purgeArchive erases the archived payload and its history and events; historyErased + verified', async () => {
        await threeStates('ep2');
        await mut('archive', { ids: ['ep2'] });
        expect(events('ep2').length, 'fixture: an archived event exists').toBe(1);
        const r = await mut('purgeArchive', { ids: ['ep2'] });
        expect(r.purged, JSON.stringify(r)).toBe(1);
        expect(r.historyErased).toEqual({ ep2: 2 });
        expect(r.verified).toBe(true);
        await expectErased('ep2', 'c', 3);
      });

      it.each(['live', 'archived', 'tombstoned'] as const)('pruneRevisions purgeAll on a %s id erases history and events only; record and contentRevision untouched; numbering continues', async (kind) => {
        const id = `pa-${kind}`;
        await threeStates(id);
        if (kind === 'archived') await mut('archive', { ids: [id] });
        if (kind === 'tombstoned') await mut('remove', { ids: [id] });
        const highest = Math.max(...revNums(id)); // purgeAll deletes history only: the mark covers the highest revision deleted
        const recordBefore = kind === 'tombstoned' ? null : await current(id, true);
        const r = await mut('pruneRevisions', { id, purgeAll: true, confirm: true, dryRun: false });
        expect(r.error, JSON.stringify(r)).toBeUndefined();
        expect(r).toMatchObject({ dryRun: false, historyErased: kind === 'tombstoned' ? 3 : 2, verified: true });
        expect(r.backup, 'no history backup by default (T7)').toBeUndefined();
        await expectErased(id, 'b', highest, 3);
        const recordAfter = kind === 'tombstoned' ? null : await current(id, true);
        expect(recordAfter?.contentRevision ?? null).toBe(recordBefore?.contentRevision ?? null);
        expect(recordAfter?.body ?? null).toBe(recordBefore?.body ?? null);
        if (kind === 'live') {
          const next = await overwrite(id, { body: 'after purgeAll' });
          expect(next.contentRevision, 'the next edit continues the sequence').toBe(4);
          expect(revNums(id)).toEqual([3]);
        }
      });

      it('purge then re-add continues numbering above every erased revision; a pre-purge token fails', async () => {
        await threeStates('ep3');
        await mut('remove', { ids: ['ep3'], mode: 'purge' });
        expect(b.hwm('ep3')).toBeGreaterThanOrEqual(3);
        const readded = await create('ep3', { body: 'fresh' });
        expect(readded.contentRevision, 'no restart at 1 (T5)').toBe(4);
        expect(revNums('ep3')).toEqual([]);
        const stale = await call('index_patch', { id: 'ep3', op: 'append', text: ' x', expectedRevision: 3 });
        expect(stale).toMatchObject({ error: 'precondition_failed', expectedRevision: 3 });
      });

      it('the dry run reports exactly what the real run erases, and writes nothing (remove purge, purgeArchive, purgeAll)', async () => {
        await threeStates('dr1');
        await threeStates('dr2');
        await threeStates('dr3');
        await threeStates('dr4');
        await mut('archive', { ids: ['dr2'] });
        const dry1 = await mut('remove', { ids: ['dr1'], mode: 'purge', dryRun: true });
        const dry2 = await mut('purgeArchive', { ids: ['dr2'], dryRun: true });
        const dry3 = await mut('pruneRevisions', { id: 'dr3', purgeAll: true, confirm: true, dryRun: true });
        const dry4 = await mut('remove', { ids: ['dr4'], purge: true, dryRun: true }); // the legacy spelling is an explicit purge too
        for (const id of ['dr1', 'dr2', 'dr3', 'dr4']) expect(revNums(id), `dry run wrote: ${id}`).toEqual([2, 1]);
        expect(await current('dr1')).not.toBeNull();
        expect(auditFor('dr3').filter(e => e.meta?.historyErased !== undefined), 'a dry run is not audited as an erasure').toEqual([]);
        const real1 = await mut('remove', { ids: ['dr1'], mode: 'purge' });
        const real2 = await mut('purgeArchive', { ids: ['dr2'] });
        const real3 = await mut('pruneRevisions', { id: 'dr3', purgeAll: true, confirm: true, dryRun: false });
        expect(dry1.historyWouldErase, JSON.stringify(dry1)).toEqual(real1.historyErased);
        expect(dry2.historyWouldErase, JSON.stringify(dry2)).toEqual(real2.historyErased);
        expect(dry3.historyWouldErase, JSON.stringify(dry3)).toBe(real3.historyErased);
        expect(dry3.wouldPrune).toEqual(real3.pruned);
        expect(real1.historyErased).toEqual({ dr1: 2 });
        const real4 = await mut('remove', { ids: ['dr4'], purge: true });
        expect(dry4.historyWouldErase, JSON.stringify(dry4)).toEqual(real4.historyErased);
        expect(real4.historyErased).toEqual({ dr4: 2 });
      });

      it('no history backup unless backupHistory:true; with it, the backup path exists and is returned', async () => {
        await threeStates('bk1');
        await threeStates('bk2');
        const none = await mut('pruneRevisions', { id: 'bk1', purgeAll: true, confirm: true, dryRun: false });
        expect(none.backup).toBeUndefined();
        expect(files(path.join(sandbox, 'backups')), 'no backup written by default').toEqual([]);
        // A dry run writes nothing, a backup included (Tank gate on #811).
        const dry = await mut('pruneRevisions', { id: 'bk2', purgeAll: true, confirm: true, dryRun: true, backupHistory: true });
        expect(dry.backup, JSON.stringify(dry)).toBeUndefined();
        expect(files(path.join(sandbox, 'backups')), 'a dry run wrote a backup').toEqual([]);
        const eventsBefore = events('bk2').length;
        const withBackup = await mut('pruneRevisions', { id: 'bk2', purgeAll: true, confirm: true, dryRun: false, backupHistory: true });
        expect(typeof withBackup.backup, JSON.stringify(withBackup)).toBe('string');
        expect(fs.existsSync(withBackup.backup as string)).toBe(true);
        // T7 (Tank gate on #811): the backup holds the history as it stood BEFORE the erasure: every revision
        // with its content, and the events. A file that exists but is empty, or was taken after the purge, is no backup.
        const backup = JSON.parse(fs.readFileSync(withBackup.backup as string, 'utf8')) as { id: string; revisions: Array<{ revision: number; snapshot: Rec }>; events: unknown[] };
        expect(backup.id).toBe('bk2');
        expect(backup.revisions.map(r => r.revision).sort(), 'every erased revision is in the backup').toEqual([1, 2]);
        const bodyOf = (n: number): string => String(backup.revisions.find(r => r.revision === n)?.snapshot.body);
        expect([bodyOf(1), bodyOf(2)], 'with its content').toEqual([`v0 ${marker('bk2', 'a')}`, `v1 ${marker('bk2', 'b')}`]);
        expect(backup.events, 'with its events').toHaveLength(eventsBefore);
        expect(revNums('bk2'), 'the history was still erased').toEqual([]);
      });

      it('with the capture flag off, every purge path still erases history (§8.3)', async () => {
        await threeStates('fo1');
        await threeStates('fo2');
        await threeStates('fo3');
        await mut('archive', { ids: ['fo3'] });
        setFlag(false);
        expect((await mut('remove', { ids: ['fo1'], mode: 'purge' })).historyErased).toEqual({ fo1: 2 });
        expect((await mut('pruneRevisions', { id: 'fo2', purgeAll: true, confirm: true, dryRun: false })).historyErased).toBe(2);
        expect((await mut('purgeArchive', { ids: ['fo3'] })).historyErased).toEqual({ fo3: 2 });
        for (const id of ['fo1', 'fo2', 'fo3']) expect(revNums(id), id).toEqual([]);
      });
    });

    // ── pruneRevisions (explicit, through S8's runPass) ──────────────────
    describe('pruneRevisions', () => {
      it.each([
        ['dryRun omitted', { id: 'pr0' }],
        ['purgeAll without confirm', { id: 'pr0', purgeAll: true, dryRun: false }],
        ['purgeAll with confirm:false', { id: 'pr0', purgeAll: true, confirm: false, dryRun: false }],
        ['purgeAll without id', { purgeAll: true, confirm: true, dryRun: false }],
        ['keepLatest 0', { id: 'pr0', keepLatest: 0, dryRun: false }],
        ['an unparseable before', { id: 'pr0', before: 'not a date', dryRun: false }],
      ])('invalid_params for %s; nothing written', async (_name, params) => {
        await threeStates('pr0');
        const r = await mut('pruneRevisions', params);
        expect(r.error, JSON.stringify(r)).toBe('invalid_params');
        expect(revNums('pr0')).toEqual([2, 1]);
      });

      it('a policy prune is S8\'s pass: same plan as S8\'s dry run, the `pruned` anchor, an audit row; a second run prunes nothing and audits nothing', async () => {
        await fiveRevisions('pr1');
        for (let r = 1; r <= 5; r++) b.age('pr1', r, ISO(r));
        setEnv('INDEX_SERVER_REVISION_MAX_PER_ENTRY', '2');
        setEnv('INDEX_SERVER_REVISION_RETENTION_DAYS', '30');
        setEnv('INDEX_SERVER_REVISION_HARD_CAP_PER_ENTRY', '9');
        const s8 = s8Prune(b.catalog(), { dryRun: true, id: 'pr1' });
        expect(s8.wouldPrune, 'fixture: S8 plans 1..3').toEqual([{ id: 'pr1', revisions: [1, 3] }]);
        const dry = await mut('pruneRevisions', { id: 'pr1', dryRun: true });
        expect(dry.error, JSON.stringify(dry)).toBeUndefined();
        expect(dry.wouldPrune).toEqual(s8.wouldPrune);
        expect(revNums('pr1')).toEqual([5, 4, 3, 2, 1]);
        const real = await mut('pruneRevisions', { id: 'pr1', dryRun: false });
        expect(real.pruned).toEqual(dry.wouldPrune);
        expect(revNums('pr1')).toEqual([5, 4]);
        const anchor = events('pr1').filter(e => e.kind === 'pruned');
        expect(anchor.map(e => e.detail?.through), 'S8\'s anchor, from S8\'s path').toEqual([3]);
        expect(anchor[0].detail?.lastPrunedHash).toEqual(expect.any(String));
        const audited = () => auditFor('pr1').filter(e => e.action === auditAction('PRUNE_REVISIONS'));
        expect(audited(), 'one audit row per real prune').toHaveLength(1);
        expect(JSON.stringify(audited()[0].meta)).toContain('3');
        const again = await mut('pruneRevisions', { id: 'pr1', dryRun: false });
        expect(again.pruned).toEqual([]);
        expect(audited(), 'a no-op prune is not audited as a prune').toHaveLength(1);
      });

      it('keepLatest prunes oldest-first down to the newest N, whatever their age; the dry run plans the same', async () => {
        await fiveRevisions('pr2');
        const dry = await mut('pruneRevisions', { id: 'pr2', keepLatest: 2, dryRun: true });
        expect(dry.error, JSON.stringify(dry)).toBeUndefined();
        expect(revNums('pr2'), 'the dry run wrote').toEqual([5, 4, 3, 2, 1]);
        const r = await mut('pruneRevisions', { id: 'pr2', keepLatest: 2, dryRun: false });
        expect(r.error, JSON.stringify(r)).toBeUndefined();
        expect(r.pruned).toEqual([{ id: 'pr2', revisions: [1, 3] }]);
        expect(dry.wouldPrune).toEqual(r.pruned);
        expect(revNums('pr2')).toEqual([5, 4]);
        expect((await current('pr2'))?.contentRevision, 'the current record is never a revision').toBe(6);
      });

      it('before prunes the oldest-first prefix captured strictly before it, outside the policy floor; the dry run plans the same', async () => {
        await fiveRevisions('pr3');
        for (let r = 1; r <= 5; r++) b.age('pr3', r, ISO(r));
        setEnv('INDEX_SERVER_REVISION_MAX_PER_ENTRY', '2');
        const dry = await mut('pruneRevisions', { id: 'pr3', before: ISO(3), dryRun: true });
        expect(dry.error, JSON.stringify(dry)).toBeUndefined();
        const r = await mut('pruneRevisions', { id: 'pr3', before: ISO(3), dryRun: false });
        expect(r.error, JSON.stringify(r)).toBeUndefined();
        expect(r.pruned).toEqual([{ id: 'pr3', revisions: [1, 2] }]);
        expect(dry.wouldPrune).toEqual(r.pruned);
        expect(revNums('pr3')).toEqual([5, 4, 3]);
      });

      // D7: both given -> the prefix that is older than `before` AND outside the newest `keepLatest`. keepLatest
      // replaces the policy floor (set to 1 here, so a pass that ignores keepLatest prunes more). The two cases make
      // each param the binding one in turn: ignoring keepLatest fails case 1, ignoring before fails case 2.
      it.each([
        ['keepLatest binds', { keepLatest: 3, before: ISO(5) }, [1, 2]],
        ['before binds', { keepLatest: 1, before: ISO(3) }, [1, 2]],
      ])('keepLatest and before together prune only revisions matching both (%s); the dry run plans the same', async (_name, over, expected) => {
        await fiveRevisions('pr5');
        for (let r = 1; r <= 5; r++) b.age('pr5', r, ISO(r));
        setEnv('INDEX_SERVER_REVISION_MAX_PER_ENTRY', '1');
        const dry = await mut('pruneRevisions', { id: 'pr5', ...over, dryRun: true });
        expect(dry.error, JSON.stringify(dry)).toBeUndefined();
        expect(revNums('pr5'), 'the dry run wrote').toEqual([5, 4, 3, 2, 1]);
        const r = await mut('pruneRevisions', { id: 'pr5', ...over, dryRun: false });
        expect(r.error, JSON.stringify(r)).toBeUndefined();
        expect(r.pruned).toEqual([{ id: 'pr5', revisions: expected }]);
        expect(dry.wouldPrune).toEqual(r.pruned);
        expect(revNums('pr5')).toEqual([5, 4, 3, 2, 1].filter(n => n > expected[1]));
      });

      // D7: a catalog-wide override is a bulk destructive op (every entry trimmed), so it needs confirm:true like purgeAll.
      it.each([
        ['keepLatest without confirm', { keepLatest: 1, dryRun: false }],
        ['before without confirm', { before: ISO(30), dryRun: false }],
        ['keepLatest with confirm:false', { keepLatest: 1, confirm: false, dryRun: false }],
        ['keepLatest and before without confirm', { keepLatest: 1, before: ISO(30), dryRun: false }],
      ])('a catalog-wide override (no id) with %s is invalid_params; nothing written, no audit row', async (_name, params) => {
        await fiveRevisions('pc1');
        await threeStates('pc2');
        for (let r = 1; r <= 5; r++) b.age('pc1', r, ISO(r));
        const auditBefore = [auditFor('pc1'), auditFor('pc2')];
        const r = await mut('pruneRevisions', params);
        expect(r.error, JSON.stringify(r)).toBe('invalid_params');
        expect(revNums('pc1')).toEqual([5, 4, 3, 2, 1]);
        expect(revNums('pc2')).toEqual([2, 1]);
        expect([auditFor('pc1'), auditFor('pc2')]).toEqual(auditBefore);
      });

      it('a catalog-wide override with confirm:true trims every entry', async () => {
        await fiveRevisions('pc3');
        await threeStates('pc4');
        const r = await mut('pruneRevisions', { keepLatest: 1, confirm: true, dryRun: false });
        expect(r.error, JSON.stringify(r)).toBeUndefined();
        expect(revNums('pc3')).toEqual([5]);
        expect(revNums('pc4')).toEqual([2]);
      });

      // D7 (Morpheus on #811): confirm gates the write, not the preview. A catalog-wide dry run needs no confirm,
      // writes nothing and no audit row, and plans exactly what the confirmed real run then prunes.
      it('a catalog-wide override with dryRun:true needs no confirm; it plans the confirmed real run and writes nothing', async () => {
        await fiveRevisions('pc7');
        await threeStates('pc8');
        const auditBefore = [auditFor('pc7'), auditFor('pc8')];
        const dry = await mut('pruneRevisions', { keepLatest: 1, dryRun: true });
        expect(dry.error, JSON.stringify(dry)).toBeUndefined();
        expect(dry.wouldPrune).toEqual([{ id: 'pc7', revisions: [1, 4] }, { id: 'pc8', revisions: [1, 1] }]);
        expect(revNums('pc7'), 'the dry run wrote').toEqual([5, 4, 3, 2, 1]);
        expect(revNums('pc8'), 'the dry run wrote').toEqual([2, 1]);
        expect([auditFor('pc7'), auditFor('pc8')], 'the dry run wrote an audit row').toEqual(auditBefore);
        const real = await mut('pruneRevisions', { keepLatest: 1, confirm: true, dryRun: false });
        expect(real.pruned).toEqual(dry.wouldPrune);
      });

      // D2/D10: an OMITTED id is a valid catalog-wide policy pass, and needs no confirm (it is S8's pass).
      it('an omitted id with no overrides is S8\'s catalog-wide policy pass; no confirm needed', async () => {
        await fiveRevisions('pc5');
        await fiveRevisions('pc6');
        for (const id of ['pc5', 'pc6']) for (let r = 1; r <= 5; r++) b.age(id, r, ISO(r));
        setEnv('INDEX_SERVER_REVISION_MAX_PER_ENTRY', '2');
        setEnv('INDEX_SERVER_REVISION_RETENTION_DAYS', '30');
        const s8 = s8Prune(b.catalog(), { dryRun: true });
        expect(s8.wouldPrune, 'fixture: S8 plans both ids').toEqual(expect.arrayContaining([{ id: 'pc5', revisions: [1, 3] }, { id: 'pc6', revisions: [1, 3] }]));
        const r = await mut('pruneRevisions', { dryRun: false });
        expect(r.error, JSON.stringify(r)).toBeUndefined();
        expect(r.pruned).toEqual(s8.wouldPrune);
        expect(revNums('pc5')).toEqual([5, 4]);
        expect(revNums('pc6')).toEqual([5, 4]);
      });

      // D8: one audit row per REAL mutation, none for a dry run, a refusal or a blocked call.
      it('dry runs, invalid_params and mutation_blocked write no audit row; a real prune writes exactly one, action AUDIT_ACTIONS.PRUNE_REVISIONS', async () => {
        await fiveRevisions('pd1');
        const auditBefore = auditFor('pd1');
        const quiet: Array<[string, Rec]> = [
          ['pruneRevisions', { id: 'pd1', keepLatest: 1, dryRun: true }],
          ['pruneRevisions', { id: 'pd1', purgeAll: true, confirm: true, dryRun: true }],
          ['pruneRevisions', { id: 'pd1', keepLatest: 1 }],
          ['pruneRevisions', { id: 'pd1', purgeAll: true, dryRun: false }],
          ['restoreRevision', { id: 'pd1', revision: 1, expectedRevision: 6 }],
        ];
        for (const [action, params] of quiet) await mut(action, params);
        setEnv('INDEX_SERVER_MUTATION', '0');
        invalidate();
        try {
          for (const [action, params] of [
            ['pruneRevisions', { id: 'pd1', keepLatest: 1, dryRun: false }],
            ['restoreRevision', { id: 'pd1', revision: 1, expectedRevision: 6, reason: 'r' }],
          ] as Array<[string, Rec]>) {
            expect(await dispatch(action, params), `fixture: ${action} is blocked`).toMatchObject({ error: 'mutation_blocked' });
          }
        } finally {
          setEnv('INDEX_SERVER_MUTATION', '1');
          invalidate();
        }
        expect(revNums('pd1'), 'fixture: nothing was pruned').toEqual([5, 4, 3, 2, 1]);
        expect(auditFor('pd1'), 'no audit row for a dry run, a refusal or a blocked call').toEqual(auditBefore);
        const real = await mut('pruneRevisions', { id: 'pd1', keepLatest: 2, dryRun: false });
        expect(real.error, JSON.stringify(real)).toBeUndefined();
        expect(auditFor('pd1').slice(auditBefore.length).map(e => e.action)).toEqual([auditAction('PRUNE_REVISIONS')]);
      });

      it('a policy prune that removes a tombstone\'s last revision keeps its high-water record', async () => {
        await threeStates('pr4');
        await mut('remove', { ids: ['pr4'] });
        const highest = Math.max(...revNums('pr4'));
        for (const r of revNums('pr4')) b.age('pr4', r, ISO(r));
        setEnv('INDEX_SERVER_REVISION_RETENTION_DAYS', '30');
        const r = await mut('pruneRevisions', { id: 'pr4', dryRun: false });
        expect(r.error, JSON.stringify(r)).toBeUndefined();
        expect(revNums('pr4')).toEqual([]);
        expect(b.hwm('pr4')).toBeGreaterThanOrEqual(highest);
        expect((await create('pr4', { body: 'again' })).contentRevision).toBe(highest + 1);
      });
    });

    // ── audit: no content ────────────────────────────────────────────────
    it('no audit row written by any S7 path carries body content', async () => {
      await threeStates('au1');
      await threeStates('au2');
      await threeStates('au3');
      await mut('restoreRevision', { id: 'au1', revision: 1, expectedRevision: 3, reason: 'r' });
      await mut('pruneRevisions', { id: 'au1', purgeAll: true, confirm: true, dryRun: false });
      await mut('remove', { ids: ['au2'] });
      await mut('pruneRevisions', { id: 'au2', purgeAll: true, confirm: true, dryRun: false });
      await mut('archive', { ids: ['au3'] });
      await mut('purgeArchive', { ids: ['au3'] });
      await threeStates('au4');
      expect((await mut('pruneRevisions', { id: 'au4', keepLatest: 1, dryRun: false })).pruned, 'fixture: an explicit prune ran').toEqual([{ id: 'au4', revisions: [1, 1] }]);
      const text = auditText();
      expect(text.length, 'fixture: the audit log is being written').toBeGreaterThan(0);
      expect(auditFor('au1').some(e => e.meta?.historyErased !== undefined), 'fixture: S7 erasure rows were written').toBe(true);
      for (const id of ['au1', 'au2', 'au3', 'au4']) {
        for (const tag of ['a', 'b', 'c']) expect(text, `audit log carries ${id} body content`).not.toContain(marker(id, tag));
        // Title and semanticSummary are content too (CONTENT_FIELD_CLASS); Tank gate on #811.
        for (const v of ['v0', 'v1', 'v2']) {
          expect(text, `audit log carries ${id} title ${v}`).not.toContain(`T:${id} ${v}`);
          expect(text, `audit log carries ${id} semanticSummary ${v}`).not.toContain(`summary ${v} of ${id}`);
        }
      }
    });

    // ── id safety ────────────────────────────────────────────────────────
    /** Plant what a traversal would reach: beside the revisions root, beside the catalog, and `<dir>/../<id>.json`. */
    function plantSentinels(): string[] {
      const out = [path.join(dir, 'outside', revisionFileName(1)), path.join(sandbox, 'outside', 'keep.json'), path.join(sandbox, 'outside.json')];
      for (const f of out) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, '{"keep":true}'); }
      return out;
    }

    it('traversal and malformed ids are refused by restoreRevision and pruneRevisions and delete nothing outside the catalog', async () => {
      const sentinels = plantSentinels();
      await threeStates('safe1');
      for (const id of BAD_IDS) {
        const rr = await mut('restoreRevision', { id, revision: 1, expectedRevision: 0, reason: 'r' });
        expect(rr.error, `restoreRevision ${JSON.stringify(id)}: ${JSON.stringify(rr)}`).toBe('invalid_params');
        expect(JSON.stringify(rr), 'a refusal never echoes a filesystem path').not.toContain(sandbox);
        for (const p of [{ id, dryRun: false }, { id, purgeAll: true, confirm: true, dryRun: false }]) {
          const pr = await mut('pruneRevisions', p);
          expect(pr.error, `pruneRevisions ${JSON.stringify(p)}: ${JSON.stringify(pr)}`).toBe('invalid_params');
        }
      }
      for (const f of sentinels) expect(fs.existsSync(f), `${path.relative(sandbox, f)} was deleted`).toBe(true);
      expect(revNums('safe1'), 'an unrelated id was touched').toEqual([2, 1]);
    });

    // Red on main for a reason S7 did not introduce: index_remove resolves `<dir>/<id>.json` without the §6.1
    // path check, so mode "purge" with id "../outside" unlinks <dir>/../outside.json and reports removed: 1
    // (probed on f08d17dc). S7 makes every purge path delete `.revisions/<id>` too, so each must refuse first.
    it('index_remove (every mode), purgeArchive, archive and restore never touch a file outside the catalog for a traversal id', async () => {
      const sentinels = plantSentinels();
      for (const id of BAD_IDS.filter(Boolean)) {
        for (const [action, params] of [
          ['remove', { ids: [id], mode: 'purge', missingOk: true }],
          ['remove', { ids: [id], purge: true, missingOk: true }],
          ['remove', { ids: [id], missingOk: true }],
          ['remove', { ids: [id], mode: 'archive', missingOk: true }],
          ['purgeArchive', { ids: [id] }],
          ['archive', { ids: [id] }],
          ['restore', { ids: [id] }],
        ] as Array<[string, Rec]>) {
          const r = await mut(action, params);
          for (const k of ['removedIds', 'purgedIds', 'archivedIds', 'restoredIds']) {
            expect((r[k] as string[] | undefined) ?? [], `${action} ${JSON.stringify(params)} reported ${k}`).not.toContain(id);
          }
          for (const f of sentinels) expect(fs.existsSync(f), `${action} ${JSON.stringify(params)} deleted ${path.relative(sandbox, f)}`).toBe(true);
        }
      }
    });

    // ── MUTATION=0 ───────────────────────────────────────────────────────
    it('under INDEX_SERVER_MUTATION=0 every S7 mutation is refused and writes nothing', async () => {
      await threeStates('ro1');
      await threeStates('ro2');
      await mut('archive', { ids: ['ro2'] });
      const state = async () => ({
        ro1: { revs: revNums('ro1'), events: events('ro1').length, cur: (await current('ro1'))?.contentRevision },
        ro2: { revs: revNums('ro2'), events: events('ro2').length, cur: (await current('ro2', true))?.contentRevision },
      });
      const before = await state();
      setEnv('INDEX_SERVER_MUTATION', '0');
      invalidate();
      try {
        const attempts: Array<[string, Rec]> = [
          ['restoreRevision', { id: 'ro1', revision: 1, expectedRevision: 3, reason: 'r' }],
          ['pruneRevisions', { id: 'ro1', purgeAll: true, confirm: true, dryRun: false }],
          ['pruneRevisions', { id: 'ro1', dryRun: false }],
          ['pruneRevisions', { id: 'ro1', dryRun: true }],
          ['remove', { ids: ['ro1'], mode: 'purge' }],
          ['remove', { ids: ['ro1'] }],
          ['purgeArchive', { ids: ['ro2'] }],
          ['restore', { ids: ['ro2'] }],
          ['archive', { ids: ['ro1'] }],
        ];
        for (const [action, params] of attempts) {
          const r = await dispatch(action, params);
          expect(r, `${action} ${JSON.stringify(params)}`).toMatchObject({ error: 'mutation_blocked', reason: 'mutation_disabled' });
        }
      } finally {
        setEnv('INDEX_SERVER_MUTATION', '1');
        invalidate();
      }
      expect(await state()).toEqual(before);
    });
  });
}

// Morpheus on #811 (§11.5): `verified` is the erasure's re-read. Every row above sees a clean store, so without a
// store that leaves something readable, `verified: true` would be a check that cannot fail.
describe('S7 #668 erasure verification: a store that leaves history readable reports verified:false', () => {
  const leaky = (revisions: number, events: number): IInstructionStore => {
    const history = { list: () => ({ total: revisions, items: [] }), listEvents: () => Array.from({ length: events }, (_, i) => ({ seq: i + 1 })), stats: () => ({ ids: 0, revisions, bytes: 0 }) };
    const access = { history, inIdSection: <T>(_id: string, fn: () => T): T => fn(), purgeHistory: () => ({}) };
    return { revisionAccess: () => access, purge: () => undefined, remove: () => undefined } as unknown as IInstructionStore;
  };
  const paths: Array<[string, (s: IInstructionStore) => HistoryErasure]> = [
    ['purgeAll', s => purgeAllHistory(s, 'vr1')],
    ['purgeArchive', s => purgeArchivedWithHistory(s, 'vr1')],
    ['explicit remove purge', s => removeRecord(s, path.join(TMP, 'verify-no-such-dir'), 'vr1', 'erase').erasure as HistoryErasure],
  ];
  for (const [name, run] of paths) {
    it.each([['a revision', 1, 0], ['an event', 0, 1]])(`${name}: %s left readable → verified:false`, (_what, revisions, events) => {
      expect(run(leaky(revisions, events))).toEqual({ erased: 0, events: 0, verified: false });
    });
  }
});
