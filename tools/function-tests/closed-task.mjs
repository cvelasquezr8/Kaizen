// A made-up item whose tasks were closed by the session that stops, with every row and proof the close hook asks for. Each
// option of a task takes one piece out or changes it, so that the function cases of the close have one thing to say. Both
// sets of those cases share it, with the shape of a case and what counts as something said.
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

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

const row = (id, state, updated, delivered) => `| ${id} Add the total | ${state} | \`node check.mjs\` | delivered: ${delivered} | ${updated} |`;
const report = (status, candidate) => {
  const failed = status === 'FAIL';
  return ['```kaizen-gate', `status: ${status}`, `blocking: ${failed ? 'yes' : 'no'}`, `blockers: ${failed ? 'N1' : 'none'}`,
    `candidate: ${candidate}`, 'suggested_next: close the task', '```', ''].join('\n');
};

const jsonl = (rows) => rows.map((x) => `${JSON.stringify(x)}\n`).join('');
const used = (name, input, id) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
const answered = (id) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });
const called = (name, id) => [used(name, { query: 'total', title: 'total' }, id), answered(id)];

// The ledger rows of a task, in the order of the work. without: the kinds left out; `estimate` leaves it out of the task row.
function rowsOf({ id, type, risk, base, without, lesson, measure, extra, doneRows }) {
  const estimate = { activeMs: null, wallMs: 3_600_000, tokens: null, costUsd: null };
  const all = [
    ['task', 50, { type, risk, ...(base ? { base } : {}), ...(without.includes('estimate') ? {} : { estimate }) }],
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
// tasks: [{ id, state, updated, edited, without, lesson, measure, extra, type, risk, base, delivered, reports }]. edited:
// false when the session never touched the row. measure: fields of the measure row. extra: more ledger rows, [kind, fields].
// base: the base commit of the task row. reports: the status of each report written, by kind.
// baseline: the item holds its done tasks as done before the start of the metrics rule.
// own: false when the item is the work of another session. searched: false when the session never searched the memory.
// launched: the task of a worker the session launched. ran: a shell command the session ran in the scratch repository.
export function closedTask(s, { tasks = [{}], baseline = false, own = true, searched = true, launched, ran } = {}) {
  const board = ['# Board', '', '| Task | State | Validator | Detail | Updated |', '| --- | --- | --- | --- | --- |'];
  const ledger = [{ kind: 'session', time: ago(50), id: own ? SESSION : 'another-session' }];
  const edits = [];
  const done = {};
  const now = new Date(); // read once: midnight may pass between two readings
  for (const {
    id = 'X1', state = 'done', updated = dateOf(now), edited = true, without = [], lesson = 'none', measure = {}, extra = [],
    type = 'tool', risk = 'normal', base, delivered = DELIVERED, reports = { validator: 'PASS', codex: 'PASS' },
  } of tasks) {
    const mine = row(id, state, updated, delivered);
    // The Stop writes the close of a done row dated today that has none. A second row dated tomorrow keeps one of the two
    // dated today when midnight passes before the Stop.
    const rows = [mine, ...(state === 'done' && updated === dateOf(now) && without.includes('close') ? [row(id, state, dateOf(now, 1), delivered)] : [])];
    board.push(...rows);
    if (state === 'done') done[id] = rows.length;
    ledger.push(...rowsOf({ id, type, risk, base, without, lesson, measure, extra, doneRows: rows.length }));
    // Relative to the repository: a part of the temp folder named like a task would make the edit name that task.
    if (edited) edits.push(used('Edit', { file_path: path.relative(s.repo, itemFile(s, 'STATUS.md')), old_string: row(id, 'pending', updated, delivered), new_string: mine }));
    for (const [kind, status] of Object.entries(reports)) s.write(itemFile(s, path.join('audits', `${id}-${kind}.md`)), report(status, delivered));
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
    ...(launched ? [used('Agent', { description: `[${launched}] Add the total`, subagent_type: 'worker' }, 'toolu_launch'), answered('toolu_launch')] : []),
    ...(ran ? [{ ...used('Bash', { command: ran }, 'toolu_ran'), cwd: s.repo }, answered('toolu_ran')] : []),
    ...['verification-before-completion', 'table-tasks', 'docs'].map((skill) => used('Skill', { skill })),
    ...(searched ? called('mcp__engram__mem_search', 'toolu_search') : []),
    ...called('mcp__engram__mem_save', 'toolu_save'),
  ]));
  return { hook_event_name: 'Stop', session_id: SESSION, cwd: s.repo, transcript_path: transcript, stop_hook_active: false };
}

// A measure takes about a second here; the case has a minute, and what comes before the wait takes some seconds of it.
const MEASURE_LIMIT_MS = 50_000;

export const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
export const complianceOf = (s) => lines(path.join(s.guardHome, 'logs', 'compliance.jsonl'));
export const stderrOf = (r) => r.hooks.map((hook) => hook.stderr).join('\n');

// Anything said: a line of a log, a refusal, a reminder on stdout, or any text on stderr, as of a step of the hook that did
// not run.
export const noisy = (r, s, allowed = () => false) => r.guardLog.length > 0 || complianceOf(s).some((line) => !allowed(line))
  || r.hooks.some((hook) => hook.exit !== 0 || hook.stdout !== '' || hook.stderr !== '');

export const markers = (s) => path.join(s.guardHome, 'state', 'self-measure');
// Whether every measure the hook started says that it ended, or how; true when it started none.
export const ended = (s, how = '"end":') => !fs.existsSync(markers(s))
  || fs.readdirSync(markers(s)).every((name) => fs.readFileSync(path.join(markers(s), name), 'utf8').includes(how));

// A measure the hook starts outlives the Stop, and is marked before the hook ends. Every case waits for it, so that no
// process stays and none writes into the folder of the case after it is gone. One that outlasts the wait fails the case,
// whatever it is about; the measure then ends by its own limit.
async function measureEnded(s) {
  for (const limit = Date.now() + MEASURE_LIMIT_MS; !ended(s); await sleep(100)) {
    if (Date.now() >= limit) throw new Error(`a measure the hook started still runs after ${MEASURE_LIMIT_MS / 1000} s`);
  }
}

// A function of the close: what closedTask makes for each kind, and what proves the function when due. due and quiet are the
// options of closedTask, or a function of the scratch folders that gives them.
export const atClose = ({ due, quiet, proven, silent = noisy, env = () => ({}), ...rest }) => ({
  event: 'Stop',
  removes: 'task-close-check',
  env: (s) => ({ KAIZEN_ITEMS_ROOT: itemsRoot(s), ...env(s) }),
  input: (kind, s) => {
    s.kind = kind;
    const options = kind === 'due' ? due : quiet;
    return closedTask(s, typeof options === 'function' ? options(s) : options);
  },
  proof: async (r, s) => {
    await measureEnded(s);
    return s.kind === 'quiet' ? silent(r, s) : proven(r, s);
  },
  ...rest,
});

// Whether a proof is there. One that is not alone fails the case by an error: when the case is run without its hook, the
// answer that there is no proof would pass it.
export const alone = (there, only) => {
  if (there && !only) throw new Error('the proof is there, but not alone');
  return there;
};

// The one line a close rule in log mode leaves for the task, which names the function, and no line of another rule.
export const ruleSaid = (rule, serves, what) => (r) => alone(r.guardLog.some((line) => line.guard === 'close-check' && line.rule === rule
  && line.verdict === 'would-deny' && line.task === 'X1' && line.serves === serves && line.reason.startsWith(`${serves} of X1 in ${ITEM} missing: ${what}`)), r.guardLog.length === 1);
