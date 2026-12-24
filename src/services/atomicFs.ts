import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { getRuntimeConfig } from '../config/runtimeConfig';

const TRANSIENT_WRITE_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOENT']);

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** Block this thread for `ms`: the sync writers run inside sync critical sections (the catalog lock). */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function getBackoffMs(baseBackoff: number, attempt: number): number {
  return baseBackoff * Math.pow(2, attempt - 1) + Math.floor(Math.random() * baseBackoff);
}

function isTransientError(error: unknown, codes: Set<string>): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return typeof code === 'string' && codes.has(code);
}

function tempPathFor(filePath: string): string {
  return path.join(path.dirname(filePath), `.${path.basename(filePath)}.${crypto.randomBytes(6).toString('hex')}.tmp`);
}

/**
 * The create-only guard: throw EEXIST if `filePath` exists. Only ENOENT means
 * absent; any other stat failure (EPERM on a delete-pending file) is thrown
 * as itself, so the retry loop treats it as transient and never publishes over
 * a file it could not see.
 */
function assertAbsent(filePath: string): void {
  try { fs.lstatSync(filePath); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  throw Object.assign(new Error(`EEXIST: file already exists, create '${filePath}'`), { code: 'EEXIST', syscall: 'open', path: filePath });
}

/**
 * One attempt: write a private temp file, then publish it by rename.
 * @returns undefined on success, else the error and the transient codes of the step that threw.
 */
function publishOnce(tmp: string, filePath: string, data: string, createOnly: boolean): { err: unknown; codes: Set<string> } | undefined {
  try {
    // The temp file sits in the destination's own directory with a random suffix, never in os.tmpdir().
    fs.writeFileSync(tmp, data, 'utf8');
  } catch (err) { return { err, codes: TRANSIENT_WRITE_CODES }; }
  try {
    if (createOnly) assertAbsent(filePath);
    fs.renameSync(tmp, filePath);
    return undefined;
  } catch (err) { return { err, codes: TRANSIENT_RENAME_CODES }; }
}

function writeAtomicSync(filePath: string, data: string, createOnly: boolean, name: string): void {
  const dir = path.dirname(filePath);
  if(!fs.existsSync(dir)) fs.mkdirSync(dir,{recursive:true});
  const atomicConfig = getRuntimeConfig().atomicFs;
  const maxAttempts = Math.max(1, atomicConfig.retries);
  const baseBackoff = Math.max(1, atomicConfig.backoffMs);
  let lastErr: unknown = null;
  for(let attempt=1; attempt<=maxAttempts; attempt++){
    const tmp = tempPathFor(filePath);
    const failed = publishOnce(tmp, filePath, data, createOnly);
    if(!failed) return;
    lastErr = failed.err;
    try { if(fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
    if(!isTransientError(failed.err, failed.codes) || attempt===maxAttempts) break;
    sleepSync(getBackoffMs(baseBackoff, attempt));
  }
  throw lastErr instanceof Error ? lastErr : new Error(`${name} failed`);
}

async function writeJsonAsync(filePath: string, obj: unknown, createOnly: boolean, name: string): Promise<void> {
  const dir = path.dirname(filePath);
  if(!fs.existsSync(dir)) fs.mkdirSync(dir,{recursive:true});
  const data = JSON.stringify(obj,null,2);
  const atomicConfig = getRuntimeConfig().atomicFs;
  const maxAttempts = Math.max(1, atomicConfig.retries);
  const baseBackoff = Math.max(1, atomicConfig.backoffMs);
  let lastErr: unknown = null;
  for(let attempt=1; attempt<=maxAttempts; attempt++){
    const tmp = tempPathFor(filePath);
    const failed = publishOnce(tmp, filePath, data, createOnly);
    if(!failed) return;
    lastErr = failed.err;
    try { if(fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
    if(!isTransientError(failed.err, failed.codes) || attempt===maxAttempts) break;
    await sleep(getBackoffMs(baseBackoff, attempt));
  }
  throw lastErr instanceof Error ? lastErr : new Error(`${name} failed`);
}

/**
 * Atomically write JSON to disk with robust retry semantics for shared index scenarios.
 *
 * Rationale:
 *  - Multiple Index Server processes may share the same instructions directory.
 *  - On Windows / network filesystems, transient EPERM / EBUSY / EACCES can occur during rename
 *    when virus scanners, indexers or another process have the destination briefly open.
 *  - We mitigate by:
 *      1. Writing content to a unique temp file.
 *      2. Attempting fs.renameSync (atomic on same volume), retrying transient failures with
 *         exponential backoff plus jitter between attempts (the same schedule as the async form).
 *      3. Never falling back to a direct write: after the last attempt the error propagates and
 *         the destination is left as it was.
 *  - No file descriptors are intentionally left open; synchronous methods close before returning.
 *
 * Configuration (via runtime config / env consolidation):
 *  - atomicFs.retries (INDEX_SERVER_ATOMIC_WRITE_RETRIES, default 5) : total attempts (initial + retries)
 *  - atomicFs.backoffMs (INDEX_SERVER_ATOMIC_WRITE_BACKOFF_MS, default 10): initial backoff in ms (exponential with jitter)
 * The defaults wait at most about 190 ms in total. The sync form blocks its thread while it waits.
 * @param filePath - Absolute path to the destination file
 * @param obj - Value to serialize as pretty-printed JSON
 * @throws Will throw if all write/rename attempts are exhausted due to non-transient errors
 */
export function atomicWriteJson(filePath: string, obj: unknown){
  writeAtomicSync(filePath, JSON.stringify(obj,null,2), false, 'atomicWriteJson');
}

/**
 * {@link atomicWriteJson} for a string written as-is: the cross-process
 * version signal `.index-version`. Written in place, a
 * reader between the truncate at open and the write read '' and took it as
 * "unchanged" (catalogSamplerCrossProcess, #829).
 * @param filePath - Absolute path to the destination file
 * @param data - Exact file content
 * @throws As {@link atomicWriteJson}
 */
export function atomicWriteString(filePath: string, data: string){
  writeAtomicSync(filePath, data, false, 'atomicWriteString');
}

/**
 * Create `filePath` holding `obj`, refusing (EEXIST) if it already exists.
 *
 * Publish is the same temp + rename as {@link atomicWriteJson}, guarded by an
 * existence check just before the rename. It used to hard-link the temp file
 * into place, which is create-if-absent by itself; on Windows about 1.5% of
 * link-published files then refused a rename over them for 0.5 s to over 10 s
 * (#804), so the next update of a just-created entry failed EPERM. A
 * rename-published file showed no such hold (0/500).
 *
 * Precondition: the caller serializes every creator of `filePath`. This is not
 * a lock-free create-if-absent. The check and the rename are two steps, so two
 * unserialized creators can both pass the check, and the later rename then
 * replaces the earlier file without an error. Every current caller holds the
 * id's catalog lock (withCatalogLock, jsonCasWrite.ts): jsonCasWrite createOnly,
 * JsonRevisionStore.insert, and the journal intents, which are also named by an
 * opId unique to the operation. atomicCreateThenReplace.spec.ts lists those
 * call sites, so a new caller fails there until it is checked against this.
 *
 * Readers never see a partial file, and a crash leaves at most a stray temp file.
 * @param filePath - Absolute path to the file to create
 * @param obj - Value to serialize as pretty-printed JSON
 * @throws EEXIST if `filePath` exists; otherwise as {@link atomicWriteJson}
 */
export function atomicCreateJson(filePath: string, obj: unknown){
  writeAtomicSync(filePath, JSON.stringify(obj,null,2), true, 'atomicCreateJson');
}

/**
 * Async form of {@link atomicWriteJson}: waits between attempts without blocking the event loop.
 * @param filePath - Absolute path to the destination file
 * @param obj - Value to serialize as pretty-printed JSON
 * @throws As {@link atomicWriteJson}
 */
export async function atomicWriteJsonAsync(filePath: string, obj: unknown): Promise<void> {
  return writeJsonAsync(filePath, obj, false, 'atomicWriteJsonAsync');
}

/**
 * Async form of {@link atomicCreateJson}, with the same precondition: it is
 * not create-if-absent unless the caller serializes creators of `filePath`.
 * @param filePath - Absolute path to the file to create
 * @param obj - Value to serialize as pretty-printed JSON
 * @throws EEXIST if `filePath` exists; otherwise as {@link atomicWriteJson}
 */
export async function atomicCreateJsonAsync(filePath: string, obj: unknown): Promise<void> {
  return writeJsonAsync(filePath, obj, true, 'atomicCreateJsonAsync');
}
