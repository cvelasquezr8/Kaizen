// Cases of the functions that the session rules of the close hook serve, and of the early stop of the memory queue. In each due
// case the one thing its rule or the queue asks for is missing, and the proof names what only that leaves. A quiet input holds
// everything else the hook could ask for, so anything said fails it.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CONTEXT_LIMIT } from '../../../hooks/lib/usage-limits.mjs';
import { alone, closedTask, ITEM, itemFile, itemsRoot, noisy } from '../closed-task.mjs';

// The folder of the case that stands for a Kaizen checkout with its library of lessons.
const LIBRARY = 'kaizen';
const HANDOFF = '# Handoff\n';
const LOST = 'MCP error -32000: Connection closed';

const jsonl = (rows) => rows.map((row) => `${JSON.stringify(row)}\n`).join('');
const now = () => new Date().toISOString();

// A call of a tool and its result, as two entries of the transcript.
const call = (name, input, { id, answer = 'ok', failed = false, at = now(), ended = at, cwd }) => [
  { type: 'assistant', timestamp: at, cwd, message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } },
  { type: 'user', timestamp: ended, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: answer, is_error: failed }] } },
];

// A Stop of a session that closed no task, after these entries. own: false for a session with no item.
function stopAfter(s, entries, { own = true } = {}) {
  const input = closedTask(s, { tasks: [], own });
  fs.appendFileSync(input.transcript_path, jsonl(entries));
  return input;
}

// A function of a session rule: the Stop of each kind, the start of what its rule says, and the decision when due.
const atSessionRule = ({ rule, serves, due, quiet, says, expect = 'deny' }) => ({
  event: 'Stop',
  removes: 'task-close-check',
  rule: `session-check/${rule}`,
  expect: { due: expect },
  env: (s) => ({ KAIZEN_ITEMS_ROOT: itemsRoot(s) }),
  input: (kind, s) => {
    s.kind = kind;
    return (kind === 'due' ? due : quiet)(s);
  },
  proof: (r, s) => (s.kind === 'quiet' ? noisy(r, s) : alone(r.guardLog.some((line) => line.guard === 'session-check' && line.rule === rule
    && line.serves === serves && line.reason.startsWith(`${serves} in ${ITEM}: ${says}`)), r.guardLog.length === 1)),
});

// The session writes the second lesson of a library that holds one of the key total-shown, with no next step.
function writesLesson(s, key) {
  const lesson = (cue) => `# Lesson\n\n- Cue key: ${cue}\n`;
  // What makes a folder a library. The check is only looked for, never run.
  s.write(path.join(LIBRARY, 'CORE.md'), '# Core\n');
  s.write(path.join(LIBRARY, 'checks', 'check-lessons.mjs'), '');
  s.write(path.join(LIBRARY, 'lessons', '2026-01-01-first.md'), lesson('total-shown'));
  const file = path.join(s.home, LIBRARY, 'lessons', '2026-01-02-second.md');
  s.write(file, lesson(key));
  return stopAfter(s, call('Write', { file_path: file, content: lesson(key) }, { id: 'toolu_lesson' }));
}

const git = (s, args, env) => execFileSync('git', ['-c', 'user.name=Example', '-c', 'user.email=t@t', ...args], { cwd: s.repo, env: { ...s.env, ...env }, stdio: 'pipe', timeout: 10_000 });

// The session commits a change of one file in a repository that holds a skill with a case, committed long ago.
function commits(s, changed) {
  s.write(path.join(s.repo, 'skills', 'tally', 'SKILL.md'), 'Add the numbers.\n');
  s.write(path.join(s.repo, 'evals', 'skills', 'tally', 'adds', 'prompt.md'), 'Add 1 and 2.\n');
  const before = '2000-01-01T00:00:00Z';
  git(s, ['add', '.']);
  git(s, ['commit', '--quiet', '-m', 'chore: start'], { GIT_AUTHOR_DATE: before, GIT_COMMITTER_DATE: before });
  const at = now();
  s.write(path.join(s.repo, changed), 'Add the numbers in order.\n');
  git(s, ['add', '.']);
  git(s, ['commit', '--quiet', '-m', 'chore: change']);
  return stopAfter(s, call('Bash', { command: 'git commit -m "chore: change"' }, { id: 'toolu_commit', at, ended: now(), cwd: s.repo }));
}

// The last reply of the session, with a context of that many tokens.
const replied = (tokens) => ({
  type: 'assistant',
  timestamp: now(),
  message: {
    role: 'assistant',
    model: 'example-model',
    content: [{ type: 'text', text: 'The total is shown.' }],
    usage: { input_tokens: tokens, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 },
  },
});

function writesHandoff(s, options) {
  const file = itemFile(s, path.join('handoffs', 'T1-to-T2.md'));
  s.write(file, HANDOFF);
  return stopAfter(s, call('Write', { file_path: file, content: HANDOFF }, { id: 'toolu_handoff' }), options);
}

const saves = (answer, failed) => call('mcp__engram__mem_save', { title: 'total' }, { id: 'toolu_memory', answer, failed });

// What the memory queue says to the first call in line when memory stays short and nobody coordinates.
const ORDER = 'run the `coordinador` skill now';

// Another session in the scratch memory queue: it runs a suite and waits with a second call. A session runs one suite at a time,
// so the call of the case is first in line although it came later.
function anotherWaits(s) {
  const at = Date.now();
  const ticket = (id, fields) => s.write(path.join(s.guardHome, 'ramqueue', `${id}.json`), JSON.stringify({
    id, session: 'another-session', cwd: s.repo, tool: 'Bash', command: 'npm test', needGb: 6, ownerPid: null, hookPid: process.pid, background: false, ...fields,
  }));
  ticket('other-running', { toolUseId: 'toolu_running', enqueuedAt: at - 61_000, heartbeatAt: at - 61_000, admittedAt: at - 60_000, ttlMs: 7_200_000 });
  ticket('other-waiting', { toolUseId: 'toolu_waiting', enqueuedAt: at - 1000, heartbeatAt: at, admittedAt: null, ttlMs: 900_000 });
}

export default {
  F04: atSessionRule({
    rule: 'lesson-ladder',
    serves: 'F04',
    due: (s) => writesLesson(s, 'total-shown'),
    quiet: (s) => writesLesson(s, 'total-rounded'),
    says: 'lessons/2026-01-02-second.md is lesson 2 of the key total-shown and lacks - Next step:',
  }),

  F07: atSessionRule({
    rule: 'skill-eval',
    serves: 'F07',
    due: (s) => commits(s, 'skills/tally/SKILL.md'),
    quiet: (s) => commits(s, 'src/total.js'),
    says: 'the skill tally changed and nobody decided about its evaluation',
  }),

  F56: {
    event: 'PreToolUse',
    tool: 'Bash',
    removes: 'memcheck-hook',
    expect: { due: 'deny' },
    // A made-up reading of the free memory, short for the due call, and no wait before the early stop. With no owner process the
    // hook does not list the processes of the machine to look for one.
    env: (s, kind) => ({
      KAIZEN_RAMQUEUE_OWNER_PID: 'none',
      KAIZEN_MEMCHECK_EARLY_STOP_MS: '0',
      KAIZEN_MEMCHECK_FAKE_FREE_GB: kind === 'due' ? '1' : '32',
    }),
    // Quiet is one session alone with enough memory.
    input: (kind, s) => {
      s.kind = kind;
      if (kind === 'due') anotherWaits(s);
      return { hook_event_name: 'PreToolUse', session_id: 'function-case-session', cwd: s.repo, tool_name: 'Bash', tool_use_id: 'toolu_example', tool_input: { command: 'npm test' } };
    },
    proof: (r, s) => {
      if (s.kind === 'quiet') return noisy(r, s);
      // Only the reason of the refusal reaches the session.
      const said = JSON.parse(r.hooks.find((hook) => hook.name === 'memcheck-hook')?.stdout || '{}').hookSpecificOutput?.permissionDecisionReason ?? '';
      return r.runLog.some((line) => line.component === 'memcheck-hook' && line.cause === 'early-stop')
        && said.includes('position 2 of 2 waiting') && said.includes(ORDER);
    },
  },

  F61: atSessionRule({
    rule: 'handoff',
    serves: 'F61',
    // The rule ships in log mode, and refuses once it is switched.
    expect: ['would-deny', 'deny'],
    due: (s) => stopAfter(s, [replied(CONTEXT_LIMIT + 1)]),
    quiet: (s) => stopAfter(s, [replied(CONTEXT_LIMIT)]),
    says: 'the context passed ',
  }),

  F62: atSessionRule({
    rule: 'archive',
    serves: 'F62',
    expect: ['would-deny', 'deny'],
    due: (s) => writesHandoff(s),
    quiet: (s) => writesHandoff(s, { own: false }),
    says: 'a handoff was written and this session is not archived in the item',
  }),

  F64: atSessionRule({
    rule: 'memory-fallback',
    serves: 'F64',
    due: (s) => stopAfter(s, saves(LOST, true)),
    quiet: (s) => stopAfter(s, saves('{"project":"example"}', false)),
    says: 'the memory server did not answer and nothing was saved after it',
  }),
};
