#!/usr/bin/env node
/**
 * normalize-instructions.js
 * Idempotent normalization pass for instruction JSON files.
 * - Ensures semantic version string (defaults to 1.0.0 if missing/invalid)
 * - Recomputes SHA256 body hash and updates sourceHash when body changed or mismatch
 * - Normalizes priorityTier casing (P1..P4)
 * - Adds createdAt/updatedAt if absent (ISO UTC now) but does NOT mutate existing timestamps
 * - Leaves governance fields untouched if present
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = process.cwd();
const DIRS = ['instructions','devinstructions']
  .map(d => path.join(ROOT, d))
  .filter(d => fs.existsSync(d));

function sha256(s){return crypto.createHash('sha256').update(s,'utf8').digest('hex');}

// ── Canonical body hashing ────────────────────────────────────────────────
// MUST MIRROR src/services/canonical.ts. This script is plain CJS and cannot
// import the TypeScript module, so the rules are duplicated here and pinned by
// src/tests/unit/normalizeScriptCanonicalParity.spec.ts -- if the two ever
// diverge, that test fails.
//
// #642/#643: this script previously wrote a RAW, untrimmed sha256 of the body.
// Since index_add and integrity_verify both use the canonical hash, running it
// would mark the entire catalog as drifted -- it would have silently undone the
// canonicalization fix. Prefer the `index_normalize` tool, which does strictly
// more (covers both dirs, the in-memory store, and supports dryRun).
function canonicalizeBody(body){
  if (typeof body !== 'string') body = String(body || '');
  const text = body.replace(/\r\n?|\u2028|\u2029/g, '\n');
  const lines = text.split('\n').map(l => l.replace(/[ \t]+$/, ''));
  while (lines.length && lines[0].trim() === '') lines.shift();
  while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
  return lines.join('\n');
}

function hashBody(body){ return sha256(canonicalizeBody(body)); }

module.exports = { canonicalizeBody, hashBody };
function isSemver(v){return /^\d+\.\d+\.\d+$/.test(v);}
function normTier(t){
  if (!t) return t;
  const u = t.toUpperCase();
  return ['P1','P2','P3','P4'].includes(u) ? u : t;
}

// Guarded behind require.main so the hashing helpers above can be imported by
// the parity test WITHOUT this rewriting every file under instructions/.
function main(){
let changed = 0, scanned = 0, fixedHash = 0, fixedVersion = 0, fixedTier = 0, addedTimestamps = 0;

for (const dir of DIRS) {
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith('.json') || file.startsWith('_')) continue;
    const full = path.join(dir, file);
    scanned++;
    let raw = fs.readFileSync(full, 'utf8');
    let data;
    try { data = JSON.parse(raw); } catch { continue; }
    let modified = false;
    if (typeof data.body === 'string') {
      const h = hashBody(data.body);
      if (data.sourceHash !== h) { data.sourceHash = h; modified = true; fixedHash++; }
    }
    if (!isSemver(data.version)) { data.version = '1.0.0'; modified = true; fixedVersion++; }
    const tier = normTier(data.priorityTier);
    if (tier !== data.priorityTier) { data.priorityTier = tier; modified = true; fixedTier++; }
    const now = new Date().toISOString();
    if (!data.createdAt) { data.createdAt = now; modified = true; addedTimestamps++; }
    if (!data.updatedAt) { data.updatedAt = now; modified = true; addedTimestamps++; }
    if (modified) {
      fs.writeFileSync(full, JSON.stringify(data, null, 2)+"\n", 'utf8');
      changed++;
    }
  }
}

const summary = { scanned, changed, fixedHash, fixedVersion, fixedTier, addedTimestamps };
console.log(JSON.stringify({ level:'info', event:'normalize-summary', ...summary }, null, 2));
}

if (require.main === module) main();
