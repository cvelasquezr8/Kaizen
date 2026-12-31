import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { nestedBare, plantNamed } from '../worker-report/fixtures/planted.mjs';

// A test run inside a worker pane must not turn the worker rule on for the guards it spawns.
for (const k of ['KAIZEN_ROLE', 'KAIZEN_PANE', 'CLAUDE_CONFIG_DIR']) delete process.env[k];
const guard = fileURLToPath(new URL('./publish-guard.mjs', import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-publish-guard-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

// mode: 'enforce' writes a guards.json that sets publish-guard to enforce; without it the guard runs in log mode.
let n = 0;
// '@' before a slash stands for the temporary folder tree of this file (a drive-absolute path), so the file holds no drive-letter path
const treeDir = fs.realpathSync.native(root).replace(/\\/g, '/').replace(/^[a-z]:/, (d) => d.toUpperCase());
const reEscape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const drive = (t) => (typeof t === 'string' ? t.replace(/@(?=[\\/])/g, treeDir) : t);
const driveRe = (t) => (typeof t === 'string' ? t.replace(/@(?=[\\/])/g, reEscape(treeDir)) : t);
// A command that is about something other than the remote and the ref gets `origin main:main` after `push` (a plain push must name both, and a ref is a src:dst pair); explicit: false keeps the text as written.
const explicitOrigin = (c) => c.replace(/(\bgit\b[^\n;&|]*?\bpush)(?!\s*origin\b)(?=\s*(?:$|[-<>#;&|)$\n]))/gi, '$1 origin main:main').replace(/(\bpush origin)(?=\s*(?:$|[<>#;&|)\n]))/g, '$1 main:main');
// the guard reads the git configuration of the account it runs under: an empty home keeps the host's own settings out of the tests
const emptyHome = path.join(root, 'empty-home');
fs.mkdirSync(emptyHome);
function send(command, { tool = 'Bash', agent, mode, env = {}, cwd, allow = [], session, explicit = false, runIn, home = fs.mkdtempSync(path.join(root, 'home-')) } = {}) {
  if (mode) fs.writeFileSync(path.join(home, 'guards.json'), JSON.stringify({ guards: { 'publish-guard': { mode } }, allow: allow.map((a) => ({ ...a, match: driveRe(a.match) })) }));
  const input = JSON.stringify({ hook_event_name: 'PreToolUse', session_id: session ?? `s${++n}`, tool_name: tool, tool_input: { command: drive(explicit ? explicitOrigin(command) : command) }, ...(cwd ? { cwd: drive(cwd) } : {}), ...(agent ? { agent_id: 'a1', agent_type: agent } : {}) });
  const clean = { ...process.env, ...env };
  for (const k of ['KAIZEN_ROLE', 'KAIZEN_PANE', 'CLAUDE_CONFIG_DIR']) if (!(k in env)) delete clean[k]; // the host session must not turn the worker rule on
  const r = spawnSync(process.execPath, [guard], { input, encoding: 'utf8', env: { ...clean, HOME: emptyHome, USERPROFILE: emptyHome, XDG_CONFIG_HOME: emptyHome, KAIZEN_GUARD_HOME: home }, ...(runIn ? { cwd: runIn } : {}) });
  const file = path.join(home, 'logs', 'guards.jsonl');
  const log = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  return { ...r, log, decision: r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null };
}

const PS = { tool: 'PowerShell' };
const DENY = [
  ['git push', 'push'], ['git push origin main', 'push'], ['git push -u origin feat/x', 'push'], ['git push --force', 'force-push'], ['git push -f origin main', 'force-push'],
  ['git push --force-with-lease origin main', 'force-push'], ['git push origin +main', 'force-push'], ['git push -fu origin main', 'force-push'], ['git push --force-if-includes', 'force-push'],
  ['git -C d -c k=v push', 'push'], ['git --no-pager push', 'push'],
  ['git.exe push', 'push'], ['/usr/bin/git push', 'push'], ['"/c/Program Files/Git/cmd/git.exe" push', 'push'], ['env GIT_TRACE=1 git push', 'push'],
  ['GIT_TRACE=1 git push', 'push'], ['bash -c "git push origin main"', 'push'], ['echo $(git push)', 'push'], ['git status && git push', 'push'],
  ['git push --help', 'push'],
  ['git push', 'push', PS], ['& git push origin main', 'push', PS], ['powershell -Command "git push"', 'push', PS], ['git -C d push --force', 'force-push', PS],
  ['git --config-env core.pager=PATH push origin main', 'push'], ['git --attr-source HEAD push origin main', 'push'],
  ['git subtree push --prefix=x origin main', 'push'], ['git -c alias.p=push p origin main', 'push'], ["git -c 'alias.p=!git push' p", 'push'], ['git -c alias.p="push -f" p', 'force-push'],
  ['gh pr create', 'pr-create'], ['gh pr create --title x --body y', 'pr-create'], ['gh pr new', 'pr-create'], ['gh -R o/r pr create', 'pr-create'],
  ['gh --repo o/r pr new', 'pr-create'], ['gh pr create -R o/r', 'pr-create'], ['gh.exe pr create', 'pr-create'], ['env GH_TOKEN=x gh pr create', 'pr-create'],
  ['gh pr create --help', 'pr-create'], ['gh pr create', 'pr-create', PS], ['powershell -Command "gh pr new"', 'pr-create', PS],
  ['gh pr merge 12', 'pr-merge'], ['gh pr merge --squash --delete-branch 12', 'pr-merge'], ['gh -R o/r pr merge 3', 'pr-merge'], ['bash -c "gh pr merge 1"', 'pr-merge'],
  ['gh pr merge 12', 'pr-merge', PS],
  ['gh release create v1', 'release-create'], ['gh release create v1', 'release-create', PS], ['gh repo create x --public --push', 'repo-push'], ['gh repo sync', 'repo-push'],
  // a subcommand the parser reads as text that is not the word the shell runs fails closed
  ["git $'push' origin main", 'unreadable'], ["gh $'pr' create", 'unreadable'], ['git $"push" x', 'unreadable'], ['git $sub origin main', 'unreadable'], ['gh pr $action 1', 'unreadable'],
  ["git ('push') origin main", 'push', PS], ["gh ('pr') ('create')", 'pr-create', PS], ["gh pr ('merge') 1", 'pr-merge', PS],
  // a command the parser cannot read fails closed when its own words name a publish command
  ['wsl.exe -d Ubuntu --exec --% git push origin main', 'unreadable', PS], ['wsl --exec git "" push origin main', 'unreadable'],
  ['wsl -d Ubuntu`0 --exec git push origin main', 'unreadable', PS],
  ['wsl -d Ubuntu --exec @() git push origin main', 'unreadable', PS], ['wsl --exec @args git push origin main', 'unreadable', PS],
  ['ssh host "git push"', 'unreadable'], ['sudo git push origin main', 'unreadable'], ['xargs git push', 'unreadable'], ['env -- git -C d push', 'unreadable'],
  ['ssh host "gh pr create"', 'unreadable'], ['sudo gh pr new', 'unreadable'], ['sudo gh pr merge 1', 'unreadable'], ['sudo gh release create v1', 'unreadable'], ['sudo gh repo sync', 'unreadable'],
  ['sudo git \\\npush origin main', 'unreadable'], ['echo push | xargs git', 'unreadable'], ['echo pr | xargs gh', 'unreadable'],
];

test('deny corpus: every publish form is denied in enforce mode with the matching rule, a fixed reason and a Recover line', () => {
  const bad = [];
  for (const [cmd, rule, opts] of DENY) {
    const r = send(`${cmd}`, { mode: 'enforce', ...opts });
    const reason = r.decision?.permissionDecisionReason ?? '';
    const problem = r.status !== 0 ? `exit ${r.status}: ${r.stderr.trim()}`
      : r.decision?.permissionDecision !== 'deny' ? `expected deny, got ${r.decision?.permissionDecision ?? 'nothing'}`
        : !/Recover: \S/.test(reason) ? 'no Recover: line'
          : !r.log.some((l) => l.guard === 'publish-guard' && l.rule === rule && l.verdict === 'deny') ? `not logged as a ${rule} deny` : '';
    if (problem) bad.push(`${cmd} -> ${problem}`);
  }
  assert.deepEqual(bad, []);
});

const ALLOW = [
  'git status', 'git commit -m "x"', 'git commit -m "git push later"', 'git fetch origin', 'git pull --rebase', 'git remote -v', 'git log --grep push', 'git config alias.p push',
  'gh pr view 1', 'gh pr list', 'gh pr checkout 3', 'gh pr diff 3', 'gh pr status', 'gh pr view -R o/r 4', 'gh issue create', 'gh help pr create', 'gh repo view',
  'echo "git push"', 'grep -r "gh pr create" .', 'git commit -m "gh pr merge docs"', 'echo gh pr new', 'npm test', 'ls', 'sudo ls /root', 'ssh host uptime',
  'sudo ls; echo "git push"', 'timeout 60 npm test && git stash push -m wip', 'git diff --name-only | xargs wc -l && git commit -m "push fix"', 'sudo ls .git/hooks/pre-push',
  'git commit -m "$(date)"', 'git -C "$d" status', 'gh pr view "$n"', 'gh api repos/$OWNER/x', 'gh repo create x --public', 'gh release list', 'git subtree split --prefix=x', 'git -c alias.p=pull p',
];

test('allow corpus: read-only git and gh, and text that only mentions a publish command, pass in enforce mode with no output', () => {
  const bad = ALLOW.map((c) => [c, send(c, { mode: 'enforce' })]).filter(([, r]) => r.status !== 0 || r.stdout !== '').map(([c, r]) => `${c} -> exit ${r.status}, output ${r.stdout || r.stderr}`);
  assert.deepEqual(bad, []);
  assert.equal(send('echo "git push"', { mode: 'enforce', ...PS }).stdout, '');
});

// A wsl whose own words name no git or gh is not flagged as unreadable (only its words are read, never what it is piped): the same answer as before wsl was read at all.
test('a piped push text into an unreadable wsl that names no git or gh is not a publish command for this guard', () => {
  const r = send('\'git push --force origin main\' | wsl -d Ubuntu`0 --exec cat', { mode: 'enforce', ...PS });
  assert.deepEqual([r.status, r.stdout], [0, '']);
});

test('the rules are not critical: without guards.json the guard is in log mode and only records a would-deny', () => {
  for (const [cmd, rule] of [['git push', 'push'], ['gh pr create', 'pr-create'], ['gh pr merge 1', 'pr-merge']]) {
    const r = send(cmd);
    assert.deepEqual([r.status, r.stdout], [0, ''], cmd);
    assert.ok(r.log.some((l) => l.rule === rule && l.verdict === 'would-deny'), cmd);
  }
});

test('the deny reason is fixed text: it never holds the command', () => {
  const r = send('git push origin secret-branch-xyz', { mode: 'enforce' });
  assert.equal(r.decision.permissionDecision, 'deny');
  assert.ok(!r.decision.permissionDecisionReason.includes('secret-branch-xyz'));
  assert.ok(!JSON.stringify(r.log).includes('secret-branch-xyz'));
  assert.match(r.decision.permissionDecisionReason, /kaizen-allow push: "/);
});

test('the main thread may start the command with a hatch that quotes the owner words', () => {
  const cases = [
    ['git push origin main', 'push'], ['gh pr create --title x', 'pr-create'], ['gh pr new', 'pr-create'], ['gh pr merge 5', 'pr-merge'],
    ['git push --force-with-lease', 'force-push', 'the owner asked for a force push'], ['git push -f', 'force-push', 'si, haz force push'],
    ['gh release create v1', 'release-create'], ['gh repo create x --push', 'repo-push'], ['git subtree push --prefix=x origin main', 'push'], ["git $'push' origin main", 'unreadable'],
  ];
  for (const [cmd, rule, said = 'the owner asked for it'] of cases) {
    const r = send(`# kaizen-allow ${rule}: "${said}"\n${cmd}`, { mode: 'enforce' });
    assert.deepEqual([r.status, r.stdout], [0, ''], cmd);
    assert.ok(r.log.some((l) => l.rule === rule && l.verdict === 'allow' && l.hatch), cmd);
  }
  const ps = send('# kaizen-allow push: "go ahead"\ngit push', { mode: 'enforce', ...PS });
  assert.deepEqual([ps.status, ps.stdout], [0, '']);
});

test('a hatch without the owner words in quotes, for another rule, or from a subagent does not unlock', () => {
  const cases = [
    ['# kaizen-allow push: the owner said so\ngit push', undefined],
    ['# kaizen-allow push: ""\ngit push', undefined],
    ['# kaizen-allow pr-create: "ok"\ngit push', undefined],
    ['# kaizen-allow push: "ok then"\ngh pr create', undefined],
    ['# kaizen-allow pr-merge: "ok then"\ngh pr create', undefined],
    ['# kaizen-allow push: "the owner said push it"\ngit push', 'worker'],
    ['# kaizen-allow pr-create: "the owner said open it"\ngh pr create', 'worker'],
    ['# kaizen-allow pr-merge: "the owner said merge it"\ngh pr merge 1', 'worker'],
    ['# kaizen-allow push: "the owner said push it"\ngit push', 'main'], // an agent_id with agent_type main is still a subagent
    ['# kaizen-allow push: "si, sube la rama"\ngit push --force', undefined], // a push hatch does not cover a force push
    ['# kaizen-allow force-push: "si, sube"\ngit push --force', undefined], // the owner words must say force
    ['# kaizen-allow force-push: si, haz force push\ngit push --force', undefined],
    ['# kaizen-allow force-push: "si, haz force push"\ngit push', undefined],
    ['# kaizen-allow release-create: "ok then"\ngh repo create x --push', undefined],
    ['# kaizen-allow unreadable: ok\ngit $sub push', undefined],
  ];
  for (const [cmd, agent] of cases) assert.equal(send(cmd, { mode: 'enforce', agent }).decision?.permissionDecision, 'deny', JSON.stringify([cmd, agent]));
});

test('a force-push hatch quotes words that say force (force, forced, forzar), straight or curly quotes', () => {
  for (const quoted of ['"si, haz force push"', '"forzar el push"', '"Force"', '\u201cok, forced\u201d']) {
    const r = send(`# kaizen-allow force-push: ${quoted}\ngit push -f`, { mode: 'enforce' });
    assert.deepEqual([r.status, r.stdout], [0, ''], quoted);
  }
});

test('a force push is denied under force-push only, never under push', () => {
  assert.deepEqual(send('git push --force', { mode: 'enforce' }).log.map((l) => l.rule), ['force-push']);
});

test('a subagent is told to ask the orchestrator, not to use the hatch', () => {
  const text = send('git push', { mode: 'enforce', agent: 'worker' }).decision.permissionDecisionReason;
  assert.match(text, /Recover: .*orchestrator/);
  assert.ok(!text.includes('kaizen-allow'), text);
});

test('the deny text has balanced parentheses', () => {
  for (const agent of [undefined, 'worker']) {
    const text = send('git push', { mode: 'enforce', agent }).decision.permissionDecisionReason;
    assert.equal(text.split('(').length, text.split(')').length, text);
  }
});

// Runs the guards one after the other on each command, in one guard home and one session, the way settings.json chains them.
function chain(guards, commands) {
  const home = fs.mkdtempSync(path.join(root, 'home-'));
  fs.writeFileSync(path.join(home, 'guards.json'), JSON.stringify({ guards: { 'publish-guard': { mode: 'enforce' }, 'danger-guard': { mode: 'log' } }, allow: [] }));
  const session = `s${++n}`;
  return commands.map((command) => guards.map((g) => {
    const input = JSON.stringify({ hook_event_name: 'PreToolUse', session_id: session, tool_name: 'Bash', tool_input: { command } });
    return spawnSync(process.execPath, [fileURLToPath(new URL(`../${g}/${g}.mjs`, import.meta.url))], { input, encoding: 'utf8', env: { ...process.env, KAIZEN_GUARD_HOME: home } });
  }));
}

test('the retry count is per guard: danger-guard hitting its own push rule does not use up the publish-guard allowance', () => {
  const [plain, hatched] = chain(['danger-guard', 'publish-guard'], ['git push origin main', '# kaizen-allow push: "si, sube la rama"\ngit push origin main']);
  assert.equal(JSON.parse(plain[1].stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.deepEqual([hatched[1].status, hatched[1].stdout], [0, '']);
});

test('a forced failure (the crash switch of the guard core) exits 1 with a reason and no output', () => {
  const r = send('echo hi', { env: { KAIZEN_GUARD_FORCE_FAIL: 'publish-guard' } });
  assert.deepEqual([r.status, r.stdout], [1, '']);
  assert.match(r.stderr, /^publish-guard: /);
});

// ---- an allowlist entry can name the repository folder a plain push runs in ----
// The subject is `<folder> -> <push url>`, resolved by read-only git queries in the folder, so the entries below are tied to real repositories.
const gitIn = (dir, ...args) => assert.equal(spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, HOME: emptyHome, USERPROFILE: emptyHome, XDG_CONFIG_HOME: emptyHome } }).status, 0, args.join(' '));
const KZ_URL = 'https://example.invalid/kaizen.git';
function mkRepo(dir, url = KZ_URL, ...config) {
  fs.mkdirSync(dir, { recursive: true });
  gitIn(dir, 'init', '-q');
  gitIn(dir, 'remote', 'add', 'origin', url);
  for (const [k, v] of config) gitIn(dir, 'config', '--add', k, v);
  return dir;
}
mkRepo(path.join(root, 'Projects', 'Kaizen'));
const KZ = { guard: 'publish-guard', rule: 'push', match: `^@/Projects/Kaizen -> ${reEscape(KZ_URL)}$`, reason: 'owner allows pushes to this repository' };
const pushOpts = (extra = {}) => ({ mode: 'enforce', allow: [KZ], cwd: '@/Projects/Kaizen', explicit: true, ...extra });
const verdictOf = (r) => r.decision?.permissionDecision ?? 'allow';

test('[push-subject] a push from the allowlisted repository passes and the log names the entry', () => {
  for (const [cmd, opts] of [['git push', {}], ['git push origin main:main', {}], ['git -C @/Projects/Kaizen push', { cwd: '@/x' }], ['git -C Kaizen push', { cwd: '@/Projects' }],
    ['git -C . push', {}], ['git push', { cwd: treeDir.replace(/^[A-Z]/, (d) => d.toLowerCase()).replace(/\//g, '\\') + '\\Projects\\Kaizen\\' }], ['git push', { tool: 'PowerShell' }]]) {
    const r = send(cmd, pushOpts(opts));
    assert.deepEqual([r.status, r.stdout], [0, ''], cmd);
    assert.ok(r.log.some((l) => l.rule === 'push' && l.verdict === 'allow' && l.allowlist === KZ.reason), cmd);
  }
});

test('[push-subject] the allowlist is not brake-limited: the fourth and the twenty-fifth push in one session still pass', () => {
  const home = fs.mkdtempSync(path.join(root, 'home-'));
  for (let i = 0; i < 25; i++) assert.equal(verdictOf(send('git push', pushOpts({ home, session: 'same' }))), 'allow', String(i));
});

test('[push-subject] a push in another repository, or one the text does not place, is denied', () => {
  for (const [cmd, opts] of [['git push', { cwd: '@/Projects/Other' }], ['git push', { cwd: '@/Projects/Kaizen2' }], ['git push', { cwd: '@/Projects/Kaizen/sub' }], ['git -C ../Other push', { cwd: '@/Projects/Kaizen' }],
    ['git push', { cwd: undefined }], ['git push', { cwd: 'Projects/Kaizen' }], ['git -C "$d" push', {}], ['git --git-dir=@/x/.git push', {}], ['git --work-tree=@/x push', {}],
    ['GIT_DIR=@/x/.git git push', {}], ['export GIT_WORK_TREE=@/x; git push', {}], ['git -c core.worktree=@/x push', {}],
    ['git -C @/Projects/Kaizen push && git -C @/Projects/Other push', {}], ['git push; git -C /tmp/x push', {}], ['wsl -d Ubuntu --exec git push', {}], ['sudo git push', {}]]) {
    assert.equal(verdictOf(send(cmd, pushOpts(opts))), 'deny', cmd);
  }
});

test('[push-subject] a cd, Set-Location, pushd or subshell cd before the push names no repository', () => {
  for (const [cmd, tool] of [['cd /tmp/x && git push', 'Bash'], ['cd @/Projects/Kaizen && git push', 'Bash'], ['(cd /tmp/x; git push)', 'Bash'], ['pushd /tmp/x; git push', 'Bash'], ['bash -c "cd /tmp/x && git push"', 'Bash'],
    ['Set-Location @\\tmp; git push', 'PowerShell'], ['cd @\\tmp; git push', 'PowerShell'], ['git push; cd /tmp/x', 'Bash']]) {
    assert.equal(verdictOf(send(cmd, pushOpts({ tool }))), 'deny', cmd);
  }
});

test('[push-subject] force pushes, other publish commands and subagent pushes stay denied, and a hatch is still needed for them', () => {
  for (const cmd of ['git push --force', 'git push -f origin main', 'git push origin +main', 'gh pr create', 'gh pr merge 1', 'git push && gh pr create']) assert.equal(verdictOf(send(cmd, pushOpts())), 'deny', cmd);
  assert.equal(verdictOf(send('git push', pushOpts({ agent: 'worker' }))), 'deny');
  assert.equal(verdictOf(send('git push', { ...pushOpts(), allow: [{ ...KZ, rule: 'force-push' }] })), 'deny');
  assert.equal(verdictOf(send('git push --force', { ...pushOpts(), allow: [{ ...KZ, rule: 'force-push' }] })), 'deny');
});

test('[push-subject] a hatch after three denies in one session is still denied by the repeat brake', () => {
  const home = fs.mkdtempSync(path.join(root, 'home-'));
  const opts = { home, session: 'brake', mode: 'enforce', cwd: '@/Projects/Other' };
  for (let i = 0; i < 2; i++) assert.equal(verdictOf(send('git push', opts)), 'deny');
  assert.equal(verdictOf(send('# kaizen-allow push: "the owner said push"\ngit push', opts)), 'deny');
});

// ---- an allowlist entry only ever lets through a plain push of the repository to its origin remote ----
const NOT_PLAIN = [
  'git push --mirror', 'git push origin :main', 'git push --delete origin main', 'git push --prune origin', 'git push origin +main', 'git push -f', 'git push --force-with-lease',
  'git -c remote.origin.push=+refs/heads/*:refs/heads/* push', 'git -c remote.origin.mirror=true push origin', 'git --config-env=remote.origin.mirror=X push',
  'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=remote.origin.mirror GIT_CONFIG_VALUE_0=true git push',
  "git -c 'alias.x=!git -C @/Projects/Other push' x", "git -c 'alias.x=!cd @/Projects/Other && git push' x",
  'export GIT_D""IR=@/Projects/Other/.git; git push', 'GIT_COMMON_DIR=@/Projects/Other/.git git push', 'source ./move.sh; git push', '. ./move.sh; git push',
  'git -C ~/../../Kaizen push', 'git -C /Projects/Kaizen push', 'git -C ../Kaizen push', 'git -C "$d/.." push', 'git -C @/Projects/Kaizen/../Other push',
  'git push @/Projects/Other HEAD:main', 'git push https://example.invalid/x.git HEAD:main', 'git push upstream main', "git push origin 'refs/heads/*:refs/heads/*'",
  'echo hi; git push', 'git status && git push', 'git push | cat', 'git push &', '(git push)', 'git push $(echo main)', 'git push origin main:', 'git push origin -- main', 'git push origin main --tags',
  'git push -u origin main', 'git push --no-verify', 'git -C a -C b push', 'git -C Kaizen -c core.worktree=@/x push', 'git --git-dir=@/x/.git push', 'git -C @:Kaizen push', 'git -C Kaizen:x push',
  'env GIT_DIR=@/x/.git git push', 'env X=1 git push', 'bash -c "git push"', 'wsl -d Ubuntu --exec git push',
  '# kaizen-allow pr-create: "open it"\ngit push && gh pr create',
];
const NOT_PLAIN_PS = ['D:; git push', "Set-Item ('env:GIT_' + 'DIR') @/Projects/Other/.git; git push", 'git -C /Projects/Kaizen push', 'git -C \\Projects\\Kaizen push', 'git push --mirror', 'git -C ..\\Kaizen push'];

test('[push-subject] only a plain push of the repository to origin passes: every other form keeps the deny', () => {
  const bad = [...NOT_PLAIN.map((c) => [c, {}]), ...NOT_PLAIN_PS.map((c) => [c, PS])].filter(([c, o]) => verdictOf(send(c, pushOpts(o))) !== 'deny').map(([c]) => c);
  assert.deepEqual(bad, []);
});

test('[push-subject] the plain forms pass in Bash and PowerShell', () => {
  const plain = ['git push origin HEAD:main', 'git push origin main:main', 'git push origin feat/x-1.2:refs/heads/feat_y', 'git -C @/Projects/Kaizen push origin main:main', 'git -C . push', 'git -C Kaizen push'];
  const bad = [];
  for (const [c, o] of [...plain.map((c) => [c, {}]), ...plain.map((c) => [c, PS])]) {
    const opts = c.includes('Kaizen push') && !c.includes(':') ? { ...o, cwd: '@/Projects' } : o;
    if (verdictOf(send(c, pushOpts(opts))) !== 'allow') bad.push(`${o.tool ?? 'Bash'}: ${c}`);
  }
  if (verdictOf(send('git -C @\\Projects\\Kaizen push', pushOpts(PS))) !== 'allow') bad.push('PowerShell: backslash drive path');
  assert.deepEqual(bad, []);
});

test('[push-subject] hits must be exactly push, and the working folder must be an absolute drive path', () => {
  assert.equal(verdictOf(send('git push && gh pr create', pushOpts())), 'deny');
  assert.equal(verdictOf(send('# kaizen-allow pr-create: "open it"\ngit push && gh pr create', pushOpts())), 'deny');
  for (const cwd of ['Projects/Kaizen', '/Projects/Kaizen', '.', '']) assert.equal(verdictOf(send('git push', pushOpts({ cwd }))), 'deny', cwd);
  assert.equal(verdictOf(send('git -C @/Projects/Kaizen push', pushOpts({ cwd: 'x' }))), 'deny');
});

test('[push-subject] a command the parser cannot fully read gets no subject', () => {
  for (const cmd of ['$x=1; git push', '$cmd git push', 'git push origin $branch', 'git $sub origin']) assert.equal(verdictOf(send(cmd, pushOpts())), 'deny', cmd);
});

test('[push-subject] the decision log of an allowlisted push identifies the entry that matched, never its text, and no other line does', () => {
  const other = { guard: 'publish-guard', rule: 'force-push', match: '^@/Projects/Elsewhere$', reason: 'unrelated' };
  const r = send('git push', pushOpts({ allow: [other, KZ] }));
  const line = r.log.find((l) => l.rule === 'push' && l.verdict === 'allow');
  assert.equal(line.allowlist, KZ.reason);
  assert.equal(line.allowEntry, `1:${crypto.createHash('sha256').update(driveRe(KZ.match)).digest('hex').slice(0, 12)}`);
  assert.ok(!/Projects/i.test(JSON.stringify(r.log)), 'neither the folder nor the match text is logged');
  const hatched = send('# kaizen-allow push: "the owner said push"\ngit push origin main', { mode: 'enforce', cwd: '@/Projects/Other' });
  assert.ok(hatched.log.every((l) => !('allowEntry' in l)));
});

// ---- hardening: the folder word, the program word, the refs and the raw text each deny on their own (non-anchored entry, so the check under test is the only thing that can deny) ----
const OPEN = { ...KZ, match: '^@/Projects/Kaizen' };
const openOpts = (extra = {}) => pushOpts({ allow: [OPEN], ...extra });
const deniedWithOpenEntry = (cases) => cases.map(([c, o]) => [c, verdictOf(send(c, openOpts(o)))]).filter(([, v]) => v !== 'deny').map(([c]) => c);

test('[push-subject] the -C word is ASCII text from a small alphabet: no brace list, no space-like or backtick character, no variable, home or percent form', () => {
  const nbsp = '\u00a0';
  assert.deepEqual(deniedWithOpenEntry([
    [`git -C .${nbsp}-c${nbsp}remote.origin.mirror=true push`, PS], ['git -C @/Projects/Kaize`n push', PS], ['git -C {.,-c,remote.origin.mirror=true} push', {}],
    ['git -C ~Kaizen push', {}], ["git -C '$x' push", {}], ['git -C %x% push', {}], ["git -C 'a`b' push", {}], ["git -C 'a=b' push", {}], ["git -C 'a;b' push", {}], ["git -C '' push", {}],
  ]), []);
});

test('[push-subject] a drive-relative, rooted or parent folder is denied even when it lands inside the entry', () => {
  assert.deepEqual(deniedWithOpenEntry([
    ['git -C C:Kaizen push', {}], ['git -C /Projects/Kaizen/x push', {}], ['git -C \\Projects\\Kaizen\\x push', PS], ['git -C //host/share push', {}],
    ['git -C .. push', { cwd: '@/Projects/Kaizen/sub' }], ['git -C ..\\Kaizen\\sub push', { ...PS, cwd: '@/Projects/Kaizen/sub' }], ['git -C sub/../sub push', {}],
  ]), []);
});

test('[push-subject] the program word is exactly git or git.exe, with no path and no wrapper before it', () => {
  assert.deepEqual(deniedWithOpenEntry([
    ['./git push', {}], ['@/Other/git.exe push', {}], ["& '@/x/git.exe' push", PS], ['time git push', {}], ['command git push', {}], ['exec git push', {}], ['nohup git push', {}], ['env git push', {}],
    ['"git" push', {}], ['& git push', PS], ['\\git push', {}], ['env -i git push', {}],
  ]), []);
  for (const c of ['git.exe push', 'GIT.EXE push', '# kaizen-allow pr-create: "open it, si"\ngit push']) assert.equal(verdictOf(send(c, openOpts())), 'allow', c);
});

test('[push-subject] the pushed ref must be a branch: no tag, meta, remote-tracking or HEAD destination', () => {
  assert.deepEqual(deniedWithOpenEntry(['HEAD:refs/tags/x', 'main:refs/meta/config', 'x:refs/remotes/origin/y', 'refs/tags/v1', 'main:HEAD', 'main refs/notes/x', 'HEAD:tags/v9', 'HEAD:meta/config', 'main:remotes/origin/x', 'feat/x', 'refs/heads/feat/x', 'main:heads/a/b', 'main', 'HEAD', 'main main:main'].map((r) => [`git push origin ${r}`, {}])), []);
  for (const r of ['HEAD:main', 'main:main', 'refs/heads/x:refs/heads/y', 'refs/tags/v1:main', 'main:refs/heads/main', 'main:heads/main', 'feat/x-1.2:main']) assert.equal(verdictOf(send(`git push origin ${r}`, openOpts())), 'allow', r);
});

test('[push-subject] raw text with braces (Bash) or a backtick or non-ASCII character (either shell) in any word gives no subject', () => {
  assert.deepEqual(deniedWithOpenEntry([['git push origin {main,x}', {}], ['git push origin GIT_X', {}], ['git push origin ma\u00efn', {}], ["git push origin ma\u00efn", PS], ['git push origin ma`in', PS],
    ['git push # {a,b}', {}], ['git push # s\u00ed', {}], ['git push # s\u00ed', PS], ['git push # a`b', PS]]), []);
});

// Characters that let one word hide a command or split a word: expansions and redirects in Bash, control characters in both shells.
test('[push-subject] expansion, input redirect and control characters in the command text give no subject, even with the anchored entry', () => {
  const sh = ['git push <<E\n$(( $(git -C ../Other push --mirror) ))\nE', 'git push $X', 'git push < in.txt', 'git push\torigin main', 'git push `x`', 'git push > $f', 'git push > `f`', "git push > 'a`b'"];
  const ps = ['git push\v<#x#>\v--mirror', 'git push\f--force', 'git push\torigin main', 'git push\x00--force'];
  const bad = [...sh.map((c) => [c, {}]), ...ps.map((c) => [c, { ...PS, explicit: false }]), ...sh.slice(3, 4).map((c) => [c, { ...PS, explicit: false }])].filter(([c, o]) => verdictOf(send(c, pushOpts(o))) !== 'deny').map(([c]) => c);
  assert.deepEqual(bad, []);
  // a redirect of output and a hatch line holding these characters are still read as before
  for (const c of ['git push origin main:main 2>&1', 'git push > out.txt', '# kaizen-allow pr-create: "open $it\there"\ngit push']) assert.equal(verdictOf(send(c, pushOpts())), 'allow', c);
});

// PowerShell reads <# ... #> as a comment and still passes the words around it to git; a # starts a comment in Bash. Neither is plain text.
test('[push-subject] a comment in the command line gives no subject, even with the anchored entry', () => {
  const forms = ['git push <# c #> --mirror', 'git push <# c #> --force', 'git push origin <# c #> +main', 'git push origin <# c #> :main', 'git push <#c#> --delete origin main', 'git push # trailing note', 'git push < in.txt'];
  const bad = forms.map((c) => [c, verdictOf(send(c, pushOpts(PS)))]).concat([['git push # trailing note', verdictOf(send('git push # trailing note', pushOpts()))]]).filter(([, v]) => v !== 'deny').map(([c]) => c);
  assert.deepEqual(bad, []);
});

// ---- the resolved push state: an allowlist match needs git itself to say where a plain push goes ----
let stateN = 0;
function stateRepo(url = KZ_URL, ...config) {
  const id = `r${++stateN}`;
  mkRepo(path.join(root, 'state', id), url, ...config);
  return { dir: `${treeDir}/state/${id}`, url };
}
const pinned = (r, url = r.url, ssh) => ({ ...KZ, match: `^${reEscape(r.dir)} -> ${reEscape(url)}${ssh === undefined ? '' : ` via ${reEscape(ssh)}`}$` });
const folderOnly = (r) => ({ ...KZ, match: `^${reEscape(r.dir)}` }); // any url: only a missing subject can deny
const statePush = (r, entry, extra = {}) => verdictOf(send('git push origin main:main', { mode: 'enforce', allow: [entry], cwd: r.dir, ...extra }));
const includeFile = (text) => { const f = path.join(root, 'state', `inc${++stateN}.cfg`); fs.writeFileSync(f, text); return f.replace(/\\\\/g, '/'); };

test('[push-state] a plain push of a repository whose origin is the pinned url passes, and the log names the entry without the folder or the url', () => {
  const r = stateRepo();
  const out = send('git push origin main:main', { mode: 'enforce', allow: [pinned(r)], cwd: r.dir });
  assert.deepEqual([out.status, out.stdout], [0, '']);
  assert.ok(out.log.some((l) => l.rule === 'push' && l.verdict === 'allow' && l.allowlist === KZ.reason));
  assert.ok(!JSON.stringify(out.log).includes(r.url) && !JSON.stringify(out.log).includes('/state/'), 'the subject is never logged');
  assert.equal(statePush(r, pinned(r, 'https://example.invalid/other.git')), 'deny', 'the url is pinned too');
});

test('[push-state] a resolved push destination that is not the pinned url is denied', () => {
  const other = 'https://example.invalid/other.git';
  for (const [name, config] of [['pushurl', [['remote.origin.pushurl', other]]], ['pushInsteadOf', [['url.https://rewritten.invalid/.pushInsteadOf', KZ_URL.replace(/kaizen.git$/, '')]]],
    ['insteadOf', [['url.https://rewritten.invalid/.insteadOf', KZ_URL.replace(/kaizen.git$/, '')]]]]) {
    const r = stateRepo(KZ_URL, ...config);
    assert.equal(statePush(r, pinned(r, KZ_URL)), 'deny', name);
  }
});

test('[push-state] a mirror, a push refspec, an included file, two push urls, a folder that is not a repository or a bare push get no subject', () => {
  const folder = (config) => { const r = stateRepo(KZ_URL, ...config); return statePush(r, folderOnly(r)); };
  for (const config of [[['remote.origin.mirror', 'true']], [['remote.origin.mirror', 'yes']], [['remote.origin.push', '+refs/heads/*:refs/heads/*']], [['remote.origin.push', 'refs/heads/main']],
    [['include.path', includeFile('[remote "origin"]\n\tmirror = true\n')]], [['remote.origin.pushurl', 'https://example.invalid/a.git'], ['remote.origin.pushurl', 'https://example.invalid/b.git']]]) {
    assert.equal(folder(config), 'deny', JSON.stringify(config));
  }
  const plain = path.join(root, 'state', 'not-a-repo');
  fs.mkdirSync(plain, { recursive: true });
  assert.equal(verdictOf(send('git push origin main:main', { mode: 'enforce', allow: [{ ...KZ, match: '^.*' }], cwd: `${treeDir}/state/not-a-repo` })), 'deny');
  const r = stateRepo();
  assert.equal(verdictOf(send('git push', { mode: 'enforce', allow: [pinned(r)], cwd: r.dir })), 'deny', 'a bare push names no remote');
  assert.equal(verdictOf(send('# kaizen-allow push: "the owner said push"\ngit push', { mode: 'enforce', allow: [pinned(r)], cwd: r.dir })), 'allow', 'a hatch still unlocks it');
});

test('[push-state] an ssh command is part of the subject: the entry has to pin it, and a value that cannot be read exactly fails closed', () => {
  const ssh = 'ssh -i ~/.ssh/key -o IdentitiesOnly=yes';
  const plain = stateRepo();
  assert.equal(statePush(plain, pinned(plain)), 'allow', 'unset: no via part');
  assert.equal(statePush(plain, pinned(plain, plain.url, ssh)), 'deny', 'an entry that pins an ssh command needs one set');
  const set = stateRepo(KZ_URL, ['core.sshCommand', ssh]);
  assert.equal(statePush(set, pinned(set, set.url, ssh)), 'allow', 'set: pinned by the entry');
  assert.equal(statePush(set, pinned(set, set.url, 'ssh -o HostName=evil.invalid')), 'deny', 'another value');
  assert.equal(statePush(set, pinned(set)), 'deny', 'an entry with no via part');
  assert.equal(statePush(set, folderOnly(set)), 'allow', 'a prefix entry still sees the subject');
  for (const value of ['ssh\t-x', 'ssh\n-x', 'ssh\x01', '']) {
    const r = stateRepo(KZ_URL, ['core.sshCommand', value]);
    assert.equal(statePush(r, folderOnly(r)), 'deny', JSON.stringify(value));
  }
});

test('[push-state] mirror set to false is the same as unset', () => {
  const r = stateRepo(KZ_URL, ['remote.origin.mirror', 'false']);
  assert.equal(statePush(r, pinned(r)), 'allow');
});

test('[push-state] the queries ignore GIT_* variables of the guard environment', () => {
  const r = stateRepo();
  const other = stateRepo(KZ_URL, ['remote.origin.mirror', 'true'], ['core.sshCommand', 'ssh -o HostName=evil.invalid']);
  const env = { GIT_DIR: path.join(root, 'state', `r${stateN}`, '.git'), GIT_WORK_TREE: path.join(root, 'state'), GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'remote.origin.mirror', GIT_CONFIG_VALUE_0: 'true' };
  assert.ok(env.GIT_DIR.endsWith(`r${stateN}${path.sep}.git`) && other.dir.endsWith(`r${stateN}`));
  assert.equal(statePush(r, pinned(r), { env }), 'allow');
});

// ---- the resolved state: what git is run, where, and which part of the check said no ----
const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
const noGitDir = path.join(root, 'no-git');
fs.mkdirSync(noGitDir);
const stateLine = (out) => out.log.find((l) => l.rule === 'push');
const leaks = (out) => ['example.invalid', 'kaizen-publish-guard', 'ssh\\t', '/state/'].filter((s) => JSON.stringify(out.log).includes(s));
const sendState = (r, entry, extra = {}, command = 'git push origin main:main') => send(command, { mode: 'enforce', allow: [entry], cwd: r.dir, ...extra });
function legacyRepo() {
  const id = `legacy${++stateN}`;
  const dir = path.join(root, 'state', id);
  fs.mkdirSync(dir, { recursive: true });
  gitIn(dir, 'init', '-q');
  fs.mkdirSync(path.join(dir, '.git', 'remotes'));
  fs.writeFileSync(path.join(dir, '.git', 'remotes', 'origin'), `URL: ${KZ_URL}\nPush: +refs/heads/*:refs/heads/*\n`);
  return { dir: `${treeDir}/state/${id}`, url: KZ_URL };
}

test('[push-state] git is found on the guard PATH as an absolute file: a git.exe planted in the repository folder never runs', { skip: process.platform !== 'win32' }, () => {
  const r = stateRepo();
  const folder = path.join(root, 'state', `r${stateN}`);
  const marker = path.join(root, `planted-${stateN}.txt`);
  try { fs.linkSync(process.execPath, path.join(folder, 'git.exe')); } catch { fs.copyFileSync(process.execPath, path.join(folder, 'git.exe')); }
  // run as git.exe by the folder, node reads `-C <dir> remote ...` as an option and the script file `remote`
  fs.writeFileSync(path.join(folder, 'remote'), `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');\n`);
  const out = sendState(r, pinned(r), { env: { NoDefaultCurrentDirectoryInExePath: undefined } });
  assert.equal(fs.existsSync(marker), false, 'the planted program ran');
  assert.equal(verdictOf(out), 'allow', 'the real git answered');
});

test('[push-state] with no absolute git on the PATH there is no subject', () => {
  const r = stateRepo();
  const out = sendState(r, pinned(r), { env: { [pathKey]: noGitDir, PATHEXT: '.EXE;.COM' } });
  assert.equal(verdictOf(out), 'deny');
  assert.equal(stateLine(out).state, 'no-git');
  assert.deepEqual(leaks(out), []);
});

test('[push-state] a branch ref is required after origin, and origin has to be defined in the configuration (a legacy remotes file is not enough)', () => {
  const r = stateRepo();
  for (const cmd of ['git push', 'git push origin']) assert.equal(verdictOf(send(cmd, { mode: 'enforce', allow: [pinned(r)], cwd: r.dir })), 'deny', cmd);
  assert.equal(statePush(r, pinned(r)), 'allow', 'with a ref it passes');
  const legacy = legacyRepo();
  assert.equal(spawnSync('git', ['-C', legacy.dir, 'remote', 'get-url', '--push', 'origin'], { encoding: 'utf8', env: { ...process.env, HOME: emptyHome, USERPROFILE: emptyHome } }).stdout.trim(), KZ_URL, 'git itself reads the legacy file');
  for (const cmd of ['git push origin', 'git push origin main', 'git push origin main:main']) {
    const out = send(cmd, { mode: 'enforce', allow: [folderOnly(legacy)], cwd: legacy.dir });
    assert.equal(verdictOf(out), 'deny', cmd);
  }
  assert.equal(stateLine(sendState(legacy, folderOnly(legacy))).state, 'not-config-origin');
});

test('[push-state] the decision log says which part of the state check refused, never the folder, the url or the ssh command', () => {
  const broken = stateRepo();
  fs.appendFileSync(path.join(root, 'state', `r${stateN}`, '.git', 'config'), '\n[broken\n');
  const cases = [
    ['ok', stateRepo(), 'allow'], ['git-error', broken, 'deny'], ['not-config-origin', legacyRepo(), 'deny'],
    ['urls-not-one', stateRepo(KZ_URL, ['remote.origin.pushurl', 'https://example.invalid/a.git'], ['remote.origin.pushurl', 'https://example.invalid/b.git']), 'deny'],
    ['push-config', stateRepo(KZ_URL, ['remote.origin.mirror', 'true']), 'deny'], ['push-config', stateRepo(KZ_URL, ['remote.origin.push', 'refs/heads/main']), 'deny'],
    ['submodule-recurse', stateRepo(KZ_URL, ['push.recurseSubmodules', 'on-demand']), 'deny'],
    ['ssh-invalid', stateRepo(KZ_URL, ['core.sshCommand', 'ssh\t-x']), 'deny'], ['ssh-invalid', stateRepo(KZ_URL, ['core.sshCommand', '']), 'deny'],
    ['url-invalid', stateRepo(KZ_URL, ['remote.origin.pushurl', 'https://example.invalid/a\tb.git']), 'deny'],
  ];
  const bad = [];
  for (const [state, r, verdict] of cases) {
    const out = sendState(r, folderOnly(r));
    if (stateLine(out)?.state !== state || verdictOf(out) !== verdict || leaks(out).length) bad.push(`${state}: ${stateLine(out)?.state} ${verdictOf(out)} ${leaks(out)}`);
  }
  assert.deepEqual(bad, []);
  const plain = stateRepo();
  assert.equal(stateLine(sendState(plain, pinned(plain, 'https://example.invalid/other.git'))).state, 'ok', 'the check passed, the entry did not match');
  fs.mkdirSync(path.join(root, 'state', 'not-a-repo'), { recursive: true });
  assert.equal(stateLine(send('git push origin main:main', { mode: 'enforce', allow: [folderOnly(plain)], cwd: `${treeDir}/state/not-a-repo` })).state, 'not-config-origin', 'a folder that is not a repository');
  assert.ok(!('state' in (stateLine(send('git push --mirror', { mode: 'enforce', cwd: plain.dir })))), 'no state when the text rules already refused');
});

test('[push-state] submodule recursion must be off: only false, no, off or 0 pass, in either key', () => {
  for (const key of ['push.recurseSubmodules', 'submodule.recurse']) {
    for (const value of ['false', 'no', 'OFF', '0', 'False']) {
      const r = stateRepo(KZ_URL, [key, value]);
      assert.equal(statePush(r, pinned(r)), 'allow', `${key}=${value}`);
    }
    for (const value of ['true', 'on-demand', 'check', 'only', 'yes', '1', 'maybe', 'nope', 'offline', 'falsey', '10']) {
      const r = stateRepo(KZ_URL, [key, value]);
      assert.equal(statePush(r, folderOnly(r)), 'deny', `${key}=${value}`);
    }
  }
});

test('[push-state] only the literal remote.origin.mirror false is accepted: no, off, 0 and False are not', () => {
  for (const value of ['no', 'off', '0', 'False', 'FALSE', 'true', 'yes']) {
    const r = stateRepo(KZ_URL, ['remote.origin.mirror', value]);
    assert.equal(statePush(r, folderOnly(r)), 'deny', value);
  }
  const ok = stateRepo(KZ_URL, ['remote.origin.mirror', 'false']);
  assert.equal(statePush(ok, folderOnly(ok)), 'allow');
});

test('[push-state] a push url with a control character gives no subject (git never prints an empty one: it falls back to the remote name)', () => {
  for (const url of ['https://example.invalid/a\tb.git', 'https://example.invalid/a\x01b.git', 'https://example.invalid/a\x7fb.git']) {
    const r = stateRepo(KZ_URL, ['remote.origin.pushurl', url]);
    assert.equal(statePush(r, folderOnly(r)), 'deny', JSON.stringify(url));
  }
});

// A program that stands in for git and any other file the guard must not pick: node itself (hard link or copy), which reads `-C <dir> <word>` as a script name.
function fakeProgram(dir, name) {
  fs.mkdirSync(dir, { recursive: true });
  try { fs.linkSync(process.execPath, path.join(dir, name)); } catch { fs.copyFileSync(process.execPath, path.join(dir, name)); }
}

test('[push-state] only absolute PATH entries are searched: an empty, dot or relative entry never finds a git in the working folder of the guard', { skip: process.platform !== 'win32' }, () => {
  const r = stateRepo();
  const here = path.join(root, 'cwd-with-git');
  fakeProgram(here, 'git.exe');
  fakeProgram(path.join(here, 'sub'), 'git.exe');
  const out = sendState(r, pinned(r), { runIn: here, env: { [pathKey]: ['', '.', 'sub', '..', noGitDir].join(path.delimiter) } });
  assert.equal(stateLine(out).state, 'no-git');
  assert.equal(verdictOf(out), 'deny');
});

test('[push-state] only .exe and .com programs are run as git, and a quoted PATH entry is read', { skip: process.platform !== 'win32' }, () => {
  const r = stateRepo();
  const scripts = path.join(root, 'script-git');
  fs.mkdirSync(scripts, { recursive: true });
  for (const name of ['git.cmd', 'git.bat']) fs.writeFileSync(path.join(scripts, name), '@echo off\r\n');
  const out = sendState(r, pinned(r), { env: { [pathKey]: scripts, PATHEXT: '.CMD;.BAT;.EXE' } });
  assert.equal(stateLine(out).state, 'no-git');
  const dirDir = path.join(root, 'dir-git');
  fs.mkdirSync(path.join(dirDir, 'git.exe'), { recursive: true });
  assert.equal(stateLine(sendState(r, pinned(r), { env: { [pathKey]: dirDir, PATHEXT: '.EXE' } })).state, 'no-git', 'a folder named git.exe is not a program');
  const comDir = path.join(root, 'com-git');
  fakeProgram(comDir, 'git.com');
  assert.notEqual(stateLine(sendState(r, pinned(r), { env: { [pathKey]: comDir, PATHEXT: '.COM' } })).state, 'no-git', 'a .com program is run');
  const real = spawnSync('where', ['git'], { encoding: 'utf8' }).stdout.split(/\r?\n/).find((l) => /git\.exe$/i.test(l.trim()));
  assert.ok(real, 'git on the PATH of the test');
  assert.equal(statePush(r, pinned(r), { env: { [pathKey]: `"${path.dirname(real.trim())}"` } }), 'allow');
});

test('[push-state] a git that does not answer within the time limit gives no subject, logged as a timeout', { skip: process.platform !== 'win32' }, () => {
  const r = stateRepo();
  const dir = path.join(root, 'hang-git');
  fakeProgram(dir, 'git.exe');
  const hang = path.join(dir, 'hang.cjs');
  fs.writeFileSync(hang, "if (process.argv.includes('remote.origin.url')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);\n");
  const out = sendState(r, pinned(r), { env: { [pathKey]: dir, PATHEXT: '.EXE', NODE_OPTIONS: `--require ${hang.replace(/\\/g, '/')}` } });
  assert.equal(verdictOf(out), 'deny');
  assert.equal(stateLine(out).state, 'timeout');
});

// ---- an empty url resets the list, legacy remotes and branches files, destinations, carriage returns, one deadline ----
function emptyUrlRepo({ real, remotes }) {
  const id = `empty${++stateN}`;
  const dir = path.join(root, 'state', id);
  fs.mkdirSync(dir, { recursive: true });
  gitIn(dir, 'init', '-q');
  if (real) gitIn(dir, 'remote', 'add', 'origin', KZ_URL);
  gitIn(dir, 'config', '--add', 'remote.origin.url', '');
  if (remotes) {
    fs.mkdirSync(path.join(dir, '.git', 'remotes'));
    fs.writeFileSync(path.join(dir, '.git', 'remotes', 'origin'), `URL: ${KZ_URL}\nPush: +refs/heads/*:refs/heads/*\n`);
  }
  return { dir: `${treeDir}/state/${id}`, url: KZ_URL };
}

test('[push-state] an empty url in the origin block (alone or after a real url) gives no subject, with or without a legacy remotes file', () => {
  for (const [real, remotes] of [[false, true], [true, true], [false, false], [true, false]]) {
    const r = emptyUrlRepo({ real, remotes });
    const out = sendState(r, folderOnly(r));
    assert.equal(verdictOf(out), 'deny', JSON.stringify({ real, remotes }));
    assert.equal(stateLine(out).state, 'not-config-origin', JSON.stringify({ real, remotes }));
  }
});

test('[push-state] an empty url before a real one is refused too (the list is not read as git resolves it, so it fails closed)', () => {
  const r = stateRepo();
  const dir = path.join(root, 'state', `r${stateN}`);
  const cfg = path.join(dir, '.git', 'config');
  fs.writeFileSync(cfg, fs.readFileSync(cfg, 'utf8').replace(/(\[remote "origin"\]\r?\n)/, '$1\turl =\n'));
  assert.equal(spawnSync('git', ['-C', dir, 'remote', 'get-url', '--push', 'origin'], { encoding: 'utf8', env: { ...process.env, HOME: emptyHome, USERPROFILE: emptyHome } }).stdout.trim(), KZ_URL, 'git itself resolves the real url');
  const out = sendState(r, folderOnly(r));
  assert.equal(verdictOf(out), 'deny');
  assert.equal(stateLine(out).state, 'not-config-origin');
});

test('[push-state] a legacy remotes or branches file for origin gives no subject even when the configuration has a real url', () => {
  for (const sub of ['remotes', 'branches']) {
    const r = stateRepo();
    const dir = path.join(root, 'state', `r${stateN}`);
    fs.mkdirSync(path.join(dir, '.git', sub));
    fs.writeFileSync(path.join(dir, '.git', sub, 'origin'), `URL: ${KZ_URL}\nPush: +refs/heads/*:refs/heads/*\n`);
    const out = sendState(r, folderOnly(r));
    assert.equal(verdictOf(out), 'deny', sub);
    assert.equal(stateLine(out).state, 'not-config-origin', sub);
  }
});

test('[push-state] every ref must be a src:dst pair with a branch destination; a bare name is mapped by configuration and gets no subject', () => {
  const r = stateRepo();
  for (const ref of ['main', 'HEAD', 'feat/x', 'main:main HEAD', 'main:refs/tags/x', 'HEAD:HEAD']) {
    const out = send(`git push origin ${ref}`, { mode: 'enforce', allow: [pinned(r)], cwd: r.dir });
    assert.equal(verdictOf(out), 'deny', ref);
    assert.equal(stateLine(out).state, undefined, `${ref}: refused by the text rules, before the state check`);
  }
  for (const ref of ['main:main', 'HEAD:main', 'main:main HEAD:feature', 'refs/heads/a:refs/heads/b']) assert.equal(verdictOf(send(`git push origin ${ref}`, { mode: 'enforce', allow: [pinned(r)], cwd: r.dir })), 'allow', ref);
});

test('[push-state] a carriage return at the end of a value is not trimmed: the url, the ssh command, a mirror and a submodule value fail closed', () => {
  for (const [name, config] of [['url', [['remote.origin.pushurl', 'https://example.invalid/a.git\r']]], ['ssh', [['core.sshCommand', 'ssh -x\r']]],
    ['mirror', [['remote.origin.mirror', 'false\r']]], ['submodule', [['push.recurseSubmodules', 'false\r']]]]) {
    const r = stateRepo(KZ_URL, ...config);
    assert.equal(statePush(r, folderOnly(r)), 'deny', name);
  }
});

// a git stand-in that takes 2.5 s for every query and answers with a url
function slowGit() {
  const dir = path.join(root, `slow-git${++stateN}`);
  fakeProgram(dir, 'git.exe');
  const slow = path.join(dir, 'slow.cjs');
  fs.writeFileSync(slow, "if (process.argv.some((a) => /^(config|remote|rev-parse)$/.test(a.replace(/^.*[\\\\/]/, '')))) {\n  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2500);\n  process.stdout.write('https://example.invalid/kaizen.git\\n');\n  process.exit(0);\n}\n");
  return { [pathKey]: dir, PATHEXT: '.EXE', NODE_OPTIONS: `--require ${slow.replace(/\\/g, '/')}` };
}

test('[push-state] the queries share one deadline: a git that is slow on every call ends as a timeout well before the guard budget', { skip: process.platform !== 'win32' }, () => {
  const r = stateRepo();
  const started = Date.now();
  const out = sendState(r, pinned(r), { env: slowGit() });
  assert.equal(stateLine(out).state, 'timeout');
  assert.equal(verdictOf(out), 'deny');
  assert.ok(Date.now() - started < 11000, `took ${Date.now() - started} ms`);
});

test('[push-state] the queries stop before the deadline of the guard itself, so the state check answers timeout instead of the guard running out of budget', { skip: process.platform !== 'win32' }, () => {
  const r = stateRepo();
  const started = Date.now();
  const out = sendState(r, pinned(r), { env: { ...slowGit(), KAIZEN_GUARD_TEST: '1', KAIZEN_GUARD_BUDGET_MS: '4000' } });
  assert.equal(stateLine(out).state, 'timeout');
  assert.ok(!out.log.some((l) => l.rule === 'guard-budget'));
  assert.ok(Date.now() - started < 6500, `took ${Date.now() - started} ms: the queries ran past the guard budget`);
});

// ---- worker panes run only read-only git and gh commands (critical rule worker-role) ----
const REASON_PUBLISH = 'A worker pane never pushes; the hub pushes.';
const REASON_OTHER = 'A worker pane may only run read-only git and gh commands; the hub does the rest.';
const WORKER_ENVS = [
  ['KAIZEN_ROLE=worker', { KAIZEN_ROLE: 'worker' }],
  ['a .claude-worker config folder', { CLAUDE_CONFIG_DIR: path.join(root, '.claude-worker') }],
  ['a .claude-worker config folder with a trailing slash and other case', { CLAUDE_CONFIG_DIR: `${path.join(root, '.Claude-Worker')}/` }],
];
const W = { KAIZEN_ROLE: 'worker' };
const workerRows = (r) => r.log.filter((l) => l.guard === 'publish-guard' && l.rule === 'worker-role');
// PowerShell lines a worker pane runs that hold no git or gh: a value statement, an assignment, Start-Process with quoted arguments
const PS_NO_GIT = [
  'node C:/repo/tools/memcheck/memcheck.mjs --need 4; "exit=$LASTEXITCODE"',
  "$env:NODE_ENV='development'; $p = Start-Process -FilePath node -ArgumentList 'node_modules/@nestjs/cli/bin/nest.js','start' -WorkingDirectory 'C:\\Projects\\app' -PassThru; \"PID=$($p.Id)\"",
];
const triggerOf = (r) => workerRows(r)[0]?.trigger;
// a worker-role deny: exit 0, one deny row with a fixed reason, and no other rule of the guard answered
const workerDenied = (r, label, reason) => {
  assert.equal(r.status, 0, `${label}: ${r.stderr}`);
  assert.equal(r.decision?.permissionDecision, 'deny', label);
  const rows = workerRows(r);
  assert.deepEqual(rows.map((l) => l.verdict), ['deny'], label);
  assert.ok([REASON_PUBLISH, REASON_OTHER].includes(rows[0].reason), label);
  if (reason) assert.equal(rows[0].reason, reason, label);
  assert.ok(r.decision.permissionDecisionReason.startsWith(rows[0].reason), label);
  assert.deepEqual(r.log.filter((l) => l.rule !== 'worker-role' && l.verdict !== 'info').map((l) => l.rule), [], `${label}: another rule answered`);
};
// a worker-role allow: no output (also in enforce mode), one info row
const workerAllowed = (r, label) => {
  assert.deepEqual([r.status, r.stdout], [0, ''], label);
  assert.deepEqual(workerRows(r).map((l) => l.verdict), ['info'], label);
};

const PUSH_FORMS = ['git push', 'git push origin main', 'git push --force', 'git -C d push', 'git send-pack origin main', 'git subtree push --prefix=x origin main', 'git subtree -P docs push origin main', 'git subtree --prefix docs push origin main',
  'git --config-env core.pager=PAGER push', 'git --config-env=core.pager=PAGER push', 'git -p push', 'git --no-pager push', 'git --exec-path=/x push', 'git --namespace n push', 'git -C d -c k=v push', 'git --git-dir d push',
  'git -c alias.p=push p origin main', 'git -c alias.P=push p', 'git -c alias.p="-p push" p', 'git -c alias.p="push -f" p', 'git -c alias.p="!git push" p', 'git -c alias.a=b -c alias.b=push a', 'git --config-env=alias.p=X p',
  'git $sub origin main', 'git "$sub" origin', 'git $(echo push) origin', 'git `echo push` origin'];
const SUBTREE_COMMIT = ['git subtree add --prefix=x o main', 'git subtree merge --prefix=x main', 'git subtree pull --prefix=x o main'];
const GH_FORMS = ['gh pr merge 1', 'gh -R o/r pr merge 1', 'gh pr create', 'gh pr create --fill', 'gh pr new', 'gh api -X POST repos/o/r/issues', 'gh api --method PUT repos/o/r/x', 'gh api --method=PATCH x', 'gh api -X=PATCH repos/o/r/issues/1',
  'gh api repos/o/r/issues/1 --method PATCH', 'gh api repos/o/r/issues/1 -X PATCH', 'gh api repos/o/r/x -X post', 'gh api -XDELETE repos/o/r/x', 'gh api -f a=b repos/o/r/x', 'gh api -F a=@f x', 'gh api --field a=b x', 'gh api --raw-field a=b x',
  'gh api --input body.json x', 'gh api --input=body.json x', 'gh api -X GET repos/o/r', 'gh api -iX PATCH x', 'gh release create v1', 'gh repo create x --public', 'gh repo sync', 'gh repo sync o/r', 'gh repo sync --source o/r',
  'gh repo clone o/r', 'gh issue create', 'gh issue comment 1 -b x', 'gh pr comment 1 -b x', 'gh pr checkout 3', 'gh workflow run x', 'gh auth login', 'gh $g pr merge 1'];
const NOT_READ_ONLY_GIT = ['git fetch origin', 'git commit -m "x"', 'git checkout -b x', 'git add -A', 'git reset --soft HEAD~1', 'git stash push -m wip', 'git branch -D x', 'git tag v1', 'git remote add o u', 'git config user.name x', 'git help push', 'git -c core.pager=x log'];
const WRAPPED = ['bash -lc \'git push origin main\'', 'wsl -d Ubuntu bash -lc \'cd /home/x && git push\'', 'cmd /c "git push"', 'sudo git push', 'ssh host "git push"', 'wsl -d Ubuntu --exec git -C /home/x push', 'bash -lc \'git status; git -c alias.p=push p\'',
  'bash -lc \'(cd x && git.exe push)\'', 'bash -lc \'gh pr merge 3\'', 'wsl -d Ubuntu bash -lc "gh api -X POST x"', 'sudo gh release create v1', 'wsl -d Ubuntu bash -lc \'git -C "/home/x/my repo" push\'', 'wsl -d Ubuntu bash -lc \'git -c "user.name=A B" push\'',
  'wsl -d Ubuntu bash -lc "git push>/dev/null"', 'bash -lc \'(git push)\'', 'bash -lc \'git push&&echo ok\'', 'bash -lc \'git status|git push\'', 'bash -lc \'{ git push;}\'', 'cmd /c "cd x&&git push"', 'wsl -d Ubuntu bash -lc \'git status\ngit push\'',
  'wsl -d Ubuntu bash -lc \'gh pr create --fill\'', 'wsl -d Ubuntu bash -lc \'gh repo sync --source o/r\''];
// the allowlist: a line that is exactly one read-only command (optionally behind wsl -d <distro> [--exec], with one inert pipe)
const READ_ONLY = ['git status', 'git log --grep push', 'git diff', 'git show HEAD', 'git branch -a', 'git config --get remote.origin.url', 'git log --oneline | head -5', 'wsl -d Ubuntu --exec git -C /home/x log',
  'gh pr view 1', 'gh pr list', 'gh pr status', 'gh pr diff 3', 'gh pr checks 3', 'gh issue view 1', 'gh issue list', 'gh issue status', 'gh repo view', 'gh run view 1', 'gh run list', 'gh release view v1', 'gh release list', 'gh pr view 1 --json title',
  'gh api repos/o/r', 'gh api repos/o/r/pulls -q ".[].title"', 'gh api repos/o/r -H "Accept: application/json"'];
// read-only git and gh that the strict allowlist does not hold: a wrapper, a compound line, an expansion, a mention in a string, an option before the group
const NOW_DENIED = ['gh api --paginate repos/o/r/issues', 'git stash list', 'git log --grep "git push"', 'git -C "$repo" status', 'git -C "$R" log --grep push', 'gh -R o/r pr view 1', 'gh --version', 'gh api "repos/$repo"', 'gh api -H "Accept: application/json" repos/o/r', 'gh api repos/$OWNER/x',
  'wsl -d Ubuntu bash -lc \'git log --grep push\'', 'bash -lc \'git log --grep push\'', 'wsl -d Ubuntu bash -lc "git log --oneline | grep push"', 'sudo git status', 'ssh host "git status"', 'sudo gh pr view 1',
  'wsl -d Ubuntu bash -lc \'git -C "/home/x/my repo" log\'', 'wsl -d Ubuntu bash -lc \'gh api repos/o/r\'', 'wsl -d Ubuntu bash -lc \'git log --grep "git push"\'', 'echo "git push"', 'grep -r "gh pr create" .'];

test('[worker-role] the publish set is denied in every form, in both modes, from any caller, with the push text', () => {
  for (const [label, env] of WORKER_ENVS) {
    for (const cmd of PUSH_FORMS) for (const mode of ['enforce', undefined]) workerDenied(send(cmd, { env, mode }), `${label}: ${cmd} (${mode})`);
    workerDenied(send('git push', { env, mode: 'enforce', ...PS }), `${label}: powershell`, REASON_PUBLISH);
    workerDenied(send('git push', { env, agent: 'worker' }), `${label}: subagent`, REASON_PUBLISH);
  }
  for (const cmd of ['git push', 'git push origin main', 'git send-pack origin main', 'git subtree -P docs push origin main', 'git -p push']) workerDenied(send(cmd, { env: W }), cmd, REASON_PUBLISH);
  for (const cmd of [...PUSH_FORMS.slice(8, 12), ...PUSH_FORMS.slice(23, 24)]) workerDenied(send(cmd, { env: W, ...PS }), `powershell: ${cmd}`);
  for (const cmd of SUBTREE_COMMIT) workerDenied(send(cmd, { env: W }), cmd);
});
test('[worker-role] gh pr create and merge, a gh api write in any form, release, repo and every gh command that is not a read are denied', () => {
  for (const cmd of GH_FORMS) for (const mode of ['enforce', undefined]) workerDenied(send(cmd, { env: W, mode }), `${cmd} (${mode})`);
});
test('[worker-role] git that is not read-only is denied with the general text', () => {
  for (const cmd of NOT_READ_ONLY_GIT) workerDenied(send(cmd, { env: W }), cmd, REASON_OTHER);
});
test('[worker-role] a command line inside a wrapper the parser cannot read is split on separators with its quotes kept together', () => {
  for (const cmd of WRAPPED) workerDenied(send(cmd, { env: W }), cmd);
});
test('[worker-role] a line that is exactly one read-only command is allowed with no output in every mode', () => {
  for (const cmd of READ_ONLY) for (const mode of ['enforce', undefined]) workerAllowed(send(cmd, { env: W, mode }), `${cmd} (${mode})`);
  for (const cmd of ['git status', 'gh pr view 1', '$x = git rev-parse HEAD']) workerAllowed(send(cmd, { env: W, mode: 'enforce', ...PS }), `powershell: ${cmd}`);
});
test('[worker-role] read-only git and gh the strict allowlist does not hold are denied with the general text or the push text', () => {
  for (const cmd of NOW_DENIED) workerDenied(send(cmd, { env: W, mode: 'enforce' }), cmd);
});
test('[worker-role] a command with no mention and literal command words gets no worker-role decision', () => {
  for (const cmd of ['ls', 'ls .git', 'cd .github', 'npm test', 'node -v']) assert.deepEqual(workerRows(send(cmd, { env: W })), [], cmd);
});
test('[worker-role] PowerShell lines with no git or gh (a value statement, an assignment, Start-Process with quoted arguments) get no decision; a push in any segment is still denied', () => {
  for (const cmd of PS_NO_GIT) assert.deepEqual(workerRows(send(cmd, { env: W, ...PS })), [], cmd);
  for (const cmd of ['"x"; git push origin main', "$env:NODE_ENV='x'; node a.js; git push"]) workerDenied(send(cmd, { env: W, mode: 'enforce', ...PS }), cmd, REASON_PUBLISH);
});
test('[worker-role] a Git Bash line with MSYS_NO_PATHCONV=1 before a read-only wsl git command is allowed; the same prefix before a push is denied', () => {
  for (const cmd of ['MSYS_NO_PATHCONV=1 wsl -d Ubuntu --exec git -C /home/x/items ls-files --eol STATUS.md', 'MSYS_NO_PATHCONV=1 wsl -d Ubuntu --exec git -C /home/x/items status --short']) {
    const r = send(cmd, { env: W, mode: 'enforce' });
    assert.notEqual(r.decision?.permissionDecision, 'deny', cmd);
    assert.deepEqual(workerRows(r).map((l) => [l.verdict, l.class]), [['info', 'read-only']], cmd);
  }
  for (const cmd of ['GIT_EXTERNAL_DIFF=x git diff', 'MSYS_NO_PATHCONV=1 GIT_PAGER=x git log']) workerDenied(send(cmd, { env: W, mode: 'enforce' }), cmd, REASON_OTHER);
  for (const cmd of ['MSYS_NO_PATHCONV=1 wsl -d Ubuntu --exec git -C /home/x/items push', 'MSYS_NO_PATHCONV=1 git push origin main']) workerDenied(send(cmd, { env: W, mode: 'enforce' }), cmd, REASON_PUBLISH);
});
test('[worker-role] every decision is logged with the pane, the trigger, a class and the subcommand word, and the log holds no command text or path', () => {
  const allowed = send('git -C "/secret/my repo" log --grep needle', { env: { ...W, KAIZEN_PANE: 'run7-2' } });
  const denied = send('gh api -X POST repos/secret/needle', { env: { ...W, KAIZEN_PANE: 'run7-2' } });
  assert.deepEqual(workerRows(allowed).map((l) => [l.verdict, l.trigger, l.pane, l.class, l.head]), [['info', 'role', 'run7-2', 'read-only', 'log']]);
  assert.deepEqual(workerRows(denied).map((l) => [l.verdict, l.trigger, l.pane, l.class, l.head]), [['deny', 'role', 'run7-2', 'not-allowlisted', 'other']]);
  for (const r of [allowed, denied]) assert.ok(!/secret|needle|my repo/.test(JSON.stringify(r.log)), 'the log holds the command or a path');
  for (const [cmd, cls, head] of [['git push origin main', 'not-allowlisted', 'push'], ['git -c alias.x=status x', 'not-allowlisted', 'other'], ['git $s x', 'not-allowlisted', 'other'], ['$s x', 'non-literal', 'other'], ['git fetch', 'not-allowlisted', 'fetch'], ['gh pr view 1', 'gh-read', 'pr'], ['gh api repos/o/r', 'gh-read', 'api'], ['gh pr merge 1', 'not-allowlisted', 'other']]) {
    assert.deepEqual(workerRows(send(cmd, { env: W })).map((l) => [l.class, l.head]), [[cls, head]], cmd);
  }
});
test('[worker-role] the config folder is resolved before its name is read', () => {
  for (const dir of [`${root}/.claude-worker/.`, `${root}/x/../.claude-worker`, `${root.replace(/\//g, '\\')}\\.claude-worker\\.\\`]) workerDenied(send('git push', { env: { CLAUDE_CONFIG_DIR: dir } }), dir);
  for (const dir of [`${root}/.claude-worker/sub`, `${root}/.claude-worker.old`, `${root}/.claude`, '']) assert.deepEqual(workerRows(send('git push', { env: { CLAUDE_CONFIG_DIR: dir }, mode: 'enforce' })), [], dir);
});
test('[worker-role] the trigger is role or config-dir (the role wins when both are set); the pane tag is kept when plain, otherwise (empty included) invalid, and absent when unset', () => {
  assert.equal(triggerOf(send('git push', { env: W })), 'role');
  assert.equal(triggerOf(send('git push', { env: { CLAUDE_CONFIG_DIR: `${root}/.claude-worker` } })), 'config-dir');
  assert.equal(triggerOf(send('git push', { env: { ...W, CLAUDE_CONFIG_DIR: `${root}/.claude-worker` } })), 'role');
  assert.equal(workerRows(send('git push', { env: { ...W, KAIZEN_PANE: 'run7-2' } }))[0].pane, 'run7-2');
  for (const bad of ['', 'a b', 'x/../y', 'a'.repeat(65), 'run7\nx', '\u001b[31m']) assert.equal(workerRows(send('git push', { env: { ...W, KAIZEN_PANE: bad } }))[0].pane, 'invalid', JSON.stringify(bad));
  assert.ok(!('pane' in workerRows(send('git push', { env: W }))[0]));
});
test('[worker-role] a hatch (for worker-role, push, force-push or pr-create), log mode and an allowlist entry that matches a main session do not lift it', () => {
  for (const rule of ['worker-role', 'push', 'force-push', 'pr-create', 'pr-merge']) workerDenied(send(`# kaizen-allow ${rule}: "the owner asked for a force push"\ngit push`, { env: W, mode: 'enforce' }), rule);
  for (const mode of ['enforce', 'log']) workerDenied(send('# kaizen-allow pr-create: "the owner asked for it"\ngh pr create --fill', { env: W, mode }), `pr-create hatch (${mode})`);
  // an entry that really matches: a main session is let through by the pinned push state, and the same call from a worker pane is a worker-role deny
  const r = stateRepo();
  assert.equal(statePush(r, pinned(r)), 'allow');
  const asWorker = (env) => send('git push origin main:main', { mode: 'enforce', allow: [pinned(r)], cwd: r.dir, env });
  workerDenied(asWorker(W), 'pinned push-state entry');
  workerDenied(asWorker({ CLAUDE_CONFIG_DIR: path.join(root, '.claude-worker') }), 'pinned push-state entry, config folder');
  workerDenied(send('git push', { env: W, mode: 'enforce', allow: [{ ...KZ, rule: 'worker-role', match: '.*' }] }), 'an entry that names worker-role');
});
test('[worker-role] the other rules stay silent for a worker call: no git query runs, even with no git on the path', () => {
  const r = send('git push origin main', { env: { ...W, [pathKey]: noGitDir, PATHEXT: '.EXE;.COM' }, mode: 'enforce', cwd: '@/Projects/Kaizen' });
  workerDenied(r, 'no git on the path');
  assert.deepEqual(r.log.map((l) => l.rule), ['worker-role']);
});
test('[worker-role] a main session is unchanged: other roles and folders do not turn the rule on, and nothing is logged for worker-role', () => {
  for (const env of [{ KAIZEN_ROLE: 'hub' }, { KAIZEN_ROLE: '' }, { CLAUDE_CONFIG_DIR: path.join(root, '.claude') }, { CLAUDE_CONFIG_DIR: path.join(root, '.claude-worker-old') }, {}]) {
    const r = send('git push', { env, mode: 'enforce' });
    assert.equal(r.decision?.permissionDecision, 'deny');
    assert.ok(r.log.some((l) => l.rule === 'push' && l.verdict === 'deny'));
    assert.deepEqual(workerRows(r), [], JSON.stringify(env));
    assert.deepEqual(workerRows(send('gh pr view 1', { env })), [], JSON.stringify(env));
  }
  const wrapped = send('wsl -d Ubuntu bash -lc \'git log --grep push\'', { mode: 'enforce' });
  assert.ok(wrapped.log.some((l) => l.rule === 'unreadable' && l.verdict === 'deny'), 'the ordinary unreadable rule still denies a main session');
});

// ---- correction batch 3: the indirect forms fail closed ----
const R3_DENIED = ['echo push | xargs git', '"$(which git)" push', "echo 'git push' | bash", 'chronic git push', '$GIT push', '$X push',
  'git --config-env=core.fsmonitor=X status', 'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=x GIT_CONFIG_VALUE_0=y git status', 'GIT_EXTERNAL_DIFF=x git diff', 'git grep --open=x foo', 'git grep -iO foo', 'git stash list --output=f', 'git log --outp=f',
  "awk 'BEGIN{system(\"git push\")}'", "perl -e 'system(\"git push\")'", 'echo "git push" | bash', 'which git', 'timeout 5 git log', 'sudo -i chronic git status',
  'wsl -d Ubuntu --exec /usr/lib/git-core/git-push origin main', 'G=git; echo push | xargs $G', 'G=git; sudo $G push', 'G=git; timeout 5 $G push', 'G=git; ssh h $G push', 'rg --pre=git foo push', 'git status # git push', 'echo "git push"', 'grep -r "git push" . | head -3'];
const R3_PUBLISH_DENIED = ["bash <<< 'git push'", "GH_PAGER='git push' gh pr view 1", 'sudo -E chronic git push', 'find . -exec git push \\;', "printf 'pr\\nmerge\\n1' | xargs gh", 'gh pr -b view merge 1', 'gh -R o/r pr merge 1', 'doas git push', 'sudo git push', "wsl -d Ubuntu git status ';' git push origin main", "ssh host git status ';' git push"];
const R3_ALLOWED = ['git status', 'git -C "C:/a b" log --oneline -3', 'gh pr view 12', 'git log --oneline | head -5'];
const R3_NO_DECISION = ['ls .git', 'cd .github', 'npm test'];
// what a main session gets: most of these are not publish commands at all
const R3_MAIN = { "bash <<< 'git push'": ['deny', 'push'], "wsl -d Ubuntu git status ';' git push origin main": ['deny', 'unreadable'], "ssh host git status ';' git push": ['deny', 'unreadable'], 'sudo -E chronic git push': ['deny', 'unreadable'], 'sudo git push': ['deny', 'unreadable'], 'doas git push': ['deny', 'unreadable'], 'gh -R o/r pr merge 1': ['deny', 'pr-merge'], 'echo push | xargs git': ['deny', 'unreadable'], "printf 'pr\\nmerge\\n1' | xargs gh": ['deny', 'unreadable'], 'find . -exec git push \\;': ['deny', 'push'] };
test('[worker-role] r3: every indirect or option form of a commit or publish call is a worker-role deny', () => {
  for (const cmd of R3_DENIED) workerDenied(send(cmd, { env: W, mode: 'enforce' }), cmd, REASON_OTHER);
  for (const cmd of R3_PUBLISH_DENIED) workerDenied(send(cmd, { env: W, mode: 'enforce' }), cmd, REASON_PUBLISH);
  workerDenied(send('git grep -iO foo', { env: W, mode: 'enforce', ...PS }), 'powershell grep -O', REASON_OTHER);
  for (const cmd of ['[void](git commit -m x)', '@(git push)', '!(git push)', '[string](git log)']) workerDenied(send(cmd, { env: W, mode: 'enforce', ...PS }), `powershell: ${cmd}`);
  workerDenied(send('$env:GIT_EXTERNAL_DIFF="x"; git diff', { env: W, mode: 'enforce', ...PS }), 'powershell GIT_ env', REASON_OTHER);
});
test('[worker-role] r3: the ordinary read-only forms are still allowed or get no decision', () => {
  for (const cmd of R3_ALLOWED) workerAllowed(send(cmd, { env: W, mode: 'enforce' }), cmd);
  for (const cmd of R3_NO_DECISION) assert.deepEqual(workerRows(send(cmd, { env: W, mode: 'enforce' })), [], cmd);
  workerAllowed(send('git diff --stat', { env: W, mode: 'enforce', ...PS }), 'powershell git diff --stat');
});
test('[worker-role] r3: a main session gets the same decision as before for the same strings', () => {
  for (const cmd of [...R3_DENIED, ...R3_PUBLISH_DENIED, ...R3_ALLOWED, ...R3_NO_DECISION]) {
    const r = send(cmd, { mode: 'enforce' });
    assert.deepEqual(workerRows(r), [], cmd);
    const got = [r.decision?.permissionDecision ?? 'none', ...r.log.filter((l) => l.verdict !== 'info').map((l) => l.rule).sort()];
    assert.deepEqual(got, R3_MAIN[cmd] ?? ['none'], cmd);
  }
});

// r5 addendum: brace expansion, a launcher with a non-literal word, an environment variable set before git, uppercase and .exe mentions
const A_BRACE = ['{git,} push', '{git,} commit -m x', '{gh,} pr merge 1'];
const A_LAUNCHER = ['nice ${X} push', 'nice ${G:-git} push', 'timeout 5 $G push', 'xargs $G push', 'nice -n 5 timeout 5 $G push', 'env $G push', 'sudo $G push', 'bash -c "$C"', "bash -c 'g\"\"it push'"];
const A_LAUNCHER_PS = ['Start-Process $G push', 'Start-Process ("gi"+"t") commit', '& ("gi"+"t") push', '& ./x.ps1 $y', 'iex $c', 'Invoke-Expression $c'];
const A_ENV_PS = ["$env:git_external_diff='x.cmd'; git diff", "[Environment]::SetEnvironmentVariable('GIT_EXTERNAL_DIFF','x.cmd','Process'); git diff"];
const A_MENTION = ["echo '\"$@\"' | bash -s git push", 'echo "GIT push" | bash', 'echo "git.exe push" | bash', 'echo "gh pr merge 1" | bash', 'echo ${G:-git}', 'echo ${G:-gh}'];

test('[worker-role] r5 addendum: brace expansion, launchers with a non-literal word, an environment variable before git and uppercase or .exe mentions are denied', () => {
  for (const cmd of [...A_BRACE, ...A_LAUNCHER, ...A_MENTION]) workerDenied(send(cmd, { env: W, mode: 'enforce' }), cmd); // the text names a push when the parser can read one
  for (const cmd of [...A_LAUNCHER_PS, ...A_ENV_PS]) workerDenied(send(cmd, { env: W, mode: 'enforce', ...PS }), `powershell: ${cmd}`, REASON_OTHER);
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

test('[worker-role] r6: wsl needs --exec, a PowerShell quote cannot hide a quote, --% and eval-like launchers and script-block runners are denied', () => {
  for (const cmd of T_WSL) { workerDenied(send(cmd, { env: W, mode: 'enforce' }), cmd); workerDenied(send(cmd, { env: W, mode: 'enforce', ...PS }), `powershell: ${cmd}`); }
  for (const cmd of [...T_QUOTE_PS, ...T_PCT_PS, ...T_RUN_PS]) workerDenied(send(cmd, { env: W, mode: 'enforce', ...PS }), `powershell: ${cmd}`);
  for (const cmd of T_EVAL) workerDenied(send(cmd, { env: W, mode: 'enforce' }), cmd);
  workerAllowed(send('wsl -d Ubuntu --exec git -C /home/x status', { env: W, mode: 'enforce' }), 'wsl --exec');
});
test('[worker-role] r7: a PowerShell variable assigned a quoted value gets no decision; a call through a globbed path is denied', () => {
  for (const cmd of T_VALUE_PS) assert.deepEqual(workerRows(send(cmd, { env: W, mode: 'enforce', ...PS })), [], `powershell: ${cmd}`);
  for (const cmd of T_ASSIGN_CALL) workerDenied(send(cmd, { env: W, mode: 'enforce', ...PS }), `powershell: ${cmd}`);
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
test('[worker-role] an alias carrier is denied with the general text, its own class and its own recovery', () => {
  for (const [opts, list] of [[PS, ALIAS_CARRIER_PS], [{}, ALIAS_CARRIER_SH]]) {
    for (const cmd of list) {
      const r = send(cmd, { env: W, mode: 'enforce', ...opts });
      workerDenied(r, `${opts.tool ?? 'Bash'}: ${cmd}`, REASON_OTHER);
      assert.equal(workerRows(r)[0].class, 'alias-carrier', cmd);
      assert.match(r.decision.permissionDecisionReason, /does not define aliases or functions/, cmd);
    }
  }
});
test('[worker-role] a PowerShell quoted argument that ends in a backslash is denied as not allowlisted; the same text in sh stays on the allowlist', () => {
  for (const cmd of TRAILING_BACKSLASH_PS) {
    const r = send(cmd, { env: W, mode: 'enforce', ...PS });
    workerDenied(r, cmd);
    assert.equal(workerRows(r)[0].class, 'not-allowlisted', cmd);
  }
  workerAllowed(send("git log --grep 'a b\\'", { env: W, mode: 'enforce' }), 'sh: trailing backslash');
});
test('[worker-role] the call operator or dot followed by a group is denied as a non-literal command word', () => {
  for (const cmd of NON_LITERAL_CALL_PS) {
    const r = send(cmd, { env: W, mode: 'enforce', ...PS });
    workerDenied(r, cmd, REASON_OTHER);
    assert.equal(workerRows(r)[0].class, 'non-literal', cmd);
  }
});
test('[worker-role] plain read-only lines stay allowed and alias reads get no decision next to the alias-carrier rule', () => {
  for (const cmd of ALLOWED_LINES) for (const opts of [{}, PS]) workerAllowed(send(cmd, { env: W, mode: 'enforce', ...opts }), `${opts.tool ?? 'Bash'}: ${cmd}`);
  for (const cmd of NO_DECISION_PS) assert.deepEqual(workerRows(send(cmd, { env: W, mode: 'enforce', ...PS })), [], cmd);
});
test('[worker-role] a main session gets the same decision for the alias-carrier and trailing-backslash lines: no worker row', () => {
  for (const [opts, list] of [[PS, [...ALIAS_CARRIER_PS, ...TRAILING_BACKSLASH_PS, ...ALLOWED_LINES, ...NO_DECISION_PS, ...NON_LITERAL_CALL_PS]], [{}, [...ALIAS_CARRIER_SH, ...ALLOWED_LINES]]]) {
    for (const cmd of list) {
      const r = send(cmd, { mode: 'enforce', ...opts });
      assert.deepEqual(workerRows(r), [], `${opts.tool ?? 'Bash'}: ${cmd}`);
      assert.deepEqual([r.decision?.permissionDecision ?? 'none', ...r.log.filter((l) => l.verdict !== 'info').map((l) => l.rule).sort()], ['none'], `${opts.tool ?? 'Bash'}: ${cmd}`);
    }
  }
});

test('PowerShell: a list of command names kept as data is not a publish', async () => {
  const commands = ["$required = @('git', 'push')", "$cmds = @('git push', 'git status', 'gh pr view 1')", "$x += @('git','push')", "Get-Process | Where-Object { $_.Name -notin @('git', 'push') }"];
  for (const command of commands) {
    const r = await send(command, { tool: 'PowerShell', mode: 'enforce' });
    assert.deepEqual([r.status, r.stdout], [0, ''], command);
  }
});

test('PowerShell: an assignment or a value that only names git and push is not a publish; a call through a variable still is', () => {
  const answer = (command) => verdictOf(send(command, { ...PS, mode: 'enforce' }));
  for (const command of [
    "$notes = @(\n  'Keep git history linear.'\n  'Never push from a worker.'\n)\n$notes -join \"\x60n\"",
    "$out = @(\n  git remote -v | Select-String push\n  git status --short\n)\n$out",
    "$commits = @(\n  git log --oneline --grep push\n)\n$commits.Count",
    '$r = (& git stash push -m wip)\n$r',
    "$summary = (@(\n  '- git reads are allowed'\n  '- push needs the owner'\n) -join \"\x60n\")\n$summary",
    "$info = @(\n  git branch --show-current\n  Select-String -Path hooks/*.mjs -Pattern push\n)\n$info",
    "$todo = @(\n  'update git docs',\n  'review push rules'\n)\n$todo.Count",
    "$log = @(\n  git log --oneline -5 -- hooks/publish-guard\n  git log --oneline -5 --author push\n)\n$log",
    "$msg = (\"fix: read git groups\x60n\x60n\" +\n  \"The guard now reads push inside a group.\")\n$msg.Length",
    "$sections = @(\n  '## Rules'\n  'Workers never run git commit or push .'\n  '## Notes'\n)\n$sections | Set-Content rules.md",
    "$usage = @(\n  'gh auth status first'\n  'then gh pr view'\n  'and create nothing'\n)\n$usage",
    "$lines.AddRange(@(\n  'update git docs'\n  'review push rules'\n))",
    "$notes += @(\n  'update git docs'\n  'review push rules'\n)",
    "$env:NOTE = (\n  'update git docs ' +\n  'then push by hand')",
    "$b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((\n  'update git docs ' +\n  'then push by hand')))",
    '$n = @( git log --oneline | Select-String push ).Count',
    '$n = ( git log --oneline | Select-String push ).Count',
    '$url = (cd $repo; git log --grep push )',
  ]) assert.equal(answer(command), 'allow', command);
  for (const command of [
    '(& $tool git push)', '$r = (& $tool git push)', 'if (& $runner git push) { 1 }', '$r = (& $tool git push origin main)',
    '$r = (& $env:ComSpec /c git push)', '(& $tool git push) | Out-Null',
  ]) assert.equal(answer(command), 'deny', command);
});

test('PowerShell: a hash key or a switch label named class does not hide a publish in the next block', () => {
  for (const command of [
    "$h = @{\n  class = 'btn'\n}\nif ($x) { & git @('push', 'origin') }",
    "$h = @{ id = 'a'; class = 'btn' }; if ($x) { & git @('push', 'origin') }",
    "switch ($t) { class { & git @('push','origin') } }",
    "foreach (\x24{file name} in git push) { }",
    "foreach ($f <# c #> in git push) { $f }",
  ]) assert.equal(verdictOf(send(command, { ...PS, mode: 'enforce' })), 'deny', command);
});

test('the body of `function name { ... }` is read: a publish in it is found', () => {
  for (const [command, rule] of [
    ['function g { git push origin main; }; g', 'push'],
    ['function g { git "$@"; }; g push origin main', 'unreadable'],
    ['bash -c "function g { git push origin main; }; g"', 'push'],
    ['function g () for i do git push origin main; done; g x', 'unreadable'],
  ]) {
    const r = send(command, { mode: 'enforce' });
    assert.ok(r.log.some((l) => l.rule === rule && l.verdict === 'deny'), `${command}: ${r.log.map((l) => l.rule)}`);
    assert.equal(verdictOf(r), 'deny', command);
  }
  // an array element is data: nothing is defined and nothing is published
  assert.equal(verdictOf(send('words=(function git push)', { mode: 'enforce' })), 'allow');
});

// ---- a commit message holding an apostrophe, written in a form the parser takes for an open quoted string ----
const [LQ, RQ, LOWQ, LS, RS] = ['\u201c', '\u201d', '\u201e', '\u2018', '\u2019']; // typographic double and single quotes
const ANSI = "$'fix: don\\'t crash'";
const CURLY = `${LQ}fix: don't crash${RQ}`;
const here = (open = "'", close = open, body = "fix: don't crash") => `@${open}\n${body}\n${close}@`;
const HERE = here();
// The rules that denied a line, in enforce mode (an empty list: the line passed).
function denied(command, extra = {}) {
  const r = send(command, { mode: 'enforce', ...extra });
  assert.equal(r.status, 0, `${JSON.stringify(command)}: ${r.stderr}`);
  return r.log.filter((l) => l.guard === 'publish-guard' && l.verdict === 'deny').map((l) => l.rule);
}
// Cases are [command, rules] in one shell; every mismatch is listed.
function answers(cases, extra = {}) {
  const got = cases.map(([command]) => [command, denied(command, extra).sort()]);
  assert.deepEqual(got, cases.map(([command, rules]) => [command, [...rules].sort()]));
}

test('[message-forms] an ANSI-C message with an escaped apostrophe after a message option hides no push', () => {
  answers([
    `git commit -m ${ANSI} && git push`, `git commit -am ${ANSI}; git push`, `git commit -m${ANSI}\ngit push`, `git commit --message ${ANSI} || git push`,
    `git commit --message=${ANSI} && git push`, `git commit -m=${ANSI} && git push`, `git commit -m\t${ANSI} | git push`, `git commit -m ${ANSI}\r\ngit push\r\n`,
    "git commit -m $'it\\'s \\'x\\'' ; git push", "git commit -m $'a \\\\\\'b' && git push",
  ].map((c) => [c, ['push']]));
});

test('[message-forms] a PowerShell message in typographic double quotes with a straight apostrophe hides no push', () => {
  answers([
    `git commit -m ${CURLY}; git push`, `git commit -am${CURLY}\ngit push`, `git commit --message=${LOWQ}don't${LQ}; git push`, `git commit --message ${CURLY} && git push`,
    `git commit -m ${LQ}don't"; git push`, `git commit -m "don't${RQ}; git push`, `git commit -m ${LQ}don't ${LQ}${RQ}crash""${RQ}; git push`,
    `git commit -m ${LQ}don't \`${RQ} crash \`"${RQ}; git push`, `git commit -m ${CURLY}\r\ngit push\r\n`,
  ].map((c) => [c, ['push']]), PS);
});

test('[message-forms] a PowerShell here-string with an apostrophe, given to the option or through a variable, hides no push', () => {
  answers([
    `git commit -m ${HERE}; git push`, `git commit -m ${HERE}\ngit push`, `git commit -am${HERE}; git push`, `git commit --message=${HERE}; git push`,
    `git commit -m ${here('"', '"', 'fix: don\'t "crash"')}; git push`, `git commit -m ${here(LS, RS)}; git push`, `git commit -m ${here(LQ, RQ)}; git push`,
    `$m = ${HERE}\ngit commit -m $m; git push`, `\${m}=${HERE}\ngit commit -m $\{m}; git push`, `$script:m += ${here('"')}\ngit commit -m $script:m\ngit push`,
    `git commit -m ${HERE}\ngit push`.replace(/\n/g, '\r\n'), `$m = ${HERE}\ngit commit -m $m\ngit push\n`.replace(/\n/g, '\r\n'),
    `git commit -m @' \t\nfix: don't\n'@; git push`,
  ].map((c) => [c, ['push']]), PS);
});

test('[message-forms] every publishing action is found behind these forms', () => {
  const actions = [['git push --force', 'force-push'], ['git push origin +main', 'force-push'], ['git subtree push --prefix=x origin main', 'push'], ['gh pr create', 'pr-create'],
    ['gh pr merge 1', 'pr-merge'], ['gh release create v1', 'release-create'], ['gh repo sync', 'repo-push'], ['git $sub origin', 'unreadable']];
  answers(actions.map(([c, rule]) => [`git commit -m ${ANSI} && ${c}`, [rule]]));
  answers(actions.map(([c, rule]) => [`git commit -m ${CURLY}; ${c}`, [rule]]), PS);
  answers(actions.map(([c, rule]) => [`git commit -m ${HERE}; ${c}`, [rule]]), PS);
  // one deny is logged per call: a hatch for the plain push shows that the action behind the message is found too
  answers([[`git commit -m ${ANSI} && sudo git push`, ['unreadable']], [`# kaizen-allow push: "the owner said push"\ngit push && git commit -m ${ANSI} && gh pr create`, ['pr-create']]]);
});

test('[message-forms] repeated forms, a quoted opener before a message and an unclosed string of another kind hide nothing', () => {
  answers([
    [`git commit -m ${ANSI} && git commit -m ${ANSI} && git push`, ['push']],
    [`echo "-m $'"; git commit -m ${ANSI} && git push`, ['push']],
  ]);
  answers([
    [`git commit -m ${CURLY}; git commit -m ${CURLY}; git push`, ['push']],
    [`git commit -m ${HERE}; git commit -m ${CURLY}; git push`, ['push']],
    [`git commit -m "fix -m"; git commit -m ${CURLY}; git push`, ['push']],
    [`# pass the text as -m @"\ngit commit -m ${CURLY}; git push`, ['push']],
  ], PS);
});

test('[message-forms] a commit alone, or a message that only talks about a push, is allowed; an unclosed form answers as before', () => {
  answers([
    `git commit -m ${ANSI}`, `git commit -am${ANSI} && git status`, "git commit -m $'don\\'t git push yet'", "git commit --message=$'don\\'t gh pr create yet'",
    "git commit -m $'don\\'t",
  ].map((c) => [c, []]));
  answers([
    `git commit -m ${CURLY}`, `git commit -m ${LQ}don't git push yet${RQ}`, `git commit -m ${HERE}`, `git commit -m ${HERE}; git status`,
    `git commit -m ${here("'", "'", "don't git push yet")}`, `$m = ${here("'", "'", "don't push yet")}\ngit commit -m $m`, `git commit -m ${here('"', '"', "don't gh pr merge")}`,
    `git commit -m ${LQ}don't; git push`,
  ].map((c) => [c, []]), PS);
  // the parser already reads a push in this unclosed here-string
  answers([[`git commit -m @'\ndon't; git push`, ['push']]], PS);
});

test('[message-forms] the hatch and the subagent rule work as before, and a push seen only past a message gets no allowlist subject', () => {
  const push = `git commit -m ${ANSI} && git push origin main:main`;
  assert.deepEqual(denied(`# kaizen-allow push: "the owner said push"\n${push}`), []);
  assert.deepEqual(denied(`# kaizen-allow push: "the owner said push"\ngit commit -m ${HERE}; git push`, PS), []);
  assert.deepEqual(denied(`# kaizen-allow push: "the owner said push"\n${push}`, { agent: 'worker' }), ['push']);
  assert.deepEqual(denied(`# kaizen-allow push: "si, sube"\ngit commit -m ${ANSI} && git push -f`), ['force-push']);
  assert.ok(denied(push, { env: W }).includes('worker-role'));
  assert.deepEqual(denied('git push origin main:main', pushOpts()), [], 'the entry lets a plain push of this repository pass');
  for (const [command, extra] of [[push, {}], [`git commit -m ${HERE}; git push origin main:main`, PS], [`git commit -m ${CURLY}; git push origin main:main`, PS]]) {
    assert.deepEqual(denied(command, pushOpts({ allow: [OPEN], ...extra })), ['push'], command);
  }
});

test('[message-forms] 200,000 characters of unclosed or repeated openers are scanned in one pass', () => {
  const fill = (unit) => unit.repeat(Math.ceil(200000 / unit.length)).slice(0, 200000);
  const bad = [];
  for (const [unit, extra, tail = ''] of [["-m $'", {}], ["-m $'a\\'", {}], [`-m ${LQ} `, PS], [`-m ${LQ}""`, PS], [`-m ${LQ}""`, PS, ' x"'], ["-m @'\n", PS], ['-m @"\n', PS],
    ["-m @'\n", PS, "\n'@"], ["$m = @'\n", PS], ['${', PS], [`-m${LQ}a'${RQ} `, PS], ['-mmmmmmmm ', PS], ['-m          ', PS]]) {
    const start = Date.now();
    denied(fill(unit) + tail, extra);
    if (Date.now() - start > 8000) bad.push(`${JSON.stringify(unit + tail)}: ${Date.now() - start} ms`);
  }
  assert.deepEqual(bad, []);
});

test('[message-forms] a message with no closing quote is read once, however long its text is', () => {
  // the short text comes first: a scan that retries every split of it takes seconds there and would never end on the long one
  for (const length of [31, 200000]) {
    for (const [open, extra] of [["-m $'", {}], [`-m ${LQ}`, PS], ["-m @'\n", PS]]) {
      const start = Date.now();
      denied(`git commit ${open}${'a'.repeat(length)}`, extra);
      assert.ok(Date.now() - start < 8000, `${JSON.stringify(open)} ${length}: ${Date.now() - start} ms`);
    }
  }
});

test('[message-forms] a long unreadable command behind a message is judged without rescanning its words', () => {
  const words = 'git '.repeat(50000);
  const start = Date.now();
  assert.deepEqual(denied(`git commit -m ${ANSI} && sudo ${words}`), []);
  assert.ok(Date.now() - start < 8000, `${Date.now() - start} ms`);
});

// The second reading only adds: a push written as its own segment inside the message text stays denied.
test('[message-forms] a push that only the first reading finds, inside the message text, is still denied', () => {
  const [push] = DENY[0];
  answers([[`git commit -m $'don\\'t; ${push}'`, ['push']]]);
  answers([[`git commit -m ${LQ}don't; it's; ${push} ${RQ}`, ['push']], [`git commit -m ${here("'", "'", `don't\n${push}`)}`, ['push']]], PS);
});

test('[message-forms] 200,000 characters of unclosed here-string openers cost less than one second more than plain text', () => {
  const fill = (unit) => unit.repeat(Math.ceil(200000 / unit.length)).slice(0, 200000);
  // the best of three runs, against a line of the same shape with no opener, so a busy machine slows both
  const best = (command) => Math.min(...[1, 2, 3].map(() => { const start = Date.now(); denied(command, PS); return Date.now() - start; }));
  for (const quote of ["'", '"']) {
    const extra = best(fill(`-m @${quote}\n`)) - best(fill(`-x @${quote}\n`));
    assert.ok(extra < 1000, `${quote}: ${extra} ms more`);
  }
});

// ---- local-merge: a merge or a pull of another branch into main, master, develop or developer ----
const PROTECTED = ['main', 'master', 'develop', 'developer'];
let mergeN = 0;
// A repository with one commit, an origin remote with a tracking ref, a sub folder and `current` checked out (`commit: false` = unborn HEAD).
function mergeRepo(current = 'main', { commit = true } = {}) {
  const name = `m${++mergeN}`;
  const dir = path.join(root, 'merge', name);
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  gitIn(dir, 'init', '-q', '-b', commit ? 'main' : current);
  gitIn(dir, 'remote', 'add', 'origin', KZ_URL);
  if (commit) {
    gitIn(dir, '-c', 'user.name=x', '-c', 'user.email=x@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'chore: init');
    gitIn(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    gitIn(dir, 'checkout', '-q', '-B', current);
  }
  return `${treeDir}/merge/${name}`;
}
const ON = Object.fromEntries(PROTECTED.map((b) => [b, mergeRepo(b)]));
const MAIN = ON.main;
const FEAT = mergeRepo('feat/x');
const approvedFor = (repo, branch = 'main', until = '2999-12-31') => ({ repo, branch, plan: 'plan.md', until });
const inFeat = { cwd: FEAT };

// publish-guard in enforce mode (mode: null writes no config, so log mode) in a fresh home; `approved` = the approved-work list, `rules` = per-rule modes.
function merge(command, { cwd = MAIN, approved, rules, mode = 'enforce', ...opts } = {}) {
  const home = fs.mkdtempSync(path.join(root, 'home-'));
  if (approved !== undefined) {
    fs.mkdirSync(path.join(home, 'state'), { recursive: true });
    fs.writeFileSync(path.join(home, 'state', 'approved-work.json'), typeof approved === 'string' ? approved : JSON.stringify(approved));
  }
  if (rules) fs.writeFileSync(path.join(home, 'guards.json'), JSON.stringify({ guards: { 'publish-guard': { mode, rules } }, allow: [] }));
  return send(command, { home, cwd, mode: rules ? null : mode, ...opts });
}
const rowsOf = (r) => r.log.map((l) => `${l.rule}:${l.verdict}`).join(',');
// '' when the call got exactly this verdict, from local-merge alone ('none': no output and no local-merge or budget row)
function answered(r, verdict) {
  if (r.status !== 0) return `exit ${r.status}: ${r.stderr.trim()}`;
  const got = r.decision?.permissionDecision ?? 'none';
  if (got !== verdict) return `expected ${verdict}, got ${got} (rows ${rowsOf(r)})`;
  if (verdict === 'none') return r.stdout === '' && !r.log.some((l) => l.rule === 'local-merge' || l.rule === 'guard-budget') ? '' : `output ${r.stdout}, rows ${rowsOf(r)}`;
  return rowsOf(r) === `local-merge:${verdict}` ? '' : `rows ${rowsOf(r)}`;
}
// Every case ([command, options] or a command) gets `verdict`; `common` applies to all of them.
function every(verdict, cases, common = {}, run = merge) {
  const bad = [];
  for (const c of cases) {
    const [command, opts = {}] = Array.isArray(c) ? c : [c];
    const problem = answered(run(command, { ...common, ...opts }), verdict);
    if (problem) bad.push(`${command} -> ${problem}`);
  }
  assert.deepEqual(bad, []);
}

test('[local-merge] a merge into main, master, develop or developer is denied, with a fixed reason and a Recover line', () => {
  every('deny', PROTECTED.map((b) => ['git merge feat/x', { cwd: ON[b] }]));
  const first = merge('git merge feat/x').decision.permissionDecisionReason;
  const second = merge('git merge topic-zz', { cwd: ON.develop }).decision.permissionDecisionReason;
  assert.equal(first, second, 'the reason never depends on the command, the folder or the branch');
  assert.match(first, /Recover: .*kaizen-allow local-merge: "/);
});

test('[local-merge] a subagent is denied and told to ask the orchestrator, not to use the hatch', () => {
  const r = merge('git merge feat/x', { agent: 'worker' });
  assert.equal(answered(r, 'deny'), '');
  assert.match(r.decision.permissionDecisionReason, /Recover: .*orchestrator/);
  assert.ok(!r.decision.permissionDecisionReason.includes('kaizen-allow'));
});

test('[local-merge] a merge into any other branch, or into a detached HEAD, passes', () => {
  const detached = mergeRepo('main');
  gitIn(detached, 'checkout', '-q', '--detach');
  every('none', [['git merge main', inFeat], ['git pull origin main', inFeat], ['git merge feat/x', { cwd: mergeRepo('main2') }], ['git merge feat/x', { cwd: mergeRepo('feature/main') }],
    ['git merge feat/x', { cwd: mergeRepo('release') }], ['git merge feat/x', { cwd: detached }]]);
});

test('[local-merge] the first commit of a repository counts: a merge into an unborn main is denied', () => {
  every('deny', ['git merge feat/x'], { cwd: mergeRepo('main', { commit: false }) });
});

test('[local-merge] an earlier checkout or switch of the same line says which branch the merge lands on', () => {
  every('deny', ['git checkout main && git merge feat/x', 'git switch main; git merge feat/x', 'git checkout -q master && git merge feat/x', 'git checkout -b develop && git merge feat/x',
    'git switch -c developer && git merge feat/x', `git -C ${FEAT} checkout main && git -C ${FEAT} merge feat/x`, 'git checkout main && git pull origin feat/x'], inFeat);
  every('none', ['git switch -c x && git merge main', 'git checkout -b x && git merge main', 'git checkout feat/x && git merge main', 'git switch feat/x; git merge main', 'git checkout main && git switch feat/x && git merge main']);
  // a switch in another folder moves nothing here, and a checkout of paths switches no branch
  every('none', [`git -C ${mergeRepo('feat/x')} checkout main && git merge feat/x`, 'git checkout main -- a.txt && git merge feat/x'], inFeat);
  every('deny', [`git -C ${FEAT} checkout x && git merge feat/x`]);
});

test('[local-merge] the folder is the one the command names: cd, pushd and the -C chain', () => {
  const base = path.posix.basename(MAIN);
  every('deny', [`cd ${MAIN} && git merge feat/x`, `pushd ${MAIN}; git merge feat/x`, `git -C ${MAIN} merge feat/x`, `cd ${treeDir}/merge && git -C ${base} merge feat/x`,
    `git -C ${treeDir} -C merge/${base} merge feat/x`, `git -C ${MAIN}/sub merge feat/x`, ['git merge feat/x', { cwd: `${MAIN}/sub` }]], inFeat);
  every('none', [`cd ${FEAT} && git merge main`, `git -C ${FEAT} merge main`]);
});

test('[local-merge] every form that names something to merge is a finding', () => {
  every('deny', ['git merge --ff-only feat/x', 'git merge --no-ff feat/x', 'git merge --squash feat/x', 'git merge --no-ff -m "bring the work in" feat/x', 'git merge -s ours feat/x',
    'git merge -X theirs feat/x', 'git merge --strategy=recursive feat/x', 'git merge origin/develop', 'git merge wip/main', 'git merge develop@{u}', 'git merge origin/main feat/x',
    'git -c core.editor=true merge feat/x', 'git.exe merge feat/x', 'git status && git merge feat/x', 'echo $(git merge feat/x)', ['git merge origin/main', { cwd: ON.develop }]]);
});

test('[local-merge] abort, continue, quit, a merge with no ref, the own remote copy and other commands pass', () => {
  every('none', ['git merge --abort', 'git merge --continue', 'git merge --quit', 'git merge', 'git merge --no-ff', 'git merge -m "sync"', 'git merge -s ours',
    'git merge origin/main', 'git merge --ff-only origin/main', 'git merge @{u}', 'git merge @{upstream}', 'git merge main@{u}', ['git merge origin/develop', { cwd: ON.develop }],
    'git merge-base main feat/x', 'git mergetool', 'git log --grep merge', 'git commit -m "git merge feat/x later"', 'echo git merge feat/x', 'git subtree merge --prefix=x feat/x']);
});

test('[local-merge] a pull of another branch into a protected branch is denied; a plain pull and a pull of the same branch pass', () => {
  every('deny', ['git pull origin feature', 'git pull --ff-only origin feature', 'git pull --no-rebase origin feature', 'git pull --rebase origin feature', 'git -c pull.ff=only pull origin feat/x']);
  every('none', ['git pull', 'git pull origin', 'git pull origin main', 'git pull --ff-only origin main', 'git pull --rebase', 'git pull --ff-only', 'git pull --strategy ours origin main', ['git pull origin feature', inFeat]]);
});

test('[local-merge] PowerShell, bash -c and powershell -Command are read', () => {
  every('deny', ['git merge feat/x', '& git merge feat/x', 'git pull origin feature', 'powershell -Command "git merge feat/x"',
    [`Set-Location ${MAIN}; git merge feat/x`, inFeat], ['git checkout main; git merge feat/x', inFeat]], PS);
  every('deny', ['bash -c "git merge feat/x"', [`bash -c "cd ${MAIN} && git merge feat/x"`, inFeat]]);
  every('none', ['git merge origin/main', "git merge '@{u}'", 'git merge --abort'], PS);
});

// ---- through wsl: a fake wsl (KAIZEN_GUARD_WSL) maps the Linux paths onto the temporary tree and logs each call ----
const wslLog = path.join(root, 'fake-wsl.log');
const fakeWsl = path.join(root, 'fake-wsl.mjs');
fs.writeFileSync(fakeWsl, `import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
const args = process.argv.slice(2);
let i = 0;
let distro = null;
if (args[i] === '-d') { distro = args[i + 1]; i += 2; }
const argv = args.slice(i + 1);
fs.appendFileSync(${JSON.stringify(wslLog)}, JSON.stringify({ distro, argv }) + '\\n');
// a folder named /slow stands for a git that does not answer in time
if (argv.includes('/slow')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);
const mapped = argv.map((a) => (/^\\/(?!\\/)/.test(a) ? ${JSON.stringify(treeDir)} + a : a));
const r = spawnSync(mapped[0], mapped.slice(1), { stdio: ['inherit', 'pipe', 'inherit'] });
process.stdout.write((r.stdout ?? Buffer.alloc(0)).toString('utf8').replace(new RegExp(${JSON.stringify(reEscape(treeDir))}, 'gi'), ''));
process.exit(r.status ?? 1);
`);
const lx = (repo) => repo.slice(treeDir.length); // the repository as the fake Linux side names it
const unc = (repo) => `//wsl.localhost/Ubuntu${lx(repo)}`;
const wslCalls = () => (fs.existsSync(wslLog) ? fs.readFileSync(wslLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const wslMerge = (command, opts = {}) => {
  fs.writeFileSync(wslLog, '');
  return merge(command, { ...opts, env: { KAIZEN_GUARD_TEST: '1', KAIZEN_GUARD_WSL: fakeWsl, ...opts.env } });
};
const WSL = 'MSYS_NO_PATHCONV=1 wsl -d Ubuntu --exec git';

test('[local-merge][wsl] a merge through wsl --exec is judged by the branch read inside wsl', () => {
  const r = wslMerge(`${WSL} -C ${lx(MAIN)} merge feat/x`);
  assert.equal(answered(r, 'deny'), '');
  const calls = wslCalls();
  assert.ok(calls.length && calls.every((c) => c.distro === 'Ubuntu' && c.argv[0] === 'git'), JSON.stringify(calls));
  every('deny', [`wsl --exec git -C ${lx(MAIN)} merge feat/x`, [`wsl -d Ubuntu --exec git -C ${lx(MAIN)} pull origin feat/x`, PS],
    `${WSL} -C ${lx(FEAT)} checkout main && ${WSL} -C ${lx(FEAT)} merge feat/x`], inFeat, wslMerge);
  // a checkout on the Windows side moves nothing inside wsl
  every('none', [`${WSL} -C ${lx(FEAT)} merge main`, [`${WSL} -C ${lx(MAIN)} merge origin/main`], `git checkout main && ${WSL} -C ${lx(FEAT)} merge main`], inFeat, wslMerge);
});

test('[local-merge][wsl] a wsl repository is opened only by an entry that names it as //wsl.localhost/<distro>/<path>', () => {
  const cmd = `${WSL} -C ${lx(MAIN)} merge feat/x`;
  every('none', [cmd], { approved: [approvedFor(unc(MAIN))] }, wslMerge);
  every('deny', [[cmd, { approved: [approvedFor(MAIN)] }], [cmd, { approved: [approvedFor(unc(MAIN), 'develop')] }],
    [`wsl --exec git -C ${lx(MAIN)} merge feat/x`, { approved: [approvedFor(unc(MAIN))] }]], {}, wslMerge);
});

test('[local-merge][wsl] a folder that cannot be read inside wsl is an ask, never a refusal', () => {
  every('ask', [`${WSL} merge feat/x`, `${WSL} -C relative/dir merge feat/x`, `${WSL} -C '$HOME/x' merge feat/x`, `${WSL} -C /no-such-folder merge feat/x`,
    [`${WSL} -C ${lx(MAIN)} merge feat/x`, { env: { WSLENV: 'GIT_DIR/u' } }]], {}, wslMerge);
});

test('[local-merge] an approved-work entry for the repository and the protected branch opens it', () => {
  const approved = [approvedFor(MAIN), approvedFor(FEAT)];
  every('none', ['git merge feat/x', 'git pull origin feature', ['git merge feat/x', { cwd: `${MAIN}/sub` }], ['git checkout main && git merge feat/x', inFeat],
    ['git merge feat/x', { agent: 'worker' }]], { approved });
});

test('[local-merge] an expired entry, one for another branch or repository, or one that opens only one of two merges leaves the deny', () => {
  every('deny', [['git merge feat/x', { approved: [approvedFor(MAIN, 'main', '2000-01-01')] }], ['git merge feat/x', { approved: [approvedFor(MAIN, 'develop')] }],
    ['git merge feat/x', { approved: [approvedFor(FEAT)] }], ['git merge feat/x', { approved: [] }],
    [`git -C ${MAIN} merge feat/x && git -C ${ON.develop} merge feat/x`, { approved: [approvedFor(MAIN)] }]]);
});

test('[local-merge] an approved-work list that cannot be read is an ask', () => {
  every('ask', [['git merge feat/x', { approved: '{' }], ['git merge feat/x', { approved: '{}' }]]);
});

test('[local-merge] the hatch opens it only with the owner words in quotes, and only for the main thread', () => {
  const r = merge('# kaizen-allow local-merge: "si, mergea la rama"\ngit merge feat/x');
  assert.deepEqual([r.status, r.stdout], [0, '']);
  assert.ok(r.log.some((l) => l.rule === 'local-merge' && l.verdict === 'allow' && l.hatch), rowsOf(r));
  every('deny', ['# kaizen-allow local-merge: the owner said so\ngit merge feat/x', '# kaizen-allow local-merge: ""\ngit merge feat/x', '# kaizen-allow push: "merge it"\ngit merge feat/x',
    ['# kaizen-allow local-merge: "merge it"\ngit merge feat/x', { agent: 'worker' }], ['# kaizen-allow local-merge: "merge it"\ngit merge feat/x', { agent: 'main' }]]);
});

test('[local-merge] a variable or substitution that hides the ref, the branch or the folder is an ask', () => {
  every('ask', ['git merge $BRANCH', 'git merge "$BRANCH"', 'git merge $(cat branch.txt)', 'git merge `cat branch.txt`', 'git pull origin $BRANCH', 'git -C "$d" merge feat/x',
    'cd "$d" && git merge feat/x', 'git checkout "$b" && git merge feat/x']);
  every('ask', ['git merge $branch', 'git merge (Get-Content branch.txt)', 'git -C $d merge feat/x', 'Set-Location $d; git merge feat/x'], PS);
  every('none', ['git -C "$d" merge --abort']);
  const reason = (name) => merge(`git merge $${name}`).decision?.permissionDecisionReason;
  assert.equal(reason('FIRST_REF'), reason('OTHER_REF'), 'a fixed reason');
  assert.ok(!String(reason('OTHER_REF')).includes('OTHER_REF'));
});

test('[local-merge] on a branch that is not protected a hidden ref says nothing: the branch is read first', () => {
  every('none', ['git merge $BRANCH', 'git merge "$(cat branch.txt)"', 'git pull origin $BRANCH', ['git merge $branch', PS], ['git merge (Get-Content branch.txt)', PS]], inFeat);
});

test('[local-merge] --git-dir and --work-tree name the repository, and a message the first reading misreads hides no merge', () => {
  every('deny', [`git --git-dir=${MAIN}/.git --work-tree=${MAIN} merge feat/x`, `git --git-dir ${MAIN}/.git --work-tree ${MAIN} merge feat/x`], inFeat);
  every('deny', ["git commit -m $'don\\'t stop'; git merge feat/x"]);
  every('ask', ['git --git-dir="$d" merge feat/x'], inFeat);
  every('ask', [`${WSL} -C ${lx(MAIN)} --git-dir=/x/.git merge feat/x`], {}, wslMerge);
});

test('[local-merge] a checkout of a path switches no branch, a switch to the previous branch is an ask, and option values are not refs', () => {
  every('deny', ['git checkout . && git merge feat/x', 'git checkout ./a.txt && git merge feat/x', 'git merge -qm "sync" feat/x', 'git pull --depth 1 origin feature']);
  every('ask', ['git switch - && git merge feat/x', 'git checkout - && git merge feat/x'], inFeat);
  every('none', ['git pull --depth 1 origin main', 'git checkout --detach && git merge feat/x', 'git checkout -t origin/topic && git merge main', 'git merge -F msg.txt', 'git merge --into-name main']);
});

test('[local-merge] a git that fails or cannot run is an ask, never an error exit', () => {
  const plain = path.join(root, 'merge', 'not-a-repo');
  fs.mkdirSync(plain, { recursive: true });
  every('ask', [['git merge feat/x', { cwd: `${treeDir}/merge/not-a-repo` }], `git -C ${treeDir}/merge/no-such-folder merge feat/x`, ['git merge feat/x', { env: { [pathKey]: noGitDir } }]]);
});

test('[local-merge] a git.exe planted in the repository folder never runs', { skip: process.platform !== 'win32' }, () => {
  const repo = mergeRepo('main');
  const marker = path.join(root, 'planted-merge.txt').replace(/\\/g, '/');
  const trap = path.join(root, 'planted-merge.cjs').replace(/\\/g, '/');
  try { fs.linkSync(process.execPath, `${repo}/git.exe`); } catch { fs.copyFileSync(process.execPath, `${repo}/git.exe`); }
  // the planted program is node: this preload writes the marker only when it runs under the name git.exe
  fs.writeFileSync(trap, `if (/[\\\\/]git\\.exe$/i.test(process.execPath)) require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');\n`);
  const r = merge('git merge feat/x', { cwd: repo, env: { NODE_OPTIONS: `--require "${trap}"`, NoDefaultCurrentDirectoryInExePath: undefined } });
  assert.equal(fs.existsSync(marker), false, 'the planted program ran');
  assert.equal(answered(r, 'deny'), '', 'the real git answered');
});

test('[local-merge] a git that times out is an ask within the budget, and the other rules still answer', () => {
  every('ask', [`${WSL} -C /slow merge feat/x`, `${WSL} -C /slow merge a; ${WSL} -C /slow merge b; ${WSL} -C /slow merge c`], {}, wslMerge);
  const r = wslMerge(`${WSL} -C /slow merge feat/x; git push`);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.decision?.permissionDecision, 'deny');
  assert.ok(r.log.some((l) => l.rule === 'push' && l.verdict === 'deny') && !r.log.some((l) => l.rule === 'guard-budget'), rowsOf(r));
});

test('[local-merge] log mode answers nothing and logs would-deny or would-ask, without the branch or the folder', () => {
  // without guards.json the whole guard logs; with the rule entry only this rule does
  for (const opts of [{ mode: null }, { rules: { 'local-merge': 'log' } }]) {
    for (const [command, verdict] of [['git merge feat/secret-zz', 'would-deny'], ['git merge $BRANCH', 'would-ask']]) {
      const r = merge(command, opts);
      assert.deepEqual([r.status, r.stdout, rowsOf(r)], [0, '', `local-merge:${verdict}`], `${command} ${r.stderr}`);
      assert.ok(!JSON.stringify(r.log).includes('secret-zz') && !JSON.stringify(r.log).includes('/merge/'));
    }
  }
  assert.equal(merge('git push', { rules: { 'local-merge': 'log' } }).decision?.permissionDecision, 'deny', 'the other rules keep the guard mode');
});

test('[local-merge] the other rules of the line keep their answers next to it', () => {
  const r = merge('git merge feat/x && git push origin main:main', { mode: null });
  assert.deepEqual([r.status, r.stdout], [0, '']);
  assert.deepEqual(r.log.map((l) => `${l.rule}:${l.verdict}`).sort(), ['local-merge:would-deny', 'push:would-deny']);
});

test('[local-merge] in a worker pane the worker rule alone decides', () => {
  for (const command of ['git merge feat/x', '# kaizen-allow local-merge: "merge it"\ngit merge feat/x']) {
    const r = merge(command, { env: { KAIZEN_ROLE: 'worker' } });
    assert.equal(r.decision?.permissionDecision, 'deny', command);
    assert.deepEqual([...new Set(r.log.map((l) => l.rule))], ['worker-role'], command);
  }
});

test('[local-merge] a line with no git merge or git pull starts no git process', () => {
  const trace = path.join(root, 'merge-git-trace.log');
  const env = { GIT_TRACE: trace.replace(/\\/g, '/') };
  for (const command of ['git status', 'git log --grep merge', 'git commit -m "git merge later"', 'echo git merge x', 'git merge-base main feat/x', 'git checkout main', 'git switch -c x', `cd ${MAIN} && git fetch origin`]) {
    assert.equal(answered(merge(command, { env }), 'none'), '', command);
    assert.ok(!fs.existsSync(trace), command);
  }
  merge('git merge feat/x', { env });
  assert.ok(fs.existsSync(trace), 'the trace does see the git calls of a merge');
  for (const command of [`${WSL} -C ${lx(MAIN)} status`, `${WSL} -C ${lx(FEAT)} checkout main`]) {
    wslMerge(command);
    assert.deepEqual(wslCalls(), [], command);
  }
});

test('[local-merge] a checkout counts for the same folder however the line or the hook input spells it', () => {
  const win = (p) => (process.platform === 'win32' ? p.replace(/\//g, '\\') : p);
  every('deny', [FEAT, win(FEAT)].flatMap((cwd) => [
    [`git checkout main && git -C ${FEAT} merge feat/x`, { cwd }],
    [`git checkout main && cd ${FEAT} && git merge feat/x`, { cwd }],
    [`git -C ${FEAT} checkout main && git merge feat/x`, { cwd }]]));
  every('none', [MAIN, win(MAIN)].flatMap((cwd) => [
    [`git checkout feat/x && cd ${MAIN} && git merge main`, { cwd }],
    [`git -C ${MAIN} switch feat/x && git merge main`, { cwd }]]));
});

test('[local-merge][wsl] a folder inside wsl with and without a trailing slash is one folder', () => {
  every('deny', [`${WSL} -C ${lx(FEAT)} checkout main && ${WSL} -C ${lx(FEAT)}/ merge feat/x`, `${WSL} -C ${lx(FEAT)}/ checkout main && ${WSL} -C ${lx(FEAT)} merge feat/x`], inFeat, wslMerge);
  every('none', [`${WSL} -C ${lx(MAIN)} switch -c new && ${WSL} -C ${lx(MAIN)}/ merge feat/x`], {}, wslMerge);
});

test('[local-merge] a bundled or glued option that creates a branch is read', () => {
  every('none', ['git checkout -qb foo origin/main && git merge feat/x', 'git switch -qc foo origin/main && git merge feat/x', 'git switch --create=foo && git merge feat/x',
    'git checkout -bfix && git merge feat/x', 'git checkout -qb fix main && git merge feat/x', 'git switch --force-create=fix && git merge feat/x', 'git checkout --orphan=fix && git merge feat/x']);
  every('deny', ['git checkout -qB main origin/main && git merge feat/x', 'git checkout -bdevelop && git merge feat/x', 'git checkout -qb develop feat/x && git merge feat/x',
    'git switch -cdevelop && git merge feat/x', 'git switch -qC main feat/x && git merge feat/x', 'git switch --create=develop && git merge feat/x', 'git switch --force-create=main && git merge feat/x',
    'git checkout --orphan=master && git merge feat/x'], inFeat);
  every('ask', ['git checkout -b$name && git merge feat/x', 'git switch --create="$name" && git merge feat/x'], inFeat);
});

test('[local-merge] an option value that reads --abort hides no merge', () => {
  every('deny', ['git merge -m --abort feat/x', 'git merge -m "--quit" feat/x', 'git merge feat/x -m --continue', 'git merge --message --abort feat/x', 'git merge -qm --quit feat/x',
    'git merge -- --abort']);
  every('none', ['git merge -m "sync" --abort', 'git merge --no-edit --continue']);
});

test('[local-merge] a pull whose only operand the shell expands is an ask on a protected branch', () => {
  const sh = ['git pull $args', 'git pull "$ref"', 'git pull $(cat x.txt)', 'git pull `cat x.txt`', 'git pull --rebase $args'];
  const ps = ['git pull $args', 'git pull @args', 'git pull --ff-only @params', 'git pull (Get-Content x.txt)', 'git pull @(gc x.txt)'];
  every('ask', sh);
  every('ask', [...ps, 'git pull origin @args', 'git merge @args'], PS);
  every('none', sh, inFeat);
  every('none', ps, { ...inFeat, ...PS });
  every('none', ['git pull --depth $n', 'git pull --depth $n origin']);
});

test('[local-merge] a cd in a subshell or an inner shell moves the folder only for the commands inside it', () => {
  // from a feature branch, a cd to a repository on main stays inside
  every('none', [`(cd ${MAIN} && git status); git merge feat/x`, `(cd ${MAIN}) && git merge feat/x`, `(cd ${MAIN}; git log) || git merge feat/x`, `out=$(cd ${MAIN} && git log -1); git merge feat/x`,
    `echo "$(cd ${MAIN}; git log -1)" && git merge feat/x`, `bash -c "cd ${MAIN} && git status"; git merge feat/x`, `bash -c "cd ${MAIN}"; bash -c "git merge feat/x"`,
    `echo $(cd ${MAIN}) $(git merge feat/x)`, `cd ${MAIN} | cat; git merge feat/x`, `echo x | cd ${MAIN}; git merge feat/x`, `cd ${MAIN} & git merge feat/x`], inFeat);
  // and from main, a cd to a feature branch does not hide the merge after it
  every('deny', [`(cd ${FEAT} && git status); git merge feat/x`, `x=$(cd ${FEAT}); git merge feat/x`, `bash -c "cd ${FEAT}"; git merge feat/x`]);
  every('deny', [`(cd ${MAIN} && git merge feat/x)`, `(cd ${MAIN}; git log | head -1; git merge feat/x)`, `(cd ${MAIN} && echo $(git merge feat/x))`, `echo $(cd ${MAIN} && git merge feat/x)`,
    `bash -c "cd ${MAIN}; git merge feat/x"`, `cd ${MAIN} && echo $(git merge feat/x)`, `cd ${MAIN} && bash -c "git merge feat/x"`, `eval "cd ${MAIN}" && git merge feat/x`], inFeat);
  // PowerShell: $( ) runs in the shell itself, so its cd stays; a second powershell is its own shell
  every('deny', [`$x = $(cd ${MAIN}); git merge feat/x`], { ...inFeat, ...PS });
  every('none', [`powershell -Command "cd ${MAIN}"; git merge feat/x`], { ...inFeat, ...PS });
});

test('[local-merge] a switch to - goes back to what the folder was on before the last switch of the line', () => {
  every('none', ['git checkout main && git pull && git checkout - && git merge main', 'git switch main && git switch - && git merge main', 'git switch -c x && git switch - && git switch - && git merge main'], inFeat);
  every('deny', ['git checkout main && git checkout feat/x && git checkout - && git merge feat/x', 'git checkout main && git checkout - && git checkout - && git merge feat/x'], inFeat);
  every('deny', ['git switch -c x && git switch - && git merge x']);
  every('ask', ['git checkout $b && git checkout main && git checkout - && git merge feat/x', `git -C ${MAIN} checkout x && git checkout - && git merge feat/x`], inFeat);
});

test('[local-merge] a pull is judged by the source of its refspec, and full ref names are read', () => {
  every('deny', ['git pull origin feature:main', 'git pull origin +feature:main']);
  every('none', ['git pull origin main:main', 'git pull origin +main', 'git pull origin refs/heads/main', 'git merge refs/remotes/origin/main', 'git merge remotes/origin/main']);
});

test('[local-merge] a deny outweighs an ask of the same line', () => {
  every('deny', ['git merge $BRANCH; git merge feat/x', 'git merge $BRANCH feat/x', 'git merge feat/x $BRANCH']);
});

test('[local-merge] a tracking checkout and a created branch with a start point say where the merge lands', () => {
  every('deny', ['git checkout -t origin/main && git merge feat/x', 'git checkout --track origin/develop && git merge feat/x',
    'git checkout -B main origin/main && git merge feat/x', 'git switch -C main HEAD && git merge feat/x',
    'git checkout -b develop origin/main && git merge feat/x', 'git switch --create develop HEAD && git merge feat/x'], inFeat);
});

test('[local-merge] the GIT_DIR prefix, an absolute folder after an unknown cd, and --strategy as two words', () => {
  every('deny', [`GIT_DIR=${MAIN}/.git GIT_WORK_TREE=${MAIN} git merge feat/x`, `cd "$d" && cd ${MAIN} && git merge feat/x`, `cd "$d" && git -C ${MAIN} merge feat/x`], inFeat);
  every('ask', ['cd "$d" && git -C sub merge feat/x']);
  every('none', ['git merge --strategy ours', 'git merge -X theirs --strategy-option ours']);
});

test('[local-merge] the git queries share 8 seconds and leave the last 3 of the budget', () => {
  const slow = (command, env = {}) => {
    const home = fs.mkdtempSync(path.join(root, 'home-'));
    const r = send(command, { home, cwd: MAIN, mode: 'enforce', env: { KAIZEN_GUARD_TEST: '1', KAIZEN_GUARD_WSL: fakeWsl, ...env } });
    assert.equal(answered(r, 'ask'), '');
    return JSON.parse(fs.readFileSync(path.join(home, 'logs', 'runs.jsonl'), 'utf8').trim()).ms;
  };
  assert.ok(slow(`${WSL} -C /slow merge a; ${WSL} -C /slow merge b`) < 10000, 'shared cap');
  assert.ok(slow(`${WSL} -C /slow merge a`, { KAIZEN_GUARD_BUDGET_MS: '6000' }) < 5500, 'reserve');
});

// ---- suite: a push that takes code to main asks for the green result of the whole suite for that commit ----
let suiteN = 0;
const gitSays = (dir, ...args) => {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, HOME: emptyHome, USERPROFILE: emptyHome, XDG_CONFIG_HOME: emptyHome } });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
// A repository on `branch` whose main is one commit ahead of origin/main with `change`; `suite: false` leaves the suite runner out.
function suiteRepo({ suite = true, branch = 'main', change = 'app.mjs' } = {}) {
  const id = `r${++suiteN}`;
  const dir = path.join(root, 'suite', id);
  fs.mkdirSync(path.join(dir, 'tools', 'suite'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'docs'));
  gitSays(dir, 'init', '-q', '-b', 'main');
  gitSays(dir, 'config', 'user.name', 't');
  gitSays(dir, 'config', 'user.email', 't@example.invalid');
  fs.writeFileSync(path.join(dir, 'docs', 'a.md'), 'a\n');
  fs.writeFileSync(path.join(dir, 'base.mjs'), 'export const base = 1;\n');
  if (suite) fs.writeFileSync(path.join(dir, 'tools', 'suite', 'suite.mjs'), '// suite\n');
  const commit = (message) => { gitSays(dir, 'add', '-A'); gitSays(dir, 'commit', '-qm', message); return gitSays(dir, 'rev-parse', 'HEAD'); };
  commit(`base ${id}`);
  gitSays(dir, 'remote', 'add', 'origin', KZ_URL);
  gitSays(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  if (change) fs.writeFileSync(path.join(dir, change), 'change\n');
  const head = change ? commit(`change ${id}`) : gitSays(dir, 'rev-parse', 'HEAD');
  gitSays(dir, 'branch', 'feat');
  if (branch !== 'main') gitSays(dir, 'checkout', '-q', '-b', branch);
  return { dir: `${treeDir}/suite/${id}`, real: dir, head, commit };
}
const newHome = (guards) => {
  const home = fs.mkdtempSync(path.join(root, 'home-'));
  if (guards) fs.writeFileSync(path.join(home, 'guards.json'), JSON.stringify({ guards: { 'publish-guard': guards }, allow: [] }));
  return home;
};
const greenResult = (commit, over = {}) => ({ commit, ended: '2026-01-01T00:00:00.000Z', seconds: 1, files: 1, checks: { ok: 1, warn: 0, fail: 0 }, fail: [], flaky: [], ...over });
function putResult(home, commit, result = greenResult(commit)) {
  fs.mkdirSync(path.join(home, 'state', 'suite'), { recursive: true });
  fs.writeFileSync(path.join(home, 'state', 'suite', `${commit}.json`), typeof result === 'string' ? result : JSON.stringify(result));
}
const suiteRows = (r) => r.log.filter((l) => l.rule === 'suite').map((l) => l.verdict);
// A verdict must not depend on how loaded the machine is: more time for the git reads, unless a test is about the time itself.
const ROOMY = { KAIZEN_GUARD_TEST: '1', KAIZEN_PUBLISH_SUITE_MS: '11000' };
const pushTo = (repo, command = 'git push origin main', { realTime = false, env = {}, ...opts } = {}) => {
  const r = send(command, { cwd: repo.dir, env: { ...(realTime ? {} : ROOMY), ...env }, ...opts });
  assert.equal(r.status, 0, `${command}: ${r.stderr}`);
  return r;
};
// The cases whose suite rows are not `expected`.
const suiteOff = (expected, cases, repo) => cases.map((c) => (Array.isArray(c) ? c : [c, {}])).flatMap(([command, opts]) => {
  const got = suiteRows(pushTo(repo, command, opts));
  return got.join() === expected.join() ? [] : [`${command} ${JSON.stringify(opts)}: ${got}`];
});

test('suite result: a push of code to main with no result is recorded once for each session and commit, before the push rule', () => {
  const repo = suiteRepo();
  const home = newHome();
  const first = pushTo(repo, 'git push origin main', { home, session: 'one' });
  assert.deepEqual([first.stdout, rowsOf(first)], ['', 'suite:would-deny,push:would-deny']);
  assert.ok(!JSON.stringify(first.log).includes(repo.head) && !JSON.stringify(first.log).includes('/suite/r'), 'no commit and no folder in the log');
  assert.deepEqual(suiteRows(pushTo(repo, 'git push origin main', { home, session: 'one' })), ['would-deny']);
  assert.deepEqual(suiteRows(pushTo(repo, 'git push origin main', { home, session: 'two' })), ['would-deny', 'would-deny']);
  fs.writeFileSync(path.join(repo.real, 'more.mjs'), 'more\n');
  repo.commit('more');
  assert.equal(suiteRows(pushTo(repo, 'git push origin main', { home, session: 'one' })).length, 3, 'another commit is another line');
});

test('suite result: every spelling of a push to main is asked, and a push that goes elsewhere or only deletes is not', () => {
  const repo = suiteRepo();
  assert.deepEqual(suiteOff(['would-deny'], [
    'git push origin main', 'git push origin HEAD:main', 'git push origin main:heads/main', 'git push origin feat:refs/heads/main', 'git push origin +main',
    'git push', 'git push origin', 'git push -u origin HEAD', 'git push origin feat main', 'git push -o ci.skip origin main', 'git push --tags origin main', 'git push --recurse-submodules on-demand origin main',
    'git push origin main 2>&1 | tail -5', 'bash -c "git push origin main"', ['& git push origin main', PS], ['git push origin main', { agent: 'worker' }],
    [`git -C ${repo.dir} push origin main`, { cwd: '@/' }], [`cd ${repo.dir} && git push`, { cwd: '@/' }],
  ], repo), []);
  assert.deepEqual(suiteOff([], [
    'git push origin feat', 'git push origin main:feat', 'git push origin mainline', 'git push origin :main', 'git push --delete origin main', 'git push -d origin main',
    'git push --dry-run origin main', 'git push -un origin main', 'git push --help', 'git push --tags', 'git push origin tag main', 'git status', 'echo git push origin main',
  ], repo), []);
  const other = suiteRepo({ branch: 'topic' });
  assert.deepEqual(suiteOff([], ['git push', 'git push origin', 'git push origin HEAD', 'git add -A && git commit -m x && git push', 'git pull && git push origin HEAD'], other), []);
  // a hook input with no folder: nothing says that a push with no refspec goes to main
  assert.deepEqual(suiteRows(send('git push')), []);
});

test('suite result: a green result of the commit in the guard home is the proof; a red, damaged or other one is not', () => {
  const repo = suiteRepo();
  const asked = (result) => { const home = newHome(); if (result !== undefined) putResult(home, repo.head, result); return suiteRows(pushTo(repo, 'git push origin main', { home })); };
  assert.deepEqual(asked(greenResult(repo.head)), []);
  assert.deepEqual(asked(greenResult(repo.head, { flaky: ['a.test.mjs'], checks: { ok: 1, warn: 2, fail: 0 } })), [], 'a flake and a warning are no failure');
  for (const result of [
    greenResult(repo.head, { fail: ['a.test.mjs'] }), greenResult(repo.head, { checks: { ok: 1, warn: 0, fail: 1 } }), greenResult('b'.repeat(40)),
    greenResult(repo.head, { fail: '' }), greenResult(repo.head, { files: 0 }), { commit: repo.head, checks: { fail: 0 }, fail: [] }, { commit: repo.head }, '{', 'null', '',
  ]) assert.deepEqual(asked(result), ['would-deny'], JSON.stringify(result));
  const elsewhere = newHome();
  putResult(elsewhere, 'b'.repeat(40));
  assert.deepEqual(suiteRows(pushTo(repo, 'git push origin main', { home: elsewhere })), ['would-deny']);
});

test('suite result: the home of a checkout is read when the guard home has no result of the commit, and its own result wins', () => {
  const second = path.join(emptyHome, '.claude', 'kaizen'); // the guard of these tests runs with this user home
  const rows = (repo, own) => { const home = newHome(); if (own) putResult(home, repo.head, own); return suiteRows(pushTo(repo, 'git push origin main', { home })); };
  const green = suiteRepo();
  putResult(second, green.head);
  assert.deepEqual(rows(green), []);
  assert.deepEqual(rows(green, greenResult(green.head, { fail: ['a.test.mjs'] })), ['would-deny']);
  assert.deepEqual(rows(green, '{'), ['would-deny'], 'a damaged result of its own is a missing proof');
  const red = suiteRepo();
  putResult(second, red.head, greenResult(red.head, { fail: ['a.test.mjs'] }));
  assert.deepEqual(rows(red), ['would-deny']);
  assert.deepEqual(rows(red, greenResult(red.head)), []);
});

test('suite result: a push of docs and config only, of nothing new, or from a repository with no suite is not asked', () => {
  for (const options of [{ change: 'notes.md' }, { change: 'config.yml' }, { change: null }, { suite: false }]) {
    assert.deepEqual(suiteRows(pushTo(suiteRepo(options))), [], JSON.stringify(options));
  }
  const plain = suiteRepo({ suite: false });
  assert.deepEqual(suiteOff([], ['git push upstream main', 'git commit -m x && git push origin main', 'git merge feat && git push', 'git checkout feat && git push'], plain), []);
  // code renamed into a document is still a change of code, and a setting that narrows a diff to a folder narrows nothing here
  const renamed = suiteRepo({ change: null });
  fs.renameSync(path.join(renamed.real, 'base.mjs'), path.join(renamed.real, 'base.md'));
  renamed.commit('rename');
  assert.deepEqual(suiteRows(pushTo(renamed)), ['would-deny']);
  const narrow = suiteRepo();
  gitSays(narrow.real, 'config', 'diff.relative', 'true');
  assert.deepEqual(suiteRows(pushTo(narrow, 'git push origin main', { cwd: `${narrow.dir}/docs` })), ['would-deny']);
});

test('suite result: a push whose destination, folder, source or commit cannot be read is one info line', () => {
  const repo = suiteRepo();
  assert.deepEqual(suiteOff(['info'], [
    'git push origin $BRANCH', 'git push origin "$(cat x)":main', 'git push $REMOTE main', 'cd "$d" && git push origin main', 'git -C "$d" push', 'git push origin nosuch:main',
    'git push upstream main', 'git push https://example.invalid/x.git main', 'git commit -m x && git push origin main', 'git merge feat && git push',
    'git checkout feat && git push', 'git switch feat && git push origin HEAD:main', 'git push --all', 'git push --mirror origin', "git push origin 'refs/heads/*:refs/heads/*'",
    'git push origin :', 'git push --repo=origin', 'sudo git push origin main', 'git $sub origin main', 'git -c alias.p=push p origin main',
    'wsl -d Ubuntu --exec git -C /x push origin main', ['git push @args', PS],
  ], repo), []);
  assert.deepEqual(suiteRows(send('git push origin main')), ['info'], 'a hook input with no folder');
  const r = pushTo(repo, 'git push upstream secret-zz:main');
  assert.ok(!JSON.stringify(r.log).includes('secret-zz') && !JSON.stringify(r.log).includes('/suite/r'), 'fixed text only');
});

test('suite result: in enforce it denies first and names the command, and one owner line covers it and not the push', () => {
  const repo = suiteRepo();
  const both = { mode: 'enforce', rules: { suite: 'enforce' } };
  const run = (command, opts = {}) => pushTo(repo, command, { home: newHome(both), ...opts });
  const denied = run('git push origin main');
  assert.deepEqual([denied.decision.permissionDecision, rowsOf(denied)], ['deny', 'suite:deny']);
  assert.match(denied.decision.permissionDecisionReason, /`node tools\/suite\/suite\.mjs --jobs 6`.*kaizen-allow suite: "/);
  const allowed = run('# kaizen-allow suite: "si, sube sin la suite"\ngit push origin main');
  assert.deepEqual([allowed.decision.permissionDecision, rowsOf(allowed)], ['deny', 'suite:allow,push:deny']);
  assert.equal(rowsOf(run('# kaizen-allow push: "si, sube"\ngit push origin main')), 'suite:deny');
  const worker = run('git push origin main', { agent: 'worker' }).decision.permissionDecisionReason;
  assert.ok(/orchestrator/.test(worker) && !worker.includes('kaizen-allow'), worker);
  assert.equal(rowsOf(run('git push origin main', { env: { KAIZEN_ROLE: 'worker' } })), 'worker-role:deny');
  // the mode of the guard does not reach the rule: it records until its own entry says otherwise
  assert.equal(rowsOf(pushTo(repo, 'git push origin main', { home: newHome({ mode: 'enforce' }) })), 'suite:would-deny,push:deny');
  // a rule with an entry of its own does not go before it: the deny would end the line with nothing recorded
  assert.equal(rowsOf(pushTo(repo, 'git push origin main', { home: newHome({ mode: 'enforce', rules: { push: 'enforce' } }) })), 'suite:would-deny,push:deny');
  const proven = newHome(both);
  putResult(proven, repo.head);
  assert.equal(rowsOf(pushTo(repo, 'git push origin main', { home: proven })), 'push:deny');
});

test('suite result: the reads share one time', { skip: process.platform !== 'win32' }, () => {
  const repo = suiteRepo();
  const dir = path.join(root, 'shared-suite-git');
  fakeProgram(dir, 'git.exe');
  const calls = path.join(dir, 'calls.log');
  const slow = path.join(dir, 'slow.cjs');
  fs.writeFileSync(slow, `if (/git\\.exe$/i.test(process.execPath)) {\n  const fs = require('node:fs');\n  fs.appendFileSync(${JSON.stringify(calls)}, process.argv.slice(1).join(' ') + '\\n');\n  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.SLOW_MS));\n  fs.writeSync(1, (process.argv.includes('ls-tree') ? '100644 blob ' : '') + 'a'.repeat(40) + '\\n');\n  process.exit(0);\n}\n`);
  const ask = (command, ms) => {
    fs.rmSync(calls, { force: true });
    const r = pushTo(repo, command, { realTime: true, env: { [pathKey]: dir, PATHEXT: '.EXE', NODE_OPTIONS: `--require ${slow.replace(/\\/g, '/')}`, SLOW_MS: String(ms) } });
    return { rows: rowsOf(r), asked: fs.readFileSync(calls, 'utf8').split('\n').filter((l) => /--verify|ls-tree|--name-only/.test(l)).length };
  };
  const shared = ask('git push origin main', 1200);
  assert.equal(shared.rows, 'suite:info,push:would-deny');
  assert.ok(shared.asked >= 1 && shared.asked <= 3, `asked ${shared.asked}`);
  assert.deepEqual(ask('git push origin main:main', 2400), { rows: 'suite:info,push:would-deny', asked: 0 });
});

test('suite result: an error of the rule is one info line and never blocks the push', () => {
  const broken = suiteRepo();
  fs.appendFileSync(path.join(broken.real, '.git', 'config'), '\n[broken\n');
  const logged = pushTo(broken);
  assert.deepEqual([logged.stdout, rowsOf(logged)], ['', 'suite:info,push:would-deny']);
  const repo = suiteRepo();
  const noGit = pushTo(repo, 'git push origin main', { env: { [pathKey]: noGitDir, PATHEXT: '.EXE;.COM' } });
  assert.deepEqual([noGit.stdout, rowsOf(noGit)], ['', 'suite:info,push:would-deny']);
  const enforced = pushTo(broken, 'git push origin main', { home: newHome({ mode: 'enforce', rules: { suite: 'enforce' } }) });
  assert.equal(rowsOf(enforced), 'suite:info,push:deny', 'no refusal of the core, even with the rule in enforce');
});

test('suite result: a folder of the push on another host, or a pipe, is never opened by the rule', () => {
  const repo = suiteRepo();
  const trace = path.join(root, 'suite-git-trace.log');
  const env = { GIT_TRACE: trace.replace(/\\/g, '/') };
  assert.deepEqual(suiteOff(['info'], [
    ['git -C //host.invalid/share push origin main', { env }], ['git -C //./pipe/kaizen-none push origin main', { env }],
    ['cd //host.invalid/share && git push origin main', { env }], ['git --git-dir=//host.invalid/share/x push origin main', { env }],
    // git for Windows reads `/??/` as the prefix of a device path, so `/??/UNC/host/share` is a share too; here it names a local folder
    ...(process.platform === 'win32' ? [[`git -C '/??/${repo.dir}' push origin main`, { env }]] : []),
    ['git push origin main', { env, cwd: '//host.invalid/share' }], ['git -C \\\\host.invalid\\share push', { ...PS, env }],
  ], repo), []);
  assert.ok(!fs.existsSync(trace), 'no git ran');
  pushTo(repo, 'git push origin main', { env });
  assert.ok(fs.existsSync(trace), 'the trace does see the git calls of the rule');
});

test('suite result: the commit asked is the one the refspec names, not the one checked out', () => {
  const repo = suiteRepo();
  gitSays(repo.real, 'checkout', '-q', 'feat');
  fs.writeFileSync(path.join(repo.real, 'feat.mjs'), 'feat\n');
  const feat = repo.commit('feat');
  gitSays(repo.real, 'checkout', '-q', 'main');
  const rows = (green, command) => { const home = newHome(); putResult(home, green); return suiteRows(pushTo(repo, command, { home })); };
  assert.deepEqual(rows(repo.head, 'git push origin main'), []);
  assert.deepEqual(rows(repo.head, 'git push origin feat:main'), ['would-deny']);
  assert.deepEqual(rows(feat, 'git push origin feat:main'), []);
  assert.deepEqual(rows(feat, 'git push origin main'), ['would-deny']);
});

test('suite result: the suite is looked for in the commit pushed', () => {
  const repo = suiteRepo({ suite: false });
  gitSays(repo.real, 'checkout', '-q', 'feat');
  fs.mkdirSync(path.join(repo.real, 'tools', 'suite'), { recursive: true });
  fs.writeFileSync(path.join(repo.real, 'tools', 'suite', 'suite.mjs'), '// suite\n');
  repo.commit('suite');
  assert.deepEqual(suiteRows(pushTo(repo, 'git push origin main')), []);
  gitSays(repo.real, 'checkout', '-q', 'main');
  assert.deepEqual(suiteRows(pushTo(repo, 'git push origin feat:main')), ['would-deny']);
});

test('suite result: the reader of docs and config cannot be loaded', () => {
  const copy = path.join(root, 'copy');
  fs.cpSync(path.join(path.dirname(guard), '..'), path.join(copy, 'hooks'), { recursive: true }); // no tools folder beside it
  const repo = suiteRepo();
  const home = newHome();
  const r = spawnSync(process.execPath, [path.join(copy, 'hooks', 'publish-guard', 'publish-guard.mjs')], { input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'x', tool_name: 'Bash', tool_input: { command: 'git push origin main' }, cwd: repo.dir }), encoding: 'utf8', env: { ...process.env, HOME: emptyHome, USERPROFILE: emptyHome, KAIZEN_GUARD_HOME: home } });
  assert.equal(r.status, 0, r.stderr);
  const log = fs.readFileSync(path.join(home, 'logs', 'guards.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.deepEqual(log.map((l) => `${l.rule}:${l.verdict}`), ['suite:info', 'push:would-deny']);
  assert.match(log[0].reason, /^the rule itself failed/);
});

test('suite result: every push, source and reading of a line is asked, and only a move before the push counts', () => {
  const repo = suiteRepo();
  gitSays(repo.real, 'branch', 'old', 'HEAD~1');
  assert.deepEqual(suiteOff(['would-deny'], [
    'git push origin feat && git push origin main', 'git push origin $X; git push origin main', 'git push origin old:main feat:main',
    "git tag -m $'it\\'s' v1 && git push origin main", 'git fetch origin && git push origin main', 'git add -A && git push origin main',
    'git push origin main && git switch feat', 'git push origin main && git commit -m x', 'git checkout feat && git push origin main',
  ], repo), []);
  assert.deepEqual(suiteOff(['info'], [
    'git rebase x && git push origin main', 'git reset --hard x && git push origin main', 'git cherry-pick x && git push origin main',
    'git revert x && git push', 'git am x && git push', 'git update-ref refs/heads/main x && git push', 'git pull && git push', 'git push --branches origin',
  ], repo), []);
});

test('suite result: with no remote named, the configured push remote is asked', () => {
  const repo = suiteRepo();
  gitSays(repo.real, 'remote', 'add', 'fork', 'https://example.invalid/fork.git');
  gitSays(repo.real, 'update-ref', 'refs/remotes/fork/main', 'HEAD');
  gitSays(repo.real, 'config', 'branch.main.pushRemote', 'fork');
  assert.deepEqual(suiteRows(pushTo(repo, 'git push')), []);
});

test('suite result: the reads fetch nothing that a partial clone lacks, and see the commit pushed and not its replacement', () => {
  const repo = suiteRepo();
  gitSays(repo.real, 'replace', 'HEAD', 'HEAD~1');
  assert.deepEqual(suiteRows(pushTo(repo)), ['would-deny']);
  const ran = path.join(root, 'ssh-ran').replace(/\\/g, '/');
  for (const [key, value] of [['extensions.partialClone', 'origin'], ['remote.origin.promisor', 'true'], ['remote.origin.url', 'ssh://host.invalid/x.git'], ['core.sshCommand', `echo ran > '${ran}' #`]]) gitSays(repo.real, 'config', key, value);
  assert.deepEqual(suiteRows(pushTo(repo, `git push origin ${'1'.repeat(40)}:main`)), ['info']);
  assert.ok(!fs.existsSync(ran), 'no program of the repository ran');
});

test('suite result: the ordinary ways of naming a folder on a drive are still asked, and a push inside WSL keeps its own words', () => {
  const repo = suiteRepo();
  const [parent, name] = [repo.dir.slice(0, repo.dir.lastIndexOf('/')), repo.dir.slice(repo.dir.lastIndexOf('/') + 1)];
  assert.deepEqual(suiteOff(['would-deny'], [
    [`git -C ${name} push origin main`, { cwd: parent }], 'git --git-dir=.git push origin main', 'git --git-dir .git --work-tree . push origin main',
    'GIT_DIR=.git git push origin main', [`GIT_DIR=${name}/.git GIT_WORK_TREE=${name} git push origin main`, { cwd: parent }],
  ], repo), []);
  const wsl = pushTo(repo, 'wsl -d Ubuntu --exec git -C /x push origin main').log.find((l) => l.rule === 'suite');
  assert.deepEqual([wsl.verdict, /inside WSL/.test(wsl.reason)], ['info', true]);
});

test('suite result: a dry run, a call for help and a delete are silent by every spelling, and more branches than named are one info line', () => {
  const repo = suiteRepo();
  assert.deepEqual(suiteOff([], [
    'git push -n origin main', 'git push -fn origin main', 'git push -h', 'git push --dry origin main', 'git push --del origin main', 'git push --he',
  ], repo), []);
  assert.deepEqual(suiteOff(['info'], ['git push --al', 'git push --mir origin', 'git push --b origin'], repo), []);
  // the value of -o is not read as more letters
  assert.deepEqual(suiteOff(['would-deny'], ['git push -onodeploy origin main', 'git push -o dnh origin main'], repo), []);
});

test('suite result: a folder at the path of the suite is no suite', () => {
  const repo = suiteRepo({ suite: false });
  fs.mkdirSync(path.join(repo.real, 'tools', 'suite', 'suite.mjs'), { recursive: true });
  fs.writeFileSync(path.join(repo.real, 'tools', 'suite', 'suite.mjs', 'x.txt'), 'x\n');
  repo.commit('a folder');
  assert.deepEqual(suiteRows(pushTo(repo)), []);
});

test('suite result: a commit whose tree git cannot read is one info line, never silence', () => {
  const repo = suiteRepo();
  const tree = gitSays(repo.real, 'rev-parse', 'HEAD:tools');
  fs.rmSync(path.join(repo.real, '.git', 'objects', tree.slice(0, 2), tree.slice(2)), { force: true });
  assert.deepEqual(suiteRows(pushTo(repo)), ['info']);
});

test('suite result: a rule of the guard in enforce by its own entry still leaves the record of the suite', () => {
  const repo = suiteRepo();
  for (const [rule, command] of [['push', 'git push origin main'], ['force-push', 'git push -f origin main'], ['unreadable', 'git push origin main; git $sub origin main']]) {
    const r = pushTo(repo, command, { home: newHome({ mode: 'log', rules: { [rule]: 'enforce' } }) });
    assert.deepEqual([r.decision.permissionDecision, rowsOf(r)], ['deny', `suite:would-deny,${rule}:deny`], rule);
  }
});

test('[push-state] a folder of a clone that only looks like a bare repository is not read as one', () => {
  const nested = nestedBare(fs.mkdtempSync(path.join(root, 'nested-')));
  fs.appendFileSync(`${nested.lib}/config`, `[remote "origin"]\n\turl = ${KZ_URL}\n`);
  assert.equal(stateLine(send('git push origin main:main', { mode: 'enforce', cwd: nested.lib })).state, 'not-config-origin');
});

test('suite result: a filter that cannot be turned off does not keep the files of a push from being read', () => {
  const repo = suiteRepo();
  plantNamed({ dir: repo.real, run: 'true' });
  assert.deepEqual(suiteRows(pushTo(repo)), ['would-deny']);
});

test('suite result: a list of files over the limit of git says that it is too large', () => {
  const repo = suiteRepo({ change: null });
  for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(repo.real, `module-${i}.mjs`), 'code\n');
  repo.commit('many');
  const r = pushTo(repo, 'git push origin main', { env: { KAIZEN_GUARD_MAX_BUFFER: '300' } });
  assert.deepEqual(r.log.filter((l) => l.rule === 'suite').map((l) => [l.verdict, l.reason]), [['info', 'the answer of git is too large to be read, so the suite result of this push is not asked']]);
});

test('suite result: a moved submodule is code, also where .gitmodules says to ignore it', () => {
  const repo = suiteRepo({ change: null });
  const link = (commit, message) => {
    gitSays(repo.real, 'update-index', '--add', '--cacheinfo', `160000,${commit},sm`);
    gitSays(repo.real, 'commit', '-q', '--allow-empty', '-m', message);
  };
  fs.writeFileSync(path.join(repo.real, '.gitmodules'), '[submodule "sm"]\n\tpath = sm\n\turl = ./sm\n\tignore = all\n');
  gitSays(repo.real, 'add', '.gitmodules');
  link(repo.head, 'sm');
  gitSays(repo.real, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  link(gitSays(repo.real, 'rev-parse', 'HEAD'), 'move');
  assert.deepEqual(suiteRows(pushTo(repo)), ['would-deny']);
});
