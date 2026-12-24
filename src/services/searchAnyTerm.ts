/**
 * Any-term keyword ranking for the zero-result retry of `index_search`
 * keyword mode (issue #677).
 *
 * The first keyword pass in handlers.search.ts is strict: a phrase passed as
 * `searchString`/`q` is one substring, and several keywords are ANDed. A
 * natural-language query therefore usually matches nothing. The old retry
 * split the phrase on whitespace and ANDed every token, stopwords included,
 * as raw substrings, so "how do I stop agents looping" needed every entry to
 * contain "how", "do", "i", ... and still returned nothing.
 *
 * This module is the replacement retry:
 * - tokenize the phrase, drop English stopwords (unless that leaves nothing)
 * - match each term at a word-prefix boundary ("art" matches "artifact",
 *   not "start"), on the same normalized text the first pass uses
 * - rank by BM25 (k1 1.2, b 0.75) over id/title/summary/body(/categories),
 *   multiplied by the IDF-weighted share of query terms the entry matched,
 *   so an entry matching every term outranks one that matches a few
 * - ties broken by id, so equal scores have a stable order
 *
 * Constants are textbook BM25 defaults, not values fitted to the eval set.
 */

import type { InstructionEntry } from '../models/instruction';

/** Tokens kept from one phrase: the same 10 as the keywords cap and the old retry. */
export const MAX_ANY_TERM_TOKENS = 10;

const BM25_K1 = 1.2;
const BM25_B = 0.75;

// Relative weight of a term hit in each field. A title or id hit says more
// about what an entry is than one body mention does.
const FIELD_WEIGHTS = { id: 3, title: 3, semanticSummary: 2, body: 1, categories: 1.5 } as const;
type AnyTermField = keyof typeof FIELD_WEIGHTS;

/**
 * English function words that carry no topic. Kept short and generic on
 * purpose: words that can be a topic in an engineering catalog (e.g. "up",
 * "down", "off", "new", "first") are not here.
 */
export const STOPWORDS: ReadonlySet<string> = new Set([
  'a', 'about', 'after', 'again', 'all', 'also', 'am', 'an', 'and', 'any', 'are', 'as', 'at',
  'be', 'because', 'been', 'before', 'being', 'between', 'both', 'but', 'by',
  'can', 'could', 'did', 'do', 'does', 'doing', 'each', 'for', 'from',
  'had', 'has', 'have', 'having', 'he', 'her', 'here', 'hers', 'him', 'his', 'how',
  'i', 'if', 'in', 'into', 'is', 'it', 'its', 'itself', 'just', 'me', 'might', 'more', 'most', 'must', 'my',
  'no', 'nor', 'not', 'of', 'on', 'once', 'only', 'or', 'other', 'our', 'ours', 'out', 'over', 'own',
  'same', 'shall', 'she', 'should', 'so', 'some', 'such',
  'than', 'that', 'the', 'their', 'theirs', 'them', 'then', 'there', 'these', 'they', 'this', 'those',
  'through', 'to', 'too', 'under', 'until', 'very', 'was', 'we', 'were', 'what', 'when', 'where',
  'which', 'while', 'who', 'whom', 'why', 'will', 'with', 'without', 'would', 'you', 'your', 'yours',
]);

/**
 * Same normalization as the first keyword pass: strip diacritics, turn
 * id/path punctuation into spaces, collapse whitespace, and lowercase unless
 * the search is case-sensitive.
 */
export function normalizeSearchText(text: string, caseSensitive: boolean): string {
  const normalized = text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[-_/\\.:]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return caseSensitive ? normalized : normalized.toLowerCase();
}

export interface AnyTermQuery {
  /** Tokens as the caller wrote them (stopwords removed); echoed in `query.keywords`. */
  tokens: string[];
  /** Normalized match terms derived from `tokens`, deduplicated. */
  terms: string[];
  /**
   * Tokens that normalize to several parts (an identifier such as `gc_grace`
   * or `auto-bump-test`), as the normalized adjacent phrase. Ranked as extra
   * terms so the entry holding the identifier outranks one that matches a
   * single part; they do not count toward coverage.
   */
  phrases: string[];
}

/**
 * Split phrase keywords into tokens and match terms. Stopwords are dropped
 * unless every token is a stopword, in which case all tokens are kept so a
 * query such as "how to" still searches for something.
 */
export function tokenizeAnyTermQuery(keywords: string[], caseSensitive: boolean): AnyTermQuery {
  const raw = keywords.flatMap(k => k.split(/\s+/)).map(t => t.trim()).filter(t => t.length > 0);
  const termsOf = (token: string) => normalizeSearchText(token, caseSensitive).split(' ').filter(t => t.length > 0);
  const isStopword = (token: string) => {
    const parts = normalizeSearchText(token, false).split(' ').filter(Boolean);
    return parts.length > 0 && parts.every(p => STOPWORDS.has(p));
  };
  const content = raw.filter(t => !isStopword(t));
  const chosen = content.length > 0 ? content : raw;

  const tokens: string[] = [];
  const seenTokens = new Set<string>();
  for (const t of chosen) {
    const key = normalizeSearchText(t, caseSensitive);
    if (!key || seenTokens.has(key)) continue;
    seenTokens.add(key);
    tokens.push(t);
    if (tokens.length >= MAX_ANY_TERM_TOKENS) break;
  }

  const all = [...new Set(tokens.flatMap(termsOf))];
  // A token such as "how-to" or "state-of-the-art" splits into parts; drop
  // the stopword parts too, unless that would leave no term at all.
  const contentTerms = all.filter(term => !STOPWORDS.has(term.toLowerCase()));
  const phrases = [...new Set(tokens.map(termsOf).filter(parts => parts.length > 1).map(parts => parts.join(' ')))];
  return { tokens, terms: contentTerms.length > 0 ? contentTerms : all, phrases };
}

const WORD_CHAR = /[\p{L}\p{N}]/u;
const NON_WORD_RUN = /[^\p{L}\p{N}]+/u;

/** The words the ranker sees in `text` (case-insensitive): normalized, split at every non-letter, non-digit. */
export function rankerWords(text: string): string[] {
  return normalizeSearchText(text, false).split(NON_WORD_RUN).filter(w => w.length > 0);
}

/**
 * Count occurrences of `term` in `text` that start a word: at the start of the
 * text or right after a non-letter, non-digit character. `text` and `term`
 * must already be normalized the same way.
 */
export function countWordPrefixMatches(text: string, term: string): number {
  if (!term || !text) return 0;
  let count = 0;
  let from = 0;
  while (from <= text.length - term.length) {
    const idx = text.indexOf(term, from);
    if (idx === -1) break;
    if (idx === 0 || !WORD_CHAR.test(text[idx - 1])) count++;
    from = idx + 1;
  }
  return count;
}

function wordCount(text: string): number {
  return text ? text.split(' ').length : 0;
}

/**
 * Corpus statistics for {@link rankAnyTerm} when it ranks a narrowed candidate
 * set (the SQLite FTS5 filter, searchFtsFilter.ts): the whole catalog's size
 * and its average normalized body length. Document frequencies are still
 * counted over the candidates, which is exact because a narrowed set holds
 * every entry that matches a term. With them the scores equal those of ranking
 * the whole catalog in memory.
 */
export interface AnyTermStats { n: number; avgBodyWords: number }

/** The terms rankAnyTerm scores, in order: the query terms, then phrases that are not already a term. */
export function scoredTerms(terms: string[], phrases: string[]): string[] {
  return [...terms, ...phrases.filter(p => !terms.includes(p))];
}

const bodyWordsCache = new WeakMap<InstructionEntry, number>();
/** Normalized body word count (cached per entry object). Case does not change the count. */
function bodyWords(e: InstructionEntry): number {
  let n = bodyWordsCache.get(e);
  if (n === undefined) { n = wordCount(normalizeSearchText(e.body || '', false)); bodyWordsCache.set(e, n); }
  return n;
}

/** Average normalized body length over `entries`, as rankAnyTerm computes it (at least 1). */
export function averageBodyWords(entries: InstructionEntry[]): number {
  return entries.length ? Math.max(1, entries.reduce((sum, e) => sum + bodyWords(e), 0) / entries.length) : 1;
}

const FTS_TOKEN = /^[\p{L}\p{N}]+$/u;
/**
 * The FTS5 query for `term` (a word, or a phrase of words separated by
 * spaces): it matches every FTS-exact entry (ftsTokenParity.ts) in which
 * `term` occurs at a word start in an indexed field, and may match more, which
 * the ranker then drops. Null when a word is not plain letters/digits: FTS5
 * would tokenize it differently from normalizeSearchText, so the caller ranks
 * in memory instead.
 */
export function ftsQueryFor(term: string, includeCategories: boolean): string | null {
  const words = term.split(' ');
  if (words.length === 0 || words.some(w => !FTS_TOKEN.test(w))) return null;
  const cols = includeCategories ? '{id title semantic_summary body categories}' : '{id title semantic_summary body}';
  return `${cols} : "${words.join(' ')}"*`;
}

interface PreparedEntry {
  id: string;
  fields: Record<AnyTermField, string>;
  bodyWords: number;
}

export interface AnyTermResult {
  instructionId: string;
  relevanceScore: number;
  matchedFields: string[];
  termsMatched: number;
}

/**
 * Rank `candidates` for `terms` (from {@link tokenizeAnyTermQuery}). Entries
 * that match no term are left out. Results are sorted by score descending,
 * then id ascending.
 */
export function rankAnyTerm(
  candidates: InstructionEntry[],
  terms: string[],
  opts: { caseSensitive: boolean; includeCategories: boolean; phrases?: string[]; stats?: AnyTermStats },
): AnyTermResult[] {
  if (terms.length === 0 || candidates.length === 0) return [];
  const { caseSensitive, includeCategories } = opts;
  // Phrases (see AnyTermQuery.phrases) are scored after the terms and never count toward coverage.
  const scored = scoredTerms(terms, opts.phrases ?? []);
  const prepared: PreparedEntry[] = candidates.map(e => {
    const body = normalizeSearchText(e.body || '', caseSensitive);
    return {
      id: e.id,
      fields: {
        id: normalizeSearchText(e.id, caseSensitive),
        title: normalizeSearchText(e.title || '', caseSensitive),
        semanticSummary: normalizeSearchText(e.semanticSummary || '', caseSensitive),
        body,
        categories: includeCategories ? normalizeSearchText((e.categories || []).join(' '), caseSensitive) : '',
      },
      bodyWords: wordCount(body),
    };
  });
  // Corpus statistics: from the caller when it ranks a narrowed set, else from the candidates themselves.
  const n = opts.stats?.n ?? prepared.length;
  const avgBodyWords = opts.stats?.avgBodyWords ?? Math.max(1, prepared.reduce((s, p) => s + p.bodyWords, 0) / n);
  const fieldNames = Object.keys(FIELD_WEIGHTS) as AnyTermField[];

  // counts[i][t][f]: word-prefix hits of term (or phrase) t in field f of entry i.
  const counts = prepared.map(p => scored.map(t => fieldNames.map(f => countWordPrefixMatches(p.fields[f], t))));
  const idf = scored.map((_, t) => {
    const df = counts.reduce((c, row) => (row[t].some(x => x > 0) ? c + 1 : c), 0);
    return Math.log(1 + (n - df + 0.5) / (df + 0.5));
  });
  const totalIdf = terms.reduce((s, _, t) => s + idf[t], 0);

  const results: AnyTermResult[] = [];
  prepared.forEach((p, i) => {
    let score = 0;
    let matchedIdf = 0;
    let termsMatched = 0;
    const matched = new Set<string>();
    scored.forEach((_, t) => {
      const isPhrase = t >= terms.length;
      let termScore = 0;
      fieldNames.forEach((f, fi) => {
        const c = counts[i][t][fi];
        if (c === 0) return;
        matched.add(f);
        // BM25 saturation; only the body is long enough to need length normalization.
        const norm = f === 'body' ? (1 - BM25_B + BM25_B * (p.bodyWords / avgBodyWords)) : 1;
        termScore += FIELD_WEIGHTS[f] * (c * (BM25_K1 + 1)) / (c + BM25_K1 * norm);
      });
      if (termScore > 0) {
        score += idf[t] * termScore;
        if (!isPhrase) { termsMatched++; matchedIdf += idf[t]; }
      }
    });
    if (termsMatched === 0) return;
    const coverage = totalIdf > 0 ? matchedIdf / totalIdf : termsMatched / terms.length;
    results.push({
      instructionId: p.id,
      relevanceScore: Math.round(score * coverage * 1000) / 1000,
      matchedFields: fieldNames.filter(f => matched.has(f)),
      termsMatched,
    });
  });
  results.sort(compareByScoreThenId);
  return results;
}

/** Score descending, then id ascending: a stable order for equal scores. */
export function compareByScoreThenId(
  a: { instructionId: string; relevanceScore: number },
  b: { instructionId: string; relevanceScore: number },
): number {
  if (b.relevanceScore !== a.relevanceScore) return b.relevanceScore - a.relevanceScore;
  return a.instructionId < b.instructionId ? -1 : a.instructionId > b.instructionId ? 1 : 0;
}

/**
 * Move the entry whose id equals the whole query to rank 1. A no-op when the
 * query is several keywords, or when no result has that id.
 */
export function promoteExactIdMatch<T extends { instructionId: string }>(
  results: T[],
  keywords: string[],
  caseSensitive: boolean,
): T[] {
  if (keywords.length !== 1) return results;
  const q = keywords[0].trim();
  if (!q) return results;
  const same = (id: string) => (caseSensitive ? id === q : id.toLowerCase() === q.toLowerCase());
  const idx = results.findIndex(r => same(r.instructionId));
  if (idx <= 0) return results;
  return [results[idx], ...results.slice(0, idx), ...results.slice(idx + 1)];
}
