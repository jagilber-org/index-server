/**
 * Revision history in JSON backups (Epic #668 S9; design §6.1, §6.2, §11.4,
 * §14 S9; Morpheus ruling R12 on #813).
 *
 * A PERIODIC JSON auto-backup (autoBackup.ts) and the pre-restore safety zip
 * (AdminPanel.restoreBackup) carry, beside the top-level catalog files:
 *   .revisions/<id>/            kept revisions and events.jsonl
 *   .revisions/_hwm/            high-water records (design §5.1)
 *   .revisions/_journal/        write-ahead intents and _quarantine/ (§6.2)
 *   .revisions/_capture-state.jsonl
 *   .archive/<id>.json          archived records, whose history it is
 * and never `_locks/` (transient) or a `*.tmp` file. The journal is carried
 * because a periodic backup runs without the catalog lock and can catch an
 * operation mid-flight: recovery on the restored tree resolves it (§6.2).
 * SQLite is covered by its VACUUM INTO snapshot, which holds every table.
 *
 * Pre-mutation zips (instructionsBackup.ts, the purge and bulk paths) stay
 * history-free (Briggs N3): they do not call {@link addRevisionTree}.
 *
 * Restore ({@link restoreRevisionTree}) REPLACES `.revisions/` when the backup
 * carries one, and never merges into it: merged, the newer revisions would sit
 * beside the restored ones and match neither point in time. The existing tree
 * (but `_locks/`) is moved aside, the backup's is written, and the aside copy
 * is deleted; the caller's pre-restore safety zip holds it. High-water records
 * never go down (§5.1): each existing one is raised back (MAX) over the
 * restored tree. Archived records are written over, as top-level records are.
 * Every zip entry name is checked segment by segment before anything is
 * written, so an entry can never address a file outside the catalog dir.
 */
import fs from 'fs';
import path from 'path';
import AdmZip from 'adm-zip';
import { checkZipLimits, readEntryBounded } from '../backupZip';
import { log } from '../logger.js';
import { listHighWater, recordHighWater } from './jsonCasWrite.js';
import { JsonRevisionStore } from './jsonRevisionStore.js';
import { isRevisionId, revisionsRoot } from './revisionPaths.js';

const REVISIONS = '.revisions';
const ARCHIVE = '.archive';
const LOCKS = '_locks';
/** The system entries of the revisions root; everything else there is an id directory. */
const SYSTEM_TOP = new Set(['_hwm', '_journal', '_capture-state.jsonl']);
/** One path segment of a carried file: no leading dot (temp files, `.` and `..`), no separators. */
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,250}$/;
/** An archived record's file name. Looser than the id regex: archive() keeps legacy ids too. */
const ARCHIVE_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,250}\.json$/;
const MAX_DEPTH = 3; // _journal/_quarantine/<opId>.json

/** Whether `parts` (below `.revisions/`) names a file a backup carries. */
function isCarried(parts: string[]): boolean {
  if (!parts.length || parts.length > MAX_DEPTH || !parts.every(p => SEGMENT.test(p))) return false;
  if (parts[parts.length - 1].endsWith('.tmp')) return false;
  return SYSTEM_TOP.has(parts[0]) || isRevisionId(parts[0]);
}

function listDir(dir: string): fs.Dirent[] {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; } // absent: nothing to carry
}

/** Whether the catalog at `dir` keeps any revision or event (a restore must then back it up first). */
export function hasRevisionHistory(dir: string): boolean {
  return new JsonRevisionStore(dir).ids().length > 0;
}

/**
 * Add the catalog's history to a backup zip (see the file comment for what is carried).
 * @param zip - The zip being built; written by the caller.
 * @param instrDir - Instructions directory.
 * @returns Number of entries added.
 */
export function addRevisionTree(zip: AdmZip, instrDir: string): number {
  let added = 0;
  const walk = (dir: string, parts: string[]): void => {
    for (const ent of listDir(dir)) {
      const next = [...parts, ent.name];
      if (ent.isDirectory()) {
        if (!(parts.length === 0 && ent.name === LOCKS) && next.length < MAX_DEPTH && SEGMENT.test(ent.name)) walk(path.join(dir, ent.name), next);
      } else if (ent.isFile() && isCarried(next)) {
        zip.addFile([REVISIONS, ...next].join('/'), fs.readFileSync(path.join(dir, ent.name)));
        added++;
      }
    }
  };
  walk(revisionsRoot(instrDir), []);
  const archiveDir = path.join(instrDir, ARCHIVE);
  for (const ent of listDir(archiveDir)) {
    if (!ent.isFile() || !ARCHIVE_FILE.test(ent.name)) continue;
    zip.addFile(`${ARCHIVE}/${ent.name}`, fs.readFileSync(path.join(archiveDir, ent.name)));
    added++;
  }
  return added;
}

/** What a restore wrote. */
export interface RevisionTreeRestore {
  /** The backup carried a revision tree, and it replaced the catalog's. */
  replaced: boolean;
  files: number;
  archived: number;
}

/** The carried entries of a zip, by kind; every other name is dropped. */
function plan(zip: AdmZip): { tree: Array<{ parts: string[]; data: Buffer }>; archive: Array<{ name: string; data: Buffer }> } {
  // Bounded (#867 F005): checked on declared sizes first, then on actual bytes,
  // all before the caller moves the existing tree aside.
  checkZipLimits(zip);
  const tree: Array<{ parts: string[]; data: Buffer }> = [];
  const archive: Array<{ name: string; data: Buffer }> = [];
  for (const e of zip.getEntries()) {
    if (e.isDirectory) continue;
    const parts = e.entryName.replace(/\\/g, '/').split('/');
    if (parts[0] === ARCHIVE && parts.length === 2 && ARCHIVE_FILE.test(parts[1])) archive.push({ name: parts[1], data: readEntryBounded(e) });
    else if (parts[0] === REVISIONS && isCarried(parts.slice(1))) tree.push({ parts: parts.slice(1), data: readEntryBounded(e) });
  }
  return { tree, archive };
}

/** Move every entry of `from` but `_locks/` into `to` (created). */
function moveChildren(from: string, to: string): void {
  fs.mkdirSync(to, { recursive: true });
  for (const ent of listDir(from)) if (ent.name !== LOCKS) fs.renameSync(path.join(from, ent.name), path.join(to, ent.name));
}

/**
 * Restore the history a backup zip carries into `targetDir` (JSON layout).
 * Call it after the caller's pre-restore safety zip, which must include the
 * existing tree (createZipBackupWithManifest with `history`).
 * @param zipPath - The backup zip.
 * @param targetDir - Instructions directory.
 */
export function restoreRevisionTree(zipPath: string, targetDir: string): RevisionTreeRestore {
  const p = plan(new AdmZip(zipPath));
  const result: RevisionTreeRestore = { replaced: false, files: 0, archived: 0 };
  if (p.tree.length) {
    const root = revisionsRoot(targetDir);
    const marks = listHighWater(targetDir);
    const aside = path.join(targetDir, `.revisions-replaced-${process.pid}-${Date.now()}`);
    let movedAside = false;
    try {
      moveChildren(root, aside);
      movedAside = true;
      for (const f of p.tree) {
        const file = path.join(root, ...f.parts);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, f.data, { flag: 'wx' });
        result.files++;
      }
    } catch (err) {
      // Put the catalog's own tree back exactly. After the whole tree moved aside, the root holds only what the
      // restore wrote: drop it. A move-aside that failed part-way left originals in the root: delete nothing there.
      if (movedAside) for (const ent of listDir(root)) if (ent.name !== LOCKS) fs.rmSync(path.join(root, ent.name), { recursive: true, force: true });
      moveChildren(aside, root);
      fs.rmSync(aside, { recursive: true, force: true });
      throw err;
    }
    for (const m of marks) recordHighWater(targetDir, m.id, m.revision); // MAX: a restore never lowers a mark (§5.1)
    fs.rmSync(aside, { recursive: true, force: true });
    result.replaced = true;
  }
  for (const a of p.archive) {
    const file = path.join(targetDir, ARCHIVE, a.name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, a.data);
    result.archived++;
  }
  if (result.replaced || result.archived) {
    log('INFO', `[backup] revision history restored: tree ${result.replaced ? `replaced (${result.files} files)` : 'kept'}, ${result.archived} archived record(s)`);
  }
  return result;
}
