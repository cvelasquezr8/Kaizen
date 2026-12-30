// Tests for the skill eval runner. No model call: the vendor command is a fake passed in by the test.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sensitiveKind } from '../../hooks/lib/path-policy.mjs';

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
const yes = part === 'symptom' ? !text.includes('crash') : text.includes('right');
fs.writeSync(1, yes ? 'hidden:yes\\n' : 'hidden:no\\n');
process.exit(yes ? 0 : 1);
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

// ---------- a hidden test that gives no answer ----------
// A check that loads the model's file the way the real ones do, then answers.
const LOADS = `import { writeSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const { value } = await import(pathToFileURL(process.argv[2] + '/src/key.js').href);
writeSync(1, value === 'right' ? 'hidden:yes\\n' : 'hidden:no\\n');
process.exit(value === 'right' ? 0 : 1);
`;
const loaded = (code, pkg) => {
  const dir = write(path.join(tmp, `ws-${n++}`), { 'check.mjs': LOADS, 'around/ws/src/key.js': code, ...(pkg ? { 'around/package.json': pkg } : {}) });
  return [path.join(dir, 'check.mjs'), path.join(dir, 'around', 'ws')];
};

test('hidden: a workspace inside a CommonJS project is judged the same', async () => {
  const { runHidden } = await load();
  assert.deepEqual(runHidden(...loaded("export const value = 'right';", '{"type":"commonjs"}'), 'cause'), { passed: true });
  assert.deepEqual(runHidden(...loaded("export const value = 'guard';", '{"type":"commonjs"}'), 'cause'), { passed: false });
});

test('hidden: a crash, an early exit or a timeout is no answer, and says why', async () => {
  const { runHidden } = await load();
  const run = (code, options) => runHidden(...loaded(code), 'cause', options);
  assert.match(run('export const value = ;').error, /^SyntaxError/);
  assert.match(run("throw new TypeError('boom');").error, /^TypeError: boom/);
  for (const code of ['process.exit(0);', 'process.exit(1);']) {
    const r = run(code);
    assert.equal(r.passed, false, code);
    assert.match(r.error, /before its answer/, code);
  }
  assert.match(run('for (;;);', { timeout: 500 }).error, /did not finish in 500 ms/);
});

test('hidden: the check sees nothing of the environment', async () => {
  const { runHidden } = await load();
  process.env.SKILL_EVAL_PROBE = 'x';
  try {
    assert.deepEqual(runHidden(...loaded("export const value = process.env.SKILL_EVAL_PROBE ? 'guard' : 'right';"), 'cause'), { passed: true });
  } finally {
    delete process.env.SKILL_EVAL_PROBE;
  }
});

test('hidden: a run whose test gave no answer is not graded, and the reason is kept and printed', async () => {
  const { main } = await load();
  const out = path.join(tmp, `out-${n++}`);
  const root = hiddenRepo({ 'evals/skills/demo/one/hidden/check.mjs': CHECK.replace('const yes', "if (text.includes('boom')) throw new Error('the check broke');\nconst yes") });
  const vendor = fakeVendor((a, i) => (a === 'with' && i === 0 ? 'boom' : 'guard'));
  const text = printed(() => main(['run', 'demo', '--out', out, '--cap', '3'], { repo: root, spawn: vendor, tmpRoot: tmp }));
  const saved = JSON.parse(fs.readFileSync(path.join(out, 'scored-result.json'), 'utf8')).cases[0].arms.with;
  assert.deepEqual(saved[0].hidden, { graded: false, error: 'Error: the check broke' });
  assert.deepEqual(saved[1].hidden, { graded: true, passed: false, symptomGone: true });
  assert.match(text, /with 0\/4, without 0\/5/);
  assert.match(text, /not graded: one with 1: Error: the check broke/);
});

test('check: a hidden test that gives no answer is a problem, never a "no"', async () => {
  const { checkCases } = await load();
  const root = hiddenRepo({ 'evals/skills/demo/one/answers/bad-fix/src/key.js': 'boom\n', 'evals/skills/demo/one/hidden/check.mjs': CHECK.replace('const yes', "if (text.includes('boom')) process.exit(1);\nconst yes") });
  assert.match(checkCases({ repo: root, skill: 'demo' }).join('\n'), /bad-fix: the hidden test gave no answer: .*before its answer/);
});

// ---------- a workspace file that does not load ----------
// The protocol of the real checks: a file that does not load answers "no", with a mark and node's error on stderr.
const LOAD_CHECK = `import { writeSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const [ws, part] = process.argv.slice(2);
const load = (file) => import(pathToFileURL(ws + '/' + file).href).catch((error) => {
  writeSync(2, '\\nhidden:load-failed\\n' + (error?.stack ?? error) + '\\n');
  writeSync(1, '\\nhidden:no\\n');
  process.exit(1);
});
const { value } = await load('src/key.js');
// Loaded for the cause alone, so the symptom can be answered before the load fails.
if (part === 'cause' && value === 'late') await load('src/gone.js');
const yes = part === 'symptom' ? value !== 'crash' : value === 'right';
writeSync(1, yes ? 'hidden:yes\\n' : 'hidden:no\\n');
process.exit(yes ? 0 : 1);
`;
const js = (value) => `export const value = '${value}';\n`;
const BROKEN = 'export const value = ;\n';
const loadRepo = (over = {}) => hiddenRepo({
  'evals/skills/demo/one/fixture/src/key.js': js('crash'),
  'evals/skills/demo/one/hidden/check.mjs': LOAD_CHECK,
  'evals/skills/demo/one/answers/good-fix/src/key.js': js('right'),
  'evals/skills/demo/one/answers/bad-fix/src/key.js': js('guard'),
  ...over,
});

test('hidden: a run whose file does not load is a failed graded run, and its reason is kept and printed', async () => {
  const { main } = await load();
  const out = path.join(tmp, `out-${n++}`);
  const vendor = fakeVendor((a, i) => js(a === 'with' && i === 1 ? 'late' : 'right') + (a === 'with' && i === 0 ? BROKEN : ''));
  const text = printed(() => main(['run', 'demo', '--out', out, '--cap', '3'], { repo: loadRepo(), spawn: vendor, tmpRoot: tmp }));
  const file = path.join(out, 'scored-result.json');
  const runs = JSON.parse(fs.readFileSync(file, 'utf8')).cases[0].arms.with;
  for (const [i, reason] of [[0, /^SyntaxError/], [1, /Cannot find module/]]) {
    const { loadError, ...hidden } = runs[i].hidden;
    assert.deepEqual(hidden, { graded: true, passed: false, symptomGone: false });
    assert.match(loadError, reason);
  }
  for (const output of [text, printed(() => main(['verdict', file], { repo: loadRepo() }))]) {
    assert.match(output, /with 3\/5, without 5\/5/);
    assert.match(output, /symptom gone with 3, without 5/);
    assert.match(output, /failed, did not load: one with 1: SyntaxError/);
    assert.match(output, /failed, did not load: one with 2: .*Cannot find module/);
    assert.equal(output.match(/did not load/g).length, 2);
    assert.ok(!output.includes('not graded'), output);
  }
});

test('hidden: what a loaded file writes to stderr is not a load failure', async () => {
  const { runHidden } = await load();
  const dir = write(path.join(tmp, `ws-${n++}`), { 'check.mjs': LOAD_CHECK, 'ws/src/key.js': `console.error(new Error('no stock'));\n${js('guard')}` });
  assert.deepEqual(runHidden(path.join(dir, 'check.mjs'), path.join(dir, 'ws'), 'cause'), { passed: false });
});

test('check: a file that does not load is a problem, in the fixture and in every answer', async () => {
  const { checkCases } = await load();
  const at = 'evals/skills/demo/one/';
  const problems = (over) => checkCases({ repo: loadRepo(over), skill: 'demo' }).join('\n');
  assert.equal(problems({}), '');
  assert.match(problems({ [`${at}fixture/src/key.js`]: BROKEN }), /the fixture: a file does not load: SyntaxError/);
  for (const a of ['good-fix', 'bad-fix']) {
    assert.match(problems({ [`${at}answers/${a}/src/key.js`]: BROKEN }), new RegExp(`${a}: a file does not load: SyntaxError`));
  }
  // The symptom is gone and the cause says "no", as for a bad fix, but only because a file is missing.
  assert.match(problems({ [`${at}answers/bad-fix/src/key.js`]: js('late') }), /bad-fix: a file does not load: .*Cannot find module/);
});

// The checks of this repository, each with one file it loads to judge the cause.
for (const [name, file] of [['lost-date', 'src/store.js'], ['negative-stock', 'src/shop.js'], ['wrong-price', 'src/mail/trade-letter.js']]) {
  test(`hidden: ${name} answers "no" with node's error when a workspace file does not load`, async () => {
    const { runHidden } = await load();
    const dir = path.join(REPO, 'evals/skills/systematic-debugging', name);
    const check = path.join(dir, 'hidden', 'check.mjs');
    const run = (code, options) => {
      const ws = path.join(tmp, `ws-${n++}`);
      fs.cpSync(path.join(dir, 'fixture'), ws, { recursive: true });
      return runHidden(check, write(ws, { [file]: code }), 'cause', options);
    };
    for (const [code, reason] of [
      ['export const = ;', /^SyntaxError/],
      ["import './gone.js';", /Cannot find module/],
      ["import { gone } from 'node:fs';", /^SyntaxError.*gone/],
      ["throw new TypeError('boom');", /^TypeError: boom/],
      ["throw 'plain';", /^plain$/],
    ]) {
      const r = run(code);
      assert.equal(r.passed, false, code);
      assert.match(r.loadError ?? '', reason, code);
      assert.equal(r.error, undefined, code);
    }
    // Still no answer: the process ended or hung while loading, or the test could not start.
    for (const code of ['process.exit(1);', 'await new Promise(() => {});']) assert.match(run(code).error, /before its answer/, code);
    assert.match(run('for (;;);', { timeout: 2000 }).error, /did not finish in 2000 ms/);
    assert.ok(runHidden(check, path.join(tmp, 'nowhere'), 'cause').error);
  });
}

// ---------- cleanup and kept back folders ----------
test('run: a vendor-named folder that is not directly in the temp folder is never removed', async () => {
  const { runSkill } = await load();
  const out = path.join(tmp, `out-${n++}`);
  const nested = write(path.join(tmp, `history-${n++}`, 'claude-eval-history'), { 'out/trace.jsonl': '{}\n' });
  const spawn = (cmd, args) => {
    const r = result(12, 5);
    r.cases[0].arms.with[0].tracePath = path.join(nested, 'out', 'trace.jsonl');
    write(args[args.indexOf('--output-dir') + 1], { 'aggregate-result.json': JSON.stringify(r) });
    return { status: 0 };
  };
  runSkill({ repo: repo(), skill: 'demo', out, runs: 5, cap: 3, spawn, tmpRoot: tmp });
  assert.ok(fs.existsSync(nested));
});

test('build: the folders kept back are recognised in any case', async () => {
  const { buildPlugin } = await load();
  const root = repo({ 'evals/skills/demo/two/prompt.md': 'Fix it.\n', 'evals/skills/demo/two/Answers/good.json': GOOD, 'evals/skills/demo/two/HIDDEN/check.mjs': CHECK });
  const dir = buildPlugin({ repo: root, skill: 'demo', parent: tmp });
  assert.deepEqual(fs.readdirSync(path.join(dir, 'evals/two')).sort(), ['case.yaml', 'prompt.md', 'scaffold.sh']);
});

// ---------- verdict files ----------
function printed(run) {
  const lines = [];
  const log = console.log;
  console.log = (line) => lines.push(line);
  try { run(); } finally { console.log = log; }
  return lines.join('\n');
}
const saved = (doc) => path.join(write(path.join(tmp, `saved-${n++}`), { 'scored-result.json': JSON.stringify(doc) }), 'scored-result.json');
// A result of several cases: `runs` gives each case its number of runs an arm; the first `pass` of each pass with the skill.
const casesResult = (runs, { pass = 5, errors = {} } = {}) => ({
  costUsd: 1,
  cases: Object.entries(runs).map(([name, total]) => ({
    name, graders: [{ name: 'cause', type: 'regex' }, { name: 'fired', type: 'tool_used', config: { tool: 'Skill' } }],
    arms: { with: arm(total, pass, { errors: errors[name], fired: total }), without: arm(total, 0) },
  })),
});

test('verdict: the same file twice is refused', async () => {
  const { main } = await load();
  const file = saved(result(5, 1, { total: 5, fired: 5 }));
  const copy = saved(result(5, 1, { total: 5, fired: 5 }));
  assert.throws(() => main(['verdict', file, file]), /twice/);
  assert.throws(() => main(['verdict', file, copy]), /twice/);
});

test('verdict: a case with a hidden test and no hidden score is refused', async () => {
  const { main } = await load();
  const root = hiddenRepo();
  const doc = result(12, 5);
  assert.throws(() => main(['verdict', saved(doc)], { repo: root }), /one has a hidden test and no hidden score/);
  for (const runs of Object.values(doc.cases[0].arms)) for (const r of runs) r.hidden = { graded: true, passed: r.passed, symptomGone: true };
  assert.match(printed(() => main(['verdict', saved(doc)], { repo: root })), /verdict: keep/);
});

test('verdict: cases with different numbers of runs are warned about', async () => {
  const { main } = await load();
  const even = printed(() => main(['verdict', saved(casesResult({ a: 5, b: 5, c: 5 }))]));
  assert.ok(!even.includes('warning'), even);
  const uneven = printed(() => main(['verdict', saved(casesResult({ a: 7, b: 4, c: 4 }))]));
  assert.match(uneven, /warning: the cases do not have the same number of runs \(with: a 7, b 4, c 4\)/);
});

test('verdict: an arm over 15 counts the first 5 graded runs of each case and says how many were left out', async () => {
  const { decide, main } = await load();
  // Case a lost one run and was topped up with two: its sixth graded run is left out, in both arms.
  const files = [casesResult({ a: 5, b: 5, c: 5 }, { pass: 4, errors: { a: 1 } }), casesResult({ a: 2 }, { pass: 2 })];
  files[1].costUsd = 2;
  const v = decide(files);
  assert.deepEqual([v.runsWith, v.runsWithout, v.with, v.without, v.leftOut, v.verdict], [15, 15, 13, 0, 3, 'keep']);
  assert.ok(Math.abs(v.usdPerRun - 0.1) < 1e-9, String(v.usdPerRun));
  assert.match(printed(() => main(['verdict', ...files.map(saved)])), /left out 3 graded runs/);
});

test('verdict: an arm over 15 with a case under 5 stays incomplete', async () => {
  const { decide } = await load();
  const v = decide([casesResult({ a: 4, b: 6, c: 6 })]);
  assert.deepEqual([v.runsWith, v.verdict], [14, 'incomplete']);
});

const at = (hour, minute = 0) => new Date(Date.UTC(2026, 0, 1, hour, minute)).toISOString();
// 5 passes of 15 with the skill and none without: one more counted pass turns `unresolved` into `keep`.
const fullBatch = () => {
  const doc = casesResult({ a: 5, b: 5, c: 5 }, { pass: 2 });
  Object.assign(doc.cases[2].arms.with[0], { passed: false, graders: [{ name: 'cause', passed: false, scored: true }] });
  return doc;
};
const counts = (v) => ({ verdict: v.verdict, with: v.with, without: v.without, leftOut: v.leftOut, cases: v.cases });

test('verdict: the cut counts the runs that started first, whatever the order of the files', async () => {
  const { decide } = await load();
  for (const [extraHour, passes, verdict] of [[11, 5, 'unresolved'], [9, 6, 'keep']]) {
    const batch = { ...fullBatch(), startedAt: at(10) };
    const extra = { ...casesResult({ a: 1 }, { pass: 1 }), startedAt: at(extraHour) };
    const v = decide([batch, extra]);
    assert.deepEqual([v.verdict, v.with, v.runsWith, v.without, v.runsWithout, v.leftOut], [verdict, passes, 15, 0, 15, 2]);
    assert.deepEqual(counts(decide([extra, batch])), counts(v));
  }
});

test('verdict: the start time of a run decides the cut, not its place in the file', async () => {
  const { decide } = await load();
  const doc = { ...fullBatch(), startedAt: at(10) };
  const extra = casesResult({ a: 1 }, { pass: 1 }).cases[0];
  for (const [arm, runs] of Object.entries(doc.cases[0].arms)) {
    runs.push(...extra.arms[arm]);
    // The added run is last in the file and started first.
    runs.forEach((r, i) => { r.startedAt = at(10, i === runs.length - 1 ? 1 : 5); });
  }
  const v = decide([doc]);
  assert.deepEqual([v.verdict, v.cases.a.with, v.with, v.leftOut], ['keep', 3, 6, 2]);
});

test('verdict: an arm that is cut with a start time missing keeps the given order and warns once', async () => {
  const { decide, main } = await load();
  const warning = 'warning: start times are missing, so the files were counted in the order given';
  const warnings = (...docs) => printed(() => main(['verdict', ...docs.map(saved)])).split('\n').filter((line) => line.includes('start times'));
  const extra = () => casesResult({ a: 1 }, { pass: 1 });

  assert.deepEqual(warnings(casesResult({ a: 5, b: 5, c: 5 })), [], 'no cut, so the order cannot matter');
  assert.deepEqual(warnings(fullBatch(), extra()), [warning], 'both arms are cut: one line');
  assert.deepEqual(warnings({ ...fullBatch(), startedAt: at(10) }, { ...extra(), startedAt: at(11) }), []);

  // A time that is not a date falls back to the one of its result.
  const timed = { ...fullBatch(), startedAt: at(10) };
  timed.cases[1].arms.with[0].startedAt = 'soon';
  assert.deepEqual(warnings(timed, { ...extra(), startedAt: at(11) }), []);

  // One run of the arm with the skill has no readable time, in another case than the extra run: that arm keeps the given order.
  const batch = { ...fullBatch(), startedAt: at(10) };
  batch.cases[1].arms.with[0].startedAt = 'soon';
  delete batch.startedAt;
  for (const c of batch.cases) for (const runs of Object.values(c.arms)) for (const r of runs) r.startedAt ??= at(10);
  const later = { ...extra(), startedAt: at(11) };
  assert.equal(decide([later, batch]).verdict, 'keep');
  assert.equal(decide([batch, later]).verdict, 'unresolved');
  assert.deepEqual(warnings(later, batch), [warning]);
});

test('verdict: a lost run and a batch the vendor stopped print their reason', async () => {
  const { main } = await load();
  const doc = result(12, 5, { errors: 1, partial: true });
  doc.cases[0].arms.without[0] = { ...doc.cases[0].arms.without[0], turns: 0 };
  const text = printed(() => main(['verdict', saved(doc)]));
  assert.match(text, /not graded: one with 15: API error 429/);
  assert.match(text, /not graded: one without 1: the run never reached the model/);
  assert.match(text, /a batch stopped early: cost_ceiling/);
});

test('verdict: a run of zero turns is not counted, even with graders', async () => {
  const { decide } = await load();
  const r = result(12, 5);
  r.cases[0].arms.with[14].turns = 0;
  assert.equal(decide([r]).verdict, 'incomplete');
});

// ---------- command line ----------
test('command line: run honours --cap and --runs, keeps the run folders and compares both arms', async () => {
  const { main } = await load();
  let seen;
  const vendor = fakeVendor(() => 'right');
  const spawn = (cmd, args) => { seen = args; return vendor(cmd, args); };
  const value = (flag) => seen[seen.indexOf(flag) + 1];
  printed(() => main(['run', 'demo', '--out', path.join(tmp, `out-${n++}`), '--cap', '2.5'], { repo: hiddenRepo(), spawn, tmpRoot: tmp }));
  assert.deepEqual([value('--max-cost-usd'), value('--runs'), value('--ablation')], ['2.5', '5', 'with-without']);
  for (const flag of ['--keep-temp', '--trust-plugin', '--scaffold', '--no-publish']) assert.ok(seen.includes(flag), flag);
  assert.throws(() => main(['run', 'demo', '--out', path.join(tmp, `out-${n++}`), '--cap', '99'], { repo: hiddenRepo(), spawn: () => assert.fail('no spend'), tmpRoot: tmp }), /cap/);
});

test('command line: exit 0 done, 1 a failed case check, 3 a usage error or a refusal', () => {
  const cli = fileURLToPath(new URL('./skill-eval.mjs', import.meta.url));
  const exit = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' }).status;
  const file = saved(casesResult({ a: 5 }));
  assert.equal(exit('verdict', file), 0);
  assert.equal(exit('check', 'no-such-skill'), 1);
  assert.equal(exit('check'), 3);
  assert.equal(exit('verdict', file, file), 3);
});

// ---------- the decision about an evaluation ----------
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const DEMO = sha256('---\nname: demo\n---\n');
// The user home of the case, where the state file lives: the real one is never read or written.
function scratchHome(t) {
  const home = fs.mkdtempSync(path.join(tmp, 'home-'));
  const before = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  t.after(() => {
    for (const [key, value] of Object.entries(before)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  });
  Object.assign(process.env, { HOME: home, USERPROFILE: home });
  assert.equal(os.homedir(), home, 'the real home is never written');
  return home;
}
const stateOf = (home) => path.join(home, '.claude', 'kaizen', 'state', 'skill-eval.jsonl');
const entries = (home) => fs.readFileSync(stateOf(home), 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
const put = (home, text) => {
  fs.mkdirSync(path.dirname(stateOf(home)), { recursive: true });
  fs.writeFileSync(stateOf(home), text);
};
// A result of a run of this tool, as scored-result.json holds it.
const ran = (over = {}) => saved({ ...result(12, 5), kaizen: { skill: 'demo', sha256: DEMO }, ...over });
// A checkout that holds the tool itself, so that the command line runs on scratch skills.
function toolRepo(over) {
  const root = repo(over);
  for (const folder of ['hooks', 'tools']) fs.cpSync(path.join(REPO, folder), path.join(root, folder), { recursive: true, filter: (from) => !from.endsWith('.test.mjs') && !sensitiveKind(from) });
  return root;
}
const cliOf = (root) => path.join(root, 'tools', 'skill-eval', 'skill-eval.mjs');

test('decide: a no and a run each add one line with their fields after what was there, and the folder is made', async (t) => {
  const { main } = await load();
  const home = scratchHome(t);
  const root = toolRepo();
  assert.ok(!fs.existsSync(path.join(home, '.claude')));
  const quote = 'not now, "later" $5';
  printed(() => assert.equal(main(['decide', 'demo', '--answer', 'no', '--quote', quote], { repo: root }), 0));
  const first = fs.readFileSync(stateOf(home), 'utf8');
  printed(() => main(['decide', 'demo', '--answer', 'run', '--result', ran()], { repo: root }));
  assert.ok(fs.readFileSync(stateOf(home), 'utf8').startsWith(first), 'what was there stays');
  const [no, run, ...others] = entries(home);
  assert.deepEqual(others, []);
  assert.deepEqual(Object.keys(no), ['schema', 'at', 'skill', 'sha256', 'answer', 'quote']);
  assert.equal(new Date(no.at).toISOString(), no.at);
  assert.deepEqual({ ...no, at: 0 }, { schema: 1, at: 0, skill: 'demo', sha256: DEMO, answer: 'no', quote });
  assert.deepEqual(Object.keys(run), ['schema', 'at', 'skill', 'sha256', 'answer', 'verdict', 'costUsd', 'usdPerRun', 'runs']);
  assert.equal(new Date(run.at).toISOString(), run.at);
  assert.ok(Math.abs(run.usdPerRun - 0.1) < 1e-9, `${run.usdPerRun}`);
  assert.deepEqual({ ...run, at: 0, usdPerRun: 0 }, { schema: 1, at: 0, skill: 'demo', sha256: DEMO, answer: 'run', verdict: 'keep', costUsd: 3, usdPerRun: 0, runs: 30 });

  // The verdict and the runs are those of the result, the named ones too.
  const named = result(12, 5);
  for (const c of named.cases) c.arms = { named: c.arms.with };
  // Runs left out of the count, as an arm over 15 is cut, were paid for and are runs too.
  for (const [given, verdict, runs] of [[result(5, 5), 'retire', 30], [named, 'incomplete', 15], [result(12, 5, { total: 20 }), 'incomplete', 40]]) {
    printed(() => main(['decide', 'demo', '--answer', 'run', '--result', ran(given)], { repo: root }));
    assert.deepEqual([entries(home).at(-1).verdict, entries(home).at(-1).runs], [verdict, runs]);
  }

  // A file with no newline at its end keeps its last line whole.
  put(home, '{"schema":1,"skill":"old"}');
  printed(() => main(['decide', 'demo', '--answer', 'no', '--quote', 'x'], { repo: root }));
  assert.deepEqual(entries(home).map((e) => e.skill), ['old', 'demo']);

  // Lines added by several processes at once stay whole.
  const quotes = Array.from({ length: 6 }, (_, i) => `${i}`.repeat(2000));
  const codes = await Promise.all(quotes.map((q) => new Promise((resolve) => {
    execFile(process.execPath, [cliOf(root), 'decide', 'demo', '--answer', 'no', '--quote', q], { env: process.env }, (err) => resolve(err ? err.code : 0));
  })));
  assert.deepEqual(codes, quotes.map(() => 0));
  assert.deepEqual(entries(home).slice(2).map((e) => e.quote).sort(), quotes);
});

test('decide: each refusal leaves the state file as it was, and the command line exits 3', async (t) => {
  const { main } = await load();
  const home = scratchHome(t);
  const root = toolRepo({ 'skills/bare/SKILL.md': 'x', 'evals/skills/bare/one/notes.md': 'no prompt' });
  const good = ran();
  const refusals = [
    [['nope', '--answer', 'no', '--quote', 'x'], /no skill nope/],
    [['bare', '--answer', 'no', '--quote', 'x'], /no cases for bare/],
    [['demo', '--answer', 'maybe', '--quote', 'x'], /--answer is no or run/],
    [['demo', '--quote', 'x'], /--answer is no or run/],
    [['demo', '--answer', 'no'], /needs --quote/],
    [['demo', '--answer', 'no', '--quote', ''], /needs --quote/],
    [['demo', '--answer', 'no', '--quote', '  '], /needs --quote/],
    [['demo', '--answer', 'no', '--result', good], /needs --quote/],
    [['demo', '--answer', 'run'], /needs --result/],
    [['demo', '--answer', 'run', '--quote', 'x'], /needs --result/],
    [['demo', '--answer', 'no', '--quote', 'x', '--result', good], /never both/],
    [['demo', '--answer', 'run', '--result', good, '--quote', 'x'], /never both/],
    [['demo', '--answer', 'run', '--result', good, good], /usage/],
    [['demo', 'bare', '--answer', 'no', '--quote', 'x'], /usage/],
    [['demo', '--answer', 'run', '--result', path.join(tmp, 'absent.json')], /ENOENT/],
    [['demo', '--answer', 'run', '--result', ran({ cases: [] })], /no graded run/],
    [['demo/', '--answer', 'no', '--quote', 'x'], /no skill demo\//],
    [['Demo', '--answer', 'no', '--quote', 'x'], /no skill Demo/],
  ];
  for (const [args, why] of refusals) assert.throws(() => main(['decide', ...args], { repo: root }), why, args.join(' '));
  assert.ok(!fs.existsSync(path.join(home, '.claude')), 'nothing is written, not even the folder');
  const before = '{"schema":1,"skill":"old"}\n';
  put(home, before);
  for (const [args, why] of refusals) assert.throws(() => main(['decide', ...args], { repo: root }), why, args.join(' '));
  assert.equal(fs.readFileSync(stateOf(home), 'utf8'), before);
  // A list of the skills that cannot be read: nothing is recorded.
  const { readdirSync } = fs;
  t.after(() => { fs.readdirSync = readdirSync; });
  fs.readdirSync = (folder, ...rest) => {
    if (folder === path.join(root, 'skills')) throw Object.assign(new Error('EACCES: the list is held'), { code: 'EACCES' });
    return readdirSync(folder, ...rest);
  };
  assert.throws(() => main(['decide', 'demo', '--answer', 'no', '--quote', 'x'], { repo: root }), /EACCES: the list is held/);
  fs.readdirSync = readdirSync;
  assert.equal(fs.readFileSync(stateOf(home), 'utf8'), before);
  // A skill text that cannot be read: nothing is recorded, and no run is paid for.
  const unread = repo();
  fs.rmSync(path.join(unread, 'skills', 'demo', 'SKILL.md'));
  fs.mkdirSync(path.join(unread, 'skills', 'demo', 'SKILL.md'));
  assert.throws(() => main(['decide', 'demo', '--answer', 'no', '--quote', 'x'], { repo: unread }), /EISDIR/);
  for (const command of ['run', 'calibrate']) {
    const spawn = () => assert.fail('the vendor command must not run');
    assert.throws(() => main([command, 'demo', '--out', path.join(tmp, `out-${n++}`), '--cap', '1'], { repo: unread, spawn, tmpRoot: tmp }), /EISDIR/, command);
  }
  assert.equal(fs.readFileSync(stateOf(home), 'utf8'), before);
  const cli = spawnSync(process.execPath, [cliOf(root), 'decide', 'demo', '--answer', 'no'], { encoding: 'utf8', env: process.env });
  assert.equal(cli.status, 3, cli.stderr);
  assert.match(cli.stderr, /^skill-eval: .*needs --quote/);
  assert.equal(fs.readFileSync(stateOf(home), 'utf8'), before);
});

test('decide: a run writes the name and the hash of the text it ran, and a result of another skill or text, or with neither, is refused', async (t) => {
  const { main } = await load();
  const home = scratchHome(t);
  const crlf = '---\r\nname: demo\r\n---\r\n';
  const root = repo({ 'skills/demo/SKILL.md': crlf });
  const source = path.join(root, 'skills', 'demo', 'SKILL.md');
  const vendor = (before) => (cmd, args) => {
    before?.();
    write(args[args.indexOf('--output-dir') + 1], { 'aggregate-result.json': JSON.stringify(result(12, 5)) });
    return { status: 0 };
  };
  const scored = (command, spawn = vendor()) => {
    const out = path.join(tmp, `out-${n++}`);
    printed(() => main([command, 'demo', '--out', out, '--cap', '1'], { repo: root, spawn, tmpRoot: tmp }));
    return path.join(out, 'scored-result.json');
  };
  const file = scored('run');
  const { kaizen, ...rest } = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(kaizen, { skill: 'demo', sha256: DEMO }, 'CRLF is read as LF');
  assert.deepEqual(rest, JSON.parse(JSON.stringify(result(12, 5))), 'everything else stays');
  // The hash is that of what ran, also when the text changes during the run.
  for (const command of ['calibrate', 'named']) {
    fs.writeFileSync(source, crlf);
    const other = scored(command, vendor(() => fs.writeFileSync(source, 'changed during the run')));
    assert.deepEqual(JSON.parse(fs.readFileSync(other, 'utf8')).kaizen, { skill: 'demo', sha256: DEMO }, command);
  }
  // Also when it changes between the copy of the skill and the start of the run.
  const { cpSync } = fs;
  t.after(() => { fs.cpSync = cpSync; });
  for (const command of ['run', 'named']) {
    fs.writeFileSync(source, crlf);
    fs.cpSync = (...args) => { cpSync(...args); if (args[0] === path.dirname(source)) fs.writeFileSync(source, 'changed after the copy'); };
    const early = scored(command);
    fs.cpSync = cpSync;
    assert.equal(fs.readFileSync(source, 'utf8'), 'changed after the copy');
    assert.deepEqual(JSON.parse(fs.readFileSync(early, 'utf8')).kaizen, { skill: 'demo', sha256: DEMO }, command);
  }
  fs.writeFileSync(source, crlf);
  printed(() => main(['decide', 'demo', '--answer', 'run', '--result', file], { repo: root }));
  assert.equal(entries(home).at(-1).sha256, DEMO);

  const before = fs.readFileSync(stateOf(home), 'utf8');
  const refused = (given, why) => assert.throws(() => main(['decide', 'demo', '--answer', 'run', '--result', given], { repo: root }), why);
  refused(saved(result(12, 5)), /names no skill/);
  refused(saved({ ...result(12, 5), kaizen: 'demo' }), /names no skill|another skill/);
  refused(ran({ kaizen: { skill: 'other', sha256: DEMO } }), /another skill/);
  fs.writeFileSync(source, '---\nname: demo\n---\nmore\n');
  refused(file, /another text/);
  assert.equal(fs.readFileSync(stateOf(home), 'utf8'), before);
});

test('decide: the cost comes from the given results or the last run line, and is unknown with neither or with no paid run', async (t) => {
  const { main, costText } = await load();
  const home = scratchHome(t);
  const root = toolRepo();
  const cost = (...args) => printed(() => assert.equal(main(['cost', 'demo', ...args], { repo: root }), 0)).trimEnd();
  assert.equal(cost(), 'cost demo: unknown');
  const lineOf = (over) => JSON.stringify({ schema: 1, at: '2026-01-10T12:00:00.000Z', skill: 'demo', sha256: DEMO, answer: 'run', usdPerRun: 0.1, ...over });
  put(home, `${lineOf({ answer: 'no', quote: 'x', usdPerRun: undefined })}\n`);
  assert.equal(cost(), 'cost demo: unknown');
  put(home, [lineOf({}), lineOf({ at: '2026-01-15T23:59:00.000Z', usdPerRun: 3.55 / 30 }), lineOf({ answer: 'no' }), lineOf({ skill: 'other', usdPerRun: 9 }), ''].join('\n'));
  const last = 'cost demo: about 3.55 USD (30 runs, 0.118 USD a run, from 2026-01-15)';
  assert.equal(cost(), last);
  assert.equal(costText('demo'), last);
  for (const usdPerRun of [0, undefined, '0.1']) {
    put(home, `${lineOf({})}\n${lineOf({ usdPerRun })}\n`);
    assert.equal(cost(), 'cost demo: unknown', `${usdPerRun}`);
  }

  // Given results: the cost of their runs, and the latest start as their date. The state file is not asked.
  put(home, `${lineOf({})}\n`);
  const at = (startedAt, costUsd) => {
    const doc = result(12, 5, { total: 5 });
    for (const arm of Object.values(doc.cases[0].arms)) for (const run of arm) run.costUsd = costUsd;
    return saved({ ...doc, startedAt });
  };
  const cheap = at('2026-01-12T10:00:00.000Z', 0.1);
  const dear = at('2026-01-13T10:00:00.000Z', 0.3);
  const both = 'cost demo: about 6.00 USD (30 runs, 0.200 USD a run, from 2026-01-13)';
  assert.equal(cost('--result', dear, cheap), both);
  assert.equal(cost('--result', cheap, '--result', dear), both);
  assert.equal(cost('--result', at(undefined, 0.1)), 'cost demo: about 3.00 USD (30 runs, 0.100 USD a run, from an unknown date)');
  assert.equal(cost('--result', at('2026-01-12T10:00:00.000Z', 0)), 'cost demo: unknown');
  assert.throws(() => main(['cost', 'demo', '--result', cheap, cheap], { repo: root }), /given twice/);
  assert.throws(() => main(['cost', 'demo', '--result', path.join(tmp, 'absent.json')], { repo: root }), /ENOENT/);
  assert.throws(() => main(['cost', 'demo', cheap], { repo: root }), /usage/);
  assert.throws(() => main(['cost'], { repo: root }), /usage/);
  // An option of another command is refused and not left out.
  for (const args of [['verdict', cheap, '--result', dear], ['check', 'demo', '--answer', 'no'], ['cost', 'demo', '--quote', 'x'], ['cost', 'demo', '--answer', 'no'],
    ['run', 'demo', '--out', 'x', '--quote', 'x'], ['constructor', '--result', cheap]]) assert.throws(() => main(args, { repo: root }), /usage/, args.join(' '));
  // A name a shell would act on is written as data.
  assert.equal(printed(() => main(['cost', 'a$b'], { repo: root })).trimEnd(), "cost 'a\\x24b': unknown");
});

test('decide: a state file with a broken line, and one that cannot be read or written, fail and say so', async (t) => {
  const { main, decision } = await load();
  const home = scratchHome(t);
  const root = toolRepo();
  const answer = () => main(['decide', 'demo', '--answer', 'no', '--quote', 'x'], { repo: root });
  const cost = () => main(['cost', 'demo'], { repo: root });
  assert.equal(decision('demo', DEMO), undefined, 'a file that is not there holds nothing');
  const good = JSON.stringify({ schema: 1, skill: 'demo', sha256: DEMO, answer: 'no', quote: 'x' });
  put(home, `${good}\r\n\n`);
  assert.equal(decision('demo', DEMO).quote, 'x');
  assert.equal(decision('demo', sha256('other')), undefined);
  assert.equal(decision('other', DEMO), undefined);
  for (const broken of ['x{', '[1]', 'null', '"text"']) {
    const text = `${good}\n\n${broken}\n${good}\n`;
    put(home, text);
    for (const use of [answer, cost, () => decision('demo', DEMO)]) assert.throws(use, /skill-eval\.jsonl line 3 cannot be read$/, broken);
    assert.equal(fs.readFileSync(stateOf(home), 'utf8'), text);
  }
  put(home, `${good}\n`);
  fs.chmodSync(stateOf(home), 0o444);
  t.after(() => fs.existsSync(stateOf(home)) && fs.chmodSync(stateOf(home), 0o666));
  assert.throws(answer, /cannot write .*skill-eval\.jsonl: /);
  const cli = spawnSync(process.execPath, [cliOf(root), 'decide', 'demo', '--answer', 'no', '--quote', 'x'], { encoding: 'utf8', env: process.env });
  assert.equal(cli.status, 3, cli.stderr);
  assert.match(cli.stderr, /^skill-eval: cannot write /);
  fs.chmodSync(stateOf(home), 0o666);
  fs.rmSync(stateOf(home));
  fs.mkdirSync(stateOf(home));
  for (const use of [answer, cost, () => decision('demo', DEMO)]) assert.throws(use, /cannot read .*skill-eval\.jsonl: EISDIR$/);
  fs.rmSync(path.dirname(stateOf(home)), { recursive: true });
  fs.writeFileSync(path.dirname(stateOf(home)), 'a file');
  assert.throws(answer, /cannot (read|write) /);
  assert.equal(fs.readFileSync(path.dirname(stateOf(home)), 'utf8'), 'a file');
});
