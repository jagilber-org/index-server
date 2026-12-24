import type { Express } from 'express';
import type { RuntimeConfig } from '../config/runtimeConfig';
import { installHandlerProxy } from './registry';
import { LeaderElection } from '../dashboard/server/LeaderElection.js';
import { createMcpTransportRoutes, type HttpTransportOptions } from '../dashboard/server/HttpTransport.js';
import { createRequestOriginGuard } from '../dashboard/server/middleware/requestOriginGuard.js';
import { ThinClient } from '../dashboard/server/ThinClient.js';

/**
 * Build the leader's MCP HTTP app (#713). Both leader paths, initial election
 * and post-promotion, get their app here and only here, so they cannot drift.
 *
 * The #672 Host/Origin guard runs ahead of every `/mcp` route. Without it a
 * DNS-rebound page reached `POST /mcp/rpc` from a loopback socket, which
 * `mcpTransportAuth` admits without a key, and could call any tool. The guard
 * is the dashboard's, unchanged: Host must be loopback, an IP literal, the
 * bind host, or listed in INDEX_SERVER_DASHBOARD_ALLOWED_HOSTS (the leader
 * binds the dashboard host, so the dashboard allow-list is the right knob);
 * a state-changing request needs a same-origin Origin/Referer or, with
 * neither, the `X-Index-Server` header (followers send it; see ThinClient).
 *
 * @param leaderHost - Host the leader listens on; trusted as a Host header value.
 * @param transport - Passed to createMcpTransportRoutes (tests inject a handler lookup).
 */
export async function createLeaderMcpApp(leaderHost: string, transport: HttpTransportOptions = {}): Promise<Express> {
  const express = (await import('express')).default;
  const app = express();
  app.use(createRequestOriginGuard({ bindHost: leaderHost }));
  app.use('/mcp', createMcpTransportRoutes(transport));
  return app;
}

/**
 * Start multi-instance leader or follower behavior when enabled by runtime config.
 * Preserves the existing leader election and follower proxy flow from the server entrypoint.
 */
export async function startMultiInstanceMode(dashboardHost: string, runtime: RuntimeConfig): Promise<void> {
  const instanceMode = runtime.server.instanceMode;
  if (instanceMode !== 'leader' && instanceMode !== 'auto') {
    if (instanceMode !== 'standalone') {
      process.stderr.write(`[startup] Instance mode=${instanceMode} (follower mode requires thin-client entry point)\n`);
    }
    return;
  }

  try {
    const stateDir = runtime.dashboard.admin.stateDir;
    const leaderPort = runtime.server.leaderPort;
    const leaderHost = dashboardHost || '127.0.0.1';

    const election = new LeaderElection({
      stateDir,
      port: leaderPort,
      host: leaderHost,
      heartbeatIntervalMs: runtime.server.heartbeatIntervalMs,
      staleThresholdMs: runtime.server.staleThresholdMs,
    });

    const role = election.start();
    process.stderr.write(`[startup] Instance mode=${instanceMode} elected=${role} pid=${process.pid}\n`);

    if (role === 'leader') {
      const mcpApp = await createLeaderMcpApp(leaderHost);
      const transportLocation = `${leaderHost}:${leaderPort}/mcp`;

      const mcpServer = mcpApp.listen(leaderPort, leaderHost, () => {
        process.stderr.write(`[startup] MCP HTTP transport listening on ${transportLocation}\n`);
        process.stderr.write(`[startup] Thin clients can connect via INDEX_SERVER_STATE_DIR=${stateDir}\n`);
      });

      mcpServer.on('error', (err: NodeJS.ErrnoException) => {
        process.stderr.write(`[startup] MCP HTTP transport failed: ${err.message}\n`);
        if (err.code === 'EADDRINUSE') {
          process.stderr.write(`[startup] Port ${leaderPort} is already in use. Check INDEX_SERVER_LEADER_PORT or other services on this port.\n`);
          process.stderr.write(`[startup] Releasing leader lock and continuing as standalone.\n`);
          election.stop();
        } else {
          election.stop();
        }
      });

      process.on('exit', () => {
        election.stop();
        try { mcpServer.close(); } catch { /* ignore */ }
      });
      return;
    }

    process.stderr.write(`[startup] Running as follower -- leader at pid=${election.leaderInfo?.pid} port=${election.leaderInfo?.port}\n`);

    const thinClient = new ThinClient({ stateDir });
    const leaderUrl = thinClient.discoverLeader();
    process.stderr.write(`[startup] Follower proxy target: ${leaderUrl ?? 'pending discovery'}\n`);

    installHandlerProxy(async (tool: string, params: unknown) => {
      const response = await thinClient.sendRpc(tool, params) as { result?: unknown; error?: { code: number; message: string; data?: { reason?: string } } };
      // #867 round 3: the leader's "catalog still being prepared" refusal reaches the follower's
      // client as it is (code, message, progress), so the agent knows to retry.
      if (response.error?.data?.reason === 'catalog_preparing') throw { ...response.error, __semantic: true };
      if (response.error) {
        throw new Error(`Leader error [${response.error.code}]: ${response.error.message}`);
      }
      return response.result;
    });
    process.stderr.write(`[startup] Handler proxy installed -- all tool calls forwarded to leader\n`);

    election.on('leader-lost', () => {
      process.stderr.write(`[startup] Leader lost -- attempting promotion\n`);
    });

    election.on('promoted', () => {
      process.stderr.write(`[startup] Promoted to leader -- starting HTTP transport before removing proxy\n`);

      (async () => {
        try {
          const mcpApp = await createLeaderMcpApp(leaderHost);
          const transportLocation = `${leaderHost}:${leaderPort}/mcp`;
          const mcpServer = mcpApp.listen(leaderPort, leaderHost, () => {
            installHandlerProxy(null);
            process.stderr.write(`[startup] MCP HTTP transport listening on ${transportLocation}\n`);
            process.stderr.write(`[startup] Handler proxy removed -- serving requests locally\n`);
          });
          mcpServer.on('error', (err: NodeJS.ErrnoException) => {
            process.stderr.write(`[startup] Post-promotion HTTP transport failed: ${err.message}\n`);
            if (err.code === 'EADDRINUSE') {
              process.stderr.write(`[startup] Port ${leaderPort} in use after promotion -- retrying in 2s\n`);
              setTimeout(() => {
                try {
                  mcpServer.close();
                  mcpApp.listen(leaderPort, leaderHost, () => {
                    installHandlerProxy(null);
                    process.stderr.write(`[startup] MCP HTTP transport listening on retry\n`);
                  });
                } catch (retryErr) {
                  process.stderr.write(`[startup] Port retry failed: ${retryErr}\n`);
                  election.stop();
                }
              }, 2000);
            } else {
              election.stop();
            }
          });
          process.on('exit', () => {
            try { mcpServer.close(); } catch { /* ignore */ }
          });
        } catch (e) {
          process.stderr.write(`[startup] Post-promotion HTTP setup failed: ${e}\n`);
        }
      })();
    });

    process.on('exit', () => {
      election.stop();
      thinClient.stop();
    });
  } catch (e) {
    process.stderr.write(`[startup] Leader election failed: ${e}\n`);
  }
}
