import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const script = readFileSync(
  resolve(__dirname, '..', '..', '..', 'scripts', 'deploy', 'prod-health.ps1'),
  'utf8',
);

describe('prod-health.ps1 MCP contract', () => {
  it('shares redirected process streams with thread jobs', () => {
    expect(script).toContain('Start-ThreadJob -ScriptBlock');
    expect(script).not.toMatch(/(?<!Thread)Start-Job\s+-ScriptBlock/);
  });

  it('completes initialization before invoking the canonical health tool', () => {
    const initialize = script.indexOf("SendReq 1 'initialize'");
    const initialized = script.indexOf("method='notifications/initialized'");
    const healthCall = script.indexOf("name='health_check'");

    expect(initialize).toBeGreaterThanOrEqual(0);
    expect(initialized).toBeGreaterThan(initialize);
    expect(healthCall).toBeGreaterThan(initialized);
    expect(script).not.toContain("name='health/check'");
  });

  it('uses a cold-start-safe timeout and strict-mode-safe response inspection', () => {
    expect(script).toMatch(/\[int\]\$TimeoutMs\s*=\s*15000/);
    expect(script).toContain("PSObject.Properties['error']");
    expect(script).toContain("PSObject.Properties['result']");
    expect(script).toContain("PSObject.Properties['id']");
    expect(script).not.toMatch(/if\(\$initResponse\.error/);
    expect(script).not.toMatch(/if\(\$env\.id/);
  });

  it('cleans up only the process and jobs it started on success and timeout', () => {
    expect(script).toContain('function StopHealthProcess');
    expect(script).toMatch(/trap\s*\{[\s\S]*StopHealthProcess[\s\S]*exit 1[\s\S]*\}/);
    expect(script).toMatch(/Timed out waiting for initialize response[\s\S]*StopHealthProcess|StopHealthProcess[\s\S]*Timed out waiting for initialize response/);
    expect(script).toMatch(/Health verification passed[\s\S]*StopHealthProcess/);
  });
});
