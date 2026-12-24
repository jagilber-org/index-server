import fs from 'fs';
import path from 'path';
import { beforeAll, describe, expect, it } from 'vitest';
import { getHandler } from '../../server/registry';
import { getInstructionsDir } from '../../services/indexContext';
import { getToolRegistry } from '../../services/toolRegistry';
import { getZodSchema } from '../../services/toolRegistry.zod';

import '../../services/handlers.bootstrap';

describe('bootstrap tool contract', () => {
  beforeAll(() => {
    const dir = getInstructionsDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'bootstrap.confirmed.json'),
      JSON.stringify({ confirmedAt: new Date().toISOString(), tokenHint: 'test' }),
    );
  });
  it('keeps bootstrap out of the core read surface', () => {
    const coreNames = getToolRegistry({ tier: 'core' }).map(tool => tool.name);
    expect(coreNames).toContain('help_overview');
    expect(coreNames).toContain('index_search');
    expect(coreNames).not.toContain('bootstrap');
  });

  it('declares bootstrap as an extended mutation-only tool', () => {
    const tool = getToolRegistry({ tier: 'extended' }).find(entry => entry.name === 'bootstrap');
    expect(tool).toBeDefined();
    expect(tool).toMatchObject({ tier: 'extended', mutation: true });
    expect(tool!.description).toContain('Never use for reads, search, help, or initialization');
  });

  it('publishes action-specific JSON schema variants', () => {
    const tool = getToolRegistry({ tier: 'extended' }).find(entry => entry.name === 'bootstrap');
    const schema = tool!.inputSchema as { type?: string; oneOf?: Array<Record<string, unknown>> };
    expect(schema.type).toBe('object');
    expect(schema.oneOf).toHaveLength(3);
    expect(schema.oneOf).toEqual(expect.arrayContaining([
      expect.objectContaining({ required: ['action', 'token'] }),
      expect.objectContaining({ required: ['action'] }),
    ]));
  });

  it('uses a strict discriminated Zod schema', () => {
    const schema = getZodSchema('bootstrap');
    expect(schema).toBeDefined();
    expect(schema!.safeParse({ action: 'status' }).success).toBe(true);
    expect(schema!.safeParse({ action: 'status', rationale: 'search' }).success).toBe(false);
    expect(schema!.safeParse({ action: 'request', rationale: 'guarded mutation' }).success).toBe(true);
    expect(schema!.safeParse({ action: 'confirm' }).success).toBe(false);
    expect(schema!.safeParse({ action: 'confirm', token: 'abc123' }).success).toBe(true);
  });

  it('marks an already-satisfied status as terminal for read operations', async () => {
    const handler = getHandler('bootstrap');
    const result = await handler!({ action: 'status' });
    expect(result).toMatchObject({
      purpose: 'mutation_confirmation_only',
      readOperationsRequireBootstrap: false,
      doNotRetry: true,
      nextAction: 'use_requested_tool',
    });
  });

  it('turns redundant request and confirm actions into terminal no-ops', async () => {
    const handler = getHandler('bootstrap');
    const request = await handler!({ action: 'request', rationale: 'search guidance' });
    const confirm = await handler!({ action: 'confirm', token: 'not-a-real-token' });

    expect(request).toMatchObject({
      alreadySatisfied: true,
      doNotRetry: true,
      nextAction: 'use_requested_tool',
    });
    expect(request).not.toHaveProperty('token');
    expect(confirm).toMatchObject({
      result: { alreadySatisfied: true },
      doNotRetry: true,
      nextAction: 'use_requested_tool',
    });
  });
});
