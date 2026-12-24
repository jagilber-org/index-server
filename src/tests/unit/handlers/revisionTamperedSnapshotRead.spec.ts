/**
 * #836 gate, scope (a): a kept snapshot edited in place. It is still an
 * object, so revisionDamagedSnapshotRead.spec.ts's shape check passes it, but
 * it no longer recomputes to its stored snapshotHash (and, for a body edit,
 * sourceHash). integrity_verify reports it as snapshot_hash_mismatch and
 * restoreRevision refuses it as integrity_failed (S12 B1). getRevision and
 * diffRevisions served it as `historical: true` with the edited content.
 *
 * A read now refuses it the same way it refuses a snapshot that is not an
 * object: revision_read_failed, one ERROR naming the revision. Two edits, so
 * a check of sourceHash alone (the body) cannot pass: a body edit (both hashes
 * stale) and a title edit (snapshotHash stale, sourceHash still good).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig.js';
import { forceBootstrapConfirmForTests } from '../../../services/bootstrapGating.js';
import * as logger from '../../../services/logger.js';
import { revisionFile } from '../../../services/storage/revisionPaths.js';
import {
  ENV_KEYS, TMP, type BackendName, type Catalog, type Rec,
  closeAll, dispatch, enterCatalog, mut, refresh, setFlag, verifyRevisions, withHistory, withRawDb,
} from '../../helpers/revisionS9Harness.js';

const saved: Record<string, string | undefined> = {};

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.INDEX_SERVER_AUTO_SEED = '0';
  await import('../../../services/handlers.instructions.js');
  await import('../../../services/instructions.dispatcher.js');
  await import('../../../services/handlers.integrity.js');
  forceBootstrapConfirmForTests('836-tampered-snapshot-read');
});

afterAll(() => {
  closeAll();
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  reloadRuntimeConfig();
});

/** Edit one field of revision 2 of `a` in place, leaving its stored hashes as they were. */
function edit(c: Catalog, field: 'body' | 'title', value: string): void {
  if (c.backend === 'json') {
    const file = revisionFile(c.dir, 'a', 2);
    const rec = JSON.parse(fs.readFileSync(file, 'utf8')) as Rec;
    fs.writeFileSync(file, JSON.stringify({ ...rec, snapshot: { ...(rec.snapshot as Rec), [field]: value } }));
  } else {
    withRawDb(c, db => { db.prepare(`UPDATE instruction_revisions SET snapshot = json_set(snapshot, '$.${field}', ?) WHERE instruction_id = 'a' AND revision = 2`).run(value); });
  }
}

const EDITS: Array<[string, 'body' | 'title', string]> = [
  ['the body (both hashes stale)', 'body', 'a v1, edited in place'],
  ['the title (snapshotHash stale, sourceHash good)', 'title', 'T:edited'],
];

for (const backend of ['json', 'sqlite'] as BackendName[]) {
  describe(`#836 (a): a revision whose snapshot was edited in place (${backend})`, () => {
    let sandbox = '';
    let cat: Catalog;
    let logged: Array<[string, string]>;

    beforeEach(async () => {
      fs.mkdirSync(TMP, { recursive: true });
      sandbox = fs.mkdtempSync(path.join(TMP, `836-tampered-${backend}-`));
      process.env.INDEX_SERVER_MUTATION = '1';
      setFlag(true);
      cat = enterCatalog(sandbox, 'cat', backend);
      await withHistory('a', 3); // revisions 1..3, current 4
      logged = [];
    });

    afterEach(() => {
      vi.restoreAllMocks();
      closeAll();
      try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ }
    });

    const spyLog = (): void => {
      vi.spyOn(logger, 'log').mockImplementation(((level: string, msg: string) => { logged.push([level, msg]); }) as typeof logger.log);
    };
    const revisionLogs = (): Array<[string, string]> => logged.filter(([, m]) => m.startsWith('[revisions]'));

    it.each(EDITS)('%s: integrity_verify reports it and restoreRevision refuses it (the premise)', async (_name, field, value) => {
      closeAll();
      edit(cat, field, value);
      const v = await verifyRevisions();
      expect(v.revisions.findings).toContainEqual(expect.objectContaining({ kind: 'snapshot_hash_mismatch', id: 'a', revision: 2 }));
      const r = await mut('restoreRevision', { id: 'a', revision: 2, expectedRevision: 4, reason: 'premise' });
      expect(r).toMatchObject({ error: 'integrity_failed', revision: 2 });
    });

    it.each(EDITS)('%s: getRevision answers revision_read_failed, never the edited content', async (_name, field, value) => {
      closeAll();
      edit(cat, field, value);
      refresh();
      spyLog();
      const r = await dispatch('getRevision', { id: 'a', revision: 2 });
      expect(r.entry, `an edited snapshot must not be served as history: ${JSON.stringify(r).slice(0, 300)}`).toBeUndefined();
      expect(r).toMatchObject({ error: 'revision_read_failed', action: 'getRevision' });
      const lines = revisionLogs();
      expect(lines, JSON.stringify(lines)).toHaveLength(1);
      expect(lines[0][0]).toBe('ERROR');
      expect(lines[0][1]).toContain('revision 2 of "a" no longer matches its stored hash');
    });

    it.each(EDITS)('%s: diffRevisions from or to it answers revision_read_failed', async (_name, field, value) => {
      closeAll();
      edit(cat, field, value);
      refresh();
      spyLog();
      for (const params of [{ from: 2, to: 3 }, { from: 1, to: 2 }, { from: 2 }]) {
        logged.length = 0;
        const r = await dispatch('diffRevisions', { id: 'a', ...params });
        expect(r.fields, `${JSON.stringify(params)}: no diff of an edited snapshot: ${JSON.stringify(r).slice(0, 300)}`).toBeUndefined();
        expect(r, JSON.stringify(params)).toMatchObject({ error: 'revision_read_failed', action: 'diffRevisions' });
        const lines = revisionLogs();
        expect(lines, `${JSON.stringify(params)}: ${JSON.stringify(lines)}`).toHaveLength(1);
        expect(lines[0][1]).toContain('revision 2 of "a" no longer matches its stored hash');
      }
    });

    it('control: untouched revisions still read and diff after a reload, and log nothing', async () => {
      closeAll();
      edit(cat, 'title', 'T:edited');
      refresh();
      spyLog();
      for (const revision of [1, 3]) {
        const g = await dispatch('getRevision', { id: 'a', revision });
        expect((g.entry as Rec | undefined)?.body, JSON.stringify(g).slice(0, 300)).toBe(`a v${revision - 1}`);
      }
      const d = await dispatch('diffRevisions', { id: 'a', from: 1, to: 3 });
      expect(d.error).toBeUndefined();
      expect((d.body as Rec).changed).toBe(true);
      expect(revisionLogs()).toEqual([]);
    });
  });
}
