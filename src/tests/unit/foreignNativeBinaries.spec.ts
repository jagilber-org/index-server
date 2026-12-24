/**
 * Foreign-OS native binaries in the container image — issue #745.
 *
 * onnxruntime-node installs every platform's native libraries, including the
 * proprietary, Windows-only `DirectML.dll`, and the Dockerfile copies
 * node_modules whole, so a Linux image redistributed it (F1 in
 * specs/internal/licensing_ml_dependencies.md). `scripts/build/prune-foreign-native-binaries.mjs`
 * removes the foreign-OS directories in the build stage and fails the build if
 * any PE or Mach-O image is left; docker-build.yml re-checks the final layer.
 *
 * The rows build a node_modules tree from real file headers, so each is
 * falsified by the tree it starts from: the check is red before the prune and
 * green after, and red again for a foreign binary no prune rule names.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'build', 'prune-foreign-native-binaries.mjs');

interface Finding { file: string; format: string; reason: string }
interface PruneModule {
  classifyHeader(head: Buffer, readAt?: (offset: number, n: number) => Buffer): string | null;
  findForeignNative(root: string, platform?: string): Finding[];
  pruneForeignNative(root: string, platform?: string): Array<{ dir: string; bytes: number }>;
}

let mod: PruneModule;
beforeAll(async () => {
  // .mjs module: dynamic import avoids TS resolution of the extension.
  mod = (await import(pathToFileURL(SCRIPT).href)) as PruneModule;
});

/** Minimal PE: DOS header whose e_lfanew points at `PE\0\0`. */
function pe(peOffset = 0x80): Buffer {
  const b = Buffer.alloc(Math.max(peOffset + 8, 0x100));
  b.write('MZ', 0, 'latin1');
  b.writeUInt32LE(peOffset, 0x3c);
  b.write('PE\0\0', peOffset, 'latin1');
  return b;
}
const MACHO_64 = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x07, 0x00, 0x00, 0x01, 0, 0, 0, 0]);
const MACHO_FAT = Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 2, 0, 0, 0, 0]);
const JAVA_CLASS = Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 52, 0, 0, 0, 0]);
const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, 0, 0, 0, 0]);

const ORT = 'onnxruntime-node/bin/napi-v3';
/** onnxruntime-node 1.21.0's layout, measured in the main-branch image (#745). */
const ORT_FILES: Record<string, Buffer> = {
  [`${ORT}/win32/x64/DirectML.dll`]: pe(),
  [`${ORT}/win32/x64/onnxruntime.dll`]: pe(),
  [`${ORT}/win32/x64/onnxruntime_binding.node`]: pe(),
  [`${ORT}/win32/arm64/DirectML.dll`]: pe(),
  [`${ORT}/darwin/arm64/libonnxruntime.1.21.0.dylib`]: MACHO_64,
  [`${ORT}/darwin/x64/onnxruntime_binding.node`]: MACHO_64,
  [`${ORT}/linux/x64/libonnxruntime.so.1`]: ELF,
  [`${ORT}/linux/x64/onnxruntime_binding.node`]: ELF,
  [`${ORT}/linux/arm64/onnxruntime_binding.node`]: ELF,
  'onnxruntime-node/package.json': Buffer.from('{"name":"onnxruntime-node"}'),
  'onnxruntime-node/dist/binding.js': Buffer.from('require(`../bin/napi-v3/${process.platform}/${process.arch}/onnxruntime_binding.node`);'),
  'sqlite-vec-linux-x64/vec0.so': ELF,
  'onnxruntime-web/dist/ort-wasm-simd-threaded.wasm': Buffer.from([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0]),
  'some-pkg/README.md': Buffer.from('MZ is not a PE without its signature\n'),
};

let root: string;
function write(files: Record<string, Buffer>): void {
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
}
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'foreign-native-'));
  write(ORT_FILES);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('classifyHeader', () => {
  it('recognises PE, Mach-O (thin and universal) and ELF by header', () => {
    expect(mod.classifyHeader(pe())).toBe('pe');
    expect(mod.classifyHeader(MACHO_64)).toBe('macho');
    expect(mod.classifyHeader(MACHO_FAT)).toBe('macho');
    expect(mod.classifyHeader(ELF)).toBe('elf');
  });

  it('follows e_lfanew past the first read for the PE signature', () => {
    const big = pe(0x2000);
    const head = big.subarray(0, 1024);
    expect(mod.classifyHeader(head)).toBeNull();
    expect(mod.classifyHeader(head, (o, n) => big.subarray(o, o + n))).toBe('pe');
  });

  it('does not take a Java class file, a bare MZ or text for a binary', () => {
    expect(mod.classifyHeader(JAVA_CLASS)).toBeNull();
    const mzOnly = pe();
    mzOnly.write('XX\0\0', 0x80, 'latin1');
    expect(mod.classifyHeader(mzOnly)).toBeNull();
    expect(mod.classifyHeader(Buffer.from('MZ is not a PE without its signature\n'))).toBeNull();
  });
});

describe('findForeignNative on a linux target', () => {
  it('is red on the unpruned onnxruntime-node tree and names DirectML.dll', () => {
    const files = mod.findForeignNative(root, 'linux').map((f) => f.file);
    expect(files).toEqual([
      `${ORT}/darwin/arm64/libonnxruntime.1.21.0.dylib`,
      `${ORT}/darwin/x64/onnxruntime_binding.node`,
      `${ORT}/win32/arm64/DirectML.dll`,
      `${ORT}/win32/x64/DirectML.dll`,
      `${ORT}/win32/x64/onnxruntime.dll`,
      `${ORT}/win32/x64/onnxruntime_binding.node`,
    ]);
  });

  it('finds a foreign binary by its header when no prune rule names it and its name hides it', () => {
    mod.pruneForeignNative(root, 'linux');
    write({ 'other-pkg/prebuilds/blob.bin': pe() });
    expect(mod.findForeignNative(root, 'linux')).toEqual([
      { file: 'other-pkg/prebuilds/blob.bin', format: 'pe', reason: 'pe image (win32)' },
    ]);
  });

  it('finds a .dll or .dylib by name when its header is unrecognised', () => {
    mod.pruneForeignNative(root, 'linux');
    write({ 'x/DirectML.dll': Buffer.from('truncated'), 'x/lib.dylib': Buffer.alloc(0) });
    expect(mod.findForeignNative(root, 'linux').map((f) => f.file)).toEqual(['x/DirectML.dll', 'x/lib.dylib']);
  });

  it('treats ELF as foreign on a win32 target', () => {
    const formats = new Set(mod.findForeignNative(root, 'win32').map((f) => f.format));
    expect(formats).toEqual(new Set(['elf', 'macho']));
  });
});

describe('pruneForeignNative', () => {
  it('removes win32 and darwin, keeps the binding onnxruntime-node loads on linux, and the check goes green', () => {
    const removed = mod.pruneForeignNative(root, 'linux').map((r) => r.dir).sort();
    expect(removed).toEqual([`${ORT}/darwin`, `${ORT}/win32`]);
    expect(fs.existsSync(path.join(root, ORT, 'linux/x64/onnxruntime_binding.node'))).toBe(true);
    expect(fs.existsSync(path.join(root, ORT, 'linux/arm64/onnxruntime_binding.node'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'onnxruntime-node/dist/binding.js'))).toBe(true);
    expect(mod.findForeignNative(root, 'linux')).toEqual([]);
  });

  it('prunes a nested copy of onnxruntime-node too', () => {
    fs.cpSync(path.join(root, 'onnxruntime-node'), path.join(root, '@huggingface/transformers/node_modules/onnxruntime-node'), { recursive: true });
    mod.pruneForeignNative(root, 'linux');
    expect(mod.findForeignNative(root, 'linux')).toEqual([]);
  });

  it('keeps a sibling of the OS directories whose name is not an OS', () => {
    write({ [`${ORT}/include/onnxruntime_c_api.h`]: Buffer.from('/* header */\n') });
    mod.pruneForeignNative(root, 'linux');
    expect(fs.existsSync(path.join(root, ORT, 'include/onnxruntime_c_api.h'))).toBe(true);
  });

  it('keeps the target directory whatever the target is, not only linux', () => {
    const removed = mod.pruneForeignNative(root, 'win32').map((r) => r.dir).sort();
    expect(removed).toEqual([`${ORT}/darwin`, `${ORT}/linux`]);
    expect(fs.existsSync(path.join(root, ORT, 'win32/x64/DirectML.dll'))).toBe(true);
  });

  it('refuses, removing nothing, when no OS directory matches the target', () => {
    expect(() => mod.pruneForeignNative(root, 'linuxx')).toThrow(`${ORT} has no linuxx directory`);
    for (const dir of ['linux', 'win32', 'darwin']) expect(fs.existsSync(path.join(root, ORT, dir))).toBe(true);
  });

  it('does not follow a symlinked package directory out of the package', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'foreign-native-outside-'));
    try {
      fs.mkdirSync(path.join(outside, 'napi-v3', 'win32'), { recursive: true });
      fs.mkdirSync(path.join(outside, 'napi-v3', 'linux'), { recursive: true });
      fs.rmSync(path.join(root, 'onnxruntime-node/bin'), { recursive: true });
      // 'junction' needs no privilege on Windows; other platforms ignore the type.
      fs.symlinkSync(outside, path.join(root, 'onnxruntime-node/bin'), 'junction');
      expect(mod.pruneForeignNative(root, 'linux')).toEqual([]);
      expect(fs.existsSync(path.join(outside, 'napi-v3', 'win32'))).toBe(true);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('is a no-op when onnxruntime-node is not installed (#688)', () => {
    fs.rmSync(path.join(root, 'onnxruntime-node'), { recursive: true });
    expect(mod.pruneForeignNative(root, 'linux')).toEqual([]);
    expect(mod.findForeignNative(root, 'linux')).toEqual([]);
  });
});

describe('CLI', () => {
  const run = (...args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args, '--root', root, '--platform', 'linux'], { encoding: 'utf8' });

  it('--check exits 1 and names DirectML.dll without modifying the tree', () => {
    const r = run('--check');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`${ORT}/win32/x64/DirectML.dll: pe image (win32)`);
    expect(fs.existsSync(path.join(root, ORT, 'win32/x64/DirectML.dll'))).toBe(true);
  });

  it('the default form prunes, then passes its own check', () => {
    const r = run();
    expect(r.stdout).toContain(`removed ${ORT}/win32`);
    expect(r.stdout).toContain('[foreign-native] OK');
    expect(r.status).toBe(0);
    expect(run('--check').status).toBe(0);
  });

  it('exits 1 when --root does not exist, so a wrong path cannot pass', () => {
    const missing = path.join(root, 'no-such-dir');
    const r = spawnSync(process.execPath, [SCRIPT, '--check', '--root', missing, '--platform', 'linux'], { encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`FAIL root ${missing} does not exist.`);
  });

  it('exits 1 and leaves the tree alone when --platform names no OS directory', () => {
    const r = spawnSync(process.execPath, [SCRIPT, '--root', root, '--platform', 'linuxx'], { encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`[foreign-native] FAIL ${ORT} has no linuxx directory`);
    expect(fs.existsSync(path.join(root, ORT, 'linux/x64/onnxruntime_binding.node'))).toBe(true);
  });
});

describe('image wiring', () => {
  const read = (rel: string) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

  it('the Dockerfile build stage prunes after npm prune and before the runtime stage copies node_modules', () => {
    const df = read('Dockerfile');
    const build = df.slice(0, df.indexOf('AS runtime'));
    expect(build).toContain('COPY scripts/build/prune-foreign-native-binaries.mjs ./scripts/build/');
    const npmPrune = build.indexOf('npm prune --omit=dev');
    const prune = build.indexOf('node scripts/build/prune-foreign-native-binaries.mjs');
    expect(npmPrune).toBeGreaterThan(-1);
    expect(prune).toBeGreaterThan(npmPrune);
    // The prune form, not --check: --check would leave the binaries in place.
    expect(build.slice(prune).split('\n')[0]).not.toContain('--check');
    expect(df.slice(df.indexOf('AS runtime'))).toContain('COPY --from=build /app/node_modules ./node_modules');
  });

  it('.dockerignore lets the script into the build context', () => {
    const lines = read('.dockerignore').split(/\r?\n/);
    expect(lines.indexOf('!scripts/build/prune-foreign-native-binaries.mjs')).toBeGreaterThan(lines.indexOf('scripts/'));
  });

  it('docker-build.yml re-checks the final layer of the built image', () => {
    const wf = read('.github/workflows/docker-build.yml');
    expect(wf).toMatch(/index-server:test \/opt\/check\/prune-foreign-native-binaries\.mjs --check --root \/app/);
    expect(wf).toMatch(/-v "\$PWD\/scripts\/build:\/opt\/check:ro"/);
  });
});
