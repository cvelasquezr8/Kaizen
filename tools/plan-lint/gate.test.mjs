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
  'Depends on: none',
  'Production code: no',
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

// ---- production code and failure logs -----------------------------------------------------------------------------

const PRODUCTION = 'Production code: no';
const COLUMNS = ['Failure point', 'Event', 'Level', 'Ids', 'Cause', 'Decision', 'Upstream status'];
const ROW = ['export fails', 'export_failed', 'error', 'account_id, request_id', 'storage timeout', 'retry twice, then fail', 'HTTP 503'];
const [FAILURE_POINT, EVENT, LEVEL, IDS, CAUSE, DECISION, UPSTREAM] = [0, 1, 2, 3, 4, 5, 6];
const failureSection = (rows = [ROW], cols = COLUMNS) => [
  '## Failure and logs',
  `| ${cols.join(' | ')} |`,
  `| ${cols.map(() => '---').join(' | ')} |`,
  ...rows.map((r) => `| ${r.join(' | ')} |`),
  '',
  '',
].join('\n');
const production = (section = failureSection(), base = GOOD) => mut('## Tasks', `${section}## Tasks`, mut(PRODUCTION, 'Production code: yes', base));
const withCell = (i, value, row = ROW) => row.map((c, j) => (j === i ? value : c));
const withCells = (...pairs) => pairs.reduce((row, [i, v]) => withCell(i, v, row), ROW);
const failureRow = (t) => at(t, '## Failure and logs') + 3;
const failing = (cells, rule = 'no-failure-logs') => {
  const t = production(failureSection([cells]));
  assert.deepEqual(found(t), [[rule, failureRow(t)]], cells.join(' | '));
};
const passing = (cells) => assert.deepEqual(found(production(failureSection([cells]))), [], cells.join(' | '));
const read = (rel) => fs.readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
const flat = (t) => t.replace(/\s+/g, ' ');
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
// Values built at run time: the method checks scan tool sources for literal email addresses.
const EMAIL = ['jane.doe', 'example.com'].join('@');
const PHONES = [['555', '123', '4567'].join('-'), `(${555}) ${123}-${4567}`, ['+1', '555', '123', '4567'].join(' '), '5551234567'];

test('logs: missing production line fails', () => {
  assert.deepEqual(found(mut(`${PRODUCTION}\n`, '')), [['no-production-line', 1]]);
  for (const bad of ['Production cod: no', 'Production code: maybe', 'Production code:', 'Production code yes', 'Production code: yess']) {
    assert.deepEqual(found(mut(PRODUCTION, bad)), [['no-production-line', 1]], bad);
  }
  assert.deepEqual(found(mut(`${PRODUCTION}\n`, '```\nProduction code: no\n```\n')), [['no-production-line', 1]], 'inside a fence');
  const late = mut('## Evidence\n', '## Evidence\nProduction code: no\n', mut(`${PRODUCTION}\n`, ''));
  assert.deepEqual(found(late), [['no-production-line', 1]], 'after the first heading');
  assert.match(run(mut(`${PRODUCTION}\n`, ''))[0].message, /Production code: yes or Production code: no/);
  const f = place(mut(`${PRODUCTION}\n`, ''));
  const r = cli(['--gate', f]);
  assert.equal(r.status, 1);
  assert.ok(r.lines.some((l) => l.startsWith(`${f}:1: no-production-line: `)), r.stdout);
  assert.deepEqual(found(GOOD), [], 'the line before the first heading passes');
});

test('logs: conflicting production lines fail', () => {
  for (const both of ['Production code: yes\nProduction code: no', 'Production code: no\nProduction code: yes']) {
    const t = mut(PRODUCTION, both);
    assert.deepEqual(found(t), [['no-production-line', 1]], both);
    assert.match(run(t)[0].message, /conflict/);
  }
  assert.deepEqual(found(mut(PRODUCTION, 'Production code: no\nProduction code: no')), [], 'two lines that agree pass');
  const fenced = mut(`${PRODUCTION}\n`, `${PRODUCTION}\n\`\`\`\nProduction code: yes\n\`\`\`\n`);
  assert.deepEqual(found(fenced), [], 'a fenced line does not conflict');
});

test('logs: production plan without the section fails', () => {
  const noSection = mut(PRODUCTION, 'Production code: yes');
  assert.deepEqual(found(noSection), [['no-failure-logs', at(noSection, 'Production code: yes')]]);
  assert.match(run(noSection)[0].message, /## Failure and logs/);
  const noTable = production('## Failure and logs\nTBD\n\n');
  assert.deepEqual(found(noTable), [['no-failure-logs', at(noTable, '## Failure and logs')]]);
  const fencedHeading = production('```\n## Failure and logs\n```\n');
  assert.deepEqual(found(fencedHeading), [['no-failure-logs', at(fencedHeading, 'Production code: yes')]], 'a fenced heading is no section');
  const zero = production(failureSection([]));
  assert.deepEqual(found(zero), [['no-failure-logs', at(zero, '| Failure point')]], 'a table with no rows');
});

test('logs: production plan with a full row passes', () => {
  assert.deepEqual(found(production()), []);
  assert.deepEqual(run(production().replace(/\n/g, '\r\n')), [], 'CRLF');
  passing(withCell(UPSTREAM, 'none'));
  passing(withCell(UPSTREAM, 'n/a'));
  passing(withCell(UPSTREAM, 'None'));
  assert.deepEqual(found(production().replace('Production code: yes', 'production code: YES').replace('## Failure and logs', '## failure and logs')), [], 'the line and the heading are case-insensitive');
  const two = production(failureSection([ROW, withCell(FAILURE_POINT, 'import fails')]));
  assert.deepEqual(found(two), []);
  const f = place(production());
  const r = cli(['--gate', f]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('logs: plan without production code needs no section', () => {
  assert.deepEqual(found(GOOD), []);
  const broken = mut('## Tasks', '## Failure and logs\n| Event |\n| --- |\n| none |\n\n## Tasks');
  assert.deepEqual(found(broken), [], 'a no plan is not checked for the section');
});

test('logs: missing column or placeholder cell fails', () => {
  for (let i = 0; i < COLUMNS.length; i++) {
    const cols = COLUMNS.filter((_, j) => j !== i);
    const t = production(failureSection([ROW.filter((_, j) => j !== i)], cols));
    assert.deepEqual(found(t), [['no-failure-logs', at(t, '| ' + cols[0])]], `missing ${COLUMNS[i]}`);
    assert.match(run(t)[0].message, new RegExp(COLUMNS[i]));
  }
  for (const placeholder of ['', '-', '—', 'tbd', 'TBD', 'todo', 'Todo', 'n/a', '?', 'none', 'None', '`none`']) {
    for (const i of [FAILURE_POINT, EVENT, LEVEL, IDS, CAUSE, DECISION]) failing(withCell(i, placeholder));
    if (!['none', 'None', '`none`', 'n/a'].includes(placeholder)) failing(withCell(UPSTREAM, placeholder));
  }
  for (const allowed of ['none', 'n/a', 'None', 'N/A']) passing(withCell(UPSTREAM, allowed));
  const short = production(failureSection([ROW.slice(0, 6)]));
  assert.deepEqual(found(short), [['no-failure-logs', failureRow(short)]], 'a row with a missing last cell');
});

test('logs: level outside the list fails', () => {
  for (const level of ['debug', 'info', 'warn', 'warning', 'error', 'fatal', 'critical', 'ERROR', '`warn`', 'Info']) passing(withCell(LEVEL, level));
  for (const level of ['notice', 'trace', 'err', 'warn/error', 'verbose', 'high', 'errors']) failing(withCell(LEVEL, level));
});

test('logs: snake and camel id fields count', () => {
  for (const ids of ['account_id, requestId', 'accountId, request_id', 'accountID, correlationID', 'account-id request.id', 'account_id, payload_hash', 'accountId, inputHash', 'payload hash, account id']) {
    passing(withCell(IDS, ids));
  }
});

test('logs: ids cell without two id or hash tokens fails', () => {
  for (const ids of ['account_id', 'account', 'accountid, requestid', 'account, request', 'paid, valid', 'payload hash', 'requestId', 'identifier of the account']) failing(withCell(IDS, ids));
});

test('logs: sensitive word in Ids or Event fails', () => {
  const words = ['password', 'token', 'secret', 'api key', 'private key', 'ssn', 'card number', 'cvv', 'email', 'phone', 'name', 'first name', 'last name', 'full name', 'date of birth', 'dob', 'birthdate', 'address', 'driver license', 'ip address', 'request body', 'payload', 'full body', 'user email', 'customer name', 'Password', 'API KEY'];
  for (const w of words) {
    failing(withCell(IDS, `account_id, request_id, ${w}`), 'failure-logs-sensitive');
    failing(withCell(EVENT, `logs the ${w}`), 'failure-logs-sensitive');
  }
  for (const w of ['user_email', 'userEmail', 'api_key', 'apiKey', 'customer_name', 'cardNumber']) failing(withCell(IDS, `account_id, request_id, ${w}`), 'failure-logs-sensitive');
  failing(withCell(IDS, `account_id, request_id, ${EMAIL}`), 'failure-logs-sensitive');
  failing(withCell(EVENT, `export failed for ${EMAIL}`), 'failure-logs-sensitive');
  for (const phone of PHONES) failing(withCell(IDS, `account_id, request_id, ${phone}`), 'failure-logs-sensitive');
  const both = production(failureSection([withCells([EVENT, 'logs the password'], [IDS, 'account_id, request_id, user email'])]));
  assert.deepEqual(found(both), [['failure-logs-sensitive', failureRow(both)], ['failure-logs-sensitive', failureRow(both)]], 'one finding per cell');
  assert.match(run(both)[0].message, /Event|Ids/);
  const second = production(failureSection([ROW, withCell(IDS, 'account_id, request_id, password')]));
  assert.deepEqual(found(second), [['failure-logs-sensitive', failureRow(second) + 1]]);
});

test('logs: unscanned cells may name sensitive words', () => {
  passing(withCells([CAUSE, 'expired token'], [FAILURE_POINT, 'address validation times out'], [DECISION, 'reject the email and return 400'], [UPSTREAM, 'password rejected, phone number invalid']));
});

test('logs: hash does not excuse a secret or ssn', () => {
  const never = ['password', 'token', 'secret', 'api key', 'private key', 'cvv', 'card number', 'ssn', 'phone', 'dob', 'date of birth', 'birthdate', 'name', 'first name', 'last name', 'full name', 'address', 'ip address', 'driver license'];
  for (const w of never) failing(withCell(IDS, `account_id, request_id, ${w} hash`), 'failure-logs-sensitive');
  for (const w of ['payload', 'request body', 'full body', 'email']) passing(withCell(IDS, `account_id, ${w} hash`));
  passing(withCell(EVENT, 'email hash mismatch'));
});

test('logs: runtime ids and near misses pass', () => {
  passing(withCell(IDS, 'account id, request id, correlation id, producer id, payload hash, token count, email hash'));
  for (const ids of ['account id, request id, name length', 'account id, request id, address type', 'account id, request id, password length', 'account id, request id, email count', 'account_id, request_id, phoneType', 'account id, request id, secret id', 'account id, request id, card number type']) passing(withCell(IDS, ids));
  passing(withCell(EVENT, 'export_failed'));
  passing(withCell(EVENT, 'token count exceeded'));
  passing(withCell(EVENT, 'payload hash mismatch'));
  passing(withCell(IDS, 'account id, request id, 20261218'));
});

test('logs: template says runtime ids are data', () => {
  assert.match(flat(read('templates/plan.md')), /Runtime ids \(account, producer, request, correlation\) are data to log, not the internal ids the core bans/);
});

test('logs: template example passes the gate', () => {
  const t = read('templates/plan.md').replace(/^Production code:.*$/m, 'Production code: yes');
  assert.match(t, /^Production code: yes$/m);
  assert.match(t, /^## Failure and logs$/m);
  assert.deepEqual(gateText(t, { file: path.join(repoRoot, 'templates', 'plan.md'), repos: [repoRoot] }), []);
});

test('logs: template example without its table fails', () => {
  const full = read('templates/plan.md').replace(/^Production code:.*$/m, 'Production code: yes');
  const t = full.replace(/^## Failure and logs\n[\s\S]*?(?=^## )/m, '');
  assert.notEqual(t, full, 'the section was removed');
  assert.deepEqual(gateText(t, { file: path.join(repoRoot, 'templates', 'plan.md'), repos: [repoRoot] }).map((f) => f.rule), ['no-failure-logs']);
});

test('logs: writing-plans requires the gate for production plans', () => {
  const plans = flat(read('skills/writing-plans/SKILL.md'));
  assert.match(plans, /A production plan fills `## Failure and logs`/);
  assert.match(plans, /Run `plan-lint --gate` before every judge round/);
});

test('logs: writing-plans puts the logs question in the judge brief', () => {
  const plans = flat(read('skills/writing-plans/SKILL.md'));
  assert.match(plans, /For a production plan the orchestrator puts the logs question in the plan judge brief: "From these logs alone, could an engineer who was not here explain this failure\?"/);
});

test('logs: plural, joined and acronym sensitive fields fail', () => {
  const fields = ['user_emails', 'passwords', 'auth tokens', 'customer_names', 'addresses', 'phones', 'secrets', 'firstname', 'lastname', 'ipaddress', 'apikey', 'accesstoken', 'phonenumber', 'dateofbirth', 'cardnumber', 'privatekey', 'driverlicense', 'requestbody', 'fullbody', 'APIKey', 'clientIPAddress', 'userSSNHash', 'e-mail', 'e_mail', 'eMail', 'username', 'ssns', 'api keys', 'ip addresses', 'payloads'];
  for (const w of fields) {
    failing(withCell(IDS, `account_id, request_id, ${w}`), 'failure-logs-sensitive');
    failing(withCell(EVENT, `logs the ${w}`), 'failure-logs-sensitive');
  }
  for (const ids of ['account_id, payload_hash', 'account_id, emailHash', 'account_id, requestBodyHash', 'account_id, requestbody hash', 'account_id, emails hash', 'account_id, request_id, tokens count', 'account_id, request_id, usernames length']) passing(withCell(IDS, ids));
});

test('logs: an exemption word after a separator does not count', () => {
  for (const ids of ['customer name, id', 'email, id', 'password / length', 'token; count', 'secret, type', 'email / hash', 'password, hash']) {
    failing(withCell(IDS, `account_id, request_id, ${ids}`), 'failure-logs-sensitive');
  }
  failing(withCell(EVENT, 'password / length'), 'failure-logs-sensitive');
  passing(withCell(IDS, 'account_id, request_id, name length, token count, secret type, email hash'));
});

test('logs: every failure table in the section is checked', () => {
  const table = (rows) => failureSection(rows).replace('## Failure and logs\n', '');
  const second = production(`${failureSection([ROW])}### Import\n${table([withCell(LEVEL, 'notice')])}`);
  assert.deepEqual(found(second), [['no-failure-logs', at(second, 'notice')]], 'a bad level in a second table');
  const password = production(`${failureSection([ROW])}### Import\n${table([withCell(IDS, 'account_id, request_id, password')])}`);
  assert.deepEqual(found(password), [['failure-logs-sensitive', at(password, ', password')]], 'a password in a second table');
  const section = production(`${failureSection([ROW])}${failureSection([withCell(CAUSE, 'tbd')])}`);
  assert.deepEqual(found(section), [['no-failure-logs', at(section, '| tbd |')]], 'a placeholder in a second section');
  const empty = production(`${failureSection([ROW])}### Import\n${table([])}`);
  assert.deepEqual(found(empty), [['no-failure-logs', at(empty, '### Import') + 1]], 'a second table with no row');
  assert.deepEqual(found(production(`${failureSection([ROW])}### Import\n${table([ROW])}`)), [], 'two full tables');
  assert.deepEqual(found(production(`${failureSection([ROW])}${failureSection([ROW])}`)), [], 'two full sections');
  const note = production(`## Failure and logs\n| Note | Owner |\n| --- | --- |\n| x | y |\n\n${table([ROW])}`);
  assert.deepEqual(found(note), [], 'another table before the full one does not hide it');
  const partial = production('## Failure and logs\n| Event | Note |\n| --- | --- |\n| x | y |\n\n| Level | Note |\n| --- | --- |\n| y | z |\n\n');
  assert.deepEqual(found(partial), [['no-failure-logs', at(partial, '| Event | Note |')]], 'a missing column is reported once, when no table has them all');
});

test('logs: emphasised or punctuated placeholders are empty', () => {
  for (const p of ['_tbd_', 'TBD.', 'None.', 'N/A.', '--', '–', '...', '<tbd>', '*todo*', '~none~', 'n/a:', '**?**', '<none>']) {
    for (const i of [FAILURE_POINT, EVENT, LEVEL, IDS, CAUSE, DECISION]) failing(withCell(i, p));
    if (!/none|n\/a/i.test(p)) failing(withCell(UPSTREAM, p));
  }
  for (const ok of ['None.', 'N/A.', '_none_', '<n/a>']) passing(withCell(UPSTREAM, ok));
  failing(withCell(UPSTREAM, '...'));
});

test('logs: a fenced heading does not end the header', () => {
  const fenced = '```\n## Notes\n```\n';
  assert.deepEqual(found(mut(PRODUCTION, `${fenced}${PRODUCTION}`)), []);
  assert.deepEqual(found(mut(PRODUCTION, `${fenced}${PRODUCTION}`).replace('Production code: no', 'Production code: yes')).map((f) => f[0]), ['no-failure-logs']);
  assert.deepEqual(found(mut(`${PRODUCTION}\n`, '## Notes\nProduction code: no\n')), [['no-production-line', 1]], 'a real heading does end it');
});

test('logs: commented or indented production line does not count', () => {
  for (const line of ['<!-- Production code: no -->', '<!--\nProduction code: no\n-->', '    Production code: no', '\tProduction code: no']) {
    assert.deepEqual(found(mut(PRODUCTION, line)), [['no-production-line', 1]], JSON.stringify(line));
  }
  assert.deepEqual(found(mut(PRODUCTION, '<!-- note -->\n   Production code: no')), [], 'three spaces and an earlier comment');
  assert.deepEqual(found(mut(PRODUCTION, 'Production code: no\n<!-- Production code: yes -->')), [], 'a commented line does not conflict');
  assert.deepEqual(found(mut(PRODUCTION, '<!--\nnote\n-->\nProduction code: no')), [], 'a comment that closes');
});

test('logs: raw phone and local email values fail', () => {
  const values = [`(${555})${123}-${4567}`, ['+44', '20', '7946', '0958'].join(' '), ['555', '123', '4567'].join('.'), ['jane', 'localhost'].join('@'), ['j', 'host'].join('@'), ['1', '555', '123', '4567'].join('-'), `${['555', '123', '4567'].join('-')}x89`, `${['555', '123', '4567'].join('-')} ext 12`];
  for (const v of values) {
    failing(withCell(IDS, `account_id, request_id, ${v}`), 'failure-logs-sensitive');
    failing(withCell(EVENT, `export failed for ${v}`), 'failure-logs-sensitive');
  }
  passing(withCell(IDS, 'account_id, request_id, 2026-12-18, 12345, v1.2.3, 555-1234, 020 7946 0958'));
});

test('logs: words that only contain a term pass', () => {
  for (const w of ['filename', 'tokenizer', 'hostname', 'namespace', 'addressable', 'secretary', 'passwordless', 'phoneme', 'rename', 'emailing', 'file name', 'host name', 'file_name', 'fileName', 'hostName', 'file names']) {
    passing(withCell(IDS, `account_id, request_id, ${w}`));
    passing(withCell(EVENT, `${w}_failed`));
  }
  for (const w of ['display name', 'user name', 'profile name']) failing(withCell(IDS, `account_id, request_id, ${w}`), 'failure-logs-sensitive');
});

test('logs: split, camel and possessive spellings of listed terms fail', () => {
  for (const w of ['birthDate', 'birth_date', 'birth date', 'drivers_license', 'driversLicense', "driver's license", 'drivers license number', 'request bodies', 'dates of birth']) {
    failing(withCell(IDS, `account_id, request_id, ${w}`), 'failure-logs-sensitive');
    failing(withCell(EVENT, `logs the ${w}`), 'failure-logs-sensitive');
  }
  passing(withCell(IDS, 'account_id, request bodies hash'));
});

test('logs: plural ids and identifiers count', () => {
  for (const ids of ['account_ids, request_ids', 'account_identifier, request_identifier', 'accountIDs, requestIdentifiers', 'payload hashes, account id', 'account_id, input_hashes']) passing(withCell(IDS, ids));
  for (const ids of ['account_ids', 'identifier', 'ids']) failing(withCell(IDS, ids));
});

test('logs: a comment marker in code does not hide the production line', () => {
  assert.deepEqual(found(mut(PRODUCTION, 'Use `<!--` to open a comment.\nProduction code: no')), []);
  assert.deepEqual(found(mut(PRODUCTION, '```\n<!--\n```\nProduction code: no')), []);
  assert.deepEqual(found(mut(PRODUCTION, '<!--\nProduction code: no')), [['no-production-line', 1]], 'a real comment that never closes still hides it');
});

test('logs: a commented failure section does not count', () => {
  const whole = production(`<!--\n${failureSection()}-->\n`);
  assert.deepEqual(found(whole), [['no-failure-logs', at(whole, 'Production code: yes')]]);
  const heading = production(`<!-- ## Failure and logs -->\n${failureSection().replace('## Failure and logs\n', '')}`);
  assert.deepEqual(found(heading), [['no-failure-logs', at(heading, 'Production code: yes')]]);
  const table = production(`## Failure and logs\n<!--\n${failureSection().replace('## Failure and logs\n', '')}-->\n`);
  assert.deepEqual(found(table), [['no-failure-logs', at(table, '## Failure and logs')]]);
  const bad = production(`${failureSection()}<!--\n${failureSection([withCell(LEVEL, 'notice')])}-->\n`);
  assert.deepEqual(found(bad), [], 'a commented second section is not read');
});

test('logs: lookalike letters in logged fields fail', () => {
  const cyrillic = `${String.fromCodePoint(0x435)}mail`;
  const fullwidth = [0xff45, 0xff4d, 0xff41, 0xff49, 0xff4c].map((c) => String.fromCodePoint(c)).join('');
  const greek = `passw${String.fromCodePoint(0x3bf)}rd`;
  failing(withCell(IDS, `account_id, request_id, ${cyrillic}`), 'failure-logs-sensitive');
  failing(withCell(EVENT, `${cyrillic}_sent`), 'failure-logs-sensitive');
  failing(withCell(IDS, `account_id, request_id, ${fullwidth}`), 'failure-logs-sensitive');
  failing(withCell(EVENT, `${greek} rejected`), 'failure-logs-sensitive');
  assert.match(run(production(failureSection([withCell(IDS, `account_id, request_id, ${fullwidth}`)])))[0].message, /names "email"/, 'fullwidth letters are read as ASCII first');
  failing(withCell(EVENT, `caf${String.fromCodePoint(0xe9)}_closed`), 'failure-logs-sensitive');
  const t = production(failureSection([withCell(IDS, `account_id, request_id, ${cyrillic}`)]));
  assert.match(run(t)[0].message, /non-ASCII letters in a logged field/);
  assert.deepEqual(found(production(failureSection([withCell(CAUSE, `${cyrillic} bounced`)]))), [], 'other cells are not scanned');
});

// ---- depends-not-on-main: the work a plan depends on is on origin/main -------------------------------------------------

const GIT_ID = ['-c', 'user.name=Test', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false'];
function git(cwd, ...args) {
  const r = spawnSync('git', [...GIT_ID, ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}
const commit = (cwd, message) => {
  git(cwd, 'commit', '-q', '--allow-empty', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
};
// A repo whose origin is a throw-away bare repo, with `count` commits pushed to origin/main; returns the repo and those shas.
function remoteRepo(count = 2) {
  const bare = tmp('bare');
  git(bare, 'init', '-q', '--bare');
  git(bare, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  const work = tmp('work');
  git(work, 'init', '-q');
  git(work, 'remote', 'add', 'origin', bare);
  git(work, 'checkout', '-q', '-B', 'main');
  const shas = Array.from({ length: count }, (_, i) => commit(work, `pushed ${i}`));
  git(work, 'push', '-q', 'origin', 'main');
  return { work, shas };
}
const NONE = 'Depends on: none';
const dependsFindings = (line, repos = []) => {
  const t = mut(NONE, line);
  return run(t, { repos }).map((f) => [f.rule, f.line, f.message]);
};
const dependsLine = (line) => at(mut(NONE, line), line);

test('depends: none passes', () => {
  assert.deepEqual(found(GOOD), []);
  assert.deepEqual(dependsFindings('depends ON: NONE'), []);
  assert.deepEqual(dependsFindings('Depends on:   none  '), []);
  assert.deepEqual(found(mut(NONE, NONE).replace(/\n/g, '\r\n')), [], 'CRLF');
});

test('depends: ancestor of origin/main passes', () => {
  const { work, shas } = remoteRepo(3);
  assert.deepEqual(dependsFindings(`Depends on: ${shas[0].slice(0, 7)}`, [work]), []);
  assert.deepEqual(dependsFindings(`Depends on: ${shas[0].slice(0, 7)} ${shas[1]}`, [work]), [], 'several shas, short and full');
  assert.deepEqual(dependsFindings(`Depends on: ${shas[0].slice(0, 7).toUpperCase()}`, [work]), [], 'hex in any case');
});

test('depends: origin/main tip passes', () => {
  const { work, shas } = remoteRepo(2);
  assert.deepEqual(dependsFindings(`Depends on: ${shas.at(-1)}`, [work]), []);
  assert.deepEqual(dependsFindings(`Depends on: ${shas.at(-1).slice(0, 7)}`, [work]), []);
});

test('depends: local-only commit fails', () => {
  const { work, shas } = remoteRepo(1);
  const local = commit(work, 'not pushed');
  const line = `Depends on: ${shas[0].slice(0, 7)} ${local.slice(0, 7)}`;
  assert.deepEqual(dependsFindings(line, [work]), [['depends-not-on-main', dependsLine(line), `${local.slice(0, 7)} is not on origin/main`]]);
});

test('depends: feature branch commit fails', () => {
  const { work } = remoteRepo(1);
  git(work, 'checkout', '-q', '-b', 'feature');
  const onFeature = commit(work, 'feature only');
  git(work, 'push', '-q', 'origin', 'feature');
  git(work, 'checkout', '-q', 'main');
  assert.ok(git(work, 'branch', '-r').includes('origin/feature'), 'the feature branch is a remote-tracking ref');
  const line = `Depends on: ${onFeature}`;
  assert.deepEqual(dependsFindings(line, [work]), [['depends-not-on-main', dependsLine(line), `${onFeature} is not on origin/main`]]);
});

test('depends: missing line fails', () => {
  const t = mut(`${NONE}\n`, '');
  assert.deepEqual(run(t).map((f) => [f.rule, f.line, f.message]), [['depends-not-on-main', 1, 'no Depends on line']]);
  const fenced = mut(`${NONE}\n`, `\`\`\`\n${NONE}\n\`\`\`\n`);
  assert.deepEqual(found(fenced), [['depends-not-on-main', 1]], 'inside a fence');
  const late = mut('## Evidence\n', `## Evidence\n${NONE}\n`, mut(`${NONE}\n`, ''));
  assert.deepEqual(found(late), [['depends-not-on-main', 1]], 'after the first heading');
  assert.deepEqual(found(mut(NONE, `<!-- ${NONE} -->`)), [['depends-not-on-main', 1]], 'inside a comment');
  assert.deepEqual(found(mut(NONE, `    ${NONE}`)), [['depends-not-on-main', 1]], 'indented code');
});

test('depends: malformed line fails', () => {
  const { work, shas } = remoteRepo(1);
  const sha = shas[0].slice(0, 7);
  const bad = ['Depends on: soon', 'Depends on:', 'Depends on: origin/main', `Depends on: origin/feature ${sha}`, `Depends on: none ${sha}`, `Depends on: ${sha}, ${sha}`,
    'Depends on: abc123', `Depends on: ${'a'.repeat(41)}`, `Depends on: ${sha}.`, 'Depends on: none none', 'Depends on: main'];
  for (const line of bad) {
    assert.deepEqual(dependsFindings(line, [work]), [['depends-not-on-main', dependsLine(line), 'malformed Depends on line']], line);
  }
});

test('depends: unknown sha fails', () => {
  const { work, shas } = remoteRepo(1);
  const line = `Depends on: ${shas[0].slice(0, 7)} 0123abc`;
  assert.deepEqual(dependsFindings(line, [work]), [['depends-not-on-main', dependsLine(line), '0123abc not found']]);
});

test('depends: missing origin/main fails', () => {
  const lonely = tmp('lonely');
  git(lonely, 'init', '-q');
  const sha = commit(lonely, 'no remote');
  const line = `Depends on: ${sha.slice(0, 7)} ${sha}`;
  const expected = [['depends-not-on-main', dependsLine(line), 'origin/main not found']];
  assert.deepEqual(dependsFindings(line, [lonely]), expected, 'a repo with no remote');
  assert.deepEqual(dependsFindings(line, []), expected, 'no repo at all');
  assert.deepEqual(dependsFindings(line, [path.join(scratch, 'missing-folder')]), expected, 'a folder that is not a repo');
  assert.deepEqual(dependsFindings(NONE, [lonely]), [], 'none needs no repo');
});

test('depends: line inside a fence does not count', () => {
  const { work, shas } = remoteRepo(1);
  const fenced = mut(NONE, `\`\`\`\nDepends on: ${shas[0]}\n\`\`\`\nDepends on: soon`);
  assert.deepEqual(run(fenced, { repos: [work] }).map((f) => [f.rule, f.line, f.message]), [['depends-not-on-main', at(fenced, 'Depends on: soon'), 'malformed Depends on line']], 'only the real line is read');
  const onlyFenced = mut(`${NONE}\n`, `\`\`\`\nDepends on: ${shas[0]}\n\`\`\`\n`);
  assert.deepEqual(run(onlyFenced, { repos: [work] }).map((f) => [f.rule, f.line, f.message]), [['depends-not-on-main', 1, 'no Depends on line']]);
});

test('depends: a repo that holds the sha is used among several', () => {
  const { work, shas } = remoteRepo(1);
  const lonely = tmp('lonely');
  git(lonely, 'init', '-q');
  commit(lonely, 'elsewhere');
  assert.deepEqual(dependsFindings(`Depends on: ${shas[0]}`, [lonely, work]), []);
  const local = commit(lonely, 'local only');
  const line = `Depends on: ${local}`;
  assert.deepEqual(dependsFindings(line, [work, lonely]), [['depends-not-on-main', dependsLine(line), `${local} is not on origin/main`]], 'found in a repo with no origin/main');
});

test('depends: the gate prints the finding with its file and line and exits 1', () => {
  const { work, shas } = remoteRepo(1);
  const local = commit(work, 'not pushed');
  const t = mut(NONE, `Depends on: ${local.slice(0, 7)}`);
  const f = place(t);
  const r = cli(['--gate', f, '--repo', work]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.ok(r.lines.includes(`${f}:${at(t, 'Depends on:')}: depends-not-on-main: ${local.slice(0, 7)} is not on origin/main`), r.stdout);
  const ok = cli(['--gate', place(mut(NONE, `Depends on: ${shas[0].slice(0, 7)}`)), '--repo', work]);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  const plain = cli([f, '--repo', work]);
  assert.doesNotMatch(plain.stdout, /depends-not-on-main/, 'the rule runs only with --gate');
});

test('gate: docs plan without failure logs has no finding', () => {
  const { work, shas } = remoteRepo(1);
  const template = read('templates/plan.md').replace(/^Production code:.*$/m, 'Production code: no').replace(/^Depends on:.*$/m, `Depends on: ${shas[0].slice(0, 7)}`);
  const docs = template.replace(/^## Failure and logs\n[\s\S]*?(?=^## )/m, '');
  assert.notEqual(docs, template, 'the failure section was removed');
  assert.doesNotMatch(docs, /^## Failure and logs/m);
  assert.deepEqual(gateText(docs, { file: path.join(repoRoot, 'templates', 'plan.md'), repos: [work, repoRoot] }), []);
  const production = docs.replace('Production code: no', 'Production code: yes');
  assert.deepEqual(gateText(production, { file: path.join(repoRoot, 'templates', 'plan.md'), repos: [work, repoRoot] }).map((f) => f.rule), ['no-failure-logs'], 'a production plan still needs the section');
});

// ---- worker setting -------------------------------------------------------------------------------------------------

const UNDECLARED_ROW = '| T1 Alpha | pending | `node --test a.test.mjs` | `# fail 0` | S1; worker; depends on none; est 30 min; risk high | 2026-12-15 |';
const DECLARED = mut('Shell: Git Bash', 'Shell: Git Bash\nWorker setting: declared');
// The declared plan with the task row's Detail replaced.
const detailed = (detail) => mut('S1; worker; depends on none; est 30 min; risk high', detail, DECLARED);
const lowRow = (surface, risk = 'normal') => detailed(`S1; worker sonnet/low; depends on none; est 30 min; risk ${risk}; edit surface ${surface}`);
const onRow = (t, rule) => [[rule, at(t, '| T1 Alpha')]];

test('boundary: low setting passes', () => {
  for (const surface of ['docs/a.md', 'docs/a.md (one line), config/b.yaml, c.toml', 'item folder only']) assert.deepEqual(found(lowRow(surface)), [], surface);
  assert.deepEqual(found(detailed('S1; worker sonnet/high; depends on none; est 30 min; risk high; edit surface tools/x.mjs, method/a.md')), []);
  // An abbreviation is not a file name.
  assert.deepEqual(found(detailed('S1; worker sonnet/low; depends on none; est 30 min; risk normal; one note, e.g. the header, i.e. line 1')), []);
});

test('boundary: relaunch chain passes', () => {
  assert.deepEqual(found(detailed('S1; worker sonnet/low -> sonnet/high (worker-failed); depends on none; est 30 min; risk normal')), []);
});

test('boundary: dropped row is exempt', () => {
  assert.deepEqual(found(mut(UNDECLARED_ROW, `${UNDECLARED_ROW.replace('| pending |', '| dropped |')}\n${UNDECLARED_ROW.replace('T1 Alpha', 'T2 Beta').replace('S1; worker;', 'S1; worker sonnet/high;').replace('risk high', 'risk normal')}`, DECLARED)), []);
});

test('boundary: final review row is exempt', () => {
  const t = detailed('S1; worker sonnet/high; depends on none; est 30 min; risk high');
  assert.ok(!/\| A1 Audit \|.*worker/.test(t));
  assert.deepEqual(found(t), []);
});

test('boundary: plan without the header line is exempt', () => {
  assert.deepEqual(found(GOOD), []);
  const bad = 'S1; worker sonnet/ultra; depends on none; est 30 min; risk high';
  assert.deepEqual(found(mut('S1; worker; depends on none; est 30 min; risk high', bad)), []);
  // The line counts only in the header, outside fences and comments.
  for (const hidden of ['```\nWorker setting: declared\n```', '<!-- Worker setting: declared -->', '<!--\nWorker setting: declared\n-->']) assert.deepEqual(found(mut('Shell: Git Bash', `Shell: Git Bash\n${hidden}`)), [], hidden);
  assert.deepEqual(found(mut('- E2 OWNER-SAID: the owner wants it quick.', '- E2 OWNER-SAID: the owner wants it quick.\n\nWorker setting: declared')), []);
});

test('boundary: inline row is exempt', () => {
  for (const detail of ['S1; inline; depends on none; est 30 min; risk high', 'inline; S1; depends on none; est 30 min; risk high']) assert.deepEqual(found(detailed(detail)), [], detail);
  // The word inside other prose is not the row's own item.
  const prose = detailed('S1; edits the inline help; depends on none; est 30 min; risk high');
  assert.deepEqual(found(prose), onRow(prose, 'no-worker-setting'));
  // A row that declares a setting is judged by it.
  const token = detailed('S1; inline; worker sonnet/ultra; depends on none; est 30 min; risk high');
  assert.deepEqual(found(token), onRow(token, 'bad-worker-setting'));
});

test('negative: missing setting fails', () => {
  assert.deepEqual(found(DECLARED), onRow(DECLARED, 'no-worker-setting'));
  // The token is read from the Detail cell only.
  const elsewhere = mut('| T1 Alpha |', '| T1 worker sonnet/high |', DECLARED);
  assert.deepEqual(found(elsewhere), onRow(elsewhere.replace('T1 worker', 'T1 Alpha'), 'no-worker-setting'));
});

test('negative: unknown effort fails', () => {
  const t = detailed('S1; worker sonnet/ultra; depends on none; est 30 min; risk high');
  assert.deepEqual(found(t), onRow(t, 'bad-worker-setting'));
});

test('negative: unknown model fails', () => {
  const t = detailed('S1; worker gpt/high; depends on none; est 30 min; risk high');
  assert.deepEqual(found(t), onRow(t, 'bad-worker-setting'));
});

test('negative: low on a high-risk row fails', () => {
  const t = lowRow('docs/a.md', 'high');
  assert.deepEqual(found(t), onRow(t, 'low-worker-not-eligible'));
  const relaunched = detailed('S1; worker sonnet/low -> sonnet/high (stalled); depends on none; est 30 min; risk high');
  assert.deepEqual(found(relaunched), onRow(relaunched, 'low-worker-not-eligible'));
  // A Risk column that says normal does not hide a high flag written in the Detail cell.
  const column = lowRow('docs/a.md', 'high').replace('| Detail | Updated |\n| --- | --- | --- | --- | --- | --- |\n| T1', '| Detail | Risk |\n| --- | --- | --- | --- | --- | --- |\n| T1').replace('docs/a.md | 2026-12-15 |', 'docs/a.md | normal |');
  assert.deepEqual(found(column), onRow(column, 'low-worker-not-eligible'));
});

test('negative: low on an instruction surface fails', () => {
  for (const surface of ['method/execution.md', 'CLAUDE.md', 'docs/AGENTS.md', 'CORE.md', '.kaizen/overrides.md', 'skills/tdd/notes.md', 'agents/critic.md', 'docs/MY-SKILL.md', '`method\\execution.md`', 'method/']) {
    const t = lowRow(surface);
    assert.deepEqual(found(t), onRow(t, 'low-worker-not-eligible'), surface);
  }
  // Named anywhere in the Detail cell, not only as the edit surface.
  const named = detailed('S1; worker sonnet/low; depends on none; est 30 min; risk normal; follows method/judges.md');
  assert.deepEqual(found(named), onRow(named, 'low-worker-not-eligible'));
});

test('negative: low on a code surface fails', () => {
  for (const surface of ['tools/x.mjs', 'docs/a.md, tools/x.mjs:12-20 (one line)', 'package.json', 'web/package-lock.json', 'yarn.lock', 'tsconfig.build.json', 'tools/metrics', 'src/app/']) {
    const t = lowRow(surface);
    assert.deepEqual(found(t), onRow(t, 'low-worker-not-eligible'), surface);
  }
  // The Files column is the edit surface too: every entry there counts, with or without an extension.
  const withFiles = (cell) => detailed('S1; worker sonnet/low; depends on none; est 30 min; risk normal')
    .replace('| Expected | Detail |', '| Expected | Files | Detail |')
    .replace('| --- | --- | --- | --- | --- | --- |\n| T1', '| --- | --- | --- | --- | --- | --- | --- |\n| T1')
    .replace('| `# fail 0` |', `| \`# fail 0\` | ${cell} |`);
  for (const cell of ['src/export.js', 'docs/a.md, Makefile', '`bin/run`']) {
    const t = withFiles(cell);
    assert.deepEqual(found(t), onRow(t, 'low-worker-not-eligible'), cell);
  }
  for (const cell of ['docs/a.md, b.json', 'none', 'item folder only']) assert.deepEqual(found(withFiles(cell)), [], cell);
});

test('docs: the templates, the skill and the README show the worker token', () => {
  const plan = read('templates/plan.md');
  assert.match(plan, /^Worker setting: declared$/m);
  assert.match(plan, /^\| T1 [^\n]*; worker sonnet\/high;/m);
  const bare = plan.replace('; worker sonnet/high;', '; worker;');
  assert.deepEqual(gateText(bare, { file: path.join(repoRoot, 'templates', 'plan.md'), repos: [repoRoot] }).map((f) => f.rule), ['no-worker-setting']);
  for (const rel of ['templates/tasks.md', 'skills/writing-plans/SKILL.md', 'tools/plan-lint/README.md']) assert.match(read(rel), /worker sonnet\/high/, rel);
});

test('boundary: a heading with leading spaces ends the header', () => {
  assert.deepEqual(found(mut('Shell: Git Bash', 'Shell: Git Bash\n\n  ## Examples\nWorker setting: declared')), []);
});

test('negative: low on a bare name in the edit surface fails', () => {
  for (const surface of ['docs/a.md, Dockerfile', 'Makefile', 'skills', '`Makefile` (one line)']) {
    const t = lowRow(surface);
    assert.deepEqual(found(t), onRow(t, 'low-worker-not-eligible'), surface);
  }
  for (const surface of ['docs/a.md, none', '`docs/a.md`', 'docs/a.md (+ test)']) assert.deepEqual(found(lowRow(surface)), [], surface);
});

test('negative: low on a linked or anchored instruction path fails', () => {
  const linked = detailed('S1; worker sonnet/low; depends on none; est 30 min; risk normal; follows [instructions](CLAUDE.md)');
  for (const t of [lowRow('[guide](method/guide.md)'), lowRow('CLAUDE.md#rules'), linked]) assert.deepEqual(found(t), onRow(t, 'low-worker-not-eligible'), t);
  assert.deepEqual(found(lowRow('[notes](docs/a.md#part)')), []);
});

test('negative: an item that only starts with inline is judged', () => {
  for (const detail of [
    'S1; worker; depends on none; est 30 min; risk high; inline help text only',
    'S1; inline-help; depends on none; est 30 min; risk high',
    'S1; inline (docs) plus a worker for the check; depends on none; est 30 min; risk high',
  ]) {
    const t = detailed(detail);
    assert.deepEqual(found(t), onRow(t, 'no-worker-setting'), detail);
  }
  assert.deepEqual(found(detailed('S1; inline (hub); depends on none; est 30 min; risk high')), []);
});

test('boundary: the words risk high in another cell do not refuse low', () => {
  assert.deepEqual(found(lowRow('docs/a.md').replace('`# fail 0`', '`risk high`')), []);
  const bold = columns('docs/a.md', { detail: 'S1; worker sonnet/low; depends on none; est 30 min', risk: '**high**' });
  assert.deepEqual(found(bold), onRow(bold, 'low-worker-not-eligible'));
});

test('negative: a commented-out task table is not judged in place of the visible one', () => {
  const commented = (state) => ['<!--', '| Task | State | Validator | Expected | Detail | Updated |', '| --- | --- | --- | --- | --- | --- |',
    `| T0 Old | ${state} | \`node --test a.test.mjs\` | \`# fail 0\` | S1; depends on none; est 30 min; risk normal | 2026-12-15 |`, '-->', ''].join('\n');
  const under = (state, base) => mut('## Tasks\n\n', `## Tasks\n\n${commented(state)}\n`, base);
  assert.deepEqual(found(under('pending', detailed('S1; worker sonnet/high; depends on none; est 30 min; risk high'))), []);
  const missing = under('dropped', DECLARED);
  assert.deepEqual(found(missing), onRow(missing, 'no-worker-setting'));
});

test('negative: the unreadable message names the relaunch form', () => {
  const t = detailed('S1; worker sonnet/low -> sonnet/high; depends on none; est 30 min; risk high');
  assert.match(run(t)[0].message, /each relaunch -> <model>\/<effort> \(<event>\)/);
});

// The declared plan with a Files column, and optionally a Risk column in place of the flag in Detail.
const columns = (files, { detail = 'S1; worker sonnet/low; depends on none; est 30 min; risk normal', risk } = {}) => {
  const extra = risk ? ` | ${risk}` : '';
  return detailed(detail)
    .replace('| Expected | Detail |', `| Expected | Files${risk ? ' | Risk' : ''} | Detail |`)
    .replace('| --- | --- | --- | --- | --- | --- |\n| T1', `| --- | --- | --- | --- | --- | --- | ---${risk ? ' | ---' : ''} |\n| T1`)
    .replace('| `# fail 0` |', `| \`# fail 0\` | ${files}${extra} |`);
};

test('negative: low on an instruction path of the Files column fails', () => {
  for (const cell of ['method/execution.md', 'docs/a.md, CLAUDE.md', 'agents/critic.md']) {
    const t = columns(cell);
    assert.deepEqual(found(t), onRow(t, 'low-worker-not-eligible'), cell);
  }
});

test('negative: low on a row whose Risk column says high fails', () => {
  const t = columns('docs/a.md', { detail: 'S1; worker sonnet/low; depends on none; est 30 min', risk: 'high' });
  assert.deepEqual(found(t), onRow(t, 'low-worker-not-eligible'));
});

test('negative: a chain that ends at low is judged as low', () => {
  const t = detailed('S1; worker sonnet/high -> sonnet/low (stalled); depends on none; est 30 min; risk high');
  assert.deepEqual(found(t), onRow(t, 'low-worker-not-eligible'));
});

test('boundary: every docs and config extension is eligible for low', () => {
  for (const ext of ['md', 'txt', 'json', 'jsonc', 'yml', 'yaml', 'toml', 'ini', 'csv']) assert.deepEqual(found(lowRow(`docs/a.${ext}`)), [], ext);
});

// ---- user stories -------------------------------------------------------------------------------------------------

const crit = (id, text = 'The export keeps its header.') => `- ${id} [ticket] ${text} Confirmed: owner 2026-12-15.`;
const inPlan = (id, tasks = 'T1') => `  ${crit(id)} Validator: ${tasks}`;
const storyDoc = (...lines) => ['# Story', '', ...lines, ''].join('\n');
const HEADED = mut('Shell: Git Bash', 'Shell: Git Bash\nStory: story.md');
const NEGATIVE = 'Negative: bad input fails.';
const withCriteria = (lines, base = HEADED) => mut(NEGATIVE, [NEGATIVE, ...lines].join('\n'), base);
const COVERED = withCriteria([inPlan('AC1')]);
const DOC = storyDoc(crit('AC1'));
const SECOND_TASK = (state, validator = '`node --test b.test.mjs`') => `| T2 Beta | ${state} | ${validator} | \`# fail 0\` | S1; worker; depends on none; est 10 min | 2026-12-15 |`;
const withTask = (row, base) => mut('| 2026-12-15 |\n\n## Final', `| 2026-12-15 |\n${row}\n\n## Final`, base);

// The gate on a plan with its story files beside it.
function judged(text, stories = { 'story.md': DOC }) {
  const file = place(text);
  for (const [name, body] of Object.entries(stories)) {
    const to = path.join(path.dirname(file), name);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, body);
  }
  return gateText(text, { file, repos: [] });
}
// Exactly one finding: its rule, its line, and the id or story path its message names.
function only(findings, rule, line, named) {
  assert.deepEqual(findings.map((f) => [f.rule, f.line]), [[rule, line]], JSON.stringify(findings));
  assert.ok(findings[0].message.includes(named), findings[0].message);
}

test('story: covered criteria pass', () => {
  const wrapped = withCriteria(['  - AC1 [ticket] The export keeps', '    its header. Confirmed: owner 2026-12-15.', '<!-- not read -->', '    Validator: T1.']);
  const doc = storyDoc('## Criteria', crit('AC1'), '', '<!--', crit('AC8'), '-->', '```', crit('AC9'), '```');
  for (const eol of ['\n', '\r\n']) {
    const crlf = (t) => t.replace(/\n/g, eol);
    assert.deepEqual(judged(crlf(COVERED), { 'story.md': crlf(DOC) }), []);
    assert.deepEqual(judged(crlf(wrapped), { 'story.md': crlf(doc) }), []);
  }
  const initial = (t) => mut('owner 2026-12-15', 'Ana B. 2026-12-28', t);
  assert.deepEqual(judged(initial(COVERED), { 'story.md': initial(DOC) }), []);
});

test('story: two tasks cover one criterion', () => {
  const plan = withCriteria([inPlan('AC1', 'T1, T2')]);
  assert.deepEqual(judged(withTask(SECOND_TASK('pending'), plan)), []);
  only(judged(plan), 'criterion-no-validator', at(plan, '- AC1'), 'T2');
});

test('story: two stories in the header are both read', () => {
  const header = mut('Story: story.md', 'story: a/story.md, b/story.md', HEADED);
  const stories = { 'a/story.md': storyDoc(crit('AC1')), 'b/story.md': storyDoc(crit('AC2')) };
  assert.deepEqual(judged(withCriteria([inPlan('AC1'), inPlan('AC2')], header), stories), []);
  const short = withCriteria([inPlan('AC1')], header);
  only(judged(short, stories), 'story-no-criteria', at(short, 'story: a/'), 'AC2');
});

test('story: the plan template is unchanged', () => {
  const file = fileURLToPath(new URL('../../templates/plan.md', import.meta.url));
  const repo = fileURLToPath(new URL('../..', import.meta.url));
  assert.deepEqual(gateText(fs.readFileSync(file, 'utf8'), { file, repos: [repo] }), []);
});

test('story: a dropped or missing task fails', () => {
  const dropped = withTask(SECOND_TASK('dropped'), withCriteria([inPlan('AC1', 'T2')]));
  only(judged(dropped), 'criterion-no-validator', at(dropped, '- AC1'), 'AC1');
  const missing = withCriteria([inPlan('AC1', 'T9')]);
  only(judged(missing), 'criterion-no-validator', at(missing, '- AC1'), 'AC1');
  const empty = withTask(SECOND_TASK('pending', '-'), withCriteria([inPlan('AC1', 'T1, T2')]));
  only(judged(empty), 'criterion-no-validator', at(empty, '- AC1'), 'AC1');
});

test('story: a criterion with no validator fails', () => {
  const plan = withCriteria([`  ${crit('AC1')}`]);
  only(judged(plan), 'criterion-no-validator', at(plan, '- AC1'), 'AC1');
});

test('story: no source tag fails', () => {
  for (const tag of ['', ' [guess]']) {
    const plan = mut(' [ticket]', tag, COVERED);
    only(judged(plan), 'criterion-unsourced', at(plan, '- AC1'), 'AC1');
    // Missing on both lines it is still one finding.
    only(judged(plan, { 'story.md': mut(' [ticket]', tag, DOC) }), 'criterion-unsourced', at(plan, '- AC1'), 'AC1');
    only(judged(COVERED, { 'story.md': mut(' [ticket]', tag, DOC) }), 'criterion-unsourced', at(COVERED, '- AC1'), 'AC1');
  }
  assert.deepEqual(judged(COVERED, { 'story.md': mut('[ticket]', '[owner]', DOC) }), []);
});

test('story: a confirmation date missing in the plan fails, and so does one missing only in the story', () => {
  const bad = ['', ' Confirmed: owner.', ' Confirmed: 2026-12-15.', ' Confirmed: owner 2026-02-30.'];
  for (const said of bad) {
    const plan = mut(' Confirmed: owner 2026-12-15.', said, COVERED);
    only(judged(plan), 'criterion-unsourced', at(plan, '- AC1'), 'AC1');
    only(judged(plan, { 'story.md': mut(' Confirmed: owner 2026-12-15.', said, DOC) }), 'criterion-unsourced', at(plan, '- AC1'), 'AC1');
    only(judged(COVERED, { 'story.md': mut(' Confirmed: owner 2026-12-15.', said, DOC) }), 'criterion-unsourced', at(COVERED, '- AC1'), 'AC1');
  }
});

test('story: a criterion the story does not have fails', () => {
  const plan = withCriteria([inPlan('AC1'), inPlan('AC2')]);
  only(judged(plan), 'criterion-unsourced', at(plan, '- AC2'), 'AC2');
});

test('story: an id used twice fails', () => {
  const twice = withCriteria([inPlan('AC1'), inPlan('AC1')]);
  only(judged(twice), 'criterion-unsourced', at(twice, '- AC1') + 1, 'AC1');
  only(judged(COVERED, { 'story.md': storyDoc(crit('AC1'), crit('AC1', 'Another text.')) }), 'criterion-unsourced', at(COVERED, '- AC1'), 'AC1');
  const both = mut('Story: story.md', 'Story: story.md, other.md', COVERED);
  only(judged(both, { 'story.md': DOC, 'other.md': DOC }), 'criterion-unsourced', at(both, '- AC1'), 'AC1');
});

test('story: a story with no criterion fails', () => {
  for (const plan of [HEADED, COVERED]) only(judged(plan, { 'story.md': storyDoc('Nothing yet.') }), 'story-no-criteria', at(plan, 'Story: story.md'), 'story.md');
  const blank = mut('Story: story.md', 'Story:', HEADED);
  only(judged(blank), 'story-no-criteria', at(blank, 'Story:'), 'names no story');
});

test('story: a criterion of the story left out of the plan fails', () => {
  const doc = storyDoc(crit('AC1'), crit('AC2'));
  only(judged(COVERED, { 'story.md': doc }), 'story-no-criteria', at(COVERED, 'Story: story.md'), 'AC2');
  const outside = mut('## Log', `## Log\n${inPlan('AC2')}`, COVERED);
  only(judged(outside, { 'story.md': doc }), 'story-no-criteria', at(outside, 'Story: story.md'), 'AC2');
});

test('story: a story file not found fails', () => {
  const plan = withCriteria([inPlan('AC1'), inPlan('AC2')]);
  only(judged(plan, {}), 'story-no-criteria', at(plan, 'Story: story.md'), 'story.md');
  only(judged(plan, { 'story.md/inner.md': DOC }), 'story-no-criteria', at(plan, 'Story: story.md'), 'story.md');
});

test('story: criterion lines with no header fail', () => {
  const plan = withCriteria([inPlan('AC1'), inPlan('AC2')], GOOD);
  only(judged(plan), 'story-no-criteria', at(plan, '- AC1'), 'AC1');
  for (const hidden of ['<!-- Story: story.md -->', '    Story: story.md', '```\nStory: story.md\n```']) {
    const t = mut('Shell: Git Bash', `Shell: Git Bash\n${hidden}`, withCriteria([inPlan('AC1')], GOOD));
    only(judged(t), 'story-no-criteria', at(t, '- AC1'), 'AC1');
  }
});

test('story: a criterion does not hide a spec with no validator', () => {
  const plan = mut('Validator: T1. Boundary', 'Boundary', COVERED);
  only(judged(plan), 'spec-no-validator', at(plan, '- S1 Rule one'), 'S1');
});

// ---- criterion lines ----------------------------------------------------------------------------------------------

const SAID = ' Confirmed: owner 2026-12-15.';
// The covered plan and its story, both with `said` in place of the confirmation.
const confirmedAs = (said) => [mut(SAID, said, COVERED), { 'story.md': mut(SAID, said, DOC) }];
// A day `offset` days from the local today.
const day = (offset) => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
};
// Lines that start like the criterion AC2 and cannot be read, with the text of their id.
const NEAR = [
  ['- [ ] AC2 x', 'AC2'], ['- [x] AC2 x', 'AC2'], ['- AC2a x', 'AC2a'], ['- ac2 x', 'ac2'], ['- AC-2 x', 'AC-2'], ['- `AC2` x', 'AC2'],
  ['- *AC2* x', 'AC2'], ['- [AC2] x', 'AC2'], ['AC2 x', 'AC2'], ['**AC2** x', 'AC2'], ['### AC2', 'AC2'], ['| AC2 | x |', 'AC2'],
  ['AC 2 x', 'AC 2'], ['- AC_2 x', 'AC_2'], ['- [ ] AC.2 x', 'AC.2'], ['> AC2 x', 'AC2'], ['> - **AC 2** x', 'AC 2'],
  ['- (AC2) x', 'AC2'], ['• AC2 x', 'AC2'], ['- ✅ AC2 x', 'AC2'], ['- AC–2 x', 'AC–2'], ['- AC—2 x', 'AC—2'],
  ['| 1 | AC2 | x |', 'AC2'], ['| **2.** | AC2 | x |', 'AC2'],
];

test('criterion line: a heading or a spec inside a comment does not end the spec', () => {
  for (const hidden of ['### Draft', 'S9 Draft rule.', '## Draft']) {
    const plan = withCriteria(['<!--', hidden, '-->', inPlan('AC1')]);
    assert.deepEqual(judged(plan), [], hidden);
    const headerless = withCriteria(['<!--', hidden, '-->', inPlan('AC1')], GOOD);
    only(judged(headerless), 'story-no-criteria', at(headerless, '- AC1'), 'AC1');
  }
  // With no story and no criterion the spec rules read the plan as before.
  const old = mut(NEGATIVE, `${NEGATIVE}\n<!--\n- S9 Draft.\n-->`);
  const line = at(old, '- S9 Draft');
  assert.deepEqual(found(old), [['spec-no-validator', line], ['spec-no-boundary', line], ['spec-no-negative', line]]);
});

test('criterion line: the plan and the story must name the same person and day', () => {
  for (const said of [' Confirmed: Luis 2026-12-15.', ' Confirmed: owner 2026-12-22.']) {
    const plan = mut(SAID, said, COVERED);
    const findings = judged(plan);
    only(findings, 'criterion-unsourced', at(plan, '- AC1'), 'AC1');
    assert.ok(findings[0].message.includes('owner 2026-12-15') && findings[0].message.includes(said.slice(12, -1)), findings[0].message);
  }
  assert.deepEqual(judged(mut(SAID, ' **Confirmed:**  **owner**  2026-12-15.', COVERED)), []);
  const [plan, stories] = confirmedAs(' Confirmed: Ana  Bo 2026-12-15.');
  assert.deepEqual(judged(plan.replace('Ana  Bo', '_Ana Bo_'), stories), []);
});

test('criterion line: the Validator field stands after the confirmation', () => {
  const words = 'The report prints Validator: T1.';
  const stories = { 'story.md': storyDoc(crit('AC1', words)) };
  const bare = withCriteria([`  ${crit('AC1', words)}`]);
  only(judged(bare, stories), 'criterion-no-validator', at(bare, '- AC1'), 'AC1');
  assert.deepEqual(judged(withCriteria([`  ${crit('AC1', words)} Validator: T1`]), stories), []);
  const unconfirmed = mut(SAID, '', bare);
  only(judged(unconfirmed, stories), 'criterion-unsourced', at(unconfirmed, '- AC1'), 'AC1');
  const labels = 'The list shows Confirmed: and Validator: columns.';
  assert.deepEqual(judged(withCriteria([`  ${crit('AC1', labels)} Validator: T1`]), { 'story.md': storyDoc(crit('AC1', labels)) }), []);
});

test('criterion line: a plan is not its own story', () => {
  // Windows names one file in any case.
  for (const name of ['plan.md', './plan.md', ...(process.platform === 'win32' ? ['PLAN.MD'] : [])]) {
    const plan = mut('Story: story.md', `Story: ${name}`, COVERED);
    only(judged(plan, {}), 'story-no-criteria', at(plan, 'Story:'), 'is the plan itself');
  }
});

test('criterion line: a story that cannot be read says why', () => {
  const header = (t) => at(t, 'Story:');
  only(judged(COVERED, {}), 'story-no-criteria', header(COVERED), '`story.md` is not found');
  only(judged(COVERED, { 'story.md/inner.md': DOC }), 'story-no-criteria', header(COVERED), '`story.md` is a folder');
  const broken = mut('Story: story.md', 'Story: a\0b.md', COVERED);
  only(judged(broken, {}), 'story-no-criteria', header(broken), 'cannot be read (ERR_INVALID_ARG_VALUE)');
});

test('criterion line: a story that is not a regular file is not opened', (t) => {
  // Injected: a pipe or a device cannot be made the same way on every system.
  const stat = fs.statSync;
  t.mock.method(fs, 'statSync', (p, ...rest) => (String(p).endsWith('story.md') ? { isFile: () => false, isDirectory: () => false } : stat(p, ...rest)));
  const read = t.mock.method(fs, 'readFileSync');
  only(judged(COVERED), 'story-no-criteria', at(COVERED, 'Story:'), '`story.md` is not a regular file');
  assert.deepEqual(read.mock.calls.filter((c) => String(c.arguments[0]).endsWith('story.md')), []);
});

test('criterion line: a Story: header in bold is read', () => {
  for (const header of ['**Story:** story.md', '__Story:__ story.md', '**story:**  `story.md`']) {
    const plan = mut('Story: story.md', header, COVERED);
    assert.deepEqual(judged(plan), [], header);
    only(judged(plan, {}), 'story-no-criteria', at(plan, header), '`story.md` is not found');
  }
  assert.deepEqual(judged(mut('Shell: Git Bash', 'Shell: Git Bash\n**Story:** none')), []);
});

test('criterion line: a task that cannot carry a criterion says why', () => {
  const plan = withCriteria([inPlan('AC1', 'T9')]);
  only(judged(plan), 'criterion-no-validator', at(plan, '- AC1'), 'T9 is not a row of ## Tasks');
  for (const [row, why] of [[SECOND_TASK('dropped'), 'T2 is dropped'], [SECOND_TASK('pending', '-'), 'T2 has no validator']]) {
    const t = withTask(row, withCriteria([inPlan('AC1', 'T2')]));
    only(judged(t), 'criterion-no-validator', at(t, '- AC1'), why);
  }
  const two = withTask(SECOND_TASK('dropped'), withCriteria([inPlan('AC1', 'T2, T9')]));
  only(judged(two), 'criterion-no-validator', at(two, '- AC1'), 'T2 is dropped; T9 is not a row of ## Tasks');
});

test('criterion line: a line in Specs that only looks like a criterion is reported', () => {
  for (const [near, id] of NEAR) {
    // Beside a criterion of a story, and alone in a plan with no story.
    for (const plan of [withCriteria([inPlan('AC1'), near]), withCriteria([near], GOOD)]) {
      only(judged(plan), 'criterion-unsourced', at(plan, near), `${id} looks like a criterion and cannot be read; write \`- AC2 [ticket]`);
    }
  }
  // An id further in the line, also in a row whose first cell is no number, is not the start of a criterion.
  assert.deepEqual(judged(withCriteria(['  See AC2 below.', '| T1 | AC2 |', '| 1 | covers AC2 |', inPlan('AC1')])), []);
});

test('criterion line: a line in the story that only looks like a criterion is reported', () => {
  for (const [near, id] of NEAR) {
    const stories = { 'story.md': storyDoc(crit('AC1'), near) };
    for (const plan of [COVERED, withCriteria([inPlan('AC1'), inPlan('AC2')])]) {
      only(judged(plan, stories), 'story-no-criteria', at(plan, 'Story:'), `\`story.md\` line 4: \`${id}\` looks like a criterion`);
    }
  }
  only(judged(COVERED, { 'story.md': storyDoc('- ac1 x') }), 'story-no-criteria', at(COVERED, 'Story:'), 'line 3: `ac1`');
});

test('criterion line: the Questions section of a story is not read', () => {
  for (const heading of ['## Questions', '### Preguntas abiertas', '## QUESTIONS']) {
    const doc = storyDoc(crit('AC1'), heading, '- AC1: which header? Recommended: the first.', '| 1 | AC6 | which? |', '#### More', '- [ ] AC7 and this?', crit('AC8'));
    assert.deepEqual(judged(COVERED, { 'story.md': doc }), [], heading);
  }
  const after = storyDoc('## Questions', '- AC9: which?', '## Criteria', crit('AC1'), crit('AC2'));
  only(judged(COVERED, { 'story.md': after }), 'story-no-criteria', at(COVERED, 'Story:'), 'AC2');
});

test('criterion line: a criterion in Specs under no spec is reported', () => {
  const first = (base) => mut('- S1 Rule one.', `${inPlan('AC1', 'T9').trim()}\n- S1 Rule one.`, base);
  const grouped = (base) => withCriteria(['### Acceptance criteria', inPlan('AC1', 'T9')], base);
  for (const layout of [first, grouped]) {
    const headed = layout(HEADED);
    only(judged(headed), 'criterion-unsourced', at(headed, '- AC1'), 'AC1 is not under a spec');
    // Nothing else is said of that id, not even that the story has it twice.
    only(judged(headed, { 'story.md': storyDoc(crit('AC1'), crit('AC1')) }), 'criterion-unsourced', at(headed, '- AC1'), 'not under a spec');
    const headerless = layout(GOOD);
    const rules = judged(headerless).map((f) => f.rule).sort();
    assert.deepEqual(rules, ['criterion-no-validator', 'story-no-criteria']);
  }
});

test('criterion line: the spec lines right after a criterion stay with the spec', () => {
  const spec = '- S1 Rule one. Validator: T1. Boundary: edge case. Negative: bad input fails.';
  const followed = (...after) => mut(spec, ['- S1 Rule one.', inPlan('AC1'), ...after].join('\n'), HEADED);
  for (const after of [
    ['  Validator: T1.', '  Boundary: edge. Negative: bad.'],
    ['  Boundary: edge. Negative: bad.', '  Validator: T1.'],
    ['  **Negative:** bad. **Boundary:** edge. Validator: T1.'],
  ]) assert.deepEqual(judged(followed(...after)), [], after[0]);
});

test('criterion line: Story: none is no header, and backticks around a path are taken off', () => {
  for (const none of ['none', 'None', 'NONE', '`none`']) {
    const bare = mut('Shell: Git Bash', `Shell: Git Bash\nStory: ${none}`);
    assert.deepEqual(judged(bare), [], none);
    const linked = mut('Story: story.md', `Story: ${none}`, COVERED);
    only(judged(linked), 'story-no-criteria', at(linked, '- AC1'), 'need a Story: line');
  }
  assert.deepEqual(judged(mut('Story: story.md', 'Story: `story.md`', COVERED)), []);
});

test('criterion line: a later day or words that say it is pending are no confirmation', () => {
  assert.deepEqual(judged(...confirmedAs(` Confirmed: owner ${day(0)}.`)), []);
  assert.deepEqual(judged(...confirmedAs(' Confirmed: Noel Ponce 2026-12-15.')), []);
  const words = ['not yet, ask', 'no', 'Pending', 'TBD, ask', 'waiting for Ana', 'sin respuesta', 'pendiente', 'falta', '**not** yet', '. Validator: T1. Seen'];
  for (const said of [` Confirmed: owner ${day(1)}.`, ...words.map((w) => ` Confirmed: ${w} 2026-12-15.`)]) {
    const [plan, stories] = confirmedAs(said);
    only(judged(plan), 'criterion-unsourced', at(plan, '- AC1'), 'AC1');
    only(judged(COVERED, stories), 'criterion-unsourced', at(COVERED, '- AC1'), 'AC1');
  }
});

test('criterion line: a task row with the new-row mark is found', () => {
  const marked = SECOND_TASK('pending').replace('| T2 Beta', '| 🆕 T2 Beta');
  assert.deepEqual(judged(withTask(marked, withCriteria([inPlan('AC1', 'T2')]))), []);
});

test('criterion line: emphasis marks around the id, the keys and the task are read', () => {
  const plan = withCriteria(['  - **AC1** [ticket] The export keeps its header. **Confirmed:** Ana B. 2026-12-28. **Validator:** `T1`']);
  assert.deepEqual(judged(plan, { 'story.md': storyDoc('- **AC1** [ticket] The export keeps its header. **Confirmed:** Ana B. 2026-12-28.') }), []);
});

test('criterion line: a plan with no story and no criterion line reads no story file', () => {
  assert.deepEqual(judged(GOOD, { 'story.md': storyDoc(crit('AC1'), crit('AC2')) }), []);
});

test('criterion line: a bullet after a criterion does not complete it', () => {
  const plan = withCriteria(['  - AC1 [ticket] The export keeps its header.', `  -${SAID} Validator: T1`]);
  assert.deepEqual(judged(plan).map((f) => [f.rule, f.line]), [['criterion-no-validator', at(plan, '- AC1')], ['criterion-unsourced', at(plan, '- AC1')]]);
});

test('criterion line: AC2a is reported, not read as AC2', () => {
  const doc = storyDoc(crit('AC1'), crit('AC2').replace('AC2', 'AC2a'));
  only(judged(COVERED, { 'story.md': doc }), 'story-no-criteria', at(COVERED, 'Story:'), 'AC2a');
  const plan = withCriteria([inPlan('AC1'), inPlan('AC2').replace('AC2', 'AC2a')]);
  only(judged(plan), 'criterion-unsourced', at(plan, '- AC2a'), 'AC2a looks like a criterion');
});

test('criterion line: two stories that both start at AC1 use an id twice', () => {
  const plan = withCriteria([inPlan('AC1')], mut('Story: story.md', 'Story: a/story.md, b/story.md', HEADED));
  only(judged(plan, { 'a/story.md': DOC, 'b/story.md': DOC }), 'criterion-unsourced', at(plan, '- AC1'), 'AC1 is used twice');
});

test('criterion line: a rejected criterion stays out of the plan when Out of scope says it in words', () => {
  const rejected = (line) => ({ 'story.md': storyDoc(crit('AC1'), '', '## Out of scope', line) });
  only(judged(COVERED, rejected('- AC2 [assumed] x.')), 'story-no-criteria', at(COVERED, 'Story:'), 'AC2');
  assert.deepEqual(judged(COVERED, rejected('- An empty header in the export (was AC2) is not wanted.')), []);
});
