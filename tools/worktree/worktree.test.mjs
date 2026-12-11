import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installCommand } from './worktree.mjs';
import * as wt from './worktree.mjs';

const script = fileURLToPath(new URL('./worktree.mjs', import.meta.url));
const env = { ...process.env };
delete env.KAIZEN_WORKTREE_ROOT;
const run = (cwd, args, extraEnv = {}) => spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8', env: { ...env, ...extraEnv } });
const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', `user.email=${['t', 'example.test'].join('@')}`, '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};
const write = (dir, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
};

// A repo named "proj" and an empty root, both under one scratch folder.
function setup(t, { include = true } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-worktree-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const repo = path.join(base, 'proj');
  const root = path.join(base, 'root');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q');
  write(repo, '.gitignore', '.env\nconf/local.json\nother.log\n');
  if (include) write(repo, '.worktreeinclude', '.env\nconf/local.json\ntracked.txt\nnotes.txt\n');
  write(repo, 'tracked.txt', 'v1');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  write(repo, '.env', 'SECRET_VALUE');
  write(repo, 'conf/local.json', '{}');
  write(repo, 'other.log', 'log');
  write(repo, 'notes.txt', 'untracked but not ignored');
  write(repo, 'tracked.txt', 'v2');
  return { repo, root, target: path.join(root, 'proj', 'feat') };
}

test('create copies only files that are listed and ignored', (t) => {
  const { repo, root, target } = setup(t);
  const r = run(repo, ['create', 'feat', '--root', root, '--no-install']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(target, '.env'), 'utf8'), 'SECRET_VALUE');
  assert.ok(fs.existsSync(path.join(target, 'conf', 'local.json')));
  assert.equal(fs.readFileSync(path.join(target, 'tracked.txt'), 'utf8'), 'v1', 'tracked file is never copied');
  assert.ok(!fs.existsSync(path.join(target, 'other.log')), 'ignored but unlisted');
  assert.ok(!fs.existsSync(path.join(target, 'notes.txt')), 'listed but not ignored');
  assert.ok(!r.stdout.includes('SECRET_VALUE') && !r.stderr.includes('SECRET_VALUE'));
  assert.equal(r.stdout.trim().split(/\r?\n/).pop(), target);
  assert.match(git(repo, 'branch', '--list', 'worktree-feat'), /worktree-feat/);
});

test('create without .worktreeinclude copies nothing and says so', (t) => {
  const { repo, root, target } = setup(t, { include: false });
  const r = run(repo, ['create', 'feat', '--root', root, '--no-install']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /no \.worktreeinclude/i);
  assert.ok(!fs.existsSync(path.join(target, '.env')));
});

test('create honors KAIZEN_WORKTREE_ROOT, --branch and --base', (t) => {
  const { repo, root, target } = setup(t);
  const first = git(repo, 'rev-parse', 'HEAD').trim();
  write(repo, 'later.txt', 'x');
  git(repo, 'add', 'later.txt');
  git(repo, 'commit', '-q', '-m', 'later');
  const r = run(repo, ['create', 'feat', '--base', first, '--branch', 'my-branch', '--no-install'], { KAIZEN_WORKTREE_ROOT: root });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(path.join(target, 'later.txt')), 'built from --base');
  assert.equal(git(target, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'my-branch');
});

test('create refuses an existing target', (t) => {
  const { repo, root, target } = setup(t);
  fs.mkdirSync(target, { recursive: true });
  const r = run(repo, ['create', 'feat', '--root', root, '--no-install']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /exists/);
  assert.equal(r.stderr.trim().split(/\r?\n/).length, 1);
});

test('usage errors exit 2', (t) => {
  const { repo, root } = setup(t);
  assert.equal(run(repo, ['create', 'feat']).status, 2, 'no root');
  assert.equal(run(repo, ['create', '--root', root]).status, 2, 'no name');
  assert.equal(run(repo, ['create', '../x', '--root', root]).status, 2, 'unsafe name');
  assert.equal(run(repo, ['create', 'feat', '--root', root, '--bogus']).status, 2, 'unknown flag');
  assert.equal(run(repo, ['nope']).status, 2, 'unknown command');
  assert.equal(run(repo, []).status, 2, 'no command');
});

test('installCommand picks the command by lockfile', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-worktree-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = (...names) => {
    for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f));
    for (const n of names) fs.writeFileSync(path.join(dir, n), '');
    return installCommand(dir);
  };
  assert.equal(files(), null);
  assert.deepEqual(files('package-lock.json'), { cmd: 'npm', args: ['ci'] });
  assert.deepEqual(files('pnpm-lock.yaml'), { cmd: 'pnpm', args: ['install', '--frozen-lockfile'] });
  assert.deepEqual(files('yarn.lock', '.yarnrc.yml'), { cmd: 'yarn', args: ['install', '--immutable'] });
  assert.deepEqual(files('yarn.lock'), { cmd: 'yarn', args: ['install', '--frozen-lockfile'] });
  assert.deepEqual(files('bun.lockb'), { cmd: 'bun', args: ['install', '--frozen-lockfile'] });
  assert.deepEqual(files('bun.lock'), { cmd: 'bun', args: ['install', '--frozen-lockfile'] });
});

test('remove refuses a worktree with uncommitted changes, --force removes it, the branch stays', (t) => {
  const { repo, root, target } = setup(t);
  assert.equal(run(repo, ['create', 'feat', '--root', root, '--no-install']).status, 0);
  write(target, 'tracked.txt', 'edited');
  const refused = run(repo, ['remove', 'feat', '--root', root]);
  assert.equal(refused.status, 1);
  assert.equal(refused.stderr.trim().split(/\r?\n/).length, 1);
  assert.ok(fs.existsSync(target));
  const forced = run(repo, ['remove', 'feat', '--root', root, '--force']);
  assert.equal(forced.status, 0, forced.stderr);
  assert.ok(!fs.existsSync(target));
  assert.match(git(repo, 'branch', '--list', 'worktree-feat'), /worktree-feat/);
  assert.match(forced.stdout, /branch/i);
});

test('remove of a clean worktree works and warns about copied ignored files', (t) => {
  const { repo, root, target } = setup(t);
  assert.equal(run(repo, ['create', 'feat', '--root', root, '--no-install']).status, 0);
  const r = run(repo, ['remove', 'feat', '--root', root]);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(target));
  assert.match(r.stdout + r.stderr, /\.env/);
  assert.ok(!(r.stdout + r.stderr).includes('SECRET_VALUE'));
});

test('remove of an unknown worktree fails with one line', (t) => {
  const { repo, root } = setup(t);
  const r = run(repo, ['remove', 'ghost', '--root', root]);
  assert.equal(r.status, 1);
  assert.equal(r.stderr.trim().split(/\r?\n/).length, 1);
});

const lines = (s) => s.trim().split(/\r?\n/).filter(Boolean);
// A directory junction needs no privilege on Windows; a test that cannot make a link is skipped.
function link(t, to, at) {
  try {
    fs.symlinkSync(to, at, 'junction');
  } catch (e) {
    if (e.code !== 'EPERM') throw e;
    t.skip('cannot create links here');
    return false;
  }
  t.after(() => { try { fs.rmdirSync(at); } catch { /* already gone */ } });
  return true;
}

test('create never follows a link: content behind it is skipped with one warning', (t) => {
  const { repo, root, target } = setup(t);
  const outside = path.join(path.dirname(repo), 'outside');
  write(outside, 'secret.txt', 'OUTSIDE_SECRET');
  fs.appendFileSync(path.join(repo, '.gitignore'), 'linked\n');
  fs.appendFileSync(path.join(repo, '.worktreeinclude'), 'linked\nlinked/**\n');
  if (!link(t, outside, path.join(repo, 'linked'))) return;
  const r = run(repo, ['create', 'feat', '--root', root, '--no-install']);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(path.join(target, 'linked')), 'nothing copied from behind the link');
  assert.equal(fs.readFileSync(path.join(target, '.env'), 'utf8'), 'SECRET_VALUE', 'regular files still copied');
  assert.match(r.stderr, /skipped 1 .*link/i);
  assert.equal(lines(r.stderr).length, 1);
  assert.ok(!(r.stdout + r.stderr).includes('OUTSIDE_SECRET'));
});

test('copyIncluded refuses a destination that goes through a link', (t) => {
  const { repo } = setup(t);
  const base = path.dirname(repo);
  const target = path.join(base, 'wt');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(target);
  fs.mkdirSync(outside);
  if (!link(t, outside, path.join(target, 'conf'))) return;
  assert.throws(() => wt.copyIncluded(repo, target, ['conf/local.json']), /outside/);
  assert.ok(!fs.existsSync(path.join(outside, 'local.json')));
});

test('create keeps a file the base tracks instead of overwriting it', (t) => {
  const { repo, root, target } = setup(t);
  write(repo, '.env', 'OLD_VALUE');
  git(repo, 'add', '-f', '.env');
  git(repo, 'commit', '-q', '-m', 'track env');
  const old = git(repo, 'rev-parse', 'HEAD').trim();
  git(repo, 'rm', '-q', '--cached', '.env');
  git(repo, 'commit', '-q', '-m', 'untrack env');
  write(repo, '.env', 'SECRET_VALUE');
  const r = run(repo, ['create', 'feat', '--root', root, '--base', old, '--no-install']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(target, '.env'), 'utf8'), 'OLD_VALUE', 'the base version wins');
  assert.match(r.stdout, /kept 1 file\(s\) the base tracks/);
});

test('create turns a copy failure into one line that names the kept worktree', (t) => {
  const { repo, root, target } = setup(t);
  const conf = path.join(repo, 'conf');
  fs.renameSync(conf, `${conf}.bak`);
  write(repo, 'conf', 'a file');
  git(repo, 'add', 'conf');
  git(repo, 'commit', '-q', '-m', 'conf as a file');
  const old = git(repo, 'rev-parse', 'HEAD').trim();
  git(repo, 'rm', '-q', '--cached', 'conf');
  git(repo, 'commit', '-q', '-m', 'drop conf');
  fs.rmSync(conf);
  fs.renameSync(`${conf}.bak`, conf);
  const r = run(repo, ['create', 'feat', '--root', root, '--base', old, '--no-install']);
  assert.equal(r.status, 1);
  assert.equal(lines(r.stderr).length, 1, r.stderr);
  assert.match(r.stderr, /worktree kept at/);
  assert.ok(fs.existsSync(target));
});

test('the package manager runs with the current-folder lookup disabled', () => {
  const o = wt.pmOptions('some-dir', 'ignore');
  assert.equal(o.env.NoDefaultCurrentDirectoryInExePath, '1');
  assert.equal(o.cwd, 'some-dir');
  assert.equal(o.env.PATH ?? o.env.Path, process.env.PATH ?? process.env.Path);
});

test('create refuses a target that resolves outside the root', (t) => {
  const { repo, root } = setup(t);
  const elsewhere = path.join(path.dirname(repo), 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.mkdirSync(root);
  if (!link(t, elsewhere, path.join(root, 'proj'))) return;
  const r = run(repo, ['create', 'feat', '--root', root, '--no-install']);
  assert.equal(r.status, 1);
  assert.equal(lines(r.stderr).length, 1, r.stderr);
  assert.match(r.stderr, /outside the root/);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  assert.equal(git(repo, 'branch', '--list', 'worktree-feat').trim(), '');
});

test('remove refuses a target that resolves outside the root', (t) => {
  const { repo, root } = setup(t);
  const elsewhere = path.join(path.dirname(repo), 'elsewhere');
  assert.equal(run(repo, ['create', 'feat', '--root', elsewhere, '--no-install']).status, 0);
  fs.mkdirSync(root);
  if (!link(t, path.join(elsewhere, 'proj'), path.join(root, 'proj'))) return;
  const r = run(repo, ['remove', 'feat', '--root', root, '--force']);
  assert.equal(r.status, 1);
  assert.equal(lines(r.stderr).length, 1, r.stderr);
  assert.match(r.stderr, /outside the root/);
  assert.ok(fs.existsSync(path.join(elsewhere, 'proj', 'feat')));
});

test('a value that starts with a dash is a usage error', (t) => {
  const { repo, root } = setup(t);
  assert.equal(run(repo, ['create', 'feat', '--root', root, '--base', '-x']).status, 2, 'base');
  assert.equal(run(repo, ['create', 'feat', '--root', root, '--branch', '-x']).status, 2, 'branch');
  assert.equal(run(repo, ['create', 'feat', '--root', '-x']).status, 2, 'root');
  assert.equal(run(repo, ['remove', 'feat', '--root', '-x']).status, 2, 'remove root');
  assert.ok(!fs.existsSync(root));
});

test('a name that ends in a dot is a usage error', (t) => {
  const { repo, root } = setup(t);
  assert.equal(run(repo, ['create', 'feat.', '--root', root]).status, 2);
  assert.equal(git(repo, 'branch', '--list', 'worktree-feat.').trim(), '');
});

test('remove warns only after it succeeded, from the worktree own ignored files', (t) => {
  const { repo, root, target } = setup(t);
  assert.equal(run(repo, ['create', 'feat', '--root', root, '--no-install']).status, 0);
  fs.rmSync(path.join(repo, '.env'));
  const r = run(repo, ['remove', 'feat', '--root', root]);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(target));
  assert.match(r.stdout + r.stderr, /\.env/, 'warned although the source no longer has the file');
});

test('remove of a locked worktree fails with one line and no warning', (t) => {
  const { repo, root, target } = setup(t);
  assert.equal(run(repo, ['create', 'feat', '--root', root, '--no-install']).status, 0);
  git(repo, 'worktree', 'lock', target);
  const r = run(repo, ['remove', 'feat', '--root', root]);
  assert.equal(r.status, 1);
  assert.equal(lines(r.stderr).length, 1, r.stderr);
  assert.ok(fs.existsSync(target));
});

test('remove refuses staged and untracked changes', (t) => {
  const { repo, root, target } = setup(t);
  assert.equal(run(repo, ['create', 'feat', '--root', root, '--no-install']).status, 0);
  write(target, 'new.txt', 'x');
  assert.equal(run(repo, ['remove', 'feat', '--root', root]).status, 1, 'untracked');
  fs.rmSync(path.join(target, 'new.txt'));
  write(target, 'tracked.txt', 'staged');
  git(target, 'add', 'tracked.txt');
  assert.equal(run(repo, ['remove', 'feat', '--root', root]).status, 1, 'staged');
  assert.ok(fs.existsSync(target));
});

test('create run from inside a linked worktree names the folder after the main repo', (t) => {
  const { repo, root, target } = setup(t);
  assert.equal(run(repo, ['create', 'feat', '--root', root, '--no-install']).status, 0);
  const r = run(target, ['create', 'second', '--root', root, '--no-install']);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(root, 'proj', 'second')));
});

test('create names the kept worktree when the package manager is not on PATH', (t) => {
  const { repo, root, target } = setup(t);
  write(repo, 'package-lock.json', '{}');
  git(repo, 'add', 'package-lock.json');
  git(repo, 'commit', '-q', '-m', 'lock');
  const gitPath = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['git'], { encoding: 'utf8' }).stdout;
  const bare = Object.fromEntries(Object.entries(env).filter(([k]) => k.toLowerCase() !== 'path'));
  const r = spawnSync(process.execPath, [script, 'create', 'feat', '--root', root], { cwd: repo, encoding: 'utf8', env: { ...bare, PATH: path.dirname(lines(gitPath)[0]) } });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(lines(r.stderr).length, 1, r.stderr);
  assert.match(r.stderr, /not on PATH; worktree kept at/);
  assert.ok(fs.existsSync(target));
});
