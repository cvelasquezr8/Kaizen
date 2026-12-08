#!/usr/bin/env node
// Runs `codex exec <args>` on the default Codex account. Only when it fails on a quota error and a second account is
// configured, retries once on that account. When Codex is missing or no account has quota left, prints a FALLBACK line
// and exits 3 so the orchestrator runs the second audit with a fresh-context Claude validator.
//
// Usage: node codex-audit.mjs <codex exec args...>
// Env:   KAIZEN_CODEX_BIN          codex binary (default: `codex` on PATH). A .js/.mjs path runs with the current node.
//        KAIZEN_CODEX_SECOND_HOME  path to a second CODEX_HOME with its own login (optional).
// Exit:  0 success, 3 fallback (see the FALLBACK line), 2 usage, any other value is codex's own exit code.
// Status lines go to stderr, prefixed `codex-audit:`; codex's stdout and stderr pass through on their own streams.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROMPT_PATH = fileURLToPath(new URL('./auditor-prompt.md', import.meta.url));
export const FALLBACK_EXIT = 3;
// Phrases codex prints when an account has no quota left.
export const QUOTA = /usage limit|usage_limit_reached|credits_depleted|quota exceeded|insufficient_quota|workspace credit|out of credits|spend cap|spend limit|usage is exhausted/i;
// Only codex's own error lines count: it echoes the prompt and the files it reads, which can contain quota words.
const ERROR_LINE = /^(\[[^\]]*\] *)?ERROR:/i;
const ANSI = /\x1b\[[0-9;]*m/g;

export function isOutOfQuota(output) {
  return output.replace(ANSI, '').split(/\r?\n/).some((l) => ERROR_LINE.test(l) && QUOTA.test(l));
}

// Resolves the codex binary to an existing file, or null. A bare name is looked up on PATH (with PATHEXT on Windows).
export function resolveBin(bin, env = process.env) {
  const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
  const exts = process.platform === 'win32' ? ['', ...(env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';').filter(Boolean)] : [''];
  const dirs = /[\\/]/.test(bin) ? [''] : (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean);
  for (const d of dirs) for (const e of exts) { const p = d ? path.join(d, bin + e) : bin + e; if (isFile(p)) return p; }
  return null;
}

// Windows runs .cmd/.bat shims (npm installs codex as codex.cmd) only through cmd.exe, so quote the command line.
const winQuote = (a) => `"${String(a).replace(/"/g, '""')}"`;

function commandFor(bin, args) {
  if (/\.m?js$/i.test(bin)) return { file: process.execPath, args: [bin, ...args], opts: {} };
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin)) {
    const line = [bin, ...args].map(winQuote).join(' ');
    return { file: process.env.ComSpec ?? 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], opts: { windowsVerbatimArguments: true } };
  }
  return { file: bin, args, opts: {} };
}

// Runs `codex exec <args>` once, streaming its output to ours. Resolves { code, output } or { missing: true }.
function runCodex(bin, args, env) {
  return new Promise((resolve) => {
    const cmd = commandFor(bin, ['exec', ...args]);
    const child = spawn(cmd.file, cmd.args, { stdio: ['inherit', 'pipe', 'pipe'], env, ...cmd.opts });
    let output = '';
    for (const [stream, sink] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
      stream.on('data', (d) => { output += d; sink.write(d); });
    }
    child.on('error', (e) => resolve(e.code === 'ENOENT' ? { missing: true } : { code: 1, output: String(e) }));
    child.on('close', (code) => resolve({ code: code ?? 1, output }));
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

  const accounts = [{ name: 'default', env }];
  if (env.KAIZEN_CODEX_SECOND_HOME) accounts.push({ name: 'second', env: { ...env, CODEX_HOME: env.KAIZEN_CODEX_SECOND_HOME } });
  for (const [i, account] of accounts.entries()) {
    const r = await runCodex(bin, args, account.env);
    if (r.missing) return fallback('codex-missing');
    if (r.code === 0) { console.error(`codex-audit: account=${account.name}`); return 0; }
    if (!isOutOfQuota(r.output)) return r.code;
    if (i < accounts.length - 1) console.error(`codex-audit: ${account.name} account out of quota, retrying with the ${accounts[i + 1].name} account`);
  }
  return fallback('quota-exhausted');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
