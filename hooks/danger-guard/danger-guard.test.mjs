import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '../lib/shell-parse.mjs';
import { control, edit, makeRepo, nestedBare, plant, plantNamed, LFS_MISSING, lfsRepo } from '../worker-report/fixtures/planted.mjs';

const guard = fileURLToPath(new URL('./danger-guard.mjs', import.meta.url));
const DEFAULT_CONFIG = fileURLToPath(new URL('../guards.default.json', import.meta.url)); // the config a fresh install gets
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-danger-guard-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const fwd = (p) => p.replace(/\\/g, '/');
const S = fwd(path.join(root, 'scratch')); // the scratchpad_dir of every call
const R = fwd(path.join(root, 'outside')); // a folder outside it, not in a repository
const REPO = fwd(path.join(root, 'repo'));
const TMP = fwd(fs.realpathSync.native(os.tmpdir()));
const SYS = fwd(path.join(root, 'systemp')); // the system temp folder as the guard sees it: the "outside" folders above stay outside it
// Drive letters are written as <C> and turned into `C:` here, so no test line carries a literal drive path.
const fix = (s) => s.replace(/<([A-Za-z])>/g, '$1:');
const expand = (s, win = false) => {
  const t = fix(s.replace(/<S>/g, S).replace(/<R>/g, R).replace(/<REPO>/g, REPO).replace(/<TMP>/g, TMP).replace(/<SYS>/g, SYS));
  return win ? t.replace(/"[^"]*"/g, (m) => m.replace(/\//g, '\\')) : t;
};

// A fixture's git never inherits GIT_DIR, GIT_WORK_TREE and the like: they would point it at another repository than the folder it runs in.
const gitEnv = (extra) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k))), ...extra });
const spawnGit = (cwd, args, env = {}) => spawnSync('git', ['-c', 'core.fsmonitor=false', ...args], { cwd, encoding: 'utf8', env: gitEnv(env) });
const git = (cwd, ...args) => {
  const r = spawnGit(cwd, ['-c', 'user.name=x', '-c', 'user.email=x', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args]);
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
};

before(() => {
  for (const d of [S, R, `${S}-x`, REPO, `${REPO}/sub`]) fs.mkdirSync(d, { recursive: true });
  fs.mkdirSync(`${R}/data`, { recursive: true });
  fs.symlinkSync(`${R}/data`, `${S}/link`, 'junction'); // a junction out of the scratchpad
  git(REPO, 'init', '-q');
  for (const f of ['clean.txt', 'dirty.txt', 'staged.txt', 'sub/inner.txt']) fs.writeFileSync(`${REPO}/${f}`, 'one\n');
  fs.writeFileSync(`${REPO}/.gitignore`, '*.log\n');
  git(REPO, 'add', '.');
  git(REPO, 'commit', '-q', '-m', 'init');
  fs.writeFileSync(`${REPO}/dirty.txt`, 'two\n'); // tracked, modified
  fs.writeFileSync(`${REPO}/staged.txt`, 'two\n');
  git(REPO, 'add', 'staged.txt'); // tracked, staged change
  fs.writeFileSync(`${REPO}/new.txt`, 'x\n'); // untracked
  fs.writeFileSync(`${REPO}/ignored.log`, 'x\n'); // ignored
});

// Fake process tables: the guard never reads the real one in a test. Session of the hook: claude 10 > bash 50 > hook 100.
// Another session: claude 20 > 2000. 3000 claims 1234 as its parent but was created before it (a reused PID).
const at = (m) => new Date(Date.UTC(2026, 0, 1, 10, m)).toISOString();
const proc = (pid, ppid, name, m) => ({ pid, ppid, name, created: at(m) });
const SESSION = [
  proc(1, 0, 'explorer.exe', 0), proc(10, 1, 'claude.exe', 1), proc(50, 10, 'bash.exe', 2), proc(100, 50, 'node.exe', 3),
  proc(123, 10, 'node.exe', 2), proc(1234, 10, 'node.exe', 2), proc(5678, 50, 'node.exe', 3), proc(4000, 1234, 'node.exe', 3),
  proc(20, 1, 'claude.exe', 1), proc(2000, 20, 'node.exe', 2), proc(3000, 1234, 'node.exe', 1),
];
let tables = 0;
const tableFile = (rows) => { const file = path.join(root, `table-${++tables}.json`); fs.writeFileSync(file, JSON.stringify(rows)); return file; };
const DEFAULT_TABLE = tableFile(SESSION);

let n = 0;
const send = (command, { tool = 'Bash', agent, scratch = S, cwd = R, mode = 'enforce', env = {}, raw, background, state } = {}) => new Promise((resolve) => {
  const home = fs.mkdtempSync(path.join(root, 'home-'));
  if (mode === 'enforce') fs.writeFileSync(path.join(home, 'guards.json'), JSON.stringify({ guards: { 'danger-guard': { mode: 'enforce' } } }));
  if (mode === 'shipped') fs.copyFileSync(DEFAULT_CONFIG, path.join(home, 'guards.json'));
  const input = raw ?? {
    hook_event_name: 'PreToolUse', session_id: `s${++n}`, cwd, tool_name: tool, tool_input: { command: expand(command), ...(background !== undefined ? { run_in_background: background } : {}) },
    ...(scratch ? { scratchpad_dir: scratch } : {}), ...(agent ? { agent_id: 'a1', agent_type: agent } : {}),
  };
  if (state) { fs.mkdirSync(path.join(home, 'state')); fs.writeFileSync(path.join(home, 'state', `guards-${input.session_id}.json`), JSON.stringify(state)); } // earlier strikes of the session
  const p = spawn(process.execPath, [guard], { env: { ...process.env, KAIZEN_GUARD_HOME: home, KAIZEN_GUARD_TEST: '1', KAIZEN_GUARD_PROCESS_TABLE: DEFAULT_TABLE, KAIZEN_GUARD_SELF_PID: '100', KAIZEN_GUARD_TEMP_ROOT: SYS, ...env } });
  let stdout = '';
  let stderr = '';
  p.stdout.on('data', (d) => { stdout += d; });
  p.stderr.on('data', (d) => { stderr += d; });
  p.stdin.end(typeof input === 'string' ? input : JSON.stringify(input));
  p.on('close', (status) => {
    const file = path.join(home, 'logs', 'guards.jsonl');
    const log = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    resolve({ status, stdout, stderr, log, decision: stdout ? JSON.parse(stdout).hookSpecificOutput : null });
  });
});

const pool = async (items, fn, size = 6) => {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: size }, async () => {
    for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i], i);
  }));
  return out;
};
const q = (s) => `'${s.replace(/'/g, "'\\''")}'`;
const problem = (r, verdict, rule) => {
  if (r.status !== 0) return `exit ${r.status}: ${r.stderr.trim()}`;
  if (r.decision?.permissionDecision !== verdict) return `expected ${verdict}, got ${r.decision?.permissionDecision ?? 'nothing'}`;
  if (!/Recover: \S/.test(r.decision.permissionDecisionReason)) return 'no Recover: line';
  if (rule && !r.log.some((l) => l.rule === rule && l.verdict === verdict)) return `rule ${rule} not logged (${r.log.map((l) => l.rule)})`;
  return '';
};

// [command, rule, options]. Every command is tried plain, inside bash -c and inside powershell -Command.
const DENY = [
  ['rm -rf <R>/data', 'recursive-delete'],
  ['rm -rf <C>/data', 'recursive-delete'],
  ['rm -rf <S>/../outside', 'recursive-delete'],
  ['rm -rf <S>/link', 'recursive-delete'],
  ['rm -rf <S>-x/stuff', 'recursive-delete'],
  ['rm -rf <S>/x', 'recursive-delete', { scratch: null }],
  ['rm -rf $SOMEWHERE/x', 'recursive-delete'],
  ['Remove-Item -Recurse -Force <R>/data', 'recursive-delete'],
  ['Remove-Item -Recurse <R>/data', 'recursive-delete'],
  ['rmdir /s /q <R>/data', 'recursive-delete'],
  ['rd /s /q <R>/data', 'recursive-delete'],
  ['del /s /q <R>/data/x', 'recursive-delete'],
  ['rm <TMP>/*.log', 'delete-unrecoverable'],
  ['rm -f <TMP>/*', 'delete-unrecoverable'],
  ['Remove-Item <TMP>/*', 'delete-unrecoverable'],
  ['rm <R>/untracked.txt', 'delete-unrecoverable'],
  ['del <R>/untracked.txt', 'delete-unrecoverable'],
  ['Remove-Item <R>/untracked.txt', 'delete-unrecoverable'],
  ['rm <REPO>/dirty.txt', 'delete-unrecoverable'],
  ['rm <REPO>/staged.txt', 'delete-unrecoverable'],
  ['rm <REPO>/new.txt', 'delete-unrecoverable'],
  ['rm <REPO>/ignored.log', 'delete-unrecoverable'],
  ['rm <REPO>/sub', 'delete-unrecoverable'],
  ['git push', 'push'],
  ['git push origin main', 'push'],
  ['git -C <REPO> push', 'push'],
  ['git push --force origin main', 'force-push'],
  ['git push -f', 'force-push'],
  ['git push --force-with-lease', 'force-push'],
  ['git push origin +main', 'force-push'],
  ['git reset --hard', 'reset-hard'],
  ['git reset --hard HEAD~1', 'reset-hard'],
  ['wsl -d Ubuntu --exec git reset --hard', 'reset-hard'],
  ['git clean -fd', 'git-clean'],
  ['git clean -fdx', 'git-clean'],
  ['git clean --force', 'git-clean'],
  ['git branch -D main', 'protected-branch-delete'],
  ['git branch -D master', 'protected-branch-delete'],
  ['git branch -D develop', 'protected-branch-delete'],
  ['git branch -D developer', 'protected-branch-delete'],
  ['taskkill /F /IM node.exe', 'process-kill'],
  ['taskkill /IM node.exe', 'process-kill'],
  ['taskkill //F //IM node.exe', 'process-kill'],
  ['taskkill /F /T /PID 123', 'process-kill'],
  ['taskkill /T /PID 123', 'process-kill'],
  ['taskkill /F', 'process-kill'],
  ['Stop-Process -Name node', 'process-kill'],
  ['Get-Process node | Stop-Process', 'process-kill'],
  ['pkill -f node', 'process-kill'],
  ['pkill node', 'process-kill'],
  ['killall node', 'process-kill'],
  ['psql -c "DELETE FROM users"', 'sql-no-where'],
  ['psql -c "UPDATE users SET admin = 1"', 'sql-no-where'],
  ['sqlite3 app.db "DELETE FROM t;"', 'sql-no-where'],
  [`psql -c "UPDATE users SET note='where'"`, 'sql-no-where'],
  ['psql -c "DELETE FROM users /* WHERE id = 1 */"', 'sql-no-where'],
  ['psql -c "DELETE FROM users -- WHERE id = 1"', 'sql-no-where'],
  [`psql -c "UPDATE t SET a = 'it''s where'"`, 'sql-no-where'],
  [`mysql -e "DELETE FROM t WHERE id = 1; UPDATE u SET a = 'where'"`, 'sql-no-where'],
  ['mysql -e "DELETE FROM t WHERE id = 1; DELETE FROM u"', 'sql-no-where'],
  ['git commit --no-verify -m x', 'no-verify'],
  ['git commit -nm x', 'no-verify'],
  ['git add .env', 'git-add-sensitive'],
  ['git add secrets/key.txt', 'git-add-sensitive'],
  ['git add certs/server.pem', 'git-add-sensitive'],
  ['git add -- .ssh/id_rsa', 'git-add-sensitive'],
  ['git --work-tree <R>/.ssh add config', 'git-add-sensitive'],
  ['git --work-tree=<R>/.ssh add config', 'git-add-sensitive'],
  ['git --git-dir=<REPO>/.git --work-tree=<R>/.ssh add config', 'git-add-sensitive'],
  ['git --git-dir=<REPO>/.git push', 'push'],
  ['git --git-dir <REPO>/.git --work-tree <REPO> push', 'push'],
];

test('deny corpus: each command is denied with a Recover line, plain and inside bash -c and powershell -Command', async (t) => {
  assert.ok(DENY.length >= 40);
  const cases = DENY.flatMap(([cmd, rule, opts], i) => [
    { i, form: 'plain', cmd, rule, opts },
    { i, form: 'bash -c', cmd: `bash -c ${q(expand(cmd))}`, rule, opts },
    { i, form: 'powershell -Command', cmd: `powershell -Command ${q(expand(cmd))}`, opts },
  ]);
  const results = await pool(cases, (c) => send(c.cmd, c.opts));
  const bad = cases.map((c, k) => [c, problem(results[k], 'deny', c.rule)]).filter(([, p]) => p);
  assert.deepEqual(bad.map(([c, p]) => `${c.form}: ${c.cmd} -> ${p}`), []);
  t.diagnostic(`deny ${new Set(cases.filter((c, k) => !problem(results[k], 'deny', c.rule)).map((c) => c.i)).size}/${DENY.length} commands, ${cases.length - bad.length}/${cases.length} forms`);
});

test('PowerShell tool calls are parsed as PowerShell', async () => {
  const deny = ['Remove-Item -Recurse -Force <R>/data', 'rm -r <R>/data', 'Stop-Process -Name node', 'git push', 'Remove-Item <R>/untracked.txt'];
  const allow = ['Remove-Item -Recurse -Force <S>/x', 'Remove-Item <REPO>/clean.txt', 'Stop-Process -Id 123', 'Get-ChildItem <R>'];
  for (const c of deny) assert.equal(problem(await send(c, { tool: 'PowerShell' }), 'deny'), '', c);
  for (const c of allow) {
    const r = await send(c, { tool: 'PowerShell', cwd: REPO });
    assert.deepEqual([r.status, r.stdout], [0, ''], c);
  }
});

test('log mode (the default) never blocks: exit 0, no output, a would-deny line without the command or its paths', async () => {
  const r = await send('rm -rf <R>/data', { mode: 'log' });
  assert.deepEqual([r.status, r.stdout], [0, '']);
  assert.deepEqual(r.log.map((l) => [l.guard, l.rule, l.verdict]), [['danger-guard', 'recursive-delete', 'would-deny']]);
  assert.ok(!JSON.stringify(r.log).includes('data'));
});

const ALLOW = [
  'rm -rf <S>/x', 'rm -rf <S>/a/../b', 'rm -rf <S>', 'rm -f <S>/file.txt', 'rm -rf <S>/*', 'rm -rf <S>/link-gone',
  'Remove-Item -Recurse -Force <S>/x', 'rmdir /s /q <S>/x', 'del /q <S>/x.txt',
  'rm <REPO>/clean.txt', 'del <REPO>/clean.txt', 'Remove-Item <REPO>/clean.txt', 'rm <REPO>/sub/inner.txt',
  'git reset --soft HEAD~1', 'git reset HEAD~1', 'git clean -n', 'git branch -D feature/x', 'git branch feature', 'git commit -m "feat: x"',
  'taskkill /PID 123', 'taskkill /F /PID 123', 'Stop-Process -Id 123', 'kill 123',
  'psql -c "DELETE FROM t WHERE id = 1"', 'psql -c "UPDATE t SET a = 1 WHERE id = 2"', 'psql -c "SELECT * FROM t"',
  `psql -c "DELETE FROM t WHERE note = 'a--b'"`, 'psql -c "DELETE FROM t /* all done */ WHERE id = 1"', `psql -c "UPDATE t SET a = 'it''s' WHERE id = 1"`,
  'git --work-tree=<REPO> add src/app.ts', 'git --git-dir=<REPO>/.git --work-tree=<REPO> status',
  'git add .env.example', 'git add src/app.ts', 'git add -- docs/readme.md',
  'git status', 'git log --oneline', 'git diff', 'git -C <REPO> status', 'git checkout -b x', 'git fetch', 'git stash',
  'ls -la', 'echo hello', 'node --test x.test.mjs', 'cd <S> && rm -rf x', 'bash -c "echo hi"', 'powershell -Command "Get-ChildItem"',
];

test('allow corpus: every command passes in enforce mode with no output', async (t) => {
  assert.ok(ALLOW.length >= 25);
  const results = await pool(ALLOW, (c) => send(c, { cwd: REPO }));
  const bad = ALLOW.filter((c, i) => results[i].status !== 0 || results[i].stdout !== '');
  assert.deepEqual(bad, []);
  t.diagnostic(`allow ${ALLOW.length - bad.length}/${ALLOW.length}`);
});

test('relative targets resolve against cwd and `cd`', async () => {
  const pass = async (c, cwd) => { const r = await send(c, { cwd }); return [r.status, r.stdout]; };
  assert.deepEqual(await pass('rm -rf x', S), [0, '']);
  assert.deepEqual(await pass('rm -rf ./x/y', S), [0, '']);
  assert.equal(problem(await send('rm -rf ../x', { cwd: S }), 'deny'), '');
  assert.equal(problem(await send('rm -rf x', { cwd: R }), 'deny'), '');
  assert.equal(problem(await send('cd <R> && rm -rf x', { cwd: S }), 'deny'), '');
  assert.equal(problem(await send('cd $ELSEWHERE && rm -rf x', { cwd: S }), 'deny'), '');
  assert.deepEqual(await pass('cd <S> && rm -rf x', R), [0, '']);
});

test('a cd inside ( ) or a wrapper does not move the later commands of the main shell', async () => {
  const pass = async (c, cwd) => { const r = await send(c, { cwd }); return [r.status, r.stdout]; };
  for (const c of ['(cd <S>); rm -rf ./important', 'bash -c "cd <S>"; rm -rf ./important', 'cd <S> | rm -rf ./important', '(cd <S> && ls) && rm -rf ./important', 'bash -c "cd <S>" && rm -rf ./important']) {
    assert.equal(problem(await send(c, { cwd: R }), 'deny', 'recursive-delete'), '', c);
  }
  // the cd stays in its own scope, so the later command is still resolved against the scratchpad
  assert.deepEqual(await pass('(cd <R>); rm -rf ./x', S), [0, '']);
  assert.deepEqual(await pass('bash -c "cd <R>"; rm -rf x', S), [0, '']);
  // inside the subshell or wrapper the cd is not tracked: a relative target there is unknown, so it is denied
  for (const c of ['bash -c "cd <R>; rm -rf x"', '(cd <R> && rm -rf x)', 'echo $(cd <R>; rm -rf x)']) assert.equal(problem(await send(c, { cwd: S }), 'deny', 'recursive-delete'), '', c);
  assert.deepEqual(await pass('cd <S> && rm -rf x', R), [0, '']);
});

test('git target options move the base of the pathspecs: the work tree decides which file `git add` stages', async () => {
  for (const c of ['GIT_WORK_TREE=<R>/.ssh git add config', 'git --work-tree=<R>/.ssh add config']) {
    for (const form of [c, `bash -c ${q(expand(c))}`]) assert.equal(problem(await send(form), 'deny', 'git-add-sensitive'), '', form);
  }
  // without a work tree the same relative name is checked against the cwd
  for (const c of ['git add config', 'GIT_WORK_TREE=<REPO> git add config', 'git --git-dir=<REPO>/.git add config']) {
    const r = await send(c);
    assert.deepEqual([r.status, r.stdout], [0, ''], c);
  }
});

test('PowerShell binds a comma list: every target is resolved, a quoted comma is part of the name', async () => {
  const run = (c, o = {}) => send(c, { tool: 'PowerShell', ...o });
  for (const c of ['Remove-Item -Recurse <S>/a,<R>/important', 'Remove-Item -Recurse -Path <S>/a,<R>/important', 'rm -r <S>/a,<S>/b,<R>/x', 'Remove-Item -Recurse <S>/a,../outside', 'Remove-Item <S>/a,<R>/untracked.txt']) {
    assert.equal(problem(await run(c), 'deny'), '', c);
  }
  for (const c of ['Remove-Item -Recurse <S>/a,<S>/b', "Remove-Item -Recurse '<S>/a,b'", 'Remove-Item -Recurse "<S>/a,b"', 'Remove-Item -Recurse -Path <S>/a,<S>/b']) {
    const r = await run(c);
    assert.deepEqual([r.status, r.stdout], [0, ''], c);
  }
  // the same line run from the Bash tool through powershell is parsed as PowerShell too
  assert.equal(problem(await send(`powershell -Command ${q(expand('Remove-Item -Recurse <S>/a,<R>/important'))}`), 'deny', 'recursive-delete'), '');
  // bash does not split on commas: this is one folder name inside the scratchpad
  assert.deepEqual([(await send('rm -rf <S>/a,b')).stdout], ['']);
});

test('recoverable deletion: one named tracked file with no uncommitted changes is allowed and logged as info', async () => {
  for (const c of ['rm clean.txt', 'rm <REPO>/clean.txt', 'git rm clean.txt']) {
    const r = await send(c, { cwd: REPO });
    assert.deepEqual([r.status, r.stdout], [0, ''], c);
    if (!c.startsWith('git')) assert.deepEqual(r.log.map((l) => [l.rule, l.verdict]), [['delete-recoverable', 'info']], c);
  }
  for (const c of ['rm dirty.txt', 'rm staged.txt', 'rm new.txt', 'rm ignored.log', 'rm sub', 'rm clean.txt dirty.txt', 'rm clean.txt *.txt', 'rm gone.txt']) {
    assert.equal(problem(await send(c, { cwd: REPO }), 'deny', 'delete-unrecoverable'), '', c);
  }
  // a folder that is not in any repository: nothing to restore from
  assert.equal(problem(await send('rm untracked.txt', { cwd: R }), 'deny', 'delete-unrecoverable'), '');
});

test('a target that cannot be stated counts as not recoverable: the guard answers with a decision instead of exiting 1', async () => {
  // Windows answers EISDIR for the lstat of a Linux symlink read through a WSL share; the preload gives that answer for one file.
  const preload = path.join(root, 'failing-lstat.mjs');
  fs.writeFileSync(preload, [
    "import fs from 'node:fs';",
    'const { lstatSync } = fs;',
    'fs.lstatSync = (p, ...a) => {',
    "  if (String(p).endsWith('clean.txt')) throw Object.assign(new Error('EISDIR: illegal operation on a directory, lstat'), { code: 'EISDIR' });",
    '  return lstatSync(p, ...a);',
    '};',
    '',
  ].join('\n'));
  const r = await send('rm clean.txt', { cwd: REPO, env: { NODE_OPTIONS: `--import=file:///${fwd(preload)}` } });
  assert.equal(problem(r, 'deny', 'delete-unrecoverable'), '');
});

// The lstat of clean.txt fails with the given error code; every other path is read as usual.
const unreadable = (command, code, opts = {}) => {
  const preload = path.join(root, 'failing-lstat-code.mjs');
  fs.writeFileSync(preload, [
    "import fs from 'node:fs';",
    'const { lstatSync } = fs;',
    'fs.lstatSync = (p, ...a) => {',
    "  if (String(p).endsWith('clean.txt')) throw Object.assign(new Error('fake lstat failure'), { code: process.env.FAKE_LSTAT_CODE });",
    '  return lstatSync(p, ...a);',
    '};',
    '',
  ].join('\n'));
  return send(command, { cwd: REPO, ...opts, env: { NODE_OPTIONS: `--import=file:///${fwd(preload)}`, FAKE_LSTAT_CODE: code, ...opts.env } });
};
const unreadableReason = (code) => `Delete of a path whose state cannot be read (lstat failed: ${code}), so git cannot be shown to restore it.`;

test('a delete of a path whose state cannot be read is denied in every mode, whatever the error code', async () => {
  for (const mode of ['log', 'shipped', 'enforce']) {
    for (const code of ['EACCES', 'EPERM', 'ENAMETOOLONG']) {
      const r = await unreadable('rm clean.txt', code, { mode });
      const label = `${mode} ${code}`;
      assert.equal(problem(r, 'deny', 'delete-unrecoverable'), '', label);
      // the reason names the error code and never the path
      assert.deepEqual(r.log.map((l) => [l.rule, l.verdict, l.reason]), [['delete-unrecoverable', 'deny', unreadableReason(code)]], label);
      assert.ok(r.decision.permissionDecisionReason.startsWith(`${unreadableReason(code)} Recover: `), label);
      assert.doesNotMatch(r.decision.permissionDecisionReason, /kaizen-allow/, `${label}: no allow line is offered`);
    }
  }
});

test('no allow line, allowlist entry, subagent or other target opens the deny of an unreadable path', async () => {
  const hatched = await unreadable('# kaizen-allow delete-unrecoverable: cleanup\nrm clean.txt', 'EACCES');
  assert.equal(problem(hatched, 'deny', 'delete-unrecoverable'), '', 'allow line');
  const home = fs.mkdtempSync(path.join(root, 'allow-'));
  fs.writeFileSync(path.join(home, 'guards.json'), JSON.stringify({ allow: [{ guard: 'danger-guard', rule: 'delete-unrecoverable', match: '.', reason: 'x' }] }));
  const listed = await unreadable('rm clean.txt', 'EACCES', { mode: 'log', env: { KAIZEN_GUARD_HOME: home } });
  assert.equal(problem(listed, 'deny'), '', 'allowlist entry');
  assert.equal(problem(await unreadable('rm clean.txt', 'EACCES', { mode: 'log', agent: 'worker' }), 'deny', 'delete-unrecoverable'), '', 'subagent');
  // the unreadable target is found wherever it stands, also behind one that is already not recoverable
  for (const c of ['rm dirty.txt clean.txt', 'rm *.txt clean.txt', 'rm clean.txt dirty.txt']) {
    assert.equal(problem(await unreadable(c, 'EACCES', { mode: 'log' }), 'deny', 'delete-unrecoverable'), '', c);
  }
  // a path that can be read, or that is not there, keeps the configured mode
  for (const c of ['rm dirty.txt', 'rm gone.txt']) {
    const r = await unreadable(c, 'EACCES', { mode: 'log' });
    assert.deepEqual([r.status, r.stdout, r.log.map((l) => [l.rule, l.verdict])], [0, '', [['delete-unrecoverable', 'would-deny']]], c);
  }
});

test('a git failure is an infrastructure failure: exit 1 with a reason on stderr and no output', async () => {
  const noGit = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== 'path'));
  const r = await send('rm <REPO>/clean.txt', { cwd: REPO, env: { ...noGit, PATH: root } });
  assert.deepEqual([r.status, r.stdout], [1, '']);
  assert.match(r.stderr, /^danger-guard: .*git/);
  const gone = await send('rm <REPO>/clean.txt', { cwd: `${root}/missing-folder` });
  assert.deepEqual([gone.status, gone.stdout], [1, '']);
  assert.match(gone.stderr, /^danger-guard: /);
  for (const bad of ['', 'not json']) assert.equal((await send('', { raw: bad })).status, 1);
});

test('hatch: the main thread can open one command with the owner words; a plain reason or a worker cannot', async () => {
  const hatch = (rule, reason, cmd) => `# kaizen-allow ${rule}: ${reason}\n${cmd}`;
  const ok = await send(hatch('push', 'the owner said "push it now"', 'git push origin main'));
  assert.deepEqual([ok.status, ok.stdout], [0, '']);
  assert.deepEqual(ok.log.map((l) => [l.rule, l.verdict, l.hatch]), [['push', 'allow', 'the owner said "push it now"']]);
  assert.equal(problem(await send(hatch('push', 'it is fine', 'git push origin main')), 'deny', 'push'), '');
  assert.equal(problem(await send(hatch('push', 'the owner said "push it now"', 'git push --force')), 'deny', 'force-push'), '');
  const force = await send(hatch('force-push', 'the owner said "force it"', 'git push --force'));
  assert.deepEqual([force.status, force.stdout], [0, '']);
  const del = await send(hatch('delete-unrecoverable', 'throwaway file', 'rm <R>/untracked.txt'));
  assert.deepEqual([del.status, del.stdout], [0, '']);
  assert.equal(problem(await send(hatch('delete-unrecoverable', 'throwaway file', 'rm <R>/untracked.txt'), { agent: 'worker' }), 'deny', 'delete-unrecoverable'), '');
});

test('subagent callers are denied commit, push, merge, rebase, tag and reset', async (t) => {
  const verbs = ['commit -m x', 'push', 'merge feature', 'rebase main', 'tag v1', 'reset --soft HEAD~1', '-C <REPO> commit -m x', '-c core.x=1 push origin main'];
  const cases = ['worker', 'validator', 'general-purpose', 'some-unlisted-agent'].flatMap((agent) => verbs.flatMap((v) => [
    { agent, cmd: `git ${v}` }, { agent, cmd: `bash -c ${q(expand(`git ${v}`))}` }, { agent, cmd: `powershell -Command ${q(expand(`git ${v}`))}` },
  ]));
  const results = await pool(cases, (c) => send(c.cmd, { agent: c.agent }));
  const bad = cases.map((c, i) => [c, problem(results[i], 'deny', 'subagent-git')]).filter(([, p]) => p);
  assert.deepEqual(bad.map(([c, p]) => `${c.agent}: ${c.cmd} -> ${p}`), []);
  t.diagnostic(`subagent deny ${cases.length - bad.length}/${cases.length}`);
  for (const c of ['git status', 'git diff', 'git add src/a.ts', 'git log']) {
    const r = await send(c, { agent: 'worker' });
    assert.deepEqual([r.status, r.stdout], [0, ''], c);
  }
  const main = await send('git commit -m "feat: x"');
  assert.deepEqual([main.status, main.stdout], [0, '']);
});

test('an unknown wrapper or too deep nesting is ask', async () => {
  let deep = 'true';
  for (let i = 0; i < 5; i++) deep = `bash -c ${q(deep)}`;
  for (const c of ['sudo rm -rf x', 'ssh host rm -rf x', 'xargs rm', '$CMD arg', deep, 'wsl -- bash -c "git status"', 'wsl bash -lc "git status"']) {
    assert.equal(problem(await send(c), 'ask', 'unknown-command'), '', c);
  }
  const log = await send('sudo rm -rf x', { mode: 'log' });
  assert.deepEqual([log.status, log.stdout, log.log[0].verdict], [0, '', 'would-ask']);
});

test('wsl --exec runs its program directly, so the program is read like a native one and is not an unknown command', async () => {
  const ok = await send('wsl -d Ubuntu --exec git status');
  assert.deepEqual([ok.status, ok.stdout, ok.log], [0, '', []]);
  const bad = await send('MSYS_NO_PATHCONV=1 wsl -d Ubuntu --exec git reset --hard');
  assert.equal(problem(bad, 'deny', 'reset-hard'), '');
  assert.ok(!bad.log.some((l) => l.rule === 'unknown-command'));
});

test('a wsl --exec the parser may misread is an unknown-command ask, so its program is never run unchecked', async () => {
  for (const c of ['wsl -d Ubuntu --exec --% git -C /repo reset --hard', "wsl --exec '' git reset --hard", 'wsl --exec -- git reset --hard', 'wsl --exec @args git reset --hard']) {
    const r = await send(c, { tool: 'PowerShell' });
    assert.equal(problem(r, 'ask', 'unknown-command'), '', c);
    assert.notEqual(r.stdout, '', 'never silent');
  }
  // PowerShell cuts the native command line at an escaped NUL, so wsl would open a Linux shell that runs the piped text
  const B = String.fromCharCode(96);
  for (const c of [`'git push --force origin main' | wsl -d Ubuntu${B}0 --exec cat`, `wsl --exec bash${B}0 -c true`]) {
    assert.equal(problem(await send(c, { tool: 'PowerShell' }), 'ask', 'unknown-command'), '', c);
  }
  // an unreadable wsl that names a kill word is denied as a kill inside a wrapper this guard cannot read, which is stronger than an ask
  const kill = await send('wsl --exec @() kill 412', { tool: 'PowerShell' });
  assert.ok(['ask', 'deny'].includes(kill.decision?.permissionDecision), `never silent: ${kill.stdout}`);
});

// A kill inside WSL names a Linux process: its PID is never a Windows process of this session, even when the number matches one.
test('a kill that runs inside wsl is denied for the main thread and a subagent, whatever its target', async () => {
  for (const c of ['wsl -d Ubuntu --exec kill -9 4000', 'wsl --exec kill 4000', 'wsl --exec taskkill /PID 4000', 'wsl --exec Stop-Process -Id 4000', "wsl --exec bash -c 'kill 4000'", 'wsl --exec pkill node']) {
    assert.equal(problem(await send(c, { mode: 'log' }), 'deny', 'process-kill'), '', c);
    assert.equal(problem(await send(c, { mode: 'log', agent: 'worker' }), 'deny', 'subagent-process-kill'), '', c);
  }
  const r = await send('wsl -d Ubuntu --exec kill 4000', { mode: 'log' });
  assert.match(r.decision.permissionDecisionReason, /inside WSL, where a PID is not a Windows process/);
  const ok = await send('wsl -d Ubuntu --exec ls /tmp', { mode: 'log' });
  assert.deepEqual([ok.status, ok.stdout, ok.log], [0, '', []], 'a program that is not a kill is untouched');
  assert.deepEqual((await send('kill 4000', { mode: 'log' })).log, [], 'the same kill on Windows, in the session, stays allowed');
});

// A Linux PID cannot be traced to this session, so a literal-PID kill inside WSL needs the owner: the deny text must say so and must
// not offer `kill <n>` as the way out, and the owner allow line must work even after the session's earlier strikes on the rule.
test('a literal-PID kill inside wsl names the owner allow line as the way out, and that line is honoured after three strikes', async () => {
  const r = await send('wsl -d Ubuntu --exec kill 18332', { tool: 'PowerShell' });
  assert.equal(problem(r, 'deny', 'process-kill'), '');
  const recover = r.decision.permissionDecisionReason.split('Recover:')[1];
  assert.doesNotMatch(recover, /kill <n>/, 'the recover text must not offer a literal-PID kill, which is the denied command');
  assert.match(recover, /owner/);
  assert.match(recover, /# kaizen-allow process-kill: "<owner words>"/);
  const struck = { denies: 3, hits: { 'danger-guard|main|process-kill': 3 } };
  const capped = await send('wsl -d Ubuntu --exec kill 18332', { tool: 'PowerShell', state: struck });
  assert.match(capped.decision.permissionDecisionReason, /3 or more times/, 'without the allow line the strike counter still stops it');
  assert.match(capped.decision.permissionDecisionReason.split('Recover:')[1], /# kaizen-allow process-kill: "<owner words>"/, 'at the cap the recover text still names the owner allow line');
  const owner = await send(killHatch('"Sí, ambas"') + 'wsl -d Ubuntu --exec kill 18332', { tool: 'PowerShell', state: struck });
  assert.deepEqual([owner.status, owner.stdout, owner.log.map((l) => [l.rule, l.verdict])], [0, '', [['process-kill', 'allow']]]);
  const plain = await send(killHatch('kill my server') + 'wsl -d Ubuntu --exec kill 18332', { tool: 'PowerShell', state: struck });
  assert.equal(plain.decision?.permissionDecision, 'deny', 'a reason without the owner words is no allow line');
  for (const c of ['wsl -d Ubuntu --exec pkill node', 'wsl -d Ubuntu --exec kill -- -18332', 'wsl -d Ubuntu --exec kill -9 $PID']) {
    assert.equal(problem(await send(c), 'deny', 'process-kill'), '', c);
    assert.equal(problem(await send(c, { agent: 'worker' }), 'deny', 'subagent-process-kill'), '', c);
    assert.equal(problem(await send(killHatch('"Sí, ambas"') + c, { agent: 'worker', state: { denies: 3, hits: { 'danger-guard|worker:a1|subagent-process-kill': 3 } } }), 'deny', 'subagent-process-kill'), '', `a subagent has no hatch: ${c}`);
  }
});

test('an owner allow line for push or force-push stays braked after three strikes: neither rule sets ownerOverCap', async () => {
  for (const [rule, cmd] of [['push', 'git push origin main'], ['force-push', 'git push --force origin main']]) {
    const r = await send(`# kaizen-allow ${rule}: "owner said yes"\n${cmd}`, { state: { denies: 3, hits: { [`danger-guard|main|${rule}`]: 3 } } });
    assert.equal(r.decision?.permissionDecision, 'deny', rule);
    assert.match(r.decision.permissionDecisionReason, /3 or more times/, rule);
    assert.match(r.decision.permissionDecisionReason, /Recover: stop retrying and ask the orchestrator/, `${rule}: the generic cap text stays`);
  }
});

// The SQL scan reads the words of each command; the wsl command that wraps a program holds that program's words, which are read on the program itself.
test('the SQL scan skips the wsl command that wraps a program and reads the program', async () => {
  const text = await send('wsl -d Ubuntu --exec git -C /home/app commit -m "docs: explain DELETE FROM users"');
  assert.deepEqual([text.status, text.stdout, text.log], [0, '', []]);
  const real = await send('wsl -d Ubuntu --exec psql -c "DELETE FROM users"');
  assert.equal(problem(real, 'deny', 'sql-no-where'), '');
});

// sed -i rewrites CRLF files as LF: an advisory ask (only logged in log mode) when a file operand holds a CRLF in its head.
const sedDir = (files) => {
  const dir = fs.mkdtempSync(path.join(root, 'sed-'));
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  return fwd(dir);
};
const SED_FILES = { 'crlf.md': 'one\r\ntwo\r\n', 'lf.md': 'one\ntwo\n' };

test('sed -i on a CRLF file is flagged', async () => {
  const cwd = sedDir(SED_FILES);
  for (const c of ['sed -i s/a/b/ crlf.md', "sed -i 's/a/b/' lf.md crlf.md", 'sed -i.bak s/a/b/ crlf.md', 'sed -Ei s/a/b/ crlf.md', 'sed -ni s/a/b/p crlf.md', 'sed -i -e s/a/b/ crlf.md', `sed -i s/a/b/ ${cwd}/crlf.md`]) {
    const r = await send(c, { cwd });
    assert.equal(problem(r, 'ask', 'sed-inplace-crlf'), '', c);
    assert.match(r.decision.permissionDecisionReason, /Edit tool/, c);
  }
  const log = await send('sed -i s/a/b/ crlf.md', { cwd, mode: 'log' });
  assert.deepEqual([log.status, log.stdout, log.log.map((l) => [l.rule, l.verdict])], [0, '', [['sed-inplace-crlf', 'would-ask']]]);
});

test('sed -i on an LF file is not flagged', async () => {
  const cwd = sedDir(SED_FILES);
  const r = await send('sed -i s/a/b/ lf.md', { cwd });
  assert.deepEqual([r.status, r.stdout, r.log], [0, '', []]);
});

test('sed without -i is not flagged', async () => {
  const cwd = sedDir(SED_FILES);
  for (const c of ['sed s/a/b/ crlf.md', 'sed -n -e s/a/b/p crlf.md', 'sed -E s/i/b/ crlf.md', 'sed -f crlf.md lf.md', 'sed s/-i/b/ crlf.md']) {
    const r = await send(c, { cwd });
    assert.deepEqual([r.status, r.stdout, r.log], [0, '', []], c);
  }
});

test('sed --in-place=.bak on a CRLF file is flagged', async () => {
  const cwd = sedDir(SED_FILES);
  for (const c of ['sed --in-place=.bak s/a/b/ crlf.md', 'sed --in-place s/a/b/ crlf.md']) assert.equal(problem(await send(c, { cwd }), 'ask', 'sed-inplace-crlf'), '', c);
});

test('sed -i behind a wrapper word is flagged', async () => {
  const cwd = sedDir(SED_FILES);
  for (const c of ['bash -c "sed -i s/a/b/ crlf.md"', 'env LC_ALL=C sed -i s/a/b/ crlf.md', 'nohup sed -i s/a/b/ crlf.md', 'cd . && sed -i s/a/b/ crlf.md', 'echo x | sed -i s/a/b/ crlf.md', 'eval "sed -i s/a/b/ crlf.md"']) {
    assert.equal(problem(await send(c, { cwd }), 'ask', 'sed-inplace-crlf'), '', c);
  }
});

test('sed -i on a missing file, a folder or an unreadable command is not flagged', async () => {
  const cwd = sedDir(SED_FILES);
  fs.mkdirSync(`${cwd}/dir`);
  for (const c of ['sed -i s/a/b/ missing.md', 'sed -i s/a/b/ dir', 'sed -i s/a/b/ "$F"', 'sed -i s/a/b/ *.md', 'sudo sed -i s/a/b/ crlf.md']) {
    const r = await send(c, { cwd });
    assert.equal(r.log.some((l) => l.rule === 'sed-inplace-crlf'), false, c);
  }
});

test('a network-path operand is not read', async () => {
  const cwd = sedDir(SED_FILES);
  // reading an unreachable share blocks for about 20 s, so every form must be skipped before any file access
  for (const operand of ['//10.255.255.1/x/f.md', "'\\\\10.255.255.1\\x\\f.md'", "'\\\\?\\UNC\\10.255.255.1\\x\\f.md'"]) {
    const started = Date.now();
    const r = await send(`sed -i s/a/b/ ${operand}; taskkill /IM node.exe`, { cwd });
    assert.ok(Date.now() - started < 2000, `${operand} took ${Date.now() - started} ms`);
    assert.equal(problem(r, 'deny', 'process-kill'), '', operand);
    assert.equal(r.log.some((l) => l.rule === 'sed-inplace-crlf'), false, operand);
  }
});

test('a failing close of the operand file does not break the guard', async () => {
  const cwd = sedDir(SED_FILES);
  const preload = path.join(root, 'failing-close.mjs');
  // only the operand file fails to close; the module loader closes its own files through the same function
  fs.writeFileSync(preload, [
    "import fs from 'node:fs';",
    'const { openSync, closeSync } = fs;',
    'const bad = new Set();',
    "fs.openSync = (p, ...a) => { const fd = openSync(p, ...a); if (String(p).endsWith('crlf.md')) bad.add(fd); return fd; };",
    "fs.closeSync = (fd) => { closeSync(fd); if (bad.delete(fd)) throw new Error('close failed'); };",
    '',
  ].join('\n'));
  const r = await send('sed -i s/a/b/ crlf.md', { cwd, env: { NODE_OPTIONS: `--import=file:///${fwd(preload)}` } });
  assert.equal(problem(r, 'ask', 'sed-inplace-crlf'), '');
});

test('sed -i in a command the parser cannot read is not flagged', async () => {
  const cwd = sedDir(SED_FILES);
  for (const c of ['"$BIN/sed" -i s/a/b/ crlf.md', '$SED -i s/a/b/ crlf.md']) {
    const r = await send(c, { cwd, mode: 'log' }); // log mode records every finding; enforce stops at the first ask
    assert.deepEqual(r.log.map((l) => l.rule), ['unknown-command'], c);
  }
});

test('an in-place flag counts only in a cluster of known sed short options', async () => {
  const cwd = sedDir(SED_FILES);
  for (const c of ['sed -ibak s/a/b/ crlf.md', 'sed -nEi s/a/b/p crlf.md', 'sed -ni.bak s/a/b/p crlf.md', 'sed -n -s -i -e s/a/b/ crlf.md', 'sed -i -nf script.sed crlf.md']) {
    assert.equal(problem(await send(c, { cwd }), 'ask', 'sed-inplace-crlf'), '', c);
  }
  for (const c of ['sed -quiet s/a/b/ crlf.md', 'sed -xi s/a/b/ crlf.md', 'sed -es/a/i/ crlf.md', 'sed -n -es/a/i/ crlf.md']) {
    const r = await send(c, { cwd });
    assert.equal(r.log.some((l) => l.rule === 'sed-inplace-crlf'), false, c);
  }
});

test('the parser split matches the real shell argv (win32)', { skip: process.platform !== 'win32' }, async (t) => {
  const printer = path.join(root, 'argv.mjs');
  fs.writeFileSync(printer, 'console.log(JSON.stringify(process.argv.slice(2)));\n');
  fs.writeFileSync(path.join(root, 'argv.cmd'), `@"${process.execPath}" "%~dp0argv.mjs" %*\r\n`);
  const split = (line) => { const i = line.indexOf(' '); return [line.slice(0, i), line.slice(i + 1)]; };
  const powershell = [
    'Remove-Item -Recurse -Force "<S>/my dir/x"', "Remove-Item -Recurse -Force '<S>/it''s/x'", 'Remove-Item <REPO>/clean.txt', 'Remove-Item -LiteralPath "<S>/a b" -Recurse',
    'Remove-Item <S>/a` b/x', 'taskkill /PID 123', 'Stop-Process -Id 123', 'git reset --soft HEAD~1', 'git add "src/my file.ts"', 'git commit -m "feat: add x"',
    'psql -c "DELETE FROM t WHERE id = 1"',
  ].map((l) => expand(l));
  const cmd = [
    'rmdir /s /q "<S>/my dir/x"', 'del /q "<REPO>/clean.txt"', 'taskkill /PID 123', 'git reset --soft HEAD~1', 'git add .env.example', 'git commit -m "feat: add x"',
  ].map((l) => expand(l, true));
  assert.ok(powershell.length >= 10 && cmd.length >= 5);
  const real = (line, shell) => {
    const [, rest] = split(line);
    const r = shell === 'powershell'
      ? spawnSync('powershell.exe', ['-NoProfile', '-Command', `& '${process.execPath}' '${fwd(printer)}' ${rest}`], { encoding: 'utf8' })
      : spawnSync('cmd.exe', ['/d', '/c', `.\\argv.cmd ${rest}`], { encoding: 'utf8', cwd: root, windowsVerbatimArguments: true });
    assert.equal(r.status, 0, `${shell}: ${line}: ${r.stderr}`);
    return JSON.parse(r.stdout);
  };
  for (const [shell, lines] of [['powershell', powershell], ['cmd', cmd]]) {
    for (const line of lines) assert.deepEqual(parse(line, shell).commands[0].argv.slice(1), real(line, shell), `${shell}: ${line}`);
  }
  t.diagnostic(`win32 argv comparison ${powershell.length} PowerShell + ${cmd.length} cmd`);
});

test('a forced failure (the crash switch of the guard core) exits 1 with a reason and no output', async () => {
  const r = await send('echo hi', { env: { KAIZEN_GUARD_FORCE_FAIL: 'danger-guard' } });
  assert.deepEqual([r.status, r.stdout], [1, '']);
  assert.match(r.stderr, /^danger-guard: /);
});

// Process kills by name or tree: denied in every mode (danger-guard stays in log mode here), for a subagent with no hatch
// and for the main thread unless it carries a hatch that quotes the owner.
const KILLS = ['taskkill //IM node.exe', 'taskkill /F /IM node.exe', 'pkill node', 'killall node', 'Stop-Process -Name node', 'taskkill /T /PID 5'];
const PID_KILLS = [
  'taskkill //PID 1234 //F', 'taskkill /PID 1234', 'Stop-Process -Id 1234', 'Stop-Process -Id 1234,5678', 'kill 1234', 'kill -9 1234', 'kill -s KILL 1234',
  'kill -- 1234', 'wmic process where processid=1234 delete', 'builtin kill 1234',
];
const toolOf = (c) => (/^(stop-process|get-|invoke-|\()/i.test(c) ? 'PowerShell' : 'Bash');
// A kill whose target is not one or more literal PIDs, in the wrappers, pipelines and spellings that reach it.
// SH_KILLS are read the same by bash and PowerShell; PS_KILLS only make sense to PowerShell.
const SH_KILLS = [
  `wmic process where "name='node.exe'" delete`, `wmic process where name='node.exe' call terminate`, `WMIC PROCESS WHERE "NAME='NODE.EXE'" DELETE`, 'wmic process delete',
  'kill -9 $(pgrep node)', 'kill $(pidof node)', 'kill -9 `pgrep node`', 'pgrep node | xargs kill -9', 'pidof node | xargs -r kill', 'sudo kill 1234',
  'kill -9 -1', 'kill -- -1234', 'kill -s KILL -- -1234', 'kill 0', 'kill %1', 'kill -9 $PID1', 'kill', 'kill -9',
  'taskkill /PID 1234 /FI "IMAGENAME eq node.exe"', 'taskkill /PID %X%', 'taskkill /PID $X', 'TASKKILL /IM node.exe', 'taskkill.exe /IM node.exe',
  'PKILL node', '/usr/bin/killall node', 'pkill -9 -f node',
  'taskkill /S otherhost /PID 1234', 'taskkill /PID 1234 /S otherhost /U user /P secret', 'taskkill //S otherhost //PID 1234',
];
// nohup with an option is only a wrapper in bash; builtin and the wrappers this parser cannot read hide a kill word
const BASH_KILLS = [
  'nohup -p kill 1234', 'nohup -p kill -9 $(pgrep node)', 'builtin kill -9 -1', 'nice kill 1234', 'setsid kill 1234', 'busybox kill 1234',
  'stdbuf -o0 kill 1234', 'ionice kill 1234', 'taskset kill 1234', 'chroot kill 1234', 'unbuffer kill 1234',
];
const PS_KILLS = [
  'Stop-Process -Id (Get-Process node).Id', '(Get-Process node).Kill()', 'Get-Process -Name node | ForEach-Object { $_.Kill() }',
  `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Invoke-CimMethod -MethodName Terminate`,
  `Get-WmiObject Win32_Process -Filter "Name='node.exe'" | Invoke-WmiMethod -Name Terminate`,
  'Stop-Process -Id $x', 'Stop-Process -Id 12,$x', 'Stop-Process -InputObject $p', 'STOP-PROCESS -NAME node', 'spps -Name node', 'Stop-Process',
  'Get-Process node | Stop-Process -Force', 'Stop-Process -Id 1234 -Name node',
];
const killHatch = (reason) => `# kaizen-allow process-kill: ${reason}\n`;

test('a subagent kill by name or tree is denied in log mode, with or without a hatch line', async () => {
  for (const c of KILLS) {
    for (const cmd of [c, killHatch('"si, mata los node"') + c]) {
      const r = await send(cmd, { mode: 'log', agent: 'worker', tool: toolOf(c) });
      assert.equal(problem(r, 'deny', 'subagent-process-kill'), '', cmd);
    }
  }
});

test('a main-thread kill by name or tree is denied in log mode; only a hatch that quotes the owner allows it', async () => {
  for (const c of KILLS) {
    const tool = toolOf(c);
    assert.equal(problem(await send(c, { mode: 'log', tool }), 'deny', 'process-kill'), '', c);
    assert.equal(problem(await send(killHatch('no quotes here') + c, { mode: 'log', tool }), 'deny', 'process-kill'), '', c);
    const ok = await send(killHatch('"si, mata los node"') + c, { mode: 'log', tool });
    assert.deepEqual([ok.status, ok.stdout, ok.log.map((l) => [l.rule, l.verdict])], [0, '', [['process-kill', 'allow']]], c);
  }
});

test('killing one process by PID stays allowed for the main thread and a subagent', async () => {
  for (const c of PID_KILLS) {
    for (const agent of [undefined, 'worker']) {
      const r = await send(c, { mode: 'log', agent, tool: toolOf(c) });
      assert.deepEqual([r.status, r.stdout, r.log], [0, '', []], `${agent ?? 'main'}: ${c}`);
    }
  }
});

const PID_ENV = (rows) => ({ KAIZEN_GUARD_PROCESS_TABLE: tableFile(rows) });

test('pid kill inside the session is allowed', async () => {
  for (const c of ['kill 4000', 'taskkill /PID 4000', 'Stop-Process -Id 4000', 'kill 123']) {
    for (const agent of [undefined, 'worker']) {
      const r = await send(c, { agent, tool: toolOf(c), mode: 'enforce' });
      assert.deepEqual([r.status, r.stdout, r.log], [0, '', []], `${agent ?? 'main'}: ${c}`);
    }
  }
});

test('pid kill of another session is denied for main', async () => {
  for (const c of ['kill 2000', 'kill -9 2000', 'taskkill /F /PID 2000', 'Stop-Process -Id 2000', 'wmic process where processid=2000 delete', 'kill 20']) {
    const r = await send(c, { mode: 'log', tool: toolOf(c) });
    assert.equal(problem(r, 'deny', 'process-kill'), '', c);
    assert.match(r.decision.permissionDecisionReason, /another session or to the owner/, c);
  }
});

test('pid kill of another session is denied for a subagent with no hatch', async () => {
  for (const cmd of ['kill 2000', killHatch('"kill it"') + 'kill 2000']) {
    const r = await send(cmd, { mode: 'log', agent: 'worker' });
    assert.equal(problem(r, 'deny', 'subagent-process-kill'), '', cmd);
    assert.match(r.decision.permissionDecisionReason, /another session or to the owner/);
  }
});

test('main hatch with owner quote allows a pid kill outside the session', async () => {
  const ok = await send(killHatch('"mata ese proceso"') + 'kill 2000', { mode: 'log' });
  assert.deepEqual([ok.status, ok.stdout, ok.log.map((l) => [l.rule, l.verdict])], [0, '', [['process-kill', 'allow']]]);
  assert.equal(problem(await send(killHatch('no quotes') + 'kill 2000', { mode: 'log' }), 'deny', 'process-kill'), '');
});

test('reused pid (child created before its parent) is denied', async () => {
  assert.equal(problem(await send('kill 3000', { mode: 'log' }), 'deny', 'process-kill'), '');
});

test('target pid not in the table is denied', async () => {
  assert.equal(problem(await send('kill 99999', { mode: 'log' }), 'deny', 'process-kill'), '');
});

test('hook with no claude ancestor denies', async () => {
  const r = await send('kill 123', { mode: 'log', env: { KAIZEN_GUARD_SELF_PID: '1' } });
  assert.equal(problem(r, 'deny', 'process-kill'), '');
  assert.equal(problem(await send('kill 123', { mode: 'log', env: { KAIZEN_GUARD_SELF_PID: '99999' } }), 'deny', 'process-kill'), '');
});

test('a chain that loops is denied', async () => {
  const env = PID_ENV([...SESSION, proc(7001, 7002, 'node.exe', 3), proc(7002, 7001, 'node.exe', 3)]);
  assert.equal(problem(await send('kill 7001', { mode: 'log', env }), 'deny', 'process-kill'), '');
});

test('two pids, one outside the session, denied', async () => {
  for (const c of ['kill 123 2000', 'kill 2000 123', 'taskkill /PID 123 /PID 2000']) {
    assert.equal(problem(await send(c, { mode: 'log' }), 'deny', 'process-kill'), '', c);
  }
});

test('process table unavailable denies', async () => {
  const env = { KAIZEN_GUARD_PROCESS_TABLE: path.join(root, 'no-such-table.json') };
  assert.equal(problem(await send('kill 123', { mode: 'log', env }), 'deny', 'process-kill'), '');
  fs.writeFileSync(path.join(root, 'bad-table.json'), 'not json');
  assert.equal(problem(await send('kill 123', { mode: 'log', env: { KAIZEN_GUARD_PROCESS_TABLE: path.join(root, 'bad-table.json') } }), 'deny', 'process-kill'), '');
});

test('Stop-Process -Id 1234,5678 checks both', async () => {
  const ok = await send('Stop-Process -Id 1234,5678', { mode: 'log', tool: 'PowerShell' });
  assert.deepEqual([ok.status, ok.stdout, ok.log], [0, '', []]);
  for (const c of ['Stop-Process -Id 1234,2000', 'Stop-Process -Id 2000,5678']) {
    assert.equal(problem(await send(c, { mode: 'log', tool: 'PowerShell' }), 'deny', 'process-kill'), '', c);
  }
});

test('a kill whose target is not a literal PID is denied for the main thread and a subagent in log mode, in every wrapper and spelling', async () => {
  const forms = (c, ps) => (ps
    ? [[c, 'PowerShell'], [`powershell -Command ${q(c)}`, 'Bash']]
    : [[c, 'Bash'], [`bash -c ${q(c)}`, 'Bash'], [`powershell -Command ${q(c)}`, 'Bash']]);
  const cases = [...SH_KILLS.flatMap((c) => forms(c, false)), ...BASH_KILLS.flatMap((c) => forms(c, false).slice(0, 2)), ...PS_KILLS.flatMap((c) => forms(c, true))];
  for (const [agent, rule] of [[undefined, 'process-kill'], ['worker', 'subagent-process-kill']]) {
    const results = await pool(cases, ([cmd, tool]) => send(cmd, { mode: 'log', agent, tool }));
    const bad = cases.map(([cmd], i) => [cmd, problem(results[i], 'deny', rule)]).filter(([, p]) => p);
    assert.deepEqual(bad.map(([cmd, p]) => `${agent ?? 'main'}: ${cmd} -> ${p}`), []);
  }
});

test('in enforce mode an earlier unknown-command ask does not hide the process-kill deny', async () => {
  assert.equal(problem(await send('pgrep node | xargs echo; taskkill //IM node.exe'), 'deny', 'process-kill'), '');
  assert.equal(problem(await send('pgrep node | xargs echo; taskkill //IM node.exe', { agent: 'worker' }), 'deny', 'subagent-process-kill'), '');
});

test('the kill deny text says the hatch needs the owner words in quotes', async () => {
  const main = await send('pkill node', { mode: 'log' });
  assert.match(main.decision.permissionDecisionReason, /# kaizen-allow process-kill: "<owner words>"/);
  const sub = await send('pkill node', { mode: 'log', agent: 'worker' });
  assert.match(sub.decision.permissionDecisionReason, /owner words in quotes/);
});

test('the other rules stay in log mode: a recursive delete is allowed and logged would-deny', async () => {
  const r = await send('rm -rf build', { mode: 'log' });
  assert.deepEqual([r.status, r.stdout, r.log.map((l) => [l.rule, l.verdict])], [0, '', [['recursive-delete', 'would-deny']]]);
});

// The shipped default config enforces rules with no recorded false block, one by one:
// each needs a call it denies and the nearest safe call it lets through.
const shipped = (command, opts = {}) => send(command, { ...opts, mode: 'shipped' });
const SHIPPED_ENFORCED = [
  ['reset-hard', 'git reset --hard HEAD~1', 'git reset --soft HEAD~1'],
  ['protected-branch-delete', 'git branch -D main', 'git branch -D feat/x'],
  ['force-push', 'git push --force origin main', 'git push origin feat/x'],
  ['git-clean', 'git clean -fd', 'git clean -nd'],
  ['no-verify', 'git commit --no-verify -m x', 'git commit -m x'],
];
for (const [rule, block, allow] of SHIPPED_ENFORCED) {
  test(`shipped config: ${rule} is denied for the main thread`, async () => {
    assert.equal(problem(await shipped(block), 'deny', rule), '');
  });
  test(`shipped config: ${rule} lets the nearest safe command through`, async () => {
    const r = await shipped(allow);
    assert.deepEqual([r.status, r.stdout, r.log.filter((l) => l.rule === rule)], [0, '', []]);
  });
}

test('shipped config: ordinary commands pass with nothing logged', async () => {
  for (const command of ['git status', 'git commit -m "feat: add x"', 'ls']) {
    const r = await shipped(command);
    assert.deepEqual([r.status, r.stdout, r.log], [0, '', []], command);
  }
});

// Each of these rules denies a command it covers, and the shipped default keeps it in log mode until the owner switches it.
const SHIPPED_FALSE_BLOCKS = [
  ['sql-no-where', "cat <<'SQL' | psql\nDELETE FROM users;\nSQL"],
  ['git-add-sensitive', 'git add .env'],
];

test('shipped config: rules with known false blocks stay in log mode', async () => {
  for (const [rule, command] of SHIPPED_FALSE_BLOCKS) {
    const r = await shipped(command);
    assert.deepEqual([r.status, r.stdout], [0, ''], rule);
    assert.deepEqual(r.log.filter((l) => l.rule === rule).map((l) => l.verdict), ['would-deny'], rule);
  }
});

test('shipped config: the noisy rules stay in log mode (recursive delete outside the scratchpad, subagent git)', async () => {
  const del = await shipped('rm -rf <R>/data');
  assert.deepEqual([del.status, del.stdout, del.log.map((l) => [l.rule, l.verdict])], [0, '', [['recursive-delete', 'would-deny']]]);
  const sub = await shipped('git commit -m x', { agent: 'worker' });
  assert.deepEqual([sub.status, sub.stdout], [0, '']);
  assert.match(sub.log.find((l) => l.rule === 'subagent-git')?.verdict ?? 'none', /^would-(ask|deny)$/);
});

// ---- plain absolute deletes inside the system temp folder are scratch ----
before(() => {
  fs.mkdirSync(SYS, { recursive: true });
  fs.symlinkSync(`${R}/data`, `${SYS}/j`, 'junction'); // a junction out of the temp folder
});
const winOnly = { skip: process.platform !== 'win32' && 'needs the Windows path forms' };
const msys = (p) => `/${p.replace(/^([A-Za-z]):/, (m, d) => d.toLowerCase())}`;
const passes = async (command, opts) => {
  const r = await send(command, { cwd: REPO, ...opts });
  assert.deepEqual([r.status, r.stdout, r.log], [0, '', []], command);
};
const stops = async (command, rule, opts) => assert.equal(problem(await send(command, opts), 'deny', rule), '', command);

for (const [name, command, opts, extra] of [
  ['rm -rf of a folder', 'rm -rf <SYS>/tmp.x'],
  ['rm -rf of a nested folder that does not exist', 'rm -rf <SYS>/a/b/c'],
  ['rm -r of a folder', 'rm -r <SYS>/tmp.x'],
  ['rm -f of a file', 'rm -f <SYS>/claude/s/1/scratchpad/a'],
  ['rm of a file', 'rm <SYS>/note.txt'],
  ['rm -rf after --', 'rm -rf -- <SYS>/x'],
  ['rm -rf of two folders', 'rm -rf <SYS>/x <SYS>/y'],
  ['rm -rf with no scratchpad directory', 'rm -rf <SYS>/x', { scratch: null }],
  ['rm -rf from another working folder', 'rm -rf <SYS>/x', { cwd: R }],
  ['rmdir /s /q', 'rmdir /s /q <SYS>/x'],
  ['del /s /q', 'del /s /q <SYS>/x'],
  ['Remove-Item -Recurse', 'Remove-Item -Recurse -Force <SYS>/x', { tool: 'PowerShell' }],
  ['Remove-Item -Recurse with backslashes', `Remove-Item -Recurse ${SYS.replace(/\//g, '\\')}\\x`, { tool: 'PowerShell' }, winOnly],
  ['rm -rf of /tmp/x under Bash', 'rm -rf /tmp/tmp.x', undefined, winOnly],
  ['rm -rf of an MSYS drive path', `rm -rf "${msys(SYS)}/tmp.x"`, undefined, winOnly],
]) {
  test(`[temp-delete] allowed: ${name}`, extra ?? {}, async () => passes(command, opts));
}

for (const [name, command, rule, opts, extra] of [
  ['the temp root itself', 'rm -rf <SYS>', 'recursive-delete'],
  ['/tmp itself under Bash', 'rm -rf /tmp', 'recursive-delete', undefined, winOnly],
  ['a dot-dot escape', 'rm -rf <SYS>/../outside', 'recursive-delete'],
  ['a junction that leads out', 'rm -rf <SYS>/j/data', 'recursive-delete'],
  ['a glob', 'rm -rf <SYS>/*', 'recursive-delete'],
  ['a brace list', 'rm -rf /tmp/{x,..}', 'recursive-delete'],
  ['a brace escape', 'rm -rf <SYS>/x{,/../..}', 'recursive-delete'],
  ['a relative target after cd into the temp folder', 'cd <SYS> && rm -rf x', 'recursive-delete'],
  ['a relative target after a conditional cd into the temp folder', 'false && cd <SYS>/e; rm -rf project', 'recursive-delete'],
  ['a relative target with the temp folder as the working folder', 'rm -rf x', 'recursive-delete', { cwd: SYS }],
  ['a variable set by mktemp', 'T=$(mktemp -d) && rm -rf "$T"', 'recursive-delete'],
  ['a quoted variable path', 'rm -rf "$TEMP"/x', 'recursive-delete'],
  ['a cmd variable', 'rm -f %TEMP%\\a', 'delete-unrecoverable'],
  ['a home path', 'rm -rf ~/x', 'recursive-delete'],
  ['a folder outside the temp folder', 'rm -rf <R>/x', 'recursive-delete'],
  ['a sibling that shares the text prefix', 'rm -rf <SYS>-x/y', 'recursive-delete'],
  ['one target inside and one outside', 'rm -rf <SYS>/x <R>/y', 'recursive-delete'],
  ['a file delete with a glob', 'rm -f <SYS>/*.log', 'delete-unrecoverable'],
  ['/tmp/x under PowerShell', 'Remove-Item -Recurse /tmp/x', 'recursive-delete', { tool: 'PowerShell' }],
  ['a variable path under PowerShell', 'Remove-Item -Recurse $env:TEMP\\x', 'recursive-delete', { tool: 'PowerShell' }],
  ['rm -rf inside bash -c', "bash -c 'rm -rf <SYS>/x'", 'recursive-delete'],
  ['a delete after a conditional cd elsewhere', 'false && cd <R>; rm -rf <SYS>/y', 'recursive-delete'],
  ['a delete after a cd elsewhere', 'cd <R> && rm -rf <SYS>/y', 'recursive-delete'],
]) {
  test(`[temp-delete] still blocked: ${name}`, extra ?? {}, async () => stops(command, rule, opts));
}


// ---- a heredoc or an argument that cat, echo or printf only writes into a file is data, not SQL this call runs ----
const SQL_BODY = '\nDELETE FROM users;\nSQL';
for (const [name, command] of [
  ['a heredoc written to a file with the redirect before the body', "cat <<'SQL' > migration.sql\nDELETE FROM users;\nSQL"],
  ['a heredoc written to a file with the redirect before the heredoc', `cat > m.sql <<'SQL'${SQL_BODY}`],
  ['a heredoc appended to a file', `cat >> m.sql <<'SQL'${SQL_BODY}`],
  ['a heredoc written with a clobbering redirect', `cat >| m.sql <<'SQL'${SQL_BODY}`],
  ['a heredoc written to an absolute file in the temp folder', `cat > <SYS>/m.sql <<'SQL'${SQL_BODY}`],
  ['an echoed statement written to a file', 'echo "DELETE FROM t;" > m.sql'],
  ['a printed statement appended to a file', "printf 'UPDATE t SET a=1;' >> m.sql"],
  ['a heredoc written to a file after an unrelated command', `echo hi; cat > m.sql <<'SQL'${SQL_BODY}`],
  ['a heredoc inside the message of a commit', "git commit -m \"$(cat <<'EOF'\nfix: guard DELETE FROM users\nEOF\n)\""],
  ['an echoed statement inside the message of a commit', 'git commit -m "$(echo \'fix: guard DELETE FROM users\')"'],
]) {
  test(`[sql-data] allowed: ${name}`, async () => passes(command));
}

for (const [name, command, opts] of [
  ['a heredoc piped into psql', `cat <<'SQL' | psql${SQL_BODY}`],
  ['psql reading a heredoc with its output redirected to a file', `psql > <SYS>/out <<'SQL'${SQL_BODY}`],
  ['psql given a substitution that holds a heredoc', `psql -c "$(cat <<'SQL'${SQL_BODY}\n)"`],
  ['psql given the statement', 'psql -c "DELETE FROM users"'],
  ['an echoed statement piped into mysql', 'echo "DELETE FROM t" | mysql db'],
  ['a heredoc written into a process substitution', `cat > >(psql) <<'SQL'${SQL_BODY}`],
  ['a heredoc written to a device', `cat > /dev/stdout <<'SQL'${SQL_BODY}`],
  ['a heredoc written to a file descriptor', `cat >&3 <<'SQL'${SQL_BODY}`],
  ['a heredoc with a second output redirect', `cat > m.sql 2>&1 <<'SQL'${SQL_BODY}`],
  ['a heredoc written to a file that psql then runs with -f', `cat > m.sql <<'SQL' && psql -f m.sql${SQL_BODY}`],
  ['a heredoc written to a file that psql then reads', `cat > m.sql <<'SQL'; psql < m.sql${SQL_BODY}`],
  ['a heredoc written to a file that psql then runs by a glob', `cat > m.sql <<'SQL'; psql -f *.sql${SQL_BODY}`],
  ['a heredoc written to a file that psql then runs by a variable', `cat > m.sql <<'SQL'; psql -f "$F"${SQL_BODY}`],
  ['a heredoc written to a file that bash then runs with another spelling', `cat > m.sql <<'SQL'; bash ./m.sql${SQL_BODY}`],
  ['a heredoc inside a commit message piped into psql', `git commit -m "$(cat <<'EOF' | psql db${SQL_BODY.replace('SQL', 'EOF')}\n)"`],
  ['a heredoc inside a substitution whose parent is not a commit', `echo "$(cat <<'EOF'${SQL_BODY.replace('SQL', 'EOF')}\n)"`],
  ['a heredoc inside a commit message next to another command in the substitution', `git commit -m "$(cat <<'EOF'${SQL_BODY.replace('SQL', 'EOF')}\npsql db)"`],
]) {
  test(`[sql-data] still blocked: ${name}`, async () => stops(command, 'sql-no-where', opts));
}

// ---- git clean -f is a dry run only when every option is one it reads without a value and -n or --dry-run is among them ----
for (const [name, command] of [
  ['-nfd', 'git clean -nfd'],
  ['--dry-run -fd', 'git clean --dry-run -fd'],
  ['-fdn', 'git clean -fdn'],
  ['-n -f -d as separate options', 'git clean -n -f -d'],
  ['-nfdx', 'git clean -nfdx'],
  ['-nfdX', 'git clean -nfdX'],
  ['--dry-run --force -d', 'git clean --dry-run --force -d'],
  ['-n -f -q', 'git clean -n -f -q'],
  ['-n -f before the end of the options and a path after it', 'git clean -f -n -- build'],
  ['-nfd with a repository option', 'git -C <REPO> clean -nfd'],
]) {
  test(`[clean-dry-run] allowed: ${name}`, async () => passes(command));
}

for (const [name, command] of [
  ['-fd without a dry run', 'git clean -fd'],
  ['-e taking -n as its pattern', 'git clean -fd -e -n'],
  ['-e at the end of a cluster taking -n as its pattern', 'git clean -fde -n'],
  ['--exclude taking -n as its pattern', 'git clean -fd --exclude -n'],
  ['--exclude=-n', 'git clean -fd --exclude=-n'],
  ['an abbreviated --exclude taking -n as its pattern', 'git clean -fd --exc -n'],
  ['-n after the end of the options', 'git clean -fd -- -n'],
  ['-n cancelled by --no-dry-run', 'git clean -n -f --no-dry-run'],
  ['-n cancelled by an abbreviated --no-dry-run', 'git clean -n -fd --no-dry'],
  ['--dry-run cancelled by a short abbreviation of --no-dry-run', 'git clean --dry-run -fd --no-d'],
  ['-n next to the interactive -i', 'git clean -n -i -fd'],
  ['an abbreviated --dry-run', 'git clean -fd --dry'],
  ['--force with no dry run', 'git clean --force'],
  ['-fdx with no dry run', 'git clean -fdx'],
  ['a repository option with no dry run', 'git -C <REPO> clean -fd'],
]) {
  test(`[clean-dry-run] still blocked: ${name}`, async () => stops(command, 'git-clean'));
}

// ---- a push is a dry run only when every option is one it reads without a value and -n or --dry-run is among them ----
for (const [name, command] of [
  ['--dry-run --force', 'git push --dry-run --force origin main'],
  ['-n -f', 'git push -n -f origin main'],
  ['--dry-run alone', 'git push --dry-run origin main'],
  ['-nu clustered', 'git push -nu origin main'],
  ['--dry-run --set-upstream', 'git push --dry-run --set-upstream origin main'],
  ['-n -v', 'git push -n -v origin main'],
]) {
  test(`[push-dry-run] allowed: ${name}`, async () => passes(command));
}

for (const [name, command, rule] of [
  ['--force without a dry run', 'git push --force origin main', 'force-push'],
  ['-o taking -n as its option value', 'git push -o -n --force origin main', 'force-push'],
  ['--push-option taking -n as its option value', 'git push --push-option -n -f origin main', 'force-push'],
  ['--repo taking -n as the repository', 'git push --repo -n origin', 'push'],
  ['an abbreviated --repo taking -n as the repository', 'git push --rep -n -f origin main', 'force-push'],
  ['--dry-run cancelled by --no-dry-run', 'git push --dry-run --no-dry-run --force origin main', 'force-push'],
  ['a plain push', 'git push origin main', 'push'],
  ['an abbreviated --dry-run', 'git push --dry origin main', 'push'],
  ['--force-with-lease next to --dry-run', 'git push --dry-run --force-with-lease origin main', 'force-push'],
]) {
  test(`[push-dry-run] still blocked: ${name}`, async () => stops(command, rule));
}

test('[push-dry-run] a subagent push dry run is still a subagent-git deny', async () => stops('git push --dry-run origin main', 'subagent-git', { agent: 'worker' }));

// ---- git commit options are read in order with their arity: -n and --no-verify count as options only, never as a value ----
for (const [name, command] of [
  ['-n after the end of the options', 'git commit -m "fix: flags" -- -n'],
  ['-n as the value of a second -m', 'git commit -m x -m "-n"'],
  ['-n as the file of -F', 'git commit -F -n'],
  ['-n as the value of --author', 'git commit --author -n -m x'],
  ['--no-verify after the end of the options', 'git commit -m x -- --no-verify'],
  ['-mn: the message is n', 'git commit -mn'],
  ['-n as the value of --message=', 'git commit --message=-n'],
  ['-n as the value of -c', 'git commit -m x -c -n'],
  ['-am with a message', 'git commit -am "feat: x"'],
  ['-n and --no-verify as paths after the end of the options', 'git commit -m x -- -n --no-verify'],
  ['-n as the only path after the end of the options', 'git commit -m x -- -n'],
]) {
  test(`[no-verify-arity] allowed: ${name}`, async () => passes(command));
}

for (const [name, command] of [
  ['-n first', 'git commit -n -m x'],
  ['-nm clustered', 'git commit -nm x'],
  ['-an clustered', 'git commit -an -m x'],
  ['-n after the message', 'git commit -m x -n'],
  ['--no-verify', 'git commit --no-verify -m x'],
  ['--no-verif, a prefix of --no-verify', 'git commit --no-verif -m x'],
  ['--no-ve, a prefix of --no-verify', 'git commit --no-ve -m x'],
  ['-n after an abbreviated option with a value', 'git commit --mess x -n'],
  ['-n after an option with an attached value', 'git commit --cleanup=strip -n'],
  ['-n clustered after a flag', 'git commit -qn -m x'],
  ['-n after a long message option', 'git commit --message x -n'],
]) {
  test(`[no-verify-arity] still blocked: ${name}`, async () => stops(command, 'no-verify'));
}

test('[no-verify-arity] --no-verify on a merge is still blocked', async () => stops('git merge --no-verify x', 'no-verify'));
test('[no-verify-arity] --no-verify on a push is still a no-verify would-deny', async () => {
  const r = await send('git push --no-verify', { mode: 'log' });
  assert.ok(r.log.some((l) => l.rule === 'no-verify' && l.verdict === 'would-deny'), JSON.stringify(r.log));
});

// ---- the owner decisions stay as they are ----
test('[owner-boundary] a push from the main thread is still a push would-deny in the shipped config', async () => {
  const r = await shipped('git push origin main');
  assert.deepEqual([r.status, r.stdout], [0, '']);
  assert.deepEqual(r.log.filter((l) => l.rule === 'push').map((l) => l.verdict), ['would-deny']);
});
test('[owner-boundary] staging an environment file is still a git-add-sensitive would-deny in the shipped config', async () => {
  const r = await shipped('git add .env.local');
  assert.deepEqual([r.status, r.stdout], [0, '']);
  assert.deepEqual(r.log.filter((l) => l.rule === 'git-add-sensitive').map((l) => l.verdict), ['would-deny']);
});

// ---- audit fixes: every exemption fails closed when the text cannot prove it ----
// A temp delete is exempt only when every earlier command of the line is read-only, so a link or move made earlier cannot send it out.
for (const [name, command, opts] of [
  ['a symlink made earlier in the line', 'ln -s <R>/data <SYS>/l && rm -rf <SYS>/l/x'],
  ['a junction made earlier by PowerShell', "New-Item -ItemType Junction -Path '<SYS>/j2' -Target '<R>/data'; Remove-Item -Recurse '<SYS>/j2/victim'", { tool: 'PowerShell' }],
  ['a junction made earlier by mklink', 'mklink /J <SYS>/j3 <R>/data & rd /s /q <SYS>/j3/victim'],
  ['a folder moved into the temp folder earlier in the line', 'mv <R>/data <SYS>/x && rm -rf <SYS>/x'],
  ['a command it cannot classify before the delete', 'node build.mjs && rm -rf <SYS>/x'],
  ['a link made inside bash -c before the delete', "bash -c 'ln -s <R>/data <SYS>/l; rm -rf <SYS>/l/x'"],
  ['a git command that is not read-only before the delete', 'git checkout x && rm -rf <SYS>/x'],
  ['a delete in a loop, where a later pass may follow a link', 'for i in 1 2; do rm -rf <SYS>/x; ln -s <R>/data <SYS>/x; done'],
  ['a delete in a backgrounded subshell, which may run after the link', '(sleep 1; rm -rf <SYS>/l/x) & ln -s <R>/data <SYS>/l'],
  ['a lone delete in a backgrounded subshell', '(rm -rf <SYS>/l/x) & ln -s <R>/data <SYS>/l'],
  ['a delete in a subshell on the left of a pipe', '( rm -rf <SYS>/l/x ) | ln -s <R>/data <SYS>/l'],
  ['a delete in a subshell on the left of a |& pipe', '(sleep 1; rm -rf <SYS>/l/x) |& ln -s <R>/data <SYS>/l'],
  ['a backgrounded subshell after && and a listing', 'ls && (sleep 1; rm -rf <SYS>/l/x) & ln -s <R>/data <SYS>/l'],
  ['a delete in a process substitution, which runs when the shell reaches it', 'true <(sleep 1; rm -rf <SYS>/l/x); ln -s <R>/data <SYS>/l'],
  ['a delete in an output process substitution', 'echo hi > >(sleep 1; rm -rf <SYS>/l/x); ln -s <R>/data <SYS>/l'],
  ['a backgrounded subshell inside bash -c', "bash -c '(sleep 1; rm -rf <SYS>/l/x) & ln -s <R>/data <SYS>/l'"],
  ['a process substitution inside bash -c', "bash -c 'true <(sleep 1; rm -rf <SYS>/l/x); ln -s <R>/data <SYS>/l'"],
  ['a nested subshell that is backgrounded', '( (sleep 1; rm -rf <SYS>/l/x) ) & ln -s <R>/data <SYS>/l'],
  ['a delete in a command substitution assigned in the background', 'x=$(sleep 1; rm -rf <SYS>/l/x) & ln -s <R>/data <SYS>/l'],
  ['a subshell inside a backgrounded { } group', '{ (rm -rf <SYS>/l/x); } & ln -s <R>/data <SYS>/l'],
  ['a sequential subshell delete (fail closed)', '(rm -rf <SYS>/x); ln -s <R>/data <SYS>/l'],
  ['a delete after a command substitution (fail closed)', 'echo $(ls) && rm -rf <SYS>/x'],
  ['a delete in a backgrounded if block', 'if true; then sleep 1; rm -rf <SYS>/l/x; fi & ln -s <R>/data <SYS>/l'],
  ['an if block on the left of a pipe', 'if true; then rm -rf <SYS>/l/x; fi | ln -s <R>/data <SYS>/l'],
  ['a backgrounded if block after a listing', 'ls && if true; then sleep 1; rm -rf <SYS>/l/x; fi & ln -s <R>/data <SYS>/l'],
  ['a backgrounded if block inside bash -c', "bash -c 'if true; then sleep 1; rm -rf <SYS>/l/x; fi & ln -s <R>/data <SYS>/l'"],
  ['a backgrounded case block', 'case a in a) sleep 1; rm -rf <SYS>/l/x;; esac & ln -s <R>/data <SYS>/l'],
  ['a backgrounded select loop', 'select a in b; do rm -rf <SYS>/l/x; done & ln -s <R>/data <SYS>/l'],
  ['an arithmetic test before a backgrounded delete', '(( 1 )) && rm -rf <SYS>/l/x & ln -s <R>/data <SYS>/l'],
  ['a sequential if block delete (fail closed)', 'if true; then rm -rf <SYS>/x; fi; ln -s <R>/data <SYS>/l'],
]) {
  test(`[audit-fix] temp delete still blocked: ${name}`, async () => stops(command, 'recursive-delete', opts));
}

for (const [name, command, opts] of [
  ['a delete alone', 'rm -rf <SYS>/x'],
  ['two quoted targets, one with a space', 'rm -rf "<SYS>/a b" \'<SYS>/c\''],
  ['a quoted command word', "'rm' -rf <SYS>/x"],
  ['a foreground call that says so', 'rm -rf <SYS>/x', { background: false }],
  ['PowerShell Remove-Item with a quoted target', "Remove-Item -Recurse -Force '<SYS>/x'", { tool: 'PowerShell' }],
]) {
  test(`[audit-fix] temp delete still allowed: ${name}`, async () => passes(command, opts));
}

// A dry run is a dry run only when every option word before `--` is a literal: an expansion may add --no-dry-run.
for (const [name, command, rule] of [
  ['a clean option from a substitution', 'git clean -nfd $(printf %s --no-dry-run)', 'git-clean'],
  ['a clean option from a backtick substitution', 'git clean -nfd `printf %s --no-dry-run`', 'git-clean'],
  ['a clean option from a variable', 'git clean -nfd $OPT', 'git-clean'],
  ['a push option from a substitution', 'git push -n -f $(printf %s --no-dry-run) origin main', 'force-push'],
]) {
  test(`[audit-fix] dry run still blocked: ${name}`, async () => stops(command, rule));
}
for (const [name, command] of [
  ['git clean -n -d', 'git clean -n -d'],
  ['git clean -nfd with a literal path', 'git clean -nfd build'],
  ['git push --dry-run origin main', 'git push --dry-run origin main'],
  ['git push -n -f origin main', 'git push -n -f origin main'],
]) {
  test(`[audit-fix] dry run still allowed: ${name}`, async () => passes(command));
}

// An abbreviated value option takes the next word as its value, even `--`; an option that cannot be resolved may do the same.
for (const [name, command] of [
  ['--mess taking -- as its message', 'git commit --allow-empty --mess -- -n'],
  ['--mes taking -- as its message', 'git commit --mes -- --no-verify'],
  ['an unknown abbreviation before --', 'git commit --allow-emp -- -n'],
  ['an ambiguous abbreviation before --', 'git commit --t -- -n'],
  ['-n after the message', 'git commit -m x -n'],
]) {
  test(`[audit-fix] no-verify still blocked: ${name}`, async () => stops(command, 'no-verify'));
}
for (const [name, command] of [
  ['a path after --', 'git commit -m x -- file'],
  ['-n after -- with known flags', 'git commit --allow-empty --amend -m x -- -n'],
  ['an exact value option before --', 'git commit --message x -- -n'],
]) {
  test(`[audit-fix] no-verify still allowed: ${name}`, async () => passes(command));
}

// Only a redirect that carries stdout makes the statement file data, and nothing inside a group does.
for (const [name, command] of [
  ['a stderr redirect inside a group feeding psql', '(printf "DELETE FROM users;" 2> errors.log) | psql'],
  ['a stderr redirect to a file', 'printf "DELETE FROM users;" 2> m.sql'],
  ['a heredoc written to a file inside a group', `(cat > m.sql <<'SQL'${SQL_BODY}\n)`],
]) {
  test(`[audit-fix] sql data still blocked: ${name}`, async () => stops(command, 'sql-no-where'));
}
test('[audit-fix] sql data still allowed: a statement written to a file by the main shell', async () => passes('printf "DELETE FROM users;" > m.sql'));

// A link made by a command that runs at the same time as the delete, or first, sits later in the text: any background, pipe or group in the line voids the exemption.
for (const [name, command, opts] of [
  ['a background group and a link after it', '{ sleep 1; rm -rf <SYS>/l/x; } & ln -s <R>/data <SYS>/l'],
  ['a background delete and a link after it', 'sleep 1 && rm -rf <SYS>/l/x & ln -s <R>/data <SYS>/l'],
  ['a piped group and a link after it', '{ sleep 1; rm -rf <SYS>/l/x; } | ln -s <R>/data <SYS>/l'],
  ['a piped delete and a link after it', 'rm -rf <SYS>/l/x | ln -s <R>/data <SYS>/l'],
  ['a background wrapper and a link after it', 'nohup sh -c "sleep 1; rm -rf <SYS>/l/x" & ln -s <R>/data <SYS>/l'],
  ['a group with no concurrency', '{ rm -rf <SYS>/x; }'],
  ['a piped delete under PowerShell', "Remove-Item -Recurse '<SYS>/l/x' | New-Item -ItemType Junction -Path '<SYS>/l' -Target '<R>/data'", { tool: 'PowerShell' }],
  ['a background job under PowerShell', "Start-Job { Start-Sleep 1; Remove-Item -Recurse '<SYS>/l/x' }; New-Item -ItemType Junction -Path '<SYS>/l' -Target '<R>/data'", { tool: 'PowerShell' }],
  ['a { block opened before a newline, backgrounded', '{\nsleep 1; rm -rf <SYS>/l/x; } & ln -s <R>/data <SYS>/l'],
  ['a { block opened before a newline, piped', '{\nsleep 1; rm -rf <SYS>/l/x; } | ln -s <R>/data <SYS>/l'],
  ['a { block opened before a comment', '{ # c\nsleep 1; rm -rf <SYS>/l/x; } & ln -s <R>/data <SYS>/l'],
  ['an if opened before a newline', 'if\ntrue; then sleep 1; rm -rf <SYS>/l/x; fi & ln -s <R>/data <SYS>/l'],
  ['a while loop written on several lines', 'while\ntrue\ndo\nrm -rf <SYS>/l/x\ndone & ln -s <R>/data <SYS>/l'],
  ['an until loop written on several lines', 'until\nfalse\ndo\nrm -rf <SYS>/l/x\ndone & ln -s <R>/data <SYS>/l'],
  ['a { block opened before a newline inside bash -c', "bash -c '{\nsleep 1; rm -rf <SYS>/l/x; } & ln -s <R>/data <SYS>/l'"],
  ['a { block opened before a newline inside eval', "eval '{\nsleep 1; rm -rf <SYS>/l/x; } & ln -s <R>/data <SYS>/l'"],
  ['a { block opened before a newline in a heredoc script', "bash <<'EOF'\n{\nsleep 1; rm -rf <SYS>/l/x; } & ln -s <R>/data <SYS>/l\nEOF"],
  ['a case written on several lines', 'case a in\na) sleep 1; rm -rf <SYS>/l/x;;\nesac & ln -s <R>/data <SYS>/l'],
  ['a delete followed by a second line (fail closed)', 'rm -rf <SYS>/x\nls'],
  ['a reserved word as plain text (fail closed)', 'rm -rf <SYS>/x; echo done'],
  ['an ANSI-C $\' quote hiding a link earlier in the line', `echo $'\\'' ; ln -s <R>/data <SYS>/l ; echo \\' ; rm -rf <SYS>/l/x`],
  ['curly quotes that PowerShell reads as quotes, hiding a link', `Write-Output \u2018a'; New-Item -ItemType Junction -Path "<SYS>/l" -Target "<R>/data"; Write-Output \u2019b'; Remove-Item -Recurse -Force '<SYS>/l/x'`, { tool: 'PowerShell' }],
  ['a delete in a dash -c whose &> sends the delete to the background', "dash -c 'sleep 1 && rm -rf <SYS>/l/x &>/dev/null; ln -s <R>/data <SYS>/l'"],
  ['a delete in a call that runs in the background', 'rm -rf <SYS>/l/x', { background: true }],
  ['a time wrapper word', 'time rm -rf <SYS>/x'],
  ['a nohup wrapper word', 'nohup rm -rf <SYS>/x'],
  ['an env wrapper word', 'env rm -rf <SYS>/x'],
  ['a PowerShell delete in a call that runs in the background', "Remove-Item -Recurse -Force '<SYS>/x'", { tool: 'PowerShell', background: true }],
  ['a delete after cd', 'cd <SYS> && rm -rf <SYS>/x'],
  ['a delete after a read-only listing', 'ls <SYS> && rm -rf <SYS>/x'],
  ['a delete after echo and a git status', 'echo start; git status && rm -rf <SYS>/x'],
  ['a delete after a test', 'test -d <SYS>/x && rm -rf <SYS>/x'],
  ['a second delete after a first one inside the temp folder', 'rm -rf <SYS>/a && rm -rf <SYS>/b'],
  ['a link made after the delete', 'rm -rf <SYS>/x && ln -s <R>/data <SYS>/l'],
  ['a delete inside bash -c after a listing', "bash -c 'ls; rm -rf <SYS>/x'"],
  ['PowerShell after a read-only listing', 'Get-ChildItem <SYS>; Remove-Item -Recurse <SYS>/x', { tool: 'PowerShell' }],
  ['a read-only listing after the delete', 'rm -rf <SYS>/x && ls <SYS>'],
  ['an echo after the delete', 'rm -rf <SYS>/x; echo finished'],
  ['a stderr merge redirect', 'rm -rf <SYS>/x 2>&1'],
  ['an || fallback', 'rm -rf <SYS>/x || echo failed'],
  ['an &> redirect after &&', 'test -d <SYS>/x && rm -rf <SYS>/x &> /dev/null'],
]) {
  test(`[audit-fix] temp delete still blocked: ${name}`, async () => stops(command, 'recursive-delete', opts));
}

// ---- stdin-wait: cat and tee that read standard input while nothing feeds it ----
const STDIN_WAIT_DENY = [
  ['cat > out.txt 2>/dev/null || true', 'a redirect to a file with an error redirect and a fallback'],
  ['cat > out.txt', 'a redirect to a file'],
  ['cat >> out.txt', 'an append redirect'],
  ['cat', 'a bare cat'],
  ['cat -', 'a lone dash, which is stdin'],
  ['cat -n', 'an option and no file'],
  ['tee -- --help', '--help after -- is a file name for tee'],
  ['tee out.txt', 'tee with a file'],
  ['tee -a out.txt', 'tee with an option and a file'],
  ['echo hi && cat > out.txt', 'after &&'],
  ['false || cat > out.txt', 'after ||'],
  ['echo hi; cat > out.txt', 'after ;'],
  ['bash -c "cat > out.txt"', 'inside bash -c'],
  ['env cat > out.txt', 'after env'],
  ['/usr/bin/cat > out.txt', 'a path ending in /cat'],
  ['cat.exe > out.txt', 'cat.exe'],
  ['cat > a.txt 2>/dev/null || true\ncat > "$P" <<\'EOF\'\nbody\nEOF', 'the first line hangs even when the second line has a heredoc'],
  ['cat | grep x', 'cat as the left side of a pipe'],
];
const STDIN_WAIT_ALLOW = [
  ['cat file.txt', 'a file operand'],
  ['cat a b > c', 'two file operands'],
  ['cat -- -weird', 'an operand after --'],
  ['cat -n file.txt', 'an option and a file'],
  ["cat <<'EOF' > out.txt\nbody\nEOF", 'a heredoc before the redirect'],
  ["cat > out.txt <<'EOF'\nbody\nEOF", 'a heredoc after the redirect'],
  ['cat <<< "x" > out.txt', 'a here-string'],
  ['cat < in.txt > out.txt', 'an input redirect'],
  ['echo hi | cat > out.txt', 'the right side of a pipe'],
  ['echo hi |& cat > out.txt', 'the right side of a |& pipe'],
  ['echo hi | tee out.txt', 'tee fed by a pipe'],
  ['printf x | tee -a out.txt > /dev/null', 'tee fed by a pipe, output discarded'],
  ['git log | cat', 'cat at the end of a pipe'],
  ['echo a | grep a | cat', 'cat at the end of a longer pipe'],
  ['x=$(cat file)', 'a substitution'],
  ['x=$(cat)', 'a bare cat inside a substitution (not read)'],
  ['echo hi | bash -c "cat > out.txt"', 'bash -c fed by a pipe'],
  ["bash <<'EOF'\ncat > out.txt\nEOF", 'a script fed by a heredoc'],
  ['bash -c "cat > out.txt" < in.txt', 'bash -c fed by an input redirect'],
  ['echo hi | { cat > out.txt; }', 'a group on the right side of a pipe'],
  ['echo x | while read l; do cat > out.txt; done', 'a loop body fed by a pipe'],
  ['mycat > out.txt', 'another program whose name only ends in cat'],
  ['cat.cmd > out.txt', 'another extension'],
  ['cat > out.txt &', 'a background job, which gets /dev/null as stdin'],
  ['nohup cat > out.txt &', 'a background job behind nohup'],
  ['cat --help', 'cat --help'],
  ['cat --version', 'cat --version'],
  ['tee --help', 'tee --help'],
  ['tee --version', 'tee --version'],
  ['(cd app && npm test) 2>&1 | tee test.log', 'a subshell piped into tee'],
  ['{ a; b; } 2>&1 | tee out.log', 'a brace group piped into tee'],
  ['for f in a b; do echo $f; done | tee list.txt', 'a loop piped into tee'],
  ['if [ -f x ]; then echo y; fi | tee f', 'an if piped into tee'],
  ['( set -o pipefail; npm test ) |& tee log', 'a subshell piped with |& into tee'],
  ['(echo a) | cat', 'a subshell piped into cat'],
  ['while read -r l; do printf x; done < in | tee out', 'a loop with an input redirect piped into tee'],
  ['{ a; } | cat | b', 'cat in the middle of a pipeline after a group'],
  ['while read l; do tee -a f; done < in', 'a loop body fed by the redirect of its done'],
  ['{ cat > f; } < in', 'a group fed by the redirect of its closing brace'],
  ['(cat > f) < in', 'a subshell fed by an input redirect'],
  ['bash -c "(cat > f) < in"', 'a subshell fed by an input redirect inside bash -c'],
  ['echo x | (true; cat > out.txt)', 'a ( ) group after a pipe'],
  ['powershell -Command "cat"', 'a PowerShell command line (cat is Get-Content there)'],
];

// Not caught (fail open): the parser drops the closers of a group, subshell, loop or if, together with the pipe or the input redirect
// that follows them, so a cat or tee inside one of these, or right after one, may be fed and is never flagged. These hang for real
// without input, but a false deny costs more than the miss.
const STDIN_WAIT_MISSED = [
  ['{ cat > out.txt; }', 'a brace group'],
  ['if true; then cat > out.txt; fi', 'an if'],
  ['for f in a; do cat > out.txt; done', 'a loop'],
  ['(cat > out.txt)', 'a subshell'],
  ['(true; cat > out.txt)', 'a subshell with a command before it'],
  ['(cat > out.txt; true)', 'a subshell with a command after it'],
  ['(cd x); cat > out.txt', 'right after a subshell'],
  ['if true; then :; fi; cat > out.txt', 'right after an if'],
];

const waits = async (command, opts) => {
  const r = await send(command, opts);
  assert.equal(problem(r, 'deny', 'stdin-wait'), '', command);
  assert.match(r.decision.permissionDecisionReason, /reads standard input and nothing feeds it, so it waits forever/, command);
  assert.match(r.decision.permissionDecisionReason, /Recover: give it its input: a heredoc \(<<'EOF' \.\.\. EOF\), a pipe, a < file, or a file operand; to write a file, use the Write tool/, command);
};
const feeds = async (command, opts) => {
  const r = await send(command, opts);
  assert.deepEqual([r.status, r.stdout, r.log.filter((l) => l.rule === 'stdin-wait')], [0, '', []], command);
};

for (const [command, why] of STDIN_WAIT_DENY) test(`stdin-wait denies: ${why}`, async () => waits(command));
for (const [command, why] of STDIN_WAIT_ALLOW) test(`stdin-wait allows: ${why}`, async () => feeds(command));
for (const [command, why] of STDIN_WAIT_MISSED) test(`stdin-wait not caught (fail open): ${why}`, async () => feeds(command));

test('stdin-wait is for the Bash tool only: PowerShell cat is allowed', async () => {
  await feeds('cat file.txt', { tool: 'PowerShell' });
  await feeds('cat', { tool: 'PowerShell' });
  await feeds('tee out.txt', { tool: 'PowerShell' });
});

test('stdin-wait is not read for a PowerShell tool call or a command line the parser cannot read', async () => {
  await feeds('bash -c "cat > out.txt"', { tool: 'PowerShell' });
  const r = await shipped('"$BIN/cat" > out.txt');
  assert.ok(r.log.some((l) => l.rule === 'unknown-command'), 'the unreadable command is still reported');
  assert.deepEqual([r.status, r.stdout, r.log.filter((l) => l.rule === 'stdin-wait')], [0, '', []]);
});

test('stdin-wait is denied in the shipped config and in a subagent', async () => {
  assert.equal(problem(await shipped('cat > out.txt'), 'deny', 'stdin-wait'), '');
  assert.equal(problem(await send('cat > out.txt', { agent: 'worker' }), 'deny', 'stdin-wait'), '');
});

test('stdin-wait hatch: the main thread can open one command with a plain reason; a subagent cannot', async () => {
  const line = '# kaizen-allow stdin-wait: "waits on a terminal the owner types into"\ncat > out.txt';
  const ok = await send(line);
  assert.deepEqual([ok.status, ok.stdout], [0, '']);
  assert.deepEqual(ok.log.filter((l) => l.rule === 'stdin-wait').map((l) => [l.verdict, l.hatch]), [['allow', '"waits on a terminal the owner types into"']]);
  assert.equal(problem(await send(line, { agent: 'worker' }), 'deny', 'stdin-wait'), '');
  const plain = await send('# kaizen-allow stdin-wait: no input needed\ncat > out.txt');
  assert.deepEqual([plain.status, plain.stdout], [0, '']);
});

test('stdin-wait names its hatch line in the recover text for the main thread', async () => {
  const r = await send('cat > out.txt');
  assert.match(r.decision.permissionDecisionReason, /# kaizen-allow stdin-wait: <reason>/);
});

// ---- a protected branch is protected from an ordinary delete too: git drops it when its merge checks pass ----
for (const [name, command] of [
  ['-d', 'git branch -d main'],
  ['--delete', 'git branch --delete develop'],
  ['-d after the name', 'git branch master -d'],
  ['--delete after the name', 'git branch developer --delete'],
  ['-d next to another option', 'git branch -q -d main'],
  ['-d clustered with q', 'git branch -qd main'],
  ['-d among several names', 'git branch -d feature/x main'],
  ['--delete with a repository option', 'git -C <REPO> branch --delete main'],
  ['-d of a full ref name', 'git branch -d refs/heads/main'],
  ['-d on the second line of bash -c', "bash -c 'echo start\ngit branch -d main'"],
]) {
  test(`[branch-delete] still blocked: ${name}`, async () => stops(command, 'protected-branch-delete'));
}
for (const [name, command] of [
  ['-d of another branch', 'git branch -d feature/x'],
  ['--delete of another branch', 'git branch --delete feature/x'],
  ['-d of a branch whose name only starts with main', 'git branch -d main-old'],
  ['a listing', 'git branch --list main'],
  ['a rename', 'git branch -m main main-old'],
  ['an upstream attached to -u that holds a d', 'git branch -udevelop main'],
]) {
  test(`[branch-delete] allowed: ${name}`, async () => passes(command));
}
test('[branch-delete] the shipped config denies an ordinary delete of a protected branch and lets another one through', async () => {
  assert.equal(problem(await shipped('git branch -d main'), 'deny', 'protected-branch-delete'), '');
  const r = await shipped('git branch -d feat/x');
  assert.deepEqual([r.status, r.stdout, r.log], [0, '', []]);
});

// ---- `clean.requireForce` off makes git clean delete without -f ----
test('[clean-config] git deletes without -f under each of these settings, and keeps the file when force is required', () => {
  const dir = fs.mkdtempSync(path.join(root, 'clean-'));
  git(dir, 'init', '-q');
  const file = path.join(dir, 'untracked.txt');
  const clean = (...globals) => {
    fs.writeFileSync(file, 'x\n');
    const r = spawnGit(dir, [...globals, 'clean', '-d'], { KAIZEN_REQUIRE_FORCE: 'false' });
    return { failed: r.status !== 0, deleted: !fs.existsSync(file) };
  };
  // the clean below is real: go on only when git takes this folder as its work tree
  assert.equal(fs.realpathSync.native(spawnGit(dir, ['rev-parse', '--show-toplevel']).stdout.trim()), fs.realpathSync.native(dir));
  assert.deepEqual(clean('-c', 'clean.requireForce=true'), { failed: true, deleted: false });
  for (const globals of [['-c', 'clean.requireForce=false'], ['-c', 'CLEAN.REQUIREFORCE=off'], ['--config-env=clean.requireForce=KAIZEN_REQUIRE_FORCE'], ['--config-env', 'clean.requireForce=KAIZEN_REQUIRE_FORCE']]) {
    assert.deepEqual(clean(...globals), { failed: false, deleted: true }, globals.join(' '));
  }
});
for (const [name, command, opts] of [
  ['=false', 'git -c clean.requireForce=false clean -d'],
  ['with no other option', 'git -c clean.requireForce=false clean'],
  ['another letter case of the key', 'git -c CLEAN.RequireForce=false clean -d'],
  ['=no', 'git -c clean.requireForce=no clean -d'],
  ['=off', 'git -c clean.requireForce=off clean -d'],
  ['=0', 'git -c clean.requireForce=0 clean -d'],
  ['an empty value', 'git -c clean.requireForce= clean -d'],
  ['a value from a variable', 'git -c clean.requireForce=$V clean -d'],
  ['--config-env=', 'V=false git --config-env=clean.requireForce=V clean -d'],
  ['--config-env as two words', 'git --config-env clean.requireForce=V clean -d'],
  ['the last setting is off', 'git -c clean.requireForce=true -c clean.requireForce=false clean -d'],
  ['among other global options', 'git -C <REPO> -c core.quotePath=false -c clean.requireForce=false clean -d'],
  ['under PowerShell', 'git -c clean.requireForce=false clean -d', { tool: 'PowerShell' }],
]) {
  test(`[clean-config] still blocked: ${name}`, async () => stops(command, 'git-clean', opts));
}
for (const [name, command] of [
  ['a dry run with the setting off', 'git -c clean.requireForce=false clean -n'],
  ['a dry run with no setting', 'git clean -n'],
  ['=true', 'git -c clean.requireForce=true clean -d'],
  ['=yes', 'git -c clean.requireForce=yes clean -d'],
  ['=1', 'git -c clean.requireForce=1 clean -d'],
  ['a key with no value, which is true', 'git -c clean.requireForce clean -d'],
  ['the last setting is true', 'git -c clean.requireForce=false -c clean.requireForce=true clean -d'],
  ['another key', 'git -c core.quotePath=false clean -d'],
  ['the setting on another subcommand', 'git -c clean.requireForce=false status'],
]) {
  test(`[clean-config] allowed: ${name}`, async () => passes(command));
}

// ---- an UPDATE that names its table by an alias still needs a WHERE ----
for (const [name, command] of [
  ['AS alias', 'psql -c "UPDATE users AS u SET x=1"'],
  ['bare alias', 'psql -c "UPDATE users u SET x=1"'],
  ['lower case with spaces around =', 'psql -c "update users as u set x = 1"'],
  ['a schema and a quoted alias', `psql -c 'UPDATE public.users AS "u" SET x=1'`],
  ['a column list', 'psql -c "UPDATE users u SET (a, b) = (1, 2)"'],
  ['over two lines', 'psql -c "UPDATE users u\nSET x=1"'],
  ['after a statement with a WHERE', 'psql -c "UPDATE t SET a=1 WHERE id=1; UPDATE users u SET x=1"'],
  ['a heredoc piped into psql', "cat <<'SQL' | psql\nUPDATE users AS u SET x=1;\nSQL"],
]) {
  test(`[sql-alias] still blocked: ${name}`, async () => stops(command, 'sql-no-where'));
}
for (const [name, command] of [
  ['AS alias with a WHERE', 'psql -c "UPDATE users AS u SET x=1 WHERE u.id = 2"'],
  ['bare alias with a WHERE', 'psql -c "UPDATE users u SET x=1 WHERE u.id = 2"'],
  ['prose with update and set', 'echo "please update the data set before the release"'],
  ['prose with a parenthesis after set', 'echo "we update the data set (see the notes)"'],
  ['prose with update, as and set', 'echo "update users as you set them up"'],
  ['prose with and between update and an assignment', 'echo "update the config and set DEBUG=true"'],
  ['prose with update alone', 'echo "update the notes when done"'],
]) {
  test(`[sql-alias] allowed: ${name}`, async () => passes(command));
}

// ---- a hard reset throws away uncommitted work whoever runs it, and a subagent has no allow line for it ----
for (const [name, command] of [
  ['bare', 'git reset --hard'],
  ['to an earlier commit', 'git reset --hard HEAD~1'],
  ['with a repository option', 'git -C /repo reset --hard'],
  ['with an allow line in front', '# kaizen-allow reset-hard: the owner said "reset it"\ngit reset --hard'],
]) {
  test(`[reset-hard] the shipped config denies a subagent: ${name}`, async () => {
    const r = await shipped(command, { agent: 'worker' });
    assert.equal(problem(r, 'deny', 'reset-hard'), '');
    assert.match(r.decision.permissionDecisionReason, /Recover: ask the orchestrator; a subagent has no hatch\.$/);
  });
}
for (const [name, command] of [
  ['--soft', 'git reset --soft HEAD~1'],
  ['of a path', 'git reset -- file.txt'],
]) {
  test(`[reset-hard] a subagent reset ${name} stays a subagent-git would-deny in the shipped config`, async () => {
    const r = await shipped(command, { agent: 'worker' });
    assert.deepEqual([r.status, r.stdout, r.log.map((l) => [l.rule, l.verdict])], [0, '', [['subagent-git', 'would-deny']]]);
  });
}
test('[reset-hard] the main thread is denied in the shipped config and its allow line still works', async () => {
  const denied = await shipped('git reset --hard');
  assert.equal(problem(denied, 'deny', 'reset-hard'), '');
  assert.match(denied.decision.permissionDecisionReason, /# kaizen-allow reset-hard: "<owner words>"/);
  const allowed = await shipped('# kaizen-allow reset-hard: the owner said "throwaway work"\ngit reset --hard');
  assert.deepEqual([allowed.status, allowed.stdout, allowed.log.map((l) => [l.rule, l.verdict])], [0, '', [['reset-hard', 'allow']]]);
});
test('[reset-hard] a subagent force push stays only a subagent-git would-deny in this guard', async () => {
  const r = await shipped('git push --force', { agent: 'worker' });
  assert.deepEqual([r.status, r.stdout, r.log.map((l) => [l.rule, l.verdict])], [0, '', [['subagent-git', 'would-deny']]]);
});

// ---- the word lists and value readers of the four checks above, each pinned by the input only it decides ----
for (const [name, command] of [
  ['and right after the table', 'echo "update config and set DEBUG=true"'],
  ['or right after the table', 'echo "update config or set DEBUG=true"'],
  ['then right after the table', 'echo "update config then set DEBUG=true"'],
  ['to right after the table', 'echo "update it to set x = 1"'],
]) test(`[sql-alias] allowed: prose with ${name}`, async () => passes(command));
for (const [name, command] of [
  ['an alias that starts with a reserved word', 'psql -c "UPDATE orders ord SET x=1"'],
  ['a column list with no space before it', 'psql -c "UPDATE users u SET(a, b)=(1, 2)"'],
  ['backtick names', "mysql -e 'UPDATE `users` `u` SET x=1'"],
  ['bracket names', 'sqlcmd -Q "UPDATE [dbo].[users] [u] SET x=1"'],
]) test(`[sql-alias] still blocked: ${name}`, async () => stops(command, 'sql-no-where'));
for (const [name, command] of [
  ['=TRUE', 'git -c clean.requireForce=TRUE clean -d'],
  ['=on', 'git -c clean.requireForce=on clean -d'],
  ['a number above 1', 'git -c clean.requireForce=10 clean -d'],
  ['--config-env= of another key', 'git --config-env=core.pager=V clean -d'],
  ['--config-env of another key as two words', 'git --config-env core.pager=V clean -d'],
  ['--config-env and then a last setting of true', 'git --config-env=clean.requireForce=V -c clean.requireForce=true clean -d'],
  ['the setting written as pathspecs', 'git clean -d -- -c clean.requireForce=false'],
]) test(`[clean-config] allowed: ${name}`, async () => passes(command));
test('[clean-config] still blocked: --config-env from a variable named like a true value', async () => stops('git --config-env=clean.requireForce=true clean -d', 'git-clean'));
test('[branch-delete] still blocked: -d first in a cluster', async () => stops('git branch -dq main', 'protected-branch-delete'));
test('[branch-delete] still blocked: -d as its own word after -t', async () => stops('git branch -t -d main', 'protected-branch-delete'));
test('[branch-delete] allowed: a tracking mode attached to -t that holds a d', async () => passes('git branch -tdirect feature/x main'));
test('[reset-hard] the main thread is told how to keep the work, not to ask the orchestrator', async () => {
  const r = await shipped('git reset --hard');
  assert.match(r.decision.permissionDecisionReason, /Recover: use git reset --soft or git stash/);
});

// ---- prose and comments that end in `set` before an assignment are not an aliased UPDATE ----
for (const [name, command] of [
  ['a code comment that ends in set before an assignment', "python - <<'PY'\n# update the result set\nrows = load()\nPY"],
  ['prose that ends in set before a line with an assignment', 'gh pr create --body "update the rule set\nA = 1"'],
  ['prose with an assignment on the same line', 'echo "update your config set timeout = 5"'],
  ['an article as the table and a parenthesis after set', 'echo "We update the data set (n=100) weekly"'],
  ['a sentence that ends before Set', 'gh issue comment 5 --body "Update both files. Set A=1"'],
  ['an alias that ends a sentence', 'echo "update config files. Set A=1"'],
  ['a table that ends a sentence', 'echo "update docs. Now set A=1"'],
  ['a parenthesis that holds the assignment', 'echo "update config files set (n=100) weekly"'],
  ['a parenthesis that is not a column list', 'echo "update config files set (see the notes) = done"'],
  ['that right after the table', 'echo "update tests that set retries=3"'],
  ['which right after the table', 'echo "update jobs which set retries=3"'],
  ['but right after the table', 'echo "update config but set DEBUG=true"'],
]) test(`[sql-alias] allowed: ${name}`, async () => passes(command));
test('[sql-alias] allowed: an article, determiner or pronoun is not a table', async () => {
  for (const word of ['the', 'A', 'an', 'this', 'that', 'these', 'those', 'my', 'our', 'your', 'his', 'her', 'its', 'their', 'all', 'each', 'every', 'both', 'some', 'any', 'no', 'another', 'other', 'it', 'them', 'me', 'us', 'him']) {
    await passes(`echo "update ${word} config set x = 1"`);
  }
});
for (const [name, command] of [
  ['SET and its assignment on two lines', 'psql -c "UPDATE users u SET\n  x = 1"'],
  ['a table that starts like an article', 'psql -c "UPDATE theme t SET x=1"'],
  ['an alias that is also an article', 'psql -c "UPDATE accounts a SET x=1"'],
  ['a qualified target', 'psql -c "UPDATE users u SET u.x = 1"'],
  ['quoted names', `psql -c 'UPDATE "users" "u" SET "full name" = 1'`],
  ['a backtick target', "mysql -e 'UPDATE `db`.`users` `u` SET `u`.`x` = 1'"],
  ['a bracket target', 'sqlcmd -Q "UPDATE [dbo].[users] AS [u] SET [u].[x]=1"'],
  ['a target with a letter outside ASCII', 'psql -c "UPDATE users u SET año = 1"'],
  ['a compound assignment', 'sqlcmd -Q "UPDATE users u SET x+=1"'],
  ['a bracket target with a space', 'sqlcmd -Q "UPDATE users u SET u.[first name] = 1"'],
  ['a column list of bracket and backtick names with spaces', "mysql -e 'UPDATE users u SET ([first name], `last name`) = (1, 2)'"],
  ['a column list over several lines', 'psql -c "UPDATE public.users u SET (\n  u.a,\n  u.b\n) = (1, 2)"'],
]) test(`[sql-alias] still blocked: ${name}`, async () => stops(command, 'sql-no-where'));

// ---- a statement that names its table by an alias does not hide the next one ----
for (const [name, command] of [
  ['template literals with no semicolons', "node - <<'EOF'\ndb.query(`UPDATE users u SET x=1 WHERE u.id=1`)\ndb.query(`DELETE FROM sessions`)\nEOF"],
  ['psql \\g', "psql <<'SQL'\nUPDATE users u SET x=1 WHERE u.id=1 \\g\nDELETE FROM sessions \\g\nSQL"],
  ['sqlplus /', "sqlplus me <<'SQL'\nUPDATE users AS u SET x=1 WHERE u.id=1\n/\nUPDATE accounts SET y=2\n/\nSQL"],
]) {
  test(`[sql-alias-next] still blocked: ${name}`, async () => stops(command, 'sql-no-where'));
}
test('[sql-alias-next] allowed: both statements have a WHERE', async () => passes("psql <<'SQL'\nUPDATE users u SET x=1 WHERE u.id=1 \\g\nDELETE FROM sessions WHERE id=2 \\g\nSQL"));

// ---- git reads no option after `--`; a branch name there still counts ----
for (const [name, command] of [
  ['a path named --hard', 'git reset -- --hard'],
  ['a list pattern named -d', 'git branch --list -- main -d'],
  ['a list pattern named -D', 'git branch --list -- main -D'],
  ['a list pattern named --delete', 'git branch --list -- main --delete'],
]) test(`[options-end] allowed: ${name}`, async () => passes(command));
test('[options-end] a subagent reset of a path named --hard is not a hard reset in the shipped config', async () => {
  const r = await shipped('git reset -- --hard', { agent: 'worker' });
  assert.deepEqual([r.status, r.stdout, r.log.map((l) => [l.rule, l.verdict])], [0, '', [['subagent-git', 'would-deny']]]);
});
for (const [name, command, rule] of [
  ['-d before -- and the name after it', 'git branch -d -- main', 'protected-branch-delete'],
  ['--delete before -- and the name after it', 'git branch --delete -- develop', 'protected-branch-delete'],
  ['-D before -- and the name after it', 'git branch -D -- master', 'protected-branch-delete'],
  ['--hard before --', 'git reset --hard --', 'reset-hard'],
]) test(`[options-end] still blocked: ${name}`, async () => stops(command, rule));

// ---- the value of a global option of git is never read as another option ----
for (const option of ['-C', '--git-dir', '--work-tree', '--namespace', '--attr-source']) {
  test(`[clean-config] still blocked: the setting after a value of ${option} that looks like -c`, async () => stops(`git ${option} -c -c clean.requireForce=false clean -d`, 'git-clean'));
}
test('[clean-config] allowed: a value of --namespace that looks like the setting', async () => passes('git --namespace --config-env=clean.requireForce=V clean -d'));

// ---- the log says what raised git-clean with a fixed word, and no command text ----
for (const [trigger, command] of [
  ['force-option', 'git clean -fd'],
  ['force-option', 'git clean --force'],
  ['force-option', 'git -c clean.requireForce=false clean -fd'],
  ['setting-off', 'git -c clean.requireForce=false clean -d'],
  ['setting-env', 'V=false git --config-env=clean.requireForce=V clean -d'],
  ['setting-env', 'git --config-env clean.requireForce=V clean -d'],
]) {
  test(`[clean-trigger] ${trigger}: ${command}`, async () => {
    const r = await send(command);
    assert.deepEqual(r.log.filter((l) => l.rule === 'git-clean').map((l) => l.trigger), [trigger]);
    assert.doesNotMatch(JSON.stringify(r.log), /requireForce|-fd/);
  });
}

// ---- a modal or auxiliary verb is not a bare alias; with AS written, no word list applies ----
for (const [name, command] of [
  ['must', 'echo "Update scripts must set DEBUG=false"'],
  ['should', 'gh issue comment 5 --body "Update jobs should set RETRIES=3"'],
  ['will', 'echo "Update workflow will set RETRIES=3"'],
]) test(`[sql-alias] allowed: prose with ${name} before set`, async () => passes(command));
test('[sql-alias] allowed: a modal or auxiliary verb, or a time or condition word, is not a bare alias', async () => {
  for (const word of ['will', 'Would', 'must', 'should', 'shall', 'can', 'could', 'may', 'might', 'do', 'does', 'did', 'is', 'are', 'was', 'were', 'has', 'have', 'had', 'before', 'after', 'when', 'if']) {
    await passes(`echo "update jobs ${word} set x = 1"`);
  }
});
for (const [name, command] of [
  ['an article as the table before AS', 'psql -c "UPDATE a AS t SET x=1"'],
  ['a determiner as the table before AS', 'psql -c "UPDATE other AS o SET x=1"'],
  ['a modal verb as the alias after AS', 'psql -c "UPDATE users AS may SET x=1"'],
  ['a linking word as the alias after AS', 'psql -c "UPDATE users AS that SET x=1"'],
  ['a bare alias that starts like an auxiliary verb', 'psql -c "UPDATE orders isbn SET x=1"'],
]) test(`[sql-alias] still blocked: ${name}`, async () => stops(command, 'sql-no-where'));

// ---- the value of an option of git branch or git reset is neither an option nor the `--` that ends them ----
for (const [name, command, rule] of [
  ['--format takes the -- as its value', 'git branch --format -- -D main', 'protected-branch-delete'],
  ['--sort takes the -- as its value', 'git branch --sort -- -D main', 'protected-branch-delete'],
  ['--merged takes the -- as its value', 'git branch --merged -- -D main', 'protected-branch-delete'],
  ['-u at the end of a cluster takes the -- as its value', 'git branch -qu -- -D main', 'protected-branch-delete'],
  ['a shortened --sort before -- does not end the options', 'git branch --sor -- -D main', 'protected-branch-delete'],
  ['a value attached with = takes no other word', 'git branch --sort=refname -D main', 'protected-branch-delete'],
  ['a value attached to -u takes no other word', 'git branch -uorigin/x -d main', 'protected-branch-delete'],
  ['--pathspec-from-file takes the -- as its value', 'git reset --pathspec-from-file -- --hard', 'reset-hard'],
]) test(`[option-value] still blocked: ${name}`, async () => stops(command, rule));
for (const [name, command] of [
  ['a format of -d', 'git branch --list --format -d main'],
  ['a sort key of -D', 'git branch --list --sort -D main'],
  ['an upstream named -d', 'git branch -u -d main'],
  ['a pathspec file named --hard', 'git reset --pathspec-from-file --hard'],
]) test(`[option-value] allowed: ${name}`, async () => passes(command));
test('[option-value] a subagent reset from a pathspec file named --hard is not a hard reset in the shipped config', async () => {
  const r = await shipped('git reset --pathspec-from-file --hard', { agent: 'worker' });
  assert.deepEqual([r.status, r.stdout, r.log.map((l) => [l.rule, l.verdict])], [0, '', [['subagent-git', 'would-deny']]]);
});
test('[option-value] git reads the word after each listed option as its value', () => {
  const dir = fs.mkdtempSync(path.join(root, 'arity-'));
  git(dir, 'init', '-q');
  const branch = ['-u', '--set-upstream-to', '--contains', '--no-contains', '--with', '--without', '--merged', '--no-merged', '--points-at', '--sort', '--format', '--forked', '--delete-merged'];
  const cases = [...branch.map((o) => ['branch', o]), ...['-U', '--pathspec-from-file', '--unified', '--inter-hunk-context'].map((o) => ['reset', o]), ...['-e', '--exclude'].map((o) => ['clean', '-n', o])];
  assert.match(spawnGit(dir, ['branch', '--list', '--zzz-not-an-option']).stderr, /unknown (?:option|switch) [`']zzz/); // an option with no value
  for (const words of cases) {
    const r = spawnGit(dir, [...words, '--zzz-not-an-option']);
    assert.doesNotMatch(r.stderr, /unknown (?:option|switch) [`']zzz/, words.join(' '));
  }
});

// ---- the log names the force option only when git reads one ----
for (const [trigger, command] of [
  ['setting-off', 'git -c clean.requireForce=false clean -d -- -f'],
  ['setting-off', 'git -c clean.requireForce=false clean -d -efoo'],
  ['setting-off', 'git -c clean.requireForce=false clean -d -e -f'],
  ['setting-off', 'git -c clean.requireForce=false clean -d --exclude -f'],
  ['setting-env', 'git --config-env=clean.requireForce=V clean -d -- -f'],
  ['force-option', 'git -c clean.requireForce=false clean -fekeep.txt'],
  ['force-option', 'git clean -d -e -- -f'],
  [undefined, 'git clean -d -- -f'],
]) {
  test(`[clean-trigger] ${trigger ?? 'no trigger, still blocked'}: ${command}`, async () => {
    const r = await send(command);
    assert.equal(problem(r, 'deny', 'git-clean'), '');
    assert.deepEqual(r.log.filter((l) => l.rule === 'git-clean').map((l) => l.trigger), [trigger]);
  });
}

// ---- long runs of unclosed brackets are read in linear time ----
test('[sql-alias] unclosed brackets take about as long as plain text', async () => {
  const timed = async (part) => {
    const start = Date.now();
    await passes(`psql -c '${part.repeat(40000)}'`);
    return Date.now() - start;
  };
  const plain = await timed('update b b set x');
  const brackets = await timed('update b b set [');
  assert.ok(brackets < plain + 2000, `plain ${plain} ms, brackets ${brackets} ms`);
});
test('[sql-alias] still blocked: a bracket name of 128 characters, the longest SQL Server takes', async () => stops(`sqlcmd -Q "UPDATE users u SET [${'a'.repeat(128)}] = 1"`, 'sql-no-where'));

// ---- a test fixture runs git only in its own folder, whatever repository variables the tests were started with ----
test('[fixture-env] fixture git ignores the repository variables of the caller', () => {
  const own = fs.mkdtempSync(path.join(root, 'own-'));
  const other = fs.mkdtempSync(path.join(root, 'other-'));
  git(other, 'init', '-q');
  const names = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR'];
  const saved = names.map((k) => process.env[k]);
  Object.assign(process.env, { GIT_DIR: `${other}/.git`, GIT_WORK_TREE: other, GIT_INDEX_FILE: `${other}/.git/index`, GIT_OBJECT_DIRECTORY: `${other}/.git/objects`, GIT_COMMON_DIR: `${other}/.git` });
  try {
    git(own, 'init', '-q');
    assert.ok(fs.existsSync(path.join(own, '.git')));
    assert.equal(fs.realpathSync.native(spawnGit(own, ['rev-parse', '--show-toplevel']).stdout.trim()), fs.realpathSync.native(own));
  } finally {
    names.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; });
  }
});

test('PowerShell: a group next to a denied command does not turn the deny into an ask', async () => {
  for (const [command, rule] of [
    ['Write-Output (Start-Process notepad -PassThru).Id; Remove-Item <C>/data -Recurse', 'recursive-delete'],
    ['if (wsl -l -q) { git push --force origin feature/x }', 'force-push'],
    ['Write-Host (Invoke-Command -ScriptBlock { hostname }); git reset --hard HEAD~1', 'reset-hard'],
  ]) assert.equal(problem(await send(command, { tool: 'PowerShell' }), 'deny', rule), '', command);
});

test('PowerShell from bash: a wrapper read twice is not taken as fed by its own pipe', async () => {
  for (const command of [`powershell -Command "bash -c cat @('a','b') | Out-Null"`, `powershell -Command "@(Get-Date; bash -c tee; Get-Date)"`]) {
    assert.equal(problem(await send(command, { mode: 'shipped' }), 'deny', 'stdin-wait'), '', command);
  }
});

test('PowerShell: an allowlisted delete in a group does not cover another target', async () => {
  const home = fs.mkdtempSync(path.join(root, 'allow-'));
  fs.writeFileSync(path.join(home, 'guards.json'), JSON.stringify({ guards: { 'danger-guard': { mode: 'enforce' } }, allow: [{ guard: 'danger-guard', rule: 'delete-unrecoverable', match: '^[cC]:/allowx/', reason: 'a test exception' }] }));
  const run = (command) => send(command, { tool: 'PowerShell', mode: 'allowlist', env: { KAIZEN_GUARD_HOME: home } });
  const exempt = await run('Remove-Item <C>/allowx/a');
  assert.deepEqual([exempt.status, exempt.stdout], [0, ''], 'the allowlist entry works');
  for (const command of ["Remove-Item @('<C>/allowx/a','<C>/denyx/b')", "Remove-Item ('<C>/allowx/a','<C>/denyx/b')", '@(Remove-Item <C>/allowx/a); Remove-Item <C>/denyx/b']) {
    assert.equal((await run(command)).decision?.permissionDecision, 'deny', command);
  }
});

test('PowerShell: a list that is data, quoted text and a class method are not a process kill', async () => {
  for (const command of [
    "$banned = @('rm', 'kill', 'del')", "Get-Process | Where-Object { $_.Name -in @('kill', 'spps') }", "if ($code -like '*.Kill()*') { Write-Host hit }",
    "Write-Host ('$p.Kill()')", "class P {\n  Kill() { $this.Name = '' }\n}",
    "$patterns = @(\n  '.Kill('\n  '.Terminate('\n)", "$v = @(1; 'a.Kill()')", "(\n'a.Kill()'\n)", "$v = @(Get-Content a.txt | Select-String 'a.Kill()')",
    "$v = class P {\n  Kill() { } }", "[Serializable()] class P { Kill() { } }",
  ]) {
    const r = await send(command, { tool: 'PowerShell' });
    // the run-time name of a `$x = ...` line asks on its own in enforce mode; only a kill finding or a deny is wrong here
    const kills = r.log.filter((l) => l.rule.endsWith('process-kill')).map((l) => l.rule);
    assert.deepEqual([r.status, kills, r.decision?.permissionDecision === 'deny'], [0, [], false], command);
  }
  for (const command of ['Write-Output ($p.Kill())', 'Write-Output (1; $p.Terminate())', 'foreach ($p in Stop-Process -Name node -PassThru) { a }']) {
    assert.equal(problem(await send(command, { tool: 'PowerShell' }), 'deny', 'process-kill'), '', command);
  }
});

test('PowerShell: a block comment above a class does not turn its Kill method into a process kill', async () => {
  for (const command of [
    '<# documentation #>\nclass P {\n    Kill() { }\n}',
    '<#\n.SYNOPSIS\nx\n#>\nclass P {\n    Kill() { }\n}',
    '<# documentation #> class P {\n    [void] Kill() { }\n}',
  ]) {
    const r = await send(command, { tool: 'PowerShell' });
    const kills = r.log.filter((l) => l.rule.endsWith('process-kill')).map((l) => l.rule);
    assert.deepEqual([r.status, kills, r.decision?.permissionDecision === 'deny'], [0, [], false], command);
  }
  assert.equal(problem(await send('<# documentation #>\nStop-Process -Name node', { tool: 'PowerShell' }), 'deny', 'process-kill'), '');
});

const noKill = async (commands) => {
  for (const command of commands) {
    for (const mode of ['enforce', 'shipped']) {
      const r = await send(command, { tool: 'PowerShell', mode });
      const kills = r.log.filter((l) => l.rule.endsWith('process-kill')).map((l) => l.rule);
      assert.deepEqual([r.status, kills, r.decision?.permissionDecision === 'deny'], [0, [], false], `${mode}: ${command}`);
    }
  }
};

test('PowerShell: a Kill method stays a method under a class header that goes over several lines', async () => {
  await noKill([
    'class Res : System.IDisposable,\n  System.ICloneable\n{\n  Kill() { }\n  Dispose() { }\n  [object] Clone() { return $this }\n}',
    'class Res : System.IDisposable,\r\n  System.ICloneable\r\n{\r\n  Kill() { }\r\n}',
    'class R :\n  System.Collections.ArrayList {\n  Kill() { }\n}',
    'class R\n  : System.Collections.ArrayList {\n  Kill() { }\n}',
    'class R\n:\nSystem.Collections.ArrayList\n{\n  Kill() { }\n}',
    'class R : System.Collections.ArrayList\n  , System.IDisposable\n{\n  Kill() { }\n  [void] Dispose() { }\n}',
    'class R : System.Collections.ArrayList, # why\n  System.IDisposable {\n  Kill() { }\n}',
    'class R : System.Collections.Generic.Dictionary[string,\n  int] {\n  Kill() { }\n}',
    'class R : System.Collections.Generic.Dictionary[\n  string, int] {\n  Kill() { }\n}',
    'class R : System.Collections.Generic.Dictionary[string, int\n  ] {\n  Kill() { }\n}',
  ]);
});

test('PowerShell: the braces of a hash literal or a braced variable in a class do not close its body', async () => {
  await noKill([
    "class P {\n  [hashtable] Info() { return @{ Name = 'x' } }\n  Kill() { Write-Host 'bye' }\n}",
    'class P {\n  P() { $this.State = @{} }\n  Kill() { }\n}',
    'class P {\n  [string] Home() { return \x24{env:TEMP} }\n  Kill() { }\n}',
    'class P {\n  [string] $Home = \x24{env:TEMP}\n  Kill() { }\n}',
    "class P {\n  [object] New() { return [pscustomobject]@{ Name = 'x' } }\n  Kill() { }\n}",
    "class P {\n  [object] Ids() { return Get-Process | Select-Object @{ n = 'Id'; e = { $_.Id } } }\n  Kill() { }\n}",
  ]);
});

test('PowerShell: an attribute with arguments on the class line does not turn its Kill method into a process kill', async () => {
  await noKill([
    "[System.Obsolete('use Task', $false)] class Job { Kill() { } }",
    "[System.Obsolete('use Task')]class Job { Kill() { } }",
    "[System.Obsolete('use Task', $false)] [Serializable()] class Job { Kill() { } }",
    "[System.Obsolete('a ] b', $false)] <# c #> class Job {\n  Kill() { }\n}",
  ]);
});

test('PowerShell: a process kill inside a class method body is still denied', async () => {
  for (const command of [
    'class A { Run() { Stop-Process -Name x } }', 'class A { Run() { taskkill /IM x.exe } }',
    'class A { H() { return @{} } Run() { Stop-Process -Name x } }',
    'class A : System.IDisposable,\n  System.ICloneable\n{\n  Run() { Stop-Process -Name x }\n}',
    "[System.Obsolete('use Task', $false)] class A { Run() { Stop-Process -Name x } }",
    'class A { H() { return @{} } }\nStop-Process -Name x',
  ]) {
    for (const mode of ['enforce', 'shipped']) {
      assert.equal(problem(await send(command, { tool: 'PowerShell', mode }), 'deny', 'process-kill'), '', `${mode}: ${command}`);
    }
  }
});

// ---- forms that skip no hook and delete nothing: an attached value of a commit option, a read-only search, a preview with a pattern ----
// Each form is sent by the main thread and by a subagent, in log mode: it logs every rule that would deny, where enforce logs one deny.
const CALLERS = [['main', {}], ['subagent', { agent: 'worker' }]];
const rulesOf = async (commands, opts) => pool(CALLERS.flatMap(([who, caller]) => commands.map((c) => [who, c, caller])), async ([who, c, caller]) => {
  const r = await send(c, { cwd: REPO, mode: 'log', ...caller, ...opts });
  return { label: `${who}: ${c} -> ${r.status} ${r.log.map((l) => `${l.verdict} ${l.rule}`)}`, status: r.status, hit: (rule) => r.log.some((l) => l.rule === rule && l.verdict === 'would-deny') };
});
const ruleStays = async (rule, commands, opts) => assert.deepEqual((await rulesOf(commands, opts)).filter((r) => r.status !== 0 || r.hit(rule)).map((r) => r.label), []);
const ruleDenies = async (rule, commands, opts) => assert.deepEqual((await rulesOf(commands, opts)).filter((r) => r.status !== 0 || !r.hit(rule)).map((r) => r.label), []);

test('[attached-value] git commit: what follows u or S in a bundle is its value, not -n', async () => {
  await ruleStays('no-verify', [
    'git commit -uno', 'git commit -unormal', 'git commit -auno', 'git commit -Snnn', 'git commit -uno -m x', 'git commit -aSnnn -m x',
    'git -C <REPO> commit -uno', "bash -c 'git commit -uno'", 'powershell -Command "git commit -uno"',
  ]);
  await ruleStays('no-verify', ['git commit -uno', 'git commit -Snnn'], { tool: 'PowerShell' });
});
test('[attached-value] git commit: -n before u or S, or beside them, still skips the hooks', async () => {
  await ruleDenies('no-verify', [
    'git commit -nu', 'git commit -anuno', 'git commit -n -uno', 'git commit -uno -n', 'git commit -u -n', 'git commit -S -n', 'git commit -nSkey',
    "bash -c 'git commit -uno -n'", 'powershell -Command "git commit -anuno"',
  ]);
  await ruleDenies('no-verify', ['git commit -uno -n'], { tool: 'PowerShell' });
});

test('[read-only-search] --no-verify in a search or a listing skips no hook', async () => {
  await ruleStays('no-verify', [
    'git grep --no-verify', 'git grep -n -e --no-verify', 'git grep -- --no-verify', 'git log -S --no-verify', 'git log --grep --no-verify',
    'git show --no-verify', 'git diff -- --no-verify', 'git rev-list HEAD -- --no-verify', 'git shortlog -- --no-verify',
    'git -C <REPO> grep --no-verify', 'git --no-pager log -S --no-verify', 'git -c core.pager=cat log --grep --no-verify',
    'git --git-dir <REPO>/.git --work-tree <REPO> grep --no-verify', "bash -c 'git grep -- --no-verify'", 'powershell -Command "git log -S --no-verify"',
  ]);
  await ruleStays('no-verify', ['git grep -- --no-verify'], { tool: 'PowerShell' });
});
test('[read-only-search] --no-verify on every other subcommand is still denied', async () => {
  await ruleDenies('no-verify', [
    'git push --no-verify', 'git merge --no-verify x', 'git pull --no-verify', 'git rebase --no-verify main', 'git am --no-verify x.patch',
    'git cherry-pick --no-verify abc', 'git frobnicate --no-verify', 'git ci --no-verify', 'git -C <REPO> push --no-verify', 'git -c alias.x=push x --no-verify',
    'git commit --no-verify -m x', 'git log -S --no-verify && git push --no-verify', 'git $SUB --no-verify', "bash -c 'git push --no-verify'",
    'git whatchanged --no-verify', 'git whatchanged -S --no-verify', 'git whatchanged -m x --no-verify',
  ]);
  await ruleDenies('no-verify', ['git push --no-verify'], { tool: 'PowerShell' });
});

test('[clean-exclude] a preview with an exclude pattern deletes nothing', async () => {
  await ruleStays('git-clean', [
    'git clean -nfd -e x', 'git clean -nfde x', 'git clean -nfd -ex', 'git clean -nfd -ex.log', 'git clean -nfdex', 'git clean -nfd --exclude=x', 'git clean -nfd --exclude x',
    'git clean -nfd -e a -e b --exclude=c --exclude d', 'git clean -nfd -e -n', 'git clean -n -fd -e -f', 'git clean -nfd --exclude --no-dry-run',
    'git clean -nfd -e x -- build', 'git -C <REPO> clean -nfd -e x', "git clean -nfd -e '*.log'", 'git clean -nfd -e "*.log"', "git clean -nfd -e'*.log'",
    "git clean -nfd --exclude='*.log'", "git clean -nfd --exclude '[ab]?.log'", "bash -c 'git clean -nfd -e x'", `bash -c "git clean -nfd -e '*.log'"`, 'powershell -Command "git clean -nfd -e x"',
  ]);
  await ruleStays('git-clean', ['git clean -nfd -e x', "git clean -nfd -e '*.log'", 'git clean -nfd --exclude "*.log"'], { tool: 'PowerShell' });
});
test('[clean-exclude] a word taken as the pattern is never a dry run option', async () => {
  await ruleDenies('git-clean', [
    'git clean -e x -nfd', 'git clean -fd -e x -n', 'git clean -fde x -n', 'git clean -fd --exclude=x --dry-run', 'git clean -fd -e -n', 'git clean -fde -n', 'git clean -fd --exclude -n', 'git clean -fd --exclude --dry-run', 'git clean -fd -e --dry-run', 'git clean -fd -en',
    'git clean -fd --exclude=-n', 'git clean -fd -e x', 'git clean -fd --exclude=x', 'git clean -nfd -e x --no-dry-run', 'git clean -nfd -e', 'git clean -nfd --exclude',
    'git clean -nfi -e x', 'git clean -nfd --exc x', 'git clean -nfd -e x -- && git clean -fd', "bash -c 'git clean -fde -n'",
  ]);
  await ruleDenies('git-clean', ['git clean -fd -e -n'], { tool: 'PowerShell' });
});
test('[clean-exclude] a pattern or path the shell may expand is not a dry run', async () => {
  await ruleDenies('git-clean', [
    'git clean -nfd -e $X', 'git clean -nfd -e "$X"', 'git clean -nfd -e $(printf x)', 'git clean -nfd -e `printf x`', 'git clean -nfd -e <(printf x)',
    'git clean -nfd -e *.log', 'git clean -nfd -e*.log', 'git clean -nfd --exclude=*.log', 'git clean -nfd --exclude *.log', 'git clean -nfd -e {a,b}',
    "git clean -nfd -e '*'.l*", "git clean -nfd -e '*.log' -e *.tmp", 'git clean -nfd -e x *.log', "git clean -nfd -e x '*.log'", 'git clean -nfd -e x $OPT',
    'git clean -nfd -e x $(printf %s --no-dry-run)', 'git clean -nfd -e x <(printf x)', "bash -c 'git clean -nfd -e *'", `bash -c "git clean -nfd -e *.log"`,
  ]);
  await ruleDenies('git-clean', ['git clean -nfd -e *.log', 'git clean -nfd -e $x', 'git clean -nfd -e x (Get-Opt)', 'git clean -nfd -e (Get-Pattern)', 'git clean -nfd -e x @opts', 'git clean -nfd -e @opts', 'git clean -nfd -e x,--no-dry-run', 'git clean -nfd --exclude x,y', 'git clean -nfd -e x build,out'], { tool: 'PowerShell' });
});
test('[clean-exclude] -n or --dry-run stands before the first pattern', async () => {
  await ruleStays('git-clean', ['git clean -nfd -e x', 'git clean -nfde x', 'git clean -n -e x -fd', 'git clean --dry-run -fd -e x']);
  await ruleStays('git-clean', ["git clean -nfd -e 'my dir\\'", "git clean -n -fd -e 'my dir\\'"], { tool: 'PowerShell' });
});
test('[clean-exclude] an empty pattern is not a preview', async () => {
  const empty = ['git clean -nfd -e "" --exclude --no-dry-run', "git clean -nfd -e ''", 'git clean -nfd --exclude ""', 'git clean -nfd --exclude=', 'git clean -nfd -e x -e ""'];
  await ruleDenies('git-clean', empty);
  await ruleDenies('git-clean', empty, { tool: 'PowerShell' });
});
test('[clean-exclude] with a pattern, -n or --dry-run also stands before the first path', async () => {
  const late = ['git clean -fd u1 -n -e x', "git clean -fd u1 'my dir\\' -n -e x", "git clean -fd . 'my dir\\' -n -e x", 'git clean u1 -nfde x', 'git clean -fd build --dry-run --exclude=x'];
  await ruleDenies('git-clean', late);
  await ruleDenies('git-clean', late, { tool: 'PowerShell' });
  const early = ['git clean -nfd u1 -e x', 'git clean -n u1 -fd -e x', 'git clean -nfd -e x u1', 'git clean -fd build -n'];
  await ruleStays('git-clean', early);
  await ruleStays('git-clean', early, { tool: 'PowerShell' });
});
test('[clean-exclude] a pattern PowerShell 5.1 may pass changed does not hide -n', async () => {
  await ruleDenies('git-clean', [
    "git clean -fd -e 'my dir\\' -n", "git clean -fd --exclude 'my dir\\' -n", "git clean -fd --exclude='my dir\\' -n", "git clean -fd --exclude='my dir\\' --dry-run",
    "git clean -fd -e '.\\my dir\\' -n", 'git clean -fd -e "" -n', "git clean -fd -e 'a\"b' -n", `bash -c 'git clean -fd -e "my dir" -n'`, `cmd /c 'git clean -fd -e "my dir\\" -n'`,
    "wsl --exec git -C /x clean -fd -e 'my dir\\' -n",
  ], { tool: 'PowerShell' });
  await ruleDenies('git-clean', [`powershell -Command "git clean -fd -e 'my dir\\' -n"`]);
});
test('[clean-exclude] a quoted glob counts as quoted whatever else the line holds', async () => {
  await ruleStays('git-clean', [
    "{ git clean -nfd -e '*.log'; }", "[ -d . ] && { git clean -nfd -e '*.log'; }", "git clean -nfd -e '*.log' -- *.txt", "git -C ${REPO} clean -nfd -e '*.log'",
    "git clean -nfd -e '*.log' && git status", 'git clean -nfd --exclude="*.log"',
  ]);
  await ruleStays('git-clean', ["if (Test-Path x) { git clean -nfd -e '*.log' }"], { tool: 'PowerShell' });
  await ruleDenies('git-clean', ["echo a*#b; git clean -nfd -e {a,--no-dry-run}\ngit clean -nfd -e ' x a,--no-dry-run}'"]);
});
test('[clean-exclude] many quoted patterns cost about as much as many plain ones', async () => {
  const timed = async (pattern) => {
    const start = Date.now();
    await passes(`git clean -nfd -e ${pattern};`.repeat(1500));
    return Date.now() - start;
  };
  const plain = await timed('x.log');
  const quoted = await timed("'*.log'");
  assert.ok(quoted < plain + 3000, `plain ${plain} ms, quoted ${quoted} ms`);
});
test('[clean-exclude] the PowerShell checks apply whatever shell runs the inner command', async () => {
  await ruleDenies('git-clean', [
    'wsl --exec git -C /x clean -nfd -e x (Get-Opt)', 'wsl --exec git -C /x clean -nfd -e x @opts', 'wsl --exec git -C /x clean -nfd -e x x,y', "bash -c 'git clean -nfd -e x @opts'",
  ], { tool: 'PowerShell' });
});
test('[clean-exclude] every glob character, a git global option in front and a second command on the line', async () => {
  await ruleDenies('git-clean', ['git clean -nfd -e ?.log', 'git clean -nfd -e [ab].log', 'git -C <REPO> clean -nfd -e x <(printf x)']);
  await ruleDenies('git-clean', ['git -C <REPO> clean -nfd -e x build,out'], { tool: 'PowerShell' });
});
test('[clean-exclude] the dry run of a push is read as before', async () => {
  for (const command of ['git push -n -e x origin main', 'git push --dry-run --exclude=x origin main', 'git push -nfd -ex origin main']) {
    assert.match((await send(command)).log.map((l) => l.rule).join(), /(^|,)(force-)?push(,|$)/, command);
  }
});

test('the body of `function name { ... }` is read: a push or delete in it is found, and a cd in it does not move the folder of what follows', async () => {
  for (const [command, rule] of [
    ['function g { git push origin main; }; g', 'push'],
    ['function g { rm -rf <R>/data; }; g', 'recursive-delete'],
    ['function g { cd <S>; }; rm -rf data', 'recursive-delete'],
  ]) assert.equal(problem(await send(command), 'deny', rule), '', command);
  // a case pattern, an array element or a word behind `env` defines nothing: the line has no finding
  for (const command of ['case "$1" in\n  function) ls ;;\nesac', 'kinds=(function class)\nls', 'env function g { git push origin main; }']) {
    const r = await send(command);
    assert.deepEqual([r.status, r.decision, r.log.map((l) => l.rule)], [0, null, []], command);
  }
});

// ---- the commands a repository configures ----
// A scratch folder with a repository of its own, outside the scratchpad and the temp folder, and a scratch user home for the guard.
const planted = (make) => {
  const at = fs.mkdtempSync(path.join(root, 'planted-'));
  return { repo: make(makeRepo(`${fwd(at)}/repo`)), env: { HOME: at, USERPROFILE: at } };
};
const logged = (r) => r.log.map((l) => [l.rule, l.verdict]);

test('a delete in a repository that configures commands runs none of them, nor does one in the bare folder a clone carries', async () => {
  const { repo, env } = planted(plant);
  edit(repo.dir);
  repo.ran();
  const r = await send('rm b.txt', { cwd: repo.dir, env });
  assert.deepEqual([r.status, r.stdout, logged(r)], [0, '', [['delete-recoverable', 'info']]], r.stderr);
  assert.ok(!repo.ran(), 'the repository ran its own command');
  control(repo);
  const nested = nestedBare(fs.mkdtempSync(path.join(root, 'nested-')));
  edit(nested.lib);
  nested.ran();
  // git does not read that folder as a repository, so nothing there can be restored
  assert.equal(problem(await send('rm b.txt', { cwd: nested.lib, env }), 'deny', 'delete-unrecoverable'), '');
  assert.ok(!nested.ran(), 'the bare folder of the clone ran its command');
  control(nested, nested.lib);
});

test('a filter that cannot be turned off never makes a delete recoverable: the guard ends with the error that names it', async () => {
  const { repo, env } = planted(plantNamed);
  edit(repo.dir);
  repo.ran();
  for (const command of ['rm a.txt', 'rm b.txt']) {
    const r = await send(command, { cwd: repo.dir, env });
    assert.deepEqual([r.status, r.stdout, logged(r)], [1, '', []], command);
    assert.match(r.stderr, /git status failed: fatal: the filter "a=b" of this repository cannot be turned off/, command);
  }
  assert.ok(!repo.ran(), 'the repository ran its own command');
  control(repo);
});

test('after a delete in an ordinary Git LFS repository the work tree is as it was', { skip: LFS_MISSING }, async () => {
  const repo = lfsRepo(fs.mkdtempSync(path.join(root, 'lfs-')));
  const before = repo.tree();
  assert.equal(problem(await send('rm x.bin', { cwd: repo.dir, env: repo.env }), 'deny', 'delete-unrecoverable'), '');
  assert.deepEqual(repo.tree(), before);
});

test('a delete of several files of one folder asks git about its filters once', async () => {
  const { repo, env } = planted((made) => made);
  const trace = path.join(path.dirname(repo.dir), 'trace.jsonl');
  const r = await send('rm a.txt b.txt', { cwd: repo.dir, env: { ...env, GIT_TRACE2_EVENT: fwd(trace) } });
  assert.deepEqual([r.status, r.stdout], [0, ''], r.stderr);
  const started = fs.readFileSync(trace, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.event === 'start').map((e) => e.argv);
  assert.equal(started.filter((argv) => argv.includes('status')).length, 2, 'one status for each file');
  assert.equal(started.filter((argv) => argv.includes('config')).length, 1);
});

// ---- a rule that keeps work from being lost asks for the owner's words, and those words pass the limits of refusals ----
const OWNER_CASES = [
  ['git-clean', 'git clean -fd'],
  ['reset-hard', 'git reset --hard'],
  ['no-verify', 'git commit --no-verify -m x'],
  ['protected-branch-delete', 'git branch -D main'],
];
const allowLine = (rule, reason, command) => `# kaizen-allow ${rule}: ${reason}\n${command}`;
const rowsOf = (r, rule) => r.log.filter((l) => l.rule === rule).map((l) => l.verdict);
const taken = (r, rule, label) => assert.deepEqual([r.status, r.stdout, rowsOf(r, rule)], [0, '', ['allow']], label);

for (const [rule, command] of OWNER_CASES) {
  test(`owner words: ${rule} takes an allow line only with three or more characters in quotes`, async () => {
    for (const tool of ['Bash', 'PowerShell']) {
      for (const reason of ['the owner said yes', 'the owner said "ok"']) {
        assert.equal(problem(await send(allowLine(rule, reason, command), { tool }), 'deny', rule), '', `${tool}: ${reason}`);
      }
      for (const reason of ['the owner said "yes"', 'the owner said \u201cyes\u201d']) {
        taken(await send(allowLine(rule, reason, command), { tool }), rule, `${tool}: ${reason}`);
      }
      const refused = (await send(command, { tool })).decision.permissionDecisionReason;
      assert.ok(refused.includes(`# kaizen-allow ${rule}: "<owner words>"`), `${tool}: ${refused}`);
      assert.doesNotMatch(refused, /<reason>/, tool);
    }
    const sub = await shipped(command, { agent: 'worker' });
    assert.equal(problem(sub, 'deny', rule), '');
    assert.doesNotMatch(sub.decision.permissionDecisionReason, /kaizen-allow/);
  });
}

test('owner words: plain, no quotes, then quotes in one session: refused, refused, taken', async () => {
  for (const [rule, command] of OWNER_CASES) {
    const home = fs.mkdtempSync(path.join(root, 'home-'));
    fs.writeFileSync(path.join(home, 'guards.json'), JSON.stringify({ guards: { 'danger-guard': { mode: 'enforce' } } }));
    const call = (line) => send(line, { env: { KAIZEN_GUARD_HOME: home }, raw: { hook_event_name: 'PreToolUse', session_id: 'order', cwd: R, tool_name: 'Bash', tool_input: { command: line } } });
    for (const line of [command, allowLine(rule, 'the owner said so', command)]) {
      assert.equal((await call(line)).decision?.permissionDecision, 'deny', `${rule}: ${line}`);
    }
    const last = await call(allowLine(rule, 'the owner said "go on"', command));
    assert.deepEqual([last.status, last.stdout], [0, ''], rule);
  }
});

test('owner words: every other rule answers an allow line with no quotes as it did', async () => {
  const dir = sedDir(SED_FILES);
  // rule -> [command, what its allow line with no quotes gets, options]
  const OTHERS = {
    'unknown-command': ['sudo rm -rf x', 'allow'],
    'subagent-git': ['git commit -m x', 'deny', { agent: 'worker' }],
    'recursive-delete': ['rm -rf <R>/data', 'allow'],
    'delete-unrecoverable': ['rm <R>/untracked.txt', 'allow'],
    'delete-recoverable': ['rm <REPO>/clean.txt', 'info', { cwd: REPO }],
    push: ['git push origin main', 'deny'],
    'force-push': ['git push --force origin main', 'deny'],
    'process-kill': ['pkill node', 'deny'],
    'subagent-process-kill': ['pkill node', 'deny', { agent: 'worker' }],
    'sql-no-where': ['psql -c "DELETE FROM users"', 'allow'],
    'git-add-sensitive': ['git add .env', 'allow'],
    'sed-inplace-crlf': [`sed -i s/one/1/ ${dir}/crlf.md`, 'allow'],
    'stdin-wait': ['cat > out.txt', 'allow'],
  };
  const named = /const NAMES = \[([\s\S]*?)\];/.exec(fs.readFileSync(guard, 'utf8'))[1].match(/[a-z][a-z-]+/g);
  assert.deepEqual([...Object.keys(OTHERS), ...OWNER_CASES.map(([rule]) => rule)].sort(), named.sort(), 'every rule of the guard is listed');
  const cases = Object.entries(OTHERS);
  const results = await pool(cases, ([rule, [command, , opts]]) => send(allowLine(rule, 'the owner said so', command), opts));
  cases.forEach(([rule, [, answer]], i) => {
    if (answer === 'deny') assert.equal(problem(results[i], 'deny', rule), '', rule);
    else assert.deepEqual([results[i].status, results[i].stdout, rowsOf(results[i], rule)], [0, '', [answer]], rule);
  });
});

test('owner words: a quoted allow line passes the repeat limit and the ceiling, one with no quotes does not', async () => {
  for (const [rule, command] of OWNER_CASES) {
    for (const [state, braked] of [[{ denies: 10, hits: { [`danger-guard|main|${rule}`]: 10 } }, 'deny'], [{ denies: 25, hits: {} }, 'ask']]) {
      taken(await send(allowLine(rule, 'the owner said "go on"', command), { state }), rule, `${rule} ${braked}`);
      for (const reason of ['the owner said so', '"<owner words>"']) {
        assert.equal(problem(await send(allowLine(rule, reason, command), { state }), braked, rule), '', `${rule} ${braked} ${reason}`);
      }
    }
  }
});

// ---- the two machine safety rules record and stop nothing. No text below is run: no named pipe is made, no busy loop is started ----
const PIPE = 'wsl -d Ubuntu --exec mkfifo /tmp/p';
const EMPTY_LOOP = 'const e=Date.now()+50000;while(Date.now()<e);';
// a script, written and run by the same call, that hands `code` to child processes with -e
const loadScript = (code = EMPTY_LOOP, after = '') => [
  "import { spawn } from 'node:child_process'; import os from 'node:os';",
  `const kids = [...Array(8)].map(() => spawn(process.execPath, ['-e', '${code}']));`,
  after,
].join('\n');
const WRITTEN = {
  Bash: (body) => `cat > load.mjs <<'EOF'\n${body}\nEOF\nnode load.mjs`,
  PowerShell: (body) => `@'\n${body}\n'@ | Set-Content load.mjs\nnode load.mjs`,
};
const rowsIn = (log) => log.map((l) => [l.guard, l.rule, l.verdict]);
const recordedOnly = async (command, rule, opts) => {
  const r = await send(command, opts);
  const label = `${opts?.tool ?? 'Bash'} ${opts?.mode ?? 'enforce'} ${command.slice(0, 120)}`;
  assert.deepEqual([r.status, r.stdout, rowsIn(r.log)], [0, '', [['danger-guard', rule, 'would-deny']]], `${label} ${r.stderr}`);
  assert.doesNotMatch(JSON.stringify(r.log), /\/tmp\/p|Date\.now/, `no command text in the log: ${label}`);
};
const unrecorded = async (command, opts) => {
  const r = await send(command, opts);
  assert.deepEqual([r.status, r.stdout, rowsIn(r.log)], [0, '', []], `${opts?.tool ?? 'Bash'} ${command} ${r.stderr}`);
};

test('machine safety: a named pipe made in wsl is recorded as would-deny and passes, in both shells, also in enforce', async () => {
  for (const tool of ['Bash', 'PowerShell']) {
    for (const mode of ['log', 'enforce']) await recordedOnly(PIPE, 'wsl-pipe', { tool, mode });
  }
});

test('machine safety: an empty loop handed to child processes is recorded and passes; lowering each child leaves no record', async () => {
  const lowered = 'for (const k of kids) os.setPriority(k.pid, os.constants.priority.PRIORITY_LOW);';
  for (const tool of ['Bash', 'PowerShell']) {
    for (const mode of ['log', 'enforce']) {
      await recordedOnly(WRITTEN[tool](loadScript()), 'busy-children', { tool, mode });
      await unrecorded(WRITTEN[tool](loadScript(EMPTY_LOOP, lowered)), { tool, mode });
    }
  }
});

test('machine safety: the harmless forms leave no record', async () => {
  // the nearest harmful forms are recorded, so the silence below is not the silence of rules that are not there
  await recordedOnly(PIPE, 'wsl-pipe');
  await recordedOnly(WRITTEN.Bash(loadScript()), 'busy-children');
  const SPAWNED = "spawn(process.execPath,['-e','while(true){}'])";
  const harmless = [
    'grep -rn "wsl -d Ubuntu --exec mkfifo" docs',
    'rg "wsl.*mk(fifo|nod)" .',
    `grep -rn "${SPAWNED}" .`,
    'mkfifo /tmp/p && ls /tmp',
    `cat > note.md <<'EOF'\nNever run ${PIPE}, nor ${SPAWNED}.\nEOF`,
    "echo 'wsl mkfifo /tmp/p' > note.txt",
    WRITTEN.Bash(loadScript('let n=0;const e=Date.now()+5000;while(Date.now()<e){n++}')),
    'node -e "const e=Date.now()+5000;while(Date.now()<e);"',
    'node -e "const {Worker}=require(\'worker_threads\');new Worker(\'while(true){}\',{eval:true})"',
  ];
  for (const command of harmless) await unrecorded(command);
});

test('machine safety: 21 recorded calls in a session leave a reset-hard refusal a refusal, and its allow line is taken', async () => {
  const home = fs.mkdtempSync(path.join(root, 'home-'));
  fs.writeFileSync(path.join(home, 'guards.json'), JSON.stringify({ guards: { 'danger-guard': { mode: 'enforce' } } }));
  const inSession = (command) => send(command, {
    env: { KAIZEN_GUARD_HOME: home },
    raw: { hook_event_name: 'PreToolUse', session_id: 'machine-21', cwd: R, tool_name: 'Bash', tool_input: { command }, scratchpad_dir: S },
  });
  const loaded = WRITTEN.Bash(loadScript());
  for (let i = 0; i < 21; i++) { // more than the ceiling of a session
    const r = await inSession(i % 2 ? loaded : PIPE);
    assert.deepEqual([r.status, r.stdout], [0, ''], `call ${i + 1}: ${r.stderr}`);
  }
  const denied = await inSession('git reset --hard');
  assert.equal(denied.decision?.permissionDecision, 'deny', 'a refusal, not the ask of the ceiling');
  const allowed = await inSession('# kaizen-allow reset-hard: the owner said "throwaway work"\ngit reset --hard');
  assert.deepEqual([allowed.status, allowed.stdout], [0, '']);
  const rows = fs.readFileSync(path.join(home, 'logs', 'guards.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.deepEqual(rows.map((l) => `${l.rule} ${l.verdict}`), [
    ...Array.from({ length: 21 }, (_, i) => `${i % 2 ? 'busy-children' : 'wsl-pipe'} would-deny`),
    'reset-hard deny', 'reset-hard allow',
  ]);
});

test('machine safety: a command over 65,536 characters is not read by the two rules, whoever calls, in both shells', async () => {
  const MAX = 64 * 1024;
  const padded = (call, length) => `${call}\n#`.padEnd(length, 'x');
  for (const tool of ['Bash', 'PowerShell']) {
    for (const [call, rule] of [[PIPE, 'wsl-pipe'], [WRITTEN[tool](loadScript()), 'busy-children']]) {
      await recordedOnly(padded(call, MAX), rule, { tool });
      await recordedOnly(call, rule, { tool, agent: 'worker' });
      await unrecorded(padded(call, MAX + 1), { tool });
    }
  }
});

test('machine safety: a refusal stands however late the two rules end', async () => {
  // nested substitutions around a long text: it is read again at each level. The last line holds the words both rules look for first.
  const head = `git reset --hard\n${'bash <<< x -c "eval $('.repeat(4)}`;
  const tail = `${')"'.repeat(4)}\n# wsl mkfifo while -e`;
  const room = 8192 - head.length - tail.length;
  const command = head + 'a;'.repeat(Math.floor(room / 2)) + ' '.repeat(room % 2) + tail;
  assert.equal(command.length, 8192);
  // a budget of 1 ms is over before the first rule is asked, as if the two rules had used it all
  assert.equal(problem(await send(command, { env: { KAIZEN_GUARD_BUDGET_MS: '1' } }), 'deny', 'reset-hard'), '');
});

test('machine safety: a call that another rule flags too is answered as without the shape, and a call with no command text is let through', async () => {
  for (const [command, verdict, rule] of [['git reset --hard', 'deny', 'reset-hard'], ['sudo ls', 'ask', 'unknown-command']]) {
    const alone = await send(command);
    for (const text of [`${PIPE}\n${command}`, `${command}\n${PIPE}`]) {
      const mixed = await send(text);
      assert.equal(problem(mixed, verdict, rule), '', text);
      assert.deepEqual([mixed.stdout, rowsIn(mixed.log)], [alone.stdout, [['danger-guard', 'wsl-pipe', 'would-deny'], ...rowsIn(alone.log)]], text);
    }
  }
  for (const tool_input of [undefined, null, {}, { command: null }, { command: Array(70000).fill(1) }, { command: { length: 70000 } }]) {
    const r = await send('', { raw: { hook_event_name: 'PreToolUse', session_id: 'no-command', cwd: R, tool_name: 'Bash', tool_input } });
    assert.deepEqual([r.status, r.stdout, r.log], [0, '', []], JSON.stringify(tool_input)?.slice(0, 60));
  }
});
