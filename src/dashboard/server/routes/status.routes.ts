/**
 * Status & Health Routes
 * Routes: GET /status, GET /health, GET /system/health, GET /system/resources
 */

import { Router, Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import v8 from 'v8';
import { MetricsCollector } from '../MetricsCollector.js';
import { CATALOG_SAMPLE_INTERVAL_MS, getCatalogSampler } from '../CatalogSampler.js';
import { getRuntimeConfig } from '../../../config/runtimeConfig.js';
import { activityRetentionDays } from '../../../config/serviceEnv.js';
import { describeInstructionsDir } from '../../../config/pathResolution.js';
import { logError } from '../../../services/logger.js';
import { catalogReadWarning } from '../../../services/storage/catalogPreparation.js';

// This project emits CommonJS, so `__filename` / `__dirname` are the portable
// way to ask "where does the code I am executing live?" (import.meta is
// unavailable under a CommonJS target).
const MODULE_PATH = __filename;

/**
 * Point budget for the catalog-history chart. Independent of the resource
 * `limit`: that one counts recent CPU/memory samples, while this bounds how
 * many points one time WINDOW is downsampled to (#771). A few hundred CSS
 * pixels of plot cannot show more than this anyway.
 */
const CATALOG_DEFAULT_POINTS = 1000;
const CATALOG_MIN_POINTS = 100;
const CATALOG_MAX_POINTS = 5000;
const MODULE_DIR = __dirname;

/**
 * Root of the *installation this code is actually running from*.
 *
 * Everything below resolves from here, never from `process.cwd()`. The server
 * is normally launched as `node <install>/dist/server/index-server.js` by an
 * MCP client whose working directory is some unrelated project folder, so
 * cwd-relative lookups silently found nothing (build time reported "unknown")
 * or, worse, found the *wrong* thing — `<cwd>/.git/HEAD` resolved to whatever
 * repo the client happened to be sitting in, so the dashboard displayed a
 * commit that had nothing to do with the running build.
 */
function findInstallRoot(): string | null {
  let dir = MODULE_DIR;
  for (let i = 0; i < 10; i++) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

const INSTALL_ROOT = findInstallRoot();

/** Derive short git commit (best-effort; never throws) */
function getGitCommit(): string | null {
  try {
    if (!INSTALL_ROOT) return null;
    const gitDir = path.join(INSTALL_ROOT, '.git');
    const head = path.join(gitDir, 'HEAD');
    if (!fs.existsSync(head)) {
      // Deployed copy has no .git — use the commit the deploy recorded.
      return getDeployManifestField('gitCommit');
    }
    let ref = fs.readFileSync(head, 'utf8').trim();
    if (ref.startsWith('ref:')) {
      const refPath = path.join(gitDir, ref.split(' ')[1]);
      if (fs.existsSync(refPath)) {
        ref = fs.readFileSync(refPath, 'utf8').trim();
      } else {
        // Packed refs (fresh clone / worktree) — fall back to the manifest.
        return getDeployManifestField('gitCommit');
      }
    }
    return ref.substring(0, 12);
  } catch { return null; }
}

/**
 * Build time, resolved install-relative. Tries, in order: the compiled entry
 * point's mtime, the deploy manifest's timestamp, and finally this module's own
 * mtime — the last of which always exists, so this never returns null in a
 * running server.
 */
function getBuildTime(): string | null {
  const candidates = INSTALL_ROOT
    ? [path.join(INSTALL_ROOT, 'dist', 'server', 'index-server.js')]
    : [];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        return new Date(fs.statSync(candidate).mtimeMs).toISOString();
      }
    } catch {/* ignore */}
  }
  const deployed = getDeployManifestField('deployedAt');
  if (deployed) return deployed;
  try {
    // Last resort: the file you are reading right now. Always present.
    return new Date(fs.statSync(MODULE_PATH).mtimeMs).toISOString();
  } catch {/* ignore */}
  return null;
}

/** Read a top-level field from deployment-manifest.json (written by deploy-local.ps1) */
function getDeployManifestField(field: string): string | null {
  try {
    if (!INSTALL_ROOT) return null;
    const manifestPath = path.join(INSTALL_ROOT, 'deployment-manifest.json');
    if (fs.existsSync(manifestPath)) {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const value = manifest?.[field];
      // Deploy writes placeholders like '<no-git-dir>' when it cannot resolve
      // a value; those are absence, not data.
      if (typeof value === 'string' && value && !value.startsWith('<')) return value.substring(0, 64);
    }
  } catch {/* ignore */}
  return null;
}

export function createStatusRoutes(metricsCollector: MetricsCollector): Router {
  const router = Router();

  /**
   * GET /api/status - Server status and basic info
   */
  router.get('/status', (_req: Request, res: Response) => {
    try {
      const snapshot = metricsCollector.getCurrentSnapshot();
      const git = getGitCommit();
      const buildTime = getBuildTime();
      const cfg = getRuntimeConfig();
      // #867 R4-1: the read-only fallback found by the preparation shows in the same banner as the decision's warning.
      const readWarning = catalogReadWarning();

      // Prevent stale caching of build/version metadata in browsers / proxies
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');

      res.json({
        status: 'online',
        version: snapshot.server.version,
        build: git || undefined,
        buildTime: buildTime || undefined,
        uptime: snapshot.server.uptime,
        startTime: snapshot.server.startTime,
        paths: {
          instructionsDir: cfg.index.baseDir,
          storageBackend: cfg.storage.backend,
          // 1.50.0: who chose the backend and why (same answer as the startup line and health_check).
          storageBackendSource: cfg.storage.backendSource,
          storageBackendReason: cfg.storage.backendReason,
          storageBackendWarning: cfg.storage.backendWarning ?? readWarning?.message,
          // #867 round 4, as health_check reports them: the database cannot be used
          // (status degraded; writes refused), and plain information about the catalog location.
          storageBackendUnusable: cfg.storage.backendUnusable ?? (readWarning ? readWarning.message : undefined),
          storageNote: describeInstructionsDir().note,
          sqlitePath: cfg.storage.backend === 'sqlite' ? cfg.storage.sqlitePath : undefined,
          backupsDir: cfg.dashboard.admin.backupsDir,
        },
        features: {
          messaging: cfg.messaging.enabled !== false,
        },
        timestamp: Date.now(),
      });
    } catch (error) {
      logError('[API] Status error:', error);
      res.status(500).json({
        error: 'Failed to get server status',
      });
    }
  });

  /**
   * GET /api/health - Health check endpoint
   */
  router.get('/health', (_req: Request, res: Response) => {
    try {
      const snapshot = metricsCollector.getCurrentSnapshot();
      const memUsage = snapshot.server.memoryUsage;
      // Thresholds (configurable via runtime configuration)
      const healthConfig = getRuntimeConfig().metrics.health;
      const memoryThreshold = healthConfig.memoryThreshold;
      const errorRateThreshold = healthConfig.errorRateThreshold;
      const minUptimeMs = healthConfig.minUptimeMs;

      // Simple health indicators (boolean flags)
      // Use V8 heap_size_limit (not heapTotal) for memory ratio -- V8 keeps
      // heapTotal only slightly above heapUsed, so heapUsed/heapTotal is
      // almost always >85% and would false-alarm on default thresholds.
      const heapLimit = v8.getHeapStatistics().heap_size_limit || memUsage.heapTotal;
      const isHealthy = {
        uptime: snapshot.server.uptime >= minUptimeMs,
        memory: (memUsage.heapUsed / Math.max(1, heapLimit)) < memoryThreshold,
        errors: snapshot.performance.errorRate < errorRateThreshold,
      } as const;

      const failingChecks = Object.entries(isHealthy)
        .filter(([, ok]) => !ok)
        .map(([k]) => k);

      const overallHealth = failingChecks.length === 0;

      res.status(overallHealth ? 200 : 503).json({
        status: overallHealth ? 'healthy' : 'degraded',
        checks: isHealthy,
        failingChecks,
        thresholds: {
          memoryRatio: memoryThreshold,
          errorRatePercent: errorRateThreshold,
          minUptimeMs
        },
        metrics: {
          uptimeMs: snapshot.server.uptime,
          memory: {
            heapUsed: memUsage.heapUsed,
            heapTotal: memUsage.heapTotal,
            heapLimit: v8.getHeapStatistics().heap_size_limit,
            ratio: memUsage.heapTotal ? memUsage.heapUsed / (v8.getHeapStatistics().heap_size_limit || memUsage.heapTotal) : 0
          },
          errorRate: snapshot.performance.errorRate
        },
        timestamp: Date.now(),
      });
    } catch (error) {
      logError('[API] Health check error:', error);
      res.status(500).json({
        status: 'error',
        error: 'Health check failed',
        timestamp: Date.now(),
      });
    }
  });

  /**
   * POST /api/system/reveal-path - Open one of the configured paths in the OS
   * file manager. Accepts only a fixed allowlist key (instructions | sqlite |
   * backups) — the server resolves the actual path from runtime config so the
   * client cannot supply an arbitrary filesystem path.
   *
   * Loopback-only by virtue of the dashboard binding to 127.0.0.1.
   */
  router.post('/system/reveal-path', (req: Request, res: Response) => {
    try {
      const key = String((req.body && (req.body as Record<string, unknown>).key) || '');
      const cfg = getRuntimeConfig();
      let target: string | undefined;
      switch (key) {
        case 'instructions': target = cfg.index.baseDir; break;
        case 'sqlite':       target = cfg.storage.backend === 'sqlite' ? cfg.storage.sqlitePath : undefined; break;
        case 'backups':      target = cfg.dashboard.admin.backupsDir; break;
        default:
          return res.status(400).json({ success: false, error: `unknown key: ${key}` });
      }
      if (!target) {
        return res.status(404).json({ success: false, error: `path not configured for key: ${key}` });
      }
      // For files (e.g. sqlite db) reveal the parent directory instead of trying
      // to open the file itself in the file manager.
      let toOpen = target;
      try {
        if (fs.existsSync(target) && fs.statSync(target).isFile()) {
          toOpen = path.dirname(target);
        } else if (!fs.existsSync(target)) {
          // Fall back to the parent if the leaf does not exist yet.
          toOpen = path.dirname(target);
        }
      } catch { /* ignore stat errors, attempt original */ }

      // Platform-appropriate "open folder" command. All args are server-derived
      // from runtime config; no user input ever reaches the spawned argv.
      let cmd: string;
      let args: string[];
      if (process.platform === 'win32') {
        // explorer.exe only understands backslash-separated paths. Config values
        // may contain forward slashes (e.g. from env vars or JSON), which cause
        // Explorer to silently open the default folder instead of the target.
        cmd = 'explorer.exe';
        args = [toOpen.replace(/\//g, '\\')];
      } else if (process.platform === 'darwin') {
        cmd = 'open';
        args = [toOpen];
      } else {
        cmd = 'xdg-open';
        args = [toOpen];
      }
      // nosemgrep: javascript.lang.security.audit.detect-child-process.detect-child-process -- args resolved from server-side runtimeConfig allowlist; no user input
      const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
      child.on('error', () => { /* ignore — best-effort */ });
      child.unref();

      res.json({ success: true, key, path: toOpen, timestamp: Date.now() });
    } catch (error) {
      logError('[API] reveal-path error:', error);
      res.status(500).json({ success: false, error: 'Failed to reveal path' });
    }
  });

  /**
   * GET /api/system/health - Advanced system health metrics
   */
  router.get('/system/health', (_req: Request, res: Response) => {
    try {
      const systemHealth = metricsCollector.getSystemHealth();
      res.json({
        success: true,
        data: systemHealth,
        timestamp: Date.now()
      });
    } catch (error) {
      logError('[API] System health error:', error);
      res.status(500).json({
        error: 'Failed to get system health',
      });
    }
  });

  /**
   * GET /api/system/resources - CPU & memory sample history (for long-term monitoring UI)
   * query params:
   *   limit             number of most recent CPU/memory samples
   *   since             epoch ms; start of the catalog-history window (absent = all retained)
   *   catalogMaxPoints  point budget the catalog window is downsampled to
   *
   * The windowed catalog read (and `catalogWindow` in the response) only runs
   * when `since` or `catalogMaxPoints` is given. Without either, catalog
   * history is the newest `limit` samples as before.
   */
  router.get('/system/resources', (req: Request, res: Response) => {
    try {
      const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 200;
      // Reject a non-numeric `since` instead of letting NaN through. Downstream
      // the predicate is `ts >= ?`, and `ts >= NaN` is false for every row, so
      // `?since=garbage` would return an EMPTY series with `success: true` —
      // a silent wrong answer that reads as "no data in this window" rather
      // than as a bad request.
      let since: number | undefined;
      if (req.query.since !== undefined) {
        const parsed = parseInt(req.query.since as string, 10);
        if (!Number.isFinite(parsed)) {
          return res.status(400).json({
            success: false,
            error: `Invalid 'since': expected an epoch-millisecond integer, got ${JSON.stringify(req.query.since)}`,
          });
        }
        since = parsed;
      }
      let maxPoints = CATALOG_DEFAULT_POINTS;
      if (req.query.catalogMaxPoints !== undefined) {
        const parsed = parseInt(req.query.catalogMaxPoints as string, 10);
        if (!Number.isFinite(parsed)) {
          return res.status(400).json({
            success: false,
            error: `Invalid 'catalogMaxPoints': expected an integer, got ${JSON.stringify(req.query.catalogMaxPoints)}`,
          });
        }
        maxPoints = Math.min(CATALOG_MAX_POINTS, Math.max(CATALOG_MIN_POINTS, parsed));
      }
      const history = metricsCollector.getResourceHistory(limit);
      const catalogSampler = getCatalogSampler();

      // Catalog history is the sampled series — real observations at real
      // wall-clock times.
      //
      // This replaces a synthesized `indexTimeline` that sorted entries by
      // createdAt and cumulatively summed each entry's *current* usage and
      // signal state. That plotted today's state against entry birth dates: a
      // signal recorded last week appeared at the entry's creation date months
      // earlier, the x-axis was entry rank rather than time, and the first few
      // points had denominators of 1-3 so the leading edge was pinned to 0% or
      // 100%. Every slope on it was an artifact of when entries were created.
      //
      // The window is the whole requested range downsampled to a point budget,
      // NOT the resource `limit`: passing that limit through kept only the
      // newest 2000 rows, so 7d/30d/90d/All all returned the same tail (#771).
      //
      // Only the chart asks for a window. The resource-trend poll in admin.html
      // calls `?limit=300` every 10s and never reads catalog history, so
      // running a bucketed scan of all retention for it would be wasted work;
      // it keeps the plain newest-`limit` read and gets no `catalogWindow`.
      const windowed = since !== undefined || req.query.catalogMaxPoints !== undefined;
      const until = Date.now();
      const win = windowed ? catalogSampler?.getDurableWindow({ since, until, maxPoints }) : undefined;
      const catalogHistory = windowed
        ? win?.samples ?? []
        : catalogSampler?.getDurableHistory(limit) ?? [];

      res.json({
        success: true,
        data: history,
        catalogHistory,
        // What the window covers, so the chart can draw the requested range
        // rather than the span of whatever samples came back, and say when it
        // downsampled.
        ...(windowed ? {
          catalogWindow: {
            since: since ?? null,
            until,
            maxPoints,
            observedCount: win?.observedCount ?? 0,
            returnedCount: catalogHistory.length,
            bucketMs: win?.bucketMs ?? 0,
            oldestRetained: win?.oldestRetained ?? null,
            retentionDays: activityRetentionDays(),
            source: win?.source ?? null,
            // Expected spacing between observations. A longer interval with no
            // observation is missing coverage, which the chart shows as a gap
            // rather than interpolating across it (#770).
            sampleIntervalMs: CATALOG_SAMPLE_INTERVAL_MS,
          },
        } : {}),
        limit,
        sampleCount: history.samples.length,
        catalogSampleCount: catalogHistory.length,
        timestamp: Date.now()
      });
    } catch (error) {
      logError('[API] System resources error:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to get system resource history',
      });
    }
  });

  return router;
}
