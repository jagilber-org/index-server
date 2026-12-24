/**
 * #867 storage round 4, review R4-2: a damaged (or newer) database of the
 * catalog's own.
 *
 * The storage decision's warning said reads fall back to the JSON files, but
 * the preparation refused every call for ever with "Preparing the catalog
 * failed (Error: file is not a database\n at assertSchemaNotNewer (<install
 * path>...". Now the two agree: while the JSON folder holds the entries, the
 * catalog is served read-only from it, writes are refused, and health_check
 * is degraded with one sentence that says what to do. With nothing in the
 * folder the preparation fails with that sentence, never a stack. No
 * preparation error that reaches a client carries a stack or a local path
 * outside the catalog's own.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig';
import { ensureLoaded, invalidate, _resetIndexContextProcessLatches } from '../../../services/indexContext';
import { getStoreForWrite } from '../../../services/storage/storeHandles';
import { preUpgradeInputs, readPreparedMarker, PRE_UPGRADE_PREFIX } from '../../../services/storage/preUpgradeSnapshot';
import {
  armCatalogPreparation, startCatalogPreparation, waitForCatalogReady, catalogReadiness, describeReadiness, catalogPreparingRpcError,
  clientSafeMessage, CatalogPreparingError, _resetCatalogPreparationForTests,
} from '../../../services/storage/catalogPreparation';
import { SqliteStore } from '../../../services/storage/sqliteStore';
import type { InstructionEntry } from '../../../models/instruction';

const ENV_KEYS = ['INDEX_SERVER_DIR', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH', 'INDEX_SERVER_SQLITE_MIGRATE_ON_START', 'INDEX_SERVER_MUTATION', 'INDEX_SERVER_BACKUPS_DIR'] as const;
let saved: Record<string, string | undefined> = {};
let root: string, dir: string, dbPath: string, backups: string;

function legacy(id: string): Record<string, unknown> {
  return { id, title: `T ${id}`, body: `body ${id}`, priority: 50, audience: 'all', requirement: 'recommended', categories: ['x'], contentType: 'instruction', schemaVersion: '9', createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z', sourceHash: '' };
}
function configure(): void {
  Object.assign(process.env, {
    INDEX_SERVER_DIR: dir, INDEX_SERVER_STORAGE_BACKEND: 'sqlite', INDEX_SERVER_SQLITE_PATH: dbPath,
    INDEX_SERVER_SQLITE_MIGRATE_ON_START: '1', INDEX_SERVER_MUTATION: '1', INDEX_SERVER_BACKUPS_DIR: backups,
  });
  reloadRuntimeConfig();
  _resetIndexContextProcessLatches();
  invalidate();
}
const damage = (): void => { fs.mkdirSync(path.dirname(dbPath), { recursive: true }); fs.writeFileSync(dbPath, Buffer.alloc(8192, 0x5a)); };
const noStack = (s: string): void => {
  expect(s, 'a stack trace reached the client').not.toMatch(/\n\s*at |\bat \S+ \(/);
  expect(s, 'an install path reached the client').not.toMatch(/[\\/]dist[\\/]|[\\/]src[\\/]services|node_modules/);
};

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue867-r4db-'));
  dir = path.join(root, 'instructions');
  fs.mkdirSync(dir);
  dbPath = path.join(root, 'data', 'index.db');
  backups = path.join(root, 'backups');
  _resetCatalogPreparationForTests();
});
afterEach(() => {
  _resetCatalogPreparationForTests();
  _resetIndexContextProcessLatches();
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  reloadRuntimeConfig();
  invalidate();
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows may hold a file briefly */ }
});

async function prepare(): Promise<boolean> {
  armCatalogPreparation({ seed: () => undefined });
  startCatalogPreparation();
  return waitForCatalogReady(5_000);
}

describe('R4-2: a damaged own database', () => {
  it('with the entries in the JSON folder: reads are served from it read-only, writes refused, and the server says what to do', async () => {
    for (const id of ['a', 'b']) fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(legacy(id), null, 2));
    configure();
    damage();
    expect(await prepare(), `reads are refused: ${describeReadiness(catalogReadiness())}`).toBe(true);
    const ids = ensureLoaded().list.map(e => e.id);
    expect(ids).toEqual(expect.arrayContaining(['a', 'b']));
    expect(() => getStoreForWrite(dir)).toThrow(/write was refused/);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'a.json'), 'utf8')).schemaVersion, 'the read-only fallback rewrote a record').toBe('9');
    const r = catalogReadiness();
    expect(r.readOnlyFallback).toMatch(/cannot be used/);
    expect(r.readOnlyFallback).toContain(dbPath);
    expect(r.readOnlyFallback).toMatch(/read-only from the JSON files/);
    expect(r.readOnlyFallback).toMatch(/restore .* from a backup/);
    noStack(r.readOnlyFallback!);
    await import('../../../services/handlers.metrics.js');
    const { getHandler } = await import('../../../server/registry.js');
    const health = await getHandler('health_check')!({}) as { status: string; catalog: { reason: string; message?: string } };
    expect(health.status).toBe('degraded');
    expect(health.catalog).toMatchObject({ reason: 'read_only_fallback', message: expect.stringMatching(/cannot be used/) });
    expect(readPreparedMarker(preUpgradeInputs()), 'a damaged database was marked prepared (a repaired one would never be prepared)').toBeNull();
    expect(fs.existsSync(backups) ? fs.readdirSync(backups).filter(n => n.startsWith(PRE_UPGRADE_PREFIX) && !n.endsWith('.done')) : []).toEqual([]);
  });

  it('a database damaged after it was prepared: the same read-only fallback, not a failure for ever', async () => {
    for (const id of ['a', 'b']) fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(legacy(id), null, 2));
    configure();
    expect(await prepare()).toBe(true);
    expect(readPreparedMarker(preUpgradeInputs())).not.toBeNull();
    _resetCatalogPreparationForTests();
    _resetIndexContextProcessLatches();
    invalidate();
    damage();
    expect(await prepare(), `reads are refused: ${describeReadiness(catalogReadiness())}`).toBe(true);
    expect(catalogReadiness().readOnlyFallback).toMatch(/cannot be used/);
    expect(ensureLoaded().byId.has('a')).toBe(true);
  });

  it('with nothing in the folder: the preparation fails with one sentence that says what to do, no stack, no install path', async () => {
    configure();
    damage();
    expect(await prepare()).toBe(false);
    const r = catalogReadiness();
    expect(r.state).toBe('failed');
    expect(r.failure?.code).toBe('catalog_db_unusable');
    const rpc = catalogPreparingRpcError();
    expect(rpc.message).toMatch(/cannot be used/);
    expect(rpc.message).toMatch(/restore .* from a backup/);
    noStack(rpc.message);
    noStack(JSON.stringify(rpc.data));
    expect(() => ensureLoaded()).toThrow(CatalogPreparingError);
  });

  it('a database written by a newer index-server: served read-only from the folder too, and the message says so', async () => {
    fs.writeFileSync(path.join(dir, 'a.json'), JSON.stringify(legacy('a'), null, 2));
    configure();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const s = new SqliteStore(dbPath);
    s.write({ ...legacy('a'), schemaVersion: '4' } as unknown as InstructionEntry);
    s.setMeta('migrated_at', '2026-09-01T00:00:00.000Z');
    s.setMeta('schema_version', '99');
    s.close();
    expect(await prepare()).toBe(true);
    expect(catalogReadiness().readOnlyFallback).toMatch(/newer index-server/);
    expect(ensureLoaded().byId.has('a')).toBe(true);
  });
});

describe('R4-2: what a client may see of a preparation error', () => {
  it('first line only, and paths outside the catalog\'s own replaced', () => {
    const i = { instructionsDir: dir, backend: 'sqlite' as const, sqlitePath: dbPath, backupsDir: backups, usageSnapshotPath: path.join(root, 'cwd', 'data', 'usage-snapshot.json'), mutationEnabled: true, toVersion: '1.50.0' };
    const install = path.join(root, 'elsewhere', 'node_modules', '@x', 'dist', 'services', 'storage', 'sqliteSchema.js');
    const msg = `Error: file is not a database ${install}\n    at assertSchemaNotNewer (${install}:22:24)\n    at new SqliteStore (${install}:1:1)`;
    const out = clientSafeMessage(msg, i);
    expect(out).not.toContain(install);
    expect(out).toMatch(/file is not a database <path>$/);
    expect(clientSafeMessage(`ENOSPC: no space left on device, open '${path.join(backups, 'x', 'a.json')}'`, i)).toContain(path.join(backups, 'x', 'a.json'));
    expect(clientSafeMessage(`at ${dbPath}`, i)).toContain(dbPath);
    expect(clientSafeMessage(`cannot create the backups folder ${backups}: ENOTDIR`, i), 'a path followed by a colon').toBe(`cannot create the backups folder ${backups}: ENOTDIR`);
    expect(clientSafeMessage(`see ${install}.`, i)).toBe('see <path>.');
  });
});
