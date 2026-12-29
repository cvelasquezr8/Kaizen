// An install on <home>/.claude writes the daily doctor's result from the doctor run it already does. Every run is a child with
// a scratch home of its own and no tools layer; the doctor is a stub that says what the test asks it to say.
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { isDue, loadTable, readResult, stateDir, writeResult } from '../../checks/schedule.mjs';
import { REPO, tmp, read, write, fakeRoot, registerCleanup } from './install-fixture.mjs';

registerCleanup(after);

const STUB = `const say = JSON.parse(process.env.STUB_DOCTOR);
process.stdout.write(say.out);
process.stderr.write(say.err ?? '');
process.exitCode = say.code;
`;
// Loaded before the installer: makes one call of it fail, the one FAULT names.
const PRELOAD = `import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const fault = process.env.FAULT;
if (fault === 'no-start' || fault === 'killed') {
  const real = childProcess.spawnSync;
  childProcess.spawnSync = (command, args, options) => {
    if (!String(args?.[0]).replace(/\\\\/g, '/').endsWith('/checks/doctor.mjs')) return real(command, args, options);
    if (fault === 'killed') return { status: null, signal: 'SIGKILL', stdout: 'OK core: cut short\\n', stderr: '' };
    return { status: null, signal: null, stdout: null, stderr: null, error: Object.assign(new Error('injected spawn ENOENT'), { code: 'ENOENT' }) };
  };
  syncBuiltinESMExports();
}
if (fault === 'prune') {
  const real = fs.readdirSync;
  fs.readdirSync = (dir, options) => {
    if (String(dir).replace(/\\\\/g, '/').endsWith('/state/schedule')) throw Object.assign(new Error('EPERM: injected readdir'), { code: 'EPERM' });
    return real(dir, options);
  };
}
`;

// A copy of Kaizen with the stub doctor and, unless told otherwise, the schedule module the result is written with.
function makeRoot({ schedule = true } = {}) {
  const root = fakeRoot();
  write(`${root}/checks/doctor.mjs`, STUB);
  if (schedule) fs.copyFileSync(`${REPO}/checks/schedule.mjs`, `${root}/checks/schedule.mjs`);
  return root;
}

let ROOT;
let preload;
before(() => {
  ROOT = makeRoot();
  const file = `${tmp()}/faults.mjs`;
  write(file, PRELOAD);
  preload = pathToFileURL(file).href;
});

const HEALTHY = { out: 'OK core: fine\nUNKNOWN adapters: not checked\n', err: 'a note on stderr\n', code: 0 };
const BROKEN = { out: 'BROKEN core: stale\nOK skills: fine\n', code: 1 };

// The installer as a child whose home is `home`.
function run(home, args, { doctor = HEALTHY, fault = '', root = ROOT } = {}) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, STUB_DOCTOR: JSON.stringify(doctor), FAULT: fault };
  const r = spawnSync(process.execPath, ['--import', preload, `${root}/tools/install/install.mjs`, ...args], { encoding: 'utf8', cwd: root, env });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const install = (home, options, target = `${home}/.claude`) => run(home, ['--target', target, '--no-tools', '--yes'], options);

const resultFile = (home) => `${stateDir(home)}/F67.json`;
const resultOf = (home) => readResult(home, 'F67');
const NOT_WRITTEN = /^daily doctor result not written: .+$/gm;
const notWritten = (out) => out.match(NOT_WRITTEN) ?? [];
// Every file of a schedule state folder anywhere under dir.
const stateFiles = (dir) => fs.readdirSync(dir, { recursive: true }).map((f) => f.replace(/\\/g, '/')).filter((f) => /(^|\/)state\/schedule\//.test(f));

test('[doctor-result] the children really have the scratch home the test gives them', () => {
  const home = tmp();
  const r = spawnSync(process.execPath, ['-p', 'require("node:os").homedir()'], { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home } });
  assert.equal(path.resolve(r.stdout.trim()), path.resolve(home));
});

test('[doctor-result] an install on <home>/.claude writes the result and the report, and the job of the day is quiet', () => {
  const home = tmp();
  const before = Date.now();
  const r = install(home);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /^OK core: fine$/m);
  assert.deepEqual(notWritten(r.out), []);

  const result = resultOf(home);
  const { at, artifact, ...rest } = result;
  assert.deepEqual(rest, { schema: 1, id: 'F67', status: 'ok', summary: '0 broken, 1 unknown', named: [] });
  assert.ok(Date.parse(at) >= before && Date.parse(at) <= Date.now(), at);
  assert.equal(path.dirname(artifact), path.join(path.resolve(home), '.claude', 'kaizen', 'state', 'schedule'));
  assert.match(path.basename(artifact), /^doctor-\d{4}-\d{2}-\d{2}\.txt$/);
  assert.equal(read(artifact), `${HEALTHY.out}${HEALTHY.err}`);
  const table = loadTable(`${REPO}/checks/schedule.json`);
  assert.equal(isDue(table.F67, result, Date.parse(at) + 1000), false);
});

test('[doctor-result] a broken install is found by name, and the exit of the install stays the doctor one', () => {
  const home = tmp();
  const r = install(home, { doctor: BROKEN });
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.out, /^BROKEN core: stale$/m);
  assert.deepEqual(notWritten(r.out), []);
  const { status, named } = resultOf(home);
  assert.deepEqual({ status, named }, { status: 'found', named: ['core'] });
});

test('[doctor-result] the default target and a link to <home>/.claude write it too, over an earlier failed result', () => {
  const home = tmp();
  writeResult(home, { schema: 1, id: 'F67', at: new Date(0).toISOString(), status: 'failed', summary: 'earlier', named: [], artifact: null });
  const r = run(home, ['--no-tools', '--yes']);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(resultOf(home).status, 'ok');

  const linked = tmp();
  fs.mkdirSync(`${linked}/.claude`);
  const other = `${tmp()}/.claude`;
  fs.symlinkSync(`${linked}/.claude`, other, 'junction');
  const l = install(linked, {}, other);
  assert.equal(l.code, 0, l.out + l.err);
  assert.equal(resultOf(linked).status, 'ok');
});

test('[doctor-result] a project, a worker profile and any other target write nothing and say nothing', () => {
  for (const target of ['project/.claude', '.claude-worker', 'elsewhere']) {
    const home = tmp();
    const r = install(home, {}, `${home}/${target}`);
    assert.equal(r.code, 0, `${target}: ${r.out}${r.err}`);
    assert.deepEqual(notWritten(r.out), [], target);
    assert.deepEqual(stateFiles(home), [], target);
  }
});

test('[doctor-result] --plan, a run without --yes and an uninstall write nothing', () => {
  const home = tmp();
  const args = ['--target', `${home}/.claude`, '--no-tools'];
  assert.equal(run(home, [...args, '--plan']).code, 0);
  assert.equal(run(home, args).code, 2);
  assert.ok(!fs.existsSync(`${home}/.claude`));

  assert.equal(install(home).code, 0);
  fs.rmSync(stateDir(home), { recursive: true });
  const u = run(home, [...args, '--uninstall', '--yes']);
  assert.equal(u.code, 0, u.out + u.err);
  assert.deepEqual(stateFiles(home), []);
});

test('[doctor-result] a doctor that could not start, was killed or printed nothing readable writes failed', () => {
  const cases = [
    ['could not start', { fault: 'no-start' }, 1, 'the doctor gave no readable result (no exit code)'],
    ['was killed', { fault: 'killed' }, 1, 'the doctor gave no readable result (no exit code)'],
    ['printed nothing', { doctor: { out: '', code: 0 } }, 0, 'the doctor gave no readable result (exit 0)'],
    ['printed no doctor line', { doctor: { out: 'nothing to read here\n', code: 1 } }, 1, 'the doctor gave no readable result (exit 1)'],
  ];
  for (const [what, options, code, summary] of cases) {
    const home = tmp();
    const r = install(home, options);
    assert.equal(r.code, code, `${what}: ${r.out}${r.err}`);
    assert.deepEqual(notWritten(r.out), [], what);
    const got = resultOf(home);
    assert.deepEqual({ status: got.status, summary: got.summary, named: got.named }, { status: 'failed', summary, named: [] }, what);
  }
});

test('[doctor-result] a doctor that could not start says why on stderr', () => {
  const r = install(tmp(), { fault: 'no-start' });
  assert.match(r.err, /injected spawn ENOENT/);
});

// The install ends as it would have, the doctor output is there, and one line after it says why there is no result.
function assertNotWritten(r, code, reason) {
  assert.equal(r.code, code, r.out + r.err);
  assert.match(r.out, /^OK core: fine$|^BROKEN core: stale$/m);
  const lines = notWritten(r.out);
  assert.equal(lines.length, 1, r.out);
  assert.match(lines[0], reason);
  assert.ok(r.out.indexOf(lines[0]) > r.out.search(/^(OK|BROKEN) core: /m), r.out);
}

test('[doctor-result] a report that cannot be saved is one line and no result', () => {
  for (const [doctor, code] of [[HEALTHY, 0], [BROKEN, 1]]) {
    const home = tmp();
    write(stateDir(home), 'a file where the state folder goes\n');
    assertNotWritten(install(home, { doctor }), code, /EEXIST|ENOTDIR/);
  }
});

test('[doctor-result] old reports that cannot be listed are one line and no result, with the report of the day saved', () => {
  const home = tmp();
  assertNotWritten(install(home, { fault: 'prune' }), 0, /EPERM: injected readdir/);
  assert.equal(resultOf(home), null);
  assert.equal(stateFiles(home).filter((f) => /doctor-.*\.txt$/.test(f)).length, 1);
});

test('[doctor-result] a result that cannot be written is one line and leaves no half file', () => {
  const home = tmp();
  fs.mkdirSync(resultFile(home), { recursive: true });
  assertNotWritten(install(home), 0, /EPERM|EACCES|EISDIR|ENOTEMPTY|EEXIST/);
  assert.deepEqual(stateFiles(home).filter((f) => f.endsWith('.tmp')), []);
});

test('[doctor-result] a module of the checkout that cannot be loaded is one line and no result', () => {
  const noSchedule = makeRoot({ schedule: false });
  const noJobs = makeRoot();
  fs.rmSync(`${noJobs}/tools/daily/health-jobs.mjs`);
  for (const [root, missing] of [[noSchedule, /schedule\.mjs/], [noJobs, /health-jobs\.mjs/]]) {
    const home = tmp();
    assertNotWritten(install(home, { root }), 0, missing);
    assert.deepEqual(stateFiles(home), []);
  }
});
