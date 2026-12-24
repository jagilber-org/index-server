/**
 * Every tool's published JSON schema (tools/list) and its Zod validator must
 * accept the same calls (#867).
 *
 * `contract:tools` compares the JSON schemas with their snapshots only, so the
 * validator that actually gates `tools/call` (Zod, by default) could drift from
 * what clients are told. Measured on 1.50.0: `index_remove` advertised `mode`
 * and `purge`, and `index_groom` advertised `ids`, `force` and
 * `mode.purgeArchive`, yet a direct call with any of them failed -32602
 * "Unrecognized key"; the same calls worked through index_dispatch, which skips
 * generic validation. The release notes tell users to pass mode:"purge".
 *
 * This compares, in both directions, per path: property names, required
 * fields, enum/const values and numeric/length/item limits. Representation-only
 * differences of `z.toJSONSchema` are normalised away (see `normalise`).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { z } from 'zod';
import { getHandler } from '../../server/registry';
import { guardToolInvocation } from '../../server/toolInvocationGuard';
import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import { invalidate } from '../../services/indexContext';
import { getToolRegistry } from '../../services/toolRegistry';
import { getZodSchema } from '../../services/toolRegistry.zod';

type J = Record<string, unknown>;

/**
 * Tools exempt from parity, each with the reason. Anything not listed must match.
 */
const EXEMPT: Record<string, string> = {
  // The dispatcher opts out of generic validation (toolInvocationGuard) and
  // validates per action; its published schema is the compact #687 projection.
  index_dispatch: 'validated per action by the dispatcher, not by its Zod object',
};

/** Paths whose difference is representational only, with the reason. */
const EXEMPT_PATHS: Record<string, string> = {
  // "one of keywords/searchString/q/query/fields" is a Zod refinement, which
  // has no JSON Schema form; the JSON side publishes it as anyOf-required.
  'index_search:|union0': 'Zod refinement, same rule', 'index_search:|union1': 'Zod refinement, same rule',
  'index_search:|union2': 'Zod refinement, same rule', 'index_search:|union3': 'Zod refinement, same rule',
  'index_search:|union4': 'Zod refinement, same rule',
  // "id or instructionId" is likewise a Zod refinement.
  'usage_track:|union0': 'Zod refinement, same rule', 'usage_track:|union1': 'Zod refinement, same rule',
};

/**
 * Instruction entries (index_add `entry`, index_import `entries[]`): the Zod
 * entry is deliberately light and the canonical Ajv validator compiled from
 * schemas/instruction.schema.json (the same source the published schema comes
 * from) runs inside the handler and is authoritative for values, limits and
 * required fields (A-6, toolRegistry.zod.ts buildEntryShape). Field NAMES must
 * still match, so only `props` is compared at the entry object itself.
 */
const ENTRY_ROOTS: Record<string, string> = { index_add: '.entry', index_import: '.entries|union0[]' };
function entryPolicy(tool: string, p: string): 'compare' | 'propsOnly' | 'skip' {
  const root = ENTRY_ROOTS[tool];
  if (!root) return 'compare';
  if (p === root) return 'propsOnly';
  return p.startsWith(root + '.') || p.startsWith(root + '[]') ? 'skip' : 'compare';
}
const propsOf = (rec: string | undefined) => rec ? (JSON.parse(rec) as { props?: string }).props ?? '' : 'absent';

const MAX = Number.MAX_SAFE_INTEGER;

function normalise(s: J, p: string, out: Map<string, string>) {
  if (!s || typeof s !== 'object') return;
  for (const k of ['anyOf', 'oneOf']) {
    if (Array.isArray(s[k])) (s[k] as J[]).forEach((v, i) => normalise(v, `${p}|union${i}`, out));
  }
  const rec: J = {};
  const props = s.properties && typeof s.properties === 'object' ? Object.keys(s.properties as J).sort() : [];
  if (props.length) rec.props = props.join(',');
  if (Array.isArray(s.required) && s.required.length) rec.required = [...(s.required as string[])].sort().join(',');
  if (Array.isArray(s.enum)) rec.enum = (s.enum as unknown[]).map(String).sort().join(',');
  if (s.const !== undefined) rec.enum = String(s.const);
  for (const k of ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'minLength', 'maxLength', 'minItems', 'maxItems']) {
    const v = s[k];
    if (v === undefined) continue;
    // z.number().int() publishes the safe-integer range; an unbounded JSON integer is the same contract.
    if ((k === 'maximum' && v === MAX) || (k === 'minimum' && v === -MAX)) continue;
    rec[k] = v;
  }
  if (Object.keys(rec).length) out.set(p, JSON.stringify(rec));
  if (props.length) for (const k of props) normalise((s.properties as J)[k] as J, `${p}.${k}`, out);
  if (s.items && typeof s.items === 'object' && !Array.isArray(s.items)) normalise(s.items as J, `${p}[]`, out);
}

function diffs(): string[] {
  const out: string[] = [];
  for (const t of getToolRegistry({ tier: 'admin' })) {
    if (EXEMPT[t.name]) continue;
    const zs = getZodSchema(t.name);
    if (!zs) continue; // Ajv-only tools validate against the published schema itself.
    const zj = z.toJSONSchema(zs, { io: 'input', unrepresentable: 'any' }) as J;
    const a = new Map<string, string>(), b = new Map<string, string>();
    normalise(t.inputSchema as J, '', a);
    normalise(zj, '', b);
    for (const k of new Set([...a.keys(), ...b.keys()])) {
      if (EXEMPT_PATHS[`${t.name}:${k}`]) continue;
      const policy = entryPolicy(t.name, k);
      if (policy === 'skip') continue;
      if (policy === 'propsOnly') {
        if (propsOf(a.get(k)) !== propsOf(b.get(k))) out.push(`${t.name} ${k}: published props=${propsOf(a.get(k))} zod props=${propsOf(b.get(k))}`);
        continue;
      }
      const x = a.get(k) ?? 'absent', y = b.get(k) ?? 'absent';
      if (x !== y) out.push(`${t.name} ${k || '(root)'}: published=${x} zod=${y}`);
    }
  }
  return out.sort();
}

describe('published JSON schema and Zod validator agree for every tool', () => {
  it('has no differences in property names, required fields, enums or limits', () => {
    expect(diffs()).toEqual([]);
  });

  it.each([
    ['index_remove', { ids: ['x'], mode: 'purge' }],
    ['index_remove', { ids: ['x'], purge: true }],
    ['index_remove', { ids: ['x'], mode: 'archive', force: true, dryRun: true }],
    ['index_groom', { mode: { purgeArchive: true }, ids: ['x'], force: true }],
  ] as Array<[string, J]>)('%s accepts its advertised parameters %j', (tool, args) => {
    const r = getZodSchema(tool)!.safeParse(args);
    expect(r.success, JSON.stringify(r.error?.issues)).toBe(true);
  });

  it('a deliberately broken validator is reported (the check can fail)', () => {
    const t = getToolRegistry({ tier: 'admin' }).find(x => x.name === 'index_remove')!;
    const a = new Map<string, string>(), b = new Map<string, string>();
    normalise(t.inputSchema as J, '', a);
    normalise(z.toJSONSchema(z.object({ ids: z.array(z.string()).min(1) }).strict(), { io: 'input' }) as J, '', b);
    expect(a.get('')).not.toBe(b.get(''));
  });
});

/**
 * Accepting `mode`/`purge` (index_remove) and `mode.purgeArchive`/`ids`/`force`
 * (index_groom) on direct calls must not open a path around the destructive
 * safeguards. Driven through guardToolInvocation, the same validation + handler
 * sequence stdio uses, against a real temp catalog.
 */
describe('direct destructive calls keep the bulk limit, force check and audit', () => {
  const ENV = ['INDEX_SERVER_DIR', 'INDEX_SERVER_MAX_BULK_DELETE', 'INDEX_SERVER_BOOTSTRAP_AUTOCONFIRM', 'INDEX_SERVER_BACKUP_BEFORE_BULK_DELETE'];
  const saved: Record<string, string | undefined> = {};
  let dir = '';
  beforeAll(async () => {
    for (const k of ENV) saved[k] = process.env[k];
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-destructive-'));
    for (let i = 0; i < 4; i++) {
      fs.writeFileSync(path.join(dir, `bulk-${i}.json`), JSON.stringify({ id: `bulk-${i}`, title: `b${i}`, body: 'x', version: '1.0.0', priority: 5, audience: 'all', requirement: 'optional', categories: ['t'], sourceHash: 'a'.repeat(64), schemaVersion: '4.0.0' }));
    }
    process.env.INDEX_SERVER_DIR = dir;
    process.env.INDEX_SERVER_MAX_BULK_DELETE = '2';
    process.env.INDEX_SERVER_BOOTSTRAP_AUTOCONFIRM = '1';
    reloadRuntimeConfig();
    invalidate();
    // @ts-expect-error side-effect import
    await import('../../services/toolHandlers');
  });
  afterAll(() => {
    for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    reloadRuntimeConfig();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function stdioCall(name: string, args: J): Promise<J> {
    const g = guardToolInvocation(name, args, { lookup: getHandler, auditKind: 'read', transport: 'stdio' });
    if (!g.ok) throw new Error(`refused by validation: ${JSON.stringify(g.error)}`);
    return await g.handler(args) as J;
  }

  it('index_remove {mode:"purge"} over the bulk limit without force is blocked and nothing is deleted', async () => {
    const r = await stdioCall('index_remove', { ids: ['bulk-0', 'bulk-1', 'bulk-2'], mode: 'purge' });
    expect(r.bulkBlocked).toBe(true);
    expect(r.removed).toBe(0);
    expect(fs.readdirSync(dir).filter(f => f.startsWith('bulk-')).length).toBe(4);
  });

  it('index_remove {purge:true} within the limit deletes through the validated path', async () => {
    const r = await stdioCall('index_remove', { ids: ['bulk-3'], purge: true });
    expect(r.removed).toBe(1);
    expect(fs.existsSync(path.join(dir, 'bulk-3.json'))).toBe(false);
  });

  it('index_groom {mode:{purgeArchive:true}} over the bulk limit without force is refused', async () => {
    await expect(stdioCall('index_groom', { mode: { purgeArchive: true }, ids: ['a', 'b', 'c'] })).rejects.toThrow(/bulk_limit_exceeded/);
  });

  it('index_groom purgeArchive cannot be combined with retirement flags', async () => {
    await expect(stdioCall('index_groom', { mode: { purgeArchive: true, removeDeprecated: true } })).rejects.toThrow(/cannot be combined/);
  });
});
