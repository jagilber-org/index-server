/**
 * handlers.promote.ts — promote_from_repo tool handler.
 *
 * Scans a local Git repository for promotable knowledge content (constitutions,
 * docs, instructions, specs) and upserts them into the instruction index.
 *
 * Content discovery order:
 *   1. .specify/config/promotion-map.json  (explicit source→instruction mappings)
 *   2. instructions/*.json                 (valid instruction JSON files)
 *
 * Dedup via SHA-256 content hashing against existing sourceHash in index.
 */
import { createHash } from 'node:crypto';
import { computeBodyIntegrityHash } from './bodyHash';
import fs from 'node:fs';
import path from 'node:path';
import { registerHandler } from '../server/registry';
import { ensureLoaded, writeEntry } from './indexContext';
import { ClassificationService, deriveSemanticSummary } from './classificationService';
import { logAudit } from './auditLog';
import { SCHEMA_VERSION } from '../versioning/schemaVersion';
import type { InstructionEntry, RequirementLevel, ContentType } from '../models/instruction';
import { isUnchangedByPromote, mergePromotedEntry, suppliedFromInstructionFile, suppliedFromMapSource, type SuppliedFields } from './promoteMerge';
import { revisionOf } from './storage/contentRevision';
import { conflictFromError, type RevisionConflict } from './handlers/revisionPrecondition';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface PromotionSource {
  path?: string;
  file?: string;
  id?: string;
  instructionId?: string;
  title: string;
  category?: string;
  scope?: string;
  categories?: string[];
  priority?: number;
  requirement?: string;
  contentType?: string;
  classification?: string;
}

interface PromotionMap {
  description?: string;
  sources: PromotionSource[];
}

interface PromotionMapLoadResult {
  map: PromotionMap | null;
  error?: string;
}

interface PromoteParams {
  repoPath: string;
  scope?: 'all' | 'governance' | 'specs' | 'docs' | 'instructions';
  force?: boolean;
  dryRun?: boolean;
  repoId?: string;
}

interface FailedEntry { id: string; error: string }
interface DryRunEntry { id: string; title: string; action: 'add' | 'update' | 'skip' }

interface PromoteFromRepoResult {
  repoPath: string;
  repoId: string;
  promoted: string[];
  skipped: string[];
  failed: FailedEntry[];
  /** Ids another writer changed after this run read them: skipped, not retried (Epic #668 S5). */
  conflicts?: RevisionConflict[];
  dryRunEntries?: DryRunEntry[];
  total: number;
  promotedAt: string;
}

// ---------------------------------------------------------------------------
// Scope → category mapping
// ---------------------------------------------------------------------------

const SCOPE_CATEGORIES: Record<string, Set<string>> = {
  governance: new Set(['governance', 'constitution', 'coding-standards']),
  docs: new Set(['architecture', 'onboarding']),
  specs: new Set(['spec']),
  instructions: new Set(['bootstrap', 'speckit', 'runbook', 'instruction']),
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

const INSTRUCTION_ID_RE = /^[a-z0-9][a-z0-9\-_]{0,118}[a-z0-9]$/;

function isValidInstructionId(id: string): boolean {
  return INSTRUCTION_ID_RE.test(id);
}

function matchesScope(category: string, scope: string): boolean {
  if (scope === 'all') return true;
  const allowed = SCOPE_CATEGORIES[scope];
  return allowed ? allowed.has(category.toLowerCase()) : false;
}

function loadPromotionMap(repoPath: string): PromotionMapLoadResult {
  const mapPath = path.join(repoPath, '.specify', 'config', 'promotion-map.json');
  if (!fs.existsSync(mapPath)) return { map: null };
  try {
    const raw = fs.readFileSync(mapPath, 'utf8');
    const parsed = JSON.parse(raw) as PromotionMap;
    if (!parsed.sources || !Array.isArray(parsed.sources)) {
      return { map: null, error: 'Invalid promotion map: expected object with sources array' };
    }
    return { map: parsed };
  } catch (error) {
    return { map: null, error: `Invalid promotion map: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function buildEntryFromSource(
  source: PromotionSource,
  content: string,
  repoId: string,
): InstructionEntry {
  const now = new Date().toISOString();
  const sourceId = source.instructionId || source.id || 'unknown';
  const sourceCategory = source.category || source.scope || (Array.isArray(source.categories) ? source.categories[0] : undefined) || 'instruction';
  const extraCategories = Array.isArray(source.categories) ? source.categories : [];
  // #701: no repoId category; provenance is sourceWorkspace.
  const allCategories = Array.from(new Set([sourceCategory, ...extraCategories]));
  return {
    id: sourceId,
    title: source.title,
    body: content,
    priority: source.priority ?? 50,
    audience: 'all',
    requirement: (source.requirement || 'recommended') as RequirementLevel,
    categories: allCategories,
    primaryCategory: sourceCategory,
    contentType: (source.contentType || 'instruction') as ContentType,
    // #643: `body` is `content` here, so this was the right VALUE hashed the
    // wrong WAY -- a raw sha256 where integrity_verify expects the canonical
    // body hash. Promoted entries were born failing integrity_verify.
    sourceHash: computeBodyIntegrityHash(content),
    schemaVersion: SCHEMA_VERSION,
    version: '1.0.0',
    status: 'approved',
    owner: 'promote_from_repo',
    classification: (source.classification || 'internal') as InstructionEntry['classification'],
    // #701: derived from the body (what the embedder sees), not a placeholder
    // that restated the title.
    semanticSummary: deriveSemanticSummary(content, source.title),
    sourceWorkspace: repoId,
    createdByAgent: 'promote_from_repo',
    createdAt: now,
    updatedAt: now,
    links: undefined,
  };
}

/**
 * One promotable source: `entry` is the full record used when the id is new;
 * `supplied` is only what the source provided, merged onto an existing entry
 * (#685, #701; see promoteMerge.ts).
 */
interface Candidate { entry: InstructionEntry; supplied: SuppliedFields; hash: string; source: 'map' | 'file' }

// Scans .specify/config/promotion-map.json sources
function scanMappedSources(
  repoPath: string,
  map: PromotionMap,
  scope: string,
  failed: FailedEntry[],
  repoId: string,
): Candidate[] {
  const results: Candidate[] = [];

  for (const source of map.sources) {
    try {
      // Support both field naming conventions: path/file, instructionId/id, category/scope/categories
      const rawSourcePath = source.path ?? source.file;
      const rawSourceId = source.instructionId ?? source.id;
      const rawSourceCategory = source.category || source.scope || (Array.isArray(source.categories) ? source.categories[0] : undefined) || 'instruction';

      if (rawSourcePath === undefined || rawSourceId === undefined) continue;
      if (typeof rawSourcePath !== 'string') {
        failed.push({ id: typeof rawSourceId === 'string' ? rawSourceId : '*', error: 'Invalid source path/file: expected string' });
        continue;
      }
      if (typeof rawSourceId !== 'string') {
        failed.push({ id: '*', error: 'Invalid source id/instructionId: expected string' });
        continue;
      }
      if (typeof rawSourceCategory !== 'string') {
        failed.push({ id: rawSourceId, error: 'Invalid source category/scope: expected string' });
        continue;
      }
      if (!matchesScope(rawSourceCategory, scope)) continue;

      const filePath = path.join(repoPath, rawSourcePath);
      const resolvedFile = path.resolve(filePath);
      const resolvedRepo = path.resolve(repoPath);
      if (!resolvedFile.startsWith(resolvedRepo + path.sep) && resolvedFile !== resolvedRepo) continue;
      if (!fs.existsSync(filePath)) continue;

      const content = fs.readFileSync(filePath, 'utf8');
      const hash = sha256(content);
      const entry = buildEntryFromSource(source, content, repoId);
      results.push({ entry, supplied: suppliedFromMapSource(source, content), hash, source: 'map' });
    } catch (error) {
      failed.push({
        id: typeof (source.instructionId ?? source.id) === 'string' ? (source.instructionId ?? source.id) as string : '*',
        error: `Source scan failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
  return results;
}

// Scans instructions/*.json in the repo
function scanInstructionFiles(
  repoPath: string,
  repoId: string,
): Candidate[] {
  const results: Candidate[] = [];
  const instrDir = path.join(repoPath, 'instructions');
  if (!fs.existsSync(instrDir) || !fs.statSync(instrDir).isDirectory()) return results;

  const files = fs.readdirSync(instrDir).filter(
    (f) => f.endsWith('.json') && !f.startsWith('_'),
  );

  for (const file of files) {
    const filePath = path.join(instrDir, file);
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, unknown>;

      // Must have id, title, body to be a valid instruction
      if (!parsed.id || !parsed.title || !parsed.body) continue;
      if (typeof parsed.id !== 'string' || typeof parsed.title !== 'string' || typeof parsed.body !== 'string') continue;

      // `hash` digests the WHOLE source file and is kept for provenance/audit.
      // It must not be used as sourceHash: #643 -- sourceHash is defined as the
      // canonical hash of the BODY, so storing a file digest here meant every
      // scan-promoted entry was permanently flagged by integrity_verify.
      const hash = sha256(raw);
      const now = new Date().toISOString();
      const supplied = suppliedFromInstructionFile(parsed);

      // A new id: the file's own fields over promote defaults. #701: every field
      // the file supplies is kept, extensions / riskScore / priorityTier /
      // reviewIntervalDays / changeLog included, which used to be dropped.
      const entry: InstructionEntry = {
        priority: 50,
        audience: 'all',
        requirement: 'recommended',
        categories: ['instruction'],
        contentType: 'instruction',
        version: '1.0.0',
        status: 'approved',
        owner: 'promote_from_repo',
        classification: 'internal',
        semanticSummary: deriveSemanticSummary(parsed.body as string, parsed.title as string),
        sourceWorkspace: repoId,
        createdByAgent: 'promote_from_repo',
        createdAt: now,
        ...supplied,
        id: parsed.id as string,
        title: parsed.title as string,
        body: parsed.body as string,
        primaryCategory: (parsed.primaryCategory as string) || (Array.isArray(parsed.categories) && parsed.categories.length ? parsed.categories[0] as string : 'instruction'),
        sourceHash: computeBodyIntegrityHash(parsed.body as string),
        schemaVersion: SCHEMA_VERSION,
        updatedAt: now,
      } as InstructionEntry;

      results.push({ entry, supplied, hash, source: 'file' });
    } catch {
      // skip malformed JSON
    }
  }
  return results;
}

// ---------------------------------------------------------------------------
// Handler Registration
// ---------------------------------------------------------------------------

registerHandler('promote_from_repo', (params: PromoteParams) => {
  const { scope = 'all', force = false, dryRun = false } = params;

  // Validate repoPath
  if (!params.repoPath || typeof params.repoPath !== 'string') {
    return { error: 'repoPath is required and must be a string' };
  }
  // Security: resolve to absolute path to prevent path injection via relative segments
  const repoPath = path.resolve(params.repoPath);
  const repoId = params.repoId || path.basename(repoPath);

  if (!fs.existsSync(repoPath) || !fs.statSync(repoPath).isDirectory()) {
    return { error: `repoPath does not exist or is not a directory: ${repoPath}` };
  }

  const promoted: string[] = [];
  const skipped: string[] = [];
  const failed: FailedEntry[] = [];
  const conflicts: RevisionConflict[] = [];
  const dryRunEntries: DryRunEntry[] = [];

  // Collect candidates from promotion map + instruction files
  const candidates: Candidate[] = [];

  // 1. Promotion map
  const mapLoad = loadPromotionMap(repoPath);
  if (mapLoad.error) {
    failed.push({ id: 'promotion-map.json', error: mapLoad.error });
  }
  if (mapLoad.map) {
    candidates.push(...scanMappedSources(repoPath, mapLoad.map, scope, failed, repoId));
  }

  // 2. Instruction files (when scope is 'all' or 'instructions')
  if (scope === 'all' || scope === 'instructions') {
    candidates.push(...scanInstructionFiles(repoPath, repoId));
  }

  // Dedup: if same ID appears from both map and file, prefer map
  const seen = new Set<string>();
  const deduped: typeof candidates = [];
  for (const c of candidates) {
    if (!seen.has(c.entry.id)) {
      seen.add(c.entry.id);
      deduped.push(c);
    }
  }

  // Load current index state
  let IndexState;
  try {
    IndexState = ensureLoaded();
  } catch (e) {
    return {
      repoPath,
      repoId,
      promoted: [],
      skipped: [],
      failed: [{ id: '*', error: `Failed to load index state: ${e instanceof Error ? e.message : String(e)}` }],
      total: deduped.length,
      promotedAt: new Date().toISOString(),
    };
  }
  const classifier = new ClassificationService();

  // Process each candidate
  for (const candidate of deduped) {
    const { hash } = candidate;
    const id = candidate.entry.id;

    // Validate instruction ID format
    if (!isValidInstructionId(id)) {
      failed.push({ id, error: `Invalid instruction ID format: ${id}` });
      continue;
    }

    // #685/#701: an id the index already holds is MERGED, not rebuilt: the
    // source's fields overlay the existing entry, everything else is kept.
    const existing = IndexState.byId.get(id);
    const entry = existing
      ? mergePromotedEntry(existing, candidate.supplied, { repoId, now: new Date().toISOString() })
      : candidate.entry;

    // Validate entry has minimum required fields
    try {
      classifier.normalize(entry); // will throw if fundamentally invalid
    } catch (e) {
      failed.push({
        id: entry.id,
        error: `Schema validation failed: ${e instanceof Error ? e.message : String(e)}`,
      });
      continue;
    }

    // #643 made both sides derive sourceHash the same way, but sourceHash is a
    // BODY hash: comparing it alone skipped a source that changed only its
    // supplied metadata (#685). Skip only when the merge persists nothing new.
    if (existing && !force && isUnchangedByPromote(existing, entry)) {
      // Nothing would change — skip
      if (dryRun) {
        dryRunEntries.push({ id: entry.id, title: entry.title, action: 'skip' });
      }
      skipped.push(entry.id);
      continue;
    }

    const action: 'add' | 'update' = existing ? 'update' : 'add';

    if (dryRun) {
      dryRunEntries.push({ id: entry.id, title: entry.title, action });
      continue;
    }

    // Write entry to index. A server-driven transform (design §5.2): conditioned
    // on the revision read above (0 = absent); a conflict is skipped and
    // reported, never retried (Epic #668 S5).
    try {
      writeEntry(entry, { expectedRevision: existing ? revisionOf(existing) : 0, mutation: 'promote' });
      promoted.push(entry.id);

      logAudit('promote_from_repo', entry.id, {
        repoPath,
        repoId,
        action,
        sourceHash: hash,
      });
    } catch (e) {
      const conflict = conflictFromError('promote_from_repo', e);
      if (conflict) { conflicts.push(conflict); continue; }
      failed.push({
        id: entry.id,
        error: `Write failed: ${e instanceof Error ? e.message : String(e)}`,
      });
    }
  }

  // writeEntry() already calls touchIndexVersion() for each entry,
  // so no explicit touch needed here.

  const result: PromoteFromRepoResult = {
    repoPath,
    repoId,
    promoted,
    skipped,
    failed,
    total: deduped.length,
    promotedAt: new Date().toISOString(),
  };

  if (conflicts.length) result.conflicts = conflicts;
  if (dryRun) {
    result.dryRunEntries = dryRunEntries;
  }

  return result;
});
