// Shell command parser for the guard hooks. It does not run or expand anything: it splits a command line into simple
// commands the way bash, PowerShell and cmd would, and looks inside the wrappers that run another command line
// (bash -c, eval, $( ), backticks, heredoc bodies, powershell -Command / -EncodedCommand, cmd /c, find -exec,
// wsl [-d <distro>] --exec <program> <args...>).
//
//   parse(command, shell = 'sh')  // shell: 'sh' | 'powershell' | 'cmd'
//   -> { hatch, commands, unknown }
//   hatch    = { rule, reason } read from line 1 only, or null (see guard-core parseHatch)
//   commands = [{ argv, name, env, redirects: [{ op, target }], heredocs: [body], depth, shell, via, sub, literal, cuts, op, keywords, wsl, unreadable }]
//              name = lowercase program name without folder or .exe/.cmd/.bat/.com; depth = how many wrappers deep;
//              via = what unwrapped it ('' at top level, 'subst' for $( ) and backticks, else the wrapper's name);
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
// shortcut: variables are never expanded (a word keeps its raw text, `$HOME` included), `$'..'` quoting and PowerShell
// here-strings are read as plain words, and `bash <<EOF` is the only stdin-fed shell; upgrade when a corpus case needs it.
import { parseHatch } from './guard-core.mjs';

const MAX_DEPTH = 4;
const ASSIGN = /^[A-Za-z_]\w*=/;
const KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until', '!', '{', '}', 'fi', 'done', 'esac']);
const PASS = new Set(['env', 'command', 'exec', 'nohup', 'time', 'builtin']); // run the next command as it is
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'ash']);
// Programs that run another command line this parser cannot read.
const UNREADABLE = new Set(['xargs', 'sudo', 'su', 'doas', 'ssh', 'watch', 'timeout', 'nice', 'setsid', 'stdbuf', 'busybox', 'ionice', 'taskset', 'chroot', 'unbuffer', 'start', 'start-process', 'invoke-expression', 'iex', 'invoke-command', 'icm']);
const PS_TAKES_ARG = /^-(executionpolicy|ep|windowstyle|w|inputformat|outputformat|version|configurationname|workingdirectory|wd|psconsolefile|encodedarguments)$/i;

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

const blank = () => ({ words: [], lit: [], cuts: [], esc: [], sub: false, redirects: [], heredocs: [], subs: [], op: '' });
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
function substAt(t, j, sh) {
  if (t[j] === '$' && t[j + 1] === '(') {
    const end = closeParen(t, j + 2);
    return { raw: t.slice(j, end + 1), inner: t.slice(j + 2, end), next: end + 1, arith: t[j + 2] === '(' };
  }
  if (sh && t[j] === '`') {
    let k = j + 1;
    while (k < t.length && t[k] !== '`') k += t[k] === '\\' ? 2 : 1;
    return { raw: t.slice(j, k + 1), inner: t.slice(j + 1, k), next: k + 1, arith: false };
  }
  return null;
}

// Splits a command line into simple commands: { words, redirects, heredocs, subs } (subs = texts of $( ) and backticks).
function split(input, shell) {
  const s = input.replace(/\r\n?/g, '\n');
  const sh = shell === 'sh';
  const ps = shell === 'powershell';
  const esc = sh ? '\\' : ps ? '`' : '^';
  const cmds = [];
  const pending = []; // heredocs waiting for their body at the next newline
  let cur = blank();
  let word = null; // null: no word in progress ('' is a real empty word)
  let quoted = false;
  let redir = null;
  let braces = 0;
  let parens = 0; // ( ) groups the command is inside
  let piped = false; // the command before the `|` just read
  let dyn = false; // the word in progress holds something the shell would expand
  let cuts = []; // where the word in progress has an unquoted PowerShell comma
  let escd = false; // PowerShell only: a backtick escape consumed a character of the word in progress (quoted or not); read only by wslExec
  let i = 0;
  const add = (t) => { word = (word ?? '') + t; };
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
    }
    word = null;
    quoted = false;
    dyn = false;
    cuts = [];
    escd = false;
  };
  const end = (op = '') => {
    const pipe = op === '|';
    push();
    cur.op = op;
    cur.sub = parens > 0 || (sh && (piped || pipe)); // bash runs every part of a pipeline in a subshell
    piped = pipe;
    if (cur.words.length || cur.redirects.length) cmds.push(cur);
    cur = blank();
  };
  const takeSubst = (r) => { add(r.raw); dyn = true; if (!r.arith) cur.subs.push(r.inner); i = r.next; };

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
    if (c === '#' && !(shell === 'cmd') && word === null) { while (i < s.length && s[i] !== '\n') i++; continue; }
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
        const r = substAt(s, i, sh);
        if (r && shell !== 'cmd') takeSubst(r);
        else if (d === '"') { add('"'); i += 2; } else if (d === esc && esc !== '^') {
          const n = s[i + 1];
          if (sh && !'"\\$`\n'.includes(n ?? '')) { add(d); i++; } else { if (n !== '\n') { add(n ?? ''); escd ||= ps && n !== undefined; } i += 2; }
        } else { dyn ||= dynamic(d, shell); add(d); i++; }
      }
      i++;
      continue;
    }
    if (shell !== 'cmd' && (c === '$' || (sh && c === '`'))) {
      const r = substAt(s, i, sh);
      if (r) { takeSubst(r); continue; }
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
      end(c);
      if (c === '(') parens++; else if (c === ')' && parens > 0) parens--;
      i++;
      continue;
    }
    if (ps && c === '{' && s[i - 1] !== '$' && s[i - 1] !== '@') { end(); braces++; i++; continue; }
    if (ps && c === '}' && braces > 0) { end(); braces--; i++; continue; }
    if (ps && c === ',') cuts.push((word ?? '').length);
    dyn ||= dynamic(c, shell);
    add(c);
    i++;
  }
  end();
  return cmds;
}

const fail = (out, why) => { out.unknown ??= why; return []; };

// What a command runs besides itself: [{ text, shell }] to parse next.
function unwrap({ argv, name, heredocs }, out) {
  const args = argv.slice(1);
  if (SHELLS.has(name)) {
    let i = 0;
    for (; i < args.length && /^[-+]/.test(args[i]); i++) {
      if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(args[i])) return args[i + 1] === undefined ? fail(out, `${name} -c has no script`) : [{ text: args[i + 1], shell: 'sh' }];
      if (/^[-+]o$|^--(rcfile|init-file)$/.test(args[i])) i++;
    }
    return i >= args.length ? heredocs.map((text) => ({ text, shell: 'sh' })) : []; // no script file: stdin is the script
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
    const i = args.findIndex((a) => /^\/[ck]$/i.test(a));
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
  let unreadable = false;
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
    const cmd = { argv, name, env, redirects: raw.redirects, heredocs: raw.heredocs, depth, shell, via, sub: raw.sub || depth > 0, literal, cuts: raw.cuts.slice(skip), op: raw.op, keywords, wsl: wsl ?? null, unreadable: unreadable || dynamic(argv[0], shell) || cannot };
    out.commands.push(cmd);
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
  for (const sub of raw.subs) walk(sub, shell, depth + 1, 'subst', out, wsl);
}

function walk(text, shell, depth, via, out, wsl) {
  if (depth > MAX_DEPTH) { out.unknown ??= `commands nested more than ${MAX_DEPTH} levels deep`; return; }
  for (const raw of split(text, shell)) handle(raw, shell, depth, via, out, wsl);
}

export function parse(command, shell = 'sh') {
  const out = { hatch: parseHatch(command), commands: [], unknown: null };
  walk(typeof command === 'string' ? command : '', shell, 0, '', out, null);
  return out;
}
