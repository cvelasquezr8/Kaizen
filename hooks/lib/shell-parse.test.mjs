import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse, gitArgs } from './shell-parse.mjs';

// Drive letters are written as <C> and turned into `C:` here, so no test line carries a literal drive path.
const fix = (s) => s.replace(/<([A-Za-z])>/g, '$1:');
const show = (c) => c.argv.map((w) => (w === '' || /\s/.test(w) ? `<${w}>` : w)).join(' ');
const shown = (r) => r.commands.map(show);
const b64 = (text) => Buffer.from(text, 'utf16le').toString('base64');
const quote = (s) => `'${s.replace(/'/g, "'\\''")}'`;
const wrap = (command, levels) => (levels === 0 ? command : wrap(`bash -c ${quote(command)}`, levels - 1));

// [shell, command, commands as argv text (words with spaces in <>), optional extra check]
const rawCorpus = [
  // simple commands, quoting and escapes
  ['sh', 'ls -la', ['ls -la']],
  ['sh', 'rm -rf /tmp/x', ['rm -rf /tmp/x']],
  ['sh', 'echo "a b"  \'c d\'', ['echo <a b> <c d>']],
  ['sh', 'rm -rf "<C>/Program Files/x"', ['rm -rf <<C>/Program Files/x>']],
  ['sh', "cat 'it'\\''s'", ["cat it's"]],
  ['sh', 'echo a\\ b', ['echo <a b>']],
  ['sh', 'echo "a\\"b" "c\\d"', ['echo a"b c\\d']],
  ['sh', 'git -C "/my repo" commit -m x', ['git -C </my repo> commit -m x']],
  ['sh', 'echo "a && b" \';\'', ['echo <a && b> ;']],
  // separators, comments, continuation
  ['sh', 'a && b || c ; d | e', ['a', 'b', 'c', 'd', 'e']],
  ['sh', 'a;b', ['a', 'b']],
  ['sh', 'a\nb', ['a', 'b']],
  ['sh', 'a\r\nb', ['a', 'b']],
  ['sh', 'rm \\\n-rf x', ['rm -rf x']],
  ['sh', 'sleep 1 &', ['sleep 1']],
  ['sh', 'echo hi # note', ['echo hi']],
  ['sh', '# note\nrm x', ['rm x']],
  ['sh', 'echo a#b', ['echo a#b']],
  ['sh', 'if true; then rm x; fi', ['true', 'rm x']],
  ['sh', 'for f in a b; do rm $f; done', ['for f in a b', 'rm $f']],
  ['sh', '{ rm x; }', ['rm x']],
  ['sh', '(cd /x && rm y)', ['cd /x', 'rm y']],
  // env prefixes and pass-through wrappers
  ['sh', 'GIT_DIR=/x/.git git commit -m hi', ['git commit -m hi'], (r) => assert.deepEqual(r.commands[0].env, { GIT_DIR: '/x/.git' })],
  ['sh', 'A=1 B="two words" cmd', ['cmd'], (r) => assert.deepEqual(r.commands[0].env, { A: '1', B: 'two words' })],
  ['sh', 'FOO=bar', []],
  ['sh', 'env FOO=1 rm -rf x', ['rm -rf x'], (r) => assert.deepEqual(r.commands[0].env, { FOO: '1' })],
  ['sh', 'nohup rm x &', ['rm x']],
  ['sh', 'time rm x', ['rm x']],
  ['sh', 'exec rm x', ['rm x']],
  ['sh', 'command -v git', ['command -v git']],
  // redirections
  ['sh', 'echo x > out.txt 2>&1', ['echo x'], (r) => assert.deepEqual(r.commands[0].redirects, [{ op: '>', target: 'out.txt' }, { op: '>&', target: '1' }])],
  ['sh', 'cat < in.txt >> log', ['cat'], (r) => assert.deepEqual(r.commands[0].redirects, [{ op: '<', target: 'in.txt' }, { op: '>>', target: 'log' }])],
  ['sh', 'echo a>b', ['echo a'], (r) => assert.deepEqual(r.commands[0].redirects, [{ op: '>', target: 'b' }])],
  // shell wrappers, eval, find -exec
  ['sh', "bash -c 'rm -rf x'", ['bash -c <rm -rf x>', 'rm -rf x']],
  ['sh', 'sh -c "rm x; ls"', ['sh -c <rm x; ls>', 'rm x', 'ls']],
  ['sh', "bash -lc 'rm x'", ['bash -lc <rm x>', 'rm x']],
  ['sh', "bash --norc -c 'rm x'", ['bash --norc -c <rm x>', 'rm x']],
  ['sh', "/bin/bash -c 'rm x'", ['/bin/bash -c <rm x>', 'rm x']],
  ['sh', 'bash script.sh -c foo', ['bash script.sh -c foo']],
  ['sh', 'eval "rm -rf x"', ['eval <rm -rf x>', 'rm -rf x']],
  ['sh', 'eval rm -rf x', ['eval rm -rf x', 'rm -rf x']],
  ['sh', 'find . -name x -exec rm -rf {} \\;', ['find . -name x -exec rm -rf {} ;', 'rm -rf {}']],
  ['sh', 'find . -exec rm {} +', ['find . -exec rm {} +', 'rm {}']],
  // substitutions
  ['sh', 'echo `rm x`', ['echo <`rm x`>', 'rm x']],
  ['sh', 'echo $(rm x)', ['echo <$(rm x)>', 'rm x']],
  ['sh', 'echo "$(rm x)"', ['echo <$(rm x)>', 'rm x']],
  ['sh', "echo '$(rm x)'", ['echo <$(rm x)>']],
  ['sh', 'echo $(echo $(rm x))', ['echo <$(echo $(rm x))>', 'echo <$(rm x)>', 'rm x']],
  ['sh', 'diff <(ls a) <(ls b)', ['diff <<(ls a)> <<(ls b)>', 'ls a', 'ls b']],
  ['sh', 'echo $((1+2))', ['echo $((1+2))']],
  // heredocs
  ['sh', 'cat <<EOF\nrm -rf x\nEOF', ['cat'], (r) => assert.deepEqual(r.commands[0].heredocs, ['rm -rf x\n'])],
  ['sh', 'cat <<EOF\n$(rm x)\nEOF', ['cat', 'rm x']],
  ['sh', "cat <<'EOF'\n$(rm x)\nEOF", ['cat']],
  ['sh', 'bash <<EOF\nrm x\nEOF', ['bash', 'rm x']],
  ['sh', 'cat <<-EOF\n\tx\n\tEOF\nrm y', ['cat', 'rm y']],
  ['sh', 'cat <<EOF | grep a\nx\nEOF', ['cat', 'grep a'], (r) => assert.deepEqual(r.commands[0].heredocs, ['x\n'])],
  ['sh', 'git commit -m "$(cat <<\'EOF\'\nfix: it\'s (done)\nEOF\n)" && ls', null, (r) => {
    assert.deepEqual(r.commands.map((c) => c.name), ['git', 'cat', 'ls']);
    assert.deepEqual(r.commands[1].heredocs, ["fix: it's (done)\n"]);
    assert.equal(r.unknown, null);
  }],
  // PowerShell dialect
  ['powershell', "Remove-Item -Recurse -Force '<C>\\a b'", ['Remove-Item -Recurse -Force <<C>\\a b>']],
  ['powershell', 'rm -r "<C>\\x"; ls', ['rm -r <C>\\x', 'ls']],
  ['powershell', 'Remove-Item <C>\\a\\b', ['Remove-Item <C>\\a\\b']],
  ['powershell', "Write-Host 'it''s'", ["Write-Host it's"]],
  ['powershell', 'Write-Host "a`"b"', ['Write-Host a"b']],
  ['powershell', 'Write-Host "a""b"', ['Write-Host a"b']],
  ['powershell', '& "<C>\\Program Files\\x\\y.exe" a', ['<<C>\\Program Files\\x\\y.exe> a']],
  ['powershell', 'Get-ChildItem | ForEach-Object { Remove-Item $_ }', ['Get-ChildItem', 'ForEach-Object', 'Remove-Item $_']],
  ['powershell', 'Get-Content ${env:HOME}', ['Get-Content ${env:HOME}']],
  ['powershell', 'Write-Host $(Remove-Item x)', ['Write-Host <$(Remove-Item x)>', 'Remove-Item x']],
  ['powershell', 'a && b', ['a', 'b']],
  ['powershell', 'powershell.exe -c "rm x"', ['powershell.exe -c <rm x>', 'rm x']],
  // PowerShell and cmd called from bash
  ['sh', 'powershell -Command "Remove-Item -Recurse x"', ['powershell -Command <Remove-Item -Recurse x>', 'Remove-Item -Recurse x']],
  ['sh', 'powershell.exe -NoProfile -c "rm -r x"', ['powershell.exe -NoProfile -c <rm -r x>', 'rm -r x']],
  ['sh', "pwsh -c 'rm -r x'", ['pwsh -c <rm -r x>', 'rm -r x']],
  ['sh', 'pwsh.exe -Command "rm -r x"', ['pwsh.exe -Command <rm -r x>', 'rm -r x']],
  ['sh', `powershell -EncodedCommand ${b64('Remove-Item -Recurse x')}`, [`powershell -EncodedCommand ${b64('Remove-Item -Recurse x')}`, 'Remove-Item -Recurse x']],
  ['sh', `powershell -NoProfile -enc ${b64('rm x; ls')}`, [`powershell -NoProfile -enc ${b64('rm x; ls')}`, 'rm x', 'ls']],
  ['sh', 'powershell -NoProfile -ExecutionPolicy Bypass -Command "rm x; ls"', ['powershell -NoProfile -ExecutionPolicy Bypass -Command <rm x; ls>', 'rm x', 'ls']],
  ['sh', 'powershell Remove-Item x', ['powershell Remove-Item x', 'Remove-Item x']],
  ['sh', 'powershell -Command Remove-Item -Recurse x', ['powershell -Command Remove-Item -Recurse x', 'Remove-Item -Recurse x']],
  ['sh', 'powershell -File script.ps1', ['powershell -File script.ps1']],
  ['sh', 'cmd /c "del /q x"', ['cmd /c <del /q x>', 'del /q x']],
  ['sh', 'cmd.exe /d /c rmdir /s /q x', ['cmd.exe /d /c rmdir /s /q x', 'rmdir /s /q x']],
  ['sh', 'cmd /k "dir"', ['cmd /k dir', 'dir']],
  ['powershell', 'cmd /c "del x"', ['cmd /c <del x>', 'del x']],
  // cmd dialect
  ['cmd', 'rd /s /q "<C>\\a b" & echo done', ['rd /s /q <<C>\\a b>', 'echo done']],
  ['cmd', 'echo a^&b', ['echo a&b']],
  ['cmd', 'del x && del y || del z', ['del x', 'del y', 'del z']],
  ['cmd', 'del "<C>\\Program Files\\x" | more', ['del <<C>\\Program Files\\x>', 'more']],
  ['cmd', 'echo %PATH% > out.txt', ['echo %PATH%'], (r) => assert.deepEqual(r.commands[0].redirects, [{ op: '>', target: 'out.txt' }])],
];
const corpus = rawCorpus.map(([shell, command, expected, check]) => [shell, fix(command), expected?.map(fix) ?? expected, check]);

test(`the corpus of ${corpus.length} commands splits into the expected commands`, () => {
  assert.ok(corpus.length >= 50);
  for (const [shell, command, expected, check] of corpus) {
    const r = parse(command, shell);
    if (expected) assert.deepEqual(shown(r), expected, `${shell}: ${JSON.stringify(command)}`);
    if (expected && !check) assert.equal(r.unknown, null, `unknown for ${shell}: ${JSON.stringify(command)}`);
    if (check) check(r);
  }
  console.log(`shell-parse corpus: ${corpus.length} commands`);
});

test('every command has its name, depth and way in', () => {
  const [outer, inner] = parse('/usr/bin/BASH.exe -c "rm x"').commands;
  assert.equal(outer.name, 'bash');
  assert.equal(outer.depth, 0);
  assert.equal(outer.via, '');
  assert.equal(outer.shell, 'sh');
  assert.equal(inner.name, 'rm');
  assert.equal(inner.depth, 1);
  assert.equal(inner.via, 'bash');
  assert.equal(parse('echo $(rm x)').commands[1].via, 'subst');
  assert.equal(parse('powershell -c "rm x"').commands[1].shell, 'powershell');
  assert.equal(parse('cmd /c "del x"').commands[1].shell, 'cmd');
});

test('a wrapper nested 4 deep is unwrapped; 5 deep returns unknown', () => {
  const four = parse(wrap('rm x', 4));
  assert.equal(four.unknown, null);
  assert.equal(four.commands.at(-1).name, 'rm');
  assert.equal(four.commands.at(-1).depth, 4);
  const five = parse(wrap('rm x', 5));
  assert.match(five.unknown, /deep/);
  assert.ok(!five.commands.some((c) => c.name === 'rm'));
});

test('an unknown wrapper, a command built at run time or an unreadable script returns unknown', () => {
  const unknown = [
    ['sh', 'xargs rm -rf'],
    ['sh', 'sudo rm x'],
    ['sh', "ssh host 'rm x'"],
    ['sh', 'wsl -- bash -c "rm x"'],
    ['sh', '$cmd arg'],
    ['sh', 'env -i rm x'],
    ['sh', 'time -p rm x'],
    ['sh', 'bash -c'],
    ['sh', 'powershell -EncodedCommand !!!'],
    ['sh', 'powershell -Command'],
    ['powershell', 'Invoke-Expression "rm x"'],
    ['powershell', 'iex $text'],
    ['powershell', 'Start-Process foo'],
    ['powershell', '& $cmd arg'],
    ['cmd', '%X% foo'],
    ['cmd', 'start foo'],
  ];
  for (const [shell, command] of unknown) {
    const r = parse(command, shell);
    assert.equal(typeof r.unknown, 'string', `${shell}: ${command}`);
    assert.ok(r.unknown.length > 0);
  }
});

test('the hatch comment is read only from line 1', () => {
  assert.deepEqual(parse('# kaizen-allow rm-outside: cleaning up\nrm -rf x').hatch, { rule: 'rm-outside', reason: 'cleaning up' });
  assert.deepEqual(shown(parse('# kaizen-allow rm-outside: cleaning up\nrm -rf x')), ['rm -rf x']);
  assert.equal(parse('rm -rf x\n# kaizen-allow rm-outside: cleaning up').hatch, null);
  assert.equal(parse('\n# kaizen-allow rm-outside: cleaning up\nrm x').hatch, null);
  assert.equal(parse('# kaizen-allow rm-outside:\nrm x').hatch, null);
  assert.equal(parse('echo hi').hatch, null);
  assert.deepEqual(parse('# kaizen-allow a-b: why\r\nrm x', 'powershell').hatch, { rule: 'a-b', reason: 'why' });
});

test('empty and non-string input parse to nothing', () => {
  for (const v of ['', '   ', undefined, null]) assert.deepEqual(parse(v), { hatch: null, commands: [], unknown: null });
});

test('a command inside ( ) or a wrapper is flagged, so a cd there is not mistaken for the shell\'s own', () => {
  const flags = (command, shell) => parse(command, shell).commands.map((c) => `${c.name}:${c.sub ? 'sub' : 'top'}`);
  assert.deepEqual(flags('(cd x); rm y'), ['cd:sub', 'rm:top']);
  assert.deepEqual(flags('a && (b; c) && d'), ['a:top', 'b:sub', 'c:sub', 'd:top']);
  assert.deepEqual(flags('(a; (b)); c'), ['a:sub', 'b:sub', 'c:top']);
  assert.deepEqual(flags('cd x && rm y'), ['cd:top', 'rm:top']);
  assert.deepEqual(flags('cd x | rm y; ls'), ['cd:sub', 'rm:sub', 'ls:top']);
  assert.deepEqual(flags('a || b | c && d'), ['a:top', 'b:sub', 'c:sub', 'd:top']);
  const wrapped = parse("bash -c 'cd x'; rm y").commands;
  assert.deepEqual(wrapped.map((c) => [c.name, c.depth, Boolean(c.sub)]), [['bash', 0, false], ['cd', 1, true], ['rm', 0, false]]);
  assert.deepEqual(parse('echo $(cd x)').commands.map((c) => [c.name, Boolean(c.sub)]), [['echo', false], ['cd', true]]);
});

test('a word made only of literal text is marked: single quotes and escapes hold back $( ), backticks and variables', () => {
  const lit = (command, shell) => parse(command, shell).commands[0].literal.join(',');
  const B = String.fromCharCode(96);
  assert.equal(lit(`git commit -m 'fix: quote ${B}npm ci${B} in docs'`), 'true,true,true,true');
  assert.equal(parse(`git commit -m 'fix: quote ${B}npm ci${B} in docs'`).commands.length, 1, 'no substitution inside single quotes');
  assert.equal(lit("echo '$(rm x)' '$HOME'"), 'true,true,true');
  assert.equal(lit('echo a\\$b'), 'true,true');
  assert.equal(lit(`echo $HOME "a $HOME" "$(x)" ${B}y${B} "${B}z${B}" "it's ok"`), 'true,false,false,false,false,false,true');
  assert.equal(lit('A=1 git commit -m \'x $y\''), 'true,true,true,true', 'aligned with argv after the env prefix');
  assert.equal(lit("Write-Host '$x' \"$x\" y", 'powershell'), 'true,true,false,true');
  assert.equal(lit('echo 50 %PATH%', 'cmd'), 'true,true,false');
});

test('PowerShell words record where an unquoted comma splits them into a list of targets', () => {
  const cuts = (command) => parse(command, 'powershell').commands[0].cuts;
  assert.deepEqual(cuts('Remove-Item a,b,c'), [[], [1, 3]]);
  assert.deepEqual(cuts("Remove-Item 'a,b' \"c,d\""), [[], [], []]);
  assert.deepEqual(cuts("Remove-Item a,'b,c'"), [[], [1]]);
  assert.deepEqual(cuts('rm -Path x,y'), [[], [], [1]]);
  assert.deepEqual(parse('rm a,b').commands[0].cuts, [[], []], 'bash does not split on commas');
});

test('gitArgs skips the separate value of every global option that takes one', () => {
  for (const opt of [['-c', 'k=v'], ['-C', 'd'], ['--namespace', 'n'], ['--git-dir', 'g'], ['--work-tree', 'w'], ['--config-env', 'core.pager=PATH'], ['--attr-source', 'HEAD']]) {
    assert.equal(gitArgs(['git', ...opt, 'push', 'origin']).sub, 'push', opt[0]);
  }
  assert.deepEqual(gitArgs(['git', '--no-pager', 'push', 'origin']).rest, ['origin']);
});

test('a command the parser cannot read is marked unreadable, and only that command', () => {
  const marks = (c, shell) => parse(c, shell).commands.map((x) => `${x.name}:${x.unreadable}`);
  assert.deepEqual(marks('sudo git push; ls'), ['sudo:true', 'ls:false']);
  assert.deepEqual(marks('xargs git push'), ['xargs:true']);
  assert.deepEqual(marks('env -- git push'), ['env:true']);
  assert.deepEqual(marks('$cmd push'), ['$cmd:true']);
  assert.deepEqual(marks('git push && env A=1 ls'), ['git:false', 'ls:false']);
  assert.deepEqual(marks('ssh host "ls"; echo hi'), ['ssh:true', 'echo:false']);
  for (const w of ['nice', 'setsid', 'stdbuf', 'busybox', 'ionice', 'taskset', 'chroot', 'unbuffer']) assert.deepEqual(marks(`${w} kill 1`), [`${w}:true`], w);
  assert.deepEqual(marks('builtin kill 1'), ['kill:false']);
});

// ---- op and keywords: what ended each command, and which leading keywords were dropped ----
const ops = (command, shell = 'sh') => parse(command, shell).commands.map((c) => c.op);
const kws = (command) => parse(command).commands.map((c) => c.keywords);

test('[parse-ops] a command ended by && records &&', () => assert.deepEqual(ops('a && b'), ['&&', '']));
test('[parse-ops] a command ended by || records ||', () => assert.deepEqual(ops('a || b'), ['||', '']));
test('[parse-ops] a command ended by ; records ;', () => assert.deepEqual(ops('a; b'), [';', '']));
test('[parse-ops] a command ended by | records |', () => assert.deepEqual(ops('a | b'), ['|', '']));
test('[parse-ops] a command ended by & records &', () => assert.deepEqual(ops('a & b'), ['&', '']));
test('[parse-ops] a command ended by a newline records a newline', () => assert.deepEqual(ops('a\nb'), ['\n', '']));
test('[parse-ops] a command ended by ) records )', () => assert.deepEqual(ops('(a); b'), [')', '']));
test('[parse-ops] a command ended by ( records ( (a function definition)', () => assert.deepEqual(ops('f() { a; }').slice(0, 1), ['(']));
test('[parse-ops] the last command of the input records an empty operator', () => assert.deepEqual(ops('a'), ['']));
test('[parse-ops] a trailing separator still ends the command with it', () => assert.deepEqual(ops('a;'), [';']));
test('[parse-ops] a CRLF line break records a newline', () => assert.deepEqual(ops('a\r\nb'), ['\n', '']));
test('[parse-ops] each command of a mixed line keeps its own operator', () => assert.deepEqual(ops('a && b || c ; d | e & f'), ['&&', '||', ';', '|', '&', '']));
test('[parse-ops] commands inside a wrapper keep their operators', () => assert.deepEqual(ops("bash -c 'a && b'"), ['', '&&', '']));
test('[parse-ops] PowerShell commands record the operator too', () => assert.deepEqual(ops('a; b', 'powershell'), [';', '']));
test('[parse-ops] a heredoc command is ended by the newline after its opener', () => assert.deepEqual(ops("cat <<'EOF'\nx\nEOF\nb"), ['\n', '']));
test('[parse-ops] if records the leading keyword if', () => assert.deepEqual(kws('if a; then b; fi')[0], ['if']));
test('[parse-ops] then records the leading keyword then', () => assert.deepEqual(kws('if a; then b; fi')[1], ['then']));
test('[parse-ops] while records the leading keyword while', () => assert.deepEqual(kws('while a; do b; done')[0], ['while']));
test('[parse-ops] do records the leading keyword do', () => assert.deepEqual(kws('while a; do b; done')[1], ['do']));
test('[parse-ops] { records the leading keyword {', () => assert.deepEqual(kws('{ a; }')[0], ['{']));
test('[parse-ops] several leading keywords are all recorded, in order', () => assert.deepEqual(kws('if ! a; then b; fi')[0], ['if', '!']));
test('[parse-ops] a command with no leading keyword has an empty list', () => assert.deepEqual(kws('a b'), [[]]));
test('[parse-ops] keywords leave argv as before', () => assert.deepEqual(parse('if a; then b; fi').commands.map((c) => c.argv), [['a'], ['b']]));
test('[parse-ops] PowerShell never records keywords', () => assert.ok(parse('if a { b }', 'powershell').commands.every((c) => c.keywords.length === 0)));

// ---- wsl --exec: the explicit argv form runs the program with no Linux shell in between, so it is read like a native command ----
test('[parse-wsl] wsl -d <distro> --exec <program> unwraps into the program, which carries the distro', () => {
  const r = parse('MSYS_NO_PATHCONV=1 wsl -d Ubuntu --exec git -C /home/x/repo commit -m "fix: a b"');
  assert.deepEqual(shown(r), ['wsl -d Ubuntu --exec git -C /home/x/repo commit -m <fix: a b>', 'git -C /home/x/repo commit -m <fix: a b>']);
  assert.equal(r.unknown, null);
  const [outer, inner] = r.commands;
  assert.equal(outer.unreadable, false);
  assert.equal(outer.wsl, null);
  assert.deepEqual(outer.env, { MSYS_NO_PATHCONV: '1' });
  assert.deepEqual([inner.name, inner.depth, inner.via, inner.sub, inner.unreadable], ['git', 1, 'wsl', true, false]);
  assert.deepEqual(inner.wsl, { distro: 'Ubuntu' });
});

test('[parse-wsl] -e, --exec and --distribution are read; the distro is null without -d; PowerShell wsl.exe too', () => {
  const inner = (command, shell) => { const r = parse(command, shell); assert.equal(r.unknown, null, command); return r.commands.slice(1).map((c) => `${show(c)} @${c.wsl?.distro ?? 'default'}`); };
  assert.deepEqual(inner('wsl -e ls'), ['ls @default']);
  assert.deepEqual(inner('wsl --exec ls'), ['ls @default']);
  assert.deepEqual(inner('wsl --distribution Ubuntu --exec ls'), ['ls @Ubuntu']);
  assert.deepEqual(inner('wsl.exe -d Ubuntu --exec git status', 'powershell'), ['git status @Ubuntu']);
  assert.deepEqual(inner('wsl -d Ubuntu-22.04 -e ls'), ['ls @Ubuntu-22.04']);
});

test('[parse-wsl] the literal flags of the inner words survive the unwrap', () => {
  assert.deepEqual(parse('wsl --exec git commit -m "$MSG"').commands[1].literal, [true, true, true, false]);
  assert.deepEqual(parse("wsl --exec git commit -m '$MSG'").commands[1].literal, [true, true, true, true]);
});

test('[parse-wsl] a heredoc of the line reaches the inner command, which wsl feeds on its stdin', () => {
  const r = parse("wsl --exec git commit -F - <<'EOF'\nfix: x\nEOF");
  assert.deepEqual(r.commands[1].heredocs, ['fix: x\n']);
  assert.equal(r.unknown, null);
});

test('[parse-wsl] a command under wsl --exec inherits the context through wrappers and substitutions', () => {
  const [, bash, git] = parse("wsl --exec bash -c 'git status'").commands;
  assert.deepEqual([bash.name, bash.wsl, git.name, git.depth, git.via, git.wsl], ['bash', { distro: null }, 'git', 2, 'bash', { distro: null }]);
  const sub = parse("wsl -d Ubuntu --exec bash -c 'echo $(git status)'").commands.at(-1);
  assert.deepEqual([sub.name, sub.via, sub.wsl], ['git', 'subst', { distro: 'Ubuntu' }]);
  const outer = parse('wsl -d Ubuntu --exec echo "$(git status)"').commands.at(-1);
  assert.deepEqual([outer.name, outer.via, outer.wsl], ['git', 'subst', null], 'a substitution of the Windows shell runs on Windows');
});

test('[parse-wsl] a command that runs on Windows has wsl null', () => {
  for (const [command, shell] of [['git commit -m x'], ["bash -c 'git status'"], ['echo $(ls)'], ['powershell -c "git status"'], ['git status', 'powershell']]) {
    const r = parse(command, shell);
    assert.ok(r.commands.length > 0 && r.commands.every((c) => c.wsl === null), command);
  }
});

test('[parse-wsl] every form that goes through a Linux shell, or that this reader does not know, stays unreadable', () => {
  for (const [command, shell] of [
    ['wsl -- bash -c "rm x"'], ['wsl bash -lc "rm x"'], ['wsl rm x'], ['wsl -u root --exec rm x'], ['wsl --cd /x --exec rm x'], ['wsl -d $D --exec rm x'],
    ['wsl -d'], ['wsl --exec'], ['wsl -d Ubuntu -- git status'], ['wsl -d Ubuntu'], ['wsl --EXEC rm x'], ['wsl -d "a b" --exec rm x'],
    ['wsl.exe -- rm x', 'powershell'], ['wsl -d $d --exec rm x', 'powershell'],
  ]) {
    const r = parse(command, shell);
    assert.equal(typeof r.unknown, 'string', command);
    assert.deepEqual(r.commands.map((c) => [c.name, c.unreadable]), [['wsl', true]], command);
  }
});

test('[parse-wsl] a wsl whose words the outer shell may rewrite, or whose program is an option, is not unwrapped', () => {
  for (const [command, shell] of [
    ['wsl -d Ubuntu --exec --% git push origin main', 'powershell'], ['wsl -d Ubuntu --exec git --% push origin main', 'powershell'], ['wsl --% -d Ubuntu --exec git status', 'powershell'],
    ['wsl --exec \'\' git reset --hard', 'powershell'], ['wsl --exec "" git reset --hard'], ['wsl -d Ubuntu --exec git commit -m ""', 'powershell'], ['wsl --exec git "" status'],
    ['wsl --exec -- rm x'], ['wsl --exec -x rm x'], ['wsl --exec -- rm x', 'powershell'],
    ['wsl -d Ubuntu --exec @() git push origin main', 'powershell'], ['wsl --exec @args git reset --hard', 'powershell'], ['wsl --exec (@()) git reset --hard', 'powershell'], ['wsl --exec @nosuch git status', 'powershell'],
    ['wsl --exec $null git status', 'powershell'], ['wsl --exec %X% git status', 'cmd'], ['wsl -d Ubuntu --exec "a b" status'],
    ['GIT_DIR=/b/.git WSLENV=GIT_DIR/u wsl -d Ubuntu --exec git -C /a commit -m x'], ['wslenv=GIT_DIR/u wsl --exec git status'], ['env WSLENV=GIT_DIR/u wsl --exec git status'],
  ]) {
    const r = parse(command, shell);
    assert.equal(typeof r.unknown, 'string', command);
    assert.deepEqual(r.commands.map((c) => [c.name, c.unreadable]), [['wsl', true]], command);
  }
  // PowerShell ends a command at `{`, so `git` is a separate command; the wsl command itself is still not unwrapped.
  const brace = parse('wsl --exec {git} status', 'powershell');
  assert.equal(typeof brace.unknown, 'string');
  assert.deepEqual([brace.commands[0].name, brace.commands[0].unreadable], ['wsl', true]);
  const keep = parse('wsl --exec git --% push', 'sh');
  assert.equal(keep.unknown, null, '`--%` is only a stop-parsing token in PowerShell');
  assert.equal(parse('wsl -d Ubuntu --exec git status', 'powershell').unknown, null);
  for (const [command, shell] of [['wsl -d Ubuntu --exec git -C /home/x commit -m "a b"'], ['wsl.exe --distribution Ubuntu-22.04 -e /usr/bin/git status', 'powershell'], ['wsl --exec kill 1'],
    ['wsl.exe -d Ubuntu --exec git -C /home/x commit -m "a b"', 'powershell'], ['wsl -e C' + ':\\tools\\prog.exe a=b', 'powershell']]) {
    const r = parse(command, shell);
    assert.equal(r.unknown, null, command);
    assert.equal(r.commands.length, 2, command);
  }
});

// PowerShell 5.1 turns an escape such as `0 into a NUL and cuts the native command line there, so wsl would get fewer words and open
// a Linux shell: a wsl whose words up to the program hold a PowerShell escape is not read, even though the word looks plain.
test('[parse-wsl] a wsl with a PowerShell backtick escape in a word up to its program is not unwrapped; one after the program is', () => {
  const B = String.fromCharCode(96);
  for (const command of [`wsl -d Ubuntu${B}0 --exec cat`, `wsl --exec bash${B}0 -c true`, `wsl -d Ubu${B}ntu --exec git status`, `wsl --ex${B}ec git status`, `wsl -d "Ubuntu${B}0" --exec cat`,
    `'git push --force origin main' | wsl -d Ubuntu${B}0 --exec cat`, `wsl -d Ubuntu --exec g${B}it status`]) {
    const r = parse(command, 'powershell');
    assert.equal(typeof r.unknown, 'string', command);
    assert.equal(r.commands.find((c) => c.name === 'wsl').unreadable, true, command);
    assert.ok(!r.commands.some((c) => c.name === 'cat' || c.name === 'git' || c.name === 'bash'), `no inner command: ${command}`);
  }
  for (const command of [`wsl -d Ubuntu --exec git commit -m "a${B}tb"`, `wsl --exec git status a${B}b`]) {
    const r = parse(command, 'powershell');
    assert.equal(r.unknown, null, command);
    assert.deepEqual(r.commands.map((c) => c.name), ['wsl', 'git'], command);
  }
});

test('[parse-wsl] the program under wsl --exec counts one level deeper, and the 5th level is unknown', () => {
  const ok = parse(wrap('wsl --exec rm x', 3));
  assert.equal(ok.unknown, null);
  assert.deepEqual([ok.commands.at(-1).name, ok.commands.at(-1).depth], ['rm', 4]);
  const deep = parse(wrap('wsl --exec rm x', 4));
  assert.match(deep.unknown, /deep/);
  assert.ok(!deep.commands.some((c) => c.name === 'rm'));
  assert.equal(deep.commands.at(-1).name, 'wsl');
});
