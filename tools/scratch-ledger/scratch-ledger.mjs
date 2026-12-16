#!/usr/bin/env node
// Scratch ledger: a session records the temp folders, scratch worktrees and background processes it creates, and a
// sweep removes only what belongs to a dead session. Leftovers (and the git fsmonitor daemons that hold them) pile up
// when a session dies without cleaning, and nothing else knows whose they are.
//
// Usage:
//   node scratch-ledger.mjs add (--dir <path> | --worktree <path> | --pid <pid>) [--owner <pid>] [--root <dir>]
//   node scratch-ledger.mjs sweep [--apply] [--unrecorded-daemons] [--root <dir>]
// Exit: 0 done (a dry run always, an apply when every action succeeded), 1 an action failed or was refused, a busy
// lock or an unreadable process table, 2 usage error or a refused add.
// The ledger is <guard home>/state/scratch-ledger.jsonl, one JSON entry per line. An entry is owned by the session
// process (PID + start time) that recorded it: the owner is alive only while a process with that PID and that start
// time runs. Command lines are only tested for `--type=` inside PowerShell and never printed or saved.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { guardHome } from '../../hooks/lib/guard-core.mjs';
import { runMeasure, powershellCommand, parseMacPs } from '../memcheck/memcheck.mjs';

const WIN = process.platform === 'win32';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const LOCK_WAIT_MS = 10000;
// A PowerShell call can be slow when many sessions run it at once.
const PS_TIMEOUT_MS = 30000;
const GUARD_STALE_MS = 30000;
const CLAUDE = /^claude(\.exe)?$/i;
const GIT = /^git(\.exe)?$/i;
const BUSY_PIPE = -231; // ERROR_PIPE_BUSY: the pipe answers someone else, so its server pid is unknown
const USAGE = 'usage: scratch-ledger add (--dir <path> | --worktree <path> | --pid <pid>) [--owner <pid>] [--root <dir>]\n'
  + '       scratch-ledger sweep [--apply] [--unrecorded-daemons] [--root <dir>]';

class Exit extends Error {
  constructor(code, message) { super(message); this.exitCode = code; }
}

// ---------- paths ----------
// Real path (symlinks and junctions resolved); a missing tail is resolved against its nearest existing parent.
const canon = (p) => {
  const r = path.resolve(p);
  try { return fs.realpathSync.native(r); } catch {
    const d = path.dirname(r);
    return d === r ? r : path.join(canon(d), path.basename(r));
  }
};
const key = (p) => (WIN ? p.toLowerCase() : p);
const same = (a, b) => key(canon(a)) === key(canon(b));
// Strictly inside: on a path-separator boundary, never the parent itself.
const inside = (child, parent) => {
  const rel = path.relative(key(canon(parent)), key(canon(child)));
  return !!rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};
const related = (a, b) => same(a, b) || inside(a, b) || inside(b, a);

// ---------- processes ----------
// Windows start = CIM creation ticks, compared in whole microseconds; macOS start = the `ps lstart` text.
function sameStart(a, b) {
  if (/^\d+$/.test(a) && /^\d+$/.test(b)) return BigInt(a) / 10n === BigInt(b) / 10n;
  return a === b;
}
const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};
// A start that cannot be compared (empty) counts as live: never sweep on a guess.
const ownerLive = (owner, byPid) => {
  const p = byPid.get(owner.pid);
  return !!p && (!p.start || !owner.start || sameStart(p.start, owner.start));
};

const POWERSHELL_FLAGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];
const TABLE_SCRIPT = [
  '$p=@(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,',
  '@{n=\'Start\';e={[string]$_.CreationDate.Ticks}},',
  '@{n=\'HasType\';e={[bool]($_.Name -ieq \'claude.exe\' -and $_.CommandLine -like \'*--type=*\')}})',
  ';ConvertTo-Json -InputObject $p -Compress',
].join('');

// One process table: { pid, ppid, name, start, hasType }. hasType is true for a claude process whose command line holds
// `--type=` (an Electron helper); the command line itself never leaves PowerShell.
function readTable() {
  if (WIN) {
    const raw = runMeasure(powershellCommand(), [...POWERSHELL_FLAGS, '-Command', TABLE_SCRIPT], PS_TIMEOUT_MS);
    let j;
    try { j = JSON.parse(raw.replace(/[\u0000-\u001f]/g, ' ')); } catch (e) { throw new Error(`unreadable process table: ${e.message}`); }
    if (!Array.isArray(j) || !j.length) throw new Error('unreadable process table: empty');
    return j.map((p) => ({ pid: p.ProcessId, ppid: p.ParentProcessId, name: p.Name || '', start: String(p.Start ?? ''), hasType: !!p.HasType }));
  }
  const procs = parseMacPs(runMeasure('ps', ['-axo', 'pid=,ppid=,rss=,lstart=,command='], PS_TIMEOUT_MS));
  if (!procs.length) throw new Error('unreadable process table: empty');
  return procs.map((p) => ({ pid: p.pid, ppid: p.ppid, name: p.name, start: p.start, hasType: false }));
}

// The nearest ancestor (the parent first) named claude: the session that runs the calling process.
export function nearestClaudeAncestor(table, pid) {
  const byPid = new Map(table.map((p) => [p.pid, p]));
  const seen = new Set();
  for (let p = byPid.get(byPid.get(pid)?.ppid); p && !seen.has(p.pid); p = byPid.get(p.ppid)) {
    if (CLAUDE.test(p.name)) return p;
    seen.add(p.pid);
  }
  return null;
}

// Live sessions: claude processes that are not the Electron app (no helper marker, not the parent of a helper).
const sessions = (table) => {
  const parents = new Set(table.filter((p) => p.hasType).map((p) => p.ppid));
  return table.filter((p) => CLAUDE.test(p.name) && !p.hasType && !parents.has(p.pid));
};

// ---------- identity-bound kill ----------
// Windows: one handle checks the creation time and ends the process, so a PID reused in between cannot be hit.
// [{ pid, start (ticks string), name? }] -> [{ pid, start, result }] in the same order (a pid may be listed twice with
// different starts, so answers are matched by position); result: killed, gone, denied <code>, start-mismatch ..., unreadable.
export function killProcesses(list) {
  if (!list.length) return [];
  if (WIN) {
    const arg = list.map(({ pid, start }) => `${pid}:${/^\d+$/.test(String(start)) ? BigInt(start) / 10n : -1n}`).join(',');
    const out = runMeasure(powershellCommand(), [...POWERSHELL_FLAGS, '-File', path.join(HERE, 'kill.ps1'), '-list', arg], PS_TIMEOUT_MS);
    const got = [...out.matchAll(/^(\d+) (.+?)\r?$/gm)];
    return list.map(({ pid, start }, i) => ({ pid, start, result: Number(got[i]?.[1]) === pid ? got[i][2] : 'unreadable' }));
  }
  // macOS: re-read the table, then kill; the gap between that read and the kill stays (no handle to bind to).
  const byPid = new Map(readTable().map((p) => [p.pid, p]));
  return list.map(({ pid, start, name }) => {
    const p = byPid.get(pid);
    if (!p) return { pid, start, result: 'gone' };
    if (!start || p.start !== start || (name && p.name !== name)) return { pid, start, result: 'start-mismatch' };
    try { process.kill(pid, 'SIGKILL'); return { pid, start, result: 'killed' }; } catch (e) { return { pid, start, result: e.code === 'EPERM' ? 'denied EPERM' : 'gone' }; }
  });
}

// ---------- fsmonitor pipes (Windows) ----------
// [{ server, name }]: server is the pid serving the pipe, or a negative Windows error (-231 = busy).
function readPipes() {
  if (!WIN) return [];
  const out = runMeasure(powershellCommand(), [...POWERSHELL_FLAGS, '-File', path.join(HERE, 'pipes.ps1')], PS_TIMEOUT_MS);
  return out.split(/\r?\n/).filter(Boolean).map((l) => ({ server: Number(l.slice(0, l.indexOf(' '))), name: l.slice(l.indexOf(' ') + 1) }));
}
// \\.\pipe\<gitdir with ':' as '_'>\fsmonitor--daemon.ipc -> the git dir.
const gitdirOf = (name) => {
  const m = /^\\\\\.\\pipe\\([A-Za-z])_(\\.*)\\fsmonitor--daemon\.ipc$/.exec(name);
  return m ? `${m[1]}:${m[2]}` : null;
};

// ---------- the ledger ----------
const ledgerFile = (home) => path.join(home, 'state', 'scratch-ledger.jsonl');
const lockFile = (home) => path.join(home, 'state', 'scratch-ledger.lock');

// Windows creation ticks, or the macOS `ps lstart` text (the shape memcheck parses).
const validStart = (s) => typeof s === 'string' && (/^\d+$/.test(s) || /^\w{3} \w{3}\s+\d+ \d{2}:\d{2}:\d{2} \d{4}$/.test(s));
const validEntry = (e) => e && typeof e === 'object'
  && ['dir', 'worktree', 'process'].includes(e.kind)
  && Number.isInteger(e.owner?.pid) && validStart(e.owner?.start)
  && (e.kind === 'process' ? Number.isInteger(e.pid) && validStart(e.start) : typeof e.path === 'string' && e.path !== '');

// Every line keeps its text; a line that is not a valid entry has entry null and is never acted on.
function parseLedger(text) {
  return text.split(/\r?\n/).map((line, i) => ({ line, n: i + 1 })).filter((x) => x.line.trim() !== '').map((x) => {
    let entry = null;
    try { const e = JSON.parse(x.line); entry = validEntry(e) ? e : null; } catch { /* malformed */ }
    return { ...x, entry };
  });
}

const nap = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// A lock is created whole: the writer's { pid, start } goes to a temp file that is hard-linked to the lock path, so the
// lock is never empty or partial and a held lock makes the link fail with EEXIST. A waiter takes a lock over only when
// its writer is not running, or a fresh table shows that pid with another start (never by age). The takeover runs
// under a short guard file: inside it the lock is read again and removed only if it still holds the exact dead text,
// so a lock made by a live writer in between is never removed. A guard older than 30 s is abandoned (its critical
// section is one read and one unlink). shortcut: if a taker crashed inside the guard, two waiters can clear the
// abandoned guard at once and both enter it; the second can then remove a lock that a live writer just made, and that
// writer's next lock check fails or retries. That needs a crash inside a few microseconds of code, so it stays.
function createLock(file, self) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(self));
  try {
    fs.linkSync(tmp, file);
    return true;
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    throw e;
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
  }
}
function takeOver(file, deadText) {
  const guard = `${file}.takeover`;
  try {
    fs.closeSync(fs.openSync(guard, 'wx'));
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    try { if (Date.now() - fs.statSync(guard).mtimeMs > GUARD_STALE_MS) fs.unlinkSync(guard); } catch { /* someone else did */ }
    return; // another taker holds the guard (or it was just cleared): look at the lock again
  }
  try {
    if (fs.readFileSync(file, 'utf8') === deadText) fs.unlinkSync(file);
  } catch { /* the lock is gone or changed hands */ } finally {
    try { fs.unlinkSync(guard); } catch { /* already gone */ }
  }
}
function acquireLock(file, self, table, readT, waitMs = LOCK_WAIT_MS) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const end = Date.now() + waitMs;
  let verdict = null;
  const holderLive = (h) => {
    if (!alive(h.pid)) return false;
    // The caller's table can only confirm a holder: a mismatch in it may be a stale row, so only a fresh read decides death.
    const known = table.find((x) => x.pid === h.pid);
    if (known?.start && h.start && sameStart(known.start, h.start)) return true;
    const p = readT().find((x) => x.pid === h.pid);
    return !p || !p.start || !h.start || sameStart(p.start, h.start);
  };
  for (;;) {
    if (createLock(file, self)) return true;
    if (Date.now() >= end) return false;
    let text;
    // Windows answers EPERM for a lock file that is being deleted: look again, like for a lock that is gone.
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT' || e.code === 'EPERM') { nap(10); continue; } throw e; }
    let holder = null;
    try { holder = JSON.parse(text); } catch { /* not a lock this version wrote */ }
    if (!holder || !Number.isInteger(holder.pid)) { takeOver(file, text); nap(10); continue; } // an empty or partial lock is abandoned
    if (verdict?.text !== text) verdict = { text, live: holderLive(holder) };
    else if (verdict.live && !alive(holder.pid)) verdict.live = false;
    if (!verdict.live) { takeOver(file, text); nap(10); continue; }
    nap(40);
  }
}
const releaseLock = (file, self) => {
  try { if (fs.readFileSync(file, 'utf8') === JSON.stringify(self)) fs.unlinkSync(file); } catch { /* already gone */ }
};
const selfRecord = (table, pid) => ({ pid, start: table.find((p) => p.pid === pid)?.start ?? '' });

// Re-reads the file and drops only the lines that were resolved (exact text), through a temp file and a rename.
function dropLines(file, drop) {
  const keep = (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '').split(/\r?\n/).filter((l) => l !== '' && !drop.has(l));
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, keep.length ? `${keep.join('\n')}\n` : '');
  fs.renameSync(tmp, file);
}

// ---------- removal that never follows a link ----------
const RETRY = ['EBUSY', 'EPERM', 'ENOTEMPTY'];
// A file may still be held for a moment (a daemon that was just killed): retry a few times.
const retry = (fn) => {
  for (let i = 0; ; i++) {
    try { return fn(); } catch (e) {
      if (i >= 10 || !RETRY.includes(e.code)) throw e;
      nap(200);
    }
  }
};
const unlessGone = (fn) => { try { fn(); } catch (e) { if (e.code !== 'ENOENT') throw e; } };

// Removes a folder tree without ever following a link: a symlink or junction is unlinked, never entered. Before each
// directory is read its real path must still be the expected one under the staged folder. shortcut: a directory
// replaced by a junction between that check and its read is still followed once; the window is one check per
// directory (not the whole removal) and the folder is already out of every path an outsider could swap.
function removeTree(dir, expected) {
  if (key(canon(dir)) !== key(expected)) throw Object.assign(new Error('changed during removal'), { code: 'changed during removal' });
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    let st;
    try { st = fs.lstatSync(p); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
    if (st.isSymbolicLink()) unlessGone(() => { try { retry(() => fs.unlinkSync(p)); } catch { retry(() => fs.rmdirSync(p)); } }); // a directory junction on Windows
    else if (st.isDirectory()) removeTree(p, path.join(expected, name));
    else unlessGone(() => retry(() => fs.unlinkSync(p)));
  }
  unlessGone(() => retry(() => fs.rmdirSync(dir)));
}

// The id of the folder itself (a link is not followed) as <dev>:<ino>; '' when it cannot be read or the filesystem gives
// no id (ino 0). The same folder keeps its id across a rename on one volume.
const fileId = (p) => {
  try { const s = fs.lstatSync(p, { bigint: true }); return s.ino ? `${s.dev}:${s.ino}` : ''; } catch { return ''; }
};

// Moves the folder out of its path into the root first (same volume, atomic): a swap of any ancestor of the old path
// after the rename can no longer redirect the removal. The rename moves whatever sits at the path at that instant, so
// the staged folder must have the id the plan took: otherwise it is renamed back and never removed. Returns { err } with
// '' or the error to report, plus staged when a folder is left at the staged path (a failed walk, to be recorded).
function removeDir(p, root, io, id) {
  const staged = path.join(root, `.scratch-sweep-${process.pid}-${randomBytes(4).toString('hex')}`);
  try { retry(() => fs.renameSync(p, staged)); } catch (e) { return { err: e.code ?? e.message }; }
  if (fileId(staged) !== id || key(canon(staged)) !== key(staged)) {
    try { retry(() => fs.renameSync(staged, p)); return { err: 'changed since the plan' }; } catch (e) {
      io.err(`foreign folder left at ${staged}: move it back to ${p}`);
      return { err: e.code ?? e.message };
    }
  }
  try {
    removeTree(staged, staged);
    return { err: '' };
  } catch (e) {
    io.err(`staged folder left at ${staged}`);
    return { err: e.code ?? e.message, staged };
  }
}

// ---------- the sweep plan ----------
const identity = (p) => `${p.pid}:${/^\d+$/.test(p.start) ? BigInt(p.start) / 10n : p.start}`;
const startNum = (s) => (/^\d+$/.test(s) ? BigInt(s) : null);

// Pure apart from existence checks on the recorded paths. entries are valid ledger entries; table is
// [{ pid, ppid, name, start, hasType }]; pipes is [{ server, name }]; options { unrecordedDaemons }.
// Returns { actions, skips, busy }:
//   actions: { kind: 'remove-dir' | 'remove-worktree' | 'kill' | 'drop', path?, id?, pid?, start?, name?, gitdir?, entry? }
//            (daemon kills come first: a running daemon holds its folder)
//   skips:   { subject, reason, refused? } printed as `skip <subject>: <reason>`; refused makes an apply exit 1
//   busy:    names of pipes whose server could not be found
export function planSweep(entries, table, pipes, root, options = {}) {
  const rootC = canon(root);
  const byPid = new Map(table.map((p) => [p.pid, p]));
  const dead = [];
  const liveFolders = [];
  const liveProcs = [];
  for (const e of entries) {
    if (!ownerLive(e.owner, byPid)) dead.push(e);
    else if (e.kind === 'process') liveProcs.push(e);
    else liveFolders.push(e.path);
  }
  const recordedLive = (p) => liveProcs.some((l) => l.pid === p.pid && sameStart(l.start, p.start));
  const actions = [];
  const skips = [];
  const busy = [];
  const removing = [];
  for (const e of dead) {
    if (e.kind === 'process') {
      if (liveProcs.some((l) => l.pid === e.pid && sameStart(l.start, e.start))) skips.push({ subject: String(e.pid), reason: 'live' });
      else if (byPid.has(e.pid)) actions.push({ kind: 'kill', pid: e.pid, start: e.start, name: e.name, entry: e });
      else actions.push({ kind: 'drop', entry: e });
    } else if (!fs.existsSync(e.path)) actions.push({ kind: 'drop', entry: e });
    else if (!inside(e.path, rootC)) skips.push({ subject: e.path, reason: 'outside the sweep root', refused: true });
    else if (liveFolders.some((l) => related(l, e.path))) skips.push({ subject: e.path, reason: 'live' });
    else {
      // The folder must be the one the session recorded; a line from before ids were recorded gets its id here.
      // shortcut: for such a line a swap flipped around this read can still pass the id check; closing it needs a
      // handle-based walk, and lines written by `add` carry the id.
      const id = fileId(e.path);
      if (!id) skips.push({ subject: e.path, reason: 'no file id', refused: true });
      else if (e.id !== undefined && e.id !== id) skips.push({ subject: e.path, reason: 'changed since it was recorded', refused: true });
      else {
        removing.push(e.path);
        actions.push({ kind: e.kind === 'dir' ? 'remove-dir' : 'remove-worktree', path: e.path, real: canon(e.path), id, entry: e });
      }
    }
  }

  const planned = new Set(actions.filter((a) => a.kind === 'kill').map((a) => a.pid));
  const live = sessions(table);
  const starts = live.map((p) => startNum(p.start)).filter((s) => s !== null);
  const floor = starts.length ? starts.reduce((a, b) => (b < a ? b : a)) : null;
  const daemonKills = [];
  for (const pipe of pipes) {
    const gitdir = gitdirOf(pipe.name);
    if (!gitdir) continue;
    if (pipe.server === BUSY_PIPE) {
      if (inside(gitdir, rootC)) busy.push(pipe.name);
      continue;
    }
    const proc = byPid.get(pipe.server);
    if (!proc || !GIT.test(proc.name)) continue;
    const subject = `daemon ${proc.pid} ${gitdir}`;
    const kill = { kind: 'kill', pid: proc.pid, start: proc.start, name: proc.name, gitdir };
    if (recordedLive(proc)) { skips.push({ subject, reason: 'live' }); continue; }
    if (planned.has(proc.pid)) continue; // a dead owner recorded it as a process: already planned
    if (removing.some((f) => inside(gitdir, f))) { planned.add(proc.pid); daemonKills.push(kill); continue; }
    if (!options.unrecordedDaemons) { skips.push({ subject, reason: 'unrecorded' }); continue; }
    // Unrecorded: only with the flag, and only a daemon that predates every live session (a heuristic: a live session
    // could reuse an old temp repo, so the caller chooses it per run after reading the dry run).
    const why = liveFolders.some((l) => related(l, gitdir)) ? 'live'
      : !inside(gitdir, rootC) ? 'outside the sweep root'
        : floor === null ? 'no live session found'
          : !(startNum(proc.start) !== null && startNum(proc.start) < floor) ? 'not older than the oldest live session' : '';
    if (why) skips.push({ subject, reason: why });
    else { planned.add(proc.pid); daemonKills.push(kill); }
  }
  return { actions: [...daemonKills, ...actions], skips, busy };
}

// ---------- commands ----------
// --root only narrows: the OS temp folder or a folder inside it, so an item worktree outside temp is never in reach.
function rootOf(o) {
  const tmp = canon(os.tmpdir());
  const root = canon(o['--root'] ?? os.tmpdir());
  if (!same(root, tmp) && !inside(root, tmp)) throw new Exit(2, `--root must be the OS temp folder (${tmp}) or a folder inside it`);
  return root;
}

function parseArgs(argv, spec) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const kind = spec[a];
    if (kind === 'flag') o[a] = true;
    else if (kind === 'value' && i + 1 < argv.length) o[a] = argv[++i];
    else throw new Exit(2, `unknown or incomplete argument: ${a}\n${USAGE}`);
  }
  return o;
}

function isLinkedWorktree(p) {
  const r = spawnSync('git', ['-c', 'core.fsmonitor=false', '-C', p, 'rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--show-toplevel'], { encoding: 'utf8', timeout: 20000 });
  if (r.status !== 0) return false;
  const [gitDir, common, top] = r.stdout.trim().split(/\r?\n/);
  return !!top && same(top, p) && !same(gitDir, common);
}

async function add(argv, deps, io) {
  const o = parseArgs(argv, { '--dir': 'value', '--worktree': 'value', '--pid': 'value', '--owner': 'value', '--root': 'value' });
  const root = rootOf(o);
  const kinds = ['--dir', '--worktree', '--pid'].filter((k) => o[k] !== undefined);
  if (kinds.length !== 1) throw new Exit(2, `give exactly one of --dir, --worktree, --pid\n${USAGE}`);
  const table = await (deps.table ?? readTable)();
  const selfPid = deps.selfPid ?? process.pid;
  const ownerPid = o['--owner'] !== undefined ? Number(o['--owner']) : null;
  const ownerProc = ownerPid !== null ? table.find((p) => p.pid === ownerPid) : nearestClaudeAncestor(table, selfPid);
  if (!ownerProc || !ownerProc.start) throw new Exit(2, ownerPid !== null ? `owner ${o['--owner']} is not a running process` : 'no claude session found above this process: give --owner <pid>');
  const entry = { time: new Date().toISOString(), kind: '', owner: { pid: ownerProc.pid, start: ownerProc.start } };
  if (o['--pid'] !== undefined) {
    const pid = Number(o['--pid']);
    const p = table.find((x) => x.pid === pid);
    if (!Number.isInteger(pid) || !p || !p.start) throw new Exit(2, `pid ${o['--pid']} is not a running process`);
    Object.assign(entry, { kind: 'process', pid, start: p.start, name: p.name });
  } else {
    const flag = kinds[0];
    const target = o[flag];
    let isDir = false;
    try { isDir = fs.statSync(target).isDirectory(); } catch { /* missing */ }
    if (!isDir) throw new Exit(2, `${target} is not an existing folder`);
    if (!inside(target, root)) throw new Exit(2, `${target} is not strictly inside the sweep root ${root}`);
    if (flag === '--worktree' && !isLinkedWorktree(target)) throw new Exit(2, `${target} is not a linked git worktree`);
    const real = canon(target);
    const id = fileId(real);
    if (!id) throw new Exit(2, `${target} has no file id`);
    Object.assign(entry, { kind: flag === '--dir' ? 'dir' : 'worktree', path: real, id });
  }
  const home = guardHome();
  const self = selfRecord(table, selfPid);
  if (!acquireLock(lockFile(home), self, table, deps.table ?? readTable)) throw new Exit(1, 'the ledger is locked by a live process: nothing written, try again');
  try {
    fs.appendFileSync(ledgerFile(home), `${JSON.stringify(entry)}\n`);
  } finally {
    releaseLock(lockFile(home), self);
  }
  io.err(`recorded ${entry.kind} ${entry.path ?? entry.pid} for owner ${entry.owner.pid}`);
  return 0;
}

const describe = (a) => {
  if (a.kind === 'kill') return `${a.pid} ${a.gitdir ? `fsmonitor daemon ${a.gitdir}` : (a.name ?? '')}`.trim();
  return a.path ?? `${a.entry.kind} ${a.entry.path ?? a.entry.pid}`;
};

function gitRemoveWorktree(p) {
  const r = spawnSync('git', ['-c', 'core.fsmonitor=false', '-C', p, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', timeout: 20000 });
  if (r.status !== 0) return 'not a git worktree any more';
  // From the main repo: git does not remove the worktree it is run from.
  const rm = spawnSync('git', ['-c', 'core.fsmonitor=false', `--git-dir=${r.stdout.trim()}`, 'worktree', 'remove', p], { encoding: 'utf8', timeout: 60000 });
  return rm.status === 0 ? '' : (rm.stderr.trim().split(/\r?\n/)[0] || `git exited ${rm.status}`).replace(/^fatal: /, '');
}

async function sweep(argv, deps, io) {
  const o = parseArgs(argv, { '--apply': 'flag', '--unrecorded-daemons': 'flag', '--root': 'value' });
  const root = rootOf(o);
  const getTable = deps.table ?? readTable;
  const selfPid = deps.selfPid ?? process.pid;
  const home = guardHome();
  const file = ledgerFile(home);
  const options = { unrecordedDaemons: !!o['--unrecorded-daemons'] };
  let self = null;
  if (o['--apply']) {
    // The lock is held from the read to the rewrite, so nothing can be recorded between the plan and the actions.
    const first = await getTable();
    self = selfRecord(first, selfPid);
    if (!acquireLock(lockFile(home), self, first, getTable)) throw new Exit(1, 'the ledger is locked by a live process: nothing removed or killed, try again');
  }
  try {
    // The table is read after the lock: an owner that recorded an entry just before is already running.
    const table = await getTable();
    const items = parseLedger(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
    const lineOf = new Map(items.filter((i) => i.entry).map((i) => [i.entry, i.line]));
    const entries = items.filter((i) => i.entry).map((i) => i.entry);
    const needPipes = options.unrecordedDaemons || entries.some((e) => e.kind !== 'process');
    let pipes = [];
    if (needPipes) {
      try { pipes = await (deps.pipes ?? readPipes)(); } catch (e) { io.err(`pipe listing failed, daemons are not considered: ${e.message}`); }
    }
    const plan = planSweep(entries, table, pipes, root, options);
    const skips = [...items.filter((i) => !i.entry).map((i) => ({ subject: `ledger line ${i.n}`, reason: 'malformed', refused: true })), ...plan.skips];
    const skipLine = (s) => `skip ${s.subject}: ${s.reason}`;
    if (!o['--apply']) {
      for (const a of plan.actions) io.out(`would ${a.kind === 'kill' ? 'kill' : a.kind === 'drop' ? 'drop' : 'remove'} ${a.kind.startsWith('remove-') ? `${a.kind.slice(7)} ` : ''}${describe(a)}`);
      for (const s of skips) io.out(skipLine(s));
      for (const b of plan.busy) io.out(`busy pipe ${b}`);
      if (!plan.actions.length && !skips.length) io.out('nothing to sweep');
      return 0;
    }
    await deps.afterPlan?.();
    const resolved = new Set();
    let failed = skips.some((s) => s.refused) ? 1 : 0;
    const done = (a, what) => { if (a.entry) resolved.add(lineOf.get(a.entry)); io.err(`${what} ${describe(a)}`); };
    const fail = (subject, reason) => { failed = 1; io.out(`skip ${subject}: ${reason}`); };
    const kills = plan.actions.filter((a) => a.kind === 'kill');
    if (kills.length) {
      // One request and one answer per identity (pid plus start): a reused pid recorded twice gets two answers.
      const uniq = [...new Map(kills.map((a) => [identity(a), { pid: a.pid, start: a.start, name: a.name }])).values()];
      const answers = await (deps.kill ?? killProcesses)(uniq);
      const got = new Map(uniq.map((u, i) => [identity(u), answers[i]?.result]));
      for (const a of kills) {
        const r = got.get(identity(a)) ?? 'unreadable';
        if (r === 'killed' || r === 'gone') done(a, r);
        else fail(a.pid, r.replace(/^(start-mismatch).*/, '$1'));
      }
    }
    for (const a of plan.actions) {
      if (a.kind === 'drop') done(a, 'dropped');
      else if (a.kind === 'remove-dir' || a.kind === 'remove-worktree') {
        if (!fs.existsSync(a.path)) { done(a, 'already gone'); continue; }
        // The target must still be the planned folder and inside the root: an ancestor swapped for a junction after the
        // plan would make the removal follow it out of the root. A folder is then moved into the root before it is
        // removed (removeDir), so a swap during the removal cannot redirect it.
        const now = canon(a.path);
        if (key(now) !== key(a.real) || !inside(now, root)) { fail(a.path, 'changed since the plan'); continue; }
        const res = a.kind === 'remove-dir' ? removeDir(a.path, root, io, a.id) : { err: gitRemoveWorktree(a.path) };
        let err = res.err;
        if (res.staged) {
          // The ids matched and the walk failed: the staged folder is the recorded one, so a later sweep removes it.
          fs.appendFileSync(file, `${JSON.stringify({ ...a.entry, path: res.staged, id: a.id })}\n`);
          resolved.add(lineOf.get(a.entry));
        }
        if (!err && fs.existsSync(a.path)) err = 'still exists after removal';
        if (err) fail(a.path, err); else done(a, 'removed');
      }
    }
    for (const s of skips) io.out(skipLine(s));
    for (const b of plan.busy) io.out(`busy pipe ${b}`);
    if (resolved.size) dropLines(file, resolved);
    return failed;
  } finally {
    if (self) releaseLock(lockFile(home), self);
  }
}

// argv: ['add' | 'sweep', ...]; deps (for tests): table(), pipes(), kill(list), selfPid, afterPlan().
export async function run(argv, deps = {}) {
  const out = [];
  const err = [];
  const io = { out: (l) => out.push(l), err: (l) => err.push(l) };
  let code;
  try {
    if (argv[0] === 'add') code = await add(argv.slice(1), deps, io);
    else if (argv[0] === 'sweep') code = await sweep(argv.slice(1), deps, io);
    else throw new Exit(2, USAGE);
  } catch (e) {
    err.push(`scratch-ledger: ${e.message}`);
    code = e instanceof Exit ? e.exitCode : 1;
  }
  const text = (a) => a.map((l) => `${l}\n`).join('');
  return { code, stdout: text(out), stderr: text(err) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  run(process.argv.slice(2)).then((r) => {
    process.stdout.write(r.stdout);
    process.stderr.write(r.stderr);
    process.exitCode = r.code;
  });
}
