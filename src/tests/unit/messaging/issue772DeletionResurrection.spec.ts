/**
 * #772: a deletion must stay deleted after a stale instance writes.
 *
 * Mailbox A deletes a message that mailbox B has already loaded into memory.
 * B then performs an unrelated write. Before #708 every such write rewrote the
 * whole JSONL from B's memory, putting the deleted record back on disk; the
 * reload merge only ever added ids, so B also kept serving it. Each row below
 * asserts against a direct loadMessages() of the file and a fresh mailbox, not
 * only against the deleting instance.
 *
 * Deletion semantics under test: a completed deleteMessages / purgeChannel /
 * purgeAll is authoritative. No later write from any instance or process
 * brings the record back. Records sent or edited elsewhere are preserved.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { AgentMailbox } from '../../../services/messaging/agentMailbox';
import { loadMessages, _resetDedupState } from '../../../services/messaging/messagingPersistence';

const DELETES: Array<[string, (mb: AgentMailbox, target: string) => number]> = [
  ['deleteMessages', (mb, target) => mb.deleteMessages([target])],
  ['purgeChannel', mb => mb.purgeChannel('target')],
  ['purgeAll', mb => mb.purgeAll()],
];

/** An unrelated write by the stale instance B. `survivor` is in channel `keep`. */
const STALE_WRITES: Array<[string, (mb: AgentMailbox, survivor: string) => unknown]> = [
  ['ack', (mb, survivor) => mb.ack([survivor], 'new-synthetic-reader')],
  ['read markRead', mb => mb.read({ channel: 'keep', reader: 'new-synthetic-reader', markRead: true })],
  ['updateMessage', (mb, survivor) => mb.updateMessage(survivor, { body: 'edited by B' })],
  ['send', mb => mb.send({ channel: 'other', sender: 'b', recipients: ['*'], body: 'sent by B', persistent: true })],
  ['reply', (mb, survivor) => mb.reply(survivor, 'b', 'reply by B', { persistent: true })],
  ['deleteMessages (other id)', mb => mb.deleteMessages(['msg-does-not-exist'])],
  ['purgeChannel (other channel)', mb => mb.purgeChannel('no-such-channel')],
  ['sweepExpired', mb => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5_000); // the 1s-TTL ephemeral message has expired
    expect(mb.sweepExpired(), 'precondition: the sweep removed the ephemeral message').toBe(1);
  }],
];

describe("#772: a deletion is not resurrected by a stale instance's write", () => {
  let dir: string;
  let a: AgentMailbox;
  let b: AgentMailbox;
  const open = () => new AgentMailbox({ dir, maxMessages: 1000, sweepIntervalMs: 0 });
  const diskIds = () => loadMessages(dir).map(m => m.id);

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailbox-772-'));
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

  // purgeAll also removes the survivor and the ephemeral message, so the rows
  // that need one of them run against deleteMessages and purgeChannel only.
  const NEEDS_SURVIVOR = new Set(['ack', 'read markRead', 'updateMessage', 'reply', 'sweepExpired']);

  for (const [deleteKind, del] of DELETES) {
    for (const [writeKind, write] of STALE_WRITES) {
      if (deleteKind === 'purgeAll' && NEEDS_SURVIVOR.has(writeKind)) continue;
      it(`A.${deleteKind} then B.${writeKind}: the deleted message stays deleted`, async () => {
        const target = await a.send({ channel: 'target', sender: 'a', recipients: ['*'], body: 'target', persistent: true });
        const survivor = await a.send({ channel: 'keep', sender: 'a', recipients: ['*'], body: 'survivor', persistent: true });
        await a.send({ channel: 'keep', sender: 'a', recipients: ['*'], body: 'ephemeral', ttlSeconds: 1 });
        // B loads everything into memory before the delete.
        expect(b.read({ reader: '*' }).map(m => m.id)).toEqual(expect.arrayContaining([target, survivor]));

        expect(del(a, target), `precondition: ${deleteKind} removed the target`).toBeGreaterThan(0);
        expect(diskIds(), 'precondition: the target is gone from disk').not.toContain(target);
        expect(b.getMessage(target), 'B still serves the deleted message').toBeUndefined();

        await write(b, survivor);

        expect(diskIds(), `B's ${writeKind} wrote the deleted message back to disk`).not.toContain(target);
        const fresh = open();
        try {
          expect(fresh.getMessage(target), 'a fresh mailbox retrieves the deleted message').toBeUndefined();
        } finally {
          fresh.destroy();
        }
        expect(b.getMessage(target), 'B serves the deleted message after its own write').toBeUndefined();
        if (deleteKind !== 'purgeAll') expect(diskIds(), 'the unrelated message was lost').toContain(survivor);
      });
    }
  }

  // The rows above call b.getMessage() right after the delete, and that read
  // refreshes B from disk, so B never writes from stale memory there. These
  // rows skip the read: B's last load is from before the delete, so only the
  // re-read inside the write (#708 rule 2) keeps the record off disk.
  // sweepExpired also refreshes itself before taking the lock, so its rows go
  // red only when both re-reads are gone.
  const diskMsg = (id: string) => loadMessages(dir).find(m => m.id === id);
  const STALE_MEMORY_WRITES: Array<[string, (survivor: string) => boolean]> = [
    ['updateMessage', survivor => diskMsg(survivor)?.body === 'edited by B'],
    ['read markRead', survivor => diskMsg(survivor)?.readBy?.includes('new-synthetic-reader') === true],
    ['sweepExpired', () => !loadMessages(dir).some(m => m.body === 'ephemeral')],
  ];

  for (const [deleteKind, del] of DELETES.filter(([kind]) => kind !== 'purgeAll')) {
    for (const [writeKind, landed] of STALE_MEMORY_WRITES) {
      const write = STALE_WRITES.find(([kind]) => kind === writeKind)![1];
      it(`A.${deleteKind} then B.${writeKind} from pre-delete memory: the deleted message stays off disk`, async () => {
        const target = await a.send({ channel: 'target', sender: 'a', recipients: ['*'], body: 'target', persistent: true });
        const survivor = await a.send({ channel: 'keep', sender: 'a', recipients: ['*'], body: 'survivor', persistent: true });
        await a.send({ channel: 'keep', sender: 'a', recipients: ['*'], body: 'ephemeral', ttlSeconds: 1 });
        expect(b.read({ reader: '*' }).map(m => m.id)).toEqual(expect.arrayContaining([target, survivor]));

        expect(del(a, target), `precondition: ${deleteKind} removed the target`).toBeGreaterThan(0);
        expect(diskIds(), 'precondition: the target is gone from disk').not.toContain(target);
        const bIds = (b as unknown as { idIndex: Map<string, string> }).idIndex;
        expect(bIds.has(target), 'precondition: B still holds the deleted message in memory').toBe(true);

        await write(b, survivor);

        expect(landed(survivor), `precondition: B's ${writeKind} reached disk`).toBe(true);
        expect(diskIds(), `B's ${writeKind} wrote the deleted message back from stale memory`).not.toContain(target);
        expect(diskIds(), 'the unrelated message was lost').toContain(survivor);
      });
    }
  }

  it("a message B sent before A's delete of another message survives the delete", async () => {
    const target = await a.send({ channel: 'target', sender: 'a', recipients: ['*'], body: 'target', persistent: true });
    b.ensureLoaded();
    const fromB = await b.send({ channel: 'other', sender: 'b', recipients: ['*'], body: 'from B', persistent: true });
    expect(a.deleteMessages([target])).toBe(1);
    expect(diskIds()).toEqual([fromB]);
  });
});

// ── independent processes ──────────────────────────────────────────────────
describe('#772: deletion across real processes', { timeout: 60_000 }, () => {
  const distMailbox = path.join(__dirname, '../../../../dist/services/messaging/agentMailbox.js');
  const openAt = (dir: string) => new AgentMailbox({ dir, maxMessages: 1000, sweepIntervalMs: 0 });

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

  const CHILD_DELETES: Array<[string, (target: string) => string]> = [
    ['deleteMessages', target => `mb.deleteMessages([${JSON.stringify(target)}])`],
    ['purgeChannel', () => "mb.purgeChannel('target')"],
  ];

  for (const [deleteKind, call] of CHILD_DELETES) {
    it(`another process's ${deleteKind} is not undone by this process's stale ack`, async () => {
      expect(fs.existsSync(distMailbox), 'build first: dist mailbox missing').toBe(true);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailbox-772-proc-'));
      _resetDedupState();
      const local = openAt(dir);
      try {
        const target = await local.send({ channel: 'target', sender: 'a', recipients: ['*'], body: 'target', persistent: true });
        const survivor = await local.send({ channel: 'keep', sender: 'a', recipients: ['*'], body: 'survivor', persistent: true });
        expect(local.getMessage(target)).toBeDefined();

        const out = await runNode([
          `const { AgentMailbox } = require(${JSON.stringify(distMailbox)});`,
          `const mb = new AgentMailbox({ dir: ${JSON.stringify(dir)}, maxMessages: 1000, sweepIntervalMs: 0 });`,
          `process.stdout.write(String(${call(target)}));`,
        ].join('\n'));
        expect(out, `precondition: the child's ${deleteKind} removed the target`).toBe('1');

        expect(local.ack([survivor], 'new-synthetic-reader')).toBe(1);

        const ids = loadMessages(dir).map(m => m.id);
        expect(ids, 'this process wrote the deleted message back').not.toContain(target);
        expect(ids).toContain(survivor);
        expect(local.getMessage(target)).toBeUndefined();
      } finally {
        local.destroy();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});
