/**
 * RED -> GREEN: #713 — the leader-mode MCP HTTP transport had no Host/Origin guard.
 *
 * In INDEX_SERVER_MODE=leader|auto the leader serves `POST /mcp/rpc` from its
 * own express app. #672 put `createRequestOriginGuard` on the dashboard app
 * only, and `mcpTransportAuth` admits any loopback socket without a key, so a
 * DNS-rebound browser page (Host: attacker.example, socket 127.0.0.1) could
 * call any tool. Both leader paths now build their app through
 * `createLeaderMcpApp`, which mounts the #672 guard ahead of `/mcp`.
 *
 * Trap conditions:
 *  a) A refusal that is really an auth or routing failure. Every refused case
 *     has an accepted twin that differs only in the header under test, and
 *     the refusal body must carry the guard's own `reason`.
 *  b) "Refused" while the tool still ran. The factory rows inject a handler
 *     lookup that counts invocations; a refused request must leave it at 0.
 *  c) Testing the factory while a call site still builds a bare app. A source
 *     pin requires both leader paths to call the factory, one row drives a real
 *     server process in leader mode (the initial-election call site), and one
 *     drives a follower through promotion (the post-promotion call site).
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import net from 'net';
import http from 'http';
import type { AddressInfo } from 'net';
import { createLeaderMcpApp } from '../../server/multiInstanceStartup';
import { ThinClient } from '../../dashboard/server/ThinClient';
import { CSRF_HEADER } from '../../dashboard/server/middleware/requestOriginGuard';
import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import { createTestClient, type TestClient } from '../helpers/mcpTestClient.js';

interface Reply { status: number; body: Record<string, unknown> }

/** Raw HTTP so the test controls Host, Origin and every other header exactly. */
function post(port: number, headers: Record<string, string>, body: unknown, urlPath = '/mcp/rpc'): Promise<Reply> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: urlPath, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...headers },
    }, res => {
      let data = '';
      res.on('data', c => { data += c; });
      res.on('end', () => {
        let parsed: Record<string, unknown> = {};
        try { parsed = JSON.parse(data); } catch { parsed = { raw: data }; }
        resolve({ status: res.statusCode ?? 0, body: parsed });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

const RPC = { jsonrpc: '2.0', id: 1, method: 'health_check', params: {} };

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

describe('#713 createLeaderMcpApp: the #672 guard runs ahead of /mcp/rpc', () => {
  let server: http.Server;
  let port: number;
  let calls = 0;

  beforeAll(async () => {
    const app = await createLeaderMcpApp('127.0.0.1', {
      handlerLookup: (method: string) => method === 'health_check'
        ? async () => { calls++; return { status: 'ok' }; }
        : undefined,
    });
    server = await new Promise<http.Server>(resolve => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    delete process.env.INDEX_SERVER_DASHBOARD_ALLOWED_HOSTS;
    reloadRuntimeConfig();
  });

  afterEach(() => { calls = 0; });

  it('a DNS-rebound Host is refused and no tool runs', async () => {
    const r = await post(port, { Host: `attacker.example:${port}`, [CSRF_HEADER]: '1' }, RPC);
    expect(r.status).toBe(403);
    expect(r.body.reason).toBe('host-not-allowed');
    expect(calls, 'the tool ran despite the refusal').toBe(0);
  });

  it('a cross-site Origin is refused and no tool runs', async () => {
    const r = await post(port, { Host: `127.0.0.1:${port}`, Origin: 'https://attacker.example' }, RPC);
    expect(r.status).toBe(403);
    expect(r.body.reason).toBe('cross-origin');
    expect(calls, 'the tool ran despite the refusal').toBe(0);
  });

  it('an opaque (null) Origin is refused and no tool runs', async () => {
    const r = await post(port, { Host: `127.0.0.1:${port}`, Origin: 'null' }, RPC);
    expect(r.status).toBe(403);
    expect(r.body.reason).toBe('origin-null');
    expect(calls).toBe(0);
  });

  it('a no-Origin POST without X-Index-Server or Authorization is refused (#672 CSRF branch)', async () => {
    const r = await post(port, { Host: `127.0.0.1:${port}` }, RPC);
    expect(r.status).toBe(403);
    expect(r.body.reason).toBe('missing-csrf-header');
    expect(calls).toBe(0);
  });

  it('accepted twin: loopback Host, no Origin, X-Index-Server (a non-browser MCP client) runs the tool', async () => {
    const r = await post(port, { Host: `127.0.0.1:${port}`, [CSRF_HEADER]: '1' }, RPC);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.result).toEqual({ status: 'ok' });
    expect(calls).toBe(1);
  });

  it('accepted twin: same-origin Origin runs the tool', async () => {
    const r = await post(port, { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}` }, RPC);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(calls).toBe(1);
  });

  it('accepted twin: localhost is a loopback name', async () => {
    const r = await post(port, { Host: `localhost:${port}`, [CSRF_HEADER]: '1' }, RPC);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(calls).toBe(1);
  });

  it('INDEX_SERVER_DASHBOARD_ALLOWED_HOSTS is honoured: a listed name is accepted, an unlisted one still refused', async () => {
    process.env.INDEX_SERVER_DASHBOARD_ALLOWED_HOSTS = 'leader.internal';
    reloadRuntimeConfig();
    try {
      const listed = await post(port, { Host: `leader.internal:${port}`, [CSRF_HEADER]: '1' }, RPC);
      expect(listed.status, JSON.stringify(listed.body)).toBe(200);
      expect(calls).toBe(1);
      const unlisted = await post(port, { Host: `other.internal:${port}`, [CSRF_HEADER]: '1' }, RPC);
      expect(unlisted.status).toBe(403);
      expect(unlisted.body.reason).toBe('host-not-allowed');
      expect(calls).toBe(1);
    } finally {
      delete process.env.INDEX_SERVER_DASHBOARD_ALLOWED_HOSTS;
      reloadRuntimeConfig();
    }
  });

  it('the real ThinClient (follower proxy) still gets through: it sends X-Index-Server', async () => {
    const client = new ThinClient({ leaderUrl: `http://127.0.0.1:${port}/mcp` });
    const result = await client.sendRpc('health_check', {}, 7) as { result?: unknown; error?: unknown };
    expect(result.error, JSON.stringify(result)).toBeUndefined();
    expect(result.result).toEqual({ status: 'ok' });
    expect(calls).toBe(1);
  });
});

describe('#713 both leader paths build their app through createLeaderMcpApp', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../server/multiInstanceStartup.ts'), 'utf8');

  it('the initial-election and post-promotion paths both call the factory', () => {
    expect(source.match(/await createLeaderMcpApp\(leaderHost\)/g) ?? []).toHaveLength(2);
  });

  it('no bare express app is built outside the factory', () => {
    // Exactly one `express()` (inside createLeaderMcpApp) and one mount of the
    // transport routes, which follows the guard.
    expect(source.match(/\bexpress\(\)/g) ?? []).toHaveLength(1);
    expect(source.match(/createMcpTransportRoutes\(/g) ?? []).toHaveLength(1);
    const guardAt = source.indexOf('app.use(createRequestOriginGuard(');
    const routesAt = source.indexOf("app.use('/mcp', createMcpTransportRoutes(");
    expect(guardAt, 'guard not mounted').toBeGreaterThan(-1);
    expect(guardAt, 'guard must be mounted before the /mcp routes').toBeLessThan(routesAt);
  });
});

describe('#713 real server process in leader mode (initial-election call site)', { timeout: 60_000 }, () => {
  let client: TestClient | undefined;
  let tmp: string;
  let leaderPort: number;

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'issue713-leader-'));
    leaderPort = await freePort();
    client = await createTestClient({
      instructionsDir: path.join(tmp, 'instructions'),
      extraEnv: {
        INDEX_SERVER_MODE: 'leader',
        INDEX_SERVER_LEADER_PORT: String(leaderPort),
        INDEX_SERVER_STATE_DIR: path.join(tmp, 'state'),
        INDEX_SERVER_DASHBOARD: '0',
        INDEX_SERVER_LOG_LEVEL: 'warn',
      },
      connectTimeoutMs: 20_000,
      readinessTimeoutMs: 15_000,
    });
    // The leader listener starts after the MCP handshake; wait until it answers.
    const deadline = Date.now() + 15_000;
    for (;;) {
      try {
        const r = await post(leaderPort, { Host: `127.0.0.1:${leaderPort}`, [CSRF_HEADER]: '1' }, RPC);
        if (r.status === 200) break;
      } catch { /* not listening yet */ }
      if (Date.now() > deadline) throw new Error(`leader transport never answered on :${leaderPort}`);
      await new Promise(r => setTimeout(r, 200));
    }
  });

  afterAll(async () => {
    try { await client?.close(); } catch { /* best effort */ }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  it('a DNS-rebound Host is refused by the live leader', async () => {
    const r = await post(leaderPort, { Host: `attacker.example:${leaderPort}`, [CSRF_HEADER]: '1' }, RPC);
    expect(r.status).toBe(403);
    expect(r.body.reason).toBe('host-not-allowed');
  });

  it('a cross-site Origin is refused by the live leader', async () => {
    const r = await post(leaderPort, { Host: `127.0.0.1:${leaderPort}`, Origin: 'https://attacker.example' }, RPC);
    expect(r.status).toBe(403);
    expect(r.body.reason).toBe('cross-origin');
  });

  it('accepted twin: a loopback non-browser request reaches health_check on the live leader', async () => {
    const r = await post(leaderPort, { Host: `127.0.0.1:${leaderPort}`, [CSRF_HEADER]: '1' }, RPC);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.result).toBeDefined();
  });
});

/**
 * Collect a server's stderr and wait for a marker line against a deadline.
 * Every wait in the promotion row goes through this: no fixed sleeps.
 */
function stderrLog() {
  let text = '';
  let waiters: Array<{ marker: string; done: () => void }> = [];
  return {
    push: (chunk: string) => {
      text += chunk;
      const ready = waiters.filter(w => text.includes(w.marker));
      waiters = waiters.filter(w => !text.includes(w.marker));
      for (const w of ready) w.done();
    },
    waitFor(marker: string, timeoutMs: number): Promise<void> {
      if (text.includes(marker)) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`"${marker}" not logged within ${timeoutMs} ms. Last stderr: ${text.slice(-800)}`));
        }, timeoutMs);
        waiters.push({ marker, done: () => { clearTimeout(timer); resolve(); } });
      });
    },
    tail: () => text.slice(-800),
  };
}

describe('#713 promoted leader (post-promotion call site) runs the guard', { timeout: 90_000 }, () => {
  // The live row above exercises the initial-election call site. This one
  // drives the second, which until now only the source pins covered: two
  // auto-mode servers share a state dir and a free port; A is elected and B
  // follows; A's stdin then closes (its normal parent-disconnect shutdown, which
  // releases the leader lock), B is promoted and starts its transport through
  // the post-promotion path. Every wait is on a log line with a deadline.
  let a: TestClient | undefined;
  let b: TestClient | undefined;
  let tmp = '';

  afterAll(async () => {
    for (const c of [b, a]) {
      try { await c?.close(); } catch { /* best effort */ }
    }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  it('a follower promoted after the leader exits refuses a rebound Host and a cross-site Origin, and serves loopback', async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'issue713-promoted-'));
    const leaderPort = await freePort();
    const env = {
      INDEX_SERVER_MODE: 'auto',
      INDEX_SERVER_LEADER_PORT: String(leaderPort),
      INDEX_SERVER_HEARTBEAT_MS: '500',
      INDEX_SERVER_STALE_THRESHOLD_MS: '2000',
      INDEX_SERVER_STATE_DIR: path.join(tmp, 'state'),
      INDEX_SERVER_DASHBOARD: '0',
      INDEX_SERVER_LOG_LEVEL: 'warn',
    };
    const spawnOpts = { instructionsDir: path.join(tmp, 'instructions'), extraEnv: env, connectTimeoutMs: 20_000, readinessTimeoutMs: 15_000 };
    const logA = stderrLog();
    const logB = stderrLog();

    a = await createTestClient({ ...spawnOpts, onStderr: logA.push });
    await logA.waitFor('MCP HTTP transport listening', 20_000);
    b = await createTestClient({ ...spawnOpts, onStderr: logB.push });
    await logB.waitFor('Running as follower', 20_000);

    await a.close();
    a = undefined;
    await logB.waitFor('Promoted to leader', 30_000);
    // Logged from the post-promotion listen() callback: the port is bound by B.
    await logB.waitFor('Handler proxy removed -- serving requests locally', 15_000);

    const rebound = await post(leaderPort, { Host: `attacker.example:${leaderPort}`, [CSRF_HEADER]: '1' }, RPC);
    expect(rebound.status, `rebound Host reached the promoted leader. B stderr: ${logB.tail()}`).toBe(403);
    expect(rebound.body.reason).toBe('host-not-allowed');

    const crossSite = await post(leaderPort, { Host: `127.0.0.1:${leaderPort}`, Origin: 'https://attacker.example' }, RPC);
    expect(crossSite.status, 'cross-site Origin reached the promoted leader').toBe(403);
    expect(crossSite.body.reason).toBe('cross-origin');

    const loopback = await post(leaderPort, { Host: `127.0.0.1:${leaderPort}`, [CSRF_HEADER]: '1' }, RPC);
    expect(loopback.status, JSON.stringify(loopback.body)).toBe(200);
    expect(loopback.body.result).toBeDefined();
  });
});

describe('#713 default (standalone) mode is unchanged: no leader listener', { timeout: 60_000 }, () => {
  it('a standalone server does not open the leader port', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'issue713-standalone-'));
    const leaderPort = await freePort();
    const client = await createTestClient({
      instructionsDir: path.join(tmp, 'instructions'),
      extraEnv: {
        INDEX_SERVER_MODE: 'standalone',
        INDEX_SERVER_LEADER_PORT: String(leaderPort),
        INDEX_SERVER_STATE_DIR: path.join(tmp, 'state'),
        INDEX_SERVER_DASHBOARD: '0',
        INDEX_SERVER_LOG_LEVEL: 'warn',
      },
      connectTimeoutMs: 20_000,
      readinessTimeoutMs: 15_000,
    });
    try {
      // The server is up (it answered the handshake); give startup a moment to
      // run startMultiInstanceMode, then the leader port must still be closed.
      await new Promise(r => setTimeout(r, 1_000));
      const outcome = await post(leaderPort, { Host: `127.0.0.1:${leaderPort}`, [CSRF_HEADER]: '1' }, RPC)
        .then(r => `status ${r.status}`, (e: NodeJS.ErrnoException) => e.code);
      expect(outcome).toBe('ECONNREFUSED');
    } finally {
      try { await client.close(); } catch { /* best effort */ }
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  });
});
