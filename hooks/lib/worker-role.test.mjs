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
    'git status; git push', 'git status && git push', 'git status ; git commit -m x', 'git status | git push', 'git log | tee x', 'git log > out.txt', 'git log >> out.txt', 'git log < in.txt', 'git status &', 'git log | head | tail', 'git log | grep git']) assert.deepEqual(dc(c), verdictOf(c), c);
  for (const c of ['git log -1 --format="git push origin HEAD" | iex', 'git log | Invoke-Expression', '$x = git status; git push', 'git status ; git push', 'git status (git commit -m x)', 'git status `; git push']) assert.deepEqual(dc(c, 'powershell'), verdictOf(c), c);
  // wrappers, interpreters and every shape of the earlier rounds
  for (const c of ['sudo git status', 'doas git status', 'ssh host git status', 'xargs git status', 'echo push | xargs git', 'env git status', 'env -i git status', 'timeout 5 git log', 'time git status', 'nohup git status', 'command git status', 'exec git status', 'chronic git push', 'which git', 'bash -lc "git status"', "bash -c 'git push'", 'sh -c "git status"', 'eval "git status"', 'cmd /c "git status"', 'wsl -d Ubuntu bash -lc "git status"', 'wsl git status', 'wsl -d Ubuntu -u root git status',
    'G=git; echo push | xargs $G', 'G=git; sudo $G push', "GH_PAGER='git push' gh pr view 1", 'GIT_PAGER=x git log', 'FOO=1 git status', 'git status # git push', 'git status\ngit push', 'echo "git push"', "echo 'git push is denied'", 'grep -r "git push" .', 'cat <<EOF\ngit push\nEOF', 'bash <<< "git push"', 'rg --pre=git foo push', 'wsl -d Ubuntu --exec /usr/lib/git-core/git-commit -m x', 'git-push origin main', '/usr/lib/git-core/git-receive-pack x',
    'git', 'git --version', 'git push', 'git commit -m x', 'git fetch', 'git grep foo', 'git rev-list HEAD', 'git stash list', 'git worktree list', 'git -c core.pager=x log', 'git -c color.ui=always log', 'git --git-dir=x log', 'git --exec-path status', 'git --config-env=core.fsmonitor=X status', 'GIT_EXTERNAL_DIFF=x git diff', 'git log --output=f', 'git log --outp=f', 'git log --o=f', 'git diff --ext-diff', 'git diff --ext=x', 'git show --textconv HEAD', 'git log --open-files-in-pager=x', 'git log -O x', 'git log -iO', 'git log -o x', 'git log --exec=x', 'git log --upload-pack=x',
    'git branch -D x', 'git branch newname', 'git branch --contains HEAD', 'git branch --list "f*"', 'git remote add o u', 'git remote show origin', 'git tag v1', 'git tag -d v1', 'git config user.name x', 'git config --global --get x', 'git config --unset a', 'git config -e', 'git config --get-regexp x',
    'gh pr create', 'gh pr merge 1', 'gh pr -b view merge 1', 'gh -R o/r pr view 1', 'gh --repo o/r pr view 1', 'gh pr --body x view', 'gh api', 'gh api -X POST repos/o/r/issues', 'gh api repos/o/r --method PATCH', 'gh api repos/o/r --me=PATCH', 'gh api repos/o/r -f a=b', 'gh api -XDELETE repos/o/r', 'gh api repos/o/r -iX PATCH', 'gh api repos/o/r --input f', 'gh api repos/o/r --field a=b', 'gh api repos/o/r --raw-field a=b', 'gh api repos/o/r -F a=b', 'gh release create v1', 'gh repo sync', 'gh issue create', 'gh run rerun 1', 'gh pr',
    'git status "$x"', 'git log --grep "git commit"', 'git log *.js', 'git log {a,b}', 'git status ;', 'git status  | ', 'git log | sort -o f', 'git log | head | head', 'git log | sort --output=f', 'git log | grep "git push"', 'git log | grep git', 'git log | cat', 'git log | tee f']) assert.equal(verdict(c)?.[0], 'deny', c);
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
  'node C:/Projects/Kaizen/tools/memcheck/memcheck.mjs --need 4; "exit=$LASTEXITCODE"',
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
  "Start-Process wsl -ArgumentList '--cd','C:\\Projects\\Kaizen g\\it push origin main'", "Start-Process wsl -ArgumentList '--cd','C:\\x g\\it commit -am x'",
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
  ['MSYS_NO_PATHCONV=1 wsl -d Ubuntu --exec git -C /home/x/workspace/items ls-files --eol STATUS.md', 'ls-files'],
  ['MSYS_NO_PATHCONV=1 wsl -d Ubuntu --exec git -C /home/x/workspace/items status --short', 'status'],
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
