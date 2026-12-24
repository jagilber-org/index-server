/**
 * First import of the server entry point. Stops with one clear sentence when
 * the runtime has no node:sqlite, before any module that imports it statically
 * (activity DB, usage store, catalog store) can crash the process with a bare
 * ERR_UNKNOWN_BUILTIN_MODULE stack. That happens on either storage backend, so
 * there is no JSON fallback to offer: the activity DB needs node:sqlite too.
 * Every Node version in package.json `engines` ships it unflagged; npm does not
 * enforce `engines` by default, and `--no-experimental-sqlite` turns it off.
 */
import fs from 'fs';
import path from 'path';

function supportedRange(): string {
  for (const p of [path.join(__dirname, '..', '..', 'package.json'), path.join(__dirname, '..', 'package.json')]) {
    try {
      const engines = (JSON.parse(fs.readFileSync(p, 'utf8')) as { name?: string; engines?: { node?: string } });
      if (engines.engines?.node) return engines.engines.node;
    } catch { /* try the next layout */ }
  }
  return 'the range in package.json "engines"';
}

try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('node:sqlite');
} catch (err) {
  const why = err instanceof Error ? err.message : String(err);
  process.stderr.write(
    `index-server needs node:sqlite, which this runtime does not provide (Node ${process.versions.node}: ${why}). ` +
    `Run it on Node ${supportedRange()}, and do not pass --no-experimental-sqlite.\n`,
  );
  process.exit(1);
}

export {};
