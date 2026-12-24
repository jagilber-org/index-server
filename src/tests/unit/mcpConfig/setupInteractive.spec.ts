/**
 * #869: the interactive setup flow, driven through injected prompts. Plan is
 * the default, Apply needs a confirmation, Back re-asks with the previous
 * answers, Cancel and end of input change nothing, and an existing VS Code
 * Local entry is offered for migration first. Temp dirs only.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { runInteractive, type InteractiveOptions, type SetupPrompts } from '../../../services/mcpConfig/setupInteractive';

let base: string;
let options: InteractiveOptions;

/** Answers matched by message; records every message and each prompt's default. */
function scripted(answers: Array<[RegExp, unknown]>) {
  const asked: Array<{ message: string; default?: unknown; choices?: unknown[] }> = [];
  const queue = [...answers];
  const answer = (message: string): unknown => {
    const index = queue.findIndex(([re]) => re.test(message));
    if (index < 0) throw Object.assign(new Error(`unexpected prompt: ${message}`), { name: 'UnexpectedPrompt' });
    const [, value] = queue.splice(index, 1)[0];
    if (value instanceof Error) throw value;
    return value;
  };
  const record = (o: { message: string; default?: unknown; choices?: Array<{ value: unknown }> }) => {
    asked.push({ message: o.message, default: o.default, choices: o.choices?.map(c => c.value) });
    return answer(o.message);
  };
  const prompts: SetupPrompts = {
    select: async o => record(o) as never,
    checkbox: async o => record(o) as never,
    confirm: async o => record(o) as boolean,
    input: async o => {
      const value = record(o);
      return (value === undefined ? o.default : value) as string;
    },
  };
  return { prompts, asked, remaining: queue };
}

const SETUP_ANSWERS: Array<[RegExp, unknown]> = [
  [/^Storage backend/, 'sqlite'],
  [/^Dashboard transport/, 'http'],
  [/^Enable semantic search/, false],
  [/^Base directory/, undefined],
  [/^Backup directory/, undefined],
  [/^Dashboard port/, undefined],
  [/^Dashboard host/, '127.0.0.1'],
  [/^Which MCP clients/, ['copilot']],
  [/^Configuration scope/, 'user'],
];

const io = { log: () => undefined };
const exitError = () => Object.assign(new Error('User force closed the prompt'), { name: 'ExitPromptError' });

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-869-interactive-'));
  const home = path.join(base, 'home');
  const cwd = path.join(base, 'ws');
  fs.mkdirSync(cwd, { recursive: true });
  options = { cwd, defaultRoot: path.join(base, 'data'), home, appData: path.join(home, 'AppData', 'Roaming') };
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

function filesUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(d => d.isFile()).map(d => path.join(d.parentPath, d.name));
}

describe('#869 interactive setup', () => {
  it('defaults: sqlite for a new install, Copilot checked, user scope, and Plan as the review default', async () => {
    const s = scripted([...SETUP_ANSWERS, [/^Review the changes/, 'plan']]);
    const outcome = await runInteractive(s.prompts, io, options);
    expect(outcome.action).toBe('plan');
    expect(s.asked.find(a => /^Storage backend/.test(a.message))?.default).toBe('sqlite');
    expect(s.asked.find(a => /^Configuration scope/.test(a.message))?.default).toBe('user');
    const review = s.asked.find(a => /^Review the changes/.test(a.message))!;
    expect(review.default).toBe('plan');
    expect(review.choices).toEqual(['plan', 'apply', 'back', 'cancel']);
    expect(filesUnder(base)).toEqual([]);
  });

  it('an existing json install is offered json as the default', async () => {
    const copilotFile = path.join(options.home!, '.copilot', 'mcp-config.json');
    fs.mkdirSync(path.dirname(copilotFile), { recursive: true });
    fs.writeFileSync(copilotFile, JSON.stringify({ mcpServers: { 'index-server': { command: 'node', args: ['x'], // INDEX_SERVER_STATE_ROOT: an empty one of this row's own. Without it the detection looks in the
      // process state root, which every worker shares under the unit config (see existingInstall.spec.ts).
      env: { INDEX_SERVER_PROFILE: 'default', INDEX_SERVER_STATE_ROOT: path.join(base, 'state-row').replace(/\\/g, '/') } } } }));
    const s = scripted([...SETUP_ANSWERS, [/^Review the changes/, 'cancel']]);
    await runInteractive(s.prompts, io, { ...options, copilotHome: path.dirname(copilotFile) });
    expect(s.asked.find(a => /^Storage backend/.test(a.message))?.default).toBe('json');
  });

  it('Apply asks for confirmation; declining is a cancel and writes nothing', async () => {
    const s = scripted([...SETUP_ANSWERS, [/^Review the changes/, 'apply'], [/^Write 1 file/, false]]);
    const outcome = await runInteractive(s.prompts, io, options);
    expect(outcome.action).toBe('cancel');
    expect(filesUnder(base)).toEqual([]);
  });

  it('Apply plus confirmation returns the answers to write, with sqlite and no TLS, debug or semantic attached', async () => {
    const s = scripted([...SETUP_ANSWERS, [/^Review the changes/, 'apply'], [/^Write 1 file/, true]]);
    const outcome = await runInteractive(s.prompts, io, options);
    expect(outcome.action).toBe('apply');
    expect((outcome as { config?: unknown }).config).toMatchObject({ storageBackend: 'sqlite', profile: 'default', tls: false, logLevel: 'info', semanticEnabled: false, write: true, targets: ['copilot'], scope: 'user' });
    expect(filesUnder(base)).toEqual([]);
  });

  it('Back re-asks every question with the previous answers as defaults', async () => {
    const s = scripted([
      ...SETUP_ANSWERS.map(([re, v]) => (re.source.startsWith('^Storage') ? [re, 'json'] : [re, v]) as [RegExp, unknown]),
      [/^Review the changes/, 'back'],
      ...SETUP_ANSWERS,
      [/^Review the changes/, 'cancel'],
    ]);
    await runInteractive(s.prompts, io, options);
    const storage = s.asked.filter(a => /^Storage backend/.test(a.message));
    expect(storage).toHaveLength(2);
    expect(storage[1].default).toBe('json');
  });

  it('end of input (ExitPromptError) at any question propagates and nothing is written', async () => {
    for (let stop = 0; stop < SETUP_ANSWERS.length; stop++) {
      const answers = SETUP_ANSWERS.map(([re, v], i) => [re, i === stop ? exitError() : v] as [RegExp, unknown]);
      const s = scripted(answers);
      await expect(runInteractive(s.prompts, io, options)).rejects.toMatchObject({ name: 'ExitPromptError' });
    }
    expect(filesUnder(base)).toEqual([]);
  });

  it('workspace scope asks for the folder and plans <folder>/.mcp.json', async () => {
    const ws = path.join(base, 'project');
    const s = scripted([
      ...SETUP_ANSWERS.map(([re, v]) => (re.source.startsWith('^Configuration scope') ? [re, 'workspace'] : [re, v]) as [RegExp, unknown]),
      [/^Workspace folder/, ws],
      [/^Review the changes/, 'cancel'],
    ]);
    const lines: string[] = [];
    await runInteractive(s.prompts, { log: (m?: string) => { lines.push(m ?? ''); } }, options);
    expect(lines.join('\n')).toContain(path.join(ws, '.mcp.json'));
  });

  it('Claude Desktop alone skips the scope question (it has only a user file)', async () => {
    const s = scripted([
      ...SETUP_ANSWERS.filter(([re]) => !re.source.startsWith('^Configuration scope')).map(([re, v]) => (re.source.startsWith('^Which MCP') ? [re, ['claude-desktop']] : [re, v]) as [RegExp, unknown]),
      [/^Review the changes/, 'plan'],
    ]);
    await runInteractive(s.prompts, io, options);
    expect(s.asked.some(a => /^Configuration scope/.test(a.message))).toBe(false);
  });
});

describe('#872 interactive migration offer', () => {
  beforeEach(() => {
    const legacy = path.join(options.cwd, '.vscode', 'mcp.json');
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.writeFileSync(legacy, '{ "servers": { "index-server": { "type": "stdio", "command": "node", "args": ["C:/x/index-server.js"] } } }');
  });

  it('is offered first, defaults to moving it, and Plan writes nothing', async () => {
    const s = scripted([[/^What should happen to it/, 'migrate'], [/^Review the move/, 'plan']]);
    const outcome = await runInteractive(s.prompts, io, options);
    expect(s.asked[0].default).toBe('migrate');
    expect(outcome).toMatchObject({ action: 'plan' });
    expect(outcome.migration?.[0].status).toBe('ready');
    expect(fs.existsSync(path.join(options.cwd, '.mcp.json'))).toBe(false);
  });

  it('Apply asks before writing and, separately, before removing the old entry (default: keep it)', async () => {
    const s = scripted([[/^What should happen to it/, 'migrate'], [/^Review the move/, 'apply'], [/^Write the migrated entry/, true], [/^After writing, remove/, false]]);
    const outcome = await runInteractive(s.prompts, io, options);
    expect(outcome).toMatchObject({ action: 'apply', removeLegacy: false, replace: false });
    expect(s.asked.find(a => /^After writing, remove/.test(a.message))?.default).toBe(false);
  });

  it('"set up with new settings" goes to the normal questions; Cancel ends with nothing written', async () => {
    const s = scripted([[/^What should happen to it/, 'setup'], ...SETUP_ANSWERS, [/^Review the changes/, 'cancel']]);
    expect((await runInteractive(s.prompts, io, options)).action).toBe('cancel');
    const c = scripted([[/^What should happen to it/, 'cancel']]);
    expect((await runInteractive(c.prompts, io, options)).action).toBe('cancel');
    expect(fs.existsSync(path.join(options.cwd, '.mcp.json'))).toBe(false);
  });
});
