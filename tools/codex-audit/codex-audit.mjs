#!/usr/bin/env node
// Runs `codex exec <args>` on the default Codex account. Only when it fails on a quota error and a second account is
// configured and logged in, retries once on that account. When Codex is missing, the second account is not logged in or
// no account has quota left, prints a FALLBACK line and exits 3 so the orchestrator runs the second audit with a
// fresh-context Claude validator.
//
// Usage: node codex-audit.mjs <codex exec args...>
// Env:   KAIZEN_CODEX_BIN          codex binary (default: `codex` on PATH). A .js/.mjs path runs with the current node.
//        KAIZEN_CODEX_SECOND_HOME  path to a second CODEX_HOME with its own login (optional).
//        On Windows it also adds `-c windows.sandbox="unelevated"` and `-c approval_policy="never"` (unless the caller sets
//        them) and drops WindowsApps folders from the child's PATH, so codex never raises a UAC prompt.
// Exit:  0 success, 3 fallback (see the FALLBACK line), 2 usage or a .cmd shim that cannot be run without cmd.exe,
//        any other value is codex's own exit code.
// Stdin: read once when it is not a TTY and replayed to each attempt, so a retry sees the same prompt.
// Status lines go to stderr, prefixed `codex-audit:`; codex's stdout and stderr pass through on their own streams.
// After each codex run, `codex-audit: tokens=<n>` is printed when codex's own stderr holds a `tokens used` pair.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROMPT_PATH = fileURLToPath(new URL('./auditor-prompt.md', import.meta.url));
export const FALLBACK_EXIT = 3;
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

function commandFor(bin, args) {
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

function fallback(reason) {
  console.error(`codex-audit: FALLBACK claude-validator ${reason}`);
  console.error(`codex-audit: auditor prompt: ${PROMPT_PATH}`);
  return FALLBACK_EXIT;
}

export async function main(args, env = process.env) {
  if (args.length === 0) { console.error('usage: node codex-audit.mjs <codex exec args...>'); return 2; }
  const bin = resolveBin(env.KAIZEN_CODEX_BIN || 'codex', env);
  if (!bin) return fallback('codex-missing');
  let cmd;
  const child = windowsDefaults(args, env);
  try { cmd = commandFor(bin, ['exec', ...child.args]); } catch (e) { console.error(`codex-audit: ${e.message}`); return 2; }
  const input = await readStdin();

  const accounts = [{ name: 'default', env: child.env }];
  if (env.KAIZEN_CODEX_SECOND_HOME) accounts.push({ name: 'second', env: { ...child.env, CODEX_HOME: env.KAIZEN_CODEX_SECOND_HOME } });
  for (const [i, account] of accounts.entries()) {
    const r = await runCodex(cmd, account.env, input);
    if (r.missing) return fallback('codex-missing');
    const tokens = tokensUsed(r.stderr);
    if (tokens !== null) console.error(`codex-audit: tokens=${tokens}`);
    if (r.code === 0) { console.error(`codex-audit: account=${account.name}`); return 0; }
    if (!isOutOfQuota(r.output)) return r.code;
    if (i < accounts.length - 1 && !isFile(path.join(accounts[i + 1].env.CODEX_HOME, 'auth.json'))) return fallback('second-not-logged-in');
    if (i < accounts.length - 1) console.error(`codex-audit: ${account.name} account out of quota, retrying with the ${accounts[i + 1].name} account`);
  }
  return fallback('quota-exhausted');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
