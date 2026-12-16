import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findBash } from '../audit-packet/audit-packet.mjs';
import { commandOf, literalsOf, compare, main } from './run-validator.mjs';

const script = fileURLToPath(new URL('./run-validator.mjs', import.meta.url));
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-run-validator-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

// ---- helpers ------------------------------------------------------------------------------------------------------

let counter = 0;
const tmp = (label) => {
  const dir = path.join(scratch, `${label}-${counter++}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};
const put = (dir, rel, text) => {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
  return p;
};
const bt = (s) => `\`${s}\``;
const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const lastLine = (s) => s.trimEnd().split(/\r?\n/).at(-1);
const rowLine = (out, id) => out.split(/\r?\n/).find((l) => l.startsWith(`${id}: `));
const GIT_ENV = { GIT_CONFIG_PARAMETERS: "'core.fsmonitor=false'" };

// A plan whose task table has the columns of a real feature document; `state` adds a State column.
// rows: [{ id, v (validator cell), e (expected cell), d (detail cell), state }]
function planText(rows, { state = false, eol = '\n' } = {}) {
  const head = state ? ['Task', 'State', 'Spec', 'Risk', 'Validator', 'Expected', 'Detail'] : ['Task', 'Spec', 'Risk', 'Validator', 'Expected', 'Detail'];
  const line = (cells) => `| ${cells.join(' | ')} |`;
  const body = rows.map((r) => line(state ? [r.id, r.state ?? 'pending', 'S1', 'normal', r.v, r.e, r.d ?? '-'] : [r.id, 'S1', 'normal', r.v, r.e, r.d ?? '-']));
  return ['# Fixture plan', '', '## Tasks', line(head), line(head.map(() => '---')), ...body, '', '## Log', '- fixture', ''].join(eol);
}
function newPlan(rows, opts = {}, name = 'fix.md') {
  const dir = tmp('plan');
  return { dir, file: put(dir, name, planText(rows, opts)) };
}
const recFile = (dir, base, row) => path.join(dir, 'validator-runs', `${base}.${row}.txt`);
const recOf = (dir, base, row) => fs.readFileSync(recFile(dir, base, row), 'utf8');

// STATUS.md board rows: [task cell, state cell].
const boardText = (rows) => ['# Board', '', '| Task | State | Validator | Detail | Updated |', '| --- | --- | --- | --- | --- |', ...rows.map(([t, s]) => `| ${t} | ${s} | - | - | 2026-01-01 |`), ''].join('\r\n');
const ok = (id = 'T1', word = 'fine') => ({ id, v: bt(`echo ${word}`), e: bt(word) });

function envWithPath(value) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^path$/i.test(k)) delete env[k];
  env.PATH = value;
  return env;
}
function cli(args, { cwd = scratch, env } = {}) {
  const r = spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8', env: { ...(env ?? process.env), ...GIT_ENV }, timeout: 60000 });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const waitFor = async (fn, ms) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return fn();
};
const readPid = async (file) => {
  assert.ok(await waitFor(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8').trim() !== '', 5000), `no pid file ${file}`);
  return Number(fs.readFileSync(file, 'utf8'));
};

// Every file under root with its hash, to prove what a run wrote.
function snapshot(root) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[path.relative(root, p).replace(/\\/g, '/')] = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
    }
  };
  walk(root);
  return out;
}

// ---- exports: commandOf, literalsOf, compare, main --------------------------------------------------------------------

test('commandOf: one backticked span; a note is ignored, \\| is restored, a double-backtick span keeps its backtick', () => {
  assert.equal(commandOf('`echo hi` (before T2)').command, 'echo hi');
  assert.equal(commandOf('  `  echo hi  `  ').command, 'echo hi');
  assert.equal(commandOf('`echo a \\| cat`').command, 'echo a | cat');
  assert.equal(commandOf('``echo `date` ``').command, 'echo `date`');
  assert.equal(commandOf('`echo hi`').error, undefined);
});

test('commandOf: no span, two spans and an unfilled placeholder are errors; redirections are not placeholders', () => {
  assert.equal(commandOf('echo hi').error, 'validator has no backticked command');
  assert.equal(commandOf('').error, 'validator has no backticked command');
  assert.equal(commandOf('`echo a` and `echo b`').error, 'validator has 2 commands; run one');
  assert.equal(commandOf('`git revert <work commit>`').error, 'placeholder <work commit> is not filled');
  assert.equal(commandOf('`cat < /dev/null 2>&1`').command, 'cat < /dev/null 2>&1');
  assert.equal(commandOf('`node -e "if(1<2&&3>2)0"`').error, undefined);
});

test('commandOf: a placeholder is <letter ... letter>; a redirection with a space before the closing > is not one', () => {
  assert.equal(commandOf('`sort <in >out`').command, 'sort <in >out');
  assert.equal(commandOf('`cmd <a b>`').error, 'placeholder <a b> is not filled');
  assert.equal(commandOf('`git revert <work commit>`').error, 'placeholder <work commit> is not filled');
});

test('literalsOf: backticked spans and double-quoted strings; empty ones dropped; \\| restored; prose gives none', () => {
  assert.deepEqual(literalsOf('`# fail 0`, `# pass` 30 or more, `exit=0`'), ['# fail 0', '# pass', 'exit=0']);
  assert.deepEqual(literalsOf('"not found" and "ok"'), ['not found', 'ok']);
  assert.deepEqual(literalsOf('`a` then "b"').sort(), ['a', 'b']);
  assert.deepEqual(literalsOf('`  ` `x` ""'), ['x']);
  assert.deepEqual(literalsOf('`a \\| b`'), ['a | b']);
  assert.deepEqual(literalsOf('every check is green'), []);
});

test('compare: literal boundaries, so exit=1 does not match exit=10 and # fail 0 matches at the end of the output', () => {
  const pass = compare('exit=1\n', 0, ['exit=1']);
  assert.equal(pass.verdict, 'PASS');
  assert.deepEqual(pass.found, ['exit=1']);
  assert.deepEqual(pass.missing, []);
  const ten = compare('exit=10\n', 0, ['exit=1']);
  assert.equal(ten.verdict, 'FAIL');
  assert.deepEqual(ten.missing, ['exit=1']);
  assert.equal(compare('pre_exit=1', 0, ['exit=1']).verdict, 'FAIL');
  assert.equal(compare('# fail 0', 0, ['# fail 0']).verdict, 'PASS');
  assert.equal(compare('# fail 0\n', 0, ['# fail 0']).verdict, 'PASS');
  assert.equal(compare('# fail 05\n', 0, ['# fail 0']).verdict, 'FAIL');
  assert.equal(compare('x# pass 3', 0, ['# pass']).verdict, 'PASS');
});

test('compare: CRLF output is read as LF', () => {
  assert.equal(compare('line one\r\nline two\r\n', 0, ['one\nline']).verdict, 'PASS');
});

test('compare: exit 0 with a missing literal and exit 1 with every literal found are FAIL, all found or missing are listed', () => {
  const missing = compare('a\n', 0, ['a', 'b']);
  assert.equal(missing.verdict, 'FAIL');
  assert.deepEqual(missing.found, ['a']);
  assert.deepEqual(missing.missing, ['b']);
  const nonZero = compare('a\nb\n', 1, ['a', 'b']);
  assert.equal(nonZero.verdict, 'FAIL');
  assert.deepEqual(nonZero.found, ['a', 'b']);
  assert.equal(compare('a\n', 2, ['a']).verdict, 'FAIL');
});

test('compare: exits 126, 127 and above 127 could not run, whatever the output holds', () => {
  for (const code of [126, 127, 128, 130, 255]) assert.equal(compare('a\n', code, ['a']).verdict, 'COULD NOT RUN', `exit ${code}`);
});

test('compare: an exit above 127 names a signal or a fatal error, not only a signal', () => {
  const r = compare('fatal: not a git repository', 128, ['x']);
  assert.equal(r.verdict, 'COULD NOT RUN');
  assert.equal(r.reason, 'exit 128 (a signal or a fatal error)');
});

test('main returns the exit code and does not exit the process', async () => {
  const log = console.log;
  const err = console.error;
  console.log = () => {};
  console.error = () => {};
  try {
    assert.equal(await main([]), 2);
    const { dir, file } = newPlan([ok('T1', 'inproc')]);
    assert.equal(await main([file, 'T1', '--out', path.join(dir, 'out')]), 0);
    assert.ok(fs.existsSync(path.join(dir, 'out', 'fix.T1.txt')));
    assert.equal(await main([file, 'T99', '--out', path.join(dir, 'out2')]), 3);
  } finally {
    console.log = log;
    console.error = err;
  }
});

// ---- S1: row selection in plan mode ---------------------------------------------------------------------------------

test('S1 plan mode: no row named runs every live row in table order and skips a dropped one', () => {
  const { dir, file } = newPlan([
    { ...ok('T1 first', 'one'), state: 'done' },
    { id: 'T2 second', v: bt('exit 1'), e: bt('never'), state: 'dropped (not needed)' },
    { ...ok('T3 third', 'three'), state: 'pending' },
  ], { state: true });
  const r = cli([file]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const lines = r.stdout.trim().split(/\r?\n/);
  assert.match(lines[0], /^T1: PASS -> .*fix\.T1\.txt$/);
  assert.match(lines[1], /^T3: PASS -> .*fix\.T3\.txt$/);
  assert.equal(lines.length, 3);
  assert.equal(lines[2], 'run-validator: PASS');
  assert.deepEqual(fs.readdirSync(path.join(dir, 'validator-runs')).sort(), ['fix.T1.txt', 'fix.T3.txt']);
});

test('S1 plan mode: a plan without a State column works, and only the named rows run', () => {
  const { dir, file } = newPlan([ok('T1', 'one'), ok('T3', 'three')]);
  const r = cli([file, 'T3']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(rowLine(r.stdout, 'T3'), /^T3: PASS/);
  assert.equal(rowLine(r.stdout, 'T1'), undefined);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'validator-runs')), ['fix.T3.txt']);
});

test('S1 plan mode: the row id is the first token with a letter or digit, matched exactly; K-5 is not K-50 or k-5', () => {
  const { file } = newPlan([ok('K-50 big one', 'fifty'), ok('🆕 T7 new thing', 'seven')]);
  const miss = cli([file, 'K-5']);
  assert.equal(miss.status, 3);
  assert.match(miss.stdout, /^run-validator: no row K-5$/m);
  const marker = cli([file, 'T7']);
  assert.equal(marker.status, 0, marker.stdout + marker.stderr);
  assert.match(rowLine(marker.stdout, 'T7'), /^T7: PASS/);
  const lower = cli([file, 'k-50']);
  assert.equal(lower.status, 3);
  assert.match(lower.stdout, /^run-validator: no row k-50$/m);
});

test('S1 plan mode: an unknown row is COULD NOT RUN with no record; other named rows still run', () => {
  const { dir, file } = newPlan([ok('T1', 'one')]);
  const alone = cli([file, 'T99']);
  assert.equal(alone.status, 3);
  assert.match(alone.stdout, /^run-validator: no row T99$/m);
  assert.equal(lastLine(alone.stdout), 'run-validator: COULD NOT RUN');
  assert.equal(fs.existsSync(path.join(dir, 'validator-runs')), false);
  const both = cli([file, 'T1', 'T99']);
  assert.equal(both.status, 3);
  assert.match(rowLine(both.stdout, 'T1'), /^T1: PASS/);
  assert.match(both.stdout, /^run-validator: no row T99$/m);
});

test('S1 plan mode: a duplicate id, or ids equal when case is ignored, is ambiguous and nothing runs', () => {
  for (const second of ['T1', 't1']) {
    const { file } = newPlan([ok('T1 first', 'one'), ok(`${second} again`, 'two')]);
    const r = cli([file, 'T1']);
    assert.equal(r.status, 3, r.stdout);
    assert.match(r.stdout, /row T1 is ambiguous/);
    assert.doesNotMatch(r.stdout, /PASS/);
  }
});

test('S1 plan mode: a named dropped row is COULD NOT RUN, gets a record and does not run', () => {
  const { dir, file } = newPlan([
    { id: 'T1', v: bt('touch ran.flag'), e: bt('x'), state: 'dropped (replaced)' },
    { ...ok('T2', 'two'), state: 'pending' },
  ], { state: true });
  const cwd = tmp('cwd');
  const r = cli([file, 'T1', '--cwd', cwd]);
  assert.equal(r.status, 3, r.stdout);
  assert.match(r.stdout, /row T1 is dropped/);
  assert.equal(fs.existsSync(path.join(cwd, 'ran.flag')), false);
  assert.match(recOf(dir, 'fix', 'T1'), /^verdict: COULD NOT RUN \(row T1 is dropped\)/m);
});

test('S1 plan mode: no task table and a plan whose rows are all dropped are COULD NOT RUN', () => {
  const dir = tmp('plan');
  const notes = put(dir, 'notes.md', '# Notes\n\nNo table here.\n');
  const a = cli([notes]);
  assert.equal(a.status, 3);
  assert.ok(a.stdout.includes(`no task table in ${notes}`), a.stdout);
  const { file } = newPlan([{ id: 'T1', v: bt('echo x'), e: bt('x'), state: 'dropped (a)' }, { id: 'T2', v: bt('echo y'), e: bt('y'), state: 'dropped (b)' }], { state: true });
  const b = cli([file]);
  assert.equal(b.status, 3);
  assert.match(b.stdout, /no rows to run/);
  assert.equal(lastLine(b.stdout), 'run-validator: COULD NOT RUN');
});

// ---- S1: item mode ------------------------------------------------------------------------------------------------

function newItem({ board, plans }) {
  const item = tmp('item');
  if (board) put(item, 'STATUS.md', boardText(board));
  for (const [rel, text] of Object.entries(plans ?? {})) put(item, rel, text);
  return item;
}

test('S1 item mode: the board row (marker allowed) finds the one plan named for the task; K-50, XK-5, notes and archives are not it', () => {
  const rows = [ok('T1', 'one'), ok('T2', 'two')];
  const item = newItem({
    board: [['🆕 K-5 The thing', 'done'], ['K-50 Another', 'done']],
    plans: {
      'r/K-5-PLAN.md': planText(rows, { eol: '\r\n' }),
      'r/K-50-PLAN.md': planText([ok('T1', 'fifty')]),
      'r/XK-5-PLAN.md': planText([ok('T1', 'ex')]),
      'r/K-5x-PLAN.md': planText([ok('T1', 'trail')]),
      'K-5-NOTES.md': '# Notes\n\nNo task table.\n',
      'archived-sessions/old/K-5-PLAN.md': planText([ok('T1', 'old')]),
      'node_modules/pkg/K-5-PLAN.md': planText([ok('T1', 'dep')]),
    },
  });
  const all = cli([item, 'K-5']);
  assert.equal(all.status, 0, all.stdout + all.stderr);
  assert.match(rowLine(all.stdout, 'T1'), /^T1: PASS -> .*K-5-PLAN\.T1\.txt$/);
  assert.match(rowLine(all.stdout, 'T2'), /^T2: PASS/);
  assert.ok(fs.existsSync(recFile(path.join(item, 'r'), 'K-5-PLAN', 'T1')));
  const one = cli([item, 'K-5', 'T2']);
  assert.equal(one.status, 0, one.stdout + one.stderr);
  assert.equal(rowLine(one.stdout, 'T1'), undefined);
});

test('S1 item mode: the plan file name matches the task id ignoring case', () => {
  const item = newItem({ board: [['K-5 The thing', 'pending']], plans: { 'p/k-5-plan.md': planText([ok('T1', 'low')]) } });
  const r = cli([item, 'K-5', 'T1']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(fs.existsSync(recFile(path.join(item, 'p'), 'k-5-plan', 'T1')));
});

test('S1 item mode: board and plan lookup errors are COULD NOT RUN with their exact messages', () => {
  const planA = planText([ok('T1', 'a')]);
  const item = newItem({
    board: [['K-5 Real', 'done'], ['K-6 Gone', 'dropped (why)'], ['K-7 No plan', 'pending'], ['K-8 Twice', 'pending']],
    plans: { 'a/K-8-PLAN.md': planA, 'b/K-8-PLAN.md': planA, 'c/XK-8-PLAN.md': planA, 'c/K-8x-PLAN.md': planA },
  });
  const run = (id) => cli([item, id, 'T1']);
  const noRow = run('K-9');
  assert.equal(noRow.status, 3);
  assert.match(noRow.stdout, /^run-validator: no task row K-9 in STATUS\.md$/m);
  const dropped = run('K-6');
  assert.equal(dropped.status, 3);
  assert.match(dropped.stdout, /^run-validator: task K-6 is dropped$/m);
  const noPlan = run('K-7');
  assert.equal(noPlan.status, 3);
  assert.match(noPlan.stdout, /^run-validator: no plan for K-7$/m);
  const two = run('K-8');
  assert.equal(two.status, 3);
  assert.match(two.stdout, /^run-validator: 2 plans for K-8: /m);
  assert.ok(two.stdout.includes(`a${path.sep}K-8-PLAN.md`) || two.stdout.includes('a/K-8-PLAN.md'), two.stdout);
  assert.ok(two.stdout.includes(`b${path.sep}K-8-PLAN.md`) || two.stdout.includes('b/K-8-PLAN.md'), two.stdout);
  assert.doesNotMatch(two.stdout, /PASS/);
  const bare = newItem({ plans: { 'x/K-5-PLAN.md': planA } });
  const noBoard = cli([bare, 'K-5', 'T1']);
  assert.equal(noBoard.status, 3);
  assert.match(noBoard.stdout, /^run-validator: no task row K-5 in STATUS\.md$/m);
});

test('S1 item mode: a letter or digit beyond ASCII next to the task id is not a boundary; audits and handoffs are not plans', () => {
  const rows = planText([ok('T1', 'a')]);
  const item = newItem({
    board: [['K-5 Accent', 'pending'], ['K-7 Audit', 'pending'], ['K-8 Handoff', 'pending']],
    plans: { 'K-5é-PLAN.md': rows, 'audits/K-7-codex.md': rows, 'handoffs/K-8-HUB.md': rows },
  });
  for (const id of ['K-5', 'K-7', 'K-8']) {
    const r = cli([item, id, 'T1']);
    assert.equal(r.status, 3, r.stdout + r.stderr);
    assert.match(r.stdout, new RegExp(`^run-validator: no plan for ${id}$`, 'm'));
  }
});

// ---- S2: command ----------------------------------------------------------------------------------------------------

test('S2 command: a note beside the span, \\| in the span, a double-backtick span and redirections run as written', () => {
  const { file } = newPlan([
    { id: 'T1', v: `${bt('echo hi')} (before T2)`, e: bt('hi') },
    { id: 'T2', v: bt('echo abc \\| sed s/b/X/'), e: bt('aXc') },
    { id: 'T3', v: '``echo `echo inner` ``', e: bt('inner') },
    { id: 'T4', v: bt('cat < /dev/null; echo ok 2>&1'), e: bt('ok') },
    { id: 'T5', v: bt('! false && echo negated'), e: bt('negated') },
  ]);
  const r = cli([file]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  for (const id of ['T1', 'T2', 'T3', 'T4', 'T5']) assert.match(rowLine(r.stdout, id), new RegExp(`^${id}: PASS`));
});

test('S2 command: no span, two spans and a placeholder are COULD NOT RUN and nothing runs', () => {
  const cwd = tmp('cwd');
  const { dir, file } = newPlan([
    { id: 'T1', v: 'touch ran1.flag', e: bt('x') },
    { id: 'T2', v: `${bt('touch ran2.flag')} ${bt('touch ran3.flag')}`, e: bt('x') },
    { id: 'T3', v: bt('touch ran4.flag; git revert <work commit>'), e: bt('x') },
  ]);
  const r = cli([file, '--cwd', cwd]);
  assert.equal(r.status, 3, r.stdout);
  assert.match(rowLine(r.stdout, 'T1'), /^T1: COULD NOT RUN \(validator has no backticked command\)/);
  assert.match(rowLine(r.stdout, 'T2'), /^T2: COULD NOT RUN \(validator has 2 commands; run one\)/);
  assert.match(rowLine(r.stdout, 'T3'), /^T3: COULD NOT RUN \(placeholder <work commit> is not filled\)/);
  assert.deepEqual(fs.readdirSync(cwd), []);
  const rec = recOf(dir, 'fix', 'T1');
  assert.match(rec, /^command: none$/m);
  assert.match(rec, /^verdict: COULD NOT RUN \(validator has no backticked command\)$/m);
});

// ---- S3: Expected ---------------------------------------------------------------------------------------------------

test('S3 expected: an inline Expected: in the Detail cell, a double-quoted literal, and a - cell falling back to inline', () => {
  const { dir, file } = newPlan([
    { id: 'T1', v: bt('echo ok'), e: '-', d: `Expected: ${bt('ok')} and then some prose` },
    { id: 'T2', v: bt('echo hello world'), e: '"hello world"' },
    { id: 'T3', v: bt('echo ok'), e: bt('ok'), d: `Expected: ${bt('never seen')}` },
  ]);
  const r = cli([file]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  for (const id of ['T1', 'T2', 'T3']) assert.match(rowLine(r.stdout, id), new RegExp(`^${id}: PASS`));
  assert.match(recOf(dir, 'fix', 'T1'), /^found: ok$/m);
});

test('S3 expected: the inline Expected: is searched outside the Validator cell and outside backticks; the literal comes from the Detail cell', () => {
  const { dir, file } = newPlan([
    { id: 'T1', v: bt('echo Expected: "ok"'), e: '-', d: `Expected: ${bt('required')}` },
    { id: 'T2', v: bt('echo hi'), e: '-', d: `see ${bt('Expected: nope')} then Expected: ${bt('hi')}` },
  ]);
  const r = cli([file]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(rowLine(r.stdout, 'T1'), /^T1: FAIL/);
  assert.match(r.stdout, /^ {2}missing: required$/m);
  assert.match(recOf(dir, 'fix', 'T1'), /^missing: required$/m);
  assert.match(rowLine(r.stdout, 'T2'), /^T2: PASS/);
  assert.match(recOf(dir, 'fix', 'T2'), /^found: hi$/m);
});

test('S3 expected: prose with no literal is COULD NOT RUN and the command does not run', () => {
  const cwd = tmp('cwd');
  const { file } = newPlan([{ id: 'T1', v: bt('touch ran.flag'), e: 'everything is green' }]);
  const r = cli([file, '--cwd', cwd]);
  assert.equal(r.status, 3, r.stdout);
  assert.match(rowLine(r.stdout, 'T1'), /^T1: COULD NOT RUN \(Expected has no literal to compare\)/);
  assert.equal(fs.existsSync(path.join(cwd, 'ran.flag')), false);
});

// ---- S4: verdict ----------------------------------------------------------------------------------------------------

test('S4 verdict: a missing literal, a non-zero exit and exit=10 for exit=1 are FAIL; stdout lists the missing literal', () => {
  const { dir, file } = newPlan([
    { id: 'T1', v: bt('echo found'), e: `${bt('found')}, ${bt('absent')}` },
    { id: 'T2', v: bt('echo found; exit 1'), e: bt('found') },
    { id: 'T3', v: bt('echo exit=10'), e: bt('exit=1') },
    { id: 'T4', v: bt("printf '# fail 0'"), e: bt('# fail 0') },
  ]);
  const r = cli([file]);
  assert.equal(r.status, 1, r.stdout);
  assert.match(rowLine(r.stdout, 'T1'), /^T1: FAIL/);
  assert.match(r.stdout, /^ {2}missing: absent$/m);
  assert.match(rowLine(r.stdout, 'T2'), /^T2: FAIL/);
  assert.match(rowLine(r.stdout, 'T3'), /^T3: FAIL/);
  assert.match(rowLine(r.stdout, 'T4'), /^T4: PASS/);
  const rec = recOf(dir, 'fix', 'T1');
  assert.match(rec, /^found: found$/m);
  assert.match(rec, /^missing: absent$/m);
  assert.match(rec, /^verdict: FAIL$/m);
  assert.match(recOf(dir, 'fix', 'T2'), /^exit: 1$/m);
});

// ---- S5: run --------------------------------------------------------------------------------------------------------

test('S5 run: exits 126, 127 and 130 are COULD NOT RUN with their reasons', () => {
  const { dir, file } = newPlan([
    { id: 'T1', v: bt('echo hi; exit 126'), e: bt('hi') },
    { id: 'T2', v: bt('no_such_command_xyz'), e: bt('nothing') },
    { id: 'T3', v: bt('echo hi; exit 130'), e: bt('hi') },
  ]);
  const r = cli([file]);
  assert.equal(r.status, 3, r.stdout);
  assert.match(rowLine(r.stdout, 'T1'), /^T1: COULD NOT RUN \(not runnable \(exit 126\)\)/);
  assert.match(rowLine(r.stdout, 'T2'), /^T2: COULD NOT RUN \(command not found \(exit 127\)\)/);
  assert.match(rowLine(r.stdout, 'T3'), /^T3: COULD NOT RUN \(exit 130 \(a signal or a fatal error\)\)/);
  assert.match(recOf(dir, 'fix', 'T2'), /^verdict: COULD NOT RUN \(command not found \(exit 127\)\)$/m);
});

test('S5 run: --cwd is the working folder (also the default), stderr text lands in the record, a run reads no stdin', () => {
  const cwd = tmp('cwd-here');
  const name = path.basename(cwd);
  const { dir, file } = newPlan([
    { id: 'T1', v: bt('pwd'), e: `"${name}"` },
    { id: 'T2', v: bt('echo to-stderr 1>&2; echo to-stdout'), e: bt('to-stdout') },
    { id: 'T3', v: bt('cat; echo after-cat'), e: bt('after-cat') },
  ]);
  const withFlag = cli([file, '--cwd', cwd]);
  assert.equal(withFlag.status, 0, withFlag.stdout + withFlag.stderr);
  const output = recOf(dir, 'fix', 'T2').split('--- output')[1];
  assert.match(output, /to-stderr/);
  assert.match(output, /to-stdout/);
  const byDefault = cli([file, 'T1'], { cwd });
  assert.equal(byDefault.status, 0, byDefault.stdout + byDefault.stderr);
  assert.ok(same(recOf(dir, 'fix', 'T1').match(/^cwd: (.*)$/m)[1].trim(), cwd));
});

test('S5 run: bash missing from PATH is COULD NOT RUN (bash not found)', () => {
  const empty = tmp('nobash');
  const { dir, file } = newPlan([ok('T1', 'hi')]);
  const r = cli([file, 'T1'], { env: envWithPath(empty) });
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stdout, /T1: COULD NOT RUN \(bash not found\)/);
  assert.match(recOf(dir, 'fix', 'T1'), /^verdict: COULD NOT RUN \(bash not found\)$/m);
  assert.match(recOf(dir, 'fix', 'T1'), /^head: none$/m);
});

test('S5 run: the timeout kills the validator tree, grandchild included', async () => {
  const cwd = tmp('timeout');
  put(cwd, 'sleeper.js', "require('fs').writeFileSync('pid.txt', String(process.pid));\nsetTimeout(() => {}, 30000);\n");
  const { dir, file } = newPlan([{ id: 'T1', v: bt('node sleeper.js; echo after'), e: bt('after') }]);
  const started = Date.now();
  const r = cli([file, '--cwd', cwd, '--timeout', '2']);
  const pid = await readPid(path.join(cwd, 'pid.txt'));
  try {
    assert.equal(r.status, 3, r.stdout + r.stderr);
    assert.ok(Date.now() - started < 20000, 'the run did not wait for the 30 s sleeper');
    assert.match(r.stdout, /T1: COULD NOT RUN \(timeout after 2 s\)/);
    assert.match(recOf(dir, 'fix', 'T1'), /^verdict: COULD NOT RUN \(timeout after 2 s\)$/m);
    assert.ok(await waitFor(() => !alive(pid), 5000), `the grandchild ${pid} is still alive 5 s after the timeout`);
  } finally {
    if (alive(pid)) try { process.kill(pid); } catch { /* already gone */ }
  }
});

test('S5 run: the timeout kills the tree when PATH holds only the node and bash folders (no System32)', async () => {
  const cwd = tmp('timeout-path');
  put(cwd, 'sleeper.js', "require('fs').writeFileSync('pid.txt', String(process.pid));\nsetTimeout(() => {}, 30000);\n");
  const { file } = newPlan([{ id: 'T1', v: bt('node sleeper.js; echo after'), e: bt('after') }]);
  const reduced = [path.dirname(process.execPath), path.dirname(findBash())].join(path.delimiter);
  const r = cli([file, '--cwd', cwd, '--timeout', '2'], { env: envWithPath(reduced) });
  const pid = await readPid(path.join(cwd, 'pid.txt'));
  try {
    assert.equal(r.status, 3, r.stdout + r.stderr);
    assert.match(r.stdout, /T1: COULD NOT RUN \(timeout after 2 s/);
    assert.ok(await waitFor(() => !alive(pid), 5000), `the grandchild ${pid} is still alive 5 s after the timeout`);
  } finally {
    if (alive(pid)) try { process.kill(pid); } catch { /* already gone */ }
  }
});

test('S5 run: a timeout run three times in a row never reports a failed tree kill', () => {
  const { file } = newPlan([{ id: 'T1', v: bt('echo ok; sleep 30'), e: bt('ok') }]);
  for (let i = 0; i < 3; i++) {
    const r = cli([file, 'T1', '--timeout', '1']);
    assert.equal(r.status, 3, r.stdout + r.stderr);
    assert.match(r.stdout, /T1: COULD NOT RUN \(timeout after 1 s\)/, `run ${i + 1}`);
  }
});

test('S5 run: on timeout the literals seen in the output are still listed as found and missing; the verdict stays COULD NOT RUN', () => {
  const { dir, file } = newPlan([{ id: 'T1', v: bt('echo ok; sleep 4'), e: `${bt('ok')} and ${bt('absent')}` }]);
  const r = cli([file, 'T1', '--timeout', '1']);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  const rec = recOf(dir, 'fix', 'T1');
  assert.match(rec, /^found: ok$/m);
  assert.match(rec, /^missing: absent$/m);
  assert.match(rec, /^verdict: COULD NOT RUN \(timeout after 1 s\)$/m);
});

test('S5 run: an orphaned detached grandchild survives the timeout (documented limit); the test kills it', async () => {
  const cwd = tmp('orphan');
  put(cwd, 'child.js', "require('fs').writeFileSync('orphan.pid', String(process.pid));\nsetTimeout(() => {}, 30000);\n");
  put(cwd, 'orphan.js', "const { spawn } = require('node:child_process');\nspawn(process.execPath, ['child.js'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();\n");
  const { file } = newPlan([{ id: 'T1', v: bt('node orphan.js; sleep 30'), e: bt('x') }]);
  const r = cli([file, '--cwd', cwd, '--timeout', '2']);
  const pid = await readPid(path.join(cwd, 'orphan.pid'));
  try {
    assert.equal(r.status, 3, r.stdout + r.stderr);
    assert.match(r.stdout, /T1: COULD NOT RUN \(timeout after 2 s\)/);
    assert.ok(alive(pid), 'the orphan was reached; if the tool now kills it, update the limit in the README and in this test');
  } finally {
    if (alive(pid)) try { process.kill(pid); } catch { /* already gone */ }
  }
  assert.ok(await waitFor(() => !alive(pid), 5000), 'the test could not remove the orphan');
});

// ---- S6: record -----------------------------------------------------------------------------------------------------

test('S6 record: fields in order, with the output after the marker', () => {
  const cwd = tmp('cwd');
  const { dir, file } = newPlan([{ id: 'T1', v: bt('echo out; echo err 1>&2'), e: bt('out') }]);
  const r = cli([file, 'T1', '--cwd', cwd]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const rec = recOf(dir, 'fix', 'T1');
  const lines = rec.split(/\r?\n/);
  assert.match(lines[0], /^run-validator: .*fix\.md T1$/);
  assert.match(lines[1], /^time: \d{4}-\d\d-\d\dT[\d:.]+Z$/);
  assert.ok(same(lines[2].replace(/^cwd: /, ''), cwd), lines[2]);
  assert.equal(lines[3], 'head: none');
  assert.equal(lines[4], 'command: echo out; echo err 1>&2');
  assert.match(lines[5], /^expected: .*out/);
  assert.equal(lines[6], 'found: out');
  assert.equal(lines[7], 'exit: 0');
  assert.match(lines[8], /^seconds: \d+\.\d$/);
  assert.equal(lines[9], 'verdict: PASS');
  assert.equal(lines[10], '--- output');
  const output = lines.slice(11).join('\n');
  assert.match(output, /out/);
  assert.match(output, /err/);
});

test('S6 record: head is the git HEAD of the cwd', () => {
  const repo = tmp('repo');
  const g = (...args) => {
    const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...process.env, ...GIT_ENV } });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  g('init', '-q');
  g('-c', 'user.name=Test', '-c', `user.email=${'t' + '@' + 'example.invalid'}`, 'commit', '--allow-empty', '-q', '-m', 'init');
  const sha = g('rev-parse', 'HEAD');
  const { dir, file } = newPlan([ok('T1', 'hi')]);
  const r = cli([file, 'T1', '--cwd', repo]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(recOf(dir, 'fix', 'T1'), new RegExp(`^head: ${sha}$`, 'm'));
});

test('S6 record: file names are percent-encoded, T/1 and T_1 keep two records, a rerun overwrites', () => {
  const { dir, file } = newPlan([ok('T6a', 'a'), ok('T/1', 'slash'), ok('T_1', 'under'), ok('Té1', 'accent')]);
  const r = cli([file]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'validator-runs')).sort(), ['fix.T%2F1.txt', 'fix.T%C3%A91.txt', 'fix.T6a.txt', 'fix.T_1.txt']);
  assert.match(fs.readFileSync(path.join(dir, 'validator-runs', 'fix.T%2F1.txt'), 'utf8'), /^found: slash$/m);
  const rec = path.join(dir, 'validator-runs', 'fix.T6a.txt');
  fs.appendFileSync(rec, 'STALE\n');
  assert.equal(cli([file, 'T6a']).status, 0);
  const again = fs.readFileSync(rec, 'utf8');
  assert.doesNotMatch(again, /STALE/);
  assert.equal(again.match(/^verdict: /gm).length, 1);
});

test('S6 record: --out sets the record folder, created when missing; the default folder is not used', () => {
  const { dir, file } = newPlan([ok('T1', 'hi')]);
  const out = path.join(dir, 'deep', 'er', 'out');
  const r = cli([file, 'T1', '--out', out]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(fs.existsSync(path.join(out, 'fix.T1.txt')));
  assert.equal(fs.existsSync(path.join(dir, 'validator-runs')), false);
});

test('S6 record: a record that cannot be written keeps the FAIL, says so on the line, and later rows still run', () => {
  const cwd = tmp('cwd');
  const { dir, file } = newPlan([
    { id: 'T1', v: bt('echo bad'), e: bt('good') },
    { id: 'T2', v: bt('echo x > marker.flag; echo done'), e: bt('done') },
    { id: 'T3', v: bt('exit 126'), e: bt('x') },
  ]);
  const notFolder = put(dir, 'not-a-folder', 'x');
  const r = cli([file, '--cwd', cwd, '--out', notFolder]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(rowLine(r.stdout, 'T1'), /^T1: FAIL -> not written: /);
  assert.match(rowLine(r.stdout, 'T2'), /^T2: COULD NOT RUN \(record not written: .+\) -> not written: /);
  assert.match(rowLine(r.stdout, 'T3'), /^T3: COULD NOT RUN \(not runnable \(exit 126\); record not written: .+\) -> not written: /);
  assert.ok(fs.existsSync(path.join(cwd, 'marker.flag')), 'a later row did not run');
  assert.equal(lastLine(r.stdout), 'run-validator: FAIL');
});

test('S6 record: an existing link at the record path is replaced, never written through', () => {
  const { dir, file } = newPlan([ok('T1', 'hi')]);
  const before = fs.readFileSync(file);
  fs.mkdirSync(path.join(dir, 'validator-runs'));
  const rec = recFile(dir, 'fix', 'T1');
  fs.linkSync(file, rec);
  const r = cli([file, 'T1']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.match(recOf(dir, 'fix', 'T1'), /^verdict: PASS$/m);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'validator-runs')), ['fix.T1.txt']);
});

test('H1 no literal email address in the tool files', () => {
  const email = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/;
  for (const name of ['run-validator.mjs', 'run-validator.test.mjs', 'README.md']) {
    const text = fs.readFileSync(new URL(`./${name}`, import.meta.url), 'utf8');
    assert.doesNotMatch(text, email, name);
  }
});

// ---- S7: exit codes and stdout --------------------------------------------------------------------------------------

test('S7 exit: 0 all pass, 1 any FAIL, 3 could not run, FAIL wins over could not run', () => {
  const { file } = newPlan([
    ok('Tp', 'good'),
    { id: 'Tf', v: bt('echo bad'), e: bt('good') },
    { id: 'Tc', v: bt('exit 126'), e: bt('x') },
  ]);
  const code = (...rows) => cli([file, ...rows]);
  assert.equal(code('Tp').status, 0);
  assert.equal(lastLine(code('Tp').stdout), 'run-validator: PASS');
  assert.equal(code('Tf').status, 1);
  assert.equal(lastLine(code('Tf').stdout), 'run-validator: FAIL');
  assert.equal(code('Tc').status, 3);
  assert.equal(lastLine(code('Tc').stdout), 'run-validator: COULD NOT RUN');
  assert.equal(code('Tp', 'Tc').status, 3);
  const both = code('Tf', 'Tc');
  assert.equal(both.status, 1);
  assert.equal(lastLine(both.stdout), 'run-validator: FAIL');
  assert.match(rowLine(both.stdout, 'Tf'), /^Tf: FAIL/);
  assert.match(rowLine(both.stdout, 'Tc'), /^Tc: COULD NOT RUN/);
  assert.equal(code().status, 1);
});

test('S7 usage: a bad call exits 2 with a usage: message and runs nothing', () => {
  const cwd = tmp('cwd');
  const { dir, file } = newPlan([{ id: 'T1', v: bt('touch ran.flag'), e: bt('x') }]);
  const item = newItem({ board: [['K-5 Real', 'done']] });
  const bad = [
    [],
    ['--bogus'],
    [file, '--bogus'],
    [file, '--timeout', '0'],
    [file, '--timeout', 'abc'],
    [file, '--timeout', '1.5'],
    [file, '--timeout', '86401'],
    [file, '--timeout'],
    [file, '--out'],
    [file, '--cwd'],
    [item],
  ];
  for (const args of bad) {
    const r = cli(args, { cwd });
    assert.equal(r.status, 2, `${JSON.stringify(args)}: ${r.stdout}${r.stderr}`);
    assert.match(r.stdout + r.stderr, /(^|\n)usage:/, JSON.stringify(args));
  }
  assert.deepEqual(fs.readdirSync(cwd), []);
  assert.equal(fs.existsSync(path.join(dir, 'validator-runs')), false);
});

// ---- S8: inputs are read-only ---------------------------------------------------------------------------------------

test('S8 read-only: a run adds only record files; the plan, the board and the rest of the item are unchanged', () => {
  const item = newItem({
    board: [['K-5 Real', 'done']],
    plans: { 'r/K-5-PLAN.md': planText([ok('T1', 'one'), { id: 'T2', v: bt('echo no'), e: bt('yes') }], { eol: '\r\n' }), 'r/other.txt': 'keep\n' },
  });
  const before = snapshot(item);
  const first = cli([item, 'K-5']);
  assert.equal(first.status, 1, first.stdout);
  let after = snapshot(item);
  for (const [k, v] of Object.entries(before)) assert.equal(after[k], v, `${k} changed`);
  const added = Object.keys(after).filter((k) => !(k in before));
  assert.deepEqual(added.sort(), ['r/validator-runs/K-5-PLAN.T1.txt', 'r/validator-runs/K-5-PLAN.T2.txt']);
  const second = cli([item, 'K-5', '--out', path.join(item, 'out')]);
  assert.equal(second.status, 1, second.stdout);
  after = snapshot(item);
  for (const [k, v] of Object.entries(before)) assert.equal(after[k], v, `${k} changed`);
  assert.deepEqual(Object.keys(after).filter((k) => !(k in before) && !k.startsWith('r/validator-runs/')).sort(), ['out/K-5-PLAN.T1.txt', 'out/K-5-PLAN.T2.txt']);
});
