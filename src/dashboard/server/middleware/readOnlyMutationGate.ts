/**
 * Router-level read-only gate for the dashboard `/api` surface (#673).
 *
 * Under `INDEX_SERVER_MUTATION=0` every non-GET request is refused with
 * `403 { error: 'mutation_disabled' }` BEFORE it reaches a route handler,
 * unless the route is on {@link READ_ONLY_NON_GET_ROUTES}. Deny-by-default is
 * the point: before this, each route decided for itself, and
 * `POST /api/instructions`, `POST /api/messages` and
 * `POST /api/admin/maintenance/backup` all wrote under a runtime the operator
 * had declared read-only. A route added later is refused until someone
 * argues it onto the allowlist.
 *
 * This gate is deliberately independent of authentication and origin checks
 * (#672): it answers "may this runtime write at all", not "who is asking".
 * The flag is read per request, so it tracks `reloadRuntimeConfig()`.
 */
import { Request, Response, NextFunction } from 'express';
import { isMutationEnabled, MUTATION_DISABLED_REASON } from '../../../services/mutationGate.js';
import { logAudit } from '../../../services/auditLog.js';
import { catalogGateReason } from '../../../services/catalogGateProbe.js';

/**
 * Non-GET routes (as mounted on the `/api` router) that are safe in a
 * read-only runtime. Each entry states why it cannot write durable state.
 */
export const READ_ONLY_NON_GET_ROUTES: ReadonlySet<string> = new Set([
  // Opens the DB with { readOnly: true } and only admits SELECT/PRAGMA/EXPLAIN.
  'POST /sqlite/query',
  // PRAGMA integrity_check on a { readOnly: true } handle.
  'POST /sqlite/integrity-check',
  // Bridge to MCP tool handlers; every handler is gated per tool by
  // registerHandler() (services/mutationGate.ts), so reads pass and writes
  // are refused with the same mutation_disabled reason.
  'POST /tools/:name',
  // Spawns the OS file manager on a config-derived path; writes nothing.
  'POST /system/reveal-path',
]);

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function toMatcher(route: string): { method: string; re: RegExp } {
  const [method, pattern] = route.split(' ');
  const body = pattern.split('/').map(seg => seg.startsWith(':') ? '[^/]+' : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('/');
  return { method, re: new RegExp(`^${body}/?$`) };
}
const MATCHERS = [...READ_ONLY_NON_GET_ROUTES].map(toMatcher);

/** True when `method path` (path relative to the /api mount) is allowlisted. */
export function isReadOnlySafeRoute(method: string, reqPath: string): boolean {
  const m = method.toUpperCase();
  return MATCHERS.some(x => x.method === m && x.re.test(reqPath));
}

/**
 * Dashboard routes that change the instruction catalog (#867). Reference mode
 * (INDEX_SERVER_REFERENCE_MODE=1) makes the catalog read-only for every client,
 * so these are refused there even though a person is driving the dashboard.
 * First-write confirmation does not apply: a person saving in the dashboard is
 * already the human decision that confirmation exists to obtain. MCP tool
 * calls through `POST /tools/:name` are gated per tool in registerHandler.
 */
export const CATALOG_WRITE_ROUTES: ReadonlySet<string> = new Set([
  'POST /instructions',
  'PUT /instructions/:name',
  'DELETE /instructions/:name',
  'PUT /instructions_archived/:name',
  'POST /instructions/:name/archive',
  'POST /instructions_archived/:name/restore',
  'DELETE /instructions_archived/:name',
  'POST /admin/maintenance/normalize',
  'POST /admin/maintenance/restore',
  'POST /admin/maintenance/backup/import',
  'POST /sqlite/restore',
  'POST /sqlite/reset',
  'POST /sqlite/migrate',
  'POST /sqlite/groom',
]);
const CATALOG_MATCHERS = [...CATALOG_WRITE_ROUTES].map(toMatcher);

/** True when `method path` (relative to the /api mount) changes the catalog. */
export function isCatalogWriteRoute(method: string, reqPath: string): boolean {
  const m = method.toUpperCase();
  return CATALOG_MATCHERS.some(x => x.method === m && x.re.test(reqPath));
}

export function readOnlyMutationGate(req: Request, res: Response, next: NextFunction): void {
  if (!SAFE_METHODS.has(req.method.toUpperCase()) && isCatalogWriteRoute(req.method, req.path) && catalogGateReason() === 'reference_mode_read_only') {
    try {
      logAudit('mutation_blocked', undefined, { route: `${req.method} ${req.path}`, reason: 'reference_mode_read_only' }, 'http');
    } catch { /* audit must never break the refusal */ }
    res.status(403).json({
      success: false,
      error: 'reference_mode_read_only',
      message: `This server runs in reference mode (INDEX_SERVER_REFERENCE_MODE=1), so its catalog is read-only. ${req.method} ${req.baseUrl}${req.path} is refused and nothing was written.`,
      hint: 'Restart the server without INDEX_SERVER_REFERENCE_MODE=1 to allow catalog changes.',
      timestamp: Date.now(),
    });
    return;
  }
  if (SAFE_METHODS.has(req.method.toUpperCase()) || isMutationEnabled() || isReadOnlySafeRoute(req.method, req.path)) {
    next();
    return;
  }
  try {
    logAudit('mutation_blocked', undefined, { route: `${req.method} ${req.path}`, reason: MUTATION_DISABLED_REASON }, 'http');
  } catch { /* audit must never break the refusal */ }
  res.status(403).json({
    success: false,
    error: MUTATION_DISABLED_REASON,
    message: `This server was started with INDEX_SERVER_MUTATION=0 (explicit read-only runtime). ${req.method} ${req.baseUrl}${req.path} is refused and nothing was written.`,
    hint: 'Restart the server without INDEX_SERVER_MUTATION=0 to re-enable writes.',
    timestamp: Date.now(),
  });
}
