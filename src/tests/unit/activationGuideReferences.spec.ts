/**
 * meta_activation_guide must not point agents at documents or entries that do
 * not exist (#867, user-docs audit). It named
 * "INDEX_SERVER_TOOL_ACTIVATION_IMPROVEMENT_PLAN.md in repository", which is
 * in neither the repository nor the package, and the instruction
 * "mcp-tool-activation-critical-p0", which no catalog ships.
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { getHandler } from '../../server/registry';
import '../../services/handlers.activation';

const ROOT = path.join(__dirname, '..', '..', '..');

describe('meta_activation_guide references', () => {
  it('every markdown document it names exists in the repository', async () => {
    const guide = await getHandler('meta_activation_guide')!({});
    const text = JSON.stringify(guide);
    const docs = [...text.matchAll(/([\w./-]+\.md)\b/g)].map(m => m[1]);
    expect(docs.length).toBeGreaterThan(0);
    for (const d of docs) expect(fs.existsSync(path.join(ROOT, d)), `${d} exists`).toBe(true);
  });

  it('does not name an instruction id that no catalog ships', async () => {
    const text = JSON.stringify(await getHandler('meta_activation_guide')!({}));
    expect(text).not.toContain('mcp-tool-activation-critical-p0');
  });
});
