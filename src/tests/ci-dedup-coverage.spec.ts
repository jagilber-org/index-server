/**
 * Integration tests verifying that precommit.yml covers all removed security workflows.
 * PR #330 removed standalone security workflows (codeql, ggshield, gitleaks, semgrep)
 * asserting they are redundant to precommit.yml. These tests validate that claim.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

const WORKFLOW_DIR = path.join(__dirname, '../../.github/workflows');
const ACTIONLINT_CONFIG = path.join(__dirname, '../../.github/actionlint.yaml');
const PRECOMMIT_WORKFLOW = path.join(WORKFLOW_DIR, 'precommit.yml');
const SELF_HOSTED_WORKFLOW = path.join(WORKFLOW_DIR, 'ci-self-hosted.yml');
const SECURITY_TIER1_WORKFLOW = path.join(WORKFLOW_DIR, 'security-tier1.yml');
// #867 F012: the tooling is installed from this hashed, pinned file.
const PRECOMMIT_TOOLING_REQUIREMENTS = path.join(__dirname, '../../.github/precommit-tooling/requirements.txt');

let actionlintContent: string;
let precommitContent: string;
let selfHostedContent: string;
let securityTier1Content: string;

beforeAll(() => {
  // Load workflow YAMLs as text
  actionlintContent = fs.readFileSync(ACTIONLINT_CONFIG, 'utf-8');
  precommitContent = fs.readFileSync(PRECOMMIT_WORKFLOW, 'utf-8');
  selfHostedContent = fs.readFileSync(SELF_HOSTED_WORKFLOW, 'utf-8');
  securityTier1Content = fs.readFileSync(SECURITY_TIER1_WORKFLOW, 'utf-8');
});

describe('PR #330 CI Deduplication Coverage', () => {
  describe('precommit.yml covers removed scanning tools', () => {
    it('precommit.yml installs ggshield (removed from standalone workflows)', () => {
      expect(precommitContent).toMatch(/pip install --require-hashes -r \.github\/precommit-tooling\/requirements\.txt/);
      expect(fs.readFileSync(PRECOMMIT_TOOLING_REQUIREMENTS, 'utf-8')).toMatch(/^ggshield==/m);
    });

    it('precommit.yml installs detect-secrets (gitleaks equivalent)', () => {
      expect(precommitContent).toMatch(/pip install --require-hashes -r \.github\/precommit-tooling\/requirements\.txt/);
      expect(fs.readFileSync(PRECOMMIT_TOOLING_REQUIREMENTS, 'utf-8')).toMatch(/^detect-secrets==/m);
    });

    it('precommit.yml runs pre-commit hooks (which include gitleaks, ggshield, semgrep, codeql)', () => {
      // Verify the main pre-commit hook execution
      expect(precommitContent).toMatch(/pre-commit run/);
    });

    it('precommit.yml runs both commit-stage and pre-push hooks', () => {
      // Commit-stage hooks (gitleaks, ggshield, semgrep)
      expect(precommitContent).toMatch(/pre-commit run --from-ref|--all-files/);
      // Pre-push hooks (codeql, etc.)
      expect(precommitContent).toMatch(/--hook-stage pre-push/);
    });

    it('precommit.yml sets GITGUARDIAN_API_KEY env for ggshield', () => {
      expect(precommitContent).toMatch(/GITGUARDIAN_API_KEY:\s*\$\{\{\s*secrets\.GITGUARDIAN_API_KEY/);
    });
  });

  describe('security-tier1.yml retains unique checks', () => {
    it('security-tier1.yml still runs npm audit (no local equivalent)', () => {
      expect(securityTier1Content).toMatch(/npm audit/);
    });

    it('security-tier1.yml still runs security header regression tests (live server validation)', () => {
      expect(securityTier1Content).toMatch(/securityHeaders\.spec\.ts/);
    });

    it('security-tier1.yml documents why PII/secret scan was removed', () => {
      expect(securityTier1Content).toMatch(/DEDUPLICATION NOTE/);
      expect(securityTier1Content).toMatch(/scan:security.*identical to precommit\.yml/);
    });
  });

  describe('precommit.yml fail-closed behavior', () => {
    it('precommit.yml does NOT have fail-open continue-on-error for missing API key', () => {
      // Should NOT contain continue-on-error that conditionally disables on missing key
      expect(precommitContent).not.toMatch(/continue-on-error:\s*\$\{\{\s*secrets\.GITGUARDIAN_API_KEY/);
    });

    it('precommit.yml conditionally skips ggshield report step if key is missing (not the main policy)', () => {
      // The report generation step (lines 74-81) can skip, but not the main policy
      expect(precommitContent).toMatch(/Generate ggshield JSON report.*\n\s*if:.*GITGUARDIAN_API_KEY/);
    });

    it('ggshield-push is skipped only for an empty key AND a Dependabot actor (#700/#703)', () => {
      // Exactly one place adds ggshield-push to SKIP...
      const skips = precommitContent.match(/SKIP="\$\{SKIP:\+\$SKIP,\}ggshield-push"/g) ?? [];
      expect(skips).toHaveLength(1);
      // ...and it sits inside both conditions, empty key first.
      expect(precommitContent).toMatch(
        /if \[ -z "\$\{GITGUARDIAN_API_KEY\}" \]; then\s*\n\s*if \[ "\$\{RUN_ACTOR\}" = "dependabot\[bot\]" \]; then\s*\n\s*export SKIP="\$\{SKIP:\+\$SKIP,\}ggshield-push"/,
      );
      // The actor reaches the script through env, not ${{ }} interpolation.
      expect(precommitContent).toMatch(/RUN_ACTOR:\s*\$\{\{\s*github\.actor\s*\}\}/);
      expect(precommitContent).not.toMatch(/\[ "\$\{\{\s*github\.actor/);
      // The skip is announced, not silent.
      expect(precommitContent).toMatch(/::warning title=ggshield SKIPPED::/);
    });

    it('ggshield-push is never listed in a static SKIP set', () => {
      expect(precommitContent).not.toMatch(/SKIPS="[^"]*ggshield/);
      expect(precommitContent).not.toMatch(/SKIP=[^"$\s]*ggshield/);
    });
  });

  describe('precommit.yml covers removed npm scripts', () => {
    it('precommit.yml has npm ci installed (for eslint pre-push hook)', () => {
      expect(precommitContent).toMatch(/npm ci/);
    });

    it('precommit.yml validates constitution sync (typecheck equivalent)', () => {
      expect(precommitContent).toMatch(/sync-constitution\.ps1\s*-Check/);
    });
  });

  describe('self-hosted npm installs use the Microsoft CFS proxy', () => {
    const cfsRegistry = 'https://packagefeedproxy.microsoft.io/npm/';
    const cfsPythonIndex = 'https://packagefeedproxy.microsoft.io/pypi/simple/';

    it('configures the CI and pre-commit workflows at workflow scope', () => {
      expect(selfHostedContent).toContain(`NPM_CONFIG_REGISTRY: ${cfsRegistry}`);
      expect(precommitContent).toContain(`NPM_CONFIG_REGISTRY: ${cfsRegistry}`);
      expect(precommitContent).toContain(`PIP_INDEX_URL: ${cfsPythonIndex}`);
    });

    it('does not bypass CFS with a direct public registry', () => {
      expect(selfHostedContent).not.toContain('registry.npmjs.org');
      expect(precommitContent).not.toContain('registry.npmjs.org');
      expect(precommitContent).not.toMatch(/(?:pypi\.org|pythonhosted\.org)/);
    });

    it('fails before install if npm ignores the configured proxy', () => {
      expect(selfHostedContent).toContain('test "$(npm config get registry)" = "$NPM_CONFIG_REGISTRY"');
    });

    it('declares the custom container runner label for actionlint', () => {
      expect(actionlintContent).toMatch(/self-hosted-runner:\s*\n\s+labels:\s*\n\s+- container/);
    });
  });

  describe('removed workflows are actually not present', () => {
    it('codeql.yml workflow should not exist (moved to precommit.yml via hook)', () => {
      const codeqlPath = path.join(WORKFLOW_DIR, 'codeql.yml');
      expect(fs.existsSync(codeqlPath)).toBe(false);
    });

    it('ggshield-secret-scans.yml workflow should not exist (moved to precommit.yml via hook)', () => {
      const ggshieldPath = path.join(WORKFLOW_DIR, 'ggshield-secret-scans.yml');
      expect(fs.existsSync(ggshieldPath)).toBe(false);
    });

    it('gitleaks-secret-scans.yml workflow should not exist (moved to precommit.yml via hook)', () => {
      const gitleaksPath = path.join(WORKFLOW_DIR, 'gitleaks-secret-scans.yml');
      expect(fs.existsSync(gitleaksPath)).toBe(false);
    });

    it('semgrep.yml workflow should not exist (moved to precommit.yml via hook)', () => {
      const semgrepPath = path.join(WORKFLOW_DIR, 'semgrep.yml');
      expect(fs.existsSync(semgrepPath)).toBe(false);
    });
  });
});
