// The session rules: what a session with an item owes when its moment comes, with or without a closed task. The close hook hands
// each entry of the transcript to sessionFacts and asks the rules with askSession at every Stop.
// RULES is the table, one entry for each rule: { name, serves, due(facts), missing(cause, facts), command(cause, facts) }.
//   name     the rule, also listed under session-check in ../lib/hook-rules.json and in DEFAULTS below
//   serves   the id of the function the rule serves, as F61
//   due      the list of causes, each { item, key, ... }: the folder of the item it is about, and a short stable text that names
//            the cause, never free text of the transcript
//   missing  null when the proof is there, else the text of what is missing
//   command  the command or skill that leaves the proof: asked in both modes, and one that is no text or an empty one is a
//            failure of the cause
// What missing and command answer is printed, and that of missing logged too: fixed text plus ids, never a command the session
// ran, a path a shell would read or a secret. A value from outside, a name or a path, goes through shellWord first.
// The facts hold what the collector tells, the items, the session id and state: { get(key), set(key, value) }, the keys a rule
// keeps in the state file of the session.
// A missing proof is said once for each session, rule, item and cause key, in both modes: one decision line (guard
// session-check), and in enforce mode also one line of the refusal of that Stop. What was said is kept in
// <guard home>/state/session-check/<session id>.json, before anything is said. A state that cannot be read or written: that
// Stop asks nothing.
//
// The rule handoff is due when the context of the last reply of the session is over its limit, or a usage window of the
// running profile is at its stop line; its proof is a file of <item>/handoffs/ that this session wrote at that moment or
// later. The moment of a window is the first Stop that read it at its line, kept until a reading is under it or the window
// it was read in has reset.
//
// node session-rules.mjs --modes <guard home>...   the mode of each rule in each home
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { guardHome, hookRules, loadConfig, logDecision } from '../lib/guard-core.mjs';
import { errorText, shellWord } from '../../tools/compliance/compliance.mjs';
import { CONTEXT_LIMIT, WINDOWS, readWindows, staleness } from '../lib/usage-limits.mjs';

// Loaded apart: close-rules needs modules of the metrics that the close gate runs without. Where it cannot be loaded, only a
// shell command that names a handoff cannot be judged, and the collector says why.
const { writingText } = await import('./close-rules.mjs').catch((err) => ({ writingText: () => { throw err; } }));

const EDIT_TOOLS = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'];
const SHELL_TOOLS = ['Bash', 'PowerShell'];
const HANDOFFS = /handoffs[\\/]/i;
// Names are compared with one kind of slash and without regard to letter case.
const slashed = (text) => text.replace(/[\\/]+/g, '/').toLowerCase();
const iso = (time) => new Date(time).toISOString();
const clock = (time) => [new Date(time).getHours(), new Date(time).getMinutes()].map((n) => String(n).padStart(2, '0')).join(':');

const isTime = (value) => typeof value === 'string' && !Number.isNaN(Date.parse(value));
// A crossing of a window as the state file keeps it: the time of the first Stop that read it at its limit, and the reset time
// that reading named, or null.
const isCrossing = (held) => isObject(held) && isTime(held.at) && (held.reset === null || isTime(held.reset));

// The windows at their limit in a reading that counts, each with its crossing. A reading that counts and is under the limit
// forgets it; one that is missing or old changes nothing. A crossing is kept whole until its reset time comes: a later reading
// may name that time a few minutes apart, and that is no new one.
function usageCrossings(state) {
  const windows = readWindows();
  const now = Date.now();
  const counting = WINDOWS.map((w) => ({ ...w, reading: windows[w.key] })).filter(({ reading }) => !staleness(reading, now));
  if (!counting.length) return [];
  const before = state.get('usage') ?? {};
  const kept = { ...before };
  const crossings = [];
  for (const { key, label, limit, reading } of counting) {
    if (reading.usedPercent < limit) {
      delete kept[key];
      continue;
    }
    let held = kept[key];
    if (!isCrossing(held) || (held.reset !== null && Date.parse(held.reset) <= now)) {
      const reset = Date.parse(reading.resetsAt);
      held = kept[key] = { at: iso(now), reset: Number.isNaN(reset) ? null : iso(reset) };
    }
    crossings.push({ key: `${key} ${held.reset ?? held.at}`, since: Date.parse(held.at), passed: `the ${label} quota is at ${reading.usedPercent}% (stop at ${limit}%)` });
  }
  if (JSON.stringify(kept) !== JSON.stringify(before)) state.set('usage', kept);
  return crossings;
}

// Whether a file directly in <item>/handoffs/ was written by a call of this session at that time or later: the reply that
// crosses the limit was already over it.
function handedOff(item, since, writes = new Map()) {
  const folder = path.join(item, 'handoffs');
  let entries;
  try {
    entries = fs.readdirSync(folder, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
  const later = [...writes.values()].filter(({ at }) => at >= since);
  return entries.some((entry) => {
    if (!entry.isFile()) return false;
    const file = slashed(path.join(folder, entry.name));
    const named = slashed(`handoffs/${entry.name}`);
    return later.some((write) => (write.file ? write.file === file : write.text.includes(named)));
  });
}

// A value inside a command: bare where a shell takes it as one word, else quoted. One with a character a shell acts on is
// written as data, as everywhere.
const word = (value) => (shellWord(value) === value && /[^\w./:-]/.test(value) ? `'${value}'` : shellWord(value));

// The handoff and the archive of the session, in one line: a session is held only once.
function handoffCommand(item, session) {
  const name = path.basename(item);
  const slug = `${name.replace(/\d{4}-\d{2}-\d{2}/g, '')}-${session.slice(0, 8)}`.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const tool = 'tools/session-archive/session-archive.mjs';
  const script = process.env.KAIZEN_ROOT ? word(`${process.env.KAIZEN_ROOT}/${tool}`) : `<KAIZEN_ROOT>/${tool}`;
  return `run the task-rollover skill, then node ${script} --session ${word(session)} ${word(item)} --slug ${slug} --title ${word(name)} --what "<what was done>" --outputs "<files or commits>"`;
}

export const RULES = [{
  name: 'handoff',
  serves: 'F61',
  due({ items, crossed, state }) {
    const context = crossed === undefined ? [] : [{ key: `context ${iso(crossed)}`, since: crossed, passed: `the context passed ${CONTEXT_LIMIT.toLocaleString('en-US')} tokens at ${clock(crossed)}` }];
    const crossings = [...context, ...usageCrossings(state)];
    return items.flatMap(({ dir }) => crossings.map((crossing) => ({ item: dir, ...crossing })));
  },
  missing: ({ item, since, passed }, { writes }) => (handedOff(item, since, writes) ? null : `${passed} and no handoff was written after it`),
  command: ({ item }, { session }) => handoffCommand(item, session),
}];

const ENTRY = 'session-check';
// The mode of each rule where guards.json holds no entry for the table.
const DEFAULTS = { 'lesson-ladder': 'enforce', handoff: 'log', archive: 'log', 'memory-fallback': 'enforce', 'skill-eval': 'enforce' };

const printable = (text) => text.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ');
// A thrown value may be anything at all.
function whyOf(err) {
  try {
    return err instanceof Error ? errorText(err) : String(err);
  } catch {
    return 'a value that cannot be printed';
  }
}
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// The time of the first reply over the context limit since the last one under it. A reply of a subagent or of no model, and
// one whose usage lacks a number, says nothing of the context of the session.
function readContext(seen, entry) {
  if (entry?.type !== 'assistant' || entry.isSidechain || entry.message?.model === '<synthetic>') return;
  const usage = entry.message?.usage;
  const parts = [usage?.input_tokens, usage?.cache_creation_input_tokens, usage?.cache_read_input_tokens];
  const at = Date.parse(entry.timestamp);
  if (!parts.every((n) => typeof n === 'number') || Number.isNaN(at)) return;
  if (parts[0] + parts[1] + parts[2] > CONTEXT_LIMIT) seen.crossed ??= at;
  else delete seen.crossed;
}

// The calls of one entry that may have written a handoff, by their id: the time, and the path of an edit tool or the text of
// a shell command. One that failed is dropped. Nothing else is kept, as a transcript may be very large.
function readWrites(seen, entry) {
  const content = entry?.message?.content;
  if (!Array.isArray(content)) return;
  for (const item of content) {
    if (item?.type === 'tool_result' && item.is_error) seen.writes?.delete(item.tool_use_id);
    if (item?.type !== 'tool_use') continue;
    const edit = EDIT_TOOLS.includes(item.name);
    const written = edit ? item.input?.file_path ?? item.input?.notebook_path : SHELL_TOOLS.includes(item.name) ? item.input?.command : undefined;
    if (typeof written !== 'string' || !HANDOFFS.test(written)) continue;
    const at = Date.parse(entry.timestamp);
    (seen.writes ??= new Map()).set(item.id, edit ? { at, file: slashed(written) } : { at, text: slashed(writingText(written, item.name)) });
  }
}

// What one entry of this session tells the rules, kept in seen: a rule that needs something of the transcript reads it here.
function readEntry(seen, entry) {
  readContext(seen, entry);
  readWrites(seen, entry);
}

// The collector of one Stop: entry(entry, line) for each entry of the transcript, with its line number, then facts(found) with
// what the hook found, as { items }. An entry that names another session is a copy of it and is not read. A read that throws is
// one line, printed when the facts are asked, which is only for a session with an item; no facts are told then.
export function sessionFacts(input, read = readEntry) {
  const seen = {};
  let lost;
  return {
    entry(entry, line) {
      if (lost) return;
      try {
        if (typeof entry?.sessionId === 'string' && typeof input.session_id === 'string' && entry.sessionId !== input.session_id) return;
        read(seen, entry, line);
      } catch (err) {
        lost = printable(`task-close-check: session rules not asked: transcript line ${line} cannot be taken: ${whyOf(err)}`);
      }
    },
    facts(found) {
      if (!lost) return { ...seen, ...found };
      console.error(lost);
    },
  };
}

// { modeOf(rule), unknown } from the entry of the table in the guards.json of the guard home. It throws what loadConfig throws.
export function sessionModes() {
  if (loadConfig().guards[ENTRY]) return hookRules(ENTRY);
  return { modeOf: (rule) => DEFAULTS[rule] ?? 'log', unknown: [] };
}

// A file that is not there holds nothing yet; any other failure to read it is thrown. A rule may keep keys of its own in it.
function readState(file) {
  let state;
  try {
    state = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    state = {};
  }
  if (!isObject(state) || (state.said !== undefined && !isObject(state.said))) throw new Error('its content is not valid');
  return state;
}

// Written through a temporary file.
function writeState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(state));
    fs.renameSync(temporary, file);
  } catch (err) {
    fs.rmSync(temporary, { force: true });
    throw err;
  }
}

// Marks as said the findings that were not, and returns them. The state is read after the rules ran, so that what a rule kept
// in the file stays.
function markSaid(file, found) {
  const state = readState(file);
  const said = (state.said ??= {});
  const fresh = found.filter(({ key }) => !Object.hasOwn(said, key) && (said[key] = new Date().toISOString()));
  if (fresh.length) writeState(file, state);
  return fresh;
}

// facts: what the collector tells, with items: [{ dir, name }] of the session. modes: as sessionModes answers. home: the guard
// home that keeps what was said. Returns { refusals, lines }: the lines of the refusal, and one for each thing that failed, one
// at most for a rule.
// Nothing is asked, and nothing read, with no rule or no item.
export function askSession({ rules = RULES, facts, modes, home = guardHome(), session = '' }) {
  const refusals = [];
  const lines = [];
  const say = (text) => lines.push(printable(`task-close-check: ${text}`));
  if (!rules.length || !facts?.items?.length) return { refusals, lines };
  try {
    modes ??= sessionModes();
  } catch (err) {
    say(`session rules not run: ${whyOf(err)}`);
    return { refusals, lines };
  }
  if (modes.unknown.length) say(`guards.json names no rule of ${ENTRY}: ${modes.unknown.map(shellWord).join(', ')}; ignored`);
  const file = path.join(home, 'state', ENTRY, `${String(session || 'unknown').replace(/[^\w-]/g, '_')}.json`);
  // What a rule keeps in the state file. Once it cannot be read or written, this Stop asks nothing.
  let lost;
  const kept = (use) => {
    try {
      return use(readState(file));
    } catch (err) {
      lost ??= err;
      throw err;
    }
  };
  const state = { get: (key) => kept((held) => held[key]), set: (key, value) => kept((held) => writeState(file, { ...held, [key]: value })) };
  const told = { ...facts, session, state };
  const notKept = (err) => {
    say(`session rules: nothing asked, the state of the session cannot be kept: ${whyOf(err)}`);
    return { refusals, lines };
  };
  const found = [];
  for (const rule of rules) {
    let failure;
    let others = 0;
    const fails = (where, err) => { if (failure) others += 1; else failure = `${where}: ${whyOf(err)}`; };
    try {
      for (const cause of rule.due(told)) try {
        const what = rule.missing(cause, told);
        if (!what) continue;
        const item = path.basename(cause.item);
        // Asked in log mode too: a trial in that mode shows a command that fails.
        const command = rule.command(cause, told);
        if (typeof command !== 'string' || !command) throw new Error('it gives no command');
        const reason = `${rule.serves} in ${shellWord(item)}: ${what}`;
        const refusal = modes.modeOf(rule.name) === 'enforce' ? printable(`task-close-check: ${reason}: ${command}`) : undefined;
        found.push({ key: `${rule.name} ${item} ${String(cause.key).replace(/[\s%]/g, (c) => encodeURIComponent(c))}`, rule, item, cause: cause.key, reason: printable(reason), refusal });
      } catch (err) {
        fails(` in ${shellWord(path.basename(String(cause?.item)))}`, err);
      }
    } catch (err) {
      fails('', err);
    }
    if (lost) return notKept(lost);
    if (failure) say(`session rule ${rule.name} failed${failure}${others ? `, and ${others} more` : ''}`);
  }
  if (!found.length) return { refusals, lines };
  let fresh;
  try {
    fresh = markSaid(file, found);
  } catch (err) {
    return notKept(err);
  }
  const unwritten = [];
  let why;
  for (const { rule, item, cause, reason, refusal } of fresh) {
    if (refusal) refusals.push(refusal);
    try {
      logDecision({ guard: ENTRY, rule: rule.name, verdict: refusal ? 'deny' : 'would-deny', reason, session, item, serves: rule.serves, cause });
    } catch (err) {
      why ??= whyOf(err);
      unwritten.push(`${rule.name} in ${shellWord(item)} (${cause})`);
    }
  }
  if (unwritten.length) say(`session rules: decision lines of this Stop were not written: ${why}: ${unwritten.join(', ')}`);
  return { refusals, lines };
}

// One line for each home with the mode of each rule, then the verdict: OK when the entry of every home names every rule of
// DEFAULTS and no other. Returns the exit code.
function main([flag, ...homes]) {
  if (flag !== '--modes' || !homes.length || homes.includes('')) {
    console.error('usage: node session-rules.mjs --modes <guard home>...');
    return 1;
  }
  const names = Object.keys(DEFAULTS);
  const count = { enforce: 0, log: 0 };
  const wrong = [];
  for (const home of homes) {
    const shown = shellWord(home);
    try {
      // The readers of guards.json take the guard home from here.
      process.env.KAIZEN_GUARD_HOME = home;
      const { modeOf } = sessionModes();
      const entry = loadConfig().guards[ENTRY];
      console.log(`${shown}: ${names.map((name) => `${name} ${modeOf(name)}`).join(', ')}`);
      for (const name of names) count[modeOf(name)] += 1;
      const given = Object.keys(entry?.rules ?? {});
      const left = names.filter((name) => !given.includes(name));
      const unknown = given.filter((name) => !names.includes(name)).map(shellWord);
      if (!entry) wrong.push(`${shown}: no ${ENTRY} entry`);
      else if (left.length) wrong.push(`${shown}: leaves out ${left.join(', ')}`);
      if (unknown.length) wrong.push(`${shown}: unknown ${unknown.join(', ')}`);
    } catch (err) {
      wrong.push(`${shown}: ${whyOf(err)}`);
    }
  }
  console.log(printable(wrong.length ? `MODES FAIL ${wrong.join('; ')}` : `MODES OK ${homes.length}: ${count.enforce} enforce, ${count.log} log`));
  return wrong.length ? 1 : 0;
}

// Node loads a script by its real path, so the path it was started by is resolved too: it may go through a junction or a link.
const real = (file) => fs.realpathSync.native(file);
if (process.argv[1] && fs.existsSync(process.argv[1]) && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2));
}
