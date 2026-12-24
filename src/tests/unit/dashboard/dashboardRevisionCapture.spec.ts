/**
 * Epic #668 S5: the dashboard's two content write routes capture through the
 * store primitive (design §5.3 rows "dashboard create / update" and
 * "dashboard archived-entry edit"), and both are client-driven
 * read-modify-writes under the §5.2 conflict policy: the caller's
 * expectedRevision if given, else the revision the route read, and
 * precondition_failed (409) with nothing written on a mismatch.
 *
 * Mounts the real router against a temp JSON catalog (TS-7, TS-10).
 */
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it } from 'vitest';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createInstructionsRoutes } from '../../../dashboard/server/routes/instructions.routes';
import { ensureLoadedMiddleware } from '../../../dashboard/server/middleware/ensureLoadedMiddleware';
import { invalidate, archiveEntry } from '../../../services/indexContext';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig';
import { JsonFileStore } from '../../../services/storage/jsonFileStore';
import { JsonRevisionStore } from '../../../services/storage/jsonRevisionStore';
import { computeBodyIntegrityHash } from '../../../services/bodyHash';
import { withTransientRetry } from '../../helpers/localhostRetry';
import { SCHEMA_VERSION } from '../../../versioning/schemaVersion';
import type { InstructionEntry } from '../../../models/instruction';

type Rec = Record<string, unknown>;
interface HttpResult { status: number; body: Rec }

const FLAG = 'INDEX_SERVER_REVISION_HISTORY_ENABLED';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ENV_KEYS = [FLAG, 'INDEX_SERVER_DIR', 'INDEX_SERVER_MUTATION', 'INDEX_SERVER_AUTO_SEED'];
const saved: Record<string, string | undefined> = {};

function request(method: string, url: string, payload?: unknown): Promise<HttpResult> {
  return withTransientRetry(() => new Promise((resolve, reject) => {
    const data = payload === undefined ? undefined : JSON.stringify(payload);
    const headers: Record<string, string | number> = {};
    if (data !== undefined) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(data); }
    const req = http.request(url, { method, headers, agent: false }, (res) => {
      let body = '';
      res.on('data', (c: Buffer) => { body += c.toString(); });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: body ? JSON.parse(body) as Rec : {} }));
    });
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('timeout')));
    if (data !== undefined) req.write(data);
    req.end();
  }));
}

describe('S5 #668: dashboard writes capture and honour the §5.2 precondition', () => {
  let dir = '';
  let server: http.Server | undefined;
  let base = '';

  const file = (id: string): string => path.join(dir, `${id}.json`);
  const disk = (id: string): Rec => JSON.parse(fs.readFileSync(file(id), 'utf8')) as Rec;
  const archived = (id: string): Rec => JSON.parse(fs.readFileSync(path.join(dir, '.archive', `${id}.json`), 'utf8')) as Rec;
  const history = (id: string) => new JsonRevisionStore(dir).list(id).items;

  function seed(id: string): void {
    const body = `body of ${id}`;
    new JsonFileStore(dir).write({
      id, title: `T:${id}`, body, priority: 50, audience: 'all', requirement: 'optional', categories: ['general'],
      contentType: 'instruction', sourceHash: computeBodyIntegrityHash(body), schemaVersion: '10', version: '1.0.0',
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    } as InstructionEntry);
  }

  function setFlag(on: boolean): void { process.env[FLAG] = on ? '1' : '0'; reloadRuntimeConfig(); }

  beforeAll(() => { for (const k of ENV_KEYS) saved[k] = process.env[k]; });
  afterAll(() => { for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } reloadRuntimeConfig(); invalidate(); });

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 's5-dashboard-'));
    process.env.INDEX_SERVER_DIR = dir;
    process.env.INDEX_SERVER_MUTATION = '1';
    process.env.INDEX_SERVER_AUTO_SEED = '0';
    setFlag(true);
    invalidate();
    // Normalize through one PUT-equivalent write so the starting file is canonical (no first-write revision).
    seed('d1');
    const app = express();
    app.use(express.json());
    app.use(ensureLoadedMiddleware);
    app.use('/api', createInstructionsRoutes());
    await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${(server!.address() as { port: number }).port}`; resolve(); }); });
  });

  afterEach(async () => {
    invalidate();
    await new Promise<void>((resolve) => server ? server.close(() => resolve()) : resolve());
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ }
  });

  /** One no-op PUT so the stored record is exactly what a dashboard write persists. */
  async function canonicalize(id: string): Promise<number> {
    const r = await request('PUT', `${base}/api/instructions/${id}`, { content: { body: `body of ${id}` } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return Number(disk(id).contentRevision);
  }

  // ── PUT /api/instructions/:name ────────────────────────────────────────
  it('PUT with a body change captures one "dashboard" revision of the displaced record', async () => {
    const rev = await canonicalize('d1');
    const before = history('d1').length;
    const r = await request('PUT', `${base}/api/instructions/d1`, { content: { body: 'edited in the dashboard' } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const items = history('d1');
    expect(items.length - before).toBe(1);
    expect(items[0]).toMatchObject({ mutationType: 'dashboard', revision: rev, actor: null });
    expect(items[0].opId).toMatch(UUID);
    expect(disk('d1').contentRevision).toBe(rev + 1);
  });

  it('PUT with no content change captures nothing and keeps the revision', async () => {
    const rev = await canonicalize('d1');
    const before = history('d1').length;
    const r = await request('PUT', `${base}/api/instructions/d1`, { content: { body: 'body of d1' } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(history('d1').length).toBe(before);
    expect(disk('d1').contentRevision).toBe(rev);
  });

  it('PUT with the flag off captures nothing and still bumps', async () => {
    const rev = await canonicalize('d1');
    const before = history('d1').length;
    setFlag(false);
    const r = await request('PUT', `${base}/api/instructions/d1`, { content: { body: 'edited, flag off' } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(history('d1').length).toBe(before);
    expect(disk('d1').contentRevision).toBe(rev + 1);
  });

  it('PUT with a stale expectedRevision → 409 precondition_failed, nothing written', async () => {
    const rev = await canonicalize('d1');
    const before = disk('d1');
    const r = await request('PUT', `${base}/api/instructions/d1`, { content: { body: 'stale edit' }, expectedRevision: rev - 1 || 99 });
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ success: false, id: 'd1', error: 'precondition_failed', actualRevision: rev });
    expect(disk('d1')).toEqual(before);
  });

  it('PUT from a stale loaded copy is refused (implicit CAS), not a lost update', async () => {
    await canonicalize('d1');
    // Load the index in this process, then another process edits the file behind it.
    await request('GET', `${base}/api/instructions/d1`);
    const other = new JsonFileStore(dir);
    const otherRev = other.write({ ...other.get('d1')!, title: 'renamed elsewhere' }).contentRevision;
    other.close();
    const r = await request('PUT', `${base}/api/instructions/d1`, { content: { body: 'my edit' } });
    expect(r.status, JSON.stringify(r.body)).toBe(409);
    expect(r.body).toMatchObject({ error: 'precondition_failed', actualRevision: otherRev });
    expect(disk('d1').title).toBe('renamed elsewhere');
  });

  // ── S11 R2 (#820): an out-of-band copy is refused with a typed 409, not a 500 ──

  /** History [r, r+1] and a DIFFERENT copy put back at r+1 with no server involved (a git checkout). */
  async function differentCopyBack(): Promise<{ n: number; before: string; kept: number }> {
    const rev = await canonicalize('d1');
    expect((await request('PUT', `${base}/api/instructions/d1`, { content: { body: 'edit one' } })).status).toBe(200);
    const copy = JSON.parse(fs.readFileSync(file('d1'), 'utf8')) as Rec;
    expect((await request('PUT', `${base}/api/instructions/d1`, { content: { body: 'edit two' } })).status).toBe(200);
    copy.body = 'a different copy put back';
    copy.sourceHash = computeBodyIntegrityHash(String(copy.body));
    fs.writeFileSync(file('d1'), JSON.stringify(copy, null, 2));
    invalidate();
    expect(copy.contentRevision, 'fixture: the copy is at r+1').toBe(rev + 1);
    return { n: rev + 1, before: fs.readFileSync(file('d1'), 'utf8'), kept: history('d1').length };
  }

  function expectRevisionConflict(r: HttpResult, n: number): void {
    expect(r.status, JSON.stringify(r.body)).toBe(409);
    expect(r.body).toMatchObject({ success: false, id: 'd1', error: 'revision_conflict', revision: n, newestKept: n });
    expect(String(r.body.message)).toMatch(/index_archive then index_restore/);
    expect(String(r.body.hint)).toMatch(/purgeAll/);
  }

  it('PUT onto a different out-of-band copy → 409 revision_conflict, nothing written (S11 R2)', async () => {
    const { n, before, kept } = await differentCopyBack();
    const r = await request('PUT', `${base}/api/instructions/d1`, { content: { body: 'edit three' } });
    expectRevisionConflict(r, n);
    expect(fs.readFileSync(file('d1'), 'utf8')).toBe(before);
    expect(history('d1').length).toBe(kept);
  });

  it('DELETE keeps the deleted content as a "remove" revision, like index_remove with no mode (S11, §8.1)', async () => {
    const rev = await canonicalize('d1');
    expect((await request('PUT', `${base}/api/instructions/d1`, { content: { body: 'edit one' } })).status).toBe(200);
    const before = history('d1').length;
    const r = await request('DELETE', `${base}/api/instructions/d1`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(fs.existsSync(file('d1'))).toBe(false);
    const items = history('d1');
    expect(items.length - before, 'the deleted revision r+1 is kept').toBe(1);
    expect(items[0]).toMatchObject({ mutationType: 'remove', revision: rev + 1 });
  });

  it('DELETE of a different out-of-band copy → 409 revision_conflict, the record stays (S11 R2)', async () => {
    const { n, before, kept } = await differentCopyBack();
    const r = await request('DELETE', `${base}/api/instructions/d1`);
    expectRevisionConflict(r, n);
    expect(fs.readFileSync(file('d1'), 'utf8')).toBe(before);
    expect(history('d1').length).toBe(kept);
  });

  // ── PUT /api/instructions_archived/:name ───────────────────────────────
  it('archived edit with a body change captures one "archive-edit" revision of the archived record', async () => {
    await canonicalize('d1');
    archiveEntry('d1', { archiveReason: 'deprecated' });
    const rev = Number(archived('d1').contentRevision);
    const before = history('d1').length;
    const r = await request('PUT', `${base}/api/instructions_archived/d1`, { content: { body: 'edited while archived' } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const items = history('d1');
    expect(items.length - before).toBe(1);
    expect(items[0]).toMatchObject({ mutationType: 'archive-edit', revision: rev, actor: null });
    expect(archived('d1').contentRevision).toBeGreaterThan(rev);
    expect(archived('d1').archiveReason, 'archive metadata is kept').toBe('deprecated');
  });

  it('archived edit with no content change captures nothing', async () => {
    await canonicalize('d1');
    archiveEntry('d1', { archiveReason: 'deprecated' });
    const rev = Number(archived('d1').contentRevision);
    const before = history('d1').length;
    const r = await request('PUT', `${base}/api/instructions_archived/d1`, { content: { body: 'body of d1' } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(history('d1').length).toBe(before);
    expect(archived('d1').contentRevision).toBe(rev);
  });

  it('archived edit with the flag off captures nothing and still bumps', async () => {
    await canonicalize('d1');
    archiveEntry('d1', { archiveReason: 'deprecated' });
    const rev = Number(archived('d1').contentRevision);
    const before = history('d1').length;
    setFlag(false);
    const r = await request('PUT', `${base}/api/instructions_archived/d1`, { content: { body: 'edited, flag off' } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(history('d1').length).toBe(before);
    expect(Number(archived('d1').contentRevision)).toBeGreaterThan(rev);
  });

  it('archived edit with a stale expectedRevision → 409 precondition_failed, nothing written', async () => {
    await canonicalize('d1');
    archiveEntry('d1', { archiveReason: 'deprecated' });
    const before = archived('d1');
    const rev = Number(before.contentRevision);
    const r = await request('PUT', `${base}/api/instructions_archived/d1`, { content: { body: 'stale archived edit' }, expectedRevision: rev + 5 });
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ success: false, id: 'd1', error: 'precondition_failed', expectedRevision: rev + 5, actualRevision: rev });
    expect(archived('d1')).toEqual(before);
  });

  it('archived edit runs the writeEntry normalize + migrate pipeline (DI-4)', async () => {
    await canonicalize('d1');
    archiveEntry('d1', { archiveReason: 'deprecated' });
    // A legacy archived record: the loader would migrate it on read, so the writer must too.
    const legacy = { ...archived('d1'), schemaVersion: '9' };
    delete (legacy as Rec).semanticSummary;
    fs.writeFileSync(path.join(dir, '.archive', 'd1.json'), JSON.stringify(legacy, null, 2));
    const r = await request('PUT', `${base}/api/instructions_archived/d1`, { content: { body: 'edited while archived' } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const a = archived('d1');
    expect(a.schemaVersion, 'migrateInstructionRecord ran on the archived write').toBe(SCHEMA_VERSION);
    expect(typeof a.semanticSummary, 'ClassificationService.normalize ran on the archived write').toBe('string');
  });
});
