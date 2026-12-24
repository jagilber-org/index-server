/**
 * `--help` must describe the dashboard the way the server actually runs it.
 *
 * Every profile sets INDEX_SERVER_DASHBOARD=1 when it is unset
 * (runtimeConfig.ts applyProfileDefaults), so a plain `npx` launch starts the
 * dashboard on 127.0.0.1 (measured on 1.50.0: a listener with no flag or env
 * var). `--help` said "Enable read-only admin dashboard (default off)": wrong on
 * both counts, since the dashboard can edit the catalog when mutation is on.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'child_process';
import path from 'path';

const DIST = path.join(__dirname, '..', '..', 'dist', 'server', 'index-server.js');

function helpText(): string {
  const r = spawnSync(process.execPath, [DIST, '--help'], { encoding: 'utf8', timeout: 20000 });
  return `${r.stdout}\n${r.stderr}`;
}

describe('--help dashboard text', () => {
  const text = helpText();

  it('does not claim the dashboard is off by default or read-only', () => {
    expect(text).not.toMatch(/default off/i);
    expect(text).not.toMatch(/read-only admin dashboard/i);
  });

  it('says the dashboard is on by default and how to turn it off', () => {
    const line = text.split(/\r?\n/).find(l => /^\s*--dashboard\s/.test(l)) ?? '';
    expect(line).toMatch(/default on/i);
    expect(text).toMatch(/--no-dashboard/);
    expect(text).toMatch(/INDEX_SERVER_DASHBOARD=0/);
  });
});
