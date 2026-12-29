// Rules of a plan: what approve-work looks for when a plan is approved, each the proof of a step that comes before it. A rule is
// one entry of RULES: its name (the one of guards.json and hook-rules.json), the id of its function, `due(plan)`, whether this
// plan asks it, `missing(plan)`, what is missing in fixed words or null, and `proof(plan)`, how to give it. plan is what
// planFacts returns, plus parts, what the record holds of it. See README.md in this folder.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { plain } from '../../hooks/lib/board-rows.mjs';
import { ownerQuote } from '../../hooks/lib/guard-core.mjs';
import { readBlock, shellWord } from '../compliance/compliance.mjs';
import * as judgeStore from '../judge/judge.mjs';
import { planDigest } from '../plan-lint/digest.mjs';
import { uncommented } from '../plan-lint/gate.mjs';
import { planOf, scan, section, tablesIn } from '../plan-lint/plan-lint.mjs';
import { isDocsOrConfig } from '../risk-tier/risk-tier.mjs';

const ITEM_FOLDER = /^\d{3} - ./;
const NO_FILE = /^(none|item folder only)$/i;
const DATE = /\b\d{4}-\d{2}-\d{2}\b/;
const LIST_ITEM = /^\s{0,3}(?:[-*+]|\d+[.)])\s/;
const SKIPPED = /plan judge skipped:(.*)/i;
const COMMAND = /`[^`]+`/;
const PLANNED = /\bhidden test:\s*planned\b/i;
const WHY_NONE = /\bno hidden test:\s*[\p{L}\p{N}]/iu;
const GATE_BLOCK = { status: /./, blocking: /./, blockers: /./, candidate: /./, suggested_next: /./ };
const SEARCH_MS = 5000;

export const openRows = (rows) => rows.filter((r) => !/^(done|dropped)/i.test(plain(r.state)));
const liveRows = (rows) => rows.filter((r) => !r.dropped);

// The task rows with their Files and Detail cells, or null for a plan with no task table.
function taskRows(s) {
  const { rows, table } = planOf(s);
  if (!table) return null;
  const tasks = tablesIn(s, 0, s.lines.length).find((t) => t.rows.some((r) => r.line === rows[0]?.line));
  const cell = (row, name) => tasks?.rows.find((r) => r.line === row.line)?.cells[tasks.names.indexOf(name)] ?? '';
  return rows.map((r) => ({ ...r, files: cell(r, 'files'), detail: cell(r, 'detail') }));
}

// The item folder that holds the plan: a `NNN - Name` child of the items root or of its items-resolved folder, else null.
function itemOf(file) {
  const root = process.env.KAIZEN_ITEMS_ROOT;
  if (!root) return null;
  for (const base of [path.resolve(root), path.resolve(root, 'items-resolved')]) {
    const [name, ...rest] = path.relative(base, file).split(path.sep);
    if (rest.length && ITEM_FOLDER.test(name)) return path.join(base, name);
  }
  return null;
}

const docsOnly = (cell) => {
  const entries = cell.split(',').map((e) => e.replace(/`|\*\*/g, '').trim()).filter(Boolean);
  return entries.length > 0 && entries.every((e) => NO_FILE.test(e) || isDocsOrConfig(e.replaceAll('\\', '/')));
};

// The tier of the plan judge: high with one high task, low when every task only edits docs or config, else medium.
function tierOf(rows) {
  const live = liveRows(rows);
  if (live.some((r) => r.risk === 'high')) return 'high';
  return live.length && live.every((r) => docsOnly(r.files)) ? 'low' : 'medium';
}

// What the rules see of a plan file, or null for a note with no task table. A file that cannot be read has no text, rows or
// digest, so every rule that needs them counts as missing; failure says why.
export function planFacts(file) {
  const item = itemOf(file);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (failure) {
    return { path: file, text: null, rows: null, item, tier: null, digest: null, failure };
  }
  const rows = taskRows(scan(text));
  return rows && { path: file, text, rows, item, tier: tierOf(rows), digest: planDigest(text) };
}

// The plan without what stands in its comments and fences; log is the line its Log starts at.
function visible(text) {
  const s = scan(text);
  return { ...s, lines: uncommented(s.lines, s.fenced).map((l, i) => (s.fenced[i] ? '' : l)) };
}

// The items of the Evidence section, each as one text: its list items with their continuation lines, and its table rows.
function evidence(s) {
  const at = section(s, /^##\s+Evidence\b/i);
  if (!at) return [];
  const rows = new Set(tablesIn(s, at.from, at.to).flatMap((t) => t.rows.map((r) => r.line - 1)));
  const items = [];
  let open = false; // whether the next line can continue a list item
  for (let i = at.from; i < at.to; i++) {
    const line = s.lines[i];
    if (rows.has(i) || LIST_ITEM.test(line)) {
      items.push(line);
      open = !rows.has(i);
    } else if (!line.trim() || /^#{1,6}\s/.test(line)) open = false;
    else if (open) items[items.length - 1] += ` ${line.trim()}`;
  }
  return items;
}

// What may be a path in an evidence item: each code span and each word, without a line number after it.
const pathsIn = (item) => [...[...item.matchAll(/(`+)(.+?)\1/g)].map((m) => m[2]), ...item.split(/[\s`,;()[\]<>"']+/)]
  .map((w) => w.trim().replace(/[.:]+$/, '').replace(/(?::\d+(?:[-–]\d+)?)+$/, ''))
  .filter((w) => /[./\\]/.test(w));

const isFile = (file) => {
  try { return fs.statSync(file).isFile(); } catch { return false; }
};

// Whether an evidence item names a file of the item: from the folder of the plan, its parent or the item. Only a path that
// lies in the item is looked at on disk.
function citesItemFile(plan, s) {
  const folder = path.dirname(plan.path);
  const bases = [folder, path.dirname(folder), plan.item];
  const inside = (file) => {
    const rel = path.relative(plan.item, file);
    return !rel.startsWith('..') && !path.isAbsolute(rel);
  };
  return evidence(s).some((item) => pathsIn(item).some((p) => bases.some((base) => {
    const file = path.resolve(base, p);
    return inside(file) && isFile(file);
  })));
}

function briefMissing(plan) {
  const s = visible(plan.text);
  const registered = tablesIn(s, 0, s.log).some((t) => ['id', 'blocks', 'state'].every((n) => t.names.includes(n)))
    || s.lines.slice(0, s.log).some((l) => /^(Gap register: none|No gaps:)/.test(l));
  const words = [
    ...(citesItemFile(plan, s) ? [] : ['no evidence cites a file of the item']),
    ...(registered ? [] : ['no gap register and no line that says there is no gap']),
  ];
  return words.length ? words.join(', and ') : null;
}

// A dated `Owner words` line with a quote under it, or an OWNER-SAID item of the evidence with a date and quoted words.
function answered(plan) {
  const s = visible(plan.text);
  const before = s.lines.slice(0, s.log);
  return before.some((l, i) => l.startsWith('Owner words') && DATE.test(l) && before.slice(i + 1, i + 4).some((q) => /^\s*>/.test(q)))
    || evidence(s).some((item) => /\bOWNER-SAID\b/.test(item) && DATE.test(item) && ownerQuote(item));
}

// Whether a report of audits/ passes this digest. Those whose name starts with that of the plan are read first, as they are
// likely its own, then the others only when none of those passes, each group newest first, as the recheck is the last one
// written. A name only orders. The search stops at the first that passes, or after SEARCH_MS.
function search(dir, planFile, digest) {
  const deadline = Date.now() + SEARCH_MS;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) {
    if (e.code === 'ENOENT') return 'none';
    throw e;
  }
  const stem = path.basename(planFile).replace(/\.md$/i, '').replace(/-PLAN$/i, '').toLowerCase();
  const names = entries.filter((e) => e.isFile() && /\.md$/i.test(e.name)).map((e) => e.name);
  const named = (name) => name.toLowerCase().startsWith(stem);
  let failure;
  for (const group of [names.filter(named), names.filter((name) => !named(name))]) {
    const reports = [];
    for (const name of group) {
      if (Date.now() > deadline) return 'late';
      const file = path.join(dir, name);
      reports.push({ file, time: fs.statSync(file).mtimeMs });
    }
    for (const { file } of reports.sort((a, b) => b.time - a.time)) {
      if (Date.now() > deadline) return 'late';
      try {
        const { fields } = readBlock(fs.readFileSync(file, 'utf8'), 'kaizen-gate', GATE_BLOCK, ['blocking', 'blockers', 'suggested_next']);
        if (fields?.status === 'PASS' && fields.candidate === digest) return 'passed';
      } catch (e) { failure = e; }
    }
  }
  if (failure) throw failure; // the report that could not be read may be the one
  return 'none';
}

// A skip of the judge counts only with one of the two reasons of method/plan-judge.md, read by their words.
const skips = (line) => {
  const why = SKIPPED.exec(line)?.[1] ?? '';
  return /\bconfirmed\b/i.test(why) || (/\btier\b/i.test(why) && /\blow\b/i.test(why));
};

function judgeMissing(plan) {
  const s = scan(plan.text);
  if (s.lines.slice(s.log).some(skips)) return null;
  const found = search(path.join(plan.item, 'audits'), plan.path, plan.digest);
  if (found === 'passed') return null;
  return found === 'late' ? 'not found in 5 s' : 'no judge report passes the digest of the plan';
}

// The store is asked only yes or no; it says nothing about where the tests are.
const untested = (plan) => liveRows(plan.rows).some((r) => r.risk === 'high' && COMMAND.test(r.validator)
  && !PLANNED.test(r.detail) && !WHY_NONE.test(r.detail)
  && !judgeStore.hasTest(path.basename(plan.item), plain(r.id).split(/\s+/)[0]));

// A value from outside in a line that may be pasted: quoted, or as data when it could act in a shell.
const word = (value) => (shellWord(value) === value ? `'${value}'` : shellWord(value));
const toolAt = (relative) => word(fileURLToPath(new URL(relative, import.meta.url)));

const ofItem = (plan) => plan.item !== null;

export const RULES = [
  {
    name: 'gate',
    fn: 'F24',
    due: () => true,
    missing: ({ parts }) => {
      if (parts.gate.status === 'PASS') return null;
      return parts.gate.error ? 'the plan gate could not run' : 'the plan gate does not pass';
    },
    proof: (plan) => `Run node ${toolAt('../plan-lint/plan-lint.mjs')} --gate --repo <repository> ${word(plan.path)} and fix what it names.`,
  },
  {
    name: 'estimate',
    fn: 'F16',
    due: ofItem,
    missing: ({ parts }) => (parts.estimate.line && parts.estimate.minutes > 0 ? null : 'no Estimate line or a live task without minutes'),
    proof: (plan) => `In ${word(plan.path)}, write the Estimate: line above the first section (node ${toolAt('../metrics/metrics.mjs')} estimate <plan> --header --type <type> prints it) and est <n> min in every live Detail.`,
  },
  {
    name: 'waves',
    fn: 'F19',
    due: (plan) => ofItem(plan) && openRows(plan.rows).length >= 3,
    missing: ({ parts }) => (parts.waves && !parts.waves.error ? null : 'the waves of the open tasks could not be worked out'),
    proof: (plan) => `Run node ${toolAt('../waves/waves.mjs')} ${word(plan.path)} and fix what it names.`,
  },
  {
    name: 'brief',
    fn: 'F21',
    due: ofItem,
    missing: briefMissing,
    proof: (plan) => `In ${word(plan.path)}, cite in ## Evidence a file of the item folder by its path, and keep a gap register table (ID, Blocks, State) or a line Gap register: none.`,
  },
  {
    name: 'answers',
    fn: 'F22',
    due: ofItem,
    missing: (plan) => (answered(plan) ? null : 'no answer of the owner with a date and words in quotes'),
    proof: (plan) => `In ${word(plan.path)}, write a line Owner words, <date>: with the quote under it (> ...), or an OWNER-SAID evidence item with the date and the words in quotes.`,
  },
  {
    name: 'judge',
    fn: 'F23',
    due: (plan) => ofItem(plan) && plan.tier !== 'low',
    missing: judgeMissing,
    proof: (plan) => `Save the report of the plan judge in audits/ of the item, its kaizen-gate block with status: PASS and candidate: ${plan.digest}, or write in the Log of ${word(plan.path)} plan judge skipped: <reason>, where the reason is that every task corrects a confirmed finding or the risk tier of the plan is low.`,
  },
  {
    name: 'hidden-test',
    fn: 'F40',
    due: ofItem,
    missing: (plan) => (untested(plan) ? 'a high task with a command has no hidden test' : null),
    proof: (plan) => `Put it with node ${toolAt('../judge/judge.mjs')} put ${word(path.basename(plan.item))} <task> <file>, or say hidden test: planned, or no hidden test: <reason>, in the Detail of each high task of ${word(plan.path)}.`,
  },
];

// The rules of this run: a test may take one out, to show that its proof is what keeps a case quiet.
export const activeRules = () => RULES.filter((r) => !(process.env.KAIZEN_GUARD_TEST === '1' && process.env.KAIZEN_TEST_SKIP_RULE === r.name));

// The rules this plan asks. One that cannot tell is asked.
export const dueRules = (plan, rules) => rules.filter((rule) => {
  try { return rule.due(plan); } catch { return true; }
});

// The rules the plan asks that have something missing, with their words.
export const missingRules = (plan, rules) => dueRules(plan, rules).flatMap((rule) => {
  let words;
  try { words = rule.missing(plan); } catch { words = 'could not be read'; }
  return words ? [{ rule, words }] : [];
});
