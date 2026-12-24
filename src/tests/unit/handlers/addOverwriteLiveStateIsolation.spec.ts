/**
 * Follow-up of a finding on #833 (same defect class as its H8: nested arrays
 * shared with the live index). index_add with overwrite built its record from a
 * shallow copy of the LIVE in-memory entry, so `base.changeLog.push(...)` and
 * `(existing.categories || []).sort()` edited the live entry itself. When the
 * add then failed, the live entry kept a changeLog row for a version that was
 * never written, until the next reload, and any later write carried it to disk.
 *
 * Failure rows force the add to fail AFTER the record is built, then read the
 * entry back in the same process with no reload (the same live object, asserted
 * by identity) and require every field, nested ones included, to be unchanged:
 *
 *  F1  revision_conflict at write time (the store's history already holds the
 *      displaced revision, Epic #668 S11). revisionConflictFromError keeps the
 *      in-memory index by design ("nothing was written"), so the live entry is
 *      what the next read serves. Injected at writeEntryAsync: the condition
 *      needs a history store in a state no handler produces on purpose.
 *  F2  a validation failure after the record is built (a self-referencing link).
 *  F3  an injected store write error (writeEntryAsync throws).
 *  F4  categories: a failed add does not reorder the live categories array.
 *      Synthetic precondition: the loader always stores categories sorted, so
 *      the live array is put out of order by hand to make the in-place sort
 *      observable.
 *
 * Success-path rows (the entry is written exactly once, with no duplicate or
 * stale changeLog row):
 *
 *  S1  one successful overwrite: one new changeLog row and one captured
 *      revision. Guard: green on main.
 *  S2  a failed add, then a successful index_patch body edit: exactly one row
 *      for the bumped version (main persists two).
 *  S3  a failed add, then a successful retry: the retry's own changeLog row is
 *      written, not the failed attempt's.
 *  S4  a failed add, then a successful governanceUpdate with no bump: the
 *      persisted changeLog is the seed (main persists the phantom row).
 *
 *  C1  CAS precondition_failed at write time (another "process" wrote the entry
 *      behind this process's index). Guard, green on main: revisionFailureFromError
 *      drops the in-memory index, so the reloaded entry is the store's and no
 *      phantom row survives this failure.
 *
 * N1  evidence for the validity table: index_patch and index_governanceUpdate
 *     build their records copy-on-write, so a failed write leaves the live
 *     entry unchanged. Green on main.
 *
 * Real handlers against a real on-disk catalog (TS-10), JSON backend.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { getHandler } from '../../../server/registry.js';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig.js';
import { forceBootstrapConfirmForTests } from '../../../services/bootstrapGating.js';
import { computeBodyIntegrityHash } from '../../../services/bodyHash.js';
import { JsonFileStore } from '../../../services/storage/jsonFileStore.js';
import { JsonRevisionStore } from '../../../services/storage/jsonRevisionStore.js';
import { RevisionConflictError } from '../../../services/storage/revisionRecord.js';
import type { InstructionEntry } from '../../../models/instruction.js';

const inject = vi.hoisted(() => ({ writeError: null as Error | null }));

// The F1/F3/N1 seam: every write passes through to the real store unless an error is armed.
vi.mock('../../../services/indexContext.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../services/indexContext.js')>();
  return {
    ...actual,
    writeEntry: (...args: Parameters<typeof actual.writeEntry>) => {
      if (inject.writeError) throw inject.writeError;
      return actual.writeEntry(...args);
    },
    writeEntryAsync: (...args: Parameters<typeof actual.writeEntryAsync>) => {
      if (inject.writeError) return Promise.reject(inject.writeError);
      return actual.writeEntryAsync(...args);
    },
  };
});

const ROOT = path.join(process.cwd(), 'tmp', 'add-overwrite-live-state');
const DIR = path.join(ROOT, 'catalog');

type Rec = Record<string, unknown>;
type LogLine = { version: string; changedAt?: string; summary?: string };

const SEED_LOG: LogLine[] = [{ version: '1.2.3', changedAt: '2026-01-01T00:00:00.000Z', summary: 'seed' }];
const BODY = 'Line one of the runbook.\nLine two of the runbook.';
const NEW_BODY = 'Line one of the runbook.\nLine two, rewritten.';

function seed(id: string, extra: Rec = {}): void {
  const e = {
    id,
    title: `T:${id}`,
    body: BODY,
    priority: 50,
    audience: 'all',
    requirement: 'optional',
    categories: ['alpha', 'beta'],
    primaryCategory: 'alpha',
    schemaVersion: '7',
    version: '1.2.3',
    changeLog: SEED_LOG,
    contentType: 'instruction',
    owner: 'tester',
    extensions: { team: { name: 'ops', tags: ['a', 'b'] } },
    sourceHash: computeBodyIntegrityHash(BODY),
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  };
  fs.writeFileSync(path.join(DIR, `${id}.json`), JSON.stringify(e, null, 2));
}

const disk = (id: string): Rec => JSON.parse(fs.readFileSync(path.join(DIR, `${id}.json`), 'utf8')) as Rec;
const revisions = (id: string): number => new JsonRevisionStore(DIR).list(id).items.length;

async function refresh(): Promise<void> {
  const { invalidate, ensureLoaded, touchIndexVersion } = await import('../../../services/indexContext.js');
  // As in expectedRevision.spec.ts: create the version signal so a write made
  // "behind the index" (F1) is not noticed by the next read.
  touchIndexVersion();
  invalidate();
  ensureLoaded();
}

/** The live in-memory entry, read WITHOUT invalidating (no reload). */
async function live(id: string): Promise<InstructionEntry> {
  const { ensureLoaded } = await import('../../../services/indexContext.js');
  const e = ensureLoaded().byId.get(id);
  if (!e) throw new Error(`${id} is not in the loaded index`);
  return e;
}

/** Calls a handler and unwraps the MCP content envelope when one is returned. */
async function call(tool: string, params: Rec): Promise<Rec> {
  const h = getHandler(tool);
  if (!h) throw new Error(`${tool} handler is not registered`);
  const raw = await h(params) as { content?: Array<{ text: string }> } & Rec;
  const text = raw?.content?.[0]?.text;
  if (!text) return raw;
  const inner = JSON.parse(text) as Rec;
  return (inner.data as Rec) ?? inner;
}

/** Another "process" edits the entry behind this process's in-memory index. */
function writeBehindTheIndex(id: string, patch: Partial<InstructionEntry>): void {
  const other = new JsonFileStore(DIR);
  const cur = other.get(id)!;
  other.write({ ...cur, ...patch, updatedAt: new Date().toISOString() } as InstructionEntry);
  other.close();
}

/** A body-changing overwrite with no version: the handler auto-bumps to 1.2.4 and appends a changeLog row. */
const bodyOverwrite = (id: string, extra: Rec = {}) =>
  call('index_add', { entry: { id, title: `T:${id}`, body: NEW_BODY, categories: ['alpha', 'beta'], ...extra }, overwrite: true, lax: true });

/** F2's failure: the record is built (changeLog row appended), then the self-link is refused. */
const failingOverwrite = (id: string) => bodyOverwrite(id, { links: [{ target: id, rel: 'related' }] });

/**
 * Runs `act`, which must fail, and asserts the live entry is the same object as
 * before (no reload happened, so the check cannot pass vacuously) and that every
 * field of it, nested ones included, is unchanged.
 */
async function expectLiveUnchanged(id: string, act: () => Promise<Rec>, wantError: string, wantCode?: string): Promise<void> {
  const before = await live(id);
  const snapshot = structuredClone(before);
  expect(snapshot.changeLog, 'precondition: the live changeLog is the seed').toEqual(SEED_LOG);

  const r = await act();

  expect(r.error, `the write must fail: ${JSON.stringify(r)}`).toBe(wantError);
  if (wantCode) expect(r.errorCode, JSON.stringify(r)).toBe(wantCode);
  const after = await live(id);
  expect(after, 'no reload happened: the same live object is read back').toBe(before);
  expect(structuredClone(after).changeLog, 'live changeLog after the failed add').toEqual(snapshot.changeLog);
  expect(structuredClone(after).categories, 'live categories after the failed add').toEqual(snapshot.categories);
  expect(structuredClone(after), 'every live field after the failed add').toEqual(snapshot);
}

/** The persisted changeLog rows after the seed, without changedAt. */
const tail = (rec: Rec): Array<{ version: string; summary?: string }> =>
  (rec.changeLog as LogLine[]).slice(SEED_LOG.length).map(l => ({ version: l.version, summary: l.summary }));

describe('#833 follow-up: a failed index_add overwrite leaves the live entry untouched', () => {
  beforeAll(async () => {
    process.env.INDEX_SERVER_MUTATION = '1';
    process.env.INDEX_SERVER_DIR = DIR;
    reloadRuntimeConfig();
    fs.rmSync(ROOT, { recursive: true, force: true });
    fs.mkdirSync(DIR, { recursive: true });
    await import('../../../services/handlers.instructions.js');
    await import('../../../services/instructions.dispatcher.js');
    forceBootstrapConfirmForTests('add-overwrite-live-state');
  });

  afterAll(() => {
    fs.rmSync(ROOT, { recursive: true, force: true });
  });

  beforeEach(async () => {
    inject.writeError = null;
    fs.rmSync(DIR, { recursive: true, force: true });
    fs.mkdirSync(DIR, { recursive: true });
    seed('e1');
    await refresh();
  });

  // ── failure paths ───────────────────────────────────────────────────
  it('F1: revision_conflict at write time leaves the live entry unchanged', async () => {
    inject.writeError = new RevisionConflictError('e1', 1, 2, 'different');
    try {
      await expectLiveUnchanged('e1', () => bodyOverwrite('e1'), 'write_failed', 'revision_conflict');
    } finally {
      inject.writeError = null;
    }
    expect(disk('e1').changeLog, 'nothing reached the disk').toEqual(SEED_LOG);
  });

  it('F2: a validation failure after the record is built (self link) leaves the live entry unchanged', async () => {
    await expectLiveUnchanged('e1', () => failingOverwrite('e1'), 'invalid_links');
    expect(disk('e1').changeLog, 'nothing reached the disk').toEqual(SEED_LOG);
  });

  it('F3: an injected store write error leaves the live entry unchanged', async () => {
    inject.writeError = new Error('EIO: injected store write failure');
    try {
      await expectLiveUnchanged('e1', () => bodyOverwrite('e1'), 'write_failed');
    } finally {
      inject.writeError = null;
    }
    expect(disk('e1').changeLog, 'nothing reached the disk').toEqual(SEED_LOG);
  });

  it('F4: a failed add does not reorder the live categories array (synthetic out-of-order precondition)', async () => {
    const e = await live('e1');
    e.categories = ['beta', 'alpha'];
    await expectLiveUnchanged('e1', () => failingOverwrite('e1'), 'invalid_links');
    expect((await live('e1')).categories).toEqual(['beta', 'alpha']);
  });

  // ── success paths ───────────────────────────────────────────────────
  it('S1: a successful overwrite is written once, with one new changeLog row (guard)', async () => {
    const revs = revisions('e1');
    const r = await bodyOverwrite('e1');
    expect(r.success, JSON.stringify(r)).toBe(true);
    expect(revisions('e1'), 'exactly one write captured').toBe(revs + 1);
    const d = disk('e1');
    expect(d.version).toBe('1.2.4');
    expect((d.changeLog as LogLine[]).slice(0, 1)).toEqual(SEED_LOG);
    expect(tail(d)).toEqual([{ version: '1.2.4', summary: 'auto bump (body change)' }]);
    expect(tail(structuredClone(await live('e1')) as unknown as Rec), 'served, no reload').toEqual(tail(d));
  });

  it('S2: a failed add, then a successful index_patch body edit, persists exactly one row for the bump', async () => {
    expect((await failingOverwrite('e1')).error).toBe('invalid_links');
    const r = await call('index_patch', { id: 'e1', op: 'append', text: '\nLine three.' });
    expect(r.changed, JSON.stringify(r)).toBe(true);
    const d = disk('e1');
    expect(d.version).toBe('1.2.4');
    expect(tail(d).map(l => l.version), 'exactly one changeLog row for 1.2.4').toEqual(['1.2.4']);
  });

  it('S3: a failed add, then a successful retry, writes the retry\'s own changeLog row once', async () => {
    expect((await failingOverwrite('e1')).error).toBe('invalid_links');
    const revs = revisions('e1');
    const r = await bodyOverwrite('e1', { version: '1.2.4' });
    expect(r.success, JSON.stringify(r)).toBe(true);
    expect(revisions('e1'), 'exactly one write captured').toBe(revs + 1);
    expect(tail(disk('e1'))).toEqual([{ version: '1.2.4', summary: 'body update' }]);
  });

  it('S4: a failed add, then a successful governanceUpdate with no bump, persists the seed changeLog', async () => {
    expect((await failingOverwrite('e1')).error).toBe('invalid_links');
    const r = await call('index_governanceUpdate', { id: 'e1', owner: 'new-owner' });
    expect(r.changed, JSON.stringify(r)).toBe(true);
    const d = disk('e1');
    expect(d.version).toBe('1.2.3');
    expect(d.changeLog, 'no row for a version that was never written').toEqual(SEED_LOG);
  });

  it('C1: CAS precondition_failed drops the index, so no phantom row survives (guard)', async () => {
    writeBehindTheIndex('e1', { owner: 'other-process' });
    const before = await live('e1');
    const r = await bodyOverwrite('e1');
    expect(r.error, JSON.stringify(r)).toBe('precondition_failed');
    const after = await live('e1');
    expect(after, 'the in-memory index was dropped and reloaded').not.toBe(before);
    expect(after.owner, 'the other process\'s write is served').toBe('other-process');
    expect(structuredClone(after.changeLog)).toEqual(SEED_LOG);
    expect(disk('e1').changeLog).toEqual(SEED_LOG);
  });

  // ── evidence: the other write handlers are copy-on-write ───────────────
  describe('N1: other write handlers leave the live entry unchanged when the write fails (green on main)', () => {
    it.each([
      ['index_patch body op', 'index_patch', { id: 'e1', op: 'append', text: '\nLine three.' }],
      ['index_patch op:metadata with bump', 'index_patch', { id: 'e1', op: 'metadata', title: 'renamed', categories: ['gamma'], bump: 'minor' }],
      ['index_governanceUpdate with bump', 'index_governanceUpdate', { id: 'e1', owner: 'new-owner', categories: ['gamma'], bump: 'minor' }],
    ])('%s', async (_label, tool, params) => {
      inject.writeError = new Error('EIO: injected store write failure');
      try {
        await expectLiveUnchanged('e1', () => call(tool, params as Rec), 'write-failed');
      } finally {
        inject.writeError = null;
      }
    });
  });
});
