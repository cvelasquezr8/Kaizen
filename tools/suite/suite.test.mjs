// Every test runs suite.mjs on a throwaway root with its own RAM queue home and a fixed free-memory reading. The only run over the
// real repository is --list, which runs nothing.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { enqueue, remove, renewSuite, tryAdmit, withLock } from '../memcheck/ramqueue.mjs';

const SUITE = fileURLToPath(new URL('./suite.mjs', import.meta.url));
const SESSION = 'suite-test-session';

const scratch = [];
after(() => scratch.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })));
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-'));
  scratch.push(dir);
  return dir;
};
const write = (root, rel, text) => {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const fixture = (files) => {
  const root = tmp();
  for (const [rel, text] of Object.entries(files)) write(root, rel, text);
  return root;
};
const read = (root, rel) => (fs.existsSync(path.join(root, rel)) ? fs.readFileSync(path.join(root, rel), 'utf8').trim().split('\n') : []);

// NODE_TEST_CONTEXT stays in the environment on purpose: the suite must not pass it on, or the test runner it starts runs nothing.
const env = (extra = {}) => {
  const e = { ...process.env };
  delete e.KAIZEN_ROOT;
  delete e.KAIZEN_MEMCHECK_FAKE_FREE_FILE;
  return {
    ...e, KAIZEN_GUARD_HOME: tmp(), KAIZEN_GUARD_TEST: '1', KAIZEN_MEMCHECK_FAKE_FREE_GB: '50', KAIZEN_RAMQUEUE_GRACE_MS: '0',
    KAIZEN_RAMQUEUE_POLL_MS: '50', KAIZEN_RAMQUEUE_USER_HOME: tmp(), CLAUDE_CODE_SESSION_ID: SESSION, ...extra,
  };
};
const run = (args, e = env()) => {
  const r = spawnSync(process.execPath, [SUITE, ...args], { env: e, encoding: 'utf8', timeout: 90000 });
  // durations vary: 0.4s) reads as T)
  const lines = `${r.stdout}${r.stderr}`.split(/\r?\n/).filter(Boolean).map((l) => l.replace(/\d+\.\d+s\)/, 'T)').replace(/^time \d+\.\d+s$/, 'time T'));
  return { code: r.status, lines, out: lines.join('\n') };
};

const PASS = "import test from 'node:test';\ntest('passes', () => {});\n";
const FAIL = "import test from 'node:test';\ntest('fails', () => { throw new Error('always'); });\n";
const body = (code) => `import fs from 'node:fs';\nimport path from 'node:path';\nimport test from 'node:test';\ntest('t', async () => {\n${code}\n});\n`;
const LOG = (name) => body(`fs.appendFileSync('order.log', '${name}\\n');`);
// fails the first time it runs in this root, passes after that
const FLAKY = body("fs.appendFileSync('order.log', 'flaky\\n');\nif (!fs.existsSync('flaky.seen')) { fs.writeFileSync('flaky.seen', ''); throw new Error('first run'); }");
// fails when another file is running at the same time
const ALONE = body("fs.closeSync(fs.openSync('busy', 'wx'));\nawait new Promise((r) => setTimeout(r, 300));\nfs.rmSync('busy');\nfs.appendFileSync('pids.log', process.pid + '\\n');");
const HANG = "fs.appendFileSync('pids.log', process.pid + '\\n');\nawait new Promise((r) => setTimeout(r, 120000));";
const TICKETS = `const dir = path.join(process.env.KAIZEN_GUARD_HOME, 'ramqueue');
const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith('.json') && n !== 'meta.json') : [];
fs.appendFileSync('tickets.log', JSON.stringify(names.map((n) => JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')))) + '\\n');`;
const ticketsIn = (home) => {
  const dir = path.join(home, 'ramqueue');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith('.json') && n !== 'meta.json') : [];
};

// ---- what runs ------------------------------------------------------------------------------------------------------

test('checks run first, then every test file under the root, sorted', () => {
  const root = fixture({
    'sub/b.test.mjs': LOG('sub/b'),
    'a.test.mjs': LOG('a'),
    'checks/check-b.mjs': "import fs from 'node:fs';\nfs.appendFileSync('order.log', 'check-b\\n');\n",
    'checks/check-a.mjs': "import fs from 'node:fs';\nfs.appendFileSync('order.log', 'check-a\\n');\n",
  });
  const r = run(['--root', root]);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(read(root, 'order.log'), ['check-a', 'check-b', 'a', 'sub/b']);
  assert.deepEqual(r.lines, [
    'check ok checks/check-a.mjs (T)',
    'check ok checks/check-b.mjs (T)',
    'ok a.test.mjs (T)',
    'ok sub/b.test.mjs (T)',
    'checks ok 2, warn 0, fail 0',
    'files 2',
    'fail 0',
    'flaky 0',
    'shared 0',
    'time T',
  ]);
});

test('node_modules, .git and folders with their own .git entry are left out; only checks/ of the root holds checks', () => {
  const root = fixture({
    'a.test.mjs': PASS,
    '.hidden/h.test.mjs': PASS,
    'checks/check-a.mjs': '',
    'checks/check-a.test.mjs': PASS,
    'checks/helper.mjs': '',
    'sub/checks/check-no.mjs': '',
    'sub/b.test.mjs': PASS,
    'node_modules/m/x.test.mjs': FAIL,
    '.git/g.test.mjs': FAIL,
    'clone/.git/HEAD': 'ref: refs/heads/main\n',
    'clone/c.test.mjs': FAIL,
    'tree/.git': 'gitdir: elsewhere\n',
    'tree/t.test.mjs': FAIL,
    'sub/deep/tree/.git': 'gitdir: elsewhere\n',
    'sub/deep/tree/d.test.mjs': FAIL,
  });
  const r = run(['--root', root, '--list']);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.lines, ['checks/check-a.mjs', '.hidden/h.test.mjs', 'a.test.mjs', 'checks/check-a.test.mjs', 'sub/b.test.mjs']);
});

test('a test file under a dot folder is run, not only listed', () => {
  const root = fixture({ '.hidden/h.test.mjs': LOG('hidden') });
  const r = run(['--root', root]);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(read(root, 'order.log'), ['hidden']);
});

test('each file runs alone, in its own process', () => {
  const root = fixture({ 'a.test.mjs': ALONE, 'b.test.mjs': ALONE, 'c.test.mjs': ALONE });
  const r = run(['--root', root]);
  assert.equal(r.code, 0, r.out);
  assert.equal(new Set(read(root, 'pids.log')).size, 3);
});

test('--list runs nothing', () => {
  const root = fixture({ 'a.test.mjs': LOG('a'), 'checks/check-a.mjs': "import fs from 'node:fs';\nfs.writeFileSync('ran', '');\n" });
  const r = run(['--root', root, '--list']);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.lines, ['checks/check-a.mjs', 'a.test.mjs']);
  assert.equal(fs.existsSync(path.join(root, 'ran')), false);
  assert.equal(fs.existsSync(path.join(root, 'order.log')), false);
});

test('--only matches the path from the root, for checks and test files', () => {
  const root = fixture({ 'a.test.mjs': LOG('a'), 'sub/b.test.mjs': LOG('b'), 'sub/deep/c.test.mjs': LOG('c'), 'checks/check-a.mjs': '', 'checks/check-a.test.mjs': PASS });
  const list = (glob) => run(['--root', root, '--list', '--only', glob]).lines;
  assert.deepEqual(list('*.test.mjs'), ['a.test.mjs']);
  assert.deepEqual(list('**/*.test.mjs'), ['a.test.mjs', 'checks/check-a.test.mjs', 'sub/b.test.mjs', 'sub/deep/c.test.mjs']);
  assert.deepEqual(list('sub/**'), ['sub/b.test.mjs', 'sub/deep/c.test.mjs']);
  assert.deepEqual(list('sub/?.test.mjs'), ['sub/b.test.mjs']);
  assert.deepEqual(list('sub\\b.test.mjs'), ['sub/b.test.mjs']);
  assert.deepEqual(list('checks/*'), ['checks/check-a.mjs', 'checks/check-a.test.mjs']);
  const r = run(['--root', root, '--only', 'sub/*']);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(read(root, 'order.log'), ['b']);
  assert.ok(r.lines.includes('checks ok 0, warn 0, fail 0') && r.lines.includes('files 1'), r.out);
});

test('a run that would do nothing exits 2', () => {
  const root = fixture({ 'a.test.mjs': PASS });
  for (const args of [['--root', root, '--only', 'nope*'], ['--root', root, '--only', 'nope*', '--list'], ['--root', tmp()]]) {
    const r = run(args);
    assert.equal(r.code, 2, `${args.join(' ')}\n${r.out}`);
    assert.match(r.out, /^suite: nothing matches/);
  }
});

test('bad arguments exit 2 with the usage line and run nothing', () => {
  const root = fixture({ 'a.test.mjs': LOG('a') });
  for (const extra of [['--nope'], ['--only'], ['--timeout'], ['--timeout', '0'], ['--timeout', 'abc'], ['--timeout', '2147484'], ['--root']]) {
    const r = run(['--root', root, ...extra]);
    assert.equal(r.code, 2, `${extra.join(' ')}\n${r.out}`);
    assert.equal(r.out, 'usage: node tools/suite/suite.mjs [--root <dir>] [--only <glob>] [--list] [--timeout <seconds>] [--jobs <n>]');
  }
  assert.equal(fs.existsSync(path.join(root, 'order.log')), false);
  const r = run(['--root', path.join(root, 'missing')]);
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /^suite: not a folder: /);
});

test('the root is --root, else KAIZEN_ROOT, else the repository that holds suite.mjs', () => {
  const one = fixture({ 'one.test.mjs': PASS });
  const two = fixture({ 'two.test.mjs': PASS });
  assert.deepEqual(run(['--list'], env({ KAIZEN_ROOT: one })).lines, ['one.test.mjs']);
  assert.deepEqual(run(['--list', '--root', two], env({ KAIZEN_ROOT: one })).lines, ['two.test.mjs']);
  const own = run(['--list']).lines;
  assert.ok(own.includes('checks/check-core.mjs') && own.includes('tools/suite/suite.test.mjs'), own.join('\n'));
});

test('every check and test file gets the root as cwd and KAIZEN_ROOT, and a check gets no argument', () => {
  const probe = `const real = (p) => fs.realpathSync.native(p);
const root = real(path.dirname(fileURLToPath(import.meta.url)) + '/..');
if (real(process.cwd()) !== root || real(process.env.KAIZEN_ROOT) !== root || process.argv.length !== 2) process.exit(1);
`;
  const root = fixture({
    'checks/check-a.mjs': `import fs from 'node:fs';\nimport path from 'node:path';\nimport { fileURLToPath } from 'node:url';\n${probe}`,
    'sub/a.test.mjs': body("if (fs.realpathSync.native(process.cwd()) !== fs.realpathSync.native(process.env.KAIZEN_ROOT) || !fs.existsSync('sub/a.test.mjs')) throw new Error('wrong root');"),
  });
  const r = run(['--root', root], env({ KAIZEN_ROOT: tmp() }));
  assert.equal(r.code, 0, r.out);
});

// ---- results --------------------------------------------------------------------------------------------------------

test('a failing file is run again alone at the end, and fails only when it fails twice', () => {
  const root = fixture({ 'a.test.mjs': FAIL, 'b.test.mjs': FLAKY, 'c.test.mjs': LOG('c') });
  const r = run(['--root', root]);
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(read(root, 'order.log'), ['flaky', 'c', 'flaky']);
  assert.deepEqual(r.lines.filter((l) => !l.startsWith('  | ')), [
    'FAIL a.test.mjs (exit 1, T)',
    'FAIL b.test.mjs (exit 1, T)',
    'ok c.test.mjs (T)',
    'rerun a.test.mjs',
    'FAIL a.test.mjs (exit 1, T)',
    'rerun b.test.mjs',
    'ok b.test.mjs (T)',
    'checks ok 0, warn 0, fail 0',
    'files 3',
    'fail 1: a.test.mjs',
    'flaky 1: b.test.mjs',
    'shared 0',
    'time T',
  ]);
});

test('a flake alone exits 0', () => {
  const r = run(['--root', fixture({ 'b.test.mjs': FLAKY })]);
  assert.equal(r.code, 0, r.out);
  assert.ok(r.lines.includes('fail 0') && r.lines.includes('flaky 1: b.test.mjs'), r.out);
});

test('a check is ok, warn or fail by its exit code and WARN lines, runs once, and a failed one makes the exit 1', () => {
  const check = (output, code = 0) => `import fs from 'node:fs';\nimport { fileURLToPath } from 'node:url';\nfs.appendFileSync('order.log', fileURLToPath(import.meta.url).split(/[\\\\/]/).pop() + '\\n');\n${output}\nprocess.exit(${code});\n`;
  const root = fixture({
    'checks/check-a-ok.mjs': check("console.log('PASS 1 a WARN in the middle of a line');\nconsole.log('SKIP 2 nothing to do');\nconsole.log('WARNING: not the word');"),
    'checks/check-b-warn.mjs': check("console.log('PASS 1');\nconsole.log('WARN x.md | budget | over');"),
    'checks/check-c-warn.mjs': check("console.log('PROMPTS WARN (2 findings)');"),
    'checks/check-d-warn.mjs': check("console.error('BRAIN-AGNOSTIC WARN (stderr)');"),
    'checks/check-e-fail.mjs': check("console.log('WARN x');", 1),
    'checks/check-f-fail.mjs': check("console.log('X COULD NOT CHECK');", 2),
  });
  const r = run(['--root', root]);
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(r.lines.filter((l) => !l.startsWith('  | ')), [
    'check ok checks/check-a-ok.mjs (T)',
    'check WARN checks/check-b-warn.mjs (T)',
    'check WARN checks/check-c-warn.mjs (T)',
    'check WARN checks/check-d-warn.mjs (T)',
    'check FAIL checks/check-e-fail.mjs (exit 1, T)',
    'check FAIL checks/check-f-fail.mjs (exit 2, T)',
    'checks ok 1, warn 3, fail 2',
    'files 0',
    'fail 0',
    'flaky 0',
    'shared 0',
    'time T',
  ]);
  assert.equal(read(root, 'order.log').length, 6);
});

test('a check that needs an argument is not run and counts as warn', () => {
  const root = fixture({ 'checks/check-lessons.mjs': "import fs from 'node:fs';\nfs.writeFileSync('ran', '');\nprocess.exit(2);\n" });
  const r = run(['--root', root]);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.lines.slice(0, 2), ['check WARN checks/check-lessons.mjs: needs <item-dir>, not run', 'checks ok 0, warn 1, fail 0']);
  assert.equal(fs.existsSync(path.join(root, 'ran')), false);
});

const gone = async (pid) => {
  for (let i = 0; i < 100; i++) {
    try { process.kill(pid, 0); } catch { return true; }
    await delay(100);
  }
  return false;
};

test('a file over the time limit is killed with its processes and counts as a failure', async () => {
  const root = fixture({ 'hang.test.mjs': body(HANG) });
  const r = run(['--root', root, '--timeout', '3']);
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(r.lines.slice(0, 3), ['FAIL hang.test.mjs (timeout after 3s)', 'rerun hang.test.mjs', 'FAIL hang.test.mjs (timeout after 3s)']);
  assert.ok(r.lines.includes('fail 1: hang.test.mjs'), r.out);
  const pids = read(root, 'pids.log').map(Number);
  assert.equal(pids.length, 2);
  for (const pid of pids) assert.ok(await gone(pid), `process ${pid} is still alive`);
});

test('a timed-out file gets the second run; a timed-out check does not', () => {
  const root = fixture({
    'once.test.mjs': body(`if (!fs.existsSync('once.seen')) { fs.writeFileSync('once.seen', ''); ${HANG} }`),
    'checks/check-hang.mjs': 'setTimeout(() => {}, 120000);\n',
  });
  const r = run(['--root', root, '--timeout', '3']);
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(r.lines.slice(0, 4), ['check FAIL checks/check-hang.mjs (timeout after 3s)', 'FAIL once.test.mjs (timeout after 3s)', 'rerun once.test.mjs', 'ok once.test.mjs (T)']);
  assert.ok(r.lines.includes('checks ok 0, warn 0, fail 1') && r.lines.includes('flaky 1: once.test.mjs'), r.out);
});

// ---- the RAM queue --------------------------------------------------------------------------------------------------

test('one lease covers every test file, held while each runs and gone at the end; checks take none', () => {
  const root = fixture({
    'a.test.mjs': body(TICKETS),
    'b.test.mjs': body(TICKETS),
    'checks/check-a.mjs': `import fs from 'node:fs';\nimport path from 'node:path';\n${TICKETS}\n`,
  });
  const e = env();
  const r = run(['--root', root, '--only', '**'], e);
  assert.equal(r.code, 0, r.out);
  const [check, first, second] = read(root, 'tickets.log').map((l) => JSON.parse(l));
  assert.deepEqual(check, []);
  for (const held of [first, second]) {
    assert.equal(held.length, 1);
    const [t] = held;
    assert.deepEqual([t.session, t.tool, t.command, t.needGb, t.background], [SESSION, 'Bash', 'node --test', 6, false]);
    assert.ok(t.admittedAt != null && Number.isInteger(t.ownerPid), JSON.stringify(t));
  }
  assert.deepEqual([second[0].id, second[0].admittedAt], [first[0].id, first[0].admittedAt]);
  assert.doesNotMatch(r.out, /waiting|new turn/);
  assert.deepEqual(ticketsIn(e.KAIZEN_GUARD_HOME), []);
});

// Starts the runner without waiting for it, so a test can change the queue while it waits.
function start(t, args, e, nodeArgs = []) {
  const child = spawn(process.execPath, [...nodeArgs, SUITE, ...args], { env: e });
  t.after(() => child.kill());
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const done = new Promise((resolve) => child.on('close', (code) => resolve({ code, out })));
  const until = async (text) => {
    const end = Date.now() + 30000;
    while (!out.includes(text)) {
      if (Date.now() > end || child.exitCode !== null) assert.fail(`no line "${text}"\n${out}`);
      await delay(25);
    }
  };
  return { done, until };
}
const times = (out, text) => out.split(text).length - 1;
// a fixed reading that the test can change while the runner waits
const memory = (gb) => {
  const file = path.join(tmp(), 'free');
  fs.writeFileSync(file, gb);
  return { file, set: (v) => fs.writeFileSync(file, v), env: env({ KAIZEN_MEMCHECK_FAKE_FREE_FILE: file }) };
};
const LOW = 'waiting a.test.mjs: memory is low (1 GB free, needs 6 GB)';
const LOW_FULL = LOW.replace('a.test.mjs', 'the full suite');

test('it waits for memory with no limit, says why once, and the time limit starts after the wait', { timeout: 60000 }, async (t) => {
  const root = fixture({ 'a.test.mjs': LOG('a') });
  const mem = memory('1');
  const s = start(t, ['--root', root, '--timeout', '3'], mem.env);
  await s.until(LOW_FULL);
  await delay(4000);
  assert.equal(fs.existsSync(path.join(root, 'order.log')), false);
  mem.set('50');
  const r = await s.done;
  assert.equal(r.code, 0, r.out);
  assert.equal(times(r.out, 'waiting the full suite'), 1, r.out);
});

test('it says each new reason: a lease of its own session, then memory', { timeout: 60000 }, async (t) => {
  const root = fixture({ 'a.test.mjs': LOG('a') });
  const mem = memory('1');
  const dir = path.join(mem.env.KAIZEN_GUARD_HOME, 'ramqueue');
  const lease = enqueue({ session: SESSION, tool: 'Bash', command: 'npm test', needGb: 0, ownerPid: process.pid }, { dir });
  assert.equal(tryAdmit(lease.id, { dir, graceMs: 0, measure: () => ({ ok: true, freeGb: 50 }) }).admitted, true);
  const s = start(t, ['--root', root, '--only', '**'], mem.env);
  await s.until('waiting a.test.mjs: this session already holds a heavy-work lease');
  remove(lease.id, dir);
  await s.until(LOW);
  mem.set('50');
  const r = await s.done;
  assert.equal(r.code, 0, r.out);
});

test('it queues again when its waiting ticket is pruned', { timeout: 60000 }, async (t) => {
  const root = fixture({ 'a.test.mjs': LOG('a') });
  const mem = memory('1');
  const home = mem.env.KAIZEN_GUARD_HOME;
  const s = start(t, ['--root', root], mem.env);
  await s.until(LOW_FULL);
  const before = ticketsIn(home);
  assert.equal(before.length, 1);
  fs.rmSync(path.join(home, 'ramqueue', before[0]));
  await s.until('waiting the full suite: the waiting ticket was pruned, queuing again');
  await s.until(`pruned, queuing again\n${LOW_FULL}`);
  assert.equal(ticketsIn(home).length, 1);
  assert.notDeepEqual(ticketsIn(home), before);
  mem.set('50');
  const r = await s.done;
  assert.equal(r.code, 0, r.out);
});

test('a paused session waits, and goes on when the pause is lifted', { timeout: 60000 }, async (t) => {
  const root = fixture({ 'a.test.mjs': LOG('a') });
  const e = env();
  const turns = path.join(e.KAIZEN_GUARD_HOME, 'state', 'session-turns.json');
  write(e.KAIZEN_GUARD_HOME, 'state/session-turns.json', JSON.stringify({ version: 1, coordinator: null, sessions: [{ session: SESSION, state: 'pause', setAt: Date.now(), expiresAt: Date.now() + 600000 }] }));
  const s = start(t, ['--root', root], e);
  await s.until('waiting the full suite: the session coordinator paused this session');
  await delay(500);
  assert.equal(fs.existsSync(path.join(root, 'order.log')), false);
  fs.rmSync(turns);
  const r = await s.done;
  assert.equal(r.code, 0, r.out);
  assert.equal(times(r.out, 'paused this session'), 1, r.out);
});

test('a queue error runs the file anyway', () => {
  const root = fixture({ 'a.test.mjs': LOG('a') });
  const home = path.join(tmp(), 'a-file');
  fs.writeFileSync(home, '');
  const r = run(['--root', root], env({ KAIZEN_GUARD_HOME: home }));
  assert.equal(r.code, 0, r.out);
  assert.match(r.lines[0], /^RAM queue unavailable, running the full suite anyway: /);
  assert.deepEqual(read(root, 'order.log'), ['a']);
});

test('a measurement error runs the file anyway and leaves no ticket', () => {
  const root = fixture({ 'a.test.mjs': LOG('a') });
  const e = env({ KAIZEN_MEMCHECK_FAKE_FREE_GB: 'error' });
  const r = run(['--root', root], e);
  assert.equal(r.code, 0, r.out);
  assert.equal(r.lines[0], 'memory measurement failed, running the full suite anyway: measurement error: fixed test reading failed');
  assert.deepEqual(read(root, 'order.log'), ['a']);
  assert.deepEqual(ticketsIn(e.KAIZEN_GUARD_HOME), []);
});

// ---- one lease for the whole run ------------------------------------------------------------------------------------

// The ticket ids each test file saw in the queue while it ran, one list for each run of a file.
const seenIds = (root) => read(root, 'tickets.log').map((l) => JSON.parse(l).filter((t) => t.admittedAt != null && t.session === SESSION).map((t) => t.id));
// Run by a test file: it leaves the queue a ticket of another caller, as that caller would have written it.
const TICKET_OF = (id, fields) => `fs.writeFileSync(path.join(process.env.KAIZEN_GUARD_HOME, 'ramqueue', '${id}.json'), JSON.stringify({ id: '${id}', cwd: '/w', toolUseId: null, tool: 'Bash', command: 'npm test', needGb: 6, ownerPid: null, hookPid: ${process.pid}, background: false, ttlMs: 900000, ${fields} }));`;
const WAITER = (id, session, ageS) => TICKET_OF(id, `session: '${session}', enqueuedAt: Date.now() - ${ageS * 1000}, heartbeatAt: Date.now(), admittedAt: null`);
// a.test.mjs does something to the queue or the machine after it noted its lease; b.test.mjs only notes what it sees.
const between = (action) => fixture({ 'a.test.mjs': body(`${TICKETS}\n${action}`), 'b.test.mjs': body(TICKETS) });
const oneLease = (root, e, r) => {
  assert.equal(r.code, 0, r.out);
  const [first, second] = seenIds(root);
  assert.equal(first.length, 1, r.out);
  assert.deepEqual(second, first, r.out);
  assert.deepEqual(ticketsIn(e.KAIZEN_GUARD_HOME), []);
};
// The lease was given back before b.test.mjs, which ran under another one; none is left.
const newLease = (root, home) => {
  const [first, second] = seenIds(root);
  assert.equal(second.length, 1);
  assert.notDeepEqual(second, first);
  assert.deepEqual(ticketsIn(home), []);
};

test('second runs keep the same lease, and none is left after a failure', () => {
  const root = fixture({ 'a.test.mjs': body(`${TICKETS}\nthrow new Error('always');`), 'b.test.mjs': body(TICKETS) });
  const e = env();
  const r = run(['--root', root], e);
  assert.equal(r.code, 1, r.out);
  const ids = seenIds(root);
  assert.equal(ids.length, 3, r.out);
  assert.equal(new Set(ids.flat()).size, 1, r.out);
  assert.doesNotMatch(r.out, /waiting|new turn/);
  assert.deepEqual(ticketsIn(e.KAIZEN_GUARD_HOME), []);
});

test('memory too low before a later file gives the lease back, says why and waits for a new turn', { timeout: 60000 }, async (t) => {
  const root = between("fs.writeFileSync(process.env.KAIZEN_MEMCHECK_FAKE_FREE_FILE, '1');");
  const mem = memory('50');
  const s = start(t, ['--root', root], mem.env);
  await s.until('new turn for b.test.mjs: memory is low (1 GB free, needs 6 GB)');
  await s.until('waiting b.test.mjs: memory is low (1 GB free, needs 6 GB)');
  mem.set('50');
  const r = await s.done;
  assert.equal(r.code, 0, r.out);
  newLease(root, mem.env.KAIZEN_GUARD_HOME);
});

test('memory held back for a job another session just started counts before a later file', { timeout: 60000 }, async (t) => {
  const root = between(TICKET_OF('other-lease', "session: 'other', enqueuedAt: Date.now(), admittedAt: Date.now()"));
  const e = env({ KAIZEN_MEMCHECK_FAKE_FREE_GB: '8' });
  const s = start(t, ['--root', root], e);
  await s.until('new turn for b.test.mjs: memory is low (8 GB free, needs 6 GB, 6 GB reserved for new jobs)');
  remove('other-lease', path.join(e.KAIZEN_GUARD_HOME, 'ramqueue'));
  const r = await s.done;
  assert.equal(r.code, 0, r.out);
  newLease(root, e.KAIZEN_GUARD_HOME);
});

test('a session paused before a later file gives the lease back and waits for the pause to end', { timeout: 60000 }, async (t) => {
  const pause = `fs.mkdirSync(path.join(process.env.KAIZEN_GUARD_HOME, 'state'), { recursive: true });
fs.writeFileSync(path.join(process.env.KAIZEN_GUARD_HOME, 'state', 'session-turns.json'), JSON.stringify({ version: 1, coordinator: null, sessions: [{ session: '${SESSION}', state: 'pause', setAt: Date.now(), expiresAt: Date.now() + 600000 }] }));`;
  const root = between(pause);
  const e = env();
  const s = start(t, ['--root', root], e);
  await s.until('new turn for b.test.mjs: the session coordinator paused this session');
  await s.until('waiting b.test.mjs: the session coordinator paused this session');
  assert.equal(seenIds(root).length, 1, 'b has not run');
  assert.ok(!ticketsIn(e.KAIZEN_GUARD_HOME).includes(`${seenIds(root)[0][0]}.json`), 'the old lease is gone');
  fs.rmSync(path.join(e.KAIZEN_GUARD_HOME, 'state', 'session-turns.json'));
  const r = await s.done;
  assert.equal(r.code, 0, r.out);
  newLease(root, e.KAIZEN_GUARD_HOME);
});

test('a lease pruned before a later file is replaced by a new turn', () => {
  const root = between('for (const name of names) fs.rmSync(path.join(dir, name));');
  const e = env();
  const r = run(['--root', root], e);
  assert.equal(r.code, 0, r.out);
  assert.ok(r.lines.includes('new turn for b.test.mjs: the lease is no longer in the queue'), r.out);
  newLease(root, e.KAIZEN_GUARD_HOME);
});

test('a waiter of another session that waited more than 60 s goes first: the lease is given back', { timeout: 60000 }, async (t) => {
  const root = between(WAITER('waiter', 'other', 61));
  const e = env();
  const s = start(t, ['--root', root, '--only', '**'], e);
  await s.until('new turn for b.test.mjs: another session has waited more than 60 s');
  await s.until('waiting b.test.mjs: other work is ahead in the RAM queue');
  assert.equal(seenIds(root).length, 1, 'b has not run');
  remove('waiter', path.join(e.KAIZEN_GUARD_HOME, 'ramqueue'));
  const r = await s.done;
  assert.equal(r.code, 0, r.out);
  newLease(root, e.KAIZEN_GUARD_HOME);
});

test('a waiter of the same session, or a young one of another session, takes no lease away', () => {
  const root = between(`${WAITER('same', SESSION, 120)}\n${WAITER('young', 'other', 30)}`);
  // the two waiters stay in the queue, so only the lease itself is compared
  const e = env();
  const r = run(['--root', root], e);
  assert.equal(r.code, 0, r.out);
  const [first, second] = seenIds(root);
  assert.deepEqual(second, first, r.out);
  assert.doesNotMatch(r.out, /new turn/);
  assert.deepEqual(ticketsIn(e.KAIZEN_GUARD_HOME).sort(), ['same.json', 'young.json']);
});

test('a measurement error before a later file runs it anyway, under the lease already held', () => {
  const root = between("fs.writeFileSync(process.env.KAIZEN_MEMCHECK_FAKE_FREE_FILE, 'error');");
  const mem = memory('50');
  const r = run(['--root', root], mem.env);
  assert.ok(r.lines.includes('memory measurement failed, running b.test.mjs anyway: measurement error: fixed test reading failed'), r.out);
  oneLease(root, mem.env, r);
});

// Ages the lease the file runs under, as if it had been admitted this long ago.
const AGE = (minutes) => `for (const name of names) {
  const f = path.join(dir, name);
  const t = JSON.parse(fs.readFileSync(f, 'utf8'));
  fs.writeFileSync(f, JSON.stringify({ ...t, enqueuedAt: t.enqueuedAt - ${minutes * 60000}, admittedAt: t.admittedAt - ${minutes * 60000} }));
}`;
// What the queue tells another session, then this one, while the file runs, with 10 GB free.
const ASK = `const q = await import('${new URL('../memcheck/ramqueue.mjs', import.meta.url).href}');
const ask = (session) => {
  const t = q.enqueue({ session, tool: 'Bash', command: 'npm test', needGb: 6, ownerPid: null });
  const r = q.tryAdmit(t.id, { graceMs: 0, measure: () => ({ ok: true, freeGb: 10 }) });
  q.remove(t.id);
  return r.why;
};
fs.appendFileSync('asked.log', ask('other') + ' ' + ask('${SESSION}') + '\\n');`;

test('a lease kept over a long run holds back memory and its session like a new one', () => {
  for (const minutes of [6, 16]) {
    const root = fixture({ 'a.test.mjs': body(`${TICKETS}\n${AGE(minutes)}`), 'b.test.mjs': body(ASK) });
    const r = run(['--root', root, '--only', '**'], env());
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(read(root, 'asked.log'), ['memory session'], `${minutes} min\n${r.out}`);
  }
});

test('a job admitted while the memory is measured counts before a later file', { timeout: 60000 }, async (t) => {
  const root = between("fs.writeFileSync('meanwhile', '');");
  const mem = memory('10');
  const preload = path.join(tmp(), 'preload.mjs');
  // the other session is admitted at the moment the runner reads the free memory
  fs.writeFileSync(preload, `import fs from 'node:fs';
import path from 'node:path';
const real = fs.readFileSync;
fs.readFileSync = function (file, ...rest) {
  const flag = process.env.MEANWHILE;
  if (file === process.env.KAIZEN_MEMCHECK_FAKE_FREE_FILE && fs.existsSync(flag)) {
    fs.rmSync(flag);
    ${TICKET_OF('other-lease', "session: 'other', enqueuedAt: Date.now(), admittedAt: Date.now()")}
  }
  return real.call(this, file, ...rest);
};\n`);
  const e = { ...mem.env, MEANWHILE: path.join(root, 'meanwhile') };
  const s = start(t, ['--root', root], e, ['--import', pathToFileURL(preload).href]);
  await s.until('new turn for b.test.mjs: memory is low (10 GB free, needs 6 GB, 6 GB reserved for new jobs)');
  remove('other-lease', path.join(e.KAIZEN_GUARD_HOME, 'ramqueue'));
  const r = await s.done;
  assert.equal(r.code, 0, r.out);
  newLease(root, e.KAIZEN_GUARD_HOME);
});

test('a queue that breaks before a later file runs it anyway', () => {
  const root = fixture({ 'a.test.mjs': body("const d = path.join(process.env.KAIZEN_GUARD_HOME, 'ramqueue');\nfs.rmSync(d, { recursive: true });\nfs.writeFileSync(d, '');"), 'b.test.mjs': LOG('b') });
  const r = run(['--root', root], env());
  assert.equal(r.code, 0, r.out);
  assert.ok(r.lines.some((l) => l.startsWith('RAM queue unavailable, running b.test.mjs anyway: ')), r.out);
  assert.deepEqual(read(root, 'order.log'), ['b']);
});

test('a file that times out keeps the lease for the next one', () => {
  const root = fixture({ 'a.test.mjs': body(`${TICKETS}\n${HANG}`), 'b.test.mjs': body(TICKETS) });
  const e = env();
  const r = run(['--root', root, '--timeout', '3'], e);
  assert.equal(r.code, 1, r.out);
  const ids = seenIds(root);
  assert.equal(ids.length, 3, r.out);
  assert.equal(new Set(ids.flat()).size, 1, r.out);
  assert.doesNotMatch(r.out, /new turn/);
  assert.deepEqual(ticketsIn(e.KAIZEN_GUARD_HOME), []);
});

test('a runner with no session id gives its lease back to a waiter that has none either', { timeout: 60000 }, async (t) => {
  const root = between(WAITER('waiter', '', 61));
  const e = env({ CLAUDE_CODE_SESSION_ID: undefined });
  const s = start(t, ['--root', root, '--only', '**'], e);
  await s.until('new turn for b.test.mjs: another session has waited more than 60 s');
  remove('waiter', path.join(e.KAIZEN_GUARD_HOME, 'ramqueue'));
  const r = await s.done;
  assert.equal(r.code, 0, r.out);
});

// ---- exact file names -----------------------------------------------------------------------------------------------

// Logs its own name, so a test sees which file really ran.
const NAMED = (name, fails) => body(`fs.appendFileSync('order.log', '${name}\\n');${fails ? "\nthrow new Error('always');" : ''}`);

test('a failing file whose name holds brackets is run and fails', () => {
  const root = fixture({ '[id].test.mjs': NAMED('[id].test.mjs', true) });
  const r = run(['--root', root]);
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(read(root, 'order.log'), ['[id].test.mjs', '[id].test.mjs']);
  assert.ok(r.lines.includes('fail 1: [id].test.mjs'), r.out);
});

test('a name that reads as a pattern runs as itself, not as the files it would match', () => {
  // Windows file names cannot hold * or ?
  const odd = ['[ab].test.mjs', 'br[1]/x y.test.mjs', '{a,b}.test.mjs', ...(process.platform === 'win32' ? [] : ['*.test.mjs', '?.test.mjs'])].sort();
  const root = fixture({ 'a.test.mjs': NAMED('a.test.mjs'), ...Object.fromEntries(odd.map((f) => [f, NAMED(f, true)])) });
  const r = run(['--root', root]);
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(read(root, 'order.log').sort(), ['a.test.mjs', ...odd, ...odd].sort(), r.out);
  assert.ok(r.lines.includes(`fail ${odd.length}: ${odd.join(', ')}`), r.out);
});

test('a passing file whose name holds brackets is ok', () => {
  const root = fixture({ 'ok[1].test.mjs': NAMED('ok'), 'br[1]/{id} x.test.mjs': NAMED('br') });
  const r = run(['--root', root]);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(read(root, 'order.log').sort(), ['br', 'ok'], r.out);
  assert.ok(r.lines.includes('fail 0') && r.lines.includes('flaky 0'), r.out);
});

test('a selected file that can no longer be run is a failure, never ok', () => {
  const root = fixture({ 'a.test.mjs': body("fs.rmSync('b.test.mjs');"), 'b.test.mjs': PASS });
  const r = run(['--root', root]);
  assert.equal(r.code, 1, r.out);
  assert.ok(r.lines.includes('fail 1: b.test.mjs'), r.out);
});

// ---- the caller's options -------------------------------------------------------------------------------------------

test('a --test option in NODE_OPTIONS exits 2 with one line naming it and runs nothing', () => {
  const root = fixture({ 'a.test.mjs': LOG('a'), 'checks/check-a.mjs': "import fs from 'node:fs';\nfs.writeFileSync('ran', '');\n" });
  for (const [options, name] of [
    ['--test-only', '--test-only'],
    ['--no-warnings --test-name-pattern=zzz', '--test-name-pattern'],
    ['--test-skip-pattern zzz', '--test-skip-pattern'],
    ['"--test_only"', '--test_only'],
  ]) {
    const r = run(['--root', root], env({ NODE_OPTIONS: options }));
    assert.equal(r.code, 2, `${options}\n${r.out}`);
    assert.equal(r.out, `suite: NODE_OPTIONS holds ${name}, which changes which tests run or how they are counted`);
  }
  assert.equal(fs.existsSync(path.join(root, 'order.log')), false);
  assert.equal(fs.existsSync(path.join(root, 'ran')), false);
});

test('NODE_OPTIONS without a --test option runs as usual, quoted values included', () => {
  const root = fixture({ 'a.test.mjs': PASS });
  const r = run(['--root', root], env({ NODE_OPTIONS: '--no-warnings --title="x --test-only"' }));
  assert.equal(r.code, 0, r.out);
});

test('a repeated --only selects the union of its patterns', () => {
  const root = fixture({ 'a.test.mjs': FAIL, 'b.test.mjs': PASS, 'c.test.mjs': FAIL });
  const both = ['--root', root, '--only', 'a*', '--only', 'b*'];
  assert.deepEqual(run([...both, '--list']).lines, ['a.test.mjs', 'b.test.mjs']);
  const r = run(both);
  assert.equal(r.code, 1, r.out);
  assert.ok(r.lines.includes('files 2') && r.lines.includes('fail 1: a.test.mjs'), r.out);
  const none = run(['--root', root, '--only', 'x*', '--only', 'y*']);
  assert.equal(none.code, 2, none.out);
  assert.match(none.out, /^suite: nothing matches x\* y\* under /);
});

// ---- the output of a failure ----------------------------------------------------------------------------------------

// Each line of the runner with the output printed under it.
const blocks = (lines) => lines.reduce((all, l) => {
  if (l.startsWith('  | ')) all.at(-1).output.push(l.slice(4));
  else all.push({ line: l, output: [] });
  return all;
}, []);

test('a failed check prints the last 40 lines of its output under its FAIL line, a passing one nothing', () => {
  const root = fixture({
    'checks/check-a-long.mjs': "for (let i = 1; i <= 50; i++) console.log(`line ${i}`);\nprocess.exitCode = 1;\n",
    'checks/check-b-err.mjs': "console.error('the cause');\nprocess.exitCode = 2;\n",
    'checks/check-c-ok.mjs': "console.log('quiet');\n",
  });
  const r = run(['--root', root]);
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(blocks(r.lines).slice(0, 4), [
    { line: 'check FAIL checks/check-a-long.mjs (exit 1, T)', output: Array.from({ length: 40 }, (_, i) => `line ${i + 11}`) },
    { line: 'check FAIL checks/check-b-err.mjs (exit 2, T)', output: ['the cause'] },
    { line: 'check ok checks/check-c-ok.mjs (T)', output: [] },
    { line: 'checks ok 1, warn 0, fail 2', output: [] },
  ]);
});

test('each failed attempt of a test file prints its output, so the cause of a flake can be read', () => {
  const root = fixture({ 'a.test.mjs': FAIL, 'b.test.mjs': FLAKY, 'c.test.mjs': body("console.log('quiet');") });
  const r = run(['--root', root]);
  assert.equal(r.code, 1, r.out);
  const failed = blocks(r.lines).filter((b) => b.line.startsWith('FAIL '));
  assert.deepEqual(failed.map((b) => b.line.split(' ')[1]), ['a.test.mjs', 'b.test.mjs', 'a.test.mjs'], r.out);
  for (const [i, cause] of ['always', 'first run', 'always'].entries()) {
    assert.ok(failed[i].output.length <= 40 && failed[i].output.join('\n').includes(cause), r.out);
  }
  assert.deepEqual(blocks(r.lines).filter((b) => !b.line.startsWith('FAIL ')).flatMap((b) => b.output), [], r.out);
});

// ---- what the runner itself does ------------------------------------------------------------------------------------

test('a test file that ends with another exit code than 0 or 1 fails, and the line names it', () => {
  const r = run(['--root', fixture({ 'a.test.mjs': 'process.exit(3);\n' })]);
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(r.lines.filter((l) => !l.startsWith('  | ')).slice(0, 3), ['FAIL a.test.mjs (exit 3, T)', 'rerun a.test.mjs', 'FAIL a.test.mjs (exit 3, T)']);
});

test('a failed test that was printed counts, even when the file then forces exit code 0', () => {
  const failed = "import test from 'node:test';\ntest('fails', () => { throw new Error('hidden'); });\n";
  const root = fixture({
    'a.test.mjs': `${failed}process.on('exit', () => { process.exitCode = 0; });\n`,
    'b.test.mjs': `${failed}test('ends', async () => { await new Promise((r) => setTimeout(r, 200)); process.exit(0); });\n`,
    // none of these is a failure, though two of them throw
    'c.test.mjs': "import test from 'node:test';\ntest('later', { todo: true }, () => { throw new Error('todo'); });\ntest('skipped', { skip: true }, () => {});\n",
  });
  // coloured output must be read the same way
  const r = run(['--root', root], env({ FORCE_COLOR: '1' }));
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(r.lines.filter((l) => /^(ok|FAIL) /.test(l)).slice(0, 3), [
    'FAIL a.test.mjs (exit 1, T)',
    'FAIL b.test.mjs (exit 1, T)',
    'ok c.test.mjs (T)',
  ], r.out);
  assert.ok(r.lines.includes('fail 2: a.test.mjs, b.test.mjs'), r.out);
});

// ---- a file runs as under the Node test runner ----------------------------------------------------------------------

// The verdict of each test file's first attempt, by file name.
const verdicts = (lines) => lines.reduce((all, l) => {
  const [, verdict, file] = /^(ok|FAIL) (.+?) \(/.exec(l) ?? [];
  if (file) all[file] ??= verdict;
  return all;
}, {});
const all = (files, verdict) => Object.fromEntries(Object.keys(files).map((file) => [file, verdict]));
const IMPORT = "import test, { after, afterEach, beforeEach, describe, it } from 'node:test';\n";
const BOOM = "() => { throw new Error('x'); }";

test('a failing test beside an only is run, whichever way the only is written', () => {
  const bad = `test('bad', ${BOOM});\n`;
  const files = {
    'test-only.test.mjs': `${IMPORT}test.only('o', () => {});\n${bad}`,
    'describe-only.test.mjs': `${IMPORT}describe.only('o', () => { it('i', () => {}); });\n${bad}`,
    'option.test.mjs': `${IMPORT}test('o', { only: true }, () => {});\n${bad}`,
    'nested.test.mjs': `${IMPORT}describe('s', () => { it.only('o', () => {}); it('bad', ${BOOM}); });\n`,
  };
  const r = run(['--root', fixture(files)]);
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(verdicts(r.lines), all(files, 'FAIL'), r.out);
});

test('a test file sees the test context the Node test runner gives its children', () => {
  const root = fixture({ 'a.test.mjs': body("fs.appendFileSync('context.log', String(process.env.NODE_TEST_CONTEXT) + '\\n');") });
  // none from the caller, so what the file sees is what the suite gave it
  const r = run(['--root', root], env({ NODE_TEST_CONTEXT: undefined }));
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(read(root, 'context.log'), ['child-v8']);
});

test('a passing file that prints a line that looks like a failure is ok', () => {
  const print = "console.log('✖ nested case (1.2ms)');\nconsole.error('  ✖ nested case (1.2ms)');\nconsole.log('not ok 1 - nested');";
  const r = run(['--root', fixture({ 'a.test.mjs': body(print) })]);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.lines.slice(0, 2), ['ok a.test.mjs (T)', 'checks ok 0, warn 0, fail 0']);
});

test('each way a file can fail or pass reads as under the Node test runner', () => {
  const failing = Object.fromEntries(Object.entries({
    'one-of-three': `test('a', () => {});\ntest('b', ${BOOM});\ntest('c', () => {});`,
    subtest: `test('p', async (t) => { await t.test('s', ${BOOM}); });`,
    'suite-test': `describe('s', () => { it('i', ${BOOM}); });`,
    'suite-hook': `describe('s', () => { beforeEach(${BOOM}); it('i', () => {}); });`,
    'after-each': `describe('s', () => { afterEach(${BOOM}); it('i', () => {}); });`,
    't-after': `test('p', (t) => { t.after(${BOOM}); });`,
    plan: "test('p', (t) => { t.plan(2); t.assert.ok(true); });",
    'root-after': `after(${BOOM});\ntest('p', () => {});`,
    'top-throw': "throw new Error('x');",
    'syntax-error': 'const = ;',
    'missing-import': "await import('./nowhere.mjs');",
    'rejection-top': "Promise.reject(new Error('x'));\ntest('p', () => {});",
    'rejection-in-test': "test('p', async () => { Promise.reject(new Error('x')); await new Promise((r) => setTimeout(r, 100)); });",
    'rejection-after-end': "test('p', () => { setTimeout(() => Promise.reject(new Error('x')), 100); });",
  }).map(([name, code]) => [`${name}.test.mjs`, `${IMPORT}${code}\n`]));
  failing['rejection-no-import.test.mjs'] = "Promise.reject(new Error('x'));\n";
  const passing = {
    'empty.test.mjs': '',
    'no-tests.test.mjs': IMPORT,
    'todo.test.mjs': `${IMPORT}test('t', { todo: true }, ${BOOM});\n`,
    'todo-subtest.test.mjs': `${IMPORT}test('p', { todo: 'not built' }, async (t) => { await t.test('s', ${BOOM}); });\n`,
    'skip.test.mjs': `${IMPORT}test('s', { skip: true }, ${BOOM});\n`,
    // older versions do not know the option and report the throw
    ...(Number(process.versions.node.split('.')[0]) < 25 ? {} : { 'expected.test.mjs': `${IMPORT}test('e', { expectFailure: true }, ${BOOM});\n` }),
    // the working folder, KAIZEN_ROOT and argv[1] a file sees
    'where.test.mjs': body("const real = (p) => fs.realpathSync.native(p);\nconst root = real(process.env.KAIZEN_ROOT);\nif (real(process.cwd()) !== root || real(process.argv[1]) !== path.join(root, 'where.test.mjs')) throw new Error('elsewhere');"),
  };
  const r = run(['--root', fixture({ ...failing, ...passing })]);
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(verdicts(r.lines), { ...all(failing, 'FAIL'), ...all(passing, 'ok') }, r.out);
});

// t.skip() marks the test but does not stop its body, and the runner reports a throw after it as test:fail with the skip mark
test('a test that skips itself and then throws is not a failure, and hides no failure or bad end of its file', () => {
  const skips = (reason = '') => `test('s', (t) => { t.skip(${reason}); throw new Error('x'); });\n`;
  const passing = {
    'bare.test.mjs': `${IMPORT}${skips()}`,
    'reason.test.mjs': `${IMPORT}${skips("'why'")}`,
    'empty-reason.test.mjs': `${IMPORT}${skips("''")}`,
  };
  // once a test of a file was reported as failed, the runner gives no test:fail for a file that then ends badly
  const failing = {
    'beside.test.mjs': `${IMPORT}${skips()}test('bad', ${BOOM});\n`,
    'subtest.test.mjs': `${IMPORT}test('p', async (t) => { t.skip(); await t.test('s', ${BOOM}); });\n`,
    // the Node test runner fails the parent of a test that skips itself and throws
    'in-suite.test.mjs': `${IMPORT}describe('s', () => { it('i', (t) => { t.skip(); throw new Error('x'); }); });\n`,
    'in-test.test.mjs': `${IMPORT}test('p', async (t) => { await t.test('s', (c) => { c.skip(); throw new Error('x'); }); });\n`,
    'skip-false.test.mjs': `${IMPORT}test('s', { skip: false }, ${BOOM});\n`,
    'exit-code.test.mjs': `${IMPORT}${skips()}process.exitCode = 3;\n`,
    'crash.test.mjs': `${IMPORT}${skips()}setTimeout(${BOOM}, 100);\n`,
  };
  const r = run(['--root', fixture({ ...passing, ...failing })]);
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(verdicts(r.lines), { ...all(failing, 'FAIL'), ...all(passing, 'ok') }, r.out);
  for (const file of Object.keys(failing)) assert.ok(r.lines.includes(`FAIL ${file} (exit ${file === 'exit-code.test.mjs' ? 3 : 1}, T)`), r.out);
});

// a failed todo or skipped test is not a failure, yet after it the runner gives no test:fail for a file that then ends badly
test('a failed todo or skipped test hides no bad end of its file, and the line shows the exit code of the file', () => {
  const todo = `test('t', { todo: true }, ${BOOM});\n`;
  const skipped = "test('s', (t) => { t.skip(); throw new Error('x'); });\n";
  // what each file holds, and the exit code it ends with
  const failing = {
    'late-throw.test.mjs': [`${todo}setTimeout(${BOOM}, 100);`, 1],
    'late-exit.test.mjs': [`${todo}setTimeout(() => process.exit(3), 100);`, 3],
    'exit-code.test.mjs': [`${todo}process.exitCode = 5;`, 5],
    'skip-late-exit.test.mjs': [`${skipped}setTimeout(() => process.exit(4), 100);`, 4],
    'skip-exit-code.test.mjs': [`${skipped}process.exitCode = 7;`, 7],
  };
  // none of these ends badly, whichever way the todo is written
  const passing = {
    'runtime.test.mjs': `${IMPORT}test('t', (t) => { t.todo(); throw new Error('x'); });\n`,
    'suite.test.mjs': `${IMPORT}describe('s', { todo: true }, () => { it('i', ${BOOM}); });\n`,
    'hook.test.mjs': `${IMPORT}describe('s', { todo: true }, () => { beforeEach(${BOOM}); it('i', () => {}); });\n`,
    't-after.test.mjs': `${IMPORT}test('t', { todo: true }, (t) => { t.after(${BOOM}); });\n`,
    'both.test.mjs': `${IMPORT}${todo}${skipped}`,
  };
  const files = Object.fromEntries(Object.entries(failing).map(([file, [code]]) => [file, `${IMPORT}${code}\n`]));
  const r = run(['--root', fixture({ ...files, ...passing })]);
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(verdicts(r.lines), { ...all(failing, 'FAIL'), ...all(passing, 'ok') }, r.out);
  for (const [file, [, exit]] of Object.entries(failing)) assert.ok(r.lines.includes(`FAIL ${file} (exit ${exit}, T)`), r.out);
});

const RUN_FILE = fileURLToPath(new URL('./run-file.mjs', import.meta.url));
// the report of the Node test runner and nothing else, to compare run-file.mjs with
const REPORT_ONLY = "import { run } from 'node:test';\nimport { spec } from 'node:test/reporters';\nrun({ files: [process.argv[2]] }).compose(new spec()).pipe(process.stdout);\n";
const untimed = (text) => text.replace(/\d+(\.\d+)?ms\b/g, 'Tms').replace(/duration_ms \d+(\.\d+)?/, 'duration_ms T');
const told = (end) => `✖ the file ${end}, though no test is counted as failed`;

test('a bad end that the summary does not count gets one line after the report, and nothing else changes', () => {
  const todo = `test('t', { todo: true }, ${BOOM});\n`;
  const skipped = "test('s', (t) => { t.skip(); throw new Error('x'); });\n";
  const bad = `test('bad', ${BOOM});\n`;
  const exitsLate = 'setTimeout(() => process.exit(3), 100);';
  // what each file holds, the exit code, the failures its summary counts, and the end the added line names
  const cases = {
    'late-exit': [`${todo}${exitsLate}`, 3, 0, 'ended with exit code 3'],
    'late-throw': [`${todo}setTimeout(${BOOM}, 100);`, 1, 0, 'ended with exit code 1'],
    'exit-code': [`${todo}process.exitCode = 5;`, 5, 0, 'ended with exit code 5'],
    'skip-exit-code': [`${skipped}process.exitCode = 7;`, 7, 0, 'ended with exit code 7'],
    // a failed suite hook is not counted as a failed test
    'suite-hook': [`${todo}describe('s', () => { after(${BOOM}); it('i', () => {}); });`, 1, 0, 'ended with exit code 1'],
    // Windows has no signals to end a process with
    ...(process.platform === 'win32' ? {} : { signal: [`${todo}setTimeout(() => process.kill(process.pid, 'SIGKILL'), 100);`, 1, 0, 'was ended by SIGKILL, exit code 1'] }),
    clean: ["test('a', () => {});", 0, 0],
    'clean-left-out': [`${todo}${skipped}`, 0, 0],
    'counted-exit-code': [`${todo}${bad}process.exitCode = 5;`, 1, 1],
    'counted-late-exit': [`${skipped}${bad}${exitsLate}`, 1, 1],
    'counted-only': [`${bad}process.exitCode = 5;`, 1, 1],
    // a diagnostic of a test is not the summary of the report
    'counted-says-none': [`${todo}${bad}test('p', async (t) => { await t.test('s', (c) => c.diagnostic('fail 0')); });\nprocess.exitCode = 5;`, 1, 1],
  };
  const root = fixture(Object.fromEntries(Object.entries(cases).map(([name, [code]]) => [`${name}.test.mjs`, `${IMPORT}${code}\n`])));
  const reportOnly = path.join(tmp(), 'report-only.mjs');
  fs.writeFileSync(reportOnly, REPORT_ONLY);
  const e = env({ NODE_TEST_CONTEXT: undefined, FORCE_COLOR: undefined });
  for (const [name, [, exit, failed, end]] of Object.entries(cases)) {
    const [own, plain] = [RUN_FILE, reportOnly].map((runner) => spawnSync(process.execPath, [runner, path.join(root, `${name}.test.mjs`)], { cwd: root, env: e, encoding: 'utf8', timeout: 60000 }));
    assert.match(plain.stdout, new RegExp(`^ℹ fail ${failed}$`, 'm'), name);
    assert.equal(untimed(own.stdout), `${untimed(plain.stdout)}${end ? `${told(end)}\n` : ''}`, name);
    assert.equal(own.status, exit, name);
  }
  // the suite prints the end of a failed output, so the line is read under its FAIL line
  const r = run(['--root', root, '--only', 'late-exit.test.mjs']);
  const attempts = blocks(r.lines).filter((b) => b.line.startsWith('FAIL '));
  const expected = ['FAIL late-exit.test.mjs (exit 3, T)', told('ended with exit code 3')];
  assert.deepEqual(attempts.map((b) => [b.line, b.output.at(-1)]), [expected, expected], r.out);
});

test('a file that never ends, or leaves a process holding its output, runs into the time limit', (t) => {
  // detached, so it outlives the file and keeps its output open
  const holder = `const { spawn } = await import('node:child_process');
const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'inherit', detached: true, windowsHide: true });
c.unref();
fs.appendFileSync('started.log', c.pid + '\\n');`;
  const files = {
    'timer.test.mjs': `${IMPORT}test('p', () => { setInterval(() => {}, 1000); });\n`,
    'open-handle.test.mjs': `${IMPORT}import net from 'node:net';\ntest('p', () => { net.createServer().listen(0); });\n`,
    'busy-loop.test.mjs': `${IMPORT}test('p', () => { for (;;); });\n`,
    'pending.test.mjs': `${IMPORT}test('p', async () => { setInterval(() => {}, 1000); await new Promise(() => {}); });\n`,
    'holder.test.mjs': body(holder),
  };
  const root = fixture(files);
  t.after(() => read(root, 'started.log').forEach((pid) => { try { process.kill(Number(pid)); } catch { /* already gone */ } }));
  const r = run(['--root', root, '--timeout', '4']);
  assert.equal(r.code, 1, r.out);
  for (const file of Object.keys(files)) assert.equal(times(r.out, `FAIL ${file} (timeout after 4s)`), 2, `${file}\n${r.out}`);
});

// Runs the suite with a module loaded into the runner only, not into the files it runs.
function runWith(preload, args, e = env()) {
  const dir = tmp();
  write(dir, 'preload.mjs', preload);
  return spawnSync(process.execPath, ['--import', pathToFileURL(path.join(dir, 'preload.mjs')).href, SUITE, ...args], { env: e, encoding: 'utf8', timeout: 90000 });
}

test('the time limit is 1200 seconds unless --timeout says otherwise', () => {
  const record = "import fs from 'node:fs';\nconst real = globalThis.setTimeout;\nglobalThis.setTimeout = (fn, ms, ...rest) => { fs.appendFileSync(process.env.SUITE_TIMERS, `${ms}\\n`); return real(fn, ms, ...rest); };\n";
  const root = fixture({ 'a.test.mjs': PASS });
  const delays = (args) => {
    const file = path.join(tmp(), 'timers');
    const r = runWith(record, ['--root', root, ...args], env({ SUITE_TIMERS: file }));
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return read(path.dirname(file), 'timers');
  };
  assert.ok(delays([]).includes('1200000'));
  const set = delays(['--timeout', '7']);
  assert.ok(set.includes('7000') && !set.includes('1200000'), set.join(' '));
});

test('the runner itself owns its ticket, so the queue drops it when the runner dies', () => {
  const root = fixture({ 'a.test.mjs': body(TICKETS) });
  const r = spawnSync(process.execPath, [SUITE, '--root', root], { env: env(), encoding: 'utf8', timeout: 90000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const [[ticket]] = read(root, 'tickets.log').map((l) => JSON.parse(l));
  assert.equal(ticket.ownerPid, r.pid);
});

test('the time limit also ends the processes the file started', async (t) => {
  // Detached on Windows, so it does not die with the file that started it; elsewhere it stays in the file's process group.
  const leave = `const { spawn } = await import('node:child_process');
const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', detached: process.platform === 'win32' });
fs.appendFileSync('started.log', c.pid + '\\n');
${HANG}`;
  const root = fixture({ 'hang.test.mjs': body(leave) });
  const started = () => read(root, 'started.log').map(Number);
  t.after(() => started().forEach((pid) => { try { process.kill(pid); } catch { /* already gone */ } }));
  const r = run(['--root', root, '--timeout', '3']);
  assert.equal(r.code, 1, r.out);
  assert.equal(started().length, 2, r.out);
  for (const pid of started()) assert.ok(await gone(pid), `process ${pid} is still alive`);
});

// Windows cannot send these signals to a process, so a module loaded into the runner raises one once the test file is up.
const RAISE = "import fs from 'node:fs';\nconst poll = setInterval(() => { if (fs.existsSync(process.env.SUITE_UP)) { clearInterval(poll); process.emit(process.env.SUITE_SIGNAL); } }, 50);\npoll.unref();\n";
for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM']) {
  test(`${signal} on the runner ends the running file and exits 130`, async () => {
    const root = fixture({ 'a.test.mjs': body(HANG) });
    const r = runWith(RAISE, ['--root', root, '--timeout', '8'], env({ SUITE_UP: path.join(root, 'pids.log'), SUITE_SIGNAL: signal }));
    assert.equal(r.status, 130, r.stdout + r.stderr);
    const [pid] = read(root, 'pids.log').map(Number);
    assert.ok(await gone(pid), `process ${pid} is still alive`);
  });
}

// ---- several files at a time ----------------------------------------------------------------------------------------

// Run by a test file: waits for what another one does, and fails when it never happens.
const UNTIL = (condition) => `for (let i = 0; !(${condition}); i++) {
  if (i === 600) throw new Error('nothing came');
  await new Promise((r) => setTimeout(r, 50));
}`;
// A file that passes only when the other one runs at the same time.
const MEET = (mine, theirs) => body(`fs.writeFileSync('${mine}', '');\n${UNTIL(`fs.existsSync('${theirs}')`)}`);
// The start order with several jobs goes by size, so a comment of this length decides which file starts first.
const sized = (text, bytes) => `${text}// ${'x'.repeat(bytes)}\n`;
const named = (names, text) => Object.fromEntries(names.map((name) => [`${name}.test.mjs`, text(name)]));

test('--jobs takes an integer from 1 to 16; anything else is a bad argument', () => {
  const root = fixture({ 'a.test.mjs': LOG('a') });
  for (const extra of [['--jobs', '0'], ['--jobs', '17'], ['--jobs', '1.5'], ['--jobs', 'x'], ['--jobs', ''], ['--jobs']]) {
    const r = run(['--root', root, ...extra]);
    assert.equal(r.code, 2, `${extra.join(' ')}\n${r.out}`);
    assert.equal(r.out, 'usage: node tools/suite/suite.mjs [--root <dir>] [--only <glob>] [--list] [--timeout <seconds>] [--jobs <n>]');
  }
  assert.equal(fs.existsSync(path.join(root, 'order.log')), false);
  for (const jobs of ['1', '16']) {
    const r = run(['--root', root, '--jobs', jobs]);
    assert.equal(r.code, 0, `${jobs}\n${r.out}`);
  }
});

test('with --jobs two files run at the same time', () => {
  const root = fixture({ 'a.test.mjs': MEET('a.up', 'b.up'), 'b.test.mjs': MEET('b.up', 'a.up') });
  const r = run(['--root', root, '--jobs', '2']);
  assert.equal(r.code, 0, r.out);
  assert.ok(r.lines.includes('files 2') && r.lines.includes('fail 0') && r.lines.includes('flaky 0'), r.out);
});

test('with --jobs never more than that many files run at once', () => {
  // Each file counts the files that are up. The first two wait for each other, and each stays up for a second, long enough for a
  // third one started too early to be counted.
  const counting = (name) => body(`fs.mkdirSync('up', { recursive: true });
fs.mkdirSync('seen', { recursive: true });
fs.writeFileSync('up/${name}', '');
fs.writeFileSync('seen/${name}', '');
${UNTIL("fs.readdirSync('seen').length >= 2")}
fs.appendFileSync('counts.log', fs.readdirSync('up').length + '\\n');
await new Promise((r) => setTimeout(r, 1000));
fs.appendFileSync('counts.log', fs.readdirSync('up').length + '\\n');
fs.rmSync('up/${name}');`);
  const root = fixture(named(['a', 'b', 'c', 'd', 'e'], counting));
  const r = run(['--root', root, '--jobs', '2']);
  assert.equal(r.code, 0, r.out);
  assert.ok(r.lines.includes('flaky 0'), r.out);
  const counts = read(root, 'counts.log').map(Number);
  assert.equal(counts.length, 10, r.out);
  assert.equal(Math.max(...counts), 2, counts.join(' '));
});

// Loaded into the runner: notes each test file in the order the runner starts them.
const STARTS = `import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
const real = cp.spawn;
cp.spawn = (command, args, options) => {
  if (args[0].endsWith('run-file.mjs')) fs.appendFileSync(process.env.SUITE_STARTS, path.relative(options.cwd, args[1]).split(path.sep).join('/') + '\\n');
  return real(command, args, options);
};
syncBuiltinESMExports();
`;

test('with --jobs the largest file starts first, ties by path; one job and --list keep the path order', () => {
  const root = fixture({
    'a.test.mjs': sized(PASS, 10), 'b.test.mjs': sized(PASS, 3000), 'sub/c.test.mjs': sized(PASS, 1000), 'd.test.mjs': sized(PASS, 1000), 'e.test.mjs': sized(PASS, 2000),
  });
  const byPath = ['a.test.mjs', 'b.test.mjs', 'd.test.mjs', 'e.test.mjs', 'sub/c.test.mjs'];
  const starts = (jobs) => {
    const file = path.join(tmp(), 'starts');
    const r = runWith(STARTS, ['--root', root, '--jobs', jobs], env({ SUITE_STARTS: file }));
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return read(path.dirname(file), 'starts');
  };
  assert.deepEqual(starts('3'), ['b.test.mjs', 'e.test.mjs', 'd.test.mjs', 'sub/c.test.mjs', 'a.test.mjs']);
  assert.deepEqual(starts('1'), byPath);
  assert.deepEqual(run(['--root', root, '--list', '--jobs', '3']).lines, byPath);
});

test('with --jobs one ticket covers the run: 1 GB over 6 for each further file that can run at once', () => {
  for (const [count, needGb] of [[5, 9], [2, 7]]) {
    const root = fixture(named(['a', 'b', 'c', 'd', 'e'].slice(0, count), () => body(TICKETS)));
    const e = env();
    const r = run(['--root', root, '--jobs', '4'], e);
    assert.equal(r.code, 0, r.out);
    const seen = read(root, 'tickets.log').map((l) => JSON.parse(l));
    assert.equal(seen.length, count, r.out);
    for (const held of seen) assert.deepEqual(held.map((t) => [t.id, t.needGb]), [[seen[0][0].id, needGb]], r.out);
    assert.deepEqual(ticketsIn(e.KAIZEN_GUARD_HOME), []);
  }
});

test('with --jobs the run waits until memory covers its whole need', { timeout: 60000 }, async (t) => {
  const root = fixture(named(['a', 'b', 'c', 'd'], LOG));
  const mem = memory('8');
  const s = start(t, ['--root', root, '--jobs', '4'], mem.env);
  await s.until('waiting the full suite: memory is low (8 GB free, needs 9 GB)');
  assert.equal(fs.existsSync(path.join(root, 'order.log')), false);
  mem.set('9');
  const r = await s.done;
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(read(root, 'order.log').sort(), ['a', 'b', 'c', 'd']);
});

test('with --jobs a failed file is run again after every first run has ended, alone, in path order', () => {
  const step = (word, name) => `fs.appendFileSync('order.log', '${word} ${name}\\n');`;
  const pause = (ms) => `await new Promise((r) => setTimeout(r, ${ms}));`;
  const fails = (name, first) => body(`${first}
${step('start', name)}
${pause(500)}
${step('end', name)}
fs.writeFileSync('${name}.failed', '');
throw new Error('always');`);
  // b is the larger of the two failing files, so it starts and fails first; c still runs when both have failed
  const root = fixture({
    'a.test.mjs': fails('a', UNTIL("fs.existsSync('b.failed')")),
    'b.test.mjs': sized(fails('b', ''), 2000),
    'c.test.mjs': body(`${UNTIL("fs.existsSync('a.failed') && fs.existsSync('b.failed')")}\n${pause(1000)}\n${step('end', 'c')}`),
  });
  const r = run(['--root', root, '--jobs', '3']);
  assert.equal(r.code, 1, r.out);
  const events = read(root, 'order.log');
  assert.deepEqual(events.slice(events.indexOf('end c') + 1), ['start a', 'end a', 'start b', 'end b'], events.join(', '));
  assert.deepEqual(r.lines.filter((l) => !l.startsWith('  | ')).slice(3), [
    'rerun a.test.mjs',
    'FAIL a.test.mjs (exit 1, T)',
    'rerun b.test.mjs',
    'FAIL b.test.mjs (exit 1, T)',
    'checks ok 0, warn 0, fail 0',
    'files 3',
    'fail 2: a.test.mjs, b.test.mjs',
    'flaky 0',
    'shared 0',
    'time T',
  ]);
});

test('with --jobs a lease lost while a file runs is given back only after that file ended', { timeout: 60000 }, async (t) => {
  // a and b start first, being the larger ones; a ends when this test says so. b lowers the free memory, and then c is due.
  const a = body(`${TICKETS}\nfs.writeFileSync('a.up', '');\n${UNTIL("fs.existsSync('release')")}`);
  const b = body(`${UNTIL("fs.existsSync('a.up')")}\nfs.writeFileSync(process.env.KAIZEN_MEMCHECK_FAKE_FREE_FILE, '1');`);
  const root = fixture({ 'a.test.mjs': sized(a, 2000), 'b.test.mjs': sized(b, 1000), 'c.test.mjs': body(TICKETS) });
  const mem = memory('50');
  const home = mem.env.KAIZEN_GUARD_HOME;
  const s = start(t, ['--root', root, '--jobs', '2'], mem.env);
  await s.until('new turn for c.test.mjs: memory is low (1 GB free, needs 7 GB)');
  await delay(500);
  const [[id]] = seenIds(root);
  assert.ok(ticketsIn(home).includes(`${id}.json`), 'the lease is kept while a.test.mjs runs');
  assert.equal(seenIds(root).length, 1, 'c has not run');
  fs.writeFileSync(path.join(root, 'release'), '');
  await s.until('waiting c.test.mjs: memory is low (1 GB free, needs 7 GB)');
  assert.ok(!ticketsIn(home).includes(`${id}.json`), 'the old lease is gone');
  mem.set('50');
  const r = await s.done;
  assert.equal(r.code, 0, r.out);
  assert.ok(r.out.indexOf('ok a.test.mjs') < r.out.indexOf('waiting c.test.mjs'), r.out);
  newLease(root, home);
});

test('with --jobs and no lease, the next turn is asked for only when no file runs', () => {
  const root = fixture({ 'a.test.mjs': PASS, 'b.test.mjs': PASS });
  const r = run(['--root', root, '--jobs', '2'], env({ KAIZEN_MEMCHECK_FAKE_FREE_GB: 'error' }));
  assert.equal(r.code, 0, r.out);
  const failed = (file) => `memory measurement failed, running ${file} anyway: measurement error: fixed test reading failed`;
  assert.deepEqual(r.lines.slice(0, 4), [failed('the full suite'), 'ok a.test.mjs (T)', failed('b.test.mjs'), 'ok b.test.mjs (T)']);
});

test('with --jobs the output of two failing files is not mixed', () => {
  // each one writes, waits until the other has written, writes again and fails
  const noisy = (mine, theirs) => body(`console.log('from ${mine}, first');
fs.writeFileSync('${mine}.up', '');
${UNTIL(`fs.existsSync('${theirs}.up')`)}
console.log('from ${mine}, second');
throw new Error('cause of ${mine}');`);
  const r = run(['--root', fixture({ 'a.test.mjs': noisy('a', 'b'), 'b.test.mjs': noisy('b', 'a') }), '--jobs', '2']);
  assert.equal(r.code, 1, r.out);
  assert.doesNotMatch(r.out, /nothing came/);
  const failed = blocks(r.lines).filter((b) => b.line.startsWith('FAIL '));
  assert.equal(failed.length, 4, r.out);
  for (const { line, output } of failed) {
    const [mine, theirs] = line.split(' ')[1] === 'a.test.mjs' ? ['a', 'b'] : ['b', 'a'];
    const text = output.join('\n');
    assert.ok(text.includes(`cause of ${mine}`), r.out);
    assert.ok(!text.includes(`cause of ${theirs}`) && !text.includes(`from ${theirs},`), r.out);
  }
});

for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM']) {
  test(`with --jobs ${signal} on the runner ends every running file and exits 130`, async (t) => {
    // Each file starts a process that dies only if the tree of its file is killed: detached on Windows, so it does not die with the
    // runner; elsewhere it stays in the file's process group. The last file to be up says so, and the signal is raised then.
    const hang = body(`const { spawn } = await import('node:child_process');
const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', detached: process.platform === 'win32' });
fs.appendFileSync('pids.log', process.pid + '\\n' + c.pid + '\\n');
if (fs.readFileSync('pids.log', 'utf8').trim().split('\\n').length === 6) fs.writeFileSync('all.up', '');
await new Promise((r) => setTimeout(r, 120000));`);
    const root = fixture(named(['a', 'b', 'c'], () => hang));
    const pids = () => read(root, 'pids.log').map(Number);
    t.after(() => pids().forEach((pid) => { try { process.kill(pid); } catch { /* already gone */ } }));
    const r = runWith(RAISE, ['--root', root, '--jobs', '3', '--timeout', '20'], env({ SUITE_UP: path.join(root, 'all.up'), SUITE_SIGNAL: signal }));
    assert.equal(r.status, 130, r.stdout + r.stderr);
    assert.equal(pids().length, 6);
    for (const pid of pids()) assert.ok(await gone(pid), `process ${pid} is still alive`);
  });
}

test('with --jobs the time limit of one file ends that file only', () => {
  // long.test.mjs starts when quick.test.mjs has ended, so its own limit runs out seconds after the one of hang.test.mjs
  const long = body(`const [pid] = fs.readFileSync('pids.log', 'utf8').trim().split('\\n').map(Number);
const alive = () => { try { return process.kill(pid, 0); } catch { return false; } };
if (!alive()) throw new Error('hang.test.mjs is not running');
${UNTIL('!alive()')}`);
  const root = fixture({
    'hang.test.mjs': sized(body(HANG), 2000),
    'quick.test.mjs': sized(body('await new Promise((r) => setTimeout(r, 3000));'), 1000),
    'long.test.mjs': long,
  });
  const r = run(['--root', root, '--jobs', '2', '--timeout', '10']);
  assert.equal(r.code, 1, r.out);
  assert.equal(times(r.out, 'FAIL hang.test.mjs (timeout after 10s)'), 2, r.out);
  assert.ok(r.lines.includes('ok quick.test.mjs (T)') && r.lines.includes('ok long.test.mjs (T)'), r.out);
  assert.ok(r.lines.includes('fail 1: hang.test.mjs') && r.lines.includes('flaky 0'), r.out);
});

// ---- what can go wrong around a run ---------------------------------------------------------------------------------

test('with --jobs a file whose size cannot be read counts as size 0: it is started last, and run again when it fails', () => {
  const unreadable = `${STARTS}const stat = fs.statSync;
fs.statSync = (file, ...rest) => {
  if (String(file).endsWith(process.env.SUITE_UNREADABLE)) throw Object.assign(new Error('EACCES: permission denied, stat'), { code: 'EACCES' });
  return stat(file, ...rest);
};
`;
  const root = fixture({ 'a.test.mjs': sized(PASS, 10), 'b.test.mjs': sized(FAIL, 3000), 'c.test.mjs': sized(PASS, 1000) });
  const starts = path.join(tmp(), 'starts');
  const r = runWith(unreadable, ['--root', root, '--jobs', '2'], env({ SUITE_STARTS: starts, SUITE_UNREADABLE: 'b.test.mjs' }));
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.deepEqual(read(path.dirname(starts), 'starts'), ['c.test.mjs', 'a.test.mjs', 'b.test.mjs', 'b.test.mjs'], r.stdout + r.stderr);
  assert.match(r.stdout, /^fail 1: b\.test\.mjs\r?$/m);
});

test('a file that ended inside its limit is not a timeout because the runner was busy when the limit ran out', () => {
  // once a test file has asked for it, the next memory reading keeps the runner busy for longer than the time limit
  const busy = `import fs from 'node:fs';
const real = fs.readFileSync;
fs.readFileSync = function (file, ...rest) {
  if (file === process.env.KAIZEN_MEMCHECK_FAKE_FREE_FILE && fs.existsSync(process.env.SUITE_BUSY)) {
    fs.rmSync(process.env.SUITE_BUSY);
    fs.writeFileSync(process.env.SUITE_BUSY + '.begun', '');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 7000);
  }
  return real.call(this, file, ...rest);
};
`;
  // a ends as soon as the runner is busy; b asks for that and ends, so the reading before c is the one that is held
  const root = fixture({
    'a.test.mjs': sized(body(UNTIL("fs.existsSync('busy.begun')")), 2000),
    'b.test.mjs': sized(body("fs.writeFileSync('busy', '');"), 1000),
    'c.test.mjs': PASS,
  });
  const r = runWith(busy, ['--root', root, '--jobs', '2', '--timeout', '6'], { ...memory('50').env, SUITE_BUSY: path.join(root, 'busy') });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(fs.existsSync(path.join(root, 'busy.begun')), 'the runner was never busy');
  assert.match(r.stdout, /^ok a\.test\.mjs /m);
  assert.match(r.stdout, /^flaky 0\r?$/m);
});

// The lines about each run, with a preload that changes how the runner starts them.
const runsWith = (change, root) => {
  const preload = `import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const real = cp.spawn;
cp.spawn = ${change};
syncBuiltinESMExports();
`;
  const r = runWith(preload, ['--root', root]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  return r.stdout.split(/\r?\n/).filter((l) => /^(check |ok |FAIL |rerun )/.test(l)).map((l) => l.replace(/\d+\.\d+s\)/, 'T)'));
};
const eachRunFails = (why) => [`check FAIL checks/check-a.mjs (${why}, T)`, `FAIL a.test.mjs (${why}, T)`, 'rerun a.test.mjs', `FAIL a.test.mjs (${why}, T)`];

test('a run that could not start says so, with the code of the error', () => {
  const root = fixture({ 'a.test.mjs': PASS, 'checks/check-a.mjs': '' });
  assert.deepEqual(runsWith("(command, args, options) => real('no-such-program', args, options)", root), eachRunFails('could not start: ENOENT'));
});

test('a run that was ended by a signal names the signal', () => {
  const root = fixture({ 'a.test.mjs': PASS, 'checks/check-a.mjs': '' });
  const killed = "(...args) => { const child = real(...args); child.once('spawn', () => child.kill('SIGKILL')); return child; }";
  assert.deepEqual(runsWith(killed, root), eachRunFails('ended by SIGKILL'));
});

test('with --jobs a signal after a file has ended still ends every running file and exits 130', async (t) => {
  // late.test.mjs starts only when quick.test.mjs has ended, so the signal is raised after that: once late.test.mjs and the file
  // that started beside quick.test.mjs are both up.
  const hang = body(`const { spawn } = await import('node:child_process');
const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', detached: process.platform === 'win32' });
fs.appendFileSync('pids.log', process.pid + '\\n' + c.pid + '\\n');
if (fs.readFileSync('pids.log', 'utf8').trim().split('\\n').length === 4) fs.writeFileSync('all.up', '');
await new Promise((r) => setTimeout(r, 120000));`);
  const root = fixture({ 'hang.test.mjs': sized(hang, 2000), 'quick.test.mjs': sized(PASS, 1000), 'late.test.mjs': hang });
  const pids = () => read(root, 'pids.log').map(Number);
  t.after(() => pids().forEach((pid) => { try { process.kill(pid); } catch { /* already gone */ } }));
  const r = runWith(RAISE, ['--root', root, '--jobs', '2', '--timeout', '8'], env({ SUITE_UP: path.join(root, 'all.up'), SUITE_SIGNAL: 'SIGINT' }));
  assert.equal(r.status, 130, r.stdout + r.stderr);
  assert.match(r.stdout, /^ok quick\.test\.mjs /m);
  assert.equal(pids().length, 4);
  for (const pid of pids()) assert.ok(await gone(pid), `process ${pid} is still alive`);
});

test('with --jobs a later file is judged against the whole need, not that of one file', { timeout: 60000 }, async (t) => {
  // a and b start first, being the larger ones; neither ends before b has lowered the reading, so c is judged with it
  const lowered = UNTIL("fs.readFileSync(process.env.KAIZEN_MEMCHECK_FAKE_FREE_FILE, 'utf8') === '6.5'");
  const root = fixture({
    'a.test.mjs': sized(body(lowered), 2000),
    'b.test.mjs': sized(body("fs.writeFileSync(process.env.KAIZEN_MEMCHECK_FAKE_FREE_FILE, '6.5');"), 1000),
    'c.test.mjs': LOG('c'),
  });
  const mem = memory('50');
  const s = start(t, ['--root', root, '--jobs', '2'], mem.env);
  await s.until('new turn for c.test.mjs: memory is low (6.5 GB free, needs 7 GB)');
  await s.until('waiting c.test.mjs: memory is low (6.5 GB free, needs 7 GB)');
  assert.equal(fs.existsSync(path.join(root, 'order.log')), false);
  mem.set('50');
  const r = await s.done;
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(read(root, 'order.log'), ['c']);
});

test('with --jobs a ticket that vanishes while files run starts nothing new until they end, then one new lease covers the rest', () => {
  const drop = "for (const n of fs.readdirSync(dir)) if (n.endsWith('.json') && n !== 'meta.json') fs.rmSync(path.join(dir, n));";
  const root = fixture({
    'a.test.mjs': sized(body("await new Promise((r) => setTimeout(r, 2000));\nfs.writeFileSync('a.done', '');"), 3000),
    'b.test.mjs': sized(body(`${TICKETS}\n${drop}`), 2000),
    'c.test.mjs': sized(body(`if (!fs.existsSync('a.done')) throw new Error('started beside a.test.mjs');\n${TICKETS}`), 1000),
    'd.test.mjs': body(TICKETS),
  });
  const e = env();
  const r = run(['--root', root, '--jobs', '2'], e);
  assert.equal(r.code, 0, r.out);
  assert.ok(r.lines.includes('flaky 0') && r.lines.includes('new turn for c.test.mjs: the lease is no longer in the queue'), r.out);
  const [before, ...later] = read(root, 'tickets.log').map((l) => JSON.parse(l).map((t) => t.id));
  assert.equal(later.length, 2, r.out);
  assert.deepEqual(later[0], later[1]);
  assert.notDeepEqual(later[0], before);
  assert.deepEqual(ticketsIn(e.KAIZEN_GUARD_HOME), []);
});

test('with --jobs a file over its limit is ended after the lease check that ran over it, not after all the checks in a row', () => {
  // each memory reading keeps the runner busy for longer than the time limit; readings and ended files are noted as they happen
  const slow = `import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
const mark = (line) => fs.appendFileSync(process.env.SUITE_MARKS, line + '\\n');
const spawn = cp.spawn;
cp.spawn = (command, args, options) => {
  const child = spawn(command, args, options);
  const kill = child.kill;
  child.kill = (signal) => { mark('ended ' + path.basename(args[1])); return kill.call(child, signal); };
  return child;
};
syncBuiltinESMExports();
const real = fs.readFileSync;
fs.readFileSync = function (file, ...rest) {
  if (file === process.env.KAIZEN_MEMCHECK_FAKE_FREE_FILE) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
    mark('reading');
  }
  return real.call(this, file, ...rest);
};
`;
  const root = fixture(named(['a', 'b', 'c', 'd'], () => body(HANG)));
  const marks = path.join(tmp(), 'marks');
  const r = runWith(slow, ['--root', root, '--jobs', '4', '--timeout', '1'], { ...memory('50').env, SUITE_MARKS: marks });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const seen = read(path.dirname(marks), 'marks');
  const third = seen.map((line, i) => (line === 'reading' ? i : -1)).filter((i) => i >= 0)[2];
  assert.ok(seen.includes('ended a.test.mjs') && seen.indexOf('ended a.test.mjs') < third, seen.join(', '));
});

test('with --jobs the flaky files and the failed one are named in path order, whichever failed first', () => {
  // fails the first time only; a waits for b, so b.test.mjs fails first
  const flaky = (name, first) => body(`if (!fs.existsSync('${name}.seen')) {
${first}
fs.writeFileSync('${name}.seen', '');
throw new Error('first run');
}`);
  const root = fixture({
    'a.test.mjs': flaky('a', `${UNTIL("fs.existsSync('b.seen')")}\nawait new Promise((r) => setTimeout(r, 500));`),
    'b.test.mjs': flaky('b', ''),
    'c.test.mjs': FAIL,
  });
  const r = run(['--root', root, '--jobs', '3']);
  assert.equal(r.code, 1, r.out);
  const failed = r.lines.filter((l) => l.startsWith('FAIL '));
  assert.ok(failed.indexOf('FAIL b.test.mjs (exit 1, T)') < failed.indexOf('FAIL a.test.mjs (exit 1, T)'), r.out);
  assert.ok(r.lines.includes('flaky 2: a.test.mjs, b.test.mjs') && r.lines.includes('fail 1: c.test.mjs'), r.out);
});

// ---- the turn of a full suite ---------------------------------------------------------------------------------------

const OTHER = 'suite-turn-holder';
const queueOf = (e) => path.join(e.KAIZEN_GUARD_HOME, 'ramqueue');
const queued = (e) => ticketsIn(e.KAIZEN_GUARD_HOME).map((name) => JSON.parse(fs.readFileSync(path.join(queueOf(e), name), 'utf8')));
// The tickets each test file or check saw, one list for each run of one.
const noted = (root) => read(root, 'tickets.log').map((l) => JSON.parse(l));
const CHECK = (code) => `import fs from 'node:fs';\nimport path from 'node:path';\n${code}\n`;
// A ticket of another caller that this process puts in the queue of e: a full suite unless fields say otherwise, admitted unless
// admit is false.
function put(e, fields = {}, { admit = true } = {}) {
  const dir = queueOf(e);
  const t = enqueue({ session: OTHER, cwd: '/w/other', tool: 'Bash', command: 'node --test', needGb: 0, ownerPid: process.pid, suite: true, ...fields }, { dir });
  if (admit) assert.equal(tryAdmit(t.id, { dir, graceMs: 0, measure: () => ({ ok: true, freeGb: 50 }) }).admitted, true);
  return { ...queued(e).find((q) => q.id === t.id), end: () => remove(t.id, dir) };
}
// Loaded into the runner: raises the signal as soon as the runner prints a line that starts with SUITE_ON.
const ON_LINE = `const say = console.log;
console.log = (line, ...rest) => {
  say(line, ...rest);
  if (String(line).startsWith(process.env.SUITE_ON)) process.emit(process.env.SUITE_SIGNAL);
};
`;
// Loaded into the runner: starting the file named SUITE_NO_START throws inside the runner.
const NO_START = `import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const real = cp.spawn;
cp.spawn = (command, args, options) => {
  if (args.at(-1).endsWith(process.env.SUITE_NO_START)) {
    // not before the file that is to run beside it is up
    const up = () => { try { return fs.statSync(process.env.SUITE_STARTED).size > 0; } catch { return false; } };
    for (let i = 0; process.env.SUITE_STARTED && !up() && i < 500; i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    throw new Error('the runner broke');
  }
  const child = real(command, args, options);
  const kill = child.kill;
  child.kill = (signal) => { note('ended ' + args.at(-1).split(/[\\\\/]/).pop()); return kill.call(child, signal); };
  return child;
};
syncBuiltinESMExports();
const note = (line) => { if (process.env.SUITE_MARKS) fs.appendFileSync(process.env.SUITE_MARKS, line + '\\n'); };
const rm = fs.rmSync;
fs.rmSync = function (file, ...rest) {
  if (String(file).endsWith('.json')) note('given back');
  return rm.call(this, file, ...rest);
};
`;
// Loaded into the runner: the check file fails to start, so its child ends with an error and then closes, and the memory is gone.
// A signal comes once the run waits for it and the child has closed.
const FAILED_START = `import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const real = cp.spawn;
cp.spawn = (command, args, options) => {
  if (!args[0].endsWith('check-a.mjs')) return real(command, args, options);
  fs.writeFileSync(process.env.KAIZEN_MEMCHECK_FAKE_FREE_FILE, '1');
  return real('no-such-program', args, options);
};
syncBuiltinESMExports();
const say = console.log;
console.log = (line, ...rest) => {
  say(line, ...rest);
  if (!String(line).startsWith('waiting a.test.mjs')) return;
  setTimeout(() => {
    process.emit('SIGINT');
    process.exit(3); // only when no handler took the signal
  }, 200);
};
`;

test('suite turn: held before the first check, one ticket for checks, runs and reruns, free after a green and a red run', () => {
  for (const [last, code, runs] of [['', 0, 2], ["throw new Error('always');", 1, 3]]) {
    const root = fixture({ 'checks/check-a.mjs': CHECK(TICKETS), 'a.test.mjs': body(`${TICKETS}\n${last}`) });
    const e = env();
    const r = spawnSync(process.execPath, [SUITE, '--root', root], { env: e, encoding: 'utf8', timeout: 90000 });
    assert.equal(r.status, code, r.stdout + r.stderr);
    const seen = noted(root);
    assert.equal(seen.length, runs, r.stdout);
    assert.equal(seen[0].length, 1, 'the check saw no ticket');
    const [[first]] = seen;
    assert.deepEqual([first.suite, first.session, first.needGb, first.ownerPid, first.hookPid], [true, SESSION, 6, r.pid, r.pid]);
    assert.ok(first.admittedAt != null, JSON.stringify(first));
    for (const held of seen) assert.deepEqual(held.map((t) => t.id), [first.id], r.stdout);
    assert.deepEqual(ticketsIn(e.KAIZEN_GUARD_HOME), []);
  }
  // a run with checks only takes the turn too
  const root = fixture({ 'checks/check-a.mjs': CHECK(TICKETS) });
  const e = env();
  assert.equal(run(['--root', root], e).code, 0);
  assert.equal(noted(root)[0][0]?.suite, true);
  // with no test file to count, it still asks for the memory of one test run
  assert.equal(noted(root)[0][0].needGb, 6);
  assert.deepEqual(ticketsIn(e.KAIZEN_GUARD_HOME), []);
});

test('suite turn: given back on an interrupt, with a file running or none, and on an error of the runner', { timeout: 60000 }, async (t) => {
  const files = () => fixture({ 'checks/check-a.mjs': '', 'a.test.mjs': body(HANG) });
  // while a file runs
  const running = files();
  const e1 = env({ SUITE_UP: path.join(running, 'pids.log'), SUITE_SIGNAL: 'SIGINT' });
  const r1 = runWith(RAISE, ['--root', running, '--timeout', '8'], e1);
  assert.equal(r1.status, 130, r1.stdout + r1.stderr);
  assert.deepEqual(ticketsIn(e1.KAIZEN_GUARD_HOME), []);
  // while the result of a check is judged: the check has ended and no file has started
  const judged = files();
  const e2 = env({ SUITE_ON: 'check ok', SUITE_SIGNAL: 'SIGTERM' });
  const r2 = runWith(ON_LINE, ['--root', judged, '--timeout', '8'], e2);
  assert.equal(r2.status, 130, r2.stdout + r2.stderr);
  assert.deepEqual(read(judged, 'pids.log'), []);
  assert.deepEqual(ticketsIn(e2.KAIZEN_GUARD_HOME), []);
  // while it waits for its turn: the signal arrives through the event loop, which the wait must leave free
  const up = path.join(tmp(), 'up');
  const e3 = env({ SUITE_UP: up, SUITE_SIGNAL: 'SIGHUP' });
  const held = put(e3);
  const preload = path.join(tmp(), 'preload.mjs');
  fs.writeFileSync(preload, RAISE);
  const s = start(t, ['--root', files()], e3, ['--import', pathToFileURL(preload).href]);
  await s.until('waiting for the full suite of');
  fs.writeFileSync(up, '');
  const r3 = await s.done;
  assert.equal(r3.code, 130, r3.out);
  assert.deepEqual(ticketsIn(e3.KAIZEN_GUARD_HOME), [`${held.id}.json`]);
  held.end();
  // an error of the runner, at a check and at a test file
  for (const broken of ['check-a.mjs', 'a.test.mjs']) {
    const e = env({ SUITE_NO_START: broken });
    const r = runWith(NO_START, ['--root', files(), '--timeout', '8'], e);
    assert.notEqual(r.status, 0, r.stdout);
    assert.match(r.stderr, /the runner broke/);
    assert.deepEqual(ticketsIn(e.KAIZEN_GUARD_HOME), [], broken);
  }
  // with two files at the same time: the one that runs is ended before the turn is given back, and no error goes unseen
  const beside = fixture({ 'a.test.mjs': sized(body(HANG), 3000), 'b.test.mjs': sized(PASS, 2000), 'c.test.mjs': PASS });
  const marks = path.join(tmp(), 'marks');
  const e4 = env({ SUITE_NO_START: 'b.test.mjs', SUITE_STARTED: path.join(beside, 'pids.log'), SUITE_MARKS: marks });
  const r4 = runWith(NO_START, ['--root', beside, '--jobs', '3', '--timeout', '20'], e4);
  assert.notEqual(r4.status, 0, r4.stdout);
  const done = read(path.dirname(marks), 'marks');
  assert.ok(done.includes('ended a.test.mjs') && done.indexOf('ended a.test.mjs') < done.indexOf('given back'), done.join(', '));
  assert.deepEqual(ticketsIn(e4.KAIZEN_GUARD_HOME), []);
  assert.ok(await gone(Number(read(beside, 'pids.log')[0])), 'the file that ran is still alive');
  // a file that could not start ends once: the signal is still taken while the run waits after it
  const mem = memory('50');
  const e5 = mem.env;
  const r5 = runWith(FAILED_START, ['--root', files()], e5);
  assert.equal(r5.status, 130, r5.stdout + r5.stderr);
  assert.match(r5.stdout, /could not start: ENOENT/);
  assert.deepEqual(ticketsIn(e5.KAIZEN_GUARD_HOME), []);
});

test('suite turn: the next suite waits while one runs, and starts when the first is killed in the middle of a file', { timeout: 60000 }, async (t) => {
  const dead = fixture({ 'a.test.mjs': body(HANG) });
  const next = fixture({ 'b.test.mjs': LOG('b') });
  const e = env();
  const pids = () => read(dead, 'pids.log').map(Number).filter((pid) => pid > 0); // process.kill(0) is this process group
  t.after(() => pids().forEach((pid) => { try { process.kill(pid); } catch { /* already gone */ } }));
  const first = spawn(process.execPath, [SUITE, '--root', dead], { env: e, stdio: 'ignore' });
  t.after(() => first.kill());
  for (let i = 0; !pids().length; i++) {
    assert.ok(i < 600, 'the first suite never started its file');
    await delay(50);
  }
  const second = start(t, ['--root', next], e);
  await second.until('waiting for the full suite of ');
  assert.deepEqual(read(next, 'order.log'), []);
  first.kill('SIGKILL');
  const r = await second.done;
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(read(next, 'order.log'), ['b']);
  assert.deepEqual(ticketsIn(e.KAIZEN_GUARD_HOME), []);
});

const clockOf = (ms) => new Date(ms).toTimeString().slice(0, 5);
const waitLine = (name, ms, ahead, folder = '/w/other') => `waiting for the full suite of ${name} in ${folder}, since ${clockOf(ms)}; ${ahead} ahead`;
const waits = (out) => out.split(/\r?\n/).filter((l) => l.startsWith('waiting'));
const recordOf = (e, text) => write(e.KAIZEN_RAMQUEUE_USER_HOME, `.claude/sessions/${process.pid}.json`, text);
// Loaded into the runner: the time since boot cannot be read, so reading the session records fails.
const NO_UPTIME = `import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
os.uptime = () => { throw new Error('no uptime'); };
syncBuiltinESMExports();
`;

test('suite turn: the waiting line names the suite ahead, with and without a session id, and again only when it changes', { timeout: 60000 }, async (t) => {
  const root = fixture({ 'a.test.mjs': LOG('a') });
  const e = env();
  recordOf(e, JSON.stringify({ pid: process.pid, sessionId: OTHER, name: 'Hub\u0007 one' }));
  const held = put(e);
  const s = start(t, ['--root', root], e);
  const first = waitLine('Hub one', held.admittedAt, 1);
  await s.until(first);
  await delay(300);
  // a suite that arrived before this one joins: the count changes
  const earlier = put(e, { session: 'abcdefghij-earlier', cwd: '/w/earlier', arrivedAt: Date.now() - 3600000 }, { admit: false });
  const second = waitLine('Hub one', held.admittedAt, 2);
  await s.until(second);
  // the held one ends: the one that waits is named, by the time of its arrival
  held.end();
  const third = waitLine('abcdefgh', earlier.enqueuedAt, 1, '/w/earlier');
  await s.until(third);
  await delay(300);
  earlier.end();
  const r = await s.done;
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(waits(r.out), [first, second, third], r.out);

  // no session id; a record that cannot be parsed; records that cannot be read at all
  for (const { fields, record, name, preload } of [
    { fields: { session: undefined }, name: `a terminal (pid ${process.pid})` },
    { record: '{ half', name: OTHER.slice(0, 8) },
    { record: JSON.stringify({ pid: process.pid, sessionId: OTHER, name: 'Hub one', procStart: '199999999999999999' }), name: OTHER.slice(0, 8), preload: NO_UPTIME },
  ]) {
    const other = env();
    if (record) recordOf(other, record);
    const holder = put(other, fields);
    const file = path.join(tmp(), 'preload.mjs');
    fs.writeFileSync(file, preload ?? '');
    const waiter = start(t, ['--root', root], other, ['--import', pathToFileURL(file).href]);
    const line = waitLine(name, holder.admittedAt, 1);
    await waiter.until(line);
    holder.end();
    const done = await waiter.done;
    assert.equal(done.code, 0, done.out);
    assert.deepEqual(waits(done.out), [line], done.out);
  }

  // a renewal of the held suite changes neither the time of the line nor prints it again
  const renewed = env();
  const dir = queueOf(renewed);
  const now = () => Date.now() - 600000;
  const granted = enqueue({ session: OTHER, cwd: '/w/other', tool: 'Bash', command: 'node --test', needGb: 0, ownerPid: process.pid, suite: true }, { dir, now });
  assert.equal(tryAdmit(granted.id, { dir, now, graceMs: 0, measure: () => ({ ok: true, freeGb: 50 }) }).admitted, true);
  const behind = start(t, ['--root', root], renewed);
  const line = waitLine(OTHER.slice(0, 8), queued(renewed).find((q) => q.id === granted.id).admittedAt, 1);
  await behind.until(line);
  assert.equal(renewSuite(granted.id, { dir }), true);
  await delay(500);
  remove(granted.id, dir);
  const passed = await behind.done;
  assert.equal(passed.code, 0, passed.out);
  assert.deepEqual(waits(passed.out), [line], passed.out);

  // every other reason keeps its words, with the full suite in the place of the file
  const mem = memory('1');
  const low = start(t, ['--root', root], mem.env);
  await low.until('waiting the full suite: memory is low (1 GB free, needs 6 GB)');
  mem.set('50');
  assert.equal((await low.done).code, 0);
});

// Loaded into the runner: while the file SUITE_BUSY is there, no ticket file can be removed.
const STUCK = `import fs from 'node:fs';
const rm = fs.rmSync;
fs.rmSync = function (file, ...rest) {
  if (String(file).endsWith('.json') && fs.existsSync(process.env.SUITE_BUSY)) throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
  return rm.call(this, file, ...rest);
};
`;
// The first ticket each of the two test files saw.
const turnsSeen = (root) => noted(root).map((tickets) => tickets.find((t) => t.suite));
// The lease was given back and asked again, with the arrival of the first ticket.
const askedAgain = (root, out) => {
  const [a, b] = turnsSeen(root);
  assert.notEqual(b.id, a.id, out);
  assert.equal(b.enqueuedAt, a.enqueuedAt, out);
};

test('suite turn: low memory, a pause and a lost ticket give the turn back between files and it keeps its arrival; a waiter of an hour does not', { timeout: 60000 }, async (t) => {
  // low memory, and the waiting ticket pruned meanwhile
  const mem = memory('50');
  const low = between("fs.writeFileSync(process.env.KAIZEN_MEMCHECK_FAKE_FREE_FILE, '1');");
  const s = start(t, ['--root', low], mem.env);
  await s.until('waiting b.test.mjs: memory is low (1 GB free, needs 6 GB)');
  const [before] = noted(low)[0];
  const [waiting] = queued(mem.env);
  assert.notEqual(waiting.id, before.id);
  assert.equal(waiting.enqueuedAt, before.enqueuedAt);
  withLock(queueOf(mem.env), () => fs.rmSync(path.join(queueOf(mem.env), `${waiting.id}.json`)));
  await s.until('waiting b.test.mjs: the waiting ticket was pruned, queuing again');
  mem.set('50');
  const r = await s.done;
  assert.equal(r.code, 0, r.out);
  askedAgain(low, r.out);
  // its own leases, the one given back too, are not leases of others
  assert.ok(r.out.split(/\r?\n/).includes('shared 0'), r.out);

  // a pause
  const e = env();
  const turns = path.join(e.KAIZEN_GUARD_HOME, 'state', 'session-turns.json');
  const paused = between(`fs.mkdirSync(path.join(process.env.KAIZEN_GUARD_HOME, 'state'), { recursive: true });
fs.writeFileSync(path.join(process.env.KAIZEN_GUARD_HOME, 'state', 'session-turns.json'), JSON.stringify({ version: 1, coordinator: null, sessions: [{ session: '${SESSION}', state: 'pause', setAt: Date.now(), expiresAt: Date.now() + 600000 }] }));`);
  const p = start(t, ['--root', paused], e);
  await p.until('waiting b.test.mjs: the session coordinator paused this session');
  await delay(300);
  fs.rmSync(turns);
  const resumed = await p.done;
  assert.equal(resumed.code, 0, resumed.out);
  askedAgain(paused, resumed.out);

  // a ticket that cannot be removed for a while is tried again at each look, and the run does not stay behind itself
  const stuck = memory('50');
  const busy = path.join(tmp(), 'busy');
  const held = between(`fs.writeFileSync(process.env.KAIZEN_MEMCHECK_FAKE_FREE_FILE, '1');\nfs.writeFileSync(process.env.SUITE_BUSY, '');`);
  const preload = path.join(tmp(), 'preload.mjs');
  fs.writeFileSync(preload, STUCK);
  const h = start(t, ['--root', held], { ...stuck.env, SUITE_BUSY: busy }, ['--import', pathToFileURL(preload).href]);
  await h.until('waiting for the full suite of ');
  fs.rmSync(busy);
  await h.until('waiting b.test.mjs: memory is low (1 GB free, needs 6 GB)');
  stuck.set('50');
  const freed = await h.done;
  assert.equal(freed.code, 0, freed.out);
  askedAgain(held, freed.out);
  assert.deepEqual(ticketsIn(stuck.env.KAIZEN_GUARD_HOME), []);

  // a lost ticket
  const lost = between('for (const name of names) fs.rmSync(path.join(dir, name));');
  const pruned = run(['--root', lost]);
  assert.ok(pruned.lines.includes('new turn for b.test.mjs: the lease is no longer in the queue'), pruned.out);
  askedAgain(lost, pruned.out);

  // a waiter of another session that has waited an hour
  const old = between(TICKET_OF('waiter', "session: 'other', enqueuedAt: Date.now() - 3600000, heartbeatAt: Date.now(), admittedAt: null, ttlMs: 7200000"));
  const kept = env();
  const same = run(['--root', old], kept);
  assert.equal(same.code, 0, same.out);
  assert.doesNotMatch(same.out, /new turn/);
  const [a, b] = turnsSeen(old);
  assert.equal(b.id, a.id, same.out);
  assert.deepEqual(ticketsIn(kept.KAIZEN_GUARD_HOME), ['waiter.json']);
});

test('suite turn: --only, --list and a run that exits 2 ask for no turn, and a run with --only keeps its lines', { timeout: 60000 }, async (t) => {
  const root = fixture({ 'checks/check-a.mjs': CHECK(TICKETS), 'a.test.mjs': body(TICKETS) });
  // the same files make a full run, which takes the turn, and a run with --only, which takes a place before its test file
  assert.equal(run(['--root', root]).code, 0);
  assert.equal(noted(root)[0][0]?.suite, true);
  fs.rmSync(path.join(root, 'tickets.log'));
  const r = run(['--root', root, '--only', '**']);
  assert.equal(r.code, 0, r.out);
  const [check, [lease]] = noted(root);
  assert.deepEqual(check, []);
  assert.equal(lease.suite, undefined);
  assert.doesNotMatch(r.out, /shared/);
  for (const args of [['--list'], ['--only', 'nope*'], ['--nope']]) {
    const e = env();
    run(['--root', root, ...args], e);
    assert.equal(fs.existsSync(queueOf(e)), false, args.join(' '));
  }
  // under the turn of another suite it says what it says for any other reason
  const e = env();
  const held = put(e);
  const s = start(t, ['--root', root, '--only', 'a*'], e);
  await s.until('waiting a.test.mjs: suite');
  assert.equal(queued(e).filter((q) => q.suite).length, 1);
  held.end();
  assert.equal((await s.done).code, 0);

  // a run that holds its lease gives it back before the next file to the suite of another session, and goes on when it ends
  const two = between(TICKET_OF('full', "session: 'other', suite: true, enqueuedAt: Date.now(), admittedAt: Date.now()"));
  const e2 = env();
  const p = start(t, ['--root', two, '--only', '**'], e2);
  await p.until('waiting b.test.mjs: suite turn taken by a full run');
  assert.equal(noted(two).length, 1, 'b.test.mjs started beside the suite');
  fs.rmSync(path.join(queueOf(e2), 'full.json'));
  const went = await p.done;
  assert.equal(went.code, 0, went.out);
  assert.ok(went.out.split(/\r?\n/).includes('new turn for b.test.mjs: suite turn taken by a full run'), went.out);
  assert.equal(noted(two).length, 2, went.out);
  assert.deepEqual(ticketsIn(e2.KAIZEN_GUARD_HOME), []);
});

test('suite turn: a queue that cannot be used does not stop the run, which asks again before the next file', () => {
  const broken = env();
  write(broken.KAIZEN_GUARD_HOME, 'ramqueue', '');
  const root = fixture({ 'checks/check-a.mjs': '', 'a.test.mjs': PASS, 'b.test.mjs': PASS });
  const r = run(['--root', root], broken);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.lines.map((l) => l.replace(/ anyway: .*/, ' anyway')), [
    'RAM queue unavailable, running the full suite anyway',
    'check ok checks/check-a.mjs (T)',
    'RAM queue unavailable, running a.test.mjs anyway',
    'ok a.test.mjs (T)',
    'RAM queue unavailable, running b.test.mjs anyway',
    'ok b.test.mjs (T)',
    'checks ok 1, warn 0, fail 0',
    'files 2',
    'fail 0',
    'flaky 0',
    'shared ?',
    'time T',
  ]);
  // the queue comes back during the run: the next file takes the turn, and a look that could be made counts
  const e = env();
  write(e.KAIZEN_GUARD_HOME, 'ramqueue', '');
  const mended = fixture({ 'a.test.mjs': body("fs.rmSync(path.join(process.env.KAIZEN_GUARD_HOME, 'ramqueue'));"), 'b.test.mjs': body(TICKETS) });
  const back = run(['--root', mended], e);
  assert.equal(back.code, 0, back.out);
  assert.equal(noted(mended)[0][0]?.suite, true, back.out);
  assert.ok(back.lines.includes('shared 0'), back.out);
  assert.deepEqual(ticketsIn(e.KAIZEN_GUARD_HOME), []);
});

// Run by a test file: a lease of another session appears in the queue.
const LEASE = (id) => TICKET_OF(id, "session: 'other', enqueuedAt: Date.now(), admittedAt: Date.now()");

test('suite turn: the line before the time says how many leases of others it saw, at its start and between files', { timeout: 60000 }, async (t) => {
  const alone = run(['--root', fixture({ 'a.test.mjs': PASS })]);
  assert.deepEqual(alone.lines.slice(-3), ['flaky 0', 'shared 0', 'time T']);
  // one lease is there at the start only, another from the first file on and at every later look: two
  const e = env();
  const early = put(e, { session: 'other', suite: false });
  const two = fixture({
    'a.test.mjs': body(`fs.rmSync(path.join(process.env.KAIZEN_GUARD_HOME, 'ramqueue', '${early.id}.json'));\n${LEASE('later')}`),
    'b.test.mjs': PASS,
    'c.test.mjs': PASS,
  });
  const r = run(['--root', two], e);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.lines.slice(-2), ['shared 2', 'time T'], r.out);
  // a lease that takes the turn away and ends before the next look is counted
  const taken = fixture({ 'a.test.mjs': body(LEASE('brief')), 'b.test.mjs': PASS });
  const tight = env({ KAIZEN_MEMCHECK_FAKE_FREE_GB: '8' });
  const s = start(t, ['--root', taken], tight);
  await s.until('waiting b.test.mjs: memory is low (8 GB free, needs 6 GB, 6 GB reserved for new jobs)');
  remove('brief', queueOf(tight));
  const after8 = await s.done;
  assert.equal(after8.code, 0, after8.out);
  assert.ok(after8.out.split(/\r?\n/).includes('shared 1'), after8.out);
  // reruns too: a lease that comes during the first one is seen before the second
  const again = fixture({
    'a.test.mjs': body(`if (fs.existsSync('seen')) {\n${LEASE('rerun')}\n}\nfs.writeFileSync('seen', '');\nthrow new Error('always');`),
    'b.test.mjs': FAIL,
  });
  const rerun = run(['--root', again]);
  assert.equal(rerun.code, 1, rerun.out);
  assert.ok(rerun.lines.includes('shared 1'), rerun.out);
});

// Loaded into the runner: notes each interval it sets, and each of them it clears.
const INTERVALS = `import fs from 'node:fs';
const set = globalThis.setInterval;
const clear = globalThis.clearInterval;
const live = new Set();
const note = (line) => fs.appendFileSync(process.env.SUITE_INTERVALS, line + '\\n');
globalThis.setInterval = (fn, ms, ...rest) => { const timer = set(fn, ms, ...rest); live.add(timer); note('set ' + ms); return timer; };
globalThis.clearInterval = (timer) => { if (live.delete(timer)) note('cleared'); clear(timer); };
`;
// Added to a preload that imports fs: adds each line that holds SUITE_WHEN to the file SUITE_SAID.
const SAID = `const print = console.log;
console.log = (line, ...rest) => {
  print(line, ...rest);
  if (String(line).includes(process.env.SUITE_WHEN)) fs.appendFileSync(process.env.SUITE_SAID, line + '\\n');
};
`;
// Follows TICKETS: takes the ticket of the run away under the lock of the queue, for a renewal beside it would write it back.
const TAKE = `const q = await import('${new URL('../memcheck/ramqueue.mjs', import.meta.url).href}');
q.withLock(dir, () => { for (const name of names) fs.rmSync(path.join(dir, name)); });`;
// Added to INTERVALS: the test switches are off once the memory has been read for the admission.
const NO_SWITCHES = `const readFile = fs.readFileSync;
fs.readFileSync = function (file, ...rest) {
  const text = readFile.call(this, file, ...rest);
  if (file === process.env.KAIZEN_MEMCHECK_FAKE_FREE_FILE) delete process.env.KAIZEN_GUARD_TEST;
  return text;
};
`;

test('suite turn: a file that runs longer than the renewal keeps the turn alive', () => {
  const RENEWAL = { KAIZEN_SUITE_RENEW_MS: '100' };
  // a.test.mjs leaves its turn half a minute short of the end of a held suite, and runs until it has been renewed
  const aged = body(`const q = await import('${new URL('../memcheck/ramqueue.mjs', import.meta.url).href}');
const dir = q.queueDir();
const [mine] = q.readTickets(dir);
const aged = Date.now() - q.TTL_SUITE_MS + 30000;
q.withLock(dir, () => q.writeAtomic(path.join(dir, mine.id + '.json'), { ...mine, admittedAt: aged }));
for (let i = 0; i < 400 && !(q.view().held[0]?.admittedAt > aged); i++) await new Promise((r) => setTimeout(r, 50));
fs.appendFileSync('tickets.log', JSON.stringify(q.view().held) + '\\n');`);
  const root = fixture({ 'a.test.mjs': aged, 'b.test.mjs': body(TICKETS) });
  const r = run(['--root', root], env(RENEWAL));
  assert.equal(r.code, 0, r.out);
  const [[held], [later]] = noted(root);
  assert.ok(held?.suite && Date.now() - held.admittedAt < 60000, `${JSON.stringify(held)}\n${r.out}`);
  assert.equal(later.id, held.id);
  assert.doesNotMatch(r.out, /new turn|renewed/);

  // a renewal that finds no ticket changes nothing: the look before the next file does; no interval while the turn is given back
  // It says so once, and each file below runs on until that line is out, and half a second more for further renewals.
  const heard = `${UNTIL('fs.existsSync(process.env.SUITE_SAID)')}\nawait new Promise((r) => setTimeout(r, 500));`;
  const lost = between(`${TAKE}\n${heard}`);
  const marks = path.join(tmp(), 'intervals');
  const said = { ...RENEWAL, SUITE_INTERVALS: marks, SUITE_SAID: path.join(tmp(), 'said'), SUITE_WHEN: 'another suite can start' };
  const gone = runWith(INTERVALS + SAID, ['--root', lost], env(said));
  assert.equal(gone.status, 0, gone.stdout + gone.stderr);
  const lines = gone.stdout.split(/\r?\n/);
  assert.equal(lines[0], 'the suite turn is no longer in the queue: another suite can start beside this one');
  assert.ok(lines[1].startsWith('ok a.test.mjs '), gone.stdout);
  assert.equal(lines[2], 'new turn for b.test.mjs: the lease is no longer in the queue');
  assert.equal(lines.filter((l) => l === lines[0]).length, 1, gone.stdout);
  assert.deepEqual(read(path.dirname(marks), 'intervals'), ['set 100', 'cleared', 'set 100', 'cleared']);

  // a renewal that fails is said once and ends nothing, also after one that found no ticket: each of the two lines is said once
  const broken = fixture({ 'a.test.mjs': body(`${TICKETS}
${TAKE}
${UNTIL('fs.existsSync(process.env.SUITE_SAID)')}
for (let i = 0; ; i++) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.writeFileSync(dir, '');
    break;
  } catch (error) {
    if (i === 250) throw error;
    await new Promise((r) => setTimeout(r, 20)); // a renewal was using the folder
  }
}
${UNTIL("fs.readFileSync(process.env.SUITE_SAID, 'utf8').includes('is not renewed')")}
await new Promise((r) => setTimeout(r, 500));`) });
  const heardBroken = { ...RENEWAL, SUITE_SAID: path.join(tmp(), 'said'), SUITE_WHEN: 'the suite turn' };
  const failing = runWith(`import fs from 'node:fs';\n${SAID}`, ['--root', broken], env(heardBroken));
  assert.equal(failing.status, 0, failing.stdout + failing.stderr);
  const both = failing.stdout.split(/\r?\n/);
  assert.equal(both.filter((l) => l === lines[0]).length, 1, failing.stdout);
  assert.equal(both.filter((l) => l.startsWith('RAM queue unavailable, the suite turn is not renewed: ')).length, 1, failing.stdout);

  // five minutes without the switch, and the switch counts only with the test switches on
  for (const [preload, extra] of [[INTERVALS, {}], [INTERVALS + NO_SWITCHES, RENEWAL]]) {
    const file = path.join(tmp(), 'intervals');
    const mem = memory('50');
    const plain = runWith(preload, ['--root', fixture({ 'a.test.mjs': PASS })], { ...mem.env, ...extra, SUITE_INTERVALS: file });
    assert.equal(plain.status, 0, plain.stdout + plain.stderr);
    assert.deepEqual(read(path.dirname(file), 'intervals'), ['set 300000', 'cleared']);
  }
});

// ---- the result of a whole run on a clean tree ------------------------------------------------------------------------

const gitHome = () => { const home = tmp(); return { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home }; };
const git = (root, ...args) => {
  const r = spawnSync('git', ['-C', root, ...args], { env: { ...process.env, ...gitHome() }, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
// A fixture root that is the top of its own repository, with everything in one commit.
const repoFixture = (files) => {
  const root = fixture(files);
  git(root, 'init', '-q');
  git(root, 'config', 'user.name', 't');
  git(root, 'config', 'user.email', 't@example.invalid');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', `fixture ${path.basename(root)}`);
  return root;
};
const resultEnv = () => env(gitHome());
const resultsIn = (home) => {
  const dir = path.join(home, 'state', 'suite');
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
};
const resultOf = (home, commit) => JSON.parse(fs.readFileSync(path.join(home, 'state', 'suite', `${commit}.json`), 'utf8'));
const notWritten = (r) => r.lines.filter((l) => l.startsWith('suite result:'));

test('suite result: a whole run on a clean tree writes the result of its commit, and a later run replaces it', () => {
  const root = repoFixture({ 'a.test.mjs': PASS, '.gitignore': 'ignored.log\n', 'checks/check-a.mjs': "import fs from 'node:fs';\nfs.writeFileSync('ignored.log', '');\n" });
  const commit = git(root, 'rev-parse', 'HEAD');
  const e = resultEnv();
  const started = Date.now();
  const r = run(['--root', root], e);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(notWritten(r), []);
  assert.deepEqual(resultsIn(e.KAIZEN_GUARD_HOME), [`${commit}.json`], 'one file, no temporary one left');
  const { ended, seconds, ...rest } = resultOf(e.KAIZEN_GUARD_HOME, commit);
  assert.deepEqual(rest, { commit, files: 1, checks: { ok: 1, warn: 0, fail: 0 }, fail: [], flaky: [] });
  assert.ok(Date.parse(ended) >= started - 1000 && Date.parse(ended) <= Date.now() + 1000, ended);
  assert.ok(typeof seconds === 'number' && seconds > 0 && seconds < 90, String(seconds));
  fs.writeFileSync(path.join(e.KAIZEN_GUARD_HOME, 'state', 'suite', `${commit}.json`), 'older');
  assert.equal(run(['--root', root], e).code, 0);
  assert.equal(resultOf(e.KAIZEN_GUARD_HOME, commit).commit, commit);
});

test('suite result: a red run is written too, with its failed and flaky files and its failed checks', () => {
  const root = repoFixture({ 'a.test.mjs': FAIL, 'b.test.mjs': FLAKY, 'checks/check-a.mjs': 'process.exit(1);\n', '.gitignore': '*.seen\norder.log\n' });
  const e = resultEnv();
  const r = run(['--root', root], e);
  assert.equal(r.code, 1, r.out);
  const got = resultOf(e.KAIZEN_GUARD_HOME, git(root, 'rev-parse', 'HEAD'));
  assert.deepEqual({ files: got.files, checks: got.checks, fail: got.fail, flaky: got.flaky }, { files: 2, checks: { ok: 0, warn: 0, fail: 1 }, fail: ['a.test.mjs'], flaky: ['b.test.mjs'] });
});

test('suite result: a part of the suite, a root that is not the top of its repository and a root in no repository write nothing', () => {
  const root = repoFixture({ 'a.test.mjs': PASS, 'sub/b.test.mjs': PASS });
  for (const [args, reason] of [
    [['--root', root, '--only', 'a.test.mjs'], 'only a part of the suite ran'],
    [['--root', path.join(root, 'sub')], 'the root is not the top of its git repository'],
  ]) {
    const e = resultEnv();
    const r = run(args, e);
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(notWritten(r), [`suite result: not written (${reason})`], r.out);
    assert.deepEqual(resultsIn(e.KAIZEN_GUARD_HOME), []);
  }
  const unborn = fixture({ 'a.test.mjs': PASS });
  git(unborn, 'init', '-q');
  const e = resultEnv();
  const r = run(['--root', unborn], e);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(notWritten(r), ['suite result: not written (git cannot read HEAD of the repository)'], r.out);
  // a root in no repository has no commit a result could be of: nothing is written and nothing is said
  const none = resultEnv();
  const plain = run(['--root', fixture({ 'a.test.mjs': PASS })], none);
  assert.equal(plain.code, 0, plain.out);
  assert.deepEqual([notWritten(plain), resultsIn(none.KAIZEN_GUARD_HOME)], [[], []]);
});

test('suite result: a tree that is not clean before the first file or after the last one, or a commit made during the run, writes nothing', () => {
  const changes = body("fs.writeFileSync('new.txt', '');");
  const commits = body("const { spawnSync } = await import('node:child_process');\nif (spawnSync('git', ['commit', '-q', '--allow-empty', '-m', 'during the run']).status !== 0) throw new Error('no commit');");
  const dirtied = repoFixture({ 'a.test.mjs': PASS });
  write(dirtied, 'untracked.txt', '');
  git(dirtied, 'config', 'status.showUntrackedFiles', 'no');
  const edited = repoFixture({ 'a.test.mjs': PASS, 'x.txt': 'one\n' });
  write(edited, 'x.txt', 'two\n');
  for (const [root, reason] of [
    [dirtied, 'the tree was not clean before the first file'],
    [edited, 'the tree was not clean before the first file'],
    [repoFixture({ 'a.test.mjs': changes }), 'the tree was not clean after the last file'],
    [repoFixture({ 'a.test.mjs': commits }), 'HEAD changed during the run'],
  ]) {
    const e = resultEnv();
    const r = run(['--root', root], e);
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(notWritten(r), [`suite result: not written (${reason})`], r.out);
    assert.deepEqual(resultsIn(e.KAIZEN_GUARD_HOME), []);
  }
});

test('suite result: a result that cannot be written is one line on stderr, the exit does not depend on it and the turn is given back', () => {
  for (const [files, code] of [[{ 'a.test.mjs': PASS }, 0], [{ 'a.test.mjs': FAIL }, 1]]) {
    const root = repoFixture(files);
    const e = resultEnv();
    write(e.KAIZEN_GUARD_HOME, 'state/suite', 'a file where the folder goes');
    const r = spawnSync(process.execPath, [SUITE, '--root', root], { env: e, encoding: 'utf8', timeout: 90000 });
    assert.equal(r.status, code, r.stdout + r.stderr);
    const said = r.stderr.split(/\r?\n/).filter(Boolean);
    assert.equal(said.length, 1, r.stderr);
    assert.match(said[0], /^suite result: not written \(the file cannot be written: [A-Z]+\)$/);
    assert.ok(r.stdout.includes('files 1'), r.stdout);
    assert.deepEqual(ticketsIn(e.KAIZEN_GUARD_HOME), []);
  }
});

test('suite result: a commit made while the run waits for its turn gets no result that leaves its files out', async () => {
  const e = resultEnv();
  const ahead = spawn(process.execPath, [SUITE, '--root', repoFixture({ 'a.test.mjs': body('await new Promise((r) => setTimeout(r, 5000));') })], { env: e });
  const root = repoFixture({ 'a.test.mjs': PASS });
  while (!ticketsIn(e.KAIZEN_GUARD_HOME).length) await delay(50);
  await delay(500);
  const waiter = spawn(process.execPath, [SUITE, '--root', root], { env: { ...e, CLAUDE_CODE_SESSION_ID: 'another-session' } });
  let out = '';
  waiter.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
  const ended = new Promise((resolve) => waiter.on('close', resolve));
  while (!out.includes('waiting for the full suite')) await delay(50);
  write(root, 'new.test.mjs', FAIL);
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'a test that fails');
  await ended;
  await new Promise((resolve) => (ahead.exitCode === null ? ahead.on('close', resolve) : resolve()));
  const commit = git(root, 'rev-parse', 'HEAD');
  const file = path.join(e.KAIZEN_GUARD_HOME, 'state', 'suite', `${commit}.json`);
  assert.ok(!fs.existsSync(file) || resultOf(e.KAIZEN_GUARD_HOME, commit).fail.includes('new.test.mjs'), out);
});

test('suite result: with no KAIZEN_GUARD_HOME it goes to .claude/kaizen of the user, whatever the profile', () => {
  const root = repoFixture({ 'a.test.mjs': PASS });
  const home = tmp();
  const e = { ...resultEnv(), HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: tmp() };
  delete e.KAIZEN_GUARD_HOME;
  assert.equal(run(['--root', root], e).code, 0);
  assert.deepEqual(resultsIn(path.join(home, '.claude', 'kaizen')), [`${git(root, 'rev-parse', 'HEAD')}.json`]);
});

test('suite result: a linked worktree writes the result of its commit', () => {
  const root = repoFixture({ 'a.test.mjs': PASS });
  const tree = path.join(tmp(), 'tree');
  git(root, 'worktree', 'add', '-q', '-b', 'side', tree);
  const e = resultEnv();
  assert.equal(run(['--root', tree], e).code, 0);
  assert.deepEqual(resultsIn(e.KAIZEN_GUARD_HOME), [`${git(tree, 'rev-parse', 'HEAD')}.json`]);
});

test('suite result: the GIT_ variables of the caller do not name another commit', () => {
  const root = repoFixture({ 'a.test.mjs': PASS });
  const other = repoFixture({ 'b.test.mjs': PASS });
  const e = { ...resultEnv(), GIT_DIR: path.join(other, '.git'), GIT_WORK_TREE: other };
  assert.equal(run(['--root', root], e).code, 0);
  assert.deepEqual(resultsIn(e.KAIZEN_GUARD_HOME), [`${git(root, 'rev-parse', 'HEAD')}.json`]);
});

test('suite result: an interrupted run writes none', () => {
  const root = repoFixture({ 'a.test.mjs': body("fs.writeFileSync(path.join(process.env.KAIZEN_GUARD_HOME, 'all.up'), '1\\n');\nawait new Promise((r) => setTimeout(r, 60000));") });
  const base = resultEnv();
  const e = { ...base, SUITE_UP: path.join(base.KAIZEN_GUARD_HOME, 'all.up'), SUITE_SIGNAL: 'SIGINT' };
  const r = runWith(RAISE, ['--root', root], e);
  assert.equal(r.status, 130, r.stdout + r.stderr);
  assert.deepEqual(resultsIn(e.KAIZEN_GUARD_HOME), []);
});

test('suite result: a check that commits is a HEAD that changed during the run', () => {
  const root = repoFixture({ 'a.test.mjs': PASS, 'checks/check-a.mjs': "import { spawnSync } from 'node:child_process';\nprocess.exit(spawnSync('git', ['commit', '-q', '--allow-empty', '-m', 'x']).status);\n" });
  assert.deepEqual(notWritten(run(['--root', root], resultEnv())), ['suite result: not written (HEAD changed during the run)']);
});

test('suite result: a red run with --jobs 6 and a warning', () => {
  const root = repoFixture({ 'a.test.mjs': FAIL, 'b.test.mjs': PASS, 'checks/check-a.mjs': "console.log('WARN x');\n" });
  const e = resultEnv();
  assert.equal(run(['--root', root, '--jobs', '6'], e).code, 1);
  const got = resultOf(e.KAIZEN_GUARD_HOME, git(root, 'rev-parse', 'HEAD'));
  assert.deepEqual([got.checks, got.fail], [{ ok: 0, warn: 1, fail: 0 }, ['a.test.mjs']]);
});

test('suite result: a second run that leaves something behind', () => {
  const root = repoFixture({ '.gitignore': '*.seen\n', 'a.test.mjs': body("if (!fs.existsSync('a.seen')) { fs.writeFileSync('a.seen', ''); throw new Error('first'); }\nfs.writeFileSync('left.txt', '');") });
  assert.deepEqual(notWritten(run(['--root', root], resultEnv())), ['suite result: not written (the tree was not clean after the last file)']);
});

test('suite result: a file git was told not to look at, or that a sparse checkout leaves out, gives no result', () => {
  const hidden = repoFixture({ 'a.test.mjs': FAIL });
  git(hidden, 'update-index', '--assume-unchanged', 'a.test.mjs');
  write(hidden, 'a.test.mjs', PASS);
  const sparse = repoFixture({ 'a.test.mjs': PASS, 'sub/b.test.mjs': FAIL });
  git(sparse, 'sparse-checkout', 'set', '--no-cone', '/*', '!/sub/');
  for (const root of [hidden, sparse]) assert.deepEqual(notWritten(run(['--root', root], resultEnv())), ['suite result: not written (the tree was not clean before the first file)']);
});

test('suite result: a change inside a submodule told to ignore it is a tree that is not clean', () => {
  const sub = repoFixture({ 'x.txt': 'one\n' });
  const root = repoFixture({ 'a.test.mjs': PASS });
  git(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'mod');
  git(root, 'config', '-f', '.gitmodules', 'submodule.mod.ignore', 'all');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'a submodule');
  write(root, 'mod/x.txt', 'two\n');
  assert.deepEqual(notWritten(run(['--root', root], resultEnv())), ['suite result: not written (the tree was not clean before the first file)']);
});
