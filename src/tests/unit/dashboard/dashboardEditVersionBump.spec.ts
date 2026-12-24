/**
 * Release review (#867): a dashboard edit that changes the body bumps the patch
 * version and records why, as index_patch does for agents. Before this, every
 * dashboard revision showed the same v1.0.0 and no description.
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
import { invalidate } from '../../../services/indexContext';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig';
import { JsonFileStore } from '../../../services/storage/jsonFileStore';
import { JsonRevisionStore } from '../../../services/storage/jsonRevisionStore';
import { computeBodyIntegrityHash } from '../../../services/bodyHash';
import { withTransientRetry } from '../../helpers/localhostRetry';
import type { InstructionEntry } from '../../../models/instruction';

type Rec = Record<string, unknown>;
interface HttpResult { status: number; body: Rec }

const FLAG = 'INDEX_SERVER_REVISION_HISTORY_ENABLED';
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

describe('dashboard edits bump the version like index_patch', () => {
  let dir = '';
  let server: http.Server | undefined;
  let base = '';

  const file = (id: string): string => path.join(dir, `${id}.json`);
  const disk = (id: string): Rec => JSON.parse(fs.readFileSync(file(id), 'utf8')) as Rec;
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

  const changeLog = (id: string) => (disk(id).changeLog as Array<{ version: string; summary: string }> | undefined) ?? [];

  async function canonicalize(id: string): Promise<void> {
    const r = await request('PUT', `${base}/api/instructions/${id}`, { content: { body: `body of ${id}` } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  }

  it('a body change bumps the patch version and appends a changeLog entry', async () => {
    await canonicalize('d1');
    const r = await request('PUT', `${base}/api/instructions/d1`, { content: { body: 'edited in the dashboard' } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(disk('d1').version).toBe('1.0.1');
    expect(changeLog('d1').at(-1)).toMatchObject({ version: '1.0.1', summary: 'Edited in the dashboard' });
    expect(history('d1')[0]).toMatchObject({ mutationType: 'dashboard', summary: 'Edited in the dashboard' });
  });

  it('a summary sent with the edit is used for the changeLog and the revision', async () => {
    await canonicalize('d1');
    const r = await request('PUT', `${base}/api/instructions/d1`, { content: { body: 'v2 body' }, summary: 'Clarify the retry limit' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(changeLog('d1').at(-1)).toMatchObject({ version: '1.0.1', summary: 'Clarify the retry limit' });
    expect(history('d1')[0].summary).toBe('Clarify the retry limit');
  });

  it('a version set by the caller is kept and not bumped again', async () => {
    await canonicalize('d1');
    const r = await request('PUT', `${base}/api/instructions/d1`, { content: { body: 'major rewrite', version: '2.0.0' } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(disk('d1').version).toBe('2.0.0');
  });

  it('a metadata-only change does not bump (as index_patch)', async () => {
    await canonicalize('d1');
    const r = await request('PUT', `${base}/api/instructions/d1`, { content: { title: 'New title' } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(disk('d1').version).toBe('1.0.0');
  });

  it('a no-op save writes nothing and keeps the version', async () => {
    await canonicalize('d1');
    const before = history('d1').length;
    const r = await request('PUT', `${base}/api/instructions/d1`, { content: { body: 'body of d1' } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(disk('d1').version).toBe('1.0.0');
    expect(history('d1').length).toBe(before);
  });

  it('an over-long summary is refused with 400 and nothing is written', async () => {
    await canonicalize('d1');
    const r = await request('PUT', `${base}/api/instructions/d1`, { content: { body: 'x' }, summary: 'y'.repeat(5000) });
    expect(r.status).toBe(400);
    expect(disk('d1').body).toBe('body of d1');
  });
});
