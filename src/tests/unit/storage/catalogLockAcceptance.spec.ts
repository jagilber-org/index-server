/**
 * #682 / Epic #668 S1 catalog-lock acceptance rows (Tank), from §5.2 and §14
 * S1 of specs/internal/design_668_revision_history.md. catalogLock.spec.ts covers the
 * holder-age table; these cover what it does not:
 *  - an EMPTY lock (a crash between open('wx') and the holder write) refuses
 *    writes loudly until it is 30 s old, and the next write after that succeeds;
 *  - an abandoned claim plus a dead local holder is broken within 30 s (the
 *    claim cleanup keeps its own 30 s age, not the catalog's 10 min ceiling);
 *  - restore, purge and updateArchived take the per-id lock, like write,
 *    archive and remove;
 *  - breaking a lock past the 10 min ceiling logs exactly one WARN per process.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import type { InstructionEntry } from '../../../models/instruction';
import { JsonFileStore } from '../../../services/storage/jsonFileStore.js';
import { _lockSeamForTests } from '../../../services/fileLock.js';

const logged: Array<[string, string]> = [];
vi.mock('../../../services/logger.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../services/logger.js')>();
  return { ...real, log: (level: string, msg: string, ...rest: unknown[]) => { logged.push([level, msg]); return (real.log as (...a: unknown[]) => unknown)(level, msg, ...rest); } };
});


const dirs: string[] = [];
const kids: ChildProcess[] = [];
afterEach(() => {
  for (const k of kids.splice(0)) { try { process.kill(k.pid as number); } catch { /* gone */ } }
  for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ } }
});

function catalog(): string { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'catlock-acc-')); dirs.push(d); return d; }
const lockPath = (dir: string, id: string): string => path.join(dir, '.revisions', '_locks', `${id}.lock`);

function entry(id: string, body = `body of ${id}`): InstructionEntry {
  const now = '2026-11-14T00:00:00.000Z';
  return { id, title: `T ${id}`, body, priority: 50, audience: 'all', requirement: 'optional', categories: ['general'],
    contentType: 'instruction', sourceHash: 'a'.repeat(64), schemaVersion: '10', createdAt: now, updatedAt: now } as InstructionEntry;
}

function deadPid(): number { return spawnSync(process.execPath, ['-e', '']).pid as number; }
function livePid(): number {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  kids.push(child);
  return child.pid as number;
}
function age(p: string, ms: number): void { const t = new Date(Date.now() - ms); fs.utimesSync(p, t, t); }
function plantLock(dir: string, id: string, pid: number, ageMs: number): string {
  const p = lockPath(dir, id);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, `${pid}:0 ${os.hostname()} ${new Date(Date.now() - ageMs).toISOString()}`);
  age(p, ageMs);
  return p;
}

describe('#682 S1 catalog lock acceptance (§14 S1, Trinity R3)', () => {
  it('an EMPTY lock file refuses writes loudly until it is 30 s old; the next write after that succeeds', () => {
    const dir = catalog();
    const store = new JsonFileStore(dir); store.write(entry('a'));
    const p = lockPath(dir, 'a');
    fs.writeFileSync(p, '');                         // crash between open('wx') and the holder write
    age(p, 5_000);
    expect(() => store.write(entry('a', 'too soon')), 'a young empty lock was broken or ignored').toThrow(/gave up after \d+ ms/);
    expect(new JsonFileStore(dir).get('a')?.body, 'a refused write changed the entry').toBe('body of a');
    age(p, 31_000);
    expect(store.write(entry('a', 'after 30 s')).contentRevision, 'an empty lock past 30 s still blocked the write').toBe(2);
  });

  it('an abandoned claim (> 30 s) plus a dead local holder is broken within 30 s, not 10 min', () => {
    const dir = catalog();
    const store = new JsonFileStore(dir); store.write(entry('a'));
    const p = plantLock(dir, 'a', deadPid(), 1_000);
    const stale = _lockSeamForTests.readLockInstance(p);
    expect(stale, 'precondition: the planted lock is readable').toBeDefined();
    const claim = `${p}.claim-${stale!.id}`;
    fs.writeFileSync(claim, '');                     // a waiter crashed mid-break
    age(claim, 31_000);
    expect(store.write(entry('a', 'after claim cleanup')).contentRevision,
      'an abandoned 31 s claim still blocked breaking a dead holder (claim cleanup must stay at 30 s)').toBe(2);
    expect(fs.existsSync(claim), 'the abandoned claim was left behind').toBe(false);
  });

  it('control: a fresh claim (another waiter is breaking the lock right now) is respected — the write waits, then refuses loudly', () => {
    const dir = catalog();
    const store = new JsonFileStore(dir); store.write(entry('a'));
    const p = plantLock(dir, 'a', deadPid(), 1_000);
    const claim = `${p}.claim-${_lockSeamForTests.readLockInstance(p)!.id}`;
    fs.writeFileSync(claim, '');
    expect(() => store.write(entry('a', 'racing a live claim'))).toThrow(/gave up after \d+ ms/);
  });

  it.each([
    ['restore', (s: InstanceType<typeof JsonFileStore>) => s.restore('a', 'overwrite')],
    ['purge', (s: InstanceType<typeof JsonFileStore>) => s.purge('a')],
    ['updateArchived', (s: InstanceType<typeof JsonFileStore>) => s.updateArchived({ ...(s.getArchived('a') as InstructionEntry), body: 'edited while locked' })],
  ])('%s takes the per-id lock (refuses under a live holder, changes nothing)', (_name, op) => {
    const dir = catalog();
    const store = new JsonFileStore(dir);
    store.write(entry('a', 'v1')); store.archive('a', { archiveReason: 'manual', archiveSource: 'archive' }); store.write(entry('a', 'active'));
    const before = { active: fs.readFileSync(path.join(dir, 'a.json'), 'utf8'), archived: fs.readFileSync(path.join(dir, '.archive', 'a.json'), 'utf8') };
    plantLock(dir, 'a', livePid(), 0);
    expect(() => op(store)).toThrow(/is locked/);
    expect({ active: fs.readFileSync(path.join(dir, 'a.json'), 'utf8'), archived: fs.readFileSync(path.join(dir, '.archive', 'a.json'), 'utf8') },
      'the lifecycle operation ran without the lock').toEqual(before);
  });

  it('breaking past the 10 min ceiling logs exactly one WARN per process, however many breaks', () => {
    const dir = catalog();
    const store = new JsonFileStore(dir); store.write(entry('a')); store.write(entry('b'));
    logged.splice(0);
    plantLock(dir, 'a', livePid(), 11 * 60_000);
    plantLock(dir, 'b', livePid(), 11 * 60_000);
    expect(store.write(entry('a', 'after ceiling')).contentRevision).toBe(2);
    expect(store.write(entry('b', 'after ceiling')).contentRevision).toBe(2);
    const warns = logged.filter(([level, msg]) => level === 'WARN' && /10 min/.test(msg));
    expect(warns, `ceiling breaks must log one WARN in total: ${JSON.stringify(logged)}`).toHaveLength(1);
  });
});
