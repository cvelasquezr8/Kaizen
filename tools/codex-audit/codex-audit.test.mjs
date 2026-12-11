import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveBin, isOutOfQuota, windowsDefaults } from './codex-audit.mjs';

const script = fileURLToPath(new URL('./codex-audit.mjs', import.meta.url));
const promptPath = fileURLToPath(new URL('./auditor-prompt.md', import.meta.url));

// The fake codex is a Node script. The wrapper runs a .js/.mjs KAIZEN_CODEX_BIN with the current node, so the same
// fake works on Windows and macOS without a .cmd shim. It appends one JSON line per call (CODEX_HOME and argv) to
// FAKE_LOG (plus the stdin it received and its PATH) and behaves by mode: FAKE_DEFAULT when CODEX_HOME is unset, FAKE_SECOND when it
// is set.
const FAKE = [
  "import fs from 'node:fs';",
  "const mode = process.env.CODEX_HOME ? process.env.FAKE_SECOND : process.env.FAKE_DEFAULT;",
  "let stdin = ''; try { stdin = fs.readFileSync(0, 'utf8'); } catch {}",
  "fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ home: process.env.CODEX_HOME ?? null, argv: process.argv.slice(2), stdin, path: process.env.PATH }) + '\\n');",
  "if (mode === 'ok') { console.log('fake out'); console.error('fake err'); process.exit(0); }",
  "if (mode === 'quota') { console.error(\"ERROR: You've hit your usage limit.\"); process.exit(1); }",
  "if (mode === 'jsonquota') { console.log(JSON.stringify({ type: 'error', message: \"You've hit your usage limit.\" })); process.exit(1); }",
  "if (mode === 'echo') { console.log('user: audit how we handle the usage limit error'); console.error('ERROR: network down'); process.exit(1); }",
  "if (mode === 'tokens') { console.log('final message\\ntokens used\\n9999\\nmore'); console.error('tokens used\\n103,132'); process.exit(0); }",
  "if (mode === 'tokensout') { console.log('tokens used\\n9999'); process.exit(0); }",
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

// On Windows the wrapper adds these two flags right after `exec`; elsewhere the arguments are passed through as they are.
const WIN_FLAGS = process.platform === 'win32' ? ['-c', 'windows.sandbox="unelevated"', '-c', 'approval_policy="never"'] : [];

test('arguments reach codex unchanged, including a quoted brief with spaces', () => {
  const args = ['-s', 'read-only', '-C', 'work space/repo', '--skip-git-repo-check', '-o', 'rep.md', 'audit "this" diff; it has  two  spaces & more'];
  const { r, calls } = run({ first: 'ok', args });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(calls[0].argv, ['exec', ...WIN_FLAGS, ...args]);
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
  assert.deepEqual(calls[0].argv, ['exec', ...WIN_FLAGS, ...args]);
  assert.equal(calls[0].stdin, 'piped brief');
});

test('win32: a .cmd shim whose node script cannot be determined fails closed with exit 2', win, () => {
  const { r, calls } = run({ first: 'ok', bin: makeShim('@echo off\r\necho nothing to see\r\n') });
  assert.equal(r.status, 2, r.stderr);
  assert.equal(calls.length, 0);
  assert.match(r.stderr, /codex-audit: cannot determine how to run/);
  assert.doesNotMatch(r.stderr, /FALLBACK/);
});

// Drive letters are built from pieces so this source holds no drive-letter path.
const C = 'C' + ':';
const D = 'D' + ':';
const APPS = [C, 'Users', 'x', 'AppData', 'Local', 'Microsoft', 'WindowsApps'].join('\\');
const SANDBOX = ['-c', 'windows.sandbox="unelevated"'];
const APPROVAL = ['-c', 'approval_policy="never"'];

test('windowsDefaults on win32: both flags first, in order, before the caller args; WindowsApps leaves PATH under either key casing', () => {
  for (const key of ['Path', 'PATH']) {
    const env = { [key]: [`${C}\\a`, APPS, `${D}\\b\\bin`, APPS + '\\'].join(';'), OTHER: '1' };
    const before = JSON.stringify(env);
    const r = windowsDefaults(['-s', 'read-only', 'brief'], env, 'win32');
    assert.deepEqual(r.args, [...SANDBOX, ...APPROVAL, '-s', 'read-only', 'brief']);
    assert.deepEqual(r.env, { [key]: `${C}\\a;${D}\\b\\bin`, OTHER: '1' }, key);
    assert.equal(JSON.stringify(env), before, 'the caller env is not mutated');
    assert.notEqual(r.env, env);
  }
});

test('windowsDefaults on win32: a key the caller already sets is left alone, the other one is still added', () => {
  const env = { Path: `${C}\\a` };
  const w = (args) => windowsDefaults(args, env, 'win32').args;
  assert.deepEqual(w(['-c', 'windows.sandbox="elevated"', 'x']), [...APPROVAL, '-c', 'windows.sandbox="elevated"', 'x']);
  assert.deepEqual(w(['--config', 'approval_policy="on-request"', 'x']), [...SANDBOX, '--config', 'approval_policy="on-request"', 'x']);
  assert.deepEqual(w(['--config=windows.sandbox="elevated"', '-c', ' approval_policy = "untrusted"', 'x']), ['--config=windows.sandbox="elevated"', '-c', ' approval_policy = "untrusted"', 'x']);
  assert.deepEqual(w(['-c', 'model="windows.sandbox=1"', 'x']), [...SANDBOX, ...APPROVAL, '-c', 'model="windows.sandbox=1"', 'x'], 'the key must be the one before the first =');
});

test('windowsDefaults [F]: a quoted, padded or slash-terminated WindowsApps entry is dropped; every other entry is kept byte for byte', () => {
  const keep = [`${C}\\a`, ` ${D}\\b  `, `${C}\\WindowsAppsTools`, `${C}\\windowsapps\\bin`];
  const env = { Path: [keep[0], ` "${APPS}" `, `${APPS}\\`, keep[1], `${APPS.replace(/\\/g, '/')}/`, `"${APPS}\\"`, keep[2], keep[3]].join(';') };
  assert.equal(windowsDefaults([], env, 'win32').env.Path, keep.join(';'));
});

test('windowsDefaults [G]: arguments after -- are the prompt, so a -c in them sets nothing', () => {
  const env = { Path: `${C}\\a` };
  const args = ['x', '--', '-c', 'windows.sandbox="elevated"', '--config=approval_policy="untrusted"'];
  assert.deepEqual(windowsDefaults(args, env, 'win32').args, [...SANDBOX, ...APPROVAL, ...args]);
});

test('windowsDefaults [L]: an attached -c<kv>, a quoted key and a parent table all count as setting the key', () => {
  const env = { Path: `${C}\\a` };
  const w = (args) => windowsDefaults(args, env, 'win32').args;
  assert.deepEqual(w(['-cwindows.sandbox="elevated"', 'x']), [...APPROVAL, '-cwindows.sandbox="elevated"', 'x'], 'attached');
  assert.deepEqual(w(['-c', '"windows.sandbox"="elevated"', 'x']), [...APPROVAL, '-c', '"windows.sandbox"="elevated"', 'x'], 'quoted key');
  assert.deepEqual(w(['--config', 'windows={sandbox="elevated"}', 'x']), [...APPROVAL, '--config', 'windows={sandbox="elevated"}', 'x'], 'parent table');
  assert.deepEqual(w(['-c', 'windows={other=1}', 'x']), [...SANDBOX, ...APPROVAL, '-c', 'windows={other=1}', 'x'], 'a parent table without the key sets nothing');
});

test('windowsDefaults off Windows: args and env come back unchanged, WindowsApps entry included', () => {
  for (const platform of ['linux', 'darwin']) {
    const env = { PATH: `/usr/bin:${APPS}` };
    const args = ['-s', 'read-only', 'brief'];
    const r = windowsDefaults(args, env, platform);
    assert.deepEqual(r.args, args);
    assert.deepEqual(r.env, env);
  }
});

const pathKey = Object.keys(process.env).find((k) => /^path$/i.test(k)) ?? 'PATH';
const withApps = { [pathKey]: `${process.env[pathKey] ?? ''};${APPS}` }; // same key as the inherited one: no second PATH variable

test('win32: the child gets the two flags after exec and a PATH without WindowsApps', win, () => {
  const args = ['-s', 'read-only', 'brief text'];
  const { r, calls } = run({ first: 'ok', args, extraEnv: withApps });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(calls[0].argv, ['exec', ...SANDBOX, ...APPROVAL, ...args]);
  assert.ok(calls[0].path.length > 0);
  assert.ok(!calls[0].path.split(';').some((e) => /[\\/]windowsapps[\\/]?$/i.test(e)), calls[0].path);
});

test('win32: the second account gets the same flags and the cleaned PATH', win, () => {
  const { r, calls } = run({ first: 'quota', second: 'ok', secondHome: secondHome(), extraEnv: withApps });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].argv.slice(0, 5), ['exec', ...SANDBOX, ...APPROVAL]);
  assert.ok(!/windowsapps/i.test(calls[1].path), calls[1].path);
});

test('win32: a caller override of one key is kept and only the other flag is added', win, () => {
  const a = run({ first: 'ok', args: ['-c', 'windows.sandbox="elevated"', 'brief'] });
  assert.deepEqual(a.calls[0].argv, ['exec', ...APPROVAL, '-c', 'windows.sandbox="elevated"', 'brief']);
  const b = run({ first: 'ok', args: ['--config=approval_policy="untrusted"', 'brief'] });
  assert.deepEqual(b.calls[0].argv, ['exec', ...SANDBOX, '--config=approval_policy="untrusted"', 'brief']);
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

test('U9 tokens: the count comes from codex stderr only and is printed once as codex-audit: tokens=<n> before the account line', () => {
  const { r, lines } = run({ first: 'tokens' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(lines.filter((l) => l.startsWith('codex-audit: tokens=')).length, 1);
  assert.equal(lines.at(-2), 'codex-audit: tokens=103132');
  assert.equal(lines.at(-1), 'codex-audit: account=default');
  assert.match(r.stdout, /tokens used\r?\n9999/);
});

test('U9 tokens: a pair that only appears on stdout prints no tokens line', () => {
  const { r, lines } = run({ first: 'tokensout' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(lines.filter((l) => l.startsWith('codex-audit: tokens=')), []);
  const ok = run({ first: 'ok' });
  assert.deepEqual(ok.lines.filter((l) => l.startsWith('codex-audit: tokens=')), []);
});
