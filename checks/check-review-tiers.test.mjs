// Tests for checks/check-review-tiers.mjs: each policy case is proven on the repo text and by mutation.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { RULES, TIER_FILES, planSkips, isUnconditional, lowSkips, sentences, isTierStatement } from './check-review-tiers.mjs';
import * as tiers from './check-review-tiers.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..').replace(/\\/g, '/');
const CHECK = `${REPO}/checks/check-review-tiers.mjs`;
const FILES = [...new Set(RULES.map((r) => r.file))];
const scratch = [];
after(() => scratch.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

// A scratch root with a copy of every file the table names; `change(dir)` then edits it.
function root(change = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-review-tiers-')).replace(/\\/g, '/');
  scratch.push(dir);
  for (const f of FILES) {
    fs.mkdirSync(path.dirname(`${dir}/${f}`), { recursive: true });
    fs.copyFileSync(`${REPO}/${f}`, `${dir}/${f}`);
  }
  change(dir);
  return dir;
}
// The mutation must alter the file, so one that no longer applies fails loudly.
const edit = (dir, file, fn) => {
  const before = fs.readFileSync(`${dir}/${file}`, 'utf8');
  const after = fn(before);
  assert.notEqual(after, before, `the mutation changed nothing in ${file}`);
  fs.writeFileSync(`${dir}/${file}`, after);
};
const run = (dir) => {
  const r = spawnSync(process.execPath, [CHECK, dir], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout, fails: r.stdout.split(/\r?\n/).filter((l) => l.startsWith('FAIL ')) };
};
// Drops every line of `file` that matches the rule, then expects exactly that rule to fail.
function dropRule(file, rule) {
  const re = RULES.find((r) => r.file === file && r.rule === rule).re;
  const r = run(root((d) => edit(d, file, (t) => t.split('\n').filter((l) => !re.test(l.replace(/\r$/, ''))).join('\n'))));
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(r.fails, [`FAIL ${file} | ${rule}`]);
}
const passes = (rule) => {
  const r = run(REPO);
  assert.equal(r.code, 0, r.out);
  assert.ok(r.out.split(/\r?\n/).some((l) => l.startsWith(`PASS method/judges.md | ${rule}`)), r.out);
};
const J = 'method/judges.md';
const PLAN_FILES = ['method/plan-judge.md', 'skills/writing-plans/SKILL.md'];
// The plan rule holds in both texts and fails alone when its sentence is blanked in either.
const planRule = (rule) => PLAN_FILES.forEach((file) => {
  const r = run(REPO);
  assert.ok(r.out.split(/\r?\n/).some((l) => l.startsWith(`PASS ${file} | ${rule}`)), r.out);
  const re = RULES.find((x) => x.file === file && x.rule === rule).re;
  const m = run(root((d) => edit(d, file, (t) => t.replace(re, 'X'))));
  assert.deepEqual(m.fails, [`FAIL ${file} | ${rule}`]);
});

test('the repo passes: REVIEW TIERS OK and exit 0', () => {
  const r = run(REPO);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /REVIEW TIERS OK/);
});

test('policy: low runs the validator only', () => { passes('low-validator-only'); dropRule(J, 'low-validator-only'); });
test('policy: medium keeps both auditors', () => { passes('medium-both'); dropRule(J, 'medium-both'); });
test('policy: high keeps the panel', () => { passes('high-panel'); dropRule(J, 'high-panel'); });
test('policy: three panel agents only for guard or parser diffs, or on request', () => { passes('panel-three-agents'); dropRule(J, 'panel-three-agents'); });
test('policy: the panel round gets one ledger audit row', () => { passes('panel-row'); dropRule(J, 'panel-row'); });
test('policy: the risk flag form that asks for three agents is named', () => {
  for (const [file, rules] of [['method/risk.md', ['old-panel', 'panel-flag-form']], [J, ['panel-three-agents']]]) {
    const r = run(root((d) => edit(d, file, (t) => t.replace('`risk high, three-agent panel`', '`risk high`'))));
    assert.deepEqual(r.fails, rules.map((rule) => `FAIL ${file} | ${rule}`));
  }
});
test('policy: missing tier file with normal flag is medium', () => {
  passes('no-tier-file');
  const t = fs.readFileSync(`${REPO}/${J}`, 'utf8');
  assert.match(t, /no tier file[^\n]*medium/i);
  dropRule(J, 'no-tier-file');
});
test('policy: missing tier file with high flag is high', () => {
  assert.match(fs.readFileSync(`${REPO}/${J}`, 'utf8'), /no tier file[^\n]*high when its (?:risk )?flag is high/i);
  const r = run(root((d) => edit(d, J, (t) => t.replace(/medium, or high when/i, 'medium, or never high when'))));
  assert.deepEqual(r.fails, [`FAIL ${J} | no-tier-file`]);
});
test('policy: correction that raises the tier adds its auditors', () => { passes('correction-raises'); dropRule(J, 'correction-raises'); });

test('policy: mixed plan is high', () => planRule('plan-mixed-high'));
test('policy: a plan that corrects only confirmed findings skips the judge', () => planRule('plan-skip-confirmed'));
test('policy: medium and high keep two rescores', () => planRule('plan-two-rescores'));
test('policy: a plan is approved on gates, fixed findings and one recheck', () => planRule('plan-approval'));
test('policy: the plan score is advice, never the gate', () => planRule('plan-score-advice'));
test('policy: a new recheck finding starts no full round by itself', () => planRule('plan-recheck-finding'));
test('policy: low plan uses the extension rule', () => planRule('plan-low-extension'));
test('policy: a low tier plan skips the judge', () => planRule('plan-skip-low'));
test('negative: medium plan without judge fails', () => planRule('plan-judge-required'));
test('negative: a medium plan allowed to skip the judge fails', () => {
  for (const s of ['A medium plan may skip the judge.', 'Low: two judge rounds, like medium.', 'Medium plans do not need the judge.', 'Medium plans: the judge may be skipped.', 'The judge is not required for a medium plan.', 'Medium and high plans go to the judge only when the owner asks.', 'Medium plans can bypass the judge.', 'Low plans get 3 rounds.', 'Low: one judge round, then up to 2 rescore rounds.', 'A low plan may be rescored twice.']) assert.ok(planSkips(s), s);
  for (const s of ['Every medium or high plan gets the judge.', 'Low: one judge round.', 'Medium and high plans never skip the judge.', 'A medium or high plan is never exempt from the judge.', 'No medium plan goes without the judge.', 'Low plans get one judge round, never more judge rounds.']) assert.ok(!planSkips(s), s);
  for (const file of PLAN_FILES) {
    appendFails(file, 'plan-judge-skip', 'A medium plan may skip the judge.');
    appendFails(file, 'plan-judge-skip', 'Low: two judge rounds, like medium.');
  }
});
test('negative: writing-plans unconditional two audits fails', () => {
  const S = 'skills/writing-plans/SKILL.md';
  assert.ok(TIER_FILES.includes(S));
  appendFails(S, 'unconditional', 'Every task closes with its own two audits.');
  // The plan skip reason keeps its own "risk tier": it has its own pin and must not stand in for the task review.
  const r = run(root((d) => edit(d, S, (t) => t.replace(/(?<!plan's )risk tier/gi, 'risk level'))));
  assert.deepEqual(r.fails, [`FAIL ${S} | tier-rule`]);
});
test('negative: writing-plans without its task review sentence fails the tier rule', () => {
  const S = 'skills/writing-plans/SKILL.md';
  const r = run(root((d) => edit(d, S, (t) => t.split('\n').filter((l) => !l.startsWith('Every task closes with the review of its risk tier')).join('\n'))));
  assert.deepEqual(r.fails, [`FAIL ${S} | tier-rule`]);
});
test('negative: a low skip reason on another criterion than the risk tier fails', () => {
  for (const file of PLAN_FILES) {
    for (const word of ['flag', 'score']) {
      const r = run(root((d) => edit(d, file, (t) => t.replace("the plan's risk tier is low", `the plan's risk ${word} is low`))));
      assert.deepEqual(r.fails, [`FAIL ${file} | plan-skip-low`], `${file} | ${word}`);
    }
  }
});
test('negative: every tier or low named with two auditors fails', () => {
  assert.ok(isUnconditional('In every tier, high included, both auditors report.'));
  assert.ok(isUnconditional('Low and medium tasks get two auditors.'));
  assert.ok(isUnconditional('In every risk tier, high included, two auditors report.'));
  assert.ok(isUnconditional('Two auditors at any tier, high included.'));
  assert.ok(!isUnconditional('Medium and high tasks get two auditors.'));
  assert.ok(!isUnconditional('Low runs the validator alone, medium and high run two auditors.'));
  assert.ok(isUnconditional('Low and medium tasks get two auditors.'));
});
test('negative: unconditional two-auditor sentence fails', () => {
  assert.ok(isUnconditional('Every task closes with two auditors.'));
  assert.ok(!isUnconditional('Medium: two auditors, the validator and Codex.'));
  for (const file of TIER_FILES) {
    const r = run(root((d) => edit(d, file, (t) => `${t}\nNo task is exempt from them.\n`)));
    assert.equal(r.code, 1, `${file}\n${r.out}`);
    assert.deepEqual(r.fails, [`FAIL ${file} | unconditional`], file);
  }
});
// Appends text to one file and expects exactly that rule to fail there.
const appendFails = (file, rule, add, prepare = () => {}) => {
  const r = run(root((d) => { prepare(d); edit(d, file, (t) => `${t}\n${add}\n`); }));
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(r.fails, [`FAIL ${file} | ${rule}`]);
};
test('negative: a sentence that names a tier but needs two auditors for every task fails', () => {
  assert.ok(isUnconditional('Every task needs two auditors, whatever its risk tier.'));
  assert.ok(!isUnconditional('A medium task needs two auditors.'));
  appendFails('method/lanes.md', 'unconditional', 'Every task needs two auditors, whatever its risk tier.');
});
test('negative: naming every tier still needs scoping', () => {
  for (const s of ['Every task, low, medium or high, closes with two auditors.', 'Each task needs both auditors, medium or not.', 'Medium tasks always get two auditors, whatever the diff.']) assert.ok(isUnconditional(s), s);
  assert.ok(!isUnconditional('Medium and high tasks get two auditors.'));
  appendFails('method/lanes.md', 'unconditional', 'Every task, low, medium or high, closes with two auditors.');
});
test('negative: normal flag sentence needing two auditors fails', () => {
  assert.ok(isUnconditional('Even with a normal flag and no high hit, every task needs two auditors.'));
  assert.ok(isUnconditional('With a normal flag the task needs two auditors.'));
  appendFails('method/safety.md', 'unconditional', 'Even with a normal flag and no high hit, every task needs two auditors.');
});
test('negative: a sentence split at a semicolon is judged on its own', () => {
  assert.deepEqual(sentences(['Low is the validator alone; every task needs two auditors.']), ['Low is the validator alone', 'every task needs two auditors.']);
});
test('negative: a bare risk tier pointer fails', () => {
  assert.ok(!isTierStatement('See the risk tier glossary.'));
  assert.ok(isTierStatement('The auditors of its risk tier (`method/judges.md`) judge it.'));
  const r = run(root((d) => edit(d, 'skills/table-tasks/SKILL.md', (t) => t.replace(/the verdicts of the auditors of its risk tier \(`method\/judges\.md`\) recorded/, 'the verdicts recorded (See the risk tier glossary.)'))));
  assert.deepEqual(r.fails, ['FAIL skills/table-tasks/SKILL.md | tier-rule']);
});
test('negative: codex step without its tier limit fails', () => {
  const S = 'skills/executing-plans/SKILL.md';
  const r = run(root((d) => edit(d, S, (t) => t.replace('and, at medium and high, Codex', 'and Codex'))));
  assert.deepEqual(r.fails, [`FAIL ${S} | codex-tier-limit`]);
});
test('negative: a two-auditor sentence wrapped over lines fails', () => {
  assert.deepEqual(sentences(['Every task needs two', 'auditors.']), ['Every task needs two auditors.']);
  appendFails('method/safety.md', 'unconditional', 'Every task needs two\nauditors.');
});
test('negative: a low tier that skips the validator or has no auditor fails', () => {
  assert.ok(lowSkips('Low tasks skip the validator.'));
  assert.ok(lowSkips('Low: no auditor is needed.'));
  assert.ok(!lowSkips('Low: the validator alone.'));
  appendFails('templates/tasks.md', 'low-skips', 'Low tasks skip the validator.');
  appendFails('CORE.md', 'low-skips', 'At the low tier no auditor runs.');
});
// These files hold text moved out of other method files. They state no tier, so only the two "absent" rules read them.
// Each is copied here so the case does not depend on the rule table already naming it.
test('negative: a split file that demands two auditors or lets low skip fails', () => {
  for (const name of ['risk', 'worker-brief', 'lessons', 'hidden-judge', 'watchdog']) {
    const file = `method/${name}.md`;
    for (const [rule, add] of [['unconditional', 'Two auditors report on every task.'], ['low-skips', 'Low tasks skip the validator.']]) {
      appendFails(file, rule, add, (d) => {
        fs.mkdirSync(`${d}/method`, { recursive: true });
        fs.copyFileSync(`${REPO}/${file}`, `${d}/${file}`);
      });
    }
  }
});
test('negative: low without validator fails', () => {
  const r = run(root((d) => edit(d, J, (t) => t.replace(/validator alone/, 'no audit'))));
  assert.equal(r.code, 1, r.out);
  assert.deepEqual([...r.fails].sort(), [`FAIL ${J} | low-skips`, `FAIL ${J} | low-validator-only`]);
});
test('a file without the tier rule fails, a deleted file fails as missing', () => {
  const r = run(root((d) => edit(d, 'templates/tasks.md', (t) => t.replace(/risk tier/gi, 'risk level'))));
  assert.deepEqual(r.fails, ['FAIL templates/tasks.md | tier-rule']);
  const m = run(root((d) => fs.rmSync(`${d}/catalog/skills.md`)));
  assert.ok(m.fails.every((l) => l.includes('catalog/skills.md')) && m.fails.length === 5, m.out);
});
// Every text that states the panel or the plan approval rule.
const RULE_FILES = [...TIER_FILES, 'method/risk.md', 'method/plan-judge.md', 'templates/plan.md', 'templates/plan-judge.md', 'agents/critic.md', 'catalog/agents.md'];
test('negative: a text that states the old panel rule fails', () => {
  for (const s of [
    'High: the three-lens risk panel, which adds three one-lens reviews (correctness, security, tests) on top of the validator and Codex.',
    'At high, both plus the three-lens panel.',
    'Also run three read-only reviews from the same packet, one lens each.',
    'A high task gets three separate agents.',
  ]) assert.ok(tiers.isOldPanel(s), s);
  for (const s of [
    'One blind `critic` applies three lenses in three separate sections of one report.',
    'Three separate one-lens agents run instead only when the diff touches `hooks/`.',
    'High adds the risk panel.',
  ]) assert.ok(!tiers.isOldPanel(s), s);
  for (const file of RULE_FILES) appendFails(file, 'old-panel', 'At high, both plus the three-lens panel.');
});
test('negative: a text that states the old plan bar fails', () => {
  for (const s of [
    'Approve only at 90/100 or more.',
    'Medium and high: approve at 90/100 or more.',
    'APPROVED needs 90 or more and every gate PASS.',
    'A plan is approved with at least 90 points.',
    'A plan below 90 is not approved.',
  ]) assert.ok(tiers.isOldBar(s), s);
  for (const s of [
    'The score is advice, recorded each round: 90/100 is what a plan is expected to reach, never the gate.',
    'The score is advice (90/100 expected).',
    'The session stops at 90% or more of the quota.',
  ]) assert.ok(!tiers.isOldBar(s), s);
  for (const file of RULE_FILES) appendFails(file, 'old-plan-bar', 'Approve only at 90/100 or more.');
});
test('the requesting-code-review skill holds the risk-tier command and no grep tier', () => {
  const S = 'skills/requesting-code-review/SKILL.md';
  assert.deepEqual(run(root((d) => edit(d, S, (t) => t.replace('risk-tier.mjs', 'tier.mjs')))).fails, [`FAIL ${S} | tier-command`]);
  assert.deepEqual(run(root((d) => edit(d, S, (t) => `${t}\ngrep -Ei '(auth|login|billing)'\n`))).fails, [`FAIL ${S} | no-grep-tier`]);
});

test('negative: an added sentence that makes 90 the gate fails', () => {
  for (const s of ['Approve only if the plan scores 90/100.', 'A plan must score 90.', 'The approval bar is 90/100.']) {
    assert.ok(tiers.isOldBar(s), s);
    appendFails('method/plan-judge.md', 'old-plan-bar', s);
  }
});
test('negative: three agents on every high task in other words fails', () => {
  for (const s of [
    'At high, both plus three validator agents, one per lens.',
    'High adds three independent subagents.',
    'Three separate one-lens agents run not only when the diff touches `hooks/`.',
    'Three separate one-lens agents run on every high task when `hooks/` changes.',
  ]) assert.ok(tiers.isOldPanel(s), s);
  assert.ok(!tiers.isOldPanel('A plan that wants three separate lens agents writes its flag as `risk high, three-agent panel`.'));
  for (const [file, from, to] of [
    ['skills/verification-before-completion/SKILL.md', 'high, both plus the risk panel.', 'high, both plus three validator agents, one per lens.'],
    [J, 'run instead only when the diff touches', 'run on every high task, not only when the diff touches'],
  ]) {
    const r = run(root((d) => edit(d, file, (t) => t.replace(from, to))));
    assert.deepEqual(r.fails, [`FAIL ${file} | old-panel`]);
  }
});
test('negative: the plan-lint README that keeps only the tool verdict bar fails', () => {
  const R = 'tools/plan-lint/README.md';
  const r = run(root((d) => {
    fs.mkdirSync(`${d}/tools/plan-lint`, { recursive: true });
    fs.copyFileSync(`${REPO}/${R}`, `${d}/${R}`);
    edit(d, R, (t) => t.replace(/The tool prints `APPROVED`.*?\(`method\/plan-judge\.md`\)\./, 'APPROVED needs 90 or more and every gate PASS.'));
  }));
  assert.deepEqual(r.fails, [`FAIL ${R} | verdict-word-not-gate`]);
});
