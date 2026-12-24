import fs from 'node:fs';
import path from 'node:path';

export function validatePathContainment(filePath: string, allowedBase: string): string {
  const resolvedBase = path.resolve(allowedBase);
  const resolvedFile = path.resolve(filePath);
  if (resolvedFile === resolvedBase || resolvedFile.startsWith(resolvedBase + path.sep)) {
    return resolvedFile;
  }
  throw new Error(`Path escapes allowed base: ${resolvedFile}`);
}

/**
 * Containment by real path (#867 round 4): the lexical check above, then the
 * file's real path must lie under the base's real path, so a symlink or
 * junction inside the base that points elsewhere is refused, while a base that
 * is itself reached through a link still works. Rejects with ENOENT when the
 * file does not exist, and with "Path escapes allowed base:" otherwise.
 * @returns the file's real path.
 */
export async function validateRealPathContainment(filePath: string, allowedBase: string): Promise<string> {
  const lexical = validatePathContainment(filePath, allowedBase);
  const realBase = await fs.promises.realpath(path.resolve(allowedBase));
  const realFile = await fs.promises.realpath(lexical);
  if (realFile === realBase || realFile.startsWith(realBase.endsWith(path.sep) ? realBase : realBase + path.sep)) return realFile;
  throw new Error(`Path escapes allowed base: ${lexical}`);
}
