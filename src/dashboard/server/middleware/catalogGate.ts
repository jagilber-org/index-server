/**
 * The dashboard's catalog preparation gate (#867 storage round 4, review R3-1).
 *
 * Before the catalog is prepared (catalogPreparation.ts: the pre-upgrade
 * snapshot, seeding, the record upgrade or the one-time SQLite import), no
 * dashboard route may read or write it. Round 3 let every `/api` route run
 * and relied on the gate inside the catalog accessors; the SQLite routes open
 * the database themselves and never met it. `POST /api/sqlite/restore`
 * answered success during an import, the import went on writing into the
 * restored database, and about 8,300 of 20,005 entries were missing.
 *
 * Deny by default, as the read-only gate (readOnlyMutationGate.ts): while
 * the catalog is not ready, every `/api` request waits a moment and is then
 * refused with 503 `catalog_preparing`, unless its route is on
 * {@link CATALOG_FREE_API_ROUTES}, each with the reason it never touches the
 * catalog or its database. A route added later is refused until someone
 * argues it onto that list. Routes mounted outside `/api` are listed in
 * {@link CATALOG_FREE_TOP_LEVEL_ROUTES}; src/tests/unit/dashboard/
 * issue867DashboardCatalogGate.spec.ts walks every registered route and
 * fails for one that is on neither list nor its own list of gated routes.
 */

export interface CatalogFreeRoute {
  /** HTTP method, upper case; `ALL` for router.all(). */
  method: string;
  /** The route path as registered (Express syntax), relative to its mount point. */
  path: string;
  /** Why the route never reads or writes the catalog or its database. */
  reason: string;
}

const METRICS = 'in-memory metrics (MetricsCollector); no catalog access';

/** `/api` routes that answer while the catalog is being prepared. Everything else waits for it. */
export const CATALOG_FREE_API_ROUTES: readonly CatalogFreeRoute[] = [
  { method: 'GET', path: '/status', reason: 'version, uptime and the configured paths and backend (runtime config); reads no entry' },
  { method: 'GET', path: '/health', reason: 'process health from metrics; reads no entry' },
  { method: 'GET', path: '/system/health', reason: 'process and host health (CPU, memory); no catalog access' },
  { method: 'GET', path: '/system/resources', reason: 'process resource samples; no catalog access' },
  { method: 'GET', path: '/tools', reason: 'the registered tool names and their metrics; no catalog access' },
  { method: 'GET', path: '/tools/:toolName', reason: METRICS },
  { method: 'POST', path: '/tools/:name', reason: 'calls a tool handler through the registry, which applies the same gate per tool (CATALOG_FREE_TOOLS in server/registry.ts): health_check, messaging and feedback answer, every other tool gets the same retryable refusal' },
  { method: 'GET', path: '/metrics', reason: METRICS },
  { method: 'GET', path: '/metrics/history', reason: METRICS },
  { method: 'GET', path: '/performance', reason: METRICS },
  { method: 'GET', path: '/performance/detailed', reason: METRICS },
  { method: 'GET', path: '/realtime', reason: METRICS },
  { method: 'GET', path: '/streaming/data', reason: METRICS },
  { method: 'GET', path: '/charts/tool-usage', reason: METRICS },
  { method: 'GET', path: '/charts/performance', reason: METRICS },
  { method: 'GET', path: '/charts/timerange', reason: METRICS },
  { method: 'GET', path: '/charts/export', reason: METRICS },
  { method: 'GET', path: '/analytics/advanced', reason: METRICS },
  { method: 'GET', path: '/logs', reason: 'tails the server log file; no catalog access' },
  { method: 'GET', path: '/logs/stream', reason: 'streams the server log file; no catalog access' },
  { method: 'GET', path: '/instances', reason: 'running instances from the state folder\'s instance files; no catalog access' },
  { method: 'GET', path: '/scripts', reason: 'the client scripts shipped with the package; no catalog access' },
  { method: 'GET', path: '/scripts/:name', reason: 'a client script shipped with the package; no catalog access' },
  { method: 'GET', path: '/alerts/active', reason: 'alerts held by MetricsCollector; no catalog access' },
  { method: 'GET', path: '/admin/flags', reason: 'the flag catalog (runtime config); no catalog access' },
  { method: 'GET', path: '/admin/config', reason: 'the runtime configuration; no catalog access' },
  { method: 'GET', path: '/admin/sessions', reason: 'admin sessions held in memory; no catalog access' },
  { method: 'GET', path: '/admin/connections', reason: 'WebSocket connections held in memory; no catalog access' },
  { method: 'GET', path: '/admin/sessions/history', reason: 'session history in the state folder; no catalog access' },
  { method: 'GET', path: '/admin/events', reason: 'the in-memory event ring; no catalog access' },
  { method: 'GET', path: '/admin/events/counts', reason: 'the in-memory event ring; no catalog access' },
  { method: 'GET', path: '/admin/synthetic/status', reason: 'the state of a synthetic run, in memory; no catalog access' },
  // Messaging and feedback are allowed through on purpose: their own stores, not the catalog.
  { method: 'POST', path: '/messages', reason: 'messaging store (not the catalog)' },
  { method: 'GET', path: '/messages/channels', reason: 'messaging store (not the catalog)' },
  { method: 'GET', path: '/messages/stats', reason: 'messaging store (not the catalog)' },
  { method: 'GET', path: '/messages/by-id/:id', reason: 'messaging store (not the catalog)' },
  { method: 'PUT', path: '/messages/by-id/:id', reason: 'messaging store (not the catalog)' },
  { method: 'GET', path: '/messages/thread/:parentId', reason: 'messaging store (not the catalog)' },
  { method: 'GET', path: '/messages/:channel', reason: 'messaging store (not the catalog)' },
  { method: 'POST', path: '/messages/ack', reason: 'messaging store (not the catalog)' },
  { method: 'DELETE', path: '/messages', reason: 'messaging store (not the catalog)' },
  { method: 'POST', path: '/messages/inbound', reason: 'messaging store (not the catalog)' },
  { method: 'POST', path: '/messages/reply', reason: 'messaging store (not the catalog)' },
  { method: 'ALL', path: '/messaging,/messaging/{*splat}', reason: 'a 404 that points to /api/messages; no store access' },
  { method: 'GET', path: '/admin/feedback', reason: 'feedback store (not the catalog)' },
  { method: 'POST', path: '/admin/feedback', reason: 'feedback store (not the catalog)' },
  { method: 'GET', path: '/admin/feedback/:id', reason: 'feedback store (not the catalog)' },
  { method: 'PATCH', path: '/admin/feedback/:id', reason: 'feedback store (not the catalog)' },
  { method: 'DELETE', path: '/admin/feedback', reason: 'feedback store (not the catalog)' },
  { method: 'DELETE', path: '/admin/feedback/:id', reason: 'feedback store (not the catalog)' },
];

/** Routes registered outside the `/api` router (routes/index.ts, multiInstanceStartup.ts), so outside this gate. */
export const CATALOG_FREE_TOP_LEVEL_ROUTES: readonly CatalogFreeRoute[] = [
  { method: 'GET', path: '/', reason: 'a redirect to /admin' },
  { method: 'GET', path: '/admin', reason: 'the admin page itself (static HTML); its data comes from gated /api routes' },
  { method: 'GET', path: '/health', reason: 'process health from metrics; reads no entry' },
  { method: 'GET', path: '/api/docs/:name', reason: 'panel documentation shipped with the package' },
  { method: 'GET', path: '/api/screenshots/:name', reason: 'screenshots shipped with the package' },
  { method: 'GET', path: '/tools.json', reason: 'the registered tool names and their metrics' },
  { method: 'GET', path: '/ws-info', reason: 'the WebSocket URL; the WebSocket carries only metrics (WebSocketManager.ts)' },
  { method: 'POST', path: '/mcp/rpc', reason: 'MCP over HTTP: calls tool handlers through the registry, which applies the gate per tool' },
  { method: 'GET', path: '/mcp/health', reason: 'transport liveness; no catalog access' },
  { method: 'GET', path: '/mcp/leader', reason: 'leader identity from the state folder; no catalog access' },
];

/** Express path syntax (`:param`, `{*splat}`, comma lists) to a whole-path matcher. */
function toMatcher(p: string): RegExp {
  const alternatives = p.split(',').map(one => one.trim()
    .replace(/[.+?^$()[\]\\|]/g, '\\$&')
    .replace(/\{\*[A-Za-z0-9_]+\}/g, '.*')
    .replace(/:[A-Za-z0-9_]+/g, '[^/]+'));
  return new RegExp(`^(?:${alternatives.join('|')})/?$`);
}

const COMPILED = CATALOG_FREE_API_ROUTES.map(r => ({ ...r, re: toMatcher(r.path) }));

/**
 * The catalog-free route that `method` and `path` (as seen by the `/api`
 * router) reach, or undefined when the request must wait for the catalog.
 */
export function catalogFreeApiRoute(method: string, path: string): CatalogFreeRoute | undefined {
  const m = method.toUpperCase();
  const methodOk = (r: CatalogFreeRoute): boolean => r.method === 'ALL' || r.method === m || (m === 'HEAD' && r.method === 'GET');
  return COMPILED.find(r => methodOk(r) && r.re.test(path));
}
