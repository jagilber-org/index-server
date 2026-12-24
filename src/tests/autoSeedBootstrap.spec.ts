import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import draft7MetaSchema from 'ajv/dist/refs/json-schema-draft-07.json'; // hallucination-allowlist: AJV publishes this draft-07 meta-schema path.
import { autoSeedBootstrap, _getCanonicalSeeds } from '../services/seedBootstrap';
import { ClassificationService } from '../services/classificationService';
import type { InstructionEntry } from '../models/instruction';
import { hashBody } from '../services/canonical';
import { invalidate } from '../services/indexContext';
import { getHandler } from '../server/registry';
import { reloadRuntimeConfig } from '../config/runtimeConfig';
import schema from '../../schemas/instruction.schema.json';
import '../services/handlers.integrity';

function makeTempDir(): string {
  const base = path.join(process.cwd(), 'tmp', 'test-runs');
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'mcp-auto-seed-'));
  return dir;
}

describe('autoSeedBootstrap', () => {
  const seeds = _getCanonicalSeeds();

  beforeEach(() => {
    delete process.env.INDEX_SERVER_AUTO_SEED;
    delete process.env.INDEX_SERVER_SEED_VERBOSE;
    reloadRuntimeConfig();
    invalidate();
  });

  it('creates both seeds when directory empty', () => {
    const dir = makeTempDir();
    process.env.INDEX_SERVER_DIR = dir;
    const summary = autoSeedBootstrap();
    expect(summary.disabled).toBe(false);
    expect(summary.created.sort()).toEqual(seeds.map(s => s.file).sort());
    for(const s of seeds){
      const file = path.join(dir, s.file);
      expect(fs.existsSync(file)).toBe(true);
      const data = JSON.parse(fs.readFileSync(file,'utf8'));
      expect(data.id).toBe(s.id);
    }
  });

  // Regression: seed files written without createdAt/firstSeenTs trigger
  // [invariant-repair] firstSeenTs WARNs on every subsequent load. The write
  // path MUST stamp both fields so loaders observe a valid invariant.
  // (RCA 2026-05-01, dev port 8687, fix/ensure-loaded-cache-no-version-file)
  it('seed files include createdAt and firstSeenTs to avoid invariant-repair WARN spam', () => {
    const dir = makeTempDir();
    process.env.INDEX_SERVER_DIR = dir;
    autoSeedBootstrap();
    for(const s of seeds){
      const data = JSON.parse(fs.readFileSync(path.join(dir, s.file),'utf8'));
      expect(typeof data.createdAt).toBe('string');
      expect(typeof data.firstSeenTs).toBe('string');
      expect(Date.parse(data.createdAt)).toBeGreaterThan(0);
      expect(Date.parse(data.firstSeenTs)).toBeGreaterThan(0);
    }
  });

  it('is idempotent (second call creates nothing)', () => {
    const dir = makeTempDir();
    process.env.INDEX_SERVER_DIR = dir;
    const first = autoSeedBootstrap();
    expect(first.created.length).toBe(seeds.length);
    const second = autoSeedBootstrap();
    expect(second.created.length).toBe(0);
    expect(second.existing.sort()).toEqual(seeds.map(s => s.file).sort());
  });

  it('respects INDEX_SERVER_AUTO_SEED=0 (does not create)', () => {
    const dir = makeTempDir();
    process.env.INDEX_SERVER_DIR = dir;
    process.env.INDEX_SERVER_AUTO_SEED = '0';
    reloadRuntimeConfig();
    const summary = autoSeedBootstrap();
    expect(summary.disabled).toBe(true);
    expect(summary.created.length).toBe(0);
    for(const s of seeds){
      expect(fs.existsSync(path.join(dir, s.file))).toBe(false);
    }
  });

  // Regression: cold-client stress test (v1.28.9) reported that baseline seeds
  // violated the strict instruction schema (audience='agents', requirement='required',
  // priorityTier='p1', version=<number>, missing contentType, missing sourceHash).
  // This test pins each written seed against the live JSON schema so a future
  // edit to CANONICAL_SEEDS that drifts from the schema fails fast.
  it('written seed files validate against instruction.schema.json', () => {
    const dir = makeTempDir();
    process.env.INDEX_SERVER_DIR = dir;
    autoSeedBootstrap();
    const ajv = new Ajv({ allErrors: true, strict: false });
    addFormats(ajv);
    try {
      const httpsIdNoHash = 'https://json-schema.org/draft-07/schema';
      const httpsIdHash = 'https://json-schema.org/draft-07/schema#';
      if (!ajv.getSchema(httpsIdNoHash)) ajv.addMetaSchema({ ...draft7MetaSchema, $id: httpsIdNoHash });
      if (!ajv.getSchema(httpsIdHash)) ajv.addMetaSchema({ ...draft7MetaSchema, $id: httpsIdHash });
    } catch { /* ignore meta-schema registration issues */ }
    const validate = ajv.compile(JSON.parse(JSON.stringify(schema)));
    for(const s of seeds){
      const data = JSON.parse(fs.readFileSync(path.join(dir, s.file),'utf8')) as { body?: string; sourceHash?: string };
      const ok = validate(data);
      if(!ok){
        // Surface ajv errors in the failure message for easy diagnosis.
        throw new Error(`seed ${s.file} failed schema: ${JSON.stringify(validate.errors, null, 2)}`);
      }
      // Also assert sourceHash is the hash integrity_verify actually computes.
      // #643: this asserted a RAW sha256 of the trimmed body, which agreed with
      // the verifier only because every seed body happens to be clean -- raw
      // and canonical hashing coincide on clean input. It would have gone on
      // passing the moment a seed gained a CRLF or a trailing space, while
      // integrity_verify rejected that seed on every boot. Pin the real rule.
      expect(data.sourceHash).toBe(hashBody(String(data.body || '').trim()));
    }
  });

  // Regression (issue #594): a canonical seed declares BOTH `priority` and
  // `priorityTier`. ClassificationService.normalize only derives the tier when
  // one is absent (`entry.priorityTier || computePriorityTier(...)`), so a
  // hand-written tier is never reconciled against the priority number it is
  // supposed to bucket. `000-bootstrapper` shipped `priority: 100` -- the least
  // important value on a 1-100 scale where lower wins, and the number that
  // actually orders results (sortStructuralResults in handlers.search.ts) and
  // feeds computeRisk -- next to `priorityTier: 'P1'`, the most important tier.
  //
  // The P1/P2/P3/P4 band boundaries are deliberately NOT restated here (TS-10):
  // the expected tier is produced by re-running the real production normalizer
  // over the written seed with `priorityTier` removed. computePriorityTier also
  // promotes any mandatory/critical entry to P1 regardless of its priority
  // number, and that override is what masked this contradiction, so the
  // priority-derived expectation neutralizes it to isolate the band the number
  // itself selects.
  it('every seeded priorityTier matches the tier derived from its priority', () => {
    const dir = makeTempDir();
    process.env.INDEX_SERVER_DIR = dir;
    autoSeedBootstrap();
    const classifier = new ClassificationService();
    const mismatches: string[] = [];
    for(const s of seeds){
      const data = JSON.parse(fs.readFileSync(path.join(dir, s.file),'utf8')) as InstructionEntry;
      const fromPriority = classifier.normalize({ ...data, priorityTier: undefined, requirement: 'recommended' }).priorityTier;
      if(data.priorityTier !== fromPriority){
        mismatches.push(`${s.id}: priority=${data.priority} declares priorityTier=${data.priorityTier} but the derivation rule yields ${fromPriority}`);
      }
      // The declared tier must also survive the full derivation (priority plus
      // the requirement escape hatch) so neither input can drift on its own.
      expect(classifier.normalize({ ...data, priorityTier: undefined }).priorityTier).toBe(data.priorityTier);
    }
    expect(mismatches).toEqual([]);
  });

  // Companion to the test above (#594 review). Changing a seed's `priority`
  // also moves its derived `riskScore`, because computeRisk reads priority and
  // requirement and nothing else (classificationService.ts:112-116) --
  // lowering 000-bootstrapper from 100 to 5 took it from 50 to 145. That was an
  // unflagged side effect the first time; this pins the whole derived set so it
  // cannot happen silently again.
  //
  // The seeds deliberately do NOT pin riskScore. `normalize` honors a
  // caller-supplied value when present (#350,`classificationService.ts:73`), so
  // a hardcoded score would freeze out of sync with the priority it summarizes
  // -- reintroducing exactly the class of defect #594 fixed. Assertion 1 guards
  // that. Assertion 2 proves the stored value is the real computeRisk output
  // (the formula is never restated here, per TS-10). Assertion 3 is a golden
  // table, so a future priority edit fails loudly with the new numbers instead
  // of moving a governance field unnoticed -- assertions 1 and 2 alone can
  // never fail while the seeds stay derived, and a check that cannot fail is
  // not a check.
  it('seed riskScore stays derived from priority and requirement', () => {
    const dir = makeTempDir();
    process.env.INDEX_SERVER_DIR = dir;
    autoSeedBootstrap();
    const classifier = new ClassificationService();
    // Flat formatted lines rather than nested objects: vitest collapses a
    // nested-object diff to "{ …(3) } to deeply equal { …(3) }", which tells
    // the next engineer nothing about which number moved.
    const golden = [
      '000-bootstrapper         priority=5   tier=P1  riskScore=145',
      '001-lifecycle-bootstrap  priority=99  tier=P4  riskScore=21',
      '002-content-model        priority=95  tier=P4  riskScore=25',
      '003-content-types        priority=94  tier=P4  riskScore=26',
    ];
    const actual: string[] = [];
    for(const s of seeds){
      const raw = JSON.parse(fs.readFileSync(path.join(dir, s.file),'utf8')) as InstructionEntry;
      // 1. never pinned on disk -- the score must keep tracking its inputs
      expect(`${s.id} riskScore on disk: ${'riskScore' in raw ? raw.riskScore : 'absent'}`)
        .toBe(`${s.id} riskScore on disk: absent`);
      const norm = classifier.normalize(raw);
      // 2. the normalized score is the real production derivation
      expect(norm.riskScore).toBe(classifier.computeRisk(raw));
      actual.push(`${s.id.padEnd(24)} priority=${String(raw.priority).padEnd(3)} tier=${norm.priorityTier}  riskScore=${norm.riskScore}`);
    }
    // 3. golden values -- update deliberately, never incidentally
    expect(actual.sort()).toEqual(golden.slice().sort());
  });

  it('freshly bootstrapped seeds pass integrity_verify after loader normalization', async () => {
    const dir = makeTempDir();
    process.env.INDEX_SERVER_DIR = dir;
    autoSeedBootstrap();
    invalidate();
    const integrityVerify = getHandler('integrity_verify') as (() => Promise<{ issueCount: number; issues: { id: string }[] }>) | undefined;
    expect(integrityVerify).toBeDefined();
    const result = await integrityVerify!();
    expect(result.issues).toEqual([]);
    expect(result.issueCount).toBe(0);
  });

  // Regression (RCA 2026-05-07): pre-v1.28.10 installs wrote
  // requirement="required" / priorityTier="p1" which the current schema
  // rejects. Earlier autoSeedBootstrap never overwrote existing files, so
  // these stale seeds persisted forever and broke index_repair /
  // integrity_verify across every upgrade. The upgrade-on-load path must
  // detect schema-invalid enums and rewrite from canonical content.
  it('upgrades stale seed files with invalid requirement enum', () => {
    const dir = makeTempDir();
    process.env.INDEX_SERVER_DIR = dir;
    const stalePath = path.join(dir, '000-bootstrapper.json');
    fs.writeFileSync(stalePath, JSON.stringify({
      id: '000-bootstrapper',
      title: 'Stale',
      body: 'stale body',
      requirement: 'required',  // invalid: should be 'mandatory'
      priorityTier: 'P1',
      schemaVersion: '5'
    }, null, 2));
    const summary = autoSeedBootstrap();
    expect(summary.upgraded).toContain('000-bootstrapper.json');
    expect(summary.created).not.toContain('000-bootstrapper.json');
    const upgraded = JSON.parse(fs.readFileSync(stalePath,'utf8'));
    expect(upgraded.requirement).toBe('mandatory');
    expect(upgraded.sourceHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('upgrades stale seed files with invalid priorityTier enum', () => {
    const dir = makeTempDir();
    process.env.INDEX_SERVER_DIR = dir;
    const stalePath = path.join(dir, '001-lifecycle-bootstrap.json');
    fs.writeFileSync(stalePath, JSON.stringify({
      id: '001-lifecycle-bootstrap',
      title: 'Stale',
      body: 'stale body',
      requirement: 'recommended',
      priorityTier: 'p1',  // invalid: lowercase
      schemaVersion: '5'
    }, null, 2));
    const summary = autoSeedBootstrap();
    expect(summary.upgraded).toContain('001-lifecycle-bootstrap.json');
    const upgraded = JSON.parse(fs.readFileSync(stalePath,'utf8'));
    expect(upgraded.priorityTier).toBe('P4');
  });

  it('does NOT upgrade an already-valid existing seed file', () => {
    const dir = makeTempDir();
    process.env.INDEX_SERVER_DIR = dir;
    autoSeedBootstrap(); // create canonical seeds
    // Mutate a non-enum field on disk; should NOT be reverted
    const file = path.join(dir, '000-bootstrapper.json');
    const data = JSON.parse(fs.readFileSync(file,'utf8'));
    data.title = 'User Customized Title';
    fs.writeFileSync(file, JSON.stringify(data, null, 2));
    const second = autoSeedBootstrap();
    expect(second.upgraded).toEqual([]);
    expect(second.skipped).toContain('000-bootstrapper.json');
    const after = JSON.parse(fs.readFileSync(file,'utf8'));
    expect(after.title).toBe('User Customized Title');
  });
});
