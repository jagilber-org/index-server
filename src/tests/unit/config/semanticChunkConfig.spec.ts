/**
 * #676 S2: the body-chunk settings are inert, default off, and present in all
 * four places the #739/#740 parity rule names: the config parser
 * (featureConfig.ts), the MCP flag catalog, the dashboard FLAG_REGISTRY, and
 * docs/configuration.md.
 */
import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseSemanticConfig } from '../../../config/featureConfig';
import { MAX_CHUNK_ROWS_PER_TX } from '../../../services/storage/types';
import { FLAG_REGISTRY } from '../../../services/handlers.dashboardConfig';
import { DOCUMENTED_INDEX_SERVER_FLAGS, buildEnvCatalog, resolveDataPaths } from '../../../services/mcpConfig/flagCatalog';

const KEYS = {
  bodyChunks: 'INDEX_SERVER_SEMANTIC_BODY_CHUNKS',
  tokens: 'INDEX_SERVER_SEMANTIC_CHUNK_TOKENS',
  overlap: 'INDEX_SERVER_SEMANTIC_CHUNK_OVERLAP',
  maxChunks: 'INDEX_SERVER_SEMANTIC_MAX_CHUNKS',
} as const;
const ALL = Object.values(KEYS);

/**
 * The new SemanticConfig fields, read without naming them in a type, so these
 * rows were red one by one (not a compile error) before the fields existed.
 */
const semantic = () => parseSemanticConfig() as unknown as { bodyChunks?: boolean; chunkGeometry?: unknown };

/** The default each place must advertise (design_676_body_vectors.md §10). */
const DEFAULTS: Record<string, { catalog: string; panel: string; doc: string }> = {
  [KEYS.bodyChunks]: { catalog: '0', panel: 'off', doc: 'off' },
  [KEYS.tokens]: { catalog: '254', panel: '254', doc: '`254`' },
  [KEYS.overlap]: { catalog: '32', panel: '32', doc: '`32`' },
  [KEYS.maxChunks]: { catalog: '32', panel: '32', doc: '`32`' },
};

let saved: Record<string, string | undefined>;
beforeEach(() => {
  saved = Object.fromEntries(ALL.map(k => [k, process.env[k]]));
  for (const k of ALL) delete process.env[k];
});
afterEach(() => {
  for (const k of ALL) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  vi.restoreAllMocks();
});

describe('#676 S2 config: defaults and parsing', () => {
  it('defaults: body chunks off, geometry 254/32/32', () => {
    const sem = semantic();
    expect(sem.bodyChunks).toBe(false);
    expect(sem.chunkGeometry).toEqual({ tokens: 254, overlap: 32, maxChunks: 32 });
  });

  it('reads BODY_CHUNKS=1 and a valid custom geometry', () => {
    Object.assign(process.env, { [KEYS.bodyChunks]: '1', [KEYS.tokens]: '128', [KEYS.overlap]: ' 16 ', [KEYS.maxChunks]: '64' });
    const sem = semantic();
    expect(sem.bodyChunks).toBe(true);
    expect(sem.chunkGeometry).toEqual({ tokens: 128, overlap: 16, maxChunks: 64 });
  });

  it('overlap 0 is valid (no overlap is a choice, not an error)', () => {
    process.env[KEYS.overlap] = '0';
    expect(semantic().chunkGeometry).toEqual({ tokens: 254, overlap: 0, maxChunks: 32 });
  });

  it('MAX_CHUNKS at the store cap (#860) is accepted as given', () => {
    process.env[KEYS.maxChunks] = String(MAX_CHUNK_ROWS_PER_TX);
    expect(semantic().chunkGeometry).toEqual({ tokens: 254, overlap: 32, maxChunks: MAX_CHUNK_ROWS_PER_TX });
  });

  it.each([
    [{ [KEYS.overlap]: '254' }, /overlap \(254\) must be less than chunk tokens \(254\)/],
    [{ [KEYS.tokens]: '64', [KEYS.overlap]: '64' }, /overlap \(64\) must be less than chunk tokens \(64\)/],
    [{ [KEYS.tokens]: '8' }, /tokens must be an integer >= 16/],
    [{ [KEYS.tokens]: '254.5' }, /tokens must be an integer/],
    [{ [KEYS.tokens]: 'abc' }, /tokens must be an integer/],
    [{ [KEYS.overlap]: '-1' }, /overlap must be an integer >= 0/],
    [{ [KEYS.maxChunks]: '0' }, /max chunks must be an integer >= 1/],
    [{ [KEYS.maxChunks]: '1e3' }, /max chunks must be an integer/],
    // #860: one entry's chunks are one store write, which refuses more than MAX_CHUNK_ROWS_PER_TX rows.
    [{ [KEYS.maxChunks]: String(MAX_CHUNK_ROWS_PER_TX + 1) }, new RegExp(`max chunks must be at most ${MAX_CHUNK_ROWS_PER_TX}`)],
  ])('invalid %o falls back to the whole default geometry with one WARN naming the values', (env, reason) => {
    const writes: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string) => { writes.push(String(chunk)); return true; }) as never);
    Object.assign(process.env, env);
    expect(semantic().chunkGeometry).toEqual({ tokens: 254, overlap: 32, maxChunks: 32 });
    const warns = writes.map(w => JSON.parse(w)).filter(w => w.level === 'WARN');
    expect(warns).toHaveLength(1);
    expect(warns[0].msg).toMatch(reason);
    for (const [k, v] of Object.entries(env)) expect(warns[0].msg).toContain(`${k}=${JSON.stringify(v)}`);
    // A config reload with the same values does not repeat the warning.
    parseSemanticConfig();
    expect(writes).toHaveLength(1);
  });
});

describe('#676 S2 flag parity (#739/#740): every chunk key in all four places', () => {
  const docs = fs.readFileSync(path.resolve(__dirname, '..', '..', '..', '..', 'docs', 'configuration.md'), 'utf8');
  const catalog = buildEnvCatalog(
    { profile: 'default', root: 'C:/repo/index-server', port: 8787, host: '127.0.0.1', tls: false, mutation: true, logLevel: 'info' },
    resolveDataPaths('C:/repo/index-server'),
  );

  it.each(ALL)('%s is in DOCUMENTED_INDEX_SERVER_FLAGS', key => {
    expect(DOCUMENTED_INDEX_SERVER_FLAGS).toContain(key);
  });

  it.each(ALL)('%s is in the MCP flag catalog, inactive, with the server default', key => {
    const entry = catalog.find(e => 'key' in e && e.key === key) as { active: boolean; value: string } | undefined;
    expect(entry, `${key} missing from buildEnvCatalog`).toBeDefined();
    expect(entry!.active).toBe(false);
    expect(entry!.value).toBe(DEFAULTS[key].catalog);
  });

  it.each(ALL)('%s is in the dashboard FLAG_REGISTRY as reserved, read-only, restart-required, with the server default', key => {
    const f = FLAG_REGISTRY.find(x => x.name === key);
    expect(f, `${key} missing from FLAG_REGISTRY`).toBeDefined();
    expect(f).toMatchObject({ category: 'semantic', stability: 'reserved', editable: false, readonlyReason: 'reserved', reloadBehavior: 'restart-required', default: DEFAULTS[key].panel });
  });

  it('the dashboard validation minimums match the config rule', () => {
    const min = (k: string) => (FLAG_REGISTRY.find(x => x.name === k) as { validation?: { min?: number } }).validation?.min;
    expect(min(KEYS.tokens)).toBe(16);
    expect(min(KEYS.overlap)).toBe(0);
    expect(min(KEYS.maxChunks)).toBe(1);
    const max = (FLAG_REGISTRY.find(x => x.name === KEYS.maxChunks) as { validation?: { max?: number } }).validation?.max;
    expect(max, 'MAX_CHUNKS is bounded by the store cap (#860)').toBe(MAX_CHUNK_ROWS_PER_TX);
  });

  it.each(ALL)('%s has a docs/configuration.md row with the server default', key => {
    const row = docs.split(/\r?\n/).find(l => l.startsWith(`| \`${key}\` |`));
    expect(row, `${key} has no row in docs/configuration.md`).toBeDefined();
    expect(row!.split('|')[2].trim()).toBe(DEFAULTS[key].doc);
  });

  it('docs say the settings have no effect yet', () => {
    expect(docs).toMatch(/Body-chunk vectors[^\n]*\*\*not active yet\*\*/);
  });
});
