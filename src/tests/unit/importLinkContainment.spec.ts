/**
 * index_import checks where links point, not just how paths are spelled (#867 F004).
 *
 * isPathAllowed() compared `path.resolve` strings, so a directory junction or
 * symlink inside an allowed root that points outside it passed the check, and
 * the import then read the JSON files behind it. Reproduced with a junction:
 * lexical check true, real target outside, outside entry read.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createTestClient, type TestClient } from '../helpers/mcpTestClient.js';

const stamp = `${process.pid}-${Date.now()}`;
const instructionsDir = path.join(process.cwd(), 'tmp', `import-link-${stamp}`);
const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'import-link-outside-'));
const outsideId = `outside-entry-${stamp}`.toLowerCase();
const entry = (id: string) => JSON.stringify({ id, title: 'Outside', body: 'read through a link', priority: 50, audience: 'all', requirement: 'optional', categories: ['test'] });

// File symlinks need a privilege on Windows; probe once so those rows skip visibly instead of passing vacuously.
const hasFileSymlinks = (() => {
  const probe = path.join(outside, 'probe-link');
  try { fs.symlinkSync(path.join(outside, 'probe-target'), probe, 'file'); fs.unlinkSync(probe); return true; } catch { return false; }
})();
const itFileLinks = hasFileSymlinks ? it : it.skip;

describe('index_import link containment', () => {
  let client: TestClient;

  beforeAll(async () => {
    fs.mkdirSync(instructionsDir, { recursive: true });
    fs.writeFileSync(path.join(outside, `${outsideId}.json`), entry(outsideId));
    fs.writeFileSync(path.join(outside, 'entries.json'), `[${entry(`${outsideId}-file`)}]`);
    // Directory link inside the allowed root -> outside (junction on Windows, symlink elsewhere).
    fs.symlinkSync(outside, path.join(instructionsDir, 'dirlink'), 'junction');
    // A real directory inside the root whose child is a file link to the outside.
    fs.mkdirSync(path.join(instructionsDir, 'mixed'));
    fs.writeFileSync(path.join(instructionsDir, 'mixed', `inside-${stamp}.json`), entry(`inside-${stamp}`.toLowerCase()));
    if (hasFileSymlinks) {
      fs.symlinkSync(path.join(outside, `${outsideId}.json`), path.join(instructionsDir, 'mixed', 'linked.json'), 'file');
      fs.symlinkSync(path.join(outside, 'entries.json'), path.join(instructionsDir, 'entries-link.json'), 'file');
    }
    client = await createTestClient({ instructionsDir, forceMutation: true });
  }, 30000);

  afterAll(async () => {
    await client?.close();
    fs.rmSync(instructionsDir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('refuses a source directory that is a link to outside the allowed roots', async () => {
    const resp = await client.callToolJSON('index_dispatch', { action: 'import', source: path.join(instructionsDir, 'dirlink') }) as Record<string, unknown>;
    expect(String(resp?.error ?? ''), JSON.stringify(resp)).toMatch(/outside allowed directories/i);
    const got = await client.read(outsideId) as Record<string, unknown>;
    expect(JSON.stringify(got)).not.toContain('read through a link');
  });

  itFileLinks('skips child files that link outside, and still imports real children', async () => {
    const resp = await client.callToolJSON('index_dispatch', { action: 'import', source: path.join(instructionsDir, 'mixed') }) as Record<string, unknown>;
    expect(JSON.stringify(resp)).not.toContain(outsideId);
    const inside = await client.read(`inside-${stamp}`.toLowerCase()) as Record<string, unknown>;
    expect(JSON.stringify(inside)).toContain('read through a link');
    const got = await client.read(outsideId) as Record<string, unknown>;
    expect(JSON.stringify(got)).not.toContain('read through a link');
  });

  itFileLinks('refuses an entries file that is a link to outside', async () => {
    const resp = await client.callToolJSON('index_dispatch', { action: 'import', entries: path.join(instructionsDir, 'entries-link.json') }) as Record<string, unknown>;
    expect(String(resp?.error ?? ''), JSON.stringify(resp)).toMatch(/outside allowed directories/i);
  });
});
