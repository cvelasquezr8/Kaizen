// Cases of the functions whose proof is a record of a closed task. Each due leaves out the one proof its function asks for,
// and the proof names what only that function leaves: its line in a log, its row in the ledger or its text. A quiet input
// holds every other proof, so anything said fails it: a line of a log, a refusal or a reminder. F12 allows the lines that
// its input has to leave, and F18, whose quiet input is refused for its missing estimate, asks what is said beside that.
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { readLedger } from '../../metrics/ledger.mjs';
import { closedTask, ITEM, itemFile, itemsRoot } from '../closed-task.mjs';

// The folder of the case that stands for the Kaizen checkout.
const KAIZEN_FOLDER = 'kaizen';
const LONG_AGO = '2000-01-01';
// A measure takes about a second here; the case has a minute, and what comes before the wait takes some seconds of it.
const MEASURE_LIMIT_MS = 50_000;

const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
const complianceOf = (s) => lines(path.join(s.guardHome, 'logs', 'compliance.jsonl'));
const stderrOf = (r) => r.hooks.map((hook) => hook.stderr).join('\n');

// Anything said: a line of a log, a refusal, a reminder on stdout, or any text on stderr, as of a step of the hook that did
// not run.
const noisy = (r, s, allowed = () => false) => r.guardLog.length > 0 || complianceOf(s).some((line) => !allowed(line))
  || r.hooks.some((hook) => hook.exit !== 0 || hook.stdout !== '' || hook.stderr !== '');

// By the reader of the ledger, which drops a row that is not whole.
const measuredAfterAudit = (s) => {
  const mine = readLedger(itemFile(s, '')).rows.filter((row) => row.task === 'X1');
  const [audit, measure] = ['audit', 'measure'].map((kind) => mine.findLast((row) => row.kind === kind));
  return Boolean(measure) && Date.parse(measure.time) > Date.parse(audit.time);
};
const markers = (s) => path.join(s.guardHome, 'state', 'self-measure');
// Whether every measure the hook started says that it ended, or how; true when it started none.
const ended = (s, how = '"end":') => !fs.existsSync(markers(s))
  || fs.readdirSync(markers(s)).every((name) => fs.readFileSync(path.join(markers(s), name), 'utf8').includes(how));

// A measure the hook starts outlives the Stop, and is marked before the hook ends. Every case waits for it, so that no
// process stays and none writes into the folder of the case after it is gone. One that outlasts the wait fails the case,
// whatever it is about; the measure then ends by its own limit.
async function measureEnded(s) {
  for (const limit = Date.now() + MEASURE_LIMIT_MS; !ended(s); await sleep(100)) {
    if (Date.now() >= limit) throw new Error(`a measure the hook started still runs after ${MEASURE_LIMIT_MS / 1000} s`);
  }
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
    await measureEnded(s);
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

// The one line a close rule in log mode leaves for the task, which names the function, and no line of another rule.
const ruleSaid = (rule, serves, what) => (r) => r.guardLog.length === 1 && r.guardLog.every((line) => line.guard === 'close-check' && line.rule === rule
  && line.verdict === 'would-deny' && line.task === 'X1' && line.serves === serves && line.reason.startsWith(`${serves} of X1 in ${ITEM} missing: ${what}`));

const lesson = (decision, probe) => ['# Lesson', '', '- Cue: a total is shown', '- Evidence: the total test',
  `- Decision: ${decision}`, `- Probe result: ${probe}`, '- Control: the same task without the lesson, the total was wrong', ''].join('\n');
const writeLesson = (s, name, text) => s.write(path.join(KAIZEN_FOLDER, 'lessons', name), text);
const kaizenRoot = (s) => ({ KAIZEN_ROOT: path.join(s.home, KAIZEN_FOLDER) });

const NO_RECORDS = ['estimate', 'audit', 'lesson', 'measure'];
// The comparison of a close, as the hook prints it after the line of the close.
const COMPARED = /estimate vs actual X1: estimate \d+ min wall, actual \d+ min wall, error -?\d+%/;
const NOT_COMPARED = /estimate vs actual X1: no estimate, actual \d+ min wall\r?$/m;
// The words of a line that says a step of the hook failed or did not run.
const NOT_RUN = /\b(failed|skipped|not (run|checked|loaded|asked))\b/;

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
    proven: ruleSaid('lesson-file', 'F02', 'the lesson file lessons/missing.md'),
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
    proven: ruleSaid('lesson-probe', 'F03', 'lessons/adopted.md is adopted without a probe result'),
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
    // Asked of the ledger also without the hook: a row that something else left is then seen.
    proven: (r, s) => measuredAfterAudit(s) && ended(s, '"end":"done"'),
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
    // proof looks for the hook not saying that there is no estimate, or for anything said beside that one refusal.
    expect: { due: 'allow', quiet: 'deny' },
    due: { tasks: [{ without: ['close'] }] },
    quiet: { tasks: [{ without: ['close', 'estimate'] }] },
    proven: (r) => COMPARED.test(stderrOf(r)),
    silent: (r) => {
      const said = stderrOf(r).split(/\r?\n/);
      const refusals = said.filter((line) => line.includes(' missing: '));
      return !NOT_COMPARED.test(stderrOf(r)) || r.guardLog.length > 0 || r.hooks.some((hook) => hook.stdout !== '')
        || refusals.length !== 1 || !refusals[0].startsWith(`task-close-check: metrics of X1 in ${ITEM} missing: no estimate in minutes: `)
        // A refused Stop gives the reminders of the close steps on stderr.
        || said.some((line) => NOT_RUN.test(line) || line.startsWith('close steps: '));
    },
  }),
};
