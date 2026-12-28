import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RUBRIC, scoreText, scoreVerdicts } from './score.mjs';

const script = fileURLToPath(new URL('./plan-lint.mjs', import.meta.url));
const planning = fileURLToPath(new URL('../../method/plan-judge.md', import.meta.url));
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-score-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

const NAMES = RUBRIC.map(([n]) => n);
// One table row per rubric name; `cells` gives the Score cell of each row in rubric order.
const table = (cells) => ['| Criterion | Score | Reason |', '|---|---:|---|', ...NAMES.map((n, i) => `| ${n} | ${cells[i]} | a reason. |`)].join('\n');
const FULL = ['10/10', '10/10', '15/15', '10/10', '10/10', '10/10', '15/15', '10/10', '10/10'];
const gatesDash = (v = 'PASS') => 'abcdefg'.split('').map((l) => `- **(${l}) ${v}** — a reason.`).join('\n');

test('RUBRIC equals the Criterion and Points table of method/plan-judge.md', () => {
  const lines = fs.readFileSync(planning, 'utf8').split(/\r?\n/);
  const head = lines.findIndex((l) => /^\|\s*Criterion\s*\|\s*Points\s*\|/.test(l));
  assert.ok(head >= 0, 'rubric table not found');
  const rows = [];
  for (let i = head + 2; i < lines.length && lines[i].startsWith('|'); i++) {
    const c = lines[i].split('|').slice(1, -1).map((x) => x.trim());
    if (c[0] === 'Total') break;
    rows.push([c[0], Number(c[1])]);
  }
  assert.deepEqual(RUBRIC, rows);
  assert.equal(RUBRIC.reduce((a, [, p]) => a + p, 0), 100);
});

test('a table report with a bold total, a mismatch and failing gates: sums the rows and reports the difference', () => {
  const cells = ['**Full — 10/10**', '**Full — 10/10**', '**Zero — 0/15**', '**Half — 5/10**', '**Half — 5/10**', '**Half — 5/10**', '**Half — 7.5/15**', '**Full — 10/10**', '**Half — 5/10**'];
  const text = ['## Hard gates', '', '- **(a) PASS** — x', '- **(b) FAIL** — y', '- **(c) PASS** — x', '- **(d) FAIL** — y', '- **(e) FAIL** — y', '- **(f) FAIL** — y', '- **(g) PASS** — x', '', table(cells), '', '**Total: 62.5/100**'].join('\n');
  const r = scoreText(text);
  assert.equal(r.sum, 57.5);
  assert.equal(r.stated, 62.5);
  assert.equal(r.status, 'FAIL');
  assert.equal(r.exit, 1);
  assert.deepEqual(r.lines, ['mismatch: stated 62.5, rows sum 57.5', 'plan-score: 57.5/100 (advice; 90 expected); stated 62.5; gates 3 PASS 4 FAIL; hard gates FAIL']);
});

test('plain fractions, "(a) PASS" gate lines, and a "## Total: **75/100 — NOT APPROVED**" line', () => {
  const cells = ['10/10', '5/10', '7.5/15', '5/10', '5/10', '10/10', '7.5/15', '10/10', '10/10'];
  const gates = ['- (a) PASS — x', '- (b) FAIL — x', '- (c) FAIL — x', '- (d) FAIL — x', '- (e) FAIL — x', '- (f) PASS — x', '- (g) FAIL — x'].join('\n');
  const text = [gates, table(cells), '## Total: **75/100 — NOT APPROVED**'].join('\n\n');
  const r = scoreText(text);
  assert.equal(r.sum, 70);
  assert.equal(r.stated, 75);
  assert.deepEqual(r.lines, ['mismatch: stated 75, rows sum 70', 'plan-score: 70/100 (advice; 90 expected); stated 75; gates 2 PASS 5 FAIL; hard gates FAIL']);
});

test('a gate row in a table, and a total only in a heading "# NOT APPROVED — 67.5/100"', () => {
  const gates = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((l) => `| **${l} — Some gate** | **PASS** |`).join('\n');
  const cells = ['10/10', '10/10', '7.5/15', '5/10', '5/10', '10/10', '7.5/15', '10/10', '5/10'];
  const r = scoreText(['# NOT APPROVED — 70/100', '', '| Gate | Result |', '|---|---|', gates, '', table(cells)].join('\n'));
  assert.equal(r.sum, 70);
  assert.equal(r.stated, 70);
  assert.equal(r.gates.a, 'PASS');
  assert.deepEqual(r.lines, ['plan-score: 70/100 (advice; 90 expected); stated 70; gates 7 PASS 0 FAIL; hard gates PASS']);
  assert.equal(r.exit, 0);
});

test('words full, half, zero score by the rubric points; with no fraction the first number is used', () => {
  const cells = ['Full', 'half', 'ZERO', 'Full', 'Half', 'Zero', 'Half', 'Full', '5'];
  const r = scoreText([gatesDash(), table(cells)].join('\n'));
  assert.equal(r.sum, 10 + 5 + 0 + 10 + 5 + 0 + 7.5 + 10 + 5);
  assert.equal(r.stated, null);
  assert.match(r.lines.at(-1), /^plan-score: 52.5\/100 \(advice; 90 expected\); stated none; gates 7 PASS 0 FAIL; hard gates PASS$/);
});

test('a consistent report with every hard gate PASS exits 0 whatever its score; a failed gate exits 1', () => {
  const r = scoreText([gatesDash(), table(FULL), '**Total: 100/100 — APPROVED**'].join('\n'));
  assert.equal(r.sum, 100);
  assert.equal(r.status, 'PASS');
  assert.equal(r.exit, 0);
  assert.deepEqual(r.lines, ['plan-score: 100/100 (advice; 90 expected); stated 100; gates 7 PASS 0 FAIL; hard gates PASS']);
  const ninety = scoreText([gatesDash(), table(['10/10', '5/10', '15/15', '10/10', '10/10', '10/10', '15/15', '10/10', '5/10']), 'Total: 90/100'].join('\n'));
  assert.equal(ninety.status, 'PASS');
  const failGate = scoreText([gatesDash().replace('(c) PASS', '(c) FAIL'), table(FULL), 'Total: 100/100'].join('\n'));
  assert.equal(failGate.status, 'FAIL');
  assert.equal(failGate.exit, 1);
  const low = scoreText([gatesDash(), table(['5/10', '5/10', '15/15', '10/10', '10/10', '10/10', '15/15', '10/10', '5/10']), 'Total: 85/100'].join('\n'));
  assert.equal(low.status, 'PASS');
  assert.equal(low.exit, 0);
});

test('a denominator that is not the rubric points is a problem and exits 1', () => {
  const cells = [...FULL];
  cells[2] = '10/10';
  const r = scoreText([gatesDash(), table(cells), 'Total: 95/100'].join('\n'));
  assert.deepEqual(r.lines, ['bad-denominator: Validator quality 10/10 (rubric 15)', 'plan-score: 95/100 (advice; 90 expected); stated 95; gates 7 PASS 0 FAIL; hard gates PASS']);
  assert.equal(r.exit, 1);
});

test('a missing rubric row or gate is a problem and exits 3', () => {
  const text = [gatesDash(), table(FULL)].join('\n');
  const noRow = scoreText(text.replace(/^\| Rollback .*$/m, ''));
  assert.ok(noRow.lines.includes('missing: Rollback'), noRow.lines.join('\n'));
  assert.equal(noRow.exit, 3);
  assert.equal(noRow.status, 'NOT CHECKED');
  const noGate = scoreText(text.replace(/^- \*\*\(g\) PASS.*$/m, ''));
  assert.ok(noGate.lines.includes('missing: gate (g)'), noGate.lines.join('\n'));
  assert.equal(noGate.exit, 3);
  assert.match(noGate.lines.at(-1), /gates 6 PASS 0 FAIL; hard gates NOT CHECKED$/);
});

test('the first match per row and per gate wins; a stated total beats a later number', () => {
  const cells = [...FULL];
  const text = [gatesDash(), gatesDash('FAIL'), table(cells), table(cells.map(() => '0/10')), 'Total: 100/100', 'Total: 50/100'].join('\n');
  const r = scoreText(text);
  assert.equal(r.sum, 100);
  assert.equal(r.stated, 100);
  assert.equal(r.exit, 0);
});

const cli = (args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', cwd: scratch });
const save = (name, text) => {
  const p = path.join(scratch, name);
  fs.writeFileSync(p, text);
  return p;
};

test('--score prints the lines and exits with the score exit code', () => {
  const ok = cli(['--score', save('ok.md', [gatesDash(), table(FULL), 'Total: 100/100'].join('\n'))]);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(ok.stdout.trim(), 'plan-score: 100/100 (advice; 90 expected); stated 100; gates 7 PASS 0 FAIL; hard gates PASS');
  const bad = cli(['--score', save('bad.md', [gatesDash(), table(FULL), 'Total: 95/100'].join('\n'))]);
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /^mismatch: stated 95, rows sum 100\r?\nplan-score: 100\/100 \(advice; 90 expected\); stated 95;/);
  const missing = cli(['--score', save('miss.md', 'nothing here')]);
  assert.equal(missing.status, 3);
});

test('--score with an unreadable report prints COULD NOT CHECK and exits 3', () => {
  const r = cli(['--score', path.join(scratch, 'nope.md')]);
  assert.equal(r.status, 3);
  assert.match(r.stdout, /^plan-score: COULD NOT CHECK \(.+\); hard gates NOT CHECKED\r?\n?$/);
});

test('--score with a missing report or verdicts file prints the path as given', () => {
  const run = (args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', cwd: fs.mkdtempSync(path.join(scratch, 'cwd-')) });
  const noReport = run(['--score', 'no-such-report.md']);
  assert.equal(noReport.status, 3);
  assert.equal(noReport.stdout.trim(), 'plan-score: COULD NOT CHECK (no-such-report.md: ENOENT); hard gates NOT CHECKED');
  const report = save('present.md', [gatesDash(), table(FULL), 'Total: 100/100'].join('\n'));
  const noVerdicts = run(['--score', report, '--verdicts', 'no-such-verdicts.md']);
  assert.equal(noVerdicts.status, 3);
  assert.equal(noVerdicts.stdout.trim(), 'plan-score: COULD NOT CHECK (no-such-verdicts.md: ENOENT); hard gates NOT CHECKED');
});

// A full report with one Score cell replaced; reason fills every Reason cell.
const withCell = (k, cell, reason = 'a reason.') => {
  const cells = [...FULL];
  cells[k] = cell;
  return [gatesDash(), table(cells).replace(/a reason\./g, reason), 'Total: 100/100'].join('\n');
};

test('a row score must be 0, half the points or the full points; anything else is bad-score and exits 1', () => {
  for (const [k, cell, shown] of [[0, '12/10', 'Goal clarity 12/10'], [0, '3/10', 'Goal clarity 3/10'], [2, '100/15', 'Validator quality 100/15'], [1, '10.5/10', 'One outcome per task 10.5/10'], [7, '-5/10', 'Size -5/10'], [8, '5/10', null]]) {
    const r = scoreText(withCell(k, cell));
    if (shown === null) {
      assert.equal(r.problems.some((p) => p.startsWith('bad-')), false, cell);
      continue;
    }
    assert.ok(r.problems.includes('bad-score: ' + shown), cell + ': ' + r.problems.join('|'));
    assert.equal(r.status, 'PASS', cell);
    assert.equal(r.exit, 1, cell);
  }
  const huge = scoreText([gatesDash(), table(['100/10', '0/10', '0/15', '0/10', '0/10', '0/10', '0/15', '0/10', '0/10'])].join('\n'));
  assert.ok(huge.problems.includes('bad-score: Goal clarity 100/10'));
  assert.equal(huge.exit, 1);
});

test('a table row is read from its first cell after the name cell, not from the reason', () => {
  const full = scoreText(withCell(0, 'Full', 'lost points: 0/10 elsewhere'));
  assert.equal(full.sum, 100, full.problems.join('|'));
  const half = scoreText(withCell(0, '5/10', 'zero risk, full of holes'));
  assert.equal(half.sum, 95);
  const zero = scoreText(withCell(0, 'Zero', 'all of it 10/10 in the plan'));
  assert.equal(zero.sum, 90);
  const num = scoreText(withCell(1, '10', 'reason 5/10'));
  assert.equal(num.sum, 100);
  const list = scoreText([gatesDash(), '- Goal clarity: 5/10 (not 0/10)', table(FULL)].join('\n'));
  assert.equal(list.sum, 95, 'a list line keeps reading its text');
});

test('rubric rows and gates are read from table rows and list items only, never from paragraphs or headings', () => {
  const base = [gatesDash(), table(FULL)].join('\n');
  const para = scoreText('Rollback is the weakest: 0/10 below.\n\n' + base);
  assert.equal(para.sum, 100);
  assert.equal(scoreText('## Goal clarity 0/10\n\n' + base).sum, 100);
  assert.equal(scoreText('Validator quality 0/15 in my view.\n' + base).sum, 100);
  const listRow = scoreText([gatesDash(), '1. Goal clarity 5/10', table(FULL)].join('\n'));
  assert.equal(listRow.rows[0].score, 5);
  const bare = 'abcdefg'.split('').map((l) => '(' + l + ') PASS — x').join('\n');
  const bareGates = scoreText([bare, table(FULL)].join('\n'));
  assert.equal(bareGates.exit, 0, bareGates.problems.join('|'));
  assert.equal(bareGates.gates.a, 'PASS');
  const notGate = scoreText(['(a) Expected PASS; actual FAIL', ...'bcdefg'.split('').map((l) => '(' + l + ') PASS — x'), table(FULL)].join('\n'));
  assert.equal(notGate.exit, 3);
  assert.ok(notGate.problems.includes('missing: gate (a)'));
});

test('a gate verdict is the first word after the gate letter and must be exactly PASS or FAIL', () => {
  const lines = (a) => [a, ...'bcdefg'.split('').map((l) => '- **(' + l + ') PASS** — x'), table(FULL)].join('\n');
  for (const a of ['- (a) Expected PASS; actual FAIL', '- (a) does not PASS', '- (a) PASSED — x', '- (a) a reason that mentions PASS']) {
    const r = scoreText(lines(a));
    assert.equal(r.exit, 3, a);
    assert.ok(r.problems.includes('missing: gate (a)'), a);
  }
  const later = scoreText([ '- (a) Expected PASS; actual FAIL', lines('- **(a) FAIL** — x')].join('\n'));
  assert.equal(later.gates.a, 'FAIL', 'a non-gate line does not take the letter');
  const cell = scoreText(['| Gate | Result |', '|---|---|', '| a | **PASS** |', '| b | PASS — x |', '| c | Expected PASS |', lines('- (c) FAIL')].join('\n'));
  assert.equal(cell.gates.a, 'PASS');
  assert.equal(cell.gates.b, 'PASS');
  assert.equal(cell.gates.c, 'FAIL', 'a table row whose first cell after the label is not PASS or FAIL is not a gate line');
});

// Judge reports whose findings carry `cuts:`, and the verifier report that judges them.
const gatesH = (v = 'PASS') => gatesDash() + `\n- **(h) ${v}** — a reason.`;
const cellsWith = (k, cell) => FULL.map((c, i) => (i === k ? cell : c));
const cut = (id, targets) => `- ${id} cuts: ${targets}. a reason.`;
const judged = (cells, findings, gates = gatesDash()) => {
  const body = [gates, table(cells), '', ...findings].join('\n');
  return `${body}\nTotal: ${scoreText(body).sum}/100`;
};
const verdicts = (...entries) => entries.map(([n, id, v]) => `U${n} the finding, checked - ${v}\n   sources: judge:${id}; where: the plan`).join('\n');

test('verdicts: refuted-only cut is restored to full', () => {
  const r = scoreVerdicts(judged(cellsWith(0, '5/10'), [cut('B1', 'Goal clarity')]), verdicts([1, 'B1', 'REFUTED']));
  assert.equal(r.rows[0].score, 10);
  assert.equal(r.sum, 100);
  assert.deepEqual(r.lines, ['restored: Goal clarity 5/10 -> 10/10', 'verdicts: 1 cutting findings, 0 confirmed, 1 refuted, 0 unproven', 'plan-score: 100/100 (advice; 90 expected); stated 95; gates 7 PASS 0 FAIL; hard gates PASS']);
  assert.equal(r.exit, 0);
  const unproven = scoreVerdicts(judged(cellsWith(2, '0/15'), [cut('B1', 'Validator quality')]), verdicts([1, 'B1', 'UNPROVEN']));
  assert.deepEqual(unproven.lines, ['restored: Validator quality 0/15 -> 15/15', 'verdicts: 1 cutting findings, 0 confirmed, 0 refuted, 1 unproven', 'plan-score: 100/100 (advice; 90 expected); stated 85; gates 7 PASS 0 FAIL; hard gates PASS']);
});

test('verdicts: confirmed finding keeps the cut', () => {
  const r = scoreVerdicts(judged(cellsWith(2, '0/15'), [cut('B1', 'Validator quality')]), verdicts([1, 'B1', 'CONFIRMED']));
  assert.equal(r.rows[2].score, 0);
  assert.deepEqual(r.lines, ['verdicts: 1 cutting findings, 1 confirmed, 0 refuted, 0 unproven', 'to fix before the recheck: B1', 'plan-score: 85/100 (advice; 90 expected); stated 85; gates 7 PASS 0 FAIL; hard gates PASS']);
  assert.equal(r.exit, 0);
});

test('verdicts: zero row with partly refuted cuts becomes half', () => {
  const r = scoreVerdicts(judged(cellsWith(2, '0/15'), [cut('B1', 'Validator quality'), cut('B2', 'Validator quality')]), verdicts([1, 'B1', 'CONFIRMED'], [2, 'B2', 'REFUTED']));
  assert.equal(r.rows[2].score, 7.5);
  assert.deepEqual(r.lines, ['restored: Validator quality 0/15 -> 7.5/15', 'verdicts: 2 cutting findings, 1 confirmed, 1 refuted, 0 unproven', 'to fix before the recheck: B1', 'plan-score: 92.5/100 (advice; 90 expected); stated 85; gates 7 PASS 0 FAIL; hard gates PASS']);
  assert.equal(r.exit, 0);
});

test('verdicts: confirmed finding on a full row changes nothing', () => {
  const r = scoreVerdicts(judged(FULL, [cut('B1', 'Goal clarity')]), verdicts([1, 'B1', 'CONFIRMED']));
  assert.equal(r.sum, 100);
  assert.deepEqual(r.lines, ['verdicts: 1 cutting findings, 1 confirmed, 0 refuted, 0 unproven', 'to fix before the recheck: B1', 'plan-score: 100/100 (advice; 90 expected); stated 100; gates 7 PASS 0 FAIL; hard gates PASS']);
  assert.equal(r.exit, 0);
});

test('verdicts: half row with partly refuted cuts stays half', () => {
  const r = scoreVerdicts(judged(cellsWith(2, '7.5/15'), [cut('B1', 'Validator quality'), cut('B2', 'Validator quality')]), verdicts([1, 'B1', 'CONFIRMED'], [2, 'B2', 'UNPROVEN']));
  assert.equal(r.rows[2].score, 7.5);
  assert.deepEqual(r.lines, ['verdicts: 2 cutting findings, 1 confirmed, 0 refuted, 1 unproven', 'to fix before the recheck: B1', 'plan-score: 92.5/100 (advice; 90 expected); stated 92.5; gates 7 PASS 0 FAIL; hard gates PASS']);
});

test('verdicts: gate fail cut by a confirmed finding stays fail', () => {
  const r = scoreVerdicts(judged(FULL, [cut('B1', 'gate (c)')], gatesDash().replace('(c) PASS', '(c) FAIL')), verdicts([1, 'B1', 'CONFIRMED']));
  assert.equal(r.gates.c, 'FAIL');
  assert.deepEqual(r.lines, ['verdicts: 1 cutting findings, 1 confirmed, 0 refuted, 0 unproven', 'to fix before the recheck: B1', 'plan-score: 100/100 (advice; 90 expected); stated 100; gates 6 PASS 1 FAIL; hard gates FAIL']);
  assert.equal(r.exit, 1);
});

test('verdicts: gate fail without confirmed finding passes', () => {
  const failC = gatesDash().replace('(c) PASS', '(c) FAIL');
  const r = scoreVerdicts(judged(FULL, [cut('B1', 'Gate (C)')], failC), verdicts([1, 'B1', 'REFUTED']));
  assert.equal(r.gates.c, 'PASS');
  assert.deepEqual(r.lines, ['restored: gate (c) FAIL -> PASS', 'verdicts: 1 cutting findings, 0 confirmed, 1 refuted, 0 unproven', 'plan-score: 100/100 (advice; 90 expected); stated 100; gates 7 PASS 0 FAIL; hard gates PASS']);
  assert.equal(r.exit, 0);
  const none = scoreVerdicts(judged(FULL, [], failC), '');
  assert.deepEqual(none.lines, ['restored: gate (c) FAIL -> PASS', 'warning: no cutting finding names gate (c)', 'verdicts: 0 cutting findings, 0 confirmed, 0 refuted, 0 unproven', 'plan-score: 100/100 (advice; 90 expected); stated 100; gates 7 PASS 0 FAIL; hard gates PASS']);
});

test('verdicts: gate h fail without confirmed finding passes', () => {
  const report = judged(FULL, [cut('B1', 'gate (h)')], gatesH('FAIL'));
  assert.match(scoreText(report).lines.at(-1), /gates 7 PASS 1 FAIL; hard gates FAIL$/);
  const r = scoreVerdicts(report, verdicts([1, 'B1', 'REFUTED']));
  assert.equal(r.gates.h, 'PASS');
  assert.deepEqual(r.lines, ['restored: gate (h) FAIL -> PASS', 'verdicts: 1 cutting findings, 0 confirmed, 1 refuted, 0 unproven', 'plan-score: 100/100 (advice; 90 expected); stated 100; gates 8 PASS 0 FAIL; hard gates PASS']);
  assert.equal(r.exit, 0);
  assert.equal(scoreVerdicts(report, verdicts([1, 'B1', 'CONFIRMED'])).gates.h, 'FAIL');
});

test('verdicts: a capitalized Cuts: key still cuts', () => {
  for (const key of ['Cuts:', 'CUTS:']) {
    const r = scoreVerdicts(judged(cellsWith(0, '0/10'), [`- B1 ${key} Goal clarity. x`]), verdicts([1, 'B1', 'CONFIRMED']));
    assert.equal(r.rows[0].score, 0, key);
    assert.deepEqual(r.lines, ['verdicts: 1 cutting findings, 1 confirmed, 0 refuted, 0 unproven', 'to fix before the recheck: B1', 'plan-score: 90/100 (advice; 90 expected); stated 90; gates 7 PASS 0 FAIL; hard gates PASS'], key);
  }
});

test('verdicts: a cut row or gate no finding names is restored with a warning', () => {
  const failC = gatesDash().replace('(c) PASS', '(c) FAIL');
  const r = scoreVerdicts(judged(cellsWith(1, '0/10'), [], failC), '');
  assert.equal(r.rows[1].score, 10);
  assert.equal(r.gates.c, 'PASS');
  assert.deepEqual(r.lines, [
    'restored: One outcome per task 0/10 -> 10/10',
    'restored: gate (c) FAIL -> PASS',
    'warning: no cutting finding names One outcome per task',
    'warning: no cutting finding names gate (c)',
    'verdicts: 0 cutting findings, 0 confirmed, 0 refuted, 0 unproven',
    'plan-score: 100/100 (advice; 90 expected); stated 90; gates 7 PASS 0 FAIL; hard gates PASS',
  ]);
  assert.equal(r.exit, 0);
});

test('verdicts: a row named by a refuted cutting finding gets no warning', () => {
  const failC = gatesDash().replace('(c) PASS', '(c) FAIL');
  const cells = FULL.map((c, i) => (i === 0 ? '5/10' : i === 1 ? '0/10' : c));
  const r = scoreVerdicts(judged(cells, [cut('B1', 'Goal clarity, gate (c)')], failC), verdicts([1, 'B1', 'REFUTED']));
  assert.deepEqual(r.lines.filter((l) => l.startsWith('warning:')), ['warning: no cutting finding names One outcome per task']);
  assert.equal(r.rows[0].score, 10);
  assert.equal(r.gates.c, 'PASS');
});

test('verdicts: finding without cuts is advisory', () => {
  const findings = ['- B1 Goal clarity is thin, but nothing is cut for it.', '- B2 a thin point whose cut sits on its second line.', '  cuts: Goal clarity'];
  const r = scoreVerdicts(judged(cellsWith(0, '5/10'), findings), verdicts([1, 'B1', 'CONFIRMED'], [2, 'B2', 'CONFIRMED']));
  assert.equal(r.rows[0].score, 10);
  assert.deepEqual(r.lines, ['restored: Goal clarity 5/10 -> 10/10', 'warning: no cutting finding names Goal clarity', 'verdicts: 0 cutting findings, 0 confirmed, 0 refuted, 0 unproven', 'plan-score: 100/100 (advice; 90 expected); stated 95; gates 7 PASS 0 FAIL; hard gates PASS']);
});

test('verdicts: heading and bold finding ids are read', () => {
  const findings = ['### F3 cuts: goal clarity, SIZE. a reason.', '**B2 cuts: Rollback.** a reason.', '- **M12** cuts: Validator quality. a reason.'];
  const report = judged(['5/10', '10/10', '7.5/15', '10/10', '10/10', '10/10', '15/15', '5/10', '0/10'], findings);
  const text = 'U1 first - REFUTED\n   sources: judge:F3, critic:B2; where: the plan\nU2 second - REFUTED (scoped: part of it holds)\n   sources: judge:M12';
  const r = scoreVerdicts(report, text);
  assert.deepEqual(r.lines, [
    'restored: Goal clarity 5/10 -> 10/10',
    'restored: Validator quality 7.5/15 -> 15/15',
    'restored: Size 5/10 -> 10/10',
    'restored: Rollback 0/10 -> 10/10',
    'verdicts: 3 cutting findings, 0 confirmed, 3 refuted, 0 unproven',
    'plan-score: 100/100 (advice; 90 expected); stated 72.5; gates 7 PASS 0 FAIL; hard gates PASS',
  ]);
});

test('verdicts: a restored report with every hard gate PASS exits 0', () => {
  const half = ['5/10', '5/10', '7.5/15', '5/10', '5/10', '5/10', '7.5/15', '5/10', '5/10'];
  const report = judged(half, [cut('B1', NAMES.join(', '))]);
  const r = scoreVerdicts(report, verdicts([1, 'B1', 'REFUTED']));
  assert.equal(r.exit, 0, r.lines.join('\n'));
  assert.equal(r.status, 'PASS');
  assert.equal(r.lines.some((l) => l.startsWith('mismatch')), false);
  const run = cli(['--score', save('half.md', report), '--verdicts', save('half-verdicts.md', verdicts([1, 'B1', 'REFUTED']))]);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /plan-score: 100\/100 \(advice; 90 expected\); stated 50; gates 7 PASS 0 FAIL; hard gates PASS\r?\n$/);
});

test('verdicts: unverified cutting finding could not check', () => {
  const report = judged(cellsWith(0, '5/10'), [cut('B1', 'Goal clarity')]);
  const r = scoreVerdicts(report, verdicts([1, 'B9', 'REFUTED']));
  assert.ok(r.lines.includes('unverified: B1'), r.lines.join('\n'));
  assert.equal(r.exit, 3);
  assert.equal(r.status, 'NOT CHECKED');
  const run = cli(['--score', save('open.md', report), '--verdicts', save('open-verdicts.md', verdicts([1, 'B9', 'REFUTED']))]);
  assert.equal(run.status, 3);
  assert.match(run.stdout, /^unverified: B1\r?\n/m);
});

test('verdicts: unknown cut target fails', () => {
  const r = scoreVerdicts(judged(FULL, [cut('B1', 'Goalz')]), verdicts([1, 'B1', 'CONFIRMED']));
  assert.ok(r.lines.includes('bad-cut: B1 Goalz'), r.lines.join('\n'));
  assert.equal(r.exit, 1);
  assert.equal(r.status, 'PASS');
  assert.ok(scoreVerdicts(judged(FULL, [cut('B2', 'gate (z)')]), verdicts([1, 'B2', 'CONFIRMED'])).lines.includes('bad-cut: B2 gate (z)'));
  const run = cli(['--score', save('badcut.md', judged(FULL, [cut('B1', 'Goalz')])), '--verdicts', save('badcut-verdicts.md', verdicts([1, 'B1', 'CONFIRMED']))]);
  assert.equal(run.status, 1);
});

test('verdicts: without verdicts the score is unchanged', () => {
  const report = judged(cellsWith(0, '5/10'), [cut('B1', 'Goal clarity')]);
  const run = cli(['--score', save('plain.md', report)]);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /^plan-score: 95\/100 \(advice; 90 expected\); stated 95; gates 7 PASS 0 FAIL; hard gates PASS\r?\n$/);
  assert.deepEqual(scoreText(report).lines, ['plan-score: 95/100 (advice; 90 expected); stated 95; gates 7 PASS 0 FAIL; hard gates PASS']);
});

test('score: report without gate h still scores', () => {
  const r = scoreText([gatesDash(), table(FULL), 'Total: 100/100'].join('\n'));
  assert.equal(r.gates.h, undefined);
  assert.equal(r.exit, 0);
  assert.deepEqual(r.lines, ['plan-score: 100/100 (advice; 90 expected); stated 100; gates 7 PASS 0 FAIL; hard gates PASS']);
  const pass = scoreText([gatesH(), table(FULL), 'Total: 100/100'].join('\n'));
  assert.equal(pass.gates.h, 'PASS');
  assert.deepEqual(pass.lines, ['plan-score: 100/100 (advice; 90 expected); stated 100; gates 8 PASS 0 FAIL; hard gates PASS']);
  const fail = scoreText([gatesH('FAIL'), table(FULL), 'Total: 100/100'].join('\n'));
  assert.equal(fail.gates.h, 'FAIL');
  assert.equal(fail.status, 'FAIL');
  assert.equal(fail.exit, 1);
});

test('--score never words an approval: the line ends with the hard gates and shows the score as advice', () => {
  const clean = [gatesDash(), table(FULL), 'Total: 100/100 APPROVED'].join('\n');
  const failed = [gatesDash().replace('(c) PASS', '(c) FAIL'), table(FULL)].join('\n');
  const open = [gatesDash().replace(/^- \*\*\(g\) PASS.*$/m, ''), table(FULL)].join('\n');
  for (const [name, text, word] of [['clean', clean, 'PASS'], ['failed', failed, 'FAIL'], ['open', open, 'NOT CHECKED']]) {
    const out = cli(['--score', save(`word-${name}.md`, text)]).stdout.trim();
    assert.doesNotMatch(out, /approv/i, name);
    assert.match(out.split(/\r?\n/).at(-1), new RegExp(`^plan-score: 100/100 \\(advice; 90 expected\\); stated (?:none|100); gates \\d PASS \\d FAIL; hard gates ${word}$`), name);
  }
});

test('a score of zero with every hard gate PASS exits 0; anything missing stays 3 beside a failed gate', () => {
  const zeros = scoreText([gatesDash(), table(NAMES.map(() => 'zero'))].join('\n'));
  assert.equal(zeros.sum, 0);
  assert.equal(zeros.exit, 0, zeros.lines.join('\n'));
  const both = scoreText([gatesDash().replace('(c) PASS', '(c) FAIL'), table(FULL).replace(/^\| Rollback .*$/m, '')].join('\n'));
  assert.equal(both.exit, 3);
  assert.equal(both.status, 'NOT CHECKED');
});

test('verdicts: every confirmed cutting finding is named to be fixed, also when the report cannot be fully checked', () => {
  const findings = [cut('B1', 'Goal clarity'), cut('M2', 'Size'), cut('B3', 'Rollback')];
  const report = judged(FULL, findings);
  const toFix = (r) => r.lines.filter((l) => l.startsWith('to fix before the recheck:'));
  const two = scoreVerdicts(report, verdicts([1, 'B1', 'CONFIRMED'], [2, 'M2', 'REFUTED'], [3, 'B3', 'CONFIRMED']));
  assert.deepEqual(toFix(two), ['to fix before the recheck: B1, B3']);
  assert.equal(two.exit, 0);
  assert.deepEqual(toFix(scoreVerdicts(report, verdicts([1, 'B1', 'REFUTED'], [2, 'M2', 'UNPROVEN'], [3, 'B3', 'REFUTED']))), []);
  assert.deepEqual(toFix(scoreText(report)), []);
  const open = scoreVerdicts(report, verdicts([1, 'B1', 'CONFIRMED']));
  assert.deepEqual(toFix(open), ['to fix before the recheck: B1']);
  assert.equal(open.exit, 3);
  const badCut = scoreVerdicts(judged(FULL, [cut('B1', 'Goalz')]), verdicts([1, 'B1', 'CONFIRMED']));
  assert.deepEqual(toFix(badCut), ['to fix before the recheck: B1']);
  assert.equal(badCut.exit, 1);
});


const toFixLines = (r) => r.lines.filter((l) => l.startsWith('to fix before the recheck:'));
const confirmedB1 = verdicts([1, 'B1', 'CONFIRMED']);

test('verdicts: an id wrapped in underscores is read like a bold one', () => {
  const failC = gatesDash().replace('(c) PASS', '(c) FAIL');
  const scored = (id) => scoreVerdicts(judged(cellsWith(2, '0/15'), [`- ${id} cuts: gate (c), Validator quality.`], failC), confirmedB1);
  const bold = scored('**B1**');
  assert.equal(bold.exit, 1);
  for (const id of ['__B1__', '_B1_']) assert.deepEqual(scored(id).lines, bold.lines, id);
});

test('a gate label or verdict in underscores or code ticks is read; a gate (h) line that cannot be read is missing', () => {
  const report = (...lines) => [gatesDash(), ...lines, table(FULL)].join('\n');
  for (const line of ['- (h) __FAIL__', '- (h) _FAIL_', '- (h) `FAIL`', '- __(h)__ FAIL', '- `(h)` FAIL', '__(h)__ FAIL', '`(h)` FAIL', '| h | __FAIL__ |', '| `h` | `FAIL` |']) {
    const r = scoreText(report(line));
    assert.equal(r.gates.h, 'FAIL', line);
    assert.equal(r.exit, 1, line);
  }
  const c = scoreText(report().replace('- **(c) PASS** — a reason.', '- (c) __FAIL__'));
  assert.equal(c.gates.c, 'FAIL');
  assert.equal(c.exit, 1);
  const pass = scoreText(report('- (h) __PASS__'));
  assert.equal(pass.gates.h, 'PASS');
  assert.equal(pass.exit, 0, pass.lines.join('\n'));
  for (const line of ['- (h) N/A', '- (h) does not PASS', '- (h) PASS_WITH_NOTES', '| h | |']) {
    const r = scoreText(report(line));
    assert.ok(r.problems.includes('missing: gate (h)'), line + ': ' + r.lines.join('|'));
    assert.equal(r.status, 'NOT CHECKED', line);
    assert.equal(r.exit, 3, line);
  }
  const later = scoreText(report('- (h) Expected PASS', '- (h) PASS'));
  assert.equal(later.exit, 0, later.lines.join('\n'));
});

test('verdicts: a cuts: key with no target is a bad cut and restores nothing', () => {
  const failC = gatesDash().replace('(c) PASS', '(c) FAIL');
  for (const finding of ['- B1 cuts:', '- B1 cuts:\n  Validator quality, gate (c).']) {
    const r = scoreVerdicts(judged(cellsWith(2, '0/15'), [finding], failC), confirmedB1);
    assert.ok(r.lines.includes('bad-cut: B1 (no target)'), r.lines.join('\n'));
    assert.equal(r.lines.some((l) => l.startsWith('restored:')), false, finding);
    assert.deepEqual(toFixLines(r), ['to fix before the recheck: B1']);
    assert.equal(r.exit, 1);
  }
  for (const finding of ['- B1 cuts: Validator quality.', '- B1 names no cut.']) {
    const r = scoreVerdicts(judged(cellsWith(2, '0/15'), [finding]), confirmedB1);
    assert.equal(r.exit, 0, r.lines.join('\n'));
  }
});

test('a decimal denominator and a minus sign are read as written', () => {
  const scored = (cells, ...more) => scoreText([gatesDash(), ...more, table(cells)].join('\n'));
  const decimal = scored(cellsWith(2, '0/15.5'));
  assert.ok(decimal.problems.includes('bad-denominator: Validator quality 0/15.5 (rubric 15)'), decimal.lines.join('\n'));
  assert.equal(decimal.exit, 1);
  const minus = scored(cellsWith(7, '-10'));
  assert.ok(minus.problems.includes('bad-score: Size -10/10'), minus.lines.join('\n'));
  assert.equal(minus.exit, 1);
  const total = scored(cellsWith(2, '0/15'), 'Total: -85/100');
  assert.equal(total.stated, -85);
  assert.equal(total.exit, 1);
  const list = scored(FULL, '- Size - 10');
  assert.equal(list.rows[7].score, 10);
  assert.equal(list.exit, 0, list.lines.join('\n'));
  const twin = scored(cellsWith(2, '0/15. Weak'), 'Total - 85/100');
  assert.equal(twin.stated, 85);
  assert.equal(twin.exit, 0, twin.lines.join('\n'));
});

const template = fs.readFileSync(fileURLToPath(new URL('../../templates/plan-judge.md', import.meta.url)), 'utf8').replace(/\r/g, '');
const section = (name) => template.split(/^## /m).find((s) => s.startsWith(name)) ?? '';

test('the recheck brief lists in its input the candidate its gate block asks for', () => {
  const recheck = section('Plan recheck brief');
  assert.match(recheck, /^candidate: <the candidate the brief names>$/m);
  assert.match(recheck.split('\n').find((l) => l.startsWith('Input:')), /the candidate \(commit sha, or sha256 of the plan file\)/);
});

test('the judge brief asks for the where and fix the recheck is given, and new findings carry an id', () => {
  assert.match(section('Output, in this order'), /under each finding with `cuts:`[^\n]*`where:`[^\n]*`fix:`/i);
  assert.match(section('Plan recheck brief'), /New findings[^\n]*an id and `cuts:`/);
  const scored = (findings) => scoreVerdicts(judged(cellsWith(2, '0/15'), findings), confirmedB1).lines;
  const plain = [cut('B1', 'Validator quality')];
  assert.deepEqual(scored([...plain, '   where: the plan, T1', '   fix: state the Expected line']), scored(plain));
});

test('verdicts: an id on two lines is named once to be fixed', () => {
  const scored = (second) => scoreVerdicts(judged(FULL, [cut('B1', 'Goal clarity'), cut(second, 'Size')]), verdicts([1, 'B1', 'CONFIRMED'], [2, 'B2', 'CONFIRMED']));
  assert.deepEqual(toFixLines(scored('B1')), ['to fix before the recheck: B1']);
  assert.deepEqual(toFixLines(scored('B2')), ['to fix before the recheck: B1, B2']);
});
