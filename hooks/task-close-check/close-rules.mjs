// The close rules: the proofs a session that closes a task must leave. The close hook asks them at every Stop with askRules.
// RULES is the table, one entry for each proof: { name, serves, scope?, due(task), missing(task), command(task) }.
//   name     the rule, also listed under close-check in ../lib/hook-rules.json
//   serves   the id of the function the rule serves, as F29
//   scope    'closed' (default): the tasks this session closed, inside the metrics baseline. 'started': the tasks this session
//            launched a tagged worker for, whatever their state and the baseline.
//   due      whether the rule applies to the task
//   missing  a falsy value when the proof is there, else the text of what is missing
//   command  the command or skill that leaves the proof
// What missing and command answer is printed, and that of missing logged too: fixed text plus ids, never a command the session
// ran, a path a shell would read or a secret. A value from outside, a name or a path, goes through shellWord first. All that
// is done here for a rule is to turn line ends and other control characters into a blank.
// The task a rule gets: { id, dir, name, cells, cols, ledger, states, session, gaps }: the cells of its board row and the
// columns of the board, the ledger rows of the item, the states of all rows, and for a task this session closed its compliance
// gaps. session (see sessionFacts) holds only what this session did, with no call copied from another one: { skillsUsed,
// shellRuns, startedAt, workerStarts: [{ id, at }], memoryReads: [{ tool, at }], gitFolders }. A folder where git ran inside
// WSL (`wsl ... --exec git`) is not in gitFolders.
// A missing proof is one line in the decision log (guard close-check), once per session, item, task and rule; in enforce mode
// it is also a refusal, which comes back at every Stop while the proof is missing.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findColumns, plain } from '../lib/board-rows.mjs';
import { hookRules, logDecision, withState } from '../lib/guard-core.mjs';
import { gitArgs, parse } from '../lib/shell-parse.mjs';
import { errorText, shellWord, taskGaps } from '../../tools/compliance/compliance.mjs';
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

// The command that records the tdd row, built and quoted as the metrics rule builds its commands.
function tddCommand({ id, dir }) {
  try {
    normalize('close', { task: id });
  } catch {
    return 'no task id the ledger accepts: fix the id in its Task cell first';
  }
  const [item, script] = [dir, fileURLToPath(new URL('../../tools/metrics/metrics.mjs', import.meta.url))].map((p) => p.split(path.sep).join('/'));
  const unsafe = [item, script].find((p) => shellWord(p) !== p);
  if (unsafe) return `no command is printed, first fix the folder name in ${shellWord(unsafe)}, which holds a character a shell reads`;
  return `run node '${script}' record '${item}' tdd task='${id}' red=<yes|no> green=<yes|no> tests_added=<n>`;
}

// The task types whose delivery needs documents, and the documents, as the skill docs names them.
const DELIVERY_TYPES = ['product feature', 'migration'];
const DOCUMENTS = ['technical.md', 'business.md'];

// When each delivery task of the ledger began: the time of its first task row.
function deliveryStarts(ledger) {
  const starts = new Map();
  for (const x of ledger) {
    if (x.kind === 'task' && DELIVERY_TYPES.includes(x.type) && !starts.has(x.task)) starts.set(x.task, Date.parse(x.time));
  }
  return starts;
}

// Whether the folder, or one at any depth in it, holds both documents, each changed since then. A link is listed as neither
// a folder nor a file, so none is followed.
function holdsDocuments(folder, since) {
  const entries = fs.readdirSync(folder, { withFileTypes: true });
  return DOCUMENTS.every((name) => entries.some((e) => e.name === name && e.isFile() && fs.statSync(path.join(folder, name)).mtimeMs >= since))
    || entries.some((e) => e.isDirectory() && holdsDocuments(path.join(folder, e.name), since));
}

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
    due: ({ id, ledger, states }) => {
      const starts = deliveryStarts(ledger);
      return starts.has(id) || (starts.size > 0 && states.every((state) => state === 'done' || state === 'dropped'));
    },
    missing: ({ id, dir, ledger }) => {
      const starts = deliveryStarts(ledger);
      // The task that ended the board without a delivery of its own answers for the latest one.
      const since = starts.get(id) ?? Math.max(...starts.values());
      const docs = fs.readdirSync(dir, { withFileTypes: true }).some((e) => e.name === 'docs' && e.isDirectory());
      return !(docs && holdsDocuments(path.join(dir, 'docs'), since)) && 'a technical.md with its business.md under docs/, changed since the task started';
    },
    command: () => 'use the skill docs',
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
    // Only a line that names git is parsed, so that a long transcript stays cheap.
    if (!/git/i.test(run.command)) continue;
    try {
      addGitFolders(found, run, slashed(path.resolve(run.cwd ?? cwd ?? '.')));
    } catch { /* a line that cannot be parsed adds nothing */ }
  }
  return [...found];
}

// Whether the line ran a search of the memory fallback: a node command, not a text that only names one.
function searchesMemory({ command, tool }) {
  try {
    return parse(command, shellOf(tool)).commands.some(({ name, argv }) => {
      const at = argv.findIndex((word, i) => i > 0 && !word.startsWith('-'));
      return name === 'node' && at > 0 && /(?:^|[\\/])memory-fallback\.mjs$/.test(argv[at]) && argv[at + 1] === 'search';
    });
  } catch {
    return false;
  }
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
export function sessionFacts({ skillsUsed, shellRuns, startedAt, launches, memoryAnswers, cwd }) {
  let reads;
  let folders;
  return {
    skillsUsed,
    shellRuns,
    startedAt,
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
function taskOf({ dir, name, cols, ledger }, id, session, closed) {
  const rows = cols.rows.filter((row) => idOf(cols, row) === id);
  const cells = rows.find((row) => stateOf(cols, row) === 'done') ?? rows[0];
  let gaps;
  return {
    id, dir, name, cells, cols, ledger, session,
    states: cols.rows.map((row) => stateOf(cols, row)),
    // Read only when a rule asks: it is computed from the files of the item.
    get gaps() {
      return closed ? (gaps ??= taskGaps(dir, id, cols.validator >= 0 ? cells[cols.validator] ?? '' : '', cells.join(' '), ledger, null)) : undefined;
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
  // A tag names no item, so an id that two boards hold names no task.
  const held = items.map(idsOn);
  const launched = [...new Set(session.workerStarts.map((start) => start.id))];
  items.forEach((item, at) => {
    if (!item.cols) return;
    const scopes = {
      closed: item.closed,
      started: launched.filter((id) => held[at].has(id) && held.filter((ids) => ids.has(id)).length === 1),
    };
    for (const id of new Set([...scopes.closed, ...scopes.started])) {
      const task = taskOf(item, id, session, scopes.closed.includes(id));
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
          logDecision({ guard: ENTRY, rule: rule.name, verdict: found.refusal ? 'deny' : 'would-deny', reason: found.reason, session: sessionId, item: item.name, task: id, serves: rule.serves });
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
