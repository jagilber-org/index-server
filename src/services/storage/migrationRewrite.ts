/**
 * Loader schema-migration rewrite through the store (#682, Epic #668 S5,
 * Morpheus #799 ruling): design §5.1, a migration fabricates no history, so
 * there is no capture and no mutationType. It is still a write of instruction
 * content, so it is atomic, locked, and conditioned on what the loader read:
 * a concurrent writer's newer record is never replaced by a migrated stale read.
 */
import fs from 'fs';
import path from 'path';
import { atomicWriteJson } from '../atomicFs.js';
import { withCatalogLock } from './jsonCasWrite.js';

/**
 * Rewrite `file` with its migrated record, only if it still holds `readText`.
 * Locked by the file's own name, which is the id every store writer of that
 * file locks on; the record's id is not trusted here (not yet validated).
 * @param dir - Instructions directory.
 * @param file - The record's file in `dir`.
 * @param readText - The file exactly as the loader read it.
 * @param record - The migrated record.
 * @returns True when written; false when the file changed or went away since the read (left alone).
 * @throws On an I/O failure or a lock timeout; nothing is written.
 */
export function rewriteMigratedRecord(dir: string, file: string, readText: string, record: unknown): boolean {
  return withCatalogLock(dir, path.basename(file, '.json'), () => {
    let now: string;
    try { now = fs.readFileSync(file, 'utf8'); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw err;
    }
    if (now !== readText) return false;
    atomicWriteJson(file, record);
    return true;
  });
}
