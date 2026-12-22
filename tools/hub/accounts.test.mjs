import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { accounts, fixedReason, identityHashes } from './accounts.mjs';

// Nothing here starts claude: `deps.run` is a fake that answers `claude auth status` from a table keyed by the config dir of the call.
const HOME = 'C:\\Users\\Tester';
const WORKER = `${HOME}\\.claude-worker`;
const MAIN = `${HOME}\\.claude`;
const MAIN_EMAIL = 'main.person@example.test';
const WORKER_EMAIL = 'worker.person@example.test';
const ORG = 'org-secret-id-42';
const TOKEN = 'tok-secret-value-99';

const status = (o = {}) => JSON.stringify({ loggedIn: true, email: 'someone@example.test', orgId: ORG, orgName: 'Secret Org', token: TOKEN, configDirectory: MAIN, ...o });

// `answers.main` and `answers.worker` are stdout strings (or functions of the call); the worker call is the one whose env names `workerDir`.
function fake({ main, worker, workerDir = WORKER, env = {}, code = 0 }) {
  const calls = [];
  const deps = {
    homeDir: HOME,
    env,
    run: async (file, args, opts) => {
      calls.push({ file, args, env: opts?.env });
      const which = opts?.env?.CLAUDE_CONFIG_DIR === workerDir ? worker : main;
      const out = typeof which === 'function' ? which(opts) : which;
      if (out instanceof Error) throw out;
      return { code, stdout: out };
    },
  };
  return { deps, calls };
}
const okMain = (o) => status({ email: MAIN_EMAIL, configDirectory: MAIN, ...o });
const okWorker = (o) => status({ email: WORKER_EMAIL, configDirectory: WORKER, ...o });
const check = (f, workerDir = WORKER) => accounts({ workerDir, deps: f.deps });

test('1 both logged in with different identities and the right config dirs: OK, two calls (main first, then worker with the override)', async () => {
  const f = fake({ main: okMain(), worker: okWorker() });
  const r = await check(f);
  assert.deepEqual(r, { ok: true, line: 'ACCOUNTS OK worker=loggedIn main=loggedIn distinct=yes' });
  assert.equal(f.calls.length, 2);
  for (const c of f.calls) assert.deepEqual([c.file, c.args], ['claude', ['auth', 'status']]);
  assert.equal(f.calls[0].env.CLAUDE_CONFIG_DIR, undefined, 'the main run has no override');
  assert.equal(f.calls[1].env.CLAUDE_CONFIG_DIR, WORKER);
});

test('2 each failure reason', async () => {
  const cases = [
    ['worker logged out', { main: okMain(), worker: okWorker({ loggedIn: false }) }],
    ['main logged out', { main: okMain({ loggedIn: false }), worker: okWorker() }],
    ['worker logged out', { main: okMain({ loggedIn: false }), worker: okWorker({ loggedIn: false }) }],
    ['identity missing', { main: okMain({ email: undefined }), worker: okWorker() }],
    ['identity missing', { main: okMain(), worker: okWorker({ email: '' }) }],
    ['identity missing', { main: okMain(), worker: okWorker({ email: 42 }) }],
    ['same identity', { main: okMain({ email: 'same@example.test' }), worker: okWorker({ email: 'same@example.test' }) }],
    ['same config dir', { main: okMain({ configDirectory: MAIN }), worker: okWorker({ configDirectory: MAIN }) }],
    ['wrong config dir', { main: okMain(), worker: okWorker({ configDirectory: `${HOME}\\.claude-other` }) }],
    ['wrong config dir', { main: okMain({ configDirectory: `${HOME}\\elsewhere` }), worker: okWorker() }],
    ['bad output (main: not JSON)', { main: 'not json', worker: okWorker() }],
    ['bad output (worker: not JSON)', { main: okMain(), worker: '' }],
    ['bad output (worker: field missing)', { main: okMain(), worker: '[]' }],
    ['bad output (worker: field missing)', { main: okMain(), worker: 'null' }],
    ['bad output (worker: field missing)', { main: okMain(), worker: JSON.stringify({ email: WORKER_EMAIL }) }],
    ['bad output (main: field missing)', { main: okMain({ configDirectory: undefined }), worker: okWorker() }],
    ['bad output (worker: field missing)', { main: okMain(), worker: okWorker({ configDirectory: 7 }) }],
    ['bad output (main: failed)', { main: new Error('spawn claude ENOENT'), worker: okWorker() }],
    ['bad output (main: not found)', { main: Object.assign(new Error('x'), { code: 'ENOENT' }), worker: okWorker() }],
    ['bad output (worker: timed out)', { main: okMain(), worker: Object.assign(new Error('x'), { code: 'ETIMEDOUT' }) }],
  ];
  for (const [reason, answers] of cases) {
    const r = await check(fake(answers));
    assert.deepEqual(r, { ok: false, reason, line: `ACCOUNTS FAIL ${reason}` }, `${reason}: ${JSON.stringify(answers)}`);
  }
});

test('3 a logged out profile still answers JSON with a non-zero exit code and is reported as logged out, not as bad output', async () => {
  const f = fake({ main: okMain(), worker: okWorker({ loggedIn: false }) });
  f.deps.run = async (file, args, opts) => (opts.env.CLAUDE_CONFIG_DIR === undefined ? { code: 0, stdout: okMain() } : { code: 1, stdout: okWorker({ loggedIn: false }) });
  assert.equal((await check(f)).reason, 'worker logged out');
  // only the logged-out profile exits non-zero here
  const g = fake({ main: okMain({ loggedIn: false }), worker: okWorker() });
  g.deps.run = async (file, args, opts) => (opts.env.CLAUDE_CONFIG_DIR === undefined ? { code: 1, stdout: okMain({ loggedIn: false }) } : { code: 0, stdout: okWorker() });
  assert.equal((await check(g)).reason, 'main logged out');
});

test('3b a run that exits non-zero can never authorize: logged-in JSON with a non-zero exit is bad output, for each profile', async () => {
  const mainFails = fake({ main: okMain(), worker: okWorker() });
  mainFails.deps.run = async (file, args, opts) => ({ code: opts.env.CLAUDE_CONFIG_DIR === undefined ? 1 : 0, stdout: opts.env.CLAUDE_CONFIG_DIR === undefined ? okMain() : okWorker() });
  assert.equal((await check(mainFails)).reason, 'bad output (main: failed)');
  const workerFails = fake({ main: okMain(), worker: okWorker() });
  workerFails.deps.run = async (file, args, opts) => ({ code: opts.env.CLAUDE_CONFIG_DIR === undefined ? 0 : 3, stdout: opts.env.CLAUDE_CONFIG_DIR === undefined ? okMain() : okWorker() });
  assert.equal((await check(workerFails)).reason, 'bad output (worker: failed)');
  // no exit code at all (killed by a signal) is not zero either, and unreadable output after a failure is a failure, not "not JSON"
  const killed = fake({ main: okMain(), worker: okWorker() });
  killed.deps.run = async (file, args, opts) => (opts.env.CLAUDE_CONFIG_DIR === undefined ? { code: null, stdout: okMain() } : { code: 0, stdout: okWorker() });
  assert.equal((await check(killed)).reason, 'bad output (main: failed)');
  assert.equal((await check(fake({ main: 'oops', worker: okWorker(), code: 1 }))).reason, 'bad output (main: failed)');
});

test('4 the same identity is found by the hash of the address, case and spaces ignored', async () => {
  const f = fake({ main: okMain({ email: 'Same@Example.test' }), worker: okWorker({ email: ' same@example.TEST ' }) });
  assert.equal((await check(f)).reason, 'same identity');
});

test('5 config dirs compare after case folding and backslash = slash, also with a trailing separator', async () => {
  const f = fake({ main: okMain({ configDirectory: 'c:/users/tester/.CLAUDE/' }), worker: okWorker({ configDirectory: 'C:/USERS/TESTER/.claude-worker' }) });
  assert.equal((await check(f)).ok, true);
});

test('6 the output never holds an email, an org, a token or a hash', async () => {
  const hash = (e) => crypto.createHash('sha256').update(e).digest('hex');
  for (const answers of [
    { main: okMain(), worker: okWorker() },
    { main: okMain({ email: 'same@example.test' }), worker: okWorker({ email: 'same@example.test' }) },
    { main: okMain({ loggedIn: false }), worker: okWorker() },
    { main: okMain(), worker: okWorker({ configDirectory: MAIN }) },
    { main: `${MAIN_EMAIL} ${TOKEN} garbage`, worker: okWorker() },
    { main: new Error(`boom ${MAIN_EMAIL} ${TOKEN}`), worker: okWorker() },
  ]) {
    const r = await check(fake(answers));
    const text = JSON.stringify(r);
    for (const secret of [MAIN_EMAIL, WORKER_EMAIL, 'someone@example.test', ORG, 'Secret Org', TOKEN, hash(MAIN_EMAIL), hash(WORKER_EMAIL)]) {
      assert.equal(text.includes(secret), false, `${secret} leaked in ${text}`);
    }
    assert.deepEqual(Object.keys(r).sort(), r.ok ? ['line', 'ok'] : ['line', 'ok', 'reason']);
  }
});

test('7 an inherited CLAUDE_CONFIG_DIR is replaced for the worker run and, in any letter case, is the main profile for the main run', async () => {
  const inherited = `${HOME}\\custom-main`;
  const f = fake({ main: okMain({ configDirectory: inherited }), worker: okWorker(), env: { Claude_Config_Dir: inherited, KEEP: 'yes' } });
  const r = await check(f);
  assert.equal(r.ok, true, r.line);
  assert.equal(f.calls[0].env.Claude_Config_Dir, inherited, 'the main run keeps what the launcher has');
  assert.equal(f.calls[0].env.KEEP, 'yes');
  const workerEnv = f.calls[1].env;
  assert.equal(workerEnv.CLAUDE_CONFIG_DIR, WORKER);
  assert.deepEqual(Object.keys(workerEnv).filter((k) => /^claude_config_dir$/i.test(k)), ['CLAUDE_CONFIG_DIR'], 'no second spelling of the variable survives');
  assert.equal(workerEnv.KEEP, 'yes');
  // with the inherited dir set, the default <home>/.claude is no longer the expected main dir
  const g = fake({ main: okMain({ configDirectory: MAIN }), worker: okWorker(), env: { CLAUDE_CONFIG_DIR: inherited } });
  assert.equal((await check(g)).reason, 'wrong config dir');
  // an empty override means the default
  const h = fake({ main: okMain(), worker: okWorker(), env: { CLAUDE_CONFIG_DIR: '' } });
  assert.equal((await check(h)).ok, true);
});

test('8 an inherited override that is the worker folder itself is the same identity and the same dir, never OK', async () => {
  const f = fake({ main: okWorker(), worker: okWorker(), env: { CLAUDE_CONFIG_DIR: WORKER } });
  assert.equal((await check(f)).ok, false);
});

test('9 no cache: a login that changes between two calls fails the second', async () => {
  let second = false;
  const f = fake({ main: () => okMain(), worker: () => (second ? okWorker({ email: MAIN_EMAIL }) : okWorker()) });
  assert.equal((await check(f)).ok, true);
  second = true;
  assert.equal((await check(f)).reason, 'same identity');
  assert.equal(f.calls.length, 4, 'every call runs claude twice');
});

test('10 two different worker dirs are each checked against their own dir', async () => {
  const other = 'D:\\profiles\\second';
  // the main run (no override) answers as the main profile; any worker run answers for the profile at `reportedDir`
  const world = (reportedDir) => ({
    homeDir: HOME,
    env: {},
    run: async (file, args, opts) => ({ code: 0, stdout: opts.env.CLAUDE_CONFIG_DIR === undefined ? okMain() : okWorker({ configDirectory: reportedDir }) }),
  });
  assert.equal((await accounts({ workerDir: WORKER, deps: world(WORKER) })).ok, true);
  assert.equal((await accounts({ workerDir: other, deps: world(WORKER) })).reason, 'wrong config dir');
  assert.equal((await accounts({ workerDir: other, deps: world(other) })).ok, true);
  assert.equal((await accounts({ workerDir: WORKER, deps: world(other) })).reason, 'wrong config dir');
});

test('11 a missing workerDir or home is bad output, not a crash', async () => {
  const f = fake({ main: okMain(), worker: okWorker() });
  assert.equal((await accounts({ workerDir: undefined, deps: f.deps })).reason, 'bad output');
  assert.equal(f.calls.length, 0, 'claude is not run without a worker dir');
});

test('12 fixedReason keeps the fixed reasons and turns anything else into bad output', () => {
  for (const reason of ['worker logged out', 'main logged out', 'identity missing', 'same identity', 'same config dir', 'wrong config dir', 'bad output', 'bad output (main: not found)', 'bad output (worker: field missing)']) assert.equal(fixedReason(reason), reason);
  for (const reason of [`same identity ${MAIN_EMAIL}`, `bad output (main: ${MAIN_EMAIL})`, 'bad output (other: failed)', '', undefined, null, 7, {}, 'ACCOUNTS FAIL same identity']) assert.equal(fixedReason(reason), 'bad output');
});

// ---- the real runner, against a fake claude script run by node (never the installed claude) ----
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-accounts-'));
test.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
const FAKE = path.join(scratch, 'fake-claude.mjs');
fs.writeFileSync(FAKE, [
  "if (process.argv[2] !== 'auth' || process.argv[3] !== 'status') process.exit(9);",
  'const e = process.env;',
  'if (e.FAKE_STDERR) process.stderr.write(e.FAKE_STDERR);',
  'if (e.FAKE_SLEEP) await new Promise((r) => setTimeout(r, Number(e.FAKE_SLEEP)));',
  'process.stdout.write(e.CLAUDE_CONFIG_DIR ? e.FAKE_WORKER : e.FAKE_MAIN);',
  'process.exitCode = Number(e.FAKE_EXIT ?? 0);',
  '',
].join('\n'));
const realHome = path.join(scratch, 'home');
fs.mkdirSync(realHome);
const realMain = (o) => status({ email: MAIN_EMAIL, configDirectory: path.join(realHome, '.claude'), ...o });
const realWorker = (o) => status({ email: WORKER_EMAIL, configDirectory: path.join(realHome, '.claude-worker'), ...o });
// The environment of the check: this process's, minus every Claude variable (a config dir override, or the markers of the session the
// tests run in), plus what the fake script answers.
function realDeps(extra = {}, fakeEnv = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^claude/i.test(k)));
  Object.assign(env, { FAKE_MAIN: realMain(), FAKE_WORKER: realWorker(), ...fakeEnv });
  return { homeDir: realHome, env, claudeExe: process.execPath, claudeArgs: [FAKE], ...extra };
}
const realCheck = (deps) => accounts({ workerDir: path.join(realHome, '.claude-worker'), deps });

test('13 real runner: the fake claude answers both profiles and the check is OK', async () => {
  assert.deepEqual(await realCheck(realDeps()), { ok: true, line: 'ACCOUNTS OK worker=loggedIn main=loggedIn distinct=yes' });
});

test('14 real runner: a non-zero exit, a timeout and a missing executable are fixed bad output words', async () => {
  assert.equal((await realCheck(realDeps({}, { FAKE_EXIT: '1' }))).reason, 'bad output (main: failed)');
  assert.equal((await realCheck(realDeps({}, { FAKE_EXIT: '1', FAKE_MAIN: realMain({ loggedIn: false }), FAKE_WORKER: realWorker({ loggedIn: false }) }))).reason, 'worker logged out');
  const slow = await realCheck(realDeps({ accountsTimeoutMs: 300 }, { FAKE_SLEEP: '5000' }));
  assert.equal(slow.reason, 'bad output (main: timed out)');
  assert.equal((await realCheck(realDeps({ claudeExe: path.join(scratch, 'no-such-claude.exe'), claudeArgs: [] }))).reason, 'bad output (main: not found)');
  assert.equal((await realCheck(realDeps({}, { FAKE_MAIN: 'plain text' }))).reason, 'bad output (main: not JSON)');
});

test('15 real runner: stderr and stdout of claude never reach the result', async () => {
  const r = await realCheck(realDeps({}, { FAKE_STDERR: `${MAIN_EMAIL} ${TOKEN}`, FAKE_EXIT: '1' }));
  assert.equal(r.ok, false);
  const text = JSON.stringify(r);
  for (const secret of [MAIN_EMAIL, WORKER_EMAIL, TOKEN, ORG]) assert.equal(text.includes(secret), false, text);
});

test('16 real runner: a claude planted in the working folder is not run (no shell, own cwd, current folder out of the exe search)', { skip: process.platform !== 'win32' }, async () => {
  const planted = path.join(scratch, 'planted');
  fs.mkdirSync(path.join(planted, 'empty'), { recursive: true });
  const marker = path.join(planted, 'ran.txt');
  fs.copyFileSync(process.execPath, path.join(planted, 'claude.exe'));
  fs.writeFileSync(path.join(planted, 'claude.cmd'), `@echo ran> "${marker}"\r\n`);
  fs.writeFileSync(path.join(planted, 'mark.cjs'), `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran');`);
  const deps = realDeps({ homeDir: planted, claudeExe: undefined, claudeArgs: undefined }, { NODE_OPTIONS: `--require ${path.join(planted, 'mark.cjs').replace(/\\/g, '/')}` });
  // A shell may spell the inherited variable `Path`: every spelling goes, so only the empty folder is searched.
  for (const k of Object.keys(deps.env)) if (/^path$/i.test(k)) delete deps.env[k];
  deps.env.PATH = path.join(planted, 'empty');
  const before = process.cwd();
  try {
    process.chdir(planted);
    assert.equal((await realCheck(deps)).reason, 'bad output (main: not found)');
  } finally {
    process.chdir(before);
  }
  assert.equal(fs.existsSync(marker), false, 'the planted claude ran');
});

test('17 identityHashes returns only the two SHA-256 hashes when the check passes, and null otherwise', async () => {
  const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
  const f = fake({ main: okMain(), worker: okWorker() });
  const r = await identityHashes({ workerDir: WORKER, deps: f.deps });
  assert.deepEqual(r, { worker: sha(WORKER_EMAIL), main: sha(MAIN_EMAIL) });
  assert.deepEqual(Object.keys(r).sort(), ['main', 'worker']);
  const same = fake({ main: okMain({ email: 'same@example.test' }), worker: okWorker({ email: 'same@example.test' }) });
  assert.equal(await identityHashes({ workerDir: WORKER, deps: same.deps }), null);
  const out = fake({ main: okMain(), worker: okWorker({ loggedIn: false }) });
  assert.equal(await identityHashes({ workerDir: WORKER, deps: out.deps }), null);
  assert.equal(await identityHashes({ workerDir: '', deps: f.deps }), null);
});

// ---- executable resolution and process-tree kill of the real runner ----
const win = process.platform === 'win32';
const CLAUDE_FILE = win ? 'claude.exe' : 'claude';
// A stand-in claude: a copy of node (Windows) or a link to it (POSIX) that runs the fake script passed through `claudeArgs`.
function plantClaude(dir, name = CLAUDE_FILE) {
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, name);
  if (win) fs.copyFileSync(process.execPath, target);
  else fs.symlinkSync(process.execPath, target);
  return target;
}
// The check's environment with its search path replaced (any letter case of the variable name is removed first).
function pathDeps(entries, fakeEnv = {}, extra = {}) {
  const deps = realDeps({ claudeExe: undefined, ...extra }, fakeEnv);
  for (const k of Object.keys(deps.env)) if (/^path$/i.test(k)) delete deps.env[k];
  deps.env.PATH = entries.join(path.delimiter);
  deps.claudeArgs = [FAKE];
  return deps;
}
const NOT_FOUND = 'bad output (main: not found)';

test('18 real runner: a claude reachable only through a relative PATH entry is never run', async () => {
  // The run starts in the home folder, so a relative entry would resolve there: that folder holds the planted claude.
  const base = path.join(scratch, 'rel18');
  const work = path.join(base, 'work');
  plantClaude(base);
  plantClaude(work);
  plantClaude(path.join(work, 'bin'));
  const answers = { FAKE_MAIN: status({ email: MAIN_EMAIL, configDirectory: path.join(work, '.claude') }), FAKE_WORKER: status({ email: WORKER_EMAIL, configDirectory: path.join(work, '.claude-worker') }) };
  const planted = (entries) => accounts({ workerDir: path.join(work, '.claude-worker'), deps: pathDeps(entries, answers, { homeDir: work }) });
  const before = process.cwd();
  try {
    process.chdir(work);
    for (const entries of [['.'], [''], ['', ''], ['..'], ['bin'], [`.${path.sep}bin`], ['.', '', '..', 'bin']]) {
      assert.equal((await planted(entries)).reason, NOT_FOUND, JSON.stringify(entries));
    }
    // a drive-relative or root-relative entry is not absolute either
    if (win) {
      for (const entries of [['C:bin'], ['\\bin']]) assert.equal((await planted(entries)).reason, NOT_FOUND, JSON.stringify(entries));
    }
  } finally {
    process.chdir(before);
  }
});

test('19 real runner: claude is resolved over the absolute PATH entries only, in order, and the relative ones are skipped', async () => {
  const dir = path.join(scratch, 'abs19');
  const empty = path.join(scratch, 'abs19-empty');
  fs.mkdirSync(empty, { recursive: true });
  plantClaude(dir);
  const work = path.join(scratch, 'rel19');
  fs.mkdirSync(work, { recursive: true });
  const before = process.cwd();
  try {
    process.chdir(work);
    assert.deepEqual(await realCheck(pathDeps([dir])), { ok: true, line: 'ACCOUNTS OK worker=loggedIn main=loggedIn distinct=yes' });
    assert.equal((await realCheck(pathDeps(['.', '', empty, dir]))).ok, true);
    assert.equal((await realCheck(pathDeps([empty]))).reason, NOT_FOUND);
    assert.equal((await realCheck(pathDeps([]))).reason, NOT_FOUND);
  } finally {
    process.chdir(before);
  }
});

test('20 real runner: the default executable is looked up by name, never as a path, and a missing PATH finds nothing', async () => {
  const dir = path.join(scratch, 'abs20');
  const target = plantClaude(dir, win ? 'other.exe' : 'other');
  assert.equal((await realCheck(pathDeps([dir], {}, { claudeExe: 'other' }))).ok, true, 'a bare name is resolved over PATH');
  assert.equal((await realCheck(pathDeps([dir], {}, { claudeExe: `.${path.sep}other` }))).reason, NOT_FOUND, 'a relative path is not resolved');
  assert.equal((await realCheck(pathDeps([], {}, { claudeExe: target }))).ok, true, 'an absolute path is used as given');
  const noPath = realDeps({ claudeExe: undefined, claudeArgs: [FAKE] });
  for (const k of Object.keys(noPath.env)) if (/^path$/i.test(k)) delete noPath.env[k];
  assert.equal((await realCheck(noPath)).reason, NOT_FOUND);
});

test('21 real runner: Windows follows PATHEXT order and skips a .cmd or .bat hit, which needs a shell', { skip: !win }, async () => {
  const npmOnly = path.join(scratch, 'ext21-npm');
  fs.mkdirSync(npmOnly, { recursive: true });
  fs.writeFileSync(path.join(npmOnly, 'claude.cmd'), '@exit 0\r\n');
  assert.equal((await realCheck(pathDeps([npmOnly], { PATHEXT: '.EXE;.CMD' }))).reason, NOT_FOUND, 'only a script: nothing to run');
  fs.writeFileSync(path.join(npmOnly, 'claude.bat'), '@exit 0\r\n');
  assert.equal((await realCheck(pathDeps([npmOnly], { PATHEXT: '.BAT;.CMD;.EXE' }))).reason, NOT_FOUND);
  const dir = path.join(scratch, 'ext21');
  plantClaude(dir);
  assert.equal((await realCheck(pathDeps([npmOnly, dir], { PATHEXT: '.CMD;.EXE' }))).ok, true, 'the search goes on to a later folder');
  // the order still counts among the files that can start: the empty .com cannot
  fs.writeFileSync(path.join(dir, 'claude.com'), '');
  assert.equal((await realCheck(pathDeps([dir], { PATHEXT: '.EXE;.COM' }))).ok, true, '.exe first runs the exe');
  assert.equal((await realCheck(pathDeps([dir], { PATHEXT: '.COM;.EXE' }))).reason, 'bad output (main: failed)', '.com first picks it');
});

test('22 real runner: POSIX needs the executable bit', { skip: win }, async () => {
  const first = path.join(scratch, 'x22-first');
  const second = path.join(scratch, 'x22-second');
  fs.mkdirSync(first, { recursive: true });
  fs.writeFileSync(path.join(first, 'claude'), '#!/bin/sh\nexit 0\n', { mode: 0o644 });
  plantClaude(second);
  assert.equal((await realCheck(pathDeps([first, second]))).ok, true, 'the non-executable file is skipped');
  assert.equal((await realCheck(pathDeps([first]))).reason, NOT_FOUND);
});

test('23 real runner: a timeout kills the whole process tree of the run and never authorizes', async () => {
  const grand = path.join(scratch, 'grandparent.mjs');
  fs.writeFileSync(grand, [
    "import { spawn } from 'node:child_process';",
    "import fs from 'node:fs';",
    // On Windows a plain child can die with its parent; a detached one survives it unless the whole tree is killed.
  "const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', detached: process.platform === 'win32' });",
    'child.unref();',
    'fs.writeFileSync(process.env.FAKE_PIDFILE, String(child.pid));',
    'await new Promise((r) => setTimeout(r, 60000));',
    '',
  ].join('\n'));
  const pidFile = path.join(scratch, 'grandchild.pid');
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  let pid;
  try {
    const r = await realCheck(realDeps({ accountsTimeoutMs: 3000, claudeArgs: [grand] }, { FAKE_PIDFILE: pidFile }));
    assert.deepEqual(r, { ok: false, reason: 'bad output (main: timed out)', line: 'ACCOUNTS FAIL bad output (main: timed out)' });
    pid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.ok(pid > 0, 'the grandchild was started');
    for (let i = 0; i < 30 && alive(pid); i++) await new Promise((r2) => setTimeout(r2, 100));
    assert.equal(alive(pid), false, 'the grandchild is still running after the timeout');
  } finally {
    if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
  }
});

test('24 real runner: an orphan that keeps the output pipe open does not keep the process alive after the timeout', async () => {
  // The fake claude answers, exits 0 and leaves a detached grandchild holding its stdout: no tree kill can reach that one.
  const orphan = path.join(scratch, 'orphan.mjs');
  fs.writeFileSync(orphan, [
    "import { spawn } from 'node:child_process';",
    "import fs from 'node:fs';",
    // Its working folder is outside the scratch folder, which it would otherwise keep from being removed.
    `const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { cwd: ${JSON.stringify(os.tmpdir())}, stdio: ['ignore', 'inherit', 'ignore'], detached: true });`,
    'child.unref();',
    'fs.writeFileSync(process.env.FAKE_PIDFILE, String(child.pid));',
    'process.stdout.write(process.env.FAKE_MAIN);',
    '',
  ].join('\n'));
  // The check runs in a node process of its own, so its exit shows whether anything still holds its event loop.
  const caller = path.join(scratch, 'caller.mjs');
  fs.writeFileSync(caller, [
    `import { accounts } from ${JSON.stringify(new URL('./accounts.mjs', import.meta.url).href)};`,
    'const [workerDir, homeDir, script] = process.argv.slice(2);',
    'const r = await accounts({ workerDir, deps: { homeDir, env: process.env, claudeExe: process.execPath, claudeArgs: [script], accountsTimeoutMs: 1000 } });',
    'process.stdout.write(r.line);',
    '',
  ].join('\n'));
  const pidFile = path.join(scratch, 'orphan.pid');
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const { env } = realDeps({}, { FAKE_PIDFILE: pidFile });
  try {
    const started = Date.now();
    const child = spawn(process.execPath, [caller, path.join(realHome, '.claude-worker'), realHome, orphan], { env, stdio: ['ignore', 'pipe', 'ignore'] });
    let line = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { line += chunk; });
    await once(child, 'close');
    const elapsed = Date.now() - started;
    assert.equal(line, 'ACCOUNTS FAIL bad output (main: timed out)');
    assert.ok(elapsed < 4000, `the process took ${elapsed} ms to exit`);
  } finally {
    const pid = fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, 'utf8')) : 0;
    if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
    for (let i = 0; i < 30 && pid && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
  }
});

test('25 real runner: a root-relative PATH entry (no drive) is never searched, even when it names a folder holding claude', { skip: !win }, async () => {
  const dir = path.join(scratch, 'root25');
  plantClaude(dir);
  const rootRelative = dir.slice(path.parse(dir).root.length - 1); // `\Users\...\root25`, resolved against the current drive
  assert.equal(fs.existsSync(rootRelative), true, 'the entry must point at the planted folder');
  assert.equal((await realCheck(pathDeps([rootRelative]))).reason, NOT_FOUND);
});

test('26 real runner: a relative executable path is refused even when it would resolve to a real file', async () => {
  const dir = path.join(scratch, 'exe26');
  const name = win ? 'other.exe' : 'other';
  plantClaude(dir, name);
  const before = process.cwd();
  try {
    process.chdir(dir);
    const deps = pathDeps([], {}, { claudeExe: `.${path.sep}${name}`, homeDir: dir });
    assert.equal((await accounts({ workerDir: path.join(dir, '.claude-worker'), deps })).reason, NOT_FOUND);
  } finally {
    process.chdir(before);
  }
});

test('27 real runner: the first absolute PATH entry holding claude wins', async () => {
  const good = path.join(scratch, 'first27-good');
  const broken = path.join(scratch, 'first27-broken');
  plantClaude(good);
  fs.mkdirSync(broken, { recursive: true });
  fs.writeFileSync(path.join(broken, CLAUDE_FILE), '', { mode: 0o755 }); // an empty file cannot start
  assert.equal((await realCheck(pathDeps([good, broken]))).ok, true, 'good first');
  assert.equal((await realCheck(pathDeps([broken, good]))).reason, 'bad output (main: failed)', 'broken first');
});

test('28 real runner: on Windows the search path is found under any spelling of its name (shells give `Path`)', { skip: !win }, async () => {
  const dir = path.join(scratch, 'key28');
  plantClaude(dir);
  const deps = pathDeps([]);
  delete deps.env.PATH;
  deps.env.Path = dir;
  assert.equal((await realCheck(deps)).ok, true);
});

test('29 real runner: a folder named like claude is not an executable', async () => {
  const decoy = path.join(scratch, 'decoy29');
  const good = path.join(scratch, 'decoy29-good');
  fs.mkdirSync(path.join(decoy, CLAUDE_FILE), { recursive: true });
  plantClaude(good);
  assert.equal((await realCheck(pathDeps([decoy, good]))).ok, true);
});

test('30 real runner: a quoted absolute PATH entry is searched on Windows', { skip: !win }, async () => {
  const dir = path.join(scratch, 'quoted 30');
  plantClaude(dir);
  assert.equal((await realCheck(pathDeps([`"${dir}"`]))).ok, true);
});

// ---- a hub inside a desktop session: the environment and the process ancestry are injected, the worker's account file is a real file ----
const HUB_EMAIL = 'hub.person@example.test';
const HUB_UUID = '11111111-2222-3333-4444-aaaaaaaaaaaa';
const WORKER_UUID = '99999999-8888-7777-6666-bbbbbbbbbbbb';
const APP = 'C:\\Program Files\\WindowsApps\\Claude_1.0.0.0_x64__pzs8sxrjxfjjc\\app\\Claude.exe';
const chain = (...entries) => entries.map(([pid, name, file = `C:\\Tools\\${name}`], i) => ({ pid, name, path: file, start: String(1000 - i) }));
const DESKTOP_CHAIN = chain([201, 'node.exe'], [202, 'bash.exe'], [4242, 'claude.exe'], [204, 'Claude.exe', APP]);
const TERMINAL_CHAIN = chain([201, 'node.exe'], [202, 'bash.exe'], [4242, 'claude.exe'], [204, 'powershell.exe']);
const DESKTOP_ENV = { CLAUDECODE: '1', CLAUDE_PID: '4242', CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', CLAUDE_CODE_ACCOUNT_UUID: HUB_UUID, CLAUDE_CODE_USER_EMAIL: HUB_EMAIL };
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

// One machine: `main` is the login of <home>/.claude, `worker` the login of the worker folder, whose .claude.json is written to disk
// (`account` overrides its fields, `file: false` leaves it out). `calls` records which profile each claude run asked about.
function desk({ main = MAIN_EMAIL, worker = WORKER_EMAIL, account = {}, file = true, env = DESKTOP_ENV, rows = DESKTOP_CHAIN, mainStatus = {}, workerStatus = {}, workerOutput, deps: extra = {} } = {}) {
  const home = fs.mkdtempSync(path.join(scratch, 'desk-'));
  const workerDir = path.join(home, '.claude-worker');
  fs.mkdirSync(workerDir);
  if (file) fs.writeFileSync(path.join(workerDir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: WORKER_UUID, emailAddress: worker, ...account } }));
  const calls = [];
  const deps = {
    homeDir: home,
    env,
    platform: 'win32',
    lookup: () => rows,
    run: async (claude, args, opts) => {
      const isWorker = opts.env.CLAUDE_CONFIG_DIR === workerDir;
      calls.push(isWorker ? 'worker' : 'main');
      if (isWorker) return { code: 0, stdout: workerOutput ?? status({ email: worker, configDirectory: workerDir, ...workerStatus }) };
      return { code: 0, stdout: status({ email: main, configDirectory: path.join(home, '.claude'), ...mainStatus }) };
    },
    ...extra,
  };
  return { deps, calls, home, workerDir, check: () => accounts({ workerDir, deps }), hashes: () => identityHashes({ workerDir, deps }) };
}
const OK = { ok: true, line: 'ACCOUNTS OK worker=loggedIn main=loggedIn distinct=yes' };
const refusal = (reason) => ({ ok: false, reason, line: `ACCOUNTS FAIL ${reason}` });

test('31 desktop: a worker on another account than the session is OK with one run, even when ~/.claude holds the worker account', async () => {
  const d = desk({ main: WORKER_EMAIL });
  assert.deepEqual(await d.check(), OK);
  assert.deepEqual(d.calls, ['worker'], 'the main profile is not run: its login is not the one of the hub');
});

test('32 desktop: a worker on the session account is the same identity, whatever ~/.claude holds', async () => {
  const d = desk({ main: MAIN_EMAIL, worker: HUB_EMAIL });
  assert.deepEqual(await d.check(), refusal('same identity'));
  assert.deepEqual(d.calls, ['worker']);
  const spelled = desk({ worker: ` ${HUB_EMAIL.toUpperCase()} ` });
  assert.deepEqual(await spelled.check(), refusal('same identity'));
});

test('33 desktop: the session account UUID under another email is the same identity', async () => {
  assert.deepEqual(await desk({ account: { accountUuid: HUB_UUID.toUpperCase() } }).check(), refusal('same identity'));
});

test('34 desktop: whether the main profile is logged in does not matter', async () => {
  const d = desk({ mainStatus: { loggedIn: false, email: undefined } });
  assert.deepEqual(await d.check(), OK);
  assert.deepEqual(d.calls, ['worker']);
});

test('35 a session that cannot be identified is refused before any claude run', async () => {
  const without = (name) => Object.fromEntries(Object.entries(DESKTOP_ENV).filter(([k]) => k !== name));
  const cases = {
    'email missing': ['session variables', { env: without('CLAUDE_CODE_USER_EMAIL') }],
    'email malformed': ['session variables', { env: { ...DESKTOP_ENV, CLAUDE_CODE_USER_EMAIL: 'no-at-sign' } }],
    'UUID missing': ['session variables', { env: without('CLAUDE_CODE_ACCOUNT_UUID') }],
    'UUID malformed': ['session variables', { env: { ...DESKTOP_ENV, CLAUDE_CODE_ACCOUNT_UUID: 'not-a-uuid' } }],
    'another CLAUDE_PID': ['process ancestry', { env: { ...DESKTOP_ENV, CLAUDE_PID: '201' } }],
    'the lookup throws': ['lookup failed', { deps: { lookup: () => { throw new Error(`boom ${HUB_EMAIL}`); } } }],
    'a desktop marker off Windows': ['not Windows', { deps: { platform: 'linux' } }],
  };
  for (const [name, [detail, options]] of Object.entries(cases)) {
    const d = desk(options);
    assert.deepEqual(await d.check(), refusal(`hub account unknown (${detail})`), name);
    assert.deepEqual(d.calls, [], name);
    assert.equal(await d.hashes(), null, name);
  }
});

test('36 a pane that inherited the desktop markers is checked like a terminal and still refused: both runs answer as the worker', async () => {
  const d = desk({ rows: TERMINAL_CHAIN });
  d.deps.env = { ...DESKTOP_ENV, CLAUDE_CONFIG_DIR: d.workerDir };
  assert.deepEqual(await d.check(), refusal('same identity'));
  assert.deepEqual(d.calls, ['worker', 'worker']);
});

test('37 a CLI in a terminal that inherited the desktop markers is checked as before: two runs, the same answers', async () => {
  const ok = desk({ rows: TERMINAL_CHAIN });
  assert.deepEqual(await ok.check(), OK);
  assert.deepEqual(ok.calls, ['main', 'worker']);
  assert.deepEqual(await ok.hashes(), { worker: sha256(WORKER_EMAIL), main: sha256(MAIN_EMAIL) });
  assert.deepEqual(await desk({ rows: TERMINAL_CHAIN, main: WORKER_EMAIL }).check(), refusal('same identity'));
  assert.deepEqual(await desk({ rows: TERMINAL_CHAIN, mainStatus: { loggedIn: false } }).check(), refusal('main logged out'));
});

test('38 desktop: a worker account file that does not prove the account is identity missing', async () => {
  for (const options of [{ file: false }, { account: { accountUuid: 'not-a-uuid' } }, { account: { emailAddress: 'other@example.test' } }]) {
    assert.deepEqual(await desk(options).check(), refusal('identity missing'), JSON.stringify(options));
  }
});

test('39 desktop: the worker run and its profile are held to the same rules, in order', async () => {
  const cases = [
    ['bad output (worker: not JSON)', { workerOutput: 'plain text' }],
    ['worker logged out', { workerStatus: { loggedIn: false, email: undefined } }],
    ['identity missing', { workerStatus: { email: '' } }],
    ['same identity', { worker: HUB_EMAIL, workerStatus: { configDirectory: undefined } }],
    ['bad output (worker: field missing)', { workerStatus: { configDirectory: undefined } }],
    ['wrong config dir', { workerStatus: { configDirectory: 'D:\\profiles\\other' } }],
  ];
  for (const [reason, options] of cases) assert.deepEqual(await desk(options).check(), refusal(reason), reason);
  // the worker reports the main dir: the default one, or the launcher's own override
  const byDefault = desk();
  byDefault.deps.run = async () => ({ code: 0, stdout: status({ email: WORKER_EMAIL, configDirectory: path.join(byDefault.home, '.claude') }) });
  assert.deepEqual(await byDefault.check(), refusal('same config dir'));
  const own = 'D:\\profiles\\main';
  assert.deepEqual(await desk({ env: { ...DESKTOP_ENV, CLAUDE_CONFIG_DIR: own }, workerStatus: { configDirectory: own } }).check(), refusal('same config dir'));
});

test('40 desktop: identityHashes gives the session email hash as main and the worker email hash as worker', async () => {
  assert.deepEqual(await desk().hashes(), { worker: sha256(WORKER_EMAIL), main: sha256(HUB_EMAIL) });
  assert.equal(await desk({ worker: HUB_EMAIL }).hashes(), null);
});

test('41 desktop: no answer holds an email, a UUID or a hash, and fixedReason keeps the new reason', async () => {
  const secrets = [HUB_EMAIL, WORKER_EMAIL, MAIN_EMAIL, HUB_UUID, WORKER_UUID];
  for (const options of [{}, { worker: HUB_EMAIL }, { account: { accountUuid: HUB_UUID } }, { file: false }, { env: { ...DESKTOP_ENV, CLAUDE_PID: '1' } }]) {
    const text = JSON.stringify(await desk(options).check());
    for (const secret of [...secrets, ...secrets.map(sha256)]) assert.equal(text.includes(secret), false, text);
  }
  assert.equal(fixedReason('hub account unknown'), 'hub account unknown');
  assert.equal(fixedReason(`hub account unknown ${HUB_EMAIL}`), 'bad output');
});

test('42 desktop: a worker email that is not an address is identity missing', async () => {
  const d = desk({ worker: 'no-at-sign' });
  assert.deepEqual(await d.check(), refusal('identity missing'));
  assert.equal(await d.hashes(), null);
});

test('43 fixedReason keeps the hub refusal bare or with one of its four details, and nothing else', () => {
  for (const reason of ['hub account unknown', ...['lookup failed', 'process ancestry', 'session variables', 'not Windows'].map((detail) => `hub account unknown (${detail})`)]) {
    assert.equal(fixedReason(reason), reason);
  }
  for (const reason of ['hub account unknown (other)', 'hub account unknown ()', `hub account unknown (${HUB_EMAIL})`, 'hub account unknown (lookup failed) x', 'same identity (lookup failed)']) {
    assert.equal(fixedReason(reason), 'bad output', reason);
  }
});

test('44 desktop: a nested CLI with its own CLAUDE_PID, or a caller right under the app, never authorizes', async () => {
  const nested = chain([201, 'node.exe'], [43, 'node.exe'], [202, 'bash.exe'], [4242, 'claude.exe'], [204, 'Claude.exe', APP]);
  const underApp = chain([201, 'node.exe'], [204, 'Claude.exe', APP]);
  for (const options of [{ rows: nested, env: { ...DESKTOP_ENV, CLAUDE_PID: '43' } }, { rows: underApp }]) {
    const d = desk(options);
    const answer = await d.check();
    assert.equal(answer.ok, false);
    assert.match(answer.reason, /^hub account unknown/);
    assert.deepEqual(d.calls, []);
  }
});

test('45 desktop: with only CLAUDE_PID left, a worker on the session account is refused before any claude run', async () => {
  const d = desk({ env: { CLAUDE_PID: '4242' }, worker: HUB_EMAIL });
  assert.deepEqual(await d.check(), refusal('hub account unknown (session variables)'));
  assert.equal(await d.hashes(), null);
  assert.deepEqual(d.calls, []);
});

test('46 desktop: an ancestry cut before the CLI is refused while CLAUDE_PID is set', async () => {
  const d = desk({ env: { CLAUDECODE: '1', CLAUDE_PID: '4242' }, rows: chain([201, 'node.exe'], [202, 'bash.exe']), worker: HUB_EMAIL });
  assert.deepEqual(await d.check(), refusal('hub account unknown (process ancestry)'));
  assert.equal(await d.hashes(), null);
  assert.deepEqual(d.calls, []);
});

test('47 desktop: an email with an empty domain label never authorizes, from the session or from the worker', async () => {
  for (const email of ['a@b..c', 'a@.b', 'a@b.']) {
    const session = desk({ env: { ...DESKTOP_ENV, CLAUDE_CODE_USER_EMAIL: email } });
    assert.deepEqual(await session.check(), refusal('hub account unknown (session variables)'), email);
    assert.equal(await session.hashes(), null, email);
    const worker = desk({ worker: email });
    assert.deepEqual(await worker.check(), refusal('identity missing'), email);
    assert.equal(await worker.hashes(), null, email);
  }
});
