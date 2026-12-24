/**
 * #685/#701 end to end (Tank's rows; the merge contract itself is in
 * issue685PromoteMerge.spec.ts and issue701PromoteSemanticReach.spec.ts).
 *
 * Everything goes through the real tool handlers (promote_from_repo,
 * index_search mode:'semantic', index_dispatch get) and the real dashboard
 * PUT /api/instructions/:name route, against a catalog in a temp dir. The
 * embedder is deterministic, as in the #701 spec: text mentioning "quokka"
 * embeds as [1,0,0] and anything else as [0,0,1], so an entry is a semantic
 * hit for "quokka" only if its embedded text (title + semanticSummary)
 * mentions it.
 *
 *  (a) the issue's live repro: a curated entry; a re-promote whose source adds
 *      a distinctive sentence to the summary; the semantic hit appears and
 *      every curated field survives (read back through index_dispatch get).
 *  (b) the dashboard PUT workaround stays equivalent: PUT the full entry, then
 *      promote: an unchanged body changes nothing; a changed body changes only
 *      what a body change should.
 *  (c) dedup: an unchanged source is skipped without force and the catalog
 *      file stays byte-identical.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';

const ID = 'issue685-e2e';
const REPO = 'issue685-e2e-repo';
const fake = async (text: string) => new Float32Array(/quokka/i.test(text) ? [1, 0, 0] : [0, 0, 1]);

/** The curated entry as a human left it. */
const CURATED = {
  title: 'Shard rebalancing runbook',
  body: 'Original operating notes for shard rebalancing.',
  semanticSummary: 'How operators rebalance shards safely.',
  version: '1.2.3',
  changeLog: [
    { version: '1.0.0', changedAt: '2026-01-01T00:00:00.000Z', summary: 'initial import' },
    { version: '1.2.3', changedAt: '2026-03-01T00:00:00.000Z', summary: 'hand edit' },
  ],
  owner: 'jane-curator',
  createdAt: '2026-01-01T00:00:00.000Z',
  sourceWorkspace: 'original-workspace',
  riskScore: 42,
  priorityTier: 'P1',
  reviewIntervalDays: 14,
  extensions: { team: 'storage', ticket: 'ABC-1' },
  categories: ['curated', 'storage'],
};
/** Fields a re-promote must never change unless the source supplies them. */
const CURATED_FIELDS = ['owner', 'createdAt', 'sourceWorkspace', 'riskScore', 'priorityTier', 'reviewIntervalDays', 'extensions', 'categories'] as const;

let root = '';
let n = 0;
let invoke: (name: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;
let writeEntry: (e: Record<string, unknown>) => void;
let invalidate: () => void;
let server: Server;
let base = '';

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue685-e2e-'));
  Object.assign(process.env, {
    INDEX_SERVER_DIR: path.join(root, 'catalog'),
    INDEX_SERVER_STATE_DIR: path.join(root, 'state'),
    INDEX_SERVER_EMBEDDING_PATH: path.join(root, 'data', 'embeddings.json'),
    INDEX_SERVER_SEMANTIC_ENABLED: '1',
    INDEX_SERVER_MUTATION: '1',
    INDEX_SERVER_STORAGE_BACKEND: 'json',
    INDEX_SERVER_SQLITE_VEC_ENABLED: '0',
    INDEX_SERVER_BOOTSTRAP_AUTOCONFIRM: '1',
  });
  fs.mkdirSync(path.join(root, 'catalog'), { recursive: true });
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  vi.doMock('../../services/embeddingService', async (importOriginal) => {
    const original = await importOriginal() as typeof import('../../services/embeddingService');
    return {
      ...original,
      embedText: vi.fn(fake),
      getInstructionEmbeddings: vi.fn((instr: Parameters<typeof original.getInstructionEmbeddings>[0], hash: string, p: string, m: string, c: string, d?: string, l?: boolean, _fn?: unknown, store?: Parameters<typeof original.getInstructionEmbeddings>[8]) =>
        original.getInstructionEmbeddings(instr, hash, p, m, c, d, l, fake, store!)),
    };
  });
  const { reloadRuntimeConfig } = await import('../../config/runtimeConfig.js');
  reloadRuntimeConfig();
  const ctx = await import('../../services/indexContext.js');
  writeEntry = ctx.writeEntry as unknown as (e: Record<string, unknown>) => void;
  invalidate = ctx.invalidate;
  // @ts-expect-error dynamic side-effect import registers every tool handler
  await import('../../services/toolHandlers');
  const { getHandler } = await import('../../server/registry.js');
  invoke = async (name, params) => {
    const raw = await getHandler(name)!(params) as { content?: Array<{ text: string }> } & Record<string, unknown>;
    const text = raw?.content?.[0]?.text;
    if (!text) return raw;
    const inner = JSON.parse(text) as Record<string, unknown>;
    return (inner.data as Record<string, unknown>) ?? inner;
  };

  const { createInstructionsRoutes } = await import('../../dashboard/server/routes/instructions.routes.js');
  const { ensureLoadedMiddleware } = await import('../../dashboard/server/middleware/ensureLoadedMiddleware.js');
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use('/api', ensureLoadedMiddleware, createInstructionsRoutes());
  server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise(r => server.close(r));
  fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  fs.rmSync(path.join(root, 'catalog'), { recursive: true, force: true });
  fs.mkdirSync(path.join(root, 'catalog'), { recursive: true });
  fs.rmSync(path.join(root, 'data', 'embeddings.json'), { force: true });
  invalidate();
});

function seedCurated(): void {
  writeEntry({
    id: ID, priority: 20, audience: 'all', requirement: 'recommended', contentType: 'instruction',
    status: 'approved', classification: 'internal', schemaVersion: '4', sourceHash: '', updatedAt: CURATED.createdAt,
    primaryCategory: 'curated', ...CURATED,
  });
  invalidate();
}

/** A repo whose instructions/<ID>.json supplies id/title/body plus `extra`. */
function repoWithFile(body: string, extra: Record<string, unknown> = {}): string {
  const repo = path.join(root, `repo-${++n}`, REPO);
  fs.mkdirSync(path.join(repo, 'instructions'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'instructions', `${ID}.json`), JSON.stringify({ id: ID, title: CURATED.title, body, ...extra }));
  return repo;
}

async function promote(repoPath: string, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const r = await invoke('promote_from_repo', { repoPath, ...extra });
  invalidate();
  return r;
}

/**
 * The entry as an MCP client reads it: a deep copy. In-process the dispatcher
 * returns a live reference into the index state, which a later write updates
 * in place (measured: a `before` taken this way already showed the new body),
 * so a before/after comparison without the copy would be vacuous.
 */
async function get(): Promise<Record<string, unknown>> {
  const r = await invoke('index_dispatch', { action: 'get', id: ID });
  return structuredClone((r.item ?? r.entry ?? r) as Record<string, unknown>);
}

async function semanticHits(): Promise<string[]> {
  const r = await invoke('index_search', { keywords: ['quokka rebalancing'], mode: 'semantic', limit: 10 });
  return ((r.results ?? []) as Array<{ instructionId: string }>).map(x => x.instructionId);
}

const catalogFile = () => path.join(root, 'catalog', `${ID}.json`);
const fileSha = () => crypto.createHash('sha256').update(fs.readFileSync(catalogFile())).digest('hex');
const pick = (e: Record<string, unknown>, keys: readonly string[]) => Object.fromEntries(keys.map(k => [k, e[k]]));

const NEW_SUMMARY = 'Quokka rebalancing moves every shard without downtime.';

describe('#685/#701 (a): the live repro, through the MCP tools and semantic index_search', () => {
  it('a re-promote that adds a distinctive sentence to the summary (body changed too): the semantic hit appears and every curated field survives', async () => {
    seedCurated();
    const before = await get();
    expect(await semanticHits(), 'precondition: not a semantic hit before the re-promote').not.toContain(ID);

    const r = await promote(repoWithFile('Rewritten operating notes for shard rebalancing.', { semanticSummary: NEW_SUMMARY }));
    expect(r.promoted, 'precondition: re-promoted').toEqual([ID]);
    const after = await get();

    expect(await semanticHits(), 'the new summary sentence is not semantically reachable after the re-promote').toContain(ID);
    expect(after.semanticSummary).toBe(NEW_SUMMARY);
    expect(pick(after, CURATED_FIELDS), 'a curated field was lost or overwritten by the re-promote').toEqual(pick(before, CURATED_FIELDS));
    expect(after.version, 'version was reset or not bumped').toBe('1.2.4');
    expect((after.changeLog as unknown[]).length, 'changeLog was not kept and appended to').toBe(CURATED.changeLog.length + 1);
    expect(after.categories as string[], 'the repoId was injected as a category').not.toContain(REPO);
  });

  it('a re-promote that changes ONLY the summary (body identical) also reaches semantic search', async () => {
    seedCurated();
    const before = await get();
    const r = await promote(repoWithFile(CURATED.body, { semanticSummary: NEW_SUMMARY }));
    const after = await get();
    expect({ promoted: r.promoted, skipped: r.skipped, semanticSummary: after.semanticSummary },
      'a summary-only change in the source was dropped (dedup compares the body hash only)')
      .toEqual({ promoted: [ID], skipped: [], semanticSummary: NEW_SUMMARY });
    expect(await semanticHits()).toContain(ID);
    expect(pick(after, CURATED_FIELDS)).toEqual(pick(before, CURATED_FIELDS));
    // Morpheus's ruling: a metadata-only change applies with no version bump and no changeLog entry.
    expect(after.version, 'a metadata-only promote bumped the version').toBe(before.version);
    expect(after.changeLog, 'a metadata-only promote appended to the changeLog').toEqual(before.changeLog);
  });
});

describe('#685/#701 (a2): the promotion-map path with a placeholder summary', () => {
  /** A repo whose only source for ID is docs/doc.md, through .specify/config/promotion-map.json. */
  function repoWithMap(content: string): string {
    const repo = path.join(root, `repo-${++n}`, REPO);
    fs.mkdirSync(path.join(repo, '.specify', 'config'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'docs', 'doc.md'), content);
    fs.writeFileSync(path.join(repo, '.specify', 'config', 'promotion-map.json'),
      JSON.stringify({ sources: [{ path: 'docs/doc.md', id: ID, title: CURATED.title }] }));
    return repo;
  }

  it('an entry still carrying the promote placeholder summary: a map re-promote with a new body makes its first prose line a semantic hit, curated fields kept', async () => {
    const placeholder = `${CURATED.title} — promoted from ${REPO}`;
    writeEntry({
      id: ID, priority: 20, audience: 'all', requirement: 'recommended', contentType: 'instruction',
      status: 'approved', classification: 'internal', schemaVersion: '4', sourceHash: '', updatedAt: CURATED.createdAt,
      primaryCategory: 'curated', ...CURATED, semanticSummary: placeholder,
    });
    invalidate();
    const before = await get();
    expect(await semanticHits(), 'precondition: not a semantic hit before the re-promote').not.toContain(ID);

    const r = await promote(repoWithMap('Quokka rebalancing moves every shard without downtime.\n\nFurther operating detail.'));
    expect(r.promoted, 'precondition: the map source re-promoted the entry').toEqual([ID]);
    const after = await get();

    expect(after.semanticSummary, 'the placeholder summary was not re-derived from the new body').not.toBe(placeholder);
    expect(await semanticHits(), 'the new body\'s first prose line is not semantically reachable after a map re-promote').toContain(ID);
    expect(pick(after, CURATED_FIELDS), 'a curated field was lost through the map path').toEqual(pick(before, CURATED_FIELDS));
    expect(after.categories as string[]).not.toContain(REPO);
  });
});

describe('#685/#701 (b): the dashboard PUT workaround stays equivalent', () => {
  /** The issue's workaround: PUT the full entry through the dashboard. */
  async function putFull(): Promise<void> {
    const full = await get();
    const res = await fetch(`${base}/api/instructions/${ID}`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: full }),
    });
    expect(res.status, `PUT failed: ${await res.clone().text()}`).toBe(200);
    invalidate();
  }

  it('PUT, then promote with the same body: skipped, and the catalog file is byte-identical', async () => {
    seedCurated();
    await putFull();
    const sha = fileSha();
    const r = await promote(repoWithFile(CURATED.body));
    expect(r.skipped, 'an unchanged body after a PUT was re-promoted').toEqual([ID]);
    expect(fileSha(), 'promote rewrote an entry it reported as skipped').toBe(sha);
  });

  it('PUT, then promote with a new body: only body, sourceHash, version, changeLog, updatedAt and contentRevision change', async () => {
    seedCurated();
    await putFull();
    const before = await get();
    const r = await promote(repoWithFile('A new body after the dashboard edit.'));
    expect(r.promoted).toEqual([ID]);
    const after = await get();
    // contentRevision (#682) bumps exactly once for the content change; asserted below.
    const allowed = new Set(['body', 'sourceHash', 'version', 'changeLog', 'updatedAt', 'contentRevision']);
    // Usage counters move because get() itself records a retrieval (auto usage
    // tracking), not because of the promote; measured: exactly these four.
    const usage = new Set(['lastRetrievedAt', 'lastUsedAt', 'retrievedCount', 'usageCount']);
    const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])]
      .filter(k => !usage.has(k))
      .filter(k => JSON.stringify(before[k]) !== JSON.stringify(after[k]))
      .sort();
    expect(changed.filter(k => !allowed.has(k)), 'promote changed fields a body change should not touch').toEqual([]);
    expect(changed, 'precondition: the body change landed').toContain('body');
    expect(after.contentRevision, 'a promoted body change bumps contentRevision by exactly one').toBe((before.contentRevision as number) + 1);
  });
});

describe('#685/#701 (c): dedup without force', () => {
  it('promoting the same unchanged source twice: the second is skipped, the file stays byte-identical, the version does not move', async () => {
    seedCurated();
    const repo = repoWithFile('Rewritten operating notes for shard rebalancing.');
    expect((await promote(repo)).promoted, 'precondition: the first promote applied the new body').toEqual([ID]);
    const sha = fileSha();
    const version = (await get()).version;

    const r = await promote(repo);

    expect({ promoted: r.promoted, skipped: r.skipped }, 'an unchanged source was re-promoted without force').toEqual({ promoted: [], skipped: [ID] });
    expect(fileSha(), 'a skipped promote rewrote the catalog file').toBe(sha);
    expect((await get()).version).toBe(version);
  });

  it('control: the same second promote with force does write', async () => {
    seedCurated();
    const repo = repoWithFile('Rewritten operating notes for shard rebalancing.');
    await promote(repo);
    const r = await promote(repo, { force: true });
    expect(r.promoted, 'control: force did not re-promote, so the dedup row is vacuous').toEqual([ID]);
  });
});
