/**
 * RED: AgentMailbox instances sharing one messaging dir diverge on edits.
 *
 * Every index-server process holds its own AgentMailbox over the shared
 * messages.jsonl, and a single server process holds two (the MCP handlers in
 * services/handlers.messaging.ts and the dashboard routes in
 * dashboard/server/routes/messaging.routes.ts each lazily create one). Two
 * instances on one dir in one test process therefore reproduce the live
 * topology; no child processes are needed.
 *
 * Root cause under test (agentMailbox.ts):
 *  - mergeDiskSnapshot() only materializes ids missing from memory; an id
 *    already loaded is never refreshed from disk ("existing in-memory messages
 *    always win for the lifetime of this process").
 *  - persistAll() rewrites the whole JSONL from the calling instance's memory
 *    (ack, read markRead, updateMessage, purge, delete, TTL sweep), so a stale
 *    instance writes its stale copies back over newer edits.
 *
 * Trap: the stale-read rows would also fail if instance B never reloaded at
 * all. The control row proves B does reload and does see NEW ids, so a red
 * stale-read row isolates "existing ids are never refreshed".
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { AgentMailbox, getSharedMailbox, _resetSharedMailboxes } from '../../../services/messaging/agentMailbox';
import { _resetDedupState } from '../../../services/messaging/messagingPersistence';

describe('AgentMailbox — two instances on one messaging dir', () => {
  let dir: string;
  let a: AgentMailbox;
  let b: AgentMailbox;

  const open = () => new AgentMailbox({ dir, maxMessages: 1000, sweepIntervalMs: 0 });
  /** What a freshly started process would load from disk. */
  const onDisk = (id: string) => {
    const fresh = open();
    try { return fresh.getMessage(id); } finally { fresh.destroy(); }
  };

  async function seed(): Promise<string> {
    const id = await a.send({
      channel: 'xproc', sender: 'ralph', recipients: ['*'],
      body: 'sha=OLD', payload: { sha: 'OLD' },
    });
    // B loads the message, as the coordinator's process had before the edit.
    expect(b.getMessage(id)?.body).toBe('sha=OLD');
    return id;
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailbox-xinst-'));
    _resetDedupState();
    a = open();
    b = open();
  });

  afterEach(() => {
    a.destroy();
    b.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('control: a NEW message sent by A is visible to B', async () => {
    await seed();
    const id2 = await a.send({ channel: 'xproc', sender: 'ralph', recipients: ['*'], body: 'second' });
    expect(b.getMessage(id2)?.body).toBe('second');
  });

  // ── (1) stale read after update ──────────────────────────────────────────
  it('(1) B sees the body and payload A updated', async () => {
    const id = await seed();

    expect(a.updateMessage(id, { body: 'sha=NEW', payload: { sha: 'NEW' } })).toBeDefined();
    expect(onDisk(id)?.body, 'precondition: the edit reached disk').toBe('sha=NEW');

    const seen = b.getMessage(id);
    expect(seen?.body, 'B still serves the pre-edit body').toBe('sha=NEW');
    expect(seen?.payload, 'B still serves the pre-edit payload').toEqual({ sha: 'NEW' });
  });

  it('(1) B.read() on the channel returns the updated body', async () => {
    const id = await seed();
    a.updateMessage(id, { body: 'sha=NEW' });
    const row = b.read({ channel: 'xproc', reader: '*' }).find(m => m.id === id);
    expect(row?.body, 'B.read() still serves the pre-edit body').toBe('sha=NEW');
  });

  // ── (2) lost update through persistAll() ─────────────────────────────────
  it('(2) a stale instance\'s ack does not revert A\'s edit on disk', async () => {
    const id = await seed();
    a.updateMessage(id, { body: 'sha=NEW', payload: { sha: 'NEW' } });
    expect(onDisk(id)?.body, 'precondition: the edit reached disk').toBe('sha=NEW');

    // B, still holding sha=OLD, acks: persistAll() rewrites the file from B's memory.
    expect(b.ack([id], 'coordinator')).toBe(1);

    const disk = onDisk(id);
    expect(disk?.readBy, 'precondition: B\'s ack reached disk').toContain('coordinator');
    expect(disk?.body, 'B\'s ack reverted A\'s edit on disk').toBe('sha=NEW');
    expect(disk?.payload, 'B\'s ack reverted A\'s payload on disk').toEqual({ sha: 'NEW' });
  });

  it('(2) a stale instance\'s update does not erase another instance\'s ack on disk', async () => {
    const id = await seed();
    expect(b.ack([id], 'coordinator')).toBe(1);
    expect(onDisk(id)?.readBy, 'precondition: B\'s ack reached disk').toContain('coordinator');

    // A, which loaded the message before B's ack, edits it.
    a.updateMessage(id, { body: 'sha=NEW' });

    const disk = onDisk(id);
    expect(disk?.body, 'precondition: A\'s edit reached disk').toBe('sha=NEW');
    expect(disk?.readBy ?? [], 'A\'s update erased B\'s ack on disk').toContain('coordinator');
  });
});

// ── (2) every persistAll caller: a stale writer must not revert another's edit ──
// Each row: A edits message X; B, which loaded X before the edit, then performs
// one write that legitimately touches only message Y. X on disk must keep A's
// edit. Before #708 every one of these rewrote the whole file from B's memory.
describe('AgentMailbox — no write path rewrites from a stale copy (#708)', () => {
  let dir: string;
  let a: AgentMailbox;
  let b: AgentMailbox;
  const open = () => new AgentMailbox({ dir, maxMessages: 1000, sweepIntervalMs: 0 });
  const onDisk = (id: string) => { const m = open(); try { return m.getMessage(id); } finally { m.destroy(); } };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailbox-paths-'));
    _resetDedupState();
    a = open();
    b = open();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    a.destroy();
    b.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const WRITES: Array<[string, (mb: AgentMailbox, y: string) => void]> = [
    ['ack', (mb, y) => { mb.ack([y], 'reader-b'); }],
    ['read markRead', mb => { mb.read({ channel: 'chan-y', reader: 'reader-b', markRead: true }); }],
    ['updateMessage', (mb, y) => { mb.updateMessage(y, { body: 'y edited' }); }],
    ['deleteMessages', (mb, y) => { mb.deleteMessages([y]); }],
    ['purgeChannel', mb => { mb.purgeChannel('chan-y'); }],
    ['sweepExpired', mb => {
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5_000); // Y (1s TTL) has expired; X is persistent
      expect(mb.sweepExpired(), 'precondition: the sweep removed Y').toBe(1);
    }],
  ];

  for (const [kind, write] of WRITES) {
    it(`B's ${kind} does not revert A's edit to another message`, async () => {
      const x = await a.send({ channel: 'chan-x', sender: 'ralph', recipients: ['*'], body: 'sha=OLD', persistent: true });
      const y = await a.send({ channel: 'chan-y', sender: 'ralph', recipients: ['*'], body: 'y', ttlSeconds: 1 });
      expect(b.getMessage(x)?.body, 'precondition: B loaded X before the edit').toBe('sha=OLD');

      a.updateMessage(x, { body: 'sha=NEW', payload: { sha: 'NEW' } });
      write(b, y);

      const disk = onDisk(x);
      expect(disk?.body, `B's ${kind} reverted A's edit on disk`).toBe('sha=NEW');
      expect(disk?.payload).toEqual({ sha: 'NEW' });
    });
  }
});

// ── (3) one mailbox per messaging dir per process ──────────────────────────
describe('getSharedMailbox: one AgentMailbox per directory per process (#708)', () => {
  afterEach(() => _resetSharedMailboxes());

  it('returns the same instance for the same directory, however it is spelled', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailbox-shared-'));
    try {
      const first = getSharedMailbox({ dir, maxMessages: 1000, sweepIntervalMs: 0 });
      const again = getSharedMailbox({ dir: path.join(dir, '.', 'sub', '..'), maxMessages: 1000, sweepIntervalMs: 0 });
      expect(again).toBe(first);
      const other = getSharedMailbox({ dir: path.join(dir, 'other'), maxMessages: 1000, sweepIntervalMs: 0 });
      expect(other).not.toBe(first);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the MCP messaging tools and the dashboard routes both use it, and neither builds its own', () => {
    const root = path.join(__dirname, '../../..');
    for (const rel of ['services/handlers.messaging.ts', 'dashboard/server/routes/messaging.routes.ts']) {
      const src = fs.readFileSync(path.join(root, rel), 'utf8');
      expect(src, `${rel} must use getSharedMailbox`).toMatch(/getSharedMailbox\(getRuntimeConfig\(\)\.messaging\)/);
      expect(src, `${rel} must not construct its own AgentMailbox`).not.toMatch(/new AgentMailbox\(/);
    }
  });
});

// ── two real processes on one messaging dir ────────────────────────────────
describe('two real processes on one messaging dir (#708)', { timeout: 60_000 }, () => {
  const distMailbox = path.join(__dirname, '../../../../dist/services/messaging/agentMailbox.js');
  const openAt = (dir: string) => new AgentMailbox({ dir, maxMessages: 1000, sweepIntervalMs: 0 });

  /** Run `script` in a fresh node process that loads the built mailbox module. */
  function runNode(script: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      child.stdout.on('data', d => { out += d; });
      child.stderr.on('data', d => { err += d; });
      child.on('error', reject);
      child.on('exit', code => (code === 0 ? resolve(out) : reject(new Error(`exit ${code}: ${err}`))));
    });
  }

  it('concurrent acks and an edit from two processes all land: 100 readers and the edited body', async () => {
    expect(fs.existsSync(distMailbox), 'build first: dist mailbox missing').toBe(true);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailbox-2proc-'));
    try {
      const seed = openAt(dir);
      const id = await seed.send({ channel: 'xproc', sender: 'seed', recipients: ['*'], body: 'sha=OLD', persistent: true });
      seed.destroy();

      // Each process loads the message first, then interleaves 50 acks with
      // the other; process b also edits the body halfway through.
      const worker = (prefix: string, editAt: number) => [
        `const { AgentMailbox } = require(${JSON.stringify(distMailbox)});`,
        `const mb = new AgentMailbox({ dir: ${JSON.stringify(dir)}, maxMessages: 1000, sweepIntervalMs: 0 });`,
        'mb.ensureLoaded();',
        'for (let i = 0; i < 50; i++) {',
        `  mb.ack([${JSON.stringify(id)}], ${JSON.stringify(prefix)} + i);`,
        `  if (i === ${editAt}) mb.updateMessage(${JSON.stringify(id)}, { body: ${JSON.stringify(`edited-by-${prefix}`)} });`,
        '}',
        "process.stdout.write('ok');",
      ].join('\n');
      const results = await Promise.all([runNode(worker('a', -1)), runNode(worker('b', 25))]);
      expect(results).toEqual(['ok', 'ok']);

      const final = openAt(dir);
      const msg = final.getMessage(id);
      final.destroy();
      const readers = new Set(msg?.readBy ?? []);
      expect(readers.size, `lost acks: ${100 - readers.size} of 100`).toBe(100);
      expect(msg?.body, 'the edit was reverted by the other process').toBe('edited-by-b');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
