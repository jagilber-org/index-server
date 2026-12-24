/**
 * Epic #668 S2: the persisted closed enums of the revision model.
 *
 * `mutationType` and the event `kind` are written into every revision and
 * event row by S3 (SQLite) and S4 (JSON), and read back by S6/S9 and by
 * history import (§12). A value added or renamed here changes persisted data,
 * so both lists are pinned to the design: §5.3's right-hand column and §7's
 * event kinds.
 */
import { describe, it, expect } from 'vitest';
import { MUTATION_TYPES, REVISION_EVENT_KINDS, REVISION_ACTOR_MAX_CHARS, isMutationType } from '../../../services/storage/revisionTypes';

describe('#668 S2 revision enums', () => {
  it('mutationType is the §5.3 closed enum', () => {
    expect([...MUTATION_TYPES]).toEqual([
      'add-overwrite', 'patch', 'governance', 'import', 'enrich', 'repair', 'groom', 'normalize',
      'promote', 'dashboard', 'archive-edit', 'restore-revision', 'restore-overwrite', 'remove',
      'seed-upgrade', 'auto-split',
    ]);
  });

  it('event kinds are the §7 set', () => {
    expect([...REVISION_EVENT_KINDS]).toEqual(['archived', 'restored', 'removed', 'pruned', 'recovered-aborted']);
  });

  it('actor is capped at 200 chars (§11.4)', () => {
    expect(REVISION_ACTOR_MAX_CHARS).toBe(200);
  });

  it('isMutationType accepts only enum members', () => {
    expect(isMutationType('patch')).toBe(true);
    expect(isMutationType('auto-split')).toBe(true);
    expect(isMutationType('Patch')).toBe(false);
    expect(isMutationType('delete')).toBe(false);
    expect(isMutationType(undefined)).toBe(false);
    expect(isMutationType(3)).toBe(false);
  });
});
