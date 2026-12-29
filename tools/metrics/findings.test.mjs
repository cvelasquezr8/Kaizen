import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { record, recordMany, readLedger } from './ledger.mjs';
import { run } from './findings.mjs';

const metrics = fileURLToPath(new URL('./metrics.mjs', import.meta.url));

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-findings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const cli = (...args) => spawnSync(process.execPath, [metrics, 'findings', ...args], { encoding: 'utf8' });
const ledgerFile = (item) => path.join(item, 'metrics', 'ledger.jsonl');
const bytes = (item) => fs.readFileSync(ledgerFile(item), 'utf8');
const rowsOf = (item) => bytes(item).split('\n').filter(Boolean).map((l) => JSON.parse(l));
const json = (r) => { assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };

// [id, sources, verdict, outcome]
const CASE_A = [
  ['U1', 'validator:V-F1,codex:C-F1,orchestrator:O1', 'CONFIRMED', 'RESOLVED'],
  ['U2', 'validator:V-F2,codex:C-F2,orchestrator:O2', 'CONFIRMED', 'RESOLVED'],
  ['U3', 'validator:V-F3,codex:C-F8', 'CONFIRMED', 'RESOLVED'],
  ['U4', 'validator:V-F4', 'CONFIRMED', 'RESOLVED'],
  ['U5', 'validator:V-F5', 'CONFIRMED', 'RESOLVED'],
  ['U6', 'validator:V-F6', 'CONFIRMED', 'RESOLVED'],
  ['U7', 'validator:V-F7,codex:C-F4', 'CONFIRMED', 'RESOLVED'],
  ['U8', 'validator:V-F8,codex:C-F6', 'CONFIRMED', 'RESOLVED'],
  ['U9', 'codex:C-F3', 'CONFIRMED', 'RESOLVED'],
  ['U10', 'codex:C-F5', 'CONFIRMED', 'RESOLVED'],
  ['U11', 'codex:C-F7', 'REFUTED'],
  ['U12', 'codex:C-F9', 'CONFIRMED', 'RESOLVED'],
  ['U13', 'codex:C-F10', 'CONFIRMED', 'RESOLVED'],
  ['U14', 'codex:C-F11', 'UNVERIFIED', 'PARKED'],
];
const CASE_B = [
  ['U1', 'validator:V-F1,validator:V-F8', 'CONFIRMED'],
  ['U2', 'validator:V-F2,codex:C-F1', 'CONFIRMED'],
  ['U3', 'codex:C-F2', 'REFUTED'],
  ['U4', 'validator:V-F7,codex:C-F3', 'CONFIRMED'],
  ['U5', 'validator:V-F4', 'CONFIRMED'],
  ['U6', 'validator:V-F5', 'CONFIRMED'],
  ['U7', 'validator:V-F6', 'CONFIRMED'],
  ['U8', 'validator:V-F9', 'CONFIRMED'],
  ['U9', 'validator:V-F3', 'CONFIRMED'],
];
function add(item, task, round, list) {
  for (const [id, sources, verdict, outcome] of list) record(item, 'finding', { task, round, id, sources, verdict, ...(outcome ? { outcome } : {}) });
}
const one = (t, task, list, round = 1) => { const item = scratch(t); add(item, task, round, list); return item; };

const TABLE_HEAD = '| Auditor | Reported | Unique | Confirmed | Refuted | Unproven | Unverified | False rate |\n| --- | --- | --- | --- | --- | --- | --- | --- |';

test('findings text for the first real case: counts, outcomes, per-auditor table, no problems', (t) => {
  const r = cli(one(t, 'T1', CASE_A));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, [
    'T1 r1: 21 reported, 14 unique, 12 confirmed, 1 refuted, 0 unproven, 1 unverified',
    'outcomes: RESOLVED 12, PARKED 1, none 1',
    '',
    TABLE_HEAD,
    '| codex | 11 | 11 | 9 | 1 | 0 | 1 | 10.0% |',
    '| orchestrator | 2 | 2 | 2 | 0 | 0 | 0 | 0.0% |',
    '| validator | 8 | 8 | 8 | 0 | 0 | 0 | 0.0% |',
    '',
    'repeats: 0',
    'warnings: 0',
    'problems: 0',
    '',
  ].join('\n'));
});

test('findings json for the first real case has the documented shape and a numeric falseRate', (t) => {
  const j = json(cli(one(t, 'T1', CASE_A), '--json'));
  assert.deepEqual(Object.keys(j), ['groups', 'auditors', 'repeats', 'warnings', 'problems']);
  assert.deepEqual(j.groups, [{ task: 'T1', round: 1, reported: 21, unique: 14, confirmed: 12, refuted: 1, unproven: 0, unverified: 1, outcomes: { RESOLVED: 12, PARKED: 1, none: 1 } }]);
  assert.deepEqual(j.auditors, [
    { auditor: 'codex', reported: 11, unique: 11, confirmed: 9, refuted: 1, unproven: 0, unverified: 1, falseRate: 0.1 },
    { auditor: 'orchestrator', reported: 2, unique: 2, confirmed: 2, refuted: 0, unproven: 0, unverified: 0, falseRate: 0 },
    { auditor: 'validator', reported: 8, unique: 8, confirmed: 8, refuted: 0, unproven: 0, unverified: 0, falseRate: 0 },
  ]);
  assert.deepEqual([j.repeats, j.warnings, j.problems], [[], [], []]);
});

test('findings for the second real case: two raw entries of one finding count once as confirmed', (t) => {
  const r = cli(one(t, 'T2', CASE_B));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^T2 r1: 12 reported, 9 unique, 8 confirmed, 1 refuted, 0 unproven, 0 unverified\noutcomes: none 9\n/);
  assert.ok(r.stdout.includes('| codex | 3 | 3 | 2 | 1 | 0 | 0 | 33.3% |'));
  assert.ok(r.stdout.includes('| validator | 9 | 8 | 8 | 0 | 0 | 0 | 0.0% |'));
});

test('findings: a later row for the same task, round and id replaces the earlier one; both stay in the file', (t) => {
  const item = one(t, 'T1', [['U1', 'validator:V-F1', 'CONFIRMED'], ['U2', 'codex:C-F1', 'UNPROVEN']]);
  record(item, 'finding', { task: 'T1', round: 1, id: 'U2', sources: 'codex:C-F1', verdict: 'REFUTED', outcome: 'IRRELEVANT' });
  const j = json(cli(item, '--json'));
  assert.deepEqual([j.groups[0].reported, j.groups[0].unique, j.groups[0].confirmed, j.groups[0].refuted, j.groups[0].unproven], [2, 2, 1, 1, 0]);
  assert.deepEqual(j.groups[0].outcomes, { IRRELEVANT: 1, none: 1 });
  assert.equal(rowsOf(item).length, 3);
});

test('findings: an entry listed in two findings is a problem, exit 2', (t) => {
  const r = cli(one(t, 'T1', [['U1', 'validator:V-F1', 'CONFIRMED'], ['U2', 'validator:V-F1,codex:C-F1', 'CONFIRMED']]));
  assert.equal(r.status, 2);
  assert.match(r.stdout, /^problems: 1\n- T1 r1: validator:V-F1 listed 2 times \(U1, U2\)$/m);
});

test('findings: an entry listed twice in one finding is a problem, exit 2', (t) => {
  const j = JSON.parse(cli(one(t, 'T1', [['U1', 'validator:V-F1,validator:V-F1', 'CONFIRMED']]), '--json').stdout);
  assert.deepEqual(j.problems, ['T1 r1: validator:V-F1 listed 2 times (U1, U1)']);
  assert.equal(cli(one(t, 'T1', [['U1', 'validator:V-F1,validator:V-F1', 'CONFIRMED']])).status, 2);
});

test('findings: the same entry in different rounds or tasks is not a problem', (t) => {
  const item = one(t, 'T1', [['U1', 'validator:V-F1', 'CONFIRMED']]);
  add(item, 'T1', 2, [['U1', 'validator:V-F1', 'REFUTED']]);
  add(item, 'T2', 1, [['U1', 'validator:V-F1', 'CONFIRMED']]);
  assert.equal(cli(item).status, 0);
});

test('findings: two findings with the same where (case, slash and padding ignored) give a warning, exit stays 0', (t) => {
  const item = scratch(t);
  record(item, 'finding', { task: 'T1', round: 1, id: 'U1', sources: 'validator:V-F1', verdict: 'CONFIRMED', where: 'Src\\A.mjs:10' });
  record(item, 'finding', { task: 'T1', round: 1, id: 'U2', sources: 'codex:C-F1', verdict: 'CONFIRMED', where: ' src/a.mjs:10 ' });
  record(item, 'finding', { task: 'T1', round: 1, id: 'U3', sources: 'codex:C-F2', verdict: 'CONFIRMED', where: 'src/a.mjs:11' });
  const r = cli(item);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^warnings: 1\n- T1 r1: U1 and U2 share where "src\/a\.mjs:10"$/m);
});

test('findings: a missing where never warns, and the same where in another round does not warn', (t) => {
  const item = one(t, 'T1', [['U1', 'validator:V-F1', 'CONFIRMED'], ['U2', 'codex:C-F1', 'CONFIRMED']]);
  record(item, 'finding', { task: 'T1', round: 2, id: 'U3', sources: 'codex:C-F2', verdict: 'CONFIRMED', where: 'a.mjs:1' });
  record(item, 'finding', { task: 'T1', round: 1, id: 'U4', sources: 'codex:C-F3', verdict: 'CONFIRMED', where: 'a.mjs:1' });
  assert.deepEqual(json(cli(item, '--json')).warnings, []);
});

test('findings: a confirmed id in two rounds is a repeat', (t) => {
  const item = one(t, 'T1', [['U1', 'validator:V-F1', 'CONFIRMED'], ['U2', 'validator:V-F2', 'CONFIRMED']]);
  add(item, 'T1', 2, [['U1', 'validator:V-F1', 'CONFIRMED'], ['U2', 'validator:V-F2', 'REFUTED']]);
  add(item, 'T1', 3, [['U1', 'validator:V-F1', 'CONFIRMED']]);
  const r = cli(item);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^repeats: 1\n- T1 U1 rounds 1,2,3$/m);
  assert.deepEqual(json(cli(item, '--json')).repeats, [{ task: 'T1', id: 'U1', rounds: [1, 2, 3] }]);
});

test('findings: an auditor with only unverified findings has falseRate null and n/a', (t) => {
  const item = one(t, 'T1', [['U1', 'codex:C-F1', 'UNVERIFIED'], ['U2', 'validator:V-F1', 'UNPROVEN']]);
  const j = json(cli(item, '--json'));
  assert.equal(j.auditors.find((a) => a.auditor === 'codex').falseRate, null);
  assert.equal(j.auditors.find((a) => a.auditor === 'validator').falseRate, 0);
  assert.ok(cli(item).stdout.includes('| codex | 1 | 1 | 0 | 0 | 0 | 1 | n/a |'));
});

test('findings: outcomes line has a fixed order and leaves out zero counts', (t) => {
  const item = one(t, 'T1', [
    ['U1', 'validator:V-F1', 'CONFIRMED', 'OPEN'], ['U2', 'validator:V-F2', 'CONFIRMED', 'RESOLVED'], ['U3', 'validator:V-F3', 'REFUTED', 'IRRELEVANT'],
    ['U4', 'validator:V-F4', 'REFUTED', 'INTENTIONAL'], ['U5', 'validator:V-F5', 'UNVERIFIED'], ['U6', 'validator:V-F6', 'CONFIRMED', 'RESOLVED'],
  ]);
  assert.match(cli(item).stdout, /^outcomes: RESOLVED 2, OPEN 1, INTENTIONAL 1, IRRELEVANT 1, none 1$/m);
});

test('findings: groups follow natural task and round order and --task and --round filter everything', (t) => {
  const item = one(t, 'T10', [['U1', 'validator:V-F1', 'CONFIRMED']]);
  add(item, 'T2', 2, [['U1', 'codex:C-F1', 'REFUTED']]);
  add(item, 'T2', 1, [['U1', 'validator:V-F1', 'CONFIRMED']]);
  assert.deepEqual(json(cli(item, '--json')).groups.map((g) => `${g.task}/${g.round}`), ['T2/1', 'T2/2', 'T10/1']);
  const byTask = json(cli(item, '--task', 'T2', '--json'));
  assert.deepEqual(byTask.groups.map((g) => `${g.task}/${g.round}`), ['T2/1', 'T2/2']);
  assert.deepEqual(byTask.auditors.map((a) => [a.auditor, a.reported]), [['codex', 1], ['validator', 1]]);
  const both = json(cli(item, '--task', 'T2', '--round', '2', '--json'));
  assert.deepEqual(both.groups.map((g) => `${g.task}/${g.round}`), ['T2/2']);
  assert.deepEqual(both.auditors.map((a) => a.auditor), ['codex']);
});

test('findings: no ledger, or no finding rows for the filter, prints no finding rows and exits 0 (json: empty arrays)', (t) => {
  const empty = scratch(t);
  const r = cli(empty);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'no finding rows\n');
  assert.deepEqual(json(cli(empty, '--json')), { groups: [], auditors: [], repeats: [], warnings: [], problems: [] });
  const item = one(t, 'T1', [['U1', 'validator:V-F1', 'CONFIRMED']]);
  assert.equal(cli(item, '--task', 'T9').stdout, 'no finding rows\n');
  assert.equal(cli(item, '--round', '2').status, 0);
  record(item, 'session', { id: 's1' });
  assert.equal(cli(item, '--task', 'T9').stdout, 'no finding rows\n');
});

test('findings: a ledger with no finding rows and a bad line lists the line under problems, exit 2 (json too)', (t) => {
  const item = scratch(t);
  record(item, 'session', { id: 's1' });
  fs.appendFileSync(ledgerFile(item), 'not json\n');
  const r = cli(item);
  assert.equal(r.status, 2);
  assert.match(r.stdout, /^no finding rows\nproblems: 1\n- ledger line 2: /);
  const j = cli(item, '--json');
  assert.equal(j.status, 2);
  assert.equal(JSON.parse(j.stdout).problems.length, 1);
  assert.deepEqual(JSON.parse(j.stdout).groups, []);
});

test('findings: no finding rows and no error lines stays no finding rows, exit 0', (t) => {
  const item = scratch(t);
  record(item, 'session', { id: 's1' });
  const r = cli(item);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, 'no finding rows\n');
});

test('findings: --round takes digits >= 1 like record does, so 01 is round 1', (t) => {
  const item = one(t, 'T1', [['U1', 'validator:V-F1', 'CONFIRMED']]);
  assert.deepEqual(json(cli(item, '--round', '01', '--json')).groups.map((g) => g.round), [1]);
  assert.equal(cli(item, '--round', '0').status, 1);
  assert.equal(cli(item, '--round', '00').status, 1);
  assert.equal(cli(item, '--round', 'x').status, 1);
});

test('findings: every ledger error line is a problem, exit 2', (t) => {
  const item = one(t, 'T1', [['U1', 'validator:V-F1', 'CONFIRMED']]);
  fs.appendFileSync(ledgerFile(item), 'not json\n');
  const r = cli(item);
  assert.equal(r.status, 2);
  assert.match(r.stdout, /^problems: 1\n- ledger line 2: /m);
});

test('findings: usage errors exit 1 and an unreadable ledger (a folder) exits 1', (t) => {
  const item = one(t, 'T1', [['U1', 'validator:V-F1', 'CONFIRMED']]);
  for (const args of [[], [item, '--round'], [item, '--round', 'x'], [item, '--round', '0'], [item, '--task'], [item, '--bogus'], [item, 'extra'], [item, '--record']]) {
    const r = cli(...args);
    assert.equal(r.status, 1, args.join(' '));
    assert.match(r.stderr, /usage: node metrics\.mjs session/);
  }
  const broken = scratch(t);
  fs.mkdirSync(ledgerFile(broken), { recursive: true });
  const r = cli(broken);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /ledger/);
  assert.equal(cli(broken, '--task', 'T1', '--round', '1', '--record').status, 2);
});

const rowsAfter = (item, n) => rowsOf(item).slice(n);
const pick = ({ kind, time, ...r }) => r;

test('findings --record writes the audit rows of the first real case and no orchestrator row', (t) => {
  const item = one(t, 'T1', CASE_A);
  const before = rowsOf(item).length;
  const r = cli(item, '--task', 'T1', '--round', '1', '--record');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'recorded 3 audit rows\n');
  const added = rowsAfter(item, before);
  assert.equal(added.length, 3);
  assert.deepEqual(added.map((x) => x.kind), ['audit', 'audit', 'audit']);
  assert.deepEqual(added.map(pick), [
    { task: 'T1', round: 1, auditor: 'validator', reported: 8, unique: 8, confirmed: 8, refuted: 0, unproven: 0, found_confirmed: 8 },
    { task: 'T1', round: 1, auditor: 'codex', reported: 11, unique: 11, confirmed: 9, refuted: 1, unproven: 0, found_confirmed: 9 },
    { task: 'T1', round: 1, auditor: 'verifier', reported: 21, unique: 14, confirmed: 12, refuted: 1, unproven: 0 },
  ]);
  assert.equal(readLedger(item).errors.length, 0);
  assert.equal(fs.existsSync(path.join(item, 'metrics', 'ledger.lock')), false);
});

test('findings --record writes the audit rows of the second real case', (t) => {
  const item = one(t, 'T2', CASE_B);
  assert.equal(cli(item, '--task', 'T2', '--round', '1', '--record').status, 0);
  assert.deepEqual(rowsOf(item).filter((x) => x.kind === 'audit').map(pick), [
    { task: 'T2', round: 1, auditor: 'validator', reported: 9, unique: 8, confirmed: 8, refuted: 0, unproven: 0, found_confirmed: 8 },
    { task: 'T2', round: 1, auditor: 'codex', reported: 3, unique: 3, confirmed: 2, refuted: 1, unproven: 0, found_confirmed: 2 },
    { task: 'T2', round: 1, auditor: 'verifier', reported: 12, unique: 9, confirmed: 8, refuted: 1, unproven: 0 },
  ]);
});

test('findings --record only writes rows of the asked task and round and skips auditors with no entries', (t) => {
  const item = one(t, 'T1', [['U1', 'validator:V-F1', 'CONFIRMED']]);
  add(item, 'T1', 2, [['U1', 'codex:C-F1', 'CONFIRMED']]);
  add(item, 'T2', 1, [['U1', 'codex:C-F1', 'CONFIRMED']]);
  assert.equal(cli(item, '--task', 'T1', '--round', '1', '--record').stdout, 'recorded 2 audit rows\n');
  assert.deepEqual(rowsOf(item).filter((x) => x.kind === 'audit').map((x) => x.auditor), ['validator', 'verifier']);
});

test('findings --record refuses when the ledger has an error line, leaving the ledger byte-identical', (t) => {
  const item = one(t, 'T1', CASE_A);
  fs.appendFileSync(ledgerFile(item), 'not json\n');
  const before = bytes(item);
  const r = cli(item, '--task', 'T1', '--round', '1', '--record');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /findings:/);
  assert.equal(bytes(item), before);
});

test('findings --record refuses when the task and round has problems, leaving the ledger byte-identical', (t) => {
  const item = one(t, 'T1', [['U1', 'validator:V-F1', 'CONFIRMED'], ['U2', 'validator:V-F1', 'CONFIRMED']]);
  const before = bytes(item);
  const r = cli(item, '--task', 'T1', '--round', '1', '--record');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /problems/);
  assert.equal(bytes(item), before);
});

test('findings --record refuses with no finding rows, and does not create a ledger or folder', (t) => {
  const item = scratch(t);
  const r = cli(item, '--task', 'T1', '--round', '1', '--record');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /no finding rows/);
  assert.equal(fs.existsSync(path.join(item, 'metrics')), false);
  const other = one(t, 'T1', [['U1', 'validator:V-F1', 'CONFIRMED']]);
  const before = bytes(other);
  assert.equal(cli(other, '--task', 'T1', '--round', '2', '--record').status, 2);
  assert.equal(bytes(other), before);
});

const DERIVED_A = [
  { task: 'T1', round: 1, auditor: 'validator', reported: 8, unique: 8, confirmed: 8, refuted: 0, unproven: 0, found_confirmed: 8 },
  { task: 'T1', round: 1, auditor: 'codex', reported: 11, unique: 11, confirmed: 9, refuted: 1, unproven: 0, found_confirmed: 9 },
  { task: 'T1', round: 1, auditor: 'verifier', reported: 21, unique: 14, confirmed: 12, refuted: 1, unproven: 0 },
];

test('findings --record a second time writes nothing and says already recorded, exit 0', (t) => {
  const item = one(t, 'T1', CASE_A);
  assert.equal(cli(item, '--task', 'T1', '--round', '1', '--record').status, 0);
  const after = bytes(item);
  const r = cli(item, '--task', 'T1', '--round', '1', '--record');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'recorded 0 audit rows (already recorded)\n');
  assert.equal(bytes(item), after);
});

test('findings --record after a prefix of the derived rows was written adds the rest exactly once', (t) => {
  for (const k of [1, 2]) {
    const item = one(t, 'T1', CASE_A);
    for (const row of DERIVED_A.slice(0, k)) record(item, 'audit', row);
    const r = cli(item, '--task', 'T1', '--round', '1', '--record');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, `recorded ${3 - k} audit rows (resumed after ${k})\n`);
    assert.deepEqual(rowsOf(item).filter((x) => x.kind === 'audit').map(pick), DERIVED_A);
  }
});

test('findings --record refuses existing audit rows that differ from the derived ones and lists them, ledger byte-identical', (t) => {
  const hand = one(t, 'T1', CASE_A);
  record(hand, 'audit', { task: 'T1', round: 1, auditor: 'validator', reported: 7, unique: 7, confirmed: 7, refuted: 0, unproven: 0 });
  const before = bytes(hand);
  const r = cli(hand, '--task', 'T1', '--round', '1', '--record');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /audit rows differ/);
  assert.match(r.stderr, /validator/);
  assert.equal(bytes(hand), before);
  const swapped = one(t, 'T1', CASE_A);
  record(swapped, 'audit', DERIVED_A[1]);
  const b2 = bytes(swapped);
  assert.equal(cli(swapped, '--task', 'T1', '--round', '1', '--record').status, 2);
  assert.equal(bytes(swapped), b2);
  const extra = one(t, 'T1', CASE_A);
  for (const row of DERIVED_A) record(extra, 'audit', row);
  record(extra, 'audit', { ...DERIVED_A[0], reported: 1 });
  const b3 = bytes(extra);
  assert.equal(cli(extra, '--task', 'T1', '--round', '1', '--record').status, 2);
  assert.equal(bytes(extra), b3);
});

test('findings --record from two processes at once leaves exactly one derived set; each exits 0 or 2 busy', async (t) => {
  for (let trial = 0; trial < 3; trial++) {
    const item = one(t, 'T1', CASE_A);
    const codes = await Promise.all([1, 2].map(() => new Promise((resolve) => {
      const p = spawn(process.execPath, [metrics, 'findings', item, '--task', 'T1', '--round', '1', '--record'], { stdio: ['ignore', 'pipe', 'pipe'] });
      let err = '';
      p.stderr.on('data', (d) => { err += d; });
      p.on('close', (status) => resolve({ status, err }));
    })));
    for (const c of codes) assert.ok(c.status === 0 || (c.status === 2 && /ledger is busy/.test(c.err)), JSON.stringify(c));
    assert.ok(codes.some((c) => c.status === 0));
    assert.deepEqual(rowsOf(item).filter((x) => x.kind === 'audit').map(pick), DERIVED_A, 'trial ' + trial);
  }
});

test('findings --record refused while another holder has the ledger lock, ledger and lock untouched', (t) => {
  const item = one(t, 'T1', CASE_A);
  const lock = path.join(item, 'metrics', 'ledger.lock');
  fs.writeFileSync(lock, '');
  const before = bytes(item);
  const r = cli(item, '--task', 'T1', '--round', '1', '--record');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /ledger is busy, try again/);
  assert.equal(bytes(item), before);
  assert.equal(fs.existsSync(lock), true);
});

test('findings after --record: the findings are sealed, an outcome change is still accepted', (t) => {
  const item = one(t, 'T1', CASE_A);
  assert.equal(cli(item, '--task', 'T1', '--round', '1', '--record').status, 0);
  assert.throws(() => record(item, 'finding', { task: 'T1', round: 1, id: 'U15', sources: 'codex:C-F12', verdict: 'CONFIRMED' }), (e) => e.code === 'REFUSED');
  record(item, 'finding', { task: 'T1', round: 1, id: 'U14', sources: 'codex:C-F11', verdict: 'UNVERIFIED', outcome: 'IRRELEVANT' });
  assert.equal(cli(item).status, 0);
});

function failLedgerReads(t, item, opts) {
  const file = ledgerFile(item);
  const orig = fs.readFileSync;
  let seen = 0;
  t.mock.method(fs, 'readFileSync', (p, ...a) => {
    if (String(p) === file && seen++ >= (opts?.after ?? 0)) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    return orig(p, ...a);
  });
  const out = [];
  t.mock.method(console, 'log', (m) => out.push(m));
  t.mock.method(console, 'error', (m) => out.push(m));
  return out;
}

test('findings: a ledger that fails to read is exit 1 and never prints no finding rows; a good run reads the ledger once', (t) => {
  const item = one(t, 'T1', CASE_A);
  const out = failLedgerReads(t, item);
  assert.equal(run(item, {}), 1);
  assert.ok(out.every((m) => !/no finding rows/.test(m)), out.join('|'));
  t.mock.restoreAll();
  const orig = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, 'readFileSync', (p, ...rest) => { if (String(p) === ledgerFile(item)) reads++; return orig(p, ...rest); });
  t.mock.method(console, 'log', () => {});
  assert.equal(run(item, {}), 0);
  assert.equal(reads, 1);
});

test('findings --record: an unreadable ledger is refused, exit 2, nothing written', (t) => {
  const item = one(t, 'T1', CASE_A);
  const before = bytes(item);
  const out = failLedgerReads(t, item);
  assert.equal(run(item, { task: 'T1', round: 1, record: true }), 2);
  assert.match(out.join('|'), /unreadable/);
  t.mock.restoreAll();
  assert.equal(bytes(item), before);
  assert.equal(fs.existsSync(path.join(item, 'metrics', 'ledger.lock')), false);
});

test('findings --record row order is validator, codex, recheck, verifier; verifier and other names count only in the totals', (t) => {
  const item = one(t, 'T1', [
    ['A', 'recheck:1,codex:1,verifier:v1,validator:1,orchestrator:o', 'CONFIRMED'],
    ['B', 'codex:2,validator:2', 'REFUTED'],
    ['C', 'codex:3', 'UNPROVEN'],
  ]);
  assert.equal(cli(item, '--task', 'T1', '--round', '1', '--record').stdout, 'recorded 4 audit rows\n');
  assert.deepEqual(rowsOf(item).filter((x) => x.kind === 'audit').map(pick), [
    { task: 'T1', round: 1, auditor: 'validator', reported: 2, unique: 2, confirmed: 1, refuted: 1, unproven: 0, found_confirmed: 1 },
    { task: 'T1', round: 1, auditor: 'codex', reported: 3, unique: 3, confirmed: 1, refuted: 1, unproven: 1, found_confirmed: 1 },
    { task: 'T1', round: 1, auditor: 'recheck', reported: 1, unique: 1, confirmed: 1, refuted: 0, unproven: 0, found_confirmed: 1 },
    { task: 'T1', round: 1, auditor: 'verifier', reported: 8, unique: 3, confirmed: 1, refuted: 1, unproven: 1 },
  ]);
});

test('findings seal: the same entries in another order are a changed finding and are refused, ledger unchanged', (t) => {
  const item = one(t, 'T1', [['U1', 'validator:V-F1,codex:C-F1', 'CONFIRMED']]);
  assert.equal(cli(item, '--task', 'T1', '--round', '1', '--record').status, 0);
  const before = bytes(item);
  assert.throws(() => record(item, 'finding', { task: 'T1', round: 1, id: 'U1', sources: 'codex:C-F1,validator:V-F1', verdict: 'CONFIRMED' }), (e) => e.code === 'REFUSED');
  assert.equal(bytes(item), before);
});

test('findings: a later row without where removes the earlier where from the warnings', (t) => {
  const item = scratch(t);
  record(item, 'finding', { task: 'T1', round: 1, id: 'U1', sources: 'validator:V-F1', verdict: 'CONFIRMED', where: 'a.mjs:1' });
  record(item, 'finding', { task: 'T1', round: 1, id: 'U2', sources: 'codex:C-F1', verdict: 'CONFIRMED', where: 'a.mjs:1' });
  assert.equal(json(cli(item, '--json')).warnings.length, 1);
  record(item, 'finding', { task: 'T1', round: 1, id: 'U2', sources: 'codex:C-F1', verdict: 'CONFIRMED' });
  assert.deepEqual(json(cli(item, '--json')).warnings, []);
});

test('derivedRows is exported: one audit row per configured auditor with entries, then the verifier', async () => {
  const { derivedRows, findingStats } = await import('./findings.mjs');
  const rows = [
    { kind: 'finding', task: 'T1', round: 2, id: 'U1', sources: 'recheck:F1,panel:F1', verdict: 'CONFIRMED' },
    { kind: 'finding', task: 'T1', round: 2, id: 'U2', sources: 'validator:F2', verdict: 'REFUTED' },
  ];
  assert.deepEqual(derivedRows(findingStats(rows, [], { task: 'T1', round: 2 })), [
    { task: 'T1', round: 2, auditor: 'validator', reported: 1, unique: 1, confirmed: 0, refuted: 1, unproven: 0, found_confirmed: 0 },
    { task: 'T1', round: 2, auditor: 'recheck', reported: 1, unique: 1, confirmed: 1, refuted: 0, unproven: 0, found_confirmed: 1 },
    { task: 'T1', round: 2, auditor: 'verifier', reported: 3, unique: 2, confirmed: 1, refuted: 1, unproven: 0 },
  ]);
});

test('findings --record counts the audit rows the close hook marked as the rows it would write', (t) => {
  const item = scratch(t);
  recordMany(item, 'finding', () => [{ task: 'T1', round: 1, id: 'U1', sources: 'validator:V-F1', verdict: 'CONFIRMED' }], { by: 'close' });
  const counts = { task: 'T1', round: 1, reported: 1, unique: 1, confirmed: 1, refuted: 0, unproven: 0 };
  recordMany(item, 'audit', () => [{ ...counts, auditor: 'validator', found_confirmed: 1 }], { by: 'close' });
  // A cut-off write of the hook is completed, and nothing is written twice.
  assert.equal(cli(item, '--task', 'T1', '--round', '1', '--record').stdout, 'recorded 1 audit rows (resumed after 1)\n');
  const before = bytes(item);
  assert.equal(cli(item, '--task', 'T1', '--round', '1', '--record').stdout, 'recorded 0 audit rows (already recorded)\n');
  assert.equal(bytes(item), before);
  assert.deepEqual(rowsOf(item).map((r) => [r.kind, r.by]), [['finding', 'close'], ['audit', 'close'], ['audit', undefined]]);
});

test('critic and panel rows are recorded by hand: none is derived from findings or compared with them', async () => {
  const { derivedRows, findingStats } = await import('./findings.mjs');
  const { missingRows } = await import('../compliance/compliance.mjs');
  const finding = [{ task: 'T1', round: 1, id: 'U1', sources: 'critic:F1,panel:F1', verdict: 'CONFIRMED' }];
  const audit = derivedRows(findingStats(finding.map((f) => ({ kind: 'finding', ...f })), [], { task: 'T1', round: 1 }));
  assert.deepEqual(audit.map((r) => [r.auditor, r.reported, r.confirmed]), [['verifier', 2, 1]]);
  const recorded = finding.map((f) => ({ kind: 'finding', ...f }));
  const byHand = ['critic', 'panel'].map((auditor) => ({ kind: 'audit', ...audit[0], auditor, reported: 9 }));
  const got = missingRows([{ round: 1, finding, audit }], 'T1', [...recorded, ...byHand]);
  assert.deepEqual([got.differing, got.audit.map((r) => r.auditor)], [[], ['verifier']]);
});

// Every row shares its task, round, source entry and place, so that each list the count keeps per key holds all of them.
test('findingStats counts 20,000 rows of one task and round', async () => {
  const { findingStats } = await import('./findings.mjs');
  const rows = Array.from({ length: 20000 }, (_, i) => ({ kind: 'finding', task: 'T1', round: 1, id: `U${i + 1}`, sources: 'validator:F1', verdict: i % 2 ? 'REFUTED' : 'CONFIRMED', where: 'a.mjs:1' }));
  const ids = rows.map((r) => r.id).join(', ');
  const got = findingStats(rows, []);
  assert.deepEqual(got.groups, [{ task: 'T1', round: 1, reported: 20000, unique: 20000, confirmed: 10000, refuted: 10000, unproven: 0, unverified: 0, outcomes: { none: 20000 } }]);
  assert.deepEqual(got.auditors, [{ auditor: 'validator', reported: 20000, unique: 20000, confirmed: 10000, refuted: 10000, unproven: 0, unverified: 0, falseRate: 0.5 }]);
  assert.deepEqual(got.problems, [`T1 r1: validator:F1 listed 20000 times (${ids})`]);
  assert.deepEqual(got.warnings, [`T1 r1: ${ids.replaceAll(', ', ' and ')} share where "a.mjs:1"`]);
  assert.deepEqual(got.repeats, []);
});

test('late rows: findings --record resumes after an audit row written later with the same counts', (t) => {
  const item = one(t, 'T1', CASE_A);
  record(item, 'audit', { ...DERIVED_A[0], backfilled: 'yes' });
  const r = cli(item, '--task', 'T1', '--round', '1', '--record');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'recorded 2 audit rows (resumed after 1)\n');
  // The row written by hand stays as it was.
  assert.deepEqual(rowsOf(item).filter((x) => x.kind === 'audit').map(pick), [{ ...DERIVED_A[0], backfilled: 'yes' }, ...DERIVED_A.slice(1)]);
  assert.equal(cli(item, '--task', 'T1', '--round', '1', '--record').stdout, 'recorded 0 audit rows (already recorded)\n');
});
