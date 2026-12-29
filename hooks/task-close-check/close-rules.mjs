// The close rules: the proofs a session that closes a task must leave. The close hook asks them at every Stop with askRules.
// RULES is the table, one entry for each proof: { name, serves, scope?, due(task), missing(task), command(task) }.
//   name     the rule, also listed under close-check in ../lib/hook-rules.json
//   serves   the id of the function the rule serves, as F29
//   scope    'closed' (default): the tasks this session closed, inside the metrics baseline. 'started': the tasks this session
//            launched a tagged worker for, whatever their state and the baseline.
//   due      whether the rule applies to the task
//   missing  a falsy value when the proof is there, else the text of what is missing
//   command  the command or skill that leaves the proof
// The task a rule gets: { id, dir, name, cells, cols, ledger, states, session, gaps }: the cells of its board row and the
// columns of the board, the ledger rows of the item, the states of all rows, and for a task this session closed its compliance
// gaps. session: { skillsUsed, shellRuns, startedAt, workerStarts: [{ id, at }], memoryReads: [{ tool, at }], gitFolders }.
// A missing proof is one line in the decision log (guard close-check), once per session, item, task and rule; in enforce mode
// it is also a refusal, which comes back at every Stop while the proof is missing.
import fs from 'node:fs';
import path from 'node:path';
import { findColumns, plain } from '../lib/board-rows.mjs';
import { hookRules, logDecision, withState } from '../lib/guard-core.mjs';
import { errorText, shellWord, taskGaps } from '../../tools/compliance/compliance.mjs';
import { boardId } from '../../tools/metrics/baseline.mjs';

export const RULES = [];
const ENTRY = 'close-check';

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

// items: the items of the session, { dir, name }, those that were judged also with cols, ledger and closed (the ids this
// session closed). refusing: false on a Stop that cannot refuse, where an enforce rule prints its line and records nothing.
// Returns { refusals, lines }: the lines of the refusal, and one line for each failure of a rule or of the log. It throws
// when the modes cannot be read.
export function askRules({ rules = RULES, items, session, sessionId = '', refusing = true, modes = hookRules(ENTRY) }) {
  const refusals = [];
  const lines = new Map();
  const say = (key, line) => { if (!lines.has(key)) lines.set(key, line); };
  if (modes.unknown.length) say('unknown', `task-close-check: guards.json names no rule of ${ENTRY}: ${modes.unknown.map(shellWord).join(', ')}; ignored`);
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
      for (const rule of rules) {
        if (!scopes[rule.scope ?? 'closed'].includes(id)) continue;
        let found;
        try {
          if (!rule.due(task)) continue;
          const what = rule.missing(task);
          if (!what) continue;
          const enforced = modes.modeOf(rule.name) === 'enforce';
          const reason = `${rule.serves} of ${shellWord(id)} in ${shellWord(item.name)} missing: ${what}`;
          found = { enforced, reason, command: enforced ? rule.command(task) : undefined };
        } catch (err) {
          say(`rule ${rule.name}`, `task-close-check: close rule ${rule.name} failed: ${errorText(err)}`);
          continue;
        }
        if (found.enforced) {
          refusals.push(`task-close-check: ${found.reason}: ${found.command}`);
          if (!refusing) continue;
        }
        try {
          const key = JSON.stringify([item.dir, id, rule.name]);
          // Marked after the line is written, so that a line that could not be written is written at a later Stop.
          withState(`${ENTRY}-${sessionId}`, (state) => {
            if (Object.hasOwn(state.hits, key)) return;
            logDecision({ guard: ENTRY, rule: rule.name, verdict: found.enforced ? 'deny' : 'would-deny', reason: found.reason, session: sessionId, item: item.name, task: id, serves: rule.serves });
            state.hits[key] = 1;
          });
        } catch (err) {
          say('log', `task-close-check: close rules: a decision line was not written: ${errorText(err)}`);
        }
      }
    }
  });
  return { refusals, lines: [...lines.values()] };
}
