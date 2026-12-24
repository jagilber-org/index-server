/**
 * #677 fix list on #791 (Tank, red-first). The zero-result retry already
 * ranks with word-prefix matching, OR with an IDF-weighted coverage factor,
 * and BM25 IDF. These rows require the FIRST pass, the one every query takes,
 * to do the same, and require the two search tools to agree:
 *  1. word-prefix boundaries on the first pass ("art" must not match "start");
 *  2. OR with a coverage bonus on the first pass, including single-word
 *     keyword lists: an entry that matches every term ranks first;
 *  4. no IDF floor of 1: a term found in every entry adds (almost) nothing,
 *     so it cannot outrank a rare term;
 *  5. #732: index_dispatch search and index_search return the same ids in the
 *     same order for the same arguments (one includeCategories default).
 * They run the real handlers against a small synthetic catalog.
 */
import { describe, it, expect, vi } from 'vitest';
import type { InstructionEntry } from '../../models/instruction';
import { handleInstructionsSearch } from '../../services/handlers.search';
import { instructionActions } from '../../services/handlers/instructions.query';

function entry(id: string, title: string, body: string, extra: Partial<InstructionEntry> = {}): InstructionEntry {
  return {
    id, title, body,
    priority: 50, audience: 'all', requirement: 'recommended', categories: [],
    contentType: 'instruction', sourceHash: `h-${id}`, schemaVersion: '1',
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    ...extra,
  } as InstructionEntry;
}

// Twelve filler entries that all mention "guide", so "guide" is a noise term in this catalog.
const filler = Array.from({ length: 12 }, (_, i) =>
  entry(`filler-${String(i).padStart(2, '0')}`, `Guide number ${i}`, `This guide covers topic ${i}. Guide guide guide.`));

const catalog: InstructionEntry[] = [
  entry('restart-policy', 'Container restart policy', 'Start with on-failure restarts. A restart loop usually means a bad start command.'),
  entry('art-asset-pipeline', 'Art asset pipeline', 'Export art from the design tool and compress the images before upload.'),
  entry('smart-defaults', 'Smart defaults', 'Pick smart defaults; a party of one needs no partition.'),
  entry('alpha-only', 'Alpha notes', 'Everything about the alpha channel.'),
  entry('zebra-only', 'Zebra notes', 'Everything about the zebra crossing.'),
  entry('alpha-and-zebra', 'Alpha meets zebra', 'Where the alpha channel meets the zebra crossing.'),
  entry('quokka-guide', 'Notes', 'One mention of quokka handling.'),
  ...filler,
  entry('cat-only', 'Unrelated title', 'Unrelated body text.', { categories: ['deployment'] }),
];

// Item 4 swaps in its own catalog: the noise term must be in EVERY entry for its true IDF to be near zero.
let active: InstructionEntry[] = catalog;
vi.mock('../../services/indexContext', () => ({
  ensureLoaded: () => ({ list: active, hash: 'test-hash', byId: new Map(active.map(e => [e.id, e])) }),
  incrementUsage: () => undefined,
  getInstructionsDir: () => '/nonexistent-677',
}));

const ids = (r: { results: { instructionId: string }[] }) => r.results.map(x => x.instructionId);

describe('#677 item 1: word-prefix boundaries on the first pass', () => {
  it.each([
    ['keywords', { keywords: ['art'] }],
    ['searchString', { searchString: 'art' }],
  ])('"art" (%s) matches "Art asset pipeline" but not "start", "restart", "smart" or "party"', async (_how, q) => {
    const r = await handleInstructionsSearch({ ...q, mode: 'keyword' } as never);
    expect(r.autoTokenized, 'the first pass found nothing and the retry answered instead').toBeFalsy();
    expect(ids(r), 'a substring inside a word matched').toEqual(['art-asset-pipeline']);
  });
});

describe('#677 item 1: a compound identifier stays one phrase under word matching', () => {
  it('"gc_grace" ranks the entry that contains the identifier above one that only starts a word with "grace"', async () => {
    // Word matching splits gc_grace into "gc" and "grace". Without a phrase term, a strong
    // id/title prefix hit on "grace" (graceful) outranked the entry holding the identifier itself.
    const compound = [
      ...catalog,
      entry('graceful-worker-shutdown', 'Graceful worker shutdown', 'Drain in-flight work and exit gracefully.'),
      entry('tombstone-compaction', 'Tombstone compaction', 'Tombstones are dropped after gc_grace seconds pass.'),
    ];
    active = compound;
    try {
      const r = await handleInstructionsSearch({ keywords: ['gc_grace'], mode: 'keyword' });
      expect(ids(r)[0], 'the entry holding the compound identifier is not first').toBe('tombstone-compaction');
    } finally { active = catalog; }
  });
});

describe('#677 item 2: OR with a coverage bonus on the first pass', () => {
  it('a single-word keyword list is ORed: entries matching either term are returned, the one matching both ranks first', async () => {
    const r = await handleInstructionsSearch({ keywords: ['alpha', 'zebra'], mode: 'keyword' });
    expect(ids(r)[0], 'the entry matching every term is not first').toBe('alpha-and-zebra');
    expect(ids(r).slice(1).sort(), 'entries matching one term were dropped (strict AND)').toEqual(['alpha-only', 'zebra-only']);
  });

  it('a keyword list with no entry matching every term still returns the partial matches, first pass (no retry)', async () => {
    const r = await handleInstructionsSearch({ keywords: ['zebra', 'quokka'], mode: 'keyword' });
    expect(r.autoTokenized).toBeFalsy();
    expect(ids(r).sort()).toEqual(['alpha-and-zebra', 'quokka-guide', 'zebra-only']);
  });
});

describe('#677 item 4: a term in every entry carries no weight (no IDF floor of 1)', () => {
  it('two entries match both terms: the one with more of the rare term wins over the one stuffed with the noise term', async () => {
    // "guide" is in every entry (true IDF ~0); "quokka" is in two. Under the old IDF floor of 1 the noise term
    // still scored like a real word, so id + title + body hits on "guide" outweighed a second "quokka".
    const noise = [
      ...Array.from({ length: 12 }, (_, i) => entry(`noise-${String(i).padStart(2, '0')}`, `Topic ${i}`, `A guide to topic ${i}.`)),
      entry('guide-quokka-heavy', 'Guide guide', 'guide guide guide and one quokka.'),
      entry('quokka-twice', 'Animal care', 'quokka handling and quokka care, per the guide.'),
    ];
    active = noise;
    try {
      const r = await handleInstructionsSearch({ keywords: ['guide', 'quokka'], mode: 'keyword' });
      expect(ids(r).slice(0, 2), 'a noise term found in every entry outranked a second rare-term hit').toEqual(['quokka-twice', 'guide-quokka-heavy']);
    } finally { active = catalog; }
  });
});

describe('#677 item 5 / #732: index_dispatch search and index_search agree', () => {
  it.each([
    ['a category-only match', { keywords: ['deployment'] }],
    ['a plain keyword', { keywords: ['zebra'] }],
    ['a phrase', { searchString: 'alpha zebra' }],
  ])('%s: same ids, same order, same total through both tools', async (_label, args) => {
    const viaSearch = await handleInstructionsSearch({ ...args, mode: 'keyword' } as never);
    const viaDispatch = await instructionActions.search({ ...args, mode: 'keyword' } as never) as { results: { instructionId: string }[]; totalMatches: number };
    expect(ids(viaDispatch), 'the dispatcher answered differently from index_search').toEqual(ids(viaSearch));
    expect(viaDispatch.totalMatches).toBe(viaSearch.totalMatches);
  });
});
