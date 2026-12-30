#!/usr/bin/env node
// One command for every check and every test file of a repository, each file in its own process: one at a time, or up to --jobs test
// files at once. It waits for its turn in the machine-wide RAM queue (tools/memcheck/ramqueue.mjs), like any other heavy work, and
// keeps the lease for all the test files: a new turn for each one spaces them by the admission grace and puts each at the back of the
// queue. A full run (no --only) takes the suite turn of that queue before its first check and holds it to its end; a run with --only
// takes an ordinary place before its first test file. Before each later file the lease is given back, and a new turn awaited, when it
// is gone, its session is paused or memory no longer covers the need, and, with --only, when a full suite wants the machine or another
// session has waited too long; an older lease that goes on is renewed, so it protects like a new one. A test file that fails is run once more, alone, after all first
// runs: passing then makes it a flake, not a failure.
// A whole run on a clean tree leaves its result under the commit it ran on, in the guard home, where the publish guard reads it.
// Usage: node suite.mjs [--root <dir>] [--only <glob>] [--list] [--timeout <seconds>] [--jobs <n>]
// Exit: 0 no check and no test file failed (a flake alone included), 1 one failed, 2 bad arguments, a --test option in NODE_OPTIONS
// or nothing to run.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { guardHome } from '../../hooks/lib/guard-core.mjs';
import { enqueue, keepLease, pollMs, ramMeasure, remove, renewSuite, suiteSince, tryAdmit, view } from '../memcheck/ramqueue.mjs';
import { clean, liveRecords } from '../memcheck/turns.mjs';

const USAGE = 'usage: node tools/suite/suite.mjs [--root <dir>] [--only <glob>] [--list] [--timeout <seconds>] [--jobs <n>]';
const NEED_GB = 6; // one test run, as in memcheck
const FILE_GB = 1; // for each further file that runs at the same time: several files with their children stay well under this
const WAITER_LIMIT_MS = 60000; // another session waiting longer than this for its turn takes it before the next file, not in a full run
const RENEW_MS = 5 * 60 * 1000; // a held suite turn is renewed this often; the queue ends one 40 min after its last renewal
const DEFAULT_TIMEOUT_S = 1200;
const MAX_TIMEOUT_S = 2147483; // the longest delay setTimeout can hold
const WIN = process.platform === 'win32';
const RUN_FILE = fileURLToPath(new URL('./run-file.mjs', import.meta.url));
// Checks that cannot run without an argument: they are reported, not run.
const NEEDS_ARGUMENT = { 'checks/check-lessons.mjs': '<item-dir>' };
const WARN_LINE = /^(?:[A-Z][A-Z0-9-]* )?WARN\b/m;
const TAIL_LINES = 40; // of the output of a failed check or test file
const GIT_MS = 30000; // for one question to git about the tree

function parseArgs(argv) {
  const opts = { only: [], list: false, timeout: DEFAULT_TIMEOUT_S, jobs: 1 };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--list') { opts.list = true; continue; }
    const value = argv[++i];
    if (!value || !['--root', '--only', '--timeout', '--jobs'].includes(flag)) return null;
    if (flag === '--timeout') {
      // a longer delay overflows setTimeout, which then fires at once
      if (!/^[1-9]\d*$/.test(value) || Number(value) > MAX_TIMEOUT_S) return null;
      opts.timeout = Number(value);
    } else if (flag === '--jobs') {
      if (!/^([1-9]|1[0-6])$/.test(value)) return null;
      opts.jobs = Number(value);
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

// The processes running now. Outside Windows each leads its own process group, so an interrupt of this runner does not reach them by
// itself. One handler ends them all: a handler of each would exit at once and leave the others alive.
const children = new Set();
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
let suiteTicket = null; // the ticket of a full run, waiting or held: an interrupt gives it back
function interrupt() {
  children.forEach(killTree);
  if (suiteTicket) remove(suiteTicket);
  process.exit(130);
}

// Runs node with args in the root. { code, signal, error, timedOut, output }; error is the code of a failed start.
function runNode(args, { root, timeout }) {
  const env = { ...process.env, KAIZEN_ROOT: root };
  delete env.NODE_TEST_CONTEXT; // set inside a test run; a test runner that inherits it runs nothing or reports to that run, and exits 0
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: root, env, detached: !WIN, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let timedOut = false;
    child.stdout?.setEncoding('utf8').on('data', (d) => { output += d; });
    child.stderr?.setEncoding('utf8').on('data', (d) => { output += d; });
    if (!children.size) SIGNALS.forEach((signal) => process.once(signal, interrupt));
    children.add(child);
    let verdict; // the pending judgement of a run whose time is up
    const end = (how) => {
      if (!children.delete(child)) return; // a failed start ends with an error and then closes
      clearTimeout(timer);
      clearImmediate(verdict);
      if (!children.size) SIGNALS.forEach((signal) => process.off(signal, interrupt));
      resolve({ ...how, timedOut, output });
    };
    // the process has exited and all it wrote has been read; a process it left behind may still hold a pipe open
    const ended = () => (child.exitCode !== null || child.signalCode !== null) && child.stdout?.readableEnded && child.stderr?.readableEnded;
    // A timer that comes due while this process is busy (a lease check is synchronous) runs before the events that happened
    // meanwhile are read. One turn of the event loop reads them, so a run that ended inside its limit is not taken for a late one.
    const timer = setTimeout(() => {
      verdict = setImmediate(() => {
        if (ended()) return;
        timedOut = true;
        killTree(child);
        child.stdout?.destroy(); // a process the kill cannot reach may still hold a pipe open
        child.stderr?.destroy();
      });
    }, timeout * 1000);
    child.on('error', (e) => end({ code: null, error: e.code }));
    child.on('close', (code, signal) => end({ code, signal }));
  });
}

const reasonOf = (r, needGb) => ({
  queue: 'other work is ahead in the RAM queue',
  grace: 'another job was just admitted',
  session: 'this session already holds a heavy-work lease',
  memory: `memory is low (${r.reading?.freeGb} GB free, needs ${needGb} GB${r.reading?.reservedGb ? `, ${r.reading.reservedGb} GB reserved for new jobs` : ''})`,
  paused: 'the session coordinator paused this session',
  lost: 'the lease is no longer in the queue',
  suite: 'suite turn taken by a full run', // a run with --only: a full run has its own line
  waiter: `another session has waited more than ${WAITER_LIMIT_MS / 1000} s`,
  gone: 'the waiting ticket was pruned, queuing again',
}[r.why] ?? r.why);

// The queue as it is now, or null when it cannot be read: a look only informs, and never stops the run.
function look() {
  try {
    return view();
  } catch {
    return null;
  }
}

// Who runs a full suite: the name of its session, else the start of the session id; a run with no session is named by its process.
function suiteName({ session, hookPid }) {
  if (!session) return `a terminal (pid ${hookPid})`;
  let records = [];
  try {
    records = liveRecords();
  } catch { /* the short id serves, and the wait goes on */ }
  return records.find((r) => r.sessionId === session && r.name)?.name ?? clean(session).slice(0, 8);
}

// The line of a full run that waits for another: whose suite has the turn, or waits first, and how many go before this one, the held
// one included: both as the refusal gave them.
function suiteLine({ by, ahead }) {
  const since = new Date(suiteSince(by)).toTimeString().slice(0, 5);
  return `waiting for the full suite of ${suiteName(by)} in ${clean(by.cwd) || '-'}, since ${since}; ${ahead} ahead`;
}

// Waits, with no limit, until the RAM queue admits this file. Returns the ticket to remove when the file ends, or null when the queue
// or the memory measurement fails: a broken queue never blocks work. A full run asks for the suite turn, and every later ticket of it
// keeps the arrival of the first. The wait leaves the event loop free, so that an interrupt can give the turn back.
async function waitTurn(turn, file, root) {
  const { needGb } = turn;
  let ticket = null;
  let said = null;
  const give = () => { if (ticket) remove(ticket.id); return null; };
  for (;;) {
    // a lease that could not be removed would keep this run out: it is tried again at each look
    if (turn.stuck && remove(turn.stuck)) turn.stuck = null;
    let r;
    try {
      // the runner owns the ticket: when it dies, the queue drops it
      ticket ??= enqueue({ session: process.env.CLAUDE_CODE_SESSION_ID, cwd: root, tool: 'Bash', command: 'node --test', needGb, ownerPid: process.pid, suite: turn.suite, arrivedAt: turn.arrivedAt });
      if (turn.suite) {
        turn.arrivedAt ??= ticket.enqueuedAt;
        suiteTicket = ticket.id;
      }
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
    // said once for each reason; the line of a suite in the way again whenever it changes
    const line = turn.suite && r.why === 'suite' ? suiteLine(r) : null;
    if (r.why === 'gone' || r.why === 'paused') ticket = null; // the queue removed it
    if ((line ?? r.why) !== said) console.log(line ?? `waiting ${file}: ${reasonOf(r, needGb)}`);
    said = line ?? r.why;
    await new Promise((next) => setTimeout(next, pollMs()));
  }
}

// Why the lease may no longer serve the next file, as reasonOf reads it, or null when it may. A check that cannot be made never
// blocks work: the file runs under the lease already held. A full run gives its turn to no waiter.
function lostTurn({ lease, needGb, suite }, file) {
  let failed = 'memory measurement failed';
  try {
    const reading = ramMeasure(needGb); // first: everything else is judged after it, in one step
    failed = 'RAM queue unavailable';
    return keepLease(lease, reading, suite ? {} : { waiterLimitMs: WAITER_LIMIT_MS });
  } catch (e) {
    console.log(`${failed}, running ${file} anyway: ${e.message}`);
    return null;
  }
}

// The test switch of the queue: a shorter renewal interval.
const renewMs = () => (process.env.KAIZEN_GUARD_TEST === '1' && /^[1-9]\d*$/.test(process.env.KAIZEN_SUITE_RENEW_MS ?? '') ? Number(process.env.KAIZEN_SUITE_RENEW_MS) : RENEW_MS);

// Tells the queue that this suite still runs. It is called by a timer, so it never throws; a renewal that fails, or finds no ticket,
// is said. Each of the two is said once, and neither hides the other.
function renew(turn) {
  let lost;
  let flag;
  try {
    if (renewSuite(turn.lease)) return;
    flag = 'saidNoTicket';
    lost = 'the suite turn is no longer in the queue: another suite can start beside this one';
  } catch (e) {
    flag = 'saidNoQueue';
    lost = `RAM queue unavailable, the suite turn is not renewed: ${e.message}`;
  }
  if (!turn[flag]) console.log(lost);
  turn[flag] = true;
}

// Gives the lease back, if one is held, and ends its renewal.
function giveBack(turn) {
  clearInterval(turn.renewal);
  if (turn.lease && !remove(turn.lease)) turn.stuck = turn.lease;
  turn.lease = null;
}

// Notes the leases of others that a full run sees, so that its last lines can say whether it had the machine to itself.
function noteOthers(turn) {
  const seen = look();
  if (!seen) return;
  turn.looked = true;
  for (const t of seen.held) if (t.id !== turn.lease) turn.others.add(t.id);
}

// Sets turn.lease to the lease the next file runs under: the one held while it may still serve, else a new turn. Null as from waitTurn.
// A turn asked for with nothing run since (turn.fresh) is not looked at again. A new turn is asked for only once the running files
// have ended: the lease covers them until then.
async function takeTurn(turn, file, root, running) {
  if (turn.fresh) return;
  const lost = turn.lease ? lostTurn(turn, file) : null;
  if (!turn.lease || lost) {
    if (lost) console.log(`new turn for ${file}: ${reasonOf(lost, turn.needGb)}`);
    if (lost && turn.suite) noteOthers(turn); // what takes the turn away may be gone at the next look
    await Promise.all(running);
    giveBack(turn);
    turn.lease = await waitTurn(turn, file, root);
    if (turn.lease && turn.suite) turn.renewal = setInterval(() => renew(turn), renewMs()).unref();
  }
  if (turn.suite) noteOthers(turn);
}

const seconds = (since) => `${((Date.now() - since) / 1000).toFixed(1)}s`;
// How a run that was not cut off ended: its exit code, or why it has none.
const ending = (r) => {
  if (r.error) return `could not start: ${r.error}`;
  return r.signal ? `ended by ${r.signal}` : `exit ${r.code}`;
};
const failure = (r, started, timeout) => (r.timedOut ? `timeout after ${timeout}s` : `${ending(r)}, ${seconds(started)}`);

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

// True when the test file passed. Its line and the end of a failed output are printed in one step, so those of two files never mix.
async function runTest(file, opts) {
  const started = Date.now(); // the time limit counts from here, not from the start of the wait
  const r = await runNode([RUN_FILE, path.join(opts.root, file)], opts);
  const passed = r.code === 0 && !r.timedOut;
  console.log(passed ? `ok ${file} (${seconds(started)})` : `FAIL ${file} (${failure(r, started, opts.timeout)})`);
  if (!passed) printTail(r.output);
  return passed;
}

// Runs the test files in the order given, up to `jobs` at the same time, and returns those that failed. turn.lease is the ticket the
// whole run keeps, judged before each file starts; the caller removes it at the end.
async function runTests(files, jobs, opts, turn) {
  const failed = [];
  const running = new Set();
  for (const file of files) {
    if (running.size === jobs) await Promise.race(running);
    // A lease check is synchronous, so a running file gets a full turn first: the timers that came due fire, then what they left to judge.
    if (running.size) await new Promise((next) => setTimeout(() => setImmediate(next), 1));
    await takeTurn(turn, file, opts.root, running);
    const run = runTest(file, opts).then((passed) => {
      running.delete(run);
      if (!passed) failed.push(file);
    });
    running.add(run);
    run.catch(() => {}); // awaited later: a start that throws meanwhile must reach the cleanup, not end the process
    turn.fresh = false;
  }
  await Promise.all(running);
  return failed;
}

// Whether a repository holds root: without one there is no commit a result could be of.
function inRepository(root) {
  for (let dir = root; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) return true;
    if (path.dirname(dir) === dir) return false;
  }
}

// What git answers about root, or null when it cannot. The GIT_ variables of the caller would point it at another repository.
function askGit(root, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  const r = spawnSync('git', ['-C', root, '--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], { env, encoding: 'utf8', timeout: GIT_MS, maxBuffer: 1 << 26, windowsHide: true });
  return r.status === 0 ? r.stdout : null;
}

// The commit of root and whether its tree is clean, untracked files included and ignored ones not: { head, clean }, or { why }.
function treeState(root) {
  const at = askGit(root, ['rev-parse', '--show-prefix', 'HEAD']);
  if (at === null) return { why: 'git cannot read HEAD of the repository' };
  const [prefix, head] = at.split('\n');
  if (prefix) return { why: 'the root is not the top of its git repository' };
  const status = askGit(root, ['status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none']);
  // what status does not tell: a file marked assume-unchanged (a lower-case letter) or left out by a sparse checkout (S)
  const listed = askGit(root, ['ls-files', '-v']);
  return status === null || listed === null ? { why: 'git cannot read the tree' } : { head, clean: status === '' && !/^[a-zS] /m.test(listed) };
}

// Why a run has no result that can stand for a commit, or null. before is the state read ahead of the first file, after the last.
function unproven(before, after) {
  if (before.why || after.why) return before.why ?? after.why;
  if (!before.clean) return 'the tree was not clean before the first file';
  if (!after.clean) return 'the tree was not clean after the last file';
  return before.head === after.head ? null : 'HEAD changed during the run';
}

// The result of a commit, replaced whole by a later run of it, so that a reader never sees half a file.
function writeResult(result) {
  const file = path.join(guardHome(), 'state', 'suite', `${result.commit}.json`);
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(temporary, JSON.stringify(result));
    fs.renameSync(temporary, file);
  } catch (e) {
    try { fs.rmSync(temporary, { force: true }); } catch { /* the folder itself cannot be used */ }
    console.error(`suite result: not written (the file cannot be written: ${e.code ?? e.message})`);
  }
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
  const select = () => {
    const files = walk(root).filter((f) => !only.length || only.some((re) => re.test(f))).sort();
    return { tests: files.filter((f) => f.endsWith('.test.mjs')), checks: files.filter((f) => /^checks\/check-[^/]*\.mjs$/.test(f) && !f.endsWith('.test.mjs')) };
  };
  let { tests, checks } = select();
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
  const failed = [];
  const flaky = [];
  // Largest first when files share the time: size stands in for duration, needs no stored times, and on measured times ends within
  // 1% of the true longest-first order. The sort is stable, so files of one size stay in path order.
  // A file whose size cannot be read, whatever the reason, counts as empty and stays in the run: what is wrong with it shows when it runs.
  const size = (file) => {
    try {
      return fs.statSync(path.join(root, file)).size;
    } catch {
      return 0;
    }
  };
  const turn = { suite: !only.length, lease: null, needGb: NEED_GB + FILE_GB * (Math.max(1, Math.min(args.jobs, tests.length)) - 1), others: new Set() };
  const versioned = inRepository(root);
  let before = null; // the tree ahead of the first file of a full run
  try {
    if (turn.suite) {
      // for the whole run, not only while a file runs: the turn is also held, or awaited, between files
      SIGNALS.forEach((signal) => process.on(signal, interrupt));
      await takeTurn(turn, 'the full suite', root, []);
      turn.fresh = true;
      if (versioned) before = treeState(root);
      ({ tests, checks } = select()); // again, after HEAD was read: a commit made during the wait brings files of its own
    }
    for (const file of checks) {
      verdicts.push(await runCheck(file, opts));
      turn.fresh = false;
    }
    const order = args.jobs > 1 ? [...tests].sort((a, b) => size(b) - size(a)) : tests;
    const failedOnce = await runTests(order, args.jobs, opts, turn);
    for (const file of failedOnce.sort()) {
      console.log(`rerun ${file}`);
      const again = await runTests([file], 1, opts, turn);
      (again.length ? failed : flaky).push(file);
    }
  } finally {
    children.forEach(killTree); // none runs after a normal end; after an error, no file may go on without the turn
    giveBack(turn);
  }

  const count = (verdict) => verdicts.filter((v) => v === verdict).length;
  console.log(`checks ok ${count('ok')}, warn ${count('warn')}, fail ${count('fail')}`);
  console.log(`files ${tests.length}`);
  console.log(counted('fail', failed));
  console.log(counted('flaky', flaky));
  if (turn.suite) console.log(`shared ${turn.looked ? turn.others.size : '?'}`);
  console.log(`time ${seconds(started)}`);

  // after the turn is given back, so that nothing here can keep it
  if (versioned) {
    const after = before && treeState(root);
    const why = before ? unproven(before, after) : 'only a part of the suite ran';
    if (why) console.log(`suite result: not written (${why})`);
    else {
      writeResult({
        commit: before.head,
        ended: new Date().toISOString(),
        seconds: Math.round((Date.now() - started) / 100) / 10,
        files: tests.length,
        checks: { ok: count('ok'), warn: count('warn'), fail: count('fail') },
        fail: failed,
        flaky,
      });
    }
  }
  return count('fail') || failed.length ? 1 : 0;
}

process.exitCode = await main(process.argv.slice(2));
