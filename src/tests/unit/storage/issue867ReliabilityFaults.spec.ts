/**
 * #867 F006, F007, F009, S9: failures that were hidden or misreported.
 *
 *  F006 JsonFileStore.remove swallowed every unlink error and dropped the
 *       entry from its cache: the remove reported success, the file stayed,
 *       and the next load served it again (injected EBUSY).
 *  F007 a cleanup failure in restoreSqliteCatalog's finally replaced the
 *       result of a restore that had already been published.
 *  F009 a caller that found another embedding computation in flight got THAT
 *       caller's snapshot: B asked for [e1, e2] and got [e1].
 *  S9   every backup() rejection became CatalogBusyError ("another connection
 *       held the write lock") with no trace of the real error.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { JsonFileStore } from '../../../services/storage/jsonFileStore.js';
import { SqliteStore } from '../../../services/storage/sqliteStore.js';
import { restoreSqliteCatalog, CatalogBusyError } from '../../../services/storage/sqliteRestore.js';
import { getInstructionEmbeddings } from '../../../services/embeddingService.js';
import { JsonEmbeddingStore } from '../../../services/storage/jsonEmbeddingStore.js';
import type { InstructionEntry } from '../../../models/instruction.js';

let root: string;
function entry(id: string, body = `body ${id}`): InstructionEntry {
  const now = '2026-10-01T00:00:00.000Z';
  return { id, title: `T ${id}`, body, priority: 50, audience: 'all', requirement: 'recommended', categories: ['t'], contentType: 'instruction', sourceHash: '', schemaVersion: '4', version: '1.0.0', createdAt: now, updatedAt: now } as InstructionEntry;
}
const busy = (op: string) => Object.assign(new Error(`EBUSY: resource busy or locked, ${op}`), { code: 'EBUSY' });

beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue867-faults-')); });
afterEach(() => { vi.restoreAllMocks(); try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows */ } });

describe('#867 F006 JsonFileStore.remove reports an unlink failure', () => {
  it('throws, and keeps cache and disk in agreement', () => {
    const dir = path.join(root, 'cat');
    const s = new JsonFileStore(dir);
    s.load();
    s.write(entry('a'));
    const real = fs.unlinkSync;
    vi.spyOn(fs, 'unlinkSync').mockImplementation((p: fs.PathLike) => { if (String(p).endsWith('a.json')) throw busy('unlink'); return real(p); });
    expect(() => s.remove('a'), 'the remove reported success while the file stayed').toThrow(/EBUSY/);
    vi.restoreAllMocks();
    expect(fs.existsSync(path.join(dir, 'a.json'))).toBe(true);
    expect(s.get('a'), 'the cache dropped an entry the disk still holds').not.toBeNull();
  });

  it('a file that is already gone is not an error', () => {
    const dir = path.join(root, 'cat2');
    const s = new JsonFileStore(dir);
    s.load();
    s.write(entry('a'));
    fs.rmSync(path.join(dir, 'a.json'));
    expect(() => s.remove('a')).not.toThrow();
    expect(s.get('a')).toBeNull();
  });
});

describe('#867 F007 restore cleanup cannot mask a published restore', () => {
  it('resolves with the result when a staging file cannot be removed', async () => {
    const live = path.join(root, 'live', 'index.db');
    const src = path.join(root, 'src', 'index.db');
    for (const p of [live, src]) fs.mkdirSync(path.dirname(p), { recursive: true });
    let s = new SqliteStore(live); s.write(entry('live1')); s.close();
    s = new SqliteStore(src); s.write(entry('fromBackup')); s.close();
    const real = fs.rmSync;
    vi.spyOn(fs, 'rmSync').mockImplementation(((p: fs.PathLike, o?: fs.RmOptions) => {
      if (/restore-staging-[^\\/]*\.db$/.test(String(p))) throw busy('rm');
      return real(p, o);
    }) as typeof fs.rmSync);
    const result = await restoreSqliteCatalog({ livePath: live, sourcePath: src, safetyPath: path.join(root, 'safety', 'index.db'), stagingDir: path.join(root, 'stg'), auditAction: 'sqlite/restore' });
    vi.restoreAllMocks();
    expect(result.attempts).toBeGreaterThanOrEqual(1);
    const chk = new SqliteStore(live);
    try { expect(chk.load().entries.map(e => e.id)).toEqual(['fromBackup']); } finally { chk.close(); }
  });
});

describe('#867 S9 a non-busy publish failure says what failed', () => {
  it('names the last backup() error in the CatalogBusyError', async () => {
    const src = path.join(root, 'src', 'index.db');
    fs.mkdirSync(path.dirname(src), { recursive: true });
    const s = new SqliteStore(src); s.write(entry('a')); s.close();
    const live = path.join(root, 'live', 'index.db');
    fs.mkdirSync(path.dirname(live), { recursive: true });
    const l = new SqliteStore(live); l.write(entry('b')); l.close();
    fs.chmodSync(live, 0o444); // a read-only file: backup() fails writing it, which is not a lock
    let err: unknown;
    try {
      err = await restoreSqliteCatalog({ livePath: live, sourcePath: src, safetyPath: path.join(root, 'safety', 'index.db'), stagingDir: path.join(root, 'stg'), auditAction: 'sqlite/restore', publishBudgetMs: 300 }).catch(e => e as Error);
    } finally { fs.chmodSync(live, 0o644); }
    expect(err).toBeInstanceOf(CatalogBusyError);
    expect((err as Error).message, 'the real cause is lost').toMatch(/last error: .+/);
  });
});

describe('#867 F009 a caller waiting on another embedding computation gets its own vectors', () => {
  it('B asked for [e1, e2] while A computed [e1]: B gets both', async () => {
    const store = new JsonEmbeddingStore(path.join(root, 'emb.json'));
    const slow = async (t: string) => { await new Promise(r => setTimeout(r, 150)); return new Float32Array([t.length, 1, 2]); };
    const A = [entry('e1', 'one')];
    const B = [entry('e1', 'one'), entry('e2', 'two two')];
    const pA = getInstructionEmbeddings(A, 'h', 'p', 'm', root, 'cpu', true, slow, store);
    await new Promise(r => setTimeout(r, 20));
    const pB = getInstructionEmbeddings(B, 'h', 'p', 'm', root, 'cpu', true, slow, store);
    const [ra, rb] = await Promise.all([pA, pB]);
    expect(Object.keys(ra)).toEqual(['e1']);
    expect(Object.keys(rb).sort(), 'B received A\'s snapshot').toEqual(['e1', 'e2']);
  });
});
