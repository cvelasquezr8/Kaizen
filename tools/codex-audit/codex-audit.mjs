#!/usr/bin/env node
// Runs `codex exec <args>` on the Codex account that still has room. Before each call it reads the newest usage snapshot
// of each account from codex's own rollout files and starts on the second account when the default one is at the safe
// point (5% or less left in the 5-hour or the weekly window, or a recent "limit reached" snapshot); it goes back to the
// default once that window has reset, or an hour after the limit-reached snapshot.
// A quota error on the first account still retries once on the other one. When Codex is missing or cannot start here (a
// Windows install reached from WSL), both accounts are at the safe point, the second account is not logged in or no
// account has quota left, prints a FALLBACK line and exits 3 so the orchestrator runs the second audit with the critic agent
// (a fresh-context, blind Claude auditor, agents/critic.md).
//
// Usage: node codex-audit.mjs <codex exec args...>
// Env:   KAIZEN_CODEX_BIN          codex binary (default: `codex` on PATH). A .js/.mjs path runs with the current node.
//        KAIZEN_CODEX_SECOND_HOME  path to a second CODEX_HOME with its own login (optional).
//        KAIZEN_SECOND_AUDITOR     codex (default; unset or empty also mean codex) or critic. critic skips Codex: the
//                                  FALLBACK line says `owner-choice` and the exit is 3. Any other value exits 2.
//        CODEX_HOME                the default account's home when set, else <home>/.codex.
//        On Windows it also adds `-c windows.sandbox="unelevated"` and `-c approval_policy="never"` (unless the caller sets
//        them) and drops WindowsApps folders from the child's PATH, so codex never raises a UAC prompt.
// Exit:  0 success, 3 fallback (see the FALLBACK line), 2 usage or a .cmd shim that cannot be run without cmd.exe,
//        any other value is codex's own exit code.
// Stdin: read once when it is not a TTY and replayed to each attempt, so a retry sees the same prompt.
// Status lines go to stderr, prefixed `codex-audit:`; codex's stdout and stderr pass through on their own streams.
// After each codex run, `codex-audit: tokens=<n>` is printed when codex's own stderr holds a `tokens used` pair. A success
// ends with `codex-audit: account=<default|second> why=<reason>`.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The clone keeps the agent two levels up (<repo>/agents); the installer puts this wrapper at <home>/kaizen/tools/codex-audit
// and the agents at <home>/agents, three levels up. Without this the installed copy printed a path that does not exist.
// When neither exists the clone path is kept, so the printed line never changes shape.
const CLONE_PROMPT = fileURLToPath(new URL('../../agents/critic.md', import.meta.url));
const INSTALLED_PROMPT = fileURLToPath(new URL('../../../agents/critic.md', import.meta.url));
export const PROMPT_PATH = [CLONE_PROMPT, INSTALLED_PROMPT].find((p) => fs.existsSync(p)) ?? CLONE_PROMPT;
export const FALLBACK_EXIT = 3;
// A window with this much used (5% or less left) is the safe point to leave an account: the next call could hit the limit.
export const SAFE_POINT_USED_PERCENT = 95;
// Caps on the usage scan. A sessions tree holds thousands of large rollout files, so it is never walked whole: only the
// newest day folders, a bounded number of directory reads and the newest rollouts are looked at.
export const MAX_ROLLOUT_FILES = 10;
export const MAX_DAY_FOLDERS = 2;
export const MAX_DIR_READS = 12;
// An account that reported a reached limit (no window figures, e.g. out of credits) counts as at the safe point this long
// after that snapshot; then the default is tried again, and a failed try writes a new snapshot that restarts the wait.
export const REACHED_RETRY_MINUTES = 60;
// Phrases codex prints when an account has no quota left.
export const QUOTA = /usage limit|usage_limit_reached|credits_depleted|quota exceeded|insufficient_quota|workspace credit|out of credits|spend cap|spend limit|usage is exhausted/i;
// Only codex's own errors count: it echoes the prompt and the files it reads, which can contain quota words. That is an
// `ERROR:` text line or a JSON event line (`codex exec --json`) whose type is error.
const ERROR_LINE = /^(\[[^\]]*\] *)?ERROR:/i;
const ANSI = /\x1b\[[0-9;]*m/g;

function isQuotaEvent(line) {
  if (!line.startsWith('{')) return false;
  try { const e = JSON.parse(line); return e?.type === 'error' && typeof e.message === 'string' && QUOTA.test(e.message); } catch { return false; }
}

export function isOutOfQuota(output) {
  return output.replace(ANSI, '').split(/\r?\n/).some((l) => (ERROR_LINE.test(l) && QUOTA.test(l)) || isQuotaEvent(l.trim()));
}

const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
// Windows only runs these; an extensionless file there (npm also writes one for sh) is never a candidate.
const WIN_RUNNABLE = /\.(exe|cmd|bat|com|m?js)$/i;

// Resolves the codex binary to an existing file, or null. A bare name is looked up on PATH; on Windows only PATHEXT
// entries (or a name that already has a runnable extension) match, in PATHEXT order, never an extensionless file.
export function resolveBin(bin, env = process.env) {
  const names = process.platform === 'win32'
    ? [...(WIN_RUNNABLE.test(bin) ? [bin] : []), ...(env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean).map((e) => bin + e)]
    : [bin];
  const dirs = /[\\/]/.test(bin) ? [''] : (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean);
  for (const d of dirs) for (const n of names) { const p = d ? path.join(d, n) : n; if (isFile(p)) return p; }
  return null;
}

// cmd.exe would re-parse every argument (%VAR%, quotes, a trailing backslash), so a .cmd/.bat shim is never run through
// it. The npm shim launches `"%dp0%\<script>.js" %*`: read that script out of the shim and run it with node instead.
function shimScript(shim) {
  const m = [...fs.readFileSync(shim, 'utf8').matchAll(/"%~?dp0%?[\\/]([^"\r\n]+\.[cm]?js)"/gi)].at(-1);
  const script = m && path.join(path.dirname(shim), m[1]);
  if (!script || !isFile(script)) throw new Error(`cannot determine how to run ${shim}: no node script found in the shim (set KAIZEN_CODEX_BIN to the codex .exe or .js)`);
  return script;
}

// A PATH entry may be padded, quoted or end in a separator; only the folder name decides.
const isWindowsApps = (e) => /[\\/]windowsapps$/i.test(e.trim().replace(/^"(.*)"$/, '$1').trim().replace(/[\\/]+$/, ''));
const unquote = (s) => s.trim().replace(/^(["'])(.*)\1$/, '$2').trim();
// The `key=value` text that argument i carries as a config override, or null.
function configValue(args, i) {
  const a = args[i];
  if (args[i - 1] === '-c' || args[i - 1] === '--config') return a;
  if (a.startsWith('--config=')) return a.slice(9);
  if (/^-c./.test(a)) return a.slice(2);
  return null;
}

// True when the caller's own arguments set `key` (a dotted key also counts through its parent table: windows={sandbox=...}).
// Arguments after `--` are the prompt, not options.
function setsConfig(args, key) {
  const [parent, child] = key.split('.');
  const own = args.slice(0, args.includes('--') ? args.indexOf('--') : args.length);
  return own.some((a, i) => {
    const kv = configValue(own, i);
    if (kv === null) return false;
    const eq = kv.indexOf('=');
    const k = unquote(eq < 0 ? kv : kv.slice(0, eq));
    return k === key || (child !== undefined && k === parent && eq >= 0 && kv.slice(eq + 1).includes(child));
  });
}

// Why: the elevated sandbox in config.toml raises a UAC prompt, and the unelevated one fails when PATH holds the
// WindowsApps alias folder (pwsh there cannot be started). The caller's args and env are never mutated.
export function windowsDefaults(args, env, platform = process.platform) {
  if (platform !== 'win32') return { args, env };
  const flags = [['windows.sandbox', 'windows.sandbox="unelevated"'], ['approval_policy', 'approval_policy="never"']]
    .filter(([key]) => !setsConfig(args, key)).flatMap(([, kv]) => ['-c', kv]);
  const clean = { ...env };
  for (const k of Object.keys(clean)) {
    if (/^path$/i.test(k) && typeof clean[k] === 'string') clean[k] = clean[k].split(';').filter((e) => !isWindowsApps(e)).join(';');
  }
  return { args: [...flags, ...args], env: clean };
}

export function commandFor(bin, args) {
  if (/\.m?js$/i.test(bin)) return { file: process.execPath, args: [bin, ...args] };
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin)) return { file: process.execPath, args: [shimScript(bin), ...args] };
  return { file: bin, args };
}

async function readStdin() {
  if (process.stdin.isTTY) return null;
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks);
}

// The count from the last `tokens used` pair in codex's own stderr (digits only), or null. Stdout is never read: it carries
// the echoed final message, which can quote such a pair.
export function tokensUsed(stderr) {
  const m = [...stderr.replace(ANSI, '').matchAll(/^tokens used[ \t]*\r?\n(\d[\d,]*)/gm)].at(-1);
  return m ? m[1].replaceAll(',', '') : null;
}

// Runs the command once, streaming its output to ours. Resolves { code, output, stderr } or { missing: true }.
function runCodex(cmd, env, input) {
  return new Promise((resolve) => {
    const child = spawn(cmd.file, cmd.args, { stdio: [input ? 'pipe' : 'inherit', 'pipe', 'pipe'], env });
    if (input) { child.stdin.on('error', () => {}); child.stdin.end(input); }
    let output = '';
    let stderr = '';
    for (const [stream, sink] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
      stream.on('data', (d) => { output += d; if (stream === child.stderr) stderr += d; sink.write(d); });
    }
    child.on('error', (e) => resolve(e.code === 'ENOENT' ? { missing: true } : { code: 1, output: String(e), stderr: '' }));
    child.on('close', (code) => resolve({ code: code ?? 1, output, stderr }));
  });
}

// True when the window is at the safe point and its reset is still ahead. After the reset the old figure is stale, so the
// account counts as usable again.
export function windowAtSafePoint(window, nowMs) {
  return window !== null && typeof window === 'object' && typeof window.used_percent === 'number'
    && window.used_percent >= SAFE_POINT_USED_PERCENT && typeof window.resets_at === 'number'
    && Number.isFinite(new Date(window.resets_at * 1000).getTime()) && window.resets_at * 1000 > nowMs;
}

// Only numbers are copied out of a snapshot, so no other JSON value (an object with its own toString, say) reaches a label.
const numberOrNull = (v) => (typeof v === 'number' ? v : null);

// The newest usage snapshot in the rollout files of a Codex home: { windows, reached, time, file } or null. A snapshot
// counts when it has a numeric window or a non-empty rate_limit_reached_type: an account out of credits writes only the
// latter, with both windows null. `reached` is that type or null and `time` the snapshot time in ms. Reads sessions/<YYYY>/<MM>/<DD>
// only (see the caps above), follows no link (Dirent type; a link as the sessions folder itself means no data) and never
// throws. A file or folder that cannot be read, and a line or window that does not parse, is skipped: inside one window
// usage only grows and an expired window is not at the safe point, so an older snapshot can only under-state the safe
// point, never cause a wrong switch. No snapshot at all is no data, and no data is not the safe point.
export function readUsage(home) {
  try {
    const root = path.join(path.resolve(home), 'sessions');
    let reads = 0;
    const list = (dir) => {
      if (reads >= MAX_DIR_READS) return [];
      reads++;
      try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
    };
    const newestFirst = (dir) => list(dir).filter((e) => e.isDirectory() && /^\d+$/.test(e.name)).map((e) => e.name).sort((a, b) => b - a);
    const files = [];
    let days = 0;
    const walk = (dir, depth) => {
      for (const name of newestFirst(dir)) {
        if (days >= MAX_DAY_FOLDERS) return;
        const sub = path.join(dir, name);
        if (depth < 2) { walk(sub, depth + 1); continue; }
        days++;
        for (const e of list(sub)) {
          if (!e.isFile() || !/^rollout-.*\.jsonl$/.test(e.name)) continue;
          const file = path.join(sub, e.name);
          try { files.push({ file, name: e.name, mtime: fs.statSync(file).mtimeMs }); } catch { /* vanished: skip */ }
        }
      }
    };
    if (!fs.lstatSync(root).isDirectory()) return null;
    walk(root, 0);
    files.sort((a, b) => b.mtime - a.mtime || (a.name < b.name ? 1 : -1));
    let best = null;
    for (const { file, mtime } of files.slice(0, MAX_ROLLOUT_FILES)) {
      let lines;
      try { lines = fs.readFileSync(file, 'utf8').split('\n'); } catch { continue; }
      // Last line first, so the latest of equal times wins. The line's own time decides, not the file's: a long session
      // keeps writing into a file named after its start.
      for (const line of lines.reverse()) {
        if (!line.includes('"rate_limits"')) continue;
        let o;
        try { o = JSON.parse(line); } catch { continue; }
        const rl = o?.payload?.rate_limits;
        const windows = [rl?.primary, rl?.secondary].filter((w) => w && typeof w === 'object' && typeof w.used_percent === 'number')
          .map((w) => ({ used_percent: w.used_percent, window_minutes: numberOrNull(w.window_minutes), resets_at: numberOrNull(w.resets_at) }));
        // The type is printed in a status line, so only a plain token is kept; any other value still counts, as `unknown`.
        const type = rl?.rate_limit_reached_type;
        const reached = typeof type !== 'string' || type === '' ? null : /^[A-Za-z0-9_.-]{1,64}$/.test(type) ? type : 'unknown';
        if (windows.length === 0 && reached === null) continue;
        const t = Date.parse(o.timestamp);
        // A stamp ahead of the clock (skew) would win the newest pick, and a reached one has no reset time to bound it.
        if (t > Date.now() + 5 * 60000) continue;
        const time = Number.isNaN(t) ? mtime : t;
        if (!best || time > best.time) best = { time, windows, reached, file };
      }
    }
    return best && { windows: best.windows, reached: best.reached, time: best.time, file: best.file };
  } catch {
    return null;
  }
}

const sameFolder = (a, b) => {
  const [x, y] = [path.resolve(a), path.resolve(b)];
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
};

// Where each account lives. Only the existence of the second account's auth.json is checked, never its content.
export function accountHomes(env = process.env) {
  const defaultHome = env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const secondHome = env.KAIZEN_CODEX_SECOND_HOME || null;
  const sameHome = secondHome !== null && sameFolder(defaultHome, secondHome);
  return { defaultHome, secondHome, sameHome, secondUsable: secondHome !== null && !sameHome && isFile(path.join(secondHome, 'auth.json')) };
}

const windowLabel = (w) => (w.window_minutes === 300 ? '5h' : w.window_minutes === 10080 ? 'weekly' : typeof w.window_minutes === 'number' ? `${w.window_minutes}m` : 'unknown');
// Why the usage is at the safe point, as { tag, detail }, or null. The first window at the safe point decides; else a
// reached limit whose snapshot is younger than REACHED_RETRY_MINUTES (its retry time must be a valid date, like a reset).
function safePoint(usage, nowMs) {
  const w = usage?.windows.find((x) => windowAtSafePoint(x, nowMs));
  if (w) {
    const label = windowLabel(w);
    return { tag: `${label}=${w.used_percent}%`, detail: `${label} ${w.used_percent}% used, resets ${new Date(w.resets_at * 1000).toISOString()}` };
  }
  const until = usage?.reached ? usage.time + REACHED_RETRY_MINUTES * 60000 : NaN;
  if (!(until > nowMs) || !Number.isFinite(new Date(until).getTime())) return null;
  return { tag: `reached=${usage.reached}`, detail: `${usage.reached} at ${new Date(usage.time).toISOString()}, default retried after ${new Date(until).toISOString()}` };
}

// Which account the first call runs on, and why. The first matching row wins:
//   same home for both       -> the second, alone              same-home
//   default below the point  -> the default                    default-ok
//   default has no data      -> the default                    default-no-data
//   default at the point, no usable second -> the default      default-safe-point-no-second:<window>=<pct>%
//   default at the point, second below or no data -> second    default-safe-point:<window>=<pct>%
// A reached limit reads <window>=<pct>% as reached=<type> in these values.
//   both at the point        -> fallback                       safe-point-both
export function planStart({ defaultUsage, secondUsage, secondUsable, sameHome }, nowMs) {
  if (sameHome) return { start: 'second', why: 'same-home' };
  if (!defaultUsage) return { start: 'default', why: 'default-no-data' };
  const d = safePoint(defaultUsage, nowMs);
  if (!d) return { start: 'default', why: 'default-ok' };
  if (!secondUsable) return { start: 'default', why: `default-safe-point-no-second:${d.tag}` };
  const s = safePoint(secondUsage, nowMs);
  if (s) return { fallback: 'safe-point-both', note: `codex-audit: both accounts at the safe point (default ${d.tag}, second ${s.tag})` };
  return {
    start: 'second', why: `default-safe-point:${d.tag}`,
    note: `codex-audit: default account at the safe point (${d.detail}), starting on the second account`,
  };
}

// True when `bin` is a codex that cannot start on this platform: on Linux, one found on PATH under a Windows-drive mount
// (/mnt/<letter>/..., WSL interop) is the Windows npm install, which fails on its missing Linux optional dependency. Decided by
// the resolved path only, never by codex's output. An explicit KAIZEN_CODEX_BIN is honored as given.
// shortcut: a WSL automount root other than /mnt is not detected; upgrade if wsl.conf changes it.
export function unrunnableHere(bin, env, platform = process.platform) {
  return platform === 'linux' && !env.KAIZEN_CODEX_BIN && /^\/mnt\/[A-Za-z]\//.test(bin);
}

function fallback(reason) {
  console.error(`codex-audit: FALLBACK critic ${reason}`);
  console.error(`codex-audit: auditor prompt: ${PROMPT_PATH}`);
  return FALLBACK_EXIT;
}

export async function main(args, env = process.env, platform = process.platform) {
  if (args.length === 0) { console.error('usage: node codex-audit.mjs <codex exec args...>'); return 2; }
  // The owner's choice is decided before anything else is touched: no binary lookup, no usage read, no stdin, no codex call.
  const auditor = env.KAIZEN_SECOND_AUDITOR ?? '';
  if (auditor === 'critic') return fallback('owner-choice');
  if (auditor !== '' && auditor !== 'codex') { console.error(`codex-audit: KAIZEN_SECOND_AUDITOR must be codex or critic, got ${auditor}`); return 2; }
  const bin = resolveBin(env.KAIZEN_CODEX_BIN || 'codex', env);
  if (!bin) return fallback('codex-missing');
  if (unrunnableHere(bin, env, platform)) return fallback('codex-not-runnable');
  let cmd;
  const child = windowsDefaults(args, env);
  try { cmd = commandFor(bin, ['exec', ...child.args]); } catch (e) { console.error(`codex-audit: ${e.message}`); return 2; }
  let homes = { secondHome: null, sameHome: false, secondUsable: false };
  let plan = { start: 'default', why: 'default-no-data' };
  // The usage check only decides where to start. An unexpected error in it counts as no data and never stops the audit.
  try {
    homes = accountHomes(env);
    const now = Date.now();
    const defaultUsage = homes.sameHome ? null : readUsage(homes.defaultHome);
    // The second account only matters once the default is at the safe point, so it is read only then.
    const secondUsage = homes.secondUsable && safePoint(defaultUsage, now) ? readUsage(homes.secondHome) : null;
    plan = planStart({ defaultUsage, secondUsage, secondUsable: homes.secondUsable, sameHome: homes.sameHome }, now);
  } catch { /* keep the default plan */ }
  const { secondHome, sameHome, secondUsable } = homes;
  if (plan.note) console.error(plan.note);
  if (plan.fallback) return fallback('safe-point-both');
  const input = await readStdin();

  const dflt = { name: 'default', env: child.env };
  const second = { name: 'second', env: sameHome ? child.env : { ...child.env, CODEX_HOME: secondHome } };
  // Started on the second: the default is the retry, it has up to 5% left and needs no login check. Started on the
  // default: the second is the retry only when it is logged in.
  const accounts = plan.start === 'second' ? (sameHome ? [second] : [second, dflt]) : secondUsable ? [dflt, second] : [dflt];
  for (const [i, account] of accounts.entries()) {
    const r = await runCodex(cmd, account.env, input);
    if (r.missing) return fallback('codex-missing');
    const tokens = tokensUsed(r.stderr);
    if (tokens !== null) console.error(`codex-audit: tokens=${tokens}`);
    if (r.code === 0) { console.error(`codex-audit: account=${account.name} why=${i === 0 ? plan.why : 'retry-after-quota'}`); return 0; }
    if (!isOutOfQuota(r.output)) return r.code;
    if (i < accounts.length - 1) console.error(`codex-audit: ${account.name} account out of quota, retrying with the ${accounts[i + 1].name} account`);
  }
  if (secondHome && !secondUsable && !sameHome) return fallback('second-not-logged-in');
  return fallback('quota-exhausted');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
