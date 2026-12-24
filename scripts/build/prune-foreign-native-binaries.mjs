#!/usr/bin/env node
/**
 * Remove, then refuse, native binaries built for another operating system
 * (#745).
 *
 * `onnxruntime-node` ships its native libraries for every platform in one
 * package (`bin/napi-v3/{darwin,linux,win32}/<arch>/`), so `npm ci` on Linux
 * still installs Microsoft `DirectML.dll` under `win32/`. That DLL is
 * proprietary and licensed "solely for use on Windows and Xbox" (F1 in
 * specs/internal/licensing_ml_dependencies.md). The container image copies
 * `node_modules` whole, so without this step a Linux image redistributes it
 * outside its grant. The win32 and darwin directories are also dead weight on
 * Linux: onnxruntime-node loads only `bin/napi-v3/<process.platform>/<arch>/`.
 *
 * Two parts, deliberately independent:
 *   - PRUNE_RULES: known per-OS layouts, removed by directory. Today that is
 *     onnxruntime-node only; npm already skips foreign-OS optional packages
 *     (`@img/sharp-*`, `sqlite-vec-*`) through their `os` field.
 *   - The check: walks the tree and reads each file's header. A PE, Mach-O or
 *     ELF image whose OS is not the target is a finding, wherever it sits and
 *     whatever it is called, so a renamed or newly vendored foreign binary
 *     goes red even though no prune rule names it. A `.dll`, `.exe` or
 *     `.dylib` name on a non-matching target is a finding even when the
 *     header is unrecognised.
 *
 * Usage:
 *   node scripts/build/prune-foreign-native-binaries.mjs [--root <dir>] [--platform <os>]
 *       prune, then check; exit 1 if anything foreign remains
 *   node scripts/build/prune-foreign-native-binaries.mjs --check [--root <dir>] [--platform <os>]
 *       check only, never modifies the tree; exit 1 on any finding
 *
 * `--root` defaults to `./node_modules`; `--platform` defaults to
 * `process.platform`. The Dockerfile build stage runs the prune form after
 * `npm prune --omit=dev`, and docker-build.yml runs `--check --root /app`
 * against the final image.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Directory names onnxruntime-node and similar packages use per OS. */
const OS_DIRS = new Set(['win32', 'darwin', 'linux', 'freebsd', 'openbsd', 'sunos', 'aix', 'android']);

/**
 * Packages that ship every OS's binaries in one install. `dirs` lists the
 * directories, relative to the package root, whose children are per-OS
 * directories; a `*` segment matches any name.
 */
export const PRUNE_RULES = [
  { pkg: 'onnxruntime-node', dirs: ['bin/*'] },
];

/** Executable format each target platform loads. */
const NATIVE_FORMAT = { win32: 'pe', darwin: 'macho' };
const FORMAT_OS = { pe: 'win32', macho: 'darwin', elf: 'linux/ELF' };
const NAME_FORMAT = { '.dll': 'pe', '.exe': 'pe', '.dylib': 'macho' };

export function nativeFormatFor(platform) {
  return NATIVE_FORMAT[platform] ?? 'elf';
}

/**
 * Classify a file header as 'pe', 'macho', 'elf' or null. `readAt(offset, n)`
 * returns up to n bytes from offset, for the PE signature, which sits at the
 * offset stored in the DOS header.
 */
export function classifyHeader(head, readAt) {
  if (head.length < 4) return null;
  if (head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46) return 'elf';
  const be = head.readUInt32BE(0);
  if ([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe].includes(be)) return 'macho';
  // Universal binaries share 0xcafebabe with Java class files. The next word is
  // the architecture count in a fat header and the class-file version (>= 45)
  // in Java, so a small count is Mach-O. This is the rule file(1) uses.
  if (be === 0xcafebabe && head.length >= 8 && head.readUInt32BE(4) < 20) return 'macho';
  if (head[0] === 0x4d && head[1] === 0x5a && head.length >= 0x40) {
    const peOffset = head.readUInt32LE(0x3c);
    const sig = peOffset + 4 <= head.length ? head.subarray(peOffset, peOffset + 4) : readAt?.(peOffset, 4);
    if (sig && sig.length === 4 && sig.toString('latin1') === 'PE\0\0') return 'pe';
  }
  return null;
}

function classifyFile(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(1024);
    const n = fs.readSync(fd, head, 0, head.length, 0);
    return classifyHeader(head.subarray(0, n), (offset, len) => {
      const buf = Buffer.alloc(len);
      return buf.subarray(0, fs.readSync(fd, buf, 0, len, offset));
    });
  } finally {
    fs.closeSync(fd);
  }
}

/** Every regular file under root, relative, `/`-separated. Symlinks are not followed. */
function walk(root) {
  const out = [];
  const stack = [''];
  while (stack.length) {
    const rel = stack.pop();
    for (const ent of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const child = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) stack.push(child);
      else if (ent.isFile()) out.push(child);
    }
  }
  return out.sort();
}

/**
 * Native binaries under root that the target platform cannot load.
 * Returns `[{ file, format, reason }]`, sorted by path.
 */
export function findForeignNative(root, platform = process.platform) {
  const want = nativeFormatFor(platform);
  const findings = [];
  for (const file of walk(root)) {
    const format = classifyFile(path.join(root, file));
    const byName = NAME_FORMAT[path.extname(file).toLowerCase()];
    if (format && format !== want) {
      findings.push({ file, format, reason: `${format} image (${FORMAT_OS[format]})` });
    } else if (!format && byName && byName !== want) {
      findings.push({ file, format: byName, reason: `${path.extname(file)} name, unrecognised header` });
    }
  }
  return findings;
}

function packageDirs(root, pkg) {
  const out = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of ents) {
      if (!ent.isDirectory()) continue;
      const full = path.join(dir, ent.name);
      if (ent.name === pkg && fs.existsSync(path.join(full, 'package.json'))) out.push(full);
      stack.push(full);
    }
  }
  return out;
}

function expand(base, pattern) {
  let dirs = [base];
  for (const seg of pattern.split('/')) {
    dirs = dirs.flatMap((d) => {
      // lstat, not existsSync: a symlinked segment is not followed out of the package.
      if (seg !== '*') return isRealDir(path.join(d, seg)) ? [path.join(d, seg)] : [];
      try {
        return fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(d, e.name));
      } catch { return []; }
    });
  }
  return dirs;
}

function isRealDir(p) {
  try { return fs.lstatSync(p).isDirectory(); } catch { return false; }
}

function dirBytes(dir) {
  return walk(dir).reduce((sum, f) => sum + fs.statSync(path.join(dir, f)).size, 0);
}

/**
 * Remove the per-OS directories PRUNE_RULES names, except the target's.
 * Throws, removing nothing under that directory, if it holds per-OS
 * directories but none for the target: a mistyped `--platform` would
 * otherwise delete the only binaries the image can load, and the check after
 * it, which finds no foreign binary, would pass.
 * Returns `[{ dir, bytes }]` with dir relative to root.
 */
export function pruneForeignNative(root, platform = process.platform, rules = PRUNE_RULES) {
  const removed = [];
  for (const rule of rules) {
    for (const pkgDir of packageDirs(root, rule.pkg)) {
      for (const parent of rule.dirs.flatMap((d) => expand(pkgDir, d))) {
        const ents = fs.readdirSync(parent, { withFileTypes: true });
        const osDirs = ents.filter((e) => e.isDirectory() && OS_DIRS.has(e.name)).map((e) => e.name);
        if (osDirs.length && !osDirs.includes(platform)) {
          const rel = path.relative(root, parent).split(path.sep).join('/');
          throw new Error(`${rel} has no ${platform} directory (found ${osDirs.sort().join(', ')}); refusing to prune it.`);
        }
        for (const ent of ents) {
          if (!ent.isDirectory() || !OS_DIRS.has(ent.name) || ent.name === platform) continue;
          const dir = path.join(parent, ent.name);
          const bytes = dirBytes(dir);
          fs.rmSync(dir, { recursive: true, force: true });
          removed.push({ dir: path.relative(root, dir).split(path.sep).join('/'), bytes });
        }
      }
    }
  }
  return removed;
}

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function main() {
  const check = process.argv.includes('--check');
  const root = path.resolve(arg('--root', 'node_modules'));
  const platform = arg('--platform', process.platform);
  const tag = '[foreign-native]';
  if (!fs.existsSync(root)) {
    console.error(`${tag} FAIL root ${root} does not exist.`);
    process.exit(1);
  }
  if (!check) {
    let removed;
    try {
      removed = pruneForeignNative(root, platform);
    } catch (e) {
      console.error(`${tag} FAIL ${e.message}`);
      process.exit(1);
    }
    for (const r of removed) {
      console.log(`${tag} removed ${r.dir} (${(r.bytes / 1048576).toFixed(1)} MiB)`);
    }
  }
  const findings = findForeignNative(root, platform);
  if (findings.length) {
    console.error(`${tag} FAIL ${findings.length} native binar${findings.length === 1 ? 'y' : 'ies'} under ${root} built for an OS other than ${platform}:`);
    for (const f of findings) console.error(`  - ${f.file}: ${f.reason}`);
    process.exit(1);
  }
  console.log(`${tag} OK no native binaries for an OS other than ${platform} under ${root}.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
