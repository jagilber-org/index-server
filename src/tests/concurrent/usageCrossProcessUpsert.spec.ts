/**
 * Cross-process usage counters on one SQLite DB (#681).
 *
 * Every MCP client runs its own standalone server, so several server processes
 * commonly share one `index.db`. The usage flush used to `DELETE FROM usage`
 * and re-insert the flushing process's in-memory totals, so the last process
 * to flush won: other processes' increments were overwritten, and rows for
 * entries the flushing process never loaded were deleted.
 *
 * These tests use real server processes over stdio — no mocks — and read the
 * shared DB directly to see what actually persisted.
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { createTestClient, type TestClient } from '../helpers/mcpTestClient.js';
import { createTestContext, waitFor, type ConcurrentTestContext } from './concurrentTestHelpers.js';

interface UsageRow { applied_count: number | null; retrieved_count: number | null; usage_count: number | null; last_used_at: string | null; impression_count: number | null }

function readUsageRow(dbPath: string, id: string): UsageRow | undefined {
	const db = new DatabaseSync(dbPath, { readOnly: true });
	try {
		return db.prepare('SELECT applied_count, retrieved_count, usage_count, last_used_at, impression_count FROM usage WHERE instruction_id = ?')
			.get(id) as UsageRow | undefined;
	} finally {
		db.close();
	}
}

/** One standalone server bound to the shared DB, with its own state so nothing else is shared. */
async function spawnSqliteServer(ctx: ConcurrentTestContext, dbPath: string, label: string, instructionsDir: string): Promise<TestClient> {
	const stateDir = path.join(ctx.tmpDir, `state-${label}`);
	fs.mkdirSync(stateDir, { recursive: true });
	fs.mkdirSync(instructionsDir, { recursive: true });
	return createTestClient({
		instructionsDir,
		forceMutation: true,
		extraEnv: {
			INDEX_SERVER_MODE: 'standalone',
			INDEX_SERVER_STATE_DIR: stateDir,
			// STATE_ROOT too: the server logs and transaction log otherwise land in
			// the default root, i.e. the developer's real state on a local run.
			INDEX_SERVER_STATE_ROOT: stateDir,
			INDEX_SERVER_STORAGE_BACKEND: 'sqlite',
			INDEX_SERVER_SQLITE_PATH: dbPath,
			INDEX_SERVER_SQLITE_MIGRATE_ON_START: '0',
			// Per-process JSON snapshot, so a silent fallback to JSON cannot make
			// the two processes look like they share counters.
			INDEX_SERVER_USAGE_SNAPSHOT_PATH: path.join(stateDir, 'usage-snapshot.json'),
			INDEX_SERVER_DASHBOARD: '0',
			INDEX_SERVER_MEMOIZE: '0',
			INDEX_SERVER_MANIFEST_WRITE: '0',
			INDEX_SERVER_LOG_LEVEL: 'warn',
		},
		connectTimeoutMs: 15_000,
		readinessTimeoutMs: 10_000,
	});
}

function entry(id: string) {
	return {
		id,
		title: `Usage target ${id}`,
		body: `Instruction ${id} used for cross-process usage tests`,
		categories: ['usage-test'],
		priority: 50,
		audience: 'all',
		requirement: 'optional',
	};
}

async function addEntry(client: TestClient, id: string): Promise<void> {
	const res = await client.callToolJSON('index_dispatch', { action: 'add', entry: entry(id), overwrite: true, lax: true });
	expect(res?.error, `index_add ${id} failed: ${JSON.stringify(res)}`).toBeUndefined();
}

async function trackApplied(client: TestClient, id: string, times: number): Promise<void> {
	for (let i = 0; i < times; i++) {
		const res = await client.callToolJSON('usage_track', { id, action: 'applied' });
		expect(res?.notFound, `usage_track ${id} returned notFound`).toBeUndefined();
		expect(res?.error, `usage_track ${id} failed: ${JSON.stringify(res)}`).toBeUndefined();
	}
}

describe('usage counters across server processes sharing one SQLite DB (#681)', { timeout: 120_000 }, () => {
	let ctx: ConcurrentTestContext;
	let clients: TestClient[] = [];

	afterEach(async () => {
		for (const c of clients) { try { await c.close(); } catch { /* best effort */ } }
		clients = [];
		await ctx?.cleanup();
	});

	it('two processes each recording 100 applied events on one id persist applied_count = 200', async () => {
		ctx = createTestContext('usage-xproc-');
		const dbPath = path.join(ctx.tmpDir, 'shared.db');
		const id = 'xproc-shared-target';

		const a = await spawnSqliteServer(ctx, dbPath, 'a', ctx.instructionsDir);
		clients.push(a);
		await addEntry(a, id);
		const b = await spawnSqliteServer(ctx, dbPath, 'b', ctx.instructionsDir);
		clients.push(b);

		// Interleave the two processes' increments.
		await Promise.all([trackApplied(a, id, 100), trackApplied(b, id, 100)]);

		await waitFor(async () => (readUsageRow(dbPath, id)?.applied_count ?? 0) >= 200, 5_000, 100);
		const row = readUsageRow(dbPath, id);
		expect(row?.applied_count).toBe(200);
		expect(row?.usage_count).toBe(200);
	});

	it('#679 T6: two processes each recording 20 search impressions on one id persist impression_count = 40, and no usage', async () => {
		ctx = createTestContext('usage-xproc-imp-');
		const dbPath = path.join(ctx.tmpDir, 'shared.db');
		const id = 'xproc-impression-target';
		const token = 'zzxprocimpressiontoken';

		const a = await spawnSqliteServer(ctx, dbPath, 'a', ctx.instructionsDir);
		clients.push(a);
		const added = await a.callToolJSON('index_dispatch', { action: 'add', entry: { ...entry(id), body: `Instruction ${id} ${token}` }, overwrite: true, lax: true });
		expect(added?.error, `index_add ${id} failed: ${JSON.stringify(added)}`).toBeUndefined();
		const b = await spawnSqliteServer(ctx, dbPath, 'b', ctx.instructionsDir);
		clients.push(b);

		const searches = async (client: TestClient) => {
			for (let i = 0; i < 20; i++) {
				const res = await client.callToolJSON('index_search', { keywords: [token], mode: 'keyword' }) as { results?: Array<{ instructionId: string }> };
				expect(res?.results?.[0]?.instructionId, `search did not return ${id}: ${JSON.stringify(res)}`).toBe(id);
			}
		};
		await Promise.all([searches(a), searches(b)]);

		await waitFor(async () => (readUsageRow(dbPath, id)?.impression_count ?? 0) >= 40, 5_000, 100);
		const row = readUsageRow(dbPath, id);
		expect(row?.impression_count).toBe(40);
		expect(row?.retrieved_count ?? 0).toBe(0);
		expect(row?.usage_count ?? 0).toBe(0);
	});

	it('a usage row for an entry process A never loaded survives A\'s flush', async () => {
		ctx = createTestContext('usage-xproc-orphan-');
		const dbPath = path.join(ctx.tmpDir, 'shared.db');
		// Separate instruction dirs give each process its own `.index-version`,
		// so B's add does not make A reload: A deterministically never loads B's
		// entry, which is the state a busy process is in between B's add and its
		// own next reload.
		const dirA = path.join(ctx.tmpDir, 'instructions-a');
		const dirB = path.join(ctx.tmpDir, 'instructions-b');

		const a = await spawnSqliteServer(ctx, dbPath, 'a', dirA);
		clients.push(a);
		await addEntry(a, 'xproc-known-to-a');
		const b = await spawnSqliteServer(ctx, dbPath, 'b', dirB);
		clients.push(b);
		await addEntry(b, 'xproc-only-b');

		await trackApplied(b, 'xproc-only-b', 3);
		expect(await waitFor(async () => readUsageRow(dbPath, 'xproc-only-b')?.applied_count === 3, 5_000, 100),
			'B\'s usage row never reached the DB').toBe(true);

		await trackApplied(a, 'xproc-known-to-a', 3);
		expect(await waitFor(async () => readUsageRow(dbPath, 'xproc-known-to-a')?.applied_count === 3, 5_000, 100),
			'A\'s usage row never reached the DB').toBe(true);

		const onlyB = readUsageRow(dbPath, 'xproc-only-b');
		expect(onlyB, 'A\'s flush deleted the row for an entry only B had loaded').toBeDefined();
		expect(onlyB?.applied_count).toBe(3);
	});
});
