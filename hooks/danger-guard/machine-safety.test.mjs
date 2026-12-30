// The two machine safety rules only read the text of a call. Nothing in this file is run: no named pipe is made and no
// busy loop is started.
import { test } from 'node:test';
import assert from 'node:assert/strict';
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
  ]);
  records(['wsl -d Ubuntu --exec mkfifo /tmp/p'], 'PowerShell');
});

test('wsl-pipe records the words inside the script a shell gets with -c', () => {
  records([
    "export MSYS_NO_PATHCONV=1; wsl -d Ubuntu --exec sh -c 'd=$(mktemp -d /tmp/x.XXXXXX); mkdir -p $d/f/x; mkfifo $d/f/x/gitdir; echo $d'",
    'd=/tmp/x.1\nwsl -d Ubuntu --exec sh -c "for i in 1 2 3; do mkdir -p $d/h\\$i/x; mkfifo $d/h\\$i/x/gitdir; done"',
    "bash -c 'mkfifo /tmp/p'; wsl -l",
  ]);
});

test('wsl-pipe records a heredoc fed to a shell', () => {
  records([
    lines('export MSYS_NO_PATHCONV=1', 'D=/tmp/x.1', 'wsl -d Ubuntu --exec bash -s <<E', 'cd $D', 'mkfifo evil/fifo/.git', 'E'),
    lines("wsl -d Ubuntu --exec sh <<'EOF'", 'mkfifo /tmp/p', 'EOF'),
    lines("cat <<'EOF' | wsl -d Ubuntu --exec bash -s", 'mkfifo /tmp/p', 'EOF'),
    lines("cat <<'EOF' | wsl bash", 'mkfifo /tmp/p', 'EOF'),
    lines("wsl -- bash -s <<'EOF'", 'mkfifo /tmp/p', 'EOF'),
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
  ]);
});

test('wsl-pipe records the wsl forms the parser cannot read and a pipe behind a wrapper', () => {
  records([
    'wsl mkfifo /tmp/p',
    'wsl -d Ubuntu -- mkfifo /tmp/p',
    "wsl -d Ubuntu -- bash -lc 'cd /tmp && mkfifo p'",
    'wsl -u root sh -c "mkfifo /tmp/p"',
    'wsl --cd ~ -- "cd /tmp; mkfifo p"',
    'wsl -d Ubuntu --exec timeout 5 mkfifo /tmp/p',
    'wsl -d Ubuntu --exec sudo -u root mknod /tmp/p p',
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
  ]);
});

test('wsl-pipe leaves no record for a local pipe or a device node', () => {
  ignores([
    'mkfifo /tmp/p',
    'mknod /tmp/p p',
    "bash -c 'mkfifo p' && rm p",
    'wsl -d Ubuntu --exec mknod /tmp/null c 1 3',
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
  ]);
  ignores(["Set-Content note.md 'mkfifo /tmp/p inside wsl'"], 'PowerShell');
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
  ]);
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
  ]);
  recordsLoop([`node -e "require('child_process').spawn('node', ['-e', 'while(true){}'])"`], 'PowerShell');
});

test('busy-children leaves no record when the call lowers the child, and records when only the parent is lowered', () => {
  ignoresLoop([
    written(load(EMPTY_LOOP, 'for (const k of kids) os.setPriority(k.pid, os.constants.priority.PRIORITY_LOW);')),
    written(load(EMPTY_LOOP, 'kids.forEach((k) => os.setPriority(k.pid, 19));')),
    written("const c = spawn(process.execPath, ['-e', 'while(true){}']); os.setPriority(c.pid, 19);"),
    written("const pid = spawn(process.execPath, ['-e', 'while(true){}']).pid; setPriority(pid, 19);"),
  ]);
  recordsLoop([
    written(load(EMPTY_LOOP, 'os.setPriority(os.constants.priority.PRIORITY_LOW);')),
    written(load(EMPTY_LOOP, 'os.setPriority(0, 19);')),
    written(load(EMPTY_LOOP, 'os.setPriority( process.pid, 19);')),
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
  ]);
});

test('each rule answers a text of 200,000 characters in under 500 ms and reads no further', () => {
  const LIMIT = 200000;
  const fill = (head, part, tail = '') => head + part.repeat(Math.ceil((LIMIT - head.length - tail.length) / part.length)) + tail;
  const node = (body) => `cat > a.mjs <<'EOF'\n${body}\nEOF\nnode a.mjs`;
  const texts = [
    fill('wsl -l\n', 'mkfifo -x; '),
    fill('wsl mkfifo p\n', '$('),
    fill('wsl mkfifo p\n', 'tee a b c <<E\n'),
    fill('wsl mknod ', '"\\'),
    node(fill("while -e spawn(", '(a ')),
    node(fill("spawn(x, ['-e', '", 'while(', "'])")),
    node(fill("spawn(x, ['-e', 'while(true)", ' ', "x'])")),
    node(fill("spawn(x, ['-e'", ' ', "while'])")),
    node(fill('-e while setPriority(', ' ')),
    node(fill('-e while ', 'setPriority(a.'.concat('b.'.repeat(20)))),
    node(fill("spawn(x, ['-e', 'while(true){}' ", '/*')),
  ];
  for (const [i, text] of texts.entries()) {
    for (const rule of machineRules) {
      const from = performance.now();
      rule.check({ input: { tool_name: 'Bash', tool_input: { command: text } } });
      const ms = performance.now() - from;
      assert.ok(ms < 500, `${rule.name}, text ${i}: ${Math.round(ms)} ms`);
    }
  }
  const pad = `#${'x'.repeat(LIMIT)}\n`;
  records([`wsl -d Ubuntu --exec mkfifo /tmp/p\n${pad}`]);
  ignores([`${pad}wsl -d Ubuntu --exec mkfifo /tmp/p`]);
  recordsLoop([`${written(load())}\n${pad}`]);
  ignoresLoop([`${pad}${written(load())}`]);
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
  const loop = found('busy-children', written(load(), `node ${marker}.mjs`, `${marker}.mjs`));
  assert.deepEqual(loop, check('busy-children', written(load('while(true){}'))));
  for (const part of [/os\.setPriority\(child\.pid, os\.constants\.priority\.PRIORITY_LOW\)/, /right after its start/, /normal priority/, /within 60 s/]) assert.match(loop.recover, part);
});
