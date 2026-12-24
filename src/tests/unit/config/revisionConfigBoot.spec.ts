/**
 * Epic #668 S2, design §13: "An invalid combination fails startup with a
 * message naming both values." Runs the REAL built server over stdio (same
 * harness shape as overlayBootRecovery.spec.ts), because "fails startup" is a
 * property of the entrypoint, not of loadRuntimeConfig alone.
 *
 * The overlay row pins the other half: a bad value persisted from the
 * dashboard must not brick the server, so boot recovery ignores the overlay and
 * names the cause instead.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const SERVER = path.join(REPO_ROOT, 'dist', 'server', 'index-server.js');

let tmpRoot: string;
let catalog: string;
let overlayFile: string;

function boot(opts: { overlay?: Record<string, string>; env?: Record<string, string> }) {
  fs.writeFileSync(overlayFile, JSON.stringify(opts.overlay ?? {}), 'utf8');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    INDEX_SERVER_DIR: catalog,
    INDEX_SERVER_OVERRIDES_FILE: overlayFile,
    INDEX_SERVER_DASHBOARD: '0',
    INDEX_SERVER_AUTO_BACKUP: '0',
    ...opts.env,
  };
  delete env.INDEX_SERVER_MESSAGING_DIR;
  for (const k of Object.keys(env)) {
    if (k.startsWith('INDEX_SERVER_REVISION_') && !(opts.env && k in opts.env)) delete env[k];
  }
  const req = JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'spec', version: '1' } },
  }) + '\n';
  const r = spawnSync(process.execPath, [SERVER], { input: req, env, encoding: 'utf8', timeout: 60000 });
  const stdout = r.stdout ?? '';
  return {
    status: r.status,
    answeredInitialize: stdout.includes('"result"') && stdout.includes('protocolVersion'),
    recovered: /the persisted override overlay was ignored/.test(r.stderr ?? ''),
    stderr: r.stderr ?? '',
  };
}

beforeAll(() => {
  if (!fs.existsSync(SERVER)) throw new Error(`built server not found at ${SERVER}; run \`npm run build\` before this suite`);
});
beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'idxsrv-rev668-'));
  catalog = path.join(tmpRoot, 'instructions');
  fs.mkdirSync(catalog, { recursive: true });
  overlayFile = path.join(tmpRoot, 'runtime-overrides.json');
});
afterEach(() => { fs.rmSync(tmpRoot, { recursive: true, force: true }); });

describe('#668 S2 revision config at startup', () => {
  it('a hard cap below max-per-entry in the environment fails startup, naming both values', () => {
    const out = boot({ env: { INDEX_SERVER_REVISION_MAX_PER_ENTRY: '50', INDEX_SERVER_REVISION_HARD_CAP_PER_ENTRY: '10' } });
    expect(out.answeredInitialize).toBe(false);
    expect(out.status).not.toBe(0);
    expect(out.stderr).toMatch(/INDEX_SERVER_REVISION_HARD_CAP_PER_ENTRY \(10\).*INDEX_SERVER_REVISION_MAX_PER_ENTRY \(50\)/);
  }, 90000);

  it('the same combination persisted as a dashboard override is ignored for the boot and named', () => {
    const out = boot({ overlay: { INDEX_SERVER_REVISION_HARD_CAP_PER_ENTRY: '10' } });
    expect(out.answeredInitialize).toBe(true);
    expect(out.recovered).toBe(true);
    expect(out.stderr).toMatch(/INDEX_SERVER_REVISION_HARD_CAP_PER_ENTRY/);
  }, 90000);

  it('boots with the defaults (control)', () => {
    const out = boot({});
    expect(out.answeredInitialize).toBe(true);
    expect(out.status).toBe(0);
    expect(out.recovered).toBe(false);
  }, 90000);
});
