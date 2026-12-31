import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./brain-impact.mjs', import.meta.url));

// A brain that answers what control.json says, after the wait it says, and notes the arguments it got.
const STAND_IN = `import fs from 'node:fs';
import path from 'node:path';
const here = path.dirname(process.argv[1]);
const control = JSON.parse(fs.readFileSync(path.join(here, 'control.json'), 'utf8'));
fs.writeFileSync(path.join(here, 'argv.json'), JSON.stringify(process.argv.slice(2)));
await new Promise((done) => setTimeout(done, control.wait ?? 0));
if (control.stderr) process.stderr.write(control.stderr);
if (control.stdout !== undefined) process.stdout.write(control.stdout);
fs.writeFileSync(path.join(here, 'done'), 'done');
process.exitCode = control.exit ?? 0;
`;

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const ASKED = '2026-12-30T10:00:00.000Z';
const HINTS = 'These are hints: a call built at run time is not seen. The planner decides.';
const UNCOMPARED = 'brain: the commit was not compared with a working copy (no --repo)';
const OFF = 'brain: not configured (KAIZEN_BRAIN); go on without it';

const answer = (over = {}) => ({
  schema: 1,
  environment: 'dev',
  freshness: {
    state: 'current',
    checked: ASKED,
    projects: [
      { project: 'api', branch: 'main', commit: A, state: 'current' },
      { project: 'web', branch: 'develop', commit: B, state: 'current' },
    ],
  },
  start: [],
  files: [],
  links: [],
  services: [],
  variables: [],
  untested: [],
  further: 0,
  left: 0,
  ...over,
});
const withOld = (reason) => {
  const made = answer();
  Object.assign(made.freshness.projects[1], { state: 'old', reason });
  return made;
};
const file = (project, name, over = {}) => (
  { project, module: '', file: name, line: 1, role: 'depends', depth: 1, why: `why of ${name}`, confidence: 'high', tests: [{ project, file: `test/${name}` }], ...over });

// A scratch folder with the stand-in brain and its own temp folder, removed after the test.
function box(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-impact-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  const temp = path.join(dir, 'temp');
  fs.mkdirSync(temp);
  fs.writeFileSync(path.join(dir, 'brain.mjs'), STAND_IN);
  fs.writeFileSync(path.join(dir, 'gitconfig'), '');
  const at = (name) => path.join(dir, name);
  const env = {
    ...process.env,
    TMPDIR: temp,
    TEMP: temp,
    TMP: temp,
    KAIZEN_BRAIN: at('brain.mjs'),
    KAIZEN_BRAIN_WAIT_MS: '',
    GIT_CONFIG_GLOBAL: at('gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
  };
  for (const name of Object.keys(env)) if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE)$/i.test(name)) delete env[name];
  const run = (args, over = {}) => {
    const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...env, ...over }, cwd: dir, timeout: 60000 });
    return { code: r.status, out: r.stdout.replace(/\r\n/g, '\n'), err: r.stderr.replace(/\r\n/g, '\n') };
  };
  const brain = (control) => fs.writeFileSync(at('control.json'), JSON.stringify(control));
  const answers = (data) => brain({ stdout: JSON.stringify(data) });
  return { dir, temp, env, at, run, brain, answers, started: () => fs.existsSync(at('argv.json')) };
}

const lines = (...all) => all.map((line) => `${line}\n`).join('');
const ask = (b, ...more) => ['ask', 'dev', 'src/a.js', '--out', b.at('impact.json'), ...more];
const read = (name) => JSON.parse(fs.readFileSync(name, 'utf8'));
const failed = (why, kept = '') => lines(`brain: failed: ${why}; go on without it${kept}`);

test('with no brain configured one line says so, and nothing is started or written', (t) => {
  const b = box(t);
  b.answers(answer());
  for (const value of ['', undefined]) {
    const r = b.run(ask(b), { KAIZEN_BRAIN: value });
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, lines('brain: not configured (KAIZEN_BRAIN); go on without it'));
    assert.equal(r.err, '');
  }
  assert.equal(b.started(), false);
  assert.equal(fs.existsSync(b.at('impact.json')), false);
  assert.deepEqual(fs.readdirSync(b.temp), []);
});

test('a valid answer is saved with what was asked, and one line says which code the brain read', (t) => {
  const b = box(t);
  const data = withOld('the source could not be reached');
  data.files = [file('api', 'src/a.js'), file('web', 'src/b.js')];
  data.services = [{ project: 'web', module: '', why: 'x', use: {} }];
  b.answers(data);
  const before = Date.now();
  const r = b.run(['ask', 'dev', 'src/a.js', 'makeOrder', '--out', b.at('impact.json')]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, lines(
    `brain: used, dev: api@main aaaaaaaa, web@develop bbbbbbbb; 2 files, 1 services; saved in ${b.at('impact.json')}`,
    'brain: web is old: the source could not be reached',
    UNCOMPARED,
  ));
  const saved = read(b.at('impact.json'));
  assert.deepEqual(Object.keys(saved), ['asked', 'environment', 'targets', 'answer']);
  assert.equal(saved.environment, 'dev');
  assert.deepEqual(saved.targets, ['src/a.js', 'makeOrder']);
  assert.deepEqual(saved.answer, data);
  // Read by people too, so it is not one long line.
  assert.equal(fs.readFileSync(b.at('impact.json'), 'utf8'), `${JSON.stringify(saved, null, 2)}\n`);
  assert.equal(new Date(saved.asked).toISOString(), saved.asked);
  assert.ok(Date.parse(saved.asked) >= before - 1000 && Date.parse(saved.asked) <= Date.now());
  assert.deepEqual(read(b.at('argv.json')), ['impact', 'dev', 'src/a.js', 'makeOrder', '--json', '--lang', 'en']);
  assert.deepEqual(fs.readdirSync(b.temp), []);
  assert.deepEqual(fs.readdirSync(b.dir).filter((name) => name.endsWith('.tmp')), []);
});

test('a brain that fails gives one line with what went wrong, else the exit code, and saves nothing', (t) => {
  const b = box(t);
  const failure = (control, why) => {
    b.brain(control);
    const r = b.run(ask(b));
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, failed(why));
    assert.equal(fs.existsSync(b.at('impact.json')), false);
  };
  // The last line of the brain's own is why it failed; the earlier ones are notes of what it did.
  failure({ exit: 1, stderr: 'agentic-brain: a note\nagentic-brain: it broke\nError: a trace\nmore of it\n' }, 'it broke');
  failure({ exit: 1, stderr: 'node:internal/loader:1\r\n  throw err;\r\n\r\nTypeError: no such thing\r\n  at Error\r\n' },
    'TypeError: no such thing');
  failure({ exit: 1, stderr: '\n\nsomething odd\nsecond\n' }, 'something odd');
  failure({ exit: 1, stderr: `${'x'.repeat(400)}\n` }, 'x'.repeat(300));
  failure({ exit: 1, stderr: `agentic-brain: ${'y'.repeat(400)}\n` }, 'y'.repeat(300));
  failure({ exit: 3 }, 'exit code 3');
  failure({ stdout: 'no JSON here' }, 'the answer is not JSON');
  // An answer of a command that failed is not taken, whatever it printed.
  failure({ exit: 1, stdout: JSON.stringify(answer()) }, 'exit code 1');
  const schema = 'the answer is of another schema (schema 1 is read)';
  const field = (name) => `the answer has a missing or wrong field: ${name}`;
  const invalid = [
    [null, schema], [[], schema], [{ ...answer(), schema: 2 }, schema],
    [{ ...answer(), environment: undefined }, field('environment')], [{ ...answer(), freshness: {} }, field('freshness.projects')],
    ...['start', 'files', 'services', 'variables', 'untested'].map((key) => [{ ...answer(), [key]: undefined }, field(key)]),
    [{ ...answer(), files: [null] }, field('files[]')],
  ];
  for (const [data, why] of invalid) failure({ stdout: JSON.stringify(data) }, why);
  assert.deepEqual(fs.readdirSync(b.temp), []);
});

test('a KAIZEN_BRAIN that names no file is said before anything is started', (t) => {
  const b = box(t);
  for (const name of [b.at('absent.mjs'), b.temp]) {
    const r = b.run(ask(b), { KAIZEN_BRAIN: name });
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, failed(`KAIZEN_BRAIN names no file: ${name}`));
  }
  assert.equal(fs.existsSync(b.at('impact.json')), false);
  assert.deepEqual(fs.readdirSync(b.temp), []);
  saved(b, answer());
  assert.equal(b.run(ask(b), { KAIZEN_BRAIN: b.at('absent.mjs') }).out,
    failed(`KAIZEN_BRAIN names no file: ${b.at('absent.mjs')}`, `; the earlier answer of ${ASKED} is kept`));
});

test('an answer that cannot be written is a failed ask, and leaves nothing behind', (t) => {
  const b = box(t);
  b.answers(answer());
  fs.mkdirSync(b.at('impact.json'));
  const r = b.run(ask(b));
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^brain: failed: [^\n]+; go on without it\n$/);
  assert.deepEqual(fs.readdirSync(b.dir).filter((name) => name.endsWith('.tmp')), []);
  assert.deepEqual(fs.readdirSync(b.at('impact.json')), []);
});

test('an environment that the brain does not have is told in its words', (t) => {
  const b = box(t);
  b.brain({ exit: 1, stderr: 'agentic-brain: there is no environment named nope\n' });
  const r = b.run(['ask', 'nope', 'src/a.js', '--out', b.at('impact.json')]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, failed('there is no environment named nope'));
  assert.equal(read(b.at('argv.json'))[1], 'nope');
});

test('a failed ask keeps the earlier answer and says of when it is', (t) => {
  const b = box(t);
  b.answers(answer());
  assert.equal(b.run(ask(b)).code, 0);
  const before = fs.readFileSync(b.at('impact.json'), 'utf8');
  b.brain({ exit: 1, stderr: 'agentic-brain: it broke\n' });
  const r = b.run(ask(b));
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, failed('it broke', `; the earlier answer of ${JSON.parse(before).asked} is kept`));
  assert.equal(fs.readFileSync(b.at('impact.json'), 'utf8'), before);
});

test('the folder of --out is never created: without it nothing is started', (t) => {
  const b = box(t);
  b.answers(answer());
  const out = b.at(path.join('none', 'impact.json'));
  const r = b.run(['ask', 'dev', 'src/a.js', '--out', out]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, failed(`the folder of --out does not exist: ${b.at('none')}`));
  assert.equal(b.started(), false);
  assert.equal(fs.existsSync(b.at('none')), false);
});

test('an answer over 1 MB is read whole', (t) => {
  const b = box(t);
  const data = answer({ files: [file('api', 'src/a.js', { why: 'w'.repeat(3 * 1024 * 1024) })] });
  b.answers(data);
  const r = b.run(ask(b));
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^brain: used, dev: [^\n]*; 1 files, 0 services; /);
  assert.equal(read(b.at('impact.json')).answer.files[0].why.length, 3 * 1024 * 1024);
});

test('a slow brain is not waited for and is not ended: it goes on by itself', async (t) => {
  const b = box(t);
  b.brain({ wait: 8000, stdout: JSON.stringify(answer()) });
  const r = b.run(ask(b), { KAIZEN_BRAIN_WAIT_MS: '2000' });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, lines('brain: no answer in 2 s; it goes on by itself, ask again later; go on without it'));
  // The command is over, and its output closed, while the brain still works.
  assert.equal(fs.existsSync(b.at('done')), false);
  assert.equal(fs.existsSync(b.at('impact.json')), false);
  for (const end = Date.now() + 30000; !fs.existsSync(b.at('done')) && Date.now() < end;) {
    await new Promise((next) => setTimeout(next, 100));
  }
  assert.equal(fs.existsSync(b.at('done')), true);
});

// A repository with one commit; gives back that commit.
function repository(b, name) {
  const folder = b.at(name);
  const git = (...args) => execFileSync('git', ['-C', folder, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args],
    { env: b.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  fs.mkdirSync(folder);
  git('init', '-q');
  fs.writeFileSync(path.join(folder, 'a.txt'), 'a');
  git('add', 'a.txt');
  git('commit', '-qm', 'test: one file');
  return { folder, head: git('rev-parse', 'HEAD').trim() };
}

test('--repo says when a working copy is at another commit than the one the brain read', (t) => {
  const b = box(t);
  const api = repository(b, 'api');
  const copy = repository(b, 'copy');
  const data = answer();
  data.freshness.projects[0].commit = api.head;
  b.answers(data);
  fs.mkdirSync(b.at('plain'));
  const used = `brain: used, dev: api@main ${api.head.slice(0, 8)}, web@develop bbbbbbbb; 0 files, 0 services; saved in ${b.at('impact.json')}`;

  // The name of the project is that of the folder, and the same commit says nothing.
  assert.equal(b.run(ask(b, '--repo', api.folder)).out, lines(used));

  const r = b.run(ask(b, '--repo', `web=${copy.folder}`, '--repo', `api=${b.at('plain')}`, '--repo', `other=${copy.folder}`,
    '--repo', `web=${b.at('absent')}`));
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, lines(
    used,
    `brain: web reads develop bbbbbbbb, but ${copy.folder} is at ${copy.head.slice(0, 8)}: what is not on that branch is not seen`,
    `brain: ${b.at('plain')} is not compared: fatal: not a git repository (or any of the parent directories): .git`,
    `brain: other is not a project of the answer; ${copy.folder} is not compared`,
    `brain: ${b.at('absent')} is not compared: fatal: cannot change to '${b.at('absent')}': No such file or directory`,
  ));
});

test('--repo reads the folder it names, also under the git variables of another repository', (t) => {
  const b = box(t);
  const api = repository(b, 'api');
  const other = repository(b, 'other');
  const data = answer();
  data.freshness.projects[0].commit = api.head;
  b.answers(data);
  const r = b.run(ask(b, '--repo', api.folder), { GIT_DIR: path.join(other.folder, '.git') });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.split('\n').length, 2, r.out);
});

// The saved answer, as ask leaves it.
const saved = (b, data, targets = ['src/a.js']) => {
  fs.writeFileSync(b.at('impact.json'), JSON.stringify({ asked: ASKED, environment: 'dev', targets, answer: data }));
  return b.at('impact.json');
};
// A plan with one task for each Files cell.
const plan = (b, ...rows) => {
  const text = [
    '# Feature', '', '## Tasks', '', '| Task | State | Validator | Files |', '| --- | --- | --- | --- |',
    ...rows.map(([id, state, files]) => `| ${id} | ${state} | \`npm test\` | ${files} |`), '',
  ].join('\r\n');
  fs.writeFileSync(b.at('plan.md'), text);
  return b.at('plan.md');
};
const HEAD = `brain: answer of ${ASKED} for src/a.js, dev: api@main aaaaaaaa, web@develop bbbbbbbb`;
const TOP = `${HEAD}\n${UNCOMPARED}`;
const check = (b, data, rows, ...more) => {
  const r = b.run(['check', plan(b, ...rows), '--impact', saved(b, data), ...more]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.err, '');
  return r.out;
};

test('check lists the files that no task names by role, level and confidence, ten at most', (t) => {
  const b = box(t);
  const at = (name, role, depth, confidence, line) => file('api', name, { role, depth, confidence, line });
  const files = [
    at('d2.js', 'depends', 2, 'high', 1), at('d1-low.js', 'depends', 1, 'low', 2), at('d1-medium.js', 'depends', 1, 'medium', 3),
    at('d1-high.js', 'depends', 1, 'high', 4), at('through2.js', 'through', 2, 'high', 5), at('through1.js', 'through', 1, 'high', 6),
    at('reached.js', 'reached', 1, 'medium', 7), at('start.js', 'start', 0, 'high', 8), at('named.js', 'start', 0, 'high', 9),
    at('e1.js', 'depends', 2, 'medium', 10), at('e2.js', 'depends', 2, 'medium', 11), at('e3.js', 'depends', 2, 'low', 12),
    at('e4.js', 'depends', 2, 'low', 13),
  ];
  const out = check(b, answer({ files }), [['T1', 'pending', 'named.js']]);
  assert.equal(out, lines(
    TOP,
    'To check, no task names them (12):',
    '  api/start.js:8  why of start.js',
    '  api/reached.js:7  why of reached.js',
    '  api/through1.js:6  why of through1.js',
    '  api/through2.js:5  why of through2.js',
    '  api/d1-high.js:4  why of d1-high.js',
    '  api/d1-medium.js:3  why of d1-medium.js',
    '  api/d1-low.js:2  why of d1-low.js',
    '  api/d2.js:1  why of d2.js',
    '  api/e1.js:10  why of e1.js',
    '  api/e2.js:11  why of e2.js',
    `2 more; the whole list is in ${b.at('impact.json')}`,
    HINTS,
  ));
});

test('what the brain left out of its list is added in words', (t) => {
  const b = box(t);
  const eleven = Array.from({ length: 11 }, (_, i) => file('api', `f${String(i).padStart(2, '0')}.js`));
  const many = check(b, answer({ files: eleven, left: 4, further: 7 }), [['T1', 'pending', 'none']]);
  assert.ok(many.includes(`\n1 more; the whole list is in ${b.at('impact.json')}; the brain left 4 out of its list; `
    + '7 more one step further are only counted\n'), many);
  // With nothing else to list, what was left out is still said, and no claim is made about every file.
  assert.equal(check(b, answer({ left: 4 }), [['T1', 'pending', 'none']]),
    lines(TOP, 'the brain left 4 out of its list', HINTS));
  assert.equal(check(b, answer({ further: 7 }), [['T1', 'pending', 'none']]),
    lines(TOP, '7 more one step further are only counted', HINTS));
});

test('a task names a file by project and path, by path alone or by a folder above it', (t) => {
  const b = box(t);
  const files = [file('api', 'src/a.js'), file('api', 'lib/deep/b.js'), file('web', 'app/c.js'), file('web', 'app/d.js'),
    file('web', 'other.js')];
  const out = check(b, answer({ files }), [
    ['T1', 'pending', '`api/src/a.js:3`'],
    ['T2', 'pending', 'lib/ (the whole folder)'],
    ['T3', 'pending', './app/c.js, web/app/d.js'],
  ]);
  assert.equal(out, lines(TOP, 'To check, no task names them (1):', '  web/other.js:1  why of other.js', HINTS));
  assert.equal(check(b, answer({ files }), [['T1', 'pending', 'api/, web/']]),
    lines(TOP, 'every file of the answer is in a task and has a test', HINTS));
});

test('a path that two projects have is ambiguous, and --project says whose bare paths are', (t) => {
  const b = box(t);
  const data = answer({ files: [file('api', 'src/a.js'), file('web', 'src/a.js')] });
  assert.equal(check(b, data, [['T1', 'pending', 'src/a.js'], ['T2', 'pending', 'src/a.js']]), lines(
    TOP,
    'ambiguous: src/a.js is in api, web; write project/path or pass --project',
    'To check, no task names them (2):',
    '  api/src/a.js:1  why of src/a.js',
    '  web/src/a.js:1  why of src/a.js',
    HINTS,
  ));
  assert.equal(check(b, data, [['T1', 'pending', 'src/a.js']], '--project', 'web'),
    lines(TOP, 'To check, no task names them (1):', '  api/src/a.js:1  why of src/a.js', HINTS));
  // A path written with its project is that of the project, whatever --project says.
  assert.equal(check(b, data, [['T1', 'pending', 'api/src/a.js, src/a.js']], '--project', 'web'),
    lines(TOP, 'every file of the answer is in a task and has a test', HINTS));
});

test('dropped rows are not read, done ones are, and a cell that cannot be read skips its task alone', (t) => {
  const b = box(t);
  const data = answer({ files: [file('api', 'src/a.js'), file('api', 'src/b.js'), file('api', 'src/c.js')] });
  const out = check(b, data, [
    ['**T1**', 'done', 'src/a.js'],
    ['T2', 'dropped', 'src/b.js'],
    ['T3', 'pending', 'src/c.js and more'],
  ]);
  assert.equal(out, lines(
    TOP,
    'T3: cannot read the files in "src/c.js and more": "src/c.js and more" is not one plain relative path; its task is skipped',
    'To check, no task names them (2):',
    '  api/src/b.js:1  why of src/b.js',
    '  api/src/c.js:1  why of src/c.js',
    HINTS,
  ));
});

test('check says which files of the tasks have no test and which the answer does not hold', (t) => {
  const b = box(t);
  const data = answer({
    start: [{ project: 'api', module: '', file: 'test/a.test.js', line: 1, symbol: null }],
    files: [file('api', 'src/a.js', { tests: [] }), file('api', 'src/b.js', { tests: [] })],
    untested: [{ project: 'api', file: 'src/a.js' }, { project: 'api', file: 'src/b.js' }],
    services: [{ project: 'web', module: 'shop', why: 'x', use: {} }, { project: 'api', module: '', why: 'y', use: {} }],
    variables: [
      { name: 'API_URL', project: 'api', file: 'src/a.js', line: 1 }, { name: 'API_KEY', project: 'api', file: 'src/a.js', line: 2 },
      { name: 'API_URL', project: 'api', file: 'src/b.js', line: 3 },
    ],
  });
  const out = check(b, data, [
    ['T1', 'pending', 'src/a.js, n1.js, n2.js, n3.js, n4.js, n5.js, n6.js, n7.js'], ['T2', 'pending', 'test/a.test.js'],
  ]);
  assert.equal(out, lines(
    TOP,
    'To check, no task names them (1):',
    '  api/src/b.js:1  why of src/b.js',
    'The brain found no test, one run as a command is not seen (1):',
    '  api/src/a.js',
    'not in the answer, so not known: n1.js, n2.js, n3.js, n4.js, n5.js, and 2 more',
    'Services to check: web/shop, api',
    'Environment variables: API_URL, API_KEY',
    HINTS,
  ));
});

test('check names the old projects behind its first line, and says when nothing is left', (t) => {
  const b = box(t);
  const out = check(b, withOld('the source could not be reached'), [['T1', 'pending', 'none']]);
  assert.equal(out, lines(HEAD, 'brain: web is old: the source could not be reached', UNCOMPARED,
    'every file of the answer is in a task and has a test', HINTS));
});

test('check of a plan with no task table that has Files says that nothing is compared', (t) => {
  const b = box(t);
  const impact = saved(b, answer({ files: [file('api', 'src/a.js')] }));
  for (const text of ['# Nothing here\r\n', '## Tasks\r\n\r\n| Task | State |\r\n| --- | --- |\r\n| T1 | pending |\r\n']) {
    fs.writeFileSync(b.at('plan.md'), text);
    const r = b.run(['check', b.at('plan.md'), '--impact', impact]);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, lines(TOP, 'No task table with a Files column under "## Tasks": nothing is compared.', HINTS));
  }
});

test('check with no saved answer, or with one that is not valid, says to plan as without a brain', (t) => {
  const b = box(t);
  const file_ = plan(b, ['T1', 'pending', 'src/a.js']);
  const impact = b.at('impact.json');
  const none = () => {
    const r = b.run(['check', file_, '--impact', impact]);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, lines(`brain: no answer saved at ${impact}; plan as without a brain`));
  };
  none();
  for (const text of ['not JSON', 'null', '{}', JSON.stringify({ asked: ASKED, targets: [], answer: { schema: 1 } }),
    JSON.stringify({ targets: ['a'], answer: answer() })]) {
    fs.writeFileSync(impact, text);
    none();
  }
});

test('check --repo compares the working copies with the commits of the saved answer', (t) => {
  const b = box(t);
  const api = repository(b, 'api');
  const copy = repository(b, 'copy');
  const data = withOld('the source could not be reached');
  data.freshness.projects[0].commit = api.head;
  const head = `brain: answer of ${ASKED} for src/a.js, dev: api@main ${api.head.slice(0, 8)}, web@develop bbbbbbbb`;
  const out = check(b, data, [['T1', 'pending', 'none']], '--repo', api.folder, '--repo', `web=${copy.folder}`,
    '--repo', b.at('absent'), '--repo', `other=${copy.folder}`);
  assert.equal(out, lines(
    head,
    'brain: web is old: the source could not be reached',
    `brain: web reads develop bbbbbbbb, but ${copy.folder} is at ${copy.head.slice(0, 8)}: what is not on that branch is not seen`,
    `brain: ${b.at('absent')} is not compared: fatal: cannot change to '${b.at('absent')}': No such file or directory`,
    `brain: other is not a project of the answer; ${copy.folder} is not compared`,
    'every file of the answer is in a task and has a test',
    HINTS,
  ));
});

test('check says in one line that --project is not a project of the answer', (t) => {
  const b = box(t);
  const data = answer({ files: [file('api', 'src/a.js')] });
  assert.equal(check(b, data, [['T1', 'pending', 'api/src/a.js']], '--project', 'nope'), lines(
    TOP,
    'brain: nope is not a project of the answer (api, web): no path written alone is read as its file',
    'every file of the answer is in a task and has a test',
    HINTS,
  ));
});

test('check writes nothing', (t) => {
  const b = box(t);
  const files = [plan(b, ['T1', 'pending', 'src/a.js']), saved(b, answer({ files: [file('api', 'src/a.js')] }))];
  const state = () => files.map((name) => [fs.readFileSync(name, 'utf8'), fs.statSync(name).mtimeMs]);
  const before = state();
  assert.equal(b.run(['check', files[0], '--impact', files[1]]).code, 0);
  assert.deepEqual(state(), before);
  assert.deepEqual(fs.readdirSync(b.temp), []);
});

test('a wrong use exits 2 with one brain: line and starts nothing', (t) => {
  const b = box(t);
  b.answers(answer());
  const good = plan(b, ['T1', 'pending', 'src/a.js']);
  const impact = saved(b, answer());
  const out = b.at('impact.json');
  const targets = Array.from({ length: 21 }, (_, i) => `f${i}.js`);
  const wrong = [
    [], ['nope'], ['ask'], ['ask', 'dev'], ['ask', 'dev', '--out', out], ['ask', 'dev', 'a.js'], ['ask', 'dev', 'a.js', '--out'],
    ['ask', 'dev', 'a.js', '--out', ''], ['ask', 'dev', 'a.js', '--out', out, '--repo'], ['ask', 'dev', 'a.js', '--out', out, '--nope'],
    ['ask', 'dev', 'a.js', '--out', out, '--project', 'api'], ['ask', 'dev', ...targets, '--out', out],
    ['check'], ['check', good], ['check', '--impact', impact], ['check', good, good, '--impact', impact],
    ['check', good, '--impact', impact, '--nope'], ['check', good, '--impact', impact, '--repo'],
    ['check', good, '--impact', impact, '--repo', ''],
    ['check', good, '--impact', impact, '--project'],
  ];
  for (const args of wrong) {
    const r = b.run(args);
    assert.equal(r.code, 2, JSON.stringify(args));
    assert.equal(r.out, '', JSON.stringify(args));
    assert.match(r.err, /^brain: [^\n]*usage: node tools\/brain-impact\/brain-impact\.mjs [^\n]*\n$/, JSON.stringify(args));
  }
  assert.equal(b.started(), false);
  assert.equal(b.run(['ask', 'dev', ...targets.slice(1), '--out', out]).code, 0);
});

test('a plan that cannot be read exits 2', (t) => {
  const b = box(t);
  const r = b.run(['check', b.at('absent.md'), '--impact', saved(b, answer())]);
  assert.equal(r.code, 2);
  assert.equal(r.out, '');
  assert.equal(r.err, `brain: cannot read ${b.at('absent.md')} (ENOENT)\n`);
});

test('a field of the wrong kind is a failed ask that keeps the earlier answer, and a damaged saved file is one line', (t) => {
  const b = box(t);
  b.answers(answer());
  assert.equal(b.run(ask(b)).code, 0);
  const before = fs.readFileSync(b.at('impact.json'), 'utf8');
  const kept = `; the earlier answer of ${JSON.parse(before).asked} is kept`;
  const good = file('api', 'src/a.js');
  const [project] = answer().freshness.projects;
  const wrong = [
    [{ files: [{ ...good, file: 123 }] }, 'files[].file'],
    [{ files: [{ ...good, line: '1' }] }, 'files[].line'],
    [{ files: [{ ...good, why: undefined }] }, 'files[].why'],
    [{ files: [{ ...good, tests: [{ project: 'api' }] }] }, 'files[].tests[].file'],
    [{ start: [{ project: 'api', file: 'a.js', line: 1, tests: 'x' }] }, 'start[].tests'],
    [{ untested: [{ file: 'a.js' }] }, 'untested[].project'],
    [{ variables: [{ project: 'api', file: 'a.js', line: 1 }] }, 'variables[].name'],
    [{ services: [{ module: '' }] }, 'services[].project'],
    [{ freshness: { projects: [{ ...project, branch: undefined }] } }, 'freshness.projects[].branch'],
  ];
  for (const [over, name] of wrong) {
    b.answers(answer(over));
    const r = b.run(ask(b));
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, failed(`the answer has a missing or wrong field: ${name}`, kept));
    assert.equal(fs.readFileSync(b.at('impact.json'), 'utf8'), before);
  }
  const damaged = [
    { asked: ASKED, targets: ['a'], answer: answer({ files: [{ ...good, file: 123 }] }) },
    { asked: ASKED, targets: [{ toString: 1 }], answer: answer() },
  ];
  for (const data of damaged) {
    fs.writeFileSync(b.at('impact.json'), JSON.stringify(data));
    const r = b.run(['check', plan(b, ['T1', 'pending', 'src/a.js']), '--impact', b.at('impact.json')]);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.err, '');
    assert.equal(r.out, lines(`brain: no answer saved at ${b.at('impact.json')}; plan as without a brain`));
  }
});

test('only the known fields of an answer are saved, and a variable keeps its name and places alone', (t) => {
  const b = box(t);
  const variable = { name: 'API_KEY', project: 'api', file: 'src/a.js', line: 2 };
  b.answers(answer({
    files: [{ ...file('api', 'src/a.js'), source: 'synthetic-secret', use: { how: 'uses', name: 'x', line: 1, value: 'synthetic-secret' } }],
    variables: [{ ...variable, value: 'synthetic-secret' }],
    env: { API_KEY: 'synthetic-secret' },
  }));
  assert.equal(b.run(ask(b)).code, 0);
  assert.equal(fs.readFileSync(b.at('impact.json'), 'utf8').includes('synthetic-secret'), false);
  const { answer: kept } = read(b.at('impact.json'));
  assert.deepEqual(kept.variables, [variable]);
  assert.deepEqual(kept.files[0].use, { how: 'uses', name: 'x', line: 1 });
  assert.equal('env' in kept, false);
});

test('check with no brain configured says so and compares nothing', (t) => {
  const b = box(t);
  const args = ['check', plan(b, ['T1', 'pending', 'none']), '--impact', saved(b, answer({ files: [file('api', 'src/a.js')] }))];
  for (const value of ['', undefined]) {
    const r = b.run(args, { KAIZEN_BRAIN: value });
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, lines(OFF));
    assert.equal(r.err, '');
  }
});

test('search and status print what the brain printed, and otherwise one line, with nothing saved', async (t) => {
  const b = box(t);
  const printed = 'api/src/a.js:1  total\nupToDate\n';
  b.brain({ stdout: printed, stderr: 'agentic-brain: updating\n' });
  for (const [args, got] of [
    [['search', 'dev', 'order', 'total'], ['search', 'dev', 'order', 'total', '--lang', 'en']],
    [['status'], ['status', '--lang', 'en']],
  ]) {
    const r = b.run(args);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, printed);
    assert.deepEqual(read(b.at('argv.json')), got);
  }
  b.brain({ exit: 1, stdout: 'half', stderr: 'agentic-brain: there is no environment named nope\n' });
  for (const args of [['search', 'nope', 'x'], ['status']]) {
    assert.equal(b.run(args).out, failed('there is no environment named nope'));
    assert.equal(b.run(args, { KAIZEN_BRAIN: '' }).out, lines(OFF));
    assert.equal(b.run(args, { KAIZEN_BRAIN: b.at('absent.mjs') }).out, failed(`KAIZEN_BRAIN names no file: ${b.at('absent.mjs')}`));
  }
  for (const args of [['search'], ['search', 'dev'], ['status', 'dev'], ['status', '--out', 'x']]) {
    assert.equal(b.run(args).code, 2, JSON.stringify(args));
  }
  assert.deepEqual(fs.readdirSync(b.temp), []);
  fs.rmSync(b.at('done'));
  b.brain({ wait: 4000, stdout: printed });
  const r = b.run(['status'], { KAIZEN_BRAIN_WAIT_MS: '1000' });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, lines('brain: no answer in 1 s; it goes on by itself, ask again later; go on without it'));
  for (const end = Date.now() + 30000; !fs.existsSync(b.at('done')) && Date.now() < end;) {
    await new Promise((next) => setTimeout(next, 100));
  }
  assert.equal(fs.existsSync(b.at('done')), true);
});

test('with no --repo one line says that the commit was not compared with a working copy', (t) => {
  const b = box(t);
  b.answers(answer());
  const api = repository(b, 'api');
  assert.equal(b.run(ask(b)).out.split('\n')[1], UNCOMPARED);
  assert.equal(b.run(ask(b, '--repo', api.folder)).out.includes(UNCOMPARED), false);
  assert.equal(check(b, answer(), [['T1', 'pending', 'none']]).split('\n')[1], UNCOMPARED);
  assert.equal(check(b, answer(), [['T1', 'pending', 'none']], '--repo', api.folder).includes(UNCOMPARED), false);
});

test('a folder named like its project stands for the folder, not for the whole project', (t) => {
  const b = box(t);
  const one = answer({ files: [file('api', 'api/models.py'), file('api', 'scripts/export.py')] });
  const out = check(b, one, [['T1', 'pending', 'api/']]);
  assert.match(out, /api\/scripts\/export\.py|ambiguous: api /);
  const two = answer({ files: [file('api', 'src/a.js'), file('web', 'api/proxy.js')] });
  const own = check(b, two, [['T1', 'pending', 'api/']], '--project', 'web');
  assert.match(own, /\n {2}api\/src\/a\.js:1 /);
  assert.doesNotMatch(own, /\n {2}web\/api\/proxy\.js:1 /);
});

test('a path that reads both as a project and as a folder inside one is ambiguous, and neither is counted', (t) => {
  const b = box(t);
  const two = answer({ files: [file('api', 'routes.js'), file('web', 'api/routes.js')] });
  assert.equal(check(b, two, [['T1', 'pending', 'api/routes.js']]), lines(
    TOP,
    'ambiguous: api/routes.js is in api, web; write project/path or pass --project',
    'To check, no task names them (2):',
    '  api/routes.js:1  why of routes.js',
    '  web/api/routes.js:1  why of api/routes.js',
    HINTS,
  ));
  const self = answer({ files: [file('inventory', 'inventory/a.py'), file('inventory', 'b.py'), file('web', 'c.js')] });
  const out = check(b, self, [['T1', 'pending', 'inventory/']]);
  assert.match(out, /\nambiguous: inventory is in inventory; /);
  assert.match(out, /\nTo check, no task names them \(3\):/);
  assert.match(check(b, self, [['T1', 'pending', 'inventory/']], '--project', 'inventory'),
    /\nTo check, no task names them \(2\):\n {2}inventory\/b\.py:1 [^\n]*\n {2}web\/c\.js:1 /);
});

test('a test that the answer names is known, and counts for nothing else', (t) => {
  const b = box(t);
  const data = answer({
    start: [{ project: 'web', file: 'src/b.js', line: 1, symbol: null, tests: [{ project: 'web', file: 'spec/b.js' }] }],
    files: [file('api', 'src/a.js', { tests: [{ project: 'api', file: 'checks/a.js' }] }), file('web', 'src/b.js')],
  });
  assert.equal(check(b, data, [['T1', 'pending', 'api/checks/a.js, spec/b.js, checks/']]), lines(
    TOP,
    'To check, no task names them (2):',
    '  api/src/a.js:1  why of src/a.js',
    '  web/src/b.js:1  why of src/b.js',
    HINTS,
  ));
});

test('a file is listed as untested only when no task that names it names a test file', (t) => {
  const b = box(t);
  const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((name) => `src/${name}.js`);
  const data = answer({
    files: names.map((name) => file('api', name, { tests: [] })),
    untested: names.map((name) => ({ project: 'api', file: name })),
  });
  const out = check(b, data, [
    ['T1', 'pending', 'src/a.js, x/a.test.js'],
    ['T2', 'pending', 'src/b.js, x/b.spec.ts'],
    ['T3', 'pending', 'src/c.js, x/test_c.py'],
    ['T4', 'pending', 'src/d.js, x/d_test.go'],
    ['T5', 'pending', 'src/e.js, __tests__/e.js'],
    ['T6', 'pending', 'src/f.js, tests/'],
    ['T7', 'pending', 'src/a.js, src/g.js, x/testing.js, latest/x.js'],
  ]);
  assert.ok(out.includes('\nThe brain found no test, one run as a command is not seen (1):\n  api/src/g.js\n'), out);
});

test('a target that no task names is listed, and the all-clear needs a test known or named for every start', (t) => {
  const b = box(t);
  const helper = { project: 'api', module: '', file: 'test/helper.js', line: 3, symbol: null, tests: [], moreTests: 0 };
  const data = answer({ start: [helper, { ...helper, file: 'test/other.js', symbol: 'makeOrder', line: 7 }] });
  assert.equal(check(b, data, [['T1', 'pending', 'none']]), lines(
    TOP,
    'To check, no task names them (2):',
    '  api/test/helper.js:3  the file asked for',
    '  api/test/other.js:7  holds makeOrder, line 7',
    HINTS,
  ));
  assert.equal(check(b, answer({ start: [helper] }), [['T1', 'pending', 'test/helper.js']]), lines(TOP, HINTS));
  const used = { ...helper, tests: [{ project: 'api', file: 'test/a.test.js' }] };
  assert.equal(check(b, answer({ start: [used] }), [['T1', 'pending', 'test/helper.js']]),
    lines(TOP, 'every file of the answer is in a task and has a test', HINTS));
});

test('a temp folder that cannot be read or removed does not break an ask', (t) => {
  const b = box(t);
  const brain = (body) => fs.writeFileSync(b.at('brain.mjs'), `import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const folder = path.join(os.tmpdir(), fs.readdirSync(os.tmpdir()).find((name) => name.startsWith('brain-impact-')));
${body}
`);
  // What the program wrote as errors is gone by the time it has ended.
  brain("fs.renameSync(path.join(folder, 'err'), path.join(folder, 'gone')); process.exitCode = 1;");
  const unread = b.run(ask(b));
  assert.equal(unread.err, '');
  assert.equal(unread.code, 0);
  assert.match(unread.out, /^brain: failed: [^\n]*ENOENT[^\n]*; go on without it\n$/);
  // A folder that is the current one of a process still running cannot be removed on Windows.
  brain(`spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], { cwd: folder, detached: true, stdio: 'ignore' }).unref();
process.stdout.write(${JSON.stringify(JSON.stringify(answer()))});`);
  const held = b.run(ask(b));
  assert.equal(held.err, '');
  assert.equal(held.code, 0);
  assert.match(held.out, /^brain: used, dev: /);
});

test('the reason says what is wrong with an answer or with git, and never a value of the answer', (t) => {
  const b = box(t);
  b.answers(answer({ files: [{ ...file('api', 'a.js'), line: 'synthetic-secret' }] }));
  assert.equal(b.run(ask(b)).out, failed('the answer has a missing or wrong field: files[].line'));
  const api = repository(b, 'api');
  b.answers(answer());
  const second = (over) => b.run(ask(b, '--repo', api.folder), over).out.split('\n')[1];
  assert.equal(second({ GIT_TEST_ASSUME_DIFFERENT_OWNER: '1' }).startsWith(
    `brain: ${api.folder} is not compared: fatal: detected dubious ownership in repository at '`), true);
  const unset = Object.fromEntries(Object.keys(b.env).filter((name) => /^path$/i.test(name)).map((name) => [name, undefined]));
  assert.equal(second({ ...unset, PATH: b.temp }), `brain: ${api.folder} is not compared: git was not found`);
});

test('every list shows ten at most and counts the rest', (t) => {
  const b = box(t);
  const many = (make) => Array.from({ length: 12 }, (_, i) => make(`n${String(i).padStart(2, '0')}`, i));
  const data = answer({
    files: many((name) => file('api', `${name}.js`, { tests: [] })),
    untested: many((name) => ({ project: 'api', file: `${name}.js` })),
    services: many((name) => ({ project: name })),
    variables: many((name, line) => ({ name, project: 'api', file: 'a.js', line })),
  });
  data.freshness.projects = many((name) => ({ project: name, branch: 'main', commit: A, state: 'old', reason: 'r' }));
  const rows = [['T0', 'pending', 'api/'], ...many((name) => [name, 'pending', 'a.js and more'])];
  const r = b.run(['check', plan(b, ...rows), '--impact', saved(b, data, many((name) => name))]);
  assert.equal(r.code, 0, r.err);
  const out = r.out.split('\n');
  const ten = many((name) => name).slice(0, 10).join(', ');
  assert.equal(out[0], `brain: answer of ${ASKED} for ${ten}, and 2 more, dev: `
    + `${many((name) => `${name}@main aaaaaaaa`).slice(0, 10).join(', ')}, and 2 more`);
  assert.equal(out.filter((line) => / is old: r$/.test(line)).length, 10);
  assert.ok(out.includes('brain: and 2 more projects are old'), r.out);
  assert.equal(out.filter((line) => line.includes('its task is skipped')).length, 10);
  assert.ok(r.out.includes('its task is skipped\nand 2 more\n'), r.out);
  const untested = out.indexOf('The brain found no test, one run as a command is not seen (12):');
  assert.deepEqual(out.slice(untested + 1, untested + 12), [...many((name) => `  api/${name}.js`).slice(0, 10), '  and 2 more']);
  assert.ok(out.includes(`Services to check: ${ten}, and 2 more`), r.out);
  assert.ok(out.includes(`Environment variables: ${ten}, and 2 more`), r.out);
});

test('an answer of another environment than the one asked is a failed ask, and such a saved file is damaged', (t) => {
  const b = box(t);
  b.answers(answer());
  assert.equal(b.run(ask(b)).code, 0);
  const before = fs.readFileSync(b.at('impact.json'), 'utf8');
  b.answers(answer({ environment: 'prod' }));
  assert.equal(b.run(ask(b)).out,
    failed('the answer has a missing or wrong field: environment', `; the earlier answer of ${JSON.parse(before).asked} is kept`));
  assert.equal(fs.readFileSync(b.at('impact.json'), 'utf8'), before);
  // The program writes a name in small letters, whatever was typed.
  b.answers(answer());
  assert.match(b.run(['ask', 'Dev', 'src/a.js', '--out', b.at('impact.json')]).out, /^brain: used, Dev: /);
  const checked = () => b.run(['check', plan(b, ['T1', 'pending', 'none']), '--impact', b.at('impact.json')]).out;
  assert.match(checked(), /^brain: answer of /);
  fs.writeFileSync(b.at('impact.json'),
    JSON.stringify({ asked: ASKED, environment: 'prod', targets: ['a'], answer: answer() }));
  assert.equal(checked(), lines(`brain: no answer saved at ${b.at('impact.json')}; plan as without a brain`));
});

const withProjects = (names, over) => answer({
  freshness: { state: 'current', checked: ASKED, projects: names.map((project) => ({ project, branch: 'main', commit: A, state: 'current' })) },
  ...over,
});

test('the name of a project does not make its files tests, a test folder inside it does', (t) => {
  const b = box(t);
  const bare = (project, name) => file(project, name, { tests: [] });
  const data = withProjects(['api', 'tests', 'web'], {
    files: [bare('tests', 'src/main.js'), bare('api', 'src/a.js'), bare('tests', 'src/b.js'), bare('web', 'src/c.js'),
      bare('web', 'tests/helper.js')],
  });
  const out = check(b, data, [
    ['T1', 'pending', 'tests/src/main.js'],
    ['T2', 'pending', 'api/src/a.js, tests/new.js'],
    ['T3', 'pending', 'tests/src/b.js, tests/test/b.js'],
    ['T4', 'pending', 'src/c.js, tests/helper.js'],
  ], '--project', 'web');
  assert.ok(out.includes('\nThe brain found no test, one run as a command is not seen (2):\n  tests/src/main.js\n  api/src/a.js\n'), out);
});

test('a state written with emphasis marks counts as dropped', (t) => {
  const b = box(t);
  const data = answer({ files: [file('api', 'src/a.js'), file('api', 'src/b.js')] });
  assert.equal(check(b, data, [['T1', '_dropped_', 'src/a.js'], ['T2', '**_Dropped_** (replaced)', 'src/b.js']]), lines(
    TOP,
    'To check, no task names them (2):',
    '  api/src/a.js:1  why of src/a.js',
    '  api/src/b.js:1  why of src/b.js',
    HINTS,
  ));
});

test('a file with no test of its own is untested also when the list of untested files lacks it', (t) => {
  const b = box(t);
  const data = answer({ files: [file('api', 'src/a.js', { tests: [] })] });
  assert.equal(check(b, data, [['T1', 'pending', 'src/a.js']]),
    lines(TOP, 'The brain found no test, one run as a command is not seen (1):', '  api/src/a.js', HINTS));
  assert.equal(check(b, data, [['T1', 'pending', 'src/a.js, test/a.test.js']]).includes('found no test'), false);
});

test('a reason is shown up to 200 characters and saved whole', (t) => {
  const b = box(t);
  const data = withOld('r'.repeat(500));
  data.files = [file('api', 'src/a.js', { why: 'w'.repeat(500) })];
  b.answers(data);
  const old = `brain: web is old: ${'r'.repeat(200)}`;
  assert.equal(b.run(ask(b)).out.split('\n')[1], old);
  const out = b.run(['check', plan(b, ['T1', 'pending', 'none']), '--impact', b.at('impact.json')]).out.split('\n');
  assert.equal(out[1], old);
  assert.ok(out.includes(`  api/src/a.js:1  ${'w'.repeat(200)}`), out.join('\n'));
  const { answer: kept } = read(b.at('impact.json'));
  assert.equal(kept.files[0].why.length, 500);
  assert.equal(kept.freshness.projects[1].reason.length, 500);
});

test('search takes twelve words at most', (t) => {
  const b = box(t);
  b.brain({ stdout: 'found\n' });
  const words = Array.from({ length: 13 }, (_, i) => `w${i}`);
  const r = b.run(['search', 'dev', ...words]);
  assert.equal(r.code, 2);
  assert.match(r.err, /^brain: at most 12 words; usage: /);
  assert.equal(b.started(), false);
  assert.equal(b.run(['search', 'dev', ...words.slice(1)]).out, 'found\n');
});
