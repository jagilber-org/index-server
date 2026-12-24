/**
 * JsonFileStore — JSON-file-per-instruction storage backend.
 *
 * Wraps the existing file-based storage pattern: each instruction is a
 * separate .json file in a directory. This is the default backend.
 *
 * Implements IInstructionStore for the storage abstraction layer.
 */

import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { InstructionEntry } from '../../models/instruction.js';
import { computeGovernanceHashFromEntries, computeArchiveHashFromEntries } from './hashUtils.js';
import { atomicWriteJson } from '../atomicFs.js';
import { withRecomputedSourceHash } from '../bodyHash.js';
import { jsonCasWrite, jsonFullHighWater, jsonRestoreAllocate, jsonRevisionAccess, listHighWater, readPersisted, recordHighWater, withCatalogLock } from './jsonCasWrite.js';
import { archivedEditRevision, revisionOf } from './contentRevision.js';
import { getRuntimeConfig } from '../../config/runtimeConfig.js';
import { journaledMove, journaledPurge, journaledRemove, journaledReplace, recoverRevisionJournalOnce } from './jsonRevisionJournal.js';
import { revisionCaptureEnabled } from './revisionRecord.js';
import { JsonRevisionStore } from './jsonRevisionStore.js';
import { assertIdPathSegment } from './revisionPaths.js';
import type { RevisionAccess } from './revisionTypes.js';
import { assertArchivedRevision, lifecycleCapture } from './lifecycleCapture.js';
import { inMetricsSection } from './revisionMetrics.js';
import type {
  ArchivedEditOptions,
  IInstructionStore,
  ListOptions,
  QueryOptions,
  ScopedListOptions,
  SearchOptions,
  SearchResult,
  LoadResult,
  ArchiveMeta,
  ListArchivedOpts,
  RemoveOptions,
  RestoreMode,
  RestoreOptions,
  WriteOptions,
  WriteOutcome,
} from './types.js';

export class JsonFileStore implements IInstructionStore {
  private readonly dir: string;
  private cache: Map<string, InstructionEntry> = new Map();
  private loaded = false;

  /**
   * @param dir - Directory containing instruction .json files.
   */
  constructor(dir: string) {
    this.dir = dir;
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  // ── Lifecycle ──────────────────────────────────────────────────────

  load(): LoadResult {
    // design §6.2: recover before the first load, but never under MUTATION=0:
    // recovery writes, renames and unlinks (#798 R3, the same gate as IndexLoader).
    // A read still sees either the committed or the old record, both correct content.
    if (getRuntimeConfig().mutation?.enabled !== false) recoverRevisionJournalOnce(this.dir);
    const errors: { file: string; error: string }[] = [];
    const entries: InstructionEntry[] = [];
    let scanned = 0;
    let skipped = 0;

    // Active loader skips:
    //   - non-.json files
    //   - leading '_' or '.' names (covers .archive/, .backups/, .tmp/, etc.)
    // readdirSync is non-recursive, so subdirectory contents are never visited.
    const files = fs.readdirSync(this.dir).filter(f =>
      f.endsWith('.json') && !f.startsWith('_') && !f.startsWith('.')
    );
    scanned = files.length;

    for (const file of files) {
      try {
        const raw = fs.readFileSync(path.join(this.dir, file), 'utf-8');
        const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));

        // Handle arrays (some files contain instruction arrays)
        const items: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
        for (const item of items) {
          const entry = item as InstructionEntry;
          if (!entry.id || !entry.title || !entry.body) {
            skipped++;
            continue;
          }
          entries.push(entry);
        }
      } catch (err) {
        skipped++;
        errors.push({ file, error: err instanceof Error ? err.message : 'Unknown parse error' });
      }
    }

    // Deduplicate by ID (last-write-wins)
    const byId = new Map<string, InstructionEntry>();
    for (const e of entries) {
      byId.set(e.id, e);
    }
    const deduped = Array.from(byId.values());

    this.cache = byId;
    this.loaded = true;

    return {
      entries: deduped,
      hash: computeGovernanceHashFromEntries(deduped),
      errors,
      debug: { scanned, accepted: deduped.length, skipped },
      summary: {
        scanned,
        accepted: deduped.length,
        skipped,
        reasons: errors.length > 0 ? { 'parse-error': errors.length } : {},
      },
    };
  }

  close(): void {
    this.cache.clear();
    this.loaded = false;
  }

  // ── CRUD ───────────────────────────────────────────────────────────

  get(id: string): InstructionEntry | null {
    this.ensureLoaded();
    return this.cache.get(id) ?? null;
  }

  write(entry: InstructionEntry, opts?: WriteOptions): WriteOutcome {
    // #682: lock, compare against the persisted file, assign contentRevision, write.
    const { outcome, written } = jsonCasWrite(this.dir, entry, opts);

    // Update in-memory cache
    this.cache.set(entry.id, written);
    this.loaded = true;
    return outcome;
  }

  remove(id: string, opts?: RemoveOptions): void {
    const filePath = path.join(this.dir, `${id}.json`);
    // #682/#793: under the id's lock, and the purged revision becomes the high-water mark (T5).
    withCatalogLock(this.dir, id, () => {
      const current = readPersisted(filePath, id);
      if (current) recordHighWater(this.dir, id, revisionOf(current));
      // Epic #668 S7 (design §8.1, §6.2): an explicit purge erases history with the record; the default keeps the record as a revision.
      if (opts?.eraseHistory) { journaledPurge(this.dir, id, `purge-${randomUUID()}`, { history: true, archive: false, current: true }); return; }
      if (current && opts?.capture && revisionCaptureEnabled()) { journaledRemove(this.dir, opts.capture, current); return; }
      // #867 F006: only "already gone" is fine. Any other unlink failure
      // propagates before the cache entry is dropped, so the caller sees the
      // remove fail and cache and disk keep agreeing (it used to report success
      // while the file stayed, and the next load served it again).
      try {
        fs.unlinkSync(filePath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    });
    this.cache.delete(id);
  }

  // ── Queries ────────────────────────────────────────────────────────

  list(opts?: ListOptions): InstructionEntry[] {
    this.ensureLoaded();
    let result = Array.from(this.cache.values());

    if (opts?.category) {
      result = result.filter(e => e.categories?.includes(opts.category!));
    }
    if (opts?.contentType) {
      result = result.filter(e => e.contentType === opts.contentType);
    }

    return result;
  }

  query(opts: QueryOptions): InstructionEntry[] {
    this.ensureLoaded();
    let result = Array.from(this.cache.values());

    if (opts.text) {
      const lower = opts.text.toLowerCase();
      result = result.filter(e =>
        e.title.toLowerCase().includes(lower) ||
        e.body.toLowerCase().includes(lower) ||
        (e.semanticSummary && e.semanticSummary.toLowerCase().includes(lower))
      );
    }

    if (opts.categoriesAny?.length) {
      const set = new Set(opts.categoriesAny);
      result = result.filter(e => e.categories?.some(c => set.has(c)));
    }

    if (opts.categoriesAll?.length) {
      result = result.filter(e =>
        opts.categoriesAll!.every(c => e.categories?.includes(c))
      );
    }

    if (opts.excludeCategories?.length) {
      const excl = new Set(opts.excludeCategories);
      result = result.filter(e => !e.categories?.some(c => excl.has(c)));
    }

    if (opts.contentType) {
      result = result.filter(e => e.contentType === opts.contentType);
    }

    if (opts.priorityMin !== undefined) {
      result = result.filter(e => e.priority >= opts.priorityMin!);
    }

    if (opts.priorityMax !== undefined) {
      result = result.filter(e => e.priority <= opts.priorityMax!);
    }

    if (opts.priorityTiers?.length) {
      const tiers = new Set(opts.priorityTiers);
      result = result.filter(e => e.priorityTier && tiers.has(e.priorityTier));
    }

    if (opts.requirements?.length) {
      const reqs = new Set(opts.requirements);
      result = result.filter(e => reqs.has(e.requirement));
    }

    // Pagination
    if (opts.offset) {
      result = result.slice(opts.offset);
    }
    if (opts.limit) {
      result = result.slice(0, opts.limit);
    }

    return result;
  }

  listScoped(opts: ScopedListOptions): InstructionEntry[] {
    this.ensureLoaded();
    let result = Array.from(this.cache.values());

    if (opts.userId) {
      result = result.filter(e => e.userId === opts.userId || e.audience === 'all');
    }
    if (opts.workspaceId) {
      result = result.filter(e => e.workspaceId === opts.workspaceId || e.audience === 'all');
    }
    if (opts.teamIds?.length) {
      const teams = new Set(opts.teamIds);
      result = result.filter(e =>
        e.audience === 'all' ||
        e.teamIds?.some(t => teams.has(t))
      );
    }

    return result;
  }

  search(opts: SearchOptions): SearchResult[] {
    this.ensureLoaded();
    const results: SearchResult[] = [];

    for (const entry of this.cache.values()) {
      let score = 0;
      const titleLower = entry.title.toLowerCase();
      const bodyLower = entry.body.toLowerCase();
      const catStr = (entry.categories ?? []).join(' ').toLowerCase();

      for (const kw of opts.keywords) {
        const kwLower = opts.caseSensitive ? kw : kw.toLowerCase();
        const title = opts.caseSensitive ? entry.title : titleLower;
        const body = opts.caseSensitive ? entry.body : bodyLower;

        if (title.includes(kwLower)) score += 3;
        if (body.includes(kwLower)) score += 1;
        if (opts.includeCategories && catStr.includes(kwLower)) score += 2;
      }

      if (score > 0) {
        results.push({ id: entry.id, score });
      }
    }

    results.sort((a, b) => b.score - a.score);
    if (opts.limit) {
      return results.slice(0, opts.limit);
    }
    return results;
  }

  categories(): Map<string, number> {
    this.ensureLoaded();
    const counts = new Map<string, number>();
    for (const entry of this.cache.values()) {
      for (const cat of entry.categories ?? []) {
        counts.set(cat, (counts.get(cat) ?? 0) + 1);
      }
    }
    return counts;
  }

  // ── Integrity ──────────────────────────────────────────────────────

  computeHash(): string {
    this.ensureLoaded();
    return computeGovernanceHashFromEntries(Array.from(this.cache.values()));
  }

  count(): number {
    this.ensureLoaded();
    return this.cache.size;
  }

  // ── Archive Lifecycle ──────────────────────────────────────────────

  /**
   * Path to the segregated archive directory. Active `load()` skips any
   * subdirectory whose basename starts with `.`, so `.archive/` is invisible
   * to active queries by construction.
   */
  private archiveDir(): string {
    return path.join(this.dir, '.archive');
  }

  private archiveFilePath(id: string): string {
    assertIdPathSegment(id);
    return path.join(this.archiveDir(), `${id}.json`);
  }

  private ensureArchiveDir(): void {
    const dir = this.archiveDir();
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  private readArchiveFile(id: string): InstructionEntry | null {
    const file = this.archiveFilePath(id);
    if (!fs.existsSync(file)) return null;
    try {
      const raw = fs.readFileSync(file, 'utf-8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw) as InstructionEntry;
      if (!parsed.id || !parsed.title || !parsed.body) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  archive(id: string, meta?: ArchiveMeta): InstructionEntry {
    // #682/#793 B1: under the id's lock, so it cannot race a CAS write.
    return withCatalogLock(this.dir, id, () => this.archiveLocked(id, meta));
  }

  private archiveLocked(id: string, meta?: ArchiveMeta): InstructionEntry {
    this.ensureLoaded();
    const active = readPersisted(path.join(this.dir, `${id}.json`), id) ?? this.cache.get(id);
    if (!active) {
      throw new Error(`archive: no active entry with id "${id}"`);
    }

    const archived: InstructionEntry = {
      ...active,
      archivedAt: meta?.archivedAt ?? new Date().toISOString(),
      archivedBy: meta?.archivedBy,
      archiveReason: meta?.archiveReason,
      archiveSource: meta?.archiveSource,
      restoreEligible: meta?.restoreEligible ?? true,
    };

    this.ensureArchiveDir();
    const archivePath = this.archiveFilePath(id);
    // An archive copy being replaced raises the high-water mark first (design §5.1, Morpheus gate item 5).
    const prior = readPersisted(archivePath, id);
    if (prior) recordHighWater(this.dir, id, revisionOf(prior));
    // S12 B4: write the archive copy, then unlink the active file, journaled so a crash between the
    // two is finished by recovery. A failed unlink removes the archive copy again and throws.
    journaledMove(this.dir, { source: active, from: 'active', next: archived, undoDestination: true });

    this.cache.delete(id);
    return archived;
  }

  restore(id: string, mode: RestoreMode = 'reject', opts?: RestoreOptions): InstructionEntry {
    // #682/#793 B1. Epic #668 S10: a noop decided here counts only if the write lands.
    return withCatalogLock(this.dir, id, () => inMetricsSection(() => this.restoreLocked(id, mode, opts)));
  }

  private restoreLocked(id: string, mode: RestoreMode, opts?: RestoreOptions): InstructionEntry {
    this.ensureLoaded();
    const archived = this.readArchiveFile(id);
    if (!archived) {
      throw new Error(`restore: no archived entry with id "${id}"`);
    }
    if (archived.restoreEligible === false) {
      throw new Error(`restore: entry "${id}" is marked restoreEligible=false (ineligible)`);
    }
    const activeExists = this.cache.has(id) || fs.existsSync(path.join(this.dir, `${id}.json`));
    if (activeExists && mode !== 'overwrite') {
      throw new Error(`restore: active entry with id "${id}" already exists (collision)`);
    }

    // Strip archive metadata from restored payload.
    // #684: restore is a write to the active catalog -- recompute, never trust the archived hash.
    const restored: InstructionEntry = withRecomputedSourceHash(archived);
    delete restored.archivedAt;
    delete restored.archivedBy;
    delete restored.archiveReason;
    delete restored.archiveSource;
    delete restored.restoreEligible;

    const activePath = path.join(this.dir, `${id}.json`);
    // design §5.1: a restore in either mode takes 1 + high-water.
    restored.contentRevision = jsonRestoreAllocate(this.dir, id);

    // Epic #668 S5: overwrite keeps the displaced active record, journaled with
    // the archive unlink as step 3b (design §6.2, §8).
    const displaced = mode === 'overwrite' ? readPersisted(activePath, id) : null;
    const capture = lifecycleCapture(opts?.capture, displaced, restored);
    if (capture) {
      journaledReplace(this.dir, { op: 'restore-overwrite', capture, displaced: displaced!, next: restored, target: 'active', consumedArchive: archived });
      this.cache.set(id, restored);
      return restored;
    }

    // S12 B5: write the active file, then unlink the archive copy, journaled so a crash between the
    // two is finished by recovery. A failed unlink removes the active file again (not in overwrite
    // mode, which replaced one) and throws.
    journaledMove(this.dir, { source: archived, from: 'archive', next: restored, undoDestination: mode !== 'overwrite' });

    this.cache.set(id, restored);
    return restored;
  }

  purge(id: string): void {
    const file = this.archiveFilePath(id);
    // #682/#793: under the id's lock; the purged revision becomes the high-water mark (T5).
    // design §8, §8.3: purgeArchive erases the id's history and events too,
    // with capture on or off, journaled (§6.2). The high-water record is raised
    // first to cover both the archived copy and the newest kept revision.
    withCatalogLock(this.dir, id, () => {
      const archived = readPersisted(file, id);
      const kept = new JsonRevisionStore(this.dir).revisionNumbers(id);
      recordHighWater(this.dir, id, Math.max(archived ? revisionOf(archived) : 0, kept[kept.length - 1] ?? 0));
      journaledPurge(this.dir, id, `purge-${randomUUID()}`, { history: true, archive: true, current: false });
    });
  }

  updateArchived(entry: InstructionEntry, opts?: ArchivedEditOptions): InstructionEntry {
    const id = entry.id;
    if (!id) throw new Error('updateArchived: entry.id is required');
    const file = this.archiveFilePath(id);
    if (!fs.existsSync(file)) {
      throw new Error(`updateArchived: no archived entry with id "${id}"`);
    }
    // #682/#793 B1: under the id's lock; a material change bumps the archived revision.
    // Epic #668 S10: a noop decided here counts only if the write lands.
    return withCatalogLock(this.dir, id, () => inMetricsSection(() => {
      const stored = readPersisted(file, id);
      assertArchivedRevision(id, stored, opts?.expectedRevision); // design §5.2
      const next = stored ? { ...entry, contentRevision: archivedEditRevision(stored, entry, jsonFullHighWater(this.dir, id)) } : entry;
      this.ensureArchiveDir();
      // Epic #668 S5: a material edit keeps the displaced archived record, journaled (§6.2, §8).
      const capture = lifecycleCapture(opts?.capture, stored, next);
      if (capture) journaledReplace(this.dir, { op: 'update', capture, displaced: stored!, next, target: 'archive' });
      else atomicWriteJson(file, next);
      return next;
    }));
  }

  /** Raise an id's high-water record (MAX). Migration copies only (design §5.1). */
  raiseHighWater(id: string, revision: number): void { withCatalogLock(this.dir, id, () => recordHighWater(this.dir, id, revision)); }

  /** Every high-water record, for migration copies. */
  listHighWater(): Array<{ id: string; revision: number }> { return listHighWater(this.dir); }

  /** Revision history under this catalog's per-id lock (Epic #668 S8: retention). */
  revisionAccess(): RevisionAccess { return jsonRevisionAccess(this.dir); }

  getArchived(id: string): InstructionEntry | null {
    return this.readArchiveFile(id);
  }

  listArchived(opts?: ListArchivedOpts): InstructionEntry[] {
    const dir = this.archiveDir();
    if (!fs.existsSync(dir)) return [];
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.json') && !f.startsWith('.') && !f.startsWith('_'));
    const out: InstructionEntry[] = [];
    for (const file of files) {
      try {
        const raw = fs.readFileSync(path.join(dir, file), 'utf-8').replace(/^\uFEFF/, '');
        const entry = JSON.parse(raw) as InstructionEntry;
        if (!entry.id || !entry.title || !entry.body) continue;
        out.push(entry);
      } catch {
        // skip unreadable
      }
    }

    let result = out;
    if (opts?.reason) result = result.filter(e => e.archiveReason === opts.reason);
    if (opts?.source) result = result.filter(e => e.archiveSource === opts.source);
    if (opts?.archivedBy) result = result.filter(e => e.archivedBy === opts.archivedBy);
    if (opts?.restoreEligible !== undefined) {
      result = result.filter(e => (e.restoreEligible ?? true) === opts.restoreEligible);
    }

    // Stable ordering: by archivedAt asc, then id asc.
    result.sort((a, b) => {
      const ta = a.archivedAt ?? '';
      const tb = b.archivedAt ?? '';
      if (ta !== tb) return ta.localeCompare(tb);
      return a.id.localeCompare(b.id);
    });

    if (opts?.offset) result = result.slice(opts.offset);
    if (opts?.limit !== undefined) result = result.slice(0, opts.limit);
    return result;
  }

  countArchived(): number {
    const dir = this.archiveDir();
    if (!fs.existsSync(dir)) return 0;
    return fs.readdirSync(dir).filter(f => f.endsWith('.json') && !f.startsWith('.') && !f.startsWith('_')).length;
  }

  computeArchiveHash(): string {
    return computeArchiveHashFromEntries(this.listArchived());
  }

  // ── Internal ───────────────────────────────────────────────────────

  private ensureLoaded(): void {
    if (!this.loaded) {
      this.load();
    }
  }
}
