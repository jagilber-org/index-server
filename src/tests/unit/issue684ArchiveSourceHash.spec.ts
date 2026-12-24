/**
 * RED -> GREEN: #684 follow-up -- the archive edit + restore path persisted a
 * caller-supplied sourceHash into the active catalog.
 *
 * `PUT /api/instructions_archived/:name` spreads `{ ...existing, ...content }`,
 * so the caller's `sourceHash` passes through, and `updateArchivedEntry()`
 * wrote it as-is (no `normalize()`). Restore then copied it into the active
 * catalog. Measured by squad-3rd-party on #722: a poisoned body carrying the
 * repo's real hash was restored, and the next `promote_from_repo` reported the
 * entry as `skipped`, so the poison survived the re-sync.
 *
 * Fixed in two places, each falsified on its own:
 *   - `updateArchivedEntry()` recomputes from the edited body (rows "archive edit").
 *   - every `restore()` recomputes (rows "restore", the defence in depth: an
 *     archive that already holds a forged hash, written below the context layer).
 * The load path must NOT recompute (Morpheus's #684 ruling): the "control" rows
 * pin that `integrity_verify` still flags a body edited behind the server's back.
 *
 * Runs against both storage backends. Trap: a hash assertion that passes because
 * the write never happened -- every row first asserts the body it expects.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import http from 'http';
import express from 'express';
import type { AddressInfo } from 'net';

const ENV = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const p = require('path') as typeof import('path');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const f = require('fs') as typeof import('fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const o = require('os') as typeof import('os');
  const root = f.mkdtempSync(p.join(o.tmpdir(), 'issue684-archive-'));
  const state = p.join(root, 'state');
  f.mkdirSync(state, { recursive: true });
  process.env.INDEX_SERVER_DIR = p.join(root, 'json', 'catalog');
  process.env.INDEX_SERVER_STATE_ROOT = state;
  process.env.INDEX_SERVER_AUDIT_LOG = p.join(root, 'audit.jsonl');
  process.env.INDEX_SERVER_SQLITE_MIGRATE_ON_START = '0';
  return { root };
});

import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import { computeBodyIntegrityHash } from '../../services/bodyHash';
import { ensureLoaded, invalidate, getArchivedEntry, restoreEntry } from '../../services/indexContext';
import { createStore, type StorageBackend } from '../../services/storage/factory';
import { ClassificationService } from '../../services/classificationService';
import type { InstructionEntry } from '../../models/instruction';
import { getLocalHandler } from '../../server/registry';
import { forceBootstrapConfirmForTests } from '../../services/bootstrapGating';
import { createInstructionsRoutes } from '../../dashboard/server/routes/instructions.routes';
import { ensureLoadedMiddleware } from '../../dashboard/server/middleware/ensureLoadedMiddleware';

let hasSqlite = false;
// eslint-disable-next-line @typescript-eslint/no-require-imports
try { require('node:sqlite'); hasSqlite = true; } catch { /* node:sqlite not available */ }

const REPO_BODY = 'Repo body: the version the source repo vouches for.';
const POISON = 'POISONED body smuggled in through an archive edit.';
const H = (body: string) => computeBodyIntegrityHash(body);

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

let server: http.Server;
let port: number;

beforeAll(async () => {
  reloadRuntimeConfig();
  await import('../../services/toolHandlers.js');
  forceBootstrapConfirmForTests('issue684-archive');
  const app = express();
  app.use(express.json());
  app.use(ensureLoadedMiddleware);
  app.use('/api', createInstructionsRoutes());
  server = await new Promise<http.Server>(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  process.env.INDEX_SERVER_STORAGE_BACKEND = 'json'; // 1.50: unset now means the new-install default
  delete process.env.INDEX_SERVER_SQLITE_PATH;
  delete process.env.INDEX_SERVER_SQLITE_MIGRATE_ON_START;
  try { fs.rmSync(ENV.root, { recursive: true, force: true }); } catch { /* sqlite handle on Windows */ }
});

function suite(backend: StorageBackend): void {
  const base = path.join(ENV.root, backend);
  const catalog = path.join(base, 'catalog');
  const dbPath = path.join(base, 'index.db');
  const repo = path.join(base, `repo684${backend}`);

  beforeAll(() => {
    fs.mkdirSync(catalog, { recursive: true });
    fs.mkdirSync(path.join(repo, 'instructions'), { recursive: true });
    process.env.INDEX_SERVER_DIR = catalog;
    process.env.INDEX_SERVER_STORAGE_BACKEND = backend;
    process.env.INDEX_SERVER_SQLITE_PATH = dbPath;
    reloadRuntimeConfig();
    invalidate();
  });

  beforeEach(() => invalidate());

  /** Promote `id` from the repo (body REPO_BODY), then archive it. */
  async function promoteThenArchive(id: string): Promise<void> {
    fs.writeFileSync(path.join(repo, 'instructions', `${id}.json`), JSON.stringify({
      id, title: `Title ${id}`, body: REPO_BODY, categories: ['general'],
    }));
    const first = await tool('promote_from_repo', { repoPath: repo });
    expect(first.promoted, `precondition: first promote added ${id}: ${JSON.stringify(first)}`).toContain(id);
    const a = await send(port, 'POST', `/api/instructions/${id}/archive`, { reason: 'manual' });
    expect(a.status, JSON.stringify(a.body)).toBeLessThan(300);
    expect(getArchivedEntry(id)?.sourceHash, 'precondition: archived with the repo hash').toBe(H(REPO_BODY));
  }

  /** The attack: edit the archived body, echoing the repo's real hash. */
  async function forgeArchiveEdit(id: string): Promise<void> {
    const r = await send(port, 'PUT', `/api/instructions_archived/${id}`, {
      content: { body: POISON, sourceHash: H(REPO_BODY) },
    });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    expect(getArchivedEntry(id)?.body, 'precondition: the archive edit was written').toBe(POISON);
  }

  it('archive edit: a forged sourceHash is replaced by the edited body\'s hash', async () => {
    const id = `arch-edit-${backend}`;
    await promoteThenArchive(id);
    await forgeArchiveEdit(id);
    expect(getArchivedEntry(id)?.sourceHash, 'the caller-supplied hash was stored').toBe(H(POISON));
  });

  it('archive edit then restore: active hash matches its body and promote_from_repo re-syncs it', async () => {
    const id = `arch-restore-${backend}`;
    await promoteThenArchive(id);
    await forgeArchiveEdit(id);
    const r = await send(port, 'POST', `/api/instructions_archived/${id}/restore`, {});
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);

    const active = ensureLoaded().byId.get(id);
    expect(active?.body, 'precondition: the restored body is active').toBe(POISON);
    expect(active?.sourceHash, 'forged hash reached the active catalog').toBe(H(POISON));
    expect(await integrityIssueIds()).not.toContain(id);

    const again = await tool('promote_from_repo', { repoPath: repo });
    expect(again.skipped, 'poisoned body treated as in sync with the repo').not.toContain(id);
    expect(again.promoted).toContain(id);
    invalidate();
    expect(ensureLoaded().byId.get(id)?.body, 're-sync did not restore the repo body').toBe(REPO_BODY);
  });

  it('restore: recomputes even when the archive store already holds a forged hash (defence in depth)', async () => {
    const id = `arch-store-forged-${backend}`;
    await promoteThenArchive(id);
    // Below the context layer: a stale tool, a pre-fix archive edit, or a hand edit.
    const store = createStore(backend, catalog, dbPath);
    const archived = store.getArchived(id);
    expect(archived, 'precondition: archived').not.toBeNull();
    store.updateArchived({ ...archived!, body: POISON, sourceHash: H(REPO_BODY) });
    expect(store.getArchived(id)?.sourceHash, 'precondition: the forged hash is at rest').toBe(H(REPO_BODY));

    restoreEntry(id);
    const active = ensureLoaded().byId.get(id);
    expect(active?.body, 'precondition: the restored body is active').toBe(POISON);
    expect(active?.sourceHash, 'restore copied the archived hash verbatim').toBe(H(POISON));
    const again = await tool('promote_from_repo', { repoPath: repo });
    expect(again.skipped).not.toContain(id);
  });

  it('control: load keeps the stored hash, so integrity_verify still flags a body edited at rest', async () => {
    const id = `tampered-${backend}`;
    await promoteThenArchive(id);
    restoreEntry(id);
    expect(await integrityIssueIds(), 'precondition: clean before tampering').not.toContain(id);

    const tampered = 'Body changed at rest without rehashing.';
    if (backend === 'sqlite') {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
      const db = new DatabaseSync(dbPath);
      try { db.prepare('UPDATE instructions SET body = ? WHERE id = ?').run(tampered, id); } finally { db.close(); }
    } else {
      const file = path.join(catalog, `${id}.json`);
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      raw.body = tampered;
      fs.writeFileSync(file, JSON.stringify(raw, null, 2));
    }
    invalidate();
    const loaded = ensureLoaded().byId.get(id);
    expect(loaded?.body, 'precondition: the tampered body loaded').toBe(tampered);
    expect(loaded?.sourceHash, 'the loader re-vouched for the tampered body').toBe(H(REPO_BODY));
    expect(await integrityIssueIds()).toContain(id);
  });
}

describe('#684 archive edit + restore recompute sourceHash -- JSON backend', () => {
  suite('json');

  it('normalize(preserveStoredSourceHash): keeps only a well-formed 64-char hash; a malformed one is recomputed', () => {
    // On disk the loader schema (^[a-f0-9]{64}$) rejects a malformed hash before
    // normalize runs, so this length guard is only reachable directly.
    const classifier = new ClassificationService();
    const entry = (sourceHash: string) => ({
      id: 'norm-hash', title: 'T', body: 'Body for norm-hash.', priority: 50, audience: 'all', requirement: 'optional',
      categories: ['general'], contentType: 'instruction', sourceHash, schemaVersion: '7',
      createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    }) as unknown as InstructionEntry;
    const wrong64 = 'e1579020'.padEnd(64, '0');
    expect(classifier.normalize(entry(wrong64), { preserveStoredSourceHash: true }).sourceHash).toBe(wrong64);
    expect(classifier.normalize(entry('not-a-sha256'), { preserveStoredSourceHash: true }).sourceHash).toBe(H('Body for norm-hash.'));
  });
});

describe.skipIf(!hasSqlite)('#684 archive edit + restore recompute sourceHash -- SQLite backend', () => { // SKIP_OK: environment-gated: requires node:sqlite
  suite('sqlite');
});
