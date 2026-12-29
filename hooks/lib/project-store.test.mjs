import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { folderDigest } from '../../tools/skill-scan/skill-scan.mjs';
import { commonDirOf, itemDir, itemState, projectOf, readRegistry, storeDir } from './project-store.mjs';
import { pathKey } from './written-repos.mjs';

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

function gitIn(dir, ...args) {
  const r = spawnSync('git', ['-c', 'core.fsmonitor=false', '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' });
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

test('readRegistry: any other form is a problem of one line, and no project of the file is used', (t) => {
  const good = project('good', [root]);
  const item = (more) => registry([good, project('b', [root], { items: [entry(more)] })]);
  const bad = {
    'not JSON': '{ "version": 1,',
    'an array': [],
    'null': 'null',
    'no version': { projects: [] },
    'another version': { version: 2, projects: [] },
    'projects not a list': { version: 1, projects: {} },
    'a project not an object': registry([good, 'x']),
    'id missing': registry([{ roots: [root], gitDirs: [], items: [] }]),
    'id with a capital': registry([project('Ab', [root])]),
    'id starting with a dash': registry([project('-a', [root])]),
    'id of 64 characters': registry([project('a'.repeat(64), [root])]),
    'id leaving the store': registry([project('../a', [root])]),
    'two projects with one id': registry([good, project('good', [`${root}-2`])]),
    'no roots': registry([project('a', [])]),
    'a relative root': registry([project('a', ['work/repo'])]),
    'an empty root': registry([project('a', [''])]),
    'gitDirs missing': registry([{ id: 'a', roots: [root], items: [] }]),
    'a relative gitDir': registry([project('a', [root], { gitDirs: ['.git'] })]),
    'items missing': registry([{ id: 'a', roots: [root], gitDirs: [] }]),
    'an item not an object': registry([project('a', [root], { items: [null] })]),
    'name with a slash': item({ name: 'a/b' }),
    'name starting with a dash': item({ name: '-a' }),
    'two items with one name': registry([project('a', [root], { items: [entry(), skill({ name: 'lint' })] })]),
    'unknown type': item({ type: 'agent' }),
    'digest too short': item({ digest: 'a'.repeat(63) }),
    'digest not hex': item({ digest: 'g'.repeat(64) }),
    'digest in capitals': item({ digest: 'A'.repeat(64) }),
    'no files': item({ files: [] }),
    'files not a list': item({ files: 'run.mjs' }),
    'an empty file name': item({ files: [''] }),
    'a file above the folder': item({ files: ['../run.mjs'] }),
    'a file that climbs out': item({ files: ['a/../../run.mjs'] }),
    'a file on a drive': item({ files: ['C:/run.mjs'] }),
    'a drive-relative file': item({ files: ['c:run.mjs'] }),
    'a file with a leading slash': item({ files: ['/run.mjs'] }),
    'a file with a backslash': item({ files: ['a\\run.mjs'] }),
    'a hook without an event': registry([project('a', [root], { items: [entry({ event: undefined })] })]),
    'an unknown event': item({ event: 'SessionEnd' }),
    'an event on a skill': registry([project('a', [root], { items: [skill({ event: 'Stop' })] })]),
    'a matcher that is no string': item({ matcher: 3 }),
    'a null matcher': item({ matcher: null }),
    'a time limit of 0': item({ timeoutS: 0 }),
    'a time limit of 26': item({ timeoutS: 26 }),
    'a time limit as text': item({ timeoutS: '5' }),
    'no time of addition': item({ addedAt: undefined }),
    'no quote': item({ quote: undefined }),
    'a time of addition that is no string': item({ addedAt: 1 }),
    'a quote that is no string': item({ quote: null }),
  };
  for (const [label, content] of Object.entries(bad)) {
    const r = read(t, content);
    assert.deepEqual(Object.keys(r), ['problem'], label);
    assert.match(r.problem, /^[^\r\n]+$/, label);
  }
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

// ---- the common git folder ----

test('commonDirOf: the root of a repository and a subfolder give its .git folder', (t) => {
  const repo = makeRepo(path.join(scratch(t), 'repo'));
  for (const dir of [repo, folder(repo, 'a', 'b')]) assert.equal(pathKey(commonDirOf(dir)), pathKey(path.join(repo, '.git')), dir);
});

test('commonDirOf: a worktree gives the .git folder of its repository, also with relative paths in both files', (t) => {
  const dir = scratch(t);
  const repo = makeRepo(path.join(dir, 'repo'));
  const absolute = addWorktree(repo, path.join(dir, 'elsewhere', 'wt'));
  const relative = addWorktree(repo, path.join(dir, 'elsewhere', 'rel'), '--relative-paths');
  assert.match(fs.readFileSync(path.join(relative, '.git'), 'utf8'), /^gitdir: \.\./, 'the fixture has a relative gitdir');
  for (const at of [absolute, folder(absolute, 'sub'), relative]) assert.equal(pathKey(commonDirOf(at)), pathKey(path.join(repo, '.git')), at);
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
  // The place is compared by real folder: one of the two files may reach the repository through a link.
  const alias = path.join(dir, 'alias');
  link(repo, alias);
  fs.rmSync(path.join(wt, '.git')); // git hides it, and a hidden file cannot be overwritten on Windows
  write(path.join(wt, '.git'), `gitdir: ${path.join(alias, '.git', 'worktrees', 'wt')}\n`);
  write(path.join(common, 'worktrees', 'wt', 'commondir'), `${common}\n`);
  assert.deepEqual(projectOf(wt, [a]), { project: a, by: 'git' });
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
function shareFiles(files) {
  const at = new Map(Object.entries(files).map(([p, text]) => [pathKey(path.resolve(p)), text]));
  return {
    real: (p) => p,
    kind: (p) => (!at.has(pathKey(p)) ? null : at.get(pathKey(p)) === null ? 'dir' : 'file'),
    read: (p) => at.get(pathKey(p)) ?? null,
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
  const a = project('a', ['/x/repo']);
  for (const at of ['/x/repo2', '/x', '/y/repo', scratch(t)]) assert.deepEqual(projectOf(at, [a]), NONE, at);
  assert.deepEqual(projectOf('/x/repo/sub', [a]), { project: a, by: 'root' });
  assert.deepEqual(projectOf('/x/repo/', [a]), { project: a, by: 'root' });
  assert.deepEqual(projectOf('/x/repo/sub', []), NONE);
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
