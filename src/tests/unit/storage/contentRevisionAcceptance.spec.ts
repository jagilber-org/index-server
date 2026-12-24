/**
 * #682 / Epic #668 S1 acceptance rows (Tank), from specs/internal/design_668_revision_history.md
 * §5.1 and §14 S1, on both backends, through the store API only, so they hold
 * whatever the high-water record's storage is (metadata row or the dedicated
 * `instruction_revision_hwm` table).
 *
 * The invariant every row checks: a contentRevision number is never given to
 * two different contents of one id, and a token (expectedRevision) taken before
 * a deletion never matches afterwards. `Ledger` records every (revision, body)
 * pair the id ever had and fails on the first reuse.
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { JsonFileStore } from '../../../services/storage/jsonFileStore';
import { SqliteStore } from '../../../services/storage/sqliteStore';
import { PreconditionFailedError } from '../../../services/storage/contentRevision';
import { migrateJsonToSqlite, migrateSqliteToJson } from '../../../services/storage/migrationEngine';
import type { IInstructionStore } from '../../../services/storage/types';
import type { InstructionEntry } from '../../../models/instruction';
import { SCHEMA_VERSION } from '../../../versioning/schemaVersion';

const dirs: string[] = [];
const open: IInstructionStore[] = [];
afterEach(() => {
  for (const s of open.splice(0)) { try { s.close(); } catch { /* closed */ } }
  for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ } }
});

function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cas682-acc-'));
  dirs.push(d);
  return d;
}

const ARCHIVE_META = { archivedAt: '2026-11-01T00:00:00.000Z', archiveReason: 'manual', archiveSource: 'archive' } as const;

function entry(id: string, body: string, extra: Partial<InstructionEntry> = {}): InstructionEntry {
  const now = '2026-11-14T00:00:00.000Z';
  return {
    id, title: `T ${id}`, body, priority: 50, audience: 'all', requirement: 'optional',
    categories: ['general'], contentType: 'instruction', sourceHash: 'a'.repeat(64), schemaVersion: SCHEMA_VERSION,
    createdAt: now, updatedAt: now, version: '1.0.0', status: 'approved', owner: 'tester',
    ...extra,
  } as InstructionEntry;
}

/** Every (revision → body) an id has had. Fails on the first number given to a second content. */
class Ledger {
  private readonly seen = new Map<number, string>();
  note(rev: number | undefined, body: string | undefined, step: string): number {
    expect(rev, `${step}: no contentRevision`).toBeTypeOf('number');
    const prior = this.seen.get(rev as number);
    expect(prior === undefined || prior === body,
      `${step}: revision ${rev} reused — it already numbered ${JSON.stringify(prior)}, now ${JSON.stringify(body)} (ABA)`).toBe(true);
    this.seen.set(rev as number, body as string);
    return rev as number;
  }
  get max(): number { return Math.max(0, ...this.seen.keys()); }
}

interface Fixture { store: IInstructionStore; reopen: () => IInstructionStore; dir: string }
interface Backend {
  name: 'json' | 'sqlite';
  make: () => Fixture;
  /** A legacy catalog: active and archived copies of `id`, both migrated to revision 1 (§5.1). */
  legacyTwins: (id: string) => Fixture;
}

const BACKENDS: Backend[] = [
  {
    name: 'json',
    make: () => {
      const dir = tmpDir();
      const store = new JsonFileStore(dir); open.push(store);
      return { store, dir, reopen: () => { const s = new JsonFileStore(dir); open.push(s); return s; } };
    },
    legacyTwins: (id) => {
      const dir = tmpDir();
      fs.mkdirSync(path.join(dir, '.archive'));
      // Pre-S1 files carry no contentRevision; both read as 1.
      fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(entry(id, 'active twin', { schemaVersion: '9' })));
      fs.writeFileSync(path.join(dir, '.archive', `${id}.json`), JSON.stringify(entry(id, 'archived twin', { schemaVersion: '9', ...ARCHIVE_META })));
      const store = new JsonFileStore(dir); open.push(store);
      return { store, dir, reopen: () => { const s = new JsonFileStore(dir); open.push(s); return s; } };
    },
  },
  {
    name: 'sqlite',
    make: () => {
      const dir = tmpDir(); const dbPath = path.join(dir, 'index.db');
      const store = new SqliteStore(dbPath); open.push(store);
      return { store, dir, reopen: () => { const s = new SqliteStore(dbPath); open.push(s); return s; } };
    },
    legacyTwins: (id) => {
      const dir = tmpDir(); const dbPath = path.join(dir, 'index.db');
      const store = new SqliteStore(dbPath); open.push(store);
      store.write(entry(id, 'active twin'));
      // #775's migration-only insert: the archived twin keeps the revision it carries (1), as a legacy migration leaves it.
      store.insertArchived({ ...entry(id, 'archived twin'), ...ARCHIVE_META, contentRevision: 1 } as InstructionEntry);
      return { store, dir, reopen: () => { const s = new SqliteStore(dbPath); open.push(s); return s; } };
    },
  },
];

/** A write with a stale token must throw precondition_failed and change nothing. */
function expectStale(store: IInstructionStore, id: string, token: number, step: string): void {
  const before = store.get(id);
  let err: unknown;
  try { store.write(entry(id, `stale write with token ${token}`), { expectedRevision: token }); } catch (e) { err = e; }
  expect(err, `${step}: a pre-deletion token ${token} still matched (ABA)`).toBeInstanceOf(PreconditionFailedError);
  expect(store.get(id), `${step}: a refused write changed the record`).toEqual(before);
}

describe.each(BACKENDS)('#682 S1 acceptance (§14 S1) — $name backend', (backend) => {
  it('legacy twins load as revision 1 on both sides (precondition for the twin rows)', () => {
    const { store } = backend.legacyTwins('x');
    expect(store.get('x')?.contentRevision ?? 1).toBe(1);
    expect(store.getArchived('x')?.contentRevision ?? 1).toBe(1);
  });

  it('monotonic raise (Trinity R2): active 6 / archived 1, remove → purgeArchive → re-add is 7, and a stale token 6 fails after four patches', () => {
    const { store, reopen } = backend.legacyTwins('x');
    const ledger = new Ledger();
    ledger.note(1, 'active twin', 'legacy active');
    for (let i = 2; i <= 6; i++) ledger.note(store.write(entry('x', `active v${i}`)).contentRevision, `active v${i}`, `patch ${i}`);
    expect(store.get('x')?.contentRevision).toBe(6);

    store.remove('x');   // high-water 6
    store.purge('x');    // deletes archived revision 1: the record must be raised with MAX, never overwritten down to 1
    const s = reopen();
    const readd = ledger.note(s.write(entry('x', 'readded')).contentRevision, 'readded', 're-add');
    expect(readd, 'remove@6 → purgeArchive@1 → re-add did not continue at 7 (the high-water record went backwards)').toBe(7);
    for (let i = 1; i <= 4; i++) ledger.note(s.write(entry('x', `post v${i}`)).contentRevision, `post v${i}`, `post patch ${i}`);
    expect(s.get('x')?.contentRevision).toBe(11);
    expectStale(s, 'x', 6, 'stale token 6 after re-add + 4 patches');
  });

  it('legacy twins, remove, then restore in reject mode: not 1, and the old token 1 fails', () => {
    const { store } = backend.legacyTwins('x');
    store.remove('x');
    const restored = store.restore('x', 'reject');
    expect(restored.contentRevision, 'a restore of a legacy twin reused revision 1').toBeGreaterThan(1);
    expect(store.get('x')?.contentRevision).toBe(restored.contentRevision);
    expectStale(store, 'x', 1, 'token 1 from the removed active twin');
  });

  it('archive at 3, re-add, patch twice, restore-overwrite: 3 is never given to new content and no number repeats', () => {
    const { store } = backend.make();
    const ledger = new Ledger();
    for (let i = 1; i <= 3; i++) ledger.note(store.write(entry('x', `v${i}`)).contentRevision, `v${i}`, `write ${i}`);
    store.archive('x', ARCHIVE_META);
    ledger.note(store.write(entry('x', 're-added')).contentRevision, 're-added', 're-add');
    ledger.note(store.write(entry('x', 're-added p1')).contentRevision, 're-added p1', 'patch 1');
    ledger.note(store.write(entry('x', 're-added p2')).contentRevision, 're-added p2', 'patch 2');
    const top = ledger.max;
    const restored = store.restore('x', 'overwrite');
    expect(restored.contentRevision, 'restore-overwrite did not move past every number the id had').toBe(top + 1);
    ledger.note(restored.contentRevision, restored.body, 'restore-overwrite');
    expectStale(store, 'x', 3, 'token 3 from before the archive');
    store.remove('x');
    ledger.note(store.write(entry('x', 'after remove')).contentRevision, 'after remove', 're-add after remove');
  });

  it('purge (archive) then re-add never reuses a number, and every pre-purge token fails', () => {
    const { store } = backend.make();
    const ledger = new Ledger();
    for (let i = 1; i <= 3; i++) ledger.note(store.write(entry('x', `v${i}`)).contentRevision, `v${i}`, `write ${i}`);
    store.archive('x', ARCHIVE_META);
    store.purge('x');
    ledger.note(store.write(entry('x', 'after purge')).contentRevision, 'after purge', 're-add after purge');
    for (const t of [1, 2, 3]) expectStale(store, 'x', t, `pre-purge token ${t}`);
  });

  it('remove (active) then re-add never reuses a number, and every pre-remove token fails', () => {
    const { store, reopen } = backend.make();
    const ledger = new Ledger();
    for (let i = 1; i <= 3; i++) ledger.note(store.write(entry('x', `v${i}`)).contentRevision, `v${i}`, `write ${i}`);
    store.remove('x');
    const s = reopen();
    ledger.note(s.write(entry('x', 'after remove')).contentRevision, 'after remove', 're-add');
    ledger.note(s.write(entry('x', 'after remove p1')).contentRevision, 'after remove p1', 'patch 1');
    for (const t of [1, 2, 3]) expectStale(s, 'x', t, `pre-remove token ${t}`);
  });

  it('an archived edit with an active twin never reuses a number (either side)', () => {
    const { store } = backend.legacyTwins('x');
    const ledger = new Ledger();
    ledger.note(1, 'active twin', 'legacy active');
    ledger.note(store.write(entry('x', 'active v2')).contentRevision, 'active v2', 'active patch');
    const archived = store.getArchived('x') as InstructionEntry;
    const edited = store.updateArchived({ ...archived, body: 'archived edited' });
    ledger.note(edited.contentRevision, 'archived edited', 'archived edit (§5.1: 1 + high-water)');
    ledger.note(store.write(entry('x', 'active v3')).contentRevision, 'active v3', 'active patch after the archived edit');
  });

  it('index_restore in reject mode renumbers (§5.1: every transition into current is 1 + high-water)', () => {
    const { store } = backend.make();
    store.write(entry('x', 'v1')); store.write(entry('x', 'v2'));
    store.archive('x', ARCHIVE_META);
    expect(store.restore('x', 'reject').contentRevision, 'reject-mode restore kept the archived number').toBe(3);
  });
});

describe('#682 the high-water record survives a JSON ↔ SQLite migration (§14 S1)', () => {
  it('JSON → SQLite: an id removed at 3 is re-added at 4 in the migrated DB', () => {
    const jsonDir = tmpDir();
    const json = new JsonFileStore(jsonDir); open.push(json);
    for (let i = 1; i <= 3; i++) json.write(entry('x', `v${i}`));
    json.remove('x');
    json.write(entry('keep', 'keep'));
    const dbPath = path.join(tmpDir(), 'index.db');
    const res = migrateJsonToSqlite(jsonDir, dbPath, { usageSnapshotPath: null });
    expect(res.errors).toEqual([]);
    const sq = new SqliteStore(dbPath); open.push(sq);
    expect(sq.write(entry('x', 're-added after migration')).contentRevision, 'the migration dropped the high-water record: a removed id restarted at 1').toBe(4);
  });

  it('SQLite → JSON: an id removed at 3 is re-added at 4 in the exported catalog', () => {
    const dbPath = path.join(tmpDir(), 'index.db');
    const sq = new SqliteStore(dbPath); open.push(sq);
    for (let i = 1; i <= 3; i++) sq.write(entry('x', `v${i}`));
    sq.remove('x');
    sq.write(entry('keep', 'keep'));
    sq.close();
    const jsonDir = tmpDir();
    const res = migrateSqliteToJson(dbPath, jsonDir, { usageSnapshotPath: null });
    expect(res.errors).toEqual([]);
    const json = new JsonFileStore(jsonDir); open.push(json);
    expect(json.write(entry('x', 're-added after export')).contentRevision, 'the export dropped the high-water record: a removed id restarted at 1').toBe(4);
  });
});

describe('#682 SQLite high-water record is the typed instruction_revision_hwm table, raised with MAX (§5.1, §7)', () => {
  it('remove@6 → purgeArchive@1 leaves max_revision 6 as an INTEGER, and no metadata-row mark exists', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const { store, reopen } = BACKENDS[1].legacyTwins('x');
    for (let i = 2; i <= 6; i++) store.write(entry('x', `active v${i}`));
    store.remove('x');
    store.purge('x');
    reopen().close();
    const dbPath = path.join(dirs[dirs.length - 1], 'index.db');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'instruction_revision_hwm'").get();
      expect(table, 'schema v4 has no instruction_revision_hwm table (§7 ruling at 9aa7bae)').toBeDefined();
      const row = db.prepare("SELECT max_revision AS m, typeof(max_revision) AS t FROM instruction_revision_hwm WHERE instruction_id = 'x'").get() as { m: number; t: string } | undefined;
      expect(row, 'remove did not write the high-water record').toEqual({ m: 6, t: 'integer' });
      const meta = db.prepare("SELECT key FROM metadata WHERE key LIKE 'revision%hwm%'").all();
      expect(meta, 'the superseded metadata-row high-water mark is still written').toEqual([]);
    } finally { db.close(); }
  });
});

describe('#682 loader auto-split raises the high-water record for the original (§5.1)', () => {
  const KEYS = ['INDEX_SERVER_AUTO_SPLIT_OVERSIZED', 'INDEX_SERVER_MUTATION', 'INDEX_SERVER_BODY_WARN_LENGTH'] as const;
  let saved: Record<string, string | undefined> = {};
  afterEach(async () => {
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    const { reloadRuntimeConfig } = await import('../../../config/runtimeConfig.js');
    reloadRuntimeConfig();
  });

  it('an oversized entry at revision 3, split by a writing load, then re-added under its id: 4, not 1', async () => {
    saved = Object.fromEntries(KEYS.map(k => [k, process.env[k]]));
    process.env.INDEX_SERVER_AUTO_SPLIT_OVERSIZED = '1';
    process.env.INDEX_SERVER_MUTATION = '1';
    const { reloadRuntimeConfig, getRuntimeConfig } = await import('../../../config/runtimeConfig.js');
    reloadRuntimeConfig();
    const { IndexLoader } = await import('../../../services/indexLoader.js');
    const dir = tmpDir();
    const store = new JsonFileStore(dir); open.push(store);
    for (let i = 1; i <= 3; i++) store.write(entry('big', `small v${i}`));
    const max = getRuntimeConfig().index.bodyWarnLength;
    const bigBody = Array.from({ length: Math.ceil((max * 2.5) / 60) }, (_, i) => `Paragraph ${i}: ${'x'.repeat(40)}.\n\n`).join('');
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'big.json'), 'utf8')) as InstructionEntry;
    expect(onDisk.contentRevision).toBe(3);
    fs.writeFileSync(path.join(dir, 'big.json'), JSON.stringify({ ...onDisk, body: bigBody }, null, 2));
    new IndexLoader(dir).load();
    expect(fs.existsSync(path.join(dir, 'big.json')), 'precondition: the writing load did not auto-split the original').toBe(false);
    const s = new JsonFileStore(dir); open.push(s);
    expect(s.write(entry('big', 'small again')).contentRevision, 'auto-split deleted the original without raising its high-water record').toBe(4);
  });
});

/**
 * §5.1: the high-water record is raised "in the same lock or transaction" as
 * the deletion. On SQLite a write from another connection that lands between
 * the raise and the DELETE would otherwise be deleted at a number above the
 * recorded mark, and the next re-add would reuse that number. The DELETE's
 * prepare is hooked to make exactly that interleaving happen. Under one
 * BEGIN IMMEDIATE the interleaved write is refused (SQLITE_BUSY), which is
 * also correct: the row asserts only that no number is reused.
 */
describe('#682 SQLite remove/purge raise the high-water record and delete in one transaction (§5.1)', () => {
  type Db = { prepare: (sql: string) => unknown };

  function interleave(store: IInstructionStore, table: 'instructions' | 'instructions_archive', inject: () => void): { fired: () => boolean } {
    const db = (store as unknown as { db: Db }).db;
    const real = db.prepare.bind(db);
    let fired = false;
    const re = new RegExp(`^\\s*DELETE\\s+FROM\\s+${table}\\b`, 'i');
    db.prepare = (sql: string) => {
      if (!fired && re.test(sql)) { fired = true; try { inject(); } catch { /* refused under the remover's transaction: correct */ } }
      return real(sql);
    };
    return { fired: () => fired };
  }

  function second(dbPath: string): SqliteStore {
    const s = new SqliteStore(dbPath); open.push(s);
    (s as unknown as { db: { exec: (q: string) => void } }).db.exec('PRAGMA busy_timeout = 50');
    return s;
  }

  it('remove: a write interleaved before the DELETE cannot hand its number to the re-add', () => {
    const dir = tmpDir(); const dbPath = path.join(dir, 'index.db');
    const store = new SqliteStore(dbPath); open.push(store);
    const ledger = new Ledger();
    for (let i = 1; i <= 3; i++) ledger.note(store.write(entry('x', `v${i}`)).contentRevision, `v${i}`, `write ${i}`);
    const other = second(dbPath);
    const hook = interleave(store, 'instructions', () => {
      ledger.note(other.write(entry('x', 'interleaved')).contentRevision, 'interleaved', 'write interleaved before the DELETE');
    });
    store.remove('x');
    expect(hook.fired(), 'precondition: remove() issued no DELETE FROM instructions').toBe(true);
    ledger.note(new SqliteStore(dbPath).write(entry('x', 're-added')).contentRevision, 're-added', 're-add after remove');
  });

  it('purge: an archived edit interleaved before the DELETE cannot hand its number to the re-add', () => {
    const dir = tmpDir(); const dbPath = path.join(dir, 'index.db');
    const store = new SqliteStore(dbPath); open.push(store);
    const ledger = new Ledger();
    for (let i = 1; i <= 3; i++) ledger.note(store.write(entry('x', `v${i}`)).contentRevision, `v${i}`, `write ${i}`);
    store.archive('x', ARCHIVE_META);
    const other = second(dbPath);
    const hook = interleave(store, 'instructions_archive', () => {
      const a = other.getArchived('x') as InstructionEntry;
      ledger.note(other.updateArchived({ ...a, body: 'archived, edited mid-purge' }).contentRevision, 'archived, edited mid-purge', 'archived edit interleaved before the DELETE');
    });
    store.purge('x');
    expect(hook.fired(), 'precondition: purge() issued no DELETE FROM instructions_archive').toBe(true);
    ledger.note(new SqliteStore(dbPath).write(entry('x', 're-added')).contentRevision, 're-added', 're-add after purge');
  });
});
