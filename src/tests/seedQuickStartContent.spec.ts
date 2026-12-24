/**
 * #867: the 000-bootstrapper quick start must describe the current client files
 * and the tools a default install actually lists.
 *
 * It used to tell new users to create `.vscode/mcp.json` with a top-level
 * `servers` key (VS Code's Local harness format, removed in February 2027), and
 * to call tools a default install does not list (`index_add`, `meta_tools`,
 * `index_groom`). A default client cannot call an unlisted tool, so every tool
 * the seeds name in a call example must be in the default (core) tier, and every
 * index_dispatch action they name must exist.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { autoSeedBootstrap, _getCanonicalSeeds } from '../services/seedBootstrap';
import { getToolRegistry } from '../services/toolRegistry';
import { reloadRuntimeConfig } from '../config/runtimeConfig';
import { invalidate } from '../services/indexContext';

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-quickstart-'));
const bodies: Record<string, string> = {};

beforeAll(() => {
  delete process.env.INDEX_SERVER_AUTO_SEED;
  process.env.INDEX_SERVER_MUTATION = '1';
  process.env.INDEX_SERVER_DIR = DIR;
  reloadRuntimeConfig(); invalidate();
  autoSeedBootstrap();
  for (const s of _getCanonicalSeeds()) {
    bodies[s.id] = String((JSON.parse(fs.readFileSync(path.join(DIR, s.file), 'utf8')) as { body: string }).body);
  }
});

describe('#867 000-bootstrapper quick start', () => {
  it('names the native client files, not the VS Code Local harness format', () => {
    const body = bodies['000-bootstrapper'];
    expect(body).not.toContain('.vscode/mcp.json');
    expect(body).not.toMatch(/"servers"\s*:/);
    expect(body).toContain('.mcp.json');
    expect(body).toContain('~/.copilot/mcp-config.json');
    expect(body).toMatch(/"mcpServers"\s*:/);
  });

  it('explains the first-write approval through index_dispatch and leaves the decision to the user', () => {
    const body = bodies['000-bootstrapper'];
    expect(body).toContain('bootstrap_confirmation_required');
    expect(body).toContain('"action": "bootstrapRequest"');
    expect(body).toContain('"action": "bootstrapConfirm"');
    expect(body).toMatch(/Only if they approve/);
    expect(body).toMatch(/cannot tell whether you asked/);
  });

  it('every tool a seed calls is listed by a default install', () => {
    const core = new Set(getToolRegistry({ tier: 'core' }).map(t => t.name));
    expect(core.has('index_dispatch'), 'core tier lookup returned nothing useful').toBe(true);
    const named = new Set<string>();
    for (const body of Object.values(bodies)) {
      for (const m of body.matchAll(/"method":\s*"([a-z_]+)"/gi)) named.add(m[1]);
    }
    expect(named.size, 'no call examples found: the check would pass vacuously').toBeGreaterThan(3);
    const missing = [...named].filter(n => !core.has(n));
    expect(missing, `tools named in seeds but hidden on a default install: ${missing.join(', ')}`).toEqual([]);
  });

  it('every index_dispatch action a seed names exists', () => {
    const dispatch = getToolRegistry({ tier: 'core' }).find(t => t.name === 'index_dispatch');
    const schema = dispatch?.inputSchema as { properties?: { action?: { enum?: string[] } } } | undefined;
    const valid = new Set(schema?.properties?.action?.enum ?? []);
    expect(valid.size, 'could not read the index_dispatch action enum').toBeGreaterThan(10);
    const named = new Set<string>();
    for (const body of Object.values(bodies)) {
      for (const m of body.matchAll(/"action":\s*"([A-Za-z]+)"/g)) named.add(m[1]);
    }
    expect(named.size).toBeGreaterThan(3);
    const unknown = [...named].filter(a => !valid.has(a) && !['applied'].includes(a));
    expect(unknown, `unknown index_dispatch actions: ${unknown.join(', ')}`).toEqual([]);
  });
});
