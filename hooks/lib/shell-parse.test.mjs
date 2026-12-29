import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse as parseLine, gitArgs } from './shell-parse.mjs';

// every text the tests below parse, for the preservation test at the end of this file
const parsed = new Set();
const parse = (command, shell, groups) => {
  if (typeof command === 'string') parsed.add(command);
  return parseLine(command, shell, groups);
};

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
  // a here-string is the script of a shell that names no script file, and data for everything else
  ['sh', "bash <<< 'rm x'", ['bash', 'rm x']],
  ['sh', 'sh -s <<<"rm x; ls"', ['sh -s', 'rm x', 'ls']],
  ['sh', "bash run.sh <<< 'rm x'", ['bash run.sh']],
  ['sh', "cat <<< 'rm x'", ['cat']],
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
  ['sh', 'cmd //c "del /q x"', ['cmd //c <del /q x>', 'del /q x']], // Git Bash rewrites a single /c as a path
  ['sh', 'cmd.exe //K "dir"', ['cmd.exe //K dir', 'dir']],
  ['sh', 'cmd ///c "del x"', ['cmd ///c <del x>']],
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

// ---- PowerShell groups: ( ), @( ) and $( ) run what they hold, as a command line of its own ----
// parse() lists first the reading that leaves a group as plain text, then what the group reading adds, marked `grouped`.
const all = (command) => parse(command, 'powershell').commands;
const ungrouped = (command, shell = 'powershell') => parse(command, shell, false);
const added = (command) => all(command).filter((c) => c.grouped);
const inner = (command) => added(command).filter((c) => c.depth > 0);
const words = (commands) => commands.map((c) => c.argv.join('|'));
const has = (command, argv) => all(command).some((c) => c.argv.join(' ') === argv);
const addedCommand = (command, name) => added(command).find((c) => c.name === name);
const MOVES = ['cd', 'chdir', 'sl', 'set-location', 'pushd', 'popd', 'push-location', 'pop-location'];

test('[ps-group] the reading without groups is the one that splits a group as plain text', () => {
  const pin = (command, shell = 'powershell') => ungrouped(command, shell).commands.map((c) => [c.argv.join('|'), c.depth, c.via, c.op]);
  assert.deepEqual(pin('Remove-Item (Join-Path $x y) -Recurse'), [['Remove-Item|(Join-Path|$x|y)|-Recurse', 0, '', '']]);
  assert.deepEqual(pin('Write-Output (cd x); git push'), [['Write-Output|(cd|x)', 0, '', ';'], ['git|push', 0, '', '']]);
  assert.deepEqual(pin("& claude @('plugin','install','x@m')"), [['claude|@(plugin,install,x@m)', 0, '', '']]);
  assert.deepEqual(pin("powershell -Command \"bash -c cat @('a','b') | Out-Null\"", 'sh'), [
    ["powershell|-Command|bash -c cat @('a','b') | Out-Null", 0, '', ''], ['bash|-c|cat|@(a,b)', 1, 'powershell', '|'], ['cat', 2, 'bash', ''], ['Out-Null', 1, 'powershell', ''],
  ]);
});

// [command, the commands a group holds]
const groupCommands = [
  ['(claude plugin install x@m)', ['claude plugin install x@m']],
  ['Write-Output (claude plugin install x@m)', ['claude plugin install x@m']],
  ['node x.mjs --item (claude plugin install x@m)', ['claude plugin install x@m']],
  ['Write-Output (Remove-Item <C>/x -Recurse -Force)', ['Remove-Item <C>/x -Recurse -Force']],
  ['@(Remove-Item x)', ['Remove-Item x']],
  ['Write-Output (Get-Item (Remove-Item x))', ['Get-Item (Remove-Item x)', 'Remove-Item x']],
  ['Write-Output (\n  Remove-Item x\n)', ['Remove-Item x']],
  ['Get-Item -Path:(Remove-Item x)', ['Remove-Item x']],
  ['Write-Host(Remove-Item x)', ['Remove-Item x']],
  ['if (Remove-Item x) { a }', ['Remove-Item x']],
  ['@{a=(Remove-Item x); b=2}', ['Remove-Item x']],
  ['Write-Output (1; $p.Kill())', ['$p.Kill()']],
  ['Write-Output ($p.Kill())', ['$p.Kill()']],
];

test('[ps-group] a command inside a PowerShell group is read as a command of its own', () => {
  for (const [command, held] of groupCommands) {
    for (const argv of held) assert.ok(has(fix(command), fix(argv)), `${command}: ${argv}`);
    assert.ok(inner(fix(command)).every((c) => c.sub && c.via === 'subst' && c.shell === 'powershell'), command);
  }
});

test('[ps-group] a group that holds only values, and text that is not a group, adds no command', () => {
  for (const command of [
    "Write-Host ('a' + 'b')", 'Write-Host (1 + 2)', 'Write-Host ($a, $b)', 'Write-Host @(1, 2)', "Write-Host @('a','b')", 'Write-Host ($x -eq 1)',
    "Write-Host '(Remove-Item x)'", 'Write-Host "(Remove-Item x)"', "Write-Host @'\n(Remove-Item x)\n'@", '# (Remove-Item x)', 'Write-Host <# (Remove-Item x) #> a',
    '@{a=1; b=2}', 'Write-Host (@{a=1; b=2})', 'Write-Host ${a(b)}', 'Write-Host a\x60(b', '[int](1)', '$x.Trim()', "$x.Replace('a','b')",
    'if ($x) { a }', 'while ($x -lt 3) { a }', 'foreach ($i in $list) { a }', 'if (-not ($x)) { a }',
  ]) assert.deepEqual(inner(command).map(show), [], command);
});

test('[ps-group] sh and cmd read parentheses as before', () => {
  assert.deepEqual(shown(parse('echo "(rm x)"')), ['echo <(rm x)>']);
  assert.deepEqual(shown(parse('echo (rm x)', 'cmd')), ['echo (rm x)']);
});

test('[ps-group] the outer command is added with a group as one argument, after the split reading of it', () => {
  assert.deepEqual(all('Remove-Item (Join-Path $x y) -Recurse').map((c) => [c.argv.join('|'), Boolean(c.grouped)]), [
    ['Remove-Item|(Join-Path|$x|y)|-Recurse', false], ['Remove-Item|(Join-Path $x y)|-Recurse', true], ['Join-Path|$x|y', true],
  ]);
  assert.equal(added('Write-Host(x y)')[0].argv.join('|'), 'Write-Host|(x y)', '`(` ends a command name');
  assert.equal(added('Remove-Item (Join-Path $x y) -Recurse')[0].literal[1], false);
  for (const command of ['Get-ChildItem x', 'Write-Host ($x)', "git commit -m 'a (b c)'", '$x.Trim()', "$x.Replace('a','b')", '[int]$x', 'if ($x) { a }']) {
    assert.deepEqual(added(command), [], command);
  }
  assert.equal(all('Write-Output ((if ($a) { git push }))').filter((c) => c.argv.join(' ') === 'git push').length, 1, 'not listed twice');
  assert.deepEqual(all("Get-Date > ('a')").map((c) => [c.redirects[0].target, Boolean(c.grouped)]), [['(a)', false], ["('a')", true]]);
});

test('[ps-group] a program gets the items of a literal group as separate arguments', () => {
  assert.deepEqual(words(all("npx @('skills','add','x')")), ['npx|@(skills,add,x)', 'npx|skills|add|x']);
  assert.equal(addedCommand("& claude @('plugin', 'install', 'x@y')", 'claude').argv.join('|'), 'claude|plugin|install|x@y');
  assert.equal(addedCommand('node x.mjs ("a b") 7 (\'it\'\'s\')', 'node').argv.join('|'), "node|x.mjs|a b|7|it's");
  assert.equal(addedCommand("git $('push') origin", 'git').argv.join('|'), 'git|push|origin');
  assert.ok(addedCommand("& ('claude') plugin list", 'claude'));
  assert.deepEqual(addedCommand("git ('push') origin", 'git').literal, [true, true, true]);
});

test('[ps-group] a cmdlet or alias gets the items of a literal group as one comma list', () => {
  const cmd = added("Remove-Item ('a', 'bb', 'c') -Force")[0];
  assert.deepEqual([cmd.argv.join('|'), cmd.cuts[1], cmd.literal[1]], ['Remove-Item|a,bb,c|-Force', [1, 4], true]);
  assert.equal(added("Get-Content ('a.txt')")[0].argv.join('|'), 'Get-Content|a.txt');
  assert.equal(added("rm @('a','b')")[0].argv.join('|'), 'rm|a,b');
  assert.deepEqual(added("Copy-Item -Destination:('d,e') s")[0].argv, ['Copy-Item', '-Destination:d,e', 's']);
  assert.deepEqual(added("Remove-Item -Path:('a','bb') z")[0].cuts[1], [7], 'the cut counts the parameter name');
});

test('[ps-group] each literal form and separator gives its items, and a string with a variable gives none', () => {
  for (const [command, argv] of [
    ['node x (1, 2)', 'node|x|1|2'],
    ["node x ('a'\n'b')", 'node|x|a|b'],
    ["node x ('a';'b')", 'node|x|a|b'],
    ['node x ("a""b")', 'node|x|a"b'],
    ['node x ("$y")', 'node|x|("$y")'],
    ["foo-bar ('a','b')", 'foo-bar|a|b'],
    ["1 | foreach ('a')", 'foreach|a'],
    ["node ab('c')", "node|ab('c')"],
    ['node ab(git push)', 'node|ab(git push)'],
    ["npx @(\n  'skills', # tool\n  'add',\n  'x'\n)", 'npx|skills|add|x'],
    ["npx @(# first\n'skills','add','x' # last\n)", 'npx|skills|add|x'],
    ["npx @('skills', <# c #> 'add', 'x')", 'npx|skills|add|x'],
    ["npx @('skills', \x60\n'add', 'x')", 'npx|skills|add|x'],
    ["npx @('skills',\n\n'add'\n\n,'x')", 'npx|skills|add|x'],
    ["npx @('skills','add','x',1.5, -1, +2, .5)", 'npx|skills|add|x|1.5|-1|+2|.5'],
    ["npx @('skills','add','x', 0x10, 0xFFul, 1kb, 2.5e3)", 'npx|skills|add|x|0x10|0xFFul|1kb|2.5e3'],
    ["npx @('skills','add','a#b','<# c #>')", 'npx|skills|add|a#b|<# c #>'],
    ["& claude @(\n 'plugin'\n 'install' # pinned\n 'x@m'\n)", 'claude|plugin|install|x@m'],
  ]) assert.ok(all(command).some((c) => !c.unreadable && c.argv.join('|') === argv), command);
  assert.notEqual(addedCommand("('claude') plugin", 'claude')?.name, 'claude', 'without `&` a string is a value');
});

test('[ps-group] a list that cannot be read is unreadable, not silently plain', () => {
  for (const command of ["npx @(('skills', 'add'), 'x')", '& claude @("plugin","install","x\x60@m")', "npx -p:('a')", "npx @(,'skills','add')"]) {
    const cmd = added(command).find((c) => c.depth === 0);
    assert.equal(cmd?.unreadable, true, command);
    assert.equal(parse(command, 'powershell').unknown, null, command);
  }
});

test('[ps-group] what the groups add never sets or changes the unknown reason', () => {
  for (const command of [
    '& (Get-Command claude) plugin install x@y', 'Write-Output (Start-Process notepad -PassThru).Id', 'if (wsl -l -q) { a }', 'Write-Host (Invoke-Command -ScriptBlock { hostname })',
    '((((((Remove-Item x))))))', 'Write-Output ((((((0xFF -band $m))))))', 'Write-Output ($p.Kill())', 'git ($sub)', 'Write-Output (Remove-Item x',
  ]) assert.equal(parse(command, 'powershell').unknown, null, command);
  assert.equal(typeof parse('Write-Output @(\n  $x\n)', 'powershell').unknown, 'string', 'the reason the split reading gives stays');
});

test('[ps-group] a command that moves the folder is never added', () => {
  for (const command of [
    'Set-Location (Join-Path $a b); ls', '(cd x)', '(cd x) | Out-Null; ls', 'if (Push-Location x -PassThru) { Pop-Location }; ls', '(Set-Location -Path x -PassThru) | Out-Null',
    "$v = (powershell -NoProfile -Command 'cd x; ls')", 'Write-Output (cmd /c "cd x")',
    ...MOVES.map((name) => `Write-Output (${name} x)`), ...MOVES.map((name) => `Write-Output @(1; ${name} x)`),
  ]) assert.deepEqual(added(command).filter((c) => MOVES.includes(c.name)), [], command);
  assert.deepEqual(all('Write-Output $(cd x)').filter((c) => c.name === 'cd').map((c) => [c.depth, Boolean(c.grouped)]), [[1, false]], 'a $( ) keeps its cd');
});

// [command, the commands the groups hold]
const insideGroups = [
  ['Write-Output ($a = Get-Item x)', ['Get-Item x']],
  ['Write-Output ($a.b += Get-Item x)', ['Get-Item x']],
  ["Write-Output (@{n = Get-Item y; m = 'z'; 'o p' = 1})", ['Get-Item y']],
  ['Write-Output @(return Remove-Item x)', ['Remove-Item x']],
  ['Write-Output @(if ($a) { b } else { c })', ['b', 'c']],
  ['Write-Output (1..3 | foreach { Remove-Item $_ })', ['foreach', 'Remove-Item $_']],
  ['Write-Output $((Remove-Item x).Length)', ['Remove-Item x']],
  ['Write-Output $(Get-Item (Join-Path a b))', ['Get-Item (Join-Path a b)', 'Join-Path a b']],
  ['$s.Add((Remove-Item x))', ['Remove-Item x']],
  ['Write-Output ( <# (a) #> Get-Item x )', ['Get-Item x']],
  ["Write-Output (& '7z' a)", ['7z a']],
  ['Write-Output (7z a)', ['7z a']],
  ['Write-Output ($p.Terminate())', ['$p.Terminate()']],
  ['Write-Output (return $p.Kill())', ['return $p.Kill()']],
  ['Write-Output (Get-Process x | % { $_.Kill() })', ['$_.Kill()']],
  ['Write-Output ([int]$n = git push)', ['git push']],
  ['Write-Output ($h[(git push)] = 1)', ['git push']],
  ['Write-Output (1 |\n foreach { git push })', ['foreach', 'git push']],
  ['Write-Output (1 | foreach { k = git push })', ['foreach', 'k = git push']],
  ['Write-Output (@{ a = 1 }; k = git push)', ['k = git push']],
];

test('[ps-group] only what PowerShell runs as a command counts inside a group', () => {
  for (const [command, held] of insideGroups) for (const argv of held) assert.ok(has(command, argv), `${command}: ${argv}`);
  for (const command of ["Write-Output (@'\nit's (Remove-Item x)\n'@)", '[Parameter(Mandatory = $true, Position = 0)]']) assert.deepEqual(inner(command).map(show), [], command);
  assert.equal(addedCommand('Write-Output (git ${a} x)', 'git').literal[1], false, 'a braced variable is not literal text');
});

test('[ps-group] the end of a group is found past strings, comments, here-strings and ${name}', () => {
  for (const [command, held] of [
    ['Write-Output ("a)"; git push)', ['git push']],
    ["Write-Output ('a)'; git push)", ['git push']],
    ['Write-Output ("a\x60"b)"; git push)', ['git push']],
    ['Write-Output (1 # )\n git push)', ['git push']],
    ['Write-Output (${a)b}; git push)', ['git push']],
    ['Write-Output (@"\n) "\n"@ ; git push)', ['git push']],
    ['Write-Output (@"\n$(git push)\n"@)', ['git push']],
    ['Write-Output "a $("b\x60")"; git push)"', ['b")', 'git push']],
    ['Write-Output (git status --% )\n)', ['git status --% )']],
  ]) for (const argv of held) assert.ok(has(command, argv), `${command}: ${argv}`);
  assert.deepEqual(added('Write-Output (Remove-Item x'), []);
});

test('[ps-group] the command a foreach loops over is a command', () => {
  for (const [command, argv] of [
    ['foreach ($f in git push) { $f }', 'git push'],
    ['foreach ($line in git push origin main 2>&1) { a }', 'git push origin main'],
    ['foreach($p in Stop-Process -Name node -PassThru) { a }', 'Stop-Process -Name node -PassThru'],
    ['foreach ($f in claude plugin install x@m) { a }', 'claude plugin install x@m'],
    ['foreach (${f} in\n Get-ChildItem x) { a }', 'Get-ChildItem x'],
    ['foreach ($f in git push | Select-String e) { a }', 'git push'],
  ]) assert.ok(has(command, argv), command);
  assert.deepEqual(inner('foreach ($f in $list) { a }'), []);
});

test('[ps-group] a literal list that is data, not an argument of a command, keeps its raw text', () => {
  for (const command of [
    "$required = @('git', 'push')", "$cmds = @('git push', 'git status')", "$x += @('kill')", "[string[]]$x = @('git','push')", "$_.Name -notin @('git', 'push')",
    "Get-Process | Where-Object { $_.Name -in @('kill', 'push') }", "return @('git', 'push')", "'git' -in @('push')", "if ($a) { 1 } elseif (@('push')) { 2 }",
    "$x = git @('push')", "& $x @('push')",
  ]) assert.deepEqual(added(command).filter((c) => c.argv.some((w) => w === 'push' || w === 'kill')), [], command);
  assert.ok(addedCommand("& 'git' @('push')", 'git').argv.includes('push'), 'after `&` a literal name is a command');
});

test('[ps-group] quoted text that names a Kill call and a class member add no command', () => {
  for (const command of [
    "if ($code -like '*.Kill()*') { a }", "if ($src.Contains('child.Kill()')) { a }", "Write-Host ('$p.Kill()')", "while ($s -notlike '*.Terminate()*') { a }",
    'if ((Get-Content a.js -Raw) -match "proc.kill(") { a }',
  ]) assert.deepEqual(inner(command).filter((c) => c.argv.some((w) => /\.(?:kill|terminate)\(/i.test(w))), [], command);
  for (const command of [
    "class P {\n  Kill() { $this.Name = '' }\n}", 'class P\n{\n  Kill([int]$code) { a }\n}', 'class P {\n  static Kill() { a }\n  [void] Clear() { b }\n}',
    'class P : Base {\n  [hashtable]$h = @{ kill = 1; clear = 2 }\n  Kill() { a }\n}',
    '$v = class P {\n  Kill() { a }\n}', '$d = @{ k = class P {\n  Kill() { a }\n} }', '[Serializable()] class P { Kill() { a } }',
  ]) assert.deepEqual(added(command).filter((c) => /^(?:kill|clear|static)$/.test(c.name) && c.argv.length < 3), [], command);
  assert.ok(has('class P {\n  Go() { Write-Output (git push) }\n}', 'git push'), 'a method body is still read');
  assert.ok(has("$x = 'class'; if ($a) { Write-Output (git push) }", 'git push'), 'the word alone opens no class body');
});

test('[ps-group] an assignment or a value that only quotes a Kill call is not added', () => {
  const calls = (command) => added(command).filter((c) => /^[$([]/.test(c.argv[0]) && c.argv.some((w) => /\.(?:kill|terminate)\(/i.test(w)));
  for (const command of [
    "$p = @(\n  '.Kill('\n  '.Terminate('\n)", "$v = @(1; 'a.Kill()')", "(\n'a.Kill()'\n)", "$v = @(Get-Content a.txt | Select-String 'a.Kill()')", "$v.Add((\n'a.Kill()'\n))",
    "[string[]]$v = (\n'a.Kill()',\n'x.Terminate()'\n)", "$v = @(1; 'a') -replace 'x.Kill()'", '$v = (1 # .Kill(\n)', "$v = @(\n@'\nit's a.Kill()\n'@\n)",
  ]) assert.deepEqual(calls(command).map(show), [], command);
  for (const command of ["$v = @(1; 'a' + $p.Kill())", '$v = @(1; $p.Terminate())', "(Get-Process 'a').Kill()"]) {
    assert.ok(all(command).some((c) => /^[$([]/.test(c.argv[0]) && c.argv.some((w) => /\.(?:kill|terminate)\(/i.test(w))), command);
  }
  assert.equal(calls("$v = @(1; 'a' + $p.Kill())").length, 1, 'a call in code keeps the statement');
});

test('[ps-group] a hexadecimal number is a value', () => {
  for (const command of ['Write-Output (0xFF -band $mask)', '[byte[]](0xEF,0xBB,0xBF)', 'if (0x1F -eq $x) { 1 }', '$b = @(0x80, 0x51)', 'Write-Output (0xFFul -band $m)', 'Write-Output (0x10kb -band 1)']) {
    assert.deepEqual(inner(command).map(show), [], command);
  }
});

test('[ps-group] a PowerShell script started from bash is read the same way, its additions at the end of the line', () => {
  const r = parse("powershell -Command 'Write-Output (Remove-Item x)'; ls");
  assert.deepEqual(r.commands.map((c) => [c.name, Boolean(c.grouped)]).slice(-3), [['ls', false], ['write-output', true], ['remove-item', true]]);
  assert.equal(r.commands.at(-1).depth, 2);
});

test('[ps-group] a cmd or sh text inside a PowerShell line is read as before, and a keyword keeps its condition as written', () => {
  assert.deepEqual(words(all('cmd /c "(git push)"')), ['cmd|/c|(git push)', '(git|push)']);
  assert.deepEqual(words(all("bash -c '(rm x)'")), ['bash|-c|(rm x)', 'rm|x']);
  assert.deepEqual(words(added('cmd /c (git push)')), ['cmd|/c|(git push)', 'git|push']);
  for (const command of ["if ('a') { b }", "while ('a', 'b') { c }", "return ('a')"]) assert.ok(all(command).every((c) => !c.argv.includes('a')), command);
});

test('[ps-group] long texts are read in linear time', () => {
  const n = 200_000;
  const fill = (unit) => unit.repeat(Math.ceil(n / unit.length));
  for (const [label, text] of Object.entries({
    spaces: `npx (1${fill(' ')}$x)`, sum: `Write-Output (1${fill(' ')}+ $x)`, tabs: `Write-Output (1${fill('\t')}$x)`, list: `npx @('a'${fill(' ')}x)`, lines: `npx @('a'${fill('\n')}x)`,
    equals: `Write-Output (a ${fill('=')})`, pairs: `Write-Output (${fill('a=')})`, spaced: `Write-Output (a ${fill('= ')})`,
    nested: fill('('), closed: `${'('.repeat(n / 2)}${')'.repeat(n / 2)}`, adjacent: `x ${fill('()')}`, digits: `1${fill('1').slice(n / 2)}${fill('(x)').slice(n / 2)}`,
    quotes: `x (${fill("'' ")})`, doubled: `x ("${fill('""')}$")`, escaped: `x ("${fill('\x60"')}$")`, open: `x (${fill('"\x60')})`,
    here: `x (@"\n${fill('" ) ')}\n"@)`, comments: `x (${fill('<# ')})`, hashes: `x (${fill('#\n')})`, blocks: `x (${fill('<##>')})`,
    items: `npx @(${fill("'a',")}'a')`, trailing: `npx @(${fill("'a',")})`, literal: `npx @('${fill('a')}')`,
  })) {
    const t = performance.now();
    parse(text, 'powershell');
    const ms = performance.now() - t;
    assert.ok(ms < 2000, `${label}: ${Math.round(ms)} ms`);
  }
});

test('[ps-group] an assignment or a value statement is not added; the commands of its groups are', () => {
  const statements = (command) => added(command).filter((c) => /^[$([@]/.test(c.argv[0]));
  for (const command of [
    "$notes = @(\n  'Keep git history linear.'\n  'Never push from a worker.'\n)\n$notes -join \"\x60n\"", '$r = (& git stash push -m wip)\n$r',
    '$n = ( git log --oneline | Select-String push ).Count', "@(\n  'Keep git history linear.'\n  'Never push.'\n) | Set-Content notes.md",
    "[string[]]$steps = @(\n  'run git fetch'\n  'review, then push by hand'\n)", "$lines.AddRange(@(\n  'update git docs'\n  'review push rules'\n))",
    "$env:NOTE = (\n  'update git docs ' +\n  'then push by hand')", '$null = @(cd src; git status)',
  ]) assert.deepEqual(statements(command).map(show), [], command);
  for (const command of ['(& $tool git push)', '(& $tool git push) | Out-Null', '$r = (& $tool git push)', 'if (& $tool git push) { 1 }', 'Write-Output (& $tool git push)']) {
    assert.ok(addedCommand(command, '$tool'), command);
  }
  assert.ok(has('$r = (git fetch; git push)', 'git push'), 'the commands inside the group are added');
});

test('[ps-group] a class body opens only for a declaration', () => {
  const push = "if ($x) { & git @('push', 'origin') }";
  for (const command of [
    "'class'; " + push, "$h = @{\n  class = 'btn'\n}\n" + push, "$h = @{ id = 'a'; class = 'btn' }; " + push, "$h = @{\n  class ='btn'\n}\n" + push,
    "switch ($t) { class { & git @('push', 'origin') } }", 'class P; ' + push, 'class P | Out-Null\n' + push, 'class P\nGet-Date\n' + push, 'x { class P } ' + push,
    "Write-Output x = 'class' P\n" + push,
  ]) assert.ok(has(command, 'git push origin'), command);
  for (const command of ['class P\n\n{\n  Kill() { a }\n}', 'class P # why\n{\n  Kill() { a }\n}', '$v = class P\n<# why #>\n{\n  Kill() { a }\n}']) {
    assert.deepEqual(added(command).filter((c) => c.name === 'kill'), [], command);
  }
});

test('[ps-group] the foreach header is read with any braced name, comments and line breaks', () => {
  for (const command of [
    'foreach (\x24{file name} in git push) { }', 'foreach ($f <# c #> in git push) { $f }', 'foreach ( # loop\n  $f in git push) { $f }',
    'foreach (\n  <# a #>\n  <# b #> $f\n  # c\n  in git push) { $f }', 'foreach ($f \x60\n  in git push) { $f }', 'foreach (\x60\n$f\x60\nin git push) { $f }',
  ]) assert.ok(has(command, 'git push'), command);
  assert.ok(!has('Write-Output ($bin x)', 'x'), 'a name that ends in in is no header');
});

test('[ps-group] an escaped dollar makes a literal list unreadable, not a variable', () => {
  for (const command of ["& claude @('plugin','install',\"x\x60$m\")", 'npx @("skills","add","\x60$x")']) {
    assert.equal(added(command).find((c) => c.depth === 0)?.unreadable, true, command);
  }
  assert.notEqual(added('npx @("skills","add","\x60$x$y")').find((c) => c.depth === 0)?.unreadable, true, 'an unescaped $ is still a variable');
});

test('[ps-group] a block comment is skipped at every level by the group reading', () => {
  const methods = (command) => added(command).filter((c) => c.name === 'kill');
  for (const head of ['<# documentation #>\nclass P {', '<# documentation #> class P {', '<#\n.SYNOPSIS\nx\n#>\nclass P {', '<#\n.SYNOPSIS\nx\n#> class P {']) {
    for (const member of ['Kill() { }', '[void] Kill() { }']) assert.deepEqual(methods(head + '\n    ' + member + '\n}'), [], head + member);
  }
  for (const command of ['<# c #> git push', 'git <# c #> push', '<# class notes #>\n{ Write-Output (git push) }']) assert.ok(has(command, 'git push'), command);
  assert.ok(has("@'\nit's <#\nisn't\n'@\nWrite-Output (git push)", 'git push'), 'a comment mark inside a here-string opens no comment');
});

test('[ps-group] a class body stays a class body over a long header, inner braces and attributes', () => {
  const methods = (command) => added(command).filter((c) => c.name === 'kill');
  for (const head of [
    'class R : A,\n  B\n{', 'class R :\n  A {', 'class R\n  : A {', 'class R : A\n  , B {', 'class R : D[\n  string, int\n  ] {',
    "[Obsolete('a', $false)] class R {", "[Obsolete('a')]class R {", 'class R { H() { @{ a = 1 } }', 'class R { H() { \x24{env:TEMP} }',
  ]) assert.deepEqual(methods(head + '\n  Kill() { a }\n}'), [], head);
  for (const command of [
    'class R : A\nWrite-Output x\n{ Write-Output (git push) }', '[Console]::Write($a[0]) class R\n{ Write-Output (git push) }',
    'class R { H() { @{ a = 1 } } }\nWrite-Output (git push)', 'class R { H() { return @{ a = (git push) } } }',
  ]) assert.ok(has(command, 'git push'), command);
});

// The literals of a test file as JavaScript reads them. A template variable stands for the literal the file declares it with,
// and for its own name when the file builds it at run time.
function literals(file) {
  const source = readFileSync(new URL(file, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const stand = (name) => new Proxy(function () {}, { get: (_, key) => (key === Symbol.toPrimitive ? () => name : stand(name)), apply: () => stand(name) });
  const values = Object.create(null);
  const scope = new Proxy(values, { has: (_, name) => name in values || !(name in globalThis), get: (_, name) => (typeof name === 'symbol' ? undefined : values[name] ?? stand(name)) });
  const token = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|(?:\bconst (\w+) = (\([^()\n]*\) => )?)?('(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|\x60(?:[^\x60\\]|\\[\s\S])*\x60)/g;
  const texts = [];
  for (const [, name, head = '', literal] of source.matchAll(token)) {
    if (literal === undefined) continue; // a comment
    const value = new Function('scope', 'with (scope) return (' + head + literal + ');')(scope);
    if (name) values[name] = value;
    if (typeof value === 'string') texts.push(value);
  }
  return texts;
}

// `function name { x; ... }`: `x` shares the words of the definition's header, so it is listed again on its own, after every other command.
test('[function] the body of a `function` definition is read; the header stays as it was and the hidden command comes last', () => {
  for (const [line, want] of [
    ['function g { git push origin main; }; g', ['function g { git push origin main', 'g', 'git push origin main']],
    ['function g { git "$@"; }; g push origin main', ['function g { git $@', 'g push origin main', 'git $@']],
    ['function g { git commit -m x; }; g', ['function g { git commit -m x', 'g', 'git commit -m x']],
    ['function g() { git push origin main; }; g', ['function g', 'git push origin main', 'g']],
    ['function g {\n  git push origin main\n}\ng', ['function g {', 'git push origin main', 'g']],
    ['function g ( git push origin main ); g', ['function g', 'git push origin main', 'g']],
    ['function g if true; then git push origin main; fi; g', ['function g if true', 'git push origin main', 'g', 'true']],
    ['function g if git push origin main; then :; fi', ['function g if git push origin main', ':', 'git push origin main']],
    ['bash -c "function g { git push origin main; }; g"', ['bash -c <function g { git push origin main; }; g>', 'function g { git push origin main', 'g', 'git push origin main']],
    ['function a { function b { git push; }; b; }; a', ['function a { function b { git push', 'b', 'a', 'function b { git push', 'git push']],
    ['function g { rm -rf a; }; rm -rf b', ['function g { rm -rf a', 'rm -rf b', 'rm -rf a']],
    ['func\\\ntion g { git push; }', ['function g { git push', 'git push']],
    ['! function g { git push; }', ['function g { git push', 'git push']],
    ['time function g { git push; }', ['function g { git push', 'git push']],
    ['{ function g { git push; }; }', ['function g { git push', 'git push']],
    ['if :; then function g { git push; }; fi', [':', 'function g { git push', 'git push']],
    ['case x in x) function g { git push; };; esac', ['case x in x', 'function g { git push', 'git push']],
    ['kinds=(a b); function g { git push; }', ['a b', 'function g { git push', 'git push']],
  ]) {
    const r = parse(line);
    assert.deepEqual(shown(r), want, line);
    assert.equal(r.unknown, null, line);
  }
  const inner = parse('bash -c "function g { git push origin main; }; g"').commands.at(-1);
  assert.deepEqual([inner.depth, inner.via, inner.sub, inner.keywords], [0, 'bash', true, ['{']]);
  assert.ok(shown(parse('function g { bash <<EOF\ngit push\nEOF\n}')).includes('git push'), 'a heredoc of the hidden command is read');
});

test('[function] every command of a `name() { ... }` body is also a command of the `function name { ... }` form, field by field', () => {
  for (const body of [
    'git push origin main', 'X=1 git commit -m x && ls', 'git push > out | cat', 'rm a; rm b', 'cat < in', 'echo $(git push)',
    'bash -c "git push"', 'cd /x && git commit -m x', 'wsl --exec git push', 'sudo git push', 'time git push', 'git "$x"',
  ]) {
    const named = parse(`g() { ${body}; }`);
    const keyword = parse(`function g { ${body}; }`);
    const listed = new Set(keyword.commands.map((c) => JSON.stringify(c)));
    assert.ok(named.commands.length > 1, body);
    for (const c of named.commands.slice(1)) assert.ok(listed.has(JSON.stringify(c)), `${body}: ${show(c)}`);
    assert.equal(keyword.unknown, named.unknown, body);
  }
});

test('[function] a `function` that is quoted, escaped, an argument, a pattern or plain text defines nothing', () => {
  for (const line of [
    "'function' g { git push; }", '"function" g { git push; }', '\\function g { git push; }', 'function"" g { git push; }',
    'echo function g { git push; }', 'grep -e function f', "echo 'function g { git push; }'", 'cat <<EOF\nfunction g { git push; }\nEOF',
    '# function g { git push; }', 'ls function',
  ]) {
    const r = parse(line);
    assert.ok(!shown(r).includes('git push'), line);
    assert.equal(r.unknown, null, line);
  }
});

// Bash defines nothing in any of these lines, so nothing is hidden: they read as if `function` were any other word.
test('[function] a `function` that is not the first word of a whole definition header adds nothing and leaves the line readable', () => {
  for (const [line, want] of [
    ['case "$1" in\n  function) git push ;;\nesac', ['case $1 in', 'function', 'git push']],
    ['case "$1" in\n  class|function) git push ;;\nesac', ['case $1 in', 'class', 'function', 'git push']],
    ['case "$1" in\n  (function) git push ;;\nesac', ['case $1 in', 'function', 'git push']],
    ['kinds=(function class)\ngit push', ['function class', 'git push']],
    ['words=(function git push)', ['function git push']],
    ['words=(function g { x )', ['function g { x']],
    ['words=(\n  function g if\n)', ['function g if']],
    ['words+=(function g case x)', ['words+=', 'function g case x']],
    ['function', ['function']],
    ['function; git push', ['function', 'git push']],
    ['function g', ['function g']],
    ['function g git push', ['function g git push']],
    ['function g ()', ['function g']],
    ['function g # { \ngit push', ['function g', 'git push']],
    ['function $x { git push; }', ['function $x { git push']],
    ['function "g" { git push; }', ['function g { git push']],
    ['function g {git push; }', ['function g {git push']],
    ['bash -c "function g git push"', ['bash -c <function g git push>', 'function g git push']],
    ['X=1 function g { git push; }', ['function g { git push']],
    ['env function g { git push; }', ['function g { git push']],
    ['command function g { git push; }', ['function g { git push']],
    ['builtin function g { git push; }', ['function g { git push']],
    ['nohup function g { git push; }', ['function g { git push']],
    ['exec function g { git push; }', ['function g { git push']],
    ['>out function g { git push; }', ['function g { git push']],
    ["'!' function g { git push; }", ['function g { git push']],
  ]) {
    const r = parse(line);
    assert.deepEqual(shown(r), want, line);
    assert.equal(r.unknown, null, line);
    assert.ok(!r.commands.some((c) => c.name === 'function' && c.unreadable), line);
  }
});

test('[function] every header form with a body on its line is a definition, and nesting has a limit', () => {
  for (const line of [
    'function g\n{\n  git push\n}', 'function g()\n# c\n{ :; }', 'function g # note\n{ :; }', 'function g (\n:\n)', 'function g ( ) { :; }',
    'function g for x in a; do :; done', 'function g ((1))', 'function g [[ -n x ]]', 'function a-b.c::d { :; }', 'function g case x in x) :;; esac',
  ]) assert.equal(parse(line).unknown, null, line);
  // definitions nested past the parser's depth limit: the line is unknown, not read without end
  const nested = parse('function g { '.repeat(5000) + 'git push; }');
  assert.ok(nested.unknown);
  assert.ok(nested.commands.length < 10 && nested.commands.at(-1).unreadable);
});

// The group reading has to reach the hidden command too. Not recorded for the last test of this file, for the reason given below.
test('[function] a PowerShell group in the body of a `function` is read from sh', () => {
  assert.ok(shown(parseLine('function g { powershell -c "Write-Output (git push)"; }; g')).includes('git push'));
});

test('[function] a definition nested inside `bash -c` keeps one depth', () => {
  const inner = parse('bash -c "function a { function b { git push; }; b; }"').commands.at(-1);
  assert.deepEqual([show(inner), inner.depth], ['git push', 0]);
});

// Not recorded for the last test of this file: it takes the reading without groups as the start of the list, and here what the
// groups add comes before the hidden command, which is last of all.
test('[function] in PowerShell what the groups add comes before the hidden command of a `bash -c` text', () => {
  const list = shown(parseLine('bash -c "function g { rm a; }"; Write-Output (rm b)', 'powershell'));
  assert.ok(list.includes('rm b'), list.join(' | '));
  assert.equal(list.at(-1), 'rm a');
});

// Bash takes `{` or a reserved word as the start of a body before any metacharacter, and takes a line continuation out first.
test('[function] every way bash starts a body is read', () => {
  for (const line of [
    'function g {</dev/null git push origin main; }; g',
    'function g {>/dev/null git push origin main; }; g',
    'function g {>>/dev/null git push origin main; }; g',
    'function g {&>/dev/null git push origin main; }; g',
    'function g {<<<x git push origin main; }; g',
    'function g {\\\n git push origin main; }; g',
    'function g {\\\n\\\n</dev/null git push origin main; }; g',
    'function g\\\nk {</dev/null git push origin main; }; gk',
    'function g i\\\nf git push origin main; then :; fi; g',
    'function g if\\\n git push origin main; then :; fi; g',
    'function g whi\\\nle git push origin main; do break; done; g',
  ]) {
    const r = parse(line);
    assert.ok(shown(r).includes('git push origin main'), line);
    assert.equal(r.unknown, null, line);
  }
  assert.ok(shown(parse('function g [\\\n[ -n x ]]')).includes('[[ -n x ]]'));
  // a loop whose `do` has no separator before its first command: that command cannot be read, so the line says so
  for (const line of [
    'function g for i do git push origin main; done; g x', 'function g select i do git push origin main; done',
    'function g () for i do git push origin main; done; g x', 'function g\nfor i do git push origin main; done; g x',
    'function g () select i do git push origin main; done; g x', 'function g() # c\nfor i \\\ndo git push origin main; done',
  ]) {
    const r = parse(line);
    assert.ok(r.unknown, line);
    // the mark is on the command that holds the unread words, so a guard that looks at them sees it
    assert.ok(r.commands.some((c) => c.unreadable && c.argv.includes('origin')), line);
  }
  // with a separator the command is read
  const read = parse('function g () for i\ndo git push origin main; done; g x');
  assert.ok(shown(read).includes('git push origin main'));
  assert.equal(read.unknown, null);
  assert.equal(parse('function g for i do\n:\ndone').unknown, null);
});

// Bash reads a `#` inside `${ }`, an extglob pattern or a regex as text, while the parser skips the rest of that line, closer and all.
// What it waits for must not stay open: each of these lines defines the function and runs the push in bash.
test('[function] a definition stays one after a `${ }`, `[[ ]]` or pattern whose closer is not seen', () => {
  const c = 'function g {</dev/null git push origin main; }; g';
  for (const line of [
    `echo \${x:- #}\n${c}`, `echo \${x:-;#}; :\n${c}`, `echo \${x#(#)}\n${c}`,
    `[[ x =~ ^(#|$) ]] || :\n${c}`, `[[ x == @(a|#*) ]] || :\n${c}`, `case x in @(#*)) :;; esac\n${c}`, `case x in @(a|#*)) :;; esac\n${c}`, `echo !(#*)\n${c}`,
    // inside the parentheses of a condition a `#` after a blank is text too
    `[[ x =~ ( #|$) ]] || :\n${c}`, `[[ x == @(a| #*) ]] || :\n${c}`,
    // `[[` as the pattern of a `case` opens no condition
    `case x in\n [[) :;; esac; ${c}`, `case x in a|[[) :;; esac; ${c}`, `(case x in\n[[) :;; esac); ${c}`,
  ]) assert.ok(shown(parse(line)).includes('git push origin main'), line);
  // in an array a `#` after a blank or after its `(` is a comment to bash too: the array stays open over it
  const f = 'function g { git push origin main';
  for (const line of [`a=( # (x)\n${f} )`, `a=(# (x)\n${f} )`]) assert.ok(!shown(parse(line)).includes('git push origin main'), line);
});

// Bash defines nothing in these: `function` is an element of an array, a word after it, or text of a pattern, a condition or an expansion.
test('[function] a `function` inside an array, a glued parenthesis, `[[ ]]` or `${ }`, or right after an array, is a word like the rest', () => {
  const f = 'function g { git push origin main';
  for (const line of [
    `a=( @(x|y) ${f} )`, `a=( *.!(js) ${f} )`, `a=(x\n+(y)\n${f}\n)`, 'kws=( ?(x) function name if for while )', `a=( !(js) *(y) ${f} )`,
    `kinds=(a b) ${f}`, `a=(1 2) ${f}`, `kws+=( x) ${f}`, `a=() ${f}`,
    `[[ $l =~ (${f}) ]]`, `[[ $l == @(${f}) ]]`, `[[ x == @( ${f} ) ]]`, `[[ x == @(y|${f} ) ]]`, `[[ -n x && ( ${f} ) ]]`,
    `echo \${l#(${f})}`, `echo \${l/(${f} )/x}`, `echo \${x:-; ${f} }`, `echo \${x#a | ${f} }`, `echo \${x:-\n${f} }`,
    `ls @(${f} )`, `ls a!(b|${f} )`, `ls *(${f} )`, `ls !(${f} )`,
  ]) {
    const r = parse(line);
    assert.deepEqual(shown(r), shown(parse(line.replace('function', 'funktion'))).map((c) => c.replace('funktion', 'function')), line);
    assert.equal(r.unknown, null, line);
  }
});

// Each of these runs the push in bash, so none of what the test above sets aside may reach them.
test('[function] a real group, or a definition after an array, a condition or an expansion, stays a definition', () => {
  const c = 'function g { git push origin main; }; g';
  for (const line of [
    `( ${c} )`, `echo [[; ${c}`, `[[ -n x ]] && ${c}`, `if [[ -n x ]]; then ${c}; fi`, `[[ -n x ]]\n${c}`, `[[ x == @(a) ]] || :; ${c}`,
    `echo \${x}; ${c}`, `echo "\${x}" \${y:-z}; ${c}`, `echo \\\${; ${c}`, `echo $\${x}; ${c}`, `echo $\${; ${c}`, `a=(x y); ${c}`, `a=(x y)\n${c}`, `a=(); ${c}`,
    `for((i=0;i<1;i++)) do ${c}; done`, `case x in(x) ${c};; esac`, `case x in @(x)) ${c};; esac`, `case x in x@(a)) :;; *) ${c};; esac`,
    `f() { ${c}; }; f`, `f(){ ${c}; }; f`, `if(${c}) then :; fi`, `while(${c}; false) do :; done`, `{(${c}); }`, `time(${c})`,
    `!(${c})`, `! (${c})`, `ls @(x); ${c}`, 'function a(function b { git push origin main; }; b); a',
  ]) assert.ok(shown(parse(line)).includes('git push origin main'), line);
});

// Last in the file: it checks what the tests above parsed, and every literal of install-gate's tests, whose lines run in a guard process.
test('[ps-group] the reading without groups comes first and untouched; what the groups add follows, marked', () => {
  const gate = literals('../install-gate/install-gate.test.mjs');
  assert.ok(gate.includes('Copy-Item (Join-Path $a b) ' + 'PROFILE/skills/r -Recurse'), 'a template is read');
  assert.ok(parsed.has('Write-Output (' + 'sl x)'), 'a built line is recorded');
  const texts = [...new Set([...parsed, ...gate])].filter((text) => text.length < 100_000); // the timing shapes are left out
  assert.ok(texts.length > 500, texts.length + ' strings');
  let groups = 0;
  for (const text of texts) {
    for (const shell of ['powershell', 'sh', 'cmd']) {
      const before = parseLine(text, shell, false);
      const r = parseLine(text, shell);
      const head = before.commands.length;
      assert.deepEqual(r.commands.slice(0, head), before.commands, text);
      assert.equal(r.unknown, before.unknown, text);
      assert.ok(r.commands.slice(head).every((c) => c.grouped && !MOVES.includes(c.name)), text);
      assert.ok(before.commands.every((c) => !('grouped' in c)), text);
      groups += r.commands.length - head;
    }
  }
  assert.ok(groups > 50, groups + ' added commands');
});
