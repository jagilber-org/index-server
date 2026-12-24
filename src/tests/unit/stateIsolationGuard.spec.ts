import { describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { getRuntimeConfig } from '../../config/runtimeConfig';
import { STATE_ROOT } from '../../config/configUtils';
import { getHandler } from '../../server/registry';
import '../../services/handlers.messaging';

/**
 * Proves `src/tests/setupStateIsolation.ts` is actually in effect.
 *
 * The bug this guards against was invisible for a long time because the broken
 * specs PASSED — `messagingHandlers.spec.ts` set INDEX_SERVER_MESSAGING_DIR in
 * `beforeEach`, after the config had already been memoized at import, so every
 * send went to the operator's real machine-wide store and showed up in a
 * running server's dashboard. The spec's own assertions never looked at where
 * the bytes landed, so nothing failed.
 *
 * A test that asserts an override is CONFIGURED proves nothing. These assert
 * where the write actually goes.
 */
describe('test state isolation is in effect', () => {
  const realMessagingDir = path.join(STATE_ROOT, 'data', 'messaging');
  const realStoreFile = path.join(realMessagingDir, 'messages.jsonl');

  it('the messaging store resolves into a temp dir, not the machine-wide one', () => {
    const dir = getRuntimeConfig().messaging.dir;

    expect(path.resolve(dir).startsWith(path.resolve(os.tmpdir()))).toBe(true);

    // FALSIFICATION: if the isolated path and the real path were the same, the
    // assertion above could pass while still pointing at user data (tmpdir and
    // STATE_ROOT are distinct on every supported platform, but assert it rather
    // than assume it).
    expect(path.resolve(dir)).not.toBe(path.resolve(realMessagingDir));
  });

  it('a real send lands in the isolated store and leaves the machine-wide one untouched', async () => {
    const dir = getRuntimeConfig().messaging.dir;
    const body = `isolation-guard-${Date.now()}`;

    // Byte-size snapshot of the operator's real store, if it exists at all.
    const realSizeBefore = fs.existsSync(realStoreFile)
      ? fs.statSync(realStoreFile).size
      : null;

    const send = getHandler('messaging_send');
    expect(send).toBeDefined();
    await send!({ channel: 'isolation-guard', sender: 'guard', recipients: ['*'], body });

    // The write must be observable in the isolated store...
    const isolatedFile = path.join(dir, 'messages.jsonl');
    expect(fs.existsSync(isolatedFile)).toBe(true);
    expect(fs.readFileSync(isolatedFile, 'utf8')).toContain(body);

    // ...and must not have touched the real one.
    const realSizeAfter = fs.existsSync(realStoreFile)
      ? fs.statSync(realStoreFile).size
      : null;
    expect(realSizeAfter).toBe(realSizeBefore);

    if (realSizeAfter !== null) {
      expect(fs.readFileSync(realStoreFile, 'utf8')).not.toContain(body);
    }
  });

  it('the instruction catalog resolves into a temp dir, so bootstrap state cannot leak', () => {
    // bootstrapGating writes bootstrap.confirmed.json into getInstructionsDir().
    // Measured before this guard existed: the suite rewrote that file inside the
    // operator's live catalog on every run.
    const dir = getRuntimeConfig().index.baseDir;
    expect(path.resolve(dir).startsWith(path.resolve(os.tmpdir()))).toBe(true);
  });
});
