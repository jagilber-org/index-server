/**
 * The newer-schema check (#867, review N7) reads the database before PRAGMAS
 * runs, so it has to set busy_timeout itself: busy_timeout must be the first
 * statement on every connection (#702, sqliteSchema.ts PRAGMAS). Without it,
 * a second process opening the same catalog while the first holds a lock
 * failed at once with "database is locked" (revisionS12Race, 2 of 5 runs).
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { assertSchemaNotNewer, BUSY_TIMEOUT_MS, SCHEMA_VERSION } from '../../../services/storage/sqliteSchema';

describe('assertSchemaNotNewer waits for a busy database', () => {
  it('sets busy_timeout before its first read', () => {
    const calls: string[] = [];
    const db = {
      exec: (sql: string) => { calls.push(`exec:${sql}`); },
      prepare: (sql: string) => { calls.push(`prepare:${sql}`); return { get: () => undefined }; },
    };
    assertSchemaNotNewer(db, 'x.db');
    expect(calls[0]).toBe(`exec:PRAGMA busy_timeout=${BUSY_TIMEOUT_MS}`);
    expect(calls.findIndex(c => c.startsWith('prepare:'))).toBeGreaterThan(0);
  });

  it('leaves the connection with the busy timeout set, on a real database', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'schema-busy-'));
    const db = new DatabaseSync(path.join(dir, 'index.db'));
    try {
      assertSchemaNotNewer(db, 'index.db');
      expect((db.prepare('PRAGMA busy_timeout').get() as { timeout: number }).timeout).toBe(BUSY_TIMEOUT_MS);
    } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('still refuses a database from a newer schema, and accepts the current one', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'schema-busy-'));
    const file = path.join(dir, 'index.db');
    const db = new DatabaseSync(file);
    try {
      db.exec('CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT)');
      db.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)').run('schema_version', String(SCHEMA_VERSION));
      expect(() => assertSchemaNotNewer(db, file)).not.toThrow();
      db.prepare('UPDATE metadata SET value = ? WHERE key = ?').run(String(Number(SCHEMA_VERSION) + 1), 'schema_version');
      expect(() => assertSchemaNotNewer(db, file)).toThrow(/newer index-server/);
    } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
