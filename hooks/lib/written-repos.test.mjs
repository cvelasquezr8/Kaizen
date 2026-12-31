import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NO_DAEMON, git, pathKey, repoOf, sameDir, shellTargets, writtenFiles, wslPath } from './written-repos.mjs';
import { SAFE_LINUX } from './safe-git.mjs';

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
  const off = ['core.fsmonitor=false', `core.hooksPath=${process.platform === 'win32' ? '//./NUL' : '/dev/null'}`, 'hook.post-index-change.enabled=false', 'log.showSignature=false', 'safe.bareRepository=explicit'];
  assert.deepEqual(NO_DAEMON, off.flatMap((option) => ['-c', option]));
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

test('the question about the filters and the command share one time limit', (t) => {
  const repo = makeRepo(scratch(t), 'repo');
  const slow = path.join(scratch(t), 'slow-git.mjs');
  fs.writeFileSync(slow, `import { spawnSync } from 'node:child_process';
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
process.exit(spawnSync('git', process.argv.slice(2), { stdio: 'inherit' }).status);
`);
  // each of the two calls fits the limit alone
  const r = git(repo, ['status', '--porcelain'], { timeout: 3500, bin: [process.execPath, slow] });
  assert.equal(r.error?.code, 'ETIMEDOUT', `status ${r.status}: ${r.stderr}`);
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

test('git never fetches what a partial clone lacks: the variable is set for every git, over that of the caller', (t) => {
  const dir = scratch(t);
  const printer = path.join(dir, 'print-env.mjs');
  fs.writeFileSync(printer, 'console.log(JSON.stringify([process.env.GIT_NO_LAZY_FETCH ?? null, process.env.KEPT ?? null]));\n');
  const seen = (env) => JSON.parse(git(dir, ['status'], { timeout: TIMEOUT, bin: [process.execPath, printer], ...(env && { env }) }).stdout);
  process.env.KEPT = 'of the process';
  t.after(() => delete process.env.KEPT);
  assert.deepEqual(seen(), ['1', 'of the process']);
  assert.deepEqual(seen({ ...process.env, GIT_NO_LAZY_FETCH: '0', KEPT: 'of the caller' }), ['1', 'of the caller']);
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
  assert.deepEqual(repoOf(broken, { timeout: TIMEOUT }), { failed: true, why: 'exit 128' });
  assert.deepEqual(repoOf(dir, { timeout: TIMEOUT, bin: [path.join(dir, 'no-such-git')] }), { failed: true, why: 'ENOENT' });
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

// ---- folders on the WSL share ----
const onlyWindows = { skip: process.platform !== 'win32' && 'the WSL share is a Windows path' };
const DISTRO = 'Kz-Fake 22.04';

test('wslPath: the distribution, the Linux folder (case kept) and the share prefix of every form of a share path', () => {
  const at = (distro, dir, host = 'wsl.localhost') => ({ distro, dir, share: `\\\\${host}\\${distro}` });
  const cases = [
    ['\\\\wsl.localhost\\Ubuntu\\home\\Me', at('Ubuntu', '/home/Me')],
    ['//wsl.localhost/Ubuntu/home/Me', at('Ubuntu', '/home/Me')],
    ['\\\\wsl$\\Ubuntu\\home\\Me\\', at('Ubuntu', '/home/Me', 'wsl$')],
    ['\\\\WSL.LocalHost\\Ubuntu\\home', at('Ubuntu', '/home', 'WSL.LocalHost')],
    ['\\\\?\\UNC\\wsl.localhost\\Ubuntu\\home', at('Ubuntu', '/home')],
    ['\\\\wsl.localhost\\Ubuntu-22.04\\srv/a b', at('Ubuntu-22.04', '/srv/a b')],
    ['//wsl$/My Distro.v2/x', at('My Distro.v2', '/x', 'wsl$')],
  ];
  for (const [input, expected] of cases) assert.deepEqual(wslPath(input, 'win32'), expected, input);
});

test('wslPath: a share path that cannot be mapped says so; another path, or another system, is not on the share', () => {
  const unmapped = ['\\\\wsl.localhost', '\\\\wsl.localhost\\', '\\\\wsl.localhost\\\\home', '\\\\wsl.localhost\\Ubuntu', '\\\\wsl.localhost\\Ubuntu\\', '\\\\wsl.localhost\\Ubuntu\\home\\..\\etc', '//wsl$/Ubuntu/..', '//wsl$/../x'];
  for (const input of unmapped) assert.deepEqual(wslPath(input, 'win32'), { unmapped: true }, input);
  const other = ['C:\\repo', '\\\\server\\share\\repo', '\\\\wsl.localhost.example\\Ubuntu\\x', '/home/me', 'repo'];
  for (const input of other) assert.equal(wslPath(input, 'win32'), null, input);
  assert.equal(wslPath('//wsl.localhost/Ubuntu/home', 'linux'), null);
});

test('pathKey: the two share hosts and both slashes name one file; other paths compare as sameDir does', onlyWindows, () => {
  const key = pathKey('\\\\wsl.localhost\\Ubuntu\\home\\me\\a.txt');
  for (const other of ['//wsl$/Ubuntu/home/me/a.txt', '\\\\?\\UNC\\WSL.localhost\\ubuntu\\home\\me\\a.txt']) assert.equal(pathKey(other), key, other);
  assert.notEqual(pathKey('\\\\wsl.localhost\\Debian\\home\\me\\a.txt'), key);
  const local = path.join(os.tmpdir(), 'Work');
  assert.equal(pathKey(local), sameDir(local));
});

// A stand-in for wsl (KAIZEN_GUARD_WSL), set on this process: it prints its arguments as JSON, or `answer` when given, and exits with `status`.
function fakeWsl(t, { answer, status = 0 } = {}) {
  const file = path.join(scratch(t), 'fake-wsl.mjs');
  fs.writeFileSync(file, `process.stdout.write(${answer === undefined ? 'JSON.stringify(process.argv.slice(2))' : JSON.stringify(answer)});\nprocess.exit(${status});\n`);
  const before = { KAIZEN_GUARD_TEST: process.env.KAIZEN_GUARD_TEST, KAIZEN_GUARD_WSL: process.env.KAIZEN_GUARD_WSL };
  Object.assign(process.env, { KAIZEN_GUARD_TEST: '1', KAIZEN_GUARD_WSL: file });
  t.after(() => { for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
}

test('git for a share folder runs git inside that distribution, on the Linux folder', onlyWindows, (t) => {
  fakeWsl(t);
  const r = git(`//wsl.localhost/${DISTRO}/home/Me`, ['ls-files', '-z'], { timeout: TIMEOUT });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), ['-d', DISTRO, '--exec', 'git', '-C', '/home/Me', ...SAFE_LINUX, 'ls-files', '-z']);
});

test('git starts nothing for a share path it cannot map, and reports wsl\'s own failure as an error', onlyWindows, (t) => {
  fakeWsl(t, { status: -1 });
  const unmapped = git(`\\\\wsl.localhost\\${DISTRO}`, ['status'], { timeout: TIMEOUT });
  assert.ok(unmapped.error);
  assert.equal(unmapped.status, null);
  assert.ok(git(`\\\\wsl.localhost\\${DISTRO}\\x`, ['status'], { timeout: TIMEOUT }).error);
});

test('git inside WSL is told to fetch nothing through WSLENV, which keeps what the caller held; the words given to wsl stay', onlyWindows, (t) => {
  fakeWsl(t);
  fs.writeFileSync(process.env.KAIZEN_GUARD_WSL, 'console.log(JSON.stringify([process.env.GIT_NO_LAZY_FETCH ?? null, process.env.WSLENV ?? null, process.argv.slice(2)]));\n');
  const held = process.env.WSLENV;
  t.after(() => { if (held === undefined) delete process.env.WSLENV; else process.env.WSLENV = held; });
  const seen = (env) => JSON.parse(git(`//wsl.localhost/${DISTRO}/home/Me`, ['status'], { timeout: TIMEOUT, ...(env && { env }) }).stdout);
  const words = ['-d', DISTRO, '--exec', 'git', '-C', '/home/Me', ...SAFE_LINUX, 'status', '--ignore-submodules=dirty'];
  delete process.env.WSLENV;
  assert.deepEqual(seen(), ['1', 'GIT_NO_LAZY_FETCH', words]);
  process.env.WSLENV = 'KEPT/p:OTHER';
  assert.deepEqual(seen(), ['1', 'KEPT/p:OTHER:GIT_NO_LAZY_FETCH', words]);
  // The env of the caller, which names it already, with a flag that would keep it from going into Linux: named once, with none.
  assert.deepEqual(seen({ ...process.env, GIT_NO_LAZY_FETCH: '0', WSLENV: 'GIT_NO_LAZY_FETCH/w:KEPT' }), ['1', 'KEPT:GIT_NO_LAZY_FETCH', words]);
});

test('git for a folder outside the share does not start wsl', (t) => {
  fakeWsl(t, { answer: 'wsl was started' });
  const repo = makeRepo(scratch(t), 'repo');
  assert.equal(sameDir(path.resolve(git(repo, ['rev-parse', '--show-toplevel'], { timeout: TIMEOUT }).stdout.trim())), sameDir(repo));
});

test('repoOf on the share gives the top back as a share path, under the host the folder was named with', onlyWindows, (t) => {
  fakeWsl(t, { answer: '/home/Me/Repo\n' });
  for (const host of ['wsl.localhost', 'wsl$']) {
    assert.deepEqual(repoOf(`\\\\${host}\\${DISTRO}\\home\\Me\\Repo\\sub`, { timeout: TIMEOUT }), { top: `\\\\${host}\\${DISTRO}\\home\\Me\\Repo` });
  }
});

for (const [status, expected] of [[128, { none: true }], [1, { failed: true, why: 'exit 1' }], [-1, { failed: true, why: 'wsl failed' }]]) {
  test(`repoOf on the share with no .git above: git inside WSL exiting ${status} gives ${JSON.stringify(expected)}`, onlyWindows, (t) => {
    fakeWsl(t, { answer: '', status });
    assert.deepEqual(repoOf(`\\\\wsl.localhost\\${DISTRO}\\home\\loose`, { timeout: TIMEOUT }), expected);
  });
}

test('repoOf on a share path that cannot be mapped is failed', onlyWindows, () => {
  assert.deepEqual(repoOf(`\\\\wsl.localhost\\${DISTRO}`, { timeout: TIMEOUT }), { failed: true, why: 'no Linux folder for this share path' });
});

test('shellTargets: the `$` of the wsl$ share host is part of the name, not a variable', () => {
  assert.deepEqual(shellTargets('echo hi > //wsl$/Ubuntu/home/a.txt'), ['//wsl$/Ubuntu/home/a.txt']);
  assert.deepEqual(shellTargets("echo hi | tee '\\\\wsl$\\Ubuntu\\home\\a.txt'"), ['\\\\wsl$\\Ubuntu\\home\\a.txt']);
  assert.deepEqual(shellTargets('echo hi > //wsl$/Ubuntu/$DIR/a.txt'), []);
  assert.deepEqual(shellTargets('echo hi > //wsl$HOST/a.txt'), []);
});

test('shellTargets: a double-quoted share path with escaped backslashes is read as Bash reads it; another path stays as written', () => {
  const read = String.raw`\\wsl.localhost\Ubuntu\home\n.txt`;
  const dollar = String.raw`\\wsl$\Ubuntu\home\n.txt`;
  assert.deepEqual(shellTargets(String.raw`cat k > "\\\\wsl.localhost\\Ubuntu\\home\\n.txt"`), [read]);
  assert.deepEqual(shellTargets(String.raw`cat k | tee -a "\\\\wsl.localhost\\Ubuntu\\home\\n.txt"`), [read]);
  assert.deepEqual(shellTargets(String.raw`cat k >> "\\\\wsl$\\Ubuntu\\home\\n.txt"`), [dollar]);
  assert.deepEqual(shellTargets(String.raw`cat k | tee "\\\\wsl\$\\Ubuntu\\home\\n.txt"`), [dollar]);
  assert.deepEqual(shellTargets(String.raw`cat k > "\\\\wsl.localhost\\Ubuntu\\$DIR\\n.txt"`), []);
  assert.deepEqual(shellTargets(String.raw`cat k > "C:\\x\\n.txt"`), [String.raw`C:\\x\\n.txt`]);
  assert.deepEqual(shellTargets(String.raw`cat k > '\\wsl$\Ubuntu\home\n.txt'`), [dollar]);
});

test('on the share the Linux path keeps its letter case, the host and the distribution do not', onlyWindows, (t) => {
  const key = pathKey('\\\\wsl.localhost\\Ubuntu\\home\\Proj');
  assert.equal(pathKey('\\\\WSL.LOCALHOST\\UBUNTU\\home\\Proj'), key);
  assert.notEqual(pathKey('\\\\wsl.localhost\\Ubuntu\\home\\proj'), key);
  assert.equal(pathKey(key), key);
  const transcript = path.join(scratch(t), 'agent.jsonl');
  fs.writeFileSync(transcript, [tool('Edit', { file_path: `\\\\wsl.localhost\\${DISTRO}\\home\\A.txt` }), tool('Edit', { file_path: `\\\\wsl.localhost\\${DISTRO}\\home\\a.txt` })].join(''));
  const wrote = writtenFiles(transcript, os.tmpdir());
  assert.equal(wrote.files.size, 2);
  assert.equal(wrote.edited.size, 2);
});
