// Tests for checks/check-review-tiers.mjs: each policy case is proven on the repo text and by mutation.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { RULES, TIER_FILES, isUnconditional, lowSkips, sentences, isTierStatement } from './check-review-tiers.mjs';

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

test('the repo passes: REVIEW TIERS OK and exit 0', () => {
  const r = run(REPO);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /REVIEW TIERS OK/);
});

test('policy: low runs the validator only', () => { passes('low-validator-only'); dropRule(J, 'low-validator-only'); });
test('policy: medium keeps both auditors', () => { passes('medium-both'); dropRule(J, 'medium-both'); });
test('policy: high keeps the panel', () => { passes('high-panel'); dropRule(J, 'high-panel'); });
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
const appendFails = (file, rule, add) => {
  const r = run(root((d) => edit(d, file, (t) => `${t}\n${add}\n`)));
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
test('negative: low without validator fails', () => {
  const r = run(root((d) => edit(d, J, (t) => t.replace(/validator alone/, 'no audit'))));
  assert.equal(r.code, 1, r.out);
  assert.deepEqual([...r.fails].sort(), [`FAIL ${J} | low-skips`, `FAIL ${J} | low-validator-only`]);
});
test('a file without the tier rule fails, a deleted file fails as missing', () => {
  const r = run(root((d) => edit(d, 'templates/tasks.md', (t) => t.replace(/risk tier/gi, 'risk level'))));
  assert.deepEqual(r.fails, ['FAIL templates/tasks.md | tier-rule']);
  const m = run(root((d) => fs.rmSync(`${d}/catalog/skills.md`)));
  assert.ok(m.fails.every((l) => l.includes('catalog/skills.md')) && m.fails.length === 3, m.out);
});
test('the requesting-code-review skill holds the risk-tier command and no grep tier', () => {
  const S = 'skills/requesting-code-review/SKILL.md';
  assert.deepEqual(run(root((d) => edit(d, S, (t) => t.replace('risk-tier.mjs', 'tier.mjs')))).fails, [`FAIL ${S} | tier-command`]);
  assert.deepEqual(run(root((d) => edit(d, S, (t) => `${t}\ngrep -Ei '(auth|login|billing)'\n`))).fails, [`FAIL ${S} | no-grep-tier`]);
});
