// Worker-pane detection and the strict allowlist behind the worker-role rule of commit-guard and publish-guard. A hub session
// starts a worker pane with KAIZEN_ROLE=worker (and KAIZEN_PANE=<tag>) under a profile folder named .claude-worker. The rule is critical
// in both guards: it denies before the allowlist and the hatch. This module only reads the environment and the command text; it never
// runs anything and has no side effect at import.
//
//   workerPane(env?)             -> null (not a worker pane) or { trigger: 'role'|'config-dir', pane? }
//   workerCheck(command, shell)  -> null (nothing to say) or { decision: 'allow'|'deny', cls, head, kind }
//     cls  = fixed class word for the log: read-only, list-form, config-read, gh-read (an allowed line), non-literal, not-allowlisted
//     head = the git subcommand or gh group word (a fixed shape, never an argument or a path), else 'other'
//     kind = 'commit' | 'publish' | 'other': which hard rule a denied line belongs to (selects the deny text; a hint, never a decision)
//
// The rule, in a worker context only (threat model in hooks/lib/README.md):
//   R2  a command word of any segment that is not literal (an expansion, a glob, a quote, a group, a cast, a backslash escape) is denied;
//       a PowerShell statement that starts with a quoted string outside a group is a value, not a command word;
//   R3  any mention of git or gh in the raw line (git, git.exe, gh, gh.exe, git-<name>) is denied unless the WHOLE line is on the
//       allowlist; there is no counting and no judging of pieces;
//   R4  the allowlist is one read-only git or gh command, optionally behind a PowerShell `$name = `, an sh `MSYS_NO_PATHCONV=<letters or digits> `
//       or `wsl -d <distro> --exec` (or `-e`) prefix
//       and optionally followed by one inert pipe, with only plain or safely quoted arguments, every option read without its quotes;
//       or a line of listed commands: every command is a read-only git or gh command or one of the listed companions, and every word is
//       a plain literal word. Only inside such a line are letters after a dash inside a longer word (subagent-git) no mention;
//   R5  a line with no mention and literal command words gets nothing from this rule;
//   R7  an alias carrier is denied with or without a mention: a command that turns a word into a command (see aliasCarrier).
// The allow answer is an info row only: both guards run their own rules after it.
import path from 'node:path';
import { parse, gitArgs } from './shell-parse.mjs';

const PANE_TAG = /^[A-Za-z0-9._-]{1,64}$/;
const COMMIT_KIND = new Set(['commit', 'merge', 'revert', 'cherry-pick', 'am', 'commit-tree', 'rebase', 'pull']);
const PUBLISH_KIND = new Set(['push', 'send-pack']);
const HEAD = /^[a-z][a-z0-9-]{0,24}$/;
const base = (w) => String(w).replace(/^.*[\\/]/, '').toLowerCase().replace(/\.exe$/, '');
const head = (w) => (HEAD.test(w ?? '') ? w : 'other');

// A mention of git or gh in raw text: git, git.exe, gh, gh.exe or a dashed builtin (git-commit, git-receive-pack), bounded by the start
// or end of the text, white space, a quote, a path separator, a bracket, or one of @ ! $ = ; & | < > , and a backtick; also a - or : in
// front (${G:-git}) and a : after. So .git, .github, github.com, digit and gh-pages are not mentions, and a folder named git in a path is.
const EDGE = '\\s\'"/\\\\()\\[\\]{}@!$=;&|<>,\`';
const MENTION = new RegExp(`(?<![^${EDGE}\\-:])(?:git-[a-z][a-z-]*|git|gh)(?:\\.exe)?(?![^${EDGE}:])`, 'gi');
const mentions = (t) => (String(t).match(MENTION) ?? []).length;

export function workerPane(env = process.env) {
  let trigger = null;
  if (env.KAIZEN_ROLE === 'worker') trigger = 'role';
  else if (env.CLAUDE_CONFIG_DIR) {
    // the folder is judged after dot segments and trailing separators are resolved, so `.claude-worker/.` counts
    const folder = path.posix.normalize(String(env.CLAUDE_CONFIG_DIR).replace(/\\/g, '/')).replace(/\/+$/, '').split('/').pop();
    if (/^\.claude-worker$/i.test(folder)) trigger = 'config-dir';
  }
  if (!trigger) return null;
  // an opaque tag for the log: a value that is not a plain tag (or is empty) is logged as "invalid", never as typed
  return { trigger, ...(env.KAIZEN_PANE === undefined ? {} : { pane: PANE_TAG.test(env.KAIZEN_PANE) ? env.KAIZEN_PANE : 'invalid' }) };
}


// ---- R2: command words -------------------------------------------------------------------------------------------------------
const SH_START = new Set(['if', 'then', 'else', 'elif', 'while', 'until', 'do', '{', '!', 'time', '&&', '||']); // a command follows
const SH_NOT_START = new Set(['fi', 'done', 'esac', '}', 'in', 'for', 'select', 'case', 'function']);
// PowerShell: the statements that own a script block, and the words that carry a statement on after its block
const PS_STATEMENT = new Set(['if', 'elseif', 'else', 'while', 'for', 'foreach', 'switch', 'do', 'try', 'catch', 'finally', 'trap', 'function', 'filter', 'class', 'enum', 'data', 'begin', 'process', 'end', 'dynamicparam', 'clean']);
const PS_CONTINUES = new Set(['catch', 'finally', 'else', 'elseif', 'while', 'until']);
// these own a block only as named blocks: the first word of a script block, or right after another named block
const PS_NAMED = new Set(['begin', 'process', 'end', 'dynamicparam', 'clean']);
// R6: programs that start another program; every word after one of these must be literal, whatever the line mentions
const LAUNCHERS = new Set(['nice', 'nohup', 'timeout', 'xargs', 'env', 'sudo', 'doas', 'su', 'ssh', 'wsl', 'bash', 'sh', 'zsh', 'pwsh', 'powershell', 'cmd', 'start-process', 'invoke-expression', 'iex', 'call', 'time', 'stdbuf', 'chronic', 'eval', 'exec', 'command', 'builtin', 'source', '.', '&']);
// PowerShell: a word of quoted strings joined by commas ('a','b', or 'a', 'b' split at the space), each made only of characters that
// no program it reaches (bash, cmd, a native program) can expand, glob or split into a new word, and a backslash only in a string
// that starts with a Windows drive path. A Linux shell still drops a backslash (wsl without --exec), so workerCheck also reads the
// line with its backslashes removed when it looks for a mention.
const SAFE_QUOTED = /^,?(?:'[^']*'|"[^"]*")(?:,(?:'[^']*'|"[^"]*"))*,?$/;
const SAFE_BODY = /^(?:[A-Za-z]:\\[\w \\/.:=@,+#-]*|[\w ./:=@,+#-]*)$/;
// A backslash before the closing quote is read by PowerShell as an escaped quote when it hands the argument to a native program.
const safeQuoted = (w) => SAFE_QUOTED.test(w) && w.match(/'[^']*'|"[^"]*"/g).every((q) => !q.endsWith('\\' + q.at(-1)) && SAFE_BODY.test(q.slice(1, -1)));
const argLiteral = (w, ps) => (ps && safeQuoted(w)) || (!/[$`*?\[\]{}!"']|@\(/.test(w) && (ps || !w.includes('\\') || /^[A-Za-z]:[\\/]/.test(w)));
const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const PS_VAR = /^\$[A-Za-z_][\w:.]*$/;

// Is this raw command word built at run time? It holds $, a backtick, a glob character, a bracket or brace, a quote, a !, a backslash
// escape (outside a Windows drive path, and only for sh: a backslash is a path separator in PowerShell), or is a PowerShell -not.
function literalWord(w, shell, afterCall) {
  if (/[$`*?\[\]{}!"'@]/.test(w) || (w.startsWith('%') && w.length > 1)) return shell === 'powershell' && !afterCall && PS_VAR.test(w);
  if (shell === 'powershell' && /^-not$/i.test(w)) return false;
  if (shell !== 'powershell' && w.includes('\\') && !/^[A-Za-z]:[\\/]/.test(w)) return false;
  return true;
}

// Scans raw text for the command word of every segment; returns true when one is not literal. Quoted text is skipped, except for a
// substitution inside double quotes, which is scanned as its own line. When segs is an array, every command word is pushed to it as
// { cmd, args } (the raw words of its segment), up to the point where the scan stops.
function badCommandWord(text, shell, launchers = false, segs = null) {
  const ps = shell === 'powershell';
  let atStart = true;
  let afterCall = false;
  let expectOp = false;
  let word = '';
  const open = []; // the command position outside each open ( or backtick
  let launcher = false; // R6: the command word of this segment starts another program, so its words must be literal too
  let cur = null; // the segment that collects its words in segs
  let piped = false; // the next command word gets the output of an earlier command through a pipe
  const blocks = []; // each open brace: the segment that was collecting words outside it, and what the brace opened
  let afterPipe = false; // a | was the last token, so the pipe goes on across a newline
  let statement = false; // PowerShell: the next script block belongs to a statement, not to a command that takes it as an argument
  let closedStatement = false; // the last token closed the block of a statement: its keyword, or true
  let namedSlot = true; // PowerShell: a named block can start here
  let closedDo = false; // PowerShell: that block was the body of a do loop, whose while or until can follow, also on a later line
  const close = () => {
    const b = blocks.pop();
    cur = b?.cur ?? null;
    closedStatement = b?.statement || false;
    closedDo = closedStatement === 'do';
    namedSlot = PS_NAMED.has(closedStatement);
    launcher ||= !!b?.call; // the words after a block passed to & or . are arguments of that call
  };
  const openBlock = () => {
    const owner = statement !== 'param' && statement; // param owns no block
    namedSlot = !owner || owner === 'function' || owner === 'filter'; // a script block, not the body of a statement
    blocks.push({ cur, statement: owner, call: afterCall });
    statement = false;
    afterCall = false; // the block body has command positions and statements of its own
  };
  const end = () => {
    if (!word) return false;
    const w = word;
    word = '';
    afterPipe = false;
    const named = namedSlot;
    namedSlot = false;
    // the while or until of a do loop only introduces the condition that ends the loop, so a command can follow that )
    if (closedDo && /^(?:while|until)$/i.test(w)) { atStart = true; closedStatement = closedDo = false; return false; }
    // else, catch and the like after a statement block are not a command: the same statement goes on
    if (closedStatement && PS_CONTINUES.has(w.toLowerCase())) { atStart = false; statement = true; }
    // only another named block can follow a named block: any other word there is not a command
    else if (PS_NAMED.has(closedStatement) && !PS_NAMED.has(w.toLowerCase())) atStart = false;
    closedStatement = closedDo = false;
    if (!atStart) {
      if (ps && w === '}') { close(); return false; } // a closing brace ends a block: it is not an argument of the command before it
      if (expectOp) {
        expectOp = false;
        const op = /^[+\-*\/%]?=(.*)$/s.exec(w);
        if (op) {
          atStart = true;
          if (op[1]) { word = op[1]; return end(); } // glued to the operator: the right-hand side starts here
        }
      }
      cur?.args.push(w);
      if (ps && w === '{') { openBlock(); atStart = true; piped = false; } // a script block starts a command position of its own
      return launchers && launcher && !argLiteral(w, ps);
    }
    cur = null;
    if (!ps && SH_START.has(w)) return false;
    if (ps && w === '.') { afterCall = true; launcher = true; return false; } // dot-sourcing: the next word is a command
    if (ps && w === '{') { piped = false; openBlock(); return false; }
    if (ps && w === '}') { close(); return false; } // a lone closing brace (an empty block, or one that follows ;) is not a command word
    if (ps && !afterCall && /^:\w+$/.test(w)) return false; // a loop label: the statement follows
    if (ps) {
      const kw = w.toLowerCase();
      // behind & or a pipe, foreach, param and the like are commands
      statement = !afterCall && !piped && (PS_NAMED.has(kw) ? named : kw === 'param' || PS_STATEMENT.has(kw)) && kw;
    }
    if (ps && (w === 'if' || w === 'else' || w === 'elseif' || w === 'while' || w === 'foreach')) return false;
    if (!ps && SH_NOT_START.has(w)) { atStart = false; return false; }
    if (!ps && ASSIGN.test(w)) return false;
    if (!ps && (w === '[' || w === '[[')) { atStart = false; return false; }
    if (ps) {
      const m = /^(\$[A-Za-z_][\w:.]*)[+\-*\/%]?=(.*)$/.exec(w);
      if (m) { word = m[2]; return end(); }
      if (PS_VAR.test(w) && !afterCall) { atStart = false; expectOp = true; return false; }
      // a statement that starts with a quoted string is a value: PowerShell runs a quoted name only after & or . (a $( ) inside
      // double quotes was already scanned as its own line). Only outside a group: a grouped value is an argument of the command
      // around it (Start-Process ("gi"+"t") push), so it must stay literal.
      if (!afterCall && !open.length && (w[0] === '"' || w[0] === "'")) { atStart = false; return false; }
    }
    if (segs) segs.push(cur = { cmd: w, args: [], piped });
    const lit = literalWord(w, shell, afterCall);
    if (launchers && LAUNCHERS.has(base(w))) launcher = true;
    atStart = false;
    afterCall = false;
    return !lit;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" ) { const e = text.indexOf("'", i + 1); word += text.slice(i, e < 0 ? text.length : e + 1); i = e < 0 ? text.length : e; continue; }
    if (ch === '"') {
      let j = i + 1;
      word += '"';
      for (; j < text.length && text[j] !== '"'; j++) {
        if (text[j] === (ps ? '`' : '\\')) { word += text.slice(j, j + 2); j++; continue; }
        if (text[j] === '$' && text[j + 1] === '(') {
          let depth = 1;
          let k = j + 2;
          for (; k < text.length && depth > 0; k++) { if (text[k] === '(') depth++; else if (text[k] === ')') depth--; }
          if (badCommandWord(text.slice(j + 2, k - 1), shell, launchers, segs)) return true;
          word += text.slice(j, k);
          j = k - 1;
          continue;
        }
        if (!ps && text[j] === '`') {
          const e = text.indexOf('`', j + 1);
          const stop = e < 0 ? text.length : e;
          if (badCommandWord(text.slice(j + 1, stop), shell, launchers, segs)) return true;
          word += text.slice(j, stop + 1);
          j = stop;
          continue;
        }
        word += text[j];
      }
      word += '"';
      i = j;
      continue;
    }
    if (ps && ch === '<' && text[i + 1] === '#' && !word) { const e = text.indexOf('#>', i + 2); i = e < 0 ? text.length : e + 1; continue; } // a block comment
    if (ch === '#' && !word) { const e = text.indexOf('\n', i); i = e < 0 ? text.length : e - 1; continue; }
    if (ch === '\\' && !ps && i + 1 < text.length) { word += text.slice(i, i + 2); i++; continue; }
    if (ps && ch === '`') {
      // a backtick before a newline continues the line, so it is white space; glued to a word, the newline is part of that word
      const eol = word ? 0 : text[i + 1] === '\n' ? 1 : text[i + 1] === '\r' && text[i + 2] === '\n' ? 2 : 0;
      if (eol) { i += eol; continue; }
      word += text.slice(i, i + 2); i++; continue;
    }
    if (/[ \t\r]/.test(ch)) { if (end()) return true; continue; }
    if (/[;|\n(){}]/.test(ch) || (!ps && ch === '`') || (ch === '&')) {
      if ((ch === '(') && /(?:@|!)$/.test(word)) { // @(...) and !(...) in front of a command
        if (cur && !atStart) cur.args.push(word); // still an argument of the command around it, so Get-Command @($n) is seen
        return true;
      }
      if (ch === '{' || ch === '}') {
        // a lone { or } is a block keyword; inside an sh word it is a brace expansion and stays part of the word. In PowerShell a { after a
        // word (q{, -Process:{, {},{) opens a script block, unless the word is @ or $ (a hash literal, ${name}); a } closes the block, unless
        // the word holds an open @{ or ${.
        if (word) {
          // a brace of @{ or ${ is kept on the stack too, so its } never closes the script block around it
          const unclosed = (word.match(/\{/g) ?? []).length > (word.match(/\}/g) ?? []).length;
          if (!ps) { word += ch; continue; }
          if (ch === '{' && /[@$]$/.test(word)) { blocks.push({ cur, value: true }); word += ch; continue; }
          if (ch === '}' && unclosed && blocks.at(-1)?.value) { blocks.pop(); word += ch; continue; }
          if (end()) return true;
        }
        if (ch === '{') { word = '{'; if (end()) return true; continue; }
        word = '}'; if (end()) return true;
        atStart = !!closedStatement; // a statement ends with its block, so a new command can follow on the same line
        if (atStart) { launcher = false; piped = false; expectOp = false; }
        continue;
      }
      if (end()) return true;
      closedStatement = false;
      if (ch !== '\n') closedDo = false;
      if (ps && ch === '(' && afterCall && atStart) return true; // & or . followed by a group: the invoked command is not a literal name
      if (ch === '(' || (!ps && ch === '`')) {
        if (!ps && ch === '`' && open.at(-1)?.bt) { const o = open.pop(); atStart = o.atStart; cur = o.cur; piped = o.piped; continue; } // the closing backtick
        // a substitution that is itself the command word builds the command at run time
        if (!ps && ch === '`' && atStart) return true;
        if (cur && !atStart && ch === '(') cur.args.push('('); // a group in an argument position is part of that argument
        open.push({ atStart, bt: ch === '`', cur, piped, statement });
        statement = false;
        piped = false;
        atStart = true;
        expectOp = false;
        continue;
      }
      if (ch === ')') {
        const o = open.pop();
        const param = o?.statement === 'param'; // the ) of a param block ends it, so a command can follow
        atStart = !o || o.atStart || param;
        if (o) cur = o.cur;
        piped = o ? o.piped : false;
        statement = !param && (o?.statement || false);
        namedSlot ||= param;
        expectOp = false;
        continue;
      }
      if (ch !== '\n') statement = false; // the condition and the block of a statement can sit on two lines
      atStart = true;
      expectOp = false;
      launcher = ps && ch === '&' && text[i + 1] !== '&';
      afterCall = launcher;
      if (blocks.length) blocks.at(-1).call = false; // a command ended inside the invoked block: the words after it are not checked
      // a single | pipes into the next command; the call operator & keeps the pipe; anything else starts a new pipeline
      const single = text[i + 1] !== ch;
      if (ch === '|') { piped = single; afterPipe = single; } else if (ch === '&' && ps && single) { /* the call operator keeps the pipe */ } else if (ch === '\n' && ps && afterPipe) { /* a trailing | goes on in the next line */ } else { piped = false; afterPipe = false; }
      if ((ch === '&' || ch === '|') && text[i + 1] === ch) i++;
      continue;
    }
    word += ch;
  }
  return end();
}

// ---- R7: alias carriers --------------------------------------------------------------------------------------------------------
// A command that turns a word into a command lets a literal-looking name run git: PowerShell Set-Alias and friends, anything that
// names the alias: or function: drive, a drive made on the Alias or Function provider (New-PSDrive), a Get-Command that resolves a glob
// (g?t.exe), takes an argument built at run time (a variable, a group, a splat) or receives pipeline input and, in sh, alias with a
// definition, hash -p (also behind builtin or command) and the BASH_CMDS and BASH_ALIASES tables.
const ALIAS_CMDS = new Set(['set-alias', 'new-alias', 'sal', 'nal', 'import-alias', 'ipal']);
const ALIAS_DRIVE = /(?<![\w.-])(?:alias|function):/i; // also behind a provider prefix (Microsoft.PowerShell.Core\alias:q) and in ${function:q}
const cmdName = (w) => String(w).replace(/^.*[\\/]/, '');
const DRIVE_CMDS = new Set(['new-psdrive', 'ndr', 'mount']);
const DRIVE_PARAMS = ['name', 'psprovider', 'root', 'description', 'scope', 'credential'];
const DRIVE_POSITIONAL = ['name', 'psprovider', 'root', 'description'];
// common parameters that take a value, by full name and by alias; one of them never shifts the positional slots
const COMMON_VALUE = ['erroraction', 'warningaction', 'informationaction', 'errorvariable', 'warningvariable', 'informationvariable', 'outvariable', 'outbuffer', 'pipelinevariable'];
const COMMON_ALIAS = new Set(['ea', 'wa', 'infa', 'ev', 'wv', 'iv', 'ov', 'ob', 'pv']);
const PROVIDER_NAME = /^(?:[A-Za-z][\w.]*\\)?[A-Za-z]\w*$/;
const unquoted = (a) => (/^(['"])[^'"$`]*\1$/.test(a) ? a.slice(1, -1) : a);
// an argument that names the Alias or Function provider, also as -PSProvider:Alias or behind a module prefix
const aliasProvider = (a) => /^(?:[\w.]+\\)?(?:alias|function)$/i.test(unquoted(a).replace(/^-[A-Za-z]+:/, ''));
// New-PSDrive, ndr and mount: true when a word names the Alias or Function provider, a splat could supply it, or the provider is not a plain name
function psDriveCarrier(args) {
  const bound = new Set();
  const positional = [];
  const given = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('@') || aliasProvider(a)) return true;
    const m = /^-([A-Za-z]+)(?::(.*))?$/s.exec(a);
    if (!m) { positional.push(a); continue; }
    const n = m[1].toLowerCase();
    const p = DRIVE_PARAMS.find((d) => d.startsWith(n));
    if (!p) {
      if (!m[2] && (COMMON_ALIAS.has(n) || COMMON_VALUE.some((c) => c.startsWith(n)))) i++; // -ErrorAction 0: skip its value
      continue; // otherwise a switch such as -Persist
    }
    bound.add(p);
    const v = m[2] || args[++i]; // -PSProvider: Alias takes the next word
    if (p === 'psprovider') given.push(v);
  }
  const free = DRIVE_POSITIONAL.filter((d) => !bound.has(d));
  positional.forEach((a, k) => { if (free[k] === 'psprovider') given.push(a); });
  return given.some((v) => v === undefined || aliasProvider(v) || !PROVIDER_NAME.test(unquoted(v)));
}
// sh: alias with a definition and hash -p, also behind builtin or command (and their options)
function shAliasCarrier(cmd, args) {
  let c = cmdName(cmd);
  let a = args;
  while (c === 'builtin' || c === 'command') {
    const i = a.findIndex((w) => !w.startsWith('-'));
    if (i < 0) return false;
    c = cmdName(a[i]);
    a = a.slice(i + 1);
  }
  return (c === 'alias' && a.some((w) => w.includes('='))) || (c === 'hash' && a.some((w) => /^["']?-[A-Za-z]*p/.test(w)));
}
function aliasCarrier(text, shell) {
  const ps = shell === 'powershell';
  if (ps && ALIAS_DRIVE.test(text.replace(/`/g, ''))) return true; // a PowerShell backtick escape (al`ias:) is read as the letter
  if (!ps && /BASH_(?:CMDS|ALIASES)/.test(text)) return true; // the tables behind hash and alias, written directly
  const segs = [];
  badCommandWord(text, shell, false, segs);
  return segs.some(({ cmd, args, piped }) => {
    const c = cmdName(cmd);
    if (ps) return ALIAS_CMDS.has(c.toLowerCase()) || (DRIVE_CMDS.has(c.toLowerCase()) && psDriveCarrier(args)) || (/^(?:get-command|gcm)$/i.test(c) && (piped || args.some((a) => /[*?\[$`(){}@]/.test(a))));
    return shAliasCarrier(cmd, args);
  });
}

// ---- R4: the allowlist -------------------------------------------------------------------------------------------------------
const PLAIN = /^[A-Za-z0-9._/:=@~^,+%#-]+$/;
const WIN_PATH = /^[A-Za-z]:[\\/][^\s;&|<>()$`*?\[\]{}'"]*$/;
const GIT_SIMPLE = new Set(['status', 'log', 'diff', 'show', 'rev-parse', 'ls-files', 'blame', 'describe', 'shortlog', 'cat-file', 'ls-tree', 'merge-base']);
const GH_READ = { pr: ['view', 'list', 'diff', 'checks', 'status'], issue: ['view', 'list', 'status'], run: ['view', 'list'], repo: ['view'], release: ['view', 'list'] };
const INERT = new Set(['head', 'tail', 'grep', 'wc', 'sort', 'uniq', 'findstr', 'select-string']);
// long options git accepts by unique prefix, and the ones that write a file or start a program
const FORBIDDEN_LONG = ['--output', '--open-files-in-pager', '--ext-diff', '--textconv', '--filters', '--show-signature', '--exec', '--upload-pack'];
const FORMAT_LONG = ['--format', '--pretty', '--group'];
const API_WRITE_LONG = ['--method', '--field', '--raw-field', '--input'];
const INERT_RISK_LONG = ['--output', '--compress-program'];

const prefixOf = (list, a) => { const n = a.split('=')[0]; return n.startsWith('--') && n.length >= 3 && list.some((f) => f.startsWith(n)); };

// Words split on spaces and tabs outside quotes. A quote must open a word and close it; null when the line is not made of such words.
function tokens(part) {
  const out = [];
  let i = 0;
  while (i < part.length) {
    if (part[i] === ' ' || part[i] === '\t') { i++; continue; }
    let j = i;
    if (part[i] === "'" || part[i] === '"') {
      const e = part.indexOf(part[i], i + 1);
      if (e < 0) return null;
      j = e + 1;
      if (j < part.length && part[j] !== ' ' && part[j] !== '\t') return null;
    } else {
      for (; j < part.length && part[j] !== ' ' && part[j] !== '\t'; j++) {
        if (part[j] !== "'" && part[j] !== '"') continue;
        // only `--option=` may be glued to a quoted string
        if (!/^--?[A-Za-z][A-Za-z0-9-]*=$/.test(part.slice(i, j))) return null;
        const e = part.indexOf(part[j], j + 1);
        if (e < 0) return null;
        j = e;
        if (j + 1 < part.length && part[j + 1] !== ' ' && part[j + 1] !== '\t') return null;
      }
    }
    out.push(part.slice(i, j));
    i = j;
  }
  return out;
}

// the word the program receives: the shell removes the quotes of a whole word, or of a value glued to --option=
const bare = (w) => w.replace(/^((?:--?[A-Za-z][A-Za-z0-9-]*=)?)(['"])(.*)\2$/s, '$1$3');
// the words of a command as the program receives them: PowerShell 5.1 also drops an empty one, so the word after it moves up (and
// behind wsl it is taken as dropped too)
const received = (words, drops) => words.map(bare).filter((w) => !drops || w !== '');

// A plain word or a Windows path, or a quoted string that holds none of $ ` ( ) ; & | a newline (nor a backslash in double quotes) and
// no mention.
function argOk(tok, ps) {
  // unquoted, these reach the program as other words than written: a control character (PowerShell splits at U+0085), in sh a
  // backslash at the end (it joins what follows), in PowerShell an array (a comma) or a splat (a leading @), which can vanish
  if (!/['"]/.test(tok) && (/[\x00-\x1f\x7f-\x9f]/.test(tok) || (ps ? tok.includes(',') || tok.startsWith('@') : tok.endsWith('\\')))) return false;
  if (PLAIN.test(tok) || WIN_PATH.test(tok)) return !tok.startsWith('#'); // a word that starts with # is a comment
  const glued = /^--?[A-Za-z][A-Za-z0-9-]*=(?=['"])/.exec(tok);
  const quoted = glued ? tok.slice(glued[0].length) : tok;
  const q = quoted[0];
  if ((q !== "'" && q !== '"') || quoted.length < 2 || quoted.at(-1) !== q) return false;
  const body = quoted.slice(1, -1);
  if (ps && q === "'" && body.includes('"')) return false; // PowerShell re-quotes a native argument: a double quote inside single quotes can split it
  if (ps && body.endsWith('\\')) return false; // and a backslash before the closing quote can be read as an escaped quote that merges the next words
  return !body.includes(q) && !/[$`();&|\n\r]/.test(body) && !(q === '"' && body.includes('\\')) && !mentions(body);
}

// the short-option cluster with o or O (-o, -O, -iO, -no) writes a file or opens a pager in the commands this allowlist holds
const badGitOption = (a) => /^-[A-Za-z0-9]*[oO]/.test(a) || prefixOf(FORBIDDEN_LONG, a);
// a %G placeholder in a format makes git check the commit signature, which starts the program named in gpg.program; git also takes
// one +, - or space after the %, and the value is glued with = or is the next word; shortlog --group takes a format too
const signatureFormat = (args) => args.some((a, i) => prefixOf(FORMAT_LONG, a) && /%[-+ ]?G/.test(a.includes('=') ? a : args[i + 1] ?? ''));

function gitAllowed(t) {
  let i = 1;
  for (; i < t.length; i++) {
    if (t[i] === '-C') { if (t[i + 1] === undefined) return null; i++; } else if (t[i] !== '--no-pager') break;
  }
  const sub = t[i];
  const args = t.slice(i + 1);
  if (sub === undefined) return null;
  if (GIT_SIMPLE.has(sub)) return args.some(badGitOption) || signatureFormat(args) ? null : { cls: 'read-only', head: sub };
  if (sub === 'branch') return args.every((a) => ['--list', '-a', '-r', '-v', '--show-current'].includes(a)) ? { cls: 'list-form', head: sub } : null;
  if (sub === 'remote') return args.length === 0 || (args.length === 1 && args[0] === '-v') ? { cls: 'list-form', head: sub } : null;
  if (sub === 'tag') return args.length === 0 || (args.length === 1 && (args[0] === '--list' || args[0] === '-l')) ? { cls: 'list-form', head: sub } : null;
  if (sub === 'config') {
    const [flag, ...rest] = args;
    if (flag === '--list' || flag === '-l') return rest.length === 0 ? { cls: 'config-read', head: sub } : null;
    return (flag === '--get' || flag === '--get-all') && rest.length === 1 && !rest[0].startsWith('-') ? { cls: 'config-read', head: sub } : null;
  }
  return null;
}

function ghAllowed(t) {
  const [, group, action, ...rest] = t;
  if (group === 'api') {
    if (action === undefined || action.startsWith('-')) return null;
    const writes = rest.some((a) => prefixOf(API_WRITE_LONG, a) || /^-[A-Za-z]*[XfF]/.test(a));
    return writes ? null : { cls: 'gh-read', head: 'api' };
  }
  // an own property only: a group named like constructor or __proto__ is unknown, not an inherited value
  return Object.hasOwn(GH_READ, group ?? '') && GH_READ[group].includes(action) ? { cls: 'gh-read', head: group } : null;
}

// The piped program, judged by the words it receives: no long option that writes or starts a program, and the operand limits of a
// line of listed commands.
function pipeOk([program, ...words], ps) {
  const name = program.toLowerCase();
  const args = received(words, ps);
  if (args.some((a) => prefixOf(INERT_RISK_LONG, a)) || !COMPANIONS.get(name)(args)) return false;
  // PowerShell: uniq and sort write a file by operand or option, so every word has to arrive as one: not cut, expanded or read again
  return !ps || (name !== 'uniq' && name !== 'sort') || args.every((a) => PS_WORD.test(a) && !MARK_FIRST.test(a));
}

// The whole trimmed line is exactly: [PowerShell $name = | sh MSYS_NO_PATHCONV=<letters or digits> ] [wsl -d <distro> --exec|-e]
// <one read-only git or gh command>
// [| <inert program>]. Git Bash needs MSYS_NO_PATHCONV=1 so it does not rewrite a /home/... argument into a Windows path. No other
// name is accepted: GIT_EXTERNAL_DIFF, GIT_PAGER, GIT_CONFIG_*, WSLENV and friends can make a read command run a program.
function allowlisted(text, shell) {
  const ps = shell === 'powershell';
  let rest = text.trim();
  if (/[\n\r]/.test(rest)) return null;
  // trim also takes control characters that sh keeps as a word of their own: a vertical tab, a form feed, a CR with no LF
  if (!ps && /[\v\f]|\r(?!\n)/.test(text.slice(0, text.length - text.trimStart().length) + text.slice(text.trimEnd().length))) return null;
  if (shell === 'powershell') rest = rest.replace(/^\$[A-Za-z_][A-Za-z0-9_]*[ \t]*=[ \t]*/, '');
  else rest = rest.replace(/^MSYS_NO_PATHCONV=[A-Za-z0-9]+[ \t]+/, '');
  const wsl = /^wsl[ \t]+-d[ \t]+[A-Za-z0-9._-]+[ \t]+(?:--exec|-e)[ \t]+/.exec(rest);
  if (wsl) rest = rest.slice(wsl[0].length);
  const parts = rest.split('|');
  if (parts.length > 2) return null;
  const cmd = tokens(parts[0]);
  if (!cmd?.length || !cmd.slice(1).every((a) => argOk(a, ps))) return null;
  const judge = cmd[0] === 'git' ? gitAllowed : cmd[0] === 'gh' ? ghAllowed : null;
  if (!judge) return null;
  if (parts.length === 2) {
    const pipe = tokens(parts[1]);
    if (!pipe?.length || !INERT.has(pipe[0].toLowerCase()) || mentions(parts[1]) || !pipe.slice(1).every((a) => argOk(a, ps))) return null;
    if (!pipeOk(pipe, ps)) return null;
  }
  // as typed and as the program receives it: both have to pass, so reading past the quotes only takes lines off the list
  const found = judge(cmd);
  return found && judge(received(cmd, ps || wsl)) ? found : null;
}

// ---- a line of listed commands ---------------------------------------------------------------------------------------------------
// The commands that may share a line with read-only git or gh: none of them writes a file or starts a program. Each entry is the
// limit on its arguments, quotes removed.
const COMPANIONS = new Map([
  ...['cd', 'set-location', 'pwd', 'ls', 'cat', 'head', 'tail', 'wc', 'grep', 'findstr', 'select-string', 'echo', 'cut'].map((name) => [name, () => true]),
  ['sort', (args) => !args.some((a) => prefixOf(INERT_RISK_LONG, a) || /^-[A-Za-z0-9]*o/.test(a))],
  ['uniq', (args) => !args.includes('--') && args.filter((a) => a === '-' || !a.startsWith('-')).length < 2], // the second operand is written
]);

// The only words such a line may hold: the forms a shell is known to hand over as written. Any other form keeps the line denied.
// PowerShell: unquoted, not starting with = : or +, no . or : in a word that starts with - (it splits or binds there), no backslash
// at the end. sh: unquoted, not starting with = and not a lone -, or one whole word in single quotes. ~ and ^ are plain only inside a
// word, as in HEAD~1: first, or after : or =, a shell can read a ~ as a home folder. PowerShell takes no ^ at all: a batch file
// started from it receives the word without it.
const PS_WORD = /^(?![=:+]|-.*[.:])[A-Za-z0-9._/\\:=+~-]+(?<!\\)$/;
const SH_WORD = /^(?:(?!=|-$)[A-Za-z0-9._/:=+,@%~^-]+|'[A-Za-z0-9 ._/:=+,@%~^-]+')$/;
const MARK_FIRST = /(?:^|[:=])[~^]/;

// walks back over the dashes in front of a match only, so the scan of a line stays linear
function afterDash(t, at) {
  let k = at;
  while (t[k - 1] === '-') k--;
  return k < at && /\w/.test(t[k - 1] ?? '');
}
// The mention rule for a listed command: letters after a dash inside a longer word name no program. A Linux shell drops a backslash
// (g\it is git), so a mention that appears once the backslashes are gone counts too.
const namesGit = (part) => [part, part.replace(/\\/g, '')].some((t) => [...t.matchAll(MENTION)].some((m) => !afterDash(t, m.index)));

// One command of such a line: what gitAllowed or ghAllowed found, true for a companion, null for anything else.
function segment(part, ps) {
  const rest = part.trim();
  const cmd = tokens(rest);
  if (!cmd?.length || !cmd.every((w) => (ps ? PS_WORD : SH_WORD).test(w) && !MARK_FIRST.test(bare(w))) || !cmd.slice(1).every((a) => argOk(a, ps))) return null;
  const args = cmd.slice(1).map(bare);
  const judge = cmd[0] === 'git' ? gitAllowed : cmd[0] === 'gh' ? ghAllowed : null;
  if (judge) return judge([cmd[0], ...args]);
  const limit = COMPANIONS.get(ps ? cmd[0].toLowerCase() : cmd[0]);
  return limit && !namesGit(rest) && limit(args) ? true : null;
}

// Commands joined by && || ; or |, written in printable ASCII and spaces; only spaces, tabs and newlines (CR LF in PowerShell) may
// surround the line. A redirection, a single &, an empty command, a second line or an assignment leaves the line off the list.
// Returns true when it holds listed commands only, the git or gh result when it holds two or more commands, else null: a single git
// or gh command is judged by allowlisted alone.
function listedLine(text, shell) {
  const ps = shell === 'powershell';
  const line = text.trim();
  const start = text.length - text.trimStart().length;
  const around = text.slice(0, start) + text.slice(start + line.length);
  if (!(ps ? /^[ \t\r\n]*$/ : /^[ \t\n]*$/).test(around) || /[^ -~]/.test(line)) return null;
  const found = line.split(/&&|\|\||[;|]/).map((part) => segment(part, ps));
  if (found.includes(null)) return null;
  const read = found.find((f) => f !== true);
  if (!read) return true;
  return found.length > 1 ? read : null;
}

// ---- the answer ---------------------------------------------------------------------------------------------------------------
// Which hard rule a denied line belongs to, for the deny text only: the subcommand of the git or gh it names (the parser reads the
// shapes it can; anything else is 'other').
function hint(text, shell) {
  let kind = 'other';
  let word = 'other';
  const note = (k, w) => { if (k === 'publish' || (k === 'commit' && kind === 'other')) { kind = k; word = w; } else if (k === 'other' && word === 'other') word = w; };
  const judge = (words) => {
    const g = base(words[0]);
    if (g === 'gh') return note('publish', 'other');
    if (g !== 'git') return;
    const { sub, rest } = gitArgs(words);
    if (words.some((w, k) => /^alias\./i.test(w) && words[k - 1] === '-c')) return note('other', 'other');
    if (sub === 'subtree') return note(rest.filter((a, k) => !a.startsWith('-') && !(k > 0 && /^(?:-P|--prefix)$/.test(rest[k - 1])))[0] === 'push' ? 'publish' : 'commit', 'subtree');
    note(PUBLISH_KIND.has(sub) ? 'publish' : COMMIT_KIND.has(sub) ? 'commit' : 'other', head(sub));
  };
  for (const c of parse(text, shell).commands) {
    if (c.unreadable) c.argv.forEach((w, k) => { if (k > 0 && ['git', 'gh'].includes(base(w))) judge(c.argv.slice(k)); }); else judge(c.argv);
  }
  return { kind, head: word };
}

export function workerCheck(command, shell) {
  const raw = typeof command === 'string' ? command : '';
  // PowerShell reads the typographic quotes (U+2018-U+201B, U+201C-U+201E) as ' and ", so the scanner must too
  const text = shell === 'powershell' ? raw.replace(/[\u2018-\u201B]/g, "'").replace(/[\u201C-\u201E]/g, '"') : raw;
  const nonLiteral = { decision: 'deny', cls: 'non-literal', head: 'other', kind: 'other' };
  // PowerShell: --% stops parsing, and these run a string as code
  if (shell === 'powershell' && (/(?:^|\s)--%(?:\s|$)/.test(text) || /\$ExecutionContext|\[scriptblock\]|InvokeScript|Invoke-Command|Invoke-Expression|(?<![\w-])iex(?![\w-])/i.test(text))) return { ...nonLiteral, kind: hint(text, shell).kind };
  if (aliasCarrier(text, shell)) return { decision: 'deny', cls: 'alias-carrier', head: 'other', kind: hint(text, shell).kind };
  if (badCommandWord(text, shell)) return nonLiteral;
  // a Linux shell drops a backslash (g\it is git), so a mention that appears once the backslashes are gone counts too
  const mentioned = mentions(text) > 0 || mentions(text.replace(/\\/g, '')) > 0;
  const ok = mentioned ? allowlisted(text, shell) ?? listedLine(text, shell) : null;
  if (ok === true) return null; // listed commands with plain words only: a dashed word among them is no mention
  if (ok) return { decision: 'allow', cls: ok.cls, head: head(ok.head), kind: 'other' };
  if (badCommandWord(text, shell, true)) return { ...nonLiteral, kind: hint(text, shell).kind }; // the deny text still names a commit or a push
  if (!mentioned) return null;
  const h = hint(text, shell);
  return { decision: 'deny', cls: 'not-allowlisted', head: h.head, kind: h.kind };
}

// The finding a guard hands to the shared core for a worker decision: a deny (with the text of its own kind, or the general
// text) or an info line for an allowed read-only command, so every decision leaves one log record. own = 'commit' | 'publish'.
const REASONS = {
  commit: 'A worker pane never commits; the hub commits.',
  publish: 'A worker pane never pushes; the hub pushes.',
  other: 'A worker pane may only run read-only git and gh commands; the hub does the rest.',
};
export const WORKER_REASONS = REASONS;
const ALIAS_RECOVER = 'ask the hub; a worker pane does not define aliases or functions, since a literal-looking name can run git.';
export function workerFinding(check, own, worker) {
  const fields = { trigger: worker.trigger, ...(worker.pane === undefined ? {} : { pane: worker.pane }), class: check.cls, head: check.head };
  if (check.decision === 'allow') return { verdict: 'info', reason: 'A read-only git or gh command is allowed in a worker pane.', ...fields };
  return { verdict: 'deny', reason: REASONS[check.kind === own ? own : 'other'], recover: check.cls === 'alias-carrier' ? ALIAS_RECOVER : 'ask the hub; a worker pane only runs read-only git and gh commands.', ...fields };
}
