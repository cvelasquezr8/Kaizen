// Which account the hub runs on. In a Claude desktop session `claude auth status` reports the CLI login of ~/.claude, not the account
// of the session, so that account has to be read from the session's environment. The environment alone proves nothing: a pane or a
// nested shell inherits it. Process ancestry is not inherited, so it tells who started the caller: the desktop app or a terminal.
// Any doubt is `unknown`, which authorizes nothing. The email and the account UUID leave only as SHA-256 hashes. Node built-ins only.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const EMAIL_VAR = 'CLAUDE_CODE_USER_EMAIL';
const UUID_VAR = 'CLAUDE_CODE_ACCOUNT_UUID';
// Any of these, or CLAUDE_CODE_ENTRYPOINT=claude-desktop, says the environment comes from a desktop session.
const DESKTOP_VARS = [EMAIL_VAR, UUID_VAR, 'CLAUDE_CODE_DESKTOP_APP_VERSION', 'CLAUDE_CODE_HOST_SESSION_ID'];
const DESKTOP_APP = /^[a-z]:\\Program Files\\WindowsApps\\Claude_\d+(?:\.\d+)*_[a-z0-9]+__pzs8sxrjxfjjc\\app\\Claude\.exe$/i;
const EMAIL = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)*$/; // no empty domain label
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH = /^[0-9a-f]{64}$/;
const LOOKUP_TIMEOUT_MS = 5_000;

const unknown = (detail) => ({ kind: 'unknown', detail });
const normal = (value) => value.trim().toLowerCase();
const hash = (value) => crypto.createHash('sha256').update(normal(value)).digest('hex');
const isClaude = (row) => row.name.toLowerCase() === 'claude.exe';
const isRow = (row) => Number.isInteger(row?.pid) && typeof row.name === 'string' && row.name !== '' && (row.path === null || typeof row.path === 'string') && typeof row.start === 'string' && /^\d+$/.test(row.start);

// One read of the process table, then the walk up from `pid`. It ends at a missing parent, at a parent created after its child
// (the PID of a dead parent was reused) and at a process already listed.
const walk = (pid) => [
  "$ErrorActionPreference = 'Stop'",
  '$left = @{}',
  'foreach ($p in Get-CimInstance Win32_Process) { $left[[int]$p.ProcessId] = $p }',
  `$p = $left[${pid}]`,
  '$rows = @(while ($p) {',
  '  [pscustomobject]@{ pid = [int]$p.ProcessId; name = $p.Name; path = $p.ExecutablePath; start = [string]$p.CreationDate.Ticks }',
  '  $left.Remove([int]$p.ProcessId)',
  '  $parent = $left[[int]$p.ParentProcessId]',
  '  if ($parent.CreationDate -gt $p.CreationDate) { break }',
  '  $p = $parent',
  '})',
  'ConvertTo-Json -InputObject $rows -Compress',
].join('\n');

/** The calling process and its ancestors, nearest first, as `{ pid, name, path, start }`. Windows only; throws when it cannot tell. */
export function lookup() {
  const failed = () => new Error('process lookup failed');
  const root = process.env.SystemRoot ?? '';
  if (!path.win32.isAbsolute(root) || !Number.isInteger(process.pid)) throw failed();
  const shell = path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const run = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', walk(process.pid)], { shell: false, windowsHide: true, timeout: LOOKUP_TIMEOUT_MS, encoding: 'utf8' });
  if (run.error || run.status !== 0) throw failed();
  return JSON.parse(run.stdout);
}

// Every value the environment holds for `name`: Windows names ignore case, so there can be more than one spelling.
function values(env, name, platform) {
  const fold = (key) => (platform === 'win32' ? key.toLowerCase() : key);
  return Object.keys(env).filter((key) => fold(key) === fold(name)).map((key) => env[key]).filter((value) => typeof value === 'string');
}

// The value of an identity variable, or null when it is missing, malformed or spelled twice with different values.
function identityValue(env, name, platform, form) {
  const [value, ...others] = new Set(values(env, name, platform));
  return value !== undefined && others.length === 0 && form.test(value.trim()) ? value : null;
}

// Who started the nearest claude.exe above the caller (the first row is the caller itself); for `desktop`, also that claude.exe's pid.
function startedBy(rows, doubted) {
  const at = rows.findIndex((row, i) => i > 0 && isClaude(row));
  if (at === -1) return { kind: doubted ? 'unknown' : 'terminal' };
  const claude = rows[at];
  // with no path it cannot be told apart from the desktop app
  if (!claude.path || DESKTOP_APP.test(claude.path)) return { kind: 'unknown' };
  const parent = rows[at + 1];
  if (!parent?.path) return { kind: 'unknown' };
  if (DESKTOP_APP.test(parent.path)) return { kind: 'desktop', claudePid: claude.pid };
  return { kind: isClaude(parent) ? 'unknown' : 'terminal' };
}

// CLAUDE_PID is set by the CLI for the shells it starts. A nested CLI that is not named claude.exe (node.exe) leaves its own pid
// there, so this keeps it from being taken for the desktop session above it.
function startedShell(env, platform, claudePid) {
  const [pid, ...others] = new Set(values(env, 'CLAUDE_PID', platform).map((value) => value.trim()));
  return others.length === 0 && /^\d+$/.test(pid ?? '') && Number(pid) === claudePid;
}

/**
 * `{ kind: 'terminal' }`, `{ kind: 'unknown', detail }` or `{ kind: 'desktop', emailHash, uuidHash }`. Never throws. `detail` is one of
 * `lookup failed`, `process ancestry`, `session variables` and `not Windows`.
 * Injected for tests: `env`, `platform` and `lookup` (see `lookup` above for the default).
 */
export function hubIdentity(deps = {}) {
  try {
    const { env = process.env, platform = process.platform, lookup: ancestry = lookup } = deps;
    const marked = DESKTOP_VARS.some((name) => values(env, name, platform).length > 0)
      || values(env, 'CLAUDE_CODE_ENTRYPOINT', platform).some((value) => normal(value) === 'claude-desktop');
    if (platform !== 'win32') return marked ? unknown('not Windows') : { kind: 'terminal' };
    const claimed = values(env, 'CLAUDE_PID', platform).length > 0;
    if (!marked && !claimed && values(env, 'CLAUDECODE', platform).length === 0) return { kind: 'terminal' };
    const rows = ancestry();
    if (!Array.isArray(rows) || rows.length === 0 || !rows.every(isRow)) return unknown('lookup failed');
    // a CLAUDE_PID that names none of the ancestors says the chain was cut before the CLI that set it
    const cut = claimed && !rows.slice(1).some((row) => startedShell(env, platform, row.pid));
    const { kind, claudePid } = startedBy(rows, marked || cut);
    if (kind === 'terminal') return { kind };
    if (kind !== 'desktop' || !startedShell(env, platform, claudePid)) return unknown('process ancestry');
    const email = identityValue(env, EMAIL_VAR, platform, EMAIL);
    const uuid = identityValue(env, UUID_VAR, platform, UUID);
    return email === null || uuid === null ? unknown('session variables') : { kind, emailHash: hash(email), uuidHash: hash(uuid) };
  } catch {
    return unknown('lookup failed');
  }
}

/**
 * For a `desktop` hub: null when `<workerDir>/.claude.json` proves the worker is a different account, else `same identity` or
 * `identity missing`. `workerEmail` is the one the worker login reports; the file has to name the same one. `readText` is injected for tests.
 */
export function sameAccountReason({ hub, workerEmail, workerDir, readText = (file) => fs.readFileSync(file, 'utf8') } = {}) {
  const missing = 'identity missing';
  try {
    const hashed = (value) => typeof value === 'string' && HASH.test(value);
    if (hub?.kind !== 'desktop' || !hashed(hub.emailHash) || !hashed(hub.uuidHash)) return missing;
    if (typeof workerEmail !== 'string' || !EMAIL.test(workerEmail.trim())) return missing;
    if (typeof workerDir !== 'string' || workerDir.trim() === '') return missing;
    const { accountUuid, emailAddress } = JSON.parse(readText(path.join(workerDir, '.claude.json')))?.oauthAccount ?? {};
    if (typeof accountUuid !== 'string' || !UUID.test(accountUuid.trim())) return missing;
    if (typeof emailAddress !== 'string' || normal(emailAddress) !== normal(workerEmail)) return missing;
    return hash(workerEmail) === hub.emailHash || hash(accountUuid) === hub.uuidHash ? 'same identity' : null;
  } catch {
    return missing;
  }
}
