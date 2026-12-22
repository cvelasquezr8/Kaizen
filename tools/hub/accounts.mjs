// Accounts check of the worker launcher: the hub and the worker must be two different identities, each in its own config dir.
// From a terminal it runs `claude auth status` twice (the main profile as the launcher sees it, then with CLAUDE_CONFIG_DIR set to
// the worker dir) and compares SHA-256 hashes of the two `email` values and the reported `configDirectory` values. In a desktop
// session the main profile's login is not the hub's account, so hub-identity.mjs supplies it and only the worker is run. It answers
// with fixed words only: an email, an organization, a token or a hash never leaves this module. Nothing is cached: every call asks claude again. Node built-ins only.
// A run that did not exit 0 never authorizes anything, and nothing claude prints (stdout or stderr) is passed on: failures carry one fixed word.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { hubIdentity, sameAccountReason } from './hub-identity.mjs';

const FAIL = {
  hubUnknown: 'hub account unknown',
  workerOut: 'worker logged out',
  mainOut: 'main logged out',
  identity: 'identity missing',
  sameIdentity: 'same identity',
  sameDir: 'same config dir',
  wrongDir: 'wrong config dir',
  bad: 'bad output',
};
const ENV_NAME = /^claude_config_dir$/i; // Windows environment names ignore case
const OK_LINE = 'ACCOUNTS OK worker=loggedIn main=loggedIn distinct=yes';
// The fixed waits of an open make 59.5 s: the 5 s hub lookup, two runs at 10 s, the 3 s worker config lock wait, two 15 s startup
// phases and the 1.5 s settle window, under the 75 s lock wait of records.mjs. The process queries and the memory check of
// records.mjs come on top of them.
const RUN_TIMEOUT_MS = 10_000;
const FIXED_REASON = /^(?:hub account unknown(?: \((?:lookup failed|process ancestry|session variables|not Windows)\))?|worker logged out|main logged out|identity missing|same identity|same config dir|wrong config dir|bad output(?: \((?:worker|main): (?:not found|timed out|failed|not JSON|field missing)\))?)$/;

/** The reason itself when it is one of the fixed words above, else `bad output`: callers print only what passes through here. */
export const fixedReason = (reason) => (typeof reason === 'string' && FIXED_REASON.test(reason) ? reason : 'bad output');

const fail = (reason) => ({ ok: false, reason, line: `ACCOUNTS FAIL ${reason}` });
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
// Case folding, `\` = `/`, no trailing separator.
const canon = (dir) => dir.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

const WIN = process.platform === 'win32';
// A full path only: relative entries (`.`, empty, `..`, `bin`, `C:bin`, `\bin`) depend on a working folder and are never searched.
const ABSOLUTE_PATH = WIN ? /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/])/i : /^\//;
const PATHEXT_DEFAULT = '.COM;.EXE;.BAT;.CMD';
// A .cmd or .bat file cannot be started without a shell.
const SHELL_ONLY = /\.(?:cmd|bat)$/i;

// Windows environment names ignore case.
const envValue = (env, name) => {
  const key = Object.keys(env).find((k) => (WIN ? k.toLowerCase() === name.toLowerCase() : k === name));
  return key === undefined ? undefined : env[key];
};

function isRunnable(file) {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (!WIN) fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// The absolute path of the executable to run, or null. A bare name is looked up over the absolute PATH entries only, in order
// (Windows: PATHEXT order, a .cmd or .bat hit skipped, so an npm-only install is not found; POSIX: the executable bit); a full path is
// used as given; any other name with a separator is refused.
function resolveExecutable(name, env) {
  if (typeof name !== 'string' || name === '') return null;
  if (/[\\/]/.test(name)) return ABSOLUTE_PATH.test(name) ? name : null;
  const exts = WIN ? String(envValue(env, 'PATHEXT') || PATHEXT_DEFAULT).split(';').filter(Boolean) : [''];
  const names = WIN && exts.some((e) => e.toLowerCase() === path.extname(name).toLowerCase()) ? [name, ...exts.map((e) => name + e)] : exts.map((e) => name + e);
  for (let entry of String(envValue(env, 'PATH') ?? '').split(path.delimiter)) {
    if (WIN) entry = entry.replace(/^"(.*)"$/, '$1');
    if (!ABSOLUTE_PATH.test(entry)) continue;
    for (const candidate of names) {
      if (WIN && SHELL_ONLY.test(candidate)) continue;
      const full = path.join(entry, candidate);
      if (isRunnable(full)) return full;
    }
  }
  return null;
}

// Kills the child and everything it started: Windows asks taskkill for the tree, POSIX kills the process group the child leads.
function killTree(child) {
  try {
    if (WIN) { const root = process.env.SystemRoot || process.env.windir; if (root) spawnSync(path.join(root, 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore', timeout: 5000 }); }
    else process.kill(-child.pid, 'SIGKILL');
  } catch { /* the group is already gone */ }
  try { child.kill('SIGKILL'); } catch { /* already gone */ }
}

// Real run of the claude CLI: a fixed command line with no user text, no shell, the user's home as working folder, the executable
// resolved here over absolute PATH entries (so no relative entry or planted file in a working folder is ever run) and, on a timeout,
// the whole process tree of the run killed, not only the direct child.
function runClaude(file, args, opts) {
  const env = { ...opts.env, NoDefaultCurrentDirectoryInExePath: '1' };
  const exe = resolveExecutable(file, opts.env);
  if (exe === null) return Promise.reject(Object.assign(new Error('claude not found'), { code: 'ENOENT' }));
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { shell: false, cwd: opts.cwd, env, detached: !WIN, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let stdout = '';
    let settled = false;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      killTree(child);
      // A process the kill cannot reach (its parent already gone) may still hold the pipe: let go of it, or this process cannot exit.
      child.stdout.destroy();
      child.unref();
      settle(reject, Object.assign(new Error('claude timed out'), { code: 'ETIMEDOUT' }));
    }, opts.timeoutMs ?? RUN_TIMEOUT_MS);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.on('error', (e) => settle(reject, e));
    child.on('close', (code) => settle(resolve, { code, stdout }));
  });
}

// One `claude auth status` run: `{ info }` (the parsed object) or `{ detail }`, one fixed word for what went wrong.
async function status(deps, env, home) {
  let out;
  try {
    out = await (deps.run ?? runClaude)(deps.claudeExe ?? 'claude', [...(deps.claudeArgs ?? []), 'auth', 'status'], { env, cwd: home, timeoutMs: deps.accountsTimeoutMs ?? RUN_TIMEOUT_MS });
  } catch (e) {
    return { detail: e?.code === 'ENOENT' ? 'not found' : e?.code === 'ETIMEDOUT' ? 'timed out' : 'failed' };
  }
  let parsed;
  try { parsed = JSON.parse(String(out?.stdout ?? '')); } catch { return { detail: out?.code === 0 ? 'not JSON' : 'failed' }; }
  const object = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
  // A run that exits non-zero authorizes nothing; only a plain logged-out answer is still read as logged out.
  if (out?.code !== 0 && !(object && parsed.loggedIn === false)) return { detail: 'failed' };
  if (!object || typeof parsed.loggedIn !== 'boolean') return { detail: 'field missing' };
  return { info: parsed };
}

const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '';

/**
 * `accounts({ workerDir, deps })` -> `{ ok: true, line }` or `{ ok: false, reason, line }` with `line` the one line to print:
 * `ACCOUNTS OK worker=loggedIn main=loggedIn distinct=yes` or `ACCOUNTS FAIL <reason>`, the reason one of
 * `hub account unknown (<lookup failed|process ancestry|session variables|not Windows>)` (who the hub runs as cannot be told; claude is
 * not run), `worker logged out`,
 * `main logged out`, `identity missing`, `same identity`, `same config dir`, `wrong config dir` (a profile reports another
 * `configDirectory` than the one asked for) or `bad output (<worker|main>: <not found|timed out|failed|not JSON|field missing>)`: the run
 * could not start, ran past the timeout, exited non-zero without a plain logged-out answer, did not print JSON, or lacked a field.
 * `deps`: `run(file, args, { env, cwd, timeoutMs })` -> `{ code, stdout }` (default: the real claude, 10 s per run), `claudeExe` (default
 * `claude`) and `claudeArgs` (put before `auth status`; tests run a fake script under node), `accountsTimeoutMs`, `env` (default
 * `process.env`) and `homeDir`, plus `platform` and `lookup` for hubIdentity. The expected main dir is the launcher's own
 * CLAUDE_CONFIG_DIR, else `<home>/.claude`. In a desktop session the main profile is not run: the worker must be another account than
 * the session's (sameAccountReason), and its `configDirectory` must be the worker dir, not the main dir.
 */
export async function accounts(args = {}) {
  const { hashes, ...answer } = await inspect(args);
  return answer;
}

/**
 * `identityHashes({ workerDir, deps })` -> `{ worker, main }` (the two SHA-256 hex hashes of the lowercased, trimmed emails) when the whole
 * accounts check passes, else null. It exists for the probe verifier, which compares a hash a pane wrote with these two; no email is returned.
 * In a desktop session `main` is the hash of the session's email, not of the main profile's login.
 */
export async function identityHashes(args = {}) {
  const answer = await inspect(args);
  return answer.ok ? answer.hashes : null;
}

async function inspect({ workerDir, deps = {} } = {}) {
  if (typeof workerDir !== 'string' || workerDir.trim() === '') return fail(FAIL.bad);
  const env = deps.env ?? process.env;
  const home = deps.homeDir ?? os.homedir();
  const hub = hubIdentity({ env, platform: deps.platform, lookup: deps.lookup });
  if (hub.kind === 'unknown') return fail(`${FAIL.hubUnknown} (${hub.detail})`);

  const inheritedKey = Object.keys(env).find((k) => ENV_NAME.test(k) && typeof env[k] === 'string' && env[k] !== '');
  const mainDir = inheritedKey ? env[inheritedKey] : `${home}/.claude`;
  const workerEnv = Object.fromEntries(Object.entries(env).filter(([k]) => !ENV_NAME.test(k)));
  workerEnv.CLAUDE_CONFIG_DIR = workerDir;

  if (hub.kind === 'desktop') {
    const run = await status(deps, workerEnv, home);
    if (run.detail) return fail(`${FAIL.bad} (worker: ${run.detail})`);
    const { info } = run;
    if (info.loggedIn !== true) return fail(FAIL.workerOut);
    if (!nonEmpty(info.email)) return fail(FAIL.identity);
    const refused = sameAccountReason({ hub, workerEmail: info.email, workerDir });
    if (refused) return fail(refused);
    if (!nonEmpty(info.configDirectory)) return fail(`${FAIL.bad} (worker: field missing)`);
    if (canon(info.configDirectory) === canon(mainDir)) return fail(FAIL.sameDir);
    if (canon(info.configDirectory) !== canon(workerDir)) return fail(FAIL.wrongDir);
    return { ok: true, line: OK_LINE, hashes: { worker: sha(info.email.trim().toLowerCase()), main: hub.emailHash } };
  }

  const mainRun = await status(deps, env, home);
  if (mainRun.detail) return fail(`${FAIL.bad} (main: ${mainRun.detail})`);
  const workerRun = await status(deps, workerEnv, home);
  if (workerRun.detail) return fail(`${FAIL.bad} (worker: ${workerRun.detail})`);
  const { info: main } = mainRun;
  const { info: worker } = workerRun;
  if (worker.loggedIn !== true) return fail(FAIL.workerOut);
  if (main.loggedIn !== true) return fail(FAIL.mainOut);
  if (!nonEmpty(main.email) || !nonEmpty(worker.email)) return fail(FAIL.identity);
  const same = (e) => e.trim().toLowerCase();
  if (sha(same(main.email)) === sha(same(worker.email))) return fail(FAIL.sameIdentity);
  if (!nonEmpty(main.configDirectory)) return fail(`${FAIL.bad} (main: field missing)`);
  if (!nonEmpty(worker.configDirectory)) return fail(`${FAIL.bad} (worker: field missing)`);
  if (canon(main.configDirectory) === canon(worker.configDirectory)) return fail(FAIL.sameDir);
  if (canon(worker.configDirectory) !== canon(workerDir) || canon(main.configDirectory) !== canon(mainDir)) return fail(FAIL.wrongDir);
  return { ok: true, line: OK_LINE, hashes: { worker: sha(same(worker.email)), main: sha(same(main.email)) } };
}
