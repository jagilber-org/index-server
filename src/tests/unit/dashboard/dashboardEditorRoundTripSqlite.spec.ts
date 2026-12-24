/**
 * Release review #867 round 3, found in a real browser: on the SQLite backend the
 * dashboard editor could not save any existing entry. GET /api/instructions/:name
 * returned the stored record with null for every unset optional column
 * (rationale, deprecatedBy, workspaceId, ...), the editor sent it back as is,
 * and PUT refused it: 400 invalid_instruction, "/rationale: null is not allowed".
 * The JSON backend omits unset fields, so its round trip worked.
 *
 * The editor round trip is GET then PUT of the same content. Mounts the real
 * router against a temp SQLite catalog (TS-7, TS-10).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createInstructionsRoutes } from '../../../dashboard/server/routes/instructions.routes';
import { ensureLoadedMiddleware } from '../../../dashboard/server/middleware/ensureLoadedMiddleware';
import { _resetIndexContextStateForTests, invalidate } from '../../../services/indexContext';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig';
import { SqliteStore } from '../../../services/storage/sqliteStore';
import { computeBodyIntegrityHash } from '../../../services/bodyHash';
import type { InstructionEntry } from '../../../models/instruction';

type Rec = Record<string, unknown>;
const ENV_KEYS = ['INDEX_SERVER_DIR', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH', 'INDEX_SERVER_SQLITE_VEC_PATH', 'INDEX_SERVER_MUTATION',
  'INDEX_SERVER_AUTO_SEED', 'INDEX_SERVER_SQLITE_MIGRATE_ON_START', 'INDEX_SERVER_ADMIN_API_KEY', 'INDEX_SERVER_BACKUPS_DIR'] as const;
const saved: Record<string, string | undefined> = {};

async function call(method: string, url: string, payload?: unknown): Promise<{ status: number; body: Rec }> {
  const res = await fetch(url, { method, headers: payload === undefined ? {} : { 'Content-Type': 'application/json' }, body: payload === undefined ? undefined : JSON.stringify(payload) });
  return { status: res.status, body: await res.json() as Rec };
}

describe('dashboard editor round trip on the SQLite backend (#867 round 3)', () => {
  let root = '', base = '';
  let server: http.Server | undefined;

  beforeAll(() => { for (const k of ENV_KEYS) saved[k] = process.env[k]; });
  afterAll(() => { for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } reloadRuntimeConfig(); invalidate(); });

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'editor-sqlite-'));
    const dbPath = path.join(root, 'data', 'index.db');
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    fs.mkdirSync(path.join(root, 'instructions'), { recursive: true });
    Object.assign(process.env, {
      INDEX_SERVER_DIR: path.join(root, 'instructions'), INDEX_SERVER_STORAGE_BACKEND: 'sqlite', INDEX_SERVER_SQLITE_PATH: dbPath,
      INDEX_SERVER_SQLITE_VEC_PATH: path.join(root, 'data', 'embeddings.db'), INDEX_SERVER_MUTATION: '1', INDEX_SERVER_AUTO_SEED: '0',
      INDEX_SERVER_SQLITE_MIGRATE_ON_START: '0', INDEX_SERVER_BACKUPS_DIR: path.join(root, 'backups'),
    });
    delete process.env.INDEX_SERVER_ADMIN_API_KEY;
    reloadRuntimeConfig();
    _resetIndexContextStateForTests();
    const body = 'Set a timeout on every network call.';
    const s = new SqliteStore(dbPath);
    s.load();
    s.write({ id: 'e1', title: 'Timeouts', body, priority: 40, audience: 'all', requirement: 'recommended', categories: ['http'], contentType: 'instruction',
      sourceHash: computeBodyIntegrityHash(body), schemaVersion: '10', version: '1.0.0', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' } as InstructionEntry);
    s.write({ id: 'a1', title: 'Old', body: 'old body', priority: 40, audience: 'all', requirement: 'recommended', categories: ['http'], contentType: 'instruction',
      sourceHash: computeBodyIntegrityHash('old body'), schemaVersion: '10', version: '1.0.0', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' } as InstructionEntry);
    s.archive('a1');
    s.close();
    const app = express();
    app.use(express.json());
    app.use(ensureLoadedMiddleware);
    app.use('/api', createInstructionsRoutes());
    await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${(server!.address() as { port: number }).port}`; resolve(); }); });
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server ? server.close(() => resolve()) : resolve());
    _resetIndexContextStateForTests();
    invalidate();
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ }
  });

  it('GET returns no null fields, so the editor can send the record back', async () => {
    const g = await call('GET', `${base}/api/instructions/e1`);
    expect(g.status).toBe(200);
    const content = g.body.content as Rec;
    expect(Object.entries(content).filter(([, v]) => v === null).map(([k]) => k)).toEqual([]);
  });

  it('GET then PUT of the same content with a body change saves, with the summary', async () => {
    const content = (await call('GET', `${base}/api/instructions/e1`)).body.content as Rec;
    content.body = `${content.body as string}\n\nBudget the whole call chain.`;
    const p = await call('PUT', `${base}/api/instructions/e1`, { content, summary: 'Budget the whole call chain' });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    const after = (await call('GET', `${base}/api/instructions/e1`)).body.content as Rec;
    expect(after.version).toBe('1.0.1');
    expect((after.changeLog as Array<Rec>).at(-1)).toMatchObject({ version: '1.0.1', summary: 'Budget the whole call chain' });
  });

  it('the archived editor round trip saves too', async () => {
    const g = await call('GET', `${base}/api/instructions_archived/a1`);
    expect(g.status, JSON.stringify(g.body)).toBe(200);
    const entry = g.body.entry as Rec;
    expect(Object.entries(entry).filter(([, v]) => v === null).map(([k]) => k)).toEqual([]);
    entry.body = 'old body, corrected';
    const p = await call('PUT', `${base}/api/instructions_archived/a1`, { content: entry });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
  });

  // #867 round 4, found by the Playwright CRUD specs: the dashboard accepted the
  // legacy values index_add coerces (#312), then stored its own default instead
  // of the mapped value, so requirement "MUST" was saved as "optional" and
  // audience "agents" as "all". The dashboard takes canonical values only.
  for (const [field, value] of [['requirement', 'MUST'], ['requirement', 'Optional'], ['audience', 'agents'], ['status', 'active']] as const) {
    it(`POST and PUT refuse the legacy ${field}=${value} with 400 and write nothing`, async () => {
      const content = { id: 'n1', title: 'New', body: 'b', priority: 50, audience: 'all', requirement: 'recommended', categories: ['t'], [field]: value };
      const post = await call('POST', `${base}/api/instructions`, { name: 'n1', content });
      expect(post.status, JSON.stringify(post.body)).toBe(400);
      expect(post.body.error).toBe('invalid_instruction');
      expect((await call('GET', `${base}/api/instructions/n1`)).status).toBe(404);
      const before = (await call('GET', `${base}/api/instructions/e1`)).body.content as Rec;
      const put = await call('PUT', `${base}/api/instructions/e1`, { content: { ...before, [field]: value } });
      expect(put.status, JSON.stringify(put.body)).toBe(400);
      expect(((await call('GET', `${base}/api/instructions/e1`)).body.content as Rec)[field]).toBe(before[field]);
    });
  }
});
