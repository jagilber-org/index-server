/**
 * Epic #668 S6: the published surface of the four revision read actions
 * (design §9 "Registration and gating", §14 S6; plan S6). Written red first
 * (TS-8); the backend rows are in revisionReadActions.spec.ts.
 *
 *  - capabilities lists them, and documents their new params (an agent learns
 *    the surface from capabilities, not from tools/list: #687);
 *  - they are dispatcher-local reads: no registered tool, not in MUTATION, not in
 *    tools/list (the #687 budget row lives in issue687ToolsListBudget.spec.ts);
 *  - an agent's call validates against the published index_dispatch schema (Q-8);
 *  - docs/tools.md documents each one with the other read operations;
 *  - mutation-set parity (§9): a methodMap action is refused under
 *    INDEX_SERVER_MUTATION=0 exactly when its target is in MUTATION. Green on
 *    main (a guard): S7 adds restoreRevision/pruneRevisions to both sets.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import { getHandler } from '../../../server/registry.js';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig.js';
import { MUTATION, getToolRegistry } from '../../../services/toolRegistry.js';
import { TOOL_TIERS } from '../../../services/protocolEnums.js';
import { toToolsListPayload } from '../../../services/toolSchemaBudget.js';
import { validateParams, clearValidationCache } from '../../../services/validationService.js';
import { invalidate } from '../../../services/indexContext.js';

type Rec = Record<string, unknown>;

const READ_ACTIONS = ['listRevisions', 'getRevision', 'diffRevisions', 'revisionStatus'];
/** Params §9 adds to index_dispatch (bodyOffset, bodyLimit, limit, offset, includeArchived already exist). */
const NEW_PARAMS = ['revision', 'from', 'to', 'maxBodyLines', 'since', 'until'];
/** Dispatcher actions handled before methodMap (instructions.dispatcher.ts). */
const SPECIAL = ['capabilities', 'batch', 'manifestStatus', 'manifestRefresh', 'manifestRepair', 'bootstrapRequest', 'bootstrapConfirm'];
const ENV_KEYS = ['INDEX_SERVER_MUTATION', 'INDEX_SERVER_DIR', 'INDEX_SERVER_AUTO_SEED', 'INDEX_SERVER_VALIDATION_MODE'];
const saved: Record<string, string | undefined> = {};

async function capabilities(): Promise<Rec> {
  const h = getHandler('index_dispatch');
  if (!h) throw new Error('index_dispatch is not registered');
  return await h({ action: 'capabilities' }) as Rec;
}

describe('S6 #668 revision read actions: published surface', () => {
  beforeAll(async () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    process.env.INDEX_SERVER_AUTO_SEED = '0';
    await import('../../../services/handlers.instructions.js');
    await import('../../../services/instructions.dispatcher.js');
  });

  afterAll(() => {
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    clearValidationCache();
    reloadRuntimeConfig();
    invalidate();
  });

  it('capabilities lists the four actions and documents their new params', async () => {
    const caps = await capabilities();
    expect(caps.supportedActions).toEqual(expect.arrayContaining(READ_ACTIONS));
    const docs = caps.actionParams as Record<string, string>;
    for (const p of NEW_PARAMS) expect(docs[p], `capabilities.actionParams.${p}`).toEqual(expect.any(String));
  });

  it('they are dispatcher-local reads: no registered tool, not in MUTATION, not in tools/list (§9)', async () => {
    expect((await capabilities()).supportedActions, 'precondition: the actions exist').toEqual(expect.arrayContaining(READ_ACTIONS));
    for (const a of READ_ACTIONS) {
      expect(getHandler(`index_${a}`), `index_${a} is registered as a tool`).toBeUndefined();
      expect(MUTATION.has(`index_${a}`)).toBe(false);
    }
    // An exact per-tier allowlist (Morpheus on #811): the read actions are never tools, any other revision
    // tool in any tier is caught, and S7's two mutation tools are admin-only (§9).
    const allowed: Record<string, string[]> = { core: [], extended: [], admin: ['index_pruneRevisions', 'index_restoreRevision'] };
    expect([...TOOL_TIERS].sort(), 'precondition: the allowlist names every tier').toEqual(Object.keys(allowed).sort());
    for (const tier of TOOL_TIERS) {
      const names = (toToolsListPayload(getToolRegistry({ tier })) as unknown as Rec[]).map(t => String(t.name));
      expect(names.filter(n => /revision/i.test(n)).sort(), `${tier} tools/list`).toEqual(allowed[tier]);
    }
  });

  it('an agent call validates against the published index_dispatch schema (Q-8; zod and ajv)', () => {
    const calls: Rec[] = [
      { action: 'listRevisions', id: 'some-id', limit: 20, offset: 0, since: '2026-01-01T00:00:00.000Z', until: '2026-12-31T00:00:00.000Z', includeArchived: true },
      { action: 'getRevision', id: 'some-id', revision: 2, bodyOffset: 0, bodyLimit: 100 },
      { action: 'diffRevisions', id: 'some-id', from: 1, to: 'current', maxBodyLines: 50 },
      { action: 'diffRevisions', id: 'some-id', from: 1, to: 3 },
      { action: 'revisionStatus' },
      { action: 'revisionStatus', id: 'some-id' },
    ];
    try {
      for (const mode of ['zod', 'ajv']) {
        process.env.INDEX_SERVER_VALIDATION_MODE = mode;
        // validationService reads the mode from runtime config, not the env: without the reload both passes run zod.
        reloadRuntimeConfig();
        clearValidationCache();
        for (const c of calls) {
          const v = validateParams('index_dispatch', c);
          expect(v.ok, `${mode}: ${JSON.stringify(c)} -> ${JSON.stringify(v)}`).toBe(true);
        }
      }
    } finally {
      if (saved.INDEX_SERVER_VALIDATION_MODE === undefined) delete process.env.INDEX_SERVER_VALIDATION_MODE;
      else process.env.INDEX_SERVER_VALIDATION_MODE = saved.INDEX_SERVER_VALIDATION_MODE;
      reloadRuntimeConfig();
      clearValidationCache();
    }
  });

  it('docs/tools.md documents each action among the read operations', () => {
    const md = fs.readFileSync(path.join(process.cwd(), 'docs', 'tools.md'), 'utf8');
    const start = md.indexOf('### 📖 Read Operations');
    const end = md.indexOf('\n### ', start + 1);
    expect(start, 'the Read Operations section exists').toBeGreaterThan(-1);
    const reads = md.slice(start, end);
    for (const a of READ_ACTIONS) expect(reads, `#### \`${a}\` heading`).toMatch(new RegExp(`^#### \`${a}\``, 'm'));
  });

  it('mutation-set parity: a methodMap action is refused under MUTATION=0 exactly when its target is in MUTATION (§9)', async () => {
    const { instructionActions } = await import('../../../services/handlers/instructions.query.js');
    const sandbox = fs.mkdtempSync(path.join(process.cwd(), 'tmp', 's6-parity-'));
    process.env.INDEX_SERVER_DIR = sandbox;
    process.env.INDEX_SERVER_MUTATION = '0';
    reloadRuntimeConfig();
    invalidate();
    try {
      const actions = ((await capabilities()).supportedActions as string[])
        .filter(a => !Object.prototype.hasOwnProperty.call(instructionActions, a) && !SPECIAL.includes(a));
      expect(actions.length, 'methodMap actions found').toBeGreaterThan(10);
      const dispatch = getHandler('index_dispatch')!;
      const mismatched: string[] = [];
      for (const action of actions) {
        // Every methodMap target is index_<action>; a new one that breaks the rule fails here, not silently.
        expect(getHandler(`index_${action}`), `methodMap target for ${action}`).toBeDefined();
        let refused = false;
        try {
          const r = await dispatch({ action }) as Rec;
          refused = r?.error === 'mutation_blocked' && r?.reason === 'mutation_disabled';
        } catch { /* a read handler refusing empty params is still "not refused" */ }
        if (refused !== MUTATION.has(`index_${action}`)) mismatched.push(`${action}: refused=${refused}, in MUTATION=${MUTATION.has(`index_${action}`)}`);
      }
      expect(mismatched).toEqual([]);
    } finally {
      process.env.INDEX_SERVER_MUTATION = '1';
      reloadRuntimeConfig();
      invalidate();
      try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ }
    }
  });
});
