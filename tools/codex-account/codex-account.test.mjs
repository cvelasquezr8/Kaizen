// Tests of the read command, all against the stand-in server of this folder. No test starts Codex.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readCredits } from './codex-account.mjs';

const COMMAND = fileURLToPath(new URL('./codex-account.mjs', import.meta.url));
const FAKE = fileURLToPath(new URL('./fake-app-server.mjs', import.meta.url));

// The call that spends a reset, as the guard of the probe tests looks for it.
const SPEND = /rate[-_]?limit[-_]?reset[-_]?credit(?!s)|reset[-_]?credits?\/consume/i;
// Two strings written side by side, with `+` or in a list, are also read as one.
const namesSpendCall = (text) => SPEND.test(text) || SPEND.test(text.replace(/['"`]\s*[+,]\s*['"`]/g, ''));

const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function gone(pid) {
  for (let i = 0; i < 60 && isAlive(pid); i += 1) await sleep(50);
  return !isAlive(pid);
}

// A scratch Codex home and a program that plays `behaviour` in place of codex. The command starts its program with
// `app-server` only, so the program picks the behaviour of the stand-in itself.
function standIn(t, behaviour) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-account-'));
  const folder = path.join(root, 'notes');
  const home = path.join(root, 'home');
  fs.mkdirSync(folder);
  fs.mkdirSync(home);
  const bin = path.join(root, 'codex.mjs');
  fs.writeFileSync(bin, `process.argv.splice(2, 1, ${JSON.stringify(behaviour)}, ${JSON.stringify(folder)});\nawait import(${JSON.stringify(pathToFileURL(FAKE).href)});\n`);
  const note = (name) => (fs.existsSync(path.join(folder, name)) ? fs.readFileSync(path.join(folder, name), 'utf8') : null);
  const pid = () => (note('server.pid') === null ? null : Number(note('server.pid')));
  t.after(() => {
    if (pid() !== null && isAlive(pid())) process.kill(pid());
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const env = { ...process.env, KAIZEN_CODEX_BIN: bin };
  // When the server noted its id, so just after it started.
  const startedAt = () => fs.statSync(path.join(folder, 'server.pid')).mtimeMs;
  return { root, home, env, note, pid, startedAt };
}

// Runs the command, with the stand-in as the only codex it can find.
function run(env, args) {
  const child = spawn(process.execPath, [COMMAND, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const out = { stdout: '', stderr: '' };
  for (const name of Object.keys(out)) child[name].setEncoding('utf8').on('data', (text) => { out[name] += text; });
  return new Promise((resolve) => child.once('close', (status) => resolve({ status, ...out })));
}
const read = (fx, home = fx.home) => run(fx.env, ['read', '--home', home]);
const printed = (resetCredits, secondary = true) => `${JSON.stringify({ schema: 1, windows: { primary: true, secondary }, resetCredits })}\n`;
const failed = (words) => ({ status: 1, stdout: '', stderr: `codex-account: read failed cause=${words}\n` });

test('read_with_two_credits', async (t) => {
  const fx = standIn(t, 'two-credits');
  assert.deepEqual(await read(fx), { status: 0, stdout: printed(2), stderr: '' });
  const received = fx.note('received.jsonl').trim().split('\n').map((line) => JSON.parse(line).method);
  assert.deepEqual(received, ['initialize', 'initialized', 'account/rateLimits/read']);
  assert.ok(await gone(fx.pid()), 'the server is still running');
});

test('read_with_no_credits_left', async (t) => {
  const fx = standIn(t, 'no-credits-left');
  assert.deepEqual(await read(fx), { status: 0, stdout: printed(0), stderr: '' });
});

test('a_server_that_names_no_credits_gives_null', async (t) => {
  const none = standIn(t, 'no-credits-object');
  assert.deepEqual(await read(none), { status: 0, stdout: printed(null, false), stderr: '' });
  // A count that is text, below 0 or not whole is no count.
  for (const behaviour of ['odd-credits', 'negative-credits', 'fraction-credits']) {
    assert.deepEqual(await read(standIn(t, behaviour)), { status: 0, stdout: printed(null), stderr: '' }, behaviour);
  }
});

test('no_answer_in_the_limit_exits_1', async (t) => {
  const fx = standIn(t, 'silent');
  const started = Date.now();
  assert.deepEqual(await read(fx), failed('timeout'));
  const ended = Date.now();
  // The limit runs from the start of the server, so the time is taken from there: what a loaded machine needs to start the
  // command does not count. The second bound is under the 20 seconds after which the stand-in would end by itself.
  assert.ok(ended - fx.startedAt() < 4000, `${ended - fx.startedAt()} ms after the start of the server`);
  assert.ok(ended - started < 15000, `${ended - started} ms`);
  assert.ok(await gone(fx.pid()), 'the server is still running');

  const short = standIn(t, 'silent');
  await assert.rejects(readCredits(short.home, { limitMs: 600, env: short.env }), { cause: 'timeout' });
  assert.ok(await gone(short.pid()), 'the server is still running');
});

test('an_unknown_command_exits_1', async (t) => {
  const fx = standIn(t, 'two-credits');
  const typed = ['someone', 'example.invalid'].join('@');
  for (const [args, words] of [
    [[], 'no command given'],
    [['spend'], 'unknown command'],
    [[typed], 'unknown command'],
    [['read'], 'no home given'],
    [['read', '--home'], 'no value for --home'],
    [['read', '--root', fx.home], 'unknown option'],
    [['read', '--home', fx.home, typed], 'unknown option'],
  ]) assert.deepEqual(await run(fx.env, args), { status: 1, stdout: '', stderr: `codex-account: ${words}\n` }, args.join(' '));
  assert.equal(fx.pid(), null, 'a server was started');
});

test('no_message_names_the_spend_call', async (t) => {
  const fx = standIn(t, 'two-credits');
  await readCredits(fx.home, { env: fx.env });
  assert.equal(namesSpendCall(fx.note('received.jsonl')), false);
  const folder = new URL('./', import.meta.url);
  const files = fs.readdirSync(folder);
  assert.ok(files.includes('codex-account.mjs'));
  for (const file of files) assert.equal(namesSpendCall(fs.readFileSync(new URL(file, folder), 'utf8')), false, file);
});

test('the server gets the given home and keeps every other variable', async (t) => {
  const fx = standIn(t, 'two-credits');
  const env = { ...fx.env, CODEX_HOME: fx.root, STAND_IN_MARK: 'kept' };
  assert.deepEqual(await readCredits(fx.home, { env }), { windows: { primary: true, secondary: true }, resetCredits: 2 });
  assert.deepEqual(JSON.parse(fx.note('environment.json')), { codexHome: fx.home, mark: 'kept' });
  assert.equal(env.CODEX_HOME, fx.root);
});

test('a home that is no folder starts nothing and is not created', async (t) => {
  const fx = standIn(t, 'two-credits');
  const absent = path.join(fx.root, 'absent');
  const plain = path.join(fx.root, 'plain.txt');
  fs.writeFileSync(plain, 'x');
  for (const home of [absent, plain]) assert.deepEqual(await read(fx, home), failed('bad_home'), home);
  assert.equal(fx.pid(), null, 'a server was started');
  assert.ok(!fs.existsSync(absent));
});

test('a failure line names its cause and never the text of the server', async (t) => {
  for (const [behaviour, words] of [
    ['error-at-read', 'error-answer rpc_code=-32601'],
    ['exit-at-initialize', 'exit exit_code=2'],
    ['not-json', 'bad-output'],
  ]) assert.deepEqual(await read(standIn(t, behaviour)), failed(words), behaviour);
});

test('a program that cannot be found or started is named by its cause word', async (t) => {
  const fx = standIn(t, 'two-credits');
  const bin = path.join(fx.root, 'broken.exe');
  fs.writeFileSync(bin, 'not a program', { mode: 0o644 });
  const absent = { ...fx.env, KAIZEN_CODEX_BIN: path.join(fx.root, 'absent', 'codex.exe') };
  assert.deepEqual(await run(absent, ['read', '--home', fx.home]), failed('not_found'));
  const broken = await run({ ...fx.env, KAIZEN_CODEX_BIN: bin }, ['read', '--home', fx.home]);
  assert.deepEqual([broken.status, broken.stdout], [1, '']);
  assert.match(broken.stderr, /^codex-account: read failed cause=spawn_failed code=[A-Z0-9_]+\n$/);
});

test('a shim that names no script ends with cause=bad_shim', { skip: process.platform !== 'win32' }, async (t) => {
  const fx = standIn(t, 'two-credits');
  const shim = path.join(fx.root, 'codex.cmd');
  fs.writeFileSync(shim, '@echo off\r\n');
  assert.deepEqual(await run({ ...fx.env, KAIZEN_CODEX_BIN: shim }, ['read', '--home', fx.home]), failed('bad_shim'));
});
