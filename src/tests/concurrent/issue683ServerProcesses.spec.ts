/**
 * #683 end to end, with real server processes over stdio (Tank's rows; the
 * store-level contract is in unit/issue683JsonSingleSourceOfTruth.spec.ts).
 *
 *  1. Two servers share one DB but have DIFFERENT INDEX_SERVER_DIRs, so the old
 *     per-dir `.index-version` file cannot carry the change: a write in one is
 *     seen by the other's next search (the DB's index_version row is the
 *     signal now).
 *  2. The live-install upgrade: an unmarked, populated DB plus MORE stale JSON
 *     files than rows. A real server started on it marks the DB and leaves
 *     every row byte-identical: it does not import the stale JSON.
 *  3. Two real servers start together on an EMPTY DB with the same JSON dir:
 *     exactly one of them imports.
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { createTestClient, type TestClient } from '../helpers/mcpTestClient.js';
import { createTestContext, waitFor, type ConcurrentTestContext } from './concurrentTestHelpers.js';

/** One standalone server bound to the shared DB, with its own state root and instruction dir. */
async function spawnSqliteServer(ctx: ConcurrentTestContext, dbPath: string, label: string, instructionsDir: string, migrateOnStart: boolean): Promise<TestClient> {
  const stateDir = path.join(ctx.tmpDir, `state-${label}`);
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(instructionsDir, { recursive: true });
  return createTestClient({
    instructionsDir,
    forceMutation: true,
    extraEnv: {
      INDEX_SERVER_MODE: 'standalone',
      INDEX_SERVER_STATE_DIR: stateDir,
      INDEX_SERVER_STATE_ROOT: stateDir,
      INDEX_SERVER_STORAGE_BACKEND: 'sqlite',
      INDEX_SERVER_SQLITE_PATH: dbPath,
      INDEX_SERVER_SQLITE_MIGRATE_ON_START: migrateOnStart ? '1' : '0',
      INDEX_SERVER_USAGE_SNAPSHOT_PATH: path.join(stateDir, 'usage-snapshot.json'),
      INDEX_SERVER_DASHBOARD: '0',
      INDEX_SERVER_MEMOIZE: '0',
      INDEX_SERVER_MANIFEST_WRITE: '0',
      // info, so an import's "Imported N instruction(s)" line reaches this server's log.
      INDEX_SERVER_LOG_LEVEL: 'info',
    },
    connectTimeoutMs: 20_000,
    readinessTimeoutMs: 15_000,
  });
}

const serverLog = (ctx: ConcurrentTestContext, label: string) => path.join(ctx.tmpDir, `state-${label}`, 'logs', 'mcp-server.log');
const importedBy = (ctx: ConcurrentTestContext, label: string) => {
  try { return /Imported \d+ instruction\(s\)/.test(fs.readFileSync(serverLog(ctx, label), 'utf8')); } catch { return false; }
};

function entry(id: string, body = `Instruction ${id} for the #683 cross-process tests`) {
  return { id, title: `Catalog entry ${id}`, body, categories: ['issue683'], priority: 50, audience: 'all', requirement: 'optional' };
}

async function add(client: TestClient, id: string): Promise<void> {
  const res = await client.callToolJSON('index_dispatch', { action: 'add', entry: entry(id), overwrite: true, lax: true });
  expect(res?.error, `add ${id} failed: ${JSON.stringify(res)}`).toBeUndefined();
}

async function searchIds(client: TestClient, keyword: string): Promise<string[]> {
  const r = await client.callToolJSON('index_search', { keywords: [keyword], limit: 50 });
  return ((r?.results ?? []) as Array<{ instructionId: string }>).map(x => x.instructionId);
}

/** Every instructions row, in id order: the catalog's content as the DB holds it. */
function dumpInstructions(dbPath: string): string {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return JSON.stringify(db.prepare('SELECT * FROM instructions ORDER BY id').all()); } finally { db.close(); }
}
function meta(dbPath: string, key: string): string | undefined {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return (db.prepare('SELECT value FROM metadata WHERE key = ?').get(key) as { value?: string } | undefined)?.value; } finally { db.close(); }
}
function rowCount(dbPath: string): number { // used by row 2
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return (db.prepare('SELECT count(*) n FROM instructions').get() as { n: number }).n; } finally { db.close(); }
}

/** JSON files as an old install left them in INDEX_SERVER_DIR. */
function writeJsonFiles(dir: string, ids: string[], bodyFor: (id: string) => string): void {
  fs.mkdirSync(dir, { recursive: true });
  const now = new Date().toISOString();
  for (const id of ids) {
    fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({
      ...entry(id, bodyFor(id)), schemaVersion: '4', sourceHash: '', createdAt: now, updatedAt: now, contentType: 'instruction', status: 'approved',
    }));
  }
}

describe('#683 with real server processes sharing one SQLite DB', { timeout: 180_000 }, () => {
  let ctx: ConcurrentTestContext | undefined;
  let clients: TestClient[] = [];

  afterEach(async () => {
    for (const c of clients) { try { await c.close(); } catch { /* best effort */ } }
    clients = [];
    await ctx?.cleanup();
    ctx = undefined;
  });

  it('1. different INDEX_SERVER_DIRs, one DB: a write in A is found by B\'s next search', async () => {
    ctx = createTestContext('i683-signal-');
    const dbPath = path.join(ctx.tmpDir, 'shared.db');
    const a = await spawnSqliteServer(ctx, dbPath, 'a', path.join(ctx.tmpDir, 'instructions-a'), false);
    clients.push(a);
    const b = await spawnSqliteServer(ctx, dbPath, 'b', path.join(ctx.tmpDir, 'instructions-b'), false);
    clients.push(b);

    expect(await searchIds(b, 'zanzibar'), 'precondition: B has loaded its index and the entry is not there yet').not.toContain('i683-written-by-a');
    await add(a, 'i683-written-by-a');
    await a.callToolJSON('index_dispatch', { action: 'get', id: 'i683-written-by-a' });

    let seen: string[] = [];
    await waitFor(async () => { seen = await searchIds(b, 'i683-written-by-a'); return seen.includes('i683-written-by-a'); }, 10_000, 250);
    expect(seen, 'B never saw a row A wrote to the shared DB (the change signal does not cross INDEX_SERVER_DIRs)').toContain('i683-written-by-a');
  });

  it('2. live-install upgrade: an unmarked populated DB plus more stale JSON files than rows is marked, and no row changes', async () => {
    ctx = createTestContext('i683-upgrade-');
    const dbPath = path.join(ctx.tmpDir, 'live.db');
    const dbDir = path.join(ctx.tmpDir, 'instructions-writer');
    // The live DB: three current rows, written by a server that never imports (so no migrated_at).
    const writer = await spawnSqliteServer(ctx, dbPath, 'writer', dbDir, false);
    clients.push(writer);
    for (const id of ['i683-live-1', 'i683-live-2', 'i683-live-3']) await add(writer, id);
    await writer.close();
    clients = clients.filter(c => c !== writer);
    expect(meta(dbPath, 'migrated_at'), 'precondition: the live DB is unmarked').toBeUndefined();
    expect(rowCount(dbPath)).toBe(3);

    // An old install's JSON dir: stale bodies for the same three ids, plus two more: five files, three rows.
    const staleDir = path.join(ctx.tmpDir, 'instructions-stale');
    writeJsonFiles(staleDir, ['i683-live-1', 'i683-live-2', 'i683-live-3', 'i683-stale-4', 'i683-stale-5'], id => `STALE body for ${id}`);
    const before = dumpInstructions(dbPath);

    const server = await spawnSqliteServer(ctx, dbPath, 'upgraded', staleDir, true);
    clients.push(server);
    await searchIds(server, 'issue683');
    await server.close();
    clients = clients.filter(c => c !== server);

    expect(dumpInstructions(dbPath), 'the upgrade overwrote or added rows from stale JSON').toBe(before);
    expect(meta(dbPath, 'migrated_at'), 'the populated DB was not marked').toBeDefined();
    expect(importedBy(ctx, 'upgraded'), 'the server reported importing JSON into a populated DB').toBe(false);
  });

  it('3. two servers start together on an EMPTY DB with the same JSON dir: exactly one imports', async () => {
    ctx = createTestContext('i683-race-');
    const dbPath = path.join(ctx.tmpDir, 'empty.db');
    const jsonDir = path.join(ctx.tmpDir, 'instructions-shared');
    const ids = Array.from({ length: 12 }, (_, i) => `i683-race-${i}`);
    writeJsonFiles(jsonDir, ids, id => `Body for ${id}`);

    const both = await Promise.all([
      spawnSqliteServer(ctx, dbPath, 'p', jsonDir, true),
      spawnSqliteServer(ctx, dbPath, 'q', jsonDir, true),
    ]);
    clients.push(...both);
    await Promise.all(both.map(c => searchIds(c, 'issue683')));

    // The import line is written by the server's asynchronous file logger, so it can
    // land after the searches return. Measured on Linux under load: the importer's
    // "Imported N instruction(s)" line was in its log a moment after this check read
    // an empty result. Wait for it, then give a wrong second importer the same time
    // to show up before asserting there is exactly one.
    await waitFor(async () => ['p', 'q'].some(l => importedBy(ctx!, l)), 10_000, 100);
    await new Promise(r => setTimeout(r, 500));
    const importers = ['p', 'q'].filter(l => importedBy(ctx!, l));
    expect(importers.length, `servers that imported: [${importers.join(', ')}]`).toBe(1);
    // Every JSON entry became a row (the server also auto-seeds its bootstrap
    // instructions into a fresh catalog, so the total is larger than ids.length).
    const rows = new Set(JSON.parse(dumpInstructions(dbPath)).map((r: { id: string }) => r.id));
    expect(ids.filter(id => !rows.has(id)), 'JSON entries missing from the DB after the import').toEqual([]);
    expect(meta(dbPath, 'migrated_at'), 'the import was not stamped').toMatch(/^\d{4}-/);
  });
});
