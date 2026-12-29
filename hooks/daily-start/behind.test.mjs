import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { behindLine } from './behind.mjs';

const script = fileURLToPath(new URL('./daily-start.mjs', import.meta.url));
const scheduleModule = fileURLToPath(new URL('../../checks/schedule.mjs', import.meta.url));

// Nothing of this machine is read: this process and each one it starts have a scratch home and no git setting of the owner.
const SCRATCH = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-behind-')));
for (const key of Object.keys(process.env)) if (/^GIT_/i.test(key)) delete process.env[key];
const USER = path.join(SCRATCH, 'user');
fs.mkdirSync(path.join(SCRATCH, 'tmp'), { recursive: true });
fs.mkdirSync(USER);
Object.assign(process.env, {
  HOME: USER, USERPROFILE: USER, TEMP: path.join(SCRATCH, 'tmp'), TMP: path.join(SCRATCH, 'tmp'), TMPDIR: path.join(SCRATCH, 'tmp'),
  GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: SCRATCH,
  KAIZEN_GUARD_HOME: path.join(USER, '.claude', 'kaizen'),
  ENGRAM_DATA_DIR: path.join(USER, '.engram'), KAIZEN_ENGRAM_BACKUP_DIR: path.join(SCRATCH, 'backups'), KAIZEN_ENGRAM_BIN: path.join(SCRATCH, 'no-engram'),
});
after(() => fs.rmSync(SCRATCH, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));

const slashes = (p) => p.replace(/\\/g, '/');
let edits = 0;

// A made-up checkout with its own repository, and a made-up profile in a scratch home.
function world({ profile = '.claude', name = 'checkout' } = {}) {
  const root = fs.mkdtempSync(path.join(SCRATCH, 'w-'));
  const home = path.join(root, 'home');
  const checkout = path.join(root, name);
  const kaizenHome = path.join(home, profile, 'kaizen');
  for (const dir of [kaizenHome, checkout]) fs.mkdirSync(dir, { recursive: true });
  const w = { root, home, checkout, kaizenHome };
  w.git = (args, input) => {
    const r = cp.spawnSync('git', ['-C', checkout, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { encoding: 'utf8', input });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  w.write = (file, text = `edit ${++edits}\n`) => {
    fs.mkdirSync(path.dirname(path.join(checkout, file)), { recursive: true });
    fs.writeFileSync(path.join(checkout, file), text);
  };
  w.save = () => {
    w.git(['add', '-A']);
    w.git(['commit', '-q', '-m', 'change']);
    return w.git(['rev-parse', '--short', 'HEAD']);
  };
  w.commit = (...files) => { for (const file of files) w.write(file); return w.save(); };
  w.manifest = (version) => fs.writeFileSync(path.join(kaizenHome, 'manifest.json'), JSON.stringify({ version, files: {} }));
  w.line = (options) => behindLine(checkout, { kaizenHome, home, limitMs: 2000, ...options });
  w.behind = (n, target) => `Kaizen, installed copy is ${n} commits behind main; with main checked out: node "${slashes(checkout)}/tools/install/install.mjs" --yes${target ? ` --target "${slashes(target)}"` : ''}`;
  w.cannot = (reason) => `Kaizen, could not compare the installed copy with ${slashes(checkout)}: ${reason}`;
  w.git(['init', '-q', '-b', 'main']);
  w.base = w.commit('CORE.md', 'skills/a/SKILL.md', 'agents/a.md', 'hooks/a.mjs', 'tools/a.mjs', 'docs/a.md');
  w.manifest(w.base);
  return w;
}

// Stands in front of a built-in function for the length of one test.
function stand(t, object, name, make) {
  const real = object[name];
  t.mock.method(object, name, make(real));
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
}
const gitCalls = (t, answer = (real, ...call) => real(...call)) => {
  const calls = [];
  stand(t, cp, 'spawnSync', (real) => (command, args, options) => {
    if (command !== 'git') return real(command, args, options);
    calls.push({ args, options });
    return answer(real, command, args, options);
  });
  return calls;
};

test('a manifest commit equal to main is silent', () => {
  assert.equal(world().line(), null);
});

test('one shipped file changed is named with the count of commits and the install command', () => {
  const w = world();
  w.commit('hooks/a.mjs');
  assert.equal(w.line(), w.behind(1));
});

test('each path the installer ships counts, and only the commits that touch one are counted', () => {
  const w = world();
  for (const file of ['CORE.md', 'skills/a/SKILL.md', 'docs/a.md', 'agents/a.md', 'hooks/a.mjs', 'catalog/a.md', 'tools/a.mjs']) w.commit(file);
  assert.equal(w.line(), w.behind(5));
});

test('a change of docs, catalog, checks, evidence or a top file is silent', () => {
  const w = world();
  w.commit('docs/a.md', 'catalog/a.md', 'checks/a.mjs', 'evidence/a.md', 'README.md');
  assert.equal(w.line(), null);
});

test('commits that cancel out are silent', () => {
  const w = world();
  const before = fs.readFileSync(path.join(w.checkout, 'hooks', 'a.mjs'), 'utf8');
  w.commit('hooks/a.mjs');
  w.write('hooks/a.mjs', before);
  w.save();
  assert.equal(w.line(), null);
});

test('a profile other than the one of the user home is named as the target', () => {
  const w = world({ profile: '.claude-worker' });
  w.commit('hooks/a.mjs');
  assert.equal(w.line(), w.behind(1, path.join(w.home, '.claude-worker')));
});

test('the comparison is with the local branch main, whatever is checked out', () => {
  const w = world();
  w.git(['checkout', '-q', '-b', 'work']);
  w.commit('hooks/a.mjs');
  assert.equal(w.line(), null);
  w.git(['checkout', '-q', 'main']);
  w.commit('tools/a.mjs');
  w.git(['checkout', '-q', 'work']);
  assert.equal(w.line(), w.behind(1));
});

test('an installed copy ahead of main, or beside it with nothing new on main that is shipped, is silent', () => {
  const w = world();
  w.git(['checkout', '-q', '-b', 'work']);
  w.manifest(w.commit('hooks/a.mjs'));
  assert.equal(w.line(), null);
  w.git(['checkout', '-q', 'main']);
  w.commit('docs/a.md');
  assert.equal(w.line(), null);
});

test('an installed copy beside main counts the shipped commits of main it lacks', () => {
  const w = world();
  w.git(['checkout', '-q', '-b', 'work']);
  w.manifest(w.commit('hooks/a.mjs'));
  w.git(['checkout', '-q', 'main']);
  w.commit('tools/a.mjs');
  assert.equal(w.line(), w.behind(1));
});

test('no manifest in the profile is silent and runs no git', (t) => {
  const w = world();
  w.commit('hooks/a.mjs');
  fs.rmSync(path.join(w.kaizenHome, 'manifest.json'));
  const calls = gitCalls(t);
  assert.equal(w.line(), null);
  assert.deepEqual(calls, []);
});

test('a version that is not a commit id never reaches git', (t) => {
  const w = world();
  const calls = gitCalls(t);
  for (const version of ['unknown', '', 'main', '--output=x', 'abc', 'abcd; x', 'ABCDEF1', 1234567, null, undefined]) {
    w.manifest(version);
    assert.equal(w.line(), w.cannot('its manifest has no commit id'), String(version));
  }
  assert.deepEqual(calls, []);
});

test('a manifest that is damaged or cannot be read is not taken as up to date', (t) => {
  const w = world();
  const file = path.join(w.kaizenHome, 'manifest.json');
  fs.writeFileSync(file, '{ half');
  assert.equal(w.line(), w.cannot('its manifest cannot be read'));
  w.manifest(w.base);
  stand(t, fs, 'readFileSync', (real) => (target, ...rest) => {
    if (target === file) throw Object.assign(new Error('injected fault'), { code: 'EPERM' });
    return real(target, ...rest);
  });
  assert.equal(w.line(), w.cannot('its manifest cannot be read'));
});

test('a commit the checkout does not have cannot be compared', () => {
  const w = world();
  w.manifest('deadbee');
  assert.equal(w.line(), w.cannot('git cannot compare the commit of its manifest with main'));
});

test('a checkout that is missing, is no git repository or has no main cannot be compared', () => {
  const w = world();
  w.git(['branch', '-q', '-m', 'main', 'trunk']);
  assert.equal(w.line(), w.cannot('the checkout has no main branch'));
  fs.rmSync(path.join(w.checkout, '.git'), { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  assert.equal(w.line(), w.cannot('git cannot read the checkout'));
  fs.rmSync(w.checkout, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  assert.equal(w.line(), w.cannot('the checkout is missing'));
});

test('a checkout that cannot be looked at is said like a missing one', (t) => {
  const w = world();
  stand(t, fs, 'statSync', (real) => (target, ...rest) => {
    if (target === w.checkout) throw Object.assign(new Error('injected fault'), { code: 'EPERM' });
    return real(target, ...rest);
  });
  assert.equal(w.line(), w.cannot('the checkout is missing'));
});

test('any other failure is a line with no detail of it, never a throw', (t) => {
  const w = world();
  w.commit('hooks/a.mjs');
  stand(t, path, 'relative', () => () => { throw new Error('injected fault'); });
  assert.equal(w.line(), w.cannot('unexpected error'));
});

test('a missing git cannot be compared', (t) => {
  const w = world();
  const empty = path.join(w.root, 'empty');
  fs.mkdirSync(empty);
  const kept = process.env.PATH;
  t.after(() => { process.env.PATH = kept; });
  process.env.PATH = empty;
  assert.equal(w.line(), w.cannot('git is not found'));
});

// A comparison that had no time: what the session gets and what the caller is told.
const unsaid = (w, options) => {
  const told = [];
  return [w.line({ ...options, failed: (why) => told.push(why) }), told];
};
const SLOW = [null, ['git took too long']];

test('a git that passes its limit of 1000 ms is stopped, told to the caller and gives no line', (t) => {
  const w = world();
  // A real program that never ends in place of git, run with the options the call was made with.
  gitCalls(t, (real, command, args, options) => real(process.execPath, ['-e', 'setTimeout(() => {}, 2000)'], options));
  const from = performance.now();
  assert.deepEqual(unsaid(w, { limitMs: undefined }), SLOW);
  assert.ok(performance.now() - from < 2000);
});

test('each git call has no shell, a limit of 1000 ms and no file system monitor', (t) => {
  const w = world();
  w.commit('hooks/a.mjs');
  const calls = gitCalls(t, (real, command, args, options) => real(command, args, { ...options, timeout: 2000 }));
  assert.equal(behindLine(w.checkout, { kaizenHome: w.kaizenHome, home: w.home }), w.behind(1));
  assert.equal(calls.length, 2);
  for (const { args, options } of calls) {
    assert.deepEqual(args.slice(0, 4), ['-c', 'core.fsmonitor=false', '-C', w.checkout]);
    assert.equal(options.timeout, 1000);
    assert.equal(options.cwd, w.checkout);
    assert.equal(options.windowsHide, true);
    assert.ok(!options.shell);
  }
});

// What is left of the budget of the hook, one answer per call that asks.
const leftOf = (...ms) => () => (ms.length > 1 ? ms.shift() : ms[0]);
const patient = (real, command, args, options) => real(command, args, { ...options, timeout: 2000 });

test('each git call gets the smaller of 1000 ms and the time left, asked again before each one', (t) => {
  const w = world();
  w.commit('hooks/a.mjs');
  const calls = gitCalls(t, patient);
  assert.equal(w.line({ limitMs: undefined, left: leftOf(1400, 120.7) }), w.behind(1));
  assert.deepEqual(calls.map((c) => c.options.timeout), [1000, 120]);
});

test('a call with less than 50 ms left is not started, and 50 ms is enough to start one', (t) => {
  const w = world();
  w.commit('hooks/a.mjs');
  const calls = gitCalls(t, patient);
  for (const ms of [49.9, 0, -200]) assert.deepEqual(unsaid(w, { left: leftOf(ms) }), SLOW, String(ms));
  assert.deepEqual(calls, []);
  assert.equal(w.line({ left: leftOf(50) }), w.behind(1));
  assert.deepEqual(calls.map((c) => c.options.timeout), [50, 50]);
});

test('time that runs out after the count, or after a count that failed, gives no line', (t) => {
  const w = world();
  w.commit('hooks/a.mjs');
  const calls = gitCalls(t, patient);
  assert.deepEqual(unsaid(w, { left: leftOf(900, 10) }), SLOW);
  w.manifest('deadbee');
  assert.deepEqual(unsaid(w, { left: leftOf(900, 10) }), SLOW);
  assert.equal(calls.length, 2);
});

const failures = [
  ['cannot be started', () => { throw Object.assign(new Error('injected fault'), { code: 'EAGAIN' }); }, 'git did not run'],
  ['ends with a start error', () => ({ error: Object.assign(new Error('injected fault'), { code: 'EACCES' }), status: null }), 'git did not run'],
];
for (const [kind, answer, reason] of failures) {
  test(`a git that ${kind} cannot be compared`, (t) => {
    const w = world();
    gitCalls(t, answer);
    assert.equal(w.line(), w.cannot(reason));
  });
}

for (const [kind, at, result, reason] of [
  ['count that fails', 'rev-list', { status: 128, stdout: '' }, 'git cannot compare the commit of its manifest with main'],
  ['count that prints no number', 'rev-list', { status: 0, stdout: 'many\n' }, 'git cannot count the commits'],
  ['comparison that fails', 'diff', { status: 128, stdout: '' }, 'git cannot compare the commit of its manifest with main'],
  ['comparison that is ended by a signal', 'diff', { status: null, signal: 'SIGKILL', stdout: '' }, 'git cannot compare the commit of its manifest with main'],
]) {
  test(`a ${kind} is never read as up to date or behind`, (t) => {
    const w = world();
    w.commit('hooks/a.mjs');
    gitCalls(t, (real, command, args, options) => (args.includes(at) ? result : real(command, args, options)));
    assert.equal(w.line(), w.cannot(reason));
  });
}

test('a tag named main is not the branch main', () => {
  const w = world();
  w.git(['tag', 'main', w.base]);
  w.commit('hooks/a.mjs');
  assert.equal(w.line(), w.behind(1));
});

// ---- through the hook ----

const TABLE = { F13: { name: 'weekly report', every: 'week', graceHours: 24, kind: 'report', state: 'built' }, F42: { name: 'surprise audit', every: 'week', graceHours: 24, kind: 'report', state: 'built' } };
const LATE = 'Kaizen, late or failed: F13 weekly report (never ran)';
const FOUND = 'Kaizen, found: F42 surprise audit: a';

// The world above, with what the hook reads of a checkout: one function late, one with a finding, and no job to start.
function hookWorld(options) {
  const w = world(options);
  w.write('checks/schedule.mjs', fs.readFileSync(scheduleModule, 'utf8'));
  w.write('checks/schedule.json', JSON.stringify(TABLE));
  w.save();
  const state = path.join(w.home, '.claude', 'kaizen', 'state', 'schedule');
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, 'F42.json'), JSON.stringify({ schema: 1, id: 'F42', at: new Date().toISOString(), status: 'found', summary: 'one', named: ['a'], artifact: null }));
  w.hook = ({ source = 'startup', preload, cwd = w.root, env = {}, start = script, patient = true } = {}) => {
    const flags = [patient && PATIENT_GIT, preload].filter(Boolean).flatMap((code, i) => {
      const file = path.join(w.root, `preload-${i}.mjs`);
      fs.writeFileSync(file, code);
      return ['--import', pathToFileURL(file).href];
    });
    const r = cp.spawnSync(process.execPath, [...flags, start], {
      input: JSON.stringify({ session_id: 's-1', source }), encoding: 'utf8', timeout: 20000, cwd,
      env: { ...process.env, HOME: w.home, USERPROFILE: w.home, KAIZEN_GUARD_HOME: w.kaizenHome, KAIZEN_ROOT: w.checkout, ...env },
    });
    return { status: r.status, out: r.stdout, err: r.stderr };
  };
  w.lastRun = () => JSON.parse(fs.readFileSync(path.join(w.kaizenHome, 'logs', 'runs.jsonl'), 'utf8').trim().split('\n').at(-1));
  return w;
}
// A loaded machine can make git take longer than the 1,000 ms of a call, which would fail a test of something else.
const PATIENT_GIT = `import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const real = cp.spawnSync;
cp.spawnSync = (command, args, options) => real(command, args, command === 'git' ? { ...options, timeout: 2000 } : options);
syncBuiltinESMExports();
`;
const said = (r, ...expected) => assert.deepEqual(r, { status: 0, out: expected.map((l) => `${l}\n`).join(''), err: '' });

test('the hook says it as the third line, inside its budget, on a repository with a history', (t) => {
  const w = hookWorld();
  const commits = Array.from({ length: 600 }, (_, i) => {
    const file = i % 2 ? 'docs/a.md' : 'hooks/a.mjs';
    const text = `change ${i}\n`;
    return `commit refs/heads/main\ncommitter t <t@example.invalid> ${1800000000 + i} +0000\ndata 2\nc\n${i ? '' : 'from refs/heads/main^0\n'}M 100644 inline ${file}\ndata ${text.length}\n${text}\n`;
  });
  w.git(['fast-import', '--quiet'], commits.join(''));
  said(w.hook(), LATE, FOUND, w.behind(300));
  const run = w.lastRun();
  t.diagnostic(`hook ran ${run.ms} ms`);
  assert.equal(run.lines, 3);
  assert.equal(run.verdict, 'ok');
  assert.ok(run.ms < 1500, `${run.ms} ms`);
});

test('the hook names the profile it was installed in', () => {
  const w = hookWorld({ profile: '.claude-worker' });
  w.commit('hooks/a.mjs');
  said(w.hook(), LATE, FOUND, w.behind(1, path.join(w.home, '.claude-worker')));
});

test('the hook says that it could not compare and keeps its other lines', () => {
  const w = hookWorld();
  w.manifest('unknown');
  said(w.hook(), LATE, FOUND, w.cannot('its manifest has no commit id'));
  assert.equal(w.lastRun().verdict, 'ok');
  assert.equal(w.lastRun().compare, 'its manifest has no commit id');
});

test('none of the repository variables of the session reaches the git of the hook', () => {
  const w = hookWorld();
  w.commit('hooks/a.mjs');
  const names = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'git_object_directory', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_REFERENCE_BACKEND', 'Git_Index_File'];
  said(w.hook({ env: Object.fromEntries(names.map((name) => [name, path.join(w.root, 'elsewhere')])) }), LATE, FOUND, w.behind(1));
  assert.equal(w.lastRun().compare, undefined);
});

test('the line about the copy has no format character, like the others', () => {
  const w = hookWorld({ name: '\u202echeckout' });
  w.commit('hooks/a.mjs');
  said(w.hook(), LATE, FOUND, w.behind(1).replace('\u202e', '?'));
});

test('the line about the copy is never cut: a command that is cut is of no use', () => {
  const profile = `.claude-${'x'.repeat(120)}`;
  const w = hookWorld({ profile });
  w.commit('hooks/a.mjs');
  const expected = w.behind(1, path.join(w.home, profile));
  assert.ok(expected.length > 300);
  said(w.hook(), LATE, FOUND, expected);
});

// The hook as the installed copy of `profile` has it.
function installedCopy(w, profile) {
  const hooks = path.join(w.home, profile, 'kaizen', 'hooks');
  for (const file of ['daily-start/daily-start.mjs', 'daily-start/behind.mjs', 'lib/guard-core.mjs', 'lib/token-shapes.mjs']) {
    fs.mkdirSync(path.dirname(path.join(hooks, file)), { recursive: true });
    fs.copyFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), path.join(hooks, file));
  }
  return path.join(hooks, 'daily-start', 'daily-start.mjs');
}
const OWN_HOME = { KAIZEN_GUARD_HOME: undefined };

test('a copy with no manifest of its own says nothing, whatever the other profile holds', () => {
  const w = hookWorld();
  w.commit('hooks/a.mjs');
  said(w.hook({ start: installedCopy(w, '.claude-worker'), env: OWN_HOME }), LATE, FOUND);
});

test('a copy compares with the manifest beside it', () => {
  const w = hookWorld({ profile: '.claude-worker' });
  w.commit('hooks/a.mjs');
  said(w.hook({ start: installedCopy(w, '.claude-worker'), env: OWN_HOME }), LATE, FOUND, w.behind(1, path.join(w.home, '.claude-worker')));
});

test('a whole start with the real limit of git says the line or nothing about the copy, under two seconds', (t) => {
  const w = hookWorld();
  w.commit('hooks/a.mjs');
  const r = w.hook({ patient: false });
  assert.deepEqual([r.status, r.err], [0, '']);
  const third = r.out.split('\n')[2];
  assert.ok([w.behind(1), ''].includes(third), third);
  if (!third) assert.equal(w.lastRun().compare, 'git took too long');
  t.diagnostic(`hook ran ${w.lastRun().ms} ms`);
  assert.ok(w.lastRun().ms < 2000, `${w.lastRun().ms} ms`);
});

test('a git that never answers is stopped: no line about the copy, its reason in the run line, under two seconds', (t) => {
  const w = hookWorld();
  w.commit('hooks/a.mjs');
  const preload = `import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const real = cp.spawnSync;
cp.spawnSync = (command, args, options) => (command === 'git' ? real(process.execPath, ['-e', 'setTimeout(() => {}, 2000)'], options) : real(command, args, options));
syncBuiltinESMExports();
`;
  said(w.hook({ preload, patient: false }), LATE, FOUND);
  assert.equal(w.lastRun().compare, 'git took too long');
  t.diagnostic(`hook ran ${w.lastRun().ms} ms`);
  assert.ok(w.lastRun().ms < 2000, `${w.lastRun().ms} ms`);
});

test('the hook gives git only what is left of its budget', () => {
  const w = hookWorld();
  w.commit('hooks/a.mjs');
  // The clock of the hook stands at 1,460 ms from the mark of the finding on: 40 ms are left, and nothing waits.
  const preload = `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const real = fs.writeFileSync;
fs.writeFileSync = (...args) => { if (String(args[0]).endsWith('.mark')) performance.now = () => 1460; return real(...args); };
syncBuiltinESMExports();
`;
  said(w.hook({ preload }), LATE, FOUND);
  assert.equal(w.lastRun().compare, 'git took too long');
  assert.equal(w.lastRun().ms, 1460);
});

// Windows looks for a program named with no path in the current folder of the child first.
test('a program named git in the folder of the session is never run', () => {
  const w = hookWorld();
  w.commit('hooks/a.mjs');
  const session = path.join(w.root, 'session');
  const mark = path.join(w.root, 'ran');
  const note = path.join(w.root, 'note.cjs');
  fs.mkdirSync(session);
  const planted = path.join(session, process.platform === 'win32' ? 'git.exe' : 'git');
  fs.copyFileSync(process.execPath, planted);
  fs.chmodSync(planted, 0o755);
  // The first start of a new program can take seconds (the virus scan): without this one the limit would end it unseen.
  assert.equal(cp.spawnSync(planted, ['-e', '']).status, 0);
  // Every Node process of this run loads the note; only the one started under the name git leaves a mark.
  fs.writeFileSync(note, `if (/git(\\.exe)?$/i.test(process.execPath)) require('node:fs').writeFileSync(${JSON.stringify(mark)}, process.execPath);\n`);
  const r = w.hook({ cwd: session, env: { NODE_OPTIONS: `--require "${slashes(note)}"`, NoDefaultCurrentDirectoryInExePath: undefined } });
  assert.ok(!fs.existsSync(mark), 'the git of the session folder ran');
  said(r, LATE, FOUND, w.behind(1));
});

test('a compaction gets no line about the copy', () => {
  const w = hookWorld();
  w.commit('hooks/a.mjs');
  said(w.hook({ source: 'compact' }));
});

test('a budget that runs out before the copy is compared keeps the lines already worked out', () => {
  const w = hookWorld();
  w.commit('hooks/a.mjs');
  const preload = `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const real = fs.writeFileSync;
fs.writeFileSync = (...args) => { if (String(args[0]).endsWith('.mark')) while (performance.now() < 1600); return real(...args); };
syncBuiltinESMExports();
`;
  said(w.hook({ preload }), LATE, FOUND);
  assert.equal(w.lastRun().verdict, 'over-budget');
});

test('a tag or a branch with the name of the commit is not taken for it', () => {
  for (const kind of ['tag', 'branch']) {
    const w = world();
    w.commit('hooks/a.mjs');
    w.git([kind, 'deadbee', 'main']);
    w.manifest('deadbee');
    assert.equal(w.line(), w.cannot('git cannot compare the commit of its manifest with main'), kind);
  }
  // A commit that is there stays that commit when a tag takes its short name, and its full name works too.
  const w = world();
  w.commit('hooks/a.mjs');
  w.git(['tag', w.base, 'main']);
  assert.equal(w.line(), w.behind(1));
  w.manifest(w.git(['rev-parse', `v-0-g${w.base}`]));
  assert.equal(w.line(), w.behind(1));
});
