/**
 * Core messaging service — AgentMailbox.
 *
 * In-memory message store with JSONL persistence, TTL sweep,
 * recipient visibility filtering, and lazy cross-process token-based reloads.
 *
 * Messages are NOT stored in the instruction index (A-3).
 * Config via runtimeConfig (S-4).
 *
 * Cross-process consistency (#708). Every index-server process on a machine,
 * and both the MCP tools and the dashboard inside one process, share one
 * messages.jsonl. Three rules keep them consistent:
 *  1. A reload REPLACES the in-memory records with the disk copy, so an edit
 *     another process made to an id already in memory is picked up, and an id
 *     another process deleted disappears.
 *  2. Every mutation is a read-modify-write under the directory lock
 *     ({@link withMessagesLock}): re-read the file, apply the change to the
 *     fresh records, write, release. Nothing is ever written from a stale
 *     in-memory copy.
 *  3. One mailbox per messaging dir per process ({@link getSharedMailbox}).
 * Rule 2 is what makes rule 1 safe: every change is on disk before the call
 * returns, so memory never holds state the disk lacks, and replacing memory
 * from disk cannot drop a message this process sent.
 */
import path from 'path';
import {
  type AgentMessage,
  type SendMessageOptions,
  type ReadMessagesOptions,
  type ChannelInfo,
  type MessagingStats,
  MAX_TTL_SECONDS,
  DEFAULT_TTL_SECONDS,
} from './messagingTypes';
import {
  appendMessage,
  loadMessages,
  readMessagesVersionMTime,
  readMessagesVersionToken,
  rewriteMessages,
  withMessagesLock,
} from './messagingPersistence';
import type { MessagingConfig } from '../../config/runtimeConfig';
import { parseMutationEnv } from '../../config/mutationEnv';

let messageCounter = 0;

/**
 * #673: under INDEX_SERVER_MUTATION=0 the mailbox must not rewrite its JSONL
 * as a side effect of a read or a timer. Tool and route gates refuse explicit
 * writes; this covers the paths with no write-shaped boundary of their own
 * (dashboard `GET ?markRead=true`, the TTL sweep). Both are checked BEFORE the
 * directory lock is taken (#708), so a read-only runtime never creates or
 * deletes `.messages.lock` either.
 *
 * The mailbox must not import runtimeConfig: the cross-process messaging spec
 * loads the built file in a bare node process, where the config chain does not
 * resolve. services/mutationGate.ts installs a probe backed by the runtime
 * config when it loads (the tool registry and the dashboard middleware both
 * import it). Until then the default reads INDEX_SERVER_MUTATION through the
 * same parser runtimeConfig uses (#706), so a mailbox loaded on its own fails
 * closed instead of open.
 */
let readOnlyProbe: () => boolean = () => !parseMutationEnv();

/** Install the read-only predicate. Called by services/mutationGate.ts. */
export function setMailboxReadOnlyProbe(probe: () => boolean): void {
  readOnlyProbe = probe;
}

function isReadOnly(): boolean {
  return readOnlyProbe();
}

/**
 * Thrown by every explicit mailbox writer under INDEX_SERVER_MUTATION=0 (#706).
 * In the server the tool registry and the dashboard middleware refuse these
 * calls first, so this only fires for a caller that reaches the mailbox
 * directly (a CLI, script or worker). `reason` matches the gates' refusal.
 */
export class MailboxReadOnlyError extends Error {
  readonly reason = 'mutation_disabled';
  constructor(operation: string) {
    super(`messaging ${operation} refused: INDEX_SERVER_MUTATION=0 (read-only)`);
    this.name = 'MailboxReadOnlyError';
  }
}

const instanceId = `${process.pid}@${path.basename(process.cwd())}`;

/** Result of a mutation applied to the fresh records: `dirty` means rewrite the file. */
interface MutationOutcome<T> { result: T; dirty: boolean }

export class AgentMailbox {
  private readonly store = new Map<string, AgentMessage>();
  private readonly idIndex = new Map<string, string>();
  private readonly config: MessagingConfig;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private loaded = false;
  private versionMTime = 0;
  private versionToken = '';

  constructor(config: MessagingConfig) {
    this.config = config;
    if (config.sweepIntervalMs > 0) {
      this.startSweep();
    }
  }

  /** Load messages from disk when the backing version token changes. */
  ensureLoaded(): void {
    const currentVersionMTime = readMessagesVersionMTime(this.config.dir);
    const currentVersionToken = readMessagesVersionToken(this.config.dir);
    if (
      this.loaded
      && currentVersionMTime === this.versionMTime
      && currentVersionToken === this.versionToken
    ) {
      return;
    }

    this.replaceFromDisk();

    // Read the version marker AFTER reload. Like indexContext's RCA 2026-05-01,
    // caching the pre-load token can cause spurious reload loops when the load
    // path itself observes or triggers file-system side effects.
    const postLoadVersionMTime = readMessagesVersionMTime(this.config.dir);
    const postLoadVersionToken = readMessagesVersionToken(this.config.dir);
    this.loaded = true;
    this.versionMTime = postLoadVersionMTime || currentVersionMTime;
    this.versionToken = postLoadVersionToken || currentVersionToken;
  }

  /** Send a message. Returns the message ID. */
  async send(opts: SendMessageOptions): Promise<string> {
    const id = `msg-${++messageCounter}-${Date.now()}`;
    const ttl = opts.persistent
      ? 0
      : Math.min(Math.max(1, opts.ttlSeconds ?? DEFAULT_TTL_SECONDS), MAX_TTL_SECONDS);

    const msg: AgentMessage = {
      id,
      channel: opts.channel,
      sender: opts.sender,
      recipients: opts.recipients,
      body: opts.body,
      createdAt: new Date().toISOString(),
      ttlSeconds: ttl,
      persistent: opts.persistent,
      readBy: [],
      payload: opts.payload,
      priority: opts.priority,
      parentId: opts.parentId,
      requiresAck: opts.requiresAck,
      ackBySeconds: opts.ackBySeconds,
      tags: opts.tags,
      origin: instanceId,
    };

    // An append adds one line and rewrites nothing, so it needs no rewrite;
    // it still takes the lock so it cannot land inside another process's
    // read-modify-write and be dropped by that process's rename.
    return this.mutate('send', () => {
      this.index(msg);
      appendMessage(msg, this.config.dir);
      return { result: id, dirty: false };
    });
  }

  /** Read messages with visibility filtering. */
  read(opts: ReadMessagesOptions = {}): AgentMessage[] {
    // markRead persists readBy, so it is a write: skipped in a read-only
    // runtime (#673) before mutate() would take the lock (#708).
    if (opts.markRead && opts.reader && opts.reader !== '*' && !isReadOnly()) {
      const reader = opts.reader;
      return this.mutate('read markRead', () => {
        const messages = this.select(opts);
        let dirty = false;
        for (const msg of messages) {
          if (!msg.readBy) msg.readBy = [];
          if (!msg.readBy.includes(reader)) {
            msg.readBy.push(reader);
            dirty = true;
          }
        }
        return { result: messages, dirty };
      });
    }
    this.ensureLoaded();
    return this.select(opts);
  }

  /** List all channels with message counts. */
  listChannels(): ChannelInfo[] {
    this.ensureLoaded();
    const channels = new Map<string, { count: number; latest: string | null }>();

    for (const msg of this.store.values()) {
      const info = channels.get(msg.channel) || { count: 0, latest: null };
      info.count++;
      if (!info.latest || msg.createdAt > info.latest) {
        info.latest = msg.createdAt;
      }
      channels.set(msg.channel, info);
    }

    return Array.from(channels.entries()).map(([channel, info]) => ({
      channel,
      messageCount: info.count,
      latestAt: info.latest,
    }));
  }

  /**
   * Acknowledge messages by marking them read.
   * Idempotent: returns the count of message IDs successfully resolved and ack'd
   * for the reader, regardless of whether the reader had already been added by a
   * prior `read({ markRead: true })` call. Unknown IDs are silently skipped.
   */
  ack(messageIds: string[], reader: string): number {
    return this.mutate('ack', () => {
      let count = 0;
      let dirty = false;
      for (const id of messageIds) {
        const msg = this.lookup(id);
        if (!msg) continue;
        if (!msg.readBy) msg.readBy = [];
        if (!msg.readBy.includes(reader)) {
          msg.readBy.push(reader);
          dirty = true;
        }
        count++;
      }
      return { result: count, dirty };
    });
  }

  /** Get stats for a reader. */
  getStats(reader: string): MessagingStats {
    this.ensureLoaded();
    const messages = Array.from(this.store.values());
    const visible = messages.filter(m => this.isRecipient(m, reader));
    const unread = visible.filter(m => !m.readBy?.includes(reader));
    const channelSet = new Set(visible.map(m => m.channel));

    return {
      total: visible.length,
      unread: unread.length,
      channels: channelSet.size,
    };
  }

  /** Get a single message by ID. */
  getMessage(id: string): AgentMessage | undefined {
    this.ensureLoaded();
    return this.lookup(id);
  }

  /** Update mutable fields of a message. */
  updateMessage(
    id: string,
    updates: { body?: string; recipients?: string[]; payload?: Record<string, unknown>; persistent?: boolean },
  ): AgentMessage | undefined {
    return this.mutate('updateMessage', () => {
      const msg = this.lookup(id);
      if (!msg) return { result: undefined, dirty: false };

      if (updates.body !== undefined) msg.body = updates.body;
      if (updates.recipients !== undefined) msg.recipients = updates.recipients;
      if (updates.payload !== undefined) msg.payload = updates.payload;
      if (updates.persistent !== undefined) {
        msg.persistent = updates.persistent;
        if (updates.persistent) msg.ttlSeconds = 0;
      }
      return { result: msg, dirty: true };
    });
  }

  /** Purge all messages. Returns count removed. */
  purgeAll(): number {
    return this.mutate('purgeAll', () => {
      const count = this.store.size;
      this.store.clear();
      this.idIndex.clear();
      return { result: count, dirty: true };
    });
  }

  /** Purge messages by channel. Returns count removed. */
  purgeChannel(channel: string): number {
    return this.mutate('purgeChannel', () => {
      let count = 0;
      for (const [key, msg] of this.store.entries()) {
        if (msg.channel === channel) {
          this.store.delete(key);
          this.idIndex.delete(msg.id);
          count++;
        }
      }
      return { result: count, dirty: count > 0 };
    });
  }

  /** Delete specific messages by IDs. Returns count removed. */
  deleteMessages(ids: string[]): number {
    return this.mutate('deleteMessages', () => {
      let count = 0;
      for (const id of ids) {
        const key = this.idIndex.get(id);
        if (!key) continue;
        this.store.delete(key);
        this.idIndex.delete(id);
        count++;
      }
      return { result: count, dirty: count > 0 };
    });
  }

  /** Remove expired non-persistent messages. */
  sweepExpired(): number {
    // #673: a read-only runtime removes nothing; expired messages stay until a
    // writable process sweeps them. Checked first, so no lock is taken (#708).
    if (isReadOnly()) return 0;
    // The sweep runs on a timer in every process. Check the current copy
    // first so an idle mailbox does not take the cross-process lock on every
    // tick; the removal itself is recomputed on the fresh records.
    this.ensureLoaded();
    const now = Date.now();
    if (!Array.from(this.store.values()).some(m => this.isExpired(m, now))) return 0;

    return this.mutate('sweepExpired', () => {
      let count = 0;
      for (const [key, msg] of this.store.entries()) {
        if (this.isExpired(msg, now)) {
          this.store.delete(key);
          this.idIndex.delete(msg.id);
          count++;
        }
      }
      return { result: count, dirty: count > 0 };
    });
  }

  /** Reply to a message, auto-populating channel, parentId, and original recipients. */
  async reply(
    parentId: string,
    sender: string,
    body: string,
    opts: { replyAll?: boolean; recipients?: string[]; priority?: string; tags?: string[]; persistent?: boolean; payload?: Record<string, unknown> } = {},
  ): Promise<{ messageId: string; channel: string; recipients: string[] }> {
    this.ensureLoaded();
    const parent = this.getMessage(parentId);
    if (!parent) throw new Error(`Parent message not found: ${parentId}`);

    let recipients: string[];
    if (opts.recipients?.length) {
      recipients = opts.recipients;
    } else if (opts.replyAll) {
      // Reply-all: original sender + all recipients, excluding self
      const all = new Set([parent.sender, ...parent.recipients]);
      all.delete(sender);
      all.delete('*');
      recipients = all.size > 0 ? Array.from(all) : [parent.sender];
    } else {
      // Default: reply to sender only
      recipients = [parent.sender];
    }

    const messageId = await this.send({
      channel: parent.channel,
      sender,
      recipients,
      body,
      parentId,
      priority: (opts.priority as SendMessageOptions['priority']) ?? parent.priority,
      tags: opts.tags,
      persistent: opts.persistent,
      payload: opts.payload,
    });

    return { messageId, channel: parent.channel, recipients };
  }

  /** Get all messages in a thread (by parentId). Returns parent + replies sorted chronologically. */
  getThread(parentId: string): AgentMessage[] {
    this.ensureLoaded();
    const results: AgentMessage[] = [];

    // Include the parent itself
    const parent = this.getMessage(parentId);
    if (parent) results.push(parent);

    // Find all replies (direct and nested)
    const idSet = new Set([parentId]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const msg of this.store.values()) {
        if (msg.parentId && idSet.has(msg.parentId) && !idSet.has(msg.id)) {
          results.push(msg);
          idSet.add(msg.id);
          changed = true;
        }
      }
    }

    results.sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
    return results;
  }

  /** Destroy the mailbox, stopping any timers. */
  destroy(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  // ── Private ────────────────────────────────────────────────────────────

  /**
   * Read-modify-write under the directory lock (#708 rule 2): re-read the
   * file, apply `apply` to the fresh records, rewrite the file if it changed
   * them, and record the resulting version token. A failed write leaves this
   * mailbox marked unloaded, so the next access re-reads disk instead of
   * serving a change that never reached it.
   */
  private mutate<T>(operation: string, apply: () => MutationOutcome<T>): T {
    // #706: refuse before the lock, so a read-only runtime never creates
    // `.messages.lock` either. markRead and the sweep return early instead.
    if (isReadOnly()) throw new MailboxReadOnlyError(operation);
    return withMessagesLock(this.config.dir, () => {
      this.replaceFromDisk();
      try {
        const { result, dirty } = apply();
        if (dirty) rewriteMessages(Array.from(this.store.values()), this.config.dir);
        this.syncVersionState();
        return result;
      } catch (err) {
        this.loaded = false;
        throw err;
      }
    });
  }

  /** The filtered, sorted, limited view `read()` returns, over the current records. */
  private select(opts: ReadMessagesOptions): AgentMessage[] {
    let messages = Array.from(this.store.values());

    // Filter by channel
    if (opts.channel) {
      messages = messages.filter(m => m.channel === opts.channel);
    }

    // Filter by recipient visibility
    if (opts.reader) {
      messages = messages.filter(m => this.isRecipient(m, opts.reader!));
    }

    // Filter unread-only
    if (opts.unreadOnly && opts.reader) {
      messages = messages.filter(m => !m.readBy?.includes(opts.reader!));
    }

    // Filter by tags (match any)
    if (opts.tags?.length) {
      messages = messages.filter(m => m.tags?.some(t => opts.tags!.includes(t)));
    }

    // Filter by sender
    if (opts.sender) {
      messages = messages.filter(m => m.sender === opts.sender);
    }

    // Filter by requiresAck flag
    if (opts.requiresAck !== undefined) {
      messages = messages.filter(m => (m.requiresAck ?? false) === opts.requiresAck);
    }

    // Filter unacknowledged only (requiresAck=true AND not read by reader)
    if (opts.unacked && opts.reader) {
      messages = messages.filter(m => m.requiresAck && !m.readBy?.includes(opts.reader!));
    }

    // Sort by createdAt (oldest first)
    messages.sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

    // Apply limit
    if (opts.limit && opts.limit > 0) {
      messages = messages.slice(0, opts.limit);
    }

    return messages;
  }

  private makeKey(msg: AgentMessage): string {
    return `msg/${msg.channel}/${new Date(msg.createdAt).getTime()}-${msg.id}`;
  }

  private index(msg: AgentMessage): void {
    const key = this.makeKey(msg);
    this.store.set(key, msg);
    this.idIndex.set(msg.id, key);
  }

  private lookup(id: string): AgentMessage | undefined {
    const key = this.idIndex.get(id);
    return key ? this.store.get(key) : undefined;
  }

  /**
   * Replace the in-memory records with the disk copy (#708 rule 1). This used
   * to merge only ids missing from memory ("in-memory messages always win"),
   * which kept an edited id's old body for the life of the process and let a
   * later write put it back on disk. That merge protected messages a process
   * held but had not persisted; under rule 2 every change is persisted before
   * the call returns, so there is no such state left to protect.
   */
  private replaceFromDisk(): void {
    const messages = loadMessages(this.config.dir);
    this.store.clear();
    this.idIndex.clear();
    for (const msg of messages) this.index(msg);
  }

  private isExpired(msg: AgentMessage, now: number): boolean {
    if (msg.persistent || msg.ttlSeconds <= 0) return false;
    return now - new Date(msg.createdAt).getTime() > msg.ttlSeconds * 1000;
  }

  private isRecipient(msg: AgentMessage, reader: string): boolean {
    if (reader === '*') return true;
    if (msg.recipients.includes('*')) return true;
    if (msg.sender === reader) return true;
    return msg.recipients.includes(reader);
  }

  private syncVersionState(): void {
    this.loaded = true;
    this.versionMTime = readMessagesVersionMTime(this.config.dir);
    this.versionToken = readMessagesVersionToken(this.config.dir);
  }

  private startSweep(): void {
    this.sweepTimer = setInterval(() => {
      try {
        this.sweepExpired();
      } catch {
        // Lock contention or a transient FS error: the next tick retries.
      }
    }, this.config.sweepIntervalMs);
    if (this.sweepTimer.unref) this.sweepTimer.unref();
  }
}

/** One mailbox per messaging dir per process (#708 rule 3), shared by the MCP tools and the dashboard. */
const sharedMailboxes = new Map<string, AgentMailbox>();

/**
 * The process's mailbox for `config.dir`, created on first use. The first
 * caller's config (sweep interval, limits) wins for that directory.
 */
export function getSharedMailbox(config: MessagingConfig): AgentMailbox {
  const key = path.resolve(config.dir);
  let mailbox = sharedMailboxes.get(key);
  if (!mailbox) {
    mailbox = new AgentMailbox(config);
    sharedMailboxes.set(key, mailbox);
  }
  return mailbox;
}

/** Destroy and forget every shared mailbox (tests). */
export function _resetSharedMailboxes(): void {
  for (const mailbox of sharedMailboxes.values()) mailbox.destroy();
  sharedMailboxes.clear();
}
