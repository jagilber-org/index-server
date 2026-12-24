/**
 * Epic #668 S4 (design §6.1, §5.2, §8.3, §14 S4): the JSON revision store, its
 * path safety, try-acquire, scanner invisibility and the flag-off rows.
 * Crash points and two-process recovery: jsonRevisionCrashRecovery.spec.ts.
 */
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { JsonRevisionStore } from '../../../services/storage/jsonRevisionStore';
import { JsonFileStore } from '../../../services/storage/jsonFileStore';
import { buildRevisionRecord } from '../../../services/storage/revisionRecord';
import { revisionIdDir, revisionFile } from '../../../services/storage/revisionPaths';
import { tryCatalogLock, withCatalogLock } from '../../../services/storage/jsonCasWrite';
import { IndexLoader } from '../../../services/indexLoader';
import { INSTRUCTION_ID_PATTERN } from '../../../services/instructionRecordValidation';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig';
import type { InstructionEntry } from '../../../models/instruction';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev668-s4-store-')); });
afterEach(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ } });

const now = '2026-11-14T00:00:00.000Z';
const entry = (id: string, rev: number, body: string): InstructionEntry => ({
  id, title: 't', body, priority: 50, audience: 'all', requirement: 'optional', categories: ['c'],
  contentType: 'instruction', schemaVersion: '10', createdAt: now, updatedAt: now, contentRevision: rev,
} as InstructionEntry);
const keep = (store: JsonRevisionStore, id: string, rev: number, opId = `op-${id}-${rev}`): void =>
  store.insert(buildRevisionRecord(entry(id, rev, `body ${rev}`), { opId, mutationType: 'patch' }, store.latest(id), now));

describe('path containment (design §6.1, §15 #6)', () => {
  it('uses the canonical id pattern', () => {
    expect(String(/^[a-z0-9](?:[a-z0-9-_]{0,118}[a-z0-9])?$/)).toBe(String(INSTRUCTION_ID_PATTERN));
  });

  it.each(['../x', '..', 'a/b', 'a\\b', 'A', 'x.json', '_locks', '_journal', '', '-a', 'a-', 'x'.repeat(121), '/etc/passwd', 'C:\\x', 'a\u0000b'])(
    'refuses %j before touching disk', bad => {
      expect(() => revisionIdDir(dir, bad)).toThrow(/revision path/);
      expect(() => new JsonRevisionStore(dir).list(bad)).toThrow(/revision path/);
      expect(fs.existsSync(path.join(dir, '.revisions'))).toBe(false);
    });

  it.each(['con', 'nul', 'aux', 'prn', 'com1', 'lpt1'])('reserved name %s works as a directory', id => {
    const store = new JsonRevisionStore(dir);
    keep(store, id, 1);
    expect(store.get(id, 1)?.snapshot.body).toBe('body 1');
    expect(store.ids()).toEqual([id]);
  });

  it('a 120-char id is accepted and stays inside the root', () => {
    const id = 'a'.repeat(120);
    expect(revisionIdDir(dir, id).startsWith(path.resolve(dir, '.revisions') + path.sep)).toBe(true);
  });

  it('revision files are 10-digit zero-padded so names sort numerically', () => {
    expect(path.basename(revisionFile(dir, 'x', 7))).toBe(`${'0'.repeat(9)}7.json`);
    expect(() => revisionFile(dir, 'x', 0)).toThrow();
  });
});

describe('JsonRevisionStore (IRevisionStore)', () => {
  it('insert/get/latest/list, newest first, with paging and capturedAt bounds', () => {
    const store = new JsonRevisionStore(dir);
    for (const r of [1, 2, 3]) keep(store, 'x', r);
    expect(store.latest('x')?.revision).toBe(3);
    const page = store.list('x', { limit: 2 });
    expect(page.total).toBe(3);
    expect(page.items.map(i => i.revision)).toEqual([3, 2]);
    expect(page.items[0]).not.toHaveProperty('snapshot');
    expect(store.list('x', { since: '2027-01-01' }).total).toBe(0);
    expect(store.get('x', 9)).toBeNull();
    expect(store.list('y')).toEqual({ total: 0, items: [] });
  });

  it('chains prevHash and declares gaps (design §8.3)', () => {
    const store = new JsonRevisionStore(dir);
    keep(store, 'x', 3);
    keep(store, 'x', 7);
    const first = store.get('x', 3)!, second = store.get('x', 7)!;
    expect(first.gap).toEqual({ from: 1, to: 2 });
    expect(first.prevHash).toBeNull();
    expect(second.gap).toEqual({ from: 4, to: 6 });
    expect(second.prevHash).toBe(first.snapshotHash);
  });

  it('refuses a duplicate revision, writing nothing', () => {
    const store = new JsonRevisionStore(dir);
    keep(store, 'x', 1, 'op-a');
    // Since the shared builder (#798 R4) the builder refuses this first...
    expect(() => keep(store, 'x', 1, 'op-b')).toThrow(/already has revision 1 in history/);
    // ...and the store still refuses on its own when handed such a record directly.
    expect(() => store.insert(buildRevisionRecord(entry('x', 1, 'body 1'), { opId: 'op-b', mutationType: 'patch' }, null, now))).toThrow(/already exists/);
    expect(store.revisionNumbers('x')).toEqual([1]);
  });

  it('does not scan the id for a reused opId: callers that bring opIds in check them (S12 R-A(4) ruling 1)', () => {
    // The scan read every kept snapshot on every capture. Capture opIds are fresh UUIDs; import
    // (revisionBackupExportMigration.spec "duplicate_op_id") and migration refuse a reused one
    // before insert; integrity_verify reports one already on disk (revisionIntegrity.spec).
    const store = new JsonRevisionStore(dir);
    keep(store, 'x', 1, 'op-a');
    expect(() => keep(store, 'x', 2, 'op-a')).not.toThrow();
    expect(store.revisionNumbers('x')).toEqual([1, 2]);
  });

  it('events: seq assigned, torn last line skipped and not glued to the next', () => {
    const store = new JsonRevisionStore(dir);
    store.appendEvent({ id: 'x', ts: now, kind: 'archived', revision: 1, opId: null, actor: null, detail: null });
    fs.appendFileSync(path.join(dir, '.revisions', 'x', 'events.jsonl'), '{"torn":');
    const e2 = store.appendEvent({ id: 'x', ts: now, kind: 'restored', revision: 2, opId: null, actor: null, detail: null });
    expect(e2.seq).toBe(2);
    expect(store.listEvents('x').map(e => e.kind)).toEqual(['archived', 'restored']);
  });

  it('pruneThrough is prefix-only; purge erases revisions and events; stats and ids', () => {
    const store = new JsonRevisionStore(dir);
    for (const r of [1, 2, 3]) keep(store, 'x', r);
    keep(store, 'y', 1);
    store.appendEvent({ id: 'x', ts: now, kind: 'archived', revision: 3, opId: null, actor: null, detail: null });
    expect(store.stats()).toMatchObject({ ids: 2, revisions: 4 });
    expect(store.stats('x').bytes).toBeGreaterThan(0);
    expect(store.pruneThrough('x', 2)).toBe(2);
    expect(store.revisionNumbers('x')).toEqual([3]);
    expect(store.purge('x')).toEqual({ revisions: 1, events: 1 });
    expect(fs.existsSync(path.join(dir, '.revisions', 'x'))).toBe(false);
    expect(store.ids()).toEqual(['y']);
  });
});

describe('try-acquire (design §5.2; moved from S1)', () => {
  it('returns held at once while a live process holds the lock, and acquires after it exits', async () => {
    const lockDir = path.join(dir, '.revisions', '_locks');
    fs.mkdirSync(lockDir, { recursive: true });
    const lock = path.join(lockDir, 'x.lock');
    // A live holder in another process, in the fileLock holder format.
    const child = spawn(process.execPath, ['-e', `require('fs').writeFileSync(${JSON.stringify(lock)}, process.pid + ':0 ' + require('os').hostname() + ' ' + new Date().toISOString()); console.log('held'); setTimeout(() => {}, 30000);`], { stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise<void>(r => child.stdout.once('data', () => r()));
    try {
      const t0 = Date.now();
      let ran = false;
      expect(tryCatalogLock(dir, 'x', () => { ran = true; })).toEqual({ acquired: false });
      expect(Date.now() - t0).toBeLessThan(500); // not the 3 s waiter timeout
      expect(ran).toBe(false);
    } finally {
      child.kill();
      await new Promise(r => child.once('exit', r));
    }
    // Dead holder: broken at once, by the same rule as withFileLock.
    expect(tryCatalogLock(dir, 'x', () => 42)).toEqual({ acquired: true, value: 42 });
    expect(fs.existsSync(lock)).toBe(false);
  }, 20_000);

  it('returns held inside this process\'s own critical section (re-entrancy is refused)', () => {
    const inner = withCatalogLock(dir, 'x', () => tryCatalogLock(dir, 'x', () => 1));
    expect(inner).toEqual({ acquired: false });
  });
});

describe('scanners never see .revisions/ (design §6.1)', () => {
  it('a populated revision tree changes no loader output', () => {
    fs.writeFileSync(path.join(dir, 'x.json'), JSON.stringify(entry('x', 3, 'live body'), null, 2));
    const before = new IndexLoader(dir).load();
    const beforeStore = new JsonFileStore(dir).load();
    const store = new JsonRevisionStore(dir);
    keep(store, 'x', 1); keep(store, 'x', 2); keep(store, 'ghost', 1);
    store.appendEvent({ id: 'x', ts: now, kind: 'archived', revision: 2, opId: null, actor: null, detail: null });
    fs.mkdirSync(path.join(dir, '.revisions', '_journal', '_quarantine'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.revisions', '_journal', '_quarantine', 'q.json'), JSON.stringify(entry('q', 1, 'q')));
    const after = new IndexLoader(dir).load();
    const afterStore = new JsonFileStore(dir).load();
    expect(after.entries.map(e => e.id)).toEqual(before.entries.map(e => e.id));
    expect(after.hash).toBe(before.hash);
    expect(afterStore.entries.map(e => e.id)).toEqual(beforeStore.entries.map(e => e.id));
    expect(afterStore.hash).toBe(beforeStore.hash);
    expect(new JsonFileStore(dir).countArchived()).toBe(0);
  });
});

describe('flag-off rows on JSON (design §8.3; §14 S3 rows, S4 on JSON)', () => {
  // "Capture on" writes below need the flag on; "capture off" writes pass no capture metadata.
  const FLAG = 'INDEX_SERVER_REVISION_HISTORY_ENABLED';
  let prior: string | undefined;
  beforeAll(() => { prior = process.env[FLAG]; process.env[FLAG] = '1'; reloadRuntimeConfig(); });
  afterAll(() => { if (prior === undefined) delete process.env[FLAG]; else process.env[FLAG] = prior; reloadRuntimeConfig(); });

  it('remove, re-add with capture off, then capture on: no revision-number collision', () => {
    const fileStore = new JsonFileStore(dir);
    fileStore.write(entry('x', 1, 'v1'));
    fileStore.write(entry('x', 1, 'v2'), { capture: { opId: 'op-on-1', mutationType: 'patch' } }); // keeps 1
    fileStore.write(entry('x', 1, 'v3')); // capture off: rev 3, nothing kept
    fileStore.remove('x');
    const re = fileStore.write(entry('x', 1, 'v4')); // re-add, capture off
    expect(re.contentRevision).toBe(4);
    const out = fileStore.write(entry('x', 1, 'v5'), { capture: { opId: 'op-on-2', mutationType: 'patch' } });
    expect(out).toMatchObject({ contentRevision: 5, captured: 4 });
    const store = new JsonRevisionStore(dir);
    expect(store.revisionNumbers('x')).toEqual([1, 4]);
    expect(store.get('x', 4)?.gap).toEqual({ from: 2, to: 3 });
  });

  it('the high-water read on create sees kept revisions with the flag off', () => {
    const store = new JsonRevisionStore(dir);
    keep(store, 'x', 5); // history only: no active, archive or high-water record
    expect(new JsonFileStore(dir).write(entry('x', 1, 'new')).contentRevision).toBe(6);
  });

  it('a flag-off purgeArchive leaves zero revisions and events, and raises the high-water record', () => {
    const fileStore = new JsonFileStore(dir);
    fileStore.write(entry('x', 1, 'v1'));
    fileStore.write(entry('x', 1, 'v2'), { capture: { opId: 'op-1', mutationType: 'patch' } });
    fileStore.archive('x');
    new JsonRevisionStore(dir).appendEvent({ id: 'x', ts: now, kind: 'archived', revision: 2, opId: null, actor: null, detail: null });
    fileStore.purge('x');
    const store = new JsonRevisionStore(dir);
    expect(store.revisionNumbers('x')).toEqual([]);
    expect(store.listEvents('x')).toEqual([]);
    expect(fs.readdirSync(path.join(dir, '.revisions', '_journal')).filter(n => n.endsWith('.json'))).toEqual([]);
    expect(fileStore.write(entry('x', 1, 'again')).contentRevision).toBe(3);
  });

  it('purgeArchive deleting the highest kept revision raises the high-water record to it (design §5.1)', () => {
    keep(new JsonRevisionStore(dir), 'x', 5); // kept above the archived copy, no high-water record yet
    fs.mkdirSync(path.join(dir, '.archive'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.archive', 'x.json'), JSON.stringify(entry('x', 2, 'archived')));
    new JsonFileStore(dir).purge('x');
    expect(new JsonFileStore(dir).write(entry('x', 1, 'again')).contentRevision).toBe(6);
  });

  it('capture off writes no journal and no revision', () => {
    const fileStore = new JsonFileStore(dir);
    fileStore.write(entry('x', 1, 'v1'));
    fileStore.write(entry('x', 1, 'v2'));
    expect(fs.existsSync(path.join(dir, '.revisions', '_journal'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.revisions', 'x'))).toBe(false);
  });

  it('a no-op write with capture on keeps nothing', () => {
    const fileStore = new JsonFileStore(dir);
    fileStore.write(entry('x', 1, 'v1'));
    const out = fileStore.write(entry('x', 1, 'v1'), { capture: { opId: 'op-noop', mutationType: 'patch' } });
    expect(out).toMatchObject({ contentChanged: false, contentRevision: 1 });
    expect(out.captured).toBeUndefined();
    expect(new JsonRevisionStore(dir).revisionNumbers('x')).toEqual([]);
  });
});
