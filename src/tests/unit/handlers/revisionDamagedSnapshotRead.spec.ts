/**
 * Follow-up of a finding on #824: `[revisions] getRevision failed: Cannot read
 * properties of null (reading 'body')` was logged by passing specs.
 *
 * The source is revisionS12Tamper.spec.ts ("snapshot is null" on JSON,
 * "snapshot column JSON null" on SQLite). Both stores return a record whose
 * snapshot is not an object: integrity_verify reads it on purpose and reports
 * snapshot_hash_mismatch (recordHashesVerify). getRevision and diffRevisions
 * dereferenced `rec.snapshot.body` without checking the shape
 * (instructions.revisions.ts:193 and :349 at 382f1d23), so:
 *
 *   - a null snapshot threw a TypeError into the catch-all, which logged the
 *     JavaScript error message instead of naming the damaged revision;
 *   - a string or array snapshot did not throw at all: getRevision answered
 *     `historical: true` with the characters or elements spread into `entry`,
 *     and diffRevisions reported every field and the whole body as changed.
 *
 * A damaged revision is not an expected case (a missing or purged revision is
 * `notFound`, logged nowhere: revisionReadActions.spec.ts, gr3). It is damaged
 * history, so it answers as every other unreadable revision does:
 * `revision_read_failed`, with one ERROR that names the revision and the
 * damage. These rows pin that on both backends.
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
  closeAll, dispatch, enterCatalog, refresh, setFlag, withHistory, withRawDb,
} from '../../helpers/revisionS9Harness.js';

const saved: Record<string, string | undefined> = {};

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.INDEX_SERVER_AUTO_SEED = '0';
  await import('../../../services/handlers.instructions.js');
  await import('../../../services/instructions.dispatcher.js');
  forceBootstrapConfirmForTests('824-damaged-snapshot-read');
});

afterAll(() => {
  closeAll();
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  reloadRuntimeConfig();
});

/** Store revision 2 of `a` with `snapshot` replaced, exactly as given. */
function damage(c: Catalog, snapshot: unknown): void {
  if (c.backend === 'json') {
    const file = revisionFile(c.dir, 'a', 2);
    const rec = JSON.parse(fs.readFileSync(file, 'utf8')) as Rec;
    fs.writeFileSync(file, JSON.stringify({ ...rec, snapshot }));
  } else {
    withRawDb(c, db => { db.prepare("UPDATE instruction_revisions SET snapshot = ? WHERE instruction_id = 'a' AND revision = 2").run(JSON.stringify(snapshot)); });
  }
}

const DAMAGE: Array<[string, unknown]> = [
  ['null', null],
  ['a string', 'not an object'],
  ['an array', [1, 2]],
];

for (const backend of ['json', 'sqlite'] as BackendName[]) {
  describe(`#824 follow-up: a revision whose snapshot is not an object (${backend})`, () => {
    let sandbox = '';
    let cat: Catalog;
    let logged: Array<[string, string]>;

    beforeEach(async () => {
      fs.mkdirSync(TMP, { recursive: true });
      sandbox = fs.mkdtempSync(path.join(TMP, `824-damaged-${backend}-`));
      process.env.INDEX_SERVER_MUTATION = '1';
      setFlag(true);
      cat = enterCatalog(sandbox, 'cat', backend);
      await withHistory('a', 3); // revisions 1..3, current 4
      logged = [];
      vi.spyOn(logger, 'log').mockImplementation(((level: string, msg: string) => { logged.push([level, msg]); }) as typeof logger.log);
    });

    afterEach(() => {
      vi.restoreAllMocks();
      closeAll();
      try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ }
    });

    const revisionLogs = (): Array<[string, string]> => logged.filter(([, m]) => m.startsWith('[revisions]'));

    it.each(DAMAGE)('snapshot is %s: getRevision answers revision_read_failed and logs one ERROR naming the damaged revision', async (_name, snapshot) => {
      damage(cat, snapshot);
      refresh();
      const r = await dispatch('getRevision', { id: 'a', revision: 2 });
      expect(r.entry, `a damaged snapshot must not be served as history: ${JSON.stringify(r).slice(0, 300)}`).toBeUndefined();
      expect(r).toMatchObject({ error: 'revision_read_failed', action: 'getRevision' });
      const lines = revisionLogs();
      expect(lines, `exactly one revision log line: ${JSON.stringify(lines)}`).toHaveLength(1);
      expect(lines[0][0]).toBe('ERROR');
      expect(lines[0][1], 'the log names the revision and the damage, not a JavaScript error').toContain('revision 2 of "a" has no snapshot object');
      expect(lines[0][1]).not.toMatch(/Cannot read properties|TypeError/);
    });

    it.each(DAMAGE)('snapshot is %s: diffRevisions from or to it answers revision_read_failed, never a diff', async (_name, snapshot) => {
      damage(cat, snapshot);
      refresh();
      for (const params of [{ from: 2, to: 3 }, { from: 1, to: 2 }, { from: 2 }]) {
        logged.length = 0;
        const r = await dispatch('diffRevisions', { id: 'a', ...params });
        expect(r.fields, `${JSON.stringify(params)}: no diff of a damaged snapshot: ${JSON.stringify(r).slice(0, 300)}`).toBeUndefined();
        expect(r, JSON.stringify(params)).toMatchObject({ error: 'revision_read_failed', action: 'diffRevisions' });
        const lines = revisionLogs();
        expect(lines, `${JSON.stringify(params)}: ${JSON.stringify(lines)}`).toHaveLength(1);
        expect(lines[0][1]).toContain('revision 2 of "a" has no snapshot object');
      }
    });

    it('control: the undamaged revisions of the same id still read and diff, and log nothing', async () => {
      damage(cat, null);
      refresh();
      const g = await dispatch('getRevision', { id: 'a', revision: 1 });
      expect((g.entry as Rec).body).toBe('a v0');
      const d = await dispatch('diffRevisions', { id: 'a', from: 1, to: 3 });
      expect(d.error).toBeUndefined();
      expect((d.body as Rec).changed).toBe(true);
      expect(revisionLogs()).toEqual([]);
    });
  });
}
