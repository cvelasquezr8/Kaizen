// publish-guard: PreToolUse hook for Bash and PowerShell. What gets published is the owner's decision, so a `git push`,
// `gh pr create` (alias `gh pr new`), `gh pr merge`, `gh release create` and `gh repo create --push` / `gh repo sync` are
// denied unless the main thread starts the command with the hatch line `# kaizen-allow <rule>: "<the owner's words>"`
// (the quote is required, and a force push needs the words to say force; a subagent never has a hatch). The rules are
// not critical: the mode in guards.json applies. It parses the command and never runs it; for an allowlist candidate (a plain push of
// one folder to origin) it also runs read-only git queries in that folder. See README.md in this folder.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runGuard, ownerQuote } from '../lib/guard-core.mjs';
import { parse, gitArgs } from '../lib/shell-parse.mjs';
import { workerPane, workerCheck, workerFinding } from '../lib/worker-role.mjs';

const REASONS = {
  push: 'A git push publishes work to a remote, and only the owner decides what is published.',
  'force-push': 'A force push rewrites the history of a remote, and only the owner decides that.',
  'pr-create': 'Opening a pull request publishes work, and only the owner decides that.',
  'pr-merge': 'Merging a pull request changes a shared branch, and only the owner decides that.',
  'release-create': 'Creating a release publishes work, and only the owner decides that.',
  'repo-push': 'Pushing or syncing a repository through gh publishes work, and only the owner decides that.',
  unreadable: 'The git or gh subcommand is spelled in a way this guard cannot read, so it cannot tell whether the command publishes.',
};
// A force push needs the owner's quoted words to say force (force, forced, forzar).
const HATCH = { 'force-push': (reason) => ownerQuote(reason) && /["\u201c][^"\u201d]*for[cz][^"\u201d]*["\u201d]/i.test(reason) };
// The words of a gh command, in this order, that publish (the unreadable-command check only; the readable one parses them).
const GH = [['pr', 'create'], ['pr', 'new'], ['pr', 'merge'], ['release', 'create'], ['repo', 'sync'], ['repo', 'create', '--push']];
const FORCE = /^(?:-[a-zA-Z]*f[a-zA-Z]*|--forc.*|\+.+)$/; // -f (alone or bundled), --force, --force-with-lease, --force-if-includes, +refspec

// Indexes in argv of the first two words after `gh`, skipping options and the value of -R/--repo.
function ghWords(argv) {
  const at = [];
  for (let i = 1; i < argv.length && at.length < 2; i++) {
    if (argv[i] === '-R' || argv[i] === '--repo') i++;
    else if (!argv[i].startsWith('-')) at.push(i);
  }
  return at;
}

const base = (w) => w.replace(/^.*[\\/]/, '').toLowerCase().replace(/\.exe$/, '');
const inOrder = (words, seq) => { let k = 0; for (const w of words) if (w === seq[k] && ++k === seq.length) return true; return false; };

// A command the parser could not read (env --, sudo, ssh, xargs ...) fails closed when its own words run git or gh to publish.
function mentions(argv) {
  const words = argv.flatMap((a) => a.split(/\s+/)).filter(Boolean);
  // the words after the first git (gh, xargs) hold those after every later one, so only the first of each is judged: one pass each
  const seen = new Set();
  return words.some((w, i) => {
    const prog = base(w);
    if ((prog !== 'git' && prog !== 'gh' && prog !== 'xargs') || seen.has(prog)) return false;
    seen.add(prog);
    const rest = words.slice(i + 1);
    return (prog === 'git' && rest.some((x) => x === 'push' || /^alias\.[^=]*=.*push/i.test(x)))
      || (prog === 'gh' && GH.some((seq) => inOrder(rest, seq)))
      || (prog === 'xargs' && rest.some((x) => ['git', 'gh'].includes(base(x))));
  });
}

// argv[i] is plain text the shell runs as it stands: no variable or substitution, and in PowerShell not a ( ) expression.
const readable = (c, i) => c.literal[i] && !(c.shell === 'powershell' && c.argv[i].startsWith('('));

// An allowlist entry may name the repository folder and push url of a push, and only a plain one: exactly `git [-C <dir>] push origin <src>:<dst>...` (one or more full pairs)
// as the one command of the line, every word plain text, no option after `push`, no force, delete, tag or glob refspec, and no way
// to move the repository (environment, another global option, a wrapper, wsl, a shell move). Anything else gets no subject and stays a deny.
// What the push really does depends on git configuration, so the resolved state is asked of git itself (see pushState).
const REF = /^[A-Za-z0-9._/-]+(:[A-Za-z0-9._/-]+)?$/;
const FOLDER = /^[A-Za-z0-9._:/\\ -]+$/; // ASCII only: no variable, home, percent, brace, backtick, quote or look-alike character
// brace and other expansions, comments and input redirects (Bash); escapes, <# #> comments and redirects (PowerShell); in both, control
// characters other than a line break (tab, vertical tab, form feed ...) and non-ASCII spaces, dashes or look-alikes
const CONTROL = '\\x00-\\x09\\x0b\\x0c\\x0e-\\x1f\\x7f';
const CONTROL_CHAR = new RegExp(`[${CONTROL}]`);
const UNSAFE_TEXT = { sh: new RegExp(`[{}#$<\`${CONTROL}]|[^\\x00-\\x7f]`), powershell: new RegExp(`[\`<#${CONTROL}]|[^\\x00-\\x7f]`) };
const GIT_WORD = /^git(\.exe)?$/i;
// git expands a short destination (tags/x, meta/x, remotes/x), so a destination holds no `/` except in the branch spellings
// refs/heads/<name> and heads/<name>, and is never HEAD
const branch = (ref) => /^(?:(?:refs\/)?heads\/)?[^/]+$/.test(ref) && ref !== 'HEAD';

// The git program to run: an absolute file found by searching the PATH of this process. An empty, relative or `.` entry is skipped, so
// nothing in the repository folder (a planted git.exe) can be found; on Windows only .exe and .com files are run.
function findGit() {
  const exts = process.platform === 'win32' ? (process.env.PATHEXT ?? '.EXE;.COM').split(';').map((e) => e.toLowerCase()).filter((e) => e === '.exe' || e === '.com') : [''];
  for (const raw of (process.env.PATH ?? '').split(path.delimiter)) {
    const entry = raw.replace(/^"(.*)"$/, '$1');
    if (!entry || entry === '.' || !(process.platform === 'win32' ? /^[A-Za-z]:[\\/]/ : /^\//).test(entry)) continue;
    for (const ext of exts) {
      const file = path.join(entry, `git${ext}`);
      try { if (fs.statSync(file).isFile()) return file; } catch { /* not here */ }
    }
  }
  return undefined;
}

// What `git push origin` would do from dir, as git resolves it, by read-only queries: { state, tail }. state is one of the fixed names the
// core logs (no-git, git-error, timeout, not-config-origin, urls-not-one, push-config, submodule-recurse, ssh-invalid, url-invalid, ok);
// tail (only for ok) is the one push url, followed by ` via <ssh command>` when core.sshCommand is set. Origin must be defined in the
// configuration with only non-empty urls (an empty `url =` resets the list and git then falls back to a legacy .git/remotes or .git/branches
// file, which can map refs with force), no such legacy file exists, the push url is the one git resolves (pushurl, insteadOf and includes applied), and the configuration holds no mirror other than `false`, no push refspec and no submodule recursion. GIT_*
// variables of this process are dropped so they cannot point git at another repository or inject configuration; git runs from the temp
// folder by absolute path, never from dir. Every query shares one 8 s deadline (or the guard's own, when earlier); output is split on LF only,
// so a value that ends in a carriage return is kept as is and fails the control-character checks.
function pushState(dir, deadline = Infinity) {
  const git = findGit();
  if (!git) return { state: 'no-git' };
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  // { out } on exit 0, { none } on exit 1 (git config: the key is unset); anything else is thrown as a state
  const end = Math.min(Date.now() + 8000, deadline - 500);
  const ask = (...args) => {
    const left = Math.floor(end - Date.now());
    if (left <= 0) throw { state: 'timeout' };
    try { return { out: execFileSync(git, ['-C', dir, ...args], { cwd: os.tmpdir(), timeout: left, windowsHide: true, encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'ignore'] }) }; } catch (e) {
      if (e.status === 1 && !e.signal) return { none: true, out: '' };
      throw { state: e.code === 'ETIMEDOUT' ? 'timeout' : 'git-error' };
    }
  };
  const lines = (out) => out.split('\n').filter(Boolean);
  const values = (out) => out.replace(/\n$/, '').split('\n');
  try {
    const configured = ask('config', '--get-all', 'remote.origin.url');
    if (configured.none || values(configured.out).some((u) => !u)) return { state: 'not-config-origin' };
    for (const legacy of ['remotes', 'branches']) {
      const file = ask('rev-parse', '--git-path', `${legacy}/origin`);
      if (file.none || fs.existsSync(path.resolve(dir, values(file.out)[0]))) return { state: file.none ? 'git-error' : 'not-config-origin' };
    }
    const pushUrls = ask('remote', 'get-url', '--push', '--all', 'origin');
    if (pushUrls.none) return { state: 'git-error' };
    const urls = values(pushUrls.out);
    if (urls.length !== 1) return { state: 'urls-not-one' };
    if (!urls[0] || /[\x00-\x1f\x7f]/.test(urls[0])) return { state: 'url-invalid' };
    if (lines(ask('config', '--get-regexp', '^remote\\.origin\\.(mirror|push)$').out).some((l) => l !== 'remote.origin.mirror false')) return { state: 'push-config' };
    if (lines(ask('config', '--get-regexp', '^(push\\.recursesubmodules|submodule\\.recurse)$').out).some((l) => !/^\S+ (false|no|off|0)$/i.test(l))) return { state: 'submodule-recurse' };
    const ssh = ask('config', '--get', 'core.sshCommand');
    const command = ssh.out.replace(/\n$/, '');
    if (!ssh.none && (!command || /[\x00-\x1f\x7f]/.test(command))) return { state: 'ssh-invalid' };
    return { state: 'ok', tail: ssh.none ? urls[0] : `${urls[0]} via ${command}` };
  } catch (e) { return { state: e?.state ?? 'git-error' }; }
}

// The folder and push url (`<folder> -> <url>[ via <ssh command>]`; the folder is absolute, with forward slashes, no trailing slash and an
// upper-case drive letter) a plain push runs in, with the state check's answer: { subject?, state? }, or undefined when the text rules refuse.
function pushSubject(parsed, command, shell, cwd, deadline) {
  // the hatch comment line is not part of the command
  const text = command.replace(/^(?:\s*#[^\n]*\n)+/, '');
  if (parsed.unknown || parsed.commands.length !== 1 || /GIT_/.test(command) || UNSAFE_TEXT[shell].test(text) || !GIT_WORD.test(/^\s*(\S*)/.exec(text)[1]) || !/^[A-Za-z]:[\\/]/.test(cwd ?? '')) return undefined;
  const [c] = parsed.commands;
  if (c.name !== 'git' || c.unreadable || c.wsl || c.via || c.sub || c.keywords?.length || Object.keys(c.env).length || !['', ';', '\n'].includes(c.op) || !GIT_WORD.test(c.argv[0])) return undefined;
  const a = c.argv;
  if (!a.every((_, i) => readable(c, i))) return undefined;
  const dir = a[1] === '-C' ? a[2] : '.';
  const at = a[1] === '-C' ? 3 : 1;
  if (dir === undefined || a[at] !== 'push') return undefined;
  const [remote, ...refs] = a.slice(at + 1);
  // an explicit <src>:<dst> refspec names its destination; a bare <src> is mapped through remote.origin.push, push.default and branch.*.merge.
  // The push-config check in the state query stays as defence.
  if (remote !== 'origin' || !refs.length) return undefined;
  if (!refs.every((r) => REF.test(r) && !r.startsWith('-') && r.includes(':') && branch(r.split(':').pop()))) return undefined;
  // a drive-absolute or a plain relative folder; no `..` or drive-relative form
  const driveAbsolute = /^[A-Za-z]:[\\/]/.test(dir);
  if (!FOLDER.test(dir) || dir.split(/[\\/]/).includes('..') || (!driveAbsolute && /^[\\/]|^[A-Za-z]:/.test(dir))) return undefined;
  const folder = path.win32.resolve(cwd, dir).replace(/\\/g, '/').replace(/(?<=.)\/+$/, '').replace(/^[a-z]:/, (d) => d.toUpperCase());
  const { state, tail } = pushState(folder, deadline);
  return { state, ...(tail === undefined ? {} : { subject: `${folder} -> ${tail}` }) };
}

function gitHits(c, hits) {
  const { sub, rest } = gitArgs(c.argv);
  if (sub === undefined) return;
  const at = c.argv.length - rest.length - 1;
  // a control character in a global option or the subcommand (PowerShell may read a vertical tab or form feed as a space) hides the word
  if (!readable(c, at) || c.argv.slice(0, at + 1).some((w) => CONTROL_CHAR.test(w))) return void hits.add('unreadable');
  // `-c alias.<x>=<value naming push>` turns any later word into a push
  const aliases = [];
  for (let i = 1; i < at; i++) if (c.argv[i] === '-c' && /^alias\.[^=]*=.*push/i.test(c.argv[i + 1] ?? '')) aliases.push(c.argv[i + 1].replace(/^[^=]*=/, ''));
  if (sub === 'push' || (sub === 'subtree' && rest[0] === 'push') || aliases.length) {
    const force = rest.concat(aliases.flatMap((a) => a.split(/\s+/))).some((a) => FORCE.test(a));
    hits.add(force ? 'force-push' : 'push');
  }
}

function ghHits(c, hits) {
  const [gi, ai] = ghWords(c.argv);
  if (gi === undefined) return;
  const group = c.argv[gi];
  const action = c.argv[ai];
  if (!readable(c, gi) || (['pr', 'repo', 'release'].includes(group) && ai !== undefined && !readable(c, ai))) return void hits.add('unreadable');
  if (group === 'pr' && (action === 'create' || action === 'new')) hits.add('pr-create');
  if (group === 'pr' && action === 'merge') hits.add('pr-merge');
  if (group === 'release' && action === 'create') hits.add('release-create');
  if (group === 'repo' && (action === 'sync' || (action === 'create' && c.argv.some((a) => a === '--push' || a.startsWith('--push='))))) hits.add('repo-push');
}

// The parser takes the apostrophe inside three forms of a commit message for the start of a quoted string, so what follows the message
// (a push) is read as part of it: an sh ANSI-C string with an escaped apostrophe, a PowerShell string in typographic double quotes, and
// a PowerShell here-string, the latter also through a variable. The line is read a second time with each of them replaced by a plain
// word, and what that reading finds is added to the first: it never takes a finding away. The openers are found in the raw text.
const OPTION = String.raw`(?<![^\s;&|(){}])(?:--message|-[A-Za-z]*m)(?:=|[ \t]+)?`; // -m, a bundle such as -am, --message
const DQ = String.raw`"\u201c\u201d\u201e`; // PowerShell takes each of these for a double quote
const SQ = String.raw`'\u2018\u2019\u201a\u201b`;
const CLOSES = { ansi: /'/, string: new RegExp(`[${DQ}]`) };
const ANSI = new RegExp(String.raw`${OPTION}\$'`, 'g');
// groups: 1 = the variable a text is assigned to, 2 = the quote of a single-quoted here-string, 3 = the quote of a plain string
const PS_MESSAGE = new RegExp(String.raw`(?:${OPTION}|(\$(?:\{[^{}\n]*\}|[\w:]+)[ \t]*\+?=[ \t]*))(?:@(?:([${SQ}])|[${DQ}])[ \t]*(?=\n)|([${DQ}]))`, 'g');
// For each kind of string: the pattern that reads its text from the end of the opener (sticky; the closing quote, if any, is the next
// character) or that finds the closing line of a here-string. The reading patterns end where they stop, with nothing required after
// them: a required closing quote would make a text without one be retried in every possible split, which never ends.
const BODY = {
  ansi: /(?:[^'\\]+|\\[\s\S])*/y,
  string: new RegExp(String.raw`(?:[^\x60${DQ}]+|\x60[\s\S]|[${DQ}]{2})*`, 'y'),
  single: new RegExp(String.raw`\n[${SQ}]@`, 'g'),
  double: new RegExp(String.raw`\n[${DQ}]@`, 'g'),
};

// The line with those messages replaced; the line itself when it holds none. A here-string is stepped over whole, as its text holds no
// opener; after a plain or ANSI-C string that needs no replacing the search goes on right after its opener, so a quoted mention of an
// opener does not hide the real one. Once a kind of string has no end, none of its later openers is read, which keeps the search linear.
function neutralMessages(command, shell) {
  const text = command.replace(/\r\n?/g, '\n');
  const opener = shell === 'sh' ? ANSI : PS_MESSAGE;
  const endless = new Set();
  let out = '';
  let done = 0;
  opener.lastIndex = 0;
  for (let m; (m = opener.exec(text));) {
    const from = opener.lastIndex;
    const [all, variable, single, plain] = m;
    const kind = shell === 'sh' ? 'ansi' : plain ? 'string' : single ? 'single' : 'double';
    if (endless.has(kind) || (variable && plain)) continue;
    const here = kind === 'single' || kind === 'double';
    const close = BODY[kind];
    close.lastIndex = from;
    const found = close.exec(text);
    if (!found || (!here && !CLOSES[kind].test(text[close.lastIndex] ?? ''))) { endless.add(kind); continue; }
    const to = here ? found.index : close.lastIndex; // where the body ends
    const end = to + (here ? found[0].length : 1);
    const body = text.slice(from, to);
    const hides = kind === 'ansi' ? body.includes("\\'") : body.includes("'") && !(plain === '"' && text[to] === '"');
    if (hides) {
      // the string starts at its `$'`, its `@` or its quote
      const start = here ? m.index + all.lastIndexOf('@') : from - (kind === 'ansi' ? 2 : 1);
      out += `${text.slice(done, start)}'x'`;
      done = end;
    }
    if (hides || here) opener.lastIndex = end;
  }
  return done ? out + text.slice(done) : command;
}

function findings(parsed, hits) {
  for (const c of parsed.commands) {
    if (c.name === 'git') gitHits(c, hits);
    if (c.name === 'gh') ghHits(c, hits);
    if (c.unreadable && mentions(c.argv)) hits.add('unreadable');
  }
}

// shortcut: `--help` is not treated as safe (an option value could be spelled --help); upgrade if agents need `gh pr create --help`.
// `gh help pr create` and `git help push` are not publishing commands and pass.
function publishing(command, shell, cwd, deadline) {
  const parsed = parse(command, shell);
  const hits = new Set();
  findings(parsed, hits);
  // only a push the first reading found can be named by an allowlist entry
  const plainPush = hits.size === 1 && hits.has('push');
  const second = neutralMessages(command, shell);
  if (second !== command) findings(parse(second, shell), hits);
  return { hits, ...(plainPush && hits.size === 1 ? pushSubject(parsed, command, shell, cwd, deadline) : {}) };
}


// Worker panes (see hooks/lib/worker-role.mjs) may run only one read-only git or gh command per line. The rule is critical: it denies
// before the allowlist and the hatch, in every mode, for every caller, and logs every decision. It never grants anything: a line it
// lets through only writes an info row, and the other rules of this guard still judge that line.
const decisions = new WeakMap();
const workerDecision = (ctx) => {
  if (!decisions.has(ctx)) {
    const worker = workerPane();
    decisions.set(ctx, worker ? { worker, check: workerCheck(ctx.input.tool_input?.command, ctx.input.tool_name === 'PowerShell' ? 'powershell' : 'sh') } : null);
  }
  return decisions.get(ctx)?.check ? decisions.get(ctx) : null;
};
const workerRule = {
  name: 'worker-role',
  critical: true,
  check: (ctx) => { const d = workerDecision(ctx); return d && workerFinding(d.check, 'publish', d.worker); },
};

// A call the worker rule already denied stays a clean deny when another rule cannot inspect it (no repository, no git, over budget).
const unlessDenied = (ctx, run) => {
  try { return run(); } catch (e) { if (workerDecision(ctx)?.check.decision === 'deny') return null; throw e; }
};

const memo = new WeakMap();
const rules = [workerRule, ...Object.entries(REASONS).map(([name, reason]) => ({
  name,
  hatchValid: HATCH[name] ?? ownerQuote,
  check: (ctx) => unlessDenied(ctx, () => {
    if (!memo.has(ctx)) memo.set(ctx, publishing(typeof ctx.input.tool_input?.command === 'string' ? ctx.input.tool_input.command : '', ctx.input.tool_name === 'PowerShell' ? 'powershell' : 'sh', ctx.input.cwd, ctx.deadline));
    const { hits, subject, state } = memo.get(ctx);
    if (!hits.has(name)) return null;
    return {
      verdict: 'deny',
      reason,
      // only a main-thread plain push can be named by an allowlist entry
      ...(name === 'push' && ctx.isMain && subject ? { subject } : {}),
      // which part of the push state check refused (or that it passed), for the log; never the folder, url or ssh command
      ...(name === 'push' && state ? { state } : {}),
      recover: ctx.isMain
        ? `ask the owner; with their agreement the main thread may start the command with the line # kaizen-allow ${name}: "<the owner's words>", their own words in quotes${name === 'force-push' ? ', and the words must say force' : ''}.`
        : 'a subagent never publishes: ask the orchestrator, who asks the owner.',
    };
  }),
}))];

runGuard({ name: 'publish-guard', rules });
