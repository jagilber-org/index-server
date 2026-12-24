/**
 * MCP Instructions Search Handler
 *
 * Provides keyword-based search functionality for discovering instruction IDs.
 * This is the PRIMARY discovery tool for MCP clients to find relevant instructions
 * before retrieving detailed content via instructions/get or index_dispatch.
 *
 * Search Strategy:
 * - Multi-keyword support with configurable matching
 * - Searches instruction titles, bodies, and optionally categories
 * - Returns lightweight ID list for efficient follow-up queries
 * - Case-insensitive by default with case-sensitive option
 * - Relevance scoring based on match frequency and location
 *
 * MCP Compliance:
 * - Full JSON Schema validation
 * - Structured error responses
 * - Proper tool registration
 * - Input sanitization and limits
 */

import { getEmbeddingStore } from './storage/factory.js';
import { registerHandler } from '../server/registry';
import { logDebug, logInfo, logWarn } from './logger';
import { InstructionEntry } from '../models/instruction';
import { ensureLoaded, incrementUsage } from './indexContext';
import { semanticError } from './errors';
import { getRuntimeConfig } from '../config/runtimeConfig';
import { bestChunkSimilarities, cosineSimilarity, embedText, getInstructionEmbeddings } from './embeddingService';
import { chunkStampFor } from './embeddingChunker';
import { logSemanticFailureAndDescribe, SemanticFallbackNotice } from './searchSemanticFallback';
import { CONTENT_TYPES } from '../models/instruction';
import { SEARCH_MODES } from './protocolEnums';
import { applyInstructionFieldFilter, compileInstructionFieldFilter, copyInstructionSearchFields, InstructionSearchFields } from './instructionFieldFilters';
import { compileSafeUserRegex, MAX_REGEX_PATTERN_LENGTH } from './searchRegex';
import { compareByScoreThenId, promoteExactIdMatch, tokenizeAnyTermQuery } from './searchAnyTerm';
import { rankKeyword } from './searchFtsFilter';

/**
 * Default search result page size when the caller omits `limit`.
 * Sourced from runtime config (env INDEX_SERVER_DEFAULT_PAGE_SIZE, default 50)
 * so list/search/query share a single configurable default.
 */
function defaultSearchLimit(): number {
  return getRuntimeConfig().instructions.defaultPageSize;
}

// Regression guard note for #61/#70: user regex construction is centralized in
// searchRegex.ts and remains try/catch validated before use:
// try { new RegExp(pattern); new RegExp(pattern, flags); } catch { /* invalid user pattern */ }
const SEARCH_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  // Legacy error consumers assert this field in semantic-error metadata. The
  // authoritative MCP input schema below is the registry schema, which accepts
  // keywords, searchString, or fields.
  required: ['keywords'],
  anyOf: [
    { required: ['keywords'] },
    { required: ['searchString'] },
    { required: ['fields'] },
  ],
  not: { required: ['keywords', 'searchString'] },
  properties: {
    keywords: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 100 }, minItems: 1, maxItems: 10, description: 'Array of search keywords (each word separately for best results)' },
    searchString: { type: 'string', minLength: 1, maxLength: 500, description: 'Phrase input for search. Mutually exclusive with keywords.' },
    mode: { type: 'string', enum: [...SEARCH_MODES], description: 'Search mode: keyword (ranked word-prefix match), regex (treat keywords as regex patterns), or semantic (embedding-based similarity). Default is semantic when INDEX_SERVER_SEMANTIC_ENABLED=1, otherwise keyword.' },
    limit: { type: 'number', minimum: 1, maximum: 100, default: 50 },
    includeCategories: { type: 'boolean', default: false },
    caseSensitive: { type: 'boolean', default: false },
    contentType: { type: 'string', enum: [...CONTENT_TYPES], deprecated: true },
    fields: { type: 'object', additionalProperties: false, minProperties: 1 },
  },
  example: { keywords: ['build', 'validate'], fields: { contentType: 'instruction' }, includeCategories: true }
};

const VALID_MODES = SEARCH_MODES;
type SearchMode = typeof VALID_MODES[number];

interface SearchParams {
  keywords?: string[];
  searchString?: string;
  mode?: SearchMode;
  limit?: number;
  includeCategories?: boolean;
  caseSensitive?: boolean;
  contentType?: string;
  fields?: InstructionSearchFields;
}

export type SearchMatchedField = string;

export interface SearchResult {
  instructionId: string;
  relevanceScore: number;
  matchedFields: SearchMatchedField[];
}

export interface SearchResponse {
  results: SearchResult[];
  totalMatches: number;
  query: {
    keywords: string[];
    mode: SearchMode;
    limit: number;
    includeCategories: boolean;
    caseSensitive: boolean;
    contentType?: string;
    searchString?: string;
    fields?: InstructionSearchFields;
  };
  executionTimeMs: number;
  /** Set when a multi-word keyword or phrase was split into words (stopwords dropped); `query.keywords` echoes those words */
  autoTokenized?: boolean;
  /** Hints for improving search results when matches are low or zero */
  hints?: string[];
  /** Post-retrieval hints for MCP clients (e.g. call usage_track, feedback_submit) */
  _meta?: { afterRetrieval: string[] };
  semanticFallback?: SemanticFallbackNotice; // semantic requested, keyword answered (#867)
}

interface KeywordScoreResult {
  score: number;
  matchedFields: SearchMatchedField[];
  keywordsMatched: number;
}

interface CompiledRegexKeyword {
  source: string;
  testRegex: RegExp;
  countRegex: RegExp;
}

interface InternalSearchParams extends SearchParams {
  keywords: string[];
  compiledRegexKeywords?: CompiledRegexKeyword[];
  candidates?: InstructionEntry[];
}

/**
 * Calculate relevance score for an instruction based on keyword matches
 */
function calculateRelevance(
  instruction: InstructionEntry,
  keywords: string[],
  caseSensitive: boolean,
  includeCategories: boolean,
  mode: SearchMode = 'regex',
  regexKeywords?: CompiledRegexKeyword[]
): KeywordScoreResult {
  let score = 0;
  const matchedFieldSet = new Set<SearchMatchedField>();

  const prepareText = (text: string) => caseSensitive ? text : text.toLowerCase();
  const preparedKeywords = keywords.map(k => mode === 'keyword' ? prepareText(k) : k);
  const regexFlags = caseSensitive ? 'g' : 'gi';
  const compiledRegexKeywords = mode === 'regex'
    ? (regexKeywords ?? keywords.map((keyword) => {
      // Defense-in-depth: production callers route through compileRegexKeywords →
      // validateRegexKeyword. Re-validate here in the fallback path so direct
      // invocations (tests, future handlers) cannot bypass ReDoS / unsupported-
      // construct rejection. Throws on invalid pattern.
      return {
        source: keyword,
        testRegex: compileSafeUserRegex(keyword, caseSensitive ? '' : 'i'),
        countRegex: compileSafeUserRegex(keyword, regexFlags),
      };
    }))
    : [];

  // Build matchers: regex mode uses raw patterns, keyword mode uses substring/escaped regex
  const testMatch = (text: string, keyword: string | CompiledRegexKeyword): boolean => {
    if (mode === 'regex') {
      try {
        const compiled = keyword as CompiledRegexKeyword;
        compiled.testRegex.lastIndex = 0;
        return compiled.testRegex.test(text); // lgtm[js/regex-injection] — patterns pre-validated and pre-compiled at handler entry
      } catch { return false; }
    }
    return prepareText(text).includes(prepareText(keyword as string));
  };

  const countMatches = (text: string, keyword: string | CompiledRegexKeyword): number => {
    if (mode === 'regex') {
      try {
        const compiled = keyword as CompiledRegexKeyword;
        compiled.countRegex.lastIndex = 0;
        return (text.match(compiled.countRegex) || []).length; // lgtm[js/regex-injection] — patterns pre-validated and pre-compiled at handler entry
      } catch { return 0; }
    }
    return (text.match(new RegExp(escapeRegex(keyword as string), regexFlags)) || []).length;
  };

  let idMatches = 0;
  for (const keyword of mode === 'regex' ? compiledRegexKeywords : preparedKeywords) {
    if (testMatch(instruction.id, keyword)) {
      idMatches += countMatches(instruction.id, keyword);
    }
  }
  if (idMatches > 0) {
    score += idMatches * 18;
    matchedFieldSet.add('id');
  }

  let titleMatches = 0;
  for (const keyword of mode === 'regex' ? compiledRegexKeywords : preparedKeywords) {
    titleMatches += countMatches(instruction.title, keyword);
  }
  if (titleMatches > 0) {
    score += titleMatches * 10;
    matchedFieldSet.add('title');
  }

  let summaryMatches = 0;
  for (const keyword of mode === 'regex' ? compiledRegexKeywords : preparedKeywords) {
    summaryMatches += countMatches(instruction.semanticSummary || '', keyword);
  }
  if (summaryMatches > 0) {
    score += Math.min(summaryMatches * 7, 14);
    matchedFieldSet.add('semanticSummary');
  }

  let bodyMatches = 0;
  for (const keyword of mode === 'regex' ? compiledRegexKeywords : preparedKeywords) {
    bodyMatches += countMatches(instruction.body, keyword);
  }
  if (bodyMatches > 0) {
    score += Math.min(bodyMatches * 2, 20);
    matchedFieldSet.add('body');
  }

  if (includeCategories && instruction.categories?.length) {
    const categoryText = instruction.categories.join(' ');
    let categoryMatches = 0;
    for (const keyword of mode === 'regex' ? compiledRegexKeywords : preparedKeywords) {
      categoryMatches += countMatches(categoryText, keyword);
    }
    if (categoryMatches > 0) {
      score += Math.min(categoryMatches * 3, 9);
      matchedFieldSet.add('categories');
    }
  }

  const uniqueMatches = new Set<string>();
  for (const keyword of mode === 'regex' ? compiledRegexKeywords : preparedKeywords) {
    const keywordSource = mode === 'regex' ? (keyword as CompiledRegexKeyword).source : keyword as string;
    if (testMatch(instruction.id, keyword) ||
        testMatch(instruction.title, keyword) ||
        testMatch(instruction.semanticSummary || '', keyword) ||
        testMatch(instruction.body, keyword) ||
        (includeCategories && instruction.categories?.some((cat: string) => testMatch(cat, keyword)))) {
      uniqueMatches.add(keywordSource);
    }
  }

  if (uniqueMatches.size > 1) {
    score += (uniqueMatches.size - 1) * 5;
  }

  return { score, matchedFields: Array.from(matchedFieldSet), keywordsMatched: uniqueMatches.size };
}

/**
 * Escape special regex characters
 */
function escapeRegex(string: string): string {
  return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sanitizeKeywords(keywords: string[]): string[] {
  return keywords
    .filter(k => typeof k === 'string' && k.trim().length > 0)
    .map(k => k.trim())
    .slice(0, 10);
}

function compileRegexKeywords(keywords: string[], caseSensitive: boolean): CompiledRegexKeyword[] {
  return keywords.map((keyword) => ({
    source: keyword,
    testRegex: compileSafeUserRegex(keyword, caseSensitive ? '' : 'i'),
    countRegex: compileSafeUserRegex(keyword, caseSensitive ? 'g' : 'gi'),
  }));
}

/**
 * Load and search instructions from the index. With `anyTermTerms`, this is
 * the zero-result retry, ranked by searchAnyTerm.ts instead (#677).
 */
function performSearch(params: InternalSearchParams, anyTermTerms?: string[], phrases?: string[]): SearchResponse {
  const startTime = performance.now();

  // Load instruction index state
  const state = ensureLoaded();

  if (!state || !state.list) {
    throw new Error('instruction index not available');
  }

  // Ensure defaults are explicitly applied
  const keywords = params.keywords;
  const mode = params.mode ?? (getRuntimeConfig().semantic.enabled ? 'semantic' : 'keyword');
  const limit = params.limit ?? defaultSearchLimit();
  const includeCategories = params.includeCategories ?? false;
  const caseSensitive = params.caseSensitive ?? false;
  const contentType = params.contentType;
  const candidates = params.candidates ?? state.list;

  // Validate contentType if provided
  const validContentTypes = [...CONTENT_TYPES];
  if (contentType && !(validContentTypes as readonly string[]).includes(contentType)) {
    throw new Error(`Invalid contentType: must be one of ${validContentTypes.join(', ')}`);
  }

  // Validate and sanitize keywords
  const sanitizedKeywords = sanitizeKeywords(keywords);

  if (sanitizedKeywords.length === 0) {
    throw new Error('At least one valid keyword is required');
  }

  // Keyword mode (#677): the shared any-term ranker (FTS5 candidate filter on sqlite, searchFtsFilter.ts).
  const results: SearchResult[] = anyTermTerms
    ? rankKeyword(state.list, candidates, anyTermTerms, phrases ?? [], caseSensitive, includeCategories)
      .map(r => ({ instructionId: r.instructionId, relevanceScore: r.relevanceScore, matchedFields: r.matchedFields }))
    : [];

  // Regex mode: score every instruction against the compiled patterns.
  for (const instruction of anyTermTerms ? [] : candidates) {
    const { score, matchedFields } = calculateRelevance(
      instruction,
      sanitizedKeywords,
      caseSensitive,
      includeCategories,
      mode,
      params.compiledRegexKeywords
    );

    if (score > 0) {
      results.push({
        instructionId: instruction.id,
        relevanceScore: score,
        matchedFields
      });
    }
  }

  // Sort by relevance score (descending, ties by id), put an exact id match
  // first in keyword mode (#677), and apply limit
  results.sort(compareByScoreThenId);
  const ranked = mode === 'keyword' ? promoteExactIdMatch(results, sanitizedKeywords, caseSensitive) : results;
  const limitedResults = ranked.slice(0, Math.min(limit, 100));

  const executionTime = performance.now() - startTime;

  logInfo(`[search] Search completed: ${sanitizedKeywords.length} keywords, ${limitedResults.length}/${results.length} results, ${executionTime}ms`);

  return {
    results: limitedResults,
    totalMatches: results.length,
    query: {
      keywords: sanitizedKeywords,
      mode,
      limit: Math.min(limit, 100),
      includeCategories,
      caseSensitive,
      contentType,
      searchString: params.searchString,
      fields: params.fields,
    },
    executionTimeMs: executionTime
  };
}

/**
 * Perform semantic (embedding-based) search.
 * Computes cosine similarity between query embedding and instruction embeddings.
 */
async function performSemanticSearch(params: InternalSearchParams): Promise<SearchResponse> {
  const startTime = performance.now();
  const state = ensureLoaded();
  if (!state || !state.list) {
    throw new Error('instruction index not available');
  }

  const cfg = getRuntimeConfig().semantic;
  const queryText = params.keywords.join(' ');
  const limit = Math.min(params.limit ?? defaultSearchLimit(), 100);
  const contentType = params.contentType;
  const candidates = params.candidates ?? state.list;

  logInfo(`[search] Semantic search starting: query="${queryText}", device=${cfg.device}, model=${cfg.model}, index=${state.list.length} entries`);

  const embedStart = performance.now();
  const queryVec = await embedText(queryText, cfg.model, cfg.cacheDir, cfg.device, cfg.localOnly);
  logDebug(`[search] Query embedding computed in ${(performance.now() - embedStart).toFixed(1)}ms, dimensions=${queryVec.length}`);
  const indexEmbedStart = performance.now();
  const instrEmbeddings = await getInstructionEmbeddings(
    state.list, state.hash, cfg.embeddingPath, cfg.model, cfg.cacheDir, cfg.device, cfg.localOnly,
    // #572: summaries (here) and chunks (below) must come from the SAME store the trigger
    // writes, or a backend switch silently splits reads from writes.
    undefined, getEmbeddingStore()
  );
  logDebug(`[search] index embeddings ready in ${(performance.now() - indexEmbedStart).toFixed(1)}ms, entries=${Object.keys(instrEmbeddings).length}`);

  // #676: score max(summary, best body chunk when INDEX_SERVER_SEMANTIC_BODY_CHUNKS=1) (S5), rank on the float with an id tie-break (S1), report 0-100
  const chunkBest = cfg.bodyChunks ? bestChunkSimilarities(queryVec, getEmbeddingStore(), chunkStampFor(cfg.model, cfg.chunkGeometry)) : undefined;
  const scored: SearchResult[] = [];
  for (const instruction of candidates) {
    const vec = instrEmbeddings[instruction.id];
    if (!vec) continue;
    const similarity = Math.max(cosineSimilarity(queryVec, vec), chunkBest?.get(instruction.id) ?? -Infinity);
    if (similarity > 0) {
      scored.push({
        instructionId: instruction.id,
        relevanceScore: similarity, // float until ranked; rounded below
        matchedFields: ['body'], // semantic matches are conceptual, mark as body
      });
    }
  }

  scored.sort(compareByScoreThenId);
  const limitedResults = scored.slice(0, limit).map(r => ({ ...r, relevanceScore: Math.round(r.relevanceScore * 100) }));
  const executionTime = performance.now() - startTime;

  logInfo(`[search] Semantic search completed: "${queryText}", ${limitedResults.length}/${scored.length} results, ${executionTime}ms`);

  return {
    results: limitedResults,
    totalMatches: scored.length,
    query: {
      keywords: params.keywords,
      mode: 'semantic',
      limit,
      includeCategories: params.includeCategories ?? false,
      caseSensitive: params.caseSensitive ?? false,
      contentType,
      searchString: params.searchString,
      fields: params.fields,
    },
    executionTimeMs: executionTime,
  };
}

function sortStructuralResults(entries: InstructionEntry[]): InstructionEntry[] {
  return [...entries].sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    const aUpdated = Date.parse(a.updatedAt || '');
    const bUpdated = Date.parse(b.updatedAt || '');
    const aTime = Number.isNaN(aUpdated) ? 0 : aUpdated;
    const bTime = Number.isNaN(bUpdated) ? 0 : bUpdated;
    if (aTime !== bTime) return bTime - aTime;
    return a.id.localeCompare(b.id);
  });
}

function performStructuralSearch(params: InternalSearchParams): SearchResponse {
  const startTime = performance.now();
  const limit = Math.min(params.limit ?? defaultSearchLimit(), 100);
  const candidates = sortStructuralResults(params.candidates ?? []);
  const limited = candidates.slice(0, limit);
  return {
    results: limited.map(instruction => ({
      instructionId: instruction.id,
      relevanceScore: 1,
      matchedFields: Object.keys(params.fields ?? {}),
    })),
    totalMatches: candidates.length,
    query: {
      keywords: [],
      mode: params.mode ?? (getRuntimeConfig().semantic.enabled ? 'semantic' : 'keyword'),
      limit,
      includeCategories: params.includeCategories ?? false,
      caseSensitive: params.caseSensitive ?? false,
      contentType: params.contentType,
      searchString: params.searchString,
      fields: params.fields,
    },
    executionTimeMs: performance.now() - startTime,
  };
}

function normalizeSearchInput(params: SearchParams, mode: SearchMode): { keywords: string[]; hasTextQuery: boolean } {
  if (Array.isArray(params.keywords)) return { keywords: sanitizeKeywords(params.keywords), hasTextQuery: true };
  if (typeof params.searchString === 'string') {
    if (params.searchString.trim().length === 0) throw new Error('searchString cannot be empty');
    if (params.searchString.length > 500) throw new Error('searchString cannot exceed 500 characters');
    return { keywords: [params.searchString.trim()], hasTextQuery: true };
  }
  if (params.fields && typeof params.fields === 'object' && mode === 'semantic') {
    return { keywords: [], hasTextQuery: false };
  }
  return { keywords: [], hasTextQuery: false };
}

function mergeContentTypeAlias(params: SearchParams): InstructionSearchFields | undefined {
  const fields = copyInstructionSearchFields(params.fields);
  if (params.contentType === undefined) return fields;
  if (!fields) return { contentType: params.contentType };
  const fieldContentType = fields.contentType;
  if (fieldContentType !== undefined) {
    const fieldValues = Array.isArray(fieldContentType) ? fieldContentType : [fieldContentType];
    if (fieldValues.length !== 1 || fieldValues[0] !== params.contentType) {
      throw new Error('contentType conflicts with fields.contentType');
    }
  }
  fields.contentType = params.contentType;
  return fields;
}

/**
 * MCP Handler for index_search
 */
export async function handleInstructionsSearch(params: SearchParams): Promise<SearchResponse> {
  try {
    // Input validation
    if (!params || typeof params !== 'object') {
      throw new Error('Invalid parameters: expected object');
    }

    // Ergonomic aliases: agents commonly use `q` or `query` as the search
    // parameter name. When no canonical search input was supplied, map a
    // string `q`/`query` onto `searchString` so the call succeeds instead of
    // failing with "Invalid keywords: expected array".
    const aliasSource = params as { q?: unknown; query?: unknown };
    if (
      params.keywords === undefined &&
      params.searchString === undefined &&
      params.fields === undefined
    ) {
      const aliasText = typeof aliasSource.q === 'string'
        ? aliasSource.q
        : typeof aliasSource.query === 'string'
          ? aliasSource.query
          : undefined;
      if (typeof aliasText === 'string') {
        params = { ...params, searchString: aliasText };
      }
    }

    // Ergonomic coercion: accept a single string for `keywords`.
    // If the string is a JSON-serialized array of strings (e.g. from Python
    // json.dumps), parse it back to a real array (#535).  Otherwise treat it
    // as a single keyword phrase; the auto-tokenize fallback at :894 then
    // splits on whitespace if the phrase yields no results.
    const rawKeywords: unknown = (params as { keywords?: unknown }).keywords;
    if (typeof rawKeywords === 'string') {
      const trimmed = rawKeywords.trim();
      let parsed: string[] | undefined;
      if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
        try {
          const arr = JSON.parse(trimmed);
          if (Array.isArray(arr) && arr.every((el: unknown) => typeof el === 'string')) {
            parsed = arr as string[];
          }
        } catch { /* not valid JSON — fall through to single-keyword wrapping */ }
      }
      params = { ...params, keywords: parsed ?? (trimmed.length > 0 ? [trimmed] : []) };
    }

    const hasKeywords = params.keywords !== undefined;
    const hasSearchString = params.searchString !== undefined;
    const hasFields = params.fields !== undefined;

    if (hasKeywords && hasSearchString) {
      throw new Error('keywords and searchString are mutually exclusive');
    }

    if (!hasKeywords && !hasSearchString && !hasFields) {
      throw new Error('Invalid keywords: expected array');
    }

    if (hasKeywords && !Array.isArray(params.keywords)) {
      throw new Error('Invalid keywords: expected array');
    }

    if (Array.isArray(params.keywords) && params.keywords.length === 0) {
      throw new Error('At least one keyword is required');
    }

    if (Array.isArray(params.keywords) && params.keywords.length > 10) {
      throw new Error('Maximum 10 keywords allowed');
    }

    // Validate keyword strings
    for (const keyword of params.keywords ?? []) {
      if (typeof keyword !== 'string') {
        throw new Error('All keywords must be strings');
      }
      if (keyword.trim().length === 0) {
        throw new Error('Keywords cannot be empty');
      }
      if (keyword.length > 100 && params.mode !== 'regex') {
        throw new Error('Keywords cannot exceed 100 characters');
      }
    }

    // Validate optional parameters
    if (params.limit !== undefined) {
      if (typeof params.limit !== 'number' || params.limit < 1 || params.limit > 100) {
        throw new Error('Limit must be a number between 1 and 100');
      }
    }

    if (params.includeCategories !== undefined && typeof params.includeCategories !== 'boolean') {
      throw new Error('includeCategories must be a boolean');
    }

    if (params.caseSensitive !== undefined && typeof params.caseSensitive !== 'boolean') {
      throw new Error('caseSensitive must be a boolean');
    }

    if (params.contentType !== undefined) {
      if (typeof params.contentType !== 'string') {
        throw new Error('contentType must be a string');
      }
      const validContentTypes = [...CONTENT_TYPES];
      if (!(validContentTypes as readonly string[]).includes(params.contentType)) {
        throw new Error(`contentType must be one of: ${validContentTypes.join(', ')}`);
      }
    }

    // Validate mode parameter
    const mode = params.mode ?? (getRuntimeConfig().semantic.enabled ? 'semantic' : 'keyword');
    if (!VALID_MODES.includes(mode as SearchMode)) {
      throw new Error(`Invalid mode: must be one of ${VALID_MODES.join(', ')}`);
    }

    const normalizedFields = mergeContentTypeAlias(params);
    const fieldFilter = compileInstructionFieldFilter(normalizedFields, { caseSensitive: params.caseSensitive ?? false });
    const { keywords: normalizedKeywords, hasTextQuery } = normalizeSearchInput({ ...params, fields: normalizedFields }, mode as SearchMode);
    if (!hasTextQuery && !fieldFilter) {
      throw new Error('Invalid keywords: expected array');
    }

    logInfo(`[search] Search request: mode=${mode}, keywords=[${normalizedKeywords.join(', ')}], limit=${params.limit ?? 50}, contentType=${params.contentType ?? 'any'}`);

    const sanitizedKeywords = normalizedKeywords;
    if (hasTextQuery && sanitizedKeywords.length === 0) {
      throw new Error('At least one valid keyword is required');
    }
    // Regex mode validation: pattern safety checks
    const compiledRegexKeywords = mode === 'regex'
      ? compileRegexKeywords(sanitizedKeywords, params.caseSensitive ?? false)
      : undefined;

    // Semantic mode: check feature flag
    if (mode === 'semantic') {
      const cfg = getRuntimeConfig().semantic;
      logDebug(`[search] Semantic config: enabled=${cfg.enabled}, device=${cfg.device}, model=${cfg.model}, localOnly=${cfg.localOnly}`);
      if (!cfg.enabled) {
        logWarn('[search] Semantic search requested but INDEX_SERVER_SEMANTIC_ENABLED is not set');
        throw new Error('Semantic search mode is disabled. Set INDEX_SERVER_SEMANTIC_ENABLED=1 to enable.');
      }
    }

    // Ensure case-insensitive search by default
    const state = ensureLoaded();
    const candidates = applyInstructionFieldFilter(state.list, fieldFilter);

    const searchParams: InternalSearchParams = {
      keywords: sanitizedKeywords,
      mode: mode as SearchMode,
      limit: params.limit,
      includeCategories: params.includeCategories,
      caseSensitive: params.caseSensitive ?? false, // Explicit default to false for case-insensitive search
      contentType: params.contentType,
      searchString: params.searchString,
      fields: normalizedFields,
      compiledRegexKeywords,
      candidates,
    };

    if (!hasTextQuery) {
      const structuralResult = performStructuralSearch(searchParams);
      if (structuralResult.totalMatches > 0) {
        structuralResult._meta = buildAfterRetrievalMeta();
        autoTrackSearchResults(structuralResult.results);
      } else {
        structuralResult.hints = buildSearchHints(searchParams);
      }
      return structuralResult;
    }

    // Semantic mode; on failure, keyword mode answers and says so (#867).
    let semanticFallback: SemanticFallbackNotice | undefined;
    if (mode === 'semantic') {
      try {
        const result = await performSemanticSearch(searchParams);
        if (result.totalMatches > 0) {
          result._meta = buildAfterRetrievalMeta();
          autoTrackSearchResults(result.results);
        } else {
          result.hints = buildSearchHints(searchParams);
        }
        return result;
      } catch (err) {
        // Graceful degradation: fall back to keyword mode, logged and reported
        semanticFallback = logSemanticFailureAndDescribe(err);
        searchParams.mode = 'keyword';
      }
    }

    // Keyword mode (#677): one ranking for every query, on the first pass. A
    // phrase is split into tokens with stopwords dropped, each term matches at
    // a word-prefix boundary, and entries are ranked by BM25 times the share
    // of query terms they match (OR with a coverage bonus). Regex patterns are
    // used as-is.
    let result: SearchResponse;
    if (searchParams.mode === 'keyword') {
      const { tokens, terms, phrases } = tokenizeAnyTermQuery(searchParams.keywords, searchParams.caseSensitive ?? false);
      const tokenParams: InternalSearchParams = { ...searchParams, keywords: tokens.length > 0 ? tokens : searchParams.keywords };
      result = performSearch(tokenParams, terms, phrases);
      if (searchParams.keywords.some(k => k.trim().includes(' '))) {
        logInfo(`[search] Auto-tokenizing keywords: [${searchParams.keywords.join(', ')}] -> [${tokens.join(', ')}] (any-term ranking)`);
        result.autoTokenized = true;
      }
    } else {
      result = performSearch(searchParams);
    }

    if (semanticFallback) result.semanticFallback = semanticFallback;
    // Attach hints on zero-result responses. When a phrase was tokenized the
    // echoed tokens stay, even with omitZeroResultQuery: the client needs them.
    if (result.totalMatches === 0) {
      result.hints = buildSearchHints(searchParams);
      if (getRuntimeConfig().index.omitZeroResultQuery && !result.autoTokenized) delete (result as Partial<SearchResponse>).query;
    }

    // Attach _meta hints on successful (non-empty) responses
    if (result.totalMatches > 0) {
      result._meta = buildAfterRetrievalMeta();
      autoTrackSearchResults(result.results);
    }

    return result;

  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown search error';
    logWarn(`[search] Search error: ${errorMessage}`);
    semanticError(-32602, `Search failed: ${errorMessage}`, {
      reason: 'invalid_params',
      hint: 'Use q as a single phrase for index_dispatch search, or pass keywords as an array for index_search. Phrases are split into words and ranked.',
      schema: SEARCH_SCHEMA,
      example: { keywords: ['build', 'validate'], includeCategories: true }
    });
  }
}

/**
 * Fire-and-forget usage tracking for search results.
 * Tracks only the top-3 results (issue #418) as impressions (#679): appearing
 * in a result list is not a retrieval, so it never advances retrievedCount.
 */
function autoTrackSearchResults(results: SearchResult[]): void {
  if (!getRuntimeConfig().index?.autoUsageTrack) return;
  const top = results.slice(0, 3);
  for (const r of top) {
    try { incrementUsage(r.instructionId, { action: 'search', kind: 'impression' }); } catch { /* fire-and-forget */ }
  }
}

/**
 * Build _meta.afterRetrieval hints for MCP clients.
 * Encourages callers to record usage and submit feedback.
 */
export function buildAfterRetrievalMeta(): { afterRetrieval: string[] } {
  return {
    afterRetrieval: [
      'Call usage_track with the instruction id and signal (helpful|not-relevant|outdated|applied) to record usage quality.',
      'Call feedback_submit to report issues, request features, or flag outdated content.',
    ],
  };
}

/**
 * Build actionable hints for zero-result searches
 */
function buildSearchHints(params: SearchParams): string[] {
  const hints: string[] = [];
  if (!params.includeCategories) {
    hints.push('Try setting includeCategories: true to also search category tags.');
  }
  if ((params.keywords ?? []).length === 1) {
    hints.push('Try using multiple shorter keywords instead of one long phrase, e.g. ["build", "validate"] instead of ["build validate"].');
  }
  if ((params.keywords ?? []).some(k => k.length > 15)) {
    hints.push('Try shorter or more general keywords — substring matching is used, not fuzzy/stemming.');
  }
  if (params.contentType) {
    hints.push(`Remove the contentType filter ("${params.contentType}") to search across all content types.`);
  }
  if (params.mode !== 'regex') {
    hints.push('Try mode: "regex" to use regex patterns (e.g. "deploy|release" for alternation).');
  }
  hints.push('Use index_dispatch with action="capabilities" to discover other retrieval methods.');
  return hints;
}

// Register the handler
registerHandler('index_search', handleInstructionsSearch);
