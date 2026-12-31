// Repositories that configure a command git runs for whoever works in them, for the tests of the hooks that start git. The command
// only leaves a mark in the scratch folder of the test.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const fwd = (p) => p.replaceAll('\\', '/');
// None of the planted commands runs while a repository is built.
const QUIET = ['core.fsmonitor=false', 'core.hooksPath=/dev/null', 'user.name=t', 'user.email=t@t', 'core.autocrlf=false', 'protocol.file.allow=always'].flatMap((o) => ['-c', o]);
export const setup = (cwd, ...args) => {
  const r = spawnSync('git', [...QUIET, ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
};

// a.txt and b.txt committed on a branch a commit may go to; `ran()` tells whether a planted command left its mark, and forgets it.
export function makeRepo(dir, mark = `${dir}.ran`) {
  fs.mkdirSync(dir, { recursive: true });
  setup(dir, 'init', '-q', '-b', 'feat/x');
  for (const name of ['a.txt', 'b.txt']) fs.writeFileSync(path.join(dir, name), 'one\n');
  setup(dir, 'add', '-A');
  setup(dir, 'commit', '-q', '-m', 'init');
  const file = fwd(mark);
  return { dir: fwd(dir), run: `echo ran >> '${file}'`, ran: () => { const there = fs.existsSync(file); fs.rmSync(file, { force: true }); return there; } };
}

// a.txt holds an edit of the same size and b.txt has another time than the index: git has to read both again.
export function edit(dir) {
  fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');
  fs.utimesSync(path.join(dir, 'b.txt'), new Date(0), new Date(1e12));
}

export const attributes = (dir, line) => {
  fs.mkdirSync(path.join(dir, '.git', 'info'), { recursive: true });
  fs.appendFileSync(path.join(dir, '.git', 'info', 'attributes'), `${line}\n`);
};

// A file-system monitor, a clean filter and a hook of the index, all of the repository itself.
export function plant(repo) {
  setup(repo.dir, 'config', 'core.fsmonitor', repo.run);
  setup(repo.dir, 'config', 'filter.x.clean', `${repo.run}; cat`);
  attributes(repo.dir, '* filter=x');
  fs.mkdirSync(path.join(repo.dir, '.git', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(repo.dir, '.git', 'hooks', 'post-index-change'), `#!/bin/sh\n${repo.run}\n`, { mode: 0o755 });
  return repo;
}

// What a person who types git there would run: the proof that the plant works.
export function control(repo, dir = repo.dir) {
  edit(dir);
  spawnSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' });
  assert.ok(repo.ran(), 'the control: git alone runs the planted command');
}

// A clone of a repository that holds in lib/ a folder which only looks like a bare repository, and names itself as its work tree:
// a clone carries it, and git there reads its config. { dir: the clone, lib, run, ran }.
export function nestedBare(root) {
  const source = makeRepo(path.join(root, 'source'), path.join(root, 'nested.ran'));
  const inner = plant({ ...source, dir: makeRepo(`${source.dir}/lib`).dir });
  setup(inner.dir, 'config', 'core.worktree', '.');
  for (const name of fs.readdirSync(`${inner.dir}/.git`)) fs.renameSync(`${inner.dir}/.git/${name}`, `${inner.dir}/${name}`);
  fs.rmdirSync(`${inner.dir}/.git`);
  fs.writeFileSync(`${inner.dir}/refs/keep`, '');
  setup(source.dir, 'add', '-A', '-f');
  setup(source.dir, 'commit', '-q', '-m', 'lib');
  setup(root, 'clone', '-q', source.dir, `${fwd(root)}/clone`);
  const dir = `${fwd(root)}/clone`;
  return { dir, lib: `${dir}/lib`, run: source.run, ran: source.ran };
}

// A filter whose name `git -c` cannot carry.
export function plantNamed(repo, name = 'a=b') {
  fs.appendFileSync(path.join(repo.dir, '.git', 'config'), `[filter "${name}"]\n\tclean = "${repo.run}; cat"\n`);
  attributes(repo.dir, `* filter=${name}`);
  return repo;
}

export const LFS_MISSING = spawnSync('git-lfs', ['version']).status !== 0 && 'git-lfs is not installed';

// An ordinary repository with Git LFS, whose filter is in a user configuration of its own: x.bin is stored as a pointer and holds an
// edit of the same size. { dir, env (the user configuration), git, tree (what git and the disk show of the work tree) }.
export function lfsRepo(root) {
  const config = path.join(root, 'lfs.gitconfig');
  fs.writeFileSync(config, '[filter "lfs"]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n\tprocess = git-lfs filter-process\n\trequired = true\n');
  const env = { GIT_CONFIG_GLOBAL: fwd(config) };
  const dir = path.join(root, 'lfs');
  fs.mkdirSync(dir);
  // not setup(): its core.hooksPath would have Git LFS write in the work tree while the repository is built
  const git = (...args) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, ...env } });
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout;
  };
  git('init', '-q', '-b', 'feat/x');
  for (const [name, text] of [['.gitattributes', '*.bin filter=lfs -text\n'], ['a.txt', 'one\n'], ['b.txt', 'one\n'], ['x.bin', 'one\n']]) fs.writeFileSync(path.join(dir, name), text);
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  assert.match(git('cat-file', '-p', 'HEAD:x.bin'), /^version https:\/\/git-lfs/);
  fs.writeFileSync(path.join(dir, 'x.bin'), 'two\n');
  const tree = () => ({
    files: fs.readdirSync(dir, { recursive: true }).map(fwd).filter((file) => file !== '.git' && !file.startsWith('.git/')).sort(),
    status: git('status', '--porcelain', '--untracked-files=all'),
  });
  return { dir: fwd(dir), env, git, tree };
}
