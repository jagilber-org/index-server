/**
 * help_overview names only real tools, and only tools the agent can see (#867).
 *
 * Every new agent is told to call help_overview first. It used to present a
 * list of "callable" tools that a default install does not list (index_add,
 * index_schema, index_health, promote_from_repo, the messaging tools, ...),
 * names like mcp_index-server_<tool> that are not tools, and meta_tools as the
 * discovery step although meta_tools is admin-tier.
 *
 * Rows, each checked against the tool registry:
 *  - every snake_case token in the guidance is a declared tool or a known
 *    reason code;
 *  - every declared tool the guidance names that the active tier does not
 *    list appears only in a string that names the flag that lists it;
 *  - the "tools" section and toolDiscovery.primary list exactly tools/list;
 *  - the first-write steps use index_dispatch bootstrapRequest/bootstrapConfirm.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { getToolRegistry } from '../../services/toolRegistry';
import { TOOL_TIERS } from '../../services/protocolEnums';
import { reloadRuntimeConfig } from '../../config/runtimeConfig';

/** Snake_case words that are reason codes in the guidance, not tool names. */
const NON_TOOL_TOKENS = new Set(['bootstrap_confirmation_required', 'mutation_disabled', 'reference_mode_read_only']);
const FLAG_FOR_TIER: Record<string, string> = {
  extended: 'INDEX_SERVER_FLAG_TOOLS_EXTENDED',
  admin: 'INDEX_SERVER_FLAG_TOOLS_ADMIN',
};

interface Section { id: string; title: string; content: string; bullets?: string[]; nextActions?: string[] }
interface HelpResult { sections: Section[]; toolDiscovery: { primary: string[]; notListed: Record<string, string[]> } }

const FLAG_ENV = ['INDEX_SERVER_FLAG_TOOLS_EXTENDED', 'INDEX_SERVER_FLAG_TOOLS_ADMIN'] as const;
const saved: Record<string, string | undefined> = {};

async function callHelp(): Promise<HelpResult> {
  vi.resetModules();
  vi.doMock('../../services/indexContext', async () => {
    const actual = await vi.importActual<Record<string, unknown>>('../../services/indexContext');
    return { ...actual, getIndexState: () => ({ list: [], hash: 'h' }) };
  });
  const { reloadRuntimeConfig: reload } = await import('../../config/runtimeConfig.js');
  reload();
  await import('../../services/handlers.help.js');
  const { getHandler } = await import('../../server/registry.js');
  const handler = getHandler('help_overview');
  expect(handler, 'help_overview is registered').toBeTypeOf('function');
  return (await handler!({})) as HelpResult;
}

function strings(sections: Section[]): string[] {
  return sections.flatMap(s => [s.title, s.content, ...(s.bullets ?? []), ...(s.nextActions ?? [])]);
}

/** The lowest tier that lists `name`. TOOL_TIERS is ordered core, extended, admin. */
function tierOf(name: string): string {
  for (const tier of TOOL_TIERS) {
    if (getToolRegistry({ tier }).some(t => t.name === name)) return tier;
  }
  return TOOL_TIERS[TOOL_TIERS.length - 1];
}

function checkNames(help: HelpResult, listed: Set<string>): string[] {
  const declared = new Set(getToolRegistry({ tier: 'admin' }).map(t => t.name));
  const problems: string[] = [];
  for (const text of strings(help.sections)) {
    for (const token of text.match(/\b[a-z][a-z0-9]*(?:_[a-zA-Z0-9]+)+\b/g) ?? []) {
      if (!declared.has(token) && !NON_TOOL_TOKENS.has(token)) problems.push(`not a tool: "${token}" in "${text}"`);
    }
    for (const name of declared) {
      if (!new RegExp(`(^|[^A-Za-z0-9_-])${name}([^A-Za-z0-9_-]|$)`).test(text)) continue;
      if (listed.has(name)) continue;
      const flag = FLAG_FOR_TIER[tierOf(name)];
      if (!flag || !text.includes(flag)) problems.push(`"${name}" (${tierOf(name)}) is not listed and "${text}" does not name ${flag}`);
    }
  }
  return problems;
}

describe('help_overview tool names match the registry (#867)', () => {
  beforeEach(() => { for (const k of FLAG_ENV) saved[k] = process.env[k]; });
  afterEach(() => {
    for (const k of FLAG_ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    vi.doUnmock('../../services/indexContext');
    vi.resetModules();
    reloadRuntimeConfig();
  });

  it('default install: names only real tools, and unlisted ones only with their flag', async () => {
    for (const k of FLAG_ENV) delete process.env[k];
    const help = await callHelp();
    reloadRuntimeConfig();
    const listed = new Set(getToolRegistry().map(t => t.name));
    expect(listed.size).toBe(6);
    expect(checkNames(help, listed)).toEqual([]);
    expect([...help.toolDiscovery.primary].sort()).toEqual([...listed].sort());
    const toolsSection = help.sections.find(s => s.id === 'tools');
    expect(toolsSection?.content).toContain(`lists ${listed.size} tools`);
    for (const name of listed) expect(toolsSection?.content).toContain(name);
  });

  it('extended tier: the tools section follows tools/list', async () => {
    process.env.INDEX_SERVER_FLAG_TOOLS_EXTENDED = '1';
    delete process.env.INDEX_SERVER_FLAG_TOOLS_ADMIN;
    const help = await callHelp();
    reloadRuntimeConfig();
    const listed = new Set(getToolRegistry().map(t => t.name));
    expect(listed.size).toBeGreaterThan(6);
    expect(checkNames(help, listed)).toEqual([]);
    expect([...help.toolDiscovery.primary].sort()).toEqual([...listed].sort());
  });

  it('notListed names declared tools that tools/list does not show, under their flag', async () => {
    for (const k of FLAG_ENV) delete process.env[k];
    const help = await callHelp();
    reloadRuntimeConfig();
    const listed = new Set(getToolRegistry().map(t => t.name));
    const declared = new Set(getToolRegistry({ tier: 'admin' }).map(t => t.name));
    const extendedOnly = help.toolDiscovery.notListed['INDEX_SERVER_FLAG_TOOLS_EXTENDED=1'] ?? [];
    expect(extendedOnly).toContain('index_add');
    for (const names of Object.values(help.toolDiscovery.notListed)) {
      for (const n of names) { expect(declared.has(n)).toBe(true); expect(listed.has(n)).toBe(false); }
    }
  });

  it('first-write steps go through index_dispatch, which every client lists', async () => {
    for (const k of FLAG_ENV) delete process.env[k];
    const help = await callHelp();
    const firstWrite = JSON.stringify(help.sections.find(s => s.id === 'first-write'));
    expect(firstWrite).toContain('bootstrapRequest');
    expect(firstWrite).toContain('bootstrapConfirm');
    expect(firstWrite).toContain('bootstrap_confirmation_required');
    expect(firstWrite).toMatch(/ask/i);
  });
});
