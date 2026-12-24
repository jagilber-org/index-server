/**
 * #733: a non-object `fields` value gets the same actionable refusal from
 * index_dispatch action=search as from index_search.
 *
 * index_dispatch is self-validating (SELF_VALIDATING_TOOLS), so the transport
 * guard never checks `fields` for it. The search handler then spread
 * `params.fields` before validating it: the string "contentType=instruction"
 * became { 0:'c', 1:'o', … } and was refused as "Unknown fields predicate: 0";
 * a number or `true` spread to {} ("at least one predicate"); `null` and `0`
 * were dropped as falsy and the search ran unfiltered. index_search refused
 * all of them at the guard with a schema message ("Expected object, received
 * string" under zod, "must be object" under ajv).
 *
 * Rows:
 *  1. every non-object value through the real index_dispatch handler is
 *     refused with -32602 and the actionable sentence;
 *  2. parity: under both validator modes, the actionable text index_search's
 *     guard returns is identical to index_dispatch's. Each tool keeps its own
 *     framing ("Invalid params: /fields: " vs "Search failed: "), the same
 *     split every other `fields` refusal already has.
 *
 * The sentence is spelled out here rather than imported, so these rows state
 * the contract and stay red until the server says it.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const SENTENCE = 'fields must be an object of predicates, e.g. { "contentType": "instruction" }';

const NON_OBJECT: Array<[string, unknown]> = [
  ['string', 'contentType=instruction'],
  ['number', 5],
  ['zero', 0],
  ['boolean', true],
  ['array of strings', ['contentType']],
  ['empty array', []],
  ['null', null],
];

type Handler = (params: unknown) => unknown;
type GuardResult = { ok: true } | { ok: false; error: { code: number; message: string; data: { message: string } } };

let getHandler: (name: string) => Handler | undefined;
let guardToolInvocation: (name: string, args: Record<string, unknown>, opts: { lookup: (n: string) => Handler | undefined }) => GuardResult;
let clearValidationCache: () => void;
let reloadRuntimeConfig: () => unknown;

const ENV_KEYS = ['INDEX_SERVER_STATE_ROOT', 'INDEX_SERVER_DIR', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_VALIDATION_MODE'] as const;
const priorEnv: Record<string, string | undefined> = {};
let root = '';

async function dispatchRefusal(fields: unknown): Promise<{ code: number; message: string }> {
  const handler = getHandler('index_dispatch');
  if (!handler) throw new Error('index_dispatch handler is not registered');
  try {
    await Promise.resolve(handler({ action: 'search', keywords: ['build'], mode: 'keyword', fields }));
  } catch (e) {
    const err = e as { code?: number; message?: string };
    return { code: err.code ?? NaN, message: String(err.message) };
  }
  throw new Error(`index_dispatch accepted fields=${JSON.stringify(fields)} and ran the search`);
}

function setMode(mode: 'zod' | 'ajv'): void {
  process.env.INDEX_SERVER_VALIDATION_MODE = mode;
  reloadRuntimeConfig();
  clearValidationCache();
}

beforeAll(async () => {
  for (const k of ENV_KEYS) priorEnv[k] = process.env[k];
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'idx-733-'));
  fs.mkdirSync(path.join(root, 'instructions'), { recursive: true });
  process.env.INDEX_SERVER_STATE_ROOT = path.join(root, 'state');
  process.env.INDEX_SERVER_DIR = path.join(root, 'instructions');
  process.env.INDEX_SERVER_STORAGE_BACKEND = 'json';
  // @ts-expect-error dynamic side-effect import — registers every handler
  await import('../../services/toolHandlers');
  ({ getHandler } = await import('../../server/registry.js') as unknown as { getHandler: typeof getHandler });
  ({ guardToolInvocation } = await import('../../server/toolInvocationGuard.js') as unknown as { guardToolInvocation: typeof guardToolInvocation });
  ({ clearValidationCache } = await import('../../services/validationService.js'));
  ({ reloadRuntimeConfig } = await import('../../config/runtimeConfig.js'));
  setMode('zod');
});

afterAll(() => {
  for (const k of ENV_KEYS) {
    if (priorEnv[k] === undefined) delete process.env[k];
    else process.env[k] = priorEnv[k];
  }
  reloadRuntimeConfig();
  clearValidationCache();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('#733 row 1: index_dispatch search refuses a non-object fields value with the actionable sentence', () => {
  it.each(NON_OBJECT)('fields as %s', async (_label, fields) => {
    const r = await dispatchRefusal(fields);
    expect(r.code).toBe(-32602);
    expect(r.message, 'the value was spread into an object before it was validated').not.toMatch(/Unknown fields predicate/);
    expect(r.message).toBe(`Search failed: ${SENTENCE}`);
  });
});

describe('#733 row 2: index_search and index_dispatch give the same actionable text', () => {
  for (const mode of ['zod', 'ajv'] as const) {
    it.each(NON_OBJECT)(`${mode}: fields as %s`, async (_label, fields) => {
      setMode(mode);
      try {
        const guarded = guardToolInvocation('index_search', { keywords: ['build'], mode: 'keyword', fields }, { lookup: getHandler });
        expect(guarded.ok, 'index_search guard accepted a non-object fields value').toBe(false);
        if (guarded.ok) return;
        expect(guarded.error.code).toBe(-32602);
        const searchText = guarded.error.data.message.replace(/^\/fields: /, '');
        const dispatchText = (await dispatchRefusal(fields)).message.replace(/^Search failed: /, '');
        expect(searchText).toBe(dispatchText);
        expect(searchText).toBe(SENTENCE);
      } finally {
        setMode('zod');
      }
    });
  }
});
