#!/usr/bin/env node
// Writes the approved-work list commit-guard reads, so a commit made under a plan the owner approved is not reported as
// unapproved work. The list is <guard home>/state/approved-work.json: [{ repo, branch, plan, until, quote, added }]; the guard
// reads repo, branch and until, the rest says who approved what. The repository top and the branch come from git in the folder
// given, never from the caller, because the guard matches them exactly. See README.md.
// Run as a command, or imported: `add`, `checkWsl` and `liveEntries` let another tool record or read an approval with the
// same rules, so the list has one writer and one reader.
// Test-only environment, the same seam as commit-guard: KAIZEN_GUARD_WSL=<node script> with KAIZEN_GUARD_TEST=1 replaces wsl.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { guardHome } from '../../hooks/lib/guard-core.mjs';
import { isInside } from '../../hooks/lib/path-policy.mjs';
import { sleep, withLock } from '../memcheck/ramqueue.mjs';

const USAGE = `usage: approve-work add --repo <dir> [--wsl <distro>] --plan <path or title> --quote "<owner words>" [--days n]
       approve-work remove --repo <path> --branch <name>
       approve-work list`;
const OPTIONS = { add: ['repo', 'wsl', 'plan', 'quote', 'days'], remove: ['repo', 'branch'], list: [] };
const PROTECTED_BRANCHES = new Set(['main', 'master', 'developer', 'develop']); // commit-guard's protected branches
// The protected name behind a branch: a branch literally named heads/main is a text git also prints for main itself.
const bareName = (branch) => branch.toLowerCase().replace(/^((refs\/)?heads\/)+/, '');
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DAYS = 7;
const MAX_DAYS = 30;
const WSL_SHARE = /^\/\/wsl(\.localhost|\$)\//i;
const RENAME_RETRY_MS = [10, 20, 40, 80, 150, 200]; // Windows can refuse a rename over a file that is being read
const BUSY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

class Refused extends Error {}
class Usage extends Error {}

// The profile's guard home. A tool run from a clone would otherwise always pick ~/.claude, whatever profile is running it.
const home = () => process.env.KAIZEN_GUARD_HOME || (process.env.CLAUDE_CONFIG_DIR ? path.join(process.env.CLAUDE_CONFIG_DIR, 'kaizen') : guardHome());
const listFile = () => path.join(home(), 'state', 'approved-work.json');
const slashed = (p) => p.replace(/\\/g, '/').replace(/\/+$/, '');

// The guard's own matching: a WSL entry is compared as written, a Windows one as two paths that hold each other.
function sameRepo(a, b) {
  const [x, y] = [slashed(a), slashed(b)];
  if (WSL_SHARE.test(x) || WSL_SHARE.test(y)) return x === y;
  return isInside(x, y) && isInside(y, x);
}
const sameEntry = (e, repo, branch) => typeof e?.repo === 'string' && e.branch === branch && sameRepo(e.repo, repo);
// The guard's reading of `until`: a bare date lasts through that day; an unreadable one never approves anything.
const live = (until) => Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(until) ? `${until}T23:59:59.999` : until) > Date.now();

// An element with a repository, a branch and an until that is a date. Anything else is damaged: it cannot be called expired.
const readable = (e) => typeof e?.repo === 'string' && typeof e.branch === 'string'
  && (e.until === undefined || (typeof e.until === 'string' && /^\d{4}-\d{2}-\d{2}/.test(e.until) && !Number.isNaN(Date.parse(e.until)))); // no until: never approved

// The list, or null when there is none. A file that cannot be read as a list is never rewritten: it may hold approvals.
function readList() {
  const file = listFile();
  try {
    const list = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(list)) return list;
  } catch (e) {
    if (e.code === 'ENOENT') return null;
  }
  throw new Refused(`the approved-work list cannot be read as a list, left as it is: ${file}`);
}

// Whether the lock still holds this writer's token. It is renewed first, so nobody breaks it as stale during the rename.
function holds(lock, token) {
  try {
    const now = new Date();
    fs.utimesSync(lock, now, now);
    return fs.readFileSync(lock, 'utf8') === token;
  } catch {
    return false; // taken or removed by another writer
  }
}

// A temporary file renamed over the list, so the guard never reads half a list. A writer stalled past the life of its lock
// may have lost it to another one, whose entry the list then holds: the lock is checked right before each rename.
function replace(file, data, lock, token) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data));
    for (let attempt = 0; ; attempt++) {
      if (!holds(lock, token)) throw new Refused('the lock passed to another writer while this one waited, nothing written: run it again');
      try {
        return fs.renameSync(tmp, file);
      } catch (e) {
        if (!BUSY_CODES.has(e.code) || attempt === RENAME_RETRY_MS.length) throw e;
        sleep(RENAME_RETRY_MS[attempt]);
      }
    }
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch { /* the write error is the one to report */ }
  }
}

// Runs change(list) under the lock and writes what it returns, so two writers never lose each other's entry.
function update(change) {
  const file = listFile();
  const dir = path.join(path.dirname(file), 'approve-work');
  let token; // what this writer puts in the lock file
  const write = (fd, owner) => { token = owner; fs.writeSync(fd, owner); };
  try {
    withLock(dir, () => {
      const list = readList();
      const bad = (list ?? []).findIndex((e) => !readable(e));
      if (bad >= 0) throw new Refused(`element ${bad + 1} of the approved-work list cannot be read as an entry, left as it is: ${file}`);
      replace(file, change(list), path.join(dir, 'queue.lock'), token);
    }, { write });
  } catch (e) {
    if (e instanceof Refused) throw e;
    const why = e.message.startsWith('cannot lock') ? 'another write holds its lock, try again' : e.message.replace(/\s+/g, ' '); // the lock is memcheck's, and so is its wording
    throw new Refused(`cannot write the approved-work list: ${why}`);
  }
}

// git in the folder, inside WSL for a Linux one. Variables that would point git at another repository are dropped.
function git(dir, wsl, args, okStatus) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_DIR|GIT_WORK_TREE|GIT_COMMON_DIR)$/i.test(k)));
  // warnAmbiguousRefs: git then lengthens a short branch name that any other ref shares.
  const argv = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.quotepath=off', '-c', 'core.warnAmbiguousRefs=true', '-C', dir, ...args];
  const fake = process.env.KAIZEN_GUARD_TEST === '1' ? process.env.KAIZEN_GUARD_WSL : undefined;
  const [program, ...rest] = !wsl ? ['git', ...argv] : [...(fake ? [process.execPath, fake] : ['wsl']), '-d', wsl, '--exec', 'git', ...argv];
  const r = spawnSync(program, rest, { encoding: 'utf8', timeout: 20000, env }); // a cold WSL takes seconds to start
  if (!okStatus.includes(r.status)) throw new Refused(`git could not read ${dir}: ${(r.error?.message ?? r.stderr ?? '').replace(/\0/g, '').replace(/\s+/g, ' ').trim().slice(0, 200)}`);
  return r;
}

// One value git printed, without its final newline. A control character left in it could pass for the end of the value.
function single(r, what) {
  const value = r.stdout.replace(/\n$/, '');
  if (/\p{Cc}/u.test(value)) throw new Refused(`the ${what} holds a newline or another control character: ${JSON.stringify(value)}`);
  return value;
}

// The repository top and branch, each asked for on its own. The branch is the ref HEAD names; the guard compares git's short
// name for it, so the two must be the same text.
function location(dir, wsl) {
  const top = single(git(dir, wsl, ['rev-parse', '--show-toplevel'], [0]), 'repository path').trim(); // as commit-guard reads it
  if (!top) throw new Refused(`git could not read ${dir}: it named no repository folder`);
  const head = git(dir, wsl, ['symbolic-ref', '-q', 'HEAD'], [0, 1]);
  if (head.status !== 0) throw new Refused(`HEAD is detached in ${top}: check out the branch of the task first`);
  const ref = single(head, 'branch name');
  if (!ref.startsWith('refs/heads/')) throw new Refused(`HEAD of ${top} is not on a branch, it names ${ref}`);
  const branch = ref.slice('refs/heads/'.length);
  let short = git(dir, wsl, ['rev-parse', '--abbrev-ref', 'HEAD'], [0, 128]); // 128: a branch with no commit yet
  if (short.status !== 0) short = git(dir, wsl, ['symbolic-ref', '--short', '-q', 'HEAD'], [0]);
  return { repo: wsl ? `//wsl.localhost/${wsl}/${slashed(top).replace(/^\/+/, '')}` : top, branch, short: single(short, 'branch name') };
}

// The usage rules of --wsl, apart from `add` so that a caller can refuse its own command line before it writes anything.
export function checkWsl(dir, wsl) {
  if (!/^[A-Za-z0-9][\w.-]*$/.test(wsl)) throw new Usage('--wsl needs the name of a distro');
  if (!/^\/(?!\/)/.test(dir)) throw new Usage('with --wsl, --repo is an absolute Linux path (in Git Bash, set MSYS_NO_PATHCONV=1)');
}

export function add({ repo: dir, wsl, plan, quote, days: given }) {
  if (!dir || !plan?.trim() || !quote?.trim()) throw new Usage('add needs --repo, --plan and --quote with the owner words');
  // The command printed for a missing approval holds `<the words of the owner>`: run as it is, it would record words nobody said.
  if (/^<.*>$/s.test(quote.trim())) throw new Usage('--quote is still the placeholder: give the words of the owner');
  const days = Number(given ?? DEFAULT_DAYS);
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) throw new Usage(`--days is a whole number from 1 to ${MAX_DAYS}`);
  if (wsl !== undefined) checkWsl(dir, wsl);
  else if (WSL_SHARE.test(slashed(dir))) throw new Usage('for a repository inside WSL, give --wsl <distro> and the Linux path');
  const { repo, branch, short } = location(dir, wsl);
  if (PROTECTED_BRANCHES.has(bareName(branch))) throw new Refused(`no approval is recorded for ${branch}: commit on a feature branch`);
  if (short !== branch) throw new Refused(`the branch name ${branch} is ambiguous in ${repo}: git calls it ${short}; rename the branch or the ref that shares its name`);
  const added = new Date();
  const entry = { repo, branch, plan, until: new Date(added.getTime() + days * DAY_MS).toISOString(), quote, added: added.toISOString() };
  update((list) => [...(list ?? []).filter((e) => live(String(e?.until)) && !sameEntry(e, repo, branch)), entry]);
  console.log(`APPROVED ${branch} in ${repo} until ${entry.until}`);
}

// The entries that still approve. No list is no entry; a file that cannot be read as a list throws.
export const liveEntries = () => (readList() ?? []).filter((e) => readable(e) && live(String(e.until)));

// No git here: a landed worktree may be gone already, so the path is compared with the one the entry holds.
function remove({ repo: dir, branch }) {
  if (!dir || !branch) throw new Usage('remove needs --repo and --branch');
  const repo = WSL_SHARE.test(slashed(dir)) ? slashed(dir) : path.resolve(dir);
  const none = () => new Refused(`there is no entry for ${branch} in ${repo} (approve-work list shows them)`);
  if (readList() === null) throw none();
  update((list) => {
    const kept = (list ?? []).filter((e) => !sameEntry(e, repo, branch));
    if (kept.length === (list ?? []).length) throw none();
    return kept;
  });
  console.log(`REMOVED ${branch} in ${repo}`);
}

function list() {
  const entries = readList() ?? [];
  if (!entries.length) console.log(`no entries: ${listFile()}`);
  const text = (v) => JSON.stringify(String(v ?? '')).slice(1, -1); // one line per entry, whatever the words hold
  for (const [i, e] of entries.entries()) {
    if (!readable(e)) console.log(`unreadable  element ${i + 1}  ${JSON.stringify(e)}`);
    else console.log(`${live(String(e?.until)) ? 'until' : 'expired'} ${text(e?.until)}  branch ${text(e?.branch)}  repo ${text(e?.repo)}  plan ${text(e?.plan)}  quote "${text(e?.quote)}"`);
  }
}

function main([command, ...args]) {
  if (!Object.hasOwn(OPTIONS, command ?? '')) throw new Usage('the command is add, remove or list');
  let values;
  try {
    ({ values } = parseArgs({ args, options: Object.fromEntries(OPTIONS[command].map((n) => [n, { type: 'string' }])) }));
  } catch (e) {
    throw new Usage(e.message);
  }
  ({ add, remove, list })[command](values);
}

// Whether this file is the program that was started. The two paths are compared by where they lead: a link, a long-path
// prefix or a host name typed in another case spells the same file differently, and the command would then do nothing.
function isProgram(started) {
  if (!started) return false;
  const self = fileURLToPath(import.meta.url);
  try {
    return fs.realpathSync.native(started) === fs.realpathSync.native(self);
  } catch {
    return started === self;
  }
}

if (isProgram(process.argv[1])) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    if (e instanceof Usage) console.error(`approve-work: ${e.message}\n${USAGE}`);
    else console.error(`approve-work: ${e.message}`);
    process.exitCode = e instanceof Usage ? 2 : 1;
  }
}
