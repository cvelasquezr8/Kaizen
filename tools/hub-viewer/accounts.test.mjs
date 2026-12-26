import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readUsage } from '../codex-audit/codex-audit.mjs';
import { usageFile } from '../usage/usage-file.mjs';
import { accounts } from './accounts.mjs';

const COMMAND = fileURLToPath(new URL('./accounts.mjs', import.meta.url));
const APP_SERVER = new URL('../codex-account/fake-app-server.mjs', import.meta.url).href;
// In the past of the real clock: the Codex usage reader drops a record stamped ahead of it.
const NOW = Date.parse('2026-01-10T12:00:00.000Z');
const HOUR = 3600 * 1000;
const at = (hours) => new Date(NOW + hours * HOUR).toISOString();
// The command reads the real clock, so a window that has to be open for it resets far ahead.
const FAR = '2099-01-01T00:00:00.000Z';

const MAIL = ['someone', 'example.invalid'].join('@');
const ORG = 'Stand-in Organisation';
const answer = (plan) => JSON.stringify({ loggedIn: true, email: MAIL, orgName: ORG, orgId: 'org-4f2a', subscriptionType: plan });

// What the stand-in `claude` runs. It plays the script in the home it was pointed at and notes the call beside itself. Every
// process it starts ends by itself after a while, so that a broken run leaves nothing behind.
const STAND_IN = `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const home = process.env.CLAUDE_CONFIG_DIR;
let script = {};
try { script = JSON.parse(fs.readFileSync(path.join(home, 'stand-in.json'), 'utf8')); } catch {}
const call = { home, args: process.argv.slice(2), pids: [process.pid] };
if (script.hang) {
  // A child that holds the output open. On Windows it has to be detached to outlive a parent that alone is killed.
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: ['ignore', 'inherit', 'ignore'], detached: process.platform === 'win32', windowsHide: true });
  call.pids.push(child.pid);
  setTimeout(() => {}, 20000);
}
fs.appendFileSync(path.join(__dirname, 'calls.jsonl'), JSON.stringify(call) + String.fromCharCode(10));
if (!script.hang) {
  if (script.errorText) process.stderr.write(script.errorText);
  process.stdout.write(script.output || '', () => process.exit(script.exit || 0));
}
`;

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};

// Scratch homes and a `claude` that is the only program on the search path, so that the real one cannot be found.
function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'accounts-'));
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  const script = path.join(bin, 'stand-in.cjs');
  fs.writeFileSync(script, STAND_IN);
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'claude.cmd'), '@echo off\r\n"%~dp0\\stand-in.cjs" %*\r\n');
  else fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });

  const replaced = ['PATH', 'PATHEXT', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'KAIZEN_CODEX_BIN'];
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !replaced.includes(key.toUpperCase())));
  Object.assign(env, { PATH: bin, PATHEXT: '.CMD' });

  const calls = () => {
    try {
      return fs.readFileSync(path.join(bin, 'calls.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    } catch (e) {
      if (e.code === 'ENOENT') return [];
      throw e;
    }
  };
  t.after(() => {
    for (const pid of calls().flatMap((call) => call.pids)) {
      if (alive(pid)) try { process.kill(pid, 'SIGKILL'); } catch { /* ended meanwhile */ }
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  const folder = (name) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
  // `windows` is what the usage file holds, `file` its whole text; `standIn` is what `claude` does for this home.
  const claude = (name, { windows, file, standIn = { output: answer('max') } } = {}) => {
    const dir = folder(name);
    const text = file ?? (windows && JSON.stringify({ schema: 1, windows }));
    if (text !== undefined) {
      fs.mkdirSync(path.dirname(usageFile(dir)), { recursive: true });
      fs.writeFileSync(usageFile(dir), text);
    }
    fs.writeFileSync(path.join(dir, 'stand-in.json'), JSON.stringify(standIn));
    return dir;
  };
  const codex = (name, limits, timestamp = at(-1)) => {
    const dir = folder(name);
    if (limits) {
      const day = path.join(dir, 'sessions', '2026', '01', '10');
      fs.mkdirSync(day, { recursive: true });
      const record = { timestamp, type: 'event_msg', payload: { type: 'token_count', rate_limits: { limit_id: 'codex', ...limits } } };
      fs.writeFileSync(path.join(day, 'rollout-a.jsonl'), `${JSON.stringify(record)}\n`);
    }
    return dir;
  };
  // The command with the stand-in as the only `claude`.
  const run = (args, options = {}) => spawnSync(process.execPath, [options.script ?? COMMAND, ...args], { encoding: 'utf8', env: options.env ?? env, timeout: 30000 });
  // An environment whose codex is the stand-in server playing `behaviour`, and what that server noted.
  const appServer = (behaviour) => {
    const notes = folder(`notes-${behaviour}`);
    const program = path.join(bin, `codex-${behaviour}.mjs`);
    fs.writeFileSync(program, `process.argv.splice(2, 1, ${JSON.stringify(behaviour)}, ${JSON.stringify(notes)});\nawait import(${JSON.stringify(APP_SERVER)});\n`);
    const note = (name) => fs.readFileSync(path.join(notes, name), 'utf8');
    return { env: { ...env, KAIZEN_CODEX_BIN: program }, note };
  };
  return { root, env, folder, claude, codex, calls, run, appServer };
}

const gone = async (pids) => {
  const end = Date.now() + 5000;
  while (pids.some(alive) && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 50));
  return pids.filter(alive);
};

const stored = (usedPercent, resetsAt, readAt) => ({ usedPercent, resetsAt, readAt });
const both = (resetsAt = at(3), readAt = at(-1)) => ({ five_hour: stored(31, resetsAt, readAt), seven_day: stored(62, resetsAt, readAt) });
const read = (kind, usedPercent, resetsAt, readAt) => ({ kind, usedPercent, resetsAt, readAt, state: 'read' });
const none = (kind) => ({ kind, usedPercent: null, resetsAt: null, readAt: null, state: 'none' });
const NO_WINDOWS = [none('five_hour'), none('seven_day')];
const states = (account) => account.windows.map((w) => w.state);
const codexWindow = (used_percent, window_minutes, resetsAt) => ({ used_percent, window_minutes, resets_at: resetsAt && Date.parse(resetsAt) / 1000 });
const option = (product, label, home) => ['--account', `${product}=${label}=${home}`];
const never = () => new Promise(() => {});

// Every file of a folder with its text, to see that nothing was written there.
const contents = (dir) => fs.readdirSync(dir, { recursive: true }).sort()
  .map((name) => [name, fs.statSync(path.join(dir, name)).isFile() ? fs.readFileSync(path.join(dir, name), 'utf8') : null]);

test('a Claude home with both windows', async (t) => {
  const fx = setup(t);
  const home = fx.claude('claude', { windows: { five_hour: stored(31, at(3), at(-1)), seven_day: stored(62, null, at(-2)) } });
  const before = contents(home);
  const result = await accounts({ accounts: [{ product: 'claude', label: 'Personal', home }], now: NOW, env: fx.env });
  assert.deepEqual(result, {
    schema: 1,
    readAt: at(0),
    accounts: [{
      product: 'claude',
      label: 'Personal',
      plan: 'max',
      readAt: at(-1),
      windows: [read('five_hour', 31, at(3), at(-1)), read('seven_day', 62, null, at(-2))],
      resetCredits: null,
      error: null,
    }],
  });
  assert.deepEqual(contents(home), before);
});

test('a Claude home with no file gives two none', async (t) => {
  const fx = setup(t);
  const home = fx.claude('claude');
  const before = contents(home);
  const [account] = (await accounts({ accounts: [{ product: 'claude', label: 'Trabajo', home }], now: NOW, env: fx.env })).accounts;
  assert.deepEqual([account.windows, account.readAt, account.plan, account.error], [NO_WINDOWS, null, 'max', null]);
  assert.deepEqual(contents(home), before);
});

test('a window past its reset gives reset', async (t) => {
  const fx = setup(t);
  // The second reset is exactly now.
  const home = fx.claude('claude', { windows: { five_hour: stored(31, at(-0.5), at(-3)), seven_day: stored(62, at(0), at(-2)) } });
  const [account] = (await accounts({ accounts: [{ product: 'claude', label: 'Personal', home }], now: NOW, env: fx.env })).accounts;
  assert.deepEqual(account.windows, [
    { kind: 'five_hour', usedPercent: null, resetsAt: at(-0.5), readAt: at(-3), state: 'reset' },
    { kind: 'seven_day', usedPercent: null, resetsAt: at(0), readAt: at(-2), state: 'reset' },
  ]);
  assert.equal(account.readAt, at(-2));
});

test('the plan read from a stand-in claude', async (t) => {
  const fx = setup(t);
  const list = [
    { product: 'claude', label: 'Personal', home: fx.claude('own', { standIn: { output: answer('max') } }) },
    { product: 'claude', label: 'Trabajo', home: fx.claude('work', { standIn: { output: answer('team') } }) },
  ];
  const result = await accounts({ accounts: list, now: NOW, env: fx.env });
  assert.deepEqual(result.accounts.map((a) => [a.plan, a.error]), [['max', null], ['team', null]]);
  const calls = fx.calls().map(({ home, args }) => [home, args]).sort();
  assert.deepEqual(calls, list.map(({ home }) => [home, ['auth', 'status']]).sort());
});

test('a slow stand-in gives plan: null', async (t) => {
  const fx = setup(t);
  const home = fx.claude('claude', { windows: both(), standIn: { hang: true } });
  const result = await accounts({ accounts: [{ product: 'claude', label: 'Personal', home }], now: NOW, env: fx.env, limits: { accountMs: 8000, planMs: 2000 } });
  const [account] = result.accounts;
  assert.deepEqual([account.plan, account.error, states(account)], [null, null, ['read', 'read']]);
  const pids = fx.calls().flatMap((call) => call.pids);
  assert.equal(pids.length, 2, 'the stand-in and its child');
  assert.deepEqual(await gone(pids), []);
});

test('the mail of the stand-in output never reaches the output', (t) => {
  const fx = setup(t);
  const homes = [
    fx.claude('good', { standIn: { output: answer('max'), errorText: `signed in as ${MAIL}` } }),
    fx.claude('failed', { standIn: { output: answer('max'), errorText: `no session for ${MAIL}`, exit: 1 } }),
    fx.claude('broken', { standIn: { output: `${answer('max')} and ${MAIL}` } }),
    fx.claude('misplaced', { standIn: { output: answer(MAIL) } }),
  ];
  const result = fx.run(homes.flatMap((home) => option('claude', 'Personal', home)));
  assert.deepEqual([result.status, result.stderr], [0, '']);
  assert.equal(fx.calls().length, 4);
  assert.deepEqual(JSON.parse(result.stdout).accounts.map((a) => a.plan), ['max', null, null, null]);
  for (const secret of [MAIL, '@', ORG, 'org-4f2a', 'loggedIn']) assert.ok(!result.stdout.includes(secret), secret);
});

test('a Codex home read through a stand-in record', async (t) => {
  const fx = setup(t);
  const full = fx.codex('full', { primary: codexWindow(12.5, 300, at(2)), secondary: codexWindow(40, 10080, at(50)) });
  // A window of another length is left out, and a record need not name a reset.
  const other = fx.codex('other', { primary: codexWindow(7, 60, at(2)), secondary: codexWindow(9, 300, null) });
  const before = contents(full);
  const result = await accounts({
    accounts: [{ product: 'codex', label: 'Personal', home: full }, { product: 'codex', label: 'Trabajo', home: other }],
    now: NOW,
    env: fx.env,
  });
  assert.deepEqual(result.accounts[0], {
    product: 'codex',
    label: 'Personal',
    plan: null,
    readAt: at(-1),
    windows: [read('five_hour', 12.5, at(2), at(-1)), read('seven_day', 40, at(50), at(-1))],
    resetCredits: null,
    error: null,
  });
  assert.deepEqual(result.accounts[1].windows, [read('five_hour', 9, null, at(-1)), none('seven_day')]);
  assert.deepEqual(contents(full), before);
  assert.deepEqual(fx.calls(), []);
});

test('a Codex home with no record gives two none', async (t) => {
  const fx = setup(t);
  const [account] = (await accounts({ accounts: [{ product: 'codex', label: 'Personal', home: fx.codex('codex') }], now: NOW, env: fx.env })).accounts;
  assert.deepEqual([account.windows, account.readAt, account.plan, account.error], [NO_WINDOWS, null, null, null]);
});

test('four accounts keep their order', (t) => {
  const fx = setup(t);
  const given = [
    // A home may hold the sign that separates the three parts.
    ['claude', 'Personal', fx.claude('own=1', { windows: both(FAR) })],
    ['codex', 'Personal', fx.codex('codex-own', { primary: codexWindow(1, 300, FAR) })],
    ['claude', 'Trabajo', fx.claude('work', { standIn: { output: answer('team') } })],
    ['codex', 'Trabajo', fx.codex('codex-work')],
  ];
  const result = fx.run(given.flatMap((parts) => option(...parts)));
  assert.equal(result.status, 0, result.stderr);
  const list = JSON.parse(result.stdout).accounts;
  assert.deepEqual(list.map((a) => [a.product, a.label, a.plan, states(a)]), [
    ['claude', 'Personal', 'max', ['read', 'read']],
    ['codex', 'Personal', null, ['read', 'none']],
    ['claude', 'Trabajo', 'team', ['none', 'none']],
    ['codex', 'Trabajo', null, ['none', 'none']],
  ]);
});

test('a bad label is refused', (t) => {
  const fx = setup(t);
  const home = fx.claude('claude');
  const refused = (label) => {
    const { status, stdout, stderr } = fx.run(option('claude', label, home));
    return [status, stdout, stderr];
  };
  assert.deepEqual(refused('personal'), [1, '', 'accounts: bad label personal\n']);
  assert.deepEqual(refused('Work'), [1, '', 'accounts: bad label Work\n']);
  assert.deepEqual(refused(`a\u001b[31m\n${'b'.repeat(60)}`), [1, '', `accounts: bad label a[31m${'b'.repeat(35)}\n`]);
  assert.deepEqual(fx.calls(), []);
});

test('a bad product is refused', (t) => {
  const fx = setup(t);
  const home = fx.claude('claude');
  const { status, stdout, stderr } = fx.run([...option('claude', 'Personal', home), ...option('gpt\t', 'Trabajo', home)]);
  assert.deepEqual([status, stdout, stderr], [1, '', 'accounts: bad product gpt\n']);
  assert.deepEqual(fx.calls(), []);
});

test('schema is the first key', (t) => {
  const fx = setup(t);
  const result = fx.run(option('claude', 'Personal', fx.claude('claude', { windows: both(FAR) })));
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.startsWith('{"schema":1,'), result.stdout);
  assert.ok(result.stdout.endsWith('}\n'), result.stdout);
  const parsed = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(parsed), ['schema', 'readAt', 'accounts']);
  assert.deepEqual(Object.keys(parsed.accounts[0]), ['product', 'label', 'plan', 'readAt', 'windows', 'resetCredits', 'error']);
  assert.deepEqual(Object.keys(parsed.accounts[0].windows[0]), ['kind', 'usedPercent', 'resetsAt', 'readAt', 'state']);
  assert.equal(new Date(Date.parse(parsed.readAt)).toISOString(), parsed.readAt);
});

test('one slow account leaves the three others read and carries error: timeout', async (t) => {
  const fx = setup(t);
  const slow = fx.codex('slow', { primary: codexWindow(1, 300, at(2)) });
  const list = [
    { product: 'claude', label: 'Personal', home: fx.claude('own', { windows: both() }) },
    { product: 'codex', label: 'Personal', home: slow },
    { product: 'claude', label: 'Trabajo', home: fx.claude('work', { windows: both() }) },
    { product: 'codex', label: 'Trabajo', home: fx.codex('other', { primary: codexWindow(2, 300, at(2)) }) },
  ];
  const started = Date.now();
  const result = await accounts({
    accounts: list,
    now: NOW,
    env: fx.env,
    readers: { codexUsage: (home) => (home === slow ? never() : readUsage(home)) },
  });
  const ms = Date.now() - started;
  assert.ok(ms >= 5900 && ms < 8000, `${ms} ms`);
  assert.deepEqual(result.accounts.map((a) => [a.error, a.plan, states(a)]), [
    [null, 'max', ['read', 'read']],
    ['timeout', null, ['none', 'none']],
    [null, 'max', ['read', 'read']],
    [null, null, ['read', 'none']],
  ]);
});

test('four slow accounts still end the command under 8 seconds', async (t) => {
  const fx = setup(t);
  const homes = ['a', 'b', 'c', 'd'].map((name) => fx.claude(name, { windows: both(FAR), standIn: { hang: true } }));
  let started = Date.now();
  const command = fx.run(homes.flatMap((home) => option('claude', 'Personal', home)));
  let ms = Date.now() - started;
  assert.equal(command.status, 0, command.stderr);
  assert.ok(ms < 8000, `command: ${ms} ms`);
  assert.deepEqual(JSON.parse(command.stdout).accounts.map((a) => [a.plan, a.error, states(a)]), homes.map(() => [null, null, ['read', 'read']]));
  const pids = fx.calls().flatMap((call) => call.pids);
  assert.equal(pids.length, 8, 'four stand-ins and their children');
  assert.deepEqual(await gone(pids), []);

  // No source of any account answers at all.
  started = Date.now();
  const result = await accounts({
    accounts: homes.map((home, i) => ({ product: i % 2 ? 'codex' : 'claude', label: 'Trabajo', home })),
    env: fx.env,
    readers: { claudeWindows: never, codexUsage: never, claudePlan: never },
  });
  ms = Date.now() - started;
  assert.ok(ms < 8000, `no answer: ${ms} ms`);
  assert.deepEqual(result.accounts.map((a) => [a.plan, a.error, a.windows]), homes.map(() => [null, 'timeout', NO_WINDOWS]));
});

test('a source that is not of its form gives none', async (t) => {
  const fx = setup(t);
  const file = (windows) => JSON.stringify({ schema: 1, windows });
  const good = stored(62, at(3), at(-1));
  const texts = [
    'not json',
    JSON.stringify({ schema: 2, windows: both() }),
    'null',
    file({ five_hour: stored('31', at(3), at(-1)), seven_day: good }),
    file({ five_hour: stored(31, 'soon', at(-1)), seven_day: good }),
    file({ five_hour: stored(31, at(3), null), seven_day: good }),
    file({ five_hour: null }),
  ];
  const plain = path.join(fx.root, 'plain.txt');
  fs.writeFileSync(plain, 'x');
  const homes = [...texts.map((text, i) => fx.claude(`claude-${i}`, { file: text })), plain];
  const claude = await accounts({ accounts: homes.map((home) => ({ product: 'claude', label: 'Personal', home })), now: NOW, env: fx.env });
  assert.deepEqual(claude.accounts.map(states), [
    ['none', 'none'], ['none', 'none'], ['none', 'none'],
    ['none', 'read'], ['none', 'read'], ['none', 'read'],
    ['none', 'none'], ['none', 'none'],
  ]);

  const usage = { windows: [{ used_percent: NaN, window_minutes: 300, resets_at: null }, { used_percent: 5, window_minutes: 10080, resets_at: 1e20 }], time: NOW };
  const [codex] = (await accounts({ accounts: [{ product: 'codex', label: 'Personal', home: fx.root }], now: NOW, env: fx.env, readers: { codexUsage: () => usage } })).accounts;
  assert.deepEqual(codex.windows, NO_WINDOWS);
});

test('an auth answer with no plan word gives plan: null', async (t) => {
  const fx = setup(t);
  const cases = [
    { output: answer('x'.repeat(32)) },
    { output: answer('x'.repeat(33)) },
    { output: answer('two words') },
    { output: answer('') },
    { output: answer(5) },
    { output: '{"loggedIn":true}' },
    { output: 'null' },
    { output: 'not json' },
    { output: answer('max'), exit: 1 },
  ];
  const list = cases.map((standIn, i) => ({ product: 'claude', label: 'Personal', home: fx.claude(`claude-${i}`, { standIn }) }));
  const result = await accounts({ accounts: list, now: NOW, env: fx.env });
  assert.deepEqual(result.accounts.map((a) => a.plan), ['x'.repeat(32), ...cases.slice(1).map(() => null)]);
  assert.deepEqual(result.accounts.map((a) => a.error), cases.map(() => null));

  // No program at all on the search path.
  const absent = await accounts({ accounts: list.slice(0, 1), now: NOW, env: { ...fx.env, PATH: fx.folder('empty') } });
  assert.deepEqual([absent.accounts[0].plan, absent.accounts[0].error], [null, null]);
});

test('an account limit shorter than the plan limit ends the plan call and keeps the windows', async (t) => {
  const fx = setup(t);
  const home = fx.claude('claude', { windows: both(), standIn: { hang: true } });
  const result = await accounts({ accounts: [{ product: 'claude', label: 'Personal', home }], now: NOW, env: fx.env, limits: { accountMs: 2000, planMs: 15000 } });
  const [account] = result.accounts;
  assert.deepEqual([account.plan, account.error, states(account)], [null, 'timeout', ['read', 'read']]);
  const pids = fx.calls().flatMap((call) => call.pids);
  assert.equal(pids.length, 2, 'the stand-in and its child');
  assert.deepEqual(await gone(pids), []);
});

test('a home that is no folder gets no plan call', async (t) => {
  const fx = setup(t);
  const plain = path.join(fx.root, 'plain.txt');
  fs.writeFileSync(plain, 'x');
  const list = [path.join(fx.root, 'absent'), plain].map((home) => ({ product: 'claude', label: 'Personal', home }));
  const result = await accounts({ accounts: list, now: NOW, env: fx.env });
  assert.deepEqual(result.accounts.map((a) => [a.plan, a.error, a.windows]), list.map(() => [null, null, NO_WINDOWS]));
  assert.deepEqual(fx.calls(), []);
  assert.ok(!fs.existsSync(list[0].home));
});

test('the other argument errors have their fixed words', (t) => {
  const fx = setup(t);
  const home = fx.claude('claude');
  const refused = (...args) => {
    const { status, stdout, stderr } = fx.run(args);
    return [status, stdout, stderr];
  };
  assert.deepEqual(refused(), [1, '', 'accounts: no account given\n']);
  for (const args of [['--account'], ['--account', 'claude'], ['--account', `claude=${home}`], ['--account', 'claude=Personal=']]) {
    assert.deepEqual(refused(...args), [1, '', 'accounts: bad account\n'], args.join(' '));
  }
  for (const args of [['--root', home], [home], ['--help'], [...option('claude', 'Personal', home), '--limit']]) {
    assert.deepEqual(refused(...args), [1, '', 'accounts: unknown option\n'], args.join(' '));
  }
  assert.deepEqual(fx.calls(), []);
});

test('a usage file that is a link is not read', async (t) => {
  const fx = setup(t);
  const target = path.join(fx.folder('elsewhere'), 'other.json');
  fs.writeFileSync(target, JSON.stringify({ schema: 1, windows: both() }));
  const home = fx.claude('linked');
  fs.mkdirSync(path.dirname(usageFile(home)), { recursive: true });
  try {
    fs.symlinkSync(target, usageFile(home), 'file');
  } catch (e) {
    t.skip(`no link to a file can be made here (${e.code})`);
    return;
  }
  const [account] = (await accounts({ accounts: [{ product: 'claude', label: 'Personal', home }], now: NOW, env: fx.env })).accounts;
  assert.deepEqual([account.windows, account.readAt, account.error], [NO_WINDOWS, null, null]);
});

test('a value out of its form gives none for its window only', async (t) => {
  const fx = setup(t);
  const good = stored(62, at(3), at(-1));
  const bad = [
    stored(-5, at(3), at(-1)),
    stored(250, at(3), at(-1)),
    stored(31, at(3), '0'),
    stored(31, '2099-02-30T00:00:00.000Z', at(-1)),
    stored(31, at(3), '2026-02-30T11:00:00.000Z'),
    stored(31, '2099-01-01', at(-1)),
    stored(31, at(3), '2026-01-10T11:00:00+00:00'),
  ];
  // The ends of the range are readings, and so is a time with no fraction or a longer one.
  const fine = [stored(0, '2026-01-10T15:00:00Z', at(-1)), stored(100, at(3), '2026-01-10T11:00:00.123456Z')];
  const list = [...bad, ...fine].map((five_hour, i) => ({ product: 'claude', label: 'Personal', home: fx.claude(`claude-${i}`, { windows: { five_hour, seven_day: good } }) }));
  const claude = await accounts({ accounts: list, now: NOW, env: fx.env });
  assert.deepEqual(claude.accounts.map(states), [...bad.map(() => ['none', 'read']), ...fine.map(() => ['read', 'read'])]);

  const week = { used_percent: 40, window_minutes: 10080, resets_at: null };
  const snapshots = [
    { used_percent: -5, window_minutes: 300, resets_at: null },
    { used_percent: 250, window_minutes: 300, resets_at: null },
    { used_percent: 31, window_minutes: 300, resets_at: '4102444800' },
    { used_percent: 31, window_minutes: 300, resets_at: Infinity },
  ].map((fiveHour) => ({ windows: [fiveHour, week], time: NOW }));
  const codex = await accounts({
    accounts: snapshots.map((usage, i) => ({ product: 'codex', label: 'Personal', home: String(i) })),
    now: NOW,
    env: fx.env,
    readers: { codexUsage: (home) => snapshots[home] },
  });
  assert.deepEqual(codex.accounts.map(states), snapshots.map(() => ['none', 'read']));
});

test('a bad label or product with an at sign is not echoed', (t) => {
  const fx = setup(t);
  const home = fx.claude('claude');
  const refused = (product, label) => {
    const { status, stdout, stderr } = fx.run(option(product, label, home));
    return [status, stdout, stderr];
  };
  // The second one has its sign past the part of a value that is shown.
  for (const address of [MAIL, `${'a'.repeat(50)}${MAIL}`]) {
    assert.deepEqual(refused('claude', address), [1, '', 'accounts: bad label\n']);
    assert.deepEqual(refused(address, 'Personal'), [1, '', 'accounts: bad product\n']);
  }
  assert.deepEqual(refused('claude', 'Home'), [1, '', 'accounts: bad label Home\n']);
  assert.deepEqual(refused('gpt', 'Personal'), [1, '', 'accounts: bad product gpt\n']);
  assert.deepEqual(fx.calls(), []);
});

test('the command answers when it is started through a link to its folder', (t) => {
  const fx = setup(t);
  const holder = fs.mkdtempSync(path.join(os.tmpdir(), 'accounts-link-'));
  const link = path.join(holder, 'viewer');
  // The link goes first: a recursive delete must never reach what it points at.
  t.after(() => { fs.rmSync(link, { force: true, recursive: false }); fs.rmdirSync(holder); });
  try {
    fs.symlinkSync(path.dirname(COMMAND), link, 'junction');
  } catch (e) {
    t.skip(`no link to a folder can be made here (${e.code})`);
    return;
  }
  const result = fx.run(option('codex', 'Personal', fx.codex('codex')), { script: path.join(link, 'accounts.mjs') });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).accounts.length, 1);
});

test('a_codex_account_shows_the_count_of_the_stand_in', async (t) => {
  const fx = setup(t);
  const server = fx.appServer('two-credits');
  const home = fx.codex('codex', { primary: codexWindow(12.5, 300, at(2)) });
  const before = contents(home);
  const list = [{ product: 'codex', label: 'Personal', home }, { product: 'claude', label: 'Trabajo', home: fx.claude('claude') }];
  const result = await accounts({ accounts: list, now: NOW, env: server.env });
  assert.deepEqual(result.accounts.map((a) => [a.resetCredits, a.error, states(a)]), [[2, null, ['read', 'none']], [null, null, ['none', 'none']]]);
  assert.equal(JSON.parse(server.note('environment.json')).codexHome, home);
  assert.deepEqual(contents(home), before);

  // Only a Codex account whose home is a folder asks for the count.
  const asked = [];
  const none = [{ product: 'claude', label: 'Personal', home: fx.claude('other') }, { product: 'codex', label: 'Trabajo', home: path.join(fx.root, 'absent') }];
  const unasked = await accounts({ accounts: none, now: NOW, env: fx.env, readers: { codexCredits: (dir) => asked.push(dir) } });
  assert.deepEqual([asked, unasked.accounts.map((a) => a.resetCredits)], [[], [null, null]]);
});

test('a_count_that_does_not_come_in_its_time_gives_null_and_no_error', async (t) => {
  const fx = setup(t);
  const home = fx.codex('codex', { primary: codexWindow(12.5, 300, at(2)) });
  const list = [{ product: 'codex', label: 'Personal', home }];
  const shown = async (options) => {
    const [account] = (await accounts({ accounts: list, now: NOW, env: fx.env, ...options })).accounts;
    return [account, [account.resetCredits, account.error, states(account)]];
  };
  const NO_COUNT = [null, null, ['read', 'none']];

  // Through the real source, with a server that never answers.
  const server = fx.appServer('silent');
  assert.deepEqual((await shown({ env: server.env, limits: { creditsMs: 4000 } }))[1], NO_COUNT);
  assert.deepEqual(await gone([Number(server.note('server.pid'))]), []);

  // A source that answers late is told to stop, and its answer changes nothing.
  let told;
  let answer;
  const late = (dir, limitMs, signal) => new Promise((resolve) => { told = { limitMs, signal }; answer = resolve; });
  const [account, figures] = await shown({ readers: { codexCredits: late }, limits: { creditsMs: 200 } });
  assert.deepEqual(figures, NO_COUNT);
  assert.ok(told.limitMs > 0 && told.limitMs <= 200, `${told.limitMs} ms`);
  assert.equal(told.signal.aborted, true);
  answer(5);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(account.resetCredits, null);

  // The time the account has left is the limit when it is the shorter one, and running out of it is no error either.
  assert.deepEqual((await shown({ readers: { codexCredits: late }, limits: { accountMs: 400 } }))[1], NO_COUNT);
  assert.ok(told.limitMs <= 400, `${told.limitMs} ms`);

  for (const codexCredits of [() => { throw new Error('no'); }, () => Promise.reject(new Error('no')), () => -1, () => 1.5, () => '2']) {
    assert.deepEqual((await shown({ readers: { codexCredits } }))[1], NO_COUNT);
  }
});

const codexUsageOf = (usedPercent) => ({ windows: [{ used_percent: usedPercent, window_minutes: 300, resets_at: null }], time: NOW });
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

test('a count that comes after its limit is not shown, also when the records come later still', async (t) => {
  const fx = setup(t);
  const [account] = (await accounts({
    accounts: [{ product: 'codex', label: 'Personal', home: fx.codex('codex') }],
    now: NOW,
    env: fx.env,
    limits: { creditsMs: 100 },
    readers: { codexCredits: () => sleep(400).then(() => 2), codexUsage: () => sleep(900).then(() => codexUsageOf(5)) },
  })).accounts;
  assert.deepEqual([account.resetCredits, account.error, states(account)], [null, null, ['read', 'none']]);
});

test('the limit of the count starts when the source of the count is called', async (t) => {
  const fx = setup(t);
  let told;
  // The records are read in one step that keeps everything else waiting.
  const codexUsage = () => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700);
    return codexUsageOf(5);
  };
  const codexCredits = (home, limitMs) => {
    told = limitMs;
    return sleep(20).then(() => 4);
  };
  const [account] = (await accounts({
    accounts: [{ product: 'codex', label: 'Personal', home: fx.codex('codex') }],
    now: NOW,
    env: fx.env,
    limits: { creditsMs: 300 },
    readers: { codexUsage, codexCredits },
  })).accounts;
  assert.deepEqual([told, account.resetCredits, account.error], [300, 4, null]);
});

test('the command reads a count, and names on stderr the one it could not read', (t) => {
  const fx = setup(t);
  const home = fx.codex('codex', { primary: codexWindow(1, 300, FAR) });
  const run = (behaviour) => fx.run(option('codex', 'Personal', home), { env: fx.appServer(behaviour).env });
  const good = run('two-credits');
  assert.deepEqual([good.status, good.stderr], [0, '']);
  const [account] = JSON.parse(good.stdout).accounts;
  assert.equal(account.resetCredits, 2);

  // The whole line is pinned, so it holds no text of the server and no path.
  const bad = run('error-at-read');
  assert.deepEqual([bad.status, bad.stderr], [0, 'accounts: credits not read label=Personal cause=error-answer rpc_code=-32601\n']);
  assert.deepEqual(Object.keys(JSON.parse(bad.stdout)), ['schema', 'readAt', 'accounts']);
  assert.deepEqual(JSON.parse(bad.stdout).accounts, [{ ...account, resetCredits: null }]);
});

test('a count that could not be read is handed to the caller with its cause word, and nothing is written', async (t) => {
  const fx = setup(t);
  const home = fx.codex('codex');
  const written = t.mock.method(process.stderr, 'write');
  const noted = async (options, list = [{ product: 'codex', label: 'Trabajo', home }]) => {
    const notes = [];
    const result = await accounts({ accounts: list, now: NOW, env: fx.env, notes, ...options });
    assert.deepEqual(result.accounts.map((a) => [a.resetCredits, a.error]), list.map(() => [null, null]));
    assert.deepEqual(Object.keys(result), ['schema', 'readAt', 'accounts']);
    return notes;
  };
  const failing = (failure) => ({ readers: { codexCredits: () => Promise.reject(failure) } });
  const line = (words) => [`credits not read label=Trabajo cause=${words}`];

  for (const [failure, words] of [
    [{ cause: 'timeout' }, 'timeout'],
    [{ cause: 'exit', exitCode: 2 }, 'exit exit_code=2'],
    [{ cause: 'exit', exitCode: 'signal' }, 'exit exit_code=signal'],
    [{ cause: 'error-answer', rpcCode: -32601 }, 'error-answer rpc_code=-32601'],
    [{ cause: 'bad-output' }, 'bad-output'],
    [{ cause: 'bad_shim' }, 'bad_shim'],
    [{ cause: 'bad_home' }, 'bad_home'],
    [{ cause: 'spawn_failed' }, 'spawn_failed'],
    [{ cause: 'spawn_failed code=ENOENT' }, 'spawn_failed code=ENOENT'],
    // Nothing that is not of its form is printed.
    [{ cause: MAIL, exitCode: MAIL, rpcCode: home }, 'failed'],
    [{ cause: `timeout ${home}` }, 'failed'],
    [{ cause: `spawn_failed code=${home}` }, 'failed'],
    [new Error(MAIL), 'failed'],
    [null, 'failed'],
  ]) assert.deepEqual(await noted(failing(failure)), line(words), words);
  // No codex on the search path, through the real source.
  assert.deepEqual(await noted({}), line('not_found'));
  assert.deepEqual(await noted({ limits: { creditsMs: 100 }, readers: { codexCredits: never } }), line('timeout'));

  // No line for an answer that names no count, for a Claude account or for a home that is no folder.
  assert.deepEqual(await noted({ readers: { codexCredits: () => null } }), []);
  const others = [{ product: 'claude', label: 'Personal', home: fx.claude('claude') }, { product: 'codex', label: 'Trabajo', home: path.join(fx.root, 'absent') }];
  assert.deepEqual(await noted({}, others), []);
  assert.equal(written.mock.callCount(), 0);
});
