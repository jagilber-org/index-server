// index_patch — partial instruction body patching (#486).
//
// Rationale (DC-2): the only pre-existing way to change a body was `index_add`
// with `overwrite:true`, which requires resending the entire body. That costs
// tokens twice, risks silent truncation when an LLM regenerates a large body,
// and offers no lost-update protection. This handler mutates a body in place
// via bounded operations and an optional `expectedSourceHash` precondition.
//
// NOTE: this file is separate from `instructions.patch.ts`, which despite its
// name hosts the GOVERNANCE surface (index_governanceHash / index_governanceUpdate).
import { InstructionEntry } from '../../models/instruction';
import { registerHandler } from '../../server/registry';
import { ensureLoaded, invalidate, touchIndexVersion, writeEntry } from '../indexContext';
import { logAudit } from '../auditLog';
import { attemptManifestUpdate } from '../manifestManager';
import { getRuntimeConfig } from '../../config/runtimeConfig';
import { computeBodyIntegrityHash } from '../bodyHash';
import { deriveSemanticSummary } from '../classificationService';
import { guard, bumpVersion, createChangeLogEntry, clampBodyOffset, normalizeInputCategories, snapWindowEnd } from './instructions.shared';
import { casRevisionFor, checkExpectedRevision, parseExpectedRevision, revisionConflictFromError, revisionFailureFromError } from './revisionPrecondition';

/** Operations supported by `index_patch`. */
export const PATCH_OPS = ['splice', 'append', 'prepend', 'replace', 'metadata'] as const;
export type PatchOp = (typeof PATCH_OPS)[number];

export interface PatchParams {
  id?: string;
  op?: string;
  /** Text to insert (splice) or concatenate (append/prepend). */
  text?: string;
  /** Splice window start, in UTF-16 code units. Mirrors `get`'s bodyOffset. */
  bodyOffset?: number;
  /** Number of code units to remove at bodyOffset. Defaults to 0 (pure insert). */
  bodyLength?: number;
  /** Literal substring to find (replace). Never interpreted as a regex. */
  find?: string;
  replaceWith?: string;
  replaceAll?: boolean;
  /** Optimistic-concurrency precondition; refuse if the stored hash differs. */
  expectedSourceHash?: string;
  /** Compare-and-swap on contentRevision (#682); refuse if the entry moved since it was read. */
  expectedRevision?: number;
  bump?: 'patch' | 'minor' | 'major' | 'none';
  summary?: string;
  dryRun?: boolean;
  /** Metadata fields (op: 'metadata' only) */
  title?: string;
  semanticSummary?: string;
  categories?: string[];
  primaryCategory?: string;
  contentType?: string;
}

interface PatchFailure { id: string; error: string; reason?: string; [k: string]: unknown }

function failure(id: string, error: string, extra: Record<string, unknown> = {}): PatchFailure {
  logAudit('patch', id, { changed: false, error, ...extra });
  return { id, error, ...extra };
}

/**
 * Apply the requested operation to `body`, returning the new body or a failure.
 * Pure: performs no I/O and mutates nothing.
 */
function applyOp(id: string, op: PatchOp, body: string, p: PatchParams): { body: string } | { failure: PatchFailure } {
  switch (op) {
    case 'append':
    case 'prepend': {
      if (typeof p.text !== 'string') {
        return { failure: failure(id, 'invalid_params', { reason: `op "${op}" requires a string "text" parameter` }) };
      }
      return { body: op === 'append' ? body + p.text : p.text + body };
    }
    case 'splice': {
      if (typeof p.bodyOffset !== 'number' || !Number.isFinite(p.bodyOffset)) {
        return { failure: failure(id, 'invalid_params', { reason: 'op "splice" requires a numeric "bodyOffset" parameter' }) };
      }
      const text = typeof p.text === 'string' ? p.text : '';
      // Window resolution is shared with the `get` read path so a window that
      // was read out can be written back over exactly the same characters (DI-4).
      const start = clampBodyOffset(body, p.bodyOffset);
      const removeRaw = typeof p.bodyLength === 'number' && Number.isFinite(p.bodyLength)
        ? Math.max(Math.trunc(p.bodyLength), 0)
        : 0;
      const end = snapWindowEnd(body, start, start + removeRaw);
      return { body: body.slice(0, start) + text + body.slice(end) };
    }
    case 'replace': {
      if (typeof p.find !== 'string' || p.find.length === 0) {
        return { failure: failure(id, 'invalid_params', { reason: 'op "replace" requires a non-empty "find" parameter' }) };
      }
      const replaceWith = typeof p.replaceWith === 'string' ? p.replaceWith : '';
      if (!body.includes(p.find)) {
        return { failure: failure(id, 'find_not_found', { find: p.find }) };
      }
      if (p.replaceAll === true) {
        // split/join keeps `find` literal; String.replace would honour $-patterns.
        return { body: body.split(p.find).join(replaceWith) };
      }
      const at = body.indexOf(p.find);
      return { body: body.slice(0, at) + replaceWith + body.slice(at + p.find.length) };
    }
    default:
      return { failure: failure(id, 'invalid_params', { reason: `unknown op "${op}"`, validOps: [...PATCH_OPS] }) };
  }
}

registerHandler('index_patch', guard('index_patch', (p: PatchParams) => {
  const id = typeof p?.id === 'string' ? p.id.trim() : '';
  if (!id) {
    return { id: 'unknown', error: 'invalid_params', reason: 'missing required "id" parameter' };
  }
  const op = p.op as PatchOp;
  if (typeof p.op !== 'string' || !(PATCH_OPS as readonly string[]).includes(p.op)) {
    return failure(id, 'invalid_params', { reason: `unknown op "${String(p.op)}"`, validOps: [...PATCH_OPS] });
  }
  const expected = parseExpectedRevision(p.expectedRevision);
  if (expected.invalid) return failure(id, 'invalid_params', { reason: expected.invalid });

  const st = ensureLoaded();
  const existing = st.byId.get(id);
  if (!existing) {
    logAudit('patch', id, { changed: false, notFound: true });
    return { id, notFound: true };
  }

  const previousBody = typeof existing.body === 'string' ? existing.body : '';
  const previousSourceHash = existing.sourceHash;

  // Optimistic concurrency: refuse before computing or writing anything.
  if (typeof p.expectedSourceHash === 'string' && p.expectedSourceHash !== previousSourceHash) {
    return failure(id, 'precondition_failed', {
      expectedSourceHash: p.expectedSourceHash,
      actualSourceHash: previousSourceHash,
      hint: 'The instruction changed since it was read. Re-read the entry and retry the patch against the current sourceHash.',
    });
  }
  const revisionConflict = checkExpectedRevision('patch', existing, expected.value);
  if (revisionConflict) return revisionConflict;
  // #682: every write is conditioned on the revision read here (implicit CAS when the caller sent none).
  const writeOpts = { expectedRevision: casRevisionFor(existing, expected.value) };

  // ── metadata op: update title/semanticSummary/categories/primaryCategory/contentType ──
  if (op === 'metadata') {
    const record: InstructionEntry = { ...existing };
    let changed = false;

    if (typeof p.title === 'string' && p.title.trim() && p.title.trim() !== existing.title) {
      record.title = p.title.trim();
      changed = true;
    }
    if (typeof p.semanticSummary === 'string') {
      const ss = p.semanticSummary.trim();
      if (ss.length > 600) {
        return failure(id, 'invalid_params', { reason: 'semanticSummary exceeds 600 character limit', length: ss.length });
      }
      if (ss && ss !== existing.semanticSummary) {
        record.semanticSummary = ss;
        changed = true;
      }
    }
    if (Array.isArray(p.categories) && p.categories.length > 0) {
      const cats = normalizeInputCategories(p.categories);
      if (cats.length > 0 && JSON.stringify(cats) !== JSON.stringify([...(existing.categories || [])].sort())) {
        record.categories = cats;
        const pc = p.primaryCategory?.trim().toLowerCase() || cats[0];
        record.primaryCategory = cats.includes(pc) ? pc : cats[0];
        changed = true;
      }
    } else if (typeof p.primaryCategory === 'string' && p.primaryCategory.trim()) {
      const pc = p.primaryCategory.trim().toLowerCase();
      const existingCats = (existing.categories || []).map(c => c.toLowerCase());
      if (existingCats.length > 0 && !existingCats.includes(pc)) {
        return failure(id, 'invalid_params', { reason: 'primaryCategory must be a member of categories', primaryCategory: pc, categories: existing.categories });
      }
      if (pc !== existing.primaryCategory) {
        record.primaryCategory = pc;
        changed = true;
      }
    }
    if (typeof p.contentType === 'string' && p.contentType.trim() && p.contentType.trim() !== existing.contentType) {
      record.contentType = p.contentType.trim() as InstructionEntry['contentType'];
      changed = true;
    }

    if (!changed) return { id, changed: false, op };

    const now = new Date().toISOString();
    const bump = p.bump && p.bump !== 'none' ? p.bump : null;
    const bumpedVersion = bump ? bumpVersion(existing.version, bump) : null;

    if (bumpedVersion && bumpedVersion !== existing.version) {
      record.version = bumpedVersion;
      record.changeLog = [
        ...(existing.changeLog || []),
        createChangeLogEntry(bumpedVersion, p.summary?.trim() || 'metadata update via index_patch'),
      ];
    }
    record.updatedAt = now;

    if (p.dryRun === true) {
      return {
        id, changed: true, dryRun: true, op,
        sourceHash: existing.sourceHash,
        version: bumpedVersion ?? existing.version,
      };
    }

    let contentRevision: number;
    try { ({ contentRevision } = writeEntry(record, { ...writeOpts, mutation: 'patch', summary: p.summary })); } catch (err) {
      const conflict = revisionFailureFromError('patch', err) ?? revisionConflictFromError('patch', err);
      if (conflict) return conflict;
      const detail = (err as Error).message || 'unknown';
      const safeDetail = detail.replace(/[A-Za-z]:\\[^\s'"`]+/g, '<redacted-path>').replace(/\/(?:[^\s/'"`]+\/)+[^\s/'"`]+/g, '<redacted-path>');
      logAudit('patch', id, { changed: false, error: detail, writeFailure: true, op });
      return { id, error: 'write-failed', detail: safeDetail };
    }

    // No embedding signal needed: vectors are keyed on the embedded
    // title+semanticSummary text, so the next search re-embeds exactly the
    // entries whose text changed (#675).
    touchIndexVersion(); invalidate(); ensureLoaded();

    const resp = {
      id, changed: true, op,
      sourceHash: existing.sourceHash,
      version: record.version,
      contentRevision,
      updatedAt: now,
      title: record.title,
      semanticSummary: record.semanticSummary,
      categories: record.categories,
      primaryCategory: record.primaryCategory,
      contentType: record.contentType,
    };
    logAudit('patch', id, { changed: true, op, version: record.version });
    attemptManifestUpdate();
    return resp;
  }

  const applied = applyOp(id, op, previousBody, p);
  if ('failure' in applied) return applied.failure;
  const nextBody = applied.body;

  // The store trims every body (ClassificationService.normalize), and the stored
  // `previousBody` is already trimmed, so compare trimmed bytes: a patch that only
  // adds leading/trailing whitespace would store identical bytes, so it writes
  // nothing and mints no revision (#735 R4 amendment).
  const storedNextBody = nextBody.trim();
  if (storedNextBody === previousBody) {
    return { id, changed: false, op, bodyLength: storedNextBody.length };
  }

  // A-6: body-size limits are enforced at every write path. Without this,
  // repeated appends would be a trivial bypass of the index_add/index_import cap.
  const { bodyWarnLength } = getRuntimeConfig().index;
  if (nextBody.length > bodyWarnLength) {
    return failure(id, 'body_limit_exceeded', {
      bodyLength: nextBody.length,
      maxLength: bodyWarnLength,
      guidance: `Body exceeds the ${bodyWarnLength}-character limit (${nextBody.length} chars). Please split into multiple cross-linked instructions, refine/compress content, or categorize sections as separate entries. Use categories and cross-references (e.g., "See also: <sibling-id>") to maintain discoverability.`,
    });
  }
  if (!storedNextBody.length) {
    return failure(id, 'empty_body', { reason: 'patch would leave the instruction body empty' });
  }

  // The op itself works on the untrimmed body, so `bodyOffset` keeps round-trip
  // symmetry with the windowed `get` read (DI-4); the store trims on write.
  const sourceHash = computeBodyIntegrityHash(nextBody);
  const now = new Date().toISOString();
  // #735: any stored-byte difference is written (above), but only a canonical change
  // bumps the version, appends a changeLog line or re-derives the summary, so a
  // whitespace-only edit keeps all three. Compared against the previous body,
  // never the stored sourceHash, which can be stale. The bump defaults to patch;
  // 'none' opts out.
  const bodyChanged = sourceHash !== computeBodyIntegrityHash(previousBody);
  const bump = bodyChanged && p.bump !== 'none' ? (p.bump ?? 'patch') : null;
  const bumpedVersion = bump ? bumpVersion(existing.version, bump) : null;
  const nextVersion = bumpedVersion ?? existing.version;

  if (p.dryRun === true) {
    return {
      id,
      changed: true,
      dryRun: true,
      op,
      sourceHash,
      previousSourceHash,
      bodyLength: nextBody.length,
      previousBodyLength: previousBody.length,
      version: nextVersion,
    };
  }

  // #810: re-derive the summary from the new body; a copy of `existing` would keep
  // the old body's summary. A `semanticSummary` param is op:"metadata" only.
  const semanticSummary = bodyChanged ? deriveSemanticSummary(nextBody, existing.title) : existing.semanticSummary;
  const record: InstructionEntry = { ...existing, body: nextBody, semanticSummary, sourceHash, updatedAt: now };
  if (bumpedVersion && bumpedVersion !== existing.version) {
    record.version = bumpedVersion;
    record.changeLog = [
      ...(existing.changeLog || []),
      createChangeLogEntry(bumpedVersion, p.summary?.trim() || `patched via index_patch (${op})`),
    ];
  }

  let contentRevision: number;
  try {
    ({ contentRevision } = writeEntry(record, { ...writeOpts, mutation: 'patch', summary: p.summary }));
  } catch (err) {
    const conflict = revisionFailureFromError('patch', err) ?? revisionConflictFromError('patch', err);
    if (conflict) return conflict;
    const detail = (err as Error).message || 'unknown';
    const errorType = err instanceof Error ? err.constructor.name : typeof err;
    const stack = err instanceof Error ? err.stack?.slice(0, 500) : undefined;
    // #132 parity: full detail (including paths) stays in the audit log; the
    // caller receives a path-redacted version.
    const safeDetail = detail.replace(/[A-Za-z]:\\[^\s'"`]+/g, '<redacted-path>').replace(/\/(?:[^\s/'"`]+\/)+[^\s/'"`]+/g, '<redacted-path>');
    logAudit('patch', id, { changed: false, error: detail, errorType, stack, writeFailure: true, op });
    return { id, error: 'write-failed', detail: safeDetail, errorType };
  }

  touchIndexVersion();
  invalidate();
  ensureLoaded();

  const resp = {
    id,
    changed: true,
    op,
    sourceHash,
    previousSourceHash,
    bodyLength: nextBody.length,
    previousBodyLength: previousBody.length,
    version: record.version,
    contentRevision,
    updatedAt: now,
  };
  logAudit('patch', id, { changed: true, op, sourceHash, previousSourceHash, bodyLength: nextBody.length, version: record.version });
  attemptManifestUpdate();
  return resp;
}));

export {};
