import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
// The environment of the check: this process's, minus any config dir override, plus what the fake script answers.
function realDeps(extra = {}, fakeEnv = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^claude_config_dir$/i.test(k)));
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
  const deps = realDeps({ homeDir: planted, claudeExe: undefined, claudeArgs: undefined }, { PATH: path.join(planted, 'empty'), NODE_OPTIONS: `--require ${path.join(planted, 'mark.cjs').replace(/\\/g, '/')}` });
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
