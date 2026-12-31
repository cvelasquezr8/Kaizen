import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildWeek, renderWeek, main } from './week.mjs';

const FROM = '2026-12-07T20:00:00Z';
const TO = '2026-12-14T20:00:00Z';
const FROM_MS = Date.parse(FROM);
const TO_MS = Date.parse(TO);
const DAY = 86400000;
const MIN = 60000;
const NOW = new Date('2026-12-16T12:00:00-05:00');
const at = (hhmm, day = '2026-12-10') => `${day}T${hhmm}:00Z`;
const OLD = '2026-12-01T09:00:00Z';
const EARLY = '2026-12-01T00:00:00.000Z';
const ALPHA = '001 - Alpha';
const BETA = '002 - Beta';
const GAMMA = '003 - Gamma';
const DELTA = '004 - Delta';

function scratch(t, prefix = 'kaizen-week-practice-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Ledger rows are raw JSON lines, never written through the ledger recorder.
const est = { activeMs: 1, wallMs: 2 * MIN, tokens: 3, costUsd: 4 };
const rowOf = {
  task: (id, withEstimate = true) => ({ kind: 'task', time: EARLY, task: id, type: 'tool', ...(withEstimate ? { estimate: est } : {}) }),
  tdd: (id) => ({ kind: 'tdd', time: EARLY, task: id, red: 'yes', green: 'yes', tests_added: 1 }),
  audit: (id, auditor = 'validator') => ({ kind: 'audit', time: EARLY, task: id, round: 1, auditor, reported: 1, unique: 1, confirmed: 0, refuted: 0, unproven: 0 }),
  codex: (id) => ({ kind: 'codex', time: EARLY, task: id, round: 1, log: 'x.log', tokens: 1 }),
};
const finding = (task, id, verdict, time) => ({ kind: 'finding', time, task, round: 1, id, sources: `validator:${id}`, verdict });
const correction = (task, time) => ({ kind: 'correction', time, task, round: 2 });

const gateText = (over = {}) => ['# Audit report', '', '```kaizen-gate', ...Object.entries({ status: 'PASS', blocking: 'no', blockers: 'none', candidate: 'aaaaaaa', suggested_next: 'close the task', ...over }).map(([k, v]) => `${k}: ${v}`), '```', ''].join('\n');
const statusOf = (rows) => ['# Status', '', '| Task | State | Validator | Detail | Updated |', '| --- | --- | --- | --- | --- |', ...rows, ''].join('\n');

// One task of an item: its board row (board null: no row), its audit reports (pass, fail, none), its ledger rows and its close.
const taskSpec = (id, o = {}) => ({
  id, board: 'done', validator: '`npm test`', reports: 'pass', kinds: ['task', 'tdd', 'audit', 'codex'], estimate: true,
  closeAt: at('11:00'), backfilled: false, updated: '2026-12-10', extra: [], ...o,
});

function writeItem(root, name, specs, { readme = '2026-12-10', status = true, junk = false } = {}) {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, 'audits'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'metrics'));
  const ledger = [];
  const board = [];
  for (const s of specs) {
    if (s.board) board.push(`| ${s.id} Name | ${s.board} | ${s.validator} | delivered: aaaaaaa | ${s.updated} |`);
    for (const k of s.kinds) ledger.push(k === 'task' ? rowOf.task(s.id, s.estimate) : rowOf[k](s.id));
    if (s.closeAt) ledger.push({ kind: 'close', time: s.closeAt, task: s.id, ...(s.backfilled ? { backfilled: 'yes' } : {}) });
    ledger.push(...s.extra);
    if (s.reports !== 'none') {
      for (const kind of ['validator', 'codex']) {
        const over = s.reports === 'fail' && kind === 'validator' ? { status: 'FAIL', blocking: 'yes', blockers: 'F1' } : {};
        fs.writeFileSync(path.join(dir, 'audits', `${s.id}-${kind}.md`), gateText(over));
      }
    }
  }
  if (status) fs.writeFileSync(path.join(dir, 'STATUS.md'), statusOf(board));
  fs.writeFileSync(path.join(dir, '00-README.md'), ['# Sample', '', 'Status: active', `Updated: ${readme}`, ''].join('\n'));
  fs.writeFileSync(path.join(dir, 'metrics', 'ledger.jsonl'), ledger.map((r) => JSON.stringify(r)).join('\n') + '\n' + (junk ? 'not a json line\n' : ''));
}

// A Kaizen root: the two item check scripts (stubs) and the docs the markers are counted in.
function kaizenFixture(t, { lessons = 0 } = {}) {
  const dir = scratch(t, 'kaizen-week-practice-root-');
  const put = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  put('skills/table-audit/check-audit.mjs', "console.log('stub check'); process.exit(0);\n");
  put('checks/check-lessons.mjs', `console.log('stub check'); process.exit(${lessons});\n`);
  put('CORE.md', ['# Core', 'Practice: a rule is proven when kept. (not yet practiced) (in part) (guidance) Log mode Known defect', '- Plan judge scores the plan. (not yet practiced)', '- Ask the owner in rounds. (guidance)', '- Teach-back is done. Not Yet Practiced and (guidance)', '- Gap register holds the gaps. (in part)', ''].join('\n'));
  put('README.md', '# Readme\nKnown defect: none worth noting.\n');
  put('method/a.md', '# A\nThis is NOT YET PRACTICED today.\n');
  put('method/b.md', '# B\n(in part) Kept in some cases.\nKept in part of the cases, with no mark.\n');
  put('method/skip.txt', '(not yet practiced)\n');
  put('catalog/hooks.md', '| a | Log mode |\n| b | Known defect |\n');
  put('catalog/tools.md', 'Alive (guidance) and still (guidance) here.\n');
  put('notes/x.md', '(not yet practiced) (guidance) Log mode Known defect\n');
  return dir;
}

function writeMain(root) {
  writeItem(root, ALPHA, [
    taskSpec('A1', { extra: [rowOf.audit('A1', 'finding-verifier'), finding('A1', 'f1', 'UNVERIFIED', at('09:00')), finding('A1', 'f1', 'CONFIRMED', at('10:00')), finding('A1', 'f2', 'REFUTED', at('10:05')), finding('A1', 'f5', 'CONFIRMED', OLD)] }),
    taskSpec('A2', { validator: 'run the tests', extra: [finding('A2', 'f3', 'UNPROVEN', at('10:10')), correction('A2', at('10:20'))] }),
    taskSpec('A3', { reports: 'none' }),
    taskSpec('A4', { reports: 'fail' }),
    taskSpec('A5', { kinds: ['task', 'tdd', 'audit'] }),
    taskSpec('A6', { closeAt: FROM }),
    taskSpec('A7', { closeAt: TO }),
    taskSpec('A8', { closeAt: OLD }),
    taskSpec('A9', { backfilled: true }),
    taskSpec('A10', { board: null, kinds: ['task'], estimate: false, reports: 'none' }),
    taskSpec('A11', { board: 'doing', kinds: [], reports: 'none' }),
  ], { readme: '2026-12-09' });
  writeItem(root, BETA, [
    taskSpec('B1', { closeAt: at('11:00', '2026-12-11'), extra: [rowOf.audit('B1', 'Finding-Verifier'), finding('B1', 'f4', 'UNVERIFIED', at('09:00', '2026-12-11'))] }),
    taskSpec('B2', { kinds: ['task', 'tdd', 'audit'], closeAt: at('11:00', '2026-12-12') }),
  ], { junk: true });
}
const writeClean = (root) => writeItem(root, BETA, [taskSpec('B1')]);

const LIVE_MIXED = {
  lines: ['OK liveness-hook:a: live (last 2026-12-10)', 'DORMANT liveness-hook:b: trigger not yet met (owner: none)', 'BROKEN liveness-hook:c: not wired in settings.json (owner: none)', 'UNKNOWN liveness-hook:d: settings.json: unreadable (owner: none)'],
  summary: 'liveness: 3/6 live', counts: { total: 6, live: 3, dormant: 1, broken: 1, unknown: 1, excepted: 0 }, ok: false,
};
const LIVE_OK = { lines: ['OK liveness-hook:a: live (last 2026-12-10)'], summary: 'liveness: 1/1 live', counts: { total: 1, live: 1, dormant: 0, broken: 0, unknown: 0, excepted: 0 }, ok: true };

function world(t, write = writeMain, kaizenOpts) {
  const root = scratch(t);
  write(root);
  return { root, claudeHome: scratch(t), codexHome: scratch(t), kaizen: kaizenFixture(t, kaizenOpts), calls: [] };
}
// Every call injects liveness and kaizenRoot: nothing reads the real profile, homes or items.
async function build(w, { liveness, ...rest } = {}) {
  const fake = async (args) => { w.calls.push(args); return LIVE_MIXED; };
  return buildWeek({ from: FROM, to: TO, root: w.root, claudeHome: w.claudeHome, codexHomes: [w.codexHome], liveness: liveness ?? fake, kaizenRoot: w.kaizen, ...rest });
}
const renderOf = (r) => renderWeek({ ...r, notes: null, sources: { ...r.sources, command: null } });

// The assertions below name the missing field or section, so a red run says what is not built yet.
function practiceOf(r) {
  assert.ok(r.practice && typeof r.practice === 'object', 'the week JSON has no practice object');
  return r.practice;
}
function sectionOf(md) {
  const i = md.indexOf('## Practice');
  assert.notEqual(i, -1, 'the report has no ## Practice section');
  const rest = md.slice(i + '## Practice'.length);
  const j = rest.search(/^## /m);
  return (j < 0 ? rest : rest.slice(0, j)).trim();
}
const sorted = (a) => [...a].sort();
const ruleOf = (P, check) => P.rules.find((x) => x.check === check);
const itemRuleOf = (P, check) => P.itemRules.find((x) => x.check === check);
const gapOf = (P, check, detail) => P.gapDetails.find((g) => g.check === check && g.detail === detail);
const sectionLine = (section, start) => section.split('\n').find((l) => l.startsWith(start));

function reportOf(dir, date = '2026-12-14') {
  return {
    md: fs.readFileSync(path.join(dir, `WEEKLY-REPORT-${date}.md`), 'utf8'),
    json: JSON.parse(fs.readFileSync(path.join(dir, `WEEKLY-REPORT-${date}.json`), 'utf8')),
  };
}
// main uses the default liveness and kaizen root: the home is a scratch folder and KAIZEN_ROOT the fixture.
async function runMain(t, w, out) {
  const home = path.join(scratch(t), '.claude');
  fs.mkdirSync(home);
  const saved = process.env.KAIZEN_ROOT;
  process.env.KAIZEN_ROOT = w.kaizen;
  const err = [];
  const { log, error } = console;
  console.log = () => {};
  console.error = (...a) => err.push(a.join(' '));
  try {
    const code = await main(['--from', FROM, '--to', TO, '--root', w.root, '--claude-home', home, '--codex-home', w.codexHome, '--out', out], { now: NOW });
    return { code, err: err.join('\n') };
  } finally {
    console.log = log;
    console.error = error;
    if (saved === undefined) delete process.env.KAIZEN_ROOT; else process.env.KAIZEN_ROOT = saved;
  }
}
const outDir = (t) => {
  const dir = path.join(scratch(t), 'out');
  fs.mkdirSync(dir);
  return dir;
};
const previousReport = (out, to, practice) => fs.writeFileSync(path.join(out, `WEEKLY-REPORT-${to.slice(0, 10)}.json`), JSON.stringify({ from: new Date(Date.parse(to) - 7 * DAY).toISOString(), to, ...(practice ? { practice } : {}) }));

test('a close exactly at from counts, one exactly at to, one just before from and a backfilled one do not', async (t) => {
  const w = world(t, (root) => writeItem(root, ALPHA, [
    taskSpec('E1', { closeAt: FROM }),
    taskSpec('E2', { closeAt: TO, validator: 'run the tests' }),
    taskSpec('E3', { backfilled: true, validator: 'run the tests' }),
    taskSpec('E4', { closeAt: new Date(FROM_MS - 1).toISOString(), validator: 'run the tests' }),
  ]));
  const P = practiceOf(await build(w));
  assert.equal(P.closes, 1);
  assert.deepEqual([ruleOf(P, 'validator').practiced, ruleOf(P, 'validator').skipped, ruleOf(P, 'validator').tasks], [1, 0, []]);
});

test('boundary: practice text follows the tier', async (t) => {
  const r = await build(world(t));
  const text = practiceOf(r).rules.find((x) => x.check === 'reports').rule;
  assert.equal(text, 'validator report per task, plus a Codex report for medium and high');
  assert.equal(practiceOf(r).rules.find((x) => x.check === 'ledger').rule, 'ledger rows per task: task with estimate, tdd, audit, close, plus codex for medium and high');
  assert.doesNotMatch(renderOf(r), /two audit reports/);
  assert.match(renderOf(r), /validator report per task, plus a Codex report for medium and high/);
});

test('the four task rules come in order with their text and the practiced and skipped counts of the checked closes', async (t) => {
  const P = practiceOf(await build(world(t)));
  assert.equal(P.closes, 10);
  assert.deepEqual(P.rules.map((x) => x.check), ['validator', 'reports', 'gate', 'ledger']);
  assert.deepEqual(P.rules.map((x) => x.rule), ['every done task names its validator command', 'validator report per task, plus a Codex report for medium and high', 'each audit report ends with a passing kaizen-gate on the delivered candidate', 'ledger rows per task: task with estimate, tdd, audit, close, plus codex for medium and high']);
  assert.deepEqual(P.rules.map((x) => [x.practiced, x.skipped]), [[7, 1], [7, 1], [7, 1], [6, 2]]);
  assert.deepEqual(P.rules.map((x) => sorted(x.tasks)), [['001 A2'], ['001 A3'], ['001 A4'], ['001 A5', '002 B2']]);
});

test('a window close that is not a done board row goes to notOnBoard and is neither practiced nor skipped', async (t) => {
  const P = practiceOf(await build(world(t)));
  assert.equal(P.notOnBoard.count, 2);
  assert.deepEqual(sorted(P.notOnBoard.tasks), ['001 A10', '001 A11']);
  assert.equal(P.practiceGaps, 5);
  assert.equal(P.closesNotOnBoard, 2);
});

test('item rules count the items passing and the items with a gap, by folder name', async (t) => {
  const P = practiceOf(await build(world(t)));
  assert.deepEqual(P.itemRules.map((x) => x.check), ['board', 'ledger', 'readme', 'audit-table', 'lessons']);
  const shape = (c) => { const x = itemRuleOf(P, c); return [x.passing, x.withGap, x.items]; };
  assert.deepEqual(shape('board'), [2, 0, []]);
  assert.deepEqual(shape('ledger'), [1, 1, [BETA]]);
  assert.deepEqual(shape('readme'), [1, 1, [ALPHA]]);
  assert.deepEqual(shape('audit-table'), [2, 0, []]);
  assert.deepEqual(shape('lessons'), [2, 0, []]);
});

test('an item whose check script fails has that gap', async (t) => {
  const P = practiceOf(await build(world(t, writeMain, { lessons: 1 })));
  const x = itemRuleOf(P, 'lessons');
  assert.deepEqual([x.passing, x.withGap, sorted(x.items)], [0, 2, [ALPHA, BETA]]);
  assert.ok(P.gapDetails.some((g) => g.check === 'lessons' && /^check-lessons\.mjs exit 1/.test(g.detail) && g.count === 2));
});

test('gap details group task and item gaps by check and verbatim detail with a count', async (t) => {
  const P = practiceOf(await build(world(t)));
  assert.equal(gapOf(P, 'validator', 'the Validator cell holds no backtick-quoted command')?.count, 1);
  assert.equal(gapOf(P, 'reports', 'missing audits/A3-validator.md')?.count, 1);
  assert.equal(gapOf(P, 'reports', 'missing audits/A3-codex.md')?.count, 1);
  assert.equal(gapOf(P, 'gate', 'audits/A4-validator.md gate says status FAIL, blocking yes, blockers F1')?.count, 1);
  assert.equal(gapOf(P, 'ledger', 'no codex row')?.count, 2);
  assert.equal(gapOf(P, 'readme', 'README Updated is 2026-12-09, the last close is 2026-12-10')?.count, 1);
  assert.ok(P.gapDetails.some((g) => g.check === 'ledger' && /^1 malformed ledger line\(s\)/.test(g.detail) && g.count === 1));
});

test('memory is not checked and the summary numbers are in the JSON', async (t) => {
  const P = practiceOf(await build(world(t)));
  assert.equal(P.memory, 'not checked (the close hook proves the save)');
  assert.deepEqual([P.practiceGaps, P.closesNotOnBoard, P.toolsNotLive, P.notYetPracticed, P.estimateMissing], [5, 2, 3, 3, 2]);
  assert.deepEqual(P.unknownItems, []);
});

test('an item whose compliance check throws is listed as unknown and the other items still count', async (t) => {
  const w = world(t, (root) => {
    writeItem(root, ALPHA, [taskSpec('A1')]);
    writeItem(root, DELTA, [taskSpec('D1')], { status: false });
  });
  const P = practiceOf(await build(w));
  assert.equal(P.unknownItems.length, 1);
  assert.equal(P.unknownItems[0].item, DELTA);
  assert.match(P.unknownItems[0].message, /STATUS\.md/);
  assert.equal(P.closes, 2);
  assert.deepEqual(P.rules.map((x) => [x.practiced, x.skipped]), [[1, 0], [1, 0], [1, 0], [1, 0]]);
});

test('the week run writes its report and exits 0 when an item has no STATUS.md', async (t) => {
  const w = world(t, (root) => {
    writeItem(root, ALPHA, [taskSpec('A1')]);
    writeItem(root, DELTA, [taskSpec('D1')], { status: false });
  });
  const out = outDir(t);
  const r = await runMain(t, w, out);
  assert.equal(r.code, 0, r.err);
  const { md, json } = reportOf(out);
  assert.equal(practiceOf(json).unknownItems[0].item, DELTA);
  assert.match(sectionOf(md), new RegExp(`${DELTA}: unknown \\(.*STATUS\\.md`));
});

test('tools: the counts, the non-OK lines verbatim and the not-live total come from liveness, called with the window', async (t) => {
  const w = world(t);
  const P = practiceOf(await build(w));
  assert.deepEqual(P.tools.counts, LIVE_MIXED.counts);
  assert.deepEqual(P.tools.lines, LIVE_MIXED.lines.slice(1));
  assert.equal(P.tools.error, null);
  assert.equal(P.toolsNotLive, 3);
  assert.deepEqual(w.calls, [{ home: path.dirname(w.claudeHome), kaizen: w.kaizen, items: w.root, since: FROM_MS, now: TO_MS }]);
});

test('tools: all OK gives the counts, no lines and zero not live', async (t) => {
  const P = practiceOf(await build(world(t, writeClean), { liveness: async () => LIVE_OK }));
  assert.deepEqual(P.tools.counts, LIVE_OK.counts);
  assert.deepEqual(P.tools.lines, []);
  assert.equal(P.toolsNotLive, 0);
});

test('tools: a liveness that throws gives null counts, the message and a null not-live total, and the report is still built', async (t) => {
  const r = await build(world(t), { liveness: async () => { throw new Error('scan failed'); } });
  const P = practiceOf(r);
  assert.equal(P.tools.counts, null);
  assert.equal(P.tools.error, 'scan failed');
  assert.equal(P.toolsNotLive, null);
  assert.equal(P.closes, 10);
  assert.match(sectionOf(renderOf(r)), /liveness: unknown \(scan failed\)/);
});

test('IDLE: the idle count and names show on their own bullet in the Tools alive section', async (t) => {
  const idle = { ...LIVE_OK, counts: { ...LIVE_OK.counts, idle: 2 }, idle: ['skill:a', 'skill:b'] };
  const r = await build(world(t, writeClean), { liveness: async () => idle });
  assert.deepEqual(practiceOf(r).tools.idle, ['skill:a', 'skill:b']);
  assert.ok(sectionOf(renderOf(r)).split('\n').includes('- idle: 2 (skill:a, skill:b)'));
});

test('IDLE: a liveness result without idle data renders idle 0 and no names', async (t) => {
  const r = await build(world(t, writeClean), { liveness: async () => LIVE_OK });
  assert.deepEqual(practiceOf(r).tools.idle, []);
  assert.ok(sectionOf(renderOf(r)).split('\n').includes('- idle: 0'));
});

test('audits: how many window closes have an audit, a codex, a verifier audit, a finding and a correction row', async (t) => {
  const P = practiceOf(await build(world(t)));
  assert.deepEqual(P.audits, { closes: 10, withAudit: 8, withCodex: 6, withVerifier: 2, withFinding: 3, withCorrection: 1, verdicts: { confirmed: 1, refuted: 1, unproven: 1, unverified: 1 } });
});

test('a finding replaced by a later row counts once with the later verdict, and a finding before the window not at all', async (t) => {
  const w = world(t, (root) => writeItem(root, ALPHA, [taskSpec('A1', { extra: [finding('A1', 'f1', 'UNVERIFIED', at('09:00')), finding('A1', 'f1', 'CONFIRMED', at('10:00')), finding('A1', 'f9', 'REFUTED', OLD)] })]));
  const P = practiceOf(await build(w));
  assert.deepEqual(P.audits.verdicts, { confirmed: 1, refuted: 0, unproven: 0, unverified: 0 });
  assert.equal(P.audits.withFinding, 1);
});

test('without finding rows every verdict is 0', async (t) => {
  const P = practiceOf(await build(world(t, writeClean)));
  assert.deepEqual(P.audits.verdicts, { confirmed: 0, refuted: 0, unproven: 0, unverified: 0 });
  assert.equal(P.audits.withFinding, 0);
});

test('estimates: window closes with a wall estimate, and the ones without (no estimate or no task row) counted as missing', async (t) => {
  const P = practiceOf(await build(world(t)));
  assert.deepEqual(P.estimates, { withEstimate: 8, closes: 10 });
  assert.equal(P.estimateMissing, 2);
});

test('a week without closes has zero counts and says 0 of 0 window closes have a wall estimate', async (t) => {
  const r = await build(world(t, (root) => writeItem(root, ALPHA, [taskSpec('A8', { closeAt: OLD })])));
  const P = practiceOf(r);
  assert.equal(P.closes, 0);
  assert.deepEqual(P.rules.map((x) => [x.practiced, x.skipped, x.tasks]), [[0, 0, []], [0, 0, []], [0, 0, []], [0, 0, []]]);
  assert.deepEqual(P.notOnBoard, { count: 0, tasks: [] });
  assert.deepEqual(P.itemRules.map((x) => [x.passing, x.withGap, x.items]), [[0, 0, []], [0, 0, []], [0, 0, []], [0, 0, []], [0, 0, []]]);
  assert.deepEqual(P.estimates, { withEstimate: 0, closes: 0 });
  assert.equal(P.estimateMissing, 0);
  assert.ok(sectionOf(renderOf(r)).includes('estimates: 0 of 0 window closes have a wall estimate'));
});

test('markers: each kind is counted per line and per file, the Practice line and other folders are skipped', async (t) => {
  const P = practiceOf(await build(world(t)));
  assert.equal(P.markers.error, null);
  const by = Object.fromEntries(P.markers.files.map((f) => [f.file, [f.notYetPracticed, f.inPart, f.guidance, f.logMode, f.knownDefect]]));
  assert.deepEqual(by, { 'CORE.md': [2, 1, 2, 0, 0], 'README.md': [0, 0, 0, 0, 1], 'catalog/hooks.md': [0, 0, 0, 1, 1], 'catalog/tools.md': [0, 0, 1, 0, 0], 'method/a.md': [1, 0, 0, 0, 0], 'method/b.md': [0, 1, 0, 0, 0] });
  // sorted: by code unit or by locale, either is sorted
  const names = P.markers.files.map((f) => f.file);
  assert.ok([sorted(names), [...names].sort((a, b) => a.localeCompare(b))].some((s) => s.join() === names.join()), names.join());
  assert.deepEqual(P.markers.total, { notYetPracticed: 3, inPart: 2, guidance: 3, logMode: 1, knownDefect: 2 });
  assert.equal(P.notYetPracticed, 3);
});

test('markers: a saved report without inPart shows n/a for it, and a measured 0 stays 0', async (t) => {
  const r = await build(world(t));
  const old = JSON.parse(JSON.stringify(r));
  for (const f of old.practice.markers.files) delete f.inPart;
  delete old.practice.markers.total.inPart;
  const s = sectionOf(renderOf(old));
  assert.doesNotMatch(s, /undefined/);
  assert.match(s, /^\| CORE\.md \| 2 \| n\/a \| 2 \| 0 \| 0 \|$/m);
  assert.match(s, /^\| Total \| 3 \| n\/a \| 3 \| 1 \| 2 \|$/m);
  assert.match(sectionOf(renderOf(r)), /^\| catalog\/tools\.md \| 0 \| 0 \| 1 \| 0 \| 0 \|$/m);
});

test('markers: a missing Kaizen root is an error with no files and null totals', async (t) => {
  const w = world(t, writeClean);
  const r = await build(w, { kaizenRoot: path.join(scratch(t), 'no-kaizen') });
  const P = practiceOf(r);
  assert.equal(P.markers.error, 'no Kaizen root');
  assert.deepEqual(P.markers.files, []);
  assert.ok(P.markers.total === null || Object.values(P.markers.total).every((v) => v === null));
  assert.equal(P.notYetPracticed, null);
  assert.match(sectionOf(renderOf(r)), /markers: unknown \(no Kaizen root\)/);
});

test('weekly run: without --out there is no previous report', async (t) => {
  const r = await build(world(t, writeClean));
  assert.deepEqual(practiceOf(r).weeklyRun, { previous: null, previousTo: null, missedWeeks: null });
  assert.equal(sectionOf(renderOf(r)).split('\n')[0], 'weekly run: no previous report');
});

test('weekly run: an out folder without a report has no previous report', async (t) => {
  const r = await build(world(t, writeClean), { out: outDir(t) });
  assert.deepEqual(practiceOf(r).weeklyRun, { previous: null, previousTo: null, missedWeeks: null });
  assert.equal(sectionOf(renderOf(r)).split('\n')[0], 'weekly run: no previous report');
});

test('weekly run: a previous report that ends where this week starts has missed 0 weeks', async (t) => {
  const out = outDir(t);
  const to = new Date(FROM_MS).toISOString();
  previousReport(out, to);
  const r = await build(world(t, writeClean), { out });
  const run = practiceOf(r).weeklyRun;
  assert.equal(run.previous, 'WEEKLY-REPORT-2026-12-07.json');
  assert.equal(Date.parse(run.previousTo), FROM_MS);
  assert.equal(run.missedWeeks, 0);
  assert.equal(sectionOf(renderOf(r)).split('\n')[0], `weekly run: previous report WEEKLY-REPORT-2026-12-07.json ends ${to}; missed weeks 0`);
});

test('weekly run: a previous report that ends 15 days before this week starts has missed 2 weeks', async (t) => {
  const out = outDir(t);
  const to = new Date(FROM_MS - 15 * DAY).toISOString();
  previousReport(out, to);
  const r = await build(world(t, writeClean), { out });
  assert.equal(practiceOf(r).weeklyRun.missedWeeks, 2);
  assert.equal(sectionOf(renderOf(r)).split('\n')[0], `weekly run: previous report WEEKLY-REPORT-2026-11-22.json ends ${to}; missed weeks 2`);
});

test('delta: the five practice measures compare with the previous report', async (t) => {
  const out = outDir(t);
  previousReport(out, new Date(FROM_MS).toISOString(), { practiceGaps: 10, closesNotOnBoard: 1, toolsNotLive: 5, notYetPracticed: 6, estimateMissing: 4 });
  const r = await build(world(t), { out });
  practiceOf(r);
  assert.deepEqual(r.delta.practiceGaps, { previous: 10, current: 5, abs: -5, pct: -50 });
  assert.deepEqual(r.delta.closesNotOnBoard, { previous: 1, current: 2, abs: 1, pct: 100 });
  assert.deepEqual(r.delta.toolsNotLive, { previous: 5, current: 3, abs: -2, pct: -40 });
  assert.deepEqual(r.delta.notYetPracticed, { previous: 6, current: 3, abs: -3, pct: -50 });
  assert.deepEqual(r.delta.estimateMissing, { previous: 4, current: 2, abs: -2, pct: -50 });
  const md = renderOf(r);
  assert.match(md, /^\| practice gaps \| 10 \| 5 \| -5 \| -50\.0% \|$/m);
  assert.match(md, /^\| closes not on board \| 1 \| 2 \| 1 \| 100\.0% \|$/m);
  assert.match(md, /^\| tools not live \| 5 \| 3 \| -2 \| -40\.0% \|$/m);
  assert.match(md, /^\| not yet practiced \| 6 \| 3 \| -3 \| -50\.0% \|$/m);
  assert.match(md, /^\| estimate missing \| 4 \| 2 \| -2 \| -50\.0% \|$/m);
});

test('delta: a previous report without practice gives a null previous and n/a', async (t) => {
  const out = outDir(t);
  previousReport(out, new Date(FROM_MS).toISOString());
  const r = await build(world(t), { out });
  practiceOf(r);
  assert.deepEqual(r.delta.practiceGaps, { previous: null, current: 5, abs: null, pct: null });
  assert.deepEqual(r.delta.estimateMissing, { previous: null, current: 2, abs: null, pct: null });
  assert.match(renderOf(r), /^\| practice gaps \| n\/a \| 5 \| n\/a \| n\/a \|$/m);
});

test('the Practice heading comes right after Normalized', async (t) => {
  const md = renderOf(await build(world(t)));
  const headings = md.split('\n').filter((l) => /^## /.test(l));
  const i = headings.indexOf('## Normalized');
  assert.notEqual(i, -1);
  assert.equal(headings[i + 1], '## Practice', headings.join(' / '));
});

test('the section states the estimates, memory and tools lines and the marker table from the JSON', async (t) => {
  const s = sectionOf(renderOf(await build(world(t))));
  assert.ok(s.includes('estimates: 8 of 10 window closes have a wall estimate (see ## Estimate vs actual)'), s);
  assert.ok(s.includes('memory: not checked (the close hook proves the save)'));
  assert.ok(s.includes('read at run time'));
  for (const line of LIVE_MIXED.lines.slice(1)) assert.ok(s.includes(line), line);
  assert.match(s, /^\| File \| Not yet practiced \| In part \| Guidance \| Log mode \| Known defect \|$/m);
  assert.match(s, /^\| CORE\.md \| 2 \| 1 \| 2 \| 0 \| 0 \|$/m);
  assert.match(s, /^\| Total \| 3 \| 2 \| 3 \| 1 \| 2 \|$/m);
  assert.ok(s.includes('closed in ledger, not done on board'));
  assert.ok(s.includes('001 A10') && s.includes('001 A11'));
  assert.ok(s.includes('no codex row'));
});

test('the rule table shows rule, check, practiced, skipped and the skipped tasks', async (t) => {
  const s = sectionOf(renderOf(await build(world(t))));
  assert.equal(sectionLine(s, '| every done task'), '| every done task names its validator command | validator | 7 | 1 | 001 A2 |');
  const ledger = /^\| ledger rows per task: task with estimate, tdd, audit, close, plus codex for medium and high \| ledger \| 6 \| 2 \| (.*) \|$/m.exec(s);
  assert.ok(ledger, 'no ledger rule row');
  assert.ok(ledger[1].includes('001 A5') && ledger[1].includes('002 B2'));
});

test('eleven skipped tasks print the first ten ids and +1 more', async (t) => {
  const w = world(t, (root) => writeItem(root, GAMMA, Array.from({ length: 11 }, (_, i) => taskSpec(`G${i + 1}`, { kinds: ['task', 'tdd', 'audit'] }))));
  const r = await build(w);
  const P = practiceOf(r);
  assert.equal(ruleOf(P, 'ledger').skipped, 11);
  assert.equal(ruleOf(P, 'ledger').tasks.length, 11);
  const row = sectionLine(sectionOf(renderOf(r)), '| ledger rows per task');
  assert.ok(row.includes('+1 more'), row);
  assert.equal(row.match(/003 G\d+/g).length, 10, row);
});

test('the section has no NaN, undefined, null or empty cell, and empty lists print none', async (t) => {
  const worlds = [
    [world(t), undefined],
    [world(t, writeClean), async () => LIVE_OK],
    [world(t, (root) => writeItem(root, ALPHA, [taskSpec('A8', { closeAt: OLD })])), async () => LIVE_OK],
  ];
  const sections = [];
  for (const [w, liveness] of worlds) sections.push(sectionOf(renderOf(await build(w, { liveness }))));
  for (const s of sections) {
    assert.doesNotMatch(s, /NaN|undefined|null/);
    assert.doesNotMatch(s, /\|[ \t]*\|/);
  }
  assert.match(sections[1], /\bnone\b/);
  assert.match(sections[2], /\bnone\b/);
});

test('a report made before the Practice section renders it as not computed instead of throwing', async (t) => {
  const { practice, ...old } = await build(world(t, writeClean));
  assert.ok(practice, 'the week JSON has no practice object');
  assert.equal(sectionOf(renderOf(old)), 'not computed (report made before the Practice section)');
});

test('an old saved report with a delta but without the practice keys renders them as n/a instead of throwing', async (t) => {
  const out = outDir(t);
  previousReport(out, new Date(FROM_MS).toISOString());
  const r = await build(world(t, writeClean), { out });
  assert.ok(r.practice && r.delta.practiceGaps, 'the week JSON has no practice object or delta keys');
  const old = { ...r, delta: { ...r.delta } };
  delete old.practice;
  for (const k of ['practiceGaps', 'closesNotOnBoard', 'toolsNotLive', 'notYetPracticed', 'estimateMissing']) delete old.delta[k];
  const md = renderOf(old);
  assert.equal(sectionOf(md), 'not computed (report made before the Practice section)');
  for (const label of ['practice gaps', 'closes not on board', 'tools not live', 'not yet practiced', 'estimate missing']) assert.ok(md.includes(`| ${label} | n/a | n/a | n/a | n/a |`), label);
});

test('unknown parts print unknown with their message', async (t) => {
  const w = world(t, (root) => {
    writeItem(root, ALPHA, [taskSpec('A1')]);
    writeItem(root, DELTA, [taskSpec('D1')], { status: false });
  });
  const s = sectionOf(renderOf(await build(w, { liveness: async () => { throw new Error('scan failed'); }, kaizenRoot: path.join(scratch(t), 'no-kaizen') })));
  assert.match(s, new RegExp(`${DELTA}: unknown \\(.*STATUS\\.md`));
  assert.ok(s.includes('liveness: unknown (scan failed)'));
  assert.ok(s.includes('markers: unknown (no Kaizen root)'));
  assert.doesNotMatch(s, /NaN|undefined|null/);
});

test('rendering the saved json again gives the saved markdown', async (t) => {
  const w = world(t);
  const out = outDir(t);
  const r = await runMain(t, w, out);
  assert.equal(r.code, 0, r.err);
  const { md, json } = reportOf(out);
  practiceOf(json);
  sectionOf(md);
  assert.equal(renderWeek(json), md);
});
