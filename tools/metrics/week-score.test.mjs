import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildWeek, renderWeek, main } from './week.mjs';
import { loadConfig } from './session.mjs';

const FROM = '2026-12-07T20:00:00Z';
const TO = '2026-12-14T20:00:00Z';
const MID = '2026-12-10T12:00:00Z';
const OLD = '2026-12-01T12:00:00Z';
const AFTER = '2026-12-20T12:00:00Z';
// Set here, so that a change of the shipped weights does not move the numbers worked out below.
const WEIGHTS = { start: 100, per_confirmed: 15, per_extra_round: 20, per_escaped: 30, floor: 0 };

const close = (task, time = MID) => ({ kind: 'close', time, task });
const audit = (task, confirmed = 0, { round = 1, time = MID, auditor = 'validator' } = {}) => ({ kind: 'audit', time, task, round, auditor, reported: confirmed, unique: confirmed, confirmed, refuted: 0, unproven: 0 });
const correction = (task, time = MID) => ({ kind: 'correction', time, task, round: 2 });
const escaped = (task, time = MID) => ({ kind: 'escaped', time, task, note: 'later defect' });
const line = (item, task, score, confirmed, rounds, escapedCount, reason = null) => ({ item, task, score, confirmed, rounds, escaped: escapedCount, reason });

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-week-score-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// items: { folder under the root: ledger rows }; the transcript homes are empty, so only the ledgers speak.
// A score of null or less than the five weights is written as given; `false` leaves the key out of the config.
function week(t, items, { score = WEIGHTS } = {}) {
  const root = scratch(t);
  for (const [name, rows] of Object.entries(items)) {
    fs.mkdirSync(path.join(root, name, 'metrics'), { recursive: true });
    fs.writeFileSync(path.join(root, name, 'metrics', 'ledger.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  }
  const configPath = path.join(scratch(t), 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ ...loadConfig(), score: score === false ? undefined : score }));
  return buildWeek({ from: FROM, to: TO, root, configPath, claudeHome: scratch(t), codexHomes: [scratch(t)] });
}

// The lines of the report between the score heading and the next section.
function scoreText(report) {
  const lines = renderWeek(report).split('\n');
  const quality = lines.indexOf('## Quality');
  const end = lines.findIndex((l, i) => i > quality && l.startsWith('## '));
  const section = lines.slice(quality, end);
  const at = section.indexOf('### Score per task');
  assert.ok(at > section.findIndex((l) => l.startsWith('- ledger problems:')), 'the scores come after the quality bullets');
  return section.slice(at + 1).join('\n').trim();
}

const HEAD = '| Item | Task | Score | Confirmed | Rounds | Escaped |\n| --- | --- | --- | --- | --- | --- |';

test('a closed task has its score from the config weights, on rows of its ledger whenever they were written', async (t) => {
  // 1 confirmed, a second round and 1 escaped: 100 - 15 - 20 - 30 = 35.
  const rows = [audit('T1', 1, { time: OLD }), correction('T1'), audit('T1', 0, { round: 2 }), close('T1'), escaped('T1', AFTER)];
  const r = await week(t, { '001 - Alpha': rows });
  assert.deepEqual(r.scores, [line('001 - Alpha', 'T1', 35, 1, 2, 1)]);
  assert.equal(scoreText(r), `${HEAD}\n| 001 - Alpha | T1 | 35 | 1 | 2 | 1 |`);
  // Other weights give another number: 50 - 1 - 2 - 3 = 44.
  const other = await week(t, { '001 - Alpha': rows }, { score: { start: 50, per_confirmed: 1, per_extra_round: 2, per_escaped: 3, floor: 0 } });
  assert.equal(other.scores[0].score, 44);
});

test('the same task id in two items is two tasks, listed by item and then by task in natural order', async (t) => {
  const r = await week(t, {
    '002 - Beta': [close('T10'), audit('T10'), close('T2'), audit('T2', 2), close('T1'), audit('T1', 3), audit('T1', 0, { auditor: 'verifier' })],
    'items-resolved/001 - Alpha': [close('T2'), audit('T2')],
  });
  assert.deepEqual(r.scores, [
    line('001 - Alpha', 'T2', 100, 0, 1, 0),
    line('002 - Beta', 'T1', 100, 0, 1, 0),
    line('002 - Beta', 'T2', 70, 2, 1, 0),
    line('002 - Beta', 'T10', 100, 0, 1, 0),
  ]);
});

test('a task closed twice has one line', async (t) => {
  const r = await week(t, { '001 - Alpha': [close('T1'), audit('T1', 1), close('T1', '2026-12-11T12:00:00Z')] });
  assert.deepEqual(r.scores, [line('001 - Alpha', 'T1', 85, 1, 1, 0)]);
});

test('a close outside the window or backfilled leaves no line; the window includes its start and not its end', async (t) => {
  const r = await week(t, {
    '001 - Alpha': [
      close('T1', OLD), audit('T1'),
      close('T2', TO), audit('T2'),
      { ...close('T3'), backfilled: 'yes' }, audit('T3'),
      close('T4', FROM), audit('T4'),
      audit('T5'),
    ],
  });
  assert.deepEqual(r.scores.map((s) => s.task), ['T4']);
});

test('a week with no closed task says so', async (t) => {
  const r = await week(t, { '001 - Alpha': [audit('T1')] });
  assert.deepEqual(r.scores, []);
  assert.equal(scoreText(r), 'No closed tasks.');
});

test('a task without a round 1 audit row shows n/a and why, never a number for the score', async (t) => {
  const r = await week(t, {
    '001 - Alpha': [close('T1'), close('T2'), audit('T2', 1, { round: 2 }), close('T3'), escaped('T3')],
  });
  const why = 'no round 1 audit row';
  // A task the scoring has no rows for has no counts either.
  assert.deepEqual(r.scores, [
    line('001 - Alpha', 'T1', null, null, null, null, why),
    line('001 - Alpha', 'T2', null, 1, 2, 0, why),
    line('001 - Alpha', 'T3', null, 0, 1, 1, why),
  ]);
  assert.equal(scoreText(r), [HEAD,
    `| 001 - Alpha | T1 | n/a (${why}) | n/a | n/a | n/a |`,
    `| 001 - Alpha | T2 | n/a (${why}) | 1 | 2 | 0 |`,
    `| 001 - Alpha | T3 | n/a (${why}) | 0 | 1 | 1 |`,
  ].join('\n'));
});

test('a closed task with a round 1 audit has its number beside the ones without it', async (t) => {
  const r = await week(t, {
    '001 - Alpha': [close('T1'), close('T2'), audit('T2', 1, { round: 2 }), close('T3'), audit('T3', 1)],
  });
  const why = 'no round 1 audit row';
  assert.deepEqual(r.scores, [
    line('001 - Alpha', 'T1', null, null, null, null, why),
    line('001 - Alpha', 'T2', null, 1, 2, 0, why),
    line('001 - Alpha', 'T3', 85, 1, 1, 0),
  ]);
});

test('a config without usable score weights gives n/a and why, never 100 or 0', async (t) => {
  const { floor, ...partial } = WEIGHTS;
  const why = 'no score weights in the config';
  for (const score of [false, null, {}, partial, { ...WEIGHTS, per_confirmed: '15' }]) {
    const r = await week(t, { '001 - Alpha': [close('T1'), audit('T1', 2)] }, { score });
    assert.deepEqual(r.scores, [line('001 - Alpha', 'T1', null, 2, 1, 0, why)], JSON.stringify(score));
    assert.equal(scoreText(r), `${HEAD}\n| 001 - Alpha | T1 | n/a (${why}) | 2 | 1 | 0 |`);
  }
});

test('a saved report without the scores says they were not computed', async (t) => {
  const r = await week(t, { '001 - Alpha': [close('T1'), audit('T1')] });
  const saved = JSON.parse(JSON.stringify(r));
  delete saved.scores;
  assert.equal(scoreText(saved), 'not computed (report made before the score per task)');
});

test('an item of the table with rows its reader could not read says so under it', async (t) => {
  // An escaped row with a field the reader does not know is dropped: the score reads 100 where it could be lower.
  const bad = { ...escaped('T1'), extra: 'x' };
  const good = [close('T1'), audit('T1')];
  const r = await week(t, {
    '001 - Alpha': [...good, bad, bad],
    '002 - Beta': good,
    '003 - Gamma': [audit('T1'), bad],
  });
  assert.deepEqual(r.scoreProblems, [{ item: '001 - Alpha', rows: 2 }]);
  const table = `${HEAD}\n| 001 - Alpha | T1 | 100 | 0 | 1 | 0 |\n| 002 - Beta | T1 | 100 | 0 | 1 | 0 |`;
  assert.equal(scoreText(r), `${table}\n\n2 ledger row(s) of 001 - Alpha could not be read: its scores may be wrong.`);
  assert.deepEqual((await week(t, { '002 - Beta': good })).scoreProblems, []);
  const saved = JSON.parse(JSON.stringify(r));
  delete saved.scoreProblems;
  assert.equal(scoreText(saved), table);
});

async function run(argv) {
  const out = [];
  const err = [];
  const { log, error } = console;
  console.log = (...a) => out.push(a.join(' '));
  console.error = (...a) => err.push(a.join(' '));
  try { return { code: await main(argv), out: out.join('\n'), err: err.join('\n') }; } finally { console.log = log; console.error = error; }
}

test('the weekly command over a window with a closed and audited task writes its score under Score per task and the first pass yield', async (t) => {
  const root = scratch(t);
  fs.mkdirSync(path.join(root, '001 - Alpha', 'metrics'), { recursive: true });
  fs.writeFileSync(path.join(root, '001 - Alpha', 'metrics', 'ledger.jsonl'), `${JSON.stringify(audit('T1', 1))}\n${JSON.stringify(close('T1'))}\n`);
  const config = path.join(scratch(t), 'config.json');
  fs.writeFileSync(config, JSON.stringify({ ...loadConfig(), score: WEIGHTS }));
  const out = scratch(t);
  const r = await run(['--from', FROM, '--to', TO, '--root', root, '--claude-home', scratch(t), '--codex-home', scratch(t), '--config', config, '--out', out]);
  assert.equal(r.code, 0, r.err);
  const report = fs.readFileSync(path.join(out, 'WEEKLY-REPORT-2026-12-14.md'), 'utf8');
  // 1 confirmed: 100 - 15 = 85, and the only audited task did not pass its first round.
  assert.ok(report.includes(`\n### Score per task\n\n${HEAD}\n| 001 - Alpha | T1 | 85 | 1 | 1 | 0 |\n`), report);
  assert.ok(report.includes('\n- first pass yield: 0.0% (0 of 1 closed tasks with a round 1 audit; 0 without one are left out)\n'), report);
});

test('a ledger that is there and cannot be read ends the command and is named; a missing one counts as empty', async (t) => {
  const root = scratch(t);
  fs.mkdirSync(path.join(root, '001 - Alpha'));
  const argv = (out) => ['--from', FROM, '--to', TO, '--root', root, '--claude-home', scratch(t), '--codex-home', scratch(t), '--out', out];
  const missing = await run(argv(scratch(t)));
  assert.equal(missing.code, 0, missing.err);
  // A folder in the place of the file cannot be read on any system.
  const ledger = path.join(root, '002 - Beta', 'metrics', 'ledger.jsonl');
  fs.mkdirSync(ledger, { recursive: true });
  const out = scratch(t);
  const r = await run(argv(out));
  assert.equal(r.code, 1);
  assert.ok(r.err.includes(ledger), r.err);
  assert.match(r.err, /ledger unreadable: /);
  assert.equal(r.out, '');
  assert.deepEqual(fs.readdirSync(out), []);
});

test('an items-resolved that cannot be listed ends the command and is named', async (t) => {
  const root = scratch(t);
  fs.mkdirSync(path.join(root, '001 - Alpha'));
  const resolved = path.join(root, 'items-resolved');
  fs.writeFileSync(resolved, '');
  const out = scratch(t);
  const r = await run(['--from', FROM, '--to', TO, '--root', root, '--claude-home', scratch(t), '--codex-home', scratch(t), '--out', out]);
  assert.equal(r.code, 1);
  assert.ok(r.err.includes(resolved), r.err);
  assert.equal(r.out, '');
  assert.deepEqual(fs.readdirSync(out), []);
});

test('the command names the first unread row of each ledger that has one, once', async (t) => {
  const root = scratch(t);
  const ledger = (name, lines) => {
    fs.mkdirSync(path.join(root, name, 'metrics'), { recursive: true });
    fs.writeFileSync(path.join(root, name, 'metrics', 'ledger.jsonl'), lines.join('\n') + '\n');
  };
  const good = JSON.stringify(close('T1'));
  ledger('001 - Alpha', [good, JSON.stringify({ kind: 'nope', time: MID }), 'not json']);
  ledger('002 - Beta', [good]);
  const out = scratch(t);
  const r = await run(['--from', FROM, '--to', TO, '--root', root, '--claude-home', scratch(t), '--codex-home', scratch(t), '--out', out]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.err, 'week: 001 - Alpha: first unread row at line 2: unknown kind: nope');
  assert.equal(fs.readdirSync(out).length, 2);
});

test('of two folders of one name, only the rows of the one that closed a task in the window are counted', async (t) => {
  const bad = { ...escaped('T1'), extra: 'x' };
  const r = await week(t, {
    '001 - Alpha': [close('T1'), audit('T1'), bad],
    'items-resolved/001 - Alpha': [close('T2', OLD), { ...close('T3'), backfilled: 'yes' }, bad, bad],
  });
  assert.deepEqual(r.scoreProblems, [{ item: '001 - Alpha', rows: 1 }]);
});
