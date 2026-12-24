/**
 * Unit tests for the #677 any-term ranking helpers (src/services/searchAnyTerm.ts).
 * Handler-level regressions live in searchKeywordAnyTerm.spec.ts.
 */
import { describe, it, expect } from 'vitest';
import type { InstructionEntry } from '../../models/instruction';
import {
  countWordPrefixMatches,
  promoteExactIdMatch,
  rankAnyTerm,
  tokenizeAnyTermQuery,
} from '../../services/searchAnyTerm';

function entry(id: string, title: string, body: string, extra: Partial<InstructionEntry> = {}): InstructionEntry {
  return {
    id, title, body,
    priority: 50, audience: 'all', requirement: 'recommended', categories: [],
    contentType: 'instruction', sourceHash: `h-${id}`, schemaVersion: '1',
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    ...extra,
  } as InstructionEntry;
}

const catalog = [
  entry('retry-backoff', 'Retry with backoff', 'Retry failed requests with exponential backoff and jitter.'),
  entry('retry-mentions', 'Notes', 'retry retry retry retry retry retry retry retry'),
];

describe('searchAnyTerm helpers', () => {
  it('countWordPrefixMatches counts word starts only', () => {
    expect(countWordPrefixMatches('art start restart artifact', 'art')).toBe(2);
    expect(countWordPrefixMatches('', 'art')).toBe(0);
    expect(countWordPrefixMatches('art', '')).toBe(0);
    expect(countWordPrefixMatches('pre art', 'art')).toBe(1);
  });

  it('tokenize drops stopwords, splits id punctuation, dedupes, and caps at 10 tokens', () => {
    const q = tokenizeAnyTermQuery(['How do I roll back a crypto-shredding change and the change'], false);
    expect(q.tokens).toEqual(['roll', 'back', 'crypto-shredding', 'change']);
    expect(q.terms).toEqual(['roll', 'back', 'crypto', 'shredding', 'change']);
    const many = tokenizeAnyTermQuery([Array.from({ length: 14 }, (_, i) => `word${i}`).join(' ')], false);
    expect(many.tokens).toHaveLength(10);
  });

  it('tokenize keeps every token when the query is only stopwords', () => {
    expect(tokenizeAnyTermQuery(['how to do it'], false).terms).toEqual(['how', 'to', 'do', 'it']);
  });

  it('rankAnyTerm: matching more terms beats repeating one, and coverage scales the score', () => {
    const r = rankAnyTerm(catalog, ['retry', 'failed', 'jitter'], { caseSensitive: false, includeCategories: false });
    expect(r.map(x => x.instructionId)).toEqual(['retry-backoff', 'retry-mentions']);
    expect(r[0].termsMatched).toBe(3);
    expect(r[1].termsMatched).toBe(1);
    expect(r[0].matchedFields).toEqual(['id', 'title', 'body']);
  });

  it('rankAnyTerm returns nothing for no terms or no candidates', () => {
    expect(rankAnyTerm(catalog, [], { caseSensitive: false, includeCategories: false })).toEqual([]);
    expect(rankAnyTerm([], ['agent'], { caseSensitive: false, includeCategories: false })).toEqual([]);
  });

  it('rankAnyTerm searches categories only when asked', () => {
    const cat = [entry('tagged', 'Plain title', 'plain body', { categories: ['observability'] })];
    expect(rankAnyTerm(cat, ['observability'], { caseSensitive: false, includeCategories: false })).toEqual([]);
    expect(rankAnyTerm(cat, ['observability'], { caseSensitive: false, includeCategories: true })[0].matchedFields).toEqual(['categories']);
  });

  it('promoteExactIdMatch is a no-op for multi-keyword queries and absent ids', () => {
    const rs = [{ instructionId: 'b' }, { instructionId: 'a' }];
    expect(promoteExactIdMatch(rs, ['a', 'b'], false)).toBe(rs);
    expect(promoteExactIdMatch(rs, ['zzz'], false)).toBe(rs);
    expect(promoteExactIdMatch(rs, ['A'], false).map(r => r.instructionId)).toEqual(['a', 'b']);
    expect(promoteExactIdMatch(rs, ['A'], true)).toBe(rs);
  });
});
