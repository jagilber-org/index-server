/**
 * SQLite FTS5 as a candidate filter for keyword search (#677 item 3).
 *
 * FTS5 never ranks. It narrows the entries the shared any-term ranker
 * (searchAnyTerm.ts) has to scan to a set that holds every entry matching a
 * term: the FTS hits, plus every entry FTS does not tokenize the way the ranker
 * does (ftsTokenParity.ts, #791 B1), which is a candidate on every query. The
 * ranker counts document frequencies over that set, and the catalog supplies
 * the document count and average body length, so the scores, and therefore the
 * order, are exactly what the in-memory path computes over the whole catalog.
 * JSON and SQLite stay in parity (searchFtsParity.spec.ts).
 *
 * Falls back to the in-memory path (returns null) whenever FTS cannot give an
 * exact answer: not the sqlite backend; MUTATION=0 (in-memory path, per the
 * #791 ruling); no open catalog handle (never opens or reloads one per query);
 * a case-sensitive search; a field-filtered candidate list; a term that is not
 * plain letters/digits (FTS would tokenize it differently); or any FTS hit that
 * the in-memory catalog does not hold (stale index).
 */
import type { InstructionEntry } from '../models/instruction';
import { getRuntimeConfig } from '../config/runtimeConfig';
import { getInstructionsDir } from './indexContext';
import { getCatalogSqliteStore } from './storage/storeHandles';
import { averageBodyWords, ftsQueryFor, rankAnyTerm, scoredTerms, type AnyTermStats } from './searchAnyTerm';
import { isFtsExactEntry } from './ftsTokenParity';

export interface FtsCandidates {
  candidates: InstructionEntry[];
  stats: AnyTermStats;
}

/**
 * @param list - The whole active catalog (corpus for the statistics).
 * @param candidates - The entries to rank; must be `list` itself (no field filter) for FTS to apply.
 * @returns The FTS-narrowed candidates (a superset of the entries matching any term) and corpus statistics,
 *   or null to rank in memory.
 */
export function ftsCandidates(
  list: InstructionEntry[],
  candidates: InstructionEntry[],
  terms: string[],
  phrases: string[],
  opts: { caseSensitive: boolean; includeCategories: boolean },
): FtsCandidates | null {
  if (opts.caseSensitive || candidates !== list || terms.length === 0) return null;
  const cfg = getRuntimeConfig();
  if (cfg.storage?.backend !== 'sqlite' || cfg.mutation?.enabled === false) return null;
  const store = getCatalogSqliteStore(getInstructionsDir(), { open: false });
  if (!store) return null;
  const scored = scoredTerms(terms, phrases);
  const queries = scored.map(t => ftsQueryFor(t, opts.includeCategories));
  if (queries.some(q => q === null)) return null;
  const union = new Set<string>();
  let narrowed: InstructionEntry[];
  try {
    for (const q of queries) for (const id of store.ftsMatchIds(q as string)) union.add(id);
    narrowed = list.filter(e => union.has(e.id) || !isFtsExactEntry(e));
  } catch {
    return null; // FTS (or the tokenizer probe) unavailable, or a query FTS rejects: rank in memory
  }
  const known = new Set(list.map(e => e.id));
  for (const id of union) if (!known.has(id)) return null;
  return { candidates: narrowed, stats: { n: list.length, avgBodyWords: averageBodyWords(list) } };
}

/**
 * Keyword ranking (#677). On the sqlite backend, FTS5 narrows the candidates and supplies corpus
 * statistics; the shared ranker scores either way, so both backends return the same order.
 */
export function rankKeyword(list: InstructionEntry[], candidates: InstructionEntry[], terms: string[], phrases: string[], caseSensitive: boolean, includeCategories: boolean) {
  const fts = ftsCandidates(list, candidates, terms, phrases, { caseSensitive, includeCategories });
  return fts
    ? rankAnyTerm(fts.candidates, terms, { caseSensitive, includeCategories, phrases, stats: fts.stats })
    : rankAnyTerm(candidates, terms, { caseSensitive, includeCategories, phrases });
}
