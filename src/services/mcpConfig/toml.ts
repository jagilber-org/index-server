/**
 * TOML parsing for Codex's config.toml (review S2), through smol-toml
 * (BSD-3-Clause). The package ships CommonJS (`dist/index.cjs`) but publishes
 * ESM types only, which this CommonJS build cannot import under node16
 * resolution, so it is required with a narrow local type.
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports -- CommonJS entry of an ESM-typed package; see above
const smolToml = require('smol-toml') as { parse(text: string): Record<string, unknown> };

/**
 * Parses TOML text. On invalid input throws an Error that holds the line and
 * column only: smol-toml's own message and code frame quote the file's text,
 * which can be a secret (review R2-S2).
 */
export function parseTomlText(text: string): Record<string, unknown> {
  try {
    return smolToml.parse(text);
  } catch (error) {
    const e = error as { line?: unknown; column?: unknown };
    const where = typeof e.line === 'number' ? ` at line ${e.line}${typeof e.column === 'number' ? `, column ${e.column}` : ''}` : '';
    const err = new Error(`Invalid TOML${where}`) as Error & { line?: number; column?: number };
    if (typeof e.line === 'number') err.line = e.line;
    if (typeof e.column === 'number') err.column = e.column;
    throw err;
  }
}
