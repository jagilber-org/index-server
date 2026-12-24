/**
 * @vitest-environment jsdom
 *
 * D-S3 (#867 F014): form controls need an accessible name, and the collapsible
 * Configuration section headers must work from the keyboard.
 *
 * A placeholder is not counted as a name: it disappears once the user types and
 * many screen readers do not announce it reliably. Names are taken from
 * aria-label, aria-labelledby, a <label for>, a wrapping <label>, or title.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const CLIENT = path.resolve(__dirname, '..', 'dashboard', 'client');
const html = fs.readFileSync(path.join(CLIENT, 'admin.html'), 'utf8');
const renderSrc = fs.readFileSync(path.join(CLIENT, 'js', 'admin.config.render.js'), 'utf8');
const configSrc = fs.readFileSync(path.join(CLIENT, 'js', 'admin.config.js'), 'utf8');

type W = Window & typeof globalThis & Record<string, any>;

function accessibleName(el: Element): string {
  const aria = el.getAttribute('aria-label');
  if (aria && aria.trim()) return aria.trim();
  const by = el.getAttribute('aria-labelledby');
  if (by) {
    const text = by.split(/\s+/).map((id) => document.getElementById(id)?.textContent || '').join(' ').trim();
    if (text) return text;
  }
  const id = el.getAttribute('id');
  if (id) {
    const lab = document.querySelector(`label[for="${id}"]`);
    if (lab && (lab.textContent || '').trim()) return (lab.textContent || '').trim();
  }
  const wrap = el.closest('label');
  if (wrap) {
    const clone = wrap.cloneNode(true) as Element;
    clone.querySelectorAll('input,select,textarea').forEach((c) => c.remove());
    if ((clone.textContent || '').trim()) return (clone.textContent || '').trim();
  }
  const title = el.getAttribute('title');
  if (title && title.trim()) return title.trim();
  return '';
}

function describeEl(el: Element): string {
  const id = el.getAttribute('id');
  return `<${el.tagName.toLowerCase()}${id ? ` id="${id}"` : ''}${el.getAttribute('placeholder') ? ` placeholder="${el.getAttribute('placeholder')}"` : ''}${el.getAttribute('data-action') ? ` data-action="${el.getAttribute('data-action')}"` : ''}>`;
}

function unnamed(root: ParentNode): string[] {
  return Array.from(root.querySelectorAll('input, select, textarea'))
    .filter((el) => (el.getAttribute('type') || '').toLowerCase() !== 'hidden')
    .filter((el) => !accessibleName(el))
    .map(describeEl);
}

function mountAdminHtml() {
  const body = html.slice(html.indexOf('<body'), html.lastIndexOf('</body>'));
  // Scripts are removed as elements, not by pattern: a pattern misses <SCRIPT>
  // and </script > (CodeQL js/bad-tag-filter). innerHTML never runs them.
  document.body.innerHTML = body.replace(/^<body[^>]*>/, '');
  for (const s of Array.from(document.body.querySelectorAll('script'))) s.remove();
}

function flags() {
  return [
    { name: 'INDEX_SERVER_MUTATION', category: 'core', description: 'Allow writes', stability: 'stable', type: 'boolean', editable: true, value: true, surfaces: ['pinned'] },
    { name: 'INDEX_SERVER_LOG_LEVEL', category: 'logging', description: 'Log level', stability: 'stable', type: 'string', editable: true, value: 'info', validation: { enum: ['debug', 'info'] } },
    { name: 'INDEX_SERVER_BOOTSTRAP_TOKEN_TTL_SEC', category: 'bootstrap', description: 'Token TTL', stability: 'stable', type: 'number', editable: true, value: 900 },
    { name: 'INDEX_SERVER_LEGACY_X', category: 'core', description: 'Legacy', stability: 'deprecated', type: 'string', editable: false, value: 'a' },
    { name: 'INDEX_SERVER_HOOK_ON_CREATE', category: 'hooks', description: 'Create hook', stability: 'stable', type: 'string', editable: true, value: '' },
  ];
}

describe('dashboard accessible names (D-S3)', () => {
  it('every form control in admin.html has an accessible name', () => {
    mountAdminHtml();
    expect(unnamed(document)).toEqual([]);
  });

  it('every generated Configuration control has an accessible name naming its flag', () => {
    const w = window as unknown as W;
    w.eval(renderSrc);
    document.body.innerHTML = w.adminConfigRender.buildConfigPanel(flags(), {});
    expect(unnamed(document)).toEqual([]);
    const ttl = document.querySelector('.cfg-flag-input[data-flag-key="INDEX_SERVER_BOOTSTRAP_TOKEN_TTL_SEC"]')!;
    expect(accessibleName(ttl)).toContain('INDEX_SERVER_BOOTSTRAP_TOKEN_TTL_SEC');
  });

  it('section headers are buttons that expose and toggle aria-expanded', async () => {
    const w = window as unknown as W;
    document.body.innerHTML = '<div id="config-section"><div id="config-form"></div></div>';
    w.adminAuth = { adminFetch: async () => ({ ok: true, json: async () => ({ success: true, allFlags: flags() }) }) };
    w.eval(renderSrc);
    w.eval(configSrc);
    await w.loadConfiguration();

    const toggles = Array.from(document.querySelectorAll('.cfg-section .cfg-section-toggle')) as HTMLButtonElement[];
    expect(toggles.length).toBe(2);
    for (const t of toggles) {
      expect(t.tagName).toBe('BUTTON'); // native Enter/Space activation and tab order
      expect(t.getAttribute('type')).toBe('button');
      expect(t.getAttribute('aria-expanded')).toBe('true');
      const body = document.getElementById(t.getAttribute('aria-controls') || '');
      expect(body).not.toBeNull();
      expect(body!.classList.contains('cfg-section-body')).toBe(true);

      t.click();
      expect(t.getAttribute('aria-expanded')).toBe('false');
      expect(body!.hasAttribute('hidden')).toBe(true);
      t.click();
      expect(t.getAttribute('aria-expanded')).toBe('true');
      expect(body!.hasAttribute('hidden')).toBe(false);
    }
  });
});
