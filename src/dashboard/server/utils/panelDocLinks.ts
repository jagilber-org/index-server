/**
 * Link resolution for the dashboard's panel help pages (/api/docs/:name).
 *
 * The npm package ships `docs/panels/*.md` and nothing else from `docs/`, so a
 * relative link such as `../configuration.md` would 404 in an install (and,
 * resolved against /api/docs/, in a repo checkout too). Panel docs are written
 * with GitHub-style relative links so they also work when read on GitHub; this
 * module maps each link to where the reader can actually open it:
 *
 *   overview.md, ./overview.md, /api/docs/overview  -> /api/docs/overview
 *   ../configuration.md#backup                      -> public repo docs/configuration.md#backup
 *   ../screenshots/x.png (image)                    -> /api/screenshots/x.png when shipped,
 *                                                      otherwise a link to the public repo
 *
 * Anything that climbs out of docs/ or uses another scheme resolves to '#'.
 */
import path from 'path';

/** Docs on the public mirror. `main` rather than a tag, so unreleased builds resolve too. */
export const PUBLIC_DOCS_BASE = 'https://github.com/jagilber-org/index-server/blob/main/docs/';

export interface PanelDocLinkOptions {
  /** Basenames (no `.md`) of the panel docs this install can serve. */
  panelNames: ReadonlySet<string>;
  /** Whether `docs/screenshots/<file>` exists in this install. */
  screenshotExists: (fileName: string) => boolean;
}

export interface ResolvedDocLink {
  href: string;
  /** Points off the dashboard (open in a new tab). */
  external?: true;
  /** An image whose file is not shipped; render a link instead of <img>. */
  imageMissing?: true;
}

const NAME_RE = /^[a-z0-9_-]{1,64}$/i;
const SHOT_RE = /^[a-z0-9._-]{1,80}\.png$/i;

function splitAnchor(url: string): [string, string] {
  const i = url.indexOf('#');
  return i < 0 ? [url, ''] : [url.slice(0, i), url.slice(i)];
}

/**
 * Resolve one markdown link target found in `docs/panels/<doc>.md`.
 * @param rawUrl link target as written (already HTML-escaped by the renderer)
 * @param opts what this install ships
 * @param isImage true for `![alt](url)`
 * @returns the href to emit, and how to render it
 */
export function resolvePanelDocLink(rawUrl: string, opts: PanelDocLinkOptions, isImage = false): ResolvedDocLink {
  const url = String(rawUrl || '').trim();
  if (!url) return { href: '#' };
  if (url.startsWith('#')) return { href: url };
  if (/^https?:\/\//i.test(url)) return { href: url, external: true };
  if (isImage && /^data:image\//i.test(url)) return { href: url };
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return { href: '#' }; // javascript:, file:, mailto: ...

  const [p, anchor] = splitAnchor(url);

  if (isImage) {
    let file: string | null = null;
    const api = /^\/api\/screenshots\/([^/]+)$/.exec(p);
    if (api) file = api[1];
    else {
      const rel = path.posix.normalize(path.posix.join('docs/panels', p));
      const m = /^docs\/screenshots\/([^/]+)$/.exec(rel);
      if (m) file = m[1];
    }
    if (!file || !SHOT_RE.test(file)) return { href: '#' };
    if (opts.screenshotExists(file)) return { href: `/api/screenshots/${file}` };
    return { href: `${PUBLIC_DOCS_BASE}screenshots/${file}`, external: true, imageMissing: true };
  }

  const api = /^\/api\/docs\/([^/]+)$/.exec(p);
  if (api) return NAME_RE.test(api[1]) ? { href: `/api/docs/${api[1]}${anchor}` } : { href: '#' };
  if (p.startsWith('/')) return { href: '#' };

  // Relative link, resolved the way GitHub resolves it from docs/panels/<doc>.md.
  const rel = path.posix.normalize(path.posix.join('docs/panels', p));
  if (!rel.startsWith('docs/')) return { href: '#' };
  const panel = /^docs\/panels\/([^/]+)\.md$/.exec(rel);
  if (panel && NAME_RE.test(panel[1]) && opts.panelNames.has(panel[1])) {
    return { href: `/api/docs/${panel[1]}${anchor}` };
  }
  return { href: `${PUBLIC_DOCS_BASE}${rel.slice('docs/'.length)}${anchor}`, external: true };
}
