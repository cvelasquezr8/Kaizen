#!/usr/bin/env node
// Machine-wide queue for heavy work (test runs, builds, subagent launches), shared by every Claude session on this
// machine. Free memory is a shared resource: when several sessions start heavy work at once, each one sees enough memory,
// all start, and together they run the machine out. A heavy call takes a ticket and waits its turn; only the first eligible
// waiter is admitted, and only when memory is enough and the previous admission has had time to allocate its memory.
// The order is by arrival unless the session turns (turns.mjs) say otherwise. A session runs one suite at a time, and the memory
// of jobs just admitted is held back from the next reading, because a job that just started has not allocated it yet.
// A full suite wants the machine: its ticket is marked suite, and while it waits or runs, other shell work and other sessions'
// launches are not admitted (admission). A suite that memory alone has held back for 5 minutes stops counting until its memory is enough.
//
// Usage: node ramqueue.mjs --status [--json]             (held leases, waiters and who has the suite turn)
//        node ramqueue.mjs --wait-suite [--every <s>]    (looks every 15 s; ends when two looks in a row find no suite)
//
// Queue = one JSON file per ticket (<id>.json) plus meta.json (the time of the last admission) in <queue home>/ramqueue. The
// queue home is shared by every profile: ~/.claude/kaizen, or KAIZEN_GUARD_HOME when it is set.
// Every mutation runs under an exclusive lock file taken with openSync(..., 'wx'); a lock older than 10 s is stale.
// The lock is never held across a memory measurement: the head-of-line waiter checks its turn under the lock, measures
// outside it, then checks its turn again under the lock before it is admitted (and never after its deadline).
// A ticket never keeps the command line, only the keyword the hook matched (for example "npm test") and the tool name.
// A ticket ends by release (a foreground lease, by tool_use_id), by admission (a subagent launch holds no lease), or by
// expiry, which is pruned on every operation: its owner (the Claude process above the hook) is gone; a waiting ticket's hook
// process is gone or it stopped sending its heartbeat (every poll) for max(30 s, 6 polls); it outlived its ttl (waiting 15 min,
// background lease 30 min, foreground lease 2 h); or a time it holds is in the future (a clock that moved back must not freeze
// the queue). A waiting suite has no ttl; a held one also ends with its hook process (the suite runner) or 40 min after it was
// admitted or last renewed. A file that is not a valid ticket (bad JSON, wrong shape, a ttl over the longest lease, a waiter
// or a suite without an integer hookPid) is removed; a file that cannot be read for another reason is skipped and kept (a busy
// one is read again first, for up to 200 ms per look).
// Nothing here kills a process. Callers fail open: a queue error must never block work.
// Test-only environment (read only when KAIZEN_GUARD_TEST=1, as in guard-core): KAIZEN_RAMQUEUE_GRACE_MS (grace),
// KAIZEN_RAMQUEUE_POLL_MS (poll interval), KAIZEN_RAMQUEUE_OWNER_PID (a pid, or "none"), KAIZEN_MEMCHECK_DEADLINE_MS (a shorter
// wait budget; never longer than 540 s), KAIZEN_MEMCHECK_EARLY_STOP_MS (replaces the 120 s early stop), KAIZEN_RAMQUEUE_USER_HOME
// (turns.mjs), KAIZEN_MEMCHECK_FAKE_FREE_GB or KAIZEN_MEMCHECK_FAKE_FREE_FILE (a file holding the number, or the word error for a
// failing measurement): a fixed free-memory reading instead of a real measurement.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { measure, takeSnapshot } from './memcheck.mjs';
import { FUTURE_SLACK_MS, clip, pauseOf, pidAlive, queueHome, readTurns, turnOrder, turnsFile } from './turns.mjs';

export { pidAlive };

export const GRACE_MS = 20000; // a just-admitted job has not allocated its memory yet: the next admission waits this long
export const POLL_MS = 5000;
export const WAIT_BUDGET_MS = 540000; // the hook timeout is 600 s: budget + one 10 s reading + a lock wait must fit under it
export const TTL_WAITING_MS = 15 * 60 * 1000;
export const TTL_BACKGROUND_MS = 30 * 60 * 1000;
export const TTL_FOREGROUND_MS = 2 * 60 * 60 * 1000;
// How long a lease counts as "just admitted". Until then the job may not have allocated its memory, so its need is held back from
// the next reading; after it the memory is in the measurement, and holding it back would count it twice. A background lease also
// blocks its own session only this long, because it outlives its process for up to its ttl.
export const RECENT_LEASE_MS = 5 * 60 * 1000;
export const TTL_SUITE_MS = 40 * 60 * 1000; // a held suite ends this long after its admission or last renewal
export const SUITE_STEP_OVER_MS = 5 * 60 * 1000; // a waiting suite that memory alone held back this long stops counting
export const WAIT_SUITE_EVERY_MS = 15000;
const WAIT_SUITE_CONFIRM_MS = 1000; // the second look that says free comes this long after the first, or --every when shorter
// A foreground lease blocks its own session this long. A call rejected after it was admitted may never fire the release hook, and
// its leftover lease must not hold the session for the whole ttl. It is above the default 10 minute limit of a foreground command.
export const FOREGROUND_BLOCK_MS = 15 * 60 * 1000;
const RENEW_AFTER_MS = 60000; // a younger kept lease stays as it is: quick jobs would restart the others' grace window at each one
export const EARLY_STOP_MS = 120000; // with nobody coordinating, a shortage this long ends the wait so that coordination starts
export const LOCK_WAIT_MS = 3000;
const LOCK_STALE_MS = 10000;
const HEARTBEAT_MIN_MS = 30000;
const OWNER_NAME = /^claude(\.exe)?$/i;
const SUBAGENT_TOOLS = new Set(['Agent', 'Task']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
const FLOAT_ERROR_GB = 1e-9; // the reserved amount is a sum of decimals
// A rename over a file that another process is reading can be refused for a moment (Windows): these waits add up to 500 ms, far
// below the age at which a lock counts as stale.
const RENAME_RETRY_MS = [10, 20, 40, 80, 150, 200];
const BUSY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
// A ticket file that another program holds for a moment is read again. These waits add up to 200 ms for one look over all the
// files together, because a look runs under the lock.
const BUSY_READ_MS = [10, 20, 40, 60, 70];

const testSwitch = () => process.env.KAIZEN_GUARD_TEST === '1';
const testNumber = (name, env = process.env) => (env.KAIZEN_GUARD_TEST === '1' && /^\d+$/.test(env[name] ?? '') ? Number(env[name]) : undefined);
export const graceMs = () => testNumber('KAIZEN_RAMQUEUE_GRACE_MS') ?? GRACE_MS;
export const pollMs = () => testNumber('KAIZEN_RAMQUEUE_POLL_MS') ?? POLL_MS;
export const waitBudgetMs = (env = process.env) => Math.min(testNumber('KAIZEN_MEMCHECK_DEADLINE_MS', env) ?? WAIT_BUDGET_MS, WAIT_BUDGET_MS);
export const heartbeatLimitMs = (poll = pollMs()) => Math.max(HEARTBEAT_MIN_MS, 6 * poll);
export const earlyStopMs = (env = process.env) => testNumber('KAIZEN_MEMCHECK_EARLY_STOP_MS', env) ?? EARLY_STOP_MS;
export const queueDir = () => path.join(queueHome(), 'ramqueue');
// The turns file of a queue folder sits next to it, never inside it.
const turnsOf = (dir, at) => readTurns(turnsFile(path.dirname(dir)), at).sessions;
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
export const sleep = sleepSync;

// Pure: the nearest ancestor of startPid named claude (claude.exe on Windows), from a process list of { pid, ppid, name }.
// null when there is none, the chain is broken, or it loops.
export function ownerPidOf(procs, startPid, pattern = OWNER_NAME) {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const seen = new Set();
  let cur = byPid.get(startPid);
  while (cur && !seen.has(cur.pid)) {
    seen.add(cur.pid);
    const parent = byPid.get(cur.ppid);
    if (!parent) return null;
    if (pattern.test(parent.name ?? '')) return parent.pid;
    cur = parent;
  }
  return null;
}

// The Claude process above this hook, or null (then only the ttl expires its lease). Never throws.
export function findOwnerPid(deadline = Infinity) {
  if (testSwitch() && process.env.KAIZEN_RAMQUEUE_OWNER_PID) {
    return /^\d+$/.test(process.env.KAIZEN_RAMQUEUE_OWNER_PID) ? Number(process.env.KAIZEN_RAMQUEUE_OWNER_PID) : null;
  }
  try {
    return ownerPidOf(takeSnapshot(deadline).procs, process.pid);
  } catch {
    return null;
  }
}

// The fixed test reading: a number, the word "error" (also when the file cannot be read), or undefined when none is set.
function fixedReading() {
  if (!testSwitch()) return undefined;
  const file = process.env.KAIZEN_MEMCHECK_FAKE_FREE_FILE;
  let raw;
  try {
    raw = file ? fs.readFileSync(file, 'utf8').trim() : process.env.KAIZEN_MEMCHECK_FAKE_FREE_GB;
  } catch {
    return 'error';
  }
  return raw !== undefined && (/^\d+(\.\d+)?$/.test(raw) || raw === 'error') ? raw : undefined;
}

// True when a measurement runs real commands (and so needs its time), false when a fixed test reading replaces it.
export const usesRealMeasure = () => fixedReading() === undefined;

// One memory reading, as memcheck's measure() returns it. A fixed reading replaces it in tests.
export function ramMeasure(needGb, deadline = Infinity) {
  const raw = fixedReading();
  if (raw === 'error') throw new Error('measurement error: fixed test reading failed');
  if (raw !== undefined) {
    const freeGb = Number(raw);
    return { ok: freeGb >= needGb, measure: 'fixed test reading', freeGb, totalGb: freeGb, needGb, orphans: [], top: [{ pid: process.pid, name: 'node', mb: 1 }] };
  }
  return measure(needGb, deadline);
}

// ---- pure rules -----------------------------------------------------------------------------------------------------

const byAge = (a, b) => a.enqueuedAt - b.enqueuedAt || (a.id < b.id ? -1 : 1);
const isSuite = (t) => t.suite === true;
const steppedOver = (t, now) => isSuite(t) && t.admittedAt == null && Number.isFinite(t.memorySince) && now - t.memorySince >= SUITE_STEP_OVER_MS;

// Who has the suite turn: the held suite ticket or null, and the waiting ones that count, in their order. A waiting suite does not
// count while its session is paused, or once memory alone has held it back for SUITE_STEP_OVER_MS.
export function suiteTurn(tickets, turns = [], now = Date.now()) {
  const order = turnOrder(turns);
  const suites = tickets.filter(isSuite);
  return {
    held: heldOf(suites)[0] ?? null,
    waiting: suites.filter((t) => t.admittedAt == null && !pauseOf(turns, t.session) && !steppedOver(t, now))
      .sort((a, b) => order(a, b) || byAge(a, b)),
  };
}

// The waiting order: the suites that count go first, then the rest; in each the session turns, then arrival. With no turns and no
// suite it is plain FIFO.
export function waitingOf(tickets, turns = [], now = Date.now()) {
  const order = turnOrder(turns);
  const suites = suiteTurn(tickets, turns, now).waiting;
  const rest = tickets.filter((t) => t.admittedAt == null && !suites.includes(t)).sort((a, b) => order(a, b) || byAge(a, b));
  return [...suites, ...rest];
}
export const heldOf = (tickets) => tickets.filter((t) => t.admittedAt != null).sort((a, b) => a.admittedAt - b.admittedAt);

// keptOutBy: the suite that keeps this waiting ticket out, or null. The held one decides, else the first that waits and counts.
// A suite waits for a held one, and for the suites before it unless it stopped counting. A session with the turn does its other work
// as if there were no suite, and the session of the deciding suite may launch agents.
export function keptOutBy({ held, waiting }, t, turns, now) {
  const first = held ?? waiting[0];
  if (!first || first === t) return null;
  if (isSuite(t)) return held ?? (steppedOver(t, now) ? null : first);
  if (turns.find((e) => e.session === t.session)?.state === 'turn') return null;
  if (SUBAGENT_TOOLS.has(t.tool) && t.session && t.session === first.session) return null;
  return first;
}

// Since when a suite has the turn, or waits for it. A renewal moves admittedAt, so the time of the grant has a field of its own; a
// ticket that an older copy admitted has none.
export const suiteSince = (t) => t.grantedAt ?? t.admittedAt ?? t.enqueuedAt;

// Pure: why a ticket is expired, or null. A waiting ticket also dies with its own hook process (it was interrupted) and when its
// heartbeat stops (a reused pid cannot keep it alive). A waiting suite has no ttl: it keeps its place as long as it lives. A held
// suite also dies with its hook process, the suite runner. Any time later than now is invalid.
export function expiryOf(t, now, isAlive = pidAlive, poll = pollMs()) {
  const ahead = now + FUTURE_SLACK_MS;
  if (t.enqueuedAt > ahead || (t.admittedAt ?? 0) > ahead || (t.heartbeatAt ?? 0) > ahead) return 'future';
  if (t.ownerPid != null && !isAlive(t.ownerPid)) return 'owner-gone';
  if (t.admittedAt == null) {
    if (t.hookPid != null && !isAlive(t.hookPid)) return 'hook-gone';
    if (now - (t.heartbeatAt ?? t.enqueuedAt) > heartbeatLimitMs(poll)) return 'heartbeat';
    if (isSuite(t)) return null;
  } else if (isSuite(t) && t.hookPid != null && !isAlive(t.hookPid)) return 'hook-gone';
  if (now - (t.admittedAt ?? t.enqueuedAt) > t.ttlMs) return 'ttl';
  return null;
}

const shellLeases = (tickets) => tickets.filter((t) => t.admittedAt != null && SHELL_TOOLS.has(t.tool));

// One suite per session: a shell waiter is held while a shell lease of its own session still counts. Launches are never held, and
// tickets without a session id are not one session.
const sessionBusy = (tickets, t, now) => Boolean(t.session) && SHELL_TOOLS.has(t.tool)
  && shellLeases(tickets).some((l) => l.session === t.session && now - l.admittedAt < (l.background ? RECENT_LEASE_MS : FOREGROUND_BLOCK_MS));

// Pure: the memory held back for jobs admitted too recently to show in a measurement: the shell leases, and a held suite whatever
// its tool.
export const reservedGb = (tickets, now) => tickets
  .filter((t) => t.admittedAt != null && (isSuite(t) || SHELL_TOOLS.has(t.tool)) && now - t.admittedAt < RECENT_LEASE_MS)
  .reduce((sum, t) => sum + t.needGb, 0);

// Pure: a reading judged with the reservation taken off the exact free amount (freeGb is rounded for the messages: 11.96 GB shows
// as 12). measuredOk keeps the verdict on the measurement alone: memory held back for a job that just started refuses an admission
// but is not a shortage.
export function withReservation(reading, needGb, reserved) {
  if (!reserved) return reading;
  const left = Math.max(0, (reading.freeExactGb ?? reading.freeGb) - reserved);
  return { ...reading, ok: reading.ok === true && (!Number.isFinite(left) || left >= needGb - FLOAT_ERROR_GB), measuredOk: reading.ok === true, reservedGb: reserved };
}

// Pure: when the shortage seen by the head-of-line waiter began, or null. A measurement that is enough on its own, or losing the head
// of the line, ends it; an attempt with no reading leaves it as it was.
export function lowSinceAfter(since, { why, reading }, now) {
  if (why === 'queue' || why === 'session' || why === 'suite' || reading?.ok === true || reading?.measuredOk === true) return null;
  return reading ? since ?? now : since;
}

// Pure: may this ticket be admitted now? memoryOk is true or false after a measurement, null when not measured.
// Order: held already, paused, kept out by a suite (by is its ticket), first eligible waiter (turns, then arrival), grace since the
// latest admission of any ticket (meta keeps it after a subagent ticket is gone), then memory. A suite goes before ordinary
// tickets and no lease of its session holds it. why: held | gone | paused | suite | session | queue | grace | unmeasured |
// memory | ok. turns are the live entries of the turns file.
export function admission(tickets, meta, id, { now, graceMs: grace = GRACE_MS, memoryOk = null, turns = [] }) {
  const me = tickets.find((t) => t.id === id);
  if (!me) return { admit: false, why: 'gone' };
  if (me.admittedAt != null) return { admit: true, why: 'held', position: 0 };
  // A suite that stopped counting is skipped for the others; its own attempts still see it.
  const waiting = waitingOf(tickets, turns, now).filter((t) => t === me || !steppedOver(t, now));
  const position = waiting.findIndex((t) => t.id === id) + 1;
  const pause = pauseOf(turns, me.session);
  if (pause) return { admit: false, why: 'paused', position, pause };
  const suite = suiteTurn(tickets, turns, now);
  const by = keptOutBy(suite, me, turns, now);
  if (by) return { admit: false, why: 'suite', position, by };
  // A waiter that is not eligible is stepped over: it never holds back the tickets behind it. Only suites hold back a suite.
  if (!isSuite(me)) {
    const head = waiting.find((t) => !isSuite(t) && !pauseOf(turns, t.session) && !sessionBusy(tickets, t, now) && !keptOutBy(suite, t, turns, now));
    if (head !== me) return { admit: false, why: sessionBusy(tickets, me, now) ? 'session' : 'queue', position };
  }
  const last = Math.max(meta?.lastAdmittedAt ?? 0, ...tickets.map((t) => t.admittedAt ?? 0));
  if (now - last < grace) return { admit: false, why: 'grace', position, graceLeftMs: grace - (now - last) };
  if (memoryOk === null) return { admit: false, why: 'unmeasured', position };
  return memoryOk ? { admit: true, why: 'ok', position } : { admit: false, why: 'memory', position };
}

// admission, and, beside a suite that keeps the ticket out, the number of suites that go before it, from the same tickets: the held
// one, and the waiting ones ahead of it, which are all that count when it is not one of them.
function judge(tickets, meta, id, options) {
  const a = admission(tickets, meta, id, options);
  if (!a.by) return a;
  const { held, waiting } = suiteTurn(tickets, options.turns, options.now);
  const place = waiting.findIndex((t) => t.id === id);
  return { ...a, ahead: (held ? 1 : 0) + (place < 0 ? waiting.length : place) };
}

// ---- storage --------------------------------------------------------------------------------------------------------

// Runs fn under the queue lock. Throws when the directory is unusable or the lock cannot be taken in time.
// write and beforeBreak are test seams: the function that writes the owner token, and a hook called after a lock was judged stale
// and before the breaker is taken (where another process can replace the lock).
export function withLock(dir, fn, { waitMs = LOCK_WAIT_MS, staleMs = LOCK_STALE_MS, write = fs.writeSync, beforeBreak } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, 'queue.lock');
  const owner = `${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  const giveUp = Date.now() + waitMs;
  let fd;
  while (fd === undefined) {
    try {
      fd = fs.openSync(lock, 'wx');
    } catch (e) {
      if (!['EEXIST', 'EPERM', 'EACCES'].includes(e.code)) throw e;
      breakIfStale(lock, staleMs, beforeBreak);
      if (Date.now() > giveUp) throw new Error('cannot lock the RAM queue: timed out');
      sleepSync(5 + Math.floor(Math.random() * 15));
      continue;
    }
    try {
      write(fd, owner);
    } catch (e) {
      // An empty lock nobody owns would block everyone for 10 s: close it and take it away before reporting.
      try { fs.closeSync(fd); } catch { /* already closed */ }
      try { fs.rmSync(lock, { force: true }); } catch { /* nothing to remove */ }
      throw e;
    }
  }
  try {
    return fn();
  } finally {
    fs.closeSync(fd);
    try { if (fs.readFileSync(lock, 'utf8') === owner) fs.rmSync(lock, { force: true }); } catch { /* the lock was broken meanwhile */ }
  }
}

// A lock left by a crashed process is broken under a breaker lock (queue.lock.break, taken with 'wx'), so only one process breaks
// at a time and the lock path is never empty for a live lock: no rename, no put-back. With the breaker held the lock is read again,
// and it is unlinked only if it is still the same stale file (same content and mtime); a lock replaced meanwhile is live and stays.
// If the breaker is already taken, nobody breaks here: the caller goes back to the normal acquire loop.
// A breaker older than staleMs is itself stale (its process died) and is removed with a plain unlink; two crashes in a row inside
// that window are the one case this does not cover.
function breakIfStale(lock, staleMs, beforeBreak) {
  const breaker = `${lock}.break`;
  try {
    const seen = fs.statSync(lock);
    if (Date.now() - seen.mtimeMs <= staleMs) return;
    const content = fs.readFileSync(lock, 'utf8');
    if (beforeBreak) beforeBreak();
    let fd;
    try {
      fd = fs.openSync(breaker, 'wx');
    } catch {
      try { if (Date.now() - fs.statSync(breaker).mtimeMs > staleMs) fs.rmSync(breaker, { force: true }); } catch { /* released meanwhile */ }
      return;
    }
    try {
      if (fs.statSync(lock).mtimeMs === seen.mtimeMs && fs.readFileSync(lock, 'utf8') === content) fs.rmSync(lock, { force: true });
    } finally {
      fs.closeSync(fd);
      fs.rmSync(breaker, { force: true });
    }
  } catch { /* released or broken by another process meanwhile */ }
}

const ticketFile = (dir, id) => path.join(dir, `${id}.json`);
const finite = (n) => Number.isFinite(n);
// A ticket this module could have written: a ttl no longer than the longest lease, an integer hookPid while waiting and, for a
// suite, admitted too.
const validTicket = (t, id) => t && typeof t === 'object' && !Array.isArray(t) && t.id === id
  && finite(t.enqueuedAt) && finite(t.needGb) && finite(t.ttlMs) && t.ttlMs > 0 && t.ttlMs <= TTL_FOREGROUND_MS
  && (t.admittedAt == null || finite(t.admittedAt)) && (t.heartbeatAt == null || finite(t.heartbeatAt))
  && ((t.admittedAt != null && !isSuite(t)) || Number.isInteger(t.hookPid));

export function writeAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      if (!BUSY_CODES.has(e.code) || attempt === RENAME_RETRY_MS.length) {
        try { fs.rmSync(tmp, { force: true }); } catch { /* the rename error is the one to report */ }
        throw e;
      }
      sleepSync(RENAME_RETRY_MS[attempt]);
    }
  }
}

// Every ticket file that parses and has the right shape. With repair, a file that is not valid JSON or not a valid ticket is
// removed; a file that cannot be read for any other reason is skipped and stays. A busy one is read again first: leaving out a
// held suite would let a second one in. readFile and pause are test seams.
export function readTickets(dir, { repair = false, readFile = fs.readFileSync, pause = sleepSync } = {}) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  const tickets = [];
  let waits = 0; // the steps of BUSY_READ_MS used by the files of this look
  for (const name of names) {
    if (!name.endsWith('.json') || name === 'meta.json') continue;
    const file = path.join(dir, name);
    let text;
    for (;;) {
      try {
        text = readFile(file, 'utf8');
        break;
      } catch (e) {
        if (!BUSY_CODES.has(e.code) || waits === BUSY_READ_MS.length) break;
        pause(BUSY_READ_MS[waits++]);
      }
    }
    if (text === undefined) continue; // removed meanwhile, or still busy: never a reason to delete it
    try {
      const t = JSON.parse(text);
      if (!validTicket(t, name.slice(0, -5))) throw new Error('not a ticket');
      tickets.push(t);
    } catch {
      if (repair) fs.rmSync(file, { force: true });
    }
  }
  return tickets;
}

// The last admission time; a time in the future is invalid: it reads as none and, with repair (under the lock), is reset to null.
function readMeta(dir, at, repair = false) {
  let m;
  try {
    m = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
  } catch {
    return { lastAdmittedAt: 0 };
  }
  if (!finite(m?.lastAdmittedAt)) return { lastAdmittedAt: 0 };
  if (m.lastAdmittedAt > at + FUTURE_SLACK_MS) {
    if (repair) writeAtomic(path.join(dir, 'meta.json'), { lastAdmittedAt: null });
    return { lastAdmittedAt: 0 };
  }
  return m;
}

// Under the lock: removes expired tickets and returns the live ones.
function pruned(dir, now, isAlive) {
  const live = [];
  for (const t of readTickets(dir, { repair: true })) {
    if (expiryOf(t, now, isAlive)) fs.rmSync(ticketFile(dir, t.id), { force: true });
    else live.push(t);
  }
  return live;
}

// Adds a waiting ticket, younger than every ticket already in the queue. fields: session, cwd, toolUseId, tool, command (the
// matched keyword, never a command line), needGb, ownerPid, hookPid (this process when not given), background, suite (kept only
// when it is true) and arrivedAt (of a suite only: the first arrival of the same run, and the ticket keeps that place). Returns the
// ticket.
export function enqueue(fields, { dir = queueDir(), now = Date.now, isAlive = pidAlive } = {}) {
  return withLock(dir, () => {
    const at = now();
    const tickets = pruned(dir, at, isAlive); // a ticket with a time in the future is gone, so no arrival order is inherited from it
    const suite = fields.suite === true;
    const back = suite && Number.isFinite(fields.arrivedAt) && fields.arrivedAt <= at;
    const enqueuedAt = back ? fields.arrivedAt : Math.max(at, ...tickets.map((t) => t.enqueuedAt + 1));
    const id = `${String(enqueuedAt).padStart(15, '0')}-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
    const ticket = {
      id,
      session: clip(fields.session, 80),
      cwd: clip(fields.cwd, 300),
      toolUseId: typeof fields.toolUseId === 'string' ? fields.toolUseId : null,
      tool: clip(fields.tool, 40),
      command: clip(fields.command, 120),
      needGb: Number(fields.needGb),
      ownerPid: Number.isInteger(fields.ownerPid) ? fields.ownerPid : null,
      hookPid: Number.isInteger(fields.hookPid) ? fields.hookPid : process.pid,
      background: fields.background === true,
      enqueuedAt,
      heartbeatAt: back ? at : enqueuedAt,
      admittedAt: null,
      // No ttl is judged for a waiting suite. An older copy of this file does judge it, so it gets the longest one it accepts.
      ttlMs: suite ? TTL_FOREGROUND_MS : TTL_WAITING_MS,
      ...(suite ? { suite } : {}),
    };
    writeAtomic(ticketFile(dir, id), ticket);
    return ticket;
  });
}

// One admission attempt for a waiting ticket; every attempt also refreshes the ticket's heartbeat. Returns
// { admitted, why, position?, reading?, error?, pause?, by?, ahead? } (ahead comes with by: the suites that go before). A ticket
// whose session is paused is removed (why 'paused'). A waiting
// suite holds memorySince, the time since which it has been short of memory: a memory refusal starts or keeps it; a reading that is
// enough on its own (even if the reservation refuses it), another suite in its way, a pause or its admission ends it; a look with
// no verdict on memory (grace, a deadline, a failed measurement) leaves it as it was. A stepped over suite measures in the grace
// window too, or a job always entering could keep it from ever measuring: it is not admitted there, but its reading counts.
// measure(needGb) returns { ok, ... } or throws; a throw comes back as why 'measure-error' with the error, so the caller
// decides whether to keep waiting or to fail open. deadline (absolute ms) is the end of the caller's budget: an attempt at or
// after it, or a measurement that ends after it, never admits (why 'deadline'). A queue failure (lock, filesystem) throws.
// withdrawn() is asked under the lock right before an admission is committed: when it says true, the call will never run, so its
// ticket is removed and no turn is taken (why 'withdrawn'). It must not throw.
export function tryAdmit(id, { dir = queueDir(), now = Date.now, isAlive = pidAlive, graceMs: grace = graceMs(), measure: take = ramMeasure, deadline = Infinity, withdrawn = () => false } = {}) {
  const first = withLock(dir, () => {
    const at = now();
    const tickets = pruned(dir, at, isAlive);
    const me = tickets.find((t) => t.id === id);
    const a = judge(tickets, readMeta(dir, at, true), id, { now: at, graceMs: grace, turns: turnsOf(dir, at) });
    if (me && me.admittedAt == null) writeAtomic(ticketFile(dir, id), { ...me, heartbeatAt: at, ...(isSuite(me) && a.why === 'suite' ? { memorySince: undefined } : {}) });
    if (a.why === 'paused') fs.rmSync(ticketFile(dir, id), { force: true });
    return { a, me, at };
  });
  if (first.a.why === 'gone') throw new Error('the RAM queue ticket is gone');
  if (first.a.admit) return { admitted: true, why: first.a.why };
  if (first.a.why !== 'unmeasured' && !(first.a.why === 'grace' && steppedOver(first.me, first.at))) return { admitted: false, why: first.a.why, position: first.a.position, graceLeftMs: first.a.graceLeftMs, pause: first.a.pause, ...(first.a.by ? { by: first.a.by, ahead: first.a.ahead } : {}) };
  if (first.at >= deadline) return { admitted: false, why: 'deadline', position: 1 };
  let reading;
  try {
    reading = take(first.me.needGb);
  } catch (error) {
    return { admitted: false, why: 'measure-error', position: 1, error };
  }
  const second = withLock(dir, () => {
    const at = now();
    const tickets = pruned(dir, at, isAlive);
    const me = tickets.find((t) => t.id === id);
    if (me) reading = withReservation(reading, me.needGb, reservedGb(tickets, at));
    const a = at >= deadline ? { admit: false, why: 'deadline', position: 1 }
      : judge(tickets, readMeta(dir, at, true), id, { now: at, graceMs: grace, memoryOk: reading.ok === true, turns: turnsOf(dir, at) });
    if (a.why === 'paused') fs.rmSync(ticketFile(dir, id), { force: true });
    else if (!a.admit && me && isSuite(me)) {
      const ended = reading.ok === true || reading.measuredOk === true || a.why === 'suite';
      writeAtomic(ticketFile(dir, id), { ...me, memorySince: ended ? undefined : a.why === 'memory' ? me.memorySince ?? at : me.memorySince });
    }
    if (!a.admit) return a;
    if (withdrawn()) {
      fs.rmSync(ticketFile(dir, id), { force: true });
      return { admit: false, why: 'withdrawn', position: a.position };
    }
    writeAtomic(path.join(dir, 'meta.json'), { lastAdmittedAt: at });
    // A subagent launch is only gated: it holds no lease, so work started inside it never waits on its parent. A suite keeps its
    // ticket whatever its tool: the ticket is its turn.
    if (SUBAGENT_TOOLS.has(me.tool) && !isSuite(me)) fs.rmSync(ticketFile(dir, id), { force: true });
    else writeAtomic(ticketFile(dir, id), { ...me, admittedAt: at, ...(isSuite(me) ? { grantedAt: at } : {}), memorySince: undefined, ttlMs: isSuite(me) ? TTL_SUITE_MS : me.background ? TTL_BACKGROUND_MS : TTL_FOREGROUND_MS });
    return a;
  });
  return { admitted: second.admit, why: second.why, position: second.position, reading, pause: second.pause, ...(second.by ? { by: second.by, ahead: second.ahead } : {}) };
}

// Removes a ticket by id with no lock: one unlink of a file only its own process writes, and readers skip a missing file. A busy
// file is tried again, as a rename is. True when the file is gone.
export function remove(id, dir = queueDir()) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.rmSync(ticketFile(dir, id), { force: true });
      return true;
    } catch (e) {
      if (!BUSY_CODES.has(e.code) || attempt === RENAME_RETRY_MS.length) return false;
      sleepSync(RENAME_RETRY_MS[attempt]);
    }
  }
}

// Ends the foreground leases of one tool call. A background ticket stays until its owner dies or its ttl runs out, unless
// neverRan says the call was denied: then no process exists behind it, and its background lease ends too.
// Returns how many tickets were removed.
export function release(toolUseId, { dir = queueDir(), now = Date.now, isAlive = pidAlive, neverRan = false } = {}) {
  if (typeof toolUseId !== 'string' || !toolUseId) return 0;
  return withLock(dir, () => {
    let n = 0;
    for (const t of pruned(dir, now(), isAlive)) {
      if (t.toolUseId === toolUseId && (neverRan || !t.background)) {
        fs.rmSync(ticketFile(dir, t.id), { force: true });
        n++;
      }
    }
    return n;
  });
}

// For a caller that keeps one lease over several jobs: may it serve the next one? Judged in one step under the lock, so no
// admission comes in between; reading is a measurement taken just before. null: it may, and a lease older than a minute is renewed
// (admitted now), so the memory held back for it, the hold on its session and its ttl start again. Otherwise { why, reading? }, with
// why lost | paused | suite | memory | waiter (another session has been waiting for longer than waiterLimitMs; with none given, as
// for a suite, nobody's wait ends the lease). The next job is new work: an ordinary lease that a suite keeps out ends (why suite,
// with that ticket in by). No other ticket ends the lease of a suite, and no suite is a waiter here.
export function keepLease(id, reading, { waiterLimitMs, dir = queueDir(), now = Date.now, isAlive = pidAlive } = {}) {
  return withLock(dir, () => {
    const at = now();
    const tickets = pruned(dir, at, isAlive);
    const mine = tickets.find((t) => t.id === id && t.admittedAt != null);
    if (!mine) return { why: 'lost' };
    const turns = turnsOf(dir, at);
    if (pauseOf(turns, mine.session)) return { why: 'paused' };
    const by = isSuite(mine) ? null : keptOutBy(suiteTurn(tickets, turns, at), mine, turns, at);
    if (by) return { why: 'suite', by };
    const judged = withReservation(reading, mine.needGb, reservedGb(tickets.filter((t) => t !== mine), at));
    if (!judged.ok) return { why: 'memory', reading: judged };
    const theirs = (t) => !mine.session || t.session !== mine.session; // tickets without a session id are not one session
    if (waitingOf(tickets).some((t) => theirs(t) && !isSuite(t) && at - t.enqueuedAt > waiterLimitMs)) return { why: 'waiter' };
    if (at - mine.admittedAt > RENEW_AFTER_MS) writeAtomic(ticketFile(dir, id), { ...mine, admittedAt: at });
    return null;
  });
}

// A held suite says it still runs: its 40 minutes start again. false when there is no such held suite.
export function renewSuite(id, { dir = queueDir(), now = Date.now, isAlive = pidAlive } = {}) {
  return withLock(dir, () => {
    const at = now();
    const mine = pruned(dir, at, isAlive).find((t) => t.id === id && isSuite(t) && t.admittedAt != null);
    if (!mine) return false;
    writeAtomic(ticketFile(dir, id), { ...mine, admittedAt: at });
    return true;
  });
}

// A read-only view for the status command and for a deny reason: expired tickets are left out, nothing is removed.
export function view({ dir = queueDir(), now = Date.now, isAlive = pidAlive } = {}) {
  const at = now();
  const live = readTickets(dir).filter((t) => !expiryOf(t, at, isAlive));
  const turns = turnsOf(dir, at);
  return { time: at, turns, held: heldOf(live), waiting: waitingOf(live, turns, at), suite: suiteTurn(live, turns, at), lastAdmittedAt: readMeta(dir, at).lastAdmittedAt, reservedGb: reservedGb(live, at) };
}

// ---- status ---------------------------------------------------------------------------------------------------------

const ago = (ms) => (ms < 90000 ? `${Math.max(0, Math.round(ms / 1000))}s` : `${Math.round(ms / 60000)}m`);

// The mark of a suite, with how long memory has held back one that waits.
const suiteMark = (t, now) => {
  if (!isSuite(t)) return '';
  return t.admittedAt == null && Number.isFinite(t.memorySince) ? ` (suite, short of memory ${ago(now - t.memorySince)})` : ' (suite)';
};

// One line per ticket: who (session, folder), what (tool and matched keyword, and the mark of a suite), how much memory, how long.
export function describe(t, now, { mark = true } = {}) {
  const age = ago(now - (t.admittedAt ?? t.enqueuedAt));
  return `${t.needGb} GB ${age} s=${String(t.session).slice(0, 8) || '-'} ${t.cwd || '-'} ${t.tool}${t.background ? ' (background)' : ''}${mark ? suiteMark(t, now) : ''}: ${clip(t.command, 60) || '-'}`;
}

// Who has the suite turn, as --status and --wait-suite say it. The line names a suite, so it takes no mark.
const suiteText = ({ suite, time }) => {
  const line = (t) => describe(t, time, { mark: false });
  if (suite.held) return line(suite.held);
  return suite.waiting.length ? `waiting ${line(suite.waiting[0])}` : 'none';
};

export function formatStatus(v) {
  const lines = [`RAM queue: ${v.held.length} held, ${v.waiting.length} waiting`];
  for (const t of v.held) lines.push(`held     ${describe(t, v.time)}`);
  v.waiting.forEach((t, i) => lines.push(`wait ${String(i + 1).padEnd(3)} ${describe(t, v.time)}`));
  if (v.reservedGb) lines.push(`reserved ${v.reservedGb} GB for jobs admitted less than ${RECENT_LEASE_MS / 60000} min ago`);
  if (v.suite) lines.push(`suite turn: ${suiteText(v)}`);
  return lines.join('\n');
}

export function statusJson(v) {
  const row = (t, position) => ({ ...t, ...(position ? { position } : {}), ageMs: v.time - (t.admittedAt ?? t.enqueuedAt) });
  return { time: new Date(v.time).toISOString(), held: v.held.map((t) => row(t)), waiting: v.waiting.map((t, i) => row(t, i + 1)), ...(v.reservedGb ? { reservedGb: v.reservedGb } : {}), ...(v.suite ? { suiteTurn: suiteText(v) } : {}) };
}

// Waits until no suite counts, saying once who has the turn. Free takes two looks in a row, because a look misses a ticket file that
// is busy for a moment. It only reads: no lock, nothing removed. 0 when the turn is free, 1 when the queue cannot be read three
// times in a row.
export function waitSuite({ everyMs = WAIT_SUITE_EVERY_MS, read = view, pause = sleep, say = console.log, complain = console.error } = {}) {
  let told = false;
  let failed = 0;
  let empty = 0; // looks in a row that found no suite
  for (;;) {
    try {
      const v = read();
      failed = 0;
      if (!v.suite.held && !v.suite.waiting.length) {
        if (++empty === 2) {
          say('suite turn free');
          return 0;
        }
      } else {
        empty = 0;
        if (!told) say(`suite turn: ${suiteText(v)}`);
        told = true;
      }
    } catch (e) {
      empty = 0;
      if (++failed === 3) {
        complain(`ramqueue failed: ${e.message}`);
        return 1;
      }
    }
    pause(empty ? Math.min(everyMs, WAIT_SUITE_CONFIRM_MS) : everyMs);
  }
}

function main(argv) {
  const [command, flag, seconds] = argv;
  if (command === '--wait-suite') {
    if (argv.length === 1) return waitSuite();
    if (argv.length === 3 && flag === '--every' && Number.isFinite(Number(seconds)) && Number(seconds) > 0) return waitSuite({ everyMs: Number(seconds) * 1000 });
  } else if (argv.includes('--status') && argv.every((a) => ['--status', '--json'].includes(a))) {
    const v = view();
    console.log(argv.includes('--json') ? JSON.stringify(statusJson(v), null, 2) : formatStatus(v));
    return 0;
  }
  console.error('usage: node ramqueue.mjs --status [--json] | --wait-suite [--every <seconds>]');
  return 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (e) {
    console.error(`ramqueue failed: ${e.message}`);
    process.exit(1);
  }
}
