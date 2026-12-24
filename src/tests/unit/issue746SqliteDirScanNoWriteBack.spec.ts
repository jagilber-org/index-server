/**
 * #746 (#683 follow-up): under the sqlite backend the DB is the only source of
 * truth, so index_repair's skipped-file pass and index_normalize's dir scan
 * must not write INDEX_SERVER_DIR (or cwd/devinstructions) JSON back over it.
 *
 *  - index_repair: a file left behind by a purged or archived entry is not
 *    re-created as active, and the result says the dir pass was skipped.
 *  - index_normalize: a stale file never overwrites the row; the DB rows are
 *    still normalized (the store pass).
 *  - JSON backend: the dir IS the catalog, so both scans keep working there.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import Ajv from 'ajv';
import { schemas } from '../../schemas/index.js';
import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import { getHandler } from '../../server/registry';
import { ensureLoaded, invalidate, _resetIndexContextProcessLatches } from '../../services/indexContext';
import { forceBootstrapConfirmForTests } from '../../services/bootstrapGating';
import { SqliteStore } from '../../services/storage/sqliteStore';
import { MIGRATED_AT_KEY } from '../../services/storage/jsonImportOnce';
import type { InstructionEntry } from '../../models/instruction';

const ENV_KEYS = ['INDEX_SERVER_DIR', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH', 'INDEX_SERVER_SQLITE_MIGRATE_ON_START', 'INDEX_SERVER_MUTATION'] as const;
let saved: Record<string, string | undefined> = {};
let root: string, dir: string, dbPath: string;

type Handler = (p?: unknown) => Promise<Record<string, unknown>>;
let repair: Handler, normalize: Handler;

function entry(id: string, body: string): InstructionEntry {
  const now = '2026-10-01T00:00:00.000Z';
  return { id, title: `T ${id}`, body, priority: 50, audience: 'all', requirement: 'recommended', categories: ['test'], contentType: 'instruction', sourceHash: '', schemaVersion: '4', version: '1.0.0', createdAt: now, updatedAt: now } as InstructionEntry;
}
/** A file the skipped-file pass has work for: it carries a key the schema doesn't know. */
const writeStale = (into: string, e: InstructionEntry) => fs.writeFileSync(path.join(into, `${e.id}.json`), JSON.stringify({ ...e, legacyJunk: true }));
const writeFile = (into: string, e: InstructionEntry) => fs.writeFileSync(path.join(into, `${e.id}.json`), JSON.stringify(e));

function seedDb(rows: InstructionEntry[], opts: { archive?: string[]; purge?: string[]; edit?: InstructionEntry[] } = {}): void {
  const s = new SqliteStore(dbPath);
  for (const r of rows) s.write(r);
  for (const r of opts.edit ?? []) s.write(r);
  for (const id of opts.archive ?? []) s.archive(id, { archivedAt: '2026-10-02T00:00:00.000Z', archiveReason: 'manual', archiveSource: 'archive' } as never);
  for (const id of opts.purge ?? []) s.remove(id);
  s.setMeta(MIGRATED_AT_KEY, '2026-10-01T00:00:00.000Z');
  s.close();
}
/** One id's stored rows (active and archived), byte for byte. */
function rowsOf(id: string): string {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return JSON.stringify([db.prepare('SELECT * FROM instructions WHERE id = ?').get(id), db.prepare('SELECT * FROM instructions_archive WHERE id = ?').get(id)]);
  } finally { db.close(); }
}
function activeRow(id: string): Record<string, unknown> | undefined {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return db.prepare('SELECT * FROM instructions WHERE id = ?').get(id) as Record<string, unknown> | undefined; } finally { db.close(); }
}

/** A server start: fresh process latches and handles, then the first load. */
function start(): void {
  _resetIndexContextProcessLatches();
  invalidate();
  ensureLoaded();
}

function useJsonBackend(): void {
  process.env.INDEX_SERVER_STORAGE_BACKEND = 'json';
  reloadRuntimeConfig();
  _resetIndexContextProcessLatches();
  invalidate();
}

beforeAll(async () => {
  process.env.INDEX_SERVER_MUTATION = '1';
  reloadRuntimeConfig();
  forceBootstrapConfirmForTests('issue746');
  await import('../../services/handlers/instructions.groom.js');
  repair = getHandler('index_repair') as Handler;
  normalize = getHandler('index_normalize') as Handler;
  if (!repair || !normalize) throw new Error('groom handlers not registered');
});

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue746-'));
  dir = path.join(root, 'catalog');
  fs.mkdirSync(dir);
  dbPath = path.join(root, 'index.db');
  Object.assign(process.env, {
    INDEX_SERVER_DIR: dir, INDEX_SERVER_STORAGE_BACKEND: 'sqlite', INDEX_SERVER_SQLITE_PATH: dbPath,
    INDEX_SERVER_SQLITE_MIGRATE_ON_START: '1', INDEX_SERVER_MUTATION: '1',
  });
  reloadRuntimeConfig();
  _resetIndexContextProcessLatches();
});

afterEach(() => {
  vi.restoreAllMocks();
  _resetIndexContextProcessLatches();
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  reloadRuntimeConfig();
  invalidate();
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows may hold the DB briefly */ }
});

describe('#746 index_repair under sqlite: the skipped-file pass never writes the dir back', () => {
  it('R1 a PURGED entry whose JSON file is still in the dir is not re-created', async () => {
    seedDb([entry('live', 'live body'), entry('gone', 'purged body')], { purge: ['gone'] });
    writeStale(dir, entry('gone', 'purged body'));
    start();
    const before = rowsOf('gone');

    const r = await repair({});

    expect(rowsOf('gone'), 'index_repair resurrected a purged entry from its JSON file').toBe(before);
    expect(r.skippedRepaired).toEqual([]);
    expect(String(r.skippedFileScan), 'the result must say the dir pass was skipped under sqlite').toMatch(/sqlite[\s\S]*index_import/);
  });

  it('R2 an ARCHIVED entry whose JSON file is still in the dir stays archived, not active', async () => {
    seedDb([entry('arch', 'archived body')], { archive: ['arch'] });
    writeStale(dir, entry('arch', 'archived body'));
    start();
    const before = rowsOf('arch');

    await repair({});

    expect(rowsOf('arch'), 'index_repair re-activated an archived entry from its JSON file').toBe(before);
  });

  it('R3 dryRun under sqlite proposes no skipped-file writes either', async () => {
    seedDb([entry('live', 'live body')]);
    writeStale(dir, entry('orphan', 'never in the DB'));
    start();

    const r = await repair({ dryRun: true });

    expect(r.wouldRepairSkippedIds).toEqual([]);
  });

  it('R4 the sqlite response still satisfies the index_repair output schema (additionalProperties: false)', async () => {
    seedDb([entry('live', 'live body')]);
    start();

    const r = await repair({});

    const validate = new Ajv({ strict: false }).compile(schemas['index_repair'] as object);
    expect(validate(r), JSON.stringify(validate.errors)).toBe(true);
    expect(r.skippedFileScan).toBeDefined();
  });
});

describe('#746 index_normalize under sqlite: the dir scan never overwrites a row', () => {
  it('N1 a row at rev 1 and a stale file at rev 1: the row keeps its body', async () => {
    seedDb([entry('a', 'current body in the DB')]);
    writeFile(dir, entry('a', 'STALE body from the dir'));
    start();

    await normalize({});

    expect(activeRow('a')?.body, 'index_normalize wrote the stale dir body over the DB row').toBe('current body in the DB');
  });

  it('N2 a row edited after import (rev 2) and its stale file (rev 1): the row keeps its body', async () => {
    seedDb([entry('b', 'imported body')], { edit: [entry('b', 'edited after import')] });
    writeFile(dir, entry('b', 'imported body'));
    start();

    await normalize({});

    expect(activeRow('b')?.body).toBe('edited after import');
  });

  it('N3 a PURGED entry whose file is still in the dir is not re-created', async () => {
    seedDb([entry('live', 'live body'), entry('gone', 'purged body')], { purge: ['gone'] });
    writeFile(dir, entry('gone', 'purged body'));
    start();
    const before = rowsOf('gone');

    await normalize({});

    expect(rowsOf('gone')).toBe(before);
  });

  it('N4 an ARCHIVED entry whose file is still in the dir stays archived', async () => {
    seedDb([entry('arch', 'archived body')], { archive: ['arch'] });
    writeFile(dir, entry('arch', 'archived body'));
    start();
    const before = rowsOf('arch');

    await normalize({});

    expect(rowsOf('arch')).toBe(before);
  });

  it('N5 a cwd/devinstructions file never overwrites the row, and the result says the scan was skipped', async () => {
    seedDb([entry('dev', 'current body in the DB')]);
    fs.mkdirSync(path.join(root, 'devinstructions'));
    writeFile(path.join(root, 'devinstructions'), entry('dev', 'STALE devinstructions body'));
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    start();

    const r = await normalize({});

    expect(activeRow('dev')?.body, 'index_normalize wrote a devinstructions file over the DB row').toBe('current body in the DB');
    expect(String(r.dirScan), 'the result must say the dir scan was skipped under sqlite').toMatch(/sqlite[\s\S]*index_import/);
  });

  it('N6 the DB rows are still normalized by the store pass, from the row, not the file', async () => {
    seedDb([entry('h', 'body needing a hash')]);
    writeFile(dir, entry('h', 'STALE file body'));
    start();

    const r = await normalize({});

    const row = activeRow('h')!;
    expect(row.body).toBe('body needing a hash');
    expect(String(row.source_hash), 'the store pass did not fix the row hash').toMatch(/^[0-9a-f]{64}$/);
    expect(r.updated).toContain('h');
  });
});

describe('#746 JSON backend: the dir is the catalog, both scans unchanged', () => {
  it('J1 index_repair still repairs an unloaded file in the dir (skipped-file pass, #207)', async () => {
    useJsonBackend();
    writeStale(dir, entry('legacy', 'legacy body'));

    const r = await repair({});

    expect(r.skippedFileScan).toBeUndefined();
    expect(r.skippedRepaired, JSON.stringify(r)).toContain('legacy');
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'legacy.json'), 'utf8')).legacyJunk).toBeUndefined();
  });

  it('J2 index_normalize still rewrites a file in the dir', async () => {
    useJsonBackend();
    writeFile(dir, entry('n', 'json body'));

    const r = await normalize({});

    expect(r.dirScan).toBeUndefined();
    expect(r.updated).toContain('n');
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'n.json'), 'utf8')).sourceHash).toMatch(/^[0-9a-f]{64}$/);
  });
});
