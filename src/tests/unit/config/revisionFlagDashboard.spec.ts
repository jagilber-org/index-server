/**
 * Epic #668 S5: capture exists, so INDEX_SERVER_REVISION_HISTORY_ENABLED is
 * no longer `reserved` in the dashboard Configuration panel (Morpheus, #796
 * ruling 2). S8 (#805): the retention scheduler consumes the four retention
 * variables, so they are editable and experimental too (Morpheus S8 ruling 7).
 * S11: capture is on by default, so all five are stable, not experimental
 * (Morpheus stability ruling on #820).
 */
import { describe, it, expect } from 'vitest';
import { FLAG_REGISTRY } from '../../../services/handlers.dashboardConfig';

const flag = (name: string) => {
  const f = FLAG_REGISTRY.find(x => x.name === name);
  if (!f) throw new Error(`${name} is not in FLAG_REGISTRY`);
  return f;
};

describe('S5/S8 #668 revision flags in the dashboard', () => {
  it('HISTORY_ENABLED is editable, stable and restart-required', () => {
    const f = flag('INDEX_SERVER_REVISION_HISTORY_ENABLED');
    expect(f).toMatchObject({ editable: true, stability: 'stable', type: 'boolean', default: 'on', reloadBehavior: 'restart-required' });
    expect((f as { readonlyReason?: string }).readonlyReason).toBeUndefined();
  });

  it.each([
    'INDEX_SERVER_REVISION_MAX_PER_ENTRY',
    'INDEX_SERVER_REVISION_RETENTION_DAYS',
    'INDEX_SERVER_REVISION_HARD_CAP_PER_ENTRY',
    'INDEX_SERVER_REVISION_CLEANUP_INTERVAL_MS',
  ])('%s is editable and stable (S11: on by default) since S8 consumes it', name => {
    const f = flag(name);
    expect(f).toMatchObject({ editable: true, stability: 'stable', type: 'number', reloadBehavior: 'restart-required' });
    expect((f as { readonlyReason?: string }).readonlyReason).toBeUndefined();
  });
});
