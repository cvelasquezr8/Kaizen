// Cases of the functions whose proof is a record of a closed task. Each due leaves out the one proof its function asks for,
// and the proof names what only that function leaves: its line in a log, its row in the ledger or its text. A quiet input
// holds every other proof, so anything said fails it: a line of a log, a refusal or a reminder. F12 allows the lines that
// its input has to leave, and F18, whose quiet input is refused for its missing estimate, asks what is said beside that.
import fs from 'node:fs';
import path from 'node:path';
import { readLedger } from '../../metrics/ledger.mjs';
import { atClose, complianceOf, ended, ITEM, itemFile, lines, markers, noisy, ruleSaid, stderrOf } from '../closed-task.mjs';

// The folder of the case that stands for the Kaizen checkout.
const KAIZEN_FOLDER = 'kaizen';
const LONG_AGO = '2000-01-01';

// By the reader of the ledger, which drops a row that is not whole.
const measuredAfterAudit = (s) => {
  const mine = readLedger(itemFile(s, '')).rows.filter((row) => row.task === 'X1');
  const [audit, measure] = ['audit', 'measure'].map((kind) => mine.findLast((row) => row.kind === kind));
  return Boolean(measure) && Date.parse(measure.time) > Date.parse(audit.time);
};
// The metrics rule refused the closed task for each of these.
const refusedFor = (...whats) => (r, s) => whats.every((what) => complianceOf(s).some((line) => line.check === 'metrics' && line.refused
  && line.detail.startsWith(`task-close-check: metrics of X1 in ${ITEM} missing: ${what}`)));

// The hook read a measure row of the item that it cannot take.
const damagedMeasure = (s) => complianceOf(s).some((line) => line.check === 'metrics'
  && line.detail.startsWith(`task-close-check: metrics of ${ITEM}: measure row damaged at ledger line `));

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
    // A session cannot close a task with no estimate without the refusal of the metrics rule, so quiet is refused. Its proof
    // looks for: the line that says there is no estimate not being there, or a second estimate line; a line of the guard log
    // or text on stdout; another line that says something is missing; the words of a step that failed or did not run; the
    // reminders of the close steps.
    expect: { due: 'allow', quiet: 'deny' },
    due: { tasks: [{ without: ['close'] }] },
    quiet: { tasks: [{ without: ['close', 'estimate'] }] },
    proven: (r) => COMPARED.test(stderrOf(r)),
    silent: (r, s) => {
      const said = stderrOf(r).split(/\r?\n/);
      const refusals = said.filter((line) => line.includes(' missing: '));
      return !NOT_COMPARED.test(stderrOf(r)) || stderrOf(r).split('estimate vs actual').length !== 2 || r.guardLog.length > 0 || r.hooks.some((hook) => hook.stdout !== '')
        || refusals.length !== 1 || !refusals[0].startsWith(`task-close-check: metrics of X1 in ${ITEM} missing: no estimate in minutes: `)
        // A refused Stop gives the reminders of the close steps on stderr. A path may hold any word, so the refusal, which
        // prints two, is left aside, and the folder of the case is taken out of the other lines.
        || said.some((line) => (line !== refusals[0] && NOT_RUN.test(line.replaceAll(s.home, ''))) || line.startsWith('close steps: '));
    },
  }),
};
