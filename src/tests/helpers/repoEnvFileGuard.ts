/**
 * Run from a source checkout without `--root`, the setup wizard uses the
 * checkout as its data folder and writes `.env` there (or `.env.generated`
 * when a `.env` already exists). Specs that exercise that path must not leave
 * the file behind: in a fresh clone it stayed in the repository root, carried
 * machine paths, and made the clean-room privacy scan fail (#867).
 *
 * `guardRepoEnvFiles(root)` records which of the two files exist before the
 * spec runs and returns a function that removes only the ones the spec
 * created. A developer's own `.env` is never touched.
 */
import fs from 'fs';
import path from 'path';

const NAMES = ['.env', '.env.generated'] as const;

/**
 * @param root - the repository root the wizard may write into
 * @returns a cleanup function for afterEach/afterAll
 */
export function guardRepoEnvFiles(root: string): () => void {
  const existed = new Set(NAMES.filter(n => fs.existsSync(path.join(root, n))));
  return () => {
    for (const n of NAMES) {
      if (existed.has(n)) continue;
      try { fs.unlinkSync(path.join(root, n)); } catch { /* not created */ }
    }
  };
}
