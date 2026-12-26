// Tests of the probe: its pure parts, and its runs against the stand-in server of this folder. No test starts Codex.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as probe from './probe.mjs';
import { initializeMessage, initializedMessage, lastLine, rateLimitsMessage, readAnswer, report } from './probe.mjs';

// The call that spends a reset, in the spellings of the vendor: the singular method, and `consume` after either number,
// as a method or an HTTP path. The plural alone is the field of the answer and is allowed.
const SPEND = /rate[-_]?limit[-_]?reset[-_]?credit(?!s)|reset[-_]?credits?\/consume/i;
// Two strings written side by side, with `+` or in a list, are also read as one.
const namesSpendCall = (text) => SPEND.test(text) || SPEND.test(text.replace(/['"`]\s*[+,]\s*['"`]/g, ''));

const FAKE = fileURLToPath(new URL('./fake-app-server.mjs', import.meta.url));
const PROBE = fileURLToPath(new URL('./probe.mjs', import.meta.url));

const OK_LINE = 'CODEX ACCOUNT PROBE DONE verdict=ok read=ok credits=readable consume=not-called';
const FAIL_LINE = 'CODEX ACCOUNT PROBE DONE verdict=fail consume=not-called';
const METHOD = 'account/rateLimits/read';

// An answer in the shape of the vendor source, with values that must never reach the output.
const PRIVATE = { accountId: 'acct-private-7f3a', email: 'someone@example.invalid', planType: 'plan-private-9c' };
const answer = (result = {}) => ({
  id: 2,
  result: {
    ...PRIVATE,
    rateLimits: { primary: { usedPercent: 41.25, windowDurationMins: 300, resetsAt: 1893456000 }, secondary: { usedPercent: 63.5, windowDurationMins: 10080, resetsAt: 1893999000 }, ...PRIVATE },
    rateLimitResetCredits: { availableCount: 37 },
    ...result,
  },
});

test('a reading with both windows and the count ends with the ok line', () => {
  const reading = readAnswer(answer());
  assert.deepEqual(reading, { read: 'ok', windows: { primary: true, secondary: true }, credits: true });
  assert.equal(lastLine(reading), OK_LINE);
  assert.deepEqual(report(reading, { method: METHOD, ms: 812 }), [
    `answered method=${METHOD} ms=812`,
    'credits number=yes',
    'windows primary=yes secondary=yes',
    OK_LINE,
  ]);
});

test('no answer or an error answer ends with the fail line, after the reading that failed', () => {
  for (const [message, method, failure, failed] of [
    [undefined, 'none', { stage: 'initialize', cause: 'timeout' }, 'stage=initialize cause=timeout'],
    [{ id: 2, error: { code: -32600, message: `refused for ${PRIVATE.email}` } }, METHOD, { stage: 'read', cause: 'error-answer', rpcCode: -32600 }, 'stage=read cause=error-answer rpc_code=-32600'],
  ]) {
    const reading = readAnswer(message);
    assert.equal(lastLine(reading), FAIL_LINE);
    assert.deepEqual(report(reading, { method, ms: 6004, ...failure }), [
      `answered method=${method} ms=6004`,
      'credits number=no',
      'windows primary=no secondary=no',
      `failed reading=read ${failed}`,
      FAIL_LINE,
    ]);
  }
});

test('a window that did not come is named and does not change the verdict', () => {
  const reading = readAnswer(answer({ rateLimits: { primary: { usedPercent: 0 }, secondary: null } }));
  assert.deepEqual(reading, { read: 'ok', windows: { primary: true, secondary: false }, credits: true });
  assert.deepEqual(report(reading, { method: METHOD, ms: 1 }).slice(-2), ['windows primary=yes secondary=no', OK_LINE]);
});

test('a reading without the credits count fails on the credits', () => {
  for (const rateLimitResetCredits of [undefined, null, {}, { availableCount: null }, { availableCount: '37' }]) {
    const reading = readAnswer(answer({ rateLimitResetCredits }));
    assert.deepEqual(reading, { read: 'ok', windows: { primary: true, secondary: true }, credits: false });
    assert.deepEqual(report(reading, { method: METHOD, ms: 90 }), [
      `answered method=${METHOD} ms=90`,
      'credits number=no',
      'windows primary=yes secondary=yes',
      'failed reading=credits stage=read cause=no-credits',
      FAIL_LINE,
    ]);
  }
});

test('no_message_names_the_spend_call', () => {
  const messages = [initializeMessage(), initializedMessage(), rateLimitsMessage()];
  assert.deepEqual(messages.map((m) => m?.method), ['initialize', 'initialized', METHOD]);
  assert.equal(namesSpendCall(JSON.stringify(messages)), false);
  const folder = new URL('./', import.meta.url);
  const files = fs.readdirSync(folder);
  assert.ok(files.includes('probe.mjs'));
  for (const file of files) assert.equal(namesSpendCall(fs.readFileSync(new URL(file, folder), 'utf8')), false, file);
});

test('the guard finds the spend call in each vendor form, also split over two strings', () => {
  // The names are put together when the test runs, so that no file of this folder holds one.
  const method = 'account/rateLimitReset';
  const route = '/wham/rate-limit-reset-';
  const added = (a, b) => `send('${a}' + '${b}')`;
  const listed = (a, b) => `['${a}',\n  "${b}"].join('')`;
  for (const text of [
    `${method}Credit/consume`,
    `${method}Credits/consume`,
    `${route}credits/consume`,
    added(method, 'Credit/consume'),
    listed(method, 'Credit/consume'),
    added(method, 'Credits/consume'),
    added(route, 'credits/consume'),
  ]) assert.equal(namesSpendCall(text), true, text);
  for (const text of ['result.rateLimitResetCredits.availableCount', METHOD, 'it never spends a reset credit']) assert.equal(namesSpendCall(text), false, text);
});

test('a count of 0 is a readable count', () => {
  const reading = readAnswer(answer({ rateLimitResetCredits: { availableCount: 0 } }));
  assert.equal(reading.credits, true);
  assert.equal(lastLine(reading), OK_LINE);
});

const failedLine = (message, outcome) => report(readAnswer(message), { method: METHOD, ms: 5, ...outcome }).at(-2);

test('each cause word gives its failed line', () => {
  for (const [outcome, line] of [
    [{ stage: 'initialize', cause: 'timeout' }, 'failed reading=read stage=initialize cause=timeout'],
    [{ stage: 'read', cause: 'exit', exitCode: 0 }, 'failed reading=read stage=read cause=exit exit_code=0'],
    [{ stage: 'initialize', cause: 'exit', exitCode: 'signal' }, 'failed reading=read stage=initialize cause=exit exit_code=signal'],
    [{ stage: 'read', cause: 'error-answer', rpcCode: 0 }, 'failed reading=read stage=read cause=error-answer rpc_code=0'],
    [{ stage: 'read', cause: 'bad-output' }, 'failed reading=read stage=read cause=bad-output'],
  ]) assert.equal(failedLine(undefined, outcome), line);
  const noCount = { rateLimitResetCredits: null };
  assert.equal(failedLine(answer(noCount)), 'failed reading=credits stage=read cause=no-credits');
  for (const rateLimits of [undefined, { primary: { usedPercent: 1 } }, { secondary: { usedPercent: 1 } }]) {
    assert.equal(failedLine(answer({ ...noCount, rateLimits })), 'failed reading=credits stage=read cause=no-windows');
  }
});

test('an error answer keeps only a whole-number code, and no text of the server', () => {
  const secret = 'refused for someone@example.invalid';
  for (const [error, suffix] of [
    [{ code: -32603, message: secret, data: secret }, ' rpc_code=-32603'],
    [{ code: secret, message: secret }, ''],
    [{ code: 1.5, message: secret }, ''],
    [{ message: secret }, ''],
    [secret, ''],
  ]) {
    const message = { id: 2, error };
    const lines = report(readAnswer(message), { method: METHOD, ms: 5, stage: 'read', ...probe.answerFailure(message) });
    assert.equal(lines.at(-2), `failed reading=read stage=read cause=error-answer${suffix}`);
    assert.doesNotMatch(lines.join('\n'), /someone|refused/);
  }
});

test('an answer without the expected shape is bad output', () => {
  for (const message of [{ id: 2 }, { id: 2, result: null }, { id: 2, result: 'text' }, { id: 2, result: [] }]) {
    assert.deepEqual(probe.answerFailure(message), { cause: 'bad-output' });
    assert.equal(readAnswer(message).read, 'error');
  }
  assert.equal(probe.answerFailure(answer()), null);
});

test('a start failure names a cause word and a system code only', () => {
  assert.equal(probe.spawnCause({ code: 'ENOENT', message: 'spawn C:\\private ENOENT' }), 'spawn_failed code=ENOENT');
  assert.equal(probe.spawnCause({ code: 'E2BIG_1' }), 'spawn_failed code=E2BIG_1');
  for (const error of [{}, { code: 'C:\\private' }, { code: 'lower' }, { code: 7 }]) assert.equal(probe.spawnCause(error), 'spawn_failed');
});

// A scratch folder that goes away with the test.
const scratch = (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-account-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return folder;
};

// Runs main with a stand-in as the program. The environment holds no search path, so no installed program can be found.
async function start(t, bin) {
  const errors = t.mock.method(console, 'error', () => {});
  const code = await probe.main({ KAIZEN_CODEX_BIN: bin });
  return { code, lines: errors.mock.calls.map((call) => call.arguments.join(' ')) };
}

test('a program that is not there ends with cause=not_found', async (t) => {
  const run = await start(t, path.join(scratch(t), 'someone@example.invalid', 'codex.exe'));
  assert.deepEqual(run, { code: 1, lines: ['codex-account probe: could not run: cause=not_found'] });
});

test('a shim that names no script ends with cause=bad_shim', { skip: process.platform !== 'win32' }, async (t) => {
  const shim = path.join(scratch(t), 'codex.cmd');
  fs.writeFileSync(shim, '@echo off\r\n');
  assert.deepEqual(await start(t, shim), { code: 1, lines: ['codex-account probe: could not run: cause=bad_shim'] });
});

test('a program that cannot be started ends with cause=spawn_failed and its code', async (t) => {
  const bin = path.join(scratch(t), 'codex.exe');
  fs.writeFileSync(bin, 'not a program', { mode: 0o644 });
  const run = await start(t, bin);
  assert.equal(run.code, 1);
  assert.equal(run.lines.length, 1);
  assert.match(run.lines[0], /^codex-account probe: could not run: cause=spawn_failed code=[A-Z0-9_]+$/);
});

const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const pidIn = (folder, name) => Number(fs.readFileSync(path.join(folder, name), 'utf8'));
async function gone(pid) {
  for (let i = 0; i < 60 && isAlive(pid); i += 1) await sleep(50);
  return !isAlive(pid);
}

// Runs the stand-in through the function that starts and ends the server, and ends by id whatever a failed run left.
async function run(t, behaviour, limitMs) {
  const folder = scratch(t);
  t.after(() => {
    for (const name of ['server.pid', 'holder.pid']) {
      if (fs.existsSync(path.join(folder, name)) && isAlive(pidIn(folder, name))) process.kill(pidIn(folder, name));
    }
  });
  const started = Date.now();
  const outcome = await probe.ask({ file: process.execPath, args: [FAKE, behaviour, folder] }, limitMs);
  return { outcome, folder, elapsed: Date.now() - started, lines: report(readAnswer(outcome.message), outcome) };
}

const received = (folder) => fs.readFileSync(path.join(folder, 'received.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));

test('a good answer ends with the ok line, after the initialisation and the one read', async (t) => {
  const { outcome, folder, lines } = await run(t, 'good');
  assert.deepEqual(lines, [`answered method=${METHOD} ms=${outcome.ms}`, 'credits number=yes', 'windows primary=yes secondary=yes', OK_LINE]);
  assert.equal(outcome.ended, 'yes');
  assert.deepEqual(received(folder), [initializeMessage(), initializedMessage(), rateLimitsMessage()]);
});

test('the server is started with the environment it is given', async (t) => {
  const folder = scratch(t);
  await probe.ask({ file: process.execPath, args: [FAKE, 'good', folder] }, undefined, { env: { ...process.env, STAND_IN_MARK: 'given' } });
  assert.equal(JSON.parse(fs.readFileSync(path.join(folder, 'environment.json'), 'utf8')).mark, 'given');
});

test('a server that ends before it answers is named with its stage and exit code', async (t) => {
  for (const [behaviour, failed] of [
    ['exit-at-initialize', 'failed reading=read stage=initialize cause=exit exit_code=2'],
    ['exit-at-read', 'failed reading=read stage=read cause=exit exit_code=1'],
  ]) {
    const { outcome, lines } = await run(t, behaviour);
    assert.deepEqual(lines.slice(-2), [failed, FAIL_LINE]);
    assert.equal(outcome.method, 'none');
    assert.equal(outcome.ended, 'yes');
  }
});

test('a server that answers an error is named with its code and without its text', async (t) => {
  const { lines } = await run(t, 'error-at-read');
  assert.deepEqual(lines.slice(-2), ['failed reading=read stage=read cause=error-answer rpc_code=-32601', FAIL_LINE]);
  assert.doesNotMatch(lines.join('\n'), /someone|refused/);
});

test('a line that is not JSON is bad output', async (t) => {
  const { lines, elapsed } = await run(t, 'not-json');
  assert.deepEqual(lines.slice(-2), ['failed reading=read stage=initialize cause=bad-output', FAIL_LINE]);
  assert.ok(elapsed < 4000, `${elapsed} ms`);
});

test('a silent server that stays alive is left behind at the limit', async (t) => {
  const { folder, lines, elapsed } = await run(t, 'silent', 600);
  assert.deepEqual(lines.slice(-2), ['failed reading=read stage=initialize cause=timeout', FAIL_LINE]);
  assert.ok(elapsed < 1200, `${elapsed} ms`);
  assert.ok(await gone(pidIn(folder, 'server.pid')), 'the server is still running');
});

test('a server that had to be killed is said on the process line, inside the limit', async (t) => {
  const { outcome, folder, elapsed } = await run(t, 'good-then-stays', 3000);
  assert.equal(outcome.ended, 'killed');
  assert.ok(elapsed < 3500, `${elapsed} ms`);
  assert.ok(await gone(pidIn(folder, 'server.pid')), 'the server is still running');
});

test('the kill also ends what the server started', async (t) => {
  const { outcome, folder } = await run(t, 'good-then-stays-with-child', 3000);
  assert.equal(outcome.ended, 'killed');
  assert.ok(await gone(pidIn(folder, 'holder.pid')), 'the child of the server is still running');
});

test('the program ends at the limit even when something still holds the pipes of the server', async (t) => {
  const folder = scratch(t);
  t.after(() => {
    if (fs.existsSync(path.join(folder, 'holder.pid')) && isAlive(pidIn(folder, 'holder.pid'))) process.kill(pidIn(folder, 'holder.pid'));
  });
  // The probe starts its program with `app-server` only, so this file picks the behaviour of the stand-in.
  const bin = path.join(folder, 'codex.mjs');
  fs.writeFileSync(bin, `process.argv.splice(2, 1, 'leaves-holder', ${JSON.stringify(folder)});\nawait import(${JSON.stringify(pathToFileURL(FAKE).href)});\n`);
  const started = Date.now();
  const child = spawn(process.execPath, [PROBE], { env: { KAIZEN_CODEX_BIN: bin }, stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  const code = await new Promise((resolve) => child.once('close', resolve));
  const elapsed = Date.now() - started;
  assert.equal(code, 0);
  assert.match(out, /^process pid=\d+ ended=no$/m);
  assert.deepEqual(out.trim().split('\n').slice(-2), ['failed reading=read stage=initialize cause=timeout', FAIL_LINE]);
  assert.ok(elapsed < 9000, `${elapsed} ms`);
});
