/**
 * Epic #668 S11 (#820): an entry removed with its history kept, then brought
 * back out of band at a revision history already holds. Morpheus's ruling on
 * #820 (section E, R1-R5) is the spec. Written red first (TS-8) at 5f5873d0:
 * there the capture guard refuses every write to such an entry with an opaque
 * error (index_add: "internal error"), and default-mode index_remove reports
 * mode "purge".
 *
 * Every catalog row runs on BOTH backends through the REAL handlers (TS-7) and
 * reads ground truth straight from the stores. The out-of-band restore is the
 * removed entry put back exactly as it was stored: on JSON its file bytes, on
 * SQLite its `instructions` row re-inserted with direct SQL.
 *
 *  T1   identical copy at N (history [1, 2], restored at 2): add-overwrite,
 *       patch, governanceUpdate and default remove each succeed; the write
 *       captures nothing and lands at hwm + 1; the next edit captures hwm + 1
 *       chained to revision N; integrity is clean (R1)
 *  T1b  the OLDER copy (restored at 1 while history holds [1, 2]) also counts
 *       as already preserved: revision 1 matches, so the write lands at 3
 *  T2   a DIFFERENT copy at N (2, history [1, 2, 3]): every path, import
 *       included, refuses with revision_conflict naming the id, N, the newest
 *       kept revision and the recovery; nothing is written (R1, R2)
 *  T3   N pruned (restored at 1, history [2]): revision_conflict
 *  T4   from T2, archive then restore renumbers to hwm + 1, the next edit
 *       captures, history is intact, integrity is clean (R3)
 *  T5   default-mode index_remove reports mode "delete" in the response and
 *       the audit row (R5)
 *  T6   a token held only in history never reaches embedding input (box 7)
 *
 * T7 (B6, #816's runbook step-2.1 sentence) is revisionHistoryRunbookDocs.spec.ts.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig.js';
import { forceBootstrapConfirmForTests } from '../../../services/bootstrapGating.js';
import { computeBodyIntegrityHash } from '../../../services/bodyHash.js';
import { readAuditEntries, resetAuditLogCache } from '../../../services/auditLog.js';
import { __setEmbeddingExtractorForTests } from '../../../services/embeddingService.js';
import { resetEmbeddingStore } from '../../../services/storage/factory.js';
import {
  ENV_KEYS, FLAG, TMP, type BackendName, type Catalog, type IdHistory, type Rec,
  activeEntry, call, closeAll, create, enterCatalog, hwmRecord, overwrite, refresh, truth, verifyRevisions, withRawDb,
} from '../../helpers/revisionS9Harness.js';

const EXTRA_ENV = ['INDEX_SERVER_SEMANTIC_ENABLED', 'INDEX_SERVER_EMBEDDING_PATH', 'INDEX_SERVER_SQLITE_VEC_PATH', 'INDEX_SERVER_AUTO_EMBED_ON_IMPORT'];
const saved: Record<string, string | undefined> = {};

/** A process restart onto the same catalog: every handle closed, the index reloaded. */
function restart(): void { closeAll(); refresh(); }

/** The harness's authoring shape (title `T:<id>`), so an add-overwrite changes only the body. */
const ENTRY = (id: string, body: string): Rec => ({ id, title: `T:${id}`, body, priority: 50, audience: 'all', requirement: 'optional', categories: ['general'] });

// ── the out-of-band copy: file bytes (JSON) or the row (SQLite) ───────────

type Stored = { kind: 'json'; text: string } | { kind: 'sqlite'; row: Rec };

/** The entry exactly as stored right now. */
function stored(cat: Catalog, id: string): Stored {
  if (cat.backend === 'json') return { kind: 'json', text: fs.readFileSync(path.join(cat.dir, `${id}.json`), 'utf8') };
  const row = withRawDb(cat, db => db.prepare('SELECT * FROM instructions WHERE id = ?').get(id) as Rec | undefined);
  expect(row, `fixture: ${id} has a row`).toBeDefined();
  return { kind: 'sqlite', row: { ...row! } };
}

/**
 * Put `copy` back with no server involved: `git checkout` of the file, or a
 * partial table restore. `newBody` makes it a different copy at the same
 * contentRevision (its source hash recomputed, so the file itself is sound).
 */
function putBack(cat: Catalog, id: string, copy: Stored, newBody?: string): void {
  if (copy.kind === 'json') {
    let text = copy.text;
    if (newBody !== undefined) {
      const e = JSON.parse(text) as Rec;
      e.body = newBody;
      e.sourceHash = computeBodyIntegrityHash(newBody);
      text = JSON.stringify(e, null, 2);
    }
    fs.writeFileSync(path.join(cat.dir, `${id}.json`), text);
    return;
  }
  const row: Rec = { ...copy.row };
  if (newBody !== undefined) { row.body = newBody; row.source_hash = computeBodyIntegrityHash(newBody); }
  const cols = Object.keys(row);
  withRawDb(cat, db => {
    expect(db.prepare('SELECT COUNT(*) AS n FROM instructions WHERE id = ?').get(id), 'fixture: the row was removed').toEqual({ n: 0 });
    db.prepare(`INSERT INTO instructions (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
      .run(...(cols.map(c => row[c]) as Array<string | number | null>));
  });
}

const nums = (h: IdHistory) => h.revisions.map(r => r.revision);
const hashes = (h: IdHistory) => h.revisions.map(r => [r.revision, r.snapshotHash]);

/** Every string anywhere in a response. */
function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) strings(x, out);
  return out;
}

/**
 * R1/R2: a typed revision_conflict whose message names the id, N, the newest
 * kept revision and both recoveries. Ids in these rows carry no digits, so a
 * number in the message is one of the revision numbers.
 */
function expectConflict(r: Rec, id: string, n: number, kept: number, via: string): void {
  const text = JSON.stringify(r);
  expect(text, `${via}: the refusal is typed revision_conflict: ${text}`).toContain('revision_conflict');
  expect(text, `${via}: not the opaque internal error`).not.toMatch(/internal error/i);
  const msg = strings(r).find(s => s.includes(id) && s.includes('index_archive'));
  expect(msg, `${via}: a message naming the id and the recovery: ${text}`).toBeDefined();
  for (const want of ['index_restore', 'pruneRevisions', 'purgeAll']) expect(msg, `${via}: the hint names ${want}`).toContain(want);
  expect(msg, `${via}: the message names N = ${n}`).toMatch(new RegExp(`\\b${n}\\b`));
  expect(msg, `${via}: the message names the newest kept revision ${kept}`).toMatch(new RegExp(`\\b${kept}\\b`));
}

type Path = 'add' | 'patch' | 'governanceUpdate' | 'remove';
const WRITES: Record<Path | 'import', (id: string) => Promise<Rec>> = {
  add: id => call('index_add', { entry: ENTRY(id, `${id} written after the restore`), overwrite: true, lax: true }),
  patch: id => call('index_patch', { id, op: 'append', text: ' (patched after the restore)' }),
  governanceUpdate: id => call('index_governanceUpdate', { id, owner: 's-eleven-owner' }),
  remove: id => call('index_remove', { ids: [id] }),
  import: id => call('index_import', { entries: [ENTRY(id, `${id} imported after the restore`)], mode: 'overwrite' }),
};
const EDITS: Path[] = ['add', 'patch', 'governanceUpdate'];

/** Whether a write response reports success (each handler has its own envelope). */
function expectWritten(r: Rec, via: string): void {
  const text = JSON.stringify(r);
  expect(r.error, `${via}: ${text}`).toBeUndefined();
  expect(r.success === false, `${via}: ${text}`).toBe(false);
  if (via === 'remove') {
    expect([r.removed, r.errorCount], `remove: ${text}`).toEqual([1, 0]);
  }
}

beforeAll(async () => {
  for (const k of [...ENV_KEYS, ...EXTRA_ENV]) saved[k] = process.env[k];
  process.env.INDEX_SERVER_AUTO_SEED = '0';
  await import('../../../services/handlers.instructions.js');
  await import('../../../services/instructions.dispatcher.js');
  await import('../../../services/handlers.integrity.js');
  await import('../../../services/handlers.search.js');
  forceBootstrapConfirmForTests('s11-out-of-band-restore');
});

afterAll(() => {
  closeAll();
  __setEmbeddingExtractorForTests(null);
  resetEmbeddingStore();
  for (const k of [...ENV_KEYS, ...EXTRA_ENV]) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  reloadRuntimeConfig();
});

const BACKENDS: BackendName[] = ['json', 'sqlite'];

for (const backend of BACKENDS) {
  describe(`S11 #668 out-of-band restore at a kept revision (${backend})`, () => {
    let sandbox = '';
    let cat: Catalog;

    beforeEach(() => {
      fs.mkdirSync(TMP, { recursive: true });
      sandbox = fs.mkdtempSync(path.join(TMP, `s11-oob-${backend}-`));
      process.env.INDEX_SERVER_MUTATION = '1';
      process.env.INDEX_SERVER_AUDIT_LOG = path.join(sandbox, 'audit.jsonl');
      delete process.env[FLAG];                                         // the S11 default: capture on
      reloadRuntimeConfig();
      cat = enterCatalog(sandbox, 'cat', backend);
    });

    afterEach(() => {
      closeAll();
      try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ }
    });

    const historyOf = (id: string): IdHistory => truth(cat, [id]).get(id)!;
    const removeDefault = async (id: string): Promise<Rec> => {
      const r = await call('index_remove', { ids: [id] });
      expect([r.removed, r.errorCount], `fixture: default remove of ${id}: ${JSON.stringify(r)}`).toEqual([1, 0]);
      refresh();
      return r;
    };

    /** history [1, 2] and the record back at `at`: 2 = the removed copy, 1 = the older one. */
    async function restoredOver12(id: string, at: 1 | 2, newBody?: string): Promise<IdHistory> {
      await create(id, { body: `${id} v0` });
      const r1 = stored(cat, id);
      await overwrite(id, { body: `${id} v1` });
      const r2 = stored(cat, id);
      await removeDefault(id);
      putBack(cat, id, at === 1 ? r1 : r2, newBody);
      restart();
      const h = historyOf(id);
      expect([nums(h), h.activeRevision], 'fixture: history [1, 2], the record back at the restored revision').toEqual([[1, 2], at]);
      expect(h.highWater, 'fixture: the high-water mark covers the kept revisions').toBe(2);
      return h;
    }

    /** T2/T4: history [1, 2, 3] and a DIFFERENT copy back at 2. */
    async function differentAt2(id: string): Promise<IdHistory> {
      await create(id, { body: `${id} v0` });
      await overwrite(id, { body: `${id} v1` });
      const r2 = stored(cat, id);
      await overwrite(id, { body: `${id} v2` });
      await removeDefault(id);
      putBack(cat, id, r2, `${id} edited out of band`);
      restart();
      const h = historyOf(id);
      expect([nums(h), h.activeRevision, h.highWater], 'fixture: history [1, 2, 3], a different copy at 2').toEqual([[1, 2, 3], 2, 3]);
      expect(h.revisions[1].snapshot.body, 'fixture: revision 2 holds the original').toBe(`${id} v1`);
      return h;
    }

    it.each<Path>(['add', 'patch', 'governanceUpdate', 'remove'])('T1 identical copy at N: %s succeeds, captures nothing and lands at hwm + 1; the next edit chains to N', async via => {
      const id = `ident-${via.toLowerCase()}`;
      const before = await restoredOver12(id, 2);
      const r = await WRITES[via](id);
      expectWritten(r, via);
      refresh();
      const h = historyOf(id);
      expect(hashes(h), 'already preserved: no new revision, the kept ones untouched').toEqual(hashes(before));
      expect(h.events, 'no capture recorded in the journal').toEqual(before.events);
      expect(h.highWater, 'the high-water mark still covers the kept revisions').toBeGreaterThanOrEqual(2);
      expect((await verifyRevisions()).revisions.findings, 'integrity is clean after the write').toEqual([]);

      if (via === 'remove') {
        expect(r.historyRetained, 'default remove keeps the history').toHaveProperty(id);
        expect(h.activeRevision, 'the record is deleted').toBeNull();
        expect(hwmRecord(cat, id), 'the high-water record is raised past N').toBeGreaterThanOrEqual(2);
        await create(id, { body: `${id} re-added` });                   // a re-add is allocated past the mark
        const back = historyOf(id);
        expect([back.activeRevision, nums(back)], 're-add lands at hwm + 1').toEqual([3, [1, 2]]);
      } else {
        expect(h.activeRevision, 'the write lands at hwm + 1').toBe(before.highWater + 1);
        await overwrite(id, { body: `${id} next edit` });
        const next = historyOf(id);
        expect(nums(next), 'the next edit captures hwm + 1').toEqual([1, 2, 3]);
        expect(next.revisions[2].prevHash, 'chained to revision N').toBe(before.revisions[1].snapshotHash);
        expect(next.revisions[2].gap, 'no gap: 3 follows 2').toBeNull();
        expect(next.activeRevision).toBe(4);
      }
      expect((await verifyRevisions()).revisions.findings, 'integrity is clean after the next write').toEqual([]);
    });

    it.each<Path>(EDITS)('T1b older copy (r1 while kept is [1, 2]): %s succeeds and lands at r3', async via => {
      const id = `older-${via.toLowerCase()}`;
      const before = await restoredOver12(id, 1);
      const r = await WRITES[via](id);
      expectWritten(r, via);
      refresh();
      const h = historyOf(id);
      expect(hashes(h), 'revision 1 already holds this copy: nothing captured').toEqual(hashes(before));
      expect(h.activeRevision, 'allocated past the newest kept revision').toBe(3);
      expect((await verifyRevisions()).revisions.findings).toEqual([]);
      await overwrite(id, { body: `${id} next edit` });
      const next = historyOf(id);
      expect(nums(next)).toEqual([1, 2, 3]);
      expect(next.revisions[2].prevHash, 'the chain continues from the newest kept revision').toBe(before.revisions[1].snapshotHash);
    });

    it.each<Path | 'import'>(['add', 'patch', 'governanceUpdate', 'remove', 'import'])('T2 different copy at N: %s refuses with revision_conflict and writes nothing', async via => {
      const id = `diff-${via.toLowerCase()}`;
      const before = await differentAt2(id);
      const onDisk = activeEntry(cat, id);
      refresh();
      const r = await WRITES[via](id);
      expectConflict(r, id, 2, 3, via);
      refresh();
      const h = historyOf(id);
      expect(hashes(h), 'no revision written').toEqual(hashes(before));
      expect(h.events, 'no event written').toEqual(before.events);
      expect(activeEntry(cat, id), 'the record is unchanged').toEqual(onDisk);
    });

    it.each<Path>(['add', 'patch', 'governanceUpdate', 'remove'])('T3 N pruned (r1 back, history [2]): %s refuses with revision_conflict', async via => {
      const id = `pruned-${via.toLowerCase()}`;
      await create(id, { body: `${id} v0` });
      const r1 = stored(cat, id);
      await overwrite(id, { body: `${id} v1` });
      await removeDefault(id);
      const pruned = await call('index_dispatch', { action: 'pruneRevisions', id, keepLatest: 1, dryRun: false });
      expect(pruned.error, JSON.stringify(pruned)).toBeUndefined();
      putBack(cat, id, r1);
      restart();
      const before = historyOf(id);
      expect([nums(before), before.activeRevision], 'fixture: revision 1 pruned, the r1 copy back').toEqual([[2], 1]);
      const onDisk = activeEntry(cat, id);
      refresh();
      const r = await WRITES[via](id);
      expectConflict(r, id, 1, 2, via);
      refresh();
      expect(hashes(historyOf(id)), 'no revision written').toEqual(hashes(before));
      expect(activeEntry(cat, id), 'the record is unchanged').toEqual(onDisk);
    });

    it('T4 recovery from T2: archive then restore renumbers to hwm + 1; the next edit captures; history intact; integrity clean', async () => {
      const id = 'recover';
      const before = await differentAt2(id);
      expectConflict(await WRITES.add(id), id, 2, 3, 'add');           // what the operator hits first
      refresh();
      const archived = await call('index_archive', { ids: [id] });
      expect(archived.archived, JSON.stringify(archived)).toBe(1);
      refresh();
      const restored = await call('index_restore', { ids: [id] });
      expect([restored.restored, restored.restoreMode], JSON.stringify(restored)).toEqual([1, 'reject']);
      refresh();
      const mid = historyOf(id);
      expect(mid.activeRevision, 'restore renumbers to 1 + high-water').toBe(before.highWater + 1);
      expect(hashes(mid), 'archive and restore capture nothing').toEqual(hashes(before));

      await overwrite(id, { body: `${id} first edit after recovery` });
      const h = historyOf(id);
      expect(nums(h), 'the edit captures the renumbered copy').toEqual([1, 2, 3, 4]);
      expect(hashes(h).slice(0, 3), 'the earlier history is intact').toEqual(hashes(before));
      expect(h.revisions[3].snapshot.body, 'revision 4 is the out-of-band copy').toBe(`${id} edited out of band`);
      expect(h.activeRevision).toBe(5);
      expect((await verifyRevisions()).revisions.findings, 'integrity is clean').toEqual([]);
    });

    it('T5 default-mode index_remove reports mode "delete" in the response and the audit row', async () => {
      const id = 'plain-remove';
      await create(id, { body: `${id} v0` });
      await overwrite(id, { body: `${id} v1` });
      resetAuditLogCache();
      const mark = readAuditEntries(100_000).entries.length;
      const r = await removeDefault(id);
      expect(r.historyRetained, 'fixture: the default keeps history').toHaveProperty(id);
      expect(r.mode, 'R5: the default deletes the record and keeps history; it is not a purge').toBe('delete');
      resetAuditLogCache();
      const rows = (readAuditEntries(100_000).entries.slice(mark) as Array<{ action: string; ids?: string[]; meta?: Rec }>)
        .filter(e => e.action === 'remove' && e.ids?.includes(id));
      expect(rows, 'one remove audit row').toHaveLength(1);
      expect(rows[0].meta?.mode, 'R5: the audit row says delete too').toBe('delete');
    });

    it('T6 a token held only in history never reaches embedding input', async () => {
      const SECRET = 'histonlytokenqx'; // pragma: allowlist secret
      const CURRENT = 'currentmarkerqz';
      process.env.INDEX_SERVER_SEMANTIC_ENABLED = '1';
      process.env.INDEX_SERVER_AUTO_EMBED_ON_IMPORT = '0';
      process.env.INDEX_SERVER_EMBEDDING_PATH = path.join(sandbox, 'embeddings.json');
      process.env.INDEX_SERVER_SQLITE_VEC_PATH = path.join(sandbox, 'embeddings.db');
      reloadRuntimeConfig();
      resetEmbeddingStore();
      const seen: string[] = [];
      __setEmbeddingExtractorForTests(async (text: string) => {
        seen.push(text);
        return { data: Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0)) };
      });
      try {
        const id = 'embed-history';
        await create(id, { title: `T ${SECRET}`, semanticSummary: `summary ${SECRET}`, body: `body ${SECRET}` });
        await overwrite(id, { title: `T ${CURRENT}`, semanticSummary: `summary ${CURRENT}`, body: 'clean body' });
        const h = historyOf(id);
        expect(h.revisions.map(r => r.snapshot.title), 'fixture: the token is held in history').toEqual([`T ${SECRET}`]);
        refresh();
        const r = await call('index_search', { keywords: ['anything'], mode: 'semantic' });
        expect((r.query as Rec | undefined)?.mode, `the semantic path ran: ${JSON.stringify(r).slice(0, 300)}`).toBe('semantic');
        expect(seen.some(t => t.includes(CURRENT)), `positive control: the current entry was embedded: ${JSON.stringify(seen)}`).toBe(true);
        expect(seen.filter(t => t.includes(SECRET)), 'no embedder input carries the history-only token').toEqual([]);
      } finally {
        __setEmbeddingExtractorForTests(null);
        resetEmbeddingStore();
        for (const k of EXTRA_ENV) delete process.env[k];
        reloadRuntimeConfig();
      }
    });
  });
}
