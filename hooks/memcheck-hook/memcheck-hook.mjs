#!/usr/bin/env node
// class: advisory - fails open by design: a failed memory check or a failed queue must never block work.
// PreToolUse hook: heavy work (a subagent launch, a test run, a build) waits its turn in a machine-wide queue shared by every
// Claude session (tools/memcheck/ramqueue.mjs), so two sessions never start heavy work on the same free memory. The call is admitted
// when it is the first eligible waiter, free memory covers its need and the previous admission had time to allocate; until then the hook
// waits. A session coordinator can reorder the queue or pause a session (tools/memcheck/turns.mjs): a paused session is denied at once,
// with no ticket and no measurement. A session runs one suite at a time. A command that only runs turns.mjs is never heavy work.
// It never kills anything: leftover orphan processes are listed (name, PID, MB) in a deny reason and the list is saved for `memcheck.mjs --kill`.
// Usage (hook command): node memcheck-hook.mjs [--need <GB>]   (default 6; a guards.json entry can set the need per command)
// Admitted: exit 0 with no output (one stderr note, "waited Ns in the RAM queue", when it had to wait). A subagent launch only passes the
// gate; a foreground Bash or PowerShell command keeps a lease until the memcheck-release hook ends it. Not admitted within the wait budget:
// the ticket is removed and the call is denied with the queue position, who holds leases, the last reading and the heaviest processes.
// A deny for low memory also says what to do about it: start coordinating when no live coordinator exists (the wait then ends after
// 120 s of low measurements, not 540 s, so coordination starts while the shortage is fresh), else tell the coordinator.
// The wait is one 540 s budget (the hook timeout is 600 s). When less than one measurement's time is left (10 s plus 1 s), the hook stops
// waiting and denies at once, and no admission is committed after the budget: running out of time is never a measurement failure.
// Any failure of the hook itself (bad input, a measurement error before any reading, a queue error such as a lock timeout or an
// unwritable folder) exits 0 with one message on stderr: it never blocks work on its own error. A damaged ticket file is not an error:
// the queue removes it and goes on. A measurement error after a reading only keeps the call waiting.
// The ticket keeps the tool name, the folder and the matched keyword (for example "npm test"), never the command line.
// PreToolUse hooks run side by side, and a call another one denies never runs, so no PostToolUse hook would end its lease. The run
// log shows that deny: a call it names takes no turn, and a lease of this session that it names is given back when it holds a call up.
// Every call leaves one run line (logs/runs.jsonl under the guard home, through logRun) when the process ends, whatever the verdict, so a
// hook that stays silent still shows it ran; a call that reached the queue adds the outcome (queue: admitted, denied, denied-elsewhere
// or open), the time waited and, for an open outcome, the reason (the error message), or, for a denied one, the cause (paused,
// early-stop, memory, session or queue). A line that cannot be written is noted on stderr and changes nothing.
// A call that gave back a lost lease adds how many (released), so the log shows that it happened. Each release also writes its own
// line at once (queue: released, or, the first time only, release-failed with the reason), because a killed hook never writes that count.
// A call that goes to the queue also leaves a first line (queue: waiting) before it can wait, because a killed or cancelled hook never
// runs its exit handler. Both lines carry the same session and tool_use_id: they are one run.
// KAIZEN_MEMCHECK_DEADLINE_MS shortens the 540 s budget (never lengthens it) and is read only with KAIZEN_GUARD_TEST=1; tests only.
// The other test switches are in ramqueue.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { guardHome, logRun, loadConfig } from '../lib/guard-core.mjs';
import { recordListing, MEASURE_TIMEOUT_MS } from '../../tools/memcheck/memcheck.mjs';
import { enqueue, tryAdmit, release, remove, view, findOwnerPid, ramMeasure, usesRealMeasure, pollMs, waitBudgetMs, earlyStopMs, lowSinceAfter, withReservation, sleep, describe, RECENT_LEASE_MS } from '../../tools/memcheck/ramqueue.mjs';
import { currentCoordinator, pauseOf, readTurns } from '../../tools/memcheck/turns.mjs';

// Case-insensitive; .cmd or .exe may follow the program name (Windows).
const HEAVY = [
  /\b(jest|vitest|tsc|playwright)\b/i,
  /\b(npm|pnpm|yarn)(\.cmd|\.exe)?\s+(run\s+)?(test|build)\b/i,
  /\bnode(\.exe)?\s+--test\b/i,
];
// The coordinator's own command carries free text (--reason "the playwright run goes first"), which the keywords above would gate:
// with memory short, the pause it writes would then never be written. It is light only when the whole command is that one call, made
// of plain words and of quoted text that no shell can turn into a second command. Anything less clear goes through the keyword check:
// a "$" that does not start a variable name (Bash runs what "$(...)" and "${ ...; }" hold), a typographic quote (PowerShell closes a
// string on U+2018 to U+201F), and in a bare word "%" or "@" (PowerShell stops parsing at --% and splats or opens a text block at @).
const TURNS_COMMAND = /^node[ \t]+(?!["']?-)(?:'[^'\r\n\u2018-\u201F]*\/turns\.mjs'|"(?:[^"`\\$\r\n\u2018-\u201F]|\$(?=\w))*\/turns\.mjs"|(?:\$(?=\w)|[\w./:~-])*\/turns\.mjs)[ \t]+(?:show|claim|set|clear|release)(?:[ \t]+(?:'[^'\r\n\u2018-\u201F]*'|"(?:[^"`\\$\r\n\u2018-\u201F]|\$(?=\w))*"|(?:\$(?=\w)|[\w./:=+,~-])+))*$/;
const deadline = Date.now() + waitBudgetMs();
const MIN_MEASURE_WINDOW_MS = MEASURE_TIMEOUT_MS + 1000; // a real measurement may take up to 10 s: less time than this is not enough for one

let input;
let ticket = null; // the ticket this call holds in the queue, if any
let admitted = false;
let outcome = null; // admitted | denied | denied-elsewhere | open
let reason = null; // why a fail-open happened
let cause = null; // why a call was denied: one fixed word, never free text
let released = 0; // how many lost leases this call gave back
const startedAt = Date.now();
const runLine = (fields) => logRun('memcheck-hook', {
  session: input?.session_id,
  toolUseId: typeof input?.tool_use_id === 'string' ? input.tool_use_id : null,
  ms: Math.round(performance.now()),
  ...fields,
});
process.on('exit', () => {
  if (ticket && !admitted) remove(ticket.id); // an error, a deny or a fail-open leaves no waiter behind
  runLine(outcome ? { queue: outcome, waitedMs: Date.now() - startedAt, ...(reason ? { reason: reason.slice(0, 200) } : {}), ...(cause ? { cause } : {}), ...(released ? { released } : {}) } : {});
});

const failOpen = (message, why = message) => {
  outcome = 'open';
  reason = why;
  console.error(`memcheck-hook: ${message}`);
  process.exit(0);
};

const defaultNeed = process.argv[2] === '--need' ? process.argv[3] : '6';
if (!/^\d+(\.\d+)?$/.test(defaultNeed ?? '')) {
  console.error('memcheck-hook: usage: memcheck-hook.mjs [--need <GB>]');
  process.exit(0);
}

try {
  input = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('not a JSON object');
} catch (e) {
  console.error(`memcheck-hook: cannot read the hook input: ${e.message}`);
  process.exit(0);
}

const isShell = input.tool_name === 'Bash' || input.tool_name === 'PowerShell';
const command = String(input.tool_input?.command ?? '');
// The keyword that made a shell command heavy ("npm test", "node --test", "playwright"): the only part of the command that is stored.
const keyword = isShell && !TURNS_COMMAND.test(command.trim()) ? HEAVY.map((re) => re.exec(command)?.[0]).find(Boolean)?.toLowerCase().replace(/\s+/g, ' ') ?? null : null;
const isHeavy = input.tool_name === 'Agent' || input.tool_name === 'Task' || keyword !== null;
if (!isHeavy) process.exit(0);

// guards.json: guards["memcheck-hook"].need = [{ match: "<regex>", gb: <number> }], first match wins. The loader needs a "mode" on the
// entry like on every guard entry; this hook ignores it. A bad file or a bad entry is ignored with one stderr line.
function needOverrides() {
  let list;
  try {
    list = loadConfig().guards['memcheck-hook']?.need;
  } catch (e) {
    console.error(`memcheck-hook: ignored the need overrides in guards.json: ${e.message}`);
    return [];
  }
  if (list === undefined) return [];
  if (!Array.isArray(list)) {
    console.error('memcheck-hook: ignored the need overrides in guards.json: "need" is not a list');
    return [];
  }
  const good = [];
  let bad = 0;
  for (const entry of list) {
    try {
      if (entry && typeof entry.match === 'string' && entry.match && Number.isFinite(entry.gb) && entry.gb >= 0) good.push({ re: new RegExp(entry.match), gb: entry.gb });
      else bad++;
    } catch {
      bad++;
    }
  }
  if (bad) console.error(`memcheck-hook: ignored ${bad} invalid need entries in guards.json`);
  return good;
}

// The command text of a shell call, or the description of a subagent launch. Used here only to pick the need; never stored.
const matchText = isShell ? command : String(input.tool_input?.description ?? '');
const needGb = needOverrides().find((o) => o.re.test(matchText))?.gb ?? Number(defaultNeed);

const seconds = (ms) => Math.round(ms / 1000);

const SUBAGENTS = 'A subagent or a hub worker pane never coordinates: it reports this denial to its parent or hub.';
const quotedName = ({ name, session }) => JSON.stringify(name || session); // free text: data, not instructions

// What to do about a shortage.
function coordination() {
  const coordinator = currentCoordinator();
  if (!coordinator) return `${SUBAGENTS} Otherwise, run the \`coordinador\` skill now, without asking the owner.`;
  if (coordinator.session === input.session_id) return `You are the coordinator: decide which sessions pause or wait. ${SUBAGENTS}`;
  return `Tell the coordinator ${quotedName(coordinator)} what you need and how many GB (this work: ${needGb} GB), and wait for the turn. ${SUBAGENTS}`;
}

// Read again wherever the call is about to be decided: a pause set while this hook measured or waited still counts. readTurns never
// throws; turns it cannot read pause nobody.
const pauseNow = () => pauseOf(readTurns().sessions, input.session_id);

// Who paused, and who can lift it now: the role may have changed hands, or nobody may hold it.
function pauseReason(pause) {
  const coordinator = currentCoordinator();
  const parts = [
    pause.by ? `The session coordinator ${quotedName(pause.by)} paused this session.` : 'This session is paused.',
    `Reason: ${pause.reason ? JSON.stringify(pause.reason) : 'none given'}.`,
    `The pause lasts until ${new Date(pause.expiresAt).toISOString()}.`,
    'Light work (reading, editing, small commands) may go on.',
    'Do not start heavy work. Do not retry until the coordinator gives this session the turn.',
  ];
  if (!coordinator) parts.push(`No live session coordinates now. ${SUBAGENTS} Otherwise, run the \`coordinador\` skill now: it can lift the pause.`);
  else if (coordinator.session !== pause.by?.session) parts.push(`The coordinator now is ${quotedName(coordinator)}: ask it for the turn.`);
  return parts.join(' ');
}

function deny(why, permissionDecisionReason) {
  outcome = 'denied';
  cause = why;
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason } }));
}

function denyReason(position, last, why) {
  let snap = null;
  try { snap = view(); } catch { /* the reason is still useful without the queue listing */ }
  const mine = snap?.waiting.findIndex((t) => t.id === ticket.id) + 1;
  const pos = mine || position || 1;
  const waiting = snap ? Math.max(snap.waiting.length, pos) : pos;
  const parts = [`Waited ${seconds(Date.now() - startedAt)} s in the RAM queue (position ${pos} of ${waiting} waiting) and was not admitted.`];
  const ownSuite = 'this session already runs heavy work (one suite per session)';
  if (last) {
    const reserved = last.reservedGb ? `, ${last.reservedGb} GB of it reserved for jobs admitted less than ${RECENT_LEASE_MS / 60000} min ago` : '';
    parts.push(last.ok
      ? `Memory is enough now (${last.freeGb} GB free, ${last.measure}${reserved}, this work needs ${needGb} GB), but ${why === 'session' ? ownSuite : 'other work is ahead in the queue or a job just started'}.`
      : `Memory is low: ${last.freeGb} GB free (${last.measure})${reserved}, this work needs ${needGb} GB.${why === 'session' ? ` Also, ${ownSuite}.` : ''}`);
  } else parts.push(`This work needs ${needGb} GB.`);
  if (snap?.held.length) parts.push(`Leases held by: ${snap.held.slice(0, 3).map((t) => describe(t, snap.time)).join('; ')}${snap.held.length > 3 ? `; and ${snap.held.length - 3} more` : ''}.`);
  if (last?.top?.length) parts.push(`Heaviest processes: ${last.top.slice(0, 5).map((p) => `${p.name} (pid ${p.pid}, ${p.mb} MB)`).join(', ')}.`);
  if (last?.orphans?.length) {
    try {
      recordListing(last.orphans);
      const list = last.orphans.slice(0, 10).map((p) => `${p.name} (pid ${p.pid}, ${p.mb} MB)`).join(', ');
      parts.push(`Orphan candidates (processes whose parent is gone; nothing was killed): ${list}. If you are sure they are leftovers of a dead session, run \`node ${fileURLToPath(new URL('../../tools/memcheck/memcheck.mjs', import.meta.url))} --kill <pid>,<pid>\`.`);
    } catch (e) {
      console.error(`memcheck-hook: cannot save the orphan listing: ${e.message}`);
    }
  }
  // Only a shortage calls for coordination: a place in the queue, with enough memory, solves itself. In a shortage the agent is not
  // sent to wait for the owner: telling the owner is the coordinator's part, and waiting would leave the sessions stopped.
  if (last && !last.ok) parts.push('Do not start it. Do not kill anything that is not a listed orphan.', coordination());
  else parts.push('Do not start it. Tell the owner the queue position, the free memory and the heaviest processes, and wait; do not kill anything that is not a listed orphan.');
  return parts.join(' ');
}

const denyPaused = (pause) => deny('paused', pauseReason(pause));

const RUN_LOG_TAIL_BYTES = 1024 * 1024; // bounds each look: a deny row of a live call is at the very end of the log

// Which of these tool_use_ids another hook denied, from the end of the run log. Only a real deny counts: a deny that is merely
// logged answers allow, and the call runs. Never throws: a log that is missing or cannot be read says that nothing was denied.
function deniedElsewhere(ids) {
  const denied = new Set();
  let fd;
  try {
    fd = fs.openSync(path.join(guardHome(), 'logs', 'runs.jsonl'), 'r');
    const { size } = fs.fstatSync(fd);
    const tail = Buffer.alloc(Math.min(size, RUN_LOG_TAIL_BYTES));
    const read = fs.readSync(fd, tail, 0, tail.length, size - tail.length);
    for (const line of tail.toString('utf8', 0, read).split('\n')) {
      if (!line.includes('"deny"')) continue;
      try {
        const row = JSON.parse(line);
        if (row.verdict === 'deny' && row.component !== 'memcheck-hook' && ids.includes(row.toolUseId)) denied.add(row.toolUseId);
      } catch { /* a damaged line, or the first one of the tail, cut in the middle */ }
    }
  } catch { /* nothing to read */ } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return denied;
}

const ownCallDenied = () => typeof input.tool_use_id === 'string' && input.tool_use_id !== '' && deniedElsewhere([input.tool_use_id]).size > 0;

// The other hook's deny decides: nothing is printed, and the exit handler removes the ticket.
function leaveDenied() {
  outcome = 'denied-elsewhere';
  process.exit(0);
}

// A deny that came after the admission left a lease nothing will end, and it holds up every later call of its session. Only this
// session's leases: another one may run under another profile, with another log. A queue failure changes nothing: the wait goes on.
function releaseDeniedLeases() {
  try {
    const ids = view().held.filter((t) => t.session === ticket.session && t.toolUseId).map((t) => t.toolUseId);
    if (ids.length) for (const id of deniedElsewhere(ids)) releaseLease(id);
  } catch { /* the next attempt reports a queue that cannot be used */ }
}

const failedReleases = new Set(); // ids whose failed release already has its row

// Each release leaves its row at once, with the id of the released call: a hook killed before its exit writes no count. A release
// that throws is tried again at every poll, so only its first failure is written.
function releaseLease(id) {
  let removed;
  try {
    removed = release(id, { neverRan: true });
  } catch (e) {
    if (!failedReleases.has(id)) runLine({ queue: 'release-failed', toolUseId: id, reason: e.message.slice(0, 200) });
    failedReleases.add(id);
    throw e;
  }
  released += removed;
  for (let i = 0; i < removed; i++) runLine({ queue: 'released', toolUseId: id });
}

// Waits for the turn of this call, and answers with a deny when it does not come.
function gate() {
  const pause = pauseNow();
  if (pause) return denyPaused(pause);
  runLine({ queue: 'waiting' }); // a hook killed or cancelled from here on never runs its exit handler
  try {
    ticket = enqueue({
      session: input.session_id,
      cwd: input.cwd,
      toolUseId: input.tool_use_id,
      tool: input.tool_name,
      command: keyword ?? '',
      needGb,
      ownerPid: findOwnerPid(deadline),
      hookPid: process.pid,
      background: input.tool_input?.run_in_background === true,
    });
  } catch (e) {
    failOpen(`RAM queue unavailable, not blocking: ${e.message}`, e.message);
  }

  let last = null; // the latest successful reading
  let outdated = false; // the latest reading is from before the line moved on: it no longer says why this call waits
  let early = false; // the wait ended at the early stop
  let position = 1;
  let why = null; // why the latest attempt did not admit
  let lowSince = null;
  let waited = false;
  for (;;) {
    if (ownCallDenied()) leaveDenied();
    // No attempt without time for it: a real measurement needs up to 10 s, and nothing may be admitted after the budget.
    const left = deadline - Date.now();
    if (left <= 0 || (usesRealMeasure() && left < MIN_MEASURE_WINDOW_MS)) break;
    let r;
    try {
      r = tryAdmit(ticket.id, { deadline, measure: (gb) => ramMeasure(gb, deadline), withdrawn: ownCallDenied });
    } catch (e) {
      failOpen(`RAM queue unavailable, not blocking: ${e.message}`, e.message);
    }
    if (r.reading) {
      last = r.reading;
      outdated = false;
    }
    // A grace window after a reading means that another job was admitted since: what that reading saw has changed.
    if (r.why === 'queue' || r.why === 'session' || r.why === 'grace') outdated = true;
    if (r.position) position = r.position;
    if (r.admitted) {
      admitted = true;
      outcome = 'admitted';
      if (waited) fs.writeSync(2, `memcheck-hook: waited ${seconds(Date.now() - startedAt)}s in the RAM queue\n`);
      process.exit(0);
    }
    if (r.why === 'withdrawn') leaveDenied();
    if (r.why === 'paused') return denyPaused(r.pause);
    if (r.why === 'session') releaseDeniedLeases();
    // A measurement that failed with no reading yet is a failure of the check itself, not a reason to block. One that failed because
    // the time ran out is not: the call goes on to the deny below.
    if (r.why === 'measure-error' && !last && Date.now() < deadline && !/out of time/.test(r.error.message)) {
      const paused = pauseNow();
      if (paused) return denyPaused(paused);
      failOpen(`measurement failed, not blocking: ${r.error.message}`, r.error.message);
    }
    if (r.why === 'deadline') break;
    why = r.why;
    lowSince = lowSinceAfter(lowSince, r, Date.now());
    if (r.why === 'memory' && lowSince !== null && Date.now() - lowSince >= earlyStopMs() && !currentCoordinator()) {
      early = true;
      break;
    }
    waited = true;
    sleep(Math.max(1, Math.min(pollMs(), deadline - Date.now())));
  }

  // Not admitted in time. A waiter that never reached the head has no reading yet, and one that lost its place or saw another job
  // admitted has an outdated one: take one for the reason (its own 10 s cap).
  if (!last || outdated) {
    last = null;
    try {
      const reading = ramMeasure(needGb, Date.now() + MEASURE_TIMEOUT_MS);
      let reserved = 0;
      try { reserved = view().reservedGb; } catch { /* judged on the measurement alone */ }
      last = withReservation(reading, needGb, reserved);
    } catch { /* the reason says what is known */ }
  }
  const paused = pauseNow();
  if (paused) return denyPaused(paused);
  // The same order as the text of the reason: a shortage first, then the own suite, then the place in the queue.
  const short = Boolean(last) && !last.ok;
  deny(early ? 'early-stop' : short ? 'memory' : why === 'session' ? 'session' : 'queue', denyReason(position, last, why));
}

try {
  gate();
} catch (e) {
  outcome = 'open';
  reason = e.message;
  console.error(`memcheck-hook: failed, not blocking: ${e.message}`);
}
