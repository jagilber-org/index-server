/**
 * @vitest-environment jsdom
 *
 * Release review #867 round 3: the instruction editor sends an optional
 * "What changed?" summary with a save, so history shows why an entry changed
 * instead of "Edited in the dashboard". PUT /api/instructions/:name already
 * accepts `summary` (dashboardEditVersionBump.spec.ts); this drives the REAL
 * admin.instructions.js against the editor markup taken from admin.html.
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const CLIENT = path.resolve(__dirname, '..', 'dashboard', 'client');
type W = Window & typeof globalThis & Record<string, any>;
type Rec = Record<string, any>;

let calls: Array<{ url: string; method: string; body: Rec | null }> = [];

/** The editor block exactly as admin.html ships it. */
function editorMarkup(): string {
  const html = fs.readFileSync(path.join(CLIENT, 'admin.html'), 'utf8');
  const start = html.indexOf('<div id="instruction-editor"');
  expect(start, 'editor block in admin.html').toBeGreaterThan(0);
  const end = html.indexOf('<!-- Messaging Section -->', start);
  return html.slice(start, end);
}

function mount(): W {
  const w = window as unknown as W;
  document.body.innerHTML = `<div id="instructions-list"></div>${editorMarkup()}`;
  calls = [];
  w.adminUtils = { escapeHtml: (s: string) => String(s ?? '') };
  w.showError = () => {};
  w.showSuccess = () => {};
  w.allInstructions = [];
  w.adminAuth = {
    adminFetch: async (url: string, init: Rec = {}) => {
      const method = init.method || 'GET';
      calls.push({ url, method, body: init.body ? JSON.parse(init.body) : null });
      if (method === 'GET' && url.startsWith('/api/instructions/')) {
        return { ok: true, status: 200, json: async () => ({ success: true, content: { id: 'alpha', title: 'A', body: 'old body', version: '1.0.0' } }) };
      }
      if (method === 'GET' && url.startsWith('/api/instructions_archived/')) {
        return { ok: true, status: 200, json: async () => ({ success: true, entry: { id: 'gone', title: 'G', body: 'b' } }) };
      }
      if (method === 'GET') return { ok: true, status: 200, json: async () => ({ success: true, instructions: [] }) };
      return { ok: true, status: 200, json: async () => ({ success: true }) };
    },
  };
  w.eval(fs.readFileSync(path.join(CLIENT, 'js', 'admin.instructions.js'), 'utf8'));
  return w;
}

const field = () => document.getElementById('instruction-summary') as HTMLInputElement | null;
const group = () => document.getElementById('instruction-summary-group') as HTMLElement | null;
const saves = () => calls.filter((c) => c.method === 'PUT' || c.method === 'POST');

function editBody(text: string) {
  const ta = document.getElementById('instruction-content') as HTMLTextAreaElement;
  const obj = JSON.parse(ta.value);
  obj.body = text;
  ta.value = JSON.stringify(obj, null, 2);
}

afterEach(() => { document.body.innerHTML = ''; });

describe('editor "What changed?" summary (#867 round 3)', () => {
  it('is a labelled, optional, length-capped field shown when editing an active entry', async () => {
    const w = mount();
    await w.editInstruction('alpha');
    const f = field();
    expect(f).not.toBeNull();
    expect(group()!.classList.contains('hidden')).toBe(false);
    const label = document.querySelector('label[for="instruction-summary"]');
    expect(label?.textContent).toMatch(/What changed\?/);
    expect(f!.required).toBe(false);
    expect(f!.maxLength).toBe(500); // REVISION_SUMMARY_MAX_CHARS
  });

  it('sends the trimmed summary with the PUT, then clears the field', async () => {
    const w = mount();
    await w.editInstruction('alpha');
    editBody('new body');
    field()!.value = '  Add backoff with jitter  ';
    await w.saveInstruction();
    const put = saves().at(-1)!;
    expect(put.method).toBe('PUT');
    expect(put.url).toBe('/api/instructions/alpha');
    expect(put.body!.summary).toBe('Add backoff with jitter');
    expect(put.body!.content.body).toBe('new body');
    expect(field()!.value).toBe('');
  });

  it('sends no summary key when the field is empty, so the server default applies', async () => {
    const w = mount();
    await w.editInstruction('alpha');
    editBody('new body');
    await w.saveInstruction();
    expect(saves().at(-1)!.body).not.toHaveProperty('summary');
  });

  it('is hidden, and never sent, when creating or editing an archived entry', async () => {
    const w = mount();
    await w.editInstruction('alpha');
    field()!.value = 'left over';
    w.showCreateInstruction();
    expect(group()!.classList.contains('hidden')).toBe(true);
    expect(field()!.value).toBe('');
    (document.getElementById('instruction-filename') as HTMLInputElement).value = 'beta';
    await w.saveInstruction();
    expect(saves().at(-1)!.method).toBe('POST');
    expect(saves().at(-1)!.body).not.toHaveProperty('summary');

    await w.editArchivedInstruction('gone');
    expect(group()!.classList.contains('hidden')).toBe(true);
    await w.saveInstruction();
    expect(saves().at(-1)!.url).toBe('/api/instructions_archived/gone');
    expect(saves().at(-1)!.body).not.toHaveProperty('summary');
  });
});
