/**
 * The notice index_search returns when semantic search was requested but
 * keyword mode answered (#867). Before it, the only trace was
 * `query.mode: "keyword"` and an ERROR in the server log.
 */
import fs from 'fs';
import path from 'path';
import { getRuntimeConfig } from '../config/runtimeConfig';
import { checkModelReadiness } from './embeddingService';
import { logDebug, logError } from './logger';

/** Why a semantic search request was answered in keyword mode. */
export interface SemanticFallbackNotice {
  /** The mode that produced `results`; always `keyword`. */
  usedMode: 'keyword';
  /** `model_not_cached_local_only`: the model is not cached and downloads are blocked. `semantic_search_failed`: any other failure. */
  reason: 'model_not_cached_local_only' | 'semantic_search_failed';
  /** One sentence for the caller: what happened, why, and what to change. */
  message: string;
  /** The server setting that removes the cause, when there is one. */
  setting?: string;
}

/**
 * Describe a semantic-to-keyword fallback for the caller. The raw error stays
 * in the server log: it can carry local paths and model URLs.
 */
export function buildSemanticFallbackNotice(): SemanticFallbackNotice {
  const cfg = getRuntimeConfig().semantic;
  let modelCached = false;
  try {
    // transformers.js caches under <cacheDir>/<org>/<name>/; checkModelReadiness
    // only knows the Python hub layout (models--<org>--<name>), so check both.
    const jsLayout = path.join(cfg.cacheDir, ...cfg.model.split('/'));
    modelCached = checkModelReadiness(cfg.model, cfg.cacheDir, cfg.localOnly).cached
      || (fs.existsSync(jsLayout) && fs.readdirSync(jsLayout).length > 0);
  } catch (err) {
    logDebug(`[search] Model readiness check failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (cfg.localOnly && !modelCached) {
    return {
      usedMode: 'keyword',
      reason: 'model_not_cached_local_only',
      message: `Semantic search was requested, but keyword mode was used: the embedding model '${cfg.model}' is not cached and INDEX_SERVER_SEMANTIC_LOCAL_ONLY blocks downloading it. Set INDEX_SERVER_SEMANTIC_LOCAL_ONLY=0 in the server environment and restart to allow the one-time download, or place the model in the model cache.`,
      setting: 'INDEX_SERVER_SEMANTIC_LOCAL_ONLY=0',
    };
  }
  return {
    usedMode: 'keyword',
    reason: 'semantic_search_failed',
    message: 'Semantic search was requested, but keyword mode was used because semantic search failed. The server log has the error (search for "Semantic search failed").',
  };
}

/**
 * Log a semantic search failure (message at ERROR, stack at DEBUG, as before
 * #867) and return the notice for the response.
 * @param err - The error semantic search threw
 * @returns The notice to attach as `semanticFallback`
 */
export function logSemanticFailureAndDescribe(err: unknown): SemanticFallbackNotice {
  const errMsg = err instanceof Error ? err.message : String(err);
  logError(`[search] Semantic search failed, falling back to keyword mode: ${errMsg}`);
  if (err instanceof Error && err.stack) logDebug(`[search] Semantic fallback stack trace: ${err.stack}`);
  return buildSemanticFallbackNotice();
}
