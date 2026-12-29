// Shell command parser for the guard hooks. It does not run or expand anything: it splits a command line into simple
// commands the way bash, PowerShell and cmd would, and looks inside the wrappers that run another command line
// (bash -c, eval, $( ), backticks, heredoc bodies, powershell -Command / -EncodedCommand, cmd /c, find -exec,
// wsl [-d <distro>] --exec <program> <args...>).
//
//   parse(command, shell = 'sh', groups = true)  // shell: 'sh' | 'powershell' | 'cmd'
//   -> { hatch, commands, unknown }
//   hatch    = { rule, reason } read from line 1 only, or null (see guard-core parseHatch)
//   commands = [{ argv, name, env, redirects: [{ op, target }], heredocs: [body], depth, shell, via, sub, literal, cuts, op, keywords, wsl, unreadable, grouped }]
//              name = lowercase program name without folder or .exe/.cmd/.bat/.com; depth = how many wrappers deep;
//              via = what unwrapped it ('' at top level, 'subst' for $( ), backticks and PowerShell groups, else the wrapper's name);
//              sub = true inside a ( ) group, a pipeline (bash) or any wrapper or substitution (a `cd` there does not move the shell);
//              literal[i] = argv[i] holds no substitution or variable the shell would expand, so `$(`, a backtick or `$x`
//              in it is plain text (single quotes, escapes); cuts[i] = indexes in argv[i] of the unquoted commas that
//              PowerShell binds as a list (always [] outside PowerShell); unreadable = true when this command runs something
//              the parser cannot read (sudo, xargs, ssh ..., a name built at run time, env with an option), so its argv is all there is;
//              op = the operator that ended the command (`&&` `||` `;` `|` `&` `(` `)` newline, or '' at the end of the text);
//              keywords = the leading keywords dropped from argv (`if`, `then`, `do`, `{` ...), in bash only;
//              wsl = null for a command that runs on Windows, or { distro } (the name, or null for the default distro) for one that
//              runs inside WSL, because it follows `wsl [-d <distro>] --exec` (via 'wsl', depth one more than the wsl command, read as
//              `sh`; its literal and cuts come from the outer shell, so from PowerShell when that is the outer shell) or sits under
//              such a command (a wrapper or substitution inherits it). Only that argv form is read: `wsl -- ...`, `wsl bash -lc ...`,
//              `-u`, `--cd` and the like go through a Linux shell, so that wsl command is unreadable; so is one with an empty word, a
//              PowerShell `--%` word, a PowerShell backtick escape in a word up to the program, a word up to the program that is not
//              plain literal text, a program that starts with `-` or a WSLENV in its own env prefix.
//   unknown  = null, or the first reason a part could not be read (unknown wrapper, command built at run time,
//              more than MAX_DEPTH levels). A guard answers ask for it.
// PowerShell groups: the list above reads `( )` and `@( )` as plain text. What a second reading adds, one that takes each group as a command
// line of its own and keeps it as one argument of the outer command, comes after it, marked `grouped: true`. It never changes
// an entry or `unknown` and never adds a command that moves the folder. `groups = false` gives the first reading alone.
// Function definitions in sh: where a bare `function` comes first (or behind `if`, `then`, `{`, `time` ...), with a plain name and the
// start of a body in the same command, that command stays as it was read and the body command that shares its words
// (`function g { git push; }`) is read again on its own, with its `depth` counted from the definition's. Those come last of all, so
// none takes the place of another command; a guard therefore judges it in the folder the line ends in. Any other `function` is a word
// like the rest, as is one inside `name=( )` or another `(` glued to a word, right after it, inside `[[ ]]` or inside `${ }`.
// Past MAX_DEPTH definitions inside one another, or where the body is `for x do cmd`, the body is not read and the line is unknown.
// shortcut: variables are never expanded (a word keeps its raw text, `$HOME` included), `$'..'` quoting and PowerShell
// here-strings outside a group are read as plain words, and a shell is fed from stdin only by a heredoc or a here-string of its own line
// (behind `wsl --exec`, only by a heredoc); upgrade when a corpus case needs it.
import { parseHatch } from './guard-core.mjs';

const MAX_DEPTH = 4;
const ASSIGN = /^[A-Za-z_]\w*=/;
const KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until', '!', '{', '}', 'fi', 'done', 'esac']);
const PASS = new Set(['env', 'command', 'exec', 'nohup', 'time', 'builtin']); // run the next command as it is
const BEFORE_FN = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until', '!', '{', 'time']); // the shell still takes a keyword after these
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'ash']);
// Programs that run another command line this parser cannot read.
const UNREADABLE = new Set(['xargs', 'sudo', 'su', 'doas', 'ssh', 'watch', 'timeout', 'nice', 'setsid', 'stdbuf', 'busybox', 'ionice', 'taskset', 'chroot', 'unbuffer', 'start', 'start-process', 'invoke-expression', 'iex', 'invoke-command', 'icm']);
const PS_TAKES_ARG = /^-(executionpolicy|ep|windowstyle|w|inputformat|outputformat|version|configurationname|workingdirectory|wd|psconsolefile|encodedarguments)$/i;

// A cmdlet is a name with an approved verb and a dash (also ForEach-, Sort-, Tee- and Where-Object), or a built-in alias.
const PS_CMDLET = /^(?:add|approve|assert|backup|block|checkpoint|clear|close|compare|complete|compress|confirm|connect|convert|convertfrom|convertto|copy|debug|deny|deploy|disable|disconnect|dismount|edit|enable|enter|exit|expand|export|find|foreach|format|get|grant|group|hide|import|initialize|install|invoke|join|limit|lock|measure|merge|mount|move|new|open|optimize|out|ping|pop|protect|publish|push|read|receive|redo|register|remove|rename|repair|request|reset|resize|resolve|restart|restore|resume|revoke|save|search|select|send|set|show|skip|sort|split|start|step|stop|submit|suspend|switch|sync|tee|test|trace|unblock|undo|uninstall|unlock|unprotect|unpublish|unregister|update|use|wait|watch|where|write)-\w+$/;
const PS_ALIASES = new Set(('ac cat cd chdir clc clear clhy cli clp cls clv cnsn compare copy cp cpi cpp curl cvpa dbp del diff dir dnsn ebp echo epal epcsv epsn erase etsn exsn fc fhx fl foreach ft fw gal gbp gc gci gcm gcs gdr ghy gi gin gjb gl gm gmo gp gps gpv group gsn gsnp gsv gtz gu gv gwmi '
  + 'h history icm iex ihy ii ipal ipcsv ipmo ipsn irm ise iwmi iwr kill lp ls man md measure mi mount move mp mv nal ndr ni nmo npssc nsn nv ogv oh popd ps pushd pwd r rbp rcjb rcsn rd rdr ren ri rjb rm rmdir rmo rni rnp rp rsn rsnp rujb rv rvpa rwmi sajb sal saps sasv sbp sc select set shcm si sl sleep sls sort sp spjb spps spsv start sujb sv swmi tee trcm type wget where wjb write ? %').split(' '));
const PS_MOVES = new Set(['cd', 'chdir', 'pushd', 'popd', 'set-location', 'sl', 'push-location', 'pop-location']); // the commands that move the folder
const NUMBER = String.raw`(?:0x[0-9a-f]+(?:u[ysl]?|[ylsn])?|(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?[dluy]?)(?:[kmgtp]b)?`;
// A statement of a group that starts like this is a value, not a command (read at the statement's first character).
const PS_VALUE = new RegExp(String.raw`(?:['"$@([{!+,)\]-]|\.\d|${NUMBER}(?![\w\\/]))`, 'iy');
const PS_STATEMENT = /^(?:if|elseif|else|foreach|for|while|switch|do|until|try|catch|finally|function|filter|param|begin|process|end|dynamicparam|break|continue|trap|class|enum|data|in|workflow|configuration)$/i;
const PS_KILL = /(?<=\.(?:kill|terminate))\(/iy; // the `(` of a method call that ends a process
// Text where a `(` opens no group: single-quoted strings and here-strings, comments, ${name} and what follows `--%`.
const PS_VERBATIM = /@'[ \t]*(?=\n)[\s\S]*?(?:\n'@|$)|'(?:[^']|'')*(?:'|$)|<#[\s\S]*?(?:#>|$)|(?<![^\s;|&(){},])#[^\n]*|\$\{[^}]*\}?|(?<!\S)--%[^\n|]*/y;
const PS_HERE_DOUBLE = /@"[ \t]*(?=\n)/y;
// In a group these are read whole: a block comment, a here-string and ${name}.
const PS_OPAQUE = /<#[\s\S]*?(?:#>|$)|@(['"])[ \t]*(?=\n)[\s\S]*?(?:\n\1@|$)|\$\{[^}]*\}?/y;
// The strings, comments, backtick line breaks and numbers of a group's text; a string left open runs to the end.
const PS_TOKEN = new RegExp(String.raw`'((?:[^']|'')*)(?:'|$)|"((?:[^"\x60]|\x60[\s\S]|"")*)(?:"|\x60?$)|<#[\s\S]*?(?:#>|$)|#[^\n]*|\x60\n|(?<![\w.])([+-]?${NUMBER})(?![\w.])`, 'gi');

const KILL_CALL = /\.(?:kill|terminate)\(/i;
// What a text only quotes or comments out: the here-strings and block comments of a group, then its strings and comments.
const PS_QUOTED = new RegExp(`${PS_OPAQUE.source}|${PS_TOKEN.source}`, 'gi');
// What may stand around the variable of `foreach ($x in <command line>)`. Each use is taken whole (a lookahead and its
// backreference), so a long run of comment marks is not retried in every possible split.
const PS_GAP = String.raw`(?:\s|\x60\n|<#[\s\S]*?#>|#[^\n]*)*`;
const PS_FOREACH = new RegExp(String.raw`^(?=(${PS_GAP}))\1\$(?:\{[^}]*\}|[\w:]+)(?=(${PS_GAP}))\2(?<![\w:])in(?=\s)`, 'i');

// What follows the keyword `function` in a definition: a plain name, an optional `()` and a compound command, here or on a later line.
// Bash takes line continuations out before it reads a word, so one may stand inside the name, the `[[` or the reserved word, and
// `{` is the keyword before any metacharacter.
const CONT = String.raw`(?:\\\n)*`;
const NAME = String.raw`[^\s'"\x60\\$;&|()<>]`;
const COMPOUND = ['if', 'for', 'while', 'until', 'case', 'select'].map((w) => [...w].join(CONT)).join('|');
const FN_BODY = new RegExp(String.raw`(?:[ \t]|\\\n)+(?!#)${NAME}(?:${CONT}${NAME})*(?!${CONT}${NAME})(?:(?:[ \t]|\\\n)*\([ \t]*\))?(?:\s|\\\n|#[^\n]*(?![^\n]))*(?:\{(?=${CONT}[\s;&|()<>])|\((?![ \t\n]*\))|\[${CONT}\[(?=${CONT}\s)|(${COMPOUND})(?!${CONT}(?!\\\n)[^\s;|&()<>]))`, 'yd'); // group 1 = the reserved word
// After the `for` or `select` that starts a body: its name, `do`, and a command on the same line with no separator before it. That
// command is not read.
const LOOP_DO = new RegExp(String.raw`(?:[ \t]|\\\n)+${NAME}(?:${CONT}${NAME})*(?:[ \t]|\\\n)+d${CONT}o(?!${CONT}(?!\\\n)[^\s;|&()<>])(?=(?:[ \t]|\\\n)*[^\s#;|&()\\])`, 'y');
const EMPTY_PARENS = /\((?:[ \t]|\\\n)*\)/y;
const GROUP_AFTER = new Set([...BEFORE_FN, 'for', 'coproc']); // where one of these is a keyword, a `(` glued to it opens a group

const programName = (w) => w.replace(/^.*[\\/]/, '').toLowerCase().replace(/\.(exe|cmd|bat|com)$/, '');

// The index of the `)` of every `(` that is code in a PowerShell text, keyed by the index of the `(`, and the index past every
// block comment that is code, keyed by the index of its `<`. One pass over the text.
function psPairs(s) {
  const pairs = new Map();
  const open = [{}]; // what the scan is inside: {} code, { at } the code after the `(` at that index, { quote } a string
  const sticky = (re, i) => { re.lastIndex = i; return re.exec(s)?.[0]; };
  for (let i = 0; i < s.length;) {
    const c = s[i];
    const { quote, at } = open.at(-1);
    let skip;
    if (c === '`') i += 2;
    else if (quote) {
      if (c === '$' && s[i + 1] === '(') { open.push({ at: i + 1 }); i += 2; }
      else if (quote === '"' && c === '"' && s[i + 1] === '"') i += 2;
      else if (quote === '"' ? c === '"' : c === '\n' && s.startsWith('"@', i + 1)) { open.pop(); i += quote === '"' ? 1 : 3; }
      else i++;
    } else if ((skip = sticky(PS_VERBATIM, i))) {
      if (skip[0] === '<') pairs.set(i, i + skip.length);
      i += skip.length;
    } else if ((skip = sticky(PS_HERE_DOUBLE, i))) { open.push({ quote: '@"' }); i += skip.length; }
    else {
      if (c === '"') open.push({ quote: '"' });
      else if (c === '(') open.push({ at: i });
      else if (c === ')' && at !== undefined) { pairs.set(at, i); open.pop(); }
      i++;
    }
  }
  return pairs;
}

// Is the statement a `class` declaration behind attributes with arguments? Such an attribute spans several words, and `class` may
// be glued to it, so the text is read: `[...]` groups, then `class` and a name.
function attributedClass(text) {
  if (!/\(\s*[^\s)]/.test(text)) return false;
  const bare = text.replace(PS_QUOTED, (t) => (/^[\d.+-]/.test(t) ? t : ' '));
  let depth = 0;
  let i = 0;
  for (; i < bare.length; i++) {
    if (bare[i] === '[') depth++;
    else if (bare[i] === ']') depth--;
    else if (!depth && !/\s/.test(bare[i])) break;
  }
  return bare[0] === '[' && depth === 0 && /^class\s+[^\s=]/i.test(bare.slice(i));
}

// The items of a group that holds only plain literals, as { list }; { uncertain } when it holds only literals that cannot be read as they
// stand (more parentheses, which PowerShell may flatten, or a backtick escape); null for any other group.
function literalGroup(inner) {
  const list = [];
  let escaped = false;
  // every literal becomes a `'` and comments become white space: no other `'` or `"` is left but that of a string holding a variable
  const shape = inner.replace(PS_TOKEN, (token, single, double, number) => {
    // an escaped `$` names no variable
    const value = single?.replaceAll("''", "'") ?? (double?.replace(/\x60[\s\S]/g, '').includes('$') === false ? double.replaceAll('""', '"') : number);
    if (value === undefined) return token[0] === '"' ? '"' : ' ';
    escaped ||= Boolean(double?.includes('`'));
    list.push(value);
    return "'";
  });
  if (!list.length || !/^[\s,;@()']*$/.test(shape)) return null;
  return !escaped && /^\s*'(?:(?:\s*,|[ \t]*[;\n])\s*')*\s*$/.test(shape) ? { list } : { uncertain: true };
}

// What a word that ends in a group at `prefix` gives as literal items: { list | uncertain, param } (param = a `-Name:` before it) or null.
function literalsOf(prefix, inner) {
  if (!/^(?:-[\w?]+:)?@?$/.test(prefix)) return null;
  const found = literalGroup(inner);
  return found && { ...found, param: prefix.replace(/@$/, '') };
}

// Hands the literal groups of a command over as PowerShell does: a cmdlet or alias gets one argument, the items joined with `,` (cut at
// those commas); a program gets one per item. Only a command has arguments: after `&` a literal name, else a first word that is no
// value (`value`), statement keyword or assignment. A list anywhere else is data.
function psArguments(cmd, value) {
  const [first] = cmd.items;
  if (cmd.after === '&' && first?.list?.length === 1 && !first.param) [cmd.words[0], cmd.lit[0], cmd.cuts[0]] = [first.list[0], true, []];
  const name = programName(cmd.words[0]);
  const statement = cmd.after !== '|' && (PS_STATEMENT.test(name) || /^(?:return|throw|exit)$/.test(name));
  if (cmd.after === '&' ? !cmd.lit[0] : value || statement || /^[-+*/%?]*=/.test(cmd.words[1] ?? '')) return;
  const cmdlet = PS_CMDLET.test(name) || PS_ALIASES.has(name);
  const out = { words: [], lit: [], cuts: [], esc: [] };
  cmd.words.forEach((word, k) => {
    const group = k > 0 && cmd.items[k];
    let values = [[word, cmd.lit[k], cmd.cuts[k]]];
    if (group && cmdlet && group.list) {
      let comma = group.param.length - 1;
      values = [[group.param + group.list.join(','), true, group.list.slice(0, -1).map((item) => (comma += item.length + 1))]];
    } else if (group && !cmdlet) {
      if (group.list && !group.param) values = group.list.map((item) => [item, true, []]);
      else cmd.unreadable = true;
    }
    for (const [w, lit, cuts] of values) { out.words.push(w); out.lit.push(lit); out.cuts.push(cuts); out.esc.push(cmd.esc[k]); }
  });
  Object.assign(cmd, out);
}

const quote = (w) => `'${w.replace(/'/g, "'\\''")}'`;
export const isParam = (a, full, min) => a.length - 1 >= min && full.startsWith(a.slice(1).toLowerCase());

// `git [-C dir] [-c k=v] [--git-dir d] [--work-tree w] <sub> <rest>`
export function gitArgs(argv) {
  const dirs = [];
  let gitDir;
  let workTree;
  let i = 1;
  for (; i < argv.length && argv[i].startsWith('-'); i++) {
    const a = argv[i];
    if (a === '-C') dirs.push(argv[++i] ?? '.');
    else if (a === '-c' || a === '--namespace' || a === '--config-env' || a === '--attr-source') i++;
    else if (a === '--git-dir') gitDir = argv[++i];
    else if (a === '--work-tree') workTree = argv[++i];
    else if (a.startsWith('--git-dir=')) gitDir = a.slice(10);
    else if (a.startsWith('--work-tree=')) workTree = a.slice(12);
  }
  return { sub: argv[i], rest: argv.slice(i + 1), dirs, gitDir, workTree };
}

const blank = () => ({ words: [], lit: [], cuts: [], esc: [], at: [], items: [], fns: new Set(), lead: 0, after: '', sub: false, redirects: [], heredocs: [], subs: [], op: '' });
const dynamic = (w, shell) => (shell === 'sh' ? /[$`]/ : shell === 'powershell' ? /^\$/ : /%/).test(w);

// Index just past the heredoc that starts at `<<` in t (its body and closing delimiter line), or i + 2 when it has no delimiter.
function skipHeredoc(t, i) {
  const m = /^<<(-?)[ \t]*(?:'([^']*)'|"([^"]*)"|\\?([^\s;|&()<>]+))/.exec(t.slice(i));
  const start = t.indexOf('\n', i);
  if (!m || start < 0) return m ? t.length : i + 2;
  const delim = m[2] ?? m[3] ?? m[4];
  for (let p = start + 1; p < t.length;) {
    const e = t.indexOf('\n', p);
    const line = t.slice(p, e < 0 ? t.length : e);
    p = e < 0 ? t.length : e + 1;
    if ((m[1] ? line.replace(/^\t+/, '') : line) === delim) return p;
  }
  return t.length;
}

// Index of the `)` that closes a `$(` or `(` whose body starts at i; quotes and heredocs inside are skipped.
function closeParen(t, i) {
  for (let depth = 1; i < t.length;) {
    const c = t[i];
    if (c === '\\') i += 2;
    else if (c === "'" || c === '"') {
      let k = i + 1;
      while (k < t.length && t[k] !== c) k += c === '"' && t[k] === '\\' ? 2 : 1;
      i = k + 1;
    } else if (c === '<' && t[i + 1] === '<' && t[i + 2] !== '<') i = skipHeredoc(t, i);
    else if (c === '(') { depth++; i++; } else if (c === ')') { if (--depth === 0) return i; i++; } else i++;
  }
  return t.length;
}

// A `$( )` or backtick substitution at j: { raw, inner, next, arith }, or null.
function substAt(t, j, sh, pairs) {
  if (t[j] === '$' && t[j + 1] === '(') {
    const end = pairs?.get(j + 1) ?? closeParen(t, j + 2);
    return { raw: t.slice(j, end + 1), inner: t.slice(j + 2, end), next: end + 1, arith: t[j + 2] === '(' };
  }
  if (sh && t[j] === '`') {
    let k = j + 1;
    while (k < t.length && t[k] !== '`') k += t[k] === '\\' ? 2 : 1;
    return { raw: t.slice(j, k + 1), inner: t.slice(j + 1, k), next: k + 1, arith: false };
  }
  return null;
}

// Splits a command line into simple commands: { words, redirects, heredocs, subs } (subs = texts of $( ) and backticks, and
// { group: text } for what only PowerShell runs). `groups` reads PowerShell groups; `inGroup` = the text is inside a ( ) or @( ).
function split(input, shell, groups, inGroup) {
  const s = input.replace(/\r\n?/g, '\n');
  const sh = shell === 'sh';
  const ps = shell === 'powershell';
  const grouped = ps && groups; // a sh or cmd text inside a PowerShell line is read as ever
  const pairs = grouped ? psPairs(s) : undefined;
  const esc = sh ? '\\' : ps ? '`' : '^';
  const cmds = [];
  const pending = []; // heredocs waiting for their body at the next newline
  let cur = blank();
  let word = null; // null: no word in progress ('' is a real empty word)
  let quoted = false;
  let redir = null;
  const blocks = []; // the PowerShell { } the scan is inside: 'code', 'hash', 'class' (a class body) or 'member' (code in one)
  let classNext = ''; // the last word of a `class` header whose { has not come yet, or ''
  const inClass = () => blocks.at(-1) === 'class' || blocks.at(-1) === 'member';
  let parens = 0; // ( ) groups the command is inside
  // Where sh takes no keyword: inside a `(` glued to a word (an array, a pattern), counted up to its own `)`; inside `[[ ]]`; inside `${ }`.
  let inert = 0;
  let cond = null; // the `parens` level an open `[[` was read at
  let param = 0;
  const loops = new Set(); // where a `for` or `select` stands that starts a body and whose first command is not read
  let piped = false; // the command before the `|` just read
  let dyn = false; // the word in progress holds something the shell would expand
  let cuts = []; // where the word in progress has an unquoted PowerShell comma
  let escd = false; // PowerShell only: a backtick escape consumed a character of the word in progress (quoted or not); read only by wslExec
  let i = 0;
  let began = 0; // where the word in progress starts
  let group = null; // the group that ends the word in progress, for its literal items
  const add = (t) => { if (word === null) began = i; word = (word ?? '') + t; };
  const valueAt = (pos) => { PS_VALUE.lastIndex = pos; return PS_VALUE.test(s); };
  const push = () => {
    if (word === null) return;
    if (redir) {
      cur.redirects.push({ op: redir, target: word });
      if (redir === '<<' || redir === '<<-') pending.push({ cmd: cur, delim: word, strip: redir === '<<-', quoted });
      redir = null;
    } else {
      cur.words.push(word);
      cur.lit.push(!dyn);
      cur.cuts.push(cuts);
      cur.esc.push(escd);
      cur.at.push(began);
      cur.items.push(group && group.to === word.length ? literalsOf(word.slice(0, group.from), group.text) : null);
      // `cur.lead` counts the first words that leave the next one where the shell still takes a keyword: bare openers and the
      // `function name` of a definition. A `function` there, with a name and a body after it, is kept by where it starts.
      const bare = () => s.slice(began, i).replaceAll('\\\n', '') === word;
      if (cond !== null) { if (word === ']]' && bare()) cond = null; }
      else if (sh && !inert && !param && !cur.redirects.length && cur.lead === cur.words.length - 1
        && (word === 'function' || word === '[[' || BEFORE_FN.has(word)) && bare()) {
        FN_BODY.lastIndex = i;
        let head;
        if (word === '[[') cond = parens;
        else if (word !== 'function') cur.lead += 1;
        else if ((head = FN_BODY.exec(s))) {
          cur.fns.add(began);
          cur.lead += 2;
          LOOP_DO.lastIndex = FN_BODY.lastIndex;
          if (/^(?:for|select)$/.test(head[1]?.replaceAll('\\\n', '')) && LOOP_DO.test(s)) loops.add(head.indices[1][0]);
        }
      }
    }
    group = null;
    word = null;
    quoted = false;
    dyn = false;
    cuts = [];
    escd = false;
  };
  // In a group only what PowerShell runs as a command counts: a leading return, throw or exit is skipped, and the words of a value or
  // a statement keyword are dropped. A call of .Kill( or .Terminate( stays, so a guard still sees a process being ended. A class
  // body holds only members, so none of its own statements is a command. Nor is an assignment or a value wherever it stands: with
  // its group as one word it reads as a line a guard cannot read. It stays after `&`, where it names the program, and when a method
  // call in code ends a process; text that only quotes such a call would read as the call.
  const keepCommand = () => {
    const data = /^[$([@]/.test(cur.words[0]) && (cur.after !== '&' || cur.words.some((w) => KILL_CALL.test(w))) && !KILL_CALL.test(s.slice(cur.at[0], i).replace(PS_QUOTED, ' '));
    let k = 0;
    if (data || blocks.at(-1) === 'class') k = cur.words.length;
    else if (!inGroup || cur.kill) return;
    while (cur.after !== '&' && k < cur.words.length) {
      if (valueAt(cur.at[k])) k = cur.words.length;
      else if (/^(?:return|throw|exit)$/i.test(cur.words[k])) k++;
      else {
        if (k === 0 && cur.after !== '|' && PS_STATEMENT.test(cur.words[0])) k = cur.words.length;
        break;
      }
    }
    for (const list of [cur.words, cur.lit, cur.cuts, cur.esc, cur.at, cur.items]) list.splice(0, k);
  };
  const end = (op = '') => {
    const pipe = op === '|';
    push();
    if (grouped) {
      // A class is declared by an unquoted `class` that opens its statement or follows `=` or attributes, with a name after it
      // (a hash key is followed by `=`). Only line breaks may stand between the declaration and its `{`, and its header goes
      // on over one where a base list does: after `,`, `:` or `[`, or before `,`, `:` or `]`.
      if (cur.words.length || (op && op !== '\n')) {
        const declares = (classNext && (/[,:[]$/.test(classNext) || /^[,:\]]/.test(cur.words[0] ?? '')))
          || cur.words.some((w, k) => /^class$/i.test(w) && /^c/i.test(s[cur.at[k]])
            && (k === 0 || /^(?:=|\[.*\])$/.test(cur.words[k - 1])) && /^[^=]/.test(cur.words[k + 1] ?? ''))
          || (cur.words[0]?.startsWith('[') && attributedClass(s.slice(cur.at[0], i)));
        classNext = declares && (!op || op === '\n') ? cur.words.at(-1) ?? '' : '';
      }
      keepCommand();
      if (cur.items.some(Boolean)) psArguments(cur, valueAt(cur.at[0]));
    }
    cur.op = op;
    cur.sub = parens > 0 || (sh && (piped || pipe)); // bash runs every part of a pipeline in a subshell
    piped = pipe;
    const empty = !cur.words.length && !cur.redirects.length;
    const after = empty && op === '\n' && cur.after === '|' ? '|' : op; // a pipeline goes on over a line break
    if (!empty || cur.subs.length) cmds.push(cur);
    cur = blank();
    cur.after = after;
  };
  const takeSubst = (r, bare) => {
    const from = (word ?? '').length;
    add(r.raw);
    dyn = true;
    if (!r.arith) cur.subs.push(r.inner);
    else if (grouped) cur.subs.push({ group: r.inner }); // PowerShell has no arithmetic form: `$((` holds a group
    if (bare && grouped && !r.arith) group = { from, to: word.length, text: r.inner };
    i = r.next;
  };

  while (i < s.length) {
    const c = s[i];
    if (c === '\n') {
      end('\n');
      i++;
      for (const h of pending.splice(0)) {
        const lines = [];
        while (i < s.length) {
          const e = s.indexOf('\n', i);
          const line = s.slice(i, e < 0 ? s.length : e);
          i = e < 0 ? s.length : e + 1;
          const text = h.strip ? line.replace(/^\t+/, '') : line;
          if (text === h.delim) break;
          lines.push(text);
        }
        const body = lines.map((l) => `${l}\n`).join('');
        h.cmd.heredocs.push(body);
        if (!h.quoted) for (let j = 0; j < body.length; j++) {
          if (body[j] === '\\') j++;
          else { const r = substAt(body, j, true); if (r) { if (!r.arith) h.cmd.subs.push(r.inner); j = r.next - 1; } }
        }
      }
      continue;
    }
    if (c === ' ' || c === '\t') { push(); i++; continue; }
    if (c === '<' && pairs?.has(i)) { push(); i = pairs.get(i); continue; } // a block comment, at any level
    if (inGroup) {
      PS_OPAQUE.lastIndex = i;
      const whole = PS_OPAQUE.exec(s)?.[0];
      if (whole?.[0] === '<') { push(); i += whole.length; continue; }
      if (whole) {
        add(whole);
        quoted = true;
        dyn ||= whole[0] === '$';
        if (whole[1] === '"') for (let j = i; j < i + whole.length; j++) {
          if (s[j] === '`') j++;
          else { const r = substAt(s, j, false, pairs); if (r) { cur.subs.push(r.inner); j = r.next - 1; } }
        }
        i += whole.length;
        continue;
      }
    }
    if (c === '#' && !(shell === 'cmd') && word === null) {
      // Inside `${ }`, inside the parentheses of a `[[ ]]`, or right after the `(` or `|` of a pattern, bash reads this `#` as text.
      // The rest of the line is skipped here all the same, so what it closes is closed: a state left open would silence every
      // later definition.
      const text = sh && (param > 0 || (cond !== null && parens > cond) || s[i - 1] === '|' || (s[i - 1] === '(' && s[i - 2] !== '='));
      for (; i < s.length && s[i] !== '\n'; i++) {
        if (!text) continue;
        if (param && s[i] === '}') param--;
        else if (inert && s[i] === ')') inert--;
        else if (s.startsWith(']]', i)) cond = null;
      }
      continue;
    }
    if (c === esc) {
      const n = s[i + 1];
      if (n !== undefined && n !== '\n') { add(n); escd ||= ps; }
      i += n === undefined ? 1 : 2;
      continue;
    }
    if (c === "'" && shell !== 'cmd') {
      let t = '';
      let j = i + 1;
      for (;;) {
        const k = s.indexOf("'", j);
        if (k < 0) { t += s.slice(j); j = s.length; break; }
        t += s.slice(j, k);
        j = k + 1;
        if (ps && s[j] === "'") { t += "'"; j++; } else break;
      }
      add(t);
      quoted = true;
      i = j;
      continue;
    }
    if (c === '"') {
      add('');
      quoted = true;
      i++;
      while (i < s.length) {
        const d = s[i];
        if (d === '"' && !(ps && s[i + 1] === '"')) break;
        const r = substAt(s, i, sh, pairs);
        if (r && shell !== 'cmd') takeSubst(r);
        else if (d === '"') { add('"'); i += 2; } else if (d === esc && esc !== '^') {
          const n = s[i + 1];
          if (sh && !'"\\$`\n'.includes(n ?? '')) { add(d); i++; } else { if (n !== '\n') { add(n ?? ''); escd ||= ps && n !== undefined; } i += 2; }
        } else { dyn ||= dynamic(d, shell); add(d); i++; }
      }
      i++;
      continue;
    }
    if (sh && c === '$' && s[i + 1] === '{' && s[i - 1] !== '$') { // `${`, not the `{` after `$$`
      param++;
      add('${');
      dyn = true;
      i += 2;
      continue;
    }
    if (shell !== 'cmd' && (c === '$' || (sh && c === '`'))) {
      const r = substAt(s, i, sh, pairs);
      if (r) { takeSubst(r, true); continue; }
    }
    if (sh && (c === '<' || c === '>') && s[i + 1] === '(') {
      const e = closeParen(s, i + 2);
      add(s.slice(i, e + 1));
      dyn = true;
      cur.subs.push(s.slice(i + 2, e));
      i = e + 1;
      continue;
    }
    const op = (sh ? /^(?:&>>|&>|<<<|<<-|<<|<>|>>|>\||>&|<&|<|>)/ : /^(?:>>|>&|<|>)/).exec(s.slice(i, i + 3));
    if (op) {
      if (/^\d+$/.test(word ?? '') && !quoted) word = null; // the fd of `2>`
      push();
      redir = op[0];
      i += op[0].length;
      continue;
    }
    if (s.startsWith('&&', i) || s.startsWith('||', i)) { end(s.slice(i, i + 2)); i += 2; continue; }
    if (c === ';' || c === '|' || c === '&' || (sh && (c === '(' || c === ')'))) {
      // A `(` glued to a word opens an array or a pattern, not a group, unless the word is a reserved one or the name of a
      // definition, or the `()` is empty. Read before end() takes the word.
      EMPTY_PARENS.lastIndex = i;
      const glued = sh && c === '(' && word !== null
        && !(cur.lead > cur.words.length || (cur.lead === cur.words.length && GROUP_AFTER.has(word)) || word === 'in' || (!word.endsWith('=') && EMPTY_PARENS.test(s)));
      end(c);
      if (c === ')' && cond === parens) cond = null; // a `)` nothing opened since: that `[[` was the pattern of a `case`
      if (c === '(') parens++; else if (c === ')' && parens > 0) parens--;
      if (c === '(' && !param && (inert || glued)) inert++;
      // the word after an array or a pattern is an argument
      else if (c === ')' && !param && inert && !--inert) cur.lead = -1;
      i++;
      continue;
    }
    if (grouped && c === '(') {
      PS_KILL.lastIndex = i;
      cur.kill ||= PS_KILL.test(s);
      // `(` right after a name, in a word that is a value, is a method call or an attribute: it opens no group
      if (pairs.has(i) && !(word !== null && /\w/.test(s[i - 1]) && /^['"$@([]/.test(s[began]))) {
        if (word !== null && !cur.words.length && !redir && !group && !valueAt(began)) push(); // `(` ends a command name
        const close = pairs.get(i);
        const from = (word ?? '').length;
        const text = s.slice(i + 1, close);
        add(s.slice(i, close + 1));
        dyn = true;
        cur.subs.push({ group: text.replace(PS_FOREACH, '') }); // `foreach ($x in <command line>)`
        group = { from, to: word.length, text };
        i = close + 1;
        continue;
      }
    }
    // In a group, `$x =` and the key of a hash entry are not the command: what follows the `=` is read on its own
    if (inGroup && c === '=' && s[i - 1] !== '=') {
      const count = cur.words.length + (word === null ? 0 : 1);
      const operator = count === 2 ? word ?? cur.words[1] : ''; // the `+` of `$x +=`; tested only when short
      if (count === 1 || (operator.length > 0 && operator.length < 3 && /^[-+*/%?]+$/.test(operator))) {
        const lead = s[cur.words.length ? cur.at[0] : began];
        if (blocks.at(-1) === 'hash' || lead === '$' || lead === '[') {
          cur = { ...blank(), subs: cur.subs, after: cur.after };
          word = null;
          quoted = false;
          dyn = false;
          cuts = [];
          escd = false;
          group = null;
          i++;
          continue;
        }
      }
    }
    // `@{` opens a hash literal in a group, whose keys are not commands, and a value in a class body
    if (grouped && c === '{' && s[i - 1] === '@' && (inGroup || blocks.at(-1) === 'class')) {
      word = word?.slice(0, -1) || null;
      end();
      blocks.push(inGroup ? 'hash' : 'class');
      i++;
      continue;
    }
    // In a class the `}` of `@{ }` or `${name}` must not close the body around it, so their `{` repeats that body on the stack
    if (grouped && c === '{' && (s[i - 1] === '@' || s[i - 1] === '$') && inClass()) blocks.push(blocks.at(-1));
    if (ps && c === '{' && s[i - 1] !== '$' && s[i - 1] !== '@') { end(); blocks.push(classNext ? 'class' : inClass() ? 'member' : 'code'); classNext = ''; i++; continue; }
    if (ps && c === '}' && blocks.length) { end(); blocks.pop(); classNext = ''; i++; continue; }
    if (ps && c === ',') cuts.push((word ?? '').length);
    if (param && c === '}') param--;
    dyn ||= dynamic(c, shell);
    add(c);
    i++;
  }
  end();
  // the header itself, or the command after its `()` or line break: the one that holds the words nothing reads
  if (loops.size) for (const c of cmds) c.loop = c.at.some((a) => loops.has(a));
  return cmds;
}

const fail = (out, why) => { out.unknown ??= why; return []; };

// What a command runs besides itself: [{ text, shell }] to parse next.
function unwrap({ argv, name, heredocs, redirects }, out) {
  const args = argv.slice(1);
  if (SHELLS.has(name)) {
    let i = 0;
    for (; i < args.length && /^[-+]/.test(args[i]); i++) {
      if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(args[i])) return args[i + 1] === undefined ? fail(out, `${name} -c has no script`) : [{ text: args[i + 1], shell: 'sh' }];
      if (/^[-+]o$|^--(rcfile|init-file)$/.test(args[i])) i++;
    }
    if (i < args.length) return [];
    // no script file: stdin is the script, a heredoc or a here-string
    return [...heredocs, ...redirects.filter((r) => r.op === '<<<').map((r) => r.target)].map((text) => ({ text, shell: 'sh' }));
  }
  if (name === 'eval') return [{ text: args.join(' '), shell: 'sh' }];
  if (name === 'powershell' || name === 'pwsh') {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (!a.startsWith('-')) return [{ text: args.slice(i).join(' '), shell: 'powershell' }]; // a command without -Command
      if (isParam(a, 'command', 1)) return args[i + 1] === undefined ? fail(out, `${name} -Command has no script`) : [{ text: args.slice(i + 1).join(' '), shell: 'powershell' }];
      if (isParam(a, 'encodedcommand', 1) || a.toLowerCase() === '-ec') {
        const text = /^[A-Za-z0-9+/]+={0,2}$/.test(args[i + 1] ?? '') ? Buffer.from(args[i + 1], 'base64').toString('utf16le') : '';
        return text && !text.includes('\ufffd') ? [{ text, shell: 'powershell' }] : fail(out, `${name} -EncodedCommand cannot be decoded`);
      }
      if (isParam(a, 'file', 1)) return [];
      if (PS_TAKES_ARG.test(a)) i++;
    }
    return [];
  }
  if (name === 'cmd') {
    const i = args.findIndex((a) => /^\/{1,2}[ck]$/i.test(a)); // Git Bash writes //c, since it rewrites a single /c as a path
    return i < 0 ? [] : [{ text: args.slice(i + 1).join(' '), shell: 'cmd' }];
  }
  if (name === 'find') {
    const inner = [];
    for (let i = 1; i < argv.length; i++) {
      if (!/^-(exec|execdir|ok|okdir)$/.test(argv[i])) continue;
      let j = i + 1;
      while (j < argv.length && argv[j] !== ';' && argv[j] !== '+') j++;
      inner.push({ text: argv.slice(i + 1, j).map(quote).join(' '), shell: 'sh' });
      i = j;
    }
    return inner;
  }
  return [];
}

// `wsl [-d <distro>] -e|--exec <program> <args...>`: the one form of wsl that starts the program itself, with no Linux shell
// between, so its words are the program's own argv. Any other first word (`--`, `-u`, `--cd`, a bare program, a missing value)
// goes through a shell this parser cannot read. The words up to and including the program must be plain: literal and made only of
// WSL_WORD characters, so nothing the outer shell could expand, drop or rewrite before wsl sees it (PowerShell 5.1 drops `@()`,
// `@args`, `$null` and empty words from a native call, and removes `--%`); the program also must not start with `-` (it would be an
// option of wsl). An empty word or a PowerShell `--%` word anywhere after the program shifts its arguments the same way, so it is
// not read either. A word up to the program that held a PowerShell backtick escape (`escd[i]`) is not read: PowerShell 5.1 turns an
// escaped `0 into a NUL and cuts the native command line there, so wsl gets fewer words and opens a Linux shell, while the word
// itself still looks plain; a backtick after the program is left alone, as for a native command. Returns { at, distro } (at = index
// of the program in argv) or null.
const WSL_WORD = /^[A-Za-z0-9_.\/\\:+~=-]+$/;
function wslExec(argv, literal, shell, escd) {
  if (argv.some((w) => w === '' || (shell === 'powershell' && w === '--%'))) return null;
  let i = 1;
  let distro = null;
  if (argv[i] === '-d' || argv[i] === '--distribution') {
    if (!literal[i + 1] || !/^[\w.-]+$/.test(argv[i + 1])) return null;
    distro = argv[i + 1];
    i += 2;
  }
  if (!((argv[i] === '-e' || argv[i] === '--exec') && argv[i + 1] !== undefined && !argv[i + 1].startsWith('-'))) return null;
  for (let j = 1; j <= i + 1; j++) if (!literal[j] || !WSL_WORD.test(argv[j]) || (shell === 'powershell' && escd[j])) return null;
  return { at: i + 1, distro };
}

function handle(raw, shell, depth, via, out, wsl) {
  const argv = raw.words.slice();
  const env = {};
  const keywords = [];
  let unreadable = Boolean(raw.unreadable); // a literal list that cannot be read
  for (;;) {
    const [w, opt] = argv;
    if (shell !== 'sh' || w === undefined) break;
    if (KEYWORDS.has(w)) keywords.push(argv.shift());
    else if (ASSIGN.test(w)) { const [k, ...v] = argv.shift().split('='); env[k] = v.join('='); } else if (PASS.has(w)) {
      if (w === 'command' && /^-[vV]$/.test(opt ?? '')) break;
      if (opt?.startsWith('-')) { out.unknown ??= `${w} with an option cannot be read`; unreadable = true; break; }
      argv.shift();
    } else break;
  }
  if (argv.length) {
    const name = argv[0].replace(/^.*[\\/]/, '').toLowerCase().replace(/\.(exe|cmd|bat|com)$/, '');
    const skip = raw.words.length - argv.length; // env prefixes and keywords were dropped from the front
    const literal = raw.lit.slice(skip);
    // WSLENV on the wsl command itself can carry any variable (GIT_DIR ...) into Linux, so that wsl is not read either.
    const exec = name === 'wsl' && !Object.keys(env).some((k) => k.toUpperCase() === 'WSLENV') ? wslExec(argv, literal, shell, raw.esc.slice(skip)) : null;
    const cannot = UNREADABLE.has(name) || (name === 'wsl' && !exec);
    // a definition whose body starts among the words of this command, after `function` and the name
    const defines = argv.length > 2 && argv[0] === 'function' && Boolean(raw.fns?.has(raw.at?.[skip]));
    // a body `for x do cmd` / `select x do cmd`, whose first command is not read, or a definition nested past the depth limit
    const unread = Boolean(raw.loop) || (defines && out.nest >= MAX_DEPTH);
    const cmd = { argv, name, env, redirects: raw.redirects, heredocs: raw.heredocs, depth, shell, via, sub: raw.sub || depth > 0, literal, cuts: raw.cuts.slice(skip), op: raw.op, keywords, wsl: wsl ?? null, unreadable: unreadable || dynamic(argv[0], shell) || cannot || unread };
    out.commands.push(cmd);
    if (unread) out.unknown ??= 'a function definition cannot be read';
    else if (defines) readBody(raw, skip + 2, shell, depth, via, out, wsl);
    if (dynamic(argv[0], shell)) out.unknown ??= 'the command name is built at run time';
    else if (cannot) out.unknown ??= `${name} runs a command line that cannot be read`;
    else if (exec) {
      // The program runs inside WSL with the words as they were read, and gets the line's heredocs (wsl passes its stdin on). The
      // redirects and substitutions of the line stay with the wsl command: the Windows shell runs them. In PowerShell the
      // word flags and comma cuts come from PowerShell's own reading of the line.
      if (depth + 1 > MAX_DEPTH) out.unknown ??= `commands nested more than ${MAX_DEPTH} levels deep`;
      else handle({ words: argv.slice(exec.at), lit: literal.slice(exec.at), cuts: cmd.cuts.slice(exec.at), esc: raw.esc.slice(skip + exec.at), sub: true, redirects: [], heredocs: raw.heredocs, subs: [], op: raw.op }, 'sh', depth + 1, 'wsl', out, { distro: exec.distro });
    } else for (const item of unwrap(cmd, out)) walk(item.text, item.shell, depth + 1, name, out, wsl);
  }
  for (const sub of raw.subs) walk(sub.group ?? sub, shell, depth + 1, 'subst', out, wsl, sub.group !== undefined);
}

// Reads the words of a definition's header from `from` on as the first command of its body, into `out.hidden`. Its substitutions
// were read with the header. The depth is counted from the header's: the command listed before it does not run it.
function readBody(raw, from, shell, depth, via, out, wsl) {
  const [words, lit, cuts, esc, at] = [raw.words, raw.lit, raw.cuts, raw.esc, raw.at].map((list) => list.slice(from));
  const { commands } = out;
  const start = out.hidden.length;
  out.commands = out.hidden;
  out.nest++;
  handle({ ...raw, words, lit, cuts, esc, at, subs: [] }, shell, depth, via, out, wsl);
  out.nest--;
  out.commands = commands;
  if (commands !== out.hidden) for (const c of out.hidden.slice(start)) c.depth -= depth;
}

function walk(text, shell, depth, via, out, wsl, inGroup) {
  if (depth > MAX_DEPTH) { out.unknown ??= `commands nested more than ${MAX_DEPTH} levels deep`; return; }
  for (const raw of split(text, shell, out.groups, inGroup)) handle(raw, shell, depth, via, out, wsl);
}

// What the group reading adds to the first one, marked. A command the first one already lists (same words, redirects and place
// it runs) is not listed again. A folder move never is: a guard follows every `cd` it sees, so one seen twice, or only here,
// would move the folder it judges in.
function added(first, grouped) {
  const key = (c) => JSON.stringify([c.argv, c.env, c.redirects, c.heredocs, c.shell, c.wsl, c.unreadable]);
  const seen = new Map();
  for (const c of first) seen.set(key(c), (seen.get(key(c)) ?? 0) + 1);
  return grouped.filter((c) => {
    const k = key(c);
    if (!seen.get(k)) return !PS_MOVES.has(c.name);
    seen.set(k, seen.get(k) - 1);
    return false;
  }).map((c) => ({ ...c, grouped: true }));
}

export function parse(command, shell = 'sh', groups = true) {
  const read = (withGroups) => {
    const out = { groups: withGroups, commands: [], hidden: [], nest: 0, unknown: null };
    walk(typeof command === 'string' ? command : '', shell, 0, '', out, null);
    return out;
  };
  let { commands, hidden, unknown } = read(false);
  if (groups && (shell === 'powershell' || commands.concat(hidden).some((c) => c.shell === 'powershell'))) {
    const again = read(true);
    commands = commands.concat(added(commands, again.commands));
    hidden = hidden.concat(added(hidden, again.hidden));
  }
  return { hatch: parseHatch(command), commands: commands.concat(hidden), unknown };
}
