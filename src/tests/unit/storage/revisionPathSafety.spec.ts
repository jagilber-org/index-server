/**
 * Epic #668 S4 acceptance rows (Tank): path containment of the JSON revision
 * tree (design §6.1, SH-4; §14 S4 "path containment, including traversal and
 * reserved names").
 *
 * - Every hostile id is refused by revisionIdDir and by EVERY JsonRevisionStore
 *   method, before anything touches disk. Nothing is created inside or
 *   outside the catalog.
 * - No id can address a `_`-prefixed system directory (`_journal`, `_locks`,
 *   `_hwm`), and no opId can escape `_journal`.
 * Reserved names (con, nul, aux, prn, com1, lpt1) are pinned in jsonRevisionStore.spec.ts (Trinity).
 */
import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { JsonFileStore } from '../../../services/storage/jsonFileStore.js';
import { JsonRevisionStore } from '../../../services/storage/jsonRevisionStore.js';
import { revisionIdDir, journalFile, revisionsRoot } from '../../../services/storage/revisionPaths.js';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig.js';
import type { InstructionEntry } from '../../../models/instruction.js';
import type { RevisionRecord } from '../../../services/storage/revisionTypes.js';

const FLAG = 'INDEX_SERVER_REVISION_HISTORY_ENABLED';
const savedFlag = process.env[FLAG];
let root: string;
let dir: string;
beforeEach(() => {
  process.env[FLAG] = '1'; reloadRuntimeConfig();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 's4-paths-'));
  dir = path.join(root, 'catalog');
  fs.mkdirSync(dir);
});
afterEach(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ } });
afterAll(() => { if (savedFlag === undefined) delete process.env[FLAG]; else process.env[FLAG] = savedFlag; reloadRuntimeConfig(); });

/** Every path under `root` (the catalog's parent), so a write outside the catalog is caught too. */
function tree(): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      out.push(path.relative(root, p).replace(/\\/g, '/') + (e.isDirectory() ? '/' : ''));
      if (e.isDirectory()) walk(p);
    }
  };
  walk(root);
  return out.sort();
}

function entry(id: string, body: string): InstructionEntry {
  const now = '2026-11-14T00:00:00.000Z';
  return { id, title: `T ${id}`, body, priority: 50, audience: 'all', requirement: 'optional', categories: ['general'],
    contentType: 'instruction', sourceHash: 'a'.repeat(64), schemaVersion: '10', createdAt: now, updatedAt: now,
    version: '1.0.0', status: 'approved', owner: 'tester' } as InstructionEntry;
}

const HOSTILE_IDS = [
  '..', '../escape', '..\\escape', 'a/../../escape', 'a/b', 'a\\b', '/abs', 'C:\\abs', 'C:abs',
  '.', '.hidden', '_journal', '_locks', '_hwm', '_quarantine', '-lead', 'trail-', 'UPPER', 'Mixed.Case',
  'x.json', 'x.', 'x ', ' x', 'x\u0000y', 'x\ny', '\u0430bc' /* Cyrillic a */, '', 'a'.repeat(121),
  'nul.json', 'con:stream', 'x?', 'x*', 'x|y', 'x"y', 'x<y', 'x>y',
];

describe('#668 S4 path containment (§6.1, SH-4)', () => {
  it.each(HOSTILE_IDS.map(id => [JSON.stringify(id), id]))('id %s is refused by revisionIdDir and by every revision-store method, and nothing is created', (_label, id) => {
    expect(() => revisionIdDir(dir, id), 'revisionIdDir accepted a hostile id').toThrow(/revision path/);
    const revs = new JsonRevisionStore(dir);
    const before = tree();
    const rec = { id, revision: 1, opId: 'op1', capturedAt: '2026-11-14T00:00:00.000Z', mutationType: 'patch', actor: null, summary: null,
      semanticVersion: null, sourceHash: 'a'.repeat(64), projectionHash: 'b', snapshotHash: 'c', prevHash: null, gap: null, snapshotBytes: 2,
      snapshot: { id } } as unknown as RevisionRecord;
    const calls: Array<[string, () => unknown]> = [
      ['insert', () => revs.insert(rec)],
      ['latest', () => revs.latest(id)],
      ['list', () => revs.list(id)],
      ['get', () => revs.get(id, 1)],
      ['appendEvent', () => revs.appendEvent({ id, ts: '2026-11-14T00:00:00.000Z', kind: 'archived', revision: 1, opId: null, actor: null, detail: null })],
      ['listEvents', () => revs.listEvents(id)],
      ['pruneThrough', () => revs.pruneThrough(id, 1)],
      ['purge', () => revs.purge(id)],
      ['stats', () => revs.stats(id)],
      ['revisionNumbers', () => revs.revisionNumbers(id)],
    ];
    for (const [name, call] of calls) {
      let threw = false;
      try { call(); } catch { threw = true; }
      expect(threw, `${name}(${JSON.stringify(id)}) did not refuse the id`).toBe(true);
    }
    expect(tree(), 'a refused id still created or changed a path').toEqual(before);
  });

  it.each(['../x', '..\\x', 'a/b', '.hidden', '_quarantine/../../x', '', 'x'.repeat(129), 'x y', 'x\u0000'])('opId %j is refused as a journal file name', (opId) => {
    expect(() => journalFile(dir, opId)).toThrow(/invalid opId/);
  });

  it('a capture whose opId would escape _journal is refused before anything is written', () => {
    const store = new JsonFileStore(dir);
    store.write(entry('x', 'v1'));
    const before = tree();
    expect(() => store.write(entry('x', 'v2'), { capture: { opId: '../../escape', mutationType: 'patch' } })).toThrow();
    expect(tree(), 'a refused capture wrote something').toEqual(before);
    expect(new JsonFileStore(dir).get('x')?.body).toBe('v1');
  });

  it('every per-id path resolves strictly inside <dir>/.revisions', () => {
    for (const id of ['a', 'a-b', 'a_b', '0', 'z'.repeat(120)]) {
      const p = revisionIdDir(dir, id);
      expect(p.startsWith(revisionsRoot(dir) + path.sep), `${id} → ${p}`).toBe(true);
      expect(path.basename(p)).toBe(id);
    }
  });
});
