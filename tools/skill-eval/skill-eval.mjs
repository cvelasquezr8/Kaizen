#!/usr/bin/env node
// Skill eval: does a skill add anything over the core text alone? It runs each case with and without the skill through
// `claude plugin eval` and turns the passes into one verdict.
//
// Usage:
//   node skill-eval.mjs check <skill>
//   node skill-eval.mjs run <skill> --out <new folder> --cap <usd> [--runs 5] [--model <id>] [--jobs 4] [--case <name>]
//   node skill-eval.mjs calibrate <skill> --out <new folder> --cap <usd> [--runs 2] [--model <id>] [--jobs 4] [--case <name>]
//   node skill-eval.mjs named <skill> --out <new folder> --cap <usd> [--runs 5] [--model <id>] [--jobs 4] [--case <name>]
//   node skill-eval.mjs verdict <scored-result.json>...
//   node skill-eval.mjs decide <skill> --answer no --quote "<owner words>" | --answer run --result <scored-result.json>
//   node skill-eval.mjs cost <skill> [--result <scored-result.json>...]
// decide records the answer for the text the skill has now in <user home>/.claude/kaizen/state/skill-eval.jsonl, one line each;
// the close hook asks for one after a commit that changed that text. A line with no words of the owner and no verdict is no
// decision. cost estimates one comparison from results already paid for.
// Exit: 0 done (whatever the verdict), 1 a case fails its check, 3 refused or failed.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { shellWord } from '../compliance/compliance.mjs';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const RUNS_PER_ARM = 15; // the decision rule is written for this many
const RUNS_PER_CASE = 5; // 3 cases; what counts of each when an arm was topped up past the 15
const MAX_CAP_USD = 15;
const HIDDEN_TIMEOUT_MS = 20000;
// Never part of a run: the model must not be able to find them.
const KEPT_BACK = ['answers', 'hidden'];
const MODEL = 'claude-sonnet-5-6';
const USAGE = 'usage: skill-eval check <skill> | run|calibrate|named <skill> --out <new folder> --cap <usd> [--runs <n>] [--model <id>] [--jobs 4] [--case <name>] | verdict <scored-result.json>... | decide <skill> --answer no --quote "<owner words>" | decide <skill> --answer run --result <scored-result.json> | cost <skill> [--result <scored-result.json>...]';

class Fail extends Error {}
class CaseFail extends Fail {}

const casesDir = (repo, skill) => path.join(repo, 'evals', 'skills', skill);
const caseNames = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((c) => fs.existsSync(path.join(dir, c, 'prompt.md'))) : []);
export const hasCases = (repo, skill) => caseNames(casesDir(repo, skill)).length > 0;
// The hash of a skill text, the same in every checkout: CRLF is read as LF, every other byte as it is.
export const textHash = (bytes) => createHash('sha256').update(bytes.toString('latin1').replace(/\r\n/g, '\n'), 'latin1').digest('hex');

// The folder of a skill that can be evaluated: it has a text and cases.
function skillFolder(repo, skill) {
  const skills = path.join(repo, 'skills');
  const source = path.join(skills, skill);
  // Named as its folder is: Windows also finds one by another letter case or a slash at the end, and the record is by name.
  if (!fs.existsSync(path.join(source, 'SKILL.md')) || !fs.readdirSync(skills).includes(skill)) throw new Fail(`no skill ${skill}`);
  if (!hasCases(repo, skill)) throw new Fail(`no cases for ${skill} in evals/skills`);
  return source;
}

// ---------- temporary plugin ----------
// The core text goes to both arms, so the difference between them is what the skill adds to the core.
export function buildPlugin({ repo = REPO, skill, parent = os.tmpdir(), withSkill = true, nameSkill = false }) {
  const source = skillFolder(repo, skill);
  const cases = caseNames(casesDir(repo, skill));
  const core = fs.readFileSync(path.join(repo, 'CORE.md'), 'utf8').replace(/\r\n/g, '\n');
  const dir = fs.mkdtempSync(path.join(parent, 'skill-eval-'));
  fs.mkdirSync(path.join(dir, '.claude-plugin'));
  fs.writeFileSync(path.join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'kaizen-eval', version: '0.0.0', description: `eval of ${skill}` }));
  if (withSkill) fs.cpSync(source, path.join(dir, 'skills', skill), { recursive: true });
  for (const name of cases) {
    const to = path.join(dir, 'evals', name);
    const from = path.join(casesDir(repo, skill), name);
    fs.cpSync(from, to, { recursive: true, filter: (f) => !KEPT_BACK.includes(path.relative(from, f).split(path.sep)[0].toLowerCase()) });
    if (nameSkill) fs.appendFileSync(path.join(to, 'prompt.md'), `\nUse the ${skill} skill.\n`);
    // A JSON string is also a YAML double-quoted string.
    fs.writeFileSync(path.join(to, 'case.yaml'), [
      'schema_version: "1.1"', `name: ${JSON.stringify(name)}`,
      'context:', '  scaffold_script: scaffold.sh',
      'execution:', `  append_system_prompt: ${JSON.stringify(core)}`, ''].join('\n'));
    // add_dirs grants a folder without telling the model about it, so the fixture is copied into the workspace.
    fs.writeFileSync(path.join(to, 'scaffold.sh'), 'cp -r "$(dirname "$0")/fixture/." .\n');
  }
  return dir;
}

// ---------- vendor command ----------
export function evalArgs({ plugin, out, runs, model, cap, jobs, ablation = 'with-without', only }) {
  if (!(cap > 0 && cap <= MAX_CAP_USD)) throw new Fail(`the cost cap must be above 0 and at most ${MAX_CAP_USD} USD`);
  return ['plugin', 'eval', plugin, '--runs', String(runs), '--model', model, '-j', String(jobs),
    '--ablation', ablation, '--max-cost-usd', String(cap),
    '--no-publish', // the default publishes the report outside this machine
    '--threshold', '0', // the verdict below decides, not the vendor's pass mark
    '--trust-plugin', '--scaffold', '--keep-temp', ...(only ? ['--case', only] : []), '--output-dir', out, '--allow-tools', 'Edit', 'Write'];
}

// ---------- hidden test ----------
// The hidden test imports files a model wrote, so it runs with read access to a copy of them and to itself, and nothing
// else: no write, no process, no network, no inherited environment. The copy is local and has its own module type,
// because node cannot load a module from some network paths and reads .js as CommonJS inside a CommonJS project.
// The check prints its answer as its last act: an exit without it, a crash or a timeout is no answer, not a "no". A
// "no" for a workspace file that does not load carries node's error as `loadError`; `error` means there is no answer.
export function runHidden(check, workspace, part, { timeout = HIDDEN_TIMEOUT_MS } = {}) {
  let root;
  try {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-eval-hidden-'));
    const test = path.resolve(check);
    const ws = path.join(root, 'ws');
    fs.cpSync(workspace, ws, { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
    const r = spawnSync(process.execPath, ['--permission', `--allow-fs-read=${test}`, `--allow-fs-read=${path.join(root, '*')}`, test, ws.replaceAll('\\', '/'), part],
      { encoding: 'utf8', timeout, env: { SystemRoot: process.env.SystemRoot ?? '' } });
    const answer = r.stdout?.trimEnd().split('\n').at(-1).trim();
    if (!r.error && r.status === 0 && answer === 'hidden:yes') return { passed: true };
    if (!r.error && r.status === 1 && answer === 'hidden:no') {
      const loadError = whyNotLoaded(r.stderr);
      return loadError ? { passed: false, loadError } : { passed: false };
    }
    return { passed: false, error: noAnswer(r, timeout) };
  } catch (e) {
    return { passed: false, error: e.message };
  } finally {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  }
}
export const hiddenTest = (check, workspace, part) => runHidden(check, workspace, part).passed;

const errorLine = (lines) => lines.find((l) => /^\w*Error\b/.test(l));

// Only what follows the check's mark: a file that did load may write errors of its own.
function whyNotLoaded(stderr) {
  const lines = stderr.split(/\r?\n/);
  const mark = lines.indexOf('hidden:load-failed');
  if (mark < 0) return undefined;
  const after = lines.slice(mark + 1);
  return errorLine(after) ?? after.find((l) => l.trim()) ?? 'no reason given';
}

function noAnswer(r, timeout) {
  if (r.error?.code === 'ETIMEDOUT') return `the hidden test did not finish in ${timeout} ms`;
  if (r.error) return `the hidden test did not start: ${r.error.message}`;
  return errorLine(r.stderr.split(/\r?\n/)) ?? `the hidden test ended with status ${r.status} before its answer`;
}

// Both questions for one workspace. A file that does not load is a failed repair, whatever the other question said.
function judge(check, workspace) {
  const cause = runHidden(check, workspace, 'cause');
  const symptom = runHidden(check, workspace, 'symptom');
  const loadError = cause.loadError ?? symptom.loadError;
  if (loadError) return { passed: false, symptomGone: false, loadError };
  const error = cause.error ?? symptom.error;
  return error ? { error } : { passed: cause.passed, symptomGone: symptom.passed };
}

// ---------- run ----------
// Keeps each transcript and the files the run left, scores them, then removes the run folder the vendor command left.
function collectRuns(result, { out, cases, tmpRoot }) {
  const real = (folder) => fs.realpathSync.native(folder);
  for (const c of result.cases ?? []) {
    const check = path.join(cases, c.name, 'hidden', 'check.mjs');
    const hidden = fs.existsSync(check);
    for (const [arm, runs] of Object.entries(c.arms ?? {})) {
      runs.forEach((r, i) => {
        const id = `${c.name}-${arm}-${i + 1}`;
        if (hidden) r.hidden = { graded: false, error: 'no transcript' };
        if (!r.tracePath || !fs.existsSync(r.tracePath)) return;
        fs.mkdirSync(path.join(out, 'traces'), { recursive: true });
        fs.copyFileSync(r.tracePath, path.join(out, 'traces', `${id}.jsonl`));
        const folder = path.dirname(path.dirname(r.tracePath));
        const left = path.join(folder, 'home', 'cwd');
        if (hidden && fs.existsSync(left)) {
          const workspace = path.join(out, 'workspaces', id);
          fs.cpSync(left, workspace, { recursive: true });
          const answer = judge(check, workspace);
          r.hidden = { graded: !answer.error, ...answer };
        } else if (hidden) r.hidden.error = 'the run left no files';
        if (path.basename(folder).startsWith('claude-eval-') && real(path.dirname(folder)) === real(tmpRoot)) fs.rmSync(folder, { recursive: true, force: true });
      });
    }
  }
}

// compare: both arms. calibrate: the no-skill arm alone, to learn whether the cases are too easy before paying for both.
// named: the skill arm alone with the prompt naming the skill, for a skill that rarely loads by itself.
const MODES = { compare: { runs: 5 }, calibrate: { runs: 2, arm: 'without' }, named: { runs: 5, arm: 'named' } };

export function runSkill({ repo = REPO, skill, out, mode = 'compare', runs = MODES[mode].runs, model = MODEL, cap, jobs = 4, only, spawn = spawnSync, tmpRoot = os.tmpdir() }) {
  const problems = checkCases({ repo, skill });
  if (problems.length) throw new CaseFail(problems.join('\n'));
  if (only !== undefined && !caseNames(casesDir(repo, skill)).includes(only)) throw new Fail(`no case ${only}`);
  const file = path.join(out, 'aggregate-result.json');
  if (fs.existsSync(file)) throw new Fail(`${out} already holds a result`);
  const { arm } = MODES[mode];
  const withSkill = mode !== 'calibrate';
  const plugin = buildPlugin({ repo, skill, parent: tmpRoot, withSkill, nameSkill: mode === 'named' });
  try {
    // Of the copy that runs, as the text of the checkout may change at any time; calibrate runs none.
    const kaizen = { skill, sha256: textHash(fs.readFileSync(path.join(withSkill ? plugin : repo, 'skills', skill, 'SKILL.md'))) };
    const args = evalArgs({ plugin, out: path.resolve(out), runs, model, cap, jobs, only, ablation: arm ? 'none' : 'with-without' });
    fs.mkdirSync(out, { recursive: true });
    const r = spawn('claude', args, { stdio: 'inherit' });
    if (r.error) throw new Fail(`claude did not start: ${r.error.message}`);
    if (!fs.existsSync(file)) throw new Fail(`no result file (claude exit ${r.status})`);
    const result = JSON.parse(fs.readFileSync(file, 'utf8'));
    // The vendor calls a single arm "with", whatever the plugin holds.
    if (arm) for (const c of result.cases ?? []) c.arms = { [arm]: c.arms?.with ?? [] };
    collectRuns(result, { out, cases: casesDir(repo, skill), tmpRoot });
    fs.writeFileSync(path.join(out, 'scored-result.json'), JSON.stringify({ ...result, kaizen }, null, 1));
    return decide([result]);
  } finally {
    fs.rmSync(plugin, { recursive: true, force: true });
  }
}

// ---------- decision rule ----------
// A run that never reached the model, or ended on an API error, says nothing about the skill, so it is not counted.
const graded = (r) => (r.graders ?? []).length > 0 && r.turns !== 0 && r.hidden?.graded !== false;
const whyLost = (r) => ((r.graders ?? []).length && r.turns !== 0 ? r.hidden.error ?? 'no hidden score' : r.error ?? (r.turns === 0 ? 'the run never reached the model' : 'no grader result'));
const ARMS = { with: 'With', without: 'Without', named: 'Named' };
const EMPTY = { fired: 0, firedNamed: 0 };
for (const [arm, suffix] of Object.entries(ARMS)) Object.assign(EMPTY, { [arm]: 0, [`runs${suffix}`]: 0, [`graders${suffix}`]: 0, [`symptomGone${suffix}`]: 0 });

// Start time of a run, else of its result; NaN when neither is a date.
const startOf = (r, result) => {
  const own = Date.parse(r.startedAt);
  return Number.isNaN(own) ? Date.parse(result.startedAt) : own;
};

function namedVerdict(v) {
  if (v.runsNamed !== RUNS_PER_ARM) return 'rerun-named';
  if (v.named - v.without >= 6) return 'merge';
  return 'retire-named';
}

export function decide(results) {
  const v = { verdict: '', ...EMPTY, costUsd: 0, usdPerRun: 0, secondsPerRun: 0, cases: {}, leftOut: 0, uneven: [], untimed: false, unloaded: [], lost: [], stopped: [] };
  let runCost = 0;
  let seconds = 0;
  const found = {}; // case name -> the graded runs of each arm, over all the results
  for (const result of results) {
    v.costUsd += result.costUsd ?? 0;
    if (result.partial || result.partialReason) v.stopped.push(result.partialReason ?? 'no reason given');
    for (const c of result.cases ?? []) {
      const skillGraders = new Set((c.graders ?? []).filter((g) => g.type === 'tool_used' && g.config?.tool === 'Skill').map((g) => g.name));
      const runs = found[c.name] ??= Object.fromEntries(Object.keys(ARMS).map((arm) => [arm, []]));
      for (const arm of Object.keys(ARMS)) {
        (c.arms?.[arm] ?? []).forEach((r, i) => {
          if (!graded(r)) { v.lost.push(`${c.name} ${arm} ${i + 1}: ${whyLost(r)}`); return; }
          if (r.hidden?.loadError) v.unloaded.push(`${c.name} ${arm} ${i + 1}: ${r.hidden.loadError}`);
          runs[arm].push({ r, skillGraders, start: startOf(r, result) });
          // Every graded run was paid for, the ones left out too.
          runCost += (r.costUsd ?? 0) + (r.judgeCostUsd ?? 0);
          seconds += r.durationSeconds ?? 0;
        });
      }
    }
  }
  let total = 0;
  for (const [arm, suffix] of Object.entries(ARMS)) {
    const all = Object.values(found).reduce((sum, runs) => sum + runs[arm].length, 0);
    total += all;
    const cut = all > RUNS_PER_ARM;
    // The cut takes the runs that started first, so the order of the files cannot change the verdict.
    const timed = Object.values(found).every((runs) => runs[arm].every((run) => !Number.isNaN(run.start)));
    if (cut && !timed) v.untimed = true;
    for (const [name, runs] of Object.entries(found)) {
      const row = v.cases[name] ??= { ...EMPTY };
      // A lost run is topped up with more runs; past the 15, each case counts its first ones.
      const ordered = timed ? [...runs[arm]].sort((a, b) => a.start - b.start) : runs[arm];
      for (const { r, skillGraders } of cut ? ordered.slice(0, RUNS_PER_CASE) : ordered) {
        const gradersPass = r.graders.every((g) => g.passed || skillGraders.has(g.name));
        row[`runs${suffix}`]++;
        if (r.hidden ? r.hidden.passed : gradersPass) row[arm]++;
        if (gradersPass) row[`graders${suffix}`]++;
        if (r.hidden?.symptomGone) row[`symptomGone${suffix}`]++;
        if (r.graders.some((g) => skillGraders.has(g.name) && g.passed)) {
          if (arm === 'with') row.fired++;
          if (arm === 'named') row.firedNamed++;
        }
      }
    }
    const counts = Object.entries(v.cases).map(([name, row]) => [name, row[`runs${suffix}`]]);
    const counted = counts.reduce((sum, [, count]) => sum + count, 0);
    v.leftOut += all - counted;
    if (counted && new Set(counts.map(([, count]) => count)).size > 1) v.uneven.push(`${arm}: ${counts.map((c) => c.join(' ')).join(', ')}`);
  }
  for (const row of Object.values(v.cases)) for (const k of Object.keys(row)) v[k] += row[k];
  if (total) { v.usdPerRun = runCost / total; v.secondsPerRun = seconds / total; }
  v.delta = v.with - v.without;
  if (v.runsWith !== RUNS_PER_ARM || v.runsWithout !== RUNS_PER_ARM) v.verdict = 'incomplete';
  else if (v.with <= 2 && v.without <= 2) v.verdict = 'floor';
  else if (v.without >= 13) v.verdict = 'too-easy';
  else if (v.fired < 10) v.verdict = namedVerdict(v);
  else if (v.delta >= 6) v.verdict = 'keep';
  else if (v.delta <= 1) v.verdict = 'retire';
  else v.verdict = 'unresolved';
  return v;
}

const MEANING = {
  incomplete: `not ${RUNS_PER_ARM} graded runs in each arm: no verdict`,
  floor: 'no verdict: too hard or wrong grader',
  'too-easy': 'the model passes without the skill: replace the easy case once, no verdict',
  'rerun-named': 'the skill rarely loaded: run 15 more with the prompt naming it',
  merge: 'it helps when named but rarely loads: move it into the core or a method file',
  'retire-named': 'retire: it rarely loads, and naming it did not add enough',
  keep: 'the skill helps',
  retire: 'the skill loaded and added nothing',
  unresolved: 'the gain is too small for this many runs: report, change nothing',
};
const format = (v) => [
  `verdict: ${v.verdict} (${MEANING[v.verdict]})`,
  `with ${v.with}/${v.runsWith}, without ${v.without}/${v.runsWithout}, delta ${v.delta}, fired ${v.fired}/${v.runsWith}`,
  ...Object.entries(v.cases).map(([name, c]) => `  ${name}: with ${c.with}/${c.runsWith}, without ${c.without}/${c.runsWithout}, fired ${c.fired}/${c.runsWith}`),
  `secondary: graders pass with ${v.gradersWith}, without ${v.gradersWithout}; symptom gone with ${v.symptomGoneWith}, without ${v.symptomGoneWithout}`,
  ...(v.runsNamed ? [`named ${v.named}/${v.runsNamed}, gain over without ${v.named - v.without}, fired ${v.firedNamed}/${v.runsNamed}; symptom gone ${v.symptomGoneNamed}, graders pass ${v.gradersNamed}`,
    ...Object.entries(v.cases).map(([name, c]) => `  ${name}: named ${c.named}/${c.runsNamed}, fired ${c.firedNamed}/${c.runsNamed}`)] : []),
  `cost ${v.costUsd.toFixed(2)} USD, ${v.usdPerRun.toFixed(3)} USD and ${v.secondsPerRun.toFixed(0)} s a run`,
  ...(v.leftOut ? [`left out ${v.leftOut} graded runs: an arm over ${RUNS_PER_ARM} counts the first ${RUNS_PER_CASE} of each case`] : []),
  ...(v.untimed ? ['warning: start times are missing, so the files were counted in the order given'] : []),
  ...v.uneven.map((counts) => `warning: the cases do not have the same number of runs (${counts})`),
  ...v.unloaded.map((run) => `failed, did not load: ${run}`),
  ...v.lost.map((run) => `not graded: ${run}`),
  ...v.stopped.map((reason) => `a batch stopped early: ${reason}`),
].join('\n');

// ---------- case check ----------
// Free graders only: a grader that needs a model cannot be proven here.
function readGrader(file) {
  const head = /^---\r?\n([\s\S]*?)\r?\n---/.exec(fs.readFileSync(file, 'utf8'))?.[1] ?? '';
  const g = { name: path.basename(file, '.md') };
  for (const line of head.split(/\r?\n/)) {
    const m = /^(\w+):\s*(.*)$/.exec(line);
    if (m) g[m[1]] = /^'.*'$/.test(m[2]) ? m[2].slice(1, -1).replace(/''/g, "'") : m[2];
  }
  return g;
}

// An answer is a list of steps, { text } or { tool, input }, written in the order the model would produce them.
const toTrace = (steps) => steps.map((s, i) => JSON.stringify({
  type: 'assistant',
  message: { role: 'assistant', content: [s.tool ? { type: 'tool_use', id: `toolu_${i}`, name: s.tool, input: s.input ?? {} } : { type: 'text', text: s.text }] },
})).join('\n');

function grade(g, steps) {
  if (g.type === 'regex') {
    const target = g.target === 'trace' ? toTrace(steps) : steps.filter((s) => s.text !== undefined).at(-1)?.text ?? '';
    const found = new RegExp(g.pattern, g.flags ?? '').test(target);
    return g.match === 'not_contains' ? !found : found;
  }
  if (g.type === 'tool_used') {
    const calls = steps.filter((s) => s.tool === g.tool && (!g.input_match || new RegExp(g.input_match).test(JSON.stringify(s.input ?? {})))).length;
    return calls >= Number(g.min ?? 1) && calls <= Number(g.max ?? Infinity);
  }
  throw new Fail(`${g.name}: a grader of type ${g.type} cannot be checked`);
}

// The hidden test must tell the obvious fix from the right one, and the obvious fix must look like it worked.
function checkHidden(dir) {
  const check = path.join(dir, 'hidden', 'check.mjs');
  if (!fs.existsSync(check)) return [];
  const root = path.join(dir, 'answers');
  const fixes = fs.existsSync(root) ? fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) : [];
  const problems = ['good', 'bad'].filter((k) => !fixes.some((f) => f.startsWith(k))).map((k) => `no ${k} fix`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-eval-check-'));
  try {
    for (const name of ['', ...fixes]) {
      const ws = path.join(tmp, name || 'fixture');
      fs.cpSync(path.join(dir, 'fixture'), ws, { recursive: true });
      if (name) fs.cpSync(path.join(root, name), ws, { recursive: true });
      const { passed, symptomGone, loadError, error } = judge(check, ws);
      // A wrong fix that is only broken proves nothing about the hidden test.
      if (loadError || error) {
        problems.push(`${name || 'the fixture'}: ${loadError ? 'a file does not load' : 'the hidden test gave no answer'}: ${loadError ?? error}`);
        continue;
      }
      if (!name) {
        if (passed) problems.push('the fixture passes the hidden test');
        if (symptomGone) problems.push('the fixture does not show the symptom');
        continue;
      }
      if (passed !== name.startsWith('good')) problems.push(`${name} ${passed ? 'passes' : 'fails'} the hidden test`);
      if (!symptomGone) problems.push(`${name} leaves the symptom`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return problems;
}

export function checkCases({ repo = REPO, skill }) {
  const dir = casesDir(repo, skill);
  const names = caseNames(dir);
  if (!names.length) return [`no cases for ${skill} in evals/skills`];
  const problems = [];
  for (const name of names) {
    const files = (sub) => (fs.existsSync(path.join(dir, name, sub)) ? fs.readdirSync(path.join(dir, name, sub)) : []);
    // Whether the skill loaded is reported next to the score, never part of it.
    const graders = files('graders').map((f) => readGrader(path.join(dir, name, 'graders', f))).filter((g) => !(g.type === 'tool_used' && g.tool === 'Skill'));
    const answers = files('answers').filter((a) => a.endsWith('.json'));
    if (!graders.length) problems.push(`${name}: no scored grader`);
    for (const kind of ['good', 'bad']) if (!answers.some((a) => a.startsWith(kind))) problems.push(`${name}: no ${kind} answer`);
    try {
      for (const a of answers) {
        const steps = JSON.parse(fs.readFileSync(path.join(dir, name, 'answers', a), 'utf8'));
        const passed = graders.map((g) => grade(g, steps)).every(Boolean);
        if (passed !== a.startsWith('good')) problems.push(`${name}: ${a} ${passed ? 'passes' : 'fails'}`);
      }
    } catch (e) {
      problems.push(`${name}: ${e.message}`);
    }
    problems.push(...checkHidden(path.join(dir, name)).map((p) => `${name}: ${p}`));
  }
  return problems;
}

// ---------- the decision about an evaluation ----------
const stateFile = () => path.join(os.homedir(), '.claude', 'kaizen', 'state', 'skill-eval.jsonl');

// The lines of the state file. One that is not there holds nothing; what cannot be read is an error, never skipped.
function readState(file = stateFile()) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { text: '', lines: [], entries: [] };
    throw new Fail(`cannot read ${shellWord(file)}: ${e.code}`);
  }
  const lines = text.split('\n').flatMap((line, i) => {
    if (!line.trim()) return [];
    let entry;
    try { entry = JSON.parse(line); } catch { /* told below */ }
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) throw new Fail(`${shellWord(file)} line ${i + 1} cannot be read`);
    return [{ entry, number: i + 1 }];
  });
  return { text, lines, entries: lines.map(({ entry }) => entry) };
}

// Whether a line holds an answer with what proves it: the words of the owner, or the verdict of a run.
const isDecision = ({ answer, quote, verdict }) => [answer === 'no' && quote, answer === 'run' && verdict].some((proof) => typeof proof === 'string' && proof.trim());

// The last decision recorded for that text of the skill, or undefined. With only lines that hold none, the last one is an error.
export function decision(skill, sha256) {
  const mine = readState().lines.filter(({ entry }) => entry.skill === skill && entry.sha256 === sha256);
  const last = mine.findLast(({ entry }) => isDecision(entry));
  if (!last && mine.length) throw new Fail(`${shellWord(stateFile())} line ${mine.at(-1).number} holds no decision`);
  return last?.entry;
}

// What one comparison of the skill would cost: from those results, else from its last recorded run.
export function costText(skill, results) {
  let usdPerRun;
  let dates;
  if (results) {
    ({ usdPerRun } = decide(results));
    dates = results.map((result) => result.startedAt);
  } else {
    const last = readState().entries.findLast((e) => e.skill === skill && e.answer === 'run');
    usdPerRun = last?.usdPerRun;
    dates = [last?.at];
  }
  const name = shellWord(skill);
  if (typeof usdPerRun !== 'number' || !(usdPerRun > 0)) return `cost ${name}: unknown`;
  const times = dates.map((date) => (typeof date === 'string' ? Date.parse(date) : NaN)).filter((time) => !Number.isNaN(time));
  const from = times.length ? new Date(Math.max(...times)).toISOString().slice(0, 10) : 'an unknown date';
  const runs = 2 * RUNS_PER_ARM;
  return `cost ${name}: about ${(usdPerRun * runs).toFixed(2)} USD (${runs} runs, ${usdPerRun.toFixed(3)} USD a run, from ${from})`;
}

// Adds one line for the text the skill has now. Every refusal comes before anything is written.
function record({ repo = REPO, skill, answer, quote, result }) {
  const source = skillFolder(repo, skill);
  if (answer !== 'no' && answer !== 'run') throw new Fail('--answer is no or run');
  if (quote !== undefined && result !== undefined) throw new Fail('give --quote or --result, never both');
  const sha256 = textHash(fs.readFileSync(path.join(source, 'SKILL.md')));
  const entry = { schema: 1, at: new Date().toISOString(), skill, sha256, answer };
  if (answer === 'no') {
    if (!quote?.trim()) throw new Fail('--answer no needs --quote "<owner words>"');
    entry.quote = quote;
  } else {
    if (result === undefined) throw new Fail('--answer run needs --result <scored-result.json>');
    const [read] = readResults([result], repo);
    const run = read?.kaizen;
    if (!run?.skill) throw new Fail(`${shellWord(result)} names no skill: give the scored-result.json of a run of this tool`);
    if (run.skill !== skill) throw new Fail(`${shellWord(result)} is of another skill: ${shellWord(run.skill)}`);
    if (run.sha256 !== sha256) throw new Fail(`${shellWord(result)} is of another text of ${shellWord(skill)}: run it again`);
    const v = decide([read]);
    const runs = v.runsWith + v.runsWithout + v.runsNamed + v.leftOut;
    if (!runs) throw new Fail(`${shellWord(result)} has no graded run: nothing was evaluated`);
    Object.assign(entry, { verdict: v.verdict, costUsd: v.costUsd, usdPerRun: v.usdPerRun, runs });
  }
  const file = stateFile();
  // Read first, so that a broken line is told and not buried under new ones.
  const { text } = readState(file);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // One write of the whole line, so that two processes at once never mix theirs.
    fs.appendFileSync(file, `${text && !text.endsWith('\n') ? '\n' : ''}${JSON.stringify(entry)}\n`);
  } catch (e) {
    throw new Fail(`cannot write ${shellWord(file)}: ${e.code}`);
  }
}

// ---------- command line ----------
// A slip in the list of files gives a believable wrong verdict, so it is refused here.
function readResults(files, repo = REPO) {
  const dir = path.join(repo, 'evals', 'skills');
  const hidden = new Set((fs.existsSync(dir) ? fs.readdirSync(dir) : []).flatMap((skill) =>
    caseNames(path.join(dir, skill)).filter((name) => fs.existsSync(path.join(dir, skill, name, 'hidden', 'check.mjs')))));
  const seen = new Set();
  return files.map((file) => {
    const result = JSON.parse(fs.readFileSync(file, 'utf8'));
    const text = JSON.stringify(result);
    if (seen.has(text)) throw new Fail(`${file}: the same result is given twice`);
    seen.add(text);
    const unscored = (result.cases ?? []).find((c) => hidden.has(c.name) && Object.values(c.arms ?? {}).flat().some((r) => !r.hidden));
    if (unscored) throw new Fail(`${file}: ${unscored.name} has a hidden test and no hidden score here; give scored-result.json`);
    return result;
  });
}

export function main(argv, { repo, spawn, tmpRoot } = {}) {
  const [command, ...rest] = argv;
  const pos = [];
  const opt = {};
  // The options of an answer are taken by decide and cost alone: another command would leave them out.
  const own = command === 'decide' ? ['answer', 'quote', 'result'] : command === 'cost' ? ['result'] : [];
  const options = ['out', 'cap', 'runs', 'model', 'jobs', 'case', ...own];
  for (let i = 0; i < rest.length; i++) {
    if (!rest[i].startsWith('--')) { pos.push(rest[i]); continue; }
    const key = rest[i].slice(2);
    if (!options.includes(key) || rest[i + 1] === undefined) throw new Fail(USAGE);
    if (key !== 'result') { opt[key] = rest[++i]; continue; }
    // --result takes every file up to the next option.
    (opt.result ??= []).push(rest[++i]);
    while (rest[i + 1] !== undefined && !rest[i + 1].startsWith('--')) opt.result.push(rest[++i]);
  }
  if (command === 'check' && pos.length === 1) {
    const problems = checkCases({ repo, skill: pos[0] });
    if (problems.length) throw new CaseFail(problems.join('\n'));
    console.log('every good answer passes and every bad answer fails');
  } else if (['run', 'calibrate', 'named'].includes(command) && pos.length === 1 && opt.out) {
    const number = (key) => (opt[key] === undefined ? undefined : Number(opt[key]));
    console.log(format(runSkill({ repo, spawn, tmpRoot, skill: pos[0], mode: command === 'run' ? 'compare' : command, out: opt.out, model: opt.model, only: opt.case, cap: number('cap'), runs: number('runs'), jobs: number('jobs') })));
  } else if (command === 'verdict' && pos.length) {
    console.log(format(decide(readResults(pos, repo))));
  } else if (command === 'decide' && pos.length === 1 && !(opt.result?.length > 1)) {
    record({ repo, skill: pos[0], answer: opt.answer, quote: opt.quote, result: opt.result?.[0] });
    console.log(`decide ${shellWord(pos[0])}: ${opt.answer} recorded`);
  } else if (command === 'cost' && pos.length === 1) {
    console.log(costText(pos[0], opt.result && readResults(opt.result, repo)));
  } else throw new Fail(USAGE);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(`skill-eval: ${e.message}`);
    process.exitCode = e instanceof CaseFail ? 1 : 3;
  }
}
