/**
 * The ssl-enum-ciphers parser behind nmapSecurity.spec.ts (#707), checked
 * against REAL nmap 7.991 captures in src/tests/fixtures/nmap/:
 *
 *   ssl-enum-ciphers-dashboard-tls.txt  the dashboard's own TLS listener:
 *                                       grade-A suites, plus `compressors: NULL`
 *   ssl-enum-ciphers-null-cipher.txt    openssl s_server limited to NULL suites
 *   ssl-enum-ciphers-tlsv1.0.txt        openssl s_server accepting only TLSv1.0
 *
 * These run in the fast suite, so the parsing is covered in every PR even
 * though nmapSecurity.spec.ts is on the slow list and needs nmap installed.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertNoWeakCipherSuites,
  assertNoWeakProtocols,
  isWeakCipherSuite,
  parseSslEnumCiphers,
  weakCipherSuites,
  weakProtocols,
} from '../helpers/sslEnumCiphers';

const FIXTURES = path.resolve(__dirname, '..', 'fixtures', 'nmap');
const read = (name: string) => fs.readFileSync(path.join(FIXTURES, name), 'utf8');

describe('ssl-enum-ciphers parsing (#707)', () => {
  it('a clean server passes, although its output says "NULL" (compressors: NULL)', () => {
    const raw = read('ssl-enum-ciphers-dashboard-tls.txt');
    // The old check, expect(output.toLowerCase()).not.toContain('null'), fails here:
    expect(raw.toLowerCase()).toContain('null');

    const report = parseSslEnumCiphers(raw);
    expect([...report.protocols.keys()]).toEqual(['TLSv1.2', 'TLSv1.3']);
    expect(report.protocols.get('TLSv1.2')).toHaveLength(19);
    expect(report.protocols.get('TLSv1.3')).toHaveLength(3);
    // The compression method is not a cipher suite.
    expect([...report.protocols.values()].flat()).not.toContain('NULL');
    expect(weakCipherSuites(report)).toEqual([]);
    expect(() => assertNoWeakCipherSuites(report)).not.toThrow();
    expect(() => assertNoWeakProtocols(report)).not.toThrow();
  });

  it('a server offering real NULL cipher suites MUST fail', () => {
    const report = parseSslEnumCiphers(read('ssl-enum-ciphers-null-cipher.txt'));
    expect(weakCipherSuites(report)).toEqual([
      'TLSv1.2 TLS_ECDHE_RSA_WITH_NULL_SHA',
      'TLSv1.2 TLS_RSA_WITH_NULL_SHA256',
    ]);
    expect(() => assertNoWeakCipherSuites(report)).toThrow(/weak cipher suites offered: TLSv1\.2 TLS_ECDHE_RSA_WITH_NULL_SHA, TLSv1\.2 TLS_RSA_WITH_NULL_SHA256/);
  });

  it('a server accepting TLSv1.0 MUST fail, which the old "accepted" regex never could', () => {
    const raw = read('ssl-enum-ciphers-tlsv1.0.txt');
    // The old check looked for /tlsv1\.0.*accepted/; nmap never prints "accepted".
    expect(raw.toLowerCase()).not.toMatch(/tlsv1\.0.*accepted/);

    const report = parseSslEnumCiphers(raw);
    expect(weakProtocols(report)).toEqual(['TLSv1.0']);
    expect(() => assertNoWeakProtocols(report)).toThrow(/weak protocols offered: TLSv1\.0/);
  });

  it('an empty or unrecognised scan fails instead of passing as "nothing weak"', () => {
    for (const output of ['', 'PORT     STATE  SERVICE\n4781/tcp closed unknown\n']) {
      const report = parseSslEnumCiphers(output);
      expect(report.protocols.size).toBe(0);
      expect(() => assertNoWeakCipherSuites(report)).toThrow(/parsed to 0 protocol/);
      expect(() => assertNoWeakProtocols(report)).toThrow(/parsed to 0 protocol/);
    }
  });

  it('classifies suite names by segment, not by substring', () => {
    for (const weak of [
      'TLS_RSA_WITH_NULL_SHA256', 'TLS_ECDH_anon_WITH_AES_128_CBC_SHA', 'TLS_RSA_EXPORT_WITH_RC4_40_MD5',
      'TLS_RSA_WITH_RC4_128_SHA', 'TLS_RSA_WITH_DES_CBC_SHA', 'TLS_RSA_WITH_3DES_EDE_CBC_SHA',
    ]) expect(isWeakCipherSuite(weak), weak).toBe(true);
    for (const strong of [
      'TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256', 'TLS_RSA_WITH_AES_256_CCM', 'TLS_RSA_WITH_ARIA_128_GCM_SHA256',
      'TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256', 'TLS_AKE_WITH_AES_256_GCM_SHA384',
    ]) expect(isWeakCipherSuite(strong), strong).toBe(false);
  });
});
