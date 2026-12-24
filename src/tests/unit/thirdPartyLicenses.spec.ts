/**
 * THIRD-PARTY-LICENSES.md generation and guard — issue #744.
 *
 * The npm tarball shipped EPL-2.0 ELK code (`elk.bundled.js`, and ELK inlined
 * in the layout-elk render chunk) with no Source Code statement, and the
 * hand-maintained notices file was both stale and missing from
 * `package.json#files`. `scripts/build/generate-third-party-licenses.mjs`
 * now derives the file from package-lock.json and node_modules, and its
 * `--check` mode (run by `npm run validate:npm-files` after Build in CI) goes
 * red on each failure class below.
 *
 * Each rule is falsified on plain-data input: a check that returns no
 * findings for every input would pass the positive rows silently.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'build', 'generate-third-party-licenses.mjs');
const OUT = 'THIRD-PARTY-LICENSES.md';
// The ELK-bearing chunk of the installed @mermaid-js/layout-elk. Its hashed name
// changes with every release of that package (0.2.1: render-T6MDALS3, 0.2.3:
// render-T4E67GNI), so it is read from the installed tree, not written here: a
// hardcoded name turned 8 rows red on a routine dependency bump.
let RENDER: string;

interface DistEntry { rel: string; head: string; elk: boolean; firstParty: boolean }
interface CheckInput {
  committed: string | null;
  generated: string;
  pkgFiles: string[];
  packPaths: string[] | null;
  distClient: DistEntry[] | null;
}
interface Model {
  shipped: Array<{ to: string; pkg: string; elk: { version: string } | null }>;
  elk: { version: string; copyright: string[]; epl: string };
  inlinedNotices: Array<{ name: string; texts: Array<{ file: string; text: string }> }>;
  container: { sharpLibvipsVersion: string; onnxruntimeNodeVersion: string; sqliteVecVersion: string };
}
interface GeneratorModule {
  buildModel(root?: string): Model;
  render(model: Model): string;
  checkNotices(input: CheckInput): string[];
  renderContainerNotices(versions: Model['container']): string;
  checkContainerNotices(input: ContainerInput): string[];
}

// .mjs module: dynamic import avoids TS resolution of the extension.
let mod: GeneratorModule;
let generated: string;
let model: Model;
beforeAll(async () => {
  mod = (await import(pathToFileURL(SCRIPT).href)) as GeneratorModule;
  model = mod.buildModel(REPO_ROOT);
  generated = mod.render(model);
  const chunk = model.shipped.find((x) => x.elk && /^chunks\/mermaid-layout-elk\.esm\.min\/render-.*\.mjs$/.test(x.to));
  if (!chunk) throw new Error('no ELK-bearing render chunk in the installed @mermaid-js/layout-elk');
  RENDER = chunk.to;
});

const BANNER = `/*! Third-party code. Contains the Eclipse Layout Kernel, licensed EPL-2.0.\n * Licence texts and notices: ${OUT} at the root of this package.\n */\n`;

function passing(): CheckInput {
  return {
    committed: generated,
    generated,
    pkgFiles: ['dist/', 'LICENSE', OUT],
    packPaths: [OUT, `dist/dashboard/client/${RENDER}`, 'dist/dashboard/client/js/admin.boot.js'],
    distClient: [
      { rel: RENDER, head: BANNER, elk: true, firstParty: false },
      { rel: 'js/admin.boot.js', head: '', elk: false, firstParty: true },
    ],
  };
}

describe('THIRD-PARTY-LICENSES.md generator (#744)', () => {
  it('the committed file equals a fresh generation from the installed tree', () => {
    const committed = fs.readFileSync(path.join(REPO_ROOT, OUT), 'utf8').replace(/\r\n/g, '\n');
    expect(committed, `${OUT} is stale: run \`npm run licenses:generate\``).toBe(generated);
  });

  it('names both ELK-bearing shipped files and states where the Source Code is', () => {
    const elkFiles = model.shipped.filter((s) => s.elk).map((s) => s.to);
    expect(elkFiles).toContain('js/elk.bundled.js');
    expect(elkFiles.some((f) => /^chunks\/mermaid-layout-elk\.esm\.min\/render-.*\.mjs$/.test(f))).toBe(true);
    const v = model.elk.version;
    expect(v).toMatch(/^\d+\.\d+\.\d+$/);
    expect(generated).toContain('section 3.1(a) of the EPL-2.0');
    expect(generated).toContain(`https://github.com/kieler/elkjs/tree/${v}`);
    expect(generated).toContain('https://github.com/eclipse-elk/elk');
    for (const f of elkFiles) expect(generated).toContain(`\`dist/dashboard/client/${f}\``);
  });

  it('reproduces the full EPL-2.0 text and the ELK copyright lines', () => {
    expect(model.elk.copyright.length).toBeGreaterThan(0);
    for (const c of model.elk.copyright) expect(generated).toContain(c);
    expect(generated).toContain('# Eclipse Public License - v 2.0');
    expect(generated).toContain('3.1 If a Contributor Distributes the Program in any form, then:');
  });

  it('takes a notice from the README License section when a package ships no licence file (fastdom)', () => {
    // fastdom is inlined in mermaid.min.js and carries its MIT notice only in README.md.
    const fastdom = model.inlinedNotices.find((p) => p.name === 'fastdom');
    expect(fastdom, 'fastdom is no longer in the mermaid closure; re-check this row').toBeDefined();
    expect(fastdom!.texts.map((t) => t.file)).toEqual(['README.md (License section)']);
    expect(fastdom!.texts[0].text).toContain('Copyright (c) 2016 Wilson Page');
    expect(generated).not.toContain('The `fastdom` package ships no licence file.');
  });
});

describe('THIRD-PARTY-LICENSES.md guard (#744)', () => {
  it('passes on a consistent input', () => {
    expect(mod.checkNotices(passing())).toEqual([]);
  });

  it('goes red when the committed file is stale', () => {
    const input = passing();
    input.committed = generated.replace(/elkjs (\d+\.\d+\.\d+): /, 'elkjs 0.0.0: ');
    expect(input.committed).not.toBe(generated);
    const findings = mod.checkNotices(input);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatch(/is stale/);
    expect(findings[0]).toContain('elkjs 0.0.0');
  });

  it('goes red when the committed file is missing', () => {
    const input = passing();
    input.committed = null;
    expect(mod.checkNotices(input)).toEqual([expect.stringMatching(/is missing/)]);
  });

  it('tolerates CRLF checkouts of an otherwise current file', () => {
    const input = passing();
    input.committed = generated.replace(/\n/g, '\r\n');
    expect(mod.checkNotices(input)).toEqual([]);
  });

  it('goes red when package.json#files drops the notices file', () => {
    const input = passing();
    input.pkgFiles = input.pkgFiles.filter((f) => f !== OUT);
    expect(mod.checkNotices(input)).toEqual([expect.stringMatching(/package\.json#files does not list/)]);
  });

  it('goes red when npm pack does not list the notices file, or produced no list', () => {
    const input = passing();
    input.packPaths = (input.packPaths ?? []).filter((p) => p !== OUT);
    expect(mod.checkNotices(input)).toEqual([expect.stringMatching(/npm pack --dry-run` does not list/)]);
    input.packPaths = null;
    expect(mod.checkNotices(input)).toEqual([expect.stringMatching(/produced no file list/)]);
  });

  it('goes red when dist/ holds a third-party file the notices do not name', () => {
    const input = passing();
    input.distClient = [...(input.distClient ?? []), { rel: 'chunks/x/render-NEW.mjs', head: '', elk: false, firstParty: false }];
    input.packPaths = [...(input.packPaths ?? []), 'dist/dashboard/client/chunks/x/render-NEW.mjs'];
    expect(mod.checkNotices(input)).toEqual([expect.stringMatching(/render-NEW\.mjs is third-party .* does not name it/)]);
  });

  it('goes red when an ELK-bearing file lacks the licence banner', () => {
    const input = passing();
    input.distClient = [{ rel: RENDER, head: 'import{a as r}from"./chunk.mjs";', elk: true, firstParty: false }];
    expect(mod.checkNotices(input)).toEqual([expect.stringMatching(/contains ELK \(EPL-2\.0\) code but does not start with a notice/)]);
  });

  it('goes red when there is no build to inspect', () => {
    const input = passing();
    input.distClient = null;
    expect(mod.checkNotices(input)).toEqual([expect.stringMatching(/missing or empty\. Run `npm run build`/)]);
    input.distClient = [];
    expect(mod.checkNotices(input)).toEqual([expect.stringMatching(/missing or empty/)]);
  });
});

// ---------------------------------------------------------------------------
// licenses/ for the container image (#745, Briggs R5/R6 on #832)
// ---------------------------------------------------------------------------

type Sources = Record<string, { url: string; package: string; version: string }>;
interface ContainerInput {
  committed: string | null;
  generated: string;
  sources: Sources | null;
  files: Record<string, number> | null;
  packages: Record<string, { version: string; dev?: boolean }>;
}

const LICENSES = path.join(REPO_ROOT, 'licenses');
let packages: ContainerInput['packages'];
let containerGenerated: string;
beforeAll(() => {
  packages = (JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package-lock.json'), 'utf8')) as { packages: ContainerInput['packages'] }).packages;
  containerGenerated = mod.renderContainerNotices(model.container);
});

function containerPassing(): ContainerInput {
  return {
    committed: containerGenerated,
    generated: containerGenerated,
    sources: {
      'LGPL-3.0.txt': { url: 'https://www.gnu.org/licenses/lgpl-3.0.txt', package: '@img/sharp-libvips-*', version: model.container.sharpLibvipsVersion },
      'onnxruntime-LICENSE.txt': { url: 'https://example.com/LICENSE', package: 'onnxruntime-node', version: model.container.onnxruntimeNodeVersion },
    },
    files: { 'CONTAINER-NOTICES.txt': 10, 'SOURCES.json': 10, 'LGPL-3.0.txt': 7652, 'onnxruntime-LICENSE.txt': 1073 },
    packages,
  };
}

describe('licenses/CONTAINER-NOTICES.txt generator (#745)', () => {
  it('the committed file equals a fresh generation, with the lockfile versions filled in', () => {
    const committed = fs.readFileSync(path.join(LICENSES, 'CONTAINER-NOTICES.txt'), 'utf8').replace(/\r\n/g, '\n');
    expect(committed, 'licenses/CONTAINER-NOTICES.txt is stale: run `npm run licenses:generate`').toBe(containerGenerated);
    const v = model.container;
    expect(v.sharpLibvipsVersion).toBe(packages['node_modules/@img/sharp-libvips-linux-x64'].version);
    expect(v.onnxruntimeNodeVersion).toBe(packages['node_modules/onnxruntime-node'].version);
    expect(v.sqliteVecVersion).toBe(packages['node_modules/sqlite-vec'].version);
    expect(containerGenerated).toContain(`https://github.com/lovell/sharp-libvips/tree/v${v.sharpLibvipsVersion}`);
    expect(containerGenerated).toContain(`https://github.com/microsoft/onnxruntime at tag v${v.onnxruntimeNodeVersion}`);
    expect(containerGenerated).toContain(`https://github.com/asg017/sqlite-vec at tag v${v.sqliteVecVersion}`);
    expect(containerGenerated).not.toMatch(/\{\w+\}/);
  });

  it('the committed licenses/ passes the check: every SOURCES text present, non-empty, at the lockfile version', () => {
    const sources = JSON.parse(fs.readFileSync(path.join(LICENSES, 'SOURCES.json'), 'utf8')) as Sources;
    const files = Object.fromEntries(fs.readdirSync(LICENSES).map((f) => [f, fs.statSync(path.join(LICENSES, f)).size]));
    const committed = fs.readFileSync(path.join(LICENSES, 'CONTAINER-NOTICES.txt'), 'utf8');
    expect(Object.keys(sources).length).toBe(6);
    expect(mod.checkContainerNotices({ committed, generated: containerGenerated, sources, files, packages })).toEqual([]);
  });

  it('the onnxruntime copyright line the notices state is the one in the fetched LICENSE', () => {
    const license = fs.readFileSync(path.join(LICENSES, 'onnxruntime-LICENSE.txt'), 'utf8');
    const line = license.split(/\r?\n/).find((l) => /^Copyright/.test(l));
    expect(line).toBe('Copyright (c) Microsoft Corporation');
    expect(containerGenerated).toContain(`${line}. Licensed under the MIT License`);
  });
});

describe('licenses/ guard (#745)', () => {
  it('passes on a consistent input', () => {
    expect(mod.checkContainerNotices(containerPassing())).toEqual([]);
  });

  it('goes red when CONTAINER-NOTICES.txt is stale or missing', () => {
    const input = containerPassing();
    input.committed = containerGenerated.replace('onnxruntime-node ', 'onnxruntime-node 0.0.0 ');
    expect(mod.checkContainerNotices(input)).toEqual([expect.stringMatching(/CONTAINER-NOTICES\.txt is stale/)]);
    input.committed = null;
    expect(mod.checkContainerNotices(input)).toEqual([expect.stringMatching(/CONTAINER-NOTICES\.txt is missing/)]);
  });

  it('goes red when SOURCES.json is missing, not an object, or lists nothing', () => {
    const input = containerPassing();
    input.sources = null;
    expect(mod.checkContainerNotices(input)).toEqual([expect.stringMatching(/SOURCES\.json is missing/)]);
    input.sources = {};
    input.files = { 'CONTAINER-NOTICES.txt': 10, 'SOURCES.json': 2 };
    expect(mod.checkContainerNotices(input)).toEqual([expect.stringMatching(/SOURCES\.json lists no files/)]);
  });

  it('goes red when a file SOURCES.json lists is missing or empty', () => {
    const input = containerPassing();
    delete input.files!['LGPL-3.0.txt'];
    expect(mod.checkContainerNotices(input)).toEqual([expect.stringMatching(/LGPL-3\.0\.txt is listed in SOURCES\.json but missing/)]);
    input.files!['LGPL-3.0.txt'] = 0;
    expect(mod.checkContainerNotices(input)).toEqual([expect.stringMatching(/LGPL-3\.0\.txt is empty/)]);
  });

  it('goes red when a SOURCES.json version differs from the lockfile', () => {
    const input = containerPassing();
    input.sources!['onnxruntime-LICENSE.txt'].version = '1.20.1';
    expect(mod.checkContainerNotices(input)).toEqual([
      expect.stringMatching(new RegExp(`fetched for onnxruntime-node 1\\.20\\.1, but package-lock\\.json has ${model.container.onnxruntimeNodeVersion.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`)),
    ]);
  });

  it('goes red when the lockfile bumps a package past the fetched text', () => {
    const input = containerPassing();
    const bump = (only?: string) => Object.fromEntries(Object.entries(packages).map(([k, v]) =>
      [k, k.startsWith(only ?? 'node_modules/@img/sharp-libvips-') ? { ...v, version: '9.9.9' } : v]));
    input.packages = bump();
    expect(mod.checkContainerNotices(input)).toEqual([
      expect.stringContaining(`LGPL-3.0.txt was fetched for @img/sharp-libvips-* ${model.container.sharpLibvipsVersion}, but package-lock.json has 9.9.9`),
    ]);
    // A partial bump leaves the platform builds disagreeing: no single release to fetch from.
    input.packages = bump('node_modules/@img/sharp-libvips-linux-x64');
    expect(mod.checkContainerNotices(input)).toEqual([expect.stringMatching(/@img\/sharp-libvips-\* resolves to more than one version/)]);
  });

  it('goes red on a file in licenses/ that SOURCES.json does not list, or a non-.txt text', () => {
    const input = containerPassing();
    input.files!['UNLISTED.txt'] = 5;
    expect(mod.checkContainerNotices(input)).toEqual([expect.stringMatching(/UNLISTED\.txt is not listed in SOURCES\.json/)]);
    const md = containerPassing();
    md.sources!['NOTICE.md'] = { url: 'https://example.com/NOTICE.md', package: 'onnxruntime-node', version: model.container.onnxruntimeNodeVersion };
    md.files!['NOTICE.md'] = 5;
    expect(mod.checkContainerNotices(md)).toEqual([expect.stringMatching(/NOTICE\.md: every licence text must be \.txt/)]);
  });
});
