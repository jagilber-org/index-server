/**
 * Panel help ("?" links) must work in an npm install, in a repo checkout and on
 * GitHub. The package ships docs/panels/*.md only, so the renderer turns links
 * between panel docs into /api/docs links and every other docs/ link into a
 * link to the public repository. Screenshots are not shipped: an image whose
 * file is missing becomes a link instead of a broken <img>.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { renderPanelMarkdownHtml } from '../dashboard/server/routes/index.js';
import { resolvePanelDocLink, PUBLIC_DOCS_BASE } from '../dashboard/server/utils/panelDocLinks.js';

const ROOT = path.resolve(__dirname, '..', '..');
const PANELS = path.join(ROOT, 'docs', 'panels');
const panelNames = new Set(fs.readdirSync(PANELS).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3)));
const opts = { panelNames, screenshotExists: () => false };

describe('panel doc links', () => {
  it('maps links between panel docs to /api/docs, keeping the anchor', () => {
    expect(resolvePanelDocLink('overview.md', opts)).toEqual({ href: '/api/docs/overview' });
    expect(resolvePanelDocLink('./revisions.md#prune', opts)).toEqual({ href: '/api/docs/revisions#prune' });
    expect(resolvePanelDocLink('/api/docs/config', opts)).toEqual({ href: '/api/docs/config' });
  });

  it('maps other docs/ links to the public repository', () => {
    expect(resolvePanelDocLink('../configuration.md#backup', opts)).toEqual({ href: `${PUBLIC_DOCS_BASE}configuration.md#backup`, external: true });
    expect(resolvePanelDocLink('../lifecycle_hooks.md', opts)).toEqual({ href: `${PUBLIC_DOCS_BASE}lifecycle_hooks.md`, external: true });
    expect(PUBLIC_DOCS_BASE).toBe('https://github.com/jagilber-org/index-server/blob/main/docs/');
  });

  it('refuses links that climb out of docs/ or use other schemes', () => {
    expect(resolvePanelDocLink('../../src/x.ts', opts)).toEqual({ href: '#' });
    expect(resolvePanelDocLink('javascript:alert(1)', opts)).toEqual({ href: '#' });
    expect(resolvePanelDocLink('nosuchpanel.md', opts)).toEqual({ href: `${PUBLIC_DOCS_BASE}panels/nosuchpanel.md`, external: true });
  });

  it('serves a shipped screenshot locally and links to GitHub when it is not shipped', () => {
    const shipped = { panelNames, screenshotExists: (n: string) => n === 'panel-overview.png' };
    expect(resolvePanelDocLink('../screenshots/panel-overview.png', shipped, true)).toEqual({ href: '/api/screenshots/panel-overview.png' });
    expect(resolvePanelDocLink('/api/screenshots/panel-overview.png', opts, true)).toEqual({ href: `${PUBLIC_DOCS_BASE}screenshots/panel-overview.png`, external: true, imageMissing: true });
    const html = renderPanelMarkdownHtml('overview', '![Overview Panel](../screenshots/panel-overview.png)', opts);
    expect(html).not.toContain('<img');
    expect(html).toContain(`href="${PUBLIC_DOCS_BASE}screenshots/panel-overview.png"`);
  });

  it('every link in every shipped panel doc resolves to a panel doc, a real docs/ file, or an external URL', () => {
    const bad: string[] = [];
    let seen = 0;
    for (const name of panelNames) {
      const html = renderPanelMarkdownHtml(name, fs.readFileSync(path.join(PANELS, `${name}.md`), 'utf8'), opts);
      for (const m of html.matchAll(/(?:href|src)="([^"]*)"/g)) {
        seen++;
        const href = m[1].replace(/&amp;/g, '&');
        const [p] = href.split('#');
        if (href.startsWith('#')) continue;
        if (p.startsWith('/api/docs/')) { if (!panelNames.has(p.slice('/api/docs/'.length))) bad.push(`${name}: ${href}`); continue; }
        if (href.startsWith(PUBLIC_DOCS_BASE)) { if (!fs.existsSync(path.join(ROOT, 'docs', p.slice(PUBLIC_DOCS_BASE.length)))) bad.push(`${name}: ${href}`); continue; }
        if (/^https?:\/\//.test(href)) continue;
        bad.push(`${name}: ${href}`);
      }
    }
    expect(seen).toBeGreaterThan(5);
    expect(bad).toEqual([]);
  });
});
