/**
 * #867 D-S5 / D-S6: how tool failures reach the client and the log.
 *
 * Measured over stdio on 1.50.0:
 *  - No tools/call result ever set `isError`. A refused or failed call whose
 *    payload says `error: "mutation_blocked"` / `"invalid_instruction"` came
 *    back as an ordinary success, so a client that renders only `isError`
 *    showed it as one. MCP reports tool-execution failures in the result with
 *    `isError: true` so the model sees them and can correct itself.
 *  - Every client mistake that a handler rejects with a JSON-RPC error (for
 *    example index_dispatch with no action) was logged at ERROR, with a stack
 *    trace and the message "[object Object]", because the thrown value is a
 *    plain {code,message,data} object. In run1 all 4 ERROR lines were these.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const DIST = path.join(__dirname, '..', '..', 'dist', 'server', 'index-server.js');
type Msg = { id?: number; result?: { isError?: boolean; content?: Array<{ text: string }> }; error?: { code: number; message: string } };

let child: ChildProcess;
let base = '';
const stderr: string[] = [];
const pending = new Map<number, (m: Msg) => void>();
let nextId = 1;

function rpc(method: string, params: unknown): Promise<Msg> {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout ${method}`)), 15000);
    pending.set(id, m => { clearTimeout(t); resolve(m); });
    child.stdin?.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}
const call = (name: string, args: Record<string, unknown>) => rpc('tools/call', { name, arguments: args });

beforeAll(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-errors-'));
  child = spawn(process.execPath, [DIST], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, INDEX_SERVER_DIR: path.join(base, 'instructions'), INDEX_SERVER_STATE_ROOT: path.join(base, 'state'), INDEX_SERVER_DASHBOARD: '0', INDEX_SERVER_BOOTSTRAP_AUTOCONFIRM: '0', INDEX_SERVER_LOG_LEVEL: 'info' },
  });
  let buf = '';
  child.stdout?.on('data', (d: Buffer) => {
    buf += d.toString('utf8');
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      try { const m = JSON.parse(line) as Msg; if (m.id !== undefined && pending.has(m.id)) { pending.get(m.id)!(m); pending.delete(m.id); } } catch { /* not a frame */ }
    }
  });
  child.stderr?.on('data', (d: Buffer) => { stderr.push(d.toString('utf8')); });
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'tool-errors', version: '0' } });
}, 30000);

afterAll(() => {
  try { child.kill(); } catch { /* gone */ }
  fs.rmSync(base, { recursive: true, force: true });
});

describe('tools/call failure reporting', () => {
  it('a refused write returns its envelope with isError:true', async () => {
    const r = await call('index_add', { entry: { id: 'first', title: 't', body: 'b' }, lax: true });
    expect(r.error).toBeUndefined();
    expect(JSON.parse(r.result!.content![0].text).error).toBe('mutation_blocked');
    expect(r.result!.isError).toBe(true);
  });

  it('a tool that could not do its job returns isError:true', async () => {
    // No review criteria ship with the package, so prompt_review reports reviewed:false.
    const r = await call('prompt_review', { prompt: 'hello' });
    expect(JSON.parse(r.result!.content![0].text).error).toBe('no_review_criteria');
    expect(r.result!.isError).toBe(true);
  });

  it('a successful call does not set isError', async () => {
    const r = await call('health_check', {});
    expect(r.result!.isError).toBeUndefined();
  });

  it('a client mistake is logged with its real message, not as an ERROR with [object Object]', async () => {
    const r = await call('index_dispatch', {});
    expect(r.error?.code).toBe(-32602);
    await new Promise(res => setTimeout(res, 300));
    const log = stderr.join('');
    expect(log).not.toMatch(/\[object Object\]/);
    const lines = log.split(/\r?\n/).filter(l => l.includes('[rpc] tools/call'));
    expect(lines.some(l => /"level":"ERROR"/.test(l))).toBe(false);
    expect(lines.some(l => /Missing action/.test(l))).toBe(true);
  });
});
