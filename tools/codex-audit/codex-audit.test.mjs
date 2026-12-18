import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveBin, isOutOfQuota, windowsDefaults } from './codex-audit.mjs';
import * as m from './codex-audit.mjs';

const script = fileURLToPath(new URL('./codex-audit.mjs', import.meta.url));
const promptPath = fileURLToPath(new URL('../../agents/critic.md', import.meta.url));

// The fake codex is a Node script. The wrapper runs a .js/.mjs KAIZEN_CODEX_BIN with the current node, so the same
// fake works on Windows and macOS without a .cmd shim. It appends one JSON line per call (CODEX_HOME and argv) to
// FAKE_LOG (plus the stdin it received and its PATH) and behaves by mode: FAKE_SECOND when CODEX_HOME is the second home
// (KAIZEN_CODEX_SECOND_HOME), FAKE_DEFAULT otherwise.
const FAKE = [
  "import fs from 'node:fs';",
  "import path from 'node:path';",
  "const { CODEX_HOME: home, KAIZEN_CODEX_SECOND_HOME: second } = process.env;",
  "const mode = home && second && path.resolve(home) === path.resolve(second) ? process.env.FAKE_SECOND : process.env.FAKE_DEFAULT;",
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

// Test fixtures for the usage snapshots codex writes into its rollout files.
const nowSec = () => Math.floor(Date.now() / 1000);
const limitWin = (pct, minutes, resetsIn = 3600) => ({ used_percent: pct, window_minutes: minutes, resets_at: nowSec() + resetsIn });
const snapLine = ({ primary = null, secondary = null, timestamp = new Date().toISOString() }) => JSON.stringify({
  timestamp, type: 'event_msg', payload: { type: 'token_count', rate_limits: { limit_id: 'codex', primary, secondary } },
});
// A snapshot with both windows: the 5-hour one at `pct`, the weekly one at `weekly`, both resetting in `resetsIn` seconds.
const usage = (pct, weekly = 10, resetsIn = 3600, timestamp) => snapLine({ primary: limitWin(pct, 300, resetsIn), secondary: limitWin(weekly, 10080, resetsIn), timestamp });
const pad2 = (n) => String(n).padStart(2, '0');
const TODAY = (() => { const d = new Date(); return [String(d.getFullYear()), pad2(d.getMonth() + 1), pad2(d.getDate())]; })();
function writeRollout(home, name, lines, { day = TODAY, mtime } = {}) {
  const dir = path.join(home, 'sessions', ...day);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, lines.join('\n') + '\n');
  if (mtime) fs.utimesSync(file, mtime, mtime);
  return file;
}
const fixtureHome = (prefix = 'usage-') => fs.mkdtempSync(path.join(tmp, prefix));

// Runs the wrapper with the fake codex. Never inherits a real home: HOME and USERPROFILE point at a fresh temp folder, and
// CODEX_HOME and the second-home setting are set here or removed. A configured second home gets a placeholder auth.json (the
// wrapper only checks that it exists) unless loggedIn is false. defaultLines / secondLines are the rollout lines of the
// default (CODEX_HOME, else <home>/.codex) and second accounts; homeLines go to <home>/.codex even when CODEX_HOME is set.
function run({ first, second, secondHome: sh, loggedIn = true, bin = fake, args = ['-s', 'read-only', 'brief text'], input, extraEnv = {}, codexHome, defaultLines, secondLines, homeLines, entry = script }) {
  fs.writeFileSync(log, '');
  const home = fixtureHome('home-');
  // The second-auditor choice is never inherited: a test that wants it passes it in extraEnv.
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^kaizen_second_auditor$/i.test(k)));
  const env = { ...inherited, KAIZEN_CODEX_BIN: bin, FAKE_LOG: log, FAKE_DEFAULT: first, FAKE_SECOND: second ?? 'ok', ...extraEnv };
  // Variable names are case-insensitive on Windows, so a differently-cased inherited key must go too.
  for (const k of Object.keys(env)) if (/^(home|userprofile|codex_home|kaizen_codex_second_home)$/i.test(k)) delete env[k];
  env.HOME = home;
  env.USERPROFILE = home;
  if (codexHome) env.CODEX_HOME = codexHome;
  if (sh) {
    env.KAIZEN_CODEX_SECOND_HOME = sh;
    fs.mkdirSync(sh, { recursive: true });
    fs.rmSync(path.join(sh, 'sessions'), { recursive: true, force: true });
    fs.rmSync(path.join(sh, 'auth.json'), { force: true });
    if (loggedIn) fs.writeFileSync(path.join(sh, 'auth.json'), '{}');
  }
  if (homeLines) writeRollout(path.join(home, '.codex'), 'rollout-home.jsonl', homeLines);
  if (defaultLines) writeRollout(codexHome ?? path.join(home, '.codex'), 'rollout-default.jsonl', defaultLines);
  if (secondLines && sh) writeRollout(sh, 'rollout-second.jsonl', secondLines);
  const r = spawnSync(process.execPath, [entry, ...args], { encoding: 'utf8', env, input });
  const calls = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const lines = r.stderr.split(/\r?\n/).filter(Boolean);
  return { r, calls, lines, last: lines.at(-1), fallbackLines: lines.filter((l) => l.startsWith('codex-audit: FALLBACK')) };
}

test('first account succeeds: exit 0, account=default, one call on the default home, output streamed', () => {
  const { r, calls, last } = run({ first: 'ok', second: 'ok', secondHome: secondHome() });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(last, 'codex-audit: account=default why=default-no-data');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].home, null);
  assert.equal(r.stdout.trim(), 'fake out');
  assert.match(r.stderr, /fake err/);
});

test('first out of quota, second configured and succeeds: account=second on the second home', () => {
  const { r, calls, last, fallbackLines } = run({ first: 'quota', second: 'ok', secondHome: secondHome() });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(last, 'codex-audit: account=second why=retry-after-quota');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].home, null);
  assert.equal(calls[1].home, secondHome());
  assert.deepEqual(fallbackLines, []);
});

test('first out of quota and no second home: exit 3, FALLBACK critic quota-exhausted, prompt path printed', () => {
  const { r, calls, fallbackLines, lines } = run({ first: 'quota' });
  assert.equal(r.status, 3, r.stderr);
  assert.equal(calls.length, 1);
  assert.deepEqual(fallbackLines, ['codex-audit: FALLBACK critic quota-exhausted']);
  assert.ok(lines.some((l) => l.includes(promptPath)), r.stderr);
  assert.ok(fs.existsSync(promptPath));
  assert.doesNotMatch(r.stderr, /account=/);
});

test('both accounts out of quota: exit 3, quota-exhausted, exactly two calls', () => {
  const { r, calls, fallbackLines } = run({ first: 'quota', second: 'quota', secondHome: secondHome() });
  assert.equal(r.status, 3, r.stderr);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].home, secondHome());
  assert.deepEqual(fallbackLines, ['codex-audit: FALLBACK critic quota-exhausted']);
});

test('codex missing: exit 3, FALLBACK critic codex-missing, no call', () => {
  const { r, calls, fallbackLines, lines } = run({ first: 'ok', bin: path.join(tmp, 'does-not-exist', 'codex') });
  assert.equal(r.status, 3, r.stderr);
  assert.equal(calls.length, 0);
  assert.deepEqual(fallbackLines, ['codex-audit: FALLBACK critic codex-missing']);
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

test('KAIZEN_SECOND_AUDITOR=critic: exit 3 with FALLBACK critic owner-choice and codex never called, even when codex would succeed', () => {
  const { r, calls, fallbackLines, lines } = run({ first: 'ok', extraEnv: { KAIZEN_SECOND_AUDITOR: 'critic' } });
  assert.equal(r.status, 3, r.stderr);
  assert.deepEqual(fallbackLines, ['codex-audit: FALLBACK critic owner-choice']);
  assert.ok(lines.includes(`codex-audit: auditor prompt: ${promptPath}`), r.stderr);
  assert.equal(calls.length, 0);
  assert.doesNotMatch(r.stderr, /account=/);
});

test('KAIZEN_SECOND_AUDITOR=critic decides before the codex binary is resolved: a missing codex still says owner-choice', () => {
  const { r, calls, fallbackLines } = run({ first: 'ok', bin: path.join(tmp, 'does-not-exist', 'codex'), extraEnv: { KAIZEN_SECOND_AUDITOR: 'critic' } });
  assert.equal(r.status, 3, r.stderr);
  assert.deepEqual(fallbackLines, ['codex-audit: FALLBACK critic owner-choice']);
  assert.equal(calls.length, 0);
});

test('installed layout (<home>/kaizen/tools/codex-audit next to <home>/agents): the printed auditor prompt path exists', () => {
  const home = fs.mkdtempSync(path.join(tmp, 'installed-'));
  const toolDir = path.join(home, 'kaizen', 'tools', 'codex-audit');
  fs.cpSync(path.dirname(script), toolDir, { recursive: true });
  fs.mkdirSync(path.join(home, 'agents'), { recursive: true });
  fs.copyFileSync(promptPath, path.join(home, 'agents', 'critic.md'));
  const { r, lines } = run({ first: 'ok', extraEnv: { KAIZEN_SECOND_AUDITOR: 'critic' }, entry: path.join(toolDir, 'codex-audit.mjs') });
  assert.equal(r.status, 3, r.stderr);
  const printed = lines.find((l) => l.startsWith('codex-audit: auditor prompt: '));
  assert.ok(printed, r.stderr);
  const printedPath = printed.slice('codex-audit: auditor prompt: '.length);
  assert.ok(fs.existsSync(printedPath), `printed prompt path does not exist: ${printedPath}`);
  assert.equal(path.resolve(printedPath), path.resolve(home, 'agents', 'critic.md'));
});

test('KAIZEN_SECOND_AUDITOR=codex or empty: the normal success path, unchanged', () => {
  for (const value of ['codex', '']) {
    const { r, calls, last, fallbackLines } = run({ first: 'ok', extraEnv: { KAIZEN_SECOND_AUDITOR: value } });
    assert.equal(r.status, 0, `${JSON.stringify(value)}: ${r.stderr}`);
    assert.equal(calls.length, 1);
    assert.equal(last, 'codex-audit: account=default why=default-no-data');
    assert.deepEqual(fallbackLines, []);
  }
});

test('KAIZEN_SECOND_AUDITOR with any other value (the match is exact and case-sensitive): exit 2, the message, codex never called', () => {
  for (const value of ['Critic', 'critic ', 'claude']) {
    const { r, calls, lines, fallbackLines } = run({ first: 'ok', extraEnv: { KAIZEN_SECOND_AUDITOR: value } });
    assert.equal(r.status, 2, `${JSON.stringify(value)}: ${r.stderr}`);
    assert.deepEqual(lines, [`codex-audit: KAIZEN_SECOND_AUDITOR must be codex or critic, got ${value}`]);
    assert.deepEqual(fallbackLines, []);
    assert.equal(calls.length, 0);
  }
});

test('no arguments with KAIZEN_SECOND_AUDITOR=critic: the usage check still comes first', () => {
  const { r, calls } = run({ first: 'ok', args: [], extraEnv: { KAIZEN_SECOND_AUDITOR: 'critic' } });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage: node codex-audit\.mjs/);
  assert.equal(calls.length, 0);
});

test('quota error as a JSON event (type error) on stdout triggers the second account', () => {
  const { r, calls, last } = run({ first: 'jsonquota', second: 'ok', secondHome: secondHome() });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(last, 'codex-audit: account=second why=retry-after-quota');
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
  assert.deepEqual(fallbackLines, ['codex-audit: FALLBACK critic second-not-logged-in']);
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

test('critic.md lists every FALLBACK reason the tool can print', () => {
  const reasonsOf = (src) => [...new Set([...src.matchAll(/\bfallback\((['"`])([a-z-]+)\1\)/g)].map((m) => m[2]))];
  // The extractor itself must see every quote style, or a reason could slip past this test.
  assert.deepEqual(reasonsOf(['fallback("a-b")', "fallback('c')", 'fallback(`d`)'].join(' ')), ['a-b', 'c', 'd']);
  const reasons = reasonsOf(fs.readFileSync(script, 'utf8'));
  assert.ok(reasons.length >= 3, `found ${reasons}`);
  const prompt = fs.readFileSync(promptPath, 'utf8');
  for (const reason of reasons) assert.ok(prompt.includes(`\`${reason}\``), `critic.md does not list ${reason}`);
});

test('U9 tokens: the count comes from codex stderr only and is printed once as codex-audit: tokens=<n> before the account line', () => {
  const { r, lines } = run({ first: 'tokens' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(lines.filter((l) => l.startsWith('codex-audit: tokens=')).length, 1);
  assert.equal(lines.at(-2), 'codex-audit: tokens=103132');
  assert.equal(lines.at(-1), 'codex-audit: account=default why=default-no-data');
  assert.match(r.stdout, /tokens used\r?\n9999/);
});

test('U9 tokens: a pair that only appears on stdout prints no tokens line', () => {
  const { r, lines } = run({ first: 'tokensout' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(lines.filter((l) => l.startsWith('codex-audit: tokens=')), []);
  const ok = run({ first: 'ok' });
  assert.deepEqual(ok.lines.filter((l) => l.startsWith('codex-audit: tokens=')), []);
});

// Safe-point account switch.
const NOW = Date.parse('2026-12-15T12:00:00Z');
const inSec = (s) => NOW / 1000 + s;

test('[S1a] windowAtSafePoint: 95% used with the reset in the future is at the safe point', () => {
  assert.equal(m.SAFE_POINT_USED_PERCENT, 95);
  assert.equal(m.windowAtSafePoint({ used_percent: 95, window_minutes: 300, resets_at: inSec(3600) }, NOW), true);
});

test('[S1b] windowAtSafePoint: 94.9% used is not at the safe point', () => {
  assert.equal(m.windowAtSafePoint({ used_percent: 94.9, window_minutes: 300, resets_at: inSec(3600) }, NOW), false);
});

test('[S1c] windowAtSafePoint: a window whose reset time has passed is not at the safe point', () => {
  assert.equal(m.windowAtSafePoint({ used_percent: 100, window_minutes: 300, resets_at: inSec(-1) }, NOW), false);
});

test('[S1d] windowAtSafePoint: a missing or non-numeric resets_at, or no window at all, is not at the safe point', () => {
  assert.equal(m.windowAtSafePoint({ used_percent: 100, window_minutes: 300 }, NOW), false);
  assert.equal(m.windowAtSafePoint({ used_percent: 100, window_minutes: 300, resets_at: String(inSec(3600)) }, NOW), false);
  assert.equal(m.windowAtSafePoint(null, NOW), false);
  assert.equal(m.windowAtSafePoint(undefined, NOW), false);
});

test('[S2a] readUsage: the newest-modified rollout wins over a newer-named one when only 10 of 12 are read', () => {
  const home = fixtureHome();
  for (let i = 0; i < 12; i++) {
    const name = `rollout-2026-12-15T10-00-${pad2(i)}-x.jsonl`;
    if (i === 0) writeRollout(home, name, [usage(91, 5, 3600, '2026-12-15T10:00:00.000Z')], { mtime: new Date(Date.UTC(2026, 11, 15, 12, 30)) });
    else if (i === 11) writeRollout(home, name, [usage(12, 5, 3600, '2026-12-15T09:00:00.000Z')], { mtime: new Date(Date.UTC(2026, 11, 15, 12, 0)) });
    else writeRollout(home, name, ['{}'], { mtime: new Date(Date.UTC(2026, 11, 15, 8, i)) });
  }
  const u = m.readUsage(home);
  assert.equal(u.windows[0].used_percent, 91);
  assert.ok(path.basename(u.file).includes('10-00-00'), u.file);
});

test('[S2b] readUsage: a null-window snapshot after a real one does not hide the real one', () => {
  const home = fixtureHome();
  const nulls = JSON.stringify({ timestamp: '2026-12-15T11:00:00.000Z', payload: { rate_limits: { limit_id: 'premium', primary: null, secondary: null } } });
  writeRollout(home, 'rollout-a.jsonl', [usage(80, 20, 3600, '2026-12-15T10:00:00.000Z'), nulls]);
  const u = m.readUsage(home);
  assert.deepEqual(u.windows.map((w) => [w.used_percent, w.window_minutes]), [[80, 300], [20, 10080]]);
  assert.equal(path.isAbsolute(u.file), true);
});

test('[S2c] readUsage: corrupt lines, a folder named like a rollout and non-numeric folders are skipped', () => {
  const home = fixtureHome();
  writeRollout(home, 'rollout-a.jsonl', ['{not json', usage(42, 7), '"rate_limits" broken {']);
  fs.mkdirSync(path.join(home, 'sessions', ...TODAY, 'rollout-x.jsonl'));
  for (const bad of ['tmp', '2026-old']) writeRollout(home, 'rollout-z.jsonl', [usage(99, 99)], { day: [bad, '12', '31'] });
  assert.equal(m.readUsage(home).windows[0].used_percent, 42);
});

test('[S2d] readUsage: no sessions folder gives null', () => {
  assert.equal(m.readUsage(fixtureHome()), null);
  assert.equal(m.readUsage(path.join(tmp, 'does-not-exist')), null);
});

test('[S2e] readUsage: only the 10 newest rollouts are read', () => {
  const home = fixtureHome();
  for (let i = 0; i < 12; i++) {
    writeRollout(home, `rollout-${pad2(i)}.jsonl`, [i < 2 ? usage(60, 5) : '{}'], { mtime: new Date(Date.UTC(2026, 11, 15, 8, i)) });
  }
  assert.equal(m.readUsage(home), null);
});

test('[S2f] readUsage: only the 2 newest day folders are searched', () => {
  const home = fixtureHome();
  writeRollout(home, 'rollout-a.jsonl', ['{}'], { day: ['2026', '12', '15'] });
  writeRollout(home, 'rollout-a.jsonl', ['{}'], { day: ['2026', '12', '14'] });
  writeRollout(home, 'rollout-a.jsonl', [usage(60, 5)], { day: ['2026', '12', '13'] });
  assert.equal(m.readUsage(home), null);
});

test('[S2g] readUsage: the search crosses a month boundary', () => {
  const home = fixtureHome();
  writeRollout(home, 'rollout-a.jsonl', ['{}'], { day: ['2026', '12', '01'] });
  const file = writeRollout(home, 'rollout-b.jsonl', [usage(55, 5)], { day: ['2026', '11', '30'] });
  const u = m.readUsage(home);
  assert.equal(u.windows[0].used_percent, 55);
  assert.equal(u.file, file);
});

test('[S2h] readUsage: a link named as the newest day folder is never followed', (t) => {
  const home = fixtureHome();
  const outside = fixtureHome('outside-');
  fs.writeFileSync(path.join(outside, 'rollout-x.jsonl'), usage(99, 99) + '\n');
  // The real snapshot is older than the outside one, so following the link would change the answer.
  writeRollout(home, 'rollout-a.jsonl', [usage(33, 5, 3600, '2026-12-15T10:00:00.000Z')], { day: ['2026', '12', '15'] });
  try { fs.symlinkSync(outside, path.join(home, 'sessions', '2026', '12', '20'), process.platform === 'win32' ? 'junction' : 'dir'); } catch { t.skip('cannot create a link here'); return; }
  assert.equal(m.readUsage(home).windows[0].used_percent, 33);
});

test('[S2i] readUsage: many empty folders newer than the data stop at the directory-read cap without an error', () => {
  const home = fixtureHome();
  writeRollout(home, 'rollout-a.jsonl', [usage(60, 5)], { day: ['2026', '01', '05'] });
  for (let mo = 2; mo <= 21; mo++) fs.mkdirSync(path.join(home, 'sessions', '2026', pad2(mo)), { recursive: true });
  const original = fs.readdirSync;
  let reads = 0;
  fs.readdirSync = (...a) => { reads++; return original(...a); };
  let u;
  try { u = m.readUsage(home); } finally { fs.readdirSync = original; }
  assert.equal(u, null);
  assert.ok(reads <= m.MAX_DIR_READS, `${reads} directory reads`);
});

test('[S2j] readUsage: the snapshot time decides, not the file modification time', () => {
  const home = fixtureHome();
  writeRollout(home, 'rollout-a.jsonl', [usage(70, 5, 3600, '2026-12-15T10:00:00.000Z')], { mtime: new Date(Date.UTC(2026, 11, 15, 12, 0)) });
  writeRollout(home, 'rollout-b.jsonl', [usage(20, 5, 3600, '2026-12-15T11:00:00.000Z')], { mtime: new Date(Date.UTC(2026, 11, 15, 11, 0)) });
  assert.equal(m.readUsage(home).windows[0].used_percent, 20);
});

test('[S3a] default account below the safe point: starts on the default, why=default-ok', () => {
  const { r, calls, last } = run({ first: 'ok', defaultLines: [usage(50, 40)] });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].home, null);
  assert.equal(last, 'codex-audit: account=default why=default-ok');
});

test('[S3b] default account with no snapshot: starts on the default, why=default-no-data', () => {
  const { r, calls, last } = run({ first: 'ok', secondHome: secondHome(), secondLines: [usage(99, 99)] });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].home, null);
  assert.equal(last, 'codex-audit: account=default why=default-no-data');
});

test('[S3c] default 5-hour window at 97%: the call starts on the second account and says so', () => {
  const { r, calls, last, lines } = run({ first: 'ok', second: 'ok', secondHome: secondHome(), defaultLines: [usage(97, 10)], secondLines: [usage(10, 10)] });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].home, secondHome());
  assert.equal(last, 'codex-audit: account=second why=default-safe-point:5h=97%');
  assert.ok(lines.some((l) => /^codex-audit: default account at the safe point \(5h 97% used, resets \d{4}-\d\d-\d\dT[\d:.]+Z\), starting on the second account$/.test(l)), r.stderr);
});

test('[S3d] default weekly window at 96%: why=default-safe-point:weekly=96%', () => {
  const { r, calls, last } = run({ first: 'ok', second: 'ok', secondHome: secondHome(), defaultLines: [usage(10, 96)], secondLines: [usage(10, 10)] });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(calls[0].home, secondHome());
  assert.equal(last, 'codex-audit: account=second why=default-safe-point:weekly=96%');
});

test('[S3e] default at 99% but its reset time has passed: back on the default, why=default-ok', () => {
  const { r, calls, last } = run({ first: 'ok', second: 'ok', secondHome: secondHome(), defaultLines: [usage(99, 99, -60)], secondLines: [usage(10, 10)] });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].home, null);
  assert.equal(last, 'codex-audit: account=default why=default-ok');
});

test('[S3f] default at the safe point and no second account: runs the default, why=default-safe-point-no-second', () => {
  const { r, calls, last } = run({ first: 'ok', defaultLines: [usage(97, 10)] });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].home, null);
  assert.equal(last, 'codex-audit: account=default why=default-safe-point-no-second:5h=97%');
});

test('[S3g] default at the safe point and a second home without auth.json: same as no second account', () => {
  const { r, calls, last } = run({ first: 'ok', secondHome: secondHome(), loggedIn: false, defaultLines: [usage(97, 10)], secondLines: [usage(10, 10)] });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].home, null);
  assert.equal(last, 'codex-audit: account=default why=default-safe-point-no-second:5h=97%');
});

test('[S3h] both accounts at the safe point: exit 3 safe-point-both, codex never called', () => {
  const { r, calls, fallbackLines, lines } = run({ first: 'ok', second: 'ok', secondHome: secondHome(), defaultLines: [usage(97, 10)], secondLines: [usage(98, 10)] });
  assert.equal(r.status, 3, r.stderr);
  assert.equal(calls.length, 0);
  assert.deepEqual(fallbackLines, ['codex-audit: FALLBACK critic safe-point-both']);
  assert.ok(lines.includes('codex-audit: both accounts at the safe point (default 5h=97%, second 5h=98%)'), r.stderr);
  assert.ok(lines.some((l) => l.includes(promptPath)), r.stderr);
});

test('[S3i] CODEX_HOME is the second home: one account, named second, no switch even at the safe point', () => {
  const { r, calls, last, lines } = run({ first: 'ok', second: 'ok', secondHome: secondHome(), codexHome: secondHome(), defaultLines: [usage(97, 10)] });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].home, secondHome());
  assert.equal(last, 'codex-audit: account=second why=same-home');
  assert.ok(!lines.some((l) => l.includes('default account at the safe point')), r.stderr);
});

test('[S3j] the default account follows CODEX_HOME, not the user home', () => {
  const third = fixtureHome('third-');
  const { r, calls, last } = run({ first: 'ok', second: 'ok', secondHome: secondHome(), codexHome: third, defaultLines: [usage(97, 10)], homeLines: [usage(10, 10)], secondLines: [usage(10, 10)] });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].home, secondHome());
  assert.equal(last, 'codex-audit: account=second why=default-safe-point:5h=97%');
});

test('[S4a] default quota, second usable: retries on the second, why=retry-after-quota', () => {
  const { r, calls, last } = run({ first: 'quota', second: 'ok', secondHome: secondHome() });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(calls.map((c) => c.home), [null, secondHome()]);
  assert.equal(last, 'codex-audit: account=second why=retry-after-quota');
});

test('[S4b] started on the second and it is out of quota: retries on the default', () => {
  const { r, calls, last } = run({ first: 'ok', second: 'quota', secondHome: secondHome(), defaultLines: [usage(97, 10)], secondLines: [usage(10, 10)] });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(calls.map((c) => c.home), [secondHome(), null]);
  assert.equal(last, 'codex-audit: account=default why=retry-after-quota');
});

test('[S4c] started on the second, both out of quota: exit 3 quota-exhausted after two calls', () => {
  const { r, calls, fallbackLines } = run({ first: 'quota', second: 'quota', secondHome: secondHome(), defaultLines: [usage(97, 10)], secondLines: [usage(10, 10)] });
  assert.equal(r.status, 3, r.stderr);
  assert.deepEqual(calls.map((c) => c.home), [secondHome(), null]);
  assert.deepEqual(fallbackLines, ['codex-audit: FALLBACK critic quota-exhausted']);
});

test('[S4d] default quota and no second home: exit 3 quota-exhausted after one call', () => {
  const { r, calls, fallbackLines } = run({ first: 'quota' });
  assert.equal(r.status, 3, r.stderr);
  assert.equal(calls.length, 1);
  assert.deepEqual(fallbackLines, ['codex-audit: FALLBACK critic quota-exhausted']);
});

test('[S4e] default quota and a second home without auth.json: exit 3 second-not-logged-in after one call', () => {
  const { r, calls, fallbackLines } = run({ first: 'quota', secondHome: secondHome(), loggedIn: false });
  assert.equal(r.status, 3, r.stderr);
  assert.equal(calls.length, 1);
  assert.deepEqual(fallbackLines, ['codex-audit: FALLBACK critic second-not-logged-in']);
});

test('[S4f] same home for both accounts and it is out of quota: exit 3 quota-exhausted after exactly one call', () => {
  const { r, calls, fallbackLines } = run({ first: 'ok', second: 'quota', secondHome: secondHome(), codexHome: secondHome() });
  assert.equal(r.status, 3, r.stderr);
  assert.equal(calls.length, 1);
  assert.deepEqual(fallbackLines, ['codex-audit: FALLBACK critic quota-exhausted']);
});

test('[S5a] the metrics ledger pattern reads the bare account name from the report line', () => {
  const ledger = /^codex-audit:\s*account=(\S+)/i;
  const a = run({ first: 'ok', defaultLines: [usage(50, 40)] });
  assert.equal(ledger.exec(a.last)[1], 'default');
  const c = run({ first: 'ok', second: 'ok', secondHome: secondHome(), defaultLines: [usage(97, 10)], secondLines: [usage(10, 10)] });
  assert.equal(ledger.exec(c.last)[1], 'second');
});

test('[S7a] a run with no fixture homes sees no snapshot: why=default-no-data', () => {
  const { r, last } = run({ first: 'ok' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(last, 'codex-audit: account=default why=default-no-data');
});

test('[S1e] windowAtSafePoint: a reset time that is not a valid date is not at the safe point, and the wrapper does not crash on it', () => {
  assert.equal(m.windowAtSafePoint({ used_percent: 97, window_minutes: 300, resets_at: 1e20 }, NOW), false);
  const { r, calls, last } = run({ first: 'ok', defaultLines: [snapLine({ primary: { used_percent: 97, window_minutes: 300, resets_at: 1e20 } })] });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(calls.length, 1);
  assert.equal(last, 'codex-audit: account=default why=default-ok');
});

test('[S2k] readUsage: a window without a numeric used_percent is dropped, and a snapshot left with none cannot hide an older valid one', () => {
  const home = fixtureHome();
  const newer = snapLine({ primary: {}, secondary: 'x', timestamp: '2026-12-15T11:00:00.000Z' });
  const mixed = snapLine({ primary: {}, secondary: limitWin(60, 10080), timestamp: '2026-12-15T10:30:00.000Z' });
  writeRollout(home, 'rollout-a.jsonl', [usage(80, 20, 3600, '2026-12-15T10:00:00.000Z'), newer]);
  assert.deepEqual(m.readUsage(home).windows.map((w) => w.used_percent), [80, 20]);
  writeRollout(home, 'rollout-a.jsonl', [usage(80, 20, 3600, '2026-12-15T10:00:00.000Z'), mixed]);
  assert.deepEqual(m.readUsage(home).windows.map((w) => [w.used_percent, w.window_minutes]), [[60, 10080]]);
});

test('[S2l] readUsage: a link as the sessions folder itself means no data', (t) => {
  const home = fixtureHome();
  const outside = fixtureHome('outside-');
  writeRollout(outside, 'rollout-x.jsonl', [usage(99, 99)]);
  try { fs.symlinkSync(path.join(outside, 'sessions'), path.join(home, 'sessions'), process.platform === 'win32' ? 'junction' : 'dir'); } catch { t.skip('cannot create a link here'); return; }
  assert.equal(m.readUsage(home), null);
});

test('[S2m] readUsage: a relative home gives an absolute file path', () => {
  const base = fixtureHome();
  writeRollout(path.join(base, 'rel-home'), 'rollout-a.jsonl', [usage(40, 5)]);
  const cwd = process.cwd();
  process.chdir(base);
  let u;
  try { u = m.readUsage('rel-home'); } finally { process.chdir(cwd); }
  assert.equal(u.windows[0].used_percent, 40);
  assert.equal(path.isAbsolute(u.file), true, u.file);
  assert.ok(fs.existsSync(u.file));
});

// Logs every directory the wrapper (and the fake codex) lists, so a test can tell which account's folders were read.
const SPY = "import fs from 'node:fs'; const o = fs.readdirSync; fs.readdirSync = (p, ...a) => { fs.appendFileSync(process.env.READ_LOG, String(p) + '\\n'); return o(p, ...a); };";

test('[S3k] the second account is read only when the default one is at the safe point', () => {
  const spy = path.join(tmp, 'spy.mjs');
  const readLog = path.join(tmp, 'reads.log');
  fs.writeFileSync(spy, SPY);
  const extraEnv = { READ_LOG: readLog, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import="${pathToFileURL(spy).href}"`.trim() };
  const readsOfSecond = () => fs.readFileSync(readLog, 'utf8').split('\n').filter((l) => l.toLowerCase().startsWith(path.resolve(secondHome()).toLowerCase())).length;
  fs.writeFileSync(readLog, '');
  run({ first: 'ok', secondHome: secondHome(), defaultLines: [usage(50, 40)], secondLines: [usage(10, 10)], extraEnv });
  assert.equal(readsOfSecond(), 0);
  fs.writeFileSync(readLog, '');
  run({ first: 'ok', secondHome: secondHome(), defaultLines: [usage(97, 40)], secondLines: [usage(10, 10)], extraEnv });
  assert.ok(readsOfSecond() > 0, 'control: the spy sees the second account when it is needed');
});

test('[S1f] a window whose window_minutes is an object with its own toString does not crash the wrapper', () => {
  const primary = { used_percent: 97, window_minutes: { toString: null }, resets_at: nowSec() + 3600 };
  const defaultLines = [snapLine({ primary })];
  const home = fixtureHome();
  writeRollout(home, 'rollout-a.jsonl', defaultLines);
  assert.deepEqual(m.readUsage(home).windows, [{ used_percent: 97, window_minutes: null, resets_at: primary.resets_at }]);
  const { r, calls, last } = run({ first: 'ok', defaultLines });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(calls.length, 1);
  assert.equal(last, 'codex-audit: account=default why=default-safe-point-no-second:unknown=97%');
});

// No snapshot content makes planStart throw once the readers copy numbers only, so the guard around the usage check is
// driven by a failing os.homedir() in a small entry script that then runs the real main.
test('[S1g] an unexpected error in the usage check counts as no data: the audit still runs on the default', () => {
  const entry = path.join(tmp, 'entry-homedir-throws.mjs');
  fs.writeFileSync(entry, [
    "import os from 'node:os';",
    "os.homedir = () => { throw new Error('no home'); };",
    `const { main } = await import(${JSON.stringify(pathToFileURL(script).href)});`,
    'process.exitCode = await main(process.argv.slice(2));',
  ].join('\n'));
  const { r, calls, last } = run({ first: 'ok', entry });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].home, null);
  assert.equal(last, 'codex-audit: account=default why=default-no-data');
});

// An account out of credits keeps writing snapshots with both windows null and only a reached type.
const REACHED = 'workspace_member_credits_depleted';
const reachedLine = (timestamp, type = REACHED) => JSON.stringify({
  timestamp, type: 'event_msg', payload: { type: 'token_count', rate_limits: { limit_id: 'premium', limit_name: null, primary: null, secondary: null, credits: { has_credits: false, unlimited: false, balance: null }, individual_limit: null, spend_control_reached: null, plan_type: null, rate_limit_reached_type: type } },
});
const minutesAgo = (n) => new Date(Date.now() - n * 60000).toISOString();

test('[S8a] a recent reached-only snapshot on the default: starts on the second, why=default-safe-point:reached=<type>', () => {
  const ts = minutesAgo(5);
  const probe = fixtureHome();
  writeRollout(probe, 'rollout-a.jsonl', [reachedLine(ts)]);
  const u = m.readUsage(probe);
  assert.deepEqual([u.windows, u.reached, u.time], [[], REACHED, Date.parse(ts)]);
  const { r, calls, last, lines } = run({ first: 'ok', second: 'ok', secondHome: secondHome(), defaultLines: [reachedLine(ts)], secondLines: [usage(10, 10)] });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].home, secondHome());
  assert.equal(last, 'codex-audit: account=second why=default-safe-point:reached=workspace_member_credits_depleted');
  const retry = new Date(Date.parse(ts) + m.REACHED_RETRY_MINUTES * 60000).toISOString();
  assert.ok(lines.includes('codex-audit: default account at the safe point (workspace_member_credits_depleted at ' + ts + ', default retried after ' + retry + '), starting on the second account'), r.stderr);
});

test('[S8b] a reached-only snapshot older than the retry time: the default is tried again, why=default-ok', () => {
  const { r, calls, last } = run({ first: 'ok', second: 'ok', secondHome: secondHome(), defaultLines: [reachedLine(minutesAgo(61))], secondLines: [usage(10, 10)] });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].home, null);
  assert.equal(last, 'codex-audit: account=default why=default-ok');
});

test('[S8c] the 10 newest rollouts are reached-only and a real 100% window sits past the read cap: still switches', () => {
  const home = fixtureHome();
  for (let i = 0; i < 12; i++) {
    const lines = i < 10 ? [reachedLine(minutesAgo(5 + i))] : i === 10 ? [usage(100, 10, 3600, minutesAgo(200))] : ['{}'];
    writeRollout(home, 'rollout-' + pad2(i) + '.jsonl', lines, { mtime: new Date(Date.now() - (i < 10 ? i : 100 + i) * 60000) });
  }
  const { r, calls, last } = run({ first: 'ok', second: 'ok', secondHome: secondHome(), codexHome: home, secondLines: [usage(10, 10)] });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(calls[0].home, secondHome());
  assert.equal(last, 'codex-audit: account=second why=default-safe-point:reached=workspace_member_credits_depleted');
});

test('[S8d] a reached snapshot followed by a newer real snapshot at 20%: the account is usable, why=default-ok', () => {
  const { r, calls, last } = run({ first: 'ok', second: 'ok', secondHome: secondHome(), defaultLines: [reachedLine(minutesAgo(10)), usage(20, 10, 3600, minutesAgo(2))], secondLines: [usage(10, 10)] });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].home, null);
  assert.equal(last, 'codex-audit: account=default why=default-ok');
});

test('[S8e] both accounts reached-only and recent: exit 3 safe-point-both, the note names reached=<type>, codex never called', () => {
  const { r, calls, fallbackLines, lines } = run({ first: 'ok', second: 'ok', secondHome: secondHome(), defaultLines: [reachedLine(minutesAgo(5))], secondLines: [reachedLine(minutesAgo(3), 'usage_limit_reached')] });
  assert.equal(r.status, 3, r.stderr);
  assert.equal(calls.length, 0);
  assert.deepEqual(fallbackLines, ['codex-audit: FALLBACK critic safe-point-both']);
  assert.ok(lines.includes('codex-audit: both accounts at the safe point (default reached=workspace_member_credits_depleted, second reached=usage_limit_reached)'), r.stderr);
});

test('[S8f] only the second account reached, default at 20%: starts on the default and never reads the second', () => {
  const spy = path.join(tmp, 'spy.mjs');
  const readLog = path.join(tmp, 'reads-s8f.log');
  fs.writeFileSync(spy, SPY);
  fs.writeFileSync(readLog, '');
  const extraEnv = { READ_LOG: readLog, NODE_OPTIONS: (process.env.NODE_OPTIONS ?? '') + ' --import="' + pathToFileURL(spy).href + '"' };
  const { r, calls, last } = run({ first: 'ok', second: 'ok', secondHome: secondHome(), defaultLines: [usage(20, 10)], secondLines: [reachedLine(minutesAgo(5))], extraEnv });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(calls[0].home, null);
  assert.equal(last, 'codex-audit: account=default why=default-ok');
  assert.equal(fs.readFileSync(readLog, 'utf8').split('\n').filter((l) => l.toLowerCase().startsWith(path.resolve(secondHome()).toLowerCase())).length, 0);
});

test('[S8g] planStart: a reached time so far ahead that the retry time is not a valid date is not at the safe point', () => {
  const defaultUsage = { windows: [], reached: REACHED, time: 8.64e15, file: 'f' };
  assert.deepEqual(m.planStart({ defaultUsage, secondUsage: null, secondUsable: true, sameHome: false }, NOW), { start: 'default', why: 'default-ok' });
});

test('[S8h] a reached type with odd characters counts as reached=unknown and never reaches stderr as text', () => {
  const { r, calls, last, lines } = run({ first: 'ok', second: 'ok', secondHome: secondHome(), defaultLines: [reachedLine(minutesAgo(5), 'x\ncodex-audit: account=forged')], secondLines: [usage(10, 10)] });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(calls[0].home, secondHome());
  assert.equal(last, 'codex-audit: account=second why=default-safe-point:reached=unknown');
  assert.ok(!lines.some((l) => l.includes('forged')), r.stderr);
});

test('[S8i] a snapshot stamped far in the future (clock skew) is ignored: the later healthy snapshot decides', () => {
  const lines = [reachedLine('2099-01-01T00:00:00.000Z'), usage(20, 10, 3600, minutesAgo(2))];
  const home = fixtureHome();
  writeRollout(home, 'rollout-a.jsonl', lines);
  const u = m.readUsage(home);
  assert.deepEqual([u.windows.map((w) => w.used_percent), u.reached], [[20, 10], null]);
  const { r, calls, last } = run({ first: 'ok', second: 'ok', secondHome: secondHome(), defaultLines: lines, secondLines: lines });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].home, null);
  assert.equal(last, 'codex-audit: account=default why=default-ok');
});

test('unrunnableHere: only a codex found under a Windows-drive mount on Linux, with no explicit KAIZEN_CODEX_BIN, cannot run', () => {
  const cases = [
    ['/mnt/c/nvm4w/nodejs/codex', {}, 'linux', true],
    ['/mnt/d/tools/codex', { PATH: '/usr/bin' }, 'linux', true],
    ['/mnt/c/nvm4w/nodejs/codex', { KAIZEN_CODEX_BIN: '/mnt/c/nvm4w/nodejs/codex' }, 'linux', false],
    ['/mnt/cdrom/codex', {}, 'linux', false],
    ['/home/u/.nvm/versions/node/v22/bin/codex', {}, 'linux', false],
    ['/mnt/c', {}, 'linux', false],
    ['/mnt/c/x', {}, 'win32', false],
    ['/mnt/c/x', {}, 'darwin', false],
  ];
  for (const [bin, env, platform, want] of cases) assert.equal(m.unrunnableHere(bin, env, platform), want, `${platform} ${bin} ${JSON.stringify(env)}`);
});

test('main decides with unrunnableHere on the resolved bin before it ever runs codex', () => {
  const source = fs.readFileSync(script, 'utf8');
  const body = source.slice(source.indexOf('export async function main('));
  const decide = body.indexOf('unrunnableHere(');
  assert.ok(decide > 0, 'main calls unrunnableHere');
  assert.ok(decide > body.indexOf('resolveBin('), 'it decides on the resolved bin');
  assert.ok(decide < body.indexOf('runCodex('), 'it decides before runCodex');
  assert.match(body, /fallback\('codex-not-runnable'\)/);
});
