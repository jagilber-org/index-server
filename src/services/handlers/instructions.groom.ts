import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { registerHandler } from '../../server/registry';
import { ensureLoaded, getInstructionsDir, invalidate, loadUsageSnapshot, touchIndexVersion, writeEntry, removeEntry, archiveEntry, purgeEntry, listArchivedEntries, getArchivedEntry } from '../indexContext';
import { logAudit } from '../auditLog';
import { getRuntimeConfig } from '../../config/runtimeConfig';
import { attemptManifestUpdate } from '../manifestManager';
import { mutationGatedReason } from '../bootstrapGating';
import { migrateInstructionRecord } from '../../versioning/schemaVersion';
import { deriveCategory, slugifyCategory } from '../categoryRules';
import { hashBody as canonicalHashBody } from '../canonical';
import { InstructionEntry, PRIORITY_TIERS, ArchiveReason, SignalHistoryItem, mergeSignalHistory } from '../../models/instruction';
import { guard, computeSourceHash, normalizeCategories, looksLikeInstruction, refuseInvalidIds } from './instructions.shared';
import { validateForDisk, getSchemaPropertyNames } from '../loaderSchemaValidator';
import { sanitizeErrorDetail } from '../instructionRecordValidation';
import { migrateLegacyInstructionEntry, SchemaMigrationResult } from '../schemaMigrationService';
import { AUDIT_ACTIONS } from '../auditActions';
import { backupInstructionsDir } from '../instructionsBackup';
import { revisionOf } from '../storage/contentRevision';
import { conflictFromError, type RevisionConflict } from './revisionPrecondition';
import { ClassificationService } from '../classificationService';
import { historyCount } from '../storage/revisionLifecycle';
import { getStoreForWrite } from '../storage/storeHandles';

// Epic #668 S5 (design §5.2, §5.3): every write below is conditioned on the
// revision the handler read and carries its own mutationType. A conflicting id
// is skipped and reported in `conflicts`, never retried: these transforms run
// again on their next pass.

/** #746: why index_repair / index_normalize did not read the JSON dir under sqlite. */
const SQLITE_DIR_SCAN_SKIPPED = 'skipped: the storage backend is sqlite, where the DB is the only source of truth and INDEX_SERVER_DIR is not read back (#683). Use index_import to bring JSON files in; it reports conflicts.';

registerHandler('index_enrich', guard('index_enrich', () => {
  const st = ensureLoaded();
  let rewritten = 0; const updated: string[] = []; const skipped: string[] = []; const errors: { id: string; error: string }[] = []; const conflicts: RevisionConflict[] = [];
  for (const e of st.list) {
    // Use in-memory state as the raw record (works for both SQLite and JSON backends)
    const raw = { ...e } as unknown as Record<string, unknown>;
    try {
      let needs = false;
      const nowIso = new Date().toISOString();
      if (!(typeof raw.sourceHash === 'string' && raw.sourceHash.length > 0)) { raw.sourceHash = e.sourceHash || computeSourceHash(String(e.body || '')); needs = true; }
      if (typeof raw.createdAt === 'string' && raw.createdAt.length === 0) { raw.createdAt = e.createdAt || nowIso; needs = true; }
      if (typeof raw.updatedAt === 'string' && raw.updatedAt.length === 0) { raw.updatedAt = e.updatedAt || nowIso; needs = true; }
      if (raw.owner === 'unowned' && e.owner && e.owner !== 'unowned') { raw.owner = e.owner; needs = true; }
      if ((raw.priorityTier === undefined || raw.priorityTier === null || raw.priorityTier === '') && e.priorityTier) { raw.priorityTier = e.priorityTier; needs = true; }
      // #791 F1: a sqlite row migrated before F1 has no summary, and its in-memory entry is not loader-normalized
      // either, so take the summary the JSON loader would serve (ClassificationService.normalize).
      const summary = e.semanticSummary || new ClassificationService().normalize(e).semanticSummary;
      if (!(typeof raw.semanticSummary === 'string' && raw.semanticSummary.length > 0) && summary) { raw.semanticSummary = summary; needs = true; }
      const apply = (k: keyof InstructionEntry) => {
        const onDisk = raw[k];
        const norm = (e as unknown as Record<string, unknown>)[k];
        switch (k) {
          case 'sourceHash':
            if (!(typeof onDisk === 'string' && onDisk.length > 0) && typeof norm === 'string') { raw[k] = norm; needs = true; }
            break;
          case 'owner':
            if (onDisk === 'unowned' && typeof norm === 'string' && norm !== 'unowned') { raw[k] = norm; needs = true; }
            break;
          case 'updatedAt':
            if (typeof onDisk === 'string' && onDisk.length === 0 && typeof norm === 'string' && norm.length > 0) { raw[k] = norm; needs = true; }
            break;
          case 'priorityTier':
            if ((onDisk === undefined || onDisk === null || onDisk === '') && typeof norm === 'string') { raw[k] = norm; needs = true; }
            break;
          case 'semanticSummary':
            if (!(typeof onDisk === 'string' && onDisk.length > 0) && typeof norm === 'string') { raw[k] = norm; needs = true; }
            break;
          case 'contentType':
            if (!onDisk && typeof norm === 'string') { raw[k] = norm; needs = true; }
            break;
          default: break;
        }
      };
      apply('sourceHash'); apply('owner'); apply('createdAt'); apply('updatedAt'); apply('priorityTier'); apply('semanticSummary'); apply('contentType');
      if (needs) { writeEntry(raw as unknown as InstructionEntry, { expectedRevision: revisionOf(e), mutation: 'enrich' }); rewritten++; updated.push(e.id); } else { skipped.push(e.id); }
    } catch (err) {
      const conflict = conflictFromError('enrich', err);
      if (conflict) { conflicts.push(conflict); continue; }
      const detail = (err as Error).message || 'unknown';
      errors.push({ id: e.id, error: detail });
      logAudit('enrich_entry_error', e.id, { error: detail });
    }
  }
  if (rewritten) { touchIndexVersion(); invalidate(); ensureLoaded(); }
  const resp: { rewritten: number; updated: string[]; skipped: string[]; errors?: { id: string; error: string }[]; conflicts?: RevisionConflict[] } = { rewritten, updated, skipped };
  if (errors.length) resp.errors = errors;
  if (conflicts.length) resp.conflicts = conflicts;
  if (rewritten) {
    logAudit('enrich', updated, { rewritten, skipped: skipped.length, errors: errors.length });
    attemptManifestUpdate();
  }
  return resp;
}));

registerHandler('index_repair', guard('index_repair', (p: { dryRun?: boolean } | undefined) => {
  // #642: this handler previously took `_p: unknown` and discarded its entire
  // parameter object, so a documented `dryRun: true` call performed a real
  // write -- bumping an entry's version and timestamp and rewriting its hash.
  // A preview flag that is advertised in the tool schema but never read is
  // worse than an unsupported one, because callers reasonably trust it.
  const dryRun = !!p?.dryRun;
  const st = ensureLoaded(); const toFix: { entry: InstructionEntry; actual: string; originalId: string; readRevision: number; migration?: SchemaMigrationResult }[] = [];
  for (const e of st.list) {
    const migration = migrateLegacyInstructionEntry(e as unknown as Record<string, unknown>, { source: 'index_repair' });
    const migrated = migration.entry as unknown as InstructionEntry;
    const actual = computeSourceHash(String(migrated.body || ''));
    if (migration.changed || actual !== migrated.sourceHash) toFix.push({ entry: migrated, actual, originalId: e.id, readRevision: revisionOf(e), migration: migration.changed ? migration : undefined });
  }
  const repaired: string[] = []; const errors: { id: string; error: string }[] = []; const conflicts: RevisionConflict[] = [];
  const migrationDetails: Array<Pick<SchemaMigrationResult, 'originalId' | 'id' | 'schemaVersion' | 'changes'>> = [];
  const recordMigration = (m: SchemaMigrationResult) => {
    migrationDetails.push({
      originalId: m.originalId,
      id: m.id,
      schemaVersion: m.schemaVersion,
      changes: m.changes,
    });
  };
  // #643 ask (2): a dry run has to show the proposed old/new hashes and the
  // affected ids, not just a count. Collected from the same `toFix` set the
  // real run consumes, so preview and apply are provably the same targets.
  const proposed: { id: string; originalId: string; oldHash: string; newHash: string; hashChanged: boolean; migrated: boolean }[] = [];
  for (const { entry, actual, originalId, readRevision, migration } of toFix) {
    const oldHash = entry.sourceHash || '';
    proposed.push({ id: entry.id, originalId, oldHash, newHash: actual, hashChanged: oldHash !== actual, migrated: !!migration });
    if (dryRun) {
      if (migration) recordMigration(migration);
      continue;
    }
    try {
      const updated = { ...entry, sourceHash: actual, updatedAt: new Date().toISOString() };
      // A migration that renames the id writes a new record: it must not exist yet (0).
      writeEntry(updated as InstructionEntry, { expectedRevision: entry.id === originalId ? readRevision : 0, mutation: 'repair' });
      if (entry.id !== originalId) removeEntry(originalId);
      if (migration) recordMigration(migration);
      repaired.push(entry.id);
    } catch (err) {
      const conflict = conflictFromError('repair', err);
      if (conflict) { conflicts.push(conflict); continue; }
      const detail = (err as Error).message || 'unknown';
      errors.push({ id: entry.id, error: detail });
      logAudit('repair_entry_error', entry.id, { error: detail });
    }
  }

  // Repair skipped files: scan disk for .json files not in the loaded index (#207)
  const skippedRepaired: string[] = []; const skippedErrors: { id: string; error: string }[] = [];
  const wouldRepairSkipped: string[] = [];
  // #746: under sqlite the DB is the only source of truth (#683). A dir file the
  // index doesn't hold is a purged, archived or never-imported copy, and writing
  // it (expectedRevision 0) re-creates the entry as active. index_import brings
  // files in and reports conflicts; this pass doesn't run.
  const sqliteBackend = getRuntimeConfig().storage?.backend === 'sqlite';
  try {
    const dir = getInstructionsDir();
    // Exclude internal manifest (_*) and bootstrap gating state files. These
    // are runtime bookkeeping owned by bootstrapGating.ts, not instructions.
    // Without this filter they surface as 'missing required fields' noise in
    // every index_repair response. RCA 2026-05-07.
    const STATE_FILES = new Set(['bootstrap.confirmed.json', 'bootstrap.pending.json']);
    const diskFiles = sqliteBackend ? [] : fs.readdirSync(dir).filter(f => f.endsWith('.json') && !f.startsWith('_') && !STATE_FILES.has(f));
    // Use the compiled-in schema property set so disk-resident vs static-import
    // schemas can never diverge (review #211 finding 9).
    const schemaProps = getSchemaPropertyNames();

    for (const file of diskFiles) {
      const id = file.replace(/\.json$/, '');
      if (st.byId.has(id)) continue; // already loaded, not skipped
      const filePath = path.join(dir, file);
      try {
        const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
        if (!looksLikeInstruction(raw)) { continue; }
        // The revision this scan read. Under SQLite an unloaded file has no row, so the store sees none (0).
        const readRevision = sqliteBackend ? 0 : revisionOf(raw as unknown as InstructionEntry);

        const keys = Object.keys(raw);
        let stripped = false;
        if (schemaProps.size) {
          for (const key of keys) {
            if (!schemaProps.has(key)) { delete raw[key]; stripped = true; }
          }
        }
        const migration = migrateLegacyInstructionEntry(raw, { source: 'index_repair' });
        const migrated = migration.entry;
        if (stripped || migration.changed) {
          migrated.sourceHash = computeSourceHash(String(migrated.body));
          migrated.updatedAt = new Date().toISOString();
          migrateInstructionRecord(migrated);
          const diskCheck = validateForDisk(migrated);
          if (!diskCheck.valid) {
            skippedErrors.push({ id, error: sanitizeErrorDetail(`schema validation failed: ${(diskCheck.errors || []).join('; ')}`) || 'schema validation failed' });
            continue;
          }
          const resolvedId = typeof migrated.id === 'string' ? migrated.id : id;
          if (migration.changed) recordMigration(migration);
          // #642: the skipped-file scan is a second write path in this handler.
          // Guarding only the loop above would still let a "dry run" rewrite
          // every unloaded file on disk.
          if (dryRun) { wouldRepairSkipped.push(resolvedId); continue; }
          try {
            writeEntry(migrated as unknown as InstructionEntry, { expectedRevision: resolvedId === id ? readRevision : 0, mutation: 'repair' });
          } catch (err) {
            const conflict = conflictFromError('repair', err);
            if (conflict) { conflicts.push(conflict); continue; }
            throw err;
          }
          if (typeof migrated.id === 'string' && migrated.id !== id) {
            try { removeEntry(id); } catch { /* old skipped file may already be absent in non-JSON stores */ }
          }
          skippedRepaired.push(resolvedId);
        }
      } catch (err) {
        // Sanitize the raw error before returning to the client (review #211 finding 6).
        skippedErrors.push({ id, error: sanitizeErrorDetail((err as Error).message) || 'unknown' });
      }
    }
  } catch (err) {
    errors.push({ id: '__disk_scan__', error: sanitizeErrorDetail(`skipped-file scan failed: ${(err as Error).message || 'unknown'}`) || 'skipped-file scan failed' });
  }

  const allRepaired = [...repaired, ...skippedRepaired];
  // In dry-run mode both arrays are empty by construction, so every mutating
  // tail step below is naturally skipped: no reload, no audit record, no
  // manifest rewrite.
  if (allRepaired.length) { touchIndexVersion(); invalidate(); ensureLoaded(); }
  const resp: Record<string, unknown> = {
    dryRun,
    repaired: allRepaired.length, updated: repaired, skippedRepaired, errors: [...errors, ...skippedErrors], migrationCount: migrationDetails.length, migrationDetails
  };
  if (conflicts.length) resp.conflicts = conflicts;
  if (sqliteBackend) resp.skippedFileScan = SQLITE_DIR_SCAN_SKIPPED;
  if (dryRun) {
    resp.wouldRepair = proposed.length + wouldRepairSkipped.length;
    resp.wouldRepairIds = proposed.map(pr => pr.id);
    resp.wouldRepairSkippedIds = wouldRepairSkipped;
    resp.proposed = proposed;
  }
  if (allRepaired.length) { logAudit('repair', allRepaired, { repaired: allRepaired.length, skippedRepaired: skippedRepaired.length, errors: errors.length + skippedErrors.length, migrationCount: migrationDetails.length }); attemptManifestUpdate(); }
  return resp;
}));

function groomBackup(ids: string[]): string {
  return backupInstructionsDir(ids); // #867 S1: must hold every id about to go
}

export interface GroomRecommendation { id: string; reason: 'outdated-signal'; count: number; lastSignal?: string }

/**
 * Entries that usage signals say may need retiring, reported -- never applied.
 *
 * #680: `outdated` used to set `requirement=deprecated` from a single
 * last-write-wins `lastSignal`. The ruling is to auto-deprecate only when the
 * stored data can show >= 2 INDEPENDENT `outdated` signals, and it cannot:
 * signal events are recorded as `{ signal, ts, comment? }` with no agent or
 * session identity, and the SQLite usage table keeps only `last_signal`. One
 * caller invoking usage_track twice looks exactly like two callers. So groom
 * reports the entry and a human (or index_governanceUpdate) decides.
 *
 * `count` is the number of DISTINCT `outdated` events visible in the retained
 * history (newest SIGNAL_HISTORY_CAP events, de-duplicated by
 * mergeSignalHistory), floored at 1 when only `lastSignal` survives. It counts
 * events, not callers.
 */
function collectSignalRecommendations(entries: Iterable<InstructionEntry>, exclude: Set<string>): GroomRecommendation[] {
  const usageSnap = loadUsageSnapshot() as Record<string, { lastSignal?: string; signalHistory?: SignalHistoryItem[] }>;
  const out: GroomRecommendation[] = [];
  for (const e of entries) {
    if (exclude.has(e.id) || e.requirement === 'deprecated') continue;
    const rec = usageSnap[e.id];
    const history = mergeSignalHistory(e.signalHistory, rec?.signalHistory);
    let count = history.filter(h => h.signal === 'outdated').length;
    if (count === 0 && rec?.lastSignal === 'outdated') count = 1;
    if (count === 0) continue;
    const r: GroomRecommendation = { id: e.id, reason: 'outdated-signal', count };
    if (rec?.lastSignal) r.lastSignal = rec.lastSignal;
    out.push(r);
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

function resolveArchiveLocation(): string {
  const cfg = getRuntimeConfig();
  const backend = (cfg.storage?.backend as string) || 'json';
  if (backend === 'sqlite') return 'sqlite:instructions_archive';
  return `json:${path.join(getInstructionsDir(), '.archive')}`;
}

registerHandler('index_groom', guard('index_groom', (p: { ids?: string[]; force?: boolean; mode?: { dryRun?: boolean; removeDeprecated?: boolean; mergeDuplicates?: boolean; purgeLegacyScopes?: boolean; remapCategories?: boolean; purgeArchive?: boolean } }) => {
  const mode = p.mode || {}; const dryRun = !!mode.dryRun; const removeDeprecated = !!mode.removeDeprecated; const mergeDuplicates = !!mode.mergeDuplicates; const purgeLegacyScopes = !!mode.purgeLegacyScopes; const remapCategories = !!mode.remapCategories; const purgeArchive = !!mode.purgeArchive;

  // ────────── mode.purgeArchive path ──────────
  if (purgeArchive) {
    if (removeDeprecated || mergeDuplicates || purgeLegacyScopes || remapCategories) {
      throw new Error('mode.purgeArchive cannot be combined with retirement flags (removeDeprecated, mergeDuplicates, purgeLegacyScopes, remapCategories)');
    }
    const gateReason = mutationGatedReason();
    if (gateReason) throw new Error(`mutation_gated: ${gateReason}`);
    const refused = refuseInvalidIds('index_groom', p.ids);
    if (refused) return refused;
    const cfg = getRuntimeConfig();
    const maxBulk = cfg.mutation.maxBulkDelete;
    const targetIds = Array.isArray(p.ids) && p.ids.length > 0
      ? p.ids
      : listArchivedEntries().map(a => a.id);
    if (targetIds.length > maxBulk && !p.force) {
      throw new Error(`bulk_limit_exceeded: ${targetIds.length} > ${maxBulk}; set force=true to proceed`);
    }
    const purgeResp: Record<string, unknown> = { dryRun, mode: 'purgeArchive', purgeArchive: true };
    if (dryRun) {
      const validIds = targetIds.filter(id => !!getArchivedEntry(id));
      purgeResp.wouldPurge = validIds.length;
      purgeResp.wouldPurgeIds = validIds;
      const store = getStoreForWrite(getInstructionsDir());
      purgeResp.historyWouldErase = Object.fromEntries(validIds.map(id => [id, historyCount(store, id)]));
      return purgeResp;
    }
    let backupZip: string | undefined;
    if (cfg.mutation.backupBeforeBulkDelete && targetIds.length > 0) {
      try { backupZip = groomBackup(targetIds); logAudit(AUDIT_ACTIONS.PURGE_BACKUP, undefined, { backupZip, count: targetIds.length, source: 'groom' }); }
      catch (err) {
        // #867 S1: no backup, no purge (index_remove and index_purgeArchive already abort here).
        logAudit(AUDIT_ACTIONS.PURGE_BACKUP_FAILED, undefined, { error: (err as Error).message, source: 'groom' });
        return { ...purgeResp, purged: 0, purgedIds: [], purgeErrors: [{ id: '', error: `Purge aborted: pre-mutation backup failed: ${(err as Error).message}` }], backupFailed: true };
      }
    }
    const purged: string[] = []; const purgeErrors: { id: string; error: string }[] = [];
    // Epic #668 S7 (§8.1): report the erasure like index_purgeArchive does.
    const historyErased: Record<string, number> = {};
    let verified = true;
    for (const id of targetIds) {
      try {
        const present = !!getArchivedEntry(id);
        if (!present) { purgeErrors.push({ id, error: 'not_found_in_archive' }); continue; }
        const erasure = purgeEntry(id);
        purged.push(id);
        historyErased[id] = erasure.erased;
        verified &&= erasure.verified;
        logAudit(AUDIT_ACTIONS.PURGE, [id], { source: 'groom', historyErased: erasure.erased, eventsErased: erasure.events, verified: erasure.verified });
      } catch (err) {
        purgeErrors.push({ id, error: (err as Error).message || String(err) });
      }
    }
    if (purged.length) { touchIndexVersion(); invalidate(); ensureLoaded(); attemptManifestUpdate(); }
    purgeResp.purged = purged.length;
    purgeResp.purgedIds = purged;
    purgeResp.historyErased = historyErased;
    purgeResp.verified = verified;
    if (purgeErrors.length) purgeResp.purgeErrors = purgeErrors;
    if (backupZip) purgeResp.backupZip = backupZip;
    return purgeResp;
  }

  const stBefore = ensureLoaded(); const previousHash = stBefore.hash; const scanned = stBefore.list.length; let repairedHashes = 0, normalizedCategories = 0, deprecatedRemoved = 0, duplicatesMerged = 0, filesRewritten = 0, purgedScopes = 0, migrated = 0, remappedCategories = 0; const notes: string[] = []; const byId = new Map<string, InstructionEntry>(); stBefore.list.forEach(e => byId.set(e.id, { ...e })); const updated = new Set<string>();
  for (const e of byId.values()) { const migrationResult = migrateInstructionRecord(e as unknown as Record<string, unknown>); if (migrationResult.changed) { migrated++; updated.add(e.id); } }
  // #680: usage signals never mutate entries here. This block used to rewrite
  // `priority` from the last-write-wins `lastSignal` with the signs inverted
  // (lower priority = more important, so `helpful` demoted and `not-relevant`
  // promoted), and because `lastSignal` is never consumed every groom applied
  // it again. Priority is an authored field; a bounded, query-time prior is
  // #662's job. `outdated` is reported via `recommendations` (see
  // collectSignalRecommendations). `signalApplied` stays in the response for
  // contract compatibility and is always 0.
  const signalApplied = 0;
  for (const e of byId.values()) {
    const normCats = normalizeCategories(e.categories || []);
    if (JSON.stringify(normCats) !== JSON.stringify(e.categories)) { e.categories = normCats; normalizedCategories++; e.updatedAt = new Date().toISOString(); updated.add(e.id); }
  }
  // Dangling link cleanup (spec 511, V3): remove links whose targets are not in
  // the active index AND not in the archive.
  let danglingLinksRemoved = 0;
  const danglingLinkDetails: Array<{ id: string; target: string; rel: string }> = [];
  for (const e of byId.values()) {
    if (!Array.isArray(e.links) || !e.links.length) continue;
    const before = e.links.length;
    const kept = e.links.filter(link => {
      if (byId.has(link.target)) return true;
      if (getArchivedEntry(link.target)) return true;
      danglingLinkDetails.push({ id: e.id, target: link.target, rel: link.rel || 'related' });
      return false;
    });
    if (kept.length < before) {
      e.links = kept.length > 0 ? kept : undefined;
      danglingLinksRemoved += before - kept.length;
      e.updatedAt = new Date().toISOString();
      updated.add(e.id);
    }
  }
  const duplicateBodies = new Set<string>();
  if (mergeDuplicates) { const groups = new Map<string, InstructionEntry[]>(); for (const e of byId.values()) { const key = e.sourceHash || computeSourceHash(e.body); const arr = groups.get(key) || []; arr.push(e); groups.set(key, arr); } for (const group of groups.values()) { if (group.length <= 1) continue; let primary = group[0]; for (const candidate of group) { if (candidate.createdAt && primary.createdAt) { if (candidate.createdAt < primary.createdAt) primary = candidate; } else if (!primary.createdAt && candidate.createdAt) { primary = candidate; } else if (candidate.id < primary.id) { primary = candidate; } } for (const dup of group) { if (dup.id === primary.id) continue; if (dup.priority < primary.priority) { primary.priority = dup.priority; updated.add(primary.id); } if (typeof dup.riskScore === 'number') { if (typeof primary.riskScore !== 'number' || dup.riskScore > primary.riskScore) { primary.riskScore = dup.riskScore; updated.add(primary.id); } } const mergedCats = Array.from(new Set([...(primary.categories || []), ...(dup.categories || [])])).sort(); if (JSON.stringify(mergedCats) !== JSON.stringify(primary.categories)) { primary.categories = mergedCats; updated.add(primary.id); } if (removeDeprecated) { duplicateBodies.add(dup.id); } else { if (dup.deprecatedBy !== primary.id) { dup.deprecatedBy = primary.id; dup.requirement = 'deprecated'; dup.updatedAt = new Date().toISOString(); updated.add(dup.id); } } duplicatesMerged++; } } }
  const archiveReasonById = new Map<string, ArchiveReason>();
  const restoreEligibleById = new Map<string, boolean>();
  const toRetire: string[] = [];
  if (removeDeprecated) {
    for (const e of byId.values()) {
      if (e.deprecatedBy && byId.has(e.deprecatedBy)) {
        toRetire.push(e.id);
        archiveReasonById.set(e.id, 'superseded');
        restoreEligibleById.set(e.id, true);
      }
    }
    for (const id of duplicateBodies) {
      if (!toRetire.includes(id)) {
        toRetire.push(id);
        archiveReasonById.set(id, 'duplicate-merge');
        restoreEligibleById.set(id, false);
      } else {
        // duplicate also matched deprecatedBy path — prefer duplicate-merge classification
        archiveReasonById.set(id, 'duplicate-merge');
        restoreEligibleById.set(id, false);
      }
    }
  }
  if (purgeLegacyScopes) {
    for (const e of byId.values()) {
      try {
        const cats = e.categories;
        if (Array.isArray(cats)) {
          const legacyTokens = cats.filter(c => typeof c === 'string' && /^scope:(workspace|user|team):/.test(c));
          if (legacyTokens.length) {
            purgedScopes += legacyTokens.length;
            updated.add(e.id);
            if (!toRetire.includes(e.id)) {
              toRetire.push(e.id);
              archiveReasonById.set(e.id, 'legacy-scope');
              restoreEligibleById.set(e.id, true);
            }
          }
        }
      } catch (err) { notes.push(`purgeLegacyScopes-failed:${e.id}:${(err as Error).message || String(err)}`); }
    }
    if (dryRun && purgedScopes) notes.push(`would-purge:${purgedScopes}`);
  }
  if (remapCategories) { for (const e of byId.values()) { if (e.primaryCategory && e.primaryCategory !== 'uncategorized') continue; const derived = deriveCategory(e.id); if (derived === 'Other') continue; const slug = slugifyCategory(derived); if (!slug) continue; e.primaryCategory = slug; if (!e.categories.includes(slug)) { e.categories = [...e.categories, slug].sort(); } e.updatedAt = new Date().toISOString(); remappedCategories++; updated.add(e.id); } }
  { for (const e of byId.values()) { const storedHash = e.sourceHash || ''; const actualHash = computeSourceHash(e.body); if (storedHash !== actualHash) { e.sourceHash = actualHash; repairedHashes++; e.updatedAt = new Date().toISOString(); updated.add(e.id); } } }
  deprecatedRemoved = toRetire.length;
  const recommendations = collectSignalRecommendations(byId.values(), new Set(toRetire));
  const errors: { id: string; error: string }[] = [];
  const conflicts: RevisionConflict[] = [];
  const archiveErrors: { id: string; error: string }[] = [];
  const archivedIds: string[] = [];
  const archivedAt = new Date().toISOString();
  if (!dryRun) {
    for (const id of toRetire) { byId.delete(id); }
    for (const id of updated) {
      if (!byId.has(id)) continue;
      const e = byId.get(id)!;
      try { writeEntry(e, { expectedRevision: revisionOf(e), mutation: 'groom' }); filesRewritten++; }
      catch (err) {
        const conflict = conflictFromError('groom', err);
        if (conflict) { conflicts.push(conflict); continue; }
        const detail = (err as Error).message || String(err);
        errors.push({ id, error: `write-failed: ${detail}` });
        notes.push(`write-failed:${id}:${detail}`);
        logAudit('groom_entry_error', id, { error: detail, operation: 'write' });
      }
    }
    for (const id of toRetire) {
      try {
        const reason = archiveReasonById.get(id) || 'deprecated';
        const restoreEligible = restoreEligibleById.get(id) !== false;
        archiveEntry(id, {
          archiveReason: reason,
          archiveSource: 'groom',
          archivedBy: 'index_groom',
          archivedAt,
          restoreEligible,
        });
        archivedIds.push(id);
        logAudit(AUDIT_ACTIONS.ARCHIVE, [id], { reason, source: 'groom', restoreEligible });
      } catch (err) {
        const detail = (err as Error).message || String(err);
        archiveErrors.push({ id, error: detail });
        notes.push(`archive-failed:${id}:${detail}`);
        logAudit('groom_entry_error', id, { error: detail, operation: 'archive' });
      }
    }
    if (updated.size || toRetire.length) { touchIndexVersion(); invalidate(); ensureLoaded(); }
  } else {
    if (updated.size) notes.push(`would-rewrite:${updated.size}`);
    if (toRetire.length) notes.push(`would-archive:${toRetire.length}`);
  }
  const stAfter = ensureLoaded();
  const resp: Record<string, unknown> = { previousHash, hash: stAfter.hash, scanned, repairedHashes, normalizedCategories, deprecatedRemoved, duplicatesMerged, signalApplied, filesRewritten, purgedScopes, migrated, remappedCategories, danglingLinksRemoved, dryRun, notes, recommendations };
  if (danglingLinkDetails.length) resp.danglingLinkDetails = danglingLinkDetails;
  if (errors.length) resp.errors = errors;
  if (conflicts.length) resp.conflicts = conflicts;
  if (dryRun) {
    resp.wouldArchive = toRetire.length;
    resp.wouldArchiveIds = [...toRetire];
  } else {
    resp.archived = archivedIds.length;
    resp.archivedIds = archivedIds;
    if (archiveErrors.length) resp.archiveErrors = archiveErrors;
    resp.archiveLocation = resolveArchiveLocation();
  }
  if (!dryRun && (repairedHashes || normalizedCategories || deprecatedRemoved || duplicatesMerged || filesRewritten || purgedScopes || migrated || remappedCategories || danglingLinksRemoved)) {
    logAudit('groom', undefined, { repairedHashes, normalizedCategories, deprecatedRemoved, duplicatesMerged, signalApplied, filesRewritten, purgedScopes, migrated, remappedCategories, danglingLinksRemoved, errors: errors.length, archived: archivedIds.length, archiveErrors: archiveErrors.length, recommendations: recommendations.length });
    attemptManifestUpdate();
  }
  return resp;
}));

registerHandler('index_normalize', guard('index_normalize', (p: { dryRun?: boolean; forceCanonical?: boolean }) => {
  const dryRun = !!p?.dryRun;
  const forceCanonical = !!p?.forceCanonical;
  const instructionsCfg = getRuntimeConfig().instructions;
  const base = getInstructionsDir();
  // #746: under sqlite neither dir is the catalog, and a file's write would land
  // over the row (devinstructions always passes CAS: it is checked against the
  // row's own revision). Only the store pass below runs.
  const sqliteBackend = getRuntimeConfig().storage?.backend === 'sqlite';
  const dirs = sqliteBackend ? [] : [base, path.join(process.cwd(), 'devinstructions')].filter(d => { try { fs.accessSync(d); return true; } catch { return false; } });
  let scanned = 0, changed = 0, fixedHash = 0, fixedVersion = 0, fixedTier = 0, addedTimestamps = 0, addedContentType = 0; const updatedIds: string[] = []; const errors: { id: string; error: string }[] = []; const conflicts: RevisionConflict[] = [];
  const scannedIds = new Set<string>();
  // A file outside the catalog dir (devinstructions) is written into the catalog,
  // so its precondition is the catalog's own copy of that id, or none (0).
  const catalogRevision = (id: unknown): number => { const cur = typeof id === 'string' ? ensureLoaded().byId.get(id) : undefined; return cur ? revisionOf(cur) : 0; };
  const normalizeWrite = (rec: Record<string, unknown>, expectedRevision: number, id: string): boolean => {
    if (dryRun) return true;
    try { writeEntry(rec as unknown as InstructionEntry, { expectedRevision, mutation: 'normalize' }); return true; }
    catch (err) {
      const conflict = conflictFromError('normalize', err);
      if (conflict) conflicts.push(conflict);
      else errors.push({ id, error: `write-failed: ${(err as Error).message || String(err)}` });
      return false;
    }
  };
  const SEMVER = /^\d+\.\d+\.\d+(?:[-+].*)?$/;
  for (const dir of dirs) {
    let files: string[] = [];
    try { files = fs.readdirSync(dir).filter(f => f.endsWith('.json') && !f.startsWith('_')); } catch { continue; }
    for (const f of files) {
      scanned++;
      const full = path.join(dir, f);
      let raw: string; try { raw = fs.readFileSync(full, 'utf8'); } catch { continue; }
      let data: unknown; try { data = JSON.parse(raw); } catch { continue; }
      if (!data || typeof data !== 'object') continue;
      let modified = false;
      const rec = data as Record<string, unknown>;
      if (typeof rec.id === 'string') scannedIds.add(rec.id);
      const readRevision = dir === base ? revisionOf(rec as unknown as InstructionEntry) : catalogRevision(rec.id);
      const body = typeof rec.body === 'string' ? rec.body : '';
      if (body) {
        const useCanonical = forceCanonical || !instructionsCfg.canonicalDisable;
        const actual = useCanonical ? canonicalHashBody(body) : crypto.createHash('sha256').update(body, 'utf8').digest('hex');
        if (rec.sourceHash !== actual) { rec.sourceHash = actual; modified = true; fixedHash++; }
      }
      if (!rec.contentType || typeof rec.contentType !== 'string' || rec.contentType.length === 0) { rec.contentType = 'instruction'; modified = true; addedContentType++; }
      if (!rec.version || typeof rec.version !== 'string' || !SEMVER.test(rec.version)) { rec.version = '1.0.0'; modified = true; fixedVersion++; }
      if (rec.priorityTier) {
        const upper = String(rec.priorityTier).toUpperCase();
        if ((PRIORITY_TIERS as readonly string[]).includes(upper) && upper !== rec.priorityTier) { rec.priorityTier = upper; modified = true; fixedTier++; }
      }
      const nowIso = new Date().toISOString();
      if (!rec.createdAt) { rec.createdAt = nowIso; modified = true; addedTimestamps++; }
      if (!rec.updatedAt) { rec.updatedAt = nowIso; modified = true; addedTimestamps++; }
      if (modified) {
        if (!normalizeWrite(rec, readRevision, path.basename(full, '.json'))) continue;
        changed++; updatedIds.push(path.basename(full, '.json'));
      }
    }
  }
  // Store fallback: process entries from in-memory store not already scanned from disk
  {
    const stNorm = ensureLoaded();
    for (const entry of stNorm.list) {
      if (scannedIds.has(entry.id)) continue;
      scanned++;
      let modified = false;
      const rec = { ...entry } as Record<string, unknown>;
      const body = typeof rec.body === 'string' ? rec.body : '';
      if (body) {
        const useCanonical = forceCanonical || !instructionsCfg.canonicalDisable;
        const actual = useCanonical ? canonicalHashBody(body) : crypto.createHash('sha256').update(body, 'utf8').digest('hex');
        if (rec.sourceHash !== actual) { rec.sourceHash = actual; modified = true; fixedHash++; }
      }
      if (!rec.contentType || typeof rec.contentType !== 'string' || (rec.contentType as string).length === 0) { rec.contentType = 'instruction'; modified = true; addedContentType++; }
      if (!rec.version || typeof rec.version !== 'string' || !SEMVER.test(rec.version as string)) { rec.version = '1.0.0'; modified = true; fixedVersion++; }
      if (rec.priorityTier) {
        const upper = String(rec.priorityTier).toUpperCase();
        if ((PRIORITY_TIERS as readonly string[]).includes(upper) && upper !== rec.priorityTier) { rec.priorityTier = upper; modified = true; fixedTier++; }
      }
      const nowIso = new Date().toISOString();
      if (!rec.createdAt) { rec.createdAt = nowIso; modified = true; addedTimestamps++; }
      if (!rec.updatedAt) { rec.updatedAt = nowIso; modified = true; addedTimestamps++; }
      if (modified) {
        if (!normalizeWrite(rec, revisionOf(entry), entry.id)) continue;
        changed++; updatedIds.push(entry.id);
      }
    }
  }
  if (changed && !dryRun) {
    try { touchIndexVersion(); invalidate(); ensureLoaded(); } catch (err) { logAudit('normalize_reload_error', undefined, { error: (err as Error).message }); }
    try { attemptManifestUpdate(); } catch (err) { logAudit('normalize_manifest_error', undefined, { error: (err as Error).message }); }
  }
  const normalizeResp: Record<string, unknown> = { scanned, changed, fixedHash, fixedVersion, fixedTier, addedTimestamps, addedContentType, dryRun, updated: updatedIds };
  if (errors.length) normalizeResp.errors = errors;
  if (conflicts.length) normalizeResp.conflicts = conflicts;
  if (sqliteBackend) normalizeResp.dirScan = SQLITE_DIR_SCAN_SKIPPED;
  return normalizeResp;
}));

// usage_flush (mutation)
registerHandler('usage_flush', guard('usage_flush', () => ({ flushed: true })));

export {};
