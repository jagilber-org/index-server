/**
 * Epic #668 S9: history in backups, export/import and JSON <-> SQLite
 * migration (design §5.1, §6.1, §7, §11.4, §12, §14 S9; plan S9). Written red
 * first (TS-8): until S9 lands, JSON auto-backups hold top-level `*.json`
 * only, export ignores `includeHistory`, index_import has no `history` mode,
 * and the migration engine copies records and high-water marks but no
 * revisions or events. Every row proves its fixture through the stores first.
 *
 * Every row runs unconditionally on BOTH backends. History is built through
 * the REAL write handlers with capture on (TS-7) and compared as ground truth
 * read from the stores: every revision field, the events, the high-water mark
 * and the record numbers.
 *
 *  backup      a periodic auto-backup carries the history (JSON: the revision
 *              tree, events, high-water records and the capture-state log;
 *              SQLite: VACUUM INTO, proven on the snapshot itself), and restoring
 *              it gives the same history and revision digest; restoring over a
 *              LIVE JSON catalog replaces `.revisions/`, and the pre-restore
 *              safety zip keeps the newer history, and no high-water record is
 *              lowered; a pre-mutation zip never carries history
 *  export      off by default; includeHistory needs ids (1..50, else
 *              invalid_params) and returns the §12 document with every kept
 *              revision and event as stored (minus seq), a tombstone with
 *              `current: null`, unknown and unrequested-archived ids in
 *              `notFound`, never cut by the CI response limiter
 *  import      history:true takes the §12 document and nothing else: as-is into
 *              an empty catalog (numbers, opIds, timestamps, hashes, events, the
 *              prune anchor), fast-forward, behind (skipped), history_conflict
 *              (a revision or the local current differs), duplicate_op_id, and
 *              an invalid chain refused per item in `errors` with nothing
 *              written and no audit row
 *  migration   to the other backend with everything preserved (capture-state
 *              log too) and the same revision digest; interrupted at every
 *              progress point and rerun, it ends where an uninterrupted run
 *              does; it captures nothing (preserveRevision, #775 insertArchived)
 *              even with capture on; an opId the target cannot store is refused
 *              as duplicate_op_id, the first holder in byte order keeping it; a
 *              target revision that differs is history_conflict, never
 *              overwritten
 *
 * Morpheus's S9 rulings R1-R12 (the contract comment on #813) define the
 * shapes these rows pin.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import AdmZip from 'adm-zip';
import { DatabaseSync } from 'node:sqlite';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig.js';
import { forceBootstrapConfirmForTests } from '../../../services/bootstrapGating.js';
import { runAutoBackupOnce } from '../../../services/autoBackup.js';
import { backupInstructionsDir } from '../../../services/instructionsBackup.js';
import { AdminPanel } from '../../../dashboard/server/AdminPanel.js';
import { migrateJsonToSqlite, migrateSqliteToJson, type MigrationOptions } from '../../../services/storage/migrationEngine.js';
import { readAuditEntries, resetAuditLogCache } from '../../../services/auditLog.js';
import type { RevisionRecord } from '../../../services/storage/revisionTypes.js';
import {
  ENV_KEYS, TMP, type BackendName, type Catalog, type Rec,
  activeEntry, allowDuplicateOpIds, archivedEntry, asObject, call, catalogAt, closeAll, create, dispatch, enterCatalog, hwmRecord, mut,
  overwrite, rawPut, refresh, setFlag, truth, verifyRevisions, withHistory,
} from '../../helpers/revisionS9Harness.js';

const saved: Record<string, string | undefined> = {};

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.INDEX_SERVER_AUTO_SEED = '0';
  await import('../../../services/handlers.instructions.js');
  await import('../../../services/instructions.dispatcher.js');
  await import('../../../services/handlers.integrity.js');
  forceBootstrapConfirmForTests('s9-revision-backup-export-migration');
});

afterAll(() => {
  closeAll();
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  reloadRuntimeConfig();
});

/** The §12 document (design §12). */
interface ExportItem { id: string; current: Rec | null; archived: boolean; revisions: RevisionRecord[]; events: Rec[] }
interface ExportDoc { format: string; formatVersion: number; exportedAt: string; source: Rec; items: ExportItem[] }

/** The fields §12 lists for an exported revision. */
const S12_FIELDS = ['revision', 'opId', 'capturedAt', 'mutationType', 'actor', 'summary', 'semanticVersion',
  'sourceHash', 'projectionHash', 'snapshotHash', 'prevHash', 'gap', 'snapshot'] as const;
const s12 = (r: RevisionRecord): Rec => Object.fromEntries(S12_FIELDS.map(k => [k, r[k]]));
const byRevision = (a: RevisionRecord, z: RevisionRecord): number => a.revision - z.revision;

type MigrationErrors = { errors: Array<{ file?: string; id?: string; error: string }> };

const pad = (n: number): string => String(n).padStart(10, '0');
const other = (b: BackendName): BackendName => (b === 'json' ? 'sqlite' : 'json');

/**
 * R10: index_import reports a refused item in its existing `errors: [{ id, error }]`, the string
 * starting with the code (`history_conflict: ...`). Returns the code, or the raw string when it has
 * no code prefix (so a mismatch shows what came back), or undefined when the id was not refused.
 */
const rejectionOf = (r: Rec, id: string): unknown => {
  expect(r, 'R10: one array name for refusals on index_import').not.toHaveProperty('rejected');
  const err = Array.isArray(r.errors) ? (r.errors as Rec[]).find(x => x.id === id)?.error : undefined;
  if (err === undefined) return undefined;
  const code = /^([a-z_]+)(:|$)/.exec(String(err));
  return code ? code[1] : err;
};

/** Events as §12 exports them: stored, minus `seq` (and the per-id `id`, which the item carries). */
const asExported = (events: Array<Rec>): Rec[] => events.map(({ id: _id, seq: _seq, ...e }) => e);

/** Audit rows written after `mark` (an entry count) that name `id`. */
const auditMark = (): number => { resetAuditLogCache(); return readAuditEntries(100_000).entries.length; };
const auditSince = (mark: number, id: string): Array<{ action: string; ids?: string[]; meta?: Rec }> => {
  resetAuditLogCache();
  return (readAuditEntries(100_000).entries.slice(mark) as Array<{ action: string; ids?: string[]; meta?: Rec }>).filter(e => e.ids?.includes(id));
};

const BACKENDS: BackendName[] = ['json', 'sqlite'];

for (const backend of BACKENDS) {
  describe(`S9 #668 history in backups, export/import and migration (${backend})`, () => {
    let sandbox = '';
    let cat: Catalog;

    beforeEach(() => {
      fs.mkdirSync(TMP, { recursive: true });
      sandbox = fs.mkdtempSync(path.join(TMP, `s9-bem-${backend}-`));
      process.env.INDEX_SERVER_MUTATION = '1';
      process.env.INDEX_SERVER_BACKUPS_DIR = path.join(sandbox, 'backups');
      process.env.INDEX_SERVER_AUDIT_LOG = path.join(sandbox, 'audit.jsonl');
      resetAuditLogCache();
      setFlag(true);
      cat = enterCatalog(sandbox, 'src', backend);
    });

    afterEach(() => {
      closeAll();
      try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ }
    });

    // ── backup ───────────────────────────────────────────────────────────

    it('a periodic auto-backup carries the history, and restoring it gives the same history, digest and high-water marks', async () => {
      await withHistory('b-live', 2);
      await withHistory('b-tomb', 1);
      expect((await mut('remove', { ids: ['b-tomb'] })).error).toBeUndefined();
      await withHistory('b-arch', 1);
      expect((await mut('archive', { ids: ['b-arch'] })).archived).toBe(1);
      const ids = ['b-live', 'b-tomb', 'b-arch'];
      const before = asObject(truth(cat, ids));
      expect(ids.map(id => before[id].revisions.map(r => r.revision)), 'fixture').toEqual([[1, 2], [1, 2], [1]]);
      expect(before['b-tomb'].activeRevision, 'fixture: a tombstone').toBeNull();
      expect(ids.map(id => before[id].events.map(e => e.kind)), 'fixture: events (the store writes no events file for an id without any)').toEqual([[], ['removed'], ['archived']]);
      refresh();

      const out = runAutoBackupOnce();
      expect(out, 'fixture: an auto-backup was written').toBeTruthy();
      if (backend === 'json') {
        const names = new AdmZip(out!).getEntries().map(e => e.entryName.replace(/\\/g, '/'));
        for (const id of ids) {
          for (const r of before[id].revisions) expect(names, `revision ${r.revision} of ${id}`).toContain(`.revisions/${id}/${pad(r.revision)}.json`);
          if (before[id].events.length) expect(names, `events of ${id}`).toContain(`.revisions/${id}/events.jsonl`);
        }
        expect(names, 'the high-water record of the tombstone').toContain('.revisions/_hwm/b-tomb');
        expect(names, 'the archived record its history belongs to (else the restored history is an orphan)').toContain('.archive/b-arch.json');
        expect(names.filter(n => n.startsWith('.revisions/_locks/')), 'locks are transient').toEqual([]);
        expect(names, 'R12: the capture-state log').toContain('.revisions/_capture-state.jsonl');
      } else {
        const snapshot: Catalog = { backend: 'sqlite', dir: cat.dir, dbPath: path.join(out!, 'index.db') };
        expect(asObject(truth(snapshot, ids)), 'VACUUM INTO copies revisions, events and high-water records').toEqual(before);
      }
      const digest = (await verifyRevisions()).revisions.digest;

      // Lose the catalog, then restore it the way an operator does on this backend.
      closeAll();
      if (backend === 'json') {
        fs.rmSync(cat.dir, { recursive: true, force: true });
        fs.mkdirSync(cat.dir);
        const res = await new AdminPanel().restoreBackup(path.basename(out!, '.zip'));
        expect(res.success, res.message).toBe(true);
      } else {
        for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${cat.dbPath}${suffix}`, { force: true });
        fs.copyFileSync(path.join(out!, 'index.db'), cat.dbPath!);
      }
      refresh();
      expect(asObject(truth(cat, ids))).toEqual(before);
      const after = await verifyRevisions();
      expect(after.revisions.findings).toEqual([]);
      expect(after.revisions.digest).toBe(digest);
      await create('b-tomb', { body: 'after restore' });
      expect(activeEntry(cat, 'b-tomb')?.contentRevision, 'a re-add continues above the restored high-water mark').toBe(before['b-tomb'].highWater + 1);
    });

    // R12 is about the JSON tree: a SQLite restore re-ingests through migrateJsonToSqlite (the migration rows).
    if (backend === 'json') {
      it('restore over a LIVE JSON catalog replaces .revisions/ (never merges), and the pre-restore safety zip keeps the newer history (R12)', async () => {
        await withHistory('r-x', 2);                                    // 1,2; current 3
        const ids = ['r-x'];
        const atBackup = asObject(truth(cat, ids));
        refresh();
        const out = runAutoBackupOnce();
        expect(out, 'fixture: an auto-backup was written').toBeTruthy();
        const digest = (await verifyRevisions()).revisions.digest;
        await overwrite('r-x', { body: 'r-x v3' });
        await overwrite('r-x', { body: 'r-x v4' });
        expect(truth(cat, ids).get('r-x')!.revisions.map(r => r.revision), 'fixture: newer history on the live catalog').toEqual([1, 2, 3, 4]);

        closeAll();
        const backups = path.join(sandbox, 'backups');
        const zipsBefore = new Set(fs.readdirSync(backups));
        const res = await new AdminPanel().restoreBackup(path.basename(out!, '.zip'));
        expect(res.success, res.message).toBe(true);
        refresh();
        expect(asObject(truth(cat, ids)), 'the backup\'s point in time, not a merge of two').toEqual(atBackup);
        const after = await verifyRevisions();
        expect(after.revisions.findings).toEqual([]);
        expect(after.revisions.digest).toBe(digest);

        const safety = fs.readdirSync(backups).filter(f => !zipsBefore.has(f) && f.startsWith('pre_restore_') && f.endsWith('.zip'));
        expect(safety, 'fixture: one pre-restore safety zip').toHaveLength(1);
        const names = new AdmZip(path.join(backups, safety[0])).getEntries().map(e => e.entryName.replace(/\\/g, '/'));
        for (const r of [3, 4]) expect(names, `the safety zip keeps post-backup revision ${r}`).toContain(`.revisions/r-x/${pad(r)}.json`);
      });

      it('restore over a LIVE JSON catalog never lowers a high-water record, and a re-add continues above it (R12, §5.1 ABA)', async () => {
        await withHistory('r-h', 1);                                    // [1]; current 2
        refresh();
        const out = runAutoBackupOnce();
        expect(out, 'fixture: an auto-backup was written').toBeTruthy();
        const zipped = new AdmZip(out!).getEntries().map(e => e.entryName.replace(/\\/g, '/'));
        expect(zipped, 'fixture: a live JSON id has no high-water record in the backup').not.toContain('.revisions/_hwm/r-h');
        await overwrite('r-h', { body: 'r-h v2' });
        await overwrite('r-h', { body: 'r-h v3' });                     // [1,2,3]; current 4
        expect((await mut('remove', { ids: ['r-h'] })).error).toBeUndefined();   // captures 4
        expect(hwmRecord(cat, 'r-h'), 'fixture: the remove raised the mark above the record the backup holds').toBe(4);

        closeAll();
        const res = await new AdminPanel().restoreBackup(path.basename(out!, '.zip'));
        expect(res.success, res.message).toBe(true);
        refresh();
        const t = truth(cat, ['r-h']).get('r-h')!;
        expect([t.revisions.map(r => r.revision), t.activeRevision], 'fixture: the backup\'s point in time').toEqual([[1], 2]);
        expect(hwmRecord(cat, 'r-h'), 'the mark stays at its post-remove value').toBe(4);

        await overwrite('r-h', { body: 'r-h after restore' });
        expect(activeEntry(cat, 'r-h')?.contentRevision, 'never reuses 3 or 4, which the safety zip still holds with other content').toBe(5);
      });

      // Morpheus S9 gate (fix-forward): a restore that fails leaves the catalog as it was, records and history alike.
      /** Every file under .revisions/ but _locks/, with its content. */
      const treeOf = (): Record<string, string> => {
        const out: Record<string, string> = {};
        const walk = (d: string, rel: string): void => {
          for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            if (!rel && e.name === '_locks') continue;
            const r = rel ? `${rel}/${e.name}` : e.name;
            if (e.isDirectory()) walk(path.join(d, e.name), r); else out[r] = fs.readFileSync(path.join(d, e.name), 'utf8');
          }
        };
        walk(path.join(cat.dir, '.revisions'), '');
        return out;
      };
      const asideDirs = (): string[] => fs.readdirSync(cat.dir).filter(n => n.startsWith('.revisions-replaced-'));

      /** r-f: a backup at [1,2] (current 3), then the live catalog moves on to [1..4] (current 5). */
      async function liveAheadOfBackup(): Promise<{ out: string; record: string; tree: Record<string, string> }> {
        await withHistory('r-f', 2);
        refresh();
        const out = runAutoBackupOnce();
        expect(out, 'fixture: an auto-backup was written').toBeTruthy();
        await overwrite('r-f', { body: 'r-f v3' });
        await overwrite('r-f', { body: 'r-f v4' });
        closeAll();
        return { out: out!, record: fs.readFileSync(path.join(cat.dir, 'r-f.json'), 'utf8'), tree: treeOf() };
      }

      it('a restore whose history tree fails to write rolls back: the records and the tree are exactly as before, nothing left aside', async () => {
        const { out, record, tree } = await liveAheadOfBackup();
        expect(Object.keys(tree).filter(n => n.startsWith('r-f/')).length, 'fixture: live history beyond the backup').toBeGreaterThan(2);
        // A carried file, then an entry below it as if it were a directory: the second write fails after the first landed.
        const zip = new AdmZip(out);
        zip.addFile('.revisions/r-f/zz.json', Buffer.from('{}'));
        zip.addFile('.revisions/r-f/zz.json/x', Buffer.from('{}'));
        zip.writeZip(out);

        const res = await new AdminPanel().restoreBackup(path.basename(out, '.zip'));
        expect(res.success, 'fixture: the tree write fails').toBe(false);
        expect(fs.readFileSync(path.join(cat.dir, 'r-f.json'), 'utf8'), 'the record is not restored without its history').toBe(record);
        expect(treeOf(), 'the live tree is put back exactly').toEqual(tree);
        expect(asideDirs(), 'nothing left aside').toEqual([]);
        refresh();
        expect((await verifyRevisions()).revisions.findings).toEqual([]);
      });

      it('a SQLite-mode dashboard restore of a history-bearing JSON backup re-ingests the history: same revisions, events and digest (R11 seam)', async () => {
        await withHistory('s-x', 2);
        await withHistory('s-t', 1);
        expect((await mut('remove', { ids: ['s-t'] })).error).toBeUndefined();
        const ids = ['s-x', 's-t'];
        const want = asObject(truth(cat, ids));
        const digest = (await verifyRevisions()).revisions.digest;
        refresh();
        const out = runAutoBackupOnce();
        expect(out, 'fixture: a JSON auto-backup was written').toBeTruthy();

        const sq = enterCatalog(sandbox, 'sq', 'sqlite');
        const res = await new AdminPanel().restoreBackup(path.basename(out!, '.zip'));
        expect(res.success, res.message).toBe(true);
        expect(res.sqliteIngest?.errors, 'the re-ingest copied the history without conflicts').toBe(0);
        refresh();
        const got = asObject(truth(sq, ids));
        for (const id of ids) {
          expect(got[id].revisions, `${id}: revisions as backed up`).toEqual(want[id].revisions);
          expect(asExported(got[id].events as unknown as Rec[]), `${id}: events as backed up`).toEqual(asExported(want[id].events as unknown as Rec[]));
          expect(got[id].activeRevision, `${id}: the record`).toBe(want[id].activeRevision);
        }
        const after = await verifyRevisions();
        expect(after.revisions.findings).toEqual([]);
        expect(after.revisions.digest, 'the same history on the other backend').toBe(digest);
      });

      it('a restore whose move-aside fails part-way puts back what moved and deletes nothing still in place', async () => {
        const { out, record, tree } = await liveAheadOfBackup();
        const root = path.join(cat.dir, '.revisions');
        expect(fs.readdirSync(root).filter(n => n !== '_locks').length, 'fixture: more than one entry to move aside').toBeGreaterThan(1);
        const rename = fs.renameSync;
        let asideMoves = 0;
        const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
          if (String(to).includes('.revisions-replaced-') && String(from).startsWith(root) && ++asideMoves === 2) throw new Error('injected: rename failed');
          return rename(from, to);
        });
        let res: { success: boolean; message: string };
        try { res = await new AdminPanel().restoreBackup(path.basename(out, '.zip')); } finally { spy.mockRestore(); }
        expect(asideMoves, 'fixture: the failure hit the second move').toBe(2);
        expect(res.success, 'fixture: the move-aside fails').toBe(false);
        expect(treeOf(), 'every entry is back, none deleted').toEqual(tree);
        expect(asideDirs(), 'nothing left aside').toEqual([]);
        expect(fs.readFileSync(path.join(cat.dir, 'r-f.json'), 'utf8'), 'the record is not restored without its history').toBe(record);
      });
    }

    it('guard: a pre-mutation zip (purge and bulk paths) never carries history unless backupHistory is passed (Briggs N3)', async () => {
      await withHistory('p-live', 2);
      const out = backupInstructionsDir(['p-live']);
      if (backend === 'json') {
        const names = new AdmZip(out).getEntries().map(e => e.entryName.replace(/\\/g, '/'));
        expect(names, 'fixture: the zip holds the catalog').toContain('p-live.json');
        expect(names.filter(n => n.includes('.revisions') || n.endsWith('.db'))).toEqual([]);
      } else {
        // #867 S1: on SQLite the pre-mutation backup is an index.db snapshot (it used to be a zip of the
        // instructions dir, which holds no records there). N3 still holds: the snapshot keeps no revisions.
        const db = new DatabaseSync(path.join(out, 'index.db'), { readOnly: true });
        try {
          expect((db.prepare('SELECT id FROM instructions').all() as Array<{ id: string }>).map(r => r.id), 'fixture: the snapshot holds the catalog').toContain('p-live');
          expect((db.prepare('SELECT COUNT(*) AS n FROM instruction_revisions').get() as { n: number }).n).toBe(0);
          expect((db.prepare('SELECT COUNT(*) AS n FROM instruction_revision_events').get() as { n: number }).n).toBe(0);
        } finally { db.close(); }
      }
    });

    // ── export ───────────────────────────────────────────────────────────

    it('guard: export without includeHistory carries no history', async () => {
      await withHistory('e-live', 2);
      const ops = truth(cat, ['e-live']).get('e-live')!.revisions.map(r => r.opId);
      expect(ops, 'fixture').toHaveLength(2);
      const r = await dispatch('export', { ids: ['e-live'] });
      expect(r.error, JSON.stringify(r)).toBeUndefined();
      expect((r.items as Rec[]).map(i => i.id)).toEqual(['e-live']);
      const text = JSON.stringify(r);
      for (const k of ['revisions', 'revision-export', ...ops]) expect(text, k).not.toContain(k);
    });

    it('export includeHistory requires ids, 1..50, refused as invalid_params (R9, the S6/S7 code)', async () => {
      await withHistory('e-live', 1);
      const refused = async (params: Rec): Promise<Rec> => await dispatch('export', params).catch((e: unknown) => ({ error: String(e) }));
      const fifty = Array.from({ length: 50 }, (_, i) => (i === 0 ? 'e-live' : `e-${i}`));
      for (const [label, params] of [['no ids', { includeHistory: true }], ['empty ids', { includeHistory: true, ids: [] }],
        ['51 ids', { includeHistory: true, ids: [...fifty, 'e-51'] }]] as Array<[string, Rec]>) {
        const r = await refused(params);
        expect(r.error, label).toBe('invalid_params');
        const message = JSON.stringify({ ...r, error: undefined });
        for (const bound of [/\b1\b/, /\b50\b/]) expect(message, `${label}: the message names the 1..50 bound`).toMatch(bound);
      }
      expect((await refused({ includeHistory: true, ids: fifty })).error, 'fixture: 50 ids is accepted').toBeUndefined();
    });

    async function exportHistory(ids: string[]): Promise<ExportDoc> {
      const r = await dispatch('export', { ids, includeHistory: true });
      expect(r.error, JSON.stringify(r).slice(0, 300)).toBeUndefined();
      expect(r.format, 'the §12 document').toBe('index-server/revision-export');
      // As the wire delivers it: in process, `current` is the loaded index's own object, which a later write changes.
      return JSON.parse(JSON.stringify(r)) as ExportDoc;
    }
    const itemOf = (doc: ExportDoc, id: string): ExportItem => {
      const item = doc.items.find(i => i.id === id);
      expect(item, `the export holds ${id}`).toBeDefined();
      return item!;
    };

    /** e-live 1,2 (current 3); e-tomb 1,2 (removed); e-pruned 3 kept, 1..2 pruned with the anchor. */
    async function exportSource(): Promise<string[]> {
      await withHistory('e-live', 2);
      await withHistory('e-tomb', 1);
      expect((await mut('remove', { ids: ['e-tomb'] })).error).toBeUndefined();
      await withHistory('e-pruned', 3);
      expect((await mut('pruneRevisions', { id: 'e-pruned', keepLatest: 1, dryRun: false })).error).toBeUndefined();
      const ids = ['e-live', 'e-tomb', 'e-pruned'];
      const t = truth(cat, ids);
      expect(ids.map(id => t.get(id)!.revisions.map(r => r.revision)), 'fixture').toEqual([[1, 2], [1, 2], [3]]);
      expect(t.get('e-pruned')!.events.map(e => e.kind), 'fixture: the prune anchor').toEqual(['pruned']);
      refresh();
      return ids;
    }

    it('export includeHistory returns the §12 document: every kept revision as stored, events, a tombstone with current null', async () => {
      const ids = await exportSource();
      const t = truth(cat, ids);
      const doc = await exportHistory(ids);
      expect(doc.formatVersion).toBe(1);
      expect(Number.isFinite(Date.parse(doc.exportedAt)), 'exportedAt is ISO').toBe(true);
      expect(typeof doc.source.serverVersion).toBe('string');
      expect(typeof doc.source.schemaVersion).toBe('string');
      for (const id of ids) {
        const item = itemOf(doc, id);
        expect(item.archived).toBe(false);
        expect([...item.revisions].sort(byRevision).map(s12), `${id}: revisions as stored`).toEqual(t.get(id)!.revisions.map(s12));
        // R9: events as stored minus seq, one rule for every kind (the prune anchor's detail included).
        expect(item.events, `${id}: events`).toEqual(asExported(t.get(id)!.events as unknown as Rec[]));
      }
      expect(itemOf(doc, 'e-pruned').events[0].detail, 'fixture: the anchor carries its detail').toMatchObject({ through: 2 });
      expect(itemOf(doc, 'e-live').current).toMatchObject({ id: 'e-live', body: 'e-live v2', contentRevision: 3 });
      expect(itemOf(doc, 'e-tomb').current, 'a tombstone').toBeNull();
    });

    it('export includeHistory lists unknown ids, and archived ids unless includeArchived, in notFound; includeArchived exports the archived record (R9)', async () => {
      await withHistory('x-live', 1);
      await withHistory('x-arch', 1);
      expect((await mut('archive', { ids: ['x-arch'] })).archived).toBe(1);
      const t = truth(cat, ['x-live', 'x-arch']);
      expect([t.get('x-arch')!.activeRevision, t.get('x-arch')!.archivedRevision, t.get('x-arch')!.revisions.length], 'fixture: archived with history').toEqual([null, 2, 1]);
      refresh();

      const plain = await exportHistory(['x-live', 'x-arch', 'x-none']);
      expect(plain.items.map(i => i.id), 'the other items are still returned').toEqual(['x-live']);
      expect([...(plain as unknown as { notFound: string[] }).notFound].sort()).toEqual(['x-arch', 'x-none']);

      const withArchived = await call('index_dispatch', { action: 'export', ids: ['x-live', 'x-arch', 'x-none'], includeHistory: true, includeArchived: true }) as unknown as ExportDoc & { notFound: string[] };
      expect(withArchived.notFound).toEqual(['x-none']);
      expect(itemOf(withArchived, 'x-live').archived).toBe(false);
      const arch = itemOf(withArchived, 'x-arch');
      expect(arch.archived).toBe(true);
      expect(arch.current, 'current is the archived record').toMatchObject({ id: 'x-arch', contentRevision: 2, body: (archivedEntry(cat, 'x-arch') as Rec).body });
      expect(arch.revisions.map(r => r.revision)).toEqual([1]);
    });

    it('export includeHistory is never cut by the CI response limiter: every item comes back (R9 corrects §12)', async () => {
      const ids = ['l-1', 'l-2', 'l-3', 'l-4', 'l-5'];
      for (const id of ids) await withHistory(id, 1, `${id} ${'x'.repeat(15_000)}`);
      const savedCi = process.env.CI;
      process.env.CI = 'true';
      reloadRuntimeConfig();
      try {
        const cut = await dispatch('export', { ids });
        expect([cut.ciLimited, (cut.items as Rec[]).length], 'fixture: under CI the plain export IS cut to 3').toEqual([true, 3]);
        const doc = await exportHistory(ids);
        expect(doc).not.toHaveProperty('ciLimited');
        expect(doc.items.map(i => i.id).sort()).toEqual(ids);
        for (const id of ids) expect(itemOf(doc, id).revisions.map(r => r.revision), id).toEqual([1]);
      } finally {
        if (savedCi === undefined) delete process.env.CI; else process.env.CI = savedCi;
        reloadRuntimeConfig();
      }
    });

    // ── import (§12 collision table) ─────────────────────────────────────

    async function importHistory(doc: unknown): Promise<Rec> {
      const r = await call('index_import', { entries: doc, history: true });
      refresh();
      return r;
    }

    it('import history into an empty catalog keeps numbers, opIds, timestamps, hashes and the prune anchor; integrity is clean', async () => {
      const ids = await exportSource();
      const want = truth(cat, ids);
      const doc = await exportHistory(ids);
      const dst = enterCatalog(sandbox, 'dst', backend);
      const r = await importHistory(doc);
      expect(r.error, JSON.stringify(r).slice(0, 300)).toBeUndefined();
      for (const id of ids) expect(rejectionOf(r, id), id).toBeUndefined();
      expect([r.imported, r.errors], 'R10: three new ids, no refusals').toEqual([3, []]);

      const got = truth(dst, ids);
      for (const id of ids) {
        expect(got.get(id)!.revisions, `${id}: every revision field as exported`).toEqual(want.get(id)!.revisions);
        // R9/R10: events go in as stored (minus seq), so export -> import keeps the digest; the prune anchor is one of them.
        expect(asExported(got.get(id)!.events as unknown as Rec[]), `${id}: events as exported`).toEqual(asExported(want.get(id)!.events as unknown as Rec[]));
        expect(got.get(id)!.highWater, `${id}: a later write never reuses an imported number`).toBeGreaterThanOrEqual(want.get(id)!.highWater);
      }
      expect(got.get('e-tomb')!.activeRevision, 'a tombstone imports as a tombstone').toBeNull();
      const live = activeEntry(dst, 'e-live');
      expect(live?.body).toBe('e-live v2');
      expect(Number(live?.contentRevision), 'current sits above every imported revision').toBeGreaterThan(2);
      expect((await verifyRevisions()).revisions.findings, 'the pruned chain still anchors after import').toEqual([]);
    });

    it('import fast-forwards when every overlapping revision has the same snapshotHash: only newer revisions are appended', async () => {
      await withHistory('f-x', 2);
      const doc1 = await exportHistory(['f-x']);
      await overwrite('f-x', { body: 'f-x v3' });
      await overwrite('f-x', { body: 'f-x v4' });
      const want = truth(cat, ['f-x']).get('f-x')!;
      expect(want.revisions.map(r => r.revision), 'fixture').toEqual([1, 2, 3, 4]);
      const doc2 = await exportHistory(['f-x']);

      const dst = enterCatalog(sandbox, 'dst', backend);
      expect(rejectionOf(await importHistory(doc1), 'f-x'), 'first import').toBeUndefined();
      expect(truth(dst, ['f-x']).get('f-x')!.revisions.map(r => r.revision), 'fixture: the older history is local').toEqual([1, 2]);
      const r = await importHistory(doc2);
      expect(r.error, JSON.stringify(r).slice(0, 300)).toBeUndefined();
      expect(rejectionOf(r, 'f-x')).toBeUndefined();
      expect([r.imported, r.overwritten], 'R10: a fast-forward counts as overwritten').toEqual([0, 1]);
      expect(truth(dst, ['f-x']).get('f-x')!.revisions).toEqual(want.revisions);
      expect(activeEntry(dst, 'f-x')?.body).toBe('f-x v4');
      expect((await verifyRevisions()).revisions.findings, 'current stays above the appended revisions').toEqual([]);
    });

    /** f-x: doc1 = revisions 1,2 (current 3); doc2 = revisions 1..4 (current 5). */
    async function twoExports(): Promise<[ExportDoc, ExportDoc]> {
      await withHistory('f-x', 2);
      const doc1 = await exportHistory(['f-x']);
      await overwrite('f-x', { body: 'f-x v3' });
      await overwrite('f-x', { body: 'f-x v4' });
      const doc2 = await exportHistory(['f-x']);
      expect([doc1, doc2].map(d => itemOf(d, 'f-x').revisions.length), 'fixture').toEqual([2, 4]);
      return [doc1, doc2];
    }

    it('import refuses a fast-forward over a local current edited with capture off (history_conflict); nothing changes (R10a)', async () => {
      const [doc1, doc2] = await twoExports();
      const dst = enterCatalog(sandbox, 'dst', backend);
      expect(rejectionOf(await importHistory(doc1), 'f-x'), 'fixture: the older history is local').toBeUndefined();
      setFlag(false); refresh();
      await overwrite('f-x', { body: 'local edit, capture off' });      // in no history, local or imported
      setFlag(true); refresh();
      const before = asObject(truth(dst, ['f-x']));
      expect(before['f-x'].revisions.map(r => r.revision), 'fixture: revisions agree with doc2 where they overlap').toEqual([1, 2]);
      expect(activeEntry(dst, 'f-x')?.body, 'fixture').toBe('local edit, capture off');

      const r = await importHistory(doc2);
      expect(rejectionOf(r, 'f-x')).toBe('history_conflict');
      expect(asObject(truth(dst, ['f-x'])), 'nothing written').toEqual(before);
      expect(activeEntry(dst, 'f-x')?.body, 'the local edit is not overwritten without a trace').toBe('local edit, capture off');
    });

    it('import of a document behind local history is a no-op counted in skipped (R10b)', async () => {
      const [doc1, doc2] = await twoExports();
      const dst = enterCatalog(sandbox, 'dst', backend);
      expect(rejectionOf(await importHistory(doc2), 'f-x'), 'fixture: the newer history is local').toBeUndefined();
      const before = asObject(truth(dst, ['f-x']));
      const current = activeEntry(dst, 'f-x');
      expect([before['f-x'].revisions.length, current?.body], 'fixture').toEqual([4, 'f-x v4']);

      const r = await importHistory(doc1);
      expect([r.imported ?? 0, r.overwritten ?? 0, r.skipped, r.errors], 'skipped, not refused').toEqual([0, 0, 1, []]);
      expect(asObject(truth(dst, ['f-x'])), 'nothing written').toEqual(before);
      expect(activeEntry(dst, 'f-x'), 'the newer current stays').toEqual(current);
    });

    it('import rejects an item whose revision number has a different snapshotHash locally (history_conflict); nothing changes', async () => {
      await withHistory('h-x', 2);
      const doc = await exportHistory(['h-x']);
      const dst = enterCatalog(sandbox, 'dst', backend);
      await withHistory('h-x', 2, 'local');
      const before = asObject(truth(dst, ['h-x']));
      expect(before['h-x'].revisions.map(r => r.revision), 'fixture: local history at the same numbers').toEqual([1, 2]);
      expect(before['h-x'].revisions[0].snapshotHash, 'fixture: different content').not.toBe(doc.items[0]?.revisions?.[0]?.snapshotHash);

      const r = await importHistory(doc);
      expect(rejectionOf(r, 'h-x')).toBe('history_conflict');
      expect(asObject(truth(dst, ['h-x']))).toEqual(before);
      expect(activeEntry(dst, 'h-x')?.body).toBe('local v2');
    });

    it('import rejects an item whose revision number has a different snapshotHash under a local tombstone (history_conflict); nothing is written', async () => {
      // With no local current record, the revision-number check is the only guard.
      await withHistory('h-t', 3);                                      // 1..3; current 4
      const doc = await exportHistory(['h-t']);
      const dst = enterCatalog(sandbox, 'dst', backend);
      await withHistory('h-t', 1, 'local');                             // [1]; current 2
      expect((await mut('remove', { ids: ['h-t'] })).error).toBeUndefined();   // captures 2: a tombstone
      const before = asObject(truth(dst, ['h-t']));
      expect([before['h-t'].revisions.map(r => r.revision), before['h-t'].activeRevision, before['h-t'].archivedRevision], 'fixture: a local tombstone').toEqual([[1, 2], null, null]);
      expect(before['h-t'].revisions[0].snapshotHash, 'fixture: different content').not.toBe(itemOf(doc, 'h-t').revisions[0].snapshotHash);
      expect(itemOf(doc, 'h-t').revisions.length, 'fixture: the document is not behind the catalog').toBeGreaterThan(before['h-t'].revisions.length);

      const r = await importHistory(doc);
      expect(rejectionOf(r, 'h-t')).toBe('history_conflict');
      expect([r.imported ?? 0, r.overwritten ?? 0], 'not accepted').toEqual([0, 0]);
      expect(asObject(truth(dst, ['h-t'])), 'nothing written').toEqual(before);
      expect(activeEntry(dst, 'h-t')).toBeNull();
    });

    it('import refuses an active item over a local archived-only record (history_conflict): it never leaves an active+archived twin (Morpheus S9 gate, decision 3)', async () => {
      await withHistory('a-tw', 1);                                     // [1]; current 2, body v1
      const doc1 = await exportHistory(['a-tw']);
      await overwrite('a-tw', { body: 'a-tw x' });
      await overwrite('a-tw', { body: 'a-tw v1' });                     // [1,2,3]; current 4, body v1 again
      const doc2 = await exportHistory(['a-tw']);
      const dst = enterCatalog(sandbox, 'dst', backend);
      expect(rejectionOf(await importHistory(doc1), 'a-tw'), 'fixture: the older history is local').toBeUndefined();
      expect((await mut('archive', { ids: ['a-tw'] })).archived).toBe(1);
      refresh();
      const before = asObject(truth(dst, ['a-tw']));
      expect([before['a-tw'].activeRevision, before['a-tw'].archivedRevision], 'fixture: archived only').toEqual([null, 2]);
      // Without the archived-only check this passes R10's local-current test (the archived content equals the imported
      // current) and the item is written active beside the archived record.
      expect((archivedEntry(dst, 'a-tw') as Rec).body, 'fixture: the archived content is the imported current').toBe(itemOf(doc2, 'a-tw').current!.body);

      const r = await importHistory(doc2);
      expect(rejectionOf(r, 'a-tw')).toBe('history_conflict');
      expect([r.imported ?? 0, r.overwritten ?? 0], 'not accepted').toEqual([0, 0]);
      expect(activeEntry(dst, 'a-tw'), 'no active twin beside the archived record').toBeNull();
      expect(asObject(truth(dst, ['a-tw'])), 'nothing written').toEqual(before);
    });

    it('import rejects an item whose opId already exists under another id (duplicate_op_id); nothing is written for it', async () => {
      await withHistory('o-x', 1);
      const doc = await exportHistory(['o-x']);
      const op = itemOf(doc, 'o-x').revisions[0].opId;
      const dst = enterCatalog(sandbox, 'dst', backend);
      await withHistory('o-y', 1);
      rawPut(dst, { ...truth(dst, ['o-y']).get('o-y')!.revisions[0], opId: op });
      expect(truth(dst, ['o-y']).get('o-y')!.revisions[0].opId, 'fixture: the opId is taken locally').toBe(op);

      const r = await importHistory(doc);
      expect(rejectionOf(r, 'o-x')).toBe('duplicate_op_id');
      const got = truth(dst, ['o-x']).get('o-x')!;
      expect([got.revisions, got.activeRevision]).toEqual([[], null]);
    });

    it('import rejects an item whose chain does not verify (history_invalid) and still imports the valid item beside it', async () => {
      await withHistory('v-bad', 2);
      await withHistory('v-ok', 1);
      const doc = await exportHistory(['v-bad', 'v-ok']);
      const bad = itemOf(doc, 'v-bad');
      bad.revisions = bad.revisions.map(x => (x.revision === 1 ? { ...x, snapshot: { ...x.snapshot, body: 'edited after export' } } : x));
      const want = truth(cat, ['v-ok']).get('v-ok')!.revisions;
      const dst = enterCatalog(sandbox, 'dst', backend);

      const mark = auditMark();
      const r = await importHistory(doc);
      expect(rejectionOf(r, 'v-bad')).toBe('history_invalid');
      const got = truth(dst, ['v-bad', 'v-ok']);
      expect([got.get('v-bad')!.revisions, got.get('v-bad')!.activeRevision], 'nothing written for the invalid item').toEqual([[], null]);
      expect(got.get('v-ok')!.revisions, 'the valid item is imported').toEqual(want);
      // R10 / A-5: one audit row per accepted item, none for a refused one; ids and counts, never content.
      const okRows = auditSince(mark, 'v-ok');
      expect(okRows, JSON.stringify(okRows)).toHaveLength(1);
      expect(JSON.stringify(okRows[0]), 'no content in the audit row').not.toContain('v-ok v');
      expect(auditSince(mark, 'v-bad'), 'a refused item writes no audit row').toEqual([]);
    });

    it('import history:true refuses anything but the §12 document, and writes nothing', async () => {
      const r = await importHistory([{ id: 'n-x', title: 'n-x', body: 'plain entry', priority: 50, audience: 'all', requirement: 'optional', categories: ['general'] }]);
      expect(r.error, JSON.stringify(r).slice(0, 300)).toBeDefined();
      expect(activeEntry(cat, 'n-x')).toBeNull();
    });

    // ── migration to the other backend ───────────────────────────────────

    const MIG_IDS = ['m-live', 'm-gap', 'm-tomb', 'm-arch', 'm-pruned'];

    /** Every shape of history: plain, a declared gap, a tombstone, an archived record, a pruned prefix. */
    async function migrationSource(): Promise<void> {
      await withHistory('m-live', 2);
      await create('m-gap', { body: 'g0' });
      await overwrite('m-gap', { body: 'g1' });
      setFlag(false); refresh();
      await overwrite('m-gap', { body: 'g2' });
      setFlag(true); refresh();
      await overwrite('m-gap', { body: 'g3' });
      await withHistory('m-tomb', 1);
      expect((await mut('remove', { ids: ['m-tomb'] })).error).toBeUndefined();
      await withHistory('m-arch', 1);
      expect((await mut('archive', { ids: ['m-arch'] })).archived).toBe(1);
      await withHistory('m-pruned', 3);
      expect((await mut('pruneRevisions', { id: 'm-pruned', keepLatest: 1, dryRun: false })).error).toBeUndefined();
      const t = truth(cat, MIG_IDS);
      expect(MIG_IDS.map(id => t.get(id)!.revisions.map(r => r.revision)), 'fixture').toEqual([[1, 2], [1, 3], [1, 2], [1], [3]]);
      expect(t.get('m-gap')!.revisions[1].gap, 'fixture: a declared gap').toEqual({ from: 2, to: 2 });
      expect(MIG_IDS.map(id => t.get(id)!.events.map(e => e.kind)), 'fixture: events').toEqual([[], [], ['removed'], ['archived'], ['pruned']]);
    }

    function migrate(src: Catalog, dst: Catalog, opts: MigrationOptions = {}): MigrationErrors {
      closeAll();
      const o: MigrationOptions = { usageSnapshotPath: null, ...opts };
      return src.backend === 'json' ? migrateJsonToSqlite(src.dir, dst.dbPath!, o) : migrateSqliteToJson(src.dbPath!, dst.dir, o);
    }

    it(`migration ${backend} -> ${other(backend)} preserves every revision, event, high-water mark and record number, and the revision digest`, async () => {
      await migrationSource();
      const want = asObject(truth(cat, MIG_IDS));
      const digest = (await verifyRevisions()).revisions.digest;
      const windows = (await dispatch('revisionStatus')).captureStateWindows as Rec[];
      expect(windows, 'fixture: migrationSource toggled the flag, so the source has a closed window').toHaveLength(1);
      const dst = catalogAt(sandbox, 'dst', other(backend));
      const r = migrate(cat, dst);
      expect(r.errors).toEqual([]);
      expect(asObject(truth(dst, MIG_IDS))).toEqual(want);
      enterCatalog(sandbox, 'dst', other(backend));
      const v = await verifyRevisions();
      expect(v.revisions.findings).toEqual([]);
      expect(v.revisions.digest, 'the same history gives the same digest on either backend').toBe(digest);
      expect((await dispatch('revisionStatus')).captureStateWindows, 'R11: the capture-state log migrates').toEqual(windows);
    });

    it(`migration ${backend} -> ${other(backend)} interrupted at every progress point, then rerun, ends exactly where an uninterrupted run does`, async () => {
      await migrationSource();
      const want = asObject(truth(cat, MIG_IDS));
      const ticks: Array<[number, number]> = [];
      const ref = catalogAt(sandbox, 'ref', other(backend));
      expect(migrate(cat, ref, { onProgress: (n: number, total: number) => { ticks.push([n, total]); } }).errors).toEqual([]);
      expect(asObject(truth(ref, MIG_IDS)), 'the uninterrupted run').toEqual(want);
      const calls = ticks.length;
      expect(calls, 'progress is reported while history is copied too, so an interruption can land inside it').toBeGreaterThan(4);
      // R11: `total` counts the history units up front; `current` rises strictly, by one, to `total`.
      expect(ticks, 'onProgress(current, total)').toEqual(ticks.map((_, i) => [i + 1, calls]));

      for (let k = 1; k < calls; k++) {
        const dst = catalogAt(sandbox, `int-${k}`, other(backend));
        expect(() => migrate(cat, dst, { onProgress: (n: number) => { if (n === k) throw new Error(`simulated crash at ${k}`); } })).toThrow(`simulated crash at ${k}`);
        const r = migrate(cat, dst);
        expect(r.errors, `rerun after a crash at progress ${k}`).toEqual([]);
        expect(asObject(truth(dst, MIG_IDS)), `crash at progress ${k}`).toEqual(want);
      }
    });

    it(`migration ${backend} -> ${other(backend)} captures nothing, even with capture on and target rows displaced (preserveRevision, #775 insertArchived)`, async () => {
      // The target already holds two of the ids, written with capture off so it has no history of its own.
      enterCatalog(sandbox, 'dst', other(backend));
      setFlag(false);
      await create('m-live', { body: 'target-only content' });
      await create('m-arch', { body: 'target-only content' });
      setFlag(true);
      const dst = catalogAt(sandbox, 'dst', other(backend));
      const pre = truth(dst, ['m-live', 'm-arch']);
      expect([pre.get('m-live')!.revisions, pre.get('m-arch')!.revisions, pre.get('m-arch')!.activeRevision], 'fixture: displaced rows, no history').toEqual([[], [], 1]);

      cat = enterCatalog(sandbox, 'src', backend);
      await migrationSource();
      const want = asObject(truth(cat, MIG_IDS));
      expect(process.env.INDEX_SERVER_REVISION_HISTORY_ENABLED, 'fixture: capture is on during the migration').toBe('1');
      expect(migrate(cat, dst).errors).toEqual([]);

      const got = asObject(truth(dst, MIG_IDS));
      expect(got).toEqual(want);
      const leaked = Object.values(got).flatMap(h => h.revisions).filter(r => r.snapshot.body === 'target-only content');
      expect(leaked, 'a displaced target row was captured as a revision').toEqual([]);
    });

    it(`migration ${backend} -> ${other(backend)} rejects an opId the target cannot store as duplicate_op_id, reported per id, never dropped silently`, async () => {
      // JSON -> SQLite: a cross-id duplicate (JSON allows it; SQLite op_id is UNIQUE). SQLite -> JSON: a
      // duplicate within one id (JSON refuses it per id), planted in a SQLite DB rebuilt without the constraint.
      let loser: string; let winner: string | null;
      if (backend === 'json') {
        // R11: the first holder is the lowest id in BYTE order ('-' 0x2d < '_' 0x5f; localeCompare puts
        // dup_a first), whatever the creation order or directory order: dup_a was created first and its
        // opId was copied onto dup-b, yet dup-b keeps it.
        await withHistory('dup_a', 1);
        await withHistory('dup-b', 1);
        const t = truth(cat, ['dup_a', 'dup-b']);
        rawPut(cat, { ...t.get('dup-b')!.revisions[0], opId: t.get('dup_a')!.revisions[0].opId });
        expect(['dup-b', 'dup_a'].sort(), 'fixture: byte order').toEqual(['dup-b', 'dup_a']);
        expect('dup_a'.localeCompare('dup-b'), 'fixture: locale order differs').toBeLessThan(0);
        loser = 'dup_a'; winner = 'dup-b';
      } else {
        await withHistory('dup-c', 2);
        allowDuplicateOpIds(cat);
        const revs = truth(cat, ['dup-c']).get('dup-c')!.revisions;
        rawPut(cat, { ...revs[1], opId: revs[0].opId });
        loser = 'dup-c'; winner = null;
      }
      const ids = winner ? [winner, loser] : [loser];
      const want = truth(cat, ids);
      const ops = [...want.values()].flatMap(h => h.revisions.map(r => r.opId));
      expect(new Set(ops).size, 'fixture: one opId is held twice').toBe(ops.length - 1);

      const dst = catalogAt(sandbox, 'dst', other(backend));
      const r = migrate(cat, dst);
      const named = r.errors.filter(e => (e.file ?? e.id) === loser && /^duplicate_op_id(:|$)/.test(e.error));
      expect(named, JSON.stringify(r.errors)).toHaveLength(1);
      const got = truth(dst, ids);
      expect(got.get(loser)!.revisions, 'the colliding item\'s history is rejected whole, as §12 import does').toEqual([]);
      expect(got.get(loser)!.activeRevision, 'its record still migrates').toBe(want.get(loser)!.activeRevision);
      if (winner) expect(got.get(winner)!.revisions, 'the first holder keeps its history').toEqual(want.get(winner)!.revisions);
    });

    it(`migration ${backend} -> ${other(backend)} never overwrites a target revision that differs: history_conflict for that id, the rest migrate (R11)`, async () => {
      // The target already holds its own m-live history at revision 1, with different content.
      enterCatalog(sandbox, 'dst', other(backend));
      await withHistory('m-live', 1, 'target');
      const dst = catalogAt(sandbox, 'dst', other(backend));
      const theirs = truth(dst, ['m-live']).get('m-live')!.revisions;
      expect(theirs.map(r => r.revision), 'fixture').toEqual([1]);

      cat = enterCatalog(sandbox, 'src', backend);
      await migrationSource();
      const want = asObject(truth(cat, MIG_IDS));
      expect(want['m-live'].revisions[0].snapshotHash, 'fixture: the same number, different content').not.toBe(theirs[0].snapshotHash);

      const r = migrate(cat, dst);
      const conflict = r.errors.filter(e => (e.file ?? e.id) === 'm-live' && /^history_conflict(:|$)/.test(e.error));
      expect(conflict, JSON.stringify(r.errors)).toHaveLength(1);
      expect(r.errors, 'only m-live is refused').toHaveLength(1);
      const got = truth(dst, MIG_IDS);
      expect(got.get('m-live')!.revisions, 'the target\'s revision is never overwritten').toEqual(theirs);
      for (const id of MIG_IDS.filter(i => i !== 'm-live')) expect(got.get(id)!.revisions, id).toEqual(want[id].revisions);

      // A rerun counts identical revisions (same opId and snapshotHash) as already copied: the same single refusal.
      const again = migrate(cat, dst);
      expect(again.errors.map(e => [e.file ?? e.id, /^history_conflict(:|$)/.test(e.error)]), 'rerun').toEqual([['m-live', true]]);
      expect(asObject(truth(dst, MIG_IDS)), 'a rerun changes nothing').toEqual(asObject(got));
    });
  });
}
