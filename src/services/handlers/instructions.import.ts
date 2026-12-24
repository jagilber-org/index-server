import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

import { InstructionEntry } from '../../models/instruction';

import { registerHandler } from '../../server/registry';
import { beginBulkMutation, endBulkMutation, ensureLoadedAsync, getInstructionsDir, invalidate, touchIndexVersion, writeEntryAsync } from '../indexContext';
import { incrementCounter } from '../features';
import { SCHEMA_VERSION } from '../../versioning/schemaVersion';
import { revisionOf } from '../storage/contentRevision';
import { revisionConflictFromError, revisionFailureFromError } from './revisionPrecondition';
import { ClassificationService } from '../classificationService';
import { resolveOwner } from '../ownershipService';
import { governanceDenylistError, isGovernanceDeniedId } from '../governanceDenylist';
import { validateInstructionInputSurface, validateInstructionRecord } from '../instructionRecordValidation';
import { isInstructionValidationError } from '../instructionRecordValidation';
import { splitEntry } from '../../schemas/instructionSchema';
import { logAudit } from '../auditLog';
import { logInfo, logError, log } from '../logger';
import { getRuntimeConfig } from '../../config/runtimeConfig';
import { attemptManifestUpdate } from '../manifestManager';
import { migrateLegacyInstructionEntry, SchemaMigrationResult } from '../schemaMigrationService';
import { importRevisionHistory } from '../revisionExchange';
import { getStoreForWrite } from '../storage/storeHandles';

import { guard, ImportEntry, normalizeInputCategories, IMPORT_GOVERNANCE_KEYS, applyGovernanceKeys, validateLinks, isCallerInstructionId } from './instructions.shared';

// Structured WARN without auto-attached call stack: the log-hygiene gate
// (scripts/crawl-logs.mjs) treats WARN-with-stack as a budget violation
// (max-stack-warn=5). Use log('WARN', ...) directly with serialized detail
// so per-entry import rejections stay structured but stackless.
const warnStruct = (msg: string, detail?: unknown) =>
  log('WARN', msg, { detail: detail === undefined ? undefined : typeof detail === 'string' ? detail : JSON.stringify(detail) });

/** Real path of `p` when it exists, else null. Resolves symlinks and junctions. */
function realPathOrNull(p: string): string | null {
  try { return fs.realpathSync.native(p); } catch { return null; }
}

function isWithin(candidate: string, roots: string[]): boolean {
  return roots.some(root => candidate === root || candidate.startsWith(root.endsWith(path.sep) ? root : root + path.sep));
}

/**
 * Validate that a path falls within the allowed base directories (cwd or the
 * configured data dir), both as spelled AND after resolving links (#867 F004):
 * a symlink or junction under an allowed root that points elsewhere used to
 * pass the lexical check and let the import read the files behind it.
 */
function isPathAllowed(resolved: string): boolean {
  const cwd = process.cwd();
  const config = getRuntimeConfig();
  const dataDir = config.index.baseDir || cwd;
  const lexicalRoots = [path.resolve(cwd), path.resolve(dataDir)];
  const normalizedResolved = path.resolve(resolved);
  if (!isWithin(normalizedResolved, lexicalRoots)) return false;
  const real = realPathOrNull(normalizedResolved);
  if (real === null) return true; // does not exist: the caller reports not-found
  const realRoots = lexicalRoots.map(r => realPathOrNull(r) ?? r);
  return isWithin(real, realRoots);
}

function parseInlineEntries(rawEntries: string): { entries?: ImportEntry[]; error?: { error: string; detail?: string } } {
  const trimmed = rawEntries.trim();
  if (!(trimmed.startsWith('[') && trimmed.endsWith(']'))) return {};
  try {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) return { error: { error: 'entries JSON must contain an array' } };
    return { entries: parsed as ImportEntry[] };
  } catch (e) {
    return { error: { error: 'entries JSON parse error', detail: (e as Error).message } };
  }
}

/**
 * Epic #668 S9: `history: true` imports the §12 revision-export document and
 * nothing else (revisionExchange.ts holds the checks and the collision table).
 * `mode` is ignored: the §12 table governs. Refusals are `errors` whose
 * `error` starts with its code, as the entry import reports them (R10).
 * One audit row per accepted item (id and counts, never content), none for a
 * refused or skipped item (A-5).
 */
async function importHistory(doc: unknown): Promise<Record<string, unknown>> {
  const dir = getInstructionsDir();
  const result = importRevisionHistory(getStoreForWrite(dir), doc, id => isCallerInstructionId(id, dir));
  if ('error' in result) { warnStruct('[import] rejected', { reason: 'not-a-history-document' }); return result; }
  touchIndexVersion(); invalidate();
  const st = await ensureLoadedAsync();
  const { accepted, ...summary } = result;
  for (const a of accepted) logAudit('import', a.id, { history: true, outcome: a.outcome, revisions: a.revisions, events: a.events, contentRevision: a.contentRevision });
  if (summary.errors.length) warnStruct('[import] history complete with errors', { imported: summary.imported, overwritten: summary.overwritten, skipped: summary.skipped, errorIds: summary.errors.map(e => e.id) });
  else logInfo('[import] history complete', { imported: summary.imported, overwritten: summary.overwritten, skipped: summary.skipped });
  attemptManifestUpdate();
  return { hash: st.hash, ...summary };
}

registerHandler('index_import', guard('index_import', async (p: { entries?: ImportEntry[] | string; source?: string; mode?: 'skip' | 'overwrite'; history?: boolean }) => {
  if (p.history === true) return importHistory(p.entries);
  let entries: ImportEntry[];
  const mode = p.mode || 'skip';
  // Source-type breadcrumb for observability: agents currently get a silent
  // { error: ... } back on top-level failures (path-blocked, parse errors,
  // missing files). Without these explicit WARN logs the only signal is the
  // RPC response, which dashboards/tails never see (RCA 2026-05-01 dev 8687).
  const sourceType = Array.isArray(p.entries)
    ? 'inline-array'
    : typeof p.entries === 'string'
      ? 'inline-or-file'
      : typeof p.source === 'string'
        ? 'directory'
        : 'none';
  const inlineCount = Array.isArray(p.entries) ? p.entries.length : undefined;
  logInfo('[import] start', { mode, sourceType, inlineCount, source: typeof p.source === 'string' ? p.source : undefined });
  if (Array.isArray(p.entries)) {
    entries = p.entries;
  } else if (typeof p.entries === 'string') {
    const inlineEntries = parseInlineEntries(p.entries);
    if (inlineEntries.error) { warnStruct('[import] rejected', { reason: 'inline-parse-error', detail: inlineEntries.error }); return inlineEntries.error; }
    if (inlineEntries.entries) {
      entries = inlineEntries.entries;
    } else {
      const filePath = path.resolve(p.entries);
      if (!isPathAllowed(filePath)) { warnStruct('[import] rejected', { reason: 'path-not-allowed', path: filePath }); return { error: 'entries path is outside allowed directories', path: filePath }; }
      if (!fs.existsSync(filePath)) { warnStruct('[import] rejected', { reason: 'entries-file-not-found', path: filePath }); return { error: 'entries file not found', path: filePath }; }
      try {
        const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (!Array.isArray(raw)) { warnStruct('[import] rejected', { reason: 'entries-file-not-array', path: filePath }); return { error: 'entries file must contain a JSON array', path: filePath }; }
        entries = raw as ImportEntry[];
      } catch (e) { warnStruct('[import] rejected', { reason: 'entries-file-parse-error', path: filePath, detail: (e as Error).message }); return { error: 'entries file parse error', path: filePath, detail: (e as Error).message }; }
    }
  } else if (typeof p.source === 'string') {
    const dirPath = path.resolve(p.source);
    if (!isPathAllowed(dirPath)) { warnStruct('[import] rejected', { reason: 'source-not-allowed', path: dirPath }); return { error: 'source path is outside allowed directories', path: dirPath }; }
    if (!fs.existsSync(dirPath)) { warnStruct('[import] rejected', { reason: 'source-not-found', path: dirPath }); return { error: 'source directory not found', path: dirPath }; }
    let stat: fs.Stats;
    try { stat = fs.statSync(dirPath); } catch (e) { warnStruct('[import] rejected', { reason: 'source-inaccessible', path: dirPath, detail: (e as Error).message }); return { error: 'source path inaccessible', path: dirPath, detail: (e as Error).message }; }
    if (!stat.isDirectory()) { warnStruct('[import] rejected', { reason: 'source-not-directory', path: dirPath }); return { error: 'source path is not a directory', path: dirPath }; }
    const files = fs.readdirSync(dirPath).filter(f => f.endsWith('.json') && !f.startsWith('_'));
    entries = [];
    for (const fname of files) {
      const fpath = path.join(dirPath, fname);
      // A child that is a link to a file outside the allowed roots is skipped (#867 F004).
      if (!isPathAllowed(fpath)) { warnStruct('[import] file skipped (outside allowed directories)', { file: fname }); continue; }
      try {
        const parsed = JSON.parse(fs.readFileSync(fpath, 'utf8'));
        if (parsed && typeof parsed === 'object' && parsed.id) entries.push(parsed as ImportEntry);
      } catch (e) { warnStruct('[import] file skipped (parse error)', { file: fname, detail: (e as Error).message }); }
    }
  } else {
    entries = [];
  }
  if (!entries.length) { warnStruct('[import] rejected', { reason: 'no-entries' }); return { error: 'no entries' }; }
  const dir = getInstructionsDir(); if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const instructionsCfg = getRuntimeConfig().instructions;
  let imported = 0, skipped = 0, overwritten = 0; const errors: { id: string; error: string }[] = []; const classifier = new ClassificationService();
  // Aggregate counts of server-managed fields we silently dropped from caller-supplied
  // entries. Reported back so callers can see the implicit normalisation. The split is
  // driven by SERVER_MANAGED_KEYS (annotated x-fieldClass on the canonical schema), so
  // export→import is naturally round-trippable: server-owned timestamps/hashes are
  // partitioned out of the input contract before validation.
  const stripped: Record<string, number> = {};
  const skippedIds = new Set<string>();
  const writtenIds: string[] = [];
  const overwrittenIds = new Set<string>();
  const createdIds = new Set<string>();
  const migrationDetails: Array<Pick<SchemaMigrationResult, 'originalId' | 'id' | 'schemaVersion' | 'changes'>> = [];
  const formatImportValidationError = (validationErrors: string[]) => `invalid_instruction: ${validationErrors.join('; ')}`;
  // Each writeEntryAsync below materializes into the LIVE index state, so
  // state.list.length climbs incrementally across this loop. Suppress catalog
  // sampling until the post-loop reload settles, or the dashboard records a
  // partial count as if it were a real catalog size. Released in the .finally()
  // on the reload at the end of the loop; a throw inside the loop is covered by
  // the guard's own 5-minute self-expiry.
  beginBulkMutation();
  for (const rawEntry of entries) {
    const migration = migrateLegacyInstructionEntry(rawEntry as unknown as Record<string, unknown>, { source: 'index_import' });
    if (migration.changed) {
      migrationDetails.push({
        originalId: migration.originalId,
        id: migration.id,
        schemaVersion: migration.schemaVersion,
        changes: migration.changes,
      });
    }
    const migratedEntry = migration.entry;
    const id = (migratedEntry as Partial<ImportEntry>)?.id || migration.originalId || 'unknown';
    // Partition server-managed fields out of the input. Preserves usageCount /
    // firstSeenTs / lastUsedAt for restore scenarios; discards the rest (server
    // recomputes sourceHash, schemaVersion, createdAt, updatedAt on write).
    const partition = splitEntry(migratedEntry);
    const carryForward: Partial<InstructionEntry> = {};
    for (const key of Object.keys(partition.serverManaged)) {
      stripped[key] = (stripped[key] || 0) + 1;
      // Carry-forward fields that represent observed usage history rather than
      // server-derived integrity. The server will re-derive sourceHash,
      // schemaVersion, createdAt, updatedAt regardless of input.
      if (key === 'usageCount' || key === 'retrievedCount' || key === 'appliedCount' || key === 'firstSeenTs' || key === 'lastUsedAt' || key === 'lastRetrievedAt' || key === 'lastAppliedAt' || key === 'archivedAt') {
        (carryForward as Record<string, unknown>)[key] = (partition.serverManaged as Record<string, unknown>)[key];
      }
    }
    const e = { ...partition.input, ...partition.unknown } as unknown as ImportEntry;
    // Caller-required minimum for index_import. Other canonical-required
    // fields (categories → 'uncategorized'; classifier-filled contentType)
    // are defaulted by normalization further down. Do not derive this from
    // REQUIRED_INPUT_KEYS — canonical required[] reflects the on-disk
    // record, not the smallest payload a caller may submit.
    const requiredFieldErrors = [
      !e?.id ? 'id: missing required field' : undefined,
      e?.title === undefined ? 'title: missing required field' : undefined,
      e?.body === undefined ? 'body: missing required field' : undefined,
      e?.priority === undefined ? 'priority: missing required field' : undefined,
      e?.audience === undefined ? 'audience: missing required field' : undefined,
      e?.requirement === undefined ? 'requirement: missing required field' : undefined,
    ].filter((issue): issue is string => !!issue);
    const surfaceValidation = e ? validateInstructionInputSurface(e as unknown as Record<string, unknown>) : { validationErrors: [], hints: [], schemaRef: 'index_add#input' };
    if (!e || requiredFieldErrors.length || surfaceValidation.validationErrors.length) {
      const errMsg = formatImportValidationError([...requiredFieldErrors, ...surfaceValidation.validationErrors]);
      errors.push({ id, error: errMsg });
      warnStruct('[import] entry rejected', { id, reason: 'invalid-input', error: errMsg });
      continue;
    }
    const bodyTrimmed = typeof e.body === 'string' ? e.body.trim() : String(e.body);
    if (isGovernanceDeniedId(e.id)) {
      const errMsg = governanceDenylistError(e.id);
      errors.push({ id: e.id, error: errMsg });
      warnStruct('[import] entry rejected', { id: e.id, reason: 'governance-denylist' });
      continue;
    }
    const { bodyWarnLength: importBodyMax } = getRuntimeConfig().index;
    if (bodyTrimmed.length > importBodyMax) {
      errors.push({ id: e.id, error: `body_too_large: ${bodyTrimmed.length} chars exceeds ${importBodyMax} limit. Split into cross-linked instructions.` });
      warnStruct('[import] entry rejected', { id: e.id, reason: 'body-too-large', length: bodyTrimmed.length, limit: importBodyMax });
      continue;
    }
    const file = path.join(dir, `${e.id}.json`);
    const stImport = await ensureLoadedAsync();
    const storeHas = stImport.byId.has(e.id);
    const fileExists = storeHas || fs.existsSync(file);
    const now = new Date().toISOString();
    let categories = normalizeInputCategories(e.categories);
    const primaryCategoryRaw = (e as unknown as Record<string, unknown>).primaryCategory as string | undefined;
    if (!categories.length) {
      if (instructionsCfg.requireCategory) { errors.push({ id: e.id, error: 'category_required' }); warnStruct('[import] entry rejected', { id: e.id, reason: 'category-required' }); continue; }
      categories = ['uncategorized'];
      incrementCounter('instructions:autoCategory');
    }
    const effectivePrimary = (primaryCategoryRaw && categories.includes(primaryCategoryRaw.toLowerCase())) ? primaryCategoryRaw.toLowerCase() : categories[0];
    const newBodyHash = crypto.createHash('sha256').update(bodyTrimmed, 'utf8').digest('hex');
    let existing: InstructionEntry | null = null;
    if (fileExists) {
      // Try store first (covers SQLite), fall back to disk
      const memEntry = stImport.byId.get(e.id);
      if (memEntry) { existing = { ...memEntry }; }
      else { try { existing = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { existing = null; } }
    }
    if (e.priorityTier === 'P1' && (!categories.length || !e.owner)) { errors.push({ id: e.id, error: 'P1 requires category & owner' }); warnStruct('[import] entry rejected', { id: e.id, reason: 'p1-requires-category-and-owner' }); continue; }
    if ((e.requirement === 'mandatory' || e.requirement === 'critical') && !e.owner) { errors.push({ id: e.id, error: 'mandatory/critical require owner' }); warnStruct('[import] entry rejected', { id: e.id, reason: 'mandatory-critical-require-owner', requirement: e.requirement }); continue; }
    if (fileExists && mode === 'skip') { skipped++; skippedIds.add(e.id); continue; }
    // For overwrites we still apply carryForward AFTER spreading `existing` so a
    // caller-supplied usageCount / firstSeenTs / lastUsedAt / archivedAt (e.g. a
    // restored export) wins over what's currently in the store. For new entries
    // the same spread provides defaults from the export. carryForward is empty
    // when the caller did not supply any of those keys.
    const base: InstructionEntry = existing
      ? { ...existing, title: e.title, body: bodyTrimmed, rationale: e.rationale, priority: e.priority, audience: e.audience, requirement: e.requirement, categories, primaryCategory: effectivePrimary, updatedAt: now, ...carryForward } as InstructionEntry
      : { id: e.id, title: e.title, body: bodyTrimmed, rationale: e.rationale, priority: e.priority, audience: e.audience, requirement: e.requirement, categories, primaryCategory: effectivePrimary, sourceHash: newBodyHash, schemaVersion: SCHEMA_VERSION, deprecatedBy: e.deprecatedBy, createdAt: now, updatedAt: now, riskScore: e.riskScore, createdByAgent: instructionsCfg.agentId, sourceWorkspace: instructionsCfg.workspaceId, extensions: e.extensions, links: (e as ImportEntry).links, ...carryForward } as InstructionEntry;
    applyGovernanceKeys(base, e, IMPORT_GOVERNANCE_KEYS);
    // Link validation (spec 511, V2)
    if ((e as ImportEntry).links !== undefined) {
      const linkResult = validateLinks(e.id, (e as ImportEntry).links, stImport.byId);
      if (linkResult.error) {
        errors.push({ id: e.id, error: `invalid_links: ${linkResult.error}` });
        warnStruct('[import] entry rejected', { id: e.id, reason: 'invalid-links', error: linkResult.error });
        continue;
      }
      base.links = linkResult.links.length > 0 ? linkResult.links : undefined;
    }
    if (!base.sourceWorkspace) base.sourceWorkspace = instructionsCfg.workspaceId;
    base.sourceHash = newBodyHash;
    const record = classifier.normalize(base);
    if (record.owner === 'unowned') { const auto = resolveOwner(record.id); if (auto) { record.owner = auto; record.updatedAt = new Date().toISOString(); } }
    const recordValidation = validateInstructionRecord(record);
    if (recordValidation.validationErrors.length) {
      const errMsg = formatImportValidationError(recordValidation.validationErrors);
      errors.push({ id: e.id, error: errMsg });
      warnStruct('[import] entry rejected', { id: e.id, reason: 'record-validation-failed', error: errMsg });
      continue;
    }
      // #682: conditioned on what was read above (its revision, or 0 = absent), so a concurrent write is reported, not lost.
      try { await writeEntryAsync(record, { expectedRevision: existing ? revisionOf(existing) : 0, mutation: 'import' }); } catch (err) {
      const conflict = revisionFailureFromError('import', err);
      if (conflict) {
        errors.push({ id: e.id, error: `precondition_failed: expected contentRevision ${conflict.expectedRevision}, found ${conflict.actualRevision ?? 'none'}. Re-read the entry and re-import it.` });
        warnStruct('[import] entry rejected', { id: e.id, reason: 'precondition-failed', expectedRevision: conflict.expectedRevision, actualRevision: conflict.actualRevision });
        continue;
      }
      // S11 R2: skipped and reported per entry, with the recovery.
      const historyConflict = revisionConflictFromError('import', err);
      if (historyConflict) {
        errors.push({ id: e.id, error: historyConflict.message });
        warnStruct('[import] entry rejected', { id: e.id, reason: 'revision-conflict', revision: historyConflict.revision, newestKept: historyConflict.newestKept });
        continue;
      }
      if (isInstructionValidationError(err)) {
        const errMsg = formatImportValidationError(err.validationErrors);
        errors.push({ id: e.id, error: errMsg });
        logError('[import] entry write rejected', { id: e.id, reason: 'validation-failed-at-write', error: errMsg });
        continue;
      }
      const writeError = err instanceof Error ? err : new Error(String(err));
      errors.push({ id: e.id, error: 'write_failed: Instruction write failed due to an internal error. The error details are not exposed to clients.' });
      logError('[import] entry write failed', { id: e.id, error: writeError.message, stack: writeError.stack });
      logAudit('import_write_failed', e.id, { error: writeError.message, errorName: writeError.name, mode });
      continue;
    }
    writtenIds.push(record.id);
    if (fileExists && mode === 'overwrite') { overwritten++; overwrittenIds.add(record.id); } else if (!fileExists) { imported++; createdIds.add(record.id); }
  }
  touchIndexVersion(); invalidate();
  const st = await ensureLoadedAsync().finally(() => endBulkMutation());
  // Read-back verification: confirm each written entry is visible in the reloaded index
  const verificationErrors: { id: string; error: string }[] = [];
  for (const id of writtenIds) {
    if (!st.byId.has(id)) {
      verificationErrors.push({ id, error: 'not-in-index-after-reload' });
    }
  }
  if (verificationErrors.length) {
    errors.push(...verificationErrors);
    logAudit('import_verification', verificationErrors.map(v => v.id), { missingAfterReload: verificationErrors.length });
    logError('[import] verification failed', { missingAfterReload: verificationErrors.length, ids: verificationErrors.map(v => v.id) });
  }
  const verifiedCount = writtenIds.length - verificationErrors.length;
  const summary = { hash: st.hash, imported, skipped, overwritten, total: entries.length, errors, verified: verificationErrors.length === 0, verifiedCount, verificationErrorCount: verificationErrors.length, stripped, migrationCount: migrationDetails.length, migrationDetails };
  // Per-id outcomes for activity telemetry (#773): only written entries that survived the reload,
  // once per id. An id created earlier in this batch stays added even if a later copy overwrote it.
  const verifiedIds = [...new Set(writtenIds)].filter(id => st.byId.has(id));
  const addedIds = verifiedIds.filter(id => createdIds.has(id));
  const modifiedIds = verifiedIds.filter(id => !createdIds.has(id) && overwrittenIds.has(id));
  logAudit('import', entries.map(e => e.id), { imported, skipped, overwritten, errors: errors.length, verified: verificationErrors.length === 0, migrationCount: migrationDetails.length, addedIds, modifiedIds });
  if (errors.length) {
    warnStruct('[import] complete with errors', { imported, skipped, overwritten, total: entries.length, errorCount: errors.length, verifiedCount, verificationErrorCount: verificationErrors.length, errorIds: errors.map(e => e.id) });
  } else {
    logInfo('[import] complete', { imported, skipped, overwritten, total: entries.length, verifiedCount });
  }
  attemptManifestUpdate();
  return summary;
}));

export {};
