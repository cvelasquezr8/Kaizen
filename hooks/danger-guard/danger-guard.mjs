// danger-guard: PreToolUse hook for Bash and PowerShell. It stops destructive, outward and unrecoverable commands:
// recursive or unrecoverable deletes, pushes, hard resets, protected branch deletes, process kills by name or of a PID
// outside the calling session, SQL
// without WHERE, `sed -i` on a CRLF file (ask), --no-verify, `git add` of a sensitive path, `cat` or `tee` that waits forever on stdin, and commit/push/merge/rebase/tag/reset by a subagent.
// It only parses and classifies the command; it never runs it (it starts git, to check a delete, and reads the process list).
// See README.md in this folder and hooks/lib/README.md for the modes and the hatch.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { runGuard, ownerQuote } from '../lib/guard-core.mjs';
import { parse, isParam, gitArgs } from '../lib/shell-parse.mjs';
import { normalizePath, isInside, sensitiveKind } from '../lib/path-policy.mjs';
import { outsideSession } from '../lib/process-tree.mjs';
import { inTemp, plainAbsolute } from '../lib/scratch.mjs';
import { SAFE, SAFE_ENV, safeArgs } from '../lib/safe-git.mjs';
import { machineRules } from './machine-safety.mjs';

const PROTECTED_BRANCHES = new Set(['main', 'master', 'developer', 'develop']);
const SUBAGENT_GIT = new Set(['commit', 'push', 'merge', 'rebase', 'tag', 'reset']);
// Searches and listings run no hook, so `--no-verify` there is only text. git ignores an alias named like any of these.
const READ_ONLY_GIT = new Set(['grep', 'log', 'show', 'diff', 'rev-list', 'shortlog']);
const DELETERS = new Set(['rm', 'rmdir', 'rd', 'del', 'erase', 'remove-item', 'ri']);
const SWITCH_STYLE = new Set(['rmdir', 'rd', 'del', 'erase']); // `/s /q` switches, in any shell
const CHDIR = new Set(['cd', 'chdir', 'pushd', 'popd', 'set-location', 'sl', 'push-location']);
const UNRESOLVED = /[$%`]/; // a variable left in a path: the target is unknown
const GLOB = /[*?[]/;
const EXPANDS = /[$%`*?[{]/; // a word the shell may expand or split: its final text is not the text written
const GLOB_OR_BRACE = /[*?[{]/; // the part of EXPANDS that quotes turn into plain text
const SQL = /\b(?:delete\s+from\s+[^\s;]+|update\s+[^\s;]+\s+set\b)[^;]*/gi;
// An UPDATE may name its table by an alias (`users u`, `users AS u`). Two free words before `set` also read as prose, so that form counts
// only when a name or a column list is assigned after SET and neither word ends in a dot. Without AS, the table is also not an article,
// determiner or pronoun, and the alias is not a linking, modal or auxiliary word. It has an expression of its own, so a match of it never
// takes the place of a match of SQL.
const SQL_NAME = /[\w.$"`[\]]+/.source;
// A name that is assigned to: any letter, and bracket or backtick names with spaces in them. Their length is bounded (SQL Server takes
// 128 characters), so a long run of unclosed brackets is not scanned to its end from every `update`.
const SQL_TARGET = /(?:\[[^\]\r\n]{0,128}\]|`[^`\r\n]{0,128}`|[\w.$"]|[^\x00-\x7F\s])+/.source;
const SQL_COLUMNS = String.raw`\(\s*${SQL_TARGET}(?:\s*,\s*${SQL_TARGET})*\s*\)`;
const NOT_A_TABLE = 'the|a|an|this|that|these|those|my|our|your|his|her|its|their|all|each|every|both|some|any|no|another|other|it|them|me|us|him';
const NOT_AN_ALIAS = 'set|and|or|then|to|that|which|but|will|would|must|should|shall|can|could|may|might|do|does|did|is|are|was|were|has|have|had|before|after|when|if';
const SQL_ALIASED = new RegExp(String.raw`\bupdate\s+(?:${SQL_NAME}(?<!\.)\s+as\s+|(?!(?:${NOT_A_TABLE})\s)${SQL_NAME}(?<!\.)\s+(?!(?:${NOT_AN_ALIAS})\b))${SQL_NAME}(?<!\.)\s+set(?=\s+${SQL_TARGET}(?:\s*=|[-+*/%&|^]=)|\s*${SQL_COLUMNS}\s*=)[^;]*`, 'gi');
// shortcut: quotes are SQL-standard ('' and "" doubled), no backslash escapes; an unterminated quote or comment is left as is.
const QUOTED_OR_COMMENT = /'(?:[^']|'')*'|"(?:[^"]|"")*"|\/\*[\s\S]*?\*\//g;
const hollow = (text) => text.replace(QUOTED_OR_COMMENT, (m) => (m[0] === '/' ? ' ' : m[0] + m[0])); // text in a literal or comment is not SQL

// Their hatch reason must quote the owner, and those words are a decision: they pass the retry cap and the session ceiling.
const OWNER_CAP_RULES = new Set(['process-kill', 'git-clean', 'reset-hard', 'no-verify', 'protected-branch-delete']);
const OWNER_RULES = new Set(['push', 'force-push', ...OWNER_CAP_RULES]); // push and force-push quote the owner too, but the two limits still stop them
// The finding for a delete of a path whose state cannot be read: it is logged under delete-unrecoverable, as a critical rule of its own.
const UNREADABLE = 'delete-unreadable';
const isPid = (s) => /^[1-9]\d*$/.test(s);
const baseName = (w) => w.replace(/^.*[\\/]/, '').toLowerCase().replace(/\.(exe|cmd|bat|com)$/, '');
const KILL_WORDS = new Set(['taskkill', 'kill', 'pkill', 'killall', 'stop-process', 'spps', 'invoke-cimmethod', 'invoke-wmimethod', 'icim', 'iwmi']);
const TERMINATORS = new Set(['invoke-cimmethod', 'invoke-wmimethod', 'icim', 'iwmi']);
// PowerShell parameters that take a value, so the value is not a kill target
const PS_COMMON_VALUE = /^-(?:ea|erroraction|ev|errorvariable|wa|warningaction|wv|warningvariable|infa|informationaction|iv|informationvariable|ov|outvariable|ob|outbuffer|pv|pipelinevariable)$/i;

// PowerShell binds `a,b` as a list: every unquoted comma in argv[k] ends a piece
const pieces = (c, k) => {
  const w = c.argv[k] ?? '';
  let from = 0;
  const out = (c.cuts[k] ?? []).map((cut) => { const piece = w.slice(from, cut); from = cut + 1; return piece; });
  return [...out, w.slice(from)];
};

// A dry run only when every option before `--` is one of `shorts` (letters, alone or clustered) or `longs`, all read without a value,
// and -n or --dry-run is among them. git also takes abbreviated long options and options with a value (-e, -o, --repo), so any other
// option could cancel the dry run or swallow the -n as its value: it is not a dry run. A word that may expand ($( ), a variable, a glob)
// could become --no-dry-run, so one before `--` is not a dry run either.
const dryRun = (rest, shorts, longs) => {
  let dry = false;
  for (const a of rest) {
    if (a === '--') break;
    if (EXPANDS.test(a)) return false;
    if (!/^-./.test(a)) continue;
    if (a.startsWith('--')) {
      if (!longs.includes(a)) return false;
      dry ||= a === '--dry-run';
    } else {
      if (![...a.slice(1)].every((ch) => shorts.includes(ch))) return false;
      dry ||= a.includes('n');
    }
  }
  return dry;
};

// Options of git branch, reset and clean whose value may be the next word: that word is neither an option nor the `--` that ends them.
// `short` is a cluster that ends in the letter taking the value (letters after it would be the value).
const VALUE_OPTIONS = {
  branch: { short: /^-[^-ut]*u$/, long: ['--set-upstream-to', '--contains', '--no-contains', '--with', '--without', '--merged', '--no-merged', '--points-at', '--sort', '--format', '--forked', '--delete-merged'] },
  reset: { short: /^-[^-]*U$/, long: ['--pathspec-from-file', '--unified', '--inter-hunk-context'] },
  clean: { short: /^-[^-e]*e$/, long: ['--exclude'] },
};

// The words git reads as options. A shortened long option is not read as taking a value; a `--` right after one is only not trusted to
// end the options, so nothing behind it is missed.
const optionWords = (rest, { short, long }) => {
  const options = [];
  for (let i = 0; i < rest.length && rest[i] !== '--'; i++) {
    const a = rest[i];
    options.push(a);
    if (long.includes(a) || short.test(a) || (rest[i + 1] === '--' && a.length > 2 && long.some((o) => o.startsWith(a)))) i++;
  }
  return options;
};

// The words of `git clean` without its exclude patterns (-e <p>, -e<p>, -e at the end of a cluster, --exclude <p>, --exclude=<p>), so
// dryRun reads options only: the word taken as a pattern is never one. null when a command with a pattern cannot be trusted as a preview:
// - no -n or --dry-run stands before the first pattern and the first path: Windows PowerShell passes a word that holds a quote, or a space
//   and a last backslash, as one argument together with the words after it, so git never sees an -n that follows;
// - a pattern is missing or empty (PowerShell drops an empty word, so the next one becomes the pattern), or a word before `--` is a variable or a substitution, or in PowerShell (the tool, or the inner command) a
//   `( )`, a splat or a comma list, any of which may become other words;
// - a pattern holds `$`, `%` or a backtick, or a glob or brace and `line` does not hold that same pattern between quotes.
const withoutExcludes = (c, rest, line, powershellTool) => {
  const words = [];
  const patterns = [];
  let lead = 0; // how many of `words` stand before the first pattern
  let i = 0;
  for (; i < rest.length && rest[i] !== '--'; i++) {
    const short = /^-([^-e]*)e(.*)$/s.exec(rest[i]);
    const long = /^--exclude(?:=(.*))?$/s.exec(rest[i]);
    if (!short && !long) { words.push(rest[i]); continue; }
    if (short?.[1]) words.push(`-${short[1]}`);
    if (!patterns.length) lead = words.length;
    patterns.push((short ? short[2] || undefined : long[1]) ?? rest[++i]);
  }
  if (!patterns.length) return rest;
  const path = words.findIndex((w) => !/^-./.test(w));
  const head = words.slice(0, path < 0 ? lead : Math.min(path, lead)); // the options before the first pattern and the first path
  if (!head.some((w) => /^(?:--dry-run$|-[^-]*n)/.test(w))) return null;
  const powershell = powershellTool || c.shell === 'powershell';
  const from = c.argv.length - rest.length; // where `rest` starts in the parser's lists
  const expands = (w, k) => !c.literal[from + k] || (powershell && (w.startsWith('@') || w.includes('(') || c.cuts[from + k].length > 0));
  if (patterns.some((p) => !p) || rest.slice(0, i).some(expands)) return null;
  const quoted = (p) => line.includes(`'${p}'`) || line.includes(`"${p}"`);
  if (patterns.some((p) => /[$%`]/.test(p) || (GLOB_OR_BRACE.test(p) && !quoted(p)))) return null;
  return [...words, ...rest.slice(i)];
};

// Options of git before the subcommand whose value is the next word, as in gitArgs: that value is never read as an option.
const GIT_VALUE_OPTIONS = new Set(['-C', '--git-dir', '--work-tree', '--namespace', '--attr-source']);

// `clean.requireForce` set to anything but true makes `git clean` delete without -f. The last setting wins; a value that comes from the
// environment (--config-env) cannot be read here, so it counts as off. Returns what turned it off, for the log, or ''.
const cleanNeedsNoForce = (globals) => {
  let cause = '';
  for (let i = 0; i < globals.length; i++) {
    const a = globals[i];
    if (GIT_VALUE_OPTIONS.has(a)) { i++; continue; }
    const attached = a.startsWith('--config-env=');
    const fromEnv = attached || a === '--config-env';
    if (a !== '-c' && !fromEnv) continue;
    const setting = /^clean\.requireforce(?:=(.*))?$/is.exec(attached ? a.slice('--config-env='.length) : globals[++i] ?? '');
    if (!setting) continue;
    if (fromEnv) cause = 'setting-env';
    else cause = setting[1] === undefined || /^(?:true|yes|on|[1-9]\d*)$/i.test(setting[1]) ? '' : 'setting-off';
  }
  return cause;
};

// The options of `git commit` read in order, each with its arity: the value of an option is never an option, and nothing after `--` is
// one. -n, --no-verify and any abbreviation of it that git still accepts skip the hooks. A long option that is a unique prefix of a value
// option (--mess) takes the next word as its value, even a `--`. A long option that is neither a known option nor such a prefix may be
// one that takes a value, so a `--` after it is not trusted to end the options and the rest is still scanned.
const COMMIT_VALUE = new Set(['--message', '--file', '--author', '--date', '--template', '--trailer', '--cleanup', '--reuse-message', '--reedit-message', '--fixup', '--squash', '--pathspec-from-file']);
const COMMIT_FLAG = new Set(['--all', '--amend', '--no-edit', '--edit', '--allow-empty', '--allow-empty-message', '--signoff', '--no-signoff', '--only', '--include', '--interactive', '--patch', '--verbose', '--quiet', '--dry-run', '--short', '--branch', '--porcelain', '--long', '--null', '--status', '--no-status', '--reset-author', '--verify', '--no-post-rewrite', '--gpg-sign', '--no-gpg-sign', '--untracked-files']);
const commitSkipsHooks = (rest) => {
  let unsure = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--') { if (!unsure) return false; continue; }
    if (a.startsWith('--')) {
      if (a.length >= 5 && '--no-verify'.startsWith(a)) return true;
      if (a.includes('=') || COMMIT_FLAG.has(a)) continue; // the value is attached, or there is none
      if (COMMIT_VALUE.has(a) || [...COMMIT_VALUE].filter((o) => o.startsWith(a)).length === 1) i++;
      else unsure = true;
    } else if (/^-[A-Za-z]/.test(a)) {
      for (let k = 1; k < a.length; k++) {
        if (a[k] === 'n') return true;
        if ('mFCct'.includes(a[k])) { if (k === a.length - 1) i++; break; } // the rest of the cluster, or the next word, is its value
        if ('uS'.includes(a[k])) break; // -u and -S take an optional value, only attached: the rest of the cluster, never the next word
      }
    }
  }
  return false;
};

const CRLF_HEAD_BYTES = 64 * 1024;
const NETWORK_PATH = /^[\\/]{2}/; // UNC, //host/share and \\?\UNC\: touching an unreachable share blocks for about 20 s
const STDIN_READER = /^(?:.*\/)?(cat|tee)(?:\.exe)?$/i; // cat, tee, a path ending in /cat or /tee, cat.exe
const INPUT_REDIRECTS = new Set(['<', '<<', '<<-', '<<<', '<>', '<&']); // a file, heredoc, here-string or descriptor feeds stdin
const SED_FLAGS = 'bnrEsuz'; // short options that take no value (i, e, f and l are handled apart)

const NAMES = [
  'unknown-command', 'subagent-git', 'recursive-delete', 'delete-unrecoverable', 'delete-recoverable', 'push', 'force-push', 'reset-hard',
  'git-clean', 'protected-branch-delete', 'process-kill', 'subagent-process-kill', 'sql-no-where', 'no-verify', 'git-add-sensitive', 'sed-inplace-crlf', 'stdin-wait',
];

const filters = new Map(); // a folder -> what git answered about its filters
// git in the command's cwd. An answer ("not a repository", "outside the repository") is not an error; anything else is.
function gitOut(cwd, args) {
  const start = (words) => spawnSync('git', [...SAFE, ...words], { cwd, encoding: 'utf8', timeout: 2000, env: { ...process.env, ...SAFE_ENV, GIT_OPTIONAL_LOCKS: '0' } });
  // One command may name many files of one folder: its filters are asked once.
  const ask = (words) => {
    if (!filters.has(cwd)) filters.set(cwd, start(words));
    return filters.get(cwd);
  };
  const { failed, args: safe } = safeArgs(args, ask);
  const r = failed ?? start(safe);
  if (r.error || r.status === null) throw new Error(`git ${args[0]} could not run: ${r.error?.message ?? 'timed out'}`);
  if (r.status === 0) return r.stdout;
  if (/not a git repository|outside repository|cannot use bare repository/.test(r.stderr)) return null;
  throw new Error(`git ${args[0]} failed: ${r.stderr.trim().slice(0, 200)}`);
}

// The lstat of a target: undefined when nothing is there, { unreadable: <error code> } when its state cannot be read (Windows answers
// EISDIR for a Linux symlink over a WSL share).
function lstatOf(abs) {
  try { return fs.lstatSync(abs, { throwIfNoEntry: false }); } catch (e) { return { unreadable: e.code ?? 'no error code' }; }
}

// One named file that git tracks and has no uncommitted change in: `git checkout` brings it back.
function recoverable(cwd, abs, stat) {
  if (!stat?.isFile()) return false; // a folder lists its files; a missing file has nothing to delete
  const tracked = gitOut(cwd, ['ls-files', '-z', '--', abs]);
  if (tracked === null || tracked.split('\0').filter(Boolean).length !== 1) return false;
  return gitOut(cwd, ['status', '--porcelain=v1', '-z', '--', abs]) === '';
}

// A regular file with a CRLF in its first 64 KiB. Any read problem (missing, a folder, no access) counts as no; it never throws.
function hasCrlf(abs) {
  let fd;
  try {
    if (!fs.statSync(abs).isFile()) return false;
    fd = fs.openSync(abs, 'r');
    const buf = Buffer.alloc(CRLF_HEAD_BYTES);
    return buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0)).includes('\r\n');
  } catch {
    return false;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* the answer is already known */ }
  }
}

function analyze(ctx) {
  const { input, isMain } = ctx;
  const command = typeof input.tool_input?.command === 'string' ? input.tool_input.command : '';
  const parsed = parse(command, input.tool_name === 'PowerShell' ? 'powershell' : 'sh');
  const found = new Map();
  const add = (rule, verdict, reason, recover, subject, trigger) => {
    const line = OWNER_RULES.has(rule) ? `# kaizen-allow ${rule}: "<owner words>", the owner's own words in quotes` : `"# kaizen-allow ${rule}: <reason>"`;
    const exception = isMain ? ` With the owner's agreement the main thread may start the command with the line ${line}.` : '';
    if (!found.has(rule)) found.set(rule, { verdict, reason, recover: `${recover}${verdict === 'info' || rule === UNREADABLE ? '' : exception}`, subject, trigger });
  };
  if (parsed.unknown) add('unknown-command', 'ask', 'The command runs another command line this guard cannot read.', 'run the plain command without the wrapper, or ask the owner.');

  const scratch = typeof input.scratchpad_dir === 'string' ? input.scratchpad_dir : '';
  const start = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  // shortcut: only a `cd` of the main shell moves `cwd`. A `cd` inside ( ) or a wrapper has a scope of its own that is not
  // tracked: after one, relative targets inside any ( ) or wrapper are unknown (`blind`); upgrade when a corpus case needs scoping.
  let cwd = start;
  let known = true;
  let nestedCd = false;
  let blind = false;
  const resolve = (p) => ((!known || blind) && !/^(?:[A-Za-z]:|[\\/~$%])/.test(p) ? null : normalizePath(p, { cwd }));
  const unsafe = (p) => p === null || UNRESOLVED.test(p) || !scratch || !isInside(p, scratch);

  const deletion = (c, temp) => {
    const ps = c.shell === 'powershell';
    const named = ps || c.name === 'remove-item' || c.name === 'ri'; // -Recurse, -Path ... are named parameters
    const switches = SWITCH_STYLE.has(c.name) || c.shell === 'cmd';
    let recursive = false;
    let globbed = false;
    let literal = false;
    const targets = [];
    const args = c.argv.slice(1);
    const targetsAt = (k) => pieces(c, k);
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (literal || !/^-./.test(a)) {
        if (!literal && switches && /^\/[a-z](?::.*)?$/i.test(a)) recursive ||= /^\/s$/i.test(a);
        else targets.push(...targetsAt(i + 1));
      } else if (a === '--') literal = true;
      else if ((named && isParam(a, 'recurse', 1)) || a === '--recursive' || (c.name === 'rm' && !ps && /^-[a-zA-Z]*[rR][a-zA-Z]*$/.test(a))) recursive = true;
      else if (named && (isParam(a, 'path', 1) || isParam(a, 'literalpath', 1))) targets.push(...targetsAt(++i + 1));
      else if (named && (isParam(a, 'include', 1) || isParam(a, 'exclude', 1) || isParam(a, 'filter', 2))) { i++; globbed = true; }
    }
    // A target written as a plain absolute path strictly inside the system temp folder is scratch too: no variable, glob or brace to expand,
    // and (temp) nothing earlier in the line could have made a link or moved a folder there.
    const scratchPath = (t) => temp && inTemp(plainAbsolute(t, { tool: c.shell === 'sh' ? 'Bash' : 'PowerShell' }));
    const outside = targets.map((t) => ({ t, p: resolve(t) })).filter(({ t, p }) => unsafe(p) && !scratchPath(t));
    if (targets.length && !outside.length) return; // everything is inside the scratchpad or the temp folder
    const subject = outside[0]?.p ?? undefined;
    if (recursive) return add('recursive-delete', 'deny', 'Recursive delete of a folder outside the scratchpad directory.', 'delete only inside the scratchpad directory, or move the folder to a backup instead of deleting it.', subject);
    // every named path is read before git is asked, so an unreadable one is found wherever it stands on the line
    const stats = outside.map(({ p }) => (p && !GLOB.test(p) && !UNRESOLVED.test(p) ? lstatOf(p) : null));
    const unread = stats.find((s) => s?.unreadable)?.unreadable;
    if (unread) return add(UNREADABLE, 'deny', `Delete of a path whose state cannot be read (lstat failed: ${unread}), so git cannot be shown to restore it.`, 'find out why the path cannot be read, move it to a backup instead of deleting it, or stop and ask the owner; no allow line opens this case.', subject);
    if (!globbed && outside.length && outside.every(({ p }, i) => stats[i] && recoverable(start, p, stats[i]))) {
      return add('delete-recoverable', 'info', 'Delete of one tracked file with no uncommitted changes (git checkout restores it).', '', subject);
    }
    add('delete-unrecoverable', 'deny', 'Delete of a file git cannot restore: untracked, modified, a folder, a pattern or an unnamed target.', 'name one tracked file with no uncommitted changes, move it to a backup, or delete inside the scratchpad directory.', subject);
  };

  const git = (c) => {
    const { sub, rest, dirs, workTree } = gitArgs(c.argv);
    const letters = rest.filter((a) => /^-[A-Za-z]+$/.test(a)).join('');
    const long = (re) => rest.some((a) => re.test(a));
    const options = Object.hasOwn(VALUE_OPTIONS, sub) ? optionWords(rest, VALUE_OPTIONS[sub]) : [];
    if (!isMain && SUBAGENT_GIT.has(sub)) add('subagent-git', 'deny', `A subagent may not run git ${sub}.`, 'ask the orchestrator to run it; workers never commit, push or move history.');
    if (sub === 'commit' ? commitSkipsHooks(rest) : !READ_ONLY_GIT.has(sub) && long(/^--no-verify$/)) add('no-verify', 'deny', 'Git hooks must not be skipped.', 'run the command without --no-verify and fix what the hooks report.');
    if (sub === 'push' && isMain && !dryRun(rest, 'nfuvq', ['--dry-run', '--force', '--set-upstream', '--verbose', '--quiet'])) {
      if (letters.includes('f') || long(/^--force(?:-with-lease|-if-includes)?(?:=|$)/) || rest.some((a) => /^\+[^+]/.test(a))) add('force-push', 'deny', 'A force push rewrites the remote history.', 'do not force push; ask the owner and quote the owner words in the hatch reason.');
      else add('push', 'deny', 'A push needs the owner.', 'ask the owner; the hatch reason must quote the owner words.');
    }
    if (sub === 'reset' && options.includes('--hard')) add('reset-hard', 'deny', 'git reset --hard throws away uncommitted work.', isMain ? 'use git reset --soft or git stash, or move the work to a backup first.' : 'ask the orchestrator; a subagent has no hatch.');
    const preview = sub === 'clean' ? withoutExcludes(c, rest, command, input.tool_name === 'PowerShell') : null;
    if (sub === 'clean' && !(preview && dryRun(preview, 'nfdxXq', ['--dry-run', '--force', '--quiet']))) {
      const off = cleanNeedsNoForce(c.argv.slice(1, c.argv.length - rest.length - 1));
      if (off || letters.includes('f') || long(/^--force$/)) { // any word with an f raises; the log names the force option only when git reads one
        const forced = options.some((a) => a === '--force' || /^-[A-Za-df-z]*f/.test(a)); // after -e, the rest of a cluster is its value
        add('git-clean', 'deny', 'git clean deletes untracked files for good.', 'run git clean -n to list them and delete named files one by one.', undefined, forced ? 'force-option' : off || undefined);
      }
    }
    // git also drops a merged branch with -d. -u and -t take an attached value, so a `d` after them belongs to that value.
    if (sub === 'branch' && options.some((a) => a === '--delete' || (/^-[A-Za-z]+$/.test(a) && (a.includes('D') || a.split(/[ut]/)[0].includes('d'))))
      && rest.some((a) => PROTECTED_BRANCHES.has(a.replace(/^refs\/heads\//, '')))) add('protected-branch-delete', 'deny', 'Deleting a protected branch.', 'keep main, master, developer and develop; ask the owner.');
    if (sub === 'add') {
      const base = dirs.reduce((b, d) => normalizePath(d, { cwd: b }), cwd);
      const tree = workTree ?? c.env.GIT_WORK_TREE; // the pathspecs are relative to the work tree
      const cwdAdd = tree && !UNRESOLVED.test(tree) ? normalizePath(tree, { cwd: base }) : base;
      const hit = rest.filter((a) => a !== '--' && !a.startsWith('-')).find((a) => sensitiveKind(a, { cwd: cwdAdd }));
      if (hit) add('git-add-sensitive', 'deny', 'Staging a sensitive file.', 'add only the named non-secret files; keep secrets out of git.', hit);
    }
  };

  // sed -i writes through a temp file as LF, so a CRLF file comes back converted. The operands are the words after the options
  // (and after the script, unless -e or -f gave it); a glob or a variable is not expanded here, so it is never read.
  const sed = (c) => {
    if (c.unreadable) return; // what it really runs is unknown
    const args = c.argv.slice(1);
    let inPlace = false;
    let scripted = false;
    const files = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '--') { files.push(...args.slice(i + 1)); break; }
      if (/^--in-place(?:=|$)/.test(a)) inPlace = true;
      else if (/^--(?:expression|file)$/.test(a)) { scripted = true; i++; } else if (/^--(?:expression|file)=/.test(a)) scripted = true;
      else if (a === '--line-length') i++;
      else if (/^-[A-Za-z]/.test(a)) {
        for (let k = 1; k < a.length; k++) { // a cluster such as -ni or -Ei counts only while every letter is a sed option: -quiet is not one
          if (a[k] === 'i') { inPlace = true; break; } // the rest of the cluster is the backup suffix
          if ('efl'.includes(a[k])) { scripted ||= a[k] !== 'l'; if (k === a.length - 1) i++; break; } // the rest, or the next word, is its value
          if (!SED_FLAGS.includes(a[k])) break;
        }
      } else if (!a.startsWith('--')) files.push(a);
    }
    if (!inPlace) return;
    if (!scripted) files.shift(); // the first operand is the script
    for (const f of files) {
      // shortcut: a mapped network drive (Z:) looks local and is read; only UNC paths are skipped. Upgrade if one ever hangs the guard.
      const p = UNRESOLVED.test(f) || GLOB.test(f) || NETWORK_PATH.test(f) ? null : resolve(f);
      if (p && !p.startsWith('//') && hasCrlf(p)) return add('sed-inplace-crlf', 'ask', 'sed -i rewrites CRLF files as LF here.', 'edit with the Edit tool or a binary-safe node/python write, or restore CRLF after.', p);
    }
  };

  // A kill is allowed only when every target is a literal positive PID; any other target (a name, a filter, a tree, a
  // group, a job spec, a variable or a substitution) counts as a kill by name or tree.
  const killRule = isMain ? 'process-kill' : 'subagent-process-kill';
  const pidTargets = []; // the literal PIDs of the kills that passed; each must belong to the session of this hook
  const kill = (c) => {
    const args = c.argv.slice(1);
    const low = args.map((a) => a.toLowerCase());
    const why = (m, recover = 'kill one process by a literal PID that you started (taskkill /PID <n>, Stop-Process -Id <n>, kill <n>); never by name, as a tree or with a target built at run time.') => add(killRule, 'deny', `Process kill ${m}.`,
      `${recover}${isMain ? '' : ' A subagent has no hatch: ask the orchestrator; the hatch needs the owner words in quotes.'}`);
    const words = c.argv.map(baseName);
    // never a PID of this session, so it is never checked against its process table, and a literal PID is no way out
    if (c.wsl && KILL_WORDS.has(c.name)) why('inside WSL, where a PID is not a Windows process', 'a Linux PID cannot be shown to be a process this session started, so even a kill of one literal PID inside WSL needs the owner; never kill by name, as a group or tree, or with a target built at run time.');
    else if (c.unreadable && (words.some((w) => KILL_WORDS.has(w)) || (words.includes('wmic') && low.some((a) => /^(delete|terminate)$/.test(a))))) why('inside a wrapper this guard cannot read');
    else if (c.name === 'taskkill') {
      const pids = [];
      let wide = '';
      for (let i = 0; i < args.length; i++) {
        const o = /^[/-]+([a-z]+)$/i.exec(args[i])?.[1].toLowerCase();
        if (o === 'im') wide ||= 'by image name';
        else if (o === 't') wide ||= 'of a whole tree';
        else if (o === 'fi') wide ||= 'by a filter';
        else if (o === 'pid') pids.push(args[++i] ?? '');
        else if (o === 's') { wide ||= 'on a remote system'; i++; } // a remote host: the local session cannot own its PIDs
        else if (o === 'u' || o === 'p') i++; // user and password take a value
      }
      if (wide) why(wide);
      else if (!pids.length) why('without /PID');
      else if (!pids.every(isPid)) why('with a PID that is not a literal number');
      else pidTargets.push(...pids);
    } else if (c.name === 'pkill' || c.name === 'killall') why('by name');
    else if (c.name === 'kill' && c.shell !== 'powershell') {
      if (/^-l$/i.test(args[0] ?? '')) return; // only lists the signal names
      // a leading signal (-9, -KILL, -s KILL) is not a target, and `--` ends the options
      let i = /^-[sn]$/.test(args[0] ?? '') ? 2 : /^-[a-z0-9]+$/i.test(args[0] ?? '') ? 1 : 0;
      if (args[i] === '--') i++;
      const targets = args.slice(i);
      if (!targets.length || !targets.every(isPid)) why('with a target that is not a literal PID');
      else pidTargets.push(...targets);
    } else if (c.name === 'stop-process' || c.name === 'spps' || c.name === 'kill') {
      const ids = [];
      for (let i = 0; i < args.length; i++) {
        if (!/^-[a-z]+$/i.test(args[i])) ids.push(...pieces(c, i + 1));
        else if (isParam(args[i], 'name', 1) || isParam(args[i], 'inputobject', 2)) return why('by name or by object');
        else if (PS_COMMON_VALUE.test(args[i])) i++;
      }
      if (!ids.length || !ids.every(isPid)) why('with a target that is not a literal PID');
      else pidTargets.push(...ids);
    } else if (c.name === 'wmic' && low[0] === 'process') {
      const act = low.findIndex((a, i) => a === 'delete' || (a === 'call' && low[i + 1] === 'terminate'));
      if (act >= 0) { // only `where processid=<n>` names one PID
        const pid = /^whereprocessid=([1-9]\d*)$/.exec(low.slice(1, act).join(''))?.[1];
        if (pid) pidTargets.push(pid); else why('through wmic');
      }
    } else if (TERMINATORS.has(c.name) && low.some((a) => /(?:^|:)terminate$/.test(a))) why('through a Terminate call');
    else if (c.shell === 'powershell' && /^[$([]/.test(c.argv[0]) && c.argv.some((w) => /\.(?:kill|terminate)\(/i.test(w))) why('through a Kill() call');
  };

  // SQL that cat, echo or printf only writes is data, not a statement this call runs. Exempt: (i) the only output redirect is `>`, `>>`
  // or `>|` to a plain file, the command feeds no pipe, and nothing else on the line can read the file back (no other word has a
  // variable, glob or brace, and none holds the file's name); (ii) the only command of a `$( )` substitution of a `git commit` (the
  // message). Every other consumer, pipe, device, descriptor or process substitution keeps the scan.
  const cmds = parsed.commands;
  const PLAIN_FILE = /^(?:[A-Za-z]:)?[A-Za-z0-9._\-/\\ ]+$/;
  const BAD_FILE = /^\/\/|^\/(?:dev|proc)(?:\/|$)/i; // a UNC or device path, /dev, /proc
  const DEVICE_NAME = /^(?:con|nul|prn|aux|com\d|lpt\d)(?:\..*)?$/i;
  const FD_REDIRECT = /(?:^|[\s;&|()])\d+>/; // the parser drops a descriptor number, so `2>` reads like `>`: any such word voids the file exemption
  const sqlData = (c, k) => {
    if (!['cat', 'echo', 'printf'].includes(c.name) || c.shell !== 'sh' || c.op === '|') return false;
    const out = c.redirects.filter((r) => r.op.includes('>'));
    if (out.length > 1) return false;
    if (out.length === 1) {
      if (c.sub || c.keywords.length || FD_REDIRECT.test(command)) return false; // inside a group or a pipeline the output may not go to the file
      const file = out[0].target.replace(/\\/g, '/');
      const base = file.split('/').pop().toLowerCase();
      if (!['>', '>>', '>|'].includes(out[0].op) || !PLAIN_FILE.test(file) || BAD_FILE.test(file) || DEVICE_NAME.test(base) || /^\.*$/.test(base.trim())) return false;
      return cmds.every((o, j) => j === k || ![...o.argv, ...o.redirects.map((r) => r.target), ...Object.entries(o.env).flat()].some((w) => EXPANDS.test(w) || w.replace(/\\/g, '/').toLowerCase().includes(base)));
    }
    let p = k - 1;
    while (p >= 0 && cmds[p].depth >= c.depth) p--;
    if (c.via !== 'subst' || p < 0 || cmds[p].depth !== c.depth - 1 || cmds[p].name !== 'git' || gitArgs(cmds[p].argv).sub !== 'commit') return false;
    let e = p + 1;
    while (e < cmds.length && cmds[e].depth > cmds[p].depth) e++;
    return e === p + 2; // the substitution holds this command and nothing else
  };

  // cat with no file operand, and tee always, read standard input: with nothing feeding it the command waits forever. Fail open: the
  // rule is about hangs, not safety, and a false deny costs more than a miss. The parser drops the empty closers of a group, subshell,
  // loop or if (`)`, `}`, `done`, `fi`) together with the pipe or input redirect that follows them, so a command inside or right after
  // such a block may be fed and is never flagged. Left alone: a heredoc, here-string or input redirect; the right side of a pipe; a
  // command that has a keyword (`{`, `do`, `then`) or follows one in its run, ends a subshell (`)`) or follows a command that did; a
  // command in a subshell or pipeline at the top level, unless it is the left side of a pipe; a background job (bash gives it /dev/null
  // as stdin); a wrapper that is itself fed or backgrounded; any substitution.
  const feedsInput = (c) => c.heredocs.length > 0 || c.redirects.some((r) => INPUT_REDIRECTS.has(r.op));
  const sameLevel = (k) => { // the commands before k at its own depth in the same run (deeper ones belong to a wrapper's text)
    const out = [];
    for (let j = k - 1; j >= 0 && cmds[j].depth >= cmds[k].depth; j--) if (cmds[j].depth === cmds[k].depth) out.push(cmds[j]);
    return out;
  };
  const mayBeFed = (k) => {
    const c = cmds[k];
    const before = sameLevel(k);
    if (feedsInput(c) || c.op === '&' || c.op === ')' || before[0]?.op === '|' || before[0]?.op === ')') return true;
    if (c.keywords.length > 0 || before.some((o) => o.keywords.length > 0)) return true;
    return c.depth === 0 && c.sub && c.op !== '|'; // inside ( ) or on the right of a pipe; a wrapper's inner commands are always `sub`
  };
  const stdinWait = (c, k) => {
    if (c.shell !== 'sh' || input.tool_name === 'PowerShell' || c.unreadable || !STDIN_READER.test(c.argv[0])) return false;
    let options = true;
    for (const a of c.argv.slice(1)) {
      if (options && (a === '--help' || a === '--version')) return false; // prints and exits
      if (options && a === '--') options = false;
      else if (c.name === 'cat' && !(options && a.length > 1 && a.startsWith('-')) && a !== '-') return false; // a file operand: the lone dash is stdin
    }
    let j = k;
    for (;;) { // the command and every wrapper above it
      if (cmds[j].via === 'subst' || mayBeFed(j)) return false;
      let p = j - 1;
      while (p >= 0 && cmds[p].depth >= cmds[j].depth) p--;
      if (p < 0) return true;
      j = p;
    }
  };

  // The temp-folder delete exemption is a strict allowlist, so no form that is not listed can hide a link or a move that runs first or at the
  // same time (fail closed). All must hold: the raw line holds only plain characters (no separator, quote other than ASCII, expansion,
  // redirect, group or comment); it is one parsed command, known, and a deleter; its first raw word is that deleter, not a wrapper the parser
  // hides (time, nohup, env); and the call does not run in the background. Anything else takes the normal, non-exempt path.
  const PLAIN_LINE = /^[A-Za-z0-9._\-/\\:'" \t]+$/;
  const tempOk = PLAIN_LINE.test(command) && cmds.length === 1 && !parsed.unknown && DELETERS.has(cmds[0].name)
    && command.trim().split(/[ \t]+/)[0].replace(/['"\\]/g, '').toLowerCase() === cmds[0].name && !input.tool_input?.run_in_background;
  for (const [k, c] of cmds.entries()) {
    blind = c.sub && nestedCd;
    if (CHDIR.has(c.name)) {
      const dir = c.argv.slice(1).find((a) => !/^\/d$/i.test(a));
      if (c.sub) nestedCd = true;
      else if (dir && !UNRESOLVED.test(dir) && !/^-+$/.test(dir) && c.name !== 'popd') cwd = normalizePath(dir, { cwd }); else known = false;
      continue;
    }
    if (DELETERS.has(c.name)) deletion(c, tempOk);
    else if (c.name === 'git') git(c);
    else if (c.name === 'sed') sed(c);
    else kill(c);
    if (stdinWait(c, k)) add('stdin-wait', 'deny', 'This command reads standard input and nothing feeds it, so it waits forever.', 'give it its input: a heredoc (<<\'EOF\' ... EOF), a pipe, a < file, or a file operand; to write a file, use the Write tool.');
    if (c.name !== 'git' && !(c.name === 'wsl' && !c.unreadable) && !sqlData(c, k)) { // an unwrapped wsl only holds its program's words, which are scanned on the program
      const stmt = [...c.argv.slice(1), ...c.heredocs].flatMap((text) => [SQL, SQL_ALIASED].flatMap((re) => [...hollow(text).matchAll(re)]));
      if (stmt.some((m) => !/\bwhere\b/i.test(m[0].replace(/--[^\n]*/g, ' ')))) add('sql-no-where', 'deny', 'DELETE or UPDATE without a WHERE clause.', 'add a WHERE clause that names the rows, or run it on a copy first.');
    }
  }
  if (pidTargets.length && !found.has(killRule)) { // the process list is read once, and only for a kill by literal PID
    const outside = outsideSession(pidTargets);
    if (outside.length) add(killRule, 'deny', 'Process kill of a PID that belongs to another session or to the owner.',
      `kill only processes that descend from this session (the ones you started); PID ${[...new Set(outside)].join(', ')} cannot be shown to be one of them.${isMain ? '' : ' A subagent has no hatch: ask the orchestrator; the hatch needs the owner words in quotes.'}`);
  }
  return found;
}

// The machine safety rules are not handed a command over 64 KB: nested substitutions around a long text make their reading take
// longer than the guard has (the longest real call seen has about 55,000 characters). Every other rule reads it as always.
const MACHINE_MAX = 64 * 1024;
const recordOnly = machineRules.map((rule) => ({
  ...rule,
  check: (ctx) => (ctx.input.tool_input?.command?.length > MACHINE_MAX ? undefined : rule.check(ctx)),
}));

const memo = new WeakMap();
const rules = [...NAMES, UNREADABLE].map((name) => ({
  name: name === UNREADABLE ? 'delete-unrecoverable' : name,
  hatchValid: OWNER_RULES.has(name) ? ownerQuote : undefined,
  // a worker never kills by name or tree, and a path that cannot be read is never deleted: in any mode, with no hatch and no allowlist
  critical: name === 'subagent-process-kill' || name === UNREADABLE,
  enforce: name === 'process-kill', // the main thread is denied even while the guard is in log mode
  // the owner's quoted allow line still works after earlier strikes: the owner decided, and a kill inside WSL has no other way out
  ownerOverCap: OWNER_CAP_RULES.has(name),
  check: (ctx) => {
    if (!memo.has(ctx)) memo.set(ctx, analyze(ctx));
    return memo.get(ctx).get(name);
  },
}));

runGuard({ name: 'danger-guard', rules: [...rules, ...recordOnly] });
