/**
 * guard:env must scan the same files wherever the repository is checked out.
 *
 * `walk()` skipped a directory when its ABSOLUTE path matched
 * /node_modules|dist|snapshots|data|logs|backup/i, so a clone under
 * `%LOCALAPPDATA%` ("AppData") or `D:\data\...` skipped every subdirectory of
 * `src/` and the guard judged the baseline against the handful of top-level
 * files. Measured in a release clone under AppData: it reported the two
 * `envUtils.ts` exemptions as "stale" although both reads are still there.
 * Exclusions must apply to the directory's own name only.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Variable path: the script lives outside tsconfig's rootDir (src/), so a
// static import would pull it into the production build.
const GUARD = path.join(__dirname, '..', '..', '..', 'scripts', 'governance', 'enforce-config-usage.ts');
let walk: (dir: string, out: string[]) => void;
beforeAll(async () => { ({ walk } = await import(GUARD)); });

const roots: string[] = [];
afterAll(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });

function makeTree(parentName: string): string {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'envwalk-'));
  roots.push(base);
  const src = path.join(base, parentName, 'repo', 'src');
  for (const rel of ['top.ts', 'utils/deep.ts', 'services/storage/deeper.ts', 'dist/skip.js', 'node_modules/x/skip.js', 'logs/skip.ts', 'backups/skip.ts', 'metadata/keep.ts']) {
    const f = path.join(src, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, '// fixture\n');
  }
  return src;
}

function scanned(src: string): string[] {
  const out: string[] = [];
  walk(src, out);
  return out.map(f => path.relative(src, f).split(path.sep).join('/')).sort();
}

describe('guard:env walk() is independent of the checkout path', () => {
  const expected = ['metadata/keep.ts', 'services/storage/deeper.ts', 'top.ts', 'utils/deep.ts'];

  it('scans nested directories under a neutral path', () => {
    expect(scanned(makeTree('plain'))).toEqual(expected);
  });

  it.each(['AppData', 'data', 'logs', 'dist', 'backup'])('scans nested directories when an ancestor is named %s', (parent) => {
    expect(scanned(makeTree(parent))).toEqual(expected);
  });
});
