/**
 * Re-promotion merges onto the existing entry (#685, #701).
 *
 * promote_from_repo used to rebuild every candidate from scratch and write it
 * over whatever the index held: version reset to 1.0.0, changeLog dropped,
 * owner / semanticSummary / createdAt / sourceWorkspace replaced with promote
 * defaults, riskScore / priorityTier / reviewIntervalDays / extensions lost,
 * and the repoId pushed into categories every time.
 *
 * Now a source contributes only the fields it actually supplies (see
 * suppliedFromMapSource / suppliedFromInstructionFile). For an id already in
 * the index those are overlaid on the existing entry and everything else is
 * kept. A body change bumps the patch version and appends a changeLog entry,
 * unless the source pins its own version / changeLog. No repoId category is
 * ever added; provenance lives in sourceWorkspace, set only on first promote.
 */
import { isDeepStrictEqual } from 'node:util';
import type { InstructionEntry } from '../models/instruction';
import { computeBodyIntegrityHash } from './bodyHash';
import { bumpVersion, createChangeLogEntry } from './handlers/instructions.shared';
import { SCHEMA_VERSION } from '../versioning/schemaVersion';
import { deriveSemanticSummary } from './classificationService';

/** The fields a source actually provided. Absent means "keep what the index has". */
export type SuppliedFields = Partial<InstructionEntry>;

/** Fields an instructions/*.json source may carry through verbatim when present. */
const FILE_PASSTHROUGH = [
  'title', 'body', 'rationale', 'priority', 'audience', 'requirement', 'categories', 'primaryCategory',
  'contentType', 'version', 'status', 'owner', 'classification', 'semanticSummary', 'createdByAgent',
  'createdAt', 'links', 'extensions', 'riskScore', 'priorityTier', 'reviewIntervalDays', 'sourceWorkspace',
  'changeLog', 'lastReviewedAt', 'nextReviewDue', 'deprecatedBy', 'supersedes', 'workspaceId', 'userId', 'teamIds',
] as const satisfies ReadonlyArray<keyof InstructionEntry>;

/** Fields an instructions/*.json file supplies: every passthrough field it actually contains. */
export function suppliedFromInstructionFile(parsed: Record<string, unknown>): SuppliedFields {
  const out: Record<string, unknown> = {};
  for (const key of FILE_PASSTHROUGH) {
    if (parsed[key] !== undefined && parsed[key] !== null) out[key] = parsed[key];
  }
  return out as SuppliedFields;
}

/** A promotion-map source entry, as far as merging is concerned. */
export interface MapSourceFields {
  title: string;
  category?: string;
  scope?: string;
  categories?: string[];
  priority?: number;
  requirement?: string;
  contentType?: string;
  classification?: string;
}

/** Fields a promotion-map source supplies: title, the file content as body, and whatever it declares. */
export function suppliedFromMapSource(source: MapSourceFields, content: string): SuppliedFields {
  const out: SuppliedFields = { title: source.title, body: content };
  const declared = source.category || source.scope || (Array.isArray(source.categories) ? source.categories[0] : undefined);
  if (declared) {
    out.categories = Array.from(new Set([declared, ...(Array.isArray(source.categories) ? source.categories : [])]));
    out.primaryCategory = declared;
  }
  if (source.priority !== undefined) out.priority = source.priority;
  if (source.requirement) out.requirement = source.requirement as InstructionEntry['requirement'];
  if (source.contentType) out.contentType = source.contentType as InstructionEntry['contentType'];
  if (source.classification) out.classification = source.classification as InstructionEntry['classification'];
  return out;
}

/** promote_from_repo's old placeholder summary: "<title> — promoted from <repo>[ repository]". */
export function isPromotePlaceholderSummary(summary: string, title: string): boolean {
  return summary.startsWith(`${title} — promoted from `);
}

/**
 * True when the entry's summary was written by a person: present, not the
 * promote placeholder, and not simply what would be derived from its body.
 */
export function isCuratedSummary(entry: Pick<InstructionEntry, 'semanticSummary' | 'title' | 'body'>): boolean {
  const s = entry.semanticSummary;
  if (!s) return false;
  if (isPromotePlaceholderSummary(s, entry.title)) return false;
  return s !== deriveSemanticSummary(entry.body, entry.title);
}

/**
 * Overlay a re-promoted source on the entry the index already holds.
 * Keeps every field the source did not supply. On a body change, bumps the
 * patch version and appends a changeLog entry unless the source pinned its own.
 */
export function mergePromotedEntry(
  existing: InstructionEntry,
  supplied: SuppliedFields,
  opts: { repoId: string; now: string },
): InstructionEntry {
  const merged: InstructionEntry = { ...existing };
  for (const [key, value] of Object.entries(supplied)) {
    if (value !== undefined) (merged as unknown as Record<string, unknown>)[key] = value;
  }
  const bodyChanged = supplied.body !== undefined && computeBodyIntegrityHash(supplied.body) !== computeBodyIntegrityHash(existing.body);
  // #701 item 5: the embedder input is title + semanticSummary, never the body.
  // A summary nobody wrote (promote's placeholder, or the one derived from the
  // old body) is re-derived from the new body, so new body text can become
  // semantically reachable. A hand-set summary is kept: its body content
  // reaches semantic search through #676 (chunked body vectors), not here.
  const titleChanged = merged.title !== existing.title;
  if (supplied.semanticSummary === undefined && (bodyChanged || titleChanged) && !isCuratedSummary(existing)) {
    merged.semanticSummary = deriveSemanticSummary(merged.body, merged.title);
  }
  if (supplied.version === undefined) {
    merged.version = bodyChanged ? bumpVersion(existing.version, 'patch') : existing.version;
  }
  if (supplied.changeLog === undefined && merged.version !== existing.version) {
    const prior = Array.isArray(existing.changeLog) && existing.changeLog.length
      ? existing.changeLog
      : [{ version: existing.version || '1.0.0', changedAt: existing.createdAt || opts.now, summary: 'initial import' }];
    merged.changeLog = [...prior, createChangeLogEntry(merged.version as string, `promote_from_repo: body updated from ${opts.repoId}`)];
  }
  merged.sourceHash = computeBodyIntegrityHash(merged.body);
  merged.schemaVersion = SCHEMA_VERSION;
  merged.updatedAt = opts.now;
  return merged;
}

/** Stamped by every write or moved by usage tracking; never a change a source made. */
const VOLATILE_FIELDS: ReadonlySet<string> = new Set([
  'updatedAt', 'usageCount', 'retrievedCount', 'appliedCount', 'firstSeenTs', 'lastUsedAt', 'lastRetrievedAt', 'lastAppliedAt',
]);

/**
 * True when re-promoting would persist nothing new: the merged entry equals
 * the existing one on every persisted field. Dedup used to compare only the
 * body hash, so a source that changed just its supplied metadata (summary,
 * owner, priority, ...) was skipped and the change silently dropped.
 */
export function isUnchangedByPromote(existing: InstructionEntry, merged: InstructionEntry): boolean {
  const a = existing as unknown as Record<string, unknown>;
  const b = merged as unknown as Record<string, unknown>;
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (VOLATILE_FIELDS.has(key)) continue;
    if (!isDeepStrictEqual(a[key], b[key])) return false;
  }
  return true;
}
