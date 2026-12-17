import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const guard = fileURLToPath(new URL('./publish-guard.mjs', import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-publish-guard-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

// mode: 'enforce' writes a guards.json that sets publish-guard to enforce; without it the guard runs in log mode.
let n = 0;
function send(command, { tool = 'Bash', agent, mode, env = {} } = {}) {
  const home = fs.mkdtempSync(path.join(root, 'home-'));
  if (mode) fs.writeFileSync(path.join(home, 'guards.json'), JSON.stringify({ guards: { 'publish-guard': { mode } }, allow: [] }));
  const input = JSON.stringify({ hook_event_name: 'PreToolUse', session_id: `s${++n}`, tool_name: tool, tool_input: { command }, ...(agent ? { agent_id: 'a1', agent_type: agent } : {}) });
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
