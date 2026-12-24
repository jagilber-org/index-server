/**
 * Main-red root cause (CI run 38104188031, issue683ServerProcesses row 3).
 *
 * A read-write open ran `PRAGMA journal_mode=WAL` BEFORE `PRAGMA busy_timeout`.
 * Switching a new DB to WAL needs an exclusive lock, and with no busy handler
 * yet, a second process holding a shared lock (two servers opening one fresh
 * DB at the same moment) made the open fail at once with "database is locked".
 * getStoreForDir then fell back to the JSON files, so neither server ran the
 * #683 import. The CI log has the line: "catalog DB …/empty.db could not be
 * opened; using the JSON catalog files: database is locked".
 *
 * These rows hold a shared lock from another process and open the store: the
 * open must wait for the lock (busy_timeout first), not throw.
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { DatabaseSync } from 'node:sqlite';
import { SqliteStore } from '../../../services/storage/sqliteStore';
import { SqliteUsageStore } from '../../../services/storage/sqliteUsageStore';
import { SqliteActivityStore } from '../../../services/storage/sqliteActivityStore';

const HOLD_MS = 700;
const dirs: string[] = [];
const kids: ChildProcessWithoutNullStreams[] = [];
afterEach(() => {
  for (const k of kids.splice(0)) { try { k.kill(); } catch { /* gone */ } }
  for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ } }
});

/** A fresh, rollback-journal DB with one table: what a server finds on first open. */
function freshDb(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'busy-first-'));
  dirs.push(d);
  const p = path.join(d, 'fresh.db');
  const db = new DatabaseSync(p);
  db.exec('CREATE TABLE seed(x)');
  db.close();
  return p;
}

/** Another process takes a SHARED lock on the DB and holds it for HOLD_MS. Resolves once it holds it. */
function holdSharedLock(dbPath: string): Promise<void> {
  const code = `
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(${JSON.stringify(dbPath)});
    db.exec('BEGIN'); db.prepare('SELECT * FROM seed').all();
    process.stdout.write('locked\\n');
    setTimeout(() => { db.exec('COMMIT'); db.close(); process.exit(0); }, ${HOLD_MS});`;
  const child = spawn(process.execPath, ['-e', code]);
  kids.push(child);
  return new Promise((resolve, reject) => {
    child.stdout.on('data', d => { if (String(d).includes('locked')) resolve(); });
    child.on('exit', c => reject(new Error(`lock holder exited ${c} before locking`)));
  });
}

const journalMode = (p: string): string => {
  const db = new DatabaseSync(p, { readOnly: true });
  try { return (db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode; } finally { db.close(); }
};

describe('a read-write sqlite open waits for another process\'s lock instead of failing (busy_timeout first)', () => {
  for (const [name, open] of [
    ['SqliteStore (index.db, the catalog)', (p: string) => new SqliteStore(p)],
    ['SqliteUsageStore (index.db usage)', (p: string) => new SqliteUsageStore(p)],
    ['SqliteActivityStore (activity.db)', (p: string) => new SqliteActivityStore(p)],
  ] as const) {
    it(`${name}: opening a fresh DB while another process holds a shared lock succeeds once the lock is released`, async () => {
      const p = freshDb();
      await holdSharedLock(p);

      let opened: { close(): void } | undefined;
      let error: unknown;
      try { opened = open(p); } catch (e) { error = e; }
      opened?.close();

      expect(error === undefined ? 'opened' : String((error as Error).message ?? error), 'the open failed instead of waiting for the lock').toBe('opened');
      expect(journalMode(p)).toBe('wal');
    }, 20_000);
  }
});
