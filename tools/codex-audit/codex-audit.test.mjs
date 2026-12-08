import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveBin, isOutOfQuota } from './codex-audit.mjs';

const script = fileURLToPath(new URL('./codex-audit.mjs', import.meta.url));
const promptPath = fileURLToPath(new URL('./auditor-prompt.md', import.meta.url));

// The fake codex is a Node script. The wrapper runs a .js/.mjs KAIZEN_CODEX_BIN with the current node, so the same
// fake works on Windows and macOS without a .cmd shim. It appends one JSON line per call (CODEX_HOME and argv) to
// FAKE_LOG (plus the stdin it received) and behaves by mode: FAKE_DEFAULT when CODEX_HOME is unset, FAKE_SECOND when it
// is set.
const FAKE = [
  "import fs from 'node:fs';",
  "const mode = process.env.CODEX_HOME ? process.env.FAKE_SECOND : process.env.FAKE_DEFAULT;",
  "let stdin = ''; try { stdin = fs.readFileSync(0, 'utf8'); } catch {}",
  "fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ home: process.env.CODEX_HOME ?? null, argv: process.argv.slice(2), stdin }) + '\\n');",
  "if (mode === 'ok') { console.log('fake out'); console.error('fake err'); process.exit(0); }",
  "if (mode === 'quota') { console.error(\"ERROR: You've hit your usage limit.\"); process.exit(1); }",
  "if (mode === 'jsonquota') { console.log(JSON.stringify({ type: 'error', message: \"You've hit your usage limit.\" })); process.exit(1); }",
  "if (mode === 'echo') { console.log('user: audit how we handle the usage limit error'); console.error('ERROR: network down'); process.exit(1); }",
  "console.error('ERROR: network down'); process.exit(7);",
].join('\n');

let tmp;
let fake;
let log;
before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-audit-test-'));
  fake = path.join(tmp, 'fake-codex.mjs');
  log = path.join(tmp, 'calls.jsonl');
  fs.writeFileSync(fake, FAKE);
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const secondHome = () => path.join(tmp, 'second-home');

// Runs the wrapper with the fake codex. Never inherits a real CODEX_HOME or second-home setting. A configured second
// home gets a placeholder auth.json (the wrapper only checks that it exists) unless loggedIn is false.
function run({ first, second, secondHome: sh, loggedIn = true, bin = fake, args = ['-s', 'read-only', 'brief text'], input, extraEnv = {} }) {
  fs.writeFileSync(log, '');
  const env = { ...process.env, KAIZEN_CODEX_BIN: bin, FAKE_LOG: log, FAKE_DEFAULT: first, FAKE_SECOND: second ?? 'ok', ...extraEnv };
  delete env.CODEX_HOME;
  delete env.KAIZEN_CODEX_SECOND_HOME;
  if (sh) {
    env.KAIZEN_CODEX_SECOND_HOME = sh;
    fs.mkdirSync(sh, { recursive: true });
    fs.rmSync(path.join(sh, 'auth.json'), { force: true });
    if (loggedIn) fs.writeFileSync(path.join(sh, 'auth.json'), '{}');
  }
  const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env, input });
  const calls = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const lines = r.stderr.split(/\r?\n/).filter(Boolean);
  return { r, calls, lines, last: lines.at(-1), fallbackLines: lines.filter((l) => l.startsWith('codex-audit: FALLBACK')) };
}

test('first account succeeds: exit 0, account=default, one call on the default home, output streamed', () => {
  const { r, calls, last } = run({ first: 'ok', second: 'ok', secondHome: secondHome() });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(last, 'codex-audit: account=default');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].home, null);
  assert.equal(r.stdout.trim(), 'fake out');
  assert.match(r.stderr, /fake err/);
});

test('first out of quota, second configured and succeeds: account=second on the second home', () => {
  const { r, calls, last, fallbackLines } = run({ first: 'quota', second: 'ok', secondHome: secondHome() });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(last, 'codex-audit: account=second');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].home, null);
  assert.equal(calls[1].home, secondHome());
  assert.deepEqual(fallbackLines, []);
});

test('first out of quota and no second home: exit 3, FALLBACK claude-validator quota-exhausted, prompt path printed', () => {
  const { r, calls, fallbackLines, lines } = run({ first: 'quota' });
  assert.equal(r.status, 3, r.stderr);
  assert.equal(calls.length, 1);
  assert.deepEqual(fallbackLines, ['codex-audit: FALLBACK claude-validator quota-exhausted']);
  assert.ok(lines.some((l) => l.includes(promptPath)), r.stderr);
  assert.ok(fs.existsSync(promptPath));
  assert.doesNotMatch(r.stderr, /account=/);
});

test('both accounts out of quota: exit 3, quota-exhausted, exactly two calls', () => {
  const { r, calls, fallbackLines } = run({ first: 'quota', second: 'quota', secondHome: secondHome() });
  assert.equal(r.status, 3, r.stderr);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].home, secondHome());
  assert.deepEqual(fallbackLines, ['codex-audit: FALLBACK claude-validator quota-exhausted']);
});

test('codex missing: exit 3, FALLBACK claude-validator codex-missing, no call', () => {
  const { r, calls, fallbackLines, lines } = run({ first: 'ok', bin: path.join(tmp, 'does-not-exist', 'codex') });
  assert.equal(r.status, 3, r.stderr);
  assert.equal(calls.length, 0);
  assert.deepEqual(fallbackLines, ['codex-audit: FALLBACK claude-validator codex-missing']);
  assert.ok(lines.some((l) => l.includes(promptPath)), r.stderr);
});

test('non-quota failure on the first account: its exit code passes through, no second call, no fallback', () => {
  const { r, calls, fallbackLines } = run({ first: 'err', second: 'ok', secondHome: secondHome() });
  assert.equal(r.status, 7, r.stderr);
  assert.equal(calls.length, 1);
  assert.deepEqual(fallbackLines, []);
  assert.doesNotMatch(r.stderr, /account=/);
});

test('quota words echoed outside an ERROR line do not trigger the second account', () => {
  const { r, calls, fallbackLines } = run({ first: 'echo', second: 'ok', secondHome: secondHome() });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(calls.length, 1);
  assert.deepEqual(fallbackLines, []);
});

test('non-quota failure on the second account passes its exit code through', () => {
  const { r, calls, fallbackLines } = run({ first: 'quota', second: 'err', secondHome: secondHome() });
  assert.equal(r.status, 7, r.stderr);
  assert.equal(calls.length, 2);
  assert.deepEqual(fallbackLines, []);
});

test('arguments reach codex unchanged, including a quoted brief with spaces', () => {
  const args = ['-s', 'read-only', '-C', 'work space/repo', '--skip-git-repo-check', '-o', 'rep.md', 'audit "this" diff; it has  two  spaces & more'];
  const { r, calls } = run({ first: 'ok', args });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(calls[0].argv, ['exec', ...args]);
});

test('no arguments: exit 2 with usage, codex never called', () => {
  const { r, calls } = run({ first: 'ok', args: [] });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage: node codex-audit\.mjs/);
  assert.equal(calls.length, 0);
});

test('quota error as a JSON event (type error) on stdout triggers the second account', () => {
  const { r, calls, last } = run({ first: 'jsonquota', second: 'ok', secondHome: secondHome() });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(last, 'codex-audit: account=second');
  assert.equal(calls.length, 2);
});

test('isOutOfQuota: JSON error events count on any stream, other event types and plain lines do not', () => {
  const ev = (o) => JSON.stringify(o);
  assert.equal(isOutOfQuota(ev({ type: 'error', message: 'You have hit your usage limit' })), true);
  assert.equal(isOutOfQuota('noise\r\n' + ev({ type: 'error', message: 'insufficient_quota' }) + '\r\n'), true);
  assert.equal(isOutOfQuota(ev({ type: 'error', message: 'network down' })), false);
  assert.equal(isOutOfQuota(ev({ type: 'item.completed', message: 'usage limit' })), false);
  assert.equal(isOutOfQuota('{"type":"error","message":"usage limit" broken json'), false);
});

test('stdin is read once and the same bytes reach each attempt', () => {
  const input = 'audit this brief: ñ \u00e9 and "quotes"\nsecond line\n';
  const { r, calls } = run({ first: 'quota', second: 'ok', secondHome: secondHome(), args: ['-s', 'read-only', '-'], input });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].stdin, input);
  assert.equal(calls[1].stdin, input);
});

test('second account not logged in (no auth.json): exit 3, FALLBACK second-not-logged-in, no second call', () => {
  const { r, calls, fallbackLines, lines } = run({ first: 'quota', second: 'ok', secondHome: secondHome(), loggedIn: false });
  assert.equal(r.status, 3, r.stderr);
  assert.equal(calls.length, 1);
  assert.deepEqual(fallbackLines, ['codex-audit: FALLBACK claude-validator second-not-logged-in']);
  assert.ok(lines.some((l) => l.includes(promptPath)), r.stderr);
  assert.doesNotMatch(r.stderr, /account=/);
});

const win = { skip: process.platform !== 'win32' && 'Windows only' };

test('win32: an extensionless file is never picked, PATHEXT entries resolve in PATHEXT order', win, () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'pathext-'));
  fs.writeFileSync(path.join(dir, 'codex'), '#!/bin/sh\n');
  assert.equal(resolveBin('codex', { PATH: dir, PATHEXT: '.EXE;.CMD;.BAT;.COM' }), null);
  fs.writeFileSync(path.join(dir, 'codex.cmd'), '@echo off\r\n');
  assert.equal(resolveBin('codex', { PATH: dir, PATHEXT: '.EXE;.CMD;.BAT;.COM' }).toLowerCase(), path.join(dir, 'codex.cmd').toLowerCase());
  fs.writeFileSync(path.join(dir, 'codex.bat'), '@echo off\r\n');
  assert.equal(resolveBin('codex', { PATH: dir, PATHEXT: '.BAT;.CMD' }).toLowerCase(), path.join(dir, 'codex.bat').toLowerCase());
});

// Mimics the shim npm writes for a global package: it launches a node script relative to its own folder.
const SHIM = [
  '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0', '',
  'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"', '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')', '',
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@fake\\codex\\bin\\codex.js" %*',
].join('\r\n');
const SHIM_TARGET = [
  "const fs = require('node:fs');",
  "let stdin = ''; try { stdin = fs.readFileSync(0, 'utf8'); } catch {}",
  "fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ home: null, argv: process.argv.slice(2), stdin }) + '\\n');",
].join('\n');

function makeShim(text = SHIM) {
  const dir = fs.mkdtempSync(path.join(tmp, 'shim-'));
  const bin = path.join(dir, 'node_modules', '@fake', 'codex', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'codex.js'), SHIM_TARGET);
  fs.writeFileSync(path.join(dir, 'codex.cmd'), text);
  return path.join(dir, 'codex.cmd');
}

test('win32: a .cmd npm shim runs its node script with the arguments intact (no cmd.exe expansion)', win, () => {
  const repo = ['C:', 'repo', ''].join('\\');
  const args = ['-s', 'read-only', '--note', '%FAKE_VAR% and %PATH%', repo, 'say "hi there" now', 'a  b & c | d', '-'];
  const { r, calls } = run({ first: 'ok', bin: makeShim(), args, input: 'piped brief', extraEnv: { FAKE_VAR: 'EXPANDED' } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].argv, ['exec', ...args]);
  assert.equal(calls[0].stdin, 'piped brief');
});

test('win32: a .cmd shim whose node script cannot be determined fails closed with exit 2', win, () => {
  const { r, calls } = run({ first: 'ok', bin: makeShim('@echo off\r\necho nothing to see\r\n') });
  assert.equal(r.status, 2, r.stderr);
  assert.equal(calls.length, 0);
  assert.match(r.stderr, /codex-audit: cannot determine how to run/);
  assert.doesNotMatch(r.stderr, /FALLBACK/);
});

test('auditor-prompt.md lists every FALLBACK reason the tool can print', () => {
  const reasonsOf = (src) => [...new Set([...src.matchAll(/\bfallback\((['"`])([a-z-]+)\1\)/g)].map((m) => m[2]))];
  // The extractor itself must see every quote style, or a reason could slip past this test.
  assert.deepEqual(reasonsOf(['fallback("a-b")', "fallback('c')", 'fallback(`d`)'].join(' ')), ['a-b', 'c', 'd']);
  const reasons = reasonsOf(fs.readFileSync(script, 'utf8'));
  assert.ok(reasons.length >= 3, `found ${reasons}`);
  const prompt = fs.readFileSync(promptPath, 'utf8');
  for (const reason of reasons) assert.ok(prompt.includes(`\`${reason}\``), `auditor-prompt.md does not list ${reason}`);
});
