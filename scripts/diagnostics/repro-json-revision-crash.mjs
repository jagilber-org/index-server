#!/usr/bin/env node
// Standalone JSON-backend crash reproducer for revision history (epic #668, S0).
//
// The JSON backend has no transactions: a revision capture changes two or more
// files, and each file is replaced atomically (write tmp, rename) but the set
// is not. This script runs every candidate protocol for every multi-file
// operation, stops a child process after each individual filesystem step
// (process.exit, so nothing after the step runs and no in-memory state
// survives), then runs the protocol's startup recovery TWICE in fresh
// processes and checks:
//
//   state   after recovery the tree is byte-for-byte the pre-state or the
//           post-state, never anything in between;
//   loss    no content that existed before the operation (or that the
//           operation committed) is gone;
//   idem    the second recovery run changes nothing.
//
// Usage:
//   node scripts/diagnostics/repro-json-revision-crash.mjs [--json] [--keep]
// Exit code 0 when the result matrix matches EXPECTED below: the journaled
// protocol passes everywhere and each unjournaled variant fails exactly where
// the design doc (§6) says it does. A protocol that newly passes or newly fails
// flips the exit code, so the reproducer cannot silently agree with itself.
//
// It touches only a scratch dir under os.tmpdir(); it loads no server module.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const CRASH_EXIT = 99;

// ── fixtures ────────────────────────────────────────────────────────────────
// Layout under a root, bound to the catalog dir as design §6.1 specifies:
// instructions/<id>.json (current), instructions/.archive/<id>.json (lifecycle
// archive), instructions/.revisions/<id>/<rev>.json (history) and
// instructions/.revisions/_journal/<opId>.json (intent). Records carry
// contentRevision. The CAS lock is out of scope here: this reproducer is
// single-process by design; the cross-process recovery-vs-writer case is S4's
// (design §6.2, B7).
const rec = (id, rev, body) => ({ id, contentRevision: rev, body });
const J = o => JSON.stringify(o, null, 2) + '\n';
const P = {
  cur: id => `instructions/${id}.json`,
  arc: id => `instructions/.archive/${id}.json`,
  rev: (id, n) => `instructions/.revisions/${id}/${String(n).padStart(10, '0')}.json`,
  revDir: id => `instructions/.revisions/${id}`,
  intent: op => `instructions/.revisions/_journal/${op}.json`,
};

// Each operation: a pre-state (files), and the primitive steps of each
// protocol. A step is one filesystem syscall; an atomic replace is two steps
// (write <p>.tmp, rename to <p>) so a crash can land between them.
const write = (p, content) => [{ k: 'write', p: p + '.tmp', content }, { k: 'rename', from: p + '.tmp', to: p }];
const unlink = p => [{ k: 'unlink', p }];
const rmdir = p => [{ k: 'rmdir', p }];

const OPS = {
  // Content mutation of an active entry: x is at revision 3 (history 1, 2) and
  // becomes revision 4. The pre-image of 3 must be captured.
  update: (() => {
    const id = 'x', old = rec(id, 3, 'old body'), neu = rec(id, 4, 'new body');
    const pre = { [P.cur(id)]: J(old), [P.rev(id, 1)]: J(rec(id, 1, 'v1')), [P.rev(id, 2)]: J(rec(id, 2, 'v2')) };
    const intent = { op: 'update', opId: 'op1', id, from: 3, to: 4, oldHash: h(J(old)), newHash: h(J(neu)), snapshot: P.rev(id, 3), current: P.cur(id) };
    const snap = write(P.rev(id, 3), J(old)), cur = write(P.cur(id), J(neu));
    return {
      pre, preBodies: ['old body'],
      protocols: {
        'current-first (no journal)': [...cur, ...snap],
        'snapshot-first (no journal)': [...snap, ...cur],
        journaled: [...write(P.intent('op1'), J(intent)), ...snap, ...cur, ...unlink(P.intent('op1'))],
      },
    };
  })(),
  // Restore-with-overwrite: archived A (rev 2) displaces active B (rev 5).
  // B's pre-image becomes revision 5, A's payload becomes current revision 6,
  // the archive copy goes away. Three files change.
  restoreOverwrite: (() => {
    const id = 'y', A = rec(id, 2, 'archived A'), B = rec(id, 5, 'active B'), A6 = rec(id, 6, 'archived A');
    const pre = { [P.cur(id)]: J(B), [P.arc(id)]: J(A), [P.rev(id, 1)]: J(rec(id, 1, 'A v1')), [P.rev(id, 3)]: J(rec(id, 3, 'B v3')), [P.rev(id, 4)]: J(rec(id, 4, 'B v4')) };
    const intent = { op: 'restoreOverwrite', opId: 'op2', id, from: 5, to: 6, oldHash: h(J(B)), newHash: h(J(A6)), snapshot: P.rev(id, 5), current: P.cur(id), archive: P.arc(id) };
    const body = [...write(P.rev(id, 5), J(B)), ...write(P.cur(id), J(A6)), ...unlink(P.arc(id))];
    return {
      pre, preBodies: ['archived A', 'active B'],
      protocols: {
        'ordered (no journal)': body,
        journaled: [...write(P.intent('op2'), J(intent)), ...body, ...unlink(P.intent('op2'))],
      },
    };
  })(),
  // Irreversible purge of an archived entry and its whole history.
  purge: (() => {
    const id = 'z';
    const pre = { [P.arc(id)]: J(rec(id, 3, 'archived z')), [P.rev(id, 1)]: J(rec(id, 1, 'z1')), [P.rev(id, 2)]: J(rec(id, 2, 'z2')) };
    const intent = { op: 'purge', opId: 'op3', id, archive: P.arc(id), revDir: P.revDir(id) };
    const body = [...unlink(P.arc(id)), ...unlink(P.rev(id, 1)), ...unlink(P.rev(id, 2)), ...rmdir(P.revDir(id))];
    return {
      pre, preBodies: [], // the purge is meant to delete them
      protocols: {
        'ordered (no journal)': body,
        journaled: [...write(P.intent('op3'), J(intent)), ...body, ...unlink(P.intent('op3'))],
      },
    };
  })(),
};

function h(s) { return crypto.createHash('sha256').update(s).digest('hex'); }

// ── filesystem helpers ──────────────────────────────────────────────────────
function materialize(root, files) {
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(path.join(root, 'instructions', '.archive'), { recursive: true });
  fs.mkdirSync(path.join(root, 'instructions', '.revisions', '_journal'), { recursive: true });
  for (const [p, c] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); fs.writeFileSync(path.join(root, p), c); }
}
function listFiles(root) {
  const out = [];
  const walk = d => { for (const n of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, n.name); if (n.isDirectory()) walk(f); else out.push(path.relative(root, f).split(path.sep).join('/')); } };
  walk(root);
  return out.sort();
}
/** Digest of every file path + content (empty dirs ignored, as the loader ignores them). */
function digest(root) { return h(listFiles(root).map(p => p + '\0' + fs.readFileSync(path.join(root, p), 'utf8')).join('\0')); }
function runStep(root, s) {
  const a = p => path.join(root, p);
  if (s.k === 'write') { fs.mkdirSync(path.dirname(a(s.p)), { recursive: true }); fs.writeFileSync(a(s.p), s.content); }
  else if (s.k === 'rename') fs.renameSync(a(s.from), a(s.to));
  else if (s.k === 'unlink') { if (fs.existsSync(a(s.p))) fs.unlinkSync(a(s.p)); }
  else if (s.k === 'rmdir') { if (fs.existsSync(a(s.p))) fs.rmdirSync(a(s.p)); }
}

// ── recovery ────────────────────────────────────────────────────────────────
// What a protocol can do at startup with only what is on disk.
function sweepTmp(root) { for (const p of listFiles(root)) if (p.endsWith('.tmp')) fs.unlinkSync(path.join(root, p)); }
const read = (root, p) => (fs.existsSync(path.join(root, p)) ? fs.readFileSync(path.join(root, p), 'utf8') : null);

/** Unjournaled: only per-entry evidence. A snapshot whose revision is >= the
 *  current revision and whose content equals current is a capture whose
 *  current-write never happened: drop it. Nothing else is decidable. */
function recoverUnjournaled(root) {
  sweepTmp(root);
  const curDir = path.join(root, 'instructions');
  for (const f of fs.readdirSync(curDir)) {
    if (!f.endsWith('.json')) continue;
    const cur = JSON.parse(fs.readFileSync(path.join(curDir, f), 'utf8'));
    const rd = path.join(root, P.revDir(cur.id));
    if (!fs.existsSync(rd)) continue;
    for (const r of fs.readdirSync(rd)) {
      const snap = JSON.parse(fs.readFileSync(path.join(rd, r), 'utf8'));
      if (snap.contentRevision >= cur.contentRevision && J(snap) === J(cur)) fs.unlinkSync(path.join(rd, r));
    }
  }
}

/** Journaled: each intent names its op, files, and the before/after hashes of
 *  current, so recovery rolls back (current still old) or forward (current
 *  new, or op is irreversible). The intent is deleted last, so a crash during
 *  recovery reruns the same decision. */
function recoverJournaled(root) {
  sweepTmp(root);
  const jd = path.join(root, 'instructions', '.revisions', '_journal');
  for (const f of fs.existsSync(jd) ? fs.readdirSync(jd).sort() : []) {
    const it = JSON.parse(fs.readFileSync(path.join(jd, f), 'utf8'));
    if (it.op === 'purge') {
      runStep(root, { k: 'unlink', p: it.archive });
      const rd = path.join(root, it.revDir);
      if (fs.existsSync(rd)) { for (const r of fs.readdirSync(rd)) fs.unlinkSync(path.join(rd, r)); fs.rmdirSync(rd); }
    } else {
      const cur = read(root, it.current);
      const curHash = cur === null ? null : h(cur);
      if (curHash === it.newHash) {
        if (read(root, it.snapshot) === null) throw new Error(`integrity: ${it.opId} committed but pre-image ${it.snapshot} missing`);
        if (it.archive) runStep(root, { k: 'unlink', p: it.archive });
      } else if (curHash === it.oldHash) {
        runStep(root, { k: 'unlink', p: it.snapshot });
      } else {
        throw new Error(`integrity: ${it.opId} current matches neither side (quarantine intent)`);
      }
    }
    fs.unlinkSync(path.join(jd, f));
  }
}

// ── child entry points ──────────────────────────────────────────────────────
if (process.argv[2] === '--child-run') {
  const [, , , root, op, proto, k] = process.argv;
  const steps = OPS[op].protocols[proto];
  for (let i = 0; i < Number(k); i++) runStep(root, steps[i]);
  if (Number(k) < steps.length) process.exit(CRASH_EXIT); // the crash: no further step, no cleanup
  process.exit(0);
}
if (process.argv[2] === '--child-recover') {
  const [, , , root, proto] = process.argv;
  try { (proto === 'journaled' ? recoverJournaled : recoverUnjournaled)(root); process.exit(0); }
  catch (e) { process.stderr.write(String(e.message)); process.exit(3); }
}

// ── driver ──────────────────────────────────────────────────────────────────
// Expected failing crash points (k = steps completed before the crash) per
// op/protocol. Anything else must pass. Rationale is in the doc, §6.
const EXPECTED = {
  'update/current-first (no journal)': { fail: [2, 3], loss: [2, 3] },
  'update/snapshot-first (no journal)': { fail: [], loss: [] },
  'update/journaled': { fail: [], loss: [] },
  'restoreOverwrite/ordered (no journal)': { fail: [4], loss: [] },
  'restoreOverwrite/journaled': { fail: [], loss: [] },
  'purge/ordered (no journal)': { fail: [1, 2], loss: [] },
  'purge/journaled': { fail: [], loss: [] },
};

const json = process.argv.includes('--json');
const keep = process.argv.includes('--keep');
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'repro-json-revision-crash-'));
const results = [];
let mismatch = 0;
try {
  for (const [opName, op] of Object.entries(OPS)) {
    for (const [proto, steps] of Object.entries(op.protocols)) {
      const root = path.join(SCRATCH, `${opName}-${proto.replace(/\W+/g, '_')}`);
      materialize(root, op.pre); const preD = digest(root);
      for (const s of steps) runStep(root, s); const postD = digest(root);
      const row = { op: opName, protocol: proto, steps: steps.length, points: [] };
      for (let k = 0; k <= steps.length; k++) {
        materialize(root, op.pre);
        const run = spawnSync(process.execPath, [SELF, '--child-run', root, opName, proto, String(k)]);
        const crashed = run.status === CRASH_EXIT;
        const r1 = spawnSync(process.execPath, [SELF, '--child-recover', root, proto]);
        const d1 = digest(root);
        const r2 = spawnSync(process.execPath, [SELF, '--child-recover', root, proto]);
        const d2 = digest(root);
        const files = listFiles(root);
        const contents = files.map(p => fs.readFileSync(path.join(root, p), 'utf8'));
        // A body that existed before the operation must survive somewhere
        // (current, archive or snapshot). The new value is covered by the
        // state check: 'post' is the only state that contains it.
        const bodies = new Set(contents.map(x => { try { return JSON.parse(x).body; } catch { return undefined; } }));
        const lost = op.preBodies.filter(b => !bodies.has(b));
        const state = d1 === preD ? 'pre' : d1 === postD ? 'post' : 'other';
        const ok = state !== 'other' && d1 === d2 && r1.status === 0 && r2.status === 0 && lost.length === 0;
        row.points.push({ k, crashed, step: k < steps.length ? `${steps[k].k} ${steps[k].p || steps[k].to}` : '(none: completed)', state, idempotent: d1 === d2, recoverExit: r1.status, recoverExit2: r2.status, recoverErr: r1.stderr.toString().trim() || undefined, lost, ok });
      }
      const fail = row.points.filter(p => !p.ok).map(p => p.k);
      const loss = row.points.filter(p => p.lost.length).map(p => p.k);
      const exp = EXPECTED[`${opName}/${proto}`];
      row.fail = fail; row.loss = loss; row.matchesExpected = JSON.stringify(fail) === JSON.stringify(exp.fail) && JSON.stringify(loss) === JSON.stringify(exp.loss);
      if (!row.matchesExpected) mismatch++;
      results.push(row);
    }
  }
} finally {
  if (!keep) fs.rmSync(SCRATCH, { recursive: true, force: true });
}

if (json) console.log(JSON.stringify(results, null, 2));
else {
  console.log(`node ${process.version} ${os.platform()} ${os.release()}; crash = child process.exit after k completed steps; recovery run twice in fresh processes`);
  for (const r of results) {
    const verdict = r.fail.length ? `FAIL at k=${r.fail.join(',')}` : 'PASS every crash point';
    console.log(`\n${r.op} / ${r.protocol}: ${r.steps} steps, ${r.steps + 1} crash points -> ${verdict}${r.loss.length ? `; content LOST at k=${r.loss.join(',')}` : ''}${r.matchesExpected ? '' : '   <-- DIFFERS FROM EXPECTED'}`);
    for (const p of r.points) {
      if (p.ok && r.fail.length === 0) continue; // passing protocols: summary line is enough
      console.log(`  k=${String(p.k).padStart(2)} next-step ${p.step.padEnd(52)} -> ${p.state.padEnd(5)} idem=${p.idempotent} ${p.lost.length ? 'LOST ' + p.lost.join('|') : ''}${p.recoverErr ? ' recover: ' + p.recoverErr : ''}${p.ok ? '' : '  FAIL'}`);
    }
  }
  console.log(`\n${mismatch === 0 ? 'OK' : 'MISMATCH'}: ${results.length - mismatch}/${results.length} protocol rows match the expected matrix`);
}
process.exit(mismatch === 0 ? 0 : 1);
