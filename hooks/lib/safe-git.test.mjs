// A repository configures a command in each of the ways git has; the hooks that work there run none of them. Every way goes through
// the two starts of git that are shared, with none of the options a caller adds for itself, and through the two hooks that start git
// on their own. Each way has its control: a plain git runs the command.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { git as guardGit } from '../commit-guard/commit-repo.mjs';
import { git as writtenGit, repoOf } from './written-repos.mjs';
import { LFS_MISSING, attributes, control, edit, lfsRepo, makeRepo, nestedBare, setup } from '../worker-report/fixtures/planted.mjs';

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-safe-git-')));
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
const home = path.join(root, 'home');
fs.mkdirSync(home);
Object.assign(process.env, { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, KAIZEN_GUARD_HOME: path.join(home, 'kz') });
const fwd = (p) => p.replaceAll('\\', '/');
const TIMEOUT = 20000;
const safeGit = () => import('./safe-git.mjs');

// What the hooks ask git, through the shared starts.
const ASKED = [['status', '--porcelain'], ['diff', 'HEAD'], ['diff', '--cached'], ['log', '-1', '--format=%B', 'HEAD']];
const HOOKS = {
  'danger-guard': (cwd) => ({ cwd, tool_name: 'Bash', tool_input: { command: 'rm a.txt' } }),
  'sensitive-path-guard': (cwd) => ({ cwd, tool_name: 'Grep', tool_input: { pattern: 'one', path: cwd } }),
};
let sessions = 0;
const hook = (name, cwd) => {
  const file = fileURLToPath(new URL(`../${name}/${name}.mjs`, import.meta.url));
  const r = spawnSync(process.execPath, [file], { cwd: home, encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: `s${++sessions}`, ...HOOKS[name](cwd) }) });
  return r.status;
};

// Everything the hooks do in the folder; returns the status each question to git, and each of the two hooks, ended with.
function hooksWorkIn(dir) {
  const answers = [];
  for (const args of ASKED) {
    fs.utimesSync(path.join(dir, 'b.txt'), new Date(0), new Date(1e12 + 1000 * answers.length)); // the index is written again
    answers.push(writtenGit(dir, args, { timeout: TIMEOUT }).status);
    try { answers.push(guardGit(dir, {}, args, [0]).status); } catch { answers.push('refused'); }
  }
  fs.writeFileSync(path.join(dir, 'x.pem'), 'fake\n'); // a name that makes the search ask git what it ignores
  for (const name of Object.keys(HOOKS)) answers.push(hook(name, dir));
  return answers;
}

let made = 0;
const fresh = () => {
  const repo = makeRepo(path.join(root, `repo${++made}`));
  edit(repo.dir);
  return repo;
};
const config = (repo, key, value) => setup(repo.dir, 'config', '--add', key, value);
const filter = (repo, key, value) => { attributes(repo.dir, '* filter=x'); config(repo, `filter.x.${key}`, value); };
const script = (file, body) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 }); };
const plain = (dir, ...args) => () => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });

// A partial clone of a repository, which lacks the trees and blobs its index names.
function partial(repo) {
  const up = repo.dir;
  setup(up, 'mv', 'b.txt', 'moved.txt');
  setup(up, 'commit', '-qm', 'mv');
  setup(up, 'config', 'uploadpack.allowFilter', 'true');
  setup(up, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  const dir = `${up}-clone`;
  setup(root, 'clone', '-q', '--no-checkout', '--filter=tree:0', `file://${fwd(up)}`, dir);
  const index = setup(up, 'ls-tree', '-r', 'HEAD~1').replace(/^(\d+) blob (\w+)\t(.*)$/gm, '$1 $2\t$3');
  const r = spawnSync('git', ['-c', 'core.fsmonitor=false', 'update-index', '--add', '--index-info'], { cwd: dir, input: index, encoding: 'utf8', env: { ...process.env, GIT_NO_LAZY_FETCH: '1' } });
  assert.equal(r.status, 0, r.stderr);
  for (const name of ['a.txt', 'b.txt']) fs.writeFileSync(path.join(dir, name), 'changed\n');
  return { ...repo, dir: fwd(dir) };
}

function withSubmodule(plantIn) {
  const repo = fresh();
  const inner = { ...repo, dir: makeRepo(`${repo.dir}/sm`).dir };
  setup(repo.dir, 'config', '-f', '.gitmodules', 'submodule.sm.path', 'sm');
  setup(repo.dir, 'config', '-f', '.gitmodules', 'submodule.sm.url', './sm');
  setup(repo.dir, 'add', '.gitmodules', 'sm', 'a.txt', 'b.txt');
  setup(repo.dir, 'commit', '-qm', 'sm');
  plantIn(inner);
  edit(inner.dir);
  edit(repo.dir);
  return { repo, at: [repo.dir, inner.dir], control: plain(repo.dir, 'status', '--porcelain') };
}

const hooksOfTheIndex = {
  'a hook file': (repo) => script(`${repo.dir}/.git/hooks/post-index-change`, repo.run),
  'core.hooksPath': (repo) => { script(`${repo.dir}/.git/own/post-index-change`, repo.run); config(repo, 'core.hooksPath', '.git/own'); },
  'a hook of the configuration': (repo) => { config(repo, 'hook.zz.event', 'post-index-change'); config(repo, 'hook.zz.command', `${repo.run}; true`); },
};
const inPlace = (plantIn, ...args) => () => {
  const repo = fresh();
  plantIn(repo);
  return { repo, control: plain(repo.dir, ...args) };
};

// name -> () => { repo, control, at (the folders the hooks work in), fails (git cannot answer there) }
const WAYS = {
  'core.fsmonitor': inPlace((repo) => config(repo, 'core.fsmonitor', repo.run), 'status'),
  textconv: inPlace((repo) => { attributes(repo.dir, '* diff=x'); config(repo, 'diff.x.textconv', `${repo.run}; cat`); }, 'diff', 'HEAD'),
  'diff.external': inPlace((repo) => config(repo, 'diff.external', `${repo.run}; true`), 'diff', 'HEAD'),
  'diff.<driver>.command': inPlace((repo) => { attributes(repo.dir, '* diff=x'); config(repo, 'diff.x.command', `${repo.run}; true`); }, 'diff', 'HEAD'),
  'a clean filter': inPlace((repo) => filter(repo, 'clean', `${repo.run}; cat`), 'status'),
  // git smudges an old blob when it writes it out for a text conversion
  'a smudge filter': inPlace((repo) => { attributes(repo.dir, '* diff=x'); config(repo, 'diff.x.textconv', 'cat'); filter(repo, 'smudge', `${repo.run}; cat`); }, 'diff', 'HEAD'),
  'a process filter': inPlace((repo) => filter(repo, 'process', repo.run), 'status'),
  ...Object.fromEntries(Object.entries(hooksOfTheIndex).map(([name, plantIn]) => [name, inPlace(plantIn, 'status')])),
  'include.path with a file-system monitor': inPlace((repo) => { fs.writeFileSync(`${repo.dir}/.git/more`, `[core]\n\tfsmonitor = "${repo.run}"\n`); config(repo, 'include.path', 'more'); }, 'status'),
  'include.path with a clean filter': inPlace((repo) => { attributes(repo.dir, '* filter=x'); fs.writeFileSync(`${repo.dir}/.git/more`, `[filter "x"]\n\tclean = "${repo.run}; cat"\n`); config(repo, 'include.path', 'more'); }, 'status'),
  'log.showSignature with gpg.program': () => {
    const repo = fresh();
    const [tree, parent] = ['HEAD^{tree}', 'HEAD'].map((name) => setup(repo.dir, 'rev-parse', name).trim());
    // built from pieces: the whole line would read as a key block to the scan of this repository
    const armor = (edge) => ['-----', edge, ' PGP SIGNATURE-----'].join('');
    const text = `tree ${tree}\nparent ${parent}\nauthor t <t@t> 1 +0000\ncommitter t <t@t> 1 +0000\ngpgsig ${armor('BEGIN')}\n \n aaaa\n ${armor('END')}\n\nfix: signed\n`;
    const signed = spawnSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], { cwd: repo.dir, input: text, encoding: 'utf8' }).stdout.trim();
    setup(repo.dir, 'update-ref', 'HEAD', signed);
    script(`${repo.dir}/.git/gpg.sh`, repo.run);
    config(repo, 'log.showSignature', 'true');
    config(repo, 'gpg.program', `${repo.dir}/.git/gpg.sh`);
    return { repo, control: plain(repo.dir, 'log', '-1') };
  },
  'a gitdir file': () => {
    const repo = fresh();
    config(repo, 'core.fsmonitor', repo.run);
    filter(repo, 'clean', `${repo.run}; cat`);
    fs.renameSync(`${repo.dir}/.git`, `${repo.dir}-gitdir`);
    fs.writeFileSync(`${repo.dir}/.git`, `gitdir: ${repo.dir}-gitdir\n`);
    return { repo, control: plain(repo.dir, 'status') };
  },
  'a linked worktree': () => {
    const main = fresh();
    const dir = `${main.dir}-linked`;
    setup(main.dir, 'worktree', 'add', '-q', '-b', 'feat/w', dir);
    config(main, 'core.fsmonitor', main.run);
    filter(main, 'clean', `${main.run}; cat`);
    edit(dir);
    return { repo: { ...main, dir }, control: plain(dir, 'status') };
  },
  'a submodule with a file-system monitor': () => withSubmodule((inner) => config(inner, 'core.fsmonitor', inner.run)),
  'a submodule with a clean filter': () => withSubmodule((inner) => filter(inner, 'clean', `${inner.run}; cat`)),
  'a submodule with a hook file': () => withSubmodule(hooksOfTheIndex['a hook file']),
  'a submodule with a hook of the configuration': () => withSubmodule(hooksOfTheIndex['a hook of the configuration']),
  'a lazy fetch by uploadpack': () => {
    const repo = partial(fresh());
    config(repo, 'remote.origin.uploadpack', `${repo.run}; false`);
    return { repo, control: plain(repo.dir, 'diff', '--cached'), fails: true };
  },
  'a lazy fetch by sshCommand': () => {
    const repo = partial(fresh());
    setup(repo.dir, 'config', 'remote.origin.url', 'ssh://nowhere.invalid/x');
    config(repo, 'core.sshCommand', `${repo.run}; false`);
    return { repo, control: plain(repo.dir, 'diff', '--cached'), fails: true };
  },
  // git runs these two only for an alias of its own name and for a terminal, so no hook ever did: they hold that none starts to
  alias: () => {
    const repo = fresh();
    for (const name of ['status', 'diff', 'log', 'rev-parse', 'ls-files', 'check-ignore', 'config', 'zz']) config(repo, `alias.${name}`, `!${repo.run}`);
    return { repo, control: plain(repo.dir, 'zz') };
  },
  'a pager (no control: git starts one only for a terminal)': () => {
    const repo = fresh();
    config(repo, 'core.pager', `${repo.run}; cat`);
    for (const name of ['status', 'diff', 'log']) config(repo, `pager.${name}`, `${repo.run}; cat`);
    return { repo, control: null };
  },
};

for (const [way, make] of Object.entries(WAYS)) test(`not run by the hooks: ${way}`, () => {
  const { repo, at = [repo.dir], control: typed, fails = false } = make();
  repo.ran();
  const answers = at.flatMap((dir) => hooksWorkIn(dir));
  assert.ok(!repo.ran(), 'the repository ran its own command');
  if (fails) assert.ok(answers.some((status) => status !== 0), 'git answered without the objects it lacks');
  else assert.deepEqual(answers.filter((status) => status !== 0), [], 'git answers in this repository');
  if (!typed) return;
  edit(at[0]);
  typed();
  assert.ok(repo.ran(), 'the control: git alone runs it');
});

// The credential helper is asked only while something is fetched over http. The server is a process of its own, as git() waits.
test('not run by the hooks: a credential helper, which a lazy fetch over http asks', async (t) => {
  const server = spawn(process.execPath, ['-e', "require('http').createServer((q, s) => s.writeHead(401, { 'WWW-Authenticate': 'Basic realm=x' }).end()).listen(0, '127.0.0.1', function () { console.log(this.address().port); })"], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => server.kill());
  const port = await new Promise((done) => server.stdout.once('data', (data) => done(String(data).trim())));
  const repo = partial(fresh());
  setup(repo.dir, 'config', 'remote.origin.url', `http://127.0.0.1:${port}/x`);
  config(repo, 'credential.helper', ''); // an empty one drops the helpers of the system, so none of them is asked here
  config(repo, 'credential.helper', `!${repo.run}; true`);
  hooksWorkIn(repo.dir);
  assert.ok(!repo.ran(), 'the repository ran its own command');
  spawnSync('git', ['diff', '--cached'], { cwd: repo.dir, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' } });
  assert.ok(repo.ran(), 'the control: git alone runs it');
});

test('a folder of a clone that only looks like a bare repository is not read as one', () => {
  const nested = nestedBare(fs.mkdtempSync(path.join(root, 'nested-')));
  assert.equal(repoOf(nested.lib, { timeout: TIMEOUT }).top, undefined);
  assert.throws(() => guardGit(nested.lib, {}, ['rev-parse', '--show-toplevel']), /cannot use bare repository/);
  assert.ok(!nested.ran());
  control(nested, nested.lib);
});

test('a diff of the index alone runs no filter and asks git nothing first', () => {
  const repo = fresh();
  fs.writeFileSync(`${repo.dir}/c.txt`, 'new\n');
  setup(repo.dir, 'add', 'c.txt');
  filter(repo, 'clean', `${repo.run}; cat`);
  filter(repo, 'process', repo.run);
  for (const flag of ['--cached', '--staged']) {
    fs.utimesSync(`${repo.dir}/c.txt`, new Date(0), new Date(1e12));
    const r = writtenGit(repo.dir, ['diff', flag, '--name-only'], { timeout: TIMEOUT });
    assert.deepEqual([r.status, r.stdout], [0, 'c.txt\n'], r.stderr);
  }
  assert.ok(!repo.ran(), 'a diff of the index ran a filter');
  control(repo);
});

test('a filter whose name git -c cannot carry is not run: git is not started, and says why', () => {
  const repo = fresh();
  fs.appendFileSync(`${repo.dir}/.git/config`, `[filter "a=b"]\n\tclean = "${repo.run}; cat"\n`);
  attributes(repo.dir, '* filter=a=b');
  for (const args of [['status', '--porcelain'], ['diff', 'HEAD']]) {
    const r = writtenGit(repo.dir, args, { timeout: TIMEOUT });
    assert.equal(r.status, 128);
    assert.match(r.stderr, /the filter "a=b" .*cannot be turned off/);
    assert.equal(r.stdout, '');
    assert.throws(() => guardGit(repo.dir, {}, args), /the filter "a=b" /);
  }
  assert.ok(!repo.ran(), 'the repository ran its own command');
  control(repo);
});

test('a submodule that asks for its own diff gets no second git in it', () => {
  const { repo, at: [, sm] } = withSubmodule(() => {});
  setup(sm, 'commit', '-qam', 'two');
  attributes(`${repo.dir}/sm`, '* diff=x');
  setup(sm, 'config', 'diff.x.textconv', `${repo.run}; cat`);
  setup(repo.dir, 'config', 'diff.submodule', 'diff');
  repo.ran();
  for (const run of [(args) => writtenGit(repo.dir, args, { timeout: TIMEOUT }), (args) => guardGit(repo.dir, {}, args)]) {
    const r = run(['diff', 'HEAD']);
    assert.match(r.stdout, /\+Subproject commit /);
    assert.ok(!repo.ran(), 'the submodule ran its own command');
  }
  plain(repo.dir, 'diff', 'HEAD')();
  assert.ok(repo.ran(), 'the control: git alone runs it');
});

// Git LFS starts the programs that `lfs.extension.*` of a repository names, through the filter that the user defines.
test('not run by the hooks: the program of an extension of Git LFS, which the filter of the user starts', { skip: LFS_MISSING }, (t) => {
  const repo = lfsRepo(fs.mkdtempSync(path.join(root, 'ext-')));
  Object.assign(process.env, repo.env);
  t.after(() => delete process.env.GIT_CONFIG_GLOBAL);
  const mark = `${repo.dir}.ran`;
  script(`${repo.dir}/.git/ext.sh`, `echo ran >> '${mark}'; cat`);
  for (const [key, value] of [['clean', `sh ${repo.dir}/.git/ext.sh %f`], ['smudge', 'cat'], ['priority', '0']]) repo.git('config', `lfs.extension.x.${key}`, value);
  hooksWorkIn(repo.dir);
  assert.ok(!fs.existsSync(mark), 'the repository ran its own command');
  fs.writeFileSync(`${repo.dir}/x.bin`, 'six\n');
  plain(repo.dir, 'status', '--porcelain')();
  assert.ok(fs.existsSync(mark), 'the control: git alone runs it');
});

test('Git LFS set inside the repository with the words of the user stays; with other words it is emptied', { skip: LFS_MISSING }, (t) => {
  const repo = lfsRepo(fs.mkdtempSync(path.join(root, 'local-')));
  Object.assign(process.env, repo.env);
  t.after(() => delete process.env.GIT_CONFIG_GLOBAL);
  fs.writeFileSync(`${repo.dir}/x.bin`, 'one\n'); // as committed: only the filter can tell
  let read = 0;
  const status = () => {
    fs.utimesSync(`${repo.dir}/x.bin`, new Date(0), new Date(1e12 + 1000 * ++read)); // another time each call: git reads it again
    return [writtenGit(repo.dir, ['status', '--porcelain'], { timeout: TIMEOUT }).stdout, guardGit(repo.dir, {}, ['status', '--porcelain']).stdout];
  };
  repo.git('lfs', 'install', '--local');
  assert.deepEqual(status(), ['', '']);
  repo.git('lfs', 'install', '--local', '--force', '--skip-smudge');
  repo.git('config', 'filter.lfs.clean', 'git-lfs clean --  %f'); // one word of the repository that the user does not have
  assert.deepEqual(status(), [' M x.bin\n', ' M x.bin\n']);
});

const listed = (...names) => () => ({ status: 0, stdout: names.map(([scope, name]) => `${scope}\0${name}\0`).join('') });
const none = () => assert.fail('git was asked');

test('safeArgs: only the filters the repository defines are emptied, and only for a command that compares files', async () => {
  const { safeArgs } = await safeGit();
  const start = listed(['system', 'filter.lfs.clean'], ['local', 'filter.a.b.clean'], ['local', 'filter.a.b.process'], ['worktree', 'filter.w x.clean']);
  const off = (name) => ['-c', `${name}.clean=`, '-c', `${name}.process=`, '-c', `${name}.required=false`];
  assert.deepEqual(safeArgs(['status', '-z'], start).args, [...off('filter.a.b'), ...off('filter.w x'), 'status', '--ignore-submodules=dirty', '-z']);
  assert.deepEqual(safeArgs(['rev-parse', 'HEAD'], none).args, ['rev-parse', 'HEAD']);
  const diff = ['diff', '--ignore-submodules=dirty', '--no-ext-diff', '--no-textconv', '--submodule=short'];
  assert.deepEqual(safeArgs(['diff', '--cached', '-U0'], none).args, [...diff, '--cached', '-U0']);
  assert.deepEqual(safeArgs(['diff', '-U0', '--staged'], none).args, [...diff, '-U0', '--staged']);
  // after `--` the word is a path, and the diff reads the work tree
  assert.deepEqual(safeArgs(['diff', '--', '--cached'], () => ({ status: 1, stdout: '' })).args, [...diff, '--', '--cached']);
});

test('safeArgs: a filter list that git cannot give is passed on as the answer, and nothing else is started', async () => {
  const { safeArgs } = await safeGit();
  for (const failed of [{ status: 128, stdout: '' }, { status: null, stdout: '', error: new Error('late') }]) {
    assert.equal(safeArgs(['diff'], () => failed).failed, failed);
    assert.equal(safeArgs(['status'], () => failed).args, undefined);
  }
});

test('safeArgs: a name with "=", a byte that is not UTF-8, or more names than a command line holds is a refusal', async () => {
  const { safeArgs } = await safeGit();
  const many = Array.from({ length: 400 }, (_, i) => ['local', `filter.${'n'.repeat(60)}${i}.clean`]);
  for (const [names, shown] of [
    [[['local', 'filter.a=b.clean']], /the filter "a=b" /],
    [[['local', 'filter.ok.clean'], ['worktree', 'filter.q\uFFFD.process']], /the filter "q\uFFFD" /],
    [[['local', `filter.${'n'.repeat(40000)}.clean`]], /the filter "n{60}" /],
    [many, /the filter "n{60}" /],
  ]) {
    const { failed, args } = safeArgs(['status'], listed(...names));
    assert.equal(args, undefined);
    assert.deepEqual([failed.status, failed.stdout, failed.error], [128, '', undefined]);
    assert.match(failed.stderr, shown);
    assert.ok(failed.stderr.length < 200, 'the message is cut at 200 characters by its readers');
  }
  // a name of the system or the user is not emptied, so it may hold anything
  assert.ok(safeArgs(['status'], listed(['global', 'filter.a=b.clean'])).args);
});

// The answer of git with the value of each key, as the question asks for it.
const holding = (...entries) => () => ({ status: 0, stdout: entries.map(([scope, key, value]) => `${scope}\0${key}\n${value}\0`).join('') });
const emptied = (name) => ['-c', `${name}.clean=`, '-c', `${name}.process=`, '-c', `${name}.required=false`];

test('safeArgs: a filter the repository repeats word for word stays, and one word of its own empties it', async () => {
  const { safeArgs } = await safeGit();
  const outer = [['system', 'filter.lfs.clean', 'lfs clean'], ['global', 'filter.lfs.process', 'lfs process\nsecond line']];
  const same = safeArgs(['status'], holding(...outer, ['local', 'filter.lfs.clean', 'lfs clean'], ['worktree', 'filter.lfs.process', 'lfs process\nsecond line']));
  assert.deepEqual([same.args, same.off], [['status', '--ignore-submodules=dirty'], false]);
  for (const mine of [['local', 'filter.lfs.clean', 'other'], ['local', 'filter.lfs.process', 'lfs clean'], ['local', 'filter.LFS.clean', 'lfs clean']]) {
    const name = mine[1].slice(0, mine[1].lastIndexOf('.'));
    const { args, off } = safeArgs(['status'], holding(...outer, ['local', 'filter.lfs.clean', 'lfs clean'], mine));
    assert.deepEqual([args, off], [[...emptied(name), 'status', '--ignore-submodules=dirty'], true], mine.join(' '));
  }
});

test('safeArgs: an extension of Git LFS of the repository empties every filter, one of the user none', async () => {
  const { safeArgs } = await safeGit();
  const filters = [['system', 'filter.lfs.clean', 'lfs clean'], ['global', 'filter.wrap.process', 'sh wrap'], ['local', 'filter.lfs.clean', 'lfs clean']];
  const status = ['status', '--ignore-submodules=dirty'];
  for (const key of ['lfs.extension.x.clean', 'lfs.Extension.x.smudge']) {
    assert.deepEqual(safeArgs(['status'], holding(...filters, ['local', key, 'x'])).args, [...emptied('filter.lfs'), ...emptied('filter.wrap'), ...status], key);
  }
  assert.deepEqual(safeArgs(['status'], holding(...filters, ['global', 'lfs.extension.x.clean', 'x'], ['local', 'lfs.url', 'x'])).args, status);
});

test('safeArgs: a filter name with a quote or a backslash is a refusal', async () => {
  const { safeArgs } = await safeGit();
  for (const name of ['q"q', 'b\\b']) {
    const { failed, args } = safeArgs(['status'], listed(['local', `filter.${name}.clean`]));
    assert.equal(args, undefined, name);
    assert.ok(failed.stderr.startsWith(`fatal: the filter "${name}" of this repository cannot be turned off`), failed.stderr);
    assert.ok(failed.stderr.length < 200, 'the message is cut at 200 characters by its readers');
  }
});

test('safeArgs: after `--` a word is a path, so a diff of the file "--cached" empties the filters of the repository', async () => {
  const { safeArgs } = await safeGit();
  const { args } = safeArgs(['diff', '--', '--cached'], listed(['local', 'filter.x.clean']));
  assert.deepEqual(args.slice(0, 2), ['-c', 'filter.x.clean=']);
  assert.deepEqual(args.slice(-2), ['--', '--cached']);
});

test('a search in a sparse partial clone that lacks its .gitignore fetches nothing', () => {
  const up = fresh();
  fs.writeFileSync(`${up.dir}/.gitignore`, 'x.pem\n');
  setup(up.dir, 'add', '-A');
  setup(up.dir, 'commit', '-qm', 'ignore');
  setup(up.dir, 'config', 'uploadpack.allowFilter', 'true');
  const dir = `${up.dir}-sparse`;
  setup(root, 'clone', '-q', '--no-checkout', '--filter=blob:none', `file://${up.dir}`, dir);
  setup(dir, 'read-tree', 'HEAD');
  setup(dir, 'update-index', '--skip-worktree', '.gitignore');
  setup(dir, 'config', 'remote.origin.uploadpack', `${up.run}; false`);
  fs.writeFileSync(`${dir}/x.pem`, 'fake\n');
  up.ran();
  assert.equal(hook('sensitive-path-guard', dir), 0);
  assert.ok(!up.ran(), 'the repository ran its own command');
  plain(dir, 'check-ignore', 'x.pem')();
  assert.ok(up.ran(), 'the control: git alone runs it');
});

test('wslEnv: the variables of a safe start are named once and with no flag, and what WSLENV held stays', async () => {
  const { wslEnv } = await safeGit();
  assert.equal(wslEnv(undefined), 'GIT_NO_LAZY_FETCH');
  assert.equal(wslEnv('KEPT/p:GIT_NO_LAZY_FETCH/w::OTHER'), 'KEPT/p:OTHER:GIT_NO_LAZY_FETCH');
});

// Windows looks for a program in the working folder of the child before PATH: where.exe under the name of git stands for any.
test('a git.exe in the folder is not started by a process that has taken the safe start', { skip: process.platform !== 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(root, 'exe-'));
  fs.copyFileSync(path.join(process.env.SystemRoot, 'System32', 'where.exe'), path.join(dir, 'git.exe'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'nodefaultcurrentdirectoryinexepath'));
  const started = (load) => spawnSync(process.execPath, ['--input-type=module', '-e', `${load}import { spawnSync } from 'node:child_process';
process.stdout.write(String(spawnSync('git', ['--version'], { cwd: ${JSON.stringify(dir)}, encoding: 'utf8' }).stdout));`], { encoding: 'utf8', env }).stdout;
  assert.ok(!started('').startsWith('git version'), 'the control: the git.exe of the folder runs');
  assert.ok(started(`import ${JSON.stringify(pathToFileURL(fileURLToPath(new URL('./safe-git.mjs', import.meta.url))).href)};\n`).startsWith('git version'));
});
