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
// ran, a path a shell would read or a secret. A value from outside, a name or a path, goes through shellWord first. All that is done here for a
// rule is to turn line ends and other control characters into a blank.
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
import { findColumns, plain } from '../lib/board-rows.mjs';
import { hookRules, logDecision, withState } from '../lib/guard-core.mjs';
import { gitArgs, parse } from '../lib/shell-parse.mjs';
import { errorText, shellWord, taskGaps } from '../../tools/compliance/compliance.mjs';
import { boardId } from '../../tools/metrics/baseline.mjs';
import { parseTag } from '../../tools/metrics/session.mjs';

export const RULES = [];
const ENTRY = 'close-check';

// The commands that move the folder, and those that go back to the one before.
const MOVES = new Set(['cd', 'chdir', 'pushd', 'push-location', 'set-location', 'sl']);
const BACK = new Set(['popd', 'pop-location']);
const GIT_PROGRAM = /(?:^|[\\/])git(?:\.exe)?$/i;
// A bound for a line with many moves that may not hold, each of which can double the folders kept: the newest ones stay.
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

// The word a move names: its first one that is no option. PowerShell may write it as `-Path:<folder>`.
function targetOf({ argv, literal }) {
  for (let i = 1; i < argv.length; i++) {
    const word = argv[i].replace(/^-(?:literal)?path:/i, '');
    if (word === '-' || !word.startsWith('-')) return { word, literal: literal?.[i] !== false };
  }
  return undefined;
}

// Adds to found the folders where one shell line ran git: the folder of the call, moved by every cd before the git word and
// then by each -C of it. No shell runs here, so where a move may or may not hold (a group, a wrapper, a condition) both
// folders are kept: one too many is allowed, one too few is not. A folder built at run time is skipped, and what follows is
// read from the one known before.
function addGitFolders(found, { command, tool }, start) {
  const seen = new Set([start]);
  const stack = [];
  let here = [start];
  let before = '';
  // The folders of the shell while a group, a pipeline or a wrapper moves on its own.
  let outer;
  for (const c of parse(command, shellOf(tool)).commands) {
    if (outer && !c.sub) [here, outer] = [outer, undefined];
    const certain = !c.sub && !c.keywords?.length && !['&&', '||'].includes(before) && !['||', '|', '&'].includes(c.op);
    before = c.op;
    if (c.wsl) continue;
    const move = (to) => {
      for (const folder of to) seen.add(folder);
      if (c.sub) outer ??= here;
      here = (certain ? to : [...new Set([...here, ...to])]).slice(-MOST_FOLDERS);
    };
    if (BACK.has(c.name)) {
      if (stack.length) move(stack.pop());
    } else if (MOVES.has(c.name)) {
      const pushes = c.name.startsWith('push');
      if (pushes) stack.push(here);
      const target = targetOf(c);
      let to = [];
      if (!target) to = pushes ? [] : [slashed(os.homedir())];
      else if (target.word === '-') to = [...seen];
      else to = here.map((from) => folderFrom(from, target.word, target.literal)).filter(Boolean);
      if (to.length) move(to);
    } else {
      // A wrapper the parser cannot look into (sudo, timeout, rtk) still shows its words.
      const at = c.name === 'git' ? 0 : c.name === 'rtk' || (c.unreadable && c.name !== 'wsl') ? c.argv.findIndex((word) => GIT_PROGRAM.test(word)) : -1;
      if (at < 0) continue;
      const { dirs } = gitArgs(c.argv.slice(at));
      // A PowerShell group is listed after the line it stands in, so it may have run in any folder of the line.
      for (let folder of c.grouped ? seen : here) {
        for (const dir of dirs) folder = folderFrom(folder, dir, c.literal?.[c.argv.indexOf(dir)] !== false) ?? folder;
        found.add(folder);
      }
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
// Returns { refusals, lines }: the lines of the refusal, one line for each rule that failed, and one when decision lines
// could not be written. It throws when the modes cannot be read.
export function askRules({ rules = RULES, items, session, sessionId = '', refusing = true, modes = hookRules(ENTRY) }) {
  const refusals = [];
  const failures = new Map();
  const state = `${ENTRY}-${sessionId}`;
  let stateLost = false;
  let unwritten;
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
          if (!refusing) continue;
        }
        // A state that failed once would make every other line wait for its lock again.
        if (stateLost) continue;
        const key = JSON.stringify([item.name, id, rule.name]);
        const notWritten = (err) => { unwritten ??= `task-close-check: close rules: decision lines of this Stop were not written, first that of ${where}: ${whyOf(err)}`; };
        // Marked before the line is written: a state that cannot be saved then gives no line, not the same one at every Stop.
        try {
          if (!withState(state, ({ hits }) => !Object.hasOwn(hits, key) && (hits[key] = 1) === 1)) continue;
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
          }
        }
      }
    }
  });
  const lines = [
    ...(modes.unknown.length ? [`task-close-check: guards.json names no rule of ${ENTRY}: ${modes.unknown.map(shellWord).join(', ')}; ignored`] : []),
    ...[...failures].map(([rule, { where, why, others }]) => `task-close-check: close rule ${rule.name} failed for ${where}${others ? ` and ${others} other task${others > 1 ? 's' : ''}` : ''}: ${why}`),
    ...(unwritten ? [unwritten] : []),
  ];
  return { refusals, lines: lines.map(printable) };
}
