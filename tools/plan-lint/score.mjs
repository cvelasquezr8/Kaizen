// Plan judge report scorer: sums the nine rubric rows of a judge report, reads the seven hard gates (and an eighth when the report has one)
// and the stated total. The score is summed from the rows, never taken from the judge's own sum, and is advice: the tool words no
// approval, only whether the hard gates pass. Pure text in, result out.
import { cells } from '../../hooks/lib/board-rows.mjs';

// Same names and points as the Plan judge rubric table of method/plan-judge.md (a test compares them).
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
// Gate (h) is read when present but a report without it is complete, so old reports keep scoring.
const ALL_GATES = [...GATES, 'h'];
const FRACTION = /(-?\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)/;
const WORD = { full: 1, half: 0.5, zero: 0 };
const MARKER = /^\s*(?:[-*+]|\d+[.)])\s+/;
const fmt = (n) => String(Number(n.toFixed(3)));
const sumOf = (rows) => rows.reduce((a, r) => a + (r.score ?? 0), 0);
const strip = (l) => l.replace(/^[|*\-#_\s]+/, '');

// A report line that can carry a row or a gate: a table row ({ cells }) or a list item ({ text }). A paragraph is read only as a gate
// line, when it starts with a parenthesised letter, optionally bold: (a) PASS. Headings carry nothing.
function readable(l) {
  if (/^\s*\|/.test(l)) return { cells: cells(l) };
  if (MARKER.test(l)) return { text: l.replace(MARKER, '') };
  return /^\s*[*_`]*\([a-h]\)/.test(l) ? { text: l.trim(), bare: true } : null;
}

// { score, den } read from `text`: the first x/y, else the first word full, half or zero, else the first number.
function reading(text, points) {
  const frac = text.match(FRACTION);
  const word = text.match(/\b(full|half|zero)\b/i);
  const num = text.match(/-?\d+(?:\.\d+)?/);
  if (frac) return { score: Number(frac[1]), den: Number(frac[2]) };
  if (word) return { score: WORD[word[1].toLowerCase()] * points, den: points };
  return num ? { score: Number(num[0]), den: points } : { score: null, den: points };
}

// [letter, 'PASS'|'FAIL'|null] for a line labelled with a gate letter (null: no verdict can be read), else null. A list item reads the
// first word after the letter token; a table row reads its first cell after the label cell. Underscores and code ticks around the label or
// the verdict are markup; a verdict joined by an underscore to more text (PASS_WITH_NOTES) is another word, not PASS.
function gateOf(r) {
  const head = (r.cells ? r.cells[0] : r.text).replace(/^[*_`(\s]+/, '');
  const m = head.match(/^([a-h])(?=[)\s*_`—:-]|$)/);
  if (!m) return null;
  const rest = r.cells ? r.cells[1] ?? '' : head.slice(1);
  const word = rest.replace(/^[*_`()—:\-\s]+/, '').match(/^[A-Za-z0-9]+(?!_*[A-Za-z0-9])/)?.[0];
  return [m[1], word === 'PASS' || word === 'FAIL' ? word : null];
}

// Hard gates result, exit code and plan-score line of rows and gates. Gates a to g must all PASS; h only counts when the report has it.
// A problem that starts with missing: or unverified: means the report could not be fully checked (NOT CHECKED, exit 3), even beside a
// failed gate. Any other problem (mismatch, bad denominator, score or cut) exits 1. The score itself never changes the exit code.
function conclude(rows, gates, problems, stated) {
  const sum = sumOf(rows);
  const pass = ALL_GATES.filter((g) => gates[g] === 'PASS').length;
  const fail = ALL_GATES.filter((g) => gates[g] === 'FAIL').length;
  const unchecked = problems.some((p) => /^(missing|unverified):/.test(p));
  const status = unchecked ? 'NOT CHECKED' : fail ? 'FAIL' : 'PASS';
  const exit = unchecked ? 3 : fail || problems.length ? 1 : 0;
  const summary = `plan-score: ${fmt(sum)}/100 (advice; 90 expected); stated ${stated === null ? 'none' : fmt(stated)}; gates ${pass} PASS ${fail} FAIL; hard gates ${status}`;
  return { sum, status, exit, summary };
}

// { rows: [{ name, points, score|null }], sum, stated|null, gates: { a..h: 'PASS'|'FAIL'|undefined }, problems, status, exit, lines }.
export function scoreText(text) {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  const rows = RUBRIC.map(([name, points]) => ({ name, points, score: null, problem: '' }));
  const seen = new Set();
  const rubricLine = new Set();
  const gates = Object.fromEntries(ALL_GATES.map((g) => [g, undefined]));
  const labelled = new Set();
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
    if (!g) return;
    labelled.add(g[0]);
    if (g[1] && gates[g[0]] === undefined) gates[g[0]] = g[1];
  });
  const total = /(-?\d+(?:\.\d+)?)\s*\/\s*100\b/;
  const totalLine = lines.find((l) => /total/i.test(l) && total.test(l)) ?? lines.find((l, i) => !rubricLine.has(i) && total.test(l));
  const stated = totalLine ? Number(totalLine.match(total)[1]) : null;
  const sum = sumOf(rows);
  const missing = [...rows.filter((r) => r.score === null).map((r) => `missing: ${r.name}`), ...ALL_GATES.filter((g) => !gates[g] && (GATES.includes(g) || labelled.has(g))).map((g) => `missing: gate (${g})`)];
  const problems = [...rows.map((r) => r.problem).filter(Boolean), ...missing];
  const mismatch = stated !== null && Math.abs(stated - sum) > 0.001;
  if (mismatch) problems.push(`mismatch: stated ${fmt(stated)}, rows sum ${fmt(sum)}`);
  const { status, exit, summary } = conclude(rows, gates, problems, stated);
  return { rows, sum, stated, gates, problems, status, exit, lines: [...problems, summary] };
}

// A finding of the judge report: a list item or heading whose text starts with an id (B1, F3, M12; bold allowed) and whose first line
// holds `cuts: <target>[, <target>...]` (the key in any case). The targets end at the first sentence end or semicolon. A finding with no `cuts:` is an advisory.
const FINDING = /^\s*(?:(?:[-*+]|\d+[.)])\s+)?[#*_\s]*([A-Z]+\d+)(?![A-Za-z0-9]).*?\b[Cc][Uu][Tt][Ss]:(.*)$/;
// A verifier entry: `U<n> <text> - CONFIRMED|REFUTED|UNPROVEN`, optionally followed by more text, then a `sources:` line.
const ENTRY = /^\s*(?:[-*+]\s+)?[*_]*U\d+\b.*\s[-–—]\s+[*_]*(CONFIRMED|REFUTED|UNPROVEN)\b/;
const SOURCES = /^\s*(?:[-*+]\s+)?[*_]*sources:[*_]*\s*([^;]*)/i;

// [{ id, rows: Set of rubric indexes, gates: Set of letters, bad: [target] }] for every finding that has `cuts:`.
function cuttingFindings(text) {
  const found = [];
  for (const l of text.replace(/^﻿/, '').split(/\r?\n/)) {
    const m = l.match(FINDING);
    if (!m) continue;
    const targets = m[2].trim().split(/\.(?=[\s*_]|$)|;/)[0].split(',').map((t) => t.replace(/[*_`]/g, '').trim()).filter(Boolean);
    // A cuts: key with nothing after it is a finding whose target cannot be read, not an advisory: dropping it would restore its cut.
    const f = { id: m[1], rows: new Set(), gates: new Set(), bad: targets.length ? [] : ['(no target)'] };
    for (const t of targets) {
      const row = RUBRIC.findIndex(([name]) => name.toLowerCase() === t.toLowerCase());
      const gate = t.match(/^gate\s*\(([a-h])\)$/i);
      if (row >= 0) f.rows.add(row);
      else if (gate) f.gates.add(gate[1].toLowerCase());
      else f.bad.push(t);
    }
    found.push(f);
  }
  return found;
}

// Map of finding id to the verdict of the first verifier entry whose sources line (<auditor>:<id>, comma separated, up to a semicolon) names it.
function verdictsById(text) {
  const byId = new Map();
  let verdict = null;
  for (const l of text.replace(/^﻿/, '').split(/\r?\n/)) {
    const e = l.match(ENTRY);
    if (e) verdict = e[1];
    const s = verdict && !e && l.match(SOURCES);
    if (!s) continue;
    for (const [, id] of s[1].matchAll(/[^\s,:]+:([A-Za-z]+\d+)/g)) if (!byId.has(id)) byId.set(id, verdict);
    verdict = null;
  }
  return byId;
}

// scoreText of a judge report, adjusted by the finding verifier's verdicts: the judge's cut stands only where a CONFIRMED finding cuts it.
// A row below full with no CONFIRMED cutting finding goes back to full; with some CONFIRMED and some not, a zero becomes half and a half
// stays half. A gate FAIL stays only when a CONFIRMED finding cuts it. The stated total is still compared with the judge's own rows.
export function scoreVerdicts(reportText, verdictsText) {
  const base = scoreText(reportText);
  const cutting = cuttingFindings(reportText);
  const byId = verdictsById(verdictsText);
  const errors = [
    ...cutting.flatMap((f) => f.bad.map((t) => `bad-cut: ${f.id} ${t}`)),
    ...cutting.filter((f) => !byId.has(f.id)).map((f) => `unverified: ${f.id}`),
  ];
  const confirmed = (f) => byId.get(f.id) === 'CONFIRMED';
  // A confirmed finding must be fixed whatever it does to the score, so it is named even when the report cannot be fully checked.
  const ids = [...new Set(cutting.filter(confirmed).map((f) => f.id))];
  const toFix = ids.length ? [`to fix before the recheck: ${ids.join(', ')}`] : [];
  const finish = (rows, gates, lines) => {
    const problems = [...base.problems, ...errors];
    const { sum, status, exit, summary } = conclude(rows, gates, problems, base.stated);
    return { rows, sum, stated: base.stated, gates, problems, status, exit, lines: [...problems, ...lines, ...toFix, summary] };
  };
  if (errors.length) return finish(base.rows, base.gates, []);
  const restored = [];
  const unnamed = [];
  const rows = base.rows.map((r, k) => {
    if (r.score === null || r.problem || r.score >= r.points) return r;
    const cuts = cutting.filter((f) => f.rows.has(k));
    if (!cuts.length) unnamed.push(r.name);
    const kept = cuts.filter(confirmed).length;
    const score = kept === 0 ? r.points : kept === cuts.length ? r.score : Math.max(r.score, r.points / 2);
    if (score === r.score) return r;
    restored.push(`restored: ${r.name} ${fmt(r.score)}/${r.points} -> ${fmt(score)}/${r.points}`);
    return { ...r, score };
  });
  const gates = { ...base.gates };
  for (const g of ALL_GATES) {
    if (gates[g] !== 'FAIL') continue;
    if (!cutting.some((f) => f.gates.has(g))) unnamed.push(`gate (${g})`);
    if (cutting.some((f) => f.gates.has(g) && confirmed(f))) continue;
    gates[g] = 'PASS';
    restored.push(`restored: gate (${g}) FAIL -> PASS`);
  }
  const count = (v) => cutting.filter((f) => byId.get(f.id) === v).length;
  const tally = `verdicts: ${cutting.length} cutting findings, ${count('CONFIRMED')} confirmed, ${count('REFUTED')} refuted, ${count('UNPROVEN')} unproven`;
  return finish(rows, gates, [...restored, ...unnamed.map((t) => `warning: no cutting finding names ${t}`), tally]);
}
