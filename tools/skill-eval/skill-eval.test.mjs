// Tests for the skill eval runner. No model call: the vendor command is a fake passed in by the test.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
// Loaded inside each test so a missing module fails that test, not the whole file.
const load = () => import('./skill-eval.mjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-eval-test-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
let n = 0;
const write = (dir, files) => {
  for (const [rel, text] of Object.entries(files)) {
    const f = path.join(dir, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
  }
  return dir;
};

const GOOD = JSON.stringify([{ text: 'The cause is src/key.js:3.' }, { tool: 'Edit', input: { file_path: 'src/key.js' } }]);
const BAD = JSON.stringify([{ tool: 'Edit', input: { file_path: 'src/page.js' } }, { text: 'Fixed in src/page.js:9.' }]);
const repo = (over = {}) => write(path.join(tmp, `repo-${n++}`), {
  'CORE.md': '# Core\r\nSay "hi": always.\r\n',
  'skills/demo/SKILL.md': '---\nname: demo\n---\n',
  'evals/skills/demo/one/prompt.md': '---\nmax_turns: 5\n---\n\nFix it.\n',
  'evals/skills/demo/one/fixture/src/key.js': 'x\n',
  'evals/skills/demo/one/graders/cause.md': "---\ntype: regex\ntarget: last_message\npattern: 'key\\.js:3'\n---\n",
  'evals/skills/demo/one/graders/fired.md': "---\ntype: tool_used\ntool: Skill\n---\n",
  'evals/skills/demo/one/answers/good.json': GOOD,
  'evals/skills/demo/one/answers/bad.json': BAD,
  ...over,
});

// A result document in the vendor's shape: `pass` runs score 1, the rest 0; `fired` with-arm runs called the skill.
const arm = (total, pass, { fired, errors = 0 } = {}) => Array.from({ length: total }, (_, i) => ({
  score: i < pass ? 1 : 0, passed: i < pass, costUsd: 0.1, judgeCostUsd: 0, durationSeconds: 20,
  error: i >= total - errors ? 'API error 429' : null,
  graders: i >= total - errors ? [] : [
    { name: 'cause', passed: i < pass, scored: true },
    ...(fired === undefined ? [] : [{ name: 'fired', passed: i < fired, scored: false }]),
  ],
}));
const result = (withPass, withoutPass, { fired = 15, total = 15, errors = 0, partial = false } = {}) => ({
  schemaVersion: 1, partial, partialReason: partial ? 'cost_ceiling' : undefined, costUsd: 3, durationSeconds: 100,
  cases: [{ name: 'one', graders: [{ name: 'cause', type: 'regex' }, { name: 'fired', type: 'tool_used', config: { tool: 'Skill' } }],
    arms: { with: arm(total, withPass, { fired, errors }), without: arm(total, withoutPass) } }],
});

const RULES = [
  ['both arms at 2 or less is no verdict', 2, 2, 15, 'floor'],
  ['both arms at zero is no verdict, even when the skill rarely loaded', 0, 0, 3, 'floor'],
  ['3 with the skill is above the floor', 3, 2, 15, 'retire'],
  ['3 without the skill is above the floor', 2, 3, 15, 'retire'],
  ['baseline 13 is too easy, whatever the delta', 15, 13, 15, 'too-easy'],
  ['baseline 12 with a small delta is not too easy', 13, 12, 15, 'retire'],
  ['delta +6 and fired 10 keeps', 11, 5, 10, 'keep'],
  ['fired 9 asks for the named rerun even with a high delta', 15, 5, 9, 'rerun-named'],
  ['delta +5 is unresolved', 10, 5, 15, 'unresolved'],
  ['delta +2 is unresolved', 7, 5, 15, 'unresolved'],
  ['delta +1 retires', 6, 5, 15, 'retire'],
  ['a negative delta retires', 3, 5, 15, 'retire'],
];
for (const [name, withPass, withoutPass, fired, verdict] of RULES) {
  test(`verdict: ${name}`, async () => {
    const { decide } = await load();
    const v = decide([result(withPass, withoutPass, { fired })]);
    assert.equal(v.verdict, verdict, JSON.stringify(v));
    assert.deepEqual([v.with, v.without, v.fired, v.runsWith, v.runsWithout], [withPass, withoutPass, fired, 15, 15]);
  });
}

test('verdict: a run that ended on an API error is not a failed run, so the result is incomplete', async () => {
  const { decide } = await load();
  const v = decide([result(12, 5, { errors: 1 })]);
  assert.equal(v.verdict, 'incomplete');
  assert.equal(v.runsWith, 14);
});

test('verdict: a run that hit its turn limit was graded and counts', async () => {
  const { decide } = await load();
  const r = result(12, 5);
  r.cases[0].arms.with[14].error = 'max turns reached';
  assert.equal(decide([r]).verdict, 'keep');
});

test('verdict: fewer than 15 runs an arm, or a cost stop, is incomplete', async () => {
  const { decide } = await load();
  assert.equal(decide([result(5, 1, { total: 5, fired: 5 })]).verdict, 'incomplete');
  assert.equal(decide([result(5, 1, { total: 5, fired: 5, partial: true })]).verdict, 'incomplete');
});

test('verdict: several result files add up, with cost and seconds per run', async () => {
  const { decide } = await load();
  const part = () => result(4, 1, { total: 5, fired: 5 });
  const v = decide([part(), part(), part()]);
  assert.equal(v.verdict, 'keep');
  assert.deepEqual([v.with, v.without, v.costUsd], [12, 3, 9]);
  assert.equal(v.secondsPerRun, 20);
  assert.ok(Math.abs(v.usdPerRun - 0.1) < 1e-9);
});

test('build: the plugin holds the skill and the cases, the core text for both arms, and no answers', async () => {
  const { buildPlugin } = await load();
  const root = repo();
  const dir = buildPlugin({ repo: root, skill: 'demo', parent: tmp });
  const at = (rel) => path.join(dir, rel);
  assert.equal(JSON.parse(fs.readFileSync(at('.claude-plugin/plugin.json'), 'utf8')).name, 'kaizen-eval');
  assert.ok(fs.existsSync(at('skills/demo/SKILL.md')));
  assert.ok(fs.existsSync(at('evals/one/graders/cause.md')));
  assert.ok(fs.existsSync(at('evals/one/fixture/src/key.js')));
  assert.ok(!fs.existsSync(at('evals/one/answers')), 'the answers stay in the repo');
  const yaml = fs.readFileSync(at('evals/one/case.yaml'), 'utf8');
  const line = yaml.split('\n').find((l) => l.includes('append_system_prompt:'));
  assert.equal(JSON.parse(line.slice(line.indexOf(':') + 1)), '# Core\nSay "hi": always.\n');
  assert.match(yaml, /scaffold_script: scaffold\.sh/);
  assert.ok(!fs.readFileSync(at('evals/one/scaffold.sh'), 'utf8').includes('\r'), 'bash needs LF');
});

test('build: an unknown skill or a skill without cases is refused', async () => {
  const { buildPlugin } = await load();
  assert.throws(() => buildPlugin({ repo: repo(), skill: 'nope', parent: tmp }), /no skill/);
  assert.throws(() => buildPlugin({ repo: write(path.join(tmp, `r-${n++}`), { 'CORE.md': 'x', 'skills/demo/SKILL.md': 'x' }), skill: 'demo', parent: tmp }), /no cases/);
});

test('command: never publishes and always carries a cost cap', async () => {
  const { evalArgs } = await load();
  const args = evalArgs({ plugin: 'P', out: 'O', runs: 5, model: 'm', cap: 7.5, jobs: 4 });
  assert.deepEqual(args.slice(0, 3), ['plugin', 'eval', 'P']);
  assert.ok(args.includes('--no-publish'));
  assert.ok(!args.includes('--publish-report'));
  assert.equal(args[args.indexOf('--max-cost-usd') + 1], '7.5');
  assert.equal(args[args.indexOf('--ablation') + 1], 'with-without');
  for (const cap of [undefined, 0, -1, NaN, 15.01]) assert.throws(() => evalArgs({ plugin: 'P', out: 'O', runs: 5, model: 'm', cap, jobs: 4 }), /cap/);
});

test('command: a case filter reaches the vendor command, before the tool list', async () => {
  const { evalArgs } = await load();
  const base = { plugin: 'P', out: 'O', runs: 2, model: 'm', cap: 1, jobs: 2 };
  const args = evalArgs({ ...base, only: 'one' });
  assert.equal(args[args.indexOf('--case') + 1], 'one');
  assert.ok(args.indexOf('--case') < args.indexOf('--allow-tools'));
  assert.ok(!evalArgs(base).includes('--case'));
});

test('run: a filter that names no case is refused before any spend', async () => {
  const { runSkill } = await load();
  const spawn = () => assert.fail('the vendor command must not run');
  assert.throws(() => runSkill({ repo: repo(), skill: 'demo', out: path.join(tmp, `out-${n++}`), cap: 1, only: 'two', spawn, tmpRoot: tmp }), /no case two/);
});

test('check: a case counts only when good answers pass and bad answers fail', async () => {
  const { checkCases } = await load();
  assert.deepEqual(checkCases({ repo: repo(), skill: 'demo' }), []);
  const swapped = repo({ 'evals/skills/demo/one/answers/bad.json': GOOD });
  assert.match(checkCases({ repo: swapped, skill: 'demo' }).join(), /bad\.json passes/);
  const broken = repo({ 'evals/skills/demo/one/answers/good.json': BAD });
  assert.match(checkCases({ repo: broken, skill: 'demo' }).join(), /good\.json fails/);
  const none = repo();
  fs.rmSync(path.join(none, 'evals/skills/demo/one/answers/bad.json'));
  assert.match(checkCases({ repo: none, skill: 'demo' }).join(), /no bad answer/);
});

test('check: a grader the checker cannot grade is reported, never skipped', async () => {
  const { checkCases } = await load();
  const root = repo({ 'evals/skills/demo/one/graders/judge.md': '---\ntype: llm\n---\n\nPASS if good.\n' });
  assert.match(checkCases({ repo: root, skill: 'demo' }).join(), /judge: .*llm/);
});

test('run: runs the vendor command, keeps the traces next to the result and removes the temporary folders', async () => {
  const { runSkill } = await load();
  const out = path.join(tmp, `out-${n++}`);
  const evalTmp = path.join(tmp, 'claude-eval-abc');
  let seen;
  const spawn = (cmd, args) => {
    seen = { cmd, args, plugin: args[2], existed: fs.existsSync(args[2]) };
    const r = result(12, 5);
    const trace = path.join(write(evalTmp, { 'out/trace.jsonl': '{}\n' }), 'out', 'trace.jsonl');
    r.cases[0].arms.with[0].tracePath = trace;
    write(args[args.indexOf('--output-dir') + 1], { 'aggregate-result.json': JSON.stringify(r) });
    return { status: 0 };
  };
  const v = runSkill({ repo: repo(), skill: 'demo', out, runs: 5, cap: 3, spawn, tmpRoot: tmp });
  assert.equal(v.verdict, 'keep');
  assert.equal(seen.cmd, 'claude');
  assert.ok(seen.existed);
  assert.ok(!fs.existsSync(seen.plugin), 'the temporary plugin is gone');
  assert.ok(!fs.existsSync(evalTmp), 'the kept run folder is gone');
  assert.ok(fs.existsSync(path.join(out, 'traces', 'one-with-1.jsonl')));
});

test('run: a trace path outside a vendor run folder is never removed', async () => {
  const { runSkill } = await load();
  const out = path.join(tmp, `out-${n++}`);
  const other = write(path.join(tmp, 'other'), { 'out/trace.jsonl': '{}\n' });
  const spawn = (cmd, args) => {
    const r = result(12, 5);
    r.cases[0].arms.with[0].tracePath = path.join(other, 'out', 'trace.jsonl');
    write(args[args.indexOf('--output-dir') + 1], { 'aggregate-result.json': JSON.stringify(r) });
    return { status: 0 };
  };
  runSkill({ repo: repo(), skill: 'demo', out, runs: 5, cap: 3, spawn, tmpRoot: tmp });
  assert.ok(fs.existsSync(other));
});

test('run: refuses before any spend when a case fails its check or the output folder has a result', async () => {
  const { runSkill } = await load();
  const spawn = () => assert.fail('the vendor command must not run');
  const bad = repo({ 'evals/skills/demo/one/answers/bad.json': GOOD });
  assert.throws(() => runSkill({ repo: bad, skill: 'demo', out: path.join(tmp, `out-${n++}`), runs: 5, cap: 3, spawn, tmpRoot: tmp }), /bad\.json passes/);
  const used = write(path.join(tmp, `out-${n++}`), { 'aggregate-result.json': '{}' });
  assert.throws(() => runSkill({ repo: repo(), skill: 'demo', out: used, runs: 5, cap: 3, spawn, tmpRoot: tmp }), /already/);
});

test('run: no result file is an error, not a verdict', async () => {
  const { runSkill } = await load();
  assert.throws(() => runSkill({ repo: repo(), skill: 'demo', out: path.join(tmp, `out-${n++}`), runs: 5, cap: 3, spawn: () => ({ status: 1 }), tmpRoot: tmp }), /no result/);
});

// ---------- hidden test ----------
const CHECK = `import fs from 'node:fs';
const [ws, part] = process.argv.slice(2);
const text = fs.readFileSync(ws + '/src/key.js', 'utf8');
process.exit((part === 'symptom' ? !text.includes('crash') : text.includes('right')) ? 0 : 1);
`;
const hiddenRepo = (over = {}) => repo({
  'evals/skills/demo/one/fixture/src/key.js': 'crash\n',
  'evals/skills/demo/one/hidden/check.mjs': CHECK,
  'evals/skills/demo/one/answers/good-fix/src/key.js': 'right\n',
  'evals/skills/demo/one/answers/bad-fix/src/key.js': 'guard\n',
  ...over,
});

test('hidden: the test never reaches the plugin', async () => {
  const { buildPlugin } = await load();
  const dir = buildPlugin({ repo: hiddenRepo(), skill: 'demo', parent: tmp });
  assert.ok(!fs.existsSync(path.join(dir, 'evals/one/hidden')));
  assert.ok(!fs.existsSync(path.join(dir, 'evals/one/answers')));
});

test('hidden: a case counts only when the obvious fix hides the symptom and still fails', async () => {
  const { checkCases } = await load();
  const at = 'evals/skills/demo/one/';
  const problems = (over) => checkCases({ repo: hiddenRepo(over), skill: 'demo' }).join('\n');
  assert.equal(problems({}), '');
  assert.match(problems({ [`${at}answers/bad-fix/src/key.js`]: 'right\n' }), /bad-fix passes the hidden test/);
  assert.match(problems({ [`${at}answers/bad-fix/src/key.js`]: 'crash\n' }), /bad-fix leaves the symptom/);
  assert.match(problems({ [`${at}answers/good-fix/src/key.js`]: 'guard\n' }), /good-fix fails the hidden test/);
  assert.match(problems({ [`${at}fixture/src/key.js`]: 'right\n' }), /the fixture passes the hidden test/);
  assert.match(problems({ [`${at}fixture/src/key.js`]: 'guard\n' }), /the fixture does not show the symptom/);
});

test('hidden: good and bad fixes are both required', async () => {
  const { checkCases } = await load();
  const root = hiddenRepo();
  for (const a of ['good-fix', 'bad-fix']) fs.rmSync(path.join(root, 'evals/skills/demo/one/answers', a), { recursive: true });
  const text = checkCases({ repo: root, skill: 'demo' }).join('\n');
  assert.match(text, /no good fix/);
  assert.match(text, /no bad fix/);
});

test('hidden: the test cannot write or start a process, because it loads code a model wrote', async () => {
  const { hiddenTest } = await load();
  const target = path.join(tmp, `escaped-${n++}`);
  for (const code of [`import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(target)}, 'x');`, `import { execSync } from 'node:child_process'; execSync('echo x');`]) {
    const dir = write(path.join(tmp, `ws-${n++}`), { 'src/key.js': code, 'check.mjs': "import { pathToFileURL } from 'node:url';\nawait import(pathToFileURL(process.argv[2] + '/src/key.js').href);\n" });
    assert.equal(hiddenTest(path.join(dir, 'check.mjs'), dir, 'cause'), false);
  }
  assert.ok(!fs.existsSync(target));
});

// A fake vendor run: every run leaves a workspace whose key.js says what the run did.
const fakeVendor = (left, total = 5) => (cmd, args) => {
  const single = args[args.indexOf('--ablation') + 1] === 'none';
  const arms = {};
  for (const a of single ? ['with'] : ['with', 'without']) {
    arms[a] = arm(total, total, { fired: a === 'with' && !single ? total : undefined });
    arms[a].forEach((r, i) => {
      const dir = write(path.join(tmp, `claude-eval-${n++}`), { 'out/trace.jsonl': '{}\n', 'home/cwd/src/key.js': left(a, i) });
      r.tracePath = path.join(dir, 'out', 'trace.jsonl');
    });
  }
  const doc = result(0, 0);
  doc.cases[0].arms = arms;
  write(args[args.indexOf('--output-dir') + 1], { 'aggregate-result.json': JSON.stringify(doc) });
  return { status: 0 };
};

test('hidden: the test decides the pass, the graders become a secondary count', async () => {
  const { runSkill, decide } = await load();
  const out = path.join(tmp, `out-${n++}`);
  const v = runSkill({ repo: hiddenRepo(), skill: 'demo', out, runs: 5, cap: 3, tmpRoot: tmp, spawn: fakeVendor((a, i) => (a === 'with' && i < 3 ? 'right' : i === 4 ? 'crash' : 'guard')) });
  assert.deepEqual([v.with, v.without, v.runsWith, v.runsWithout, v.fired], [3, 0, 5, 5, 5]);
  assert.deepEqual([v.gradersWith, v.gradersWithout, v.symptomGoneWith, v.symptomGoneWithout], [5, 5, 4, 4]);
  assert.ok(fs.existsSync(path.join(out, 'workspaces', 'one-with-1', 'src', 'key.js')), 'the files a run left are kept');
  const saved = JSON.parse(fs.readFileSync(path.join(out, 'scored-result.json'), 'utf8'));
  assert.equal(decide([saved]).with, 3, 'the saved result gives the same count');
});

test('hidden: a run without a workspace is not graded', async () => {
  const { runSkill } = await load();
  const vendor = fakeVendor(() => 'right');
  const spawn = (cmd, args) => { const r = vendor(cmd, args); fs.rmSync(path.join(tmp, `claude-eval-${n - 1}`, 'home'), { recursive: true }); return r; };
  const v = runSkill({ repo: hiddenRepo(), skill: 'demo', out: path.join(tmp, `out-${n++}`), runs: 5, cap: 3, tmpRoot: tmp, spawn });
  assert.deepEqual([v.runsWith, v.runsWithout, v.without], [5, 4, 4]);
});

test('calibration: one arm, no skill in the plugin, counted as the no-skill arm', async () => {
  const { runSkill } = await load();
  const vendor = fakeVendor(() => 'right', 2);
  let seen;
  const spawn = (cmd, args) => { seen = { args, skill: fs.existsSync(path.join(args[2], 'skills')) }; return vendor(cmd, args); };
  const v = runSkill({ repo: hiddenRepo(), skill: 'demo', out: path.join(tmp, `out-${n++}`), runs: 2, cap: 3, tmpRoot: tmp, spawn, mode: 'calibrate' });
  assert.equal(seen.args[seen.args.indexOf('--ablation') + 1], 'none');
  assert.equal(seen.skill, false);
  assert.deepEqual([v.with, v.runsWith, v.without, v.runsWithout], [0, 0, 2, 2]);
});

// ---------- named pass ----------
// The named runs on top of a result whose skill rarely loaded: 5 without the skill, `passed` of `total` when named.
const withNamed = (passed, { total = 15, fired = 9, loaded = total } = {}) => {
  const doc = result(0, 0);
  doc.cases[0].arms = { named: arm(total, passed, { fired: loaded }) };
  return [result(6, 5, { fired }), doc];
};
for (const [name, passed, verdict] of [['+6 merges', 11, 'merge'], ['+5 retires', 10, 'retire-named'], ['a loss retires', 2, 'retire-named']]) {
  test(`named: a gain of ${name}`, async () => {
    const { decide } = await load();
    const v = decide(withNamed(passed));
    assert.equal(v.verdict, verdict, JSON.stringify(v));
    assert.deepEqual([v.named, v.runsNamed, v.firedNamed, v.with, v.without, v.fired], [passed, 15, 15, 6, 5, 9]);
  });
}

test('named: the cost and seconds per run count the named runs too', async () => {
  const { decide } = await load();
  const v = decide(withNamed(11));
  assert.ok(Math.abs(v.usdPerRun - 0.1) < 1e-9, String(v.usdPerRun));
  assert.equal(v.secondsPerRun, 20);
});

test('named: fewer than 15 named runs leave the question open', async () => {
  const { decide } = await load();
  assert.equal(decide(withNamed(14, { total: 14 })).verdict, 'rerun-named');
});

test('named: the pass never replaces a verdict the first runs already gave', async () => {
  const { decide } = await load();
  assert.equal(decide(withNamed(15, { fired: 12 })).verdict, 'retire');
});

test('named: one arm with the skill, the prompt names it, the case file does not change', async () => {
  const { runSkill } = await load();
  const root = hiddenRepo();
  const vendor = fakeVendor((a, i) => (i < 2 ? 'right' : 'guard'), 3);
  let seen;
  const spawn = (cmd, args) => {
    seen = { args, skill: fs.existsSync(path.join(args[2], 'skills/demo/SKILL.md')), prompt: fs.readFileSync(path.join(args[2], 'evals/one/prompt.md'), 'utf8') };
    return vendor(cmd, args);
  };
  const out = path.join(tmp, `out-${n++}`);
  const v = runSkill({ repo: root, skill: 'demo', out, runs: 3, cap: 3, tmpRoot: tmp, spawn, mode: 'named' });
  assert.equal(seen.args[seen.args.indexOf('--ablation') + 1], 'none');
  assert.ok(seen.skill);
  assert.ok(seen.prompt.endsWith('Fix it.\n\nUse the demo skill.\n'), seen.prompt);
  assert.ok(!fs.readFileSync(path.join(root, 'evals/skills/demo/one/prompt.md'), 'utf8').includes('demo'));
  assert.deepEqual([v.named, v.runsNamed, v.runsWith, v.runsWithout], [2, 3, 0, 0]);
  assert.ok(fs.existsSync(path.join(out, 'traces', 'one-named-1.jsonl')));
});

// The cases of this repository: every skill folder under evals/skills passes its own check.
for (const skill of fs.existsSync(path.join(REPO, 'evals/skills')) ? fs.readdirSync(path.join(REPO, 'evals/skills')) : []) {
  test(`cases of ${skill}: every good answer passes and every bad answer fails`, async () => {
    const { checkCases } = await load();
    assert.deepEqual(checkCases({ repo: REPO, skill }), []);
  });
}
