/**
 * index_dispatch `action` enum parity: Zod schema ↔ published JSON schema ↔
 * dispatcher.
 *
 * The Zod enum in toolRegistry.zod.ts is hand-maintained beside the JSON
 * schema in toolRegistry.ts. When `patch` (#486) and the archive lifecycle
 * actions (spec 006 Phase D) were added to the JSON schema and the
 * dispatcher, the Zod copy was missed, so `validateParams('index_dispatch',
 * …)` in zod mode (the default) rejected six actions the dispatcher handles.
 *
 * Reach: today no transport hits this — `index_dispatch` is in
 * SELF_VALIDATING_TOOLS, so `guardToolInvocation` skips `validateParams` for
 * it. These rows keep the three lists from drifting apart again, so the Zod
 * schema is correct if that opt-out is ever narrowed.
 *
 * Constitution: Q-7 (schema-contract tests for dispatcher additions).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { ErrorObject } from 'ajv';
import type { ZodTypeAny } from 'zod';

type ValidateResult = { ok: true } | { ok: false; errors: ErrorObject[] };
type Metrics = { zodSuccess: number; zodFailure: number; ajvSuccess: number; ajvFailure: number; mode: string };

let validateParams: (method: string, params: unknown) => ValidateResult;
let clearValidationCache: () => void;
let getValidationMetrics: () => Metrics;
let reloadRuntimeConfig: () => unknown;
let getZodSchema: (toolName: string) => ZodTypeAny | undefined;
let getToolRegistry: (filter?: { tier?: string }) => Array<{ name: string; inputSchema: unknown }>;
let getHandler: (name: string) => ((params: unknown) => unknown) | undefined;

const PRIOR_MODE = process.env.INDEX_SERVER_VALIDATION_MODE;

// The six actions the Zod enum omitted, each with the params its handler takes.
const PREVIOUSLY_REJECTED: Array<[string, Record<string, unknown>]> = [
  ['patch', { action: 'patch', id: 'some-id', op: 'append', text: ' more' }],
  ['archive', { action: 'archive', ids: ['some-id'], reason: 'manual' }],
  ['restore', { action: 'restore', ids: ['some-id'], restoreMode: 'reject' }],
  ['listArchived', { action: 'listArchived', limit: 10 }],
  ['getArchived', { action: 'getArchived', id: 'some-id' }],
  ['purgeArchive', { action: 'purgeArchive', ids: ['some-id'], dryRun: true }],
];

function zodActionEnum(): string[] {
  const schema = getZodSchema('index_dispatch') as unknown as { shape: { action: { options: string[] } } };
  return [...schema.shape.action.options];
}

function publishedActionEnum(): string[] {
  const entry = getToolRegistry({ tier: 'admin' }).find(t => t.name === 'index_dispatch');
  const schema = entry?.inputSchema as { properties: { action: { enum: string[] } } };
  return [...schema.properties.action.enum];
}

async function dispatcherActions(): Promise<string[]> {
  const handler = getHandler('index_dispatch');
  if (!handler) throw new Error('index_dispatch handler is not registered');
  const caps = await Promise.resolve(handler({ action: 'capabilities' })) as { supportedActions: string[] };
  return [...caps.supportedActions];
}

const sorted = (xs: string[]) => [...xs].sort();

describe('index_dispatch action enum: Zod ↔ JSON schema ↔ dispatcher', () => {
  beforeAll(async () => {
    // @ts-expect-error dynamic side-effect import — registers every handler
    await import('../../services/toolHandlers');
    ({ validateParams, clearValidationCache, getValidationMetrics } = await import('../../services/validationService.js'));
    ({ reloadRuntimeConfig } = await import('../../config/runtimeConfig.js'));
    ({ getZodSchema } = await import('../../services/toolRegistry.zod.js'));
    ({ getToolRegistry } = await import('../../services/toolRegistry.js') as unknown as { getToolRegistry: typeof getToolRegistry });
    ({ getHandler } = await import('../../server/registry.js') as unknown as { getHandler: typeof getHandler });
    process.env.INDEX_SERVER_VALIDATION_MODE = 'zod';
    reloadRuntimeConfig();
    clearValidationCache();
  });

  afterAll(() => {
    if (PRIOR_MODE === undefined) delete process.env.INDEX_SERVER_VALIDATION_MODE;
    else process.env.INDEX_SERVER_VALIDATION_MODE = PRIOR_MODE;
    reloadRuntimeConfig();
    clearValidationCache();
  });

  it('the Zod enum, the published JSON-schema enum and the dispatcher actions are the same set', async () => {
    const zod = sorted(zodActionEnum());
    const published = sorted(publishedActionEnum());
    const dispatched = sorted(await dispatcherActions());
    // Each list on its own is duplicate-free, so set equality is array equality.
    expect(new Set(zod).size).toBe(zod.length);
    expect(published).toEqual(dispatched);
    expect(zod).toEqual(published);
  });

  it.each(PREVIOUSLY_REJECTED)('zod-mode validation accepts action %s', (_action, params) => {
    const before = getValidationMetrics().zodSuccess;
    const res = validateParams('index_dispatch', params);
    expect(res.ok ? [] : res.errors.map(e => `${e.instancePath}: ${e.message}`)).toEqual([]);
    // The Zod arm made the decision, not the Ajv fallback.
    expect(getValidationMetrics().zodSuccess).toBe(before + 1);
  });

  it('zod-mode validation still rejects an action no list declares', () => {
    const res = validateParams('index_dispatch', { action: 'notAnAction' });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.errors.map(e => e.instancePath)).toContain('/action');
  });
});
