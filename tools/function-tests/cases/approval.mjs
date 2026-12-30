// Cases of the functions asked when a plan is approved. Each one runs approve-work on a made-up plan, in a scratch repository
// on a feature branch. A plan starts whole and right, in an item folder: every rule asks it for its proof and finds it. Each
// due takes out what one rule asks. The commands a plan names are only text: nothing runs them.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { planDigest } from '../../plan-lint/digest.mjs';

const ITEM = '999 - Example';
const FEATURE = 'feature/total';

const git = (s, ...args) => execFileSync('git', args, { cwd: s.repo, env: s.env, stdio: 'pipe', timeout: 10_000 });

// An approval is recorded only for a feature branch.
function featureBranch(s) {
  git(s, '-c', 'user.name=Example', '-c', 'user.email=t@t', 'commit', '--quiet', '--allow-empty', '-m', 'chore: start');
  git(s, 'checkout', '--quiet', '-b', FEATURE);
}

const itemsRoot = (s) => path.join(s.home, 'items');
const itemFolder = (s) => path.join(itemsRoot(s), ITEM);
// The plan of a Change is in no item folder.
const itemOrChange = (s, kind) => (kind === 'due' ? itemFolder(s) : path.join(s.repo, 'plans'));

// Only the Validator is in code ticks: a rule asks whether it holds a command.
const task = (id, name, { state = 'pending', file = `src/${name}.js`, after = 'none', risk = 'normal', note = '' } = {}) =>
  `| ${id} ${name} | ${state} | \`node check.mjs ${name}\` | OK 1 | ${file} | S1; depends on ${after}; risk ${risk};${note} est 30 min | 2026-01-02 |`;
// Three open tasks. The last two can run together, so the split of the work is asked, and the first is high.
const tasks = ({ x1, x2, x3 } = {}) => [
  task('X1', 'total', { risk: 'high', note: ' hidden test: planned;', ...x1 }),
  task('X2', 'label', { after: 'X1', ...x2 }),
  task('X3', 'count', { after: 'X1', ...x3 }),
];

const ESTIMATE = 'Estimate: active 30m-60m, wall 60m-120m, 150000-200000 tokens, $1.50-$2.00 (n=5)';
const ANSWER = 'Owner words, 2026-01-02: "Show the total."';

// The plan with every proof an approval is asked for; an option takes one of them out or changes it.
const planText = ({ shell = 'Shell: Git Bash', estimate = ESTIMATE, answers = [ANSWER], cites = 'research.md', claims = [], rows = tasks(), log = [] } = {}) => [
  '# Show the total', '', shell, 'Production code: no', 'Depends on: none', estimate, ...answers, 'Gap register: none.', '',
  '## Specs', '- S1 The total is shown. Validator: X1. Boundary: an empty list shows 0. Negative: a word is refused.', '',
  '## Evidence', `- VERIFIED (2026-01-02): ${cites}:1 holds the figures of the total.`, ...claims, '',
  '## Tasks', '| Task | State | Validator | Expected | Files | Detail | Updated |', '| --- | --- | --- | --- | --- | --- | --- |', ...rows, '',
  '## Risks',
  '- X1, X2 misclassification: an empty list is read as a word. Answer: it shows 0. Rollback: `git revert` of its commit.',
  '- The check can be bypassed by hand. Residual: accepted.',
  'Installed state: nothing is installed.', '',
  '## Log', ...log, '',
].join('\n');

const report = (candidate, status = 'PASS') => [
  '# Plan judge', '', '```kaizen-gate', `status: ${status}`, 'blocking: no', 'blockers: none',
  `candidate: ${candidate}`, 'suggested_next: approve the plan', '```', '',
].join('\n');

// Writes the plan, the file its evidence cites and, when judged, the report that passes this text, and gives the arguments
// that approve it, with the mode of the split unless it is null.
function approve(s, kind, text, { folder = itemFolder(s), judged = true, mode = 'single' } = {}) {
  s.kind = kind;
  const plan = path.join(folder, 'PLAN.md');
  s.write(plan, text);
  s.write(path.join(folder, 'research.md'), 'total: 1\n');
  if (judged) s.write(path.join(folder, 'audits', 'PLAN-judge.md'), report(planDigest(text)));
  return ['add', '--repo', s.repo, '--plan', plan, '--quote', 'Go ahead.', ...(mode ? ['--mode', mode] : [])];
}

// Due: the one line of the log is the would-deny of that rule, with what it says is missing. Quiet: any line counts.
const onlyLine = (rule, says) => (r, s) => {
  const [line] = r.guardLog;
  if (s.kind === 'quiet') return r.guardLog.length > 0;
  return r.guardLog.length === 1 && line.guard === 'approve-work' && line.rule === rule && line.verdict === 'would-deny' && line.reason.startsWith(`${says} (`);
};

const atApproval = (rule, says, args) => ({
  command: 'tools/approve-work/approve-work.mjs',
  skips: rule,
  expect: { due: 'would-deny' },
  env: (s) => ({ KAIZEN_ITEMS_ROOT: itemsRoot(s) }),
  files: featureBranch,
  args,
  proof: onlyLine(rule, says),
});

export default {
  // The Estimate line is written, but in a section and not above the first one. Quiet: the same plan of a Change.
  F16: atApproval('estimate', 'F16 no Estimate line or a live task without minutes', (kind, s) => approve(
    s, kind, planText({ estimate: '', claims: [ESTIMATE] }), { folder: itemOrChange(s, kind) },
  )),

  // Two tasks wait for each other, so the waves cannot be worked out. Quiet: the third task is done, which leaves two open.
  // That a Change is not asked is held by the unit test of the rule.
  F19: atApproval('waves', 'F19 the waves of the open tasks could not be worked out', (kind, s) => approve(
    s, kind, planText({ rows: tasks({ x1: { after: 'X2' }, x3: { state: kind === 'due' ? 'pending' : 'done' } }) }),
  )),

  // The file the evidence cites is there, beside the item folders and in none of them; only the log cites one of the item. The
  // high task gives the other written answer about its hidden test, a reason. Quiet: the same plan of a Change.
  F21: atApproval('brief', 'F21 no evidence cites a file of the item', (kind, s) => {
    const folder = itemOrChange(s, kind);
    s.write(path.join(folder, '..', 'shared.md'), 'total: 1\n');
    const rows = tasks({ x1: { note: ' no hidden test: the total is a count;' } });
    return approve(s, kind, planText({ cites: 'shared.md', rows, log: ['- research.md:1 holds the figures of the total.'] }), { folder });
  }),

  // No answer is whole: a line of the owner and an OWNER-SAID item each lack the quote or the date, a line and an item with
  // both are not of the owner, and the whole one stands in the log. Quiet: the same plan of a Change.
  F22: atApproval('answers', 'F22 no answer of the owner with a date and words in quotes', (kind, s) => approve(
    s, kind, planText({
      answers: ['Owner words, 2026-01-02: still to be asked.', 'Owner words: "Show the total."', 'Asked the Owner, 2026-01-02: "Show the total."'],
      claims: [
        '- OWNER-SAID (2026-01-02): the total is wanted.', '- OWNER-SAID: "Show the total."',
        '- VERIFIED (2026-01-02): research.md:1 says "total: 1".',
      ],
      log: [ANSWER],
    }), { folder: itemOrChange(s, kind) },
  )),

  // A plan with no high task. The newest report of this text fails it: an older one passed it, a newer one passed another
  // text, and the log skips the judge for a reason the method does not take. Quiet: the tasks only edit docs, so the tier of
  // the plan is low. That a high plan is asked too is held by the unit test of the rule.
  F23: atApproval('judge', 'F23 no judge report passes the digest of the plan', (kind, s) => {
    const docs = (name) => (kind === 'due' ? {} : { file: `docs/${name}.md` });
    const text = planText({
      rows: tasks({ x1: { risk: 'normal', note: '', ...docs('total') }, x2: docs('label'), x3: docs('count') }),
      log: ['plan judge skipped: the risk tier of the plan is medium'],
    });
    const audits = path.join(itemFolder(s), 'audits');
    const older = path.join(audits, 'PLAN-judge.md');
    s.write(older, report(planDigest(text)));
    const then = new Date(Date.now() - 3_600_000);
    fs.utimesSync(older, then, then);
    s.write(path.join(audits, 'PLAN-recheck.md'), report(planDigest(text), 'FAIL'));
    s.write(path.join(audits, 'PLAN-other.md'), report(planDigest(planText({ rows: tasks().slice(0, 1) }))));
    return approve(s, kind, text, { judged: false });
  }),

  // A Change with no Shell line, which only the gate of a plan asks. Quiet: the same file with no task table, a note. That the
  // plan of an item is asked too is held by the unit test of the rule.
  F24: atApproval('gate', 'F24 the plan gate does not pass', (kind, s) => {
    const text = planText({ shell: '' });
    return approve(s, kind, kind === 'due' ? text : text.split('\n').filter((line) => !line.startsWith('|')).join('\n'), { folder: path.join(s.repo, 'plans') });
  }),

  // The first task says it has no hidden test and gives no reason; the test of another high task is planned, and the log says
  // so of the first. Quiet: the first task is not high.
  F40: atApproval('hidden-test', 'F40 a high task with a command has no hidden test', (kind, s) => approve(
    s, kind, planText({
      rows: tasks({ x1: { risk: kind === 'due' ? 'high' : 'normal', note: ' no hidden test: ;' }, x2: { risk: 'high', note: ' hidden test: planned;' } }),
      log: ['X1 hidden test: planned'],
    }),
  )),

  // No mode is given, and the record beside the plan keeps the one of an earlier text. Quiet: the last task waits for the
  // second, so one runs at a time.
  F52: atApproval('mode', 'F52 no mode for the tasks that can run together', (kind, s) => {
    const earlier = planDigest(planText({ rows: tasks().slice(0, 1) }));
    const record = {
      plan: path.join(itemFolder(s), 'PLAN.md'), digest: earlier, approved: '2026-01-01T00:00:00.000Z', quote: 'Go ahead.', mode: 'single',
      gate: { status: 'PASS', findings: [] }, estimate: { line: ESTIMATE, minutes: 30 }, waves: null,
    };
    s.write(path.join(itemFolder(s), 'PLAN.approval.json'), JSON.stringify(record));
    return approve(s, kind, planText({ rows: tasks(kind === 'due' ? {} : { x3: { after: 'X2' } }) }), { mode: null });
  }),
};
