/**
 * Protocol negotiation must cover every version the installed MCP SDK speaks.
 *
 * The server overrides the SDK's negotiation with its own list, which stopped
 * at 2025-06-18 and skipped 2025-03-26. Measured over stdio on 1.50.0: a
 * client asking for 2025-03-26 or 2025-11-25 was answered 2025-06-18, a version
 * it did not ask for, which a strict client must treat as a failed handshake.
 * The MCP lifecycle rule: if the server supports the requested version it MUST
 * answer with that version; otherwise it answers with the latest it supports.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
import { SUPPORTED_PROTOCOL_VERSIONS, negotiateProtocolVersion } from '../server/handshake/protocol';

const sdkTypes = createRequire(__filename)('@modelcontextprotocol/sdk/types.js') as { SUPPORTED_PROTOCOL_VERSIONS: string[]; LATEST_PROTOCOL_VERSION: string };
const DIST = path.join(__dirname, '..', '..', 'dist', 'server', 'index-server.js');

const procs: ChildProcess[] = [];
const dirs: string[] = [];
afterAll(() => {
  for (const p of procs) { try { p.kill(); } catch { /* already gone */ } }
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

function initializeOver(version: string): Promise<{ protocolVersion?: string }> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'proto-neg-'));
  dirs.push(base);
  const child = spawn(process.execPath, [DIST], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, INDEX_SERVER_DIR: path.join(base, 'instructions'), INDEX_SERVER_STATE_ROOT: path.join(base, 'state'), INDEX_SERVER_DASHBOARD: '0' },
  });
  procs.push(child);
  child.stderr?.on('data', () => { /* drain */ });
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error(`no initialize response for ${version}`)), 15000);
    child.stdout?.on('data', (d: Buffer) => {
      buf += d.toString('utf8');
      for (const line of buf.split(/\r?\n/)) {
        let msg: { id?: number; result?: { protocolVersion?: string } } | undefined;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg?.id === 1) { clearTimeout(timer); child.kill(); resolve(msg.result ?? {}); return; }
      }
    });
    child.stdin?.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: version, capabilities: {}, clientInfo: { name: 'proto-neg', version: '0' } } }) + '\n');
  });
}

describe('MCP protocol version negotiation', () => {
  it('supports exactly the versions the installed SDK supports', () => {
    expect([...SUPPORTED_PROTOCOL_VERSIONS].sort()).toEqual([...sdkTypes.SUPPORTED_PROTOCOL_VERSIONS].sort());
  });

  it('answers an unknown or missing version with the latest supported version', () => {
    expect(negotiateProtocolVersion('1999-01-01')).toBe(sdkTypes.LATEST_PROTOCOL_VERSION);
    expect(negotiateProtocolVersion(undefined)).toBe(sdkTypes.LATEST_PROTOCOL_VERSION);
  });

  it.each(sdkTypes.SUPPORTED_PROTOCOL_VERSIONS)('initialize over stdio echoes %s', async (version) => {
    const result = await initializeOver(version);
    expect(result.protocolVersion).toBe(version);
  }, 20000);
});
