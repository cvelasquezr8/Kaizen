#!/usr/bin/env node
// Graduation report for the guard hooks: reads logs/guards.jsonl (written by guard-core) and prints, per guard, the
// would-deny count, the distinct sessions, hatch and allowlist uses, the verdicts per rule and the last 10
// would-deny lines. Only fixed fields are printed, with control characters collapsed, so no command text can appear.
// It also counts whether a rule that only records is ready to block. A case is a would-deny of the rule, named by its
// time and session, and is judged once in logs/guard-verdicts.jsonl. The rule is READY when, from the newest case back,
// 10 are judged right before any that is wrong or not judged (not-real ones, tests and probes, are stepped over).
// A file that cannot be read, or a line that could change the answer and cannot be understood, gives NOT READY.
// Usage: node guard-report.mjs
//        node guard-report.mjs --ready <guard>/<rule>
//        node guard-report.mjs --judge <guard>/<rule> --case "<time>|<session>" --verdict right|wrong|not-real --why "<text>"
// Exit: 0 report printed, READY, or verdict recorded; 1 NOT READY; 2 wrong options or a refused judgment (nothing
//       written); 3 no data (missing, empty or no readable entry) or the log could not be read, for the report.
// readiness(home, guard, rule) gives { ready, count, lines } for one guard home; importing this file runs nothing.
// KAIZEN_GUARD_HOME replaces ~/.claude/kaizen (tests only).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { guardHome } from './guard-core.mjs';
import { tokenClass } from './token-shapes.mjs';

const LAST = 10;
const NEEDED = 10; // cases judged right that make a rule ready
const SHOWN = 5; // cases to judge printed at once
const VERDICTS = ['right', 'wrong', 'not-real'];
const USAGE = [
  'usage: node guard-report.mjs',
  '       node guard-report.mjs --ready <guard>/<rule>',
  '       node guard-report.mjs --judge <guard>/<rule> --case "<time>|<session>" --verdict right|wrong|not-real --why "<text>"',
].join('\n');

const text = (v) => String(v ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 160);
const isEntry = (e) => e && typeof e === 'object' && ['guard', 'rule', 'verdict', 'session'].every((k) => typeof e[k] === 'string');
// A time as the log and the verdict file write it (ISO 8601 with its zone). Anything else is NaN: it cannot be ordered.
const when = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(v) ? Date.parse(v) : NaN);
const caseOf = (e) => `${e.time}|${e.session}`;
const idOf = (guard, rule, key) => JSON.stringify([guard, rule, key]);
const parse = (line) => { try { return JSON.parse(line); } catch { return undefined; } };

// The non-blank lines of a file with their numbers. A missing file has none; one that cannot be read gives `error`.
function readLines(file) {
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') return { file, raw, lines: [], error: `cannot read ${file}: ${e.message}` };
  }
  return { file, raw, lines: raw.split('\n').map((line, i) => ({ n: i + 1, line })).filter((l) => l.line.trim()) };
}

// The decision log: `rows` are its entries with their line numbers, `damaged` the numbers of the lines that are none.
function readLog(home) {
  const { lines, ...log } = readLines(path.join(home, 'logs', 'guards.jsonl'));
  const rows = [];
  const damaged = [];
  for (const { n, line } of lines) {
    const e = parse(line);
    if (isEntry(e)) rows.push({ n, e }); else damaged.push(n);
  }
  return { ...log, rows, damaged };
}

// Why a line of the verdict file is damaged, or null. `cases` holds every would-deny of the log, of every rule.
function fault(v, cases, judged) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return 'not a JSON object';
  const missing = ['time', 'guard', 'rule', 'case', 'verdict', 'why'].find((k) => typeof v[k] !== 'string');
  if (missing) return `no ${missing}`;
  if (!VERDICTS.includes(v.verdict)) return 'unknown verdict';
  if (!text(v.why)) return 'empty reason';
  if (Number.isNaN(when(v.time))) return 'its time does not parse';
  const bar = v.case.indexOf('|');
  if (bar < 0 || Number.isNaN(when(v.case.slice(0, bar)))) return 'its case does not parse';
  const id = idOf(v.guard, v.rule, v.case);
  if (!cases.has(id)) return 'its case is not in the log for that guard and rule';
  return judged.has(id) ? 'a second verdict of the same case' : null;
}

// What --ready and --judge both need: the would-deny rows of one rule and the verdicts of the home.
function readRule(home, guard, rule) {
  const log = readLog(home);
  const { lines, ...verdicts } = readLines(path.join(home, 'logs', 'guard-verdicts.jsonl'));
  const wouldDeny = log.rows.filter(({ e }) => e.verdict === 'would-deny');
  const cases = new Set(wouldDeny.map(({ e }) => idOf(e.guard, e.rule, caseOf(e))));
  const judged = new Map();
  const faults = [];
  for (const { n, line } of lines) {
    const v = parse(line);
    const why = fault(v, cases, judged);
    if (why) faults.push(`verdict line ${n} is damaged: ${why}`); else judged.set(idOf(v.guard, v.rule, v.case), v.verdict);
  }
  const stops = wouldDeny.filter(({ e }) => e.guard === guard && e.rule === rule);
  return { log, verdicts, judged, faults, stops, error: log.error ?? verdicts.error };
}

export function readiness(home, guard, rule) {
  const { log, judged, faults, stops, error } = readRule(home, guard, rule);
  if (error) return { ready: false, count: 0, lines: [`NOT READY 0/${NEEDED}`, `reason: ${error}`] };
  const problems = [...faults];
  const cases = new Map();
  for (const { n, e } of stops) {
    const at = when(e.time);
    if (Number.isNaN(at)) {
      problems.push(`log line ${n}: the time of a would-deny of this rule does not parse`);
      continue;
    }
    const key = caseOf(e);
    const reasons = cases.get(key)?.reasons ?? new Set();
    cases.set(key, { key, at, n, time: e.time, session: e.session, reasons: reasons.add(text(e.reason)) });
  }
  // a line with no line end that is no entry is a write that was cut, maybe of the newest would-deny
  const last = log.damaged.at(-1);
  if (last === log.raw.split('\n').length) problems.push(`the last line of the log is cut (line ${last})`);

  // Newest first; at the same time the later line is newer. Right cases count until the first one that is wrong or not
  // judged. Past an unjudged one the walk goes on only to list what to judge next.
  let count = 0;
  let right = 0;
  let stop;
  const open = [];
  for (const c of [...cases.values()].sort((a, b) => b.at - a.at || b.n - a.n)) {
    if (right === NEEDED || open.length === SHOWN) break;
    const verdict = judged.get(idOf(guard, rule, c.key));
    if (verdict === 'not-real') continue;
    if (verdict === 'right') {
      right++;
      if (!stop) count++;
      continue;
    }
    const shown = `${text(c.time)}|${text(c.session)}`;
    stop ??= verdict === 'wrong' ? `the case ${shown} was judged wrong` : `the case ${shown} is not judged`;
    if (verdict === 'wrong') break;
    open.push(`  ${shown} reason: ${[...c.reasons].join(' / ')}`);
  }

  const ready = count === NEEDED && !problems.length;
  if (count < NEEDED) {
    problems.unshift(stop ?? (stops.length ? `the log has no more cases: ${count} judged right` : `the log has no would-deny of ${text(guard)}/${text(rule)}`));
  }
  const lines = [ready ? `READY ${NEEDED}/${NEEDED}` : `NOT READY ${count}/${NEEDED}`, ...problems.map((p) => `reason: ${p}`)];
  if (log.damaged.length) lines.push(`damaged log lines: ${log.damaged.length} (line${log.damaged.length > 1 ? 's' : ''} ${log.damaged.join(', ')})`);
  if (open.length) lines.push('cases to judge:', ...open);
  return { ready, count, lines };
}

// Appends one verdict and returns null, or returns why it is refused; a refusal writes nothing.
function judge(home, guard, rule, key, verdict, why) {
  if (!text(why)) return 'the reason is empty';
  const token = tokenClass(why);
  if (token) return `the reason holds a token (${token})`;
  const { verdicts, judged, stops, error } = readRule(home, guard, rule);
  if (error) return error;
  const found = stops.find(({ e }) => caseOf(e) === key);
  if (!found) return `the log has no would-deny of ${text(guard)}/${text(rule)} with that case`;
  if (Number.isNaN(when(found.e.time))) return 'the time of that case does not parse';
  if (judged.has(idOf(guard, rule, key))) return 'that case already has a verdict';
  const line = JSON.stringify({ time: new Date().toISOString(), guard, rule, case: key, verdict, why });
  const end = verdicts.raw && !verdicts.raw.endsWith('\n') ? '\n' : '';
  try {
    fs.appendFileSync(verdicts.file, `${end}${line}\n`);
  } catch (e) {
    return `cannot write ${verdicts.file}: ${e.message}`;
  }
  return null;
}

function report() {
  const { file, error, rows, damaged } = readLog(guardHome());
  if (error) console.error(`guard-report: ${error}`);
  const entries = rows.map((r) => r.e);
  if (!entries.length) {
    console.log('no data');
    return 3;
  }

  const guards = new Map();
  for (const e of entries) {
    if (!guards.has(e.guard)) guards.set(e.guard, []);
    guards.get(e.guard).push(e);
  }
  console.log(`log: ${file}`);
  console.log(`sessions: ${new Set(entries.map((e) => e.session)).size}`);
  if (damaged.length) console.log(`skipped lines: ${damaged.length}`);
  for (const name of [...guards.keys()].sort()) {
    const list = guards.get(name);
    const wouldDeny = list.filter((e) => e.verdict === 'would-deny');
    console.log(`guard ${text(name)}`);
    console.log(`  would-deny: ${wouldDeny.length}`);
    console.log(`  sessions: ${new Set(list.map((e) => e.session)).size}`);
    console.log(`  hatch uses: ${list.filter((e) => e.hatch).length}`);
    console.log(`  allowlist uses: ${list.filter((e) => e.allowlist).length}`);
    const rules = new Map();
    for (const e of list) {
      const counts = rules.get(e.rule) ?? new Map();
      counts.set(e.verdict, (counts.get(e.verdict) ?? 0) + 1);
      rules.set(e.rule, counts);
    }
    for (const rule of [...rules.keys()].sort()) {
      const counts = [...rules.get(rule)].sort(([a], [b]) => (a < b ? -1 : 1)).map(([v, n]) => `${text(v)} ${n}`);
      console.log(`  rule ${text(rule)}: ${counts.join(', ')}`);
    }
    if (wouldDeny.length) console.log('  last would-deny:');
    for (const e of wouldDeny.slice(-LAST)) {
      const token = e.tokenClass ? ` token=${text(e.tokenClass)}` : '';
      console.log(`    ${text(e.time)} rule=${text(e.rule)} caller=${text(e.caller)} session=${text(e.session)}${token} reason: ${text(e.reason)}`);
    }
  }
  return 0;
}

// The options of --ready or of --judge, or null when they are not exactly one of the two forms.
function options(args) {
  const got = new Map();
  for (let i = 0; i < args.length; i += 2) {
    if (i + 1 === args.length || got.has(args[i])) return null;
    got.set(args[i], args[i + 1]);
  }
  const wanted = got.has('--judge') ? ['--judge', '--case', '--verdict', '--why'] : ['--ready'];
  if (got.size !== wanted.length || !wanted.every((flag) => got.has(flag))) return null;
  const name = /^([^/]+)\/([^/]+)$/.exec(got.get(wanted[0]));
  if (!name || (got.has('--verdict') && !VERDICTS.includes(got.get('--verdict')))) return null;
  return { got, guard: name[1], rule: name[2] };
}

function main(args) {
  if (!args.length) return report();
  const asked = options(args);
  if (!asked) {
    console.error(USAGE);
    return 2;
  }
  const { got, guard, rule } = asked;
  if (got.has('--ready')) {
    const { ready, lines } = readiness(guardHome(), guard, rule);
    console.log(lines.join('\n'));
    return ready ? 0 : 1;
  }
  const refused = judge(guardHome(), guard, rule, got.get('--case'), got.get('--verdict'), got.get('--why'));
  if (refused) {
    console.error(`guard-report: ${refused}`);
    return 2;
  }
  console.log(`recorded: ${got.get('--verdict')} ${text(got.get('--case'))}`);
  return 0;
}

// Node loads a script by its real path, so the path it was started by is resolved too: it may go through a junction or a link.
const real = (file) => fs.realpathSync.native(file);
if (process.argv[1] && fs.existsSync(process.argv[1]) && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2));
}
