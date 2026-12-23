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
//   R3 any recorded failure in the window (guard-budget deny, hook failed or timed out, could-not-check) is BROKEN.
//   R4 UNKNOWN when evidence cannot be read or parsed, the map entry is missing or the hook number cannot be mapped;
//      a missing <home>/.claude/projects folder is not that: it means no transcripts yet (the summary says so).
//   R5 precedence UNKNOWN, BROKEN, DORMANT, LIVE.   R6 an owner exception hides DORMANT, BROKEN or UNKNOWN until it expires.
//   R7 a Kaizen hook that no settings.json command wires is BROKEN: its code may be fine but it never runs.
//   R1a evidenceSince (map entry, ISO time): trigger events before it are dropped, and a session trigger counts only when
//      the session started at or after it; an invalid time, or an evidence row older than it (window or not), is UNKNOWN.
//   R1c a rejected (user-interrupted) tool_use call that no component logged a run line for never reached a hook: not a
//      trigger, counted once in the summary. An executed, denied or unanswered call with no run line stays a trigger.
//   R1d a ledger close row with a truthy backfilled is not a trigger event.
//   R1e id-keyed run lines (not ledger or runs-session) are deduplicated by (session, id) before R1: a start line plus
//      an exit line of one call cover it once. Lines without an id are not deduplicated.
//   D4  an uncovered trigger older than the oldest kept run line (both run files, whole log) cannot be judged for runs
//      evidence: the log may have rotated its run away, so DORMANT would be a guess. A run within maxAgeDays drops it
//      (live); without one the component is STALE-TRIGGER, counted apart, and does not fail the check. A missed trigger
//      inside the log is still DORMANT (the newest one is named). No run log at all: no such rule.
//   CLASS a map entry may carry class "idle-by-design" with a reason: BROKEN on a failure, live on a recorded use in
//      the window, else IDLE-BY-DESIGN, never DORMANT. It is UNKNOWN, as without the class, when the entry is wrong
//      (incomplete, an invalid setting), a hook's settings.json cannot be read, or a failure source cannot be fully read
//      and no failure was kept. A class without a reason or an unknown class stops the check.
//   IDLE a request component (below) that nobody asked for in the window and that has no run within maxAgeDays is IDLE:
//      nothing failed and nothing is live. It is counted apart (counts.idle, `, <n> idle (<ids>)` in the summary), never
//      excepted, never counted live, and does not fail the check; an unanswered request is DORMANT like any trigger.
// Trigger kinds: none | tool_use:<matcher>|settings | agent_launch:any|background|foreground | prompt | session |
//   request:<regex> (case-insensitive; each owner prompt that matches is an event, id = the prompt, covered by a run in the
//   same session at or after it and before that session's next request, like runs-session evidence) |
//   ledger:close (each close row of the item ledgers is an event, id = its task; evidence is matched per event in time
//   order and consumed once: ledger evidence by the same task id, any other evidence by time at or after the close).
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
import { scan } from './liveness-scan.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const DAY = 864e5;
const HOOK_CMD = /kaizen[\\/]hooks[\\/]([\w-]+)[\\/]/;
const BY_DESIGN = 'idle-by-design';
const PASSING = new Set(['OK', 'IDLE', 'IDLE-BY-DESIGN', 'STALE-TRIGGER']); // no failure: never excepted, no owner task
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
// away) or as the run of a rejected call, so any other old line is skipped unparsed. Equal strings are stored once: one call
// leaves a line per guard. Returns rows(component), the time of the first run of any component and the rejected calls logged.
function readRuns(dir, cutoff, rejected) {
  const runs = new Map(); // component -> { time, session, id }
  const oldest = new Map(); // component -> its earliest run before the cutoff
  const logged = new Set();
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
      const t = Date.parse(m[1]);
      if (t < cutoff && oldest.get(m[3])?._t <= t && !rejected.has(`${m[2]}\0${m[4] ?? null}`)) return;
    }
    const r = parseLine(line, name, n);
    if (!r) return;
    const key = `${r.session}\0${r.toolUseId}`;
    if (rejected.has(key)) logged.add(key);
    const run = { _t: r._t, session: once(r.session), id: once(r.toolUseId) };
    if (run._t >= cutoff) add(r.component, run); else if (!(oldest.get(r.component)?._t <= run._t)) oldest.set(r.component, run);
  });
  for (const [component, run] of oldest) add(component, run);
  const rows = (component) => {
    const c = runs.get(component);
    return c ? c.time.map((t, i) => ({ _t: t, session: c.session[i], id: c.id[i] })) : [];
  };
  return { rows, first, logged };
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
  const claude = path.join(home, '.claude');
  const logs = path.join(claude, 'kaizen', 'logs');
  let settings = null;
  let settingsErr = null;
  try { settings = JSON.parse(fs.readFileSync(path.join(claude, 'settings.json'), 'utf8')); } catch (e) { settingsErr = `settings.json: ${e.message}`; }
  const ids = enumerate(kaizen, settings);
  // "[command hook N]" is the 1-based position among all PreToolUse command hooks, Kaizen or not.
  const wired = wiredHooks(settings);
  const pre = commands(settings?.hooks?.PreToolUse).map((c, i) => ({ n: i + 1, name: HOOK_CMD.exec(c.command)?.[1] ?? null, matcher: c.matcher }));

  // request:<regex> triggers: the scan finds the matching prompts. A pattern that does not compile is that component's UNKNOWN.
  const requests = {};
  const badRequest = new Map();
  for (const [id, s] of Object.entries(map)) {
    if (typeof s?.trigger !== 'string' || !s.trigger.startsWith('request:')) continue;
    try { new RegExp(s.trigger.slice(8), 'i'); requests[id] = s.trigger.slice(8); } catch (e) { badRequest.set(id, e.message); }
  }

  let scanned = null;
  let scanErr = null;
  let noTranscripts = false;
  const projectsDir = path.join(claude, 'projects');
  try { scanned = await scan({ projectsDir, since: sinceMs, requests }); } catch (e) {
    // A fresh profile has no projects folder yet: that is no transcripts, not a failed scan (any other error still fails).
    if (e.code === 'ENOENT' && !fs.lstatSync(projectsDir, { throwIfNoEntry: false })) { scanned = { files: 0, events: [], malformed: 0, sessions: {} }; noTranscripts = true; } else scanErr = e.message;
  }

  const cache = new Map(); // source -> { v } | { e }: each source is read once and its error is kept for every component that needs it
  const source = (key, fn) => {
    if (!cache.has(key)) { try { cache.set(key, { v: fn() }); } catch (e) { cache.set(key, { e }); } }
    const c = cache.get(key);
    if (c.e) throw c.e;
    return c.v;
  };
  let wide = false; // true while the evidenceSince check reads every row, window or not
  const win = (rows) => (wide ? rows : rows.filter((r) => r._t >= sinceMs));
  const log = (file) => win(source(file, () => readJsonl(path.join(logs, file))));
  const events = () => source('events', () => {
    if (!scanned) throw new Error(`transcript scan failed: ${scanErr}`);
    return scanned.events.map((e) => ({ ...e, _t: Date.parse(e.time) }));
  });
  const rejected = new Set((scanned?.events ?? []).filter((e) => e.type === 'tool_use' && e.outcome === 'rejected').map((e) => `${e.session}\0${e.id}`));
  const runLog = () => source('runs', () => readRuns(logs, sinceMs, rejected));
  const tripwireFile = path.join(home, '.kaizen', 'runs', 'tripwire.jsonl');
  const tripwire = () => win(source('tripwire', () => readJsonl(tripwireFile)));
  const ledger = () => win(source('ledger', () => {
    if (!items) throw new Error('no items root (set KAIZEN_ITEMS_ROOT or pass --items)');
    return listDir(items).flatMap((d) => readJsonl(path.join(items, d, 'metrics', 'ledger.jsonl')));
  }));
  // $.store keeps one JSON file per mod install under plugins/store, a key per entry: heartbeat:<session> -> { time }.
  const heartbeats = (mod) => win(source(`hb:${mod}`, () => listDir(path.join(claude, 'plugins', 'store')).filter((f) => f.startsWith(`${mod}_`) && f.endsWith('.json')).flatMap((f) => (
    Object.entries(readJson(path.join(claude, 'plugins', 'store', f))).filter(([k]) => k.startsWith('heartbeat:')).map(([k, v]) => {
      const t = typeof v?.time === 'number' ? v.time : Date.parse(v?.time);
      if (!Number.isFinite(t)) throw new Error(`${f}: ${k} has no valid time`);
      return { _t: t, session: k.slice(10), id: k.slice(10) };
    })))));
  // A mod's own data files (one JSON per session for edit-collision): updatedAt, else the file time.
  const modData = (mod) => win(source(`md:${mod}`, () => listDir(path.join(claude, 'mods-data', mod)).filter((f) => f.endsWith('.json')).map((f) => {
    const file = path.join(claude, 'mods-data', mod, f);
    const o = readJson(file);
    return { _t: typeof o?.updatedAt === 'number' ? o.updatedAt : fs.statSync(file).mtimeMs, session: o?.id, id: o?.id };
  })));

  // Run evidence for one component: rows { _t, session, id }.
  const evidenceRows = (id, spec) => {
    const [kind, arg] = split(spec.evidence);
    const [type, name] = split(id);
    if (kind === 'runs' || kind === 'runs-session') return win(runLog().rows(arg || name));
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
    if (kind === 'ledger') return ledger().filter((r) => r.kind === arg && !(r.kind === 'close' && r.backfilled)).map((r) => ({ _t: r._t, id: r.task }));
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
      let matcher = arg;
      if (arg === 'settings') { // the wired matcher decides which calls trigger the guard
        if (settingsErr) throw new Error(settingsErr);
        const p = pre.find((x) => x.name === split(id)[1]);
        if (!p) { if (!wired.has(split(id)[1])) return []; throw new Error('not a PreToolUse hook in settings.json'); } // an unwired hook is reported BROKEN, not UNKNOWN
        matcher = p.matcher;
      }
      let re = null;
      try { if (matcher && matcher !== '*') re = new RegExp(`^(?:${matcher})$`); } catch (e) { throw arg === 'settings' ? e : mapError(e.message); }
      return events().filter((e) => e.type === 'tool_use' && e.outcome !== 'invalid' && (!re || re.test(e.name))); // denied and rejected calls still triggered the guards; an invalid one was refused before any hook ran
    }
    throw mapError(`unsupported trigger kind "${spec.trigger}"`);
  };

  // R1a and R1c on the trigger events of one component.
  const noHook = new Set(); // rejected calls no hook saw, once each whatever the number of components
  const refine = (spec, trig, since) => {
    const kind = split(spec.trigger)[0];
    let t = since === undefined ? trig : trig.filter((e) => e._t >= since);
    // An unknown session start (no main transcript read) keeps the trigger: a gap must not hide a miss.
    if (since !== undefined && kind === 'session') t = t.filter((e) => !(Date.parse(scanned?.sessions?.[e.session]) < since));
    if (kind === 'tool_use') {
      const { logged } = runLog();
      t = t.filter((e) => {
        const key = `${e.session}\0${e.id}`;
        const unseen = e.outcome === 'rejected' && !logged.has(key);
        if (unseen) noHook.add(key);
        return !unseen;
      });
    }
    return t;
  };

  // A no-verdict is only a missed look: it is settled when the same named agent has a clean or contaminated line appended
  // after it (file order, not timestamp: the log is append-only and clocks can tie).
  const superseded = (rows, i) => typeof rows[i].agent === 'string' && rows[i].agent !== '' && rows.slice(i + 1).some((x) => x.agent === rows[i].agent && (x.verdict === 'clean' || x.verdict === 'contaminated'));
  // R3 sources: guard-budget rows, hook failed or timed out results mapped by hook number, could-not-check verdicts.
  // Every failure that can be read is pushed into out: a source that cannot be opened, a torn line or a hook number that
  // maps to no hook never hides another one. The first such problem is thrown after all sources were read.
  const failures = (id, spec, out) => {
    const [type, name] = split(id);
    let unread = null;
    const part = (fn) => { try { fn(); } catch (e) { unread ??= e; } };
    const readable = (file) => {
      const { rows, bad } = source(`readable:${file}`, () => { const bad = []; return { rows: readJsonl(file, bad), bad }; });
      unread ??= bad[0];
      return win(rows);
    };
    part(() => {
      if (type === 'hook' && spec.evidence.startsWith('runs')) for (const r of readable(path.join(logs, 'guards.jsonl'))) if (r.guard === name && r.rule === 'guard-budget' && r.verdict === 'deny') out.push({ _t: r._t, text: `guard-budget deny: "${r.reason || 'the guard could not finish in its budget'}"` });
    });
    part(() => {
      const p = type === 'hook' && pre.find((x) => x.name === name);
      if (p) for (const e of events().filter((x) => x.type === 'hook_failure')) {
        if (e.name === String(p.n)) out.push({ _t: e._t, text: `"[command hook ${e.name}]: ${e.outcome}"` });
        else if (+e.name > pre.length) unread ??= new Error(`hook failure "[command hook ${e.name}]" is beyond the ${pre.length} PreToolUse hooks of settings.json`);
      }
    });
    part(() => {
      if (spec.evidence === 'tripwire') readable(tripwireFile).forEach((r, i, rows) => { if (r.verdict === 'could-not-check' || (r.verdict === 'no-verdict' && !superseded(rows, i))) out.push({ _t: r._t, text: `"${r.verdict}: ${r.reason}"` }); });
    });
    if (unread) throw unread;
  };

  // R1: the triggers without their own run, oldest first. Run lines are consumed once, so one run never covers two triggers.
  const uncovered = (spec, trig, rows) => {
    const missing = [];
    if (split(spec.trigger)[0] === 'ledger') {
      const byTask = spec.evidence.startsWith('ledger:'); // ledger rows carry the task id; run events carry none, so time order correlates
      const pool = [...rows].sort((a, b) => a._t - b._t);
      for (const t of [...trig].sort((a, b) => a._t - b._t)) {
        const i = pool.findIndex((r) => (byTask ? r.task === t.id : r._t >= t._t));
        if (i < 0) missing.push(t); else pool.splice(i, 1);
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
    const attempt = (fn, fallback = []) => { try { return fn(); } catch (e) { unknown.add(e.message); inMap ||= e.inMap === true; return fallback; } };
    const rows = attempt(() => evidenceRows(id, spec));
    // A cut date later than the first evidence row would hide the misses before it: that row must not exist.
    const first = since === undefined ? Infinity : attempt(() => {
      wide = true;
      try { return evidenceRows(id, spec).reduce((m, r) => Math.min(m, r._t), Infinity); } finally { wide = false; }
    }, Infinity);
    if (first < since) unknown.add(`evidenceSince ${new Date(since).toISOString()} is later than its first evidence row ${new Date(first).toISOString()}`);
    const broken = [];
    let unread = false; // a failure source could not be fully read
    attempt(() => { try { failures(id, spec, broken); } catch (e) { unread = true; throw e; } });
    const trig = attempt(() => refine(spec, triggerEvents(id, spec), since));
    const last = rows.reduce((m, r) => Math.max(m, r._t), -Infinity);
    const missing = trig.length ? uncovered(spec, trig, rows) : [];
    // D4: a trigger before the first kept run line cannot be judged, its run line may have rotated away.
    const logStart = missing.length && spec.evidence.startsWith('runs') ? attempt(() => runLog().first, Infinity) : Infinity;
    const judged = Number.isFinite(logStart) ? missing.filter((t) => t._t >= logStart) : missing;
    // A hook's wiring and hook numbers come from settings.json: unread, the class can vouch for neither.
    const blind = id.startsWith('hook:') && settingsErr !== null;
    if (blind) unknown.add(settingsErr);
    const designed = spec.class === BY_DESIGN && !inMap && !blind;
    // The class cannot vouch for an absence of failures when a source was not fully read and none was kept.
    if (unknown.size && (!designed || (unread && !broken.length))) return { state: 'UNKNOWN', text: [...unknown].join('; ') };
    if (id.startsWith('hook:') && !wired.has(split(id)[1])) return { state: 'BROKEN', text: 'not wired in settings.json' };
    if (broken.length) {
      const b = broken.reduce((x, y) => (y._t > x._t ? y : x));
      return { state: 'BROKEN', text: `${b.text} on ${ymd(b._t)}${broken.length > 1 ? ` (+${broken.length - 1} more)` : ''}` };
    }
    const live = () => ({ state: 'OK', text: `live (last ${ymd(last)})` });
    if (designed) return rows.length ? live() : { state: 'IDLE-BY-DESIGN', text: spec.reason.trim().replace(/\s+/g, ' ') };
    const request = split(spec.trigger)[0] === 'request';
    const newest = judged.at(-1);
    if (newest) return { state: 'DORMANT', text: `${request ? 'request' : 'trigger'} ${newest.id} at ${ymd(newest._t)} has no run` };
    const recent = last !== -Infinity && Math.floor((now - last) / DAY) <= spec.maxAgeDays;
    // Anything still uncovered is older than the log: a recent run drops it, without one it is reported and passes.
    const old = missing.at(-1);
    if (old && !recent) return { state: 'STALE-TRIGGER', text: `trigger older than the log window (${old.id} at ${ymd(old._t)}, the log starts ${ymd(logStart)})` };
    if (!trig.length && !recent) {
      const lastRun = last === -Infinity ? 'none' : ymd(last);
      if (request) return { state: 'IDLE', text: `not requested in the last ${spec.maxAgeDays} days (last run: ${lastRun})` };
      return { state: 'DORMANT', text: `trigger not yet met and no run in the last ${spec.maxAgeDays} days (last: ${lastRun})` };
    }
    return live();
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
    return `${r.state} liveness-${id}: ${r.text}${PASSING.has(r.state) ? '' : ` (owner: ${owners[id] || 'none'})`}`;
  });
  const passed = [BY_DESIGN, 'stale-trigger'].map((k) => (counts[k] ? `, ${counts[k]} ${k}` : '')).join('');
  const summary = `liveness: ${counts.live}/${counts.total} live, ${counts.dormant} dormant, ${counts.broken} broken, ${counts.unknown} unknown${counts.excepted ? `, ${counts.excepted} excepted` : ''}${idle.length ? `, ${idle.length} idle (${idle.join(', ')})` : ''}${passed}${noHook.size ? `, ${noHook.size} calls reached no hook` : ''} (${Date.now() - started} ms)${noTranscripts ? ' (no transcripts yet)' : ''}`;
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
