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
// A missing proof is said once for each session, rule, item and cause key, in both modes: one decision line (guard
// session-check), and in enforce mode also one line of the refusal of that Stop. What was said is kept in
// <guard home>/state/session-check/<session id>.json, before anything is said.
//
// node session-rules.mjs --modes <guard home>...   the mode of each rule in each home
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { guardHome, hookRules, loadConfig, logDecision } from '../lib/guard-core.mjs';
import { errorText, shellWord } from '../../tools/compliance/compliance.mjs';

export const RULES = [];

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

// What one entry of this session tells the rules, kept in seen: a rule that needs something of the transcript reads it here.
function readEntry() {}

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

// Marks as said the findings that were not, and returns them. The state is read after the rules ran, so that what a rule kept
// in the file stays, and written through a temporary file.
function markSaid(file, found) {
  const state = readState(file);
  const said = (state.said ??= {});
  const fresh = found.filter(({ key }) => !Object.hasOwn(said, key) && (said[key] = new Date().toISOString()));
  if (!fresh.length) return fresh;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(state));
    fs.renameSync(temporary, file);
  } catch (err) {
    fs.rmSync(temporary, { force: true });
    throw err;
  }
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
  const found = [];
  for (const rule of rules) {
    let failure;
    let others = 0;
    const fails = (where, err) => { if (failure) others += 1; else failure = `${where}: ${whyOf(err)}`; };
    try {
      for (const cause of rule.due(facts)) try {
        const what = rule.missing(cause, facts);
        if (!what) continue;
        const item = path.basename(cause.item);
        // Asked in log mode too: a trial in that mode shows a command that fails.
        const command = rule.command(cause, facts);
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
    if (failure) say(`session rule ${rule.name} failed${failure}${others ? `, and ${others} more` : ''}`);
  }
  if (!found.length) return { refusals, lines };
  let fresh;
  try {
    fresh = markSaid(path.join(home, 'state', ENTRY, `${String(session || 'unknown').replace(/[^\w-]/g, '_')}.json`), found);
  } catch (err) {
    say(`session rules: nothing asked, the state of the session cannot be kept: ${whyOf(err)}`);
    return { refusals, lines };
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
