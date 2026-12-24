/**
 * Shared zip-based backup utilities.
 *
 * All backup producers (autoBackup, bulk-delete, AdminPanel) converge here
 * so there is a single implementation for creating, reading, and extracting
 * zip backup archives.
 */
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import AdmZip from 'adm-zip';
import { addRevisionTree } from './storage/revisionBackup';

/**
 * Expansion limits for reading a backup zip (#867 F005).
 *
 * The upload route caps the compressed body at 100 MB; nothing bounded what a
 * restore expanded (a 204 KB zip inflated to 200 MB, +407 MB RSS). Sized for a
 * large real catalog: an instruction record is well under 1 MB (body limit
 * ~45k chars), so 32 MiB per JSON entry and 1 GiB of JSON in total cover far
 * more than 100k records with full revision history. Binary entries (the
 * index.db / embeddings.db snapshots of an AdminPanel backup) get 2 GiB each.
 */
export const BACKUP_ZIP_LIMITS = {
  maxEntries: 200_000,
  maxJsonEntryBytes: 32 * 1024 * 1024,
  maxTotalJsonBytes: 1024 * 1024 * 1024,
  maxEntryBytes: 2 * 1024 * 1024 * 1024,
  maxTotalBytes: 4 * 1024 * 1024 * 1024,
};
export type BackupZipLimits = typeof BACKUP_ZIP_LIMITS;

export class BackupZipLimitError extends Error {
  constructor(message: string) {
    super(`backup zip exceeds a restore limit: ${message}`);
    this.name = 'BackupZipLimitError';
  }
}

const isJsonName = (name: string) => name.toLowerCase().endsWith('.json');

/**
 * Check the declared sizes and the entry count of a zip before anything is
 * expanded or written. Declared sizes can lie, so readEntryBounded enforces
 * the same limits on the actual bytes.
 */
export function checkZipLimits(zip: AdmZip, limits: BackupZipLimits = BACKUP_ZIP_LIMITS): void {
  const entries = zip.getEntries().filter(e => !e.isDirectory);
  if (entries.length > limits.maxEntries) throw new BackupZipLimitError(`${entries.length} entries (limit ${limits.maxEntries})`);
  let total = 0;
  let totalJson = 0;
  for (const e of entries) {
    const size = e.header.size;
    const json = isJsonName(e.entryName);
    const cap = json ? limits.maxJsonEntryBytes : limits.maxEntryBytes;
    if (size > cap) throw new BackupZipLimitError(`${e.entryName} expands to ${size} bytes (limit ${cap})`);
    total += size;
    if (json) totalJson += size;
  }
  if (totalJson > limits.maxTotalJsonBytes) throw new BackupZipLimitError(`JSON entries expand to ${totalJson} bytes (limit ${limits.maxTotalJsonBytes})`);
  if (total > limits.maxTotalBytes) throw new BackupZipLimitError(`entries expand to ${total} bytes (limit ${limits.maxTotalBytes})`);
}

/**
 * Inflate one entry, refusing more bytes than it declares or than its limit
 * allows. Stored and deflated entries only (the only methods our backups use).
 */
export function readEntryBounded(entry: AdmZip.IZipEntry, limits: BackupZipLimits = BACKUP_ZIP_LIMITS): Buffer {
  const cap = isJsonName(entry.entryName) ? limits.maxJsonEntryBytes : limits.maxEntryBytes;
  const declared = entry.header.size;
  const max = Math.min(declared, cap);
  const raw = entry.getCompressedData();
  let data: Buffer;
  if (entry.header.method === 0) data = raw;
  else if (entry.header.method === 8) {
    try {
      data = zlib.inflateRawSync(raw, { maxOutputLength: Math.max(1, max + 1) });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ERR_BUFFER_TOO_LARGE' || err instanceof RangeError) {
        throw new BackupZipLimitError(`${entry.entryName} inflates past its declared ${declared} bytes or its limit ${cap}`);
      }
      throw err;
    }
  } else {
    throw new BackupZipLimitError(`${entry.entryName} uses unsupported compression method ${entry.header.method}`);
  }
  if (data.length > cap) throw new BackupZipLimitError(`${entry.entryName} expands to ${data.length} bytes (limit ${cap})`);
  if (data.length !== declared) throw new BackupZipLimitError(`${entry.entryName} expands to ${data.length} bytes but declares ${declared}`);
  return data;
}

/**
 * Create a zip from every .json file in `sourceDir`. Returns the written zip path.
 * `history` (Epic #668 S9) adds the revision tree and the archived records
 * (storage/revisionBackup.ts): periodic auto-backups and the pre-restore safety
 * zip pass it; pre-mutation zips never do (Briggs N3).
 */
export function createZipBackup(sourceDir: string, outputZipPath: string, opts?: { history?: boolean }): { zipPath: string; fileCount: number } {
  const zip = new AdmZip();
  const files = fs.readdirSync(sourceDir).filter(f => f.endsWith('.json'));
  for (const f of files) {
    zip.addLocalFile(path.join(sourceDir, f));
  }
  if (opts?.history) addRevisionTree(zip, sourceDir);
  zip.writeZip(outputZipPath);
  return { zipPath: outputZipPath, fileCount: files.length };
}

/**
 * Create a zip that also includes a manifest.json entry.
 * The manifest is written as an in-memory entry (not read from disk).
 * `extraFiles` are added at the zip root under their basenames: the sqlite
 * catalog snapshots (index.db, embeddings.db) of an AdminPanel backup (#759).
 */
export function createZipBackupWithManifest(
  sourceDir: string,
  outputZipPath: string,
  manifest: Record<string, unknown>,
  opts?: { history?: boolean; extraFiles?: string[] },
): { zipPath: string; fileCount: number } {
  const zip = new AdmZip();
  const files = fs.readdirSync(sourceDir).filter(f => f.endsWith('.json'));
  for (const f of files) {
    zip.addLocalFile(path.join(sourceDir, f));
  }
  if (opts?.history) addRevisionTree(zip, sourceDir); // the pre-restore safety zip (#668 S9 R12)
  for (const f of opts?.extraFiles ?? []) zip.addLocalFile(f);
  zip.addFile('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2)));
  zip.writeZip(outputZipPath);
  return { zipPath: outputZipPath, fileCount: files.length };
}

/** Extract all .json files from a zip into `targetDir`. Returns count of extracted files. */
export function extractZipBackup(zipPath: string, targetDir: string, limits: BackupZipLimits = BACKUP_ZIP_LIMITS): number {
  const zip = new AdmZip(zipPath);
  checkZipLimits(zip, limits); // before any directory or file is created (#867 F005)
  const selected = zip.getEntries().filter((entry) => {
    const name = path.basename(entry.entryName);
    if (!name.toLowerCase().endsWith('.json')) return false;
    if (name === 'manifest.json') return false;
    if (name.includes('..') || name !== entry.entryName) return false; // path traversal guard
    return true;
  });
  // Inflate (bounded) every entry first, so a lying header fails before the
  // target directory is touched.
  const payloads = selected.map((entry) => ({ name: entry.entryName, data: readEntryBounded(entry, limits) }));
  if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
  for (const p of payloads) fs.writeFileSync(path.join(targetDir, p.name), p.data);
  return payloads.length;
}

/** Read and parse the manifest.json from inside a zip (if present). */
export function readZipManifest(zipPath: string): Record<string, unknown> | null {
  try {
    const zip = new AdmZip(zipPath);
    const entry = zip.getEntry('manifest.json');
    if (!entry) return null;
    return JSON.parse(readEntryBounded(entry).toString('utf-8'));
  } catch {
    return null;
  }
}

/** List the top-level .json filenames inside a zip (excluding manifest.json): never the history tree (#668 S9). */
export function listZipInstructionFiles(zipPath: string): string[] {
  const zip = new AdmZip(zipPath);
  return zip.getEntries()
    .map(e => e.entryName)
    .filter(n => n.toLowerCase().endsWith('.json') && n !== 'manifest.json' && !/[\\/]/.test(n));
}

/** Read a single file from a zip as parsed JSON. */
export function readZipEntry(zipPath: string, entryName: string): unknown | null {
  try {
    const zip = new AdmZip(zipPath);
    const entry = zip.getEntry(entryName);
    if (!entry) return null;
    return JSON.parse(readEntryBounded(entry).toString('utf-8'));
  } catch (err) {
    if (err instanceof BackupZipLimitError) throw err; // not "missing": the caller must see it (#867 F005)
    return null;
  }
}

/** Get size of a zip file in bytes. */
export function getZipSizeBytes(zipPath: string): number {
  try {
    return fs.statSync(zipPath).size;
  } catch {
    return 0;
  }
}

/** Check whether a path is a zip backup (by extension). */
export function isZipBackup(filePath: string): boolean {
  return filePath.toLowerCase().endsWith('.zip');
}
