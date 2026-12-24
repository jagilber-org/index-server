/**
 * #686 end to end through the real timer (Tank's row; Trinity's tick-level row
 * is in unit/issue686ConsistentBackup.spec.ts).
 *
 * Two real server processes share one DB and one backups dir, both with
 * auto-backup on and a 1.5 s interval, so both timers tick in every interval
 * slot. Each slot claimed (the `.auto-backup-claim-1500-<slot>` files, watched
 * as they appear) must hold exactly one backup: N claimed slots, N backup dirs,
 * N "created" log lines across both servers. Before #686 every process backed
 * up on every tick, about two per slot here.
 *
 * A's timer starts with A, so its first tick (one interval later) can come
 * before B has spawned and the row is written: under CPU load spawning B took
 * longer than that, and A's first backup rightly lacked the row (#831). So the
 * row is checked in every backup stamped after the add returned, at least
 * SLOTS of them, and the claims are watched from A's start so that none is
 * pruned unseen while B spawns.
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { backupOrder } from '../../services/backupNames.js';
import { createTestClient, type TestClient } from '../helpers/mcpTestClient.js';
import { createTestContext, waitFor, type ConcurrentTestContext } from './concurrentTestHelpers.js';

const INTERVAL_MS = 1500;
const CLAIM_PREFIX = `.auto-backup-claim-${INTERVAL_MS}-`;
const BACKUP_PREFIX = 'auto-backup-';
const SLOTS = 4;

async function spawnBackingUpServer(ctx: ConcurrentTestContext, label: string, dbPath: string, backupsDir: string, onStderr: (s: string) => void): Promise<TestClient> {
  const stateDir = path.join(ctx.tmpDir, `state-${label}`);
  const instructionsDir = path.join(ctx.tmpDir, `instructions-${label}`);
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(instructionsDir, { recursive: true });
  return createTestClient({
    instructionsDir,
    forceMutation: true,
    extraEnv: {
      INDEX_SERVER_MODE: 'standalone',
      INDEX_SERVER_STATE_DIR: stateDir,
      INDEX_SERVER_STATE_ROOT: stateDir,
      INDEX_SERVER_STORAGE_BACKEND: 'sqlite',
      INDEX_SERVER_SQLITE_PATH: dbPath,
      INDEX_SERVER_SQLITE_MIGRATE_ON_START: '0',
      INDEX_SERVER_USAGE_SNAPSHOT_PATH: path.join(stateDir, 'usage-snapshot.json'),
      INDEX_SERVER_DASHBOARD: '0',
      INDEX_SERVER_MEMOIZE: '0',
      INDEX_SERVER_MANIFEST_WRITE: '0',
      INDEX_SERVER_BACKUPS_DIR: backupsDir,
      INDEX_SERVER_AUTO_BACKUP: '1',
      INDEX_SERVER_AUTO_BACKUP_INTERVAL_MS: String(INTERVAL_MS),
      // Nothing is pruned during the test, so every backup written is counted.
      INDEX_SERVER_AUTO_BACKUP_MAX_COUNT: '1000',
    },
    connectTimeoutMs: 20_000,
    readinessTimeoutMs: 15_000,
    onStderr,
  });
}

describe('#686 auto-backup timer in two real server processes', { timeout: 90_000 }, () => {
  let ctx: ConcurrentTestContext | undefined;
  let clients: TestClient[] = [];
  let watch: ReturnType<typeof setInterval> | undefined;

  afterEach(async () => {
    clearInterval(watch);
    watch = undefined;
    for (const c of clients) { try { await c.close(); } catch { /* best effort */ } }
    clients = [];
    await ctx?.cleanup();
    ctx = undefined;
  });

  it(`two servers, one DB, one backups dir, ${INTERVAL_MS} ms interval: ${SLOTS}+ slots claimed, exactly one backup per slot`, async () => {
    ctx = createTestContext('i686-timer-');
    const dbPath = path.join(ctx.tmpDir, 'shared.db');
    const backupsDir = path.join(ctx.tmpDir, 'backups');
    const logs: Record<'a' | 'b', string> = { a: '', b: '' };

    // A claim file lives until a claim two slots later prunes it, so a 100 ms poll sees every one.
    const claimed = new Set<number>();
    const poll = () => {
      if (!fs.existsSync(backupsDir)) return;
      for (const f of fs.readdirSync(backupsDir)) if (f.startsWith(CLAIM_PREFIX)) claimed.add(Number(f.slice(CLAIM_PREFIX.length)));
    };

    const a = await spawnBackingUpServer(ctx, 'a', dbPath, backupsDir, s => { logs.a += s; });
    clients.push(a);
    // A ticks from one interval after its start, while B is still spawning.
    watch = setInterval(poll, 100);
    const b = await spawnBackingUpServer(ctx, 'b', dbPath, backupsDir, s => { logs.b += s; });
    clients.push(b);

    const addSentAt = Date.now();
    const add = await a.callToolJSON('index_dispatch', { action: 'add', lax: true, overwrite: true,
      entry: { id: 'i686-timer-row', title: 'Timer row', body: 'Written before the backups, so every backup holds it', categories: ['issue686'], priority: 50, audience: 'all', requirement: 'optional' } });
    const addedAt = Date.now();
    expect(add?.error, `add failed: ${JSON.stringify(add)}`).toBeUndefined();

    // Both timers run: otherwise one backup per slot would hold trivially.
    const started = new RegExp(`\\[auto-backup\\] started \\(interval=${INTERVAL_MS}ms`);
    await waitFor(async () => started.test(logs.a) && started.test(logs.b), 15_000, 100);
    expect({ a: started.test(logs.a), b: started.test(logs.b) }, `a timer did not start:\nA: ${logs.a}\nB: ${logs.b}`).toEqual({ a: true, b: true });

    // A slot that starts after the add returned is ticked after the row committed.
    const claimedAfterAdd = () => [...claimed].filter(s => s * INTERVAL_MS >= addedAt).length;
    await waitFor(async () => { poll(); return claimed.size >= SLOTS && claimedAfterAdd() >= SLOTS; }, 30_000, 100);
    clearInterval(watch);
    for (const c of clients) await c.close();
    clients = [];
    poll();

    const backups = fs.readdirSync(backupsDir).filter(f => f.startsWith(BACKUP_PREFIX)).sort();
    const createdLines = ((logs.a + logs.b).match(/\[auto-backup\] created /g) ?? []).length;
    expect(claimed.size, `fewer than ${SLOTS} slots were claimed:\nA: ${logs.a}\nB: ${logs.b}`).toBeGreaterThanOrEqual(SLOTS);
    expect({ backups: backups.length, createdLines }, `slots claimed ${[...claimed].sort().join(', ')}; backups ${backups.join(', ')}`)
      .toEqual({ backups: claimed.size, createdLines: claimed.size });

    // The stamp is taken before the snapshot starts, so a backup stamped after the add returned holds the row.
    const stampedAt = (name: string) => backupOrder(name, BACKUP_PREFIX)?.at ?? NaN;
    const timeline = `add sent ${addSentAt}, returned ${addedAt}; backups ${backups.map(n => `${n} (${stampedAt(n) - addedAt} ms)`).join(', ')}`;
    const afterAdd = backups.filter(n => stampedAt(n) >= addedAt);
    expect(afterAdd.length, `fewer than ${SLOTS} backups were taken after the add returned: ${timeline}`).toBeGreaterThanOrEqual(SLOTS);

    for (const name of backups) {
      const dir = path.join(backupsDir, name);
      expect(fs.readdirSync(dir).filter(f => /-(wal|shm)$/.test(f)), `${name} carries WAL side files`).toEqual([]);
      const db = new DatabaseSync(path.join(dir, 'index.db'), { readOnly: true });
      try {
        expect((db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check, `${name}: integrity_check`).toBe('ok');
        if (afterAdd.includes(name)) expect(db.prepare('SELECT id FROM instructions WHERE id = ?').get('i686-timer-row'), `${name} is missing the row written before it: ${timeline}`).toBeDefined();
      } finally {
        db.close();
      }
    }
  });
});
