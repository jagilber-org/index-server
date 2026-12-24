import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';

const root = process.cwd();

function readRepoFile(...segments: string[]): string {
  return fs.readFileSync(path.join(root, ...segments), 'utf8');
}

describe('--init-cert OpenSSL guidance', () => {
  it('documents Windows OpenSSL prerequisites across docs, README, help, and errors', () => {
    const certDocs = readRepoFile('docs', 'cert_init.md');
    const readme = readRepoFile('README.md');
    // The --help text moved to earlyCli.ts so --help exits before anything loads (#867).
    const server = readRepoFile('src', 'server', 'earlyCli.ts');
    const certInit = readRepoFile('src', 'server', 'certInit.ts');

    expect(certDocs).toContain('## Prerequisites');
    expect(certDocs).toContain('C:\\Program Files\\Git\\usr\\bin\\openssl.exe');
    expect(certDocs).toContain('brew install openssl@3');
    expect(certDocs).toContain('apt install openssl');
    expect(certDocs).toContain('dnf install openssl');

    // The README's --init-cert passage was rewritten for 1.50.0 (#867). It must
    // still tell the reader the three things the old "**Prerequisite:**"
    // sentence did: openssl must be on PATH, where Windows users get it, and
    // where the full setup lives.
    expect(readme).toMatch(/--init-cert[\s\S]{0,400}needs `openssl` on `PATH`/);
    expect(readme).toMatch(/needs `openssl` on `PATH`; on Windows, Git for Windows\s+ships one/);
    expect(readme).toContain('[`docs/cert_init.md`](docs/cert_init.md)');

    expect(server).toContain('Requires openssl on PATH (Windows: C:\\\\Program Files\\\\Git\\\\usr\\\\bin).');
    expect(server).toContain('See docs/cert_init.md for setup.');

    expect(certInit).toContain('C:\\\\Program Files\\\\Git\\\\usr\\\\bin\\\\openssl.exe');
    expect(certInit).toContain('See docs/cert_init.md for setup guidance.');
  });
});
