/**
 * Epic #668 S5: the two lifecycle writes that replace content capture on both
 * backends (design §5.3, §8 table):
 *  - restore with restoreMode "overwrite": the displaced ACTIVE record is
 *    captured ("restore-overwrite"); the archived payload becomes 1 + high-water;
 *  - an archived-entry edit: the displaced ARCHIVED record is captured
 *    ("archive-edit") and the archive copy takes 1 + high-water; the edit is a
 *    client read-modify-write, so it honours expectedRevision (§5.2).
 * Each captures nothing on a no-op and nothing with the flag off (§8.3).
 * On SQLite the capture is in the operation's own BEGIN IMMEDIATE; on JSON it
 * is journaled under the id's lock (§6.2), with restore-overwrite's step 3b.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { SqliteStore } from '../../../services/storage/sqliteStore.js';
import { JsonFileStore } from '../../../services/storage/jsonFileStore.js';
import { JsonRevisionStore } from '../../../services/storage/jsonRevisionStore.js';
import { PreconditionFailedError } from '../../../services/storage/contentRevision.js';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig.js';
import type { InstructionEntry } from '../../../models/instruction.js';
import type { IInstructionStore } from '../../../services/storage/types.js';
import type { CaptureMeta, IRevisionStore } from '../../../services/storage/revisionTypes.js';

const FLAG = 'INDEX_SERVER_REVISION_HISTORY_ENABLED';
const savedFlag = process.env[FLAG];
const dirs: string[] = [];
const open: IInstructionStore[] = [];
afterEach(() => {
  for (const s of open.splice(0)) { try { s.close(); } catch { /* closed */ } }
  for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ } }
});
afterAll(() => { if (savedFlag === undefined) delete process.env[FLAG]; else process.env[FLAG] = savedFlag; reloadRuntimeConfig(); });

function flag(on: boolean): void { process.env[FLAG] = on ? '1' : '0'; reloadRuntimeConfig(); }

interface Backend { name: string; make(): { store: IInstructionStore; revs(): IRevisionStore; dir: string } }
const BACKENDS: Backend[] = [
  { name: 'sqlite', make: () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's5-life-sql-')); dirs.push(dir);
    const store = new SqliteStore(path.join(dir, 'index.db')); open.push(store);
    return { store, dir, revs: () => store.revisions() };
  } },
  { name: 'json', make: () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's5-life-json-')); dirs.push(dir);
    const store = new JsonFileStore(dir); open.push(store);
    return { store, dir, revs: () => new JsonRevisionStore(dir) };
  } },
];

function entry(id: string, body: string): InstructionEntry {
  const now = '2026-11-14T00:00:00.000Z';
  return {
    id, title: `T ${id}`, body, priority: 50, audience: 'all', requirement: 'optional',
    categories: ['general'], contentType: 'instruction', sourceHash: 'a'.repeat(64), schemaVersion: '10',
    createdAt: now, updatedAt: now, version: '1.0.0', status: 'approved', owner: 'tester',
  } as InstructionEntry;
}

let n = 0;
const cap = (mutationType: CaptureMeta['mutationType']): CaptureMeta => ({ opId: `op-${process.pid}-${++n}`, mutationType });

for (const b of BACKENDS) {
  describe(`S5 #668 lifecycle capture (${b.name})`, () => {
    beforeEach(() => flag(true));

    /** Active x at 2 (re-added over an archived x at 1). */
    function twins(activeBody: string) {
      const h = b.make();
      h.store.write(entry('x', 'archived body'));
      h.store.archive('x', { archiveReason: 'deprecated' });
      const re = h.store.write(entry('x', activeBody));
      expect(re.contentRevision, 're-add takes 1 + high-water').toBe(2);
      return h;
    }

    it('restore-overwrite captures the displaced active record once, then consumes the archive copy', () => {
      const h = twins('active body');
      const restored = h.store.restore('x', 'overwrite', { capture: cap('restore-overwrite') });
      expect(restored.body).toBe('archived body');
      expect(restored.contentRevision).toBe(3);
      const items = h.revs().list('x').items;
      expect(items.map(i => [i.revision, i.mutationType])).toEqual([[2, 'restore-overwrite']]);
      expect(h.revs().get('x', 2)?.snapshot.body).toBe('active body');
      expect(h.store.getArchived('x')).toBeNull();
      expect(h.store.get('x')?.contentRevision).toBe(3);
    });

    it('restore-overwrite with equal content captures nothing (still renumbers)', () => {
      const h = twins('archived body');
      const restored = h.store.restore('x', 'overwrite', { capture: cap('restore-overwrite') });
      expect(restored.contentRevision).toBe(3);
      expect(h.revs().list('x').items).toEqual([]);
    });

    it('restore-overwrite with the flag off captures nothing', () => {
      const h = twins('active body');
      flag(false);
      h.store.restore('x', 'overwrite', { capture: cap('restore-overwrite') });
      expect(h.revs().list('x').items).toEqual([]);
      expect(h.store.getArchived('x')).toBeNull();
    });

    it('a reject-mode restore never captures (no displaced record)', () => {
      const h = b.make();
      h.store.write(entry('y', 'v1'));
      h.store.archive('y', { archiveReason: 'deprecated' });
      h.store.restore('y', 'reject', { capture: cap('restore-overwrite') });
      expect(h.revs().list('y').items).toEqual([]);
    });

    it('an archived edit captures the displaced archived record once', () => {
      const h = b.make();
      h.store.write(entry('z', 'v1'));
      h.store.archive('z', { archiveReason: 'deprecated' });
      const arch = h.store.getArchived('z')!;
      const out = h.store.updateArchived({ ...arch, body: 'v2' }, { capture: cap('archive-edit') });
      expect(out.contentRevision).toBe(2);
      expect(h.revs().list('z').items.map(i => [i.revision, i.mutationType])).toEqual([[1, 'archive-edit']]);
      expect(h.revs().get('z', 1)?.snapshot.body).toBe('v1');
      expect(h.store.getArchived('z')?.archiveReason, 'archive metadata kept').toBe('deprecated');
    });

    it('an archived edit with no content change captures nothing and keeps the revision', () => {
      const h = b.make();
      h.store.write(entry('z', 'v1'));
      h.store.archive('z', { archiveReason: 'deprecated' });
      const arch = h.store.getArchived('z')!;
      const out = h.store.updateArchived({ ...arch, updatedAt: '2026-11-15T00:00:00.000Z' }, { capture: cap('archive-edit') });
      expect(out.contentRevision).toBe(1);
      expect(h.revs().list('z').items).toEqual([]);
    });

    it('an archived edit with the flag off captures nothing and still bumps', () => {
      const h = b.make();
      h.store.write(entry('z', 'v1'));
      h.store.archive('z', { archiveReason: 'deprecated' });
      flag(false);
      const out = h.store.updateArchived({ ...h.store.getArchived('z')!, body: 'v2' }, { capture: cap('archive-edit') });
      expect(out.contentRevision).toBe(2);
      expect(h.revs().list('z').items).toEqual([]);
    });

    it('an archived edit with a stale expectedRevision throws PreconditionFailedError and writes nothing', () => {
      const h = b.make();
      h.store.write(entry('z', 'v1'));
      h.store.archive('z', { archiveReason: 'deprecated' });
      const before = h.store.getArchived('z')!;
      expect(() => h.store.updateArchived({ ...before, body: 'v2' }, { expectedRevision: 7, capture: cap('archive-edit') })).toThrow(PreconditionFailedError);
      expect(h.store.getArchived('z')).toEqual(before);
      expect(h.revs().list('z').items).toEqual([]);
    });
  });
}
