import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const guard = fileURLToPath(new URL('./publish-guard.mjs', import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-publish-guard-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

// mode: 'enforce' writes a guards.json that sets publish-guard to enforce; without it the guard runs in log mode.
let n = 0;
// '@' before a slash stands for a drive letter, so the file holds no drive-letter path
const drive = (t) => (typeof t === 'string' ? t.replace(/@(?=[\\/])/g, 'C:') : t);
function send(command, { tool = 'Bash', agent, mode, env = {}, cwd, allow = [], session, home = fs.mkdtempSync(path.join(root, 'home-')) } = {}) {
  if (mode) fs.writeFileSync(path.join(home, 'guards.json'), JSON.stringify({ guards: { 'publish-guard': { mode } }, allow: allow.map((a) => ({ ...a, match: drive(a.match) })) }));
  const input = JSON.stringify({ hook_event_name: 'PreToolUse', session_id: session ?? `s${++n}`, tool_name: tool, tool_input: { command: drive(command) }, ...(cwd ? { cwd: drive(cwd) } : {}), ...(agent ? { agent_id: 'a1', agent_type: agent } : {}) });
  const r = spawnSync(process.execPath, [guard], { input, encoding: 'utf8', env: { ...process.env, KAIZEN_GUARD_HOME: home, ...env } });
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
  ["git ('push') origin main", 'unreadable', PS], ["gh ('pr') ('create')", 'unreadable', PS], ["gh pr ('merge') 1", 'unreadable', PS],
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
const KZ = { guard: 'publish-guard', rule: 'push', match: '^@/Projects/Kaizen$', reason: 'owner allows pushes to this repository' };
const pushOpts = (extra = {}) => ({ mode: 'enforce', allow: [KZ], cwd: '@/Projects/Kaizen', ...extra });
const verdictOf = (r) => r.decision?.permissionDecision ?? 'allow';

test('[push-subject] a push from the allowlisted repository passes and the log names the entry', () => {
  for (const [cmd, opts] of [['git push', {}], ['git push origin main', {}], ['git -C @/Projects/Kaizen push', { cwd: '@/x' }], ['git -C Kaizen push', { cwd: '@/Projects' }],
    ['git -C . push', {}], ['git push', { cwd: 'c' + ':\\Projects\\Kaizen\\' }], ['git push', { tool: 'PowerShell' }]]) {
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
  const plain = ['git push', 'git push origin', 'git push origin main', 'git push origin main:main', 'git push origin feat/x-1.2:refs/heads/feat_y', 'git -C @/Projects/Kaizen push origin main', 'git -C . push', 'git -C Kaizen push'];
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
  assert.equal(line.allowEntry, `1:${crypto.createHash('sha256').update(drive(KZ.match)).digest('hex').slice(0, 12)}`);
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
  assert.deepEqual(deniedWithOpenEntry(['HEAD:refs/tags/x', 'main:refs/meta/config', 'x:refs/remotes/origin/y', 'refs/tags/v1', 'main:HEAD', 'main refs/notes/x', 'HEAD:tags/v9', 'HEAD:meta/config', 'main:remotes/origin/x', 'feat/x', 'refs/heads/feat/x', 'main:heads/a/b'].map((r) => [`git push origin ${r}`, {}])), []);
  for (const r of ['HEAD:main', 'main:main', 'main', 'HEAD', 'refs/heads/x:refs/heads/y', 'refs/tags/v1:main', 'main:refs/heads/main', 'main:heads/main', 'feat/x-1.2:main']) assert.equal(verdictOf(send(`git push origin ${r}`, openOpts())), 'allow', r);
});

test('[push-subject] raw text with braces (Bash) or a backtick or non-ASCII character (either shell) in any word gives no subject', () => {
  assert.deepEqual(deniedWithOpenEntry([['git push origin {main,x}', {}], ['git push origin GIT_X', {}], ['git push origin ma\u00efn', {}], ["git push origin ma\u00efn", PS], ['git push origin ma`in', PS],
    ['git push # {a,b}', {}], ['git push # s\u00ed', {}], ['git push # s\u00ed', PS], ['git push # a`b', PS]]), []);
});

// Characters that let one word hide a command or split a word: expansions and redirects in Bash, control characters in both shells.
test('[push-subject] expansion, input redirect and control characters in the command text give no subject, even with the anchored entry', () => {
  const sh = ['git push <<E\n$(( $(git -C ../Other push --mirror) ))\nE', 'git push $X', 'git push < in.txt', 'git push\torigin main', 'git push `x`', 'git push > $f', 'git push > `f`', "git push > 'a`b'"];
  const ps = ['git push\v<#x#>\v--mirror', 'git push\f--force', 'git push\torigin main', 'git push\x00--force'];
  const bad = [...sh.map((c) => [c, {}]), ...ps.map((c) => [c, PS]), ...sh.slice(3, 4).map((c) => [c, PS])].filter(([c, o]) => verdictOf(send(c, pushOpts(o))) !== 'deny').map(([c]) => c);
  assert.deepEqual(bad, []);
  // a redirect of output and a hatch line holding these characters are still read as before
  for (const c of ['git push 2>&1', 'git push > out.txt', '# kaizen-allow pr-create: "open $it\there"\ngit push']) assert.equal(verdictOf(send(c, pushOpts())), 'allow', c);
});

// PowerShell reads <# ... #> as a comment and still passes the words around it to git; a # starts a comment in Bash. Neither is plain text.
test('[push-subject] a comment in the command line gives no subject, even with the anchored entry', () => {
  const forms = ['git push <# c #> --mirror', 'git push <# c #> --force', 'git push origin <# c #> +main', 'git push origin <# c #> :main', 'git push <#c#> --delete origin main', 'git push # trailing note', 'git push < in.txt'];
  const bad = forms.map((c) => [c, verdictOf(send(c, pushOpts(PS)))]).concat([['git push # trailing note', verdictOf(send('git push # trailing note', pushOpts()))]]).filter(([, v]) => v !== 'deny').map(([c]) => c);
  assert.deepEqual(bad, []);
});
