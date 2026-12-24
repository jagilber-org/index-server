/**
 * Every surface that reports the server's version must resolve it from the
 * installation this code runs from, never from `process.cwd()`.
 *
 * An MCP router launched index-server without a `cwd`, so the server inherited
 * the router's working directory. MetricsCollector read `<cwd>/package.json`
 * first, and the dashboard header, /api/status and the admin panel all showed
 * the router's version (0.7.0) while health_check showed the real one. A wrong
 * version presented as a confident one is worse than 0.0.0.
 *
 * Each row runs with cwd pointed at a decoy package, which is the production
 * condition.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'net';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const REAL_VERSION = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'),
).version as string;
const DECOY_VERSION = '9.9.9';

const originalCwd = process.cwd();
const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** A directory holding some other project's package.json, like an MCP client's. */
function decoyPackageDir(): string {
  const dir = tempDir('index-server-decoy-cwd-');
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'decoy-mcp-client', version: DECOY_VERSION }),
  );
  return dir;
}

afterEach(() => {
  process.chdir(originalCwd);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
  for (const dir of tempDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

async function freshCollector() {
  vi.resetModules();
  const { MetricsCollector } = await import('../dashboard/server/MetricsCollector.js');
  return new MetricsCollector();
}

describe('server version is resolved from the installation, not cwd', () => {
  it('sanity: the decoy version differs from the real one', () => {
    expect(REAL_VERSION).toMatch(/^\d+\.\d+\.\d+/);
    expect(REAL_VERSION).not.toBe(DECOY_VERSION);
  });

  it('MetricsCollector snapshot.server.version ignores a package.json in cwd', async () => {
    process.chdir(decoyPackageDir());
    const collector = await freshCollector();
    try {
      expect(collector.getCurrentSnapshot().server.version).toBe(REAL_VERSION);
    } finally {
      collector.stop();
    }
  });

  it('GET /api/status reports the real version when cwd holds a decoy package', async () => {
    process.chdir(decoyPackageDir());
    const collector = await freshCollector();
    const { createStatusRoutes } = await import('../dashboard/server/routes/status.routes.js');
    const app = express();
    app.use('/api', createStatusRoutes(collector));
    const server = await new Promise<import('http').Server>(resolve => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const { port } = server.address() as AddressInfo;
      const body = await (await fetch(`http://127.0.0.1:${port}/api/status`)).json();
      expect(body.version).toBe(REAL_VERSION);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      collector.stop();
    }
  });

  it('the dashboard snapshot and health_check report the same version', async () => {
    process.chdir(decoyPackageDir());
    const collector = await freshCollector();
    try {
      await import('../services/handlers.metrics.js');
      const { getHandler } = await import('../server/registry.js');
      const handler = getHandler('health_check');
      expect(handler, 'health_check must be registered').toBeTruthy();
      const health = await handler!({}) as { version?: string };
      expect(health.version).toBe(REAL_VERSION);
      expect(collector.getCurrentSnapshot().server.version).toBe(health.version);
    } finally {
      collector.stop();
    }
  });

  it('response envelope serverVersion ignores a package.json in cwd', async () => {
    vi.stubEnv('INDEX_SERVER_FLAG_RESPONSE_ENVELOPE_V1', '1');
    process.chdir(decoyPackageDir());
    vi.resetModules();
    const { wrapResponse } = await import('../services/responseEnvelope.js');
    const wrapped = wrapResponse({ ok: true }) as { serverVersion?: string };
    expect(wrapped.serverVersion, 'flag must be on for this row to mean anything').toBeDefined();
    expect(wrapped.serverVersion).toBe(REAL_VERSION);
  });

  it('findPackageVersion never falls back to cwd, even when the self-walk finds nothing', async () => {
    process.chdir(decoyPackageDir());
    vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as typeof process.stderr.write);
    const { findPackageVersion } = await import('../utils/version.js');
    // An install dir with no package.json anywhere above it: the honest answer
    // is the 0.0.0 sentinel (with a WARN), not the client's version.
    expect(findPackageVersion(tempDir('index-server-no-pkg-'))).toBe('0.0.0');
  });

  it('minimal server reports the real version when launched from a decoy cwd', async () => {
    const entry = path.join(REPO_ROOT, 'dist', 'minimal', 'index.js');
    expect(fs.existsSync(entry), `${entry} missing — run npm run build`).toBe(true);
    const child = spawn(process.execPath, [entry], {
      cwd: decoyPackageDir(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    try {
      const init = await new Promise<{ result?: { serverInfo?: { version?: string } } }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('no initialize response within 10s')), 10_000);
        let buf = '';
        child.stdout.on('data', chunk => {
          buf += String(chunk);
          for (const line of buf.split('\n')) {
            try {
              const msg = JSON.parse(line);
              if (msg.id === 1) { clearTimeout(timer); resolve(msg); return; }
            } catch { /* partial or non-JSON line */ }
          }
        });
        child.on('error', err => { clearTimeout(timer); reject(err); });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
      });
      expect(init.result?.serverInfo?.version).toBe(REAL_VERSION);
    } finally {
      child.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'exit' }) + '\n');
    }
  });
});
