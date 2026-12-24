/**
 * #614: every test starts after the worker's event loop has made a full turn.
 *
 * The worker's `onTaskUpdate` calls to the main process time out after 60 s
 * (birpc's default in vitest 3.2.7; the forks pool passes no `timeout`, so it
 * is not configurable). The reply arrives over IPC and is read in the poll
 * phase. vitest's runner goes from one test to the next on promise
 * continuations alone, so a spec file whose tests do their work synchronously
 * (sync fs, node:sqlite) never lets the loop turn between beforeAll and
 * afterAll. Measured with a 500 ms ticker in the CI runner image, idle:
 * revisionRestorePurge.spec.ts 23.4 s, revisionBackupExportMigration.spec.ts
 * 16.9 s, revisionS12Tamper.spec.ts 14.1 s without a single turn. On a loaded
 * host those passed 60 s (79.9 s and 68.3 s), and when the loop did turn its
 * timers phase ran before the poll phase holding the reply: `Timeout calling
 * "onTaskUpdate"`, "Errors 2 errors" on a run with every test passed.
 *
 * Two setImmediate hops: the first can run in the same iteration (a file is
 * started from an IPC callback, inside the poll phase), the second only after
 * the next timers and poll phases. So the unread-reply window is one test long
 * instead of one file. The real setImmediate is captured here, before any spec
 * can install fake timers.
 */
import { beforeEach } from 'vitest';

const realSetImmediate = globalThis.setImmediate;
const turn = (): Promise<void> => new Promise(resolve => { realSetImmediate(resolve); });

beforeEach(async () => {
  await turn();
  await turn();
});
