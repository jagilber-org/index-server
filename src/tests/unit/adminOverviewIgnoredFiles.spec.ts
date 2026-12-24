/**
 * Release review (#867) item 5: a clean JSON catalog showed "index Skipped 3".
 * The loader counts support files it deliberately ignores (_manifest.json,
 * _skipped.json, the bootstrap denylist, templates) as scanned and skipped, and
 * the Overview docs call a non-zero Skipped a reason to read the logs. Files the
 * loader ignores by design are not entries, so they are neither Files nor
 * Skipped; Skipped counts real rejections only. The #356 invariant
 * files === accepted + skipped still holds.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

interface Summary { scanned: number; accepted: number; skipped: number; reasons?: Record<string, number> }
let mockState: { list: unknown[]; loadSummary?: Summary } = { list: [] };

vi.mock('../../services/indexContext', () => ({
  getIndexState: () => mockState,
  ensureLoaded: () => mockState,
  invalidate: () => undefined,
  touchIndexVersion: () => undefined,
}));

import { AdminPanel } from '../../dashboard/server/AdminPanel';

function set(summary: Summary): void {
  mockState = { list: Array.from({ length: summary.accepted }, (_, i) => ({ id: `i${i}`, schemaVersion: '10' })), loadSummary: summary };
}

describe('Overview counters leave out files the loader ignores by design (#867)', () => {
  let panel: AdminPanel;
  beforeEach(() => { panel = new AdminPanel(); });

  it('a clean catalog with support files shows Files = Accepted and Skipped 0', () => {
    set({ scanned: 18, accepted: 15, skipped: 3, reasons: { 'ignored:non-instruction-config': 1, 'ignored:governance-denylist': 2 } });
    const s = panel.getAdminStats().indexStats;
    expect(s).toMatchObject({ acceptedInstructions: 15, rawFileCount: 15, skippedInstructions: 0 });
  });

  it('a real rejection is still counted as skipped next to ignored files', () => {
    set({ scanned: 19, accepted: 15, skipped: 4, reasons: { 'ignored:non-instruction-config': 2, 'ignored:template': 1, schema: 1 } });
    const s = panel.getAdminStats().indexStats;
    expect(s).toMatchObject({ acceptedInstructions: 15, rawFileCount: 16, skippedInstructions: 1 });
    expect(s.acceptedInstructions + s.skippedInstructions).toBe(s.rawFileCount);
  });

  it('a summary without reasons behaves as before', () => {
    set({ scanned: 10, accepted: 8, skipped: 2 });
    expect(panel.getAdminStats().indexStats).toMatchObject({ rawFileCount: 10, skippedInstructions: 2 });
  });
});
