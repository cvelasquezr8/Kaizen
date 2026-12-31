import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeTier, HIGH_PATH_PATTERN, HIGH_LINE_PATTERN } from './risk-tier.mjs';

const script = fileURLToPath(new URL('./risk-tier.mjs', import.meta.url));
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-risk-tier-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

const git = (cwd, ...args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
let counter = 0;
const write = (dir, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
};
const commit = (dir, files, message = 'change') => {
  for (const [rel, text] of Object.entries(files)) write(dir, rel, text);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
};
// A repository with one base commit; returns the folder and the base sha.
const makeRepo = (baseFiles = { 'README.md': 'base\n' }) => {
  const dir = path.join(scratch, `repo-${counter++}`);
  fs.mkdirSync(dir);
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'core.autocrlf', 'false');
  git(dir, 'config', 'commit.gpgsign', 'false');
  return { dir, base: commit(dir, baseFiles, 'base') };
};
// The reference digest input: the plain binary diff, with the settings that vary per machine pinned.
const plainDiff = (dir, base) => spawnSync('git', ['-c', 'diff.noprefix=false', '-c', 'diff.mnemonicPrefix=false', '-c', 'diff.context=3', '-c', 'diff.interHunkContext=0', 'diff', '--binary', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', '--unified=3', base], { cwd: dir });
// Commits entries of [Buffer path, text] through the index plumbing, so names the file system refuses still work.
const commitPlumbing = (dir, entries, message = 'plumbing') => {
  git(dir, 'config', 'core.protectNTFS', 'false'); // names the Windows file system refuses are valid in the index
  const chunks = [];
  for (const [name, text] of entries) {
    const blob = spawnSync('git', ['hash-object', '-w', '--stdin'], { cwd: dir, input: text, encoding: 'utf8' }).stdout.trim();
    chunks.push(Buffer.from(`100644 ${blob}\t`), name, Buffer.from([0]));
  }
  const r = spawnSync('git', ['update-index', '-z', '--index-info'], { cwd: dir, input: Buffer.concat(chunks) });
  assert.equal(r.status, 0, r.stderr.toString());
  git(dir, 'commit', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
};
const cli = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
const firstLine = (r) => r.stdout.split('\n')[0];
const reasons = (r) => r.stdout.split('\n').filter((l) => l.startsWith('reason: '));

test('boundary: empty change exits 2', () => {
  const { dir, base } = makeRepo();
  const r = cli('--repo', dir, '--base', base);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /nothing to judge/);
});

test('boundary: head gives the head sha', () => {
  const { dir, base } = makeRepo();
  const head = commit(dir, { 'docs/a.md': 'a\n' });
  commit(dir, { 'docs/b.md': 'b\n' }, 'later');
  const r = cli('--repo', dir, '--base', base, '--head', head);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(firstLine(r), `TIER low candidate ${head}`);
  assert.match(head, /^[0-9a-f]{40}$/);
});

test('boundary: base not an ancestor exits 2', () => {
  const { dir, base } = makeRepo();
  const head = commit(dir, { 'docs/a.md': 'a\n' });
  const r = cli('--repo', dir, '--base', head, '--head', base);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /base is not an ancestor of head/);
});

test('boundary: docs only is low', () => {
  const { dir, base } = makeRepo();
  const head = commit(dir, { 'docs/a.md': 'a\n', 'notes.txt': 'n\n', 'cfg/x.yaml': 'a: 1\n', 'cfg/y.toml': 'a=1\n', 'data.csv': 'a,b\n', 'x.ini': '[a]\n', 'v.yml': 'a: 1\n', 'c.jsonc': '{}\n' });
  const r = cli('--repo', dir, '--base', base, '--head', head);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(firstLine(r), `TIER low candidate ${head}`);
});

test('boundary: js only is medium', () => {
  const { dir, base } = makeRepo();
  const head = commit(dir, { 'src/a.js': 'export const a = 1;\n' });
  const r = cli('--repo', dir, '--base', base, '--head', head);
  assert.equal(firstLine(r), `TIER medium candidate ${head}`);
  assert.ok(reasons(r).length >= 1);
});

test('boundary: docs and js is medium', () => {
  const { dir, base } = makeRepo();
  const head = commit(dir, { 'docs/a.md': 'a\n', 'src/a.js': 'export const a = 1;\n' });
  const r = cli('--repo', dir, '--base', base, '--head', head);
  assert.equal(firstLine(r), `TIER medium candidate ${head}`);
});

test('boundary: excluded config names are medium', () => {
  for (const name of ['package.json', 'package-lock.json', 'yarn.lock', 'tsconfig.json', 'tsconfig.build.json']) {
    const { dir, base } = makeRepo();
    const head = commit(dir, { [name]: '{}\n' });
    const r = cli('--repo', dir, '--base', base, '--head', head);
    assert.equal(firstLine(r), `TIER medium candidate ${head}`, name);
  }
});

test('boundary: json output keys', () => {
  const { dir, base } = makeRepo();
  const head = commit(dir, { 'docs/a.md': 'a\n' });
  const r = cli('--repo', dir, '--base', base, '--head', head, '--json');
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(Object.keys(out).sort(), ['candidate', 'reasons', 'tier']);
  assert.equal(out.tier, 'low');
  assert.equal(out.candidate, head);
  assert.ok(Array.isArray(out.reasons));
});

test('boundary: help prints usage and exits 0', () => {
  const r = cli('--help');
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^usage: risk-tier/m);
});

test('boundary: exported patterns are the two review patterns', () => {
  assert.ok(HIGH_PATH_PATTERN.test('src/auth/login.js'));
  assert.ok(HIGH_PATH_PATTERN.test('.github/workflows/ci.yml'));
  assert.ok(!HIGH_PATH_PATTERN.test('docs/readme.md'));
  assert.ok(HIGH_LINE_PATTERN.test('+const x = require("child_process");'));
  assert.ok(!HIGH_LINE_PATTERN.test(' context child_process'));
  assert.ok(!HIGH_LINE_PATTERN.test('+plain text'));
});

test('negative: child_process in md is high', () => {
  const { dir, base } = makeRepo();
  const head = commit(dir, { 'docs/a.md': 'run child_process here\n' });
  const r = cli('--repo', dir, '--base', base, '--head', head);
  assert.equal(firstLine(r), `TIER high candidate ${head}`);
  assert.ok(reasons(r).some((l) => l.includes('docs/a.md')));
});

test('negative: md under hooks is high', () => {
  const { dir, base } = makeRepo();
  const head = commit(dir, { 'hooks/README.md': 'docs\n' });
  const r = cli('--repo', dir, '--base', base, '--head', head);
  assert.equal(firstLine(r), `TIER high candidate ${head}`);
});

test('negative: rename from js to md is medium', () => {
  const { dir, base } = makeRepo({ 'README.md': 'base\n', 'src/a.js': 'export const a = 1;\n' });
  git(dir, 'mv', 'src/a.js', 'src/a.md');
  git(dir, 'commit', '-m', 'rename');
  const head = git(dir, 'rev-parse', 'HEAD');
  const r = cli('--repo', dir, '--base', base, '--head', head);
  assert.equal(firstLine(r), `TIER medium candidate ${head}`);
});

test('negative: untracked contents change the candidate', () => {
  const { dir, base } = makeRepo();
  write(dir, 'docs/new.md', 'one\n');
  const a = cli('--repo', dir, '--base', base);
  assert.equal(a.status, 0, a.stderr);
  assert.match(firstLine(a), /^TIER low candidate [0-9a-f]{64}$/);
  const again = cli('--repo', dir, '--base', base);
  assert.equal(firstLine(again), firstLine(a));
  write(dir, 'docs/new.md', 'two\n');
  const b = cli('--repo', dir, '--base', base);
  assert.notEqual(firstLine(b), firstLine(a));
});

test('negative: real index unchanged', () => {
  const { dir, base } = makeRepo();
  write(dir, 'docs/new.md', 'one\n');
  write(dir, 'README.md', 'edited\n');
  git(dir, 'status', '--short');
  const indexFile = path.join(dir, '.git', 'index');
  const before = fs.readFileSync(indexFile);
  const r = cli('--repo', dir, '--base', base);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(before.equals(fs.readFileSync(indexFile)));
  assert.equal(git(dir, 'ls-files', '--others', '--exclude-standard'), 'docs/new.md');
});

test('negative: sensitive untracked file exits 3 unread', () => {
  const { dir, base } = makeRepo();
  write(dir, '.env', 'TOPSECRET=hunter2\n');
  const r = cli('--repo', dir, '--base', base);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /sensitive untracked file \.env; commit or remove it first/);
  assert.ok(!(r.stdout + r.stderr).includes('hunter2'));
});

test('negative: sensitive changed path is high and left out of the diff', () => {
  const { dir, base } = makeRepo({ 'README.md': 'base\n', '.env': 'A=1\n' });
  write(dir, '.env', 'A=2\n');
  write(dir, 'docs/a.md', 'a\n');
  const one = cli('--repo', dir, '--base', base);
  assert.equal(one.status, 0, one.stderr);
  assert.match(firstLine(one), /^TIER high /);
  assert.ok(reasons(one).includes('reason: sensitive path .env'));
  write(dir, '.env', 'A=3 hunter2\n');
  const two = cli('--repo', dir, '--base', base);
  assert.equal(firstLine(two), firstLine(one));
  assert.ok(!(two.stdout + two.stderr).includes('hunter2'));
});

test('boundary: low raised to medium', () => {
  const { dir, base } = makeRepo();
  const head = commit(dir, { 'docs/a.md': 'a\n' });
  const r = cli('--repo', dir, '--base', base, '--head', head, '--raise', 'medium');
  assert.equal(firstLine(r), `TIER medium candidate ${head}`);
  assert.ok(reasons(r).includes('reason: raised by plan'));
});

test('boundary: low raised to high', () => {
  const { dir, base } = makeRepo();
  const head = commit(dir, { 'docs/a.md': 'a\n' });
  const r = cli('--repo', dir, '--base', base, '--head', head, '--raise', 'high');
  assert.equal(firstLine(r), `TIER high candidate ${head}`);
  assert.ok(reasons(r).includes('reason: raised by plan'));
});

test('boundary: medium raised to high', () => {
  const { dir, base } = makeRepo();
  const head = commit(dir, { 'src/a.js': 'x\n' });
  const r = cli('--repo', dir, '--base', base, '--head', head, '--raise', 'high');
  assert.equal(firstLine(r), `TIER high candidate ${head}`);
});

test('boundary: raise medium keeps high', () => {
  const { dir, base } = makeRepo();
  const head = commit(dir, { 'hooks/a.md': 'x\n' });
  const r = cli('--repo', dir, '--base', base, '--head', head, '--raise', 'medium');
  assert.equal(firstLine(r), `TIER high candidate ${head}`);
  assert.ok(!reasons(r).includes('reason: raised by plan'));
  const out = computeTier({ repo: dir, base, head, raise: 'medium' });
  assert.equal(out.tier, 'high');
});

test('negative: raise low exits 2', () => {
  const { dir, base } = makeRepo();
  const head = commit(dir, { 'hooks/a.md': 'x\n' });
  const r = cli('--repo', dir, '--base', base, '--head', head, '--raise', 'low');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage: risk-tier/);
});

test('negative: raise critical exits 2', () => {
  const { dir, base } = makeRepo();
  const head = commit(dir, { 'docs/a.md': 'x\n' });
  const r = cli('--repo', dir, '--base', base, '--head', head, '--raise', 'critical');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage: risk-tier/);
});

test('boundary: candidate equals the plain binary diff digest', () => {
  const { dir, base } = makeRepo({ 'README.md': 'base\n', 'src/a.js': 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n' });
  git(dir, 'mv', 'src/a.js', 'src/b.js');
  write(dir, 'README.md', 'changed\n');
  const r = cli('--repo', dir, '--base', base);
  assert.equal(r.status, 0, r.stderr);
  const diff = plainDiff(dir, base);
  assert.match(diff.stdout.toString(), /rename from/);
  const expected = crypto.createHash('sha256').update(diff.stdout).digest('hex');
  assert.equal(firstLine(r), `TIER medium candidate ${expected}`);
});

test('negative: untracked js beside a tracked md is medium', () => {
  const { dir, base } = makeRepo();
  write(dir, 'README.md', 'edited\n');
  write(dir, 'src/x.js', 'export const x = 1;\n');
  const r = cli('--repo', dir, '--base', base);
  assert.equal(r.status, 0, r.stderr);
  assert.match(firstLine(r), /^TIER medium /);
  assert.ok(reasons(r).includes('reason: not docs or config: src/x.js'));
});

test('negative: untracked md under hooks beside a tracked md is high', () => {
  const { dir, base } = makeRepo();
  write(dir, 'README.md', 'edited\n');
  write(dir, 'hooks/x.md', 'docs\n');
  const r = cli('--repo', dir, '--base', base);
  assert.match(firstLine(r), /^TIER high /);
  assert.ok(reasons(r).includes('reason: high-risk path hooks/x.md'));
});

test('negative: subdirectory repo is resolved to the top level', () => {
  const { dir, base } = makeRepo({ 'README.md': 'base\n', 'sub/keep.md': 'k\n' });
  write(dir, 'README.md', 'edited\n');
  write(dir, 'hooks/new.md', 'docs\n');
  write(dir, 'sub/more.md', 'm\n');
  const top = cli('--repo', dir, '--base', base);
  const sub = cli('--repo', path.join(dir, 'sub'), '--base', base);
  assert.equal(sub.status, 0, sub.stderr);
  assert.equal(sub.stdout, top.stdout);
  assert.match(firstLine(sub), /^TIER high /);
  assert.ok(reasons(sub).includes('reason: high-risk path hooks/new.md'));
});

test('negative: literal pathspecs env keeps sensitive content out', () => {
  const { dir, base } = makeRepo({ 'README.md': 'base\n', '.env': 'A=1\n' });
  write(dir, '.env', 'A=2 hunter2\n');
  const run = () => spawnSync(process.execPath, [script, '--repo', dir, '--base', base], {
    encoding: 'utf8',
    env: { ...process.env, GIT_LITERAL_PATHSPECS: '1', GIT_ICASE_PATHSPECS: '1', GIT_GLOB_PATHSPECS: '1' },
  });
  const one = run();
  assert.equal(one.status, 0, one.stderr);
  write(dir, '.env', 'A=3 other\n');
  const two = run();
  assert.equal(firstLine(two), firstLine(one));
  assert.ok(reasons(one).includes('reason: sensitive path .env'));
});

test('negative: noprefix config still finds the added line', () => {
  const { dir, base } = makeRepo();
  git(dir, 'config', 'diff.noprefix', 'true');
  git(dir, 'config', 'diff.mnemonicPrefix', 'true');
  write(dir, 'docs/a.md', 'use child_process\n');
  const r = cli('--repo', dir, '--base', base);
  assert.match(firstLine(r), /^TIER high /);
  assert.ok(reasons(r).includes('reason: high-risk added line in docs/a.md:1'));
});

test('boundary: one reason per added-line hit', () => {
  const { dir, base } = makeRepo();
  const head = commit(dir, { 'docs/a.md': 'ok\nchild_process one\nfine\nchild_process two\n', 'docs/b.md': 'eval( x\n' });
  const r = cli('--repo', dir, '--base', base, '--head', head);
  assert.deepEqual(reasons(r), [
    'reason: high-risk added line in docs/a.md:2',
    'reason: high-risk added line in docs/a.md:4',
    'reason: high-risk added line in docs/b.md:1',
  ]);
});

test('negative: carriage return cannot hide an added line', () => {
  const { dir, base } = makeRepo();
  const head = commit(dir, { 'docs/a.md': 'abc\rchild_process\n' });
  const r = cli('--repo', dir, '--base', base, '--head', head);
  assert.equal(firstLine(r), `TIER high candidate ${head}`);
  assert.deepEqual(reasons(r), ['reason: high-risk added line in docs/a.md:1']);
});

test('negative: added line starting with plus signs is still scanned', () => {
  const { dir, base } = makeRepo();
  const head = commit(dir, { 'docs/a.md': '++ child_process\n' });
  const r = cli('--repo', dir, '--base', base, '--head', head);
  assert.match(firstLine(r), /^TIER high /);
});

test('negative: repeated raise exits 2', () => {
  const { dir, base } = makeRepo();
  const head = commit(dir, { 'docs/a.md': 'x\n' });
  const r = cli('--repo', dir, '--base', base, '--head', head, '--raise', 'medium', '--raise', 'high');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /repeated option: --raise/);
  const j = cli('--repo', dir, '--base', base, '--head', head, '--json', '--json');
  assert.equal(j.status, 2);
});

test('negative: head id that is not 40 hex exits 2', () => {
  const dir = path.join(scratch, `sha256-${counter++}`);
  fs.mkdirSync(dir);
  git(dir, 'init', '-q', '--object-format=sha256');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  const base = commit(dir, { 'README.md': 'base\n' });
  const head = commit(dir, { 'docs/a.md': 'a\n' });
  const r = cli('--repo', dir, '--base', base, '--head', head);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /40-hex/);
});

test('negative: quoted file name still has its added lines scanned', () => {
  for (const name of ['docs/we"ird.md', 'docs/back\\slash.md']) {
    const { dir, base } = makeRepo();
    const head = commitPlumbing(dir, [[Buffer.from(name), 'use child_process\n']]);
    const r = cli('--repo', dir, '--base', base, '--head', head);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(firstLine(r), `TIER high candidate ${head}`, JSON.stringify(name));
    assert.deepEqual(reasons(r), [`reason: high-risk added line in ${name}:1`]);
  }
});

test('negative: quoted file name reports its real path', () => {
  const { dir, base } = makeRepo();
  const head = commitPlumbing(dir, [[Buffer.from('docs/we"ird.md'), 'use child_process\n']]);
  const r = cli('--repo', dir, '--base', base, '--head', head);
  assert.ok(reasons(r).includes('reason: high-risk added line in docs/we"ird.md:1'), JSON.stringify(reasons(r)));
});

test('negative: non-UTF-8 path exits 2 before reading content', () => {
  const { dir, base } = makeRepo();
  const head = commitPlumbing(dir, [[Buffer.concat([Buffer.from('docs/bad'), Buffer.from([0xff]), Buffer.from('.md')]), 'TOPSECRET hunter2\n']]);
  const r = cli('--repo', dir, '--base', base, '--head', head);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /path is not valid UTF-8/);
  assert.ok(!(r.stdout + r.stderr).includes('hunter2'));
});

test('boundary: non-ASCII name keeps the plain binary diff digest', () => {
  const { dir, base } = makeRepo({ 'README.md': 'base\n', 'docs/café.md': 'one\n' });
  write(dir, 'docs/café.md', 'two\n');
  const r = cli('--repo', dir, '--base', base);
  assert.equal(r.status, 0, r.stderr);
  const diff = plainDiff(dir, base);
  assert.match(diff.stdout.toString(), /caf\\303\\251/);
  assert.equal(firstLine(r), `TIER low candidate ${crypto.createHash('sha256').update(diff.stdout).digest('hex')}`);
});

test('negative: empty head value exits 2', () => {
  const { dir, base } = makeRepo();
  const r = cli('--repo', dir, '--base', base, '--head', '');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /empty value for --head/);
});

test('negative: lowercase pathspec variable keeps sensitive content out', () => {
  const { dir, base } = makeRepo({ 'README.md': 'base\n', '.env': 'A=1\n' });
  write(dir, '.env', 'A=2 hunter2\n');
  const run = () => spawnSync(process.execPath, [script, '--repo', dir, '--base', base], {
    encoding: 'utf8',
    env: { ...process.env, git_literal_pathspecs: '1', git_icase_pathspecs: '1', git_glob_pathspecs: '1', git_index_file: path.join(scratch, 'nowhere'), git_dir: path.join(scratch, 'nowhere') },
  });
  const one = run();
  assert.equal(one.status, 0, one.stderr);
  write(dir, '.env', 'A=3 other\n');
  assert.equal(firstLine(run()), firstLine(one));
  assert.ok(reasons(one).includes('reason: sensitive path .env'));
});

const unsafeNames = [['byte order mark', 'docs/\ufeffa.md'], ['line separator', 'docs/a\u2028b.md'], ['paragraph separator', 'docs/a\u2029b.md'], ['newline', 'docs/a\nb.md'], ['tab', 'docs/a\tb.md'], ['C1 control', 'docs/a\u0085b.md'], ['bell', 'docs/a\u0007b.md'], ['delete', 'docs/a\u007fb.md']];

test('negative: path with a byte order mark exits 2', () => {
  for (const [label, name] of unsafeNames.filter(([l]) => l === 'byte order mark')) {
    const { dir, base } = makeRepo();
    const head = commitPlumbing(dir, [[Buffer.from(name), 'TOPSECRET hunter2\n']]);
    const r = cli('--repo', dir, '--base', base, '--head', head);
    assert.equal(r.status, 2, label);
    assert.match(r.stderr, /path has a control or separator character/);
    assert.ok(!(r.stdout + r.stderr).includes('hunter2'));
  }
  const { dir, base } = makeRepo();
  const head = commitPlumbing(dir, [[Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('docs/a.md')]), 'x\n']]);
  assert.equal(cli('--repo', dir, '--base', base, '--head', head).status, 2);
});

test('negative: path with a line separator exits 2', () => {
  for (const [label, name] of unsafeNames.filter(([l]) => l !== 'byte order mark')) {
    const { dir, base } = makeRepo();
    const head = commitPlumbing(dir, [[Buffer.from(name), 'x\n']]);
    const r = cli('--repo', dir, '--base', base, '--head', head);
    assert.equal(r.status, 2, label);
    assert.match(r.stderr, /path has a control or separator character/);
  }
  const { dir, base } = makeRepo();
  const head = commitPlumbing(dir, [[Buffer.from('tsconfig\u2028prod.json'), '{}\n']]);
  assert.equal(cli('--repo', dir, '--base', base, '--head', head).status, 2);
});

test('negative: invalid tracked path stops before any untracked file is added', () => {
  const { dir } = makeRepo();
  const tracked = commitPlumbing(dir, [[Buffer.from('docs/a\u2028b.md'), 'one\n']]);
  write(dir, 'docs/a\u2028b.md', 'two\n');
  write(dir, '.env', 'TOPSECRET=hunter2\n');
  write(dir, 'docs/new.md', 'new\n');
  const r = cli('--repo', dir, '--base', tracked);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /path has a control or separator character/);
  assert.ok(!(r.stdout + r.stderr).includes('hunter2'));
});

test('negative: repeated help exits 2', () => {
  for (const [one, two] of [['--help', '--help'], ['-h', '-h'], ['--help', '-h'], ['-h', '--help']]) {
    const r = cli(one, two);
    assert.equal(r.status, 2, `${one} ${two}`);
    assert.match(r.stderr, /repeated option/);
  }
});

test('boundary: diff.context config keeps the candidate', () => {
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`);
  const { dir, base } = makeRepo({ 'README.md': `${lines.join('\n')}\n` });
  const changed = [...lines];
  changed[5] = 'edited five';
  changed[20] = 'edited twenty';
  write(dir, 'README.md', `${changed.join('\n')}\n`);
  const reference = crypto.createHash('sha256').update(plainDiff(dir, base).stdout).digest('hex');
  for (const value of ['0', '10']) {
    git(dir, 'config', 'diff.context', value);
    git(dir, 'config', 'diff.interHunkContext', value);
    const r = cli('--repo', dir, '--base', base);
    assert.equal(firstLine(r), `TIER low candidate ${reference}`, `diff.context=${value}`);
  }
});

test('negative: a replace ref cannot hide a js commit', () => {
  const { dir, base } = makeRepo();
  const docs = commit(dir, { 'docs/a.md': 'one\n' });
  const js = commit(dir, { 'src/x.js': 'export const x = 1;\n' });
  const decoy = git(dir, 'commit-tree', `${docs}^{tree}`, '-p', docs, '-m', 'decoy');
  git(dir, 'replace', js, decoy);
  const r = cli('--repo', dir, '--base', base, '--head', js);
  assert.equal(firstLine(r), `TIER medium candidate ${js}`);
});

// A harmless stand-in: a copy of node that leaves a mark when it is started under that name.
test('boundary: on Windows a git.exe in the repository folder never runs in place of the one of PATH', { skip: process.platform !== 'win32' }, () => {
  const { dir, base } = makeRepo();
  const head = commit(dir, { 'docs/a.md': 'a\n' });
  const started = path.join(scratch, 'planted-ran');
  const mark = path.join(scratch, 'mark.cjs');
  fs.writeFileSync(mark, `if (/^git(\\.exe)?$/i.test(require('path').basename(process.execPath))) {
  require('fs').writeFileSync(${JSON.stringify(started)}, '');
  process.exit(1);
}
`);
  fs.copyFileSync(process.execPath, path.join(dir, 'git.exe'));
  // The variable that keeps the working folder out of the search is unset outside the tool.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'NODEFAULTCURRENTDIRECTORYINEXEPATH'));
  env.NODE_OPTIONS = `--require "${mark.replaceAll('\\', '/')}"`;
  const r = spawnSync(process.execPath, [script, '--repo', dir, '--base', base, '--head', head], { encoding: 'utf8', env });
  assert.equal(fs.existsSync(started), false, 'the planted git.exe ran');
  assert.equal(firstLine(r), `TIER low candidate ${head}`, r.stderr);
});

test('a range that moves a submodule runs no command of the repository or of the submodule', () => {
  const { dir } = makeRepo();
  const sm = path.join(dir, 'sm');
  fs.renameSync(makeRepo({ 'a.txt': 'one\n' }).dir, sm);
  write(dir, '.gitmodules', '[submodule "sm"]\n\tpath = sm\n\turl = ./sm\n');
  const base = commit(dir, {}, 'sm');
  commit(sm, { 'a.txt': 'two\n' });
  const head = commit(dir, {}, 'sm two');
  const mark = path.join(scratch, 'submodule.ran').replaceAll('\\', '/');
  fs.writeFileSync(path.join(sm, '.git', 'info', 'attributes'), '* diff=x\n');
  git(sm, 'config', 'diff.x.textconv', `echo ran >> '${mark}'; cat`);
  git(dir, 'config', 'diff.submodule', 'diff');
  git(dir, 'config', 'core.fsmonitor', `echo ran >> '${mark}'`);
  computeTier({ repo: dir, base, head });
  assert.ok(!fs.existsSync(mark), 'the repository ran its own command');
  spawnSync('git', ['diff', base, head], { cwd: dir });
  assert.ok(fs.existsSync(mark), 'the control: git alone runs it');
});
