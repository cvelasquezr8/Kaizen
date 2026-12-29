#!/usr/bin/env node
// Runs the scheduled jobs of checks/schedule.json that are due, one after another, and writes the result of each. One runner at
// a time on the machine, whatever the profile. See README.md in this folder.
//
// Usage: node tools/daily/daily.mjs run [--job <id>] [--home <dir>]   (--job runs that one even when it is not due)
// Exit: 0 nothing failed (nothing due, already running and low memory included), 1 a job failed or the runner could not do its
// work, 2 usage error.
//
// The lock, runner.lock in the state folder, holds the runner and, while a job runs, that job and what was found under it: a
// process is known by its pid and its start time, so a reused pid is not taken for it. Only a process shown to descend from a
// job is ever ended.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FUNCTION_ID, FUTURE, isDue, loadTable, readResult, stateDir, usableEntry, writeResult } from '../../checks/schedule.mjs';
import { logRun } from '../../hooks/lib/guard-core.mjs';
import { readProcessTable } from '../../hooks/lib/process-tree.mjs';
import { pidAlive, ramMeasure, writeAtomic } from '../memcheck/ramqueue.mjs';

const CHECKOUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const USAGE = 'usage: node tools/daily/daily.mjs run [--job <id>] [--home <dir>]';
const NEED_GB = 2;
const KILL_WAIT_MS = 60000; // how long a tree that was told to end is waited for
const START_TOLERANCE_MS = 10000; // between the start time a lock holds for its runner and the one of the process table
const SPAWN_TOLERANCE_MS = 1000; // around the two times between which a job was started
const TORN_MS = 60000; // a lock that cannot be understood counts as held until it is this old
const GUARD_STALE_MS = 30000; // a takeover is one read and one write
const LOCK_TRIES = 20;
const LOCK_NAP_MS = 100;
const DRAIN_MS = 1000; // a process the job left behind can hold its output open
const OUTPUT_KEPT = 1024 * 1024; // only the last line is read
const BUSY = ['EEXIST', 'EPERM', 'EACCES'];

const nap = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isRunner = (p) => Number.isInteger(p?.pid) && p.pid > 0 && Number.isFinite(p.start);
// A process of a job is one that may be ended, and pid 1 never is: off Windows a signal to its group reaches every process.
const isProcess = (p) => isRunner(p) && p.pid > 1 && (p.after === undefined || Number.isFinite(p.after));
// pid null: the job was put in the lock and no pid for it was, yet or ever.
const isHeldJob = (j) => FUNCTION_ID.test(j?.id) && j.limit > 0 && (j.pid === null ? Number.isFinite(j.start) : isProcess(j))
  && (j.left === undefined || (Array.isArray(j.left) && j.left.every(isProcess)));
const isJob = (id, entry) => usableEntry(id, entry) && entry.state === 'built' && entry.kind === 'job';
const isMine = (lock, me) => lock?.runner.pid === me.pid && lock.runner.start === me.start;
// `reason` is what the run line says. It goes to no result.
const failure = (summary) => ({ status: 'failed', summary, named: [], artifact: null, reason: summary });
// Never the message of an error: it can hold a path.
const codeOf = (e) => (typeof e.code === 'string' ? e.code : 'an error with no code');

// Ends one process. On Windows that pid and no other: the tree of the system (taskkill /T) follows parent pids whatever the
// age of the child, and pids are reused, so it can reach a program that is not ours. Elsewhere first the process group with
// that id, then the process. The job is spawned as the leader of a group of its own, so the group with its pid is one it made;
// a group with the pid of something it started was made by that process; end() below gives no other pid. Whether it worked is
// read from the process table afterwards.
export function killOne(pid) {
  for (const target of process.platform === 'win32' ? [pid] : [-pid, pid]) {
    try { process.kill(target, 'SIGKILL'); } catch { /* already gone, not allowed, or it leads no group */ }
  }
}

// The tree of a job is a Map of pid -> process, and one walk serves both the end of a job and the takeover of a lock. A process
// is { pid, start } and how well its start is known:
//   exact   start is the creation time the process table gave
//   hidden  the table hid its creation time; start is the earliest its parent can have been made
//   else    it was made between start and `after` (start when there is none), with 1 s on each side
// and whether this run has seen it alive: `sighted` holds the pids seen so before this tree was made. That is never written.
const treeOf = (procs, sighted = []) => {
  const seen = new Set(sighted);
  return new Map(procs.map((p) => [p.pid, { ...p, seen: seen.has(p.pid), until: Infinity }]));
};
const asHeld = ({ pid, start, after, exact, hidden }) => ({ pid, start, after, exact, hidden });
// Whole milliseconds: one source of the process table gives fractions of one and another does not.
const born = (row) => Math.floor(row.created);
const earliest = (p) => (p.exact || p.hidden ? p.start : p.start - SPAWN_TOLERANCE_MS);
// Whether the row with the pid of `p` can be `p`. A hidden creation time shows nothing, so it can.
function canBe(p, row) {
  const at = born(row);
  if (Number.isNaN(at)) return true;
  return !p.hidden && at >= earliest(p) && at <= (p.exact ? p.start : (p.after ?? p.start) + SPAWN_TOLERANCE_MS);
}
// The latest a process of a job can have been made: the job had its limit, and then the wait for its end.
const endOf = (job) => job.start + job.limit * 1000 + KILL_WAIT_MS;
const runs = (child) => !!child && child.exitCode === null && child.signalCode === null;

// One read of the process table against a tree: grows it by what the rows show under it, by parent and creation time, also
// under a parent that is gone, and returns what of it is still there, `sure` when its creation time shows that it is the one.
// `child` is the job when this runner started it: until its exit is seen its pid cannot belong to anything else, and after
// that whatever has the pid is not the job. A process is seen alive when the table shows its creation time, or when it is that
// job and runs: a hidden creation time is no sighting.
function walk(tree, rows, { child, bound }) {
  const readAt = Date.now();
  const there = (p, row) => !!row && (p.pid === child?.pid ? runs(child) : canBe(p, row));
  for (const p of tree.values()) {
    const row = rows.get(p.pid);
    // What a process that was seen alive started was made before it was seen gone. Of one never seen, what has its pid may be
    // another's from any time after the job could have made it: `bound` cuts that off.
    if (!there(p, row)) p.until = Math.min(p.until, readAt, p.seen ? Infinity : bound);
    else {
      p.seen ||= p.pid === child?.pid || Number.isFinite(row.created);
      if (Number.isFinite(row.created)) Object.assign(p, { start: born(row), exact: true, after: undefined, hidden: undefined });
    }
  }
  for (let grew = true; grew; ) {
    grew = false;
    for (const [pid, row] of rows) {
      const parent = tree.get(row.ppid);
      const known = tree.get(pid);
      // A hidden one whose creation time shows now is judged again, as one not yet known.
      if (pid <= 1 || !parent || (known && !(known.hidden && Number.isFinite(row.created)))) continue;
      const at = born(row);
      const hidden = Number.isNaN(at);
      // A child is not older than its parent. Of a parent that is gone, it was made before the parent was seen gone.
      if (!hidden && !(at >= earliest(parent) && at <= parent.until)) continue;
      // The pid of the parent can be another process's by now: what that one started is not of the job.
      const holder = rows.get(row.ppid);
      if (holder && !(there(parent, holder) && Number.isFinite(holder.created)) && !(at < born(holder))) continue;
      tree.set(pid, { pid, start: hidden ? earliest(parent) : at, [hidden ? 'hidden' : 'exact']: true, seen: !hidden, until: Infinity });
      grew = true;
    }
  }
  return [...tree.values()].filter((p) => there(p, rows.get(p.pid))).map((p) => Object.assign(p, { sure: Number.isFinite(rows.get(p.pid).created) }));
}

// Ends a job past its limit: `procs` and everything the walk shows under them, until the process table has none of it. What is
// found is given to `note` before anything is ended, so that a runner that dies here leaves the next one the names. A process
// whose creation time the table hides counts as still there, and is never ended: nothing shows it is the one. With no table
// only `child` is ended. Returns what is left: everything it was given when the table cannot say.
async function endTree(job, procs, child, { readTable, kill, waitMs, note, sighted }) {
  // The job this runner holds is seen alive while it runs, whether or not a read of the table works.
  const tree = treeOf(procs, runs(child) ? [child.pid] : sighted);
  let noted = tree.size;
  const look = () => {
    const rows = readTable();
    if (!rows) return null;
    const seen = walk(tree, rows, { child, bound: endOf(job) });
    if (tree.size > noted) {
      try {
        note([...tree.values()].map(asHeld));
        noted = tree.size;
      } catch (e) {
        // What runs past its limit is ended even so, and the next read tries to write again.
        console.error(`daily: what was found under ${job.id} could not be written in the lock (${codeOf(e)})`);
      }
    }
    return seen;
  };
  const end = ({ pid, sure }) => { if (pid !== process.pid && (sure || (pid === child?.pid && runs(child)))) kill(pid); };
  const giveUp = Date.now() + waitMs;
  let left = look();
  // The job first, so that it starts nothing more, then everything the look showed under it.
  if (runs(child)) end(child);
  left?.forEach((p) => { if (p.pid !== child?.pid) end(p); });
  for (;;) {
    await nap(200);
    const seen = look();
    if (seen) {
      left = seen;
      if (!seen.length) return [];
    }
    if (Date.now() >= giveUp) return (left?.length ? left : [...tree.values()]).map(asHeld);
    seen?.forEach(end);
  }
}

function parseLock(text) {
  try {
    const lock = JSON.parse(text);
    return isRunner(lock?.runner) && (lock.job === null || isHeldJob(lock.job)) ? lock : null;
  } catch {
    return null;
  }
}

// Whether the lock with this text can be taken: null when it is held, else { job, left }, where job is the job past its limit
// that a dead runner left with processes still there, left is all that is known of its tree and sighted the pids of those seen
// alive (job is null when nothing is left to end).
function judge(text, writtenAt, { now, readTable }) {
  const free = { job: null };
  const lock = parseLock(text);
  if (!lock) return now() - writtenAt > TORN_MS ? free : null;
  let rows; // read after the lock, once, and only when it is needed
  const table = () => (rows === undefined ? (rows = readTable()) : rows);
  // What cannot be shown to have ended is running.
  const running = ({ pid, start }) => {
    if (!pidAlive(pid)) return false;
    if (!table()) return true;
    const row = table().get(pid);
    return row ? !(Math.abs(row.created - start) > START_TOLERANCE_MS) : pidAlive(pid);
  };
  if (running(lock.runner)) return null;
  const { job } = lock;
  if (!job) return free;
  const past = now() - job.start > job.limit * 1000;
  // With no pid there is nothing to look for: it is waited for as long as it was allowed to run. A start further ahead than a
  // corrected clock explains is not one to wait for.
  if (job.pid === null) return past || job.start - now() > FUTURE ? free : null;
  // The death of the job is no proof that what it started ended: only the table can say.
  if (!table()) return null;
  const tree = treeOf([job, ...(job.left ?? [])]);
  if (!walk(tree, table(), { bound: endOf(job) }).length) return free;
  const known = [...tree.values()];
  return past ? { job, left: known.map(asHeld), sighted: known.filter((p) => p.seen).map((p) => p.pid) } : null;
}

// Replaces a dead lock, under a guard file that one runner at a time can make and that holds who made it. Inside it the lock is
// read again and replaced only when it still is the dead one and the guard still is this runner's, and the takeover stands only
// when the lock read back is this runner's. The lock is never absent meanwhile, so no third runner can make its own.
// shortcut: a guard is cleared by its age, whether its maker died or only stalls. So one runner that stalls that long between
// its last check of the guard and its write lets a second one take the lock, and both go on. A runner that stalls between
// reading the age of an old guard and renaming it can also move a fresh one away; two then go on only when the maker of that
// one stalls between its check and its write for as long as another takes to enter, replace the lock and read it back.
function takeOver(file, deadText, content) {
  const guard = `${file}.takeover`;
  const maker = JSON.stringify(content.runner);
  const ours = () => fs.readFileSync(guard, 'utf8') === maker;
  try {
    fs.writeFileSync(guard, maker, { flag: 'wx' });
  } catch (e) {
    if (!BUSY.includes(e.code)) throw e;
    try {
      if (Date.now() - fs.statSync(guard).mtimeMs > GUARD_STALE_MS) {
        // Renamed first, so that what is removed is what was moved, not a guard made meanwhile under the same name.
        const old = `${guard}.${content.runner.pid}`;
        fs.renameSync(guard, old);
        fs.rmSync(old, { force: true });
      }
    } catch (again) {
      if (again.code !== 'ENOENT') throw again;
    }
    return false;
  }
  try {
    if (fs.readFileSync(file, 'utf8') !== deadText || !ours()) return false;
    writeAtomic(file, content);
    return isMine(parseLock(fs.readFileSync(file, 'utf8')), content.runner);
  } catch (e) {
    if (e.code === 'ENOENT') return false; // released or cleared meanwhile
    throw e;
  } finally {
    try {
      if (ours()) fs.rmSync(guard, { force: true });
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }
}

// Takes the lock: { job: null }, or the job of a dead runner that has to be ended first ({ job, left }), already written into
// the lock as this runner's. null when another runner is at work.
async function acquire(file, me, { now, readTable, beforeTakeover }) {
  let judged;
  let dead;
  let refused;
  for (let i = 0; i < LOCK_TRIES; i++, await nap(LOCK_NAP_MS)) {
    try {
      fs.writeFileSync(file, JSON.stringify({ runner: me, job: null }), { flag: 'wx' });
      return { job: null };
    } catch (e) {
      if (!BUSY.includes(e.code)) throw e;
      refused = e;
    }
    let text;
    let writtenAt;
    try {
      writtenAt = fs.statSync(file).mtimeMs;
      text = fs.readFileSync(file, 'utf8');
    } catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'EPERM') throw e;
      continue;
    }
    if (text !== judged) {
      judged = text;
      dead = judge(text, writtenAt, { now, readTable });
    }
    if (!dead) return null;
    beforeTakeover?.();
    if (takeOver(file, text, { runner: me, job: dead.job && { ...dead.job, left: dead.left } })) return dead;
  }
  if (judged === undefined) throw refused; // the lock can be neither made nor read
  return null;
}

function release(file, me) {
  if (isMine(parseLock(fs.readFileSync(file, 'utf8')), me)) fs.unlinkSync(file);
}

// The script of a command, or why it cannot be run. A link that leads out of tools/daily is outside it.
function scriptOf(command) {
  let script;
  try { script = fs.realpathSync(path.resolve(CHECKOUT, command[0])); } catch { return { why: 'the job script is missing' }; }
  const inside = path.relative(fs.realpathSync(path.join(CHECKOUT, 'tools', 'daily')), script);
  return inside.startsWith('..') || path.isAbsolute(inside) ? { why: 'the command is not under tools/daily/' } : { script };
}

// What the job said on its last line. Nothing else it printed is kept.
function saidBy(output) {
  const last = output.trimEnd().split('\n').pop();
  if (last.startsWith('RESULT ')) {
    try {
      const { status, summary, named, artifact } = JSON.parse(last.slice('RESULT '.length)) ?? {};
      return { status, summary, named, artifact };
    } catch { /* not JSON */ }
  }
  return failure('no valid RESULT line');
}

// Runs one job to its end or its limit: the fields of its result, plus { left, held } when processes of it are still running.
async function runJob(id, { command, limitSeconds: limit }, { home, spawnJob, record, end }) {
  if (!(Array.isArray(command) && command.length && command.every((a) => typeof a === 'string') && Number.isFinite(limit) && limit > 0)) return failure('a bad table entry');
  const { script, why } = scriptOf(command);
  if (why) return failure(why);
  const unrecorded = 'the job could not be recorded in the lock';
  const start = Date.now();
  // In the lock before it exists: a runner that dies before it can name it leaves the next one a job to wait for.
  try {
    record({ id, pid: null, start, limit });
  } catch {
    return failure(unrecorded);
  }
  let child;
  try {
    child = spawnJob(process.execPath, [script, ...command.slice(1), '--home', home], {
      cwd: CHECKOUT, shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return failure('the job could not be started');
  }
  const after = Date.now();
  const exited = new Promise((resolve) => {
    child.on('error', () => resolve({ code: null }));
    child.on('exit', (code, signal) => resolve({ code, signal }));
  });
  if (!child.pid) {
    await exited;
    return failure('the job could not be started');
  }
  let output = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (text) => { output = (output + text).slice(-OUTPUT_KEPT); });
  child.stdout.on('error', () => { output = ''; });
  const closed = new Promise((resolve) => child.once('close', resolve));
  const held = { id, pid: child.pid, start, after, limit };
  const stop = async (summary) => {
    const left = await end(held, [held], child);
    child.stdout.destroy();
    child.unref();
    return { ...failure(summary), left, held };
  };
  try {
    record(held);
  } catch {
    return stop(unrecorded);
  }
  let timer;
  const wait = (ms) => new Promise((resolve) => { timer = setTimeout(resolve, Math.min(ms, 2 ** 31 - 1), null); });
  const ended = await Promise.race([exited, wait(limit * 1000)]);
  clearTimeout(timer);
  if (!ended) return stop(`passed its limit of ${limit} s`);
  await Promise.race([closed, wait(DRAIN_MS)]);
  clearTimeout(timer);
  child.stdout.destroy();
  if (ended.code === 0) return saidBy(output);
  const failed = failure('the job ended with an error');
  const how = ended.signal ? `signal ${ended.signal}` : ended.code !== null && `exit ${ended.code}`;
  return how ? { ...failed, reason: `${failed.summary} (${how})` } : failed;
}

// Writes the result of a job and returns its status and, for a failed one, the reason the run line gives: words of the runner,
// never of the job. A failed result carries how many times it failed that day.
function save(home, id, said, at) {
  const write = ({ reason = 'reported by the job', ...fields }) => {
    const result = { schema: 1, id, at: new Date(at).toISOString(), ...fields };
    if (result.status === 'failed') {
      const prior = readResult(home, id);
      const again = prior?.status === 'failed' && new Date(prior.at).toDateString() === new Date(at).toDateString();
      result.failedToday = again ? (prior.failedToday ?? 1) + 1 : 1;
    }
    writeResult(home, result);
    return { status: result.status, reason: result.status === 'failed' ? reason : undefined };
  };
  try {
    return write(said);
  } catch (e) {
    if (!e.message.startsWith('invalid schedule result')) throw e;
    return write(failure('no valid RESULT line'));
  }
}

// The run log is the one of the home given here. The variable that says where it is goes back at once: no job sees the change.
function logLine(home, fields) {
  const before = process.env.KAIZEN_GUARD_HOME;
  process.env.KAIZEN_GUARD_HOME = path.join(home, '.claude', 'kaizen');
  try {
    logRun('daily', fields);
  } finally {
    if (before === undefined) delete process.env.KAIZEN_GUARD_HOME;
    else process.env.KAIZEN_GUARD_HOME = before;
  }
}

// One run: { code, verdict, jobs }. Everything after `say` is replaced by tests only.
export async function runDaily({
  home = os.homedir(), only = null, now = Date.now, tableFile, say = console.log,
  readTable = readProcessTable, kill = killOne, killWaitMs = KILL_WAIT_MS, spawnJob = spawn, beforeTakeover,
} = {}) {
  const began = performance.now();
  const jobs = [];
  let ended; // the job that a dead runner left and this run ended
  const root = path.resolve(home);
  const answer = (verdict, code = 0) => ({ verdict, code });
  const report = (row, said) => {
    try {
      Object.assign(row, save(root, row.id, said, now()));
      say(`${row.status} ${row.id}`);
      return true;
    } catch (e) {
      row.reason = `the result could not be written (${codeOf(e)})`;
      say(`failed ${row.id}: the result could not be written (${e.code ?? e.message})`);
      return false;
    }
  };

  const work = async () => {
    const table = loadTable(tableFile);
    if (only !== null && !(Object.hasOwn(table, only) && isJob(only, table[only]))) {
      console.error(`daily: ${only} is not a built job`);
      return answer('usage', 2);
    }
    fs.mkdirSync(stateDir(root), { recursive: true });
    const file = path.join(stateDir(root), 'runner.lock');
    const me = { pid: process.pid, start: Math.round(performance.timeOrigin) };
    const taken = await acquire(file, me, { now, readTable, beforeTakeover });
    if (!taken) {
      say('already running');
      return answer('already-running');
    }
    const record = (job) => writeAtomic(file, { runner: me, job });
    const end = (job, procs, child, sighted) => endTree(job, procs, child, { readTable, kill, waitMs: killWaitMs, note: (left) => record({ ...job, left }), sighted });
    let keep = false; // the lock stays while a process of a job is left
    try {
      if (taken.job) {
        const left = await end(taken.job, taken.left, undefined, taken.sighted);
        if (left.length) {
          keep = true;
          const summary = `passed its limit of ${taken.job.limit} s`;
          const row = { id: taken.job.id, status: 'failed', reason: summary };
          jobs.push(row);
          // One attempt is one failure: what is left gets one result, from the first run that can write it.
          if (taken.job.reported) say(`failed ${row.id}`);
          const reported = taken.job.reported || report(row, failure(summary));
          record({ ...taken.job, left, reported });
          return answer('left-running', 1);
        }
        ended = taken.job.id;
        record(null);
      }
      let reading;
      try {
        reading = ramMeasure(NEED_GB);
      } catch (e) {
        say(`cannot measure free memory, nothing started: ${e.message}`);
        return answer('memory-unknown', 1);
      }
      if (!reading.ok) {
        say(`low memory: ${reading.freeGb} GB free, needs ${NEED_GB} GB; not started`);
        return answer('low-memory');
      }
      for (const [id, entry] of Object.entries(table)) {
        if ((only !== null && id !== only) || !isJob(id, entry)) continue;
        if (only === null && !isDue(entry, readResult(root, id), now())) continue;
        const from = performance.now();
        const { left = [], held, ...said } = await runJob(id, entry, { home: root, spawnJob, record, end });
        const row = { id, status: 'failed', ms: Math.round(performance.now() - from) };
        jobs.push(row);
        keep = left.length > 0;
        const reported = report(row, said);
        if (keep) {
          record({ ...held, left, reported });
          return answer('left-running', 1);
        }
        record(null);
      }
      if (!jobs.length) {
        say('nothing due');
        return answer('nothing-due');
      }
      return jobs.some((j) => j.status === 'failed') ? answer('failed', 1) : answer('ok');
    } finally {
      if (!keep) release(file, me);
    }
  };

  let done;
  try {
    done = await work();
  } catch (e) {
    console.error(`daily: ${e.message}`);
    done = { ...answer('error', 1), reason: codeOf(e) };
  }
  logLine(root, { ms: Math.round(performance.now() - began), verdict: done.verdict, reason: done.reason, ended, jobs });
  return { ...done, jobs };
}

async function main([command, ...args]) {
  // A runner started from a git hook carries the variables of that repository, and every job would inherit them: their git
  // commands would then work there. The settings (GIT_CONFIG...) choose no repository and stay.
  for (const key of Object.keys(process.env)) if (/^GIT_(?!CONFIG)/i.test(key)) delete process.env[key];
  let home = os.homedir();
  let only = null;
  let bad = command !== 'run';
  for (let i = 0; i < args.length; i++) {
    const value = args[i + 1];
    if (!['--job', '--home'].includes(args[i]) || !value || value.startsWith('--')) bad = true;
    else if (args[i++] === '--job') only = value;
    else home = path.resolve(value);
  }
  if (bad) {
    console.error(USAGE);
    logLine(home, { ms: 0, verdict: 'usage', jobs: [] });
    return 2;
  }
  return (await runDaily({ home, only })).code;
}

if (path.resolve(fileURLToPath(import.meta.url)).toLowerCase() === path.resolve(process.argv[1] || '').toLowerCase()) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => {
    console.error(`daily: ${e.message}`);
    process.exitCode = 1;
  });
}
