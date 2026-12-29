#!/usr/bin/env node
// The daily doctor and liveness jobs: each runs its check of this checkout on the home, saves the whole output as the report of
// the day, and says as its result only counts and the names of what is broken. See README.md in this folder.
//
// Usage: node tools/daily/health-jobs.mjs doctor|liveness [--home <dir>]
// The job prints `RESULT {json}` and exits 0, failed or not. 2 usage error.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renameOver, stateDir } from '../../checks/schedule.mjs';

const USAGE = 'usage: node tools/daily/health-jobs.mjs doctor|liveness [--home <dir>]';
const CHECKOUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
// The doctor lines whose BROKEN is no broken install.
const SOFT = ['liveness', 'start-context', 'schedule'];
// How one of them ends when the module of its check is not there or does not load: that is a broken install.
const NO_MODULE = /(?:is missing from the Kaizen clone|cannot be loaded)$/;
const MAX_OUTPUT = 8 * 1024 * 1024;
const KEEP = 30;

const failed = (summary) => ({ status: 'failed', summary, named: [] });
const judged = (summary, named) => ({ status: named.length ? 'found' : 'ok', summary, named });
const unreadable = (what, code) => failed(`${what} gave no readable result (${code === null ? 'no exit code' : `exit ${code}`})`);

// The matches of an expression over the lines, each one alone. Only a line feed ends a line: with the m flag an expression
// would also end one at U+2028 or U+2029, and read what follows as a line of its own.
const matched = (text, pattern) => text.split(/\r?\n/).map((line) => pattern.exec(line)).filter(Boolean);

// The result of a run of checks/doctor.mjs: { status, summary, named }. Only the names of its item lines are kept.
export function doctorResult({ code, stdout }) {
  // The colon ends the name, so a component line under an item (`liveness-hook:x:`) is not one.
  const items = matched(stdout, /^(OK|BROKEN|MISSING|UNKNOWN) ([\w.-]+):(?!\S)(.*)$/s);
  const broken = items.filter((m) => m[1] === 'BROKEN');
  // 1, 4 and 5 say that something is broken: with no line that does, the output is not the whole of it.
  if (![0, 1, 3, 4, 5].includes(code) || !items.length || ([1, 4, 5].includes(code) && !broken.length)) return unreadable('the doctor', code);
  let named = broken.filter(([, , name, said]) => !SOFT.includes(name) || NO_MODULE.test(said));
  // Exit 1 is a broken install even when only lines that are soft in other cases say so.
  if (code === 1 && !named.length) named = broken;
  return judged(`${named.length} broken, ${items.filter((m) => m[1] === 'UNKNOWN').length} unknown`, named.map((m) => m[2]));
}

// The result of a run of checks/liveness.mjs: { status, summary, named }. A dormant component is counted, not found.
export function livenessResult({ code, stdout }) {
  const [counts] = matched(stdout, /^liveness: \d+\/\d+ live, (\d+) dormant, (\d+) broken, (\d+) unknown\b/);
  const named = matched(stdout, /^BROKEN liveness-(\S+?): /).map((m) => m[1]);
  const [dormant, broken, unknown] = counts ? counts.slice(1).map(Number) : [];
  // Exit 1 says that something is dormant, broken or unknown. A summary and lines that disagree are a cut output.
  if (![0, 1].includes(code) || !counts || named.length !== broken || (code === 1 && !(dormant + broken + unknown))) {
    return unreadable('the liveness check', code);
  }
  return judged(`${broken} broken, ${dormant} dormant, ${unknown} unknown`, named);
}

const CHECKS = {
  doctor: { what: 'the doctor', read: doctorResult },
  liveness: { what: 'the liveness check', read: livenessResult },
};

// Saves <kind>-<local day>.txt in the state folder, through a temporary file so a reader never sees half of it, then keeps
// the newest KEEP reports of that kind by the day in the name, and always the one just written. Returns the path; throws when
// it cannot do either, with the path in `saved` when the report is there and the old ones could not be listed or removed.
export function saveReport(home, kind, text, now) {
  const dir = stateDir(home);
  const at = new Date(now);
  const two = (n) => String(n).padStart(2, '0');
  const file = path.join(dir, `${kind}-${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}.txt`);
  const temp = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(dir, { recursive: true });
  try {
    // Removed first and made anew, so a link left at the name is not written through.
    fs.rmSync(temp, { force: true });
    fs.writeFileSync(temp, text, { flag: 'wx' });
    renameOver(temp, file);
  } catch (e) {
    fs.rmSync(temp, { force: true });
    throw e;
  }
  const report = new RegExp(`^${kind}-\\d{4}-\\d{2}-\\d{2}\\.txt$`);
  try {
    const old = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && report.test(e.name)).map((e) => e.name).sort().slice(0, -KEEP);
    // Reports dated ahead of this one must not push it out.
    for (const name of old.filter((n) => n !== path.basename(file))) fs.rmSync(path.join(dir, name), { force: true });
  } catch (e) {
    throw Object.assign(e, { saved: file });
  }
  return file;
}

// The fields of the result of one run. What the check printed goes into the report only: it can hold paths of this machine.
function runJob(kind, home, now = Date.now()) {
  const { what, read } = CHECKS[kind];
  const r = spawnSync(process.execPath, [path.join(CHECKOUT, 'checks', `${kind}.mjs`), '--home', home, '--kaizen', CHECKOUT],
    { encoding: 'utf8', maxBuffer: MAX_OUTPUT, windowsHide: true });
  let artifact;
  let kept = null;
  try {
    artifact = saveReport(home, kind, `${r.stdout ?? ''}${r.stderr ?? ''}`, now);
  } catch (e) {
    if (!e.saved) return { ...failed(`the report could not be saved (${e.code ?? 'error'})`), artifact: null };
    artifact = e.saved;
    kept = { status: 'failed', summary: `an old report could not be listed or removed (${e.code ?? 'error'})` };
  }
  // Not started, ended by a signal or over the buffer: what it printed, if anything, is not its whole answer.
  const cut = r.error?.code ?? (r.signal ? `signal ${r.signal}` : null);
  return { ...(cut ? failed(`${what} did not end by itself (${cut})`) : read({ code: r.status, stdout: r.stdout })), ...kept, artifact };
}

function main([kind, ...args]) {
  let home = os.homedir();
  let bad = !Object.hasOwn(CHECKS, kind);
  for (let i = 0; i < args.length; i += 2) {
    if (args[i] === '--home' && args[i + 1] && !args[i + 1].startsWith('--')) home = path.resolve(args[i + 1]);
    else bad = true;
  }
  if (bad) {
    console.error(USAGE);
    process.exitCode = 2;
  } else {
    console.log(`RESULT ${JSON.stringify(runJob(kind, home))}`);
  }
}

if (path.resolve(fileURLToPath(import.meta.url)).toLowerCase() === path.resolve(process.argv[1] || '').toLowerCase()) main(process.argv.slice(2));
