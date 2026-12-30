#!/usr/bin/env node
// Session turns for the memory queue. When several sessions stop for lack of memory, somebody has to say which work goes first and
// which waits: one live session takes the coordinator role and gives other sessions a turn, a wait or a pause. The queue
// (ramqueue.mjs) orders its waiters by these entries and starts nothing heavy for a paused session.
//
// Usage: node turns.mjs show [--json]
//        node turns.mjs claim [--take-over]
//        node turns.mjs set <session> --state turn|wait|pause [--priority N] [--reason "<text>"] [--hours N]
//        node turns.mjs clear [<session>]
//        node turns.mjs release
// The caller is CLAUDE_CODE_SESSION_ID. <session> is a Claude session id or the desktop app id (local_...) of a live session.
// Exit: 0 done; 1 bad usage, unknown or ambiguous session, no calling session or any other error; 2 refused (not the coordinator,
// or another live session holds the role). A refused or failed command changes nothing.
// Each claim, set and release leaves one line in the run log (component turns): session, result, the kind of a failure, states and
// places, no free text.
//
// The turns are in <queue home>/state/session-turns.json: next to the queue folder, never inside it (a copy of the queue deletes
// any file there that is not a ticket). Changes run under the queue lock. For the queue, the hooks and show, reading never throws:
// a missing or damaged file means no turns, so it never blocks work. A changing command reads strictly: a file that is there and
// cannot be read stops it, because taking it for absent would write over what it holds. The queue imports this module, so it loads
// nothing of the queue until the command runs.
// Test-only, read only when KAIZEN_GUARD_TEST=1: KAIZEN_RAMQUEUE_USER_HOME replaces the user home folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const FUTURE_SLACK_MS = 5000; // processes share one clock; this only absorbs the +1 ms bumps that keep arrival order strict
export const MAX_TURN_MS = 12 * 60 * 60 * 1000; // no entry outlives this, so a forgotten pause ends by itself
export const DEFAULT_PRIORITY = 50; // 0 to 99, lower goes first
const TEXT_MAX = 120;
const RANK = { turn: 0, wait: 2, pause: 3 };
const UNLISTED_RANK = 1;

export const clip = (s, n) => String(s ?? '').replace(/[\r\n]+/g, ' ').slice(0, n);
// Names and reasons are free text that ends up in messages an agent reads: one line, with no control, invisible or direction
// characters. A value that is not text is no text: turning an object into one can throw.
export const clean = (s, max = TEXT_MAX) => (typeof s === 'string' ? clip(s.replace(/[\u2028\u2029]/g, '\n').replace(/(?![\r\n])[\p{Cc}\p{Cf}]/gu, ''), max) : '');

// A process is alive unless the system says it does not exist; EPERM means it exists but belongs to someone else.
export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

export const userHome = () => (process.env.KAIZEN_GUARD_TEST === '1' && process.env.KAIZEN_RAMQUEUE_USER_HOME) || os.homedir();
// One queue for the whole machine, whatever profile the running copy is installed in: two profiles with a queue each would both
// start heavy work on the same free memory.
export const queueHome = () => process.env.KAIZEN_GUARD_HOME || path.join(userHome(), '.claude', 'kaizen');
export const turnsFile = (home = queueHome()) => path.join(home, 'state', 'session-turns.json');

// ---- pure rules -----------------------------------------------------------------------------------------------------

// The entries that count at `now`. One that expired, holds a time in the future (a clock that moved back), lasts longer than
// allowed or has an unknown state is ignored; the others still apply.
export function liveEntries(entries, now) {
  return entries
    .filter((e) => typeof e?.session === 'string' && e.session && typeof e.state === 'string' && Object.hasOwn(RANK, e.state)
      && Number.isFinite(e.setAt) && Number.isFinite(e.expiresAt)
      && e.setAt <= now + FUTURE_SLACK_MS && e.expiresAt > now && e.expiresAt - e.setAt <= MAX_TURN_MS)
    .map((e) => ({
      session: e.session,
      name: clean(e.name),
      state: e.state,
      priority: Number.isInteger(e.priority) && e.priority >= 0 && e.priority <= 99 ? e.priority : DEFAULT_PRIORITY,
      reason: clean(e.reason),
      setAt: e.setAt,
      expiresAt: e.expiresAt,
      // Who set it: the role can change hands while the entry lasts.
      ...(typeof e.by?.session === 'string' && e.by.session ? { by: { session: e.by.session, name: clean(e.by.name) } } : {}),
    }));
}

export const pauseOf = (entries, session) => entries.find((e) => e.state === 'pause' && e.session === session) ?? null;

// Compares two things that carry a session: a turn first, then the sessions with no entry, then a wait; then the priority.
// Zero means "no difference", so the caller keeps its own order (arrival).
export function turnOrder(entries) {
  const key = (session) => {
    const e = entries.find((x) => x.session === session);
    return e ? [RANK[e.state], e.priority] : [UNLISTED_RANK, DEFAULT_PRIORITY];
  };
  return (a, b) => {
    const [x, y] = [key(a.session), key(b.session)];
    return x[0] - y[0] || x[1] - y[1];
  };
}

// ---- storage --------------------------------------------------------------------------------------------------------

let warned = false;
const noTurns = () => ({ coordinator: null, sessions: [] });
function ignored(file, why) {
  if (!warned) console.error(`memcheck: ignored ${file}: ${clip(why, 200)}`); // once: a waiter reads the file at every poll
  warned = true;
  return noTurns();
}

const validCoordinator = (c) => typeof c?.session === 'string' && c.session !== '' && Number.isInteger(c.pid) && c.pid > 0;

// { coordinator: { session, pid, name } | null, sessions: [live entries] }. Never throws, unless strict: then a file that is there
// and cannot be read throws.
export function readTurns(file = turnsFile(), now = Date.now(), { strict = false } = {}) {
  let data;
  try {
    const text = fs.readFileSync(file, 'utf8');
    data = JSON.parse(text);
  } catch (e) {
    if (e.code === 'ENOENT') return noTurns();
    if (strict && e.code) throw e; // an I/O error has a code, bad JSON has none
    return ignored(file, e.message);
  }
  const c = data?.coordinator;
  if (data?.version !== 1 || !Array.isArray(data.sessions) || !(c === null || validCoordinator(c))) return ignored(file, 'not a session turns file');
  return { coordinator: c && { session: c.session, pid: c.pid, name: clean(c.name) }, sessions: liveEntries(data.sessions, now) };
}

// ---- sessions of this machine ---------------------------------------------------------------------------------------

// Only these say that a path is not there; any other error leaves it unknown.
const isAbsent = (e) => e.code === 'ENOENT' || e.code === 'ENOTDIR';

// ~/.claude and every ~/.claude-* profile that has Kaizen. A marker that cannot be checked counts as present: leaving the profile out
// would make its sessions, the coordinator among them, look closed. With strict, what cannot be read throws.
function profileDirs(home, strict) {
  let names = [];
  try {
    names = fs.readdirSync(home);
  } catch (e) {
    if (strict && !isAbsent(e)) throw e;
  }
  const hasKaizen = (name) => {
    try {
      fs.statSync(path.join(home, name, 'kaizen'));
      return true;
    } catch (e) {
      if (isAbsent(e)) return false;
      if (strict) throw e;
      return true;
    }
  };
  return names
    .filter((n) => n === '.claude' || (n.startsWith('.claude-') && hasKaizen(n)))
    .map((n) => path.join(home, n));
}

// The fields of one <pid>.json that are used; nothing else of the file is kept. With strict, a file that is there and cannot be
// read throws.
function readRecord(file, { readFile, strict }) {
  try {
    const r = JSON.parse(readFile(file, 'utf8'));
    if (!Number.isInteger(r?.pid) || typeof r.sessionId !== 'string' || !r.sessionId) return null;
    const started = ['string', 'number'].includes(typeof r.procStart) ? { procStart: r.procStart } : {};
    return { pid: r.pid, sessionId: r.sessionId, hostSessionId: typeof r.hostSessionId === 'string' ? r.hostSessionId : '', name: clean(r.name), ...started };
  } catch (e) {
    if (strict && e.code && e.code !== 'ENOENT') throw e;
    return null;
  }
}

// The session files of every profile. Only <pid>.json is opened: the .key files next to them hold secrets. readFile is a test seam.
export function sessionRecords(home = userHome(), { readFile = fs.readFileSync, strict = false } = {}) {
  return profileDirs(home, strict).flatMap((profile) => {
    const dir = path.join(profile, 'sessions');
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch (e) {
      if (strict && e.code !== 'ENOENT') throw e; // ENOENT: a profile with no session yet
    }
    return names.filter((n) => /^\d+\.json$/.test(n)).map((n) => readRecord(path.join(dir, n), { readFile, strict })).filter(Boolean);
  });
}

// A session file can outlive its process, and after a restart its pid can belong to another program: a process that started before
// the last boot is gone. procStart counts only as a Windows file time (UTC, 100 ns units since 1601); another form says nothing.
const FILE_TIME = /^1\d{17}$/;
const FILE_TIME_UNIX_EPOCH_MS = 11644473600000;
const BOOT_SLACK_MS = 60000;
const beforeBoot = (procStart) => FILE_TIME.test(procStart)
  && Number(procStart) / 10000 - FILE_TIME_UNIX_EPOCH_MS < Date.now() - os.uptime() * 1000 - BOOT_SLACK_MS;

// The sessions that are running: the one meaning of "live" for the commands, the hooks and the status.
export const liveRecords = (home = userHome(), options = {}) => sessionRecords(home, options).filter((r) => pidAlive(r.pid) && !beforeBoot(r.procStart));

// The coordinator counts while a live record names its session, whatever its pid: a resumed session keeps the role.
const heldBy = (coordinator, records) => (coordinator && records.some((r) => r.sessionId === coordinator.session) ? coordinator : null);
export const liveCoordinator = (coordinator, home = userHome()) => coordinator && heldBy(coordinator, liveRecords(home));

export const currentCoordinator = () => liveCoordinator(readTurns().coordinator);

// The order `show` follows: turnOrder, then the older entry first. The queue breaks a tie by the arrival of the ticket instead.
const inTurnOrder = (entries) => {
  const order = turnOrder(entries);
  return [...entries].sort((a, b) => order(a, b) || a.setAt - b.setAt);
};

// ---- command --------------------------------------------------------------------------------------------------------

const USAGE = 'usage: node turns.mjs show [--json] | claim [--take-over] | set <session> --state turn|wait|pause [--priority N] [--reason "<text>"] [--hours N] | clear [<session>] | release';
const COMMANDS = {
  show: { flags: ['--json'], args: [0, 0] },
  claim: { flags: ['--take-over'], args: [0, 0] },
  set: { options: { '--state': /^(turn|wait|pause)$/, '--priority': /^\d{1,2}$/, '--reason': /^/, '--hours': /^\d+(\.\d+)?$/ }, args: [1, 1] },
  clear: { args: [0, 1] },
  release: { args: [0, 0] },
};

function parseArgs([command, ...rest]) {
  if (!Object.hasOwn(COMMANDS, command ?? '')) return null;
  const { flags = [], options = {}, args: [min, max] } = COMMANDS[command];
  const opts = { command, args: [] };
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i];
    if (flags.includes(word)) opts[word.slice(2)] = true;
    else if (Object.hasOwn(options, word)) {
      const value = rest[++i];
      if (value === undefined || !options[word].test(value)) return null;
      opts[word.slice(2)] = value;
    } else if (word && !word.startsWith('-')) opts.args.push(word);
    else return null;
  }
  if (opts.args.length < min || opts.args.length > max) return null;
  if (command === 'set' && !opts.state) return null;
  if (opts.hours !== undefined && !(Number(opts.hours) > 0 && Number(opts.hours) * 3600000 <= MAX_TURN_MS)) return null;
  return opts;
}

// A command that may not go on: the message for stderr, the exit code and, for a failure, its kind for the run line (`caller` or
// `target`; an error with none is `io`). Thrown before anything is written.
const stop = (message, code = 1, kind) => { throw Object.assign(new Error(message), { code, kind }); };
const label = ({ name, session }) => `${JSON.stringify(name)} (${clean(session)})`;
const quotedId = (id) => JSON.stringify(clean(id));

// The one live session that an id names (its Claude session id or its desktop app id), or null when none does.
function findSession(id, records) {
  const found = records.filter((r) => r.sessionId === id || r.hostSessionId === id);
  const sessions = [...new Set(found.map((r) => r.sessionId))];
  if (sessions.length > 1) stop(`ambiguous session id ${quotedId(id)}: it names ${sessions.map((s) => clean(s)).join(', ')}`, 1, 'target');
  return found[0] ?? null;
}

const NO_SESSION_FILE = 'no session file names the calling session, so it could not be told apart from a closed one';

// The caller holds the role and is still running: a command can outlive its session while it waits for the lock.
function mustCoordinate({ turns, caller, records }) {
  if (turns.coordinator?.session !== caller) {
    stop(`refused: only the coordinator may do this, and ${turns.coordinator ? `it is ${label(turns.coordinator)}` : 'there is none: run claim first'}`, 2);
  }
  if (!heldBy(turns.coordinator, records)) stop(NO_SESSION_FILE, 1, 'caller');
}

// Each change gets the turns as they are under the lock and writes the whole new file, or stops before writing.
const CHANGES = {
  claim({ opts, caller, turns, records, write }) {
    const me = records.find((r) => r.sessionId === caller) ?? stop(NO_SESSION_FILE, 1, 'caller');
    const holder = heldBy(turns.coordinator, records);
    if (holder && holder.session !== caller && !opts['take-over']) stop(`refused: the coordinator is ${label(holder)}; --take-over replaces it`, 2);
    const coordinator = { session: caller, pid: me.pid, name: me.name };
    // A coordinator is never paused: taking the role ends the caller's own pause.
    write(coordinator, turns.sessions.filter((e) => e.session !== caller || e.state !== 'pause'));
    console.log(`coordinator: ${label(coordinator)}`);
  },
  set(context) {
    mustCoordinate(context);
    const { opts, caller, turns, records, now, write } = context;
    const target = findSession(opts.args[0], records) ?? stop(`unknown session ${quotedId(opts.args[0])}: no live session has that id`, 1, 'target');
    if (target.sessionId === caller && opts.state === 'pause') stop('the coordinator cannot pause itself', 1, 'target');
    const entry = {
      session: target.sessionId,
      name: target.name,
      state: opts.state,
      priority: opts.priority === undefined ? DEFAULT_PRIORITY : Number(opts.priority),
      reason: clean(opts.reason),
      setAt: now,
      expiresAt: now + (opts.hours === undefined ? MAX_TURN_MS : Math.round(Number(opts.hours) * 3600000)),
      by: { session: turns.coordinator.session, name: turns.coordinator.name },
    };
    write(turns.coordinator, [...turns.sessions.filter((e) => e.session !== entry.session), entry]);
    console.log(`${entry.state} p${entry.priority} ${label(entry)} until ${new Date(entry.expiresAt).toISOString()}`);
  },
  clear(context) {
    mustCoordinate(context);
    const { opts, turns, records, write } = context;
    const [id] = opts.args;
    if (id === undefined) {
      write(turns.coordinator, []);
      console.log('cleared every entry');
      return;
    }
    // The entry of a closed session has no live session file left: its own id still removes it.
    const session = findSession(id, records)?.sessionId
      ?? turns.sessions.find((e) => e.session === id)?.session
      ?? stop(`unknown session ${quotedId(id)}: no live session and no entry has that id`);
    const kept = turns.sessions.filter((e) => e.session !== session);
    if (kept.length !== turns.sessions.length) write(turns.coordinator, kept);
    console.log(kept.length === turns.sessions.length ? `no entry for ${quotedId(session)}` : `cleared ${quotedId(session)}`);
  },
  release(context) {
    mustCoordinate(context);
    context.write(null, []);
    console.log('released the coordinator role and every entry');
  },
};

function show(opts, records) {
  const turns = readTurns();
  const coordinator = turns.coordinator && { ...turns.coordinator, live: liveCoordinator(turns.coordinator) !== null };
  const sessions = inTurnOrder(turns.sessions);
  const seen = new Set(sessions.map((e) => e.session));
  const unlisted = records
    .filter((r) => !seen.has(r.sessionId) && seen.add(r.sessionId))
    .map((r) => ({ session: r.sessionId, hostSessionId: r.hostSessionId, name: r.name }));
  if (opts.json) {
    console.log(JSON.stringify({ coordinator, sessions, unlisted }, null, 2));
    return;
  }
  console.log(`coordinator: ${coordinator ? `${label(coordinator)}${coordinator.live ? '' : ', not running'}` : 'none'}`);
  console.log(`turns:${sessions.length ? '' : ' none'}`);
  for (const e of sessions) {
    console.log(`  ${e.state.padEnd(5)} p${e.priority} ${JSON.stringify(e.name)} ${clean(e.session)} until ${new Date(e.expiresAt).toISOString()}${e.reason ? `: ${JSON.stringify(e.reason)}` : ''}`);
  }
  console.log(`no entry:${unlisted.length ? '' : ' none'}`);
  for (const s of unlisted) console.log(`  ${JSON.stringify(s.name)} ${clean(s.session)} ${clean(s.hostSessionId)}`.trimEnd());
}

// The message for stderr and the exit code of a command that did not go through.
function answer(e) {
  console.error(e.message === USAGE ? USAGE : `turns: ${e.message}`);
  process.exitCode = typeof e.code === 'number' ? e.code : 1;
}

// Only the shape of an id is written: the caller comes from the environment and an entry from a file anyone can edit.
const idOnly = (id) => (id && !/^[\w-]{1,80}$/.test(id) ? 'not-an-id' : id);

// The run line of a command: ids, states and places only. It comes after the answer and never changes it: a guard core that cannot
// be loaded or a line that cannot be put together is dropped, and a log that cannot be written is only noted by logRun.
async function trace(command, result, kind, entries) {
  try {
    const { logRun } = await import('../../hooks/lib/guard-core.mjs'); // loaded here for the same reason as the queue
    const placed = inTurnOrder(entries).map((e, i) => ({ session: idOnly(e.session), state: e.state, place: i + 1 }));
    logRun('turns', { session: idOnly(process.env.CLAUDE_CODE_SESSION_ID), ms: Math.round(performance.now()), command, result, ...(kind ? { cause: kind } : {}), entries: placed, sessions: placed.length });
  } catch { /* the command has already answered */ }
}

// A changing command. `seen` gets the entries as they were found and, once they are written, as they are after it.
async function change(opts, seen) {
  const caller = process.env.CLAUDE_CODE_SESSION_ID || stop('CLAUDE_CODE_SESSION_ID is not set: only a Claude session can claim or change turns', 1, 'caller');
  // Loaded here, not at the top: the queue imports this module.
  const { withLock, writeAtomic, queueDir } = await import('./ramqueue.mjs');
  withLock(queueDir(), () => {
    const now = Date.now();
    const file = turnsFile();
    const write = (coordinator, sessions) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      writeAtomic(file, { version: 1, coordinator, updatedAt: now, sessions });
      seen.written = liveEntries(sessions, now);
    };
    // Both are read here, under the lock and strictly: a session that closed while the command waited gets no entry, and a busy
    // file never reads as "no coordinator".
    const turns = readTurns(file, now, { strict: true });
    seen.found = turns.sessions;
    const records = liveRecords(userHome(), { strict: true });
    CHANGES[opts.command]({ opts, caller, turns, records, now, write });
  });
}

async function main(argv) {
  const opts = parseArgs(argv);
  if (!opts) stop(USAGE);
  if (opts.command === 'show') {
    show(opts, liveRecords());
    return;
  }
  const seen = { found: [], written: [] };
  let result = 'done';
  let kind;
  try {
    await change(opts, seen);
  } catch (e) {
    result = e.code === 2 ? 'refused' : 'failed';
    if (result === 'failed') kind = e.kind ?? 'io';
    answer(e);
  }
  // Nothing is left after a release, so its line lists what it removed.
  if (opts.command !== 'clear') await trace(opts.command, result, kind, result === 'done' && opts.command !== 'release' ? seen.written : seen.found);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).catch(answer);
}
