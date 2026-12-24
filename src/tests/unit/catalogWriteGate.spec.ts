/**
 * #867 D-B1: reference mode and first-write confirmation must hold for EVERY
 * tool that changes the catalog, not only for `index_dispatch`.
 *
 * Measured over stdio on 1.50.0:
 *  - INDEX_SERVER_REFERENCE_MODE=1, `bootstrap status` → referenceMode:true,
 *    yet `index_add` created an entry, `index_import` imported one and
 *    `index_remove` deleted a seed. Only `index_dispatch add` refused.
 *  - On a seed-only catalog `index_dispatch add` refused with
 *    bootstrap_confirmation_required, and `index_add` with the same entry
 *    succeeded (which also cleared the gate for everything after it).
 * README "Security & privacy" promises that fresh installations gate writes
 * until a human confirms. `mutationGatedReason()` was consulted only by the
 * dispatcher, archive purge and groom; the central gate every transport passes
 * through (`assertMutationAllowed`, wired in `registerHandler`) checked only
 * INDEX_SERVER_MUTATION.
 *
 * Every refusal row asserts the FILESYSTEM, not only the envelope, and asserts
 * the specific reason, so a refusal for some other reason cannot pass.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { getHandler } from '../../server/registry';
import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import { invalidate } from '../../services/indexContext';

const saved: Record<string, string | undefined> = {};
const ENV_KEYS = ['INDEX_SERVER_DIR', 'INDEX_SERVER_REFERENCE_MODE', 'INDEX_SERVER_BOOTSTRAP_AUTOCONFIRM', 'INDEX_SERVER_MUTATION'];
const roots: string[] = [];

function freshCatalog(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-gate-'));
  roots.push(root);
  const dir = path.join(root, 'instructions');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function seed(dir: string, id: string) {
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({
    id, title: `Seed ${id}`, body: 'seeded body', version: '1.0.0', priority: 5, audience: 'all',
    requirement: 'optional', categories: ['seed'], sourceHash: 'a'.repeat(64), schemaVersion: '4.0.0',
  }));
}

function useCatalog(dir: string, env: Record<string, string>) {
  process.env.INDEX_SERVER_DIR = dir;
  delete process.env.INDEX_SERVER_REFERENCE_MODE;
  process.env.INDEX_SERVER_BOOTSTRAP_AUTOCONFIRM = '0';
  delete process.env.INDEX_SERVER_MUTATION;
  Object.assign(process.env, env);
  reloadRuntimeConfig();
  invalidate();
}

const entry = (id: string) => ({ id, title: `t ${id}`, body: `body of ${id}`, priority: 50, audience: 'all', requirement: 'optional', categories: ['test'] });

async function call(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const h = getHandler(name);
  if (!h) throw new Error(`${name} not registered`);
  return await h(args) as Record<string, unknown>;
}

function files(dir: string): string[] { return fs.readdirSync(dir).filter(f => f.endsWith('.json') && !f.startsWith('_')).sort(); }

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  // @ts-expect-error side-effect import
  await import('../../services/toolHandlers');
});

afterAll(() => {
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  reloadRuntimeConfig();
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});

describe('reference mode refuses every catalog write', () => {
  let dir: string;
  beforeEach(() => {
    dir = freshCatalog();
    seed(dir, 'existing-entry');
    useCatalog(dir, { INDEX_SERVER_REFERENCE_MODE: '1' });
  });

  const cases: Array<[string, () => Record<string, unknown>]> = [
    ['index_add', () => ({ entry: entry('ref-add'), lax: true })],
    ['index_import', () => ({ entries: [entry('ref-import')] })],
    ['index_remove', () => ({ ids: ['existing-entry'] })],
    ['index_patch', () => ({ id: 'existing-entry', op: 'replace', find: 'seeded', replaceWith: 'changed' })],
    ['index_governanceUpdate', () => ({ id: 'existing-entry', owner: 'someone' })],
    ['index_archive', () => ({ ids: ['existing-entry'] })],
    ['index_groom', () => ({ mode: { removeDeprecated: true } })],
    ['index_normalize', () => ({})],
    ['manifest_refresh', () => ({})],
  ];

  it.each(cases)('%s is refused with reference_mode_read_only and writes nothing', async (tool, args) => {
    const before = files(dir);
    const beforeBody = fs.readFileSync(path.join(dir, 'existing-entry.json'), 'utf8');
    const r = await call(tool, args());
    expect(r.error).toBe('mutation_blocked');
    expect(r.reason).toBe('reference_mode_read_only');
    expect(r.tool).toBe(tool);
    expect(r.doNotRetry).toBe(true);
    expect(String(r.message)).toContain(tool);
    expect(String(r.message)).toMatch(/nothing was written/i);
    expect(files(dir)).toEqual(before);
    expect(fs.readFileSync(path.join(dir, 'existing-entry.json'), 'utf8')).toBe(beforeBody);
    expect(fs.existsSync(path.join(dir, '_manifest.json'))).toBe(false);
  });

  it('index_dispatch add gives the same reason', async () => {
    const r = await call('index_dispatch', { action: 'add', entry: entry('ref-dispatch'), lax: true });
    expect(r.reason).toBe('reference_mode_read_only');
    expect(files(dir)).toEqual(['existing-entry.json']);
  });

  it('reads and non-catalog telemetry still work', async () => {
    const got = await call('index_dispatch', { action: 'get', id: 'existing-entry' });
    expect((got.item as { id?: string } | undefined)?.id ?? got.id).toBe('existing-entry');
    const usage = await call('usage_track', { id: 'existing-entry', action: 'applied' });
    expect(usage.error).toBeUndefined();
  });

  it('bootstrap explains that confirmation cannot lift reference mode', async () => {
    const r = await call('bootstrap', { action: 'status' });
    expect(r.referenceMode).toBe(true);
  });
});

describe('a seed-only catalog needs first-write confirmation on every route', () => {
  let dir: string;
  beforeEach(() => {
    dir = freshCatalog();
    useCatalog(dir, {});
  });

  it.each([
    ['index_add', () => ({ entry: entry('first-add'), lax: true })],
    ['index_import', () => ({ entries: [entry('first-import')] })],
    ['promote_from_repo', () => ({ repoPath: dir, dryRun: false })],
  ] as Array<[string, () => Record<string, unknown>]>)('%s is refused with bootstrap_confirmation_required and writes nothing', async (tool, args) => {
    const r = await call(tool, args());
    expect(r.error).toBe('mutation_blocked');
    expect(r.reason).toBe('bootstrap_confirmation_required');
    expect(r.tool).toBe(tool);
    expect(files(dir)).toEqual([]);
  });

  it('the refusal names the next steps with a tool every client lists', async () => {
    const r = await call('index_add', { entry: entry('first-add'), lax: true });
    const steps = (r.nextSteps as string[]).join('\n');
    expect(steps).toMatch(/index_dispatch/);
    expect(steps).toMatch(/"action":"bootstrapRequest"/);
    expect(steps).toMatch(/"action":"bootstrapConfirm"/);
    expect(steps).toMatch(/retry index_add/i);
    expect(String(r.message)).toMatch(/human/i);
  });

  it('index_add and index_dispatch add refuse for the same reason', async () => {
    const direct = await call('index_add', { entry: entry('same-a'), lax: true });
    const viaDispatch = await call('index_dispatch', { action: 'add', entry: entry('same-b'), lax: true });
    expect(direct.reason).toBe('bootstrap_confirmation_required');
    expect(viaDispatch.reason).toBe('bootstrap_confirmation_required');
    expect(files(dir)).toEqual([]);
  });

  it('usage, feedback and status reads are not gated', async () => {
    expect((await call('bootstrap', { action: 'status' })).requireConfirmation).toBe(true);
    expect((await call('feedback_submit', { type: 'issue', severity: 'low', title: 'x', description: 'y' })).error).toBeUndefined();
  });

  it('request → confirm through index_dispatch unlocks writes, then index_add succeeds', async () => {
    const req = await call('index_dispatch', { action: 'bootstrapRequest', rationale: 'first real entry' });
    expect(typeof req.token).toBe('string');
    const fin = await call('index_dispatch', { action: 'bootstrapConfirm', token: req.token });
    expect((fin.result as { confirmed?: boolean }).confirmed).toBe(true);
    const added = await call('index_add', { entry: entry('after-confirm'), lax: true });
    expect(added.error).toBeUndefined();
    expect(files(dir)).toContain('after-confirm.json');
  });
});

describe('dashboard catalog routes in reference mode', () => {
  type Res = { statusCode: number; body: Record<string, unknown> | undefined; status(c: number): Res; json(b: Record<string, unknown>): Res };
  function fakeRes(): Res {
    const r: Res = { statusCode: 200, body: undefined, status(c) { r.statusCode = c; return r; }, json(b) { r.body = b; return r; } };
    return r;
  }
  async function run(method: string, p: string): Promise<{ nexted: boolean; res: Res }> {
    const { readOnlyMutationGate } = await import('../../dashboard/server/middleware/readOnlyMutationGate.js');
    const res = fakeRes();
    let nexted = false;
    readOnlyMutationGate({ method, path: p, baseUrl: '/api' } as never, res as never, () => { nexted = true; });
    return { nexted, res };
  }

  it.each([
    ['POST', '/instructions'], ['PUT', '/instructions/x'], ['DELETE', '/instructions/x'],
    ['POST', '/instructions/x/archive'], ['POST', '/sqlite/restore'], ['POST', '/admin/maintenance/restore'],
  ])('%s %s is refused with 403 reference_mode_read_only', async (method, p) => {
    useCatalog(freshCatalog(), { INDEX_SERVER_REFERENCE_MODE: '1' });
    const { nexted, res } = await run(method, p);
    expect(nexted).toBe(false);
    expect(res.statusCode).toBe(403);
    expect(res.body?.error).toBe('reference_mode_read_only');
  });

  it('non-catalog dashboard writes and all reads pass in reference mode', async () => {
    useCatalog(freshCatalog(), { INDEX_SERVER_REFERENCE_MODE: '1' });
    expect((await run('GET', '/instructions')).nexted).toBe(true);
    expect((await run('POST', '/admin/sessions')).nexted).toBe(true);
  });

  it('a seed-only catalog does not gate dashboard saves (a person is already deciding)', async () => {
    useCatalog(freshCatalog(), {});
    expect((await run('POST', '/instructions')).nexted).toBe(true);
  });
});
