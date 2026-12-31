// The two machine safety rules only read the text of a call. No text given to them is run: no named pipe is made and no
// busy loop is started.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { machineRules } from './machine-safety.mjs';

const check = (name, command, tool = 'Bash') => machineRules.find((r) => r.name === name)?.check({ input: { tool_name: tool, tool_input: { command } } });
const all = (name, expected, commands, tool) => {
  for (const command of commands) assert.equal(check(name, command, tool)?.verdict === 'deny', expected, command.slice(0, 600));
};
const lines = (...l) => l.join('\n');

const records = (commands, tool) => all('wsl-pipe', true, commands, tool);
const ignores = (commands, tool) => all('wsl-pipe', false, commands, tool);
const recordsLoop = (commands, tool) => all('busy-children', true, commands, tool);
const ignoresLoop = (commands, tool) => all('busy-children', false, commands, tool);

const EMPTY_LOOP = 'const e=Date.now()+50000;while(Date.now()<e);';
// a load script: it hands the code to `n` child processes with -e
const load = (code = EMPTY_LOOP, after = '') => lines(
  "import { spawn, spawnSync } from 'node:child_process'; import os from 'node:os';",
  `const kids = [...Array(8)].map(() => spawn(process.execPath, ['-e', '${code}'], { stdio: 'ignore' }));`,
  after,
);
const written = (body, run = 'node load.mjs', file = 'load.mjs') => lines(`cat > ${file} <<'EOF'`, body, 'EOF', run);
// a PowerShell here-string that holds the text, followed by where it goes
const here = (text, then) => lines("@'", text, `'@ ${then}`);

test('both rules only record, read shell calls alone and leave no finding on a text they cannot read', () => {
  assert.deepEqual(machineRules.map((r) => [r.name, r.recordsFirst]), [['wsl-pipe', true], ['busy-children', true]]);
  const pipe = 'wsl -d Ubuntu --exec mkfifo /tmp/p';
  records([pipe]);
  records([pipe], 'PowerShell');
  recordsLoop([written(load())]);
  ignores([pipe], 'Write');
  ignoresLoop([written(load())], 'Write');
  for (const input of [{ tool_name: 'Bash' }, { tool_name: 'Bash', tool_input: {} }, { tool_name: 'Bash', tool_input: { command: 42 } }, {}]) {
    for (const rule of machineRules) assert.equal(rule.check({ input }), undefined);
  }
  for (const rule of machineRules) assert.equal(rule.check({}), undefined, 'a check never throws');
  const broken = ['wsl mkfifo "', `wsl ${'$('.repeat(50)} mkfifo p`, "spawn(x, ['-e', 'while(", `node -e "spawn(a,['-e','while(true`];
  for (const command of broken) for (const rule of machineRules) assert.doesNotThrow(() => rule.check({ input: { tool_name: 'Bash', tool_input: { command } } }));
});

test('wsl-pipe records mkfifo and mknod run inside Ubuntu', () => {
  records([
    'wsl -d Ubuntu --exec mkfifo /tmp/p',
    'MSYS_NO_PATHCONV=1 wsl -d Ubuntu --exec mkfifo -m 600 /tmp/p',
    'wsl.exe -d Ubuntu -e mknod /tmp/p p',
    'mkdir -p x && wsl -d Ubuntu --exec mknod -m 600 /tmp/p p; echo done',
    // the path may be named p, and after -- a word that starts with - is a path
    'wsl -d Ubuntu --exec mknod p p',
    'wsl -d Ubuntu --exec mknod -m 600 p p',
    'wsl -d Ubuntu --exec mkfifo -- -p',
    'wsl -d Ubuntu --exec mknod -- -p p',
    // xargs takes the paths from the pipe
    'echo /tmp/p | wsl -d Ubuntu --exec xargs mkfifo',
    'echo p | wsl xargs -n 1 mkfifo',
    "wsl -d Ubuntu --exec bash -c 'echo p | xargs mkfifo'",
    // the braces of a placeholder open and close no group
    'seq 3 | wsl -d Ubuntu --exec xargs -I{} mkfifo /tmp/{}',
    'seq 3 | wsl -d Ubuntu --exec xargs -I {} mkfifo /tmp/{}',
  ]);
  records([
    'wsl -d Ubuntu --exec mkfifo /tmp/p',
    '$x = wsl -d Ubuntu --exec mkfifo /tmp/p',
    '$null = wsl mkfifo /tmp/p',
    "$out=wsl -d Ubuntu --exec bash -c 'mkfifo /tmp/p'",
    'cd x; $r = wsl -d Ubuntu --exec mkfifo /tmp/p',
  ], 'PowerShell');
});

test('wsl-pipe records the words inside the script a shell gets with -c', () => {
  records([
    "export MSYS_NO_PATHCONV=1; wsl -d Ubuntu --exec sh -c 'd=$(mktemp -d /tmp/x.XXXXXX); mkdir -p $d/f/x; mkfifo $d/f/x/gitdir; echo $d'",
    'd=/tmp/x.1\nwsl -d Ubuntu --exec sh -c "for i in 1 2 3; do mkdir -p $d/h\\$i/x; mkfifo $d/h\\$i/x/gitdir; done"',
    "bash -c 'mkfifo /tmp/p'; wsl -l",
    // a group of flags that ends in o takes the next word as its value
    "wsl -d Ubuntu --exec bash -euo pipefail -c 'mkfifo /tmp/p'",
  ]);
  // the code is the first word after all the options, and some of them take a word of their own
  records([
    "wsl -d Ubuntu --exec bash -O extglob -c 'mkfifo /tmp/p'",
    "wsl -d Ubuntu --exec bash +O extglob -c 'mkfifo /tmp/p'",
    "wsl bash -O extglob -c 'mkfifo /tmp/p'",
    "wsl -- bash -O extglob -c 'mkfifo /tmp/p'",
    "wsl -d Ubuntu --exec bash -ceuo pipefail 'mkfifo /tmp/p'",
    "wsl bash -ceuo pipefail 'mkfifo /tmp/p'",
    "wsl -d Ubuntu --exec bash -oc pipefail 'mkfifo /tmp/p'",
    "wsl -d Ubuntu --exec bash -c -e 'mkfifo /tmp/p'",
    "wsl -d Ubuntu --exec bash --rcfile f -c 'mkfifo /tmp/p'",
  ]);
  ignores([
    "wsl -d Ubuntu --exec bash -euo pipefail -c 'grep mkfifo f'",
    "wsl -d Ubuntu --exec bash -ceuo pipefail 'grep mkfifo f'",
    "wsl -d Ubuntu --exec bash -O extglob -c 'grep mkfifo f'",
    "wsl -d Ubuntu --exec bash -n -O extglob -c 'mkfifo /tmp/p'",
  ]);
});

test('wsl-pipe records a heredoc fed to a shell', () => {
  records([
    lines('export MSYS_NO_PATHCONV=1', 'D=/tmp/x.1', 'wsl -d Ubuntu --exec bash -s <<E', 'cd $D', 'mkfifo evil/fifo/.git', 'E'),
    lines("wsl -d Ubuntu --exec sh <<'EOF'", 'mkfifo /tmp/p', 'EOF'),
    lines("cat <<'EOF' | wsl -d Ubuntu --exec bash -s", 'mkfifo /tmp/p', 'EOF'),
    lines("cat <<'EOF' | wsl bash", 'mkfifo /tmp/p', 'EOF'),
    lines("wsl -- bash -s <<'EOF'", 'mkfifo /tmp/p', 'EOF'),
    lines("wsl -d Ubuntu --exec bash -euo pipefail <<'EOF'", 'mkfifo /tmp/p', 'EOF'),
    // the same text as a here-string, or printed into the shell
    "wsl -d Ubuntu --exec bash <<< 'mkfifo /tmp/p'",
    "echo 'mkfifo /tmp/p' | wsl -d Ubuntu --exec bash",
    "printf 'set -e\\nmkfifo /tmp/p\\n' | wsl -d Ubuntu --exec sh -s",
  ]);
  records([
    here('mkfifo /tmp/p', '| wsl -d Ubuntu --exec bash -s'),
    lines('@"', 'mkfifo /tmp/p', '"@ | wsl bash'),
  ], 'PowerShell');
  ignores([
    "wsl -d Ubuntu --exec cat <<< 'mkfifo /tmp/p'",
    "echo 'mkfifo /tmp/p' | wsl -d Ubuntu --exec grep mkfifo",
    "printf 'mkfifo /tmp/p\\n' | wsl -d Ubuntu --exec bash -n",
    "{ echo 'mkfifo /tmp/p'; } | wsl -d Ubuntu --exec grep mkfifo",
    "echo 'mkfifo /tmp/p'; { echo ls; } | wsl -d Ubuntu --exec bash",
    "{ echo 'mkfifo /tmp/p' > notes.md; echo ls; } | wsl -d Ubuntu --exec bash",
  ]);
});

test('wsl-pipe records a script that the call writes and runs', () => {
  const script = lines('set -e', 'mkfifo /tmp/p');
  records([
    written(script, 'wsl -d Ubuntu --exec bash /mnt/c/x/mk.sh', 'mk.sh'),
    written(script, 'wsl -d Ubuntu --exec bash -s < "$S/mk.sh"', '"$S/mk.sh"'),
    written(script, 'chmod +x mk.sh && ./mk.sh  # inside wsl', 'mk.sh'),
    lines("wsl -d Ubuntu --exec cat > mk.sh <<'EOF'", script, 'EOF', 'wsl -d Ubuntu --exec sh mk.sh'),
    lines("wsl -d Ubuntu --exec tee /tmp/mk.sh <<'EOF'", script, 'EOF', 'wsl -d Ubuntu --exec sh /tmp/mk.sh'),
    // written through a pipe or through the script of a shell
    lines("cat <<'EOF' | wsl -d Ubuntu --exec tee /tmp/mk.sh", script, 'EOF', 'wsl -d Ubuntu --exec sh /tmp/mk.sh'),
    lines("wsl -d Ubuntu --exec sh -c 'cat > /tmp/mk.sh' <<'EOF'", script, 'EOF', 'wsl -d Ubuntu --exec sh /tmp/mk.sh'),
    // run in other ways
    written(script, 'cat mk.sh | wsl -d Ubuntu --exec bash', 'mk.sh'),
    written(script, "wsl -- bash -lc 'bash mk.sh'", 'mk.sh'),
    written(script, 'wsl -d Ubuntu --exec bash -euo pipefail mk.sh', 'mk.sh'),
    // printed into the file
    "echo 'mkfifo /tmp/p' > mk.sh && wsl -d Ubuntu --exec bash mk.sh",
    "printf '%s\\n' 'set -e' 'mkfifo /tmp/p' >> mk.sh; wsl -d Ubuntu --exec sh mk.sh",
    // one file named in two ways: a Windows path and its /mnt form, a bare name, a folder held in a variable
    written(script, 'wsl -d Ubuntu --exec bash /mnt/c/x/mk.sh', "'C:\\x\\mk.sh'"),
    written(script, 'wsl -d Ubuntu --exec bash /mnt/c/x/mk.sh', 'C:/x/mk.sh'),
    written(script, 'wsl -d Ubuntu --exec sh -c "cd /tmp/x && sh mk.sh"', '/tmp/x/mk.sh'),
    written(script, 'wsl -d Ubuntu --exec bash /tmp/y/mk.sh', '"$D/mk.sh"'),
  ]);
  records([
    lines(here('mkfifo /tmp/p', '| Set-Content -NoNewline mk.sh'), 'wsl -d Ubuntu --exec bash mk.sh'),
    lines('Set-Content -Path mk.sh -Value @"', 'mkfifo /tmp/p', '"@; wsl -d Ubuntu --exec bash mk.sh'),
  ], 'PowerShell');
});

test('wsl-pipe records the wsl forms the parser cannot read and a pipe behind a wrapper', () => {
  const script = 'mkfifo /tmp/p';
  records([
    'wsl mkfifo /tmp/p',
    'wsl -d Ubuntu -- mkfifo /tmp/p',
    "wsl -d Ubuntu -- bash -lc 'cd /tmp && mkfifo p'",
    'wsl -u root sh -c "mkfifo /tmp/p"',
    'wsl --cd ~ -- "cd /tmp; mkfifo p"',
    'wsl -d Ubuntu --exec timeout 5 mkfifo /tmp/p',
    'wsl -d Ubuntu --exec sudo -u root mknod /tmp/p p',
    // what a wrapper starts is read like any command: its -c text, its file, its standard input, and a wsl behind it
    "wsl -d Ubuntu --exec timeout 5 bash -c 'mkfifo /tmp/p'",
    written(script, 'wsl -d Ubuntu --exec sudo -n bash mk.sh', 'mk.sh'),
    lines("wsl -d Ubuntu --exec nice -n 10 bash -s <<'EOF'", script, 'EOF'),
    'wsl -d Ubuntu --exec sudo -nu root timeout -s KILL 5 mkfifo /tmp/p',
    'wsl -d Ubuntu --exec setsid stdbuf -oL taskset -c 0 ionice -c 3 busybox mkfifo /tmp/p',
    'timeout 9 wsl -d Ubuntu --exec mkfifo /tmp/p',
    'sudo wsl -- mkfifo /tmp/p',
    written(script, 'timeout --signal KILL 60 wsl -d Ubuntu --exec bash mk.sh', 'mk.sh'),
  ]);
});

test('wsl-pipe leaves no record for a search or a question about the word', () => {
  ignores([
    'wsl -d Ubuntu --exec grep -rn mkfifo /home/x',
    'grep -rn "mkfifo" //wsl.localhost/Ubuntu/home/x',
    "rg '\\bmkfifo\\b|mknod .* p' hooks/  # wsl",
    "wsl -d Ubuntu --exec grep -E '(mkfifo|mknod) +/' notes.txt",
    'wsl -d Ubuntu -- grep "mkfifo /tmp/p" notes.txt',
    'wsl -d Ubuntu --exec man mkfifo',
    'wsl -d Ubuntu --exec which mkfifo mknod',
    'wsl -d Ubuntu --exec command -v mkfifo',
    'wsl -d Ubuntu --exec mkfifo --help',
    'wsl -d Ubuntu --exec sudo grep -r mkfifo /etc',
    // an option that takes no value does not turn the program after it into one
    'wsl -d Ubuntu --exec sudo -n grep mkfifo notes.txt',
    'wsl -d Ubuntu --exec sudo -n which mkfifo x',
    'wsl -d Ubuntu --exec timeout -s KILL 5 grep mkfifo f',
    'echo x | wsl -d Ubuntu --exec xargs grep mkfifo',
    'wsl -d Ubuntu --exec xargs -n 1 -I{} grep mkfifo {}',
    "wsl -d Ubuntu --exec timeout 5 bash -c 'grep mkfifo f'",
  ]);
  ignores(['$x = wsl -d Ubuntu --exec grep mkfifo f'], 'PowerShell');
});

test('wsl-pipe leaves no record for a local pipe or a device node', () => {
  ignores([
    'mkfifo /tmp/p',
    'mknod /tmp/p p',
    "bash -c 'mkfifo p' && rm p",
    'wsl -d Ubuntu --exec mknod /tmp/null c 1 3',
    'wsl -d Ubuntu --exec mknod p c 1 3',
    'wsl -d Ubuntu --exec mknod p b 1 3',
    'wsl -d Ubuntu --exec mkfifo -m 600',
    'echo p | xargs mkfifo',
  ]);
});

test('wsl-pipe leaves no record for text written to a file that the call does not run', () => {
  const script = 'mkfifo /tmp/p';
  ignores([
    lines("cat >> //wsl.localhost/Ubuntu/x/NOTE.md <<'EOF'", 'Pipes: `mkfifo <path>` in a call that names wsl.', script, 'EOF'),
    'echo "mkfifo /tmp/p in wsl" >> notes.md',
    'git commit -m "docs: never run mkfifo inside wsl"',
    written(script, 'wsl -d Ubuntu --exec cat /tmp/mk.sh', 'mk.sh'),
    written(script, 'wsl -d Ubuntu --exec bash -n mk.sh', 'mk.sh'),
    written(script, 'wsl -d Ubuntu --exec bash other.sh mk.sh', 'mk.sh'),
    "echo 'mkfifo /tmp/p' > mk.sh; wsl -d Ubuntu --exec cat mk.sh",
    lines("cat <<'EOF' | wsl -d Ubuntu --exec tee mk.sh", script, 'EOF'),
    // the same name in another folder is another file
    written(script, 'wsl -d Ubuntu --exec bash bin/a.sh', 'docs/a.sh'),
    "printf 'mkfifo /tmp/p\\n' > docs/a.sh; wsl -d Ubuntu --exec bash bin/a.sh",
    "{ echo 'mkfifo /tmp/p'; } > notes.md; wsl -d Ubuntu --exec cat notes.md",
    "{ echo 'mkfifo /tmp/p'; }; { echo ls; } > mk.sh; wsl -d Ubuntu --exec bash mk.sh",
  ]);
  ignores([
    "Set-Content note.md 'mkfifo /tmp/p inside wsl'",
    lines(here('mkfifo /tmp/p', '| Set-Content note.md'), 'wsl -l'),
    // a path assigned to a variable is a value, not a run
    lines("$f = 'C:/x/mk.sh'", here('mkfifo /tmp/p', '| Set-Content C:/x/mk.sh'), 'wsl -l'),
  ], 'PowerShell');
});

test('busy-children records the load scripts that a call writes and runs', () => {
  const clock = load('const t=Date.now();while(Date.now()-t<16000);');
  recordsLoop([
    lines('S=/c/tmp/x; cd $S', written(clock, 'node load.mjs $S; date +%T; sleep 21')),
    written(load(), 'node $S/rust.mjs $D; cd /c/x && git status --short', '$S/rust.mjs'),
    written(load(), 'node $S/load.mjs $D', '$S/load.mjs'),
    written(clock, 'node load.mjs & sleep 2; node mut.mjs d.json; wait'),
    `cd "$TEMP/x" && ${written(load())}`,
    written(load(), 'echo "== load"; node $W/drv/burn.mjs & sleep 2; run; wait', '$W/drv/burn.mjs'),
    written(load(), 'node "$S/load.mjs" 0 2; node "$S/load.mjs" 24 3', '"$S/load.mjs"'),
    written(load(), 'timeout 60 node load.mjs'),
    written(load(), "wsl -- bash -lc 'node load.mjs'"),
    written(load(), 'nice -n 10 node C:/x/load.mjs', '/mnt/c/x/load.mjs'),
    // printed into the file, or straight into node
    `echo "spawn(process.execPath,['-e','while(true){}'])" > load.mjs; node load.mjs`,
    `printf '%s\\n' "spawn(process.execPath,['-e','while(true){}'])" | node`,
  ]);
  recordsLoop([
    lines(here(load(), '| Set-Content load.mjs'), 'node load.mjs'),
    here(load(), '| node -'),
  ], 'PowerShell');
});

test('busy-children records the other ways to hand the loop to a child', () => {
  recordsLoop([
    `node -e "const {spawn}=require('child_process'); for (let i=0;i<8;i++) spawn(process.execPath,['-e','while(true){}'])"`,
    `node -e "require('child_process').exec('node -e \\"while(1);\\"')"`,
    lines("node --input-type=module <<'EOF'", load(), 'EOF'),
    lines("cat <<'EOF' | node", load(), 'EOF'),
    written("const c = fork('w.mjs', [], { execArgv: ['--eval', 'while (performance.now() < 5e4) { }'] });"),
    written("spawnSync('node', ['--eval=while(new Date().getTime() < end);'], {});"),
    written("execFile(process.execPath, [\n  '--input-type=module',\n  '-e',\n  `const e=Date.now()+${ms};while(Date.now()<e){}`,\n]);"),
    lines('wsl -d Ubuntu --exec tee /tmp/load.mjs <<\'EOF\'', load(), 'EOF', 'wsl -d Ubuntu --exec node /tmp/load.mjs'),
    written("execSync('node -e \"while(1);\"');"),
    written("execFileSync(process.execPath, ['-e', 'while(true){}']);"),
    // node under another name, or behind another program
    written("spawn('/usr/bin/node', ['-e', 'while(true){}']);"),
    written("spawn(NODE, ['-e', 'while(true){}']);"),
    written("spawn('cmd', ['/c', 'node', '-e', 'while(true){}']);"),
    written("spawn('sh', ['-c', 'node -e \"while(1);\"']);"),
    // an argument that is no string may be node, also behind another program
    written("spawn('timeout', ['60', process.execPath, '-e', 'while(true){}']);"),
    written("spawn('nohup', [process.execPath, '-e', 'while(true){}']);"),
    written("spawn('taskset', ['-c', '0', NODE, '-e', 'while(true){}']);"),
    written("spawn('time', [process.argv[0], '-e', 'while(true){}']);"),
    written("spawn('cmd', ['/c', nodePath(), '-e', 'while(true){}']);"),
    // the code joined from several strings
    written("spawn(process.execPath, ['-e', 'const e=Date.now()+5e4;' + 'while(Date.now()<e);']);"),
    written("spawn(process.execPath, ['-e', 'const e=Date.now()+' + ms + ';while(Date.now()<e);']);"),
    written("spawn(process.execPath, ['-e', 'while(Date.now()<' + end(1, 2) + ');']);"),
    written("exec('node -e \"' + 'while(true){}' + '\"');"),
    // an empty loop right after a closing brace
    written(load('if(x){y()} while(true){}')),
    written(load('function f(){} while(true){}')),
    written(load('try{x()}catch{} while(Date.now()<e);')),
    written(load('do{}while(Date.now()<e);')),
    // a body with only a comment is empty
    written(load('while(true){/* spin */}')),
    written(load('while(true)/*x*/;')),
    written("spawn(process.execPath, ['-e', `while(true){ // spin\n}`]);"),
    written("spawn(process.execPath, ['-e', 'while(true){ // spin\\n}']);"),
    // the other ways to ask the clock
    written(load('while(Date.now( )<e);')),
    written(load('while(Date.now ()<e){}')),
    written(load('while(process.hrtime.bigint()<e);')),
    written(load('while(process.hrtime(s)[0]<5);')),
    written(load('while(!0){}')),
    // a regular expression opens no comment, and a division stays a division
    written(load('const r=/[/*]/;while(true){}')),
    written("spawn(process.execPath, ['-e', String.raw`const r=/a\\//;while(true){}`]);"),
    written(load('const h=(a+b)/2;while(Date.now()<e);const k=h/2')),
    written("const n = total\n  / 8; spawn(process.execPath, ['-e', 'while(true){}']);"),
  ]);
  recordsLoop([`node -e "require('child_process').spawn('node', ['-e', 'while(true){}'])"`], 'PowerShell');
});

test('busy-children leaves no record when the call lowers the child, and records when only the parent is lowered', () => {
  ignoresLoop([
    written(load(EMPTY_LOOP, 'for (const k of kids) os.setPriority(k.pid, os.constants.priority.PRIORITY_LOW);')),
    written(load(EMPTY_LOOP, 'kids.forEach((k) => os.setPriority(k.pid, 19));')),
    written("const c = spawn(process.execPath, ['-e', 'while(true){}']); os.setPriority(c.pid, 19);"),
    written("const pid = spawn(process.execPath, ['-e', 'while(true){}']).pid; setPriority(pid, 19);"),
    written("const c = [spawn(process.execPath, ['-e', 'while(true){}'])]; os.setPriority(c.at(-1).pid, 19);"),
    written(load(EMPTY_LOOP, 'os.setPriority(kids[kids.length - 1].pid, 19);')),
    written(load(EMPTY_LOOP, "os.setPriority(kids[0]['pid'], 19);")),
    written("os.setPriority(spawn(process.execPath, ['-e', 'while(true){}']).pid, 19);"),
    // a regular expression between the start and the lowering hides neither
    written(load(EMPTY_LOOP, "t.replace(/[/*]/g, ''); for (const k of kids) os.setPriority(k.pid, 19);")),
    written(load(EMPTY_LOOP, "u.replace(/^https?:\\/\\//, ''); os.setPriority(kids[0].pid, 19);")),
  ]);
  recordsLoop([
    written(load(EMPTY_LOOP, 'os.setPriority(os.constants.priority.PRIORITY_LOW);')),
    written(load(EMPTY_LOOP, 'os.setPriority(0, 19);')),
    written(load(EMPTY_LOOP, 'os.setPriority( process.pid, 19);')),
    // a comment lowers nothing
    written(load(EMPTY_LOOP, '// os.setPriority(k.pid, 19);')),
    written(load(EMPTY_LOOP, '/* for (const k of kids) os.setPriority(k.pid, 19); */')),
  ]);
});

test('busy-children leaves no record for a loop inside one process', () => {
  ignoresLoop([
    "node -e 'const e=Date.now()+50;while(Date.now()<e){}'",
    lines("node <<'EOF'", EMPTY_LOOP, 'EOF'),
    written(lines("spawnSync('git', ['status']);", EMPTY_LOOP)),
    written("const r = /a+/.exec(text); run(['-e', 'while(true){}']);"),
  ]);
});

test('busy-children leaves no record for a child loop whose body does work', () => {
  ignoresLoop([
    written(load("const e=Date.now()+6000;let n=0;while(Date.now()<e){readTurns(f);n++}console.log(n)")),
    written(load('let i=0;while(true) i++;')),
    written(load('let n=0;do{n++}while(Date.now()<end);')),
    written(load('const d=open();while(Date.now()-t<45000){d.exec(sql)}')),
    written(load('let i=0;while(i<10);')),
    written(load('let n=0;do{ {n++} }while(Date.now()<end);')),
    written(load('do{ s="}" }while(Date.now()<end);')),
    written(load('do { work() } /* then */ while(Date.now()<e);')),
    // a loop named in a comment is no loop
    written(load('while(Date.now()<e){work()} // not while(true){}')),
    written(load('while(Date.now()<e){work()} /* not while(true){} */')),
    written(load('while(i<10){/* while(true){} */ i++}')),
    // nor does a brace or a quote inside a regular expression end or open anything
    written(load('do{ s=/}/ }while(Date.now()<e);')),
    written('spawn(process.execPath, ["-e", "do{ s=/\'/.test(x) }while(Date.now()<e);"]);'),
  ]);
});

test('busy-children leaves no record for loops in worker threads', () => {
  ignoresLoop([
    `node -e 'const {Worker}=require("worker_threads");for(let i=0;i<8;i++)new Worker("const t=Date.now();while(Date.now()-t<55000);",{eval:true})' &`,
    written("for (let i = 0; i < 8; i++) new Worker('while(true){}', { eval: true });"),
  ]);
});

test('busy-children leaves no record for the words in a file that the call does not run', () => {
  ignoresLoop([
    lines("cat > load.mjs <<'EOF'", load(), 'EOF'),
    written(load(), 'node --check load.mjs'),
    written(load(), 'cat load.mjs; grep -n spawn load.mjs; node other.mjs load.mjs'),
    lines("cat >> NOTE.md <<'EOF'", "The load was `spawn(process.execPath, ['-e', 'while(true){}'])`.", 'EOF', 'node check.mjs'),
    `grep -rn "spawn(process.execPath,['-e','while(true){}'])" .`,
    `echo "spawn(x,['-e','while(true){}'])" >> note.txt`,
    `echo "spawn(x,['-e','while(true){}'])" > load.mjs; cat load.mjs`,
    written(load(), 'node bin/load.mjs', 'docs/load.mjs'),
    // -e given to a program that is not node
    written("spawn('grep', ['-e', 'while(true){}', 'f']);"),
    written("spawnSync('rg', ['-e', 'while(true);', 'src']);"),
    written("spawn('timeout', ['60', 'grep', '-e', 'while(true){}', 'f']);"),
    written("execSync(\"grep -e 'while(true);' src\");"),
    // a text that is not the code of -e
    written("spawn(process.execPath, ['-e', 'work()', 'while(true){}']);"),
    written("spawn(process.execPath, ['w.mjs', 'while(true){}', '-e']);"),
    written("// spawn(process.execPath, ['-e', 'while(true){}'])\n/* exec('node -e \"while(1);\"') */"),
  ]);
  ignoresLoop([lines(here(load(), '| Set-Content load.mjs'), 'node check.mjs')], 'PowerShell');
});

test('a long text written to many files is read once and quickly, and a text met with another input or nearer the top is read again', () => {
  // the same code with another standard input is another reading
  records([
    "echo ls | wsl -d Ubuntu --exec bash -c bash; echo 'mkfifo p' | wsl -d Ubuntu --exec bash -c bash",
    lines('wsl -d Ubuntu --exec bash -c bash <<< ls', "wsl -d Ubuntu --exec bash -c bash <<< 'mkfifo p'"),
  ]);
  // and so is a text that was first met too deep to be read: a script inside 7 others, each handed on with a here-string
  let nested = "bash -c 'mkfifo p'";
  for (let i = 0; i < 7; i++) nested = `bash <<< '${nested.replaceAll("'", "'\\''")}'`;
  records([`${nested} # wsl`]);
  const LENGTH = 190256;
  const call = (count) => {
    const files = Array.from({ length: count }, (_, i) => `f${i}`);
    const head = lines(`cat ${files.map((f) => `> ${f}`).join(' ')} <<'E'`, 'mkfifo /tmp/p', `node -e "spawn(process.execPath,['-e','while(true){}'])"`, '');
    const tail = lines('', 'E', ...files.map((f) => `wsl bash ${f}`));
    const room = LENGTH - head.length - tail.length;
    return head + 'a;'.repeat(room / 2) + ' '.repeat(room % 2) + tail;
  };
  // a process of its own, as the hook has: nothing that an earlier test warmed up or left in memory helps it
  const child = lines(
    `import { machineRules } from ${JSON.stringify(new URL('./machine-safety.mjs', import.meta.url).href)};`,
    "import { readFileSync } from 'node:fs';",
    "const input = { tool_name: 'Bash', tool_input: { command: readFileSync(0, 'utf8') } };",
    'const from = performance.now();',
    'const answers = machineRules.map((rule) => rule.check({ input })?.verdict ?? null);',
    'console.log(JSON.stringify({ answers, ms: performance.now() - from }));',
  );
  const answer = (count) => {
    const text = call(count);
    assert.equal(text.length, LENGTH);
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', child], { input: text, encoding: 'utf8', timeout: 120000 });
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout);
  };
  const one = answer(1);
  const many = answer(15);
  assert.deepEqual(one.answers, ['deny', 'deny']);
  assert.deepEqual(many.answers, one.answers);
  // the clock, as the limit of a hook counts it; on a busy machine the run for one file is the control
  assert.ok(many.ms < Math.max(1000, 3 * one.ms),`15 files: ${Math.round(many.ms)} ms, 1 file: ${Math.round(one.ms)} ms`);
});

test('busy-children reads the closing slash of /\\n/ in the code of -e as no start of a regular expression', () => {
  const works = 'const s=f().split(/\\n/);do{hash(s)}while(Date.now()<e);';
  ignoresLoop([
    written(load(works)),
    written(load('const s=f().split(/\\r?\\n/);do{hash(s)}while(Date.now()<e);')),
    written(load("const s=f().replace(/\\n/g,'');do{hash(s)}while(Date.now()<e);")),
    written(lines("spawn(process.execPath, ['-e', `const s=f().split(/\\n/);", 'do{hash(s)}while(Date.now()<e);`]);')),
    `node -e "require('child_process').spawn(process.execPath,['-e','${works}'])"`,
  ]);
  recordsLoop([
    written(load('const n=s.split(/\\n/).length;while(Date.now()<e){/* spin */}')),
    `echo "s.split(/\\n/); spawn(process.execPath,['-e','while(true){}'])" > a.mjs; node a.mjs`,
  ]);
});

test('a group in braces whose commands do not send the text out leaves no record', () => {
  const run = 'wsl -d Ubuntu --exec bash r.sh';
  ignores([
    `{ x=$(echo 'mkfifo k'); echo ls; } > r.sh; ${run}`,
    `{ for f in a b; do echo "mkfifo $f"; done > plan.txt; echo "cat plan.txt"; } > r.sh; ${run}`,
    `{ for f in a b; do echo "mkfifo $f"; done | sed 's/^/# /'; echo ls; } > r.sh; ${run}`,
    `{ (echo 'mkfifo k') > n.md; echo ls; } > r.sh; ${run}`,
    `{ f() { echo 'mkfifo k'; }; echo ls; } > r.sh; ${run}`,
    `{ echo 'mkfifo k' >/dev/null; echo ls; } > r.sh; ${run}`,
    "{ echo -n 'echo '; echo 'mkfifo k'; } | wsl -d Ubuntu --exec bash",
  ]);
  ignoresLoop([`{ x=$(echo "spawn(process.execPath,['-e','while(true){}'])"); echo "run()"; } > a.mjs; node a.mjs`]);
});

test('each rule answers a text of 200,000 characters in under 500 ms of processor time, or twice a control run, and reads no further', () => {
  const LIMIT = 200000;
  // as many parts as fit: the tail, which holds the line that runs the script, stays inside what the rules read
  const fill = (head, part, tail = '') => head + part.repeat(Math.floor((LIMIT - head.length - tail.length) / part.length)) + tail;
  const node = (head, part, tail = '') => fill(`cat > a.mjs <<'EOF'\nspawn(x, ['-e', 'while(true){}']);\n${head}`, part, `${tail}\nEOF\nnode a.mjs`);
  const PIPE = 'wsl mkfifo p\n';
  const BOTH = 'wsl mkfifo p # while -e\n'; // both rules read such a text
  // parts with a number each, as many as fit; the closing part of each, if any, comes after all of them
  const numbered = (head, open, close = () => '') => {
    const opened = [];
    const closed = [];
    for (let i = 0, size = head.length; (size += open(i).length + close(i).length) <= LIMIT; i++) {
      opened.push(open(i));
      closed.unshift(close(i));
    }
    return { head, opened, closed };
  };
  const joined = ({ head, opened, closed }) => head + opened.join('') + closed.join('');
  // a script that runs the next one, over and over
  const start = `${BOTH}sh c0\n`;
  const echoed = numbered(start, (i) => `echo sh c${i + 1}>c${i}\n`);
  const heredocs = numbered(start, (i) => `cat>c${i}<<E\nsh c${i + 1}\nE\n`);
  const reversed = joined({ ...echoed, opened: echoed.opened.toReversed() });
  const half = 'x '.repeat(LIMIT / 4);
  const texts = [
    ['wsl-pipe', fill(PIPE, 'mkfifo -x; ')],
    ['wsl-pipe', fill(PIPE, '$(')],
    ['wsl-pipe', fill(PIPE, 'tee a b c <<E\n')],
    ['wsl-pipe', fill(`${PIPE}wsl mknod `, '"\\')],
    ['wsl-pipe', fill(PIPE, 'sudo -n ')],
    ['wsl-pipe', fill(PIPE, 'echo x>d/a; ./e/a; ')],
    ['wsl-pipe', fill(PIPE, "@'\n"), 'PowerShell'],
    ['wsl-pipe', fill(PIPE, '$a = '), 'PowerShell'],
    ['busy-children', node('while -e spawn(', '(a ')],
    ['busy-children', node("spawn(x, ['-e', '", 'while(', "'])")],
    ['busy-children', node("spawn(x, ['-e', 'while(true)", ' ', "x'])")],
    ['busy-children', node("spawn(x, ['-e'", ' ', "while'])")],
    ['busy-children', node('-e while setPriority(', ' ')],
    ['busy-children', node('-e while ', `setPriority(a.${'b.'.repeat(20)}`)],
    ['busy-children', node("spawn(x, ['-e', 'while(true){}' ", '/*')],
    ['busy-children', node("spawn(x, ['-e', '", 'do{x}while(1);', "'])")],
    ['busy-children', node('spawn(', "'x'+")],
    ['busy-children', node('spawn(', '[a,')],
    // scripts inside scripts
    ['wsl-pipe', joined(echoed)],
    ['wsl-pipe', joined(heredocs)],
    ['wsl-pipe', reversed],
    ['wsl-pipe', joined(numbered(BOTH, (i) => `bash <<A${i}\n`, (i) => `A${i}\n`))],
    ['wsl-pipe', joined(numbered(BOTH, (i) => `bash <<A${i}\n`))],
    ['wsl-pipe', fill(BOTH, `bash -c 'bash -c "bash -c ls"'\n`)],
    ['wsl-pipe', fill(BOTH, `bash <<< "bash <<< 'ls'"\n`)],
    ['wsl-pipe', fill(BOTH, 'bash <<A\nbash <<B\nbash <<C\nls\nC\nB\nA\n')],
    // groups in braces, one after another and one inside another
    ['wsl-pipe', fill(BOTH, ';}')],
    ['wsl-pipe', fill(BOTH, '{\n')],
    ['wsl-pipe', fill(BOTH, '{ echo a; }>f;')],
    ['wsl-pipe', joined(numbered(`${BOTH}{\necho ${half}\n}|cat\n`, () => '{\n', () => 'echo x\n}|cat\n'))],
    // one input handed to many commands, and copied along many pipes
    ['wsl-pipe', fill(`${BOTH}bash -c '${'node;'.repeat(LIMIT / 10)}' <<E\n`, 'x ', '\nE\n')],
    ['wsl-pipe', fill(`${BOTH}bash -c '${'cat|'.repeat(LIMIT / 8)}cat' `, '<<A ', '\n')],
    ['busy-children', node("spawn(x, ['-e', '", '=/[', "'])")],
    ['busy-children', node('spawn(', '  /')],
    ['busy-children', node('spawn(', '(/')],
    // one long script written to many files
    ['busy-children', fill(`cat <<'E' | tee ${'a '.repeat(LIMIT / 8)}b.mjs\nspawn(x, ['-e', 'while(true){}']);\n//`, 'x', '\nE\nnode b.mjs\n')],
  ];
  const timed = (rule, tool, command) => {
    const from = process.cpuUsage();
    const found = rule.check({ input: { tool_name: tool, tool_input: { command } } });
    const { user, system } = process.cpuUsage(from);
    return { found, ms: (user + system) / 1000 };
  };
  // a long text of one plain command after another: what it costs shows how slow the machine is right now
  const control = fill(BOTH, 'a;');
  for (const [i, [kind, text, tool = 'Bash']] of texts.entries()) {
    assert.ok(text.length <= LIMIT, `text ${i} is too long to be read whole`);
    for (const rule of machineRules) {
      const { found, ms } = timed(rule, tool, text);
      // a busy machine slows every check, so a slow one is compared with a control run taken right after it
      if (ms >= 500) {
        const plain = timed(rule, 'Bash', control).ms;
        assert.ok(ms < 2 * plain, `${rule.name}, text ${i}: ${Math.round(ms)} ms, control ${Math.round(plain)} ms`);
      }
      if (rule.name === kind) assert.equal(found?.verdict, 'deny', `${rule.name}, text ${i} is read to its end`);
    }
  }
  // the work is capped: the check reads 16 texts, the call itself among them, and walks the written scripts 4 times
  const scripts = (count) => lines(...Array.from({ length: count }, (_, i) => written(i === count - 1 ? 'mkfifo /tmp/p' : `ls ${i}`, `wsl sh s${i}.sh`, `s${i}.sh`)));
  records([scripts(8), scripts(15)]);
  ignores([scripts(16)]);
  const linked = (count) => lines('wsl sh c0', ...Array.from({ length: count }, (_, i) => `echo '${i === count - 1 ? 'mkfifo /tmp/p' : `sh c${i + 1}`}' > c${i}`));
  records([linked(3), linked(4)]);
  ignores([linked(5), linked(40)]);
  const pad = `#${'x'.repeat(LIMIT)}\n`;
  records([`wsl -d Ubuntu --exec mkfifo /tmp/p\n${pad}`]);
  ignores([`${pad}wsl -d Ubuntu --exec mkfifo /tmp/p`]);
  recordsLoop([`${written(load())}\n${pad}`]);
  ignoresLoop([`${pad}${written(load())}`]);
  // a long script is still read with the line that runs it
  const long = 'x'.repeat(170000);
  records([written(lines(`# ${long}`, 'mkfifo /tmp/p'), 'wsl -d Ubuntu --exec sh mk.sh', 'mk.sh')]);
  recordsLoop([written(load(EMPTY_LOOP, `// ${long}`))]);
});

test('reason and recover are fixed text with no part of the command, and the busy loop one gives the way out', () => {
  const marker = 'zqxmarker';
  const found = (name, command) => {
    const f = check(name, command);
    assert.equal(f?.verdict, 'deny');
    assert.ok(![f.reason, f.recover].join(' ').includes(marker), `${name} holds text of the command`);
    return f;
  };
  const pipe = found('wsl-pipe', `wsl -d Ubuntu --exec mkfifo /tmp/${marker}`);
  assert.deepEqual(pipe, check('wsl-pipe', 'wsl -d Ubuntu --exec mknod /tmp/other p'));
  assert.match(pipe.reason, /named pipe/);
  assert.match(pipe.recover, /without a real named pipe/);
  const loop = found('busy-children', written(load(), `node ${marker}.mjs`, `${marker}.mjs`));
  assert.deepEqual(loop, check('busy-children', written(load('while(true){}'))));
  // the log keeps only the reason, so the way out stands there
  for (const part of [/os\.setPriority\(child\.pid, os\.constants\.priority\.PRIORITY_LOW\)/, /right after its start/, /normal priority/, /within 60 s/]) assert.match(loop.reason, part);
  assert.match(loop.recover, /\breason\b/);
});
