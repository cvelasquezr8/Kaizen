// Closing and listing worker panes. A pane is closed by killing the one recorded claude process (never a tree, never the shell):
// the pane script then exits by itself and the terminal pane goes with it. Every step runs under the hub's exclusive lock, so a
// close never races an open. Records, the lock and the process queries come from records.mjs. Node built-ins only.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  withLock, readRecords, classify, recoverRecords, normalizeRecords, defaultHubDir, recordFile, readyFile, scriptFile, exitFile, matches, findClaude, canonPath,
} from './records.mjs';

const TASK_ID = /^[A-Za-z0-9_-]+$/;
const CLOSE_TIMEOUT_MS = 10_000;
const keyOf = (task) => String(task).toLowerCase();

const result = (status, message) => ({ status, message });
const refused = (task, why) => result('refused', `REFUSED ${task}: ${why}`);

// A failed process query fails closed: the record stays and the answer says why. `find` marks a failed search for the claude child.
const queryFail = (task, e) => refused(task, e.find ? `cannot find the claude process (${e.message})` : `process query failed (${e.message})`);

const KILL_TIMEOUT_MS = 20_000;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;
// A nonce that may be part of a file name: anything else could name a file outside the hub.
const FILE_NONCE = /^[A-Za-z0-9_-]+$/;

// Exit codes of the kill script: 3 the process is not the recorded one, 4 it is already gone, 5 access denied, 6 anything else
// (its first error line goes to stderr). Reading `$p.Handle` opens the operating system handle for that process object: from then on
// the PID cannot be given to another process, so the identity read next is the identity of the process that `Kill()` ends.
const KILL_ACTION = '$p.Kill()';
/**
 * The PowerShell text of the verified kill. `action` is what runs once the identity matched (tests replace it to reach the catch).
 */
export function killScript({ pid, name, start, action = KILL_ACTION }) {
  if (!Number.isInteger(pid) || pid <= 0 || typeof name !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(name) || !/^\d+$/.test(String(start))) {
    throw new TypeError('kill needs { pid, name, start }');
  }
  return [
    "$ErrorActionPreference = 'Stop'",
    `try { $p = [System.Diagnostics.Process]::GetProcessById(${pid}) } catch { exit 4 }`,
    'try {',
    '  $null = $p.Handle',
    `  $c = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"`,
    '  if (-not $c) { exit 4 }',
    `  if (($c.Name -ne '${name}') -or ([string]$c.CreationDate.Ticks -ne '${start}')) { exit 3 }`,
    `  ${action}`,
    '} catch {',
    '  $e = $_.Exception.GetBaseException()',
    '  try { if ($p.HasExited) { exit 0 } } catch { }',
    '  $native = if ($e -is [System.ComponentModel.Win32Exception]) { $e.NativeErrorCode } else { 0 }',
    '  if ($native -eq 5) { exit 5 }',
    '  if ($native -eq 87) { exit 4 }',
    '  [Console]::Error.WriteLine(($e.Message -split "\\r?\\n")[0])',
    '  exit 6',
    '}',
    'exit 0',
  ].join('\n');
}

/**
 * Runs a kill script. Resolves when the process is ended or already gone; rejects with `IDENTITY` (not the recorded process),
 * `EPERM` (access denied), `ETIMEDOUT` or `EKILL` (anything else; `reason` holds the first line the script printed).
 * The run is capped at `opts.timeoutMs` (at most 20 s).
 */
export function runKillScript(script, opts) {
  if (process.platform !== 'win32') return Promise.reject(Object.assign(new Error('the verified kill is implemented for Windows only'), { code: 'ENOTSUP' }));
  const timeout = Math.min(KILL_TIMEOUT_MS, Math.max(1, opts?.timeoutMs ?? KILL_TIMEOUT_MS));
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout }, (err, stdout, stderr) => {
      if (!err) return resolve();
      if (typeof err.code === 'number') {
        if (err.code === 4) return resolve();
        const reason = String(stderr ?? '').split(/\r?\n/)[0].replace(CONTROL_CHARS, ' ').trim().slice(0, 200);
        return reject(Object.assign(new Error(`kill script exited ${err.code}`), { code: { 3: 'IDENTITY', 5: 'EPERM' }[err.code] ?? 'EKILL', ...(reason ? { reason } : {}) }));
      }
      return reject(Object.assign(new Error(err.message), { code: err.killed ? 'ETIMEDOUT' : (typeof err.code === 'string' ? err.code : 'EKILL') }));
    });
  });
}

/**
 * Ends one process, but only when it is still the recorded one: the script opens the process object and its handle first (so the
 * PID cannot be reused), reads image name and start time for that PID in the representation records.mjs uses (creation ticks),
 * compares, and calls `Kill()` on that same object only on a match. See `runKillScript` for the rejection codes. Never touches a
 * child or a tree. `opts.timeoutMs` caps the call.
 */
export async function killVerified({ pid, name, start }, opts) {
  return runKillScript(killScript({ pid, name, start }), opts);
}

// One marker file per pane generation: `<ready>.closing.<nonce of the record being closed>`, empty, created in one step. The pane
// script only checks that its own file exists, so nothing is read and nothing can fail half way. Markers are never deleted here;
// the next reservation of the task removes the ones older than a day.
const markGeneration = (hub, task, nonce) => {
  if (typeof nonce !== 'string' || !FILE_NONCE.test(nonce)) throw new Error('the record nonce cannot name a marker file');
  fs.closeSync(fs.openSync(`${readyFile(hub, task)}.closing.${nonce}`, 'a'));
};

// Removes everything a pane leaves behind, the record last (a failed cleanup then leaves a record to retry), then renumbers the
// panes that stay (the next opening goes by the new places). The generation marker stays: a pane that may still start needs it.
async function finish(hub, task, nonce, deps) {
  const ready = readyFile(hub, task);
  const exits = FILE_NONCE.test(nonce) ? [exitFile(hub, task, nonce), `${exitFile(hub, task, nonce)}.tmp`] : [];
  for (const f of [ready, `${ready}.tmp`, ...exits, scriptFile(hub, task), recordFile(hub, task)]) fs.rmSync(f, { force: true });
  try {
    await normalizeRecords(hub, deps);
    return '';
  } catch (e) { // the pane is gone; a failed renumbering is told on the answer line and redone by the next open
    return ` (renumber failed: ${e.message})`;
  }
}

async function closeLocked(hub, task, deps, item, seen) {
  const target = () => readRecords(hub).find((e) => e.task === keyOf(task));
  const recover = async () => {
    try { await recoverRecords(hub, deps, task); return null; } catch (e) { return refused(task, `cannot recover the record (${e.message})`); }
  };

  const bad = await recover();
  if (bad) return bad;
  let entry = target();
  if (!entry) return result('none', `NO RECORD ${task}`);
  if (!entry.record) return refused(task, `broken record ${entry.file}`);
  let rec = entry.record;
  // A caller that names the item it believes the pane belongs to must be right: another item's pane is never touched.
  if (item !== undefined && (canonPath(rec.item) ?? rec.item) !== (canonPath(item) ?? item)) return refused(task, 'item mismatch');
  if (seen) seen.record = rec;
  if (rec.state === 'starting') return refused(task, 'still opening'); // its launcher is alive: an open owns it

  if (rec.state === 'failed' && rec.shellPid === undefined) {
    // No shell identity yet. The marker goes first, then the ready file is read again: a pane that announced itself in between is
    // followed through the orphan path, and one that has not will see the marker and exit before it starts claude.
    markGeneration(hub, task, rec.nonce);
    const again = await recover();
    if (again) return again;
    entry = target();
    if (!entry) return result('none', `NO RECORD ${task}`);
    if (!entry.record) return refused(task, `broken record ${entry.file}`);
    rec = entry.record;
    if (seen) seen.record = rec;
    if (rec.state === 'failed' && rec.shellPid === undefined) {
      return result('closed', `CLOSED ${task}${await finish(hub, task, rec.nonce, deps)}`);
    }
  }

  const shell = { shellPid: rec.shellPid, shellStart: rec.shellStart };
  const searching = async (d) => {
    try { return await findClaude(shell, d); } catch (e) { throw Object.assign(new Error(e.message), { find: true }); }
  };
  // A claude that is the recorded claude of another pane that is not dead is never ours to kill (a failed query counts as live).
  const EXPIRED = Symbol('wait budget spent');
  const ownedByAnother = async (pid, d, expired) => {
    for (const other of readRecords(hub)) {
      if (other.task === keyOf(task) || other.record?.claudePid !== pid) continue;
      let kind = 'live';
      try { kind = await classify(other, d); } catch { if (expired?.()) return EXPIRED; /* else a failed query counts as live */ }
      if (kind !== 'dead') return true;
    }
    return false;
  };
  let claude = rec.claudePid !== undefined ? { pid: rec.claudePid, start: String(rec.claudeStart) } : null;
  if (rec.state === 'failed') {
    // The pane shows its error to the owner, so a live shell is the owner's to close; a claude child that outlived the shell is ours.
    try {
      if (await matches(deps, shell.shellPid, shell.shellStart, deps.names.shell)) return refused(task, 'pane open, close it by hand');
      const kid = await searching(deps);
      if (!kid) return result('closed', `CLOSED ${task}${await finish(hub, task, rec.nonce, deps)}`);
      claude = { pid: kid.pid, start: String(kid.start) };
    } catch (e) {
      return queryFail(task, e);
    }
  }

  // One look at both processes. With no claude identity known, the shell's claude child is searched for every time, even when the
  // shell is gone (the child can outlive it); once found it is the identity everything else checks.
  const observe = async (d) => {
    const shellUp = await matches(d, shell.shellPid, shell.shellStart, d.names.shell);
    if (!claude) {
      const kid = await searching(d);
      if (kid) claude = { pid: kid.pid, start: String(kid.start) };
    }
    return { shellUp, claudeUp: claude ? await matches(d, claude.pid, claude.start, d.names.claude) : false };
  };
  let killed = false;
  // `budget` (during the wait) is the time left; the kill is told what is left after the ownership check, and is not made at all
  // once nothing is left (EXPIRED: the caller answers from its last snapshot).
  const killClaude = async (budget, d = deps) => {
    const expired = budget ? () => budget() <= 0 : undefined;
    if (expired?.()) return EXPIRED;
    // Checked on every candidate right before the kill, whether it was found now, recovered into the record, or recorded from the start.
    const owned = await ownedByAnother(claude.pid, d, expired);
    if (owned === true) return refused(task, `claude ${claude.pid} belongs to another pane`);
    if (owned === EXPIRED || expired?.()) return EXPIRED;
    try {
      await deps.kill({ pid: claude.pid, name: deps.names.claude, start: claude.start }, budget ? { timeoutMs: budget() } : undefined);
      killed = true;
      return null;
    } catch (e) {
      if (e?.code === 'IDENTITY') return refused(task, 'claude identity changed');
      if (typeof e?.code === 'string' && /^E[A-Z0-9]+$/.test(e.code)) return refused(task, `kill failed: ${e.reason ?? e.code}`);
      throw e;
    }
  };

  let snapshot;
  try { snapshot = await observe(deps); } catch (e) { return queryFail(task, e); }
  if (!snapshot.shellUp && !snapshot.claudeUp) return result('not-live', `NOT LIVE ${task}${await finish(hub, task, rec.nonce, deps)}`);

  // The marker comes first: the pane script skips its "press Enter" pause when it exists, so the shell ends once claude is killed.
  markGeneration(hub, task, rec.nonce);
  if (snapshot.claudeUp) {
    const refusal = await killClaude();
    if (refusal) return refusal;
  }

  // The wait covers everything after the kill, process queries included: each query gets what is left of the budget as its own
  // timeout. At expiry the answer comes from the last complete snapshot, which always names a process still running.
  const end = deps.now() + deps.closeTimeoutMs;
  const remaining = () => end - deps.now();
  const left = () => ({ timeoutMs: Math.max(1, remaining()) });
  const timed = { ...deps, processInfo: (pid) => deps.processInfo(pid, left()), children: (pid) => deps.children(pid, left()) };
  for (;;) {
    let now;
    try {
      now = await observe(timed);
    } catch (e) {
      if (deps.now() >= end) break;
      return queryFail(task, e);
    }
    snapshot = now;
    if (now.claudeUp && !killed) { // a claude that showed up after the first look gets the one kill too, within what is left of the budget
      const refusal = await killClaude(remaining, timed);
      if (refusal === EXPIRED) break;
      if (refusal) return refusal;
    } else if (!now.shellUp && !now.claudeUp) {
      return result('closed', `CLOSED ${task}${await finish(hub, task, rec.nonce, deps)}`);
    }
    if (deps.now() >= end) break;
    await deps.sleep(deps.pollMs);
  }
  return refused(task, `${[snapshot.claudeUp && 'claude', snapshot.shellUp && 'shell'].filter(Boolean).join(' and ')} still running`);
}

/**
 * Closes the pane of `task` and returns `{ status, message }`; `message` is the line to print:
 * `CLOSED <task>` (closed), `NOT LIVE <task>` (not-live: nothing was running, the record is gone), `REFUSED <task>: <why>`
 * (refused: `claude still running`, `shell still running`, `claude and shell still running`, `pane open, close it by hand`,
 * `broken record <file>`, `still opening`, `claude identity changed`, `kill failed: <code or reason>`,
 * `claude <pid> belongs to another pane` (another record that is not dead has recorded that claude),
 * `cannot find the claude process (<why>)`, `process query failed (<why>)`, `cannot recover the record (<why>)`),
 * `CLOSED <task> (renumber failed: <why>)` when the pane is gone but renumbering the others failed,
 * `NO RECORD <task>` (none) or `ERROR ...` (error: a bad task id, a lock that stays busy, or a bug).
 * With `item`, a record that belongs to another item is `REFUSED <task>: item mismatch` (compared as folders) and nothing is touched.
 * With `seen` (an object), `seen.record` is set to the record found under the lock, so the caller reports what was really closed.
 * Takes the hub's lock first (waits for an open that holds it). `deps` are those of records.mjs plus `kill({ pid, name, start }, opts)`
 * (default `killVerified`: ends that one process only while it still has that image and start time) and `closeTimeoutMs`
 * (default 10 s, the whole wait after the kill). `processInfo`, `children` and a kill made during the wait get `{ timeoutMs }`
 * (what is left of the budget) as their last argument. A kill that rejects with code `IDENTITY` is refused as changed; any other
 * string code starting with `E` is an OS error, printed with its `reason` when it has one.
 */
export async function close({ task, item, hubDir, deps: given = {}, seen }) {
  if (typeof task !== 'string' || !TASK_ID.test(task)) return result('error', `ERROR bad task id ${JSON.stringify(task)}`);
  const base = { kill: killVerified, closeTimeoutMs: CLOSE_TIMEOUT_MS, ...given };
  const hub = hubDir ?? base.hubDir ?? defaultHubDir();
  try {
    return await withLock(hub, base, (deps) => closeLocked(hub, task, deps, item, seen));
  } catch (e) {
    return result('error', `ERROR ${task}: ${e.message}`);
  }
}

const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * Lists every record: `<task> <state> col=<c> row=<r> shell=<pid> claude=<pid> cwd=<cwd>` (`-` for a missing field; a cwd with
 * control characters is JSON-quoted), `BROKEN <file>` for an unreadable one, then `<n> live`, where n counts every record that
 * is not dead (live, failed and broken ones all fail closed until closed). Returns `{ lines, live }`; changes nothing.
 */
export async function list({ hubDir, deps: given = {} }) {
  const hub = hubDir ?? given.hubDir ?? defaultHubDir();
  return withLock(hub, given, async (deps) => {
    const lines = [];
    let live = 0;
    for (const entry of readRecords(hub)) {
      // Fail-closed liveness, as in the admission checks: live, failed and broken records all count until they are closed.
      if ((await classify(entry, deps)) !== 'dead') live += 1;
      const r = entry.record;
      lines.push(r
        ? `${r.task} ${r.state} col=${r.col} row=${r.row} shell=${r.shellPid ?? '-'} claude=${r.claudePid ?? '-'} cwd=${CONTROL.test(r.cwd) ? JSON.stringify(r.cwd) : r.cwd}`
        : `BROKEN ${entry.file}`);
    }
    lines.push(`${live} live`);
    return { lines, live };
  });
}

/**
 * Moves the broken record of `task` into `<hub>/quarantine/` under a timestamped name; never deletes it. A record that is not
 * broken is refused. Returns `{ status, message }` like `close`.
 */
export async function repair({ task, hubDir, deps: given = {} }) {
  if (typeof task !== 'string' || !TASK_ID.test(task)) return result('error', `ERROR bad task id ${JSON.stringify(task)}`);
  const hub = hubDir ?? given.hubDir ?? defaultHubDir();
  try {
    return await withLock(hub, given, async (deps) => {
      const entry = readRecords(hub).find((e) => e.task === keyOf(task));
      if (!entry) return result('none', `NO RECORD ${task}`);
      if (entry.record) return refused(task, 'record is not broken');
      const dir = path.join(hub, 'quarantine');
      fs.mkdirSync(dir, { recursive: true });
      const stamp = new Date(deps.now()).toISOString().replace(/[:.]/g, '-');
      let dest = path.join(dir, `${path.basename(entry.file)}.${stamp}`);
      for (let n = 1; fs.existsSync(dest); n += 1) dest = path.join(dir, `${path.basename(entry.file)}.${stamp}-${n}`);
      fs.renameSync(entry.file, dest);
      return result('repaired', `REPAIRED ${task}: ${dest}`);
    });
  } catch (e) {
    return result('error', `ERROR ${task}: ${e.message}`);
  }
}
