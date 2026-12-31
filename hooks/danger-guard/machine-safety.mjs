// Two kinds of test can take the whole machine down with them. A named pipe made inside Ubuntu is one: a read of it through
// the Windows share never returns and can hang the share. Empty busy loops handed to many child processes are the other:
// they starve every other process until it times out. These rules record a shell call that holds either in its own text.
// They only record (recordsFirst): nothing is stopped until someone has read the records and switched a rule on.
//
// A call is judged by what it runs, not by what it mentions: the commands the parser reads, each taken down to the program it
// really starts, plus the text the same call runs (a script it writes and starts, or text fed to a shell or to node). So a
// search for a word, or a note written to a file, records nothing. The work is capped: a call with more texts, or with a longer
// chain of scripts that write and run one another, than the limits below is read only up to there.
// shortcut: these are not read; read one when such a case shows up:
// - a script saved by an earlier call or by another tool, copied or renamed before it runs, written with a .NET call or into a
//   path that only a variable holds, or written from a quoted PowerShell string that is no here-string
// - text that passes through a filter or a command substitution, PowerShell text held in a variable, and a `pwsh -File` script
// - loop code held in a variable, a loop written as `for (;;)`, and mkfifo run by a node script
// - a wrapper other than the ones listed below, such as `env` or `nohup` behind one of them
// - what a group in round brackets sends to a pipe or a file: the parser gives no word for the bracket
// - whose process id setPriority gets: any but the parent's own clears the loop rule
// A 200,000 character script inside three nested shells takes seconds, as each level reads it again; real calls read far less, and the guard allows 15 s.
import { parse } from '../lib/shell-parse.mjs';

const MAX_TEXT = 200000;
const MAX_NESTED = 3; // scripts inside scripts
// A rule that only records must never hold a call up, and each text costs a parse of its own: a long chain of written scripts, or
// many scripts inside one another, takes seconds. No real call reads more than 8 texts or takes more than 3 turns of the walk.
const MAX_TEXTS = 16; // the texts read, the call itself among them; also the groups joined and what one command passes on
const MAX_TURNS = 4; // the turns of the walk over the written scripts that are run
const MAX_BRACES = 5000; // the braces that get a mark, since each mark is one more command to parse
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'ash', 'source', '.']);
const NODES = new Set(['node', 'nodejs', 'bun']);
const PRINTERS = new Set(['echo', 'printf', 'write-output']); // send their words on
const WRITERS = new Set(['tee', 'tee-object', 'set-content', 'add-content', 'out-file', 'sc', 'ac']); // write to the files they name

// An option whose value is the next word: a long name, or a group of letters whose first letter with a value ends it
// (`-nu root`; in `-uroot` the value is the rest of the word).
const valueNext = (letters, names) => new RegExp(`^-(?:[^-${letters}]*[${letters}]|-(?:${names}))$`);
// Commands that run the command named after their options: which options take the next word, and how many words of their own
// stand before that command.
const WRAPPERS = new Map(Object.entries({
  sudo: { takes: valueNext('CDRTUghprtu', 'chdir|chroot|close-from|command-timeout|group|host|other-user|prompt|role|type|user') },
  doas: { takes: valueNext('Cau', '') },
  timeout: { takes: valueNext('ks', 'kill-after|signal'), own: 1 }, // the duration
  nice: { takes: valueNext('n', 'adjustment') },
  ionice: { takes: valueNext('Pcnpu', 'class|classdata|pgid|pid|uid') },
  setsid: {},
  stdbuf: { takes: valueNext('eio', 'error|input|output') },
  taskset: { own: 1 }, // the mask or the list of processors
  busybox: {},
  xargs: { takes: valueNext('EILPadns', 'arg-file|delimiter|max-args|max-chars|max-procs') },
}));
const WSL = { takes: valueNext('du', 'cd|distribution|shell-type|user'), last: /^(?:--|-e|--exec)$/ }; // options before its command
const MODE = valueNext('m', 'mode'); // of mkfifo and mknod

const SPAWNS = new Set(['spawn', 'spawnSync', 'fork', 'exec', 'execSync', 'execFile', 'execFileSync']);
// Comments, regular expressions, strings, brackets and commas of a JavaScript text. A `/` opens a regular expression where a value
// may stand (at the start, after an operator or `return`), else it divides, as `/ ` at a line start does: `/[/*]/` is no comment
// and `/'/` no string. Each branch is unrolled or lazy to one fixed end, so it cannot backtrack badly.
const JS_TOKEN = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|\/(?<=(?:^|[(,=:[!&|?{;>]|\breturn)[ \t]*\/|\n[ \t]*\/(?![ \t]))(?:[^\\/[\n]|\\.|\[(?:[^\]\\\n]|\\.)*\]?)+\/?|'[^'\\\n]*(?:\\[\s\S][^'\\\n]*)*'?|"[^"\\\n]*(?:\\[\s\S][^"\\\n]*)*"?|`[^`\\]*(?:\\[\s\S][^`\\]*)*`?|[()[\]{},]/g;
const FILLER = '\ufffd'; // stands for what a text holds beside its strings
// a condition on a clock, or always true
const ENDLESS = /\b(?:Date|performance)\s*\.\s*now\s*\(\s*\)|\bprocess\.hrtime\b|\bnew Date\b|^\s*(?:true|1|!0)\s*$/;
// setPriority on a process id that is not the parent's own, or on the start of a child. One argument, 0 or process.pid lowers
// the parent, which does not help: a lowered parent takes seconds to start each child.
const LOWERS_CHILD = /\bsetPriority\s*\(\s*(?!process\.pid\b)(?:(?:[\w$]+\.)?(?:spawn|fork|exec|execFile)\s*\(|[A-Za-z_$][\w$]*(?:\??\.[\w$]+|\[[^\]\n]{0,80}\]|\([^()\n]{0,80}\))*\s*,)/;
// A PowerShell here-string (an open one runs to the end, so a long run of them stays cheap) and the `$name =` before a command.
const PS_HERE = /@(['"])[ \t]*\r?\n([\s\S]*?)(?:\r?\n\1@|$)/g;
const PS_ASSIGN = /(^|[;\n{(|&])([ \t]*)\$[\w:]+[ \t]*=[ \t]*(?=[\w.\\/&])/g;
const NOTHING = { texts: [], files: [] }; // an empty pipe or standard input
// A group in braces sends on all that its commands print, but the parser drops the closing brace with the redirect or the pipe
// behind it. So each brace that stands where a command does gets a command of our own behind it, which marks the group.
const BRACE = /([{}])(?<=(?:(?:^|[;\n&|()]|\b(?:then|do|else|done|fi|esac))[ \t]*|[{}][ \t]+)[{}])(?=[\s;&|<>)]|$)(?! \ufffd)/g;
const OPENED = '\ufffdopen';
const CLOSED = '\ufffdclose';
const mark = (brace) => (brace === '{' ? `{ ${OPENED};` : `} ${CLOSED}`);
const marked = (text, found) => text.replace(BRACE, (brace) => (found.braces++ < MAX_BRACES ? mark(brace) : brace));
const unmarked = (js) => js.replace(/ \ufffd(?:open;|close)/g, ''); // a script for node gets its own text back

const program = (word) => word.split(/[\\/]/).pop().toLowerCase().replace(/\.exe$/, '');
const capped = ({ texts, files }) => ({ texts: texts.slice(0, MAX_TEXTS), files: files.slice(0, MAX_TEXTS) });

// PowerShell as the parser can read it: the command without its assignment, and a here-string as one quoted word that ends
// with a line break, which marks it as a text.
const plain = (text) => text.replace(PS_ASSIGN, '$1$2').replace(PS_HERE, (_, quote, body) => `'${body.replaceAll("'", "''")}\n'`);

// The index of the first word, after the one at `from`, that is no option of it and no value of one.
function afterOptions(argv, from, { takes, last = /^--$/ }) {
  let i = from + 1;
  while (i < argv.length && (argv[i].startsWith('-') || argv[i] === '~')) {
    const word = argv[i++];
    if (last.test(word)) break;
    if (takes?.test(word)) i++;
  }
  return i;
}

// The program a command really starts: every wrapper is taken off with its options, their values and its own words, and so is
// a wsl that goes through a Linux shell (`wsl -- ...`, `wsl bash -lc ...`, `-u root`, or one behind a wrapper).
function startedBy(command) {
  const { argv } = command;
  let { name } = command;
  let at = 0;
  let fed = false; // xargs takes the paths from the pipe
  while (WRAPPERS.has(name) || (name === 'wsl' && (command.unreadable || at > 0))) {
    const wrapper = WRAPPERS.get(name) ?? WSL;
    const next = afterOptions(argv, at, wrapper) + (wrapper.own ?? 0);
    if (next >= argv.length) break;
    // the whole Linux line in one word
    if (name === 'wsl' && next === argv.length - 1 && /\s/.test(argv[next])) return { ...command, argv: ['sh', '-c', argv[next]], name: 'sh' };
    fed ||= name === 'xargs';
    at = next;
    name = program(argv[at]);
  }
  return at ? { ...command, argv: argv.slice(at), name, fed } : command;
}

// The options of a shell stand before its script, and some take a word of their own: each `o` or `O` of a group, --rcfile and
// --init-file. With a `c` in any group the code is the first word after all of them.
function shellStarts(argv) {
  let letters = ''; // of the options that switch something on
  let i = 1;
  for (let last = false; !last && i < argv.length && /^[-+]/.test(argv[i]); i++) {
    const word = argv[i];
    last = word === '-' || word === '--'; // no option after it
    if (/^--(?:rcfile|init-file)$/.test(word)) i++;
    else if (!word.startsWith('--')) {
      if (word[0] === '-') letters += word.slice(1);
      i += word.match(/o/gi)?.length ?? 0;
    }
  }
  if (letters.includes('n')) return null; // checks the syntax only
  if (letters.includes('c')) return { lang: 'sh', code: argv[i] ?? '' };
  return letters.includes('s') || i >= argv.length ? { lang: 'sh', stdin: true } : { lang: 'sh', file: argv[i] };
}

// What a command starts: { lang, file } a script file, { lang, stdin } a script read from standard input, { lang, code } code
// given on the command line; null when it starts no script.
function starts({ name, argv }) {
  if (SHELLS.has(name)) return shellStarts(argv);
  if (!NODES.has(name)) return /[\\/]/.test(argv[0]) ? { lang: /\.[cm]?js$/i.test(argv[0]) ? 'js' : 'sh', file: argv[0] } : null;
  for (let i = 1; i < argv.length; i++) {
    const word = argv[i];
    if (word === '-') break;
    if (!word.startsWith('-')) return { lang: 'js', file: word };
    if (/^--(?:eval|print)=/.test(word)) return { lang: 'js', code: word.slice(word.indexOf('=') + 1) };
    if (/^(?:-e|-p|-pe|--eval|--print)$/.test(word)) return { lang: 'js', code: argv[i + 1] ?? '' };
    if (word === '-c' || word === '--check') return null; // checks the syntax only
    if (/^(?:-r|--require|--import|--loader)$/.test(word)) i++;
  }
  return { lang: 'js', stdin: true };
}

// What a command sends to its output, as far as the call spells it out: literal texts, and files whose content passes on.
function sends({ name, argv }, stdin) {
  if (name === 'tee') return stdin;
  const words = argv.slice(1).filter((word) => !word.startsWith('-'));
  if (name === 'cat') return words.length ? { texts: [], files: words } : stdin;
  if (PRINTERS.has(name)) return { texts: [words.join(name === 'printf' ? '\n' : ' ').replaceAll('\\n', '\n')], files: [] };
  // a PowerShell here-string is a value that a command of its own sends on, or that a cmdlet writes
  const texts = argv.filter((word) => word.endsWith('\n'));
  if (WRITERS.has(name)) return { texts: stdin.texts.concat(texts), files: [] };
  return argv.length === 1 ? { texts, files: [] } : NOTHING;
}

// The files a command writes: where its output goes, and the ones named to tee or to a PowerShell writer.
const targets = ({ name, argv, redirects }) => [
  ...redirects.filter((r) => r.op.includes('>')).map((r) => r.target),
  ...(WRITERS.has(name) ? argv.slice(1).filter((word) => !word.startsWith('-') && !word.endsWith('\n')) : []),
];

function runTexts(texts, lang, level, found, input) {
  for (const text of texts) {
    if (lang !== 'js') collect(text, 'sh', level + 1, found, input);
    else if (found.read++ < MAX_TEXTS) found.js.push(unmarked(text));
  }
}

// What the group that closes here sends on. With a pipe or a file behind it, what its commands printed is taken out of `printed`
// and joined into the one script it is; else it stays there for the group around it.
function closeGroup(printed, start = printed.length, goes, found) {
  if (!goes) return NOTHING;
  const taken = printed.splice(start);
  if (found.groups++ >= MAX_TEXTS) return NOTHING; // each join copies all that stands inside
  const texts = taken.flatMap((sent) => sent.texts);
  return capped({ texts: texts.length ? [texts.join('\n')] : [], files: taken.flatMap((sent) => sent.files) });
}

// Adds to `found` every command that the text runs, the JavaScript it hands to node, the files it writes and those it runs.
// `input` is what the standard input of the whole text holds.
function collect(text, shell, level, found, input = NOTHING) {
  if (level > MAX_NESTED || found.read >= MAX_TEXTS) return;
  found.read++;
  const read = parse(shell === 'powershell' ? plain(text) : marked(text, found), shell).commands;
  // behind `wsl --exec` the redirects of the line stay with the wsl command, listed right before the program it starts
  const commands = read.map((c, k) => startedBy(c.wsl && read[k - 1]?.name === 'wsl' ? { ...c, redirects: read[k - 1].redirects } : c));
  let piped = NOTHING; // what the command before a `|` sends on
  const printed = []; // what the commands so far print, for the groups around them
  const opened = []; // where in it each open group starts
  for (const [k, command] of commands.entries()) {
    if (command.name === OPENED) {
      opened.push(printed.length);
      continue; // a pipe into the group goes on to its first command
    }
    found.commands.push(command);
    if (command.name === 'wsl' && commands[k + 1]?.wsl) continue; // the pipe goes to the program it starts
    const given = (op) => command.redirects.filter((r) => r.op === op).map((r) => r.target);
    const own = capped({ texts: [...command.heredocs, ...given('<<<'), ...piped.texts], files: [...given('<'), ...piped.files] });
    const stdin = own.texts.length || own.files.length ? own : input;
    // a pipe or a file takes the output away from what the text prints
    const goes = command.op === '|' || command.redirects.some((r) => r.op.includes('>') && r.target !== '1' && r.target !== '/dev/null');
    const closes = command.name === CLOSED;
    const sent = closes ? closeGroup(printed, opened.pop(), goes, found) : capped(sends(command, stdin));
    if (!closes && !goes) printed.push(sent);
    piped = command.op === '|' ? sent : NOTHING;
    if (sent.texts.length) for (const file of targets(command)) found.written.push({ file, texts: sent.texts, level });
    const start = starts(command);
    if (start?.file !== undefined) found.runs.push(start);
    if (start?.code !== undefined) runTexts([start.code], start.lang, level, found, stdin);
    if (start?.stdin) {
      runTexts(stdin.texts, start.lang, level, found);
      for (const file of stdin.files) found.runs.push({ file, lang: start.lang });
    }
  }
}

// The ways to name a file, from its folders and name down to the name alone, as far back as no variable or `..` leaves them
// unknown. A Windows drive and its /mnt form read the same.
function tails(path) {
  const parts = path.replace(/\\/g, '/').replace(/^(?:\/mnt)?\/([a-z])\//i, '$1:/').toLowerCase().split('/').filter((part) => part && part !== '.');
  const unknown = parts.slice(0, -1).findLastIndex((part) => part === '..' || part === '~' || /[$%]/.test(part));
  const known = parts.slice(unknown + 1).slice(-8);
  return known.map((_, i) => known.slice(i).join('/'));
}

// A script that the call writes counts when the call also runs it, wherever in the call each of the two stands. Two paths
// are one file when the whole of one ends the other: `docs/a.sh` is not `bin/a.sh`.
function run(text, shell) {
  const found = { commands: [], js: [], written: [], runs: [], read: 0, groups: 0, braces: 0 };
  collect(text, shell, 0, found);
  // a script that is read can write and run more files, so the list is walked until nothing new is read
  for (let turn = 0, more = true; more && turn < MAX_TURNS; turn++) {
    more = false;
    const whole = new Map();
    const part = new Map();
    for (const { file, lang } of found.runs) {
      const names = tails(file);
      whole.set(names[0], lang);
      for (const name of names) part.set(name, lang);
    }
    for (const write of found.written.filter((w) => !w.read)) {
      const names = tails(write.file);
      const lang = part.get(names[0]) ?? names.map((name) => whole.get(name)).find(Boolean);
      if (!lang) continue;
      write.read = more = true;
      runTexts(write.texts, lang, write.level, found);
    }
  }
  return found;
}

function makesPipe({ name, argv, fed }) {
  if (name !== 'mkfifo' && name !== 'mknod') return false;
  let paths = [];
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '--') {
      paths = paths.concat(argv.slice(i + 1));
      break;
    }
    if (MODE.test(argv[i])) i++;
    else if (!argv[i].startsWith('-')) paths.push(argv[i]);
  }
  // mknod takes the type after the path: p is a pipe, c and b are devices
  return name === 'mkfifo' ? fed || paths.length > 0 : paths[1] === 'p';
}

const withoutComments = (code) => code.replace(JS_TOKEN, (token) => (/^\/[/*]/.test(token) ? ' ' : token));

// The index of the `)` that closes a `while (` whose condition starts at `from`; -1 when it is not near.
function closing(code, from) {
  for (let i = from, depth = 0; i < from + 200 && i < code.length; i++) {
    if (code[i] === '(') depth++;
    else if (code[i] === ')' && depth-- === 0) return i;
  }
  return -1;
}

// The index of every `}` that closes a `do {` with something in it: a `while` right after one ends that loop.
function doEnds(code) {
  const open = [];
  const ends = new Set();
  for (const { 0: token, index } of code.matchAll(JS_TOKEN)) {
    if (token === '{') open.push(index);
    else if (token === '}' && open.length) {
      const from = open.pop();
      if (/\bdo\s*$/.test(code.slice(Math.max(0, from - 40), from)) && !/^\s*$/.test(code.slice(from + 1, index))) ends.add(index);
    }
  }
  return ends;
}

// Does the code hold a `while` on a clock or on true with nothing in its body?
function emptyLoop(text) {
  // a comment is no part of a body, and a loop named in one is no loop; the line breaks that end comments may come escaped
  const code = withoutComments(text.replace(/\\n/g, '\n'));
  let ends;
  for (const match of code.matchAll(/\bwhile\s*\(/g)) {
    const from = match.index + match[0].length;
    const close = closing(code, from);
    if (close < 0 || !ENDLESS.test(code.slice(from, close)) || !/^\s*(?:;|\{\s*\})/.test(code.slice(close + 1, close + 40))) continue;
    const start = Math.max(0, match.index - 40);
    ends ??= doEnds(code);
    // `do { work } while (...);` ends the same way, and its loop does work
    if (!ends.has(start + code.slice(start, match.index).trimEnd().length - 1)) return true;
  }
  return false;
}

// Is this argument of a call that starts a process the code of -e: the one after the flag, or a command line that holds both?
function carriesLoop({ value, previous, started, node }) {
  // process.execPath or a variable may be node; a string that names another program is not, unless node is among its arguments
  const runsNode = node || started === undefined || started.includes('$') || started.includes(FILLER) || NODES.has(program(started));
  if (/^(?:-e|--eval)$/.test(previous) && runsNode && emptyLoop(value)) return true;
  const flag = /(?:^|\s)(?:-e|--eval)(?:=|\s+)["'\\]*/.exec(value);
  if (!flag || !emptyLoop(value.slice(flag.index + flag[0].length))) return false;
  const head = value.slice(0, flag.index).trim();
  return head ? /(?:^|[\s"'\\/])(?:node|nodejs|bun)(?:\.exe)?(?=["'\\]*(?:\s|$))|[$\ufffd]/.test(head) : runsNode;
}

// Does the text hand such a loop to a child process? In the arguments of a call that starts one, the strings of one argument
// are read as one, with a filler for whatever but a `+` stands between them; a comma ends the argument. Code in the same
// process, or in a worker thread, is not handed over this way.
function handsLoop(js) {
  const open = [{ value: '' }]; // one frame for each bracket the scan is inside
  let from = 0;
  for (const { 0: token, index } of js.matchAll(JS_TOKEN)) {
    const frame = open.at(-1);
    if (!/^[\s+]*$/.test(js.slice(from, index))) frame.value += FILLER;
    from = index + token.length;
    if (token.startsWith('/')) continue;
    if (token === '(' || token === '[' || token === '{') {
      const word = token === '(' ? /[A-Za-z_$][\w$]*(?=\s*$)/.exec(js.slice(Math.max(0, index - 40), index))?.[0] : undefined;
      const call = SPAWNS.has(word) ? word : undefined;
      open.push({ call, inside: Boolean(call) || frame.inside, started: frame.started, value: '' });
    } else if (token === ',' || token === ')' || token === ']' || token === '}') {
      if (frame.inside && carriesLoop(frame)) return true;
      // the first argument names the program, except for fork, which takes a module and runs it with node
      if (frame.call && frame.previous === undefined && frame.call !== 'fork') frame.started = frame.value;
      frame.node ||= /^\ufffd+$/.test(frame.value) || NODES.has(program(frame.value)); // no string at all may be node
      frame.previous = frame.value;
      frame.value = '';
      if (token !== ',' && open.length > 1) {
        open.pop();
        open.at(-1).value += FILLER;
      }
    } else frame.value += token.slice(1, token.length > 1 && token.endsWith(token[0]) ? -1 : undefined);
  }
  return open.some((frame) => frame.inside && carriesLoop(frame)); // a text that ends before its brackets close
}

// Each test of the text comes first as a cheap look for its words, so an ordinary call is never parsed.
const namedPipeInUbuntu = (text, shell) => /mk(?:fifo|nod)/.test(text) && /\bwsl\b/i.test(text) && run(text, shell).commands.some(makesPipe);
function loopsForChildren(text, shell) {
  if (!/while/.test(text) || !/-e\b|--eval/.test(text)) return false;
  const { js, written } = run(text, shell);
  // the lowering is looked for in the scripts the call runs or writes, without their comments
  const scripts = new Set(js.concat(written.flatMap((w) => w.texts))); // one long text written to many files is read once
  return js.some(handsLoop) && ![...scripts].some((script) => LOWERS_CHILD.test(withoutComments(script)));
}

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
  // the log keeps only the reason, so the measured way stands in it
  rule('busy-children', loopsForChildren,
    'This call hands an empty busy loop to child processes. Enough of them starve the processor, and other processes time out. Start them from a parent at normal priority, lower each child right after its start with os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW), and have each one end within 60 s.',
    'start the children the way the reason gives, or ask the orchestrator.'),
];
