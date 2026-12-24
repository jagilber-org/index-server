/**
 * #867 review S6 survivor M17: the sqlite-vec trust check is applied where the
 * extension is loaded, not only as a pure function. A store whose sqlite-vec
 * resolves the binary to a path off its node_modules chain must refuse to
 * open, before loadExtension runs.
 */
import { describe, it, expect, vi, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue867-vec-'));
const planted = path.join(root, 'evil', 'sqlite-vec-windows-x64', 'vec0.dll');
fs.mkdirSync(path.dirname(planted), { recursive: true });
fs.writeFileSync(planted, 'not a real extension');

vi.mock('sqlite-vec', () => ({ getLoadablePath: () => planted }));

afterAll(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } });

describe('#867 M17 SqliteEmbeddingStore applies the trust check', () => {
  it('refuses a binary that is not on sqlite-vec\'s node_modules chain', async () => {
    const { SqliteEmbeddingStore } = await import('../../../services/storage/sqliteEmbeddingStore.js');
    expect(() => new SqliteEmbeddingStore(path.join(root, 'embeddings.db'), 384)).toThrow(/not the sqlite-vec-windows-x64 package on sqlite-vec's node_modules chain/);
  });
});
