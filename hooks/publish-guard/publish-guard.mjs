// publish-guard: PreToolUse hook for Bash and PowerShell. What gets published is the owner's decision, so a `git push`,
// `gh pr create` (alias `gh pr new`), `gh pr merge`, `gh release create` and `gh repo create --push` / `gh repo sync` are
// denied unless the main thread starts the command with the hatch line `# kaizen-allow <rule>: "<the owner's words>"`
// (the quote is required, and a force push needs the words to say force; a subagent never has a hatch). The rules are
// not critical: the mode in guards.json applies. A local `git merge` or `git pull` that brings another branch into main, master,
// develop or developer is held too (rule local-merge). A push that takes code to main asks for the green result of the whole suite for
// that commit (rule suite, which only records). It parses the command and never runs it; for an allowlist candidate (a plain push of
// one folder to origin), for a line with a merge or a pull and for a push to main it also runs read-only git queries. See README.md in this folder.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runGuard, ownerQuote, guardHome } from '../lib/guard-core.mjs';
import { parse, gitArgs } from '../lib/shell-parse.mjs';
import { workerPane, workerCheck, workerFinding } from '../lib/worker-role.mjs';
import { normalizePath } from '../lib/path-policy.mjs';
import { SAFE, SAFE_ENV } from '../lib/safe-git.mjs';
import { PROTECTED_BRANCHES, CHDIR, git, gitFolder, checkWslEnv, branchOf, approval } from '../commit-guard/commit-repo.mjs';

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
    try { return { out: execFileSync(git, [...SAFE, '-C', dir, ...args], { cwd: os.tmpdir(), timeout: left, windowsHide: true, encoding: 'utf8', env: { ...env, ...SAFE_ENV }, stdio: ['ignore', 'pipe', 'ignore'] }) }; } catch (e) {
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

// The values of each `-c alias.<x>=<value naming push>` ahead of the subcommand at `at`: any later word can then be a push.
function pushAliases(c, at) {
  const aliases = [];
  for (let i = 1; i < at; i++) if (c.argv[i] === '-c' && /^alias\.[^=]*=.*push/i.test(c.argv[i + 1] ?? '')) aliases.push(c.argv[i + 1].replace(/^[^=]*=/, ''));
  return aliases;
}

function gitHits(c, hits) {
  const { sub, rest } = gitArgs(c.argv);
  if (sub === undefined) return;
  const at = c.argv.length - rest.length - 1;
  // a control character in a global option or the subcommand (PowerShell may read a vertical tab or form feed as a space) hides the word
  if (!readable(c, at) || c.argv.slice(0, at + 1).some((w) => CONTROL_CHAR.test(w))) return void hits.add('unreadable');
  const aliases = pushAliases(c, at);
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
  const readings = second === command ? [parsed] : [parsed, parse(second, shell)];
  if (readings.length > 1) findings(readings[1], hits);
  return { hits, readings, ...(plainPush && hits.size === 1 ? pushSubject(parsed, command, shell, cwd, deadline) : {}) };
}

// ---- local-merge: what `git merge` or `git pull` brings into the branch it lands on ----
const MERGE_REASON = 'A merge or pull into main, master, develop or developer changes a shared branch on this machine, and only the owner decides that.';
const MERGE_UNKNOWN = 'This merge or pull may land on a protected branch, and the guard cannot read its folder, its branch, its ref or the approved-work list.';
const MERGE_CAP_MS = 8000; // every git query of the rule shares this time, and stops 3 s before the guard's own deadline
const HIDDEN = Symbol('a branch or folder only the shell knows');
const PREVIOUS = Symbol('the branch before the last switch');
// The options of checkout and switch that name a new branch: long, with or without `=<name>`, or a letter ending a bundle of
// flags, with or without the name glued to it (-bfix, -qb, -qB).
const CREATES = /^(?:--(?:create|force-create|orphan)(?:=(.*))?|-[qfmtlpd23]*[bBcC](.*))$/s;
const ABSOLUTE = /^(?:[A-Za-z]:[\\/]|[\\/]|~)/;
// Options whose value is the next word (long names, and the letters that take one at the end of a short bundle).
const MERGE_VALUES = { long: new Set(['--message', '--file', '--strategy', '--strategy-option', '--into-name', '--cleanup']), short: 'mFsX' };
const PULL_VALUES = { long: new Set(['--strategy', '--strategy-option', '--depth', '--deepen', '--shallow-since', '--shallow-exclude', '--upload-pack', '--negotiation-tip', '--jobs', '--server-option', '--refmap', '--cleanup']), short: 'sXjo' };
const NOT_A_BRANCH = /^\.|\/\.|\.\.|[*?[\\]|\/$/; // no branch can be named so: a path such as `.`, `./a` or a glob

// Where in argv the subcommand at `at` has its operands: the words that are neither an option nor the value of one. `options`
// collects the option words themselves.
function operands(c, at, values, options = []) {
  const out = [];
  let ended = false; // after `--`
  for (let i = at + 1; i < c.argv.length; i++) {
    const a = c.argv[i];
    if (ended || a === '-' || !a.startsWith('-')) out.push(i);
    else if (a === '--') ended = true;
    else {
      options.push(a);
      if (a.startsWith('--')) { if (values.long.has(a)) i++; } else {
        const k = [...a.slice(1)].findIndex((ch) => values.short.includes(ch));
        if (k >= 0 && k === a.length - 2) i++;
      }
    }
  }
  return out;
}

// Where in argv a merge or pull names what it brings in; none when it names nothing to judge.
function brought(c, at) {
  if (c.argv[at] === 'pull') {
    const words = operands(c, at, PULL_VALUES);
    // the first operand is the remote; a single one the shell expands may hold the branch too
    return words.length === 1 && !plain(c, words[0]) ? words : words.slice(1);
  }
  // only an option of the merge stops it: not the value of another option (-m --abort), nor a word after `--`
  const options = [];
  const words = operands(c, at, MERGE_VALUES, options);
  if (options.some((a) => /^--(abort|quit|continue)$/.test(a))) return [];
  return words.filter((i) => !/^@\{(u|upstream)\}$/i.test(c.argv[i]));
}

// readable(), and in PowerShell neither a splat (`@args`) nor the tail of a group the parser also reads word by word
// (`(Get-Content b.txt)`).
const plain = (c, i) => readable(c, i) && !(c.shell === 'powershell' && (/^@\w/.test(c.argv[i]) || c.argv[i].endsWith(')')));

// The branch a `checkout` or `switch` leaves its folder on: a name, null (detached), HIDDEN, PREVIOUS (`-`), or undefined when it
// switches nothing.
function switchedTo(c, at) {
  let created;
  let detached = false;
  let tracked = false;
  const words = [];
  for (let i = at + 1; i < c.argv.length; i++) {
    const a = c.argv[i];
    if (a === '--') { if (i + 1 < c.argv.length) return undefined; break; } // paths follow: the branch stays
    const creates = CREATES.exec(a);
    if (creates) {
      const glued = creates[1] ?? (creates[2] || undefined);
      created = glued === undefined ? { at: ++i, name: c.argv[i] } : { at: i, name: glued };
    } else if (a === '--detach' || a === '-d') detached = true;
    else if (a === '-t' || a.startsWith('--track')) tracked = true;
    else if (a === '-' || !a.startsWith('-')) words.push(i);
  }
  if (created !== undefined) return readable(c, created.at) ? created.name : HIDDEN;
  if (detached) return null;
  if (words.length !== 1) return undefined; // none, or a tree followed by paths
  const word = c.argv[words[0]];
  if (!readable(c, words[0]) || /^@\{-\d+\}$/.test(word)) return HIDDEN;
  if (word === '-') return PREVIOUS;
  if (/[~^]/.test(word)) return null; // a commit, so the head is detached
  if (NOT_A_BRANCH.test(word)) return undefined;
  return tracked ? word.replace(/^(?:refs\/)?(?:remotes\/)?[^/]+\//, '') : word;
}

// The repository a git command works in: { wsl, dir, env, key }. It throws when the line does not say which one that is.
function repository(c, at, cwd, lost) {
  const { dirs, gitDir, workTree } = gitArgs(c.argv);
  for (let i = 1; i < at; i++) {
    const a = c.argv[i];
    if (['-C', '--git-dir', '--work-tree'].includes(a) ? !readable(c, i + 1) : /^--(git-dir|work-tree)=/.test(a) && !readable(c, i)) throw HIDDEN;
  }
  const given = { GIT_DIR: gitDir ?? c.env.GIT_DIR, GIT_WORK_TREE: workTree ?? c.env.GIT_WORK_TREE };
  const env = {};
  if (c.wsl) {
    checkWslEnv();
    if (Object.values(given).some((v) => v !== undefined)) throw new Error('a repository variable or option inside wsl');
  } else if (lost && !dirs.some((d) => ABSOLUTE.test(d))) throw HIDDEN;
  const dir = gitFolder(c.wsl, dirs, cwd);
  for (const [k, v] of Object.entries(given)) {
    if (v === undefined) continue;
    if (/[$%`]/.test(v)) throw HIDDEN;
    env[k] = normalizePath(v, { cwd: dir });
  }
  // the Linux folder reaches git as written; only the key drops a trailing slash
  return { wsl: c.wsl, dir, env, key: c.wsl ? `${c.wsl.distro}:${dir.replace(/(?<=.)\/+$/, '')}` : dir };
}

// Whether `word` is the branch's own remote copy (a merge) or its own name (a pull).
function ownCopy(sub, word, branch, remotes) {
  if (sub === 'pull') return word.replace(/^\+/, '').split(':')[0].replace(/^(?:refs\/)?heads\//, '') === branch;
  const upstream = /^(.+)@\{(?:u|upstream)\}$/i.exec(word);
  if (upstream) return upstream[1] === branch;
  const name = word.replace(/^(?:refs\/)?remotes\//, '');
  return name.endsWith(`/${branch}`) && remotes().includes(name.slice(0, -branch.length - 1));
}

// One merge or pull: 'deny', 'ask' (only words the shell decides could be another branch) or null. `switched` is what an earlier
// checkout or switch of the line left in that folder. It throws when the repository or the approved-work list cannot be read.
function mergeInto(c, at, named, repo, switched, end) {
  if (switched === HIDDEN) return 'ask';
  if (switched !== undefined && !PROTECTED_BRANCHES.has(switched)) return null;
  const apart = { program: repo.wsl ? null : findGit() }; // as for a push: a git.exe in the folder never runs
  const run = (args, okStatus) => {
    if (Date.now() >= end) throw new Error('out of time');
    if (!repo.wsl && !apart.program) throw new Error('no git');
    return git(repo.dir, repo.env, args, okStatus, repo.wsl, end, apart);
  };
  const [top, abbrev] = run(['rev-parse', '--show-toplevel', '--abbrev-ref', 'HEAD'], [0, 128]).stdout.split('\n').map((l) => l.trim());
  if (!top) throw new Error('not a repository');
  const branch = switched ?? branchOf(run, abbrev);
  if (!PROTECTED_BRANCHES.has(branch)) return null;
  const remotes = () => run(['remote']).stdout.split('\n').map((l) => l.trim());
  const other = named.filter((i) => !plain(c, i) || !ownCopy(c.argv[at], c.argv[i], branch, remotes));
  if (!other.length || approval(top, branch, repo.wsl) === '') return null;
  return other.some((i) => plain(c, i)) ? 'deny' : 'ask';
}

// Where the shell that runs each command of the line is, called with the commands in their order. A deeper command runs in its own
// shell (bash -c, powershell -Command, a sh `$( )`) that starts where the outer one is, so a `cd` there stays there; `eval` and a
// PowerShell `$( )` run in the shell itself. In sh, a `( )` group of the line gives the folder back when it ends.
function shellStates(start) {
  const levels = []; // by depth: { state: { folder, lost }, op, ended }
  let group = null; // the state before the sh `( )` group or pipeline the line is in, and whether a `)` closed it
  return (c) => {
    const d = c.depth;
    levels.length = Math.min(levels.length, levels[d]?.ended ? d : d + 1);
    if (!levels[d]) {
      const outer = levels.slice(0, d).findLast(Boolean)?.state ?? start;
      const same = d === 0 || c.via === 'eval' || (c.via === 'subst' && c.shell === 'powershell');
      levels[d] = { state: same ? outer : { ...outer } };
    }
    const level = levels[d];
    const before = level.op;
    level.op = c.op;
    level.ended = d > 0 && c.op === ''; // the last command of an inner text: the next one at this depth is another shell
    if (d === 0) {
      if (group && (group.closed || !c.sub)) { Object.assign(level.state, group.state); group = null; }
      if (c.sub && c.shell === 'sh') {
        group ??= { state: { ...level.state } };
        group.closed = c.op === ')';
      }
    }
    // a part of a pipeline or a background command is a subshell of its own, so its `cd` moves nothing
    const moves = !(c.shell === 'sh' && (c.op === '|' || c.op === '&' || before === '|'));
    return { state: level.state, moves };
  };
}

// Where a `cd` of the line leaves its shell; `lost` when only the shell knows. A cd inside Linux, or one that moves nothing, is left out.
function followCd(c, state, moves) {
  const to = c.wsl || !moves ? undefined : c.argv[1]; // a cd inside Linux does not move the Windows folder
  if (!to) return;
  if (!readable(c, 1) || /[$%`]/.test(to)) state.lost = true;
  else try {
    state.folder = normalizePath(to, { cwd: state.folder });
    if (ABSOLUTE.test(to)) state.lost = false;
  } catch { state.lost = true; }
}

// The verdict of one reading of the line: 'deny' over 'ask' over null. Nothing here throws, and no git process starts for a line
// that merges and pulls nothing.
function mergeLine(parsed, cwd, end) {
  // spelled like every folder the line names, so that one folder has one key; `lost` = a cd to a folder only the shell knows
  const shellOf = shellStates({ folder: normalizePath(cwd), lost: false });
  const switched = new Map(); // folder -> { now, before }: what the checkouts and switches of the line left there; undefined = as found
  let verdict = null;
  for (const c of parsed.commands) {
    const { state, moves } = shellOf(c);
    if (CHDIR.has(c.name)) {
      followCd(c, state, moves);
      continue;
    }
    if (c.name !== 'git') continue;
    const { sub, rest } = gitArgs(c.argv);
    const merges = sub === 'merge' || sub === 'pull';
    if (!merges && sub !== 'checkout' && sub !== 'switch') continue;
    const at = c.argv.length - rest.length - 1;
    try {
      if (!merges) {
        const to = switchedTo(c, at);
        if (to === undefined) continue;
        const { key } = repository(c, at, state.folder, state.lost);
        const last = switched.get(key);
        // `-` goes back to what was there before the last switch of the line; with none, only the shell knows
        if (to !== PREVIOUS) switched.set(key, { now: to, before: last?.now });
        else switched.set(key, last ? { now: last.before, before: last.now } : { now: HIDDEN });
        continue;
      }
      const named = brought(c, at);
      if (!named.length) continue;
      const repo = repository(c, at, state.folder, state.lost);
      const found = mergeInto(c, at, named, repo, switched.get(repo.key)?.now, end);
      if (found === 'deny') return found;
      verdict ??= found;
    } catch { if (merges) verdict = 'ask'; }
  }
  return verdict;
}

// Every reading of the line (a message can hide what follows it from the first one): 'deny', 'ask' or null.
function localMerge(readings, cwd, deadline) {
  const end = Math.min(Date.now() + MERGE_CAP_MS, deadline - 3000);
  let verdict = null;
  for (const parsed of readings) {
    const found = mergeLine(parsed, cwd, end);
    if (found === 'deny') return found;
    verdict ??= found;
  }
  return verdict;
}


// ---- suite: what a push takes to main has the green result of the whole suite ----
const SUITE_REASON = 'This push takes code to main, and the commit it takes has no green result of the whole suite.';
const SUITE_COMMAND = '`node tools/suite/suite.mjs --jobs 6`';
const SUITE_FILE = 'tools/suite/suite.mjs'; // only a commit that holds it has a suite to run
const SUITE_CAP_MS = 3000; // every git read of the rule shares this time
// A test of the verdicts raises it, so that a loaded machine rarely turns one into an info line (one read still ends at the limit of git()).
const suiteCapMs = () => (process.env.KAIZEN_GUARD_TEST === '1' && Number(process.env.KAIZEN_PUBLISH_SUITE_MS) >= 1 ? Number(process.env.KAIZEN_PUBLISH_SUITE_MS) : SUITE_CAP_MS);
const MAIN_REFS = new Set(['main', 'heads/main', 'refs/heads/main']);
const PUSH_VALUES = { long: new Set(['--push-option', '--repo', '--receive-pack', '--exec', '--recurse-submodules']), short: 'o' };
const MOVES = new Set(['commit', 'merge', 'pull', 'rebase', 'reset', 'cherry-pick', 'revert', 'am', 'update-ref']); // they can change what a later push takes
// Why the rule cannot ask: fixed text, one info line.
const UNREAD = {
  push: 'the push of this line cannot be read, so its suite result is not asked',
  all: 'this push takes more branches than it names, so its suite result is not asked',
  wsl: 'a push inside WSL, whose suite result is not asked',
  folder: 'the folder of this push cannot be read, so its suite result is not asked',
  source: 'what this push takes cannot be read as a commit, so its suite result is not asked',
  moved: 'this line moves the commit before it pushes it, so its suite result is not asked',
  base: 'no copy of main of that remote is here, so the files of this push cannot be read',
  git: 'git did not answer in time or answered with an error, so the suite result of this push is not asked',
  'too-large': 'the answer of git is too large to be read, so the suite result of this push is not asked',
  error: 'the rule itself failed, so the suite result of this push is not asked',
};
class Unread extends Error {
  constructor(why) {
    super(why);
    this.why = why;
  }
}

// What the push whose subcommand is at `at` takes to main, or null when nothing of it goes there (a delete, a dry run, a call for help):
// { remote (undefined for the default one), sources (the words that go to main), current (it also pushes the current branch) }.
function toMain(c, at) {
  const options = [];
  const words = operands(c, at, PUSH_VALUES, options);
  if (words.some((i) => !plain(c, i))) throw new Unread('push');
  // git also takes the start of a long option for the whole of it
  if (options.some((o) => /^(?:--(?:d|he)|-[^-o]*[dnh])/.test(o))) return null; // --delete, --dry-run, --help
  if (options.some((o) => /^--(?:al|b|m)/.test(o))) throw new Unread('all'); // --all, --branches, --mirror
  if (options.some((o) => /^--repo(=|$)/.test(o))) throw new Unread('push'); // the remote is then not the first word
  const [remote, ...refs] = words.map((i) => c.argv[i]);
  if (!refs.length) return options.includes('--tags') ? null : { remote, sources: [], current: true };
  const sources = [];
  let current = false;
  for (let i = 0; i < refs.length; i++) {
    if (refs[i] === 'tag') { i++; continue; } // `tag <name>`
    const spec = refs[i].replace(/^\+/, '');
    if (spec === ':' || spec.includes('*')) throw new Unread('all');
    const colon = spec.lastIndexOf(':');
    if (colon === 0) continue; // a delete
    if (spec === 'HEAD' || spec === '@') current = true; // it goes to the branch of the same name
    else if (MAIN_REFS.has(spec.slice(colon + 1))) sources.push(colon < 0 ? spec : spec.slice(0, colon));
  }
  return sources.length || current ? { remote, sources, current } : null;
}

// The result of the suite for `commit`, from the guard home, else from the home of a checkout, where a run of the suite writes it:
// a result is a fact about a commit and not about a profile. True when the first one there ran a test file and has no failed file and
// no failed check.
function proven(commit) {
  for (const home of [guardHome(), path.join(os.homedir(), '.claude', 'kaizen')]) {
    let text;
    try { text = fs.readFileSync(path.join(home, 'state', 'suite', `${commit}.json`), 'utf8'); } catch (e) {
      if (e.code === 'ENOENT') continue;
      return false;
    }
    try {
      const result = JSON.parse(text);
      return result.commit === commit && result.files > 0 && Array.isArray(result.fail) && !result.fail.length && result.checks.fail === 0;
    } catch { return false; }
  }
  return false;
}

// The first commit this push takes to main that has no proof, or null. Git runs in the folder of the push; it throws Unread when
// the folder, what is pushed or the files it brings cannot be read. `line` is what the line did before this command.
function unproven(c, at, state, target, line, end, isDocsOrConfig) {
  let repo;
  try { repo = repository(c, at, state.folder, state.lost); } catch {
    // a hook input with no folder says nothing about the branch of a push with no refspec
    if (!line.cwd && !target.sources.length) return null;
    throw new Unread('folder');
  }
  // Only a folder on a drive: one on another host, a pipe or a device path (`//host/x`, `/??/UNC/host/x`) could hang the hook or reach
  // out to the network.
  const local = process.platform === 'win32' ? /^[a-z]:\//i : /^\/(?!\/)/;
  if (![repo.dir, ...Object.values(repo.env)].every((p) => local.test(p))) throw new Unread('folder');
  // In a partial clone git would fetch an object it lacks, by the ssh command the repository names; a replaced commit is not the one pushed.
  const env = { ...repo.env, GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' };
  const program = findGit();
  const ask = (answers, args) => {
    if (!program || Date.now() >= end) throw new Unread('git');
    return git(repo.dir, env, args, answers, null, end, { program }).stdout;
  };
  const run = (...args) => ask([0, 1], args); // exit 1 is how a `-q` question says no
  const resolve = (ref) => run('rev-parse', '-q', '--verify', ref).trim();
  // ls-tree and not rev-parse, which gives the same answer for a file that is not there and a tree a partial clone lacks. Exit 1 is such
  // a tree here, so only exit 0 is an answer.
  const holdsSuite = (commit) => / blob /.test(ask([0], ['ls-tree', '--full-tree', commit, '--', SUITE_FILE]));

  // what a repository with no suite pushes is never asked, so it is silent here too
  const movedFirst = () => {
    if (holdsSuite('HEAD')) throw new Unread('moved');
    return null;
  };
  // after a switch, only the shell knows where HEAD and the current branch are
  if (line.switched && (target.current || target.sources.some((s) => /^(HEAD|@)/.test(s)))) return movedFirst();
  const sources = [...target.sources];
  let { remote } = target;
  if (target.current && run('symbolic-ref', '-q', 'HEAD').trim() === 'refs/heads/main') {
    sources.push('refs/heads/main');
    remote ??= run('for-each-ref', '--format=%(push:remotename)', 'refs/heads/main').trim() || 'origin';
  }
  if (line.moved && sources.length) return movedFirst();
  for (const source of sources) {
    const commit = source.startsWith('-') ? '' : resolve(`${source}^{commit}`);
    if (!/^[0-9a-f]{40,64}$/.test(commit)) throw new Unread('source');
    if (!holdsSuite(commit)) continue;
    const base = resolve(`refs/remotes/${remote}/main^{commit}`);
    if (!base) throw new Unread('base');
    // diff-tree compares two commits and reads no file of the work tree, so no filter counts. A moved submodule is named also where
    // `.gitmodules` says to ignore it.
    const files = run('diff-tree', '-r', '--ignore-submodules=dirty', '--name-only', '--no-renames', '--no-relative', '-z', base, commit, '--').split('\0').filter(Boolean);
    if (!files.every(isDocsOrConfig) && !proven(commit)) return commit;
  }
  return null;
}

// One reading of the line: { commit } for the first push to main with no proof, { why } when a push cannot be read, else null.
function suiteReading(parsed, cwd, end, isDocsOrConfig) {
  // with no folder in the hook input, only an absolute one named by the line is known
  const shellOf = shellStates({ folder: normalizePath(cwd || os.tmpdir()), lost: !cwd });
  const line = { cwd, moved: false, switched: false };
  let why;
  for (const c of parsed.commands) {
    const { state, moves } = shellOf(c);
    if (CHDIR.has(c.name)) {
      followCd(c, state, moves);
      continue;
    }
    try {
      if (c.unreadable && mentions(c.argv) && c.argv.some((a) => /\bpush\b/.test(a))) throw new Unread('push');
      if (c.name !== 'git') continue;
      const { sub, rest } = gitArgs(c.argv);
      if (sub === undefined) continue;
      const at = c.argv.length - rest.length - 1;
      if (!readable(c, at) || pushAliases(c, at).length) throw new Unread('push');
      if (MOVES.has(sub)) line.moved = true;
      else if ((sub === 'checkout' || sub === 'switch') && switchedTo(c, at) !== undefined) line.switched = true;
      if (sub !== 'push') continue;
      if (c.wsl) throw new Unread('wsl');
      const target = toMain(c, at);
      const commit = target && unproven(c, at, state, target, line, end, isDocsOrConfig);
      if (commit) return { commit };
    } catch (e) { why ??= Object.hasOwn(UNREAD, e.why ?? '') ? e.why : 'git'; }
  }
  return why ? { why } : null;
}

const unread = (why) => ({ verdict: 'info', reason: UNREAD[why] });

// Every reading of the line: a deny for a commit with no proof, over an info line, over null. Nothing leaves it: an error that
// reached the core would block the push, and this rule only records.
async function suiteFinding(ctx) {
  try {
    if (workerDecision(ctx)?.check.decision === 'deny') return null;
    const { hits, readings, state } = read(ctx);
    if (!['push', 'force-push', 'unreadable'].some((rule) => hits.has(rule))) return null;
    const { isDocsOrConfig } = await import('../../tools/risk-tier/risk-tier.mjs'); // loaded here, so that a failure stays in this rule
    const { cwd } = ctx.input;
    // a push state check that ran out of time already showed that git does not answer here
    const end = state === 'timeout' ? 0 : Math.min(Date.now() + suiteCapMs(), ctx.deadline - 1000);
    let why;
    for (const parsed of readings) {
      const found = suiteReading(parsed, typeof cwd === 'string' ? cwd : '', end, isDocsOrConfig);
      if (found?.commit) {
        return {
          verdict: 'deny',
          reason: SUITE_REASON,
          once: found.commit,
          recover: ctx.isMain
            ? `run ${SUITE_COMMAND} on a clean tree at the commit you push; or ask the owner, and with their agreement the main thread may start the command with the line # kaizen-allow suite: "<the owner's words>", their own words in quotes.`
            : `a subagent never publishes: ask the orchestrator, who runs ${SUITE_COMMAND} and pushes.`,
        };
      }
      why ??= found?.why;
    }
    return why ? unread(why) : null;
  } catch { return unread('error'); }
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
const read = (ctx) => {
  if (!memo.has(ctx)) memo.set(ctx, publishing(typeof ctx.input.tool_input?.command === 'string' ? ctx.input.tool_input.command : '', ctx.input.tool_name === 'PowerShell' ? 'powershell' : 'sh', ctx.input.cwd, ctx.deadline));
  return memo.get(ctx);
};

// A line the worker rule already denied starts no git query here either.
const localMergeRule = {
  name: 'local-merge',
  hatchValid: ownerQuote,
  check: (ctx) => {
    if (workerDecision(ctx)?.check.decision === 'deny') return null;
    const { cwd } = ctx.input;
    const verdict = localMerge(read(ctx).readings, typeof cwd === 'string' && cwd ? cwd : process.cwd(), ctx.deadline);
    return verdict && {
      verdict,
      reason: verdict === 'deny' ? MERGE_REASON : MERGE_UNKNOWN,
      recover: ctx.isMain
        ? `${verdict === 'ask' ? 'write the folder and the ref as plain text, or ' : ''}ask the owner; with their agreement the main thread may start the command with the line # kaizen-allow local-merge: "<the owner's words>", their own words in quotes.`
        : 'a subagent never merges into a shared branch: ask the orchestrator, who asks the owner.',
    };
  },
};

// Before the rule push in the list, so that it is judged also when that one stops the line.
const suiteRule = { name: 'suite', recordsFirst: true, hatchValid: ownerQuote, check: suiteFinding };

const rules = [workerRule, suiteRule, ...Object.entries(REASONS).map(([name, reason]) => ({
  name,
  hatchValid: HATCH[name] ?? ownerQuote,
  check: (ctx) => unlessDenied(ctx, () => {
    const { hits, subject, state } = read(ctx);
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
})), localMergeRule];

runGuard({ name: 'publish-guard', rules });
