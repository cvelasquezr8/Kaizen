// Cases of the functions whose proof is a record of a closed task. Each due leaves out the one proof its function asks for,
// and the proof names what only that function leaves: its line in a log, its row in the ledger or its text. A quiet input
// holds every other proof, so any line of a log and any refusal fails it.
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { closedTask, ITEM, itemFile, itemsRoot } from '../closed-task.mjs';

// The folder of the case that stands for the Kaizen checkout.
const KAIZEN_FOLDER = 'kaizen';
const LONG_AGO = '2000-01-01';
// A measure takes about a second here; the case has a minute.
const MEASURE_LIMIT_MS = 30_000;

const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
const complianceOf = (s) => lines(path.join(s.guardHome, 'logs', 'compliance.jsonl'));
const stderrOf = (r) => r.hooks.map((hook) => hook.stderr).join('\n');

// Anything said: a line of a log, a refusal, or any text on stderr, as of a step of the hook that did not run.
const noisy = (r, s, allowed = () => false) => r.guardLog.length > 0 || complianceOf(s).some((line) => !allowed(line))
  || r.hooks.some((hook) => hook.exit !== 0 || hook.stderr !== '');

const measuredAfterAudit = (s) => {
  const mine = lines(itemFile(s, path.join('metrics', 'ledger.jsonl'))).filter((row) => row.task === 'X1');
  const [audit, measure] = ['audit', 'measure'].map((kind) => mine.findLast((row) => row.kind === kind));
  return Boolean(measure) && Date.parse(measure.time) > Date.parse(audit.time);
};
const markers = (s) => path.join(s.guardHome, 'state', 'self-measure');
const ended = (s) => fs.readdirSync(markers(s)).every((name) => /"end":/.test(fs.readFileSync(path.join(markers(s), name), 'utf8')));

// A measure the hook starts outlives the Stop, and is marked before the hook ends. Every case waits for it, so that no
// process stays and none writes into the folder of the case after it is gone. True when the hook started one and it ended.
async function measureEnded(r, s) {
  if (!r.hooks.some((hook) => hook.name === 'task-close-check') || !fs.existsSync(markers(s))) return false;
  for (const limit = Date.now() + MEASURE_LIMIT_MS; !ended(s) && Date.now() < limit;) await sleep(100);
  return ended(s);
}

// A function of the close: what closedTask makes for each kind, and what proves the function when due.
const atClose = ({ due, quiet, proven, silent = noisy, env = () => ({}), ...rest }) => ({
  event: 'Stop',
  removes: 'task-close-check',
  env: (s) => ({ KAIZEN_ITEMS_ROOT: itemsRoot(s), ...env(s) }),
  input: (kind, s) => {
    s.kind = kind;
    return closedTask(s, kind === 'due' ? due : quiet);
  },
  proof: async (r, s) => {
    await measureEnded(r, s);
    return s.kind === 'quiet' ? silent(r, s) : proven(r, s);
  },
  ...rest,
});

// The metrics rule refused the closed task for each of these.
const refusedFor = (...whats) => (r, s) => whats.every((what) => complianceOf(s).some((line) => line.check === 'metrics' && line.refused
  && line.detail.startsWith(`task-close-check: metrics of X1 in ${ITEM} missing: ${what}`)));

// The hook read a measure row of the item that it cannot take.
const damagedMeasure = (s) => complianceOf(s).some((line) => line.check === 'metrics'
  && line.detail.startsWith(`task-close-check: metrics of ${ITEM}: measure row damaged at ledger line `));

// The one line a close rule in log mode leaves for the task.
const ruleSaid = (rule, what) => (r) => r.guardLog.some((line) => line.guard === 'close-check' && line.rule === rule && line.verdict === 'would-deny'
  && line.task === 'X1' && line.reason.includes(what));

const lesson = (decision, probe) => ['# Lesson', '', '- Cue: a total is shown', '- Evidence: the total test',
  `- Decision: ${decision}`, `- Probe result: ${probe}`, '- Control: the same task without the lesson, the total was wrong', ''].join('\n');
const writeLesson = (s, name, text) => s.write(path.join(KAIZEN_FOLDER, 'lessons', name), text);
const kaizenRoot = (s) => ({ KAIZEN_ROOT: path.join(s.home, KAIZEN_FOLDER) });

const NO_RECORDS = ['estimate', 'audit', 'lesson', 'measure'];
// The comparison of a close, as the hook prints it after the line of the close.
const COMPARED = /estimate vs actual X1: estimate \d+ min wall, actual \d+ min wall, error -?\d+%/;
const NOT_COMPARED = /estimate vs actual X1: no estimate, actual \d+ min wall\r?$/m;

export default {
  F01: atClose({
    expect: { due: 'deny' },
    due: { tasks: [{ extra: [['finding', { round: 1, id: 'N1', sources: 'validator:N1', verdict: 'CONFIRMED' }]] }] },
    proven: refusedFor('the lesson is none but the task has a signal (finding)'),
  }),

  F02: atClose({
    expect: { due: 'would-deny' },
    rule: 'close-check/lesson-file',
    env: kaizenRoot,
    files: (s) => writeLesson(s, 'other.md', lesson('deferred', 'unprobed')),
    due: { tasks: [{ lesson: 'kaizen:missing.md' }] },
    quiet: { tasks: [{}, { id: 'X2', lesson: 'project:notes.md' }] },
    proven: ruleSaid('lesson-file', 'the lesson file lessons/missing.md'),
  }),

  F03: atClose({
    expect: { due: 'would-deny' },
    rule: 'close-check/lesson-probe',
    env: kaizenRoot,
    files: (s) => {
      writeLesson(s, 'adopted.md', lesson('adopted', 'unprobed'));
      writeLesson(s, 'deferred.md', lesson('deferred', 'unprobed'));
    },
    due: { tasks: [{ lesson: 'kaizen:adopted.md' }] },
    quiet: { tasks: [{ lesson: 'kaizen:deferred.md' }] },
    proven: ruleSaid('lesson-probe', 'lessons/adopted.md is adopted without a probe result'),
  }),

  F05: atClose({
    expect: { due: 'deny' },
    due: { tasks: [{ without: ['lesson'] }] },
    quiet: { tasks: [{ updated: LONG_AGO, edited: false, without: ['task', 'tdd', 'audit', 'codex', 'lesson', 'close', 'measure'] }], baseline: true },
    proven: refusedFor('no lesson row'),
  }),

  F09: atClose({
    expect: { due: 'deny' },
    // The task was done on an earlier day and has no close row, so this Stop writes none either. With none the hook cannot
    // measure by itself, and refuses the row it cannot take.
    due: { tasks: [{ updated: LONG_AGO, without: ['close'], measure: { costUsd: null } }] },
    quiet: { tasks: [{ state: 'dropped', without: ['close', 'measure'] }] },
    proven: (r, s) => damagedMeasure(s) && refusedFor('no measure row')(r, s),
  }),

  F11: atClose({
    expect: { due: 'allow' },
    due: { tasks: [{ without: ['measure'] }] },
    quiet: { tasks: [{ state: 'in progress', without: ['close', 'measure'] }] },
    proven: async (r, s) => await measureEnded(r, s) && measuredAfterAudit(s),
    silent: (r, s) => noisy(r, s) || fs.existsSync(markers(s))
      || lines(itemFile(s, path.join('metrics', 'ledger.jsonl'))).some((row) => row.kind === 'measure'),
  }),

  F12: atClose({
    expect: { due: 'deny' },
    due: { tasks: [{ without: NO_RECORDS }] },
    quiet: { tasks: [{ updated: LONG_AGO, edited: false, without: NO_RECORDS }, { id: 'X2', state: 'in progress', without: ['close', 'measure'] }] },
    proven: refusedFor('no estimate in minutes', 'no audit row', 'no lesson row', 'no measure row'),
    // The rule still logs what the task lacks, as a line of a row the session does not own and is not refused for.
    silent: (r, s) => noisy(r, s, (line) => line.check === 'metrics' && line.task === 'X1' && line.owned === 'none' && !line.refused),
  }),

  F18: atClose({
    // A session cannot close a task with no estimate without the refusal of the metrics rule, so quiet is refused and its
    // proof looks for the comparison, or for the hook not saying that there is none.
    expect: { due: 'allow', quiet: 'deny' },
    due: { tasks: [{ without: ['close'] }] },
    quiet: { tasks: [{ without: ['close', 'estimate'] }] },
    proven: (r) => COMPARED.test(stderrOf(r)),
    silent: (r) => COMPARED.test(stderrOf(r)) || !NOT_COMPARED.test(stderrOf(r)),
  }),
};
