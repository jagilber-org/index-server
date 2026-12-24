/**
 * Issue #677: keyword search returned zero results for most natural-language
 * queries. The zero-result retry ANDed every whitespace token, stopwords
 * included, as raw substrings. These tests pin the replacement retry
 * (stopwords dropped, word-prefix matching, any-term ranking with an
 * IDF-weighted coverage factor), the exact-id short-circuit and the id
 * tie-breaker. They run the real handler against a small synthetic catalog.
 */
import { describe, it, expect, vi } from 'vitest';
import type { InstructionEntry } from '../../models/instruction';
import { handleInstructionsSearch } from '../../services/handlers.search';

function entry(id: string, title: string, body: string, extra: Partial<InstructionEntry> = {}): InstructionEntry {
  return {
    id, title, body,
    priority: 50, audience: 'all', requirement: 'recommended', categories: [],
    contentType: 'instruction', sourceHash: `h-${id}`, schemaVersion: '1',
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    ...extra,
  } as InstructionEntry;
}

const catalog: InstructionEntry[] = [
  entry('agent-loop-guard', 'Loop guards for autonomous agents',
    'Cap iterations so an agent stops looping forever. Track repeated tool calls and halt on a cycle.'),
  entry('subagent-supervision', 'Supervising spawned workers',
    'When a parent spawns subagents, give each a budget and supervise their exit status.'),
  entry('restart-policy', 'Container restart policy',
    'Start with on-failure restarts. A restart loop usually means a bad start command.'),
  entry('art-asset-pipeline', 'Art asset pipeline',
    'Export art from the design tool and compress the images before upload.'),
  entry('cursor-pagination', 'Paging large lists', 'Return an opaque token for the next page.'),
  entry('cursor-pagination-guide', 'Cursor pagination guide',
    'Cursor pagination beats offset pagination. Cursor pagination keeps pages stable. Cursor pagination everywhere.'),
  entry('dup-b', 'Identical twin entry', 'Twin body text about zebra crossings.'),
  entry('dup-a', 'Identical twin entry', 'Twin body text about zebra crossings.'),
  entry('retry-backoff', 'Retry with backoff',
    'Retry failed requests with exponential backoff and jitter so clients do not retry at once.'),
  entry('retry-mentions', 'Notes', 'retry retry retry retry retry retry retry retry retry retry'),
];

vi.mock('../../services/indexContext', () => ({
  ensureLoaded: () => ({ list: catalog, hash: 'test-hash', byId: new Map(catalog.map(e => [e.id, e])) }),
  incrementUsage: () => undefined,
}));

const ids = (r: { results: { instructionId: string }[] }) => r.results.map(x => x.instructionId);

describe('#677 keyword retry: natural-language queries', () => {
  it('finds an entry for a question phrased in plain English (zero results before #677)', async () => {
    const r = await handleInstructionsSearch({ searchString: 'how do I stop agents looping', mode: 'keyword' });
    expect(r.autoTokenized).toBe(true);
    expect(r.totalMatches).toBeGreaterThan(0);
    expect(ids(r)[0]).toBe('agent-loop-guard');
  });

  it('does not require stopwords such as "and" or "the" to match', async () => {
    const r = await handleInstructionsSearch({ searchString: 'spawning and supervising the subagents', mode: 'keyword' });
    expect(ids(r)[0]).toBe('subagent-supervision');
    expect(r.query.keywords.map(k => k.toLowerCase())).not.toContain('and');
    expect(r.query.keywords.map(k => k.toLowerCase())).not.toContain('the');
  });

  it('matches terms at word starts only: "art" does not match "start" or "restart"', async () => {
    const r = await handleInstructionsSearch({ searchString: 'art workflow tips', mode: 'keyword' });
    expect(ids(r)).toContain('art-asset-pipeline');
    expect(ids(r)).not.toContain('restart-policy');
  });

  it('ranks an entry matching every term above one that repeats a single term', async () => {
    const r = await handleInstructionsSearch({ searchString: 'retry failed requests with jitter please', mode: 'keyword' });
    expect(ids(r)[0]).toBe('retry-backoff');
    expect(ids(r).indexOf('retry-mentions')).toBeGreaterThan(0);
  });

  it('applies the same retry through index_dispatch-style `q` input', async () => {
    const r = await handleInstructionsSearch({ q: 'how do I stop agents looping', mode: 'keyword' } as never);
    expect(ids(r)[0]).toBe('agent-loop-guard');
  });

  it('still returns zero results, with hints, when no term matches', async () => {
    const r = await handleInstructionsSearch({ searchString: 'zzqx wvvk', mode: 'keyword' });
    expect(r.autoTokenized).toBe(true);
    expect(r.totalMatches).toBe(0);
    expect(r.hints?.length).toBeGreaterThan(0);
  });

  it('ORs explicit single-word keyword arrays too (#677 fix list item 2), without marking them auto-tokenized', async () => {
    // Inverted on #791: this row pinned strict AND for keyword arrays ("as before",
    // 0 results). #677's fix list asks for OR with a coverage bonus on the first
    // pass, for keyword lists as well; search677FixList.spec.ts holds the ranking.
    const r = await handleInstructionsSearch({ keywords: ['agent', 'zebra'], mode: 'keyword' });
    expect(ids(r)).toEqual(expect.arrayContaining(['agent-loop-guard', 'dup-a', 'dup-b']));
    expect(r.autoTokenized).toBeUndefined();
  });
});

describe('#677 strict pass: exact id and tie order', () => {
  it('puts the entry whose id equals the query at rank 1', async () => {
    const r = await handleInstructionsSearch({ searchString: 'cursor-pagination', mode: 'keyword' });
    expect(ids(r)[0]).toBe('cursor-pagination');
    expect(ids(r)).toContain('cursor-pagination-guide');
  });

  it('breaks equal scores by id, not by load order', async () => {
    const r = await handleInstructionsSearch({ keywords: ['zebra'], mode: 'keyword' });
    expect(r.results[0].relevanceScore).toBe(r.results[1].relevanceScore);
    expect(ids(r).slice(0, 2)).toEqual(['dup-a', 'dup-b']);
  });
});
