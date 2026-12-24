/**
 * #701 item 5, end to end through index_search mode:'semantic'.
 *
 * The embedder input is title + semanticSummary, never the body. promote used
 * to store a placeholder summary ("<title> — promoted from <repo>") and keep it
 * on re-promotion, so a sentence added to the body was never semantically
 * reachable. Now a placeholder (or body-derived) summary is re-derived from the
 * new body; a hand-set one is kept (its body text is #676's job).
 *
 * The real getInstructionEmbeddings runs (real embeddingTextFor, real text-hash
 * cache) with a deterministic embedder: text mentioning "zebra" -> [1,0,0],
 * anything else -> [0,0,1]. Semantic search keeps only positive cosine scores,
 * so an entry whose embedded text lacks "zebra" cannot match the query.
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const ID = 'issue701-semantic';
const TITLE = 'Storage cluster runbook';
const REPO = 'issue701-repo';
const fake = async (text: string) => new Float32Array(/zebra/i.test(text) ? [1, 0, 0] : [0, 0, 1]);

let invoke: (name: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;
let writeEntry: (e: Record<string, unknown>) => void;
let invalidate: () => void;
let root = '';
let n = 0;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue701-'));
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
  await import('../../services/handlers.search.js');
  await import('../../services/handlers.promote.js');
  const { getHandler } = await import('../../server/registry.js');
  invoke = async (name, params) => {
    const raw = await getHandler(name)!(params) as { content?: Array<{ text: string }> } & Record<string, unknown>;
    const text = raw?.content?.[0]?.text;
    if (!text) return raw;
    const inner = JSON.parse(text) as Record<string, unknown>;
    return (inner.data as Record<string, unknown>) ?? inner;
  };
});

beforeEach(() => {
  fs.rmSync(path.join(root, 'catalog'), { recursive: true, force: true });
  fs.mkdirSync(path.join(root, 'catalog'), { recursive: true });
  fs.rmSync(path.join(root, 'data', 'embeddings.json'), { force: true });
  invalidate();
});

function seed(semanticSummary: string): void {
  writeEntry({
    id: ID, title: TITLE, body: 'Original operating notes for the cluster.', semanticSummary, priority: 50, audience: 'all',
    requirement: 'recommended', categories: ['storage'], contentType: 'instruction', status: 'approved', schemaVersion: '4',
    sourceHash: '', version: '1.0.0', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  });
  invalidate();
}

async function rePromote(body: string): Promise<void> {
  const repo = path.join(root, `repo-${++n}`, REPO);
  fs.mkdirSync(path.join(repo, 'instructions'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'instructions', `${ID}.json`), JSON.stringify({ id: ID, title: TITLE, body }));
  await invoke('promote_from_repo', { repoPath: repo });
  invalidate();
}

async function semanticHits(): Promise<string[]> {
  const r = await invoke('index_search', { keywords: ['zebra migration'], mode: 'semantic', limit: 10 });
  return ((r.results ?? []) as Array<{ instructionId: string }>).map(x => x.instructionId);
}

const NEW_BODY = 'Zebra migration moves every shard to the new rack.\n\nFurther operating detail.';

describe('#701 item 5: a sentence only in the new body becomes semantically reachable', () => {
  it('placeholder summary: re-promoting with a new body makes the new first sentence findable by semantic search', async () => {
    seed(`${TITLE} — promoted from ${REPO}`);
    expect(await semanticHits(), 'precondition: not reachable before the re-promote').not.toContain(ID);
    await rePromote(NEW_BODY);
    expect(await semanticHits(), 'a sentence only in the new body was not semantically reachable after the re-promote').toContain(ID);
  });

  it('hand-set summary: kept on a body change, so the new body sentence is not reachable through the summary (#676 covers body text)', async () => {
    seed('Curated: how operators keep the storage cluster healthy.');
    await rePromote(NEW_BODY);
    expect(await semanticHits(), 'a curated summary was overwritten by a body-derived one').not.toContain(ID);
  });
});
