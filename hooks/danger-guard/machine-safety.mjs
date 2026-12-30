// Two kinds of test can take the whole machine down with them. A named pipe made inside Ubuntu is one: a read of it through
// the Windows share never returns and can hang the share. Empty busy loops handed to many child processes are the other:
// they starve every other process until it times out. These rules record a shell call that holds either in its own text.
// They only record (recordsFirst): nothing is stopped until someone has read the records and switched a rule on.
//
// A call is judged by what it runs, not by what it mentions: the commands the parser reads, plus the heredoc bodies that the
// same call runs (a script it writes and starts, or text fed to node). So a search for a word, or a note written to a file,
// records nothing.
// shortcut: a script saved by an earlier call is not in the text, and neither is one written by another tool or by a
// PowerShell here-string; read those when such a case shows up.
import { parse } from '../lib/shell-parse.mjs';

const MAX_TEXT = 200000;
const MAX_NESTED = 3; // scripts inside scripts
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'ash', 'source', '.']);
const NODES = new Set(['node', 'nodejs', 'bun']);
const WRAPPERS = new Set(['sudo', 'doas', 'timeout', 'nice', 'ionice', 'setsid', 'stdbuf', 'taskset', 'busybox']); // run the command named after their options
const SPAWNS = new Set(['spawn', 'spawnSync', 'fork', 'exec', 'execSync', 'execFile', 'execFileSync']);
// Comments, strings and parentheses of a JavaScript text. Each branch is unrolled or lazy to one fixed end, so it cannot backtrack badly.
const JS_TOKEN = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'[^'\\\n]*(?:\\[\s\S][^'\\\n]*)*'?|"[^"\\\n]*(?:\\[\s\S][^"\\\n]*)*"?|`[^`\\]*(?:\\[\s\S][^`\\]*)*`?|[()]/g;
const ENDLESS = /\b(?:Date|performance)\.now\(\)|\bnew Date\b|^\s*(?:true|1|!0)\s*$/; // a condition on the clock, or always true
// setPriority with a process id that is not the parent's own. One argument, 0 or process.pid lowers the parent, which does not
// help: a lowered parent takes seconds to start each child.
const LOWERS_CHILD = /\bsetPriority\s*\(\s*(?!process\.pid\b)[A-Za-z_$][\w$]*(?:\??\.[\w$]+|\[[\w$]*\])*\s*,/;

const program = (word) => word.split(/[\\/]/).pop().toLowerCase().replace(/\.exe$/, '');

// A wsl form the parser cannot read (`wsl -- ...`, `wsl bash -lc ...`, `-u root`) goes through a Linux shell: what follows the
// options of wsl is the command. It is marked `linux`, because the parser read neither its -c text nor its heredocs.
function linux(command) {
  if (command.name !== 'wsl' || !command.unreadable) return command;
  const { argv } = command;
  let i = 1;
  while (i < argv.length && (argv[i].startsWith('-') || argv[i] === '~')) {
    const option = argv[i++];
    if (option === '--' || option === '-e' || option === '--exec') break;
    if (/^(?:-d|-u|--distribution|--user|--cd|--shell-type)$/.test(option)) i++;
  }
  const words = argv.slice(i);
  return words.length ? { ...command, argv: words, name: program(words[0]), linux: true } : command;
}

// What a command starts: { lang, file } a script file, { lang, stdin } a script read from standard input, { lang, code } code
// given on the command line; null when it starts no script.
function starts({ name, argv }) {
  const lang = SHELLS.has(name) ? 'sh' : NODES.has(name) ? 'js' : null;
  if (!lang) return /[\\/]/.test(argv[0]) ? { lang: /\.[cm]?js$/i.test(argv[0]) ? 'js' : 'sh', file: argv[0] } : null;
  for (let i = 1; i < argv.length; i++) {
    const word = argv[i];
    if (word === '-') break;
    if (!word.startsWith('-')) return { lang, file: word };
    if (lang === 'js') {
      if (/^--(?:eval|print)=/.test(word)) return { lang, code: word.slice(word.indexOf('=') + 1) };
      if (/^(?:-e|-p|-pe|--eval|--print)$/.test(word)) return { lang, code: argv[i + 1] ?? '' };
      if (word === '-c' || word === '--check') return null; // checks the syntax only
      if (/^(?:-r|--require|--import|--loader)$/.test(word)) i++;
    } else if (/^-[a-z]*[cn]/.test(word)) return null; // -c gives the script as a word, -n checks the syntax only
    else if (word === '-o') i++;
    else if (word === '-s') break;
  }
  return { lang, stdin: true };
}

// The files a command writes its heredoc to.
const writes = ({ name, argv, redirects }) => {
  if (name === 'tee') return argv.slice(1).filter((word) => !word.startsWith('-'));
  return name === 'cat' ? redirects.filter((r) => r.op.includes('>')).map((r) => r.target) : [];
};

function runBodies(bodies, lang, level, found) {
  if (lang === 'js') found.js.push(...bodies);
  else for (const body of bodies) collect(body, 'sh', level + 1, found);
}

// Adds to `found` every command that the text runs, and every piece of JavaScript it hands to node.
function collect(text, shell, level, found) {
  if (level > MAX_NESTED) return;
  const read = parse(text, shell).commands;
  // behind `wsl --exec` the redirects of the line stay with the wsl command, listed right before the program it starts
  const commands = read.map((c, k) => (c.wsl && read[k - 1]?.name === 'wsl' ? { ...c, redirects: read[k - 1].redirects } : linux(c)));
  const started = commands.map(starts);
  const runs = new Map(); // base name of a script file that the text starts -> the language it is read as
  for (const [k, command] of commands.entries()) {
    const file = started[k]?.file ?? (started[k]?.stdin ? command.redirects.find((r) => r.op === '<')?.target : undefined);
    if (file !== undefined) runs.set(program(file), started[k].lang);
  }
  for (const [k, command] of commands.entries()) {
    found.commands.push(command);
    const start = started[k];
    if (start?.code !== undefined) found.js.push(start.code);
    // the parser walks the heredoc of a shell it can read; that of node, or of a shell behind wsl, is read here
    if (start?.stdin && (start.lang === 'js' || command.linux)) {
      runBodies([...command.heredocs, ...command.redirects.filter((r) => r.op === '<<<').map((r) => r.target)], start.lang, level, found);
    }
    if (command.linux) {
      const script = SHELLS.has(command.name) ? command.argv.findIndex((word) => /^-[a-z]*c$/.test(word)) : -1;
      if (script > 0) collect(command.argv[script + 1] ?? '', 'sh', level + 1, found);
      else if (command.argv.length === 1 && /\s/.test(command.argv[0])) collect(command.argv[0], 'sh', level + 1, found); // the whole line in one word
    }
    if (!command.heredocs.length) continue;
    if (command.name === 'cat' && command.op === '|') {
      // behind `wsl --exec` the next command is wsl, and the one after it the program that reads the pipe
      const reader = started[commands[k + 1]?.name === 'wsl' ? k + 2 : k + 1];
      if (reader?.stdin) runBodies(command.heredocs, reader.lang, level, found);
    }
    const lang = writes(command).map((file) => runs.get(program(file))).find(Boolean);
    if (lang) runBodies(command.heredocs, lang, level, found);
  }
}

const run = (text, shell) => {
  const found = { commands: [], js: [] };
  collect(text, shell, 0, found);
  return found;
};

function makesPipe({ name, argv }) {
  let words = argv;
  if (WRAPPERS.has(name)) {
    const i = argv.findIndex((word, at) => at > 0 && /^mk(?:fifo|nod)$/.test(program(word)));
    // only options, their values and durations may stand before it, so `sudo grep mkfifo` is still a search
    if (i < 0 || !argv.slice(1, i).every((word, at) => word.startsWith('-') || /^\d+(?:\.\d+)?[smhd]?$/.test(word) || /^-[a-z]$/.test(argv[at]))) return false;
    words = argv.slice(i);
  }
  const operands = words.slice(1).filter((word) => !word.startsWith('-'));
  const made = program(words[0]);
  return made === 'mkfifo' ? operands.length > 0 : made === 'mknod' && operands.indexOf('p') > 0;
}

// The index of the `)` that closes a `while (` whose condition starts at `from`; -1 when it is not near.
function closing(code, from) {
  for (let i = from, depth = 0; i < from + 200 && i < code.length; i++) {
    if (code[i] === '(') depth++;
    else if (code[i] === ')' && depth-- === 0) return i;
  }
  return -1;
}

// Does the code hold a `while` on the clock or on true with nothing in its body?
function emptyLoop(code) {
  for (const match of code.matchAll(/\bwhile\s*\(/g)) {
    const from = match.index + match[0].length;
    const close = closing(code, from);
    if (close < 0 || !ENDLESS.test(code.slice(from, close)) || !/^\s*(?:;|\{\s*\})/.test(code.slice(close + 1, close + 40))) continue;
    // `do { work } while (...);` ends the same way, and its loop does work
    const before = code.slice(Math.max(0, match.index - 40), match.index).trimEnd();
    if (!before.endsWith('}') || /\bdo\s*\{\s*\}$/.test(before)) return true;
  }
  return false;
}

// Does the text hand such a loop to a child process with -e or --eval, among the arguments of a call that starts one? Code in
// the same process, or in a worker thread, is not handed over this way.
function handsLoop(js) {
  const open = []; // for each `(` the scan is inside: does it open the arguments of a call that starts a process
  let inside = 0;
  let flagEnd = -1; // where a literal that is just -e or --eval ends
  for (const { 0: token, index } of js.matchAll(JS_TOKEN)) {
    if (token === '(') {
      const call = SPAWNS.has(/[A-Za-z_$][\w$]*(?=\s*$)/.exec(js.slice(Math.max(0, index - 40), index))?.[0]);
      open.push(call);
      if (call) inside++;
    } else if (token === ')') {
      if (open.pop()) inside--;
    } else if (inside && !token.startsWith('/')) {
      const value = token.slice(1, token.length > 1 && token.endsWith(token[0]) ? -1 : undefined);
      if (flagEnd >= 0 && /^\s*,\s*$/.test(js.slice(flagEnd, index)) && emptyLoop(value)) return true;
      // or the flag and the code in one string, as a command line
      const line = /(?:^|\s)(?:-e|--eval)(?=[\s=])/.exec(value);
      if (line && emptyLoop(value.slice(line.index))) return true;
      flagEnd = value === '-e' || value === '--eval' ? index + token.length : -1;
    }
  }
  return false;
}

// Each test of the text comes first as a cheap look for its words, so an ordinary call is never parsed.
const namedPipeInUbuntu = (text, shell) => /mk(?:fifo|nod)/.test(text) && /\bwsl\b/i.test(text) && run(text, shell).commands.some(makesPipe);
const loopsForChildren = (text, shell) => /while/.test(text) && /-e\b|--eval/.test(text) && !LOWERS_CHILD.test(text) && run(text, shell).js.some(handsLoop);

// reason and recover are fixed text: a log or an answer never carries a part of the command.
const rule = (name, found, reason, recover) => ({
  name,
  recordsFirst: true,
  check: (ctx) => {
    try {
      const { tool_name: tool, tool_input: input } = ctx.input;
      if ((tool !== 'Bash' && tool !== 'PowerShell') || typeof input?.command !== 'string') return undefined;
      return found(input.command.slice(0, MAX_TEXT), tool === 'PowerShell' ? 'powershell' : 'sh') ? { verdict: 'deny', reason, recover } : undefined;
    } catch {
      return undefined; // a throwing rule blocks the call, and one that only records must not
    }
  },
});

export const machineRules = [
  rule('wsl-pipe', namedPipeInUbuntu,
    'This call makes a named pipe inside Ubuntu. A read of it through the Windows share never returns and can hang the share.',
    'test the case without a real named pipe, or ask the orchestrator.'),
  rule('busy-children', loopsForChildren,
    'This call hands an empty busy loop to child processes. Enough of them starve the processor, and other processes time out.',
    'start the children from a parent at normal priority, lower each child right after its start with os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW), and have each one end within 60 s.'),
];
