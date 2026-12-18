import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { placement, buildLaunch, paneScript } from './launch.mjs';

const stub = fileURLToPath(new URL('./fixtures/echo-args.cmd', import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-launch-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const onWindows = process.platform === 'win32';

const rec = (col, row) => ({ col, row });
const SPLIT_COLUMN = [['move-focus', 'first'], ['split-pane', '-V']];
const SPLIT_FIRST_ROW = [['move-focus', 'first'], ['split-pane', '-H']];
const SPLIT_SECOND_COLUMN = [['move-focus', 'first'], ['move-focus', 'right'], ['split-pane', '-H']];
const lines = (text) => text.split(/\r?\n/).filter((l) => l !== '');

// Writes the script to a fresh folder, runs it in a real Windows PowerShell and returns what the stub received.
function runPane(params, { env = {}, input } = {}) {
  const dir = fs.mkdtempSync(path.join(root, 'run-'));
  const out = path.join(dir, 'argv.txt');
  const readyFile = params.readyFile ?? path.join(dir, 'ready.json');
  const scriptFile = path.join(dir, 'pane.ps1');
  const script = paneScript({ claudeExe: stub, readyFile, nonce: 'n-1', configDir: 'C:\\cfg', briefFile: 'C:\\b.md', task: 'T', ...params });
  fs.writeFileSync(scriptFile, script);
  const res = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptFile], {
    env: { ...process.env, ECHO_ARGS_OUT: out, ...env }, input, encoding: 'utf8', timeout: 90_000,
  });
  const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null);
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
  const base = { task: 'T 9', cwd: 'C:\\work tree', scriptFile: 'C:\\tmp\\pane.ps1' };
  const tail = ['--title', 'worker T 9', '-d', 'C:\\work tree', 'powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'C:\\tmp\\pane.ps1'];
  assert.deepEqual(buildLaunch({ ...base, steps: [['new-tab']] }), { file: 'wt.exe', args: ['-w', 'workers', 'new-tab', ...tail] });
  assert.deepEqual(buildLaunch({ ...base, window: 'workers-probe', steps: SPLIT_SECOND_COLUMN }), {
    file: 'wt.exe',
    args: ['-w', 'workers-probe', 'move-focus', 'first', ';', 'move-focus', 'right', ';', 'split-pane', '-H', ...tail],
  });
  const semi = buildLaunch({ task: 'a;b', cwd: 'C:\\a;b', scriptFile: 'C:\\s;t.ps1', steps: SPLIT_COLUMN });
  assert.deepEqual(semi.args, [
    '-w', 'workers', 'move-focus', 'first', ';', 'split-pane', '-V',
    '--title', 'worker a\\;b', '-d', 'C:\\a\\;b', 'powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'C:\\s\\;t.ps1',
  ]);
  assert.equal(semi.args.filter((a) => a === ';').length, 1, 'only the step separator is a bare semicolon');
  for (const steps of [null, [], undefined]) assert.throws(() => buildLaunch({ ...base, steps }), /^Error: ERROR launch steps/);
});

test('3 script runs claude with the fixed flags, quotes every value and ends with exit 0', () => {
  const script = paneScript({ task: 'T 9', briefFile: 'C:\\b\\brief.md', configDir: 'C:\\Users\\x\\.claude-worker', readyFile: 'C:\\r\\ready.json', nonce: 'abc' });
  assert.match(script, /^& \$claudeExe --model sonnet --effort high --dangerously-skip-permissions --name \$paneName \$prompt\r?$/m);
  assert.ok(script.includes("$claudeExe = 'claude'"), 'claude is resolved by name by default');
  assert.ok(script.includes("'worker T 9'") && script.includes("'Read your brief at C:\\b\\brief.md and follow it.'"));
  assert.ok(script.includes("'abc'") && script.includes("'C:\\r\\ready.json'"));
  assert.ok(!script.includes('"worker'), 'values are single-quoted, never double-quoted');
  assert.equal(lines(script).at(-1), 'exit 0');
  const hostile = paneScript({ task: "a'b\u2019c", briefFile: 'C:\\b.md', configDir: 'C:\\c', readyFile: 'C:\\r.json', nonce: 'n' });
  assert.ok(hostile.includes("'worker a''b\u2019\u2019c'"), 'every quote character PowerShell accepts is doubled');
});

test('4 CLAUDE_CONFIG_DIR is set for claude and replaces an inherited value', { skip: !onWindows }, () => {
  const configDir = 'C:\\Users\\x\\.claude-worker';
  const run = runPane({ configDir }, { env: { CLAUDE_CONFIG_DIR: 'C:\\Users\\x\\.claude' } });
  assert.equal(run.res.status, 0, run.res.stderr);
  assert.equal(run.paneEnv.CLAUDE_CONFIG_DIR, configDir);
  const bare = runPane({ configDir }, { env: { CLAUDE_CONFIG_DIR: '' } });
  assert.equal(bare.paneEnv.CLAUDE_CONFIG_DIR, configDir);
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

test('6 quoting round-trips through a real PowerShell run: exactly eight arguments, ready file with the nonce', { skip: !onWindows }, () => {
  const task = '-x \'q\' "d" $x `b ;c \\';
  const brief = 'C:\\briefs\\-b\'q "d" $x `b ;c.md';
  const configDir = 'C:\\-cfg\'q "d" $x `b ;c';
  const dir = fs.mkdtempSync(path.join(root, 'hostile-'));
  const readyFile = path.join(dir, "r'e $x `z ;y.json");
  const run = runPane({ task, briefFile: brief, configDir, readyFile, nonce: 'non\'ce "1" $x' });
  assert.equal(run.res.status, 0, run.res.stderr);
  assert.deepEqual(run.argv, [
    '--model', 'sonnet', '--effort', 'high', '--dangerously-skip-permissions',
    '--name', `worker ${task}`,
    `Read your brief at ${brief} and follow it.`,
  ]);
  assert.equal(run.paneEnv.CLAUDE_CONFIG_DIR, configDir);
  assert.equal(run.paneEnv.KAIZEN_PANE, task);
  assert.equal(run.ready.nonce, 'non\'ce "1" $x');
  assert.equal(typeof run.ready.shellPid, 'number');
  assert.match(run.ready.shellStart, /^\d{17,19}$/);
  assert.deepEqual(Object.keys(run.ready).sort(), ['nonce', 'shellPid', 'shellStart']);
  assert.ok(!fs.existsSync(`${readyFile}.tmp`), 'the temporary file was renamed away');
  assert.ok(!fs.readFileSync(readyFile).subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), 'no byte order mark');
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
  assert.equal(run.argv.at(-1), `Read your brief at ${briefFile} and follow it.`);
});

test('8 a relative, missing or empty config dir throws ERROR config dir', () => {
  const ok = { task: 'T', briefFile: 'C:\\b.md', readyFile: 'C:\\r.json', nonce: 'n' };
  for (const configDir of ['rel\\dir', '.claude-worker', '', undefined, null, 42, 'C:rel']) {
    assert.throws(() => paneScript({ ...ok, configDir }), (e) => e instanceof Error && e.message.startsWith('ERROR config dir'), String(configDir));
  }
  assert.doesNotThrow(() => paneScript({ ...ok, configDir: 'C:\\abs' }));
  assert.doesNotThrow(() => paneScript({ ...ok, configDir: 'C:/abs/forward' }));
  assert.doesNotThrow(() => paneScript({ ...ok, configDir: '\\\\wsl.localhost\\Ubuntu\\home\\x' }));
});

test('9 a failed claude start keeps the pane open: Read-Host before exit 0', { skip: !onWindows }, () => {
  const script = paneScript({ task: 'T', briefFile: 'C:\\b.md', configDir: 'C:\\c', readyFile: 'C:\\r.json', nonce: 'n' });
  assert.deepEqual(lines(script).slice(-2), [
    "if ($LASTEXITCODE -ne 0) { Read-Host 'claude exited with an error; press Enter to close this pane' }",
    'exit 0',
  ]);
  // A claude that cannot start: the pane reads a line from the owner (Read-Host echoes it to the output) and then exits 0.
  const missing = runPane({ claudeExe: path.join(root, 'no-such-claude.exe') }, { input: 'owner-pressed-enter\r\n' });
  assert.equal(missing.res.status, 0);
  assert.match(missing.res.stdout, /owner-pressed-enter/, 'the pane waited for a line before exiting');
  assert.equal(missing.ready.nonce, 'n-1', 'the ready file is written before claude starts');
});
