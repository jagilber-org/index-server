/**
 * Docker Security Tests — TDD RED Phase
 *
 * Tests that validate the Docker image meets security requirements:
 * - Non-root user execution
 * - Read-only filesystem
 * - No unnecessary packages
 * - Health check endpoint
 * - TLS configuration
 * - No exposed secrets
 * - Proper signal handling
 *
 * These tests require Docker to be available and the image built.
 * They exercise the REAL Docker image, not mocks.
 *
 * Constitution: S-1 (no secrets), S-4 (env config via runtimeConfig),
 *               BD-2 (no hardcoded secrets), TS-9 (test real code)
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { exec, execFile, execFileSync, execSync, ExecSyncOptions } from 'child_process';
import { promisify } from 'util';
import fs from 'fs';
import path from 'path';

const IMAGE_NAME = 'index-server:test';
const CONTAINER_NAME = 'index-server-security-test';
const TEST_PORT = 18787;
const EXEC_OPTS: ExecSyncOptions = { stdio: 'pipe', timeout: 60_000 };
// The image build and container start run asynchronously. Run with execSync they held this worker's event loop
// for the whole build, longer than vitest's fixed 60 s worker RPC timeout, and a run with every test passing
// ended in `Timeout calling "onTaskUpdate"` (#614). Measured: the timeout came from this file's worker.
const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);
const sleep = (ms: number): Promise<void> => new Promise(resolve => { setTimeout(resolve, ms); });

function dockerAvailable(): boolean {
  try {
    execSync('docker info', { stdio: 'pipe', timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

function containerExec(cmd: string): string {
  return execFileSync('docker', ['exec', CONTAINER_NAME, 'sh', '-lc', cmd], EXEC_OPTS).toString().trim();
}

describe.skipIf(!dockerAvailable())('Docker Image Security', () => { // SKIP_OK: environment-gated: requires docker daemon
  let containerReady = false;
  let startupError: Error | null = null;

  beforeAll(async () => {
    // Build the image
    try {
      const registry = process.env.NPM_CONFIG_REGISTRY || process.env.npm_config_registry;
      const registryArgs = registry ? ['--build-arg', 'NPM_CONFIG_REGISTRY'] : [];
      await execFileAsync('docker', ['build', ...registryArgs, '-t', IMAGE_NAME, '.'], {
        timeout: 300_000,
        cwd: path.resolve(__dirname, '../..'),
        maxBuffer: 64 * 1024 * 1024,
        env: registry ? { ...process.env, NPM_CONFIG_REGISTRY: registry } : process.env,
      });
    } catch (e) {
      startupError = e as Error;
      console.error('Docker build failed:', startupError.message);
      return;
    }
    // Start container for inspection
    try {
      await execAsync(`docker rm -f ${CONTAINER_NAME}`);
    } catch { /* container might not exist */ }
    try {
      await execAsync(
        `docker run -d --name ${CONTAINER_NAME} -p ${TEST_PORT}:8787 ` +
        `-e INDEX_SERVER_DASHBOARD=1 -e INDEX_SERVER_DASHBOARD_HOST=0.0.0.0 ` +
        `${IMAGE_NAME}`,
        { timeout: 60_000 }
      );
      // Wait for startup
      for (let i = 0; i < 10; i++) {
        try {
          await execAsync(`docker exec ${CONTAINER_NAME} node -e "process.exit(0)"`, { timeout: 5_000 });
          containerReady = true;
          startupError = null;
          break;
        } catch { /* retry */ }
        await sleep(2000);
      }
      if (!containerReady) {
        startupError = new Error(`Container ${CONTAINER_NAME} did not become ready within the startup window`);
      }
    } catch (e) {
      startupError = e as Error;
      console.error('Container start failed:', startupError.message);
    }
  }, 360_000);

  afterAll(() => {
    try { execSync(`docker rm -f ${CONTAINER_NAME}`, { stdio: 'pipe' }); } catch { /* ok */ }
  });

  it('should start the inspection container', () => {
    expect(startupError).toBeNull();
    expect(containerReady).toBe(true);
  });

  it('should run as non-root user (node)', () => {
    if (!containerReady) return;
    const user = containerExec('whoami');
    expect(user).toBe('node');
  });

  it('should use tini as PID 1 init system', () => {
    if (!containerReady) return;
    const pid1 = containerExec('cat /proc/1/cmdline').replace(/\0/g, ' ').trim();
    expect(pid1).toContain('tini');
  });

  it('should not have unnecessary setuid/setgid binaries', () => {
    if (!containerReady) return;
    const suidFiles = containerExec('find / -perm /6000 -type f 2>/dev/null || true');
    // Alpine minimal should have very few; filter known safe ones
    const lines = suidFiles.split('\n').filter(l => l.trim() && !l.includes('su') && !l.includes('busybox'));
    expect(lines.length).toBeLessThanOrEqual(2);
  });

  it('should not contain development tools in runtime image', () => {
    if (!containerReady) return;
    // Check that gcc, make, python are NOT in the runtime image
    for (const tool of ['gcc', 'make', 'python3', 'g++']) {
      expect(() => containerExec(`which ${tool}`)).toThrow();
    }
  });

  it('should not contain native binaries built for another OS (#745)', () => {
    if (!containerReady) return;
    // onnxruntime-node installs every platform's libraries, including the
    // Windows-only DirectML.dll. Exit 1 lists each PE/Mach-O file under /app.
    const scripts = path.resolve(__dirname, '../../scripts/build');
    const out = execFileSync('docker', [
      'run', '--rm', '--entrypoint', 'node', '-v', `${scripts}:/opt/check:ro`, IMAGE_NAME,
      '/opt/check/prune-foreign-native-binaries.mjs', '--check', '--root', '/app',
    ], EXEC_OPTS).toString();
    expect(out).toContain('[foreign-native] OK');
  });

  it('should ship the licence notices in /app (#745)', () => {
    if (!containerReady) return;
    // The image redistributes node_modules, and the dashboard's ELK files point
    // to THIRD-PARTY-LICENSES.md. The list of fetched texts is the checkout's
    // licenses/SOURCES.json, so a text dropped from the image goes red.
    const sources = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../licenses/SOURCES.json'), 'utf8')) as Record<string, unknown>;
    const listed = Object.keys(sources);
    expect(listed.length).toBeGreaterThan(0);
    const want = [
      '/app/LICENSE', '/app/THIRD-PARTY-LICENSES.md', '/app/licenses/CONTAINER-NOTICES.txt', '/app/licenses/SOURCES.json',
      ...listed.map((f) => `/app/licenses/${f}`),
    ];
    const missing = containerExec(`for f in ${want.join(' ')}; do [ -s "$f" ] || echo "$f"; done`);
    expect(missing, 'missing or empty in the image').toBe('');
  });

  it('should not contain npm, npx or yarn in runtime image (production-only)', () => {
    if (!containerReady) return;
    // The Dockerfile deletes the base image's bundled package managers: nothing
    // at runtime calls them, and npm's vendored dependencies carried every
    // CRITICAL/HIGH Trivy finding. Each `which` must fail.
    for (const tool of ['npm', 'npx', 'yarn']) {
      expect(() => containerExec(`which ${tool}`), `${tool} is in the runtime image`).toThrow();
    }
    expect(containerExec('[ -e /usr/local/lib/node_modules/npm ] && echo present || echo absent')).toBe('absent');
  });

  it('should have health check responding', async () => {
    if (!containerReady) return;
    let statusCode: number | null = null;
    for (let i = 0; i < 10; i++) {
      try {
        const response = await fetch(`http://127.0.0.1:${TEST_PORT}/api/status`);
        statusCode = response.status;
        if (response.ok) {
          break;
        }
      } catch { /* retry */ }
      await new Promise(resolve => setTimeout(resolve, 2_000));
    }
    expect(statusCode).toBe(200);
  });

  it('should not expose secrets in environment', () => {
    if (!containerReady) return;
    const env = containerExec('env');
    const lines = env.split('\n');
    for (const line of lines) {
      const lower = line.toLowerCase();
      expect(lower).not.toContain('password=');
      expect(lower).not.toContain('secret=');
      expect(lower).not.toContain('api_key=');
      expect(lower).not.toContain('token=');
    }
  });

  it('should have read-only root filesystem when configured', () => {
    if (!containerReady) return;
    expect(() =>
      execFileSync(
        'docker',
        ['run', '--rm', '--read-only', '--entrypoint', 'sh', IMAGE_NAME, '-lc', 'touch /app/test-write-should-fail'],
        EXEC_OPTS
      )
    ).toThrow();
  });

  it('should expose only the dashboard port', () => {
    if (!containerReady) return;
    const inspect = execSync(
      `docker inspect --format="{{json .Config.ExposedPorts}}" ${IMAGE_NAME}`,
      EXEC_OPTS
    ).toString().trim();
    const ports = JSON.parse(inspect);
    const portKeys = Object.keys(ports);
    expect(portKeys).toHaveLength(1);
    expect(portKeys[0]).toBe('8787/tcp');
  });

  it('should have proper OCI labels', () => {
    if (!containerReady) return;
    const inspect = execSync(
      `docker inspect --format="{{json .Config.Labels}}" ${IMAGE_NAME}`,
      EXEC_OPTS
    ).toString().trim();
    const labels = JSON.parse(inspect);
    expect(labels['org.opencontainers.image.title']).toBe('index-server');
    expect(labels['org.opencontainers.image.licenses']).toBe('MIT');
  });
});
