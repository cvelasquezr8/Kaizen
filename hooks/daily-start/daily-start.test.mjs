import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const script = fileURLToPath(new URL('./daily-start.mjs', import.meta.url));
const scheduleModule = fileURLToPath(new URL('../../checks/schedule.mjs', import.meta.url));

const HOUR = 3600000;
// The clock of every hook run is pinned to this noon, so no test depends on the hour it runs or fails across midnight.
const NOW = new Date(2030, 4, 15, 12, 0, 0).getTime();
const TODAY = '2030-05-15';
const ago = (hours) => new Date(NOW - hours * HOUR).toISOString();

const job = (name) => ({ name, every: 'day', graceHours: 48, limitSeconds: 60, kind: 'job', state: 'built', command: ['tools/daily/job.mjs'] });
const TABLE = {
  F63: job('daily memory backup'),
  F67: job('daily doctor'),
  F68: job('daily liveness check'),
  F57: { name: 'daily sweep', every: 'day', graceHours: 48, limitSeconds: 300, kind: 'job', state: 'waits' },
};
const result = (id, fields = {}) => ({ schema: 1, id, at: ago(1), status: 'ok', summary: 'fine', named: [], artifact: null, ...fields });
const allOk = () => ({ F63: result('F63'), F67: result('F67'), F68: result('F68') });
const found = (id, ...named) => result(id, { status: 'found', named });

// Stands for the runner: it says that it started, with what, and that it ended.
const FAKE_RUNNER = `import fs from 'node:fs';
import os from 'node:os';
const checkout = new URL('../../', import.meta.url);
fs.appendFileSync(new URL('starts.jsonl', checkout), JSON.stringify({ args: process.argv.slice(2), home: os.homedir() }) + '\\n');
await new Promise((resolve) => setTimeout(resolve, Number(process.env.FAKE_RUNNER_MS ?? 0)));
fs.appendFileSync(new URL('done', checkout), 'done\\n');
`;

const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const nap = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A scratch user home and a scratch checkout with a fake runner. Nothing of this machine is read or started.
function world(t, { table = TABLE, results = allOk() } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-daily-start-')));
  const home = path.join(root, 'home');
  const checkout = path.join(root, 'checkout');
  const state = path.join(home, '.claude', 'kaizen', 'state', 'schedule');
  const spawns = path.join(root, 'spawns.jsonl');
  for (const dir of [state, path.join(checkout, 'checks'), path.join(checkout, 'tools', 'daily'), path.join(root, 'tmp')]) fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(scheduleModule, path.join(checkout, 'checks', 'schedule.mjs'));
  fs.writeFileSync(path.join(checkout, 'checks', 'schedule.json'), typeof table === 'string' ? table : JSON.stringify(table));
  fs.writeFileSync(path.join(checkout, 'tools', 'daily', 'daily.mjs'), FAKE_RUNNER);
  const w = { root, home, checkout, state, spawns };
  w.put = (id, value) => fs.writeFileSync(path.join(state, `${id}.json`), typeof value === 'string' ? value : JSON.stringify(value));
  for (const [id, value] of Object.entries(results)) w.put(id, value);
  w.spawned = () => lines(spawns);
  w.starts = () => lines(path.join(checkout, 'starts.jsonl'));
  w.runs = (profile = '.claude') => lines(path.join(home, profile, 'kaizen', 'logs', 'runs.jsonl'));
  w.marks = () => fs.readdirSync(state).filter((f) => f.endsWith('.mark')).sort();
  t.after(async () => {
    // A runner that was started must end before its folder can go.
    for (const { pid } of w.spawned()) for (let i = 0; pid && alive(pid) && i < 200; i++) await nap(25);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  return w;
}

// Code that runs in the hook process before the hook: the pinned clock, a record of each process it starts, and a fault.
function preload(w, fault) {
  const file = path.join(w.root, `preload-${fs.readdirSync(w.root).length}-${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(file, `import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const RealDate = Date;
globalThis.Date = class extends RealDate {
  constructor(...args) { if (args.length) super(...args); else super(${NOW}); }
  static now() { return ${NOW}; }
};
const append = fs.appendFileSync.bind(fs);
const realSpawn = cp.spawn;
cp.spawn = (command, args, options) => {
  const child = realSpawn(command, args, options);
  append(${JSON.stringify(w.spawns)}, JSON.stringify({ pid: child.pid ?? null, command, args, options }, (key, value) => (key === 'env' ? undefined : value)) + '\\n');
  return child;
};
// The nth and later calls of fs[method] on a path that matches throw, as a disk or a permission failure does.
const fail = (method, pattern, nth = 1) => {
  const real = fs[method];
  let seen = 0;
  fs[method] = (...args) => {
    if (new RegExp(pattern).test(String(args[0])) && ++seen >= nth) throw Object.assign(new Error('injected fault'), { code: 'EPERM' });
    return real(...args);
  };
};
${fault}
syncBuiltinESMExports();
`);
  return pathToFileURL(file).href;
}

function environment(w, { profile = '.claude', root = w.checkout, env = {} } = {}) {
  const scratch = path.join(w.root, 'tmp');
  const all = {
    ...process.env,
    HOME: w.home, USERPROFILE: w.home, TEMP: scratch, TMP: scratch, TMPDIR: scratch,
    KAIZEN_GUARD_HOME: path.join(w.home, profile, 'kaizen'),
    KAIZEN_ROOT: root,
    ENGRAM_DATA_DIR: path.join(w.home, '.engram'),
    KAIZEN_ENGRAM_BACKUP_DIR: path.join(w.root, 'backups'),
    KAIZEN_ENGRAM_BIN: path.join(w.root, 'no-engram'),
    ...env,
  };
  if (root === null) delete all.KAIZEN_ROOT;
  return all;
}

const inputOf = (options) => {
  if (options.raw !== undefined) return options.raw;
  const source = 'source' in options ? options.source : 'startup';
  return JSON.stringify({ session_id: options.session ?? 's-1', transcript_path: '/t.jsonl', cwd: '/work', hook_event_name: 'SessionStart', ...(source === undefined ? {} : { source }) });
};

function hook(w, options = {}) {
  const r = spawnSync(process.execPath, ['--import', preload(w, options.fault ?? ''), options.script ?? script], {
    input: inputOf(options), encoding: 'utf8', env: environment(w, options), cwd: w.root, timeout: 20000,
  });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

function hookAsync(w, options = {}) {
  const child = spawn(process.execPath, ['--import', preload(w, options.fault ?? ''), script], { env: environment(w, options), cwd: w.root });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  child.stdin.end(inputOf(options));
  return new Promise((resolve) => child.on('close', (status) => resolve({ status, out, err })));
}

const quiet = (r) => assert.deepEqual(r, { status: 0, out: '', err: '' });
const said = (r, ...expected) => assert.deepEqual(r, { status: 0, out: expected.map((l) => `${l}\n`).join(''), err: '' });
const lastRun = (w, profile) => {
  const { time, component, toolUseId, ms, slow, ...rest } = w.runs(profile).at(-1) ?? {};
  assert.equal(component, 'daily-start');
  assert.ok(Number.isInteger(ms), `ms is a whole number: ${ms}`);
  return rest;
};
const run = (fields = {}) => ({ session: 's-1', source: 'startup', lines: 0, started: false, verdict: 'ok', ...fields });

const NO_ROOT = 'Kaizen: KAIZEN_ROOT is not set or has no checks/schedule.mjs, so the scheduled functions are not checked.';

test('all well: no text, no runner, one run line', (t) => {
  const w = world(t);
  quiet(hook(w));
  assert.deepEqual(lastRun(w), run());
  assert.deepEqual(w.spawned(), []);
});

test('late, failed and never-run functions are one line with the reason of each, and the waiting one is not named', (t) => {
  const w = world(t, { results: { F67: result('F67', { at: ago(96) }), F68: result('F68', { status: 'failed', summary: 'passed its limit of 300 s' }) } });
  said(hook(w), 'Kaizen, late or failed: F63 daily memory backup (never ran), F67 daily doctor (4 days old), F68 daily liveness check (passed its limit of 300 s)');
  assert.deepEqual(lastRun(w), run({ lines: 1, started: true }));
});

test('a damaged result and an id outside the table are named, never counted as in order', (t) => {
  const w = world(t);
  w.put('F63', '{ half');
  w.put('F99', result('F99'));
  said(hook(w), 'Kaizen, late or failed: F63 daily memory backup (damaged file), F99 (not in the table)');
});

test('findings follow the late line, with at most five names each and the count of the rest', (t) => {
  const w = world(t, { results: { F67: found('F67', 'a', 'b', 'c', 'd', 'e', 'f', 'g'), F68: found('F68', 'x') } });
  said(hook(w),
    'Kaizen, late or failed: F63 daily memory backup (never ran)',
    'Kaizen, found: F67 daily doctor: a, b, c, d, e, and 2 more, F68 daily liveness check: x');
  assert.equal(lastRun(w).lines, 2);
});

test('control characters from the files become question marks', (t) => {
  const w = world(t, { results: { ...allOk(), F63: result('F63', { status: 'failed', summary: 'one\ntwo\u001b[2J' }), F67: found('F67', 'a\r\nb\u0007') } });
  said(hook(w), 'Kaizen, late or failed: F63 daily memory backup (one?two?[2J)', 'Kaizen, found: F67 daily doctor: a??b?');
});

test('a line is at most 300 characters', (t) => {
  const w = world(t, { results: { ...allOk(), F63: result('F63', { status: 'failed', summary: 'x'.repeat(400) }), F67: found('F67', 'y'.repeat(400)) } });
  const out = hook(w).out.split('\n');
  assert.equal(out.length, 3);
  assert.equal(out[0], `Kaizen, late or failed: F63 daily memory backup (${'x'.repeat(247)}...)`);
  assert.equal(out[0].length, 300);
  assert.equal(out[1].length, 300);
  assert.ok(out[1].startsWith('Kaizen, found: F67 daily doctor: yyy') && out[1].endsWith('...'), out[1]);
});

test('a finding that does not fit in the line is not counted as shown: the next session gets it', (t) => {
  const w = world(t, { results: { ...allOk(), F67: found('F67', 'y'.repeat(250)), F68: found('F68', 'z'.repeat(60)) } });
  said(hook(w), `Kaizen, found: F67 daily doctor: ${'y'.repeat(250)}`);
  said(hook(w, { session: 's-2' }), `Kaizen, found: F68 daily liveness check: ${'z'.repeat(60)}`);
  quiet(hook(w, { session: 's-3' }));
});

test('the same finding in a second session of the day is silent, in any order; other names show again', (t) => {
  const w = world(t, { results: { ...allOk(), F67: found('F67', 'a', 'b') } });
  said(hook(w), 'Kaizen, found: F67 daily doctor: a, b');
  quiet(hook(w, { session: 's-2' }));
  w.put('F67', found('F67', 'b', 'a'));
  quiet(hook(w, { session: 's-3', profile: '.claude-worker' }));
  w.put('F67', found('F67', 'a'));
  said(hook(w, { session: 's-4' }), 'Kaizen, found: F67 daily doctor: a');
});

test('the same names found by another function are shown too', (t) => {
  const w = world(t, { results: { ...allOk(), F67: found('F67', 'a') } });
  said(hook(w), 'Kaizen, found: F67 daily doctor: a');
  w.put('F68', found('F68', 'a'));
  said(hook(w, { session: 's-2' }), 'Kaizen, found: F68 daily liveness check: a');
});

test('the late line is said at every start, not once a day', (t) => {
  const w = world(t, { results: { F67: result('F67'), F68: result('F68') } });
  const line = 'Kaizen, late or failed: F63 daily memory backup (never ran)';
  said(hook(w), line);
  said(hook(w, { session: 's-2' }), line);
});

test('two sessions at once, one per profile, show a finding once and both start the runner of the one user home', async (t) => {
  const w = world(t, { results: { F67: found('F67', 'a'), F68: result('F68') } });
  const both = await Promise.all([
    hookAsync(w, { session: 's-a' }),
    hookAsync(w, { session: 's-b', profile: '.claude-worker' }),
  ]);
  for (const r of both) assert.deepEqual([r.status, r.err], [0, '']);
  assert.equal(both.filter((r) => r.out.includes('Kaizen, found: F67 daily doctor: a\n')).length, 1);
  for (let i = 0; w.starts().length < 2 && i < 200; i++) await nap(25);
  assert.deepEqual(w.starts(), [{ args: ['run'], home: w.home }, { args: ['run'], home: w.home }]);
  assert.equal(lastRun(w, '.claude').session, 's-a');
  assert.equal(lastRun(w, '.claude-worker').session, 's-b');
});

test('marks of other days are removed, the ones of today and every other file stay', (t) => {
  const w = world(t, { results: { ...allOk(), F67: found('F67', 'a') } });
  for (const name of ['found-2030-05-14-F67-0123456789abcdef.mark', 'found-2000-01-01-F68-0123456789abcdef.mark', `found-${TODAY}-F68-0123456789abcdef.mark`, 'runner.lock']) fs.writeFileSync(path.join(w.state, name), '');
  hook(w);
  const marks = w.marks();
  assert.equal(marks.length, 2);
  assert.ok(marks.every((m) => m.startsWith(`found-${TODAY}-`)), String(marks));
  assert.ok(fs.existsSync(path.join(w.state, 'runner.lock')));
});

test('a mark that cannot be made shows the line', (t) => {
  const w = world(t, { results: { ...allOk(), F67: found('F67', 'a') } });
  const fault = "fail('writeFileSync', '\\\\.mark$');";
  said(hook(w, { fault }), 'Kaizen, found: F67 daily doctor: a');
  said(hook(w, { fault, session: 's-2' }), 'Kaizen, found: F67 daily doctor: a');
  assert.deepEqual(w.marks(), []);
});

test('an old mark that cannot be removed changes nothing else', (t) => {
  const w = world(t, { results: { ...allOk(), F67: found('F67', 'a') } });
  for (const day of ['2030-05-13', '2030-05-14']) fs.writeFileSync(path.join(w.state, `found-${day}-F67-00.mark`), '');
  said(hook(w, { fault: "fail('rmSync', '2030-05-13');" }), 'Kaizen, found: F67 daily doctor: a');
  assert.ok(w.marks().includes('found-2030-05-13-F67-00.mark'));
  assert.ok(!w.marks().includes('found-2030-05-14-F67-00.mark'));
});

test('a state folder that cannot be listed for the old marks still shows the lines', (t) => {
  const w = world(t, { results: { ...allOk(), F67: found('F67', 'a') } });
  said(hook(w, { fault: "fail('readdirSync', 'schedule$', 2);" }), 'Kaizen, found: F67 daily doctor: a');
});

test('a compaction gets no text and no mark, and the runner still starts', (t) => {
  const w = world(t, { results: { F67: found('F67', 'a') } });
  quiet(hook(w, { source: 'compact' }));
  assert.deepEqual(lastRun(w), run({ source: 'compact', started: true }));
  assert.deepEqual(w.marks(), []);
  assert.equal(w.spawned().length, 1);
});

for (const [kind, source] of [['resume', 'resume'], ['clear', 'clear'], ['an unknown source', 'teleport'], ['no source', undefined]]) {
  test(`${kind} gets the text and starts the runner`, (t) => {
    const w = world(t, { results: { F67: result('F67'), F68: result('F68') } });
    said(hook(w, { source }), 'Kaizen, late or failed: F63 daily memory backup (never ran)');
    assert.deepEqual(lastRun(w), run({ source: source ?? null, lines: 1, started: true }));
  });
}

test('the runner starts detached, with no stdio, in a hidden window, and is not waited for', async (t) => {
  const w = world(t, { results: {} });
  const r = hook(w, { env: { FAKE_RUNNER_MS: '2000' } });
  assert.equal(r.status, 0);
  assert.ok(!fs.existsSync(path.join(w.checkout, 'done')), 'the hook ended before the runner did');
  const [{ pid, ...call }, ...rest] = w.spawned();
  assert.equal(rest.length, 0);
  assert.ok(Number.isInteger(pid));
  assert.deepEqual(call, {
    command: process.execPath,
    args: [path.join(w.checkout, 'tools', 'daily', 'daily.mjs'), 'run'],
    options: { cwd: w.checkout, detached: true, stdio: 'ignore', windowsHide: true },
  });
  for (let i = 0; !fs.existsSync(path.join(w.checkout, 'done')) && i < 400; i++) await nap(25);
  assert.deepEqual(w.starts(), [{ args: ['run'], home: w.home }]);
  assert.ok(fs.existsSync(path.join(w.checkout, 'done')), 'the runner lived on after the hook ended');
});

test('a job that is due but not late starts the runner with no text', (t) => {
  const w = world(t, { results: { ...allOk(), F68: result('F68', { at: ago(24) }) } });
  quiet(hook(w));
  assert.deepEqual(lastRun(w), run({ started: true }));
});

test('only a built job can start the runner', (t) => {
  const table = { F57: TABLE.F57, F13: { name: 'weekly report', every: 'week', graceHours: 24, kind: 'report', state: 'built' } };
  const w = world(t, { table, results: {} });
  said(hook(w), 'Kaizen, late or failed: F13 weekly report (never ran)');
  assert.deepEqual(w.spawned(), []);
  assert.deepEqual(lastRun(w), run({ lines: 1 }));
});

test('KAIZEN_ROOT missing, relative or without the schedule module is one line that says so', (t) => {
  const w = world(t, { results: {} });
  const empty = path.join(w.root, 'empty');
  fs.mkdirSync(empty);
  for (const root of [null, '', 'checkout', empty, path.join(w.root, 'gone')]) {
    said(hook(w, { root }), NO_ROOT);
    assert.deepEqual(lastRun(w), run({ lines: 1, verdict: 'no-root' }));
  }
  quiet(hook(w, { root: null, source: 'compact' }));
  assert.deepEqual(w.spawned(), []);
});

test('a schedule module that cannot be looked at is said like a missing one', (t) => {
  const w = world(t);
  said(hook(w, { fault: "fail('statSync', 'schedule\\\\.mjs$');" }), NO_ROOT);
});

const failed = (w, why, fields = {}) => {
  assert.deepEqual(lastRun(w), run({ verdict: 'error', why, ...fields }));
  assert.deepEqual(w.spawned(), []);
};

test('a schedule module that cannot be loaded prints nothing and leaves a run line', (t) => {
  const w = world(t);
  fs.writeFileSync(path.join(w.checkout, 'checks', 'schedule.mjs'), 'export const = ;\n');
  quiet(hook(w));
  failed(w, 'module');
});

for (const [kind, table] of [['is damaged', '{ "F63": '], ['is not an object', '[]']]) {
  test(`a table that ${kind} prints nothing and leaves a run line`, (t) => {
    const w = world(t, { table });
    quiet(hook(w));
    failed(w, 'table');
  });
}

test('a table that cannot be read prints nothing and leaves a run line', (t) => {
  const w = world(t, { results: {} });
  quiet(hook(w, { fault: "fail('readFileSync', 'schedule\\\\.json$');" }));
  failed(w, 'table');
});

test('a state folder that is a file prints nothing and leaves a run line', (t) => {
  const w = world(t, { results: {} });
  fs.rmSync(w.state, { recursive: true });
  fs.writeFileSync(w.state, 'not a folder');
  quiet(hook(w));
  failed(w, 'state');
});

test('a state folder that cannot be listed prints nothing and leaves a run line', (t) => {
  const w = world(t);
  quiet(hook(w, { fault: "fail('readdirSync', 'schedule$');" }));
  failed(w, 'state');
});

test('a result that cannot be read is named, never counted as in order', (t) => {
  const w = world(t);
  said(hook(w, { fault: "fail('readFileSync', 'F63\\\\.json$');" }), 'Kaizen, late or failed: F63 daily memory backup (cannot be read)');
});

test('a new home has no state folder and names every built function as never run', (t) => {
  const w = world(t, { results: {} });
  fs.rmSync(path.join(w.home, '.claude'), { recursive: true });
  said(hook(w), 'Kaizen, late or failed: F63 daily memory backup (never ran), F67 daily doctor (never ran), F68 daily liveness check (never ran)');
  assert.equal(lastRun(w).started, true);
});

for (const [kind, options, why] of [['not JSON', { raw: 'nope' }], ['not an object', { raw: '[1]' }], ['a bare number', { raw: '5' }], ['empty', { raw: '' }], ['unreadable', { fault: "fail('readFileSync', '^0$');" }, 'input EPERM']]) {
  test(`input that is ${kind} prints nothing and leaves a run line`, (t) => {
    const w = world(t, { results: {} });
    quiet(hook(w, options));
    failed(w, why ?? 'input', { session: '', source: null });
  });
}

test('an output that cannot be written still ends in exit 0 with a run line', (t) => {
  const w = world(t, { results: {} });
  quiet(hook(w, { fault: "fail('writeSync', '^1$');" }));
  assert.deepEqual(lastRun(w), run({ started: true, verdict: 'error', why: 'output EPERM' }));
});

test('a run log that cannot be written changes nothing else', (t) => {
  const w = world(t, { results: { F67: result('F67'), F68: result('F68') } });
  fs.writeFileSync(path.join(w.home, '.claude', 'kaizen', 'logs'), 'a file where the folder goes');
  const r = hook(w);
  assert.equal(r.status, 0);
  assert.equal(r.out, 'Kaizen, late or failed: F63 daily memory backup (never ran)\n');
  assert.match(r.err, /^daily-start: cannot write the run log: /);
});

const spawnThrows = "cp.spawn = () => { throw Object.assign(new Error('injected fault'), { code: 'EAGAIN' }); };";
const spawnErrors = "cp.spawn = (command, args, options) => realSpawn(command + '-missing', args, options);";
for (const [kind, breaks, why] of [
  ['a runner script that is missing', (w) => { fs.rmSync(path.join(w.checkout, 'tools', 'daily', 'daily.mjs')); return ''; }, 'no script'],
  ['a runner that cannot be started', () => spawnThrows, 'EAGAIN'],
  ['a runner start that fails later', () => spawnErrors, 'ENOENT'],
]) {
  test(`${kind} keeps the lines and is in the run line`, (t) => {
    const w = world(t, { results: { F67: result('F67'), F68: result('F68') } });
    said(hook(w, { fault: breaks(w) }), 'Kaizen, late or failed: F63 daily memory backup (never ran)');
    assert.deepEqual(lastRun(w), run({ lines: 1, verdict: 'runner-not-started', why }));
  });
}

test('past its budget of 1500 ms no text is worked out, and the runner still starts', (t) => {
  const w = world(t, { results: { F67: found('F67', 'a') } });
  quiet(hook(w, { fault: 'while (performance.now() < 1600);' }));
  assert.deepEqual(lastRun(w), run({ started: true, verdict: 'over-budget' }));
  assert.deepEqual(w.marks(), []);
});

test('a budget that runs out while the schedule is read keeps the late line and looks for no finding', (t) => {
  const w = world(t, { results: { F67: found('F67', 'a'), F68: result('F68') } });
  const slow = `{
  const real = fs.readdirSync;
  fs.readdirSync = (...args) => { while (performance.now() < 1600); return real(...args); };
}`;
  said(hook(w, { fault: slow }), 'Kaizen, late or failed: F63 daily memory backup (never ran)');
  assert.deepEqual(lastRun(w), run({ lines: 1, started: true, verdict: 'over-budget' }));
  assert.deepEqual(w.marks(), []);
});

// ---- every late function is named ----

test('a long reason of one function never hides another late or failed one', (t) => {
  const reason = `could not remove ${Array.from({ length: 9 }, (_, i) => `engram-2030050${i + 1}-090000.db`).join(', ')}`;
  const w = world(t, { results: { F63: result('F63', { status: 'failed', summary: reason }), F67: result('F67', { at: ago(96) }), F68: result('F68', { at: ago(96) }) } });
  const [line] = hook(w).out.split('\n');
  assert.ok(line.startsWith('Kaizen, late or failed: ') && line.length <= 300, line);
  for (const id of ['F63', 'F67', 'F68']) assert.match(line, new RegExp(`\\b${id}\\b`));
});

test('the reasons share what is left of the line, and a short one stays whole', (t) => {
  const long = (letter) => result(letter === 'a' ? 'F63' : 'F68', { status: 'failed', summary: letter.repeat(300) });
  const w = world(t, { results: { F63: long('a'), F67: result('F67', { at: ago(96) }), F68: long('b') } });
  const expected = `Kaizen, late or failed: F63 daily memory backup (${'a'.repeat(92)}...), F67 daily doctor (4 days old), F68 daily liveness check (${'b'.repeat(92)}...)`;
  assert.equal(expected.length, 300);
  said(hook(w), expected);
});

test('when even the names do not fit, the line says how many more there are', (t) => {
  const table = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`F1${String(i).padStart(2, '0')}`, { name: 'n'.repeat(30), every: 'week', graceHours: 24, kind: 'report', state: 'built' }]));
  const w = world(t, { table, results: {} });
  const [line] = hook(w).out.split('\n');
  assert.ok(line.length <= 300, String(line.length));
  assert.match(line, /^Kaizen, late or failed: (F1\d\d n{30} \([^)]*\.\.\.\), ){6}and 14 more$/);
});

test('a reason cannot look like the end of an item', (t) => {
  const w = world(t, { results: { ...allOk(), F63: result('F63', { status: 'failed', summary: 'broke (a), F68 daily liveness check (b), again' }) } });
  said(hook(w), 'Kaizen, late or failed: F63 daily memory backup (broke (a); F68 daily liveness check (b); again)');
});

test('format characters and line and paragraph separators become question marks', (t) => {
  const w = world(t, { results: { ...allOk(), F63: result('F63', { status: 'failed', summary: 'a\u2028b\u2029c\u202ed\u200be\ufeff' }), F67: found('F67', 'x\u{e0041}y') } });
  said(hook(w), 'Kaizen, late or failed: F63 daily memory backup (a?b?c?d?e?)', 'Kaizen, found: F67 daily doctor: x?y');
});

// ---- the checkout and the state folder ----

test('on Windows a root with no drive or share is no root, and one with them is looked at', (t) => {
  const w = world(t);
  if (process.platform === 'win32') {
    for (const root of [w.checkout.slice(2), w.checkout.slice(2).replace(/\\/g, '/')]) {
      said(hook(w, { root }), NO_ROOT);
      assert.deepEqual(lastRun(w), run({ lines: 1, verdict: 'no-root' }));
    }
  }
  quiet(hook(w, { root: w.checkout.replace(/\\/g, '/') }));
  assert.deepEqual(lastRun(w), run());
  // A share that does not exist is never read for real: the stand-in only records that the hook looked at it.
  const looked = path.join(w.root, 'looked');
  const fault = `{ const real = fs.statSync; fs.statSync = (target, ...rest) => { if (!String(target).includes('kaizen-no-host')) return real(target, ...rest); append(${JSON.stringify(looked)}, 'x'); throw Object.assign(new Error('injected fault'), { code: 'ENOENT' }); }; }`;
  for (const root of ['//kaizen-no-host/share/kaizen', process.platform === 'win32' ? '\\\\kaizen-no-host\\share\\kaizen' : '/kaizen-no-host']) said(hook(w, { root, fault }), NO_ROOT);
  assert.equal(fs.readFileSync(looked, 'utf8'), 'xx');
});

for (const [kind, options, fields] of [
  ['on a compaction', { source: 'compact' }, { source: 'compact' }],
  ['past the budget', { fault: 'while (performance.now() < 1600);' }, {}],
]) {
  test(`a state folder that cannot be listed starts no runner ${kind} either`, (t) => {
    const w = world(t, { results: {} });
    fs.rmSync(w.state, { recursive: true });
    fs.writeFileSync(w.state, 'not a folder');
    quiet(hook(w, options));
    failed(w, 'state', fields);
  });
}

test('the run line tells a damaged table from a state folder that cannot be listed', (t) => {
  const table = world(t, { table: '{ "F63": ' });
  quiet(hook(table));
  const folder = world(t, { results: {} });
  fs.rmSync(folder.state, { recursive: true });
  fs.writeFileSync(folder.state, 'not a folder');
  quiet(hook(folder));
  assert.notDeepEqual(lastRun(table), lastRun(folder));
});

// ---- a copy of the hook with a file missing ----

// The hook as an installed copy has it, without the files named.
function copyWithout(w, ...missing) {
  const hooks = path.join(w.root, 'copy', 'hooks');
  for (const file of ['daily-start/daily-start.mjs', 'daily-start/behind.mjs', 'lib/guard-core.mjs', 'lib/token-shapes.mjs']) {
    if (missing.includes(file)) continue;
    fs.mkdirSync(path.dirname(path.join(hooks, file)), { recursive: true });
    fs.copyFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), path.join(hooks, file));
  }
  return path.join(hooks, 'daily-start', 'daily-start.mjs');
}
const LATE_BACKUP = 'Kaizen, late or failed: F63 daily memory backup (never ran)';
const ONE_LATE = { results: { F67: result('F67'), F68: result('F68') } };

test('with behind.mjs missing the other lines are still said, and the run line says so', (t) => {
  const w = world(t, ONE_LATE);
  said(hook(w, { script: copyWithout(w, 'daily-start/behind.mjs') }), LATE_BACKUP);
  assert.deepEqual(lastRun(w), run({ lines: 1, started: true, compare: 'behind.mjs cannot be loaded' }));
});

for (const file of ['lib/guard-core.mjs', 'lib/token-shapes.mjs']) {
  test(`with ${file} missing it ends with 0, says its lines and leaves no run line`, (t) => {
    const w = world(t, ONE_LATE);
    said(hook(w, { script: copyWithout(w, file) }), LATE_BACKUP);
    assert.deepEqual(w.runs(), []);
  });
}

// ---- the variables of git ----

test('the runner gets none of the repository variables of the session, a name in small letters too, and keeps the git settings', async (t) => {
  const w = world(t, { results: {} });
  fs.writeFileSync(path.join(w.checkout, 'tools', 'daily', 'daily.mjs'), `import fs from 'node:fs';
fs.writeFileSync(new URL('../../vars.tmp', import.meta.url), JSON.stringify(Object.keys(process.env).filter((k) => /^GIT_/i.test(k))));
fs.renameSync(new URL('../../vars.tmp', import.meta.url), new URL('../../vars.json', import.meta.url));
`);
  const other = path.join(w.root, 'other', '.git');
  const settings = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: 'false' };
  const env = { GIT_DIR: other, GIT_INDEX_FILE: path.join(other, 'index'), GIT_WORK_TREE: w.root, GIT_COMMON_DIR: other, git_namespace: 'x', Git_Reference_Backend: 'x', ...settings };
  assert.equal(hook(w, { env }).status, 0);
  const file = path.join(w.checkout, 'vars.json');
  for (let i = 0; !fs.existsSync(file) && i < 400; i++) await nap(25);
  const given = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(given.filter((k) => !/^GIT_CONFIG/i.test(k)), []);
  assert.deepEqual(Object.keys(settings).filter((k) => !given.includes(k)), []);
});

// ---- once a day ----

test('the mark carries the local day, not the UTC day', (t) => {
  // Whatever the zone of this machine, the UTC day is another one in at least one of these two.
  for (const zone of ['Pacific/Kiritimati', 'Etc/GMT+12']) {
    const w = world(t, { results: { ...allOk(), F67: found('F67', 'a') } });
    hook(w, { env: { TZ: zone } });
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(NOW);
    assert.equal(w.marks().length, 1);
    assert.ok(w.marks()[0].startsWith(`found-${day}-F67-`), `${zone}: ${w.marks()}`);
  }
});

test('the same finding is said again on the next day', (t) => {
  const w = world(t, { results: { ...allOk(), F67: found('F67', 'a') } });
  said(hook(w), 'Kaizen, found: F67 daily doctor: a');
  const [mark] = w.marks();
  fs.renameSync(path.join(w.state, mark), path.join(w.state, mark.replace(TODAY, '2030-05-14')));
  said(hook(w, { session: 's-2' }), 'Kaizen, found: F67 daily doctor: a');
});

test('a table entry that is null is named, and a job beside it still starts the runner', (t) => {
  const w = world(t, { table: { F13: null, F63: TABLE.F63 }, results: {} });
  said(hook(w), 'Kaizen, late or failed: F13 (a bad table entry), F63 daily memory backup (never ran)');
  assert.equal(lastRun(w).started, true);
});

test('a finding that does not fit does not hide a shorter one after it', (t) => {
  const w = world(t, { results: { F63: found('F63', 'a'), F67: found('F67', 'y'.repeat(290)), F68: found('F68', 'z') } });
  said(hook(w), 'Kaizen, found: F63 daily memory backup: a, F68 daily liveness check: z');
});

// ---- entries, names and first items that are out of the ordinary ----

test('an entry the check calls bad is never asked for its due time', (t) => {
  const table = { F63: { ...TABLE.F63, every: { toString: null } }, F67: TABLE.F67 };
  const w = world(t, { table, results: { F63: result('F63') } });
  said(hook(w), 'Kaizen, late or failed: F63 daily memory backup (a bad table entry), F67 daily doctor (never ran)');
  assert.deepEqual(lastRun(w), run({ lines: 1, started: true }));
});

test('a checkout whose schedule module has no check of an entry still starts the runner', (t) => {
  const w = world(t, { results: {} });
  const module = path.join(w.checkout, 'checks', 'schedule.mjs');
  const text = fs.readFileSync(module, 'utf8');
  assert.ok(text.includes('export const usableEntry'));
  fs.writeFileSync(module, text.replace('export const usableEntry', 'const usableEntry'));
  assert.equal(hook(w).status, 0);
  assert.equal(lastRun(w).started, true);
});

test('on Windows two slashes with no share name after them are no root, and a long path still is one', (t) => {
  const w = world(t);
  if (process.platform !== 'win32') return;
  const rest = w.checkout.slice(2);
  for (const root of [`//${rest.replace(/\\/g, '/')}`, `\\\\${rest}`]) {
    said(hook(w, { root }), NO_ROOT);
    assert.deepEqual(lastRun(w), run({ lines: 1, verdict: 'no-root' }), root);
  }
  quiet(hook(w, { root: `//?/${w.checkout.replace(/\\/g, '/')}` }));
  assert.deepEqual(lastRun(w), run());
});

test('a key or a name cannot look like the end of an item either', (t) => {
  const report = (name) => ({ name, every: 'week', graceHours: 24, kind: 'report', state: 'built' });
  const w = world(t, { table: { F13: report('backup (never ran), F68 liveness'), 'x), F68': report('odd') }, results: {} });
  said(hook(w), 'Kaizen, late or failed: F13 backup (never ran); F68 liveness (never ran), x); F68 odd (a bad table entry)');
});

test('the characters that show nothing become question marks too', (t) => {
  const w = world(t, { results: { ...allOk(), F63: result('F63', { status: 'failed', summary: 'a\ufe0fb\ufe01c\u{e0101}d\u3164e\u115ff\u034fg' }), F67: found('F67', 'x\u3164y') } });
  said(hook(w), 'Kaizen, late or failed: F63 daily memory backup (a?b?c?d?e?f?g)', 'Kaizen, found: F67 daily doctor: x?y');
});

test('the mark of a later day stays: only those of an earlier day are removed', (t) => {
  const w = world(t);
  const later = 'found-2030-05-16-F67-0123456789abcdef.mark';
  fs.writeFileSync(path.join(w.state, later), '');
  hook(w);
  assert.deepEqual(w.marks(), [later]);
});

const report = (name) => ({ name, every: 'week', graceHours: 24, kind: 'report', state: 'built' });
const lateOf = (t, table) => hook(world(t, { table, results: {} })).out.split('\n')[0];

test('seven names of 30 characters: six are named and the seventh is counted', (t) => {
  const line = lateOf(t, Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`F1${i}`, report('n'.repeat(30))])));
  assert.ok(line.length <= 300, String(line.length));
  assert.match(line, /^Kaizen, late or failed: (F1\d n{30} \([^)]*\), ){6}and 1 more$/);
});

test('a first name too long for the line is cut: its reason and the count of the rest stay', (t) => {
  const expected = `Kaizen, late or failed: F13 ${'n'.repeat(245)}... (never ran), and 1 more`;
  assert.equal(expected.length, 300);
  assert.equal(lateOf(t, { F13: report('n'.repeat(262)), F42: report('short') }), expected);
});

test('the only late function keeps its reason when its name alone is too long', (t) => {
  const expected = `Kaizen, late or failed: F13 ${'n'.repeat(257)}... (never ran)`;
  assert.equal(expected.length, 300);
  assert.equal(lateOf(t, { F13: report('n'.repeat(268)) }), expected);
});
