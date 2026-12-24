import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const SOURCE = path.resolve(__dirname, '../../../hooks/codeql-pre-push.ps1');
let sandbox = '';
let wrapper = '';

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'codeql-wrapper-test-'));
  fs.mkdirSync(path.join(sandbox, 'hooks'));
  fs.mkdirSync(path.join(sandbox, 'scripts/hooks'), { recursive: true });
  wrapper = path.join(sandbox, 'hooks/codeql-pre-push.ps1');
  fs.copyFileSync(SOURCE, wrapper);
  fs.writeFileSync(path.join(sandbox, 'scripts/hooks/run-codeql-pre-push.ps1'), [
    "param([switch]$Force, [string]$Suite = 'pinned-security-suite')",
    '@{ suite = $Suite } | ConvertTo-Json -Compress',
    'exit 0',
  ].join('\n'));
});

afterEach(() => {
  fs.rmSync(sandbox, { recursive: true, force: true });
});

describe('CodeQL hook argument forwarding', () => {
  it('preserves the implementation suite default when no arguments are supplied', () => {
    const result = spawnSync('pwsh', ['-NoProfile', '-File', wrapper], { encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ suite: 'pinned-security-suite' });
  });

  it('continues forwarding explicit positional arguments', () => {
    const result = spawnSync('pwsh', ['-NoProfile', '-File', wrapper, 'explicit-suite'], { encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ suite: 'explicit-suite' });
  });
});
