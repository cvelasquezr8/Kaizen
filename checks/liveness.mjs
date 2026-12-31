// Liveness check: every Kaizen component must be live. Reports one line per component (OK, BROKEN, DORMANT, UNKNOWN,
// EXCEPTION, IDLE, IDLE-BY-DESIGN or STALE-TRIGGER) and exits 1 on any BROKEN, DORMANT or UNKNOWN (fail closed: if
// something fails, all fail).
//
//   node checks/liveness.mjs [--home <dir>] [--kaizen <dir>] [--items <dir>] [--since YYYY-MM-DD]
//
// Components come from the committed Kaizen tree plus the Kaizen hooks wired in settings.json. Each one needs an
// entry in checks/liveness-triggers.json: { trigger, evidence, maxAgeDays }. Rules:
//   R1 every trigger event in the window needs its own run (same session and tool_use id, or, for runs-session
//      evidence, a run in the same session after the event and before the next one); each run covers one trigger.
//   R2 no trigger event: LIVE only when the last run is at most maxAgeDays old (day granularity), else DORMANT.
//   R3 any recorded failure in the window (guard-budget deny, hook failed or timed out, could-not-check) is BROKEN. A hook
//      time-out is none when the run logs show that the hooks of its call answered in time and the harness counted it late:
//      the call has an id, the named hook has a final line for it, no hook has two, and every final line of the call was
//      written from the call up to 15 s after it with an ms of at most 15 s. A final line is any run line of the call but the
//      queue lines of memcheck-hook that are no answer (waiting, released, release-failed). The line of the component,
//      whatever its state, and the summary count those calls. A tripwire could-not-check that only says the cwd is not in a
//      git repo is not a failure either: the live line of the component and the summary count those runs, and such a row
//      settles an earlier no-verdict of its agent.
//   R4 UNKNOWN when evidence cannot be read or parsed, the map entry is missing or the hook number cannot be mapped;
//      a missing projects folder is not that: it means no transcripts yet (the summary says so).
//   R5 precedence UNKNOWN, BROKEN, DORMANT, LIVE.   R6 an owner exception hides DORMANT, BROKEN or UNKNOWN until it expires.
//   R7 a Kaizen hook that no settings.json command wires is BROKEN: its code may be fine but it never runs.
//   R1a evidenceSince (map entry, ISO time): trigger events before it are dropped, and a session trigger counts only when
//      the session started at or after it; an invalid time, or an evidence row older than it (window or not), is UNKNOWN.
//   R1c a rejected (user-interrupted) tool_use call that no component logged a run line for never reached a hook: not a
//      trigger, counted once in the summary. An executed, denied or unanswered call with no run line stays a trigger,
//      except an unanswered one younger than 600 s: its hooks may still be waiting.
//   R1d a ledger close row with a truthy backfilled is not a trigger event.
//   R1e id-keyed run lines (not ledger or runs-session) are deduplicated by (session, id) before R1: a start line plus
//      an exit line of one call cover it once. Lines without an id are not deduplicated.
//   R1f a session that no run (a line of the turns command is none), guard, instruction or tripwire line names ran without
//      the Kaizen hooks (another engine, a scratch profile): none of its transcript events is a trigger, and the summary
//      counts it. Its failures still count.
//      A session stays when this cannot be told: a hook log does not read in full, or the run log of its profile (both,
//      for a session found in both) starts after its first event, or there is none, so its lines may have rotated away.
//   R1g a session trigger is covered by the mod heartbeat of its own session in the whole store: the mod writes it when
//      the session starts, which can be before the window the session is still prompted in. With no heartbeat in the
//      window, that older one dates the component. A prompt dated ahead (see JOBS) reaches no older heartbeat.
//   D4  an uncovered trigger older than the oldest kept run line (both run files, whole log) cannot be judged for runs
//      evidence: the log may have rotated its run away, so DORMANT would be a guess. A run within maxAgeDays drops it
//      (live); without one the component is STALE-TRIGGER, counted apart, and does not fail the check. A missed trigger
//      inside the log is still DORMANT (the newest one is named). No run log at all: no such rule.
//   CLASS a map entry may carry class "idle-by-design" with a reason: live on a recorded use in the window, else
//      IDLE-BY-DESIGN, never DORMANT. A failure counts only where R3 and R7 read one: a hook (guard-budget deny,
//      PreToolUse failure or time-out, not wired) and tripwire evidence (its verdicts). For every other part the class
//      says only that no use is no fault: a failure of theirs is not seen here.
//      It is UNKNOWN, as without the class, when the entry is wrong (incomplete, an invalid setting), its jobs cannot
//      load checks/schedule.mjs, a hook's settings.json cannot be read, or a failure source cannot be fully read and no
//      failure was kept. A class without a reason or an unknown class stops the check.
//   JOBS a map entry may name the daily jobs that run the component ("jobs": ["F63"]): a job that a line of the daily
//      runner, in the run log of either profile, reports as ok or found is a run at the time of that line, beside what
//      the evidence shows. A job line dated ahead by more than the clock allowance of checks/schedule.mjs is no run.
//      A name checks/schedule.json does not have, or jobs that is no list of names, is UNKNOWN.
//   PROFILES the default profile and, when <home>/.claude-worker exists, the worker profile: transcripts, run, guard
//      and instruction logs, heartbeats and mod data of both, merged by component. A hook failure and a settings matcher
//      are judged with the settings.json of the profile whose transcript produced the event, and D4 with its log. For a
//      session found in both profiles every judgement of a trigger or failure takes the stricter of the two, the line
//      saying profile ambiguous: a hook either numbering names failed, a call either matcher gives is a trigger, D4
//      judges it when either log can, and only a recent run in each log drops an older one. A run line in either log
//      still covers its call.
//      Which hooks exist and are wired, exceptions and owners come from the default profile. The summary counts two
//      profiles.
//   READ a session that reads a skill's SKILL.md is not a use of it (one that audits or cites the skill reads it too):
//      the line of a scan:skill component only ends in (read D), and its state and the counts are as without the read.
//   IDLE a request component (below) that nobody asked for in the window and that has no run within maxAgeDays is IDLE:
//      nothing failed and nothing is live. It is counted apart (counts.idle, `, <n> idle (<ids>)` in the summary), never
//      excepted, never counted live, and does not fail the check; an unanswered request is DORMANT like any trigger.
// Trigger kinds: none | tool_use:<matcher>|settings | agent_launch:any|background|foreground | prompt | session |
//   request:<regex> (case-insensitive; each owner prompt that matches is an event, id = the prompt, covered by a run in the
//   same session at or after it and before that session's next request, like runs-session evidence) |
//   ledger:close (each close row of the item ledgers is an event, id = its task; evidence is matched per event in time
//   order and consumed once. Ledger evidence: a row of the same item folder with the same task id, since ids repeat from
//   one item to the next, looked for in the whole ledger, so a row older than the window covers a close inside it. Any
//   other evidence: by time at or after the close).
// shortcut: hook:task-close-check uses trigger none + ledger:close evidence, because tools/metrics also writes close
//   rows, so that evidence cannot prove the hook ran; upgrade when the hook leaves its own run line.
// Evidence kinds: runs[:<component>] | runs-session | instructions | tripwire | ledger:<kind> | mod-heartbeat |
//   mod-data | scan:run|skill|agent | self (the check and its scan prove themselves by running).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { profileHomes, projectsOf, scan } from './liveness-scan.mjs';

// Loaded so that a failure is kept: the programs that import this one make their reports without the schedule module.
let schedule = null;
let scheduleError = null;
try { schedule = await import('./schedule.mjs'); } catch (e) { scheduleError = e; }
// With no module there is no known clock allowance, so it is 0: no prompt dated ahead counts for an older heartbeat.
// Run lines read as before.
const FUTURE = schedule?.FUTURE ?? 0;

const here = path.dirname(fileURLToPath(import.meta.url));
const DAY = 864e5;
const GRACE_MS = 600e3; // the longest PreToolUse hook timeout: a call this young may still be waiting for its hooks
// The shortest time limit a guard has had: a hook that wrote its line this soon after its call, and ran no longer than this,
// was in time under any limit set in the window. When every hook of the call was, its time-out is the harness counting late.
const ANSWER_MS = 15e3;
// The queue lines of memcheck-hook that are no answer: the one it writes before its wait, and those for a lease it gave back.
const NO_ANSWER = new Set(['waiting', 'released', 'release-failed']);
// A time-out that can still turn out answered: without an id its run lines cannot be told from those of another call.
const timedOutCall = (e) => e.outcome === 'timed out' && typeof e.id === 'string' && e.id !== '';
const HOOK_CMD = /kaizen[\\/]hooks[\\/]([\w-]+)[\\/]/;
const BY_DESIGN = 'idle-by-design';
const PASSING = new Set(['OK', 'IDLE', 'IDLE-BY-DESIGN', 'STALE-TRIGGER']); // no failure: never excepted, no owner task
const AMBIGUOUS = ', profile ambiguous'; // ends a line that rests on a transcript both profiles hold
// A tripwire row for a run started outside every git repository: the check ran to its end, so it is no failure of the hook.
const startedOutside = (r) => r.verdict === 'could-not-check' && r.reason === 'the cwd is not in a git repo';
// A run line as logRun writes it: a match is a well-formed record, so time, session, component and toolUseId are read
// without parsing it. Any other shape, a damaged line included, is left to the full parse. So is a later key that repeats
// one of the four or is written with escapes (it could repeat one): the full parse keeps the last value of a key.
const PLAIN = String.raw`"([^"\\\x00-\x1f]*)"`;
const TEXT = String.raw`"[^"\\\x00-\x1f]*(?:\\(?:["\\/bfnrt]|u[\da-fA-F]{4})[^"\\\x00-\x1f]*)*"`;
const VALUE = String.raw`(?:${TEXT}|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)`;
const KEY = String.raw`"(?!(?:time|session|component|toolUseId)")[^"\\\x00-\x1f]*"`;
const RUN_LINE = new RegExp(String.raw`^\{"time":${PLAIN},"session":${PLAIN},"component":${PLAIN},"toolUseId":(?:${PLAIN}|null)(?:,${KEY}:${VALUE})*\}$`);
const QUICK_MAX = 4096; // logRun lines are about 180 characters; a far longer one can overflow the pattern's stack
// The match of a run line, null when the full parse has to read it.
const quickRun = (line) => { try { return line.length <= QUICK_MAX ? RUN_LINE.exec(line) : null; } catch { return null; } };
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);
const split = (s) => s.split(/:(.*)/s); // [kind, rest] on the first colon
const wiredHooks = (settings) => new Set(Object.values(settings?.hooks || {}).flatMap((entries) => commands(entries)).flatMap((c) => HOOK_CMD.exec(c.command)?.[1] ?? []));
const commands = (entries) => (entries || []).flatMap((m) => (m.hooks || []).filter((h) => h.command).map((h) => ({ command: h.command, matcher: m.matcher })));
// "[command hook N]" is the 1-based position among all PreToolUse command hooks, Kaizen or not.
const preToolUse = (settings) => commands(settings?.hooks?.PreToolUse).map((c, i) => ({ n: i + 1, name: HOOK_CMD.exec(c.command)?.[1] ?? null, matcher: c.matcher }));
const readSettings = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
const compile = (matcher) => (matcher && matcher !== '*' ? new RegExp(`^(?:${matcher})$`) : null);
const logsOf = (dir) => path.join(dir, 'kaizen', 'logs');

// Component ids from the committed tree (git HEAD, so another session's unfinished work never flips the result)
// and from the Kaizen hooks wired in settings.json. Throws when the tree cannot be read.
export function enumerate(kaizen, settings) {
  const tracked = execFileSync('git', ['-C', kaizen, 'ls-tree', '-r', '--name-only', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20 }).split('\n');
  const has = new Set(tracked);
  const ids = new Set();
  for (const f of tracked) {
    let m;
    if ((m = /^tools\/([\w.-]+)\//.exec(f))) ids.add(`tool:${m[1]}`);
    if ((m = /^hooks\/([\w.-]+)\//.exec(f)) && m[1] !== 'lib') ids.add(`hook:${m[1]}`);
    if ((m = /^checks\/([\w.-]+)\.mjs$/.exec(f)) && !m[1].endsWith('.test')) ids.add(`check:${m[1]}`);
    if ((m = /^skills\/([\w.-]+)\//.exec(f))) ids.add(has.has(`skills/${m[1]}/hooks/register.tsx`) ? `mod:${m[1]}` : `skill:${m[1]}`);
    if ((m = /^agents\/([\w.-]+)\.md$/.exec(f))) ids.add(`agent:${m[1]}`);
  }
  if (!ids.size) throw new Error(`no components found in ${kaizen}`);
  for (const name of wiredHooks(settings)) ids.add(`hook:${name}`);
  return [...ids].sort();
}

// A missing file is no evidence; an unreadable file or any line that is not a JSON object with a valid time is an error.
// With `bad`, the error of such a line is collected there instead and every other line is still returned.
function readJsonl(file, bad) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return []; throw new Error(`${path.basename(file)}: ${e.message}`); }
  return text.split(/\r?\n/).flatMap((l, i) => {
    try { return parseLine(l, file, i + 1) ?? []; } catch (e) { if (!bad) throw e; bad.push(e); return []; }
  });
}
// One line as a row, null when it is blank.
function parseLine(l, file, n) {
  if (!l.trim()) return null;
  let o = null;
  try { o = JSON.parse(l); } catch { /* reported below */ }
  const t = o && typeof o === 'object' ? Date.parse(o.time) : NaN;
  if (!Number.isFinite(t)) throw new Error(`${path.basename(file)} line ${n} is malformed (not a JSON object with a valid time)`);
  return { ...o, _t: t };
}
// Calls fn(line, number) for every line of a file, holding one piece of it and the unfinished line. A missing file has no
// lines. The unfinished line is joined once, when its end arrives, so a line that spans many pieces costs linear time.
// shortcut: a line is still parsed as one string, so a damaged file that is one single line is held whole.
function eachLine(file, fn) {
  const fail = (e) => new Error(`${path.basename(file)}: ${e.message}`);
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch (e) { if (e.code === 'ENOENT') return; throw fail(e); }
  let failed = true;
  try {
    const buffer = Buffer.alloc(64 << 10);
    const decoder = new StringDecoder('utf8'); // a character can be split between two pieces
    const rest = []; // the pieces of the unfinished line
    let n = 0;
    for (;;) {
      let size;
      try { size = fs.readSync(fd, buffer, 0, buffer.length, null); } catch (e) { throw fail(e); }
      if (!size) break;
      const lines = decoder.write(buffer.subarray(0, size)).split('\n');
      const tail = lines.pop();
      if (lines.length) {
        lines[0] = rest.join('') + lines[0];
        rest.length = 0;
        for (const l of lines) fn(l.endsWith('\r') ? l.slice(0, -1) : l, ++n);
      }
      rest.push(tail);
    }
    fn(rest.join('') + decoder.end(), ++n);
    failed = false;
  } finally {
    // A failing close never replaces an earlier error.
    try { fs.closeSync(fd); } catch (e) { if (!failed) throw fail(e); }
  }
}
// Both run logs, which can hold a week of guard runs. Runs from the cutoff on are kept, per component and in columns, far
// smaller than an object per line. An older line matters only as the first run of its component (evidenceSince, a run rotated
// away) or as the run of a rejected or timed-out call, so any other old line is skipped unparsed. Equal strings are stored once:
// one call leaves a line per guard. Returns rows(component), the time of the first run of any component, the rejected calls
// logged, linesOf(call), which holds more of each line but only for the calls in `timedOut`, and jobRows(names), the runs
// of those jobs as the lines of the daily runner report them: the logs are far too long to keep that for every line.
// Every session a line names, however old, is taken out of `silent`, but by a line of the turns command: any session can run it.
function readRuns(dir, cutoff, rejected, timedOut, silent) {
  const runs = new Map(); // component -> { time, session, id }
  const oldest = new Map(); // component -> its earliest run before the cutoff
  const logged = new Set();
  const ended = []; // { job, _t } for each job of a daily line that ran to its end
  const ofTimedOut = new Map([...timedOut].map((key) => [key, []])); // call -> { component, _t, ms, queue } per line
  const wanted = (call) => rejected.has(call) || timedOut.has(call); // its old lines are read too
  const strings = new Map();
  const once = (v) => { if (typeof v !== 'string') return v; if (!strings.has(v)) strings.set(v, v); return strings.get(v); };
  let first = Infinity;
  const add = (component, run) => {
    let c = runs.get(component);
    if (!c) runs.set(component, (c = { time: [], session: [], id: [] }));
    c.time.push(run._t);
    c.session.push(run.session);
    c.id.push(run.id);
    first = Math.min(first, run._t);
  };
  for (const name of ['runs.jsonl', 'runs.1.jsonl']) eachLine(path.join(dir, name), (line, n) => {
    const m = quickRun(line);
    if (m) {
      if (m[3] !== 'turns') silent.delete(m[2]);
      const t = Date.parse(m[1]);
      if (t < cutoff && oldest.get(m[3])?._t <= t && !wanted(`${m[2]}\0${m[4] ?? null}`)) return;
    }
    const r = parseLine(line, name, n);
    if (!r) return;
    if (r.component !== 'turns') silent.delete(r.session);
    const key = `${r.session}\0${r.toolUseId}`;
    if (rejected.has(key)) logged.add(key);
    ofTimedOut.get(key)?.push({ component: r.component, _t: r._t, ms: r.ms, queue: r.queue });
    if (r.component === 'daily' && Array.isArray(r.jobs)) for (const j of r.jobs) if (j?.status === 'ok' || j?.status === 'found') ended.push({ job: once(j.id), _t: r._t });
    const run = { _t: r._t, session: once(r.session), id: once(r.toolUseId) };
    if (run._t >= cutoff) add(r.component, run); else if (!(oldest.get(r.component)?._t <= run._t)) oldest.set(r.component, run);
  });
  for (const [component, run] of oldest) add(component, run);
  const rows = (component) => {
    const c = runs.get(component);
    return c ? c.time.map((t, i) => ({ _t: t, session: c.session[i], id: c.id[i] })) : [];
  };
  const jobRows = (names) => ended.filter((e) => names.includes(e.job)).map((e) => ({ _t: e._t, session: '', id: null }));
  return { rows, first, logged, linesOf: (call) => ofTimedOut.get(call) ?? [], jobRows };
}
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw new Error(`${path.basename(file)}: ${e.message}`); } };
const listDir = (dir) => { try { return fs.readdirSync(dir); } catch (e) { if (e.code === 'ENOENT') return []; throw new Error(`${path.basename(dir)}: ${e.message}`); } };
// An error in the map entry itself, not in what it points at: no class excuses it.
const mapError = (msg) => Object.assign(new Error(msg), { inMap: true });

// Exceptions count only with a quoted owner sentence of 3+ characters and a real expiry date that is not before today.
function readExceptions(file, today) {
  const out = new Map();
  let list = [];
  try { list = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* no file or a bad one: no exceptions */ }
  for (const x of Array.isArray(list) ? list : []) {
    const q = /"([^"]{3,})"|“([^”]{3,})”|‘([^’]{3,})’/.exec(String(x?.owner));
    const t = Date.parse(`${x?.expires}T00:00:00Z`);
    if (q && typeof x.component === 'string' && Number.isFinite(t) && ymd(t) === x.expires && x.expires >= today) out.set(x.component, { until: x.expires, words: q[1] ?? q[2] ?? q[3] });
  }
  return out;
}

export async function liveness({ home = os.homedir(), kaizen = path.resolve(here, '..'), items = process.env.KAIZEN_ITEMS_ROOT, since, now = Date.now(), triggers } = {}) {
  const started = Date.now();
  const sinceMs = since === undefined ? now - 7 * DAY : typeof since === 'number' ? since : Date.parse(since);
  const map = triggers ?? JSON.parse(fs.readFileSync(path.join(here, 'liveness-triggers.json'), 'utf8'));
  // A class excuses the absence of use, so a wrong one stops the check. Its value is not echoed: doctor prints the message.
  for (const [id, s] of Object.entries(map)) {
    if (s?.class === undefined) continue;
    if (s.class !== BY_DESIGN) throw new Error(`liveness-triggers.json: ${id} has an unknown class`);
    if (typeof s.reason !== 'string' || !s.reason.trim()) throw new Error(`liveness-triggers.json: ${id} has a class without a reason`);
  }
  const homes = profileHomes(home);
  const claude = homes[0]; // the default profile
  let settings = null;
  let settingsErr = null;
  try { settings = readSettings(claude); } catch (e) { settingsErr = `settings.json: ${e.message}`; }
  const ids = enumerate(kaizen, settings);
  const wired = wiredHooks(settings);
  const pre = preToolUse(settings);

  // request:<regex> triggers: the scan finds the matching prompts. A pattern that does not compile is that component's UNKNOWN.
  const requests = {};
  const badRequest = new Map();
  for (const [id, s] of Object.entries(map)) {
    if (typeof s?.trigger !== 'string' || !s.trigger.startsWith('request:')) continue;
    try { new RegExp(s.trigger.slice(8), 'i'); requests[id] = s.trigger.slice(8); } catch (e) { badRequest.set(id, e.message); }
  }

  let scanned = null;
  let scanErr = null;
  const projectsDirs = projectsOf(homes); // a fresh profile has no projects folder yet: no transcripts, not a failed scan
  try { scanned = await scan({ projectsDirs, since: sinceMs, requests }); } catch (e) { scanErr = e.message; }
  const noTranscripts = scanned !== null && projectsDirs.every((d) => d === null);

  const cache = new Map(); // source -> { v } | { e }: each source is read once and its error is kept for every component that needs it
  const source = (key, fn) => {
    if (!cache.has(key)) { try { cache.set(key, { v: fn() }); } catch (e) { cache.set(key, { e }); } }
    const c = cache.get(key);
    if (c.e) throw c.e;
    return c.v;
  };
  // An error about a log of the worker profile names that profile.
  const inProfile = (i, e) => (i ? new Error(`${path.basename(homes[i])}: ${e.message}`) : e);
  const sourceOf = (i, key, fn) => { try { return source(key, fn); } catch (e) { throw inProfile(i, e); } };
  let wide = false; // true while the evidenceSince check reads every row, window or not
  const win = (rows) => (wide ? rows : rows.filter((r) => r._t >= sinceMs));
  const log = (name) => homes.flatMap((dir, i) => { const file = path.join(logsOf(dir), name); return win(sourceOf(i, file, () => readJsonl(file))); });
  // The hooks of one profile, to judge what its transcripts produced. A worker settings.json is read only when needed.
  const hooksOf = (i) => (i === 0 ? { wired, pre } : source(`settings:${i}`, () => {
    try { const s = readSettings(homes[i]); return { wired: wiredHooks(s), pre: preToolUse(s) }; } catch (e) { throw Object.assign(new Error(`${path.basename(homes[i])} settings.json: ${e.message}`), { settings: true }); }
  }));
  const events = () => source('events', () => {
    if (!scanned) throw new Error(`transcript scan failed: ${scanErr}`);
    return scanned.events.map((e) => ({ ...e, _t: Date.parse(e.time) }));
  });
  // Calls that no hook may have seen: rejected, or unanswered and young. readRuns notes which of them have a run line.
  const young = (e) => e.outcome === 'unknown' && now - Date.parse(e.time) < GRACE_MS;
  const unsure = new Set((scanned?.events ?? []).filter((e) => e.type === 'tool_use' && (e.outcome === 'rejected' || young(e))).map((e) => `${e.session}\0${e.id}`));
  const silent = new Set((scanned?.events ?? []).map((e) => e.session)); // every session, until a hook log names it
  const timedOut = new Set((scanned?.events ?? []).filter((e) => e.type === 'hook_failure' && timedOutCall(e)).map((e) => `${e.session}\0${e.id}`));
  const runLogs = () => homes.map((dir, i) => sourceOf(i, `runs:${i}`, () => readRuns(logsOf(dir), sinceMs, unsure, timedOut, silent)));
  // A log read line by line: the rows it holds and the error of each line that cannot be read.
  const lenient = (file, i = 0) => sourceOf(i, `readable:${file}`, () => { const bad = []; return { rows: readJsonl(file, bad), bad }; });
  const tripwireFile = path.join(home, '.kaizen', 'runs', 'tripwire.jsonl');
  const tripwire = () => win(source('tripwire', () => readJsonl(tripwireFile)));
  // Every row of every item ledger, each with the folder of its item.
  const wholeLedger = () => source('ledger', () => {
    if (!items) throw new Error('no items root (set KAIZEN_ITEMS_ROOT or pass --items)');
    return listDir(items).flatMap((d) => readJsonl(path.join(items, d, 'metrics', 'ledger.jsonl')).map((r) => ({ ...r, _item: d })));
  });
  const ledger = () => win(wholeLedger());
  // $.store keeps one JSON file per mod install under plugins/store, a key per entry: heartbeat:<session> -> { time }.
  const heartbeats = (mod) => homes.flatMap((dir, i) => win(sourceOf(i, `hb:${i}:${mod}`, () => listDir(path.join(dir, 'plugins', 'store')).filter((f) => f.startsWith(`${mod}_`) && f.endsWith('.json')).flatMap((f) => (
    Object.entries(readJson(path.join(dir, 'plugins', 'store', f))).filter(([k]) => k.startsWith('heartbeat:')).map(([k, v]) => {
      const t = typeof v?.time === 'number' ? v.time : Date.parse(v?.time);
      if (!Number.isFinite(t)) throw new Error(`${f}: ${k} has no valid time`);
      return { _t: t, session: k.slice(10), id: k.slice(10) };
    }))))));
  // A mod's own data files (one JSON per session for edit-collision): updatedAt, else the file time.
  const modData = (mod) => homes.flatMap((dir, i) => win(sourceOf(i, `md:${i}:${mod}`, () => listDir(path.join(dir, 'mods-data', mod)).filter((f) => f.endsWith('.json')).map((f) => {
    const file = path.join(dir, 'mods-data', mod, f);
    const o = readJson(file);
    return { _t: typeof o?.updatedAt === 'number' ? o.updatedAt : fs.statSync(file).mtimeMs, session: o?.id, id: o?.id };
  }))));

  // R1f: the sessions that ran without the Kaizen hooks. A source that cannot be read leaves no session out.
  const hookless = new Set();
  try {
    const logs = runLogs(); // takes every session with a run line out of `silent`
    const others = homes.flatMap((dir, i) => ['guards.jsonl', 'instructions.jsonl'].map((f) => [path.join(logsOf(dir), f), i]));
    for (const [file, i] of [...others, [tripwireFile, 0]]) {
      const { rows, bad } = lenient(file, i);
      if (bad.length) throw bad[0];
      for (const r of rows) silent.delete(r.session);
    }
    const seen = new Set();
    for (const e of events()) {
      if (seen.has(e.session)) continue;
      seen.add(e.session); // events are in time order: this is the first one of the session in the window
      const ran = e.ambiguous ? logs : [logs[e.profile ?? 0]];
      if (silent.has(e.session) && ran.every((l) => l.first <= e._t)) hookless.add(e.session);
    }
  } catch { /* the component that needs that source reports it */ }

  // The daily jobs that run a component, as its map entry names them.
  const jobsOf = (spec) => {
    if (!Array.isArray(spec.jobs) || !spec.jobs.every((j) => typeof j === 'string')) throw mapError('jobs is not a list of job names');
    const table = source('schedule', () => { if (scheduleError) throw mapError(`checks/schedule.mjs cannot be loaded: ${scheduleError.message.split(/\r?\n/)[0]}`); return schedule.loadTable(); });
    const unknown = spec.jobs.find((j) => !Object.hasOwn(table, j));
    if (unknown !== undefined) throw mapError(`job ${JSON.stringify(unknown)} is not in checks/schedule.json`); // no line break reaches the report
    return spec.jobs;
  };
  // Run evidence for one component: rows { _t, session, id }. A job the daily runner ran adds to what its evidence shows.
  const notAhead = (r) => r._t <= now + FUTURE; // a later time comes from a clock that cannot be compared with this one
  const evidenceRows = (id, spec) => {
    const names = spec.jobs === undefined ? null : jobsOf(spec); // first: evidence that cannot be read must not hide a wrong name
    const rows = ownRows(id, spec);
    if (!names) return rows;
    return rows.concat(win(runLogs().flatMap((l) => l.jobRows(names))).filter(notAhead));
  };
  const ownRows = (id, spec) => {
    const [kind, arg] = split(spec.evidence);
    const [type, name] = split(id);
    if (kind === 'runs' || kind === 'runs-session') return win(runLogs().flatMap((l) => l.rows(arg || name)));
    if (kind === 'instructions') return log('instructions.jsonl');
    if (kind === 'tripwire') return tripwire();
    if (kind === 'ledger') return ledger().filter((r) => r.kind === arg);
    if (kind === 'mod-heartbeat') return heartbeats(name);
    if (kind === 'mod-data') return modData(name);
    if (kind === 'self') { events(); return [{ _t: now }]; } // a failed scan throws: the check cannot vouch for itself then
    if (kind === 'scan') return events().filter((e) => e.type === arg && (arg !== 'run' ? e.name === name : type === 'tool' ? e.name.startsWith(`tools/${name}/`) : e.name === `checks/${name}.mjs`));
    throw mapError(`unsupported evidence kind "${spec.evidence}"`);
  };

  // Trigger events the component must answer, from the scan.
  const triggerEvents = (id, spec) => {
    const [kind, arg] = split(spec.trigger);
    if (kind === 'none') return [];
    if (kind === 'ledger') return ledger().filter((r) => r.kind === arg && !(r.kind === 'close' && r.backfilled)).map((r) => ({ _t: r._t, id: r.task, item: r._item }));
    if (kind === 'prompt') return events().filter((e) => e.type === 'prompt');
    if (kind === 'session') { // one trigger per session that has a prompt, id = the session
      const first = new Map();
      for (const e of events()) if (e.type === 'prompt' && !first.has(e.session)) first.set(e.session, { ...e, id: e.session });
      return [...first.values()];
    }
    if (kind === 'request') {
      if (badRequest.has(id)) throw mapError(`request pattern is not a valid regex: ${badRequest.get(id)}`);
      return events().filter((e) => e.type === 'request' && e.name === id);
    }
    if (kind === 'agent_launch') return events().filter((e) => e.type === 'agent_launch' && (arg === 'any' || e.background === (arg === 'background')));
    if (kind === 'tool_use') {
      // Denied and rejected calls still triggered the guards; an invalid one was refused before any hook ran.
      const calls = () => events().filter((e) => e.type === 'tool_use' && e.outcome !== 'invalid');
      if (arg !== 'settings') {
        let re;
        try { re = compile(arg); } catch (e) { throw mapError(e.message); }
        return calls().filter((e) => !re || re.test(e.name));
      }
      // The wired matcher of the call's profile decides which calls trigger the guard. null: that profile does not wire it.
      if (settingsErr) throw new Error(settingsErr);
      const matcherOf = (i) => {
        const hooks = hooksOf(i);
        const p = hooks.pre.find((x) => x.name === split(id)[1]);
        if (!p && hooks.wired.has(split(id)[1])) throw new Error('not a PreToolUse hook in settings.json');
        return p ? { re: compile(p.matcher) } : null;
      };
      const matchers = new Map([[0, matcherOf(0)]]);
      if (!matchers.get(0)) return []; // an unwired hook is reported BROKEN, not UNKNOWN
      const gives = (i, tool) => {
        if (!matchers.has(i)) matchers.set(i, matcherOf(i));
        const m = matchers.get(i);
        return m !== null && (!m.re || m.re.test(tool));
      };
      // A call of a session in both profiles is a trigger when either matcher gives it.
      return calls().filter((e) => (e.ambiguous ? homes.map((_, i) => gives(i, e.name)).includes(true) : gives(e.profile ?? 0, e.name)));
    }
    throw mapError(`unsupported trigger kind "${spec.trigger}"`);
  };

  // R1a, R1c and R1f on the trigger events of one component.
  const noHook = new Set(); // rejected calls no hook saw, once each whatever the number of components
  const refine = (spec, trig, since) => {
    const kind = split(spec.trigger)[0];
    let t = trig.filter((e) => !hookless.has(e.session)); // a ledger row has no session
    if (since !== undefined) t = t.filter((e) => e._t >= since);
    // An unknown session start (no main transcript read) keeps the trigger: a gap must not hide a miss.
    if (since !== undefined && kind === 'session') t = t.filter((e) => !(Date.parse(scanned?.sessions?.[e.session]) < since));
    if (kind === 'tool_use') {
      const logs = runLogs();
      t = t.filter((e) => {
        const key = `${e.session}\0${e.id}`;
        const unseen = (e.outcome === 'rejected' || young(e)) && !logs.some((l) => l.logged.has(key));
        if (unseen && e.outcome === 'rejected') noHook.add(key);
        return !unseen;
      });
    }
    return t;
  };

  // A no-verdict is only a missed look: it is settled when the same named agent has one that ran to its end appended after it, clean,
  // contaminated or started outside a repository (file order, not timestamp: the log is append-only and clocks can tie).
  const superseded = (rows, i) => typeof rows[i].agent === 'string' && rows[i].agent !== '' && rows.slice(i + 1).some((x) => x.agent === rows[i].agent && (x.verdict === 'clean' || x.verdict === 'contaminated' || startedOutside(x)));
  const outside = new Set(); // tripwire rows of runs started outside a git repository, once each
  const outsideNote = (noun) => `${outside.size} ${noun} started outside a git repository`;
  const late = new Map(); // component id -> its calls whose time-out the hook had answered in time
  const lateNote = (n) => `${n} ${n === 1 ? 'time-out' : 'time-outs'} answered in time, counted late by the harness`;
  const calledAt = () => source('calls', () => new Map(events().filter((e) => e.type === 'tool_use').map((e) => [`${e.session}\0${e.id}`, e._t])));
  // R3 sources: guard-budget rows, hook failed or timed out results mapped by hook number, could-not-check verdicts.
  // Every failure that can be read is pushed into out: a source that cannot be opened, a torn line or a hook number that
  // maps to no hook never hides another one. The first such problem is thrown after all sources were read.
  const failures = (id, spec, out, answered) => {
    const [type, name] = split(id);
    let unread = null;
    const part = (fn) => { try { fn(); } catch (e) { unread ??= e; } };
    // A result is timed when the harness takes it, but the limit runs from the call, so only the run lines say when the hooks
    // answered. The hook number is read with the settings of today, which may name another hook than the one that hung, so the
    // named hook alone proves nothing: every hook of the call must have answered in time, each once, as two lines of one hook
    // are two runs and one says nothing of the other. A clock set back can date a late line early, so its ms, which that
    // clock does not measure, has to fit too. A call that is not in the transcript, or a run log that cannot be read, proves
    // no answer.
    const answeredInTime = (e) => {
      const call = `${e.session}\0${e.id}`;
      const called = calledAt().get(call);
      if (!timedOutCall(e) || called === undefined) return false;
      const inTime = (r) => r._t >= called && r._t <= called + ANSWER_MS && typeof r.ms === 'number' && r.ms >= 0 && r.ms <= ANSWER_MS;
      let found = false;
      part(() => {
        const final = runLogs().flatMap((l) => l.linesOf(call)).filter((r) => !NO_ANSWER.has(r.queue));
        const hooks = new Set(final.map((r) => r.component));
        found = hooks.has(name) && hooks.size === final.length && final.every(inTime);
      });
      return found;
    };
    const readable = (file, i = 0) => {
      const { rows, bad } = lenient(file, i);
      unread ??= bad[0] && inProfile(i, bad[0]);
      return win(rows);
    };
    if (type === 'hook' && spec.evidence.startsWith('runs')) {
      for (const [i, dir] of homes.entries()) part(() => {
        for (const r of readable(path.join(logsOf(dir), 'guards.jsonl'), i)) if (r.guard === name && r.rule === 'guard-budget' && r.verdict === 'deny') out.push({ _t: r._t, text: `guard-budget deny: "${r.reason || 'the guard could not finish in its budget'}"` });
      });
    }
    part(() => {
      if (type !== 'hook' || !pre.some((x) => x.name === name)) return;
      for (const e of events().filter((x) => x.type === 'hook_failure')) {
        const note = e.ambiguous ? AMBIGUOUS : '';
        let named = false;
        let beyond = null;
        // The number is a position in the settings.json that ran it: with the transcript in both profiles, either one.
        for (const i of e.ambiguous ? homes.keys() : [e.profile ?? 0]) part(() => {
          const hooks = hooksOf(i).pre;
          const p = hooks.find((x) => x.name === name);
          if (!p) return;
          if (e.name === String(p.n)) named = true;
          else if (+e.name > hooks.length) beyond ??= new Error(`hook failure "[command hook ${e.name}]" is beyond the ${hooks.length} PreToolUse hooks of settings.json${note}`);
        });
        if (named && answeredInTime(e)) answered.add(`${e.session}\0${e.id}`);
        else if (named) out.push({ _t: e._t, text: `"[command hook ${e.name}]: ${e.outcome}"`, note });
        else if (beyond) unread ??= beyond;
      }
    });
    part(() => {
      if (spec.evidence === 'tripwire') readable(tripwireFile).forEach((r, i, rows) => {
        if (startedOutside(r)) outside.add(r);
        else if (r.verdict === 'could-not-check' || (r.verdict === 'no-verdict' && !superseded(rows, i))) out.push({ _t: r._t, text: `"${r.verdict}: ${r.reason}"` });
      });
    });
    if (unread) throw unread;
  };

  // R1: the triggers without their own run, oldest first. Run lines are consumed once, so one run never covers two triggers.
  // The evidence rows that answer a ledger trigger go into used: one older than the window still dates the component.
  const uncovered = (spec, trig, rows, used) => {
    const missing = [];
    if (split(spec.trigger)[0] === 'ledger') {
      const [evidenceType, rowKind] = split(spec.evidence);
      const byTask = evidenceType === 'ledger'; // ledger rows carry the item and the task id; run events carry neither, so time order correlates
      const pool = (byTask ? wholeLedger().filter((r) => r.kind === rowKind) : [...rows]).sort((a, b) => a._t - b._t);
      for (const t of [...trig].sort((a, b) => a._t - b._t)) {
        const i = pool.findIndex((r) => (byTask ? r._item === t.item && r.task === t.id : r._t >= t._t));
        if (i < 0) missing.push(t); else used.push(...pool.splice(i, 1));
      }
    } else if (spec.evidence === 'runs-session' || split(spec.trigger)[0] === 'request') {
      const bySession = new Map();
      for (const t of trig) bySession.set(t.session, [...(bySession.get(t.session) || []), t].sort((a, b) => a._t - b._t));
      for (const [session, list] of bySession) list.forEach((t, i) => {
        const next = list[i + 1]?._t ?? Infinity;
        if (!rows.some((r) => r.session === session && r._t >= t._t && r._t < next)) missing.push(t);
      });
    } else {
      const pool = new Map();
      const kept = new Set(); // R1e: one launch can log a start and an exit line; they are one run, not two
      for (const r of rows) {
        const k = `${r.session}\0${r.id}`;
        if (r.id != null && kept.has(k)) continue;
        kept.add(k);
        pool.set(k, (pool.get(k) || 0) + 1);
      }
      for (const t of trig) {
        const k = `${t.session}\0${t.id}`;
        if (pool.get(k) > 0) pool.set(k, pool.get(k) - 1); else missing.push(t);
      }
    }
    return missing.sort((a, b) => a._t - b._t);
  };

  const evaluate = (id) => {
    const spec = map[id];
    if (!spec) return { state: 'UNKNOWN', text: 'no entry in the trigger map (checks/liveness-triggers.json)' };
    if (typeof spec.trigger !== 'string' || typeof spec.evidence !== 'string' || !(spec.maxAgeDays > 0)) return { state: 'UNKNOWN', text: 'the trigger map entry is incomplete (trigger, evidence, maxAgeDays)' };
    let since;
    if (spec.evidenceSince !== undefined) {
      since = typeof spec.evidenceSince === 'string' ? Date.parse(spec.evidenceSince) : NaN;
      if (!Number.isFinite(since)) return { state: 'UNKNOWN', text: 'evidenceSince is not a valid time' };
    }
    const unknown = new Set();
    let inMap = false;
    let noSettings = false; // a worker settings.json was needed and cannot be read
    const attempt = (fn, fallback = []) => { try { return fn(); } catch (e) { unknown.add(e.message); inMap ||= e.inMap === true; noSettings ||= e.settings === true; return fallback; } };
    const rows = attempt(() => evidenceRows(id, spec));
    const everyRow = () => { wide = true; try { return evidenceRows(id, spec); } finally { wide = false; } };
    // A cut date later than the first evidence row would hide the misses before it: that row must not exist.
    const first = since === undefined ? Infinity : attempt(() => everyRow().reduce((m, r) => Math.min(m, r._t), Infinity), Infinity);
    if (first < since) unknown.add(`evidenceSince ${new Date(since).toISOString()} is later than its first evidence row ${new Date(first).toISOString()}`);
    const broken = [];
    let unread = false; // a failure source could not be fully read
    const answered = new Set();
    late.set(id, answered);
    attempt(() => { try { failures(id, spec, broken, answered); } catch (e) { unread = true; throw e; } });
    const trig = attempt(() => refine(spec, triggerEvents(id, spec), since));
    const latest = (list) => list.reduce((m, r) => Math.max(m, r._t), -Infinity);
    const isRecent = (t) => t !== -Infinity && Math.floor((now - t) / DAY) <= spec.maxAgeDays;
    const used = [];
    // A heartbeat is written when its session starts, which can be before the window of a session still prompted inside it:
    // each prompted session is answered by its own heartbeat, however old, and by no other.
    let answers = rows;
    if (spec.evidence === 'mod-heartbeat' && split(spec.trigger)[0] === 'session') {
      const prompted = new Set(trig.filter(notAhead).map((t) => t.session));
      answers = attempt(() => everyRow().filter((r) => r._t >= sinceMs || prompted.has(r.session)));
      used.push(...answers);
    }
    const missing = trig.length ? uncovered(spec, trig, answers, used) : [];
    const last = latest([...rows, ...used]);
    // D4: a trigger before the first kept run line cannot be judged, its run line may have rotated away. Each profile's
    // log rotates on its own, so a trigger is held against the log of the profile that produced it. One of a session in
    // both profiles is judged when either log can judge it, and a profile without a run log judges every trigger.
    const starts = missing.length && spec.evidence.startsWith('runs') ? attempt(() => runLogs().map((l) => l.first)) : [];
    const startOf = (t) => {
      if (!t.ambiguous) return starts[t.profile ?? 0] ?? Infinity;
      return starts.every(Number.isFinite) ? Math.min(...starts) : Infinity;
    };
    const judged = missing.filter((t) => !Number.isFinite(startOf(t)) || t._t >= startOf(t));
    // A hook's wiring and hook numbers come from settings.json: unread, the class can vouch for neither.
    const blind = id.startsWith('hook:') && (settingsErr !== null || noSettings);
    if (blind && settingsErr !== null) unknown.add(settingsErr);
    const designed = spec.class === BY_DESIGN && !inMap && !blind;
    // The class cannot vouch for an absence of failures when a source was not fully read and none was kept.
    if (unknown.size && (!designed || (unread && !broken.length))) return { state: 'UNKNOWN', text: [...unknown].join('; ') };
    if (id.startsWith('hook:') && !wired.has(split(id)[1])) return { state: 'BROKEN', text: 'not wired in settings.json' };
    if (broken.length) {
      const b = broken.reduce((x, y) => (y._t > x._t ? y : x));
      return { state: 'BROKEN', text: `${b.text} on ${ymd(b._t)}${b.note ?? ''}${broken.length > 1 ? ` (+${broken.length - 1} more)` : ''}` };
    }
    const live = () => ({ state: 'OK', text: `live (last ${ymd(last)}${spec.evidence === 'tripwire' && outside.size ? `; ${outsideNote(outside.size === 1 ? 'run' : 'runs')}` : ''})` });
    if (designed) return rows.length ? live() : { state: 'IDLE-BY-DESIGN', text: spec.reason.trim().replace(/\s+/g, ' ') };
    const request = split(spec.trigger)[0] === 'request';
    const newest = judged.at(-1);
    const itemNote = newest?.item === undefined ? '' : ` (item ${newest.item})`; // only a ledger trigger has an item
    if (newest) return { state: 'DORMANT', text: `${request ? 'request' : 'trigger'} ${newest.id} at ${ymd(newest._t)} has no run${itemNote}${newest.ambiguous ? AMBIGUOUS : ''}` };
    const recent = isRecent(last);
    // Anything still uncovered is older than the log: a recent run drops it, without one it is reported and passes. For
    // a session in both profiles each log needs its own recent run, as either profile alone would report it otherwise.
    let each;
    const inEach = () => (each ??= runLogs().every((l) => isRecent(latest(win(l.rows(split(spec.evidence)[1] || split(id)[1]))))));
    const old = missing.findLast((t) => !recent || (t.ambiguous && !inEach()));
    if (old) return { state: 'STALE-TRIGGER', text: `trigger older than the log window (${old.id} at ${ymd(old._t)}, the log starts ${ymd(startOf(old))})${old.ambiguous ? AMBIGUOUS : ''}` };
    if (!trig.length && !recent) {
      const lastRun = last === -Infinity ? 'none' : ymd(last);
      if (request) return { state: 'IDLE', text: `not requested in the last ${spec.maxAgeDays} days (last run: ${lastRun})` };
      return { state: 'DORMANT', text: `trigger not yet met and no run in the last ${spec.maxAgeDays} days (last: ${lastRun})` };
    }
    return live();
  };

  // Reading a skill's file is not a use: the newest read is only noted after the state the skill has without it.
  const readNote = (id, spec) => {
    if (spec?.evidence !== 'scan:skill') return '';
    const read = scanned?.events.findLast((e) => e.type === 'skill_read' && e.name === split(id)[1]); // events are in time order
    return read ? ` (read ${ymd(Date.parse(read.time))})` : '';
  };

  const exceptions = readExceptions(path.join(claude, 'kaizen', 'liveness-exceptions.json'), ymd(now));
  let owners = {};
  try { owners = JSON.parse(fs.readFileSync(path.join(claude, 'kaizen', 'liveness-owners.json'), 'utf8')) || {}; } catch { /* optional */ }
  const counts = { total: ids.length, live: 0, dormant: 0, broken: 0, unknown: 0, excepted: 0, idle: 0, [BY_DESIGN]: 0, 'stale-trigger': 0 };
  const idle = [];
  const lines = ids.map((id) => {
    let r = evaluate(id);
    const x = exceptions.get(id);
    if (r.state === 'IDLE') idle.push(id);
    if (x && !PASSING.has(r.state)) { counts.excepted++; r = { state: 'EXCEPTION', text: `until ${x.until}, "${x.words}"` }; } else counts[r.state === 'OK' ? 'live' : r.state.toLowerCase()]++;
    const counted = late.get(id)?.size;
    return `${r.state} liveness-${id}: ${r.text}${counted ? `; ${lateNote(counted)}` : ''}${PASSING.has(r.state) ? '' : ` (owner: ${owners[id] || 'none'})`}${readNote(id, map[id])}`;
  });
  const lateCalls = [...late.values()].reduce((n, calls) => n + calls.size, 0);
  const passed = [BY_DESIGN, 'stale-trigger'].map((k) => (counts[k] ? `, ${counts[k]} ${k}` : '')).join('');
  const summary = `liveness: ${counts.live}/${counts.total} live, ${counts.dormant} dormant, ${counts.broken} broken, ${counts.unknown} unknown${counts.excepted ? `, ${counts.excepted} excepted` : ''}${idle.length ? `, ${idle.length} idle (${idle.join(', ')})` : ''}${passed}${noHook.size ? `, ${noHook.size} calls reached no hook` : ''}${hookless.size ? `, ${hookless.size} sessions ran no Kaizen hook` : ''}${outside.size ? `, ${outsideNote('runs')}` : ''}${lateCalls ? `, ${lateNote(lateCalls)}` : ''}${homes.length > 1 ? `, ${homes.length} profiles read` : ''} (${Date.now() - started} ms)${noTranscripts ? ' (no transcripts yet)' : ''}`;
  return { lines, summary, counts, idle, ok: !counts.dormant && !counts.broken && !counts.unknown };
}

async function main(argv) {
  const usage = (msg) => { console.error(`liveness usage: ${msg}\nnode checks/liveness.mjs [--home <dir>] [--kaizen <dir>] [--items <dir>] [--since YYYY-MM-DD]`); process.exitCode = 2; };
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    if (!['--home', '--kaizen', '--items', '--since'].includes(argv[i])) return usage(`unknown argument ${argv[i]}`);
    if (!argv[i + 1] || argv[i + 1].startsWith('--')) return usage(`${argv[i]} needs a value`);
    o[argv[i].slice(2)] = argv[++i];
  }
  if (o.since !== undefined && !(/^\d{4}-\d{2}-\d{2}$/.test(o.since) && Number.isFinite(Date.parse(o.since)))) return usage('--since must be YYYY-MM-DD');
  try {
    const r = await liveness(o);
    console.log([...r.lines, r.summary].join('\n'));
    process.exitCode = r.ok ? 0 : 1;
  } catch (e) { console.error(`liveness: cannot run: ${e.message.split('\n')[0]}`); process.exitCode = 1; }
}

if (path.resolve(fileURLToPath(import.meta.url)).toLowerCase() === path.resolve(process.argv[1] || '').toLowerCase()) main(process.argv.slice(2));
