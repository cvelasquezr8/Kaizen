// The rules of a plan, through the command that approves it. Every test has its own scratch guard home, items root and judge
// home under the system temp folder; the real profile, items and hidden tests are never read or written.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { planDigest } from '../plan-lint/digest.mjs';

const tool = fileURLToPath(new URL('./approve-work.mjs', import.meta.url));
const judgeTool = fileURLToPath(new URL('../judge/judge.mjs', import.meta.url));
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-plan-rules-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const fwd = (p) => p.replace(/\\/g, '/');
let made = 0;
const fresh = (name) => { const d = fwd(path.join(root, `${name}${++made}`)); fs.mkdirSync(d, { recursive: true }); return d; };
const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };

// The host session must not leak its own profile, role, items or hidden tests into the processes under test.
const cleanEnv = (extra = {}) => {
  const env = { ...process.env };
  for (const k of ['KAIZEN_ROLE', 'KAIZEN_PANE', 'CLAUDE_CONFIG_DIR', 'KAIZEN_GUARD_HOME', 'KAIZEN_GUARD_TEST', 'KAIZEN_GUARD_WSL', 'KAIZEN_ITEMS_ROOT', 'KAIZEN_JUDGE_HOME', 'KAIZEN_TEST_SKIP_RULE', 'KAIZEN_ROOT', 'CLAUDE_CODE_SESSION_ID', 'NODE_OPTIONS', 'NODE_TEST_CONTEXT']) delete env[k];
  return { ...env, ...extra };
};

const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'core.fsmonitor=false', '-c', 'user.name=x', '-c', 'user.email=x', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
};

// One repository and one Kaizen folder for every test, each with a file a plan cites, and a second worktree of the repository.
const repo = fresh('repo');
git(repo, 'init', '-q', '-b', 'feat/x');
put(`${repo}/code/in-repo.mjs`, 'export {};\n');
git(repo, 'add', '.');
git(repo, 'commit', '-q', '-m', 'chore: init');
const second = fwd(path.join(root, 'second'));
git(repo, 'worktree', 'add', '-q', '-b', 'feat/two', second);
const kit = fresh('kit');
put(`${kit}/kit/in-root.mjs`, 'export {};\n');

const ALPHA = '001 - Alpha';
const ESTIMATE_LINE = 'Estimate: active 10m-20m, wall 30m-40m, 0-100 tokens, $0.00-$1.00 (n=6)';
const row = (id, { state = 'pending', detail = 'S1; depends on none; est 30 min; risk high', files = `code/${id.split(' ')[0]}.mjs`, validator = '`node --test a.test.mjs`' } = {}) =>
  `| ${id} | ${state} | ${validator} | \`# fail 0\` | ${files} | ${detail} | 2026-12-15 |`;
const THREE = [row('T1 Alpha'), row('T2 Beta'), row('T3 Gamma')];
const EVIDENCE = [
  '- E1 VERIFIED (this machine, 2026-12-15): the helper holds the rule (`code/in-repo.mjs:1`, `kit/in-root.mjs:1`).',
  '- E2 VERIFIED (this machine, 2026-12-15): the research holds the business rule, see notes/research.md.',
];
const REGISTER = ['## Gap register', '| ID | Question | Blocks | State |', '| --- | --- | --- | --- |', '| G1 | Which file? | none | closed |', ''];
const OWNER = ['Owner words, 2026-12-15:', '> do it this way', ''];

// A plan that the gate passes and, in an item with its report and hidden tests, every other rule too.
const plan = ({ rows = THREE, estimate = ESTIMATE_LINE, evidence = EVIDENCE, register = REGISTER, owner = OWNER, log = [] } = {}) => [
  '# Plan', '', 'Depends on: none', 'Production code: no', 'Shell: Git Bash', estimate, '',
  ...owner,
  '## Evidence', ...evidence, '',
  ...register,
  '## Specs', '- S1 Rule one. Validator: T1. Boundary: edge case. Negative: bad input fails.', '',
  '## Tasks', '',
  '| Task | State | Validator | Expected | Files | Detail | Updated |',
  '| --- | --- | --- | --- | --- | --- | --- |',
  ...rows, '',
  '## Final review',
  '| Task | State | Validator | Expected | Detail | Updated |',
  '| --- | --- | --- | --- | --- | --- |',
  '| A1 Audit | pending | `node check.mjs` | `AUDIT OK` | est 20 min | 2026-12-15 |', '',
  '## Risks',
  '- R1 Misclassification: a good plan is flagged. Answer: one case per rule.',
  '- R2 Incomplete enforcement: the gate can be skipped. Answer: the method makes it a step.',
  '- R3 Rollback (T1, T2, T3): a bad change ships. Answer: revert it. Rollback: git revert. Installed state: none.', '',
  '## Log', '- L1 2026-12-15 start.', ...log, '',
].join('\n');
const CHANGE_ONLY = { owner: [], register: [], evidence: [EVIDENCE[0]], estimate: '' };

const report = (digest, status = 'PASS') => [
  '# Recheck', '', '```kaizen-gate', `status: ${status}`, 'blocking: no', 'blockers: none', `candidate: ${digest}`, 'suggested_next: approve', '```', '',
].join('\n');

function world() {
  const home = fresh('home');
  const items = fresh('items');
  const judgeHome = fresh('judge-home');
  const item = `${items}/${ALPHA}`;
  put(`${item}/notes/research.md`, 'the rule\n');
  const env = cleanEnv({ KAIZEN_GUARD_HOME: home, KAIZEN_ITEMS_ROOT: items, KAIZEN_JUDGE_HOME: judgeHome, KAIZEN_ROOT: kit, CLAUDE_CODE_SESSION_ID: 'sess-1' });
  const judge = (...args) => {
    const r = spawnSync(process.execPath, [judgeTool, ...args], { encoding: 'utf8', env });
    assert.equal(r.status, 0, r.stderr);
  };
  const hidden = (...tasks) => {
    judge('init');
    const source = put(`${fresh('key')}/case.mjs`, 'export {};\n');
    for (const task of tasks) judge('put', ALPHA, task, source);
  };
  const planAt = (text, file = `${item}/PLAN.md`) => put(file, text);
  const passed = (text, name = 'T0-recheck.md') => put(`${item}/audits/${name}`, report(planDigest(text)));
  const approve = (file, { on = repo, extra = {}, quote = 'go ahead' } = {}) => {
    const r = spawnSync(process.execPath, [tool, 'add', '--repo', on, '--plan', file, '--quote', quote], { encoding: 'utf8', env: { ...env, ...extra }, cwd: root });
    return { status: r.status, out: r.stdout, err: r.stderr };
  };
  // Approved and nothing said: what log mode looks like from outside.
  const quiet = (file, options) => {
    const r = approve(file, options);
    assert.equal(r.status, 0, r.err || r.out);
    assert.equal(r.err, '');
    return r;
  };
  const lines = (at = home) => {
    try { return fs.readFileSync(`${at}/logs/guards.jsonl`, 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch (e) {
      if (e.code === 'ENOENT') return [];
      throw e;
    }
  };
  // The reasons recorded for one rule.
  const said = (rule) => lines().filter((l) => l.rule === rule).map((l) => l.reason);
  const record = (file) => {
    try { return JSON.parse(fs.readFileSync(file.replace(/\.md$/, '.approval.json'), 'utf8')); } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
  };
  const guards = (entry, at = home) => put(`${at}/guards.json`, typeof entry === 'string' ? entry : JSON.stringify({ guards: { 'approve-work': entry } }));
  const entries = (at = home) => {
    try { return JSON.parse(fs.readFileSync(`${at}/state/approved-work.json`, 'utf8')); } catch (e) {
      if (e.code === 'ENOENT') return [];
      throw e;
    }
  };
  return { home, items, judgeHome, item, env, judge, hidden, planAt, passed, approve, quiet, lines, said, record, guards, entries };
}

// A world with the plan of an item, its judge report and a hidden test per task.
function complete(options, file) {
  const w = world();
  const text = plan(options);
  const at = w.planAt(text, file && `${w.item}/${file}`);
  w.passed(text);
  w.hidden('T1', 'T2', 'T3');
  return { w, at, text };
}
// The same plan outside every item folder: a Change.
const change = (w, options) => w.planAt(plan(options), `${fresh('loose')}/PLAN.md`);

// Makes each of these looks of the command at a report of audits/ take ms of its clock.
const slow = (calls, ms) => {
  const script = put(`${fresh('slow')}/slow.mjs`, `import fs from 'node:fs';
const now = Date.now;
let late = 0;
Date.now = () => now() + late;
for (const call of ${JSON.stringify(calls)}) {
  const real = fs[call];
  fs[call] = (file, ...rest) => {
    if (/audits[\\\\/][^\\\\/]+\\.md$/.test(String(file))) late += ${ms};
    return real(file, ...rest);
  };
}
`);
  return { NODE_OPTIONS: `--import ${pathToFileURL(script).href}` };
};

// ---- gate ---------------------------------------------------------------------------------------------------------

test('gate: a plan the gate does not pass is one would-deny line, and the approval goes on', () => {
  const { w } = complete();
  const text = plan({ evidence: [...EVIDENCE, '- E3 VERIFIED (this machine, 2026-12-15): nothing is there (`code/nowhere.mjs:1`).'] });
  const at = w.planAt(text);
  w.passed(text);
  const r = w.quiet(at);
  assert.equal(r.out.split('\n').length, 3, r.out);
  const lines = w.lines();
  assert.deepEqual(lines.map(({ time, ...rest }) => rest), [{
    session: 'sess-1', caller: 'main', guard: 'approve-work', rule: 'gate', verdict: 'would-deny', hatch: null, allowlist: null,
    reason: 'F24 the plan gate does not pass (PLAN.md)',
  }]);
  assert.deepEqual(w.record(at).missing, ['gate']);
  assert.equal(w.entries().length, 1);
});

test('gate: a plan with every proof leaves no line and no list of missing rules', () => {
  const { w, at } = complete();
  w.quiet(at);
  assert.deepEqual(w.lines(), []);
  assert.equal(w.record(at).gate.status, 'PASS');
  assert.ok(!('missing' in w.record(at)), JSON.stringify(w.record(at)));
});

test('gate: a title is no plan file and is asked nothing', () => {
  const w = world();
  w.guards({ mode: 'enforce' });
  w.quiet('the board fix');
  assert.deepEqual(w.lines(), []);
  assert.equal(w.entries()[0].plan, 'the board fix');
});

// ---- estimate -----------------------------------------------------------------------------------------------------

test('estimate: an item plan with no Estimate line, or a live task with no minutes, is one line', () => {
  for (const options of [{ estimate: '' }, { rows: [row('T1 Alpha', { detail: 'S1; depends on none; risk high' }), ...THREE.slice(1)] }]) {
    const { w, at } = complete(options);
    w.quiet(at);
    assert.deepEqual(w.said('estimate'), ['F16 no Estimate line or a live task without minutes (PLAN.md)']);
    assert.ok(w.record(at).missing.includes('estimate'));
  }
});

test('estimate: an item plan with the line and the minutes leaves no line', () => {
  const { w, at } = complete();
  w.quiet(at);
  assert.equal(w.record(at).estimate.minutes, 110);
  assert.deepEqual(w.said('estimate'), []);
});

test('estimate: a Change is not asked for it', () => {
  const w = world();
  const at = change(w, CHANGE_ONLY);
  w.guards({ mode: 'log', rules: { estimate: 'enforce' } });
  w.quiet(at);
  assert.equal(w.record(at).estimate.line, null);
  assert.deepEqual(w.lines(), []);
});

// ---- waves --------------------------------------------------------------------------------------------------------

const UNREADABLE = row('T2 Beta', { detail: 'S1; depends on the audit; est 30 min; risk high' });

test('waves: three open tasks whose waves cannot be worked out are one line', () => {
  const { w, at } = complete({ rows: [THREE[0], UNREADABLE, THREE[2]] });
  w.quiet(at);
  assert.deepEqual(w.said('waves'), ['F19 the waves of the open tasks could not be worked out (PLAN.md)']);
});

test('waves: three open tasks whose waves are kept leave no line', () => {
  const { w, at } = complete();
  w.quiet(at);
  assert.equal(w.record(at).waves.totalMinutes, 90);
  assert.deepEqual(w.said('waves'), []);
});

test('waves: a plan with two open tasks, and a Change, are not asked for them', () => {
  const { w, at } = complete({ rows: [THREE[0], UNREADABLE, row('T3 Gamma', { state: 'done' })] });
  w.guards({ mode: 'log', rules: { waves: 'enforce' } });
  w.quiet(at);
  assert.ok(w.record(at).waves.error, 'the part failed');
  const loose = change(w, { rows: [THREE[0], UNREADABLE, THREE[2]] });
  w.quiet(loose);
  assert.ok(w.record(loose).waves.error, 'the part failed');
  assert.deepEqual(w.said('waves'), []);
});

// ---- brief --------------------------------------------------------------------------------------------------------

test('brief: an item plan that cites no file of its item, or keeps no gap register, is one line', () => {
  const NO_FILE = 'no evidence cites a file of the item';
  const NO_REGISTER = 'no gap register and no line that says there is no gap';
  const outside = put(`${fresh('elsewhere')}/other.md`, 'x\n');
  const cases = [
    [{ evidence: [EVIDENCE[0]] }, NO_FILE],
    [{ evidence: [EVIDENCE[0], `- E2 VERIFIED (this machine, 2026-12-15): see notes/gone.md, \`${outside}\` and \`notes\`.`] }, NO_FILE],
    // The text above the items of the section is no item.
    [{ evidence: ['Read from notes/research.md.', EVIDENCE[0]] }, NO_FILE],
    [{ register: [] }, NO_REGISTER],
    [{ register: [], evidence: [EVIDENCE[0]] }, `${NO_FILE}, and ${NO_REGISTER}`],
  ];
  for (const [options, words] of cases) {
    const { w, at } = complete(options);
    w.quiet(at);
    assert.deepEqual(w.said('brief'), [`F21 ${words} (PLAN.md)`], JSON.stringify(options));
  }
});

test('brief: a path from the plan, its parent or the item and a gap register or a line of no gaps leave no line', () => {
  const cited = (p) => [EVIDENCE[0], `- E2 VERIFIED (this machine, 2026-12-15): the research (\`${p}:1\`).`];
  for (const [p, register] of [
    ['near.md', ['Gap register: none', '']],
    ['side/above.md', ['No gaps: the rule is in the code.', '']],
    ['notes/research.md', REGISTER],
  ]) {
    const { w, at } = complete({ evidence: cited(p), register }, 'use/deep/PLAN.md');
    put(`${w.item}/use/deep/near.md`, 'x\n');
    put(`${w.item}/use/side/above.md`, 'x\n');
    w.quiet(at);
    assert.deepEqual(w.said('brief'), [], p);
  }
});

test('brief: a Change is not asked for it', () => {
  const w = world();
  w.guards({ mode: 'log', rules: { brief: 'enforce' } });
  w.quiet(change(w, CHANGE_ONLY));
  assert.deepEqual(w.lines(), []);
});

// ---- answers ------------------------------------------------------------------------------------------------------

test('answers: an item plan with no dated words of the owner is one line', () => {
  for (const options of [
    { owner: [] },
    { owner: ['Owner words:', '> do it', ''] },
    { owner: ['Owner words, 2026-12-15:', '', 'He said yes.', '', '> too far', ''] },
    { owner: [], evidence: [...EVIDENCE, '- E3 OWNER-SAID (2026-12-15): a new rule records first.'] },
    { owner: [], evidence: [...EVIDENCE, '- E3 OWNER-SAID: he said "record first".'] },
    { owner: [], log: ['Owner words, 2026-12-15:', '> do it'] },
  ]) {
    const { w, at } = complete(options);
    w.quiet(at);
    assert.deepEqual(w.said('answers'), ['F22 no answer of the owner with a date and words in quotes (PLAN.md)'], JSON.stringify(options));
  }
});

test('answers: a dated line with a quote under it, or an OWNER-SAID item with a date and quoted words, leaves no line', () => {
  for (const options of [
    { owner: ['Owner words on the scope, 2026-12-15:', '', '', '> do it', ''] },
    { owner: [], evidence: [...EVIDENCE, '- E3 OWNER-SAID (2026-12-15): a new rule', '  records first: "yes".'] },
  ]) {
    const { w, at } = complete(options);
    w.quiet(at);
    assert.deepEqual(w.said('answers'), [], JSON.stringify(options));
  }
});

test('answers: a Change is not asked for them', () => {
  const w = world();
  w.guards({ mode: 'log', rules: { answers: 'enforce' } });
  w.quiet(change(w, CHANGE_ONLY));
  assert.deepEqual(w.lines(), []);
});

// ---- judge --------------------------------------------------------------------------------------------------------

test('judge: a medium or high plan with no report that passes its digest is one line, and the search stops after 5 s', () => {
  const NONE = 'F23 no judge report passes the digest of the plan (PLAN.md)';
  const medium = [row('T1 Alpha', { detail: 'S1; depends on none; est 30 min; risk normal' })];
  for (const [options, files] of [
    [{ rows: medium }, {}],
    [{}, { 'T0-recheck.md': report('a'.repeat(64)) }],
    [{}, { 'T0-recheck.md': report(planDigest(plan()), 'FAIL') }],
    [{}, { 'T0-recheck.txt': report(planDigest(plan())), 'old/T0-recheck.md': report(planDigest(plan())) }],
    [{ log: ['- L2 2026-12-15 plan judge skipped:'] }, {}],
    [{ log: ['- L2 2026-12-15 plan judge skipped: the owner asked for it.'] }, {}],
    // The words of a reason count only after the colon, and only as whole words.
    [{ log: ['- L2 2026-12-15 confirmed, tier low; plan judge skipped: a small plan.'] }, {}],
    [{ log: ['- L2 2026-12-15 plan judge skipped: unconfirmed findings, a lower tier.'] }, {}],
  ]) {
    const w = world();
    const at = w.planAt(plan(options));
    for (const [name, text] of Object.entries(files)) put(`${w.item}/audits/${name}`, text);
    w.quiet(at);
    assert.deepEqual(w.said('judge'), [NONE], JSON.stringify([options, files]));
  }
  // Each report read takes six seconds of the clock of the command.
  const w = world();
  const at = w.planAt(plan());
  put(`${w.item}/audits/A.md`, 'nothing\n');
  put(`${w.item}/audits/B.md`, 'nothing\n');
  w.quiet(at, { extra: slow(['readFileSync'], 6000) });
  assert.deepEqual(w.said('judge'), ['F23 not found in 5 s (PLAN.md)']);
});

test('judge: a report that passes the digest, or a skip with its reason in the Log, leaves no line', () => {
  const { w, at, text } = complete();
  // Newer reports of another version of the plan do not hide it.
  const later = put(`${w.item}/audits/Z-recheck.md`, report('b'.repeat(64)));
  fs.utimesSync(later, new Date(), new Date(Date.now() + 60000));
  w.quiet(at);
  assert.equal(w.record(at).digest, planDigest(text));
  assert.deepEqual(w.said('judge'), []);
  // The reports named after the plan go first: an old one is found when the clock only allows a few looks at the folder.
  const named = world();
  const file = named.planAt(plan(), `${named.item}/Export-Plan.md`);
  const old = named.passed(plan(), 'EXPORT-recheck.md');
  fs.utimesSync(old, new Date(), new Date(Date.now() - 60000));
  for (let i = 0; i < 6; i++) put(`${named.item}/audits/T${i}-audit.md`, report('b'.repeat(64)));
  named.quiet(file, { extra: slow(['statSync', 'readFileSync'], 2000) });
  assert.deepEqual(named.said('judge'), []);
  // A name only goes first: the one that passes may have any other.
  const other = world();
  const at2 = other.planAt(plan(), `${other.item}/Export-Plan.md`);
  put(`${other.item}/audits/export-judge.md`, report('b'.repeat(64)));
  other.passed(plan(), 'T7-recheck.md');
  other.quiet(at2);
  assert.deepEqual(other.said('judge'), []);
  for (const reason of ['every task corrects a Confirmed finding.', 'the risk TIER of the plan is Low.', 'low-tier plan']) {
    const skipped = world();
    skipped.quiet(skipped.planAt(plan({ log: [`- L2 2026-12-15 Plan judge skipped: ${reason}`] })));
    assert.deepEqual(skipped.said('judge'), [], reason);
  }
});

test('judge: an item plan of tier low is not asked for one', () => {
  const low = [
    row('T1 Alpha', { files: 'docs/a.md, `b.json`', detail: 'S1; depends on none; est 30 min; risk normal' }),
    row('T2 Beta', { files: 'none', detail: 'S1; depends on none; est 30 min; risk normal' }),
    row('T3 Gamma', { files: 'item folder only', detail: 'S1; depends on none; est 30 min; risk normal' }),
  ];
  const w = world();
  w.guards({ mode: 'log', rules: { judge: 'enforce' } });
  w.quiet(w.planAt(plan({ rows: low })));
  assert.deepEqual(w.said('judge'), []);
  // One entry that is not docs or config, or an empty cell, and the plan is medium.
  for (const files of ['docs/a.md, tools/x.mjs', 'package.json', '']) {
    const other = world();
    other.quiet(other.planAt(plan({ rows: [row('T1 Alpha', { files, detail: 'S1; depends on none; est 30 min; risk normal' })] })));
    assert.equal(other.said('judge').length, 1, files);
  }
});

// ---- hidden test --------------------------------------------------------------------------------------------------

const NO_HIDDEN = 'F40 a high task with a command has no hidden test (PLAN.md)';

test('hidden-test: a high task with a command and no hidden test is one line', () => {
  const w = world();
  const text = plan();
  const at = w.planAt(text);
  w.passed(text);
  w.quiet(at);
  assert.deepEqual(w.said('hidden-test'), [NO_HIDDEN], 'no store');
  w.hidden('T1', 'T2');
  w.quiet(w.planAt(text, `${w.item}/SECOND.md`));
  assert.deepEqual(w.said('hidden-test').slice(1), ['F40 a high task with a command has no hidden test (SECOND.md)'], 'one task with none');
});

test('hidden-test: a hidden test for every high task with a command leaves no line', () => {
  const { w, at } = complete();
  w.quiet(at);
  assert.deepEqual(w.said('hidden-test'), []);
});

test('hidden-test: a high task with no command, a task of normal risk and a dropped one are not asked', () => {
  const w = world();
  w.guards({ mode: 'log', rules: { 'hidden-test': 'enforce' } });
  w.quiet(w.planAt(plan({ rows: [
    row('T1 Alpha', { validator: 'the owner reads it' }),
    row('T2 Beta', { detail: 'S1; depends on none; est 30 min; risk normal' }),
    row('T3 Gamma', { state: 'dropped' }),
  ] })));
  w.quiet(change(w));
  assert.deepEqual(w.said('hidden-test'), []);
});

// ---- the modes and the rest ---------------------------------------------------------------------------------------

test('log mode: one line per missing rule and nothing printed, and the same digest approved again writes none', () => {
  const w = world();
  const at = w.planAt(plan({ owner: [], register: [] }));
  w.quiet(at);
  const names = ['brief', 'answers', 'judge', 'hidden-test'];
  assert.deepEqual(w.lines().map((l) => [l.rule, l.verdict]), names.map((n) => [n, 'would-deny']));
  assert.deepEqual(w.record(at).missing, names);
  w.quiet(at, { on: second });
  assert.equal(w.lines().length, 4, 'the same plan for a second worktree is one case');
  assert.equal(w.entries().length, 2);
  // Another digest is another case.
  w.planAt(plan({ owner: [], register: [] }).replace('Rule one', 'Rule two'));
  w.quiet(at);
  assert.equal(w.lines().length, 8);

  // What cannot be used of guards.json, or a line that cannot be written, is one line and every rule records.
  for (const [entry, pattern] of [['{', /guards\.json/], [{ mode: 'enforce', rules: { 'no-such-rule': 'log' } }, /no-such-rule/]]) {
    const other = world();
    other.guards(entry);
    const r = other.approve(other.planAt(plan()));
    assert.equal(r.status, 0, r.err);
    assert.equal(r.err.trim().split('\n').length, 1, r.err);
    assert.match(r.err, pattern);
    assert.equal(other.lines().length, 2, r.err);
    assert.equal(other.entries().length, 1);
  }
  const unwritable = world();
  put(`${unwritable.home}/logs`, 'a file where the folder of the log goes\n');
  const planned = unwritable.planAt(plan());
  const r = unwritable.approve(planned);
  assert.equal(r.status, 0, r.err);
  assert.equal(r.err.trim().split('\n').length, 1, r.err);
  assert.match(r.err, /^approve-work: a decision line cannot be written/);
  assert.equal(unwritable.entries().length, 1);
  assert.deepEqual(unwritable.record(planned).missing, ['judge', 'hidden-test']);
});

test('enforce mode: each missing rule is named with its proof, nothing is written and the exit is 1', () => {
  const w = world();
  const text = plan({ owner: [], register: [] });
  const at = w.planAt(text);
  w.guards({ mode: 'log', rules: { judge: 'enforce', answers: 'enforce' } });
  const r = w.approve(at);
  assert.equal(r.status, 1, r.out + r.err);
  assert.equal(r.out, '');
  const printed = r.err.trimEnd().split('\n');
  assert.equal(printed.length, 2, r.err);
  assert.match(printed[0], /^approve-work: answers \(F22\): no answer of the owner with a date and words in quotes \(PLAN\.md\)\. .*Owner words/);
  assert.match(printed[1], /^approve-work: judge \(F23\): no judge report passes the digest of the plan \(PLAN\.md\)\. .*audits\//);
  assert.ok(printed[1].includes(planDigest(text)), printed[1]);
  assert.match(printed[1], /every task corrects a confirmed finding or the risk tier of the plan is low/);
  assert.deepEqual(w.entries(), []);
  assert.equal(w.record(at), null);
  assert.deepEqual(w.lines().map((l) => [l.rule, l.verdict]).sort(), [['answers', 'deny'], ['brief', 'would-deny'], ['hidden-test', 'would-deny'], ['judge', 'deny']]);

  // With the proofs there, the approval of a plan under enforce is the one of today.
  w.guards({ mode: 'enforce' });
  const full = plan();
  w.planAt(full);
  w.passed(full);
  w.hidden('T1', 'T2', 'T3');
  const done = w.quiet(at);
  assert.match(done.out, /^APPROVED feat\/x in .+\nrecord: .+PLAN\.approval\.json\n$/);
  assert.equal(w.entries().length, 1);

  // A line that cannot be written stops nothing.
  const other = world();
  other.guards({ mode: 'enforce' });
  put(`${other.home}/logs`, 'a file where the folder of the log goes\n');
  const ran = other.approve(other.planAt(plan()));
  assert.equal(ran.status, 0, ran.err);
  assert.equal(ran.err.trim().split('\n').length, 1, ran.err);
  assert.equal(other.entries().length, 1);
});

test('a note with no task table is asked nothing, also under enforce', () => {
  const w = world();
  w.guards({ mode: 'enforce' });
  const at = w.planAt('# Note\n\n## Tasks\n\n- fix it\n', `${w.item}/NOTE.md`);
  const r = w.approve(at);
  assert.equal(r.status, 0, r.err);
  assert.match(r.err, /^approve-work: .+NOTE\.md has no task table: no record written\n$/);
  assert.deepEqual(w.lines(), []);
  assert.equal(w.entries().length, 1);
  assert.equal(w.record(at), null);
});

test('hidden-test: a task whose test is planned, or that says why it has none, leaves no line', () => {
  const detail = (end) => `S1; depends on none; est 30 min; risk high; ${end}`;
  const w = world();
  w.quiet(w.planAt(plan({ rows: [
    row('T1 Alpha', { detail: detail('hidden test: planned') }),
    row('T2 Beta', { detail: detail('no hidden test: the check is by eye') }),
  ] })));
  assert.deepEqual(w.said('hidden-test'), []);
  const bare = world();
  bare.quiet(bare.planAt(plan({ rows: [row('T1 Alpha', { detail: detail('no hidden test:') })] })));
  assert.deepEqual(bare.said('hidden-test'), [NO_HIDDEN]);
});

test('the modes and the lines are those of the profile that runs the command, and an importer keeps its own home', () => {
  const w = world();
  const config = fresh('config');
  const kaizen = `${config}/kaizen`;
  w.guards({ mode: 'enforce' }, kaizen);
  const at = w.planAt(plan({ owner: [] }));
  const env = { ...w.env, CLAUDE_CONFIG_DIR: config };
  delete env.KAIZEN_GUARD_HOME;
  const script = put(`${fresh('use')}/use.mjs`, `import { add } from ${JSON.stringify(pathToFileURL(tool).href)};
const [repo, plan] = process.argv.slice(2);
try { add({ repo, plan, quote: 'go ahead' }); } catch (e) { console.log('refused'); }
console.log(String(process.env.KAIZEN_GUARD_HOME));
`);
  const r = spawnSync(process.execPath, [script, repo, at], { encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'refused\nundefined\n');
  assert.deepEqual(w.lines(kaizen).map((l) => [l.rule, l.verdict]), [['answers', 'deny'], ['judge', 'deny'], ['hidden-test', 'deny']]);
  assert.deepEqual(w.lines(), []);
  assert.deepEqual(w.entries(kaizen), []);
});

test('no output, line or record holds a path of the judge store', () => {
  const w = world();
  w.hidden('T1');
  const stored = JSON.parse(fs.readFileSync(`${w.judgeHome}/judge.json`, 'utf8')).root;
  const clean = (...texts) => {
    for (const text of texts) {
      for (const secret of [path.basename(stored), 'judge-home', 'judge.json']) assert.ok(!text.includes(secret), `${secret} in ${text}`);
    }
  };
  const all = () => JSON.stringify(w.lines());
  const at = w.planAt(plan());
  w.guards({ mode: 'enforce' });
  let r = w.approve(at);
  assert.equal(r.status, 1, r.out + r.err);
  assert.match(r.err, /hidden-test \(F40\)/);
  clean(r.out, r.err, all());
  // A store whose record cannot be read counts as missing, in fixed words.
  fs.rmSync(`${w.judgeHome}/judge.json`);
  fs.mkdirSync(`${w.judgeHome}/judge.json`);
  r = w.approve(at);
  assert.equal(r.status, 1, r.out + r.err);
  assert.match(r.err, /hidden-test \(F40\): could not be read \(PLAN\.md\)/);
  clean(r.out, r.err, all());
  w.guards({ mode: 'log' });
  r = w.quiet(at);
  clean(r.out, all(), JSON.stringify(w.record(at)));
});

test('the skip variable takes one rule out of the list, only in a test run', () => {
  const skipped = world();
  skipped.guards({ mode: 'log', rules: { judge: 'enforce' } });
  const at = skipped.planAt(plan());
  skipped.quiet(at, { extra: { KAIZEN_GUARD_TEST: '1', KAIZEN_TEST_SKIP_RULE: 'judge' } });
  assert.deepEqual(skipped.lines().map((l) => l.rule), ['hidden-test']);
  assert.deepEqual(skipped.record(at).missing, ['hidden-test']);
  const r = skipped.approve(at, { extra: { KAIZEN_TEST_SKIP_RULE: 'judge' } });
  assert.equal(r.status, 1, r.out + r.err);
  assert.match(r.err, /judge \(F23\)/);
});
