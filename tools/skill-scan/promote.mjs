#!/usr/bin/env node
// Moves a scanned and reviewed folder from quarantine into its install target (a skills or agents folder). It is the
// only sanctioned way in: the install gate denies `npx skills add`, a clone or a copy straight into those folders.
//
// Usage: node promote.mjs <quarantine folder> <target folder> [--accept-warn <reason that quotes the owner>]
// Exit: 0 promoted, 3 refused or failed (a reason on stderr; the target is then exactly as it was).
//
// The folder is hashed again here and must match a receipt that has a validator review and an inventory entry with the
// decision install, so content swapped after the review has no receipt and is refused. The copy goes to a hidden staging
// folder next to the target (same volume), is hashed once more, and only then renamed into place: a failure or a kill at
// any point before the rename leaves the target untouched. A WARN receipt needs --accept-warn with the owner's words in
// double quotes; CRITICAL is never promoted. An existing target is never replaced: move the old one to a backup first.
// Environment, for tests only: KAIZEN_PROMOTE_FAIL_AFTER=<n> makes the copy fail after n entries.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { folderDigest, receiptFile } from './skill-scan.mjs';

const USAGE = 'usage: node promote.mjs <quarantine folder> <target folder> [--accept-warn <reason that quotes the owner>]';
export const ownerQuote = (reason) => /["“][^"”]{3,}["”]/.test(reason);

class Fail extends Error {}

// The receipt of this exact content, or null when it is missing, unreadable or not for this digest.
export function loadReceipt(digest) {
  try {
    const receipt = JSON.parse(fs.readFileSync(receiptFile(digest), 'utf8'));
    return receipt?.digest === digest && ['PASS', 'WARN', 'CRITICAL'].includes(receipt.status) ? receipt : null;
  } catch {
    return null;
  }
}

// What keeps a receipt from allowing an install, as { rule, reason }, or null when nothing does. The install gate shares it.
export function receiptProblem(receipt) {
  if (receipt.status === 'CRITICAL') return { rule: 'install-critical', reason: 'The scan found a CRITICAL finding; it is never installed.' };
  if (receipt.inventory?.decision !== 'install') return { rule: 'install-no-inventory', reason: 'No inventory step with the decision install is recorded for this content.' };
  if (!Array.isArray(receipt.reviews) || !receipt.reviews.some((r) => r.reviewer === 'validator')) return { rule: 'install-no-review', reason: 'No validator review is recorded for this content.' };
  if (receipt.status === 'WARN') return { rule: 'install-warn', reason: 'The scan found warnings; the owner must accept them.' };
  return null;
}

// copy is replaceable for tests.
export function promote(from, to, { acceptWarn, copy = fs.cpSync } = {}) {
  const src = path.resolve(from);
  const dest = path.resolve(to);
  if (!fs.statSync(src, { throwIfNoEntry: false })?.isDirectory()) throw new Fail(`${src} is not a folder`);
  if (fs.lstatSync(dest, { throwIfNoEntry: false })) throw new Fail(`${dest} already exists and is never replaced; move it to a backup first`);

  const digest = folderDigest(src);
  const receipt = loadReceipt(digest);
  if (!receipt) throw new Fail('no scan receipt for this content (it was never scanned, or it changed after the scan or the review); scan and review it again');
  let problem = receiptProblem(receipt);
  if (problem?.rule === 'install-warn' && acceptWarn !== undefined) {
    if (!ownerQuote(acceptWarn)) throw new Fail('--accept-warn must quote the owner in double quotes');
    problem = null;
  }
  if (problem) throw new Fail(problem.reason);

  const stage = path.join(path.dirname(dest), `.${path.basename(dest)}.promote-${process.pid}`);
  const failAfter = Number(process.env.KAIZEN_PROMOTE_FAIL_AFTER);
  let copied = 0;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    copy(src, stage, {
      recursive: true,
      // Without this Node rewrites a relative link as an absolute path, which changes the digest of reviewed content.
      verbatimSymlinks: true,
      filter: (entry) => {
        if (path.basename(entry) === '.git') return false; // left out of the digest too
        if (failAfter > 0 && ++copied > failAfter) throw new Error('forced failure (tests only)');
        return true;
      },
    });
    if (folderDigest(stage) !== digest) throw new Fail('the copy does not match the reviewed content (the source changed while copying)');
    fs.renameSync(stage, dest);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true }); // nothing to remove once the rename went through
  }
  return digest;
}

export function main(argv) {
  const pos = [];
  let acceptWarn;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--accept-warn') { acceptWarn = argv[++i]; if (acceptWarn === undefined) throw new Fail(USAGE); } else pos.push(argv[i]);
  }
  if (pos.length !== 2) throw new Fail(USAGE);
  console.log(`promoted ${promote(pos[0], pos[1], { acceptWarn })} to ${path.resolve(pos[1])}`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(`promote: ${e.message}`);
    process.exitCode = 3;
  }
}
