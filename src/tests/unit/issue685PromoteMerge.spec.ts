/**
 * #685 + #701: re-promoting an id the index already holds merges onto it.
 *
 * promote_from_repo used to rebuild every candidate from scratch: version back
 * to 1.0.0, changeLog dropped, owner / semanticSummary / createdAt /
 * sourceWorkspace / riskScore / priorityTier / reviewIntervalDays / extensions
 * replaced or lost, and the repoId pushed into categories. One row per field,
 * so a regression names the field it lost.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';

const ENV = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const p = require('path') as typeof import('path');
  const root = p.join(process.cwd(), 'tmp', `issue685-${process.pid}-${Date.now()}`);
  process.env.INDEX_SERVER_DIR = p.join(root, 'catalog');
  process.env.INDEX_SERVER_MUTATION = '1';
  process.env.INDEX_SERVER_BOOTSTRAP_AUTOCONFIRM = '1';
  return { root };
});

import { ensureLoaded, invalidate, writeEntry } from '../../services/indexContext';
import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import { getHandler } from '../../server/registry';
import { getInstructionEmbeddings, embeddingTextFor } from '../../services/embeddingService';
import type { IEmbeddingStore, EmbeddingCacheData } from '../../services/storage/types';
import type { InstructionEntry } from '../../models/instruction';
import { deriveSemanticSummary } from '../../services/classificationService';
import '../../services/handlers.promote';

const ID = 'issue685-curated';
const REPO = 'issue685-repo';
let n = 0;

/** The curated entry as a human left it: everything a rebuild used to lose. */
const CURATED = {
  title: 'Curated title',
  body: 'Original body.',
  version: '1.2.3',
  changeLog: [
    { version: '1.0.0', changedAt: '2026-01-01T00:00:00.000Z', summary: 'initial import' },
    { version: '1.2.3', changedAt: '2026-03-01T00:00:00.000Z', summary: 'hand edit' },
  ],
  owner: 'jane-curator',
  semanticSummary: 'A hand-written summary that semantic search embeds.',
  createdAt: '2026-01-01T00:00:00.000Z',
  sourceWorkspace: 'original-workspace',
  riskScore: 42,
  priorityTier: 'P1',
  reviewIntervalDays: 14,
  extensions: { team: 'storage', ticket: 'ABC-1' },
  categories: ['curated', 'storage'],
};

function seedCurated(): void {
  writeEntry({
    id: ID, priority: 20, audience: 'all', requirement: 'recommended', contentType: 'instruction',
    status: 'approved', classification: 'internal', schemaVersion: '4', sourceHash: '', updatedAt: CURATED.createdAt,
    primaryCategory: 'curated', ...CURATED,
  } as unknown as InstructionEntry);
  invalidate();
}

/** A repo whose instructions/<ID>.json carries only `extra` beyond id/title/body. */
function repoWithFile(body: string, extra: Record<string, unknown> = {}, title = CURATED.title): string {
  const repo = path.join(ENV.root, `repo-${++n}`, REPO);
  fs.mkdirSync(path.join(repo, 'instructions'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'instructions', `${ID}.json`), JSON.stringify({ id: ID, title, body, ...extra }));
  return repo;
}

/** A repo with only a promotion-map source for ID (no category declared). */
function repoWithMap(content: string): string {
  const repo = path.join(ENV.root, `repo-${++n}`, REPO);
  fs.mkdirSync(path.join(repo, '.specify', 'config'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'docs', 'doc.md'), content);
  fs.writeFileSync(path.join(repo, '.specify', 'config', 'promotion-map.json'),
    JSON.stringify({ sources: [{ path: 'docs/doc.md', id: ID, title: CURATED.title }] }));
  return repo;
}

async function promote(repoPath: string, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const r = await getHandler('promote_from_repo')!({ repoPath, ...extra }) as Record<string, unknown>;
  invalidate();
  return r;
}
const current = (): InstructionEntry => ensureLoaded().byId.get(ID)!;

beforeEach(() => {
  fs.rmSync(path.join(ENV.root, 'catalog'), { recursive: true, force: true });
  fs.mkdirSync(path.join(ENV.root, 'catalog'), { recursive: true });
  reloadRuntimeConfig();
  invalidate();
});

describe('#685/#701: re-promoting an existing id with a changed body keeps every curated field', () => {
  const PRESERVED: Array<keyof typeof CURATED> = [
    'owner', 'semanticSummary', 'createdAt', 'sourceWorkspace', 'riskScore', 'priorityTier', 'reviewIntervalDays', 'extensions', 'categories',
  ];
  let after: InstructionEntry;
  beforeEach(async () => {
    seedCurated();
    const r = await promote(repoWithFile('A rewritten body from the repo.'));
    expect(r.promoted, 'precondition: the entry was re-promoted').toEqual([ID]);
    after = current();
    expect(after.body, 'precondition: the new body landed').toBe('A rewritten body from the repo.');
  });

  for (const field of PRESERVED) {
    it(`keeps ${field}`, () => {
      expect(after[field as keyof InstructionEntry], `${field} was overwritten by the re-promote`).toEqual(CURATED[field]);
    });
  }

  it('bumps the patch version instead of resetting to 1.0.0', () => {
    expect(after.version).toBe('1.2.4');
  });

  it('keeps the changeLog and appends one entry for the new version', () => {
    expect(after.changeLog?.slice(0, 2), 'the existing changeLog was dropped').toEqual(CURATED.changeLog);
    expect(after.changeLog).toHaveLength(3);
    expect(after.changeLog?.[2]).toMatchObject({ version: '1.2.4', summary: expect.stringContaining('promote_from_repo') });
  });

  it('does not inject the repoId into categories', () => {
    expect(after.categories).not.toContain(REPO);
  });
});

describe('#685/#701: other promote paths', () => {
  it('a promotion-map source (body only) merges too: curated fields kept, patch bumped, no repoId category', async () => {
    seedCurated();
    await promote(repoWithMap('Map-sourced new body.'));
    const e = current();
    expect(e.body).toBe('Map-sourced new body.');
    expect(e.version).toBe('1.2.4');
    expect(e.owner).toBe(CURATED.owner);
    expect(e.semanticSummary).toBe(CURATED.semanticSummary);
    expect(e.extensions).toEqual(CURATED.extensions);
    expect(e.categories, 'categories replaced although the source declared none').toEqual(CURATED.categories);
  });

  it('fields the source DOES supply win, and a supplied version is used as-is (no extra bump)', async () => {
    seedCurated();
    await promote(repoWithFile('Body v2.', { version: '2.0.0', owner: 'new-owner', extensions: { team: 'search' } }));
    const e = current();
    expect(e.version).toBe('2.0.0');
    expect(e.owner).toBe('new-owner');
    expect(e.extensions).toEqual({ team: 'search' });
    expect(e.riskScore, 'an unsupplied field was still lost').toBe(CURATED.riskScore);
  });

  it('force with an unchanged body: no version bump, no changeLog entry, metadata kept', async () => {
    seedCurated();
    await promote(repoWithFile(CURATED.body), { force: true });
    const e = current();
    expect(e.version).toBe(CURATED.version);
    expect(e.changeLog).toEqual(CURATED.changeLog);
    expect(e.owner).toBe(CURATED.owner);
  });

  it('a NEW id from a file keeps the extensions and metadata the file supplies, without a repoId category', async () => {
    await promote(repoWithFile('Fresh body.', { extensions: { a: 1 }, riskScore: 7, priorityTier: 'P2', reviewIntervalDays: 30 }));
    const e = current();
    expect(e.extensions).toEqual({ a: 1 });
    expect(e.riskScore).toBe(7);
    expect(e.priorityTier).toBe('P2');
    expect(e.reviewIntervalDays).toBe(30);
    expect(e.categories).not.toContain(REPO);
    expect(e.sourceWorkspace, 'provenance is recorded on first promote').toBe(REPO);
  });
});

// Dedup used to compare only the body hash, so a source that changed just its
// supplied metadata was skipped and the change dropped. Skip only when the
// merge persists nothing new.
describe('#685: dedup skips only when the merge changes nothing', () => {
  it('an unchanged source is skipped and nothing is written', async () => {
    seedCurated();
    const before = structuredClone(current());
    const r = await promote(repoWithFile(CURATED.body));
    expect(r.skipped, 'an unchanged source was re-promoted').toEqual([ID]);
    expect(r.promoted).toEqual([]);
    expect(current().updatedAt, 'an unchanged source wrote the entry').toBe(before.updatedAt);
  });

  it('the same body with a new supplied priority is applied, with no version bump and no changeLog entry', async () => {
    seedCurated();
    const r = await promote(repoWithFile(CURATED.body, { priority: 5 }));
    expect(r.promoted, 'a priority-only change in the source was skipped').toEqual([ID]);
    const e = current();
    expect(e.priority).toBe(5);
    expect(e.version, 'a metadata-only change bumped the version').toBe(CURATED.version);
    expect(e.changeLog, 'a metadata-only change appended a changeLog entry').toEqual(CURATED.changeLog);
    expect(e.owner).toBe(CURATED.owner);
  });

  it('the same body with a new supplied owner is applied; promoting that source again is skipped', async () => {
    seedCurated();
    const repo = repoWithFile(CURATED.body, { owner: 'new-owner' });
    expect((await promote(repo)).promoted, 'an owner-only change in the source was skipped').toEqual([ID]);
    expect(current().owner).toBe('new-owner');
    expect((await promote(repo)).skipped, 'the now-applied source was re-promoted').toEqual([ID]);
  });

  it('a same-body priority change re-embeds nothing (priority is not embedded)', async () => {
    seedCurated();
    const store = (() => { let d: EmbeddingCacheData | null = null; return { load: () => d, save: (x: EmbeddingCacheData) => { d = JSON.parse(JSON.stringify(x)); }, search: () => [], close: () => {} } as IEmbeddingStore; })();
    const calls: string[] = [];
    const run = async () => { const s = ensureLoaded(); return getInstructionEmbeddings(s.list, s.hash, ENV.root, 'm', ENV.root, 'cpu', false, async (t: string) => { calls.push(t); return new Float32Array([t.length % 7, 1, 0]); }, store); };
    await run();
    calls.length = 0;
    expect((await promote(repoWithFile(CURATED.body, { priority: 5 }))).promoted).toEqual([ID]);
    await run();
    expect(calls, 'a priority-only change re-embedded the entry').toEqual([]);
  });
});

// #701 item 5: a summary nobody wrote is re-derived from the new body; a
// hand-set one is kept (the CURATED rows above already pin "kept").
describe('#701: placeholder and derived summaries follow the body; hand-set ones are kept', () => {
  const NEW = 'Zebra migration moves every shard to the new rack.\n\nMore detail.';
  function seedWithSummary(semanticSummary: string): void {
    writeEntry({
      id: ID, priority: 20, audience: 'all', requirement: 'recommended', contentType: 'instruction', status: 'approved',
      classification: 'internal', schemaVersion: '4', sourceHash: '', updatedAt: CURATED.createdAt, primaryCategory: 'curated',
      ...CURATED, semanticSummary,
    } as unknown as InstructionEntry);
    invalidate();
  }

  it('a promote placeholder summary is re-derived from the new body', async () => {
    seedWithSummary(`${CURATED.title} — promoted from ${REPO}`);
    await promote(repoWithFile(NEW));
    expect(current().semanticSummary).toBe(deriveSemanticSummary(NEW, CURATED.title));
  });

  it('a summary derived from the old body is re-derived from the new body', async () => {
    seedWithSummary(deriveSemanticSummary(CURATED.body, CURATED.title));
    await promote(repoWithFile(NEW));
    expect(current().semanticSummary).toBe(deriveSemanticSummary(NEW, CURATED.title));
  });

  it('a placeholder summary re-derived on promote yields a new vector', async () => {
    seedWithSummary(`${CURATED.title} — promoted from ${REPO}`);
    const store = (() => { let d: EmbeddingCacheData | null = null; return { load: () => d, save: (x: EmbeddingCacheData) => { d = JSON.parse(JSON.stringify(x)); }, search: () => [], close: () => {} } as IEmbeddingStore; })();
    const calls: string[] = [];
    const run = async () => { const s = ensureLoaded(); return getInstructionEmbeddings(s.list, s.hash, ENV.root, 'm', ENV.root, 'cpu', false, async (t: string) => { calls.push(t); return new Float32Array([t.length % 7, 1, 0]); }, store); };
    await run();
    calls.length = 0;
    await promote(repoWithFile(NEW));
    await run();
    expect(calls, 'the re-derived summary was not re-embedded').toContain(embeddingTextFor({ title: CURATED.title, semanticSummary: deriveSemanticSummary(NEW, CURATED.title) }));
  });

  it('a first promotion with no source summary derives it from the body, not a placeholder', async () => {
    await promote(repoWithFile(NEW));
    expect(current().semanticSummary).toBe(deriveSemanticSummary(NEW, CURATED.title));
  });
});

// The embedder input is title + semanticSummary, not the body (#716,
// embeddingTextFor). So a promote that changes the embedded text must yield a
// new vector on the next computation, and a body-only promote must not
// re-embed unchanged text. #716's text-hash key does both; these rows pin it.
describe('#701: the vector follows the embedded text after a promote', () => {
  function memoryStore(): IEmbeddingStore {
    let data: EmbeddingCacheData | null = null;
    return { load: () => data, save: d => { data = JSON.parse(JSON.stringify(d)); }, search: () => [], close: () => {} };
  }
  async function embedAll(store: IEmbeddingStore, calls: string[]): Promise<Record<string, Float32Array>> {
    const state = ensureLoaded();
    const embedFn = async (text: string) => { calls.push(text); return new Float32Array([text.length % 7, 1, 0]); };
    return getInstructionEmbeddings(state.list, state.hash, ENV.root, 'test-model', ENV.root, 'cpu', false, embedFn, store);
  }

  it('a promote that changes the title produces a new vector for that entry on the next computation', async () => {
    seedCurated();
    const store = memoryStore(), calls: string[] = [];
    const before = await embedAll(store, calls);
    calls.length = 0;
    await promote(repoWithFile('Body after.', {}, 'A new curated title'));
    const after = await embedAll(store, calls);
    const want = embeddingTextFor({ title: 'A new curated title', semanticSummary: CURATED.semanticSummary });
    expect(calls, 'the changed embedded text was not re-embedded').toContain(want);
    expect(Array.from(after[ID]), 'the stored vector did not change').not.toEqual(Array.from(before[ID]));
  });

  it('a body-only promote keeps the vector (the body is not embedded), so nothing is re-embedded for that entry', async () => {
    seedCurated();
    const store = memoryStore(), calls: string[] = [];
    await embedAll(store, calls);
    calls.length = 0;
    await promote(repoWithFile('Only the body changed.'));
    await embedAll(store, calls);
    expect(calls, 'unchanged embedded text was re-embedded').not.toContain(embeddingTextFor({ title: CURATED.title, semanticSummary: CURATED.semanticSummary }));
  });
});
