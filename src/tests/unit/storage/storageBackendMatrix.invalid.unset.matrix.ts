/**
 * The storage decision over every combination of states with
 * INDEX_SERVER_STORAGE_BACKEND invalid and INDEX_SERVER_SQLITE_PATH unset (#867):
 * 7 x 9 x 9 x 7 = 3,969 states, each started three times (start, restart, a
 * write, restart) and checked against rules A-H. States and rules:
 * storageBackendMatrix.harness.ts. Not in the default runs (about 4-6 minutes
 * per shard): npm run test:storage-matrix, and the storage-matrix workflow.
 */
import { describe, it, expect } from 'vitest';
import { runShard } from './storageBackendMatrix.harness';

describe('storage decision: every state, INDEX_SERVER_STORAGE_BACKEND invalid, INDEX_SERVER_SQLITE_PATH unset', () => {
  it('holds rules A-H in every state', async () => {
    const r = await runShard('invalid', 'unset');
    expect(r.failing.slice(0, 20), `${r.failing.length} of ${r.states} states fail`).toEqual([]);
    expect(r.e.slice(0, 20), `${r.e.length} seed twins differ`).toEqual([]);
  }, 1_800_000);
});
