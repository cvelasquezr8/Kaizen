import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { control, edit, makeRepo, nestedBare, plant, plantNamed, setup, LFS_MISSING, lfsRepo } from '../worker-report/fixtures/planted.mjs';

// A test run inside a worker pane must not turn the worker rule on for the guards it spawns.
for (const k of ['KAIZEN_ROLE', 'KAIZEN_PANE', 'CLAUDE_CONFIG_DIR']) delete process.env[k];
const guard = fileURLToPath(new URL('./commit-guard.mjs', import.meta.url));
const DEFAULT_CONFIG = fileURLToPath(new URL('../guards.default.json', import.meta.url)); // the config a fresh install gets
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-commit-guard-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const fwd = (p) => p.replace(/\\/g, '/');
const R = fwd(path.join(root, 'outside')); // a folder that is not a repository
const SYS = fwd(path.join(root, 'systemp')); // the system temp folder as the guard sees it: the folders above stay outside it
const APPROVED = []; // every repo made here is listed on its own branch, so only the rule under test fires
const q = (s) => `'${s.replace(/'/g, "'\\''")}'`;
// Fixtures that look like what the guard looks for are built from pieces, so this file holds none of them.
const T = {
  token: ['gh', 'p_', 'a'.repeat(36)].join(''),
  id: ['B9', 'T3'].join('-'),
  folder: '007 - Setup',
  ws: ['Initial', '/workspace/x'].join(''),
  hs: ['kaizen', 'handshake'].join('-'),
};

const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'core.fsmonitor=false', '-c', 'user.name=x', '-c', 'user.email=x', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
};
const write = (repo, rel, text) => { fs.mkdirSync(path.dirname(`${repo}/${rel}`), { recursive: true }); fs.writeFileSync(`${repo}/${rel}`, text); };
// A repo with one base commit on `branch`; `base` files are committed, `staged` are added, `modified` are changed after the commit.
let made = 0;
const mkRepo = ({ branch = 'feat/x', message = 'chore: init', base = {}, staged = {}, modified = {}, listed = true } = {}) => {
  const repo = fwd(path.join(root, `repo${++made}`));
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  for (const [f, t] of Object.entries({ 'a.txt': 'one\n', ...base })) write(repo, f, t);
  git(repo, 'add', '-f', '.');
  git(repo, 'commit', '-q', '-m', message);
  if (branch !== 'main') git(repo, 'checkout', '-q', '-b', branch);
  for (const [f, t] of Object.entries(modified)) write(repo, f, t);
  for (const [f, t] of Object.entries(staged)) { write(repo, f, t); git(repo, 'add', '-f', f); }
  if (listed) APPROVED.push({ repo, branch, plan: 'plan.md', until: '2999-12-31' });
  return repo;
};
const REPO = mkRepo();
const BAD = mkRepo({ message: 'Added stuff' }); // HEAD holds a non-Conventional message to reuse
before(() => { fs.mkdirSync(R, { recursive: true }); fs.mkdirSync(SYS, { recursive: true }); });

let n = 0;
const send = (command, { tool = 'Bash', agent, cwd = REPO, mode = 'enforce', env = {}, raw, approved, terms, home, spawnCwd, allow } = {}) => new Promise((resolve) => {
  const h = home ?? fs.mkdtempSync(path.join(root, 'home-'));
  if (mode === 'enforce') fs.writeFileSync(path.join(h, 'guards.json'), JSON.stringify({ guards: { 'commit-guard': { mode: 'enforce' } } }));
  if (allow) fs.writeFileSync(path.join(h, 'guards.json'), JSON.stringify({ guards: { 'commit-guard': { mode: 'enforce' } }, allow }));
  if (mode === 'shipped') fs.copyFileSync(DEFAULT_CONFIG, path.join(h, 'guards.json'));
  if (terms !== undefined) fs.writeFileSync(path.join(h, 'private-terms.txt'), terms);
  if (approved !== null) { fs.mkdirSync(path.join(h, 'state'), { recursive: true }); fs.writeFileSync(path.join(h, 'state', 'approved-work.json'), typeof approved === 'string' ? approved : JSON.stringify(approved ?? APPROVED)); }
  const expanded = command.replace(/<REPO>/g, REPO).replace(/<BAD>/g, BAD).replace(/<R>/g, R);
  const input = raw ?? { hook_event_name: 'PreToolUse', session_id: `s${++n}`, cwd, tool_name: tool, tool_input: { command: expanded }, ...(agent ? { agent_id: 'a1', agent_type: agent } : {}) };
  const base = { ...process.env, ...env };
  for (const k of ['KAIZEN_ROLE', 'KAIZEN_PANE', 'CLAUDE_CONFIG_DIR']) if (!(k in env)) delete base[k]; // the host session must not turn the worker rule on
  const p = spawn(process.execPath, [guard], { env: { ...base, KAIZEN_GUARD_HOME: h, KAIZEN_GUARD_TEMP_ROOT: SYS }, ...(spawnCwd ? { cwd: spawnCwd } : {}) });
  let stdout = '';
  let stderr = '';
  p.stdout.on('data', (d) => { stdout += d; });
  p.stderr.on('data', (d) => { stderr += d; });
  p.stdin.end(typeof input === 'string' ? input : JSON.stringify(input));
  p.on('close', (status) => {
    const file = path.join(h, 'logs', 'guards.jsonl');
    const log = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    resolve({ status, stdout, stderr, log, home: h, decision: stdout ? JSON.parse(stdout).hookSpecificOutput : null });
  });
});
const pool = async (items, fn, size = 3) => {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: size }, async () => { for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i], i); }));
  return out;
};
const problem = (r, verdict, rule) => {
  if (r.status !== 0) return `exit ${r.status}: ${r.stderr.trim()}`;
  if (r.decision?.permissionDecision !== verdict) return `expected ${verdict}, got ${r.decision?.permissionDecision ?? 'nothing'}`;
  if (!/Recover: \S/.test(r.decision.permissionDecisionReason)) return 'no Recover: line';
  if (rule && !r.log.some((l) => l.rule === rule && l.verdict === verdict)) return `rule ${rule} not logged (${r.log.map((l) => l.rule)})`;
  return '';
};
const silent = (r) => (r.status === 0 && r.stdout === '' ? '' : `exit ${r.status}, output ${r.stdout || r.stderr}`);
// A commit the guard cannot inspect: a deny answer and one guard-refusal row, exit 0, no counter. The row holds a fixed text
// (no path, no git output); the agent is shown the whole message and what to do.
const RECOVER = 'Recover: fix what the reason names and run the commit again, or ask the orchestrator.';
const REFUSED = {
  git: 'git answered with an error, so the commit cannot be inspected',
  top: 'git gave no repository top folder, so the commit cannot be inspected',
  init: 'the repository is created by a git init in this same command, so the commit cannot be inspected',
  linuxDir: 'a commit run through wsl --exec names no absolute Linux path in -C',
  wslEnv: 'WSLENV names a GIT_ variable, so a commit run through wsl --exec cannot be inspected',
  wslRepo: 'a repository variable or option on a commit run through wsl --exec is not supported',
};
const refused = (r, shown, logged, label) => {
  assert.equal(r.status, 0, `${label}: ${r.stderr}`);
  assert.equal(r.stderr, '', label);
  assert.equal(r.decision?.permissionDecision, 'deny', label);
  assert.match(r.decision.permissionDecisionReason, shown, label);
  assert.ok(r.decision.permissionDecisionReason.endsWith(RECOVER), `${label}: ${r.decision.permissionDecisionReason}`);
  assert.deepEqual(r.log.map((l) => [l.guard, l.rule, l.verdict, l.reason]), [['commit-guard', 'guard-refusal', 'deny', logged]], label);
  assert.deepEqual(fs.readFileSync(path.join(r.home, 'logs', 'runs.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).verdict), ['deny'], label);
  assert.ok(!fs.existsSync(path.join(r.home, 'state')) || !fs.readdirSync(path.join(r.home, 'state')).some((f) => f.startsWith('guards-')), `${label}: no counter`);
};
const heredoc = (msg) => `git commit -m "$(cat <<'EOF'\n${msg}\nEOF\n)"`;

// [command, rule, options]. Every command is tried plain, inside bash -c and (unless `sh`) inside powershell -Command.
const DENY = [
  ['git commit -m "add x"', 'commit-format'], ['git commit -m "Feat: x"', 'commit-format'], ['git commit -m "feat:x"', 'commit-format'], ['git commit -m wip', 'commit-format'],
  ['git commit -am "update stuff"', 'commit-format'], ['git commit --message="update"', 'commit-format'], ['git commit -mupdate', 'commit-format'], ['git commit -m "feat: ok" -m "x" -m "Co-Authored-By: Someone"', 'ai-attribution'],
  ['git commit -m "feat: x" -m "Generated with a tool"', 'ai-attribution'], ['git commit -m "feat: x" -m "Written by Claude"', 'ai-attribution'], ['git commit -m "feat: x" -m "\u{1F916}"', 'ai-attribution'],
  ['git commit -m "feat: x" --trailer "Co-Authored-By: Someone"', 'ai-attribution'],
  [`git commit -m "feat: add ${T.folder}"`, 'internal-id'], [`git commit -m "feat: ${T.id} done"`, 'internal-id'],
  [`git commit -m "docs: copy from ${T.ws}"`, 'internal-id'], [`git commit -m "docs: see ${T.hs}"`, 'internal-id'],
  [`git commit -m "feat: add x ${T.token}"`, 'secret-token'], [`git commit -m "feat: x" -m "${T.token}"`, 'secret-token'], [`git commit -m "feat: x" --trailer "Note: ${T.token}"`, 'secret-token'],
  [heredoc(`feat: x\n\n${T.token}`), 'secret-token', { sh: true }], [`git commit -F - <<EOF\nfeat: x ${T.token}\nEOF`, 'secret-token', { sh: true }],
  [`git --git-dir=<REPO>/.git --work-tree=<REPO> commit -m "bad"`, 'commit-format', { cwd: R }], [`git --git-dir <REPO>/.git --work-tree <REPO> commit -m "bad"`, 'commit-format', { cwd: R }],
  [`git --git-dir=<REPO>/.git commit -m "bad"`, 'commit-format', { cwd: R }],
  ['git commit -m "feat: add x as agreed"', 'workflow-phrase'], ['git commit -m "fix: the hub decision"', 'workflow-phrase'],
  ['git commit -m "feat: add acmecorp rule"', 'private-term', { terms: '# private\n\nAcmeCorp\n' }], ['git commit -m "feat: ADD ACMECORP"', 'private-term', { terms: 'acmecorp\n' }],
  [heredoc('add things\n\nbody'), 'commit-format', { sh: true }], [heredoc('feat: x\n\nCo-Authored-By: Someone'), 'ai-attribution', { sh: true }],
  ['git commit -F - <<EOF\nadd things\nEOF', 'commit-format', { sh: true }],
  ['git -C <REPO> commit -m "bad"', 'commit-format', { cwd: R }], ['GIT_DIR=<REPO>/.git git commit -m "bad"', 'commit-format', { sh: true }], ['GIT_INDEX_FILE=<REPO>/.git/index git commit -m "bad"', 'commit-format', { sh: true }],
  ['cd <REPO> && git commit -m "bad"', 'commit-format', { cwd: R }], ['git -c user.name=x commit -m "bad"', 'commit-format'],
  ['git commit -C HEAD', 'commit-format', { cwd: BAD }], ['git commit -c HEAD', 'commit-format', { cwd: BAD }], ['git commit --amend --no-edit', 'commit-format', { cwd: BAD }], ['git commit --reuse-message=HEAD', 'commit-format', { cwd: BAD }],
  ['git commit -m "$(some_tool)"', 'unreadable-message', { verdict: 'ask' }], ['git commit -m "fix: $(cat x)"', 'unreadable-message', { verdict: 'ask' }], ['git commit -m "fix: $HOME"', 'unreadable-message', { verdict: 'ask' }], ['git commit -F -', 'unreadable-message', { verdict: 'ask' }], ['git commit -F no-such-file.txt', 'unreadable-message', { verdict: 'ask' }],
];

test('deny corpus: each commit is denied with a Recover line, plain and inside bash -c and powershell -Command', async (t) => {
  const cases = DENY.flatMap(([cmd, rule, opts = {}], i) => {
    const wrap = (c) => c.replace(/<REPO>/g, REPO).replace(/<BAD>/g, BAD);
    return [{ i, form: 'plain', cmd, rule, opts }, { i, form: 'bash -c', cmd: `bash -c ${q(wrap(cmd))}`, rule, opts },
      ...(opts.sh ? [] : [{ i, form: 'powershell -Command', cmd: `powershell -Command ${q(wrap(cmd))}`, rule, opts }])];
  });
  const results = await pool(cases, (c) => send(c.cmd, c.opts));
  const bad = cases.map((c, k) => [c, problem(results[k], c.opts.verdict ?? 'deny', c.rule)]).filter(([, p]) => p);
  assert.deepEqual(bad.map(([c, p]) => `${c.form}: ${c.cmd} -> ${p}`), []);
  t.diagnostic(`deny ${new Set(cases.filter((c, k) => !problem(results[k], c.opts.verdict ?? 'deny', c.rule)).map((c) => c.i)).size}/${DENY.length} commands, ${cases.length - bad.length}/${cases.length} forms`);
});

const ALLOW = [
  'git commit -m "feat: add x"', 'git commit -m "fix(parser): handle y" -m "Body text."', 'git commit -am "chore: tidy"', 'git commit -m "refactor(core)!: drop the old api"', 'git commit -m "docs: explain the s3 bucket layout"',
  heredoc('feat: add x\n\nA longer body.\n\n- one\n- two'), 'git commit -F - <<EOF\nfix: handle y\nEOF', 'git -C <REPO> commit -m "docs: x"', 'GIT_DIR=<REPO>/.git git commit -m "feat: x"',
  'GIT_INDEX_FILE=<REPO>/.git/no-such-index git commit -m "feat: x"', 'git commit --amend -m "feat: reworded"', 'git commit -m "feat: x" --trailer "Reviewed-by: Someone"', 'git status', 'git log --oneline', 'git add .',
  'git commit-tree HEAD^{tree} -m x', 'node --test x.test.mjs', 'echo git commit -m bad',
  "git commit -m 'fix: quote `npm ci` in docs'", "git commit -m 'docs: the $HOME variable and $(cmd) are plain text here'",
  'git commit -m "feat: support S3 uploads"', 'git commit -m "fix: L2 cache size"', 'git commit -m "docs: 007 - setup notes"',
];

test('allow corpus: every command passes in enforce mode with no output', async (t) => {
  const results = await pool(ALLOW, (c) => send(c, { cwd: c.startsWith('git -C') ? R : REPO }));
  assert.deepEqual(ALLOW.map((c, i) => [c, silent(results[i])]).filter(([, p]) => p), []);
  t.diagnostic(`allow ${ALLOW.length}/${ALLOW.length}`);
});

test('-F reads the file relative to the command folder, and -C/--amend read the reused commit', async () => {
  write(R, 'good.txt', 'feat: from a file\n');
  write(R, 'bad.txt', 'from a file\n');
  assert.equal(silent(await send('git commit -F <R>/good.txt')), '');
  assert.equal(problem(await send('git commit -F <R>/bad.txt'), 'deny', 'commit-format'), '');
  write(REPO, 'msg-bad.txt', 'no header here\n');
  assert.equal(problem(await send('git commit -F msg-bad.txt'), 'deny', 'commit-format'), '');
  assert.equal(silent(await send('git commit -C HEAD')), '', 'the base commit of the shared repo is Conventional');
});

test('a token in the message is denied from a -F file and from a reused commit; the log keeps the class, never the token', async () => {
  write(R, 'tok.txt', `feat: from a file\n\n${T.token}\n`);
  const reused = mkRepo({ message: `feat: x ${T.token}` });
  for (const [cmd, opts] of [['git commit -F <R>/tok.txt', {}], ['git commit -C HEAD', { cwd: reused }], ['git commit --amend --no-edit', { cwd: reused }]]) {
    const r = await send(cmd, opts);
    assert.equal(problem(r, 'deny', 'secret-token'), '', cmd);
    assert.equal(r.log[0].tokenClass, 'github-token');
    assert.ok(!JSON.stringify(r.log).includes(T.token), 'the log never holds the token');
  }
});

test('--git-dir and --work-tree (= and space forms) aim every git call at the other repository, not the folder the command runs in', async () => {
  const dirty = mkRepo({ staged: { 'a.txt': `x = "${T.token}"\n` } }); // the folder the command runs in: its staged token is not part of the commit
  const target = mkRepo({ staged: { 'b.txt': 'fine\n' } });
  const bad = mkRepo({ staged: { 'b.txt': `y = "${T.token}"\n` } });
  const via = (repo, form) => (form === '=' ? `git --git-dir=${repo}/.git --work-tree=${repo} commit -m "feat: x"` : `git --git-dir ${repo}/.git --work-tree ${repo} commit -m "feat: x"`);
  for (const form of ['=', ' ']) {
    assert.equal(silent(await send(via(target, form), { cwd: dirty })), '', `target repo is clean (${form})`);
    assert.equal(problem(await send(via(bad, form), { cwd: dirty }), 'deny', 'diff-secret-token'), '', `target repo holds a token (${form})`);
    assert.equal(problem(await send(via(bad, form), { cwd: R }), 'deny', 'diff-secret-token'), '', `from a folder that is no repository (${form})`);
  }
  assert.equal(silent(await send(`git -C ${R} --git-dir=${target}/.git --work-tree=${target} commit -m "feat: x"`, { cwd: dirty })), '', '-C then the git dir options');
  const rel = mkRepo({ staged: { 'b.txt': `y = "${T.token}"\n` } });
  assert.equal(problem(await send(`git --git-dir=.git --work-tree=. commit -m "feat: x"`, { cwd: rel }), 'deny', 'diff-secret-token'), '', 'relative paths follow the command folder');
});

test('a commit costs at most 2 git processes, 4 with -a or a path (one read of the repo state, one diff per scope, the filters)', async () => {
  const count = async (cmd, cwd) => {
    const trace = path.join(root, `trace-${++made}.txt`);
    const r = await send(cmd, { cwd, env: { GIT_TRACE: trace } });
    assert.equal(silent(r), '', cmd);
    return fs.readFileSync(trace, 'utf8').split('\n').filter((l) => /trace: built-in: git /.test(l)).length;
  };
  const dirty = mkRepo({ modified: { 'a.txt': 'two\n' }, staged: { 'c.txt': 'x\n' } });
  assert.ok(await count('git commit -m "feat: x"', dirty) <= 2, 'staged only');
  assert.ok(await count('git commit -am "feat: x"', dirty) <= 4, 'with -a');
  assert.ok(await count('git commit a.txt -m "feat: x"', dirty) <= 4, 'with a path');
});

test('the first commit of a repository (no HEAD yet) on a protected branch is denied; on a feature branch it is not', async () => {
  const fresh = (branch) => {
    const repo = fwd(path.join(root, `fresh${++made}`));
    fs.mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-q', '-b', branch);
    write(repo, 'a.txt', 'one\n');
    git(repo, 'add', 'a.txt');
    APPROVED.push({ repo, branch, plan: 'plan.md', until: '2999-12-31' });
    return repo;
  };
  assert.equal(problem(await send('git commit -m "feat: x"', { cwd: fresh('main') }), 'deny', 'protected-branch'), '');
  assert.equal(silent(await send('git commit -m "feat: x"', { cwd: fresh('feat/first') })), '');
});

test('a staged sensitive file is denied; templates and deletions are not; -a also covers tracked modified files', async () => {
  const staged = mkRepo({ staged: { '.env': 'A=1\n' } });
  assert.equal(problem(await send('git commit -m "feat: x"', { cwd: staged }), 'deny', 'staged-sensitive'), '');
  assert.equal(problem(await send('git commit -m "feat: x"', { cwd: mkRepo({ staged: { 'keys/server.pem': 'x\n' } }) }), 'deny', 'staged-sensitive'), '');
  assert.equal(silent(await send('git commit -m "feat: x"', { cwd: mkRepo({ staged: { '.env.example': 'A=\n' } }) })), '');
  const del = mkRepo({ base: { '.env': 'A=1\n' } });
  git(del, 'rm', '-q', '--cached', '.env');
  assert.equal(silent(await send('git commit -m "chore: stop tracking the env file"', { cwd: del })), '');
  const dirty = mkRepo({ base: { '.env': 'A=1\n' }, modified: { '.env': 'A=2\n' } });
  assert.equal(silent(await send('git commit -m "feat: x"', { cwd: dirty })), '');
  assert.equal(problem(await send('git commit -am "feat: x"', { cwd: dirty }), 'deny', 'staged-sensitive'), '');
  assert.equal(problem(await send('git commit --all -m "feat: x"', { cwd: dirty }), 'deny', 'staged-sensitive'), '');
});

test('added lines are scanned for ids and token shapes; removed lines and unstaged changes are not', async (t) => {
  const cases = [
    [`token = "${T.token}"\n`, 'diff-secret-token'], [`// ${T.id}\n`, 'diff-internal-id'], [`path ${T.ws}\n`, 'diff-internal-id'],
  ];
  for (const [line, rule] of cases) {
    const r = mkRepo({ staged: { 'src/new.txt': `fine\n${line}` } });
    const res = await send('git commit -m "feat: x"', { cwd: r });
    assert.equal(problem(res, 'deny', rule), '', rule);
    assert.ok(!JSON.stringify(res.log).includes(T.token), 'the log never holds the token');
  }
  assert.equal((await send('git commit -m "feat: x"', { cwd: mkRepo({ staged: { 'a.txt': `x = "${T.token}"\n` } }) })).log[0].tokenClass, 'github-token');
  // arithmetic, a folder-style name, an AWS service and a cache level are not ids on a line the commit adds
  const plain = mkRepo({ staged: { 'src/calc.js': `const left = 404 - used;\nconst note = "see ${T.folder}";\n// S3 bucket, L2 cache, S41\n` } });
  assert.equal(silent(await send('git commit -m "feat: x"', { cwd: plain })), '', 'plain lines are not ids');
  const removed = mkRepo({ base: { 'old.txt': `${T.token}\n` } });
  fs.rmSync(`${removed}/old.txt`);
  git(removed, 'add', 'old.txt');
  assert.equal(silent(await send('git commit -m "fix: drop the leaked value"', { cwd: removed })), '', 'removing a token is fine');
  const unstaged = mkRepo({ modified: { 'a.txt': `${T.token}\n` } });
  assert.equal(silent(await send('git commit -m "feat: x"', { cwd: unstaged })), '', 'not part of the commit');
  assert.equal(problem(await send('git commit -am "feat: x"', { cwd: unstaged }), 'deny', 'diff-secret-token'), '');
  assert.equal(problem(await send('git commit --all -m "feat: x"', { cwd: unstaged }), 'deny', 'diff-secret-token'), '');
  assert.equal(problem(await send('git commit a.txt -m "feat: x"', { cwd: unstaged }), 'deny', 'diff-secret-token'), '');
  t.diagnostic('added-line scan cases checked');
});

test('commits on main, master, developer and develop are denied; a feature branch is not', async () => {
  for (const branch of ['main', 'master', 'developer', 'develop']) {
    assert.equal(problem(await send('git commit -m "feat: x"', { cwd: mkRepo({ branch }) }), 'deny', 'protected-branch'), '', branch);
  }
  assert.equal(silent(await send('git commit -m "feat: x"', { cwd: mkRepo({ branch: 'feature/main-menu' }) })), '');
});

test('approved work: only a listed repo on its listed branch before the date; missing file, other repo, other branch, expiry are denied', async () => {
  const entry = (extra = {}) => ({ repo: REPO, branch: 'feat/x', plan: 'plan.md', until: '2999-12-31', ...extra });
  assert.equal(silent(await send('git commit -m "feat: x"', { approved: [entry()] })), '');
  assert.equal(silent(await send('git commit -m "feat: x"', { approved: [entry({ repo: R }), entry({ until: '2999-12-31T00:00:00Z' })] })), '');
  for (const [name, approved] of [['missing file', null], ['empty list', []], ['other repo', [entry({ repo: R })]], ['other branch', [entry({ branch: 'feat/y' })]],
    ['expired', [entry({ until: '2000-01-01' })]], ['bad date', [entry({ until: 'soon' })]]]) {
    const r = await send('git commit -m "feat: x"', { approved });
    assert.equal(problem(r, 'deny', 'unapproved-work'), '', name);
  }
  const detached = mkRepo();
  git(detached, 'checkout', '-q', '--detach');
  assert.equal(problem(await send('git commit -m "feat: x"', { cwd: detached }), 'deny', 'unapproved-work'), '', 'detached HEAD');
  assert.equal((await send('git commit -m "feat: x"', { approved: '{ not json' })).status, 1, 'an unreadable approval file is an infrastructure failure');
  const hatch = (reason) => `# kaizen-allow unapproved-work: ${reason}\ngit commit -m "feat: x"`;
  assert.equal(silent(await send(hatch('the owner said "commit this one"'), { approved: null })), '');
  assert.equal(problem(await send(hatch('it is fine'), { approved: null }), 'deny', 'unapproved-work'), '');
});

test('a subagent commit is not this guard\'s approval question (danger-guard denies it); its message is still checked', async () => {
  assert.equal(silent(await send('git commit -m "feat: x"', { agent: 'worker', approved: null })), '');
  assert.equal(problem(await send('git commit -m "bad"', { agent: 'worker', approved: null }), 'deny', 'commit-format'), '');
});

test('a missing private-terms file skips the check and is logged once per guard home; a present file is not noted', async () => {
  const first = await send('git commit -m "feat: x"');
  const second = await send('git commit -m "feat: y"', { home: first.home });
  assert.deepEqual([first.status, second.status, first.stdout, second.stdout], [0, 0, '', '']);
  assert.deepEqual(second.log.filter((l) => l.rule === 'private-terms-missing').map((l) => l.verdict), ['info']);
  const present = await send('git commit -m "feat: x"', { terms: 'acmecorp\n' });
  assert.deepEqual(present.log.filter((l) => l.rule === 'private-terms-missing'), []);
});

test('log mode (the default) never blocks: exit 0, no output, would-deny lines without the message', async () => {
  const r = await send(`git commit -m "update ${T.token} and ${T.id}"`, { mode: 'log' });
  assert.deepEqual([r.status, r.stdout], [0, '']);
  assert.deepEqual(r.log.filter((l) => l.verdict === 'would-deny').map((l) => l.rule).sort(), ['commit-format', 'internal-id', 'secret-token']);
  assert.ok(!JSON.stringify(r.log).includes('update'));
});

test('a git that answers with an error is a refusal; a git that cannot run is an infrastructure failure: exit 1 with a reason and no output', async () => {
  const noGit = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== 'path'));
  refused(await send('git commit -m "feat: x"', { cwd: R }), /^git rev-parse failed: fatal: not a git repository/, REFUSED.top, 'no repository');
  for (const [cmd, opts] of [['git commit -m "feat: x"', { env: { ...noGit, PATH: root } }], ['git commit -m "feat: x"', { cwd: `${root}/missing-folder` }], ['git commit --amend --no-edit', { cwd: mkRepo({ listed: true }).replace(/repo\d+$/, 'nope') }]]) {
    const r = await send(cmd, opts);
    assert.deepEqual([r.status, r.stdout], [1, ''], cmd);
    assert.match(r.stderr, /^commit-guard: /);
  }
  for (const bad of ['', 'not json']) assert.equal((await send('', { raw: bad })).status, 1);
});

// A folder the command has not created yet leaves no repository to inspect: ask, with a fixed word for the folder and never its path.
const ASK_MISSING = [
  ['cd <R>/new-dir && git commit -m "feat: x"', {}, 'cd target'],
  ['git -C no-such-folder commit -m "feat: x"', {}, '-C folder'],
  ['git -C <R>/new-dir commit -m "feat: x"', {}, '-C folder'],
  ['cd <REPO> && git -C no-such-folder commit -m "feat: x"', { cwd: R }, '-C folder'],
];
test('a cd target or -C folder that does not exist yet is an ask that names the kind of folder, not the path', async () => {
  for (const [cmd, opts, kind] of ASK_MISSING) {
    const r = await send(cmd, opts);
    assert.equal(problem(r, 'ask', 'missing-folder'), '', cmd);
    assert.match(r.decision.permissionDecisionReason, new RegExp(`^The folder ${kind} does not exist yet, so the commit cannot be inspected\\. Recover: \\S`), cmd);
    assert.ok(!r.decision.permissionDecisionReason.includes('new-dir') && !r.decision.permissionDecisionReason.includes('no-such-folder'), 'no path in the reason');
    assert.ok(!JSON.stringify(r.log).includes('new-dir') && !JSON.stringify(r.log).includes('no-such-folder'), 'no path in the log');
    assert.equal(r.stderr, '', cmd);
  }
});

// A repository the command creates itself (`git init` earlier in the same line) does not exist when the guard looks: it cannot read
// the staged files or the branch, so it fails closed with a message that says to run git init in its own call. A refusal, never an ask:
// an ask would only be logged in log mode and a hatch could lift it, letting an uninspected commit through.
const CLEAN_INIT = /^the repository is created by a git init in this same command, so the commit cannot be inspected; run git init in its own call, then commit in a separate command\./;
test('a commit after a git init of the same command is refused with a clean message, in every mode, and no hatch lifts it', async () => {
  const shapes = ['cd <R> && git init -q && git add -A && git commit -m "feat: x"', 'git init -q <R> && git -C <R> commit -m "feat: x"', 'cd <R>; git init; git commit -m "feat: x"',
    'cd <R> && git init -q && git commit --amend --no-edit', 'cd <R> && git init -q && git commit -C HEAD', 'git init -q <R>/a && git -C <R> commit -m "feat: x"',
    `cd <R> && git init -q && git commit -m "feat: ${T.token}"`, 'cd <R> && git init -q && git commit -m "Added stuff"',
    '# kaizen-allow missing-folder: the owner said "run it"\ncd <R> && git init -q && git commit -m "feat: x"'];
  for (const mode of ['enforce', 'shipped', 'log']) {
    for (const cmd of shapes) {
      const r = await send(cmd, { mode });
      refused(r, CLEAN_INIT, REFUSED.init, `${mode}: ${cmd}`);
    }
  }
});

// The folder not existing yet changes nothing: an ask would only be logged in log mode and the commit would pass uninspected.
test('a commit after a git init in a folder that does not exist yet gets the same refusal, not the missing-folder ask', async () => {
  const shapes = ['cd <R>/new-dir && git init -q -b feat/x rp && git -C rp add a && git -C rp commit -m "feat: x"',
    'git -C <R>/new-dir init && git -C <R>/new-dir commit -m "feat: x"', 'cd <R>/new-dir && git init && git commit -m "feat: x"'];
  for (const mode of ['log', 'enforce']) {
    for (const cmd of shapes) {
      const r = await send(cmd, { mode });
      refused(r, CLEAN_INIT, REFUSED.init, `${mode}: ${cmd}`);
    }
  }
});

// What the other commits of the command raise must still count: without it, retries never reach the cap and a later hatch
// with no quotes would get through. The order of the commits does not matter.
test('a refusal for a missing folder still counts the findings of the other commits of the command', async () => {
  const earlier = 'git commit --allow-empty -m "fix: as agreed"';
  const refusing = 'git init new-dir && git -C new-dir commit --allow-empty -m "feat: x"';
  for (const mode of ['shipped', 'enforce']) {
    for (const cmd of [`${earlier} && ${refusing}`, `${refusing} && ${earlier}`]) {
      const home = fs.mkdtempSync(path.join(root, 'home-'));
      const call = (command) => send('', { mode, home, raw: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'retries', cwd: REPO, tool_name: 'Bash', tool_input: { command } }) });
      for (const n of [1, 2]) {
        const r = await call(cmd);
        assert.equal(r.decision?.permissionDecision, 'deny', `${mode} call ${n}: ${cmd}`);
        assert.match(r.decision.permissionDecisionReason, CLEAN_INIT, `${mode} call ${n}: ${cmd}`);
      }
      const last = await call(earlier);
      assert.equal(problem(last, 'deny', 'workflow-phrase'), '', `${mode} call 3: ${cmd}`);
      assert.match(last.decision.permissionDecisionReason, /workflow-phrase 3 or more times/, `${mode} call 3: ${cmd}`);
      assert.equal(silent(await call(`# kaizen-allow workflow-phrase: the owner said "this wording is fine"\n${earlier}`)), '', `${mode} call 4: ${cmd}`);
    }
  }
});

test('without a git init before the commit the old error stays: init after the commit, or inside a string, is not an init', async () => {
  for (const cmd of ['cd <R> && git commit -m "feat: x" && git init -q', 'echo "git init" && cd <R> && git commit -m "feat: x"']) {
    const r = await send(cmd);
    refused(r, /^git rev-parse failed: fatal: not a git repository/, REFUSED.top, cmd);
  }
});

test('an existing folder that is not a repository, reached by cd or -C, is still blocked: a refusal', async () => {
  for (const cmd of ['cd <R> && git commit -m "feat: x"', 'git -C <R> commit -m "feat: x"']) {
    const r = await send(cmd);
    refused(r, /^git rev-parse failed: /, REFUSED.top, cmd);
  }
});

test('a forced failure (the crash switch of the guard core) exits 1 with a reason and no output', async () => {
  const r = await send('echo hi', { env: { KAIZEN_GUARD_FORCE_FAIL: 'commit-guard' } });
  assert.deepEqual([r.status, r.stdout], [1, '']);
  assert.match(r.stderr, /^commit-guard: /);
});

// A node start that eats most of the budget (a memory spike) and a git that never answers: the guard cuts git at its own
// deadline and answers deny with a guard-budget row, instead of waiting out the full git timeout and failing the hook.
// The slow git is a copy of the node binary named git; a preload makes it sleep, and makes the guard itself start late.
test('a git that does not answer before the budget ends: deny with a guard-budget row, exit 0, before the hook timeout', { timeout: 60000 }, async () => {
  const bin = fs.mkdtempSync(path.join(root, 'slow-git-'));
  const fake = path.join(bin, process.platform === 'win32' ? 'git.exe' : 'git');
  try { fs.linkSync(process.execPath, fake); } catch { fs.copyFileSync(process.execPath, fake); }
  const preload = fwd(path.join(bin, 'slow.cjs'));
  fs.writeFileSync(preload, `const slowGit = /^git(\\.exe)?$/i.test(require('node:path').basename(process.execPath));
if (slowGit) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000);
else for (const end = Date.now() + 2000; Date.now() < end;);
`);
  const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === 'path');
  const started = performance.now();
  const r = await send('git commit -m "feat: x"', { env: { [pathKey]: `${bin}${path.delimiter}${process.env[pathKey]}`, NODE_OPTIONS: `--require "${preload}"`, KAIZEN_GUARD_TEST: '1', KAIZEN_GUARD_BUDGET_MS: '4000' } });
  const ms = performance.now() - started;
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.decision.permissionDecision, 'deny');
  assert.match(r.decision.permissionDecisionReason, /^commit-guard could not finish in 4000 ms; retry the call, and tell the orchestrator if it repeats/);
  assert.deepEqual(r.log.map((l) => [l.guard, l.rule, l.verdict]), [['commit-guard', 'guard-budget', 'deny']]);
  assert.ok(ms < 5000, `took ${ms} ms`);
});

// The same with a normal node start: git's own 2.5 s timeout ends before the deadline, and that is still an overrun, never exit 1.
test('a git killed by its own timeout at a normal start: deny with a guard-budget row, exit 0, before the hook timeout', { timeout: 60000 }, async () => {
  const bin = fs.mkdtempSync(path.join(root, 'slow-git-'));
  const fake = path.join(bin, process.platform === 'win32' ? 'git.exe' : 'git');
  try { fs.linkSync(process.execPath, fake); } catch { fs.copyFileSync(process.execPath, fake); }
  const preload = fwd(path.join(bin, 'slow.cjs'));
  fs.writeFileSync(preload, `const slowGit = /^git(\\.exe)?$/i.test(require('node:path').basename(process.execPath));
if (slowGit) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000);
`);
  const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === 'path');
  const started = performance.now();
  const r = await send('git commit -m "feat: x"', { env: { [pathKey]: `${bin}${path.delimiter}${process.env[pathKey]}`, NODE_OPTIONS: `--require "${preload}"`, KAIZEN_GUARD_TEST: '1', KAIZEN_GUARD_BUDGET_MS: '4000' } });
  const ms = performance.now() - started;
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.decision.permissionDecision, 'deny');
  assert.match(r.decision.permissionDecisionReason, /^commit-guard could not finish in 4000 ms; retry the call, and tell the orchestrator if it repeats/);
  assert.deepEqual(r.log.map((l) => [l.guard, l.rule, l.verdict]), [['commit-guard', 'guard-budget', 'deny']]);
  assert.ok(ms < 5000, `took ${ms} ms`);
});

// The shipped default config enforces rules with no recorded false block, one by one:
// each needs a commit it denies and the nearest safe commit it lets through.
const shipped = (command, opts = {}) => send(command, { ...opts, mode: 'shipped' });
const SHIPPED_ENFORCED = [
  ['workflow-phrase', 'git commit -m "feat: add x as agreed"', 'git commit -m "feat: add x"', {}, {}],
  ['secret-token', `git commit -m "feat: add x ${T.token}"`, 'git commit -m "feat: add x"', {}, {}],
  ['diff-secret-token', 'git commit -m "feat: x"', 'git commit -m "feat: x"', { cwd: mkRepo({ staged: { 'a.txt': `x = "${T.token}"\n` } }) }, { cwd: mkRepo({ staged: { 'a.txt': 'fine\n' } }) }],
  ['ai-attribution', 'git commit -m "feat: x" -m "Co-Authored-By: Claude"', 'git commit -m "feat: add x" -m "Body text."', {}, {}],
];
for (const [rule, block, allow, blockOpts, allowOpts] of SHIPPED_ENFORCED) {
  test(`shipped config: ${rule} is denied for the main thread`, async () => {
    assert.equal(problem(await shipped(block, blockOpts), 'deny', rule), '');
  });
  test(`shipped config: ${rule} lets the nearest safe commit through`, async () => {
    const r = await shipped(allow, allowOpts);
    assert.deepEqual([r.status, r.stdout, r.log.filter((l) => l.rule === rule)], [0, '', []]);
  });
}

// Each of these rules denies a commit it covers, and the shipped default keeps it in log mode: each one still stops normal work.
test('shipped config: rules with known false blocks stay in log mode', async () => {
  const env = mkRepo({ staged: { '.env.sandbox': 'A=1\n' } });
  for (const [rule, command, opts] of [
    ['internal-id', `git commit -m "feat: ${T.id} done"`, {}],
    ['private-term', 'git commit -m "feat: add acmecorp rule"', { terms: 'acmecorp\n' }],
    ['staged-sensitive', 'git commit -m "chore: x"', { cwd: env }],
  ]) {
    const r = await shipped(command, opts);
    assert.deepEqual([r.status, r.stdout], [0, ''], rule);
    assert.deepEqual(r.log.filter((l) => l.verdict !== 'info').map((l) => [l.rule, l.verdict]), [[rule, 'would-deny']], rule);
  }
});

test('shipped config: a commit on a protected branch stays in log mode', async () => {
  const r = await shipped('git commit -m "feat: x"', { cwd: mkRepo({ branch: 'main' }) });
  assert.deepEqual([r.status, r.stdout, r.log.filter((l) => l.verdict !== 'info').map((l) => [l.rule, l.verdict])], [0, '', [['protected-branch', 'would-deny']]]);
});

// ---- the repository of a commit the command text proves is the subject an allowlist entry can name ----
const SUBJECT_RULES = ['protected-branch', 'unapproved-work', 'internal-id', 'diff-internal-id'];
const ALLOW_REASON = 'repository without a remote';
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const subjectOf = (repo) => (process.platform === 'win32' || process.platform === 'darwin' ? repo.toLowerCase() : repo);
// A main-thread commit on main in a repository nobody approved: the four subject rules fire on the message and the staged line.
const note = { id: ['0', '06 - Setup'].join(''), line: `${'see '}${'T3-A1'}\n` };
const mkNotes = () => mkRepo({ branch: 'main', staged: { 'note.md': note.line }, listed: false });
const NOTES = mkNotes();
const OTHER = mkNotes();
const MESSAGE = `docs(notes): see ${note.id}`;
before(() => {
  fs.cpSync(NOTES, `${NOTES}-x`, { recursive: true }); // a sibling whose path starts with the notes repository path
  fs.mkdirSync(`${NOTES}/sub`);
  git(`${NOTES}/sub`, 'init', '-q', '-b', 'main'); // a repository inside the notes folder
  write(`${NOTES}/sub`, 'a.txt', 'one\n');
  git(`${NOTES}/sub`, 'add', '.');
  git(`${NOTES}/sub`, 'commit', '-q', '-m', 'chore: init');
  write(`${NOTES}/sub`, 'note.md', note.line);
  git(`${NOTES}/sub`, 'add', 'note.md');
  fs.mkdirSync(`${NOTES}/folder`);
});
// An allowlist with one entry per rule for each repository, in enforce mode.
const withAllow = (repos, rules = SUBJECT_RULES) => {
  const home = fs.mkdtempSync(path.join(root, 'home-'));
  const allow = rules.flatMap((rule) => repos.map((repo) => ({ guard: 'commit-guard', rule, match: `^${esc(subjectOf(repo))}$`, reason: ALLOW_REASON })));
  fs.writeFileSync(path.join(home, 'guards.json'), JSON.stringify({ guards: { 'commit-guard': { mode: 'enforce' } }, allow }));
  return home;
};
const notesSend = (command, { repos = [NOTES], rules, ...opts } = {}) => send(command, { home: withAllow(repos, rules), mode: 'custom', terms: '', ...opts });
const allowedRows = (r) => r.log.filter((l) => l.verdict === 'allow' && l.allowlist === ALLOW_REASON).map((l) => l.rule).sort();
const FOUR = [...SUBJECT_RULES].sort();
const letsThrough = (r) => assert.deepEqual([r.status, r.stdout, allowedRows(r)], [0, '', FOUR]);
const stillBlocked = (r) => {
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.decision?.permissionDecision, 'deny', 'a denied commit');
  assert.deepEqual(allowedRows(r), [], 'no allowlist row');
};
const MSG = `git commit -m "${MESSAGE}"`;

test('[repo-subject] cd then commit in the notes repository is allowed by the entries, from any hook folder', async () => {
  letsThrough(await notesSend(`cd ${NOTES} && ${MSG}`, { cwd: R }));
});
test('[repo-subject] cd then commit after a semicolon is allowed', async () => {
  letsThrough(await notesSend(`cd "${NOTES}"; ${MSG}`, { cwd: OTHER }));
});
test('[repo-subject] the three-line form is allowed', async () => {
  letsThrough(await notesSend(`cd "${NOTES}"\ngit add -- note.md\n${MSG}`, { cwd: OTHER }));
});
test('[repo-subject] a subfolder of the notes repository has the same repository', async () => {
  letsThrough(await notesSend(`cd ${NOTES}/folder && ${MSG}`, { cwd: OTHER }));
});
test('[repo-subject] two commits in the same repository keep the subject', async () => {
  letsThrough(await notesSend(`cd ${NOTES} && ${MSG} && ${MSG}`, { cwd: OTHER }));
});
test('[repo-subject] the log never holds the repository path', async () => {
  const r = await notesSend(`cd ${NOTES} && ${MSG}`, { cwd: OTHER });
  letsThrough(r);
  assert.ok(!JSON.stringify(r.log).toLowerCase().includes(NOTES.toLowerCase()), 'no repository path in the log');
});
test('[repo-subject] the same commit with no leading cd is not allowed', async () => {
  stillBlocked(await notesSend(MSG, { cwd: NOTES }));
});
test('[repo-subject] a repository whose path starts with the notes path is not allowed', async () => {
  stillBlocked(await notesSend(`cd ${NOTES}-x && ${MSG}`, { cwd: OTHER }));
});
test('[repo-subject] a repository inside the notes folder is not allowed', async () => {
  stillBlocked(await notesSend(`cd ${NOTES}/sub && ${MSG}`, { cwd: OTHER }));
});
test('[repo-subject] a cd that may not run does not name the repository', async () => {
  stillBlocked(await notesSend(`false && cd ${NOTES}; ${MSG}`, { cwd: OTHER }));
});
test('[repo-subject] a -C commit with no leading cd does not name the repository', async () => {
  stillBlocked(await notesSend(`git -C ${NOTES} commit -m "${MESSAGE}"; false && cd ${NOTES}; ${MSG}`, { cwd: OTHER }));
});
test('[repo-subject] a cd that runs only when something failed does not name the repository', async () => {
  stillBlocked(await notesSend(`cd ${NOTES} || ${MSG}`, { cwd: OTHER }));
});
test('[repo-subject] an exported GIT_DIR after the cd does not name the repository', async () => {
  stillBlocked(await notesSend(`cd ${NOTES}; export GIT_DIR=${OTHER}/.git; ${MSG}`, { cwd: OTHER }));
});
test('[repo-subject] git -c core.worktree does not name the repository', async () => {
  stillBlocked(await notesSend(`cd ${NOTES} && git -c core.worktree=${OTHER} commit -m "${MESSAGE}"`, { cwd: OTHER }));
});
test('[repo-subject] a DEBUG trap that moves the shell does not name the repository', async () => {
  stillBlocked(await notesSend(`cd ${NOTES}; trap 'cd ${OTHER}' DEBUG; ${MSG}`, { cwd: OTHER }));
});
test('[repo-subject] PowerShell never names the repository', async () => {
  stillBlocked(await notesSend(`cd ${NOTES}; ${MSG}`, { cwd: OTHER, tool: 'PowerShell' }));
});
test('[repo-subject] a subagent never gets a subject', async () => {
  const r = await notesSend(`cd ${NOTES} && ${MSG}`, { cwd: OTHER, agent: 'worker' });
  stillBlocked(r);
  assert.ok(r.log.some((l) => l.verdict === 'deny'));
});
test('[repo-subject] two commits in different repositories lose the subject', async () => {
  stillBlocked(await notesSend(`cd ${NOTES} && ${MSG} && git -C ${OTHER} commit -m "${MESSAGE}"`, { cwd: R }));
});
test('[repo-subject] an entry for another repository does not allow this one', async () => {
  stillBlocked(await notesSend(`cd ${NOTES} && ${MSG}`, { repos: [OTHER], cwd: R }));
});
test('[repo-subject] a token-shaped secret is still denied: that rule never gets a subject', async () => {
  const r = await notesSend(`cd ${NOTES} && git commit -m "${MESSAGE} ${T.token}"`, { cwd: R, rules: [...SUBJECT_RULES, 'secret-token'] });
  assert.equal(r.decision?.permissionDecision, 'deny');
  assert.ok(r.log.some((l) => l.rule === 'secret-token' && l.verdict === 'deny'));
  assert.ok(allowedRows(r).includes('internal-id'), 'the rules that precede it are still allowed'); // the first deny ends the run
});
test('[repo-subject] an AI attribution is still denied: that rule never gets a subject', async () => {
  const r = await notesSend(`cd ${NOTES} && git commit -m "docs(notes): x" -m "Generated with Claude Code"`, { cwd: R, rules: [...SUBJECT_RULES, 'ai-attribution'] });
  assert.equal(r.decision?.permissionDecision, 'deny');
  assert.ok(r.log.some((l) => l.rule === 'ai-attribution' && l.verdict === 'deny'));
});

// ---- "generated with" and "generated by" mid-line count only when no known non-AI generator follows; a line that starts with them always counts ----
const ROBOT = '\u{1F916}';
for (const [name, command] of [
  ['files generated by protoc', 'git commit -m "fix: handle files generated by protoc"'],
  ['files generated with make', 'git commit -m "docs: list files generated with make"'],
  ['a client generated by openapi-generator', 'git commit -m "feat: add the client generated by openapi-generator"'],
  ['a schema generated by prisma followed by a full stop', 'git commit -m "chore: refresh the schema generated by Prisma."'],
]) {
  test(`[ai-attribution] allowed: ${name}`, async () => assert.equal(silent(await send(command)), '', command));
}

for (const [name, command] of [
  ['Generated with Claude Code on a line of its own', 'git commit -m "feat: x" -m "Generated with Claude Code"'],
  ['the robot emoji before Generated with', `git commit -m "feat: x" -m "${ROBOT} Generated with [Claude Code](https://example.invalid)"`],
  ['Generated by GitHub Copilot on a line of its own', 'git commit -m "feat: x" -m "Generated by GitHub Copilot"'],
  ['Generated by OpenAI Codex on a line of its own', 'git commit -m "feat: x" -m "Generated by OpenAI Codex"'],
  ['Generated by DeepSeek on a line of its own', 'git commit -m "feat: x" -m "Generated by DeepSeek"'],
  ['Generated by an unknown tool on a line of its own', 'git commit -m "feat: x" -m "Generated by SomeNewTool"'],
  ['Generated by a known generator on a line of its own', 'git commit -m "feat: x" -m "Generated by protoc"'],
  ['tests generated by Sonnet mid-line', 'git commit -m "fix: tests generated by Sonnet"'],
  ['code generated by Opus mid-line', 'git commit -m "fix: code generated by Opus 5"'],
  ['a parser generated by ChatGPT after a comma', 'git commit -m "fix: parser, generated by ChatGPT"'],
  ['notes generated with the help of an AI', 'git commit -m "docs: notes generated with the help of an AI"'],
  ['a generator name that is only a prefix of the next word', 'git commit -m "fix: files generated by makeshift tool"'],
  ['Co-Authored-By', 'git commit -m "feat: x" -m "Co-Authored-By: x"'],
  ['the Anthropic no-reply address', `git commit -m "feat: x" -m "${['noreply', 'anthropic.com'].join('@')}"`],
]) {
  test(`[ai-attribution] still blocked: ${name}`, async () => assert.equal(problem(await send(command), 'deny', 'ai-attribution'), '', command));
}

// ---- audit fixes: a subject and a generator exemption need the text to prove them ----
test('[audit-fix] a plain cd then commit keeps the subject', async () => {
  letsThrough(await notesSend(`cd ${NOTES} && ${MSG}`, { cwd: OTHER }));
});
test('[audit-fix] an env prefix that spells GIT_DIR with a backslash does not name the repository', async () => {
  stillBlocked(await notesSend(`cd ${NOTES} && env G\\IT_DIR=${OTHER}/.git git commit -m "${MESSAGE}"`, { cwd: OTHER }));
});
test('[audit-fix] an env prefix that spells GIT_DIR with empty quotes does not name the repository', async () => {
  stillBlocked(await notesSend(`cd ${NOTES} && G""IT_DIR=${OTHER}/.git git commit -m "${MESSAGE}"`, { cwd: OTHER }));
});
test('[audit-fix] an assignment line that spells GIT_DIR with a backslash does not name the repository', async () => {
  stillBlocked(await notesSend(`cd ${NOTES}; G\\IT_DIR=${OTHER}/.git; ${MSG}`, { cwd: OTHER }));
});
test('[audit-fix] a cd whose input redirect can fail does not name the repository', async () => {
  stillBlocked(await notesSend(`cd ${NOTES} < ${R}/absent-input; ${MSG}`, { cwd: OTHER }));
});

for (const [name, command] of [
  ['a known generator on its own', 'git commit -m "fix: handle files generated by protoc"'],
  ['a known generator followed by a full stop', 'git commit -m "chore: refresh the schema generated by Prisma."'],
  ['a known generator in parentheses', 'git commit -m "docs: list the files (generated by make)"'],
  ['a known generator that ends a sentence', 'git commit -m "fix: x" -m "Files generated by protoc. Rebuilt the parser by hand."'],
]) {
  test(`[audit-fix] generator allowed: ${name}`, async () => assert.equal(silent(await send(command)), '', command));
}
for (const [name, command] of [
  ['a generator and an AI name joined by and', 'git commit -m "fix: x" -m "Code generated by protoc and ChatGPT"'],
  ['a generator and an AI name joined by and, make and claude', 'git commit -m "fix: x" -m "Files generated by make and claude"'],
  ['a generator followed by a source', 'git commit -m "fix: x" -m "Files generated with tsc from a prompt"'],
  ['a generator followed by more words in the same sentence', 'git commit -m "build: files generated by the webpack build"'],
  ['a generator followed by words that credit an assistant', 'git commit -m "fix: x" -m "The types are generated with tsc and checked in by Opus."'],
]) {
  test(`[audit-fix] generator still blocked: ${name}`, async () => assert.equal(problem(await send(command), 'deny', 'ai-attribution'), '', command));
}

// ---- the build, cargo and openapi-typescript are build tools too, and a listed tool may carry its version ----
for (const [name, message] of [
  ['the build', 'read the types generated by the build'],
  ['cargo', 'refresh the bindings generated by cargo'],
  ['openapi-typescript', 'use the client types generated by openapi-typescript.'],
  ['a tool with a version', 'read the stubs generated by protoc 3.21'],
  ['a tool with a v version that ends a sentence', 'read the stubs generated by protoc v3.21.1. Rebuild them by hand.'],
  ['a tool with a version in parentheses', 'list the files (generated by protoc 3.21)'],
  ['the build with a version', 'read the types generated by the build 12'],
]) {
  test(`[build-tools] allowed: ${name}`, async () => {
    for (const caller of [{}, { agent: 'worker' }]) assert.equal(silent(await send(`git commit -m "fix: ${message}"`, caller)), '', message);
  });
}
for (const [name, command] of [
  ['the build and a second name', 'git commit -m "fix: read the types generated by the build and ChatGPT"'],
  ['the build agent', 'git commit -m "fix: read the types generated by the build agent Claude"'],
  ['the build at the start of a line', 'git commit -m "fix: x" -m "Generated by the build"'],
  ['cargo at the start of a line', 'git commit -m "fix: x" -m "Generated by cargo"'],
  ['a versioned tool at the start of a line', 'git commit -m "fix: x" -m "Generated by protoc 3.21"'],
  ['a version and a second name', 'git commit -m "fix: read the stubs generated by protoc 3.21 and ChatGPT"'],
  ['a version with a word glued to it', 'git commit -m "fix: read the stubs generated by protoc 3.21-claude"'],
  ['two numbers after the tool', 'git commit -m "fix: read the stubs generated by protoc 3 5"'],
  ['an unknown name with a version', 'git commit -m "fix: read the stubs generated by Claude 3.5"'],
  ['openapi-typescript with a second name', 'git commit -m "fix: read the types generated by openapi-typescript with Claude"'],
  ['build without the', 'git commit -m "fix: read the types generated by build"'],
  ['build without the and with a version', 'git commit -m "fix: read the types generated with build 3.21"'],
  ['a longer name than the build', 'git commit -m "fix: read the types generated by the builder"'],
  ['a name in front of the build', 'git commit -m "fix: read the types generated by the Claude build"'],
]) {
  test(`[build-tools] still blocked: ${name}`, async () => {
    for (const caller of [{}, { agent: 'worker' }]) assert.equal(problem(await send(command, caller), 'deny', 'ai-attribution'), '', command);
  });
}

// ---- the owner decisions stay as they are ----
test('[owner-boundary] a staged environment file is still a staged-sensitive would-deny in the shipped config', async () => {
  const repo = mkRepo({ staged: { '.env.test': 'A=1\n' } });
  const r = await shipped('git commit -m "feat: x"', { cwd: repo });
  assert.deepEqual([r.status, r.stdout], [0, '']);
  assert.deepEqual(r.log.filter((l) => l.rule === 'staged-sensitive').map((l) => l.verdict), ['would-deny']);
});

// ---- wsl --exec: the commit runs inside Linux, so every git call of the guard runs there too ----
// A fake wsl (KAIZEN_GUARD_WSL): it reads `[-d X] (--exec|-e) prog args...`, logs {distro, argv} as one JSON line, maps each argument that
// starts with a single `/` onto the temp root (the "Linux" file system holding the test repos), runs the program, prints its output with
// the temp root mapped back to `/` (as real WSL prints Linux paths, `--show-toplevel` included) and passes its status on.
const wslLog = path.join(root, 'fake-wsl.log');
const fakeWsl = path.join(root, 'fake-wsl.mjs');
const rootRe = fwd(root).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
fs.writeFileSync(fakeWsl, `import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
const args = process.argv.slice(2);
let i = 0;
let distro = null;
if (args[i] === '-d') { distro = args[i + 1]; i += 2; }
if (args[i] !== '--exec' && args[i] !== '-e') { process.stderr.write('fake wsl: unsupported form\\n'); process.exit(2); }
const argv = args.slice(i + 1);
fs.appendFileSync(${JSON.stringify(wslLog)}, JSON.stringify({ distro, argv }) + '\\n');
const mapped = argv.map((a) => (/^\\/(?!\\/)/.test(a) ? ${JSON.stringify(fwd(root))} + a : a));
const r = spawnSync(mapped[0], mapped.slice(1), { stdio: ['inherit', 'pipe', 'inherit'], maxBuffer: 1 << 26 });
process.stdout.write((r.stdout ?? Buffer.alloc(0)).toString('utf8').replace(new RegExp(${JSON.stringify(rootRe)}, 'gi'), ''));
process.exit(r.status ?? 1);
`);
// The seam needs KAIZEN_GUARD_TEST=1. Unless a test passes its own list, every listed repo is approved as a WSL repo of the Ubuntu distro too.
const unc = (repo, distro = 'Ubuntu') => `//wsl.localhost/${distro}/${path.basename(repo)}`;
const wslSend = (command, opts = {}) => {
  fs.writeFileSync(wslLog, '');
  return send(command, { approved: APPROVED.map((e) => ({ ...e, repo: unc(e.repo) })), ...opts, env: { KAIZEN_GUARD_TEST: '1', ...opts.env, KAIZEN_GUARD_WSL: fakeWsl } });
};
const wslCalls = () => fs.readFileSync(wslLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const lx = (repo) => `/${path.basename(repo)}`; // the repo as the fake Linux side addresses it
const WSL = 'MSYS_NO_PATHCONV=1 wsl -d Ubuntu --exec git';

test('[wsl] a commit through wsl --exec is checked: its message is denied, and every git call ran inside wsl', async () => {
  const r = await wslSend(`${WSL} -C ${lx(REPO)} commit -m "fix: as agreed in the hub decision"`);
  assert.equal(problem(r, 'deny', 'workflow-phrase'), '');
  const calls = wslCalls();
  assert.ok(calls.length >= 2, 'the repository state and the diff were read');
  for (const c of calls) {
    assert.equal(c.distro, 'Ubuntu');
    assert.equal(c.argv[0], 'git');
    assert.deepEqual(c.argv.slice(1, 8), ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.quotepath=off', '-C', lx(REPO)]);
  }
});

test('[wsl] a clean message through wsl --exec is allowed with no output; no -d runs in the default distro', async () => {
  assert.equal(silent(await wslSend(`${WSL} -C ${lx(REPO)} commit -m "fix: tidy the parser"`)), '');
  assert.equal(silent(await wslSend(`wsl --exec git -C ${lx(REPO)} commit -m "fix: tidy the parser"`, { agent: 'worker' })), '');
  assert.deepEqual(new Set(wslCalls().map((c) => c.distro)), new Set([null]));
});

test('[wsl] a message that is not Conventional is denied through wsl --exec, from Bash and from PowerShell', async () => {
  assert.equal(problem(await wslSend(`wsl -d Ubuntu --exec git -C ${lx(REPO)} commit -m "Added stuff"`), 'deny', 'commit-format'), '');
  assert.equal(problem(await wslSend(`wsl.exe -d Ubuntu --exec git -C ${lx(REPO)} commit -m "Added stuff"`, { tool: 'PowerShell' }), 'deny', 'commit-format'), '');
});

test('[wsl] the staged diff is read inside wsl: a token on an added line is denied', async () => {
  const repo = mkRepo({ staged: { 'src/new.txt': `x = "${T.token}"\n` } });
  const r = await wslSend(`${WSL} -C ${lx(repo)} commit -m "fix: x"`);
  assert.equal(problem(r, 'deny', 'diff-secret-token'), '');
  assert.ok(wslCalls().some((c) => c.argv.includes('diff')), 'the diff ran through wsl');
});

test('[wsl] the branch is read inside wsl: a commit on a protected branch is denied', async () => {
  assert.equal(problem(await wslSend(`${WSL} -C ${lx(mkRepo({ branch: 'main' }))} commit -m "fix: x"`), 'deny', 'protected-branch'), '');
});

test('[wsl] -F reads the message file inside wsl, relative to the -C folder; an unreadable file is an ask', async () => {
  write(root, 'wsl-msg.txt', 'fix: as agreed\n');
  assert.equal(problem(await wslSend(`${WSL} -C ${lx(REPO)} commit -F /wsl-msg.txt`), 'deny', 'workflow-phrase'), '');
  assert.deepEqual(wslCalls().filter((c) => c.argv[0] === 'cat').map((c) => c.argv), [['cat', '--', '/wsl-msg.txt']]);
  write(REPO, 'rel-msg.txt', 'fix: as agreed\n');
  assert.equal(problem(await wslSend(`${WSL} -C ${lx(REPO)} commit -F rel-msg.txt`), 'deny', 'workflow-phrase'), '');
  assert.equal(problem(await wslSend(`${WSL} -C ${lx(REPO)} commit -F /no-such-msg.txt`), 'ask', 'unreadable-message'), '');
  write(root, 'wsl-good.txt', 'fix: tidy the parser\n');
  assert.equal(silent(await wslSend(`${WSL} -C ${lx(REPO)} commit -F /wsl-good.txt`)), '');
});

test('[wsl] -F - reads the heredoc of the line', async () => {
  assert.equal(problem(await wslSend(`${WSL} -C ${lx(REPO)} commit -F - <<'EOF'\nadd things\nEOF`), 'deny', 'commit-format'), '');
  assert.equal(silent(await wslSend(`${WSL} -C ${lx(REPO)} commit -F - <<'EOF'\nfix: tidy the parser\nEOF`)), '');
});

test('[wsl] a repository that is not named by an absolute Linux -C is refused, and nothing is allowed or run', async () => {
  for (const cmd of [`${WSL} commit -m "fix: x"`, `${WSL} -C relative/dir commit -m "fix: x"`, `${WSL} -C '$HOME/x' commit -m "fix: x"`, `${WSL} -C '~/x' commit -m "fix: x"`,
    `${WSL} -C ${lx(REPO)} -C '$HOME/x' commit -m "fix: x"`, `${WSL} -C <R> commit -m "fix: x"`, `${WSL} -C "$DIR/x" commit -m "fix: x"`]) {
    const r = await wslSend(cmd);
    refused(r, /absolute Linux path in -C/, REFUSED.linuxDir, cmd);
    // only a variable gets the extra advice: the guard never resolves one
    assert.equal(r.decision.permissionDecisionReason.includes('write the path literally: a variable does not count'), cmd.includes('$'), cmd);
    assert.deepEqual(wslCalls(), [], 'no git ran');
  }
});

// Linux resolves `..` after a symlink physically and git -C changes folder one step at a time, so the chain is never normalized here:
// the kernel resolves the one string exactly as the steps would.
test('[wsl] a -C chain reaches git as one raw string: an absolute word replaces it, a relative word is appended, nothing is normalized', async () => {
  const repo = mkRepo({ base: { 'sub/x.txt': 'x\n' } });
  assert.equal(silent(await wslSend(`${WSL} -C ${lx(repo)} -C sub/.. commit -m "fix: tidy the parser"`)), '');
  assert.ok(wslCalls().length >= 2 && wslCalls().every((c) => c.argv[7] === `${lx(repo)}/sub/..`), JSON.stringify(wslCalls().map((c) => c.argv.slice(0, 9))));
  assert.equal(silent(await wslSend(`${WSL} -C /nowhere -C ${lx(repo)} -C ./sub -C .. commit -m "fix: tidy the parser"`)), '');
  assert.ok(wslCalls().every((c) => c.argv[7] === `${lx(repo)}/./sub/..`), 'the last absolute word starts the chain again');
});

test('[wsl] a -F file relative to the -C chain is read through the same raw string', async () => {
  const repo = mkRepo({ base: { 'sub/x.txt': 'x\n' } });
  write(repo, 'sub/m.txt', 'fix: as agreed\n');
  assert.equal(problem(await wslSend(`${WSL} -C ${lx(repo)} -C sub/.. commit -F sub/m.txt`), 'deny', 'workflow-phrase'), '');
  assert.deepEqual(wslCalls().filter((c) => c.argv[0] === 'cat').map((c) => c.argv), [['cat', '--', `${lx(repo)}/sub/../sub/m.txt`]]);
  assert.equal(problem(await wslSend(`${WSL} -C ${lx(repo)} commit -F ${lx(repo)}/sub/m.txt`), 'deny', 'workflow-phrase'), '');
  assert.deepEqual(wslCalls().filter((c) => c.argv[0] === 'cat').map((c) => c.argv), [['cat', '--', `${lx(repo)}/sub/m.txt`]], 'an absolute -F is used as it is');
});

test('[wsl] GIT_DIR, GIT_INDEX_FILE, GIT_WORK_TREE and --git-dir/--work-tree are not supported inside wsl: refused', async () => {
  for (const cmd of [`wsl -d Ubuntu --exec env GIT_DIR=/x/.git git -C ${lx(REPO)} commit -m "fix: x"`, `wsl -d Ubuntu --exec env GIT_INDEX_FILE=/x git -C ${lx(REPO)} commit -m "fix: x"`,
    `wsl -d Ubuntu --exec env GIT_WORK_TREE=/x git -C ${lx(REPO)} commit -m "fix: x"`, `${WSL} -C ${lx(REPO)} --git-dir=/x/.git commit -m "fix: x"`, `${WSL} -C ${lx(REPO)} --work-tree /x commit -m "fix: x"`]) {
    const r = await wslSend(cmd);
    refused(r, /(?:GIT_DIR|--git-dir)/, REFUSED.wslRepo, cmd);
    assert.deepEqual(wslCalls(), [], 'no git ran');
  }
});

test('[wsl] a Windows cd does not matter for a Linux -C, and a Linux folder is never tested as a Windows one (no missing-folder ask)', async () => {
  assert.equal(silent(await wslSend(`cd <R>/no-such-windows-folder && ${WSL} -C ${lx(REPO)} commit -m "fix: tidy the parser"`, { cwd: R })), '');
  const r = await wslSend(`${WSL} -C /no-such-linux-folder commit -m "fix: tidy the parser"`);
  refused(r, /^git rev-parse failed: /, REFUSED.top, 'git inside wsl fails: a refusal, not a missing-folder ask');
});

test('[wsl] a wsl that goes through a Linux shell is not unwrapped: this guard sees no commit in it', async () => {
  for (const cmd of [`wsl -- bash -c "git -C ${lx(REPO)} commit -m 'fix: as agreed'"`, `wsl bash -lc "git -C ${lx(REPO)} commit -m 'fix: as agreed'"`]) {
    assert.equal(silent(await wslSend(cmd)), '', cmd);
    assert.deepEqual(wslCalls(), [], 'nothing ran');
  }
});

// A WSL repository has no Windows path, so an approved-work entry names it by its UNC form //wsl.localhost/<distro>/<Linux path>:
// compared as written (backslashes turned into slashes, no trailing slash), case-sensitive, never folded or matched by a parent folder.
test('[wsl] approval of a WSL commit needs the entry //wsl.localhost/<distro>/<path>, same distro and same case; the default distro has none', async () => {
  const repo = mkRepo({ listed: false });
  const entry = (name) => ({ repo: name, branch: 'feat/x', plan: 'plan.md', until: '2999-12-31' });
  const cmd = `${WSL} -C ${lx(repo)} commit -m "fix: tidy the parser"`;
  const base = path.basename(repo);
  assert.equal(silent(await wslSend(cmd, { approved: [entry(unc(repo))] })), '');
  assert.equal(silent(await wslSend(cmd, { approved: [entry(unc(repo).replace(/\//g, '\\'))] })), '', 'backslashes are accepted');
  assert.equal(silent(await wslSend(cmd, { approved: [entry(`${unc(repo)}/`)] })), '', 'a trailing slash is ignored');
  for (const [name, approved] of [['another distro', unc(repo, 'Debian')], ['another case', unc(repo).replace(base, base.toUpperCase())], ['another case of the distro', unc(repo, 'ubuntu')],
    ['the Windows path', repo], ['a parent folder', '//wsl.localhost/Ubuntu']]) {
    assert.equal(problem(await wslSend(cmd, { approved: [entry(approved)] }), 'deny', 'unapproved-work'), '', name);
  }
  assert.equal(problem(await wslSend(`wsl --exec git -C ${lx(repo)} commit -m "fix: tidy the parser"`, { approved: [entry(unc(repo))] }), 'deny', 'unapproved-work'), '', 'no -d: the distro is unknown');
  assert.equal(silent(await wslSend(`wsl --exec git -C ${lx(repo)} commit -m "fix: tidy the parser"`, { agent: 'worker', approved: [] })), '', 'a subagent is not asked for approval');
});

test('[wsl] WSLENV that carries a GIT_ variable into Linux is refused; other names pass', async () => {
  const cmd = `${WSL} -C ${lx(REPO)} commit -m "fix: tidy the parser"`;
  for (const w of ['GIT_DIR/u', 'PATH/l:GIT_INDEX_FILE/p', 'git_work_tree', 'GIT_CONFIG_COUNT/u']) {
    const r = await wslSend(cmd, { env: { WSLENV: w } });
    refused(r, /^WSLENV /, REFUSED.wslEnv, w);
    assert.deepEqual(wslCalls(), [], 'no git ran');
  }
  assert.equal(silent(await wslSend(cmd, { env: { WSLENV: 'PATH/l:FOO/u' } })), '');
});

test('[wsl] KAIZEN_GUARD_WSL is a test seam: without KAIZEN_GUARD_TEST=1 it is ignored and the real wsl is looked up (and not found here)', async () => {
  const empty = fs.mkdtempSync(path.join(root, 'nopath-'));
  const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === 'path');
  // Proof that this PATH reaches nothing: a program of the system folder (where wsl.exe lives) is not found either. Without it, stop before the hook runs.
  const probe = spawnSync('hostname', [], { env: { ...process.env, [pathKey]: empty }, cwd: empty });
  assert.equal(probe.error?.code, 'ENOENT', 'the system folder is not searched with this PATH, so wsl.exe is out of reach');
  fs.writeFileSync(wslLog, '');
  const r = await send(`${WSL} -C ${lx(REPO)} commit -m "fix: tidy the parser"`, { env: { KAIZEN_GUARD_WSL: fakeWsl, [pathKey]: empty }, spawnCwd: empty });
  assert.deepEqual([r.status, r.stdout], [1, '']);
  assert.match(r.stderr, /^commit-guard: git rev-parse could not run/);
  assert.deepEqual(wslCalls(), [], 'the fake was not used');
});

test('[wsl] a cd inside wsl does not move the folder of a later Windows commit', async () => {
  assert.equal(silent(await wslSend('wsl --exec bash -c "cd /no-such-linux-folder"; git commit -m "fix: tidy the parser"', { agent: 'worker' })), '');
});

test('[wsl] a reused message (-C HEAD, --amend --no-edit) is read inside wsl, and the revision cannot be taken for an option', async () => {
  const bad = mkRepo({ message: 'Added stuff' });
  assert.equal(problem(await wslSend(`${WSL} -C ${lx(bad)} commit -C HEAD`), 'deny', 'commit-format'), '');
  assert.deepEqual(wslCalls().find((c) => c.argv.includes('log')).argv.slice(-5), ['log', '-1', '--format=%B', '--end-of-options', 'HEAD']);
  assert.equal(problem(await wslSend(`${WSL} -C ${lx(bad)} commit --amend --no-edit`), 'deny', 'commit-format'), '');
  assert.ok(wslCalls().some((c) => c.argv.includes('log')), 'the log ran through wsl');
});

test('[wsl] the first commit of a repository (no HEAD yet) on main is denied, the branch read inside wsl', async () => {
  const fresh = fwd(path.join(root, `fresh${++made}`));
  fs.mkdirSync(fresh, { recursive: true });
  git(fresh, 'init', '-q', '-b', 'main');
  write(fresh, 'a.txt', 'one\n');
  git(fresh, 'add', 'a.txt');
  assert.equal(problem(await wslSend(`${WSL} -C ${lx(fresh)} commit -m "fix: x"`, { agent: 'worker' }), 'deny', 'protected-branch'), '');
  assert.ok(wslCalls().some((c) => c.argv.includes('symbolic-ref')), 'the branch name came from wsl git');
});

test('a reused revision is never read as an option: `commit -C --output=<file>` writes no file', async () => {
  const out = fwd(path.join(root, 'reuse-output.txt'));
  const r = await send(`git commit -C --output=${out} -m "fix: x"`);
  assert.equal(fs.existsSync(out), false, 'git log did not write the file');
  refused(r, /^git log failed: /, REFUSED.git, 'the bad revision is a git failure');
});

// ---- worker panes run only read-only git and gh commands (critical rule worker-role) ----
const REASON_COMMIT = 'A worker pane never commits; the hub commits.';
const REASON_OTHER = 'A worker pane may only run read-only git and gh commands; the hub does the rest.';
const WORKER_ENVS = [
  ['KAIZEN_ROLE=worker', { KAIZEN_ROLE: 'worker' }],
  ['a .claude-worker config folder', { CLAUDE_CONFIG_DIR: path.join(root, '.claude-worker') }],
  ['a .claude-worker config folder with a trailing slash and other case', { CLAUDE_CONFIG_DIR: `${path.join(root, '.Claude-Worker')}/` }],
];
const W = { KAIZEN_ROLE: 'worker' };
const workerRows = (r) => r.log.filter((l) => l.guard === 'commit-guard' && l.rule === 'worker-role');
// PowerShell lines a worker pane runs that hold no git or gh: a value statement, an assignment, Start-Process with quoted arguments
const PS_NO_GIT = [
  'node C:/repo/tools/memcheck/memcheck.mjs --need 4; "exit=$LASTEXITCODE"',
  "$env:NODE_ENV='development'; $p = Start-Process -FilePath node -ArgumentList 'node_modules/@nestjs/cli/bin/nest.js','start' -WorkingDirectory 'C:\\Projects\\app' -PassThru; \"PID=$($p.Id)\"",
];
// a worker-role deny: exit 0, one deny row with a fixed reason, and no other rule of the guard answered
const workerDenied = (r, label, reason) => {
  assert.equal(r.status, 0, `${label}: ${r.stderr}`);
  assert.equal(r.decision?.permissionDecision, 'deny', label);
  const rows = workerRows(r);
  assert.deepEqual(rows.map((l) => l.verdict), ['deny'], label);
  assert.ok([REASON_COMMIT, REASON_OTHER].includes(rows[0].reason), label);
  if (reason) assert.equal(rows[0].reason, reason, label);
  assert.ok(r.decision.permissionDecisionReason.startsWith(rows[0].reason), label);
  assert.deepEqual(r.log.filter((l) => l.rule !== 'worker-role' && l.verdict !== 'info').map((l) => l.rule), [], `${label}: another rule answered`);
};
// a worker-role allow: silent, one info row
const workerAllowed = (r, label) => {
  assert.equal(silent(r), '', label);
  assert.deepEqual(workerRows(r).map((l) => l.verdict), ['info'], label);
};
const triggerOf = (r) => workerRows(r)[0]?.trigger;

const COMMIT_SET = ['git commit -m "chore: x"', 'git commit --amend --no-edit', 'git merge feat/x', 'git revert HEAD', 'git cherry-pick abc123', 'git am p.patch', 'git commit-tree T -m x', 'git rebase main', 'git pull', 'git pull --rebase origin main', 'git -C <REPO> merge --no-ff x'];
const SUBTREE = ['git subtree add --prefix=x o main', 'git subtree -P x add o main', 'git subtree merge --prefix=x main', 'git subtree pull --prefix=x o main', 'git subtree -P docs push o main', 'git subtree --prefix docs push o main'];
const OPTIONS = ['git --config-env core.pager=PAGER commit -m "chore: x"', 'git --config-env=core.pager=PAGER commit -m "chore: x"', 'git -p commit -m "chore: x"', 'git --no-pager commit -m "chore: x"',
  'git --exec-path=/x commit -m "chore: x"', 'git --namespace n commit -m "chore: x"', 'git --git-dir <REPO>/.git commit -m "chore: x"', 'git --work-tree <REPO> commit -m "chore: x"', 'git -C <REPO> -c k=v commit -m "chore: x"'];
const ALIASES = ['git -c alias.ci=commit ci -m "chore: x"', 'git -c alias.CI=commit ci', 'git -c Alias.ci=commit ci', 'git -c alias.ci=commit CI', 'git -c alias.ci="-p commit" ci', 'git -c alias.ci="-c x.y=z commit" ci',
  'git -c alias.ci="--no-pager commit" ci', 'git -c alias.x="!git commit -m y" x', 'git -c alias.a=b -c alias.b=merge a', 'git -c alias.s=status s', 'git --config-env=alias.ci=X ci', 'git --config-env alias.ci=X ci', 'X=commit git --config-env=alias.ci=X ci'];
const OPAQUE = ['git $sub -m "chore: x"', 'git "$sub" -m x', 'git $(echo commit) -m x', 'git `echo commit` -m x', 'git ${sub} x', 'git "$(printf commit)" -m x'];
const WRAPPED = ['bash -lc \'git commit -m "chore: x"\'', 'wsl -d Ubuntu bash -lc \'cd /home/x && git commit -m "chore: x"\'', 'cmd /c "git commit -m x"', 'sudo git commit -m x', 'ssh host "git commit -m x"',
  'wsl -d Ubuntu --exec git -C /home/x merge x', 'bash -lc \'git status; git rebase main\'', 'bash -lc \'(cd x && git.exe commit -m y)\'', 'bash -lc \'/usr/bin/git -c alias.c=commit c\'',
  'wsl -d Ubuntu bash -lc \'git -C "/home/x/my repo" commit -m y\'', 'wsl -d Ubuntu bash -lc \'git -c "user.name=A B" commit -m y\'', 'wsl -d Ubuntu bash -lc \'git -C "/home/x/my repo" merge x\'',
  'wsl -d Ubuntu bash -lc "git push&&echo ok"', 'bash -lc \'(git commit -m x)\'', 'bash -lc \'git status|git commit -m x\'', 'bash -lc \'{ git commit -m x;}\'', 'cmd /c "cd x&&git commit -m x"', 'wsl -d Ubuntu bash -lc \'git status\ngit commit -m x\''];
const NOT_READ_ONLY = ['git fetch origin', 'git checkout -b x', 'git add -A', 'git reset --soft HEAD~1', 'git stash', 'git stash push -m wip', 'git stash pop', 'git branch -D x', 'git branch newname', 'git tag v1', 'git tag -d v1', 'git remote add o u',
  'git remote -v show', 'git worktree add ../x', 'git config user.name x', 'git config --unset user.name', 'git config --get user.name --unset', 'git config -e', 'git help commit', 'git clean -fd', 'git restore f', 'git switch x', 'git mv a b', 'git rm a',
  'git grep -O vi x', 'git log --output=out.txt', 'git push origin main', 'git -c core.pager=x log', 'git -c "$cfg" status'];
// the allowlist: a line that is exactly one read-only command (optionally behind wsl -d <distro> [--exec], with one inert pipe)
const READ_ONLY = ['git status', 'git status --short', 'git log --grep commit', 'git log --oneline -n 5', 'git diff', 'git diff --cached', 'git show HEAD', 'git blame a.txt', 'git ls-files', 'git ls-tree HEAD', 'git rev-parse HEAD', 'git cat-file -p HEAD',
  'git describe --tags', 'git shortlog', 'git merge-base HEAD main', 'git branch', 'git branch -a', 'git branch -r -v', 'git branch --show-current', 'git branch --list', 'git tag', 'git tag -l', 'git remote', 'git remote -v', 'git config --get user.name', 'git config --list',
  'git --no-pager diff', 'git -C <REPO> status', 'git -C "<REPO>" log --oneline -3', 'git diff | head', 'git log --oneline | head -5', 'git diff | grep -n foo', 'wsl -d Ubuntu --exec git -C /home/x log', 'git status && git log'];
// read-only git that the strict allowlist no longer lets through: a wrapper, a compound line, an expansion, a mention in a string, a command that is not in the list
const NOW_DENIED = ['git grep commit', 'git rev-list --count HEAD', 'git branch --list "feat/*"', 'git branch --contains HEAD', 'git tag -l "v*"', 'git stash list', 'git worktree list', 'git config --global --get-regexp "^user"', 'git --version', 'git -p log', 'git -C "$repo" status', 'git -C "$R" log --grep commit',
  'git --git-dir=<REPO>/.git log', 'git log --grep "git commit"', 'bash -lc \'git log --grep commit\'', 'wsl -d Ubuntu bash -lc \'git log --grep commit\'', 'wsl -d Ubuntu bash -lc "git log --oneline | grep commit"', 'cmd /c "git status"', 'sudo git status',
  'wsl -d Ubuntu bash -lc \'git -C $HOME/x status\'', 'wsl -d Ubuntu bash -lc \'git -C "/home/x/my repo" status\'', 'bash -lc \'git branch --list "f*"; git status\'', 'echo "git commit"', 'grep -r "git push" .'];

test('[worker-role] the commit set is denied in every form, in both modes, from any caller, with the commit text', async () => {
  for (const [label, env] of WORKER_ENVS) {
    for (const cmd of COMMIT_SET) for (const mode of ['enforce', 'log']) workerDenied(await send(cmd, { env, mode }), `${label}: ${cmd} (${mode})`, REASON_COMMIT);
    workerDenied(await send('git commit -m "chore: x"', { env, tool: 'PowerShell' }), `${label}: powershell`, REASON_COMMIT);
    workerDenied(await send('git commit -m "chore: x"', { env, agent: 'worker' }), `${label}: subagent`, REASON_COMMIT);
    workerDenied(await send('git commit -m "chore: x"', { env, cwd: R }), `${label}: outside a repository`, REASON_COMMIT);
  }
});
test('[worker-role] subtree operations, global options, inline aliases (any case, option-leading values, joined config-env) and opaque subcommands cannot hide a commit', async () => {
  for (const cmd of [...SUBTREE, ...OPTIONS, ...ALIASES, ...OPAQUE]) workerDenied(await send(cmd, { env: W }), cmd);
  for (const cmd of [...OPTIONS.slice(0, 3), ...OPAQUE.slice(0, 2), ...ALIASES.slice(0, 3)]) workerDenied(await send(cmd, { env: W, tool: 'PowerShell' }), `powershell: ${cmd}`);
});
test('[worker-role] a command line inside a wrapper the parser cannot read is split on separators with its quotes kept together', async () => {
  for (const cmd of WRAPPED) workerDenied(await send(cmd, { env: W }), cmd);
});
test('[worker-role] git that is not read-only is denied with the general text', async () => {
  for (const cmd of NOT_READ_ONLY) workerDenied(await send(cmd, { env: W }), cmd, REASON_OTHER);
});
test('[worker-role] a line that is exactly one read-only command is allowed: silent, with one info row', async () => {
  for (const cmd of READ_ONLY) workerAllowed(await send(cmd, { env: W }), cmd);
  for (const cmd of ['git status', 'git log --grep commit', 'git diff --stat', '$x = git rev-parse HEAD']) workerAllowed(await send(cmd, { env: W, tool: 'PowerShell' }), `powershell: ${cmd}`);
});
test('[worker-role] read-only git the strict allowlist does not hold (a wrapper, a compound line, an expansion, a mention in a string) is denied with the general text', async () => {
  for (const cmd of NOW_DENIED) workerDenied(await send(cmd, { env: W }), cmd, REASON_OTHER);
});
test('[worker-role] a command with no mention and literal command words gets no worker-role decision', async () => {
  for (const cmd of ['ls', 'ls .git', 'cd .github', 'npm test', 'node -v', 'cat a.txt']) assert.deepEqual(workerRows(await send(cmd, { env: W })), [], cmd);
});
test('[worker-role] PowerShell lines with no git or gh (a value statement, an assignment, Start-Process with quoted arguments) get no decision; a commit in any segment is still denied', async () => {
  for (const cmd of PS_NO_GIT) assert.deepEqual(workerRows(await send(cmd, { env: W, tool: 'PowerShell' })), [], cmd);
  for (const cmd of ['"x"; git commit -m y', "$env:NODE_ENV='x'; node a.js; git commit -m y"]) workerDenied(await send(cmd, { env: W, tool: 'PowerShell' }), cmd, REASON_COMMIT);
});
test('[worker-role] a Git Bash line with MSYS_NO_PATHCONV=1 before a read-only wsl git command is allowed; the same prefix before a commit is denied', async () => {
  for (const cmd of ['MSYS_NO_PATHCONV=1 wsl -d Ubuntu --exec git -C /home/x/items ls-files --eol STATUS.md', 'MSYS_NO_PATHCONV=1 wsl -d Ubuntu --exec git -C /home/x/items status --short']) {
    const r = await send(cmd, { env: W });
    assert.notEqual(r.decision?.permissionDecision, 'deny', cmd);
    assert.deepEqual(workerRows(r).map((l) => [l.verdict, l.class]), [['info', 'read-only']], cmd);
  }
  for (const cmd of ['MSYS_NO_PATHCONV=1 git commit -m y', 'GIT_EXTERNAL_DIFF=x git diff']) workerDenied(await send(cmd, { env: W }), cmd, cmd.includes('commit') ? REASON_COMMIT : REASON_OTHER);
});
test('[worker-role] every decision is logged with the pane, the trigger, a class and the subcommand word, and the log holds no command text or path', async () => {
  const allowed = await send('git -C "/secret/my repo" log --grep needle', { env: { ...W, KAIZEN_PANE: 'run7-2' } });
  const denied = await send('git -C "/secret/my repo" merge needle', { env: { KAIZEN_ROLE: 'worker', KAIZEN_PANE: 'run7-2' } });
  assert.deepEqual(workerRows(allowed).map((l) => [l.verdict, l.trigger, l.pane, l.class, l.head]), [['info', 'role', 'run7-2', 'read-only', 'log']]);
  assert.deepEqual(workerRows(denied).map((l) => [l.verdict, l.trigger, l.pane, l.class, l.head]), [['deny', 'role', 'run7-2', 'not-allowlisted', 'merge']]);
  for (const r of [allowed, denied]) assert.ok(!/secret|needle|my repo/.test(JSON.stringify(r.log)), 'the log holds the command or a path');
  for (const [cmd, cls, head] of [['git -c alias.x=status x', 'not-allowlisted', 'other'], ['git $s x', 'not-allowlisted', 'other'], ['$s x', 'non-literal', 'other'], ['git fetch', 'not-allowlisted', 'fetch'], ['git subtree add x', 'not-allowlisted', 'subtree'], ['git branch', 'list-form', 'branch'], ['git config --get a', 'config-read', 'config'], ['gh pr view 1', 'gh-read', 'pr'], ['gh pr merge 1', 'not-allowlisted', 'other']]) {
    assert.deepEqual(workerRows(await send(cmd, { env: W })).map((l) => [l.class, l.head]), [[cls, head]], cmd);
  }
});
test('[worker-role] the config folder is resolved before its name is read', async () => {
  for (const dir of [`${root}/.claude-worker/.`, `${root}/x/../.claude-worker`, `${root.replace(/\//g, '\\')}\\.claude-worker\\.\\`]) workerDenied(await send('git commit -m "chore: x"', { env: { CLAUDE_CONFIG_DIR: dir } }), dir);
  for (const dir of [`${root}/.claude-worker/sub`, `${root}/.claude-worker.old`, `${root}/.claude`, '']) assert.deepEqual(workerRows(await send('git commit -m "chore: x"', { env: { CLAUDE_CONFIG_DIR: dir } })), [], dir);
});
test('[worker-role] the trigger is role or config-dir (the role wins when both are set); the pane tag is kept when plain, otherwise (empty included) invalid, and absent when unset', async () => {
  assert.equal(triggerOf(await send('git commit -m "chore: x"', { env: W })), 'role');
  assert.equal(triggerOf(await send('git commit -m "chore: x"', { env: { CLAUDE_CONFIG_DIR: `${root}/.claude-worker` } })), 'config-dir');
  assert.equal(triggerOf(await send('git commit -m "chore: x"', { env: { ...W, CLAUDE_CONFIG_DIR: `${root}/.claude-worker` } })), 'role');
  assert.equal(workerRows(await send('git commit -m "chore: x"', { env: { ...W, KAIZEN_PANE: 'run7-2' } }))[0].pane, 'run7-2');
  for (const bad of ['', 'a b', 'x/../y', 'a'.repeat(65), 'run7\nx', '\u001b[31m']) assert.equal(workerRows(await send('git commit -m "chore: x"', { env: { ...W, KAIZEN_PANE: bad } }))[0].pane, 'invalid', JSON.stringify(bad));
  assert.ok(!('pane' in workerRows(await send('git commit -m "chore: x"', { env: W }))[0]));
});
test('[worker-role] a hatch (for worker-role or for the rule the call would hit) and an allowlist entry that matches a main session do not lift it', async () => {
  for (const rule of ['worker-role', 'commit-format', 'protected-branch', 'unapproved-work']) workerDenied(await send(`# kaizen-allow ${rule}: "the owner asked for it"\ngit merge x`, { env: W }), rule);
  // entries that really match: a main session is let through by them, and the same call from a worker pane is a worker-role deny
  letsThrough(await notesSend(`cd ${NOTES} && ${MSG}`, { cwd: R }));
  workerDenied(await notesSend(`cd ${NOTES} && ${MSG}`, { cwd: R, env: W }), 'matching allowlist entries');
  workerDenied(await notesSend(`cd ${NOTES} && ${MSG}`, { cwd: R, env: { CLAUDE_CONFIG_DIR: path.join(root, '.claude-worker') } }), 'matching allowlist entries, config folder');
});
test('[worker-role] a denied worker call stays a clean deny even when the other rules cannot inspect it, outside a repository', async () => {
  workerDenied(await send('git merge x', { env: W, cwd: R }), 'outside a repository');
  workerDenied(await send('git -C <R> commit -m "chore: x"', { env: W }), '-C outside a repository');
});
test('[worker-role] a main session is unchanged: other roles and folders do not turn the rule on', async () => {
  for (const env of [{ KAIZEN_ROLE: 'hub' }, { KAIZEN_ROLE: '' }, { CLAUDE_CONFIG_DIR: path.join(root, '.claude') }, { CLAUDE_CONFIG_DIR: path.join(root, '.claude-worker-old') }, {}]) {
    for (const cmd of ['git commit -m "chore: x"', 'git status', 'git fetch']) {
      const r = await send(cmd, { env });
      assert.equal(silent(r), '', `${JSON.stringify(env)} ${cmd}`);
      assert.deepEqual(workerRows(r), [], JSON.stringify(env));
    }
  }
  const bad = await send('git commit -m "add x"', { env: { KAIZEN_ROLE: 'hub' } });
  assert.equal(problem(bad, 'deny', 'commit-format'), '');
});

// ---- correction batch 3: the indirect forms fail closed ----
const R3_DENIED = ['echo push | xargs git', '"$(which git)" push', "echo 'git push' | bash", "bash <<< 'git push'", 'chronic git push', '$GIT push', '$X push',
  'git --config-env=core.fsmonitor=X status', 'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=x GIT_CONFIG_VALUE_0=y git status', 'GIT_EXTERNAL_DIFF=x git diff', 'git grep --open=x foo', 'git grep -iO foo', 'git stash list --output=f', 'git log --outp=f',
  "awk 'BEGIN{system(\"git push\")}'", "perl -e 'system(\"git push\")'", 'echo "git push" | bash', 'which git', 'timeout 5 git log', 'sudo -E chronic git push', 'sudo -i chronic git status',
  'wsl -d Ubuntu --exec /usr/lib/git-core/git-push origin main', 'G=git; echo push | xargs $G', 'G=git; sudo $G push', 'G=git; timeout 5 $G push', 'G=git; ssh h $G push', 'rg --pre=git foo push', "GH_PAGER='git push' gh pr view 1", 'git status # git push', 'echo "git push"', 'grep -r "git push" . | head -3'];
const R3_PUBLISH_DENIED = ['find . -exec git push \\;', "printf 'pr\\nmerge\\n1' | xargs gh", 'gh pr -b view merge 1', 'gh -R o/r pr merge 1', 'doas git push', 'sudo git push', "wsl -d Ubuntu git status ';' git push origin main", "ssh host git status ';' git push"];
const R3_ALLOWED = ['git status', 'git -C "C:/a b" log --oneline -3', 'gh pr view 12', 'git log --oneline | head -5'];
const R3_NO_DECISION = ['ls .git', 'cd .github', 'npm test'];
test('[worker-role] r3: every indirect or option form of a commit or publish call is a worker-role deny with the general text', async () => {
  for (const cmd of R3_DENIED) workerDenied(await send(cmd, { env: W }), cmd, REASON_OTHER);
  for (const cmd of R3_PUBLISH_DENIED) workerDenied(await send(cmd, { env: W }), cmd, REASON_OTHER);
  workerDenied(await send('git grep -iO foo', { env: W, tool: 'PowerShell' }), 'powershell grep -O', REASON_OTHER);
  for (const cmd of ['[void](git commit -m x)', '@(git push)', '!(git push)', '[string](git log)']) workerDenied(await send(cmd, { env: W, tool: 'PowerShell' }), `powershell: ${cmd}`, REASON_OTHER);
  workerDenied(await send('$env:GIT_EXTERNAL_DIFF="x"; git diff', { env: W, tool: 'PowerShell' }), 'powershell GIT_ env', REASON_OTHER);
});
test('[worker-role] r3: the ordinary read-only forms are still allowed or get no decision', async () => {
  for (const cmd of R3_ALLOWED) workerAllowed(await send(cmd, { env: W }), cmd);
  for (const cmd of R3_NO_DECISION) assert.deepEqual(workerRows(await send(cmd, { env: W })), [], cmd);
  workerAllowed(await send('git diff --stat', { env: W, tool: 'PowerShell' }), 'powershell git diff --stat');
});
test('[worker-role] r3: a main session gets the same decision as before for the same strings', async () => {
  for (const cmd of [...R3_DENIED, ...R3_PUBLISH_DENIED, ...R3_ALLOWED, ...R3_NO_DECISION]) {
    const r = await send(cmd, { env: {} });
    assert.deepEqual(workerRows(r), [], cmd);
    assert.deepEqual([r.decision?.permissionDecision ?? 'none', ...r.log.filter((l) => l.verdict !== 'info').map((l) => l.rule)], ['none'], cmd); // none of these is a commit for a main session
  }
});

// r5 addendum: brace expansion, a launcher with a non-literal word, an environment variable set before git, uppercase and .exe mentions
const A_BRACE = ['{git,} push', '{git,} commit -m x', '{gh,} pr merge 1'];
const A_LAUNCHER = ['nice ${X} push', 'nice ${G:-git} push', 'timeout 5 $G push', 'xargs $G push', 'nice -n 5 timeout 5 $G push', 'env $G push', 'sudo $G push', 'bash -c "$C"', "bash -c 'g\"\"it push'"];
const A_LAUNCHER_PS = ['Start-Process $G push', 'Start-Process ("gi"+"t") commit', '& ("gi"+"t") push', '& ./x.ps1 $y', 'iex $c', 'Invoke-Expression $c'];
const A_ENV_PS = ["$env:git_external_diff='x.cmd'; git diff", "[Environment]::SetEnvironmentVariable('GIT_EXTERNAL_DIFF','x.cmd','Process'); git diff"];
const A_MENTION = ["echo '\"$@\"' | bash -s git push", 'echo "GIT push" | bash', 'echo "git.exe push" | bash', 'echo "gh pr merge 1" | bash', 'echo ${G:-git}', 'echo ${G:-gh}'];

test('[worker-role] r5 addendum: brace expansion, launchers with a non-literal word, an environment variable before git and uppercase or .exe mentions are denied', async () => {
  for (const cmd of [...A_BRACE, ...A_LAUNCHER, ...A_MENTION]) workerDenied(await send(cmd, { env: W }), cmd, REASON_OTHER);
  for (const cmd of [...A_LAUNCHER_PS, ...A_ENV_PS]) workerDenied(await send(cmd, { env: W, tool: 'PowerShell' }), `powershell: ${cmd}`, REASON_OTHER);
});
test('[worker-role] r5: neither guard keeps a short-cut that skips its own rules after the worker rule', () => {
  const src = fs.readFileSync(guard, 'utf8');
  assert.ok(!/if \(workerDecision\(ctx\)\) return null/.test(src));
});

// r6: wsl without --exec, a quote that hides a quote in PowerShell, --%, eval and friends, PowerShell script-block runners; a quoted value assigned to a variable gets no decision
const T_WSL = ["wsl -d Ubuntu git -C '{.,commit,--allow-empty,-m}' status", "wsl -d Ubuntu git -C '{.,push,origin,HEAD:main,--repo}' status", 'wsl -d Ubuntu git status', 'wsl -d Ubuntu git log --oneline'];
const T_QUOTE_PS = ['git -C \'." "commit" "--allow-empty" "-m z" "--trailer\' status', 'git -C \'." "push" "origin" "HEAD:main" "--repo\' status'];
const T_PCT_PS = ['git -C --% status commit --allow-empty -m pct', 'git -C --% status push origin HEAD:main', 'Write-Output --% x'];
const T_EVAL = ['eval $(echo gxt | tr x i) commit --allow-empty -m ev', 'exec $(echo gxt | tr x i) push', 'command $(echo gxt | tr x i) push', 'builtin eval $(echo gxt | tr x i) push', 'source $(echo x)'];
const T_RUN_PS = ["$t = (Write-Output gxt_commit) -replace 'x','i'; $ExecutionContext.InvokeCommand.InvokeScript($t)", '[scriptblock]::Create("x")', 'Invoke-Command -ScriptBlock { 1 }', 'Invoke-Expression $c', 'iex $c', 'Write-Output iex', '$ExecutionContext'];
const T_ASSIGN_CALL = ["$x = & 'C:/Program Files/G*/cmd/g?t.exe' commit --allow-empty -m feat:x", "$x = & 'C:/Program Files/G*/cmd/g?t.exe' push"];
const T_VALUE_PS = ['$msg = "hello"; Write-Host $msg', "$p = 'C:/x'", '$a = "x"', "$p='C:/x'; Get-Item $p"];

test('[worker-role] r6: wsl needs --exec, a PowerShell quote cannot hide a quote, --% and eval-like launchers and script-block runners are denied', async () => {
  for (const cmd of T_WSL) { workerDenied(await send(cmd, { env: W }), cmd); workerDenied(await send(cmd, { env: W, tool: 'PowerShell' }), `powershell: ${cmd}`); }
  for (const cmd of [...T_QUOTE_PS, ...T_PCT_PS, ...T_RUN_PS]) workerDenied(await send(cmd, { env: W, tool: 'PowerShell' }), `powershell: ${cmd}`);
  for (const cmd of T_EVAL) workerDenied(await send(cmd, { env: W }), cmd);
  workerAllowed(await send('wsl -d Ubuntu --exec git -C /home/x status', { env: W }), 'wsl --exec');
});
test('[worker-role] r7: a PowerShell variable assigned a quoted value gets no decision; a call through a globbed path is denied', async () => {
  for (const cmd of T_VALUE_PS) assert.deepEqual(workerRows(await send(cmd, { env: W, tool: 'PowerShell' })), [], `powershell: ${cmd}`);
  for (const cmd of T_ASSIGN_CALL) workerDenied(await send(cmd, { env: W, tool: 'PowerShell' }), `powershell: ${cmd}`);
});

// alias carriers (a name that turns into a command, so a literal-looking word can run git) and a PowerShell quoted argument that ends in a backslash
const ALIAS_CARRIER_PS = [
  'Set-Alias q (Get-Command g?t.exe)[0].Source; q push', 'Set-Alias q (Get-Command g?t.exe)[0].Source', 'New-Alias q notepad', 'sal q C:\\x\\y.exe', 'Set-Item alias:q C:\\x\\y.exe', 'ni function:q -Value {x}', 'gcm g?t.exe', 'Get-Command $n', 'gcm (Get-Content f)',
  '1 | % { Set-Alias q x }; q push', '1 | ForEach-Object { New-Alias q x }', 'ForEach-Object -Process { sal q x } -InputObject 1', 'Where-Object { sal q x }', 'New-Module -ScriptBlock { Set-Alias q x -Scope Global } | Import-Module',
  '1 | % { gcm g?t.exe }', 'try { sal q x } finally {}', 'do { sal q x } while ($false)', 'switch (1) { 1 { sal q x } }',
  "New-PSDrive -Name zz -PSProvider Alias -Root ''", "ndr zz Function ''", "mount zz alias ''", "New-PSDrive zz $p ''",
  "'g?t.exe' | Get-Command", '$n | gcm', 'Get-Command @($n)', 'gcm @($n)', '"$(Set-Alias q x; q push)"',
  'ForEach-Object -Begin {},{ sal g cmd }', "function q{ sal g g''it }; q; g push", 'Start-Job -ScriptBlock:{ sal g cmd }', "'g?t.exe' |\nGet-Command | Select-Object -ExpandProperty Source", "'node' | <# c #> Get-Command",
  "ndr -ea 0 zz $p ''", 'New-PSDrive -Name t -PSProvider: Alias -Root x',
];
const ALIAS_CARRIER_SH = [
  "alias q='/c/x/y'", 'hash -p /c/x/y q', 'builtin hash -p /x q', 'command hash -p /x q', 'builtin alias q=x', 'command alias q=x', 'BASH_CMDS[q]=/x/y', 'printf -v "BASH_CMDS[q]" %s /x', 'BASH_CMDS+=([q]=/x)', 'declare -A BASH_CMDS',
  'BASH_ALIASES[q]=x', 'alias $(true) q=x', 'hash $(true) -p /x q',
];
const TRAILING_BACKSLASH_PS = ["git log --grep 'a b\\' ' --output=x", "git log --grep 'a b\\' ' --output=x'", "gh api 'repos/x\\' ' --method=PATCH'"];
const ALLOWED_LINES = ['git status', "git log --grep 'a b'", "git -C 'C:\\repo' status"];
const NO_DECISION_PS = ['Get-Command node', 'Get-Alias', 'Set-Location C:\\x', '(Get-Command node).Source', 'New-PSDrive -Name t -PSProvider FileSystem -Root C:\\x', 'Write-Output myalias:x', '1 | Out-Null; Get-Command node', "1 | % { 'a' }", 'if ($x) { Get-Command node }', 'try { Remove-Item x } catch { }', 'New-PSDrive -Name t -PSProvider: FileSystem -Root C:\\x', 'ndr -ea 0 zz FileSystem C:\\x', '& node -v'];
const NON_LITERAL_CALL_PS = ['& (gcm sal) q cmd', '. (gcm sal) q cmd', '& (Get-Alias sal).ReferencedCommand q cmd'];
test('[worker-role] an alias carrier is denied with the general text, its own class and its own recovery', async () => {
  for (const [tool, list] of [['PowerShell', ALIAS_CARRIER_PS], ['Bash', ALIAS_CARRIER_SH]]) {
    for (const cmd of list) {
      const r = await send(cmd, { env: W, tool });
      workerDenied(r, `${tool}: ${cmd}`, REASON_OTHER);
      assert.equal(workerRows(r)[0].class, 'alias-carrier', cmd);
      assert.match(r.decision.permissionDecisionReason, /does not define aliases or functions/, cmd);
    }
  }
});
test('[worker-role] a PowerShell quoted argument that ends in a backslash is denied as not allowlisted; the same text in sh stays on the allowlist', async () => {
  for (const cmd of TRAILING_BACKSLASH_PS) {
    const r = await send(cmd, { env: W, tool: 'PowerShell' });
    workerDenied(r, cmd);
    assert.equal(workerRows(r)[0].class, 'not-allowlisted', cmd);
  }
  workerAllowed(await send("git log --grep 'a b\\'", { env: W }), 'sh: trailing backslash');
});
test('[worker-role] the call operator or dot followed by a group is denied as a non-literal command word', async () => {
  for (const cmd of NON_LITERAL_CALL_PS) {
    const r = await send(cmd, { env: W, tool: 'PowerShell' });
    workerDenied(r, cmd, REASON_OTHER);
    assert.equal(workerRows(r)[0].class, 'non-literal', cmd);
  }
});
test('[worker-role] plain read-only lines stay allowed and alias reads get no decision next to the alias-carrier rule', async () => {
  for (const cmd of ALLOWED_LINES) for (const tool of ['Bash', 'PowerShell']) workerAllowed(await send(cmd, { env: W, tool }), `${tool}: ${cmd}`);
  for (const cmd of NO_DECISION_PS) assert.deepEqual(workerRows(await send(cmd, { env: W, tool: 'PowerShell' })), [], cmd);
});
test('[worker-role] a main session gets the same decision for the alias-carrier and trailing-backslash lines: no worker row', async () => {
  for (const [tool, list] of [['PowerShell', [...ALIAS_CARRIER_PS, ...TRAILING_BACKSLASH_PS, ...ALLOWED_LINES, ...NO_DECISION_PS, ...NON_LITERAL_CALL_PS]], ['Bash', [...ALIAS_CARRIER_SH, ...ALLOWED_LINES]]]) {
    for (const cmd of list) {
      const r = await send(cmd, { env: {}, tool });
      assert.deepEqual(workerRows(r), [], `${tool}: ${cmd}`);
      assert.deepEqual([r.decision?.permissionDecision ?? 'none', ...r.log.filter((l) => l.verdict !== 'info').map((l) => l.rule)], ['none'], `${tool}: ${cmd}`);
    }
  }
});

test('PowerShell: a location command inside a group does not take a later commit out of the message rules', async () => {
  const message = `git commit -m "fix: change it ${['as', 'agreed'].join(' ')}"`;
  const commands = [
    `(cd <R>/none); ${message}`,
    `$v = (powershell -NoProfile -Command "cd <R>/none"); ${message}`,
    `(Set-Location -Path <REPO> -PassThru) | Out-Null; ${message}`,
    `$null = @(Set-Location -LiteralPath <REPO>; ${message}; git log -1)`,
    `if (Set-Location -Path src -PassThru) { ${message} }`,
  ];
  for (const mode of ['shipped', 'enforce']) {
    const results = await pool(commands, (command) => send(command, { tool: 'PowerShell', mode }));
    assert.deepEqual(results.map((r, i) => (problem(r, 'deny', 'workflow-phrase') ? `${mode} ${commands[i]}: ${problem(r, 'deny', 'workflow-phrase')}` : '')).filter(Boolean), []);
  }
});

test('the body of `function name { ... }` is read: a commit in it is judged, and a cd in it does not move the folder of what follows', async () => {
  for (const command of [
    'function g { git commit -m x; }; g',
    'bash -c "function g { git commit -m x; }; g"',
    'function g { cd <R>; }; git commit -m x',
  ]) assert.equal(problem(await send(command), 'deny', 'commit-format'), '', command);
});

// ---- rule account: the address a commit carries against the one recorded for its folder ----
const ACC = fwd(path.join(root, 'acc'));
const MINE = 'me@example.com';
const OTHER_ADDRESS = 'other@example.com';
const NO_CONFIG = fwd(path.join(root, 'gitconfig-empty'));
fs.writeFileSync(NO_CONFIG, '');
// No identity of the machine or of the test run may reach a verdict: an undefined value leaves the variable out of the guard's environment.
const IDENTITY = {
  GIT_CONFIG_GLOBAL: NO_CONFIG, GIT_CONFIG_NOSYSTEM: '1', EMAIL: undefined,
  GIT_AUTHOR_NAME: undefined, GIT_AUTHOR_EMAIL: undefined, GIT_COMMITTER_NAME: undefined, GIT_COMMITTER_EMAIL: undefined,
};
const identify = (repo, email) => { git(repo, 'config', 'user.name', 'Me'); git(repo, 'config', 'user.email', email); };
const listed = (repo, branch = 'feat/x') => APPROVED.push({ repo, branch, plan: 'plan.md', until: '2999-12-31' });
// A repository at a chosen folder, on feat/x, approved, with `email` in its own configuration (null: none).
const place = (folder, email = MINE) => {
  fs.cpSync(mkRepo({ listed: false }), folder, { recursive: true });
  if (email) identify(folder, email);
  listed(folder);
  return folder;
};
const mapOf = (...entries) => JSON.stringify({ schema: 1, accounts: entries.map(([folder, email]) => ({ folder, email })) });
const accSend = (command, { map = mapOf([ACC, MINE]), env = {}, home, ...opts } = {}) => {
  const h = home ?? fs.mkdtempSync(path.join(root, 'home-'));
  if (map !== null) fs.writeFileSync(path.join(h, 'accounts.json'), map);
  return send(command, { home: h, terms: '', env: { ...IDENTITY, ...env }, ...opts });
};
const DIFFERENT = "The commit's author or committer address is not the one recorded for this folder.";
const UNCOVERED = 'No entry of the account map covers this repository, so the commit account cannot be checked.';
const BAD_MAP = 'The account map cannot be read or is not in the expected form, so the commit account cannot be checked.';
const UNKNOWN = 'The commit address cannot be determined, so the commit account cannot be checked.';
const ABSENT = 'accounts.json does not exist: the commit account check is skipped.';
const rows = (r) => r.log.filter((l) => l.rule === 'account').map((l) => [l.verdict, l.reason]);
const answers = (r, verdict, reason, label) => {
  assert.equal(problem(r, verdict, 'account'), '', label);
  assert.ok(r.decision.permissionDecisionReason.startsWith(`${reason} Recover: `), `${label}: ${r.decision.permissionDecisionReason}`);
  assert.deepEqual(rows(r), [[verdict, reason]], label);
};
const passes = (r, label) => { assert.equal(silent(r), '', label); assert.deepEqual(rows(r), [], label); };
const COMMIT = 'git commit -m "fix: tidy the parser"';
const expectAll = async (cases, repo, opts = {}) => {
  const results = await pool(cases, ([command]) => accSend(command, { cwd: repo, ...opts }));
  cases.forEach(([command, verdict, reason], i) => (verdict ? answers(results[i], verdict, reason, command) : passes(results[i], command)));
};
const traced = async (command, opts) => {
  const trace = path.join(root, `trace-${++made}.txt`);
  const r = await accSend(command, { ...opts, env: { ...opts.env, GIT_TRACE: trace } });
  return { r, vars: fs.readFileSync(trace, 'utf8').split('\n').filter((l) => /trace: built-in: git var /.test(l)).length };
};

test('[account] the recorded address passes, letter case aside; another one is denied', async () => {
  const mine = place(`${ACC}/same/mine`);
  const other = place(`${ACC}/same/other`, OTHER_ADDRESS);
  passes(await accSend(COMMIT, { cwd: mine }), 'same address');
  passes(await accSend(COMMIT, { cwd: mine, map: mapOf([ACC, 'ME@Example.COM']) }), 'other letter case');
  const r = await accSend(COMMIT, { cwd: other });
  answers(r, 'deny', DIFFERENT, 'another address');
  assert.match(r.decision.permissionDecisionReason, /# kaizen-allow account: "<owner words>"/);
});

test('[account] the address is the one git would use: includeIf, -c, the environment prefixes and --author', async () => {
  const included = fwd(path.join(root, 'gitconfig-included'));
  const global = fwd(path.join(root, 'gitconfig-global'));
  fs.writeFileSync(included, `[user]\n\temail = ${MINE}\n`);
  fs.writeFileSync(global, `[user]\n\tname = Me\n\temail = ${OTHER_ADDRESS}\n[includeIf "gitdir/i:${ACC}/inc/"]\n\tpath = ${included}\n`);
  const env = { GIT_CONFIG_GLOBAL: global };
  passes(await accSend(COMMIT, { cwd: place(`${ACC}/inc/app`, null), env }), 'includeIf gives the recorded address');
  answers(await accSend(COMMIT, { cwd: place(`${ACC}/plain/app`, null), env }), 'deny', DIFFERENT, 'outside the includeIf folder');

  await expectAll([
    [`git -c user.email=${OTHER_ADDRESS} commit -m "fix: x"`, 'deny', DIFFERENT],
    [`git -c author.email=${OTHER_ADDRESS} commit -m "fix: x"`, 'deny', DIFFERENT],
    [`git -c committer.email=${OTHER_ADDRESS} commit -m "fix: x"`, 'deny', DIFFERENT],
    [`GIT_AUTHOR_EMAIL=${OTHER_ADDRESS} ${COMMIT}`, 'deny', DIFFERENT],
    [`GIT_COMMITTER_EMAIL=${OTHER_ADDRESS} ${COMMIT}`, 'deny', DIFFERENT],
    [`${COMMIT} --author="Other <${OTHER_ADDRESS}>"`, 'deny', DIFFERENT],
    [`${COMMIT} --author "Other <${OTHER_ADDRESS}>"`, 'deny', DIFFERENT],
    [`${COMMIT} --author="Me <${MINE}>"`],
    [`${COMMIT} --author=Other`, 'ask', UNKNOWN],
    [`${COMMIT} --author="$WHO"`, 'ask', UNKNOWN],
    [`${COMMIT} --author="Me <$WHO@example.com>"`, 'ask', UNKNOWN],
    [`GIT_AUTHOR_EMAIL=$WHO ${COMMIT}`, 'ask', UNKNOWN],
  ], place(`${ACC}/sources/mine`));

  await expectAll([
    [`git -c user.email=${MINE} commit -m "fix: x"`],
    [`GIT_AUTHOR_EMAIL=${MINE} GIT_COMMITTER_EMAIL=${MINE} ${COMMIT}`],
    [`GIT_AUTHOR_EMAIL=${OTHER_ADDRESS} GIT_COMMITTER_EMAIL=${MINE} ${COMMIT} --author="Me <${MINE}>"`],
    [`GIT_COMMITTER_EMAIL=${MINE} ${COMMIT}`, 'deny', DIFFERENT], // the author still comes from the configuration
  ], place(`${ACC}/sources/other`, OTHER_ADDRESS));
});

test('[account] with --amend and -C / -c only the committer is compared, unless the author is set anew', async () => {
  const author = `GIT_AUTHOR_EMAIL=${OTHER_ADDRESS}`;
  const committer = `GIT_COMMITTER_EMAIL=${OTHER_ADDRESS}`;
  await expectAll([
    [`${author} git commit --amend -m "fix: x"`],
    [`${author} git commit -C HEAD`],
    [`${author} git commit -c HEAD`],
    [`${author} git commit --reuse-message=HEAD`],
    [`${committer} git commit --amend -m "fix: x"`, 'deny', DIFFERENT],
    [`${committer} git commit -C HEAD`, 'deny', DIFFERENT],
    [`${author} git commit --amend --reset-author -m "fix: x"`, 'deny', DIFFERENT],
    [`${author} git commit -C HEAD --reset-author`, 'deny', DIFFERENT],
    [`git commit --amend -m "fix: x" --author="Other <${OTHER_ADDRESS}>"`, 'deny', DIFFERENT],
    [`git commit -C HEAD --author "Other <${OTHER_ADDRESS}>"`, 'deny', DIFFERENT],
  ], place(`${ACC}/reuse/mine`));
});

test('[account] the longest entry wins, a name that only starts like an entry is outside it, and an uncovered repository is asked about', async () => {
  const work = `${ACC}/nest/work`;
  const map = mapOf([`${work}/side/`, OTHER_ADDRESS], [work, MINE]);
  passes(await accSend(COMMIT, { cwd: place(`${work}/app`), map }), 'under the outer entry');
  passes(await accSend(COMMIT, { cwd: place(`${work}/side/app`, OTHER_ADDRESS), map }), 'under the inner entry');
  answers(await accSend(COMMIT, { cwd: place(`${work}/side/wrong`), map }), 'deny', DIFFERENT, 'the inner entry wins over the outer one');
  passes(await accSend(COMMIT, { cwd: place(`${ACC}/nest/exact`), map: mapOf([`${ACC}/nest/exact`, MINE]) }), 'the entry folder itself');
  answers(await accSend(COMMIT, { cwd: place(`${ACC}/nest/workshop/app`), map }), 'ask', UNCOVERED, 'only the name starts like the entry');
  answers(await accSend(COMMIT, { cwd: REPO, map }), 'ask', UNCOVERED, 'no entry');
  answers(await accSend(COMMIT, { cwd: REPO, map: mapOf() }), 'ask', UNCOVERED, 'an empty map');
});

test('[account] a linked worktree is judged by its own folder', async () => {
  const main = place(`${ACC}/linked/app`);
  const inside = `${ACC}/linked/tree`;
  const outside = fwd(path.join(root, 'acc-outside-tree'));
  git(main, 'worktree', 'add', '-q', '-b', 'feat/in', inside);
  git(main, 'worktree', 'add', '-q', '-b', 'feat/out', outside);
  listed(inside, 'feat/in');
  listed(outside, 'feat/out');
  const map = mapOf([`${ACC}/linked`, MINE]);
  passes(await accSend(COMMIT, { cwd: inside, map }), 'a worktree inside the entry');
  answers(await accSend(COMMIT, { cwd: inside, map: mapOf([ACC, OTHER_ADDRESS]) }), 'deny', DIFFERENT, 'the worktree reads the repository configuration');
  answers(await accSend(COMMIT, { cwd: outside, map }), 'ask', UNCOVERED, 'a worktree outside every entry');
});

test('[account] with no map: one info row per guard home and no git process of the rule', async () => {
  const cwd = place(`${ACC}/none/app`, OTHER_ADDRESS);
  const first = await traced(`${COMMIT} && ${COMMIT}`, { cwd, map: null });
  const second = await traced(COMMIT, { cwd, map: null, home: first.r.home });
  assert.deepEqual([silent(first.r), silent(second.r), first.vars, second.vars], ['', '', 0, 0]);
  assert.deepEqual(rows(second.r), [['info', ABSENT]], 'two commits and two calls, one row');
});

test('[account] a map that cannot be read or has the wrong form is an ask, and the other rules still answer', async () => {
  const cwd = place(`${ACC}/broken/app`);
  const entry = { folder: ACC, email: MINE };
  const maps = [
    'not json', 'null', '[]', JSON.stringify({ accounts: [entry] }), JSON.stringify({ schema: 2, accounts: [entry] }), JSON.stringify({ schema: 1 }),
    JSON.stringify({ schema: 1, accounts: {} }), JSON.stringify({ schema: 1, accounts: [null] }), mapOf(['work/app', MINE]), mapOf([ACC, '']),
    JSON.stringify({ schema: 1, accounts: [{ folder: ACC }] }), JSON.stringify({ schema: 1, accounts: [{ email: MINE }] }),
    mapOf([ACC, MINE], [ACC, MINE]), mapOf([ACC, MINE], [`${ACC}/`, OTHER_ADDRESS]),
    mapOf(['//wsl.localhost/Ubuntu/srv', MINE], ['\\\\wsl.localhost\\Ubuntu\\srv\\', MINE]),
  ];
  const results = await pool(maps, (map) => accSend(COMMIT, { cwd, map }));
  results.forEach((r, i) => answers(r, 'ask', BAD_MAP, maps[i]));
  assert.equal(recoverOf(results[0]), 'fix accounts.json of the overlay and install each profile again, or without an overlay the one in the guard home (its form is in the commit-guard README), or ask the owner, and quote the owner in the hatch reason.');

  const home = fs.mkdtempSync(path.join(root, 'home-'));
  fs.mkdirSync(path.join(home, 'accounts.json')); // a map that exists and cannot be read
  answers(await accSend(COMMIT, { cwd, home, map: null }), 'ask', BAD_MAP, 'a folder where the map should be');
  assert.equal(problem(await accSend('git commit -m "bad"', { cwd, map: 'not json' }), 'deny', 'commit-format'), '');
});

test('[account] an identity git cannot give is an ask; a wrong address beside it is still denied', async () => {
  const cwd = place(`${ACC}/anon/app`, null);
  git(cwd, 'config', 'user.useConfigOnly', 'true'); // git then never guesses an address from the machine
  answers(await accSend(COMMIT, { cwd }), 'ask', UNKNOWN, 'no identity at all');
  answers(await accSend(`GIT_AUTHOR_EMAIL=${OTHER_ADDRESS} ${COMMIT}`, { cwd }), 'deny', DIFFERENT, 'the author is wrong, the committer unknown');
});

test('[account] at most two identity reads per commit, and none when the prefixes give both or no entry covers', async () => {
  const cwd = place(`${ACC}/calls/app`);
  assert.equal((await traced(COMMIT, { cwd })).vars, 2);
  assert.equal((await traced('git commit --amend -m "fix: x"', { cwd })).vars, 1, 'the author is not compared');
  assert.equal((await traced(`GIT_AUTHOR_EMAIL=${MINE} GIT_COMMITTER_EMAIL=${MINE} ${COMMIT}`, { cwd })).vars, 0);
  assert.equal((await traced(COMMIT, { cwd, map: mapOf() })).vars, 0);
});

test('[account] two commits in one line: each is judged, and a different address outweighs an ask', async () => {
  const mine = place(`${ACC}/two/mine`);
  const other = place(`${ACC}/two/other`, OTHER_ADDRESS);
  const both = (a, b) => `git -C ${a} commit -m "fix: x" && git -C ${b} commit -m "fix: y"`;
  passes(await accSend(both(mine, mine), { cwd: R }), 'both recorded');
  answers(await accSend(both(mine, other), { cwd: R }), 'deny', DIFFERENT, 'the second differs');
  answers(await accSend(both(other, mine), { cwd: R }), 'deny', DIFFERENT, 'the first differs');
  answers(await accSend(both(REPO, other), { cwd: R }), 'deny', DIFFERENT, 'uncovered, then different');
});

test('[account] a subagent is checked too, and has no hatch', async () => {
  const cwd = place(`${ACC}/sub/app`, OTHER_ADDRESS);
  const r = await accSend(`# kaizen-allow account: the owner said "use it"\n${COMMIT}`, { cwd, agent: 'worker' });
  answers(r, 'deny', DIFFERENT, 'subagent');
  assert.ok(!r.decision.permissionDecisionReason.includes('kaizen-allow'), 'no hatch is offered');
});

test('[account] the hatch needs the owner\'s quoted words, for a deny and for an ask', async () => {
  const cwd = place(`${ACC}/hatch/app`, OTHER_ADDRESS);
  for (const [map, verdict, reason] of [[mapOf([ACC, MINE]), 'deny', DIFFERENT], [mapOf(), 'ask', UNCOVERED]]) {
    answers(await accSend(`# kaizen-allow account: the owner agreed\n${COMMIT}`, { cwd, map }), verdict, reason, 'no quote');
    const r = await accSend(`# kaizen-allow account: the owner said "use that one"\n${COMMIT}`, { cwd, map });
    assert.equal(silent(r), '', verdict);
    assert.deepEqual(rows(r), [['allow', reason]], verdict);
  }
});

test('[account] log mode answers nothing and logs would-deny or would-ask', async () => {
  const cwd = place(`${ACC}/logged/app`, OTHER_ADDRESS);
  for (const [map, verdict, reason] of [[mapOf([ACC, MINE]), 'would-deny', DIFFERENT], [mapOf(), 'would-ask', UNCOVERED], ['not json', 'would-ask', BAD_MAP]]) {
    const r = await accSend(COMMIT, { cwd, map, mode: 'log' });
    assert.equal(silent(r), '', verdict);
    assert.deepEqual(rows(r), [[verdict, reason]], verdict);
  }
});

test('[account] no address, folder or map content reaches an answer, a log or stderr', async () => {
  const cwd = place(`${ACC}/private-folder/app`, OTHER_ADDRESS);
  const anon = place(`${ACC}/private-folder/anon`, null);
  git(anon, 'config', 'user.useConfigOnly', 'true');
  const cases = [[cwd, mapOf([ACC, MINE])], [cwd, mapOf()], [cwd, `{ "${MINE}": "${ACC}"`], [anon, mapOf([ACC, MINE])], [cwd, null]];
  for (const mode of ['enforce', 'log']) {
    const results = await pool(cases, ([dir, map]) => accSend(COMMIT, { cwd: dir, map, mode }));
    results.forEach((r, i) => {
      const written = ['logs', 'state'].flatMap((d) => (fs.existsSync(path.join(r.home, d)) ? fs.readdirSync(path.join(r.home, d)).map((f) => path.join(r.home, d, f)) : []))
        .filter((f) => path.basename(f) !== 'approved-work.json') // the test's own list of repositories
        .map((f) => fs.readFileSync(f, 'utf8'));
      const seen = [r.stdout, r.stderr, ...written].join('\n').toLowerCase();
      assert.equal(r.status, 0, r.stderr);
      assert.ok(rows(r).length === 1, `case ${i}: the rule said something`);
      for (const secret of ['example.com', 'private-folder', path.basename(root).toLowerCase()]) assert.ok(!seen.includes(secret), `${mode} case ${i}: ${secret}`);
    });
  }
});

// ---- rule account through WSL ----
const wslAcc = (command, { env = {}, ...opts } = {}) => {
  fs.writeFileSync(wslLog, '');
  return accSend(command, { approved: APPROVED.map((e) => ({ ...e, repo: unc(e.repo) })), ...opts, env: { KAIZEN_GUARD_TEST: '1', KAIZEN_GUARD_WSL: fakeWsl, ...env } });
};

test('[account] a commit in WSL reads the identity inside WSL and is matched by its distro path; without -d no entry can name it', async () => {
  const repo = mkRepo();
  identify(repo, MINE);
  const map = mapOf([unc(repo), MINE]);
  const command = `${WSL} -C ${lx(repo)} commit -m "fix: tidy the parser"`;
  passes(await wslAcc(command, { map }), 'the recorded address');
  assert.deepEqual(wslCalls().filter((c) => c.argv.includes('var')).map((c) => [c.distro, c.argv.at(-1)]), [['Ubuntu', 'GIT_AUTHOR_IDENT'], ['Ubuntu', 'GIT_COMMITTER_IDENT']]);
  passes(await wslAcc(command, { map: mapOf(['//wsl.localhost/Ubuntu', MINE]) }), 'an entry above the repository');
  answers(await wslAcc(command, { map: mapOf([unc(repo), OTHER_ADDRESS]) }), 'deny', DIFFERENT, 'another address');
  answers(await wslAcc(`wsl -d Ubuntu --exec env GIT_AUTHOR_EMAIL=${OTHER_ADDRESS} git -C ${lx(repo)} commit -m "fix: x"`, { map }), 'deny', DIFFERENT, 'a prefix inside WSL');
  answers(await wslAcc(`wsl -d Ubuntu --exec git -C ${lx(repo)} -c user.email=${OTHER_ADDRESS} commit -m "fix: x"`, { map }), 'deny', DIFFERENT, '-c inside WSL');
  answers(await wslAcc(`wsl --exec git -C ${lx(repo)} commit -m "fix: x"`, { map, agent: 'worker' }), 'ask', UNCOVERED, 'no -d');
  assert.ok(!wslCalls().some((c) => c.argv.includes('var')), 'no identity read for a repository no entry covers');
  answers(await wslAcc(command, { map: mapOf([repo, MINE]) }), 'ask', UNCOVERED, 'a Windows path never covers a WSL commit');
  answers(await accSend(COMMIT, { cwd: repo, map }), 'ask', UNCOVERED, 'a WSL path never covers a native commit');
});

test('[account] an identity read that does not answer in time is an ask of this rule, never a budget deny', { timeout: 60000 }, async () => {
  const repo = mkRepo();
  identify(repo, MINE);
  const slow = path.join(root, 'slow-var-wsl.mjs');
  fs.writeFileSync(slow, `if (process.argv.includes('var')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
await import(${JSON.stringify(pathToFileURL(fakeWsl).href)});
`);
  const r = await wslAcc(`${WSL} -C ${lx(repo)} commit -m "fix: x"`, { map: mapOf([unc(repo), MINE]), env: { KAIZEN_GUARD_WSL: slow, KAIZEN_GUARD_BUDGET_MS: '6000' } });
  answers(r, 'ask', UNKNOWN, 'slow identity read');
  assert.deepEqual(r.log.map((l) => l.rule), ['account']);
  const { ms } = JSON.parse(fs.readFileSync(path.join(r.home, 'logs', 'runs.jsonl'), 'utf8').trim());
  assert.ok(ms < 9000, `${ms} ms for a budget of 6000`);
});

const WORDS_NOT_LOGGED = "[the owner's words were given; not logged]";
const recoverOf = (r) => r.decision.permissionDecisionReason.split(' Recover: ')[1];

test('[account] the words of its hatch are never logged: the row says only that the owner gave them', async () => {
  const cwd = place(`${ACC}/hatch-words/app`, OTHER_ADDRESS);
  const hatch = `# kaizen-allow account: the owner said "use ${OTHER_ADDRESS} in ${cwd}, not ${MINE}"`;
  for (const mode of ['shipped', 'enforce']) {
    for (const [map, reason] of [[mapOf([ACC, MINE]), DIFFERENT], [mapOf(), UNCOVERED]]) {
      const r = await accSend(`${hatch}\n${COMMIT}`, { cwd, map, mode });
      assert.equal(silent(r), '', `${mode} ${reason}`);
      assert.deepEqual(r.log.filter((l) => l.rule === 'account').map((l) => [l.verdict, l.reason, l.hatch]), [['allow', reason, WORDS_NOT_LOGGED]], mode);
      const seen = [r.stdout, r.stderr, JSON.stringify(r.log)].join('\n').toLowerCase();
      for (const secret of ['example.com', 'hatch-words', path.basename(root).toLowerCase()]) assert.ok(!seen.includes(secret), `${mode}: ${secret}`);
    }
  }
});

test('[account] the row about a missing map waits for a commit that no other rule stops, and is then logged once', async () => {
  const cwd = place(`${ACC}/notice/app`);
  const stopped = [
    ['deny', 'git commit -m "fix: x" -m "Co-Authored-By: Someone"'],
    ['ask', 'git commit -m "$(build-message)"'],
  ];
  for (const [verdict, command] of stopped) {
    const first = await accSend(command, { cwd, map: null });
    assert.equal(first.decision?.permissionDecision, verdict, `${command}: ${first.stderr}`);
    assert.deepEqual(rows(first), [], command);
    for (const label of ['the next commit', 'a later commit']) {
      const r = await accSend(COMMIT, { cwd, map: null, home: first.home });
      assert.equal(silent(r), '', label);
      assert.deepEqual(rows(r), [['info', ABSENT]], `${verdict}, ${label}`);
    }
  }
});

test('[account] in log mode the row about a missing map is logged once, also beside a finding of another rule', async () => {
  const cwd = place(`${ACC}/notice-log/app`);
  const first = await accSend('git commit -m "bad"', { cwd, map: null, mode: 'log' });
  const second = await accSend(COMMIT, { cwd, map: null, mode: 'log', home: first.home });
  assert.equal(silent(second), '');
  assert.deepEqual(rows(second), [['info', ABSENT]]);
});

test('[account] for a folder with no entry the main thread asks the owner before recording it; a subagent only asks the orchestrator', async () => {
  const cwd = place(`${ACC}/recover/app`);
  const main = await accSend(COMMIT, { cwd, map: mapOf() });
  answers(main, 'ask', UNCOVERED, 'main');
  assert.equal(recoverOf(main), 'ask the owner which account this folder uses, then record the folder and that address in accounts.json of the overlay and install each profile again (without an overlay, in accounts.json in the guard home).');
  const sub = await accSend(COMMIT, { cwd, map: mapOf(), agent: 'worker' });
  answers(sub, 'ask', UNCOVERED, 'subagent');
  assert.equal(recoverOf(sub), 'ask the orchestrator.');
});

test('[account] the longest entry wins whatever the order of the map', async () => {
  const work = `${ACC}/order/work`;
  const cwd = place(`${work}/side/app`);
  const entries = [[work, MINE], [`${work}/side`, OTHER_ADDRESS]];
  for (const map of [mapOf(...entries), mapOf(...entries.toReversed())]) answers(await accSend(COMMIT, { cwd, map }), 'deny', DIFFERENT, map);
});

test('[account] letter case of the commit address and of the -c option does not matter', async () => {
  passes(await accSend(COMMIT, { cwd: place(`${ACC}/caps/app`, 'ME@Example.COM') }), 'configured');
  const cwd = place(`${ACC}/caps/two`);
  passes(await accSend(`${COMMIT} --author="Me <ME@Example.COM>"`, { cwd }), '--author');
  answers(await accSend(`git -c User.Email=${OTHER_ADDRESS} commit -m "fix: x"`, { cwd }), 'deny', DIFFERENT, '-c');
});

test('[account] a WSL entry does not cover a sibling whose name starts like it', async () => {
  const repo = mkRepo();
  identify(repo, MINE);
  answers(await wslAcc(`${WSL} -C ${lx(repo)} commit -m "fix: x"`, { map: mapOf([unc(repo).slice(0, -1), MINE]) }), 'ask', UNCOVERED, 'prefix');
});

test('[account] from a subfolder the top folder of the repository is matched', async () => {
  const cwd = place(`${ACC}/subdir/app`);
  fs.mkdirSync(`${cwd}/inner`, { recursive: true });
  passes(await accSend(COMMIT, { cwd: `${cwd}/inner`, map: mapOf([ACC, MINE], [`${cwd}/inner`, OTHER_ADDRESS]) }), 'top');
});

test('[account] two entries that differ only in letter case are one folder on Windows', { skip: process.platform !== 'win32' }, async () => {
  const cwd = place(`${ACC}/twice/app`);
  answers(await accSend(COMMIT, { cwd, map: mapOf([ACC, MINE], [`${ACC}/not-made`, MINE], [`${ACC}/NOT-MADE`, OTHER_ADDRESS]) }), 'ask', BAD_MAP, 'twice');
});

test('[account] the EMAIL prefix is read, and a backtick in --author is an ask', async () => {
  const cwd = place(`${ACC}/emailvar/app`, null);
  git(cwd, 'config', 'user.name', 'Me');
  passes(await accSend(`EMAIL=${MINE} ${COMMIT}`, { cwd }), 'EMAIL');
  answers(await accSend(`EMAIL=${OTHER_ADDRESS} ${COMMIT}`, { cwd }), 'deny', DIFFERENT, 'EMAIL differs');
  answers(await accSend(`${COMMIT} --author="Me <\`whoami\`@example.com>"`, { cwd: place(`${ACC}/tick/app`) }), 'ask', UNKNOWN, 'backtick');
});

// ---- the lane rule of a commit of the main thread ----

const laneRow = (type, content) => JSON.stringify({ type, message: { role: type, content } });
const said = (text) => laneRow('assistant', [{ type: 'text', text }]);
const READ = [laneRow('assistant', [{ type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: 'a.txt' } }]), laneRow('user', [{ type: 'tool_result', tool_use_id: 'r1', content: 'one' }])];
let held = 0;
const sessionFile = (lines) => {
  const file = path.join(root, `session${++held}.jsonl`);
  fs.writeFileSync(file, `${lines.flat(Infinity).join('\n')}\n`);
  return file;
};
// A commit whose hook input names the transcript of its session.
const laneSend = (lines, { session = `lane${++held}`, transcript = sessionFile(lines), extra, ...opts } = {}) => send('', {
  ...opts,
  raw: { hook_event_name: 'PreToolUse', session_id: session, transcript_path: transcript, cwd: REPO, tool_name: 'Bash', tool_input: { command: 'git commit -m "feat: x"' }, ...extra },
});
const laneLines = (r) => {
  assert.equal(silent(r), '');
  return r.log.filter((l) => l.rule === 'lane').map((l) => `${l.rule} ${l.verdict}`);
};

test('main thread: a commit with no lane line, or after Answer, is recorded as lane once per session', async () => {
  const first = await laneSend([READ], { session: 'commits' });
  assert.deepEqual(laneLines(first), ['lane would-deny']);
  assert.match(first.log.find((l) => l.rule === 'lane').reason, /no lane line/);
  assert.deepEqual(laneLines(await laneSend([READ], { session: 'commits', home: first.home })), ['lane would-deny'], 'no second line');
  const answer = await laneSend([said('Kaizen: Answer'), READ]);
  assert.deepEqual(laneLines(answer), ['lane would-deny']);
  assert.match(answer.log.find((l) => l.rule === 'lane').reason, /says Answer/);
});

test('main thread: a commit with a lane, as the first call, of a subagent or of a worker pane is not asked for a lane', async () => {
  for (const [label, lines, opts] of [
    ['Change', [said('Kaizen: Change'), READ]],
    ['Item', [said('Kaizen: Item'), READ]],
    ['the first call', []],
    ['only calls older than the Answer line', [READ, said('Kaizen: Answer')]],
    ['a subagent', [READ], { extra: { agent_id: 'a1', agent_type: 'general-purpose' } }],
  ]) assert.deepEqual(laneLines(await laneSend(lines, opts)), [], label);
  const pane = await laneSend([READ], { env: { KAIZEN_ROLE: 'worker' } });
  assert.ok(!pane.log.some((l) => l.rule === 'lane'), 'a worker pane');
  const status = await send('', { raw: { session_id: 'status', transcript_path: sessionFile([READ]), cwd: REPO, tool_name: 'Bash', tool_input: { command: 'git status' } } });
  assert.deepEqual(laneLines(status), [], 'no commit');
});

test('main thread: an unreadable transcript at a commit is one info line, and an enforced lane rule blocks', async () => {
  assert.deepEqual(laneLines(await laneSend([], { transcript: root })), ['lane info']);
  const home = fs.mkdtempSync(path.join(root, 'home-'));
  fs.writeFileSync(path.join(home, 'guards.json'), JSON.stringify({ guards: { 'commit-guard': { mode: 'log', rules: { lane: 'enforce' } } } }));
  const r = await laneSend([READ], { home, mode: 'log' });
  assert.equal(problem(r, 'deny', 'lane'), '');
  assert.match(r.decision.permissionDecisionReason, /say `Kaizen: Change` or `Kaizen: Item` before the commit\./);
});

test('main thread: a commit reads only the entries of its own session, and none with no transcript', async () => {
  const other = READ.map((l) => JSON.stringify({ ...JSON.parse(l), sessionId: 'another' }));
  assert.deepEqual(laneLines(await laneSend([other])), []);
  assert.deepEqual(laneLines(await laneSend([READ], { extra: { transcript_path: undefined } })), []);
});

// Preloaded in a guard process: the clock stands still and jumps CLOCK_JUMP ms once session.held.jsonl has been read.
const clock = path.join(root, 'clock.cjs');
fs.writeFileSync(clock, `const fs = require('node:fs');
const base = Date.now();
let jump = 0;
Date.now = () => base + jump;
performance.now = () => 0;
const read = fs.readFileSync;
fs.readFileSync = function (file, ...rest) {
  const out = read.call(this, file, ...rest);
  if (typeof file === 'string' && file.endsWith('session.held.jsonl')) jump = Number(process.env.CLOCK_JUMP);
  return out;
};
`);

test('main thread: the info line of a commit ends in its cause, transcript or time', async () => {
  const cause = (r) => r.log.find((l) => l.rule === 'lane').reason.split(': ').pop();
  assert.equal(cause(await laneSend([], { transcript: path.join(root, 'none.jsonl') })), 'transcript');
  const transcript = path.join(root, 'session.held.jsonl');
  fs.writeFileSync(transcript, `${READ.join('\n')}\n`);
  const env = (jump, more = {}) => ({ NODE_OPTIONS: `--require "${fwd(clock)}"`, CLOCK_JUMP: String(jump), ...more });
  assert.deepEqual(laneLines(await laneSend([], { transcript, env: env(1000) })), ['lane would-deny'], 'in time');
  for (const [label, held] of [['over 2 s', env(2500)], ['near the budget', env(1950, { KAIZEN_GUARD_TEST: '1', KAIZEN_GUARD_BUDGET_MS: '2900' })]]) {
    const r = await laneSend([], { transcript, env: held });
    assert.deepEqual(laneLines(r), ['lane info'], label);
    assert.equal(cause(r), 'time', label);
  }
});

test('main thread: the deny of an enforced lane rule asks for an earlier message and names the owner line, which lets the commit go', async () => {
  const home = fs.mkdtempSync(path.join(root, 'home-'));
  fs.writeFileSync(path.join(home, 'guards.json'), JSON.stringify({ guards: { 'commit-guard': { mode: 'log', rules: { lane: 'enforce' } } } }));
  const r = await laneSend([READ], { home, mode: 'log' });
  assert.match(r.decision.permissionDecisionReason, /in a message before the one that commits/);
  assert.match(r.decision.permissionDecisionReason, /# kaizen-allow lane: <reason>/);
  const letGo = await laneSend([READ], { home, mode: 'log', extra: { tool_input: { command: '# kaizen-allow lane: the owner said so\ngit commit -m "feat: x"' } } });
  assert.equal(silent(letGo), '');
  assert.ok(letGo.log.some((l) => l.rule === 'lane' && l.verdict === 'allow'));
});

test('main thread: a commit of a session whose brief names it a worker is not judged', async () => {
  assert.deepEqual(laneLines(await laneSend([laneRow('user', 'Task: you are a worker session'), READ])), []);
});

test('main thread: a commit in a repository of the temp folder is not judged, one beside it in the same command is', async () => {
  const copy = `${SYS}/copy`;
  git(root, 'init', '-q', '-b', 'feat/x', copy);
  git(copy, 'config', 'user.name', 'Me');
  git(copy, 'config', 'user.email', 'me@example.com');
  const only = await laneSend([READ], { mode: 'log', approved: null, extra: { cwd: copy } });
  assert.deepEqual(laneLines(only), []);
  const both = await laneSend([READ], { mode: 'log', approved: null, extra: { tool_input: { command: `git -C ${q(copy)} commit -m "feat: x" && git -C ${q(REPO)} commit -m "feat: y"` } } });
  assert.deepEqual(laneLines(both), ['lane would-deny']);
});

// ---- the commands a repository configures, and the size of what is read ----
// A repository of its own, approved alone, with a scratch user home for the guard.
const planted = () => {
  const at = fs.mkdtempSync(path.join(root, 'planted-'));
  const repo = makeRepo(path.join(at, 'repo'));
  return { repo, at, opts: { cwd: repo.dir, approved: [{ repo: repo.dir, branch: 'feat/x', plan: 'plan.md', until: '2999-12-31' }], env: { HOME: at, USERPROFILE: at } } };
};

test('a commit in a repository that configures commands runs none of them, nor does one in the bare folder a clone carries', async () => {
  const { repo, at, opts } = planted();
  plant(repo);
  edit(repo.dir);
  repo.ran();
  assert.equal(silent(await send('git commit -am "feat: x"', opts)), '');
  assert.ok(!repo.ran(), 'the repository ran its own command');
  control(repo);
  const nested = nestedBare(fs.mkdtempSync(path.join(root, 'nested-')));
  edit(nested.lib);
  nested.ran();
  refused(await send('git commit -am "feat: x"', { ...opts, cwd: nested.lib }), /cannot use bare repository/, REFUSED.top, at);
  assert.ok(!nested.ran(), 'the bare folder of the clone ran its command');
  control(nested, nested.lib);
});

test('a filter that cannot be turned off refuses a commit that reads the work tree, and not one of the index alone', async () => {
  const { repo, opts } = planted();
  plantNamed(repo);
  fs.writeFileSync(`${repo.dir}/c.txt`, 'new\n');
  setup(repo.dir, 'add', 'c.txt');
  edit(repo.dir);
  repo.ran();
  assert.equal(silent(await send('git commit -m "feat: x"', opts)), '');
  for (const command of ['git commit -am "feat: x"', 'git commit a.txt -m "feat: x"']) refused(await send(command, opts), /git diff failed: fatal: the filter "a=b" of this repository cannot be turned off/, 'a filter of the repository cannot be turned off, so the commit cannot be inspected', command);
  assert.ok(!repo.ran(), 'the repository ran its own command');
  control(repo);
});

// What git prints for the diff of the index of a repository, in bytes: the guard reads at most KAIZEN_GUARD_MAX_BUFFER of it in a test.
const large = () => {
  const repo = mkRepo({ staged: { 'big.txt': 'a line of the large file\n'.repeat(800), '.env': 'A=1\n' } });
  const size = Buffer.byteLength(git(repo, 'diff', '--ignore-submodules=dirty', '--submodule=short', '--cached', '--no-ext-diff', '--no-textconv', '-U0', '--raw', '-z', '--patch', '--diff-filter=d'));
  return { repo, size };
};
const limit = (bytes) => ({ KAIZEN_GUARD_TEST: '1', KAIZEN_GUARD_MAX_BUFFER: String(bytes) });
const TOO_LARGE = /^the diff is too large to be read: split the commit into smaller ones; one file that is too large alone is committed by the owner\./;

test('too large: a commit whose diff is over the limit is refused, and the guard ends well', async () => {
  const { repo, size } = large();
  refused(await send('git commit -m "feat: x"', { cwd: repo, env: limit(size - 1) }), TOO_LARGE, 'the diff is too large to be read', 'over');
});

test('too large: a diff just under the limit is read as today, and the limit is lowered only in a test', async () => {
  const { repo, size } = large();
  assert.equal(problem(await send('git commit -m "feat: x"', { cwd: repo, env: limit(size) }), 'deny', 'staged-sensitive'), '');
  assert.equal(problem(await send('git commit -m "feat: x"', { cwd: repo, env: { KAIZEN_GUARD_MAX_BUFFER: '1' } }), 'deny', 'staged-sensitive'), '');
});

test('too large: the same refusal for a commit run in WSL', async () => {
  const { repo, size } = large();
  refused(await wslSend(`${WSL} -C ${lx(repo)} commit -m "feat: x"`, { env: limit(size - 1) }), TOO_LARGE, 'the diff is too large to be read', 'wsl');
});

test('too large: a git that cannot start is still an infrastructure failure', async () => {
  const noGit = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== 'path'));
  const r = await send('git commit -m "feat: x"', { env: { ...noGit, PATH: root, ...limit(1) } });
  assert.deepEqual([r.status, r.stdout], [1, '']);
  assert.match(r.stderr, /^commit-guard: git rev-parse could not run/);
});

test('[wsl] a commit costs 2 git calls there, 4 with -a, and WSL is told to fetch nothing', async () => {
  const told = path.join(root, 'told.log');
  const seen = path.join(root, 'told-wsl.mjs');
  fs.writeFileSync(seen, `import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(told)}, JSON.stringify([process.env.GIT_NO_LAZY_FETCH, process.env.WSLENV]) + '\\n');
await import(${JSON.stringify(pathToFileURL(fakeWsl).href)});
`);
  const repo = mkRepo({ modified: { 'a.txt': 'two\n' }, staged: { 'c.txt': 'x\n' } });
  for (const [command, calls] of [['commit -m "feat: x"', 2], ['commit -am "feat: x"', 4]]) {
    fs.writeFileSync(told, '');
    fs.writeFileSync(wslLog, '');
    const r = await send(`${WSL} -C ${lx(repo)} ${command}`, { approved: [{ repo: unc(repo), branch: 'feat/x', plan: 'plan.md', until: '2999-12-31' }], env: { KAIZEN_GUARD_TEST: '1', KAIZEN_GUARD_WSL: seen, WSLENV: 'KEPT/p' } });
    assert.equal(silent(r), '', command);
    assert.equal(wslCalls().filter((c) => c.argv[0] === 'git').length, calls, command);
    for (const line of fs.readFileSync(told, 'utf8').split('\n').filter(Boolean)) assert.deepEqual(JSON.parse(line), ['1', 'KEPT/p:GIT_NO_LAZY_FETCH'], command);
  }
});

test('after a commit -am in an ordinary Git LFS repository the work tree is as it was', { skip: LFS_MISSING }, async () => {
  const at = fs.mkdtempSync(path.join(root, 'lfs-'));
  const repo = lfsRepo(at);
  const before = repo.tree();
  const approved = [{ repo: repo.dir, branch: 'feat/x', plan: 'plan.md', until: '2999-12-31' }];
  assert.equal(silent(await send('git commit -am "feat: x"', { cwd: repo.dir, approved, env: { ...repo.env, HOME: at, USERPROFILE: at } })), '');
  assert.deepEqual(repo.tree(), before);
});

test('a refusal over text read as it is in the work tree, a filter being off, names the way out: stage, then commit', async () => {
  const repo = mkRepo({ modified: { 'a.txt': `${T.token}\n` }, staged: { 'c.txt': 'x\n' } });
  const off = async (command) => (await send(command, { cwd: repo })).decision?.permissionDecisionReason ?? '';
  const way = /A filter of this repository is off here: .*stage the files with git add and commit with no -a and no path\./;
  assert.doesNotMatch(await off('git commit -am "feat: x"'), way);
  git(repo, 'config', 'filter.strip.clean', 'sed s/x/y/');
  assert.match(await off('git commit -am "feat: x"'), way);
  assert.doesNotMatch(await off('git commit -m "feat: x"'), way);
});

test('too large: what is not a diff is named by its git command, with no advice to split the commit', async () => {
  const repo = mkRepo({ message: `chore: init\n\n${'a long line of the message\n'.repeat(200)}`, staged: { 'c.txt': 'x\n' } });
  const r = await send('git commit -C HEAD', { cwd: repo, env: limit(2000) });
  refused(r, /^the answer of git log is too large to be read(?!: split)/, 'the answer of git log is too large to be read', 'log');
});

test('[wsl] every git started there gets the words of the safe start for Linux', async () => {
  const { SAFE_LINUX } = await import('../lib/safe-git.mjs');
  assert.ok(SAFE_LINUX.includes('core.hooksPath=/dev/null'));
  assert.equal(silent(await wslSend(`${WSL} -C ${lx(REPO)} commit --amend --no-edit`)), '');
  const calls = wslCalls().filter((c) => c.argv[0] === 'git');
  assert.ok(calls.length);
  for (const { argv } of calls) assert.deepEqual(argv.slice(8, 8 + SAFE_LINUX.length), SAFE_LINUX, argv.join(' '));
});

// ---- a rule that keeps a secret, an attribution line or a workflow phrase out asks for the owner's words ----
const OWNER_CASES = [
  ['workflow-phrase', 'git commit -m "feat: add x as agreed"', {}],
  ['secret-token', `git commit -m "feat: add x ${T.token}"`, {}],
  ['diff-secret-token', 'git commit -m "feat: x"', { cwd: mkRepo({ staged: { 'a.txt': `x = "${T.token}"\n` } }) }],
  ['ai-attribution', 'git commit -m "feat: x" -m "Written by Claude"', {}],
];
const allowLine = (rule, reason, command) => `# kaizen-allow ${rule}: ${reason}\n${command}`;
const rowsOf = (r, rule) => r.log.filter((l) => l.rule === rule).map((l) => l.verdict);

for (const [rule, command, opts] of OWNER_CASES) {
  test(`owner words: ${rule} takes an allow line only with three or more characters in quotes`, async () => {
    for (const tool of ['Bash', 'PowerShell']) {
      for (const reason of ['the owner said yes', 'the owner said "ok"']) {
        assert.equal(problem(await send(allowLine(rule, reason, command), { ...opts, tool }), 'deny', rule), '', `${tool}: ${reason}`);
      }
      for (const reason of ['the owner said "yes"', 'the owner said \u201cyes\u201d']) {
        const r = await send(allowLine(rule, reason, command), { ...opts, tool });
        assert.deepEqual([r.status, r.stdout, rowsOf(r, rule)], [0, '', ['allow']], `${tool}: ${reason}`);
      }
      const refused = (await send(command, { ...opts, tool })).decision.permissionDecisionReason;
      assert.ok(refused.includes(`# kaizen-allow ${rule}: "<owner words>"`), `${tool}: ${refused}`);
      assert.doesNotMatch(refused, /<reason>/, tool);
    }
    const sub = await shipped(command, { ...opts, agent: 'worker' });
    assert.equal(problem(sub, 'deny', rule), '');
    assert.doesNotMatch(sub.decision.permissionDecisionReason, /kaizen-allow/);
  });
}

test('owner words: plain, no quotes, then quotes in one session: refused, refused, taken', async () => {
  for (const [rule, command, { cwd = REPO }] of OWNER_CASES) {
    const home = fs.mkdtempSync(path.join(root, 'home-'));
    const call = (line) => send('', { home, raw: { hook_event_name: 'PreToolUse', session_id: 'order', cwd, tool_name: 'Bash', tool_input: { command: line } } });
    for (const line of [command, allowLine(rule, 'the owner said so', command)]) {
      assert.equal((await call(line)).decision?.permissionDecision, 'deny', `${rule}: ${line}`);
    }
    const last = await call(allowLine(rule, 'the owner said "go on"', command));
    assert.deepEqual([last.status, last.stdout, rowsOf(last, rule)], [0, '', ['deny', 'deny', 'allow']], rule);
  }
});

test('owner words: every other rule answers an allow line with no quotes as it did', async () => {
  const run = (command, opts) => (rule) => send(allowLine(rule, 'the owner said so', command), opts);
  const commit = 'git commit -m "feat: x"';
  // rule -> [what its allow line with no quotes gets, the call]
  const OTHERS = {
    'worker-role': ['deny', run(commit, { env: { KAIZEN_ROLE: 'worker' } })],
    'commit-format': ['allow', run('git commit -m "bad"')],
    'internal-id': ['allow', run(`git commit -m "feat: ${T.id} done"`)],
    'private-term': ['allow', run('git commit -m "feat: add acmecorp rule"', { terms: 'acmecorp\n' })],
    'diff-internal-id': ['allow', run(commit, { cwd: mkRepo({ staged: { 'a.txt': `// ${T.id}\n` } }) })],
    'staged-sensitive': ['allow', run(commit, { cwd: mkRepo({ staged: { '.env': 'A=1\n' } }) })],
    'protected-branch': ['allow', run(commit, { cwd: mkRepo({ branch: 'main' }) })],
    'unapproved-work': ['deny', run(commit, { approved: null })],
    'title-approval': ['would-deny', (rule) => titleSend({ command: allowLine(rule, 'the owner said so', commit) })], // it asks for quoted words and only records
    'unreadable-message': ['allow', run('git commit -F -')],
    'private-terms-missing': ['info', run(commit)],
    'missing-folder': ['allow', run('cd <R>/new-dir && git commit -m "feat: x"')],
    account: ['deny', (rule) => accSend(allowLine(rule, 'the owner said so', COMMIT), { cwd: place(`${ACC}/words/app`, OTHER_ADDRESS) })],
    lane: ['allow', (rule) => laneSend([READ], { extra: { tool_input: { command: allowLine(rule, 'the owner said so', commit) } } })],
  };
  const named = /const NAMES = \[([\s\S]*?)\];/.exec(fs.readFileSync(guard, 'utf8'))[1].match(/[a-z][a-z-]+/g);
  assert.deepEqual([...Object.keys(OTHERS), ...OWNER_CASES.map(([rule]) => rule)].sort(), [...named, 'worker-role', 'account', 'lane'].sort(), 'every rule of the guard is listed');
  const cases = Object.entries(OTHERS);
  const results = await pool(cases, ([rule, [, call]]) => call(rule));
  cases.forEach(([rule, [answer]], i) => {
    if (answer === 'deny') assert.equal(problem(results[i], 'deny', rule), '', rule);
    else assert.deepEqual([results[i].status, results[i].stdout, rowsOf(results[i], rule)], [0, '', [answer]], rule);
  });
});

test('owner words: a quoted allow line passes the repeat limit and the ceiling, one with no quotes does not', async () => {
  for (const [rule, command, opts] of OWNER_CASES) {
    for (const [state, braked] of [[{ denies: 10, hits: { [`commit-guard|main|${rule}`]: 10 } }, 'deny'], [{ denies: 25, hits: {} }, 'ask']]) {
      const at = (reason) => {
        const home = fs.mkdtempSync(path.join(root, 'home-'));
        fs.mkdirSync(path.join(home, 'state'));
        fs.writeFileSync(path.join(home, 'state', `guards-s${n + 1}.json`), JSON.stringify(state)); // send names its session s<n + 1>
        return send(allowLine(rule, reason, command), { ...opts, home });
      };
      const quoted = await at('the owner said "go on"');
      assert.deepEqual([quoted.status, quoted.stdout, rowsOf(quoted, rule)], [0, '', ['allow']], `${rule} ${braked}`);
      for (const reason of ['the owner said so', '"<owner words>"']) {
        assert.equal(problem(await at(reason), braked, rule), '', `${rule} ${braked} ${reason}`);
      }
    }
  }
});

test('owner words: the refusal of unapproved-work shows the quoted form, and its quoted line still meets the limit of refusals', async () => {
  const commit = 'git commit -m "feat: x"';
  const home = fs.mkdtempSync(path.join(root, 'home-'));
  const call = (line) => send('', { home, approved: null, raw: { hook_event_name: 'PreToolUse', session_id: 'brake', cwd: REPO, tool_name: 'Bash', tool_input: { command: line } } });
  const first = await call(commit);
  assert.equal(problem(first, 'deny', 'unapproved-work'), '');
  assert.ok(first.decision.permissionDecisionReason.includes('# kaizen-allow unapproved-work: "<owner words>"'));
  assert.doesNotMatch(first.decision.permissionDecisionReason, /<reason>/);
  await call(commit);
  const third = await call(allowLine('unapproved-work', 'the owner said "go on"', commit));
  assert.equal(problem(third, 'deny', 'unapproved-work'), '');
  assert.match(third.decision.permissionDecisionReason, /unapproved-work 3 or more times/);
});

// ---- an approval that is only a title, in a session that named an item ----
const DANGER = fileURLToPath(new URL('../danger-guard/danger-guard.mjs', import.meta.url));
const TEMPS = fwd(path.join(root, 'temps')); // the temp folder as the guard sees it: the item hook keeps the state of a session there
const stateFile = (session) => path.join(TEMPS, 'claude-item-context', `${session}.json`);
const nameItem = (session, text) => { fs.mkdirSync(path.dirname(stateFile(session)), { recursive: true }); fs.writeFileSync(stateFile(session), text); };
const TITLE = 'Rework the export figures';
const PLAN = `${fwd(root)}/items/Export-PLAN.md`;
const ITEM = '{"042":"hash"}';
let titled = 0;
// A commit on an approved branch, in a session whose state file holds `state` (null: no file).
const titleSend = ({ session = `title${++titled}`, state = ITEM, plans = [TITLE], command = 'git commit -m "feat: x"', tool = 'Bash', extra, ...opts } = {}) => {
  if (state !== null) nameItem(session, state);
  return send('', {
    approved: plans.map((plan) => ({ repo: REPO, branch: 'feat/x', plan, until: '2999-12-31' })),
    env: { TEMP: TEMPS, TMP: TEMPS, TMPDIR: TEMPS },
    ...opts,
    raw: { hook_event_name: 'PreToolUse', session_id: session, cwd: REPO, tool_name: tool, tool_input: { command }, ...extra },
  });
};
const titleRows = (r) => r.log.filter((l) => l.rule === 'title-approval').map((l) => l.verdict);
const answered = (r) => [r.status, r.stdout, titleRows(r)];
const RECORDED = [0, '', ['would-deny']];
const NOTHING = [0, '', []];
const homeWith = (guards) => {
  const home = fs.mkdtempSync(path.join(root, 'home-'));
  fs.writeFileSync(path.join(home, 'guards.json'), JSON.stringify({ guards }));
  return home;
};

test('title of an item: a commit approved with a title only is recorded as would-deny and passes, in both shells', async () => {
  for (const tool of ['Bash', 'PowerShell']) {
    // neither a relative .md nor an absolute path of another kind is a plan file
    for (const plan of [TITLE, 'docs/Export-PLAN.md', `${fwd(root)}/items/Export-PLAN.txt`]) {
      assert.deepEqual(answered(await titleSend({ tool, plans: [plan] })), RECORDED, `${tool}: ${plan}`);
    }
  }
  // the text is fixed words, shown here by setting the rule to enforce: no title, no path, no item id
  const r = await titleSend({ plans: ['docs/Export-PLAN.md'], mode: 'keep', home: homeWith({ 'commit-guard': { mode: 'log', rules: { 'title-approval': 'enforce' } } }) });
  assert.equal(problem(r, 'deny', 'title-approval'), '');
  const text = r.decision.permissionDecisionReason;
  for (const part of ['is only a title', 'an item approves its plan file', 'tools/approve-work/approve-work.mjs', '--plan <plan file>', '--quote "<owner words>"']) assert.ok(text.includes(part), `${part}: ${text}`);
  const row = r.log.find((l) => l.rule === 'title-approval');
  for (const hidden of ['Export', '042']) assert.ok(!text.includes(hidden) && !row.reason.includes(hidden), `${hidden}: ${text}`);
});

test('title of an item: a plan file is not recorded, nor a title beside a plan file', async () => {
  assert.deepEqual(answered(await titleSend()), RECORDED, 'control');
  const files = [PLAN, '//wsl.localhost/Ubuntu/home/me/items/Export-PLAN.md', `${fwd(root)}/items/EXPORT-PLAN.MD`,
    ...(process.platform === 'win32' ? [PLAN.replace(/\//g, '\\')] : [])];
  for (const file of files) assert.deepEqual(answered(await titleSend({ plans: [file] })), NOTHING, file);
  for (const plans of [[TITLE, PLAN], [PLAN, TITLE]]) assert.deepEqual(answered(await titleSend({ plans })), NOTHING, String(plans));
});

test('title of an item: a session with no item is not recorded, nor a subagent', async () => {
  assert.deepEqual(answered(await titleSend()), RECORDED, 'control');
  for (const state of [null, '{}']) assert.deepEqual(answered(await titleSend({ state })), NOTHING, String(state));
  assert.deepEqual(answered(await titleSend({ extra: { agent_id: 'a1', agent_type: 'worker' } })), NOTHING, 'subagent');
});

test('title of an item: a bad state file is no item, and the commit is answered as today', async () => {
  assert.deepEqual(answered(await titleSend()), RECORDED, 'control');
  fs.mkdirSync(stateFile('title-folder'), { recursive: true });
  for (const [label, opts] of [
    ['a folder', { session: 'title-folder', state: null }],
    ['empty', { state: '' }],
    ['broken JSON', { state: '{"042":' }],
    ['a list', { state: '["042"]' }],
    ['over 64 KB', { state: JSON.stringify({ '042': 'x'.repeat(64 * 1024) }) }],
    ['missing', { state: null }],
  ]) {
    const r = await titleSend(opts);
    // the two rows are those of any commit in a new guard home, with no list of private terms and no account map
    assert.deepEqual([r.status, r.stderr, r.stdout, r.log.map((l) => `${l.rule} ${l.verdict}`)], [0, '', '', ['private-terms-missing info', 'account info']], label);
  }
});

test('title of an item: 21 such commits leave an enforced refusal a refusal, and its allow line with quoted words is taken', async () => {
  // commit-guard in log mode, as installed: a rule that did not record first would count toward the ceiling of the session
  const home = homeWith({ 'commit-guard': { mode: 'log' }, 'danger-guard': { mode: 'enforce' } });
  const session = 'title-many';
  let last;
  for (let i = 0; i < 21; i++) last = await titleSend({ session, home, mode: 'keep' });
  assert.deepEqual([last.status, last.stdout, titleRows(last)], [0, '', Array(21).fill('would-deny')]);
  const danger = (command) => spawnSync(process.execPath, [DANGER], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: session, cwd: REPO, tool_name: 'Bash', tool_input: { command } }),
    env: { ...process.env, KAIZEN_GUARD_HOME: home, KAIZEN_GUARD_TEST: '1', KAIZEN_GUARD_TEMP_ROOT: SYS },
    encoding: 'utf8',
  });
  const refused = danger('git reset --hard');
  assert.equal(refused.status, 0, refused.stderr);
  assert.equal(JSON.parse(refused.stdout).hookSpecificOutput.permissionDecision, 'deny');
  const taken = danger(allowLine('reset-hard', 'the owner said "throwaway work"', 'git reset --hard'));
  assert.deepEqual([taken.status, taken.stdout], [0, ''], taken.stderr);
});

test('title of an item: the recorded row says how to approve the plan file', async () => {
  const row = (await titleSend()).log.find((l) => l.rule === 'title-approval');
  assert.match(row.reason, /approve-work.*--plan/);
  assert.match(row.reason, /add --plan <plan file>.*--quote/);
});

test('title of an item: its allow line is taken only with quoted words, and does not pass the limit of refusals', async () => {
  const commit = 'git commit -m "feat: x"';
  const line = (reason) => allowLine('title-approval', reason, commit);
  const quoted = line('the owner said "keep the title"');
  for (const reason of ['the owner said so', '"<owner words>"']) assert.deepEqual(answered(await titleSend({ command: line(reason) })), RECORDED, reason);
  assert.deepEqual(answered(await titleSend({ command: quoted })), [0, '', ['allow']]);
  const enforced = () => homeWith({ 'commit-guard': { mode: 'log', rules: { 'title-approval': 'enforce' } } });
  const refused = await titleSend({ mode: 'keep', home: enforced() });
  assert.equal(problem(refused, 'deny', 'title-approval'), '');
  const text = refused.decision.permissionDecisionReason;
  assert.ok(text.includes('# kaizen-allow title-approval: "<owner words>"'), text);
  assert.doesNotMatch(text, /<reason>/);
  const home = enforced();
  fs.mkdirSync(path.join(home, 'state'), { recursive: true });
  fs.writeFileSync(path.join(home, 'state', 'guards-title-limit.json'), JSON.stringify({ denies: 10, hits: { 'commit-guard|main|title-approval': 10 } }));
  const braked = await titleSend({ session: 'title-limit', command: quoted, mode: 'keep', home });
  assert.equal(problem(braked, 'deny', 'title-approval'), '');
  assert.match(braked.decision.permissionDecisionReason, /title-approval 3 or more times/);
});

test('title of an item: a damaged until beside a live entry does not stop the commit', async () => {
  const entry = { repo: REPO, branch: 'feat/x', plan: PLAN, until: '2999-12-31' };
  const r = await titleSend({ approved: [entry, { ...entry, until: { toString: 1, valueOf: 1 } }] });
  assert.deepEqual(answered(r), NOTHING, r.stderr);
});

const LIVE = '2999-12-31';
const WITH_TITLE = { repo: REPO, branch: 'feat/x', plan: TITLE, until: LIVE };

test('title of an item: a plan file whose entry is expired, or is of another branch or repository, does not stand for the live title', async () => {
  for (const [label, other] of [
    ['expired', { repo: REPO, branch: 'feat/x', plan: PLAN, until: '2000-01-01' }],
    ['another branch', { repo: REPO, branch: 'feat/y', plan: PLAN, until: LIVE }],
    ['another repository', { repo: BAD, branch: 'feat/x', plan: PLAN, until: LIVE }],
  ]) {
    for (const approved of [[WITH_TITLE, other], [other, WITH_TITLE]]) assert.deepEqual(answered(await titleSend({ approved })), RECORDED, label);
  }
});

test('title of an item: with no live approval only unapproved-work speaks', async () => {
  for (const approved of [null, [], [{ ...WITH_TITLE, until: '2000-01-01' }], [{ ...WITH_TITLE, branch: 'feat/y' }]]) {
    const r = await titleSend({ approved });
    assert.equal(problem(r, 'deny', 'unapproved-work'), '');
    assert.deepEqual(titleRows(r), [], JSON.stringify(approved));
  }
});

test('title of an item: an entry with no plan text is a title and breaks nothing', async () => {
  for (const plan of [undefined, null, 7, '']) assert.deepEqual(answered(await titleSend({ plans: [plan] })), RECORDED, String(plan));
});

test('title of an item: a path that holds .md but does not end in it is a title', async () => {
  for (const plan of [`${PLAN}.bak`, `${PLAN} second part`]) assert.deepEqual(answered(await titleSend({ plans: [plan] })), RECORDED, plan);
});

test('title of an item: the second commit of a line is judged by its own approval', async () => {
  const approved = [{ repo: BAD, branch: 'feat/x', plan: PLAN, until: LIVE }, WITH_TITLE];
  const one = (repo) => `git -C ${q(repo)} commit -m "feat: x"`;
  assert.deepEqual(answered(await titleSend({ approved, command: one(BAD) })), NOTHING);
  assert.deepEqual(answered(await titleSend({ approved, command: `${one(BAD)} && ${one(REPO)}` })), RECORDED);
});

test('title of an item: a repository inside WSL is judged by the form of its approval too', async () => {
  const session = 'title-wsl';
  nameItem(session, ITEM);
  const go = (plan) => wslSend('', { approved: [{ repo: unc(REPO), branch: 'feat/x', plan, until: LIVE }], env: { TEMP: TEMPS, TMP: TEMPS, TMPDIR: TEMPS },
    raw: { hook_event_name: 'PreToolUse', session_id: session, cwd: REPO, tool_name: 'Bash', tool_input: { command: `${WSL} -C ${lx(REPO)} commit -m "feat: x"` } } });
  assert.deepEqual(answered(await go(TITLE)), RECORDED);
  assert.deepEqual(answered(await go('//wsl.localhost/Ubuntu/home/me/items/Export-PLAN.md')), NOTHING);
});

test('title of an item: the file the item hook writes is the one the guard reads', async () => {
  const items = path.join(root, 'title-items');
  fs.mkdirSync(path.join(items, '042 - Sample'), { recursive: true });
  const hook = fileURLToPath(new URL('../item-context/item-context.mjs', import.meta.url));
  const session = 'title/real session';
  const r = spawnSync(process.execPath, [hook], { input: JSON.stringify({ session_id: session, prompt: 'status of 042' }), encoding: 'utf8',
    env: { ...process.env, TEMP: TEMPS, TMP: TEMPS, TMPDIR: TEMPS, KAIZEN_ITEMS_ROOT: items } });
  assert.deepEqual([r.status, r.stdout !== ''], [0, true], r.stderr);
  assert.deepEqual(answered(await titleSend({ session, state: null })), RECORDED);
});
