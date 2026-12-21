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
//       and optionally followed by one inert pipe, with only plain or safely quoted arguments;
//   R5  a line with no mention and literal command words gets nothing from this rule.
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
// R6: programs that start another program; every word after one of these must be literal, whatever the line mentions
const LAUNCHERS = new Set(['nice', 'nohup', 'timeout', 'xargs', 'env', 'sudo', 'doas', 'su', 'ssh', 'wsl', 'bash', 'sh', 'zsh', 'pwsh', 'powershell', 'cmd', 'start-process', 'invoke-expression', 'iex', 'call', 'time', 'stdbuf', 'chronic', 'eval', 'exec', 'command', 'builtin', 'source', '.', '&']);
// PowerShell: a word of quoted strings joined by commas ('a','b', or 'a', 'b' split at the space), each made only of characters that
// no program it reaches (bash, cmd, a native program) can expand, glob or split into a new word, and a backslash only in a string
// that starts with a Windows drive path. A Linux shell still drops a backslash (wsl without --exec), so workerCheck also reads the
// line with its backslashes removed when it looks for a mention.
const SAFE_QUOTED = /^,?(?:'[^']*'|"[^"]*")(?:,(?:'[^']*'|"[^"]*"))*,?$/;
const SAFE_BODY = /^(?:[A-Za-z]:\\[\w \\/.:=@,+#-]*|[\w ./:=@,+#-]*)$/;
const safeQuoted = (w) => SAFE_QUOTED.test(w) && w.match(/'[^']*'|"[^"]*"/g).every((q) => SAFE_BODY.test(q.slice(1, -1)));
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
// substitution inside double quotes, which is scanned as its own line.
function badCommandWord(text, shell, launchers = false) {
  const ps = shell === 'powershell';
  let atStart = true;
  let afterCall = false;
  let expectOp = false;
  let word = '';
  const open = []; // the command position outside each open ( or backtick
  let launcher = false; // R6: the command word of this segment starts another program, so its words must be literal too
  const end = () => {
    if (!word) return false;
    const w = word;
    word = '';
    if (!atStart) {
      if (expectOp) { expectOp = false; if (/^[+\-*\/%]?=$/.test(w)) atStart = true; }
      return launchers && launcher && !argLiteral(w, ps);
    }
    if (!ps && SH_START.has(w)) return false;
    if (ps && w === '.') { afterCall = true; launcher = true; return false; } // dot-sourcing: the next word is a command
    if (ps && (w === '{' || w === 'if' || w === 'else' || w === 'elseif' || w === 'while' || w === 'foreach')) return false;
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
          if (badCommandWord(text.slice(j + 2, k - 1), shell, launchers)) return true;
          word += text.slice(j, k);
          j = k - 1;
          continue;
        }
        if (!ps && text[j] === '`') {
          const e = text.indexOf('`', j + 1);
          const stop = e < 0 ? text.length : e;
          if (badCommandWord(text.slice(j + 1, stop), shell, launchers)) return true;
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
    if (ch === '#' && !word) { const e = text.indexOf('\n', i); i = e < 0 ? text.length : e - 1; continue; }
    if (ch === '\\' && !ps && i + 1 < text.length) { word += text.slice(i, i + 2); i++; continue; }
    if (ps && ch === '`') { word += text.slice(i, i + 2); i++; continue; }
    if (/[ \t\r]/.test(ch)) { if (end()) return true; continue; }
    if (/[;|\n(){}]/.test(ch) || (!ps && ch === '`') || (ch === '&')) {
      if ((ch === '(') && /(?:@|!)$/.test(word)) return true; // @(...) and !(...) in front of a command
      if (ch === '{' || ch === '}') {
        // a lone { or } is a block keyword; inside a word it is a brace expansion and stays part of the word
        if (word) { word += ch; continue; }
        if (ch === '{') { word = '{'; if (end()) return true; continue; }
        word = '}'; if (end()) return true; atStart = false; continue;
      }
      if (end()) return true;
      if (ch === '(' || (!ps && ch === '`')) {
        if (!ps && ch === '`' && open.at(-1)?.bt) { atStart = open.pop().atStart; continue; } // the closing backtick
        // a substitution that is itself the command word builds the command at run time
        if (!ps && ch === '`' && atStart) return true;
        open.push({ atStart, bt: ch === '`' });
        atStart = true;
        expectOp = false;
        continue;
      }
      if (ch === ')') { atStart = open.length ? open.pop().atStart : true; expectOp = false; continue; }
      atStart = true;
      expectOp = false;
      launcher = ps && ch === '&' && text[i + 1] !== '&';
      afterCall = launcher;
      if ((ch === '&' || ch === '|') && text[i + 1] === ch) i++;
      continue;
    }
    word += ch;
  }
  return end();
}

// ---- R4: the allowlist -------------------------------------------------------------------------------------------------------
const PLAIN = /^[A-Za-z0-9._/:=@~^,+%#-]+$/;
const WIN_PATH = /^[A-Za-z]:[\\/][^\s;&|<>()$`*?\[\]{}'"]*$/;
const GIT_SIMPLE = new Set(['status', 'log', 'diff', 'show', 'rev-parse', 'ls-files', 'blame', 'describe', 'shortlog', 'cat-file', 'ls-tree', 'merge-base']);
const GH_READ = { pr: ['view', 'list', 'diff', 'checks', 'status'], issue: ['view', 'list', 'status'], run: ['view', 'list'], repo: ['view'], release: ['view', 'list'] };
const INERT = new Set(['head', 'tail', 'grep', 'wc', 'sort', 'uniq', 'findstr', 'select-string']);
// long options git accepts by unique prefix, and the ones that write a file or start a program
const FORBIDDEN_LONG = ['--output', '--open-files-in-pager', '--ext-diff', '--textconv', '--exec', '--upload-pack'];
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

// A plain word or a Windows path, or a quoted string that holds none of $ ` ( ) ; & | a newline (nor a backslash in double quotes) and
// no mention.
function argOk(tok, ps) {
  if (PLAIN.test(tok) || WIN_PATH.test(tok)) return !tok.startsWith('#'); // a word that starts with # is a comment
  const glued = /^--?[A-Za-z][A-Za-z0-9-]*=(?=['"])/.exec(tok);
  const quoted = glued ? tok.slice(glued[0].length) : tok;
  const q = quoted[0];
  if ((q !== "'" && q !== '"') || quoted.length < 2 || quoted.at(-1) !== q) return false;
  const body = quoted.slice(1, -1);
  if (ps && q === "'" && body.includes('"')) return false; // PowerShell re-quotes a native argument: a double quote inside single quotes can split it
  return !body.includes(q) && !/[$`();&|\n\r]/.test(body) && !(q === '"' && body.includes('\\')) && !mentions(body);
}

// the short-option cluster with o or O (-o, -O, -iO, -no) writes a file or opens a pager in the commands this allowlist holds
const badGitOption = (a) => /^-[A-Za-z0-9]*[oO]/.test(a) || prefixOf(FORBIDDEN_LONG, a);

function gitAllowed(t) {
  let i = 1;
  for (; i < t.length; i++) {
    if (t[i] === '-C') { if (t[i + 1] === undefined) return null; i++; } else if (t[i] !== '--no-pager') break;
  }
  const sub = t[i];
  const args = t.slice(i + 1);
  if (sub === undefined) return null;
  if (GIT_SIMPLE.has(sub)) return args.some(badGitOption) ? null : { cls: 'read-only', head: sub };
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
  return GH_READ[group]?.includes(action) ? { cls: 'gh-read', head: group } : null;
}

// The whole trimmed line is exactly: [PowerShell $name = | sh MSYS_NO_PATHCONV=<letters or digits> ] [wsl -d <distro> --exec|-e]
// <one read-only git or gh command>
// [| <inert program>]. Git Bash needs MSYS_NO_PATHCONV=1 so it does not rewrite a /home/... argument into a Windows path. No other
// name is accepted: GIT_EXTERNAL_DIFF, GIT_PAGER, GIT_CONFIG_*, WSLENV and friends can make a read command run a program.
function allowlisted(text, shell) {
  const ps = shell === 'powershell';
  let rest = text.trim();
  if (/[\n\r]/.test(rest)) return null;
  if (shell === 'powershell') rest = rest.replace(/^\$[A-Za-z_][A-Za-z0-9_]*[ \t]*=[ \t]*/, '');
  else rest = rest.replace(/^MSYS_NO_PATHCONV=[A-Za-z0-9]+[ \t]+/, '');
  const wsl = /^wsl[ \t]+-d[ \t]+[A-Za-z0-9._-]+[ \t]+(?:--exec|-e)[ \t]+/.exec(rest);
  if (wsl) rest = rest.slice(wsl[0].length);
  const parts = rest.split('|');
  if (parts.length > 2) return null;
  const cmd = tokens(parts[0]);
  if (!cmd?.length || !cmd.slice(1).every((a) => argOk(a, ps))) return null;
  const found = cmd[0] === 'git' ? gitAllowed(cmd) : cmd[0] === 'gh' ? ghAllowed(cmd) : null;
  if (!found) return null;
  if (parts.length === 2) {
    const pipe = tokens(parts[1]);
    if (!pipe?.length || !INERT.has(pipe[0].toLowerCase()) || mentions(parts[1]) || !pipe.slice(1).every((a) => argOk(a, ps))) return null;
    if (pipe.slice(1).some((a) => prefixOf(INERT_RISK_LONG, a) || /^-[A-Za-z0-9]*o/.test(a) && pipe[0].toLowerCase() === 'sort')) return null;
  }
  return found;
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
  if (badCommandWord(text, shell)) return nonLiteral;
  // a Linux shell drops a backslash (g\it is git), so a mention that appears once the backslashes are gone counts too
  const mentioned = mentions(text) > 0 || mentions(text.replace(/\\/g, '')) > 0;
  const ok = mentioned ? allowlisted(text, shell) : null;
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
export function workerFinding(check, own, worker) {
  const fields = { trigger: worker.trigger, ...(worker.pane === undefined ? {} : { pane: worker.pane }), class: check.cls, head: check.head };
  if (check.decision === 'allow') return { verdict: 'info', reason: 'A read-only git or gh command is allowed in a worker pane.', ...fields };
  return { verdict: 'deny', reason: REASONS[check.kind === own ? own : 'other'], recover: 'ask the hub; a worker pane only runs read-only git and gh commands.', ...fields };
}
