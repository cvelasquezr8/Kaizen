#!/usr/bin/env node
// Runs the scheduled jobs of checks/schedule.json that are due, one after another, and writes the result of each. One runner at
// a time on the machine, whatever the profile. See README.md in this folder.
//
// Usage: node tools/daily/daily.mjs run [--job <id>] [--home <dir>]   (--job runs that one even when it is not due)
// Exit: 0 nothing failed (nothing due, already running and low memory included), 1 a job failed or the runner could not do its
// work, 2 usage error.
//
// The lock, runner.lock in the state folder, holds the runner and, while a job runs, that job: a process is known by its pid and
// its start time, so a reused pid is not taken for it. Only a process shown to descend from a job is ever ended.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDue, loadTable, readResult, stateDir, writeResult } from '../../checks/schedule.mjs';
import { logRun } from '../../hooks/lib/guard-core.mjs';
import { readProcessTable } from '../../hooks/lib/process-tree.mjs';
import { pidAlive, ramMeasure, writeAtomic } from '../memcheck/ramqueue.mjs';

const CHECKOUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const USAGE = 'usage: node tools/daily/daily.mjs run [--job <id>] [--home <dir>]';
const NEED_GB = 2;
const KILL_WAIT_MS = 60000; // how long a tree that was told to end is waited for
const START_TOLERANCE_MS = 10000; // between the start time a lock holds and the one of the process table
const TORN_MS = 60000; // a lock that cannot be understood counts as held until it is this old
const GUARD_STALE_MS = 30000; // a takeover is one read and one write
const LOCK_TRIES = 20;
const LOCK_NAP_MS = 100;
const DRAIN_MS = 1000; // a process the job left behind can hold its output open
const OUTPUT_KEPT = 1024 * 1024; // only the last line is read
const BUSY = ['EEXIST', 'EPERM', 'EACCES'];

const nap = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isProcess = (p) => Number.isInteger(p?.pid) && p.pid > 1 && Number.isFinite(p.start);
const isHeldJob = (j) => isProcess(j) && /^F\d+$/.test(j.id) && j.limit > 0 && (j.left === undefined || (Array.isArray(j.left) && j.left.every(isProcess)));
const isJob = (entry) => entry?.state === 'built' && entry.kind === 'job';
const failure = (summary) => ({ status: 'failed', summary, named: [], artifact: null });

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

// Ends `procs` and everything shown to descend from them, by parent and creation time, and waits until the process table has
// none of it. `child` is the job when this runner started it: until its exit is seen its pid cannot belong to anything else,
// and after that whatever has the pid is not the job. A process whose creation time the table hides counts as still there,
// and is never ended: nothing shows it is the one. With no table only `child` is ended.
// Returns what is left, as [{ pid, start }]: everything it was given when the table cannot say.
async function endTree(procs, child, { readTable, kill, waitMs }) {
  const tree = new Map(procs.map(({ pid, start }) => [pid, { pid, start, exact: false, until: Infinity }]));
  const running = () => !!child && child.exitCode === null && child.signalCode === null;
  const same = (p, row) => !!row && !(p.pid === child?.pid && !running())
    && (p.exact ? row.created === p.start : !(Math.abs(row.created - p.start) > START_TOLERANCE_MS));
  const look = () => {
    const rows = readTable();
    if (!rows) return null;
    const readAt = Date.now();
    for (const p of tree.values()) {
      const row = rows.get(p.pid);
      if (!same(p, row)) p.until = Math.min(p.until, readAt);
      else if (Number.isFinite(row.created)) Object.assign(p, { start: row.created, exact: true });
    }
    for (let grew = true; grew; ) {
      grew = false;
      for (const [pid, row] of rows) {
        const parent = !tree.has(pid) && tree.get(row.ppid);
        // A child is not older than its parent. Of a parent that is gone, it was made before the parent was seen gone, and
        // before the process that has that pid now.
        if (!parent || !(row.created >= parent.start - (parent.exact ? 0 : 1000) && row.created <= parent.until)) continue;
        const holder = rows.get(row.ppid);
        if (holder && !same(parent, holder) && !(row.created < holder.created)) continue;
        tree.set(pid, { pid, start: row.created, exact: true, until: Infinity });
        grew = true;
      }
    }
    return [...tree.values()].filter((p) => same(p, rows.get(p.pid)));
  };
  const end = ({ pid, exact }) => { if (pid !== process.pid && (exact || (pid === child?.pid && running()))) kill(pid); };
  const giveUp = Date.now() + waitMs;
  let left = look();
  // The job first, so that it starts nothing more, then everything the look showed under it.
  if (running()) end(child);
  left?.forEach((p) => { if (p.pid !== child?.pid) end(p); });
  for (;;) {
    await nap(200);
    const seen = look();
    if (seen) {
      left = seen;
      if (!seen.length) return [];
    }
    if (Date.now() >= giveUp) return (left?.length ? left : procs).map(({ pid, start }) => ({ pid, start }));
    seen?.forEach(end);
  }
}

function parseLock(text) {
  try {
    const lock = JSON.parse(text);
    return isProcess(lock?.runner) && (lock.job === null || isHeldJob(lock.job)) ? lock : null;
  } catch {
    return null;
  }
}

// Whether the lock with this text can be taken: null when it is held, else { job, left }, where job is the job past its limit
// that a dead runner left and left its processes still running (job is null when nothing is left to end).
function judge(text, writtenAt, { now, readTable }) {
  const free = { job: null };
  const lock = parseLock(text);
  if (!lock) return now() - writtenAt > TORN_MS ? free : null;
  let rows; // read after the lock, and only when a pid of it exists
  // What cannot be shown to have ended is running.
  const running = ({ pid, start }) => {
    if (!pidAlive(pid)) return false;
    if (rows === undefined) rows = readTable();
    if (!rows) return true;
    const row = rows.get(pid);
    return row ? !(Math.abs(row.created - start) > START_TOLERANCE_MS) : pidAlive(pid);
  };
  if (running(lock.runner)) return null;
  const left = lock.job ? (lock.job.left ?? [lock.job]).filter(running) : [];
  if (!left.length) return free;
  if (now() - lock.job.start <= lock.job.limit * 1000 || !rows) return null;
  return { job: lock.job, left: left.map(({ pid, start }) => ({ pid, start })) };
}

// Replaces a dead lock, under a guard file that one runner at a time can make: inside it the lock is read again and replaced
// only when it still is the dead one. The lock is never absent meanwhile, so no third runner can make its own.
// shortcut: a guard abandoned by a runner that died inside it is cleared by age, so two runners clearing it at once could both
// enter; that takes a crash within a few microseconds of code and then two runners in the same instant.
function takeOver(file, deadText, content) {
  const guard = `${file}.takeover`;
  try {
    fs.closeSync(fs.openSync(guard, 'wx'));
  } catch (e) {
    if (!BUSY.includes(e.code)) throw e;
    try {
      if (Date.now() - fs.statSync(guard).mtimeMs > GUARD_STALE_MS) fs.rmSync(guard, { force: true });
    } catch (again) {
      if (again.code !== 'ENOENT') throw again;
    }
    return false;
  }
  try {
    if (fs.readFileSync(file, 'utf8') !== deadText) return false;
    writeAtomic(file, content);
    return true;
  } catch (e) {
    if (e.code === 'ENOENT') return false; // released meanwhile
    throw e;
  } finally {
    fs.rmSync(guard, { force: true });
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
  const lock = parseLock(fs.readFileSync(file, 'utf8'));
  if (lock?.runner.pid === me.pid && lock.runner.start === me.start) fs.unlinkSync(file);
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
  if (!(Array.isArray(command) && command.length && command.every((a) => typeof a === 'string') && limit > 0)) return failure('a bad table entry');
  const { script, why } = scriptOf(command);
  if (why) return failure(why);
  const start = Date.now();
  let child;
  try {
    child = spawnJob(process.execPath, [script, ...command.slice(1), '--home', home], {
      cwd: CHECKOUT, shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return failure('the job could not be started');
  }
  const exited = new Promise((resolve) => {
    child.on('error', () => resolve({ code: null }));
    child.on('exit', (code) => resolve({ code }));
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
  const held = { id, pid: child.pid, start, limit };
  const stop = async (summary) => {
    const left = await end([held], child);
    child.stdout.destroy();
    child.unref();
    return { ...failure(summary), left, held };
  };
  try {
    record(held);
  } catch {
    return stop('the job could not be recorded in the lock');
  }
  let timer;
  const after = (ms) => new Promise((resolve) => { timer = setTimeout(resolve, Math.min(ms, 2 ** 31 - 1), null); });
  const ended = await Promise.race([exited, after(limit * 1000)]);
  clearTimeout(timer);
  if (!ended) return stop(`passed its limit of ${limit} s`);
  await Promise.race([closed, after(DRAIN_MS)]);
  clearTimeout(timer);
  child.stdout.destroy();
  return ended.code === 0 ? saidBy(output) : failure('the job ended with an error');
}

// Writes the result of a job and returns its status. A failed one carries how many times it failed that day.
function save(home, id, said, at) {
  const write = (fields) => {
    const result = { schema: 1, id, at: new Date(at).toISOString(), ...fields };
    if (result.status === 'failed') {
      const prior = readResult(home, id);
      const again = prior?.status === 'failed' && new Date(prior.at).toDateString() === new Date(at).toDateString();
      result.failedToday = again ? (prior.failedToday ?? 1) + 1 : 1;
    }
    writeResult(home, result);
    return result.status;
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
  const root = path.resolve(home);
  const end = (procs, child) => endTree(procs, child, { readTable, kill, waitMs: killWaitMs });
  const answer = (verdict, code = 0) => ({ verdict, code });
  const report = (row, said) => {
    try {
      row.status = save(root, row.id, said, now());
      say(`${row.status} ${row.id}`);
    } catch (e) {
      say(`failed ${row.id}: the result could not be written (${e.code ?? e.message})`);
    }
  };

  const work = async () => {
    const table = loadTable(tableFile);
    if (only !== null && !(Object.hasOwn(table, only) && isJob(table[only]))) {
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
    let keep = false; // the lock stays while a process of a job is left
    try {
      if (taken.job) {
        const left = await end(taken.left);
        if (left.length) {
          keep = true;
          record({ ...taken.job, left });
          const row = { id: taken.job.id, status: 'failed' };
          jobs.push(row);
          report(row, failure(`passed its limit of ${taken.job.limit} s`));
          return answer('left-running', 1);
        }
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
        if ((only !== null && id !== only) || !isJob(entry)) continue;
        if (only === null && !isDue(entry, readResult(root, id), now())) continue;
        const from = performance.now();
        const { left = [], held, ...said } = await runJob(id, entry, { home: root, spawnJob, record, end });
        const row = { id, status: 'failed', ms: Math.round(performance.now() - from) };
        jobs.push(row);
        keep = left.length > 0;
        report(row, said);
        if (keep) {
          record({ ...held, left });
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
    done = answer('error', 1);
  }
  logLine(root, { ms: Math.round(performance.now() - began), verdict: done.verdict, jobs });
  return { ...done, jobs };
}

async function main([command, ...args]) {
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
