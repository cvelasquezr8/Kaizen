// Cases of the functions whose proof is about the work of a task. Each due leaves out the one proof its function asks for,
// and the proof names what only that function leaves: the line of its rule, the report it says is missing or the file the
// hook writes. A quiet input holds every other proof, so anything said fails it.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { tierOf } from '../../compliance/compliance.mjs';
import { alone, atClose, itemFile, noisy, ruleSaid, stderrOf } from '../closed-task.mjs';

const SESSION = 'function-case-session';
const WORKER = 'w1';
const CODE = 'src/total.js';
const DOCS = 'docs/total.md';

const slashed = (file) => file.replaceAll('\\', '/');
const git = (s, ...args) => execFileSync('git', args, { cwd: s.repo, env: s.env, encoding: 'utf8', stdio: 'pipe', timeout: 10_000 }).trim();

function commit(s, file, text) {
  s.write(path.join(s.repo, file), text);
  git(s, 'add', '--', file);
  git(s, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-q', '-m', `add ${file}`);
  return git(s, 'rev-parse', 'HEAD');
}

// A commit that changes one file, and the commit it starts from.
const change = (s, file, text) => ({ base: commit(s, 'README.md', '# Example\n'), head: commit(s, file, text) });

const tierFile = (s) => itemFile(s, path.join('audits', 'X1-tier.txt'));

// A task with a base commit and a delivered code commit, unless its row is given another value, in a session that ran git.
function worked(s, delivered) {
  s.commits = change(s, CODE, 'export const total = 0;\n');
  return { ran: 'git log -1', tasks: [{ base: s.commits.base, delivered: delivered ?? s.commits.head }] };
}

// A docs commit, with the tier file that proves its task low.
function provenLow(s) {
  const { base, head } = change(s, DOCS, '# Total\n');
  s.write(tierFile(s), `TIER low candidate ${head}\nrepo ${slashed(s.repo)} base ${base}\n`);
  return { tasks: [{ base, delivered: head, reports: { validator: 'PASS' } }] };
}

// The one report the Stop says is missing, and no other refusal beside the line that closes it.
const reportMissing = (kind) => (r) => {
  const said = stderrOf(r).split(/\r?\n/).filter(Boolean);
  return alone(said.some((line) => line.endsWith(`: task X1 is done but audits/X1-${kind}.md is missing`)),
    r.guardLog.length === 0 && said.length === 2 && said[1].startsWith('Before stopping: '));
};

const jsonl = (rows) => rows.map((row) => `${JSON.stringify(row)}\n`).join('');

// A worker that wrote one file and reports it. type is the task type of its brief; simplify says whether the report has
// that line.
const atWorkerStop = ({ rule, serves, what, due, quiet }) => ({
  event: 'SubagentStop',
  removes: 'worker-report',
  expect: { due: 'would-deny' },
  rule: `worker-report/${rule}`,
  input: (kind, s) => {
    s.kind = kind;
    const { type, file, simplify } = kind === 'due' ? due : quiet;
    s.write(path.join(s.repo, file), 'the total\n');
    const transcript = path.join(s.home, 'session', SESSION, 'subagents', `agent-${WORKER}.jsonl`);
    s.write(transcript, jsonl([
      { type: 'user', message: { role: 'user', content: `Task type: ${type}\nAdd the total.` } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_write', name: 'Write', input: { file_path: path.join(s.repo, file), content: 'the total\n' } }] } },
    ]));
    const report = [
      '```worker-report',
      'status: DONE',
      'summary: added the total',
      `files_changed: ${file} - added the total`,
      'validation: PASS `node check.mjs`: ok',
      'tdd_evidence: RED the total test / GREEN 1 passed',
      ...(simplify ? ['simplify: nothing to change'] : []),
      'skill_resolution: none',
      'risks: none',
      'questions: none',
      'scratch: none',
      'handoff: none',
      '```',
    ].join('\n');
    return {
      hook_event_name: 'SubagentStop', session_id: SESSION, cwd: s.repo, agent_id: WORKER, agent_type: 'worker',
      agent_transcript_path: transcript, stop_hook_active: false, last_assistant_message: report,
    };
  },
  // The run log says whether the hook judged the report and what it found lacking: a hook that skipped it is quiet too.
  proof: (r, s) => (s.kind === 'quiet' ? noisy(r, s) || !r.runLog.some((line) => line.component === 'worker-report' && line.verdict === 'pass' && !line.lacks)
    : alone(r.guardLog.some((line) => line.guard === 'worker-report' && line.rule === rule && line.verdict === 'would-deny'
      && line.reason.startsWith(`${serves}: worker ${WORKER} ${what}`)), r.guardLog.length === 1)),
});

// A rule of the close hook: the decision is recorded and nothing is refused. With no quiet input of its own, a function takes
// the task with every proof.
const ofRule = (rule, serves, what, { due, quiet }) => atClose({
  expect: { due: 'would-deny' },
  rule: `close-check/${rule}`,
  due,
  quiet,
  proven: ruleSaid(rule, serves, what),
});

const pending = { state: 'pending', edited: false, without: ['close', 'measure'] };

export default {
  F26: ofRule('board-start', 'F26', 'the row in progress', {
    due: { launched: 'X1', tasks: [pending] },
    // A Change: the board that holds a task of that id is another session's.
    quiet: { launched: 'X1', tasks: [pending], own: false },
  }),

  F29: ofRule('tdd-row', 'F29', 'the tdd row', {
    due: { tasks: [{ without: ['tdd'] }] },
    quiet: { tasks: [{ type: 'doc/method', without: ['tdd'] }] },
  }),

  F30: atWorkerStop({
    rule: 'cause',
    serves: 'F30',
    what: 'reported a bugfix with no cause',
    due: { type: 'bugfix', file: CODE, simplify: true },
    quiet: { type: 'feature', file: CODE, simplify: true },
  }),

  F31: atWorkerStop({
    rule: 'simplify',
    serves: 'F31',
    what: 'changed code and reported no simplify line',
    due: { type: 'feature', file: CODE },
    quiet: { type: 'feature', file: DOCS },
  }),

  F33: atClose({
    expect: { due: 'allow' },
    due: (s) => worked(s),
    // The work is not committed: the row holds its digest.
    quiet: (s) => worked(s, 'a1'.repeat(32)),
    proven: (r, s) => {
      // The hook gives the risk tier a few seconds, which a loaded machine may use up; it then says so and writes no file.
      const late = r.guardLog.find((line) => line.rule === 'tier-file' && line.reason.endsWith(': the time was over'));
      if (late) throw new Error(`the risk tier did not end in the time the hook gives it, as on a loaded machine: ${late.reason}`);
      const { hasFile, gap } = tierOf(itemFile(s, ''), 'X1', '', []);
      if (!hasFile || gap) return false;
      const said = fs.readFileSync(tierFile(s), 'utf8').split('\n');
      return said[0] === `TIER medium candidate ${s.commits.head}` && said.includes(`repo ${slashed(s.repo)} base ${s.commits.base}`);
    },
    silent: (r, s) => noisy(r, s) || fs.existsSync(tierFile(s)),
  }),

  F34: atClose({
    expect: { due: 'deny' },
    due: { tasks: [{ reports: { codex: 'PASS' } }] },
    quiet: { tasks: [{ state: 'in progress', without: ['close', 'measure'], reports: {} }] },
    proven: reportMissing('validator'),
  }),

  F35: atClose({
    expect: { due: 'deny' },
    due: { tasks: [{ reports: { validator: 'PASS' } }] },
    quiet: provenLow,
    proven: reportMissing('codex'),
  }),

  F36: ofRule('panel', 'F36', 'a panel report with a gate block: ', {
    due: { tasks: [{ risk: 'high' }] },
  }),

  F37: ofRule('verdicts', 'F37', 'a verdicts file with a findings block: ', {
    due: { tasks: [{ reports: { validator: 'FAIL', codex: 'PASS' } }] },
  }),

  F38: ofRule('recheck', 'F38', 'a recheck report of the delivered ', {
    // A correction is a signal, for which the lesson may not be none.
    due: { tasks: [{ lesson: 'project:notes.md', extra: [['correction', { round: 2 }]] }] },
  }),

  F59: ofRule('memory-search', 'F59', 'a memory search', {
    due: { searched: false },
    quiet: { own: false, searched: false, tasks: [{ edited: false }] },
  }),

  F65: ofRule('docs-pair', 'F65', 'a technical.md with its business.md under docs/', {
    due: { tasks: [{ type: 'product feature' }] },
  }),
};
