#!/usr/bin/env node
// class: advisory - fails open by design: a failed memory check or a failed queue must never block work.
// PreToolUse hook: heavy work (a subagent launch, a test run, a build) waits its turn in a machine-wide FIFO queue shared by every
// Claude session (tools/memcheck/ramqueue.mjs), so two sessions never start heavy work on the same free memory. The call is admitted
// when it is the oldest waiter, free memory covers its need and the previous admission had time to allocate; until then the hook waits.
// It never kills anything: leftover orphan processes are listed (name, PID, MB) in a deny reason and the list is saved for `memcheck.mjs --kill`.
// Usage (hook command): node memcheck-hook.mjs [--need <GB>]   (default 6; a guards.json entry can set the need per command)
// Admitted: exit 0 with no output (one stderr note, "waited Ns in the RAM queue", when it had to wait). A subagent launch only passes the
// gate; a foreground Bash or PowerShell command keeps a lease until the memcheck-release hook ends it. Not admitted within the wait budget:
// the ticket is removed and the call is denied with the queue position, who holds leases, the last reading and the heaviest processes.
// The wait is one 540 s budget (the hook timeout is 600 s). When less than one measurement's time is left (10 s plus 1 s), the hook stops
// waiting and denies at once, and no admission is committed after the budget: running out of time is never a measurement failure.
// Any failure of the hook itself (bad input, a measurement error before any reading, a queue error such as a lock timeout or an
// unwritable folder) exits 0 with one message on stderr: it never blocks work on its own error. A damaged ticket file is not an error:
// the queue removes it and goes on. A measurement error after a reading only keeps the call waiting.
// The ticket keeps the tool name, the folder and the matched keyword (for example "npm test"), never the command line.
// Every call leaves one run line (logs/runs.jsonl under the guard home, through logRun) when the process ends, whatever the verdict, so a
// hook that stays silent still shows it ran; a call that reached the queue adds the outcome (queue: admitted, denied or open), the time
// waited and, for an open outcome, the reason (the error message). A line that cannot be written is noted on stderr and changes nothing.
// KAIZEN_MEMCHECK_DEADLINE_MS shortens the 540 s budget (never lengthens it) and is read only with KAIZEN_GUARD_TEST=1; tests only.
// The other test switches are in ramqueue.mjs.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { logRun, loadConfig } from '../lib/guard-core.mjs';
import { recordListing, MEASURE_TIMEOUT_MS } from '../../tools/memcheck/memcheck.mjs';
import { enqueue, tryAdmit, remove, view, findOwnerPid, ramMeasure, usesRealMeasure, pollMs, waitBudgetMs, sleep, describe } from '../../tools/memcheck/ramqueue.mjs';

// Case-insensitive; .cmd or .exe may follow the program name (Windows).
const HEAVY = [
  /\b(jest|vitest|tsc|playwright)\b/i,
  /\b(npm|pnpm|yarn)(\.cmd|\.exe)?\s+(run\s+)?(test|build)\b/i,
  /\bnode(\.exe)?\s+--test\b/i,
];
const deadline = Date.now() + waitBudgetMs();
const MIN_MEASURE_WINDOW_MS = MEASURE_TIMEOUT_MS + 1000; // a real measurement may take up to 10 s: less time than this is not enough for one

let input;
let ticket = null; // the ticket this call holds in the queue, if any
let admitted = false;
let outcome = null; // admitted | denied | open
let reason = null; // why a fail-open happened
const startedAt = Date.now();
process.on('exit', () => {
  if (ticket && !admitted) remove(ticket.id); // an error, a deny or a fail-open leaves no waiter behind
  logRun('memcheck-hook', {
    session: input?.session_id,
    toolUseId: typeof input?.tool_use_id === 'string' ? input.tool_use_id : null,
    ms: Math.round(performance.now()),
    ...(outcome ? { queue: outcome, waitedMs: Date.now() - startedAt, ...(reason ? { reason: reason.slice(0, 200) } : {}) } : {}),
  });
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
const keyword = isShell ? HEAVY.map((re) => re.exec(command)?.[0]).find(Boolean)?.toLowerCase().replace(/\s+/g, ' ') ?? null : null;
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

function denyReason(position, last) {
  let snap = null;
  try { snap = view(); } catch { /* the reason is still useful without the queue listing */ }
  const mine = snap?.waiting.findIndex((t) => t.id === ticket.id) + 1;
  const pos = mine || position || 1;
  const waiting = snap ? Math.max(snap.waiting.length, pos) : pos;
  const parts = [`Waited ${seconds(Date.now() - startedAt)} s in the RAM queue (position ${pos} of ${waiting} waiting) and was not admitted.`];
  if (last) {
    parts.push(last.ok
      ? `Memory is enough now (${last.freeGb} GB free, ${last.measure}, this work needs ${needGb} GB), but other work is ahead in the queue or a job just started.`
      : `Memory is low: ${last.freeGb} GB free (${last.measure}), this work needs ${needGb} GB.`);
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
  parts.push('Do not start it. Tell the owner the queue position, the free memory and the heaviest processes, and wait; do not kill anything that is not a listed orphan.');
  return parts.join(' ');
}

try {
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
  let position = 1;
  let waited = false;
  for (;;) {
    // No attempt without time for it: a real measurement needs up to 10 s, and nothing may be admitted after the budget.
    const left = deadline - Date.now();
    if (left <= 0 || (usesRealMeasure() && left < MIN_MEASURE_WINDOW_MS)) break;
    let r;
    try {
      r = tryAdmit(ticket.id, { deadline, measure: (gb) => ramMeasure(gb, deadline) });
    } catch (e) {
      failOpen(`RAM queue unavailable, not blocking: ${e.message}`, e.message);
    }
    if (r.reading) last = r.reading;
    if (r.position) position = r.position;
    if (r.admitted) {
      admitted = true;
      outcome = 'admitted';
      if (waited) fs.writeSync(2, `memcheck-hook: waited ${seconds(Date.now() - startedAt)}s in the RAM queue\n`);
      process.exit(0);
    }
    // A measurement that failed with no reading yet is a failure of the check itself, not a reason to block. One that failed because
    // the time ran out is not: the call goes on to the deny below.
    if (r.why === 'measure-error' && !last && Date.now() < deadline && !/out of time/.test(r.error.message)) {
      failOpen(`measurement failed, not blocking: ${r.error.message}`, r.error.message);
    }
    if (r.why === 'deadline') break;
    waited = true;
    sleep(Math.max(1, Math.min(pollMs(), deadline - Date.now())));
  }

  // Not admitted in time. A waiter that never reached the head has no reading yet: take one for the reason (its own 10 s cap).
  if (!last) {
    try { last = ramMeasure(needGb, Date.now() + MEASURE_TIMEOUT_MS); } catch { /* the reason says what is known */ }
  }
  outcome = 'denied';
  console.log(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: denyReason(position, last),
    },
  }));
} catch (e) {
  outcome = 'open';
  reason = e.message;
  console.error(`memcheck-hook: failed, not blocking: ${e.message}`);
}
