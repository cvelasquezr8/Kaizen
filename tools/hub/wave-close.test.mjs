// Tests of the wave close. Every repository is a throwaway one under the temp folder, with its own empty git configuration and
// its own hub folder; the process queries are fakes. Nothing here reads or writes a real repository, hub folder or process.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from './wave-close.mjs';

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-wave-test-')));
fs.writeFileSync(path.join(root, 'gitconfig'), '');
process.env.GIT_CONFIG_GLOBAL = path.join(root, 'gitconfig');
process.env.GIT_CONFIG_NOSYSTEM = '1';
after(() => fs.rmSync(root, { recursive: true, force: true }));

const SHELL = 4242;
const DAY = 86_400_000;
const slash = (p) => p.replace(/\\/g, '/');
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const write = (dir, file, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
};
const commit = (dir, file, text) => {
  write(dir, file, text);
  git(dir, 'add', '--', file);
  git(dir, 'commit', '-q', '-m', `chore: ${file}`);
};

function makeRepo(prefix = 'r-') {
  const base = fs.mkdtempSync(path.join(root, prefix));
  const repo = path.join(base, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@example.invalid'], ['core.fsmonitor', 'false'], ['commit.gpgsign', 'false']]) git(repo, 'config', key, value);
  write(repo, '.gitignore', '*.local\n');
  git(repo, 'add', '.gitignore');
  commit(repo, 'base.txt', 'base\n');
  return { base, repo, hub: path.join(base, 'hub') };
}

/** A branch with one commit of its own, made from main; main stays checked out. */
function branch(fx, name, file = `${name.replace(/\//g, '-')}.txt`, text = `${name}\n`) {
  git(fx.repo, 'switch', '-q', '-c', name, 'main');
  commit(fx.repo, file, text);
  git(fx.repo, 'switch', '-q', 'main');
}
const squashLand = (fx, name) => {
  git(fx.repo, 'merge', '-q', '--squash', name);
  git(fx.repo, 'commit', '-q', '-m', `feat: land ${name}`);
};
const landed = (fx, name) => { branch(fx, name); squashLand(fx, name); };
const addWorktree = (fx, ...args) => {
  const ref = args.at(-1);
  const dir = path.join(fx.base, `wt-${ref.replace(/[^A-Za-z0-9]/g, '-')}`);
  git(fx.repo, 'worktree', 'add', '-q', ...args.slice(0, -1), dir, ref);
  return dir;
};
const branches = (fx) => git(fx.repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').sort();
const tipOf = (fx, name) => git(fx.repo, 'rev-parse', `refs/heads/${name}`);

const fakes = (fx, extra = {}) => ({
  hubDir: fx.hub,
  cwd: fx.base,
  processInfo: async (pid) => {
    if (pid === process.pid) return { name: 'node.exe', start: '1' };
    return pid === SHELL ? { name: 'powershell.exe', start: '10' } : null;
  },
  children: async () => [],
  ...extra,
});
const tool = (fx, args = [], extra = {}) => run(['--repo', fx.repo, ...args], fakes(fx, extra));
const apply = (fx, args = [], extra = {}) => tool(fx, ['--apply', ...args], extra);
const wtLine = (res, dir) => res.lines.find((l) => l.startsWith(`worktree ${slash(dir)} `)) ?? `no line for worktree ${dir}`;
const brLine = (res, name) => res.lines.find((l) => l.startsWith(`branch ${name} `)) ?? `no line for branch ${name}`;
const reasons = (line) => line.split(' keep: ')[1]?.split('; ') ?? [];

function paneRecord(fx, task, cwd, over = {}) {
  write(fx.hub, `${task}.json`, JSON.stringify({
    state: 'ready', task, item: fx.base, cwd, col: 'L', row: 0, nonce: 'n', opened: '2026-01-01T00:00:00Z',
    launcherPid: 1, launcherStart: '1', shellPid: SHELL, shellStart: '10', claudePid: 4243, claudeStart: '11', ...over,
  }));
}

/** The restore command for a POSIX shell that follows a removal line. */
const restoreOf = (res, line) => res.lines.slice(res.lines.indexOf(line) + 1).find((l) => l.startsWith('restore (POSIX): '));
/** The words of a POSIX restore command, without the leading `git`. */
const restoreArgs = (line) => [...line.split('restore (POSIX): git ')[1].matchAll(/'((?:[^']|'\\'')*)'|(\S+)/g)].map((m) => m[2] ?? m[1].replace(/'\\''/g, "'"));

// ---- listing --------------------------------------------------------------------------------------------------------------

test('a run without --apply prints one line per worktree and per local branch and changes nothing', async () => {
  const fx = makeRepo();
  landed(fx, 'done');
  branch(fx, 'open');
  const done = addWorktree(fx, 'done');
  write(done, 'new.txt', 'x');
  const before = () => [git(fx.repo, 'worktree', 'list'), git(fx.repo, 'for-each-ref'), git(fx.repo, 'count-objects')];
  const state = before();

  const res = await tool(fx, [], { now: () => Date.now() + 3 * DAY });

  assert.equal(res.code, 0, res.lines.join('\n'));
  assert.equal(wtLine(res, done), `worktree ${slash(done)} branch=done landed=yes days=3 uncommitted=1 keep: uncommitted files: 1`);
  assert.equal(brLine(res, 'done'), 'branch done landed=yes days=3 uncommitted=1 keep: worktree kept');
  assert.equal(brLine(res, 'open'), 'branch open landed=no days=3 uncommitted=0 keep: not landed');
  assert.equal(brLine(res, 'main'), 'branch main landed=yes days=3 uncommitted=0 keep: target branch; current branch; worktree kept');
  assert.deepEqual(reasons(wtLine(res, fx.repo)).slice(0, 1), ['main checkout']);
  assert.equal(res.lines.length, 5, res.lines.join('\n'));
  assert.deepEqual(before(), state);
  assert.equal(fs.existsSync(fx.hub), false, 'a dry run takes no lock and writes no hub folder');
});

test('landed means ancestor, or every changed path as the target holds it; unrelated histories are not landed', async () => {
  const fx = makeRepo();
  git(fx.repo, 'branch', 'ancestor');
  branch(fx, 'conflict', 'base.txt', 'theirs\n');
  landed(fx, 'squashed');
  commit(fx.repo, 'base.txt', 'ours\n');
  branch(fx, 'open');
  git(fx.repo, 'switch', '-q', '--orphan', 'unrelated');
  commit(fx.repo, 'other.txt', 'other\n');
  git(fx.repo, 'switch', '-q', 'main');

  const res = await tool(fx);

  for (const name of ['ancestor', 'squashed']) assert.match(brLine(res, name), / landed=yes /);
  for (const name of ['ancestor', 'squashed']) assert.deepEqual(reasons(brLine(res, name)), []);
  assert.deepEqual(reasons(brLine(res, 'open')), ['not landed']);
  assert.deepEqual(reasons(brLine(res, 'conflict')), ['not landed']);
  assert.match(brLine(res, 'unrelated'), / landed=no .* keep: not landed: .*unrelated histories/);
});

// ---- removal --------------------------------------------------------------------------------------------------------------

test('--apply removes a landed clean worktree with its branch, and landed branches that have no worktree', async () => {
  const fx = makeRepo();
  git(fx.repo, 'branch', 'ancestor');
  landed(fx, 'squashed');
  landed(fx, 'alone');
  branch(fx, 'open');
  const squashed = addWorktree(fx, 'squashed');
  const open = addWorktree(fx, 'open');

  const res = await apply(fx);

  assert.equal(res.code, 0, res.lines.join('\n'));
  assert.equal(fs.existsSync(squashed), false);
  assert.equal(fs.existsSync(open), true);
  assert.deepEqual(branches(fx), ['main', 'open']);
});

test('a changed, untracked, ignored or status-hidden file keeps the worktree and its branch', async () => {
  const fx = makeRepo();
  const dirs = {};
  for (const name of ['changed', 'untracked', 'ignored', 'hidden']) {
    landed(fx, name);
    dirs[name] = addWorktree(fx, name);
  }
  write(dirs.changed, 'base.txt', 'edited\n');
  git(fx.repo, 'config', 'status.showUntrackedFiles', 'no');
  write(dirs.untracked, 'sub/a.txt', 'a');
  write(dirs.untracked, 'sub/b.txt', 'b');
  write(dirs.ignored, 'secret.local', 's');
  git(dirs.hidden, 'update-index', '--assume-unchanged', 'base.txt');
  write(dirs.hidden, 'base.txt', 'edited\n');

  const res = await apply(fx);

  assert.equal(res.code, 0, res.lines.join('\n'));
  assert.deepEqual(reasons(wtLine(res, dirs.changed)), ['uncommitted files: 1']);
  assert.deepEqual(reasons(wtLine(res, dirs.untracked)), ['uncommitted files: 2']);
  assert.deepEqual(reasons(wtLine(res, dirs.ignored)), ['ignored files: 1']);
  assert.match(wtLine(res, dirs.ignored), / uncommitted=0 /);
  assert.deepEqual(reasons(wtLine(res, dirs.hidden)), ['uncommitted files: 1']);
  for (const name of Object.keys(dirs)) {
    assert.equal(fs.existsSync(dirs[name]), true, name);
    assert.deepEqual(reasons(brLine(res, name)), ['worktree kept'], name);
  }
  assert.equal(branches(fx).length, 5);
});

test('the running folder and the repository folder keep their worktree', async () => {
  const fx = makeRepo();
  landed(fx, 'here');
  landed(fx, 'named');
  const here = addWorktree(fx, 'here');
  const named = addWorktree(fx, 'named');
  fs.mkdirSync(path.join(here, 'deep'));
  fs.mkdirSync(path.join(named, 'sub'));

  const res = await run(['--repo', path.join(named, 'sub'), '--apply'], fakes(fx, { cwd: path.join(here, 'deep') }));

  assert.equal(res.code, 0, res.lines.join('\n'));
  assert.deepEqual(reasons(wtLine(res, here)), ['running folder']);
  assert.deepEqual(reasons(wtLine(res, named)), ['repository folder', 'current branch']);
  assert.deepEqual(branches(fx), ['here', 'main', 'named']);
  assert.equal(fs.existsSync(here) && fs.existsSync(named), true);
});

test('a pane record that is not dead keeps the worktree its folder is in; a dead one and one at the root keep nothing', async () => {
  const fx = makeRepo();
  const dirs = {};
  for (const name of ['live', 'failed', 'dead', 'free']) {
    landed(fx, name);
    dirs[name] = path.join(fx.repo, '.wt', name);
    git(fx.repo, 'worktree', 'add', '-q', dirs[name], name);
  }
  write(fx.repo, '.git/info/exclude', '.wt/\n');
  paneRecord(fx, 'live', path.join(dirs.live, 'sub').toUpperCase());
  paneRecord(fx, 'failed', dirs.failed, { state: 'failed', reason: 'no ready file' });
  paneRecord(fx, 'dead', dirs.dead, { shellPid: 999, claudePid: 998 });
  paneRecord(fx, 'rootpane', fx.repo);

  const res = await apply(fx);

  assert.equal(res.code, 0, res.lines.join('\n'));
  assert.deepEqual(reasons(wtLine(res, dirs.live)), ['live pane record live']);
  assert.deepEqual(reasons(wtLine(res, dirs.failed)), ['live pane record failed']);
  assert.deepEqual(branches(fx), ['failed', 'live', 'main']);
  assert.equal(fs.existsSync(dirs.dead) || fs.existsSync(dirs.free), false);
});

test('a broken pane record stops every worktree removal and names the file; lone branches are still deleted', async () => {
  const fx = makeRepo();
  landed(fx, 'tree');
  landed(fx, 'alone');
  const tree = addWorktree(fx, 'tree');
  write(fx.hub, 'bad.json', '{');

  const res = await apply(fx);

  assert.equal(res.code, 0, res.lines.join('\n'));
  assert.deepEqual(reasons(wtLine(res, tree)), [`broken pane record ${path.join(fx.hub, 'bad.json')}`]);
  assert.equal(fs.existsSync(tree), true);
  assert.deepEqual(branches(fx), ['main', 'tree']);
});

test('a hub path that is a file can hold no lock: nothing is removed, the reason is printed and the run exits 1', async () => {
  const fx = makeRepo();
  landed(fx, 'tree');
  landed(fx, 'alone');
  const tree = addWorktree(fx, 'tree');
  fs.writeFileSync(fx.hub, 'not a folder');

  const res = await apply(fx);

  assert.equal(res.code, 1, res.lines.join('\n'));
  assert.match(wtLine(res, tree), / keep: pane records unreadable /);
  assert.match(res.lines.at(-1), /^ERROR no hub lock, nothing removed: /);
  assert.equal(res.lines.some((l) => /^(REMOVE|DELETE) /.test(l)), false);
  assert.equal(fs.existsSync(tree), true);
  assert.deepEqual(branches(fx), ['alone', 'main', 'tree']);
});

test('a detached worktree goes when its HEAD landed, with the command that restores it; an unlanded one stays', async () => {
  const fx = makeRepo();
  landed(fx, 'done');
  branch(fx, 'open');
  const done = addWorktree(fx, '--detach', 'done');
  const open = addWorktree(fx, '--detach', 'open');
  const head = git(done, 'rev-parse', 'HEAD');

  const res = await apply(fx);

  assert.equal(res.code, 0, res.lines.join('\n'));
  assert.match(wtLine(res, done), / branch=\(detached\) landed=yes /);
  assert.deepEqual(reasons(wtLine(res, open)), ['not landed']);
  assert.equal(fs.existsSync(done), false);
  assert.equal(fs.existsSync(open), true);
  const line = res.lines.find((l) => l.startsWith('REMOVE worktree '));
  assert.equal(line.endsWith(` at ${head}`), true, line);
  git(fx.base, ...restoreArgs(restoreOf(res, line)));
  assert.equal(git(done, 'rev-parse', 'HEAD'), head);
});

test('a worktree on the target branch or on a backup branch is kept, and so are those branches and the current one', async () => {
  const fx = makeRepo();
  landed(fx, 'backup/old');
  landed(fx, 'backup/lone');
  landed(fx, 'current');
  git(fx.repo, 'switch', '-q', 'current');
  const target = addWorktree(fx, 'main');
  const backup = addWorktree(fx, 'backup/old');
  git(fx.repo, 'update-ref', 'refs/remotes/origin/current', 'main');

  const res = await apply(fx);

  assert.equal(res.code, 0, res.lines.join('\n'));
  assert.equal(reasons(wtLine(res, target)).includes('target branch'), true, wtLine(res, target));
  assert.equal(reasons(wtLine(res, backup)).includes('backup branch'), true, wtLine(res, backup));
  assert.equal(reasons(brLine(res, 'backup/lone')).includes('backup branch'), true);
  assert.equal(reasons(brLine(res, 'current')).includes('current branch'), true);
  assert.deepEqual(branches(fx), ['backup/lone', 'backup/old', 'current', 'main']);
  assert.equal(fs.existsSync(target) && fs.existsSync(backup), true);
  assert.equal(git(fx.repo, 'for-each-ref', '--format=%(refname)', 'refs/remotes'), 'refs/remotes/origin/current');
});

test('a worktree with no commit of its own is kept unless --include-empty is given', async () => {
  const fx = makeRepo();
  git(fx.repo, 'branch', 'fresh');
  const fresh = addWorktree(fx, 'fresh');

  const kept = await apply(fx);
  assert.deepEqual(reasons(wtLine(kept, fresh)), ['no commit of its own']);
  assert.equal(fs.existsSync(fresh), true);
  assert.deepEqual(branches(fx), ['fresh', 'main']);

  const res = await apply(fx, ['--include-empty']);
  assert.equal(res.code, 0, res.lines.join('\n'));
  assert.equal(fs.existsSync(fresh), false);
  assert.deepEqual(branches(fx), ['main']);
});

test('--keep, given more than once, keeps those worktrees and their branches', async () => {
  const fx = makeRepo();
  const dirs = ['one', 'two', 'three'].map((name) => { landed(fx, name); return addWorktree(fx, name); });

  const res = await apply(fx, ['--keep', dirs[0], '--keep', path.relative(fx.base, dirs[1])]);

  assert.equal(res.code, 0, res.lines.join('\n'));
  assert.deepEqual(reasons(wtLine(res, dirs[0])), ['kept by --keep']);
  assert.deepEqual(reasons(wtLine(res, dirs[1])), ['kept by --keep']);
  assert.deepEqual(branches(fx), ['main', 'one', 'two']);
  assert.equal(fs.existsSync(dirs[2]), false);
});

test('a --keep path that names no worktree stops the run before anything is removed', async () => {
  const fx = makeRepo();
  landed(fx, 'one');
  const one = addWorktree(fx, 'one');

  const res = await apply(fx, ['--keep', `${one}-typo`]);

  assert.equal(res.code, 1);
  assert.deepEqual(res.lines, [`ERROR --keep ${one}-typo names no worktree`]);
  assert.equal(fs.existsSync(one), true);
  assert.deepEqual(branches(fx), ['main', 'one']);
});

test('a locked worktree, a missing folder, a nested worktree and a rebase in progress are kept', async () => {
  const fx = makeRepo();
  for (const name of ['locked', 'gone', 'outer', 'inner', 'rebasing']) landed(fx, name);
  const locked = addWorktree(fx, 'locked');
  const gone = addWorktree(fx, 'gone');
  const outer = addWorktree(fx, 'outer');
  const rebasing = addWorktree(fx, 'rebasing');
  git(fx.repo, 'worktree', 'lock', locked);
  fs.rmSync(gone, { recursive: true, force: true });
  git(fx.repo, 'worktree', 'add', '-q', path.join(outer, 'nested'), 'inner');
  assert.throws(() => git(rebasing, 'rebase', '-q', '--force-rebase', '-x', 'false', 'HEAD~1'));

  const res = await apply(fx, [], {});

  assert.equal(res.code, 0, res.lines.join('\n'));
  assert.deepEqual(reasons(wtLine(res, locked)), ['locked']);
  assert.equal(reasons(wtLine(res, gone)).includes('folder missing'), true, wtLine(res, gone));
  assert.match(wtLine(res, gone), / uncommitted=\? /);
  assert.equal(reasons(wtLine(res, outer)).includes('contains another worktree'), true, wtLine(res, outer));
  assert.equal(reasons(wtLine(res, rebasing)).includes('operation in progress'), true, wtLine(res, rebasing));
  assert.deepEqual(reasons(brLine(res, 'rebasing')), ['worktree kept']);
  for (const name of ['locked', 'gone', 'outer', 'rebasing']) assert.equal(branches(fx).includes(name), true, name);
});

test('each removal is printed before it happens, under the hub lock, with one command that restores it', async () => {
  const fx = makeRepo();
  landed(fx, 'tree');
  landed(fx, 'alone');
  const tree = addWorktree(fx, 'tree');
  const tips = { tree: tipOf(fx, 'tree'), alone: tipOf(fx, 'alone') };
  const seen = [];
  const out = (line) => {
    if (line.startsWith('REMOVE ')) seen.push({ line, exists: fs.existsSync(tree), locked: fs.existsSync(path.join(fx.hub, '.lock')) });
    if (line.startsWith('DELETE ')) seen.push({ line, exists: branches(fx).includes(line.split(' ')[2]) });
  };

  const res = await apply(fx, [], { out });

  assert.equal(res.code, 0, res.lines.join('\n'));
  assert.deepEqual(seen.map((s) => [s.line.split(' ').slice(0, 2).join(' '), s.exists]), [['REMOVE worktree', true], ['DELETE branch', true], ['DELETE branch', true]]);
  assert.equal(seen[0].locked, true);
  assert.equal(fs.existsSync(path.join(fx.hub, '.lock')), false);
  assert.equal(seen[1].line, `DELETE branch tree at ${tips.tree}`);
  assert.equal(seen[2].line, `DELETE branch alone at ${tips.alone}`);
  git(fx.base, ...restoreArgs(restoreOf(res, seen[0].line)));
  git(fx.base, ...restoreArgs(restoreOf(res, seen[2].line)));
  assert.equal(git(tree, 'rev-parse', 'HEAD'), tips.tree);
  assert.equal(git(tree, 'symbolic-ref', '--short', 'HEAD'), 'tree');
  assert.equal(tipOf(fx, 'alone'), tips.alone);
});

test('a worktree removed while its branch stays prints a restore command that checks the branch out again', async () => {
  const fx = makeRepo();
  landed(fx, 'twice');
  const first = addWorktree(fx, 'twice');
  const second = path.join(fx.base, 'wt-second');
  git(fx.repo, 'worktree', 'add', '-q', '--force', second, 'twice');
  write(second, 'new.txt', 'x');

  const res = await apply(fx);

  assert.equal(res.code, 0, res.lines.join('\n'));
  assert.equal(fs.existsSync(first), false);
  assert.deepEqual(branches(fx), ['main', 'twice']);
  git(fx.base, ...restoreArgs(restoreOf(res, res.lines.find((l) => l.startsWith('REMOVE worktree ')))));
  assert.equal(git(first, 'symbolic-ref', '--short', 'HEAD'), 'twice');
});

test('a removal that fails is reported, the run goes on and exits 1', async () => {
  const fx = makeRepo();
  for (const name of ['a-dirty', 'b-ignored', 'c-moved', 'd-free']) landed(fx, name);
  const dirty = addWorktree(fx, 'a-dirty');
  const ignored = addWorktree(fx, 'b-ignored');
  // Each change lands between the listing and the removal.
  const out = (line) => {
    if (line.startsWith(`REMOVE worktree ${slash(dirty)} `)) write(dirty, 'late.txt', 'x');
    if (line.startsWith(`REMOVE worktree ${slash(ignored)} `)) write(ignored, 'late.local', 'x');
    if (line.startsWith('DELETE branch c-moved ')) git(fx.repo, 'update-ref', 'refs/heads/c-moved', 'main');
  };

  const res = await apply(fx, [], { out });

  assert.equal(res.code, 1, res.lines.join('\n'));
  assert.equal(res.lines.filter((l) => l.startsWith('FAILED ')).length, 3, res.lines.join('\n'));
  assert.equal(res.lines.some((l) => l.startsWith(`FAILED worktree ${slash(dirty)}: `)), true);
  assert.equal(res.lines.some((l) => l.startsWith(`FAILED worktree ${slash(ignored)}: `)), true);
  assert.equal(res.lines.some((l) => l.startsWith('FAILED branch c-moved: ')), true);
  assert.equal(fs.existsSync(path.join(dirty, 'late.txt')) && fs.existsSync(path.join(ignored, 'late.local')), true);
  assert.deepEqual(branches(fx), ['a-dirty', 'b-ignored', 'c-moved', 'main']);
});

// ---- command line ---------------------------------------------------------------------------------------------------------

test('a missing or unknown argument, a folder with no repository and a target that is no local branch are errors', async () => {
  const fx = makeRepo();
  landed(fx, 'done');
  git(fx.repo, 'update-ref', 'refs/remotes/origin/main', 'main');
  for (const argv of [[], ['--repo'], ['--repo', fx.repo, '--force'], ['--repo', fx.repo, '--target']]) {
    const res = await run(argv, fakes(fx));
    assert.equal(res.code, 1, argv.join(' '));
    assert.match(res.lines[0], /^ERROR usage: /);
    assert.match(res.lines[1], /^usage: wave-close\.mjs --repo <dir> /);
  }
  const none = await run(['--repo', fx.base], fakes(fx));
  assert.equal(none.code, 1);
  assert.match(none.lines[0], /^ERROR /);
  const remote = await apply(fx, ['--target', 'origin/main']);
  assert.equal(remote.code, 2);
  assert.deepEqual(remote.lines, ['ERROR --target origin/main is not a local branch']);
  assert.deepEqual(branches(fx), ['done', 'main']);
});

test('--target names the branch that work must have landed in', async () => {
  const fx = makeRepo();
  git(fx.repo, 'branch', 'release');
  landed(fx, 'onmain');
  git(fx.repo, 'switch', '-q', 'release');

  const res = await tool(fx, ['--target', 'release']);

  assert.deepEqual(reasons(brLine(res, 'onmain')), ['not landed']);
  assert.deepEqual(reasons(brLine(res, 'release')), ['target branch', 'current branch', 'worktree kept']);
});

test('the script prints the listing and exits 0', () => {
  const fx = makeRepo();
  landed(fx, 'done');
  const script = fileURLToPath(new URL('./wave-close.mjs', import.meta.url));

  const res = spawnSync(process.execPath, [script, '--repo', fx.repo], { cwd: fx.base, encoding: 'utf8', env: { ...process.env, HOME: fx.base, USERPROFILE: fx.base } });

  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /^branch done landed=yes days=0 uncommitted=0$/m);
});

// ---- the target -----------------------------------------------------------------------------------------------------------

test('--apply never deletes the branch the target resolves to, however the target is spelled', async () => {
  for (const target of ['main~0', 'main^0', 'main@{0}', 'MAIN', 'alias']) {
    const fx = makeRepo();
    landed(fx, 'done');
    git(fx.repo, 'symbolic-ref', 'refs/heads/alias', 'refs/heads/main');
    git(fx.repo, 'switch', '-q', '-c', 'work');
    commit(fx.repo, 'work.txt', 'work\n');
    const tip = tipOf(fx, 'main');

    const res = await apply(fx, ['--target', target]);

    assert.equal(branches(fx).includes('main'), true, `--target ${target}\n${res.lines.join('\n')}`);
    assert.equal(tipOf(fx, 'main'), tip);
  }
});

test('a --target that is not the name of a local branch is refused with exit 2 before anything is listed or removed', async () => {
  const fx = makeRepo();
  landed(fx, 'done');
  git(fx.repo, 'symbolic-ref', 'refs/heads/alias', 'refs/heads/main');
  git(fx.repo, 'tag', 'v1', 'main');
  git(fx.repo, 'update-ref', 'refs/remotes/origin/main', 'main');
  git(fx.repo, 'switch', '-q', '-c', 'work');

  for (const target of ['main~0', 'main^0', 'main^{}', 'main@{0}', 'alias', 'v1', 'origin/main', 'refs/heads/main', 'heads/main', 'nope']) {
    const res = await apply(fx, ['--target', target]);
    assert.equal(res.code, 2, `--target ${target}\n${res.lines.join('\n')}`);
    assert.deepEqual(res.lines, [`ERROR --target ${target} is not a local branch`]);
  }
  assert.deepEqual(branches(fx), ['alias', 'done', 'main', 'work']);
});

test('the default target protects a branch named Main', { skip: process.platform !== 'win32' }, async () => {
  const fx = makeRepo();
  git(fx.repo, 'branch', '-M', 'main', 'Main');
  git(fx.repo, 'switch', '-q', '-c', 'work');

  const res = await apply(fx);

  assert.equal(res.code, 0, res.lines.join('\n'));
  assert.deepEqual(reasons(brLine(res, 'Main')), ['target branch']);
  assert.deepEqual(branches(fx), ['Main', 'work']);
});

test('the target is read again before each removal: a target that moved keeps the worktree and the branches', async () => {
  const fx = makeRepo();
  landed(fx, 'one');
  landed(fx, 'two');
  const one = addWorktree(fx, 'one');
  const out = (line) => { if (line.startsWith('REMOVE worktree ')) git(fx.repo, 'reset', '-q', '--hard', 'main~2'); };

  const res = await apply(fx, [], { out });

  assert.equal(res.code, 1, res.lines.join('\n'));
  assert.equal(res.lines.includes(`FAILED worktree ${slash(one)}: target moved`), true, res.lines.join('\n'));
  assert.equal(res.lines.includes('FAILED branch two: target moved'), true, res.lines.join('\n'));
  assert.equal(fs.existsSync(one), true);
  assert.deepEqual(branches(fx), ['main', 'one', 'two']);
});

test('a target that moves after a worktree went keeps its branch and prints the command that restores the worktree', async () => {
  const fx = makeRepo();
  landed(fx, 'one');
  const one = addWorktree(fx, 'one');
  const out = (line) => { if (line.startsWith('DELETE branch ')) git(fx.repo, 'reset', '-q', '--hard', 'main~1'); };

  const res = await apply(fx, [], { out });

  assert.equal(res.code, 1, res.lines.join('\n'));
  assert.deepEqual(branches(fx), ['main', 'one']);
  assert.equal(fs.existsSync(one), false);
  git(fx.base, ...restoreArgs(restoreOf(res, 'FAILED branch one: target moved')));
  assert.equal(git(one, 'symbolic-ref', '--short', 'HEAD'), 'one');
});

test('the target is read under the hub lock, after the wait for it', async () => {
  const fx = makeRepo();
  landed(fx, 'one');
  write(fx.hub, '.lock', JSON.stringify({ pid: SHELL, start: '10' }));
  const sleep = async () => {
    git(fx.repo, 'reset', '-q', '--hard', 'main~1');
    fs.rmSync(path.join(fx.hub, '.lock'));
  };

  const res = await apply(fx, [], { sleep });

  assert.equal(res.code, 0, res.lines.join('\n'));
  assert.deepEqual(reasons(brLine(res, 'one')), ['not landed']);
  assert.deepEqual(branches(fx), ['main', 'one']);
});

// ---- branch names ---------------------------------------------------------------------------------------------------------

test('a branch checked out under another letter case is kept with its worktree', { skip: process.platform !== 'win32' }, async () => {
  const fx = makeRepo();
  landed(fx, 'feat/x');
  landed(fx, 'feat/y');
  git(fx.repo, 'switch', '-q', 'Feat/X');
  const kept = addWorktree(fx, 'Feat/Y');

  const res = await apply(fx, ['--keep', kept]);

  assert.deepEqual(branches(fx), ['feat/x', 'feat/y', 'main'], res.lines.join('\n'));
});

test('the backup/ prefix is protected in any letter case', async () => {
  const fx = makeRepo();
  landed(fx, 'Backup/y');
  landed(fx, 'BACKUP2');
  landed(fx, 'bAcKuP/z');

  const res = await apply(fx);

  assert.equal(res.code, 0, res.lines.join('\n'));
  const kept = branches(fx).filter((name) => /^backup\//i.test(name));
  assert.equal(kept.length, 2, res.lines.join('\n'));
  for (const name of kept) assert.deepEqual(reasons(brLine(res, name)), ['backup branch']);
  assert.equal(branches(fx).includes('BACKUP2'), false);
});

// ---- what counts as landed ------------------------------------------------------------------------------------------------

test('a branch is landed only when the target holds what the branch holds for every path it changed', async () => {
  const fx = makeRepo();
  commit(fx.repo, '.gitattributes', 'CHANGELOG.md merge=union\nbase.txt merge=ours\n');
  git(fx.repo, 'config', 'merge.ours.driver', 'true');
  commit(fx.repo, 'CHANGELOG.md', 'a\nwrong\nb\n');
  commit(fx.repo, 'old.txt', 'old\n');
  branch(fx, 'union', 'CHANGELOG.md', 'a\nb\n');
  branch(fx, 'ours', 'base.txt', 'theirs\n');
  branch(fx, 'replaced');
  git(fx.repo, 'switch', '-q', '-c', 'mode', 'main');
  git(fx.repo, 'update-index', '--chmod=+x', 'old.txt');
  git(fx.repo, 'commit', '-q', '-m', 'chore: mode');
  git(fx.repo, 'switch', '-q', '-c', 'removes', 'main');
  git(fx.repo, 'rm', '-q', 'old.txt');
  git(fx.repo, 'commit', '-q', '-m', 'chore: remove');
  git(fx.repo, 'switch', '-q', 'main');
  commit(fx.repo, 'CHANGELOG.md', 'a\nwrong\nadded\nb\n');
  commit(fx.repo, 'base.txt', 'ours\n');
  const stand = git(fx.repo, 'commit-tree', 'main^{tree}', '-p', 'replaced~1', '-m', 'chore: stand-in');
  git(fx.repo, 'replace', tipOf(fx, 'replaced'), stand);

  const before = await tool(fx);
  for (const name of ['union', 'ours', 'replaced', 'mode', 'removes']) assert.deepEqual(reasons(brLine(before, name)), ['not landed'], name);

  squashLand(fx, 'removes');
  const after = await tool(fx);
  assert.deepEqual(reasons(brLine(after, 'removes')), []);
  assert.match(brLine(after, 'removes'), / landed=yes /);
});

test('a branch whose changes undo themselves has no commit of its own: kept unless --include-empty', async () => {
  const fx = makeRepo();
  for (const name of ['undone', 'undone-tree']) {
    branch(fx, name, `${name}.txt`);
    git(fx.repo, 'switch', '-q', name);
    git(fx.repo, 'rm', '-q', `${name}.txt`);
    git(fx.repo, 'commit', '-q', '-m', 'chore: undo');
    git(fx.repo, 'switch', '-q', 'main');
  }
  const tree = addWorktree(fx, 'undone-tree');

  const kept = await apply(fx);

  assert.equal(kept.code, 0, kept.lines.join('\n'));
  assert.deepEqual(reasons(brLine(kept, 'undone')), ['no commit of its own']);
  assert.deepEqual(reasons(wtLine(kept, tree)), ['no commit of its own']);
  assert.deepEqual(branches(fx), ['main', 'undone', 'undone-tree']);

  const res = await apply(fx, ['--include-empty']);
  assert.equal(res.code, 0, res.lines.join('\n'));
  assert.equal(fs.existsSync(tree), false);
  assert.deepEqual(branches(fx), ['main']);
});

test('a detached worktree at an ancestor of the target is kept unless --include-empty', async () => {
  const fx = makeRepo();
  const tree = addWorktree(fx, '--detach', 'main');

  const kept = await apply(fx);
  assert.deepEqual(reasons(wtLine(kept, tree)), ['no commit of its own']);
  assert.equal(fs.existsSync(tree), true);

  const res = await apply(fx, ['--include-empty']);
  assert.equal(res.code, 0, res.lines.join('\n'));
  assert.equal(fs.existsSync(tree), false);
});

// ---- branches git holds ---------------------------------------------------------------------------------------------------

test('a branch carried by a stopped rebase with update-refs is kept', async () => {
  const fx = makeRepo();
  branch(fx, 'low');
  git(fx.repo, 'switch', '-q', '-c', 'top', 'low');
  commit(fx.repo, 'top.txt', 'top\n');
  git(fx.repo, 'switch', '-q', 'main');
  squashLand(fx, 'top');
  const tree = addWorktree(fx, 'top');
  assert.throws(() => git(tree, 'rebase', '-q', '--force-rebase', '--update-refs', '-x', 'false', 'HEAD~2'));

  const res = await apply(fx);

  assert.equal(res.code, 0, res.lines.join('\n'));
  assert.deepEqual(reasons(brLine(res, 'low')), ['worktree kept']);
  assert.deepEqual(branches(fx), ['low', 'main', 'top']);
});

test('a branch held by a rebase or a bisect is kept when the worktree folder is gone', async () => {
  const fx = makeRepo();
  landed(fx, 'rebased');
  branch(fx, 'bisected');
  git(fx.repo, 'switch', '-q', 'bisected');
  commit(fx.repo, 'second.txt', '2\n');
  commit(fx.repo, 'third.txt', '3\n');
  git(fx.repo, 'switch', '-q', 'main');
  squashLand(fx, 'bisected');
  const rebased = addWorktree(fx, 'rebased');
  const bisected = addWorktree(fx, 'bisected');
  assert.throws(() => git(rebased, 'rebase', '-q', '--force-rebase', '-x', 'false', 'HEAD~1'));
  git(bisected, 'bisect', 'start', 'HEAD', 'HEAD~3');
  assert.equal(spawnSync('git', ['-C', bisected, 'symbolic-ref', '-q', 'HEAD']).status, 1, 'the bisect detaches HEAD');
  fs.rmSync(rebased, { recursive: true, force: true });
  fs.rmSync(bisected, { recursive: true, force: true });

  const res = await apply(fx);

  assert.equal(res.code, 0, res.lines.join('\n'));
  for (const name of ['rebased', 'bisected']) assert.deepEqual(reasons(brLine(res, name)), ['worktree kept'], name);
  assert.deepEqual(branches(fx), ['bisected', 'main', 'rebased']);
});

// ---- a removal git leaves half done ---------------------------------------------------------------------------------------

test('a removal git fails halfway reports what is left, restores from there and keeps the branch then and later', { skip: process.platform !== 'win32' }, async () => {
  const fx = makeRepo();
  landed(fx, 'held');
  const tree = addWorktree(fx, 'held');
  fs.mkdirSync(path.join(tree, 'sub'));
  // A process whose folder is inside the worktree: Windows does not let that folder be deleted.
  const child = spawn(process.execPath, ['-e', "process.stdout.write('up'); setInterval(() => {}, 1000)"], { cwd: path.join(tree, 'sub'), stdio: ['ignore', 'pipe', 'ignore'] });
  let res;
  try {
    await once(child.stdout, 'data');
    res = await apply(fx);
    assert.equal(res.code, 1, res.lines.join('\n'));
    const failed = res.lines.find((l) => l.startsWith(`FAILED worktree ${slash(tree)}: `));
    assert.match(failed ?? '', /; state: still registered=no, folder still there=yes$/, res.lines.join('\n'));
    assert.equal(res.lines.some((l) => l.startsWith('DELETE ')), false);
    assert.deepEqual(branches(fx), ['held', 'main']);
    git(fx.base, ...restoreArgs(restoreOf(res, failed)));
    const restored = `${slash(tree)}-restored`;
    assert.equal(git(restored, 'symbolic-ref', '--short', 'HEAD'), 'held');
    git(fx.repo, 'worktree', 'remove', restored);
  } finally {
    child.kill();
    await once(child, 'exit');
  }

  const later = await apply(fx);
  assert.equal(later.code, 0, later.lines.join('\n'));
  assert.deepEqual(reasons(brLine(later, 'held')), ['leftover folder']);
  assert.deepEqual(branches(fx), ['held', 'main']);

  fs.rmSync(tree, { recursive: true, force: true });
  await apply(fx);
  assert.deepEqual(branches(fx), ['main']);
});

/** A landed branch that holds a submodule, with its worktree; the submodule is not initialized there. */
function submoduleTree(fx) {
  const other = makeRepo();
  git(fx.repo, 'switch', '-q', '-c', 'mod', 'main');
  git(fx.repo, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', other.repo, 'dep');
  git(fx.repo, 'commit', '-q', '-m', 'chore: dep');
  git(fx.repo, 'switch', '-q', 'main');
  squashLand(fx, 'mod');
  const tree = addWorktree(fx, 'mod');
  const init = () => git(tree, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'update', '--init');
  return { tree, init };
}

test('a worktree that holds a submodule is kept', async () => {
  const fx = makeRepo();
  const { tree, init } = submoduleTree(fx);
  init();

  const res = await apply(fx);

  assert.equal(res.code, 0, res.lines.join('\n'));
  assert.deepEqual(reasons(wtLine(res, tree)), ['submodule', 'nested repository']);
  assert.equal(fs.existsSync(path.join(tree, 'dep', 'base.txt')), true);
});

test('git is never forced: a submodule that appears after the listing stops the removal', async () => {
  const fx = makeRepo();
  const { tree, init } = submoduleTree(fx);
  const out = (line) => { if (line.startsWith('REMOVE worktree ')) init(); };

  const res = await apply(fx, [], { out });

  assert.equal(res.code, 1, res.lines.join('\n'));
  const failed = res.lines.find((l) => l.startsWith(`FAILED worktree ${slash(tree)}: `));
  assert.match(failed ?? '', /submodule.*; state: still registered=yes, folder still there=yes$/, res.lines.join('\n'));
  assert.equal(fs.existsSync(path.join(tree, 'dep', 'base.txt')), true);
  assert.equal(branches(fx).includes('mod'), true);
  git(fx.base, ...restoreArgs(restoreOf(res, failed)));
});

// ---- the checks right before a removal, and what the listing looks at -----------------------------------------------------

test('an edit hidden by skip-worktree keeps the worktree', async () => {
  const fx = makeRepo();
  landed(fx, 'done');
  const tree = addWorktree(fx, 'done');
  git(tree, 'update-index', '--skip-worktree', 'base.txt');
  write(tree, 'base.txt', 'edited\n');

  const res = await apply(fx);

  assert.deepEqual(reasons(wtLine(res, tree)), ['uncommitted files: 1']);
  assert.equal(fs.existsSync(tree), true);
});

test('a commit made after the listing keeps the detached worktree it was made in', async () => {
  const fx = makeRepo();
  landed(fx, 'done');
  const tree = addWorktree(fx, '--detach', 'done');
  const out = (line) => { if (line.startsWith('REMOVE worktree ')) commit(tree, 'late.txt', 'late\n'); };

  const res = await apply(fx, [], { out });

  assert.equal(res.code, 1, res.lines.join('\n'));
  assert.equal(res.lines.includes(`FAILED worktree ${slash(tree)}: HEAD moved since it was listed`), true, res.lines.join('\n'));
  assert.equal(fs.existsSync(path.join(tree, 'late.txt')), true);
});

test('a branch checked out after the listing is not deleted', async () => {
  const fx = makeRepo();
  landed(fx, 'done');
  const out = (line) => { if (line.startsWith('DELETE branch ')) git(fx.repo, 'switch', '-q', 'done'); };

  const res = await apply(fx, [], { out });

  assert.equal(res.code, 1, res.lines.join('\n'));
  assert.equal(res.lines.some((l) => l.startsWith('FAILED branch done: checked out at ')), true, res.lines.join('\n'));
  assert.deepEqual(branches(fx), ['done', 'main']);
});

test('deleting a symbolic ref never deletes the branch it points to', async () => {
  const fx = makeRepo();
  git(fx.repo, 'symbolic-ref', 'refs/heads/alias', 'refs/heads/main');
  git(fx.repo, 'switch', '-q', '-c', 'work');

  const res = await apply(fx);

  assert.equal(res.code, 0, res.lines.join('\n'));
  assert.equal(branches(fx).includes('main'), true, res.lines.join('\n'));
});

test('a GIT_DIR in the environment does not send the run to another repository', async () => {
  const other = makeRepo();
  landed(other, 'theirs');
  const fx = makeRepo();
  landed(fx, 'mine');
  let res;
  process.env.GIT_DIR = path.join(other.repo, '.git');
  try {
    res = await apply(fx);
  } finally {
    delete process.env.GIT_DIR;
  }

  assert.equal(res.code, 0, res.lines.join('\n'));
  assert.deepEqual(branches(other), ['main', 'theirs']);
  assert.deepEqual(branches(fx), ['main']);
});

test('a worktree in a bisect or a merge is kept', async () => {
  const fx = makeRepo();
  landed(fx, 'bisected');
  landed(fx, 'merging');
  branch(fx, 'side');
  const bisected = addWorktree(fx, 'bisected');
  const merging = addWorktree(fx, 'merging');
  git(bisected, 'bisect', 'start');
  git(merging, 'merge', '-q', '-s', 'ours', '--no-commit', '--no-ff', 'side');

  const res = await apply(fx);

  assert.equal(res.code, 0, res.lines.join('\n'));
  for (const tree of [bisected, merging]) assert.deepEqual(reasons(wtLine(res, tree)), ['operation in progress']);
  assert.equal(fs.existsSync(bisected) && fs.existsSync(merging), true);
});

// ---- git calls ------------------------------------------------------------------------------------------------------------

test('every git call runs without optional locks and without fetching; a listing of a partial clone fetches nothing', async () => {
  const origin = makeRepo();
  git(origin.repo, 'config', 'uploadpack.allowFilter', 'true');
  branch(origin, 'side');
  commit(origin.repo, 'base.txt', 'two\n');
  const fx = { base: origin.base, repo: path.join(origin.base, 'clone'), hub: path.join(origin.base, 'clone-hub') };
  git(origin.base, 'clone', '-q', '--filter=tree:0', `file:///${slash(origin.repo).replace(/^\//, '')}`, fx.repo);
  git(fx.repo, 'config', 'core.fsmonitor', 'false');
  git(fx.repo, 'branch', '-q', '--no-track', 'side', 'origin/side');
  const trace = path.join(fx.base, 'trace.json');
  process.env.GIT_TRACE2_EVENT = trace;
  process.env.GIT_TRACE2_ENV_VARS = 'GIT_NO_LAZY_FETCH,GIT_OPTIONAL_LOCKS';
  let res;
  try {
    res = await tool(fx);
  } finally {
    delete process.env.GIT_TRACE2_EVENT;
    delete process.env.GIT_TRACE2_ENV_VARS;
  }

  const events = fs.readFileSync(trace, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const calls = events.filter((e) => e.event === 'start');
  assert.equal(calls.length > 5, true, 'the trace records the git calls');
  assert.deepEqual(calls.filter((c) => c.argv.includes('fetch')).map((c) => c.argv.join(' ')), []);
  for (const call of calls) {
    const set = Object.fromEntries(events.filter((e) => e.event === 'def_param' && e.sid === call.sid).map((e) => [e.param, e.value]));
    assert.deepEqual([set.GIT_NO_LAZY_FETCH, set.GIT_OPTIONAL_LOCKS], ['1', '0'], call.argv.join(' '));
  }
  assert.match(brLine(res, 'side'), / landed=no .* keep: not landed/);
});

test('a git call that passes its time limit fails that item and the run goes on', async () => {
  const fx = makeRepo();
  landed(fx, 'fast');
  landed(fx, 'slow');
  const fast = addWorktree(fx, 'fast');
  const slow = addWorktree(fx, 'slow');
  // A clean filter that sleeps makes the status of the worktree whose file has to be read again take too long.
  git(fx.repo, 'config', 'filter.wait.clean', 'sleep 12; cat');
  write(fx.repo, '.git/info/attributes', 'slow.txt filter=wait\n');
  fs.utimesSync(path.join(slow, 'slow.txt'), new Date(2000, 0, 1), new Date(2000, 0, 1));

  const res = await apply(fx, [], { gitTimeoutMs: 5000 });

  assert.equal(res.code, 1, res.lines.join('\n'));
  assert.deepEqual(reasons(wtLine(res, slow)), ['status unreadable: git status passed the 5 s time limit']);
  assert.equal(fs.existsSync(slow), true);
  assert.equal(fs.existsSync(fast), false, res.lines.join('\n'));
});

/** Puts the launcher that Git for Windows installs first on PATH: it starts the real git as a child, so both have to be stopped. */
async function throughLauncher(fn) {
  const launcher = path.resolve(git(root, '--exec-path'), '../../../cmd');
  const kept = process.env.PATH;
  if (fs.existsSync(path.join(launcher, 'git.exe'))) process.env.PATH = `${launcher}${path.delimiter}${kept}`;
  try { return await fn(); } finally { process.env.PATH = kept; }
}
/** A hook that sleeps while git deletes `name`, at `state` of the ref transaction, and leaves a mark if it is let to finish. */
function slowDelete(fx, name, state) {
  const mark = path.join(fx.base, 'hook-finished');
  const hook = path.join(fx.repo, '.git/hooks/reference-transaction');
  write(path.dirname(hook), path.basename(hook), `#!/bin/sh\nif [ "$1" = ${state} ] && grep -q 'refs/heads/${name}$'; then sleep 12; echo x > "${slash(mark)}"; fi\n`);
  fs.chmodSync(hook, 0o755);
  return mark;
}
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const LIMIT = 'git update-ref passed the 5 s time limit';

test('a deletion past its time limit that did not happen is not removed, its lock files are named and no git goes on', async () => {
  const fx = makeRepo();
  landed(fx, 'a-slow');
  landed(fx, 'b-next');
  const mark = slowDelete(fx, 'a-slow', 'prepared');

  const res = await throughLauncher(() => apply(fx, [], { gitTimeoutMs: 5000 }));

  assert.equal(res.code, 1, res.lines.join('\n'));
  const result = res.lines.find((l) => l.startsWith('RESULT branch a-slow: '));
  assert.equal(result?.startsWith(`RESULT branch a-slow: not removed; ${LIMIT}; lock file left: `), true, res.lines.join('\n'));
  const locks = result.split('lock file left: ')[1].split(', ');
  assert.equal(locks.some((file) => file.endsWith('/refs/heads/a-slow.lock')), true, result);
  for (const file of locks) assert.equal(fs.existsSync(file), true, file);
  assert.equal(res.lines.some((l) => l.startsWith('FAILED branch a-slow')), false);
  assert.equal(res.lines.some((l) => l.startsWith('DELETE branch b-next ')), true, res.lines.join('\n'));
  await wait(9000);
  assert.equal(fs.existsSync(mark), false, 'the hook was stopped with git');
  assert.equal(branches(fx).includes('a-slow'), true);
});

test('a deletion past its time limit that did happen is reported as removed, never as failed', async () => {
  const fx = makeRepo();
  landed(fx, 'a-slow');
  slowDelete(fx, 'a-slow', 'committed');

  const res = await apply(fx, [], { gitTimeoutMs: 5000 });

  assert.equal(res.code, 1, res.lines.join('\n'));
  assert.equal(res.lines.some((l) => l.startsWith(`RESULT branch a-slow: removed; ${LIMIT}`)), true, res.lines.join('\n'));
  assert.equal(res.lines.some((l) => l.startsWith('FAILED ')), false);
  assert.deepEqual(branches(fx), ['main']);
});

/**
 * A landed worktree whose removal runs past the time limit: git looks at the files itself before it removes them, and the clean
 * filter sleeps then (the second read after the removal line; the first is the last check of the tool). `during` runs first.
 */
function slowRemoval(during = '') {
  const fx = makeRepo();
  landed(fx, 'slow');
  const tree = addWorktree(fx, 'slow');
  const at = slash(fx.base);
  write(fx.base, 'wait.sh', `case "$PWD" in */wt-slow) if [ -e "${at}/armed" ]; then echo x >> "${at}/count"; if [ "$(wc -l < "${at}/count")" -eq 2 ]; then ${during}sleep 12; fi; fi;; esac\ncat\n`);
  git(fx.repo, 'config', 'filter.wait.clean', `sh "${at}/wait.sh"`);
  write(fx.repo, '.git/info/attributes', 'slow.txt filter=wait\n');
  fs.utimesSync(path.join(tree, 'slow.txt'), new Date(2000, 0, 1), new Date(2000, 0, 1));
  const out = (line) => { if (line.startsWith('REMOVE worktree ')) write(fx.base, 'armed', ''); };
  return { fx, tree, out };
}

test('a worktree removal past its time limit that removed nothing is not removed, and its branch stays', async () => {
  const { fx, tree, out } = slowRemoval();

  const res = await apply(fx, [], { out, gitTimeoutMs: 5000 });

  assert.equal(res.code, 1, res.lines.join('\n'));
  assert.equal(res.lines.some((l) => l === `RESULT worktree ${slash(tree)}: not removed; git worktree passed the 5 s time limit`), true, res.lines.join('\n'));
  assert.equal(res.lines.some((l) => /^(FAILED|DELETE) /.test(l)), false, res.lines.join('\n'));
  assert.equal(fs.existsSync(path.join(tree, 'slow.txt')), true);
  assert.deepEqual(branches(fx), ['main', 'slow']);
});

test('a worktree removal past its time limit that left files missing is state unknown, with the command that restores them', async () => {
  const { fx, tree, out } = slowRemoval('rm base.txt; ');

  const res = await apply(fx, [], { out, gitTimeoutMs: 5000 });

  assert.equal(res.code, 1, res.lines.join('\n'));
  const result = `RESULT worktree ${slash(tree)}: state unknown: still registered=yes, folder still there=yes, files changed or missing: 1; git worktree passed the 5 s time limit`;
  assert.equal(res.lines.includes(result), true, res.lines.join('\n'));
  assert.deepEqual(branches(fx), ['main', 'slow']);
  git(fx.base, ...restoreArgs(restoreOf(res, result)));
  assert.equal(fs.existsSync(path.join(tree, 'base.txt')), true);
  if (process.platform !== 'win32') return;
  // The same command for PowerShell; a file changed since then is left as it is.
  fs.rmSync(path.join(tree, 'base.txt'));
  write(tree, '.gitignore', 'changed\n');
  const printed = res.lines[res.lines.indexOf(result) + 1].slice('restore (PowerShell): '.length);
  const ran = powershell(printed, fx.base);
  assert.equal(ran.status, 0, `${printed}\n${ran.stderr}`);
  assert.equal(fs.existsSync(path.join(tree, 'base.txt')), true);
  assert.equal(fs.readFileSync(path.join(tree, '.gitignore'), 'utf8'), 'changed\n');
});

// ---- the hub lock ---------------------------------------------------------------------------------------------------------

test('a records read that fails once removes no worktree and nothing runs outside the hub lock', async () => {
  const fx = makeRepo();
  landed(fx, 'tree');
  landed(fx, 'alone');
  const tree = addWorktree(fx, 'tree');
  const real = fs.readdirSync;
  let failures = 1;
  const locked = [];
  const out = (line) => { if (/^(REMOVE|DELETE) /.test(line)) locked.push(fs.existsSync(path.join(fx.hub, '.lock'))); };
  let res;
  fs.readdirSync = (dir, ...rest) => {
    if (dir === fx.hub && failures-- > 0) throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
    return real(dir, ...rest);
  };
  try {
    res = await apply(fx, [], { out });
  } finally {
    fs.readdirSync = real;
  }

  assert.equal(res.code, 0, res.lines.join('\n'));
  assert.deepEqual(reasons(wtLine(res, tree)), [`pane records unreadable ${fx.hub} (EMFILE)`]);
  assert.equal(fs.existsSync(tree), true);
  assert.deepEqual(branches(fx), ['main', 'tree']);
  assert.deepEqual(locked, [true]);
});

// ---- restore commands -----------------------------------------------------------------------------------------------------

const powershell = (command, cwd) => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(`${command}; exit $LASTEXITCODE`, 'utf16le').toString('base64')], { cwd, encoding: 'utf8' });
// A git alias that starts with "!" is run by git's own POSIX shell on every platform.
const posix = (command, cwd) => spawnSync('git', ['-c', `alias.kzrestore=!${command}`, 'kzrestore'], { cwd, encoding: 'utf8' });

test('every restore command is printed for PowerShell and for a POSIX shell, and runs there with an apostrophe in names and paths', async () => {
  const fx = makeRepo("o'r-");
  landed(fx, "it's");
  landed(fx, 'it\u2019s-alone');
  const tree = addWorktree(fx, "it's");
  const tips = [tipOf(fx, "it's"), tipOf(fx, 'it\u2019s-alone')];
  const shells = [['POSIX', posix], ...(process.platform === 'win32' ? [['PowerShell', powershell]] : [])];

  for (const [label, shell] of shells) {
    const res = await apply(fx);
    assert.equal(res.code, 0, res.lines.join('\n'));
    assert.equal(fs.existsSync(tree), false);
    const printed = res.lines.filter((l) => l.startsWith('restore ('));
    assert.deepEqual(printed.map((l) => l.split(':')[0]), Array(3).fill(['restore (PowerShell)', 'restore (POSIX)']).flat());
    // The worktree command makes its branch again, so the branch command of that same branch is not run.
    const commands = printed.filter((l) => l.startsWith(`restore (${label}): `)).map((l) => l.slice(`restore (${label}): `.length));
    for (const command of [commands[0], commands[2]]) {
      const ran = shell(command, fx.base);
      assert.equal(ran.status, 0, `${label}: ${command}\n${ran.stderr}`);
    }
    assert.deepEqual([tipOf(fx, "it's"), tipOf(fx, 'it\u2019s-alone')], tips, label);
    assert.equal(git(tree, 'symbolic-ref', '--short', 'HEAD'), "it's");
  }
});

// ---- another repository inside a worktree ---------------------------------------------------------------------------------

/** A repository of its own in `dir`, with a commit nothing else holds. */
function ownRepository(dir) {
  git(dir, 'init', '-q', '-b', 'main');
  for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@example.invalid'], ['commit.gpgsign', 'false']]) git(dir, 'config', key, value);
  commit(dir, 'only.txt', 'in no commit of the outer repository\n');
  git(dir, 'rm', '-q', 'only.txt');
  git(dir, 'commit', '-q', '-m', 'chore: remove');
}
/** A landed branch with a file under `lib/`, and its worktree. */
function libTree(fx, name = 'nested') {
  branch(fx, name, 'lib/deeper/code.txt');
  squashLand(fx, name);
  return addWorktree(fx, name);
}

test('a repository of its own inside a tracked folder keeps the worktree', async () => {
  const fx = makeRepo();
  branch(fx, 'nested', 'lib/code.txt');
  squashLand(fx, 'nested');
  const dir = addWorktree(fx, 'nested');
  const inner = path.join(dir, 'lib');
  git(inner, 'init', '-q', '-b', 'main');
  for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@example.invalid'], ['commit.gpgsign', 'false']]) git(inner, 'config', key, value);
  commit(inner, 'only.txt', 'in no commit of the outer repository\n');
  git(inner, 'rm', '-q', 'only.txt');
  git(inner, 'commit', '-q', '-m', 'chore: remove');

  const res = await apply(fx);

  assert.equal(fs.existsSync(path.join(inner, '.git')), true, res.lines.join('\n'));
  assert.deepEqual(branches(fx), ['main', 'nested']);
});

test('a nested repository is found at any depth and named as the reason, also one made after the listing', async () => {
  const fx = makeRepo();
  const deep = libTree(fx, 'deep');
  const late = path.join(fx.base, 'wt-late');
  git(fx.repo, 'worktree', 'add', '-q', '--detach', late, 'deep');
  ownRepository(path.join(deep, 'lib', 'deeper'));
  const out = (line) => { if (line.startsWith(`REMOVE worktree ${slash(late)} `)) ownRepository(path.join(late, 'lib', 'deeper')); };

  const res = await apply(fx, [], { out });

  assert.deepEqual(reasons(wtLine(res, deep)), ['nested repository']);
  assert.equal(res.lines.includes(`FAILED worktree ${slash(late)}: nested repository`), true, res.lines.join('\n'));
  assert.equal(fs.existsSync(path.join(late, 'lib', 'deeper', '.git')), true);
});

test('a repository made at the root of a worktree, over its own .git file, is a nested repository', async () => {
  const fx = makeRepo();
  const tree = libTree(fx);
  fs.rmSync(path.join(tree, '.git'));
  git(tree, 'init', '-q', '-b', 'main');

  const res = await apply(fx);

  assert.equal(reasons(wtLine(res, tree)).includes('nested repository'), true, res.lines.join('\n'));
  assert.equal(fs.existsSync(path.join(tree, '.git')), true);
});

test('a worktree with more entries than the walk looks at is kept', async () => {
  const fx = makeRepo();
  const tree = libTree(fx);

  const res = await apply(fx, [], { walkCap: 3 });

  assert.deepEqual(reasons(wtLine(res, tree)), ['too large to check']);
  assert.equal(fs.existsSync(tree), true);
});

// ---- what git status could not see, and a removal git did not finish ------------------------------------------------------

test('a folder git status cannot look into keeps the worktree', { skip: process.platform !== 'win32' }, async () => {
  const fx = makeRepo();
  landed(fx, 'deep');
  const dir = addWorktree(fx, 'deep');
  const far = `\\\\?\\${path.join(dir, ...Array(6).fill('d'.repeat(40)))}`;
  fs.mkdirSync(far, { recursive: true });
  fs.writeFileSync(`${far}\\new.txt`, 'x');

  const res = await apply(fx);

  assert.equal(res.lines.some((l) => l.startsWith('REMOVE worktree ')), false, res.lines.join('\n'));
  assert.equal(fs.existsSync(path.join(dir, 'base.txt')), true);
  assert.match(wtLine(res, dir), /status not clean: warning: /);
});

test('a removal git reports as done that left the folder keeps the branch and says what is left', { skip: process.platform !== 'win32' }, async () => {
  const fx = makeRepo();
  const tree = libTree(fx);
  const outside = path.join(fx.base, 'outside');
  fs.renameSync(path.join(tree, 'lib'), outside);
  fs.symlinkSync(outside, path.join(tree, 'lib'), 'junction');

  const res = await apply(fx);

  assert.equal(res.code, 1, res.lines.join('\n'));
  const failed = res.lines.find((l) => l.startsWith(`FAILED worktree ${slash(tree)}: `));
  assert.match(failed ?? '', /; state: still registered=no, folder still there=yes$/, res.lines.join('\n'));
  assert.equal(res.lines.some((l) => l.startsWith('DELETE ')), false);
  assert.deepEqual(branches(fx), ['main', 'nested']);
  assert.equal(fs.existsSync(path.join(outside, 'deeper', 'code.txt')), true);
});

// ---- refs and names -------------------------------------------------------------------------------------------------------

test('a symbolic ref under refs/heads is never deleted', async () => {
  const fx = makeRepo();
  landed(fx, 'feat');
  git(fx.repo, 'symbolic-ref', 'refs/heads/ali', 'refs/heads/feat');
  const tree = addWorktree(fx, 'ali');
  write(tree, 'new.txt', 'x');

  const res = await apply(fx);

  assert.equal(res.code, 0, res.lines.join('\n'));
  assert.equal(reasons(brLine(res, 'ali')).includes('symbolic ref'), true, res.lines.join('\n'));
  assert.equal(git(fx.repo, 'symbolic-ref', 'refs/heads/ali'), 'refs/heads/feat');
});

test('a branch that turns into a symbolic ref after the listing is not deleted', async () => {
  const fx = makeRepo();
  landed(fx, 'done');
  git(fx.repo, 'branch', 'other', 'done');
  const out = (line) => { if (line.startsWith('DELETE branch done ')) git(fx.repo, 'symbolic-ref', 'refs/heads/done', 'refs/heads/other'); };

  const res = await apply(fx, [], { out });

  assert.equal(res.lines.includes('FAILED branch done: symbolic ref'), true, res.lines.join('\n'));
  assert.equal(git(fx.repo, 'symbolic-ref', 'refs/heads/done'), 'refs/heads/other');
});

test('a ref is deleted without following it', async () => {
  const fx = makeRepo();
  landed(fx, 'done');
  const trace = path.join(fx.base, 'trace.json');
  process.env.GIT_TRACE2_EVENT = trace;
  try {
    await apply(fx);
  } finally {
    delete process.env.GIT_TRACE2_EVENT;
  }

  const deletions = fs.readFileSync(trace, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
    .filter((e) => e.event === 'start' && e.argv.includes('update-ref'));
  assert.equal(deletions.length, 1);
  assert.equal(deletions[0].argv.includes('--no-deref'), true, deletions[0].argv.join(' '));
});

test('a Greek name that ends in a sigma is the same branch in either case', { skip: process.platform !== 'win32' }, async () => {
  const fx = makeRepo();
  landed(fx, '\u03bf\u03b4\u03bf\u03c3');
  const tree = path.join(fx.base, 'wt-greek');
  git(fx.repo, 'worktree', 'add', '-q', tree, '\u039f\u0394\u039f\u03a3');
  write(tree, 'new.txt', 'x');

  const res = await apply(fx);

  assert.deepEqual(reasons(brLine(res, '\u03bf\u03b4\u03bf\u03c3')), ['worktree kept'], res.lines.join('\n'));
  assert.equal(git(fx.repo, 'for-each-ref', '--format=%(refname)', 'refs/heads').split('\n').length, 2);
});

// ---- restore commands, run in the order printed ---------------------------------------------------------------------------

/** Applies, then runs every printed restore command of one shell in order; each has to succeed. */
async function applyAndRestore(fx, check) {
  const shells = [['POSIX', posix], ...(process.platform === 'win32' ? [['PowerShell', powershell]] : [])];
  for (const [label, shell] of shells) {
    const res = await apply(fx);
    assert.equal(res.code, 0, res.lines.join('\n'));
    const commands = res.lines.filter((l) => l.startsWith(`restore (${label}): `)).map((l) => l.slice(`restore (${label}): `.length));
    for (const command of commands) {
      const ran = shell(command, fx.base);
      assert.equal(ran.status, 0, `${label}: ${command}\n${ran.stderr}\n${res.lines.join('\n')}`);
    }
    check(label);
  }
}

test('the restore commands of a branch checked out in two worktrees work in the order printed', async () => {
  const fx = makeRepo();
  landed(fx, 'two');
  const first = addWorktree(fx, 'two');
  const second = path.join(fx.base, 'wt-second');
  git(fx.repo, 'worktree', 'add', '-q', '--force', second, 'two');
  const tip = tipOf(fx, 'two');

  await applyAndRestore(fx, (label) => {
    assert.equal(tipOf(fx, 'two'), tip, label);
    for (const dir of [first, second]) assert.equal(git(dir, 'symbolic-ref', 'HEAD'), 'refs/heads/two', label);
  });
});

test('a branch in two worktrees that stays after one went prints a restore command that works', async () => {
  const fx = makeRepo();
  landed(fx, 'two');
  const first = addWorktree(fx, 'two');
  const second = path.join(fx.base, 'wt-second');
  git(fx.repo, 'worktree', 'add', '-q', '--force', second, 'two');
  const out = (line) => { if (line.startsWith(`REMOVE worktree ${slash(second)} `)) write(second, 'late.txt', 'x'); };

  const res = await apply(fx, [], { out });

  assert.equal(res.code, 1, res.lines.join('\n'));
  assert.equal(fs.existsSync(first), false);
  git(fx.base, ...restoreArgs(res.lines.findLast((l) => l.startsWith('restore (POSIX): '))));
  assert.equal(git(first, 'symbolic-ref', 'HEAD'), 'refs/heads/two');
});

test('the restore commands of branches named HEAD and -x work in the order printed', async () => {
  const fx = makeRepo();
  landed(fx, 'odd');
  const tip = tipOf(fx, 'odd');
  for (const ref of ['refs/heads/-x', 'refs/heads/HEAD']) git(fx.repo, 'update-ref', ref, tip);
  git(fx.repo, 'update-ref', '-d', 'refs/heads/odd');
  const tree = path.join(fx.base, 'wt-odd');
  git(fx.repo, 'worktree', 'add', '-q', '--detach', tree, tip);
  git(tree, 'symbolic-ref', 'HEAD', 'refs/heads/-x');
  const refs = () => git(fx.repo, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads');
  const before = refs();

  await applyAndRestore(fx, (label) => {
    assert.equal(refs(), before, label);
    assert.equal(git(tree, 'symbolic-ref', 'HEAD'), 'refs/heads/-x', label);
    assert.equal(git(tree, 'status', '--porcelain'), '', label);
  });
});
