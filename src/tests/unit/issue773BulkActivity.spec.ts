/**
 * #773: bulk additions must reach the dashboard's activity flow.
 *
 * `activityTypeFromAudit` mapped `add` but ignored `import` and
 * `promote_from_repo`, so entries created through index_import or
 * promote_from_repo never produced an `added` event while later archives did,
 * making added-versus-archived comparisons misleading.
 *
 * Everything goes through the real tool handlers against a temp catalog, with
 * a temp activity store injected so rows can be read back. Each scenario
 * asserts exact per-id outcomes: successes counted once with their real
 * create/update outcome; skipped, rejected and dry-run entries not at all.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { SqliteActivityStore as StoreT, ActivityEvent } from '../../services/storage/sqliteActivityStore.js';

// Ids hidden from every reload while set, so a scenario can make index_import's
// post-write reload miss an entry it just wrote. Pass-through when empty.
const reload = vi.hoisted(() => ({ drop: new Set<string>() }));
vi.mock('../../services/indexContext.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/indexContext.js')>();
  return {
    ...actual,
    ensureLoadedAsync: async () => {
      const st = await actual.ensureLoadedAsync();
      if (!reload.drop.size) return st;
      return { ...st, byId: new Map([...st.byId].filter(([id]) => !reload.drop.has(id))) };
    },
  };
});

let root = '';
let n = 0;
let store: StoreT;
let invoke: (name: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;
let invalidate: () => void;
let setActivityStore: (s: StoreT | null) => void;
let resetActivityLog: () => void;
let StoreCtor: new (p: string) => StoreT;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue773-'));
  Object.assign(process.env, {
    INDEX_SERVER_DIR: path.join(root, 'catalog'),
    INDEX_SERVER_STATE_DIR: path.join(root, 'state'),
    INDEX_SERVER_SEMANTIC_ENABLED: '0',
    INDEX_SERVER_MUTATION: '1',
    INDEX_SERVER_STORAGE_BACKEND: 'json',
    INDEX_SERVER_SQLITE_VEC_ENABLED: '0',
    INDEX_SERVER_BOOTSTRAP_AUTOCONFIRM: '1',
  });
  fs.mkdirSync(path.join(root, 'catalog'), { recursive: true });
  const { reloadRuntimeConfig } = await import('../../config/runtimeConfig.js');
  reloadRuntimeConfig();
  const ctx = await import('../../services/indexContext.js');
  invalidate = ctx.invalidate;
  const activity = await import('../../services/activityLog.js');
  setActivityStore = activity.setActivityStore;
  resetActivityLog = activity.resetActivityLog;
  StoreCtor = (await import('../../services/storage/sqliteActivityStore.js')).SqliteActivityStore;
  // @ts-expect-error dynamic side-effect import registers every tool handler
  await import('../../services/toolHandlers');
  const { getHandler } = await import('../../server/registry.js');
  invoke = async (name, params) => {
    const raw = await getHandler(name)!(params) as { content?: Array<{ text: string }> } & Record<string, unknown>;
    const text = raw?.content?.[0]?.text;
    if (!text) return raw;
    const inner = JSON.parse(text) as Record<string, unknown>;
    return (inner.data as Record<string, unknown>) ?? inner;
  };
});

afterAll(() => {
  resetActivityLog();
  fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  fs.rmSync(path.join(root, 'catalog'), { recursive: true, force: true });
  fs.mkdirSync(path.join(root, 'catalog'), { recursive: true });
  invalidate();
  reload.drop.clear();
  useFreshStore();
});

/** Swap in an empty activity store so a scenario's setup writes are not counted. */
function useFreshStore(): void {
  resetActivityLog();
  store = new StoreCtor(path.join(root, `activity-${++n}.db`));
  setActivityStore(store);
}

const entry = (id: string, body = `Body of ${id}.`) => ({
  id, title: `Title ${id}`, body, priority: 50, audience: 'all', requirement: 'recommended', categories: ['issue773'],
});

function events(): ActivityEvent[] {
  return store.listActivity({ limit: 10_000 });
}

/** type -> sorted ids, so each id must appear exactly once per outcome. */
function byType(): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const e of events()) (out[e.type] ??= []).push(e.instructionId ?? '<null>');
  for (const k of Object.keys(out)) out[k].sort();
  return out;
}

async function importEntries(entries: unknown[], mode: 'skip' | 'overwrite' = 'skip'): Promise<Record<string, unknown>> {
  const r = await invoke('index_import', { entries, mode });
  invalidate();
  return r;
}

function repoWith(entries: Array<ReturnType<typeof entry>>): string {
  const repo = path.join(root, `repo-${++n}`, 'issue773-repo');
  fs.mkdirSync(path.join(repo, 'instructions'), { recursive: true });
  for (const e of entries) fs.writeFileSync(path.join(repo, 'instructions', `${e.id}.json`), JSON.stringify(e));
  return repo;
}

async function promote(repoPath: string, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const r = await invoke('promote_from_repo', { repoPath, scope: 'instructions', ...extra });
  invalidate();
  return r;
}

describe('#773 index_import records per-entry activity', () => {
  it('a 200-entry import yields exactly 200 added events and nothing else', async () => {
    const ids = Array.from({ length: 200 }, (_, i) => `issue773-bulk-${String(i).padStart(3, '0')}`);
    const r = await importEntries(ids.map(id => entry(id)));
    expect(r.imported).toBe(200);
    expect(byType()).toEqual({ added: [...ids].sort() });
  });

  it('a mixed batch records created ids as added and nothing for skipped or rejected ids', async () => {
    await importEntries([entry('issue773-existing')]);
    useFreshStore();

    const r = await importEntries([
      entry('issue773-existing', 'Changed body that skip mode must ignore.'),
      entry('issue773-new-a'),
      entry('issue773-new-b'),
      { id: 'issue773-invalid', title: 'missing required fields' },
    ], 'skip');
    expect(r).toMatchObject({ imported: 2, skipped: 1 });
    expect(byType()).toEqual({ added: ['issue773-new-a', 'issue773-new-b'] });
  });

  it('overwrite mode records existing ids as modified and new ids as added', async () => {
    await importEntries([entry('issue773-ow-existing')]);
    useFreshStore();

    const r = await importEntries([
      entry('issue773-ow-existing', 'Overwritten body.'),
      entry('issue773-ow-new'),
    ], 'overwrite');
    expect(r).toMatchObject({ imported: 1, overwritten: 1 });
    expect(byType()).toEqual({ added: ['issue773-ow-new'], modified: ['issue773-ow-existing'] });
  });

  it('an overwrite batch repeating a new id records it once, as added', async () => {
    const r = await importEntries([
      entry('issue773-dup-new'),
      entry('issue773-dup-new', 'Second copy of the same new id.'),
    ], 'overwrite');
    expect(r).toMatchObject({ imported: 1 });
    expect(byType()).toEqual({ added: ['issue773-dup-new'] });
  });

  it('a written id the post-import reload drops gets no activity, though the import counts include it', async () => {
    await importEntries([entry('issue773-rl-old-kept'), entry('issue773-rl-old-dropped')]);
    useFreshStore();

    reload.drop.add('issue773-rl-new-dropped').add('issue773-rl-old-dropped');
    const r = await importEntries([
      entry('issue773-rl-new-kept'),
      entry('issue773-rl-new-dropped'),
      entry('issue773-rl-old-kept', 'Overwritten body.'),
      entry('issue773-rl-old-dropped', 'Overwritten body.'),
    ], 'overwrite');
    // The counts are write outcomes, so they still include both dropped ids...
    expect(r).toMatchObject({ imported: 2, overwritten: 2, verified: false, verifiedCount: 2, verificationErrorCount: 2 });
    expect((r.errors as Array<{ id: string; error: string }>).map(e => `${e.id}:${e.error}`).sort()).toEqual([
      'issue773-rl-new-dropped:not-in-index-after-reload',
      'issue773-rl-old-dropped:not-in-index-after-reload',
    ]);
    // ...but activity records only what survived the reload.
    expect(byType()).toEqual({ added: ['issue773-rl-new-kept'], modified: ['issue773-rl-old-kept'] });
  });
});

describe('#773 promote_from_repo records per-entry activity', () => {
  it('new entries are added, a changed re-promote is modified, unchanged and dry-run promotes record nothing', async () => {
    const first = [entry('issue773-p-a'), entry('issue773-p-b'), entry('issue773-p-c')];
    const r1 = await promote(repoWith(first));
    expect((r1.promoted as string[]).length).toBe(3);
    expect(byType()).toEqual({ added: ['issue773-p-a', 'issue773-p-b', 'issue773-p-c'] });

    // Unchanged source: skipped, no new rows.
    await promote(repoWith(first));
    // Dry run of a change: nothing written, no new rows.
    const changed = [entry('issue773-p-a', 'A changed body for p-a.'), first[1], first[2]];
    await promote(repoWith(changed), { dryRun: true });
    expect(events()).toHaveLength(3);

    await promote(repoWith(changed));
    expect(byType()).toEqual({
      added: ['issue773-p-a', 'issue773-p-b', 'issue773-p-c'],
      modified: ['issue773-p-a'],
    });
  });
});
