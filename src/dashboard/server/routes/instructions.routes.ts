/**
 * Instructions Management Routes
 * Routes: GET /instructions, GET /instructions_search, GET /instructions_categories,
 *         GET /instructions/:name, POST /instructions, PUT /instructions/:name,
 *         DELETE /instructions/:name
 */

import path from 'node:path';
import { Router, Request, Response } from 'express';
import { RE2JS } from 're2js';
import { getLocalHandler } from '../../../server/registry.js';
import { ensureLoadedAsync, invalidate, touchIndexVersion, writeEntryAsync, removeEntry, getInstructionsDir, isDuplicateInstructionWriteError, archiveEntry, restoreEntry, purgeEntry, getArchivedEntry, listArchivedEntries, updateArchivedEntry } from '../../../services/indexContext.js';
import { dashboardAdminAuth } from './adminAuth.js';
import { ARCHIVE_REASONS, AUDIENCES, CONTENT_TYPES, InstructionEntry, REQUIREMENTS, STATUSES, type ArchiveReason, type ArchiveSource } from '../../../models/instruction.js';
import type { RestoreMode } from '../../../services/storage/types.js';
import { logAudit } from '../../../services/auditLog.js';
import { AUDIT_ACTIONS } from '../../../services/auditActions.js';
import { SCHEMA_VERSION } from '../../../versioning/schemaVersion.js';
import { getRuntimeConfig } from '../../../config/runtimeConfig.js';
import type { IndexLocals } from '../middleware/ensureLoadedMiddleware.js';
import {
  InstructionValidationError,
  isInstructionValidationError,
  validateInstructionIdSurface,
  validateInstructionInputEnumMembership,
} from '../../../services/instructionRecordValidation.js';
import { logError } from '../../../services/logger.js';
import { revisionOf } from '../../../services/storage/contentRevision.js';
import { REVISION_SUMMARY_MAX_CHARS } from '../../../services/storage/captureMeta.js';
import { bumpVersion, createChangeLogEntry } from '../../../services/handlers/instructions.shared.js';

/** changeLog / revision summary for a dashboard body edit that gave none. */
const DASHBOARD_EDIT_SUMMARY = 'Edited in the dashboard';
import { parseExpectedRevision, revisionConflictFromError, revisionFailureFromError } from '../../../services/handlers/revisionPrecondition.js';
import { validatePathContainment } from '../utils/pathContainment.js';

/**
 * The record as the editor should see it: unset optional fields omitted, as the
 * JSON backend stores them. SQLite rows carry null for every unset column, and
 * PUT refuses null ("/rationale: null is not allowed"), so on SQLite the editor
 * could not save an entry it had just loaded (#867 round 3).
 */
function withoutNullFields<T extends object>(entry: T): T {
  return Object.fromEntries(Object.entries(entry).filter(([, v]) => v !== null)) as T;
}

/** Validate an instruction name with a defense-in-depth path-containment guard. */
function safeName(name: string): string {
  const sanitized = String(name);
  const validationErrors = validateInstructionIdSurface(sanitized);
  if (validationErrors.length) {
    throw new InstructionValidationError(validationErrors);
  }
  const base = getInstructionsDir();
  validatePathContainment(path.resolve(base, `${sanitized}.json`), base);
  return sanitized;
}

function requireInstructionContentObject(content: unknown): Record<string, unknown> {
  if (!content || typeof content !== 'object' || Array.isArray(content)) {
    throw new InstructionValidationError(['/content: must be an object']);
  }
  return content as Record<string, unknown>;
}

/**
 * Canonical values only for the fields index_add coerces from legacy spellings
 * (#312). The dashboard used to accept those spellings and then store its own
 * default instead of the mapped value: requirement "MUST" became "optional",
 * audience "agents" became "all" (#867 round 4). People editing in the
 * dashboard are shown the allowed values instead.
 */
const DASHBOARD_CANONICAL: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['status', STATUSES], ['audience', AUDIENCES], ['requirement', REQUIREMENTS],
];

function assertValidDashboardInstructionEnums(content: Record<string, unknown>): void {
  const validationErrors = validateInstructionInputEnumMembership(content);
  for (const [field, allowed] of DASHBOARD_CANONICAL) {
    const v = content[field];
    if (typeof v === 'string' && !allowed.includes(v) && !validationErrors.some((e) => e.startsWith(`/${field}:`))) {
      validationErrors.push(`/${field}: must be one of ${allowed.join(', ')}`);
    }
  }
  if (validationErrors.length) {
    throw new InstructionValidationError(validationErrors);
  }
}

function assertValidDashboardInstructionShape(content: Record<string, unknown>): void {
  const validationErrors: string[] = [];
  for (const [key, value] of Object.entries(content)) {
    if (value === null) validationErrors.push(`/${key}: null is not allowed`);
  }
  if (content.title !== undefined && typeof content.title !== 'string') {
    validationErrors.push(`/title: must be a string, received ${typeof content.title}`);
  }
  if (content.body !== undefined && typeof content.body !== 'string') {
    validationErrors.push(`/body: must be a string, received ${typeof content.body}`);
  }
  if (content.audience !== undefined && typeof content.audience !== 'string') {
    validationErrors.push(`/audience: must be a string, received ${typeof content.audience}`);
  }
  if (content.requirement !== undefined && typeof content.requirement !== 'string') {
    validationErrors.push(`/requirement: must be a string, received ${typeof content.requirement}`);
  }
  if (content.contentType !== undefined && typeof content.contentType !== 'string') {
    validationErrors.push(`/contentType: must be a string, received ${typeof content.contentType}`);
  }
  if (content.priority !== undefined && typeof content.priority !== 'number') {
    validationErrors.push(`/priority: must be a number, received ${typeof content.priority}`);
  } else if (typeof content.priority === 'number' && (!Number.isInteger(content.priority) || content.priority < 1 || content.priority > 100)) {
    validationErrors.push('/priority: must be an integer from 1 to 100');
  }
  if (content.categories !== undefined && !Array.isArray(content.categories)) {
    validationErrors.push(`/categories: must be an array of strings, received ${typeof content.categories}`);
  } else if (Array.isArray(content.categories)) {
    for (const [index, category] of content.categories.entries()) {
      if (typeof category !== 'string') {
        validationErrors.push(`/categories/${index}: must be a string, received ${typeof category}`);
      } else if (!/^[a-z0-9][a-z0-9-_]{0,48}$/.test(category.toLowerCase())) {
        validationErrors.push(`/categories/${index}: must match /^[a-z0-9][a-z0-9-_]{0,48}$/`);
      }
    }
  }
  if (validationErrors.length) {
    throw new InstructionValidationError(validationErrors);
  }
}

function assertDashboardBodyWithinLimit(content: Record<string, unknown>): void {
  if (typeof content.body !== 'string') return;
  const bodyLength = content.body.trim().length;
  const { bodyWarnLength } = getRuntimeConfig().index;
  if (bodyLength > bodyWarnLength) {
    throw new InstructionValidationError([`/body: exceeds the ${bodyWarnLength}-character limit (${bodyLength} chars)`]);
  }
}

function validationErrorResponse(res: Response, error: InstructionValidationError): Response {
  return res.status(400).json({ success: false, error: 'invalid_instruction', validationErrors: error.validationErrors });
}

function dashboardAudience(value: unknown): InstructionEntry['audience'] {
  switch (value) {
    case 'individual':
    case 'group':
    case 'all':
      return value;
    default:
      return 'all';
  }
}

function dashboardRequirement(value: unknown): InstructionEntry['requirement'] {
  switch (value) {
    case 'mandatory':
    case 'critical':
    case 'recommended':
    case 'optional':
    case 'deprecated':
      return value;
    default:
      return 'optional';
  }
}

function dashboardContentType(value: unknown): InstructionEntry['contentType'] {
  return typeof value === 'string' && (CONTENT_TYPES as readonly string[]).includes(value)
    ? value as InstructionEntry['contentType']
    : 'instruction';
}

export function createInstructionsRoutes(): Router {
  const router = Router();

  const buildSnippet = (source: string, matchStart: number, matchLength: number): string => {
    const snippetWindow = 120;
    const start = Math.max(0, matchStart - snippetWindow);
    const matchEnd = matchStart + Math.min(matchLength, 256);
    const matched = source.slice(matchStart, matchEnd);
    return (source.slice(start, matchStart) + (matched ? `**${matched}**` : '') +
      source.slice(matchEnd, matchEnd + snippetWindow)).replace(/\s+/g, ' ').trim();
  };

  /**
   * GET /api/instructions - list all instructions from the store
   */
  router.get('/instructions', (_req: Request, res: Response) => { // lgtm[js/missing-rate-limiting] — parent router applies rate-limit
    try {
      const st = (res.locals as IndexLocals).indexState;
      const instructions = st.list.map((entry: InstructionEntry) => {
        const bodyStr = typeof entry.body === 'string' ? entry.body : '';
        const bodySize = Buffer.byteLength(bodyStr, 'utf8');
        const sizeCategory = bodySize < 1024 ? 'small' : (bodySize < 5 * 1024 ? 'medium' : 'large');
        const cats = Array.isArray(entry.categories) ? entry.categories : [];
        const primaryCategory = cats.length > 0 ? cats[0] : 'general';
        let semanticSummary: string | undefined;
        const desc = (entry as unknown as Record<string, unknown>).description;
        if (typeof desc === 'string' && desc.trim()) {
          semanticSummary = desc.trim();
        } else if (bodyStr.trim()) {
          const firstLine = bodyStr.split(/\r?\n/).map((l: string) => l.trim()).filter(Boolean)[0];
          if (firstLine) semanticSummary = firstLine;
        }
        if (semanticSummary && semanticSummary.length > 400) semanticSummary = semanticSummary.slice(0, 400) + '…';
        return {
          name: entry.id,
          size: bodySize,
          mtime: entry.updatedAt ? new Date(entry.updatedAt).getTime() : Date.now(),
          category: primaryCategory,
          categories: cats.length ? cats : [primaryCategory],
          sizeCategory,
          semanticSummary,
        };
      });
      res.json({ success: true, instructions, count: instructions.length, timestamp: Date.now() });
    } catch (error) {
      logError('[API] Failed to list instructions:', error);
      res.status(500).json({ success: false, error: 'Failed to list instructions' });
    }
  });

  /**
  * GET /api/instructions_search?q=term&limit=20[&mode=regex]
   */
  router.get('/instructions_search', async (req: Request, res: Response) => { // lgtm[js/missing-rate-limiting] — parent router applies rate-limit
    try {
      const qRaw = String(req.query.q || '').trim();
      const isRegex = req.query.mode === 'regex';
      const isQuoted = !isRegex && qRaw.length >= 2 && qRaw.startsWith('"') && qRaw.endsWith('"');
      const query = isQuoted ? qRaw.slice(1, -1).trim() : qRaw;
      const limitRaw = parseInt(String(req.query.limit || '20'), 10);
      const limit = Math.min(100, Math.max(1, isNaN(limitRaw) ? 20 : limitRaw));
      if (!query || query.length < 2) {
        return res.json({ success: true, query, count: 0, results: [], note: 'query_too_short' });
      }
      if (query.length > 256) {
        return res.status(400).json({ success: false, error: 'Search text must not exceed 256 characters' });
      }
      let pattern: RE2JS;
      try {
        pattern = RE2JS.compile(isRegex ? query : RE2JS.quote(query), RE2JS.CASE_INSENSITIVE);
      } catch {
        return res.status(400).json({ success: false, error: 'Invalid regex: check syntax; lookaround and backreferences are not supported' });
      }
      const normalizedId = isRegex || isQuoted ? undefined : query.toLowerCase().replace(/\s+/g, '-');
      const state = (res.locals as IndexLocals).indexState;
      const results: Array<{ name: string; categories: string[]; size: number; mtime: number; snippet: string }> = [];
      for (const entry of state.list) {
        const body = entry.body ?? '';
        const fields = [entry.id, entry.title, entry.semanticSummary ?? '', ...entry.categories, body];
        for (const field of fields) {
          const matcher = pattern.matcher(field);
          const matched = matcher.find();
          if (!matched && !(normalizedId === entry.id.toLowerCase() && field === entry.id)) continue;
          results.push({
            name: entry.id,
            categories: entry.categories.slice(0, 10),
            size: Buffer.byteLength(body, 'utf8'),
            mtime: entry.updatedAt ? new Date(entry.updatedAt).getTime() : Date.now(),
            snippet: matched ? buildSnippet(field, matcher.start(), matcher.end() - matcher.start()) : `**${entry.id}**`,
          });
          break;
        }
        if (results.length === limit) break;
      }
      res.json({ success: true, query, count: results.length, results, timestamp: Date.now() });
    } catch (error) {
      logError('[API] instructions search error:', error);
      res.status(500).json({ success: false, error: 'search_failed' });
    }
  });

  /**
   * GET /api/instructions_categories - get dynamic categories from actual instructions
   */
  router.get('/instructions_categories', async (_req: Request, res: Response) => { // lgtm[js/missing-rate-limiting] — parent router applies rate-limit
    try {
      const instructionHandler = getLocalHandler('index_dispatch');
      if (!instructionHandler) {
        return res.status(500).json({ success: false, error: 'Instruction handler not available' });
      }

      const result = await instructionHandler({
        action: 'categories'
      }) as { categories?: Array<{ name: string; count: number }>; count?: number };

      res.json({
        success: true,
        categories: result?.categories || [],
        count: result?.count || 0,
        timestamp: Date.now()
      });
    } catch (error) {
      logError('[API] Failed to get categories:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to get categories',
      });
    }
  });

  /**
   * GET /api/instructions/:name - get single instruction content
   */
  router.get('/instructions/:name', (req: Request, res: Response) => { // lgtm[js/missing-rate-limiting] — parent router applies rate-limit
    try {
      const id = safeName(req.params.name);
      const st = (res.locals as IndexLocals).indexState;
      const entry = st.byId.get(id);
      if (!entry) return res.status(404).json({ success: false, error: 'Not found' });
      res.json({ success: true, content: withoutNullFields(entry), timestamp: Date.now() });
    } catch (error) {
      if (isInstructionValidationError(error)) {
        return validationErrorResponse(res, error);
      }
      logError('[API] Failed to load instruction:', error);
      res.status(500).json({ success: false, error: 'Failed to load instruction' });
    }
  });

  /**
   * POST /api/instructions - create new instruction
   * body: { name, content }
   */
  router.post('/instructions', dashboardAdminAuth, async (req: Request, res: Response) => { // lgtm[js/missing-rate-limiting] — parent router applies rate-limit
    try {
      const { name, content } = req.body || {};
      if (!name || !content) return res.status(400).json({ success: false, error: 'Missing name or content' });
      const id = safeName(name);
      const st = (res.locals as IndexLocals).indexState;
      if (st.byId.has(id)) return res.status(409).json({ success: false, error: 'Instruction already exists' });
      const contentObj = requireInstructionContentObject(content);
      assertValidDashboardInstructionEnums(contentObj);
      assertValidDashboardInstructionShape(contentObj);
      assertDashboardBodyWithinLimit(contentObj);
      const entry: InstructionEntry = {
        ...contentObj,
        id,
        title: typeof contentObj.title === 'string' ? contentObj.title : id,
        body: typeof contentObj.body === 'string' ? contentObj.body : '',
        categories: Array.isArray(contentObj.categories)
          ? contentObj.categories.filter((category): category is string => typeof category === 'string')
          : [],
        priority: typeof contentObj.priority === 'number' ? contentObj.priority : 50,
        audience: dashboardAudience(contentObj.audience),
        requirement: dashboardRequirement(contentObj.requirement),
        contentType: dashboardContentType(contentObj.contentType),
        sourceHash: typeof contentObj.sourceHash === 'string' ? contentObj.sourceHash : '',
        schemaVersion: typeof contentObj.schemaVersion === 'string' ? contentObj.schemaVersion : SCHEMA_VERSION,
        links: Array.isArray(contentObj.links) ? contentObj.links : undefined,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      await writeEntryAsync(entry, { createOnly: true, mutation: 'dashboard' }); // lgtm[js/http-to-file-access] — writes to config-controlled instructions directory
      touchIndexVersion();
      invalidate();
      const reloaded = await ensureLoadedAsync();
      const verified = reloaded.byId.has(id);
      if (!verified) {
        logError('[API] Instruction written but NOT visible after reload', { id });
        return res.status(500).json({ success: false, error: 'Instruction written but failed read-back verification' });
      }
      // Audit the create. The archive-lifecycle routes below already do this;
      // create/update/delete did not, so dashboard edits were absent from the
      // audit trail entirely — and, once activity telemetry was hooked to
      // logAudit, absent from Catalog Activity too. Emitted only after
      // read-back verification, so a write that failed verification is not
      // reported as a committed change.
      logAudit('add', [id], { created: true, overwritten: false, verified, via: 'dashboard' });
      res.json({ success: true, message: 'Instruction created', name: id, verified, timestamp: Date.now() });
    } catch (error) {
      if (isInstructionValidationError(error)) {
        return validationErrorResponse(res, error);
      }
      if (isDuplicateInstructionWriteError(error)) {
        return res.status(409).json({ success: false, error: 'Instruction already exists' });
      }
      logError('[API] Failed to create instruction:', error);
      res.status(500).json({ success: false, error: 'Failed to create instruction' });
    }
  });

  /**
   * PUT /api/instructions/:name - update existing instruction
   */
  router.put('/instructions/:name', dashboardAdminAuth, async (req: Request, res: Response) => { // lgtm[js/missing-rate-limiting] — parent router applies rate-limit
    try {
      const { content } = req.body || {};
      const id = safeName(req.params.name);
      if (!content) return res.status(400).json({ success: false, error: 'Missing content' });
      const rawSummary = (req.body || {}).summary;
      if (rawSummary !== undefined && typeof rawSummary !== 'string') return res.status(400).json({ success: false, error: 'invalid_params', message: 'summary must be a string' });
      const summary = typeof rawSummary === 'string' ? rawSummary.trim() : '';
      if (summary.length > REVISION_SUMMARY_MAX_CHARS) return res.status(400).json({ success: false, error: 'invalid_params', message: `summary must be at most ${REVISION_SUMMARY_MAX_CHARS} chars` });
      const expected = parseExpectedRevision((req.body || {}).expectedRevision);
      if (expected.invalid) return res.status(400).json({ success: false, error: 'invalid_params', message: expected.invalid });
      const contentObj = requireInstructionContentObject(content);
      assertValidDashboardInstructionEnums(contentObj);
      assertValidDashboardInstructionShape(contentObj);
      assertDashboardBodyWithinLimit(contentObj);
      const st = (res.locals as IndexLocals).indexState;
      const existing = st.byId.get(id);
      if (!existing) return res.status(404).json({ success: false, error: 'Not found' });
      const updated: InstructionEntry = {
        ...existing,
        ...contentObj,
        id, // preserve id
        updatedAt: new Date().toISOString(),
      };
      // As index_patch does for agents: a body change bumps the patch version and
      // records why, unless the editor set the version itself. Metadata-only and
      // no-op saves keep the version, so an unchanged save still writes nothing.
      const bodyChanged = typeof contentObj.body === 'string' && contentObj.body !== existing.body;
      const versionSetByCaller = typeof contentObj.version === 'string' && contentObj.version !== existing.version;
      if (bodyChanged && !versionSetByCaller) {
        const next = bumpVersion(existing.version, 'patch');
        if (next !== existing.version) {
          updated.version = next;
          updated.changeLog = [...(existing.changeLog || []), createChangeLogEntry(next, summary || DASHBOARD_EDIT_SUMMARY)];
        }
      }
      // design §5.2: a client read-modify-write, conditioned on the caller's revision, else the one read.
      await writeEntryAsync(updated, { expectedRevision: expected.value ?? revisionOf(existing), mutation: 'dashboard', summary: summary || (bodyChanged ? DASHBOARD_EDIT_SUMMARY : undefined) }); // lgtm[js/http-to-file-access] — writes to config-controlled instructions directory
      touchIndexVersion();
      invalidate();
      const reloaded = await ensureLoadedAsync();
      const verified = reloaded.byId.has(id);
      if (!verified) {
        logError('[API] Instruction updated but NOT visible after reload', { id });
        return res.status(500).json({ success: false, error: 'Instruction updated but failed read-back verification' });
      }
      logAudit('patch', [id], { changed: true, op: 'dashboard_edit', verified, via: 'dashboard' });
      res.json({ success: true, message: 'Instruction updated', verified, timestamp: Date.now() });
    } catch (error) {
      if (isInstructionValidationError(error)) {
        return validationErrorResponse(res, error);
      }
      const conflict = revisionFailureFromError('patch', error) ?? revisionConflictFromError('patch', error);
      if (conflict) return res.status(409).json({ success: false, ...conflict });
      logError('[API] Failed to update instruction:', error);
      res.status(500).json({ success: false, error: 'Failed to update instruction' });
    }
  });

  /**
   * DELETE /api/instructions/:name - delete instruction
   */
  router.delete('/instructions/:name', dashboardAdminAuth, async (req: Request, res: Response) => { // lgtm[js/missing-rate-limiting] — parent router applies rate-limit
    try {
      const id = safeName(req.params.name);
      const st = (res.locals as IndexLocals).indexState;
      if (!st.byId.has(id)) return res.status(404).json({ success: false, error: 'Not found' });
      // #668 S11 (§8.1): a dashboard delete is a default-mode remove: it keeps the deleted content as a revision.
      removeEntry(id, 'retain');
      touchIndexVersion();
      invalidate();
      await ensureLoadedAsync();
      logAudit('remove', [id], { via: 'dashboard', mode: 'delete' });
      res.json({ success: true, message: 'Instruction deleted', timestamp: Date.now() });
    } catch (error) {
      if (isInstructionValidationError(error)) {
        return validationErrorResponse(res, error);
      }
      const historyConflict = revisionConflictFromError('remove', error); // S11 R2
      if (historyConflict) return res.status(409).json({ success: false, ...historyConflict });
      logError('[API] Failed to delete instruction:', error);
      res.status(500).json({ success: false, error: 'Failed to delete instruction' });
    }
  });

  /**
   * GET /api/instructions_archived - list archived entries
   */
  router.get('/instructions_archived', (req: Request, res: Response) => { // lgtm[js/missing-rate-limiting] — parent router applies rate-limit
    try {
      const categoryFilter = typeof req.query.category === 'string' ? req.query.category : undefined;
      const contentTypeFilter = typeof req.query.contentType === 'string' ? req.query.contentType : undefined;
      const limitRaw = req.query.limit !== undefined ? parseInt(String(req.query.limit), 10) : undefined;
      const offsetRaw = req.query.offset !== undefined ? parseInt(String(req.query.offset), 10) : undefined;
      const limit = typeof limitRaw === 'number' && !Number.isNaN(limitRaw) && limitRaw > 0
        ? Math.min(1000, limitRaw) : undefined;
      const offset = typeof offsetRaw === 'number' && !Number.isNaN(offsetRaw) && offsetRaw >= 0
        ? offsetRaw : undefined;
      let entries = listArchivedEntries();
      if (categoryFilter) {
        entries = entries.filter(e => Array.isArray(e.categories) && e.categories.includes(categoryFilter));
      }
      if (contentTypeFilter) {
        entries = entries.filter(e => e.contentType === contentTypeFilter);
      }
      const total = entries.length;
      if (offset !== undefined) entries = entries.slice(offset);
      if (limit !== undefined) entries = entries.slice(0, limit);
      const instructions = entries.map((entry) => {
        const bodyStr = typeof entry.body === 'string' ? entry.body : '';
        const bodySize = Buffer.byteLength(bodyStr, 'utf8');
        const sizeCategory = bodySize < 1024 ? 'small' : (bodySize < 5 * 1024 ? 'medium' : 'large');
        const cats = Array.isArray(entry.categories) ? entry.categories : [];
        const primaryCategory = cats.length > 0 ? cats[0] : 'general';
        return {
          name: entry.id,
          title: entry.title,
          size: bodySize,
          mtime: entry.updatedAt ? new Date(entry.updatedAt).getTime() : Date.now(),
          category: primaryCategory,
          categories: cats.length ? cats : [primaryCategory],
          sizeCategory,
          contentType: entry.contentType,
          archiveReason: entry.archiveReason,
          archiveSource: entry.archiveSource,
          archivedAt: entry.archivedAt,
          archivedBy: entry.archivedBy,
          restoreEligible: entry.restoreEligible ?? true,
        };
      });
      res.json({ success: true, instructions, count: instructions.length, total, timestamp: Date.now() });
    } catch (error) {
      logError('[API] Failed to list archived instructions:', error);
      res.status(500).json({ success: false, error: 'Failed to list archived instructions' });
    }
  });

  /**
   * GET /api/instructions_archived/:name - get archived entry by id
   */
  router.get('/instructions_archived/:name', (req: Request, res: Response) => { // lgtm[js/missing-rate-limiting] — parent router applies rate-limit
    try {
      const id = safeName(req.params.name);
      const entry = getArchivedEntry(id);
      if (!entry) return res.status(404).json({ success: false, error: 'Not found' });
      res.json({ success: true, entry: withoutNullFields(entry), archived: true, timestamp: Date.now() });
    } catch (error) {
      if (isInstructionValidationError(error)) return validationErrorResponse(res, error);
      logError('[API] Failed to load archived instruction:', error);
      res.status(500).json({ success: false, error: 'Failed to load archived instruction' });
    }
  });

  /**
   * PUT /api/instructions_archived/:name - edit an archived entry in place.
   * Writes directly to the archive store without a restore round-trip
   * (issue #390). Archive metadata fields (archivedAt, archivedBy,
   * archiveReason, archiveSource, restoreEligible) are preserved from the
   * existing record and cannot be overwritten via this endpoint.
   *
   * Locked entries (`restoreEligible: false`) are rejected with 409 to keep
   * the policy lock authoritative; operators must purge + recreate instead.
   */
  router.put('/instructions_archived/:name', dashboardAdminAuth, async (req: Request, res: Response) => { // lgtm[js/missing-rate-limiting] — parent router applies rate-limit
    try {
      const id = safeName(req.params.name);
      const { content } = req.body || {};
      if (!content) return res.status(400).json({ success: false, error: 'Missing content' });
      const expected = parseExpectedRevision((req.body || {}).expectedRevision);
      if (expected.invalid) return res.status(400).json({ success: false, error: 'invalid_params', message: expected.invalid });
      const contentObj = requireInstructionContentObject(content);
      assertValidDashboardInstructionEnums(contentObj);
      assertValidDashboardInstructionShape(contentObj);
      assertDashboardBodyWithinLimit(contentObj);
      const existing = getArchivedEntry(id);
      if (!existing) return res.status(404).json({ success: false, error: 'Not found' });
      if (existing.restoreEligible === false) {
        return res.status(409).json({
          success: false,
          error: 'archive_locked',
          message: `Archived entry "${id}" is marked restoreEligible=false and cannot be edited in place. Purge and recreate to change locked content.`,
        });
      }
      // Preserve archive metadata; ignore any attempt to overwrite it via PUT body.
      const updated: InstructionEntry = {
        ...existing,
        ...contentObj,
        id, // preserve id
        archivedAt: existing.archivedAt,
        archivedBy: existing.archivedBy,
        archiveReason: existing.archiveReason,
        archiveSource: existing.archiveSource,
        restoreEligible: existing.restoreEligible,
        updatedAt: new Date().toISOString(),
      };
      // design §5.2: a client read-modify-write, conditioned on the caller's revision, else the one read.
      updateArchivedEntry(updated, { expectedRevision: expected.value ?? revisionOf(existing) });
      logAudit(AUDIT_ACTIONS.ARCHIVE_EDIT, [id], {
        via: 'dashboard',
        archiveReason: existing.archiveReason,
        archiveSource: existing.archiveSource,
      });
      // Read-back verification: ensure the change is persisted before responding.
      const verified = getArchivedEntry(id);
      const ok = verified !== null;
      res.json({
        success: true,
        message: 'Archived instruction updated',
        verified: ok,
        timestamp: Date.now(),
      });
    } catch (error) {
      if (isInstructionValidationError(error)) return validationErrorResponse(res, error);
      const conflict = revisionFailureFromError(AUDIT_ACTIONS.ARCHIVE_EDIT, error) ?? revisionConflictFromError(AUDIT_ACTIONS.ARCHIVE_EDIT, error);
      if (conflict) return res.status(409).json({ success: false, ...conflict });
      logError('[API] Failed to update archived instruction:', error);
      res.status(500).json({ success: false, error: 'Failed to update archived instruction' });
    }
  });

  const ARCHIVE_SOURCE_DASHBOARD: ArchiveSource = 'archive';

  /**
   * POST /api/instructions/:name/archive - archive an active entry.
   * Body: { reason: ArchiveReason, archivedBy?: string }
   */
  router.post('/instructions/:name/archive', dashboardAdminAuth, async (req: Request, res: Response) => { // lgtm[js/missing-rate-limiting] — parent router applies rate-limit
    try {
      const id = safeName(req.params.name);
      const body = (req.body || {}) as Record<string, unknown>;
      const reasonRaw = body.reason;
      if (typeof reasonRaw !== 'string' || !(ARCHIVE_REASONS as readonly string[]).includes(reasonRaw)) {
        return res.status(400).json({ success: false, error: 'invalid_reason', allowed: ARCHIVE_REASONS });
      }
      const reason = reasonRaw as ArchiveReason;
      const archivedByRaw = body.archivedBy;
      const archivedBy = typeof archivedByRaw === 'string' && archivedByRaw.trim() ? archivedByRaw.trim() : undefined;
      const st = (res.locals as IndexLocals).indexState;
      if (!st.byId.has(id)) return res.status(404).json({ success: false, error: 'Not found' });
      const archived = archiveEntry(id, {
        archiveReason: reason,
        archiveSource: ARCHIVE_SOURCE_DASHBOARD,
        archivedBy,
        archivedAt: new Date().toISOString(),
        restoreEligible: true,
      });
      logAudit(AUDIT_ACTIONS.ARCHIVE, [id], {
        reason,
        source: ARCHIVE_SOURCE_DASHBOARD,
        archivedBy,
        via: 'dashboard',
      });
      await ensureLoadedAsync();
      res.json({
        success: true,
        message: 'Instruction archived',
        entry: {
          id: archived.id,
          title: archived.title,
          archiveReason: archived.archiveReason,
          archiveSource: archived.archiveSource,
          archivedAt: archived.archivedAt,
          archivedBy: archived.archivedBy,
          restoreEligible: archived.restoreEligible ?? true,
        },
        timestamp: Date.now(),
      });
    } catch (error) {
      if (isInstructionValidationError(error)) return validationErrorResponse(res, error);
      logError('[API] Failed to archive instruction:', error);
      res.status(500).json({ success: false, error: 'Failed to archive instruction' });
    }
  });

  /**
   * POST /api/instructions_archived/:name/restore - restore an archived entry.
   * Body: { restoreMode?: 'reject' | 'overwrite' }
   */
  router.post('/instructions_archived/:name/restore', dashboardAdminAuth, async (req: Request, res: Response) => { // lgtm[js/missing-rate-limiting] — parent router applies rate-limit
    try {
      const id = safeName(req.params.name);
      const body = (req.body || {}) as Record<string, unknown>;
      const modeRaw = body.restoreMode;
      let restoreMode: RestoreMode = 'reject';
      if (modeRaw !== undefined) {
        if (modeRaw !== 'reject' && modeRaw !== 'overwrite') {
          return res.status(400).json({ success: false, error: 'invalid_restoreMode', allowed: ['reject', 'overwrite'] });
        }
        restoreMode = modeRaw;
      }
      if (!getArchivedEntry(id)) {
        return res.status(404).json({ success: false, error: 'Not found' });
      }
      let restored: InstructionEntry;
      try {
        restored = restoreEntry(id, { mode: restoreMode });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'restore-failed';
        return res.status(409).json({ success: false, error: msg });
      }
      logAudit(AUDIT_ACTIONS.RESTORE, [id], { restoreMode, via: 'dashboard' });
      await ensureLoadedAsync();
      res.json({
        success: true,
        message: 'Instruction restored',
        entry: { id: restored.id, title: restored.title },
        restoreMode,
        timestamp: Date.now(),
      });
    } catch (error) {
      if (isInstructionValidationError(error)) return validationErrorResponse(res, error);
      logError('[API] Failed to restore instruction:', error);
      res.status(500).json({ success: false, error: 'Failed to restore instruction' });
    }
  });

  /**
   * DELETE /api/instructions_archived/:name - hard-purge an archived entry.
   * Requires ?confirm=true.
   */
  router.delete('/instructions_archived/:name', dashboardAdminAuth, async (req: Request, res: Response) => { // lgtm[js/missing-rate-limiting] — parent router applies rate-limit
    try {
      const id = safeName(req.params.name);
      const confirm = String(req.query.confirm ?? '').toLowerCase();
      if (confirm !== 'true') {
        return res.status(400).json({ success: false, error: 'confirm_required', message: 'Pass ?confirm=true to hard-purge an archived entry.' });
      }
      if (!getArchivedEntry(id)) {
        return res.status(404).json({ success: false, error: 'Not found' });
      }
      purgeEntry(id);
      logAudit(AUDIT_ACTIONS.PURGE, [id], { via: 'dashboard' });
      await ensureLoadedAsync();
      res.json({ success: true, message: 'Archived instruction purged', timestamp: Date.now() });
    } catch (error) {
      if (isInstructionValidationError(error)) return validationErrorResponse(res, error);
      logError('[API] Failed to purge archived instruction:', error);
      res.status(500).json({ success: false, error: 'Failed to purge archived instruction' });
    }
  });

  return router;
}
