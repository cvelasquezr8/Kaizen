// Plan judge report scorer: sums the nine rubric rows of a judge report, reads the seven hard gates and the stated total,
// and decides approval from the rows, never from the judge's own sum. Pure text in, result out.
import { cells } from '../../hooks/lib/board-rows.mjs';

// Same names and points as the Plan judge rubric table of method/planning.md (a test compares them).
export const RUBRIC = [
  ['Goal clarity', 10],
  ['One outcome per task', 10],
  ['Validator quality', 15],
  ['Evidence for claims', 10],
  ['Spec depth', 10],
  ['Dependencies and order', 10],
  ['Risks and pre-mortem', 15],
  ['Size', 10],
  ['Rollback', 10],
];
const GATES = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
const FRACTION = /(-?\d+(?:\.\d+)?)\s*\/\s*(\d+)/;
const WORD = { full: 1, half: 0.5, zero: 0 };
const MARKER = /^\s*(?:[-*+]|\d+[.)])\s+/;
const fmt = (n) => String(Number(n.toFixed(3)));
const strip = (l) => l.replace(/^[|*\-#_\s]+/, '');

// A report line that can carry a row or a gate: a table row ({ cells }) or a list item ({ text }). A paragraph is read only as a gate
// line, when it starts with a parenthesised letter, optionally bold: (a) PASS. Headings carry nothing.
function readable(l) {
  if (/^\s*\|/.test(l)) return { cells: cells(l) };
  if (MARKER.test(l)) return { text: l.replace(MARKER, '') };
  return /^\s*[*_]*\([a-g]\)/.test(l) ? { text: l.trim(), bare: true } : null;
}

// { score, den } read from `text`: the first x/y, else the first word full, half or zero, else the first number.
function reading(text, points) {
  const frac = text.match(FRACTION);
  const word = text.match(/\b(full|half|zero)\b/i);
  const num = text.match(/\d+(?:\.\d+)?/);
  if (frac) return { score: Number(frac[1]), den: Number(frac[2]) };
  if (word) return { score: WORD[word[1].toLowerCase()] * points, den: points };
  return num ? { score: Number(num[0]), den: points } : { score: null, den: points };
}

// 'PASS' or 'FAIL' for a gate line, 'letter' when it names a gate with another verdict, or null. A list item reads the first word after
// the letter token; a table row reads its first cell after the label cell.
function gateOf(r) {
  const head = (r.cells ? r.cells[0] : r.text).replace(/^[*(\s]+/, '');
  const m = head.match(/^([a-g])(?=[)\s*—:-]|$)/);
  if (!m) return null;
  const rest = r.cells ? r.cells[1] ?? '' : head.slice(1);
  const word = rest.replace(/^[*()—:\-\s]+/, '').match(/^\w+/)?.[0];
  return word === 'PASS' || word === 'FAIL' ? [m[1], word] : null;
}

// { rows: [{ name, points, score|null }], sum, stated|null, gates: { a..g: 'PASS'|'FAIL'|undefined }, problems, status, exit, lines }.
export function scoreText(text) {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  const rows = RUBRIC.map(([name, points]) => ({ name, points, score: null, problem: '' }));
  const seen = new Set();
  const rubricLine = new Set();
  const gates = Object.fromEntries(GATES.map((g) => [g, undefined]));
  lines.forEach((l, i) => {
    const r = readable(l);
    if (!r) return;
    const t = r.cells ? strip(r.cells[0] ?? '') : strip(r.text);
    RUBRIC.forEach(([name], k) => {
      if (r.bare || !t.toLowerCase().startsWith(name.toLowerCase())) return;
      rubricLine.add(i);
      if (seen.has(k)) return;
      seen.add(k);
      const { score, den } = reading(r.cells ? r.cells[1] ?? '' : t.slice(name.length), rows[k].points);
      rows[k].score = score;
      if (score === null) return;
      const pts = rows[k].points;
      if (den !== pts) rows[k].problem = `bad-denominator: ${name} ${fmt(score)}/${den} (rubric ${pts})`;
      else if (![0, pts / 2, pts].includes(score)) rows[k].problem = `bad-score: ${name} ${fmt(score)}/${pts}`;
    });
    const g = gateOf(r);
    if (g && gates[g[0]] === undefined) gates[g[0]] = g[1];
  });
  const total = /(\d+(?:\.\d+)?)\s*\/\s*100\b/;
  const totalLine = lines.find((l) => /total/i.test(l) && total.test(l)) ?? lines.find((l, i) => !rubricLine.has(i) && total.test(l));
  const stated = totalLine ? Number(totalLine.match(total)[1]) : null;
  const sum = rows.reduce((a, r) => a + (r.score ?? 0), 0);
  const missing = [...rows.filter((r) => r.score === null).map((r) => `missing: ${r.name}`), ...GATES.filter((g) => !gates[g]).map((g) => `missing: gate (${g})`)];
  const problems = [...rows.map((r) => r.problem).filter(Boolean), ...missing];
  const mismatch = stated !== null && Math.abs(stated - sum) > 0.001;
  if (mismatch) problems.push(`mismatch: stated ${fmt(stated)}, rows sum ${fmt(sum)}`);
  const pass = GATES.filter((g) => gates[g] === 'PASS').length;
  const fail = GATES.filter((g) => gates[g] === 'FAIL').length;
  const badScore = rows.some((r) => r.problem.startsWith('bad-score'));
  const status = sum >= 90 && pass === GATES.length && !missing.length && !badScore ? 'APPROVED' : 'NOT APPROVED';
  const exit = missing.length ? 3 : status !== 'APPROVED' || problems.length ? 1 : 0;
  const summary = `plan-score: ${fmt(sum)}/100; stated ${stated === null ? 'none' : fmt(stated)}; gates ${pass} PASS ${fail} FAIL; ${status}`;
  return { rows, sum, stated, gates, problems, status, exit, lines: [...problems, summary] };
}
