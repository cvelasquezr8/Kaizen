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
  for (const k of ['KAIZEN_ROLE', 'KAIZEN_PANE', 'CLAUDE_CONFIG_DIR', 'KAIZEN_GUARD_HOME', 'KAIZEN_GUARD_TEST', 'KAIZEN_GUARD_WSL']) delete env[k];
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
const run = (home, args, env = {}) => result(spawnSync(process.execPath, [tool, ...args], { encoding: 'utf8', env: cleanEnv({ KAIZEN_GUARD_HOME: home, ...env }) }));
const runAsync = (home, args, env = {}) => new Promise((resolve) => {
  const p = spawn(process.execPath, [tool, ...args], { env: cleanEnv({ KAIZEN_GUARD_HOME: home, ...env }) });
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
