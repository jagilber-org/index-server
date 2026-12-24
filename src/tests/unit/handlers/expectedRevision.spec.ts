/**
 * #682 / Epic #668 S1: expectedRevision on the mutation tools, through the
 * REAL registered handlers and a REAL on-disk catalog (TS-10, TS-7).
 *
 * Covers index_patch (body op and op:metadata), index_governanceUpdate,
 * index_add with overwrite, and index_import with mode:'overwrite', plus the
 * index_dispatch routes. Each row asserts the refusal shape AND that nothing
 * reached the disk.
 *
 * "Implicit CAS" rows simulate another process: a second JsonFileStore writes
 * the file without touching the version signal, so this process still holds
 * the old revision in memory. Without CAS the handler would overwrite that
 * write from its stale copy (the #682 lost update).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { getHandler } from '../../../server/registry.js';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig.js';
import { forceBootstrapConfirmForTests } from '../../../services/bootstrapGating.js';
import { JsonFileStore } from '../../../services/storage/jsonFileStore.js';
import type { InstructionEntry } from '../../../models/instruction.js';

const TMP_DIR = path.join(process.cwd(), 'tmp', 'expected-revision-682');

type Rec = Record<string, unknown>;

function seed(id: string, extra: Rec = {}): void {
  const now = new Date().toISOString();
  const e = {
    id, title: `T:${id}`, body: `body of ${id}`, priority: 50, audience: 'all', requirement: 'optional',
    categories: ['general'], schemaVersion: '9', version: '1.0.0', contentType: 'instruction',
    sourceHash: 'a'.repeat(64), createdAt: now, updatedAt: now, owner: 'tester', ...extra,
  };
  fs.writeFileSync(path.join(TMP_DIR, `${id}.json`), JSON.stringify(e, null, 2));
}

const disk = (id: string): Rec => JSON.parse(fs.readFileSync(path.join(TMP_DIR, `${id}.json`), 'utf8')) as Rec;

async function refreshIndex(): Promise<void> {
  const { invalidate, ensureLoaded, touchIndexVersion } = await import('../../../services/indexContext.js');
  // Create the version signal file, as any earlier mutation would. Without it
  // the JSON signal falls back to the directory mtime, and the "other process"
  // write below would be noticed by the next read, closing the race window
  // these rows need to hold open.
  touchIndexVersion();
  invalidate();
  ensureLoaded();
}

async function call(tool: string, params: Rec): Promise<Rec> {
  const h = getHandler(tool);
  if (!h) throw new Error(`${tool} handler is not registered`);
  return await h(params) as Rec;
}

/** Another "process" edits the entry behind this process's in-memory index. */
function writeBehindTheIndex(id: string, patch: Partial<InstructionEntry>): number {
  const other = new JsonFileStore(TMP_DIR);
  const cur = other.get(id)!;
  const out = other.write({ ...cur, ...patch, updatedAt: new Date().toISOString() } as InstructionEntry);
  other.close();
  return out.contentRevision;
}

describe('#682 expectedRevision on mutation handlers', () => {
  beforeAll(async () => {
    process.env.INDEX_SERVER_MUTATION = '1';
    process.env.INDEX_SERVER_DIR = TMP_DIR;
    reloadRuntimeConfig();
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
    fs.mkdirSync(TMP_DIR, { recursive: true });
    await import('../../../services/handlers.instructions.js');
    await import('../../../services/instructions.dispatcher.js');
    forceBootstrapConfirmForTests('expected-revision-682');
  });

  afterAll(() => { fs.rmSync(TMP_DIR, { recursive: true, force: true }); });

  beforeEach(async () => {
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
    fs.mkdirSync(TMP_DIR, { recursive: true });
    seed('r1');
    await refreshIndex();
  });

  // ── index_patch ────────────────────────────────────────────────────────
  it('legacy entries load as contentRevision 1 (no fabricated history)', async () => {
    const got = await call('index_dispatch', { action: 'get', id: 'r1' });
    expect((got.item as Rec)?.contentRevision).toBe(1);
  });

  it('patch (body op) returns the new contentRevision and persists it', async () => {
    const res = await call('index_patch', { id: 'r1', op: 'append', text: ' more', expectedRevision: 1 });
    expect(res.changed).toBe(true);
    expect(res.contentRevision).toBe(2);
    expect(disk('r1').contentRevision).toBe(2);
  });

  it('patch with a stale expectedRevision → precondition_failed, nothing written', async () => {
    await call('index_patch', { id: 'r1', op: 'append', text: ' v2' });
    const before = disk('r1');
    const res = await call('index_patch', { id: 'r1', op: 'append', text: ' lost', expectedRevision: 1 });
    expect(res).toMatchObject({ id: 'r1', error: 'precondition_failed', expectedRevision: 1, actualRevision: 2 });
    expect(typeof res.hint).toBe('string');
    expect(disk('r1')).toEqual(before);
  });

  it('op:metadata honours expectedRevision (the #682 gap: metadata had no precondition)', async () => {
    await call('index_patch', { id: 'r1', op: 'metadata', title: 'first rename' });
    const before = disk('r1');
    const res = await call('index_patch', { id: 'r1', op: 'metadata', title: 'stale rename', expectedRevision: 1 });
    expect(res).toMatchObject({ error: 'precondition_failed', expectedRevision: 1, actualRevision: 2 });
    expect(disk('r1')).toEqual(before);
    const ok = await call('index_patch', { id: 'r1', op: 'metadata', title: 'fresh rename', expectedRevision: 2 });
    expect(ok).toMatchObject({ changed: true, contentRevision: 3 });
  });

  it('a no-op patch does not bump the revision', async () => {
    const res = await call('index_patch', { id: 'r1', op: 'metadata', title: 'T:r1', expectedRevision: 1 });
    expect(res.changed).toBe(false);
    expect(disk('r1').contentRevision ?? 1).toBe(1);
  });

  it('implicit CAS: patch from a stale in-memory copy is refused, not silently merged', async () => {
    const otherRev = writeBehindTheIndex('r1', { title: 'renamed by another process' });
    expect(otherRev).toBe(2);
    const res = await call('index_patch', { id: 'r1', op: 'metadata', semanticSummary: 'my summary' });
    expect(res).toMatchObject({ error: 'precondition_failed', actualRevision: 2 });
    expect(disk('r1').title, 'the other process\'s write was lost').toBe('renamed by another process');
  });

  it('a malformed expectedRevision is rejected as invalid_params before any write', async () => {
    for (const bad of [-1, 1.5, '1']) { // 0 is valid: 'no active record' (#793 T4f)
      const res = await call('index_patch', { id: 'r1', op: 'append', text: 'x', expectedRevision: bad });
      expect(res.error, `expectedRevision=${JSON.stringify(bad)}`).toBe('invalid_params');
    }
    expect(disk('r1').body).toBe('body of r1');
  });

  it('patch with expectedRevision 0 on an existing entry → precondition_failed (0 = must not exist)', async () => {
    const res = await call('index_patch', { id: 'r1', op: 'append', text: ' x', expectedRevision: 0 });
    expect(res).toMatchObject({ error: 'precondition_failed', expectedRevision: 0, actualRevision: 1 });
    expect(disk('r1').body).toBe('body of r1');
  });

  // ── index_governanceUpdate ─────────────────────────────────────────────
  it('governanceUpdate with a matching expectedRevision writes and reports contentRevision', async () => {
    const res = await call('index_governanceUpdate', { id: 'r1', owner: 'new-owner', expectedRevision: 1 });
    expect(res).toMatchObject({ changed: true, owner: 'new-owner', contentRevision: 2 });
    expect(disk('r1').owner).toBe('new-owner');
  });

  it('governanceUpdate with a stale expectedRevision → precondition_failed, nothing written', async () => {
    await call('index_governanceUpdate', { id: 'r1', owner: 'first' });
    const before = disk('r1');
    const res = await call('index_governanceUpdate', { id: 'r1', owner: 'stale', expectedRevision: 1 });
    expect(res).toMatchObject({ id: 'r1', error: 'precondition_failed', expectedRevision: 1, actualRevision: 2 });
    expect(disk('r1')).toEqual(before);
  });

  it('implicit CAS: governanceUpdate from a stale in-memory copy is refused', async () => {
    writeBehindTheIndex('r1', { priority: 7 });
    const res = await call('index_governanceUpdate', { id: 'r1', owner: 'someone' });
    expect(res).toMatchObject({ error: 'precondition_failed', actualRevision: 2 });
    expect(disk('r1').priority).toBe(7);
    expect(disk('r1').owner).toBe('tester');
  });

  it('dispatcher governanceUpdate forwards expectedRevision', async () => {
    await call('index_governanceUpdate', { id: 'r1', owner: 'first' });
    const res = await call('index_dispatch', { action: 'governanceUpdate', id: 'r1', owner: 'stale', expectedRevision: 1 });
    expect(res).toMatchObject({ error: 'precondition_failed', actualRevision: 2 });
  });

  // ── index_add overwrite ────────────────────────────────────────────────
  it('add overwrite with a matching expectedRevision writes and reports contentRevision', async () => {
    const res = await call('index_add', { entry: { id: 'r1', title: 'T:r1', body: 'replaced body' }, overwrite: true, expectedRevision: 1, lax: true });
    expect(res.error, JSON.stringify(res)).toBeUndefined();
    expect(res.contentRevision).toBe(2);
    expect(disk('r1').body).toBe('replaced body');
  });

  it('add overwrite with a stale expectedRevision → precondition_failed, nothing written', async () => {
    await call('index_patch', { id: 'r1', op: 'append', text: ' v2' });
    const before = disk('r1');
    const res = await call('index_add', { entry: { id: 'r1', title: 'T:r1', body: 'stale overwrite' }, overwrite: true, expectedRevision: 1, lax: true });
    expect(res).toMatchObject({ error: 'precondition_failed', expectedRevision: 1, actualRevision: 2 });
    expect(disk('r1')).toEqual(before);
  });

  it('implicit CAS: add overwrite from a stale in-memory copy is refused', async () => {
    writeBehindTheIndex('r1', { body: 'other process body' });
    const res = await call('index_add', { entry: { id: 'r1', title: 'T:r1', body: 'my overwrite' }, overwrite: true, lax: true });
    expect(res).toMatchObject({ error: 'precondition_failed', actualRevision: 2 });
    expect(disk('r1').body).toBe('other process body');
  });

  it('dispatcher add (flat params) forwards expectedRevision', async () => {
    await call('index_patch', { id: 'r1', op: 'append', text: ' v2' });
    const res = await call('index_dispatch', { action: 'add', id: 'r1', title: 'T:r1', body: 'flat stale', overwrite: true, lax: true, expectedRevision: 1 });
    expect(res).toMatchObject({ error: 'precondition_failed', actualRevision: 2 });
  });

  it('add with expectedRevision 0 creates a new id, and refuses an existing one with precondition_failed', async () => {
    const created = await call('index_add', { entry: { id: 'fresh-0', title: 'T', body: 'new' }, expectedRevision: 0, lax: true });
    expect(created.error, JSON.stringify(created)).toBeUndefined();
    expect(created.contentRevision).toBe(1);
    const again = await call('index_add', { entry: { id: 'r1', title: 'T:r1', body: 'collide' }, expectedRevision: 0, lax: true });
    expect(again).toMatchObject({ error: 'precondition_failed', expectedRevision: 0, actualRevision: 1 });
    expect(disk('r1').body).toBe('body of r1');
  });

  // ── index_import overwrite ─────────────────────────────────────────────
  it('import overwrite reports a stale in-memory entry as a per-entry precondition_failed', async () => {
    seed('r2');
    await refreshIndex();
    writeBehindTheIndex('r1', { body: 'other process body' });
    const res = await call('index_import', { mode: 'overwrite', entries: [
      { id: 'r1', title: 'T:r1', body: 'import body', priority: 50, audience: 'all', requirement: 'optional', categories: ['general'] },
      { id: 'r2', title: 'T:r2', body: 'import body 2', priority: 50, audience: 'all', requirement: 'optional', categories: ['general'] },
    ] });
    const errors = res.errors as Array<{ id: string; error: string }>;
    expect(errors.map(e => e.id)).toEqual(['r1']);
    expect(errors[0].error).toMatch(/^precondition_failed/);
    expect(disk('r1').body).toBe('other process body');
    expect(disk('r2').body).toBe('import body 2');
    expect(disk('r2').contentRevision).toBe(2);
  });

  it('import ignores a contentRevision carried in an exported entry', async () => {
    const res = await call('index_import', { mode: 'overwrite', entries: [
      { id: 'r3', title: 'T:r3', body: 'fresh', priority: 50, audience: 'all', requirement: 'optional', categories: ['general'], contentRevision: 42 },
    ] });
    expect((res.errors as unknown[]).length, JSON.stringify(res.errors)).toBe(0);
    expect(disk('r3').contentRevision).toBe(1);
  });
});
