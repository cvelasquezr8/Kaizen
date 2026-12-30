#!/usr/bin/env node
// The monthly review of rules: every rule of a guard that has not fired in 60 days is put to the owner, who says keep or
// retire. The rules are the first column of the rule table in the README of each guard, the age of a rule comes from the git
// history of that file, and the firing from the decision log of both profiles. Retiring a rule is never done here. See
// README.md in this folder.
//
// Usage: node tools/daily/rule-review.mjs list [--home <dir>]
//        node tools/daily/rule-review.mjs answer <guard>/<rule> keep|retire --quote "<words of the owner>" [--home <dir>]
// list is the job: it prints one line per rule and `RESULT {json}`, and exits 0 also when it failed. answer is run by a person.
// Exit: 0 done, 1 an answer refused or not recorded, or its result failed or not written, 2 usage error.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { FUTURE, stateDir, writeResult } from '../../checks/schedule.mjs';

const CHECKOUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const USAGE = [
  'usage: node tools/daily/rule-review.mjs list [--home <dir>]',
  '       node tools/daily/rule-review.mjs answer <guard>/<rule> keep|retire --quote "<words of the owner>" [--home <dir>]',
].join('\n');
// How long a log, a rule or a keep has to be for the question to be asked, or asked again.
const NEED_DAYS = 60;
const DAY = 86400000;
const PROFILES = ['.claude', '.claude-worker'];
const WORDS = ['keep', 'retire'];
const GIT_LIMIT_MS = 60000;
const GIT_OUTPUT = 256 * 1024 * 1024;

// Why the review could not be made, in words of this script only: a result holds nothing that a program or an error said.
class Failed extends Error {}
const codeOf = (e) => (typeof e.code === 'string' ? e.code : e.name);
const unreadable = (what, e) => new Failed(`${what} cannot be read (${codeOf(e)})`);
const days = (now, then) => Math.floor((now - then) / DAY);
const recent = (now, then) => then !== undefined && days(now, then) < NEED_DAYS;
const parse = (line) => { try { return JSON.parse(line); } catch { return null; } };
const answersFile = (home) => path.join(stateDir(home), 'rule-review.jsonl');

// Words of the owner: without the spaces and quotation marks around them they hold a letter or a digit, and are not the
// `<...>` of a command that was run as it is printed.
function hasWords(quote) {
  const text = quote.replace(/^[\s\p{Quotation_Mark}]+|[\s\p{Quotation_Mark}]+$/gu, '');
  return /[\p{L}\p{N}]/u.test(text) && !/^<.*>$/s.test(text);
}

// The moment a line of the log or of the answers gives, or NaN when its time is not the ISO form of that moment: Date.parse
// takes 30 February for 2 March.
function momentOf(time) {
  const at = Date.parse(time);
  return Number.isFinite(at) && new Date(at).toISOString() === time ? at : NaN;
}

// Returns when nothing is at the path of a file that could not be opened. A link that leads nowhere is something.
function absent(file, what, e) {
  if (e.code !== 'ENOENT') throw unreadable(what, e);
  try { fs.lstatSync(file); } catch (again) {
    if (again.code === 'ENOENT') return;
    throw unreadable(what, again);
  }
  throw unreadable(what, e);
}

// Calls `use` with each line of a file, read in pieces: the log grows without a limit. A missing file has no line.
function eachLine(file, what, use) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
  } catch (e) {
    absent(file, what, e);
    return;
  }
  try {
    const buffer = Buffer.alloc(65536);
    const decoder = new StringDecoder('utf8');
    let rest = '';
    for (let read; (read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0; ) {
      const lines = (rest + decoder.write(buffer.subarray(0, read))).split('\n');
      rest = lines.pop();
      lines.forEach(use);
    }
    use(rest + decoder.end());
  } catch (e) {
    throw unreadable(what, e);
  } finally {
    fs.closeSync(fd);
  }
}

// What the decision logs say: the days of history, the latest line of each rule and how many lines could not be used.
function readLogs(home, now) {
  const fired = new Map();
  const histories = [];
  let damaged = 0;
  for (const profile of PROFILES) {
    const folder = path.join(home, profile, 'kaizen');
    const what = `the decision log of ${profile}`;
    try { fs.statSync(folder); } catch (e) {
      if (e.code === 'ENOENT') continue;
      throw unreadable(what, e);
    }
    let first;
    eachLine(path.join(folder, 'logs', 'guards.jsonl'), what, (line) => {
      if (!line.trim()) return;
      const entry = parse(line);
      const at = momentOf(entry?.time);
      if (typeof entry?.guard !== 'string' || typeof entry.rule !== 'string' || !(at - now <= FUTURE)) {
        damaged++;
        return;
      }
      first ??= at;
      const rule = `${entry.guard}/${entry.rule}`;
      fired.set(rule, Math.max(fired.get(rule) ?? at, at));
    });
    histories.push(first === undefined ? 0 : Math.max(0, days(now, first)));
  }
  // A rule may live in one profile only, so the shorter history is the one that counts.
  return { history: histories.length ? Math.min(...histories) : 0, fired, damaged };
}

// The last answer of each rule, and whether the file ends in the middle of a line. A line that cannot be used stops the
// review: an answer of the owner is never dropped in silence.
function readAnswers(home, now) {
  let text = '';
  const file = answersFile(home);
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { absent(file, 'the answers file', e); }
  const last = new Map();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const a = parse(line);
    const at = momentOf(a?.time);
    // A rule is `<guard>/<rule>`: an answer for anything else would be ignored in silence.
    if (typeof a?.rule !== 'string' || !/^[^/]+\/./.test(a.rule) || !WORDS.includes(a.answer) || typeof a.quote !== 'string' || !hasWords(a.quote)
      || !(at - now <= FUTURE)) {
      throw new Failed('the answers file has a damaged line');
    }
    last.set(a.rule, { word: a.answer, at });
  }
  return { last, cut: text !== '' && !text.endsWith('\n') };
}

// The guards: every folder of hooks/ whose own script calls runGuard. A call starts its line, so a comment is none.
const CALL = /^\s*(?:await\s+)?runGuard\s*\(/m;
function guards(checkout) {
  const hooks = path.join(checkout, 'hooks');
  let names;
  try { names = fs.readdirSync(hooks).sort(); } catch (e) { throw new Failed(`the hooks folder cannot be listed (${codeOf(e)})`); }
  const found = names.filter((name) => {
    try { return CALL.test(fs.readFileSync(path.join(hooks, name, `${name}.mjs`), 'utf8')); } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return false;
      throw unreadable(`the script of the guard ${name}`, e);
    }
  });
  if (!found.length) throw new Failed('no guard was found');
  return found;
}

function readme(checkout, guard) {
  try { return fs.readFileSync(path.join(checkout, 'hooks', guard, 'README.md'), 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return '';
    throw unreadable(`the README of the guard ${guard}`, e);
  }
}

// The lines with every fenced block left empty: what is in one is an example.
function unfenced(lines) {
  let fence;
  return lines.map((line) => {
    // Backticks with more backticks further on are words in backticks, not a fence.
    const [, mark, rest] = /^\s*(`{3,}(?!.*`)|~{3,})(.*)$/.exec(line) ?? [];
    if (fence === undefined) {
      if (!mark) return line;
      fence = mark;
    } else if (mark?.startsWith(fence) && !rest.trim()) fence = undefined;
    return '';
  });
}

// The rules of the first table whose first header cell is `Rule`: every name in backticks of its first column. null when
// there is no such table.
function ruleTable(text) {
  const lines = unfenced(text.split(/\r?\n/));
  // A pipe with a backslash is a part of the cell.
  const cell = (line) => /^\|((?:\\.|[^\\|])*)/.exec(line)?.[1].trim();
  const header = lines.findIndex((line, i) => cell(line) === 'Rule' && !lines[i - 1]?.startsWith('|'));
  if (header < 0) return null;
  const rules = new Set();
  for (let i = header + 1; i < lines.length && lines[i].startsWith('|'); i++) {
    for (const [, name] of cell(lines[i]).matchAll(/`([^`]+)`/g)) rules.add(name);
  }
  return [...rules];
}

// `asked` says which question of this script git did not answer: never a word of git.
const noAnswer = (asked, how) => new Failed(`git cannot answer: ${asked} (${how})`);
function git(checkout, asked, args, input) {
  // The variables of git that name a repository would send it elsewhere; the settings stay.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_(?!CONFIG)/i.test(key)));
  const r = spawnSync('git', ['-C', checkout, ...args], { cwd: checkout, env, input, maxBuffer: GIT_OUTPUT, timeout: GIT_LIMIT_MS, windowsHide: true });
  if (r.error || r.status !== 0) throw noAnswer(asked, r.error?.code ?? (r.signal ? `signal ${r.signal}` : `exit ${r.status}`));
  return r.stdout;
}

// The versions of the README of a guard on the line of HEAD, newest first: { at, rules }. A merge is one version, dated when it was made, so
// the history of the branch it brought in does not break the run of a rule. Two calls of git, however many versions.
function versions(checkout, guard) {
  const file = `hooks/${guard}/README.md`;
  const of = `of the README of the guard ${guard}`;
  // Every setting that changes what log prints is set here.
  const log = git(checkout, `the history ${of}`, ['-c', 'log.follow=false', 'log', '--first-parent', '--diff-merges=first-parent', '--root', '--no-renames',
    '--no-show-signature', '--raw', '--no-abbrev', '--format=commit %ct', 'HEAD', '--', file]).toString('utf8');
  const found = [];
  let at;
  for (const line of log.split('\n')) {
    if (line.startsWith('commit ')) at = Number(line.slice('commit '.length)) * 1000;
    // The fourth field of a raw line is the blob the commit left, all zeros when it removed the file.
    else if (line.startsWith(':')) found.push({ at, blob: line.split(' ')[3] });
  }
  const blobs = [...new Set(found.map((v) => v.blob).filter((b) => !/^0+$/.test(b)))];
  const rules = new Map();
  if (blobs.length) {
    const asked = `the versions ${of}`;
    const out = git(checkout, asked, ['cat-file', '--batch'], blobs.map((b) => `${b}\n`).join(''));
    let from = 0;
    for (const blob of blobs) {
      const end = out.indexOf('\n', from);
      const size = Number(/^\w+ blob (\d+)$/.exec(out.toString('utf8', from, end))?.[1] ?? NaN);
      if (end < 0 || !(end + 1 + size <= out.length)) throw noAnswer(asked, 'a version is missing');
      rules.set(blob, ruleTable(out.toString('utf8', end + 1, end + 1 + size)));
      from = end + 1 + size + 1;
    }
  }
  return found.map((v) => ({ at: v.at, rules: new Set(rules.get(v.blob)) }));
}

// The run of versions that hold the rule, from HEAD back: `since` is the date of its oldest one (now for a rule HEAD does not
// hold) and `left` the date of the newest version without the rule.
function runOf(past, rule, now) {
  let since = now;
  for (const version of past) {
    if (!version.rules.has(rule)) return { since, left: version.at };
    since = version.at;
  }
  return { since, left: -Infinity };
}

// One line per rule, the rules to ask and the result. Throws when any of it cannot be known.
function review({ home, checkout, now }) {
  const { history, fired, damaged } = readLogs(home, now);
  const answers = readAnswers(home, now);
  const names = guards(checkout);
  // A shallow clone has no history past its cut, so every rule would look as old as that.
  const shallow = git(checkout, 'the shallow check', ['rev-parse', '--is-shallow-repository']).toString().trim();
  if (shallow !== 'false') throw new Failed('the checkout is a shallow clone');
  const short = history < NEED_DAYS ? `not enough history: ${history} of ${NEED_DAYS} days` : null;
  const lines = short ? [short] : [];
  const asked = [];
  let rules = 0;
  let untabled = 0;
  for (const guard of names) {
    const table = ruleTable(readme(checkout, guard));
    if (!table) {
      untabled++;
      lines.push(`no rule table: ${guard}`);
      continue;
    }
    const past = versions(checkout, guard);
    for (const name of table) {
      rules++;
      const rule = `${guard}/${name}`;
      const { since, left } = runOf(past, name, now);
      const answer = answers.last.get(rule);
      let state;
      // A retire holds until the rule leaves its table: one put back after the answer is a new one.
      if (answer?.word === 'retire' && left <= answer.at) state = 'retire, waits for its own task';
      else if (recent(now, since)) state = 'not enough history';
      else if (recent(now, fired.get(rule))) state = 'fired';
      else if (answer?.word === 'keep' && recent(now, answer.at)) state = 'keep';
      else state = short ? 'not asked' : 'ask';
      if (state === 'ask') asked.push(rule);
      lines.push(`${state}: ${rule}`);
    }
  }
  const summary = `${short ?? `${asked.length} to ask`}, ${rules} rules, ${untabled} guards with no rule table, ${damaged} damaged log lines`;
  return { lines, asked, cut: answers.cut, result: { status: asked.length ? 'found' : 'ok', summary, named: asked, artifact: null } };
}

// Never throws: a review that could not be made is a failed result.
function attempt(where) {
  try { return review(where); } catch (e) {
    const why = e instanceof Failed ? e.message : `the review ended with an error (${codeOf(e)})`;
    return { lines: [`failed: ${why}`], asked: [], result: { status: 'failed', summary: why, named: [], artifact: null } };
  }
}

function answersSize(home) {
  try { return fs.statSync(answersFile(home)).size; } catch (e) { throw unreadable('the size of the answers file', e); }
}

// Writes the result of the review as it is now. Another answer may be given meanwhile, and whoever writes last has to have
// read it: the review is made and written again while the answers file has another size than before it.
function settle(where, at) {
  let result;
  let size;
  do {
    size = answersSize(where.home);
    ({ result } = attempt(where));
    writeResult(where.home, { schema: 1, id: 'F06', at, ...result });
  } while (answersSize(where.home) !== size);
  return result;
}

// Records one answer of a rule that is being asked, then writes the result of the review as it is now.
function record(where, rule, word, quote, { say, warn }) {
  const before = attempt(where);
  if (before.result.status === 'failed') {
    warn(`refused, nothing written: ${before.result.summary}`);
    return 1;
  }
  if (!before.asked.includes(rule)) {
    warn('refused, nothing written: that rule is not being asked now (list shows the ones that are)');
    return 1;
  }
  const { home, now } = where;
  const at = new Date(now).toISOString();
  try {
    fs.mkdirSync(stateDir(home), { recursive: true });
    fs.appendFileSync(answersFile(home), `${before.cut ? '\n' : ''}${JSON.stringify({ time: at, rule, answer: word, quote })}\n`);
  } catch (e) {
    warn(`the answer was not recorded (${codeOf(e)})`);
    return 1;
  }
  say(word === 'retire' ? `recorded: retire ${rule}. Retiring the rule is its own task: nothing was removed.` : `recorded: keep ${rule}, for ${NEED_DAYS} days`);
  let result;
  try {
    result = settle(where, at);
  } catch (e) {
    warn(`the answer is recorded, but the result of F06 ${e instanceof Failed ? `could not be checked: ${e.message}` : `was not written (${codeOf(e)})`}`);
    return 1;
  }
  say(`F06 ${result.status}: ${result.summary}`);
  return result.status === 'failed' ? 1 : 0;
}

// Returns the exit code. Everything after `argv` is replaced by tests only.
export function main(argv, { now = Date.now(), checkout = CHECKOUT, say = console.log, warn = console.error } = {}) {
  const [command, ...args] = argv;
  const words = [];
  const options = {};
  let bad = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--home' || (args[i] === '--quote' && command === 'answer')) {
      const value = args[i + 1];
      if (value === undefined || value.startsWith('--')) bad = true;
      else options[args[i++]] = value;
    } else if (args[i].startsWith('--')) bad = true;
    else words.push(args[i]);
  }
  const usage = (why = USAGE) => {
    warn(why);
    return 2;
  };
  if (bad || options['--home'] === '') return usage();
  const where = { home: options['--home'] === undefined ? os.homedir() : path.resolve(options['--home']), checkout, now };
  if (command === 'list' && !words.length) {
    const { lines, result } = attempt(where);
    for (const line of [...lines, `RESULT ${JSON.stringify(result)}`]) say(line);
    return 0;
  }
  const [rule, word] = words;
  const quote = options['--quote'];
  if (command !== 'answer' || words.length !== 2 || !WORDS.includes(word) || quote === undefined) return usage();
  if (!hasWords(quote)) return usage('--quote holds no words of the owner: give what he said, not a placeholder');
  return record(where, rule, word, quote, { say, warn });
}

if (path.resolve(fileURLToPath(import.meta.url)).toLowerCase() === path.resolve(process.argv[1] || '').toLowerCase()) {
  process.exitCode = main(process.argv.slice(2));
}
