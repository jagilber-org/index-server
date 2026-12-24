/**
 * Parser and assertions for nmap's `ssl-enum-ciphers` output (#707).
 *
 * The TLS checks in nmapSecurity.spec.ts used to search the WHOLE scan output
 * for substrings. That failed a clean server, because nmap prints the
 * compression methods as `compressors: NULL` (compression off, which is the
 * secure result), and it let a weak protocol through, because nmap never
 * prints the word "accepted" that the protocol check looked for.
 *
 * This reads the structure instead: protocol headers (`|   TLSv1.2:`), the
 * `ciphers:` section under each, and one suite name per entry line. Only
 * entries under `ciphers:` count; `compressors:` and the other sections are
 * ignored. The real captures in src/tests/fixtures/nmap/ pin the format.
 */

export interface SslEnumCiphersReport {
  /** Protocol as nmap prints it (e.g. `TLSv1.2`) → cipher suite names offered under it. */
  protocols: Map<string, string[]>;
}

const PROTOCOL_LINE = /^\|\s{3}(SSLv[23]|TLSv1(?:\.[0-3])?):\s*$/;
const SECTION_LINE = /^\|\s{5}(\S[^:]*):/;
const ENTRY_LINE = /^\|\s{7}(\S+)/;

export function parseSslEnumCiphers(output: string): SslEnumCiphersReport {
  const protocols = new Map<string, string[]>();
  let protocol: string | null = null;
  let section: string | null = null;
  for (const line of output.split(/\r?\n/)) {
    const p = PROTOCOL_LINE.exec(line);
    if (p) {
      protocol = p[1];
      section = null;
      protocols.set(protocol, []);
      continue;
    }
    const s = SECTION_LINE.exec(line);
    if (s) {
      section = s[1];
      continue;
    }
    const e = ENTRY_LINE.exec(line);
    if (e && protocol && section === 'ciphers') protocols.get(protocol)?.push(e[1]);
  }
  return { protocols };
}

/** A suite is weak when one of its `_`-separated name segments is one of these. */
const WEAK_SUITE_SEGMENT = /(?:^|_)(?:NULL|anon|EXPORT|EXPORT1024|RC4|DES|3DES|MD5)(?:_|$)/i;
const WEAK_PROTOCOLS = new Set(['SSLv2', 'SSLv3', 'TLSv1.0', 'TLSv1.1']);

export function isWeakCipherSuite(name: string): boolean {
  return WEAK_SUITE_SEGMENT.test(name);
}

/** Weak suites, each as `<protocol> <suite>`. */
export function weakCipherSuites(report: SslEnumCiphersReport): string[] {
  const out: string[] = [];
  for (const [protocol, suites] of report.protocols) {
    for (const suite of suites) if (isWeakCipherSuite(suite)) out.push(`${protocol} ${suite}`);
  }
  return out;
}

export function weakProtocols(report: SslEnumCiphersReport): string[] {
  return [...report.protocols.keys()].filter(p => WEAK_PROTOCOLS.has(p));
}

/** An empty parse means the scan or the format changed; it must not pass as "no weak ciphers". */
function requireParsed(report: SslEnumCiphersReport): void {
  const suites = [...report.protocols.values()].reduce((n, s) => n + s.length, 0);
  if (report.protocols.size === 0 || suites === 0) {
    throw new Error(`ssl-enum-ciphers output parsed to ${report.protocols.size} protocol(s) and ${suites} suite(s); the scan failed or nmap's format changed`);
  }
}

export function assertNoWeakCipherSuites(report: SslEnumCiphersReport): void {
  requireParsed(report);
  const weak = weakCipherSuites(report);
  if (weak.length) throw new Error(`weak cipher suites offered: ${weak.join(', ')}`);
}

export function assertNoWeakProtocols(report: SslEnumCiphersReport): void {
  requireParsed(report);
  const weak = weakProtocols(report);
  if (weak.length) throw new Error(`weak protocols offered: ${weak.join(', ')}`);
}
