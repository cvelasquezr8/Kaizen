import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RUBRIC, scoreText } from './score.mjs';

const script = fileURLToPath(new URL('./plan-lint.mjs', import.meta.url));
const planning = fileURLToPath(new URL('../../method/planning.md', import.meta.url));
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-score-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

const NAMES = RUBRIC.map(([n]) => n);
// One table row per rubric name; `cells` gives the Score cell of each row in rubric order.
const table = (cells) => ['| Criterion | Score | Reason |', '|---|---:|---|', ...NAMES.map((n, i) => `| ${n} | ${cells[i]} | a reason. |`)].join('\n');
const FULL = ['10/10', '10/10', '15/15', '10/10', '10/10', '10/10', '15/15', '10/10', '10/10'];
const gatesDash = (v = 'PASS') => 'abcdefg'.split('').map((l) => `- **(${l}) ${v}** — a reason.`).join('\n');

test('RUBRIC equals the Criterion and Points table of method/planning.md', () => {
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
  assert.equal(r.status, 'NOT APPROVED');
  assert.equal(r.exit, 1);
  assert.deepEqual(r.lines, ['mismatch: stated 62.5, rows sum 57.5', 'plan-score: 57.5/100; stated 62.5; gates 3 PASS 4 FAIL; NOT APPROVED']);
});

test('plain fractions, "(a) PASS" gate lines, and a "## Total: **75/100 — NOT APPROVED**" line', () => {
  const cells = ['10/10', '5/10', '7.5/15', '5/10', '5/10', '10/10', '7.5/15', '10/10', '10/10'];
  const gates = ['(a) PASS — x', '(b) FAIL — x', '(c) FAIL — x', '(d) FAIL — x', '(e) FAIL — x', '(f) PASS — x', '(g) FAIL — x'].join('\n');
  const text = [gates, table(cells), '## Total: **75/100 — NOT APPROVED**'].join('\n\n');
  const r = scoreText(text);
  assert.equal(r.sum, 70);
  assert.equal(r.stated, 75);
  assert.deepEqual(r.lines, ['mismatch: stated 75, rows sum 70', 'plan-score: 70/100; stated 75; gates 2 PASS 5 FAIL; NOT APPROVED']);
});

test('a gate row in a table, and a total only in a heading "# NOT APPROVED — 67.5/100"', () => {
  const gates = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((l) => `| **${l} — Some gate** | **PASS** |`).join('\n');
  const cells = ['10/10', '10/10', '7.5/15', '5/10', '5/10', '10/10', '7.5/15', '10/10', '2.5/10'];
  const r = scoreText(['# NOT APPROVED — 67.5/100', '', '| Gate | Result |', '|---|---|', gates, '', table(cells)].join('\n'));
  assert.equal(r.sum, 67.5);
  assert.equal(r.stated, 67.5);
  assert.equal(r.gates.a, 'PASS');
  assert.deepEqual(r.lines, ['plan-score: 67.5/100; stated 67.5; gates 7 PASS 0 FAIL; NOT APPROVED']);
  assert.equal(r.exit, 1);
});

test('words full, half, zero score by the rubric points; with no fraction the first number is used', () => {
  const cells = ['Full', 'half', 'ZERO', 'Full', 'Half', 'Zero', 'Half', 'Full', '4'];
  const r = scoreText([gatesDash(), table(cells)].join('\n'));
  assert.equal(r.sum, 10 + 5 + 0 + 10 + 5 + 0 + 7.5 + 10 + 4);
  assert.equal(r.stated, null);
  assert.match(r.lines.at(-1), /^plan-score: 51\.5\/100; stated none; gates 7 PASS 0 FAIL; NOT APPROVED$/);
});

test('an approved report: 90 or more and seven PASS gates, consistent total, exit 0', () => {
  const r = scoreText([gatesDash(), table(FULL), '**Total: 100/100 — APPROVED**'].join('\n'));
  assert.equal(r.sum, 100);
  assert.equal(r.status, 'APPROVED');
  assert.equal(r.exit, 0);
  assert.deepEqual(r.lines, ['plan-score: 100/100; stated 100; gates 7 PASS 0 FAIL; APPROVED']);
  const ninety = scoreText([gatesDash(), table(['10/10', '5/10', '15/15', '10/10', '10/10', '10/10', '15/15', '10/10', '5/10']), 'Total: 90/100'].join('\n'));
  assert.equal(ninety.status, 'APPROVED');
  const failGate = scoreText([gatesDash().replace('(c) PASS', '(c) FAIL'), table(FULL), 'Total: 100/100'].join('\n'));
  assert.equal(failGate.status, 'NOT APPROVED');
  assert.equal(failGate.exit, 1);
  assert.equal(scoreText([gatesDash(), table(['10/10', '5/10', '15/15', '10/10', '10/10', '10/10', '15/15', '10/10', '2.5/10']), 'Total: 87.5/100'].join('\n')).status, 'NOT APPROVED');
});

test('a denominator that is not the rubric points is a problem and exits 1', () => {
  const cells = [...FULL];
  cells[2] = '10/10';
  const r = scoreText([gatesDash(), table(cells), 'Total: 95/100'].join('\n'));
  assert.deepEqual(r.lines, ['bad-denominator: Validator quality 10/10 (rubric 15)', 'plan-score: 95/100; stated 95; gates 7 PASS 0 FAIL; APPROVED']);
  assert.equal(r.exit, 1);
});

test('a missing rubric row or gate is a problem and exits 3', () => {
  const text = [gatesDash(), table(FULL)].join('\n');
  const noRow = scoreText(text.replace(/^\| Rollback .*$/m, ''));
  assert.ok(noRow.lines.includes('missing: Rollback'), noRow.lines.join('\n'));
  assert.equal(noRow.exit, 3);
  assert.equal(noRow.status, 'NOT APPROVED');
  const noGate = scoreText(text.replace(/^- \*\*\(g\) PASS.*$/m, ''));
  assert.ok(noGate.lines.includes('missing: gate (g)'), noGate.lines.join('\n'));
  assert.equal(noGate.exit, 3);
  assert.match(noGate.lines.at(-1), /gates 6 PASS 0 FAIL; NOT APPROVED$/);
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
  assert.equal(ok.stdout.trim(), 'plan-score: 100/100; stated 100; gates 7 PASS 0 FAIL; APPROVED');
  const bad = cli(['--score', save('bad.md', [gatesDash(), table(FULL), 'Total: 95/100'].join('\n'))]);
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /^mismatch: stated 95, rows sum 100\r?\nplan-score: 100\/100; stated 95;/);
  const missing = cli(['--score', save('miss.md', 'nothing here')]);
  assert.equal(missing.status, 3);
});

test('--score with an unreadable report prints COULD NOT CHECK and exits 3', () => {
  const r = cli(['--score', path.join(scratch, 'nope.md')]);
  assert.equal(r.status, 3);
  assert.match(r.stdout, /^plan-score: COULD NOT CHECK \(.+\)\r?\n?$/);
});
