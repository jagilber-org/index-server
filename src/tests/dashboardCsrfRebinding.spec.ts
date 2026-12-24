/**
 * Issue #672 — the dashboard admin API was CSRF / DNS-rebinding exploitable on
 * a default install.
 *
 * With no INDEX_SERVER_ADMIN_API_KEY (the default), `dashboardAdminAuth`
 * passed any loopback socket, and a browser request from a hostile page
 * arrives FROM loopback. The CORS layer only decided whether to echo a
 * loopback Origin; it never rejected a foreign one, so a "simple" request
 * (`Content-Type: text/plain`, no preflight) executed. Nothing checked the
 * Host header, so a DNS-rebound page (Host: evil.example) was same-origin to
 * itself and could read and write every route.
 *
 * These tests drive a REAL DashboardServer over real sockets. They were
 * written first and were red on main at 4196b24:
 *   - cross-origin text/plain POST /api/admin/clear-metrics  -> 200 (executed)
 *   - Host: evil.example POST/GET                            -> 200
 *
 * The route-sweep test replaces every route handler with a sentinel that
 * answers 299, so if the guard is removed the sweep goes red naming each
 * route it reached — without executing a single real (destructive) handler.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import WebSocket from 'ws';
import { DashboardServer } from '../dashboard/server/DashboardServer.js';
import { reloadRuntimeConfig } from '../config/runtimeConfig.js';
import { parseAllowedHosts } from '../config/dashboardConfig.js';
import { evaluateRequestOrigin, hostnameOf, isAllowedHost } from '../dashboard/server/middleware/requestOriginGuard.js';
import { requestLoopback, type LoopbackHttpResponse } from './util/loopbackHttp';

const EVIL_ORIGIN = 'http://evil.example';

interface Target { base: string; port: number; hostHeader: string }

async function startServer(enableWebSockets = false): Promise<{ server: DashboardServer; target: Target }> {
  const server = new DashboardServer({ host: '127.0.0.1', port: 0, enableWebSockets, enableCors: true });
  await server.start();
  const info = server.getServerInfo();
  if (!info) throw new Error('dashboard did not report a bound address');
  return { server, target: { base: info.url, port: info.port, hostHeader: `127.0.0.1:${info.port}` } };
}

function send(
  target: Target,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<LoopbackHttpResponse> {
  const finalHeaders: Record<string, string> = { Host: target.hostHeader, ...headers };
  if (body !== undefined && !Object.keys(finalHeaders).some(h => h.toLowerCase() === 'content-type')) {
    finalHeaders['Content-Type'] = 'text/plain';
  }
  return requestLoopback({ url: `${target.base}${path}`, method, headers: finalHeaders, body });
}

describe('dashboard request-origin guard (#672)', () => {
  let server: DashboardServer;
  let target: Target;

  beforeAll(async () => {
    delete process.env.INDEX_SERVER_ADMIN_API_KEY;
    delete process.env.INDEX_SERVER_DASHBOARD_ALLOWED_HOSTS;
    reloadRuntimeConfig();
    ({ server, target } = await startServer());
  });

  afterAll(async () => {
    await server?.stop();
  });

  // ── The exploit, as reported ──────────────────────────────────────────────

  describe('CSRF: a hostile page cannot drive mutating routes', () => {
    const harmlessMutations = ['/api/admin/clear-metrics', '/api/admin/cache/clear'];

    for (const path of harmlessMutations) {
      it(`rejects a cross-origin text/plain POST ${path} (no preflight)`, async () => {
        const res = await send(target, 'POST', path, { Origin: EVIL_ORIGIN }, '{}');
        expect(res.status, res.body).toBe(403);
      });
    }

    it('rejects a POST from a DIFFERENT loopback origin (another local app / port)', async () => {
      const res = await send(target, 'POST', '/api/admin/clear-metrics', { Origin: 'http://127.0.0.1:1' }, '{}');
      expect(res.status, res.body).toBe(403);
    });

    it('rejects Origin: null (sandboxed iframe / data: URL)', async () => {
      const res = await send(target, 'POST', '/api/admin/clear-metrics', { Origin: 'null' }, '{}');
      expect(res.status, res.body).toBe(403);
    });

    it('rejects a foreign Referer when Origin is absent', async () => {
      const res = await send(target, 'POST', '/api/admin/clear-metrics', { Referer: `${EVIL_ORIGIN}/page` }, '{}');
      expect(res.status, res.body).toBe(403);
    });

    it('rejects a mutating request with no Origin, no Referer and no custom header', async () => {
      const res = await send(target, 'POST', '/api/admin/clear-metrics', {}, '{}');
      expect(res.status, res.body).toBe(403);
    });

    it('does not let a custom header launder a foreign Origin', async () => {
      const res = await send(target, 'POST', '/api/admin/clear-metrics', { Origin: EVIL_ORIGIN, 'X-Index-Server': '1' }, '{}');
      expect(res.status, res.body).toBe(403);
    });
  });

  describe('DNS rebinding: a foreign Host header is refused', () => {
    it('rejects a rebound POST whose Origin matches the rebound Host', async () => {
      const evilHost = `evil.example:${target.port}`;
      const res = await send(target, 'POST', '/api/admin/clear-metrics', { Host: evilHost, Origin: `http://${evilHost}` }, '{}');
      expect(res.status, res.body).toBe(403);
    });

    it('rejects a rebound GET (reading the catalog is also an exfiltration)', async () => {
      const res = await send(target, 'GET', '/api/instructions', { Host: `evil.example:${target.port}` });
      expect(res.status, res.body).toBe(403);
    });

    it('rejects a loopback-lookalike DNS name (127.0.0.1.nip.io)', async () => {
      const res = await send(target, 'GET', '/api/status', { Host: `127.0.0.1.nip.io:${target.port}` });
      expect(res.status, res.body).toBe(403);
    });
  });

  // ── Acceptance: every mutating route, three attack shapes ────────────────

  it('every mutating route returns 403 for cross-origin, foreign-Host and missing-header requests', async () => {
    const { server: sweepServer, target: sweepTarget } = await startServer();
    try {
      const routes = replaceHandlersWithSentinel(sweepServer);
      const mutating = routes.filter(r => r.method !== 'get' && r.method !== 'head' && r.method !== 'options');
      // Sanity: the sweep must actually find the surface, or it proves nothing.
      expect(mutating.length).toBeGreaterThan(40);
      expect(mutating.map(r => r.path)).toContain('/api/admin/config');
      expect(mutating.map(r => r.path)).toContain('/api/instructions');

      const evilHost = `evil.example:${sweepTarget.port}`;
      const attacks: Array<{ name: string; headers: Record<string, string> }> = [
        { name: 'cross-origin', headers: { Origin: EVIL_ORIGIN } },
        { name: 'foreign-host', headers: { Host: evilHost, Origin: `http://${evilHost}` } },
        { name: 'missing-custom-header', headers: {} },
      ];

      const failures: string[] = [];
      for (const route of mutating) {
        for (const attack of attacks) {
          const res = await send(sweepTarget, route.method.toUpperCase(), route.path, attack.headers, '{}');
          if (res.status !== 403) failures.push(`${attack.name} ${route.method.toUpperCase()} ${route.path} -> ${res.status}`);
        }
      }
      expect(failures, `requests that reached a handler:\n${failures.join('\n')}`).toEqual([]);
    } finally {
      await sweepServer.stop();
    }
  });

  // ── The legitimate client must keep working ──────────────────────────────

  describe('legitimate callers are unaffected', () => {
    it('accepts a same-origin POST (what the dashboard UI sends)', async () => {
      const res = await send(target, 'POST', '/api/admin/clear-metrics', {
        Origin: target.base,
        'Content-Type': 'application/json',
      }, '{}');
      expect(res.status, res.body).toBe(200);
    });

    it('accepts a same-origin POST addressed via localhost', async () => {
      const res = await send(target, 'POST', '/api/admin/clear-metrics', {
        Host: `localhost:${target.port}`,
        Origin: `http://localhost:${target.port}`,
        'Content-Type': 'application/json',
      }, '{}');
      expect(res.status, res.body).toBe(200);
    });

    it('accepts a same-origin Referer when Origin is absent', async () => {
      const res = await send(target, 'POST', '/api/admin/clear-metrics', {
        Referer: `${target.base}/admin`,
        'Content-Type': 'application/json',
      }, '{}');
      expect(res.status, res.body).toBe(200);
    });

    it('accepts a non-browser client that sends X-Index-Server', async () => {
      const res = await send(target, 'POST', '/api/admin/clear-metrics', {
        'X-Index-Server': '1',
        'Content-Type': 'application/json',
      }, '{}');
      expect(res.status, res.body).toBe(200);
    });

    it('serves the dashboard page and static assets to loopback Hosts', async () => {
      for (const host of [`127.0.0.1:${target.port}`, `localhost:${target.port}`, `[::1]:${target.port}`]) {
        const page = await send(target, 'GET', '/admin', { Host: host });
        expect(page.status, `${host} /admin`).toBe(200);
        const css = await send(target, 'GET', '/css/admin.css', { Host: host });
        expect(css.status, `${host} /css/admin.css`).toBe(200);
      }
    });

    it('allows GETs from other loopback origins (read-only CORS unchanged)', async () => {
      const res = await send(target, 'GET', '/api/status', { Origin: 'http://localhost:1' });
      expect(res.status, res.body).toBe(200);
    });

    it('accepts an operator-configured hostname via INDEX_SERVER_DASHBOARD_ALLOWED_HOSTS', async () => {
      const denied = await send(target, 'GET', '/api/status', { Host: `dash.internal:${target.port}` });
      expect(denied.status).toBe(403);
      process.env.INDEX_SERVER_DASHBOARD_ALLOWED_HOSTS = 'other.internal, DASH.internal';
      reloadRuntimeConfig();
      try {
        const allowed = await send(target, 'GET', '/api/status', { Host: `dash.internal:${target.port}` });
        expect(allowed.status, allowed.body).toBe(200);
      } finally {
        delete process.env.INDEX_SERVER_DASHBOARD_ALLOWED_HOSTS;
        reloadRuntimeConfig();
      }
    });
  });
});

describe('dashboard WebSocket origin guard (#672)', () => {
  let server: DashboardServer;
  let target: Target;

  beforeAll(async () => {
    delete process.env.INDEX_SERVER_ADMIN_API_KEY;
    reloadRuntimeConfig();
    ({ server, target } = await startServer(true));
  });

  afterAll(async () => {
    await server?.stop();
  });

  function connect(headers: Record<string, string>): Promise<number> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${target.port}/ws`, { headers });
      const timer = setTimeout(() => { ws.terminate(); reject(new Error('ws connect timeout')); }, 5000);
      ws.on('open', () => { clearTimeout(timer); ws.close(); resolve(101); });
      ws.on('unexpected-response', (_req, res) => { clearTimeout(timer); resolve(res.statusCode ?? 0); ws.terminate(); });
      ws.on('error', () => { /* surfaced via unexpected-response */ });
    });
  }

  it('refuses a cross-site WebSocket from a foreign Origin', async () => {
    expect(await connect({ Origin: EVIL_ORIGIN })).toBe(403);
  });

  it('refuses a WebSocket upgrade with a rebound Host', async () => {
    const evilHost = `evil.example:${target.port}`;
    expect(await connect({ Host: evilHost, Origin: `http://${evilHost}` })).toBe(403);
  });

  it('accepts the same-origin dashboard socket', async () => {
    expect(await connect({ Origin: target.base })).toBe(101);
  });
});

describe('request-origin guard: pure decisions (#672)', () => {
  const h = (headers: Record<string, string>) => headers;

  it('parses Host headers, including bracketed IPv6, and rejects garbage', () => {
    expect(hostnameOf('127.0.0.1:8787')).toBe('127.0.0.1');
    expect(hostnameOf('LOCALHOST')).toBe('localhost');
    expect(hostnameOf('[::1]:8787')).toBe('::1');
    expect(hostnameOf('::1')).toBeNull();
    expect(hostnameOf('evil.example:abc')).toBeNull();
    expect(hostnameOf('[::1]junk')).toBeNull();
  });

  it('allows loopback, IP literals and the bind host; refuses DNS names', () => {
    expect(isAllowedHost('localhost:1', { bindHost: '127.0.0.1' })).toBe(true);
    expect(isAllowedHost('10.0.0.5:1', { bindHost: '0.0.0.0' })).toBe(true);
    expect(isAllowedHost('box.lan:1', { bindHost: 'box.lan' })).toBe(true);
    expect(isAllowedHost('box.lan:1', { bindHost: '0.0.0.0' })).toBe(false);
    expect(isAllowedHost('localhost.evil.example', { bindHost: '127.0.0.1' })).toBe(false);
    expect(isAllowedHost(undefined)).toBe(false);
  });

  it('treats default ports as same-origin', () => {
    expect(evaluateRequestOrigin({ method: 'POST', headers: h({ host: '127.0.0.1:80', origin: 'http://127.0.0.1' }) }).ok).toBe(true);
  });

  it('never requires CSRF proof on safe methods, but still checks Host', () => {
    expect(evaluateRequestOrigin({ method: 'GET', headers: h({ host: '127.0.0.1:1', origin: EVIL_ORIGIN }) }).ok).toBe(true);
    expect(evaluateRequestOrigin({ method: 'HEAD', headers: h({ host: 'evil.example' }) }).ok).toBe(false);
  });

  it('refuses non-http(s) and malformed Origins on writes', () => {
    const file = evaluateRequestOrigin({ method: 'DELETE', headers: h({ host: '127.0.0.1:1', origin: 'file://' }) });
    expect(file.ok).toBe(false);
    const bad = evaluateRequestOrigin({ method: 'PATCH', headers: h({ host: '127.0.0.1:1', origin: 'not a url' }) });
    expect(bad).toMatchObject({ ok: false, reason: 'origin-malformed' });
  });

  it('parses INDEX_SERVER_DASHBOARD_ALLOWED_HOSTS entries', () => {
    expect(parseAllowedHosts(' A.example , b.example:8443,[fe80::1]:1,, a.example ')).toEqual(['a.example', 'b.example', 'fe80::1']);
    expect(parseAllowedHosts(undefined)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Route sweep helpers
// ---------------------------------------------------------------------------

interface RouteRef { method: string; path: string }

/**
 * Walk the live Express 5 router, replace every route handler with a sentinel
 * that answers 299, and return the concrete (param-substituted) routes.
 * Top-level router layers other than routes are the single `/api` mount; the
 * feature routers below it are mounted without a path.
 */
function replaceHandlersWithSentinel(server: DashboardServer): RouteRef[] {
  const app = (server as any).app;
  const sentinel = (_req: unknown, res: { status: (n: number) => { json: (b: unknown) => void } }) => {
    res.status(299).json({ reached: true });
  };
  const out: RouteRef[] = [];
  const walk =(stack: any[], prefix: string, depth: number) => {
    for (const layer of stack) {
      if (layer.route) {
        for (const inner of layer.route.stack) inner.handle = sentinel;
        const paths: string[] = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
        for (const raw of paths) {
          const concrete = String(raw)
            .replace(/\{[^}]*\}/g, '')
            .replace(/:[A-Za-z0-9_]+/g, 'x')
            .replace(/\*[A-Za-z0-9_]*/g, 'x');
          for (const method of Object.keys(layer.route.methods)) {
            // router.all() registers `_all`; probe it with a state-changing verb.
            out.push({ method: method === '_all' ? 'post' : method, path: `${prefix}${concrete}` });
          }
        }
      } else if (layer.handle && Array.isArray(layer.handle.stack)) {
        walk(layer.handle.stack, depth === 0 ? '/api' : prefix, depth + 1);
      }
    }
  };
  walk(app.router.stack, '', 0);
  return out;
}
