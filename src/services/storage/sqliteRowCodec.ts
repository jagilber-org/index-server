/**
 * Row <-> InstructionEntry mapping for the sqlite catalog tables. Moved out of
 * sqliteStore.ts unchanged (#682) so the store keeps room under its 1000-line
 * CQ-1 cap for the revision slices of #668.
 */
import { InstructionEntry, AUDIENCES } from '../../models/instruction.js';

/** Map DB row (snake_case) to InstructionEntry (camelCase). */
export function rowToEntry(row: Record<string, unknown>): InstructionEntry {
  return withoutUnset({
    id: row.id as string,
    title: row.title as string,
    body: row.body as string,
    rationale: row.rationale as string | undefined,
    priority: row.priority as number,
    audience: row.audience as InstructionEntry['audience'],
    requirement: row.requirement as InstructionEntry['requirement'],
    categories: safeJsonParse(row.categories as string, []),
    contentType: (row.content_type as InstructionEntry['contentType']) ?? 'instruction',
    primaryCategory: row.primary_category as string | undefined,
    sourceHash: row.source_hash as string,
    schemaVersion: row.schema_version as string,
    deprecatedBy: row.deprecated_by as string | undefined,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
    version: row.version as string | undefined,
    status: row.status as InstructionEntry['status'],
    owner: row.owner as string | undefined,
    priorityTier: row.priority_tier as InstructionEntry['priorityTier'],
    classification: row.classification as InstructionEntry['classification'],
    lastReviewedAt: row.last_reviewed_at as string | undefined,
    nextReviewDue: row.next_review_due as string | undefined,
    reviewIntervalDays: row.review_interval_days as number | undefined,
    changeLog: safeJsonParse(row.change_log as string, undefined),
    supersedes: row.supersedes as string | undefined,
    archivedAt: row.archived_at as string | undefined,
    workspaceId: row.workspace_id as string | undefined,
    userId: row.user_id as string | undefined,
    teamIds: nonEmpty(safeJsonParse<string[] | undefined>(row.team_ids as string, undefined)),
    semanticSummary: row.semantic_summary as string | undefined,
    createdByAgent: row.created_by_agent as string | undefined,
    sourceWorkspace: row.source_workspace as string | undefined,
    links: nonEmpty(safeJsonParse<InstructionEntry['links']>(row.links as string, undefined)),
    extensions: safeJsonParse(row.extensions as string, undefined),
    riskScore: row.risk_score as number | undefined,
    usageCount: row.usage_count as number | undefined,
    firstSeenTs: row.first_seen_ts as string | undefined,
    lastUsedAt: row.last_used_at as string | undefined,
    // Split usage counters (issue #418). NULL is preserved as undefined so that
    // rows written before these columns existed still read as "unknown" and go
    // through the legacy usageCount backfill, rather than being asserted as a
    // real 0/0 split that would erase a legacy total.
    retrievedCount: (row.retrieved_count as number | null | undefined) ?? undefined,
    appliedCount: (row.applied_count as number | null | undefined) ?? undefined,
    lastRetrievedAt: (row.last_retrieved_at as string | null | undefined) ?? undefined,
    lastAppliedAt: (row.last_applied_at as string | null | undefined) ?? undefined,
    // #682: absent only on a read-only open of a pre-v4 DB; revisionOf() reads that as 1.
    contentRevision: (row.content_revision as number | null | undefined) ?? undefined,
  });
}

/**
 * Leave out every field the row holds as NULL (#867 round 3). The JSON backend
 * omits an unset field; SQLite returned it as `null` (rationale, deprecatedBy,
 * supersedes, archivedAt, workspaceId, userId, createdByAgent, sourceWorkspace),
 * and an agent that sent such an entry back to index_add or index_import was
 * refused with "expected string, received null". Both backends now return the
 * same shape for the same entry. An empty `teamIds` or `links` list is left
 * out the same way.
 */
/** The column holds `[]` for an unset list; the JSON backend leaves the field out. */
function nonEmpty<T>(v: T[] | undefined): T[] | undefined {
  return Array.isArray(v) && v.length === 0 ? undefined : v;
}

function withoutUnset<T extends object>(e: T): T {
  for (const k of Object.keys(e) as Array<keyof T>) if (e[k] === null || e[k] === undefined) delete e[k];
  return e;
}

/** Map an `instructions_archive` row to an InstructionEntry (with archive fields). */
export function archiveRowToEntry(row: Record<string, unknown>): InstructionEntry {
  const base = rowToEntry(row);
  return withoutUnset({
    ...base,
    archivedBy: (row.archived_by as string | null | undefined) ?? undefined,
    archiveReason: (row.archive_reason as InstructionEntry['archiveReason']) ?? undefined,
    archiveSource: (row.archive_source as InstructionEntry['archiveSource']) ?? undefined,
    restoreEligible: row.restore_eligible == null
      ? undefined
      : Boolean(row.restore_eligible),
  });
}

/** Safely parse a JSON string, returning fallback on failure. */
export function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (raw == null) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/** Strip undefined values from entry to avoid SQLite binding issues. */
export function val(v: unknown): unknown {
  return v === undefined ? null : v;
}

/**
 * Coerce audience to a valid scalar — arrays/objects crash SQLite bind.
 *
 * Semantics are deliberately identical to `migrateAudience()` in
 * schemaMigrationService.ts, which is the other coercion of this same concept:
 *
 *   array      -> first member that is IN the audience enum, else 'all'
 *   string     -> passed through (migrateAudience owns legacy-alias mapping)
 *   otherwise  -> 'all'
 *
 * The array arm must test enum MEMBERSHIP, not just `typeof === 'string'`.
 * Returning `v[0]` unchecked persists an out-of-enum audience into the store —
 * a silent data-integrity defect, where the crash it replaced was at least
 * loud. Both arms derive from the AUDIENCES tuple so the two layers cannot
 * drift apart; `audienceEnumParity.spec.ts` pins that they agree.
 */
export function audienceVal(v: unknown): string {
  if (Array.isArray(v)) {
    const first = v.find(
      (x: unknown): x is string => typeof x === 'string' && (AUDIENCES as readonly string[]).includes(x),
    );
    return first ?? 'all';
  }
  if (typeof v === 'string') return v;
  return 'all';
}
