// The daily doctor and liveness jobs. The end to end tests run a copy of the job in a scratch checkout whose checks are fake
// scripts that print what the test says, with a scratch home and temp folder, so nothing of the real machine is read or written.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, mock } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isDue, loadTable, readResult, stateDir, writeResult } from '../../checks/schedule.mjs';
import { doctorResult, livenessResult, saveReport } from './health-jobs.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-health-jobs-')));
after(() => fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 10 }));

const put = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};
const preload = (code) => ['--import', `data:text/javascript,${encodeURIComponent(code)}`];
// Makes one fs call of the job fail for the paths that end with `ends`.
const breakFs = (call, ends) => preload(`import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
const real = fs.${call};
fs.${call} = (p, ...rest) => { if (String(p).endsWith(${JSON.stringify(ends)})) throw Object.assign(new Error('secret-fs-text'), { code: 'EPERM' }); return real(p, ...rest); };
syncBuiltinESMExports();`);
// Makes the child call of the job answer `answer` instead of running anything.
const fakeSpawn = (answer) => preload(`import cp from 'node:child_process'; import { syncBuiltinESMExports } from 'node:module';
cp.spawnSync = () => (${JSON.stringify(answer)});
syncBuiltinESMExports();`);

const FAKE_CHECK = `import fs from 'node:fs';
if (process.env.FAKE_ARGS) fs.writeFileSync(process.env.FAKE_ARGS, JSON.stringify(process.argv.slice(2)));
process.stdout.write(process.env.FAKE_STDOUT ?? '');
process.stderr.write(process.env.FAKE_STDERR ?? '');
if (process.env.FAKE_BIG) process.stdout.write('x'.repeat(Number(process.env.FAKE_BIG)));
process.exitCode = Number(process.env.FAKE_EXIT ?? 0);
`;

const DOCTOR_OUT = [
  'OK core: core block is current',
  'BROKEN hooks: 2 scripts are stale in C:/Users/private/path',
  'MISSING pi: optional adapter',
  'UNKNOWN instructions-core: no instruction loads recorded yet',
  'BROKEN liveness: 3/5 live',
  'BROKEN liveness-hook:git-guard: not wired (owner: none)',
  'BROKEN schedule: SCHEDULE OPEN 1',
  'NEVER F63 daily memory backup',
  '',
].join('\n');
const LIVENESS_OUT = [
  'OK liveness-tool:memcheck: live (last 2026-01-02)',
  'BROKEN liveness-hook:git-guard: not wired in settings.json (owner: none)',
  'DORMANT liveness-skill:tdd: trigger x at 2026-01-01 has no run (owner: none)',
  'BROKEN liveness-check:doctor: exit 1 on 2026-01-02 (owner: none)',
  'liveness: 1/4 live, 1 dormant, 2 broken, 0 unknown, 3 excepted, 1 idle (skill:docs) (12 ms)',
  '',
].join('\n');
const HEALTHY = {
  doctor: 'OK core: core block is current\n',
  liveness: 'liveness: 4/4 live, 0 dormant, 0 broken, 0 unknown (9 ms)\n',
};

let worlds = 0;
function world() {
  const root = path.join(ROOT, `w${++worlds}`);
  const w = { root, home: path.join(root, 'home'), tmp: path.join(root, 'tmp'), checkout: path.join(root, 'checkout') };
  for (const folder of [w.home, w.tmp]) fs.mkdirSync(folder, { recursive: true });
  w.script = path.join(w.checkout, 'tools', 'daily', 'health-jobs.mjs');
  put(w.script, fs.readFileSync(path.join(HERE, 'health-jobs.mjs'), 'utf8'));
  put(path.join(w.checkout, 'checks', 'schedule.mjs'), fs.readFileSync(path.join(HERE, '..', '..', 'checks', 'schedule.mjs'), 'utf8'));
  for (const name of ['doctor', 'liveness']) put(path.join(w.checkout, 'checks', `${name}.mjs`), FAKE_CHECK);
  w.state = stateDir(w.home);
  w.run = (args, env = {}, nodeArgs = []) => {
    const base = { ...process.env };
    for (const key of Object.keys(base)) if (/^(ENGRAM_|KAIZEN_|FAKE_)/i.test(key)) delete base[key];
    return spawnSync(process.execPath, [...nodeArgs, w.script, ...args], {
      encoding: 'utf8', timeout: 60000, cwd: root,
      env: { ...base, HOME: w.home, USERPROFILE: w.home, TEMP: w.tmp, TMP: w.tmp, TMPDIR: w.tmp, KAIZEN_GUARD_HOME: path.join(root, 'guard'), ...env },
    });
  };
  // Runs a job as the runner does and returns what it said, after the runner's writer has accepted it.
  w.job = (kind, env, nodeArgs) => {
    const r = w.run([kind, '--home', w.home], env, nodeArgs);
    assert.equal(r.status, 0, r.stderr);
    const lines = r.stdout.trimEnd().split('\n');
    assert.equal(lines.length, 1, r.stdout);
    const said = JSON.parse(/^RESULT (.*)$/.exec(lines[0])[1]);
    writeResult(w.home, { schema: 1, id: kind === 'doctor' ? 'F67' : 'F68', at: new Date().toISOString(), ...said });
    return said;
  };
  w.reports = () => (fs.existsSync(w.state) ? fs.readdirSync(w.state).filter((n) => n.endsWith('.txt')) : []);
  w.report = () => fs.readFileSync(path.join(w.state, w.reports()[0]), 'utf8');
  return w;
}

// ---- the table ----

test('the shipped table has the daily doctor and liveness check built, with their commands', () => {
  const table = loadTable();
  assert.equal(table.F67.state, 'built');
  assert.deepEqual(table.F67.command, ['tools/daily/health-jobs.mjs', 'doctor']);
  assert.equal(table.F68.state, 'built');
  assert.deepEqual(table.F68.command, ['tools/daily/health-jobs.mjs', 'liveness']);
});

// ---- the doctor ----

test('a doctor with every line OK is ok', () => {
  assert.deepEqual(doctorResult({ code: 0, stdout: 'OK core: current\nOK tools: 4 tools present\n' }),
    { status: 'ok', summary: '0 broken, 0 unknown', named: [] });
});

test('broken soft lines only are ok, and unknown items are counted and not broken', () => {
  const stdout = 'OK core: x\nBROKEN liveness: 1/2 live\nBROKEN start-context: over\nBROKEN schedule: SCHEDULE OPEN 2\n';
  assert.deepEqual(doctorResult({ code: 4, stdout }), { status: 'ok', summary: '0 broken, 0 unknown', named: [] });
  assert.deepEqual(doctorResult({ code: 3, stdout: 'OK core: x\nUNKNOWN hooks: cannot read\nUNKNOWN pi: cannot read\n' }),
    { status: 'ok', summary: '0 broken, 2 unknown', named: [] });
});

test('broken lines are found by name only: no soft line, no component line, nothing after the colon', () => {
  assert.deepEqual(doctorResult({ code: 1, stdout: DOCTOR_OUT }), { status: 'found', summary: '1 broken, 1 unknown', named: ['hooks'] });
  assert.deepEqual(doctorResult({ code: 1, stdout: DOCTOR_OUT.replace(/\n/g, '\r\n') }).named, ['hooks']);
  const required = 'OK core: x\nBROKEN engram: engram is not on PATH\nBROKEN guard-git.x: smoke\n';
  assert.deepEqual(doctorResult({ code: 5, stdout: required }).named, ['engram', 'guard-git.x']);
});

test('with exit 1 and only soft lines broken, those are named', () => {
  const stdout = 'OK core: x\nBROKEN liveness: checks/liveness.mjs is missing\nBROKEN schedule: SCHEDULE OPEN 1\n';
  assert.deepEqual(doctorResult({ code: 1, stdout }), { status: 'found', summary: '2 broken, 0 unknown', named: ['liveness', 'schedule'] });
});

// The doctor names a check whose module it cannot run on a line that is soft otherwise. Its words are read from its source,
// so a change of them there is seen here.
test('a soft line that says its module is missing or cannot be loaded is broken, also beside other broken lines', () => {
  const source = fs.readFileSync(path.join(HERE, '..', '..', 'checks', 'doctor.mjs'), 'utf8');
  const lines = [...source.matchAll(/'(checks\/(liveness|schedule)\.mjs [^'\n]+)'/g)];
  assert.equal(lines.length, 4, lines.map((m) => m[1]).join('\n'));
  for (const [, detail, name] of lines) {
    for (const eol of ['\n', '\r\n']) {
      const stdout = ['OK core: x', 'BROKEN hooks: stale', `BROKEN ${name}: ${detail}`, 'BROKEN start-context: over', ''].join(eol);
      assert.deepEqual(doctorResult({ code: 1, stdout }), { status: 'found', summary: '2 broken, 0 unknown', named: ['hooks', name] }, detail);
    }
    // Also with the exit of soft lines only.
    assert.deepEqual(doctorResult({ code: 4, stdout: `OK core: x\nBROKEN ${name}: ${detail}\n` }).named, [name], detail);
  }
});

test('a project store that is not in order, alone, is found and named', () => {
  assert.deepEqual(doctorResult({ code: 4, stdout: 'OK core: x\nBROKEN project-store: 1 problem(s)\n' }).named, ['project-store']);
});

test('only a line feed ends a line: what follows a line or paragraph separator is not read as a line, nor the line dropped', () => {
  for (const separator of ['\u2028', '\u2029']) {
    const doctor = `OK core: a${separator}BROKEN My-private-text: b\nBROKEN hooks: c${separator}d\r\nBROKEN liveness: e${separator}checks/liveness.mjs cannot be loaded\n`;
    assert.deepEqual(doctorResult({ code: 1, stdout: doctor }), { status: 'found', summary: '2 broken, 0 unknown', named: ['hooks', 'liveness'] });
    const liveness = `DORMANT liveness-skill:x: a${separator}BROKEN liveness-private:y: b\nBROKEN liveness-hook:z: c${separator}d\n`
      + 'liveness: 1/3 live, 1 dormant, 1 broken, 0 unknown (1 ms)\n';
    assert.deepEqual(livenessResult({ code: 1, stdout: liveness }), { status: 'found', summary: '1 broken, 1 dormant, 0 unknown', named: ['hook:z'] });
    const none = `OK liveness-tool:x: a${separator}liveness: 1/1 live, 0 dormant, 0 broken, 0 unknown\n`;
    assert.equal(livenessResult({ code: 0, stdout: none }).status, 'failed');
  }
});

test('a doctor output that cannot be read is failed, never ok', () => {
  const failed = (code, stdout) => {
    const r = doctorResult({ code, stdout });
    assert.equal(r.status, 'failed', `${code} ${stdout}`);
    assert.deepEqual(r.named, []);
    assert.match(r.summary, /^the doctor gave no readable result/);
  };
  failed(0, '');
  failed(0, 'usage: node checks/doctor.mjs\n');
  failed(1, 'node:internal/modules/cjs/loader\nError: Cannot find module\n');
  failed(2, 'OK core: x\n');
  failed(7, 'BROKEN core: x\n');
  failed(null, 'OK core: x\n');
  // An exit that says something is broken with no line that does.
  for (const code of [1, 4, 5]) failed(code, 'OK core: x\n');
  // A component line is not an item.
  failed(0, 'BROKEN liveness-hook:git-guard: not wired\n');
});

// ---- the liveness check ----

test('a liveness check with 0 broken is ok, also when some are dormant', () => {
  assert.deepEqual(livenessResult({ code: 0, stdout: HEALTHY.liveness }),
    { status: 'ok', summary: '0 broken, 0 dormant, 0 unknown', named: [] });
  assert.deepEqual(livenessResult({ code: 1, stdout: 'DORMANT liveness-skill:tdd: x\nliveness: 2/5 live, 2 dormant, 0 broken, 1 unknown (3 ms)\n' }),
    { status: 'ok', summary: '0 broken, 2 dormant, 1 unknown', named: [] });
});

test('broken components are found by name, and the summary has the counts', () => {
  const want = { status: 'found', summary: '2 broken, 1 dormant, 0 unknown', named: ['hook:git-guard', 'check:doctor'] };
  assert.deepEqual(livenessResult({ code: 1, stdout: LIVENESS_OUT }), want);
  assert.deepEqual(livenessResult({ code: 1, stdout: LIVENESS_OUT.replace(/\n/g, '\r\n') }), want);
});

test('a liveness output that cannot be read is failed, never ok', () => {
  const failed = (code, stdout) => {
    const r = livenessResult({ code, stdout });
    assert.equal(r.status, 'failed', `${code} ${stdout}`);
    assert.deepEqual(r.named, []);
    assert.match(r.summary, /^the liveness check gave no readable result/);
  };
  failed(0, '');
  failed(1, 'BROKEN liveness-hook:x: not wired\n');
  failed(1, 'liveness: cannot run: no components\n');
  failed(null, HEALTHY.liveness);
  failed(2, HEALTHY.liveness);
  // An exit that says something is wrong with a summary that does not.
  failed(1, HEALTHY.liveness);
  // The count of the summary and the lines must agree, both ways.
  failed(1, 'liveness: 3/4 live, 0 dormant, 1 broken, 0 unknown (1 ms)\n');
  failed(1, 'BROKEN liveness-hook:x: y\nliveness: 3/4 live, 1 dormant, 0 broken, 0 unknown (1 ms)\n');
});

// ---- the report ----

test('a report is named by the local day, holds the text and leaves no temporary file', () => {
  const home = path.join(ROOT, 'report-day');
  const early = saveReport(home, 'doctor', 'first\n', new Date(2026, 0, 2, 0, 5).getTime());
  assert.equal(early, path.join(stateDir(home), 'doctor-2026-01-02.txt'));
  assert.equal(saveReport(home, 'doctor', 'second\n', new Date(2026, 0, 2, 23, 55).getTime()), early);
  assert.equal(fs.readFileSync(early, 'utf8'), 'second\n');
  assert.deepEqual(fs.readdirSync(stateDir(home)), ['doctor-2026-01-02.txt']);
});

test('a rename of the report refused for a moment is tried again', () => {
  const home = path.join(ROOT, 'report-busy');
  const real = fs.renameSync;
  let calls = 0;
  const busy = mock.method(fs, 'renameSync', (...a) => {
    if (++calls < 3) throw Object.assign(new Error('busy'), { code: 'EPERM' });
    return real(...a);
  });
  let file;
  try { file = saveReport(home, 'doctor', 'kept', new Date(2026, 0, 2, 12).getTime()); } finally { busy.mock.restore(); }
  assert.equal(calls, 3);
  assert.equal(fs.readFileSync(file, 'utf8'), 'kept');
  assert.deepEqual(fs.readdirSync(stateDir(home)), ['doctor-2026-01-02.txt']);
});

test('a link at the temporary name of a report is not written through', () => {
  const home = path.join(ROOT, 'report-link');
  const dir = stateDir(home);
  const mine = put(path.join(ROOT, 'report-link-mine.txt'), 'mine');
  const temp = path.join(dir, `doctor-2026-01-02.txt.${process.pid}.tmp`);
  const now = new Date(2026, 0, 2, 12).getTime();
  fs.mkdirSync(dir, { recursive: true });
  fs.linkSync(mine, temp);
  const file = saveReport(home, 'doctor', 'report', now);
  assert.equal(fs.readFileSync(mine, 'utf8'), 'mine');
  assert.equal(fs.readFileSync(file, 'utf8'), 'report');
  assert.deepEqual(fs.readdirSync(dir), ['doctor-2026-01-02.txt']);
  // One that appears after the removal stops the create.
  fs.linkSync(mine, temp);
  const real = fs.rmSync;
  let skipped = false;
  const remove = mock.method(fs, 'rmSync', (...a) => {
    if (skipped) return real(...a);
    skipped = true;
  });
  try { assert.throws(() => saveReport(home, 'doctor', 'again', now), { code: 'EEXIST' }); } finally { remove.mock.restore(); }
  assert.equal(fs.readFileSync(mine, 'utf8'), 'mine');
});

test('the report just written stays, also with 30 reports dated ahead of it', () => {
  const home = path.join(ROOT, 'report-ahead');
  for (let i = 1; i <= 30; i++) put(path.join(stateDir(home), `doctor-2030-01-${String(i).padStart(2, '0')}.txt`), 'ahead');
  const file = saveReport(home, 'doctor', 'today', new Date(2026, 0, 2, 12).getTime());
  assert.equal(fs.readFileSync(file, 'utf8'), 'today');
  assert.equal(fs.readdirSync(stateDir(home)).length, 31);
});

test('the last 30 reports of a kind stay, by the date in the name, and no other file is touched', () => {
  const home = path.join(ROOT, 'report-keep');
  const dir = stateDir(home);
  const day = (i) => new Date(Date.UTC(2026, 0, i)).toISOString().slice(0, 10);
  // Written newest first, so the order on disk is the reverse of the order by name.
  for (let i = 29; i >= 1; i--) put(path.join(dir, `doctor-${day(i)}.txt`), 'x');
  const others = ['F67.json', 'runner.lock', `liveness-${day(1)}.txt`, 'doctor-2020-01-01.txt.bak', 'my-doctor-2020-01-01.txt', 'doctor-notes.txt'];
  for (const name of others) put(path.join(dir, name), name);
  fs.mkdirSync(path.join(dir, 'doctor-2019-01-01.txt'));
  const reports = () => fs.readdirSync(dir).filter((n) => /^doctor-2026-\d\d-\d\d\.txt$/.test(n)).sort();
  saveReport(home, 'doctor', 'thirty', new Date(2026, 0, 30, 12).getTime());
  assert.equal(reports().length, 30);
  assert.equal(reports()[0], `doctor-${day(1)}.txt`);
  saveReport(home, 'doctor', 'thirty one', new Date(2026, 0, 31, 12).getTime());
  assert.equal(reports().length, 30);
  assert.equal(reports()[0], `doctor-${day(2)}.txt`);
  assert.equal(reports()[29], `doctor-${day(31)}.txt`);
  for (const name of others) assert.equal(fs.readFileSync(path.join(dir, name), 'utf8'), name, name);
  assert.ok(fs.statSync(path.join(dir, 'doctor-2019-01-01.txt')).isDirectory());
});

// ---- the jobs ----

test('the doctor job runs the check of the checkout on the home, saves its whole output and says one line', () => {
  const w = world();
  const args = path.join(w.root, 'args.json');
  const said = w.job('doctor', { FAKE_STDOUT: DOCTOR_OUT, FAKE_STDERR: 'a warning\n', FAKE_EXIT: '1', FAKE_ARGS: args });
  assert.deepEqual(JSON.parse(fs.readFileSync(args, 'utf8')), ['--home', w.home, '--kaizen', w.checkout]);
  assert.match(w.reports()[0], /^doctor-\d{4}-\d{2}-\d{2}\.txt$/);
  assert.deepEqual(said, { status: 'found', summary: '1 broken, 1 unknown', named: ['hooks'], artifact: path.join(w.state, w.reports()[0]) });
  assert.equal(w.report(), `${DOCTOR_OUT}a warning\n`);
});

test('the liveness job runs the check of the checkout on the home, saves its whole output and says one line', () => {
  const w = world();
  const args = path.join(w.root, 'args.json');
  const said = w.job('liveness', { FAKE_STDOUT: LIVENESS_OUT, FAKE_EXIT: '1', FAKE_ARGS: args });
  assert.deepEqual(JSON.parse(fs.readFileSync(args, 'utf8')), ['--home', w.home, '--kaizen', w.checkout]);
  assert.match(w.reports()[0], /^liveness-\d{4}-\d{2}-\d{2}\.txt$/);
  assert.deepEqual(said, {
    status: 'found', summary: '2 broken, 1 dormant, 0 unknown', named: ['hook:git-guard', 'check:doctor'],
    artifact: path.join(w.state, w.reports()[0]),
  });
  assert.equal(w.report(), LIVENESS_OUT);
});

test('a healthy liveness job is ok with 0 broken and a report of the day', () => {
  const w = world();
  const said = w.job('liveness', { FAKE_STDOUT: HEALTHY.liveness });
  assert.match(w.reports()[0], /^liveness-\d{4}-\d{2}-\d{2}\.txt$/);
  assert.deepEqual(said, { status: 'ok', summary: '0 broken, 0 dormant, 0 unknown', named: [], artifact: path.join(w.state, w.reports()[0]) });
  assert.equal(w.report(), HEALTHY.liveness);
});

test('without --home the home of the user is used', () => {
  const w = world();
  const r = w.run(['doctor'], { FAKE_STDOUT: HEALTHY.doctor });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^RESULT \{"status":"ok"/);
  assert.equal(w.reports().length, 1);
});

for (const kind of ['doctor', 'liveness']) {
  test(`a ${kind} check that cannot run or prints nothing readable is failed`, () => {
    const w = world();
    const silent = w.job(kind, {});
    assert.equal(silent.status, 'failed');
    assert.match(silent.summary, /gave no readable result \(exit 0\)$/);
    fs.rmSync(path.join(w.checkout, 'checks', `${kind}.mjs`));
    const gone = w.job(kind, {});
    assert.equal(gone.status, 'failed');
    assert.match(gone.summary, /gave no readable result \(exit 1\)$/);
    // What node said about it is in the report, not in the result.
    assert.match(w.report(), /Cannot find module/);
    assert.equal(gone.artifact, path.join(w.state, w.reports()[0]));
  });

  test(`a ${kind} check that prints more than the buffer is failed`, () => {
    const w = world();
    const said = w.job(kind, { FAKE_STDOUT: HEALTHY[kind], FAKE_BIG: String(20 * 1024 * 1024) });
    assert.equal(said.status, 'failed');
    assert.match(said.summary, /did not end by itself \(ENOBUFS\)$/);
    assert.deepEqual(said.named, []);
  });

  test(`a ${kind} check that ends by a signal or cannot start is failed, even with a good output`, () => {
    const w = world();
    const killed = w.job(kind, {}, fakeSpawn({ status: null, signal: 'SIGTERM', stdout: HEALTHY[kind], stderr: '' }));
    assert.equal(killed.status, 'failed');
    assert.match(killed.summary, /did not end by itself \(signal SIGTERM\)$/);
    assert.equal(w.report(), HEALTHY[kind]);
    const unstarted = w.job(kind, {}, fakeSpawn({ error: { code: 'EAGAIN' }, status: null, signal: null, stdout: null, stderr: null }));
    assert.equal(unstarted.status, 'failed');
    assert.match(unstarted.summary, /did not end by itself \(EAGAIN\)$/);
  });
}

for (const [call, ends] of [['mkdirSync', 'schedule'], ['writeFileSync', '.tmp'], ['renameSync', '.tmp']]) {
  test(`a report that cannot be saved (${call}) is failed, never ok`, () => {
    const w = world();
    const said = w.job('doctor', { FAKE_STDOUT: HEALTHY.doctor }, breakFs(call, ends));
    assert.deepEqual(said, { status: 'failed', summary: 'the report could not be saved (EPERM)', named: [], artifact: null });
    if (call === 'renameSync') assert.deepEqual(fs.readdirSync(w.state).filter((n) => n.endsWith('.tmp')), []);
  });
}

for (const [call, ends] of [['readdirSync', 'schedule'], ['rmSync', '-01.txt']]) {
  test(`old reports that cannot be listed or removed (${call}) are failed, and the saved report and its names are kept`, () => {
    const w = world();
    // 30 older reports, so the run has one to remove.
    for (let i = 1; i <= 30; i++) put(path.join(w.state, `doctor-2000-${String(i).padStart(2, '0')}-01.txt`), 'old');
    const said = w.job('doctor', { FAKE_STDOUT: DOCTOR_OUT, FAKE_EXIT: '1' }, breakFs(call, ends));
    const today = w.reports().find((name) => !name.startsWith('doctor-2000-'));
    assert.deepEqual(said, {
      status: 'failed', summary: 'an old report could not be listed or removed (EPERM)', named: ['hooks'], artifact: path.join(w.state, today),
    });
    assert.equal(fs.readFileSync(said.artifact, 'utf8'), DOCTOR_OUT);
  });
}

test('a result of today makes the job quiet, and the next day it is due', () => {
  const w = world();
  const said = w.job('liveness', { FAKE_STDOUT: LIVENESS_OUT, FAKE_EXIT: '1' });
  writeResult(w.home, { schema: 1, id: 'F68', at: new Date(2026, 0, 2, 0, 1).toISOString(), ...said });
  const entry = loadTable().F68;
  assert.equal(isDue(entry, readResult(w.home, 'F68'), new Date(2026, 0, 2, 23, 59).getTime()), false);
  assert.equal(isDue(entry, readResult(w.home, 'F68'), new Date(2026, 0, 3, 0, 1).getTime()), true);
});

test('a missing or unknown job, or an option with no value, is a usage error that runs nothing', () => {
  const w = world();
  const args = path.join(w.root, 'args.json');
  for (const argv of [[], ['other'], ['doctor', '--home'], ['doctor', 'liveness'], ['doctor', '--home', '--x']]) {
    const r = w.run(argv, { FAKE_ARGS: args });
    assert.equal(r.status, 2, argv.join(' '));
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /^usage: node tools\/daily\/health-jobs\.mjs/);
  }
  assert.equal(fs.existsSync(args), false);
  assert.deepEqual(w.reports(), []);
});
