/**
 * #687: tools/list budget for the default (core) tier.
 *
 * Before this change the default tools/list payload measured 50,894 chars, and
 * 70% of it was two copies of the same 78-property `fields` schema (one on
 * index_dispatch, one on index_search). The approved design
 * (specs/internal/design_687_tools_list_budget.md) removes the index_dispatch copy,
 * publishes index_search.fields in compact form, cuts the index_dispatch param
 * descriptions to a curated set, shortens two tool descriptions, and moves the
 * removed detail to index_dispatch action="capabilities".
 *
 * The payload is measured the way a client sees it: name + description +
 * inputSchema per tool, JSON-stringified. The design (§1) measured this
 * in-process projection equal to the stdio tools/list payload at every tier.
 *
 * Falsification: re-adding the full `fields` schema to index_dispatch pushes the
 * payload over budget (the last test builds that payload and asserts it fails).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { getToolRegistry, resolveActiveTier, CURATED_DISPATCH_PARAM_DOCS } from '../../services/toolRegistry';
import { toToolsListPayload } from '../../services/toolSchemaBudget';
import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import { buildInstructionSearchFieldsSchema } from '../../schemas/instructionSchema';
import { getHandler } from '../../server/registry';
import { validateParams, clearValidationCache } from '../../services/validationService';

/** Budget for the default tier, in chars of the client-visible tools payload. */
const CORE_BUDGET_CHARS = 12_000;

type Json = Record<string, unknown>;

/**
 * What tools/list serves by default: the shared wire projection over the
 * unfiltered registry, which resolves the tier from flags (design §7).
 */
function corePayload(): Json[] {
  return toToolsListPayload(getToolRegistry()) as unknown as Json[];
}

const TIER_FLAG_ENV = ['INDEX_SERVER_FLAG_TOOLS_EXTENDED', 'INDEX_SERVER_FLAG_TOOLS_ADMIN'];
const savedTierEnv: Record<string, string | undefined> = {};

function tool(payload: Json[], name: string): Json {
  const t = payload.find(x => x.name === name);
  if (!t) throw new Error(`${name} missing from the core tier`);
  return t;
}

function props(t: Json): Record<string, Json> {
  return (t.inputSchema as { properties: Record<string, Json> }).properties;
}

function countKey(value: unknown, key: string): number {
  if (!value || typeof value !== 'object') return 0;
  let n = 0;
  for (const [k, v] of Object.entries(value as Json)) {
    if (k === key) n++;
    n += countKey(v, key);
  }
  return n;
}

describe('#687 tools/list budget (core tier)', () => {
  beforeAll(async () => {
    for (const k of TIER_FLAG_ENV) { savedTierEnv[k] = process.env[k]; delete process.env[k]; }
    reloadRuntimeConfig();
    await import('../../services/instructions.dispatcher.js');
  });

  afterAll(() => {
    for (const k of TIER_FLAG_ENV) { if (savedTierEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedTierEnv[k]; }
    reloadRuntimeConfig();
  });

  it('the default tier tools/list serves is core', () => {
    expect(resolveActiveTier()).toBe('core');
  });

  it(`default tools/list payload is at most ${CORE_BUDGET_CHARS} chars`, () => {
    const chars = JSON.stringify(corePayload()).length;
    expect(chars, `core tools/list payload is ${chars} chars`).toBeLessThanOrEqual(CORE_BUDGET_CHARS);
  });

  it('index_dispatch no longer publishes its own copy of `fields`', () => {
    expect(props(tool(corePayload(), 'index_dispatch')).fields).toBeUndefined();
  });

  it('index_search.fields is compact: no per-field schemas, no propertyNames, and its description names every accepted key', () => {
    const fields = props(tool(corePayload(), 'index_search')).fields;
    expect(fields).toBeDefined();
    expect(fields.type).toBe('object');
    expect(fields.minProperties).toBe(1);
    expect(fields.properties).toBeUndefined();
    // propertyNames is dropped or rejected by several function-calling
    // converters (Gemini, Codex, VS Code gpt-4*); see the #687 discussion.
    expect(countKey(corePayload(), 'propertyNames')).toBe(0);
    const description = String(fields.description);
    const keys = Object.keys((buildInstructionSearchFieldsSchema() as { properties: Json }).properties);
    expect(keys.length).toBeGreaterThan(70);
    const listed = description.match(/Keys: ([^.]+)\./)?.[1].split(', ') ?? [];
    expect(listed.sort()).toEqual([...keys].sort());
  });

  it('every curated index_dispatch param keeps exactly its curated one-sentence description', () => {
    const p = props(tool(corePayload(), 'index_dispatch'));
    // 18: Epic #668 S7 (D5a) curates `reason`, whose enum left index_dispatch.
    expect(Object.keys(CURATED_DISPATCH_PARAM_DOCS).length).toBe(18);
    for (const [name, text] of Object.entries(CURATED_DISPATCH_PARAM_DOCS)) {
      expect(text.length, `${name} description must be <= 80 chars`).toBeLessThanOrEqual(80);
      expect(text.endsWith('.'), `${name} description must be one full sentence`).toBe(true);
      expect(p[name]?.description, `curated description missing on ${name}`).toBe(text);
    }
  });

  it('non-curated index_dispatch param descriptions are stripped (nested ones too) but types, enums and constraints stay', () => {
    const p = props(tool(corePayload(), 'index_dispatch'));
    for (const [name, schema] of Object.entries(p)) {
      if (name in CURATED_DISPATCH_PARAM_DOCS) continue;
      expect(countKey(schema, 'description'), `${name} still carries a description`).toBe(0);
    }
    expect((p.action as Json).enum).toEqual(expect.arrayContaining(['get', 'search', 'remove', 'capabilities']));
    expect(typeof (p.body as Json).maxLength).toBe('number');
    expect(typeof ((p.entry as Json).properties as Record<string, Json>).body.maxLength).toBe('number');
    const dispatchSchema = tool(corePayload(), 'index_dispatch').inputSchema as Json;
    expect(dispatchSchema.required).toEqual(['action']);
    expect(dispatchSchema.not).toEqual({ required: ['includeArchived', 'onlyArchived'] });
  });

  it('index_dispatch and index_search descriptions are short and point at capabilities', () => {
    const payload = corePayload();
    const dispatch = String(tool(payload, 'index_dispatch').description);
    const search = String(tool(payload, 'index_search').description);
    expect(dispatch.length).toBeLessThanOrEqual(200);
    expect(dispatch).toContain('action="capabilities"');
    expect(search.length).toBeLessThanOrEqual(260);
    // The default-mode rule moved off the tool description; the mode param keeps it.
    expect(String(props(tool(payload, 'index_search')).mode.description)).toContain('INDEX_SERVER_SEMANTIC_ENABLED');
  });

  it('capabilities returns the full fields schema and the moved param descriptions', async () => {
    const dispatch = getHandler('index_dispatch');
    if (!dispatch) throw new Error('index_dispatch not registered');
    const r = await dispatch({ action: 'capabilities' }) as Json;
    expect(r.supportedActions).toEqual(expect.arrayContaining(['search', 'capabilities']));
    expect(r.searchFields).toEqual(buildInstructionSearchFieldsSchema());
    const actionParams = r.actionParams as Record<string, string>;
    expect(actionParams.q).toMatch(/Split into words .* and ranked like index_search keyword mode/);
    expect(actionParams.includeBody).toMatch(/body-light/);
    expect(actionParams['entry.body']).toMatch(/INDEX_SERVER_BODY_WARN_LENGTH/);
    // Curated params keep their full original text here, not the short form.
    expect(actionParams.purge).not.toBe(CURATED_DISPATCH_PARAM_DOCS.purge);
    expect(actionParams.purge).toMatch(/purge/);
  });

  it('the compact index_search.fields still validates: valid predicates pass, a non-object fails (zod and ajv modes)', () => {
    const prior = process.env.INDEX_SERVER_VALIDATION_MODE;
    try {
      for (const mode of ['zod', 'ajv']) {
        process.env.INDEX_SERVER_VALIDATION_MODE = mode;
        clearValidationCache();
        expect(validateParams('index_search', { keywords: ['x'], fields: { contentType: 'instruction' } }).ok, `${mode}: valid`).toBe(true);
        expect(validateParams('index_search', { keywords: ['x'], fields: { audience: ['all', 'group'] } }).ok, `${mode}: OR array`).toBe(true);
        expect(validateParams('index_search', { keywords: ['x'], fields: {} }).ok, `${mode}: empty`).toBe(false);
        expect(validateParams('index_search', { keywords: ['x'], fields: 'contentType=instruction' }).ok, `${mode}: string`).toBe(false);
      }
    } finally {
      if (prior === undefined) delete process.env.INDEX_SERVER_VALIDATION_MODE; else process.env.INDEX_SERVER_VALIDATION_MODE = prior;
      clearValidationCache();
    }
  });

  it('falsification: putting the full fields schema back on index_dispatch breaks the budget', () => {
    const payload = corePayload();
    props(tool(payload, 'index_dispatch')).fields = buildInstructionSearchFieldsSchema() as Json;
    expect(JSON.stringify(payload).length).toBeGreaterThan(CORE_BUDGET_CHARS);
  });

  // Epic #668 S6 (design §9): the four revision read actions are published in
  // the index_dispatch action enum, as actions and not tools, and the core
  // payload still fits. Main measured 11,372 chars before S6 (628 of headroom).
  it('S6 #668: the revision read actions are in the published action enum, within the core budget', () => {
    const payload = corePayload();
    const actions = (props(tool(payload, 'index_dispatch')).action as Json).enum as string[];
    expect(actions).toEqual(expect.arrayContaining(['listRevisions', 'getRevision', 'diffRevisions', 'revisionStatus']));
    const chars = JSON.stringify(payload).length;
    expect(chars, `core tools/list payload is ${chars} chars`).toBeLessThanOrEqual(CORE_BUDGET_CHARS);
  });

  // Ratchets, not budgets (design §7): measured after #687 on main bbd38b7 with
  // scripts/diagnostics/measure-tools-list.mjs (extended 42,491, admin 52,901),
  // plus 5%. They catch growth without inventing a target.
  // admin +56 (#679): the usage_hotset legacy retrievedCount label required by
  // the #679 ruling (R1-5). Main measured 55,537 against 55,546, 9 chars of
  // headroom; the label adds exactly 56 (measured 55,593).
  // admin ratchet 55,602 -> 55,631 (#867): index_dispatch gains the actions "bootstrapRequest" and
  // "bootstrapConfirm" (+38 chars on the enum) so a default-tier agent can
  // answer bootstrap_confirmation_required; main measured 55,593 before and
  // 55,631 after. Extended stays within its ratchet.
  // admin ratchet 55,631 -> 55,868 (#867, zod/JSON parity): the published
  // schemas now state limits the Zod validators already enforced (minLength 1
  // on ids, titles, descriptions, tokens and repoPath; governanceUpdate priority
  // 1-100 as an integer). Measured +237 exactly; core grows 56 to 11,674.
  it.each([
    ['extended', 44_615],
    ['admin', 55_868],
  ] as const)('opt-in %s tier payload stays within its ratchet (%i chars)', (tier, ratchet) => {
    const chars = JSON.stringify(toToolsListPayload(getToolRegistry({ tier }))).length;
    expect(chars, `${tier} tools/list payload is ${chars} chars`).toBeLessThanOrEqual(ratchet);
  });
});
