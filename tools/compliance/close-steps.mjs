// The steps a task closed by a session still lacks, and the approval a plan of the session lacks, as the lines the close hook
// prints. Pure: data in, answers out; the hook reads the transcript, the board, the ledger, the records and the list of
// approvals.
import path from 'node:path';
import { isInside } from '../../hooks/lib/path-policy.mjs';
import { shellWord } from './compliance.mjs';

const MARK = 'close steps: ';
// How many characters may stand between a task id and the word `done` in a command that closes the task.
const REACH = 160;
// The word alone, or written against a group of a pattern, as the `done` of `$1done$2`.
const DONE = /(?:(?<![A-Za-z0-9_])|(?<=[$\\]\d))done(?![A-Za-z0-9_])/gi;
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

// A heredoc or a git message that only mentions the board is not read: what goes into a note, into a commit or into a test.
const INTO_NOTE = /(?:>>?|(?<![\w.-])tee(?:[ \t]+-a)?)[ \t]*["']?(?![^\s"'<>|;&]*STATUS\.md)[^\s"'<>|;&]*\.(?:md|txt|test\.mjs)(?![\w.])/i;
const COMMITS = /(?<![\w.-])git(?:\.exe)?(?:[ \t]+-[Cc][ \t]+(?:"[^"]*"|'[^']*'|\S+))*[ \t]+(?:commit|tag|notes)(?![\w-])/;
const MESSAGE = /(?<=\s)(-[A-Za-z]*m|--message)(?:[ \t]*|=)(?:"(?:\\[\s\S]|[^"\\])*"|'[^']*')/g;

function mentionless(command) {
  const text = command.replace(HEREDOC, (whole, quote, word, rest, at, all) => {
    const own = `${all.slice(all.lastIndexOf('\n', at) + 1, at)}${rest}`;
    return INTO_NOTE.test(own) || COMMITS.test(own) ? rest : whole;
  });
  return COMMITS.test(text) ? text.replace(MESSAGE, '$1 q') : text;
}

// Done written as the value of a state, not as a word of a sentence: a table cell, a whole quoted string, the new side of a
// substitution or the text against a group of a pattern. A value that is only compared with is not written.
const STATE = /(?:\|[ \t]*\**|\\?['"`][ \t]*\**|[$\\]\d|\$\{\d\}|[/#]|(?<![^\r\n])[ \t]*)done(?=\**(?:[ \t]*\\?[|'"`]|\$\d|[/#]|[ \t]*(?![^\r\n])))/gi;
const COMPARED = /(?:[!=]==?|\.(?:includes|startsWith|endsWith|indexOf|test|match)\()[ \t]*\\?['"`][ \t|]*$/;
// A regex that only tests or finds a row holds the value it looks for, not one it writes.
const REGEX = String.raw`/(?:\\.|\[(?:\\.|[^\]\\\r\n])*\]|[^/\\\[\r\n])+/[a-z]*`;
const LOOKS_UP = new RegExp(`${REGEX}(?=\\.(?:test|exec)\\()|(?<=\\.(?:match|matchAll|search)\\()${REGEX}`, 'g');
const writesState = (text) => {
  const code = text.replace(LOOKS_UP, 'x');
  return [...code.matchAll(STATE)].some((m) => !COMPARED.test(code.slice(0, m.index + m[0].length - 'done'.length)));
};

// The file a call of a script writes: the first argument, or the second of a rename or a copy.
const WRITE_CALLS = [
  /(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|WriteAllText|WriteAllLines|AppendAllText)\s*\(\s*((?:[^,()]|\([^()]*\))+)/g,
  /(?:rename|renameSync|copyFile|copyFileSync|os\.replace|shutil\.move)\s*\(\s*(?:[^,()]|\([^()]*\))+,\s*((?:[^,()]|\([^()]*\))+)/g,
  /(?<![\w.])open\(\s*([^,()]+),\s*(?:mode\s*=\s*)?\\?['"][wax+]/g,
  /(?:Path\(([^()]*)\)|(?<![\w.])([A-Za-z_]\w*))\.write_text\(/g,
];
const RUNS_CODE = /(?<![\w.-])(?:node|python3?|pwsh|powershell)(?:\.exe)?(?![\w-])|\[(?:System\.)?IO\.File\]/i;
// A script that makes a folder of its own writes a fixture there.
const FIXTURE = /mkdtemp|tempfile\./;
// What a script is given from outside: the call names the board, so that is where it comes from.
const GIVEN = /\bargv\b|process\.env|os\.environ/;
const NAME = /^\s*([A-Za-z_$][\w$]*)\s*$/;

// Whether the target of a write is the board, as far as the text says: the name itself, an argument of the script, a variable
// set from one of those, or the parameter of a helper that is called with one. A target the text does not tell is not.
function boardTarget(target, code) {
  if (BOARD.test(target) || GIVEN.test(target)) return true;
  const name = NAME.exec(target)?.[1];
  if (!name) return false;
  // Every value each name is given: one that is the board is enough.
  const assigned = new Set();
  const given = new Set();
  for (const [, one, many, value] of code.matchAll(/(?:(?<![\w$.])([A-Za-z_$][\w$]*)|\[([^\][=]*)\])[ \t]*=(?![=>])[ \t]*([^;\r\n]*)/g)) {
    for (const each of (one ?? many).match(/[A-Za-z_$][\w$]*/g) ?? []) {
      assigned.add(each);
      if (BOARD.test(value) || GIVEN.test(value)) given.add(each);
    }
  }
  if (assigned.has(name)) return given.has(name);
  // As a pattern writes a name.
  const escaped = (each) => each.replaceAll('$', '\\$');
  const boards = [...given].map(escaped);
  const parameter = new RegExp(`(?:function\\s*[\\w$]*\\s*\\([^)]*|\\([^()]*|(?<![\\w$.]))(?<![\\w$.])${escaped(name)}(?![\\w$])(?:[^()]*\\)\\s*(?:=>|\\{)|\\s*=>)`);
  // The helper is told the board in one of its calls, other than a call that only reads it.
  const told = new RegExp(`(?<![\\w$.])(?!(?:read|exists|stat)\\w*\\()[A-Za-z_$][\\w$]*\\(\\s*(?:['"\`][^'"\`\\r\\n]*(?<![\\w.-])STATUS\\.md${boards.map((each) => `|${each}(?![\\w$])`).join('')})`);
  return parameter.test(code) && told.test(code);
}

const scriptWrites = (code) => RUNS_CODE.test(code) && !FIXTURE.test(code) && writesState(code)
  && WRITE_CALLS.some((calls) => [...code.matchAll(calls)].some((call) => boardTarget(call[1] ?? call[2] ?? '', code)));

const INTERPRETER = /(?:^|[\\/(=])(?:node|python3?)(?:\.exe)?$/i;
// Flags after which no script file is run, or one that does not write a board.
const NO_SCRIPT = new Set(['-e', '-p', '--eval', '--print', '-c', '-m', '--test', '--check', '-']);
// The tools of the ledger and of the validators take ids and states, and write no board.
const NOT_BOARD_TOOLS = new Set(['metrics.mjs', 'run-validator.mjs', 'approve-work.mjs', 'memory-fallback.mjs']);
const STATE_WORD = /^(?:[\w-]+[=:])?done$/i;
const WRITERS = new Set(['tee', 'set-content', 'add-content', 'out-file']);
const MOVERS = new Set(['cp', 'mv', 'copy-item', 'move-item']);
const baseName = (word) => word.replace(/^[({]+/, '').split(/[\\/]/).pop().toLowerCase().replace(/\.exe$/, '');

// The variables the text gives the board to, so that `"$B"` names it.
function boardNames(commands) {
  const names = new Set();
  for (const words of commands) {
    words.forEach((word, i) => {
      const [, name, value] = /^\$?([A-Za-z_]\w*)=(.*)$/s.exec(word) ?? (words[i + 1] === '=' ? [null, word.replace(/^\$/, ''), words[i + 2] ?? ''] : []);
      if (name && BOARD.test(value)) names.add(name);
    });
  }
  return (word) => BOARD.test(word ?? '') || names.has(/^\$\{?(\w+)\}?$/.exec(word ?? '')?.[1]);
}

// Whether the script a simple command runs may set a row to done: the state is one of its arguments, or stands in the data
// the same call writes for it, in a heredoc into a file the script is given or into the script run itself.
function runsBoardScript(words, heredocs) {
  const at = words.findIndex((word) => INTERPRETER.test(word));
  if (at < 0) return false;
  const script = words.findIndex((word, i) => i > at && (NO_SCRIPT.has(word) || !word.startsWith('-')));
  if (script < 0 || NO_SCRIPT.has(words[script]) || NOT_BOARD_TOOLS.has(baseName(words[script]))) return false;
  const args = words.slice(script + 1);
  const given = new Set(args.map(baseName));
  return args.some((word) => STATE_WORD.test(word) || writesState(word))
    || heredocs.some(({ into, body }) => given.has(into) && writesState(body));
}

// The sign of a real write of the board: a redirection or a writing command aimed at it, an edit in place, a script that
// writes it, or a script run with the state. A shell given a command line is read as that line.
export function writesBoard(command) {
  const commands = simpleCommands(command);
  const board = boardNames(commands);
  // Each heredoc with the name of the file its opening line writes, and its body.
  const heredocs = [...command.matchAll(HEREDOC)].map((m) => {
    const opening = `${command.slice(command.lastIndexOf('\n', m.index) + 1, m.index)}${m[3]}`;
    return { into: baseName(/>>?[ \t]*["']?([^\s"'<>|;&]+)/.exec(opening)?.[1] ?? ''), body: m[0].slice(m[0].indexOf('\n') + 1) };
  });
  const writes = commands.some((words) => {
    const redirected = words.some((word, i) => {
      const target = /^(?:\d|&)?>>?\|?(.*)$/s.exec(word)?.[1];
      return target !== undefined && board(target || words[i + 1]);
    });
    if (redirected) return true;
    if (PRINTS.has(commandName(words))) return false;
    return words.some((word, i) => {
      const [program, rest] = [baseName(word), words.slice(i + 1)];
      if (/^-[A-Za-z]*c$|^-command$/i.test(word) && / /.test(rest[0] ?? '')) return writesBoard(rest[0]);
      if (WRITERS.has(program)) return rest.some(board);
      if (MOVERS.has(program)) return board(rest.filter((w) => !w.startsWith('-') && !/^\d?>/.test(w)).at(-1));
      return (program === 'sed' || program === 'perl') && rest.some((w) => /^(?:--in-place|-[A-Za-z]*i)/.test(w))
        && rest.some(board) && rest.some(writesState);
    }) || runsBoardScript(words, heredocs);
  });
  return writes || scriptWrites(command.replaceAll('\\"', '"'));
}

// Whether one of the commands shows that it writes the row of the task to done. word: the task id as a whole word.
export function closedByShell(commands, word) {
  const ids = new RegExp(word.source, 'g');
  return commands.some((written) => {
    // Both names before any parsing: a session holds thousands of commands.
    if (!BOARD.test(written) || !word.test(written)) return false;
    const command = mentionless(written);
    if (!BOARD.test(command) || readsOnly(command)) return false;
    const keywords = loopEnds(command);
    const dones = [...command.matchAll(DONE)].filter((done) => !keywords.has(done.index));
    const apart = (id, done) => Math.max(done.index - id.index - id[0].length, id.index - done.index - done[0].length);
    return [...command.matchAll(ids)].some((id) => dones.some((done) => apart(id, done) <= REACH)) && writesBoard(command);
  });
}

// The commands that speak of this item. A command that names item folders speaks of those; one that names none is read from
// its working folder when that is inside the folder of an item.
// runs: [{ command, cwd }], command being the text of the call. item and items: the judged item and every item folder under
// the items root, { name, dir, real }. names: their names.
export const commandsOfItem = (runs, item, items, names) => runsOfItem(runs, item, items, names).map((run) => run.command);

// The same runs, each as it came.
export function runsOfItem(runs, item, items, names) {
  // The paths are compared as written: a session holds thousands of calls, and the items may stand on a slow share.
  const holds = (i, cwd) => [i.dir, i.real].some((folder) => isInside(cwd, folder, { real: false }));
  return runs.filter(({ command, cwd }) => {
    if (command.includes(item.name)) return true;
    if (names.some((name) => command.includes(name))) return false;
    const inside = cwd === undefined ? [] : items.filter((i) => holds(i, cwd));
    return !inside.length || inside.some((i) => i.real === item.real);
  });
}

// Whether the session set the row of the task to done: an edit turned it (turned: those ids) or a command may have.
export const wroteDone = ({ id, word, turned, commands }) => turned.has(id) || closedByShell(commands, word);

// How far from the first close row of a delivery a board write may be, before it or after it. The close row and the board
// are not written at once: the session that records a close can be ahead of the one that marks the board, and a row dated
// by the clock of its cell holds a time before the write. A write further off belongs to something else: an earlier one to
// work before the delivery, a later one to a task that was closed already.
const NEAR_CLOSE = 10 * 60_000;
const closeTimes = (ledger, id) => ledger.filter((x) => x.kind === 'close' && x.task === id).map((x) => Date.parse(x.time));

// The session that closed the task: it set the row to done in time, no close row is older than it and, as far as it can see,
// no other session wrote the row too. commands: the texts, or runs { command, at, foreign }, foreign being a copy of the
// write of another session. turned: the ids its edits turned, or a function that gives them, of the last moment a write
// counts, of foreign and of the first moment one counts. With no close row every moment counts.
export function closedBySession({ id, word, ledger, start, turned, commands, late = NEAR_CLOSE }) {
  if (olderClose(ledger, id, start)) return false;
  const closes = closeTimes(ledger, id);
  const first = Math.min(...closes);
  const [from, until] = closes.length ? [first - NEAR_CLOSE, first + late] : [-Infinity, Infinity];
  const runs = commands.map((run) => (typeof run === 'string' ? { command: run } : run)).filter((run) => !(run.at < from || run.at > until));
  const turnedBy = typeof turned === 'function' ? turned : (_, foreign) => (foreign ? new Set() : turned);
  const wrote = (foreign) => wroteDone({ id, word, turned: turnedBy(until, foreign, from), commands: runs.filter((run) => Boolean(run.foreign) === foreign).map((run) => run.command) });
  return !wrote(true) && wrote(false);
}

// The ledger as closedBySession reads it for a task seen open again at `after`: without the close rows before that, and with
// the first baseline row since that no longer holds it open as the close row of the new delivery.
function closesOf(ledger, id, after) {
  if (after === undefined) return ledger;
  const seen = ledger.find((x) => x.kind === 'baseline' && Date.parse(x.time) > after && !Object.hasOwn(x.open ?? {}, id));
  const rows = ledger.filter((x) => !(x.kind === 'close' && Date.parse(x.time) < after));
  return seen ? [...rows, { kind: 'close', task: id, time: seen.time }] : rows;
}

// The ids among these that this session itself closed, each with the place in the transcript of its last shell call that
// closed it (0 with none: an edit did). A task with no close row has no place: nothing tells which write closed it, so the
// rules of a close made through the shell claim nothing for it. reopened: when each task was seen open again, after which
// alone its writes count. runs: the shell runs of the item, { command, at, pos, foreign }; turnedBy(until, foreign, from,
// after): what the edits turned. A failed shell call still counts: a compound command can write the board and fail after it.
export function closedPlaces({ ids, ledger, reopened, runs, turnedBy, start, wordOf, late }) {
  const closed = new Map();
  for (const id of ids) {
    const after = Object.hasOwn(reopened, id) ? Date.parse(reopened[id]) : undefined;
    const since = after === undefined ? runs : runs.filter((run) => run.at > after);
    const mine = { id, word: wordOf(id), ledger: closesOf(ledger, id, after), start, late };
    if (!closedBySession({ ...mine, turned: (until, foreign, from) => turnedBy(until, foreign, from, after), commands: since })) continue;
    const last = since.findLast((run) => !run.foreign && closedBySession({ ...mine, turned: new Set(), commands: [run] }));
    closed.set(id, closeTimes(mine.ledger, id).length ? last?.pos ?? 0 : undefined);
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
