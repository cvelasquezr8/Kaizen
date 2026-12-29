// Cases of the session functions. Every input is a made-up hook call: its command or prompt is only text, and each one is
// written so that it would harm nothing if it ran. The proof names what only that function leaves (its line in a log, its
// file, its text). On the quiet input it looks for any of it.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const SESSION = 'function-case-session';
const ITEM = '999 - Example';
const CHANGED = 'src/total.js';
const LAUNCHED = 'a1';
const CALL = 'toolu_example';
const STATE = 'The total of the example is not shown yet.';

const hookInput = (s, kind, hook_event_name, extra) => {
  s.kind = kind;
  return { hook_event_name, session_id: SESSION, cwd: s.repo, ...extra };
};

const jsonl = (rows) => rows.map((row) => `${JSON.stringify(row)}\n`).join('');
const asked = (content) => ({ type: 'user', message: { role: 'user', content } });
const used = (name, input) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name, input }] } });
const mainTranscript = (s) => path.join(s.home, 'session', `${SESSION}.jsonl`);
const agentTranscript = (s, id) => path.join(s.home, 'session', SESSION, 'subagents', `agent-${id}.jsonl`);

const readLines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
const runsOf = (r, component) => r.runLog.filter((line) => line.component === component);
const hookOf = (r, name) => r.hooks.find((hook) => hook.name === name);
const answerOf = (hook) => {
  try { return JSON.parse(hook.stdout); } catch { return undefined; }
};

const git = (s, ...args) => execFileSync('git', args, { cwd: s.repo, env: s.env, stdio: 'pipe', timeout: 10_000 });

const itemsRoot = (s) => path.join(s.home, 'items');
const itemFile = (s, name) => path.join(itemsRoot(s), ITEM, name);

const pad = (n) => String(n).padStart(2, '0');
const today = (ahead = 0) => {
  const d = new Date();
  d.setDate(d.getDate() + ahead);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

// A worker that edited a file which git shows unchanged, and a report that still claims the change.
const REPORT = [
  '```worker-report',
  'status: DONE',
  'summary: corrected the total',
  `files_changed: ${CHANGED} - corrected the total`,
  'validation: PASS `node check.mjs`: ok',
  'tdd_evidence: RED the total test / GREEN 1 passed',
  'skill_resolution: none',
  'risks: none',
  'questions: none',
  'scratch: none',
  'handoff: none',
  '```',
].join('\n');

function unchangedEdit(s) {
  const file = path.join(s.repo, 'src', 'total.js');
  s.write(file, 'export const total = 1;\n');
  git(s, 'add', CHANGED);
  git(s, '-c', 'user.name=Example', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'chore: start');
  s.write(agentTranscript(s, 'w1'), jsonl([asked('Correct the total.'), used('Edit', { file_path: file, old_string: '0', new_string: '1' })]));
}

// A session that edits one row of a board. Due closes a task today, with no audit report beside the board. Quiet starts
// another task, next to one closed long ago that has no report either: that one has in the item ledger the close row
// that a closed task leaves.
const row = (task, state, updated) => `| ${task} | ${state} | ${updated} |`;
function boardEdit(s, kind) {
  const closed = kind === 'due';
  const before = closed ? row('X1 Add the total', 'pending', today()) : row('X2 Show the total', 'pending', today());
  const after = closed ? row('X1 Add the total', 'done', today()) : row('X2 Show the total', 'in progress', today());
  // Due also holds a row dated tomorrow: when midnight passes before the stop, one row of the task is still dated today.
  const others = [row('X1 Add the total', 'done', closed ? today(1) : '2000-01-01')];
  if (!closed) s.write(itemFile(s, path.join('metrics', 'ledger.jsonl')), jsonl([{ kind: 'close', time: '2000-01-01T00:00:00.000Z', task: 'X1' }]));
  const file = itemFile(s, 'STATUS.md');
  s.write(file, ['| Task | State | Updated |', '| --- | --- | --- |', ...others, after, ''].join('\n'));
  s.write(mainTranscript(s), jsonl([used('Edit', { file_path: file, old_string: before, new_string: after })]));
}

// The tickets and leases of the scratch RAM queue (meta.json only holds the time of the last admission).
function queued(s) {
  const dir = path.join(s.guardHome, 'ramqueue');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => name.endsWith('.json') && name !== 'meta.json').map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')));
}

// A subagent transcript that was last written an hour ago.
function stalledAgent(s) {
  const file = agentTranscript(s, LAUNCHED);
  s.write(file, jsonl([asked('list the files')]));
  const then = new Date(Date.now() - 3_600_000);
  fs.utimesSync(file, then, then);
}

export default {
  F32: {
    event: 'SubagentStop',
    removes: 'worker-report',
    expect: { due: 'deny' },
    files: unchangedEdit,
    // The function is quiet when an auditor stops, so quiet has another agent type than due: by the wiring this hook does
    // not start for it. The reply is the same wrong report, which an auditor may well quote.
    input: (kind, s) => hookInput(s, kind, 'SubagentStop', {
      agent_id: 'w1',
      agent_type: kind === 'due' ? 'worker' : 'validator',
      agent_transcript_path: agentTranscript(s, 'w1'),
      transcript_path: mainTranscript(s),
      stop_hook_active: false,
      last_assistant_message: REPORT,
    }),
    proof: (r, s) => {
      const answer = answerOf(hookOf(r, 'worker-report') ?? {});
      const runs = runsOf(r, 'worker-report');
      if (s.kind === 'quiet') return Boolean(answer) || runs.some((line) => line.verdict !== 'skipped');
      return runs.some((line) => line.verdict === 'block') && Boolean(answer?.reason.includes(`files_changed lists ${CHANGED} but git shows no change in it`));
    },
  },

  F41: {
    event: 'Stop',
    removes: 'task-close-check',
    expect: { due: 'deny' },
    env: (s) => ({ KAIZEN_ITEMS_ROOT: itemsRoot(s) }),
    input: (kind, s) => {
      boardEdit(s, kind);
      return hookInput(s, kind, 'Stop', { transcript_path: mainTranscript(s), stop_hook_active: false });
    },
    proof: (r, s) => {
      const lines = readLines(path.join(s.guardHome, 'logs', 'compliance.jsonl'));
      // Quiet: no line of any check, and the stop is not held.
      if (s.kind === 'quiet') return lines.length > 0 || hookOf(r, 'task-close-check').exit !== 0;
      return lines.some((line) => line.item === ITEM && line.task === 'X1' && line.check === 'reports' && line.detail === 'missing audits/X1-validator.md');
    },
  },

  F53: {
    event: 'PreToolUse',
    tool: 'Bash',
    removes: 'memcheck-hook',
    expect: { due: 'allow' },
    // No owner process: the hook then does not list the processes of the machine to look for one.
    env: () => ({ KAIZEN_RAMQUEUE_OWNER_PID: 'none' }),
    // The light command runs a script of the same program as the heavy one.
    input: (kind, s) => hookInput(s, kind, 'PreToolUse', { tool_name: 'Bash', tool_use_id: CALL, tool_input: { command: kind === 'due' ? 'npm test' : 'npm run lint' } }),
    proof: (r, s) => {
      const runs = runsOf(r, 'memcheck-hook');
      if (s.kind === 'quiet') return queued(s).length > 0 || runs.some((line) => line.queue !== undefined);
      return runs.some((line) => line.session === SESSION && line.queue === 'admitted')
        && queued(s).some((lease) => lease.session === SESSION && lease.toolUseId === CALL && lease.command === 'npm test' && Number.isFinite(lease.admittedAt));
    },
  },

  F54: {
    mod: 'skills/edit-collision',
    due: 'a live session that edited the file asks, with the agreed text and options',
    quiet: 'an edit with nobody else around passes and the ledger records the file',
  },

  F55: {
    event: 'PostToolUse',
    tool: 'Agent',
    removes: 'watchdog-auto-start',
    expect: { due: 'allow' },
    files: stalledAgent,
    // Seconds: the stall window, the check interval and the wait for the transcript, so that the watch ends by itself.
    env: () => ({ KAIZEN_WATCHDOG_STALL: '1', KAIZEN_WATCHDOG_EVERY: '0.2', KAIZEN_WATCHDOG_WAIT: '1' }),
    // Quiet is the same agent with the same old transcript, launched in the foreground: watching it would wake the model.
    input: (kind, s) => hookInput(s, kind, 'PostToolUse', {
      tool_name: 'Agent',
      tool_use_id: CALL,
      transcript_path: mainTranscript(s),
      tool_input: { description: 'list the files', prompt: 'list the files', subagent_type: 'worker', run_in_background: kind === 'due' },
      tool_response: { status: kind === 'due' ? 'async_launched' : 'completed', agentId: LAUNCHED },
    }),
    proof: (r, s) => {
      const starts = runsOf(r, 'watchdog-auto-start').filter((line) => line.phase === 'start');
      const hook = hookOf(r, 'watchdog-auto-start');
      if (s.kind === 'quiet') return starts.length > 0 || hook.exit === 2;
      return starts.some((line) => line.agent === LAUNCHED) && hook?.exit === 2 && hook.stderr.includes(`agent ${LAUNCHED} (`) && hook.stderr.includes('looks stalled');
    },
  },

  F58: {
    event: 'UserPromptSubmit',
    removes: 'item-context',
    expect: { due: 'allow' },
    files: (s) => s.write(itemFile(s, '00-README.md'), `# Example\n\n## Current state\n\n${STATE}\n`),
    env: (s) => ({ KAIZEN_ITEMS_ROOT: itemsRoot(s) }),
    // Quiet holds the number of the item inside a longer number, and its name inside a longer word.
    input: (kind, s) => hookInput(s, kind, 'UserPromptSubmit', { prompt: kind === 'due' ? 'Continue with item 999.' : 'Raise the limit to 9990 and update the examples.' }),
    proof: (r, s) => {
      const hook = hookOf(r, 'item-context');
      const rows = readLines(itemFile(s, path.join('metrics', 'ledger.jsonl')));
      if (s.kind === 'quiet') return hook.stdout !== '' || rows.length > 0;
      const context = answerOf(hook ?? {})?.hookSpecificOutput?.additionalContext ?? '';
      return context.startsWith(`## Item 999 - Example `) && context.includes(STATE) && rows.some((line) => line.kind === 'session' && line.id === SESSION);
    },
  },

  F60: {
    event: 'PreCompact',
    removes: 'precompact-nudge',
    expect: { due: 'allow' },
    // Quiet: the board was saved after its edit; what came later is another file and a read of the board.
    input: (kind, s) => {
      const edit = used('Edit', { file_path: itemFile(s, 'STATUS.md'), old_string: 'pending', new_string: 'done' });
      const save = used('mcp__engram__mem_save', { title: 'example' });
      const later = [used('Edit', { file_path: path.join(s.repo, 'notes.txt'), old_string: 'a', new_string: 'b' }), used('Read', { file_path: itemFile(s, 'STATUS.md') })];
      s.write(mainTranscript(s), jsonl(kind === 'due' ? [save, edit] : [edit, save, ...later]));
      return hookInput(s, kind, 'PreCompact', { transcript_path: mainTranscript(s), trigger: 'auto' });
    },
    proof: (r, s) => {
      const hook = hookOf(r, 'precompact-nudge');
      if (s.kind === 'quiet') return hook.stdout !== '' || hook.stderr !== '';
      // The end of the path: the hook shortens a long one from its start.
      return Boolean(hook?.stdout.startsWith('Kaizen reminder: ') && hook.stdout.includes(`${path.join(ITEM, 'STATUS.md')}.`));
    },
  },

  F70: {
    mod: 'skills/item-tasks',
    due: 'the band shows counts and percent, not the current task',
    quiet: 'with no item the band reads 0/0, and a survey still hides it',
  },
};
