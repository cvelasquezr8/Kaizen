import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildWeek, renderWeek } from './week.mjs';

const FROM = '2026-12-07T20:00:00Z';
const TO = '2026-12-14T20:00:00Z';
const MIN = 60000;
const at = (hhmm, day = '2026-12-10') => `${day}T${hhmm}:00Z`;
const OLD = '2026-12-01';
const est = (min) => ({ activeMs: null, wallMs: min * MIN, tokens: null, costUsd: null });
const tag = (task, time) => ({ kind: 'tag', time, agent: `a-${task}`, task, round: 1 });
const taskRow = (task, time, type, minutes, extra = {}) => ({ kind: 'task', time, task, type, ...(minutes === undefined ? {} : { estimate: est(minutes) }), ...extra });
const closeRow = (task, time, extra = {}) => ({ kind: 'close', time, task, ...extra });

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-week-est-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// One item per entry; the transcript homes are empty, so only the ledgers speak.
async function week(t, items, { out } = {}) {
  const root = scratch(t);
  for (const [name, rows] of Object.entries(items)) {
    fs.mkdirSync(path.join(root, name, 'metrics'), { recursive: true });
    fs.writeFileSync(path.join(root, name, 'metrics', 'ledger.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  }
  const claudeHome = scratch(t);
  const codexHome = scratch(t);
  return buildWeek({ from: FROM, to: TO, root, claudeHome, codexHomes: [codexHome], out });
}

const ALPHA = '001 - Alpha';
const rowsAlpha = [
  tag('T1', at('10:00')), taskRow('T1', at('10:10'), 'tool', 75), closeRow('T1', at('11:00')),
  tag('T2', at('12:00')), closeRow('T2', at('12:30')),
  tag('T3', at('09:00')), taskRow('T3', at('09:05'), 'tool', 75), closeRow('T3', at('09:30'), { backfilled: 'yes' }),
  tag('T4', at('08:00', OLD)), taskRow('T4', at('08:10', OLD), 'tool', 75), closeRow('T4', at('09:00', OLD)),
  tag('T5', at('11:15')), taskRow('T5', at('13:00'), 'tool', 75, { backfilled: 'yes' }), closeRow('T5', at('12:00')),
  taskRow('T6', at('13:00'), 'tool', 75), closeRow('T6', at('11:00')),
  tag('T7', at('14:00')), taskRow('T7', at('14:05'), 'bugfix', 100), closeRow('T7', at('16:30')),
  tag('T8', at('14:00')), taskRow('T8', at('14:05'), 'tool', 100), closeRow('T8', at('16:40')),
];
const byTask = (r) => Object.fromEntries(r.estimates.tasks.map((x) => [x.task, x]));

test('a closed task shows its estimate, its wall time since the first other row and the error', async (t) => {
  const r = await week(t, { [ALPHA]: rowsAlpha });
  assert.deepEqual(byTask(r).T1, { item: ALPHA, task: 'T1', type: 'tool', backfilled: false, estimateWallMs: 75 * MIN, actualWallMs: 60 * MIN, errorPct: -20 });
});

test('a task without an estimate has null estimate and error but keeps its actual', async (t) => {
  const r = await week(t, { [ALPHA]: rowsAlpha });
  assert.equal(byTask(r).T2.estimateWallMs, null);
  assert.equal(byTask(r).T2.errorPct, null);
  assert.equal(byTask(r).T2.actualWallMs, 30 * MIN);
});

test('only non-backfilled closes inside the window are listed', async (t) => {
  const r = await week(t, { [ALPHA]: rowsAlpha });
  assert.deepEqual(r.estimates.tasks.map((x) => x.task).sort(), ['T1', 'T2', 'T5', 'T6', 'T7', 'T8']);
});

test('a backfilled task row keeps its estimate, is flagged and stays out of the per-type figures', async (t) => {
  const r = await week(t, { [ALPHA]: rowsAlpha });
  assert.deepEqual(byTask(r).T5, { item: ALPHA, task: 'T5', type: 'tool', backfilled: true, estimateWallMs: 75 * MIN, actualWallMs: 45 * MIN, errorPct: -40 });
});

test('an actual that cannot be computed is null', async (t) => {
  const r = await week(t, { [ALPHA]: rowsAlpha });
  assert.equal(byTask(r).T6.actualWallMs, null);
  assert.equal(byTask(r).T6.errorPct, null);
  assert.equal(byTask(r).T6.estimateWallMs, 75 * MIN);
});

test('per-type median absolute error counts only tasks with an error and a real task row', async (t) => {
  const r = await week(t, { [ALPHA]: rowsAlpha });
  // tool: T1 -20, T8 +60 (T5 backfilled, T6 not computable, T2 no estimate); bugfix: T7 +50.
  assert.deepEqual(r.estimates.byType, [{ type: 'bugfix', medianAbsErrorPct: 50, tasks: 1 }, { type: 'tool', medianAbsErrorPct: 20, tasks: 2 }]);
});

test('markdown section lists the rows and the per-type table', async (t) => {
  const r = await week(t, { [ALPHA]: rowsAlpha });
  const md = renderWeek({ ...r, notes: null, sources: { ...r.sources, command: null } });
  assert.match(md, /^## Estimate vs actual$/m);
  assert.match(md, /^\| Item \| Task \| Type \| Estimate wall \| Actual wall \| Error \|$/m);
  assert.match(md, /^\| 001 - Alpha \| T1 \| tool \| 75 min \| 60 min \| -20% \|$/m);
  assert.match(md, /^\| 001 - Alpha \| T5 \| tool \| 75 min \(backfilled\) \| 45 min \| -40% \|$/m);
  assert.match(md, /^\| 001 - Alpha \| T6 \| tool \| 75 min \| n\/a \| n\/a \|$/m);
  assert.match(md, /^\| Type \| Median absolute error \| Tasks \|$/m);
  assert.match(md, /^\| tool \| 20% \| 2 \|$/m);
});

test('a window without closes says so and has an empty estimates object', async (t) => {
  const r = await week(t, { [ALPHA]: [tag('T4', at('08:00', OLD)), closeRow('T4', at('09:00', OLD))] });
  assert.deepEqual(r.estimates, { tasks: [], byType: [] });
  const md = renderWeek({ ...r, notes: null, sources: { ...r.sources, command: null } });
  assert.match(md, /^## Estimate vs actual\r?\n\r?\nNo closed tasks\.$/m);
});

test('an older report without estimates renders not computed', async (t) => {
  const r = await week(t, { [ALPHA]: rowsAlpha });
  delete r.estimates;
  const md = renderWeek({ ...r, notes: null, sources: { ...r.sources, command: null } });
  assert.match(md, /^## Estimate vs actual\r?\n\r?\nnot computed \(report made before the Estimate section\)$/m);
});

test('a present but empty estimates value is not read as an older report', async (t) => {
  const r = await week(t, { [ALPHA]: rowsAlpha });
  for (const empty of [null, false, 0]) {
    assert.throws(() => renderWeek({ ...r, estimates: empty, notes: null, sources: { ...r.sources, command: null } }), `estimates: ${empty}`);
  }
});

test('tasks from several items are kept apart by item', async (t) => {
  const r = await week(t, {
    [ALPHA]: [tag('T1', at('10:00')), taskRow('T1', at('10:10'), 'tool', 75), closeRow('T1', at('11:00'))],
    '002 - Beta': [tag('T1', at('10:00')), taskRow('T1', at('10:10'), 'doc/method', 30), closeRow('T1', at('10:45'))],
  });
  assert.deepEqual(r.estimates.tasks.map((x) => [x.item, x.errorPct]), [[ALPHA, -20], ['002 - Beta', 50]]);
});
