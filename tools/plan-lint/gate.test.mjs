import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as gate from './gate.mjs';

const { gateText } = gate;
const script = fileURLToPath(new URL('./plan-lint.mjs', import.meta.url));
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-gate-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

let counter = 0;
const tmp = (label = 'd') => {
  const d = path.join(scratch, `${label}-${counter++}`);
  fs.mkdirSync(d);
  return d;
};
const TEN = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';

// Writes the plan (and a 10-line notes.txt one folder up when `sub`, else beside it) and returns its path.
function place(text, { sub = false } = {}) {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'notes.txt'), TEN);
  const home = sub ? path.join(d, 'sub') : d;
  fs.mkdirSync(home, { recursive: true });
  const file = path.join(home, 'plan.md');
  fs.writeFileSync(file, text);
  return file;
}
const run = (text, { repos = [], sub = false } = {}) => gateText(text, { file: place(text, { sub }), repos });
const found = (text, o) => run(text, o).map((f) => [f.rule, f.line]);
const at = (text, needle) => text.split('\n').findIndex((l) => l.includes(needle)) + 1;
const GOOD = [
  '# Plan',
  '',
  'Shell: Git Bash',
  '',
  '## Evidence',
  '- E1 VERIFIED (this machine, 2026-12-15): the helper holds the rule (`notes.txt:3`).',
  '- E2 OWNER-SAID: the owner wants it quick.',
  '',
  '## Specs',
  '- S1 Rule one. Validator: T1. Boundary: edge case. Negative: bad input fails.',
  '',
  '## Tasks',
  '',
  '| Task | State | Validator | Expected | Detail | Updated |',
  '| --- | --- | --- | --- | --- | --- |',
  '| T1 Alpha | pending | `node --test a.test.mjs` | `# fail 0` | S1; worker; depends on none; est 30 min; risk high | 2026-12-15 |',
  '',
  '## Final review',
  '| Task | State | Validator | Expected | Detail | Updated |',
  '| --- | --- | --- | --- | --- | --- |',
  '| A1 Audit | pending | `node check.mjs` | `AUDIT OK` | est 20 min | 2026-12-15 |',
  '',
  '## Risks',
  '- R1 Misclassification: a good plan is flagged. Answer: one case per rule.',
  '- R2 Incomplete enforcement: the gate can be skipped. Answer: the method makes it a step.',
  '- R3 Rollback (T1): a bad change ships. Answer: revert it. Rollback: git revert. Installed state: none.',
  '',
  '## Log',
  '- L1 2026-12-15 start.',
].join('\n');
const mut = (from, to, base = GOOD) => {
  assert.ok(base.includes(from), `fixture lacks: ${from}`);
  return base.replace(from, to);
};
const TASK = '`node --test a.test.mjs`';
const withValidator = (v) => mut(TASK, v);
const withExpected = (e) => mut('`# fail 0`', e);

test('a template-shaped plan has no gate finding, with LF and CRLF', () => {
  assert.deepEqual(run(GOOD), []);
  assert.deepEqual(run(GOOD.replace(/\n/g, '\r\n')), []);
});

test('spec rules: each missing proof is reported on the spec first line', () => {
  const spec = '- S1 Rule one. Validator: T1. Boundary: edge case. Negative: bad input fails.';
  const line = at(GOOD, '- S1 Rule one');
  assert.deepEqual(found(mut('Validator: T1. ', '', mut(spec, spec))), [['spec-no-validator', line]]);
  assert.deepEqual(found(mut('Boundary: edge case. ', '')), [['spec-no-boundary', line]]);
  assert.deepEqual(found(mut(' Negative: bad input fails.', '')), [['spec-no-negative', line]]);
});

test('a spec spread over several lines is one spec up to the next spec or heading', () => {
  const multi = mut('- S1 Rule one. Validator: T1. Boundary: edge case. Negative: bad input fails.', '- S1 Rule one.\n  Validator: T1.\n  Boundary: edge case.\n  Negative: bad input fails.');
  assert.deepEqual(found(multi), []);
  const two = mut('- S1 Rule one.', '- S2 Rule two. Validator: T1. Negative: n.\n- S1 Rule one.');
  assert.deepEqual(found(two), [['spec-no-boundary', at(two, '- S2 Rule two')]]);
});

test('masked-exit: trailing echo, || true and a pipe into a filter fail; pipefail and a plain || pass', () => {
  const bad = ['npm test \\| tail -3', 'x; echo "exit=$?"', 'x \\|\\| true', 'x && echo done', 'x \\|\\| exit 0', 'npm test \\| grep ok', 'x \\|\\| echo failed', 'set -o pipefail; node --test a.test.mjs; echo OK', 'set -o pipefail; x \\|\\| true', 'set -o pipefail; x && echo done'];
  for (const v of bad) {
    const t = withValidator(`\`${v}\``);
    assert.deepEqual(found(t), [['masked-exit', at(t, '| T1 Alpha')]], v);
  }
  const final = mut('`node check.mjs`', '`node check.mjs \\| head -2`');
  assert.deepEqual(found(final), [['masked-exit', at(final, '| A1 Audit')]]);
  for (const v of ['set -o pipefail; npm test \\| tail -3', 'a \\|\\| b', 'npm test']) assert.deepEqual(found(withValidator(`\`${v}\``)), [], v);
});

test('masked-exit reads each backticked span and reports once per row', () => {
  const t = withValidator('`npm test \\| tail -3` and `x \\|\\| true`');
  assert.deepEqual(found(t), [['masked-exit', at(t, '| T1 Alpha')]]);
});

test('keyword-check: grep-only commands fail; an absence check with ! passes', () => {
  for (const v of ['grep -c foo f', 'ls a b', 'git grep -n x', 'test -f a.txt', 'cat f && grep x f', '[ -f a ]']) {
    const t = withValidator(`\`${v}\``);
    assert.deepEqual(found(t), [['keyword-check', at(t, '| T1 Alpha')]], v);
  }
  for (const v of ['! grep -q foo f', 'node t.mjs && grep -q x f', 'grep -q x f && node t.mjs']) assert.deepEqual(found(withValidator(`\`${v}\``)), [], v);
});

test('a cell with no backticks is read whole', () => {
  const t = withValidator('grep -c foo f');
  assert.deepEqual(found(t), [['keyword-check', at(t, '| T1 Alpha')]]);
});

test('inexact-expected: vague or concrete-less text fails; a count, a string or a capital word passes', () => {
  for (const e of ['tests pass', '30 or more', 'at least 3 pass', 'some files', 'the file exists', 'about 10']) {
    const t = withExpected(e);
    assert.deepEqual(found(t), [['inexact-expected', at(t, '| T1 Alpha')]], e);
  }
  for (const e of ['`# fail 0`', '"all ok"', '3 passed', 'DOCS OK', '`fail`']) assert.deepEqual(found(withExpected(e)), [], e);
  const final = mut('`AUDIT OK`', 'it passes');
  assert.deepEqual(found(final), [['inexact-expected', at(final, '| A1 Audit')]]);
});

test('Expected after "Expected:" in a row with no Expected column is read; a row with the Detail form passes', () => {
  const head = '| Task | State | Validator | Detail |\n| --- | --- | --- | --- |\n';
  const row = (e) => `| T1 Alpha | pending | \`node a.mjs\` | S1; depends on none; est 30 min; risk high; Expected: ${e} |`;
  const mk = (e) => mut(/\| Task \| State[\s\S]*?\| 2026-12-15 \|\n/.exec(GOOD)[0], `${head}${row(e)}\n`);
  assert.deepEqual(found(mk('tests pass')), [['inexact-expected', at(mk('tests pass'), '| T1 Alpha')]]);
  assert.deepEqual(found(mk('12 passed')), []);
});

test('final review rows under Audit table are read too; dropped task rows are skipped', () => {
  const audit = mut('## Final review', '## Audit table');
  assert.deepEqual(found(mut('`node check.mjs`', '`x; echo ok`', audit)), [['masked-exit', at(audit, '| A1 Audit')]]);
  const dropped = mut('| T1 Alpha | pending |', '| T1 Alpha | dropped |');
  assert.deepEqual(found(mut(TASK, '`x \\|\\| true`', dropped)).filter((f) => f[0] === 'masked-exit'), []);
});

test('evidence: a missing section is reported at line 1', () => {
  const t = GOOD.replace(/## Evidence[\s\S]*?(?=## Specs)/, '');
  assert.deepEqual(found(t), [['no-evidence', 1]]);
});

test('evidence: tags are inherited from the section lead', () => {
  const item = '- E3 a plain claim.';
  const untagged = mut('- E2 OWNER-SAID', `${item}\n- E2 OWNER-SAID`);
  assert.deepEqual(found(untagged), [['untagged-claim', at(untagged, item)]]);
  const lead = mut('## Evidence\n', '## Evidence\nEvery claim below is OWNER-SAID unless tagged.\n', untagged);
  assert.deepEqual(found(lead), []);
  const verified = mut('## Evidence\n', '## Evidence\nEvery claim below is VERIFIED on 2026-12-15.\n', untagged);
  assert.deepEqual(found(verified), [['unsaved-evidence', at(verified, item)]]);
  assert.deepEqual(found(mut(item, '- E3 a plain claim, saved in out.txt.', verified)), []);
});

test('evidence: a VERIFIED item needs a saved file or locator, and a date', () => {
  const e1 = '- E1 VERIFIED (this machine, 2026-12-15): the helper holds the rule (`notes.txt:3`).';
  const line = at(GOOD, '- E1 VERIFIED');
  assert.deepEqual(found(mut(e1, '- E1 VERIFIED (this machine, 2026-12-15): the helper holds the rule.')), [['unsaved-evidence', line]]);
  assert.deepEqual(found(mut(e1, '- E1 VERIFIED (this machine, 2026-12-15): output in run.log.')), []);
  assert.deepEqual(found(mut(e1, '- E1 VERIFIED (this machine): the helper holds the rule (`notes.txt:3`).')), [['no-date', line]]);
  assert.deepEqual(found(mut(e1, '- E1 VERIFIED (this machine, 2026-12-15): the helper holds the rule (`notes.txt:3`),\n  and more on the next line.')), []);
});

test('bad-locator: a missing file, a line beyond the end, and a range end beyond the end', () => {
  const e1 = '(`notes.txt:3`)';
  const line = at(GOOD, '- E1 VERIFIED');
  const missing = found(mut(e1, '(`src/nofile.txt:3`)'));
  assert.deepEqual(missing, [['bad-locator', line]]);
  assert.match(run(mut(e1, '(`src/nofile.txt:3`)'))[0].message, /`src\/nofile\.txt` not found/);
  const beyond = run(mut(e1, '(`notes.txt:999`)'));
  assert.deepEqual(beyond.map((f) => [f.rule, f.line]), [['bad-locator', line]]);
  assert.match(beyond[0].message, /`notes\.txt:999` beyond its 10 lines/);
  assert.deepEqual(found(mut(e1, '(`notes.txt:9-11`)')), [['bad-locator', line]]);
  assert.deepEqual(found(mut(e1, '(`notes.txt:3-5` and `notes.txt:10`)')), []);
});

test('locators resolve from the plan folder, its parent, and each repo', () => {
  assert.deepEqual(found(GOOD, { sub: true }), []);
  const repo = tmp('repo');
  fs.mkdirSync(path.join(repo, 'src'));
  fs.writeFileSync(path.join(repo, 'src', 'x.txt'), TEN);
  const t = mut('(`notes.txt:3`)', '(`src/x.txt:2`)');
  assert.deepEqual(found(t), [['bad-locator', at(t, '- E1 VERIFIED')]]);
  assert.deepEqual(found(t, { repos: [repo] }), []);
});

test('a ~/ locator resolves from the home folder', () => {
  const home = tmp('home');
  fs.writeFileSync(path.join(home, 'h.txt'), TEN);
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    assert.deepEqual(found(mut('(`notes.txt:3`)', '(`~/h.txt:2`)')), []);
    assert.deepEqual(found(mut('(`notes.txt:3`)', '(`~/h.txt:99`)')).map((f) => f[0]), ['bad-locator']);
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

test('locators in URLs, with < or *, are skipped', () => {
  for (const c of ['see https://example.com:8080/x.md', 'the <repo>/x.js:3 file', 'a glob *.js:3 pattern']) {
    assert.deepEqual(found(mut('- E2 OWNER-SAID: the owner wants it quick.', `- E2 OWNER-SAID: ${c}.`)), [], c);
  }
});

test('risks: an item with no Answer, Validator, Validators or Residual is unanswered', () => {
  const r4 = '- R4 Extra: something may go wrong.';
  const t = mut('\n\n## Log', `\n${r4}\n\n## Log`);
  assert.deepEqual(found(t), [['risk-unanswered', at(t, r4)]]);
  for (const w of ['Validator: T1.', 'Validators: T1.', 'Residual: none.']) assert.deepEqual(found(mut(r4, `${r4} ${w}`, t)), [], w);
});

test('risks: missing misclassification or incomplete-enforcement risk is a premortem gap on the heading', () => {
  const head = at(GOOD, '## Risks');
  const r1 = '- R1 Misclassification: a good plan is flagged. Answer: one case per rule.\n';
  const r2 = '- R2 Incomplete enforcement: the gate can be skipped. Answer: the method makes it a step.\n';
  const a = run(mut(r1, ''));
  assert.deepEqual(a.map((f) => [f.rule, f.line]), [['premortem-gap', head]]);
  assert.match(a[0].message, /no misclassification risk/);
  const b = run(mut(r2, ''));
  assert.deepEqual(b.map((f) => [f.rule, f.line]), [['premortem-gap', head]]);
  assert.match(b[0].message, /no incomplete-enforcement risk/);
  for (const w of ['false positive', 'false negative', 'misclassified']) assert.deepEqual(found(mut('Misclassification', w)), [], w);
  for (const w of ['bypass', 'enforced']) assert.deepEqual(found(mut('Incomplete enforcement', `Gate ${w}`)), [], w);
});

test('rollback: a high task needs a Risks item naming it with Rollback:, and the section needs Installed state:', () => {
  const row = at(GOOD, '| T1 Alpha');
  assert.deepEqual(found(mut(' Rollback: git revert.', '')), [['rollback-gap', row]]);
  assert.deepEqual(found(mut(' Installed state: none.', '')), [['rollback-gap', at(GOOD, '## Risks')]]);
  assert.deepEqual(found(mut('Rollback (T1)', 'Rollback (T10)')), [['rollback-gap', row]]);
  const normal = mut('risk high', 'risk normal');
  assert.deepEqual(found(mut(' Rollback: git revert. Installed state: none.', '', normal)), []);
});

test('a missing Risks section reports both premortem gaps and the rollback gaps at line 1', () => {
  const t = GOOD.replace(/## Risks[\s\S]*?(?=## Log)/, '');
  assert.deepEqual(found(t), [['premortem-gap', 1], ['premortem-gap', 1], ['rollback-gap', 1], ['rollback-gap', at(t, '| T1 Alpha')]].sort((a, b) => a[1] - b[1]));
});

test('task shape: two outcomes in a name, and a row with no depends on', () => {
  for (const name of ['T1 Catalog row and commit', 'T1 Docs plus tests', 'T1 Alpha + beta', 'T1 Alpha & beta']) {
    const t = mut('T1 Alpha', name);
    assert.deepEqual(found(t), [['two-outcomes', at(t, '| T1 ')]], name);
  }
  const t = mut('S1; worker; depends on none; est 30 min; risk high', 'S1; worker; est 30 min; risk high');
  assert.deepEqual(found(t), [['no-depends', at(t, '| T1 Alpha')]]);
});

test('no-shell: a plan without a Shell line, or with it only inside a fence, is reported at line 1', () => {
  assert.deepEqual(found(mut('Shell: Git Bash\n', '')), [['no-shell', 1]]);
  assert.deepEqual(found(mut('Shell: Git Bash\n', '```\nShell: Git Bash\n```\n')), [['no-shell', 1]]);
  assert.deepEqual(found(mut('Shell: Git Bash', 'Shell:')), [['no-shell', 1]]);
});

const cli = (args) => {
  const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', cwd: scratch });
  return { ...r, lines: r.stdout.split(/\r?\n/).filter(Boolean) };
};

test('--gate: the same plan exits 0 without it and 1 with it, in the existing output format', () => {
  const t = mut('Shell: Git Bash\n', '');
  const f = place(t);
  const plain = cli([f]);
  assert.equal(plain.status, 0, plain.stdout + plain.stderr);
  const gated = cli(['--gate', f]);
  assert.equal(gated.status, 1);
  assert.ok(gated.lines.includes(`${f}:1: no-shell: ${run(t)[0].message}`), gated.stdout);
  assert.equal(gated.lines.at(-1), 'plan-lint: FAIL');
});

test('--gate: a good plan passes with exit 0', () => {
  const f = place(GOOD);
  const r = cli(['--gate', f]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.lines.at(-1), 'plan-lint: PASS');
});

test('--gate: a board and a notes file get nothing more', () => {
  const board = place('# Board\n\n| Task | State | Validator | Updated |\n| --- | --- | --- | --- |\n| T1 Alpha | done | `node a.mjs` | 2026-12-15 |\n');
  const b = cli(['--gate', board]);
  assert.equal(b.status, 0, b.stdout);
  assert.ok(b.lines.includes(`${board}: PASS (board; 0 findings; claims 0 holds, 0 stale, 0 unverifiable)`), b.stdout);
  const notes = place('Just notes with no claims.\n');
  const n = cli(['--gate', notes]);
  assert.equal(n.status, 3, n.stdout);
  assert.ok(!/no-evidence|no-shell/.test(n.stdout));
});

test('usage errors exit 2: unknown option, --score with no value, another file, --gate, or a second report', () => {
  const f = place(GOOD);
  for (const args of [['--bogus', f], ['--score'], ['--score', f, f], ['--score', f, '--gate'], ['--gate', '--score', f], ['--score', f, '--score', f]]) {
    const r = cli(args);
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, /usage: node tools\/plan-lint\/plan-lint\.mjs/);
  }
});

// ---- fail proofs --------------------------------------------------------------------------------------------------

const proofsText = (...a) => gate.proofsText(...a);
const PROVED = mut(
  'risk high | 2026-12-15 |',
  'risk high; Fail proof: proofs/T1.txt | 2026-12-15 |',
  mut(
    '| `AUDIT OK` | est 20 min | 2026-12-15 |',
    '| `AUDIT OK` | est 20 min; Fail proof: `proofs/A1.txt` | 2026-12-15 |',
  ),
);
const COMMANDS = { 'T1.txt': 'node --test a.test.mjs', 'A1.txt': 'node check.mjs' };

// Writes a proof file the way --prove does; null for mutant or exit leaves that line out.
function writeProof(dir, name, { command = COMMANDS[name], mutant = 'the rule is broken', exit = 1, out = 'boom\n' } = {}) {
  const f = path.join(dir, 'proofs', name);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const lines = [`proof: command ${command}`, ...(mutant === null ? [] : [`proof: mutant ${mutant}`]), `proof: cwd ${dir}`, out.replace(/\n$/, ''), ...(exit === null ? [] : [`proof: exit ${exit}`])];
  fs.writeFileSync(f, lines.join('\n') + '\n');
}
// Places PROVED with both proof files (`over` changes one of them) and returns [file, findings].
function proved(over = {}, text = PROVED) {
  const file = place(text);
  const dir = path.dirname(file);
  for (const name of Object.keys(COMMANDS)) if (over[name] !== false) writeProof(dir, name, over[name]);
  return [file, proofsText(text, { file, repos: [] })];
}
const t1 = at(PROVED, '| T1 Alpha');
const a1 = at(PROVED, '| A1 Audit');

test('proofs: a task row and a final-review row with matching proofs have no finding', () => {
  assert.deepEqual(proved()[1], []);
  assert.deepEqual(run(PROVED), [], 'the gate alone ignores proofs');
});

test('proofs: a row with no Fail proof: path is reported on the row', () => {
  const text = mut('; Fail proof: proofs/T1.txt', '', PROVED);
  const [, f] = proved({}, text);
  assert.deepEqual(f.map((x) => [x.rule, x.line, x.message]), [['no-fail-proof', t1, 'T1 Alpha: no Fail proof: path']]);
});

test('proofs: a bare path ends at whitespace, a semicolon or a pipe; a missing file is reported with its path', () => {
  for (const [from, to] of [['Fail proof: proofs/T1.txt |', 'Fail proof: proofs/T1.txt; more |'], ['Fail proof: proofs/T1.txt |', 'Fail proof: `proofs/T1.txt` |']]) assert.deepEqual(proved({}, mut(from, to, PROVED))[1], [], to);
  const [, f] = proved({ 'T1.txt': false });
  assert.deepEqual(f.map((x) => [x.line, x.message]), [[t1, 'T1 Alpha: fail proof proofs/T1.txt not found']]);
});

test('proofs: a proof recorded for another command is reported; the validator commands are read like the gate reads them', () => {
  const [, f] = proved({ 'A1.txt': { command: 'node other.mjs' } });
  assert.deepEqual(f.map((x) => [x.line, x.message]), [[a1, 'A1 Audit: fail proof was recorded for another command']]);
  const piped = mut('`node check.mjs`', '`set -o pipefail; node check.mjs \\| head -2`', PROVED);
  assert.deepEqual(proved({ 'A1.txt': { command: 'set -o pipefail; node check.mjs | head -2' } }, piped)[1], []);
  assert.deepEqual(proved({ 'T1.txt': { command: 'node --test a.test.mjs ' } })[1], [], 'compared after trim');
});

test('proofs: no mutant line and a passing exit are reported', () => {
  assert.deepEqual(proved({ 'T1.txt': { mutant: null } })[1].map((x) => [x.line, x.message]), [[t1, 'T1 Alpha: fail proof names no mutant']]);
  assert.deepEqual(proved({ 'T1.txt': { mutant: '  ' } })[1].map((x) => x.message), ['T1 Alpha: fail proof names no mutant']);
  for (const exit of [0, null]) assert.deepEqual(proved({ 'A1.txt': { exit } })[1].map((x) => [x.line, x.message]), [[a1, 'A1 Audit: fail proof does not show a failing exit']], String(exit));
});

test('proofs: a dropped task row is skipped, and the proof is found from the plan folder or a repo', () => {
  const dropped = mut('| T1 Alpha | pending |', '| T1 Alpha | dropped |', mut('; Fail proof: proofs/T1.txt', '', PROVED));
  assert.deepEqual(proved({}, dropped)[1], []);
  const repo = tmp('repo');
  const file = place(PROVED);
  writeProof(repo, 'T1.txt');
  writeProof(path.dirname(file), 'A1.txt');
  assert.deepEqual(proofsText(PROVED, { file, repos: [repo] }), []);
  assert.equal(proofsText(PROVED, { file, repos: [] }).length, 1);
});

test('--proofs: with --gate it adds only no-fail-proof findings; alone it skips the gate rules', () => {
  const text = mut('Shell: Git Bash\n', '', PROVED);
  const file = place(text);
  const dir = path.dirname(file);
  writeProof(dir, 'A1.txt');
  const gated = cli(['--gate', '--proofs', file]);
  assert.equal(gated.status, 1);
  assert.ok(gated.lines.includes(`${file}:${at(text, '| T1 Alpha')}: no-fail-proof: T1 Alpha: fail proof proofs/T1.txt not found`), gated.stdout);
  assert.ok(gated.lines.some((l) => l.includes(': no-shell: ')), gated.stdout);
  const alone = cli(['--proofs', file]);
  assert.equal(alone.status, 1);
  assert.ok(alone.lines.some((l) => l.includes(': no-fail-proof: ')) && !alone.lines.some((l) => l.includes(': no-shell: ')), alone.stdout);
  writeProof(dir, 'T1.txt');
  const ok = cli(['--proofs', file]);
  assert.equal(ok.status, 0, ok.stdout);
  assert.equal(ok.lines.at(-1), 'plan-lint: PASS');
});

test('--proofs: a plan without the flag gets no no-fail-proof finding, and a board gets none with it', () => {
  const file = place(PROVED);
  const r = cli(['--gate', file]);
  assert.ok(!r.stdout.includes('no-fail-proof'), r.stdout);
  const board = place('# Board\n\n| Task | State | Validator | Updated |\n| --- | --- | --- | --- |\n| T1 Alpha | done | `node a.mjs` | 2026-12-15 |\n');
  const b = cli(['--proofs', board]);
  assert.equal(b.status, 0, b.stdout);
});

const prove = (args, o = {}) => cli(args, o);
const outFile = () => path.join(tmp('proof'), 'deep', 'p.txt');

test('proof: --prove writes the file shape and exits 0 when the command fails', () => {
  const out = outFile();
  const r = prove(['--prove', out, '--mutant', 'the header is gone', '--', 'echo out1; echo err1 >&2; exit 3']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stdout.trim(), `prove: FAILED AS EXPECTED (exit 3) -> ${out}`);
  const lines = fs.readFileSync(out, 'utf8').split(/\r?\n/).filter((l, i, a) => i < a.length - 1 || l);
  assert.equal(lines[0], 'proof: command echo out1; echo err1 >&2; exit 3');
  assert.equal(lines[1], 'proof: mutant the header is gone');
  assert.match(lines[2], /^proof: cwd /);
  assert.equal(fs.realpathSync.native(lines[2].slice('proof: cwd '.length)), fs.realpathSync.native(scratch));
  assert.deepEqual(lines.slice(3), ['out1', 'err1', 'proof: exit 3']);
});

test('proof: --prove exits 1 on a passing command and still writes the file', () => {
  const out = outFile();
  const r = prove(['--prove', out, '--mutant', 'nothing is broken', '--', 'true']);
  assert.equal(r.status, 1);
  assert.equal(r.stdout.trim(), 'prove: the command passed on the mutant; it cannot be shown to fail');
  assert.equal(fs.readFileSync(out, 'utf8').trimEnd().split(/\r?\n/).at(-1), 'proof: exit 0');
});

test('proof: --prove usage errors exit 2: no out, no or empty mutant, no --, empty command, files, --gate, --score', () => {
  const f = place(GOOD);
  const o = outFile();
  const cases = [
    ['--prove'],
    ['--prove', '--mutant', 'm', '--', 'true'],
    ['--prove', o, '--', 'true'],
    ['--prove', o, '--mutant', '--', 'true'],
    ['--prove', o, '--mutant', '', '--', 'true'],
    ['--prove', o, '--mutant', '  ', '--', 'true'],
    ['--prove', o, '--mutant', 'm', 'true'],
    ['--prove', o, '--mutant', 'm', '--'],
    ['--prove', o, '--mutant', 'm', '--', ''],
    ['--prove', o, '--mutant', 'm', f, '--', 'true'],
    ['--prove', o, '--mutant', 'm', '--gate', '--', 'true'],
    ['--prove', o, '--mutant', 'm', '--score', f, '--', 'true'],
  ];
  for (const args of cases) {
    const r = prove(args);
    assert.equal(r.status, 2, JSON.stringify(args));
    assert.match(r.stderr, /usage: node tools\/plan-lint\/plan-lint\.mjs/);
  }
  assert.ok(!fs.existsSync(o));
});

test('proof: --prove exits 3 when bash cannot be started', () => {
  const r = spawnSync(process.execPath, [script, '--prove', outFile(), '--mutant', 'm', '--', 'true'], { encoding: 'utf8', cwd: scratch, env: { ...process.env, PATH: '', Path: '' } });
  assert.equal(r.status, 3, r.stdout + r.stderr);
});

// ---- correction batch ---------------------------------------------------------------------------------------------

test('masked-exit: pipefail exempts a filter pipe only as a leading set command', () => {
  for (const v of ['npm test -- pipefail \\| tail -3', 'set +o pipefail; npm test \\| tail -3', 'npm test \\| tail -3; set -o pipefail', 'echo pipefail; npm test \\| tail -3']) {
    const t = withValidator(`\`${v}\``);
    assert.deepEqual(found(t), [['masked-exit', at(t, '| T1 Alpha')]], v);
  }
  for (const v of ['set -euo pipefail; npm test \\| tail -3', 'set -o pipefail && npm test \\| tail -3', 'set -eo pipefail; npm test \\| grep ok']) assert.deepEqual(found(withValidator(`\`${v}\``)), [], v);
});

test('masked-exit and keyword-check ignore text inside quoted strings', () => {
  for (const v of ['node -e \'console.log("; echo x")\'', 'node t.mjs "x \\|\\| true"', 'node t.mjs --test-name-pattern="^(parses\\|head parser)"', "node t.mjs 'a \\| tail'"]) assert.deepEqual(found(withValidator(`\`${v}\``)), [], v);
  const kw = withValidator('`grep -c "a\\|b" f`');
  assert.deepEqual(found(kw), [['keyword-check', at(kw, '| T1 Alpha')]]);
  const unquoted = withValidator('`node t.mjs "ok"; echo done`');
  assert.deepEqual(found(unquoted), [['masked-exit', at(unquoted, '| T1 Alpha')]]);
});

test('the Expected: fallback reads only its own cell', () => {
  const head = '| Task | State | Validator | Detail | Updated |\n| --- | --- | --- | --- | --- |\n';
  const mk = (e) => mut(/\| Task \| State[\s\S]*?\| 2026-12-15 \|\n/.exec(GOOD)[0], `${head}| T1 Alpha | pending | \`node a.mjs\` | S1; depends on none; est 30 min; risk high; Expected: ${e} | 2026-12-15 |\n`);
  assert.deepEqual(found(mk('tests pass')), [['inexact-expected', at(mk('tests pass'), '| T1 Alpha')]]);
  assert.deepEqual(found(mk('12 passed')), []);
  assert.deepEqual(found(mk('some \\| 12')), [['inexact-expected', at(mk('some \\| 12'), '| T1 Alpha')]]);
});

test('final-review rows with no validator or no Expected are reported', () => {
  const row = at(GOOD, '| A1 Audit');
  const noValidator = mut('| `node check.mjs` |', '|  |');
  assert.deepEqual(found(noValidator), [['no-validator', row]]);
  assert.equal(run(noValidator)[0].message, 'A1 Audit has no validator');
  assert.deepEqual(found(mut('| `node check.mjs` |', '| TBD |')), [['no-validator', row]]);
  const noExpected = mut('| `AUDIT OK` |', '|  |');
  assert.deepEqual(found(noExpected), [['no-expected', row]]);
  assert.equal(run(noExpected)[0].message, 'A1 Audit has no Expected');
});

test('risks: an indented top-level bullet is still a top-level item', () => {
  const indented = GOOD.replace(/^(- R\d .*)$/gm, '  $1');
  assert.deepEqual(found(indented), []);
  const r4 = '  - R4 Extra: something may go wrong.';
  const t = mut('\n\n## Log', `\n${r4}\n\n## Log`, indented);
  assert.deepEqual(found(t), [['risk-unanswered', at(t, r4)]]);
});

test('evidence: locators are checked on the lead and on later paragraphs, not only in items', () => {
  const lead = mut('## Evidence\n', '## Evidence\nSee `no/such.js:999999` first.\n');
  assert.deepEqual(found(lead), [['bad-locator', at(lead, 'See ')]]);
  const later = mut('- E2 OWNER-SAID: the owner wants it quick.\n', '- E2 OWNER-SAID: the owner wants it quick.\n\nNote: `no/such.js:5` too.\n');
  assert.deepEqual(found(later), [['bad-locator', at(later, 'Note: ')]]);
  const fenced = mut('- E2 OWNER-SAID: the owner wants it quick.\n', '- E2 OWNER-SAID: the owner wants it quick.\n\n~~~\nno/such.js:5\n~~~\n');
  assert.deepEqual(found(fenced), []);
});

// Findings [rule, line, message] for a plan whose first evidence item cites `cite`, with `files` created beside the plan.
function cited(cite, files = {}) {
  const t = mut('(`notes.txt:3`)', `(${cite})`);
  const file = place(t);
  for (const [name, text] of Object.entries(files)) {
    const f = path.join(path.dirname(file), name);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
  }
  return gateText(t, { file, repos: [] }).map((f) => [f.rule, f.line, f.message]);
}

test('locators: a backticked path with spaces is one locator', () => {
  const line = at(GOOD, '- E1 VERIFIED');
  const files = { 'my dir/notes.txt': TEN };
  assert.deepEqual(cited('`my dir/notes.txt:3`', files), []);
  assert.deepEqual(cited('`my dir/notes.txt:3-4`', files), []);
  assert.deepEqual(cited('`my dir/notes.txt:99`', files), [['bad-locator', line, '`my dir/notes.txt:99` beyond its 10 lines']]);
  assert.deepEqual(cited('`my dir/none.txt:3`', files), [['bad-locator', line, '`my dir/none.txt` not found']]);
});

test('locators: a dotfile name is a locator', () => {
  const line = at(GOOD, '- E1 VERIFIED');
  const files = { '.gitignore': 'a\nb\nc\n' };
  assert.deepEqual(cited('`.gitignore:2`', files), []);
  assert.deepEqual(cited('`.gitignore:99`', files), [['bad-locator', line, '`.gitignore:99` beyond its 3 lines']]);
});

test('locators: a token with no path separator that is found nowhere is skipped; one with a separator is reported', () => {
  const line = at(GOOD, '- E1 VERIFIED');
  for (const cite of ['api.example.com:443', 'localhost:3000', 'host:8080 and v1.2:3', 'missing.txt:3', '`db.internal:5432`']) assert.deepEqual(cited(`\`notes.txt:3\` and ${cite}`), [], cite);
  assert.deepEqual(cited('`src/missing.txt:3`'), [['bad-locator', line, '`src/missing.txt` not found']]);
  assert.deepEqual(cited('src\\missing.txt:3').map((f) => f[0]), ['bad-locator']);
  assert.deepEqual(cited('`notes.txt:3`'), []);
});

test('locators: a line number below 1 or a range that ends before it starts is invalid', () => {
  const line = at(GOOD, '- E1 VERIFIED');
  for (const cite of ['notes.txt:0', 'notes.txt:5-3', 'notes.txt:0-4']) {
    assert.deepEqual(cited(`\`${cite}\``), [['bad-locator', line, `${cite} is not a valid line range`]], cite);
  }
  assert.deepEqual(cited('`notes.txt:4-4` and `notes.txt:1`'), []);
});

// ---- fail proofs: one command per row, exact exit range -----------------------------------------------------------

test('proofs: a validator with more than one command cannot have a fail proof', () => {
  const two = mut(TASK, '`node --test a.test.mjs` and `node other.mjs`', PROVED);
  const [, f] = proved({}, two);
  assert.deepEqual(f.map((x) => [x.rule, x.line, x.message]), [['no-fail-proof', t1, 'T1 Alpha: validator has 2 commands; a fail proof needs one']]);
});

test('proofs: a validator cell with no backticks is compared as written, stars and escaped pipes included', () => {
  const star = mut(TASK, 'node --test tools/*.test.mjs', PROVED);
  assert.deepEqual(proved({ 'T1.txt': { command: 'node --test tools/*.test.mjs' } }, star)[1], []);
  assert.equal(proved({ 'T1.txt': { command: 'node --test tools/x.test.mjs' } }, star)[1].length, 1);
  const piped = mut(TASK, 'node a.mjs \\| head', PROVED);
  assert.deepEqual(proved({ 'T1.txt': { command: 'node a.mjs | head' } }, piped)[1], []);
});

test('proofs: only a failing exit from 1 to 125 is a proof', () => {
  for (const exit of [126, 127, 128, 255, 3840, -1]) {
    assert.deepEqual(proved({ 'T1.txt': { exit } })[1].map((x) => x.message), ['T1 Alpha: fail proof does not show a failing exit'], String(exit));
  }
  for (const exit of [1, 3, 125]) assert.deepEqual(proved({ 'T1.txt': { exit } })[1], [], String(exit));
});

// ---- prove: one quoted argument, signals --------------------------------------------------------------------------

test('proof: --prove takes the command as one argument and records it verbatim', () => {
  const out = outFile();
  const command = "printf '%s\\n' 'a  b'; exit 3";
  const r = prove(['--prove', out, '--mutant', 'm', '--', command]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const lines = fs.readFileSync(out, 'utf8').split(/\r?\n/);
  assert.equal(lines[0], `proof: command ${command}`);
  assert.deepEqual(lines.slice(3, 5), ['a  b', 'proof: exit 3']);
});

test('proof: --prove with more than one argument after -- exits 2 and writes nothing', () => {
  const o = outFile();
  for (const args of [['--prove', o, '--mutant', 'm', '--', 'echo', 'hi'], ['--prove', o, '--mutant', 'm', '--', 'true', '']]) {
    const r = prove(args);
    assert.equal(r.status, 2, JSON.stringify(args));
    assert.match(r.stderr, /prove: pass the command as one quoted argument/);
  }
  assert.ok(!fs.existsSync(o));
});

test('proof: --prove records a command ended by a signal and exits 1', { skip: process.platform === 'win32' && 'a Windows child never reports a signal' }, () => {
  const out = outFile();
  const r = prove(['--prove', out, '--mutant', 'm', '--', 'kill -TERM $$']);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(fs.readFileSync(out, 'utf8').trimEnd().split(/\r?\n/).at(-1), 'proof: exit signal SIGTERM');
});

test('task-no-estimate: a live task or final-review row needs the exact est <n> min token', () => {
  const row = (text) => at(text, '| T1 Alpha');
  for (const bad of ['est 0 min', 'estimate 45 minutes', 'est 30min', 'est: 30 min', 'est 30 minutes', 'forest 30 min']) {
    const t = mut('est 30 min', bad);
    assert.deepEqual(found(t), [['task-no-estimate', row(t)]], bad);
    assert.equal(run(t)[0].message, 'T1 Alpha has no est <n> min');
  }
  const none = mut('; est 30 min', '');
  assert.deepEqual(found(none), [['task-no-estimate', row(none)]]);
  const finalRow = mut('| est 20 min |', '|  |');
  assert.deepEqual(found(finalRow), [['task-no-estimate', at(finalRow, '| A1 Audit')]]);
  assert.equal(run(finalRow)[0].message, 'A1 Audit has no est <n> min');
  assert.deepEqual(found(mut('est 30 min', 'est 5 min; also est 45 min')), []);
});

test('task-no-estimate: dropped rows and fenced example rows carry no finding', () => {
  const dropped = mut('| T1 Alpha | pending |', '| T1 Alpha | dropped |').replace('; est 30 min', '');
  assert.deepEqual(found(dropped).filter((f) => f[0] === 'task-no-estimate'), []);
  const fenced = mut('## Risks', '```\n| T9 Example | pending | `node x.mjs` | `OK 1` | depends on none |\n```\n\n## Risks');
  assert.deepEqual(found(fenced), []);
  const droppedFinal = mut('| A1 Audit | pending |', '| A1 Audit | dropped |').replace('| est 20 min |', '|  |');
  assert.deepEqual(found(droppedFinal).filter((f) => f[0] === 'task-no-estimate'), []);
});

test('task-no-estimate: the exported estimateRows lists live rows with their minutes', () => {
  assert.deepEqual(gate.estimateRows(GOOD).map((r) => [r.name, r.minutes]), [['T1 Alpha', 30], ['A1 Audit', 20]]);
  assert.deepEqual(gate.estimateRows(mut('est 30 min', 'est 0 min')).map((r) => r.minutes), [null, 20]);
});

test('task-no-estimate: reported with --gate only, with the file and line', () => {
  const noEst = mut('; est 30 min', '');
  const f = place(noEst);
  const gated = spawnSync(process.execPath, [script, f, '--gate'], { encoding: 'utf8' });
  assert.match(gated.stdout, new RegExp(`plan\\.md:${at(noEst, '| T1 Alpha')}: task-no-estimate: T1 Alpha has no est <n> min`));
  assert.notEqual(gated.status, 0);
  const plain = spawnSync(process.execPath, [script, f], { encoding: 'utf8' });
  assert.doesNotMatch(plain.stdout, /task-no-estimate/);
});
