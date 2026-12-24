/**
 * Release review #867 round 4: /api/docs/:name and /api/screenshots/:name
 * checked containment with path.resolve only, so a link inside the folder was
 * followed to wherever it points. They now compare real paths, as index_import
 * does (#867 F004): the file's real path must lie under the folder's real path.
 *
 * Windows cannot create a file symlink without the symlink privilege,
 * so the link rows use a directory junction, which any user can create and
 * which realpath resolves the same way. The file-symlink row runs where the
 * platform allows one (Linux CI) and is skipped, by name, where it does not.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateRealPathContainment } from '../../../dashboard/server/utils/pathContainment';

const HAS_FILE_SYMLINKS = (() => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'symlink-probe-'));
  try { fs.writeFileSync(path.join(d, 't'), 'x'); fs.symlinkSync(path.join(d, 't'), path.join(d, 'l'), 'file'); return true; }
  catch { return false; }
  finally { fs.rmSync(d, { recursive: true, force: true }); }
})();

describe('dashboard asset routes compare real paths (#867 round 4)', () => {
  let root = '', base = '', outside = '';

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'asset-realpath-'));
    base = path.join(root, 'panels');
    outside = path.join(root, 'outside');
    fs.mkdirSync(base); fs.mkdirSync(outside);
    fs.writeFileSync(path.join(base, 'overview.md'), '# ok');
    fs.writeFileSync(path.join(outside, 'secret.md'), 'SECRET');
  });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  it('serves a file inside the folder', async () => {
    expect(await validateRealPathContainment(path.join(base, 'overview.md'), base)).toBe(fs.realpathSync.native(path.join(base, 'overview.md')));
  });

  it('refuses a file reached through a directory junction inside the folder that points outside', async () => {
    fs.symlinkSync(outside, path.join(base, 'linked'), 'junction');
    expect(fs.readFileSync(path.join(base, 'linked', 'secret.md'), 'utf8')).toBe('SECRET'); // the link really leads out
    await expect(validateRealPathContainment(path.join(base, 'linked', 'secret.md'), base)).rejects.toThrow(/^Path escapes allowed base:/);
  });

  it('still serves when the folder itself is reached through a junction (an install linked into place)', async () => {
    const via = path.join(root, 'via');
    fs.symlinkSync(base, via, 'junction');
    await expect(validateRealPathContainment(path.join(via, 'overview.md'), via)).resolves.toBe(fs.realpathSync.native(path.join(base, 'overview.md')));
  });

  it('a missing file is an ENOENT (the route answers 404), not a containment refusal', async () => {
    await expect(validateRealPathContainment(path.join(base, 'nope.md'), base)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('still refuses a lexical escape', async () => {
    await expect(validateRealPathContainment(path.join(base, '..', 'outside', 'secret.md'), base)).rejects.toThrow(/^Path escapes allowed base:/);
  });

  // File symlinks need Linux/macOS, or Windows with the symlink privilege: runs on Linux CI.
  it.skipIf(!HAS_FILE_SYMLINKS)('refuses a file symlink in the folder that points outside', async () => { // SKIP_OK: no file-symlink right on this Windows host
    fs.symlinkSync(path.join(outside, 'secret.md'), path.join(base, 'evil.md'), 'file');
    await expect(validateRealPathContainment(path.join(base, 'evil.md'), base)).rejects.toThrow(/^Path escapes allowed base:/);
  });

  it('both routes use the real-path check', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '..', '..', '..', 'dashboard', 'server', 'routes', 'index.ts'), 'utf8');
    const route = (p: string) => src.slice(src.indexOf(`app.get('${p}'`), src.indexOf('});', src.indexOf(`app.get('${p}'`)));
    expect(route('/api/docs/:name')).toMatch(/await validateRealPathContainment\(/);
    expect(route('/api/screenshots/:name')).toMatch(/await validateRealPathContainment\(/);
  });
});
