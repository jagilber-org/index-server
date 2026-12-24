/**
 * Epic #668 S2: revision-history configuration (design §13).
 *
 * | variable                                    | default    | validation            |
 * | INDEX_SERVER_REVISION_HISTORY_ENABLED       | 1 (S11)    | boolean               |
 * | INDEX_SERVER_REVISION_MAX_PER_ENTRY         | 50         | integer >= 1          |
 * | INDEX_SERVER_REVISION_RETENTION_DAYS        | 365        | integer >= 1          |
 * | INDEX_SERVER_REVISION_HARD_CAP_PER_ENTRY    | 1000       | integer >= MAX_PER_ENTRY |
 * | INDEX_SERVER_REVISION_CLEANUP_INTERVAL_MS   | 86,400,000 | integer 60,000 to 2^31-1 |
 *
 * All five go through runtimeConfig (S-4). An invalid value or combination
 * fails config load, and so startup, with a message naming the values
 * (revisionConfigBoot.spec.ts proves the startup half on the built server).
 * Capture was off by default through S10; S11 turns it on (design §13).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { loadRuntimeConfig } from '../../../config/runtimeConfig';

const VARS = [
  'INDEX_SERVER_REVISION_HISTORY_ENABLED',
  'INDEX_SERVER_REVISION_MAX_PER_ENTRY',
  'INDEX_SERVER_REVISION_RETENTION_DAYS',
  'INDEX_SERVER_REVISION_HARD_CAP_PER_ENTRY',
  'INDEX_SERVER_REVISION_CLEANUP_INTERVAL_MS',
] as const;
type Var = (typeof VARS)[number];

let saved: Partial<Record<Var, string | undefined>>;
beforeEach(() => {
  saved = {};
  for (const v of VARS) { saved[v] = process.env[v]; delete process.env[v]; }
});
afterEach(() => {
  for (const v of VARS) {
    if (saved[v] === undefined) delete process.env[v];
    else process.env[v] = saved[v];
  }
});

function load(env: Partial<Record<Var, string>>) {
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  return loadRuntimeConfig().revision;
}

describe('#668 S2 revision config defaults', () => {
  it('capture is on (S11) and the retention defaults are 50 / 365 d / 1000 / 24 h', () => {
    expect(load({})).toEqual({
      enabled: true,
      maxPerEntry: 50,
      retentionDays: 365,
      hardCapPerEntry: 1000,
      cleanupIntervalMs: 86_400_000,
    });
  });

  it('an empty string reads as unset', () => {
    expect(load({ INDEX_SERVER_REVISION_MAX_PER_ENTRY: '', INDEX_SERVER_REVISION_HISTORY_ENABLED: '' })).toMatchObject({ enabled: true, maxPerEntry: 50 });
  });
});

describe('#668 S2 revision config overrides', () => {
  it.each([['1', true], ['true', true], ['on', true], ['0', false], ['false', false], ['off', false]])(
    'HISTORY_ENABLED=%s -> %s',
    (raw, want) => { expect(load({ INDEX_SERVER_REVISION_HISTORY_ENABLED: raw }).enabled).toBe(want); },
  );

  it('accepts every bound at its minimum', () => {
    expect(load({
      INDEX_SERVER_REVISION_MAX_PER_ENTRY: '1',
      INDEX_SERVER_REVISION_RETENTION_DAYS: '1',
      INDEX_SERVER_REVISION_HARD_CAP_PER_ENTRY: '1',
      INDEX_SERVER_REVISION_CLEANUP_INTERVAL_MS: '60000',
    })).toEqual({ enabled: true, maxPerEntry: 1, retentionDays: 1, hardCapPerEntry: 1, cleanupIntervalMs: 60_000 });
  });

  it('accepts the cleanup interval at its maximum, the Node timer limit 2^31-1', () => {
    expect(load({ INDEX_SERVER_REVISION_CLEANUP_INTERVAL_MS: String(2 ** 31 - 1) }).cleanupIntervalMs).toBe(2 ** 31 - 1);
  });

  it('accepts a hard cap equal to max-per-entry, and surrounding whitespace', () => {
    expect(load({ INDEX_SERVER_REVISION_MAX_PER_ENTRY: ' 200 ', INDEX_SERVER_REVISION_HARD_CAP_PER_ENTRY: '200' }))
      .toMatchObject({ maxPerEntry: 200, hardCapPerEntry: 200 });
  });
});

describe('#668 S2 revision config rejects invalid values (fails startup)', () => {
  it.each([
    ['INDEX_SERVER_REVISION_MAX_PER_ENTRY', '0'],
    ['INDEX_SERVER_REVISION_MAX_PER_ENTRY', '-5'],
    ['INDEX_SERVER_REVISION_MAX_PER_ENTRY', '1.5'],
    ['INDEX_SERVER_REVISION_MAX_PER_ENTRY', 'abc'],
    ['INDEX_SERVER_REVISION_MAX_PER_ENTRY', '1e3'],
    ['INDEX_SERVER_REVISION_RETENTION_DAYS', '0'],
    ['INDEX_SERVER_REVISION_RETENTION_DAYS', 'forever'],
    ['INDEX_SERVER_REVISION_HARD_CAP_PER_ENTRY', '0'],
    ['INDEX_SERVER_REVISION_CLEANUP_INTERVAL_MS', '59999'],
    ['INDEX_SERVER_REVISION_CLEANUP_INTERVAL_MS', '0'],
    // 2^31: Node's setInterval overflows (TimeoutOverflowWarning) and would run the pass every 1 ms.
    ['INDEX_SERVER_REVISION_CLEANUP_INTERVAL_MS', String(2 ** 31)],
    ['INDEX_SERVER_REVISION_MAX_PER_ENTRY', '99999999999999999999'],
  ] as const)('%s=%s', (name, raw) => {
    expect(() => load({ [name]: raw })).toThrow(new RegExp(`${name}.*"${raw.replace('.', '\\.')}"`));
  });

  it('rejects an unrecognised boolean instead of silently leaving capture off', () => {
    expect(() => load({ INDEX_SERVER_REVISION_HISTORY_ENABLED: 'maybe' }))
      .toThrow(/INDEX_SERVER_REVISION_HISTORY_ENABLED.*"maybe"/);
  });

  it('rejects a hard cap below max-per-entry, naming both values', () => {
    expect(() => load({ INDEX_SERVER_REVISION_MAX_PER_ENTRY: '50', INDEX_SERVER_REVISION_HARD_CAP_PER_ENTRY: '49' }))
      .toThrow(/INDEX_SERVER_REVISION_HARD_CAP_PER_ENTRY \(49\).*INDEX_SERVER_REVISION_MAX_PER_ENTRY \(50\)/);
  });

  it('rejects a max-per-entry above the DEFAULT hard cap, naming both values and that one is the default', () => {
    expect(() => load({ INDEX_SERVER_REVISION_MAX_PER_ENTRY: '1001' }))
      .toThrow(/INDEX_SERVER_REVISION_HARD_CAP_PER_ENTRY \(1000, default\).*INDEX_SERVER_REVISION_MAX_PER_ENTRY \(1001\)/);
  });
});
