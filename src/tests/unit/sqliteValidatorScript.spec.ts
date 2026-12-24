import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const validator = readFileSync(
  resolve(__dirname, '..', '..', '..', 'scripts', 'diagnostics', 'sqlite-validate.ps1'),
  'utf8',
);
const client = readFileSync(
  resolve(__dirname, '..', '..', '..', 'scripts', 'client', 'index-server-client.ps1'),
  'utf8',
);

describe('SQLite validator script contracts', () => {
  it('does not pass statement-style if blocks as command arguments', () => {
    expect(validator).not.toMatch(/Assert-Check[^\r\n]*\(if\s*\(/);
    expect(validator).toContain('$integrityDetail = if (-not $integrityOk)');
    expect(validator).toContain('$govHashDetail = if (-not $govHashOk)');
  });

  it('exposes governanceHash through the shared client', () => {
    expect(client).toMatch(/ValidateSet\([^)]*'governanceHash'/s);
    expect(client).toContain("'governanceHash' {");
    expect(client).toContain("Invoke-Tool 'index_governanceHash' @{}");
    expect(validator).toContain("Get-ObjectProperty $govResultBody 'governanceHash'");
    expect(validator).toContain("$govHash -match '^[a-f0-9]{64}$'");
    expect(validator).not.toContain("Get-ObjectProperty $result 'hash'");
  });

  it('fails the process when any validation check fails', () => {
    expect(validator).toMatch(/if\s*\(\$script:failedChecks\s*-eq\s*0\)[\s\S]*else\s*\{[\s\S]*exit 1/);
  });
});
