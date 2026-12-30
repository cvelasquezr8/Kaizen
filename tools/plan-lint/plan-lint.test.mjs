import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parsePlan, lintText, checkClaims, main } from './plan-lint.mjs';

const script = fileURLToPath(new URL('./plan-lint.mjs', import.meta.url));
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-plan-lint-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

const git = (cwd, ...args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};
let counter = 0;
const tmp = (label) => {
  const dir = path.join(scratch, `${label}-${counter++}`);
  fs.mkdirSync(dir);
  return dir;
};
const file = (text, dir = tmp('doc'), name = 'doc.md') => {
  const p = path.join(dir, name);
  fs.writeFileSync(p, text);
  return p;
};

// A repo whose identity lives only in this temp folder.
function makeRepo() {
  const dir = tmp('repo');
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.name', 'Test User');
  git(dir, 'config', 'user.email', 'tester');
  git(dir, 'config', 'core.autocrlf', 'false');
  return dir;
}
// Commit and return the 7-char sha; the body is varied until the sha holds a digit and a letter (a sha claim needs both).
function commit(dir, subject) {
  git(dir, 'commit', '-q', '--allow-empty', '-m', subject);
  for (let i = 0; ; i++) {
    const s = git(dir, 'rev-parse', '--short=7', 'HEAD').trim();
    if (/\d/.test(s) && /[a-f]/.test(s)) return s;
    git(dir, 'commit', '-q', '--amend', '--allow-empty', '-m', subject, '-m', `n${i}`);
  }
}
const fullSha = (dir, rev = 'HEAD') => git(dir, 'rev-parse', rev).trim();
// A bare remote that already received the repo's current HEAD, fetched so the remote-tracking branch exists.
function addRemote(dir) {
  const bare = tmp('bare');
  git(bare, 'init', '-q', '--bare');
  git(dir, 'remote', 'add', 'origin', bare);
  git(dir, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
  git(dir, 'fetch', '-q', 'origin');
}

const cli = (args, cwd = scratch) => {
  const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', cwd });
  return { ...r, lines: r.stdout.split(/\r?\n/).filter(Boolean) };
};

// Template-shaped plan: Detail carries the spec link and the risk flag. Line 10 is the first task row.
const HEAD = '| Task | State | Validator | Expected | Detail | Updated |\n| --- | --- | --- | --- | --- | --- |\n';
const row = ({ id = 'T1 Alpha', state = 'pending', validator = '`npm test`', expected = 'exit 0', detail = 'S1; worker; depends on none; risk normal' } = {}) =>
  `| ${id} | ${state} | ${validator} | ${expected} | ${detail} | 2026-12-15 |`;
const plan = ({ specs = '- S1 First rule.', rows = [row()], head = HEAD, after = '' } = {}) =>
  `# Plan\n\n## Specs\n${specs}\n\n## Tasks\n\n${head}${rows.join('\n')}\n\n${after}`;
const found = (text, kind = 'plan') => lintText(text, kind).map((f) => [f.rule, f.line]);

test('a clean plan in the template shape passes with exit 0', () => {
  assert.deepEqual(lintText(plan(), 'plan'), []);
  const f = file(plan());
  const r = cli([f]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(r.lines.includes(`${f}: PASS (plan; 0 findings; claims 0 holds, 0 stale, 0 unverifiable)`));
  assert.equal(r.lines.at(-1), 'plan-lint: PASS');
});

test('CRLF input gives the same findings and the same 1-based lines', () => {
  const bad = plan({ rows: [row({ validator: '' })] });
  assert.deepEqual(found(bad.replace(/\n/g, '\r\n')), [['no-validator', 10]]);
  assert.deepEqual(lintText(plan().replace(/\n/g, '\r\n'), 'plan'), []);
});

test('no-validator: empty, dash, em dash, TBD and a missing column fail; a command passes', () => {
  for (const v of ['', '-', '—', 'TBD']) assert.deepEqual(found(plan({ rows: [row({ validator: v })] })), [['no-validator', 10]], `validator "${v}"`);
  assert.deepEqual(found(plan({ rows: [row(), row({ id: 'T2 Beta', validator: '' })] })), [['no-validator', 11]]);
  const head = '| Task | State | Expected | Detail |\n| --- | --- | --- | --- |\n';
  const noCol = plan({ head, rows: ['| T1 Alpha | pending | exit 0 | S1; risk normal |'] });
  assert.deepEqual(found(noCol), [['no-validator', 10]]);
});

test('no-expected: a missing cell fails; an Expected cell or an Expected: line in the row passes', () => {
  assert.deepEqual(found(plan({ rows: [row({ expected: '' })] })), [['no-expected', 10]]);
  assert.deepEqual(found(plan({ rows: [row({ expected: '', validator: '`npm test` Expected: exit 0' })] })), []);
  assert.deepEqual(found(plan({ rows: [row({ expected: 'exit 0' })] })), []);
  const head = '| Task | State | Validator | Detail |\n| --- | --- | --- | --- |\n';
  assert.deepEqual(found(plan({ head, rows: ['| T1 Alpha | pending | `npm test` | S1; risk normal |'] })), [['no-expected', 10]]);
});

test('no-risk: no flag fails; risk normal, risk high in Detail or a Risk cell passes', () => {
  assert.deepEqual(found(plan({ rows: [row({ detail: 'S1; worker; depends on none' })] })), [['no-risk', 10]]);
  assert.deepEqual(found(plan({ rows: [row({ detail: 'S1; worker; risk high: public contract' })] })), []);
  const head = '| Task | Spec | Risk | Validator | Expected | Detail |\n| --- | --- | --- | --- | --- | --- |\n';
  const ok = '| T1 Alpha | S1 | high: first item in a module | `npm test` | exit 0 | worker |';
  const bad = '| T2 Beta | S1 | maybe | `npm test` | exit 0 | worker |';
  assert.deepEqual(found(plan({ head, rows: [ok, bad] })), [['no-risk', 11]]);
});

test('task-without-spec: a row with no S# fails; S# or all passes; a Spec column is read alone', () => {
  assert.deepEqual(found(plan({ rows: [row({ detail: 'worker; risk normal' })] })), [['spec-without-task', 4], ['task-without-spec', 10]]);
  assert.deepEqual(found(plan({ rows: [row({ detail: 'all; worker; risk normal' })] })), []);
  const head = '| Task | Spec | Risk | Validator | Expected | Detail |\n| --- | --- | --- | --- | --- | --- |\n';
  const noSpec = '| T1 Alpha | | normal | `npm test` | exit 0 | S1 in the detail does not count |';
  assert.deepEqual(found(plan({ head, rows: [noSpec] })).map((x) => x[0]), ['spec-without-task', 'task-without-spec']);
  assert.deepEqual(found(plan({ head, rows: ['| T1 Alpha | S1 | normal | `npm test` | exit 0 | w |'] })), []);
});

test('spec-without-task: ranges, lists and all cover specs; the uncovered one is named by its definition line', () => {
  const specs = ['S1', 'S2', 'S3', 'S4', 'S5', 'S6'].map((s) => `- ${s} Rule ${s}.`).join('\n');
  for (const cover of ['S1-S6', 'S1–S6', 'S1..S6', 'all', 'S1,S2,S3,S4,S5,S6']) {
    const text = plan({ specs, rows: [row({ detail: `${cover}; worker; risk normal` })] });
    assert.deepEqual(found(text), [], cover);
  }
  const partial = plan({ specs, rows: [row({ detail: 'S1-S3; worker; risk normal' }), row({ id: 'T2 Beta', detail: 'S5,S6; worker; risk normal' })] });
  assert.deepEqual(found(partial), [['spec-without-task', 7]]);
});

test('dropped rows are not linted and do not cover a spec', () => {
  const text = plan({ specs: '- S1 First rule.\n- S2 Second rule.', rows: [row(), row({ id: 'T2 Beta', state: 'dropped (obsolete)', validator: '', expected: '', detail: 'S2' })] });
  assert.deepEqual(found(text), [['spec-without-task', 5]]);
});

test('open-gap is judged per sentence', () => {
  const gaps = (s) => found(plan({ after: `${s}\n\n## Log\n- GAP G9: open here is ignored.\n` })).filter((x) => x[0] === 'open-gap');
  assert.equal(gaps('GAP G1: open; G2: closed').length, 1);
  assert.equal(gaps('GAP G2: closed').length, 0);
  assert.equal(gaps('GAP G1: open. GAP G2: open.').length, 2);
  assert.equal(gaps('GAP G3 is non-blocking').length, 0);
  assert.equal(gaps('GAP G3 is resolved').length, 0);
  assert.equal(gaps('GAP G3 became a follow-up').length, 0);
  assert.equal(gaps('The gap in coverage is small').length, 0);
  assert.equal(gaps('NEEDS CLARIFICATION: who pays').length, 1);
  assert.equal(gaps('needs clarification: who pays').length, 1);
  assert.deepEqual(gaps('GAP G1: open'), [['open-gap', 12]]);
});

test('a gap-register row open and blocking a task is a finding; Blocks none is not', () => {
  const reg = '| ID | Question | Blocks | State |\n| --- | --- | --- | --- |\n| G1 | who pays | T2 | open |\n| G2 | which date | none | open |\n| G3 | old | T1 | closed |\n';
  assert.deepEqual(found(plan({ after: reg })), [['open-gap', 14]]);
});

test('board: a done row with an empty validator fails; with a validator, or not done, passes', () => {
  const board = '# Status\n\n| Task | State | Validator | Detail | Updated |\n| --- | --- | --- | --- | --- |\n| T1 Alpha | done | | S1 | 2026-12-15 |\n| T2 Beta | done | `npm test` | S2 | 2026-12-15 |\n| T3 Gamma | pending | | S3 | 2026-12-15 |\n| T4 Delta | done (all checks) | - | S4 | 2026-12-15 |\n';
  assert.deepEqual(found(board, 'board'), [['done-without-validator', 5], ['done-without-validator', 8]]);
  const r = cli([file(board)]);
  assert.equal(r.status, 1);
  assert.ok(r.lines.some((l) => /: FAIL \(board; 2 findings; /.test(l)));
});

test('a plan row that is done without a validator is no-validator, not a board finding', () => {
  assert.deepEqual(found(plan({ rows: [row({ state: 'done', validator: '' })] })), [['no-validator', 10]]);
});

test('claim sha: a commit holds; an unknown sha is unverifiable', () => {
  const repo = makeRepo();
  const a = commit(repo, 'first');
  const claims = checkClaims(`Fixed in ${a} today.\nAlso 0badf00d was seen.`, 'notes', [repo]);
  assert.deepEqual(claims.map((c) => [c.line, c.kind, c.verdict]), [[1, 'sha', 'holds'], [2, 'sha', 'unverifiable']]);
});

test('claim last commit: HEAD holds; an older commit is stale', () => {
  const repo = makeRepo();
  const a = commit(repo, 'first');
  const b = commit(repo, 'second');
  const text = `last commit ${b}.\nlast local commit ${a}.\nHEAD is ${a}.\nHEAD at ${b}.`;
  const v = checkClaims(text, 'notes', [repo]).map((c) => [c.line, c.kind, c.verdict]);
  assert.deepEqual(v, [[1, 'last-commit', 'holds'], [2, 'last-commit', 'stale'], [3, 'last-commit', 'stale'], [4, 'last-commit', 'holds']]);
});

test('claim not pushed: unverifiable with no remote; stale when a remote branch holds it; holds otherwise', () => {
  const lone = makeRepo();
  const x = commit(lone, 'first');
  assert.deepEqual(checkClaims(`${x} is NOT pushed.`, 'notes', [lone]).map((c) => c.verdict), ['unverifiable']);
  const repo = makeRepo();
  const a = commit(repo, 'first');
  addRemote(repo);
  const b = commit(repo, 'second');
  const text = `${a} is not pushed.\n${b} is not pushed.\nunpushed ${b}.`;
  const v = checkClaims(text, 'notes', [repo]);
  assert.deepEqual(v.map((c) => [c.kind, c.verdict]), [['not-pushed', 'stale'], ['not-pushed', 'holds'], ['not-pushed', 'holds']]);
  assert.match(v[0].why, /as of last fetch/);
});

test('claim pushed: holds when a remote branch holds it, stale when not', () => {
  const repo = makeRepo();
  const a = commit(repo, 'first');
  addRemote(repo);
  const b = commit(repo, 'second');
  const v = checkClaims(`Pushed up to ${a}.\n${b} was pushed.`, 'notes', [repo]);
  assert.deepEqual(v.map((c) => [c.kind, c.verdict]), [['pushed', 'holds'], ['pushed', 'stale']]);
  assert.match(v[1].why, /as of last fetch/);
});

test('claim PR: the merge subject in history decides the open and merged wording', () => {
  const repo = makeRepo();
  commit(repo, 'Merge pull request #12 from x/y');
  commit(repo, 'feat: thing (#13)');
  const verdict = (s) => checkClaims(s, 'notes', [repo]).map((c) => c.verdict);
  assert.deepEqual(verdict('PR #12 is still open.'), ['stale']);
  assert.deepEqual(verdict('PR #12 is not merged yet.'), ['stale']);
  assert.deepEqual(verdict('PR #13 is a draft.'), ['stale']);
  assert.deepEqual(verdict('PR #12 merged.'), ['holds']);
  assert.deepEqual(verdict('See owner/repo#13 merged.'), ['holds']);
  assert.deepEqual(verdict('See https://example.test/o/r/pull/12 merged.'), ['holds']);
  assert.deepEqual(verdict('PR #12 is the one.'), ['unverifiable']);
  assert.deepEqual(verdict('PR #99 is open.'), ['unverifiable']);
});

test('claim version: a tag holds; no tag is unverifiable; latest with a higher tag is stale', () => {
  const repo = makeRepo();
  commit(repo, 'first');
  git(repo, 'tag', 'v1.2.0');
  const v = (s) => checkClaims(s, 'notes', [repo]).map((c) => [c.kind, c.verdict]);
  assert.deepEqual(v('Released v1.2.0.'), [['version', 'holds']]);
  assert.deepEqual(v('The version 1.2.0 shipped.'), [['version', 'holds']]);
  assert.deepEqual(v('Released v1.3.0.'), [['version', 'unverifiable']]);
  assert.deepEqual(v('The latest version 1.1.0 is out.'), [['version', 'stale']]);
  assert.deepEqual(v('The latest v1.2.0 is out.'), [['version', 'holds']]);
  assert.deepEqual(v('Runs on Node 22.1.0 today.'), []);
});

test('a notes file is judged by its claims only: a stale claim fails, holds passes', () => {
  const repo = makeRepo();
  const a = commit(repo, 'first');
  commit(repo, 'second');
  const stale = file(`Handoff.\nlast local commit ${a}.\n`);
  const r = cli([stale, '--repo', repo]);
  assert.equal(r.status, 1);
  assert.ok(r.lines.some((l) => l.startsWith(`${stale}:2: stale: last-commit ${a}: `)), r.stdout);
  assert.ok(r.lines.some((l) => l === `${stale}: FAIL (notes; 0 findings; claims 0 holds, 1 stale, 0 unverifiable)`));
  const ok = file(`Handoff.\nFixed in ${a}.\n`);
  const r2 = cli([ok, '--repo', repo]);
  assert.equal(r2.status, 0, r2.stdout);
  assert.ok(r2.lines.includes(`${ok}: PASS (notes; 0 findings; claims 1 holds, 0 stale, 0 unverifiable)`));
});

test('the default repo is the git top level of the file folder', () => {
  const repo = makeRepo();
  const a = commit(repo, 'first');
  const f = file(`Fixed in ${a}.\n`, repo, 'handoff.md');
  const r = cli([f]);
  assert.equal(r.status, 0, r.stdout);
  assert.ok(r.lines.some((l) => l.includes('claims 1 holds, 0 stale, 0 unverifiable')));
});

test('several --repo options are all searched', () => {
  const one = makeRepo();
  const two = makeRepo();
  const a = commit(one, 'first');
  const b = commit(two, 'first');
  const claims = checkClaims(`Seen ${a} and ${b}.`, 'notes', [one, two]);
  assert.deepEqual(claims.map((c) => c.verdict), ['holds', 'holds']);
});

test('in a plan, the Log only gets sha existence; other claims are read before it', () => {
  const repo = makeRepo();
  const a = commit(repo, 'first');
  commit(repo, 'second');
  const text = plan({ after: `Base was ${a}.\n\n## Log\n- last commit ${a}; fixed in ${a}.\n` });
  const claims = checkClaims(text, 'plan', [repo]);
  assert.deepEqual(claims.map((c) => [c.kind, c.verdict]), [['sha', 'holds'], ['sha', 'holds'], ['sha', 'holds']]);
  const before = plan({ after: `last commit ${a}.\n\n## Log\n- note\n` });
  assert.deepEqual(checkClaims(before, 'plan', [repo]).map((c) => [c.kind, c.verdict]), [['last-commit', 'stale']]);
});

test('boundaries: fenced blocks and inline code produce no findings and no claims', () => {
  const repo = makeRepo();
  const a = commit(repo, 'first');
  commit(repo, 'second');
  const fenced = plan({ after: '```\nNEEDS CLARIFICATION\nGAP G1: open\n' + `last commit ${a}\n\`\`\`\n` });
  assert.deepEqual(found(fenced), []);
  assert.deepEqual(checkClaims(fenced, 'plan', [repo]), []);
  const inline = plan({ after: `Use \`NEEDS CLARIFICATION\` and \`GAP G1: open\` and \`last commit ${a}\` here.\n` });
  assert.deepEqual(found(inline), []);
  assert.deepEqual(checkClaims(inline, 'plan', [repo]), []);
  const fakePlan = file('```\n## Tasks\n\n| Task | State | Validator |\n| --- | --- | --- |\n| T1 | done | |\n```\n');
  assert.ok(cli([fakePlan]).lines.some((l) => l.includes('(notes;')));
});

test('boundaries: a UUID and hex inside a longer word are not shas', () => {
  const text = 'Session 9193c5de-d11b-4383-b836-af0c060959f1 and local_9193c5de and abc1234xyz.';
  assert.deepEqual(checkClaims(text, 'notes', []), []);
});

test('boundaries: a --repo that is not a git repo makes the claims unverifiable without a crash', () => {
  const plain = tmp('plain');
  const claims = checkClaims('last commit 1a2b3c4d.', 'notes', [plain, path.join(plain, 'missing')]);
  assert.deepEqual(claims.map((c) => c.verdict), ['unverifiable']);
  const f = file('last commit 1a2b3c4d.\n');
  const r = cli([f, '--repo', plain]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(r.lines.includes(`${f}: PASS (notes; 0 findings; claims 0 holds, 0 stale, 1 unverifiable)`));
});

test('each D7 export can be called directly', () => {
  const parsed = parsePlan(plan({ rows: [row(), row({ id: 'T2 Beta', state: 'dropped', validator: '', detail: 'S1-S2; risk high: x' })] }));
  assert.equal(parsed.rows.length, 2);
  assert.deepEqual(parsed.rows[0], { ...parsed.rows[0], line: 10, id: 'T1 Alpha', state: 'pending', validator: '`npm test`', expected: 'exit 0', specs: ['S1'], risk: 'normal' });
  assert.deepEqual(parsed.rows[1].specs, ['S1', 'S2']);
  assert.equal(parsed.rows[1].risk, 'high');
  assert.deepEqual(lintText(plan({ rows: [row({ validator: '' })] }), 'plan').map((f) => [f.line, f.rule, typeof f.message]), [[10, 'no-validator', 'string']]);
  assert.deepEqual(lintText('plain notes', 'notes'), []);
  assert.deepEqual(checkClaims('no claim here', 'notes', []), []);
  assert.equal(typeof main, 'function');
  assert.equal(main([]), 2);
});

test('exit 2: no file argument or an unknown option', () => {
  const r = cli([]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage: node tools\/plan-lint\/plan-lint\.mjs <file>/);
  assert.equal(cli([file('x'), '--bogus']).status, 2);
  assert.equal(cli([file('x'), '--repo']).status, 2);
});

test('usage: verdicts without score', () => {
  const r = cli(['--verdicts', file('U1 x - REFUTED\n')]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage: node tools\/plan-lint\/plan-lint\.mjs <file>/);
  assert.equal(cli([file('x'), '--verdicts', file('y')]).status, 2);
});

test('usage: verdicts without a value', () => {
  const report = file('nothing here');
  assert.equal(cli(['--score', report, '--verdicts']).status, 2);
  assert.equal(cli(['--score', report, '--verdicts', '--gate']).status, 2);
  assert.equal(cli(['--verdicts', '--score', report]).status, 2);
});

test('exit 3: a missing file, a list-shaped task section, a notes file with no claim', () => {
  const missing = path.join(scratch, 'nope.md');
  const r = cli([missing]);
  assert.equal(r.status, 3);
  assert.ok(r.lines.some((l) => l.startsWith(`${missing}: COULD NOT CHECK (`)));
  assert.equal(r.lines.at(-1), 'plan-lint: COULD NOT CHECK');
  const list = file('# Plan\n\n## Tasks\n- T1 [x] Alpha\n- T2 [ ] Beta\n');
  const r2 = cli([list]);
  assert.equal(r2.status, 3);
  assert.ok(r2.lines.some((l) => l.startsWith(`${list}: COULD NOT CHECK (plan;`)));
  const notes = file('Just words, nothing to verify.\n');
  const r3 = cli([notes]);
  assert.equal(r3.status, 3);
  assert.ok(r3.lines.some((l) => l.startsWith(`${notes}: COULD NOT CHECK (notes;`)));
});

test('exit 1 wins over exit 3 when both happen', () => {
  const bad = file(plan({ rows: [row({ validator: '' })] }));
  const r = cli([path.join(scratch, 'nope.md'), bad]);
  assert.equal(r.status, 1);
  assert.equal(r.lines.at(-1), 'plan-lint: FAIL');
});

test('output format: one line per finding, a summary per file and a last line', () => {
  const f = file(plan({ rows: [row({ validator: '' }), row({ id: 'T2 Beta', expected: '' })] }));
  const r = cli([f]);
  assert.equal(r.status, 1);
  assert.ok(r.lines.some((l) => l.startsWith(`${f}:10: no-validator: `)));
  assert.ok(r.lines.some((l) => l.startsWith(`${f}:11: no-expected: `)));
  assert.ok(r.lines.includes(`${f}: FAIL (plan; 2 findings; claims 0 holds, 0 stale, 0 unverifiable)`));
  assert.equal(r.lines.at(-1), 'plan-lint: FAIL');
});

test('several files are summarised one by one under one verdict', () => {
  const good = file(plan());
  const bad = file(plan({ rows: [row({ validator: '' })] }));
  const r = cli([good, bad]);
  assert.equal(r.status, 1);
  assert.ok(r.lines.some((l) => l.startsWith(`${good}: PASS (plan;`)));
  assert.ok(r.lines.some((l) => l.startsWith(`${bad}: FAIL (plan;`)));
});

test('a list-shaped task section has no rule findings: could not check, unless a claim is stale', () => {
  const list = '# Plan\n\n## Specs\n- S1 First rule.\n- S2 Second rule.\n\n## Tasks\n- T1 [x] Tooling - S1 - inline\n- T2 [ ] Other - S2 - inline\n';
  assert.deepEqual(lintText(list, 'plan'), []);
  const f = file(list);
  const r = cli([f]);
  assert.equal(r.status, 3, r.stdout);
  assert.ok(r.lines.some((l) => l.startsWith(`${f}: COULD NOT CHECK (plan; 0 findings;`)));
  assert.ok(!r.lines.some((l) => l.includes('spec-without-task')));
  const repo = makeRepo();
  const a = commit(repo, 'first');
  commit(repo, 'second');
  const stale = file(`${list}\nlast commit ${a}.\n`);
  const r2 = cli([stale, '--repo', repo]);
  assert.equal(r2.status, 1, r2.stdout);
  assert.ok(r2.lines.some((l) => l.startsWith(`${stale}: FAIL (plan; 0 findings; claims 0 holds, 1 stale`)));
});

test('claim sentences do not span table cells', () => {
  const repo = makeRepo();
  const a = commit(repo, 'first');
  addRemote(repo);
  const split = `| R1 step | done | github.com/x/y, ${a} | 4 local commits not pushed (owner order only) | 2026-12-10 |`;
  assert.deepEqual(checkClaims(split, 'notes', [repo]).map((c) => [c.kind, c.verdict]), [['sha', 'holds']]);
  const one = `| T1 | done | x | ${a} is not pushed | d |`;
  assert.deepEqual(checkClaims(one, 'notes', [repo]).map((c) => [c.kind, c.verdict]), [['not-pushed', 'stale']]);
});

// A remote-tracking branch pointing at `sha`, without any push.
const track = (dir, sha) => git(dir, 'update-ref', 'refs/remotes/origin/main', fullSha(dir, sha));

test('F1: a Risk cell that is not normal or high falls back to the risk flag in the row', () => {
  const head = '| Task | Spec | Risk | Validator | Expected | Detail |\n| --- | --- | --- | --- | --- | --- |\n';
  assert.deepEqual(found(plan({ head, rows: ['| T1 a | S1 | - | `cmd` | ok | worker; risk normal |'] })), []);
  assert.deepEqual(found(plan({ head, rows: ['| T1 a | S1 | - | `cmd` | ok | worker |'] })), [['no-risk', 10]]);
});

test('F2: a sentence continues across soft-wrapped lines; a list item starts a new block', () => {
  const repo = makeRepo();
  const a = commit(repo, 'first');
  commit(repo, 'second');
  const v = checkClaims(`The last local commit\n${a}.`, 'notes', [repo]);
  assert.deepEqual(v.map((c) => [c.line, c.kind, c.verdict]), [[2, 'last-commit', 'stale']]);
  const gaps = (s) => found(plan({ after: s })).filter((x) => x[0] === 'open-gap');
  assert.deepEqual(gaps('Note GAP in contract\nwas resolved.\n'), []);
  assert.deepEqual(gaps('Intro line\nNote GAP in contract\nwas raised.\n'), [['open-gap', 13]]);
  assert.deepEqual(gaps('- GAP G1 open\n- all closed\n'), [['open-gap', 12]]);
});

test('F3: a sha takes the push status of its own clause', () => {
  const repo = makeRepo();
  const a = commit(repo, 'first');
  track(repo, 'HEAD');
  const b = commit(repo, 'second');
  const kv = (s) => checkClaims(s, 'notes', [repo]).map((c) => [c.kind, c.verdict]);
  assert.deepEqual(kv(`${a} was pushed and ${b} is not pushed.`), [['pushed', 'holds'], ['not-pushed', 'holds']]);
  assert.deepEqual(kv(`${a} landed, ${b} is not pushed.`), [['not-pushed', 'stale'], ['not-pushed', 'holds']]);
  assert.deepEqual(kv(`${b} is not pushed but ${a} was pushed.`), [['not-pushed', 'holds'], ['pushed', 'holds']]);
});

test('F4: gap-register rows are judged only by the register rule', () => {
  const reg = '| ID | Question | Blocks | State |\n| --- | --- | --- | --- |\n| GAP-1 | Contract question | none | closed |\n| GAP-2 | q | T1 | open |\n';
  assert.deepEqual(found(plan({ after: reg })), [['open-gap', 15]]);
  assert.deepEqual(found(plan({ after: reg.replace('| T1 | open |', '| none | open |') })), []);
});

test('F5: a plan with 130000 open gaps does not overflow the stack', () => {
  const text = plan({ after: '- NEEDS CLARIFICATION\n'.repeat(130000) });
  const f = file(text);
  const r = spawnSync(process.execPath, [script, f], { encoding: 'utf8', maxBuffer: 1 << 29 });
  assert.equal(r.status, 1, r.stderr.slice(0, 300));
  assert.equal(r.stdout.trimEnd().split(/\r?\n/).at(-1), 'plan-lint: FAIL');
});

test('F6: a spec range with an endpoint that is not a safe integer is ignored promptly', () => {
  const code = `import { parsePlan } from ${JSON.stringify(pathToFileURL(script).href)}; const t = process.argv[1]; console.log(JSON.stringify(parsePlan(t).rows[0].specs));`;
  const text = plan({ rows: [row({ detail: 'S1, S9007199254740992-S9007199254740992; risk normal' })] });
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code, text], { encoding: 'utf8', timeout: 10000 });
  assert.equal(r.status, 0, String(r.error || r.stderr));
  assert.deepEqual(JSON.parse(r.stdout), ['S1']);
});

test('F7: the last-commit phrase may sit earlier in the clause than the sha', () => {
  const repo = makeRepo();
  const a = commit(repo, 'first');
  commit(repo, 'second');
  for (const s of [`The last commit is ${a} now.`, `HEAD is now at ${a}.`, `The HEAD is at commit ${a}.`]) {
    assert.deepEqual(checkClaims(s, 'notes', [repo]).map((c) => [c.kind, c.verdict]), [['last-commit', 'stale']], s);
  }
});

test('F8: every negated push wording is a not-pushed claim', () => {
  const repo = makeRepo();
  const a = commit(repo, 'first');
  track(repo, 'HEAD');
  for (const w of ["hasn't been pushed", 'has not been pushed', "wasn't pushed", 'not yet pushed', 'never pushed', 'unpushed', 'not pushed']) {
    assert.deepEqual(checkClaims(`Commit ${a} ${w}.`, 'notes', [repo]).map((c) => [c.kind, c.verdict]), [['not-pushed', 'stale']], w);
  }
});

test('F9: a Task table heading makes the file a plan', () => {
  const text = plan({ rows: [row({ validator: '' })] }).replace('## Tasks', '## Task table');
  assert.deepEqual(found(text), [['no-validator', 10]]);
  const f = file(text);
  const r = cli([f]);
  assert.equal(r.status, 1, r.stdout);
  assert.ok(r.lines.some((l) => l.startsWith(`${f}: FAIL (plan; 1 findings;`)), r.stdout);
});

test('push status: one polarity in a sentence applies to every sha; both polarities split by clause', () => {
  const repo = makeRepo();
  commit(repo, 'old');
  const mid = commit(repo, 'mid');
  track(repo, 'HEAD');
  const head = commit(repo, 'head');
  const kv = (s) => checkClaims(s, 'notes', [repo]).map((c) => [c.kind, c.verdict]);
  assert.deepEqual(kv(`Both ${head} and ${mid} were pushed.`), [['pushed', 'stale'], ['pushed', 'holds']]);
  assert.deepEqual(kv(`Pushed commits: ${mid}, ${head}.`), [['pushed', 'holds'], ['pushed', 'stale']]);
  assert.deepEqual(kv(`${mid} was pushed though ${head} is not pushed.`), [['pushed', 'holds'], ['not-pushed', 'holds']]);
  assert.deepEqual(kv(`${mid} was pushed and ${head} is not pushed.`), [['pushed', 'holds'], ['not-pushed', 'holds']]);
  assert.deepEqual(kv(`${mid} was pushed, but ${head} is not pushed.`), [['pushed', 'holds'], ['not-pushed', 'holds']]);
});

test('last commit: the first sha after the phrase in the sentence is the claim, commas between are fine', () => {
  const repo = makeRepo();
  const old = commit(repo, 'old');
  commit(repo, 'head');
  const kv = (s) => checkClaims(s, 'notes', [repo]).map((c) => [c.kind, c.verdict]);
  assert.deepEqual(kv(`The last commit, ${old}, is here.`), [['last-commit', 'stale']]);
  assert.deepEqual(kv(`HEAD now at ${old}.`), [['last-commit', 'stale']]);
});

// A plan with everything a digest has to see through: a header, specs, a padded task table, a final review and a log.
const approved = ({ first = 'Plan v1; not approved yet.', spec = '- S1 The first rule holds.', state = 'pending', updated = '2026-12-01',
  validator = '`npm test`', detail = 'S1; risk normal; est 30 min', docs = 'S1; risk normal', check = 'pending', extra = [], log = '' } = {}) => [
  '# Plan', '', first, 'State: draft', 'Goal: one thing.', '', '## Specs', spec, '', '## Tasks',
  '| Task | State | Validator | Expected | Detail | Updated |', '| --- | --- | --- | --- | --- | --- |',
  `| T1 Alpha | ${state} | ${validator} | exit 0 | ${detail} | ${updated} |`,
  `| T2 Docs | pending | \`b\` | exit 0 | ${docs} | 2026-12-01 |`,
  ...extra, '',
  '```', '| T9 Example | pending | `d` | exit 0 | est 5 min. a fenced example | 2026-12-01 |', '```', '',
  '## Final review', '| Task | State | Validator | Expected | Detail | Updated |', '| --- | --- | --- | --- | --- | --- |',
  `| A1 Tests | ${check} | \`e\` | exit 0 | est 5 min | 2026-12-01 |`, '',
  '## Log', '- L1 started', log,
].join('\n');
const digestOf = (text) => {
  const r = cli(['--digest', file(text, tmp('digest'), 'plan.md')]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stderr, '');
  assert.match(r.stdout, /^[0-9a-f]{64}\n$/);
  return r.stdout.trim();
};

test('approval record: a row closed the way the method closes it, and the line that says approved, keep the digest', async () => {
  const before = digestOf(approved());
  const closed = approved({
    first: 'Plan v2 (2026-12-02); its approval is in the log.', state: 'done', check: 'done', updated: '2026-12-05',
    detail: 'S1; risk normal; est 30 min. delivered: 1a2b3c4; two findings, both fixed', log: '- L2 approved\n- L3 T1 done',
  }).replace('State: draft\n', 'State: approved\n');
  assert.equal(digestOf(closed), before);
  const { planDigest } = await import('./digest.mjs');
  assert.equal(planDigest(approved()), before, 'the exported function gives what the command prints');
});

test('approval record: line ends, a byte order mark, spaces at a line end and table padding keep the digest', () => {
  const before = digestOf(approved());
  assert.equal(digestOf(`\uFEFF${approved().replace(/\n/g, '\r\n')}`), before);
  assert.equal(digestOf(approved().replace('Goal: one thing.', 'Goal: one thing.   ').replace('- S1 The first rule holds.', '- S1 The first rule holds. ')), before);
  const padded = approved()
    .replace('| T1 Alpha | pending |', '|   T1 Alpha   |   pending    |')
    .replace('| Task | State | Validator |', '| Task     | State   | Validator      |')
    .replace('| --- | --- | --- |', '|---------|:--------|----------------|')
    .replace('|---------|:--------|----------------|', '|---------|---------|----------------|');
  assert.equal(digestOf(padded), before);
  assert.equal(digestOf(approved().replace('\n## Log\n- L1 started\n', '')), before, 'a plan with no log yet');
});

test('approval record: one word of a spec, a Validator cell, a new row or the estimate changes the digest', () => {
  const before = digestOf(approved());
  const changed = {
    spec: { spec: '- S1 The first rule fails.' },
    validator: { validator: '`npm run test`' },
    row: { extra: ['| T3 New | pending | `c` | exit 0 | S1; risk normal | 2026-12-01 |'] },
    estimate: { detail: 'S1; risk normal; est 31 min' },
    risk: { detail: 'S1; risk high; est 30 min' },
    'a Detail with no estimate counts whole': { docs: 'S1; risk normal. delivered: 1a2b3c4' },
  };
  for (const [what, change] of Object.entries(changed)) assert.notEqual(digestOf(approved(change)), before, what);
  // A fenced example is text of the plan, not a table: what stands after its estimate counts.
  assert.notEqual(digestOf(approved().replace('a fenced example', 'another example')), before);
  // Only the lines above the first section are left out.
  assert.notEqual(digestOf(approved({ spec: '- S1 The first rule holds.\nState: kept here' })), before);
});

test('approval record: a digest of no plan is a usage error, and of an unreadable file exit 3', () => {
  const plan = file(approved(), tmp('digest'), 'plan.md');
  const notes = file('# Notes\n\n## Specs\n- S1 A rule.\n', tmp('digest'), 'notes.md');
  for (const args of [
    ['--digest'], ['--digest', notes], ['--digest', plan, plan], ['--digest', plan, '--gate'], ['--gate', '--digest', plan],
    ['--digest', plan, '--repo', scratch], ['--digest', plan, '--proofs'], ['--digest', plan, '--score', plan],
  ]) {
    const r = cli(args);
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stdout}${r.stderr}`);
    assert.equal(r.stdout, '', args.join(' '));
    assert.match(r.stderr, /--digest <plan>|no task table/, args.join(' '));
  }
  const gone = cli(['--digest', path.join(scratch, 'nowhere.md')]);
  assert.equal(gone.status, 3, gone.stderr);
  assert.equal(gone.stdout, '');
  assert.match(gone.stderr, /nowhere\.md/);
});

test('digest rule: only a heading that is exactly Log starts the log', () => {
  const after = (heading) => approved().replace('## Final review', `${heading}\n\n| Task | Validator |\n| --- | --- |\n| R1 | \`npm test\` |\n\n## Final review`);
  for (const heading of ['## Log rotation', '## Log line', '<!--\n## Log\n-->', '### Log']) {
    assert.notEqual(digestOf(after(heading).replace('| R1 | `npm test` |', '| R1 | `npm run x` |')), digestOf(after(heading)), heading);
  }
  const before = digestOf(approved());
  for (const heading of ['   ## Log', '## Log ##', '## LOG  ']) assert.equal(digestOf(approved({ log: '- L9 later' }).replace('## Log', heading)), before, heading);
});

test('digest rule: cells are read by the columns of the header, and a row that cannot be read so counts as written', () => {
  // A cell left out at the end of a row and filled in later.
  const short = approved().replace('est 30 min | 2026-12-01 |', 'est 30 min |');
  assert.equal(digestOf(short), digestOf(approved()));
  // A pipe inside a code span divides nothing.
  const piped = (command, more = {}) => approved({ validator: `\`npm test | ${command}\``, ...more });
  assert.notEqual(digestOf(piped('head')), digestOf(piped('tail')));
  assert.equal(digestOf(piped('tail', { state: 'done', updated: '2026-12-09', detail: 'S1; risk normal; est 30 min. delivered: 1a2b3c4' })), digestOf(piped('tail')));
  // Too many cells, or too few beside such a pipe: the row is hashed as it is written, progress and all.
  const extra = (state) => approved({ state, detail: 'S1; risk normal; est 30 min | one more' });
  assert.notEqual(digestOf(extra('done')), digestOf(extra('pending')));
  const cut = (state) => piped('tail', { state }).replace('| exit 0 | S1; risk normal; est 30 min | 2026-12-01 |', '| exit 0 |');
  assert.notEqual(digestOf(cut('done')), digestOf(cut('pending')));
});

test('digest rule: a Status column counts as State', () => {
  const status = (value) => approved({ state: value }).replace('| Task | State |', '| Task | Status |');
  assert.equal(digestOf(status('done')), digestOf(status('pending')));
});
