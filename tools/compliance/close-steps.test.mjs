import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { closeLines, closedByShell, docsDue, hookLines, olderClose, passed, readsOnly } from './close-steps.mjs';

const WORD = /(?<![A-Za-z0-9_-])T1(?![A-Za-z0-9_-])/;

test('a command that only reads is told from one that may write', () => {
  const reading = [
    'grep -n "T1" STATUS.md',
    'rg T1 STATUS.md | head -5',
    "grep -nE 'T1|done' STATUS.md | sed -n 1,3p | awk '{print $1}' | wc -l",
    'cat STATUS.md\ntail -3 STATUS.md',
    'grep "a;b" STATUS.md && ls items | sort | cut -c1-9',
  ];
  for (const command of reading) assert.equal(readsOnly(command), true, command);
  const writing = [
    'echo done > STATUS.md',
    'cat STATUS.md >> other.md',
    'cat x | tee STATUS.md',
    "sed -i 's/pending/done/' STATUS.md",
    "sed -E -i.bak 's/a/b/' STATUS.md",
    'sed --in-place s/a/b/ STATUS.md',
    'node board.mjs STATUS.md',
    'python3 board.py STATUS.md',
    'perl -pe s/a/b/ STATUS.md',
    'powershell -File board.ps1 STATUS.md',
    'Set-Content STATUS.md x',
    'cat x | Out-File STATUS.md',
    'cp next.md STATUS.md',
    'mv next.md STATUS.md',
    'git checkout STATUS.md',
    'grep -c x STATUS.md; rm STATUS.md',
    'cd items && grep T1 STATUS.md',
    'cat "$(build STATUS.md)"',
    '',
  ];
  for (const command of writing) assert.equal(readsOnly(command), false, command);
});

test('a shell call closes a task when it may write the board and holds the id within 160 characters of done', () => {
  const closes = (command) => closedByShell([command], WORD);
  assert.equal(closes('node board.mjs STATUS.md T1 done'), true);
  assert.equal(closes('node board.mjs STATUS.md DONE T1'), true);
  assert.equal(closes(`node board.mjs STATUS.md T1${' '.repeat(160)}done`), true);
  assert.equal(closes(`node board.mjs STATUS.md T1${' '.repeat(161)}done`), false);
  assert.equal(closes(`node board.mjs STATUS.md done${' '.repeat(160)}T1`), true);
  assert.equal(closes(`node board.mjs STATUS.md done${' '.repeat(161)}T1`), false);
  // Any pair of the two words counts.
  assert.equal(closes(`node board.mjs STATUS.md T1${' x'.repeat(100)} T1 done`), true);
  assert.equal(closes('grep T1 STATUS.md | grep done'), false);
  assert.equal(closes('node metrics.mjs record ledger.jsonl T1 done'), false);
  assert.equal(closes('node board.mjs mySTATUS.md.bak T1 done'), false);
  assert.equal(closes('node board.mjs STATUS.md T1a done'), false);
  assert.equal(closes('node board.mjs STATUS.md T1 abandoned'), false);
  assert.equal(closedByShell([], WORD), false);
});

test('only a close row older than the start of the session is older', () => {
  const start = Date.parse('2026-01-02T00:00:00Z');
  const close = (time, task = 'T1') => ({ kind: 'close', time, task });
  assert.equal(olderClose([close('2026-01-01T23:59:59Z')], 'T1', start), true);
  assert.equal(olderClose([close('2026-01-02T00:00:00Z')], 'T1', start), false);
  assert.equal(olderClose([close('2026-01-01T00:00:00Z', 'T2'), { kind: 'task', time: '2026-01-01T00:00:00Z', task: 'T1' }], 'T1', start), false);
  assert.equal(olderClose([close('2026-01-01T00:00:00Z')], 'T1', undefined), false);
});

test('a validator trace needs a record and only PASS verdicts in the header of each', () => {
  const record = (verdict, output = '') => `run-validator: plan.md T1\nexit: 0\nverdict: ${verdict}\n--- output\n${output}`;
  assert.equal(passed([record('PASS')]), true);
  assert.equal(passed([record('PASS').replaceAll('\n', '\r\n')]), true);
  assert.equal(passed([]), false);
  assert.equal(passed([record('PASS'), record('FAIL')]), false);
  assert.equal(passed([record('COULD NOT RUN (bash not found)')]), false);
  assert.equal(passed([record('FAIL', 'verdict: PASS\n')]), false);
  assert.equal(passed(['verdict: PASSED\n--- output\n']), false);
});

test('docs are due for a feature or a migration, or when no row of the board is open', () => {
  const task = (type, id = 'T1') => ({ kind: 'task', task: id, type });
  assert.equal(docsDue(['done', 'pending'], [task('product feature')], 'T1'), true);
  assert.equal(docsDue(['done', 'pending'], [task('migration')], 'T1'), true);
  assert.equal(docsDue(['done', 'pending'], [task('bugfix'), task('migration', 'T2')], 'T1'), false);
  assert.equal(docsDue(['done', 'pending'], [], 'T1'), false);
  assert.equal(docsDue(['done', 'dropped'], [task('bugfix')], 'T1'), true);
});

test('hook texts give their close steps lines, after any prefix of the harness', () => {
  const texts = ['close steps: T1: docs: a\nclose steps: T1: table-tasks: b', 'Stop hook feedback:\n[node x.mjs]: refused.\r\nclose steps: T2: docs: c\r\n', '[node x.mjs]: close steps: T3: docs: d', 'nothing here'];
  assert.deepEqual(hookLines(texts), ['close steps: T1: docs: a', 'close steps: T1: table-tasks: b', 'close steps: T2: docs: c', 'close steps: T3: docs: d']);
});

const TOOL = path.join(path.sep, 'k', 'run-validator.mjs');
const ITEM = path.join(path.sep, 'items', '001 - Alpha');
const RUN = (id) => `close steps: ${id}: run-validator: its validator is not recorded as passed, so run node '/k/run-validator.mjs' '/items/001 - Alpha' '${id}'`;
const VERIFY = (ids) => `close steps: ${ids}: verification-before-completion: use the skill verification-before-completion before you call the work done.`;
const TABLE = (ids) => `close steps: ${ids}: table-tasks: use the skill table-tasks to show the task table of the item.`;
const DOCS = (ids) => `close steps: ${ids}: docs: use the skill docs to write the technical and the business document of the topic.`;
const task = (id, fields = {}) => ({ id, dir: ITEM, validate: true, docs: true, ...fields });
const lines = (tasks, { used = [], said = [] } = {}) => closeLines({ tasks, tool: TOOL, used: new Set(used), said });

test('one run-validator line per task, then each skill once with the tasks that made it due, in a fixed order', () => {
  assert.deepEqual(lines([task('T1', { docs: false }), task('T2')]), [RUN('T1'), RUN('T2'), VERIFY('T1, T2'), TABLE('T1, T2'), DOCS('T2')]);
  assert.deepEqual(lines([task('T1', { validate: false, docs: false })]), [VERIFY('T1'), TABLE('T1')]);
  assert.deepEqual(lines([task('T1', { validate: false }), task('T1', { validate: false })]), [VERIFY('T1'), TABLE('T1'), DOCS('T1')]);
  assert.deepEqual(lines([]), []);
});

test('a step with its trace or already said is not named; a skill said for one task stays said', () => {
  assert.deepEqual(lines([task('T1')], { used: ['verification-before-completion', 'docs'] }), [RUN('T1'), TABLE('T1')]);
  assert.deepEqual(lines([task('T2')], { said: [RUN('T1'), VERIFY('T1'), TABLE('T1'), DOCS('T1')] }), [RUN('T2')]);
  assert.deepEqual(lines([task('T1')], { said: [RUN('T1'), VERIFY('T1'), TABLE('T1'), DOCS('T1')] }), []);
});

test('a folder or a tool path a shell acts on gets no command, only the name to fix', () => {
  const [line] = lines([task('T1', { dir: path.join(path.sep, 'items', '002 - A & B') })]);
  assert.match(line, /^close steps: T1: run-validator: no command is printed, first fix the name in '.*002 - A \\x26 B', which holds a character a shell reads$/);
  assert.doesNotMatch(line, /run node/);
});
