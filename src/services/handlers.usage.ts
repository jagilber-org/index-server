import { registerHandler } from '../server/registry';
import { ensureLoaded, incrementUsage, loadUsageSnapshot } from './indexContext';
import { knownImpressionCount } from './indexUsage';
import { USAGE_ACTIONS, USAGE_SIGNALS } from './protocolEnums';

const VALID_ACTIONS = new Set<string>(USAGE_ACTIONS);
const VALID_SIGNALS = new Set<string>(USAGE_SIGNALS);

function invalidParam(message: string): Error & { code: number } {
  return Object.assign(new Error(message), { code: -32602 });
}

registerHandler('usage_track', (p: { id?: string; instructionId?: string; action?: string; signal?: string; comment?: string }) => {
  // Ergonomic alias: search/query results expose the identifier as
  // `instructionId`, so accept it as a synonym for the canonical `id`.
  const id = p.id ?? p.instructionId;
  if (!id) return { error: 'missing id' };
  if (p.action !== undefined && !VALID_ACTIONS.has(p.action)) {
    throw invalidParam(`Invalid usage action "${p.action}". Expected one of: retrieved, applied, cited.`);
  }
  if (p.signal !== undefined && !VALID_SIGNALS.has(p.signal)) {
    throw invalidParam(`Invalid usage signal "${p.signal}". Expected one of: helpful, not-relevant, outdated, applied.`);
  }
  const opts = { action: p.action, signal: p.signal, comment: p.comment };
  const r = incrementUsage(id, opts);
  if (!r) return { notFound: true };
  return r;
});

registerHandler('usage_hotset', (p: { limit?: number }) => {
  const st = ensureLoaded();
  const snap = loadUsageSnapshot() as Record<string, { lastSignal?: string; lastComment?: string }>;
  const limit = Math.max(1, Math.min(p.limit ?? 10, 100));

  const items = [...st.list]
    .filter(e => (e.usageCount ?? 0) > 0)
    .sort((a, b) => {
      // Issue #418: rank by applied (strongest signal) then retrieved, then recency.
      const aa = a.appliedCount ?? 0;
      const ba = b.appliedCount ?? 0;
      if (ba !== aa) return ba - aa;
      const ar = a.retrievedCount ?? 0;
      const br = b.retrievedCount ?? 0;
      if (br !== ar) return br - ar;
      return (b.lastUsedAt || '').localeCompare(a.lastUsedAt || '');
    })
    .slice(0, limit)
    .map(e => {
      const rec = snap[e.id] || {};
      const item: Record<string, unknown> = {
        id: e.id,
        usageCount: e.usageCount, // deprecated: retained as retrievedCount + appliedCount
        retrievedCount: e.retrievedCount ?? 0,
        appliedCount: e.appliedCount ?? 0,
        lastUsedAt: e.lastUsedAt,
      };
      // #679: search/query top-k appearances, not usage. Omitted while unknown (a pre-#679 record).
      const impressions = knownImpressionCount(e.id);
      if (impressions != null) item.impressionCount = impressions;
      if (e.lastRetrievedAt) item.lastRetrievedAt = e.lastRetrievedAt;
      if (e.lastAppliedAt) item.lastAppliedAt = e.lastAppliedAt;
      if (rec.lastSignal) item.lastSignal = rec.lastSignal;
      if (rec.lastComment) item.lastComment = rec.lastComment;
      if (e.signalHistory?.length) item.signalHistory = e.signalHistory;
      if (e.lastSignaledAt) item.lastSignaledAt = e.lastSignaledAt;
      return item;
    });

  return { hash: st.hash, count: items.length, items, limit };
});

export {};
