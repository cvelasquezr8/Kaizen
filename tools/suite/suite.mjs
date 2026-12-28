#!/usr/bin/env node
// One command for every check and every test file of a repository, one file at a time, each in its own process. Before the first test
// file it waits for its turn in the machine-wide RAM queue (tools/memcheck/ramqueue.mjs), like any other heavy work, and keeps the
// lease for all the test files: a new turn for each one spaces them by the admission grace and puts each at the back of the queue.
// Before each later file the lease is given back, and a new turn awaited, when it is gone, its session is paused, memory no longer
// covers the need or another session has waited too long. A test file that fails is run once more at the end: passing then makes it
// a flake, not a failure.
// Usage: node suite.mjs [--root <dir>] [--only <glob>] [--list] [--timeout <seconds>]
// Exit: 0 no check and no test file failed (a flake alone included), 1 one failed, 2 bad arguments, a --test option in NODE_OPTIONS
// or nothing to run.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { enqueue, pollMs, ramMeasure, remove, reservedGb, sleep, tryAdmit, view, withReservation } from '../memcheck/ramqueue.mjs';
import { pauseOf, readTurns } from '../memcheck/turns.mjs';

const USAGE = 'usage: node tools/suite/suite.mjs [--root <dir>] [--only <glob>] [--list] [--timeout <seconds>]';
const NEED_GB = 6; // one test run, as in memcheck
const WAITER_LIMIT_MS = 60000; // another session waiting longer than this for its turn takes it before the next file
const DEFAULT_TIMEOUT_S = 1200;
const MAX_TIMEOUT_S = 2147483; // the longest delay setTimeout can hold
const WIN = process.platform === 'win32';
const RUN_FILE = fileURLToPath(new URL('./run-file.mjs', import.meta.url));
// Checks that cannot run without an argument: they are reported, not run.
const NEEDS_ARGUMENT = { 'checks/check-lessons.mjs': '<item-dir>' };
const WARN_LINE = /^(?:[A-Z][A-Z0-9-]* )?WARN\b/m;
const TAIL_LINES = 40; // of the output of a failed check or test file

function parseArgs(argv) {
  const opts = { only: [], list: false, timeout: DEFAULT_TIMEOUT_S };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--list') { opts.list = true; continue; }
    const value = argv[++i];
    if (!value || !['--root', '--only', '--timeout'].includes(flag)) return null;
    if (flag === '--timeout') {
      // a longer delay overflows setTimeout, which then fires at once
      if (!/^[1-9]\d*$/.test(value) || Number(value) > MAX_TIMEOUT_S) return null;
      opts.timeout = Number(value);
    } else if (flag === '--only') opts.only.push(value);
    else opts.root = value;
  }
  return opts;
}

// The first `--test...` option in NODE_OPTIONS: it would change which tests run or how they are counted. Read as Node reads the
// variable: spaces separate, double quotes group, and `_` in a name stands for `-`.
function testOption(options = '') {
  const tokens = options.match(/(?:"(?:\\.|[^"\\])*"|[^ "])+/g) ?? [];
  return tokens.map((t) => t.replace(/"/g, '')).find((t) => t.replace(/_/g, '-').startsWith('--test'))?.split('=')[0];
}

// `*` and `?` stay inside one folder level, `**` crosses levels; every other character stands for itself.
function globRe(glob) {
  const parts = glob.replace(/\\/g, '/').split(/(\*\*\/|\*\*|\*|\?)/);
  const wild = { '**/': '(?:.*/)?', '**': '.*', '*': '[^/]*', '?': '[^/]' };
  return new RegExp(`^${parts.map((p) => wild[p] ?? p.replace(/[.+^${}()|[\]\\]/g, '\\$&')).join('')}$`);
}

// Every file under dir, as a path from the root with forward slashes. Installed packages and other checkouts (a nested clone or a
// worktree has its own .git entry) are not part of this repository.
function walk(dir, prefix = '', files = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isFile()) files.push(prefix + entry.name);
    else if (entry.isDirectory() && !['node_modules', '.git'].includes(entry.name) && !fs.existsSync(path.join(full, '.git'))) walk(full, `${prefix}${entry.name}/`, files);
  }
  return files;
}

// A test runner starts processes of its own, so a timeout ends the whole tree: Windows by taskkill, elsewhere the process group.
function killTree(child) {
  try {
    if (WIN) spawnSync(path.join(process.env.SystemRoot, 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 10000 });
    else process.kill(-child.pid, 'SIGKILL');
  } catch { /* already gone */ }
  child.kill('SIGKILL');
}

// Runs node with args in the root. { code, timedOut, output }.
function runNode(args, { root, timeout }) {
  const env = { ...process.env, KAIZEN_ROOT: root };
  delete env.NODE_TEST_CONTEXT; // set inside a test run; a test runner that inherits it runs nothing or reports to that run, and exits 0
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: root, env, detached: !WIN, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let timedOut = false;
    child.stdout?.setEncoding('utf8').on('data', (d) => { output += d; });
    child.stderr?.setEncoding('utf8').on('data', (d) => { output += d; });
    // Outside Windows the child leads its own process group, so an interrupt of this runner does not reach it by itself.
    const interrupt = () => { killTree(child); process.exit(130); };
    process.once('SIGINT', interrupt).once('SIGTERM', interrupt).once('SIGHUP', interrupt);
    const end = (code) => {
      clearTimeout(timer);
      process.off('SIGINT', interrupt).off('SIGTERM', interrupt).off('SIGHUP', interrupt);
      resolve({ code, timedOut, output });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      child.stdout?.destroy(); // a process the kill cannot reach may still hold a pipe open
      child.stderr?.destroy();
    }, timeout * 1000);
    child.on('error', () => end(null));
    child.on('close', end);
  });
}

const reasonOf = (r) => ({
  queue: 'other work is ahead in the RAM queue',
  grace: 'another job was just admitted',
  session: 'this session already holds a heavy-work lease',
  memory: `memory is low (${r.reading?.freeGb} GB free, needs ${NEED_GB} GB${r.reading?.reservedGb ? `, ${r.reading.reservedGb} GB reserved for new jobs` : ''})`,
  paused: 'the session coordinator paused this session',
  lost: 'the lease is no longer in the queue',
  waiter: `another session has waited more than ${WAITER_LIMIT_MS / 1000} s`,
  gone: 'the waiting ticket was pruned, queuing again',
}[r.why] ?? r.why);

// Waits, with no limit, until the RAM queue admits this file. Returns the ticket to remove when the file ends, or null when the queue
// or the memory measurement fails: a broken queue never blocks work.
function waitTurn(file, root) {
  let ticket = null;
  let said = null;
  const give = () => { if (ticket) remove(ticket.id); return null; };
  for (;;) {
    let r;
    try {
      // the runner owns the ticket: when it dies, the queue drops it
      ticket ??= enqueue({ session: process.env.CLAUDE_CODE_SESSION_ID, cwd: root, tool: 'Bash', command: 'node --test', needGb: NEED_GB, ownerPid: process.pid });
      r = tryAdmit(ticket.id);
    } catch (e) {
      if (!ticket || !/ticket is gone/.test(e.message)) {
        console.log(`RAM queue unavailable, running ${file} anyway: ${e.message}`);
        return give();
      }
      r = { why: 'gone' };
    }
    if (r.admitted) return ticket.id;
    if (r.why === 'measure-error') {
      console.log(`memory measurement failed, running ${file} anyway: ${r.error.message}`);
      return give();
    }
    if (r.why === 'gone' || r.why === 'paused') ticket = null; // the queue removed it
    if (r.why !== said) console.log(`waiting ${file}: ${reasonOf(r)}`);
    said = r.why;
    sleep(pollMs());
  }
}

// Why the lease may no longer serve the next file, as reasonOf reads it, or null when it may. A check that cannot be made never
// blocks work: the file runs under the lease already held.
function lostTurn(id, file) {
  let failed = 'RAM queue unavailable';
  try {
    const snap = view();
    const mine = snap.held.find((t) => t.id === id);
    if (!mine) return { why: 'lost' };
    if (pauseOf(readTurns().sessions, mine.session)) return { why: 'paused' };
    failed = 'memory measurement failed';
    // judged as the queue judges an admission: what other jobs just admitted have not allocated yet is not free
    const reading = withReservation(ramMeasure(NEED_GB), NEED_GB, reservedGb(snap.held.filter((t) => t !== mine), snap.time));
    if (!reading.ok) return { why: 'memory', reading };
    const theirs = (t) => !mine.session || t.session !== mine.session; // tickets without a session id are not one session
    return snap.waiting.some((t) => theirs(t) && snap.time - t.enqueuedAt > WAITER_LIMIT_MS) ? { why: 'waiter' } : null;
  } catch (e) {
    console.log(`${failed}, running ${file} anyway: ${e.message}`);
    return null;
  }
}

// The lease the next file runs under: the one held while it may still serve, else a new turn. Null as from waitTurn.
function turnFor(lease, file, root) {
  if (lease) {
    const lost = lostTurn(lease, file);
    if (!lost) return lease;
    console.log(`new turn for ${file}: ${reasonOf(lost)}`);
    remove(lease);
  }
  return waitTurn(file, root);
}

const seconds = (since) => `${((Date.now() - since) / 1000).toFixed(1)}s`;
const failure = (r, started, timeout) => (r.timedOut ? `timeout after ${timeout}s` : `exit ${r.code}, ${seconds(started)}`);

// The end of what a failed run wrote, set apart from the lines of this runner.
function printTail(output) {
  const text = output.trimEnd();
  if (text) console.log(text.split(/\r?\n/).slice(-TAIL_LINES).map((line) => `  | ${line}`).join('\n'));
}

// ok | warn | fail, printed as one line; a failed check adds the end of its output.
async function runCheck(file, opts) {
  if (NEEDS_ARGUMENT[file]) {
    console.log(`check WARN ${file}: needs ${NEEDS_ARGUMENT[file]}, not run`);
    return 'warn';
  }
  const started = Date.now();
  const r = await runNode([file], opts);
  if (r.code !== 0 || r.timedOut) {
    console.log(`check FAIL ${file} (${failure(r, started, opts.timeout)})`);
    printTail(r.output);
    return 'fail';
  }
  const verdict = WARN_LINE.test(r.output) ? 'warn' : 'ok';
  console.log(`check ${verdict === 'warn' ? 'WARN' : 'ok'} ${file} (${seconds(started)})`);
  return verdict;
}

// True when the test file passed. turn.lease is the ticket the whole run keeps; the caller removes it at the end.
async function runTest(file, opts, turn) {
  turn.lease = turnFor(turn.lease, file, opts.root);
  const started = Date.now(); // the time limit counts from here, not from the start of the wait
  const r = await runNode([RUN_FILE, path.join(opts.root, file)], opts);
  const passed = r.code === 0 && !r.timedOut;
  console.log(passed ? `ok ${file} (${seconds(started)})` : `FAIL ${file} (${failure(r, started, opts.timeout)})`);
  if (!passed) printTail(r.output);
  return passed;
}

const counted = (label, files) => `${label} ${files.length}${files.length ? `: ${files.join(', ')}` : ''}`;

async function main(argv) {
  const args = parseArgs(argv);
  if (!args) {
    console.error(USAGE);
    return 2;
  }
  const refused = testOption(process.env.NODE_OPTIONS);
  if (refused) {
    console.error(`suite: NODE_OPTIONS holds ${refused}, which changes which tests run or how they are counted`);
    return 2;
  }
  const root = path.resolve(args.root || process.env.KAIZEN_ROOT || fileURLToPath(new URL('../..', import.meta.url)));
  if (!fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
    console.error(`suite: not a folder: ${root}`);
    return 2;
  }
  const only = args.only.map(globRe);
  const files = walk(root).filter((f) => !only.length || only.some((re) => re.test(f))).sort();
  const tests = files.filter((f) => f.endsWith('.test.mjs'));
  const checks = files.filter((f) => /^checks\/check-[^/]*\.mjs$/.test(f) && !f.endsWith('.test.mjs'));
  if (!checks.length && !tests.length) {
    console.error(`suite: nothing matches ${args.only.map((glob) => `${glob} `).join('')}under ${root}`);
    return 2;
  }
  if (args.list) {
    console.log([...checks, ...tests].join('\n'));
    return 0;
  }

  const started = Date.now();
  const opts = { root, timeout: args.timeout };
  const verdicts = [];
  for (const file of checks) verdicts.push(await runCheck(file, opts));
  const failedOnce = [];
  const failed = [];
  const flaky = [];
  const turn = { lease: null };
  try {
    for (const file of tests) if (!(await runTest(file, opts, turn))) failedOnce.push(file);
    for (const file of failedOnce) {
      console.log(`rerun ${file}`);
      ((await runTest(file, opts, turn)) ? flaky : failed).push(file);
    }
  } finally {
    if (turn.lease) remove(turn.lease);
  }

  const count = (verdict) => verdicts.filter((v) => v === verdict).length;
  console.log(`checks ok ${count('ok')}, warn ${count('warn')}, fail ${count('fail')}`);
  console.log(`files ${tests.length}`);
  console.log(counted('fail', failed));
  console.log(counted('flaky', flaky));
  console.log(`time ${seconds(started)}`);
  return count('fail') || failed.length ? 1 : 0;
}

process.exitCode = await main(process.argv.slice(2));
