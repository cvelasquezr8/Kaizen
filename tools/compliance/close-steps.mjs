// The steps a task closed by a session still lacks, and the approval a plan of the session lacks, as the lines the close hook
// prints. Pure: data in, answers out; the hook reads the transcript, the board, the ledger, the records and the list of
// approvals.
import path from 'node:path';
import { isInside } from '../../hooks/lib/path-policy.mjs';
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
