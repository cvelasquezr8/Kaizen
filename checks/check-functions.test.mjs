// Runs checks/check-functions.mjs on scratch roots, and once on this repository; the repository is never written.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHECK = path.join(REPO, 'checks', 'check-functions.mjs');
const scratch = [];
after(() => scratch.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const IDS = Array.from({ length: 71 }, (_, i) => `F${String(i + 1).padStart(2, '0')}`);
const TEXTS = ['name', 'area', 'kind', 'state', 'due', 'quiet', 'proof', 'forcedBy'];
const EDIT = '(edit checks/functions.json)';

// A contract with no gap: F01 and F02 name the components of the map, `check:s` only supports.
function contract() {
  const entry = () => ({ name: 'Name', area: 'Area', kind: 'H', state: 'extend', wave: 1, due: 'due', quiet: 'quiet', proof: 'proof', forcedBy: 'forced', components: [] });
  const functions = Object.fromEntries(IDS.map((id) => [id, entry()]));
  functions.F01.components = ['tool:a'];
  functions.F02.components = ['tool:b', 'tool:c'];
  return { functions, support: { 'check:s': 'serves no single function' } };
}
const liveness = () => ({ 'tool:a': {}, 'tool:b': {}, 'tool:c': {}, 'check:s': {} });
// The part of the contract that a --same file holds.
const decided = (c) => ({ functions: Object.fromEntries(Object.entries(c.functions).map(([id, f]) => [id, { state: f.state, components: [...f.components] }])), support: { ...c.support } });

const temp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-functions-')); scratch.push(d); return d; };
const put = (file, value) => {
  if (value === null) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
};
const run = (args, env = {}) => {
  const r = spawnSync(process.execPath, [CHECK, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
// Writes a scratch root and runs the check on it. A null file is left out, a string is written as it is.
function check({ functions = contract(), map = liveness(), same } = {}) {
  const root = temp();
  put(path.join(root, 'checks', 'functions.json'), functions);
  put(path.join(root, 'checks', 'liveness-triggers.json'), map);
  const args = ['--root', root];
  if (same === undefined) return run(args);
  const file = path.join(root, 'decided.json');
  put(file, same);
  return run([...args, '--same', file]);
}
const withChange = (change) => { const c = contract(); change(c); return c; };
const lines = (...l) => `${l.join('\n')}\n`;
const passes = (r) => { assert.deepEqual(r, { code: 0, out: 'FUNCTIONS OK 71\n', err: '' }); };
const fails = (r, ...gaps) => { assert.deepEqual(r, { code: 1, out: lines(...gaps, `FUNCTIONS FAIL ${gaps.length}`), err: '' }); };

test('a contract with no gap passes and counts its functions', () => {
  passes(check());
});

test('a missing, empty, blank or non-text field fails and names the function and the field', () => {
  for (const field of TEXTS) {
    for (const value of [undefined, '', '   ', 5]) {
      fails(check({ functions: withChange((c) => { c.functions.F03[field] = value; }) }), `FAIL F03 ${field}: missing or empty ${EDIT}`);
    }
  }
});

test('a function with an empty due moment fails and is named', () => {
  fails(check({ functions: withChange((c) => { c.functions.F44.due = ''; }) }), `FAIL F44 due: missing or empty ${EDIT}`);
});

test('a wave that is missing or not a whole number above 0 fails', () => {
  for (const wave of [undefined, 0, -1, 1.5, '1', null]) {
    fails(check({ functions: withChange((c) => { c.functions.F03.wave = wave; }) }), `FAIL F03 wave: not a whole number above 0 ${EDIT}`);
  }
});

test('an unknown kind or state fails', () => {
  fails(check({ functions: withChange((c) => { c.functions.F03.kind = 'Z'; }) }), `FAIL F03 kind: unknown "Z" ${EDIT}`);
  fails(check({ functions: withChange((c) => { c.functions.F03.state = 'done'; }) }), `FAIL F03 state: unknown "done" ${EDIT}`);
});

test('an id outside F01 to F71 fails', () => {
  for (const id of ['F00', 'F72', 'G01']) {
    fails(check({ functions: withChange((c) => { c.functions[id] = { ...c.functions.F03 }; }) }), `FAIL ${id} functions: id outside F01 to F71 ${EDIT}`);
  }
});

test('an id of F01 to F71 that the contract lacks fails', () => {
  fails(check({ functions: withChange((c) => { delete c.functions.F07; }) }), `FAIL F07 functions: missing from the contract ${EDIT}`);
});

test('a function that is not an object fails and does not crash, with or without --same', () => {
  const broken = withChange((c) => { c.functions.F03 = null; });
  fails(check({ functions: broken }), `FAIL F03 functions: not an object ${EDIT}`);
  const r = check({ functions: broken, same: decided(contract()) });
  assert.equal(r.code, 1);
  assert.equal(r.err, '');
  assert.match(r.out, /^DIFF F03 state: /m);
});

test('a components field that is not a list of ids fails', () => {
  for (const components of [undefined, null, 'tool:a', [5], ['']]) {
    fails(check({ functions: withChange((c) => { c.functions.F03.components = components; }) }), `FAIL F03 components: not a list of component ids ${EDIT}`);
  }
});

test('an empty components list fails in a function that acts or records', () => {
  for (const state of ['acts', 'records']) {
    fails(check({ functions: withChange((c) => { c.functions.F03.state = state; }) }), `FAIL F03 components: empty, but the state is ${state} ${EDIT}`);
  }
});

test('an empty components list passes in a function that extends, builds or waits', () => {
  for (const state of ['extend', 'build', 'waits']) passes(check({ functions: withChange((c) => { c.functions.F03.state = state; }) }));
});

test('a covered function is a known state and needs no components', () => {
  passes(check({ functions: withChange((c) => { c.functions.F03.state = 'covered'; }) }));
});

test('the shipped daily sweep is covered by a task outside Kaizen, and keeps its tool for the sweep by hand', () => {
  const { F57 } = JSON.parse(fs.readFileSync(path.join(REPO, 'checks', 'functions.json'), 'utf8')).functions;
  assert.deepEqual(F57, {
    name: 'Limpieza de sobrantes', area: 'Trabajo en paralelo', kind: 'P', state: 'covered', wave: 4,
    due: 'once a day', quiet: 'a file created or changed in the last 3 days', proof: 'the line of the day in the log of that task',
    forcedBy: 'a daily cleanup task of Windows, outside Kaizen', components: ['tool:scratch-ledger'],
  });
});

test('the shipped contract calls only the daily sweep covered', () => {
  const { functions } = JSON.parse(fs.readFileSync(path.join(REPO, 'checks', 'functions.json'), 'utf8'));
  assert.deepEqual(Object.keys(functions).filter((id) => functions[id].state === 'covered'), ['F57']);
});

// The functions that act and that a scheduled task of the app starts: without its id and prompt here, no other machine can
// make the task. `command` is the whole command that the task runs; F42 also needs its re-arm step, or it runs once.
const WEEKLY = {
  task: 'kaizen-weekly-report',
  file: 'tools/metrics/README.md',
  runs: 'tools/metrics/metrics.mjs week',
  command: 'cd "<kaizen>" && node tools/metrics/metrics.mjs week --root "<items-root>" --out "<out>" --config "<config>"',
};
const SURPRISE = {
  task: 'kaizen-surprise-audit',
  file: 'tools/surprise-audit/README.md',
  runs: 'tools/surprise-audit/surprise-audit.mjs sample',
  command: 'node <kaizen>/tools/surprise-audit/surprise-audit.mjs sample --items-root "<items-root>" --since auto',
  step: '1. Re-arm first: run `node <kaizen>/tools/surprise-audit/surprise-audit.mjs next-time` and call update_scheduled_task with taskId "kaizen-surprise-audit" and fireAt set to the printed time.',
};
const SCHEDULED = [{ id: 'F13', ...WEEKLY }, { id: 'F14', ...WEEKLY }, { id: 'F42', ...SURPRISE }];

const shipped = () => ({
  functions: JSON.parse(fs.readFileSync(path.join(REPO, 'checks', 'functions.json'), 'utf8')).functions,
  readmes: Object.fromEntries([WEEKLY, SURPRISE].map(({ file }) => [file, fs.readFileSync(path.join(REPO, file), 'utf8').replace(/\r\n/g, '\n')])),
});

// What is wrong with the scheduled functions of a contract and its READMEs, one entry per gap.
function scheduledGaps({ functions, readmes }) {
  const gaps = [];
  for (const { id, task, file, runs, command, step } of SCHEDULED) {
    if (functions[id].state !== 'acts') gaps.push(`${id} state`);
    const section = readmes[file].split(/^## When it runs$/m)[1]?.split(/^## /m)[0] ?? '';
    if (!section.includes(`\`taskId\` \`${task}\``)) gaps.push(`${id} task`);
    const lines = (section.match(/^```text\n([\s\S]*?)^```$/m)?.[1] ?? '').split('\n');
    // A command of a prompt is a line of its own that starts with cd or node, or what stands between backticks.
    const commands = lines.flatMap((l) => (/^\s*(cd|node) /.test(l) ? [l.trim()] : [...l.matchAll(/`([^`]+)`/g)].map((m) => m[1])));
    const found = commands.filter((c) => c.includes(runs));
    if (found.length !== 1 || found[0] !== command) gaps.push(`${id} command`);
    if (step && !lines.includes(step)) gaps.push(`${id} step`);
  }
  // F10 is a part of the weekly report, so what starts F13 starts it too.
  if (functions.F13.state === 'acts' && functions.F10.state !== 'acts') gaps.push('F10 state');
  return gaps;
}

test('a shipped function that a scheduled task starts has the task id and its prompt in that README', () => {
  assert.deepEqual(scheduledGaps(shipped()), []);
});

test('a wrong copy of a scheduled prompt or of the state of F10 is refused', async (t) => {
  const inReadme = ({ file }, from, to) => (c) => { c.readmes[file] = c.readmes[file].replace(from, () => to); };
  const weekly = (to) => inReadme(WEEKLY, WEEKLY.command, to);
  const sample = (from, to) => inReadme(SURPRISE, from, to);
  const both = ['F13 command', 'F14 command'];
  const wrong = [
    ['the weekly command without its options', weekly('cd "<kaizen>" && node tools/metrics/metrics.mjs week'), both],
    ['the weekly command with a window option', weekly(`${WEEKLY.command} --to "<boundary>"`), both],
    ['the weekly command with a path in place of a placeholder', weekly(WEEKLY.command.replace('<out>', 'reports')), both],
    ['a second weekly command with a window option', weekly(`${WEEKLY.command}\n   node tools/metrics/metrics.mjs week --from "<date>"`), both],
    ['the sample command without its options', sample(SURPRISE.command, 'node <kaizen>/tools/surprise-audit/surprise-audit.mjs sample'), ['F42 command']],
    ['the surprise prompt without its re-arm step', sample(`${SURPRISE.step}\n`, ''), ['F42 step']],
    ['the re-arm step without the task update', sample(SURPRISE.step, '1. Run `node <kaizen>/tools/surprise-audit/surprise-audit.mjs next-time`.'), ['F42 step']],
    ['F10 back in extend', (c) => { c.functions.F10.state = 'extend'; }, ['F10 state']],
  ];
  for (const [name, change, gaps] of wrong) {
    await t.test(name, () => {
      const copy = shipped();
      change(copy);
      assert.deepEqual(scheduledGaps(copy), gaps);
    });
  }
});

test('a component listed in two functions passes', () => {
  passes(check({ functions: withChange((c) => { c.functions.F03.components = ['tool:a']; }) }));
});

test('a component named twice in one list fails', () => {
  fails(check({ functions: withChange((c) => { c.functions.F01.components = ['tool:a', 'tool:a']; }) }), `FAIL F01 components: tool:a is named twice ${EDIT}`);
});

test('a component of a function that the liveness map lacks fails', () => {
  for (const id of ['tool:ghost', 'constructor']) {
    fails(check({ functions: withChange((c) => { c.functions.F03.components = [id]; }) }), `FAIL F03 components: ${id} is not in checks/liveness-triggers.json ${EDIT}`);
  }
});

test('a support component that the liveness map lacks fails', () => {
  fails(check({ functions: withChange((c) => { c.support['tool:ghost'] = 'a reason'; }) }), `FAIL tool:ghost support: not in checks/liveness-triggers.json ${EDIT}`);
});

test('a component of the map in no function and not in support fails and is named', () => {
  for (const id of ['tool:lonely', 'constructor']) {
    fails(check({ map: { ...liveness(), [id]: {} } }), `FAIL ${id} components: in no function and not in support ${EDIT}`);
  }
});

test('a component in a function and in support fails', () => {
  fails(check({ functions: withChange((c) => { c.support['tool:a'] = 'a reason'; }) }), `FAIL tool:a support: also a component of F01 ${EDIT}`);
});

test('a support entry with no reason fails', () => {
  for (const reason of ['', '  ', null, 5]) {
    fails(check({ functions: withChange((c) => { c.support['check:s'] = reason; }) }), `FAIL check:s support: has no reason ${EDIT}`);
  }
});

test('--same passes on equal lists', () => {
  assert.deepEqual(check({ same: decided(contract()) }), { code: 0, out: 'FUNCTIONS OK 71\nSAME 71\n', err: '' });
});

test('--same fails on the same components in another order, which changes the function they are about', () => {
  const same = decided(contract());
  same.functions.F02.components.reverse();
  assert.deepEqual(check({ same }), { code: 1, out: lines('FUNCTIONS OK 71', `DIFF F02 components: ["tool:b","tool:c"] here, ["tool:c","tool:b"] in the --same file ${EDIT}`, 'SAME FAIL 1'), err: '' });
});

test('--same fails on a component moved to another function and names both', () => {
  const moved = withChange((c) => { c.functions.F01.components = []; c.functions.F02.components.push('tool:a'); });
  assert.deepEqual(check({ functions: moved, same: decided(contract()) }), {
    code: 1,
    out: lines(
      'FUNCTIONS OK 71',
      `DIFF F01 components: [] here, ["tool:a"] in the --same file ${EDIT}`,
      `DIFF F02 components: ["tool:b","tool:c","tool:a"] here, ["tool:b","tool:c"] in the --same file ${EDIT}`,
      'SAME FAIL 2',
    ),
    err: '',
  });
});

test('--same names a different state, a different support entry and a function on one side only', () => {
  const same = decided(contract());
  same.functions.F03.state = 'build';
  delete same.functions.F04;
  same.functions.F72 = { state: 'build', components: [] };
  same.support['check:s'] = 'another reason';
  same.support['tool:z'] = 'only there';
  const c = withChange((x) => { x.support['tool:b'] = 'only here'; x.functions.F02.components = ['tool:c']; });
  same.functions.F02.components = ['tool:c'];
  assert.deepEqual(check({ functions: c, same }), {
    code: 1,
    out: lines(
      'FUNCTIONS OK 71',
      `DIFF F03 state: "extend" here, "build" in the --same file ${EDIT}`,
      `DIFF F04 functions: only in the contract ${EDIT}`,
      `DIFF F72 functions: only in the --same file ${EDIT}`,
      `DIFF check:s support: reason differs ${EDIT}`,
      `DIFF tool:b support: only in the contract ${EDIT}`,
      `DIFF tool:z support: only in the --same file ${EDIT}`,
      'SAME FAIL 6',
    ),
    err: '',
  });
});

test('--same prints both results when the contract has a gap', () => {
  const c = withChange((x) => { x.functions.F44.due = ''; });
  assert.deepEqual(check({ functions: c, same: decided(c) }), { code: 1, out: lines(`FAIL F44 due: missing or empty ${EDIT}`, 'FUNCTIONS FAIL 1', 'SAME 71'), err: '' });
});

// [content of a file, or null for no file; the problem it must be named with]
const UNUSABLE = [[null, 'missing'], ['{', 'not JSON'], ['[]', 'wrong shape'], ['null', 'wrong shape']];
const NOT_A_CONTRACT = [...UNUSABLE, ['{}', 'wrong shape'], ['{"functions":[],"support":{}}', 'wrong shape'], ['{"functions":{}}', 'wrong shape']];

test('a contract that is missing, not JSON or of another shape is one named line', () => {
  for (const [text, problem] of NOT_A_CONTRACT) fails(check({ functions: text }), `FAIL checks/functions.json: ${problem}`);
});

test('a --same file that is missing, not JSON or of another shape is one named line', () => {
  const root = temp();
  put(path.join(root, 'checks', 'functions.json'), contract());
  put(path.join(root, 'checks', 'liveness-triggers.json'), liveness());
  for (const [i, [text, problem]] of NOT_A_CONTRACT.entries()) {
    const file = path.join(root, `decided-${i}.json`);
    put(file, text);
    fails(run(['--root', root, '--same', file]), `FAIL ${file}: ${problem}`);
  }
});

test('a liveness map that is missing, not JSON or of another shape is one named line', () => {
  for (const [text, problem] of [...UNUSABLE, ['"map"', 'wrong shape']]) fails(check({ map: text }), `FAIL checks/liveness-triggers.json: ${problem}`);
});

test('a line break in a value, an id or a component name is a space, so a gap stays one line', () => {
  fails(check({ functions: withChange((c) => { c.functions.F03.state = 'extend\n'; }) }), `FAIL F03 state: unknown "extend " ${EDIT}`);
  fails(check({ functions: withChange((c) => { c.functions['F72\nx'] = { ...c.functions.F03 }; }) }), `FAIL F72 x functions: id outside F01 to F71 ${EDIT}`);
  fails(check({ functions: withChange((c) => { c.functions.F03.components = ['tool:gho\nst']; }) }), `FAIL F03 components: tool:gho st is not in checks/liveness-triggers.json ${EDIT}`);
});

test('a run of line breaks in a DIFF line is one space', () => {
  const same = decided(contract());
  same.functions['F72\r\n\r\nx'] = { state: 'build', components: [] };
  assert.deepEqual(check({ same }), { code: 1, out: lines('FUNCTIONS OK 71', `DIFF F72 x functions: only in the --same file ${EDIT}`, 'SAME FAIL 1'), err: '' });
});

// The contract as text, with empty blocks of an id written before its own: JSON.parse keeps only the last.
const repeated = (id, times) => JSON.stringify(contract()).replace('"functions":{', `"functions":{${`"${id}" : {},`.repeat(times)}`);

test('an id written more than once fails and is named once, although its last block is sound', () => {
  for (const times of [1, 2]) fails(check({ functions: repeated('F20', times) }), `FAIL F20 functions: written twice ${EDIT}`);
});

test('an id written with a JSON escape counts as the id it decodes to', () => {
  for (const text of [repeated('F\\u00320', 1), repeated('\\u004620', 1)]) fails(check({ functions: text }), `FAIL F20 functions: written twice ${EDIT}`);
});

test('a text that quotes an id is not a repeat', () => {
  passes(check({ functions: withChange((c) => { c.functions.F44.due = 'the "F03": case'; }) }));
});

test('--same fails on a component repeated in one list and names the function', () => {
  const same = decided(contract());
  same.functions.F01.components = ['tool:a', 'tool:a'];
  assert.deepEqual(check({ same }), { code: 1, out: lines('FUNCTIONS OK 71', `DIFF F01 components: ["tool:a"] here, ["tool:a","tool:a"] in the --same file ${EDIT}`, 'SAME FAIL 1'), err: '' });
});

test('a folder given as --same is one line that says it cannot be read', () => {
  const root = temp();
  put(path.join(root, 'checks', 'functions.json'), contract());
  put(path.join(root, 'checks', 'liveness-triggers.json'), liveness());
  fails(run(['--root', root, '--same', root]), `FAIL ${root}: cannot be read (EISDIR)`);
});

test('a wrong argument prints the usage and exits 2', () => {
  for (const args of [['--nope'], ['--nope', 'x'], ['extra'], ['--root'], ['--same'], ['--root', '--same'], ['--root', '']]) {
    assert.deepEqual(run(args), { code: 2, out: '', err: 'usage: node checks/check-functions.mjs [--root <dir>] [--same <file>]\n' }, args.join(' '));
  }
});

test('this repository passes, with KAIZEN_ROOT pointing elsewhere', () => {
  passes(run([], { KAIZEN_ROOT: temp() }));
});
