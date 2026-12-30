// Cases of the function of a user story. It is asked when a plan is approved: approve-work runs the plan gate, which reads
// the story the plan names. Each case runs approve-work on a made-up plan of an item, in a scratch repository on a feature
// branch. The plan has one live task and one dropped one. Due: it names a story of three criteria and lacks two things of
// it: a live task for the second, which only the dropped one covers, and the third, which it leaves out. Quiet: the same
// plan with no story and no criterion. The commands the plan names are only text: nothing runs them.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const git = (s, ...args) => execFileSync('git', args, { cwd: s.repo, env: s.env, stdio: 'pipe', timeout: 10_000 });

// An approval is recorded only for a feature branch.
function featureBranch(s) {
  git(s, '-c', 'user.name=Example', '-c', 'user.email=t@t', 'commit', '--quiet', '--allow-empty', '-m', 'chore: start');
  git(s, 'checkout', '--quiet', '-b', 'feature/total');
}

const itemsRoot = (s) => path.join(s.home, 'items');
const itemFolder = (s) => path.join(itemsRoot(s), '999 - Example');

const CRITERIA = [
  '- AC1 [ticket] The total is shown. Confirmed: Example 2026-01-02.',
  '- AC2 [assumed] An empty list shows 0. Confirmed: Example 2026-01-02.',
];
const STORY = [
  '## Story', 'As a clerk, I want the total, so that I can check it.', '',
  '## Acceptance criteria', ...CRITERIA, '- AC3 [owner] A word is refused. Confirmed: Example 2026-01-02.', '',
].join('\n');

// Its one live task only edits a doc, so no judge report is asked, and no two tasks can run together.
const task = (id, state) => `| ${id} total | ${state} | \`node check.mjs ${id}\` | OK 1 | docs/total.md | S1; depends on none; risk normal; est 30 min | 2026-01-02 |`;

// The plan with every proof an approval is asked for. With a story, X1 covers the first criterion and X2, dropped, the second.
// The third is only in the story.
const planText = (story) => [
  '# Show the total', '', 'Shell: Git Bash', 'Production code: no', 'Depends on: none',
  'Estimate: active 30m-60m, wall 60m-120m, 150000-200000 tokens, $1.50-$2.00 (n=5)',
  'Owner words, 2026-01-02: "Show the total."', 'Gap register: none.', ...(story ? ['Story: story.md'] : []), '',
  '## Specs', '- S1 The total is shown. Validator: X1. Boundary: an empty list shows 0. Negative: a word is refused.',
  ...(story ? CRITERIA.map((line, i) => `  ${line} Validator: X${i + 1}.`) : []), '',
  '## Evidence', '- VERIFIED (2026-01-02): research.md:1 holds the figures of the total.', '',
  '## Tasks', '| Task | State | Validator | Expected | Files | Detail | Updated |', '| --- | --- | --- | --- | --- | --- | --- |',
  task('X1', 'pending'), task('X2', 'dropped'), '',
  '## Risks',
  '- X1 misclassification: an empty list is read as a word. Answer: it shows 0.',
  '- The check can be bypassed by hand. Residual: accepted.', '',
  '## Log', '',
].join('\n');

function args(kind, s) {
  s.kind = kind;
  const plan = path.join(itemFolder(s), 'PLAN.md');
  s.write(plan, planText(kind === 'due'));
  s.write(path.join(itemFolder(s), 'research.md'), 'total: 1\n');
  if (kind === 'due') s.write(path.join(itemFolder(s), 'story.md'), STORY);
  return ['add', '--repo', s.repo, '--plan', plan, '--quote', 'Go ahead.'];
}

// Due: the one line of the log is the would-deny of the gate, and the record beside the plan holds exactly the two findings of
// what the plan lacks, in any order: a gate that fails for another reason is no proof. The third criterion is only in the
// story file, so its finding shows that the file was read. Quiet: any line counts.
// The line of a gate that ran and did not pass, on a plan of item 999: one that could not run or be read has other words.
const SAYS = 'F24 the plan gate does not pass (999 ';
const LACKS = [/: criterion-no-validator: AC2\b/, /: story-no-criteria: AC3\b/];

function proof(r, s) {
  if (s.kind === 'quiet') return r.guardLog.length > 0;
  // Only an empty log is "no proof", on which the case without the rule passes: any other line than that of due throws.
  if (r.guardLog.length > 1) throw new Error(`more than one line in the log: ${r.guardLog.map((line) => line.rule).join(', ')}`);
  const [line] = r.guardLog;
  if (!line) return false;
  if (line.guard !== 'approve-work' || line.rule !== 'gate' || line.verdict !== 'would-deny' || !line.reason.startsWith(SAYS)) {
    throw new Error(`another line in the log: ${line.guard} ${line.rule} ${line.verdict}: ${line.reason}`);
  }
  const { findings } = JSON.parse(fs.readFileSync(path.join(itemFolder(s), 'PLAN.approval.json'), 'utf8')).gate;
  if (findings.length !== LACKS.length || !LACKS.every((lack) => findings.some((finding) => lack.test(finding)))) {
    throw new Error(`other findings than the two of the plan: ${findings.join('; ')}`);
  }
  return true;
}

export default {
  F27: {
    command: 'tools/approve-work/approve-work.mjs',
    skips: 'gate',
    expect: { due: 'would-deny' },
    env: (s) => ({ KAIZEN_ITEMS_ROOT: itemsRoot(s) }),
    files: featureBranch,
    args,
    proof,
  },
};
