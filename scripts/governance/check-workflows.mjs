#!/usr/bin/env node
/**
 * Workflow lint gate (#654).
 *
 * THE REPOSITORY HAD NO GATE ON THE FILES THAT DEFINE ITS GATES.
 *
 * `check-yaml` excluded `.github/workflows/` and `actionlint` was wired
 * nowhere, so a workflow could be committed with a YAML syntax error, a
 * malformed `if:` expression, a dangling `&&` or a misspelled context
 * (`github.repostory_owner`) and nothing local or in CI would object. The only
 * symptom is a workflow that silently does not run -- which in this repo is the
 * hardest failure mode to notice (#650: ten SKIPPED checks reporting
 * `mergeStateStatus: CLEAN`).
 *
 * === WHAT THIS GATE CANNOT DO -- READ BEFORE TRUSTING A GREEN TICK ===
 *
 * actionlint does NOT type `github.event`. It checks context *names*, not the
 * *fields* you select off them. Measured on v1.7.7:
 *
 *   github.repostory_owner                        -> CAUGHT (unknown context)
 *   a dangling `&&` in an if:                     -> CAUGHT (parse error)
 *   github.event.pull_request.head.repo.fullName  -> NOT CAUGHT
 *
 * That last one is the wrong casing of `full_name`. It would evaluate to null
 * on every run, silently disabling the fork guard that stops a fork PR
 * executing untrusted code on the maintainer's workstation -- and this gate
 * would stay green throughout. A green actionlint is NOT evidence that the
 * fork condition is correct. There is a pointer to this limitation next to the
 * condition itself in ci-self-hosted.yml and precommit.yml, because that is
 * where someone will otherwise assume it was checked.
 *
 * Nor does it catch a *semantically* wrong but syntactically valid condition:
 * `github.event.pull_request.head.repo.full_name == github.repository` with no
 * `event_name` guard is valid syntax and valid contexts, and evaluates false on
 * `push`, which would silently disable the push-to-main lane. Only reasoning
 * caught that one.
 *
 * === FAIL CLOSED ===
 *
 * If actionlint cannot be obtained or verified, this exits 1. It never skips.
 * An "adoption-safe" wrapper that exits 0 when its scanner is unavailable
 * produces a permanently green gate that inspects nothing, which is strictly
 * worse than no gate at all -- the failure family behind #556, #558, #579,
 * #582, #584 and #650.
 *
 * Set ACTIONLINT_BIN to use an already-installed binary (skips the download).
 *
 * Exit codes: 0 = OK, 1 = lint findings, or the gate could not run.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findWorkflowPinViolations } from './workflow-pin-rules.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const workflowDir = path.join(repoRoot, '.github', 'workflows');

const VERSION = '1.7.7';

/**
 * SHA-256 of each release archive, copied from the official
 * actionlint_1.7.7_checksums.txt published with the release. Pinning the
 * checksum rather than only the version is what makes the download
 * reproducible: a retagged or tampered asset fails verification instead of
 * silently becoming the linter this repo trusts.
 */
const CHECKSUMS = {
  'darwin_amd64.tar.gz': '28e5de5a05fc558474f638323d736d822fff183d2d492f0aecb2b73cc44584f5',
  'darwin_arm64.tar.gz': '2693315b9093aeacb4ebd91a993fea54fc215057bf0da2659056b4bc033873db',
  'linux_386.tar.gz': '01d4c173f411aeecf670d5219c008e07bf11539cf1181fdeee0cdb0eb8244aac',
  'linux_amd64.tar.gz': '023070a287cd8cccd71515fedc843f1985bf96c436b7effaecce67290e7e0757',
  'linux_arm64.tar.gz': '401942f9c24ed71e4fe71b76c7d638f66d8633575c4016efd2977ce7c28317d0',
  'linux_armv6.tar.gz': '82e98d7252341b83fa557764824f225fa50431801b8e3d8e99f70dc1efc317b2',
  'windows_386.zip': '66de2b65bcee17de1866287a513cadf47d812229e976e99024e9757645258adb',
  'windows_amd64.zip': '7f12f1801bca3d480d67aaf7774f4c2a6359a3ca8eebe382c95c10c9704aa731',
  'windows_arm64.zip': '76e9514cfac18e5677aa04f3a89873c981f16a2f2353bb97372a86cd09b1f5a8',
};

function die(msg, extra) {
  console.error(`[workflow-lint] FAIL ${msg}`);
  if (extra) console.error(extra);
  console.error('[workflow-lint] This gate fails closed: an unavailable linter is not a pass.');
  process.exit(1);
}

/** Map the running platform to the release asset suffix. */
function assetSuffix() {
  const archMap = { x64: 'amd64', arm64: 'arm64', ia32: '386', arm: 'armv6' };
  const arch = archMap[process.arch];
  if (!arch) die(`unsupported CPU architecture "${process.arch}".`);
  switch (process.platform) {
    case 'win32': return `windows_${arch}.zip`;
    case 'darwin': return `darwin_${arch}.tar.gz`;
    case 'linux': return `linux_${arch}.tar.gz`;
    default: die(`unsupported platform "${process.platform}".`);
  }
}

async function download(url, dest) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) die(`could not download ${url} (HTTP ${res.status}).`);
  fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
}

/** Resolve an actionlint binary, downloading and verifying it if necessary. */
async function ensureActionlint() {
  if (process.env.ACTIONLINT_BIN) {
    const bin = process.env.ACTIONLINT_BIN;
    if (!fs.existsSync(bin)) die(`ACTIONLINT_BIN is set to "${bin}" but that file does not exist.`);
    return bin;
  }

  const exe = process.platform === 'win32' ? 'actionlint.exe' : 'actionlint';
  const cacheDir = path.join(repoRoot, '.cache', 'actionlint', VERSION);
  const binPath = path.join(cacheDir, exe);
  if (fs.existsSync(binPath)) return binPath;

  const suffix = assetSuffix();
  const expected = CHECKSUMS[suffix];
  if (!expected) die(`no pinned checksum for asset suffix "${suffix}".`);

  const asset = `actionlint_${VERSION}_${suffix}`;
  const url = `https://github.com/rhysd/actionlint/releases/download/v${VERSION}/${asset}`;

  fs.mkdirSync(cacheDir, { recursive: true });
  const archive = path.join(cacheDir, asset);

  console.log(`[workflow-lint] fetching actionlint ${VERSION} (${suffix}) — one time, cached in .cache/`);
  try {
    await download(url, archive);

    const actual = crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
    if (actual !== expected) {
      die('actionlint checksum mismatch — refusing to run an unverified binary.',
        `  expected ${expected}\n  actual   ${actual}`);
    }

    // Extraction differs by archive type, and on Windows `tar` is not one
    // program. Both of these were measured, not assumed:
    //
    //  - The upstream Windows asset is a .zip, and the `tar` git-bash puts on
    //    PATH is GNU tar, which cannot read zip at all ("This does not look
    //    like a tar archive"). Windows' own System32 tar.exe is bsdtar and
    //    could, but which one wins depends on PATH order, so relying on `tar`
    //    for zip is a coin flip. Expand-Archive is always present.
    //  - GNU tar also reads any argument containing a colon as a remote
    //    `host:path` spec, so `-C C:\...` fails with "Cannot connect to C:".
    //    The tar path therefore passes a bare filename with `cwd` instead.
    if (asset.endsWith('.zip')) {
      const q = (s) => `'${s.replace(/'/g, "''")}'`;
      execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
        `Expand-Archive -LiteralPath ${q(archive)} -DestinationPath ${q(cacheDir)} -Force`],
        { stdio: 'pipe' });
    } else {
      execFileSync('tar', ['-xf', asset], { cwd: cacheDir, stdio: 'pipe' });
    }
    if (!fs.existsSync(binPath)) die(`extracted archive did not contain ${exe}.`);
    if (process.platform !== 'win32') fs.chmodSync(binPath, 0o755);
  } catch (err) {
    if (err?.status !== undefined || err instanceof Error) {
      die(`could not obtain actionlint ${VERSION}.`, String(err?.stderr ?? err?.message ?? err));
    }
    throw err;
  } finally {
    fs.rmSync(archive, { force: true });
  }
  return binPath;
}

if (!fs.existsSync(workflowDir)) die(`${workflowDir} not found.`);

const files = fs.readdirSync(workflowDir).filter(f => /\.ya?ml$/.test(f)).sort();
if (files.length === 0) {
  // An empty match set is the "check that cannot fail" shape: this repo has
  // workflows, so finding none means the glob or the path is wrong.
  die('no workflow files matched — the gate would have passed by scanning nothing.');
}

// Supply-chain pins (#867 F012, #872). actionlint does not look at what a
// run: step installs, so mutable installs are checked here first. See
// workflow-pin-rules.mjs for the rules.
const pinFindings = files.flatMap(f =>
  findWorkflowPinViolations(f, fs.readFileSync(path.join(workflowDir, f), 'utf8')));
if (pinFindings.length > 0) {
  console.error(`\n[workflow-lint] FAIL ${pinFindings.length} unpinned install(s) in workflow files:\n`);
  for (const v of pinFindings) {
    console.error(`  ${v.file}:${v.line} [${v.rule}] ${v.message}`);
    console.error(`    ${v.text}`);
  }
  console.error('\nPin pip packages in a hashed requirements file installed with --require-hashes,');
  console.error('and download release assets by tag with a SHA-256 check (see release.yml).');
  process.exit(1);
}
console.log(`[workflow-lint] OK no unpinned installs across ${files.length} workflow file(s).`);

const bin = await ensureActionlint();
const r = spawnSync(bin, ['-no-color', '-oneline', ...files.map(f => path.join(workflowDir, f))], {
  cwd: repoRoot,
  encoding: 'utf8',
});

if (r.error) die(`could not execute actionlint at ${bin}.`, String(r.error));

const out = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim();
if (r.status !== 0) {
  console.error(`\n[workflow-lint] FAIL actionlint reported findings in ${files.length} workflow file(s):\n`);
  console.error(out);
  console.error('\nNote: actionlint does not type `github.event`, so it cannot validate');
  console.error('field names selected off it (e.g. head.repo.fullName vs full_name).');
  console.error('Fixing these findings does not mean the fork guard is correct.');
  process.exit(1);
}

if (out) console.log(out);
console.log(`[workflow-lint] OK actionlint ${VERSION} found no issues across ${files.length} workflow file(s).`);
console.log('[workflow-lint] Reminder: `github.event` is untyped to actionlint — a green run says');
console.log('[workflow-lint] nothing about whether the fork-guard condition selects the right fields.');
