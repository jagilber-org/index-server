/**
 * PR #646 — `DELETE /admin/feedback` (bulk) shipped with no test of any kind.
 *
 * The review that blocked it made the gap concrete rather than structural:
 * mutating the handler body to `storage.entries = []` — so every bulk delete
 * wipes the whole store regardless of which ids were requested — left the entire
 * unit suite byte-identical to the pristine control. The most destructive
 * mutation available to this endpoint was invisible to all 201 test files.
 *
 * That measurement dictates the shape of this file.
 *
 * FALSIFICATION BAR — every destructive case asserts the SURVIVORS by id, not
 * just the `deleted` count. A test that checks only `deleted === 3` passes
 * happily against a handler that deleted all five, which is exactly the mutation
 * that went unnoticed. `deleted` is the handler's own self-report; the store
 * contents are the independent observation.
 *
 * TRAP CONDITIONS — each would produce a FALSE GREEN:
 *
 *  T1 Asserting the response body alone. See above: the response is the thing
 *     under suspicion. Read the store back through `loadFeedbackStorage`.
 *  T2 Driving the handler function directly instead of over HTTP. The bar is
 *     "fails if the cap is removed from the route", and a direct call skips
 *     `express.json()`, the auth middleware and the router wiring.
 *  T3 Testing only refusals. A handler that refused everything would pass a
 *     block-only suite. The normal, boundary-at-cap and forced cases are
 *     green-both-sides guards.
 *  T4 Asserting a blocked request returns 409 without checking the store. A
 *     handler that returned 409 *after* deleting would pass.
 *
 * TS-12 case kinds, all five present: normal, edge, error, boundary, concurrent.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';

const MAX_BULK = 5;

let tmpDir: string;
let server: http.Server;
let baseUrl: string;
let runtimeConfig: typeof import('../../config/runtimeConfig.js');
let feedbackStorage: typeof import('../../services/feedbackStorage.js');

const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = [
  'INDEX_SERVER_FEEDBACK_DIR',
  'INDEX_SERVER_FEEDBACK_MAX_ENTRIES',
  'INDEX_SERVER_MAX_BULK_DELETE',
  'INDEX_SERVER_BACKUP_BEFORE_BULK_DELETE',
  'INDEX_SERVER_ADMIN_API_KEY',
];

function listen(app: express.Express): Promise<{ server: http.Server; url: string }> {
  return new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => {
      const addr = s.address() as { port: number };
      resolve({ server: s, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

/** DELETE with a JSON body — the shape the dashboard actually sends. */
async function bulkDelete(body: unknown): Promise<{ status: number; data: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}/api/admin/feedback`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try { data = JSON.parse(text) as Record<string, unknown>; } catch { /* non-JSON body */ }
  return { status: res.status, data };
}

/** Seed n entries with deterministic ids fb-0 .. fb-(n-1). */
function seed(n: number): string[] {
  const ids: string[] = [];
  const entries = Array.from({ length: n }, (_, i) => {
    const id = `fb-${i}`;
    ids.push(id);
    return {
      id,
      timestamp: `2026-01-01T00:00:${String(i).padStart(2, '0')}.000Z`,
      type: 'issue' as const,
      severity: 'low' as const,
      title: `Entry ${i}`,
      description: '',
      status: 'new' as const,
    };
  });
  feedbackStorage.saveFeedbackStorage({
    entries,
    lastUpdated: new Date().toISOString(),
    version: '1.0.0',
  });
  return ids;
}

/** Independent observation of what is actually on disk. */
function storedIds(): string[] {
  return feedbackStorage.loadFeedbackStorage().entries.map(e => e.id).sort();
}

beforeEach(async () => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];

  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-feedback-bulk-'));
  process.env.INDEX_SERVER_FEEDBACK_DIR = path.join(tmpDir, 'feedback');
  // Well above anything seeded here: the store's own trim must never be the
  // reason an entry disappears, or it would mask a delete-too-much bug.
  process.env.INDEX_SERVER_FEEDBACK_MAX_ENTRIES = '1000';
  process.env.INDEX_SERVER_MAX_BULK_DELETE = String(MAX_BULK);
  process.env.INDEX_SERVER_BACKUP_BEFORE_BULK_DELETE = 'true';
  // Loopback + no key => dashboardAdminAuth passes, so these cases exercise the
  // delete semantics rather than the auth gate (covered by adminAuth.spec).
  delete process.env.INDEX_SERVER_ADMIN_API_KEY;

  runtimeConfig = await import('../../config/runtimeConfig.js');
  runtimeConfig.reloadRuntimeConfig();
  feedbackStorage = await import('../../services/feedbackStorage.js');

  const { createAdminFeedbackRoutes } = await import(
    '../../dashboard/server/routes/admin.feedback.routes.js'
  );
  const app = express();
  app.use(express.json());
  app.use('/api', createAdminFeedbackRoutes());
  const started = await listen(app);
  server = started.server;
  baseUrl = started.url;
});

afterEach(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k] as string;
  }
  runtimeConfig.reloadRuntimeConfig();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('DELETE /admin/feedback — bulk delete safety contract (#646)', () => {
  // ── normal ────────────────────────────────────────────────────────────────
  it('deletes exactly the requested ids and leaves the rest intact', async () => {
    seed(5);
    const { status, data } = await bulkDelete({ ids: ['fb-1', 'fb-3'] });

    expect(status).toBe(200);
    expect(data.deleted).toBe(2);
    expect(data.deletedIds).toEqual(['fb-1', 'fb-3']);
    // The load-bearing assertion: survivors, observed from disk.
    expect(storedIds()).toEqual(['fb-0', 'fb-2', 'fb-4']);
  });

  // ── boundary ──────────────────────────────────────────────────────────────
  it('allows a delete of exactly INDEX_SERVER_MAX_BULK_DELETE without force', async () => {
    seed(7);
    const { status, data } = await bulkDelete({ ids: ['fb-0', 'fb-1', 'fb-2', 'fb-3', 'fb-4'] });

    expect(status).toBe(200);
    expect(data.deleted).toBe(MAX_BULK);
    expect(storedIds()).toEqual(['fb-5', 'fb-6']);
  });

  it('blocks one id ABOVE the cap, and deletes nothing while doing so', async () => {
    const ids = seed(7).slice(0, MAX_BULK + 1);
    const { status, data } = await bulkDelete({ ids });

    expect(status).toBe(409);
    expect(data.bulkBlocked).toBe(true);
    expect(data.maxBulkDelete).toBe(MAX_BULK);
    expect(data.requestedCount).toBe(MAX_BULK + 1);
    // T4: a 409 returned *after* deleting would pass without this.
    expect(storedIds()).toEqual(['fb-0', 'fb-1', 'fb-2', 'fb-3', 'fb-4', 'fb-5', 'fb-6']);
  });

  it('proceeds past the cap with force=true, and takes a backup first', async () => {
    const ids = seed(7).slice(0, MAX_BULK + 1);
    const { status, data } = await bulkDelete({ ids, force: true });

    expect(status).toBe(200);
    expect(data.deleted).toBe(MAX_BULK + 1);
    expect(storedIds()).toEqual(['fb-6']);

    // The backup is the thing that makes force survivable — assert it exists
    // and still holds the pre-delete contents, not merely that a path came back.
    expect(typeof data.backupFile).toBe('string');
    const backup = JSON.parse(fs.readFileSync(data.backupFile as string, 'utf8')) as {
      entries: { id: string }[];
    };
    expect(backup.entries.map(e => e.id).sort()).toEqual([
      'fb-0', 'fb-1', 'fb-2', 'fb-3', 'fb-4', 'fb-5', 'fb-6',
    ]);
  });

  it('applies the cap to the DEDUPLICATED id count, not the raw array length', async () => {
    seed(3);
    // 8 raw ids, 2 distinct — a cap keyed on `body.ids.length` would block this.
    const ids = ['fb-0', 'fb-0', 'fb-0', 'fb-0', 'fb-1', 'fb-1', 'fb-1', 'fb-1'];
    const { status, data } = await bulkDelete({ ids });

    expect(status).toBe(200);
    expect(data.deleted).toBe(2);
    expect(storedIds()).toEqual(['fb-2']);
  });

  // ── dry run ───────────────────────────────────────────────────────────────
  it('dryRun previews without mutating anything', async () => {
    seed(5);
    const { status, data } = await bulkDelete({ ids: ['fb-0', 'fb-1', 'ghost'], dryRun: true });

    expect(status).toBe(200);
    expect(data.dryRun).toBe(true);
    expect(data.deleted).toBe(0);
    expect(data.wouldDelete).toBe(2);
    expect(data.wouldDeleteIds).toEqual(['fb-0', 'fb-1']);
    expect(data.wouldMiss).toEqual(['ghost']);
    expect(storedIds()).toEqual(['fb-0', 'fb-1', 'fb-2', 'fb-3', 'fb-4']);
  });

  it('dryRun previews a request that would be blocked, without blocking it', async () => {
    const ids = seed(7).slice(0, MAX_BULK + 1);
    const { status, data } = await bulkDelete({ ids, dryRun: true });

    expect(status).toBe(200);
    expect(data.wouldDelete).toBe(MAX_BULK + 1);
    expect(storedIds()).toHaveLength(7);
  });

  // ── edge ──────────────────────────────────────────────────────────────────
  it('reports misses instead of silently succeeding on ids that do not exist', async () => {
    seed(2);
    const { status, data } = await bulkDelete({ ids: ['fb-0', 'ghost-a', 'ghost-b'] });

    expect(status).toBe(200);
    expect(data.deleted).toBe(1);
    expect(data.deletedIds).toEqual(['fb-0']);
    // The caller must be able to tell WHICH ids missed; the pre-fix handler
    // echoed the requested set, which cannot distinguish hit from miss.
    expect(data.missing).toEqual(['ghost-a', 'ghost-b']);
    expect(storedIds()).toEqual(['fb-1']);
  });

  it('a zero-match delete does not rewrite the store', async () => {
    seed(3);
    const before = fs.readFileSync(feedbackStorage.getFeedbackFile(), 'utf8');
    const { status, data } = await bulkDelete({ ids: ['ghost-a', 'ghost-b'] });

    expect(status).toBe(200);
    expect(data.deleted).toBe(0);
    // `loadFeedbackStorage` returns `{entries: []}` on ANY read error, so
    // persisting a no-op delete would convert a transient read failure into
    // permanent data loss. The write guard is deliberate; pin it.
    expect(fs.readFileSync(feedbackStorage.getFeedbackFile(), 'utf8')).toBe(before);
    expect(storedIds()).toEqual(['fb-0', 'fb-1', 'fb-2']);
  });

  // ── error ─────────────────────────────────────────────────────────────────
  it('rejects a non-array ids field', async () => {
    seed(3);
    const { status } = await bulkDelete({ ids: 'not-an-array' });
    expect(status).toBe(400);
    expect(storedIds()).toEqual(['fb-0', 'fb-1', 'fb-2']);
  });

  it('rejects an empty ids array', async () => {
    seed(3);
    const { status } = await bulkDelete({ ids: [] });
    expect(status).toBe(400);
    expect(storedIds()).toEqual(['fb-0', 'fb-1', 'fb-2']);
  });

  it('rejects a nested array instead of coercing it into a valid id', async () => {
    seed(3);
    // Regression: `ids.map(String)` turns `[["fb-0"]]` into `"fb-0"`, so a
    // structurally invalid request silently became a valid destructive one.
    const { status } = await bulkDelete({ ids: [['fb-0']] });
    expect(status).toBe(400);
    expect(storedIds()).toEqual(['fb-0', 'fb-1', 'fb-2']);
  });

  it('rejects non-string and blank ids', async () => {
    seed(3);
    for (const bad of [[42], [null], [{ id: 'fb-0' }], ['  '], ['']]) {
      const { status } = await bulkDelete({ ids: bad });
      expect(status).toBe(400);
    }
    expect(storedIds()).toEqual(['fb-0', 'fb-1', 'fb-2']);
  });

  // ── concurrent ────────────────────────────────────────────────────────────
  it('two overlapping bulk deletes lose no write', async () => {
    seed(6);
    // Disjoint targets issued together. A read-modify-write that interleaved
    // would let the second response's stale snapshot resurrect the first's
    // deletions — the classic lost update.
    const [a, b] = await Promise.all([
      bulkDelete({ ids: ['fb-0', 'fb-1'] }),
      bulkDelete({ ids: ['fb-2', 'fb-3'] }),
    ]);

    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(storedIds()).toEqual(['fb-4', 'fb-5']);
  });

  it('concurrent deletes of the SAME ids delete them once and report honestly', async () => {
    seed(4);
    const [a, b] = await Promise.all([
      bulkDelete({ ids: ['fb-0', 'fb-1'] }),
      bulkDelete({ ids: ['fb-0', 'fb-1'] }),
    ]);

    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    // Exactly one request may claim the deletions; the other must report them
    // as missing rather than as deleted.
    expect((a.data.deleted as number) + (b.data.deleted as number)).toBe(2);
    expect(storedIds()).toEqual(['fb-2', 'fb-3']);
  });
});
