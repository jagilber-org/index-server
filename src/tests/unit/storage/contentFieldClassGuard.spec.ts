/**
 * Epic #668 S2: the canonical content-projection guard (design §4.3).
 *
 * `CONTENT_FIELD_CLASS` (contentRevision.ts) is the ONE field table: S1 made
 * it binary, S2 widens it to the design's five classes (doc §4.1, Trinity A6).
 * This spec fails CI when the persisted schema (schemas/instruction.schema.json)
 * and that table disagree:
 *  - a schema property is unclassified;
 *  - a classified name is not in the schema;
 *  - a name is classified twice;
 *  - a content field is server-managed (x-fieldClass).
 *
 * Each condition is falsified below against a mutated copy, so the guard is
 * shown to go red, not only to pass. The hash rows then derive their
 * expectations from the table itself and run the real contentHash /
 * projectSnapshot, including S1's rule that undefined, null and [] are absent.
 */
import { describe, it, expect } from 'vitest';
import canonicalSchema from '../../../../schemas/instruction.schema.json';
import {
  CONTENT_FIELD_CLASS,
  FIELD_CLASSES,
  contentHash,
  projectSnapshot,
  type FieldClass,
} from '../../../services/storage/contentRevision';
import { RECORD_PROPERTY_KEYS, SERVER_MANAGED_KEYS } from '../../../schemas/instructionSchema';
import type { InstructionEntry } from '../../../models/instruction';

interface Findings {
  unclassified: string[];
  notInSchema: string[];
  classifiedTwice: string[];
  serverManagedContent: string[];
  unknownClass: string[];
}

/**
 * The §4.3 rules over (schema properties, classification pairs). Pairs rather
 * than a Record so a duplicate can be expressed at all: the real table is an
 * object literal, where TypeScript already rejects a repeated key.
 */
function findings(
  schemaProps: Iterable<string>,
  classified: Iterable<[string, string]>,
  serverManaged: ReadonlySet<string>,
): Findings {
  const props = new Set(schemaProps);
  const seen = new Map<string, string>();
  const out: Findings = { unclassified: [], notInSchema: [], classifiedTwice: [], serverManagedContent: [], unknownClass: [] };
  for (const [name, cls] of classified) {
    if (seen.has(name)) out.classifiedTwice.push(name);
    seen.set(name, cls);
    if (!(FIELD_CLASSES as readonly string[]).includes(cls)) out.unknownClass.push(`${name}:${cls}`);
    if (!props.has(name)) out.notInSchema.push(name);
    if (cls === 'content' && serverManaged.has(name)) out.serverManagedContent.push(name);
  }
  for (const p of props) if (!seen.has(p)) out.unclassified.push(p);
  return out;
}

const NONE: Findings = { unclassified: [], notInSchema: [], classifiedTwice: [], serverManagedContent: [], unknownClass: [] };
const REAL_PAIRS = (): [string, string][] => Object.entries(CONTENT_FIELD_CLASS);
const fieldsOf = (cls: FieldClass): string[] =>
  Object.entries(CONTENT_FIELD_CLASS).filter(([, c]) => c === cls).map(([k]) => k).sort();

describe('#668 S2 canonical field table guard (design §4.3)', () => {
  it('classifies every persisted schema property exactly once, with no server-managed content field', () => {
    expect(findings(RECORD_PROPERTY_KEYS, REAL_PAIRS(), SERVER_MANAGED_KEYS)).toEqual(NONE);
  });

  it('uses the five design classes with the §4.1 membership (49 = 1 + 29 + 5 + 5 + 9)', () => {
    expect([...FIELD_CLASSES]).toEqual(['key', 'content', 'snapshot', 'lifecycle', 'telemetry']);
    expect(fieldsOf('key')).toEqual(['id']);
    expect(fieldsOf('snapshot')).toEqual(['contentRevision', 'createdAt', 'schemaVersion', 'sourceHash', 'updatedAt']);
    expect(fieldsOf('lifecycle')).toEqual(['archiveReason', 'archiveSource', 'archivedAt', 'archivedBy', 'restoreEligible']);
    expect(fieldsOf('telemetry')).toEqual([
      'appliedCount', 'firstSeenTs', 'lastAppliedAt', 'lastRetrievedAt', 'lastSignaledAt',
      'lastUsedAt', 'retrievedCount', 'signalHistory', 'usageCount',
    ]);
    expect(fieldsOf('content')).toEqual([
      'audience', 'body', 'categories', 'changeLog', 'classification', 'contentType', 'createdByAgent',
      'deprecatedBy', 'extensions', 'lastReviewedAt', 'links', 'nextReviewDue', 'owner', 'primaryCategory',
      'priority', 'priorityTier', 'rationale', 'requirement', 'reviewIntervalDays', 'riskScore',
      'semanticSummary', 'sourceWorkspace', 'status', 'supersedes', 'teamIds', 'title', 'userId',
      'version', 'workspaceId',
    ]);
    expect(Object.keys(CONTENT_FIELD_CLASS)).toHaveLength(RECORD_PROPERTY_KEYS.size);
    expect(RECORD_PROPERTY_KEYS.size).toBe(49);
  });

  // Falsification: each rule must turn red on a deliberately broken input.
  it('goes red on an unclassified schema property (reviewerNotes, as in §4.3)', () => {
    const schema = { ...canonicalSchema.properties, reviewerNotes: { type: 'string' } };
    expect(findings(Object.keys(schema), REAL_PAIRS(), SERVER_MANAGED_KEYS).unclassified).toEqual(['reviewerNotes']);
  });

  it('goes red on a classified name that is not in the schema', () => {
    const props = [...RECORD_PROPERTY_KEYS].filter(k => k !== 'rationale');
    expect(findings(props, REAL_PAIRS(), SERVER_MANAGED_KEYS).notInSchema).toEqual(['rationale']);
  });

  it('goes red on a name classified twice', () => {
    const pairs: [string, string][] = [...REAL_PAIRS(), ['body', 'snapshot']];
    expect(findings(RECORD_PROPERTY_KEYS, pairs, SERVER_MANAGED_KEYS).classifiedTwice).toEqual(['body']);
  });

  it('goes red on a content field that the schema marks server-managed', () => {
    const managed = new Set([...SERVER_MANAGED_KEYS, 'title']);
    expect(findings(RECORD_PROPERTY_KEYS, REAL_PAIRS(), managed).serverManagedContent).toEqual(['title']);
  });

  it('goes red on a class outside the five (the S1 binary "excluded")', () => {
    const pairs: [string, string][] = REAL_PAIRS().map(([k, c]) => [k, k === 'usageCount' ? 'excluded' : c]);
    expect(findings(RECORD_PROPERTY_KEYS, pairs, SERVER_MANAGED_KEYS).unknownClass).toEqual(['usageCount:excluded']);
  });
});

function base(): InstructionEntry {
  return {
    id: 'guard-668', title: 'T', body: 'B', priority: 50, audience: 'all', requirement: 'recommended',
    categories: ['c'], contentRevision: 3, sourceHash: 'a'.repeat(64), schemaVersion: '10',
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
  } as InstructionEntry;
}
const PROBE = '__probe__';
const withField = (f: string, v: unknown) => ({ ...base(), [f]: v }) as unknown as InstructionEntry;
const without = (f: string) => { const e = base() as unknown as Record<string, unknown>; delete e[f]; return e as unknown as InstructionEntry; };

describe('#668 S2 projection hash follows the table', () => {
  it.each(fieldsOf('content'))('content field %s moves the hash', (f) => {
    expect(contentHash(withField(f, PROBE))).not.toBe(contentHash(base()));
  });

  it.each(Object.keys(CONTENT_FIELD_CLASS).filter(k => CONTENT_FIELD_CLASS[k as keyof InstructionEntry] !== 'content'))(
    'non-content field %s never moves the hash',
    (f) => {
      expect(contentHash(withField(f, PROBE))).toBe(contentHash(base()));
    },
  );

  // S1's rule (§4.1): undefined, null and [] are absent, so a backend that
  // round-trips `teamIds: []` as a missing field does not bump the revision.
  it.each(fieldsOf('content'))('content field %s: undefined, null and [] hash as absent', (f) => {
    const absent = contentHash(without(f));
    expect(contentHash(withField(f, undefined))).toBe(absent);
    expect(contentHash(withField(f, null))).toBe(absent);
    expect(contentHash(withField(f, []))).toBe(absent);
  });
});

describe('#668 S2 snapshot projection (§4.1: key + content + snapshot classes)', () => {
  it('keeps every key, content and snapshot field and drops lifecycle and telemetry', () => {
    const full = { ...base() } as unknown as Record<string, unknown>;
    for (const k of Object.keys(CONTENT_FIELD_CLASS)) full[k] = full[k] ?? PROBE;
    const snap = projectSnapshot(full as unknown as InstructionEntry);
    expect(Object.keys(snap).sort()).toEqual([...fieldsOf('key'), ...fieldsOf('content'), ...fieldsOf('snapshot')].sort());
  });

  it('drops undefined, null and [] like the hash does', () => {
    const snap = projectSnapshot({ ...base(), teamIds: [], links: null, rationale: undefined } as unknown as InstructionEntry);
    expect('teamIds' in snap).toBe(false);
    expect('links' in snap).toBe(false);
    expect('rationale' in snap).toBe(false);
    expect(snap.categories).toEqual(['c']);
  });

  it('returns a copy: mutating the snapshot does not touch the entry', () => {
    const e = base();
    const snap = projectSnapshot(e);
    (snap.categories as string[]).push('x');
    expect(e.categories).toEqual(['c']);
  });
});
