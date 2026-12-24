/**
 * #706 (review of #725): inside the server, mutationGate's probe still governs
 * the mailbox.
 *
 * The un-gated default reads INDEX_SERVER_MUTATION through parseMutationEnv
 * (issue706MailboxFailClosed.spec.ts, which never loads the gate). This file
 * loads services/mutationGate.ts and pins two things:
 *  - the gate's config-backed probe replaces the default, and the writer
 *    check in mutate() reads that same probe;
 *  - under MUTATION=0 a tool call is still refused by the registry gate, and
 *    every dashboard messaging write route by the readOnlyMutationGate
 *    middleware, with their existing `mutation_disabled` refusals, before the
 *    mailbox is reached.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig';
import '../../../services/mutationGate';
import { AgentMailbox, MailboxReadOnlyError } from '../../../services/messaging/agentMailbox';
import { _resetDedupState } from '../../../services/messaging/messagingPersistence';
import { getLocalHandler } from '../../../server/registry';
import { readOnlyMutationGate, READ_ONLY_NON_GET_ROUTES } from '../../../dashboard/server/middleware/readOnlyMutationGate';
import type { Request, Response } from 'express';

const MESSAGES = 'messages.jsonl';
const previous = process.env.INDEX_SERVER_MUTATION;

const sha = (f: string) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

/** Set the env and rebuild the runtime config from it: what the gate's probe reads. */
function setMutationConfig(enabled: boolean): void {
  process.env.INDEX_SERVER_MUTATION = enabled ? '1' : '0';
  reloadRuntimeConfig();
}

describe('#706: with mutationGate loaded, its probe governs every mailbox writer', () => {
  let dir: string;
  let mailbox: AgentMailbox;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailbox-706-gate-'));
    _resetDedupState();
    setMutationConfig(true);
    mailbox = new AgentMailbox({ dir, maxMessages: 1000, sweepIntervalMs: 0 });
    await mailbox.send({ channel: 'ro', sender: 'seed', recipients: ['*'], body: 'seed', persistent: true });
  });

  afterEach(() => {
    mailbox.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
    if (previous === undefined) delete process.env.INDEX_SERVER_MUTATION; else process.env.INDEX_SERVER_MUTATION = previous;
    reloadRuntimeConfig();
  });

  it('the gate probe, not the env default, decides: config writable + env "0" writes; config reloaded read-only refuses', async () => {
    // Env says read-only, but the runtime config (the gate's source) was built
    // writable and has not been reloaded. The un-gated default would refuse here.
    process.env.INDEX_SERVER_MUTATION = '0';
    let before = sha(path.join(dir, MESSAGES));
    await mailbox.send({ channel: 'ro', sender: 'w', recipients: ['*'], body: 'allowed by the gate probe' });
    expect(sha(path.join(dir, MESSAGES)), 'the writer ignored the gate probe and used the env default').not.toBe(before);

    // Now the config itself is read-only: the same writer check refuses.
    reloadRuntimeConfig();
    before = sha(path.join(dir, MESSAGES));
    await expect(mailbox.send({ channel: 'ro', sender: 'w', recipients: ['*'], body: 'refused' })).rejects.toBeInstanceOf(MailboxReadOnlyError);
    expect(sha(path.join(dir, MESSAGES))).toBe(before);
  });
});

describe('#706: a tool call under MUTATION=0 is refused by the registry gate, unchanged', () => {
  beforeAll(async () => {
    // @ts-expect-error dynamic side-effect import registers the messaging tool handlers
    await import('../../../services/handlers.messaging');
  });

  afterEach(() => {
    if (previous === undefined) delete process.env.INDEX_SERVER_MUTATION; else process.env.INDEX_SERVER_MUTATION = previous;
    reloadRuntimeConfig();
  });

  it('messaging_send under MUTATION=0 throws the registry mutation_disabled error, not MailboxReadOnlyError', async () => {
    setMutationConfig(false);
    const send = getLocalHandler('messaging_send');
    expect(send, 'messaging_send is not registered').toBeTruthy();
    let err: unknown;
    try { await send!({ channel: 'gate', sender: 'w', recipients: ['*'], body: 'x' }); } catch (e) { err = e; }
    expect(err, 'the registry gate did not refuse').toBeDefined();
    expect(err, 'the mailbox refused, so the registry gate never ran').not.toBeInstanceOf(MailboxReadOnlyError);
    expect((err as { code?: number }).code).toBe(-32601);
    expect((err as { data?: { reason?: string } }).data?.reason).toBe('mutation_disabled');
  });
});

describe('#706: every dashboard messaging write route is refused by the middleware under MUTATION=0, unchanged', () => {
  /** The non-GET routes messaging.routes.ts mounts under /api. */
  const ROUTES: ReadonlyArray<[string, string]> = [
    ['POST', '/messages'], ['PUT', '/messages/by-id/abc'], ['POST', '/messages/ack'],
    ['DELETE', '/messages'], ['POST', '/messages/inbound'], ['POST', '/messages/reply'],
  ];

  afterEach(() => {
    if (previous === undefined) delete process.env.INDEX_SERVER_MUTATION; else process.env.INDEX_SERVER_MUTATION = previous;
    reloadRuntimeConfig();
  });

  it('no messaging write route is on the read-only allowlist', () => {
    expect([...READ_ONLY_NON_GET_ROUTES].filter(r => r.includes('/messages'))).toEqual([]);
  });

  it.each(ROUTES)('%s %s under MUTATION=0: 403 mutation_disabled from the middleware; the route never runs', (method, reqPath) => {
    setMutationConfig(false);
    let status = 0;
    let body: { error?: string; success?: boolean } | undefined;
    const res = {
      status(code: number) { status = code; return this; },
      json(b: typeof body) { body = b; return this; },
    } as unknown as Response;
    let reachedRoute = false;
    readOnlyMutationGate({ method, path: reqPath, baseUrl: '/api' } as Request, res, () => { reachedRoute = true; });
    expect(reachedRoute, `${method} ${reqPath} reached the route under MUTATION=0`).toBe(false);
    expect(status).toBe(403);
    expect(body?.error).toBe('mutation_disabled');
    expect(body?.success).toBe(false);
  });

  it.each(ROUTES)('control: %s %s under MUTATION=1 passes the middleware', (method, reqPath) => {
    setMutationConfig(true);
    let reachedRoute = false;
    readOnlyMutationGate({ method, path: reqPath, baseUrl: '/api' } as Request, {} as Response, () => { reachedRoute = true; });
    expect(reachedRoute).toBe(true);
  });
});
