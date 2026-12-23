// Pane records and the admission transaction of the worker launcher. The lock, the records and the cap are machine-wide: one
// JSON file per task in one hub folder (default `<home>/.claude/kaizen/hub`), each record carrying the item it belongs to. Records
// are written only as `<file>.tmp` and then renamed. Every mutation runs under the exclusive lock `<hub>/.lock`, whose owner is a
// process identity (PID plus start time), so a lock left by a dead process is broken and a lock held by a live one never is.
// Everything that touches the machine (processes, memory, accounts, the spawn itself, the clock) comes in through `deps`, so
// the logic is testable without a terminal. Node built-ins only.
import { spawn as spawnChild, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { placement, buildLaunch, paneScript } from './launch.mjs';

export const CAP = 4;
export const MEMORY_NEED_GB = 7;
const TASK_ID = /^[A-Za-z0-9_-]+$/;
const RECORD_FILE = /^[A-Za-z0-9_-]+\.json$/; // `<task>.ready.json` has a second dot, so it never matches
const EMPTY_LOCK_GRACE_MS = 10_000;
// A drive path (<drive>:\x or <drive>:/x) or a UNC path (\\server\share, forward slashes allowed).
const FULLY_QUALIFIED = /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/;
// Device and extended-length prefixes and administrative shares (a drive letter and a dollar sign as the share) name a folder in a way the other checks cannot compare.
const UNSAFE_SPELLING = /^[\\/]{2}(?:[?.][\\/]|[^\\/]+[\\/][A-Za-z]\$(?:[\\/]|$))/;

/** The machine-wide hub folder used when none is injected. */
export const defaultHubDir = () => path.join(os.homedir(), '.claude', 'kaizen', 'hub');

// Task ids compare case-insensitively: every file name is derived from the lowercase key, the record keeps the spelling given.
const keyOf = (task) => String(task).toLowerCase();
export const recordFile = (hub, task) => path.join(hub, `${keyOf(task)}.json`);
export const readyFile = (hub, task) => path.join(hub, `${keyOf(task)}.ready.json`);
export const scriptFile = (hub, task) => path.join(hub, `${keyOf(task)}.pane.ps1`);
// Written by the pane of generation `nonce` when its claude exits with an error (see paneScript).
export const exitFile = (hub, task, nonce) => `${readyFile(hub, task)}.exit.${nonce}`;
const lockFile = (hub) => path.join(hub, '.lock');

// A close leaves one empty marker per pane generation, `<ready file>.closing.<nonce>`, so a delayed pane of that generation never
// starts claude. A reservation keeps the markers and the exit files of the task, except those older than a day (file time, not the
// injected clock).
const MARKER_MAX_AGE_MS = 24 * 3600 * 1000;
function dropOldMarkers(hub, task) {
  const ready = path.basename(readyFile(hub, task));
  for (const name of fs.readdirSync(hub)) {
    if (!name.startsWith(`${ready}.closing.`) && !name.startsWith(`${ready}.exit.`)) continue;
    const file = path.join(hub, name);
    try { if (Date.now() - fs.statSync(file).mtimeMs > MARKER_MAX_AGE_MS) fs.rmSync(file, { force: true }); } catch { /* a marker that cannot be judged stays */ }
  }
}

const STARTING_FIELDS = {
  task: 'string', item: 'string', cwd: 'string', col: ['L', 'R'], row: [0, 1], nonce: 'string', opened: 'string', launcherPid: 'number', launcherStart: 'string',
};
const SHELL_FIELDS = { shellPid: 'number', shellStart: 'string' };
const STATE_FIELDS = {
  starting: {},
  ready: { ...SHELL_FIELDS, claudePid: 'number', claudeStart: 'string' },
  orphan: SHELL_FIELDS,
  failed: { reason: 'string' },
};
// An orphan may also carry the claude child found when it was recovered: both fields or neither.
const OPTIONAL_PAIR = { orphan: { claudePid: 'number', claudeStart: 'string' } };

const fieldOk = (type, v) => (Array.isArray(type) ? type.includes(v) : typeof v === type && (type !== 'number' || Number.isInteger(v)));

/** True when `rec` is an object of a known state that holds every field of that state with the right type. */
export function isValidRecord(rec) {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return false;
  if (typeof rec.state !== 'string' || !Object.hasOwn(STATE_FIELDS, rec.state)) return false;
  if (!Object.entries({ ...STARTING_FIELDS, ...STATE_FIELDS[rec.state] }).every(([name, type]) => fieldOk(type, rec[name]))) return false;
  const pair = Object.entries(OPTIONAL_PAIR[rec.state] ?? {});
  if (pair.some(([name]) => rec[name] !== undefined)) return pair.every(([name, type]) => fieldOk(type, rec[name]));
  return true;
}

/** Every `<task>.json` in the hub as `{ task, file, record }` (`task` is the lowercase key); `record` is null when the file is broken (unreadable, not JSON, incomplete, or naming another task). */
export function readRecords(hub) {
  let names;
  try { names = fs.readdirSync(hub); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  return names.filter((n) => RECORD_FILE.test(n)).sort().map((name) => {
    const file = path.join(hub, name);
    const task = keyOf(name.slice(0, -'.json'.length));
    let record = null;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (isValidRecord(parsed) && keyOf(parsed.task) === task) record = parsed;
    } catch { /* a broken record stays null: it fails closed */ }
    return { task, file, record };
  });
}

/** Writes a record as `<file>.tmp` and renames it over the final name. */
export function writeRecord(hub, record) {
  const file = recordFile(hub, record.task);
  fs.mkdirSync(hub, { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(record));
  fs.renameSync(`${file}.tmp`, file);
}

const lc = (s) => String(s).toLowerCase();

/** A folder as one comparable string: absolute, dot segments and duplicate separators resolved, case-folded, both WSL share prefixes as one. Null when not fully qualified. */
export function canonPath(p) {
  if (typeof p !== 'string' || !FULLY_QUALIFIED.test(p) || UNSAFE_SPELLING.test(p)) return null;
  // Windows drops a trailing dot or space from a segment, so such a spelling names another folder than it shows.
  if (p.split(/[\\/]/).some((seg) => seg !== '.' && seg !== '..' && /[. ]$/.test(seg))) return null;
  const s = p.replace(/\//g, '\\').replace(/^\\\\wsl\$\\/i, '\\\\wsl.localhost\\');
  return path.win32.resolve(s).toLowerCase().replace(/\\+$/, '');
}
const overlaps = (a, b) => a === b || a.startsWith(`${b}\\`) || b.startsWith(`${a}\\`);

// A process matches when it exists and has the recorded start time (and, when a name is given, the recorded image name).
export async function matches(deps, pid, start, name) {
  const info = await deps.processInfo(pid);
  return Boolean(info) && String(info.start) === String(start) && (name === undefined || lc(info.name) === lc(name));
}

// Start times are Windows creation ticks. A child counts as started after its parent only when both are plain numbers and the
// child's is larger; anything else fails closed.
const defaultStartsAfter = (child, parent) => /^\d+$/.test(String(child)) && /^\d+$/.test(String(parent)) && BigInt(child) > BigInt(parent);

/**
 * What an entry counts as: `broken` and `failed` (both fail closed until closed), `live`, or `dead`.
 * `ready` and `orphan` are live while their shell or their claude process matches; `starting` is live while its launcher matches
 * and counts as `failed` once the launcher is gone.
 */
export async function classify(entry, deps) {
  const rec = entry.record;
  if (!rec) return 'broken';
  if (rec.state === 'failed') return 'failed';
  if (rec.state === 'starting') return (await matches(deps, rec.launcherPid, rec.launcherStart)) ? 'live' : 'failed';
  if (await matches(deps, rec.shellPid, rec.shellStart, deps.names.shell)) return 'live';
  if (rec.claudePid !== undefined) return (await matches(deps, rec.claudePid, rec.claudeStart, deps.names.claude)) ? 'live' : 'dead';
  // An orphan recorded before claude started: its claude child may outlive the shell. A failed child query counts as live.
  try { return (await findClaude(rec, deps)) ? 'live' : 'dead'; } catch { return 'live'; }
}

const classified = async (hub, deps) => {
  const entries = readRecords(hub);
  for (const e of entries) e.kind = await classify(e, deps);
  return entries;
};

// What the ready file says: the shell that announced itself (right nonce, still the recorded process), or why there is none.
async function readyState(hub, rec, deps) {
  let ready;
  try { ready = JSON.parse(fs.readFileSync(readyFile(hub, rec.task), 'utf8')); } catch { return { reason: 'no ready file' }; }
  if (!ready || ready.nonce !== rec.nonce || !Number.isInteger(ready.shellPid) || typeof ready.shellStart !== 'string') return { reason: 'no ready file' };
  if (!(await matches(deps, ready.shellPid, ready.shellStart, deps.names.shell))) return { reason: 'ready file shell dead', dead: { shellPid: ready.shellPid, shellStart: ready.shellStart } };
  return { shell: { shellPid: ready.shellPid, shellStart: ready.shellStart } };
}

/**
 * The claude child of a recorded shell: right image name, started after the shell. While the recorded shell still matches, its
 * children are the candidates. When its PID is now held by another process, only a claude that started after the recorded shell
 * and before the holder can be the pane's own; one that started after the holder belongs to the holder. A holder that cannot be
 * read makes the search fail (the query throws), and so does more than one candidate: the caller never picks one of several.
 * Returns the child `{ pid, name, start }` or undefined.
 */
export async function findClaude(shell, deps) {
  const after = deps.startsAfter ?? defaultStartsAfter;
  // The children come first, the holder after: a process that takes the PID in between is then seen as the holder.
  const kids = await deps.children(shell.shellPid);
  const holder = await deps.processInfo(shell.shellPid);
  const reused = Boolean(holder) && !(String(holder.start) === String(shell.shellStart) && lc(holder.name) === lc(deps.names.shell));
  const own = kids.filter((c) => lc(c.name) === lc(deps.names.claude) && after(c.start, shell.shellStart) && (!reused || after(holder.start, c.start)));
  if (own.length > 1) throw new Error('more than one claude child');
  return own[0];
}

// The pane's mode travels with a recovered record. It is not a required field: a record without it stays valid.
const MODE_FIELDS = ['tools', 'connectors'];
const startingPart = (rec) => Object.fromEntries([...Object.keys(STARTING_FIELDS), ...MODE_FIELDS].map((k) => [k, rec[k]]));

/**
 * Recovers interrupted startups. A `starting` record whose launcher is gone becomes an `orphan` when its ready file names a live
 * shell (the pane is open and running; a claude child found under it is recorded too), else `failed` (`no ready file`, or
 * `ready file shell dead`, which keeps the shell identity the ready file gave). A `failed` record with no shell identity becomes an
 * `orphan` when a ready file with its nonce and a live shell shows up late, whatever its reason.
 * With `only` (a task id), just that task's record is looked at and queried. Caller holds the lock.
 */
export async function recoverRecords(hub, deps, only) {
  const toOrphan = async (rec, shell) => {
    const claude = await findClaude(shell, deps);
    writeRecord(hub, { ...startingPart(rec), state: 'orphan', ...shell, ...(claude ? { claudePid: claude.pid, claudeStart: String(claude.start) } : {}) });
  };
  for (const { task, record: rec } of readRecords(hub)) {
    if (!rec || (only !== undefined && task !== keyOf(only))) continue;
    if (rec.state === 'starting' && !(await matches(deps, rec.launcherPid, rec.launcherStart))) {
      const { shell, reason, dead } = await readyState(hub, rec, deps);
      if (shell) await toOrphan(rec, shell);
      // A shell that is gone keeps the identity the ready file gave it: its claude child may outlive it and is looked for on close.
      else writeRecord(hub, { ...startingPart(rec), state: 'failed', reason, ...dead });
    } else if (rec.state === 'failed' && rec.shellPid === undefined) {
      const { shell, dead } = await readyState(hub, rec, deps);
      if (shell) await toOrphan(rec, shell);
      else if (dead) writeRecord(hub, { ...rec, ...dead });
    }
  }
}

/**
 * Renumbers the live records of each column to rows 0..n-1 in their old order; an empty left column with a non-empty right one
 * hands the right panes over as left. Writes back what changed. Dead, failed and broken records are not touched. Caller holds the lock.
 */
export async function normalizeRecords(hub, deps) {
  const live = (await classified(hub, deps)).filter((e) => e.kind === 'live');
  const column = (col) => live.filter((e) => e.record.col === col).sort((a, b) => a.record.row - b.record.row);
  let left = column('L');
  let right = column('R');
  if (left.length === 0 && right.length > 0) [left, right] = [right, []];
  for (const [col, list] of [['L', left], ['R', right]]) {
    list.forEach((e, row) => {
      if (e.record.col !== col || e.record.row !== row) writeRecord(hub, { ...e.record, col, row });
    });
  }
}

const sleepReal = (ms) => new Promise((r) => setTimeout(r, ms));
// The lock wait must outlast the longest hold: the accounts check (two claude runs of at most 10 s each), the 3 s wait for the
// worker config lock, the two 15 s startup phases and the 1.5 s settle window after the claude child appears: 54.5 s of fixed waits,
// plus 5 s when the accounts check also looks up who the hub runs as. The rest is for the process queries and the memory check at
// normal speed; it is not an absolute bound.
const BASE = { names: { shell: 'powershell.exe', claude: 'claude.exe' }, pollMs: 250, readyTimeoutMs: 15_000, claudeTimeoutMs: 15_000, settleMs: 1_500, lockTimeoutMs: 75_000, startsAfter: defaultStartsAfter };

function psRows(command, timeoutMs = 20_000) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8', timeout: Math.min(20_000, Math.max(1, timeoutMs)) });
  if (r.status !== 0) throw new Error(`process query failed: ${r.error?.message ?? r.stderr}`);
  const text = r.stdout.trim();
  if (!text) return [];
  const parsed = JSON.parse(text);
  return Array.isArray(parsed) ? parsed : [parsed];
}
const SELECT = '| ForEach-Object { [pscustomobject]@{ pid = [int]$_.ProcessId; name = $_.Name; start = [string]$_.CreationDate.Ticks } } | ConvertTo-Json -Compress';
function requireWindows() {
  if (process.platform !== 'win32') throw new Error('ERROR platform: process queries are implemented for Windows only');
}
/** The argv of the default memory check: the memcheck tool asked for `need` GB. */
export const memcheckArgs = (need) => [fileURLToPath(new URL('../memcheck/memcheck.mjs', import.meta.url)), '--need', String(need)];
const WINDOWS_DEPS = {
  // `opts.timeoutMs` caps how long one query may take (the default is 20 s).
  processInfo: async (pid, opts) => {
    requireWindows();
    if (!Number.isInteger(pid)) return null;
    const [row] = psRows(`Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" ${SELECT}`, opts?.timeoutMs);
    return row ? { name: row.name, start: row.start } : null;
  },
  children: async (pid, opts) => {
    requireWindows();
    if (!Number.isInteger(pid)) return [];
    return psRows(`Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid}" ${SELECT}`, opts?.timeoutMs).map((r) => ({ pid: r.pid, name: r.name, start: r.start }));
  },
  memcheck: async (need) => spawnSync(process.execPath, memcheckArgs(need), { encoding: 'utf8' }).status,
  spawn: (call) => new Promise((resolve, reject) => {
    const child = spawnChild(call.file, call.args, { detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  }),
};

export function withDefaults(deps) {
  const d = { ...BASE, now: Date.now, sleep: sleepReal, nonce: () => crypto.randomUUID(), ...WINDOWS_DEPS, ...deps };
  if (typeof d.accounts !== 'function') d.accounts = async () => ({ ok: false, reason: 'accounts check not configured' });
  return d;
}

const codeError = (code, message) => Object.assign(new Error(message), { code });

// Creates `file` holding `text`, failing with false when it exists. The content is written to a temp file first and linked into
// place, so the file never exists empty; a filesystem without hard links falls back to an exclusive create.
function createExclusive(file, text) {
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, text);
  try {
    fs.linkSync(tmp, file);
    return true;
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    if (!['EPERM', 'ENOSYS', 'ENOTSUP', 'EXDEV', 'EACCES', 'EOPNOTSUPP'].includes(e.code)) throw e;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  let fd;
  try { fd = fs.openSync(file, 'wx'); } catch (e) { if (e.code === 'EEXIST') return false; throw e; }
  try { fs.writeSync(fd, text); } finally { fs.closeSync(fd); }
  return true;
}

// Judges a lock or claim file: `{ stale, text }`. Stale when its owner process is gone or has another start time. A file with no
// provable owner (empty, unparsable) is stale only after it has stayed the same for the grace period, measured on `deps.now`.
async function judge(file, seen, deps) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { seen.text = null; return { stale: false, text: null }; }
  let owner = null;
  try { owner = JSON.parse(text); } catch { /* no provable owner */ }
  if (owner && Number.isInteger(owner.pid) && typeof owner.start === 'string') return { stale: !(await matches(deps, owner.pid, owner.start)), text };
  if (seen.text !== text) { seen.text = text; seen.since = deps.now(); }
  return { stale: deps.now() - seen.since > EMPTY_LOCK_GRACE_MS, text };
}

const textKey = (text) => crypto.createHash('sha1').update(text).digest('hex').slice(0, 16);
const MAX_CLAIM_DEPTH = 8;
const MAX_UNREADABLE_RETRIES = 3;

/** The claim path of the breakers of one stale lock: named by the lock's exact text, so a claim can only ever concern that lock. */
export const claimPath = (hub, lockText) => `${lockFile(hub)}.break-${textKey(lockText)}`;

// A process holds a claim only when its own exclusive create of that path succeeded. A claim file is never moved, restored or
// deleted by anyone but its creator. A claim whose owner is gone stays where it is; the breakers then contend for the next path
// in a chain named after that dead claim's text, so they again get exactly one winner. Returns the path held, or null when a live
// process holds the claim (or the chain is too deep).
async function takeClaim(base, mine, trackers, deps) {
  let candidate = base;
  let unreadable = 0;
  for (let depth = 0; depth < MAX_CLAIM_DEPTH; depth += 1) {
    if (createExclusive(candidate, mine)) return candidate;
    const seen = (trackers.claims[candidate] ??= { text: null, since: 0 });
    const j = await judge(candidate, seen, deps);
    if (j.text === null) { // it vanished between the failed create and the read, or it cannot be read: try again a few times, then give up
      if ((unreadable += 1) > MAX_UNREADABLE_RETRIES) return null;
      depth -= 1;
      continue;
    }
    if (!j.stale) return null;
    candidate = `${candidate}+${textKey(j.text)}`;
  }
  return null;
}

// One breaker at a time, per stale lock: the claim is taken first, then the lock is read again and removed only if it still holds
// the exact text that was judged stale. Nobody else removes a lock, and nobody creates one while it exists, so under the claim
// that file cannot change between the read and the removal. True when the lock is gone and acquiring may retry.
async function breakStale(file, lockText, mine, trackers, deps) {
  const claim = await takeClaim(`${file}.break-${textKey(lockText)}`, mine, trackers, deps);
  if (!claim) return false;
  try {
    let current;
    try { current = fs.readFileSync(file, 'utf8'); } catch { return true; } // already gone
    if (current !== lockText) return false; // another lock now: not the judged one
    fs.rmSync(file, { force: true });
    return true;
  } finally {
    try { if (fs.readFileSync(claim, 'utf8') === mine) fs.rmSync(claim, { force: true }); } catch { /* already gone */ }
  }
}

/**
 * Runs `fn(deps)` while holding the hub's exclusive lock; `fn` receives the deps with `self` set to the one identity captured for
 * this run. Throws `lock busy` when a live owner keeps the lock past `deps.lockTimeoutMs`, and `own identity unknown` when this
 * process has no start time to record.
 */
export async function withLock(hub, rawDeps, fn) {
  const base = rawDeps.now && rawDeps.sleep && rawDeps.names && rawDeps.startsAfter ? rawDeps : withDefaults(rawDeps);
  const self = base.self ?? { pid: process.pid, start: (await base.processInfo(process.pid))?.start };
  if (!self.start) throw codeError('IDENTITY', 'own identity unknown');
  const deps = { ...base, self: { pid: self.pid, start: String(self.start) } };
  fs.mkdirSync(hub, { recursive: true });
  const file = lockFile(hub);
  const mine = JSON.stringify(deps.self);
  const trackers = { lock: { text: null, since: 0 }, claims: {} };
  const deadline = deps.now() + deps.lockTimeoutMs;
  while (!createExclusive(file, mine)) {
    const j = await judge(file, trackers.lock, deps);
    const broke = j.stale && j.text !== null && (await breakStale(file, j.text, mine, trackers, deps));
    if (deps.now() >= deadline) throw codeError('LOCK_BUSY', 'lock busy');
    if (!broke) await deps.sleep(deps.pollMs);
  }
  try {
    return await fn(deps);
  } finally {
    try { if (fs.readFileSync(file, 'utf8') === mine) fs.rmSync(file, { force: true }); } catch { /* already gone */ }
  }
}

async function waitFor(deps, ms, probe) {
  const end = deps.now() + ms;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (deps.now() >= end) return null;
    await deps.sleep(deps.pollMs);
  }
}

// Trust pre-accept. A new claude session stops on its trust dialog and on its external CLAUDE.md imports dialog until the project
// entry of its config (`projects[<key>]` in `<config dir>/.claude.json`) holds these flags, and no command-line flag skips them.
// So the launcher sets them in the worker profile before a pane starts, for folders under the owner's trust roots only.
const TRUST_FLAGS = ['hasTrustDialogAccepted', 'hasClaudeMdExternalIncludesApproved', 'hasClaudeMdExternalIncludesWarningShown'];
// The fields claude gives a project entry it creates itself.
const NEW_PROJECT = () => ({ allowedTools: [], mcpContextUris: [], mcpServers: {}, enabledMcpjsonServers: [], disabledMcpjsonServers: [] });
const TRUST_ROOTS_ENV = 'KAIZEN_HUB_TRUST_ROOTS';
const CONFIG_LOCK_WAIT_MS = 3_000;
const RENAME_TRIES = 5;
// The pane's shell spells the drive letter of its folder in capitals and claude keys projects by exact spelling.
const configKey = (p) => path.win32.resolve(p).replace(/\\/g, '/').replace(/^[a-z]:/, (d) => d.toUpperCase());
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Only "not there" means absent (for a read, so does a folder where a file belongs); any other error (permissions, a dead share)
// must not pass for an empty answer.
const absent = (e) => { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null; throw e; };
const realIo = {
  kind: (p) => { try { const s = fs.statSync(p); return s.isDirectory() ? 'dir' : s.isFile() ? 'file' : null; } catch (e) { return absent(e); } },
  read: (p) => { try { return fs.readFileSync(p, 'utf8'); } catch (e) { return e.code === 'EISDIR' ? null : absent(e); } },
};

// WSL git writes a drive folder as `/mnt/<letter>/...`; claude records the same folder under its Windows path.
const WSL_DRIVE = /^\/mnt\/([A-Za-z])(?=\/|$)(.*)$/;
const resolveGitPath = (base, p) => {
  const drive = WSL_DRIVE.exec(p);
  return drive ? path.win32.resolve(`${drive[1].toUpperCase()}:${drive[2] || '/'}`) : path.win32.resolve(base, p);
};

// A config value as git writes it: plain or in quotes, with `"` and `\` escaped. Any other form reads as none.
const CONFIG_VALUE = /^(?:"((?:[^"\\]|\\["\\])*)"|((?:[^"\\#;]|\\["\\])+))$/;
// The last value of `key` in `[section]`: undefined when it is not set, null when it cannot be read. A key with no `=` counts as
// `bare`, when that is given. Section and key names compare without case.
function configValue(config, section, key, bare) {
  const header = new RegExp(`^\\s*\\[${section}\\]\\s*(\\S?)`, 'i');
  const entry = new RegExp(`^\\s*${key}\\s*(?:=(.*))?$`, 'i');
  let inside = false;
  let value;
  for (const line of config.split(/\r?\n/)) {
    const opened = header.exec(line);
    // git may set the key on or after such a line, so a config with one is not read at all.
    if (opened?.[1]) return null;
    if (/^\s*\[/.test(line)) inside = opened !== null;
    else if (inside) {
      const set = entry.exec(line);
      if (set) value = set[1]?.trim() ?? bare ?? value;
    }
  }
  if (value === undefined) return undefined;
  const read = CONFIG_VALUE.exec(value);
  return read ? (read[1] ?? read[2]).replace(/\\(["\\])/g, '$1') : null;
}

// git moves `core.worktree` to `config.worktree` in a sparse submodule. It reads that file, after `config`, only when `config`
// turns `extensions.worktreeConfig` on; otherwise anything may lie there.
function coreWorktree(io, gitDir) {
  const text = (name) => io.read(path.win32.join(gitDir, name)) ?? '';
  const config = text('config');
  const on = /^(true|yes|on|1)$/i.test(configValue(config, 'extensions', 'worktreeConfig', 'true') ?? '');
  const own = on ? configValue(text('config.worktree'), 'core', 'worktree') : undefined;
  return own === undefined ? configValue(config, 'core', 'worktree') : own;
}

// git links a real checkout in both directions. A linked worktree's git dir lies directly in `worktrees` of the common git dir and
// names the checkout's `.git` file in its `gitdir` file; without a common dir (a submodule) the git dir names the checkout's top
// folder in `core.worktree`. A `.git` file that came with an archive or a copy gets no such answer from the folder it names.
// A common dir must also hold a `HEAD` file. That does not prove it is a git dir: it rules out an ordinary folder above, such as
// the one an unpacked folder named `worktrees` lands in. A folder that already holds a file named `HEAD`, or gets one from an
// archive unpacked loose into it, still passes; and an archive unpacked loose with a `config` that names one of its subfolders makes
// the folder it was unpacked into trusted.
function linksBack(io, top, gitDir, common) {
  // A path that cannot be compared matches nothing, not even another one like it.
  const same = (a, b) => { const c = boundaryPath(a); return c !== null && c === boundaryPath(b); };
  // The place is checked first, so `HEAD` is only looked for two levels above the git dir, not wherever `commondir` points.
  if (common !== null && (!same(path.win32.dirname(gitDir), path.win32.join(common, 'worktrees')) || io.kind(path.win32.join(common, 'HEAD')) !== 'file')) return false;
  const back = common !== null
    ? io.read(path.win32.join(gitDir, 'gitdir'))?.trim()
    : coreWorktree(io, gitDir);
  // A POSIX path written by WSL git names a folder inside its distro; read from a git dir on a drive it would land on that drive.
  if (!back || (/^\/(?!\/)/.test(back) && !WSL_DRIVE.test(back) && /^[A-Za-z]:/.test(gitDir))) return false;
  return same(resolveGitPath(gitDir, back), common !== null ? path.win32.join(top, '.git') : top);
}

/**
 * The config keys claude may read for a session started in `cwd`, in this order and without repeats: the folder itself, the top
 * folder of the git checkout it lies in, and the root claude keys that checkout by. A `.git` file names the git dir (`gitdir:
 * <path>`, resolved against the checkout, so a POSIX path written by WSL git lands on the same `\\wsl.localhost\<distro>` share,
 * except `/mnt/<letter>/...`, which is the drive `<LETTER>:`);
 * its `commondir` file, when there is one, leads to the common git dir. The root is that common git dir, or the folder above it
 * when it is a `.git` folder. That root is returned only when the git dir links back to this checkout (see linksBack): trust covers
 * subfolders, so a `.git` file alone must not decide which folder gets trusted. Without the link only the first two keys come back,
 * and claude asks for itself; `unlinked(top)` is then called with the key of the checkout top, so the caller can say why. Spelling
 * is kept, except that a drive letter is capitalized: claude compares keys as written. `io` is
 * `{ kind(p), read(p) }`, for tests; a read or stat error other than "not there" (a folder where a file is read counts as that) is
 * thrown. Nothing is read in a git dir that `allowed(p)` refuses: it stands as the root candidate itself, for the caller to drop
 * and report.
 */
export function trustKeys(cwd, io = realIo, allowed = () => true, unlinked = () => {}) {
  const dir = path.win32.resolve(cwd);
  const keys = [configKey(dir)];
  for (let d = dir; ;) {
    const dotGit = path.win32.join(d, '.git');
    const kind = io.kind(dotGit);
    if (kind === 'dir') { keys.push(configKey(d)); break; }
    if (kind === 'file') {
      keys.push(configKey(d));
      const gitdir = /^gitdir:\s*(.+?)\s*$/m.exec(io.read(dotGit) ?? '')?.[1];
      if (gitdir) {
        const gitDir = resolveGitPath(d, gitdir);
        const readable = allowed(gitDir);
        const commonDir = readable ? io.read(path.win32.join(gitDir, 'commondir'))?.trim() : null;
        const common = commonDir ? resolveGitPath(gitDir, commonDir) : gitDir;
        if (!readable || linksBack(io, d, gitDir, commonDir ? common : null)) {
          keys.push(configKey(path.win32.basename(common).toLowerCase() === '.git' ? path.win32.dirname(common) : common));
        } else unlinked(configKey(d));
      }
      break;
    }
    const parent = path.win32.dirname(d);
    if (parent === d) break;
    d = parent;
  }
  return [...new Set(keys)];
}

const envValue = (env, name) => {
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase() && typeof env[k] === 'string' && env[k] !== '');
  return key === undefined ? undefined : env[key];
};

// `deps.trustRoots`, else the `;`-separated KAIZEN_HUB_TRUST_ROOTS. A root must name a folder below a drive or share root, since
// a bare drive root or share root would trust everything; anything else is dropped. Returned as boundaryPath.
function trustRoots(deps) {
  const given = deps.trustRoots ?? (envValue(deps.env ?? process.env, TRUST_ROOTS_ENV) ?? '').split(';');
  return given.map((r) => boundaryPath(typeof r === 'string' ? r.trim() : ''))
    .filter((c) => c !== null && path.win32.parse(c).root.replace(/\\+$/, '') !== c);
}
// A folder as the string a trust root is compared by: like canonPath, but the WSL share is case-sensitive below its distro name
// (a Linux file system), so only the drive, host and distro part is case-folded there. Other paths are case-folded whole.
function boundaryPath(p) {
  if (canonPath(p) === null) return null;
  const s = path.win32.resolve(p.replace(/\//g, '\\').replace(/^\\\\wsl\$\\/i, '\\\\wsl.localhost\\')).replace(/\\+$/, '');
  const share = /^\\\\wsl\.localhost\\[^\\]+/i.exec(s);
  return share ? share[0].toLowerCase() + s.slice(share[0].length) : s.toLowerCase();
}
const underRoot = (p, roots) => {
  const c = boundaryPath(p);
  return c !== null && roots.some((r) => c === r || c.startsWith(`${r}\\`));
};

// The main profile is never written: its default folder, the launcher's own CLAUDE_CONFIG_DIR, and `<home>/.claude.json`, under
// any alias: a `:` past the drive letter (an alternate data stream spelling) is refused, and so is a folder that resolves to the same
// real folder as a main one (junction, 8.3 short name). Only folders that exist can resolve, so a missing one is not compared.
function isMainProfile(configDir, deps) {
  const home = deps.homeDir ?? os.homedir();
  const own = envValue(deps.env ?? process.env, 'CLAUDE_CONFIG_DIR');
  const dir = canonPath(configDir);
  if (dir === null || configDir.indexOf(':', 2) !== -1) return true;
  const mains = [path.join(home, '.claude'), ...(own ? [own] : [])];
  const real = (p) => { try { return canonPath(fs.realpathSync.native(p)); } catch { return null; } };
  const realDir = real(configDir);
  return mains.map(canonPath).includes(dir) || (realDir !== null && [...mains, home].some((m) => real(m) === realDir))
    || canonPath(path.join(configDir, '.claude.json')) === canonPath(path.join(home, '.claude.json'));
}

// claude takes the directory `<file>.lock` while it saves its config. The launcher takes the same lock, waits a bounded time for
// it, and never removes a lock it did not create: the folder it made is recorded (file id and change time) and only a folder that
// still matches is removed, so a lock another process made after breaking ours as stale stays. A lock that cannot be recorded is
// removed at once and `fn` does not run. Returns `{ problem, leftover }`: what `fn` returns or the reason it did not run, and,
// when the lock could not be checked or removed after `fn`, the reason it may still be there (else null).
async function withConfigLock(file, deps, fn) {
  const lock = `${file}.lock`;
  const f = deps.trustFs ?? fs;
  const now = deps.now ?? Date.now;
  const end = now() + (deps.configLockWaitMs ?? CONFIG_LOCK_WAIT_MS);
  const stamp = () => { const s = f.statSync(lock, { bigint: true }); return `${s.ino}:${s.mtimeNs}`; };
  for (;;) {
    try { f.mkdirSync(lock); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (now() >= end) return { problem: 'worker config is locked', leftover: null };
      await (deps.sleep ?? sleepReal)(deps.pollMs ?? BASE.pollMs);
    }
  }
  let mine;
  try { mine = stamp(); } catch {
    // Just made, so still ours: without its record it could not be told from another process's lock later.
    try { f.rmdirSync(lock); } catch { /* the reason below already says the lock is in doubt */ }
    return { problem: 'worker config lock could not be checked', leftover: null };
  }
  let problem;
  let leftover = null;
  try { problem = await fn(); } finally {
    try { if (stamp() === mine) f.rmdirSync(lock); } catch (e) {
      if (e.code !== 'ENOENT') leftover = `worker config lock left behind (${e.code})`;
    }
  }
  return { problem, leftover };
}

// Read, modify, write a temp file, rename it over the config, read it back. Every other key and field stays as it was; the text
// before the change is kept in `<file>.kaizen.bak`. Returns null when the flags are on disk, else the reason.
async function writeTrust(file, keys, deps) {
  const f = deps.trustFs ?? fs;
  let text;
  try { text = f.readFileSync(file, 'utf8'); } catch (e) { return e.code === 'ENOENT' ? 'worker config file missing' : `worker config file unreadable (${e.code})`; }
  let doc = null;
  try { doc = JSON.parse(text); } catch { /* reported below */ }
  if (!isObject(doc) || (doc.projects !== undefined && !isObject(doc.projects))) return 'worker config file is not a JSON object with a projects object';
  const projects = doc.projects ?? {};
  let changed = false;
  for (const key of keys) {
    if (!Object.hasOwn(projects, key)) { projects[key] = NEW_PROJECT(); changed = true; }
    const entry = projects[key];
    if (!isObject(entry)) return 'worker config file has a project entry that is not an object';
    for (const flag of TRUST_FLAGS) if (entry[flag] !== true) { entry[flag] = true; changed = true; }
  }
  if (!changed) return null;
  doc.projects = projects;
  f.writeFileSync(`${file}.kaizen.bak`, text);
  const tmp = `${file}.kaizen-${crypto.randomUUID()}.tmp`;
  f.writeFileSync(tmp, JSON.stringify(doc, null, 2));
  try {
    // Windows refuses the rename while another process has the file open for a moment.
    for (let i = 1; ; i += 1) {
      try { f.renameSync(tmp, file); break; } catch (e) {
        if (i >= RENAME_TRIES || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
        await (deps.sleep ?? sleepReal)(50);
      }
    }
  } finally {
    f.rmSync(tmp, { force: true });
  }
  let backText;
  try { backText = f.readFileSync(file, 'utf8'); } catch (e) { return `worker config unreadable after the write (${e.code})`; }
  let back;
  try { back = JSON.parse(backText); } catch { return 'worker config is not JSON after the write'; }
  const kept = keys.every((key) => TRUST_FLAGS.every((flag) => back?.projects?.[key]?.[flag] === true));
  return kept ? null : 'worker config changed during the write';
}

/**
 * Sets the three first-run flags (`hasTrustDialogAccepted`, `hasClaudeMdExternalIncludesApproved`,
 * `hasClaudeMdExternalIncludesWarningShown`) in `<configDir>/.claude.json` for every key of `trustKeys(cwd)` that lies under a trust
 * root, so the pane's claude asks nothing before it starts. Returns `{ keys, warning }`: the keys now accepted and null, or no keys
 * and why nothing was written (`no trust roots ...`, `<cwd> is outside the trust roots`, `the config dir is the main profile`,
 * `worker config is locked`, `worker config lock could not be checked`, `worker config file ...`,
 * `worker config ... after the write`, `pre-accept failed: ...`). Keys of the checkout that lie outside the roots are not written
 * but reported: `keys` holds the written ones and `warning` is `checkout keys outside the trust roots: <keys>`. A checkout whose
 * git dir does not link back to it (see trustKeys) is reported the same way, `the git dir of <checkout top> does not link back to
 * it`, and so is a config lock that may still be there after a written config, `worker config lock left behind (<error code>)`;
 * those that apply come in this order, joined by `; `. It never throws.
 * `deps`: `trustRoots` (else KAIZEN_HUB_TRUST_ROOTS of `env`, default `process.env`), `homeDir`, `now`, `sleep`, `pollMs`,
 * `configLockWaitMs` (default 3 s); for tests, `trustIo` (a file system for trustKeys) and `trustFs` (the fs of the config write).
 */
export async function preAcceptTrust({ cwd, configDir, deps = {} }) {
  try {
    const roots = trustRoots(deps);
    if (roots.length === 0) return { keys: [], warning: `no trust roots (set ${TRUST_ROOTS_ENV})` };
    if (!underRoot(cwd, roots)) return { keys: [], warning: `${cwd} is outside the trust roots` };
    if (isMainProfile(configDir, deps)) return { keys: [], warning: 'the config dir is the main profile' };
    let unlinked = null;
    const wanted = trustKeys(cwd, deps.trustIo, (p) => underRoot(p, roots), (top) => { unlinked = `the git dir of ${top} does not link back to it`; });
    const keys = wanted.filter((k) => underRoot(k, roots));
    const dropped = wanted.filter((k) => !keys.includes(k));
    const file = path.join(configDir, '.claude.json');
    const { problem, leftover } = await withConfigLock(file, deps, () => writeTrust(file, keys, deps));
    if (problem) return { keys: [], warning: problem };
    const notes = [dropped.length > 0 ? `checkout keys outside the trust roots: ${dropped.join(', ')}` : null, unlinked, leftover];
    return { keys, warning: notes.filter(Boolean).join('; ') || null };
  } catch (e) {
    return { keys: [], warning: `pre-accept failed: ${e.message}` };
  }
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;

// What the pane of this generation wrote when its claude exited with an error, as `{ exitCode, cause }`; null while there is no such
// file or it does not hold that shape. The text comes off a screen, so it is flattened and capped before anything shows it.
function readExit(hub, rec) {
  let exit;
  try { exit = JSON.parse(fs.readFileSync(exitFile(hub, rec.task, rec.nonce), 'utf8')); } catch { return null; }
  const { exitCode, text } = exit ?? {};
  if (!(exitCode === null || Number.isInteger(exitCode)) || typeof text !== 'string') return null;
  return { exitCode, cause: text.replace(CONTROL_CHARS, ' ').slice(-500) };
}

// Waits for the claude child and then watches it for `deps.settleMs`: a claude that cannot start lives a moment, long enough to be
// seen once. Returns `{ claude }` when it stayed, else `{ exit }`: what readExit gave, or null. The exit file ends both waits.
async function watchClaude(hub, rec, shell, deps) {
  let exit = null;
  const claude = await waitFor(deps, deps.claudeTimeoutMs, async () => {
    exit = readExit(hub, rec);
    return exit ?? findClaude(shell, deps);
  });
  // Read once more when no child came: the file may have landed during the last child query.
  if (exit || !claude) return { exit: exit ?? readExit(hub, rec) };
  const end = deps.now() + deps.settleMs;
  let gone = false;
  for (;;) {
    const last = deps.now() >= end; // the last look starts after the window, however long one query takes
    // A file that is already there needs no process query.
    exit = readExit(hub, rec);
    if (exit) return { exit };
    gone ||= !(await matches(deps, claude.pid, claude.start, deps.names.claude)) || !(await matches(deps, shell.shellPid, shell.shellStart, deps.names.shell));
    // Read after the processes: a claude that is gone may have its file by now.
    exit = readExit(hub, rec);
    if (exit) return { exit };
    if (last) return gone ? { exit: null } : { claude };
    await deps.sleep(deps.pollMs);
  }
}

const queued = (reason) => ({ status: 'queued', reason });
const error = (reason) => ({ status: 'error', reason });

async function admit(hub, { item, task, cwd, briefFile, configDir, window, claudeExe, claudeArgs, paneTag, fullTools, noConnectors }, deps) {
  let accounts;
  try { accounts = await deps.accounts(); } catch (e) { return error(`accounts: ${e.message}`); }
  if (!accounts || accounts.ok !== true) return error(`accounts: ${accounts?.reason ?? 'failed'}`);

  await recoverRecords(hub, deps);
  await normalizeRecords(hub, deps);
  const entries = await classified(hub, deps);
  const needClose = entries.filter((e) => e.kind === 'broken' || e.kind === 'failed');
  if (needClose.length > 0) return queued(`${needClose.length} records need close`);
  const live = entries.filter((e) => e.kind === 'live');
  if (live.some((e) => e.task === keyOf(task))) return queued(`task ${task} already live`);
  if (live.length >= CAP) return queued(`cap ${CAP} reached`);
  const mine = canonPath(cwd);
  if (live.some((e) => overlaps(canonPath(e.record.cwd) ?? e.record.cwd, mine))) return queued(`live session on ${cwd}`);

  let code;
  try { code = await deps.memcheck(MEMORY_NEED_GB); } catch (e) { return error(`memcheck failed: ${e.message}`); }
  if (code === 2) return queued('memory low');
  if (code !== 0) return error(`memcheck failed: exit ${code}`);

  const place = placement(live.map((e) => ({ col: e.record.col, row: e.record.row })));
  if (!place.steps) return queued(`cap ${CAP} reached`);

  // A pane whose first-run dialogs could not be pre-accepted still opens: it only stops on them, as it would without this step.
  const trust = await preAcceptTrust({ cwd, configDir, deps });
  const warnings = trust.warning ? [`trust not pre-accepted: ${trust.warning}`] : [];

  const reserved = {
    state: 'starting', task, item, cwd, col: place.col, row: place.row, nonce: deps.nonce(), opened: new Date(deps.now()).toISOString(),
    launcherPid: deps.self.pid, launcherStart: deps.self.start,
    tools: fullTools ? 'full' : 'reduced', connectors: noConnectors ? 'off' : 'on',
  };
  fs.rmSync(readyFile(hub, task), { force: true });
  dropOldMarkers(hub, task);
  writeRecord(hub, reserved);

  const publishFailed = (reason, extra = {}) => {
    const record = { ...reserved, state: 'failed', reason, ...extra };
    writeRecord(hub, record);
    return { status: 'failed', reason, record, warnings };
  };

  try {
    fs.writeFileSync(scriptFile(hub, task), paneScript({ task, item, briefFile, configDir, readyFile: readyFile(hub, task), nonce: reserved.nonce, claudeExe, claudeArgs, paneTag, fullTools, noConnectors }));
    await deps.spawn(buildLaunch({ window, task, cwd, scriptFile: scriptFile(hub, task), steps: place.steps }));
  } catch (e) {
    return publishFailed(`launch failed: ${e.message}`);
  }

  let shell = null;
  let exit = null;
  try {
    await waitFor(deps, deps.readyTimeoutMs, async () => {
      shell = (await readyState(hub, reserved, deps)).shell ?? null;
      // A pane that already left (Enter pressed right after the failure) shows only through its exit file.
      if (!shell) exit = readExit(hub, reserved);
      return shell ?? exit;
    });
  } catch (e) {
    return publishFailed(`startup error (ready file): ${e.message}`, { ...readExit(hub, reserved) });
  }
  if (!shell) return exit ? publishFailed('claude did not start', exit) : publishFailed('no ready file');

  try {
    const { claude, exit: cause } = await watchClaude(hub, reserved, shell, deps);
    if (!claude) return publishFailed('claude did not start', { ...shell, ...cause });
    const record = { ...reserved, state: 'ready', ...shell, claudePid: claude.pid, claudeStart: String(claude.start) };
    writeRecord(hub, record);
    return { status: 'opened', task, col: place.col, row: place.row, record, warnings };
  } catch (e) {
    return publishFailed(`startup error (claude child): ${e.message}`, { ...shell, ...readExit(hub, reserved) });
  }
}

// Leading claude arguments are for the layout probe: fully qualified paths, and only with node.exe as the executable.
const validClaudeArgs = (exe, args) => Array.isArray(args) && args.every((a) => canonPath(a) !== null)
  && (args.length === 0 || path.win32.basename(String(exe ?? 'claude')).toLowerCase() === 'node.exe');

/**
 * Admits one new pane. Returns `{ status, reason?, record?, warnings? }`:
 * `opened` (record is `ready`), `queued` (reason: `<n> records need close`, `task <id> already live`, `cap 4 reached`,
 * `live session on <cwd>`, `memory low`), `failed` (a `failed` record was published: `no ready file`, `claude did not start`,
 * `launch failed: ...`, `startup error (...)`) or `error` (`accounts: ...`, `memcheck failed...`, `lock busy`, `own identity unknown`,
 * `bad task id`, `bad item`, `bad working folder`). `opened` and `failed` carry `warnings`: one `trust not pre-accepted: <reason>`
 * line when the first-run dialogs of the pane's folder could not be pre-accepted in the worker profile (see preAcceptTrust).
 * A claude child counts as started only when it and its shell are still there `settleMs` after it was first seen and the pane wrote
 * no exit file. When the pane wrote that file, the record of `claude did not start`, `startup error (ready file)` or
 * `startup error (claude child)` also holds `exitCode` (null when unknown) and `cause` (the end of the pane's screen, may be empty);
 * `claude did not start` has no shell identity when the pane left before its shell was seen, and `startup error (ready file)` never has one.
 * The whole transaction, from the checks to the published record, runs under the hub's exclusive lock. The hub folder is
 * `hubDir`, else `deps.hubDir`, else `defaultHubDir()`; the cap, the working-folder check and the task-id check cover every
 * record in it, whatever its item. A working folder that equals, contains or lies inside a live one is refused.
 * `deps`: `accounts()` -> `{ ok, reason }` (required), `memcheck(gb)` -> exit code, `spawn({ file, args })`, `processInfo(pid)` ->
 * `{ name, start }` or null, `children(pid)` -> `[{ pid, name, start }]`, and optionally `names`, `self`, `now`, `sleep`, `nonce`,
 * `startsAfter(child, parent)`, `pollMs`, `readyTimeoutMs`, `claudeTimeoutMs`, `settleMs` (default 1.5 s), `lockTimeoutMs`, and the trust deps of
 * preAcceptTrust (`trustRoots`, `env`, `homeDir`, `configLockWaitMs`). Missing process, memcheck and spawn deps use the Windows ones.
 * `claudeExe` and `claudeArgs` are for the layout probe: a stub run by `node.exe` (`claudeArgs` are fully qualified paths placed before
 * the claude flags; any other executable with arguments is `bad claude args`). Outside the probe leave both out.
 * `fullTools` and `noConnectors` go to paneScript; every record says which mode its pane got, as `tools` (`reduced` or `full`)
 * and `connectors` (`on` or `off`).
 */
export async function openTransaction({ item, task, cwd, briefFile, configDir, window, claudeExe, claudeArgs, paneTag, fullTools, noConnectors, hubDir, deps: given = {} }) {
  if (typeof task !== 'string' || !TASK_ID.test(task)) return error(`bad task id ${JSON.stringify(task)}`);
  if (canonPath(item) === null) return error('bad item');
  if (canonPath(cwd) === null) return error('bad working folder');
  if (claudeArgs !== undefined && !validClaudeArgs(claudeExe, claudeArgs)) return error('bad claude args');
  const deps = withDefaults(given);
  const hub = hubDir ?? deps.hubDir ?? defaultHubDir();
  try {
    return await withLock(hub, deps, (locked) => admit(hub, { item, task, cwd, briefFile, configDir, window, claudeExe, claudeArgs, paneTag, fullTools, noConnectors }, locked));
  } catch (e) {
    return error(e.message);
  }
}
