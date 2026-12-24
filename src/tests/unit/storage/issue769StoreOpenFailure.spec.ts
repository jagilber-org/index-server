/**
 * #769 and #764: under the sqlite backend, a catalog DB that cannot be used
 * must never silently become "use the JSON files".
 *
 * Since #683 the JSON dir is not the source of truth under sqlite: it is
 * imported once, into an empty DB, and never again. getStoreForDir() used to
 * return null when the DB failed to open, and every caller treated null as
 * "use the JSON files":
 *  - writes (#769, p1): writeEntry wrote <id>.json, which no sqlite reader
 *    ever sees, so the write was lost while index_add reported success;
 *  - reads: served the JSON files, which can be stale by any number of writes;
 *  - read-only with no index.db (#764, probe S3): the same JSON fallback, with
 *    nothing at WARN or ERROR in the log.
 *
 * The rule now (storeHandles.ts): writes refuse with an actionable error and
 * touch nothing. Reads retry the open once, then serve the JSON files with a
 * WARN that names the DB, the JSON dir, that the data may be stale, and the fix.
 * The JSON backend is unchanged.
 *
 * Open failures are simulated two ways, both deterministic and fast: a DB file
 * that is not a database, and a DB path that is a directory.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { DatabaseSync } from 'node:sqlite';

const seen = vi.hoisted(() => ({ warns: [] as string[], stackedWarns: [] as string[], sqliteOpens: 0, closes: 0, failedOpenCloses: [] as number[] }));

vi.mock('../../../services/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../services/logger')>();
  return {
    ...actual,
    // WARNs are captured, not emitted: the rows assert on them, and these rows
    // deliberately drive other stores' stack-carrying WARNs (usage store, #683
    // import), which would only spend the CI log-hygiene budget (max-stack-warn).
    // logWarn always attaches a call-site stack; log('WARN', ...) without a detail does not.
    logWarn: (msg: string) => { seen.warns.push(msg); seen.stackedWarns.push(msg); },
    log: (...args: Parameters<typeof actual.log>) => {
      if (args[0] !== 'WARN') return actual.log(...args);
      seen.warns.push(args[1]);
      if (args[2]?.detail) seen.stackedWarns.push(args[1]);
    },
  };
});
vi.mock('../../../services/storage/factory', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../services/storage/factory')>();
  return {
    ...actual,
    // For a failed sqlite open, record how many DB handles it closed: only the store constructor runs in this window.
    createStore: (...args: Parameters<typeof actual.createStore>) => {
      if (args[0] !== 'sqlite') return actual.createStore(...args);
      seen.sqliteOpens++;
      const before = seen.closes;
      try { return actual.createStore(...args); } catch (err) { seen.failedOpenCloses.push(seen.closes - before); throw err; }
    },
  };
});

import { reloadRuntimeConfig, getRuntimeConfig } from '../../../config/runtimeConfig';
import {
  invalidate, ensureLoaded, writeEntry, writeEntryAsync, removeEntry, archiveEntry,
  restoreEntry, purgeEntry, updateArchivedEntry, getArchivedEntry,
} from '../../../services/indexContext';
import { closeStoreHandles, CatalogStoreUnavailableError } from '../../../services/storage/storeHandles';
import { SqliteStore } from '../../../services/storage/sqliteStore';
import { getHandler } from '../../../server/registry';
import { forceBootstrapConfirmForTests } from '../../../services/bootstrapGating';
import type { InstructionEntry } from '../../../models/instruction';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'issue769-'));
const INST_DIR = path.join(ROOT, 'instructions');
const ENV_KEYS = ['INDEX_SERVER_MUTATION', 'INDEX_SERVER_DIR', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH', 'INDEX_SERVER_USAGE_SNAPSHOT_PATH', 'INDEX_SERVER_AUTO_SPLIT_OVERSIZED'] as const;
const previousEnv: Record<string, string | undefined> = {};

function entry(id: string): InstructionEntry {
  const now = new Date().toISOString();
  return {
    id, title: `Title ${id}`, body: `Body ${id}`, priority: 50, categories: ['test'], primaryCategory: 'test',
    schemaVersion: '0.4.0', sourceHash: 'seed-hash', createdAt: now, updatedAt: now, version: '1.0.0',
  } as InstructionEntry;
}

function configure(backend: 'json' | 'sqlite', dbPath: string, mutation = true): void {
  process.env.INDEX_SERVER_STORAGE_BACKEND = backend;
  process.env.INDEX_SERVER_SQLITE_PATH = dbPath;
  process.env.INDEX_SERVER_MUTATION = mutation ? '1' : '0';
  reloadRuntimeConfig();
  closeStoreHandles();
  invalidate();
  seen.warns.length = 0;
  seen.stackedWarns.length = 0;
}

/**
 * Every file under the catalog dir (archive included) with its content hash.
 * No exclusions: _manifest.json and _skipped.json count too, because the read
 * fallback writing them was a bug in its own right (S6).
 */
function catalogFiles(dir = INST_DIR): Map<string, string> {
  const out = new Map<string, string>();
  for (const rel of fs.readdirSync(dir, { recursive: true }) as string[]) {
    const abs = path.join(dir, rel);
    if (fs.statSync(abs).isDirectory()) continue;
    out.set(rel, crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex'));
  }
  return out;
}

function changes(before: Map<string, string>, after: Map<string, string>): string[] {
  const out: string[] = [];
  for (const [k, v] of after) { if (!before.has(k)) out.push(`+ ${k}`); else if (before.get(k) !== v) out.push(`~ ${k}`); }
  for (const k of before.keys()) if (!after.has(k)) out.push(`- ${k}`);
  return out.sort();
}

/** What is at the DB path, plus any side files: enough to prove the DB is unchanged. */
function dbFootprint(p: string): string {
  const side = ['-wal', '-shm', '-journal'].filter(s => fs.existsSync(p + s));
  if (!fs.existsSync(p)) return `absent; side=${side.join(',')}`;
  if (fs.statSync(p).isDirectory()) return `dir[${fs.readdirSync(p).sort().join(',')}]; side=${side.join(',')}`;
  return `file:${crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')}; side=${side.join(',')}`;
}

/** A DB file that is not a database: SQLite refuses it with "file is not a database". */
function notADatabase(name: string): string {
  const p = path.join(ROOT, `${name}.db`);
  fs.writeFileSync(p, 'this is not an sqlite database\n'.repeat(256));
  return p;
}

/** A DB path that is a directory: SQLite refuses it with "unable to open database file". */
function directoryPath(name: string): string {
  const p = path.join(ROOT, `${name}-is-a-dir.db`);
  fs.mkdirSync(p, { recursive: true });
  return p;
}

const OPEN_FAILURES: Array<[string, (name: string) => string]> = [
  ['a DB file that is not a database', notADatabase],
  ['a DB path that is a directory', directoryPath],
];

async function indexAdd(id: string): Promise<Record<string, unknown>> {
  const handler = getHandler('index_add');
  if (!handler) throw new Error('index_add is not registered');
  return await handler({ entry: { id, title: `Add ${id}`, body: `Body ${id}` } }) as Record<string, unknown>;
}

beforeAll(async () => {
  for (const k of ENV_KEYS) previousEnv[k] = process.env[k];
  fs.mkdirSync(INST_DIR, { recursive: true });
  process.env.INDEX_SERVER_DIR = INST_DIR;
  process.env.INDEX_SERVER_USAGE_SNAPSHOT_PATH = path.join(ROOT, 'usage-snapshot.json');
  // Seed the JSON catalog through the JSON backend: one active, one archived entry.
  configure('json', path.join(ROOT, 'unused.db'));
  writeEntry(entry('seed-active'));
  writeEntry(entry('seed-archived'));
  archiveEntry('seed-archived');
  await import('../../../services/handlers.instructions.js');
  forceBootstrapConfirmForTests('issue769');
  const close = DatabaseSync.prototype.close;
  vi.spyOn(DatabaseSync.prototype, 'close').mockImplementation(function (this: DatabaseSync) { seen.closes++; return close.call(this); });
});

beforeEach(() => { seen.sqliteOpens = 0; });

afterAll(() => {
  vi.restoreAllMocks();
  closeStoreHandles();
  for (const k of ENV_KEYS) { if (previousEnv[k] === undefined) delete process.env[k]; else process.env[k] = previousEnv[k]; }
  reloadRuntimeConfig();
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ }
});

describe('#769 (a): sqlite backend, the catalog DB cannot be opened: writes refuse and touch nothing', () => {
  it('precondition: the JSON catalog is seeded with one active and one archived entry', () => {
    expect([...catalogFiles().keys()].map(k => k.replace(/\\/g, '/'))).toEqual(expect.arrayContaining(['.archive/seed-archived.json', 'seed-active.json']));
  });

  it('control: with a usable DB the same index_add succeeds and the row lands in the DB, so the refusal rows are not vacuous', async () => {
    const p = path.join(ROOT, 'good.db');
    configure('sqlite', p);
    const r = await indexAdd('issue769-control');
    expect(r.success, JSON.stringify(r)).not.toBe(false);
    closeStoreHandles();
    const s = new SqliteStore(p);
    try { expect(s.get('issue769-control')?.id).toBe('issue769-control'); } finally { s.close(); }
    expect(fs.existsSync(path.join(INST_DIR, 'issue769-control.json'))).toBe(false);
  });

  for (const [kind, make] of OPEN_FAILURES) {
    it(`${kind}: index_add returns an actionable error, writes no <id>.json, and leaves the DB unchanged`, async () => {
      const p = make(`add-${kind.replace(/\W+/g, '-')}`);
      configure('sqlite', p);
      const id = 'issue769-refused';
      const files = catalogFiles();
      const db = dbFootprint(p);

      const r = await indexAdd(id);

      expect(fs.existsSync(path.join(INST_DIR, `${id}.json`)), 'the write was diverted to the JSON files (#769)').toBe(false);
      expect(changes(files, catalogFiles()), 'the JSON catalog changed').toEqual([]);
      expect(dbFootprint(p), 'the DB changed').toBe(db);
      expect(r.success, `index_add did not fail: ${JSON.stringify(r)}`).toBe(false);
      expect(r.errorCode).toBe('catalog_store_unavailable');
      const message = String(r.message);
      expect(message).toContain(`catalog DB ${p} could not be opened`);
      expect(message).toMatch(/INDEX_SERVER_SQLITE_PATH/);
      expect(message, 'the error leaks the JSON dir').not.toContain(INST_DIR);
    });
  }

  it('every failed open closes its handle, so the refused DB file can be replaced at once', async () => {
    const p = notADatabase('handle-probe');
    configure('sqlite', p);
    seen.failedOpenCloses.length = 0;

    const r = await indexAdd('issue769-handle');

    expect(r.errorCode).toBe('catalog_store_unavailable');
    expect(seen.failedOpenCloses.length, 'precondition: the write tried both opens').toBeGreaterThanOrEqual(2);
    expect(seen.failedOpenCloses, 'handles closed per failed catalog open: a failed open left its handle to GC').toEqual(seen.failedOpenCloses.map(() => 1));
    // The operator's symptom on Windows: an open handle blocks replacing the file (EPERM/EBUSY).
    // Linux allows the unlink either way, so the close count above is the check that fails everywhere.
    expect(() => fs.rmSync(p)).not.toThrow();
  });

  it('every catalog mutation refuses the same way, and none of them falls back to the JSON files', async () => {
    const p = directoryPath('mutations');
    configure('sqlite', p);
    const archived = { ...entry('seed-archived'), archivedAt: new Date().toISOString() } as InstructionEntry;
    const calls: Array<[string, () => unknown]> = [
      ['writeEntry', () => writeEntry(entry('issue769-new'))],
      ['writeEntryAsync', () => writeEntryAsync(entry('issue769-new-async'))],
      ['removeEntry', () => removeEntry('seed-active')],
      ['archiveEntry', () => archiveEntry('seed-active')],
      ['restoreEntry', () => restoreEntry('seed-archived')],
      ['purgeEntry', () => purgeEntry('seed-archived')],
      ['updateArchivedEntry', () => updateArchivedEntry(archived)],
    ];
    for (const [name, call] of calls) {
      const files = catalogFiles();
      let error: unknown;
      try { await call(); } catch (e) { error = e; }
      expect(changes(files, catalogFiles()), `${name} changed the JSON catalog`).toEqual([]);
      expect(error, `${name} did not refuse`).toBeInstanceOf(CatalogStoreUnavailableError);
    }
    expect(dbFootprint(p)).toBe(`dir[]; side=`);
  });

  it('the JSON backend is unchanged: a write still lands in <id>.json', () => {
    configure('json', path.join(ROOT, 'unused.db'));
    writeEntry(entry('issue769-json'));
    expect(fs.existsSync(path.join(INST_DIR, 'issue769-json.json'))).toBe(true);
    removeEntry('issue769-json');
    expect(fs.existsSync(path.join(INST_DIR, 'issue769-json.json'))).toBe(false);
  });
});

describe('#769 (b): sqlite backend, the catalog DB cannot be opened: reads retry once, then serve the JSON files with a stale-data WARN', () => {
  for (const [kind, make] of OPEN_FAILURES) {
    it(`${kind}: the open is tried twice, the JSON catalog is served, and the WARN says why and how to fix it`, () => {
      const p = make(`read-${kind.replace(/\W+/g, '-')}`);
      configure('sqlite', p);
      const db = dbFootprint(p);

      const ids = ensureLoaded().list.map(e => e.id);

      expect(seen.sqliteOpens, 'the open was not retried exactly once').toBe(2);
      expect(ids).toEqual(['seed-active']);
      const warn = seen.warns.find(w => w.includes(`catalog DB ${p} could not be opened (tried twice)`));
      expect(warn, `no open-failure WARN; got: ${JSON.stringify(seen.warns)}`).toBeDefined();
      expect(warn).toContain(`using the JSON catalog files: ${INST_DIR}`);
      expect(seen.stackedWarns, 'the fallback WARN carries a stack; the log-hygiene gate budgets those').not.toContain(warn);
      expect(warn).toMatch(/may be stale/);
      expect(warn).toMatch(/INDEX_SERVER_SQLITE_PATH/);
      expect(dbFootprint(p), 'the read changed the DB').toBe(db);
    });
  }

  it('archive reads follow the same rule', () => {
    const p = notADatabase('archive-read');
    configure('sqlite', p);
    expect(getArchivedEntry('seed-archived')?.id).toBe('seed-archived');
    expect(seen.warns.some(w => w.includes(`catalog DB ${p} could not be opened`) && /may be stale/.test(w)), JSON.stringify(seen.warns)).toBe(true);
  });
});

describe('#764 (c): sqlite backend, INDEX_SERVER_MUTATION=0, no index.db (probe S3)', () => {
  it('the JSON catalog is served with a WARN naming the missing DB, the JSON dir and the fix; no DB is created', () => {
    const p = path.join(ROOT, 'missing', 'index.db');
    configure('sqlite', p, false);

    const ids = ensureLoaded().list.map(e => e.id);

    expect(ids).toEqual(['seed-active']);
    const warn = seen.warns.find(w => w.includes(`catalog DB ${p} does not exist; using the JSON catalog files: ${INST_DIR}`));
    expect(warn, `no S3 WARN; got: ${JSON.stringify(seen.warns)}`).toBeDefined();
    expect(warn).toMatch(/may be stale/);
    expect(warn).toContain('start once with INDEX_SERVER_MUTATION=1, or fix INDEX_SERVER_SQLITE_PATH');
    expect(seen.stackedWarns, 'the S3 WARN carries a stack; the log-hygiene gate budgets those').not.toContain(warn);
    expect(fs.existsSync(p), 'a read-only runtime created index.db').toBe(false);
    expect(seen.sqliteOpens, 'a read-only runtime tried to open a DB that does not exist').toBe(0);
  });

  it('a write under the same configuration refuses with the same hint instead of writing <id>.json', () => {
    const p = path.join(ROOT, 'missing', 'index.db');
    configure('sqlite', p, false);
    const files = catalogFiles();
    expect(() => writeEntry(entry('issue764-write'))).toThrow(/does not exist.*start once with INDEX_SERVER_MUTATION=1, or fix INDEX_SERVER_SQLITE_PATH/);
    expect(changes(files, catalogFiles())).toEqual([]);
  });
});

describe('S6: sqlite backend, MUTATION=1, the catalog DB cannot be opened: the JSON read fallback never writes the JSON dir', () => {
  /** Entries as an operator writes them by hand: the JSON loader normalizes these and, when it may write, rewrites them. */
  const RAW = [
    { id: 's6-alpha', title: 'Alpha retry policy', body: 'Retry failed HTTP calls with exponential backoff and jitter.', semanticSummary: 'Backoff with jitter.' },
    { id: 's6-beta', title: 'Beta cache invalidation', body: 'Invalidate a cached value when its source row changes.', semanticSummary: 'Generation-counter invalidation.' },
  ];
  function rawCatalog(name: string): string {
    const d = path.join(ROOT, name);
    fs.mkdirSync(d, { recursive: true });
    for (const e of RAW) fs.writeFileSync(path.join(d, `${e.id}.json`), JSON.stringify(e));
    return d;
  }
  /** Point INDEX_SERVER_DIR at `dir` for `fn`, then back at the shared catalog. */
  async function inCatalog<T>(dir: string, fn: () => Promise<T> | T): Promise<T> {
    process.env.INDEX_SERVER_DIR = dir;
    reloadRuntimeConfig();
    invalidate();
    try { return await fn(); } finally {
      process.env.INDEX_SERVER_DIR = INST_DIR;
      reloadRuntimeConfig();
      invalidate();
    }
  }

  it('control: the JSON backend\'s load still rewrites raw entries and writes _manifest.json, so the rows below can see a write', async () => {
    const d = rawCatalog('s6-control');
    configure('json', path.join(ROOT, 'unused.db'));
    const before = catalogFiles(d);
    await inCatalog(d, () => ensureLoaded());
    const changed = changes(before, catalogFiles(d));
    expect(changed, 'control: the JSON load wrote nothing, so the probe is vacuous').toEqual(expect.arrayContaining(['+ _manifest.json', '~ s6-alpha.json']));
  });

  for (const [kind, make] of OPEN_FAILURES) {
    it(`${kind}: ensureLoaded and a refused index_add leave INDEX_SERVER_DIR byte-identical`, async () => {
      const d = rawCatalog(`s6-${kind.replace(/\W+/g, '-')}`);
      const p = make(`s6-${kind.replace(/\W+/g, '-')}`);
      configure('sqlite', p);
      const before = catalogFiles(d);

      const { ids, add } = await inCatalog(d, async () => ({ ids: ensureLoaded().list.map(e => e.id).sort(), add: await indexAdd('s6-refused') }));

      expect(ids, 'the fallback did not serve the JSON catalog').toEqual(['s6-alpha', 's6-beta']);
      expect(add.errorCode).toBe('catalog_store_unavailable');
      expect(changes(before, catalogFiles(d)), 'the sqlite read fallback wrote into INDEX_SERVER_DIR (S6)').toEqual([]);
    });
  }

  // The fourth load-time write site: with INDEX_SERVER_AUTO_SPLIT_OVERSIZED=1 the
  // loader writes <id>-part-N.json files and renames the original to .archived.
  describe('with INDEX_SERVER_AUTO_SPLIT_OVERSIZED=1 and an oversized entry', () => {
    beforeAll(() => { process.env.INDEX_SERVER_AUTO_SPLIT_OVERSIZED = '1'; });
    afterAll(() => { delete process.env.INDEX_SERVER_AUTO_SPLIT_OVERSIZED; reloadRuntimeConfig(); });

    /** A raw catalog holding one entry with two sections, each as long as the body limit. */
    function oversizedCatalog(name: string): string {
      const d = path.join(ROOT, name);
      fs.mkdirSync(d, { recursive: true });
      const limit = getRuntimeConfig().index.bodyWarnLength;
      const body = `## A\n\n${'a'.repeat(limit)}\n\n## B\n\n${'b'.repeat(limit)}`;
      fs.writeFileSync(path.join(d, 's6-big.json'), JSON.stringify({ id: 's6-big', title: 'Big', body, semanticSummary: 'Oversized.' }));
      return d;
    }

    it('control: the JSON backend\'s load splits it on disk, so the row below can see a split', async () => {
      configure('json', path.join(ROOT, 'unused.db'));
      const d = oversizedCatalog('s6-split-control');
      const before = catalogFiles(d);
      await inCatalog(d, () => ensureLoaded());
      expect(changes(before, catalogFiles(d)), 'control: the JSON load did not split, so the probe is vacuous').toEqual(expect.arrayContaining(['+ s6-big.json.archived', '- s6-big.json']));
    });

    it('the sqlite read fallback does not split it: no part files, the catalog dir byte-identical', async () => {
      configure('sqlite', notADatabase('s6-split'));
      const d = oversizedCatalog('s6-split');
      const before = catalogFiles(d);

      const { ids, add } = await inCatalog(d, async () => ({ ids: ensureLoaded().list.map(e => e.id), add: await indexAdd('s6-split-refused') }));

      expect(changes(before, catalogFiles(d)), 'the sqlite read fallback auto-split into INDEX_SERVER_DIR (S6)').toEqual([]);
      expect(ids, 'the fallback did not serve the entry (truncated in memory, not split)').toEqual(['s6-big']);
      expect(add.errorCode).toBe('catalog_store_unavailable');
    });
  });
});
