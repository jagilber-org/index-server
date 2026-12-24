/**
 * #682, design_668_revision_history.md §5.1 and §14 S1: contentRevision is one
 * monotonic sequence per id, including across purges (no ABA).
 *
 *  - Every transition into current (create, re-add, restore in EITHER mode)
 *    takes 1 + high-water, where high-water = max(active, archived, record).
 *  - An update of an existing record takes max(stored, high-water) + 1.
 *  - An archived edit takes 1 + high-water.
 *  - Every record deletion raises the high-water record with MAX, never a
 *    blind overwrite. On SQLite it is the `instruction_revision_hwm` table, on
 *    JSON `.revisions/_hwm/<id>`.
 *
 * Legacy twins (an active and an archived record of one id, both stamped 1
 * by the v9 -> v10 migration) are planted the way that migration leaves them.
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { JsonFileStore } from '../../../services/storage/jsonFileStore';
import { SqliteStore } from '../../../services/storage/sqliteStore';
import { PreconditionFailedError } from '../../../services/storage/contentRevision';
import type { IInstructionStore } from '../../../services/storage/types';
import type { InstructionEntry } from '../../../models/instruction';
import { IndexLoader } from '../../../services/indexLoader';
import { ClassificationService } from '../../../services/classificationService';
import { reloadRuntimeConfig, getRuntimeConfig } from '../../../config/runtimeConfig';

const dirs: string[] = [];
const open: IInstructionStore[] = [];
afterEach(() => {
  for (const s of open.splice(0)) { try { s.close(); } catch { /* closed */ } }
  for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ } }
});
const tmp = (p: string): string => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); dirs.push(d); return d; };

function entry(id: string, body = `body of ${id}`, extra: Partial<InstructionEntry> = {}): InstructionEntry {
  const now = '2026-11-14T00:00:00.000Z';
  return { id, title: `T ${id}`, body, priority: 50, audience: 'all', requirement: 'optional', categories: ['general'],
    contentType: 'instruction', sourceHash: 'a'.repeat(64), schemaVersion: '10', createdAt: now, updatedAt: now, ...extra } as InstructionEntry;
}

/** Write `n` distinct bodies so an existing active entry moves forward n revisions. */
function patch(store: IInstructionStore, id: string, n: number, tag = 'p'): void {
  for (let i = 0; i < n; i++) store.write(entry(id, `${id} ${tag}${i} ${Math.random()}`));
}

type Fixture = { store: IInstructionStore; plantArchivedTwin: (e: InstructionEntry) => void; highWater: (id: string) => number };
const BACKENDS: Array<{ name: string; make: () => Fixture }> = [
  { name: 'json', make: () => {
    const dir = tmp('hwm-json-');
    const store = new JsonFileStore(dir); open.push(store);
    return {
      store,
      plantArchivedTwin: e => { fs.mkdirSync(path.join(dir, '.archive'), { recursive: true }); fs.writeFileSync(path.join(dir, '.archive', `${e.id}.json`), JSON.stringify({ ...e, archivedAt: e.updatedAt, restoreEligible: true }, null, 2)); },
      highWater: id => { try { return Number(fs.readFileSync(path.join(dir, '.revisions', '_hwm', id), 'utf8')); } catch { return 0; } },
    };
  } },
  { name: 'sqlite', make: () => {
    const dbPath = path.join(tmp('hwm-sql-'), 'index.db');
    const store = new SqliteStore(dbPath); open.push(store);
    return {
      store,
      plantArchivedTwin: e => store.insertArchived({ ...e, archivedAt: e.updatedAt, restoreEligible: true }),
      highWater: id => {
        const db = new DatabaseSync(dbPath);
        try { return (db.prepare('SELECT max_revision AS m FROM instruction_revision_hwm WHERE instruction_id = ?').get(id) as { m: number } | undefined)?.m ?? 0; }
        finally { db.close(); }
      },
    };
  } },
];

describe.each(BACKENDS)('#682 §14 S1 ABA rows — $name backend', ({ make }) => {
  it('archive at 3, re-add, patch twice, restore-overwrite: never 3 again', () => {
    const { store } = make();
    store.write(entry('x')); patch(store, 'x', 2);                                  // 3
    store.archive('x', { archiveReason: 'manual', archiveSource: 'archive' });       // archived @3
    expect(store.write(entry('x', 're-added')).contentRevision).toBe(4);
    patch(store, 'x', 2, 'q');                                                       // 6
    const restored = store.restore('x', 'overwrite');
    expect(restored.contentRevision).toBe(7);
    expect(() => store.write(entry('x', 'stale'), { expectedRevision: 3 })).toThrow(PreconditionFailedError);
  });

  it('remove (purge) then re-add then two patches never reaches an old number; a pre-purge token fails', () => {
    const { store } = make();
    store.write(entry('x')); patch(store, 'x', 3);                                  // 4
    store.remove('x');
    expect(store.write(entry('x', 're-added')).contentRevision).toBe(5);
    patch(store, 'x', 2, 'q');                                                       // 7
    expect(() => store.write(entry('x', 'stale'), { expectedRevision: 4 })).toThrow(PreconditionFailedError);
  });

  it('legacy twins (both at 1): remove the active one, restore in REJECT mode: not 1', () => {
    const { store, plantArchivedTwin } = make();
    store.write(entry('x'));                                                         // active @1
    plantArchivedTwin(entry('x', 'archived twin', { contentRevision: 1 } as Partial<InstructionEntry>));
    store.remove('x');
    const restored = store.restore('x', 'reject');
    expect(restored.contentRevision, 'reject-mode restore reused 1 (ABA)').toBe(2);
  });

  it('an archived edit with an active twin never reuses a number', () => {
    const { store, plantArchivedTwin } = make();
    store.write(entry('x')); patch(store, 'x', 4);                                  // active @5
    plantArchivedTwin(entry('x', 'archived twin', { contentRevision: 1 } as Partial<InstructionEntry>));
    const archived = store.getArchived('x')!;
    expect(store.updateArchived({ ...archived, title: 'edited while archived' }).contentRevision).toBe(6);
  });

  it('monotonic raise (Trinity R2): active 6, archived twin 1, remove, purgeArchive, re-add → 7; stale 6 still fails after 4 patches', () => {
    const { store, plantArchivedTwin, highWater } = make();
    store.write(entry('x')); patch(store, 'x', 5);                                  // active @6
    plantArchivedTwin(entry('x', 'archived twin', { contentRevision: 1 } as Partial<InstructionEntry>));
    store.remove('x');
    expect(highWater('x')).toBe(6);
    store.purge('x');                                                                // deletes archived revision 1
    expect(highWater('x'), 'purging revision 1 overwrote the high-water mark instead of MAX').toBe(6);
    expect(store.write(entry('x', 're-added')).contentRevision).toBe(7);
    patch(store, 'x', 4, 'q');                                                       // 11
    expect(() => store.write(entry('x', 'stale'), { expectedRevision: 6 })).toThrow(PreconditionFailedError);
  });

  it('an update of an existing record numbers past the high-water mark, not just stored + 1', () => {
    const { store, plantArchivedTwin } = make();
    store.write(entry('x'));                                                         // active @1
    plantArchivedTwin(entry('x', 'archived twin', { contentRevision: 5 } as Partial<InstructionEntry>));
    expect(store.write(entry('x', 'edited')).contentRevision).toBe(6);
  });
});

describe('#682 loader auto-split raises the high-water mark of the original', () => {
  it('a split original at revision 4 leaves high-water 4, so a re-created id is 5', () => {
    const dir = tmp('hwm-split-');
    process.env.INDEX_SERVER_AUTO_SPLIT_OVERSIZED = '1';
    process.env.INDEX_SERVER_EVENT_SILENT = '1';
    reloadRuntimeConfig();
    try {
      const max = getRuntimeConfig().index.bodyWarnLength;
      const body = Array.from({ length: 5 }, (_, i) => `## Section ${i + 1}\n\n${'x'.repeat(Math.ceil(max / 3))}`).join('\n\n');
      fs.writeFileSync(path.join(dir, 'big.json'), JSON.stringify({ ...entry('big', body), contentRevision: 4 }, null, 2));
      new IndexLoader(dir, new ClassificationService()).load();
      expect(fs.existsSync(path.join(dir, 'big.json')), 'precondition: the original was split away').toBe(false);
      expect(Number(fs.readFileSync(path.join(dir, '.revisions', '_hwm', 'big'), 'utf8'))).toBe(4);
      const store = new JsonFileStore(dir); open.push(store);
      expect(store.write(entry('big', 're-created')).contentRevision).toBe(5);
    } finally {
      delete process.env.INDEX_SERVER_AUTO_SPLIT_OVERSIZED;
      delete process.env.INDEX_SERVER_EVENT_SILENT;
      reloadRuntimeConfig();
    }
  });
});
