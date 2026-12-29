// The daily runner, on one scratch checkout with a fixture table and fixture jobs, and a scratch home per test.
// The only processes ever ended are the ones a test started and what those started. A fixture process stays until the test that
// made it takes its marker file away, far longer than any wait here or of the runner, so none passes for one that was ended.
import { test, after, afterEach, mock } from 'node:test';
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

// What keeps a fixture process: `node -e` with the marker file as its first argument.
const STAY_MS = 900000;
const STAY = `setInterval(() => { if (!require('node:fs').existsSync(process.argv[1])) process.exit(); }, 200); setTimeout(() => process.exit(), ${STAY_MS});`;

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
const marker = path.join(home, 'stay');
setInterval(() => { if (!fs.existsSync(marker)) process.exit(9); }, 200).unref();
setTimeout(() => process.exit(9), ${STAY_MS}).unref();
if (how.child) {
  const stay = ${JSON.stringify(STAY)};
  const options = "{ detached: true, stdio: 'ignore', windowsHide: true }";
  const deeper = "const c = require('node:child_process').spawn(process.execPath, ['-e', " + JSON.stringify(stay) + ", process.argv[1]], " + options + "); c.unref();"
    + "require('node:fs').appendFileSync(process.argv[2], c.pid + String.fromCharCode(10)); " + stay;
  const child = spawn(process.execPath, how.deep ? ['-e', deeper, marker, path.join(home, 'kids.log')] : ['-e', stay, marker], { detached: true, stdio: 'ignore', windowsHide: true, cwd: path.parse(process.execPath).root });
  child.unref();
  note('kids.log', child.pid);
}
if (how.linger) spawn(process.execPath, ['-e', 'setTimeout(() => {}, ' + how.linger + ')'], { detached: true, stdio: ['ignore', 'inherit', 'ignore'], windowsHide: true }).unref();
if (how.breakLock) {
  const lock = path.join(home, '.claude', 'kaizen', 'state', 'schedule', 'runner.lock');
  fs.rmSync(lock);
  fs.mkdirSync(lock);
}
note('ran.log', { id: argv[0], argv, cwd: process.cwd(), guardHome: process.env.KAIZEN_GUARD_HOME ?? null, pid: process.pid, git: Object.keys(process.env).filter((k) => /^GIT_/i.test(k)) });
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

// The marker files of the fixtures of the test that runs.
let markers = [];
const staying = (file) => {
  put(file, '');
  markers.push(file);
  return file;
};
afterEach(() => {
  for (const file of markers) fs.rmSync(file, { force: true });
  markers = [];
});

let homes = 0;
const freshHome = (how) => {
  const home = path.join(ROOT, `home${++homes}`);
  fs.mkdirSync(path.join(home, 'tmp'), { recursive: true });
  staying(path.join(home, 'stay'));
  if (how) put(path.join(home, 'how.json'), how);
  return home;
};
const envFor = (home, over = {}) => ({ ...process.env, ...scratchEnv(home), ...over });
const cli = (home, args = ['run'], over = {}, flags = []) => spawnSync(process.execPath, [...flags, RUNNER, ...args, '--home', home], { encoding: 'utf8', env: envFor(home, over), timeout: 60000 });
const cliAsync = (home, args = ['run'], flags = []) => {
  const child = spawn(process.execPath, [...flags, RUNNER, ...args, '--home', home], { env: envFor(home), stdio: ['ignore', 'pipe', 'pipe'] });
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
// Blocks until the job has noted itself in ran.log and `n` processes it started in kids.log. A start of a job that returns
// only then has its limit counted from there, so a slow machine cannot end the job before what it starts is there. Its text
// is also written into a preload, so it uses only what it is given.
function jobWritten(fs, home, n) {
  const idle = new Int32Array(new SharedArrayBuffer(4));
  const noted = (file) => { try { return fs.readFileSync(`${home}/${file}`, 'utf8').split('\n').length - 1; } catch { return 0; } };
  for (const end = Date.now() + 15000; (noted('ran.log') < 1 || noted('kids.log') < n) && Date.now() < end;) Atomics.wait(idle, 0, 0, 20);
}
// The node flags of a runner of its own whose start of the job F901 waits in the same way.
const heldStart = (home, n) => {
  const file = path.join(home, 'held.mjs');
  put(file, `import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const jobWritten = ${jobWritten};
const spawn = cp.spawn;
cp.spawn = (command, args, options) => {
  const child = spawn(command, args, options);
  if (args.includes('F901')) jobWritten(fs, ${JSON.stringify(home)}, ${n});
  return child;
};
syncBuiltinESMExports();
`);
  return ['--import', pathToFileURL(file).href];
};
const age = (file, ms) => fs.utimesSync(file, new Date(Date.now() - ms), new Date(Date.now() - ms));
// A made-up table of processes the test started: each is in it while it is alive.
const tableOf = (procs) => () => new Map(procs().filter((p) => alive(p.pid)).map((p) => [p.pid, { ppid: p.ppid, name: 'node.exe', created: p.created }]));
// What a runner of its own reads as the process table, for a step where nothing real has to be ended.
const tableFileOf = (home, rows) => {
  put(path.join(home, 'table.json'), rows);
  return { KAIZEN_GUARD_PROCESS_TABLE: path.join(home, 'table.json') };
};
// The real table can take longer than one read may, on a busy machine. A step that needs it starts after a read has worked; a
// run that still could not read it says `already running` and changes nothing, so it is run again.
const readable = () => until('a read of the process table', () => readProcessTable() !== null, 180000);
const cliReading = async (home, args) => {
  await readable();
  let r;
  await until('a run that could read the process table', () => !/already running/.test((r = cli(home, args)).stdout), 180000);
  return r;
};

// A pid that no process has or is given: above the largest Linux gives out and far above those of Windows. The pid of a
// process that has just ended can be given to a new one at once.
const GONE = 4999999;
const deadHolder = () => ({ pid: GONE, start: Date.now() - 3600000 });

// A process of the test that stands for the holder of a lock, with a child of its own when asked.
async function sleeper(t, { kid = false } = {}) {
  const code = `const { spawn } = require('node:child_process');
    const k = process.argv[2] === 'kid' ? spawn(process.execPath, ['-e', ${JSON.stringify(STAY)}, process.argv[1]], { detached: true, stdio: 'ignore', windowsHide: true, cwd: require('node:path').parse(process.execPath).root }) : null;
    k?.unref();
    console.log(k ? k.pid : 0);
    ${STAY}`;
  const marker = staying(path.join(ROOT, `sleeper${++homes}`));
  const start = Date.now();
  const child = spawn(process.execPath, ['-e', code, marker, kid ? 'kid' : 'none'], { stdio: ['ignore', 'pipe', 'ignore'] });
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

test('a job is given none of the repository variables of the session, and keeps the git settings', () => {
  const home = freshHome();
  const settings = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: 'false' };
  const other = path.join(home, 'other', '.git');
  const r = cli(home, ['run', '--job', 'F902'], { GIT_DIR: other, GIT_INDEX_FILE: path.join(other, 'index'), git_work_tree: home, Git_Common_Dir: other, ...settings });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const [{ git }] = ran(home);
  assert.deepEqual(git.filter((k) => !/^GIT_CONFIG/i.test(k)), []);
  assert.deepEqual(Object.keys(settings).filter((k) => !git.includes(k)), []);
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

test('a job over its limit has its whole tree ended, is failed, and the next job runs', async () => {
  const home = freshHome({ F901: { child: true, hold: true } });
  await readable();
  const r = cli(home, ['run'], {}, heldStart(home, 1));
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

test('what the job started is found in the process table and ended, one process at a time', async (t) => {
  const home = freshHome({ F901: { child: true, hold: true } });
  const asked = [];
  // Ends one process only, and only one the job noted as its own: what it started has to be found by the runner.
  const kill = (pid) => {
    asked.push(pid);
    if (pid === ran(home)[0]?.pid || kids(home).includes(pid)) process.kill(pid, 'SIGKILL');
  };
  let child;
  let made;
  const spawnJob = (...args) => {
    made = Date.now();
    return (child = spawn(...args));
  };
  t.after(() => child?.kill('SIGKILL'));
  const readTable = tableOf(() => [{ pid: child.pid, ppid: process.pid, created: made }, ...kids(home).map((pid) => ({ pid, ppid: child.pid, created: made + 1 }))]);
  const r = await inProcess(home, { only: 'F901', spawnJob, readTable, kill });
  assert.equal(r.code, 1, r.out);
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
  let made;
  const spawnJob = (...args) => {
    made = Date.now();
    child = spawn(...args);
    jobWritten(fs, home, 2);
    return child;
  };
  t.after(() => child?.kill('SIGKILL'));
  const rows = tableOf(() => [
    { pid: child.pid, ppid: process.pid, created: made },
    { pid: kids(home)[0], ppid: child.pid, created: made + 1 },
    { pid: kids(home)[1], ppid: kids(home)[0], created: made + 2 },
    { pid: older.pid, ppid: child.pid, created: made - 60000 },
  ]);
  // Only the first look reads the table: what it shows has to be ended without another.
  let reads = 0;
  const readTable = () => (reads++ ? null : rows());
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
  const parent = await sleeper(t, { kid: true });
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
  let made;
  const readTable = tableOf(() => [{ pid: child.pid, ppid: process.pid, created: (made ??= Date.now()) }]);
  const r = await inProcess(home, { spawnJob, readTable, kill: () => {}, killWaitMs: 100 });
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
  const next = await inProcess(home, { only: 'F902', readTable });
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
  const next = cli(home, ['run', '--job', 'F902'], tableFileOf(home, []));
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
  const r = await cliReading(home, ['run', '--job', 'F902']);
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
  const r = cli(home, ['run', '--job', 'F902'], tableFileOf(home, [{ pid: other.pid, ppid: process.pid, name: 'node.exe', created: new Date(other.start).toISOString() }]));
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

// ---- made-up process tables ----

// Pids no machine gives out. A row stays until it is asked to end, unless it is one that does not end: nothing real is asked
// about or ended.
const FAKE = 4000000;
const madeUp = (rows, { stays = [] } = {}) => {
  const table = new Map(rows.map(([pid, ppid, created]) => [pid, { ppid, name: 'node.exe', created }]));
  const asked = [];
  const kill = (pid) => {
    asked.push(pid);
    if (!stays.includes(pid)) table.delete(pid);
  };
  return { table, asked, kill, readTable: () => new Map(table) };
};
// A job as the runner writes it in the lock, made `ago` milliseconds before now.
const jobAt = (ago, over = {}) => {
  const start = Date.now() - ago;
  return { id: 'F901', pid: FAKE, start, after: start + 100, limit: 1, ...over };
};
const next = async (home, world, over = {}) => inProcess(home, { only: 'F902', readTable: world.readTable, kill: world.kill, killWaitMs: 100, ...over });
// The next run on the lock a dead runner left.
const takeover = async (held, rows, options = {}) => {
  const home = freshHome();
  lock(home, deadHolder(), held);
  const world = madeUp(rows, options);
  return { home, ...world, r: await next(home, world) };
};
const failOn = (t, method, matches, code, nth = 1) => {
  const real = fs[method];
  let calls = 0;
  const broken = mock.method(fs, method, (...args) => {
    if (matches(...args) && ++calls === nth) throw Object.assign(new Error(`${code}: made to fail`), { code });
    return real(...args);
  });
  t.after(() => broken.mock.restore());
  return broken;
};

test('what a dead runner left of a job is found under its dead pid and ended, then the lock is free', async () => {
  const held = jobAt(3600000);
  const t = await takeover(held, [[FAKE + 1, FAKE, held.start + 500], [FAKE + 2, FAKE + 1, held.start + 600]]);
  assert.equal(t.r.code, 0, t.r.out);
  assert.deepEqual(t.asked.sort(), [FAKE + 1, FAKE + 2]);
  assert.equal(ran(t.home).length, 1);
  assert.equal(locked(t.home), false);
});

test('a dead job with something of it alive inside its limit is already running', async () => {
  const held = jobAt(1000, { limit: 600 });
  const t = await takeover(held, [[FAKE + 1, FAKE, held.start + 500]]);
  assert.match(t.r.out, /already running/);
  assert.deepEqual(t.asked, []);
  assert.deepEqual(lockOf(t.home).job, held);
  assert.equal(ran(t.home).length, 0);
});

test('what descends from a process the lock names is found, though that process is dead', async () => {
  const held = jobAt(3600000);
  held.left = [{ pid: FAKE, start: held.start + 50, exact: true }, { pid: FAKE + 1, start: held.start + 200, exact: true }];
  const t = await takeover(held, [[FAKE + 3, FAKE + 1, held.start + 900]]);
  assert.equal(t.r.code, 0, t.r.out);
  assert.deepEqual(t.asked, [FAKE + 3]);
});

test('under a dead pid of the lock only what was made before the limit of the job and the wait is taken for the job', async () => {
  const held = jobAt(3600000);
  const t = await takeover(held, [[FAKE + 1, FAKE, held.start + 62000], [FAKE + 2, FAKE, held.start + 60000]]);
  assert.equal(t.r.code, 0, t.r.out);
  assert.deepEqual(t.asked, [FAKE + 2]);
});

test('what another program that has the pid of the job now started is not ended', async () => {
  const held = jobAt(3600000);
  const t = await takeover(held, [[FAKE, 1, held.start + 30000], [FAKE + 1, FAKE, held.start + 40000]]);
  assert.equal(t.r.code, 0, t.r.out);
  assert.deepEqual(t.asked, []);
  assert.equal(locked(t.home), false);
});

test('the runner never ends itself, whatever the table says it descends from', async () => {
  const held = jobAt(3600000);
  const t = await takeover(held, [[process.pid, FAKE, held.start + 500]]);
  assert.equal(t.r.verdict, 'left-running', t.r.out);
  assert.deepEqual(t.asked, []);
});

test('a lock that another runner has by the time of the release is not removed', async () => {
  const home = freshHome();
  writeResult(home, result('F902'));
  const other = { pid: FAKE, start: 1 };
  const say = (line) => { if (line === 'nothing due') lock(home, other); };
  await runDaily({ home, tableFile: tableFile('release', { F902: job('F902') }), say, ...madeUp([]) });
  assert.deepEqual(lockOf(home).runner, other);
});

test('a leftover that does not end is failed once, however many runs find it still there', async () => {
  const held = jobAt(3600000);
  const first = await takeover(held, [[FAKE, 1, held.start + 50]], { stays: [FAKE] });
  const check = (run, home) => {
    assert.equal(run.code, 1, run.out);
    assert.equal(run.verdict, 'left-running');
    assert.match(run.out, /^failed F901$/m);
    assert.deepEqual(run.jobs.map(({ id, status, reason }) => [id, status, reason]), [['F901', 'failed', 'passed its limit of 1 s']]);
    assert.equal(ran(home).length, 0);
  };
  check(first.r, first.home);
  const written = readResult(first.home, 'F901');
  assert.deepEqual([written.status, written.summary, written.failedToday], ['failed', 'passed its limit of 1 s', 1]);
  for (let i = 0; i < 2; i++) {
    lock(first.home, deadHolder(), lockOf(first.home).job);
    check(await next(first.home, first), first.home);
    assert.deepEqual(readResult(first.home, 'F901'), written);
  }
});

test('a result of a leftover that could not be written is written by a later run', async () => {
  const held = jobAt(3600000);
  const home = freshHome();
  fs.mkdirSync(path.join(stateDir(home), 'F901.json'), { recursive: true });
  lock(home, deadHolder(), held);
  const world = madeUp([[FAKE, 1, held.start + 50]], { stays: [FAKE] });
  const first = await next(home, world);
  assert.match(first.jobs[0].reason, /^the result could not be written \(E[A-Z]+\)$/);
  fs.rmdirSync(path.join(stateDir(home), 'F901.json'));
  lock(home, deadHolder(), lockOf(home).job);
  await next(home, world);
  assert.equal(readResult(home, 'F901').failedToday, 1);
});

test('the result of a job that would not end is not written again by the next run', async (t) => {
  const home = freshHome({ F901: { hold: true } });
  let child;
  const spawnJob = (...args) => (child = spawn(...args));
  t.after(() => child?.kill('SIGKILL'));
  let made;
  const readTable = tableOf(() => [{ pid: child.pid, ppid: process.pid, created: (made ??= Date.now()) }]);
  const world = { readTable, kill: () => {} };
  await inProcess(home, { only: 'F901', spawnJob, ...world, killWaitMs: 100 });
  const written = readResult(home, 'F901');
  lock(home, deadHolder(), lockOf(home).job);
  await pause(1100);
  const again = await next(home, world);
  assert.equal(again.verdict, 'left-running', again.out);
  assert.deepEqual(readResult(home, 'F901'), written);
});

test('a descendant whose creation time is hidden keeps the lock and is never ended', async () => {
  const held = jobAt(3600000);
  const first = await takeover(held, [[FAKE, 1, held.start + 50], [FAKE + 1, FAKE, NaN]]);
  assert.equal(first.r.verdict, 'left-running', first.r.out);
  assert.deepEqual(first.asked, [FAKE]);
  assert.deepEqual(lockOf(first.home).job.left.map((p) => p.pid), [FAKE + 1]);
  lock(first.home, deadHolder(), lockOf(first.home).job);
  assert.equal((await next(first.home, first)).verdict, 'left-running');
  assert.deepEqual(first.asked, [FAKE]);
  first.table.delete(FAKE + 1);
  lock(first.home, deadHolder(), lockOf(first.home).job);
  assert.equal((await next(first.home, first)).verdict, 'ok');
});

test('creation times are compared in whole milliseconds', async () => {
  const held = jobAt(3600000);
  const start = held.start + 50;
  held.left = [{ pid: FAKE, start, exact: true }];
  const t = await takeover(held, [[FAKE, 1, start + 0.456]]);
  assert.deepEqual(t.asked, [FAKE], t.r.out);
});

test('the job in the lock is the process made between the two times around its start, with 1 s on each side', async () => {
  for (const [offset, ours] of [[-1500, false], [-900, true], [1000, true], [1600, false]]) {
    const held = jobAt(3600000);
    const t = await takeover(held, [[FAKE, 1, held.start + offset]]);
    assert.equal(t.r.code, 0, t.r.out);
    assert.deepEqual(t.asked, ours ? [FAKE] : [], `${offset}`);
  }
});

test('the runner of a lock keeps its 10 s of tolerance', async (t) => {
  const home = freshHome();
  const running = await sleeper(t);
  lock(home, running);
  const world = madeUp([[running.pid, process.pid, running.start + 9000]]);
  assert.match((await next(home, world)).out, /already running/);
});

test('a job in the lock and no process table is held, though nothing seems alive', async () => {
  const home = freshHome();
  lock(home, deadHolder(), jobAt(3600000));
  const before = read(lockFile(home));
  const r = await inProcess(home, { only: 'F902', readTable: () => null });
  assert.match(r.out, /already running/);
  assert.equal(read(lockFile(home)), before);
});

test('a job that has no pid in the lock is held until its limit has passed, then free', async () => {
  const home = freshHome();
  lock(home, deadHolder(), jobAt(1000, { pid: null, after: undefined, limit: 600 }));
  assert.match((await inProcess(home, { only: 'F902', readTable: () => null })).out, /already running/);
  assert.equal(ran(home).length, 0);
  lock(home, deadHolder(), jobAt(5000, { pid: null, after: undefined, limit: 1 }));
  const r = await inProcess(home, { only: 'F902', readTable: () => null });
  assert.equal(r.code, 0, r.out);
  assert.equal(ran(home).length, 1);
  assert.equal(locked(home), false);
});

test('the job is in the lock before it is started, with no pid, and with its pid once it has one', async () => {
  const home = freshHome({ F902: { hold: true } });
  let before;
  let child;
  const spawnJob = (...args) => {
    before = lockOf(home).job;
    return (child = spawn(...args));
  };
  const from = Date.now();
  const run = inProcess(home, { only: 'F902', spawnJob });
  await until('the pid in the lock', () => ran(home).length === 1);
  const after = lockOf(home).job;
  put(path.join(home, 'release'), '');
  await run;
  assert.deepEqual({ ...before, start: undefined }, { id: 'F902', pid: null, start: undefined, limit: 30 });
  assert.equal(after.pid, child.pid);
  assert.ok(from <= before.start && before.start <= after.start && after.start <= after.after && after.after <= Date.now(), JSON.stringify(after));
});

test('a job that cannot be put in the lock before its start is not started', async (t) => {
  const home = freshHome();
  failOn(t, 'writeFileSync', (file) => file === `${lockFile(home)}.${process.pid}.tmp`, 'ENOSPC');
  let spawned = 0;
  const r = await inProcess(home, { only: 'F902', spawnJob: (...args) => { spawned++; return spawn(...args); } });
  assert.equal(r.code, 1, r.out);
  assert.equal(spawned, 0);
  assert.equal(readResult(home, 'F902').summary, 'the job could not be recorded in the lock');
  assert.equal(locked(home), false);
});

test('a job whose pid cannot be put in the lock is ended and failed', async (t) => {
  const home = freshHome({ F902: { hold: true } });
  let child;
  const spawnJob = (...args) => (child = spawn(...args));
  t.after(() => child?.kill('SIGKILL'));
  failOn(t, 'writeFileSync', (file) => file === `${lockFile(home)}.${process.pid}.tmp`, 'ENOSPC', 2);
  const r = await inProcess(home, { only: 'F902', spawnJob });
  assert.equal(r.code, 1, r.out);
  await until('the job to end', () => child.exitCode !== null || child.signalCode !== null);
  assert.equal(readResult(home, 'F902').summary, 'the job could not be recorded in the lock');
});

// A job of this test past its limit, with a made-up child from the first read and a grandchild from the second.
async function endOfJob(t, over = {}) {
  const home = freshHome({ F901: { hold: true } });
  let child;
  let made;
  const spawnJob = (...args) => {
    made = Date.now();
    return (child = spawn(...args));
  };
  t.after(() => child?.kill('SIGKILL'));
  const ended = [];
  let reads = 0;
  const readTable = () => {
    const rows = [[child.pid, process.pid, made], [FAKE + 1, child.pid, made + 5]];
    if (++reads > 1) rows.push([FAKE + 2, FAKE + 1, made + 10]);
    return madeUp(rows.filter(([pid]) => (pid === child.pid ? alive(pid) : !ended.some((e) => e.pid === pid)))).readTable();
  };
  const kill = (pid) => {
    ended.push({ pid, named: lockOf(home).job.left?.map((p) => p.pid) ?? [] });
    if (pid === child.pid) child.kill('SIGKILL');
  };
  const r = await inProcess(home, { only: 'F901', spawnJob, readTable, kill, killWaitMs: 1000, ...over });
  return { home, child, ended, r };
}

test('what is found under a job is in the lock before anything is ended, and again when more is found', async (t) => {
  const { child, ended, r, home } = await endOfJob(t);
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(ended.map((e) => e.pid), [child.pid, FAKE + 1, FAKE + 2]);
  assert.deepEqual(ended[0].named, [child.pid, FAKE + 1]);
  assert.deepEqual(ended[2].named, [child.pid, FAKE + 1, FAKE + 2]);
  assert.equal(locked(home), false);
});

test('a lock that cannot take the names of what was found does not stop the end of the job, and says so', async (t) => {
  failOn(t, 'writeFileSync', (file, text) => String(file).endsWith(`.${process.pid}.tmp`) && String(text).includes('"left"'), 'ENOSPC');
  const said = mock.method(console, 'error', () => {});
  t.after(() => said.mock.restore());
  const { child, ended, r } = await endOfJob(t);
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(ended.map((e) => e.pid), [child.pid, FAKE + 1, FAKE + 2]);
  assert.ok(said.mock.calls.some((c) => /could not be written in the lock/.test(c.arguments[0])));
});

// ---- the guard of a takeover ----

const guardOf = (home) => `${lockFile(home)}.takeover`;
const deadLock = () => {
  const home = freshHome();
  lock(home, deadHolder());
  return home;
};

test('an old guard is cleared by renaming it to a name of its own and removing that', async (t) => {
  const home = deadLock();
  put(guardOf(home), '');
  age(guardOf(home), 60000);
  const rename = mock.method(fs, 'renameSync');
  t.after(() => rename.mock.restore());
  assert.equal((await inProcess(home, { only: 'F902' })).code, 0);
  const moved = rename.mock.calls.map((c) => c.arguments).filter(([from]) => from === guardOf(home));
  assert.equal(moved.length, 1);
  assert.ok(moved[0][1] !== guardOf(home) && moved[0][1].startsWith(guardOf(home)), moved[0][1]);
  assert.deepEqual(fs.readdirSync(stateDir(home)).filter((f) => f.startsWith('runner.lock')), []);
});

test('a runner whose guard is no longer its own does not replace the lock, nor removes that guard', async (t) => {
  const home = deadLock();
  const before = read(lockFile(home));
  const real = fs.readFileSync;
  let reads = 0;
  let mine;
  const theirs = mock.method(fs, 'readFileSync', (file, ...rest) => {
    if (file === lockFile(home) && ++reads === 2) {
      mine = real(guardOf(home), 'utf8');
      fs.writeFileSync(guardOf(home), 'another runner');
    }
    return real(file, ...rest);
  });
  t.after(() => theirs.mock.restore());
  const r = await inProcess(home, { only: 'F902' });
  theirs.mock.restore();
  assert.equal(JSON.parse(mine).pid, process.pid);
  assert.match(r.out, /already running/);
  assert.equal(read(lockFile(home)), before);
  assert.equal(read(guardOf(home)), 'another runner');
  assert.equal(ran(home).length, 0);
});

test('a runner that reads another lock back after its takeover does not go on', async (t) => {
  const home = deadLock();
  const winner = await sleeper(t);
  const real = fs.renameSync;
  let done = false;
  const rename = mock.method(fs, 'renameSync', (from, to) => {
    real(from, to);
    if (to === lockFile(home) && !done) {
      done = true;
      lock(home, winner);
    }
  });
  t.after(() => rename.mock.restore());
  const r = await inProcess(home, { only: 'F902', readTable: () => null });
  rename.mock.restore();
  assert.match(r.out, /already running/);
  assert.equal(lockOf(home).runner.pid, winner.pid);
  assert.equal(ran(home).length, 0);
});

test('a guard or a lock that cannot be made, moved or read in a takeover is an error and runs nothing', async (t) => {
  const cases = [
    ['writeFileSync', (home) => (file) => file === guardOf(home), 'ENOSPC', 1],
    ['renameSync', (home) => (from) => from === guardOf(home), 'EPERM', 1, true],
    ['readFileSync', (home) => (file) => file === guardOf(home), 'EIO', 1],
    ['readFileSync', (home) => (file) => file === guardOf(home), 'EIO', 2],
    ['readFileSync', (home) => (file) => file === lockFile(home), 'EIO', 3],
  ];
  for (const [method, matches, code, nth, old] of cases) {
    const home = deadLock();
    if (old) {
      put(guardOf(home), '');
      age(guardOf(home), 60000);
    }
    const broken = failOn(t, method, matches(home), code, nth);
    const r = await inProcess(home, { only: 'F902' });
    broken.mock.restore();
    assert.equal(r.verdict, 'error', `${method} ${nth}`);
    assert.equal(ran(home).length, 0, `${method} ${nth}`);
    assert.equal(runLines(home)[0].reason, code, `${method} ${nth}`);
  }
});

// ---- the run line ----

test('the run line of a run that ended in an error says why', () => {
  const home = freshHome();
  fs.mkdirSync(lockFile(home), { recursive: true });
  cli(home, ['run', '--job', 'F902']);
  assert.match(JSON.stringify(runLines(home)[0]), /EISDIR/);
});

test('an error with no code is a fixed phrase in the run line, never its message', async () => {
  const home = freshHome();
  await inProcess(home, { tableFile: path.join(home, 'no-table.json') });
  assert.equal(runLines(home)[0].reason, 'an error with no code');
});

test('the run line gives the reason of each failed job and no word the job printed', async () => {
  const cases = [
    [{ code: 3, out: say(whole) }, 'the job ended with an error (exit 3)'],
    [{ out: 'secret-word\n' }, 'no valid RESULT line'],
    [{ out: say({ ...whole, status: 'secret-word' }) }, 'no valid RESULT line'],
    [{ out: say({ status: 'failed', summary: 'secret-word', named: [], artifact: null }) }, 'reported by the job'],
  ];
  for (const [how, reason] of cases) {
    const home = freshHome({ F902: { ...how, err: 'secret-word' } });
    await inProcess(home, { only: 'F902' });
    assert.equal(runLines(home)[0].jobs[0].reason, reason, JSON.stringify(how));
    assert.ok(!JSON.stringify(runLines(home)).includes('secret-word'));
    assert.equal(Object.hasOwn(readResult(home, 'F902'), 'reason'), false);
  }
  const fine = freshHome();
  await inProcess(fine, { only: 'F902' });
  assert.equal(Object.hasOwn(runLines(fine)[0].jobs[0], 'reason'), false);
  assert.equal(Object.hasOwn(runLines(fine)[0], 'reason'), false);
});

test('the reason of a job ended by a signal, and of one whose result cannot be written', async () => {
  const home = freshHome({ F902: { hold: true } });
  const spawnJob = (...args) => {
    const child = spawn(...args);
    setImmediate(() => child.kill('SIGKILL'));
    return child;
  };
  await inProcess(home, { only: 'F902', spawnJob });
  assert.equal(runLines(home)[0].jobs[0].reason, 'the job ended with an error (signal SIGKILL)');
  const other = freshHome();
  fs.mkdirSync(path.join(stateDir(other), 'F902.json'), { recursive: true });
  await inProcess(other, { only: 'F902' });
  assert.match(runLines(other)[0].jobs[0].reason, /^the result could not be written \(E[A-Z]+\)$/);
});

test('a job a dead runner left and this one ended is named in the run line, with no result', async () => {
  const held = jobAt(3600000);
  const t = await takeover(held, [[FAKE, 1, held.start + 50]]);
  assert.equal(runLines(t.home)[0].ended, 'F901');
  assert.equal(readResult(t.home, 'F901'), null);
  const nothing = await takeover(held, []);
  assert.equal(Object.hasOwn(runLines(nothing.home)[0], 'ended'), false);
});

// ---- what the check calls a bad entry, and a found with no name ----

test('an entry whose key is not a function id or whose period is not a string is never run', async () => {
  const home = freshHome();
  const file = tableFile('badkeys', { backup: job('backup'), F913: job('F913', { every: ['day'] }) });
  assert.equal((await inProcess(home, { tableFile: file })).verdict, 'nothing-due');
  for (const only of ['backup', 'F913']) assert.equal((await inProcess(home, { tableFile: file, only })).code, 2, only);
  assert.equal(ran(home).length, 0);
});

test('a job that says found and names nothing gave no valid RESULT line', async () => {
  const home = freshHome({ F902: { out: say({ ...whole, named: [' '] }) } });
  const r = await inProcess(home, { only: 'F902' });
  assert.equal(r.code, 1, r.out);
  assert.equal(readResult(home, 'F902').summary, 'no valid RESULT line');
});

// ---- the real process table ----

test('a runner killed while its job is past the limit: the next run leaves nothing of that job alive when the lock is free', async () => {
  const home = freshHome({ F901: { child: true, hold: true } });
  const { child, done } = cliAsync(home, ['run', '--job', 'F901'], heldStart(home, 1));
  await until('the child of the job', () => kids(home).length === 1);
  await until('the limit of the job', () => locked(home) && lockOf(home).job?.after && Date.now() - lockOf(home).job.after > 2100);
  child.kill('SIGKILL');
  await done;
  const after = await cliReading(home, ['run', '--job', 'F902']);
  assert.equal(after.status, 0, after.stdout + after.stderr);
  assert.equal(locked(home), false);
  assert.equal(alive(kids(home)[0]), false);
});

// ---- what was seen alive ----

test('what a leftover starts between the read and its end is ended too', async () => {
  const held = jobAt(3600000);
  const home = freshHome();
  lock(home, deadHolder(), held);
  const world = madeUp([[FAKE + 1, FAKE, held.start + 500]]);
  const kill = (pid) => {
    if (pid === FAKE + 1) world.table.set(FAKE + 2, { ppid: FAKE + 1, name: 'node.exe', created: Date.now() });
    world.kill(pid);
  };
  const r = await next(home, world, { kill, killWaitMs: 1000 });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(world.asked, [FAKE + 1, FAKE + 2]);
  assert.equal(locked(home), false);
});

test('a parent that the takeover saw and that is gone at the next read keeps what it started, and the sighting is in no lock', async () => {
  const held = jobAt(3600000);
  const home = freshHome();
  lock(home, deadHolder(), held);
  const before = madeUp([[FAKE + 1, FAKE, held.start + 500]]);
  const world = madeUp([[FAKE + 2, FAKE + 1, Date.now()]]);
  let reads = 0;
  const written = [];
  const kill = (pid) => {
    written.push(read(lockFile(home)));
    world.kill(pid);
  };
  const r = await inProcess(home, { only: 'F902', readTable: () => (reads++ ? world : before).readTable(), kill, killWaitMs: 100 });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(world.asked, [FAKE + 2]);
  assert.equal(written.length, 1);
  assert.doesNotMatch(written[0], /seen|sighted/);
});

test('what the job starts after the machine slept past its limit is still ended, whether or not the first read worked', async (t) => {
  for (const firstReadFails of [false, true]) {
    const home = freshHome({ F901: { hold: true } });
    const real = Date.now;
    let slept = 0;
    const clock = mock.method(Date, 'now', () => real() + slept);
    t.after(() => clock.mock.restore());
    let child;
    let made;
    const spawnJob = (...args) => {
      made = Date.now();
      setTimeout(() => { slept = HOUR; }, 1000);
      return (child = spawn(...args));
    };
    t.after(() => child?.kill('SIGKILL'));
    const world = madeUp([]);
    let reads = 0;
    const readTable = () => {
      if (!reads++ && firstReadFails) return null;
      if (!world.asked.includes(child.pid)) world.table.set(child.pid, { ppid: process.pid, name: 'node.exe', created: made });
      return world.readTable();
    };
    const kill = (pid) => {
      if (pid === child.pid) {
        world.table.set(FAKE + 1, { ppid: child.pid, name: 'node.exe', created: Date.now() });
        child.kill('SIGKILL');
      }
      world.kill(pid);
    };
    const r = await inProcess(home, { only: 'F901', spawnJob, readTable, kill, killWaitMs: 1000 });
    clock.mock.restore();
    assert.equal(r.code, 1, r.out);
    assert.deepEqual(world.asked, [child.pid, FAKE + 1], `first read fails: ${firstReadFails}`);
    assert.equal(locked(home), false);
  }
});

test('a hidden creation time is no sighting: under it the limit of the job still cuts', async () => {
  const held = jobAt(3600000);
  held.left = [{ pid: FAKE, start: held.start + 50, hidden: true }];
  const home = freshHome();
  lock(home, deadHolder(), held);
  const before = madeUp([[FAKE, 1, NaN]]);
  const world = madeUp([[FAKE + 1, FAKE, Date.now()]]);
  let reads = 0;
  const r = await inProcess(home, { only: 'F902', readTable: () => (reads++ ? world : before).readTable(), kill: world.kill, killWaitMs: 100 });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(world.asked, []);
});

test('a leftover that goes on starting processes is ended with all of them before the lock is free', async (t) => {
  const home = freshHome();
  const go = path.join(home, 'go');
  const file = path.join(home, 'started.log');
  const marker = staying(path.join(home, 'stay-leftover'));
  // Starts one process every tenth of a second once `go` is there, 30 at most; each notes its own pid, stays, and writes to a
  // file of its own every tenth of a second.
  const one = `const log = require('node:fs'); log.appendFileSync(process.argv[2], process.pid + String.fromCharCode(10));
    setInterval(() => log.appendFileSync(process.argv[2] + '.' + process.pid, '.'), 100); ${STAY}`;
  const code = `${STAY}
    let n = 0;
    setInterval(() => {
      if (n >= 30 || !require('node:fs').existsSync(process.argv[2])) return;
      n++;
      require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(one)}, process.argv[1], process.argv[3]],
        { detached: true, stdio: 'ignore', windowsHide: true, cwd: require('node:path').parse(process.execPath).root }).unref();
    }, 100);`;
  const before = Date.now();
  const leftover = spawn(process.execPath, ['-e', code, marker, go, file], { stdio: 'ignore' });
  const after = Date.now();
  started.push(leftover);
  t.after(() => leftover.kill('SIGKILL'));
  const held = jobAt(3600000, { pid: GONE });
  held.left = [{ pid: leftover.pid, start: before, after }];
  lock(home, deadHolder(), held);
  const readTable = () => {
    put(go, '');
    return readProcessTable();
  };
  let r;
  for (const end = Date.now() + 180000; ;) {
    await readable();
    r = await inProcess(home, { only: 'F902', readTable });
    if (!/already running/.test(r.out)) break;
    assert.ok(Date.now() < end, 'no run could read the process table');
  }
  assert.equal(r.code, 0, r.out);
  assert.equal(locked(home), false);
  // A pid answers for whatever has it now, and a busy machine gives one again at once: what lives is what still writes.
  const written = () => Object.fromEntries(lines(file).map((pid) => [pid, fs.existsSync(`${file}.${pid}`) ? fs.statSync(`${file}.${pid}`).size : 0]));
  await pause(1500);
  const then = written();
  await pause(1500);
  assert.ok(Object.keys(then).length > 0, 'the leftover started nothing');
  assert.deepEqual(written(), then, 'a process the leftover started still writes');
  await until('the leftover to end', () => leftover.exitCode !== null || leftover.signalCode !== null);
});

// ---- a start ahead of the clock, a bad entry that is not run, pid 1 ----

test('a job with no pid whose start is further ahead than a corrected clock explains is not waited for', async () => {
  const home = freshHome();
  lock(home, deadHolder(), jobAt(-240000, { pid: null, after: undefined }));
  assert.match((await inProcess(home, { only: 'F902', readTable: () => null })).out, /already running/);
  lock(home, deadHolder(), jobAt(-86400000, { pid: null, after: undefined }));
  const r = await inProcess(home, { only: 'F902', readTable: () => null });
  assert.equal(r.code, 0, r.out);
  assert.equal(ran(home).length, 1);
});

test('no entry with a period or a limit that the check refuses is run', async () => {
  const home = freshHome();
  const file = tableFile('refused', { F914: job('F914', { limitSeconds: '60' }), F915: job('F915', { every: 'year' }) });
  const r = await inProcess(home, { tableFile: file });
  assert.equal(r.code, 1, r.out);
  assert.equal(ran(home).length, 0);
  assert.equal(readResult(home, 'F914').summary, 'a bad table entry');
  assert.equal(readResult(home, 'F915'), null);
  assert.equal((await inProcess(home, { tableFile: file, only: 'F915' })).code, 2);
});

test('a live runner that has pid 1 keeps its lock', async (t) => {
  const home = freshHome();
  const start = Date.now() - 1000;
  lock(home, { pid: 1, start });
  age(lockFile(home), 70000);
  const before = read(lockFile(home));
  const real = process.kill.bind(process);
  const kill = mock.method(process, 'kill', (pid, signal) => (pid === 1 ? true : real(pid, signal)));
  t.after(() => kill.mock.restore());
  const world = madeUp([[1, 0, start]]);
  assert.match((await next(home, world)).out, /already running/);
  assert.equal(read(lockFile(home)), before);
});

test('pid 1 is never taken for part of a job, so it is never ended', async () => {
  const held = jobAt(3600000);
  const t = await takeover(held, [[1, FAKE, held.start + 500], [FAKE + 1, FAKE, held.start + 500]]);
  assert.equal(t.r.code, 0, t.r.out);
  assert.deepEqual(t.asked, [FAKE + 1]);
  assert.equal(locked(t.home), false);
});
