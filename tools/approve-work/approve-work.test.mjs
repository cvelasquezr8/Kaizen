// Every test uses throwaway repositories and a scratch guard home under the system temp folder; the real profile is never read
// or written, and the real wsl is never started (a fake one stands for it).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withLock } from '../memcheck/ramqueue.mjs';

const tool = fileURLToPath(new URL('./approve-work.mjs', import.meta.url));
const guard = fileURLToPath(new URL('../../hooks/commit-guard/commit-guard.mjs', import.meta.url));
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-approve-work-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const fwd = (p) => p.replace(/\\/g, '/');
const DAY = 24 * 60 * 60 * 1000;
let made = 0;
const fresh = (name) => { const d = fwd(path.join(root, `${name}${++made}`)); fs.mkdirSync(d, { recursive: true }); return d; };

// The host session must not leak its own profile or role into the processes under test.
const cleanEnv = (extra = {}) => {
  const env = { ...process.env };
  for (const k of ['KAIZEN_ROLE', 'KAIZEN_PANE', 'CLAUDE_CONFIG_DIR', 'KAIZEN_GUARD_HOME', 'KAIZEN_GUARD_TEST', 'KAIZEN_GUARD_WSL', 'KAIZEN_ITEMS_ROOT', 'KAIZEN_JUDGE_HOME']) delete env[k];
  return { ...env, ...extra };
};

const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'core.fsmonitor=false', '-c', 'user.name=x', '-c', 'user.email=x', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const mkRepo = (branch = 'main') => {
  const repo = fresh('repo');
  git(repo, 'init', '-q', '-b', branch);
  fs.writeFileSync(`${repo}/a.txt`, 'one\n');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-q', '-m', 'chore: init');
  return repo;
};
const mkWorktree = (repo, branch) => {
  const dir = fwd(path.join(root, `wt${++made}`));
  git(repo, 'worktree', 'add', '-q', '-b', branch, dir);
  return dir;
};

const listFile = (home) => path.join(home, 'state', 'approved-work.json');
const entries = (home) => JSON.parse(fs.readFileSync(listFile(home), 'utf8'));
const seed = (home, content) => {
  fs.mkdirSync(path.dirname(listFile(home)), { recursive: true });
  fs.writeFileSync(listFile(home), typeof content === 'string' ? content : JSON.stringify(content));
};

const result = (r) => ({ status: r.status, out: r.stdout, err: r.stderr });
const run = (home, args, env = {}) => result(spawnSync(process.execPath, [tool, ...args], { encoding: 'utf8', cwd: root, env: cleanEnv({ KAIZEN_GUARD_HOME: home, ...env }) }));
const runAsync = (home, args, env = {}) => new Promise((resolve) => {
  const p = spawn(process.execPath, [tool, ...args], { cwd: root, env: cleanEnv({ KAIZEN_GUARD_HOME: home, ...env }) });
  let out = '';
  let err = '';
  p.stdout.on('data', (d) => { out += d; });
  p.stderr.on('data', (d) => { err += d; });
  p.on('close', (status) => resolve({ status, out, err }));
});
const add = (home, repo, more = [], env = {}) => run(home, ['add', '--repo', repo, '--plan', 'plan.md', '--quote', 'go ahead', ...more], env);
const ok = (r) => assert.equal(r.status, 0, r.err || r.out);
const oneLine = (r, status, pattern) => {
  assert.equal(r.status, status, `${r.out}${r.err}`);
  assert.equal(r.err.trim().split('\n').length, 1, r.err);
  assert.match(r.err, pattern);
};

// Feeds commit-guard a commit command as hook input, in enforce mode. '' is no finding at all.
let session = 0;
const guardSays = (home, command, cwd, env = {}) => {
  fs.writeFileSync(path.join(home, 'guards.json'), JSON.stringify({ guards: { 'commit-guard': { mode: 'enforce' } } }));
  fs.writeFileSync(path.join(home, 'private-terms.txt'), '');
  const input = { hook_event_name: 'PreToolUse', session_id: `s${++session}`, cwd, tool_name: 'Bash', tool_input: { command } };
  const r = spawnSync(process.execPath, [guard], { input: JSON.stringify(input), encoding: 'utf8', env: cleanEnv({ KAIZEN_GUARD_HOME: home, ...env }) });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason : '';
};
const commit = (home, cwd) => guardSays(home, 'git commit -m "feat: x"', cwd);
const UNAPPROVED = /The main thread may not commit here/;

test('an added entry silences unapproved-work for that worktree and branch only', () => {
  const home = fresh('home');
  const repo = mkRepo();
  const one = mkWorktree(repo, 'feat/one');
  const two = mkWorktree(repo, 'feat/two');
  assert.match(commit(home, one), UNAPPROVED, 'before add');
  ok(add(home, one));
  assert.equal(commit(home, one), '', 'the added worktree and branch');
  assert.match(commit(home, two), UNAPPROVED, 'another worktree of the same repository');
  git(one, 'checkout', '-q', '-b', 'feat/other');
  assert.match(commit(home, one), UNAPPROVED, 'another branch in the added worktree');
});

test('add stores the top and branch git reports, the plan, the owner quote and both times, for 7 days by default', () => {
  const home = fresh('home');
  const repo = mkRepo('feat/x');
  fs.mkdirSync(`${repo}/sub/deeper`, { recursive: true });
  const before = Date.now();
  ok(add(home, `${repo}/sub/deeper`));
  const list = entries(home);
  assert.equal(list.length, 1);
  const [e] = list;
  assert.deepEqual(Object.keys(e).sort(), ['added', 'branch', 'plan', 'quote', 'repo', 'until']);
  assert.equal(e.repo, git(repo, 'rev-parse', '--show-toplevel'));
  assert.equal(e.branch, 'feat/x');
  assert.equal(e.plan, 'plan.md');
  assert.equal(e.quote, 'go ahead');
  assert.ok(Date.parse(e.added) >= before && Date.parse(e.added) <= Date.now());
  assert.equal(Date.parse(e.until) - Date.parse(e.added), 7 * DAY);
});

test('--days sets the life of an entry, from 1 to 30', () => {
  const home = fresh('home');
  const repo = mkRepo('feat/x');
  for (const days of [1, 30]) {
    ok(add(home, repo, ['--days', String(days)]));
    const [e] = entries(home);
    assert.equal(Date.parse(e.until) - Date.parse(e.added), days * DAY);
  }
  for (const days of ['0', '31', '1.5', '-1', 'week', '']) {
    const r = add(home, repo, [`--days=${days}`]);
    assert.equal(r.status, 2, `--days ${days}: ${r.out}${r.err}`);
    assert.equal(Date.parse(entries(home)[0].until) - Date.parse(entries(home)[0].added), 30 * DAY, 'nothing was written');
  }
});

test('add refuses main, master, developer, develop and a detached HEAD, and writes nothing', () => {
  const home = fresh('home');
  for (const branch of ['main', 'master', 'developer', 'develop']) oneLine(add(home, mkRepo(branch)), 1, new RegExp(`\\b${branch}\\b`));
  const detached = mkRepo('feat/x');
  git(detached, 'checkout', '-q', '--detach');
  oneLine(add(home, detached), 1, /detached/);
  assert.ok(!fs.existsSync(listFile(home)));
});

test('add fails on a folder that is not a repository or does not exist, and writes nothing', () => {
  const home = fresh('home');
  oneLine(add(home, fresh('plain'), [], { GIT_CEILING_DIRECTORIES: fwd(root) }), 1, /git/);
  oneLine(add(home, `${fwd(root)}/nowhere`), 1, /git|folder/);
  assert.ok(!fs.existsSync(listFile(home)));
});

test('add reads the folder given, not the repository a GIT_DIR in the environment names', () => {
  const home = fresh('home');
  const repo = mkRepo('feat/x');
  const other = mkRepo('feat/other');
  ok(add(home, repo, [], { GIT_DIR: `${other}/.git`, GIT_WORK_TREE: other }));
  assert.deepEqual([entries(home)[0].repo, entries(home)[0].branch], [git(repo, 'rev-parse', '--show-toplevel'), 'feat/x']);
});

test('add needs --repo, --plan and a non-empty --quote; unknown commands and options are usage errors', () => {
  const home = fresh('home');
  const repo = mkRepo('feat/x');
  for (const args of [
    ['add', '--plan', 'p', '--quote', 'go'], ['add', '--repo', repo, '--quote', 'go'], ['add', '--repo', repo, '--plan', 'p'],
    ['add', '--repo', repo, '--plan', 'p', '--quote', '   '], ['add', '--repo', repo, '--plan', ' ', '--quote', 'go'],
    ['add', '--repo', repo, '--plan', 'p', '--quote', 'go', '--branch', 'feat/typed'], [], ['approve'],
    ['remove', '--repo', repo], ['remove', '--branch', 'feat/x'], ['list', '--repo', repo],
  ]) {
    const r = run(home, args);
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.out}${r.err}`);
    assert.match(r.err, /usage:/, args.join(' '));
  }
  assert.ok(!fs.existsSync(listFile(home)));
});

test('a list that cannot be parsed is left exactly as it is, and every command exits 1 with one line', () => {
  const home = fresh('home');
  const repo = mkRepo('feat/x');
  for (const content of ['[{"repo": ', '{"repo": "x"}', 'null', '']) {
    seed(home, content);
    for (const r of [add(home, repo), run(home, ['remove', '--repo', repo, '--branch', 'feat/x']), run(home, ['list'])]) {
      oneLine(r, 1, /approved-work\.json/);
      assert.equal(fs.readFileSync(listFile(home), 'utf8'), content);
    }
  }
});

test('add drops expired entries, keeps live ones and replaces the entry of the same repository and branch', () => {
  const home = fresh('home');
  const repo = mkRepo('feat/x');
  const top = git(repo, 'rev-parse', '--show-toplevel');
  const keep = [
    { repo: `${fwd(root)}/elsewhere`, branch: 'feat/x', plan: 'p', until: '2999-12-31' },
    { repo: top, branch: 'feat/y', plan: 'p', until: new Date(Date.now() + DAY).toISOString() },
    { repo: '//wsl.localhost/Ubuntu/home/me/app', branch: 'feat/x', plan: 'p', until: '2999-12-31' },
  ];
  seed(home, [
    ...keep,
    { repo: `${fwd(root)}/old-day`, branch: 'feat/z', plan: 'p', until: '2000-01-01' },
    { repo: `${fwd(root)}/old-time`, branch: 'feat/z', plan: 'p', until: new Date(Date.now() - 1000).toISOString() },
    { repo: `${fwd(root)}/no-until`, branch: 'feat/z', plan: 'p' },
    { repo: top.replace(/\//g, path.sep) + path.sep, branch: 'feat/x', plan: 'first', until: '2999-12-31' },
  ]);
  ok(add(home, repo));
  const list = entries(home);
  assert.deepEqual(list.slice(0, -1), keep);
  assert.deepEqual([list.at(-1).repo, list.at(-1).branch, list.at(-1).plan], [top, 'feat/x', 'plan.md']);
});

test('two add at the same time keep both entries', async () => {
  const home = fresh('home');
  const repo = mkRepo();
  const trees = Array.from({ length: 6 }, (_, i) => mkWorktree(repo, `feat/par-${made}-${i}`));
  const results = await Promise.all(trees.map((t) => runAsync(home, ['add', '--repo', t, '--plan', 'p', '--quote', 'go'])));
  results.forEach(ok);
  assert.equal(entries(home).length, trees.length);
});

test('a write waits for the lock: nothing is written while another writer holds it, and nothing is lost afterwards', async () => {
  const home = fresh('home');
  const repo = mkRepo('feat/x');
  const other = { repo: `${fwd(root)}/other`, branch: 'feat/o', plan: 'p', until: '2999-12-31' };
  let pending;
  withLock(path.join(home, 'state', 'approve-work'), () => {
    pending = runAsync(home, ['add', '--repo', repo, '--plan', 'p', '--quote', 'go']);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1200);
    assert.ok(!fs.existsSync(listFile(home)), 'the add did not write under a held lock');
    seed(home, [other]);
  });
  ok(await pending);
  assert.equal(entries(home).length, 2);
});

test('remove takes out the entry of that repository and branch only, and says so when there is none', () => {
  const home = fresh('home');
  const repo = mkRepo();
  const one = mkWorktree(repo, 'feat/r1');
  const two = mkWorktree(repo, 'feat/r2');
  ok(add(home, one));
  ok(add(home, two));
  const before = fs.readFileSync(listFile(home), 'utf8');
  oneLine(run(home, ['remove', '--repo', one, '--branch', 'feat/r2']), 1, /no entry/);
  assert.equal(fs.readFileSync(listFile(home), 'utf8'), before);
  fs.rmSync(one, { recursive: true, force: true }); // a landed worktree may be gone already
  ok(run(home, ['remove', '--repo', one.replace(/\//g, path.sep), '--branch', 'feat/r1']));
  assert.deepEqual(entries(home).map((e) => e.branch), ['feat/r2']);
  assert.equal(commit(home, two), '');
  ok(run(home, ['remove', '--repo', two, '--branch', 'feat/r2']));
  assert.deepEqual(entries(home), []);
  assert.match(commit(home, two), UNAPPROVED);
});

test('remove without a list says there is no entry and creates none', () => {
  const home = fresh('home');
  oneLine(run(home, ['remove', '--repo', fwd(root), '--branch', 'feat/x']), 1, /no entry/);
  assert.ok(!fs.existsSync(listFile(home)));
});

test('list prints one line per entry, marks the expired ones and changes nothing', () => {
  const home = fresh('home');
  let r = run(home, ['list']);
  ok(r);
  assert.match(r.out, /no entries/);
  assert.ok(!fs.existsSync(listFile(home)));
  seed(home, [
    { repo: 'C:/work/app', branch: 'feat/a', plan: 'plans/a.md', quote: 'yes\ngo', until: '2999-12-31', added: '2030-01-01T00:00:00.000Z' },
    { repo: '//wsl.localhost/Ubuntu/home/me/app', branch: 'feat/b', plan: 'b', until: '2000-01-01' },
  ]);
  const before = fs.readFileSync(listFile(home), 'utf8');
  r = run(home, ['list']);
  ok(r);
  const lines = r.out.trim().split('\n');
  assert.equal(lines.length, 2, r.out);
  for (const part of ['C:/work/app', 'feat/a', 'plans/a.md', '2999-12-31', 'yes\\ngo']) assert.ok(lines[0].includes(part), `${part} in ${lines[0]}`);
  assert.ok(!/expired/.test(lines[0]));
  for (const part of ['//wsl.localhost/Ubuntu/home/me/app', 'feat/b', 'expired']) assert.ok(lines[1].includes(part), `${part} in ${lines[1]}`);
  assert.equal(fs.readFileSync(listFile(home), 'utf8'), before);
});

test('the guard home is KAIZEN_GUARD_HOME, else the kaizen folder of CLAUDE_CONFIG_DIR, else the guard core default', () => {
  const repo = mkRepo('feat/x');
  const [set, config, user] = [fresh('home'), fresh('config'), fresh('user')];
  const args = ['add', '--repo', repo, '--plan', 'p', '--quote', 'go'];
  const spawned = (extra) => result(spawnSync(process.execPath, [tool, ...args], { encoding: 'utf8', env: cleanEnv({ HOME: user, USERPROFILE: user, ...extra }) }));
  ok(spawned({ KAIZEN_GUARD_HOME: set, CLAUDE_CONFIG_DIR: config }));
  assert.ok(fs.existsSync(listFile(set)) && !fs.existsSync(listFile(path.join(config, 'kaizen'))));
  ok(spawned({ CLAUDE_CONFIG_DIR: config }));
  assert.ok(fs.existsSync(listFile(path.join(config, 'kaizen'))) && !fs.existsSync(listFile(path.join(user, '.claude', 'kaizen'))));
  ok(spawned({}));
  assert.ok(fs.existsSync(listFile(path.join(user, '.claude', 'kaizen'))));
});

// The fake wsl reads `-d <distro> --exec <program> <args>`, logs the call, maps each argument that starts with one `/` onto the
// temp root (the "Linux" file system), runs the program and prints its output with the temp root mapped back to `/`.
const wslLog = path.join(root, 'fake-wsl.log');
const fakeWsl = path.join(root, 'fake-wsl.mjs');
const rootRe = fwd(root).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
fs.writeFileSync(fakeWsl, `import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
const args = process.argv.slice(2);
let i = 0;
let distro = null;
if (args[i] === '-d') { distro = args[i + 1]; i += 2; }
if (args[i] !== '--exec') { process.stderr.write('fake wsl: unsupported form'); process.exit(2); }
const argv = args.slice(i + 1);
fs.appendFileSync(${JSON.stringify(wslLog)}, JSON.stringify({ distro, argv }) + '\\n');
const mapped = argv.map((a) => (/^\\/(?!\\/)/.test(a) ? ${JSON.stringify(fwd(root))} + a : a));
const r = spawnSync(mapped[0], mapped.slice(1), { stdio: ['inherit', 'pipe', 'inherit'] });
process.stdout.write((r.stdout ?? Buffer.alloc(0)).toString('utf8').replace(new RegExp(${JSON.stringify(rootRe)}, 'gi'), ''));
process.exit(r.status ?? 1);
`);
const WSL_ENV = { KAIZEN_GUARD_TEST: '1', KAIZEN_GUARD_WSL: fakeWsl };

test('the WSL form reads git inside wsl and writes the entry the guard matches for that distro only', () => {
  const home = fresh('home');
  const repo = mkRepo('feat/x');
  const linux = `/${path.basename(repo)}`;
  fs.mkdirSync(`${repo}/sub`);
  fs.writeFileSync(wslLog, '');
  ok(add(home, `${linux}/sub`, ['--wsl', 'Ubuntu'], WSL_ENV));
  const calls = fs.readFileSync(wslLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(calls.length >= 1 && calls.every((c) => c.distro === 'Ubuntu' && c.argv[0] === 'git'), JSON.stringify(calls));
  assert.equal(entries(home)[0].repo, `//wsl.localhost/Ubuntu${linux}`);
  assert.equal(entries(home)[0].branch, 'feat/x');
  const say = (distro) => guardSays(home, `MSYS_NO_PATHCONV=1 wsl -d ${distro} --exec git -C ${linux} commit -m "feat: x"`, fwd(root), WSL_ENV);
  assert.equal(say('Ubuntu'), '');
  assert.match(say('Debian'), UNAPPROVED);
  ok(run(home, ['remove', '--repo', `\\\\wsl.localhost\\Ubuntu${linux.replace(/\//g, '\\')}`, '--branch', 'feat/x']));
  assert.deepEqual(entries(home), []);
});

test('the WSL form takes an absolute Linux path and a distro name; a WSL share path without --wsl is refused', () => {
  const home = fresh('home');
  for (const [repo, more] of [['relative/dir', ['--wsl', 'Ubuntu']], ['C:/work/app', ['--wsl', 'Ubuntu']], ['/app', ['--wsl=']], ['/app', ['--wsl=--cd']],
    ['//wsl.localhost/Ubuntu/home/me/app', []], ['\\\\wsl$\\Ubuntu\\home\\me\\app', []]]) {
    const r = add(home, repo, more, WSL_ENV);
    assert.equal(r.status, 2, `${repo} ${more}: ${r.out}${r.err}`);
  }
  assert.ok(!fs.existsSync(listFile(home)));
});

test('the liveness trigger map and the root README name the tool', () => {
  const read = (file) => fs.readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
  assert.ok(JSON.parse(read('checks/liveness-triggers.json'))['tool:approve-work'], 'no tool:approve-work entry');
  assert.match(read('README.md').split('\n').find((l) => l.startsWith('| `tools/` |')), /`approve-work`/);
});

test('a protected branch name is refused in any letter case', () => {
  const home = fresh('home');
  for (const branch of ['Main', 'MASTER', 'Developer', 'deVelop']) oneLine(add(home, mkRepo(branch)), 1, new RegExp(`\\b${branch}\\b`));
  assert.ok(!fs.existsSync(listFile(home)));
});

// Answers the git calls with the folder and branch named in the environment: Windows cannot create a folder whose name holds a newline.
const fakeNames = path.join(root, 'fake-names.mjs');
fs.writeFileSync(fakeNames, `const args = process.argv.slice(2);
const { FAKE_TOP: top, FAKE_BRANCH: branch } = process.env;
const out = args.includes('symbolic-ref')
  ? [args.includes('--short') ? branch : 'refs/heads/' + branch]
  : [args.includes('--show-toplevel') ? top : null, args.includes('--abbrev-ref') ? branch : null].filter((v) => v !== null);
process.stdout.write(out.map((v) => v + '\\n').join(''));
`);

test('a repository path or a branch name with a newline or another control character is refused', () => {
  const home = fresh('home');
  for (const [top, branch] of [['/tmp/project\nfeat/x', 'main'], ['/tmp/project\n', 'feat/x'], ['/tmp/pro\tject', 'feat/x'], ['/tmp/project', 'feat/a\nb'], ['/tmp/project', 'feat/a\rb']]) {
    const r = add(home, '/tmp/project', ['--wsl', 'Ubuntu'], { KAIZEN_GUARD_TEST: '1', KAIZEN_GUARD_WSL: fakeNames, FAKE_TOP: top, FAKE_BRANCH: branch });
    oneLine(r, 1, /control character/);
  }
  oneLine(add(home, mkRepo('feat/a\u0085b')), 1, /control character/); // git allows this one in a branch name
  assert.ok(!fs.existsSync(listFile(home)));
});

// git refuses to create some of these names while the short one is ambiguous, so HEAD is pointed at them by their full ref.
const checkoutRef = (repo, ref) => {
  git(repo, 'update-ref', ref, git(repo, 'rev-parse', 'refs/heads/main'));
  git(repo, 'symbolic-ref', 'HEAD', ref);
};

test('main stays refused when a tag main and a branch heads/main make git print a longer name, and so does that branch', () => {
  const home = fresh('home');
  const repo = mkRepo('main');
  git(repo, 'branch', 'heads/main');
  git(repo, 'tag', 'main');
  oneLine(add(home, repo), 1, /\bmain\b/);
  assert.ok(!fs.existsSync(listFile(home)));
  git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/heads/main');
  oneLine(add(home, repo), 1, /heads\/main/);
  assert.ok(!fs.existsSync(listFile(home)));
});

test('a branch literally named after a protected one behind heads/ is refused even with no rival', () => {
  const home = fresh('home');
  for (const name of ['heads/main', 'heads/Develop', 'refs/heads/master', 'heads/heads/developer']) {
    const repo = mkRepo('main');
    checkoutRef(repo, `refs/heads/${name}`);
    git(repo, 'update-ref', '-d', 'refs/heads/main');
    oneLine(add(home, repo), 1, new RegExp(name));
  }
  assert.ok(!fs.existsSync(listFile(home)));
});

test('a branch whose short name another ref shares is refused, whatever core.warnAmbiguousRefs says', () => {
  const home = fresh('home');
  for (const other of ['refs/tags/feat/x', 'refs/feat/x', 'refs/remotes/feat/x']) {
    const repo = mkRepo('feat/x');
    git(repo, 'config', 'core.warnAmbiguousRefs', 'false');
    git(repo, 'update-ref', other, 'HEAD');
    oneLine(add(home, repo), 1, /ambiguous/);
  }
  assert.ok(!fs.existsSync(listFile(home)));
});

test('a HEAD that names a ref outside refs/heads is refused', () => {
  const home = fresh('home');
  const repo = mkRepo('main');
  git(repo, 'update-ref', 'refs/remotes/other/x', 'HEAD');
  git(repo, 'symbolic-ref', 'HEAD', 'refs/remotes/other/x');
  oneLine(add(home, repo), 1, /not on a branch/);
  assert.ok(!fs.existsSync(listFile(home)));
});

test('a branch under heads/ that nothing else claims is still approved under its own name', () => {
  const home = fresh('home');
  const repo = mkRepo('heads/topic');
  ok(add(home, repo));
  assert.equal(entries(home)[0].branch, 'heads/topic');
  assert.equal(commit(home, repo), '');
});

test('add reads a branch that has no commit yet, and refuses one that shares its name with a tag', () => {
  const home = fresh('home');
  const repo = fresh('repo');
  git(repo, 'init', '-q', '-b', 'feat/new');
  ok(add(home, repo));
  assert.equal(entries(home)[0].branch, 'feat/new');
  assert.equal(commit(home, repo), '');
  const main = fresh('repo');
  git(main, 'init', '-q', '-b', 'main');
  oneLine(add(home, main), 1, /\bmain\b/);
  const tagged = mkRepo('main');
  git(tagged, 'tag', 'feat/orphan');
  git(tagged, 'symbolic-ref', 'HEAD', 'refs/heads/feat/orphan');
  oneLine(add(home, tagged), 1, /ambiguous/);
  assert.equal(entries(home).length, 1);
});

test('a WSL entry is matched with its letter case', () => {
  const home = fresh('home');
  const repo = mkRepo('feat/x');
  const linux = `/${path.basename(repo)}`;
  const other = { repo: `//wsl.localhost/Ubuntu${linux.toUpperCase()}`, branch: 'feat/x', plan: 'p', until: '2999-12-31' };
  seed(home, [other]);
  ok(add(home, linux, ['--wsl', 'Ubuntu'], WSL_ENV));
  assert.deepEqual(entries(home).map((e) => e.repo), [other.repo, `//wsl.localhost/Ubuntu${linux}`]);
  const before = fs.readFileSync(listFile(home), 'utf8');
  oneLine(run(home, ['remove', '--repo', `//wsl.localhost/ubuntu${linux}`, '--branch', 'feat/x']), 1, /no entry/);
  assert.equal(fs.readFileSync(listFile(home), 'utf8'), before);
});

test('an element that cannot be read as an entry is never dropped: add and remove leave the file, list marks it', () => {
  const home = fresh('home');
  const repo = mkRepo('feat/x');
  const good = { repo: `${fwd(root)}/elsewhere`, branch: 'feat/x', plan: 'p', until: '2999-12-31' };
  const bad = [
    { ...good, until: '2030-01-0X' }, { ...good, until: 'tomorrow' }, { ...good, until: '7' }, { ...good, until: 7 }, { ...good, until: null },
    { branch: 'feat/x', until: '2999-12-31' }, { repo: good.repo, until: '2999-12-31' }, { ...good, repo: 5 },
    null, 7, 'text', [good],
  ];
  for (const element of bad) {
    seed(home, [good, element]);
    const before = fs.readFileSync(listFile(home), 'utf8');
    for (const r of [add(home, repo), run(home, ['remove', '--repo', good.repo, '--branch', 'feat/x'])]) {
      oneLine(r, 1, /element 2\b/);
      assert.equal(fs.readFileSync(listFile(home), 'utf8'), before, JSON.stringify(element));
    }
    const listed = run(home, ['list']);
    ok(listed);
    const lines = listed.out.trim().split('\n');
    assert.equal(lines.length, 2, listed.out);
    assert.ok(!/unreadable/.test(lines[0]), lines[0]);
    assert.match(lines[1], /^unreadable {2}element 2 /, JSON.stringify(element));
  }
});

// Loaded into the tool process ahead of it, to stall or fail one step of the write.
const hook = (name, code) => {
  const file = path.join(root, name);
  fs.writeFileSync(file, `import fs from 'node:fs';\n${code}`);
  return { NODE_OPTIONS: `--import ${pathToFileURL(file).href}` };
};
const failRename = hook('fail-rename.mjs', `const rename = fs.renameSync;
let left = Number(process.env.RENAME_FAILS);
fs.renameSync = (from, to) => {
  if (String(from).endsWith('.tmp') && left-- > 0) throw Object.assign(new Error('EPERM: the file is busy'), { code: 'EPERM' });
  return rename(from, to);
};
`);
const noTmp = (home) => assert.deepEqual(fs.readdirSync(path.join(home, 'state')).filter((f) => f.endsWith('.tmp')), []);

test('the list is replaced by a renamed temporary file, so a reader of the old one never sees it change', () => {
  const home = fresh('home');
  ok(add(home, mkRepo('feat/x')));
  const before = fs.readFileSync(listFile(home), 'utf8');
  const held = path.join(home, 'held.json');
  fs.linkSync(listFile(home), held); // the same file under a second name: a write in place would show through it
  ok(add(home, mkRepo('feat/y')));
  assert.equal(entries(home).length, 2);
  assert.equal(fs.readFileSync(held, 'utf8'), before);
  noTmp(home);
});

test('a rename refused for a moment is tried again; one that stays refused leaves the list and no temporary file', () => {
  const home = fresh('home');
  ok(add(home, mkRepo('feat/x')));
  ok(add(home, mkRepo('feat/y'), [], { ...failRename, RENAME_FAILS: '2' }));
  assert.equal(entries(home).length, 2);
  const before = fs.readFileSync(listFile(home), 'utf8');
  oneLine(add(home, mkRepo('feat/z'), [], { ...failRename, RENAME_FAILS: '1000' }), 1, /EPERM/);
  assert.equal(fs.readFileSync(listFile(home), 'utf8'), before);
  noTmp(home);
});

test('a writer stalled past the life of its lock writes nothing over what another writer added', async () => {
  const home = fresh('home');
  const [slow, quick] = [mkRepo('feat/slow'), mkRepo('feat/quick')];
  const flags = fresh('flags');
  const stall = hook('stall.mjs', `const write = fs.writeFileSync;
fs.writeFileSync = (file, ...rest) => {
  write(file, ...rest);
  if (!String(file).endsWith('.tmp')) return;
  write(process.env.STALL_FLAGS + '/stalled', '');
  const giveUp = Date.now() + 60000;
  while (!fs.existsSync(process.env.STALL_FLAGS + '/resume') && Date.now() < giveUp) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
};
`);
  const pending = runAsync(home, ['add', '--repo', slow, '--plan', 'p', '--quote', 'go'], { ...stall, STALL_FLAGS: flags });
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  for (let i = 0; i < 600 && !fs.existsSync(`${flags}/stalled`); i++) await pause(50);
  assert.ok(fs.existsSync(`${flags}/stalled`), 'the slow writer reached its write');
  await pause(10500); // the lock counts as stale after 10 s
  const other = add(home, quick);
  fs.writeFileSync(path.join(home, 'state', 'approve-work', 'queue.lock'), 'a third writer'); // it now holds the lock
  fs.writeFileSync(`${flags}/resume`, '');
  const late = await pending;
  ok(other);
  oneLine(late, 1, /lock/);
  assert.deepEqual(entries(home).map((e) => e.branch), ['feat/quick']);
  noTmp(home);
});

test('imported, it runs no command; add and the live entries are what other tools use', () => {
  const home = fresh('home');
  const repo = mkRepo('feat/x');
  seed(home, [
    { repo: '/a', branch: 'old', plan: 'old.md', until: '2000-01-01T00:00:00.000Z' },
    { repo: '/a', branch: 'never', plan: 'never.md' },
    { plan: 'damaged.md' },
    { repo: '/a', branch: 'kept', plan: 'kept.md', until: '2999-01-01' },
  ]);
  const script = fresh('use') + '/use.mjs';
  fs.writeFileSync(script, `import { add, liveEntries } from ${JSON.stringify(pathToFileURL(tool).href)};
console.log(JSON.stringify(liveEntries().map((e) => e.plan)));
fs.writeFileSync(process.env.LIST, '{');
try { liveEntries(); } catch (e) { console.log(e.message); }
`.replace('import {', "import fs from 'node:fs';\nimport {"));
  const r = result(spawnSync(process.execPath, [script, 'list'], { encoding: 'utf8', env: cleanEnv({ KAIZEN_GUARD_HOME: home, LIST: listFile(home) }) }));
  ok(r);
  assert.deepEqual(r.out.split('\n'), ['["kept.md"]', `the approved-work list cannot be read as a list, left as it is: ${path.normalize(listFile(home))}`, '']);
  assert.equal(r.err, '');
  assert.equal(fs.readFileSync(listFile(home), 'utf8'), '{');
});

test('after the audit: add refuses a quote that is still the placeholder, as a usage error that writes nothing', () => {
  const home = fresh('home');
  const repo = mkRepo('feat/x');
  for (const quote of ['<the words of the owner>', '  <owner words>  ', '<>']) {
    const r = run(home, ['add', '--repo', repo, '--plan', 'plan.md', '--quote', quote]);
    assert.equal(r.status, 2, `${quote}: ${r.out}${r.err}`);
    assert.match(r.err, /^approve-work: --quote is still the placeholder: give the words of the owner\n/);
    assert.match(r.err, /usage: approve-work add /);
    assert.equal(r.out, '');
  }
  assert.ok(!fs.existsSync(listFile(home)));
  for (const quote of ['<b> go ahead', 'go ahead <now>', 'a < b > c']) ok(run(home, ['add', '--repo', repo, '--plan', 'plan.md', '--quote', quote]));
  assert.equal(entries(home)[0].quote, 'a < b > c');
});

test('after the audit: the tool started through a link runs its command', () => {
  const home = fresh('home');
  const link = path.join(root, `linked${++made}`);
  fs.symlinkSync(path.dirname(tool), link, 'junction');
  try {
    const r = result(spawnSync(process.execPath, [path.join(link, 'approve-work.mjs'), 'list'], { encoding: 'utf8', env: cleanEnv({ KAIZEN_GUARD_HOME: home }) }));
    ok(r);
    assert.equal(r.out, `no entries: ${listFile(home)}\n`);
  } finally {
    fs.unlinkSync(link);
  }
});

// ---- the approval record: what was approved, kept beside the plan ---------------------------------------------------
const lint = fileURLToPath(new URL('../plan-lint/plan-lint.mjs', import.meta.url));
const ESTIMATE_LINE = 'Estimate: active 10m-20m, wall 30m-40m, 0-100 tokens, $0.00-$1.00 (n=6)';
// A task row of the plan below; `spec` and `risk` keep the plan clean for the gate.
const task = (id, { state = 'pending', detail = 'S1; depends on none; est 30 min; risk high', files = `code/${id.split(' ')[0]}.mjs` } = {}) =>
  `| ${id} | ${state} | \`node --test a.test.mjs\` | \`# fail 0\` | ${files} | ${detail} | 2026-12-15 |`;
// A plan the gate passes: its evidence cites a file of the approved repository and one of the Kaizen folder.
const planText = (rows = [task('T1 Alpha')]) => [
  '# Plan', '', 'Depends on: none', 'Production code: no', 'Shell: Git Bash', ESTIMATE_LINE, '',
  '## Evidence',
  '- E1 VERIFIED (this machine, 2026-12-15): the helper holds the rule (`code/in-repo.mjs:1`, `kit/in-root.mjs:1`).', '',
  '## Specs', '- S1 Rule one. Validator: T1. Boundary: edge case. Negative: bad input fails.', '',
  '## Tasks', '',
  '| Task | State | Validator | Expected | Files | Detail | Updated |',
  '| --- | --- | --- | --- | --- | --- | --- |',
  ...rows, '',
  '## Final review',
  '| Task | State | Validator | Expected | Detail | Updated |',
  '| --- | --- | --- | --- | --- | --- |',
  '| A1 Audit | pending | `node check.mjs` | `AUDIT OK` | est 20 min | 2026-12-15 |', '',
  '## Risks',
  '- R1 Misclassification: a good plan is flagged. Answer: one case per rule.',
  '- R2 Incomplete enforcement: the gate can be skipped. Answer: the method makes it a step.',
  '- R3 Rollback (T1, T2, T3): a bad change ships. Answer: revert it. Rollback: git revert. Installed state: none.', '',
  '## Log', '- L1 2026-12-15 start.', '',
].join('\n');

// A repository on a feature branch and a Kaizen folder of this test, each with the file the evidence cites.
function recordWorld() {
  const repo = mkRepo('feat/x');
  const kit = fresh('kit');
  for (const file of [`${repo}/code/in-repo.mjs`, `${kit}/kit/in-root.mjs`]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'export {};\n');
  }
  const home = fresh('home');
  const env = cleanEnv({ KAIZEN_GUARD_HOME: home, KAIZEN_ROOT: kit });
  const runIn = (script, args, cwd) => result(spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env, cwd }));
  const planAt = (text, name = 'PLAN.md', dir = fresh('item')) => { fs.writeFileSync(`${dir}/${name}`, text); return `${dir}/${name}`; };
  return {
    repo, kit, home, planAt,
    approve: (plan, { quote = 'go ahead', cwd = root, on = repo } = {}) => runIn(tool, ['add', '--repo', on, '--plan', plan, '--quote', quote], cwd),
    records: (args = [], cwd = root) => runIn(tool, ['list', '--records', ...args], cwd),
    lint: (args) => runIn(lint, args, root),
  };
}
const recordOf = (plan) => `${plan.replace(/\.md$/, '')}.approval.json`;
const readRecord = (plan) => JSON.parse(fs.readFileSync(recordOf(plan), 'utf8'));
const written = (dir) => fs.readdirSync(dir).filter((n) => n.endsWith('.approval.json'));
const digestSaid = (w, plan) => w.lint(['--digest', plan]).out.trim();

test('approval record: add writes beside the plan its digest, the words, the gate answer, the estimate and the waves', () => {
  const w = recordWorld();
  const plan = w.planAt(planText().replace(ESTIMATE_LINE, `<!--\nEstimate: an older one\n-->\n${ESTIMATE_LINE}`));
  // The plan is given relative to the folder the command runs in.
  const r = w.approve('PLAN.md', { cwd: path.dirname(plan) });
  ok(r);
  assert.equal(r.err, '');
  const [e] = entries(w.home);
  assert.equal(e.plan, plan);
  assert.deepEqual(r.out.split('\n'), [`APPROVED feat/x in ${e.repo} until ${e.until}`, `record: ${recordOf(plan)}`, '']);
  assert.deepEqual(readRecord(plan), {
    plan, digest: digestSaid(w, plan), approved: e.added, quote: 'go ahead',
    gate: { status: 'PASS', findings: [] },
    estimate: { line: ESTIMATE_LINE, minutes: 50 },
    waves: null,
  });
  // Twelve rows with no estimate: the gate says what the command says, the record keeps its first ten lines.
  const rows = Array.from({ length: 12 }, (_, i) => task(`T${i + 1} Row`, { state: 'done', detail: 'S1; depends on none; risk high' }));
  const bad = w.planAt(planText(rows).replace(`${ESTIMATE_LINE}\n`, '').replace('## Specs', `${ESTIMATE_LINE}\n\n## Specs`));
  ok(w.approve(bad));
  const command = w.lint(['--gate', '--repo', entries(w.home)[0].repo, '--repo', w.kit, bad]);
  const lines = command.out.split('\n').filter((l) => l.startsWith(`${bad}:`) && /^:\d+: /.test(l.slice(bad.length)));
  assert.ok(command.status === 1 && lines.length > 10, command.out);
  assert.deepEqual(readRecord(bad).gate, { status: 'FAIL', findings: lines.slice(0, 10) });
  assert.ok(!lines.some((l) => l.includes('bad-locator')), 'both repositories are searched');
  assert.deepEqual(readRecord(bad).estimate, { line: null, minutes: null });
});

test('approval record: a title, and a plan file with no task table, get no record', () => {
  const w = recordWorld();
  const dir = fresh('item');
  const r = w.approve('the board fix', { cwd: dir });
  ok(r);
  assert.equal(r.err, '');
  assert.deepEqual(r.out.split('\n').length, 2, r.out);
  assert.equal(entries(w.home)[0].plan, 'the board fix');
  assert.deepEqual(written(dir), []);
  const note = w.planAt('# Note\n\n## Tasks\n\n- fix it\n', 'NOTE.md', dir);
  const none = w.approve(note);
  oneLine(none, 0, /NOTE\.md has no task table/);
  assert.equal(none.out.split('\n').length, 2, none.out);
  assert.equal(entries(w.home)[0].plan, note);
  assert.deepEqual(written(dir), []);
});

test('approval record: a value that ends in .md and is no file is said in one line and taken as a title', () => {
  const w = recordWorld();
  const dir = fresh('item');
  const r = w.approve('gone/PLAN.md', { cwd: dir });
  oneLine(r, 0, /gone\/PLAN\.md is no file/);
  assert.match(r.out, /^APPROVED feat\/x in .+\n$/);
  assert.equal(entries(w.home)[0].plan, 'gone/PLAN.md');
  assert.deepEqual(written(dir), []);
});

test('approval record: a part that throws is recorded as could not run, and the other parts are written', () => {
  const w = recordWorld();
  const plan = w.planAt(planText([task('T1 Alpha'), task('T2 Beta', { detail: 'S1; depends on the audit; est 10 min; risk normal' })]));
  const r = w.approve(plan);
  ok(r);
  assert.equal(r.err, '');
  const record = readRecord(plan);
  assert.deepEqual(Object.keys(record.waves), ['error']);
  assert.match(record.waves.error, /^could not run: T2: cannot read the dependencies in [^\n]+$/);
  assert.equal(record.gate.status, 'PASS');
  assert.deepEqual(record.estimate, { line: ESTIMATE_LINE, minutes: 60 });
});

test('approval record: a record that cannot be written is said in one line and the entry is still written', () => {
  const w = recordWorld();
  const plan = w.planAt(planText());
  fs.mkdirSync(recordOf(plan)); // a folder stands where the record goes
  const r = w.approve(plan);
  oneLine(r, 0, /the record of the plan cannot be written: /);
  assert.match(r.out, /^APPROVED feat\/x in .+\n$/);
  assert.equal(entries(w.home)[0].plan, plan);
  assert.deepEqual(fs.readdirSync(path.dirname(plan)).sort(), ['PLAN.approval.json', 'PLAN.md']);
});

test('approval record: the waves are kept with two or more open tasks, not with one', () => {
  const w = recordWorld();
  const done = [task('T7 Done', { state: 'done' }), task('T8 Gone', { state: 'dropped' })];
  const waves = (open) => {
    const plan = w.planAt(planText([...Array.from({ length: open }, (_, i) => task(`T${i + 1} Open`)), ...done]));
    ok(w.approve(plan));
    return readRecord(plan).waves;
  };
  assert.equal(waves(1), null);
  for (const open of [2, 3]) {
    const got = waves(open);
    assert.deepEqual(got.waves, [Array.from({ length: open }, (_, i) => ({ id: `T${i + 1}`, minutes: 30 }))], `${open} open`);
    assert.equal(got.totalMinutes, 30 * open);
  }
});

test('approval record: the same digest renews the words and the parts and keeps unknown keys; another digest replaces', () => {
  const w = recordWorld();
  const plan = w.planAt(planText());
  ok(w.approve(plan));
  const first = readRecord(plan);
  fs.writeFileSync(recordOf(plan), JSON.stringify({ ...first, note: 'kept' }));
  // The row is closed and the cited file is gone: the digest is the same, the gate answer is not.
  fs.writeFileSync(plan, planText([task('T1 Alpha', { state: 'done', detail: 'S1; depends on none; est 30 min; risk high. delivered: 1a2b3c4' })]));
  fs.rmSync(`${w.repo}/code/in-repo.mjs`);
  ok(w.approve(plan, { quote: 'and again' }));
  const again = readRecord(plan);
  assert.deepEqual([again.digest, again.quote, again.note], [first.digest, 'and again', 'kept']);
  assert.ok(again.approved > first.approved, `${again.approved} ${first.approved}`);
  assert.equal(again.approved, entries(w.home)[0].added);
  assert.equal(again.gate.status, 'FAIL');
  fs.writeFileSync(plan, planText().replace('Rule one', 'Rule two'));
  ok(w.approve(plan));
  const other = readRecord(plan);
  assert.notEqual(other.digest, first.digest);
  assert.ok(!('note' in other), JSON.stringify(other));
});

test('approval record: the entry is written first and is the one of today but for the path', () => {
  const w = recordWorld();
  const plan = w.planAt(planText());
  seed(w.home, '{');
  oneLine(w.approve(plan), 1, /approved-work\.json/);
  assert.ok(!fs.existsSync(recordOf(plan)), 'a refused approval leaves no record');
  fs.rmSync(listFile(w.home));
  ok(w.approve('a title'));
  const [titled] = entries(w.home);
  ok(w.approve(plan));
  const list = entries(w.home);
  assert.equal(list.length, 1);
  const { plan: kept, added, until, ...rest } = list[0];
  assert.equal(kept, plan);
  assert.equal(Date.parse(until) - Date.parse(added), 7 * DAY);
  assert.deepEqual(rest, { repo: titled.repo, branch: titled.branch, quote: titled.quote });
});

test('approval record: list --records says approved, changed since, a missing record and why there is nothing to read', () => {
  const w = recordWorld();
  const none = (r, line) => { assert.equal(r.status, 1, r.out + r.err); assert.equal(r.out, `${line}\n`); };
  none(w.records(), 'RECORDS FAIL no live entry names a plan file');
  const one = w.planAt(planText(), 'ONE.md');
  const two = w.planAt(planText(), 'TWO.md');
  const repos = [w.repo, mkWorktree(w.repo, 'feat/two'), mkWorktree(w.repo, 'feat/again'), mkWorktree(w.repo, 'feat/title')];
  // The same plan approved for two repositories is one line; a title is none.
  for (const [i, plan] of [one, two, one, 'a title'].entries()) ok(w.approve(plan, { on: repos[i] }));
  const day = (plan) => readRecord(plan).approved.slice(0, 10);
  const listed = (args, status, ...lines) => {
    const r = w.records(args);
    assert.equal(r.status, status, r.out + r.err);
    assert.deepEqual(r.out.split('\n').sort(), [...lines, ''].sort());
    assert.equal(r.out.trimEnd().split('\n').at(-1), lines.at(-1));
  };
  listed([], 0, `record ${two}: approved ${day(two)}`, `record ${one}: approved ${day(one)}`, 'RECORDS OK 2');
  fs.writeFileSync(two, planText().replace('Rule one', 'Rule two'));
  listed([], 0, `record ${two}: approved ${day(two)}, changed since`, `record ${one}: approved ${day(one)}`, 'RECORDS OK 2');
  listed([two], 0, `record ${two}: approved ${day(two)}, changed since`, 'RECORDS OK 1');
  fs.rmSync(recordOf(one));
  listed([], 1, `record ${two}: approved ${day(two)}, changed since`, `MISSING record of ${one}`, 'RECORDS FAIL 1/2');
  listed([one], 1, `MISSING record of ${one}`, 'RECORDS FAIL 1/1');
  none(w.records([`${path.dirname(one)}/OTHER.md`]), `RECORDS FAIL no live entry names ${path.dirname(one)}/OTHER.md`);
  // An expired entry names nothing.
  const old = w.planAt(planText(), 'OLD.md');
  seed(w.home, [...entries(w.home), { repo: `${fwd(root)}/gone`, branch: 'feat/old', plan: old, until: '2000-01-01' }]);
  none(w.records([old]), `RECORDS FAIL no live entry names ${old}`);
  // A plan that is gone is not the one approved.
  fs.rmSync(two);
  listed([two], 0, `record ${two}: approved ${day(two)}, changed since`, 'RECORDS OK 1');
  fs.writeFileSync(two, planText().replace('Rule one', 'Rule two'));
  // A relative plan is read from the current folder.
  assert.equal(w.records(['TWO.md'], path.dirname(two)).status, 0);
  for (const args of [['list', two], ['list', '--records', one, two]]) {
    const r = run(w.home, args);
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.out}${r.err}`);
    assert.match(r.err, /usage:/);
  }
});

// ---- the record never costs an approval, and only what was approved is taken for a record ---------------------------
// Loaded ahead of the tool: the first time it reaches `target`, it says so in <flags>/stalled and waits for <flags>/resume.
const stallAt = (name, call, target) => {
  const loaded = hook(name, `const real = fs.${call};
const write = fs.writeFileSync;
let done = false;
fs.${call} = (file, ...rest) => {
  if (!done && ${target}.test(String(file))) {
    done = true;
    write(process.env.STALL_FLAGS + '/stalled', '');
    const giveUp = Date.now() + 60000;
    while (!fs.existsSync(process.env.STALL_FLAGS + '/resume') && Date.now() < giveUp) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
  return real(file, ...rest);
};
`);
  return (flags) => ({ ...loaded, STALL_FLAGS: flags });
};
// Starts an approval that stops at the given step, and returns once it is there.
async function stalled(w, stall, plan, more = []) {
  const flags = fresh('flags');
  const done = runAsync(w.home, ['add', '--repo', w.repo, '--plan', plan, '--quote', 'the older words', ...more], { ...stall(flags), KAIZEN_ROOT: w.kit });
  for (let i = 0; i < 1200 && !fs.existsSync(`${flags}/stalled`); i++) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(fs.existsSync(`${flags}/stalled`), 'the approval reached the step');
  return { resume: () => { fs.writeFileSync(`${flags}/resume`, ''); return done; } };
}
const NOT_WRITTEN = /the record of the plan cannot be written: another write holds its lock, try again/;

test('record order: the entry is there while the record is still being written, and a stalled record stops no other approval', async () => {
  const w = recordWorld();
  const plan = w.planAt(planText());
  const other = w.planAt(planText());
  const tree = mkWorktree(w.repo, 'feat/other');
  const slow = await stalled(w, stallAt('stall-record.mjs', 'writeFileSync', '/approval\\.json\\.\\d+\\.tmp$/'), plan);
  assert.deepEqual(entries(w.home).map((e) => e.plan), [plan], 'the entry does not wait for the record');
  const r = w.approve(other, { on: tree });
  oneLine(r, 0, NOT_WRITTEN);
  assert.match(r.out, /^APPROVED feat\/other in .+\n$/);
  assert.deepEqual(entries(w.home).map((e) => e.plan).sort(), [plan, other].sort());
  ok(await slow.resume());
  assert.equal(readRecord(plan).quote, 'the older words');
});

test('record order: two approvals of one plan with crossed writes keep the newer one in the list and in the record', async () => {
  // The older one stops before its record is taken, and once more before its entry is written.
  for (const [name, call, target] of [
    ['stall-plan.mjs', 'readFileSync', '/PLAN\\.md$/'],
    ['stall-list.mjs', 'openSync', '/approve-work[\\\\/]queue\\.lock$/'],
  ]) {
    const w = recordWorld();
    const plan = w.planAt(planText());
    const older = await stalled(w, stallAt(name, call, target), plan);
    ok(w.approve(plan, { quote: 'the newer words' }));
    ok(await older.resume());
    assert.deepEqual(entries(w.home).map((e) => e.quote), ['the newer words'], name);
    assert.equal(readRecord(plan).quote, 'the newer words', name);
    assert.equal(readRecord(plan).approved, entries(w.home)[0].added, name);
  }
});

test('record lock: the list and the record each say that another write holds it, and which was not written', () => {
  const w = recordWorld();
  const plan = w.planAt(planText());
  withLock(path.join(w.home, 'state', 'approve-work-records'), () => {
    const r = w.approve(plan);
    oneLine(r, 0, NOT_WRITTEN);
    assert.match(r.out, /^APPROVED feat\/x in .+\n$/);
  });
  assert.ok(!fs.existsSync(recordOf(plan)));
  withLock(path.join(w.home, 'state', 'approve-work'), () => {
    oneLine(w.approve(plan), 1, /cannot write the approved-work list: another write holds its lock, try again/);
  });
});

test('record check: a file that is no record of the plan is left as it is, and listed as no record', () => {
  const w = recordWorld();
  const good = { plan: 'x/PLAN.md', digest: 'a'.repeat(64), approved: '2026-12-01T00:00:00.000Z' };
  const foreign = {
    'other keys': '{"mine":1}',
    'not JSON': 'notes',
    'a digest alone': '{"digest":"x"}',
    'a short digest': JSON.stringify({ ...good, digest: 'abc' }),
    'no readable date': JSON.stringify({ ...good, approved: 'yesterday' }),
    'the record of another plan': JSON.stringify({ ...good, plan: 'x/PLAN' }),
  };
  for (const [what, content] of Object.entries(foreign)) {
    const plan = w.planAt(planText());
    fs.writeFileSync(recordOf(plan), content);
    const r = w.approve(plan);
    oneLine(r, 0, /PLAN\.approval\.json is no record of this plan, left as it is/);
    assert.match(r.out, /^APPROVED feat\/x in .+\n$/, what);
    assert.equal(fs.readFileSync(recordOf(plan), 'utf8'), content, what);
    assert.equal(entries(w.home)[0].plan, plan, what);
    const listed = w.records([plan]);
    assert.deepEqual([listed.status, listed.out], [1, `no record of ${plan}\nRECORDS FAIL 1/1\n`], what);
  }
  // A folder that was moved takes its record with it: the name of the plan is what it has to say.
  const moved = w.planAt(planText());
  fs.writeFileSync(recordOf(moved), JSON.stringify({ ...good, note: 'kept' }));
  const r = w.approve(moved);
  ok(r);
  assert.equal(r.err, '');
  assert.equal(readRecord(moved).plan, moved);
});

test('record gate: a plan approved for two repositories is judged over both', () => {
  const w = recordWorld();
  const second = mkRepo('feat/two');
  fs.mkdirSync(`${second}/more`);
  fs.writeFileSync(`${second}/more/there.mjs`, 'export {};\n');
  const plan = w.planAt(planText().replace('`kit/in-root.mjs:1`', '`kit/in-root.mjs:1`, `more/there.mjs:1`'));
  const gate = (on) => { ok(w.approve(plan, { on })); return readRecord(plan).gate.status; };
  assert.equal(gate(w.repo), 'FAIL', 'until the other repository is approved');
  assert.equal(gate(second), 'PASS');
  assert.equal(gate(w.repo), 'PASS');
});

test('record list: a plan with no task table has its own line and is not counted', () => {
  const w = recordWorld();
  const note = w.planAt('# Note\n\n## Tasks\n\n- fix it\n', 'NOTE.md');
  ok(w.approve(note));
  let r = w.records();
  assert.deepEqual([r.status, r.out], [0, `no task table: ${note}\nRECORDS OK 0\n`]);
  const plan = w.planAt(planText());
  ok(w.approve(plan, { on: mkWorktree(w.repo, 'feat/plan') }));
  r = w.records();
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(r.out.split('\n').sort(), ['', 'RECORDS OK 1', `no task table: ${note}`, `record ${plan}: approved ${readRecord(plan).approved.slice(0, 10)}`].sort());
  // A plan that has its record and lost its table, or is empty now, is not the one approved.
  for (const now of ['# Plan\n\n## Tasks\n\n- fix it\n', '']) {
    fs.writeFileSync(plan, now);
    r = w.records([plan]);
    assert.deepEqual([r.status, r.out], [0, `record ${plan}: approved ${readRecord(plan).approved.slice(0, 10)}, changed since\nRECORDS OK 1\n`], JSON.stringify(now));
  }
});

// ---- how the work is split: a plan with tasks that can run together asks for its mode ----------------------------------
const QUESTION = 'How should the work be split? T1, T2 can run together. hub-worker (recommended): one sub chat per task; hub-paralelo: sub chats and CLI panes at once; hub-orquestador: CLI panes only; single: this session alone, one task after another. Ask the owner, then add --mode <mode> to the approve-work add command.';
const NO_MODE = 'F52 no mode for the tasks that can run together';
// Two tasks that can run together and one that waits for the first.
const together = (more = 'S1') => planText([task('T1 Alpha'), task('T2 Beta'), task('T3 Gamma', { detail: `${more}; depends on T1; est 30 min; risk high` })]);

// The record world with a scratch items root and judge home, so the plan is a Change.
function modeWorld() {
  const w = recordWorld();
  const env = { KAIZEN_ROOT: w.kit, KAIZEN_ITEMS_ROOT: fresh('items'), KAIZEN_JUDGE_HOME: fresh('judge-home') };
  return {
    ...w,
    approve: (plan, more = [], extra = {}) => run(w.home, ['add', '--repo', w.repo, '--plan', plan, '--quote', 'go ahead', ...more], { ...env, ...extra }),
    env: { ...env, KAIZEN_GUARD_HOME: w.home },
    lines: () => {
      const file = `${w.home}/logs/guards.jsonl`;
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
    },
    guards: (entry) => fs.writeFileSync(`${w.home}/guards.json`, JSON.stringify({ guards: { 'approve-work': entry } })),
  };
}
const printed = (r) => r.out.split('\n').map((l) => l.replace(/^APPROVED .+/, 'APPROVED').replace(/^record: .+/, 'record'));

test('mode: two tasks that can run together and no mode print the question after the other lines and are one line of F52', () => {
  const w = modeWorld();
  const plan = w.planAt(together());
  const r = w.approve(plan);
  ok(r);
  assert.equal(r.err, '');
  assert.deepEqual(printed(r), ['APPROVED', 'record', QUESTION, '']);
  assert.equal(entries(w.home).length, 1);
  assert.deepEqual(readRecord(plan).missing, ['mode']);
  assert.ok(!('mode' in readRecord(plan)));
  assert.deepEqual(w.lines().map((l) => [l.rule, l.verdict, l.reason]), [['mode', 'would-deny', `${NO_MODE} (PLAN.md ${readRecord(plan).digest.slice(0, 12)})`]]);
  // Each run asks again; the line of a digest is written once.
  assert.deepEqual(printed(w.approve(plan)), ['APPROVED', 'record', QUESTION, '']);
  assert.equal(w.lines().length, 1);
});

test('mode: a mode given is kept in the record, also when approved again without it, until the plan changes', () => {
  const w = modeWorld();
  const plan = w.planAt(together());
  for (const more of [['--mode', 'hub-paralelo'], []]) {
    const r = w.approve(plan, more);
    ok(r);
    assert.deepEqual(printed(r), ['APPROVED', 'record', ''], JSON.stringify(more));
    assert.equal(readRecord(plan).mode, 'hub-paralelo', JSON.stringify(more));
    assert.ok(!('missing' in readRecord(plan)));
  }
  assert.deepEqual(w.lines(), []);
  // A mode given again replaces the one kept.
  ok(w.approve(plan, ['--mode', 'single']));
  assert.equal(readRecord(plan).mode, 'single');
  fs.writeFileSync(plan, together('S2'));
  const r = w.approve(plan);
  ok(r);
  assert.deepEqual(printed(r), ['APPROVED', 'record', QUESTION, '']);
  assert.ok(!('mode' in readRecord(plan)), 'another digest does not inherit it');
  assert.equal(w.lines().length, 1);
  // A record that cannot be read is no mode.
  fs.writeFileSync(recordOf(plan), 'notes');
  assert.ok(w.approve(plan).out.includes(QUESTION));
});

test('mode: a plan with one task at a time prints nothing and leaves no line', () => {
  const w = modeWorld();
  const plan = w.planAt(planText([task('T1 Alpha'), task('T2 Beta', { detail: 'S1; depends on T1; est 30 min; risk high' })]));
  w.guards({ mode: 'log', rules: { mode: 'enforce' } });
  const r = w.approve(plan);
  ok(r);
  assert.equal(r.err, '');
  assert.deepEqual(printed(r), ['APPROVED', 'record', '']);
  assert.deepEqual(w.lines(), []);
  assert.ok(!('missing' in readRecord(plan)));
});

test('mode: an unknown mode, an empty one and a mode with a title are usage errors and nothing is written', () => {
  const w = modeWorld();
  const dir = fresh('item');
  const plan = w.planAt(together(), 'PLAN.md', dir);
  for (const [given, more] of [[plan, ['--mode', 'swarm']], [plan, ['--mode=']], [plan, ['--mode', '']], [plan, ['--mode']],
    ['the board fix', ['--mode', 'single']], [`${dir}/GONE.md`, ['--mode', 'single']], ['the board fix', ['--mode', 'swarm']]]) {
    const r = w.approve(given, more);
    assert.equal(r.status, 2, `${given} ${more}: ${r.out}${r.err}`);
    assert.equal(r.out, '');
    assert.match(r.err, /--mode[\s\S]*usage:/, `${given} ${more}`);
  }
  // The module function has the same rule.
  const script = `${fresh('use')}/use.mjs`;
  fs.writeFileSync(script, `import { add } from ${JSON.stringify(pathToFileURL(tool).href)};
for (const mode of ['swarm', '']) {
  try { add({ repo: ${JSON.stringify(w.repo)}, plan: ${JSON.stringify(plan)}, quote: 'go', mode }); console.log('added'); } catch (e) { console.log(e.message); }
}
`);
  const used = result(spawnSync(process.execPath, [script], { encoding: 'utf8', env: cleanEnv(w.env) }));
  assert.equal(used.out, '--mode is one of hub-worker, hub-paralelo, hub-orquestador, single\n'.repeat(2), used.err);
  assert.ok(!fs.existsSync(listFile(w.home)));
  assert.deepEqual(written(dir), []);
  assert.deepEqual(w.lines(), []);
  git(w.repo, 'checkout', '-q', '-b', 'main');
  assert.equal(w.approve('the board fix', ['--mode', 'single']).status, 2, 'also on a branch that takes no approval');
});

test('mode: tasks that run together only in a later wave are asked, and a kept word that is no mode is none', () => {
  const w = modeWorld();
  const after = { detail: 'S1; depends on T1; est 30 min; risk high' };
  const plan = w.planAt(planText([task('T1 Alpha'), task('T2 Beta', after), task('T3 Gamma', after)]));
  assert.match(w.approve(plan).out, /T2, T3 can run together/);
  fs.writeFileSync(recordOf(plan), JSON.stringify({ ...readRecord(plan), mode: 'swarm' }));
  assert.match(w.approve(plan).out, /T2, T3 can run together/);
  assert.ok(!('mode' in readRecord(plan)));
  assert.deepEqual(readRecord(plan).missing, ['mode']);
});

test('mode: an item plan is asked too, with its ids as data, and in enforce the mode kept lets it pass', () => {
  const w = modeWorld();
  const dir = `${w.env.KAIZEN_ITEMS_ROOT}/001 - Item`;
  fs.mkdirSync(dir);
  const plan = w.planAt(planText([task('T1 Alpha'), task('T2&id Beta', { files: 'code/b.mjs' })]), 'PLAN.md', dir);
  w.guards({ mode: 'log', rules: { mode: 'enforce' } });
  const refused = w.approve(plan);
  assert.equal(refused.status, 1, refused.out);
  assert.match(refused.err, /T1, .+ can run together/);
  assert.ok(!refused.err.includes('T1, T2&id can'), refused.err);
  for (const more of [['--mode', 'single'], []]) ok(w.approve(plan, more));
  assert.equal(readRecord(plan).mode, 'single');
});

test('mode: of two approvals of one plan at once, the mode that one of them was given is kept and nothing is missing', async () => {
  for (const crossed of [false, true]) {
    const w = modeWorld();
    const plan = w.planAt(together());
    const older = await stalled(w, stallAt('stall-plan.mjs', 'readFileSync', '/PLAN\\.md$/'), plan, ['--mode', 'single']);
    // The newer one, with no mode, ends before the older one goes on, or stops with its rules looked at and no record yet.
    const newer = crossed ? await stalled(w, stallAt('stall-lock.mjs', 'openSync', '/approve-work-records[\\\\/]queue\\.lock$/'), plan) : w.approve(plan);
    ok(await older.resume());
    if (crossed) {
      const r = await newer.resume();
      ok(r);
      assert.deepEqual(printed(r), ['APPROVED', 'record', '']);
      assert.deepEqual(w.lines(), []);
    }
    const record = readRecord(plan);
    assert.deepEqual([record.mode, record.missing, record.approved], ['single', undefined, entries(w.home)[0].added], `crossed ${crossed}`);
  }
  // Both were given one: the newer, ended first, keeps its own.
  const w = modeWorld();
  const plan = w.planAt(together());
  const older = await stalled(w, stallAt('stall-plan.mjs', 'readFileSync', '/PLAN\\.md$/'), plan, ['--mode', 'single']);
  ok(w.approve(plan, ['--mode', 'hub-worker']));
  ok(await older.resume());
  assert.equal(readRecord(plan).mode, 'hub-worker');
  // The older one read a text that changed since: its mode is not for the newer text.
  const stale = await stalled(w, stallAt('stall-lock.mjs', 'openSync', '/approve-work-records[\\\\/]queue\\.lock$/'), plan, ['--mode', 'single']);
  fs.writeFileSync(plan, together('S2'));
  ok(w.approve(plan));
  ok(await stale.resume());
  assert.deepEqual([readRecord(plan).mode, readRecord(plan).missing], [undefined, ['mode']]);
});

test('mode: in enforce a missing mode refuses with the question, and the skip variable leaves the rule out', () => {
  const w = modeWorld();
  const plan = w.planAt(together());
  w.guards({ mode: 'log', rules: { mode: 'enforce' } });
  const refused = w.approve(plan);
  oneLine(refused, 1, /^approve-work: mode \(F52\): no mode for the tasks that can run together \(PLAN\.md [0-9a-f]{12}\)\. /);
  assert.ok(refused.err.trim().endsWith(QUESTION), refused.err);
  assert.equal(refused.out, '');
  assert.ok(!fs.existsSync(listFile(w.home)));
  assert.ok(!fs.existsSync(recordOf(plan)));
  assert.deepEqual(w.lines().map((l) => [l.rule, l.verdict]), [['mode', 'deny']]);
  const skipped = w.approve(plan, [], { KAIZEN_GUARD_TEST: '1', KAIZEN_TEST_SKIP_RULE: 'mode' });
  ok(skipped);
  assert.deepEqual(printed(skipped), ['APPROVED', 'record', '']);
  assert.equal(w.lines().length, 1);
  // Another rule refuses while this one only records: the question is still asked, once.
  w.guards({ mode: 'log', rules: { gate: 'enforce' } });
  const bad = w.planAt(together().replace('`kit/in-root.mjs:1`', '`kit/nowhere.mjs:1`'));
  const stopped = w.approve(bad);
  oneLine(stopped, 1, /gate \(F24\)/);
  assert.equal(stopped.out, `${QUESTION}\n`);
  // With the mode given the enforced rule is satisfied.
  w.guards({ mode: 'log', rules: { mode: 'enforce' } });
  const passed = w.approve(plan, ['--mode', 'hub-worker']);
  ok(passed);
  assert.deepEqual(printed(passed), ['APPROVED', 'record', '']);
});

// ---- the folders of --also -----------------------------------------------------------------------------------------

test('also: what is no folder is one line that names it as given, and with --wsl a Linux path is read by its share path', () => {
  const w = modeWorld();
  const plan = w.planAt(planText());
  for (const dir of ['gone/repo', plan]) {
    const r = w.approve(plan, ['--also', dir]);
    oneLine(r, 0, /is no folder/);
    assert.equal(r.err.trim(), `approve-work: --also ${dir} is no folder: the plan gate does not look in it`);
    assert.match(r.out, /^APPROVED /);
  }
  // While the rules only record, the entry is there before a folder is looked at.
  fs.rmSync(listFile(w.home));
  const dies = hook('die-at-also.mjs', "const real = fs.statSync;\nfs.statSync = (f, ...r) => (/also-slow/.test(String(f)) ? process.exit(9) : real(f, ...r));\n");
  assert.equal(w.approve(plan, ['--also', 'also-slow'], dies).status, 9);
  assert.equal(entries(w.home).length, 1);
  // The share of the distro is the temp root here: what is asked about //wsl.localhost/Fake/x is asked about <root>/x.
  const share = `${fresh('share')}/share.mjs`;
  fs.writeFileSync(share, `import fs from 'node:fs';
for (const call of ['statSync', 'readFileSync']) {
  const real = fs[call];
  fs[call] = (file, ...rest) => real(typeof file !== 'string' ? file : file.replace(/^[\\\\/]{2}wsl\\.localhost[\\\\/]Fake(?=[\\\\/])/, ${JSON.stringify(fwd(root))}), ...rest);
}
`);
  const extra = { ...WSL_ENV, NODE_OPTIONS: `--import ${pathToFileURL(share).href}` };
  const linux = fresh('also-there');
  fs.mkdirSync(`${linux}/more`);
  fs.writeFileSync(`${linux}/more/there.mjs`, 'export {};\n');
  const cited = w.planAt(planText().replace('`kit/in-root.mjs:1`', '`kit/in-root.mjs:1`, `more/there.mjs:1`'));
  const approve = (also) => run(w.home, ['add', '--repo', `/${path.basename(w.repo)}`, '--wsl', 'Fake', '--also', also, '--plan', cited, '--quote', 'go'], { ...w.env, ...extra });
  const there = () => readRecord(cited).gate.findings.filter((f) => f.includes('more/there.mjs'));
  const gone = approve('/also-gone');
  oneLine(gone, 0, /^approve-work: --also \/also-gone is no folder/);
  assert.equal(there().length, 1, 'not found without its folder');
  const read = approve(`/${path.basename(linux)}`);
  ok(read);
  assert.equal(read.err, '');
  assert.deepEqual(there(), []);
});
