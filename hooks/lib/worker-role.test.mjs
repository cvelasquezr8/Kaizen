import { test } from 'node:test';
import assert from 'node:assert/strict';
import { workerPane, workerCheck, workerFinding, WORKER_REASONS } from './worker-role.mjs';

test('workerPane: the role variable, or a config folder named .claude-worker once resolved', () => {
  assert.deepEqual(workerPane({ KAIZEN_ROLE: 'worker' }), { trigger: 'role' });
  assert.deepEqual(workerPane({ CLAUDE_CONFIG_DIR: 'C:\\Users\\x\\.claude-worker' }), { trigger: 'config-dir' });
  assert.deepEqual(workerPane({ CLAUDE_CONFIG_DIR: '/home/x/.Claude-Worker/.' }), { trigger: 'config-dir' });
  assert.deepEqual(workerPane({ KAIZEN_ROLE: 'worker', CLAUDE_CONFIG_DIR: '/home/x/.claude-worker' }), { trigger: 'role' });
  for (const env of [{}, { KAIZEN_ROLE: 'hub' }, { KAIZEN_ROLE: '' }, { CLAUDE_CONFIG_DIR: '/home/x/.claude' }, { CLAUDE_CONFIG_DIR: '/home/x/.claude-worker/sub' }, { CLAUDE_CONFIG_DIR: '/home/x/.claude-worker.old' }]) assert.equal(workerPane(env), null, JSON.stringify(env));
});

test('workerPane: the pane tag is kept when it is a plain tag, otherwise (empty included) it is invalid', () => {
  assert.equal(workerPane({ KAIZEN_ROLE: 'worker', KAIZEN_PANE: 'run7-2' }).pane, 'run7-2');
  for (const bad of ['', 'a b', 'x/../y', 'a'.repeat(65), 'run\nx']) assert.equal(workerPane({ KAIZEN_ROLE: 'worker', KAIZEN_PANE: bad }).pane, 'invalid', JSON.stringify(bad));
  assert.ok(!('pane' in workerPane({ KAIZEN_ROLE: 'worker' })));
});

// workerCheck returns null (no mention, literal command words) or { decision, cls, head, kind }; allow only for the strict allowlist
const verdict = (c, shell = 'sh') => { const r = workerCheck(c, shell); return r && [r.decision, r.cls, r.head, r.kind]; };
const dc = (c, shell = 'sh') => verdict(c, shell)?.slice(0, 2);
const NOT_ALLOWLISTED = ['deny', 'not-allowlisted'];
const NON_LITERAL = ['deny', 'non-literal'];

test('workerCheck: a line that is exactly one read-only git or gh command is allowed, with a class and the subcommand word', () => {
  assert.deepEqual(verdict('git status'), ['allow', 'read-only', 'status', 'other']);
  assert.deepEqual(verdict('git -C "C:/a b" log --oneline -3'), ['allow', 'read-only', 'log', 'other']);
  assert.deepEqual(verdict('git --no-pager -C /home/x diff --stat'), ['allow', 'read-only', 'diff', 'other']);
  assert.deepEqual(verdict("git log --format='%h %s' -5"), ['allow', 'read-only', 'log', 'other']);
  assert.deepEqual(verdict('git branch --list'), ['allow', 'list-form', 'branch', 'other']);
  assert.deepEqual(verdict('git config --get a.b'), ['allow', 'config-read', 'config', 'other']);
  assert.deepEqual(verdict('gh pr view 12'), ['allow', 'gh-read', 'pr', 'other']);
  assert.deepEqual(verdict('gh api repos/o/r/pulls'), ['allow', 'gh-read', 'api', 'other']);
  assert.deepEqual(verdict('wsl -d Ubuntu --exec git -C /home/x status')?.slice(0, 2), ['allow', 'read-only']);
  assert.deepEqual(verdict('wsl -d Ubuntu -e git status')?.slice(0, 2), ['allow', 'read-only']);
  assert.deepEqual(verdict('git log --oneline | head -5')?.slice(0, 2), ['allow', 'read-only']);
  assert.deepEqual(verdict('git diff | grep -n foo')?.slice(0, 2), ['allow', 'read-only']);
  assert.deepEqual(verdict('git diff --stat', 'powershell')?.slice(0, 2), ['allow', 'read-only']);
  assert.deepEqual(verdict('$x = git rev-parse HEAD', 'powershell')?.slice(0, 2), ['allow', 'read-only']);
  assert.deepEqual(verdict('git log | Select-String foo', 'powershell')?.slice(0, 2), ['allow', 'read-only']);
  for (const sub of ['status', 'log', 'diff', 'show', 'rev-parse', 'ls-files', 'blame', 'describe', 'shortlog', 'cat-file', 'ls-tree', 'merge-base']) assert.equal(verdict('git ' + sub)?.[0], 'allow', sub);
  for (const c of ['gh pr list', 'gh pr diff 3', 'gh pr checks 3', 'gh pr status', 'gh issue view 1', 'gh issue list', 'gh issue status', 'gh run view 1', 'gh run list', 'gh repo view', 'gh release view v1', 'gh release list']) assert.equal(verdict(c)?.[0], 'allow', c);
});

test('workerCheck: no mention and literal command words gets nothing from the worker rule', () => {
  for (const c of ['ls .git', 'cd .github', 'npm test', 'echo hello', 'ls github.com', 'echo digit', 'git-less', 'ls my.git', '[ -f x ] && ls', '(cd x && npm test)', 'for f in *; do echo $f; done', 'x=$(date); echo $x', 'FOO=1 npm test']) {
    if (c === 'git-less') continue;
    assert.equal(verdict(c), null, c);
  }
  for (const c of ['$x = 1', '$x = Get-Date', 'Get-ChildItem | ForEach-Object { $_.Name }', '$x = $y']) assert.equal(verdict(c, 'powershell'), null, c);
});

test('workerCheck: a command word that holds an expansion, a glob, a quote or a group is denied, with or without a mention', () => {
  for (const c of ['$X push', '$GIT push', '"$(which git)" push', '`echo git` push', 'g?t push', '/cmd/g?t.exe push', 'g*t push', "g''it push", 'g"i"t push', '\\git push', 'g\\it push', '{a,b} x', 'echo $(g?t push)', 'echo "$(g?t push)"', 'echo `g?t push`', 'ls; $X push', '"git" push', "'git' push"]) assert.deepEqual(dc(c), NON_LITERAL, c);
  for (const c of ['[void](git commit -m x)', '@(git push)', '!(git push)', '[string](git log)', '-not (git push)', '& $x push', '. $x', 'g?t push', 'g`it push', '& "git" push']) assert.deepEqual(dc(c, 'powershell'), NON_LITERAL, c);
});

// a launcher (bash, sh, cmd, wsl, xargs, sudo) followed by a quoted or expanded word is denied as non-literal before the mention is judged
const LAUNCHED = new Set(["wsl -d Ubuntu git status ';git' push origin main", 'bash -lc "git status"', "bash -c 'git push'", 'sh -c "git status"', 'cmd /c "git status"', 'wsl -d Ubuntu bash -lc "git status"', 'G=git; echo push | xargs $G', 'G=git; sudo $G push', 'bash <<< "git push"', 'git log -1 --format="git push origin HEAD" | iex', 'git log | Invoke-Expression']);
const verdictOf = (c) => (LAUNCHED.has(c) ? NON_LITERAL : NOT_ALLOWLISTED);
test('workerCheck: any mention on a line that is not exactly on the allowlist is denied as not-allowlisted', () => {
  // r5 classes: A grouping in an argument, B joined separator in a wrapper word, C counting, D unknown global option, F2 a read-only git piped into a shell
  for (const c of ['git status (git commit -m x)', "wsl -d Ubuntu git status ';git' push origin main", 'git --shallow-file status push', 'git log -1 --format="git push origin HEAD" | bash', "git log -1 --format='git push origin HEAD' | bash", 'git log -1 | bash', 'echo git; git push',
    'git status; git push', 'git status && git push', 'git status ; git commit -m x', 'git status | git push', 'git log | tee x', 'git log > out.txt', 'git log >> out.txt', 'git log < in.txt', 'git status &', 'git log | grep git']) assert.deepEqual(dc(c), verdictOf(c), c);
  for (const c of ['git log -1 --format="git push origin HEAD" | iex', 'git log | Invoke-Expression', '$x = git status; git push', 'git status ; git push', 'git status (git commit -m x)', 'git status `; git push']) assert.deepEqual(dc(c, 'powershell'), verdictOf(c), c);
  // wrappers, interpreters and every shape of the earlier rounds
  for (const c of ['sudo git status', 'doas git status', 'ssh host git status', 'xargs git status', 'echo push | xargs git', 'env git status', 'env -i git status', 'timeout 5 git log', 'time git status', 'nohup git status', 'command git status', 'exec git status', 'chronic git push', 'which git', 'bash -lc "git status"', "bash -c 'git push'", 'sh -c "git status"', 'eval "git status"', 'cmd /c "git status"', 'wsl -d Ubuntu bash -lc "git status"', 'wsl git status', 'wsl -d Ubuntu -u root git status',
    'G=git; echo push | xargs $G', 'G=git; sudo $G push', "GH_PAGER='git push' gh pr view 1", 'GIT_PAGER=x git log', 'FOO=1 git status', 'git status # git push', 'git status\ngit push', 'echo "git push"', "echo 'git push is denied'", 'grep -r "git push" .', 'cat <<EOF\ngit push\nEOF', 'bash <<< "git push"', 'rg --pre=git foo push', 'wsl -d Ubuntu --exec /usr/lib/git-core/git-commit -m x', 'git-push origin main', '/usr/lib/git-core/git-receive-pack x',
    'git', 'git --version', 'git push', 'git commit -m x', 'git fetch', 'git grep foo', 'git rev-list HEAD', 'git stash list', 'git worktree list', 'git -c core.pager=x log', 'git -c color.ui=always log', 'git --git-dir=x log', 'git --exec-path status', 'git --config-env=core.fsmonitor=X status', 'GIT_EXTERNAL_DIFF=x git diff', 'git log --output=f', 'git log --outp=f', 'git log --o=f', 'git diff --ext-diff', 'git diff --ext=x', 'git show --textconv HEAD', 'git log --open-files-in-pager=x', 'git log -O x', 'git log -iO', 'git log -o x', 'git log --exec=x', 'git log --upload-pack=x',
    'git branch -D x', 'git branch newname', 'git branch --contains HEAD', 'git branch --list "f*"', 'git remote add o u', 'git remote show origin', 'git tag v1', 'git tag -d v1', 'git config user.name x', 'git config --global --get x', 'git config --unset a', 'git config -e', 'git config --get-regexp x',
    'gh pr create', 'gh pr merge 1', 'gh pr -b view merge 1', 'gh -R o/r pr view 1', 'gh --repo o/r pr view 1', 'gh pr --body x view', 'gh api', 'gh api -X POST repos/o/r/issues', 'gh api repos/o/r --method PATCH', 'gh api repos/o/r --me=PATCH', 'gh api repos/o/r -f a=b', 'gh api -XDELETE repos/o/r', 'gh api repos/o/r -iX PATCH', 'gh api repos/o/r --input f', 'gh api repos/o/r --field a=b', 'gh api repos/o/r --raw-field a=b', 'gh api repos/o/r -F a=b', 'gh release create v1', 'gh repo sync', 'gh issue create', 'gh run rerun 1', 'gh pr',
    'git status "$x"', 'git log --grep "git commit"', 'git log *.js', 'git log {a,b}', 'git status ;', 'git status  | ', 'git log | sort -o f', 'git log | sort --output=f', 'git log | grep "git push"', 'git log | grep git', 'git log | tee f']) assert.equal(verdict(c)?.[0], 'deny', c);
});

test('workerCheck: the deny text picks the kind: a commit, a publish, or the general text', () => {
  assert.equal(verdict('git commit -m x')[3], 'commit');
  assert.equal(verdict('git -C d merge x')[3], 'commit');
  assert.equal(verdict('git subtree add --prefix=d o m')[3], 'commit');
  assert.equal(verdict('git push origin main')[3], 'publish');
  assert.equal(verdict('git subtree -P d push o m')[3], 'publish');
  assert.equal(verdict('gh pr create')[3], 'publish');
  assert.equal(verdict('bash -lc "git push"')[3], 'publish');
  assert.equal(verdict('git fetch')[3], 'other');
  assert.equal(verdict('git stash push -m wip')[3], 'other');
  assert.equal(verdict('git push origin main')[2], 'push');
  assert.equal(verdict('echo "git push"')[3], 'other');
});

test('workerFinding: an info line for an allow, a deny with the text of its own kind or the general text', () => {
  const worker = { trigger: 'role', pane: 'p1' };
  const ok = workerFinding(workerCheck('git status', 'sh'), 'commit', worker);
  assert.deepEqual([ok.verdict, ok.trigger, ok.pane, ok.class, ok.head], ['info', 'role', 'p1', 'read-only', 'status']);
  assert.equal(workerFinding(workerCheck('git commit -m x', 'sh'), 'commit', worker).reason, WORKER_REASONS.commit);
  assert.equal(workerFinding(workerCheck('git commit -m x', 'sh'), 'publish', worker).reason, WORKER_REASONS.other);
  assert.equal(workerFinding(workerCheck('git push', 'sh'), 'publish', worker).reason, WORKER_REASONS.publish);
  assert.ok(!('pane' in workerFinding(workerCheck('git push', 'sh'), 'publish', { trigger: 'role' })));
});

// r5 addendum: brace expansion, a launcher with a non-literal word, an environment variable set before git, uppercase and .exe mentions
const A_BRACE = ['{git,} push', '{git,} commit -m x', '{gh,} pr merge 1'];
const A_LAUNCHER = ['nice ${X} push', 'nice ${G:-git} push', 'timeout 5 $G push', 'xargs $G push', 'nice -n 5 timeout 5 $G push', 'env $G push', 'sudo $G push', 'bash -c "$C"', "bash -c 'g\"\"it push'"];
const A_LAUNCHER_PS = ['Start-Process $G push', 'Start-Process ("gi"+"t") commit', '& ("gi"+"t") push', '& ./x.ps1 $y', 'iex $c', 'Invoke-Expression $c'];
const A_ENV_PS = ["$env:git_external_diff='x.cmd'; git diff", "[Environment]::SetEnvironmentVariable('GIT_EXTERNAL_DIFF','x.cmd','Process'); git diff"];
const A_MENTION = ["echo '\"$@\"' | bash -s git push", 'echo "GIT push" | bash', 'echo "git.exe push" | bash', 'echo "gh pr merge 1" | bash', 'echo ${G:-git}', 'echo ${G:-gh}'];

test('workerCheck: brace expansion, launchers with a non-literal word, an environment variable before git and uppercase or .exe mentions are denied', () => {
  for (const c of [...A_BRACE, ...A_LAUNCHER]) assert.deepEqual(dc(c), NON_LITERAL, c);
  for (const c of A_LAUNCHER_PS) assert.deepEqual(dc(c, 'powershell'), NON_LITERAL, c);
  for (const c of A_ENV_PS) assert.equal(verdict(c, 'powershell')?.[0], 'deny', c); // a quoted value is not a command word, so the git after it decides
  for (const c of A_MENTION) assert.deepEqual(dc(c), NOT_ALLOWLISTED, c);
});
test('workerCheck: a launcher with literal words, gh-pages and a name that only contains git get no decision; a quoted wsl argument on the allowlist stays allowed', () => {
  for (const c of ['nice -n 5 npm test', 'timeout 5 ls', 'env FOO=1 npm test', 'ssh user@host ls', 'wsl -d Ubuntu --exec ls', 'ls gh-pages', 'npm run gh-pages', 'ls my-gitless']) assert.equal(workerCheck(c, 'sh'), null, c);
  for (const c of ['Start-Process notepad', '& ./x.ps1 -a 1']) assert.equal(workerCheck(c, 'powershell'), null, c);
  assert.equal(workerCheck('wsl -d Ubuntu --exec git -C "/home/x y" status', 'sh').decision, 'allow');
});

// r6: wsl without --exec, a quote that hides a quote in PowerShell, --%, eval and friends, PowerShell script-block runners; a quoted value assigned to a variable gets no decision
const T_WSL = ["wsl -d Ubuntu git -C '{.,commit,--allow-empty,-m}' status", "wsl -d Ubuntu git -C '{.,push,origin,HEAD:main,--repo}' status", 'wsl -d Ubuntu git status', 'wsl -d Ubuntu git log --oneline'];
const T_QUOTE_PS = ['git -C \'." "commit" "--allow-empty" "-m z" "--trailer\' status', 'git -C \'." "push" "origin" "HEAD:main" "--repo\' status'];
const T_PCT_PS = ['git -C --% status commit --allow-empty -m pct', 'git -C --% status push origin HEAD:main', 'Write-Output --% x'];
const T_EVAL = ['eval $(echo gxt | tr x i) commit --allow-empty -m ev', 'exec $(echo gxt | tr x i) push', 'command $(echo gxt | tr x i) push', 'builtin eval $(echo gxt | tr x i) push', 'source $(echo x)'];
const T_RUN_PS = ["$t = (Write-Output gxt_commit) -replace 'x','i'; $ExecutionContext.InvokeCommand.InvokeScript($t)", '[scriptblock]::Create("x")', 'Invoke-Command -ScriptBlock { 1 }', 'Invoke-Expression $c', 'iex $c', 'Write-Output iex', '$ExecutionContext'];
const T_ASSIGN_CALL = ["$x = & 'C:/Program Files/G*/cmd/g?t.exe' commit --allow-empty -m feat:x", "$x = & 'C:/Program Files/G*/cmd/g?t.exe' push"];
const T_VALUE_PS = ['$msg = "hello"; Write-Host $msg', "$p = 'C:/x'", '$a = "x"', "$p='C:/x'; Get-Item $p"];

test('workerCheck r6: wsl needs --exec, a PowerShell quote cannot hide a quote, --% and eval-like launchers and script-block runners are denied', () => {
  for (const sh of ['sh', 'powershell']) for (const c of T_WSL) assert.equal(verdict(c, sh)?.[0], 'deny', `${sh}: ${c}`);
  for (const c of T_QUOTE_PS) assert.equal(verdict(c, 'powershell')?.[0], 'deny', c);
  for (const c of T_PCT_PS) assert.deepEqual(dc(c, 'powershell'), NON_LITERAL, c);
  for (const c of T_EVAL) assert.deepEqual(dc(c), NON_LITERAL, c);
  for (const c of T_RUN_PS) assert.deepEqual(dc(c, 'powershell'), NON_LITERAL, c);
  assert.deepEqual(dc('wsl -d Ubuntu --exec git -C /home/x status'), ['allow', 'read-only']);
  assert.deepEqual(dc("git -C 'a b' status", 'powershell'), ['allow', 'read-only']);
  assert.deepEqual(dc("git log --grep 'a \"b' ", 'sh'), ['allow', 'read-only']); // only PowerShell re-quotes native arguments
});
test('workerCheck r7: a PowerShell variable assigned a quoted value gets no decision; a call through & or a mention after it is denied', () => {
  for (const c of [...T_VALUE_PS, '$x = "a$y"', '$x = "a(b)"']) assert.equal(workerCheck(c, 'powershell'), null, c);
  for (const c of [...T_ASSIGN_CALL, '$x = "$(git push)"', "$x = 'a'; git push"]) assert.equal(workerCheck(c, 'powershell')?.decision, 'deny', c);
  for (const c of T_ASSIGN_CALL) assert.deepEqual(dc(c, 'powershell'), NON_LITERAL, c);
});

// r8: a PowerShell statement that starts with a quoted string is a value, not a command (PowerShell needs & or . to run a quoted
// name), and a plain quoted argument of a launcher can neither expand nor split into another program name. Lines with no mention
// in that shape get no decision; a run-time command name, an escape a launched program reads, or git in any segment stays denied.
const R8_PASS_PS = [
  'node C:/repo/tools/memcheck/memcheck.mjs --need 4; "exit=$LASTEXITCODE"',
  "$env:NODE_ENV='development'; $p = Start-Process -FilePath node -ArgumentList 'node_modules/@nestjs/cli/bin/nest.js','start' -WorkingDirectory 'C:\\Projects\\app api' -PassThru; \"PID=$($p.Id)\"",
  "Start-Process -FilePath node -ArgumentList 'server.js' -WorkingDirectory 'C:/Projects/app'",
  '"done"', "'a', 'b'", '"PID=$($p.Id)"', "$env:NODE_ENV='development'", '$msg = "hello"; Write-Host $msg', "$p = 'C:/x'", '$x = "a$y"', '$x = "a(b)"',
];
const R8_DENY_PS = [
  '"x"; git commit -m y', "$env:NODE_ENV='x'; git push", 'node a.js; "ok"; git add .', '"$(git push)"', '$x = "$(git commit -m y)"',
  '"$(& $g push)"', "'a' + (& $g push)", '& $g push', '. $g push', "& 'C:/Program Files/G*/cmd/g?t.exe' push", "$x = & 'C:/x/g?t.exe' push",
  "Start-Process -FilePath ('gi'+'t') -ArgumentList 'push'", "Start-Process -FilePath bash -ArgumentList '-c','g\\it push'", "Start-Process -FilePath cmd -ArgumentList '/c','g^it push'",
  "Start-Process -FilePath bash -ArgumentList '-c','gi\"\"t push'", 'Start-Process -FilePath bash -ArgumentList "-c","gi$x push"', "Start-Process -FilePath bash -ArgumentList '-c','gi''t push'",
  "Start-Process -FilePath cmd -ArgumentList '/c','gi%x%t'", "Start-Process -FilePath bash -ArgumentList '-c','{gi,}t push'", "Start-Process -FilePath bash -ArgumentList '-c','a; b'",
  '"x"; gh pr create --fill', "'a'; gh api -X POST repos/o/r/issues",
];
// audit round 1: a drive-path string that Start-Process or cmd splits and a Linux shell (wsl without --exec) unescapes, the same
// escape unquoted, and a Unicode quote that PowerShell reads as a closing quote
const R8_DENY_R1_PS = [
  "Start-Process wsl -ArgumentList '--cd','C:\\repo g\\it push origin main'", "Start-Process wsl -ArgumentList '--cd','C:\\x g\\it commit -am x'",
  "cmd /c 'C:\\Windows\\System32\\wsl.exe g\\it push'", "powershell -c 'C:\\Windows\\System32\\wsl.exe g\\it commit -am x'",
  "Start-Process -FilePath cmd -ArgumentList '/c','C:\\Windows\\System32\\wsl.exe g\\it add .'", "cmd /c 'C:\\Windows\\System32\\wsl.exe -d Ubuntu g\\h pr create -f'",
  'wsl g\\it push', 'cmd /c C:\\Windows\\System32\\wsl.exe g\\it push',
  "\"x\u201D; & ('gi'+'t') push #\"", "'x\u2019; & (\"gi\"+\"t\") push #'", "$v = \"x\u201D; & ('gi'+'t') push #\"", "Write-Output \"x\u201D; & ('gi'+'t') push #\"",
];
const R8_PASS_R1_PS = [
  "$p = Start-Process -FilePath node -ArgumentList 'node_modules/@nestjs/cli/bin/nest.js', 'start' -PassThru", "Start-Process node -ArgumentList 'a.js' , 'b'", "Start-Process node -ArgumentList 'a.js' ,'b'",
  'Write-Output "it\u2019s done"',
];
test('workerCheck r8 audit round 1: comma-space argument lists pass; a split and unescaped drive-path string, the unquoted escape and Unicode quotes stay denied', () => {
  for (const c of R8_PASS_R1_PS) assert.equal(workerCheck(c, 'powershell'), null, c);
  for (const c of R8_DENY_R1_PS) assert.equal(workerCheck(c, 'powershell')?.decision, 'deny', c);
});
test('workerCheck r8: a PowerShell value statement and plain quoted launcher arguments with no mention get no decision; git in any segment and run-time names stay denied', () => {
  for (const c of R8_PASS_PS) assert.equal(workerCheck(c, 'powershell'), null, c);
  for (const c of R8_DENY_PS) assert.equal(workerCheck(c, 'powershell')?.decision, 'deny', c);
  assert.equal(workerCheck('"x"; git commit -m y', 'powershell').kind, 'commit');
  assert.equal(workerCheck("$env:NODE_ENV='x'; git push", 'powershell').kind, 'publish');
  // sh runs a quoted command word, so the value rule is PowerShell only
  for (const c of ['"git" push', "'g''it' push", "nohup 'server.js'"]) assert.equal(workerCheck(c, 'sh')?.decision, 'deny', c);
});
// r9: Git Bash needs MSYS_NO_PATHCONV=1 before wsl so it does not rewrite /home/... into a Windows path
const R9_ALLOW = [
  ['MSYS_NO_PATHCONV=1 wsl -d Ubuntu --exec git -C /home/u/repo ls-files --eol STATUS.md', 'ls-files'],
  ['MSYS_NO_PATHCONV=1 wsl -d Ubuntu --exec git -C /home/u/repo status --short', 'status'],
  ['MSYS_NO_PATHCONV=1 git status --short', 'status'],
  ['MSYS_NO_PATHCONV=1  wsl -d Ubuntu -e git -C /home/x log --oneline | head -5', 'log'],
  ['MSYS_NO_PATHCONV=1 wsl -d Ubuntu --exec gh pr view 12', 'pr'],
];
const R9_DENY = [
  'GIT_EXTERNAL_DIFF=x git diff', 'GIT_PAGER=x git log', 'WSLENV=GIT_EXTERNAL_DIFF/u GIT_EXTERNAL_DIFF=x wsl -d Ubuntu --exec git diff',
  'MSYS_NO_PATHCONV=1 GIT_PAGER=x git log', 'GIT_PAGER=x MSYS_NO_PATHCONV=1 git log', 'MSYS_NO_PATHCONV=1 MSYS_NO_PATHCONV=1 git status',
  'MSYS_NO_PATHCONV=$X git status', 'MSYS_NO_PATHCONV="1" git status', 'MSYS_NO_PATHCONV=1; git status', 'MSYS_NO_PATHCONV=1 env git status',
  'MSYS_NO_PATHCONV=1 wsl -d Ubuntu git status', 'MSYS_NO_PATHCONV=1 wsl -d Ubuntu --exec git -C /home/x diff --ext-diff',
  'MSYS2_ARG_CONV_EXCL=x git status', 'MSYS=x git status', 'msys_no_pathconv=1 git status', 'MSYS_NO_PATHCONV=1 GIT_DIR=/tmp/x git status',
  'MSYS_NO_PATHCONV=1 wsl -d Ubuntu --exec env GIT_PAGER=x git log', 'MSYS_NO_PATHCONV=1 git -c core.pager=x log', 'MSYS_NO_PATHCONV=1 exec git status',
  'MSYS_NO_PATHCONV=1 | git status', 'MSYS_NO_PATHCONV=1 git status | sh', 'MSYS_NO_PATHCONV=1 git status && git push', 'MSYS_NO_PATHCONV=1\r\ngit status',
];
test('workerCheck r9: a leading MSYS_NO_PATHCONV assignment before a read-only git or gh line is allowed; any other assignment, a write or PowerShell stays denied', () => {
  for (const [c, head] of R9_ALLOW) assert.deepEqual(verdict(c), ['allow', head === 'pr' ? 'gh-read' : 'read-only', head, 'other'], c);
  for (const c of R9_DENY) assert.equal(workerCheck(c, 'sh')?.decision, 'deny', c);
  assert.deepEqual(verdict('MSYS_NO_PATHCONV=1 wsl -d Ubuntu --exec git -C /home/x commit -m y'), ['deny', 'not-allowlisted', 'commit', 'commit']);
  assert.deepEqual(verdict('MSYS_NO_PATHCONV=1 wsl -d Ubuntu --exec git -C /home/x push'), ['deny', 'not-allowlisted', 'push', 'publish']);
  assert.deepEqual(verdict('MSYS_NO_PATHCONV=1 git merge x'), ['deny', 'not-allowlisted', 'merge', 'commit']);
  assert.equal(verdict('MSYS_NO_PATHCONV=1 wsl -d Ubuntu --exec gh pr create -f')?.[3], 'publish');
  // PowerShell has no assignment prefix: it runs MSYS_NO_PATHCONV=1 as a command
  assert.equal(workerCheck('MSYS_NO_PATHCONV=1 git status', 'powershell')?.decision, 'deny');
});

// alias carriers: a cmdlet or builtin that turns a word into a command (Set-Alias, an alias: or function: path, a globbed Get-Command,
// sh alias and hash -p) can run git under a name the text never shows; denied with its own class, with or without a mention
const AC = ['alias-carrier'];
const AC_PS = [
  'Set-Alias q (Get-Command g?t.exe)[0].Source; q push', 'Set-Alias q (Get-Command g?t.exe)[0].Source', 'New-Alias q notepad', 'sal q C:\\x\\y.exe', 'Set-Item alias:q C:\\x\\y.exe', 'ni function:q -Value {x}', 'gcm g?t.exe',
  'SET-ALIAS q x', 'set-alias -Name q -Value x', 'nal q x', 'Import-Alias f.txt', 'ipal f.txt', 'Microsoft.PowerShell.Utility\\Set-Alias q x', 'Microsoft.PowerShell.Core\\Get-Command g?t.exe',
  'Set-Item Alias:\\q C:\\x\\y.exe', 'Set-Item Microsoft.PowerShell.Core\\alias:q x', 'Set-Item Microsoft.PowerShell.Core\\Function:q x', "New-Item -Path 'function:q' -Value {x}", 'Get-ChildItem alias:', '$function:q = { 1 }', '${function:q}',
  'Set-Item al`ias:q x', 'Get-Command g*', "Get-Command 'g?t.exe'", 'Get-Command g[i]t', 'gcm -Name g?t* -All', '1; Set-Alias q x', '(Set-Alias q x -PassThru)', 'if ($true) { sal q x }', '$x = Set-Alias q x -PassThru', 'Write-Output ok | Set-Alias q',
  // a Get-Command argument that is built at run time can hold a glob
  'Get-Command $n', 'gcm $env:X', 'Get-Command "$n"', "gcm '$n'", 'gcm $(Get-Content f)', 'Get-Command (Get-Content f)', 'gcm @p', 'gcm -Name $n -All', 'Get-Command ($a + $b)', 'gcm node, (Get-Content f)',
];
const AC_SH = ["alias q='/c/x/y'", 'hash -p /c/x/y q', 'alias q=x', 'FOO=1 alias q=x', 'ls; alias q=x', 'hash -rp /x q', 'true && hash -p /x/y q', '(alias q=x)'];
const AC_PASS_PS = ['Get-Command node', 'Get-Alias', 'Set-Location C:\\x', 'gcm node', 'Get-Command -Name node -All', 'Get-Alias -Name ls', '(Get-Command node).Source', '$p = (Get-Command node).Source', 'Get-Command node | Select-Object Source', 'Get-ChildItem C:\\x', 'Write-Output alias', 'Write-Output sal', 'Get-Command Set-Alias'];
const AC_PASS_SH = ['alias', 'alias q', 'alias -p', 'hash', 'hash -r', 'hash git2', 'echo alias q=x'];
test('workerCheck: an alias carrier is denied with its own class in a worker pane, with or without a mention', () => {
  for (const c of AC_PS) assert.deepEqual(dc(c, 'powershell'), ['deny', ...AC], c);
  for (const c of AC_SH) assert.deepEqual(dc(c, 'sh'), ['deny', ...AC], c);
  assert.deepEqual(verdict('Set-Alias q (Get-Command g?t.exe)[0].Source; q push', 'powershell'), ['deny', 'alias-carrier', 'other', 'other']);
  // the deny text still names a commit or a push when the line holds one
  assert.equal(workerCheck('Set-Alias q x; git push origin main', 'powershell').kind, 'publish');
  assert.equal(workerCheck('Set-Alias q x; git commit -m y', 'powershell').kind, 'commit');
  assert.equal(workerCheck('alias q=x; git push', 'sh').kind, 'publish');
});
test('workerCheck: reading aliases, a Get-Command without a glob and text that only holds the words get no alias-carrier decision', () => {
  for (const c of AC_PASS_PS) assert.equal(workerCheck(c, 'powershell'), null, c);
  for (const c of AC_PASS_SH) assert.equal(workerCheck(c, 'sh'), null, c);
  // sh has no alias: or function: drive and no PowerShell cmdlets
  for (const c of ['Set-Alias q x', 'sal q x', 'gcm g?t', 'ls alias:q']) assert.notDeepEqual(dc(c, 'sh'), ['deny', ...AC], c);
  for (const c of ['git status', "git log --grep 'a b'", "git -C 'C:\\repo' status"]) for (const sh of ['sh', 'powershell']) assert.equal(workerCheck(c, sh).decision, 'allow', `${sh}: ${c}`);
});
test('workerFinding: an alias-carrier deny keeps the general text and names its own recovery', () => {
  const worker = { trigger: 'role' };
  const f = workerFinding(workerCheck('Set-Alias q x', 'powershell'), 'commit', worker);
  assert.deepEqual([f.verdict, f.reason, f.class, f.head], ['deny', WORKER_REASONS.other, 'alias-carrier', 'other']);
  assert.match(f.recover, /^ask the hub; .*alias/);
  assert.notEqual(f.recover, workerFinding(workerCheck('git push', 'sh'), 'commit', worker).recover);
});

// a quoted PowerShell argument that ends in a backslash: PowerShell re-quotes a native argument, so the closing quote can be read as an
// escaped quote and the next words merge or split; the argument is not plain and is not literal for a launcher
const BS_DENY_PS = ["git log --grep 'a b\\' ' --output=x", "git log --grep 'a b\\' ' --output=x'", "gh api 'repos/x\\' ' --method=PATCH'", "git log --grep 'a\\'", "git log --grep='a\\'", 'git log --grep "a\\"', "gh api 'repos/x\\'", "git -C 'C:\\x\\' status", "git log -- 'C:\\x\\'"];
test('workerCheck: a PowerShell quoted argument that ends in a backslash is off the allowlist', () => {
  for (const c of BS_DENY_PS) assert.deepEqual(dc(c, 'powershell'), NOT_ALLOWLISTED, c);
  // sh does not re-quote: the same text is still on the allowlist; an unquoted trailing backslash is a plain path
  for (const c of ["git log --grep 'a b\\'", "git -C 'C:\\x\\' status"]) assert.equal(workerCheck(c, 'sh').decision, 'allow', c);
  assert.equal(workerCheck('git -C C:\\x\\ status', 'powershell').decision, 'allow');
  assert.equal(workerCheck("git log --grep 'a b'", 'powershell').decision, 'allow');
  assert.equal(workerCheck("git -C 'C:\\repo' status", 'powershell').decision, 'allow');
});
test('workerCheck: a launcher argument that ends in a backslash is not literal in PowerShell', () => {
  for (const c of ["Start-Process -FilePath node -ArgumentList 'a.js' -WorkingDirectory 'C:\\app\\'", "Start-Process node -ArgumentList 'a\\'", "Start-Process node -ArgumentList 'a.js','C:\\x\\'", 'Start-Process node -ArgumentList "C:\\x\\"']) assert.deepEqual(dc(c, 'powershell'), NON_LITERAL, c);
  for (const c of ["Start-Process -FilePath node -ArgumentList 'a.js' -WorkingDirectory 'C:\\app'", "Start-Process node -ArgumentList 'C:\\x\\y.js'"]) assert.equal(workerCheck(c, 'powershell'), null, c);
});
// a script block opens a new command position; New-PSDrive on the Alias or Function provider; a piped or splatted Get-Command; sh wrappers
// of alias and hash and the BASH_CMDS and BASH_ALIASES tables; a substitution inside double quotes and inside a group
const BLOCK_PS = [
  '1 | % { Set-Alias q x }; q push', '1 | ForEach-Object { New-Alias q x }', 'ForEach-Object -Process { sal q x } -InputObject 1', 'Where-Object { sal q x }',
  'New-Module -ScriptBlock { Set-Alias q x -Scope Global } | Import-Module', '1 | % { gcm g?t.exe }', 'try { sal q x } finally {}', 'do { sal q x } while ($false)', 'switch (1) { 1 { sal q x } }',
  'try { 1 } catch { sal q x }', 'try { 1 } finally { sal q x }', 'trap { sal q x }', 'begin { 1 } process { sal q x } end { 1 }', '& { sal q x }', '1 | % { 2 | % { sal q x } }',
];
const PSDRIVE_PS = [
  "New-PSDrive -Name zz -PSProvider Alias -Root ''", "ndr zz Function ''", "mount zz alias ''", "New-PSDrive zz $p ''", "New-PSDrive -Name zz -PSProvider 'Function' -Root ''",
  'New-PSDrive -Name zz -PSProvider:Alias -Root ""', "New-PSDrive zz Microsoft.PowerShell.Core\\Alias ''", 'NEW-PSDRIVE zz ALIAS ""', 'New-PSDrive -Name zz -PSProvider $p -Root x',
  '$p = "Alias"; New-PSDrive zz $p ""', 'New-PSDrive @a', 'Microsoft.PowerShell.Management\\New-PSDrive zz Alias x', 'ndr zz (Get-Content f) x', "New-PSDrive -PSProvider ('Ali'+'as') -Name zz -Root ''",
];
const PIPED_GCM_PS = ["'g?t.exe' | Get-Command", '$n | gcm', "'node' | gcm", '1 | gcm node', "Write-Output x | Get-Command -Name y", "'a' | Out-Null; 'g?t' | gcm", '(1 | gcm)'];
const SPLAT_GCM_PS = ['Get-Command @($n)', 'gcm @($n)', 'gcm @(1)', 'gcm node, @($n)'];
const SUBST_PS = ['"$(Set-Alias q x; q push)"', 'Write-Output "$(sal q x)"', '"a $(gcm g?t.exe) b"'];
const BLOCK_SH = [
  'builtin hash -p /x q', 'command hash -p /x q', 'builtin alias q=x', 'command alias q=x', 'command -- alias q=x', 'builtin builtin alias q=x', 'BASH_CMDS[q]=/x/y', 'printf -v "BASH_CMDS[q]" %s /x',
  'BASH_CMDS+=([q]=/x)', 'declare -A BASH_CMDS', 'BASH_ALIASES[q]=x', 'alias $(true) q=x', 'hash $(true) -p /x q', 'alias `true` q=x',
];
const BLOCK_PASS_PS = [
  "New-PSDrive -Name t -PSProvider FileSystem -Root C:\\x", 'ndr t FileSystem C:\\x', 'New-PSDrive -Name t -PSProvider FileSystem -Root $p', 'New-PSDrive -Name t -PSProvider Microsoft.PowerShell.Core\\FileSystem -Root C:\\x',
  'New-PSDrive -Name r -PSProvider Registry -Root HKLM:\\Software', "mount t 'FileSystem' C:\\x", 'Get-PSDrive', 'Write-Output myalias:x', 'Get-ChildItem xfunction:y',
  '1 | Out-Null; Get-Command node', '(Get-Date | Out-Null); gcm node', '$x = (1 | Out-Null); gcm node', 'Get-Date | Out-Null\nGet-Command node', "1 | % { 'a' }", 'Get-ChildItem | Where-Object { $_.Name -eq "x" }',
  '1 | % { $_ * 2 }', 'try { Get-Date } catch { Write-Output "no" }',
];
const BLOCK_PASS_SH = ['command -v node', 'builtin echo hi', 'command hash -r', 'builtin alias', 'command alias q', 'echo BASH_CMD', 'command git2'];
test('workerCheck: an alias carrier inside a script block, a PowerShell drive on the Alias or Function provider, a piped or splatted Get-Command and the sh wrappers are denied', () => {
  for (const c of [...BLOCK_PS, ...PSDRIVE_PS, ...PIPED_GCM_PS, ...SPLAT_GCM_PS, ...SUBST_PS]) assert.deepEqual(dc(c, 'powershell'), ['deny', ...AC], c);
  for (const c of BLOCK_SH) assert.deepEqual(dc(c, 'sh'), ['deny', ...AC], c);
});
test('workerCheck: a drive on another provider, a Get-Command that opens its pipeline and plain script blocks get no decision', () => {
  for (const c of BLOCK_PASS_PS) assert.equal(workerCheck(c, 'powershell'), null, c);
  for (const c of BLOCK_PASS_SH) assert.equal(workerCheck(c, 'sh'), null, c);
});
// a closing brace is never an argument or a command word; a glued { opens a block like a spaced one; the pipe survives a newline and a block
// comment; & or . followed by a group; -Param: value; common parameters with a value
const BRACE_PASS_PS = [
  'if ($x) { Get-Command node }', '1 | % { gcm node }', 'try { Get-Command node } catch {}', 'try { Remove-Item x } catch { }', 'Get-ChildItem | ForEach-Object { }', '1 | % {gcm node}', '1 | % {$_}', 'if ($x) { gcm node } else { gcm node }',
  'New-PSDrive -Name t -PSProvider: FileSystem -Root C:\\x', 'ndr -ea 0 zz FileSystem C:\\x', 'New-PSDrive -ErrorAction SilentlyContinue -Name t -PSProvider FileSystem -Root C:\\x', 'ndr -ov o zz FileSystem C:\\x',
  '& node -v', "'a' | Out-Null\nGet-Command node", "'a' | Out-Null <# c #>\nGet-Command node", '<# c #> Get-Command node',
];
const BRACE_DENY_PS = [
  // the comma forms keep a second block open after an empty one
  'ForEach-Object -Begin {},{ sal g cmd }', '$b = {},{ sal g cmd }', '{} ,{ sal g cmd }', '1 | % -Begin {} ,{ sal g cmd }',
  // a { glued to the word before it
  "function q{ sal g g''it }; q; g push", 'filter q{ sal g cmd }', 'Start-Job -ScriptBlock:{ sal g cmd }', '1 | ForEach-Object -Process:{ gcm g?t.exe }', 'if($x){ sal q x }', 'try{ sal q x }finally{}',
  // the pipe continues on the next line and behind a block comment
  "'g?t.exe' |\nGet-Command | Select-Object -ExpandProperty Source", "'g?t.exe' |\r\nGet-Command", "'node' | <# c #> Get-Command", "'node' |\n\n# x\nGet-Command", "'g?t' | & Get-Command", '1 | & { sal q x }',
  // -Param: value and common parameters with a value
  'New-PSDrive -Name t -PSProvider: Alias -Root x', 'New-PSDrive -Name t -PSProvider: $p -Root x', 'ndr -ea 0 zz $p \'\'', "New-PSDrive -ErrorAction 0 zz $p ''", "ndr -ev e zz $p ''", "ndr -ErrorAction:Stop zz $p ''", "ndr -InformationAction Ignore zz $p ''",
  "ndr -pv x zz $p ''", "ndr -wa 0 -ov o zz $p ''",
  // openers inside a block, and the case of command and drive names
  '1 | % { begin { sal q x } process { sal q x } end { sal q x } }', '& { begin { sal q x } }', 'GET-COMMAND g?t.exe', 'Get-COMMAND $n', 'Get-Item ALIAS:q', 'Get-Item FUNCTION:q', "NDR zz ALIAS ''",
];
const GROUP_CALL_PS = ['& (gcm sal) q cmd', '& (Get-Alias sal).ReferencedCommand q cmd', '. (gcm sal) q cmd', '&(gcm sal) q cmd', '1 | & (gcm sal) q cmd', '& $(gcm sal) q cmd'];
test('workerCheck: a closing brace, -Param: value and common parameters with a value read like their spaced forms', () => {
  for (const c of BRACE_PASS_PS) assert.equal(workerCheck(c, 'powershell'), null, c);
  for (const c of BRACE_DENY_PS) assert.deepEqual(dc(c, 'powershell'), ['deny', ...AC], c);
});
// the block of a statement (if, try, function, switch, ...) ends that statement, so PowerShell reads the next word on the same line
// as a new command. A block passed to a command is an argument, and the words after it stay arguments.
const AFTER_STATEMENT_PS = [
  'if ($x) {} sal q x', "foreach ($i in 1) { } sal g g''it; g push", 'while ($false) { } sal q x', "try { 'a' } catch { } sal q x", "if ($true) { 'a' } sal g g''it; g push",
  // other statement keywords, their case, a label and a second block of the same statement
  'IF ($x) { } Sal q x', 'for (;$false;) { } sal q x', 'switch (1) { 1 { } } sal q x', 'function f { } sal q x', 'filter f($a) { } sal q x', 'trap { } sal q x', 'data { } sal q x', 'class C { } sal q x', 'enum E { A } sal q x',
  ':lbl foreach ($i in 1) { } sal q x', 'if ($x) { } else { } sal q x', 'if ($x) { } elseif ($y) { } sal q x', 'try { } finally { } sal q x', 'try { } catch [System.Exception] { } sal q x', '$a = if ($x) { 1 } else { 2 } sal q x',
  // newlines before a block and before the word that continues the statement, and nesting
  'if ($x)\n{ } sal q x', 'try { }\ncatch { } sal q x', 'if ($x) { }\nelse { } sal q x', 'if ($a) { if ($b) { } } sal q x', '1 | % { if ($x) { } sal q x }', 'if ($x) { } . sal q x', 'if ($x) { } <# c #> sal q x',
  // a hash literal, a braced variable or a quoted brace inside the block does not close it
  'if ($x) { Write-Output @{ a = 1 } } sal q x', 'if ($x) { Write-Output @{ a = 1; b = 2 } } sal q x', "if ($x) { Write-Output @{a='1 2'} } sal q x", 'if ($x) { Write-Output ${my var} } sal q x', "if ($x) { Write-Output '{'} sal q x",
];
const STATEMENT_KEPT_PS = [
  "if ($x) { 'a' } else { 'b' }", "try { 'a' } catch { 'b' } finally { 'c' }", "do { 'a' } while ($false)", 'do { } until ($x)', 'Get-ChildItem | ForEach-Object { $_.Name } | Sort-Object',
  'if ($x) { 1 } elseif ($y) { 2 } else { 3 }', 'if ($x) { }\nwhile ($y) { }', "if ($x) {\n  'a'\n}\nelse {\n  'b'\n}", 'try { } catch [System.Exception] { }', 'Write-Output @{a=1}', 'Write-Output @{ a = 1 }', 'Write-Output ${name}',
  // a block passed as an argument keeps the words after it
  'Get-ChildItem | Where-Object { $_ } -OutVariable v', 'Where-Object { $_ } sal', '1 | ForEach-Object { } sal', '1 | foreach { } sal', '1 | % { } sal', '& { } sal', '. { } sal', 'Invoke-Thing -Begin {} -Process { } sal',
];
test('workerCheck: the word after a statement block is a command, so an alias carrier or a run-time name there is denied', () => {
  for (const c of AFTER_STATEMENT_PS) assert.deepEqual(dc(c, 'powershell'), ['deny', ...AC], c);
  for (const c of ['if ($x) {} g?t push', 'try { } catch { } Start-Process $g push']) assert.deepEqual(dc(c, 'powershell'), NON_LITERAL, c);
});
test('workerCheck: a statement that goes on after its block and words after an argument block get no decision', () => {
  for (const c of STATEMENT_KEPT_PS) assert.equal(workerCheck(c, 'powershell'), null, c);
});
// the condition of a do loop comes after its block, so the ) that closes it ends the statement; the ) of an ordinary while or if
// comes before its block and ends nothing
const AFTER_DO_LOOP_PS = [
  'do { } while ($false) sal q x', 'do { } until ($x) sal q x', "do { 'a' } while ($false) sal g g''it; g push", 'DO { } UNTIL ($x) Sal q x', ':lbl do { } while ($x) sal q x', 'do{}while($x)sal q x',
  // newlines and comments between the block and its while or until
  'do { }\nwhile ($false) sal q x', 'do { }\nuntil ($x) sal q x', 'do { }\r\n# c\r\nuntil ($x) sal q x', 'do { } <# c #> until ($x) sal q x', 'do { }\nwhile\n($x) sal q x',
  // nesting of blocks, loops and parentheses
  'if ($a) { do { } while ($x) sal q x }', 'if ($a) { do { } while ($x) } sal q x', 'do { while ($y) { } } while ($false) sal q x', 'do { do { } while ($a) } until ($b) sal q x', 'do { } while (($a) -and (1 -lt (2))) sal q x', '1 | % { do { } until ($x) sal q x }',
  // a while after a statement block that is not a do block is an ordinary while, and its block is a statement block
  'if ($x) { } while ($y) { } sal q x',
];
const DO_LOOP_KEPT_PS = [
  "do { 'a' } while ($false)", 'do { } until ($x)', "while ($y) { 'a' }", 'if ($x) { }\nwhile ($y) { }', 'do { } while ($false); Get-Date', 'do { }\nuntil ($x)', '$b = { do { } while ($x) }', '1 | % { do { } until ($x) }',
];
test('workerCheck: the word after the condition of a do loop is a command, so an alias carrier there is denied', () => {
  for (const c of AFTER_DO_LOOP_PS) assert.deepEqual(dc(c, 'powershell'), ['deny', ...AC], c);
});
test('workerCheck: a do loop with nothing after its condition and an ordinary while get no decision', () => {
  for (const c of DO_LOOP_KEPT_PS) assert.equal(workerCheck(c, 'powershell'), null, c);
});
test('workerCheck: the call operator or dot followed by a group is not a literal command; a literal name or path is as before', () => {
  for (const c of GROUP_CALL_PS) assert.deepEqual(dc(c, 'powershell'), NON_LITERAL, c);
  assert.deepEqual(dc("& 'C:\\x\\y.exe' a", 'powershell'), NON_LITERAL);
  assert.equal(workerCheck('& node -v', 'powershell'), null);
  assert.equal(workerCheck('. ./setup.ps1', 'powershell'), null);
});
// an empty block after & or . must not hide the statement that follows
const AFTER_EMPTY_CALL_PS = [
  'if ($a) { & { } } switch (1) { 1 { } } sal q x', 'if ($a) { . { } } function f { } sal q x', 'if ($a) { & { } } do { } while ($x) sal q x',
  'if ($a) { & { } } do { } until ($x) sal q x', 'if ($a) { & { } } :lbl foreach ($i in 1) { } sal q x',
];
const EMPTY_CALL_KEPT_PS = ["if ($a) { & { } } 'text'", 'if ($a) { & { } } (Get-Date)'];
// a word that carries a statement on can sit on the next line, and a block passed to & or . inside it takes no part
const CONTINUED_STATEMENT_PS = [
  'if ($x) { }\nelseif ($y) { } sal q x', 'try { }\nfinally { } sal q x', 'try { . { } sal } catch { } sal q x', 'try { . { } sal } CATCH { } sal q x',
  'try { & { } sal } finally { } sal q x', 'if ($x) { & { } sal } else { } sal q x', 'if ($x) { . { } sal } elseif ($y) { } sal q x',
];
// what a statement block or an empty one must leave as it was for the words after it
const RESETS_KEPT_PS = [
  '& foreach { } sal', '& if { } sal', '& :foo sal', '1 | & { gcm node }', 'trap { & node a } Write-Output $a', 'if ($x) { 1 | Out-Null } gcm node',
  'if ($x) { $a } Write-Output = sal', 'if ($x) { } Write-Output else { } sal', 'Write-Output else { } sal', 'trap { . { } sal }', 'Invoke-Thing ($x) { } sal',
  'Write-Output ${sal}', ':a-b while ($x) { } sal q x', 'Write-Output $(filter f { }) while ($x) { } sal q x',
  'function f { begin { Start-Process node a } process { } end { } }', 'function f { begin { } process { & { } sal } end { & { } sal } } Write-Output $a',
];
test('workerCheck: an empty call block and a continued statement do not hide the next command', () => {
  for (const c of [...AFTER_EMPTY_CALL_PS, ...CONTINUED_STATEMENT_PS]) assert.deepEqual(dc(c, 'powershell'), ['deny', ...AC], c);
  for (const c of [...EMPTY_CALL_KEPT_PS, ...RESETS_KEPT_PS]) assert.equal(workerCheck(c, 'powershell'), null, c);
});
// the block of & or . has statements of its own, while the words after that block are still arguments of the call
const INVOKED_BLOCK_PS = [
  "if ($a) { & { } } switch (1) { 1 { 'b' } } sal g g''it; g push", "& { for ($i=0; $i -lt 3; $i+=1) { 'a' } sal q x }",
  '. { do\n{ } until ($true) sal q x }', '& { try { } catch { } sal q x }',
];
const INVOKED_BLOCK_KEPT_PS = ['& { if ($x) { Get-Date } }', '& { $x = 1 }', ". { 'text' }", '& { if ($x) { } Write-Output $a }'];
const INVOKED_ARGS_PS = [
  '& { try { } catch { } } $g', '& { if ($x) { } } $g', '. { while ($x) { } } $g', '& { foreach ($i in 1) { } } $g', "& { if ($x) {\n  'a'\n} } $g",
  '& { if ($x) { Get-Date; Get-Item a } } $g', '& { & { } } $g', '& { } $g',
];
test('workerCheck: an invoked block has statements of its own and the words after it must stay literal', () => {
  for (const c of INVOKED_BLOCK_PS) assert.deepEqual(dc(c, 'powershell'), ['deny', ...AC], c);
  for (const c of INVOKED_BLOCK_KEPT_PS) assert.equal(workerCheck(c, 'powershell'), null, c);
  for (const c of INVOKED_ARGS_PS) assert.deepEqual(dc(c, 'powershell'), NON_LITERAL, c);
});
// a backtick at the end of a line continues it: PowerShell reads it as white space, so the statement goes on
const CONTINUED_PS = [
  "if ($x) { 'a' } `\nelse { 'b' }", "if ($x) { 'a' } `\r\nelse { 'b' }", 'if ($x) { 1 } `\nelseif ($y) { 2 }', "try { Get-Date } `\ncatch { 'b' }",
  "try { Get-Date } `\nfinally { 'b' }", "do { 'a' } `\nwhile ($false)", 'do { } `\nuntil ($x)', 'do { } while ($false) `\n', "if ($x) { 'a' } `\n",
  "if ($x) { 'a' }`\nelse { 'b' }", 'do { } `\r\nuntil ($x)', 'Get-Date; `\nGet-Date', 'Start-Process notepad `\r\n a.txt',
];
// glued to a bare word the backtick is not white space: PowerShell keeps the newline in that word, so the # after it starts no comment
const CONTINUED_DENY_PS = [
  'if ($x) { } `\nsal q x', 'do { } `\nwhile ($false) sal q x', 'if ($x) { } `\r\nsal q x', 'Set-Alias `\nq x', '1; `\r\n`\nsal q x',
  '$a = `\nif ($x) { } sal q x', 'foo x`\n#x; sal q x',
];
test('workerCheck: a line continuation after a statement block is white space, not a command word', () => {
  for (const c of CONTINUED_PS) assert.equal(workerCheck(c, 'powershell'), null, c);
  for (const c of CONTINUED_DENY_PS) assert.deepEqual(dc(c, 'powershell'), ['deny', ...AC], c);
});
// a param block ends at its ), so a statement can follow it on the same line and end with its own block
const AFTER_PARAM_PS = [
  "function f { param($a) if ($a) { 'x' } sal g g''it; g push }", "function f { param($a) try { 'x' } catch { } sal q x }",
  "function f { param($a) foreach ($i in $a) { 'x' } sal q x }", "function f { param($a) do { 'x' } while ($false) sal q x }",
  "1 | ForEach-Object { param($a) if ($a) { 'x' } sal q x }",
  "& { for ($i=0; $i -lt 3; $i+=1) { 'a' } sal q x }",
];
test('workerCheck: a statement after a param block or first in an invoked block ends with its block', () => {
  for (const c of AFTER_PARAM_PS) assert.deepEqual(dc(c, 'powershell'), ['deny', ...AC], c);
  for (const c of ["function f { param($a) if ($a) { 'x' } else { 'y' } }", 'function f { param($a) Write-Output sal }']) assert.equal(workerCheck(c, 'powershell'), null, c);
});
// the ) of a param block is followed by a command; behind & or . or a pipe, param is an ordinary command and so is a param with no )
test('workerCheck: the word after a param block is a command', () => {
  for (const c of ['param($a) sal q x', 'function f { param($a) sal q x }', 'PARAM($a = (Get-Date)) sal q x', '& { param($a) sal q x }', 'param\n($a) sal q x']) assert.deepEqual(dc(c, 'powershell'), ['deny', ...AC], c);
  for (const c of ['& param($a) sal', '. param($a) sal', '1 | param($a) sal', 'param { } sal q x', 'function f { param($a) $a }']) assert.equal(workerCheck(c, 'powershell'), null, c);
});
// an assignment operator glued to the next word starts the right-hand side, as with spaces
const GLUED_ASSIGN_PS = [
  '$a =if ($true) { 1 } sal q x', '$a +=if ($true) { 1 } sal q x', '$a =foreach ($i in 1) { } sal q x', '$a =if($true) { 1 } sal q x', '$a =sal q x', '$a =$b =sal q x',
];
test('workerCheck: a command glued to an assignment operator is read as a command', () => {
  for (const c of GLUED_ASSIGN_PS) assert.deepEqual(dc(c, 'powershell'), ['deny', ...AC], c);
  assert.deepEqual(dc("$a =g''it push", 'powershell'), NON_LITERAL);
  for (const c of ['$a =1', "$a ='x'", '$a =$b', '$a +=if ($x) { 1 }', '$a =Get-Date']) assert.equal(workerCheck(c, 'powershell'), null, c);
});
// begin, process, end, dynamicparam and clean are named blocks only first in a script block or after another named block
const NOT_NAMED_BLOCK_PS = [
  'clean { 1 } sal', 'Get-Date; process { 1 } sal', 'function clean { $args }; clean { 1 } sal', 'if ($x) { process { 1 } sal }', 'Get-Date; end { 1 } sal',
  '1 | dynamicparam { 1 } sal', 'function f { Get-Date; begin { 1 } sal }',
];
const NAMED_BLOCK_KEPT_PS = [
  'begin { Start-Process node a } process { } end { Write-Output $x }', 'begin { Start-Process node a }; process { Write-Output $x }',
  'filter f($a) { begin { Start-Process node a } end { Write-Output $a } }', 'function f { param($a) process { Start-Process node a } end { Write-Output $a } }',
];
test('workerCheck: a named block keyword anywhere else is an ordinary command', () => {
  for (const c of [...NOT_NAMED_BLOCK_PS, ...NAMED_BLOCK_KEPT_PS]) assert.equal(workerCheck(c, 'powershell'), null, c);
});

// a compound line: every git or gh command is read-only with literal arguments and every other command is on the closed list
const COMPOUND_SH = [
  'git log --oneline -3 && git rev-parse --short main && ls hooks', 'cd /c/repo && git status', 'git status; git log -1', 'git status || echo none',
  'git log | head | tail', 'git log | head | head', 'git log | cat', 'git log --oneline | grep -n fix | sort | uniq | wc -l', 'git diff --stat | tail -3 | cut -c1-80',
  'pwd && ls -la && git branch -a', 'echo --- && git show HEAD && cat a.txt', 'gh pr view 1 && git status', 'git status && findstr x a.txt', 'git log && sort -n a.txt',
  'git log && uniq -c a.txt', 'git log && ls hooks/subagent-git', "git -C 'C:/a b' status && ls 'C:/a b'",
];
const COMPOUND_PS = ['Set-Location C:/repo; git status', 'set-location C:\\repo; git log -3', 'git log | Select-String fix | head -5', 'cd C:\\repo; git diff --stat | cat'];
test('workerCheck: a compound line of read-only git or gh commands and listed companions is allowed', () => {
  for (const c of COMPOUND_SH) assert.equal(dc(c)?.[0], 'allow', c);
  for (const c of COMPOUND_PS) assert.equal(dc(c, 'powershell')?.[0], 'allow', c);
  assert.deepEqual(verdict('git log --oneline -3 && git rev-parse --short main && ls hooks'), ['allow', 'read-only', 'log', 'other']);
  assert.deepEqual(verdict('cd x && gh pr view 1'), ['allow', 'gh-read', 'pr', 'other']);
});

const ENC = Buffer.from('git push origin main', 'utf16le').toString('base64');
const COMPOUND_DENY_SH = [
  // a writing command after a reading one
  'git status && git push', 'git log; git reset --hard HEAD~1', 'ls; git clean -fdx', 'cd x && git checkout -- a.js', 'git status && git stash drop',
  'pwd && git branch -D topic', 'git log | head && git commit -m x', 'git status && gh pr merge 1', 'git status && git -c core.pager=x log',
  // a launcher on the line, also wsl with --exec, which only a single command may use
  'wsl -d Ubuntu --exec ls /home/x && wsl -d Ubuntu --exec git -C /home/x status', 'cd /c/repo && wsl -d Ubuntu -e git log -3 | head -5',
  // a command that is not on the list
  'git log && node x.js', 'git log | tee f', 'git log | xargs rm', 'git log | sh', 'git log | bash', 'git log && export A=1', 'git log && sed -n 1p f',
  'for f in a; do git log; done', 'git log && env ls', 'git log && /bin/ls', 'git log && LS',
  // the option limits of sort and uniq
  'git log && sort -o f a', 'git log && sort "-o" f a', 'git log && sort -nof a', 'git log && sort --output=f a', 'git log && sort --outp=f a',
  'git log && sort --compress-program=sh a', 'git log && uniq a b', 'git log && uniq -c a b', 'git log && uniq - b', 'git log && uniq -- a b', 'git log && uniq "a" "b"',
  // redirections, a single &, an empty segment, a second line
  'git log && echo x > f', 'git log && cat < f', 'git log 2>&1 | head', 'git status 2>/dev/null && ls', 'git status & ls', 'git status && ls &', 'git status && ls;',
  'git status && ls |', '&& git status', 'git status |& cat', 'git status && ls\ngit log',
  // arguments that are not literal, a backslash, or a mention beside git
  'git status && echo $x', 'git status && echo $(x)', 'git status && ls *.js', 'git status && ls {a,b}', 'git status && ls a\\ b', 'git status && sort C:\\a\\; cat -o f',
  'git status && ls git', 'git status && echo "git push"', 'git status && grep -r git .',
  // an assignment in front of git
  'cd x && FOO=1 git status', 'cd x && GIT_PAGER=x git log', 'cd x && MSYS_NO_PATHCONV=1 git status',
  // quoted options that the shell unquotes
  'cd x && git log "--output=f"', "cd x && git diff '--ext-diff'", 'cd x && gh api repos/o/r "-X" DELETE', "cd x && gh api repos/o/r '--method=PATCH'",
  // a quote that would hide a separator
  'echo \'a"; git push; echo "b\' && git status',
  // nesting: subshell, substitution, here-document fed to a shell, function, encoded command
  'git status && (git push)', 'git status && echo $(git push)', 'git status && echo "$(git push)"', 'git status && echo `git push`', 'git status; bash <<EOF\ngit push\nEOF',
  'f() { git "$@"; }; f push', 'git status; f() { git push; }; f', `git status && powershell -enc ${ENC}`,
];
const COMPOUND_DENY_PS = [
  'git status; git push', 'git status; & { git push }', 'git status; 1 | % { git push }', `git status; powershell -enc ${ENC}`, 'function g { git @args }; git status; g push',
  'git status; cat @x', 'git status; git log @x', 'git status; git log 2>$null', 'git status; Remove-Item x', 'git log | Out-File f', 'git log | sort -o f',
  '$x = git status; git log', 'git status; $env:GIT_PAGER=\'x\'; git log',
];
test('workerCheck: a compound line with anything else stays denied', () => {
  for (const c of COMPOUND_DENY_SH) assert.equal(dc(c)?.[0], 'deny', c);
  for (const c of COMPOUND_DENY_PS) assert.equal(dc(c, 'powershell')?.[0], 'deny', c);
  assert.equal(dc('git status && alias g=git')?.[1], 'alias-carrier');
});

// no program that a launcher runs clears a word built at run time: the shell can give the launcher other words than the text shows
const LAUNCHER_ARGS_SH = [
  'timeout 100 node "$W/probe.mjs"', 'ls -d x* | xargs -I{} sed -n 1p {}', 'ls | xargs -I {} node run.mjs {}', 'nice -n 5 node "$x"', 'nice -5 node $x', 'nohup node "$x"',
  'timeout -s KILL -k 5 10m node $x', 'timeout --signal=INT --preserve-status 1.5 node $x', 'env -i -u B A=1 node $x', 'sudo -n -u bob ls $d', 'doas -u bob ls $d',
  'stdbuf -oL -e 0 node $x', 'xargs -0 -r -n 1 -P4 node $x', 'chronic node $x', 'timeout 5 node $x | head -5', 'timeout 5 /usr/bin/node $x', 'ls && timeout 5 node "$x" && ls',
  'nice -n >/dev/null 5 $A$B x', 'timeout -k 2>/dev/null 5 10 $x', 'env -u >f X $x', 'xargs -n <<<a 1 $x', 'xargs -I {}x node $x', "nice -n '' 5 $x",
];
// also with a program word that is built at run time or is a shell, odd options, xargs replace strings and git behind a launcher
const LAUNCHER_DENY_SH = [
  'timeout 5 $CMD', 'timeout 5 "$x" y', 'timeout 5 bash. -c "$x"', 'timeout 5 C:bash -c "$x"', 'timeout 5 rtk $x', 'timeout 5 bash -c "$x"', 'timeout 5 /bin/sh -c "$x"', 'timeout 5 bash.exe -c "$x"', 'timeout 5 bash5 -c "$x"', 'timeout 5 dash -c "$x"',
  'timeout 5 setsid $G push', 'timeout 5 find $d', 'timeout 5 flock f $x', 'timeout 5 busybox sh -c "$x"', 'xargs watch "$x"', 'timeout 5 parallel $x', 'timeout 5 npx $x',
  'nice timeout 5 node $x', 'timeout 5 sudo node $x', 'command timeout 5 node $x', 'eval timeout 5 node $x', 'timeout 5 "bash" -c "$x"', 'timeout 5 b\\ash -c "$x"',
  'timeout $T node x', 'sudo -u $U node x', 'sudo -i node $x', 'sudo -s node $x', 'env -S "$x" node', 'env A=$x node y', 'sudo A=1 bash -c "$x"', 'timeout -z 5 node $x',
  'timeout --unknown 5 node $x', 'timeout node $x', 'timeout 5 `echo node` $x', 'timeout 5 $(echo node) x', 'timeout 5 > f bash -c "$x"',
  'xargs -I node node $x', 'xargs -I od node $x', 'xargs -I{} {} $x', 'xargs -i node $x',
  'timeout 5 git log $x', 'timeout 5 gh pr view $x', 'timeout 5 node "$x" git push', 'xargs git $x',
];
test('workerCheck: a launcher followed by a word that is not literal is denied, whatever program it runs', () => {
  for (const c of LAUNCHER_DENY_SH) assert.equal(workerCheck(c, 'sh')?.decision, 'deny', c);
  for (const c of LAUNCHER_ARGS_SH) assert.deepEqual(dc(c), NON_LITERAL, c);
  for (const c of ['timeout 5 node $x', '& timeout 5 node $x', 'Start-Process node $x', 'timeout 5 cmd /c $x', 'timeout 5 pwsh -c $x', "nice -n '' 5 $x"]) assert.deepEqual(dc(c, 'powershell'), NON_LITERAL, c);
});

// PowerShell: a native program expands a quoted glob, brace or response file itself, and PowerShell 5.1 drops an empty argument
const PS_ARGS_DENY = [
  "git status; uniq 'a*.txt'", "git status; uniq '{a,b}'", "git status; uniq '@f'", "git status; uniq 'a?.txt'", "git status; uniq 'a[1].txt'", "git status; uniq 'a]'", "git status; uniq 'a}'",
  'git status; uniq "a*.txt"', "git status; ls 'x*'", "git log 'a*'; ls", "git status; git log --grep='a*'", "git status; ls ''", 'git status; ls ""', "git status; echo '@f'",
  'cd C:/r; git -C "" log push', "git status; git -C '' log commit -m x",
];
test('workerCheck: a PowerShell compound line with an argument that the program or the shell changes stays denied', () => {
  for (const c of PS_ARGS_DENY) assert.equal(dc(c, 'powershell')?.[0], 'deny', c);
  assert.deepEqual(dc('git status; uniq -c a.txt', 'powershell'), ['allow', 'read-only']);
  // a glob or a brace is not a plain word in sh either, quoted or not
  for (const c of ["git status; uniq 'a*.txt'", "git status; uniq '{a,b}'"]) assert.equal(dc(c)?.[0], 'deny', c);
});
// PowerShell 5.1 cuts an unquoted -name.ext word at the dot, and a Git for Windows program reads the quotes inside an argument again,
// so both can turn an input into the output operand of uniq
const PS_SPLIT_DENY = ['git status; uniq -c.out a.txt', 'git status; uniq a.txt -c.gitignore', 'git log -1; ls; uniq -_.a b', 'git status; uniq "-z\'" "\' a b\'"', 'git status; sort "\'-oout\'" a', 'git status; ls "it\'s"'];
test('workerCheck: a PowerShell compound line with a word that is split or unquoted again stays denied', () => {
  for (const c of PS_SPLIT_DENY) assert.equal(dc(c, 'powershell')?.[0], 'deny', c);
  assert.equal(dc('git status; uniq -c ./a.txt', 'powershell')?.[0], 'allow');
  // a quote, or a dot in a word that starts with -, is never a plain word
  for (const c of ["git log -3; ls -f='x.y'", 'git log -n1; cat --a.b', 'git status; cut -1.5 a']) assert.equal(dc(c, 'powershell')?.[0], 'deny', c);
});
// only space, tab and a newline at either end are white space to sh; a carriage return or a no-break space is part of a word
test('workerCheck: a compound line with other white space stays denied', () => {
  for (const c of ['git status; uniq -c a.txt \u00a0', 'git status; uniq -c a.txt \r', 'git status; uniq -c a.txt \v', '\u00a0git status; ls', "git status; ls 'a\u00a0b'"]) assert.equal(dc(c)?.[0], 'deny', c);
  for (const c of ['git status; uniq C:/a\u0085C:/b', 'git status; uniq -c a.txt \u00a0', 'git status; ls\rrm a']) assert.equal(dc(c, 'powershell')?.[0], 'deny', c);
  for (const c of ['git status && ls\n', ' \tgit status && ls\t ']) assert.equal(dc(c)?.[0], 'allow', JSON.stringify(c));
  assert.equal(dc('git status; ls\r\n', 'powershell')?.[0], 'allow');
});
test('workerCheck: a compound sh line that gives a git option an empty value stays denied', () => {
  for (const c of ['cd C:/r; git -C "" log push', "git status; git -C '' log commit -m x", "cd x && git --no-pager -C '' status"]) assert.equal(dc(c)?.[0], 'deny', c);
  // an empty word is not a plain word anywhere on the line; a quoted word that holds something is
  for (const c of ["git -C x status; ls ''", "git status; echo ''"]) assert.equal(dc(c)?.[0], 'deny', c);
  assert.equal(dc("git -C x status; ls 'a b'")?.[0], 'allow');
});

test('workerCheck: a gh group named like an object property is denied, never thrown', () => {
  for (const shell of ['sh', 'powershell']) for (const c of ['gh constructor x; git status', 'gh toString list && git log', 'gh __proto__ x; git status', 'gh hasOwnProperty x; git log', 'gh constructor x', 'gh toString list', 'gh __proto__ x', 'gh hasOwnProperty x', 'gh valueOf x | head']) assert.equal(workerCheck(c, shell)?.decision, 'deny', `${shell}: ${c}`);
});

test('workerCheck: the mention scan of a 200,000 character line stays linear', () => {
  for (const word of ['x-git ', ' git']) {
    const line = word.repeat(Math.ceil(200000 / word.length));
    const start = performance.now();
    workerCheck(line, 'sh');
    const ms = performance.now() - start;
    assert.ok(ms < 300, `${JSON.stringify(word)}: ${Math.round(ms)} ms`);
  }
});

// PowerShell 5.1 reads an unquoted comma next to white space or at the start of a word as an array and passes separate arguments
const PS_COMMA_DENY = [
  'git status; git -C r,push, log', 'git status; git -C r,commit, log -m x', 'git status; git -C r,reset, status --hard', 'git status; git diff --output, f',
  'git status; git diff --ext-diff, HEAD', 'git status; gh api repos/o/r/issues/1 --method, DELETE', 'git status; uniq in,victim, -c',
  // the comma at the start of a word, after a space and before a space, and the other separators
  'git status; git -C r ,push, log', 'git status; git -C ,r,push log', 'git status; git -C r, push, log', 'git status; git diff --output ,f', 'git status; git diff ,--output f',
  'git status; uniq in ,victim', 'git status; uniq ,in,victim', 'git status; uniq -c in, victim', 'git status; sort a -o, victim', 'git status; ls a,b',
  'git log | uniq in,victim, -c | head', 'git status && git -C r,push, log', 'cd x; git -C r,push, log | head',
];
test('workerCheck: a PowerShell compound line with a comma anywhere stays denied', () => {
  for (const c of PS_COMMA_DENY) assert.equal(dc(c, 'powershell')?.[0], 'deny', c);
});

// the plain forms a shell hands over as written pass; any other form keeps a line of several commands denied
const PLAIN_SH_ALLOW = [
  "git log --grep 'a b' | head | cat", 'git log --format=%h,%s | cat | head', 'git status; ls a@b+c:d=e', "git status; echo 'a b' --- ,x",
  "git -C x status; ls 'a b'", 'git status && ls -a ./x_y.z',
];
const PLAIN_SH_DENY = [
  'git status; ls "a"', 'git -C "C:/a b" status && ls "C:/a b"', 'git -C "C:/a b" status; ls', "git status; ls a'b'", "git log --grep='a' | cat | head",
  'git log HEAD^{} | cat | head', 'git status; ls =a', 'git status; cat -', 'git status; ls a#b', 'git status; ls a!', 'git status;\tls', 'git status; ls\ta', 'git status; ls \u00e9',
  "git status; ls 'a!'", "git status; ls 'x|y'", 'ls "x-git"', "ls 'x-git!'", 'ls x-git ~a',
];
const PLAIN_PS_ALLOW = ['git status; ls a=b+c', 'git status; ls C:\\a\\b.txt a.b', 'git log -n5; cat -c a-b.txt', 'git status; ls a:b/c_d', 'git status; uniq -'];
const PLAIN_PS_DENY = [
  "git status; ls 'a'", 'git status; ls "a"', 'git log --format=%h; ls', 'git status; ls a@b', 'git status; ls =a', 'git status; ls :a', 'git status; ls +a',
  'git status; ls -a.b', 'git status; ls -a:b', 'git status; ls C:\\a\\', 'git status; ls\ta', 'git status;\tls', 'git status; ls a#b', 'git status; ls a!', 'git status; ls \u00e9', 'git status; ls a`b',
  "ls 'x-git'", 'ls -x:x-git', 'ls x-git,a', 'ls x-git ~a', 'ls hooks/x-git -a.b',
];
test('workerCheck: a compound line is allowed only when every word is a plain literal word of its shell', () => {
  for (const c of PLAIN_SH_ALLOW) assert.equal(dc(c)?.[0], 'allow', c);
  for (const c of PLAIN_SH_DENY) assert.equal(dc(c)?.[0], 'deny', c);
  for (const c of PLAIN_PS_ALLOW) assert.equal(dc(c, 'powershell')?.[0], 'allow', c);
  for (const c of PLAIN_PS_DENY) assert.equal(dc(c, 'powershell')?.[0], 'deny', c);
});

// revision forms: ~ and ^ are plain inside a word. First in a word, or after : or =, a shell can read a ~ as a home folder; and
// PowerShell takes no ^ at all, since a batch file started there receives the word without it
const REVISION_SH = ['git log HEAD~1 && git status', 'git diff HEAD^ && git status', 'git log main~3^2 v1.0^ | cat | head', "git status; ls 'HEAD~1' 'x^' 'a ~b'", 'git status; ls x~ x^ a^^b'];
const REVISION_PS = ['git log HEAD~1 && git status', 'git status; git log main~3 x~', 'git status; ls a~1'];
test('workerCheck: ~ and ^ are plain inside a word of sh, and ~ inside a word of PowerShell', () => {
  for (const c of REVISION_SH) assert.equal(dc(c)?.[0], 'allow', c);
  for (const c of REVISION_PS) assert.equal(dc(c, 'powershell')?.[0], 'allow', c);
  for (const w of ['~', '~/x', '~user', 'x=~/y', 'a:~b', '^x', 'x=^y', 'a:^b']) {
    for (const c of [`git status; ls ${w}`, `git status; ls '${w}'`]) assert.equal(dc(c)?.[0], 'deny', c);
    assert.equal(dc(`git status; ls ${w}`, 'powershell')?.[0], 'deny', w);
  }
  for (const c of ['git diff HEAD^ && git status', 'git log HEAD^; ls', 'git status; ls x^', 'git status; ls a^^b', 'ls x-git a^1']) assert.equal(dc(c, 'powershell')?.[0], 'deny', c);
  for (const shell of ['sh', 'powershell']) assert.equal(workerCheck('ls x-git a~1', shell), null, shell);
});

// by construction: every compound line that is allowed holds plain words only, checked here apart from the module
const LETTERS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const madeOf = (w, others) => w !== '' && [...w].every((ch) => LETTERS.includes(ch) || others.includes(ch));
const markInside = (w) => [...w].every((ch, i) => !'~^'.includes(ch) || (i > 0 && !':='.includes(w[i - 1])));
const plainPs = (w) => madeOf(w, '._/\\:=+-~') && markInside(w) && !'=:+'.includes(w[0]) && !(w[0] === '-' && /[.:]/.test(w)) && !w.endsWith('\\');
const plainSh = (w) => (w.length > 2 && w[0] === "'" && w.at(-1) === "'" ? madeOf(w.slice(1, -1), ' ._/:=+-,@%~^') && markInside(w.slice(1, -1)) : madeOf(w, '._/:=+-,@%~^') && markInside(w) && w !== '-' && w[0] !== '=');
const GEN_HEADS = ['git status', 'git log', 'git diff', 'gh pr view', 'ls', 'cat', 'head', 'echo', 'grep', 'wc'];
const GEN_ARGS = [
  'a', 'a.txt', '-n', '-5', '--stat', 'C:/x', 'C:\\x', 'a=b', 'hooks/subagent-git', "'a b'", '"a"', 'a,b', '*.js', 'HEAD~1', '-a.b', '-x:y', '=a', ':a', '+a', '%h', '@x', '$x',
  'a\\', "''", '\u00e9', 'a\tb', 'a#b', '!a', 'a`b', '(a)', 'a>b', '-', 'HEAD^', 'main~3^2', 'x~', '~', '~/x', 'x=~/y', 'a:~b', '^x', "'a ~b'", "'~'",
];
test('workerCheck: in thousands of generated compound lines every allowed one holds plain words only', () => {
  let seed = 7;
  const pick = (list) => { seed = (seed * 48271) % 2147483647; return list[seed % list.length]; };
  for (const [shell, plain] of [['sh', plainSh], ['powershell', plainPs]]) {
    let allowed = 0;
    for (let i = 0; i < 4000; i++) {
      const command = () => [pick(GEN_HEADS), ...Array.from({ length: pick([0, 1, 2]) }, () => pick(GEN_ARGS))].join(' ');
      const line = `git status${pick([' && ', ' || ', '; ', ' | '])}${command()}${pick([' && ', '; ', ' | '])}${command()}`;
      if (workerCheck(line, shell)?.decision !== 'allow') continue;
      allowed++;
      assert.match(line, /^[ -~]+$/, `${shell}: ${JSON.stringify(line)}`);
      for (const part of line.split(/&&|\|\||[;|]/)) for (const w of part.match(/(?:'[^']*'|[^ '])+|'/g)) assert.ok(plain(w), `${shell}: ${JSON.stringify(line)} word ${JSON.stringify(w)}`);
    }
    assert.ok(allowed > 100, `${shell}: only ${allowed} allowed`);
  }
});

// the lines a worker may run: compound ones, one read with one inert pipe, and a listed command that names a dashed word
const STILL_ALLOWED = ['git log --oneline -3 && git rev-parse --short main && ls hooks', 'git status; git log -n 5', 'git log | head | tail', 'git log | cat', 'git status && git log', 'git diff --stat HEAD~1 | head -20'];
test('workerCheck: the ordinary read-only lines stay allowed in both shells', () => {
  for (const shell of ['sh', 'powershell']) {
    for (const c of STILL_ALLOWED) assert.equal(dc(c, shell)?.[0], 'allow', `${shell}: ${c}`);
    assert.equal(workerCheck('ls hooks/danger-guard/subagent-git.txt', shell), null, shell);
  }
  assert.equal(dc("git log --grep 'a b' | head")?.[0], 'allow');
});

// outside a line of listed commands a dashed word is a mention, whatever program the line feeds it to
const DASH_UNLISTED_SH = [
  "echo x-git push | sed 's/x-//e'", "echo x-git push | awk '{system($0)}'", "echo x-git push | gawk '{system($0)}'",
  ...['ash', 'busybox ash', 'csh', 'tcsh', 'mksh', 'rbash', 'python3.12 -', 'pypy3 -', 'lua -', 'tclsh', 'bun run -', 'deno run -', 'parallel', 'at now', 'make -f -'].map((sink) => `echo x-git push | cut -c3- | ${sink}`),
  'find hooks -name a -exec x-git push {} +', 'ls &&& x-git push',
];
test('workerCheck: a dashed word stays a mention on a line with any command that is not listed or an unknown operator', () => {
  for (const c of DASH_UNLISTED_SH) assert.deepEqual(dc(c), NOT_ALLOWLISTED, c);
  for (const c of ["'x-git push'.Substring(2) | py -", 'ls &&& x-git push']) assert.deepEqual(dc(c, 'powershell'), NOT_ALLOWLISTED, c);
});

// letters after a dash inside a longer word are no mention of git or gh, only on a line of listed commands with plain words
test('workerCheck: git or gh after a dash inside a longer word is not a mention; a parameter expansion and a path still are', () => {
  for (const c of ['ls hooks/subagent-git', 'cat notes/my-gh', 'ls hooks/danger-guard/subagent-git.txt', 'cat notes-git.md']) for (const shell of ['sh', 'powershell']) assert.equal(workerCheck(c, shell), null, `${shell}: ${c}`);
  for (const c of ['echo ${G-git}', 'echo ${G:-git}', 'echo ${A_1-gh}', 'echo ${A:-${B}-git}', 'echo "/usr/bin/git push" | sh', 'echo -git', 'node x.mjs --git-dir', 'echo a/git', 'echo x -gh', "echo 'a'-git", 'cat a\\-git']) assert.equal(workerCheck(c, 'sh')?.decision, 'deny', c);
});
// a shell, an interpreter, a launcher or a program that runs its input can build the call from a dashed word
const RUNS_ITS_INPUT = ['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'cmd', 'powershell', 'pwsh', 'node', 'python', 'python3', 'perl', 'ruby', 'php', 'xargs sh', 'source /dev/stdin', '. /dev/stdin', '/bin/bash', 'bash.exe', 'C:/x/node.exe', 'NODE', 'exec cat', 'eval x', 'iex', 'Invoke-Expression'];
const DASH_RUN_SH = [
  'echo x-git push | cut -d- -f2,3 | sh', "echo x-git-push | tr - ' ' | sh", 'echo x-git push | cut -c3- | bash', 'echo x-git push | xargs -I % % ',
  'node evidence.mjs repo danger-guard/subagent-git', 'node x.mjs a/worker-git-rule', 'cat <(echo x-git push)', 'echo x-git push | tee >(cut -c3- | sh)',
  'nice x-git push', 'env x-git push', 'ssh host x-git push', 'timeout 5 ls x-git', 'command x-git', 'sudo ls x-git', 'wsl -d Ubuntu --exec ls x-git', 'true & x-git push',
];
test('workerCheck: the dash exception is off on a line that can run its own text', () => {
  for (const sink of RUNS_ITS_INPUT) assert.equal(workerCheck(`echo x-git push | cut -c3- | ${sink}`, 'sh')?.decision, 'deny', sink);
  for (const c of DASH_RUN_SH) assert.equal(workerCheck(c, 'sh')?.decision, 'deny', c);
  for (const c of ['& x-git push', '. ./x-git push',"'x-git' | % { & $_ }", 'echo x-git push | pwsh -c -', 'Start-Process x-git']) assert.equal(workerCheck(c, 'powershell')?.decision, 'deny', c);
  assert.deepEqual(dc('node evidence.mjs repo danger-guard/subagent-git'), NOT_ALLOWLISTED);
});
test('workerCheck: a name written with quotes or a backtick inside still turns the dash exception off', () => {
  for (const c of ["find x -exec s''h x-git push", 'find x -exec no""de x-git'])assert.equal(workerCheck(c, 'sh')?.decision, 'deny', c);
  for (const c of ["FOO=1 t''imeout ls x-git", 'Write-Output x-git p`wsh']) assert.equal(workerCheck(c, 'powershell')?.decision, 'deny', c);
});

// one git or gh command, optionally with one pipe: every option check reads the word the program receives, so a quoted word cannot
// pass a check that its unquoted twin fails
const QUOTED_OPTION_DENY = [
  'git log "--output=f"', "git log '--output=f'", 'git diff "--ext-diff"', 'gh api repos/o/r "-X" DELETE', "gh api repos/o/r '--method' DELETE",
  'git log | sort "-o" f', 'git log "-o" x', 'git log "--textconv"', 'git log --grep "-o"', 'gh api "-X" repos/o/r', "gh api repos/o/r '--method=PATCH'",
  'git config --get "-x"', 'git log | grep "--output=f"', 'git log | sort "--compress-program=x" a', "git log | sort '--outp=f'",
];
test('workerCheck: a quoted option of a single command is judged without its quotes', () => {
  for (const shell of ['sh', 'powershell']) for (const c of QUOTED_OPTION_DENY) assert.deepEqual(dc(c, shell), NOT_ALLOWLISTED, `${shell}: ${c}`);
  // PowerShell 5.1 drops an empty quoted word, so -C takes the next word and the one after it is the subcommand; sh hands it over
  for (const c of ['git -C "" log push', "git -C '' log commit -m x"]) assert.deepEqual(dc(c, 'powershell'), NOT_ALLOWLISTED, c);
  for (const c of ['git -C "" log push', "git -C '' log commit"]) assert.deepEqual(dc(c, 'sh'), ['allow', 'read-only'], c);
});

const PIPE_LIMIT_DENY = [
  'git log | uniq a b', 'git log | uniq -c a b', 'git log | uniq "a" "b"', 'git log | uniq - b', 'git log | uniq -- a', 'git log | UNIQ a b', 'git log | uniq -f 1 a',
  'gh pr view 1 | uniq a b', 'git log | uniq "--output=f"', 'git log | uniq "--compress-program=x"',
  'git log | sort -o f a', 'git log | sort -nof a', 'git log | sort --output=f a', 'git log | sort --compress-program=x a',
];
// PowerShell only: a word that the shell cuts, or that the program expands or reads again, is not one operand
const PIPE_WORD_DENY_PS = ['git log | uniq -c.out a.txt', 'git log | uniq "a*.txt"', "git log | uniq '{a,b}'", "git log | uniq '@f'", 'git log | uniq "-z\'" "\' a b\'"', 'git log | sort "\'-oout\'" a'];
test('workerCheck: the piped program has the operand limits of a compound line', () => {
  for (const shell of ['sh', 'powershell']) for (const c of PIPE_LIMIT_DENY) assert.deepEqual(dc(c, shell), NOT_ALLOWLISTED, `${shell}: ${c}`);
  for (const c of PIPE_WORD_DENY_PS) assert.deepEqual(dc(c, 'powershell'), NOT_ALLOWLISTED, c);
  // the limits are those of a longer line, so a long option of uniq that writes nothing passes, quoted or not
  for (const shell of ['sh', 'powershell']) {
    for (const c of ['git log | uniq', 'git log | uniq -c', 'git log | uniq -c a.txt', 'git log | uniq --count', 'git log | uniq "--count"', 'git log | uniq --skip-fields=1', '$x = git log | uniq --count', 'git log | sort -n a.txt', 'git log | head -5']) {
      if (shell === 'sh' && c.startsWith('$')) continue; // only PowerShell assigns this way
      assert.deepEqual(dc(c, shell), ['allow', 'read-only'], `${shell}: ${c}`);
    }
  }
});

test('workerCheck: an unquoted comma in a single PowerShell command can make an array, so the line is off the allowlist', () => {
  for (const c of ['git log --format=%H,%an', 'git -C r,push, log', 'git -C r ,push log', 'gh pr view 1,2', 'git log | grep a,b', 'git log | head -1,2']) assert.deepEqual(dc(c, 'powershell'), NOT_ALLOWLISTED, c);
  for (const c of ['git log --format="%H,%an"', "git log --format='%H,%an'", 'git log "--format=%H,%an"', "git log | grep 'a,b'"]) assert.deepEqual(dc(c, 'powershell'), ['allow', 'read-only'], c);
  // sh has no comma arrays
  for (const c of ['git log --format=%H,%an', 'git -C r,push, log']) assert.deepEqual(dc(c, 'sh'), ['allow', 'read-only'], c);
});

// words that reach the program as other words than the line shows
test('workerCheck: an unquoted PowerShell word that starts with @ is a splat, which can vanish', () => {
  for (const c of ['git -C @x log push', 'git -C @args log commit -m x', 'git -C @nope log commit -m x', 'git log @f', '$x = git log @f', 'git log | grep @x']) assert.deepEqual(dc(c, 'powershell'), NOT_ALLOWLISTED, c);
  for (const c of ['git log "@{u}"', "git log '@f'", 'git log main@x', 'git log HEAD@1']) assert.deepEqual(dc(c, 'powershell'), ['allow', 'read-only'], c);
  assert.deepEqual(dc('git log @f', 'sh'), ['allow', 'read-only']);
});

test('workerCheck: an unquoted sh word that ends in a backslash joins what follows, so the line is off the allowlist', () => {
  for (const c of ['git -C C:\\a\\ log push', 'git log C:\\a\\| head --ext-diff', 'git log C:\\a\\| head --textconv', 'git log C:\\a\\ | head', 'git log C:\\a\\', 'git log | grep C:\\a\\']) assert.deepEqual(dc(c, 'sh'), NOT_ALLOWLISTED, c);
  assert.deepEqual(dc('git log C:\\a\\b', 'sh'), ['allow', 'read-only']);
  assert.deepEqual(dc('git log C:\\a\\', 'powershell'), ['allow', 'read-only']);
});

test('workerCheck: behind the wsl prefix an empty quoted word is dropped before judging', () => {
  for (const shell of ['sh', 'powershell']) {
    for (const c of ['wsl -d Ubuntu -e git -C "" log push', "wsl -d Ubuntu --exec git -C '' log commit -m x", 'MSYS_NO_PATHCONV=1 wsl -d Ubuntu --exec git -C "" log push']) assert.equal(dc(c, shell)?.[0], 'deny', `${shell}: ${c}`);
    assert.deepEqual(dc('wsl -d Ubuntu --exec git log', shell), ['allow', 'read-only'], shell);
  }
  assert.deepEqual(dc('git -C "" log', 'sh'), ['allow', 'read-only']);
});

test('workerCheck: an unquoted word with a control character is off the allowlist', () => {
  for (const shell of ['sh', 'powershell']) {
    for (const c of ['git log --grep C:/x\u0085--output=f', 'git log C:/x\u0001', 'git log C:/x\u001fy', 'git log C:/x\u007f', 'git -C C:/x\u009f log', 'git log | grep C:/x\u0085y']) assert.deepEqual(dc(c, shell), NOT_ALLOWLISTED, `${shell}: ${JSON.stringify(c)}`);
    assert.deepEqual(dc('git log C:/\u00f1/x', shell), ['allow', 'read-only'], shell);
  }
  // at an end of the line too: sh keeps these as a word of their own, which trimming would hide
  for (const c of ['git log | uniq a \u000b', 'git log | uniq a \u000c', 'git log | uniq a \r', '\u000cgit log']) assert.deepEqual(dc(c, 'sh'), NOT_ALLOWLISTED, JSON.stringify(c));
  for (const shell of ['sh', 'powershell']) assert.deepEqual(dc('git log \r\n', shell), ['allow', 'read-only'], shell);
});

test('workerCheck: a piped uniq or sort in PowerShell takes no leading ~', () => {
  for (const c of ['git log | uniq ~', "git log | uniq '~'", 'git log | uniq "~/x"', 'git log | sort x=~/y']) assert.deepEqual(dc(c, 'powershell'), NOT_ALLOWLISTED, c);
  assert.deepEqual(dc('git log | uniq HEAD~1', 'powershell'), ['allow', 'read-only']);
  assert.deepEqual(dc('git log | uniq ~/x', 'sh'), ['allow', 'read-only']);
});

test('workerCheck: a comma in a Windows path is an array in PowerShell too', () => {
  assert.deepEqual(dc('git -C C:\\r,push log', 'powershell'), NOT_ALLOWLISTED);
});

test('workerCheck: a quoted word that the typed form refuses stays refused', () => {
  for (const shell of ['sh', 'powershell']) for (const c of ['git --no-pager branch "-a"', 'git -C r "log"', 'git "--no-pager" log', 'gh "api" repos/o/r -i']) assert.deepEqual(dc(c, shell), NOT_ALLOWLISTED, `${shell}: ${c}`);
});

test('workerCheck: the piped word limits deny no more than they need', () => {
  for (const c of ['git log | uniq ""', 'git log | uniq --files0-from="f"']) assert.equal(dc(c, 'powershell')?.[0], 'allow', c);
  for (const c of ['git log | sort "*"', 'git log | uniq "@f"']) assert.equal(dc(c, 'sh')?.[0], 'allow', c);
});

test('workerCheck: a quoted value of a single command that is no forbidden option stays allowed', () => {
  for (const shell of ['sh', 'powershell']) {
    for (const c of ['git -C "/home/x y" status', 'git log --grep "a b"', 'git log --format="%h %s"', 'git config --get "user.name"', 'git log | uniq -c', 'git log --format="-o"', "git log --grep 'a b' | grep 'c d'"]) assert.equal(dc(c, shell)?.[0], 'allow', `${shell}: ${c}`);
  }
});

// these start a program named in the repository's config: a smudge filter, or gpg.program to check a signature
const FILTER_AND_SIGNATURE = [
  'git cat-file --filters HEAD:f', 'git cat-file --filt HEAD:f', 'git cat-file "--filters" HEAD:f', "git cat-file '--filters' HEAD:f",
  'git log --show-signature', 'git show --show-signature', 'git log --show-sig', 'git log "--show-signature"', "git log '--show-signature'",
  'git log --show-signature | head', 'git -C r --no-pager show --show-signature', 'wsl -d Ubuntu --exec git log --show-signature',
];
const SIGNATURE_FORMAT = [
  'git log --format=%G?', 'git log --format=%GK', 'git log --format="%GK"', "git log --format='%G?'", 'git log "--format=%GK"', "git log '--format=%GK'",
  'git log --pretty="%GK"', "git log --pretty='format:%h %G?'", 'git log --pretty=tformat:%GS', 'git show -s --format=%GG',
  'git log --format "%GK"', "git log --pretty '%G?'", 'git log --format %GF', 'git log --pretty %GP', 'git log "--format" %GT', 'git shortlog --format=%GK',
  'git log --format=%GK | head', 'wsl -d Ubuntu --exec git log --format=%GK',
  // git takes +, - or a space between % and the placeholder, and the signature is still checked
  'git log --format="%+GK"', 'git log --format="%-G?"', 'git log --format="% GK"', "git log --pretty '%-G?'",
];
test('workerCheck: an option that runs a filter or checks a signature is off the allowlist, and so is a format with %G', () => {
  for (const shell of ['sh', 'powershell']) for (const c of [...FILTER_AND_SIGNATURE, ...SIGNATURE_FORMAT]) assert.deepEqual(dc(c, shell), NOT_ALLOWLISTED, `${shell}: ${c}`);
  for (const c of ['$x = git log --format=%GK', '$x = git log --show-signature']) assert.deepEqual(dc(c, 'powershell'), NOT_ALLOWLISTED, c);
});

const COMPOUND_PROGRAM_SH = [
  'git status; git log --format=%GK', "git status; git log --format '%GK'", "git status; git log --pretty '%GS'", 'git status && git show -s --format=%GG',
  'git log --pretty=%GK | cat | head', "cd x && git log '--show-signature'",
  'git status; git log --format=%+GK', 'git status; git log --format=%-GK', "git status; git log --format '% GK'",
];
const COMPOUND_PROGRAM = [
  'git status; git log --show-signature', 'git status && git show --show-signature', 'git status; git cat-file --filters HEAD:f',
  'git log --show-sig | cat | head', 'cd x; git cat-file --filt HEAD:f', 'git status; git log --format=%GK',
  'git status; git log --format="%+GK"', 'git status; git log --format="%-G?"', 'git status; git log --format="% GK"',
];
test('workerCheck: the same options and formats are refused in a compound line', () => {
  for (const c of COMPOUND_PROGRAM_SH) assert.deepEqual(dc(c, 'sh'), NOT_ALLOWLISTED, c);
  for (const shell of ['sh', 'powershell']) for (const c of COMPOUND_PROGRAM) assert.deepEqual(dc(c, shell), NOT_ALLOWLISTED, `${shell}: ${c}`);
});

const NO_PROGRAM = [
  'git log --format=%H', 'git log --pretty=oneline', 'git cat-file -p HEAD', 'git show --stat', 'git log --format=%h', 'git log --format="%h %s"',
  'git log --format=%g', 'git log --format=%gD', 'git log --pretty=format:%H', "git log --pretty='format:%an <%ae>'", 'git log --format "%h %s"',
  'git log --pretty short', 'git log --grep=%G', 'git log -S%G', 'git log --no-show-signature', 'git log --show-pulls', 'git show --show-notes',
  'git rev-parse --show-toplevel', 'git rev-parse --show-prefix', 'git status --short', 'git status --show-stash', 'git diff --stat',
  'git diff --shortstat HEAD~1', 'git log --since=1.day', 'git log --follow -- a.txt', 'git log --first-parent', 'git log --full-history',
  'git log --find-renames', 'git log --source --all', 'git cat-file -t HEAD', 'git cat-file --batch-check', 'git ls-files --full-name',
  'git shortlog -sn', 'git describe --tags', 'git show --format=%H --no-patch', 'git log --format=%H | head',
];
test('workerCheck: read-only lines without a filter, a signature check or %G in a format keep their verdict', () => {
  assert.ok(NO_PROGRAM.length >= 30);
  for (const shell of ['sh', 'powershell']) {
    for (const c of NO_PROGRAM) assert.deepEqual(dc(c, shell), ['allow', 'read-only'], `${shell}: ${c}`);
    for (const c of ['git status && git show --stat', 'git status; git cat-file -p HEAD', 'git log --no-show-signature | cat | head']) assert.deepEqual(dc(c, shell), ['allow', 'read-only'], `${shell}: ${c}`);
  }
  assert.deepEqual(dc('git status; git log --format=%H', 'sh'), ['allow', 'read-only']);
});

// harmless lines the rule refuses anyway: --filter is a prefix of --filters, %%G is a literal %G, and the word after --pretty is
// read as its value
const ACCEPTED_FALSE_DENIES = ['git log --filter=blob:none', 'git log --format=%%G', 'git log --pretty --grep=%G'];
test('workerCheck: the accepted false denies of the filter and format checks stay denied', () => {
  for (const shell of ['sh', 'powershell']) for (const c of ACCEPTED_FALSE_DENIES) assert.deepEqual(dc(c, shell), NOT_ALLOWLISTED, `${shell}: ${c}`);
});

test('workerCheck: every format option of a line is read, not only the first one', () => {
  for (const shell of ['sh', 'powershell']) for (const c of ['git log --format=%H --pretty=%GK', 'git log --format=%H --format %GK', 'git log --pretty short --format=%GK']) assert.deepEqual(dc(c, shell), NOT_ALLOWLISTED, `${shell}: ${c}`);
  assert.deepEqual(dc('git status; git log --format=%H --pretty=%GK', 'sh'), NOT_ALLOWLISTED);
});

// shortlog --group takes a format too, with or without format:, so the same placeholder checks the signature there
const SIGNATURE_GROUP = [
  'git shortlog --group=format:%GK', 'git shortlog --group=%GK', 'git shortlog --group %GK', 'git shortlog --group format:%GK',
  'git shortlog --group="format:%GK"', "git shortlog --group='%GK'", 'git shortlog "--group=%GK"', "git shortlog '--group=format:%GK'",
  'git shortlog --group "format:%GK"', "git shortlog --group '%GK'", 'git shortlog "--group" %GK', "git shortlog --group 'format:%h %G?'",
  'git shortlog --group="%+GK"', 'git shortlog --group="format:%-G?"', 'git shortlog --group "% GK"', 'git shortlog --gro=%GK',
  'git shortlog --group=author --group=%GK', 'git shortlog -sn --group=%GK', 'git shortlog --group=%GK | head',
  'git -C r --no-pager shortlog --group=%GK', 'wsl -d Ubuntu --exec git shortlog --group=format:%GK',
];
test('workerCheck: a shortlog group format with %G is off the allowlist', () => {
  for (const shell of ['sh', 'powershell']) for (const c of SIGNATURE_GROUP) assert.deepEqual(dc(c, shell), NOT_ALLOWLISTED, `${shell}: ${c}`);
  assert.deepEqual(dc('$x = git shortlog --group=%GK', 'powershell'), NOT_ALLOWLISTED);
});

const COMPOUND_GROUP_SH = [
  'git status; git shortlog --group=format:%GK', 'git status; git shortlog --group=%GK', 'git status && git shortlog --group %GK',
  "git status; git shortlog --group 'format:%GK'", "git status; git shortlog '--group=%GK'", 'git shortlog --group=%+GK | cat | head',
  'cd x; git shortlog --group format:%GK', "git status; git shortlog --group '% GK'",
];
test('workerCheck: a shortlog group format with %G is refused in a compound line', () => {
  for (const c of COMPOUND_GROUP_SH) assert.deepEqual(dc(c, 'sh'), NOT_ALLOWLISTED, c);
});

const NO_SIGNATURE_GROUP = [
  'git shortlog -sn', 'git shortlog -s -n --all', 'git shortlog --summary --numbered', 'git shortlog -sne HEAD~5..HEAD', 'git shortlog -c',
  'git shortlog --committer', 'git shortlog --group=author', 'git shortlog --group author', 'git shortlog --group=committer -s',
  'git shortlog --group=trailer:Reviewed-by', 'git shortlog --group trailer:Co-authored-by', 'git shortlog --group=author --group=committer',
  'git shortlog --group=format:%an', 'git shortlog --group=%an', 'git shortlog --group format:%cn', 'git shortlog --group="format:%an <%ae>"',
  'git shortlog --group=format:%gD', 'git shortlog --format=%s', 'git shortlog --since=1.week', 'git log --grep %G',
  'git log --date=format:%G', 'git log --graph --oneline',
];
test('workerCheck: read-only lines without %G in a group format keep their verdict', () => {
  assert.ok(NO_SIGNATURE_GROUP.length >= 20);
  for (const shell of ['sh', 'powershell']) {
    for (const c of NO_SIGNATURE_GROUP) assert.deepEqual(dc(c, shell), ['allow', 'read-only'], `${shell}: ${c}`);
    for (const c of ['git status; git shortlog -sn', 'git status && git shortlog --group=author']) assert.deepEqual(dc(c, shell), ['allow', 'read-only'], `${shell}: ${c}`);
  }
  assert.deepEqual(dc('git status; git shortlog --group=format:%an', 'sh'), ['allow', 'read-only']);
});

