import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { folderDigest } from '../../tools/skill-scan/skill-scan.mjs';
import { commonDirOf, gitAbove, itemDir, itemState, projectOf, readRegistry, storeDir } from './project-store.mjs';
import { pathKey } from './written-repos.mjs';

// The git of the fixtures reads no config of the user or of the machine: a global hook or setting there would run in them.
const configHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-git-config-'));
after(() => fs.rmSync(configHome, { recursive: true, force: true }));
const GIT_CONFIG = { GIT_CONFIG_GLOBAL: path.join(configHome, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
fs.writeFileSync(GIT_CONFIG.GIT_CONFIG_GLOBAL, '');

const onlyWindows = { skip: process.platform !== 'win32' && 'the WSL share and letter-case folding are Windows rules' };
const NONE = { project: null };

function scratch(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-project-store-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}
function folder(...parts) {
  const dir = path.join(...parts);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
// A junction needs no special right on Windows; elsewhere the type is ignored and this is a plain link.
const link = (target, at) => fs.symlinkSync(target, at, 'junction');

const runGit = (dir, ...args) => spawnSync('git', ['-c', 'core.fsmonitor=false', '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8', env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k))), ...GIT_CONFIG } });
function gitIn(dir, ...args) {
  const r = runGit(dir, ...args);
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
}
function makeRepo(dir) {
  folder(dir);
  gitIn(dir, 'init', '-q');
  gitIn(dir, 'commit', '-q', '--allow-empty', '-m', 'init');
  return dir;
}
function addWorktree(repo, at, ...flags) {
  gitIn(repo, 'worktree', 'add', '-q', '--detach', ...flags, at);
  return at;
}

const project = (id, roots, more = {}) => ({ id, roots, gitDirs: [], items: [], ...more });
const entry = (more = {}) => ({ name: 'lint', type: 'hook', digest: 'a'.repeat(64), files: ['run.mjs'], event: 'PreToolUse', addedAt: '2000-01-01T00:00:00Z', quote: 'yes, add it', ...more });
const skill = (more = {}) => { const { event, ...rest } = entry({ type: 'skill', name: 'notes', files: ['SKILL.md'] }); return { ...rest, ...more }; };
const registry = (projects) => ({ version: 1, projects });
const root = path.join(os.tmpdir(), 'kaizen-some-root');

function read(t, content) {
  const store = scratch(t);
  write(path.join(store, 'registry.json'), typeof content === 'string' ? content : JSON.stringify(content));
  return readRegistry(store);
}

// ---- the store ----

test('storeDir is one folder under the user home, whatever the profile or test variables say', (t) => {
  const home = path.join(os.tmpdir(), 'someone');
  assert.equal(storeDir(home), path.join(home, '.claude', 'kaizen', 'projects'));
  const before = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, KAIZEN_GUARD_HOME: process.env.KAIZEN_GUARD_HOME };
  t.after(() => { for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  Object.assign(process.env, { CLAUDE_CONFIG_DIR: scratch(t), KAIZEN_GUARD_HOME: scratch(t) });
  assert.equal(storeDir(), path.join(os.homedir(), '.claude', 'kaizen', 'projects'));
});

test('readRegistry: no registry file is missing, with or without the store folder', (t) => {
  const store = scratch(t);
  assert.deepEqual(readRegistry(store), { missing: true });
  assert.deepEqual(readRegistry(path.join(store, 'nothing')), { missing: true });
});

test('readRegistry: a registry of the right form gives its projects', (t) => {
  const events = ['PreToolUse', 'PostToolUse', 'UserPromptSubmit', 'Stop', 'SessionStart', 'SubagentStart'];
  const items = [...events.map((event, i) => entry({ name: `h${i}`, event })), skill(), skill({ name: 'run', type: 'script', files: ['bin/run.sh', 'README.md'] }),
    entry({ name: 'first', matcher: 'Bash', timeoutS: 1 }), entry({ name: 'last', matcher: '', timeoutS: 25 }), entry({ name: 'half', timeoutS: 2.5 })];
  const projects = [project('a', [root], { gitDirs: [path.join(root, '.git')], items }), project(`9${'-'.repeat(62)}`, [root, `${root}-2`])];
  assert.deepEqual(read(t, registry(projects)), { projects });
  assert.deepEqual(read(t, registry([])), { projects: [] });
});

test('readRegistry: any other form is a problem of one line that names the place, and no project of the file is used', (t) => {
  const good = project('good', [root]);
  const item = (more) => registry([good, project('b', [root], { items: [entry(more)] })]);
  const one = (more, items = []) => registry([project('a', [root], { items, ...more })]);
  const top = /at version or projects$/;
  const at = (field) => new RegExp(`at projects\\[\\d\\]${field}$`);
  const field = (name) => at(`\\.items\\[0\\]\\.${name}`);
  const bad = {
    'not JSON': ['{ "version": 1,', /is not JSON$/],
    'an array': [[], top],
    'null': ['null', top],
    'no version': [{ projects: [] }, top],
    'another version': [{ version: 2, projects: [] }, top],
    'projects not a list': [{ version: 1, projects: {} }, top],
    'a project not an object': [registry([good, 'x']), at('')],
    'id missing': [registry([{ roots: [root], gitDirs: [], items: [] }]), at('\\.id')],
    'id with a capital': [registry([project('Ab', [root])]), at('\\.id')],
    'id starting with a dash': [registry([project('-a', [root])]), at('\\.id')],
    'id of 64 characters': [registry([project('a'.repeat(64), [root])]), at('\\.id')],
    'id leaving the store': [registry([project('../a', [root])]), at('\\.id')],
    'two projects with one id': [registry([good, project('good', [`${root}-2`])]), at('\\.id')],
    'no roots': [registry([project('a', [])]), at('\\.roots')],
    'a relative root after a good one': [one({ roots: [root, 'work/repo'] }), at('\\.roots')],
    'an empty root': [registry([project('a', [''])]), at('\\.roots')],
    'gitDirs missing': [registry([{ id: 'a', roots: [root], items: [] }]), at('\\.gitDirs')],
    'a relative gitDir after a good one': [one({ gitDirs: [path.join(root, '.git'), '.git'] }), at('\\.gitDirs')],
    'items missing': [registry([{ id: 'a', roots: [root], gitDirs: [] }]), at('\\.items')],
    'an item not an object': [one({}, [null]), field('item')],
    'name with a slash': [item({ name: 'a/b' }), field('name')],
    'name starting with a dash': [item({ name: '-a' }), field('name')],
    'two items with one name': [one({}, [entry(), skill({ name: 'lint' })]), at('\\.items\\[1\\]\\.name')],
    'unknown type': [item({ type: 'agent', event: undefined }), field('type')],
    'digest too short': [item({ digest: 'a'.repeat(63) }), field('digest')],
    'digest too long': [item({ digest: 'a'.repeat(65) }), field('digest')],
    'digest not hex': [item({ digest: 'g'.repeat(64) }), field('digest')],
    'digest in capitals': [item({ digest: 'A'.repeat(64) }), field('digest')],
    'no files': [item({ files: [] }), field('files')],
    'files not a list': [item({ files: 'run.mjs' }), field('files')],
    'a file name that is no text': [item({ files: [3] }), field('files')],
    'an empty file name': [item({ files: [''] }), field('files')],
    'a file above the folder after a good one': [item({ files: ['run.mjs', '../run.mjs'] }), field('files')],
    'a file that climbs out': [item({ files: ['a/../../run.mjs'] }), field('files')],
    'a file on a drive': [item({ files: ['C:/run.mjs'] }), field('files')],
    'a drive-relative file': [item({ files: ['c:run.mjs'] }), field('files')],
    'a file with a leading slash': [item({ files: ['/run.mjs'] }), field('files')],
    'a file with a backslash': [item({ files: ['a\\run.mjs'] }), field('files')],
    'a hook without an event': [item({ event: undefined }), field('event')],
    'an unknown event': [item({ event: 'SessionEnd' }), field('event')],
    'an event on a skill': [one({}, [skill({ event: 'Stop' })]), field('event')],
    'a matcher that is no string': [item({ matcher: 3 }), field('matcher')],
    'a null matcher': [item({ matcher: null }), field('matcher')],
    'a time limit of 0': [item({ timeoutS: 0 }), field('timeoutS')],
    'a time limit of half a second': [item({ timeoutS: 0.5 }), field('timeoutS')],
    'a time limit of 26': [item({ timeoutS: 26 }), field('timeoutS')],
    'a time limit as text': [item({ timeoutS: '5' }), field('timeoutS')],
    'no time of addition': [item({ addedAt: undefined }), field('addedAt')],
    'a time of addition that is no string': [item({ addedAt: 1 }), field('addedAt')],
    'no quote': [item({ quote: undefined }), field('quote')],
    'a quote that is no string': [item({ quote: null }), field('quote')],
  };
  for (const [label, [content, expected]] of Object.entries(bad)) {
    const r = read(t, content);
    assert.deepEqual(Object.keys(r), ['problem'], label);
    assert.match(r.problem, /^[^\r\n]+$/, label);
    assert.match(r.problem, expected, label);
  }
});

test('readRegistry: two projects may each have an item of the same name', (t) => {
  const projects = [project('a', [root], { items: [entry()] }), project('b', [`${root}-2`], { items: [entry()] })];
  assert.deepEqual(read(t, registry(projects)), { projects });
});

test('readRegistry: a store that is no text path is a problem and nothing is thrown', () => {
  for (const store of [undefined, null, 3, {}, ['a']]) assert.deepEqual(Object.keys(readRegistry(store)), ['problem'], String(store));
});

test('readRegistry: a registry that is a link, or cannot be read, is a problem and nothing is thrown', (t) => {
  const linked = scratch(t);
  link(scratch(t), path.join(linked, 'registry.json'));
  assert.match(readRegistry(linked).problem, /link/);
  const unreadable = scratch(t);
  folder(unreadable, 'registry.json');
  assert.deepEqual(Object.keys(readRegistry(unreadable)), ['problem']);
});

test('readRegistry: a key outside the form, at any level, is a problem that names it on one short line', (t) => {
  const cases = {
    'top level': [{ version: 1, projects: [], note: 'x' }, /: note$/],
    'in a project': [registry([project('a', [root], { gitDir: [] })]), /projects\[0\]: gitDir$/],
    'in an item': [registry([project('a', [root], { items: [entry({ timeout: 5 })] })]), /projects\[0\]\.items\[0\]: timeout$/],
    'a key with line breaks': [{ version: 1, projects: [], 'a\r\n\tb\u2028c\u0007d': 1 }, /: a b c d$/],
    'a long key': [{ version: 1, projects: [], [`${'k'.repeat(40)}tail`]: 1 }, /: k{40}$/],
    'the name of an object member': ['{"version":1,"projects":[],"__proto__":{}}', /: __proto__$/],
  };
  for (const [label, [content, expected]] of Object.entries(cases)) {
    const r = read(t, content);
    assert.deepEqual(Object.keys(r), ['problem'], label);
    assert.match(r.problem, /^[^\r\n\u2028\u0007]+$/, label);
    assert.match(r.problem, expected, label);
  }
});

test('readRegistry and projectOf: a share path names a server and a share; without both it is no absolute path', onlyWindows, (t) => {
  const bare = ['//foo', '///foo/bar', '\\\\foo', '//foo/', '\\\\'];
  for (const at of bare) {
    for (const content of [registry([project('a', [at])]), registry([project('a', [root], { gitDirs: [at] })])]) {
      assert.match(read(t, content).problem ?? 'read', /at projects\[0\]\.(roots|gitDirs)$/, at);
    }
    const io = shareFiles({});
    assert.deepEqual(projectOf(at, [project('a', ['C:/'])], io), NONE, at);
    assert.deepEqual(io.calls, [], `nothing is looked at for ${at}`);
  }
  const full = ['\\\\wsl.localhost\\Ubuntu\\home', '//wsl$/Ubuntu/x', '\\\\?\\C:\\x'];
  const projects = [project('a', full, { gitDirs: full })];
  assert.deepEqual(read(t, registry(projects)), { projects });
});

// ---- the common git folder ----

test('commonDirOf: the root of a repository and a subfolder give its .git folder', (t) => {
  const repo = makeRepo(path.join(scratch(t), 'repo'));
  for (const dir of [repo, folder(repo, 'a', 'b')]) assert.equal(pathKey(commonDirOf(dir)), pathKey(path.join(repo, '.git')), dir);
});

test('commonDirOf: a worktree gives the .git folder of its repository', (t) => {
  const dir = scratch(t);
  const repo = makeRepo(path.join(dir, 'repo'));
  const wt = addWorktree(repo, path.join(dir, 'elsewhere', 'wt'));
  for (const at of [wt, folder(wt, 'sub')]) assert.equal(pathKey(commonDirOf(at)), pathKey(path.join(repo, '.git')), at);
});

test('commonDirOf: a worktree with relative paths in both files gives it too', (t) => {
  const dir = scratch(t);
  const repo = makeRepo(path.join(dir, 'repo'));
  const wt = path.join(dir, 'elsewhere', 'rel');
  const added = runGit(repo, 'worktree', 'add', '-q', '--detach', '--relative-paths', wt);
  if (added.status !== 0 && /unknown option/.test(added.stderr)) return t.skip('the installed git has no `worktree add --relative-paths`');
  assert.equal(added.status, 0, added.stderr);
  assert.match(fs.readFileSync(path.join(wt, '.git'), 'utf8'), /^gitdir: \.\./, 'the fixture has a relative gitdir');
  assert.equal(pathKey(commonDirOf(wt)), pathKey(path.join(repo, '.git')));
});

test('commonDirOf: a folder with no repository gives null, as does a path that is not absolute', (t) => {
  assert.equal(commonDirOf(folder(scratch(t), 'plain')), null);
  for (const dir of ['', '.', 'repo', undefined, null]) assert.equal(commonDirOf(dir), null, String(dir));
});

test('commonDirOf: a .git file that its git folder does not name back gives null', (t) => {
  const dir = scratch(t);
  const repo = makeRepo(path.join(dir, 'repo'));
  addWorktree(repo, path.join(dir, 'wt'));
  const submodule = makeRepo(path.join(dir, 'outer'));
  gitIn(submodule, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', repo, 'inner');
  assert.equal(commonDirOf(path.join(submodule, 'inner')), null, 'a submodule');
  const forged = {
    'the git folder of another repository': `gitdir: ${path.join(repo, '.git')}\n`,
    'the git folder of a worktree that lives elsewhere': `gitdir: ${path.join(repo, '.git', 'worktrees', 'wt')}\n`,
    'a relative way to it': 'gitdir: ../repo/.git/worktrees/wt\n',
    'a folder that does not exist': `gitdir: ${path.join(dir, 'gone')}\n`,
    'no gitdir line': 'hello\n',
  };
  for (const [label, content] of Object.entries(forged)) {
    const at = folder(dir, 'forged');
    write(path.join(at, '.git'), content);
    assert.equal(commonDirOf(at), null, label);
  }
});

test('commonDirOf: a worktree git folder without a commondir file gives null', (t) => {
  const dir = scratch(t);
  const repo = makeRepo(path.join(dir, 'repo'));
  const wt = addWorktree(repo, path.join(dir, 'wt'));
  fs.rmSync(path.join(repo, '.git', 'worktrees', 'wt', 'commondir'));
  assert.equal(commonDirOf(wt), null);
});

test('commonDirOf: a .git, gitdir or commondir file over 4 KB gives null', (t) => {
  const dir = scratch(t);
  const repo = makeRepo(path.join(dir, 'repo'));
  const wt = addWorktree(repo, path.join(dir, 'wt'));
  const gitDir = path.join(repo, '.git', 'worktrees', 'wt');
  // Each padded line still names the same place, so only the size can reject it.
  const pad = '/.'.repeat(2100);
  const padded = {
    [path.join(wt, '.git')]: `gitdir: ${gitDir}${pad}\n`,
    [path.join(gitDir, 'gitdir')]: `${wt}${pad}/.git\n`,
    [path.join(gitDir, 'commondir')]: `../..${pad}\n`,
  };
  for (const [file, long] of Object.entries(padded)) {
    const content = fs.readFileSync(file, 'utf8');
    fs.rmSync(file); // git hides or locks some of these; a fresh file is writable
    fs.writeFileSync(file, long);
    assert.equal(commonDirOf(wt), null, file);
    fs.writeFileSync(file, content);
    assert.notEqual(commonDirOf(wt), null, `${file} restored`);
  }
});

test('commonDirOf and projectOf: a folder that cannot be looked at gives nothing and throws nothing', () => {
  const at = path.join(os.tmpdir(), 'kaizen\0bad'); // every file call on it fails, and not with 'not found'
  assert.equal(commonDirOf(at), null);
  assert.deepEqual(projectOf(at, [project('a', [root])]), NONE);
});

test('commonDirOf: the git folder of a worktree lies directly in the worktrees folder of the common one', (t) => {
  const dir = scratch(t);
  const repo = makeRepo(path.join(dir, 'repo'));
  const wt = addWorktree(repo, path.join(dir, 'wt'));
  const common = path.join(repo, '.git');
  const a = project('a', [repo], { gitDirs: [common] });
  // Each git folder names its .git file back, so only its place can reject it.
  const forged = path.join(dir, 'forged');
  const places = {
    'held by the foreign folder itself': path.join(forged, 'x'),
    'in a worktrees folder of its own': path.join(forged, 'worktrees', 'x'),
    'deeper than the worktrees folder': path.join(common, 'worktrees', 'wt', 'deeper'),
  };
  for (const [label, gitDir] of Object.entries(places)) {
    write(path.join(forged, '.git'), `gitdir: ${gitDir}\n`);
    write(path.join(gitDir, 'gitdir'), `${path.join(forged, '.git')}\n`);
    write(path.join(gitDir, 'commondir'), `${common}\n`);
    assert.equal(commonDirOf(forged), null, label);
    assert.deepEqual(projectOf(forged, [a]), NONE, label);
  }
  // A .git file that reaches the repository through a link.
  const alias = path.join(dir, 'alias');
  link(repo, alias);
  fs.rmSync(path.join(wt, '.git')); // git hides it, and a hidden file cannot be overwritten on Windows
  write(path.join(wt, '.git'), `gitdir: ${path.join(alias, '.git', 'worktrees', 'wt')}\n`);
  write(path.join(common, 'worktrees', 'wt', 'commondir'), `${common}\n`);
  assert.deepEqual(projectOf(wt, [a]), NONE, 'a session takes the path as written');
  assert.equal(pathKey(commonDirOf(wt)), pathKey(common), 'with no recorded gitDirs the file is followed');
});

test('commonDirOf: a .git that is a link gives null, and the folders above are not asked', (t) => {
  const dir = scratch(t);
  const repo = makeRepo(path.join(dir, 'repo'));
  const above = makeRepo(path.join(dir, 'above'));
  const gitDirs = [path.join(repo, '.git'), path.join(above, '.git')];
  const a = project('a', [path.join(dir, 'nowhere')], { gitDirs });
  for (const [label, target] of [['to another repository', path.join(repo, '.git')], ['to nothing', path.join(dir, 'gone')]]) {
    const at = folder(above, label);
    link(target, path.join(at, '.git'));
    for (const session of [at, folder(at, 'sub')]) {
      assert.equal(commonDirOf(session), null, label);
      assert.deepEqual(projectOf(session, [a]), NONE, label);
    }
  }
});

// A stand-in for the file reads, so a case on the share needs no distribution. `files` maps a share path to its text, or to null for a folder.
function shareFiles(files, real = (p) => p) {
  const at = new Map(Object.entries(files).map(([p, text]) => [pathKey(path.resolve(p)), text]));
  const calls = [];
  const asked = (p) => { calls.push(path.resolve(p)); return pathKey(p); };
  return {
    calls,
    real: (p) => { asked(p); return real(p); },
    kind: (p) => { const key = asked(p); return !at.has(key) ? null : at.get(key) === null ? 'dir' : 'file'; },
    read: (p) => at.get(asked(p)) ?? null,
  };
}
const SHARE = '//wsl.localhost/Kz-Fake';
const linuxWorktree = shareFiles({
  [`${SHARE}/work/tree/.git`]: 'gitdir: /home/repo/.git/worktrees/tree\n',
  [`${SHARE}/home/repo/.git/worktrees/tree/gitdir`]: '/work/tree/.git\n',
  [`${SHARE}/home/repo/.git/worktrees/tree/commondir`]: '../..\n',
});

test('commonDirOf: a Linux path read on the share is taken on the share the folder was named with', onlyWindows, () => {
  for (const share of [SHARE, '//wsl$/kz-fake']) {
    const found = commonDirOf(`${share}/work/tree/sub`, linuxWorktree);
    assert.equal(found, path.resolve(`${share}/home/repo/.git`), share);
  }
});

// ---- the session's project ----

test('projectOf: a root and a subfolder give the project, with or without a repository', (t) => {
  const dir = scratch(t);
  const a = project('a', [folder(dir, 'plain')]);
  const b = project('b', [makeRepo(path.join(dir, 'repo'))]);
  for (const [p, at] of [[a, a.roots[0]], [a, folder(a.roots[0], 'x', 'y')], [b, b.roots[0]], [b, folder(b.roots[0], 'x')]]) {
    assert.deepEqual(projectOf(at, [a, b]), { project: p, by: 'root' }, at);
  }
});

test('projectOf: a worktree outside every root is found by the common git folder, and a root wins over it', (t) => {
  const dir = scratch(t);
  const repo = makeRepo(path.join(dir, 'repo'));
  const wt = addWorktree(repo, path.join(dir, 'other', 'wt'));
  const a = project('a', [repo], { gitDirs: [path.join(repo, '.git')] });
  assert.deepEqual(projectOf(wt, [a]), { project: a, by: 'git' });
  assert.deepEqual(projectOf(folder(wt, 'sub'), [a]), { project: a, by: 'git' });
  const b = project('b', [path.join(dir, 'other')]);
  assert.deepEqual(projectOf(wt, [a, b]), { project: b, by: 'root' });
});

test('projectOf: nested roots of two projects give the most specific one, in either order', (t) => {
  const dir = scratch(t);
  const outer = project('outer', [folder(dir, 'w')]);
  const inner = project('inner', [folder(dir, 'w', 'deep', 'in')]);
  for (const projects of [[outer, inner], [inner, outer]]) {
    assert.deepEqual(projectOf(folder(inner.roots[0], 'x'), projects), { project: inner, by: 'root' });
    assert.deepEqual(projectOf(folder(dir, 'w', 'deep'), projects), { project: outer, by: 'root' });
  }
});

test('projectOf: a folder outside every root has no project, also when its name only starts like a root', (t) => {
  const x = path.resolve('/x'); // with the drive on Windows
  const a = project('a', [path.join(x, 'repo')]);
  for (const at of [path.join(x, 'repo2'), x, path.join(x, 'y', 'repo'), scratch(t)]) assert.deepEqual(projectOf(at, [a]), NONE, at);
  assert.deepEqual(projectOf(path.join(x, 'repo', 'sub'), [a]), { project: a, by: 'root' });
  assert.deepEqual(projectOf(path.join(x, 'repo') + path.sep, [a]), { project: a, by: 'root' });
  assert.deepEqual(projectOf(path.join(x, 'repo', 'sub'), []), NONE);
});

test('projectOf: an empty, relative or missing session folder gives no project', () => {
  const a = project('a', [process.cwd()]);
  for (const at of ['', '.', 'sub', undefined, null]) assert.deepEqual(projectOf(at, [a]), NONE, String(at));
});

test('projectOf: two projects that match equally well are ambiguous, by root or by common folder', (t) => {
  const dir = scratch(t);
  const repo = makeRepo(path.join(dir, 'repo'));
  const wt = addWorktree(repo, path.join(dir, 'wt'));
  const gitDirs = [path.join(repo, '.git')];
  const projects = [project('a', [repo], { gitDirs }), project('b', [repo], { gitDirs }), project('c', [dir])];
  assert.deepEqual(projectOf(repo, projects), { project: null, ambiguous: ['a', 'b'] });
  assert.deepEqual(projectOf(wt, projects.slice(0, 2)), { project: null, ambiguous: ['a', 'b'] });
  const twice = project('d', [repo, repo]);
  assert.deepEqual(projectOf(repo, [twice]), { project: twice, by: 'root' });
});

test('projectOf: a link is resolved to its real folder, in the session path and in a root', (t) => {
  const dir = scratch(t);
  const real = folder(dir, 'real');
  const outside = folder(dir, 'outside');
  link(real, path.join(dir, 'alias'));
  link(outside, path.join(real, 'out'));
  const a = project('a', [real]);
  const b = project('b', [path.join(dir, 'alias')]);
  assert.deepEqual(projectOf(path.join(dir, 'alias'), [a]), { project: a, by: 'root' });
  assert.deepEqual(projectOf(real, [b]), { project: b, by: 'root' });
  assert.deepEqual(projectOf(path.join(real, 'out'), [a]), NONE, 'a link that leads out of the root');
});

test('projectOf: a .git file that points at the git folder of another project gives no project', (t) => {
  const dir = scratch(t);
  const repo = makeRepo(path.join(dir, 'repo'));
  addWorktree(repo, path.join(dir, 'wt'));
  const a = project('a', [repo], { gitDirs: [path.join(repo, '.git')] });
  for (const target of [path.join(repo, '.git'), path.join(repo, '.git', 'worktrees', 'wt')]) {
    write(path.join(dir, 'forged', '.git'), `gitdir: ${target}\n`);
    assert.deepEqual(projectOf(path.join(dir, 'forged'), [a]), NONE, target);
  }
});

test('projectOf: the two share hosts and both letter cases of the distribution name one folder', onlyWindows, () => {
  const a = project('a', [`${SHARE}/home/me/Work`]);
  const io = shareFiles({});
  for (const at of ['\\\\wsl.localhost\\kz-fake\\home\\me\\Work', '//wsl$/KZ-FAKE/home/me/Work/sub', '\\\\wsl$\\Kz-Fake\\home\\me\\Work\\']) {
    assert.deepEqual(projectOf(at, [a], io), { project: a, by: 'root' }, at);
  }
  assert.deepEqual(projectOf('//wsl.localhost/Other/home/me/Work', [a], io), NONE);
});

test('projectOf: Linux folders that differ only in letter case are two projects, Windows ones are one', onlyWindows, (t) => {
  const upper = project('upper', [`${SHARE}/x/Repo`]);
  const lower = project('lower', [`${SHARE}/x/repo`]);
  const io = shareFiles({});
  assert.deepEqual(projectOf(`${SHARE}/x/Repo/a`, [upper, lower], io), { project: upper, by: 'root' });
  assert.deepEqual(projectOf(`${SHARE}/x/repo/a`, [upper, lower], io), { project: lower, by: 'root' });
  assert.deepEqual(projectOf(`${SHARE}/x/REPO`, [upper, lower], io), NONE);
  const dir = folder(scratch(t), 'Work');
  const win = project('win', [dir.toUpperCase()]);
  assert.deepEqual(projectOf(dir.toLowerCase().replaceAll('\\', '/'), [win]), { project: win, by: 'root' });
});

test('projectOf: a Linux worktree outside every root is found by the common git folder', onlyWindows, () => {
  const a = project('a', [`${SHARE}/home/repo`], { gitDirs: ['\\\\wsl$\\kz-fake\\home\\repo\\.git'] });
  assert.deepEqual(projectOf(`${SHARE}/work/tree`, [a], linuxWorktree), { project: a, by: 'git' });
});

// ---- names, volumes and what a .git file may make the module touch ----

test('projectOf: only A to Z is folded, so a folder that a wider fold would join with a root is another folder', onlyWindows, (t) => {
  const dir = scratch(t);
  const repo = makeRepo(path.join(dir, 'kaizen'));
  const twin = makeRepo(path.join(dir, '\u212Aaizen')); // the Kelvin sign, which lower-cases to k
  assert.notEqual(fs.statSync(repo, { bigint: true }).ino, fs.statSync(twin, { bigint: true }).ino, 'two folders on this disk');
  const gitDirs = [path.join(repo, '.git')];
  assert.deepEqual(projectOf(folder(twin, 'sub'), [project('a', [repo], { gitDirs })]), NONE, 'by root');
  assert.deepEqual(projectOf(twin, [project('b', [path.join(dir, 'none')], { gitDirs })]), NONE, 'by common folder');
  const own = project('c', [folder(dir, 'Caf\u00e9')]);
  assert.deepEqual(projectOf(path.join(dir, 'CAF\u00c9'), [own]), { project: own, by: 'root' }, 'the real path gives the case of other letters');
});

test('projectOf: a whole distribution as a root holds everything in it, under either host', onlyWindows, () => {
  const io = shareFiles({});
  for (const written of ['\\\\wsl$\\Kz-Fake', '//wsl.localhost/kz-fake/']) {
    const a = project('a', [written]);
    for (const at of ['//wsl.localhost/Kz-Fake/home/me', '//wsl$/KZ-FAKE', '\\\\wsl.localhost\\kz-fake\\']) {
      assert.deepEqual(projectOf(at, [a], io), { project: a, by: 'root' }, `${written} ${at}`);
    }
    assert.deepEqual(projectOf('//wsl.localhost/Other/home', [a], io), NONE);
  }
});

test('a recorded file name with a NUL is refused, and the two lists of files are compared name by name', (t) => {
  const r = read(t, registry([project('a', [root], { items: [entry({ files: ['a\0b'] })] })]));
  assert.match(r.problem ?? 'accepted', /items\[0\]\.files$/);
  const store = scratch(t);
  const dir = path.join(store, 'proj', 'scripts', 'x');
  write(path.join(dir, 'a'), '1');
  write(path.join(dir, 'b'), '2');
  const item = skill({ name: 'x', type: 'script', files: ['a\0b'], digest: folderDigest(dir) });
  assert.equal(itemState(store, 'proj', item), 'changed');
});

test('a path is absolute only with a drive or a share on Windows, and never with a NUL', onlyWindows, (t) => {
  const repo = makeRepo(path.join(scratch(t), 'repo'));
  const a = project('a', [repo]);
  const noDrive = repo.slice(2); // read on the drive of the process, which holds the scratch folder too
  for (const at of [noDrive, noDrive.replaceAll('\\', '/'), `${repo.slice(0, 2)}repo`, `${repo}\0`]) {
    assert.deepEqual(projectOf(at, [a]), NONE, JSON.stringify(at));
    assert.equal(commonDirOf(at), null, JSON.stringify(at));
  }
  for (const bad of ['\\foo\\bar', '/home/me/work', 'C:work', 'C:\\a\0b']) {
    for (const [key, more] of [['roots', { roots: [bad] }], ['gitDirs', { gitDirs: [bad] }]]) {
      const r = read(t, registry([project('a', [root], more)]));
      assert.match(r.problem ?? 'accepted', new RegExp(`${key}$`), JSON.stringify(bad));
    }
  }
});

test('projectOf: a session folder that is gone takes the real path of its nearest parent', (t) => {
  const dir = scratch(t);
  const a = project('a', [folder(dir, 'a')]);
  const b = project('b', [folder(dir, 'b')]);
  link(b.roots[0], path.join(a.roots[0], 'there'));
  assert.deepEqual(projectOf(path.join(a.roots[0], 'there', 'gone', 'deeper'), [a, b]), { project: b, by: 'root' });
  assert.deepEqual(projectOf(path.join(a.roots[0], 'gone'), [a, b]), { project: a, by: 'root' });
});

test('projectOf: a session path that is there and does not resolve, or fails for another reason, gives no project', (t) => {
  const dir = scratch(t);
  const repo = makeRepo(path.join(dir, 'repo'));
  const a = project('a', [repo], { gitDirs: [path.join(repo, '.git')] });
  link(path.join(dir, 'removed'), path.join(repo, 'dangling'));
  for (const at of [path.join(repo, 'dangling'), path.join(repo, 'dangling', 'sub')]) {
    assert.deepEqual(projectOf(at, [a]), NONE, at);
    assert.equal(commonDirOf(at), null, at);
  }
  t.mock.method(fs.realpathSync, 'native', () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); });
  assert.deepEqual(projectOf(repo, [a]), NONE, 'an error other than not found');
});

test('projectOf: a missing folder named with the long-path prefix is found by its root', onlyWindows, (t) => {
  const a = project('a', [folder(scratch(t), 'a')]);
  assert.deepEqual(projectOf(`\\\\?\\${path.join(a.roots[0], 'gone')}`, [a]), { project: a, by: 'root' });
});

test('projectOf: a root or a gitDir on another volume than the session folder is never touched', onlyWindows, () => {
  const away = ['D:\\other', '\\\\files.example\\s\\x', '\\\\wsl.localhost\\Kz-Fake\\home\\other'];
  const a = project('a', away, { gitDirs: away.map((r) => `${r}\\.git`) });
  const b = project('b', ['C:\\w']);
  const io = shareFiles({ 'C:\\w\\here\\.git': null });
  assert.deepEqual(projectOf('C:\\w\\here', [a, b], io), { project: b, by: 'root' });
  assert.deepEqual(projectOf('C:\\w\\here', [a], io), NONE, 'by common folder');
  assert.deepEqual(io.calls.filter((p) => !/^c:/i.test(p)), []);
  const share = shareFiles({});
  assert.deepEqual(projectOf('//wsl$/Kz-Fake/home/me', [b, project('c', ['//wsl.localhost/Other/home'])], share), NONE);
  assert.deepEqual(share.calls.filter((p) => !/^\\\\wsl(\$|\.localhost)\\kz-fake\\/i.test(p)), []);
  // The volume of the session folder counts as named and as real.
  const mapped = shareFiles({}, (p) => p.replace(/^C:\\link/i, 'D:\\target'));
  const d = project('d', ['D:\\target']);
  assert.deepEqual(projectOf('C:\\link\\sub', [d], mapped), { project: d, by: 'root' });
});

test('projectOf: a gitDir on another volume is touched only when the .git file of the session names its worktrees', onlyWindows, () => {
  for (const repo of ['D:\\repo\\.git', '\\\\wsl.localhost\\Kz-Fake\\home\\repo\\.git']) {
    const held = `${repo}\\worktrees\\wt`;
    const files = {
      'C:\\w\\wt\\.git': `gitdir: ${held}\n`,
      [`${held}\\gitdir`]: 'C:\\w\\wt\\.git\n',
      [`${held}\\commondir`]: '../..\n',
      'C:\\w\\plain\\.git': null,
      'C:\\w\\other\\.git': 'gitdir: C:\\elsewhere\\worktrees\\wt\n',
    };
    const a = project('a', ['E:\\none'], { gitDirs: ['F:\\second\\.git', repo] });
    const away = (io, volume) => io.calls.filter((p) => p.toLowerCase().startsWith(volume.toLowerCase()));
    const io = shareFiles(files);
    assert.deepEqual(projectOf('C:\\w\\wt\\sub', [a], io), { project: a, by: 'git' }, repo);
    assert.deepEqual([...away(io, 'E:'), ...away(io, 'F:')], [], 'the root and the gitDir the file does not name');
    // A .git folder of its own tree, a .git file that names another place, and no .git at all.
    for (const session of ['C:\\w\\plain', 'C:\\w\\other', 'C:\\w\\bare']) {
      const quiet = shareFiles(files);
      assert.deepEqual(projectOf(session, [a], quiet), NONE, session);
      assert.deepEqual(away(quiet, path.parse(repo).root), [], `${session} ${repo}`);
    }
  }
});

// Paths that exist only in the stand-in.
const VIRTUAL = path.join(os.tmpdir(), 'kaizen-virtual');
const REPO_GIT = path.join(VIRTUAL, 'repo', '.git');
const FOREIGN = path.join(VIRTUAL, 'foreign');
const recorded = () => project('a', [path.join(VIRTUAL, 'repo')], { gitDirs: [REPO_GIT] });

test('projectOf: a .git file is followed only into the worktrees folder of a recorded gitDir, before anything it names is touched', () => {
  const a = recorded();
  const named = ['x', path.join(VIRTUAL, 'other', '.git', 'worktrees', 'w'), REPO_GIT, path.join(REPO_GIT, 'worktrees', 'w', 'deeper')];
  for (const gitdir of named) {
    const io = shareFiles({ [path.join(FOREIGN, '.git')]: `gitdir: ${gitdir}\n` });
    assert.deepEqual(projectOf(FOREIGN, [a], io), NONE, gitdir);
    const target = pathKey(path.resolve(FOREIGN, gitdir));
    assert.deepEqual(io.calls.filter((p) => pathKey(p).startsWith(target)), [], gitdir);
  }
  const worktree = path.join(REPO_GIT, 'worktrees', 'w');
  const io = shareFiles({
    [path.join(FOREIGN, '.git')]: `gitdir: ${worktree}\n`,
    [path.join(worktree, 'gitdir')]: `${path.join(FOREIGN, '.git')}\n`,
    [path.join(worktree, 'commondir')]: '../..\n',
  });
  assert.deepEqual(projectOf(FOREIGN, [a], io), { project: a, by: 'git' }, 'a worktree of the recorded repository');
});

test('projectOf: no server named by gitdir, by the back name or by commondir is contacted', () => {
  const own = path.join(FOREIGN, 'x');
  const cases = {
    gitdir: { [path.join(FOREIGN, '.git')]: 'gitdir: //files.example/s/x\n' },
    'back name': { [path.join(FOREIGN, '.git')]: 'gitdir: x\n', [path.join(own, 'gitdir')]: '//files.example/s/b/.git\n' },
    commondir: { [path.join(FOREIGN, '.git')]: 'gitdir: x\n', [path.join(own, 'gitdir')]: `${path.join(FOREIGN, '.git')}\n`, [path.join(own, 'commondir')]: '//files.example/s/c\n' },
  };
  for (const [label, files] of Object.entries(cases)) {
    const io = shareFiles(files);
    assert.deepEqual(projectOf(FOREIGN, [recorded()], io), NONE, label);
    assert.deepEqual(io.calls.filter((p) => /files\.example/i.test(p)), [], label);
  }
});

test('commonDirOf: a git file is opened only when it holds 1 to 4096 bytes, and no more than that is read', (t) => {
  const dir = scratch(t);
  const repo = makeRepo(path.join(dir, 'repo'));
  const wt = addWorktree(repo, path.join(dir, 'wt'));
  const dotGit = path.join(wt, '.git');
  const common = pathKey(path.join(repo, '.git'));
  const line = `gitdir: ${path.join(repo, '.git', 'worktrees', 'wt')}`;
  // A line of exactly that many bytes that still names the same folder.
  const sized = (bytes) => {
    const need = bytes - Buffer.byteLength(line) - 1;
    return `${line}${'/.'.repeat(Math.floor(need / 2))}${need % 2 ? '\r' : ''}\n`;
  };
  const put = (content) => { fs.rmSync(dotGit); fs.writeFileSync(dotGit, content); };
  const opened = [];
  for (const name of ['openSync', 'readFileSync']) {
    const real = fs[name];
    t.mock.method(fs, name, (p, ...rest) => { if (typeof p === 'string') opened.push(pathKey(p)); return real(p, ...rest); });
  }
  for (const [label, content] of [['empty, as a pipe on the share shows', ''], ['one byte over the limit', sized(4097)]]) {
    put(content);
    opened.length = 0;
    assert.equal(commonDirOf(wt), null, label);
    assert.ok(!opened.includes(pathKey(dotGit)), `${label}: not opened`);
  }
  put(sized(4096));
  assert.equal(pathKey(commonDirOf(wt)), common, 'at the limit');
  // The size asked before the file is opened may be old: what counts is the open file.
  const stat = fs.statSync;
  t.mock.method(fs, 'statSync', (p, ...rest) => {
    const found = stat(p, ...rest);
    if (found && pathKey(String(p)) === pathKey(dotGit)) found.size = 100;
    return found;
  });
  put(sized(100000));
  assert.equal(commonDirOf(wt), null, 'grown past the limit');
});

test('projectOf: very long lists from the registry do not overflow the stack', () => {
  const io = { real: (p) => p, kind: () => null, read: () => null };
  const many = 200000;
  const a = project('a', Array(many).fill(root));
  assert.deepEqual(projectOf(root, [a], io), { project: a, by: 'root' });
  const projects = Array.from({ length: many }, (_, i) => project(`p${i}`, [`${root}-x`]));
  assert.deepEqual(projectOf(root, projects, io), NONE);
});

test('the git fixtures ignore the GIT_ variables of the caller', (t) => {
  const dir = scratch(t);
  const victim = path.join(dir, 'victim');
  folder(victim);
  gitIn(victim, 'init', '-q');
  const before = process.env.GIT_DIR;
  process.env.GIT_DIR = path.join(victim, '.git');
  let repo;
  try { repo = makeRepo(path.join(dir, 'repo')); } finally {
    if (before === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = before;
  }
  assert.ok(fs.existsSync(path.join(repo, '.git')), 'the repository was made in its own folder');
  assert.equal(runGit(dir, '--git-dir', path.join(victim, '.git'), 'rev-list', '--all', '--count').stdout.trim(), '0', 'commits in the other repository');
});

// A worktree of a repository that is recorded only by its common git folder.
function worktreeOnly(t) {
  const dir = scratch(t);
  const repo = makeRepo(path.join(dir, 'repo'));
  const wt = addWorktree(repo, path.join(dir, 'wt'));
  const a = project('a', [path.join(dir, 'none')], { gitDirs: [path.join(repo, '.git')] });
  return { dir, repo, wt, a };
}

test('projectOf: a link in a worktree that leads outside every repository gives no project', (t) => {
  const { dir, wt, a } = worktreeOnly(t);
  link(folder(dir, 'outside'), path.join(wt, 'out'));
  assert.deepEqual(projectOf(wt, [a]), { project: a, by: 'git' });
  assert.deepEqual(projectOf(path.join(wt, 'out'), [a]), NONE);
});

test('projectOf: a project without gitDirs owns no worktree', (t) => {
  const { dir, wt, a } = worktreeOnly(t);
  const z = project('z', [path.join(dir, 'none')]);
  assert.deepEqual(projectOf(wt, [z]), NONE);
  assert.deepEqual(projectOf(wt, [a, z]), { project: a, by: 'git' }, 'nor beside the project that records the repository');
});

test('projectOf: every recorded gitDir counts, not only the first', (t) => {
  const { dir, wt, a } = worktreeOnly(t);
  const two = { ...a, gitDirs: [path.join(dir, 'other', '.git'), ...a.gitDirs] };
  assert.deepEqual(projectOf(wt, [two]), { project: two, by: 'git' });
});

test('projectOf: a .git that cannot be looked at does not fall back to the repository above', (t) => {
  const { repo, a } = worktreeOnly(t);
  const at = folder(repo, 'in');
  const stat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (p, ...rest) => {
    if (pathKey(String(p)) === pathKey(path.join(at, '.git'))) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return stat(p, ...rest);
  });
  assert.equal(commonDirOf(at), null);
  assert.deepEqual(projectOf(at, [a]), NONE);
});

test('projectOf: a root that is a whole drive holds what is on it', onlyWindows, () => {
  const a = project('a', ['C:/']);
  assert.deepEqual(projectOf('C:\\w\\here', [a], shareFiles({})), { project: a, by: 'root' });
});

// ---- the items ----

// A store with one recorded hook of two files.
function stored(t) {
  const store = scratch(t);
  const item = entry({ files: ['lib/help.mjs', 'run.mjs'] });
  const dir = path.join(store, 'proj', 'hooks', 'lint');
  write(path.join(dir, 'run.mjs'), 'run\n');
  write(path.join(dir, 'lib', 'help.mjs'), 'help\n');
  item.digest = folderDigest(dir);
  return { store, item, dir };
}

test('itemDir is the folder of the item under its project and type', () => {
  for (const type of ['hook', 'script', 'skill']) assert.equal(itemDir('store', 'proj', entry({ type })), path.join('store', 'proj', `${type}s`, 'lint'));
});

test('itemState: the recorded files with the recorded content are ok, also when the store itself is reached through a link', (t) => {
  const { store, item } = stored(t);
  assert.equal(itemState(store, 'proj', item), 'ok');
  assert.equal(itemState(store, 'proj', { ...item, files: [...item.files].reverse() }), 'ok');
  const alias = path.join(scratch(t), 'store');
  link(store, alias);
  assert.equal(itemState(alias, 'proj', item), 'ok');
});

test('itemState: no folder is missing', (t) => {
  const { store, item, dir } = stored(t);
  assert.equal(itemState(store, 'other', item), 'missing');
  fs.rmSync(dir, { recursive: true });
  assert.equal(itemState(store, 'proj', item), 'missing');
  fs.writeFileSync(dir, 'a file, not a folder');
  assert.equal(itemState(store, 'proj', item), 'missing');
});

test('itemState: a changed, added or removed file is changed', (t) => {
  const cases = {
    'a changed file': (dir) => fs.writeFileSync(path.join(dir, 'lib', 'help.mjs'), 'other\n'),
    'an added file': (dir) => write(path.join(dir, 'more.mjs'), ''),
    'an added file in a .git folder': (dir) => write(path.join(dir, '.git', 'more.mjs'), 'x'),
    'a removed file': (dir) => fs.rmSync(path.join(dir, 'run.mjs')),
    'a renamed file': (dir) => fs.renameSync(path.join(dir, 'run.mjs'), path.join(dir, 'go.mjs')),
  };
  for (const [label, change] of Object.entries(cases)) {
    const { store, item, dir } = stored(t);
    change(dir);
    assert.equal(itemState(store, 'proj', item), 'changed', label);
  }
  const { store, item } = stored(t);
  assert.equal(itemState(store, 'proj', { ...item, files: ['run.mjs'] }), 'changed', 'a list that differs from the folder');
});

test('itemState: an item folder that holds anything named .git is changed, at any depth and in any letter case', (t) => {
  const cases = {
    'a folder': (dir) => folder(dir, '.git'),
    'a file deeper down': (dir) => write(path.join(dir, 'lib', '.git'), 'x'),
    'a folder in capitals': (dir) => folder(dir, 'lib', '.GIT'),
    'a link': (dir) => link(scratch(t), path.join(dir, '.Git')),
  };
  for (const [label, add] of Object.entries(cases)) {
    const { store, item, dir } = stored(t);
    add(dir);
    // Recorded as the folder now is, so only the name can be the reason.
    const now = { ...item, digest: folderDigest(dir), files: label === 'a file deeper down' ? [...item.files, 'lib/.git'] : item.files };
    assert.equal(itemState(store, 'proj', now), 'changed', label);
  }
});

test('itemState: a link as the folder, inside it or above it below the store is link', (t) => {
  // Each link leads to an identical copy of what it replaces, so only the link itself can be the reason.
  const swap = (at, t2) => {
    const away = path.join(scratch(t2), 'moved');
    fs.renameSync(at, away);
    link(away, at);
  };
  const cases = {
    'the item folder': ({ dir }) => swap(dir, t),
    'a folder in it': ({ dir }) => swap(path.join(dir, 'lib'), t),
    'an added link': ({ dir }) => link(scratch(t), path.join(dir, 'extra')),
    'the type folder': ({ dir }) => swap(path.dirname(dir), t),
    'the project folder': ({ store }) => swap(path.join(store, 'proj'), t),
  };
  for (const [label, change] of Object.entries(cases)) {
    const fixture = stored(t);
    change(fixture);
    assert.equal(itemState(fixture.store, 'proj', fixture.item), 'link', label);
  }
});

test('itemState: nested folders, a name beside a folder of the same start, and a wrong name in a list of the same length', (t) => {
  const store = scratch(t);
  const dir = path.join(store, 'proj', 'skills', 'notes');
  const files = ['bin.sh', 'bin/r.mjs', 'x/y/z.mjs'];
  for (const file of files) write(path.join(dir, file), file);
  const item = skill({ files, digest: folderDigest(dir) });
  assert.equal(itemState(store, 'proj', item), 'ok');
  assert.equal(itemState(store, 'proj', { ...item, files: ['bin.sh', 'bin/r.mjs', 'x/y/other.mjs'] }), 'changed');
});

test('itemState: a store that cannot be looked at is changed and nothing is thrown', () => {
  assert.equal(itemState(path.join(os.tmpdir(), 'kaizen\0bad'), 'proj', entry()), 'changed');
});

test('gitAbove: the folder at the store or above it that holds a .git, as named and as it really lies, or null', (t) => {
  const dir = scratch(t);
  const store = folder(dir, 'home', '.claude', 'kaizen', 'projects');
  assert.equal(gitAbove(store), null);
  assert.equal(gitAbove(path.join(dir, 'not', 'there')), null);
  // At the store itself, and a .git file counts like a folder.
  write(path.join(store, '.git'), 'gitdir: x\n');
  assert.equal(gitAbove(store), store);
  fs.rmSync(path.join(store, '.git'));
  const tree = folder(dir, 'tree');
  folder(tree, '.git');
  // Around a link that leads out of the tree.
  link(folder(dir, 'away'), path.join(tree, 'out'));
  assert.equal(gitAbove(path.join(tree, 'out')), tree);
  // Around the folder that a link from outside the tree leads to, also for what is not there yet below it.
  link(folder(tree, 'inside'), path.join(dir, 'home', 'into'));
  assert.equal(gitAbove(path.join(dir, 'home', 'into')), tree);
  assert.equal(gitAbove(path.join(dir, 'home', 'into', 'not', 'there')), tree);
});
