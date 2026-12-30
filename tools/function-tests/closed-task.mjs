// A made-up item whose tasks were closed by the session that stops, with every row and proof the close hook asks for. Each
// option of a task takes one piece out or changes it, so that the function cases of the close have one thing to say.
import fs from 'node:fs';
import path from 'node:path';

const SESSION = 'function-case-session';
export const ITEM = '999 - Example';
// The digest of work that is not committed, for which no tier file is asked.
const DELIVERED = 'a1'.repeat(32);

export const itemsRoot = (s) => path.join(s.home, 'items');
export const itemFile = (s, name) => path.join(itemsRoot(s), ITEM, name);

const pad = (n) => String(n).padStart(2, '0');
const dateOf = (now, ahead = 0) => {
  const d = new Date(now);
  d.setDate(d.getDate() + ahead);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();

const row = (id, state, updated) => `| ${id} Add the total | ${state} | \`node check.mjs\` | delivered: ${DELIVERED} | ${updated} |`;
const REPORT = ['```kaizen-gate', 'status: PASS', 'blocking: no', 'blockers: none', `candidate: ${DELIVERED}`, 'suggested_next: close the task', '```', ''].join('\n');

const jsonl = (rows) => rows.map((x) => `${JSON.stringify(x)}\n`).join('');
const used = (name, input, id) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
const answered = (id) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });
const called = (name, id) => [used(name, { query: 'total', title: 'total' }, id), answered(id)];

// The ledger rows of a task, in the order of the work. without: the kinds left out; `estimate` leaves it out of the task row.
function rowsOf({ id, without, lesson, measure, extra, doneRows }) {
  const estimate = { activeMs: null, wallMs: 3_600_000, tokens: null, costUsd: null };
  const all = [
    ['task', 50, { type: 'tool', risk: 'normal', ...(without.includes('estimate') ? {} : { estimate }) }],
    ['tdd', 40, { red: 'yes', green: 'yes', tests_added: 1 }],
    ['audit', 30, { round: 1, auditor: 'codex', reported: 0, unique: 0, confirmed: 0, refuted: 0, unproven: 0 }],
    ['codex', 30, { round: 1, log: 'codex.log', tokens: 1000 }],
    ['lesson', 20, { note: lesson }],
    ...extra.map(([kind, fields]) => [kind, 20, fields]),
    ['close', 10, {}],
    ['measure', 5, {
      wallMs: 1, activeMs: 1, tokens: 1, costUsd: 1, validatorTokens: 1, validatorCostUsd: 1, codexTokens: 1, rounds: 1,
      reported: 0, confirmed: 0, sessions: 1, missingSessions: 0, doneRows, reasons: {}, ...measure,
    }],
  ];
  return all.filter(([kind]) => !without.includes(kind)).map(([kind, minutes, fields]) => ({ kind, time: ago(minutes), task: id, ...fields }));
}

// Writes the item and the transcript, and gives the input of the Stop.
// tasks: [{ id, state, updated, edited, without, lesson, measure, extra }]. edited: false when the session never touched the
// row. measure: fields of the measure row. extra: more ledger rows, [kind, fields].
// baseline: the item holds its done tasks as done before the start of the metrics rule.
export function closedTask(s, { tasks = [{}], baseline = false } = {}) {
  const board = ['# Board', '', '| Task | State | Validator | Detail | Updated |', '| --- | --- | --- | --- | --- |'];
  const ledger = [{ kind: 'session', time: ago(50), id: SESSION }];
  const edits = [];
  const done = {};
  const now = new Date(); // read once: midnight may pass between two readings
  for (const { id = 'X1', state = 'done', updated = dateOf(now), edited = true, without = [], lesson = 'none', measure = {}, extra = [] } of tasks) {
    const mine = row(id, state, updated);
    // The Stop writes the close of a done row dated today that has none. A second row dated tomorrow keeps one of the two
    // dated today when midnight passes before the Stop.
    const rows = [mine, ...(state === 'done' && updated === dateOf(now) && without.includes('close') ? [row(id, state, dateOf(now, 1))] : [])];
    board.push(...rows);
    if (state === 'done') done[id] = rows.length;
    ledger.push(...rowsOf({ id, without, lesson, measure, extra, doneRows: rows.length }));
    // Relative to the repository: a part of the temp folder named like a task would make the edit name that task.
    if (edited) edits.push(used('Edit', { file_path: path.relative(s.repo, itemFile(s, 'STATUS.md')), old_string: row(id, 'pending', updated), new_string: mine }));
    for (const kind of ['validator', 'codex']) s.write(itemFile(s, path.join('audits', `${id}-${kind}.md`)), REPORT);
  }
  if (baseline) {
    const held = { since: ago(0), done, open: {}, reopened: {} };
    s.write(itemFile(s, path.join('metrics', 'gate-baseline.json')), JSON.stringify(held));
    ledger.push({ kind: 'baseline', time: held.since, ...held });
  }
  s.write(itemFile(s, 'STATUS.md'), [...board, ''].join('\n'));
  s.write(itemFile(s, path.join('metrics', 'ledger.jsonl')), jsonl(ledger));
  // A measure refuses a Claude home with no projects folder. With no transcript of the session in it, it writes its row
  // and gives each value it cannot take its reason.
  fs.mkdirSync(path.join(s.home, '.claude', 'projects'), { recursive: true });
  const transcript = path.join(s.home, 'session', `${SESSION}.jsonl`);
  s.write(transcript, jsonl([
    { type: 'user', timestamp: ago(60), message: { role: 'user', content: 'Add the total.' } },
    ...edits,
    ...['verification-before-completion', 'table-tasks', 'docs'].map((skill) => used('Skill', { skill })),
    ...called('mcp__engram__mem_search', 'toolu_search'),
    ...called('mcp__engram__mem_save', 'toolu_save'),
  ]));
  return { hook_event_name: 'Stop', session_id: SESSION, cwd: s.repo, transcript_path: transcript, stop_hook_active: false };
}
