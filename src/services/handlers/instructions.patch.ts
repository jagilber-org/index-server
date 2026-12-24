import { InstructionEntry, PRIORITY_TIERS, REQUIREMENTS, STATUSES } from '../../models/instruction';
import { registerHandler } from '../../server/registry';
import { computeGovernanceHash, ensureLoaded, invalidate, projectGovernance, touchIndexVersion, writeEntry } from '../indexContext';
import { logAudit } from '../auditLog';
import { attemptManifestUpdate } from '../manifestManager';
import { incrementCounter } from '../features';
import { guard, bumpVersion, createChangeLogEntry, normalizeInputCategories } from './instructions.shared';
import { casRevisionFor, checkExpectedRevision, parseExpectedRevision, revisionConflictFromError, revisionFailureFromError } from './revisionPrecondition';

registerHandler('index_governanceHash', () => {
  const reloadFailures: string[] = [];
  let reloadSucceeded = false;
  const captureReloadFailure = (stage: string, error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error);
    reloadFailures.push(`${stage}: ${reason}`);
  };
  const reloadState = (stage: string) => {
    invalidate();
    try {
      const loaded = ensureLoaded();
      reloadSucceeded = true;
      return loaded;
    } catch (error) {
      captureReloadFailure(stage, error);
      throw error;
    }
  };
  let st = ensureLoaded();
  const now = Date.now();
  const loadedAgo = now - new Date(st.loadedAt).getTime();
  if (loadedAgo > 50) {
    try {
      // Force reload if stale — trust the store for freshness
      st = reloadState('stale-check');
    } catch { /* handled below */ }
  }
  let projections = st.list.slice().sort((a, b) => a.id.localeCompare(b.id)).map(projectGovernance);
  try {
    const storeCount = st.list.length;
    if (storeCount && (projections.length === 0 || projections.length < Math.floor(storeCount * 0.9))) {
      // Late materialization: reload from store to pick up any missing entries
      st = reloadState('late-materialization');
      projections = st.list.slice().sort((a, b) => a.id.localeCompare(b.id)).map(projectGovernance);
    }
  } catch { /* handled below */ }
  const governanceHash = computeGovernanceHash(st.list);
  if (projections.length && projections.length < Math.floor(st.list.length * 0.9) || projections.some(p => !p.owner)) {
    try {
      const st2 = reloadState('projection-repair');
      projections = st2.list.slice().sort((a, b) => a.id.localeCompare(b.id)).map(projectGovernance);
      try { incrementCounter('governance:projectionRepair'); } catch { /* counter-only — non-critical */ }
    } catch { /* handled below */ }
  }
  if (reloadFailures.length && !reloadSucceeded) {
    throw new Error(`index_governanceHash could not refresh index state: ${reloadFailures.join('; ')}`);
  }
  return { count: projections.length, governanceHash, items: projections };
});

registerHandler('index_governanceUpdate', guard('index_governanceUpdate', (p: { id: string; owner?: string; status?: string; lastReviewedAt?: string; nextReviewDue?: string; riskScore?: number; priority?: number; priorityTier?: string; requirement?: string; categories?: string[]; bump?: 'patch' | 'minor' | 'major' | 'none'; expectedRevision?: number }) => {
  const id = p.id;
  const st = ensureLoaded();
  const existing = st.byId.get(id);
  if (!existing) {
    logAudit('governanceUpdate', id, { changed: false, notFound: true });
    return { id, notFound: true };
  }
  // Read from store (in-memory), fall back to disk for JSON backend
  const record: InstructionEntry = { ...existing };
  let changed = false; const now = new Date().toISOString();
  const bump = p.bump || 'none';
  // #493: these fields are advertised by the dispatcher schema. Reject bad values
  // rather than dropping them, which previously reported changed:true and wrote nothing.
  const reject = (error: string, provided: unknown) => {
    logAudit('governanceUpdate', id, { changed: false, error, provided });
    return { id, error, provided };
  };
  // #682: compare-and-swap on contentRevision; implicit (the revision read here) when not supplied.
  const expected = parseExpectedRevision(p.expectedRevision);
  if (expected.invalid) return reject('invalid expectedRevision', p.expectedRevision);
  const revisionConflict = checkExpectedRevision('governanceUpdate', existing, expected.value);
  if (revisionConflict) return revisionConflict;
  if (p.owner && p.owner !== record.owner) { record.owner = p.owner; changed = true; }
  if (p.status) {
    const allowed: readonly InstructionEntry['status'][] = STATUSES;
    const desired = p.status === 'active' ? 'approved' : p.status;
    if (!allowed.includes(desired as InstructionEntry['status'])) {
      logAudit('governanceUpdate', id, { changed: false, error: 'invalid status', provided: p.status });
      return { id, error: 'invalid status', provided: p.status };
    }
    if (desired !== record.status) {
      record.status = desired as InstructionEntry['status'];
      changed = true;
    }
  }
  if (p.riskScore !== undefined) {
    if (typeof p.riskScore !== 'number' || !Number.isFinite(p.riskScore)) return reject('invalid riskScore', p.riskScore);
    if (p.riskScore !== record.riskScore) { record.riskScore = p.riskScore; changed = true; }
  }
  if (p.priority !== undefined) {
    if (!Number.isInteger(p.priority) || p.priority < 1 || p.priority > 100) return reject('invalid priority', p.priority);
    if (p.priority !== record.priority) { record.priority = p.priority; changed = true; }
  }
  if (p.priorityTier !== undefined) {
    if (!PRIORITY_TIERS.includes(p.priorityTier as (typeof PRIORITY_TIERS)[number])) return reject('invalid priorityTier', p.priorityTier);
    if (p.priorityTier !== record.priorityTier) { record.priorityTier = p.priorityTier as InstructionEntry['priorityTier']; changed = true; }
  }
  if (p.requirement !== undefined) {
    if (!REQUIREMENTS.includes(p.requirement as (typeof REQUIREMENTS)[number])) return reject('invalid requirement', p.requirement);
    if (p.requirement !== record.requirement) { record.requirement = p.requirement as InstructionEntry['requirement']; changed = true; }
  }
  if (p.categories !== undefined) {
    const cats = normalizeInputCategories(p.categories);
    if (cats.length === 0) return reject('categories must be a non-empty array of strings', p.categories);
    const prev = JSON.stringify(record.categories);
    if (JSON.stringify(cats) !== prev) { record.categories = cats; record.primaryCategory = cats[0]; changed = true; }
  }
  if (p.lastReviewedAt) { record.lastReviewedAt = p.lastReviewedAt; changed = true; }
  if (p.nextReviewDue) { record.nextReviewDue = p.nextReviewDue; changed = true; }
  if (bump && bump !== 'none') {
    const newVersion = bumpVersion(record.version, bump); if (newVersion !== record.version) { record.version = newVersion; record.changeLog = [...(record.changeLog || []), createChangeLogEntry(newVersion, `manual ${bump} bump via governanceUpdate`)]; changed = true; }
  }
  if (!changed) return { id, changed: false };
  record.updatedAt = now;
  let contentRevision: number;
  try { ({ contentRevision } = writeEntry(record, { expectedRevision: casRevisionFor(existing, expected.value), mutation: 'governance' })); } catch (err) {
    const conflict = revisionFailureFromError('governanceUpdate', err) ?? revisionConflictFromError('governanceUpdate', err);
    if (conflict) return conflict;
    const detail = (err as Error).message || 'unknown';
    const errorType = err instanceof Error ? err.constructor.name : typeof err;
    const stack = err instanceof Error ? err.stack?.slice(0, 500) : undefined;
    // #132: full detail (including paths) only goes to the audit log; client gets a path-redacted version
    const safeDetail = detail.replace(/[A-Za-z]:\\[^\s'"`]+/g, '<redacted-path>').replace(/\/(?:[^\s/'"`]+\/)+[^\s/'"`]+/g, '<redacted-path>');
    logAudit('governanceUpdate', id, { changed: false, error: detail, errorType, stack, writeFailure: true });
    return { id, error: 'write-failed', detail: safeDetail, errorType };
  }
  touchIndexVersion(); invalidate(); ensureLoaded();
  const resp = { id, changed: true, version: record.version, contentRevision, owner: record.owner, status: record.status, lastReviewedAt: record.lastReviewedAt, nextReviewDue: record.nextReviewDue, riskScore: record.riskScore, priority: record.priority, priorityTier: record.priorityTier, requirement: record.requirement, categories: record.categories };
  logAudit('governanceUpdate', id, { changed: true, version: record.version, owner: record.owner, status: record.status, lastReviewedAt: record.lastReviewedAt, nextReviewDue: record.nextReviewDue, riskScore: record.riskScore, priority: record.priority, priorityTier: record.priorityTier, requirement: record.requirement, categories: record.categories });
  attemptManifestUpdate();
  return resp;
}));

export {};
