// How a guard reads the repository a command works in, natively or inside WSL: the git and wsl processes it starts (cut short at
// the caller's deadline, an absolute Date.now() value), the folder the command names, the branch and the approved-work list.
// commit-guard and publish-guard import it.
// Environment, tests only, read only when KAIZEN_GUARD_TEST=1 is also set: KAIZEN_GUARD_WSL=<path to a node script> runs
// `node <script> <same wsl arguments>` instead of `wsl`, and KAIZEN_GUARD_MAX_BUFFER=<bytes> lowers how much of the output of git or wsl
// is read.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { guardHome, BudgetExceeded, GuardRefusal } from '../lib/guard-core.mjs';
import { normalizePath, isInside } from '../lib/path-policy.mjs';
import { SAFE, SAFE_ENV, SAFE_LINUX, safeArgs, wslEnv } from '../lib/safe-git.mjs';

export const PROTECTED_BRANCHES = new Set(['main', 'master', 'developer', 'develop']);
export const CHDIR = new Set(['cd', 'chdir', 'pushd', 'set-location', 'sl', 'push-location']);

// A repository the guard cannot inspect: a deny the agent can act on, not a failed hook. `reason` is what gets
// logged (fixed text); `message` may quote git and is only shown.
export const refusal = (reason, message, findings) => new GuardRefusal(reason, message, 'fix what the reason names and run the commit again, or ask the orchestrator.', findings);
// The way out when the text of the work tree is not what the commit would hold.
export const STAGE_FIRST = 'A filter of this repository is off here: when it changes what is committed, stage the files with git add and commit with no -a and no path';
const maxBuffer = () => (process.env.KAIZEN_GUARD_TEST === '1' && Number(process.env.KAIZEN_GUARD_MAX_BUFFER)) || 1 << 26;

// `argv` run inside WSL: `wsl [-d <distro>] --exec <argv>`, with no Linux shell between. Windows git must never touch a Linux path,
// so everything a guard reads for a command that runs in WSL goes through here. WSL may start cold, hence the longer cap.
// KAIZEN_GUARD_WSL=<node script> (tests only, read only with KAIZEN_GUARD_TEST=1) runs `node <script> <same wsl arguments>` instead of wsl.
export function inWsl(distro, argv, deadline = Infinity, cwd = undefined) {
  const env = { ...process.env, ...SAFE_ENV, WSLENV: wslEnv(process.env.WSLENV) };
  const script = process.env.KAIZEN_GUARD_TEST === '1' ? process.env.KAIZEN_GUARD_WSL : undefined;
  return spawnSync(script ? process.execPath : 'wsl', [...(script ? [script] : []), ...(distro ? ['-d', distro] : []), '--exec', ...argv], {
    cwd, env, encoding: 'utf8', timeout: Math.max(1, Math.min(10000, deadline - Date.now())), maxBuffer: maxBuffer(),
  });
}

// git in `dir` (a Linux folder inside WSL when `wsl` = { distro } is given). Any failure throws: a repository that cannot be inspected
// is not let through. An error git answers with is a refusal, and so is output too large to be read; a git that cannot run at all is
// an infrastructure failure.
// With `apart` = { program } the process starts in the temp folder, so nothing in a repository or project folder can be found in
// its place: a native git is then `program`, an absolute file, run with `-C dir`.
export function git(dir, env, args, okStatus = [0], wsl = null, deadline = Infinity, apart = null) {
  const { failed, off, args: safe } = safeArgs(args, (ask) => start(dir, env, ask, wsl, deadline, apart));
  const r = failed ?? start(dir, env, safe, wsl, deadline, apart);
  if (r.error?.code === 'ETIMEDOUT') throw new BudgetExceeded(`git ${args[0]} timed out`); // killed by its own timeout, maybe before the deadline: an overrun
  // git did start: what it has to say does not fit, so the call cannot be inspected, and a smaller one can.
  if (r.error?.code === 'ENOBUFS') {
    const asked = failed ? 'config' : args[0];
    const what = asked === 'diff' ? 'the diff' : `the answer of git ${asked}`;
    const wayOut = asked === 'diff' ? `: split the commit into smaller ones; one file that is too large alone is committed by the owner.${off ? ` ${STAGE_FIRST}.` : ''}` : '';
    throw Object.assign(refusal(`${what} is too large to be read`, `${what} is too large to be read${wayOut}`), { why: 'too-large' });
  }
  if (failed?.why) throw refusal('a filter of the repository cannot be turned off, so the commit cannot be inspected', `git ${args[0]} failed: ${r.stderr}`);
  if (r.error || r.status === null) throw new Error(`git ${args[0]} could not run: ${r.error?.message ?? 'timed out'}`);
  if (!okStatus.includes(r.status)) throw refusal('git answered with an error, so the commit cannot be inspected', `git ${args[0]} failed: ${r.stderr.replace(/\0/g, '').trim().slice(0, 200)}`); // wsl's own messages come out as UTF-16
  return off ? Object.assign(r, { off }) : r;
}
function start(dir, env, args, wsl, deadline, apart) {
  // The guard only reads: fsmonitor would start a daemon in every repo it inspects and change the git process count.
  return wsl ? inWsl(wsl.distro, ['git', '--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.quotepath=off', '-C', dir, ...SAFE_LINUX, ...args], deadline, apart ? os.tmpdir() : undefined)
    : spawnSync(apart ? apart.program : 'git', ['-c', 'core.fsmonitor=false', '-c', 'core.quotepath=off', ...(apart ? ['-C', dir] : []), ...SAFE, ...args], {
      cwd: apart ? os.tmpdir() : dir, encoding: 'utf8', timeout: Math.max(1, Math.min(2500, deadline - Date.now())), maxBuffer: maxBuffer(), env: { ...process.env, ...env, ...SAFE_ENV, GIT_OPTIONAL_LOCKS: '0' },
    });
}

// The folder of a git command that runs inside WSL: its `-C` chain as one raw string (an absolute word replaces it, a relative one is
// appended). It is never normalized: git changes folder one `-C` at a time and Linux resolves `..` after a symlink physically, so only
// the kernel, given the whole string, ends up where git does. The Linux shell's own folder is invisible from here, so with no absolute
// `-C` the folder is unknown and the repository cannot be inspected: a refusal, which blocks the call. A word with `$`, a backtick or a
// leading `~` may name anything.
export function linuxDir(dirs) {
  let dir = null;
  for (const d of dirs) {
    if (/[$`]/.test(d) || d.startsWith('~')) dir = null;
    else if (d.startsWith('/')) dir = d;
    else if (dir !== null) dir = `${dir}/${d}`;
  }
  if (dir === null) {
    const variable = dirs.some((d) => d.includes('$')) ? '; write the path literally: a variable does not count' : '';
    throw refusal('a commit run through wsl --exec names no absolute Linux path in -C', `a git commit run through wsl --exec must name its repository with an absolute Linux path in -C; this guard cannot tell which Linux folder it starts in${variable}`);
  }
  return dir;
}

// The folder git works in, from its `-C` chain and the folder the command line has moved to.
export const gitFolder = (wsl, dirs, cwd) => (wsl ? linuxDir(dirs) : dirs.reduce((base, d) => normalizePath(d, { cwd: base }), cwd));

// WSLENV lists the Windows variables WSL passes into Linux processes: one that names a GIT_ variable would reach git there.
export function checkWslEnv() {
  const names = (process.env.WSLENV ?? '').split(':').map((e) => e.split('/')[0]);
  const hit = names.find((n) => /^git_/i.test(n));
  if (hit) throw refusal('WSLENV names a GIT_ variable, so a commit run through wsl --exec cannot be inspected', `WSLENV passes ${hit} into WSL, where it would change the repository git reads; this guard cannot inspect a commit run that way`);
}

// `git [-C dir] [-c k=v] [--git-dir=d] [--work-tree=d] <sub> <rest>`; the two repository options come back as GIT_* values.
export function gitArgs(argv) {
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

// The branch `rev-parse --abbrev-ref HEAD` named, or for its literal HEAD (unborn or detached) what HEAD points at; null when detached.
// `run(args, okStatus)` runs git in the repository.
export function branchOf(run, abbrev) {
  if (abbrev !== 'HEAD') return abbrev;
  const head = run(['symbolic-ref', '--short', '-q', 'HEAD'], [0, 1]);
  return head.status === 0 ? head.stdout.trim() : null;
}

// Approved work: [{ repo, branch, plan, until }]. `entries` are the live ones of the repo and branch, and `why` is '' when there is
// one, else why there is none.
// A repository inside WSL (`wsl` = { distro }) has no Windows path: only an entry that names it as //wsl.localhost/<distro>/<Linux path>
// matches, compared as written (backslashes read as slashes, no trailing slash), case-sensitive, with no parent-folder match. The
// default distro (null) has no name to put in the entry, so nothing matches it.
export function liveApproval(top, branch, wsl = null) {
  const none = (why) => ({ why, entries: [] });
  let raw;
  try { raw = fs.readFileSync(path.join(guardHome(), 'state', 'approved-work.json'), 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return none('the approved-work list does not exist');
    throw e;
  }
  const list = JSON.parse(raw);
  if (!Array.isArray(list)) throw new Error('approved-work.json is not a list');
  const slashed = (p) => p.replace(/\\/g, '/').replace(/\/+$/, '');
  const unc = wsl?.distro ? `//wsl.localhost/${wsl.distro}/${slashed(top).replace(/^\/+/, '')}` : null;
  const here = list.filter((e) => e && typeof e.repo === 'string' && (wsl ? unc !== null && slashed(e.repo) === unc : isInside(top, e.repo) && isInside(e.repo, top)));
  if (!here.length) return none('the repository is not in the approved-work list');
  const onBranch = here.filter((e) => e.branch === branch);
  if (!onBranch.length) return none('the branch is not in the approved-work list');
  const live = (u) => Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(u) ? `${u}T23:59:59.999` : u) > Date.now(); // a bare date lasts through that day
  // An `until` that is no text (a list broken by hand) makes its entry not live; it must not stop the reading of the others.
  const entries = onBranch.filter((e) => typeof e.until === 'string' && live(e.until));
  return entries.length ? { why: '', entries } : none('the approval for this branch has expired');
}

// Returns '' when the repo and branch are listed and not expired, else why not.
export const approval = (top, branch, wsl = null) => liveApproval(top, branch, wsl).why;
