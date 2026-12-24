/**
 * #682 / Epic #668 S1: archive() over an existing archived copy must not lose
 * that copy's revision (item 2 of the Morpheus re-gate on #795 at 7e4c55e;
 * design_668 §5.1 "every record deletion raises the high-water record").
 *
 * The active copy is at N, its archived twin is edited to M > N. archive()
 * replaces the archived copy (M) with the active one (N). If nothing raised
 * the high-water mark to M first, a later purge records only N, and the next
 * re-add or restore hands out a number <= M again: ABA.
 *
 * Twins are planted the way the v9 -> v10 migration leaves them (both at 1).
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { JsonFileStore } from '../../../services/storage/jsonFileStore';
import { SqliteStore } from '../../../services/storage/sqliteStore';
import { PreconditionFailedError } from '../../../services/storage/contentRevision';
import type { IInstructionStore } from '../../../services/storage/types';
import type { InstructionEntry } from '../../../models/instruction';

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

type Fixture = { store: IInstructionStore; plantArchivedTwin: (e: InstructionEntry) => void };
const BACKENDS: Array<{ name: string; make: () => Fixture }> = [
  { name: 'json', make: () => {
    const dir = tmp('arch-ow-json-');
    const store = new JsonFileStore(dir); open.push(store);
    return { store, plantArchivedTwin: e => { fs.mkdirSync(path.join(dir, '.archive'), { recursive: true }); fs.writeFileSync(path.join(dir, '.archive', `${e.id}.json`), JSON.stringify({ ...e, archivedAt: e.updatedAt, restoreEligible: true }, null, 2)); } };
  } },
  { name: 'sqlite', make: () => {
    const store = new SqliteStore(path.join(tmp('arch-ow-sql-'), 'index.db')); open.push(store);
    return { store, plantArchivedTwin: e => store.insertArchived({ ...e, archivedAt: e.updatedAt, restoreEligible: true }) };
  } },
];

/** Active at N = 1, archived twin edited to M = 3. Returns M. */
function twinsWithArchivedAhead(f: Fixture): number {
  f.store.write(entry('x'));
  f.plantArchivedTwin(entry('x', 'archived twin', { contentRevision: 1 } as Partial<InstructionEntry>));
  let m = 0;
  for (const t of ['edit 1', 'edit 2']) m = f.store.updateArchived({ ...f.store.getArchived('x')!, title: t }).contentRevision as number;
  expect([f.store.get('x')?.contentRevision, m], 'precondition: active N = 1, archived M = 3').toEqual([1, 3]);
  return m;
}

describe.each(BACKENDS)('#682 archive() over an archived copy keeps its revision in the mark — $name backend', ({ make }) => {
  it('archive, purgeArchive, re-add, patches: no number <= M is reused and a stale token M fails', () => {
    const f = make();
    const m = twinsWithArchivedAhead(f);
    f.store.archive('x', { archiveReason: 'manual', archiveSource: 'archive' }); // overwrites the archived copy at M
    f.store.purge('x');
    const numbers = [f.store.write(entry('x', 're-added')).contentRevision as number];
    for (let i = 0; i < 3; i++) numbers.push(f.store.write(entry('x', `patch ${i}`)).contentRevision as number);
    expect(numbers.filter(n => n <= m), `numbers ${JSON.stringify(numbers)} reuse a number <= ${m} (ABA)`).toEqual([]);
    expect(new Set(numbers).size, `numbers ${JSON.stringify(numbers)} repeat`).toBe(numbers.length);
    expect(() => f.store.write(entry('x', 'stale'), { expectedRevision: m })).toThrow(PreconditionFailedError);
  });

  it('archive, then restore in reject mode: the restored number is past M', () => {
    const f = make();
    const m = twinsWithArchivedAhead(f);
    f.store.archive('x', { archiveReason: 'manual', archiveSource: 'archive' });
    const restored = f.store.restore('x', 'reject').contentRevision as number;
    expect(restored, `restore reused ${restored} <= ${m} (ABA)`).toBeGreaterThan(m);
  });
});
