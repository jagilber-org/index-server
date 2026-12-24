#!/usr/bin/env node
/**
 * Generate `THIRD-PARTY-LICENSES.md` from the installed production tree (#744).
 *
 * The hand-maintained file drifted within six months (F7 in
 * specs/internal/licensing_ml_dependencies.md): wrong versions, missing packages, and no
 * mention of the layout-elk render chunk that inlines ELK (EPL-2.0). It was
 * also missing from `package.json#files`, so the npm tarball carried no
 * third-party notices at all, and the EPL-2.0 §3.1(a) Source Code statement
 * for the ELK code we redistribute was never shipped (F2).
 *
 * Inputs, all read from disk so the output cannot disagree with the build:
 *   - `package-lock.json`: every non-dev package with its resolved version and
 *     declared licence. The lockfile, not `node_modules`, is the list, because
 *     npm skips foreign-platform optional packages on install and the output
 *     must be byte-identical on Windows and Linux.
 *   - `node_modules/<pkg>/LICENSE*`: verbatim licence texts for every package
 *     whose code we redistribute inside a dashboard bundle.
 *   - `node_modules/<pkg>/dist/...` and `src/dashboard/client/js/`: the files
 *     `scripts/build/copy-dashboard-assets.mjs` copies into
 *     `dist/dashboard/client/`. BUNDLES and VENDORED below must name the same
 *     files that script copies; `--check` fails if `dist/` holds a third-party
 *     file this inventory does not name.
 *
 * It also writes `licenses/CONTAINER-NOTICES.txt` (#745). The container image
 * copies `node_modules` whole, so it redistributes what npm only installs,
 * and three of those packages ship no licence file. `licenses/` holds their
 * texts, fetched verbatim from upstream at the lockfile's release and
 * recorded in `licenses/SOURCES.json`; it is not in `package.json#files`.
 *
 * Usage:
 *   node scripts/build/generate-third-party-licenses.mjs          # write both files
 *   node scripts/build/generate-third-party-licenses.mjs --check  # exit 1 on any finding
 *
 * `--check` needs a build (`npm run build`) so it can inspect `dist/`. It runs
 * from `npm run validate:npm-files`, which both CI workflows call after Build.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const OUT = 'THIRD-PARTY-LICENSES.md';
/** Licence texts the container image ships beside node_modules (#745); not in the npm tarball. */
export const LICENSES_DIR = 'licenses';
export const CONTAINER_NOTICES = 'CONTAINER-NOTICES.txt';
export const SOURCES = 'SOURCES.json';
const DIST_CLIENT = 'dist/dashboard/client';
const SRC_CLIENT = 'src/dashboard/client';

/** Marker present in every file that carries compiled ELK code. */
export const ELK_MARKER = 'org.eclipse.elk';

/**
 * Packages whose files `copy-dashboard-assets.mjs` copies from node_modules.
 * `inlines: true` means the file is a bundle carrying the package's own
 * dependency closure, so every package in that closure is redistributed too.
 */
const BUNDLES = [
  {
    pkg: 'mermaid',
    inlines: true,
    files: () => [{ from: 'dist/mermaid.min.js', to: 'js/mermaid.min.js' }],
  },
  {
    pkg: '@mermaid-js/layout-elk',
    inlines: true,
    files: (pkgDir) => {
      const chunkDir = path.join(pkgDir, 'dist', 'chunks', 'mermaid-layout-elk.esm.min');
      const chunks = fs.readdirSync(chunkDir).filter((f) => f.endsWith('.mjs')).sort();
      return [
        { from: 'dist/mermaid-layout-elk.esm.min.mjs', to: 'mermaid-layout-elk.esm.min.mjs' },
        ...chunks.map((f) => ({
          from: `dist/chunks/mermaid-layout-elk.esm.min/${f}`,
          to: `chunks/mermaid-layout-elk.esm.min/${f}`,
        })),
      ];
    },
  },
  {
    pkg: 'elkjs',
    inlines: false,
    files: () => [{ from: 'lib/elk.bundled.js', to: 'js/elk.bundled.js' }],
  },
];

/**
 * Third-party files committed under src/dashboard/client/js/ and copied
 * verbatim. Version and copyright come from the file's own header.
 */
const VENDORED = [
  {
    to: 'js/chart.umd.js',
    name: 'Chart.js',
    license: 'MIT',
    repo: 'https://github.com/chartjs/Chart.js',
    version: /Chart\.js v(\d+\.\d+\.\d+)/,
    copyright: /\(c\) \d{4}(?:-\d{4})? Chart\.js Contributors/g,
  },
  {
    to: 'js/marked.umd.js',
    name: 'marked',
    license: 'MIT',
    repo: 'https://github.com/markedjs/marked',
    version: /marked v(\d+\.\d+\.\d+)/,
    copyright: /Copyright \(c\) \d{4}-\d{4}, [^.(\n]+/g,
  },
];

/**
 * Facts about installed-by-npm packages that the lockfile cannot express.
 * Each is measured in specs/internal/licensing_ml_dependencies.md §2 and §5.
 */
const RUNTIME_NOTES = [
  {
    label: '`@huggingface/transformers`',
    match: (n) => n === '@huggingface/transformers',
    note: 'Local ML inference for semantic search. Always installed; `INDEX_SERVER_SEMANTIC_ENABLED` gates only whether it runs, and its default depends on the configuration profile. When it runs, inference is on-device; only the one-time model download is remote.',
  },
  {
    label: '`onnxruntime-node`',
    match: (n) => n === 'onnxruntime-node',
    note: 'Contains native libraries for every platform, including Microsoft `DirectML.dll` under `bin/napi-v3/win32/`, which is licensed under the proprietary DirectML licence for use on Windows and Xbox only. Container images built from the `Dockerfile` of this version do not contain it: the build deletes onnxruntime-node\'s `win32` and `darwin` directories, then fails if it finds any Windows or macOS native binary under `node_modules`. Images built from earlier versions do contain it.',
  },
  {
    label: '`sharp` and the `@img/sharp-*` platform packages',
    match: (n) => n === 'sharp' || /^@img\/sharp-/.test(n),
    note: 'The `@img/sharp-libvips-*` platform packages and the Windows `@img/sharp-win32-*` packages contain libvips, licensed LGPL-3.0-or-later and dynamically linked. Always installed as a dependency of `@huggingface/transformers`.',
  },
  {
    label: '`sqlite-vec` and the `sqlite-vec-*` platform packages',
    match: (n) => n === 'sqlite-vec' || /^sqlite-vec-/.test(n),
    note: 'Declare `MIT OR Apache`, which is not a valid SPDX identifier. Upstream ships `LICENSE-MIT` and `LICENSE-APACHE` (MIT OR Apache-2.0). The npm packages contain no licence file.',
  },
  {
    label: '`dompurify`',
    match: (n) => n === 'dompurify',
    note: 'Dual-licensed (MPL-2.0 OR Apache-2.0); this package uses it under Apache-2.0.',
  },
];

// ---------------------------------------------------------------------------
// Lockfile model
// ---------------------------------------------------------------------------

function nameOf(key) {
  return key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
}

/** Node resolution over lockfile keys: nearest `node_modules/<dep>` wins. */
function resolveDep(packages, fromKey, dep) {
  let base = fromKey;
  for (;;) {
    const candidate = (base ? `${base}/` : '') + `node_modules/${dep}`;
    if (packages[candidate]) return candidate;
    if (!base) return null;
    const idx = base.lastIndexOf('/node_modules/');
    base = idx < 0 ? '' : base.slice(0, idx);
  }
}

/** Lockfile keys reachable from `rootKey` through `dependencies`, root first. */
function closure(packages, rootKey) {
  const seen = new Set();
  const order = [];
  const queue = [rootKey];
  while (queue.length) {
    const key = queue.shift();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    order.push(key);
    for (const dep of Object.keys(packages[key]?.dependencies ?? {}).sort()) {
      queue.push(resolveDep(packages, key, dep));
    }
  }
  return order;
}

function licenseString(v) {
  if (!v) return null;
  if (typeof v === 'string') return v;
  if (typeof v === 'object' && v.type) return String(v.type);
  return JSON.stringify(v);
}

function repoUrl(pkgJson) {
  const r = pkgJson?.repository;
  const raw = typeof r === 'string' ? r : r?.url;
  if (!raw) return null;
  return raw
    .replace(/^git\+/, '')
    .replace(/^git:\/\//, 'https://')
    .replace(/^github:/, 'https://github.com/')
    .replace(/\.git$/, '');
}

/** Normalise third-party text: LF endings, no trailing spaces, no trailing blank lines. */
function cleanText(text) {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/\n+$/, '');
}

function readLicenseFiles(root, key) {
  const dir = path.join(root, key);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    throw new Error(`${key} is in package-lock.json but not installed. Run \`npm ci\` first.`);
  }
  return names
    .filter((f) => /^(licen[cs]e|copying|notice)([.-].*)?$/i.test(f))
    .sort()
    .map((f) => ({ file: f, text: cleanText(fs.readFileSync(path.join(dir, f), 'utf8')) }));
}

/**
 * The License section of a package's README: from a heading matching
 * /^#{1,6}\s*licen[cs]e\b/i up to the next heading of the same or higher
 * level, or EOF. Some packages (fastdom) carry their MIT notice only there.
 */
function readReadmeLicense(root, key) {
  const dir = path.join(root, key);
  const readme = fs.readdirSync(dir).filter((f) => /^readme([.-].*)?$/i.test(f)).sort()[0];
  if (!readme) return null;
  const lines = cleanText(fs.readFileSync(path.join(dir, readme), 'utf8')).split('\n');
  let level = 0;
  let inFence = false;
  const section = [];
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    const h = inFence ? null : line.match(/^(#{1,6})\s/);
    if (level) {
      if (h && h[1].length <= level) break;
      section.push(line);
    } else if (!inFence && /^#{1,6}\s*licen[cs]e\b/i.test(line)) {
      level = line.match(/^#+/)[0].length;
      section.push(line);
    }
  }
  if (!level) return null;
  return { file: `${readme} (License section)`, text: section.join('\n').replace(/\n+$/, '') };
}

/** Licence files, else the README's License section, else nothing. */
function readNotices(root, key) {
  const files = readLicenseFiles(root, key);
  if (files.length) return files;
  const fromReadme = readReadmeLicense(root, key);
  return fromReadme ? [fromReadme] : [];
}

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

/** Build everything the document says, from disk. Throws if inputs are missing. */
export function buildModel(root = REPO_ROOT) {
  const lock = readJson(path.join(root, 'package-lock.json'));
  const packages = lock.packages ?? {};
  const installedJson = (key) => readJson(path.join(root, key, 'package.json'));

  // Redistributed bundles.
  const shipped = [];
  const inlined = new Map(); // lockfile key -> Set(bundle pkg)
  for (const b of BUNDLES) {
    const key = `node_modules/${b.pkg}`;
    if (!packages[key]) throw new Error(`${b.pkg} is not in package-lock.json; update BUNDLES.`);
    const pj = installedJson(key);
    if (pj.version !== packages[key].version) {
      throw new Error(`${b.pkg} installed ${pj.version} but package-lock.json has ${packages[key].version}. Run \`npm ci\`.`);
    }
    for (const f of b.files(path.join(root, key))) {
      const content = fs.readFileSync(path.join(root, key, f.from), 'utf8');
      const elkKey = content.includes(ELK_MARKER)
        ? b.pkg === 'elkjs' ? key : resolveDep(packages, key, 'elkjs')
        : null;
      shipped.push({
        to: f.to,
        from: `${key}/${f.from}`,
        pkg: b.pkg,
        version: pj.version,
        license: licenseString(packages[key].license),
        elk: elkKey ? { key: elkKey, version: packages[elkKey]?.version } : null,
      });
    }
    const keys = b.inlines ? closure(packages, key) : [key];
    for (const k of keys) {
      if (!inlined.has(k)) inlined.set(k, new Set());
      inlined.get(k).add(b.pkg);
    }
  }

  // Vendored files under src/.
  const vendored = VENDORED.map((v) => {
    const text = fs.readFileSync(path.join(root, SRC_CLIENT, v.to), 'utf8');
    const head = text.slice(0, 2000);
    const version = head.match(v.version)?.[1];
    const copyright = [...new Set(head.match(v.copyright) ?? [])];
    if (!version || copyright.length === 0) {
      throw new Error(`${SRC_CLIENT}/${v.to}: header no longer carries a version and copyright line; update VENDORED.`);
    }
    return { ...v, version, copyright };
  });

  // ELK: copyright lines and source pointers, from the installed elkjs.
  const elkKey = 'node_modules/elkjs';
  const elkVersion = packages[elkKey]?.version;
  const elkBundled = fs.readFileSync(path.join(root, elkKey, 'lib', 'elk.bundled.js'), 'utf8');
  const elkCopyright = [...new Set(elkBundled.match(/Copyright \(c\) \d{4} Kiel University and others\./g) ?? [])].sort();
  const eplText = readLicenseFiles(root, elkKey).find((l) => /Eclipse Public License - v 2\.0/.test(l.text));
  if (!eplText) throw new Error('node_modules/elkjs ships no EPL-2.0 text; cannot reproduce the licence.');
  if (elkCopyright.length === 0) throw new Error('elk.bundled.js carries no Kiel University copyright line; re-check the ELK notice.');

  // Licence texts for every redistributed package except elkjs (EPL text is reproduced once, above).
  const inlinedNotices = [...inlined.keys()]
    .filter((k) => k !== elkKey)
    .map((k) => {
      const pj = installedJson(k);
      return {
        name: nameOf(k),
        version: packages[k].version,
        license: licenseString(packages[k].license) ?? licenseString(pj.license),
        via: [...inlined.get(k)].sort(),
        repo: repoUrl(pj),
        texts: readNotices(root, k),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));

  // Every non-dev package npm installs with this package.
  const runtimeSeen = new Set();
  const runtime = [];
  for (const [key, v] of Object.entries(packages)) {
    if (!key || v.dev || v.link) continue;
    const name = nameOf(key);
    const id = `${name}@${v.version}`;
    if (runtimeSeen.has(id)) continue;
    runtimeSeen.add(id);
    runtime.push({
      name,
      version: v.version,
      license: licenseString(v.license),
      optional: Boolean(v.optional || v.devOptional),
    });
  }
  runtime.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));

  // A version the mermaid bundle records for something it inlines, to show
  // readers that bundle contents and installed versions can differ.
  let bundleExample = null;
  const mermaidBundle = shipped.find((s) => s.pkg === 'mermaid');
  if (mermaidBundle) {
    const m = fs.readFileSync(path.join(root, mermaidBundle.from), 'utf8').match(/@license (DOMPurify \d+\.\d+\.\d+)/);
    if (m) bundleExample = m[1];
  }

  return {
    shipped,
    vendored,
    elk: { version: elkVersion, copyright: elkCopyright, epl: eplText.text },
    inlinedNotices,
    runtime,
    bundleExample,
    container: containerVersions(packages),
  };
}

// ---------------------------------------------------------------------------
// Render
// ---------------------------------------------------------------------------

const MIT_PERMISSION = `Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

/** Fence that cannot collide with backticks inside third-party text. */
function fence(text) {
  return ['~~~~text', text, '~~~~'].join('\n');
}

export function elkSourceStatement(model) {
  const elkFiles = model.shipped.filter((s) => s.elk).map((s) => `\`${DIST_CLIENT}/${s.to}\``);
  const v = model.elk.version;
  return [
    `The files ${elkFiles.join(' and ')} in this package contain the Eclipse Layout Kernel (ELK), compiled to JavaScript by elkjs ${v}. ${model.elk.copyright.join(' ')}`,
    '',
    'That code is distributed under the Eclipse Public License 2.0 (EPL-2.0), reproduced in full in section 4. As section 3.1(a) of the EPL-2.0 requires: **the Source Code for this program is available under the EPL-2.0.** Obtain it with git, from:',
    '',
    `- elkjs ${v}: https://github.com/kieler/elkjs/tree/${v}`,
    '- the Eclipse Layout Kernel Java sources that elkjs compiles: https://github.com/eclipse-elk/elk (elkjs keeps the same minor version as the ELK release it is built from)',
    '',
    `No Secondary License applies. The build prepends a comment to each of these files that points to this document; the ELK code is otherwise as published upstream. The rest of \`@jagilber-org/index-server\` is a separate work under the MIT licence and is not covered by the EPL-2.0.`,
  ].join('\n');
}

export function render(model) {
  const L = [];
  L.push('# Third-Party Licenses');
  L.push('');
  L.push('<!-- Generated by scripts/build/generate-third-party-licenses.mjs from package-lock.json and the installed node_modules. Do not edit by hand: run `npm run licenses:generate`. `npm run validate:npm-files` fails when this file is stale. -->');
  L.push('');
  L.push('`@jagilber-org/index-server` is licensed under the MIT licence (see `LICENSE`). This file covers the third-party code it depends on, in three groups:');
  L.push('');
  L.push('1. **Redistributed in this package**: files under `dist/dashboard/client/` that the build copies from third-party packages. These bytes are inside the package, so their notices are reproduced here (sections 1, 3 and 4).');
  L.push('2. **Installed by npm**: runtime dependencies that npm downloads from the registry when this package is installed. They are not redistributed by this package and are listed for transparency (section 2).');
  L.push('3. **Redistributed in the container image**: the image built from this version\'s `Dockerfile` copies `node_modules` into `/app`, so it also redistributes the section 2 packages, including their native binaries. In the image, read section 2 as redistributed. Each package\'s own licence files are under `/app/node_modules/<package>/`. `/app/licenses/CONTAINER-NOTICES.txt` covers the packages that ship none, and gives the source statement for libvips.');
  L.push('');
  L.push('This file records licence information as published by the upstream authors. It is provided for information only, AS IS, without warranty of accuracy or completeness, and is not legal advice. Each component is licensed under its own terms; where this file and a component\'s own licence differ, the component\'s licence governs.');
  L.push('');

  L.push('## 1. Third-party files in this package');
  L.push('');
  L.push('### Eclipse Layout Kernel (EPL-2.0): Source Code statement');
  L.push('');
  L.push(elkSourceStatement(model));
  L.push('');
  L.push('### Files');
  L.push('');
  L.push('| Shipped file | Contains | Licence |');
  L.push('|---|---|---|');
  for (const s of [...model.shipped].sort((a, b) => a.to.localeCompare(b.to))) {
    let contains = `${s.pkg} ${s.version}`;
    let lic = s.license;
    if (s.elk && s.pkg !== 'elkjs') {
      contains += `, which inlines elkjs ${s.elk.version} (ELK)`;
      lic = `${s.license}; inlined ELK code: EPL-2.0`;
    }
    if (s.pkg === 'mermaid') contains += ' and its dependencies (section 3)';
    L.push(`| \`${DIST_CLIENT}/${s.to}\` | ${contains} | ${lic} |`);
  }
  for (const v of model.vendored) {
    L.push(`| \`${DIST_CLIENT}/${v.to}\` | ${v.name} ${v.version} (${v.repo}) | ${v.license} |`);
  }
  L.push('');
  L.push('The source repository also commits copies of `mermaid.min.js` and `elk.bundled.js` under `src/dashboard/client/js/`. The build replaces both with the installed versions above. Those committed copies are under the same licences, and the ELK statement above applies to them too.');
  L.push('');

  L.push('## 2. Runtime dependencies installed by npm (not redistributed)');
  L.push('');
  L.push('Versions are those this repository\'s `package-lock.json` resolves. A consumer\'s npm resolves its own versions within the declared ranges. "Optional" packages are platform-specific and npm installs only the ones matching the host.');
  L.push('');
  const notes = RUNTIME_NOTES.filter((n) => model.runtime.some((r) => n.match(r.name)));
  if (notes.length) {
    L.push('Notes:');
    L.push('');
    for (const n of notes) L.push(`- ${n.label}: ${n.note}`);
    L.push('');
  }
  const counts = new Map();
  for (const r of model.runtime) counts.set(r.license ?? 'not declared', (counts.get(r.license ?? 'not declared') ?? 0) + 1);
  L.push('| Licence (as declared) | Packages |');
  L.push('|---|---|');
  for (const [lic, n] of [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) {
    L.push(`| ${lic} | ${n} |`);
  }
  L.push('');
  L.push('| Package | Version | Licence (as declared) | Optional |');
  L.push('|---|---|---|---|');
  for (const r of model.runtime) {
    L.push(`| ${r.name} | ${r.version} | ${r.license ?? 'not declared'} | ${r.optional ? 'yes' : ''} |`);
  }
  L.push('');

  L.push('## 3. Notices for code inside the redistributed bundles');
  L.push('');
  const example = model.bundleExample ? ` (for example, \`mermaid.min.js\` names ${model.bundleExample} in its own header)` : '';
  L.push(`\`mermaid.min.js\` and the layout-elk files are bundles built by their upstream publishers. Each package below is in the dependency closure of a bundled package in this repository's \`package-lock.json\`, so its code may be inside the shipped bundle. Versions and licence files are those of the installed packages, reproduced as each package ships them; the copy inside a bundle can be a different version${example}. Licence headers that a bundle carries are left in place.`);
  L.push('');
  for (const v of model.vendored) {
    L.push(`### ${v.name} ${v.version}`);
    L.push('');
    L.push(`- Licence: ${v.license}`);
    L.push(`- Source: ${v.repo}`);
    L.push(`- Shipped as: \`${DIST_CLIENT}/${v.to}\`, which keeps its upstream header`);
    L.push('');
    L.push(fence(`MIT License\n\n${v.copyright.map((c) => (c.startsWith('Copyright') ? c : `Copyright ${c}`)).join('\n')}\n\n${MIT_PERMISSION}`));
    L.push('');
  }
  for (const p of model.inlinedNotices) {
    L.push(`### ${p.name} ${p.version}`);
    L.push('');
    L.push(`- Licence: ${p.license ?? 'not declared in package.json'}`);
    if (p.repo) L.push(`- Source: ${p.repo}`);
    L.push(`- Bundled via: ${p.via.map((v) => `\`${v}\``).join(', ')}`);
    L.push('');
    if (p.texts.length === 0) {
      L.push(`The \`${p.name}\` package ships no licence file. Its \`package.json\` declares ${p.license ?? 'no licence'}.`);
      L.push('');
      continue;
    }
    for (const t of p.texts) {
      L.push(`\`${t.file}\`:`);
      L.push('');
      L.push(fence(t.text));
      L.push('');
    }
  }

  L.push('## 4. Eclipse Public License 2.0 (full text, from elkjs)');
  L.push('');
  L.push(fence(model.elk.epl));
  L.push('');
  return L.join('\n');
}

// ---------------------------------------------------------------------------
// Container image notices (#745)
// ---------------------------------------------------------------------------

/**
 * The lockfile version of a non-dev package. A trailing `*` matches every
 * package with that prefix (the per-platform `@img/sharp-libvips-*` builds),
 * which must all resolve to one version. Returns `{ version }` or `{ error }`.
 */
export function lockVersion(packages, pkg) {
  const prefix = pkg.endsWith('*') ? pkg.slice(0, -1) : null;
  const versions = new Set();
  for (const [key, v] of Object.entries(packages)) {
    if (!key || v.dev) continue;
    const name = nameOf(key);
    if (prefix ? name.startsWith(prefix) : name === pkg) versions.add(v.version);
  }
  if (versions.size === 0) return { error: `${pkg} is not a runtime package in package-lock.json` };
  if (versions.size > 1) return { error: `${pkg} resolves to more than one version in package-lock.json (${[...versions].sort().join(', ')})` };
  return { version: [...versions][0] };
}

/** The versions CONTAINER-NOTICES.txt names, from the lockfile. Throws if any is missing or ambiguous. */
export function containerVersions(packages) {
  const pick = (pkg) => {
    const r = lockVersion(packages, pkg);
    if (r.error) throw new Error(`${CONTAINER_NOTICES}: ${r.error}.`);
    return r.version;
  };
  const sqliteVecVersion = pick('sqlite-vec');
  const platform = lockVersion(packages, 'sqlite-vec-*');
  if (platform.version !== sqliteVecVersion) {
    throw new Error(`${CONTAINER_NOTICES}: sqlite-vec is ${sqliteVecVersion} but its platform packages are ${platform.version ?? platform.error}.`);
  }
  return {
    sharpLibvipsVersion: pick('@img/sharp-libvips-*'),
    onnxruntimeNodeVersion: pick('onnxruntime-node'),
    sqliteVecVersion,
  };
}

/** `licenses/CONTAINER-NOTICES.txt`. Wording is Briggs's (#832); only the versions vary. */
export function renderContainerNotices({ sharpLibvipsVersion, onnxruntimeNodeVersion, sqliteVecVersion }) {
  return [
    'Container image: third-party notices',
    '',
    'Generated by scripts/build/generate-third-party-licenses.mjs. Do not edit by hand.',
    '',
    'The container image built from this version\'s Dockerfile contains /app/node_modules, so it redistributes the runtime dependencies listed in section 2 of /app/THIRD-PARTY-LICENSES.md. Each package\'s own licence files are inside its directory under /app/node_modules. The packages below ship no licence file, so their licences are supplied in /app/licenses/ from the upstream source at the matching release. Each component is licensed under its own terms; where this file and a component\'s licence differ, the component\'s licence governs. This file is provided AS IS, without warranty of accuracy or completeness, and is not legal advice.',
    '',
    `1. libvips and the libraries bundled with it (@img/sharp-libvips-* ${sharpLibvipsVersion})`,
    '',
    'The image contains a build of libvips and the libraries it bundles, in node_modules/@img/sharp-libvips-linux-<arch> or node_modules/@img/sharp-libvips-linuxmusl-<arch>. That package\'s versions.json lists every bundled library and its version. libvips is licensed under the GNU Lesser General Public License, version 3 or (at your option) any later version. The LGPL-3.0 and the GPL-3.0 it incorporates are reproduced in /app/licenses/LGPL-3.0.txt and /app/licenses/GPL-3.0.txt. The licences of the bundled libraries are listed in /app/licenses/sharp-libvips-THIRD-PARTY-NOTICES.txt. The library is unmodified and is dynamically linked by sharp.',
    '',
    'Corresponding Source: the build scripts for this build, and the pinned version and source location of libvips and of every bundled library, are at',
    `  https://github.com/lovell/sharp-libvips/tree/v${sharpLibvipsVersion}`,
    '',
    `2. ONNX Runtime (onnxruntime-node ${onnxruntimeNodeVersion})`,
    '',
    `Copyright (c) Microsoft Corporation. Licensed under the MIT License, reproduced in /app/licenses/onnxruntime-LICENSE.txt. Notices for third-party code compiled into its native libraries are in /app/licenses/onnxruntime-ThirdPartyNotices.txt. Both are reproduced from https://github.com/microsoft/onnxruntime at tag v${onnxruntimeNodeVersion}. The Windows and macOS libraries of this package, including Microsoft DirectML.dll, are not in this image.`,
    '',
    `3. sqlite-vec (sqlite-vec and sqlite-vec-linux-<arch> ${sqliteVecVersion})`,
    '',
    `Licensed under MIT OR Apache-2.0, at the recipient's option. This image distributes it under the MIT License, reproduced in /app/licenses/sqlite-vec-LICENSE-MIT.txt from https://github.com/asg017/sqlite-vec at tag v${sqliteVecVersion}.`,
    '',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Check
// ---------------------------------------------------------------------------

function normalizeEol(s) {
  return s.replace(/\r\n?/g, '\n');
}

function listFiles(absDir, rel = '') {
  let entries;
  try {
    entries = fs.readdirSync(path.join(absDir, rel), { withFileTypes: true });
  } catch {
    return null;
  }
  const out = [];
  for (const e of entries) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...listFiles(absDir, r));
    else if (e.isFile()) out.push(r);
  }
  return out.sort();
}

/**
 * Pure check. Inputs are plain data so tests can falsify each rule.
 *
 * @param {object} i
 * @param {string|null} i.committed      THIRD-PARTY-LICENSES.md on disk, or null
 * @param {string} i.generated           render(buildModel())
 * @param {string[]} i.pkgFiles          package.json#files
 * @param {string[]|null} i.packPaths    `npm pack --dry-run --json` file paths
 * @param {Array<{rel:string, head:string, elk:boolean, firstParty:boolean}>|null} i.distClient
 *        files under dist/dashboard/client; head = first 1 KB
 * @returns {string[]} findings; empty means pass
 */
export function checkNotices({ committed, generated, pkgFiles, packPaths, distClient }) {
  const findings = [];
  if (committed === null) {
    findings.push(`${OUT} is missing. Run \`npm run licenses:generate\`.`);
  } else if (normalizeEol(committed) !== normalizeEol(generated)) {
    const a = normalizeEol(committed).split('\n');
    const b = normalizeEol(generated).split('\n');
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i++;
    findings.push(
      `${OUT} is stale. Run \`npm run licenses:generate\` and commit the result.\n` +
        `    first difference at line ${i + 1}:\n` +
        `      committed: ${JSON.stringify(a[i] ?? '<end of file>').slice(0, 160)}\n` +
        `      generated: ${JSON.stringify(b[i] ?? '<end of file>').slice(0, 160)}`,
    );
  }
  if (!pkgFiles.includes(OUT)) {
    findings.push(`package.json#files does not list ${OUT}, so the npm tarball ships no third-party notices.`);
  }
  if (packPaths === null) {
    findings.push('`npm pack --dry-run --json` produced no file list; cannot confirm what the tarball ships.');
  } else if (!packPaths.includes(OUT)) {
    findings.push(`\`npm pack --dry-run\` does not list ${OUT}.`);
  }
  if (distClient === null || distClient.length === 0) {
    findings.push(`${DIST_CLIENT} is missing or empty. Run \`npm run build\` before this check.`);
  } else {
    const notices = normalizeEol(generated);
    for (const f of distClient) {
      if (f.firstParty) continue;
      const shipped = `${DIST_CLIENT}/${f.rel}`;
      if (!notices.includes(`\`${shipped}\``)) {
        findings.push(`${shipped} is third-party (no first-party source in ${SRC_CLIENT}) but ${OUT} does not name it. Add it to BUNDLES or VENDORED.`);
      }
      if (packPaths && !packPaths.includes(shipped)) {
        findings.push(`${shipped} is named in ${OUT} but \`npm pack --dry-run\` does not list it; the inventory and the tarball disagree.`);
      }
      if (f.elk && !(f.head.includes(OUT) && f.head.includes('EPL-2.0'))) {
        findings.push(`${shipped} contains ELK (EPL-2.0) code but does not start with a notice pointing to ${OUT}. copy-dashboard-assets.mjs must prepend it.`);
      }
    }
  }
  return findings;
}

/**
 * Pure check of `licenses/` (#745). The image copies the directory whole, so
 * each fetched text must be present, non-empty, and fetched for the release
 * the lockfile installs: a dependency bump must re-fetch, not keep the old
 * release's text.
 *
 * @param {object} i
 * @param {string|null} i.committed   licenses/CONTAINER-NOTICES.txt on disk, or null
 * @param {string} i.generated        renderContainerNotices(buildModel().container)
 * @param {object|null} i.sources     parsed licenses/SOURCES.json, or null if missing or not JSON
 * @param {Record<string, number>|null} i.files  file name -> size for each file in licenses/, or null
 * @param {object} i.packages         package-lock.json `packages`
 * @returns {string[]} findings; empty means pass
 */
export function checkContainerNotices({ committed, generated, sources, files, packages }) {
  const findings = [];
  const dir = LICENSES_DIR;
  if (committed === null) {
    findings.push(`${dir}/${CONTAINER_NOTICES} is missing. Run \`npm run licenses:generate\`.`);
  } else if (normalizeEol(committed) !== normalizeEol(generated)) {
    findings.push(`${dir}/${CONTAINER_NOTICES} is stale. Run \`npm run licenses:generate\` and commit the result.`);
  }
  const entries = sources && typeof sources === 'object' && !Array.isArray(sources) ? Object.entries(sources) : null;
  if (entries === null) {
    findings.push(`${dir}/${SOURCES} is missing or is not a JSON object of file -> { url, package, version }.`);
    return findings;
  }
  if (entries.length === 0) findings.push(`${dir}/${SOURCES} lists no files.`);
  for (const [file, src] of entries) {
    const where = `${dir}/${file}`;
    if (!file.endsWith('.txt')) findings.push(`${where}: every licence text must be .txt; .dockerignore excludes *.md.`);
    const size = files?.[file];
    if (size === undefined) findings.push(`${where} is listed in ${SOURCES} but missing. Fetch it verbatim from ${src?.url ?? 'its upstream source'}.`);
    else if (size === 0) findings.push(`${where} is empty. Fetch it verbatim from ${src?.url ?? 'its upstream source'}.`);
    if (!src || typeof src.url !== 'string' || typeof src.package !== 'string' || typeof src.version !== 'string') {
      findings.push(`${dir}/${SOURCES}: ${file} needs string url, package and version.`);
      continue;
    }
    const lock = lockVersion(packages, src.package);
    if (lock.error) findings.push(`${dir}/${SOURCES}: ${file}: ${lock.error}.`);
    else if (lock.version !== src.version) {
      findings.push(`${dir}/${SOURCES}: ${file} was fetched for ${src.package} ${src.version}, but package-lock.json has ${lock.version}. Re-fetch it from the ${lock.version} release and update ${SOURCES}.`);
    }
  }
  for (const file of Object.keys(files ?? {})) {
    if (file !== CONTAINER_NOTICES && file !== SOURCES && !(sources && Object.hasOwn(sources, file))) {
      findings.push(`${dir}/${file} is not listed in ${SOURCES}; record where it was fetched from.`);
    }
  }
  return findings;
}

function readContainerInputs(root) {
  const dir = path.join(root, LICENSES_DIR);
  let files = null;
  try {
    files = Object.fromEntries(
      fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => [e.name, fs.statSync(path.join(dir, e.name)).size]),
    );
  } catch { /* missing directory: every listed file is a finding */ }
  let sources = null;
  try { sources = readJson(path.join(dir, SOURCES)); } catch { /* missing or invalid: a finding */ }
  const noticesPath = path.join(dir, CONTAINER_NOTICES);
  return {
    committed: fs.existsSync(noticesPath) ? fs.readFileSync(noticesPath, 'utf8') : null,
    sources,
    files,
    packages: readJson(path.join(root, 'package-lock.json')).packages ?? {},
  };
}

function packFileList(root) {
  let raw = '';
  try {
    raw = execSync('npm pack --dry-run --ignore-scripts --json', {
      cwd: root,
      encoding: 'utf8',
      timeout: 120_000,
      env: { ...process.env, npm_config_loglevel: 'notice' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    // npm can exit non-zero on Windows while still emitting the manifest.
    raw = e.stdout ? e.stdout.toString() : '';
  }
  const start = raw.indexOf('[');
  const end = raw.lastIndexOf(']');
  if (start < 0 || end < 0) return null;
  const files = JSON.parse(raw.slice(start, end + 1))[0]?.files;
  return Array.isArray(files) ? files.map((f) => f.path.replace(/\\/g, '/')) : null;
}

function distClientFiles(root, thirdPartyTo) {
  const files = listFiles(path.join(root, DIST_CLIENT));
  if (!files) return null;
  return files.map((rel) => {
    const content = fs.readFileSync(path.join(root, DIST_CLIENT, rel), 'utf8');
    const hasSrc = fs.existsSync(path.join(root, SRC_CLIENT, rel));
    return {
      rel,
      head: content.slice(0, 1024),
      elk: content.includes(ELK_MARKER),
      firstParty: hasSrc && !thirdPartyTo.has(rel),
    };
  });
}

function main() {
  const check = process.argv.includes('--check');
  const model = buildModel(REPO_ROOT);
  const generated = render(model);
  const containerGenerated = renderContainerNotices(model.container);
  const outPath = path.join(REPO_ROOT, OUT);
  const containerRel = `${LICENSES_DIR}/${CONTAINER_NOTICES}`;

  if (!check) {
    fs.writeFileSync(outPath, generated, 'utf8');
    console.log(`[third-party-licenses] wrote ${OUT} (${generated.length} chars).`);
    fs.mkdirSync(path.join(REPO_ROOT, LICENSES_DIR), { recursive: true });
    fs.writeFileSync(path.join(REPO_ROOT, containerRel), containerGenerated, 'utf8');
    console.log(`[third-party-licenses] wrote ${containerRel} (${containerGenerated.length} chars).`);
    return;
  }

  const thirdPartyTo = new Set([
    ...BUNDLES.flatMap((b) => b.files(path.join(REPO_ROOT, 'node_modules', b.pkg)).map((f) => f.to)),
    ...VENDORED.map((v) => v.to),
  ]);
  const findings = checkNotices({
    committed: fs.existsSync(outPath) ? fs.readFileSync(outPath, 'utf8') : null,
    generated,
    pkgFiles: readJson(path.join(REPO_ROOT, 'package.json')).files ?? [],
    packPaths: packFileList(REPO_ROOT),
    distClient: distClientFiles(REPO_ROOT, thirdPartyTo),
  });
  findings.push(...checkContainerNotices({ ...readContainerInputs(REPO_ROOT), generated: containerGenerated }));
  if (findings.length) {
    console.error(`[third-party-licenses] FAIL ${findings.length} finding(s):`);
    for (const f of findings) console.error(`  - ${f}`);
    process.exit(1);
  }
  console.log(`[third-party-licenses] OK ${OUT} is current, listed in package.json#files and in \`npm pack --dry-run\`, and names every third-party file under ${DIST_CLIENT}; ${containerRel} is current and every ${LICENSES_DIR}/${SOURCES} text is present and matches the lockfile.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
