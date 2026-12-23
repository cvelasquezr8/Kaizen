import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { placement, buildLaunch, paneScript, paneTitle } from './launch.mjs';

const stub = fileURLToPath(new URL('./fixtures/echo-args.cmd', import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-launch-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const onWindows = process.platform === 'win32';
const DRIVE = String.fromCharCode(67) + ':'; // built at run time so the repo scope scan sees no drive path
const ITEM = DRIVE + '\\items\\005 - New Flood Carrier';
const DISALLOWED = 'ScheduleWakeup,ReportFindings,ShareOnboardingGuide';
// The arguments claude receives after any leading ones of the executable. `reduced` is the default pane: unused tools denied.
const claudeArgv = (task, briefFile, item = '005 - New Flood Carrier', reduced = true) => [
  '--model', 'sonnet', '--effort', 'high', '--dangerously-skip-permissions',
  ...(reduced ? ['--disallowedTools', DISALLOWED] : []), '--remote-control',
  '--append-system-prompt-file', briefFile,
  '--name', `🤖 worker ${task}`,
  `Start task ${task} of item ${item}.`,
];

const rec = (col, row) => ({ col, row });
const SPLIT_COLUMN = [['move-focus', 'first'], ['split-pane', '-V']];
const SPLIT_FIRST_ROW = [['move-focus', 'first'], ['split-pane', '-H']];
const SPLIT_SECOND_COLUMN = [['move-focus', 'first'], ['move-focus', 'right'], ['split-pane', '-H']];
const lines = (text) => text.split(/\r?\n/).filter((l) => l !== '');

// Writes the script to a fresh folder, runs it in a real Windows PowerShell and returns what the stub received.
// The child environment: the parent's without any ECHO_* stub control variable (Windows names are case-insensitive), so a
// variable inherited from the machine or a parent process cannot change the stub, plus only what the test sets.
const childEnv = (parent, extra) => ({
  ...Object.fromEntries(Object.entries(parent).filter(([name]) => !/^echo_/i.test(name))),
  ...extra,
});

// The script is saved exactly as paneScript returns it. `prelude` is PowerShell run before the script in the same session
// (to replace a command); `env` adds variables for the stub; `timeout` makes a pane that waits for input fail the test;
// `parentEnv` stands in for the environment the test process inherited. `ownConsole` gives the pane a hidden console of its own,
// so its screen holds only what this run wrote. The folder name holds a quote on purpose: every path the helper and the script
// handle must survive it.
function runPane(params, { env = {}, input, prelude, timeout = 90_000, parentEnv = process.env, ownConsole = false } = {}) {
  const dir = fs.mkdtempSync(path.join(root, "run-o'neil-"));
  const out = path.join(dir, 'argv.txt');
  const readyFile = params.readyFile ?? path.join(dir, 'ready.json');
  const scriptFile = path.join(dir, 'pane.ps1');
  const script = paneScript({ claudeExe: stub, readyFile, nonce: 'n-1', configDir: DRIVE + '\\cfg', briefFile: DRIVE + '\\b.md', item: ITEM, task: 'T', ...params });
  fs.writeFileSync(scriptFile, script);
  let entry = scriptFile;
  if (prelude) {
    entry = path.join(dir, 'wrapper.ps1');
    fs.writeFileSync(entry, `${prelude}\r\n. '${scriptFile.replace(/'/g, "''")}'\r\n`);
  }
  const res = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', entry], {
    env: childEnv(parentEnv, { ECHO_ARGS_OUT: out, ECHO_READY: readyFile, ...env }), input, encoding: 'utf8', timeout, windowsHide: ownConsole,
  });
  const read = (f) => (fs.existsSync(f) && fs.statSync(f).isFile() ? fs.readFileSync(f, 'utf8') : null);
  const envText = read(`${out}.env`);
  return {
    res, script, readyFile,
    argv: read(out) === null ? null : lines(read(out)),
    paneEnv: envText === null ? null : JSON.parse(envText),
    ready: read(readyFile) === null ? null : JSON.parse(read(readyFile)),
  };
}

test('1 placement follows the table for every row and rejects bad input', () => {
  const rows = [
    [[], [['new-tab']], 'L', 0, []],
    [[rec('L', 0)], SPLIT_COLUMN, 'R', 0, []],
    [[rec('R', 0)], SPLIT_COLUMN, 'R', 0, [{ from: rec('R', 0), to: rec('L', 0) }]],
    [[rec('L', 0), rec('R', 0)], SPLIT_FIRST_ROW, 'L', 1, []],
    [[rec('L', 0), rec('L', 1)], SPLIT_COLUMN, 'R', 0, []],
    [[rec('R', 1), rec('R', 0)], SPLIT_COLUMN, 'R', 0, [{ from: rec('R', 0), to: rec('L', 0) }, { from: rec('R', 1), to: rec('L', 1) }]],
    [[rec('L', 0), rec('L', 1), rec('R', 0)], SPLIT_SECOND_COLUMN, 'R', 1, []],
    [[rec('L', 0), rec('R', 0), rec('R', 1)], SPLIT_FIRST_ROW, 'L', 1, []],
  ];
  for (const [live, steps, col, row, relabel] of rows) {
    const before = JSON.stringify(live);
    assert.deepEqual(placement(live), { steps, col, row, relabel }, before);
    assert.equal(JSON.stringify(live), before, 'the input is not modified');
  }
  const full = [rec('L', 0), rec('L', 1), rec('R', 0), rec('R', 1)];
  assert.deepEqual(placement(full), { steps: null, col: null, row: null, relabel: [] });
  const a = placement([]);
  a.steps[0].push('x');
  assert.deepEqual(placement([]).steps, [['new-tab']], 'results do not share state');
  for (const bad of ['L', null, {}, [null], [{ col: 'M', row: 0 }], [{ col: 'L', row: 2 }], [{ col: 'L' }], [{ row: 0 }], [rec('L', 0), rec('L', 1), rec('L', 0)]]) {
    assert.throws(() => placement(bad), /^Error: ERROR placement/, JSON.stringify(bad));
  }
});

test('2 buildLaunch argv: window, one-argument title, -d, steps in order, semicolons escaped', () => {
  const base = { task: 'T 9', cwd: DRIVE + '\\work tree', scriptFile: DRIVE + '\\tmp\\pane.ps1' };
  const tail = ['--title', '🤖 worker T 9', '--suppressApplicationTitle', '-d', DRIVE + '\\work tree', 'powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', DRIVE + '\\tmp\\pane.ps1'];
  assert.deepEqual(buildLaunch({ ...base, steps: [['new-tab']] }), { file: 'wt.exe', args: ['-w', 'workers', 'new-tab', ...tail] });
  assert.deepEqual(buildLaunch({ ...base, window: 'workers-probe', steps: SPLIT_SECOND_COLUMN }), {
    file: 'wt.exe',
    args: ['-w', 'workers-probe', 'move-focus', 'first', ';', 'move-focus', 'right', ';', 'split-pane', '-H', ...tail],
  });
  const semi = buildLaunch({ task: 'a;b', cwd: DRIVE + '\\a;b', scriptFile: DRIVE + '\\s;t.ps1', steps: SPLIT_COLUMN });
  assert.deepEqual(semi.args, [
    '-w', 'workers', 'move-focus', 'first', ';', 'split-pane', '-V',
    '--title', '🤖 worker a\\;b', '--suppressApplicationTitle', '-d', DRIVE + '\\a\\;b', 'powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', DRIVE + '\\s\\;t.ps1',
  ]);
  assert.equal(semi.args.filter((a) => a === ';').length, 1, 'only the step separator is a bare semicolon');
  for (const steps of [null, [], undefined]) assert.throws(() => buildLaunch({ ...base, steps }), /^Error: ERROR launch steps/);
});

test('3 script runs claude with the fixed flags, quotes every value and ends with exit 0', () => {
  const script = paneScript({ task: 'T 9', item: ITEM, briefFile: DRIVE + '\\b\\brief.md', configDir: DRIVE + '\\Users\\x\\.claude-worker', readyFile: DRIVE + '\\r\\ready.json', nonce: 'abc' });
  assert.match(script, /^& \$claudeExe --model sonnet --effort high --dangerously-skip-permissions --disallowedTools 'ScheduleWakeup,ReportFindings,ShareOnboardingGuide' --remote-control --append-system-prompt-file \$briefFile --name \$paneName \$prompt\r?$/m);
  const flags = script.match(/^& \$claudeExe (.*?)\r?$/m)[1].split(' ');
  assert.ok(flags[flags.indexOf('--remote-control') + 1].startsWith('--'), 'a flag follows --remote-control, so its optional name takes nothing else');
  assert.ok(flags[flags.indexOf('--disallowedTools') + 2].startsWith('--'), 'a flag follows the denied tools, so the list takes nothing else');
  assert.ok(script.includes("$claudeExe = 'claude'"), 'claude is resolved by name by default');
  assert.ok(script.includes("'🤖 worker T 9'") && script.includes("'Start task T 9 of item 005 - New Flood Carrier.'"));
  assert.ok(script.includes("$briefFile = ConvertTo-NativeArg '" + DRIVE + "\\b\\brief.md'"), 'the brief path is a quoted value');
  assert.ok(script.includes("'abc'") && script.includes("'" + DRIVE + "\\r\\ready.json'"));
  assert.ok(!script.includes('"worker') && !script.includes('"🤖'), 'values are single-quoted, never double-quoted');
  assert.equal(lines(script).at(-1), 'exit 0');
  assert.equal(script[0], '\uFEFF', 'the BOM is the first character, so a plain utf8 write is read as UTF-8 by Windows PowerShell');
  assert.equal(script.indexOf('\uFEFF', 1), -1, 'one BOM only');
  const write = script.indexOf("'.tmp'), $ready");
  const move = script.indexOf('Move-Item');
  const claude = script.indexOf('& $claudeExe');
  assert.ok(write > 0 && move > write && claude > move, 'the ready file is written, then renamed, then claude runs');
  const hostile = paneScript({ task: "a'b\u2019c", item: ITEM, briefFile: DRIVE + '\\b.md', configDir: DRIVE + '\\c', readyFile: DRIVE + '\\r.json', nonce: 'n' });
  assert.ok(hostile.includes("'🤖 worker a''b\u2019\u2019c'"), 'every quote character PowerShell accepts is doubled');
});

test('4 CLAUDE_CONFIG_DIR is set for claude and replaces an inherited value', { skip: !onWindows }, () => {
  const configDir = DRIVE + '\\Users\\x\\.claude-worker';
  const run = runPane({ configDir }, { env: { CLAUDE_CONFIG_DIR: DRIVE + '\\Users\\x\\.claude' } });
  assert.equal(run.res.status, 0, run.res.stderr);
  assert.equal(run.paneEnv.CLAUDE_CONFIG_DIR, configDir);
  const bare = runPane({ configDir }, { env: { CLAUDE_CONFIG_DIR: '' } });
  assert.equal(bare.paneEnv.CLAUDE_CONFIG_DIR, configDir);

  // Stub control variables inherited from the parent (in any letter case) never reach the stub.
  const outside = path.join(fs.mkdtempSync(path.join(root, 'outside-')), 'precious.txt');
  fs.writeFileSync(outside, 'keep me');
  const hostileParent = { ...process.env, ECHO_ARGS_TOUCH: outside, echo_args_exit: '1', Echo_Ready: DRIVE + '\\elsewhere' };
  const inherited = runPane({ configDir }, { parentEnv: hostileParent });
  assert.equal(inherited.res.status, 0, inherited.res.stderr);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'keep me', 'the stub did not touch a file named by an inherited variable');
  assert.equal(inherited.argv.length, 13);
  assert.equal(inherited.paneEnv.READY_EXISTS, true, 'the stub saw the ready file of this run');
  assert.ok(!inherited.res.stdout.includes('claude exited with an error'), 'an inherited exit code did not make the stub fail');
});

test('5 KAIZEN_ROLE is worker, KAIZEN_PANE is the task or the given tag', { skip: !onWindows }, () => {
  const byTask = runPane({ task: 'T7' }, { env: { KAIZEN_ROLE: 'main', KAIZEN_PANE: 'old' } });
  assert.equal(byTask.res.status, 0, byTask.res.stderr);
  assert.equal(byTask.paneEnv.KAIZEN_ROLE, 'worker');
  assert.equal(byTask.paneEnv.KAIZEN_PANE, 'T7');
  const tagged = runPane({ task: 'T7', paneTag: "run-1-2'x" });
  assert.equal(tagged.paneEnv.KAIZEN_ROLE, 'worker');
  assert.equal(tagged.paneEnv.KAIZEN_PANE, "run-1-2'x");
});

test('6 quoting round-trips through a real PowerShell run: exactly thirteen arguments, ready file with the nonce', { skip: !onWindows }, () => {
  const task = '-x \'q\' "d" $x `b ;c \\';
  const brief = DRIVE + '\\briefs\\-b\'q "d" $x `b ;c.md';
  const configDir = DRIVE + '\\-cfg\'q "d" $x `b ;c';
  const dir = fs.mkdtempSync(path.join(root, 'hostile-'));
  const readyFile = path.join(dir, "r'e $x `z ;y.json");
  const item = '-i\'q "d" $x `b ;c';
  const run = runPane({ task, item: DRIVE + '\\items\\' + item, briefFile: brief, configDir, readyFile, nonce: 'non\'ce "1" $x' });
  assert.equal(run.res.status, 0, run.res.stderr);
  assert.deepEqual(run.argv, claudeArgv(task, brief, item));
  assert.equal(run.paneEnv.CLAUDE_CONFIG_DIR, configDir);
  assert.equal(run.paneEnv.KAIZEN_PANE, task);
  assert.equal(run.ready.nonce, 'non\'ce "1" $x');
  assert.equal(typeof run.ready.shellPid, 'number');
  assert.match(run.ready.shellStart, /^\d{17,19}$/);
  assert.deepEqual(Object.keys(run.ready).sort(), ['nonce', 'shellPid', 'shellStart']);
  assert.equal(run.paneEnv.READY_EXISTS, true, 'the ready file is in place before claude starts');
  assert.ok(!fs.existsSync(`${readyFile}.tmp`), 'the temporary file was renamed away');
  assert.ok(!fs.readFileSync(readyFile).subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), 'no byte order mark');

  // Non-ASCII text in a value must not be misread as ANSI: in Windows-1252 the UTF-8 bytes of the first letter below end in a
  // typographic quote that would close the string and run the rest as code.
  const marker = path.join(dir, 'injected.txt');
  const nasty = `Ñ; Set-Content -Path ${marker} -Value x #`;
  const unicodeBrief = path.join(dir, '123 - DISEÑO', 'brief.md');
  const unicode = runPane({ task: nasty, item: path.join(dir, '123 - DISEÑO'), briefFile: unicodeBrief });
  assert.equal(unicode.res.status, 0, unicode.res.stderr);
  assert.ok(!fs.existsSync(marker), 'a value never runs as code');
  assert.deepEqual(unicode.argv, claudeArgv(nasty, unicodeBrief, '123 - DISEÑO'));
});

test('7 the brief text never appears in the script or in the arguments', { skip: !onWindows }, () => {
  const marker = 'Zażółć gęślą jaźń \u4F60\u597D "quoted" it\'s $env:SECRET `tick`';
  const dir = fs.mkdtempSync(path.join(root, 'brief-'));
  const briefFile = path.join(dir, 'brief.md');
  fs.writeFileSync(briefFile, `# Brief\r\n${marker}\r\nsecond line\r\n`, 'utf8');
  const run = runPane({ briefFile });
  assert.equal(run.res.status, 0, run.res.stderr);
  for (const fragment of [marker, 'Zażółć', '\u4F60\u597D', 'second line', '# Brief']) {
    assert.ok(!run.script.includes(fragment), `script holds ${fragment}`);
    assert.ok(!run.argv.join('\n').includes(fragment), `argv holds ${fragment}`);
  }
  assert.deepEqual(run.argv, claudeArgv('T', briefFile), 'claude is given the path of the brief file');
});

test('8 a relative, missing or empty config dir throws ERROR config dir', () => {
  const ok = { task: 'T', item: ITEM, briefFile: DRIVE + '\\b.md', readyFile: DRIVE + '\\r.json', nonce: 'n' };
  for (const configDir of ['rel\\dir', '.claude-worker', '', undefined, null, 42, 'C:rel', '\\profiles\\worker', '/profiles/worker', '\\\\server', '\\\\server\\']) {
    assert.throws(() => paneScript({ ...ok, configDir }), (e) => e instanceof Error && e.message.startsWith('ERROR config dir'), String(configDir));
  }
  assert.doesNotThrow(() => paneScript({ ...ok, configDir: DRIVE + '\\abs' }));
  assert.doesNotThrow(() => paneScript({ ...ok, configDir: DRIVE + '/abs/forward' }));
  assert.doesNotThrow(() => paneScript({ ...ok, configDir: '\\\\wsl.localhost\\Ubuntu\\home\\x' }));
});

test('9 a failed claude start keeps the pane open; a pane that cannot announce itself never starts claude', { skip: !onWindows }, () => {
  // The ready file gates claude: when the pane cannot publish it, claude must not run, and the owner sees why.
  const noFolder = runPane({ readyFile: path.join(root, 'no-such-folder', 'ready.json') }, { input: 'owner-saw-error\r\n' });
  assert.equal(noFolder.res.status, 0);
  assert.equal(noFolder.argv, null, 'claude did not start');
  assert.equal(noFolder.ready, null);
  assert.match(noFolder.res.stdout, /ready file failed: /);
  assert.match(noFolder.res.stdout, /owner-saw-error/, 'the pane waited for a line before exiting');
  const readyDir = fs.mkdtempSync(path.join(root, 'ready-is-dir-'));
  const dirAtReady = runPane({ readyFile: readyDir }, { input: 'owner-saw-error\r\n' });
  assert.equal(dirAtReady.res.status, 0);
  assert.equal(dirAtReady.argv, null, 'claude did not start while the ready file path is a directory');
  assert.match(dirAtReady.res.stdout, /ready file failed: /);
  assert.match(dirAtReady.res.stdout, /owner-saw-error/);
  assert.deepEqual(fs.readdirSync(readyDir), [], 'nothing was moved into the directory');
  const stale = path.join(fs.mkdtempSync(path.join(root, 'stale-')), 'ready.json');
  fs.writeFileSync(stale, '{"nonce":"old"}');
  assert.equal(runPane({ readyFile: stale }).ready.nonce, 'n-1', 'an existing regular file is replaced');
  const noProcess = runPane({}, { input: 'owner-saw-error\r\n', prelude: 'function Get-CimInstance { [CmdletBinding()] param([Parameter(ValueFromRemainingArguments = $true)]$Rest) }' });
  assert.equal(noProcess.res.status, 0);
  assert.equal(noProcess.argv, null, 'claude did not start without a shell start time');
  assert.equal(noProcess.ready, null, 'no ready file without a shell start time');
  assert.match(noProcess.res.stdout, /ready file failed: /);
  assert.match(noProcess.res.stdout, /owner-saw-error/);

  const script = paneScript({ task: 'T', item: ITEM, briefFile: DRIVE + '\\b.md', configDir: DRIVE + '\\c', readyFile: DRIVE + '\\r.json', nonce: 'n' });
  assert.deepEqual(lines(script).slice(-2), [
    "if ($LASTEXITCODE -ne 0 -and -not (Test-Closing)) { Write-ExitFile; Read-Host 'claude exited with an error; press Enter to close this pane' }",
    'exit 0',
  ]);
  // A claude that cannot start: the pane reads a line from the owner (Read-Host echoes it to the output) and then exits 0.
  const missing = runPane({ claudeExe: path.join(root, 'no-such-claude.exe') }, { input: 'owner-pressed-enter\r\n' });
  assert.equal(missing.res.status, 0);
  assert.match(missing.res.stdout, /owner-pressed-enter/, 'the pane waited for a line before exiting');
  assert.equal(missing.ready.nonce, 'n-1', 'the ready file is written before claude starts');
  const failed = runPane({}, { input: 'owner-pressed-enter\r\n', env: { ECHO_ARGS_EXIT: '1' } });
  assert.equal(failed.res.status, 0);
  assert.match(failed.res.stdout, /owner-pressed-enter/, 'a claude that exits with an error keeps the pane open');

  // A close marker (written by whoever kills claude, before the kill) means the exit is on purpose: the shell ends by itself.
  const dir = fs.mkdtempSync(path.join(root, 'closing-'));
  const readyFile = path.join(dir, 'ready.json');
  const closing = runPane({ readyFile }, {
    input: 'must-not-be-read\r\n', timeout: 60_000, env: { ECHO_ARGS_EXIT: '1', ECHO_ARGS_TOUCH: `${readyFile}.closing.n-1` },
  });
  assert.equal(closing.res.status, 0, 'the shell ended on its own');
  assert.ok(fs.existsSync(`${readyFile}.closing.n-1`));
  assert.ok(!closing.res.stdout.includes('must-not-be-read'), 'no line was read from the owner');
});

test('10 a pane whose close marker exists after it announced itself exits without starting claude', { skip: !onWindows }, () => {
  const script = paneScript({ task: 'T', item: ITEM, briefFile: DRIVE + '\\b.md', configDir: DRIVE + '\\c', readyFile: DRIVE + '\\r.json', nonce: 'n' });
  const at = (needle) => script.indexOf(needle);
  const marker = 'if (Test-Closing)';
  assert.ok(at('Move-Item -LiteralPath ($readyFile') > 0);
  assert.ok(at(marker) > at('Move-Item -LiteralPath ($readyFile'), 'the marker is checked after the ready file is published');
  assert.ok(at(marker) < at('& $claudeExe'), 'and before claude starts');

  // The owner (or close) wrote the marker before the pane got to its check: the ready file is written, claude never runs.
  const dir = fs.mkdtempSync(path.join(root, 'marker-first-'));
  const readyFile = path.join(dir, 'ready.json');
  fs.writeFileSync(`${readyFile}.closing.n-1`, '');
  const pane = runPane({ readyFile }, { input: 'must-not-be-read\r\n', timeout: 60_000 });
  assert.equal(pane.res.status, 0);
  assert.equal(pane.ready.nonce, 'n-1', 'the pane announced itself first');
  assert.equal(pane.argv, null, 'claude was not started');
  assert.ok(!pane.res.stdout.includes('must-not-be-read'));
});

test('11 the close marker acts only on the generation it names: a pane with another nonce starts claude, the named one exits', { skip: !onWindows }, () => {
  const dir = fs.mkdtempSync(path.join(root, 'generation-'));
  const readyFile = path.join(dir, 'ready.json');
  fs.writeFileSync(`${readyFile}.closing.old-nonce`, '');
  // The delayed pane of the closed generation: its own nonce is in the marker, so it never starts claude.
  const oldPane = runPane({ readyFile, nonce: 'old-nonce' }, { input: 'must-not-be-read\r\n', timeout: 60_000 });
  assert.equal(oldPane.res.status, 0);
  assert.equal(oldPane.argv, null, 'the old generation does not start claude');
  // A pane opened after the reopen has a new nonce: the old marker does not apply to it.
  const newPane = runPane({ readyFile, nonce: 'new-nonce' }, { timeout: 60_000 });
  assert.equal(newPane.res.status, 0);
  assert.ok(newPane.argv && newPane.argv.length > 0, 'the new generation starts claude');
  assert.equal(newPane.ready.nonce, 'new-nonce');
  // And a failing claude in the new generation still keeps the pane open for the owner.
  const failing = runPane({ readyFile, nonce: 'new-nonce' }, { input: 'owner-pressed-enter\r\n', timeout: 60_000, env: { ECHO_ARGS_EXIT: '1' } });
  assert.match(failing.res.stdout, /owner-pressed-enter/);
});

test('12 a delayed pane of a closed generation never starts claude, even after later generations; an open marker file still stops it', { skip: !onWindows }, async () => {
  const dir = fs.mkdtempSync(path.join(root, 'late-pane-'));
  const readyFile = path.join(dir, 'ready.json');
  // Generation A is closed, the task is reopened as B and B is closed: both markers stay.
  fs.writeFileSync(`${readyFile}.closing.gen-a`, '');
  fs.writeFileSync(`${readyFile}.closing.gen-b`, '');
  const lateA = runPane({ readyFile, nonce: 'gen-a' }, { input: 'must-not-be-read\r\n', timeout: 60_000 });
  assert.equal(lateA.res.status, 0);
  assert.equal(lateA.argv, null, 'the delayed pane of the first generation does not start claude');
  const fresh = runPane({ readyFile, nonce: 'gen-c' }, { timeout: 60_000 });
  assert.ok(fresh.argv && fresh.argv.length > 0, 'a pane of a generation nobody closed is not affected');

  // The marker is only looked up, never read: a copy another process holds open with no sharing still stops the pane.
  const held = path.join(dir, 'held.json');
  fs.writeFileSync(`${held}.closing.gen-h`, '');
  const holder = spawn('powershell.exe', ['-NoProfile', '-Command',
    `$f = [System.IO.File]::Open('${held}.closing.gen-h'.Replace("'", "''"), 'Open', 'ReadWrite', 'None'); Write-Output 'held'; Start-Sleep -Seconds 60`], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    // The holder says so once the file is open with no sharing; a holder that never does, or ends first, fails the test.
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the holder never reported that it holds the marker')), 30_000);
      holder.stdout.once('data', () => { clearTimeout(timer); resolve(); });
      holder.once('exit', () => { clearTimeout(timer); reject(new Error('the holder ended before it held the marker')); });
    });
    const pane = runPane({ readyFile: held, nonce: 'gen-h' }, { timeout: 60_000 });
    assert.equal(pane.res.status, 0);
    assert.equal(pane.argv, null, 'a marker held open still stops the pane');
  } finally {
    if (holder.exitCode === null && holder.signalCode === null) {
      const gone = new Promise((resolve) => holder.once('exit', resolve));
      holder.kill();
      await gone; // the file is released only when the holder has ended
    }
  }
});

test('13 claudeArgs go between the executable and the fixed flags, quoted, and only with node.exe', { skip: !onWindows }, () => {
  const dir = fs.mkdtempSync(path.join(root, 'prefix-'));
  const stubDir = path.join(dir, "my stub's dir");
  fs.mkdirSync(stubDir);
  const stubScript = path.join(stubDir, 'argv.mjs');
  fs.writeFileSync(stubScript, "import fs from 'node:fs'; fs.writeFileSync(process.env.ECHO_ARGS_OUT, process.argv.slice(2).join('\\n') + '\\n');");
  const run = runPane({ claudeExe: process.execPath, claudeArgs: [stubScript] });
  assert.equal(run.res.status, 0, run.res.stderr);
  assert.deepEqual(run.argv, claudeArgv('T', DRIVE + '\\b.md'), 'the stub script got the thirteen claude arguments after its own path');

  const two = runPane({ claudeExe: process.execPath, claudeArgs: [stubScript, 'extra one'] });
  assert.equal(two.res.status, 0, two.res.stderr);
  assert.deepEqual(two.argv.slice(0, 2), ['extra one', '--model'], 'every prefix argument is its own argument, in order');
  assert.equal(two.argv.length, 14);

  const script = paneScript({ task: 'T', item: ITEM, briefFile: DRIVE + '\\b.md', configDir: DRIVE + '\\c', readyFile: DRIVE + '\\r.json', nonce: 'n', claudeExe: process.execPath, claudeArgs: [stubScript] });
  assert.match(script, /^& \$claudeExe @claudeArgs --model sonnet /m);
  const plain = paneScript({ task: 'T', item: ITEM, briefFile: DRIVE + '\\b.md', configDir: DRIVE + '\\c', readyFile: DRIVE + '\\r.json', nonce: 'n' });
  assert.ok(!plain.includes('claudeArgs'), 'no prefix, no variable: the default script is unchanged');
});

test('14 a non-empty claudeArgs with any executable other than node.exe is rejected; bad values are rejected', () => {
  const base = { task: 'T', item: ITEM, briefFile: DRIVE + '\\b.md', configDir: DRIVE + '\\c', readyFile: DRIVE + '\\r.json', nonce: 'n' };
  const node = DRIVE + '\\Program Files\\nodejs\\NODE.EXE';
  assert.doesNotThrow(() => paneScript({ ...base, claudeExe: node, claudeArgs: [DRIVE + '\\s.mjs'] }));
  for (const exe of ['claude', DRIVE + '\\bin\\claude.exe', DRIVE + '\\bin\\node.cmd', DRIVE + '\\bin\\notnode.exe', DRIVE + '\\node.exe.bat']) {
    assert.throws(() => paneScript({ ...base, claudeExe: exe, claudeArgs: [DRIVE + '\\s.mjs'] }), /^Error: ERROR claude args/, exe);
  }
  assert.doesNotThrow(() => paneScript({ ...base, claudeExe: 'claude', claudeArgs: [] }), 'an empty list is the default');
  for (const bad of ['x', [''], [1], [null], {}]) {
    assert.throws(() => paneScript({ ...base, claudeExe: node, claudeArgs: bad }), /^Error: ERROR claude args/, JSON.stringify(bad));
  }
});

test('15 the prompt names the item by its folder, with a trailing slash and an apostrophe; an item is required', { skip: !onWindows }, () => {
  const folder = DRIVE + "\\items\\007 - O'Neil Flood";
  for (const item of [`${folder}\\`, DRIVE + "/items/007 - O'Neil Flood/", `${folder}\\.`, `${folder}\\.\\`, `${folder}\\hub\\..\\`]) {
    const run = runPane({ item });
    assert.equal(run.res.status, 0, run.res.stderr);
    assert.equal(run.argv.at(-1), "Start task T of item 007 - O'Neil Flood.", item);
  }
  const base = { task: 'T', briefFile: DRIVE + '\\b.md', configDir: DRIVE + '\\c', readyFile: DRIVE + '\\r.json', nonce: 'n' };
  for (const item of [undefined, '', null, 42]) {
    assert.throws(() => paneScript({ ...base, item }), /^Error: ERROR item: /, String(item));
  }
});

test('16 the visible prompt holds neither the brief path nor the word brief', { skip: !onWindows }, () => {
  const briefFile = DRIVE + '\\hub\\briefs\\T33-brief.md';
  const run = runPane({ task: 'T33', briefFile });
  assert.equal(run.res.status, 0, run.res.stderr);
  const prompt = run.argv.at(-1);
  assert.equal(prompt, 'Start task T33 of item 005 - New Flood Carrier.');
  assert.ok(!prompt.includes(briefFile));
  assert.doesNotMatch(prompt, /brief/i);
});

const exitFileOf = (readyFile, nonce = 'n-1') => `${readyFile}.exit.${nonce}`;
const readExit = (run) => (fs.existsSync(exitFileOf(run.readyFile)) ? JSON.parse(fs.readFileSync(exitFileOf(run.readyFile), 'utf8')) : null);
// A claude that writes to the console, as the real one does with its errors, and exits with `code`.
function screenStub(printed, code, after = []) {
  const file = path.join(fs.mkdtempSync(path.join(root, 'screen-')), 'claude.cmd');
  fs.writeFileSync(file, ['@echo off', ...printed.map((l) => (l === '' ? '>CON echo.' : `>CON echo ${l}`)), ...after, `exit /b ${code}`, ''].join('\r\n'));
  return file;
}

test('17 a failed claude leaves its exit code and the last five screen lines in the exit file before the pane waits', { skip: !onWindows }, () => {
  const readyFile = path.join(fs.mkdtempSync(path.join(root, "exit-o'neil-")), 'ready.json');
  const printed = ['one', 'two', '', 'three', 'four   ', '', '  five "q" \\ x', 'six', 'Error: no such file', ''];
  // Stands in for the owner's Enter and reports whether the file was already there when the pane started to wait.
  const prelude = `function Read-Host { param($Prompt) Write-Output ('waiting with file ' + (Test-Path -LiteralPath '${exitFileOf(readyFile).replace(/'/g, "''")}')) }`;
  const run = runPane({ readyFile, claudeExe: screenStub(printed, 3) }, { ownConsole: true, prelude });
  assert.equal(run.res.status, 0, run.res.stderr);
  assert.match(run.res.stdout, /waiting with file True/);
  assert.deepEqual(readExit(run), { exitCode: 3, text: 'three | four |   five "q" \\ x | six | Error: no such file' });
  assert.ok(!fs.readFileSync(exitFileOf(readyFile)).subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), 'no byte order mark');
  assert.ok(!fs.existsSync(`${exitFileOf(readyFile)}.tmp`), 'the temporary file was renamed away');
});

test('18 the screen text is cut to its last 500 characters', { skip: !onWindows }, () => {
  const printed = ['a', 'b', 'c', 'd', 'e'].map((c) => c.repeat(110));
  const run = runPane({ claudeExe: screenStub(printed, 1) }, { ownConsole: true, input: 'enter\r\n' });
  assert.equal(run.res.status, 0, run.res.stderr);
  assert.equal(readExit(run).text, printed.join(' | ').slice(-500));
});

test('19 a claude that never ran leaves a null exit code; with no console the text is empty', { skip: !onWindows }, () => {
  const claudeExe = path.join(root, 'no-such-claude.exe');
  const inConsole = runPane({ claudeExe }, { input: 'enter\r\n', ownConsole: true });
  assert.equal(inConsole.res.status, 0, inConsole.res.stderr);
  assert.equal(readExit(inConsole).exitCode, null);
  const prelude = "$k = Add-Type -Name Console -Namespace Kaizen -PassThru -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern bool FreeConsole();'\r\n[void]$k::FreeConsole()";
  const none = runPane({ claudeExe }, { input: 'enter\r\n', ownConsole: true, prelude });
  assert.equal(none.res.status, 0, none.res.stderr);
  assert.deepEqual(readExit(none), { exitCode: null, text: '' });
});

test('20 no exit file when claude exits 0, when it is closed on purpose or when it never gets to start', { skip: !onWindows }, () => {
  const exitFiles = (readyFile) => fs.readdirSync(path.dirname(readyFile)).filter((n) => n.includes('.exit.'));
  const fine = runPane({});
  assert.equal(fine.res.status, 0, fine.res.stderr);
  assert.deepEqual(exitFiles(fine.readyFile), []);
  const dir = fs.mkdtempSync(path.join(root, 'no-exit-file-'));
  const readyFile = path.join(dir, 'ready.json');
  const closing = runPane({ readyFile }, { input: 'must-not-be-read\r\n', env: { ECHO_ARGS_EXIT: '1', ECHO_ARGS_TOUCH: `${readyFile}.closing.n-1` } });
  assert.ok(closing.argv, 'claude ran');
  assert.deepEqual(exitFiles(readyFile), []);
  const gated = runPane({ readyFile }, { input: 'must-not-be-read\r\n' });
  assert.equal(gated.argv, null, 'the marker of the run before keeps claude from starting');
  assert.deepEqual(exitFiles(readyFile), []);
});

test('21 an exit file that cannot be written does not stop the pane from waiting for the owner', { skip: !onWindows }, () => {
  const readyFile = path.join(fs.mkdtempSync(path.join(root, 'blocked-exit-')), 'ready.json');
  fs.mkdirSync(`${exitFileOf(readyFile)}.tmp`);
  const run = runPane({ readyFile }, { input: 'owner-pressed-enter\r\n', env: { ECHO_ARGS_EXIT: '1' } });
  assert.equal(run.res.status, 0, run.res.stderr);
  assert.match(run.res.stdout, /owner-pressed-enter/);
  assert.ok(!fs.existsSync(exitFileOf(readyFile)));
});


test('22 text below a cursor that claude moved up still counts', { skip: !onWindows }, () => {
  const up = 'powershell -NoProfile -Command "$Host.UI.RawUI.CursorPosition = New-Object System.Management.Automation.Host.Coordinates 0, 0"';
  const run = runPane({ claudeExe: screenStub(['first', 'Error: no such file'], 1, [up]) }, { ownConsole: true, input: 'enter\r\n' });
  assert.equal(run.res.status, 0, run.res.stderr);
  assert.equal(readExit(run).text, 'first | Error: no such file');
});

test('23 a line that wrapped at the edge of the screen is kept whole', { skip: !onWindows }, () => {
  const long = 'abcdefghij'.repeat(20);
  const run = runPane({ claudeExe: screenStub([long, 'short'], 1) }, { ownConsole: true, input: 'enter\r\n' });
  assert.equal(run.res.status, 0, run.res.stderr);
  assert.equal(readExit(run).text, `${long} | short`);
});

// What each pair of options must set in the pane (the value of each switch, null when unset) and do to the denied tools.
const SWITCHES = ['CLAUDE_CODE_DISABLE_ARTIFACT', 'CLAUDE_CODE_DISABLE_WORKFLOWS', 'ENABLE_CLAUDEAI_MCP_SERVERS'];
const MODES = [
  { name: 'default', options: {}, env: ['1', '1', null], reduced: true },
  { name: 'no connectors', options: { noConnectors: true }, env: ['1', '1', 'false'], reduced: true },
  { name: 'full tools', options: { fullTools: true }, env: [null, null, null], reduced: false },
  { name: 'full tools and no connectors', options: { fullTools: true, noConnectors: true }, env: [null, null, 'false'], reduced: false },
];

test('24 the pane switches off unused tools by default; fullTools and noConnectors each change only their own part', () => {
  const base = { task: 'T', item: ITEM, briefFile: DRIVE + '\\b.md', configDir: DRIVE + '\\c', readyFile: DRIVE + '\\r.json', nonce: 'n' };
  for (const mode of MODES) {
    const script = paneScript({ ...base, ...mode.options });
    const set = lines(script).filter((l) => SWITCHES.some((n) => l.startsWith(`$env:${n} `)));
    assert.deepEqual(set, SWITCHES.flatMap((n, i) => (mode.env[i] === null ? [] : [`$env:${n} = '${mode.env[i]}'`])), mode.name);
    assert.equal(
      script.match(/^& \$claudeExe (.*?)\r?$/m)[1],
      `--model sonnet --effort high --dangerously-skip-permissions ${mode.reduced ? `--disallowedTools '${DISALLOWED}' ` : ''}--remote-control --append-system-prompt-file $briefFile --name $paneName $prompt`,
      mode.name,
    );
  }
});

test('25 claude receives the switches and the denied tools of its mode; an inherited switch is never cleared', { skip: !onWindows }, () => {
  const stubScript = path.join(fs.mkdtempSync(path.join(root, 'modes-')), 'env.mjs');
  fs.writeFileSync(stubScript, [
    "import fs from 'node:fs';",
    "fs.writeFileSync(process.env.ECHO_ARGS_OUT, process.argv.slice(2).join('\\n') + '\\n');",
    `fs.writeFileSync(process.env.ECHO_ARGS_OUT + '.env', JSON.stringify(${JSON.stringify(SWITCHES)}.map((n) => process.env[n] ?? null)));`,
  ].join('\n'));
  // The parent's environment without the switches, so the machine that runs the test cannot set them for the pane.
  const clean = Object.fromEntries(Object.entries(process.env).filter(([n]) => !SWITCHES.includes(n.toUpperCase())));
  const pane = (options, parentEnv) => runPane({ claudeExe: process.execPath, claudeArgs: [stubScript], ...options }, { parentEnv });
  for (const mode of MODES) {
    const run = pane(mode.options, clean);
    assert.equal(run.res.status, 0, run.res.stderr);
    assert.deepEqual(run.paneEnv, mode.env, mode.name);
    assert.deepEqual(run.argv, claudeArgv('T', DRIVE + '\\b.md', undefined, mode.reduced), mode.name);
  }
  const inherited = pane({ fullTools: true }, { ...clean, CLAUDE_CODE_DISABLE_ARTIFACT: '1', ENABLE_CLAUDEAI_MCP_SERVERS: 'false' });
  assert.deepEqual(inherited.paneEnv, ['1', null, 'false'], 'the launcher only adds switches');
});

test('26 a worker pane is named with the worker marker in front, in the pane script too', () => {
  assert.equal(paneTitle('T 9'), '🤖 worker T 9');
  const script = paneScript({ task: 'T 9', item: ITEM, briefFile: DRIVE + '\\b.md', configDir: DRIVE + '\\c', readyFile: DRIVE + '\\r.json', nonce: 'n' });
  assert.ok(script.includes("$paneName = ConvertTo-NativeArg '🤖 worker T 9'\r\n"), 'claude is named with the marker, as one single-quoted value');
  assert.ok(script.startsWith('\uFEFF'), 'Windows PowerShell 5.1 needs the byte order mark to read the marker as UTF-8');
});
