// The daily runner, on one scratch checkout with a fixture table and fixture jobs, and a scratch home per test.
// The only processes ever ended are the ones a test started and what those started; every fixture process also ends by itself.
import { test, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readResult, stateDir, writeResult } from '../../checks/schedule.mjs';
import { readProcessTable } from '../../hooks/lib/process-tree.mjs';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-daily-')));
const CHECKOUT = path.join(ROOT, 'checkout');
const RUNNER = path.join(CHECKOUT, 'tools', 'daily', 'daily.mjs');

const put = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof text === 'string' ? text : JSON.stringify(text));
};
const read = (file) => fs.readFileSync(file, 'utf8');

// ---- the scratch checkout ----

for (const file of [
  'tools/daily/daily.mjs', 'checks/schedule.mjs', 'hooks/lib/guard-core.mjs', 'hooks/lib/token-shapes.mjs', 'hooks/lib/process-tree.mjs',
  'tools/memcheck/memcheck.mjs', 'tools/memcheck/ramqueue.mjs', 'tools/memcheck/turns.mjs',
]) put(path.join(CHECKOUT, file), read(path.join(REPO, file)));

const job = (id, over = {}) => ({ name: `job ${id}`, every: 'day', graceHours: 48, limitSeconds: 30, kind: 'job', state: 'built', command: ['tools/daily/job.mjs', id], ...over });
const TABLE = {
  F901: job('F901', { limitSeconds: 2 }),
  F902: job('F902'),
  F903: job('F903', { state: 'waits', command: undefined }),
  F904: { name: 'weekly report', every: 'week', graceHours: 24, kind: 'report', state: 'built' },
};
put(path.join(CHECKOUT, 'checks', 'schedule.json'), TABLE);
const tableFile = (name, table) => {
  const file = path.join(ROOT, `${name}.json`);
  put(file, table);
  return file;
};

// What a fixture job does is read from <home>/how.json, per id. It notes what it was given in <home>/ran.log.
put(path.join(CHECKOUT, 'tools', 'daily', 'job.mjs'), `
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
const argv = process.argv.slice(2);
const home = argv[argv.indexOf('--home') + 1];
let how = {};
try { how = JSON.parse(fs.readFileSync(path.join(home, 'how.json'), 'utf8'))[argv[0]] ?? {}; } catch { /* the plain job */ }
const note = (file, data) => fs.appendFileSync(path.join(home, file), JSON.stringify(data) + '\\n');
setTimeout(() => process.exit(9), 30000).unref();
if (how.child) {
  const stay = 'setTimeout(() => {}, 30000)';
  const options = "{ detached: true, stdio: 'ignore', windowsHide: true }";
  const deeper = "const c = require('node:child_process').spawn(process.execPath, ['-e', '" + stay + "'], " + options + "); c.unref();"
    + "require('node:fs').appendFileSync(process.argv[1], c.pid + String.fromCharCode(10)); " + stay;
  const child = spawn(process.execPath, how.deep ? ['-e', deeper, path.join(home, 'kids.log')] : ['-e', stay], { detached: true, stdio: 'ignore', windowsHide: true, cwd: path.parse(process.execPath).root });
  child.unref();
  note('kids.log', child.pid);
}
if (how.linger) spawn(process.execPath, ['-e', 'setTimeout(() => {}, ' + how.linger + ')'], { detached: true, stdio: ['ignore', 'inherit', 'ignore'], windowsHide: true }).unref();
if (how.breakLock) {
  const lock = path.join(home, '.claude', 'kaizen', 'state', 'schedule', 'runner.lock');
  fs.rmSync(lock);
  fs.mkdirSync(lock);
}
note('ran.log', { id: argv[0], argv, cwd: process.cwd(), guardHome: process.env.KAIZEN_GUARD_HOME ?? null, pid: process.pid });
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
if (how.sleep) await pause(how.sleep);
if (how.hold) while (!fs.existsSync(path.join(home, 'release'))) await pause(25);
if (how.err) process.stderr.write(how.err);
process.stdout.write(how.out ?? 'RESULT ' + JSON.stringify({ status: 'ok', summary: 'done ' + argv[0], named: [], artifact: null }) + '\\n');
process.exitCode = how.code ?? 0;
`);

// ---- the environment: nothing of the real machine is read or written ----

const scratchEnv = (dir) => ({
  HOME: dir, USERPROFILE: dir, TEMP: path.join(dir, 'tmp'), TMP: path.join(dir, 'tmp'), TMPDIR: path.join(dir, 'tmp'),
  ENGRAM_DATA_DIR: path.join(dir, 'engram'), KAIZEN_ENGRAM_BACKUP_DIR: path.join(dir, 'backups'), KAIZEN_ENGRAM_BIN: path.join(dir, 'no-engram'),
  KAIZEN_GUARD_HOME: path.join(dir, 'guard'), KAIZEN_GUARD_TEST: '1', KAIZEN_MEMCHECK_FAKE_FREE_GB: '8',
});
for (const name of ['KAIZEN_GUARD_PROCESS_TABLE', 'KAIZEN_MEMCHECK_FAKE_FREE_FILE', 'KAIZEN_ROOT']) delete process.env[name];
Object.assign(process.env, scratchEnv(path.join(ROOT, 'user')));
fs.mkdirSync(path.join(ROOT, 'user', 'tmp'), { recursive: true });

const { killOne, runDaily } = await import(pathToFileURL(RUNNER).href);

const started = [];
after(async () => {
  for (const child of started) child.kill('SIGKILL');
  // A process that was just ended can hold its folder for a moment.
  fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

// ---- helpers ----

let homes = 0;
const freshHome = (how) => {
  const home = path.join(ROOT, `home${++homes}`);
  fs.mkdirSync(path.join(home, 'tmp'), { recursive: true });
  if (how) put(path.join(home, 'how.json'), how);
  return home;
};
const envFor = (home, over = {}) => ({ ...process.env, ...scratchEnv(home), ...over });
const cli = (home, args = ['run'], over = {}) => spawnSync(process.execPath, [RUNNER, ...args, '--home', home], { encoding: 'utf8', env: envFor(home, over), timeout: 60000 });
const cliAsync = (home, args = ['run']) => {
  const child = spawn(process.execPath, [RUNNER, ...args, '--home', home], { env: envFor(home), stdio: ['ignore', 'pipe', 'pipe'] });
  started.push(child);
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const done = new Promise((resolve) => child.on('close', (status) => resolve({ status, stdout: out })));
  return { child, done };
};
const inProcess = async (home, over = {}) => {
  const lines = [];
  const r = await runDaily({ home, say: (line) => lines.push(line), ...over });
  return { ...r, out: lines.join('\n') };
};

const lines = (file) => (fs.existsSync(file) ? read(file).split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const ran = (home) => lines(path.join(home, 'ran.log'));
const kids = (home) => lines(path.join(home, 'kids.log'));
const runLines = (home) => lines(path.join(home, '.claude', 'kaizen', 'logs', 'runs.jsonl')).filter((l) => l.component === 'daily');
const lockFile = (home) => path.join(stateDir(home), 'runner.lock');
const lockOf = (home) => JSON.parse(read(lockFile(home)));
const locked = (home) => fs.existsSync(lockFile(home));
const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, ok, ms = 15000) => {
  for (const end = Date.now() + ms; !ok(); await pause(20)) assert.ok(Date.now() < end, `timed out waiting for ${what}`);
};
const age = (file, ms) => fs.utimesSync(file, new Date(Date.now() - ms), new Date(Date.now() - ms));

// A pid that no process has: of one that has already ended.
const deadHolder = () => ({ pid: spawnSync(process.execPath, ['-e', '']).pid, start: Date.now() - 3600000 });

// A process of the test that stands for the holder of a lock, with a child of its own when asked.
async function sleeper(t, { kid = false, kidMs = 30000 } = {}) {
  const code = `const { spawn } = require('node:child_process');
    const k = process.argv[1] === 'kid' ? spawn(process.execPath, ['-e', 'setTimeout(() => {}, ${kidMs})'], { detached: true, stdio: 'ignore', windowsHide: true, cwd: require('node:path').parse(process.execPath).root }) : null;
    k?.unref();
    console.log(k ? k.pid : 0);
    setTimeout(() => {}, 30000);`;
  const start = Date.now();
  const child = spawn(process.execPath, ['-e', code, kid ? 'kid' : 'none'], { stdio: ['ignore', 'pipe', 'ignore'] });
  started.push(child);
  t.after(() => child.kill('SIGKILL'));
  const kidPid = await new Promise((resolve) => child.stdout.once('data', (d) => resolve(Number(String(d).trim()))));
  return { pid: child.pid, start, kid: kidPid, running: () => child.exitCode === null && child.signalCode === null };
}

// A local time early in a day, so that eighteen hours later is still that day.
const NOW = new Date(2026, 5, 15, 0, 30, 0).getTime();
const HOUR = 3600000;
const at = (ms) => ({ now: () => ms });
const result = (id, over = {}) => ({ schema: 1, id, at: new Date().toISOString(), status: 'ok', summary: 'from before', named: [], artifact: null, ...over });

// ---- running the due jobs ----

test('a due job runs with no shell from the checkout, with its arguments and the home, and its result and run line are written', () => {
  const home = freshHome();
  const r = cli(home, ['run', '--job', 'F902']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const [seen] = ran(home);
  assert.deepEqual(seen.argv, ['F902', '--home', home]);
  assert.equal(fs.realpathSync(seen.cwd), CHECKOUT);
  const written = readResult(home, 'F902');
  assert.deepEqual({ ...written, at: undefined }, { schema: 1, id: 'F902', at: undefined, status: 'ok', summary: 'done F902', named: [], artifact: null });
  assert.ok(Math.abs(Date.parse(written.at) - Date.now()) < 60000);
  assert.equal(locked(home), false);
  const [line, ...more] = runLines(home);
  assert.equal(more.length, 0);
  assert.equal(line.verdict, 'ok');
  assert.ok(Number.isInteger(line.ms));
  assert.deepEqual(line.jobs.map(({ id, status }) => [id, status]), [['F902', 'ok']]);
  assert.ok(Number.isInteger(line.jobs[0].ms) && line.jobs[0].ms > 0);
});

test('the due jobs run one after another in table order, and waiting jobs and reports are not run', async () => {
  const home = freshHome();
  const file = tableFile('order', { F910: job('F910', { state: 'waits' }), F909: job('F909'), F908: job('F908'), F904: TABLE.F904 });
  const r = await inProcess(home, { tableFile: file });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(ran(home).map((x) => x.id), ['F909', 'F908']);
  assert.equal(readResult(home, 'F908').status, 'ok');
});

test('a job whose result is from today is not run, and --job runs it even so', async () => {
  const home = freshHome();
  const file = tableFile('one', { F902: job('F902') });
  writeResult(home, result('F902', { at: new Date(NOW).toISOString() }));
  const quiet = await inProcess(home, { tableFile: file, ...at(NOW + 18 * HOUR) });
  assert.equal(quiet.code, 0);
  assert.match(quiet.out, /nothing due/);
  assert.equal(ran(home).length, 0);
  assert.equal(runLines(home)[0].verdict, 'nothing-due');
  assert.equal(locked(home), false);
  const asked = await inProcess(home, { tableFile: file, only: 'F902', ...at(NOW + 18 * HOUR) });
  assert.equal(asked.code, 0, asked.out);
  assert.equal(ran(home).length, 1);
  const next = freshHome();
  writeResult(next, result('F902', { at: new Date(NOW).toISOString() }));
  await inProcess(next, { tableFile: file, ...at(NOW + 24 * HOUR) });
  assert.equal(ran(next).length, 1);
});

test('a failed job is tried again after 6 hours, the third failure of a day not until the next day', async () => {
  const home = freshHome({ F902: { code: 3 } });
  const file = tableFile('retry', { F902: job('F902') });
  const run = (hours) => inProcess(home, { tableFile: file, ...at(NOW + hours * HOUR) });
  assert.equal((await run(0)).code, 1);
  assert.equal(readResult(home, 'F902').failedToday, 1);
  await run(5);
  assert.equal(ran(home).length, 1);
  await run(6);
  await run(12);
  assert.equal(ran(home).length, 3);
  assert.equal(readResult(home, 'F902').failedToday, 3);
  assert.equal((await run(18)).code, 0);
  assert.equal(ran(home).length, 3);
  await run(24);
  assert.equal(ran(home).length, 4);
  assert.equal(readResult(home, 'F902').failedToday, 1);
});

test('an unknown, waiting or report id and a bad command line are usage errors with exit 2', () => {
  for (const id of ['F999', 'F903', 'F904', 'toString']) {
    const home = freshHome();
    const r = cli(home, ['run', '--job', id]);
    assert.equal(r.status, 2, id);
    assert.match(r.stderr, /usage|not a built job/);
    assert.equal(ran(home).length, 0);
    assert.equal(runLines(home)[0].verdict, 'usage');
  }
  for (const args of [[], ['walk'], ['run', '--job'], ['run', '--what']]) {
    const home = freshHome();
    const r = spawnSync(process.execPath, [RUNNER, ...args], { encoding: 'utf8', env: envFor(home) });
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, /usage: node tools\/daily\/daily\.mjs run/);
  }
});

test('without --home the user home is used, and the jobs keep the guard home of the caller', () => {
  const home = freshHome();
  const r = spawnSync(process.execPath, [RUNNER, 'run', '--job', 'F902'], { encoding: 'utf8', env: envFor(home) });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(ran(home)[0].guardHome, path.join(home, 'guard'));
  assert.equal(runLines(home).length, 1);
  assert.equal(fs.existsSync(path.join(home, 'guard', 'logs')), false);
});

// ---- what a job says ----

const say = (o) => `RESULT ${JSON.stringify(o)}\n`;
const whole = { status: 'found', summary: 'two things', named: ['a', 'b'], artifact: 'x.txt' };

test('a found result is kept as given, after other output, and the job cannot set the other fields', async () => {
  const home = freshHome({ F902: { out: `working\n${say({ ...whole, id: 'F901', at: '2000-01-01T00:00:00Z', failedToday: 9, extra: 1 })}\n` } });
  const r = await inProcess(home, { only: 'F902', ...at(NOW) });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(readResult(home, 'F902'), { schema: 1, id: 'F902', at: new Date(NOW).toISOString(), ...whole });
  assert.ok(Number.isInteger(runLines(home)[0].jobs[0].ms));
});

test('a job that says it failed is failed with its own summary', async () => {
  const home = freshHome({ F902: { out: say({ status: 'failed', summary: 'no folder', named: [], artifact: null }) } });
  const r = await inProcess(home, { only: 'F902' });
  assert.equal(r.code, 1);
  assert.equal(readResult(home, 'F902').summary, 'no folder');
  assert.equal(runLines(home)[0].verdict, 'failed');
});

test('a non-zero exit, no RESULT line or an invalid one is failed with a fixed summary and no program output', async () => {
  const cases = [
    { code: 1, out: say(whole) },
    { out: '' },
    { out: 'secret-word\n' },
    { out: `${say(whole)}secret-word\n` },
    { out: 'RESULT {secret-word\n' },
    { out: 'RESULT null\n' },
    { out: say({ ...whole, status: 'secret-word' }) },
    { out: say({ ...whole, named: undefined }) },
    { out: say({ ...whole, summary: 7 }) },
  ];
  for (const how of cases) {
    const home = freshHome({ F902: { ...how, err: 'secret-word' } });
    const r = await inProcess(home, { only: 'F902' });
    const written = readResult(home, 'F902');
    assert.equal(r.code, 1, JSON.stringify(how));
    assert.equal(written.status, 'failed', JSON.stringify(how));
    assert.match(written.summary, how.code ? /^the job ended with an error$/ : /^no valid RESULT line$/);
    assert.ok(!read(path.join(stateDir(home), 'F902.json')).includes('secret-word'));
    assert.ok(!r.out.includes('secret-word'));
  }
});

test('a script outside tools/daily, a missing one and a bad table entry are failed and not run', async () => {
  const home = freshHome();
  const file = tableFile('outside', {
    F905: job('F905', { command: ['checks/schedule.mjs'] }),
    F906: job('F906', { command: ['tools/daily/../../checks/schedule.mjs'] }),
    F907: job('F907', { command: ['tools/daily/nope.mjs'] }),
    F911: job('F911', { command: undefined }),
    F912: job('F912', { limitSeconds: undefined }),
    F902: job('F902'),
  });
  const r = await inProcess(home, { tableFile: file });
  assert.equal(r.code, 1);
  assert.equal(readResult(home, 'F905').summary, 'the command is not under tools/daily/');
  assert.equal(readResult(home, 'F906').summary, 'the command is not under tools/daily/');
  assert.equal(readResult(home, 'F907').summary, 'the job script is missing');
  assert.equal(readResult(home, 'F911').summary, 'a bad table entry');
  assert.equal(readResult(home, 'F912').summary, 'a bad table entry');
  assert.deepEqual(ran(home).map((x) => x.id), ['F902']);
});

test('a job that cannot be started is failed', async () => {
  const home = freshHome();
  const r = await inProcess(home, { only: 'F902', spawnJob: (cmd, args, options) => spawn(path.join(home, 'no-such-program'), args, options) });
  assert.equal(r.code, 1, r.out);
  assert.equal(readResult(home, 'F902').summary, 'the job could not be started');
  assert.equal(locked(home), false);
});

test('a job whose output cannot be read is failed', async () => {
  const home = freshHome({ F902: { sleep: 500 } });
  const spawnJob = (...args) => {
    const child = spawn(...args);
    setImmediate(() => child.stdout.destroy(new Error('broken pipe')));
    return child;
  };
  const r = await inProcess(home, { only: 'F902', spawnJob });
  assert.equal(r.code, 1, r.out);
  assert.equal(readResult(home, 'F902').status, 'failed');
});

test('a process the job left holding its output does not hold the runner', async () => {
  const home = freshHome({ F902: { linger: 6000 } });
  const from = Date.now();
  const r = await inProcess(home, { only: 'F902' });
  assert.ok(Date.now() - from < 4000, `took ${Date.now() - from} ms`);
  assert.equal(r.code, 0, r.out);
  assert.equal(readResult(home, 'F902').status, 'ok');
});

// ---- memory ----

test('it does not start under 2 GB of free memory and says so; at 2 GB it starts', () => {
  const low = freshHome();
  const r = cli(low, ['run'], { KAIZEN_MEMCHECK_FAKE_FREE_GB: '1.9' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /low memory: 1\.9 GB free, needs 2 GB/);
  assert.equal(ran(low).length, 0);
  assert.equal(locked(low), false);
  assert.equal(runLines(low)[0].verdict, 'low-memory');
  const enough = freshHome();
  assert.equal(cli(enough, ['run', '--job', 'F902'], { KAIZEN_MEMCHECK_FAKE_FREE_GB: '2' }).status, 0);
  assert.equal(ran(enough).length, 1);
});

test('memory that cannot be measured starts nothing and is not read as success', () => {
  const home = freshHome();
  const r = cli(home, ['run'], { KAIZEN_MEMCHECK_FAKE_FREE_GB: 'error' });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /cannot measure free memory/);
  assert.equal(ran(home).length, 0);
  assert.equal(locked(home), false);
  assert.equal(runLines(home)[0].verdict, 'memory-unknown');
});

// ---- the time limit ----

test('a job over its limit has its whole tree ended, is failed, and the next job runs', () => {
  const home = freshHome({ F901: { child: true, hold: true } });
  const r = cli(home);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const [first, second] = ran(home);
  assert.deepEqual([first.id, second?.id], ['F901', 'F902']);
  assert.equal(kids(home).length, 1);
  assert.equal(alive(first.pid), false);
  assert.equal(alive(kids(home)[0]), false);
  assert.equal(locked(home), false);
  const written = readResult(home, 'F901');
  assert.equal(written.status, 'failed');
  assert.equal(written.summary, 'passed its limit of 2 s');
  assert.equal(written.failedToday, 1);
  assert.equal(runLines(home)[0].verdict, 'failed');
});

test('what the job started is found in the process table and ended, one process at a time', async () => {
  const home = freshHome({ F901: { child: true, hold: true } });
  const asked = [];
  // Ends one process only, and only one the job noted as its own: what it started has to be found by the runner.
  const kill = (pid) => {
    asked.push(pid);
    if (pid === ran(home)[0]?.pid || kids(home).includes(pid)) process.kill(pid, 'SIGKILL');
  };
  const r = await inProcess(home, { only: 'F901', kill });
  assert.equal(r.code, 1, r.out);
  // Windows can give the job a console process of its own, which is under it too.
  for (const pid of [ran(home)[0].pid, ...kids(home)]) assert.ok(asked.includes(pid), `${pid} was not asked to end`);
  assert.equal(alive(kids(home)[0]), false);
  assert.equal(locked(home), false);
});

test('a row older than the job under its pid is never asked to end; what the job started is, two levels deep, at the first look', async (t) => {
  const home = freshHome({ F901: { child: true, deep: true, hold: true } });
  // Not of the job: the table below shows it under the pid of the job, made before the job was, as an orphan of an earlier
  // owner of that pid would be.
  const older = await sleeper(t);
  let child;
  const spawnJob = (...args) => (child = spawn(...args));
  t.after(() => child?.kill('SIGKILL'));
  // Only the first look reads the table: what it shows has to be ended without another.
  let reads = 0;
  const readTable = () => {
    if (reads++) return null;
    const rows = readProcessTable();
    rows.set(older.pid, { ppid: child.pid, name: 'node.exe', created: rows.get(child.pid).created - 60000 });
    return rows;
  };
  const asked = [];
  const kill = (pid) => {
    asked.push(pid);
    if (pid === child.pid || kids(home).includes(pid)) process.kill(pid, 'SIGKILL');
  };
  const r = await inProcess(home, { only: 'F901', spawnJob, readTable, kill, killWaitMs: 100 });
  assert.equal(r.code, 1, r.out);
  assert.equal(kids(home).length, 2);
  for (const pid of [child.pid, ...kids(home)]) assert.ok(asked.includes(pid), `${pid} was not asked to end`);
  assert.equal(asked.includes(older.pid), false);
  assert.equal(older.running(), true);
  await until('what the job started to end', () => !kids(home).some(alive));
});

test('the kill of the runner ends the one process it is given, not what that one started', async (t) => {
  const parent = await sleeper(t, { kid: true, kidMs: 5000 });
  killOne(parent.pid);
  await until('the process to end', () => !parent.running());
  await pause(500);
  assert.equal(alive(parent.kid), true);
});

test('a tree that does not end is failed, stops the run and leaves the lock naming what is left; the next run ends it', async (t) => {
  const home = freshHome({ F901: { hold: true } });
  let child;
  const spawnJob = (...args) => (child = spawn(...args));
  t.after(() => child?.kill('SIGKILL'));
  const r = await inProcess(home, { spawnJob, kill: () => {}, killWaitMs: 100 });
  assert.equal(r.code, 1, r.out);
  assert.equal(readResult(home, 'F901').summary, 'passed its limit of 2 s');
  assert.equal(readResult(home, 'F902'), null);
  assert.equal(ran(home).length, 1);
  assert.equal(lockOf(home).job.id, 'F901');
  assert.ok(lockOf(home).job.left.some((p) => p.pid === child.pid));
  const [line] = runLines(home);
  assert.equal(line.verdict, 'left-running');
  assert.equal(line.jobs[0].status, 'failed');
  // The runner of that lock is this test process. A runner that ran on its own has ended by now.
  put(lockFile(home), { ...lockOf(home), runner: deadHolder() });
  const next = await inProcess(home, { only: 'F902' });
  assert.equal(next.code, 0, next.out);
  await until('the left process to end', () => child.exitCode !== null || child.signalCode !== null);
  assert.equal(readResult(home, 'F902').status, 'ok');
  assert.equal(locked(home), false);
});

test('with no process table only the job is ended, the whole wait is used, and the lock and the failure stay', async (t) => {
  const home = freshHome({ F901: { hold: true } });
  let child;
  const spawnJob = (...args) => (child = spawn(...args));
  t.after(() => child?.kill('SIGKILL'));
  const asked = [];
  const kill = (pid) => {
    asked.push(pid);
    if (pid === child.pid) child.kill('SIGKILL');
  };
  let reads = 0;
  const readTable = () => { reads++; return null; };
  const from = Date.now();
  const r = await inProcess(home, { spawnJob, readTable, kill, killWaitMs: 1000 });
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(asked, [child.pid]);
  assert.ok(reads > 2 && Date.now() - from >= 3000, `${reads} reads`);
  assert.equal(readResult(home, 'F901').status, 'failed');
  assert.deepEqual(lockOf(home).job.left.map((p) => p.pid), [child.pid]);
});

test('a process whose creation time is hidden is not shown to be the job: it is not ended and keeps the lock', async (t) => {
  const home = freshHome();
  const other = await sleeper(t);
  lock(home, deadHolder(), holds(other, 1));
  await pause(Math.max(0, other.start + 1100 - Date.now()));
  const asked = [];
  const readTable = () => new Map([[other.pid, { ppid: process.pid, name: 'node.exe', created: NaN }]]);
  const r = await inProcess(home, { only: 'F902', readTable, kill: (pid) => asked.push(pid), killWaitMs: 100 });
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(asked, []);
  assert.deepEqual(lockOf(home).job.left.map((p) => p.pid), [other.pid]);
  assert.equal(ran(home).length, 0);
});

test('the pid of a job whose exit was seen is not ended again, whatever process the table shows with it', async (t) => {
  const home = freshHome({ F901: { hold: true } });
  let child;
  const spawnJob = (...args) => (child = spawn(...args));
  t.after(() => child?.kill('SIGKILL'));
  const asked = [];
  // The first read fails, so the start of the job is never read; then the pid belongs to a process made just now.
  let reads = 0;
  const readTable = () => (reads++ ? new Map([[child.pid, { ppid: 1, name: 'other.exe', created: Date.now() }]]) : null);
  const kill = (pid) => {
    asked.push(pid);
    if (pid === child.pid) child.kill('SIGKILL');
  };
  const r = await inProcess(home, { only: 'F901', spawnJob, readTable, kill, killWaitMs: 1000 });
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(asked, [child.pid]);
  assert.equal(locked(home), false);
});

test('a runner killed in the middle of a job leaves no new result, and its dead lock does not stop the next run', async () => {
  const home = freshHome({ F902: { sleep: 3000 } });
  const { child, done } = cliAsync(home, ['run', '--job', 'F902']);
  await until('the job to start', () => ran(home).length === 1);
  await until('the job in the lock', () => lockOf(home).job !== null);
  assert.deepEqual([lockOf(home).runner.pid, lockOf(home).job.id, lockOf(home).job.pid, lockOf(home).job.limit], [child.pid, 'F902', ran(home)[0].pid, 30]);
  child.kill('SIGKILL');
  await done;
  assert.equal(readResult(home, 'F902'), null);
  assert.equal(locked(home), true);
  // Windows ends the job with its runner; elsewhere it runs to its own end.
  await until('the job to end', () => !alive(ran(home)[0].pid));
  put(path.join(home, 'how.json'), {});
  const next = cli(home, ['run', '--job', 'F902']);
  assert.equal(next.status, 0, next.stdout + next.stderr);
  assert.equal(readResult(home, 'F902').status, 'ok');
  assert.equal(locked(home), false);
});

// ---- the lock ----

const lock = (home, runner, holds = null) => put(lockFile(home), { runner: { pid: runner.pid, start: runner.start }, job: holds });
const holds = (p, limit) => ({ id: 'F901', pid: p.pid, start: p.start, limit });

test('the lock of a live runner is never taken over', async (t) => {
  const home = freshHome();
  lock(home, await sleeper(t));
  const before = read(lockFile(home));
  const r = cli(home, ['run', '--job', 'F902']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /already running/);
  assert.equal(read(lockFile(home)), before);
  assert.equal(ran(home).length, 0);
  assert.equal(runLines(home)[0].verdict, 'already-running');
});

test('a dead runner whose job is alive inside its limit is already running', async (t) => {
  const home = freshHome();
  const running = await sleeper(t);
  lock(home, deadHolder(), holds(running, 600));
  const before = read(lockFile(home));
  const r = cli(home, ['run', '--job', 'F902']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /already running/);
  assert.equal(running.running(), true);
  assert.equal(read(lockFile(home)), before);
});

test('a dead runner whose job is past its limit: the job and what it started are ended, then the lock is taken', async (t) => {
  const home = freshHome();
  const running = await sleeper(t, { kid: true });
  lock(home, deadHolder(), holds(running, 1));
  await pause(Math.max(0, running.start + 1100 - Date.now()));
  const r = cli(home, ['run', '--job', 'F902']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  await until('the job to end', () => !running.running());
  assert.equal(alive(running.kid), false);
  assert.equal(readResult(home, 'F902').status, 'ok');
  assert.equal(readResult(home, 'F901'), null);
  assert.equal(locked(home), false);
});

test('a lock whose process numbers were reused is taken over, and the process that has them now is not ended', async (t) => {
  const home = freshHome();
  const other = await sleeper(t);
  const reused = { pid: other.pid, start: other.start - 60000 };
  lock(home, reused, holds(reused, 1));
  const r = cli(home, ['run', '--job', 'F902']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(readResult(home, 'F902').status, 'ok');
  assert.equal(other.running(), true);
});

test('a process table that cannot be read means alive, and nothing is ended', async (t) => {
  const home = freshHome();
  const other = await sleeper(t);
  const reused = { pid: other.pid, start: other.start - 60000 };
  lock(home, deadHolder(), holds(reused, 1));
  const r = cli(home, ['run', '--job', 'F902'], { KAIZEN_GUARD_PROCESS_TABLE: path.join(home, 'no-table.json') });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /already running/);
  assert.equal(other.running(), true);
  assert.equal(ran(home).length, 0);
});

test('a torn lock counts as held until it is older than 1 minute', () => {
  for (const text of ['', '{"runner":', '{"runner":{"pid":"x"},"job":null}']) {
    const home = freshHome();
    put(lockFile(home), text);
    age(lockFile(home), 50000);
    assert.match(cli(home, ['run', '--job', 'F902']).stdout, /already running/, text);
    assert.equal(read(lockFile(home)), text);
    age(lockFile(home), 70000);
    const r = cli(home, ['run', '--job', 'F902']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(ran(home).length, 1);
    assert.equal(locked(home), false);
  }
});

test('two runners started together on a dead lock: only one takes it', async () => {
  const home = freshHome({ F902: { hold: true } });
  lock(home, deadHolder());
  const two = [cliAsync(home, ['run', '--job', 'F902']), cliAsync(home, ['run', '--job', 'F902'])];
  // The one that got the lock is held by its job until the release file, so the first to end is the other.
  const first = await Promise.race(two.map((x) => x.done));
  put(path.join(home, 'release'), '');
  const both = await Promise.all(two.map((x) => x.done));
  assert.match(first.stdout, /already running/);
  assert.equal(both.filter((x) => /already running/.test(x.stdout)).length, 1, both.map((x) => x.stdout).join('|'));
  assert.deepEqual(both.map((x) => x.status), [0, 0]);
  assert.equal(ran(home).length, 1);
  assert.deepEqual(runLines(home).map((l) => l.verdict).sort(), ['already-running', 'ok']);
  assert.equal(locked(home), false);
});

test('a dead lock that was replaced before the takeover is not removed', async (t) => {
  const home = freshHome();
  const winner = await sleeper(t);
  lock(home, deadHolder());
  const r = await inProcess(home, { only: 'F902', beforeTakeover: () => lock(home, winner) });
  assert.match(r.out, /already running/);
  assert.equal(lockOf(home).runner.pid, winner.pid);
  assert.equal(ran(home).length, 0);
});

test('a dead lock is left alone while another runner is taking it over; an abandoned takeover is cleared', async () => {
  const home = freshHome();
  lock(home, deadHolder());
  const before = read(lockFile(home));
  const guard = `${lockFile(home)}.takeover`;
  put(guard, '');
  const held = await inProcess(home, { only: 'F902' });
  assert.match(held.out, /already running/);
  assert.equal(read(lockFile(home)), before);
  age(guard, 60000);
  const r = await inProcess(home, { only: 'F902' });
  assert.equal(r.code, 0, r.out);
  assert.equal(ran(home).length, 1);
  assert.equal(fs.existsSync(guard), false);
});

// ---- every read and write fails once, and a failure is never read as success ----

test('a table that cannot be read is an error', async () => {
  const home = freshHome();
  const r = await inProcess(home, { tableFile: path.join(home, 'no-table.json') });
  assert.equal(r.code, 1);
  assert.equal(runLines(home)[0].verdict, 'error');
});

test('a state folder that cannot be made is an error and runs nothing', () => {
  const home = freshHome();
  put(path.dirname(stateDir(home)), 'a file');
  const r = cli(home, ['run', '--job', 'F902']);
  assert.equal(r.status, 1);
  assert.equal(ran(home).length, 0);
  assert.equal(runLines(home)[0].verdict, 'error');
});

test('a lock that cannot be read is an error and runs nothing', () => {
  const home = freshHome();
  fs.mkdirSync(lockFile(home), { recursive: true });
  const r = cli(home, ['run', '--job', 'F902']);
  assert.equal(r.status, 1, r.stdout);
  assert.equal(ran(home).length, 0);
  assert.equal(runLines(home)[0].verdict, 'error');
});

test('a lock that cannot be made is an error and runs nothing', async (t) => {
  for (const code of ['ENOSPC', 'EPERM']) {
    const home = freshHome();
    const write = fs.writeFileSync;
    const broken = mock.method(fs, 'writeFileSync', (file, ...rest) => {
      if (file === lockFile(home)) throw Object.assign(new Error(`${code}: the lock`), { code });
      return write(file, ...rest);
    });
    t.after(() => broken.mock.restore());
    const r = await inProcess(home, { only: 'F902' });
    broken.mock.restore();
    assert.equal(r.code, 1, r.out);
    assert.equal(r.verdict, 'error');
    assert.equal(ran(home).length, 0);
  }
});

test('a dead lock that cannot be rewritten is an error and runs nothing', async () => {
  const home = freshHome();
  lock(home, deadHolder());
  fs.mkdirSync(`${lockFile(home)}.${process.pid}.tmp`);
  const r = await inProcess(home, { only: 'F902' });
  assert.equal(r.code, 1, r.out);
  assert.equal(ran(home).length, 0);
});

test('an abandoned takeover that cannot be removed is an error', async () => {
  const home = freshHome();
  lock(home, deadHolder());
  const guard = `${lockFile(home)}.takeover`;
  fs.mkdirSync(guard);
  age(guard, 60000);
  const r = await inProcess(home, { only: 'F902' });
  assert.equal(r.code, 1, r.out);
  assert.equal(ran(home).length, 0);
});

test('a job that cannot be put in the lock is ended and failed', async (t) => {
  const home = freshHome({ F902: { hold: true } });
  let child;
  const spawnJob = (...args) => (child = spawn(...args));
  t.after(() => child?.kill('SIGKILL'));
  fs.mkdirSync(`${lockFile(home)}.${process.pid}.tmp`, { recursive: true });
  const r = await inProcess(home, { only: 'F902', spawnJob });
  assert.equal(r.code, 1, r.out);
  await until('the job to end', () => child.exitCode !== null || child.signalCode !== null);
  assert.equal(readResult(home, 'F902').summary, 'the job could not be recorded in the lock');
});

test('a lock that cannot be written or released after a job is an error', () => {
  const home = freshHome({ F902: { breakLock: true } });
  const r = cli(home, ['run', '--job', 'F902']);
  assert.equal(r.status, 1, r.stdout);
  assert.equal(runLines(home)[0].verdict, 'error');
});

test('a result that cannot be written fails the run', () => {
  const home = freshHome();
  fs.mkdirSync(path.join(stateDir(home), 'F902.json'), { recursive: true });
  const r = cli(home, ['run', '--job', 'F902']);
  assert.equal(r.status, 1, r.stdout);
  assert.equal(ran(home).length, 1);
  assert.match(r.stdout, /F902.*could not be written/);
  assert.equal(runLines(home)[0].verdict, 'failed');
  assert.equal(locked(home), false);
});

test('a damaged earlier result makes the job due', () => {
  const home = freshHome();
  put(path.join(stateDir(home), 'F902.json'), '{');
  const r = cli(home);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(readResult(home, 'F902').status, 'ok');
});

test('a run log that cannot be written is noted and changes no job', () => {
  const home = freshHome();
  put(path.join(home, '.claude', 'kaizen', 'logs'), 'a file');
  const r = cli(home, ['run', '--job', 'F902']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /cannot write the run log/);
  assert.equal(readResult(home, 'F902').status, 'ok');
});
