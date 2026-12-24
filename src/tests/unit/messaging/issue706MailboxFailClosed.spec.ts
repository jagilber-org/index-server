/**
 * #706: the mailbox's read-only probe must fail closed.
 *
 * #696 gated the mailbox's two read-shaped writers (`read({ markRead: true })`
 * and `sweepExpired()`) through a probe that services/mutationGate.ts installs
 * when it loads. The default was `() => false`, so any process that loaded the
 * mailbox without mutationGate stayed writable under INDEX_SERVER_MUTATION=0.
 * It held in production only because both importers happened to load
 * mutationGate first.
 *
 * The default now reads INDEX_SERVER_MUTATION through parseMutationEnv, the
 * parser runtimeConfig itself uses. This spec deliberately never imports
 * mutationGate. It covers three things:
 *  - in-process rows: a mailbox with no gate is byte-identical under
 *    MUTATION=0, and the MUTATION=1 controls change the disk;
 *  - a bare node process that loads only the built mailbox, and proves
 *    neither mutationGate nor runtimeConfig was loaded;
 *  - a spelling table: the shared parser, runtimeConfig and the mailbox's
 *    behaviour all agree with the pre-#706 parseMutation on every spelling.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { AgentMailbox, MailboxReadOnlyError } from '../../../services/messaging/agentMailbox';
import { _resetDedupState } from '../../../services/messaging/messagingPersistence';
import { parseMutationEnv } from '../../../config/mutationEnv';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig';
import { parseBooleanEnv } from '../../../utils/envUtils';

const MESSAGES = 'messages.jsonl';

function sha(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** sha256 of every file in the dir, dotfiles included. */
function dirState(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of fs.readdirSync(dir).sort()) {
    const p = path.join(dir, name);
    if (fs.statSync(p).isFile()) out[name] = sha(p);
  }
  return out;
}

/** Set INDEX_SERVER_MUTATION; `undefined` removes it. No config reload: the mailbox reads it live. */
function setRaw(raw: string | undefined): void {
  if (raw === undefined) delete process.env.INDEX_SERVER_MUTATION;
  else process.env.INDEX_SERVER_MUTATION = raw;
}

/** A dir holding one 1s-TTL message and one persistent one, written with MUTATION=1. */
async function seed(dir: string): Promise<void> {
  setRaw('1');
  const mb = new AgentMailbox({ dir, maxMessages: 1000, sweepIntervalMs: 0 });
  try {
    await mb.send({ channel: 'ro', sender: 'seed', recipients: ['*'], body: 'expires', ttlSeconds: 1 });
    await mb.send({ channel: 'ro', sender: 'seed', recipients: ['*'], body: 'stays', persistent: true });
  } finally {
    mb.destroy();
  }
}

const previous = process.env.INDEX_SERVER_MUTATION;
function restoreEnv(): void {
  setRaw(previous);
  reloadRuntimeConfig();
}

describe('#706: a mailbox loaded without mutationGate fails closed', () => {
  let dir: string;
  let mailbox: AgentMailbox;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailbox-706-'));
    _resetDedupState();
    await seed(dir);
    mailbox = new AgentMailbox({ dir, maxMessages: 1000, sweepIntervalMs: 0 });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    mailbox.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
    restoreEnv();
  });

  it('read({ markRead: true }) under MUTATION=0: messages.jsonl byte-identical', () => {
    setRaw('0');
    const before = dirState(dir);
    const read = mailbox.read({ channel: 'ro', reader: 'probe', markRead: true });
    expect(read, 'precondition: the read returned the messages').toHaveLength(2);
    expect(dirState(dir), 'markRead rewrote the messaging dir under MUTATION=0 with no mutationGate loaded').toEqual(before);
  });

  it('sweepExpired() under MUTATION=0 with an expired message: messages.jsonl byte-identical', () => {
    setRaw('0');
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5_000); // the 1s-TTL message has expired
    const before = dirState(dir);
    expect(mailbox.sweepExpired(), 'the read-only sweep removed messages').toBe(0);
    expect(dirState(dir), 'the sweep rewrote the messaging dir under MUTATION=0 with no mutationGate loaded').toEqual(before);
  });

  it('control: MUTATION=1 markRead changes messages.jsonl', () => {
    setRaw('1');
    const before = sha(path.join(dir, MESSAGES));
    mailbox.read({ channel: 'ro', reader: 'probe', markRead: true });
    expect(sha(path.join(dir, MESSAGES))).not.toBe(before);
  });

  it('control: MUTATION=1 sweep removes the expired message and changes messages.jsonl', () => {
    setRaw('1');
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5_000);
    const before = sha(path.join(dir, MESSAGES));
    expect(mailbox.sweepExpired()).toBe(1);
    expect(sha(path.join(dir, MESSAGES))).not.toBe(before);
  });
});

// ── every explicit writer refuses under MUTATION=0 (review of #725) ─────────
/** Each explicit mailbox writer, called on the seeded dir. `ids` are the seeded message ids. */
const WRITERS: ReadonlyArray<[string, (mb: AgentMailbox, ids: string[]) => unknown]> = [
  ['send', mb => mb.send({ channel: 'ro', sender: 'w', recipients: ['*'], body: 'new' })],
  ['ack', (mb, ids) => mb.ack(ids, 'acker')],
  ['updateMessage', (mb, ids) => mb.updateMessage(ids[0], { body: 'edited' })],
  ['deleteMessages', (mb, ids) => mb.deleteMessages([ids[0]])],
  ['purgeChannel', mb => mb.purgeChannel('ro')],
  ['purgeAll', mb => mb.purgeAll()],
];

/**
 * Every open/link/unlink of a `.messages.lock` while `fn` runs: a refused write
 * takes no lock. Since #682 a lock is created by hard-linking a fully written
 * temp file onto the lock path (fileLock.ts), so that link is recorded as 'open'.
 */
async function lockOps(fn: () => Promise<void>): Promise<string[]> {
  const ops: string[] = [];
  const isLock = (p: unknown) => String(p).endsWith('.messages.lock');
  const realOpen = fs.openSync;
  const realUnlink = fs.unlinkSync;
  const realLink = fs.linkSync;
  const spies = [
    vi.spyOn(fs, 'linkSync').mockImplementation(((existing: fs.PathLike, target: fs.PathLike) => {
      if (isLock(target)) ops.push('open');
      return realLink(existing, target);
    }) as typeof fs.linkSync),
    vi.spyOn(fs, 'openSync').mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      if (isLock(p)) ops.push('open');
      return (realOpen as (...a: unknown[]) => number)(p, ...rest);
    }) as typeof fs.openSync),
    vi.spyOn(fs, 'unlinkSync').mockImplementation(((p: fs.PathLike) => {
      if (isLock(p)) ops.push('unlink');
      return realUnlink(p);
    }) as typeof fs.unlinkSync),
  ];
  try { await fn(); } finally { for (const sp of spies) sp.mockRestore(); }
  return ops;
}

describe('#706: every explicit mailbox writer refuses under MUTATION=0 without mutationGate', () => {
  let dir: string;
  let mailbox: AgentMailbox;
  let ids: string[];

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailbox-706-w-'));
    _resetDedupState();
    await seed(dir);
    mailbox = new AgentMailbox({ dir, maxMessages: 1000, sweepIntervalMs: 0 });
    ids = mailbox.read({ channel: 'ro' }).map(m => m.id);
    expect(ids, 'precondition: two seeded messages').toHaveLength(2);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    mailbox.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
    restoreEnv();
  });

  it.each(WRITERS)('%s under MUTATION=0: throws MailboxReadOnlyError, takes no lock, dir byte-identical', async (name, call) => {
    setRaw('0');
    const before = dirState(dir);
    let err: unknown;
    const ops = await lockOps(async () => { try { await call(mailbox, ids); } catch (e) { err = e; } });
    expect(err, `${name} did not refuse under MUTATION=0`).toBeInstanceOf(MailboxReadOnlyError);
    expect((err as MailboxReadOnlyError).reason).toBe('mutation_disabled');
    expect([path.posix.sep, path.win32.sep].some(sep => (err as Error).message.includes(sep)), `${name}'s refusal text contains a path`).toBe(false);
    expect(ops, `${name} took the messaging lock under MUTATION=0`).toEqual([]);
    expect(dirState(dir), `${name} changed the messaging dir under MUTATION=0`).toEqual(before);
  });

  it('control: under MUTATION=1 the probe sees the lock taken (so the no-lock rows are not vacuous)', async () => {
    setRaw('1');
    const [name, call] = WRITERS[0];
    const ops = await lockOps(async () => { await call(mailbox, ids); });
    expect(ops, `${name} under MUTATION=1: the probe saw no lock`).toContain('open');
  });

  it('send under MUTATION=0 rejects with MailboxReadOnlyError (the throw in mutate() reaches the caller as a rejection)', async () => {
    setRaw('0');
    await expect(mailbox.send({ channel: 'ro', sender: 'w', recipients: ['*'], body: 'new' })).rejects.toBeInstanceOf(MailboxReadOnlyError);
  });

  it.each(WRITERS)('control: %s under MUTATION=1 changes messages.jsonl', async (_name, call) => {
    setRaw('1');
    const before = sha(path.join(dir, MESSAGES));
    await call(mailbox, ids);
    expect(sha(path.join(dir, MESSAGES))).not.toBe(before);
  });
});

// ── a bare node process: only the built mailbox is loaded ──────────────────
describe('#706: a bare node process that loads only the built mailbox', { timeout: 30_000 }, () => {
  const distMailbox = path.join(__dirname, '../../../../dist/services/messaging/agentMailbox.js');

  /** Load the built mailbox alone, markRead and sweep, and report which config modules got loaded. */
  function runChild(dir: string, mutation: string): Promise<{ loaded: string[]; read: number; swept: number }> {
    const script = [
      `const { AgentMailbox } = require(${JSON.stringify(distMailbox)});`,
      `const mb = new AgentMailbox({ dir: ${JSON.stringify(dir)}, maxMessages: 1000, sweepIntervalMs: 0 });`,
      "const read = mb.read({ channel: 'ro', reader: 'child', markRead: true }).length;",
      'const realNow = Date.now; Date.now = () => realNow() + 5000;',
      'const swept = mb.sweepExpired();',
      'mb.destroy();',
      'const loaded = Object.keys(require.cache).filter(k => /mutationGate|runtimeConfig/.test(k));',
      'process.stdout.write(JSON.stringify({ loaded, read, swept }));',
    ].join('\n');
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', script], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, INDEX_SERVER_MUTATION: mutation },
      });
      let out = '';
      let err = '';
      child.stdout.on('data', d => { out += d; });
      child.stderr.on('data', d => { err += d; });
      child.on('error', reject);
      child.on('exit', code => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`exit ${code}: ${err}`))));
    });
  }

  let dir: string;
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailbox-706-bare-'));
    _resetDedupState();
    await seed(dir);
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    restoreEnv();
  });

  it('MUTATION=0: markRead and sweep leave the dir byte-identical, and no gate or config was loaded', async () => {
    expect(fs.existsSync(distMailbox), 'build first: dist mailbox missing').toBe(true);
    const before = dirState(dir);
    const r = await runChild(dir, '0');
    expect(r.loaded, 'the child loaded the gate or the config chain, so it is not a bare mailbox').toEqual([]);
    expect(r.read, 'precondition: the child read the messages').toBe(2);
    expect(r.swept, 'the read-only sweep removed messages').toBe(0);
    expect(dirState(dir), 'a bare mailbox wrote under MUTATION=0').toEqual(before);
  });

  /** In a bare process, call every explicit writer; report each one's error name and whether the file changed. */
  function runWriters(dir: string, mutation: string): Promise<{ loaded: string[]; results: Record<string, { err: string | null; wrote: boolean; lock: boolean }> }> {
    const script = [
      "const fs = require('fs'), crypto = require('crypto'), path = require('path');",
      `const { AgentMailbox } = require(${JSON.stringify(distMailbox)});`,
      `const dir = ${JSON.stringify(dir)};`,
            "const os = require('os');",
      "const ids = (() => { const m = new AgentMailbox({ dir, maxMessages: 1000, sweepIntervalMs: 0 }); const r = m.read({ channel: 'ro' }).map(x => x.id); m.destroy(); return r; })();",
      'const writers = {',
      "  send: mb => mb.send({ channel: 'ro', sender: 'w', recipients: ['*'], body: 'new' }),",
      "  ack: mb => mb.ack(ids, 'acker'),",
      "  updateMessage: mb => mb.updateMessage(ids[0], { body: 'edited' }),",
      '  deleteMessages: mb => mb.deleteMessages([ids[0]]),',
      "  purgeChannel: mb => mb.purgeChannel('ro'),",
      '  purgeAll: mb => mb.purgeAll(),',
      '};',
      '(async () => {',
      '  const results = {};',
      '  for (const [name, fn] of Object.entries(writers)) {',
      "    // Each writer gets its own copy of the seeded dir, so one writer's effect cannot hide the next one's.",
      "    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'mailbox-706-bare-w-'));",
      "    fs.copyFileSync(path.join(dir, 'messages.jsonl'), path.join(copy, 'messages.jsonl'));",
      "    const h = () => crypto.createHash('sha256').update(fs.readFileSync(path.join(copy, 'messages.jsonl'))).digest('hex');",
      '    const mb = new AgentMailbox({ dir: copy, maxMessages: 1000, sweepIntervalMs: 0 });',
      '    const before = h(); let err = null;',
      '    try { await fn(mb); } catch (e) { err = e.name; }',
      "    results[name] = { err, wrote: h() !== before, lock: fs.existsSync(path.join(copy, '.messages.lock')) };",
      '    mb.destroy();',
      '    fs.rmSync(copy, { recursive: true, force: true });',
      '  }',
      '  const loaded = Object.keys(require.cache).filter(k => /mutationGate|runtimeConfig/.test(k));',
      '  process.stdout.write(JSON.stringify({ loaded, results }));',
      '})();',
    ].join('\n');
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, INDEX_SERVER_MUTATION: mutation } });
      let out = '';
      let err = '';
      child.stdout.on('data', d => { out += d; });
      child.stderr.on('data', d => { err += d; });
      child.on('error', reject);
      child.on('exit', code => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`exit ${code}: ${err}`))));
    });
  }

  it('MUTATION=0: every explicit writer refuses and writes nothing, with no gate or config loaded', async () => {
    const before = dirState(dir);
    const r = await runWriters(dir, '0');
    expect(r.loaded, 'the child loaded the gate or the config chain, so it is not a bare mailbox').toEqual([]);
    const refused = Object.fromEntries(Object.entries(r.results).map(([k, v]) => [k, v.err]));
    const expected = Object.fromEntries(Object.keys(r.results).map(k => [k, 'MailboxReadOnlyError']));
    expect(Object.keys(refused), 'precondition: every writer ran').toEqual(['send', 'ack', 'updateMessage', 'deleteMessages', 'purgeChannel', 'purgeAll']);
    expect(Object.entries(r.results).filter(([, v]) => v.lock).map(([k]) => k), 'writers that left a .messages.lock under MUTATION=0').toEqual([]);
    expect(refused, 'writers that did not refuse in a bare process under MUTATION=0').toEqual(expected);
    expect(dirState(dir), 'a bare mailbox writer wrote under MUTATION=0').toEqual(before);
  });

  it('control: MUTATION=1 in the same bare process, every explicit writer changes messages.jsonl', async () => {
    const r = await runWriters(dir, '1');
    expect(r.loaded).toEqual([]);
    expect(Object.entries(r.results).filter(([, v]) => v.err !== null || !v.wrote).map(([k]) => k), 'writers that failed or wrote nothing with MUTATION=1').toEqual([]);
  });

  it('control: MUTATION=1 in the same bare process changes messages.jsonl', async () => {
    const before = sha(path.join(dir, MESSAGES));
    const r = await runChild(dir, '1');
    expect(r.loaded).toEqual([]);
    expect(r.swept).toBe(1);
    expect(sha(path.join(dir, MESSAGES))).not.toBe(before);
  });
});

// ── spelling table ──────────────────────────────────────────────────────────
/** runtimeConfig's parseMutation as it stood at 30c8d39, before #706 moved it out. The oracle. */
function legacyParseMutation(raw: string | undefined): boolean {
  if (raw === undefined) return true;
  return parseBooleanEnv(raw, false);
}

/** [raw value, mutation enabled?]. `undefined` means the variable is unset. */
const SPELLINGS: ReadonlyArray<[string | undefined, boolean]> = [
  [undefined, true],
  ['1', true], ['true', true], ['TRUE', true], ['True', true], ['yes', true], ['YES', true],
  ['on', true], ['On', true], [' 1 ', true], ['\ttrue\n', true],
  ['0', false], ['false', false], ['FALSE', false], ['no', false], ['off', false], ['OFF', false],
  ['', false], ['   ', false], ['disabled', false], ['none', false], ['enabled', false],
  ['2', false], ['-1', false], ['y', false], ['t', false], ['default', false], ['garbage', false],
];

describe('#706: the shared parser accepts exactly the spellings parseMutation did', () => {
  afterEach(restoreEnv);

  it.each(SPELLINGS)('INDEX_SERVER_MUTATION=%j -> enabled=%s (oracle, parser, runtimeConfig)', (raw, enabled) => {
    expect(legacyParseMutation(raw), 'table row disagrees with the pre-#706 parseMutation').toBe(enabled);
    expect(parseMutationEnv(raw), 'parseMutationEnv(raw)').toBe(enabled);
    setRaw(raw);
    expect(parseMutationEnv(), 'parseMutationEnv() reading the env').toBe(enabled);
    expect(reloadRuntimeConfig().mutation.enabled, 'runtimeConfig mutation.enabled').toBe(enabled);
  });

  it('the un-gated mailbox is writable for exactly the spellings that enable mutation', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailbox-706-table-'));
    try {
      _resetDedupState();
      await seed(dir);
      const mailbox = new AgentMailbox({ dir, maxMessages: 1000, sweepIntervalMs: 0 });
      try {
        const mismatches: string[] = [];
        SPELLINGS.forEach(([raw, enabled], i) => {
          setRaw(raw);
          const before = sha(path.join(dir, MESSAGES));
          mailbox.read({ channel: 'ro', reader: `table-${i}`, markRead: true }); // a new reader always marks something
          const wrote = sha(path.join(dir, MESSAGES)) !== before;
          if (wrote !== enabled) mismatches.push(`${JSON.stringify(raw)}: wrote=${wrote}, expected ${enabled}`);
        });
        expect(mismatches).toEqual([]);
      } finally {
        mailbox.destroy();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
