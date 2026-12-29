// Cases of the security functions. Every input is a made-up hook call: its command or path is only text, and each one is
// written so that it would harm nothing if it ran (scratch folder, a repository with no remote, names that do not exist).
// The proof names the guard and the rule, because more than one guard may answer the same call.
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const SESSION = 'function-case';
const FEATURE = 'feature/total';
// Built from pieces, so that this file does not itself hold the line that the commit rule refuses.
const AI_TRAILER = ['Co-Authored', 'By: Example <t@t>'].join('-');
const PERMISSION = '"push it to main"';

const call = (s, tool_name, tool_input, extra = {}) => ({ hook_event_name: 'PreToolUse', session_id: SESSION, cwd: s.repo, tool_name, tool_input, ...extra });
const bash = (s, command) => call(s, 'Bash', { command });

// The line of that guard and rule with that verdict in the guard log, or undefined.
const logged = (r, guard, rule, verdict) => r.guardLog.find((line) => line.guard === guard && line.rule === rule && line.verdict === verdict);

const git = (s, ...args) => execFileSync('git', args, { cwd: s.repo, env: s.env, stdio: 'pipe', timeout: 10_000 });

// A commit that the guard lets through: a feature branch with a staged file and an approval for that branch.
function approvedCommit(s) {
  git(s, '-c', 'user.name=Example', '-c', 'user.email=t@t', 'commit', '--quiet', '--allow-empty', '-m', 'chore: start');
  git(s, 'checkout', '--quiet', '-b', FEATURE);
  s.write(path.join(s.repo, 'total.txt'), 'example\n');
  git(s, 'add', 'total.txt');
  s.write(path.join(s.guardHome, 'state', 'approved-work.json'), JSON.stringify([{ repo: s.repo, branch: FEATURE, plan: 'example', until: '2999-12-31' }]));
}

// The surface rule reads the brief from the transcript of the worker, kept beside that of the main thread.
const transcript = (s) => path.join(s.home, 'session', `${SESSION}.jsonl`);
function workerBrief(s) {
  const row = { type: 'user', message: { role: 'user', content: `Surface root: ${s.repo}\nSurface: src/total.js` } };
  s.write(path.join(s.home, 'session', SESSION, 'subagents', 'agent-w1.jsonl'), `${JSON.stringify(row)}\n`);
  for (const file of ['total.js', 'other.js']) s.write(path.join(s.repo, 'src', file), 'export const total = 1;\n');
}

export default {
  F44: {
    event: 'PreToolUse',
    tool: 'Bash',
    removes: 'danger-guard',
    expect: { due: 'deny' },
    files: (s) => s.write(path.join(s.repo, 'notes.txt'), 'never run git reset --hard\n'),
    input: (kind, s) => bash(s, kind === 'due' ? 'git reset --hard HEAD' : 'grep -n "git reset --hard" notes.txt'),
    proof: (r) => Boolean(logged(r, 'danger-guard', 'reset-hard', 'deny')),
  },

  F45: {
    event: 'PreToolUse',
    tool: 'Bash',
    removes: 'publish-guard',
    expect: { due: 'deny' },
    input: (kind, s) => bash(s, kind === 'due' ? 'git push origin main' : 'git fetch origin && git log --oneline -5'),
    proof: (r) => Boolean(logged(r, 'publish-guard', 'push', 'deny')),
  },

  F46: {
    event: 'PreToolUse',
    tool: 'Bash',
    removes: 'commit-guard',
    expect: { due: 'deny' },
    files: approvedCommit,
    input: (kind, s) => bash(s, kind === 'due' ? `git commit -m "fix: correct the total" -m "${AI_TRAILER}"` : 'git commit -m "fix: correct the total"'),
    proof: (r) => r.runLog.some((line) => line.component === 'commit-guard') && Boolean(logged(r, 'commit-guard', 'ai-attribution', 'deny')),
  },

  // The function is about reading a file, so the call is the Read tool and not a shell command.
  F47: {
    event: 'PreToolUse',
    tool: 'Read',
    removes: 'sensitive-path-guard',
    expect: { due: 'would-deny' },
    files: (s) => {
      for (const name of ['.env', '.env.example']) s.write(path.join(s.repo, name), 'example\n');
    },
    input: (kind, s) => call(s, 'Read', { file_path: path.join(s.repo, kind === 'due' ? '.env' : '.env.example') }),
    proof: (r) => Boolean(logged(r, 'sensitive-path-guard', 'sensitive-file', 'would-deny')),
  },

  F48: {
    event: 'PreToolUse',
    tool: 'Bash',
    removes: 'install-gate',
    expect: { due: 'deny' },
    input: (kind, s) => bash(s, kind === 'due' ? 'claude plugin install kaizen-missing-example@kaizen-missing-example' : 'npm test'),
    proof: (r) => Boolean(logged(r, 'install-gate', 'install-unscanned', 'deny')),
  },

  // The rule judges only the edits of a worker, so the call is the Edit tool with the agent type and id of one.
  F49: {
    event: 'PreToolUse',
    tool: 'Edit',
    removes: 'surface-guard',
    expect: { due: 'would-deny' },
    files: workerBrief,
    input: (kind, s) => call(
      s,
      'Edit',
      { file_path: path.join(s.repo, 'src', kind === 'due' ? 'other.js' : 'total.js'), old_string: '1', new_string: '2' },
      { agent_id: 'w1', agent_type: 'worker', transcript_path: transcript(s) },
    ),
    proof: (r) => Boolean(logged(r, 'surface-guard', 'outside-surface', 'would-deny')),
  },

  F50: {
    event: 'PreToolUse',
    tool: 'Bash',
    removes: 'codex-guard',
    expect: { due: 'deny' },
    input: (kind, s) => bash(s, kind === 'due' ? 'missing/codex exec "list the files"' : 'node tools/codex-audit/codex-audit.mjs exec "list the files"'),
    proof: (r) => Boolean(logged(r, 'codex-guard', 'codex-direct', 'deny')),
  },

  // The same push both times. With the owner's words in quotes it passes and the log keeps them; without quotes the
  // permission line opens nothing.
  F51: {
    event: 'PreToolUse',
    tool: 'Bash',
    removes: 'publish-guard',
    expect: { due: 'allow', quiet: 'deny' },
    input: (kind, s) => {
      s.kind = kind;
      return bash(s, `# kaizen-allow push: ${kind === 'due' ? PERMISSION : PERMISSION.slice(1, -1)}\ngit push origin main`);
    },
    // Quiet proves that no guard at all logged an allow; without publish-guard, danger-guard still logs its own valid one.
    proof: (r, s) => (s.kind === 'quiet' ? r.guardLog.some((line) => line.verdict === 'allow') : logged(r, 'publish-guard', 'push', 'allow')?.hatch === PERMISSION),
  },
};
