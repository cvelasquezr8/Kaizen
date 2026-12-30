// Cases of the functions asked at an agent launch, at an edit of the main thread and at a push. Every input is a made-up
// hook call: its command or prompt is only text, and each one is written so that it would harm nothing if it ran. A launch
// starts from a whole, right item and takes one piece out, so that only one rule has something to say.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { usageFile } from '../../usage/usage-file.mjs';

const SESSION = 'function-case-launch';
const ITEM = '999 - Example';
const RISKY = 'X1'; // a task that needs a challenge of its decision
const PLAIN = 'X2'; // a task that can be undone
const PERMISSION = '"push it to main"';

const hookInput = (s, kind, tool_name, tool_input, extra = {}) => {
  s.kind = kind;
  return { hook_event_name: 'PreToolUse', session_id: SESSION, cwd: s.repo, tool_name, tool_input, ...extra };
};

// Due: the one line of all the guards is the would-deny of that rule. Quiet: any line of a guard counts, so that a rule which
// could not judge (an info line) does not pass for one that found its proof. The lines that say the owner allowed the push
// are left out: the push of the case carries it on purpose.
const onlyLine = (guard, rule) => (r, s) => {
  const lines = r.guardLog.filter((line) => !(line.rule === 'push' && line.verdict === 'allow'));
  if (s.kind === 'quiet') return lines.length > 0;
  return lines.length === 1 && lines[0].guard === guard && lines[0].rule === rule && lines[0].verdict === 'would-deny';
};

// In the repository, so that the board and the code of an edit differ only in what they are.
const itemsRoot = (s) => path.join(s.repo, 'items');
const itemFile = (s, ...parts) => path.join(itemsRoot(s), ITEM, ...parts);
const packetFile = (s) => itemFile(s, 'audits', `${RISKY}-packet.md`);

// The item and the usage reading with every proof a launch is asked for; an option takes one of them out or changes it.
function wholeItem(s, { used = 10, estimated = true, challenged = true, packet = true } = {}) {
  const reading = (usedPercent) => ({ usedPercent, resetsAt: new Date(Date.now() + 3_600_000).toISOString(), readAt: new Date(Date.now() - 1000).toISOString() });
  s.write(usageFile(s.env.CLAUDE_CONFIG_DIR), JSON.stringify({ schema: 1, windows: { five_hour: reading(used), seven_day: reading(10) } }));
  const row = (task, risk) => `| ${task} Show the total | pending | \`node check.mjs\` | risk high: ${risk}; est 30 min | 2030-01-01 |`;
  s.write(itemFile(s, 'PLAN.md'), [
    '## Tasks', '| Task | State | Validator | Detail | Updated |', '| --- | --- | --- | --- | --- |',
    row(RISKY, 'an enforce switch of a guard'), row(PLAIN, 'a hook of every agent launch'), '',
  ].join('\n'));
  const estimate = (task, wallMs) => JSON.stringify({ kind: 'task', time: '2030-01-01T00:00:00.000Z', task, type: 'tool', estimate: { activeMs: null, wallMs, tokens: null, costUsd: null } });
  s.write(itemFile(s, 'metrics', 'ledger.jsonl'), [estimated ? estimate(RISKY, 1_800_000) : estimate(`${RISKY}-1`, null), estimate(PLAIN, 1_800_000)].map((row) => `${row}\n`).join(''));
  if (challenged) s.write(itemFile(s, 'audits', `${RISKY}-decision-challenge.md`), '# Decision challenge\n\nVerdict: PROCEED\n');
  if (packet) s.write(packetFile(s), '# Audit packet\n- Repo: example\n');
}

// The launch of an agent whose brief names the item, the plan and the audit packet.
const launch = (s, kind, subagent_type, description) => hookInput(s, kind, 'Agent', {
  subagent_type,
  description,
  prompt: [`Work in the item ${itemFile(s)}.`, `The task is a row of ${itemFile(s, 'PLAN.md')}`, `The audit packet is ${packetFile(s)}`].join('\n'),
});

// What the four functions of a launch share. No owner process: the memory queue hook then does not list the processes of
// the machine to look for one.
const atLaunch = (rule) => ({
  event: 'PreToolUse',
  tool: 'Agent',
  removes: 'quota-guard',
  expect: { due: 'would-deny' },
  env: (s) => ({ KAIZEN_ITEMS_ROOT: itemsRoot(s), KAIZEN_RAMQUEUE_OWNER_PID: 'none' }),
  proof: onlyLine('quota-guard', rule),
});

const jsonl = (rows) => rows.map((row) => `${JSON.stringify(row)}\n`).join('');
const asked = (content) => ({ type: 'user', message: { role: 'user', content } });
const answered = (content) => ({ type: 'assistant', message: { role: 'assistant', content: [content] } });
// A tool call and its result, which says that it succeeded.
const called = (id, name, input) => [answered({ type: 'tool_use', id, name, input }), asked([{ type: 'tool_result', tool_use_id: id, content: 'done' }])];
const mainTranscript = (s) => path.join(s.home, 'session', `${SESSION}.jsonl`);
const source = (s, name) => path.join(s.repo, 'src', name);
const change = (file) => ({ file_path: file, old_string: '1', new_string: '2' });

// A call of the main thread, after a session that said and did the given rows.
function inSession(s, kind, rows, tool_name, tool_input) {
  for (const name of ['total.js', 'other.js']) s.write(source(s, name), 'export const total = 1;\n');
  s.write(mainTranscript(s), jsonl([asked('Correct the total.'), ...rows]));
  return hookInput(s, kind, tool_name, tool_input, { transcript_path: mainTranscript(s) });
}

const atEdit = (rule) => ({
  event: 'PreToolUse',
  tool: 'Edit',
  removes: 'surface-guard',
  expect: { due: 'would-deny' },
  proof: onlyLine('surface-guard', rule),
});

const git = (s, ...args) => execFileSync('git', args, { cwd: s.repo, env: s.env, stdio: 'pipe', timeout: 10_000 }).toString().trim();

// A repository with a suite, on main, one commit ahead of its copy of the remote's main; it has no remote to push to. The
// commit changes code when due, and only docs when quiet. When due there is also a green result of the suite, of the commit
// before the one pushed, and the folder stands on that one.
function aheadOfMain(s, kind) {
  const commit = (file, text) => {
    s.write(path.join(s.repo, file), text);
    git(s, 'add', file);
    git(s, '-c', 'user.name=Example', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'chore: example');
  };
  git(s, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  commit('tools/suite/suite.mjs', '// stands for the suite of this repository\n');
  git(s, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  if (kind === 'quiet') return commit('docs/total.md', 'The total.\n');
  const before = git(s, 'rev-parse', 'HEAD');
  commit('src/total.js', 'export const total = 1;\n');
  const green = { commit: before, ended: '2030-01-01T00:00:00.000Z', seconds: 1, files: 1, checks: { ok: 1, warn: 0, fail: 0 }, fail: [], flaky: [] };
  s.write(path.join(s.guardHome, 'state', 'suite', `${before}.json`), JSON.stringify(green));
  git(s, 'checkout', '--quiet', '--detach', before);
}

export default {
  // Quiet: the usage is under the stop line, and the agent is an auditor that has its packet, which no rule may ask.
  F15: {
    ...atLaunch('quota-stop'),
    input: (kind, s) => {
      wholeItem(s, { used: kind === 'due' ? 95 : 10 });
      return launch(s, kind, kind === 'due' ? 'worker' : 'validator', `[${RISKY}] build the total`);
    },
  },

  // The only row is of a part of the task, with no minutes. Quiet: the same task, but the agent has no task tag.
  F17: {
    ...atLaunch('task-row'),
    files: (s) => wholeItem(s, { estimated: false }),
    input: (kind, s) => launch(s, kind, 'worker', kind === 'due' ? `[${RISKY}] build the total` : 'build the total'),
  },

  // Quiet: the other task has a high risk too, one that can be undone, and no challenge record.
  F25: {
    ...atLaunch('challenge'),
    files: (s) => wholeItem(s, { challenged: false }),
    input: (kind, s) => launch(s, kind, 'worker', `[${kind === 'due' ? RISKY : PLAIN}] build the total`),
  },

  // The brief names a packet that is not there. Quiet: the same brief for a worker.
  F39: {
    ...atLaunch('packet'),
    files: (s) => wholeItem(s, { packet: false }),
    input: (kind, s) => launch(s, kind, kind === 'due' ? 'validator' : 'worker', `[${RISKY}/r1] check the total`),
  },

  // The message that names a lane can arrive late, so the session has edited once before. Quiet is a session that only
  // reads: the wiring does not start the guard for its call.
  F20: {
    ...atEdit('lane'),
    input: (kind, s) => {
      const file = source(s, 'total.js');
      if (kind === 'quiet') return inSession(s, kind, called('t1', 'Read', { file_path: file }), 'Read', { file_path: file });
      return inSession(s, kind, called('t1', 'Edit', change(file)), 'Edit', change(source(s, 'other.js')));
    },
  },

  // The same session of an Item, which has edited code before. Quiet: what it edits now is the board of the item.
  F28: {
    ...atEdit('main-code'),
    env: (s) => ({ KAIZEN_ITEMS_ROOT: itemsRoot(s) }),
    input: (kind, s) => {
      const rows = [answered({ type: 'text', text: 'Kaizen: Item' }), ...called('t1', 'Edit', change(source(s, 'total.js')))];
      const board = itemFile(s, 'STATUS.md');
      s.write(board, '| Task | State |\n| --- | --- |\n| X1 Show the total | pending |\n');
      return inSession(s, kind, rows, 'Edit', change(kind === 'due' ? source(s, 'other.js') : board));
    },
  },

  // The push carries the owner's line for the rule that asks for it, so only the suite result decides.
  F43: {
    event: 'PreToolUse',
    tool: 'Bash',
    removes: 'publish-guard',
    expect: { due: 'would-deny' },
    input: (kind, s) => {
      aheadOfMain(s, kind);
      return hookInput(s, kind, 'Bash', { command: `# kaizen-allow push: ${PERMISSION}\ngit push origin main` });
    },
    proof: onlyLine('publish-guard', 'suite'),
  },
};
