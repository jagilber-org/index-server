/**
 * index_remove and integrity_verify publish closed output schemas
 * (`additionalProperties: false`) in the tool registry, and on 2a39e06f
 * neither described what its handler returns (two findings on #834, the #828
 * lane):
 *  - index_remove: every response but the id refusal failed its schema. With
 *    no ids `errors` is a list of strings; a removal carries `mode`,
 *    `strictFailed` and the history fields; mode:'archive' has no `removed`;
 *    a dry run has no `removedIds`.
 *  - integrity_verify: the S9 `revisions` section was undeclared.
 *
 * Each row provokes one response shape through the real handler and validates
 * it against the schema getToolRegistry publishes, as it goes on the wire
 * (JSON, so a field left `undefined` is absent), then checks that the branch
 * it matched is closed. Both backends. Every finding kind in the revisions
 * section is validated by the S9 harness's verifyRevisions, which the
 * revision integrity and tamper specs call for each kind.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import Ajv, { type ValidateFunction } from 'ajv';
import { getToolRegistry } from '../../../services/toolRegistry.js';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig.js';
import { forceBootstrapConfirmForTests } from '../../../services/bootstrapGating.js';
import { resetAuditLogCache } from '../../../services/auditLog.js';
import { computeBodyIntegrityHash } from '../../../services/bodyHash.js';
import { revisionsRoot } from '../../../services/storage/revisionPaths.js';
import {
  ENV_KEYS as S9_ENV_KEYS, TMP, type BackendName, type Catalog, type Rec,
  call, closeAll, create, enterCatalog, overwrite, refresh, setFlag, withRawDb,
} from '../../helpers/revisionS9Harness.js';

const ENV_KEYS = [...S9_ENV_KEYS, 'INDEX_SERVER_MAX_BULK_DELETE', 'INDEX_SERVER_STRICT_REMOVE', 'INDEX_SERVER_BACKUP_BEFORE_BULK_DELETE'];
const saved: Record<string, string | undefined> = {};
const validators = new Map<string, ValidateFunction>();

/** `res` as the client receives it satisfies `tool`'s published outputSchema, and the branch it matched is closed. */
function expectPublished(tool: string, res: Rec): void {
  let validate = validators.get(tool);
  if (!validate) {
    const outputSchema = getToolRegistry({ tier: 'admin' }).find(t => t.name === tool)?.outputSchema;
    expect(outputSchema, `${tool} publishes no outputSchema`).toBeDefined();
    validate = new Ajv({ strict: false }).compile(outputSchema as object);
    validators.set(tool, validate);
  }
  const wire = JSON.parse(JSON.stringify(res)) as Rec;
  expect(validate(wire), `${tool} broke its published outputSchema: ${JSON.stringify(validate.errors)}\nresponse: ${JSON.stringify(wire)}`).toBe(true);
  expect(validate({ ...wire, undeclared: true }), `${tool}: the branch this response matched accepts an undeclared field`).toBe(false);
}

const remove = (params: Rec): Promise<Rec> => call('index_remove', params);

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.INDEX_SERVER_AUTO_SEED = '0';
  await import('../../../services/handlers.instructions.js');
  await import('../../../services/handlers.integrity.js');
  forceBootstrapConfirmForTests('remove-integrity-published-schema');
});

afterAll(() => {
  closeAll();
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  reloadRuntimeConfig();
  resetAuditLogCache();
});

const BACKENDS: BackendName[] = ['json', 'sqlite'];

for (const backend of BACKENDS) {
  describe(`index_remove and integrity_verify satisfy their published outputSchemas (${backend})`, () => {
    let sandbox = '';
    let cat: Catalog;

    beforeEach(() => {
      fs.mkdirSync(TMP, { recursive: true });
      sandbox = fs.mkdtempSync(path.join(TMP, `published-schema-${backend}-`));
      process.env.INDEX_SERVER_MUTATION = '1';
      process.env.INDEX_SERVER_AUDIT_LOG = path.join(sandbox, 'audit.jsonl');
      process.env.INDEX_SERVER_BACKUPS_DIR = path.join(sandbox, 'backups');
      delete process.env.INDEX_SERVER_MAX_BULK_DELETE;
      delete process.env.INDEX_SERVER_STRICT_REMOVE;
      delete process.env.INDEX_SERVER_BACKUP_BEFORE_BULK_DELETE;
      resetAuditLogCache();
      setFlag(true);
      cat = enterCatalog(sandbox, 'cat', backend);
    });

    afterEach(() => {
      closeAll();
      resetAuditLogCache();
      try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ }
    });

    /** One entry with one kept revision, so history fields carry a count. */
    async function seeded(id: string): Promise<void> {
      await create(id);
      await overwrite(id, { body: `${id} v1` });
    }

    it('index_remove with no ids: errors holds the reason as text', async () => {
      const r = await remove({ ids: [] });
      expect(r.errors).toEqual(['no ids supplied']);
      expectPublished('index_remove', r);
    });

    it('index_remove, default mode: reports mode "delete", strictFailed, the history it kept and the default-change warning', async () => {
      await seeded('r-a');
      const r = await remove({ ids: ['r-a', 'r-gone'] });
      expect([r.mode, r.removed, r.missing, r.strictFailed]).toEqual(['delete', 1, ['r-gone'], []]);
      // The kept revision plus the removed record itself (the tombstone keeps it).
      expect(r.historyRetained).toMatchObject({ 'r-a': { revisions: 2 } });
      expect(typeof r.defaultBehaviorChangeWarning).toBe('string');
      expectPublished('index_remove', r);
    });

    it('index_remove mode:"purge": reports historyErased and verified', async () => {
      await seeded('r-a');
      const r = await remove({ ids: ['r-a'], mode: 'purge' });
      expect([r.mode, r.removed, r.historyErased, r.verified]).toEqual(['purge', 1, { 'r-a': 1 }, true]);
      expect(r.defaultBehaviorChangeWarning).toBeUndefined();
      expectPublished('index_remove', r);
    });

    it('index_remove mode:"archive": reports archived and archivedIds, not removed', async () => {
      await seeded('r-a');
      const r = await remove({ ids: ['r-a', 'r-gone'], mode: 'archive' });
      expect([r.mode, r.archived, r.archivedIds, r.missing, r.archiveErrors]).toEqual(['archive', 1, ['r-a'], ['r-gone'], []]);
      expect(r.historyRetained).toMatchObject({ 'r-a': { revisions: 1 } });
      expectPublished('index_remove', r);
    });

    it('index_remove dryRun, default mode: reports wouldRemove and the warning, not removedIds', async () => {
      await seeded('r-a');
      const r = await remove({ ids: ['r-a', 'r-gone'], dryRun: true });
      expect([r.dryRun, r.mode, r.wouldRemove, r.wouldRemoveIds, r.wouldMiss, r.removed]).toEqual([true, 'delete', 1, ['r-a'], ['r-gone'], 0]);
      expect(typeof r.defaultBehaviorChangeWarning).toBe('string');
      expectPublished('index_remove', r);
    });

    it('index_remove dryRun, mode:"purge": reports the history it would erase', async () => {
      await seeded('r-a');
      const r = await remove({ ids: ['r-a'], mode: 'purge', dryRun: true });
      expect([r.dryRun, r.mode, r.wouldRemove, r.historyWouldErase]).toEqual([true, 'purge', 1, { 'r-a': 1 }]);
      expectPublished('index_remove', r);
    });

    it('index_remove dryRun, mode:"archive": reports wouldArchive', async () => {
      await seeded('r-a');
      const r = await remove({ ids: ['r-a', 'r-gone'], mode: 'archive', dryRun: true });
      expect([r.dryRun, r.mode, r.wouldArchive, r.wouldArchiveIds, r.wouldMiss, r.archived]).toEqual([true, 'archive', 1, ['r-a'], ['r-gone'], 0]);
      expectPublished('index_remove', r);
    });

    it('index_remove over the bulk limit without force: blocked, with the limit and the count', async () => {
      process.env.INDEX_SERVER_MAX_BULK_DELETE = '1';
      reloadRuntimeConfig();
      await create('r-a');
      await create('r-b');
      const r = await remove({ ids: ['r-a', 'r-b'] });
      expect([r.bulkBlocked, r.maxBulkDelete, r.requestedCount, r.mode, r.removed]).toEqual([true, 1, 2, 'delete', 0]);
      expect(typeof r.defaultBehaviorChangeWarning).toBe('string');
      expectPublished('index_remove', r);
    });

    it('index_remove over the bulk limit with force: reports the backup it took first', async () => {
      process.env.INDEX_SERVER_MAX_BULK_DELETE = '1';
      reloadRuntimeConfig();
      await create('r-a');
      await create('r-b');
      const r = await remove({ ids: ['r-a', 'r-b'], mode: 'purge', force: true });
      expect([r.removed, r.mode]).toEqual([2, 'purge']);
      expect(typeof r.backupDir, JSON.stringify(r)).toBe('string');
      expectPublished('index_remove', r);
    });

    it('index_remove over the bulk limit with force, when the backup fails: aborted, nothing removed', async () => {
      process.env.INDEX_SERVER_MAX_BULK_DELETE = '1';
      const blocker = path.join(sandbox, 'backups-is-a-file');
      fs.writeFileSync(blocker, 'not a directory');
      process.env.INDEX_SERVER_BACKUPS_DIR = blocker;
      reloadRuntimeConfig();
      await create('r-a');
      await create('r-b');
      const r = await remove({ ids: ['r-a', 'r-b'], mode: 'purge', force: true });
      expect([r.backupFailed, r.mode, r.removed, r.errorCount]).toEqual([true, 'purge', 0, 1]);
      expectPublished('index_remove', r);
    });

    it('index_remove with INDEX_SERVER_STRICT_REMOVE: reports strictVerified', async () => {
      process.env.INDEX_SERVER_STRICT_REMOVE = '1';
      reloadRuntimeConfig();
      await create('r-a');
      const r = await remove({ ids: ['r-a'], mode: 'purge' });
      expect([r.removed, r.strictVerified, r.strictFailed]).toEqual([1, true, []]);
      expectPublished('index_remove', r);
    });

    it('index_remove refused with revision_conflict: the error keeps its code (S11 R2)', async () => {
      // S11 T2's fixture: history [1, 2, 3], then a DIFFERENT copy put back at 2 out of band.
      await create('r-c', { body: 'r-c v0' });
      await overwrite('r-c', { body: 'r-c v1' });
      const atTwo = cat.backend === 'json'
        ? fs.readFileSync(path.join(cat.dir, 'r-c.json'), 'utf8')
        : withRawDb(cat, db => ({ ...(db.prepare('SELECT * FROM instructions WHERE id = ?').get('r-c') as Rec) }));
      await overwrite('r-c', { body: 'r-c v2' });
      await remove({ ids: ['r-c'] });
      const body = 'r-c edited out of band';
      if (typeof atTwo === 'string') {
        fs.writeFileSync(path.join(cat.dir, 'r-c.json'), JSON.stringify({ ...JSON.parse(atTwo), body, sourceHash: computeBodyIntegrityHash(body) }, null, 2));
      } else {
        const row: Rec = { ...atTwo, body, source_hash: computeBodyIntegrityHash(body) };
        const cols = Object.keys(row);
        withRawDb(cat, db => db.prepare(`INSERT INTO instructions (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
          .run(...(cols.map(c => row[c]) as Array<string | number | null>)));
      }
      closeAll();
      refresh();
      const r = await remove({ ids: ['r-c'] });
      expect([r.removed, r.errorCount], JSON.stringify(r)).toEqual([0, 1]);
      expect(r.errors).toMatchObject([{ id: 'r-c', code: 'revision_conflict' }]);
      expectPublished('index_remove', r);
    });

    it('integrity_verify: the revisions section (S9) is declared', async () => {
      await seeded('i-a');
      refresh();
      const r = await call('integrity_verify');
      expect(r.revisions).toMatchObject({ findings: [], declaredGaps: [] });
      expect((r.revisions as Rec).digest).toMatch(/^[0-9a-f]{64}$/);
      expectPublished('integrity_verify', r);
    });

    it('integrity_verify when the history cannot be read: the revisions section is revision_integrity_failed, and still declared', async () => {
      await seeded('i-a');
      if (cat.backend === 'json') {
        // The history root is a file: listing it throws ENOTDIR (only ENOENT means "no history yet").
        fs.rmSync(revisionsRoot(cat.dir), { recursive: true, force: true });
        fs.writeFileSync(revisionsRoot(cat.dir), 'not a directory');
      } else {
        // An events table without its columns: CREATE TABLE IF NOT EXISTS leaves it, and listing the ids throws.
        withRawDb(cat, db => db.exec('DROP TABLE instruction_revision_events; CREATE TABLE instruction_revision_events (x INTEGER)'));
      }
      refresh();
      const r = await call('integrity_verify');
      expect(r.revisions, JSON.stringify(r)).toEqual({ error: 'revision_integrity_failed', reason: expect.any(String) });
      expect(r.count, 'the catalog itself still loads').toBe(1);
      expectPublished('integrity_verify', r);
    });

    if (backend === 'sqlite') {
      it('integrity_verify when the catalog DB cannot be opened: the revisions section is a refusal, and still declared', async () => {
        await create('i-a');
        closeAll();
        const blocker = path.join(sandbox, 'db-parent-is-a-file');
        fs.writeFileSync(blocker, 'not a directory');
        process.env.INDEX_SERVER_SQLITE_PATH = path.join(blocker, 'index.db');
        reloadRuntimeConfig();
        const r = await call('integrity_verify');
        expect(r.revisions).toMatchObject({ error: 'catalog_store_unavailable' });
        expectPublished('integrity_verify', r);
      });
    }
  });
}
