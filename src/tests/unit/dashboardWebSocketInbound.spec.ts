/**
 * Dashboard WebSocket inbound-message validation (#867 F013).
 *
 * Drives a real DashboardServer over a real socket, because the defect lives in
 * the seam between `JSON.parse` and `handleClientMessage`: the handler was typed
 * but nothing validated the parsed frame at runtime.
 *
 * "hardening" rows failed on main before the fix; "preserved" rows pin what a
 * well-formed client already received and must keep receiving.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createDashboardServer, DashboardServer } from '../../dashboard/server/DashboardServer.js';

interface Reply { type: string; data?: any }

let server: DashboardServer | null = null;
let closeServer: (() => void) | null = null;
let wsUrl = '';

beforeAll(async () => {
  server = createDashboardServer({
    host: '127.0.0.1',
    port: 0,
    maxPortTries: 3,
    enableWebSockets: true,
    // Keep periodic broadcasts out of the reply stream these rows read.
    metricsBroadcastIntervalMs: 60_000,
  });
  const started = await server.start();
  closeServer = started.close;
  const info = server.getServerInfo();
  wsUrl = `ws://${info!.host}:${info!.port}/ws`;
}, 20_000);

afterAll(async () => {
  try { closeServer?.(); } catch { /* ignore */ }
  await new Promise(r => setTimeout(r, 50));
});

/** Open a socket and return it once open, with a queue of every reply after `welcome`. */
async function connect(): Promise<{ ws: WebSocket; next: (pred: (r: Reply) => boolean, ms?: number) => Promise<Reply>; drain: () => Reply[]; closed: Promise<number> }> {
  const ws = new WebSocket(wsUrl);
  const queue: Reply[] = [];
  const waiters: Array<{ pred: (r: Reply) => boolean; resolve: (r: Reply) => void }> = [];
  ws.on('message', raw => {
    let msg: Reply;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    const i = waiters.findIndex(w => w.pred(msg));
    if (i >= 0) { waiters.splice(i, 1)[0].resolve(msg); return; }
    queue.push(msg);
  });
  const closed = new Promise<number>(resolve => ws.on('close', code => resolve(code)));
  await new Promise<void>((resolve, reject) => {
    const to = setTimeout(() => reject(new Error('open timeout')), 10_000);
    ws.on('open', () => { clearTimeout(to); resolve(); });
    ws.on('error', e => { clearTimeout(to); reject(e); });
  });
  const next = (pred: (r: Reply) => boolean, ms = 5_000) => new Promise<Reply>((resolve, reject) => {
    const i = queue.findIndex(pred);
    if (i >= 0) { resolve(queue.splice(i, 1)[0]); return; }
    const to = setTimeout(() => reject(new Error('no matching reply within timeout')), ms);
    waiters.push({ pred, resolve: r => { clearTimeout(to); resolve(r); } });
  });
  const drain = () => queue.splice(0, queue.length);
  return { ws, next, drain, closed };
}

/** Replies to a client request: anything but the server's own broadcasts. */
const isReply = (r: Reply) => ['error', 'pong', 'subscribed'].includes(r.type);

async function sendAndReply(frame: string): Promise<{ reply: Reply; ws: WebSocket; next: (p: (r: Reply) => boolean, ms?: number) => Promise<Reply> }> {
  const { ws, next } = await connect();
  ws.send(frame);
  const reply = await next(isReply);
  return { reply, ws, next };
}

/** After a rejected frame the same socket must still answer a valid ping. */
async function expectStillServes(ws: WebSocket, next: (p: (r: Reply) => boolean, ms?: number) => Promise<Reply>): Promise<void> {
  ws.send(JSON.stringify({ type: 'ping', data: { probe: 1 } }));
  const pong = await next(r => r.type === 'pong');
  expect(pong.data).toEqual({ probe: 1 });
  ws.close();
}

describe('dashboard WebSocket inbound validation -- hardening (#867 F013)', () => {
  it('rejects subscribe with an oversized events array instead of echoing it', async () => {
    const events = Array.from({ length: 1000 }, (_, i) => `e${i}`);
    const { reply, ws, next } = await sendAndReply(JSON.stringify({ type: 'subscribe', data: { events } }));
    expect(reply.type).toBe('error');
    expect(reply.data.message).toBe('Invalid message format');
    await expectStillServes(ws, next);
  });

  it('rejects subscribe whose events is not an array', async () => {
    const { reply, ws, next } = await sendAndReply(JSON.stringify({ type: 'subscribe', data: { events: 'all' } }));
    expect(reply.type).toBe('error');
    expect(reply.data.message).toBe('Invalid message format');
    await expectStillServes(ws, next);
  });

  it('rejects subscribe with an over-long event name', async () => {
    const { reply, ws, next } = await sendAndReply(JSON.stringify({ type: 'subscribe', data: { events: ['x'.repeat(5000)] } }));
    expect(reply.type).toBe('error');
    expect(reply.data.message).toBe('Invalid message format');
    await expectStillServes(ws, next);
  });

  it.each([
    ['null', 'null'],
    ['a number', '5'],
    ['a string', '"ping"'],
    ['an array', '[{"type":"ping"}]'],
  ])('answers a non-object message (%s) with the format error', async (_label, frame) => {
    const { reply, ws, next } = await sendAndReply(frame);
    expect(reply.type).toBe('error');
    expect(reply.data.message).toBe('Invalid message format');
    await expectStillServes(ws, next);
  });

  it('does not reflect an over-long unknown type into the error reply', async () => {
    const longType = 'T'.repeat(10_000);
    const { reply, ws, next } = await sendAndReply(JSON.stringify({ type: longType }));
    expect(reply.type).toBe('error');
    expect(reply.data.message).toBe('Invalid message format');
    expect(JSON.stringify(reply).length).toBeLessThan(300);
    await expectStillServes(ws, next);
  });

  it('answers a non-string type with the format error', async () => {
    const { reply, ws, next } = await sendAndReply(JSON.stringify({ type: { nested: 'ping' } }));
    expect(reply.type).toBe('error');
    expect(reply.data.message).toBe('Invalid message format');
    await expectStillServes(ws, next);
  });

  it('does not echo deeply nested ping data', async () => {
    const depth = 50;
    const nested = '['.repeat(depth) + ']'.repeat(depth);
    const { reply, ws, next } = await sendAndReply(`{"type":"ping","data":${nested}}`);
    expect(reply.type).toBe('error');
    expect(reply.data.message).toBe('Invalid message format');
    await expectStillServes(ws, next);
  });

  it('does not echo very large ping data', async () => {
    const { reply, ws, next } = await sendAndReply(JSON.stringify({ type: 'ping', data: 'x'.repeat(32 * 1024) }));
    expect(reply.type).toBe('error');
    expect(reply.data.message).toBe('Invalid message format');
    await expectStillServes(ws, next);
  });

  it('closes the socket with 1009 when a frame exceeds the payload ceiling', async () => {
    const { ws, next, closed } = await connect();
    ws.send(JSON.stringify({ type: 'ping', data: 'x'.repeat(200 * 1024) }));
    const outcome = await Promise.race([
      closed.then(code => ({ closed: code })),
      next(isReply).then(r => ({ reply: r.type })),
    ]);
    expect(outcome).toEqual({ closed: 1009 });
  });
});

describe('dashboard WebSocket inbound validation -- preserved behavior', () => {
  it('ping echoes small data in pong', async () => {
    const { reply, ws } = await sendAndReply(JSON.stringify({ type: 'ping', data: { t: 1, tags: ['a'] } }));
    expect(reply).toMatchObject({ type: 'pong', data: { t: 1, tags: ['a'] } });
    ws.close();
  });

  it('ping without data answers pong', async () => {
    const { reply, ws } = await sendAndReply(JSON.stringify({ type: 'ping' }));
    expect(reply.type).toBe('pong');
    ws.close();
  });

  it('subscribe echoes a short events list', async () => {
    const { reply, ws } = await sendAndReply(JSON.stringify({ type: 'subscribe', data: { events: ['metrics_update', 'tool_call'] } }));
    expect(reply).toMatchObject({ type: 'subscribed', data: { events: ['metrics_update', 'tool_call'] } });
    ws.close();
  });

  it('subscribe without events defaults to all', async () => {
    const { reply, ws } = await sendAndReply(JSON.stringify({ type: 'subscribe' }));
    expect(reply).toMatchObject({ type: 'subscribed', data: { events: ['all'] } });
    ws.close();
  });

  it('get_metrics answers with a metrics_update', async () => {
    const { ws, next, drain } = await connect();
    // Discard the connect-time snapshots, so the one read below can only be
    // the answer to get_metrics (the periodic broadcast is 60 s away).
    await next(r => r.type === 'metrics_update');
    await new Promise(r => setTimeout(r, 300));
    drain();
    ws.send(JSON.stringify({ type: 'get_metrics' }));
    const msg = await next(r => r.type === 'metrics_update');
    expect(msg.data).toHaveProperty('performance');
    ws.close();
  });

  it('a short unknown type keeps the existing reply text', async () => {
    const { reply, ws } = await sendAndReply(JSON.stringify({ type: 'nope' }));
    expect(reply.type).toBe('error');
    expect(reply.data.message).toBe('Unknown message type: nope');
    ws.close();
  });

  it('invalid JSON keeps the existing reply text', async () => {
    const { reply, ws } = await sendAndReply('{not json');
    expect(reply.type).toBe('error');
    expect(reply.data.message).toBe('Invalid message format');
    ws.close();
  });
});
