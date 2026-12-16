import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tempRoot, inTemp, plainAbsolute, certainCommitDir } from './scratch.mjs';
import { normalizePath } from './path-policy.mjs';
import { parse } from './shell-parse.mjs';

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-scratch-')));
const fwd = (p) => p.replace(/\\/g, '/');
const SYS = fwd(path.join(root, 'systemp')); // the temp root of every call below
const D = fwd(path.join(root, 'repo')); // a folder the commands cd into
const O = fwd(path.join(root, 'other'));
const M = fwd(path.join(root, 'missing'));
const win = process.platform === 'win32';
const winOnly = { skip: !win && 'needs the Windows path forms' };
// Drive letters are written as <C> and turned into `C:` here, so no test line carries a literal drive path.
const fix = (s) => s.replace(/<([A-Za-z])>/g, '$1:');
const norm = (p) => normalizePath(p);
const saved = process.env.KAIZEN_GUARD_TEMP_ROOT;

before(() => {
  for (const d of [SYS, D, `${D}/sub`, O, `${O}/data`]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(`${D}/file.txt`, 'x\n');
  fs.symlinkSync(`${O}/data`, `${SYS}/j`, 'junction'); // a junction out of the temp root
  process.env.KAIZEN_GUARD_TEMP_ROOT = SYS;
});
after(() => {
  if (saved === undefined) delete process.env.KAIZEN_GUARD_TEMP_ROOT; else process.env.KAIZEN_GUARD_TEMP_ROOT = saved;
  fs.rmSync(root, { recursive: true, force: true });
});

const withRoot = (value, fn) => {
  const prev = process.env.KAIZEN_GUARD_TEMP_ROOT;
  if (value === undefined) delete process.env.KAIZEN_GUARD_TEMP_ROOT; else process.env.KAIZEN_GUARD_TEMP_ROOT = value;
  try { return fn(); } finally { process.env.KAIZEN_GUARD_TEMP_ROOT = prev; }
};

// ---- tempRoot ----
test('[temp-root] the test seam sets the root, as a real path', () => {
  assert.equal(tempRoot(), norm(SYS));
});
test('[temp-root] without the seam the root is the system temp folder', () => {
  assert.equal(withRoot(undefined, tempRoot), norm(os.tmpdir()));
});
test('[temp-root] a drive root is refused', winOnly, () => {
  assert.equal(withRoot(fix('<C>/'), tempRoot), null);
});
test('[temp-root] the file-system root is refused', () => {
  assert.equal(withRoot('/', tempRoot), null);
});
test('[temp-root] the home folder is refused', () => {
  assert.equal(withRoot(os.homedir(), tempRoot), null);
});
test('[temp-root] an ancestor of the home folder is refused', () => {
  assert.equal(withRoot(path.dirname(os.homedir()), tempRoot), null);
});
test('[temp-root] a folder inside home is a valid root', () => {
  const sub = fwd(path.join(os.homedir(), 'kaizen-no-such-temp'));
  assert.equal(withRoot(sub, tempRoot), norm(sub));
});

// ---- inTemp ----
test('[temp-root] inTemp is false for the root itself', () => {
  assert.equal(inTemp(SYS), false);
});
test('[temp-root] inTemp is true for a path inside the root', () => {
  assert.equal(inTemp(`${SYS}/x`), true);
});
test('[temp-root] inTemp is true for a deeper path that does not exist', () => {
  assert.equal(inTemp(`${SYS}/a/b/c.txt`), true);
});
test('[temp-root] inTemp is false for a dot-dot escape', () => {
  assert.equal(inTemp(`${SYS}/../x`), false);
});
test('[temp-root] inTemp is false for a sibling that shares the text prefix', () => {
  assert.equal(inTemp(`${SYS}-x/y`), false);
});
test('[temp-root] inTemp is false for a junction that leads outside', () => {
  assert.equal(inTemp(`${SYS}/j/data`), false);
});
test('[temp-root] inTemp is false for a relative path', () => {
  assert.equal(inTemp('x'), false);
});
test('[temp-root] inTemp is false for a home-relative path', () => {
  assert.equal(inTemp('~/x'), false);
});
test('[temp-root] inTemp is false when the root is refused', () => {
  assert.equal(withRoot('/', () => inTemp('/x')), false);
});

// ---- plainAbsolute ----
const plain = (w, tool = 'Bash') => plainAbsolute(w, { tool, platform: process.platform });
test('[temp-root] plainAbsolute maps /tmp/x to the temp root under Bash', winOnly, () => {
  assert.equal(plain('/tmp/x'), norm(`${SYS}/x`));
});
test('[temp-root] plainAbsolute maps /tmp itself to the temp root under Bash', winOnly, () => {
  assert.equal(plain('/tmp'), norm(SYS));
});
test('[temp-root] plainAbsolute reads an MSYS drive path under Bash', winOnly, () => {
  assert.equal(plain(`/${SYS.replace(/^([A-Za-z]):/, (m, d) => d.toLowerCase())}/x`), norm(`${SYS}/x`));
});
test('[temp-root] plainAbsolute refuses /tmp/x under PowerShell', winOnly, () => {
  assert.equal(plain('/tmp/x', 'PowerShell'), null);
});
test('[temp-root] plainAbsolute refuses /c/x under PowerShell', winOnly, () => {
  assert.equal(plain('/c/x', 'PowerShell'), null);
});
test('[temp-root] plainAbsolute reads a drive path under Bash', winOnly, () => {
  assert.equal(plain(fix('<C>/x')), fix('<c>/x'));
});
test('[temp-root] plainAbsolute reads a drive path under PowerShell', winOnly, () => {
  assert.equal(plain(fix('<C>\\x'), 'PowerShell'), fix('<c>/x'));
});
test('[temp-root] plainAbsolute keeps a UNC path under PowerShell', winOnly, () => {
  assert.equal(plain('//host/share/x', 'PowerShell'), '//host/share/x');
});
test('[temp-root] plainAbsolute accepts spaces inside a path', winOnly, () => {
  assert.equal(plain('/tmp/a b'), norm(`${SYS}/a b`));
});
test('[temp-root] plainAbsolute resolves dot-dot, so an escape is visible', winOnly, () => {
  assert.equal(inTemp(plain('/tmp/../x')), false);
});
for (const [name, word] of [
  ['a relative name', 'x'], ['a dot-relative path', './x'], ['a shell variable', '$TEMP/x'], ['a cmd variable', '%TEMP%\\x'],
  ['a quoted variable', '"$T"'], ['a bare variable', '$T'], ['a home path', '~/x'], ['a glob', `${SYS}/*`], ['a question-mark glob', `${SYS}/?`],
  ['a bracket glob', `${SYS}/[a]`], ['a brace list', '/tmp/{x,..}'], ['a brace escape', `${SYS}/x{,/../..}`], ['a process substitution', '>(x)'],
  ['an extglob', '/tmp/a@(b)'], ['a history mark', '/tmp/!x'], ['a command substitution', '/tmp/$(x)'], ['a backtick', '/tmp/`x`'],
  ['a drive-relative path', fix('<C>x')], ['a colon inside a path', '/tmp/a:b'], ['an empty word', ''], ['a leading space', ' /tmp/x'], ['a trailing space', '/tmp/x '],
  ['a semicolon', '/tmp/a;b'], ['a quote', "/tmp/a'b"],
]) {
  test(`[temp-root] plainAbsolute refuses ${name}`, () => {
    assert.equal(plain(word), null);
  });
}

// ---- certainCommitDir ----
// The index of the git command that commits (or the first git command), as the guards pass it.
const certain = (command, { tool = 'Bash', sub = 'commit' } = {}) => {
  const raw = command.replace(/<D>/g, D).replace(/<O>/g, O).replace(/<M>/g, M);
  const parsed = parse(raw, tool === 'PowerShell' ? 'powershell' : 'sh');
  const k = parsed.commands.findIndex((c) => c.name === 'git' && c.argv.includes(sub));
  return certainCommitDir(parsed, k, raw, tool);
};

test('[certain-dir] cd then commit on one line is certain', () => {
  assert.equal(certain('cd <D> && git commit -m x'), norm(D));
});
test('[certain-dir] cd then commit after a semicolon is certain', () => {
  assert.equal(certain('cd <D>; git commit -m x'), norm(D));
});
test('[certain-dir] the three-line form is certain', () => {
  assert.equal(certain('cd "<D>"\ngit add -- file.txt\ngit commit -m x'), norm(D));
});
test('[certain-dir] an absolute -C value names the folder', () => {
  assert.equal(certain('cd <D> && git -C <O> commit -m x'), norm(O));
});
test('[certain-dir] a relative -C value is read against the cd folder', () => {
  assert.equal(certain('cd <D> && git -C sub commit -m x'), norm(`${D}/sub`));
});
test('[certain-dir] --no-pager before the subcommand is certain', () => {
  assert.equal(certain('cd <D> && git --no-pager commit -m x'), norm(D));
});
for (const [name, command, opts] of [
  ['no leading cd', 'git commit -m x'],
  ['a conditional cd', 'false && cd <D>; git commit -m x'],
  ['a second conditional cd', 'cd <D>; false && cd <O>; git commit -m x'],
  ['a cd to a missing folder', 'cd <M> && git commit -m x'],
  ['a cd to a file', 'cd <D>/file.txt && git commit -m x'],
  ['a relative cd', 'cd rel && git commit -m x'],
  ['a variable cd', 'cd "$D" && git commit -m x'],
  ['an upper-case CD', 'CD <D> && git commit -m x'],
  ['a cd given by path', '/usr/bin/cd <D> && git commit -m x'],
  ['a cd with an option', 'cd -P <D> && git commit -m x'],
  ['a cd with two operands', 'cd <D> <O> && git commit -m x'],
  ['a cd in a subshell', '(cd <D>; git commit -m x)'],
  ['a cd that runs in the background', 'cd <D> & git commit -m x'],
  ['a cd that runs only when something failed', 'false || cd <D>; git commit -m x'],
  ['a cd piped away', 'cd <D> | cat; git commit -m x'],
  ['a pushd', 'pushd <D>; git commit -m x'],
  ['a DEBUG trap', "trap 'cd /' DEBUG; cd <D>; git commit -m x"],
  ['a sourced script', 'cd <D>; source x.sh; git commit -m x'],
  ['a dot-sourced script', 'cd <D>; . x.sh; git commit -m x'],
  ['an alias', 'cd <D>; alias git=x; git commit -m x'],
  ['an exported GIT_DIR', 'cd <D>; export GIT_DIR=<O>/.git; git commit -m x'],
  ['a GIT_ variable in a prefix', 'cd <D> && GIT_WORK_TREE=<O> git commit -m x'],
  ['set -a', 'cd <D>; set -a; git commit -m x'],
  ['a function that changes folder', 'cd <D>; f() { cd /; }; f; git commit -m x'],
  ['an if block before the commit', 'cd <D>; if x; then :; fi; git commit -m x'],
  ['a for loop before the commit', 'cd <D>; for i in 1; do :; done; git commit -m x'],
  ['git -c', 'cd <D> && git -c core.worktree=<O> commit -m x'],
  ['git --git-dir=', 'cd <D> && git --git-dir=<O>/.git commit -m x'],
  ['git --git-dir with a value word', 'cd <D> && git --git-dir <O>/.git commit -m x'],
  ['git --work-tree', 'cd <D> && git --work-tree=<O> commit -m x'],
  ['git --namespace', 'cd <D> && git --namespace=x commit -m x'],
  ['git --config-env', 'cd <D> && git --config-env=core.x=Y commit -m x'],
  ['a -C with a variable', 'cd <D> && git -C "$X" commit -m x'],
  ['a -C with a glob', 'cd <D> && git -C <O>/* commit -m x'],
  ['a -C to a missing folder', 'cd <D> && git -C <M> commit -m x'],
  ['a commit in a pipeline', 'cd <D> && echo x | git commit -F -'],
  ['a commit inside bash -c', "cd <D> && bash -c 'git commit -m x'"],
  ['a commit built at run time', 'cd <D> && $X commit -m x; git commit -m x'],
  ['a commit after a wrapper it cannot read', 'cd <D> && sudo ls; git commit -m x'],
  ['a commit in an if branch', 'cd <D> && if x; then git commit -m x; fi'],
  ['PowerShell', 'cd <D>; git commit -m x', { tool: 'PowerShell' }],
  ['PowerShell Set-Location', 'Set-Location <D>; git commit -m x', { tool: 'PowerShell' }],
]) {
  test(`[certain-dir] ${name} is not certain`, () => {
    assert.equal(certain(command, opts), null);
  });
}
test('[certain-dir] no git command at all is not certain', () => {
  const raw = `cd ${D} && ls`;
  assert.equal(certainCommitDir(parse(raw), -1, raw, 'Bash'), null);
});

// ---- audit fixes: nothing the text hides may move the folder or the repository ----
for (const [name, command] of [
  ['an env wrapper that spells GIT_DIR with a backslash', 'cd <D> && env G\\IT_DIR=<O>/.git git commit -m x'],
  ['a prefix that spells GIT_DIR with empty quotes', 'cd <D> && G""IT_DIR=<O>/.git git commit -m x'],
  ['a prefix that spells GIT_DIR in quotes', 'cd <D> && "GIT_DIR"=<O>/.git git commit -m x'],
  ['an assignment line that spells GIT_DIR with a backslash', 'cd <D>; G\\IT_DIR=<O>/.git; git commit -m x'],
  ['a prefix of any other variable', 'cd <D> && FOO=1 git commit -m x'],
  ['a command between the cd and git that holds a variable', 'cd <D> && echo $X && git commit -m x'],
  ['a command between the cd and git that holds a backtick', 'cd <D> && echo `x` && git commit -m x'],
  ['a command between the cd and git that holds an escaped word', 'cd <D> && echo a\\\\b && git commit -m x'],
  ['a cd whose input redirect can fail', 'cd <D> < <M>/input; git commit -m x'],
  ['a cd whose output redirect can fail', 'cd <D> > <M>/out/x; git commit -m x'],
  ['a command between the cd and git with a redirect', 'cd <D> && echo x > <M>/out/x && git commit -m x'],
]) {
  test(`[audit-fix] ${name} is not certain`, () => {
    assert.equal(certain(command), null);
  });
}
for (const [name, command] of [
  ['a plain cd then commit', 'cd <D> && git commit -m x'],
  ['a read-only command between the cd and git', 'cd <D> && ls -la && echo "a b" && git commit -m x'],
  ['a commit message that holds quotes and an equals sign', 'cd <D> && git commit -m "fix: it\'s a=b"'],
]) {
  test(`[audit-fix] ${name} is certain`, () => {
    assert.equal(certain(command), norm(D));
  });
}
