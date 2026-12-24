/**
 * Doc guard for the incident runbook in docs/revision_history.md (Briggs B6 on
 * #820; addresses #668).
 *
 * #816 made a changeLog-only `index_add` overwrite a real write and replaced the
 * runbook's step 2.1 rule with the post-fix one. fe8b115b (S12 R-C, merged with
 * #818) put the old sentence back, and nothing failed. These rows fail if the
 * stale "writes nothing" rule reappears or the #816 rule goes missing.
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const runbook = () => fs.readFileSync(path.join(process.cwd(), 'docs', 'revision_history.md'), 'utf8');

const STALE_RULE = 'a call whose only change is `changeLog` returns `skipped: true` and writes nothing';

// The rule is unchanged since #816. 163e52f3 (#867) removed only its link to the
// #816 pull request, because public docs must not link the private development
// repository ("Links to private issues and PRs are removed ...; the explanations
// stay"). The line is still pinned byte for byte, without that link.
const RULE_816 =
  '   - `index_patch` with `op: "metadata"` sets `title` and `semanticSummary`. To rewrite `rationale` or `changeLog`, send the whole cleaned entry with `index_add` and `overwrite: true`. No `version` bump is needed: an edit that leaves the body alone is written with `version` omitted or equal to the stored one, and a `changeLog`-only edit is written and captured like any other content edit. A lower `version` is refused with `version_not_bumped`. Re-sending the stored `changeLog` unchanged, even with extra whitespace or without `changedAt`, is still `skipped: true`, so check `overwritten: true` in the response.';

describe('docs/revision_history.md incident runbook: the #816 changeLog rule', () => {
  it('does not say a changeLog-only call writes nothing', () => {
    const md = runbook();
    expect(md).not.toContain(STALE_RULE);
    expect(md).not.toMatch(/bump `version` in the same call/);
  });

  it('carries the #816 step 2.1 line byte for byte', () => {
    const lines = runbook().split(/\r?\n/);
    expect(lines.filter(l => l === RULE_816)).toHaveLength(1);
  });

  it('does not link the private development repository', () => {
    expect(runbook()).not.toMatch(/github\.com\/jagilber-dev\//);
  });
});
