// Shared core of the Kaizen guard hooks (PreToolUse). A guard is a small script that hands its rules to runGuard();
// the core reads the hook input, runs the rules, settles each finding (retry cap, ceiling, allowlist, hatch, mode),
// writes the log and answers Claude Code. See README.md in this folder.
//
//   runGuard({ name, rules, budgetMs })
//   rule    = { name, judge?, critical?, enforce?, recordsFirst?, hatchValid?(reason, ctx), ownerOverCap?, check(ctx) }
//   ctx     = { input, role, caller, isMain, mode, hatch, deadline }
//   finding = check() returns a falsy value (nothing found) or { verdict: 'deny'|'ask'|'info', reason, recover?, subject?, state?, tokenClass?, pane?, trigger?, class?, head?, once? }
//
// recordsFirst is for a new rule of a guard that blocks: with no entry of its own in guards.json its mode is log, whatever
// the mode of its guard, and while it is log its findings add nothing to the counts of the session, so it cannot weaken the
// rules that block. Such a deny finding may carry once (a plain tag): one would-deny line per session, guard, rule and tag.
//
// reason is logged and shown to the agent, so a rule writes fixed text plus at most a token class, never the command
// or a matched secret. subject is only matched against allowlist entries; it is never logged, and neither is an entry's match
// text (it can name a folder). An allowed finding logs the entry's reason as `allowlist` and `allowEntry` = "<index in allow>:<first 12
// hex of the sha256 of match>", so the log says which entry let it through. state is how far a check that decides the subject got: it is
// logged only when it is one of STATES (a fixed set of names, never a path, url or command), so a deny that has no subject says why.
// Infrastructure failure (bad stdin, a bad guards.json, a throwing rule, a failed log write): a reason on stderr and
// exit 1, which a hook registered with onFailure "block" turns into a blocked call in every mode.
// Time: the budget counts from process start. ctx.deadline is its end as an absolute Date.now() value; a rule that loops
// or starts a process checks it. A guard that runs out of time (a rule or the state lock overran, or a rule threw after
// the deadline) is not an infrastructure failure: it answers deny, logs the rule guard-budget and exits 0.
// Refusal: a rule that cannot inspect a call on purpose throws GuardRefusal. That is not an infrastructure failure either: it
// answers deny in every mode, logs the rule guard-refusal and exits 0. A refusal may carry the findings collected before it:
// they are settled (logged and counted) as in any other run, and the answer is still the refusal's deny.
// Run log: every run (allow, ask, deny, budget deny) appends one line to logs/runs.jsonl, so a guard that flags nothing still
// shows it ran. logRun is exported for hooks that do not use runGuard. A failed write is noted on stderr and never fails the run:
// the decision log is the fail-closed path.
// Past RUN_LOG_MAX the run log rotates to runs.1.jsonl; a rotation that cannot run now costs no line and is retried later.
// Environment, for tests only: KAIZEN_GUARD_HOME replaces the guard home (guards.json, logs/, state/);
// KAIZEN_GUARD_FORCE_FAIL=<guard name> makes that guard (and no other) fail at once; KAIZEN_GUARD_BUDGET_MS=<n> replaces the
// default budget of a guard that sets none, and KAIZEN_GUARD_RUN_LOG_MAX=<bytes> the run log limit, both read only when
// KAIZEN_GUARD_TEST=1 is also set and the value is a positive number.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tokenClass } from './token-shapes.mjs';

// names a finding may carry in `state` (the push state check of publish-guard); anything else is dropped from the log
const STATES = new Set(['no-git', 'git-error', 'timeout', 'not-config-origin', 'urls-not-one', 'push-config', 'submodule-recurse', 'ssh-invalid', 'url-invalid', 'ok']);
const REPEAT_CAP = 3; // the same caller hitting the same rule this many times in one session is denied
const SESSION_CEILING = 20; // denies in one session before every further flagged call is answered ask
const DEFAULT_BUDGET_MS = 14000; // the hook timeout in settings.json is 15 s; node start costs about 0.1 s, so 14 s leaves 1 s to fail cleanly
// A test needs a short budget without waiting 14 s; a live run never sets KAIZEN_GUARD_TEST.
const testBudgetMs = () => { const n = Math.floor(Number(process.env.KAIZEN_GUARD_BUDGET_MS)); return process.env.KAIZEN_GUARD_TEST === '1' && Number.isFinite(n) && n >= 1 ? n : undefined; };
const LOCK_WAIT_MS = 3000;
const LOCK_STALE_MS = 10000;
const ONCE_LOCK_WAIT_MS = 300; // a rule that only records must not slow a call
const HATCH_LOG_MAX = 200;
// Past this size runs.jsonl moves to runs.1.jsonl (one generation kept). The liveness check judges a 7-day window, so one
// generation must hold 7 days: a busy day wrote 62,208 run lines (10.9 MB), and 96 MB holds 7 such days with room to spare.
const RUN_LOG_MAX = 96 * 1024 * 1024;
const SLOW_RUN_MS = 2000; // a run over this gets slow: true: node start plus the rules ran far longer than a normal call (the hook timeout is 15 s)
// A test needs a limit it can reach without writing 96 MB.
const runLogMax = () => { const n = Number(process.env.KAIZEN_GUARD_RUN_LOG_MAX); return process.env.KAIZEN_GUARD_TEST === '1' && n >= 1 ? n : RUN_LOG_MAX; };

class InfraFailure extends Error {}
// Answered as a deny, not exit 1: Claude Code would block the call with no log row. Exported so a guard can signal that a
// subprocess it started was killed by its own timeout (a process cut short before the deadline is still an overrun).
export class BudgetExceeded extends InfraFailure {}
// The one way for a guard to refuse a call it will not let through unread. `reason` is logged, so it is fixed text with no
// path and no program output; `message` and `recover` are only shown to the agent. `findings` (optional) maps a rule name of
// this guard to what that rule had already found: without settling them, a refused call would never count towards the retry cap.
export class GuardRefusal extends Error {
  constructor(reason, message, recover = 'stop and ask the orchestrator.', findings) {
    super(message);
    this.reason = reason;
    this.recover = recover;
    this.findings = findings;
  }
}

// The guard home is the kaizen/ folder the guard was installed into (<target>/kaizen/hooks/lib/guard-core.mjs, with the
// installer's manifest.json two folders up), so a project-scope install keeps its own config, log and state. A copy run
// from a clone has no manifest there and uses ~/.claude/kaizen.
export const guardHome = () => {
  if (process.env.KAIZEN_GUARD_HOME) return process.env.KAIZEN_GUARD_HOME;
  const installed = fileURLToPath(new URL('../..', import.meta.url));
  return fs.existsSync(path.join(installed, 'manifest.json')) ? installed : path.join(os.homedir(), '.claude', 'kaizen');
};

// The hatch is the first line of the command, a comment in bash, sh and PowerShell: `# kaizen-allow <rule>: <reason>`.
export function parseHatch(command) {
  const first = String(command ?? '').split(/\r?\n/, 1)[0];
  const m = /^#\s*kaizen-allow\s+([a-z][a-z0-9-]*):\s*(\S.*?)\s*$/.exec(first);
  return m ? { rule: m[1], reason: m[2] } : null;
}

// A hatch reason is free text typed into a command, so a pasted token must never reach the log.
const hatchText = (reason) => { const cls = tokenClass(reason); return cls ? `[redacted:${cls}]` : reason.slice(0, HATCH_LOG_MAX); };

// A hatch reason that quotes the owner's words ("..." or curly quotes), for a rule that needs the owner's say-so. The pairs
// are read from the left and each is used up, so what stands between two quotes is no quote. A straight and a curly mark
// pair only when there is no pair of one kind. No alternative can scan a long line twice.
const SAME_MARKS = /"([^"]*)"|\u201c([^\u201c\u201d]*)\u201d/g;
const MIXED_MARKS = /["\u201c][^"\u201d]*(?:["\u201d]|$)/g;
// Three whole characters or more with a letter or a digit, and not the `<...>` of the form that a refusal shows.
const holdsWords = (quoted) => {
  const text = quoted.trim();
  return [...text].length >= 3 && /[\p{L}\p{N}]/u.test(text) && !/^<[^<>]*>$/.test(text);
};
export const ownerQuote = (reason) => {
  let quoted = [...reason.matchAll(SAME_MARKS)].map((m) => m[1] ?? m[2]);
  if (!quoted.length) quoted = (reason.match(MIXED_MARKS) ?? []).filter((m) => /.["\u201d]$/s.test(m)).map((m) => m.slice(1, -1));
  return quoted.some(holdsWords);
};

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function readInput() {
  let input;
  try {
    input = JSON.parse(fs.readFileSync(0, 'utf8'));
  } catch (e) {
    throw new InfraFailure(`cannot read the hook input: ${e.message}`);
  }
  if (!isObject(input)) throw new InfraFailure('cannot read the hook input: not a JSON object');
  return input;
}

// guards.json: { guards: { <name>: { mode: 'log'|'enforce', rules?: { <rule>: 'log'|'enforce' } } }, allow: [{ guard, rule, match, reason }] }.
// A rule without an entry in rules takes the guard mode (log for a rule with recordsFirst). A missing file means no entries (every guard in log mode); an
// unreadable or invalid one, or a rules entry that is not log or enforce, is an infrastructure failure. Exported so a hook that is not a
// guard (memcheck-hook) can read its own entry of guards; other keys of an entry are ignored here.
export function loadConfig() {
  const file = path.join(guardHome(), 'guards.json');
  const bad = (why) => new InfraFailure(`guards.json is not valid (${why}): ${file}`);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { guards: {}, allow: [] };
    throw new InfraFailure(`cannot read guards.json: ${e.message}`);
  }
  let cfg;
  try { cfg = JSON.parse(raw); } catch (e) { throw bad(e.message); }
  if (!isObject(cfg)) throw bad('not a JSON object');
  const guards = cfg.guards ?? {};
  if (!isObject(guards)) throw bad('"guards" is not an object');
  for (const [name, g] of Object.entries(guards)) {
    if (!isObject(g) || !['log', 'enforce'].includes(g.mode)) throw bad(`guard ${name}: mode must be "log" or "enforce"`);
    if (g.rules === undefined) continue;
    if (!isObject(g.rules)) throw bad(`guard ${name}: rules must be an object`);
    for (const [rule, m] of Object.entries(g.rules)) {
      if (!['log', 'enforce'].includes(m)) throw bad(`guard ${name}: rule ${rule} must be "log" or "enforce"`);
    }
  }
  if (!Array.isArray(cfg.allow ?? [])) throw bad('"allow" is not an array');
  const allow = (cfg.allow ?? []).map((a, i) => {
    if (!isObject(a) || ['guard', 'rule', 'match', 'reason'].some((k) => typeof a[k] !== 'string' || !a[k].trim())) throw bad(`allow entry ${i} needs guard, rule, match and reason`);
    try { return { ...a, re: new RegExp(a.match) }; } catch (e) { throw bad(`allow entry ${i}: ${e.message}`); }
  });
  return { guards, allow };
}

function writeLog(entry) {
  const dir = path.join(guardHome(), 'logs');
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'guards.jsonl'), `${JSON.stringify(entry)}\n`);
  } catch (e) {
    throw new InfraFailure(`cannot write the guard log: ${e.message}`);
  }
}

let lastDecision = 0;
// The decision line of a hook that is no guard (the close hook), with the fields of a guard line, so that guard-report counts
// it like one: call it once for each decision. Extra fields follow those of the line and never replace them. It throws when the
// line cannot be written, and the caller decides what that means. Two calls of one process never carry the same time: the
// readiness count names a case by its time and session, so two decisions of one Stop would become one case. The line is read
// by people and agents: reason and the extra values are fixed text plus ids, never a command, a path a shell would read or a
// secret, and a value from outside goes into reason through shellWord (tools/compliance).
export function logDecision({ guard, rule, verdict, reason, session, caller = 'main', ...extra }) {
  lastDecision = Math.max(Date.now(), lastDecision + 1);
  const line = { time: new Date(lastDecision).toISOString(), session: String(session ?? ''), caller, guard, rule, verdict, hatch: null, allowlist: null, reason };
  // Spread twice: the fields of the line come first, and theirs are the values that stay.
  writeLog({ ...line, ...extra, ...line });
}

// The modes of a hook that is no guard, from its own entry of guards.json: call it with the entry name, then ask modeOf(rule)
// for the mode of each rule, which is its own, else that of the entry, else log. The rule names of each entry are listed in
// hook-rules.json beside this file. unknown holds the names guards.json gives that the list lacks: they have no effect, and
// the hook says so (a guard fails closed on one, see runGuard). It throws what loadConfig throws.
export function hookRules(entry) {
  const known = JSON.parse(fs.readFileSync(new URL('./hook-rules.json', import.meta.url), 'utf8'))[entry] ?? [];
  const { mode = 'log', rules = {} } = loadConfig().guards[entry] ?? {};
  return {
    modeOf: (rule) => (known.includes(rule) && Object.hasOwn(rules, rule) && rules[rule]) || mode,
    unknown: Object.keys(rules).filter((rule) => !known.includes(rule)),
  };
}

// Takes a lock file that must not exist yet and writes the owner's token into it.
const claim = (lock, owner = '') => {
  try {
    const fd = fs.openSync(lock, 'wx');
    try { fs.writeSync(fd, owner); } finally { fs.closeSync(fd); }
    return true;
  } catch (e) { if (e.code !== 'EEXIST') throw e; return false; }
};
const isStale = (lock) => Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS;

// Hooks that reach the limit together must rotate once: a second rename would move the new, small file over runs.1.jsonl.
// So only the holder of runs.jsonl.lock renames, and it reads the size again inside. Nobody waits: a hook that finds the lock
// taken only appends. A lock older than LOCK_STALE_MS was left by a crashed hook; only the holder of <lock>.break removes it,
// after reading its age again, so a hook that saw the old lock cannot remove the fresh one that replaced it.
// shortcut: a .break left by a crash is removed on its age alone, so two hooks could then both hold it for a moment; that
// takes two crashed hooks and a race within microseconds. A holder that sleeps over LOCK_STALE_MS between its size read and
// its rename can still lose a generation: another hook breaks its lock and rotates, and the late rename replaces runs.1.jsonl.
function rotateRunLog(dir, file, max, component) {
  const lock = `${file}.lock`;
  const owner = `${process.pid}.${Math.random().toString(36).slice(2)}`;
  if (claim(lock, owner)) {
    try {
      if (fs.statSync(file).size > max) {
        try { fs.renameSync(file, path.join(dir, 'runs.1.jsonl')); } catch (e) {
          // ENOENT means the file is already gone. Any other error leaves the log growing past the limit, so it is said.
          if (e.code !== 'ENOENT') try { fs.writeSync(2, `${component}: cannot rotate the run log now: ${e.message}\n`); } catch { /* nothing left to report to */ }
        }
      }
    } finally {
      try { if (fs.readFileSync(lock, 'utf8') === owner) fs.rmSync(lock, { force: true }); } catch { /* the lock was broken meanwhile */ }
    }
    return;
  }
  if (!isStale(lock)) return;
  const breaker = `${lock}.break`;
  if (!claim(breaker)) {
    if (isStale(breaker)) fs.rmSync(breaker, { force: true });
    return;
  }
  try { if (isStale(lock)) fs.rmSync(lock, { force: true }); } finally { fs.rmSync(breaker, { force: true }); }
}

// Appends { time, session, component, toolUseId, ms } (plus slow: true over SLOW_RUN_MS and any extra field) to logs/runs.jsonl.
// Never throws: returns false and notes stderr when the line cannot be written.
export function logRun(component, options) {
  try {
    const { session = '', toolUseId = null, ms = null, ...extra } = options ?? {}; // null options mean none
    const dir = path.join(guardHome(), 'logs');
    const file = path.join(dir, 'runs.jsonl');
    fs.mkdirSync(dir, { recursive: true });
    try {
      const max = runLogMax();
      if (fs.statSync(file).size > max) rotateRunLog(dir, file, max, component);
    } catch { /* no log yet, or it cannot rotate now (EPERM, EBUSY, EACCES): the line is still appended, a later call retries */ }
    fs.appendFileSync(file, `${JSON.stringify({ time: new Date().toISOString(), session: String(session ?? ''), component, toolUseId, ms, ...(ms > SLOW_RUN_MS ? { slow: true } : {}), ...extra })}\n`);
    return true;
  } catch (e) {
    try { fs.writeSync(2, `${component}: cannot write the run log: ${e.message}\n`); } catch { /* nothing left to report to */ }
    return false;
  }
}

const logGuardRun = (name, input, verdict) => logRun(name, { session: input.session_id, toolUseId: typeof input.tool_use_id === 'string' ? input.tool_use_id : null, ms: Math.round(performance.now()), verdict });

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Counters are read, changed and renamed into place under a lock file, so parallel hooks lose no count.
// A lock left by a crashed hook is broken after 10 s by renaming it away (one hook wins the rename), and a hook releases
// only a lock that still holds its own token. Exported for tests.
// shortcut: a hook that stats a stale lock just before another hook replaces it could rename the fresh lock away; that
// needs a lock older than 10 s to be broken twice within microseconds and can only lose one count of a safety brake.
export function withState(session, change, deadline = Infinity) {
  const file = path.join(guardHome(), 'state', `guards-${String(session || 'unknown').replace(/[^\w-]/g, '_')}.json`);
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const giveUp = Math.min(Date.now() + LOCK_WAIT_MS, deadline); // never wait past the guard's own deadline
  const owner = `${process.pid}.${Math.random().toString(36).slice(2)}`;
  let fd;
  while (fd === undefined) {
    try {
      fd = fs.openSync(lock, 'wx');
      fs.writeSync(fd, owner);
    } catch (e) {
      if (!['EEXIST', 'EPERM', 'EACCES'].includes(e.code)) throw new InfraFailure(`cannot lock the guard state: ${e.message}`);
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) {
          const stale = `${lock}.${process.pid}.stale`;
          fs.renameSync(lock, stale);
          fs.rmSync(stale, { force: true });
        }
      } catch { /* released or broken by another hook meanwhile */ }
      if (Date.now() > giveUp) throw new BudgetExceeded('cannot lock the guard state: timed out'); // the wait cap may end before the deadline: still an overrun
      sleepSync(5 + Math.floor(Math.random() * 15));
    }
  }
  try {
    let state;
    try {
      state = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      if (e.code !== 'ENOENT') throw new InfraFailure(`cannot read the guard state: ${e.message}`); // a damaged file must not reset the brake
      state = { denies: 0, hits: {} }; // first use of the session
    }
    if (!isObject(state) || !isObject(state.hits) || !Number.isInteger(state.denies)) throw new InfraFailure(`the guard state is not valid: ${file}`);
    const before = JSON.stringify(state);
    const result = change(state);
    if (JSON.stringify(state) !== before) {
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state));
      for (let i = 0; ; i++) {
        try { fs.renameSync(tmp, file); break; } catch (e) { if (i >= 5) throw e; sleepSync(10); }
      }
    }
    return result;
  } catch (e) {
    throw e instanceof InfraFailure ? e : new InfraFailure(`cannot update the guard state: ${e.message}`);
  } finally {
    fs.closeSync(fd);
    try { if (fs.readFileSync(lock, 'utf8') === owner) fs.rmSync(lock, { force: true }); } catch { /* the lock was broken meanwhile */ }
  }
}

// Whether this session already logged the finding named by key, marking it if not. A state that cannot be read, or that
// stays locked for ONCE_LOCK_WAIT_MS, answers no, so the line is written again: a rule that only records never stops a call.
function recordedBefore(session, key, deadline) {
  try {
    return withState(session, (state) => {
      state.once ??= {};
      if (state.once[key]) return true;
      state.once[key] = true;
      return false;
    }, Math.min(Date.now() + ONCE_LOCK_WAIT_MS, deadline));
  } catch { return false; }
}

// A rule that throws once the deadline has passed ran out of time (a subprocess it started was cut short): a budget overrun.
async function evaluate(rules, ctx, deadline, recordsOnly) {
  let timer;
  const over = new Promise((_, reject) => { timer = setTimeout(() => reject(new BudgetExceeded('rules went over the budget')), Math.max(0, deadline - Date.now())); });
  const found = [];
  try {
    await Promise.race([over, (async () => {
      for (const rule of rules) {
        let f;
        try { f = await rule.check(ctx); } catch (e) { throw Date.now() >= deadline ? new BudgetExceeded(e.message) : e; }
        if (!f) continue;
        if (!['deny', 'ask', 'info'].includes(f.verdict) || typeof f.reason !== 'string') throw new InfraFailure(`rule ${rule.name} returned an invalid finding`);
        found.push({ ...f, rule });
      }
    })()]);
  } finally {
    clearTimeout(timer);
  }
  // A synchronous rule cannot be interrupted: one that came back late with nothing to say used up the time. One that found
  // something (for example a search it cut short at the deadline) has answered, and its finding is the answer. A finding that is
  // only recorded answers nothing, so it does not stand in for the budget deny.
  if (Date.now() >= deadline && !found.some((f) => f.verdict !== 'info' && !recordsOnly(f.rule))) throw new BudgetExceeded('rules went over the budget');
  return found;
}

const respond = (input, verdict, text) => fs.writeSync(1, JSON.stringify({ hookSpecificOutput: { hookEventName: input.hook_event_name || 'PreToolUse', permissionDecision: verdict, permissionDecisionReason: text } }));

// Core-level deny, outside the findings (a guard that ran out of time, or a refusal): no allowlist and no hatch. It does not
// take the state lock (the lock may be what is stuck) and counts toward neither the retry cap nor the ceiling. The process
// exits at once: a rule's timer may still be pending.
function coreDeny(name, input, caller, rule, reason, text) {
  writeLog({ time: new Date().toISOString(), session: String(input.session_id ?? ''), caller, guard: name, rule, verdict: 'deny', hatch: null, allowlist: null, reason });
  respond(input, 'deny', text);
  logGuardRun(name, input, 'deny');
  process.exit(0);
}

function budgetDeny(name, input, caller, budgetMs) {
  const reason = `${name} could not finish in ${budgetMs} ms; retry the call, and tell the orchestrator if it repeats`;
  coreDeny(name, input, caller, 'guard-budget', reason, `${reason}.`);
}

const refusalDeny = (name, input, caller, e) => coreDeny(name, input, caller, 'guard-refusal', e.reason, `${e.message.replace(/\.?$/, '.')} Recover: ${e.recover}`);

export async function runGuard({ name, rules, budgetMs = testBudgetMs() ?? DEFAULT_BUDGET_MS }) {
  const deadline = Math.floor(Date.now() - performance.now()) + budgetMs; // whole ms (a child process timeout must be an integer); performance.now() counts from process start, so node start-up is inside the budget
  let input;
  let caller;
  let answered = 'allow'; // the decision the run line records; a finding that is only logged answers allow
  try {
    if (process.env.KAIZEN_GUARD_FORCE_FAIL === name) throw new InfraFailure('forced failure (tests only)');
    input = readInput();
    const config = loadConfig();
    // a rule name that matches nothing is a typo that would leave the rule in the guard mode, so it fails closed
    for (const key of Object.keys(config.guards[name]?.rules ?? {})) {
      if (!rules.some((r) => r.name === key)) throw new InfraFailure(`guards.json is not valid (guard ${name}: unknown rule ${key})`);
    }
    // a rule that records until its entry switches it cannot also be one that blocks with no entry
    const mixed = rules.find((r) => r.recordsFirst && (r.enforce || r.judge || r.critical));
    if (mixed) throw new InfraFailure(`rule ${mixed.name} is not valid: recordsFirst goes with no enforce, judge or critical`);
    const agentId = typeof input.agent_id === 'string' && input.agent_id ? input.agent_id : '';
    const role = agentId ? (input.agent_type || 'unknown') : 'main';
    caller = agentId ? `${role}:${agentId}` : 'main';
    const isMain = !agentId; // an agent_type of "main" on a subagent does not make it the main thread
    const mode = config.guards[name]?.mode ?? 'log';
    const command = typeof input.tool_input?.command === 'string' ? input.tool_input.command : '';
    const hatch = isMain ? parseHatch(command) : null; // only the main thread may use a hatch
    const ctx = { input, role, caller, isMain, mode, hatch, deadline };

    // enforce: true in code is never weakened by the config; otherwise the rule's entry in guards.json, else log for a rule
    // that records first, else the guard mode
    const configured = (rule) => config.guards[name]?.rules?.[rule.name];
    const modeOf = (rule) => (rule.enforce ? 'enforce' : configured(rule) ?? (rule.recordsFirst ? 'log' : mode));
    const recordsOnly = (rule) => rule.recordsFirst && modeOf(rule) === 'log';
    // fixed denies first, then rules set to enforce in code or in guards.json, so an ask from another rule cannot hide their deny.
    // A rule that only records goes with these, in the order of the guard: after the first deny nothing is settled, so nothing is recorded.
    const rank = (f) => (f.rule.judge || f.rule.critical ? 0 : f.rule.enforce || configured(f.rule) === 'enforce' || recordsOnly(f.rule) ? 1 : 2);
    let refusal; // a refusal that carries findings: they are settled below, then it is thrown again to answer
    let found;
    try { found = await evaluate(rules, ctx, deadline, recordsOnly); } catch (e) {
      if (!(e instanceof GuardRefusal) || !e.findings) throw e;
      refusal = e;
      found = rules.flatMap((rule) => (e.findings.has(rule.name) ? [{ ...e.findings.get(rule.name), rule }] : []));
    }
    const findings = found.sort((a, b) => rank(a) - rank(b));

    const log = (f, verdict, extra = {}) => writeLog({
      time: new Date().toISOString(),
      session: String(input.session_id ?? ''),
      caller,
      guard: name,
      rule: f.rule.name,
      verdict,
      hatch: null,
      allowlist: null,
      reason: f.reason,
      ...(f.tokenClass ? { tokenClass: f.tokenClass } : {}),
      ...(STATES.has(f.state) ? { state: f.state } : {}),
      ...(typeof f.pane === 'string' ? { pane: f.pane } : {}), // an opaque pane tag, set only by a rule that sanitized it
      ...(typeof f.trigger === 'string' ? { trigger: f.trigger } : {}), // a fixed word naming what made the rule fire
      ...(typeof f.class === 'string' ? { class: f.class } : {}), // a fixed word naming the kind of decision
      ...(typeof f.head === 'string' ? { head: f.head } : {}), // the subcommand word that decided, in a fixed shape
      ...extra,
    });
    const answer = (verdict, f, reason, recover) => {
      if (refusal) return; // the refusal answers, whatever the findings settle to
      const text = `${reason} Recover: ${recover ?? f.recover ?? 'stop and ask the orchestrator.'}`;
      answered = verdict;
      respond(input, verdict, text);
    };

    // Precedence: judge or critical deny > allowlist (never counted, never braked) > owner hatch > retry cap > ceiling > hatch > mode
    // (cap and ceiling only for a rule that acts in enforce mode: a rule with enforce: true, a rule set to enforce in guards.json, or any
    // rule of an enforce guard). A rule that records first meets neither the cap nor the ceiling while its mode is log. An owner hatch is a valid hatch for a rule with ownerOverCap and a hatchValid that demands the owner's
    // words: the cap and the ceiling stop an agent that keeps retrying on its own, and for such a rule the owner's words are a decision
    // they must not override. Any other hatch stays braked.
    // An enforced deny also beats an enforced ask and a ceiling ask, whatever the rule order: an ask can be approved, so it must
    // not stand in for a deny. The first ask is therefore held while the later findings are read. Past it only an enforced deny
    // is settled and logged, and nothing is counted: a count here would bring the ceiling closer, and a later deny of the
    // session would be answered ask.
    let held; // answers the held ask when no deny follows
    for (const f of findings) {
      if (held && (f.verdict !== 'deny' || modeOf(f.rule) !== 'enforce')) continue;
      if (f.verdict === 'info') { log(f, 'info'); continue; }
      if (f.rule.judge || f.rule.critical) { log(f, 'deny'); answer('deny', f, f.reason); break; } // nothing is held yet: this rank comes first

      const entryAt = config.allow.findIndex((a) => a.guard === name && a.rule === f.rule.name && typeof f.subject === 'string' && a.re.test(f.subject));
      const entry = config.allow[entryAt];
      const hatchOk = !entry && hatch && hatch.rule === f.rule.name && (!f.rule.hatchValid || f.rule.hatchValid(hatch.reason, ctx));
      const bypass = entry ? { allowlist: entry.reason, allowEntry: `${entryAt}:${crypto.createHash('sha256').update(entry.match).digest('hex').slice(0, 12)}` } : hatchOk ? { hatch: hatchText(hatch.reason) } : null;
      const key = `${name}|${caller}|${f.rule.name}`; // per guard: two guards may share a rule name
      const ruleMode = modeOf(f.rule);

      let outcome;
      if (f.verdict === 'ask') {
        outcome = bypass ? 'allow' : ruleMode === 'enforce' ? 'ask' : 'would-ask';
      } else if (recordsOnly(f.rule)) { // only recorded: no count, so no retry cap and no ceiling
        if (!bypass && typeof f.once === 'string' && recordedBefore(input.session_id, `${name}|${f.rule.name}|${f.once}`, deadline)) continue;
        outcome = bypass ? 'allow' : 'would-deny';
      } else {
        const settle = (state) => {
          if (entry) return 'allow'; // an owner-written allowlist entry counts toward neither the cap nor the ceiling
          const hits = state.hits[key] ?? 0;
          const forced = hits >= REPEAT_CAP - 1 ? 'repeat' : state.denies >= SESSION_CEILING ? 'ceiling' : '';
          if (bypass && (!forced || (hatchOk && f.rule.hatchValid && f.rule.ownerOverCap))) return 'allow';
          if (held) return forced || 'deny'; // past a held ask the counters are only read (the ceiling would just ask again)
          state.hits[key] = hits + 1;
          state.denies += 1;
          // the cap and the ceiling brake only a rule that acts in enforce mode (ruleMode); otherwise they log what they would have done
          if (forced) return ruleMode === 'enforce' ? forced : forced === 'repeat' ? 'would-deny' : 'would-ask';
          return ruleMode === 'enforce' ? 'deny' : 'would-deny';
        };
        try { outcome = withState(input.session_id, settle, deadline); } catch (e) {
          // the held ask already has its row: without this one the log would read as if the call had been asked
          if (held) log(f, 'deny', { reason: 'the guard state could not be read or was locked, so this call is blocked instead of asked' });
          throw Date.now() >= deadline && !(e instanceof BudgetExceeded) ? new BudgetExceeded(e.message) : e;
        }
      }

      if (held && outcome !== 'deny' && outcome !== 'repeat') continue;
      if (outcome === 'allow') { log(f, 'allow', bypass); continue; }
      if (outcome === 'repeat') {
        log(f, 'deny');
        // an ownerOverCap rule keeps its own recover text, which names the owner allow line that still works at the cap
        const recover = f.rule.ownerOverCap && f.recover ? `stop retrying; ${f.recover}` : 'stop retrying and ask the orchestrator for the next step.';
        answer('deny', f, `This caller hit rule ${f.rule.name} ${REPEAT_CAP} or more times in this session: stop and ask the orchestrator.`, recover);
        held = undefined; // answered: the held ask must not answer too
        break;
      }
      if (outcome === 'ceiling') {
        log(f, 'ask');
        held = () => answer('ask', f, `This session already has ${SESSION_CEILING} denies: every further flagged call needs a decision.`, 'ask the owner before continuing.');
        continue;
      }
      log(f, outcome);
      if (outcome === 'deny') { answer('deny', f, f.reason); held = undefined; break; }
      if (outcome === 'ask') held = () => answer('ask', f, f.reason);
    }
    held?.();
    if (refusal) throw refusal;
  } catch (e) {
    if ((e instanceof BudgetExceeded || e instanceof GuardRefusal) && input) {
      try { // a failed decision-log write stays fail closed
        if (e instanceof GuardRefusal) refusalDeny(name, input, caller, e);
        else budgetDeny(name, input, caller, budgetMs);
      } catch (logFailure) { e = logFailure; }
    }
    try { fs.writeSync(2, `${name}: ${e.message}\n`); } catch { /* nothing left to report to */ }
    process.exit(1);
  } finally {
    // reached by every answered run; the exits above (infrastructure failure, budget deny) never get here
    logGuardRun(name, input, answered);
  }
}
