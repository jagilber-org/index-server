/**
 * End-to-end finding: with INDEX_SERVER_SQLITE_PATH in a folder that does not
 * exist yet, the first open failed ("unable to open database file"), reads fell
 * back to JSON, and the retry then found a DB the usage store had initialised
 * and reported a false downgrade. The store factory now creates the folder.
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createStore } from '../../../services/storage/factory.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-parent-'));
afterEach(() => { /* dir removed at the end */ });

describe('createStore("sqlite") with a database path in a missing folder', () => {
  it('creates the folder and opens the database', () => {
    const dbPath = path.join(tmp, 'not', 'yet', 'there', 'index.db');
    const store = createStore('sqlite', tmp, dbPath);
    try {
      expect(fs.existsSync(dbPath)).toBe(true);
      expect(store.load().entries).toEqual([]);
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
