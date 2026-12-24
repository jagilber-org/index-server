/**
 * #682 / Epic #668 S1 (§14 S1 ABA row, Tank): `index_remove` in EACH mode,
 * then re-add, then two patches, through the real handlers. The re-added id
 * must number past every revision it had before the remove, and a token from
 * before the remove must fail with precondition_failed.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { getHandler } from '../../../server/registry.js';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig.js';
import { forceBootstrapConfirmForTests } from '../../../services/bootstrapGating.js';

const TMP_DIR = path.join(process.cwd(), 'tmp', 'remove-modes-revision-682');

type Rec = Record<string, unknown>;

async function call(tool: string, params: Rec): Promise<Rec> {
  const h = getHandler(tool);
  if (!h) throw new Error(`${tool} handler is not registered`);
  return await h(params) as Rec;
}

const add = (body: string): Promise<Rec> =>
  call('index_add', { entry: { id: 'x', title: 'T:x', body, priority: 50, audience: 'all', requirement: 'optional', categories: ['general'] }, lax: true });

describe('#682 index_remove in each mode, then re-add: never reaches an old number', () => {
  beforeAll(async () => {
    process.env.INDEX_SERVER_MUTATION = '1';
    process.env.INDEX_SERVER_DIR = TMP_DIR;
    reloadRuntimeConfig();
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
    fs.mkdirSync(TMP_DIR, { recursive: true });
    await import('../../../services/handlers.instructions.js');
    await import('../../../services/instructions.dispatcher.js');
    forceBootstrapConfirmForTests('remove-modes-revision-682');
  });
  afterAll(() => { fs.rmSync(TMP_DIR, { recursive: true, force: true }); });
  beforeEach(async () => {
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
    fs.mkdirSync(TMP_DIR, { recursive: true });
    const { invalidate, touchIndexVersion } = await import('../../../services/indexContext.js');
    touchIndexVersion();
    invalidate();
  });

  it.each([
    ['omitted (default purge)', {}],
    ['mode:"purge"', { mode: 'purge' }],
    ['purge:true', { purge: true }],
    ['mode:"archive"', { mode: 'archive' }],
  ])('%s', async (_name, modeParams) => {
    const created = await add('v1');
    expect(created.error, JSON.stringify(created)).toBeUndefined();
    await call('index_patch', { id: 'x', op: 'append', text: ' p1' });
    const p2 = await call('index_patch', { id: 'x', op: 'append', text: ' p2' });
    expect(p2.contentRevision, JSON.stringify(p2)).toBe(3);

    const removed = await call('index_remove', { ids: ['x'], ...modeParams });
    expect(removed.errorCount ?? 0, JSON.stringify(removed)).toBe(0);

    const readded = await add('re-added');
    expect(readded.error, `re-add after remove ${JSON.stringify(modeParams)}: ${JSON.stringify(readded)}`).toBeUndefined();
    expect(readded.contentRevision, 're-add reused a pre-remove number (ABA)').toBeGreaterThan(3);
    const q1 = await call('index_patch', { id: 'x', op: 'append', text: ' q1' });
    const q2 = await call('index_patch', { id: 'x', op: 'append', text: ' q2' });
    expect([q1.contentRevision, q2.contentRevision]).toEqual([(readded.contentRevision as number) + 1, (readded.contentRevision as number) + 2]);

    for (const token of [1, 2, 3]) {
      const stale = await call('index_patch', { id: 'x', op: 'append', text: ' stale', expectedRevision: token });
      expect(stale, `pre-remove token ${token} matched after re-add (ABA)`).toMatchObject({ error: 'precondition_failed', expectedRevision: token });
    }
  });
});
