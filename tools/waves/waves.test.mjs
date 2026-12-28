import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { main, planWaves } from './waves.mjs';

const script = fileURLToPath(new URL('./waves.mjs', import.meta.url));
const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const run = (...args) => {
  const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout.replace(/\r\n/g, '\n'), err: r.stderr.replace(/\r\n/g, '\n') };
};
const waves = (name) => {
  const r = run(fixture(name), '--json');
  assert.equal(r.code, 0, r.err);
  const data = JSON.parse(r.out);
  return { ...data, waves: data.waves.map((w) => w.map((t) => t.id)) };
};

test('a wave table gives numbered waves, the critical path and the total', () => {
  const r = run(fixture('wave.md'));
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, [
    'Running now: T1 (90 min), T5 (45 min), T6 (60 min)',
    'Wave 1: T2 (45 min), T7 (20 min)',
    'Wave 2: T3 (30 min), T4 (60 min)',
    'Waiting for running tasks: T4 waits for T1',
    'Critical path: T1 -> T4 (150 min)',
    'Total: 350 min',
    '',
  ].join('\n'));
});

test('--json prints the same data', () => {
  const r = run(fixture('wave.md'), '--json');
  assert.equal(r.code, 0, r.err);
  const task = (id, minutes) => ({ id, minutes });
  assert.deepEqual(JSON.parse(r.out), {
    running: [task('T1', 90), task('T5', 45), task('T6', 60)],
    waves: [
      [task('T2', 45), task('T7', 20)],
      [task('T3', 30), task('T4', 60)],
    ],
    waiting: [{ id: 'T4', for: ['T1'] }],
    sharing: [],
    notStartable: [],
    criticalPath: { tasks: ['T1', 'T4'], minutes: 150 },
    totalMinutes: 350,
  });
});

test('paths conflict when equal or when a folder contains the other, and the critical path follows conflicts', () => {
  const data = waves('overlap.md');
  assert.deepEqual(data.waves, [['T1', 'T3', 'T5', 'T6', 'T7'], ['T2'], ['T4'], ['T8']]);
  assert.deepEqual(data.criticalPath, { tasks: ['T1', 'T2', 'T4', 'T8'], minutes: 240 });
});

test('done and dropped rows are skipped; Depends and "after" give the dependencies', () => {
  const data = waves('depends.md');
  assert.deepEqual(data.waves, [['T3', 'T5', 'T7'], ['T4'], ['T6']]);
  assert.deepEqual(data.criticalPath, { tasks: ['T5', 'T4', 'T6'], minutes: 90 });
  assert.equal(data.totalMinutes, 105);
});

test('"depends on" in Detail gives dependencies, as in the task table template', () => {
  assert.deepEqual(waves('template.md').waves, [['T1', 'T4'], ['T2'], ['T3']]);
  const r = run(fixture('template-unknown.md'));
  assert.equal(r.code, 1);
  assert.equal(r.err, 'waves: unknown dependency id: T9 (named by T1)\n');
});

test('table order breaks ties inside a wave', () => {
  assert.deepEqual(waves('order.md').waves, [['T2', 'T4'], ['T1'], ['T3']]);
});

test('reads the first table with Task and Files, outside code fences', () => {
  assert.deepEqual(waves('select.md').waves, [['T1'], ['T2']]);
});

test('an unknown dependency id exits 1 and names every one', () => {
  const r = run(fixture('unknown.md'));
  assert.equal(r.code, 1);
  assert.equal(r.out, '');
  assert.equal(r.err, 'waves: unknown dependency id: T9 (named by T1), X7 (named by T2)\n');
});

test('a dependency cycle exits 1 and names its ids only', () => {
  const r = run(fixture('cycle.md'));
  assert.equal(r.code, 1);
  assert.equal(r.out, '');
  assert.equal(r.err, 'waves: dependency cycle (each waits for the next): T1 -> T2 -> T3 -> T1\n');
});

test('a file without a Task and Files table exits 2 with one line', () => {
  const r = run(fixture('no-table.md'));
  assert.equal(r.code, 2);
  assert.equal(r.out, '');
  assert.match(r.err, /^waves: [^\n]*no table with Task and Files columns\n$/);
});

test('a missing file and a wrong argument exit 2', () => {
  const missing = run(fixture('absent.md'));
  assert.equal(missing.code, 2);
  assert.match(missing.err, /^waves: cannot read [^\n]*\n$/);
  for (const args of [[], [fixture('wave.md'), '--nope'], [fixture('wave.md'), fixture('order.md')]]) {
    const r = run(...args);
    assert.equal(r.code, 2, JSON.stringify(args));
    assert.match(r.err, /^usage: /);
  }
});

test('the plan is not written', () => {
  const file = fixture('wave.md');
  const before = { text: fs.readFileSync(file, 'utf8'), at: fs.statSync(file).mtimeMs };
  assert.equal(run(file).code, 0);
  assert.deepEqual({ text: fs.readFileSync(file, 'utf8'), at: fs.statSync(file).mtimeMs }, before);
});

// Plans written inline: a header such as 'Task | Files' and rows in the same form.
const table = (header, ...rows) => [header, header.split('|').map(() => '---').join('|'), ...rows].map((r) => `| ${r} |`).join('\n');
const ids = (text) => planWaves(text).waves.map((w) => w.map((t) => t.id));
const refused = (text, message, exitCode = 1) => assert.throws(() => planWaves(text), { message, exitCode }, text);
const files = (a, b) => table('Task | Files', `T1 | ${a}`, `T2 | ${b}`);
const share = (a, b) => assert.deepEqual(ids(files(a, b)), [['T1'], ['T2']], `${a} <> ${b}`);
const apart = (a, b) => assert.deepEqual(ids(files(a, b)), [['T1', 'T2']], `${a} <> ${b}`);
const unread = (cell, why) => refused(files(cell, 'z.js'), `T1: cannot read the files in "${cell}": ${why}`);

test('words around a path are refused', () => {
  const r = run(fixture('shared.md'));
  assert.equal(r.code, 1);
  assert.match(r.err, /^waves: T2: cannot read the files in "[^\n]*": "one row in catalog\/tools\.md" is not one plain relative path\n$/);
});

test('a line suffix or one note does not hide a shared file, anything else around a path is refused', () => {
  share('a.js:10-20', 'a.js');
  share('a.js:7', 'a.js');
  share('a.js(note)', 'a.js');
  share('`src/a.js`(one line)', 'src/a.js');
  share('`src/a.js:3` (one line, two words)', 'src/a.js');
  for (const cell of ['a.js and b.js', '`a.js` `b.js`', 'a.js + b.js', 'a.js<br>b.js', 'the end of a.js:7.', 'a.js new file', 'a.js (x) (y)']) {
    unread(cell, `"${cell}" is not one plain relative path`);
  }
});

test('an entry whose path cannot be read is refused', () => {
  const not = (entry) => `"${entry}" is not one plain relative path`;
  unread('the hooks', not('the hooks'));
  unread('a.js, their test files', not('their test files'));
  unread('a.js, ...', not('...'));
  unread('[a.js](docs/x)', not('[a.js](docs/x)'));
  unread('a.js#L10', not('a.js#L10'));
  unread('b.js and a.js:render', not('b.js and a.js:render'));
  unread('src/a.js#L10', not('src/a.js#L10'));
  unread('a.js (note, b.js', 'a parenthesis has no partner');
  unread('a.js), b.js', 'a parenthesis has no partner');
  const r = run(fixture('unread.md'));
  assert.deepEqual(r, { code: 1, out: '', err: `waves: T1: cannot read the files in "the hooks": ${not('the hooks')}\n` });
});

test('a bare name is refused, a finished row is not read', () => {
  unread('Makefile', '"Makefile" is not one plain relative path');
  share('./Makefile', './Makefile');
  assert.deepEqual(ids(table('Task | State | Files', 'T1 | done | the hooks, TBD', 'T2 | pending | a.js')), [['T2']]);
});

test('equivalent paths conflict, and the whole repository conflicts with every path', () => {
  for (const same of ['src/./a.js', 'src//a.js', 'src/x/../a.js']) share(same, 'src/a.js');
  share('a/../x', './x');
  share('./', 'docs/a.md');
  share('docs/a.md', 'src/..');
  for (const cell of ['src\\a.js', '.']) unread(cell, `"${cell}" is not one plain relative path`);
  unread('../a.js', '"../a.js" leaves the repository');
});

test('an empty marker beside a real path keeps the path', () => {
  for (const cell of ['none, a.js', 'none; a.js', 'item folder only, a.js', 'a.js, none']) share(cell, 'a.js');
});

test('TBD in Files is refused', () => {
  for (const cell of ['TBD', 'a.js, tbd', 'a.js (rest Tbd)']) unread(cell, 'TBD names no path');
  apart('docs/tbd.md', 'a.js');
});

const chain = (detail) => table('Task | Files | Detail', 'T1 | a.js |', 'T2 | b.js | after T1', `T3 | c.js | ${detail}`);

test('a "Depends on" or "Dependencies" column is read as Depends', () => {
  for (const name of ['Depends on', 'Dependencies']) {
    assert.deepEqual(ids(table(`Task | Files | ${name}`, 'T1 | a.js |', 'T2 | b.js | T1')), [['T1'], ['T2']], name);
  }
});

test('ids after "after" may be joined by a slash, a plus or a space', () => {
  for (const detail of ['after T1/T2', 'after T1 + T2', 'after T1 T2', 'depends on T1 / T2']) {
    assert.deepEqual(ids(chain(detail)), [['T1'], ['T2'], ['T3']], detail);
  }
});

test('anything but an id after "after" is refused', () => {
  const cases = [
    ['after both T1 and T2', 'both'], ['after row T1 lands', 'row'], ['after T1 (merged), T2', 'merged'], ['depends on: T1', ':'],
    ['after T1–T2', 'T1–T2'], ['after T1, then T2', 'then'], ['after the T1-based work', 'the'], ['after both, e.g. T2', 'both'],
    ['starts after the release of D3; T2 reviews it', 'the'],
  ];
  for (const [detail, word] of cases) refused(chain(detail), `T3: cannot read the dependencies in "${detail}": "${word}" is not an id of the table`);
  refused(table('Task | Files | Depends', 'T1 | a.js |', 'T2 | b.js | (T1'), 'T2: cannot read the dependencies in "(T1": a parenthesis has no partner');
});

test('a plan whose estimates are all 0 still has a critical path, the longest chain', () => {
  const plan = planWaves(table('Task | Files | Detail',
    'T3 | c.js | est 0 min', 'T1 | a.js | est 0 min', 'T2 | b.js | after T1; est 0 min', 'T4 | d.js | after T3 and T2; est 0 min'));
  assert.deepEqual(plan.criticalPath, { tasks: ['T1', 'T2', 'T4'], minutes: 0 });
});

test('wave 1 can start now: a task on the file of a running one is not in it, a task on other files is', () => {
  const r = run(fixture('running.md'));
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, [
    'Running now: T2 (60 min)',
    'Wave 1: T3 (60 min)',
    'Wave 2: T1 (60 min)',
    'Waiting for running tasks: T1 waits for T2',
    'Critical path: T2 -> T1 (120 min)',
    'Total: 180 min',
    '',
  ].join('\n'));
});

test('when nothing can start now wave 1 says none', () => {
  const plan = table('Task | State | Files', 'T1 | pending | a.js', 'T2 | in progress | a.js');
  assert.deepEqual(planWaves(plan).waves, [[], [{ id: 'T1', minutes: 60 }]]);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'waves-'));
  const file = path.join(scratch, 'plan.md');
  fs.writeFileSync(file, plan);
  try {
    assert.match(run(file).out, /^Running now: T2 \(60 min\)\nWave 1: none\nWave 2: T1 \(60 min\)\n/);
  } finally {
    fs.unlinkSync(file);
    fs.rmdirSync(scratch);
  }
});

test('a later wave still keeps tasks on one file apart, and each waiting task is named once', () => {
  const plan = planWaves(table('Task | State | Files | Depends',
    'T1 | in progress | a.js |', 'T2 | in progress | b.js |', 'T3 | pending | a.js, b.js | T1',
    'T4 | pending | a.js |', 'T5 | pending | c.js | T4'));
  assert.deepEqual(plan.waves.map((w) => w.map((x) => x.id)), [[], ['T3'], ['T4'], ['T5']]);
  assert.deepEqual(plan.waiting, [{ id: 'T3', for: ['T1', 'T2'] }, { id: 'T4', for: ['T1'] }]);
});

test('a task that waits for a running one comes after it, and a cycle through a running one is still found', () => {
  const plan = planWaves(table('Task | State | Files | Depends',
    'T1 | pending | a.js | T2', 'T2 | In Progress (round 2) | b.js | T3', 'T3 | pending | c.js |'));
  assert.deepEqual(plan.running, [{ id: 'T2', minutes: 60 }]);
  assert.deepEqual(plan.waves.map((w) => w.map((t) => t.id)), [['T3'], ['T1']]);
  assert.deepEqual(plan.waiting, [{ id: 'T1', for: ['T2'] }]);
  assert.deepEqual(plan.criticalPath, { tasks: ['T2', 'T1'], minutes: 120 });
  refused(table('Task | State | Files | Depends', 'T1 | pending | a.js | T2', 'T2 | in progress | b.js | T1'),
    'dependency cycle (each waits for the next): T1 -> T2 -> T1');
});

test('rows left after a blank line are refused', () => {
  const split = (gap) => `${table('Task | Files', 'T1 | a.js')}\n${gap}| T2 | b.js |\n`;
  refused(split('\n'), 'T2: the table continues after a blank line (line 5): "| T2 | b.js |"');
  refused(split('\n\n'), 'T2: the table continues after a blank line (line 6): "| T2 | b.js |"');
  refused('Task | Files\n---|---\nT1 | a.js\n\nT2 | b.js\n', 'T2: the table continues after a blank line (line 5): "T2 | b.js"');
  const first = table('Task | Files', 'T1 | a.js');
  assert.deepEqual(ids(`${first}\n\n${table('Task | State', 'Z1 | pending')}\n`), [['T1']]);
  assert.deepEqual(ids(`${first}\n\nRun \`a | b\` next.\n`), [['T1']]);
  assert.deepEqual(ids(`${first}\n\n\`\`\`\n| T2 | b.js |\n\`\`\`\n`), [['T1']]);
});

test('a pipe in a code span that splits a row is refused, an escaped one is not', () => {
  const header = 'Task | Validator | Files';
  const row = 'T1 | `a | b` | x.js';
  refused(table(header, row), `T1: a pipe inside a code span splits the row on line 3 (write it as \\|): "| ${row} |"`);
  const short = '| T1 | `a | b` | x.js |';
  refused(table('Task | Validator | Files | State', 'T1 | `a | b` | x.js'), `T1: a pipe inside a code span splits the row on line 3 (write it as \\|): "${short}"`);
  assert.deepEqual(ids(table(header, 'T1 | `a \\| b` | x.js', 'T2 | `c` | `x.js`')), [['T1'], ['T2']]);
});

test('a marker is accepted only as it is', () => {
  apart('Item Folder Only', 'b.js');
  apart('NONE', 'b.js');
  for (const cell of ['item folder only: a.js', 'none (read-only)']) unread(cell, `"${cell}" is not one plain relative path`);
});

test('a semicolon separates entries like a comma', () => {
  share('lib/x.js; a.js', 'lib/x.js');
});

test('a path with parentheses in its names is refused', () => {
  for (const cell of ['app/(shop)/page.js', '(shop)/page.js', 'docs/a(1).md', 'app/(shop)']) {
    unread(cell, `"${cell}" is not one plain relative path`);
  }
});

test('an id that does not look like one is read when the table has it', () => {
  assert.deepEqual(ids(table('Task | Files | Detail', 'base | a.js |', 'next | b.js | after base')), [['base'], ['next']]);
});

test('"&" joins ids after "after"', () => {
  for (const detail of ['after T1&T2', 'after T1 & T2']) assert.deepEqual(ids(chain(detail)), [['T1'], ['T2'], ['T3']], detail);
});

test('the Depends cell takes "&" and "+" between ids, not ";"', () => {
  const plan = (list) => table('Task | Files | Depends', 'T1 | a.js |', 'T2 | b.js |', `T3 | c.js | ${list}`);
  for (const list of ['T1&T2', 'T1+T2']) assert.deepEqual(ids(plan(list)), [['T1', 'T2'], ['T3']], list);
  refused(plan('T1;T2'), 'T3: cannot read the dependencies in "T1;T2": "T1;T2" is not an id of the table');
});

test('only "-", "none" and an empty Depends cell mean no dependency', () => {
  const plan = (cell) => table('Task | Files | Depends', 'T1 | a.js |', `T2 | b.js | ${cell}`);
  for (const cell of ['', '-', 'None']) assert.deepEqual(ids(plan(cell)), [['T1', 'T2']], cell);
  for (const cell of ['TBD', '—', 'n/a']) assert.throws(() => planWaves(plan(cell)), { message: /^T2: cannot read the dependencies in /, exitCode: 1 }, cell);
});

test('the estimate is read in any letter case', () => {
  assert.equal(planWaves(table('Task | Files | Detail', 'T1 | a.js | EST 8 MIN')).totalMinutes, 8);
});

test('between equal chains the critical path is the first in table order', () => {
  assert.deepEqual(planWaves(files('a.js', 'b.js')).criticalPath, { tasks: ['T1'], minutes: 60 });
});

test('an unexpected error is not reported as a plan error', (t) => {
  t.mock.method(console, 'log', () => { throw new Error('boom'); });
  assert.throws(() => main([fixture('order.md')]), /boom/);
});

test('a cell longer than 10000 characters is refused', () => {
  const long = (n) => table('Task | Files | Detail', `T1 | a.js | ${'`'.repeat(n)}`);
  assert.deepEqual(ids(long(10000)), [['T1']]);
  refused(long(10001), 'line 3 has a cell longer than 10000 characters', 2);
});

test('runs when started through a folder link', (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'waves-'));
  const link = path.join(scratch, 'link');
  fs.symlinkSync(path.dirname(script), link, 'junction');
  t.after(() => {
    fs.unlinkSync(link);
    fs.rmdirSync(scratch);
  });
  const r = spawnSync(process.execPath, [path.join(link, 'waves.mjs'), fixture('order.md')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^Wave 1: T2 /);
});

test('a glob or braces in a Files entry are refused', () => {
  const cases = [
    ['src/*.js', 'src/*.js'], ['src/**', 'src/**'], ['a.js, *', '*'], ['src/a?.js', 'src/a?.js'],
    ['b.js, src/{a,c}.js', 'src/{a,c}.js'], ['{a,b}', '{a,b}'], ['one row in docs/*.md', 'one row in docs/*.md'],
    ['src/{a.js', 'src/{a.js'],
  ];
  for (const [cell, entry] of cases) unread(cell, `"${entry}" holds a glob or braces`);
  unread('**a.js**', '"**a.js**" holds a glob or braces');
  apart('a.js (every *.md?)', 'b.js');
});

test('a Files entry is one plain relative path', () => {
  const cells = [
    'all', 'unknown', 'TBC', 'a.js, etc.', '(same as T2)', 'a.md/b.md', 'a.js+b.js', 'a.js&b.js', '[src/a.js](https://x.test)',
    '“src/a.js”', 'my\\_file.js', '_src/a.js_', '/src/a.js', 'C:/x/src/a.js', 'src/...', 'src/…', 'src/a.js.', 'all .md files',
    'src: a.js', 'branch team/topic at abc1234', 'src', '', '-', 'n/a', 'a.js,',
  ];
  for (const cell of cells) assert.throws(() => planWaves(files(cell, 'z.js')), { message: /^T1: cannot read the files in /, exitCode: 1 }, cell);
  unread('a.js,', 'an entry is empty');
  for (const cell of ['a.js', '`a.js`', '`a.js` (new)', 'a.js:12', '`a.js:10-20`', 'src/', './Makefile', '.gitignore', '.github/x.yml']) {
    assert.deepEqual(ids(files(cell, 'other/z.js')), [['T1', 'T2']], cell);
  }
});

test('a row or a line that does not fit the table is refused', () => {
  refused(table('Task | Detail | Files', 'T1 | choose a | b | x.js'), 'T1: line 3 has 4 cells where the header has 3: "| T1 | choose a | b | x.js |"');
  refused(table('Task | Detail | Files', 'T1 | x.js'), 'T1: line 3 has 2 cells where the header has 3: "| T1 | x.js |"');
  const first = table('Task | Files', 'T1 | a.js');
  for (const line of ['<!-- second half -->', 'and these too', '```']) {
    refused(`${first}\n${line}\n| T2 | a.js |\n`, `line 4 is inside the table and is not a row (leave a blank line after the table): "${line}"`);
  }
  refused(`${first}\n## More\n| T2 | a.js |\n`, 'T2: the table continues after a heading (line 5): "| T2 | a.js |"');
  assert.deepEqual(ids(`${first}\n## Next\n\nText.\n`), [['T1']]);
  refused(table('Task | Files', 'T1 | a.js', ' | b.js'), 'line 4 has an empty Task cell: "|  | b.js |"');
  refused(table('Task | Files | Files', 'T1 | a.js | b.js'), 'the table has two "files" columns');
});

test('the Depends cell is a list of ids, whatever parentheses or emphasis surround them', () => {
  const plan = (list) => table('Task | Files | Depends', 'T1 | a.js |', 'T2 | b.js |', `T3 | c.js | ${list}`);
  for (const list of ['(T1), (T2)', 'T1 (and T2)', 'T1/T2', '_T1_ & **T2**']) assert.deepEqual(ids(plan(list)), [['T1', 'T2'], ['T3']], list);
  refused(plan('T1 (merged)'), 'T3: cannot read the dependencies in "T1 (merged)": "merged" is not an id of the table');
});

test('a shortened list after "after" is refused, and emphasis is stripped', () => {
  for (const [detail, word] of [['after T1/2', '2'], ['after T1–2', 'T1–2']]) {
    refused(chain(detail), `T3: cannot read the dependencies in "${detail}": "${word}" is not an id of the table`);
  }
  refused(chain('after T1-2'), 'unknown dependency id: T1-2 (named by T3)');
  refused(chain('wait after'), 'T3: cannot read the dependencies in "wait after": nothing is listed after "after"');
  assert.deepEqual(ids(chain('after _T2_. Then the rest')), [['T1'], ['T2'], ['T3']]);
});

test('the id is the first word of the Task cell, without marks or one trailing colon, dot or comma', () => {
  const plan = planWaves(table('Task | Files | Depends',
    'A1: Export | a.js |', '✅ A2. Import | b.js | A1', '_A3_, Report | c.js | A2'));
  assert.deepEqual(plan.waves.map((w) => w.map((t) => t.id)), [['A1'], ['A2'], ['A3']]);
});

test('a State that is not one of the six words is refused', () => {
  const plan = (state) => table('Task | State | Files', `T1 | ${state} | a.js`, 'T2 | pending | a.js');
  for (const state of ['✅ done', '🔄 in progress', 'finished', 'in-progress', '~~done~~', 'done (a) (b)', '']) {
    refused(plan(state), `T1: cannot read the State "${state}": write one of done, dropped, in progress, pending, question, blocked`);
  }
  for (const state of ['_done_', 'Dropped (not needed)']) assert.deepEqual(ids(plan(state)), [['T2']], state);
  assert.deepEqual(planWaves(plan('**In Progress** (pane)')).running, [{ id: 'T1', minutes: 60 }]);
});

test('a task in question or blocked is not placed, nor is one that waits for it', () => {
  const text = table('Task | State | Files | Depends',
    'T1 | blocked | a.js |', 'T2 | question | b.js |', 'T3 | pending | c.js | T1', 'T4 | pending | d.js | T3',
    'T5 | pending | a.js |');
  const plan = planWaves(text);
  assert.deepEqual(plan.waves.map((w) => w.map((t) => t.id)), [['T5']]);
  assert.deepEqual(plan.notStartable, [
    { id: 'T1', state: 'blocked', for: [] }, { id: 'T2', state: 'question', for: [] },
    { id: 'T3', state: 'pending', for: ['T1'] }, { id: 'T4', state: 'pending', for: ['T3'] },
  ]);
  assert.deepEqual(plan.criticalPath, { tasks: ['T5'], minutes: 60 });
  assert.equal(plan.totalMinutes, 300);
});

test('running tasks on one file and tasks that cannot start each get their line', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'waves-'));
  const file = path.join(scratch, 'plan.md');
  fs.writeFileSync(file, table('Task | State | Files | Depends',
    'T1 | in progress | a.js |', 'T2 | in progress | a.js |', 'T3 | blocked | b.js |', 'T4 | pending | c.js | T3'));
  try {
    assert.equal(run(file).out, [
      'Running now: T1 (60 min), T2 (60 min)',
      'Running tasks that share a file: T1 and T2',
      'Not startable: T3 (blocked), T4 (pending, waits for T3)',
      'Critical path: T1 (60 min)',
      'Total: 240 min',
      '',
    ].join('\n'));
  } finally {
    fs.unlinkSync(file);
    fs.rmdirSync(scratch);
  }
});

test('a second table with Task and Files columns is refused, another kind of table is not', () => {
  const first = table('Task | Files', 'T1 | a.js');
  const second = 'line 5 starts a second table with Task and Files columns (the first is on line 1): keep one task table in the file';
  refused(`${first}\n\n${table('Task | Files', 'Z1 | z.js')}\n`, second);
  refused(`<!--\n\n${table('Task | Files', 'Z1 | z.js')}\n\n-->\n\n${first}\n`,
    'line 9 starts a second table with Task and Files columns (the first is on line 3): keep one task table in the file');
  refused(`Example:\n\n${table('Task | Files', 'Z1 | z.js').replace(/^/gm, '    ')}\n\n${first}\n`,
    'line 7 starts a second table with Task and Files columns (the first is on line 3): keep one task table in the file');
  assert.deepEqual(ids(`${first}\n\n${table('Task | State', 'Z1 | pending')}\n\n${table('Risk | Answer', 'R1 | none')}\n`), [['T1']]);
});

test('a table line outside every table is refused, whatever stands before it', () => {
  const first = table('Task | Files', 'T1 | a.js');
  for (const between of ['Second half:', '<!-- second half -->', '```\nx\n```', '---', table('K | V', 'x | y')]) {
    const text = `${first}\n\n${between}\n\n| T2 | a.js |\n`;
    const line = text.split('\n').indexOf('| T2 | a.js |') + 1;
    refused(text, `line ${line} is a table line outside any table: "| T2 | a.js |"`);
  }
  const short = `| Task | Files |\n|--|--|\n| T1 | a.js |\n\n${table('Task | Files', 'Z1 | z.js')}\n`;
  refused(short, 'line 1 is a table line outside any table: "| Task | Files |"');
  refused(`Task | Files\n--|--\nT1 | a.js\n\n${first}\n`, 'line 2 is a table line outside any table: "--|--"');
  refused('Task | Files\n---|---\nT1 | a.js\n\nMore:\n\nT2 | a.js\n', 'line 7 is a table line outside any table: "T2 | a.js"');
});

test('a column name outside the fixed list is refused', () => {
  const list = 'task, state, validator, expected, files, detail, updated, risk, depends, depends on, dependencies';
  for (const name of ['_Depends_', 'Depends:', 'Depends  on', 'Dependency', 'After', 'Waits for', 'Blocked by', 'Details', 'Status', '_State_']) {
    refused(table(`Task | Files | ${name}`, 'T1 | a.js |'),
      `line 1: "${name}" is not a column name the tool reads; use: ${list}`);
  }
  assert.deepEqual(ids(table(`**Task** | ${list.split(', ').slice(1).join(' | ')}`,
    'T1 | pending | | | a.js | | | | | |')), [['T1']]);
});

test('emphasis or a code tick on "after" does not hide the dependency', () => {
  for (const detail of ['_after T2_', '_after_ T2', '__after__ T2', '_depends on T2_', '_depends_ on T2', 'after`T2`', '`after`T2', '**after**T2']) {
    assert.deepEqual(ids(chain(detail)), [['T1'], ['T2'], ['T3']], detail);
  }
  const under = table('Task | Files | Detail', 'A_1 | a.js |', 'B1 | b.js | _after A_1_');
  assert.deepEqual(ids(under), [['A_1'], ['B1']]);
});

test('the task table templates are tables the tool can plan', () => {
  for (const name of ['tasks.md', 'plan.md']) {
    const r = run(fileURLToPath(new URL(`../../templates/${name}`, import.meta.url)));
    assert.equal(r.code, 0, `${name}: ${r.err}`);
    assert.match(r.out, /^Wave 1: T1 \(\d+ min\)$/m, name);
  }
});

test('an id in more than one row is refused with both lines, whatever the state of the rows', () => {
  const twice = 'T1: this id is in two rows, on line 3 and on line 4: give each task its own id';
  refused(table('Task | Files', 'T1 | a.js', 'T1 | b.js'), twice);
  refused(table('Task | Files', '**T1**: Export | a.js', 'T1 Import | b.js'), twice);
  for (const [first, second] of [['done', 'pending'], ['pending', 'dropped'], ['done', 'done'], ['dropped', 'done']]) {
    refused(table('Task | State | Files', `T1 | ${first} | a.js`, `T1 | ${second} | b.js`), twice);
  }
  assert.deepEqual(ids(table('Task | Files', 'T1 | a.js', 't1 | b.js')), [['T1', 't1']]);
});

const unreadDetail = (detail, why) => refused(chain(detail), `T3: cannot read the dependencies in "${detail}": ${why}`);

test('a parenthesis left open in the list after "after" is refused, a closing one alone is not', () => {
  for (const detail of ['after (T1; T2)', 'after (T1. T2)', 'depends on (T1', 'after T1) and (T2', 'after T1 (']) {
    unreadDetail(detail, 'a parenthesis has no partner');
  }
  for (const detail of ['Build it (after T2)', 'after (T1) and (T2)', 'after (T1, T2). Then the review']) {
    assert.deepEqual(ids(chain(detail)), [['T1'], ['T2'], ['T3']], detail);
  }
});

test('a list after "after" that ends in a joiner is refused', () => {
  const cases = [
    ['after T1,', ','], ['after T1 /', '/'], ['after T1 +', '+'], ['after T1&', '&'], ['after T1 and', 'and'],
    ['after T1, AND; T2 reviews it', 'AND'], ['depends on T1,. Then the rest', ','], ['(after T1 and)', 'and'], ['after and', 'and'],
  ];
  for (const [detail, joiner] of cases) unreadDetail(detail, `the list ends with "${joiner}" and no id after it`);
  const named = table('Task | Files | Detail', 'brand | a.js |', 'b | b.js | after brand');
  assert.deepEqual(ids(named), [['brand'], ['b']]);
});

test('more than one estimate in a Detail cell is refused', () => {
  const plan = (detail) => table('Task | Files | Detail', `T1 | a.js | ${detail}`);
  for (const detail of ['est 5 min, est 10 min', 'est 5 min; EST 5 MIN']) {
    refused(plan(detail), `T1: the Detail cell has more than one estimate, keep one "est N min": "${detail}"`);
  }
  assert.equal(planWaves(plan('est 5 min, was estimated 10 min')).totalMinutes, 5);
});

test('a delimiter row too short for a table is refused with its line, not reported as no table', (t) => {
  const short = '| Task | Files |\n|--|--|\n| T1 | a.js |\n';
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'waves-'));
  const file = path.join(scratch, 'plan.md');
  fs.writeFileSync(file, short);
  t.after(() => {
    fs.unlinkSync(file);
    fs.rmdirSync(scratch);
  });
  assert.deepEqual(run(file), { code: 1, out: '', err: 'waves: line 2 is a table line outside any table: "|--|--|"\n' });
  refused(`${table('K | V', 'x | y')}\n\nTask | Files\n--|--\nT1 | a.js\n`, 'line 6 is a table line outside any table: "--|--"');
  const none = 'no table with Task and Files columns';
  refused(`\`\`\`\n${short}\`\`\`\n`, none, 2);
  refused(`${table('K | V', 'x | y')}\n\nA rule:\n\n---\n`, none, 2);
});

test('ids alone after the ";" that ends a list are refused, other text there is not', () => {
  const left = (detail, text) => unreadDetail(detail, `"${text}" after the ";" that ends the list is not read: join the ids with commas`);
  left('after T1; T2', 'T2');
  left('after T1;T2; est 30 min', 'T2');
  left('(after T1; T2)', 'T2');
  left('after T1; T1 and T2. Then the review', 'T1 and T2');
  left('depends on `T1`; **T2**', 'T2');
  for (const detail of ['S4 (after T1; est 30 min)', 'after T1;', 'after T1; T2 reviews it', 'after T1; S4', 'after T1; none']) {
    assert.deepEqual(ids(chain(detail)), [['T1'], ['T2', 'T3']], detail);
  }
  for (const detail of ['after T1, T2; est 30 min', 'after T2; then the review', 'after T2. T1; review']) {
    assert.deepEqual(ids(chain(detail)), [['T1'], ['T2'], ['T3']], detail);
  }
});

test('two ids glued by a dot are refused, never read as one', () => {
  unreadDetail('after T1.T2', '"T1.T2" is not an id of the table');
  // No mark behind the dot: the list is not cut there, and the word itself is refused.
  unreadDetail('after **T1**.T2', '".T2" is not an id of the table');
  for (const detail of ['after `T1`.`T2`', 'after T1.**T2**', 'after _T1_._T2_', 'depends on (`T1`).`T2`', 'after T1**.**T2']) {
    unreadDetail(detail, 'a dot glues "T2" to the list: separate the ids with commas');
  }
  unreadDetail('after `T1`.`T9`', 'a dot glues "T9" to the list: separate the ids with commas');
  const plan = (cell) => table('Task | Files | Depends', 'T1 | a.js |', 'T2 | b.js |', `T3 | c.js | ${cell}`);
  for (const cell of ['T1.T2', '`T1`.`T2`', 'T1.**T2**', '_T1_._T2_']) {
    assert.throws(() => planWaves(plan(cell)), { message: /^T3: cannot read the dependencies in /, exitCode: 1 }, cell);
  }
  for (const detail of ['after **T2.** Then the review', 'after `T2`. T1 reviews it', 'after `T2`.**Then** the review', '_after T2_.']) {
    assert.deepEqual(ids(chain(detail)), [['T1'], ['T2'], ['T3']], detail);
  }
});

test('an id of the table that holds a dot is still read', () => {
  const dotted = table('Task | Files | Depends | Detail',
    'T1.1 | a.js | |', 'T1.2 | b.js | T1.1 |', 'T2 | c.js | `T1.2` |', 'T3 | d.js | | after `T2`, **T1.2**. Then the rest',
    'T4 | e.js | | depends on T3 and T1.1.');
  assert.deepEqual(ids(dotted), [['T1.1'], ['T1.2'], ['T2'], ['T3'], ['T4']]);
  const glued = 'after `T1.1`.`T1.2`';
  refused(table('Task | Files | Detail', 'T1.1 | a.js |', 'T1.2 | b.js |', `T2 | c.js | ${glued}`),
    `T2: cannot read the dependencies in "${glued}": a dot glues "T1.2" to the list: separate the ids with commas`);
});

test('a one-column table in a file with no task table is no such table, not a stray line', () => {
  const none = 'no table with Task and Files columns';
  refused('# Risks\n\n| Risk |\n| --- |\n| R1 |\n', none, 2);
  refused('Risk |\n:---: |\nR1 |\n', none, 2);
  refused('| Risk |\n|--|\n| R1 |\n', 'line 2 is a table line outside any table: "|--|"');
  refused('| Task | Files |\n| --- |\n| T1 |\n', 'line 2 is a table line outside any table: "| --- |"');
});

test('a task table with no Files column exits 2 with the line of its header', () => {
  const lacks = (line) => `line ${line}: the first table with a Task column has no Files column: no table with Task and Files columns`;
  refused(`# Plan\n\n${table('Task | State', 'T1 | pending')}\n`, lacks(3), 2);
  refused(`${table('K | V', 'x | y')}\n\n${table('Task | State', 'T1 | pending')}\n\n${table('Task | Detail', 'A1 | x')}\n`, lacks(5), 2);
  refused(`${table('K | V', 'x | y')}\n`, 'no table with Task and Files columns', 2);
  assert.deepEqual(ids(table('Task | State | Files', 'T1 | pending | a.js')), [['T1']]);
});

const estimated = (detail) => table('Task | Files | Detail', `T1 | a.js | ${detail}`);

test('an estimate in hours, after a colon or in "minutes" is read', () => {
  const cases = [
    ['est 2 h', 120], ['est: 30 min', 30], ['est 30 minutes', 30], ['est: 2h', 120], ['**est** 30 min', 30],
    ['_est 30 min_', 30], ['est 2 h. 3 auditors', 120], ['no estimate', 60], ['estimated in 3 days', 60],
    ['the longest 3', 60], ['est: RED, then 2 runs', 60],
  ];
  for (const [detail, minutes] of cases) assert.equal(planWaves(estimated(detail)).totalMinutes, minutes, detail);
});

test('any other number after the word "est" is refused, not counted as 60', () => {
  const cases = [
    'est 30', 'est 2 hours', 'est 30 mins', 'est 2 days', 'est. 30 min', 'est ~30 min', 'est = 30 min', 'est 1.5 h',
    'est 1,500 min', 'est 1 h 30 min', 'est 30-45 min',
  ];
  for (const detail of cases) {
    refused(estimated(detail), `T1: cannot read the estimate in "${detail}": write "est N min", "est N minutes" or "est N h"`);
  }
  refused(estimated('est 2 h, est: 30 min'), 'T1: the Detail cell has more than one estimate, keep one "est N min": "est 2 h, est: 30 min"');
  assert.deepEqual(ids(table('Task | State | Files | Detail', 'T1 | done | a.js | est 2 days', 'T2 | pending | a.js |')), [['T2']]);
});

test('each of Task, State, Detail and Files appears once', () => {
  for (const name of ['Task', 'State', 'Detail', 'Files']) {
    refused(table(`Task | State | Files | Detail | ${name}`, 'T1 | pending | a.js | | x'),
      `the table has two "${name.toLowerCase()}" columns`);
  }
  assert.deepEqual(ids(table('Task | State | Files | Detail', 'T1 | pending | a.js |')), [['T1']]);
});

test('a full stop before a ";" or a ")" also ends the text behind the ";" of a list', () => {
  const left = (detail, text) => unreadDetail(detail, `"${text}" after the ";" that ends the list is not read: join the ids with commas`);
  left('(after T1; T2.)', 'T2');
  left('after T1; T2.; est 30 min', 'T2');
  const dotted = '(after T1; T1.2.)';
  refused(table('Task | Files | Detail', 'T1 | a.js |', 'T1.2 | b.js |', `T3 | c.js | ${dotted}`),
    `T3: cannot read the dependencies in "${dotted}": "T1.2" after the ";" that ends the list is not read: join the ids with commas`);
  assert.deepEqual(ids(chain('(after T2; est 5 min.)')), [['T1'], ['T2'], ['T3']]);
});

test('an id that ends in a mark is looked up as written behind a dot', () => {
  const plan = (detail) => table('Task | Files | Detail', 'T1 | a.js |', 'C# | b.js |', `T3 | c.js | ${detail}`);
  for (const detail of ['after `T1`.`C#`', 'after T1**.**C#.', 'after _T1_._C#_']) {
    refused(plan(detail), `T3: cannot read the dependencies in "${detail}": a dot glues "C#" to the list: separate the ids with commas`);
  }
  assert.deepEqual(ids(plan('after T1, C#')), [['T1', 'C#'], ['T3']]);
  assert.deepEqual(ids(plan('after `T1`.**Then** the review')), [['T1', 'C#'], ['T3']]);
});

const unreadEstimate = (detail) => refused(estimated(detail),
  `T1: cannot read the estimate in "${detail}": write "est N min", "est N minutes" or "est N h"`);
const minutesOf = (detail) => planWaves(estimated(detail)).totalMinutes;

test('a compound estimate or a range is refused, not read by its first part', () => {
  for (const detail of [
    'est 1 h + 30 min', 'est 1 h, 30 min', 'est 1 h and 30 min', 'est 1 h-2 h', 'est 30 min - 45 min', 'est 1 h to 2 h',
    'est 1 h or 90 min', 'est 1 h plus 30m', 'est 1 h (30 min)', 'est 1h30', 'est 1 h 30; risk normal', '(est 1 h 30)', 'est 1 h 1.5',
    'est. 30-45 min',
  ]) unreadEstimate(detail);
  for (const [detail, minutes] of [['est 1 h; 30 min later', 60], ['est 2 h. 30 min later', 120], ['est 30 min, then 2 h', 30]]) {
    assert.equal(minutesOf(detail), minutes, detail);
  }
});

test('a number behind the estimate that is no duration does not refuse it', () => {
  for (const detail of ['est 30 min 2 auditors', 'est 30 min 2026-12-28', 'est: 30 min, 2 auditors']) {
    assert.equal(minutesOf(detail), 30, detail);
  }
  unreadEstimate('est 30 min, 2');
});

test('the word "est" with no duration behind other punctuation is no estimate', () => {
  for (const detail of ['no est. 2 auditors', 'meeting 10:00 EST 2026-12-28', 'edit src/est/2.js', 'est; 3 passes']) {
    assert.equal(minutesOf(detail), 60, detail);
  }
  for (const detail of ['est. 30 min', 'est ~30 min', 'est 3 sprints']) unreadEstimate(detail);
  assert.equal(minutesOf('no est. 2 auditors; est 30 min'), 30);
});

test('the rows of a one-column table belong to it, a "-" among them', () => {
  const none = 'no table with Task and Files columns';
  for (const row of ['-', '--', ':-']) refused(`# Risks\n\n| Risk |\n| --- |\n| ${row} |\n`, none, 2);
  refused('| Risk |\n| --- |\n| R1 |\n\n| - |\n', 'line 5 is a table line outside any table: "| - |"');
  refused('| Risk |\n| --- |\ntext\n| - |\n', 'line 4 is a table line outside any table: "| - |"');
});

test('a one-column table headed Task is named by its header line', () => {
  const lacks = (line) => `line ${line}: the first table with a Task column has no Files column: no table with Task and Files columns`;
  refused('# Plan\n\n| Task |\n| --- |\n| T1 |\n', lacks(3), 2);
  refused(`| **Task** |\n| --- |\n\n${table('Task | State', 'T1 | pending')}\n`, lacks(1), 2);
  refused(`${table('Task | State', 'T1 | pending')}\n\n| Task |\n| --- |\n`, lacks(1), 2);
  refused('| Tasks |\n| --- |\n| T1 |\n', 'no table with Task and Files columns', 2);
});

test('only a rule of one cell under a header of one cell makes a one-column table', () => {
  refused('---|\n', 'line 1 is a table line outside any table: "---|"');
  refused('Prose\n| --- |\n', 'line 2 is a table line outside any table: "| --- |"');
  refused('| Task |\n| --- | --- |\n', 'line 2 is a table line outside any table: "| --- | --- |"');
});

test('a bare number before a comma or a "(" is the second part of an estimate, not a count', () => {
  for (const detail of ['est 1 h 30, risk normal', 'est 1 h 30 (approx)', 'est 2 h 15, then the audit']) unreadEstimate(detail);
  for (const detail of ['est 30 min, 2 auditors', 'est 30 min 2 auditors', 'est 30 min 2026-12-28', 'est 30 min 1,500 rows']) {
    assert.equal(minutesOf(detail), 30, detail);
  }
});
