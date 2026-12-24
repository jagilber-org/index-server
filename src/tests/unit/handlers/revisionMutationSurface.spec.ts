/**
 * Epic #668 S7: the published surface of the two revision mutation actions
 * (design §9 "Registration and gating", §11.6, §14 S7; Morpheus's S6/S8
 * rulings on #805/#806). Written red first (TS-8); the backend rows are in
 * revisionRestorePurge.spec.ts.
 *
 *  - index_dispatch gains ONLY the two action names, restoreRevision and
 *    pruneRevisions, in both the JSON and the zod enum. No new index_dispatch
 *    property: core tools/list was 11,698 / 12,000 chars before S7, and the
 *    params are documented on the admin-tier tool schemas instead;
 *  - the core payload stays within 12,000 with the two names;
 *  - index_restoreRevision and index_pruneRevisions are admin-tier handlers with
 *    INPUT_SCHEMAS (every param described) and zod schemas, in MUTATION, visible
 *    only in the admin tier's tools/list;
 *  - an agent's call validates against the published index_dispatch schema in
 *    zod and ajv modes (Q-8), including restoreRevision's free-text `reason`;
 *  - no purge description or audit-action doc makes a §11.6 prohibited claim.
 *
 * Mutation-set parity (refused under MUTATION=0 exactly when in MUTATION) is
 * revisionReadSurface.spec.ts's row; it covers the two new methodMap actions
 * without change.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import { getHandler } from '../../../server/registry.js';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig.js';
import { MUTATION, getToolRegistry } from '../../../services/toolRegistry.js';
import { getZodSchema } from '../../../services/toolRegistry.zod.js';
import { toToolsListPayload } from '../../../services/toolSchemaBudget.js';
import { validateParams, clearValidationCache } from '../../../services/validationService.js';
import { AUDIT_ACTIONS } from '../../../services/auditActions.js';
import { ARCHIVE_REASONS } from '../../../models/instruction.js';
import type { ToolTier } from '../../../services/protocolEnums.js';

type Json = Record<string, unknown>;

const NEW_ACTIONS = ['restoreRevision', 'pruneRevisions'];
const TOOLS = ['index_restoreRevision', 'index_pruneRevisions'];
/** The index_dispatch action enum after S6 (#806), before S7. */
const S6_ACTIONS = [
  'list', 'listScoped', 'get', 'getEnhanced', 'search', 'query', 'categories', 'diff', 'export',
  'add', 'import', 'patch', 'remove', 'reload', 'groom', 'repair', 'enrich',
  'governanceHash', 'governanceUpdate', 'health', 'inspect', 'dir', 'capabilities', 'batch',
  'manifestStatus', 'manifestRefresh', 'manifestRepair',
  // Added after S7 (#867); not part of the S7 delta this file pins.
  'bootstrapRequest', 'bootstrapConfirm',
  'archive', 'restore', 'listArchived', 'getArchived', 'purgeArchive',
  'listRevisions', 'getRevision', 'diffRevisions', 'revisionStatus',
];
/** §9 params of the two actions that index_dispatch must NOT declare (ruling on #805/#806). */
const S7_ONLY_PARAMS = ['expectedCurrentHash', 'keepLatest', 'purgeAll', 'confirm', 'backupHistory', 'before'];
const CORE_BUDGET_CHARS = 12_000;
/** §11.6: claims no purge text may make. */
const PROHIBITED = /secure[\s-]?delet|permanent|irrecoverable|erased from disk|tamper-proof|audit-grade/i;
const TIER_FLAG_ENV = ['INDEX_SERVER_FLAG_TOOLS_EXTENDED', 'INDEX_SERVER_FLAG_TOOLS_ADMIN', 'INDEX_SERVER_VALIDATION_MODE'];
const saved: Record<string, string | undefined> = {};

function payload(tier?: ToolTier): Json[] {
  return toToolsListPayload(getToolRegistry(tier ? { tier } : undefined)) as unknown as Json[];
}

function tool(p: Json[], name: string): Json {
  const t = p.find(x => x.name === name);
  if (!t) throw new Error(`${name} missing from the payload`);
  return t;
}

/** A tool's published inputSchema, from the admin tier (every tool is visible there). */
function inputSchema(name: string): Json | undefined {
  return getToolRegistry({ tier: 'admin' }).find(t => t.name === name)?.inputSchema as Json | undefined;
}

function dispatchEnum(): string[] {
  return ((inputSchema('index_dispatch')!.properties as Record<string, Json>).action.enum as string[]);
}

/** Every `description` string in a schema, nested ones included. */
function descriptions(value: unknown, out: string[] = []): string[] {
  if (!value || typeof value !== 'object') return out;
  for (const [k, v] of Object.entries(value as Json)) {
    if (k === 'description' && typeof v === 'string') out.push(v);
    else descriptions(v, out);
  }
  return out;
}

function inBothModes(fn: (mode: string) => void): void {
  try {
    for (const mode of ['zod', 'ajv']) {
      process.env.INDEX_SERVER_VALIDATION_MODE = mode;
      // validationService reads the mode from runtime config, not the env.
      reloadRuntimeConfig();
      clearValidationCache();
      fn(mode);
    }
  } finally {
    if (saved.INDEX_SERVER_VALIDATION_MODE === undefined) delete process.env.INDEX_SERVER_VALIDATION_MODE;
    else process.env.INDEX_SERVER_VALIDATION_MODE = saved.INDEX_SERVER_VALIDATION_MODE;
    reloadRuntimeConfig();
    clearValidationCache();
  }
}

describe('S7 #668 revision mutation actions: published surface', () => {
  beforeAll(async () => {
    for (const k of TIER_FLAG_ENV) { saved[k] = process.env[k]; }
    delete process.env.INDEX_SERVER_FLAG_TOOLS_EXTENDED;
    delete process.env.INDEX_SERVER_FLAG_TOOLS_ADMIN;
    reloadRuntimeConfig();
    await import('../../../services/handlers.instructions.js');
    await import('../../../services/instructions.dispatcher.js');
  });

  afterAll(() => {
    for (const k of TIER_FLAG_ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    clearValidationCache();
    reloadRuntimeConfig();
  });

  it('index_dispatch gains exactly the two action names, in the JSON enum and the zod enum', () => {
    expect(dispatchEnum().filter(a => !S6_ACTIONS.includes(a)).sort()).toEqual([...NEW_ACTIONS].sort());
    const zod = getZodSchema('index_dispatch');
    expect(zod, 'index_dispatch has a zod schema').toBeDefined();
    for (const action of NEW_ACTIONS) {
      expect(zod!.safeParse({ action }).success, `zod enum accepts ${action}`).toBe(true);
    }
  });

  it('index_dispatch declares none of the S7-only params (they live on the admin-tier schemas)', () => {
    const props = (tool(payload(), 'index_dispatch').inputSchema as { properties: Json }).properties;
    expect(dispatchEnum(), 'precondition: the names are in the enum').toEqual(expect.arrayContaining(NEW_ACTIONS));
    expect(S7_ONLY_PARAMS.filter(p => p in props)).toEqual([]);
  });

  it(`the core tools/list payload stays within ${CORE_BUDGET_CHARS} chars with the two names (11,698 before S7)`, () => {
    const p = payload();
    const actions = ((tool(p, 'index_dispatch').inputSchema as { properties: Record<string, Json> }).properties.action.enum as string[]);
    expect(actions).toEqual(expect.arrayContaining(NEW_ACTIONS));
    const chars = JSON.stringify(p).length;
    expect(chars, `core tools/list payload is ${chars} chars`).toBeLessThanOrEqual(CORE_BUDGET_CHARS);
    expect(p.map(t => t.name).filter(n => TOOLS.includes(String(n))), 'the tools are not in core').toEqual([]);
  });

  it('capabilities lists both actions', async () => {
    const h = getHandler('index_dispatch');
    if (!h) throw new Error('index_dispatch is not registered');
    const caps = await h({ action: 'capabilities' }) as Json;
    expect(caps.supportedActions).toEqual(expect.arrayContaining(NEW_ACTIONS));
  });

  it('both are registered admin-tier mutation tools, visible only in the admin tier', () => {
    for (const name of TOOLS) {
      expect(getHandler(name), `${name} handler`).toBeDefined();
      expect(MUTATION.has(name), `${name} in MUTATION`).toBe(true);
      const entry = getToolRegistry({ tier: 'admin' }).find(t => t.name === name);
      expect(entry?.tier, `${name} tier`).toBe('admin');
      expect(payload('admin').some(t => t.name === name), `${name} in the admin tools/list`).toBe(true);
      expect(payload('extended').some(t => t.name === name), `${name} in the extended tools/list`).toBe(false);
    }
  });

  it('index_restoreRevision documents every §9 param on its schema', () => {
    const s = inputSchema('index_restoreRevision')!;
    expect(s, 'index_restoreRevision inputSchema').toBeDefined();
    expect([...(s.required as string[])].sort()).toEqual(['id', 'reason', 'revision']);
    const props = s.properties as Record<string, Json>;
    for (const p of ['id', 'revision', 'expectedRevision', 'expectedCurrentHash', 'reason', 'bump']) {
      expect(String(props[p]?.description ?? ''), `${p} is described`).not.toBe('');
    }
    expect(props.revision.minimum).toBe(1);
    expect(props.expectedRevision.minimum).toBe(0);
    expect(props.reason.maxLength).toBe(500);
    expect(props.bump.enum).toEqual(['patch', 'minor', 'major']);
  });

  it('index_pruneRevisions documents every §9 param on its schema; dryRun is required with no default', () => {
    const s = inputSchema('index_pruneRevisions')!;
    expect(s, 'index_pruneRevisions inputSchema').toBeDefined();
    expect(s.required).toEqual(['dryRun']);
    const props = s.properties as Record<string, Json>;
    for (const p of ['id', 'dryRun', 'before', 'keepLatest', 'purgeAll', 'confirm', 'backupHistory']) {
      expect(String(props[p]?.description ?? ''), `${p} is described`).not.toBe('');
    }
    expect(props.dryRun.default, 'dryRun has no default (§9)').toBeUndefined();
    expect(props.keepLatest.minimum).toBe(1);
    expect(props.backupHistory.default ?? false).toBe(false);
  });

  it('direct tool calls validate in zod and ajv modes; a call missing a required param does not', () => {
    for (const name of TOOLS) expect(getZodSchema(name), `${name} zod schema`).toBeDefined();
    inBothModes(mode => {
      const ok: Array<[string, Json]> = [
        ['index_restoreRevision', { id: 'some-id', revision: 2, expectedRevision: 5, reason: 'roll back a bad edit', bump: 'minor' }],
        ['index_restoreRevision', { id: 'some-id', revision: 2, expectedCurrentHash: 'a'.repeat(64), reason: 'by hash' }],
        ['index_pruneRevisions', { dryRun: true }],
        ['index_pruneRevisions', { id: 'some-id', purgeAll: true, confirm: true, dryRun: false, backupHistory: true }],
        ['index_pruneRevisions', { id: 'some-id', keepLatest: 3, before: '2026-01-01T00:00:00.000Z', dryRun: true }],
      ];
      for (const [name, params] of ok) expect(validateParams(name, params).ok, `${mode}: ${name} ${JSON.stringify(params)}`).toBe(true);
      const bad: Array<[string, Json]> = [
        ['index_restoreRevision', { id: 'some-id', revision: 2, expectedRevision: 5 }],
        ['index_pruneRevisions', { id: 'some-id' }],
      ];
      for (const [name, params] of bad) expect(validateParams(name, params).ok, `${mode}: ${name} ${JSON.stringify(params)}`).toBe(false);
    });
  });

  it('an agent call through index_dispatch validates against its published schema (Q-8), free-text reason included', () => {
    const calls: Json[] = [
      { action: 'restoreRevision', id: 'some-id', revision: 2, expectedRevision: 5, reason: 'roll back a bad edit' },
      { action: 'restoreRevision', id: 'some-id', revision: 2, expectedCurrentHash: 'a'.repeat(64), reason: 'by hash', bump: 'major' },
      { action: 'pruneRevisions', id: 'some-id', purgeAll: true, confirm: true, dryRun: true },
      { action: 'pruneRevisions', dryRun: true },
    ];
    inBothModes(mode => {
      for (const c of calls) {
        const v = validateParams('index_dispatch', c);
        expect(v.ok, `${mode}: ${JSON.stringify(c)} -> ${JSON.stringify(v)}`).toBe(true);
      }
    });
  });

  it('no purge description or audit-action doc makes a §11.6 prohibited claim', () => {
    const offending: string[] = [];
    const admin = payload('admin');
    for (const name of ['index_purgeArchive', 'index_remove', 'index_groom', ...TOOLS]) {
      const t = admin.find(x => x.name === name);
      if (!t) { offending.push(`${name}: not in the admin tools/list`); continue; }
      for (const d of [String(t.description ?? ''), ...descriptions(t.inputSchema)]) {
        if (PROHIBITED.test(d)) offending.push(`${name}: ${d}`);
      }
    }
    const auditDoc = fs.readFileSync(path.join(process.cwd(), 'src', 'services', 'auditActions.ts'), 'utf8');
    for (const line of auditDoc.split('\n')) if (PROHIBITED.test(line)) offending.push(`auditActions.ts: ${line.trim()}`);
    expect(offending).toEqual([]);
  });

  // Design §11.1 / §13 S11, gate on #814: the condensed notice, budget-neutral (#687).
  it.each([
    ['index_patch', /does not erase revision history/],
    ['index_remove', /does not erase its history/],
    ['index_purgeArchive', /erasure is logical, so rotate exposed credentials/],
  ] as const)('%s description carries the "editing does not erase history" notice', (name, notice) => {
    expect(String(tool(payload('admin'), name).description)).toMatch(notice);
  });

  // D8 (Morpheus on #811): S7 audit rows use auditActions.ts constants (A-5), not inline strings.
  it('auditActions.ts defines the two S7 audit actions', () => {
    const actions = AUDIT_ACTIONS as Record<string, string>;
    expect({ RESTORE_REVISION: actions.RESTORE_REVISION, PRUNE_REVISIONS: actions.PRUNE_REVISIONS })
      .toEqual({ RESTORE_REVISION: 'restore_revision', PRUNE_REVISIONS: 'prune_revisions' });
  });

  // D5 (Morpheus on #811), option (a): `reason` is a shared index_dispatch param, so it carries no action-specific
  // enum. The enum stays on index_archive's own schema and on the listArchived filter; the archive handler
  // enforces ARCHIVE_REASONS itself (revisionRestorePurge.spec.ts).
  it('index_dispatch `reason` has no enum and documents both uses; index_archive and index_listArchived keep ARCHIVE_REASONS', () => {
    const reason = (inputSchema('index_dispatch')!.properties as Record<string, Json>).reason;
    expect(reason, 'index_dispatch declares reason').toBeDefined();
    expect(reason.enum, 'no action-specific enum on a shared param').toBeUndefined();
    expect(String(reason.description)).toMatch(/archive/i);
    expect(String(reason.description)).toMatch(/restoreRevision/);
    expect(String(reason.description)).toMatch(/500/);
    for (const name of ['index_archive', 'index_listArchived']) {
      const r = (inputSchema(name)!.properties as Record<string, Json>).reason;
      expect(r?.enum, `${name} reason enum`).toEqual([...ARCHIVE_REASONS]);
    }
  });

  it('docs/tools.md documents both actions', () => {
    const md = fs.readFileSync(path.join(process.cwd(), 'docs', 'tools.md'), 'utf8');
    for (const a of NEW_ACTIONS) expect(md, `#### \`${a}\` heading`).toMatch(new RegExp(`^#### \`${a}\``, 'm'));
  });
});
