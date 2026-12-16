// commit-guard: PreToolUse hook for Bash and PowerShell. On `git commit` it checks the message (Conventional header, no
// AI attribution, no internal ids, no workflow phrases, no private terms), the lines the commit adds (ids, token shapes),
// the staged file names (no sensitive file), the branch (not main, master, developer, develop) and, for the main thread,
// the approved-work list. It parses and classifies the command; it never runs it (the one process it starts is git).
// See README.md in this folder and hooks/lib/README.md for the modes and the hatch.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { runGuard, guardHome, BudgetExceeded } from '../lib/guard-core.mjs';
import { parse } from '../lib/shell-parse.mjs';
import { normalizePath, isInside, sensitiveKind } from '../lib/path-policy.mjs';
import { tokenClass } from '../lib/token-shapes.mjs';

const PROTECTED_BRANCHES = new Set(['main', 'master', 'developer', 'develop']);
const CHDIR = new Set(['cd', 'chdir', 'pushd', 'set-location', 'sl', 'push-location']);
const CONVENTIONAL = /^(?:feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(?:\([^()\s]+\))?!?: \S/;
const UNRESOLVED = /\$\(|`|\$\{|\$[A-Za-z_]/; // a substitution or variable: the shell decides the text
const HEREDOC_SUBST = /^\$\(\s*cat\s+<<-?\s*(['"]?)(\w+)\1[ \t]*\n([\s\S]*?)\n\t*\2[ \t]*\n?\s*\)$/;
// Detection patterns for text that must stay out of commits. Built from pieces where a literal would trip the repo's own scans.
// Task-id forms and private paths are ids anywhere. An item folder name ("007 - Setup") is one in a message only: on an added
// line `404 - used` is arithmetic. A bare `S3` or `L2` is not flagged at all (an AWS service, a cache level).
const DIFF_ID_PATTERNS = [/\b[A-Z]\d+-[A-Z]\d+\b/, new RegExp(`${'Initial'}[\\\\/]workspace`, 'i'), new RegExp(['kaizen', 'handshake'].join('-'), 'i')];
const ID_PATTERNS = [/\b\d{3} - [A-Z]/, ...DIFF_ID_PATTERNS];
const WORKFLOW_PATTERNS = [/\bhub decision\b/i, /\bas agreed\b/i];
const AI_PATTERNS = [
  /co-authored-by\s*:/i, /\bgenerated (?:with|by)\b/i, /\u{1F916}/u, /noreply@anthropic\.com/i,
  /\b(?:created|written|authored|assisted|made|produced|powered)\s+(?:with|by)\s+(?:claude|chatgpt|gpt|copilot|codex|gemini|an?\s+ai|ai)\b/i,
];
const ownerQuote = (reason) => /["“][^"”]{3,}["”]/.test(reason);

const NAMES = [
  'commit-format', 'ai-attribution', 'internal-id', 'workflow-phrase', 'private-term', 'secret-token', 'diff-internal-id', 'diff-secret-token',
  'staged-sensitive', 'protected-branch', 'unapproved-work', 'unreadable-message', 'private-terms-missing', 'missing-folder',
];

// Only ENOENT means "not created yet"; any other stat error is not a missing folder and stays an error.
function missing(dir) {
  try { fs.statSync(dir); return false; } catch (e) {
    if (e.code === 'ENOENT') return true;
    throw e;
  }
}

// End of the guard's time budget (ctx.deadline), set when a call is analyzed: a git process is cut short at the deadline
// so the guard answers in time instead of being killed by the hook timeout.
let deadline = Infinity;

// git in `dir`. Any failure is an error: a commit that cannot be inspected is not let through.
function git(dir, env, args, okStatus = [0]) {
  // The guard only reads: fsmonitor would start a daemon in every repo it inspects and change the git process count.
  const r = spawnSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.quotepath=off', ...args], {
    cwd: dir, encoding: 'utf8', timeout: Math.max(1, Math.min(2500, deadline - Date.now())), maxBuffer: 1 << 26, env: { ...process.env, ...env, GIT_OPTIONAL_LOCKS: '0' },
  });
  if (r.error?.code === 'ETIMEDOUT') throw new BudgetExceeded(`git ${args[0]} timed out`); // killed by its own timeout, maybe before the deadline: an overrun
  if (r.error || r.status === null) throw new Error(`git ${args[0]} could not run: ${r.error?.message ?? 'timed out'}`);
  if (!okStatus.includes(r.status)) throw new Error(`git ${args[0]} failed: ${r.stderr.trim().slice(0, 200)}`);
  return r;
}

// `git [-C dir] [-c k=v] [--git-dir=d] [--work-tree=d] <sub> <rest>`; the two repository options come back as GIT_* values.
function gitArgs(argv) {
  const dirs = [];
  const repo = {};
  let i = 1;
  for (; i < argv.length && argv[i].startsWith('-'); i++) {
    const m = /^--(git-dir|work-tree)(?:=(.*))?$/s.exec(argv[i]);
    if (argv[i] === '-C') dirs.push(argv[++i] ?? '.');
    else if (m) repo[m[1] === 'git-dir' ? 'GIT_DIR' : 'GIT_WORK_TREE'] = m[2] ?? argv[++i] ?? '';
    else if (/^(?:-c|--namespace)$/.test(argv[i])) i++;
  }
  return { sub: argv[i], rest: argv.slice(i + 1), dirs, repo };
}

// The options of `git commit` that decide the message and the files: -m -F -C -c --trailer --amend --no-edit -a and paths.
// `lit[i]` (from the parser) is true when rest[i] holds nothing the shell would expand; each message keeps it.
function commitOptions(rest, lit) {
  const o = { messages: [], files: [], reuse: [], trailers: [], paths: [], all: false, amend: false, noEdit: false, generated: false };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--') { o.paths.push(...rest.slice(i + 1)); break; }
    if (a.startsWith('--')) {
      const [name, ...v] = a.slice(2).split('=');
      const value = () => (v.length ? v.join('=') : rest[++i] ?? '');
      if (name === 'message') o.messages.push({ text: value(), lit: lit[i] }); // value() first: it may move i to the value's word
      else if (name === 'file') o.files.push(value());
      else if (name === 'reuse-message' || name === 'reedit-message') o.reuse.push(value());
      else if (name === 'trailer') o.trailers.push(value());
      else if (name === 'fixup' || name === 'squash') { value(); o.generated = true; } // git writes these messages itself
      else if (['author', 'date', 'cleanup', 'template', 'pathspec-from-file'].includes(name)) value();
      else if (name === 'all') o.all = true;
      else if (name === 'amend') o.amend = true;
      else if (name === 'no-edit') o.noEdit = true;
    } else if (/^-[A-Za-z]/.test(a)) {
      for (let k = 1; k < a.length; k++) {
        const ch = a[k];
        if (ch === 'a') o.all = true;
        else if ('mFCct'.includes(ch)) {
          const value = a.slice(k + 1) || rest[++i] || '';
          if (ch === 'm') o.messages.push({ text: value, lit: lit[i] }); else if (ch === 'F') o.files.push(value); else if (ch !== 't') o.reuse.push(value);
          break;
        }
      }
    } else o.paths.push(a);
  }
  return o;
}

const termsFile = () => path.join(guardHome(), 'private-terms.txt');
const readTerms = () => {
  try {
    return fs.readFileSync(termsFile(), 'utf8').split(/\r?\n/).map((l) => l.trim().toLowerCase()).filter((l) => l && !l.startsWith('#'));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
};

// Approved work: [{ repo, branch, plan, until }]. Returns '' when the repo and branch are listed and not expired, else why not.
function approval(top, branch) {
  let raw;
  try { raw = fs.readFileSync(path.join(guardHome(), 'state', 'approved-work.json'), 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return 'the approved-work list does not exist';
    throw e;
  }
  const list = JSON.parse(raw);
  if (!Array.isArray(list)) throw new Error('approved-work.json is not a list');
  const here = list.filter((e) => e && typeof e.repo === 'string' && isInside(top, e.repo) && isInside(e.repo, top));
  if (!here.length) return 'the repository is not in the approved-work list';
  const onBranch = here.filter((e) => e.branch === branch);
  if (!onBranch.length) return 'the branch is not in the approved-work list';
  const live = (u) => Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(u) ? `${u}T23:59:59.999` : u) > Date.now(); // a bare date lasts through that day
  return onBranch.some((e) => live(String(e.until))) ? '' : 'the approval for this branch has expired';
}

function analyze(ctx) {
  const { input, isMain } = ctx;
  deadline = ctx.deadline ?? Infinity;
  const command = typeof input.tool_input?.command === 'string' ? input.tool_input.command : '';
  const found = new Map();
  const add = (rule, verdict, reason, recover, extra = {}) => {
    const exception = isMain && verdict === 'deny' ? ` With the owner's agreement the main thread may start the command with the line "# kaizen-allow ${rule}: <reason>".` : '';
    if (!found.has(rule)) found.set(rule, { verdict, reason, recover: `${recover}${exception}`, ...extra });
  };

  let cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  let moved = false; // a cd in the command changed the folder
  for (const c of parse(command, input.tool_name === 'PowerShell' ? 'powershell' : 'sh').commands) {
    if (CHDIR.has(c.name)) {
      const dir = c.argv[1];
      if (dir && !/[$%`]/.test(dir)) { cwd = normalizePath(dir, { cwd }); moved = true; }
      continue;
    }
    if (c.name !== 'git') continue;
    const { sub, rest, dirs, repo } = gitArgs(c.argv);
    if (sub !== 'commit') continue;
    const dir = dirs.reduce((base, d) => normalizePath(d, { cwd: base }), cwd);
    // A folder the command itself names (cd or -C) may not exist yet (`cd new && git init && git commit`): there is no repository
    // to inspect, and spawning git there would crash. The hook's own folder is not checked: if it is gone, that stays an error.
    const gone = dirs.length && !missing(cwd) ? '-C folder' : moved && missing(cwd) ? 'cd target' : '';
    if (gone && missing(dir)) {
      add('missing-folder', 'ask', `The folder ${gone} does not exist yet, so the commit cannot be inspected.`, 'create the folder before the commit and commit in a separate command, or ask the owner.');
      continue;
    }
    const env = {};
    const given = { ...c.env, ...repo }; // the command-line options win over an environment prefix, as in git
    for (const k of ['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE']) if (given[k] && !/[$%`]/.test(given[k])) env[k] = normalizePath(given[k], { cwd: dir });
    const o = commitOptions(rest, (c.literal ?? []).slice(c.argv.length - rest.length));

    // ---- message ----
    const parts = [];
    let unreadable = false;
    for (const m of o.messages) {
      const h = HEREDOC_SUBST.exec(m.text);
      if (h) parts.push(h[3]); else if (!m.lit && UNRESOLVED.test(m.text)) unreadable = true; else parts.push(m.text);
    }
    for (const f of o.files) {
      if (f === '-' || f === '/dev/stdin') { if (c.heredocs.length) parts.push(c.heredocs.join('')); else unreadable = true; } else {
        try { parts.push(fs.readFileSync(path.resolve(dir, f), 'utf8')); } catch { unreadable = true; }
      }
    }
    for (const r of o.reuse) parts.push(git(dir, env, ['log', '-1', '--format=%B', r]).stdout);
    if (o.amend && o.noEdit && !parts.length && !unreadable) parts.push(git(dir, env, ['log', '-1', '--format=%B', 'HEAD']).stdout);
    parts.push(...o.trailers);
    if (unreadable) add('unreadable-message', 'ask', 'The commit message comes from a command or file this guard cannot read.', 'write the message with -m "..." or a heredoc, or ask the owner.');
    const text = parts.join('\n\n');
    const header = text.split(/\r?\n/).find((l) => l.trim())?.trim() ?? '';
    const fail = (rule, why, how) => add(rule, 'deny', why, how);
    if (header && !o.generated && !CONVENTIONAL.test(header)) fail('commit-format', 'The commit header is not Conventional Commits (type(scope): subject).', 'start the message with feat, fix, docs, style, refactor, perf, test, build, ci, chore or revert, then a colon and a subject.');
    if (AI_PATTERNS.some((re) => re.test(text))) fail('ai-attribution', 'The commit message carries a Co-Authored-By, a "Generated with" or an AI attribution line.', 'remove the attribution line from the message.');
    if (ID_PATTERNS.some((re) => re.test(text))) fail('internal-id', 'The commit message holds an internal id or a private note path.', 'describe the change in plain words, with no item, task or log ids and no private paths.');
    if (WORKFLOW_PATTERNS.some((re) => re.test(text))) fail('workflow-phrase', 'The commit message cites an internal decision or workflow.', 'say what changed and why, without citing who decided it.');
    const terms = readTerms();
    if (terms === null) {
      const marker = path.join(guardHome(), 'state', 'private-terms-missing.flag');
      if (!fs.existsSync(marker)) {
        fs.mkdirSync(path.dirname(marker), { recursive: true });
        fs.writeFileSync(marker, '');
        add('private-terms-missing', 'info', 'private-terms.txt does not exist: the private-term check is skipped.', '');
      }
    } else if (terms.some((t) => text.toLowerCase().includes(t))) fail('private-term', 'The commit message holds a private term.', 'remove company, client and people names from the message.');
    const messageClass = tokenClass(text);
    if (messageClass) add('secret-token', 'deny', 'The commit message holds a token-shaped secret.', 'remove the secret from the message and rotate it if it was real.', { tokenClass: messageClass });

    // ---- what the commit adds ----
    // One call reads the repository root and the branch. An unborn HEAD (first commit) makes it exit 128 after printing both
    // lines, with the branch as the literal HEAD, as a detached HEAD does: the name comes from symbolic-ref then.
    const state = git(dir, env, ['rev-parse', '--show-toplevel', '--abbrev-ref', 'HEAD'], [0, 128]);
    const [top, abbrev] = state.stdout.split('\n').map((l) => l.trim());
    if (!top) throw new Error(`git rev-parse failed: ${state.stderr.trim().slice(0, 200)}`);
    // The index, plus the working tree of tracked files with -a / --all or of the named paths. One diff per scope gives the
    // file names (the raw block of -z output, ended by an empty field) and the patch.
    const scopes = [['--cached'], ...(o.all || o.paths.length ? [[]] : [])];
    const names = [];
    const lines = [];
    for (const scope of scopes) {
      const only = !scope.length && !o.all ? ['--', ...o.paths] : [];
      const out = git(dir, env, ['diff', ...scope, '--no-ext-diff', '--no-textconv', '-U0', '--raw', '-z', '--patch', '--diff-filter=d', ...only]).stdout;
      const cut = out.indexOf('\0\0');
      const fields = (cut < 0 ? out : out.slice(0, cut)).split('\0');
      for (let k = 0; k < fields.length; k++) {
        if (!fields[k].startsWith(':')) continue;
        const two = /^[RC]/.test(fields[k].split(' ').pop()); // a rename or copy lists the old name, then the new one
        names.push(fields[k + (two ? 2 : 1)]);
        k += two ? 2 : 1;
      }
      let hunk = false;
      for (const l of (cut < 0 ? '' : out.slice(cut + 2)).split('\n')) {
        if (l.startsWith('diff --git')) hunk = false; else if (l.startsWith('@@')) hunk = true; else if (hunk && l.startsWith('+')) lines.push(l.slice(1));
      }
    }
    if (names.some((n) => sensitiveKind(n, { cwd: top }))) add('staged-sensitive', 'deny', 'The commit includes a sensitive file (environment file, key, credential or SSH folder).', 'unstage it with git restore --staged <file> and keep secrets out of git.');
    const added = lines.join('\n');
    if (DIFF_ID_PATTERNS.some((re) => re.test(added))) fail('diff-internal-id', 'A line the commit adds holds an internal id or a private note path.', 'remove the id or path from the added lines.');
    const cls = tokenClass(added);
    if (cls) add('diff-secret-token', 'deny', 'A line the commit adds holds a token-shaped secret.', 'remove the secret from the added lines and rotate it if it was real.', { tokenClass: cls });

    // ---- branch and approval ----
    let branch = abbrev; // null: detached HEAD
    if (abbrev === 'HEAD') {
      const head = git(dir, env, ['symbolic-ref', '--short', '-q', 'HEAD'], [0, 1]);
      branch = head.status === 0 ? head.stdout.trim() : null;
    }
    if (PROTECTED_BRANCHES.has(branch)) fail('protected-branch', 'Commits on main, master, developer and develop are not allowed.', 'commit on a feature branch and let the owner merge.');
    if (isMain) {
      const why = approval(top, branch);
      if (why) add('unapproved-work', 'deny', `The main thread may not commit here: ${why}.`, 'ask the owner to approve the plan for this repository and branch, or quote the owner in the hatch reason.');
    }
  }
  return found;
}

const memo = new WeakMap();
const rules = NAMES.map((name) => ({
  name,
  hatchValid: name === 'unapproved-work' ? ownerQuote : undefined,
  check: (ctx) => {
    if (!memo.has(ctx)) memo.set(ctx, analyze(ctx));
    return memo.get(ctx).get(name);
  },
}));

runGuard({ name: 'commit-guard', rules });
