/**
 * Epic #668 S12 (plan S12 "tampered or malformed history: integrity_verify
 * finds it and nothing crashes"; design §11.2 "Tampered or corrupted
 * snapshots").
 *
 * S9's revisionIntegrity.spec.ts plants each finding kind once, with a
 * well-formed record. These rows go after the parsers and the readers: each
 * one damages ONE thing in a catalog with history (truncated, empty, wrong
 * JSON type, wrong field types, impossible numbers, deep nesting, unexpected
 * files and directories, garbage events and high-water records) on the
 * backend where that damage can exist, then asserts, through the server's own
 * surfaces (Q-8):
 *
 *   - integrity_verify answers, with a revision section, and never throws;
 *   - damage that changes what history says is REPORTED: at least one finding
 *     about the damaged id ("finding" rows); clutter that a reader must ignore
 *     changes nothing ("quiet" rows: the digest and findings are unchanged);
 *   - every read action on the damaged id answers instead of throwing, and an
 *     undamaged id's history reads exactly as before;
 *   - the catalog still loads and lists both entries.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig.js';
import { forceBootstrapConfirmForTests } from '../../../services/bootstrapGating.js';
import { revisionFile, revisionsRoot } from '../../../services/storage/revisionPaths.js';
import {
  ENV_KEYS, TMP, type BackendName, type Catalog, type Rec,
  call, closeAll, dispatch, enterCatalog, refresh, setFlag, verifyRevisions, withHistory, withRawDb,
} from '../../helpers/revisionS9Harness.js';

const saved: Record<string, string | undefined> = {};

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.INDEX_SERVER_AUTO_SEED = '0';
  await import('../../../services/handlers.instructions.js');
  await import('../../../services/instructions.dispatcher.js');
  await import('../../../services/handlers.integrity.js');
  forceBootstrapConfirmForTests('s12-revision-tamper');
});

afterAll(() => {
  closeAll();
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  reloadRuntimeConfig();
});

const DEEP = (n: number): string => '['.repeat(n) + ']'.repeat(n);

interface Tamper {
  name: string;
  /**
   * finding: at least one finding about `a` (the digest covers record metadata, not
   * snapshot bodies, so it need not move); quiet: digest and findings unchanged;
   * metadata: a digest-covered field changed, so the digest moves; a finding is optional.
   */
  expect: 'finding' | 'quiet' | 'metadata';
  /** The id the finding must be about (default `a`). */
  about?: string;
  /** The finding that must be among them, exactly this kind on this revision (when the damage has one owner). */
  kind?: { kind: string; revision: number };
  apply: (c: Catalog) => void;
}

const revFile = (c: Catalog, rev: number): string => revisionFile(c.dir, 'a', rev);
const readRev = (c: Catalog, rev: number): Rec => JSON.parse(fs.readFileSync(revFile(c, rev), 'utf8')) as Rec;
const writeRev = (c: Catalog, rev: number, v: unknown): void => fs.writeFileSync(revFile(c, rev), typeof v === 'string' ? v : JSON.stringify(v));
const sql = (c: Catalog, statement: string, ...args: Array<string | number | null>): void => {
  withRawDb(c, db => { db.prepare(statement).run(...args); });
};

const JSON_TAMPERS: Tamper[] = [
  { name: 'revision file truncated mid-JSON', expect: 'finding', kind: { kind: 'unreadable_revision', revision: 2 }, apply: c => { const raw = fs.readFileSync(revFile(c, 2), 'utf8'); writeRev(c, 2, raw.slice(0, Math.floor(raw.length / 2))); } },
  { name: 'revision file empty', expect: 'finding', kind: { kind: 'unreadable_revision', revision: 2 }, apply: c => writeRev(c, 2, '') },
  { name: 'revision file is JSON null', expect: 'finding', kind: { kind: 'unreadable_revision', revision: 2 }, apply: c => writeRev(c, 2, 'null') },
  { name: 'revision file is a JSON array', expect: 'finding', kind: { kind: 'unreadable_revision', revision: 2 }, apply: c => writeRev(c, 2, '[1,2,3]') },
  { name: 'revision file is a bare string', expect: 'finding', kind: { kind: 'unreadable_revision', revision: 2 }, apply: c => writeRev(c, 2, '"hello"') },
  { name: 'revision number stored as a string', expect: 'finding', apply: c => writeRev(c, 2, { ...readRev(c, 2), revision: '2' }) },
  { name: 'record names another id', expect: 'finding', apply: c => writeRev(c, 2, { ...readRev(c, 2), id: 'b' }) },
  { name: 'snapshot is a string, not an object', expect: 'finding', apply: c => writeRev(c, 2, { ...readRev(c, 2), snapshot: 'not an object' }) },
  { name: 'snapshot is null', expect: 'finding', apply: c => writeRev(c, 2, { ...readRev(c, 2), snapshot: null }) },
  { name: 'snapshotHash missing', expect: 'finding', apply: c => { const r = readRev(c, 2); delete r.snapshotHash; writeRev(c, 2, r); } },
  { name: 'snapshot nested 100,000 deep', expect: 'finding', apply: c => { const raw = JSON.stringify({ ...readRev(c, 2), snapshot: '__DEEP__' }); writeRev(c, 2, raw.replace('"__DEEP__"', DEEP(100_000))); } },
  { name: 'gap with from > to (an impossible declaration)', expect: 'finding', apply: c => writeRev(c, 2, { ...readRev(c, 2), gap: { from: 9, to: 3 } }) },
  { name: 'gap declared over a revision that is kept (r3 declares 2..2)', expect: 'finding', apply: c => writeRev(c, 3, { ...readRev(c, 3), gap: { from: 2, to: 2 } }) },
  { name: 'a directory where a revision file should be', expect: 'finding', apply: c => { fs.unlinkSync(revFile(c, 2)); fs.mkdirSync(revFile(c, 2)); } },
  { name: 'a revision far above the current record (revision 10 ** 10 - 1)', expect: 'finding', apply: c => { const r = readRev(c, 1); writeRev(c, 10 ** 10 - 1, { ...r, revision: 10 ** 10 - 1 }); } },
  { name: 'events.jsonl with a garbage line between good ones', expect: 'quiet', apply: c => { const f = path.join(revisionsRoot(c.dir), 'a', 'events.jsonl'); fs.appendFileSync(f, '{"kind": oops\n'); } },
  { name: 'stray files in the id dir (notes.txt, a .bak, a non-numeric .json)', expect: 'quiet', apply: c => {
    const d = path.dirname(revFile(c, 1));
    fs.writeFileSync(path.join(d, 'notes.txt'), 'hello'); fs.writeFileSync(path.join(d, `${'1'.padStart(10, '0')}.json.bak`), '{}'); fs.writeFileSync(path.join(d, 'abc.json'), '{}');
  } },
  { name: 'a dir under .revisions whose name is not a valid id', expect: 'quiet', apply: c => {
    const d = path.join(revisionsRoot(c.dir), 'NOT..an id'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, `${'1'.padStart(10, '0')}.json`), JSON.stringify(readRev(c, 1)));
  } },
  { name: 'high-water record is not a number', expect: 'quiet', apply: c => { const f = path.join(revisionsRoot(c.dir), '_hwm', 'a'); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, 'abc'); } },
  { name: 'a malformed journal intent', expect: 'quiet', apply: c => { const d = path.join(revisionsRoot(c.dir), '_journal'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'garbage.json'), '{"op":'); } },
];

const SQLITE_TAMPERS: Tamper[] = [
  { name: 'snapshot column empty', expect: 'finding', kind: { kind: 'unreadable_revision', revision: 2 }, apply: c => sql(c, "UPDATE instruction_revisions SET snapshot = '' WHERE instruction_id = 'a' AND revision = 2") },
  { name: 'snapshot column JSON null', expect: 'finding', kind: { kind: 'snapshot_hash_mismatch', revision: 2 }, apply: c => sql(c, "UPDATE instruction_revisions SET snapshot = 'null' WHERE instruction_id = 'a' AND revision = 2") },
  { name: 'snapshot column a JSON array', expect: 'finding', kind: { kind: 'snapshot_hash_mismatch', revision: 2 }, apply: c => sql(c, "UPDATE instruction_revisions SET snapshot = '[1,2]' WHERE instruction_id = 'a' AND revision = 2") },
  { name: 'snapshot column nested 100,000 deep', expect: 'finding', apply: c => sql(c, "UPDATE instruction_revisions SET snapshot = ? WHERE instruction_id = 'a' AND revision = 2", DEEP(100_000)) },
  { name: 'snapshot column a BLOB', expect: 'finding', kind: { kind: 'unreadable_revision', revision: 2 }, apply: c => sql(c, "UPDATE instruction_revisions SET snapshot = X'00FF00FF' WHERE instruction_id = 'a' AND revision = 2") },
  { name: 'revision column TEXT', expect: 'finding', apply: c => sql(c, "UPDATE instruction_revisions SET revision = 'two' WHERE instruction_id = 'a' AND revision = 2") },
  { name: 'revision column REAL 2.5', expect: 'finding', apply: c => sql(c, "UPDATE instruction_revisions SET revision = 2.5 WHERE instruction_id = 'a' AND revision = 2") },
  { name: 'snapshot_hash garbage', expect: 'finding', apply: c => sql(c, "UPDATE instruction_revisions SET snapshot_hash = 'zz' WHERE instruction_id = 'a' AND revision = 2") },
  { name: 'gap_from > gap_to (an impossible declaration)', expect: 'finding', apply: c => sql(c, "UPDATE instruction_revisions SET gap_from = 9, gap_to = 3 WHERE instruction_id = 'a' AND revision = 2") },
  { name: 'gap declared over a revision that is kept (r3 declares 2..2)', expect: 'finding', apply: c => sql(c, "UPDATE instruction_revisions SET gap_from = 2, gap_to = 2 WHERE instruction_id = 'a' AND revision = 3") },
  { name: 'snapshot_bytes negative', expect: 'quiet', apply: c => sql(c, "UPDATE instruction_revisions SET snapshot_bytes = -5 WHERE instruction_id = 'a' AND revision = 2") },
  { name: 'captured_at not a date', expect: 'metadata', apply: c => sql(c, "UPDATE instruction_revisions SET captured_at = 'yesterday-ish' WHERE instruction_id = 'a' AND revision = 2") },
  { name: 'mutation_type unknown', expect: 'quiet', apply: c => sql(c, "UPDATE instruction_revisions SET mutation_type = 'bogus' WHERE instruction_id = 'a' AND revision = 2") },
  { name: 'event detail not JSON', expect: 'quiet', apply: c => sql(c, "INSERT INTO instruction_revision_events (instruction_id, seq, ts, kind, revision, op_id, actor, detail) VALUES ('a', 999, '2026-11-19T00:00:00.000Z', 'archived', 3, NULL, NULL, '{not json')") },
  { name: 'high-water record TEXT', expect: 'quiet', apply: c => sql(c, "INSERT INTO instruction_revision_hwm (instruction_id, max_revision) VALUES ('a', 'abc') ON CONFLICT(instruction_id) DO UPDATE SET max_revision = 'abc'") },
  { name: 'a revision row for an id that is not a valid id (an orphan)', expect: 'finding', about: '../../etc/passwd', apply: c => withRawDb(c, db => {
    db.prepare("INSERT INTO instruction_revisions SELECT '../../etc/passwd', revision, op_id || '-x', captured_at, mutation_type, actor, summary, semantic_version, source_hash, projection_hash, snapshot_hash, prev_hash, gap_from, gap_to, snapshot_bytes, snapshot FROM instruction_revisions WHERE instruction_id = 'b'").run();
  }) },
];

const READS = (id: string): Array<[string, Rec]> => [
  ['listRevisions', { id }],
  ['getRevision', { id, revision: 1 }],
  ['getRevision', { id, revision: 2 }],
  ['diffRevisions', { id, from: 1 }],
  ['diffRevisions', { id, from: 2, to: 3 }],
  ['revisionStatus', { id }],
  ['revisionStatus', {}],
];

for (const backend of ['json', 'sqlite'] as BackendName[]) {
  describe(`S12 tampered and malformed history (${backend})`, () => {
    let sandbox = '';
    let cat: Catalog;

    beforeEach(async () => {
      fs.mkdirSync(TMP, { recursive: true });
      sandbox = fs.mkdtempSync(path.join(TMP, `s12-tamper-${backend}-`));
      process.env.INDEX_SERVER_MUTATION = '1';
      setFlag(true);
      cat = enterCatalog(sandbox, 'cat', backend);
      await withHistory('a', 3); // 1..3, current 4
      await withHistory('b', 2); // 1..2, current 3
    });

    afterEach(() => {
      closeAll();
      try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ }
    });

    const about = (findings: Array<{ id?: string; ids?: string[] }>, id: string): unknown[] => findings.filter(f => f.id === id || f.ids?.includes(id));

    it.each(backend === 'json' ? JSON_TAMPERS : SQLITE_TAMPERS)('$name ($expect)', async t => {
      const before = await verifyRevisions();
      expect(before.revisions.findings, 'fixture: a clean catalog').toEqual([]);
      const bBefore = await dispatch('listRevisions', { id: 'b' });
      closeAll();
      t.apply(cat);
      refresh();

      let after: Awaited<ReturnType<typeof verifyRevisions>>;
      try { after = await verifyRevisions(); } catch (err) {
        throw new Error(`integrity_verify threw on "${t.name}": ${err instanceof Error ? err.stack : String(err)}`);
      }
      if (t.expect === 'finding') {
        expect(about(after.revisions.findings, t.about ?? 'a'), `"${t.name}" must be reported: ${JSON.stringify(after.revisions.findings)}`).not.toEqual([]);
        if (t.kind) expect(after.revisions.findings, `"${t.name}" is reported as ${t.kind.kind} on r${t.kind.revision}`).toContainEqual(expect.objectContaining({ ...t.kind, id: t.about ?? 'a' }));
      } else if (t.expect === 'metadata') {
        expect(after.revisions.digest, `"${t.name}" changes a digest-covered field`).not.toBe(before.revisions.digest);
      } else {
        expect(after.revisions.findings, `"${t.name}" is clutter, not a finding`).toEqual(before.revisions.findings);
        expect(after.revisions.digest, `"${t.name}" must not change what history says`).toBe(before.revisions.digest);
      }

      for (const [action, params] of READS('a')) {
        let r: Rec;
        try { r = await dispatch(action, params); } catch (err) {
          throw new Error(`${action} ${JSON.stringify(params)} threw on "${t.name}": ${err instanceof Error ? err.stack : String(err)}`);
        }
        expect(r, `${action} answers`).toBeTypeOf('object');
      }
      expect(await dispatch('listRevisions', { id: 'b' }), 'an undamaged id reads exactly as before').toEqual(bBefore);
      const list = await call('index_dispatch', { action: 'list' });
      const ids = ((list.items ?? list.instructions ?? []) as Array<{ id: string }>).map(i => i.id).sort();
      expect(ids, `the catalog still loads: ${JSON.stringify(list).slice(0, 300)}`).toEqual(['a', 'b']);
    });

    it.each(backend === 'json'
      ? ([['truncated', (c: Catalog) => { const raw = fs.readFileSync(revFile(c, 2), 'utf8'); writeRev(c, 2, raw.slice(0, 40)); }], ['a directory', (c: Catalog) => { fs.unlinkSync(revFile(c, 2)); fs.mkdirSync(revFile(c, 2)); }]] as Array<[string, (c: Catalog) => void]>)
      : ([['not JSON', (c: Catalog) => sql(c, "UPDATE instruction_revisions SET snapshot = '{not json' WHERE instruction_id = 'a' AND revision = 2")]] as Array<[string, (c: Catalog) => void]>),
    )('one unreadable revision (%s) leaves catalog-wide revisionStatus and the id listRevisions answering', async (_name, apply) => {
      closeAll();
      apply(cat);
      refresh();
      const status = await dispatch('revisionStatus', {});
      expect(status.error, `catalog-wide revisionStatus must not fail on one bad revision of one id: ${JSON.stringify(status).slice(0, 300)}`).toBeUndefined();
      expect((status.totals as Rec | undefined)?.ids, 'both ids still counted').toBe(2);
      const list = await dispatch('listRevisions', { id: 'a' });
      expect(list.error, `listRevisions must list the readable revisions: ${JSON.stringify(list).slice(0, 300)}`).toBeUndefined();
      expect((list.items as Array<{ revision: number }>).map(i => i.revision), 'the readable revisions are listed').toEqual(expect.arrayContaining([3, 1]));
    });

    it('restoreRevision of a revision whose snapshot no longer matches its hash refuses, and writes nothing', async () => {
      if (backend === 'json') {
        const r = readRev(cat, 2);
        writeRev(cat, 2, { ...r, snapshot: { ...(r.snapshot as Rec), body: 'tampered in place' } });
      } else {
        sql(cat, "UPDATE instruction_revisions SET snapshot = json_set(snapshot, '$.body', 'tampered in place') WHERE instruction_id = 'a' AND revision = 2");
      }
      refresh();
      const { revisions } = await verifyRevisions();
      expect(about(revisions.findings, 'a'), 'fixture: integrity sees the edit').toEqual([expect.objectContaining({ kind: 'snapshot_hash_mismatch', revision: 2 })]);
      const res = await dispatch('restoreRevision', { id: 'a', revision: 2, expectedRevision: 4, reason: 's12 tamper probe' });
      refresh();
      const cur = await dispatch('get', { id: 'a' });
      const body = ((cur.item ?? cur.entry ?? cur) as Rec).body;
      expect(body, `restoring a revision integrity flags must not make the tampered body current: ${JSON.stringify(res).slice(0, 300)}`).not.toBe('tampered in place');
      expect(res.error, 'the refusal is an error, not a silent no-op').toBeDefined();
    });

    // Morpheus R-C (#818): a declared gap is valid only when it is EXACTLY the hole it sits on: on kept
    // revision n with start computed as today, n > start && gap.from === start && gap.to === n - 1.
    // An invalid gap is reported as `invalid_gap` on that revision and is NOT listed in declaredGaps; a
    // jump with an invalid gap still raises `undeclared_gap`. The finding is about this id only.
    const setGap = (c: Catalog, rev: number, from: number, to: number): void => {
      if (c.backend === 'json') writeRev(c, rev, { ...readRev(c, rev), gap: { from, to } });
      else sql(c, 'UPDATE instruction_revisions SET gap_from = ?, gap_to = ? WHERE instruction_id = ? AND revision = ?', from, to, 'a', rev);
    };
    const dropRev = (c: Catalog, rev: number): void => {
      if (c.backend === 'json') fs.unlinkSync(revFile(c, rev));
      else sql(c, 'DELETE FROM instruction_revisions WHERE instruction_id = ? AND revision = ?', 'a', rev);
    };
    const GAP_ROWS: Array<{ name: string; apply: (c: Catalog) => void; invalid: { revision: number; from: number; to: number } | null; undeclared: { from: number; to: number } | null; declared: { from: number; to: number } | null }> = [
      { name: 'from > to (r2 declares 9..3, nothing missing)', apply: c => setGap(c, 2, 9, 3), invalid: { revision: 2, from: 9, to: 3 }, undeclared: null, declared: null },
      { name: 'over a kept revision, no hole (r3 declares 2..2 while r2 is kept)', apply: c => setGap(c, 3, 2, 2), invalid: { revision: 3, from: 2, to: 2 }, undeclared: null, declared: null },
      { name: 'over a kept revision, at a real hole (r2 gone, r3 declares 2..3, covering itself)', apply: c => { dropRev(c, 2); setGap(c, 3, 2, 3); }, invalid: { revision: 3, from: 2, to: 3 }, undeclared: { from: 2, to: 2 }, declared: null },
      { name: 'control: exactly the hole (r2 gone, r3 declares 2..2) is valid information', apply: c => { dropRev(c, 2); setGap(c, 3, 2, 2); }, invalid: null, undeclared: null, declared: { from: 2, to: 2 } },
    ];

    it.each(GAP_ROWS)('R-C gap validation: $name', async row => {
      closeAll();
      row.apply(cat);
      refresh();
      const { revisions } = await verifyRevisions();
      const mine = revisions.findings as unknown as Array<Record<string, unknown>>;
      const invalid = mine.filter(f => f.kind === 'invalid_gap');
      if (row.invalid) expect(invalid, `invalid_gap on the exact revision: ${JSON.stringify(mine)}`).toEqual([{ kind: 'invalid_gap', id: 'a', ...row.invalid }]);
      else expect(invalid, 'a valid gap is not an invalid_gap').toEqual([]);
      const undeclared = mine.filter(f => f.kind === 'undeclared_gap');
      if (row.undeclared) expect(undeclared, 'a jump with an invalid gap still raises undeclared_gap').toEqual([{ kind: 'undeclared_gap', id: 'a', ...row.undeclared }]);
      else expect(undeclared, 'no hole, or a hole the gap explains: no undeclared_gap').toEqual([]);
      const declared = (revisions.declaredGaps as Array<{ id: string; from: number; to: number }>).filter(g => g.id === 'a');
      expect(declared, 'declaredGaps lists only a gap that explains a hole').toEqual(row.declared ? [{ id: 'a', ...row.declared }] : []);
      expect(about(mine, 'b'), 'the finding is about this id only').toEqual([]);
    });
  });
}
