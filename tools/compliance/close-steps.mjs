// The steps a task closed by a session still lacks, and the approval a plan of the session lacks, as the lines the close hook
// prints. Pure: data in, answers out; the hook reads the transcript, the board, the ledger, the records and the list of
// approvals.
import path from 'node:path';
import { isInside } from '../../hooks/lib/path-policy.mjs';
import { parse } from '../../hooks/lib/shell-parse.mjs';
import { shellWord } from './compliance.mjs';

const MARK = 'close steps: ';
// How many characters may stand between a task id and the word `done` in a command that closes the task.
const REACH = 160;
const DONE = /(?<![A-Za-z0-9_])done(?![A-Za-z0-9_])/gi;
// The name stands alone: `mySTATUS.md.bak` is another file.
const BOARD = /(?<![\w.-])STATUS\.md(?![\w-]|\.\w)/;
// A redirection, a substitution or the name of a program that can write. No shell is parsed: a command that holds one of
// them is taken to write, as a line too many costs less than a missed close.
const MAY_WRITE = /[>`]|\$\(|(?<![\w.-])(?:tee|node|python3?|perl|powershell|pwsh|set-content|out-file|cp|mv|git)(?![\w-])/i;
const IN_PLACE = /(?<![\w.-])sed\s+(?:[^|;&\r\n]*\s)?(?:--in-place|-[A-Za-z]*i)/;
// First words that write no file: the readers, and what a shell needs around them. PowerShell names have any letter case.
const HARMLESS = new Set(['grep', 'rg', 'cat', 'head', 'tail', 'sed', 'awk', 'wc', 'sort', 'cut', 'ls',
  'cd', 'pushd', 'popd', 'echo', 'printf', 'set', 'export', 'true', 'for', 'while', 'if', 'then', 'else', 'fi', 'do', 'done']);
const HARMLESS_PWSH = new Set(['get-content', 'select-string', 'set-location', 'select-object']);
// The words after which the next one names the command.
const BEFORE_COMMAND = new Set(['do', 'then', 'else']);
const ASSIGNMENT = /^[A-Za-z_]\w*=/;
// A comment, an escaped character or a quoted string: none of them holds a separator or the name of a command.
const SPAN = /(?<![^\s;|&(])#[^\r\n]*|\\[\s\S]|'[^']*'|"(?:\\[\s\S]|[^"\\])*"/g;
// A redirection that writes no file: onto another stream, or into the null device.
const NO_FILE = /(?:\d*>&\d+|(?:\d+|&)?>>?[ \t]*(?:\/dev\/null|\$null))(?![\w./-])/gi;

export function readsOnly(command) {
  // Double-quoted text that holds a substitution stays: what it runs may write.
  const text = command.replace(CONTINUED, ' ')
    .replace(SPAN, (s) => (s[0] === '#' ? '' : s[0] === '"' && /\$\(|`/.test(s) ? s : 'q'))
    .replace(NO_FILE, ' ');
  // A quote left over closes nothing, so nobody can tell what it holds.
  if (MAY_WRITE.test(text) || IN_PLACE.test(text) || /["']/.test(text)) return false;
  const commands = text.split(/[|;&\r\n]+/).filter((c) => c.trim());
  return commands.length > 0 && commands.every((c) => {
    const words = c.trim().split(/\s+/);
    while (words.length > 1 && BEFORE_COMMAND.has(words[0])) words.shift();
    const [first] = words;
    return HARMLESS.has(first) || HARMLESS_PWSH.has(first.toLowerCase()) || (words.length === 1 && ASSIGNMENT.test(first));
  });
}

// The keyword that ends a loop: the first word of a command.
const LOOP_END = /(?<=(?:^|[;&\r\n])[ \t]*)done(?=$|[\s;&|)<>])/g;
const masked = (s) => 'q'.repeat(s.length);
// Where that keyword stands. Quoted text, a comment, a continued line and the body of a heredoc or a here-string are data:
// they are masked first, each keeping its length.
function loopEnds(command) {
  const code = command.replace(HERE_STRING, masked).replace(HEREDOC, (m) => m.slice(0, m.indexOf('\n')) + masked(m.slice(m.indexOf('\n'))))
    .replace(CONTINUED, masked).replace(SPAN, masked);
  return new Set([...code.matchAll(LOOP_END)].map((m) => m.index));
}

// Whether one of the commands may have set the row of the task to done. word: the task id as a whole word.
export function closedByShell(commands, word) {
  const ids = new RegExp(word.source, 'g');
  return commands.some((command) => {
    if (!BOARD.test(command) || readsOnly(command)) return false;
    const keywords = loopEnds(command);
    const dones = [...command.matchAll(DONE)].filter((done) => !keywords.has(done.index));
    return [...command.matchAll(ids)].some((id) => dones.some((done) => Math.max(done.index - id.index - id[0].length, id.index - done.index - done[0].length) <= REACH));
  });
}

// The commands that speak of this item. A command that names item folders speaks of those; one that names none is read from
// its working folder when that is inside the folder of an item.
// runs: [{ command, cwd }], command being the text of the call. item and items: the judged item and every item folder under
// the items root, { name, dir, real }. names: their names.
export function commandsOfItem(runs, item, items, names) {
  // The paths are compared as written: a session holds thousands of calls, and the items may stand on a slow share.
  const holds = (i, cwd) => [i.dir, i.real].some((folder) => isInside(cwd, folder, { real: false }));
  return runs.filter(({ command, cwd }) => {
    if (command.includes(item.name)) return true;
    if (names.some((name) => command.includes(name))) return false;
    const inside = cwd === undefined ? [] : items.filter((i) => holds(i, cwd));
    return !inside.length || inside.some((i) => i.real === item.real);
  }).map((run) => run.command);
}

// Whether the session set the row of the task to done: an edit turned it (turned: those ids) or a command may have.
export const wroteDone = ({ id, word, turned, commands }) => turned.has(id) || closedByShell(commands, word);

// The session that closed the task: it set the row to done, and no close row is older than it. The close steps name what
// that session left out, and the closer mode of the metrics rule refuses only it.
export const closedBySession = ({ ledger, start, ...write }) => !olderClose(ledger, write.id, start) && wroteDone(write);

// The ledger as the close of a delivery is read for a task seen open again at `after`: without the close rows before that, and
// with the first baseline row since that no longer holds it open as the close row of the new delivery.
export function closesOf(ledger, id, after) {
  if (after === undefined) return ledger;
  const seen = ledger.find((x) => x.kind === 'baseline' && Date.parse(x.time) > after && !Object.hasOwn(x.open ?? {}, id));
  const rows = ledger.filter((x) => !(x.kind === 'close' && Date.parse(x.time) < after));
  return seen ? [...rows, { kind: 'close', task: id, time: seen.time }] : rows;
}

// From here to closedPlaces: the reader of the rules `reports` and `memory-save`. closedByShell above asks whether a command may
// have closed a task; these two rules name a missing proof, so they need the write itself: the done state, in the row of that
// id, in what the call writes into the board. What is not plain counts as no write, as a missed close costs less than a wrong
// stop. The commands are split by the parser of the hooks, never here.
export const LONGEST = 64 * 1024;
// What the readers of those two rules may spend in one Stop, all of them together: the characters they read, every pass
// counted, and the time. A hook stopped for its time refuses nothing at all, so once either is spent the rest is left
// unread and claims nothing: a close not seen costs less.
export const MOST_READ = 32 * 1024 * 1024;
export const MOST_TIME = 2000;

export function readingBudget({ characters = MOST_READ, time = MOST_TIME } = {}) {
  let until;
  const budget = {
    used: 0,
    spent: false,
    // Asked between the steps: whether one that reads this many characters may run. The first call starts the clock.
    take(length) {
      until ??= performance.now() + time;
      budget.used += length;
      budget.spent ||= budget.used > characters || performance.now() >= until;
      return !budget.spent;
    },
  };
  return budget;
}

const TEXT = String.raw`'(?:\\[\s\S]|[^'\\])*'|"(?:\\[\s\S]|[^"\\])*"|` + '`(?:\\\\[\\s\\S]|[^`\\\\])*`';
const REGEX = String.raw`/(?![/*])(?:\\.|\[(?:\\.|[^\]\\\r\n]){0,99}\]|[^/\\\[\r\n]){1,999}/`;
// A text a program looks for or compares with: it names a row, and the state in it is the one the row had.
const SOUGHT = new RegExp(String.raw`(?:\.(?:replace|replaceAll|includes|startsWith|endsWith|indexOf|lastIndexOf|search|match|matchAll|split|sub|index|find|count)\(|-[ic]?replace|[!=]==?|\b(?:from|old|was)["']?:)\s*r?(?:${TEXT}|${REGEX})|${REGEX}[a-z]*\.(?:test|exec)\(`, 'g');
// What stands for a `done` that is only sought: no text holds it.
const WAS = '\x01';
const STATES = 'done|pending|in progress|question|blocked|dropped';
const sought = (text) => text.replace(new RegExp(`(?<![A-Za-z])(?:${STATES})(?![A-Za-z])`, 'gi'), (state) => (/done/i.test(state) ? WAS : 'x'));

// What a text names on its way to a state, in the order written: a file, a row (the start of a table row, or its id alone as a
// key or a whole string), a row whose id a loop gives, and a state as the value of a cell, of a string or beside a group.
// One digit, then the rest: two repeats that both take digits are tried in every split of a long run of them.
const ID = '[A-Za-z]+\\d[A-Za-z0-9-]*';
const STEPS = new RegExp([
  String.raw`(?<file>(?<![\w.-])STATUS\.md(?=\\?['"\x60])|(?<=['"\x60])[^\s'"\x60|]+\.(?:md|txt|jsonl?)(?=['"\x60]))`,
  // The mark before an id may hold stars, but not start with one: the stars before it are taken already.
  String.raw`(?<=^|[\n'"\x60^(]|\\n)[ \t]{0,8}\\{0,4}\|[ *]*(?:[^\w\s*|'"\x60\\$][^\w\s|'"\x60\\$]* +)?(?:(?<row>${ID})(?![\w-])|(?<any>\$\{|['"\x60] *\+))`,
  String.raw`(?<=[\n'"\x60])(?<bare>${ID})(?= [^|'"\x60\n]*\|)`,
  String.raw`(?<=[{,(]\s*["']?|\b(?:id|task)["']?\s*:\s*["'])(?<key>${ID})(?=["']?\s*[:,]|["']\s*\})`,
  String.raw`(?<=['"\x60])(?<whole>${ID})(?=['"\x60])`,
  String.raw`(?:\\{0,4}\|[ *]*|(?<=['"\x60])[ *]*|(?:[$\\]\d|\$\{\w+\}|\\g<\d>) ?)(?<state>${STATES})(?:(?<ends>[ *]*(?:\\{0,4}\||\\?['"\x60\n]|$)| ?(?:[$\\]\d|\$\{|\\g<))|)`,
  `(?<was>${WAS})`,
].join('|'), 'gi');

// The ids whose row a text sets to done: the first state after the row is done, and the last file named before it, if any, is
// the board. A row a loop names by a variable stands for the ids that are keys of the same text.
function doneRows(text) {
  const done = new Set();
  const met = new Set();
  // The keys in the order met, and how many of them are done already: a row a loop names stands for those met so far, and
  // each is added once however many such rows are done.
  const keys = [];
  let added = 0;
  // The row at hand: its id, or else how many keys it stands for, and `name`, which tells it from another.
  let name = '';
  let loop = 0;
  let onBoard = true;
  let before;
  for (const { groups: { file, row, any, bare, key, whole, state, ends, was } } of text.replace(SOUGHT, sought).matchAll(STEPS)) {
    if (key && !met.has(key)) {
      met.add(key);
      keys.push(key);
    }
    const id = row ?? bare ?? key ?? whole;
    if (file) onBoard = BOARD.test(file);
    else if (any) {
      loop = keys.length;
      // No id holds a comma.
      name = loop > 1 ? `,${loop}` : keys[0] ?? '';
    } else if (id) [name, loop] = [id, 0];
    else if (was) [before, name, loop] = [name, '', 0];
    else {
      if (/^done$/i.test(state) && ends !== undefined && onBoard && name !== before) {
        if (!loop && name) done.add(name);
        for (; added < loop; added += 1) done.add(keys[added]);
      }
      [before, name, loop] = [undefined, '', 0];
    }
  }
  return done;
}

// A script of sed or perl as such a text: of each substitution the pattern is sought and the new side written; the rest, its
// addresses, only says which row.
// A delimiter is one ASCII mark, as sed takes it: with any symbol, each of thousands of them is searched to the end of the line.
const SUBSTITUTION = /(?<=^|[\s;{}/,!\d$])s([!-/:<-@[\]^`{-~])((?:\\.|(?!\1)[^\\\n])*)\1((?:\\.|(?!\1)[^\\\n])*)\1/g;
function substituted(script) {
  const address = (text) => sought(text).replace(/(^|\/)(\^?\\?\(?)(?=[A-Za-z])/g, '$1$2| ');
  let at = 0;
  const parts = [...script.matchAll(SUBSTITUTION)].flatMap((m) => {
    const before = script.slice(at, m.index);
    at = m.index + m[0].length;
    return [address(before).replaceAll('/', '\n'), address(m[2]), `'${m[3]}'`];
  });
  return parts.join('\n');
}

// The file a call of a script writes. The lengths are bounded, here and above, so that one pass over a text is quick; what
// bounds the reading as a whole is the budget.
const WRITE_CALLS = [
  /(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream)\s*\(((?:[^,()]|\([^()]{0,300}\))+)/g,
  /(?<![\w.])open\(([^,()]+),\s*(?:mode\s*=\s*)?\\?['"][wax+]/g,
  /(?:Path\(([^()]{0,300})\)|(?<![\w.])([A-Za-z_]\w*))\.write_text\(/g,
];
const targetsOf = (code) => [...new Set(WRITE_CALLS.flatMap((calls) => [...code.matchAll(calls)].map((call) => (call[1] ?? call[2] ?? '').trim())))].slice(0, 50);
// A script that makes a folder of its own writes a fixture there.
const FIXTURE = /mkdtemp|tempfile\./;
const NAME = /^[A-Za-z_$][\w$]*$/;

// Whether a script writes the board, as far as its text says: a target of its writes is the name itself, a variable set
// from it, or the parameter of a helper that is called with one. A target the text does not tell is not. The assignments and
// the calls of the text are read once for all targets.
function writesBoard(code, budget) {
  // The mark of a fixture and the three kinds of write: four passes.
  if (!budget.take(4 * code.length) || FIXTURE.test(code)) return false;
  const targets = targetsOf(code);
  if (targets.some((target) => BOARD.test(target))) return true;
  const names = targets.filter((target) => NAME.test(target));
  if (!names.length || !budget.take(code.length)) return false;
  const assigned = new Set();
  const given = new Set();
  for (const [, one, many, value] of code.matchAll(/(?:(?<![\w$.])([A-Za-z_$][\w$]*)|\[([^\][=]*)\])[ \t]*=(?![=>])[ \t]*([^;\r\n]*)/g)) {
    for (const each of (one ?? many).match(/[A-Za-z_$][\w$]*/g) ?? []) {
      assigned.add(each);
      if (BOARD.test(value)) given.add(each);
    }
  }
  // As a pattern writes a name.
  const escaped = (each) => each.replaceAll('$', '\\$');
  // Whether a helper is told the board in one of its calls, other than a call that only reads it.
  let told;
  return names.some((name) => {
    if (assigned.has(name)) return given.has(name);
    const parameter = new RegExp(`(?:function(?:\\s+[\\w$]+)?\\s*\\([^)]{0,300}|\\([^()]{0,300}|(?<![\\w$.]))(?<![\\w$.])${escaped(name)}(?![\\w$])(?:[^()]{0,300}\\)\\s*(?:=>|\\{)|\\s*=>)`);
    if (!budget.take(code.length) || !parameter.test(code)) return false;
    told ??= budget.take(code.length)
      && new RegExp(`(?<![\\w$.])(?!(?:read|exists|stat)\\w*\\()[A-Za-z_$][\\w$]*\\(\\s*(?:[^,()'"\`]{0,300}['"\`][^'"\`\\r\\n]{0,300}(?<![\\w.-])STATUS\\.md${[...given].map((each) => `|${escaped(each)}(?![\\w$])`).join('')})`).test(code);
    return told;
  });
}

const baseName = (word) => word.split(/[\\/]/).pop().toLowerCase();
// A script known by its name alone writes the board when the name says so: `show.mjs STATUS.md T1 done` may only print.
const SETS_ROWS = /^(?:(?:set|close|mark|update|edit)-?)?(?:board|rows?|status|task)(?:-(?:set|close|update|edit))?\.\w+$|^(?:set|close|mark)(?:-?(?:done|state|task))?\.\w+$/;
const WRITERS = new Set(['tee', 'set-content', 'add-content', 'out-file']);

// What each command of a shell call writes into the board, as the texts doneRows reads: { nth, of, texts }, nth being its place
// among the `of` commands of the call.
export function boardWrites(command, tool, budget = readingBudget()) {
  if (command.length > LONGEST || !budget.take(command.length) || !BOARD.test(command)) return [];
  // The parser, the variables that hold the board, and what the branches below read of the words: each part of the call once.
  if (!budget.take(3 * command.length)) return [];
  let commands;
  try {
    ({ commands } = parse(command, tool === 'PowerShell' ? 'powershell' : 'sh'));
  } catch {
    return [];
  }
  // The variables of the shell that hold the board, and the files the call itself wrote before it used them.
  const held = new Set([...command.matchAll(/(?<![\w$-])\$?([A-Za-z_]\w*)[ \t]*=[ \t]*["']?[^\s"';|&=]{0,300}(?: - [^"'\n;|&]{0,300})?STATUS\.md["']?(?=[\s;&]|$)/g)].map((m) => m[1]));
  const board = (word = '') => (BOARD.test(word) && /STATUS\.md$/.test(word)) || held.has(/^\$\{?(\w+)\}?$/.exec(word)?.[1]);
  const made = new Map();
  const found = [];
  // The last command that took what its pipe fed it: no later one walks past it, so each stage of a pipe is read once.
  let fed = -1;
  // A call may run one file on every line, so each script is read once: by its text and, when it takes arguments, by which
  // of them are the board. What is kept is the text with its arguments named, or null when it does not write the board.
  const scripts = new Map();
  const scriptWrite = (code, first, given) => {
    let script = scripts.get(code);
    if (!script) scripts.set(code, script = { asks: code.includes('argv'), by: new Map() });
    // An argument stands for itself where the text says which one it is, and for the board when no other file is given.
    const files = script.asks ? given.filter((word) => board(word) || /\.\w{1,5}$/.test(word)) : [];
    const only = files.length === 1 && board(files[0]);
    const key = script.asks ? `${first} ${only} ${given.map((word) => Number(board(word))).join('')}` : '';
    if (!script.by.has(key)) {
      // Two passes name the arguments; a budget too small for them fails the reading that follows too.
      const known = script.asks && budget.take(2 * code.length)
        ? code.replace(/(?:process|sys)\.argv\[(\d+)\]/g, (_, n) => (board(given[n - first]) ? "'STATUS.md'" : "'other'"))
          .replace(/(?:process|sys)\.argv(?:\.slice\(\d\)|\[\d[:]\])?/g, only ? "'STATUS.md'" : "'other'")
        : code;
      script.by.set(key, writesBoard(known, budget) ? known : null);
    }
    return script.by.get(key);
  };
  commands.forEach(({ name, argv, redirects, heredocs }, nth) => {
    if (!budget.take(0)) return;
    const into = redirects.filter(({ op }) => op.includes('>')).map(({ target }) => target);
    const args = argv.slice(1);
    const texts = [];
    if (into.some(board) || (WRITERS.has(name) && args.some(board))) {
      texts.push(args.join('\n'), ...heredocs);
      for (let i = nth - 1; i > fed && commands[i]?.op === '|'; i -= 1) texts.unshift(commands[i].argv.join('\n').replace(/(-[ic]?replace\n)(.*?),?\n/g, "$1'$2'\n"), ...commands[i].heredocs);
      fed = nth;
    } else if (['sed', 'perl'].includes(name) && args.some((word) => /^(?:--in-place|-[A-Za-z]*i)/.test(word)) && args.some(board)) {
      texts.push(...args.map(substituted));
    } else if (/^(?:node|python3?)$/.test(name)) {
      const at = args.findIndex((word) => !word.startsWith('-') || /^-(?:[epc]|-eval|-print)?$/.test(word));
      const inline = /^-./.test(args[at] ?? '');
      const given = args.slice(at + (inline ? 2 : 1));
      const code = inline ? args[at + 1] : at < 0 || args[at] === '-' ? heredocs[0] : made.get(baseName(args[at]));
      // Equal data once, however many arguments name it.
      const data = [...new Set(given.map((word) => made.get(baseName(word))))].filter((text) => text !== undefined);
      if (code !== undefined) {
        const known = scriptWrite(code, name === 'node' && !inline ? 2 : 1, given);
        if (known !== null) texts.push(known, ...data);
      } else if (at >= 0 && !inline && given.some(board) && SETS_ROWS.test(baseName(args[at]))) {
        // Of its arguments only an id and a state count, never a note that holds them.
        texts.push(given.filter((word) => new RegExp(`^(?:${ID}|(?:state=)?(?:${STATES}))$`, 'i').test(word)).map((word) => `'${word.replace(/^state=/i, '')}'`).join('\n'), ...data);
      }
    }
    if (heredocs.length && into.length) {
      const body = heredocs.join('\n');
      into.forEach((file) => made.set(baseName(file), body));
    }
    if (texts.length) found.push({ nth, texts, of: commands.length });
  });
  return found;
}

// The ids whose row a shell call writes to done, each with the place in the call of the last command that does, from 0 to 1.
export function rowsWritten({ command, tool }, budget = readingBudget()) {
  // Equal texts are read once, for the last command that writes them.
  const placed = new Map();
  for (const { nth, of, texts } of boardWrites(command, tool, budget)) for (const text of texts) placed.set(text, (nth + 1) / (of + 1));
  const rows = new Map();
  for (const [text, place] of placed) {
    // What is only sought, then the steps: two passes.
    if (!budget.take(2 * text.length)) break;
    for (const id of doneRows(text)) rows.set(id, Math.max(place, rows.get(id) ?? 0));
  }
  // A call read in part claims nothing.
  return budget.spent ? new Map() : rows;
}

// The runs that are plainly of this item: the command names its folder and no other, or names none and runs inside it. A board
// named by an absolute path outside the folder is a copy.
export function runsOnBoardOf(runs, item, names, budget = readingBudget()) {
  const inside = (cwd) => cwd !== undefined && [item.dir, item.real].some((folder) => isInside(cwd, folder, { real: false }));
  return runs.filter(({ command, cwd }) => {
    // A longer command is not read for a write at all.
    if (command.length > LONGEST || !budget.take(command.length) || !BOARD.test(command)) return false;
    // The blanks, the item names (a quick native search, counted as one) and the paths: three passes.
    if (!budget.take(3 * command.length)) return false;
    // A blank of a name may be escaped.
    const said = command.replaceAll('\\ ', ' ');
    const named = names.filter((name) => said.includes(name));
    if (named.length ? named.length > 1 || named[0] !== item.name : !inside(cwd)) return false;
    return ![...said.matchAll(/(?<![\w.$}/\\-])(?:[A-Za-z]:)?[\\/](?![\\/])[^\s"'`;|&<>()]{0,300}[\\/]STATUS\.md/g)].some(([file]) => !inside(file));
  });
}

// How far from the first close row of a delivery a board write may be, before it or after it. The close row and the board
// are not written at once: the session that records a close can be ahead of the one that marks the board, and a row dated
// by the clock of its cell holds a time before the write. A write further off belongs to something else: an earlier one to
// work before the delivery, a later one to a task that was closed already.
const NEAR_CLOSE = 10 * 60_000;

// The tasks among ids that this session plainly closed through the shell: id -> { place, line, minutes } of its last call that
// wrote the row, minutes being how long after the first close row. A task with no close row is not among them, nor one closed
// before the session, nor one that a copy of another session's call or edit wrote too, nor one whose write has no time.
// runs: { command, tool, at, pos, line, foreign }. reopened: when each task was seen open again, after which alone writes
// count. editedByOthers(id, from, until): whether a copied edit turned the row in that time. With the budget spent, the
// task at hand and those after it are not among them.
export function closedPlaces({ ids, ledger, reopened, runs, editedByOthers, start, late = NEAR_CLOSE, budget = readingBudget() }) {
  const closed = new Map();
  // Equal commands are read once.
  const read = new Map();
  const rowsOf = ({ command, tool }) => {
    const known = read.get(tool) ?? read.set(tool, new Map()).get(tool);
    return known.get(command) ?? known.set(command, rowsWritten({ command, tool }, budget)).get(command);
  };
  for (const id of ids) {
    const after = Object.hasOwn(reopened, id) ? Date.parse(reopened[id]) : -Infinity;
    const rows = closesOf(ledger, id, after === -Infinity ? undefined : after);
    const first = Math.min(...rows.filter((x) => x.kind === 'close' && x.task === id).map((x) => Date.parse(x.time)));
    if (!Number.isFinite(first) || olderClose(rows, id, start)) continue;
    const [from, until] = [Math.max(first - NEAR_CLOSE, after), first + late];
    const writes = runs.filter((run) => run.at >= from && run.at <= until && rowsOf(run).has(id));
    // A later write, or a second writer, may be among the calls left unread.
    if (budget.spent) break;
    if (!writes.length || writes.some((run) => run.foreign) || editedByOthers(id, from, until)) continue;
    const last = writes.at(-1);
    closed.set(id, { place: last.pos + rowsOf(last).get(id), line: last.line, minutes: Math.round((last.at - first) / 60_000) });
  }
  return closed;
}

// Text that is data for a command and not a command of its own: a PowerShell here-string and the body of a heredoc.
const HERE_STRING = /@(['"])\r?\n[\s\S]*?^\1@/gm;
const HEREDOC = /(?<!<)<<-?[ \t]*(['"]?)([A-Za-z_]\w*)\1([^\r\n]*)\r?\n[\s\S]*?^[ \t]*\2\r?$/gm;
const CONTINUED = /[\\`]\r?\n/g;
// A comment, a quoted string, an escaped quote, the `&` of a redirection with its arrow (it is no separator), a separator of
// commands, a blank or a word.
const PIECE = /(?<![^\s;|&])#[^\r\n]*|'[^']*'|"(?:\\"|[^"])*"|\\["']|[<>]&|&>|[|;&\r\n]|[ \t]+|(?:(?![<>]&)[^'"\\|;& \t\r\n])+|./g;
const NODE = /(?:^|[\\/(=])node(?:\.exe)?$/i;

const unquoted = (piece) => {
  if (/^'.*'$/s.test(piece)) return piece.slice(1, -1);
  if (/^".*"$/s.test(piece)) return piece.slice(1, -1).replaceAll('\\"', '"');
  return /^\\["']$/.test(piece) ? piece[1] : piece;
};

// The words of each simple command of a shell text. No shell is parsed: enough to tell what a script was run with.
function simpleCommands(text) {
  const commands = [[]];
  let word;
  const end = () => {
    if (word !== undefined) commands.at(-1).push(word);
    word = undefined;
  };
  for (const [piece] of text.replace(HERE_STRING, "''").replace(HEREDOC, '$3').replace(CONTINUED, ' ').matchAll(PIECE)) {
    if (/^[|;&\r\n]$/.test(piece)) {
      end();
      commands.push([]);
    } else if (/^[ \t]/.test(piece)) end();
    else if (word !== undefined || !piece.startsWith('#')) word = (word ?? '') + unquoted(piece);
  }
  end();
  return commands;
}

// Commands that only print their arguments, and commands that change the folder.
const PRINTS = new Set(['echo', 'printf', 'write-output', 'write-host']);
const MOVES = new Set(['cd', 'chdir', 'pushd', 'popd', 'sl', 'set-location']);
// The word that names a simple command: after `do`, `then`, `else` and the opening of a subshell or a block.
const commandName = (words) => {
  const word = words.map((w) => w.replace(/^[({]+/, '')).find((w) => w && !BEFORE_COMMAND.has(w));
  return (word ?? '').toLowerCase();
};

// The arguments the script got in each command of the text that runs it with node, and whether the folder was changed before
// that command. A session holds many commands and stops many times: a text without the name of the script is not split at all.
function argumentsOf(command, script) {
  if (!command.includes(script)) return [];
  let moved = false;
  return simpleCommands(command).flatMap((words) => {
    const name = commandName(words);
    moved ||= MOVES.has(name);
    const at = words.findIndex((w) => w.split(/[\\/]/).pop() === script);
    return !PRINTS.has(name) && at >= 0 && words.slice(0, at).some((w) => NODE.test(w)) ? [{ args: words.slice(at + 1), moved }] : [];
  });
}

// Git Bash writes a drive as `/c/`.
const localPath = (written) => (process.platform === 'win32' ? written.replace(/^\/([a-z])(?=\/)/i, (_, drive) => `${drive.toUpperCase()}:`) : written);
// The absolute path, with forward slashes, of a path written in a folder.
const fileAt = (cwd, written) => path.resolve(cwd, localPath(written)).replaceAll('\\', '/');
// Windows drives are read without letter case.
const caseless = (file) => (/^[a-z]:/i.test(file) ? file.toLowerCase() : file);
// A variable or a glob: the shell, not the text, says which file is meant.
const EXPANDED = /[$`*?[]|^~/;

// The plans the runs recorded an estimate of without the words of the owner. runs: [{ command, cwd }]. A plan is
// { written, cwd, file }, with no file when the text does not say which file it is: a variable, or a relative path after a
// change of folder.
export const unquotedPlans = (runs) => runs.flatMap(({ command, cwd }) => argumentsOf(command, 'metrics.mjs')
  .filter(({ args: [verb, plan, ...rest] }) => verb === 'estimate' && plan && !plan.startsWith('-') && rest.includes('--record') && !rest.includes('--quote'))
  .map(({ args: [, written], moved }) => {
    const unknown = EXPANDED.test(written) || (moved && !path.isAbsolute(localPath(written)));
    return { written, cwd, file: unknown ? undefined : fileAt(cwd, written) };
  }));

export const approvedByShell = (commands) => commands.some((c) => argumentsOf(c, 'approve-work.mjs').some(({ args: [verb] }) => verb === 'add'));

// The command that records an approval by hand, or undefined when the path of the tool cannot be part of one. A plan that
// cannot be part of it, or none, leaves its place to be filled in.
export function approvalCommand(tool, plan, wsl) {
  const script = tool.split(path.sep).join('/');
  if (shellWord(script) !== script) return undefined;
  const distro = wsl === undefined ? '' : ` --wsl '${wsl}'`;
  const named = plan !== undefined && shellWord(plan) === plan ? plan : '<path of the plan>';
  return `node '${script}' add --repo '<folder that takes the commits>'${distro} --plan '${named}' --quote '<the words of the owner>'`;
}

function approvalLine({ written, file }, tool) {
  // A text that names no file is shown as written, on one line.
  const name = file === undefined && !/\p{Cc}/u.test(written) ? written : shellWord(file ?? written);
  const command = approvalCommand(tool, file);
  const how = command ? `for a plan that commits to a repository run ${command}`
    : `no command is printed, first fix the name in ${shellWord(tool.split(path.sep).join('/'))}, which holds a character a shell reads`;
  const lacks = file === undefined ? 'could not be checked' : 'is not recorded';
  return `${MARK}${name}: approve-work: the approval of this plan ${lacks}; ${how}; a plan that commits to no repository needs none.`;
}

// One line for each plan that no entry of the list names, by a relative or an absolute path, and that was not said before.
export function approvalLines({ plans, entries, tool, said }) {
  const named = (p) => entries.some((e) => typeof e.plan === 'string' && caseless(fileAt(p.cwd, e.plan)) === caseless(p.file));
  const lines = new Map();
  for (const plan of plans.filter((p) => p.file === undefined || !named(p))) {
    const line = approvalLine(plan, tool);
    // Two spellings of a drive path are one plan, here and in what was said before.
    const fold = /^[a-z]:/i.test(plan.file ?? '') ? (text) => text.toLowerCase() : (text) => text;
    if (!lines.has(fold(line)) && !said.some((s) => fold(s) === fold(line))) lines.set(fold(line), line);
  }
  return [...lines.values()];
}

// A close row older than the session: the task was closed before it began.
export const olderClose = (ledger, id, start) => ledger.some((x) => x.kind === 'close' && x.task === id && Date.parse(x.time) < start);

// Records of the validator runs of a plan: the trace needs at least one, and a PASS verdict in the header of each. The output
// below the header may quote any verdict.
export const passed = (records) => records.length > 0 && records.every((r) => /^verdict: PASS\r?$/m.test(r.split(/^--- output\r?$/m)[0]));

// Documents are due when the task delivered a feature or a migration, or when it ended the last open row of the board.
export const docsDue = (states, ledger, id) => states.every((s) => s === 'done' || s === 'dropped')
  || ledger.some((x) => x.kind === 'task' && x.task === id && (x.type === 'product feature' || x.type === 'migration'));

// The lines of this module that hook texts hold, whatever the harness wrote before them on the line.
export const hookLines = (texts) => texts.flatMap((t) => t.split(/\r?\n/)).filter((l) => l.includes(MARK)).map((l) => l.slice(l.indexOf(MARK)));

const SKILLS = {
  'verification-before-completion': 'use the skill verification-before-completion before you call the work done.',
  'table-tasks': 'use the skill table-tasks to show the task table of the item.',
  docs: 'use the skill docs to write the technical and the business document of the topic.',
};

// The command is quoted as the metrics commands are: a name a shell acts on gets no command.
function validatorLine({ id, dir }, tool) {
  const [item, script] = [dir, tool].map((p) => p.split(path.sep).join('/'));
  const unsafe = [item, script, id].find((p) => shellWord(p) !== p);
  const what = unsafe
    ? `no command is printed, first fix the name in ${shellWord(unsafe)}, which holds a character a shell reads`
    : `its validator is not recorded as passed, so run node '${script}' '${item}' '${id}'`;
  return `${MARK}${shellWord(id)}: run-validator: ${what}`;
}

// tasks: [{ id, dir, validate, docs }]. used: the names of the skills the session called. said: the lines the session already
// holds, which are not repeated. One run-validator line per task; each skill once per session, with the tasks it is due for.
export function closeLines({ tasks, tool, used, said }) {
  const lines = tasks.filter((t) => t.validate).map((t) => validatorLine(t, tool)).filter((l) => !said.includes(l));
  for (const [skill, what] of Object.entries(SKILLS)) {
    const ids = [...new Set(tasks.filter((t) => skill !== 'docs' || t.docs).map((t) => shellWord(t.id)))];
    const told = said.some((l) => l.slice(MARK.length).split(': ')[1] === skill);
    if (ids.length && !used.has(skill) && !told) lines.push(`${MARK}${ids.join(', ')}: ${skill}: ${what}`);
  }
  return [...new Set(lines)];
}
