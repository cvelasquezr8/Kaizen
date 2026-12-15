// Plan judge report scorer: sums the nine rubric rows of a judge report, reads the seven hard gates and the stated total,
// and decides approval from the rows, never from the judge's own sum. Pure text in, result out.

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
const FRACTION = /(\d+(?:\.\d+)?)\s*\/\s*(\d+)/;
const WORD = { full: 1, half: 0.5, zero: 0 };
const fmt = (n) => String(Number(n.toFixed(3)));
const strip = (l) => l.replace(/^[|*\-#_\s]+/, '');

// { rows: [{ name, points, score|null }], sum, stated|null, gates: { a..g: 'PASS'|'FAIL'|undefined }, problems, status, exit, lines }.
export function scoreText(text) {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  const rows = RUBRIC.map(([name, points]) => ({ name, points, score: null, problem: '' }));
  const seen = new Set();
  const rubricLine = new Set();
  lines.forEach((l, i) => {
    const t = strip(l);
    RUBRIC.forEach(([name], k) => {
      if (!t.toLowerCase().startsWith(name.toLowerCase())) return;
      rubricLine.add(i);
      if (seen.has(k)) return;
      seen.add(k);
      const rest = t.slice(name.length);
      const frac = rest.match(FRACTION);
      const word = rest.match(/\b(full|half|zero)\b/i);
      const num = rest.match(/\d+(?:\.\d+)?/);
      if (frac) {
        rows[k].score = Number(frac[1]);
        if (Number(frac[2]) !== rows[k].points) rows[k].problem = `bad-denominator: ${name} ${frac[1]}/${frac[2]} (rubric ${rows[k].points})`;
      } else if (word) rows[k].score = WORD[word[1].toLowerCase()] * rows[k].points;
      else if (num) rows[k].score = Number(num[0]);
    });
  });
  const total = /(\d+(?:\.\d+)?)\s*\/\s*100\b/;
  const totalLine = lines.find((l) => /total/i.test(l) && total.test(l)) ?? lines.find((l, i) => !rubricLine.has(i) && total.test(l));
  const stated = totalLine ? Number(totalLine.match(total)[1]) : null;
  const gates = Object.fromEntries(GATES.map((g) => [g, undefined]));
  for (const l of lines) {
    const m = l.replace(/^[|*\-#_\s(]+/, '').match(/^([a-g])(?:\)|\s|\*|—|-|:)/);
    const verdict = m && l.match(/\b(PASS|FAIL)\b/);
    if (verdict && gates[m[1]] === undefined) gates[m[1]] = verdict[1];
  }
  const sum = rows.reduce((a, r) => a + (r.score ?? 0), 0);
  const missing = [...rows.filter((r) => r.score === null).map((r) => `missing: ${r.name}`), ...GATES.filter((g) => !gates[g]).map((g) => `missing: gate (${g})`)];
  const problems = [...rows.map((r) => r.problem).filter(Boolean), ...missing];
  const mismatch = stated !== null && Math.abs(stated - sum) > 0.001;
  if (mismatch) problems.push(`mismatch: stated ${fmt(stated)}, rows sum ${fmt(sum)}`);
  const pass = GATES.filter((g) => gates[g] === 'PASS').length;
  const fail = GATES.filter((g) => gates[g] === 'FAIL').length;
  const status = sum >= 90 && pass === GATES.length && !missing.length ? 'APPROVED' : 'NOT APPROVED';
  const exit = missing.length ? 3 : status !== 'APPROVED' || problems.length ? 1 : 0;
  const summary = `plan-score: ${fmt(sum)}/100; stated ${stated === null ? 'none' : fmt(stated)}; gates ${pass} PASS ${fail} FAIL; ${status}`;
  return { rows, sum, stated, gates, problems, status, exit, lines: [...problems, summary] };
}
