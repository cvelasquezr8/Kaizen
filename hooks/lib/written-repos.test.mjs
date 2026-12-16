import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NO_DAEMON, git, repoOf, sameDir, shellTargets, writtenFiles } from './written-repos.mjs';

const TIMEOUT = 20000;

function scratch(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-written-repos-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const gitIn = (dir, ...args) => spawnSync('git', ['-c', 'core.fsmonitor=false', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, encoding: 'utf8' });
function makeRepo(dir, name) {
  const r = path.join(dir, name);
  fs.mkdirSync(r);
  gitIn(r, 'init', '-q');
  fs.writeFileSync(path.join(r, 'a.txt'), 'one\n');
  gitIn(r, 'add', '.');
  gitIn(r, 'commit', '-q', '-m', 'init');
  return r;
}
const tool = (name, input) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name, input }] } }) + '\n';

test('NO_DAEMON keeps the file-system monitor off', () => {
  assert.deepEqual(NO_DAEMON, ['-c', 'core.fsmonitor=false']);
});

test('sameDir folds case on Windows only', () => {
  const mixed = path.join(os.tmpdir(), 'Work', 'Repo');
  assert.equal(sameDir(mixed), process.platform === 'win32' ? mixed.toLowerCase() : mixed);
});

test('git runs the real git in the folder, with the no-daemon options', (t) => {
  const repo = makeRepo(scratch(t), 'repo');
  const r = git(repo, ['rev-parse', '--show-toplevel'], { timeout: TIMEOUT });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(sameDir(path.resolve(r.stdout.trim())), sameDir(repo));
});

test('git puts NO_DAEMON before the arguments and runs the given bin instead of git', (t) => {
  const dir = scratch(t);
  const echo = path.join(dir, 'echo-args.mjs');
  fs.writeFileSync(echo, 'console.log(JSON.stringify(process.argv.slice(2)));\n');
  const r = git(dir, ['rev-parse', '--show-toplevel'], { timeout: TIMEOUT, bin: [process.execPath, echo] });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), [...NO_DAEMON, 'rev-parse', '--show-toplevel']);
});

test('git stops at the timeout the caller gives', (t) => {
  const dir = scratch(t);
  const sleeper = path.join(dir, 'sleeper.mjs');
  fs.writeFileSync(sleeper, 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);\n');
  const started = Date.now();
  const r = git(dir, ['status'], { timeout: 300, bin: [process.execPath, sleeper] });
  assert.equal(r.error?.code, 'ETIMEDOUT');
  assert.ok(Date.now() - started < 4000, 'killed at the timeout, not at the end of the sleep');
});

test('repoOf: the top of the repo for the repo folder and for a subfolder', (t) => {
  const repo = makeRepo(scratch(t), 'repo');
  fs.mkdirSync(path.join(repo, 'sub'));
  for (const dir of [repo, path.join(repo, 'sub')]) {
    const found = repoOf(dir, { timeout: TIMEOUT });
    assert.equal(sameDir(found.top), sameDir(repo), dir);
    assert.deepEqual(Object.keys(found), ['top']);
  }
});

test('repoOf: none for a folder in no repo', (t) => {
  const dir = scratch(t);
  assert.deepEqual(repoOf(dir, { timeout: TIMEOUT }), { none: true });
});

test('repoOf: failed when a repo is there and git cannot read it, and when git cannot run', (t) => {
  const dir = scratch(t);
  const broken = makeRepo(dir, 'broken');
  fs.writeFileSync(path.join(broken, '.git', 'config'), '[core\nnot a config\n');
  assert.deepEqual(repoOf(broken, { timeout: TIMEOUT }), { failed: true });
  assert.deepEqual(repoOf(dir, { timeout: TIMEOUT, bin: [path.join(dir, 'no-such-git')] }), { failed: true });
});

test('shellTargets: the plain path of a > or >> redirect and of every tee operand', () => {
  const cases = [
    ['echo hi > out.txt', ['out.txt']],
    ['echo hi >> out.txt', ['out.txt']],
    ['echo hi>out.txt', ['out.txt']],
    ['echo hi>>out.txt', ['out.txt']],
    ['run 2> out.txt', ['out.txt']],
    ['printf k 2>err.txt', ['err.txt']],
    ['echo hi > "out.txt"', ['out.txt']],
    ['echo hi | tee out.txt', ['out.txt']],
    ['echo x | tee -a one.txt two.txt', ['one.txt', 'two.txt']],
    ['echo x | tee first.txt second.txt', ['first.txt', 'second.txt']],
  ];
  for (const [command, expected] of cases) assert.deepEqual(shellTargets(command), expected, command);
});

test('shellTargets: a variable, a substitution, a glob, /dev/null and a descriptor redirect name no file', () => {
  const noise = ['echo hi > $OUT', 'echo hi > /dev/null', 'run 2>&1', 'cmd>&2', 'cmd | tee 2>&1', 'echo hi > "$(mktemp)"', 'cat <<EOF > $DIR/out.txt', 'ls out.txt'];
  for (const command of noise) assert.deepEqual(shellTargets(command), [], command);
});

test('writtenFiles: the editors and shell targets of a two-repo transcript, and only the editors name a repo folder', (t) => {
  const dir = scratch(t);
  const one = makeRepo(dir, 'one');
  const two = makeRepo(dir, 'two');
  const transcript = path.join(dir, 'agent.jsonl');
  fs.writeFileSync(transcript, [
    tool('Edit', { file_path: path.join(one, 'a.txt') }),
    tool('Write', { file_path: path.join(two, 'new.txt') }), // a new file: only its folder exists
    tool('Bash', { command: 'echo hi > out.txt' }),
    tool('Read', { file_path: path.join(two, 'a.txt') }),
    'not json at all\n',
  ].join(''));
  const wrote = writtenFiles(transcript, one);
  assert.deepEqual([...wrote.files].sort(), [path.join(one, 'a.txt'), path.join(two, 'new.txt'), path.join(one, 'out.txt')].map(sameDir).sort());
  assert.deepEqual([...wrote.dirs].map(sameDir).sort(), [one, two].map(sameDir).sort());
});

test('writtenFiles: a relative path is read against the cwd, and the nearest existing folder names the repo', (t) => {
  const dir = scratch(t);
  const one = makeRepo(dir, 'one');
  const transcript = path.join(dir, 'agent.jsonl');
  fs.writeFileSync(transcript, tool('Write', { file_path: path.join('not-yet', 'deep', 'file.txt') }));
  const wrote = writtenFiles(transcript, one);
  assert.deepEqual([...wrote.files], [sameDir(path.join(one, 'not-yet', 'deep', 'file.txt'))]);
  assert.deepEqual([...wrote.dirs].map(sameDir), [sameDir(one)]);
});

test('writtenFiles: edited holds the editing tools\' files only, never a shell target', (t) => {
  const dir = scratch(t);
  const one = makeRepo(dir, 'one');
  const transcript = path.join(dir, 'agent.jsonl');
  fs.writeFileSync(transcript, [
    tool('Edit', { file_path: path.join(one, 'a.txt') }),
    tool('NotebookEdit', { notebook_path: path.join(one, 'n.ipynb') }),
    tool('Bash', { command: 'echo hi > out.txt' }),
  ].join(''));
  const wrote = writtenFiles(transcript, one);
  assert.deepEqual([...wrote.edited].sort(), [path.join(one, 'a.txt'), path.join(one, 'n.ipynb')].map(sameDir).sort());
  assert.ok(wrote.files.has(sameDir(path.join(one, 'out.txt'))), 'files still holds the shell target');
});
