/**
 * #735: index_patch bumps the patch version on a body change, as index_add and
 * promote_from_repo already do. Rows follow the Morpheus acceptance comment on
 * #735 (with Trinity's clarifications folded in), checked against the rulings
 * that landed after it:
 *
 *  A1  item 2: a body change without `bump` -> x.y.(z+1) plus one changeLog
 *      entry, on every body op, persisted and served. Red on main.
 *  A2  item 1: a patch whose result has the same canonical body hash
 *      (computeBodyIntegrityHash) is a no-op for versioning: no bump, no
 *      changeLog entry. Falsify: bump on every op. Morpheus R4: the bytes
 *      decide the write, the canonical hash decides the bump. A byte-different
 *      patch is written and reports changed:true with the sourceHash and a
 *      curated summary unchanged; a byte-equal one writes nothing. R4
 *      amendment (a): the byte gate compares nextBody.trim() with the stored
 *      body, so a trailing-whitespace-only patch is a no-op too.
 *  A3  item 2: bump:'none' opts out.
 *  A4  item 2: op:'metadata' without bump never bumps.
 *  A5  item 2 + Trinity 2: dryRun never bumps, and its preview reports the
 *      version it would write. The preview half is red on main.
 *  A6  explicit bump is honoured once (no auto-bump stacked on top).
 *  A7  item 3: a patch refused on expectedSourceHash leaves version and
 *      changeLog untouched.
 *  A8  item 4, placeholder half: a body patch re-derives the promote
 *      placeholder summary. The curated half ("a curated summary is kept") is
 *      NOT pinned here: Morpheus's later #810 Q1 ruling (re-derive on every
 *      body change, no isCuratedSummary guard) supersedes it and is pinned by
 *      staleSemanticSummaryOnBodyChange.spec.ts row 8.
 *  A9  item 5: the tool description and the `bump` parameter say so, in the
 *      registry and (Morpheus R6) in the regenerated docs/tools_generated.md.
 *  A10 item 5: the public CHANGELOG [1.50.0] upgrade notes say index_patch bumps
 *      on a body change and how to opt out (bump: "none"). Private issue numbers
 *      are not published, so the #735 citation lives in the maintainer-only
 *      specs/changelog/1.50.0_engineering.md, which this row also checks.
 *  A11 the issue's cross-path table: index_add overwrite, promote_from_repo and
 *      index_patch, each with a body change and no explicit version, end at the
 *      same x.y.(z+1) with a changeLog entry for it. Red on the patch row only.
 *      Morpheus R5: the same three paths with a canonical-equal body (CRLF
 *      line endings, a trailing space on an internal line) and no explicit
 *      version all keep version, changeLog, sourceHash and a curated summary,
 *      and store the submitted bytes (trimmed: every write path trims the
 *      stored body, not only index_add). Red on index_add and index_patch.
 *
 * Real handlers against a real on-disk catalog (TS-10), JSON backend.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { getHandler } from '../../../server/registry.js';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig.js';
import { forceBootstrapConfirmForTests } from '../../../services/bootstrapGating.js';
import { computeBodyIntegrityHash } from '../../../services/bodyHash.js';
import { deriveSemanticSummary } from '../../../services/classificationService.js';
import { JsonRevisionStore } from '../../../services/storage/jsonRevisionStore.js';

const ROOT = path.join(process.cwd(), 'tmp', 'issue735-patch-autobump');
const DIR = path.join(ROOT, 'catalog');

type Rec = Record<string, unknown>;
type LogLine = { version: string; changedAt?: string; summary?: string };

const SEED_LOG: LogLine[] = [{ version: '1.2.3', changedAt: '2026-01-01T00:00:00.000Z', summary: 'seed' }];
const BODY = 'Line one of the runbook.\nLine two of the runbook.';
/** Hand-written, so not what deriveSemanticSummary gives for BODY (asserted where it matters). */
const CURATED = 'Hand-written: when to run the runbook and who owns it.';

function seed(id: string, extra: Rec = {}): void {
  const e = {
    id,
    title: `T:${id}`,
    body: BODY,
    priority: 50,
    audience: 'all',
    requirement: 'optional',
    categories: ['general'],
    schemaVersion: '7',
    version: '1.2.3',
    changeLog: SEED_LOG,
    contentType: 'instruction',
    sourceHash: computeBodyIntegrityHash(BODY),
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  };
  fs.writeFileSync(path.join(DIR, `${id}.json`), JSON.stringify(e, null, 2));
}

function disk(id: string): Rec {
  return JSON.parse(fs.readFileSync(path.join(DIR, `${id}.json`), 'utf8')) as Rec;
}

/** Captured revisions of `id` (revision history is on by default since #668 S11). */
const revisions = (id: string): number => new JsonRevisionStore(DIR).list(id).items.length;

async function refresh(): Promise<void> {
  const { invalidate, ensureLoaded } = await import('../../../services/indexContext.js');
  invalidate();
  ensureLoaded();
}

async function served(id: string): Promise<Rec> {
  const { invalidate, ensureLoaded } = await import('../../../services/indexContext.js');
  invalidate();
  const e = ensureLoaded().byId.get(id);
  if (!e) throw new Error(`${id} is not in the loaded index`);
  return structuredClone(e) as unknown as Rec;
}

/** Calls a handler and unwraps the MCP content envelope when one is returned. */
async function call(tool: string, params: Rec): Promise<Rec> {
  const h = getHandler(tool);
  if (!h) throw new Error(`${tool} handler is not registered`);
  const raw = await h(params) as { content?: Array<{ text: string }> } & Rec;
  const text = raw?.content?.[0]?.text;
  if (!text) return raw;
  const inner = JSON.parse(text) as Rec;
  return (inner.data as Rec) ?? inner;
}

const patch = (params: Rec) => call('index_patch', params);

/** Version and changeLog, persisted and served, unchanged from the seed. */
async function expectNoBump(id: string, label: string): Promise<void> {
  const d = disk(id);
  const s = await served(id);
  expect({ version: d.version, changeLog: d.changeLog }, `${label}: persisted`).toEqual({ version: '1.2.3', changeLog: SEED_LOG });
  expect({ version: s.version, changeLog: s.changeLog }, `${label}: served`).toEqual({ version: '1.2.3', changeLog: SEED_LOG });
}

/** One bump to `want`, with exactly one changeLog line for it appended after the seed. */
async function expectBumpedOnce(id: string, r: Rec, want: string): Promise<void> {
  expect(r.version, `response version: ${JSON.stringify(r)}`).toBe(want);
  for (const [where, rec] of [['persisted', disk(id)], ['served', await served(id)]] as const) {
    expect(rec.version, `${where} version`).toBe(want);
    const log = rec.changeLog as LogLine[];
    expect(log.slice(0, SEED_LOG.length), `${where}: the seed changeLog is kept`).toEqual(SEED_LOG);
    expect(log.slice(SEED_LOG.length).map(l => l.version), `${where}: exactly one new changeLog line, for ${want}`).toEqual([want]);
  }
}

describe('#735 index_patch auto-bumps the patch version on a body change', () => {
  beforeAll(async () => {
    process.env.INDEX_SERVER_MUTATION = '1';
    process.env.INDEX_SERVER_DIR = DIR;
    reloadRuntimeConfig();
    fs.rmSync(ROOT, { recursive: true, force: true });
    fs.mkdirSync(DIR, { recursive: true });
    await import('../../../services/handlers.instructions.js');
    await import('../../../services/instructions.dispatcher.js');
    await import('../../../services/handlers.promote.js');
    forceBootstrapConfirmForTests('issue735-patch-autobump');
  });

  afterAll(() => {
    fs.rmSync(ROOT, { recursive: true, force: true });
  });

  beforeEach(async () => {
    fs.rmSync(DIR, { recursive: true, force: true });
    fs.mkdirSync(DIR, { recursive: true });
    await refresh();
  });

  // ── A1 (item 2): body change without bump ───────────────────────────
  describe('A1: a body change without bump bumps the patch version and appends one changeLog entry', () => {
    it.each([
      ['append', { op: 'append', text: '\nLine three.' }],
      ['prepend', { op: 'prepend', text: 'Line zero.\n' }],
      ['splice', { op: 'splice', bodyOffset: 0, bodyLength: 4, text: 'Row' }],
      ['replace', { op: 'replace', find: 'two', replaceWith: '2' }],
    ])('%s: 1.2.3 -> 1.2.4, persisted and served', async (_op, params) => {
      seed('a1');
      await refresh();

      const r = await patch({ id: 'a1', ...params });

      expect(r.changed, JSON.stringify(r)).toBe(true);
      expect(disk('a1').body, 'the body change landed').not.toBe(BODY);
      await expectBumpedOnce('a1', r, '1.2.4');
    });

    it('records the caller summary on the auto-bump changeLog line', async () => {
      seed('a1s');
      await refresh();

      const r = await patch({ id: 'a1s', op: 'append', text: '\nLine three.', summary: 'add line three' });

      await expectBumpedOnce('a1s', r, '1.2.4');
      const log = disk('a1s').changeLog as LogLine[];
      expect(log[log.length - 1].summary).toContain('add line three');
    });

    it('an entry with no changeLog still gets a changeLog line for the bumped version', async () => {
      seed('a1n', { changeLog: undefined });
      await refresh();

      const r = await patch({ id: 'a1n', op: 'append', text: '\nLine three.' });

      expect(r.version, JSON.stringify(r)).toBe('1.2.4');
      const d = disk('a1n');
      expect(d.version).toBe('1.2.4');
      const log = d.changeLog as LogLine[] | undefined;
      expect(Array.isArray(log), `changeLog: ${JSON.stringify(log)}`).toBe(true);
      expect(log![log!.length - 1].version).toBe('1.2.4');
    });
  });

  // ── A2 (item 1 + R4): canonical-hash no-op ──────────────────────────
  describe('A2: a patch whose result has the same canonical body hash bumps nothing', () => {
    // Third column: the patched bytes, or null when the patch is a no-op and
    // nothing may be written. Morpheus R4 amendment (a) on #824: every
    // write path stores the body trimmed (ClassificationService.normalize), so
    // the byte gate compares nextBody.trim() with the stored body. Appending
    // only trailing whitespace is therefore a no-op, not a write of identical
    // bytes under a new revision.
    const rows: Array<[string, Rec, string | null]> = [
      ['append trailing blank lines', { op: 'append', text: '  \n\n' }, null],
      ['append a trailing CRLF', { op: 'append', text: '\r\n' }, null],
      ['splice a trailing space onto line one', { op: 'splice', bodyOffset: 'Line one of the runbook.'.length, bodyLength: 0, text: ' ' }, 'Line one of the runbook. \nLine two of the runbook.'],
      ['replace with trailing whitespace', { op: 'replace', find: 'runbook.\n', replaceWith: 'runbook.\t\r\n' }, 'Line one of the runbook.\t\r\nLine two of the runbook.'],
      ['replace with identical text', { op: 'replace', find: 'two', replaceWith: 'two' }, null],
      ['append empty text', { op: 'append', text: '' }, null],
    ];

    it.each(rows)('%s: version and changeLog unchanged', async (_name, params, written) => {
      seed('a2', { semanticSummary: CURATED });
      await refresh();
      const before = disk('a2');
      const revisionsBefore = revisions('a2');
      expect((await served('a2')).semanticSummary, 'setup: the curated summary is served').toBe(CURATED);
      expect(CURATED, 'setup: the summary is not the derived one').not.toBe(deriveSemanticSummary(BODY, 'T:a2'));

      const r = await patch({ id: 'a2', ...params });

      expect(r.error, JSON.stringify(r)).toBeUndefined();
      // Precondition: the result really is canonical-equal, or the row is hollow.
      expect(computeBodyIntegrityHash(String(disk('a2').body)), 'setup: canonical body hash unchanged').toBe(computeBodyIntegrityHash(BODY));
      if (r.version !== undefined) expect(r.version, 'response version').toBe('1.2.3');
      await expectNoBump('a2', 'canonical no-op');

      if (written === null) {
        // No-op: nothing written, so no updatedAt change and no revision.
        expect(r.changed, JSON.stringify(r)).toBe(false);
        expect(disk('a2').updatedAt, 'no-op: nothing written').toBe(before.updatedAt);
        expect(disk('a2').contentRevision, 'no-op: contentRevision unchanged').toBe(before.contentRevision);
        expect(revisions('a2'), 'no-op: no revision captured').toBe(revisionsBefore);
        return;
      }
      // R4: byte-different is a real, requested edit. Write it and say so; only
      // a canonical change bumps, appends a changeLog line or re-derives the summary.
      expect(r.changed, `R4: a byte-different patch reports changed:true: ${JSON.stringify(r)}`).toBe(true);
      expect(r.sourceHash, 'response sourceHash unchanged (canonical)').toBe(before.sourceHash);
      for (const [where, rec] of [['persisted', disk('a2')], ['served', await served('a2')]] as const) {
        expect(rec.body, `${where}: the patched bytes are stored (store-trimmed)`).toBe(written.trim());
        expect(rec.sourceHash, `${where}: sourceHash unchanged`).toBe(before.sourceHash);
        expect(rec.semanticSummary, `${where}: the curated summary is not re-derived on a byte-only change`).toBe(CURATED);
      }
    });
  });

  // ── A3 / A4 / A5 (item 2): explicit opt-outs ────────────────────────
  describe('A3-A5: bump:"none", op:"metadata" and dryRun never bump', () => {
    it('A3: bump:"none" writes the body change without a bump or changeLog line', async () => {
      seed('a3');
      await refresh();

      const r = await patch({ id: 'a3', op: 'append', text: '\nLine three.', bump: 'none' });

      expect(r.changed, JSON.stringify(r)).toBe(true);
      expect(disk('a3').body).toBe(`${BODY}\nLine three.`);
      expect(r.version).toBe('1.2.3');
      await expectNoBump('a3', 'bump:none');
    });

    it('A4: op:"metadata" without bump changes the field and never bumps', async () => {
      seed('a4');
      await refresh();

      const r = await patch({ id: 'a4', op: 'metadata', title: 'Renamed' });

      expect(r.changed, JSON.stringify(r)).toBe(true);
      expect(disk('a4').title).toBe('Renamed');
      expect(r.version).toBe('1.2.3');
      await expectNoBump('a4', 'metadata');
    });

    it('A5: dryRun writes nothing and its preview reports the version a real patch would write', async () => {
      seed('a5');
      await refresh();

      const r = await patch({ id: 'a5', op: 'append', text: '\nLine three.', dryRun: true });

      expect(r.dryRun, JSON.stringify(r)).toBe(true);
      expect(disk('a5').body, 'dryRun wrote nothing').toBe(BODY);
      await expectNoBump('a5', 'dryRun');
      expect(r.version, 'preview: the version the patch would write').toBe('1.2.4');
    });

    it('A5: dryRun with bump:"none" previews the unchanged version', async () => {
      seed('a5n');
      await refresh();

      const r = await patch({ id: 'a5n', op: 'append', text: '\nLine three.', dryRun: true, bump: 'none' });

      expect(r.version, JSON.stringify(r)).toBe('1.2.3');
      await expectNoBump('a5n', 'dryRun + bump:none');
    });
  });

  // ── A6: explicit bump honoured once ─────────────────────────────────
  describe('A6: an explicit bump is honoured, with no auto-bump stacked on it', () => {
    it.each([
      ['patch', '1.2.4'],
      ['minor', '1.3.0'],
      ['major', '2.0.0'],
    ])('bump:"%s" -> %s with one changeLog line', async (bump, want) => {
      seed('a6');
      await refresh();

      const r = await patch({ id: 'a6', op: 'append', text: '\nLine three.', bump, summary: `explicit ${bump}` });

      await expectBumpedOnce('a6', r, want);
      const log = disk('a6').changeLog as LogLine[];
      expect(log[log.length - 1].summary).toContain(`explicit ${bump}`);
    });
  });

  // ── A7 (item 3): rejected precondition ──────────────────────────────
  describe('A7: a patch refused on expectedSourceHash leaves version and changeLog untouched', () => {
    it('precondition_failed: body, version and changeLog as seeded', async () => {
      seed('a7');
      await refresh();

      const r = await patch({ id: 'a7', op: 'append', text: '\nLine three.', expectedSourceHash: 'b'.repeat(64) });

      expect(r.error, JSON.stringify(r)).toBe('precondition_failed');
      expect(disk('a7').body).toBe(BODY);
      await expectNoBump('a7', 'precondition_failed');
    });
  });

  // ── A8 (item 4, placeholder half) ───────────────────────────────────
  describe('A8: a body patch re-derives a placeholder summary', () => {
    it('the promote placeholder is replaced by the new body\'s derivation', async () => {
      const placeholder = 'T:a8 — promoted from some-repo repository';
      seed('a8', { semanticSummary: placeholder });
      await refresh();
      expect(disk('a8').semanticSummary, 'setup: placeholder stored').toBe(placeholder);

      const r = await patch({ id: 'a8', op: 'prepend', text: 'Rotate the keys nightly.\n' });

      expect(r.changed, JSON.stringify(r)).toBe(true);
      for (const [where, rec] of [['persisted', disk('a8')], ['served', await served('a8')]] as const) {
        expect(rec.semanticSummary, `${where}: not the placeholder`).not.toBe(placeholder);
        expect(rec.semanticSummary, `${where}: derived from the new body`).toBe(deriveSemanticSummary(String(rec.body), String(rec.title)));
      }
    });
  });

  // ── A9 / A10 (item 5): the contract change is documented ────────────
  describe('A9-A10: the contract change is documented', () => {
    it('A9: the index_patch tool description and the bump parameter state the auto-bump and the "none" opt-out', async () => {
      const { getToolRegistry } = await import('../../../services/toolRegistry.js');
      // index_patch is an extended-tier tool; the default (core) tier hides it.
      const entry = getToolRegistry({ tier: 'admin' }).find(t => t.name === 'index_patch');
      if (!entry) throw new Error('index_patch is not in the tool registry');
      const bumpDesc = String(((entry.inputSchema as Rec).properties as Record<string, Rec>).bump.description ?? '');
      const summaryDesc = String(((entry.inputSchema as Rec).properties as Record<string, Rec>).summary.description ?? '');

      expect(entry.description, 'tool description mentions the version bump on a body change').toMatch(/bump/i);
      expect(summaryDesc, 'summary: lands on the automatic bump too, not only an explicit one (R3)').toMatch(/automatic or explicit/);
      expect(bumpDesc, 'bump: says a body change without bump gets a patch bump').toMatch(/(default|automatic|auto-?bump)/i);
      expect(bumpDesc, 'bump: says what "none" does').toMatch(/none[^.]*(no bump|not bump|opt|keep|unchanged|skip)/i);
    });

    it('A9 (R6): the regenerated docs/tools_generated.md carries the new index_patch and bump wording', () => {
      // generatedToolArtifacts.spec.ts cannot fail on a stale file; this row reads the file itself.
      const doc = fs.readFileSync(path.join(process.cwd(), 'docs', 'tools_generated.md'), 'utf8');
      const row = doc.split('\n').find(l => l.startsWith('| index_patch |'));
      if (!row) throw new Error('docs/tools_generated.md has no index_patch table row');
      const at = doc.indexOf('\n### index_patch\n');
      expect(at, 'docs/tools_generated.md has an index_patch section').toBeGreaterThanOrEqual(0);
      const section = doc.slice(at + 1, doc.indexOf('\n### ', at + 1) === -1 ? undefined : doc.indexOf('\n### ', at + 1));
      // The description string, not the enum: the enum lists "none" whatever the text says.
      const bumpParam = /"bump": \{[\s\S]*?"description": "((?:[^"\\]|\\.)*)"/.exec(section);
      if (!bumpParam) throw new Error('the index_patch section has no bump parameter description');

      expect(row, 'index_patch table row mentions the version bump').toMatch(/bump/i);
      expect(bumpParam[1], 'index_patch bump param mentions the bump').toMatch(/bump/i);
      expect(bumpParam[1], 'index_patch bump param documents "none"').toMatch(/none/);
    });

    it('A10: the CHANGELOG [1.50.0] upgrade notes describe the index_patch bump; the engineering changelog cites #735', () => {
      const text = fs.readFileSync(path.join(process.cwd(), 'CHANGELOG.md'), 'utf8');
      const start = text.indexOf('## [1.50.0]');
      expect(start, 'CHANGELOG has a [1.50.0] section').toBeGreaterThanOrEqual(0);
      const next = text.indexOf('\n## [', start + 1);
      const section = text.slice(start, next === -1 ? undefined : next);
      const notesAt = section.indexOf('\n### Upgrade notes');
      expect(notesAt, '[1.50.0] has an "### Upgrade notes" subsection').toBeGreaterThanOrEqual(0);
      const after = section.slice(notesAt + 1);
      const end = after.indexOf('\n### ');
      const notes = end === -1 ? after : after.slice(0, end);
      expect(notes, 'the upgrade notes describe the index_patch body-change bump').toMatch(/index_patch\x60? bumps the patch version on a body change/);
      expect(notes, 'the upgrade notes give the opt-out').toMatch(/bump: "none"/);
      // specs/ is publish-excluded. In the published mirror (the only place
      // .publish-manifest.json exists) the engineering changelog is absent by
      // design, and release.yml runs this suite there: the read failed the
      // release's unit test gate with ENOENT. The public half above still runs.
      if (fs.existsSync(path.join(process.cwd(), '.publish-manifest.json'))) return;
      const engineering = fs.readFileSync(path.join(process.cwd(), 'specs', 'changelog', '1.50.0_engineering.md'), 'utf8');
      expect(engineering, 'the engineering changelog cites #735').toMatch(/#735\b/);
    });
  });

  // ── A11: the issue's cross-path table ───────────────────────────────
  describe('A11: index_add, promote_from_repo and index_patch agree on a body change with no explicit version', () => {
    const NEW_BODY = `${BODY}\nLine three.`;
    const addOverwrite = (id: string, body: string, extra: Rec = {}) => call('index_add', {
      entry: { id, title: `T:${id}`, body, priority: 50, audience: 'all', requirement: 'optional', categories: ['general'], ...extra },
      overwrite: true, lax: true,
    });
    const promote = (id: string, body: string) => {
      const repo = path.join(ROOT, `repo-${id}`, 'issue735-repo');
      fs.rmSync(path.dirname(repo), { recursive: true, force: true });
      fs.mkdirSync(path.join(repo, 'instructions'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'instructions', `${id}.json`), JSON.stringify({ id, title: `T:${id}`, body }));
      return call('promote_from_repo', { repoPath: repo });
    };
    const paths: Array<[string, (id: string) => Promise<Rec>]> = [
      ['index_add overwrite', (id) => addOverwrite(id, NEW_BODY)],
      ['promote_from_repo', (id) => promote(id, NEW_BODY)],
      ['index_patch', (id) => patch({ id, op: 'append', text: '\nLine three.' })],
    ];

    it.each(paths)('%s: 1.2.3 -> 1.2.4 with one changeLog line for 1.2.4', async (_name, run) => {
      seed('a11');
      await refresh();

      const r = await run('a11');

      expect(r.error, JSON.stringify(r)).toBeUndefined();
      for (const [where, rec] of [['persisted', disk('a11')], ['served', await served('a11')]] as const) {
        expect(rec.body, `${where}: the body change landed`).toBe(NEW_BODY);
        expect(rec.version, `${where} version`).toBe('1.2.4');
        const log = rec.changeLog as LogLine[];
        expect(log[log.length - 1]?.version, `${where}: last changeLog line`).toBe('1.2.4');
        expect(log.filter(l => l.version === '1.2.4'), `${where}: one changeLog line for 1.2.4`).toHaveLength(1);
      }
    });

    // ── R5: the same three paths with a canonical-equal body ──────────
    describe('A11 (R5): a canonical-equal body with no explicit version bumps nothing on any path', () => {
      // CRLF line endings and a trailing space on an internal line: byte-different
      // from BODY, canonical-equal to it. Not only index_add trims: every write
      // path stores the body trimmed (ClassificationService.normalize), so the
      // trailing CRLF is dropped on all three and the internal bytes are kept.
      const EQ_BODY = 'Line one of the runbook. \r\nLine two of the runbook.\r\n';
      const STORED = EQ_BODY.trim();
      const cells: Array<[string, (id: string) => Promise<Rec>, string]> = [
        ['index_add overwrite', (id) => addOverwrite(id, EQ_BODY), STORED],
        ['promote_from_repo', (id) => promote(id, EQ_BODY), STORED],
        ['index_patch', (id) => patch({ id, op: 'splice', bodyOffset: 0, bodyLength: BODY.length, text: EQ_BODY }), STORED],
        ['index_add overwrite with version:"1.2.3"', (id) => addOverwrite(id, EQ_BODY, { version: '1.2.3' }), STORED],
      ];

      it.each(cells)('%s: version, changeLog, sourceHash and curated summary kept; submitted bytes stored', async (_name, run, stored) => {
        seed('a11c', { semanticSummary: CURATED });
        await refresh();
        const before = disk('a11c');
        expect((await served('a11c')).semanticSummary, 'setup: the curated summary is served').toBe(CURATED);
        expect(stored, 'setup: the submitted bytes differ from the seed').not.toBe(BODY);
        expect(computeBodyIntegrityHash(stored), 'setup: the submitted body is canonical-equal to the seed').toBe(computeBodyIntegrityHash(BODY));

        const r = await run('a11c');

        expect(r.error, JSON.stringify(r)).toBeUndefined();
        expect(JSON.stringify(r), 'a canonical-equal version:"1.2.3" is not refused').not.toMatch(/version_not_bumped/);
        await expectNoBump('a11c', 'canonical-equal');
        for (const [where, rec] of [['persisted', disk('a11c')], ['served', await served('a11c')]] as const) {
          expect(rec.sourceHash, `${where}: sourceHash unchanged`).toBe(before.sourceHash);
          expect(rec.semanticSummary, `${where}: the curated summary is not re-derived`).toBe(CURATED);
          expect(rec.body, `${where}: the submitted bytes are stored`).toBe(stored);
        }
      });
    });
  });
});
