/**
 * #682 / Epic #668 S1 (§5.2, Tank): the catalog lock's atomic create and
 * release. Try-acquire moved to S4 by Morpheus's ruling on #795, so its rows
 * land with S4; these pin what S1 ships:
 *  - the lock is created atomically: its holder line is there the instant it
 *    exists (no empty-lock window), and no temp file is left on any path;
 *  - filesystems without hard links fall back to open('wx');
 *  - release removes only this holder's OWN lock, never one that replaced it,
 *    on the try-acquire path too (#798 re-check, Morpheus mutant B);
 *  - the lock is re-entrant within one process, so a store write under the
 *    id's lock goes through.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, type ChildProcess } from 'child_process';
import { JsonFileStore } from '../../../services/storage/jsonFileStore.js';
import { withCatalogLock, tryCatalogLock } from '../../../services/storage/jsonCasWrite.js';
import type { InstructionEntry } from '../../../models/instruction.js';

const dirs: string[] = [];
const kids: ChildProcess[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const k of kids.splice(0)) { try { process.kill(k.pid as number); } catch { /* gone */ } }
  for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ } }
});

function catalog(): string { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'lockcreate-')); dirs.push(d); return d; }
const lockDir = (dir: string): string => path.join(dir, '.revisions', '_locks');
const lockPath = (dir: string, id: string): string => path.join(lockDir(dir), `${id}.lock`);
const lockDirListing = (dir: string): string[] => (fs.existsSync(lockDir(dir)) ? fs.readdirSync(lockDir(dir)).sort() : []);

function entry(id: string, body = `body of ${id}`): InstructionEntry {
  const now = '2026-11-14T00:00:00.000Z';
  return { id, title: `T ${id}`, body, priority: 50, audience: 'all', requirement: 'optional', categories: ['general'],
    contentType: 'instruction', sourceHash: 'a'.repeat(64), schemaVersion: '10', createdAt: now, updatedAt: now } as InstructionEntry;
}
function livePid(): number {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  kids.push(child);
  return child.pid as number;
}
function plantLock(dir: string, id: string, text: string): string {
  const p = lockPath(dir, id);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
  return p;
}
const holder = (pid: number): string => `${pid}:0 ${os.hostname()} ${new Date().toISOString()}`;

describe('#682 S1 catalog lock: atomic create and owner-only release', () => {
  it('the holder line is in the lock file the instant it exists', () => {
    const dir = catalog();
    const seen: string[] = [];
    const realLink = fs.linkSync;
    vi.spyOn(fs, 'linkSync').mockImplementation(((existing: fs.PathLike, target: fs.PathLike) => {
      realLink(existing, target);
      if (String(target).endsWith('.lock')) seen.push(fs.readFileSync(target, 'utf8'));
    }) as typeof fs.linkSync);
    new JsonFileStore(dir).write(entry('a'));
    expect(seen.length, 'precondition: the lock was not created by hard link').toBeGreaterThan(0);
    for (const text of seen) expect(text, 'a lock existed without its holder line (the empty-lock window)').toMatch(new RegExp(`^${process.pid}:\\d+ \\S+ \\d{4}-`));
  });

  it.each([
    ['success', (dir: string) => { new JsonFileStore(dir).write(entry('a')); }],
    ['fn throws', (dir: string) => { try { withCatalogLock(dir, 'a', () => { throw new Error('x'); }); } catch { /* expected */ } }],
    ['gave up after the wait', (dir: string) => { plantLock(dir, 'a', holder(livePid())); try { withCatalogLock(dir, 'a', () => 0); } catch { /* expected */ } fs.unlinkSync(lockPath(dir, 'a')); }],
  ])('no temp file is left in _locks: %s', (_name, act) => {
    const dir = catalog();
    act(dir);
    expect(lockDirListing(dir), 'a lock temp file was leaked').toEqual([]);
  });

  it('fn\'s error propagates and the lock is released', () => {
    const dir = catalog();
    expect(() => withCatalogLock(dir, 'a', () => { throw new Error('boom from fn'); })).toThrow('boom from fn');
    expect(lockDirListing(dir), 'a throwing fn left the lock behind').toEqual([]);
    expect(withCatalogLock(dir, 'a', () => 'again')).toBe('again');
  });

  it('release removes only its OWN lock: a holder whose lock was broken and replaced leaves the new holder\'s lock alone', () => {
    const dir = catalog();
    const other = holder(livePid());
    withCatalogLock(dir, 'a', () => {
      // While we run, a waiter judges our lock stale and breaks it, and another process takes the lock.
      fs.unlinkSync(lockPath(dir, 'a'));
      fs.writeFileSync(lockPath(dir, 'a'), other);
    });
    expect(fs.existsSync(lockPath(dir, 'a')), 'release deleted another holder\'s lock (a third writer could then enter beside it)').toBe(true);
    expect(fs.readFileSync(lockPath(dir, 'a'), 'utf8')).toBe(other);
  });

  it('try-acquire release removes only its OWN lock: a tryCatalogLock holder whose lock was broken and replaced leaves the new holder\'s lock alone', () => {
    const dir = catalog();
    const other = holder(livePid());
    const r = tryCatalogLock(dir, 'a', () => {
      // While recovery runs, a waiter judges our lock stale and breaks it, and another process takes the lock.
      fs.unlinkSync(lockPath(dir, 'a'));
      fs.writeFileSync(lockPath(dir, 'a'), other);
      return 'ran';
    });
    expect(r, 'precondition: try-acquire did not take the free lock').toEqual({ acquired: true, value: 'ran' });
    expect(fs.existsSync(lockPath(dir, 'a')), 'try-acquire release deleted another holder\'s lock (a third writer could then enter beside it)').toBe(true);
    expect(fs.readFileSync(lockPath(dir, 'a'), 'utf8')).toBe(other);
  });

  it('is re-entrant within one process: a store write under the id\'s own lock goes through', () => {
    const dir = catalog();
    const store = new JsonFileStore(dir); store.write(entry('a'));
    expect(withCatalogLock(dir, 'a', () => store.write(entry('a', 'under the lock')).contentRevision)).toBe(2);
    expect(lockDirListing(dir)).toEqual([]);
  });

  it('a filesystem without hard links falls back to open(\'wx\'): the write succeeds and nothing is left', () => {
    const dir = catalog();
    let calls = 0;
    vi.spyOn(fs, 'linkSync').mockImplementation((() => { calls++; throw Object.assign(new Error('operation not supported'), { code: 'ENOTSUP' }); }) as typeof fs.linkSync);
    expect(new JsonFileStore(dir).write(entry('a')).contentRevision).toBe(1);
    expect(calls, 'precondition: the lock never tried a hard link').toBeGreaterThan(0);
    expect(lockDirListing(dir)).toEqual([]);
  });
});
