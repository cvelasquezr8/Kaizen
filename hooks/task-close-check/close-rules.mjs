// The close rules: the proofs a session that closes a task must leave. The close hook asks them at every Stop with askRules.
// RULES is the table, one entry for each proof: { name, serves, scope?, due(task), missing(task), command(task) }.
//   name     the rule, also listed under close-check in ../lib/hook-rules.json
//   serves   the id of the function the rule serves, as F29
//   scope    'closed' (default): the tasks this session closed, inside the metrics baseline. 'shell': those it plainly closed
//            through the shell, each with its closedAt. 'started': the tasks this session
//            launched a tagged worker for, whatever their state and the baseline.
//   due      whether the rule applies to the task
//   missing  a falsy value when the proof is there, else the text of what is missing
//   command  the command or skill that leaves the proof
// What missing and command answer is printed, and that of missing logged too: fixed text plus ids, never a command the session
// ran, a path a shell would read or a secret. A value from outside, a name or a path, goes through shellWord first. All that
// is done here for a rule is to turn line ends and other control characters into a blank.
// The task a rule gets: { id, dir, name, cells, cols, ledger, states, session, kept, gaps }: the cells of its board row and the
// columns of the board, the ledger rows of the item, the states of all rows, and for a task this session closed its compliance
// gaps (reread() drops them after a file they are computed from is written), closedAt, { place, line,
// minutes } of the last shell call of this session that plainly wrote its row (see closedPlaces), if any, and edited, whether the hook already asks
// for it after an edit of the board by the file tools. kept: { get(key), set(key, value) } keeps what a rule found for the next Stops of the session. session (see
// sessionFacts) holds only what this session did, with no call copied from another one: { skillsUsed, shellRuns, startedAt,
// workerStarts: [{ id, at }], memoryReads: [{ tool, at }], savedAt, the place of the last memory save, gitFolders }. A folder where git ran inside WSL
// (`wsl ... --exec git`) is not in gitFolders.
// A missing proof is one line in the decision log (guard close-check), once per session, item, task and rule; in enforce mode
// it is also a refusal, which comes back at every Stop while the proof is missing.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findColumns, plain } from '../lib/board-rows.mjs';
import { hookRules, logDecision, withState } from '../lib/guard-core.mjs';
import { SAFE_ENV } from '../lib/safe-git.mjs';
import { gitArgs, parse } from '../lib/shell-parse.mjs';
import { LONGEST } from '../../tools/compliance/close-steps.mjs';
import {
  auditFiles, contradicts, deliveredIn, errorText, isLensReport, isLinked, kindReports, legacyReports, lensReports, mustRead, readFindings,
  readReport, RECHECK, reportNames, sameWork, shellWord, taskGaps, there, tierOf, verdictRound,
} from '../../tools/compliance/compliance.mjs';
import { lessonProblems } from '../../tools/compliance/lesson-file.mjs';
import { boardId } from '../../tools/metrics/baseline.mjs';
import { normalize } from '../../tools/metrics/ledger.mjs';
import { parseTag } from '../../tools/metrics/session.mjs';

// The lesson file the latest lesson row of the task names, when it names one of Kaizen; undefined when it does not.
// { noFolder } with no lessons/ to look in, else { shown }, the name as printed, with one of: leaves (it leads outside
// lessons/), found (what the file lacks), unread (why a file that is there was not read), or none when it is not there.
function readLesson({ id, ledger }) {
  const note = ledger.findLast((x) => x.kind === 'lesson' && x.task === id)?.note;
  if (!note?.startsWith('kaizen:')) return undefined;
  // The Kaizen root as the compliance step finds it.
  const folder = path.resolve(process.env.KAIZEN_ROOT ?? fileURLToPath(new URL('../..', import.meta.url)), 'lessons');
  if (!fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) return { noFolder: true };
  const file = path.resolve(folder, note.slice('kaizen:'.length).trim().replace(/^lessons[\\/]/, ''));
  const name = `lessons/${slashed(path.relative(folder, file))}`;
  // The row holds text of any length, and the name is printed in every line about it.
  const shown = shellWord(name.length > 120 ? `${name.slice(0, 120)}...` : name);
  const outside = (from, to) => {
    const way = path.relative(from, to);
    return !way || way === '..' || way.startsWith(`..${path.sep}`) || path.isAbsolute(way);
  };
  try {
    // Nothing outside lessons/ is opened: the name is judged first, then where its links lead.
    if (outside(folder, file) || outside(fs.realpathSync(folder), fs.realpathSync(file))) return { shown, leaves: true };
    if (!fs.statSync(file).isFile()) return { shown };
  } catch {
    // Not there, or in a place that cannot be reached by its name.
    return { shown };
  }
  try {
    return { shown, found: lessonProblems(fs.readFileSync(file, 'utf8')) };
  } catch (unread) {
    return { shown, unread };
  }
}

// One reading for each task of a Stop, so that a save in between cannot have both lesson rules name one file.
const readings = new WeakMap();
function lessonOf(task) {
  if (!readings.has(task)) readings.set(task, readLesson(task));
  return readings.get(task);
}

// The item folder and a script of this checkout as a command writes them, or why none is printed: built and quoted as the
// metrics rule builds its commands.
function commandPaths({ id, dir }, tool) {
  try {
    normalize('close', { task: id });
  } catch {
    return { refused: 'no task id the ledger accepts: fix the id in its Task cell first' };
  }
  const [item, script] = [dir, fileURLToPath(new URL(tool, import.meta.url))].map((p) => p.split(path.sep).join('/'));
  const unsafe = [item, script].find((p) => shellWord(p) !== p);
  if (unsafe) return { refused: `no command is printed, first fix the folder name in ${shellWord(unsafe)}, which holds a character a shell reads` };
  return { item, script };
}

// The command that records the tdd row.
function tddCommand(task) {
  const { refused, item, script } = commandPaths(task, '../../tools/metrics/metrics.mjs');
  if (refused) return refused;
  const { id } = task;
  return `run node '${script}' record '${item}' tdd task='${id}' red=<yes|no> green=<yes|no> tests_added=<n>`;
}

// The task types whose delivery needs documents, and the documents, as the skill docs names them.
const DELIVERY_TYPES = ['product feature', 'migration'];
const DOCUMENTS = ['technical.md', 'business.md'];

// Whether the task is a delivery, by the type of its latest task row, so that a corrected type counts both ways.
const isDelivery = (ledger, id) => DELIVERY_TYPES.includes(ledger.findLast((x) => x.kind === 'task' && x.task === id)?.type);

// When the task started: the time of its own first task row that was not written at its end; undefined with no such row.
function startOf(ledger, id) {
  const first = ledger.find((x) => x.kind === 'task' && x.task === id && !x.backfilled);
  return first && Date.parse(first.time);
}

// Whether the task was the last open one of its board: the latest row among the close rows not written afterwards and the
// baseline rows that still saw open tasks names it; with no such row it is taken to be. Two limits are accepted: tasks closed
// at one Stop with no close row are all taken for it, and when the last row ends dropped after a Stop saw it open, none is.
function wasLastOpen(ledger, id) {
  const tells = (x) => (x.kind === 'close' && !x.backfilled) || (x.kind === 'baseline' && Object.keys(x.open).length > 0);
  const last = ledger.filter(tells).reduce((a, b) => (a && Date.parse(a.time) > Date.parse(b.time) ? a : b), undefined);
  return !last || (last.kind === 'close' ? last.task === id : Object.hasOwn(last.open, id));
}

// The time of the latest pair of documents in the folder or at any depth in it, -Infinity with no pair: a pair is a folder
// that holds both, as old as the older of the two. A link is listed as neither a folder nor a file, so none is followed.
function latestPair(folder) {
  const entries = fs.readdirSync(folder, { withFileTypes: true });
  const both = DOCUMENTS.every((name) => entries.some((e) => e.name === name && e.isFile()));
  const here = both ? Math.min(...DOCUMENTS.map((name) => fs.statSync(path.join(folder, name)).mtimeMs)) : -Infinity;
  return entries.reduce((latest, e) => (e.isDirectory() ? Math.max(latest, latestPair(path.join(folder, e.name))) : latest), here);
}

// One walk of docs/ for each item of a Stop, however many tasks ask: kept by the columns of its board, read anew each Stop.
const pairs = new WeakMap();
function latestPairOf({ dir, cols }) {
  if (!pairs.has(cols)) {
    const docs = fs.readdirSync(dir, { withFileTypes: true }).some((e) => e.name === 'docs' && e.isDirectory());
    pairs.set(cols, docs ? latestPair(path.join(dir, 'docs')) : -Infinity);
  }
  return pairs.get(cols);
}

// What more than one rule of the audits reads of a task, each computed once in a Stop.
const audited = new WeakMap();
function factsOf(task) {
  if (!audited.has(task)) audited.set(task, { gates: new Map() });
  return audited.get(task);
}

const rowText = ({ cells }) => cells.join(' ');
const deliveredOf = (task) => (factsOf(task).delivered ??= deliveredIn(rowText(task)));
const reviewOf = (task) => (factsOf(task).review ??= tierOf(task.dir, task.id, rowText(task), task.ledger));

// What read gives, or none when what it reads cannot be read: such a report counts as not there.
function readOr(none, read) {
  try {
    return read();
  } catch {
    return none;
  }
}

// The reports of an item, listed once for each item of a Stop and kept by the columns of its board: the files of audits/ and
// the old reports at its root.
const listings = new WeakMap();
function listingOf({ dir, cols }) {
  if (!listings.has(cols)) listings.set(cols, { ...readOr({ files: [] }, () => auditFiles(dir)), legacy: readOr([], () => legacyReports(dir)) });
  return listings.get(cols);
}
const namesOf = (task) => reportNames(listingOf(task).files, task.id);
const reportOfName = (task, name) => `audits/${task.id}-${name}.md`;

// The gate block of a report, undefined for a link, a file that cannot be read and a block that is not well formed.
function gateOf(task, rel) {
  const { gates } = factsOf(task);
  if (!gates.has(rel)) gates.set(rel, readOr(undefined, () => (isLinked(task.dir, rel) ? undefined : readReport(task.dir, rel).fields)));
  return gates.get(rel);
}

// A gate block that can stand as a proof: a well-formed one that does not contradict itself.
function proofOf(task, rel) {
  const gate = gateOf(task, rel);
  return gate && !contradicts(gate) ? gate : undefined;
}

// The reports of the first round, those the close gate collects.
function firstReportsOf(task) {
  const { linkedFolder, legacy } = listingOf(task);
  const kinds = ['validator', 'codex'].flatMap((kind) => readOr([], () => kindReports(task.dir, task.id, kind, linkedFolder, legacy)));
  return [...kinds, ...lensReports(task.id, namesOf(task))];
}

const hasFindings = (task, rel) => readOr(false, () => !isLinked(task.dir, rel)
  && mustRead(task.dir, rel, () => Boolean(readFindings(fs.readFileSync(path.join(task.dir, rel), 'utf8')).findings)));

// The time all runs of the risk tier of one Stop share: the process is one Stop. Only the time of the runs counts.
const TIER_LIMIT = 5000;
let spent = 0;

const NO_FOLDER = 'no folder of the session with both commits';
const NO_TIME = 'the time was over';
// What the risk tier says of a folder that does not hold the change: another folder may.
const NOT_HERE = /^(?:unknown (?:base|head):|not a git repository:|repository not found:)/;

const tierFileOf = ({ dir, id }) => path.join(dir, 'audits', `${id}-tier.txt`);
const baseOf = ({ ledger, id }) => ledger.find((x) => x.kind === 'task' && x.task === id && x.base)?.base;

// The one delivered commit of the row; undefined with no value, more than one or a digest.
function commitOf(task) {
  const named = deliveredOf(task);
  return named.length === 1 && named[0].length <= 40 ? named[0] : undefined;
}

// A share is left out by its name, before any process or file call: Windows git never runs on one.
const isLocalFolder = (folder) => !/^(?:\/\/|\\\\)|\p{Cc}/u.test(folder) && readOr(false, () => fs.statSync(folder).isDirectory());

// One run of the risk tier in a folder: { text }, what the tier file would hold, or { why } it gave none, '' when the folder
// does not hold the change.
function runTier(folder, { base, commit, raise }, limit) {
  const script = fileURLToPath(new URL('../../tools/risk-tier/risk-tier.mjs', import.meta.url));
  const args = [script, '--repo', folder, '--base', base, '--head', commit, ...(raise ? ['--raise', 'high'] : [])];
  // It never fetches a missing commit from a remote, and never waits for a password.
  const env = { ...process.env, ...SAFE_ENV, GIT_TERMINAL_PROMPT: '0' };
  const run = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: limit, maxBuffer: 1 << 24, env });
  if (run.error?.code === 'ETIMEDOUT') return { why: NO_TIME };
  if (run.status !== 0) {
    const said = run.stderr?.split('\n')[0].trim() || (run.error?.code ?? run.signal ?? `exit ${run.status}`);
    return { why: NOT_HERE.test(said) ? '' : `the risk tier says ${shellWord(said.slice(0, 120))}` };
  }
  // A branch or a tag may be named like a short commit: the output counts only when it is about the delivered one.
  if (!/^TIER \w+ candidate (\w+)/.exec(run.stdout)?.[1].startsWith(commit)) return { why: '' };
  return { text: `${run.stdout}repo ${folder} base ${base}\n` };
}

// Writes a file that is not there yet. One that is there stands, and a write that fails half way leaves none.
function writeNew(file, text) {
  let fd;
  try {
    fd = fs.openSync(file, 'wx');
  } catch (err) {
    if (err.code === 'EEXIST') return;
    throw err;
  }
  try {
    try {
      fs.writeFileSync(fd, text);
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    readOr(undefined, () => fs.rmSync(file, { force: true }));
    throw err;
  }
}

// Writes the tier file from the first folder of the session where the risk tier of the commit can be computed. Answers
// what kept it from being written: nothing when it is there, or when the compliance step would reject the low it claims.
function writeTier(task) {
  const base = baseOf(task);
  if (!base) return 'no recorded base';
  const audits = path.join(task.dir, 'audits');
  const linked = () => there(audits) && isLinked(task.dir, 'audits');
  if (linked()) return 'audits/ is a link';
  const asked = { base, commit: commitOf(task), raise: reviewOf(task).tier === 'high' };
  let reason = '';
  for (const folder of task.session.gitFolders) {
    if (!isLocalFolder(folder)) continue;
    // A run that left nothing to write is kept by the session and not started again.
    const key = JSON.stringify([asked.base, asked.commit, asked.raise, folder]);
    let tried = task.kept.get(key);
    let limit;
    if (!tried) {
      limit = Math.ceil(TIER_LIMIT - spent);
      if (limit <= 0) return NO_TIME;
      const from = performance.now();
      tried = runTier(folder, asked, limit);
      spent += performance.now() - from;
    }
    // A low that the compliance step would reject is not written; it is judged again at the next Stop, with what is there then.
    const rejected = tried.text !== undefined && Boolean(tierOf(task.dir, task.id, rowText(task), task.ledger, tried.text).gap);
    // A run cut short by the time other runs took says nothing of its folder.
    const answered = tried.text === undefined ? tried.why !== NO_TIME || limit === TIER_LIMIT : rejected;
    if (limit && answered) task.kept.set(key, tried);
    if (rejected) return '';
    if (tried.text !== undefined) {
      if (linked()) return 'audits/ is a link';
      fs.mkdirSync(audits, { recursive: true });
      writeNew(tierFileOf(task), tried.text);
      // The other rules judge the tier with the file.
      delete factsOf(task).review;
      return '';
    }
    if (tried.why === NO_TIME || !reason) reason = tried.why;
  }
  return reason || NO_FOLDER;
}

function tierCommand(task) {
  const { refused, item, script } = commandPaths(task, '../../tools/risk-tier/risk-tier.mjs');
  if (refused) return refused;
  const base = baseOf(task) ?? '<base>';
  const raise = reviewOf(task).tier === 'high' ? ' --raise high' : '';
  return `run node '${script}' --repo <repo> --base ${base} --head ${commitOf(task)}${raise} and save its output in '${item}/audits/${task.id}-tier.txt' with one more line: repo <repo> base ${base}`;
}

function hasPanel(task) {
  const names = namesOf(task);
  const gated = (name) => proofOf(task, reportOfName(task, name));
  return (names.includes('panel') && gated('panel')) || names.filter((name) => name.startsWith('panel-') && isLensReport(name)).filter(gated).length >= 3;
}

// A task this session plainly closed through the shell and that is not already asked for after an edit of the board.
const claimedByShell = (task) => !task.edited && task.closedAt !== undefined;

export const RULES = [
  {
    name: 'lesson-file',
    serves: 'F02',
    due: (task) => lessonOf(task) !== undefined,
    missing: (task) => {
      const { noFolder, shown, found, unread } = lessonOf(task);
      if (noFolder) throw new Error('no lessons/ folder under the Kaizen root: set KAIZEN_ROOT to the Kaizen checkout');
      if (unread) throw unread;
      if (!found) return `the lesson file ${shown}`;
      // A file whose adoption does not stand is named by the rule below alone, whatever else it lacks.
      return !found.adoption && found.lacks && `${shown} ${found.lacks}`;
    },
    command: (task) => {
      const { shown, leaves } = lessonOf(task);
      return leaves ? 'record its lesson row again with a file that is inside lessons/' : `complete ${shown} as lessons/README.md says`;
    },
  },
  {
    name: 'lesson-probe',
    serves: 'F03',
    due: (task) => Boolean(lessonOf(task)?.found?.adoption),
    missing: (task) => {
      const { shown, found } = lessonOf(task);
      return `${shown} ${found.adoption}`;
    },
    command: (task) => `run its probe and control, then complete ${lessonOf(task).shown} as lessons/README.md says`,
  },
  {
    name: 'tdd-row',
    serves: 'F29',
    // The compliance step already leaves out the tasks that need no such row.
    due: (task) => task.gaps.some((gap) => gap.check === 'ledger' && gap.detail === 'no tdd row'),
    missing: () => 'the tdd row',
    command: tddCommand,
  },
  {
    name: 'board-start',
    serves: 'F26',
    scope: 'started',
    due: () => true,
    missing: ({ cols, cells }) => stateOf(cols, cells) === 'pending' && 'the row in progress',
    command: () => 'set its row to in progress, with the skill table-tasks',
  },
  {
    name: 'memory-search',
    serves: 'F59',
    due: () => true,
    missing: ({ session }) => !session.memoryReads.length && 'a memory search',
    command: () => 'call mem_search or mem_context for the item, or run the search command of tools/memory-fallback when the memory server is missing',
  },
  {
    name: 'docs-pair',
    serves: 'F65',
    // A delivery task, or the task that ended the last open row of a board that has delivered one.
    due: ({ id, ledger, states }) => isDelivery(ledger, id)
      || (states.every((state) => state === 'done' || state === 'dropped') && wasLastOpen(ledger, id)
        && ledger.some((x) => x.kind === 'task' && isDelivery(ledger, x.task))),
    missing: (task) => {
      const what = 'a technical.md with its business.md under docs/, changed since the task started';
      const latest = latestPairOf(task);
      if (latest === -Infinity) return what;
      // With no start known, a pair that is there is enough.
      const since = startOf(task.ledger, task.id);
      return since !== undefined && latest < since && `${what} at ${new Date(since).toISOString()}: the latest pair is of ${new Date(latest).toISOString()}`;
    },
    command: () => 'use the skill docs',
  },
  // Before the other rules of the audits: they read the file it writes.
  {
    name: 'tier-file',
    serves: 'F33',
    due: (task) => Boolean(commitOf(task)) && !readOr(false, () => there(tierFileOf(task))),
    missing: (task) => {
      const why = writeTier(task);
      // The tier says which reports the task needs, so what was computed without the file is computed again.
      if (!why) task.reread();
      return why && `the tier file audits/${shellWord(task.id)}-tier.txt, not written: ${why}`;
    },
    command: tierCommand,
  },
  {
    name: 'panel',
    serves: 'F36',
    due: (task) => reviewOf(task).tier === 'high',
    missing: (task) => {
      const id = shellWord(task.id);
      return !hasPanel(task) && `a panel report with a gate block: audits/${id}-panel.md, or three audits/${id}-panel-<lens>.md`;
    },
    command: (task) => `run the risk panel with the critic agent, as the skill requesting-code-review says, and save its report as audits/${shellWord(task.id)}-panel.md`,
  },
  {
    name: 'verdicts',
    serves: 'F37',
    due: (task) => firstReportsOf(task).some((rel) => {
      const gate = gateOf(task, rel);
      return gate?.status === 'FAIL' || gate?.blocking === 'yes';
    }),
    missing: (task) => !namesOf(task).some((name) => verdictRound(`${name}.md`) && hasFindings(task, reportOfName(task, name)))
      && `a verdicts file with a findings block: audits/${shellWord(task.id)}-verdicts-r<n>.md`,
    command: (task) => `send the findings to the finding-verifier agent, as the skill requesting-code-review says, and write audits/${shellWord(task.id)}-verdicts-r<n>.md with its findings block`,
  },
  {
    name: 'recheck',
    serves: 'F38',
    due: ({ id, ledger }) => ledger.some((x) => x.kind === 'correction' && x.task === id),
    missing: (task) => {
      const delivered = deliveredOf(task);
      const rechecked = namesOf(task).filter((name) => RECHECK.test(name)).some((name) => {
        const gate = proofOf(task, reportOfName(task, name));
        return gate && (!delivered.length || delivered.some((value) => sameWork(gate.candidate, value)));
      });
      const what = delivered.length ? `of the delivered ${delivered.join(' or ')}` : 'with a gate block';
      return !rechecked && `a recheck report ${what}: audits/${shellWord(task.id)}-recheck.md`;
    },
    command: (task) => `have the correction checked by the review-validator agent, as the skill requesting-code-review says, and save its report as audits/${shellWord(task.id)}-recheck.md`,
  },
  // The two rules of a close made through the shell. After tier-file, which says how many reports a task needs.
  {
    name: 'reports',
    serves: 'F41',
    scope: 'shell',
    due: claimedByShell,
    // The names a report may have are the business of the compliance check alone.
    missing: (task) => {
      const kinds = task.gaps.filter((gap) => gap.check === 'reports').map((gap) => /-(\w+)\.md$/.exec(gap.detail)[1]);
      return kinds.length > 0 && `the audit reports ${kinds.map((kind) => `audits/${shellWord(task.id)}-${kind}.md`).join(' and ')}`;
    },
    command: () => 'run the audits of its risk tier with the skill requesting-code-review and save each report under that name',
  },
  {
    name: 'memory-save',
    serves: 'F59',
    scope: 'shell',
    due: claimedByShell,
    missing: ({ session, closedAt }) => !(session.savedAt >= closedAt.place) && 'a memory save after the call that closed it',
    command: () => 'call mem_save, or the save of tools/memory-fallback when the memory server is missing',
  },
];

const ENTRY = 'close-check';

// The commands that move the folder. What brings it back (popd, `cd -`) names no folder the line does not already hold.
const MOVES = new Set(['cd', 'chdir', 'pushd', 'push-location', 'set-location', 'sl']);
const GIT_PROGRAM = /(?:^|[\\/])git(?:\.exe)?$/i;
// A bound for a line that names many folders, as each relative one is read from all those before it.
const MOST_FOLDERS = 32;

const shellOf = (tool) => (tool === 'PowerShell' ? 'powershell' : 'sh');
const slashed = (folder) => folder.replaceAll('\\', '/');

// The folder that a word of a command names, seen from another one; undefined when only the shell knows it.
function folderFrom(from, word, literal) {
  if (!literal) return undefined;
  let named = word.replace(/^~(?=$|[\\/])/, () => os.homedir());
  // Git Bash writes a drive as `/c/`.
  if (process.platform === 'win32') named = named.replace(/^\/([a-z])(?=\/|$)/i, (_, drive) => `${drive.toUpperCase()}:/`);
  return slashed(path.resolve(from, named));
}

// The words of a move that may name a folder: each one that is no option, the home folder for a bare move. PowerShell may
// write one as `-Path:<folder>`, and leaves the closing bracket of a `(cd x)` on it.
function targetsOf({ argv, literal, shell }) {
  if (argv.length === 1) return [{ word: os.homedir(), literal: true }];
  return argv.slice(1).flatMap((raw, i) => {
    let word = raw.replace(/^-(?:literal)?path:/i, '');
    if (word.startsWith('-') || (shell === 'cmd' && word.toLowerCase() === '/d')) return [];
    if (!/[({]/.test(word)) word = word.replace(/[)}]+$/, '');
    return [{ word, literal: literal?.[i + 1] !== false }];
  });
}

// The words of a command from its git on, when it runs one: also behind a wrapper the parser cannot look into.
function gitWords({ name, argv, unreadable }) {
  if (name === 'git') return argv;
  if (name !== 'rtk' && name !== 'winpty' && (!unreadable || name === 'wsl')) return undefined;
  const at = argv.findIndex((word) => GIT_PROGRAM.test(word));
  return at < 0 ? undefined : argv.slice(at);
}

// Adds to found the folders where one shell line may have run git. No shell runs here and the parser lists some commands out
// of the order they run in, so no move is followed: every folder a move of the line names is one more place, beside the
// folder of the call, and every git of the line takes all of them with its -C applied. One folder too many is allowed, one
// too few is not. A folder built at run time is skipped. `cmd //c "..."`, as Git Bash writes `/c`, is not read.
function addGitFolders(found, { command, tool }, start) {
  const places = new Set([start]);
  const gits = [];
  for (const c of parse(command, shellOf(tool)).commands) {
    if (c.wsl) continue;
    const words = gitWords(c);
    if (words) gits.push({ words, c });
    // PowerShell's `(cd x)` and `{cd x}` are read as plain words.
    if (!MOVES.has(c.name.replace(/^[({@]+/, ''))) continue;
    for (const { word, literal } of targetsOf(c)) {
      for (const from of [...places]) {
        const folder = folderFrom(from, word, literal);
        if (folder && places.size < MOST_FOLDERS) places.add(folder);
      }
    }
  }
  for (const { words, c } of gits) {
    const { dirs } = gitArgs(words);
    for (let folder of places) {
      for (const dir of dirs) folder = folderFrom(folder, dir, c.literal?.[c.argv.indexOf(dir)] !== false) ?? folder;
      found.add(folder);
    }
  }
}

// The folders where git ran, once each, in the order first seen.
function gitFoldersOf(runs, cwd) {
  const found = new Set();
  for (const run of runs) {
    // Only a line that names git is parsed, so that a long transcript stays cheap, and none so long that the hook could be
    // stopped before it refuses anything: a folder that was not read is not claimed.
    if (run.command.length > LONGEST || !/git/i.test(run.command)) continue;
    try {
      addGitFolders(found, run, slashed(path.resolve(run.cwd ?? cwd ?? '.')));
    } catch { /* a line that cannot be parsed adds nothing */ }
  }
  return [...found];
}

// Whether the line ran a search of the memory fallback: a node command, not a text that only names one, and not one right
// behind `||`, which may never have run.
function searchesMemory({ command, tool }) {
  // One too long to parse counts as a search: it may have run, and asking for another would be for nothing.
  if (command.length > LONGEST) return true;
  try {
    return parse(command, shellOf(tool)).commands.some(({ name, argv }, nth, all) => {
      const at = argv.findIndex((word, i) => i > 0 && !word.startsWith('-'));
      return all[nth - 1]?.op !== '||' && name === 'node' && at > 0 && /(?:^|[\\/])memory-fallback\.mjs$/.test(argv[at]) && argv[at + 1] === 'search';
    });
  } catch {
    return false;
  }
}

// The first word after a program that is no option; an option before it may have its value in the next word.
function verbOf(words) {
  let i = 0;
  while (words[i]?.startsWith('-')) i += words[i].includes('=') || words[i + 1] === 'save' ? 1 : 2;
  return words[i];
}

// PowerShell keeps what a command answers in a variable written before it, joined to it or not.
const KEPT = /^(?:\[[^\]\0]*\])?\$[\w:]+\0?\+?=\0?/;
const RUNNER = /(?:^|[\\/])(?:node|rtk|timeout)(?:\.exe)?$/i;

// The place of the last memory save of a call, on the scale of closedPlaces: the call, then the command in it; -1 with none. A
// save that may not have run still counts, as one that is missed asks for a second one; only one behind `||` stands before
// what it stands in for, and the last command of a call that failed saved nothing. call: { pos, failed }, and for a shell run
// also { command, tool, budget }. A run that the spent budget leaves unread answers -1: the saves are read before the closes,
// so no close is then read either, and nobody is asked for a save that was not looked at.
export function placeOfSave({ pos, failed, command, tool, budget }) {
  if (command === undefined) return failed ? -1 : pos;
  // Parsing a command of megabytes can outlast the hook, which then refuses nothing at all. One that long is not parsed
  // and counts as a save that may have run, as one the parser cannot read does.
  if (command.length > LONGEST) return failed ? -1 : pos + 1;
  if (budget && !budget.take(command.length)) return -1;
  let commands;
  try {
    ({ commands } = parse(command, shellOf(tool)));
  } catch {
    return failed ? -1 : pos + 1;
  }
  // The program by its name or path, behind a runner, or a variable of the shell in a call that names it.
  const saves = ({ argv }, nth) => {
    const words = tool === 'PowerShell' ? argv.join('\0').replace(KEPT, '').split('\0') : argv;
    const at = words.findIndex((word) => /(?:^|[\\/])(?:engram(?:\.exe)?|memory-fallback\.mjs)$|^\$\{?\w+\}?$/i.test(word));
    return (at === 0 || (at > 0 && RUNNER.test(words[0]))) && verbOf(words.slice(at + 1)) === 'save'
      && !(failed && nth === commands.length - 1);
  };
  const last = commands.findLastIndex(saves);
  if (last < 0) return -1;
  return pos + (last + (commands[last - 1]?.op === '||' ? -0.5 : 1)) / (commands.length + 1);
}

// A heredoc: the line that opens it, split around `<<`, its body and the closing word.
const HEREDOC = /^([^\r\n]*?)(?<!<)<<-?[ \t]*(['"]?)([A-Za-z_]\w*)(?!\w)\2([^\r\n]*)\r?\n[\s\S]*?^[ \t]*\3\r?$/gm;
// The command of a heredoc that copies its body, a write of it into a markdown file, and the name of the board.
const COPIES = /^[\s({]*(?:cat|tee)(?![\w-])/;
const INTO_NOTE = /(?:>>?|(?<![\w.-])tee(?:[ \t]+-a)?)[ \t]*(?:"[^"]*\.md"|'[^']*\.md'|[^\s"'<>|;&]+\.md)(?![\w.])/i;
const NAMES_BOARD = /(?<![\w.-])STATUS\.md(?![\w-]|\.\w)/i;
// The word `git` of a command that only reads.
const GIT_READER = /(?<![\w.-])git(?:\.exe)?(?=(?:[ \t]+(?:-[Cc][ \t]+(?:"[^"]*"|'[^']*'|[^\s"']+)|--[\w-]+(?:=[^\s"']*)?))*[ \t]+(?:diff|log|show|status|blame|grep)(?![\w-]))/g;

// What of a shell run may have written, to tell who closed a task. Taken out, as both often quote the board: the body that a
// heredoc copies into a markdown note, and the git of a command that only reads. A node script that names the board still
// counts.
export function writingText(command, tool) {
  const text = tool === 'PowerShell' ? command : command.replace(HEREDOC, (whole, head, quote, word, rest) => {
    // The command of the heredoc alone: what `&&`, `||` or `;` part from it is another one.
    const own = `${head.split(/&&|\|\||;/).at(-1)}${rest.split(/&&|\|\||;/)[0]}`;
    return COPIES.test(own) && INTO_NOTE.test(own) && !NAMES_BOARD.test(own) ? `${head}${rest}` : whole;
  });
  return text.replace(GIT_READER, 'cat');
}

// What the rules are told of the session, from what the hook kept of its own calls: shellRuns [{ command, cwd, tool }], the
// launches with their description and title, and the memory calls that answered, a shell one with its command. A shell line
// is parsed only when a rule reads what it takes.
export function sessionFacts({ skillsUsed, shellRuns, startedAt, launches, memoryAnswers, savedAt, cwd }) {
  let reads;
  let folders;
  return {
    skillsUsed,
    shellRuns,
    startedAt,
    savedAt,
    workerStarts: launches.flatMap(({ texts, at }) => {
      const tag = texts.filter((text) => typeof text === 'string').map(parseTag).find(({ task }) => task !== 'untagged');
      return tag ? [{ id: tag.task, at }] : [];
    }),
    get memoryReads() {
      reads ??= memoryAnswers.filter((call) => call.command === undefined || searchesMemory(call)).map(({ tool, at }) => ({ tool, at }));
      return reads;
    },
    get gitFolders() {
      folders ??= gitFoldersOf(shellRuns, cwd);
      return folders;
    },
  };
}

const idOf = (cols, row) => boardId(row[cols.task] ?? '');
const stateOf = (cols, row) => plain(row[cols.state] ?? '').replace(/[^A-Za-z]/g, '').toLowerCase();

// The ids the board of an item holds. An item that was not judged comes with no board, and its ids still count.
function idsOn(item) {
  try {
    const cols = item.cols ?? findColumns(fs.readFileSync(path.join(item.dir, 'STATUS.md'), 'utf8'));
    return new Set(cols?.rows.map((row) => idOf(cols, row)));
  } catch {
    return new Set();
  }
}

// The facts of one task. The row is its done one when it has one.
function taskOf({ dir, name, cols, ledger, closedAt, edited }, id, session, closed, kept) {
  const rows = cols.rows.filter((row) => idOf(cols, row) === id);
  const cells = rows.find((row) => stateOf(cols, row) === 'done') ?? rows[0];
  let gaps;
  return {
    id, dir, name, cells, cols, ledger, session, kept,
    closedAt: closedAt?.get(id), edited: Boolean(edited?.has(id)),
    reread: () => { gaps = undefined; },
    states: cols.rows.map((row) => stateOf(cols, row)),
    // Read only when a rule asks: it is computed from the files of the item.
    get gaps() {
      return closed || closedAt?.has(id) ? (gaps ??= taskGaps(dir, id, cols.validator >= 0 ? cells[cols.validator] ?? '' : '', cells.join(' '), ledger, null)) : undefined;
    },
  };
}

const printable = (text) => text.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ');
// A thrown value may be anything at all.
function whyOf(err) {
  try {
    return err instanceof Error ? errorText(err) : String(err);
  } catch {
    return 'a value that cannot be printed';
  }
}

// items: the items of the session, { dir, name }, those that were judged also with cols, ledger and closed (the ids this
// session closed). refusing: false on a Stop that cannot refuse, where an enforce rule prints its line and records nothing.
// Returns { refusals, refused, lines }: the lines of the refusal, the { dir, id, rule } of each of them, one line for each
// rule that failed, and one when decision lines could not be written. It throws when the modes cannot be read.
export function askRules({ rules = RULES, items, session, sessionId = '', refusing = true, modes = hookRules(ENTRY) }) {
  const refusals = [];
  const refused = [];
  const failures = new Map();
  const state = `${ENTRY}-${sessionId}`;
  let stateLost = false;
  let unwritten;
  let stuck;
  // What a rule keeps for the next Stops, in the state of the session. A state that fails keeps nothing and is not asked again.
  let entries;
  let forgetful = false;
  const onState = (change) => {
    if (forgetful || stateLost) return undefined;
    try {
      return withState(state, change);
    } catch {
      forgetful = true;
      return undefined;
    }
  };
  const kept = {
    get: (key) => (entries ??= onState((now) => now.kept ?? {}) ?? {})[key],
    set: (key, value) => {
      if (entries) entries[key] = value;
      onState((now) => { now.kept = { ...now.kept, [key]: value }; });
    },
  };
  // A tag names no item, so an id that two boards hold names no task.
  const held = items.map(idsOn);
  const launched = [...new Set(session.workerStarts.map((start) => start.id))];
  items.forEach((item, at) => {
    if (!item.cols) return;
    const scopes = {
      closed: item.closed,
      shell: [...item.closedAt?.keys() ?? []],
      started: launched.filter((id) => held[at].has(id) && held.filter((ids) => ids.has(id)).length === 1),
    };
    for (const id of new Set([...scopes.closed, ...scopes.shell, ...scopes.started])) {
      const task = taskOf(item, id, session, scopes.closed.includes(id), kept);
      const where = `${shellWord(id)} in ${shellWord(item.name)}`;
      for (const rule of rules) {
        let found;
        try {
          const scope = rule.scope ?? 'closed';
          if (!Object.hasOwn(scopes, scope)) throw new Error(`unknown scope ${scope}`);
          if (!scopes[scope].includes(id) || !rule.due(task)) continue;
          const what = rule.missing(task);
          if (!what) continue;
          const enforced = modes.modeOf(rule.name) === 'enforce';
          const reason = printable(`${rule.serves} of ${where} missing: ${what}`);
          found = { reason, refusal: enforced ? printable(`task-close-check: ${reason}: ${rule.command(task)}`) : undefined };
        } catch (err) {
          const failure = failures.get(rule);
          if (failure) failure.others += 1;
          else failures.set(rule, { where, why: whyOf(err), others: 0 });
          continue;
        }
        if (found.refusal) {
          refusals.push(found.refusal);
          refused.push({ dir: item.dir, id, rule: rule.name });
          if (!refusing) continue;
        }
        // A state that failed once would make every other line wait for its lock again.
        if (stateLost) continue;
        const key = JSON.stringify([sessionId, item.name, id, rule.name]);
        const notWritten = (err) => { unwritten ??= `task-close-check: close rules: decision lines of this Stop were not written, first that of ${where}: ${whyOf(err)}`; };
        // Marked before the line is written: a state that cannot be saved then gives no line, not the same one at every Stop.
        try {
          const fresh = withState(state, ({ hits }) => {
            if (Object.hasOwn(hits, key)) return false;
            hits[key] = 1;
            return true;
          });
          if (!fresh) continue;
        } catch (err) {
          stateLost = true;
          notWritten(err);
          continue;
        }
        try {
          logDecision({ guard: ENTRY, rule: rule.name, verdict: found.refusal ? 'deny' : 'would-deny', reason: found.reason, session: sessionId, item: item.name, task: id, serves: rule.serves, ...(rule.scope === 'shell' && { line: task.closedAt.line, minutes: task.closedAt.minutes }) });
        } catch (err) {
          notWritten(err);
          try {
            withState(state, ({ hits }) => { delete hits[key]; });
          } catch {
            stateLost = true;
            stuck = where;
          }
        }
      }
    }
  });
  const lines = [
    ...(modes.unknown.length ? [`task-close-check: guards.json names no rule of ${ENTRY}: ${modes.unknown.map(shellWord).join(', ')}; ignored`] : []),
    ...[...failures].map(([rule, { where, why, others }]) => `task-close-check: close rule ${rule.name} failed for ${where}${others ? ` and ${others} other task${others > 1 ? 's' : ''}` : ''}: ${why}`),
    ...(unwritten ? [`${unwritten}${stuck ? `; the mark of ${stuck} could not be taken back, so its decision will not be written later` : ''}`] : []),
  ];
  return { refusals, refused, lines: lines.map(printable) };
}
