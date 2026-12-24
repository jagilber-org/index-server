import { describe, expect, it } from 'vitest';
import { createRequire } from 'module';
import path from 'path';
import crypto from 'crypto';
import { canonicalizeBody, hashBody } from '../../services/canonical';

/**
 * scripts/migration/normalize-instructions.js is plain CJS and cannot import
 * src/services/canonical.ts, so it carries a hand-copied implementation of the
 * canonicalization rules. That duplication is exactly the shape of defect that
 * produced #642/#643 -- two definitions of "the hash" drifting apart until the
 * repair tool started corrupting what the verifier vouched for.
 *
 * This test is the thing that makes the duplication safe: if either copy
 * changes without the other, it fails.
 */
// createRequire needs a resolution base. Deriving it from the repo's
// package.json rather than `import.meta.url` keeps this file compatible with
// the project's CommonJS output (tsc rejects import.meta under module:commonjs).
const require_ = createRequire(path.join(process.cwd(), 'package.json'));
const script = require_(
  path.join(process.cwd(), 'scripts', 'migration', 'normalize-instructions.js'),
) as { canonicalizeBody: (b: string) => string; hashBody: (b: string) => string };

const CASES: { name: string; body: string }[] = [
  { name: 'clean LF', body: 'line one\nline two' },
  { name: 'CRLF', body: 'line one\r\nline two\r\nline three' },
  { name: 'bare CR', body: 'line one\rline two' },
  { name: 'trailing spaces and tabs', body: 'line one   \nline two\t\nline three  ' },
  { name: 'leading blank lines', body: '\n\n\nactual content' },
  { name: 'trailing blank lines', body: 'actual content\n\n\n' },
  { name: 'interior blank line preserved', body: 'a\n\nb' },
  { name: 'unicode line separators', body: 'a\u2028b\u2029c' },
  { name: 'everything at once', body: '\n\n hello\r\nworld  \r\n\tfoo\t\n\n' },
  { name: 'empty', body: '' },
  { name: 'whitespace only', body: '  \n\t\n  ' },
];

describe('normalize-instructions.js canonicalization parity', () => {
  it.each(CASES)('canonicalizeBody matches canonical.ts for $name', ({ body }) => {
    expect(script.canonicalizeBody(body)).toBe(canonicalizeBody(body));
  });

  it.each(CASES)('hashBody matches canonical.ts for $name', ({ body }) => {
    expect(script.hashBody(body)).toBe(hashBody(body));
  });

  // FALSIFICATION: the parity assertions only mean something if the cases
  // actually exercise canonicalization. Prove that at least the dirty ones
  // differ from a raw sha256 -- otherwise both sides could be raw and pass.
  it('the fixture set actually exercises canonicalization', () => {
    const raw = (s: string) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
    const discriminating = CASES.filter(c => raw(c.body) !== hashBody(c.body));
    expect(discriminating.length).toBeGreaterThanOrEqual(6);
  });

  it('importing the script does not run its file-rewriting main()', () => {
    // If main() ran on import it would have scanned instructions/ and possibly
    // rewritten entries. The module must expose only the pure helpers.
    expect(Object.keys(script).sort()).toEqual(['canonicalizeBody', 'hashBody']);
  });
});
