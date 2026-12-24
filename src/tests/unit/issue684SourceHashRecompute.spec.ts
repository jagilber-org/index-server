/**
 * RED -> GREEN: #684 — normalize() trusted a caller-supplied sourceHash.
 *
 * `ClassificationService.normalize` kept any 64-char `sourceHash` it was given,
 * so a write could store a hash that does not match the body it stored:
 * dashboard POST passes `content.sourceHash` through, dashboard PUT spreads
 * `{...existing, ...content}` (old hash + edited body), and a metadata-only
 * update carries a bad stored hash forward. Every write path now recomputes.
 *
 * The LOAD path must not: `integrity_verify` compares the stored hash with the
 * body, so a loader that recomputed would vouch for a body edited on disk. The
 * load rows below pass on main and must keep passing; they are the guard
 * against "fixing" #684 by recomputing everywhere. Existing mismatches are
 * repaired by `index_groom`'s existing rehash, which the last row exercises.
 *
 * Trap: a hash assertion that passes because the write never happened. Every
 * write row first asserts the file exists and holds the written body.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import http from 'http';
import express from 'express';
import type { AddressInfo } from 'net';

// Every store under one temp root, set BEFORE the module imports below run.
const ENV = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const p = require('path') as typeof import('path');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const f = require('fs') as typeof import('fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const o = require('os') as typeof import('os');
  const root = f.mkdtempSync(p.join(o.tmpdir(), 'issue684-'));
  const catalog = p.join(root, 'catalog');
  const state = p.join(root, 'state');
  f.mkdirSync(catalog, { recursive: true });
  f.mkdirSync(state, { recursive: true });
  process.env.INDEX_SERVER_DIR = catalog;
  process.env.INDEX_SERVER_STATE_ROOT = state;
  process.env.INDEX_SERVER_AUDIT_LOG = p.join(root, 'audit.jsonl');
  return { root, catalog, state };
});

import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import { computeBodyIntegrityHash } from '../../services/bodyHash';
import { ensureLoaded, invalidate, writeEntry } from '../../services/indexContext';
import { getLocalHandler } from '../../server/registry';
import { forceBootstrapConfirmForTests } from '../../services/bootstrapGating';
import { createInstructionsRoutes } from '../../dashboard/server/routes/instructions.routes';
import { ensureLoadedMiddleware } from '../../dashboard/server/middleware/ensureLoadedMiddleware';
import type { InstructionEntry } from '../../models/instruction';

/** A well-formed hash that matches no body in this file. */
const WRONG = 'e1579020'.padEnd(64, '0');

function onDisk(id: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(ENV.catalog, `${id}.json`), 'utf8'));
}

/** Write a catalog file directly, bypassing every write path (a hand edit or a stale tool). */
function seedFile(id: string, body: string, sourceHash: string): void {
  fs.writeFileSync(path.join(ENV.catalog, `${id}.json`), JSON.stringify({
    id, title: `Title ${id}`, body, priority: 50, audience: 'all', requirement: 'optional',
    categories: ['general'], contentType: 'instruction', sourceHash, schemaVersion: '7',
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  }, null, 2));
  invalidate();
}

async function tool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const h = getLocalHandler(name);
  if (!h) throw new Error(`tool not registered: ${name}`);
  return await h(args) as Record<string, unknown>;
}

async function integrityIssueIds(): Promise<string[]> {
  invalidate();
  const out = await tool('integrity_verify', {}) as { issues?: Array<{ id: string }> };
  return (out.issues ?? []).map(i => i.id);
}

interface Reply { status: number; body: Record<string, unknown> }
function send(port: number, method: string, urlPath: string, payload: unknown): Promise<Reply> {
  const data = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: urlPath, method, agent: false,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
    }, res => {
      let raw = '';
      res.on('data', c => { raw += c; });
      res.on('end', () => {
        let body: Record<string, unknown> = {};
        try { body = JSON.parse(raw); } catch { body = { raw }; }
        resolve({ status: res.statusCode ?? 0, body });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}

let server: http.Server;
let port: number;

beforeAll(async () => {
  reloadRuntimeConfig();
  await import('../../services/toolHandlers.js');
  forceBootstrapConfirmForTests('issue684');
  const app = express();
  app.use(express.json());
  app.use(ensureLoadedMiddleware);
  app.use('/api', createInstructionsRoutes());
  server = await new Promise<http.Server>(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  fs.rmSync(ENV.root, { recursive: true, force: true });
});

beforeEach(() => invalidate());

describe('#684 every write path recomputes sourceHash from the stored body', () => {
  it('dashboard POST with a wrong 64-char sourceHash stores the recomputed hash', async () => {
    const r = await send(port, 'POST', '/api/instructions', {
      name: 'post-wrong-hash',
      content: { title: 'Post', body: 'Body posted with a forged hash.', categories: ['general'], sourceHash: WRONG },
    });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    const disk = onDisk('post-wrong-hash');
    expect(disk.body, 'precondition: the write happened').toBe('Body posted with a forged hash.');
    expect(disk.sourceHash, 'the forged hash was stored').not.toBe(WRONG);
    expect(disk.sourceHash).toBe(computeBodyIntegrityHash(String(disk.body)));
    expect(await integrityIssueIds()).not.toContain('post-wrong-hash');
  });

  it('dashboard PUT that edits the body but echoes the old sourceHash stores the new body\'s hash', async () => {
    seedFile('put-edit', 'Original body.', computeBodyIntegrityHash('Original body.'));
    const before = onDisk('put-edit');
    const r = await send(port, 'PUT', '/api/instructions/put-edit', {
      // What a client does after a GET: send the object back with an edited body.
      content: { ...before, body: 'Edited body, same old hash.' },
    });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    const disk = onDisk('put-edit');
    expect(disk.body, 'precondition: the edit was written').toBe('Edited body, same old hash.');
    expect(disk.sourceHash, 'the old hash was carried onto the edited body').not.toBe(before.sourceHash);
    expect(disk.sourceHash).toBe(computeBodyIntegrityHash('Edited body, same old hash.'));
    expect(await integrityIssueIds()).not.toContain('put-edit');
  });

  it('a metadata-only dashboard PUT does not carry a bad stored hash forward', async () => {
    seedFile('put-meta', 'Body whose stored hash is wrong.', WRONG);
    const r = await send(port, 'PUT', '/api/instructions/put-meta', { content: { title: 'Retitled only' } });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    const disk = onDisk('put-meta');
    expect(disk.title, 'precondition: the update was written').toBe('Retitled only');
    expect(disk.sourceHash).toBe(computeBodyIntegrityHash('Body whose stored hash is wrong.'));
  });

  it('writeEntry (the funnel for add, import, patch and promote) ignores a supplied hash', () => {
    const entry = {
      id: 'write-entry-wrong', title: 'W', body: 'Body via writeEntry.', priority: 50, audience: 'all',
      requirement: 'optional', categories: ['general'], contentType: 'instruction', sourceHash: WRONG,
      schemaVersion: '7', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    } as unknown as InstructionEntry;
    writeEntry(entry);
    const disk = onDisk('write-entry-wrong');
    expect(disk.body, 'precondition: the write happened').toBe('Body via writeEntry.');
    expect(disk.sourceHash).toBe(computeBodyIntegrityHash('Body via writeEntry.'));
  });

  it('index_patch op:metadata does not carry a bad stored hash forward', async () => {
    seedFile('patch-meta', 'Body for a metadata patch.', WRONG);
    expect(ensureLoaded().byId.get('patch-meta')?.sourceHash, 'precondition: the server holds the bad hash').toBe(WRONG);
    const out = await tool('index_patch', { id: 'patch-meta', op: 'metadata', semanticSummary: 'new summary' });
    expect(out.changed, JSON.stringify(out)).toBe(true);
    const disk = onDisk('patch-meta');
    expect(disk.semanticSummary, 'precondition: the patch was written').toBe('new summary');
    expect(disk.sourceHash).toBe(computeBodyIntegrityHash('Body for a metadata patch.'));
    // Regression pin for the concurrency protocol: the response reports the
    // hash actually stored (writeEntry updates the cached entry in place), so
    // a client passing it back as expectedSourceHash is not refused.
    expect(out.sourceHash, 'response reports a hash that was not stored').toBe(disk.sourceHash);
    const next = await tool('index_patch', { id: 'patch-meta', op: 'append', text: ' More.', expectedSourceHash: out.sourceHash });
    expect(next.error, JSON.stringify(next)).toBeUndefined();
    expect(next.changed).toBe(true);
  });
});

describe('#684 the load path does NOT recompute: integrity_verify still sees on-disk mismatches', () => {
  it('a body edited on disk keeps its stored hash on load and integrity_verify reports it', async () => {
    const original = 'Body as vouched for.';
    seedFile('tampered', original, computeBodyIntegrityHash(original));
    expect(await integrityIssueIds(), 'precondition: clean before tampering').not.toContain('tampered');

    // Tamper with the stored body only, as a hand edit or a stale tool would.
    const file = path.join(ENV.catalog, 'tampered.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.body = 'Body changed on disk without rehashing.';
    fs.writeFileSync(file, JSON.stringify(raw, null, 2));
    invalidate();

    const loaded = ensureLoaded().byId.get('tampered');
    expect(loaded?.body, 'precondition: the tampered body loaded').toBe('Body changed on disk without rehashing.');
    expect(loaded?.sourceHash, 'the loader silently re-vouched for the tampered body').toBe(computeBodyIntegrityHash(original));
    expect(await integrityIssueIds()).toContain('tampered');
  });

  it('index_groom\'s existing rehash repairs a stored mismatch (the documented one-time repair)', async () => {
    seedFile('groom-repair', 'Body with a stale stored hash.', WRONG);
    expect(await integrityIssueIds(), 'precondition: the mismatch is reported').toContain('groom-repair');
    const out = await tool('index_groom', { mode: { dryRun: false } });
    expect(out, JSON.stringify(out)).toBeDefined();
    expect(onDisk('groom-repair').sourceHash).toBe(computeBodyIntegrityHash('Body with a stale stored hash.'));
    expect(await integrityIssueIds()).not.toContain('groom-repair');
  });
});
