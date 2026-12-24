import { registerHandler, getMetricsRaw } from '../server/registry';
import { getIndexStateAsync, getRawIndexState } from '../services/indexContext';
import { featureStatus } from '../services/features';
import { getActiveInstances } from '../dashboard/server/InstanceManager';

import { getValidationMetrics } from './validationService';
import { getAuditLogHealth } from './auditLog';
import { getCounters, getFeatureFlagMap } from './features';
import { getRevisionMetrics } from './storage/revisionMetrics'; // Epic #668 S10
import { findPackageVersion } from '../utils/version';
import { embeddingCacheStats } from './embeddingService';
import { peekEmbeddingStore } from './storage/factory';
import { getRuntimeConfig } from '../config/runtimeConfig';
import { describeInstructionsDir } from '../config/pathResolution';
import { catalogReadiness, describeReadiness, isCatalogReady } from './storage/catalogPreparation';
registerHandler('metrics_snapshot', () => {
  const raw = getMetricsRaw();
  const methods = Object.entries(raw)
    .map(([method, rec]) => ({
      method,
      count: rec.count,
      avgMs: rec.count ? +(rec.totalMs / rec.count).toFixed(2) : 0,
      maxMs: +rec.maxMs.toFixed(2),
    }))
    .sort((a, b) => a.method.localeCompare(b.method));
  const features = featureStatus();
  const validation = getValidationMetrics();
  return { generatedAt: new Date().toISOString(), methods, features, validation, revisions: getRevisionMetrics() };
});
// health_check retained here (meta_tools provided by shim for rich output)
// Version resolution goes through the shared candidate-list helper (#524, #506):
// under MCP stdio launch process.cwd() is the *client's* directory, so a
// cwd-only lookup silently reports 0.0.0. findPackageVersion() falls back to a
// __dirname-relative path and WARNs when no candidate resolves (OB-5).
const VERSION = findPackageVersion(__dirname);

interface HealthIndexSummary {
  scanned: number;
  accepted: number;
  skipped: number;
  reasons: Record<string, number>;
  salvage?: Record<string, number>;
  softWarnings?: Record<string, number>;
}

/**
 * Above this many cached vectors per process, standalone mode holds one copy of
 * the cache (and the model) per MCP session (design_676_body_vectors.md
 * section 5.1: about 37 MB rss at 20,000 vectors, 16 standalone pids in #702).
 */
const SEMANTIC_CACHE_RECOMMEND_ABOVE = 20_000;

interface HealthSemantic {
  loaded: boolean;
  cacheVectors: number;
  cacheBytes: number;
  lastSeenGeneration: string | null;
  recommendation?: string;
}

/**
 * The in-process embedding cache of the store searches use (#676 S6a). Reads
 * only: an unresolved store is never built. `loaded` is false until a search
 * has loaded the cache, so "nothing loaded yet" is not reported as a cache of
 * 0 vectors. lastSeenGeneration is the generation the cache last absorbed,
 * which trails the store's until the next semantic search re-reads it.
 */
function semanticHealth(): HealthSemantic {
  const store = peekEmbeddingStore();
  const stats = store ? embeddingCacheStats(store) : null;
  const semantic: HealthSemantic = {
    loaded: stats !== null,
    cacheVectors: stats?.vectors ?? 0,
    cacheBytes: stats?.bytes ?? 0,
    lastSeenGeneration: stats?.lastSeenGeneration ?? null,
  };
  // Health cannot count the other standalone processes on the host, so the
  // advice is conditional on there being several (design section 5.1).
  if (semantic.cacheVectors > SEMANTIC_CACHE_RECOMMEND_ABOVE && getRuntimeConfig().server.instanceMode === 'standalone') {
    semantic.recommendation = `Cache holds ${semantic.cacheVectors} vectors (> ${SEMANTIC_CACHE_RECOMMEND_ABOVE}) in standalone mode. If several index-server processes run on this host, set INDEX_SERVER_MODE=auto so one leader process holds the cache and the model.`;
  }
  return semantic;
}

/** Which catalog backend, and why: the same answer the startup line logged. */
function storageHealth(): { backend: 'json' | 'sqlite'; source: string; reason: string; recordFile: string; catalogDir: string; sqlitePath: string; warning?: string; note?: string } {
  const cfg = getRuntimeConfig();
  const s = cfg.storage;
  // The backend's warning, as the startup line carries it; the catalog location's note (D-S10, N14) is not a warning.
  const note = describeInstructionsDir().note;
  return {
    backend: s.backend, source: s.backendSource, reason: s.backendReason, recordFile: s.backendRecordFile, catalogDir: cfg.index.baseDir, sqlitePath: s.sqlitePath,
    ...(s.backendWarning ? { warning: s.backendWarning } : {}), ...(note ? { note } : {}),
  };
}

registerHandler('health_check', async () => {
  let summary: HealthIndexSummary | undefined;
  if (isCatalogReady()) try {
    // #867 round 3: health_check answers within milliseconds whatever the catalog size. It reports the
    // catalog already in memory, and loads it only on SQLite (a few hundred ms at 20,000 rows); a first
    // JSON load of 20,000 files held the event loop 10.9 s (measured), so health_check leaves it to the first tool call.
    const loaded = getRawIndexState() ?? (getRuntimeConfig().storage.backend === 'sqlite' ? await getIndexStateAsync() : null);
    const st = (loaded ?? {}) as unknown as { loadSummary?: HealthIndexSummary };
    if (st.loadSummary) {
      const s = st.loadSummary;
      summary = {
        scanned: s.scanned,
        accepted: s.accepted,
        skipped: s.skipped,
        reasons: s.reasons,
        salvage: s.salvage,
        softWarnings: s.softWarnings,
      };
    }
  } catch { /* swallow to keep health resilient */ }

  // Instance discovery — resilient: never fail health due to port-file read errors
  let instances: Array<{ pid: number; port: number; host: string; startedAt: string; current: boolean }> = [];
  try {
    instances = getActiveInstances().map(i => ({
      pid: i.pid,
      port: i.port,
      host: i.host,
      startedAt: i.startedAt,
      current: i.current,
    }));
  } catch { /* swallow */ }

  // Expose usage invariant repair counters so operators can see silent data reconstruction
  const allCounters = getCounters();
  const repairCounters: Record<string, number> = {};
  for (const [key, val] of Object.entries(allCounters)) {
    if (key.startsWith('usage:') && val > 0) repairCounters[key] = val;
  }

  // N11: 'degraded' while this catalog's database cannot be used (reads fall back to the JSON files, writes are refused).
  // #867 round 3: also while the catalog is still being prepared (catalog.reason says which), so agents see one status.
  const catalog = catalogReadiness();
  const preparing = catalog.state !== 'ready';
  return {
    // #867 round 4 (R4-2): also while the catalog is served read-only from its JSON folder because its database cannot be used.
    status: getRuntimeConfig().storage.backendUnusable || preparing || catalog.readOnlyFallback ? 'degraded' : 'ok',
    timestamp: new Date().toISOString(),
    version: VERSION,
    storage: storageHealth(),
    // #867 round 3: whether the catalog is prepared yet; while it is not, other tools answer "still preparing".
    catalog: { ...catalog, reason: preparing ? 'catalog_preparing' : catalog.readOnlyFallback ? 'read_only_fallback' : 'ready', ...(preparing ? { message: describeReadiness(catalog) } : catalog.readOnlyFallback ? { message: catalog.readOnlyFallback } : {}) },
    pid: process.pid,
    uptime: Math.round(process.uptime()),
    index: summary,
    instances,
    audit: getAuditLogHealth(),
    features: getFeatureFlagMap(),
    semantic: semanticHealth(),
    ...(Object.keys(repairCounters).length ? { usageRepairs: repairCounters } : {}),
  };
});

export {};
