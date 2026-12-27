import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readSession, loadConfig, costOf } from './session.mjs';

const metrics = fileURLToPath(new URL('./metrics.mjs', import.meta.url));
const cli = (...args) => spawnSync(process.execPath, [metrics, ...args], { encoding: 'utf8' });
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);

const OPUS = 'claude-opus-5-5';
const HAIKU = 'claude-haiku-5-5';

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-metrics-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
// One assistant line; `cc` false drops the cache_creation breakdown.
function asst(id, model, { input = 0, output = 0, read = 0, w5 = 0, w1 = 0, speed = 'standard', cc = true, ts } = {}) {
  const usage = { input_tokens: input, output_tokens: output, cache_read_input_tokens: read, cache_creation_input_tokens: w5 + w1, speed };
  if (cc) usage.cache_creation = { ephemeral_5m_input_tokens: w5, ephemeral_1h_input_tokens: w1 };
  return JSON.stringify({ type: 'assistant', timestamp: ts, message: { id, model, usage } });
}
const stamp = (ts) => JSON.stringify({ type: 'attachment', timestamp: ts });
const costState = (total, models) => JSON.stringify({
  type: 'cost-state', totalCostUSD: total,
  modelUsage: Object.fromEntries(Object.entries(models).map(([m, c]) => [m, { costUSD: c }])),
});
// Builds <home>/projects/<dir>/<id>.jsonl (+ subagents) and returns the paths.
function makeSession(t, lines, { id = 'sess-1', dir = 'proj', agents = {}, home = scratch(t) } = {}) {
  const proj = path.join(home, 'projects', dir);
  fs.mkdirSync(proj, { recursive: true });
  const file = path.join(proj, `${id}.jsonl`);
  fs.writeFileSync(file, lines.join('\n') + '\n');
  for (const [agentId, a] of Object.entries(agents)) {
    const sub = path.join(proj, id, 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, `agent-${agentId}.jsonl`), a.lines.join('\n') + '\n');
    if (a.meta !== undefined) fs.writeFileSync(path.join(sub, `agent-${agentId}.meta.json`), a.meta);
  }
  return { home, file, id };
}

test('dedupe: lines sharing a message id count once', async (t) => {
  const line = asst('m1', OPUS, { input: 10, output: 20, read: 30 });
  const { file } = makeSession(t, [line, line, line, asst('m2', OPUS, { input: 1 })]);
  const s = await readSession(file);
  assert.equal(s.total.responses, 2);
  assert.deepEqual(s.total.tokens, { input: 11, output: 20, cache_read: 30, cache_write_5m: 0, cache_write_1h: 0 });
});

test('5m and 1h cache writes are priced separately', async (t) => {
  const { file } = makeSession(t, [asst('m1', OPUS, { w5: 1e6, w1: 2e6 })]);
  const s = await readSession(file);
  assert.equal(s.total.tokens.cache_write_5m, 1e6);
  assert.equal(s.total.tokens.cache_write_1h, 2e6);
  near(s.total.cost, 5 + 16);
});

test('missing cache_creation counts the total as 5m writes', async (t) => {
  const { file } = makeSession(t, [asst('m1', OPUS, { w5: 1e6, cc: false })]);
  const s = await readSession(file);
  assert.equal(s.total.tokens.cache_write_5m, 1e6);
  assert.equal(s.total.tokens.cache_write_1h, 0);
  near(s.total.cost, 5);
});

test('long context haiku at 100000 tokens stays on the base price', async (t) => {
  const { file } = makeSession(t, [asst('m1', HAIKU, { input: 100000 })]);
  near((await readSession(file)).total.cost, 100000 * 0.1 / 1e6);
});

test('long context haiku at 100001 tokens switches to the long price', async (t) => {
  const { file } = makeSession(t, [asst('m1', HAIKU, { input: 100001 })]);
  near((await readSession(file)).total.cost, 100001 * 0.5 / 1e6);
});

test('long context threshold counts input plus cache read plus cache writes', async (t) => {
  const { file } = makeSession(t, [asst('m1', HAIKU, { input: 50000, read: 30000, w5: 20001 })]);
  near((await readSession(file)).total.cost, (50000 * 0.5 + 30000 * 0.05 + 20001 * 0.625) / 1e6);
});

test('fast speed uses the fast price set', async (t) => {
  const { file } = makeSession(t, [asst('m1', OPUS, { input: 1e6, output: 1e6, speed: 'fast' })]);
  near((await readSession(file)).total.cost, 8 + 40);
});

test('unpriced model gives null cost and is listed with its tokens', async (t) => {
  const { file } = makeSession(t, [asst('m1', 'claude-mystery-9', { input: 5, output: 6 }), asst('m2', 'claude-mystery-9', { input: 1 }), asst('m3', OPUS, { input: 1e6 })]);
  const s = await readSession(file);
  assert.equal(s.total.cost, null);
  near(s.total.cost_priced, 4);
  assert.equal(s.byModel['claude-mystery-9'].cost, null);
  near(s.byModel[OPUS].cost, 4);
  assert.deepEqual(s.unpriced, [{ model: 'claude-mystery-9', tokens: { input: 6, output: 6, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0 } }]);
  assert.equal(s.agents[0].cost, null);
});

test('synthetic responses are ignored', async (t) => {
  const { file } = makeSession(t, [asst('m1', '<synthetic>', { input: 99 }), asst('m2', OPUS, { input: 1 })]);
  const s = await readSession(file);
  assert.equal(s.total.responses, 1);
  assert.equal(s.total.tokens.input, 1);
  assert.equal(s.byModel['<synthetic>'], undefined);
  assert.deepEqual(s.unpriced, []);
});

test('bad json lines are skipped and counted', async (t) => {
  const { file } = makeSession(t, ['{not json', asst('m1', OPUS, { input: 1 }), '', '[1,'], {});
  const s = await readSession(file);
  assert.equal(s.total.responses, 1);
  assert.equal(s.skipped_lines, 2);
});

test('cost-state: the last line wins and the check is computed per model', async (t) => {
  const { file } = makeSession(t, [
    asst('m1', OPUS, { input: 1e6 }), costState(1, { [OPUS]: 1 }),
    asst('m2', HAIKU, { input: 1e6 }), costState(9, { [OPUS]: 4, [HAIKU]: 5 }),
  ]);
  const s = await readSession(file);
  assert.equal(s.costState.totalCostUSD, 9);
  const byModel = Object.fromEntries(s.costCheck.map((c) => [c.model, c]));
  near(byModel[OPUS].computed, 4);
  near(byModel[OPUS].reported, 4);
  near(byModel[OPUS].diff_pct, 0);
  near(byModel[OPUS].unattributed, 0);
  near(byModel[HAIKU].computed, 0.5);
  near(byModel[HAIKU].unattributed, 4.5);
});

test('cost-state check exits 0 when computed matches and prints one line per model', (t) => {
  const { home, id } = makeSession(t, [asst('m1', OPUS, { input: 1e6 }), costState(4.5, { [OPUS]: 4.5 })]);
  const r = cli('session', id, '--claude-home', home, '--check-cost');
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^cost-check: claude-opus-5-5 computed 4\.0000 reported 4\.5000 diff -11\.1% unattributed 0\.5000$/m);
});

test('cost-state overcount above 0.5% exits 1', (t) => {
  const { home, id } = makeSession(t, [asst('m1', OPUS, { input: 1e6 }), costState(3.9, { [OPUS]: 3.9 })]);
  const r = cli('session', id, '--claude-home', home, '--check-cost');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /cost-check: claude-opus-5-5 computed 4\.0000 reported 3\.9000 diff 2\.6% unattributed -0\.1000/);
});

test('cost-state overcount within 0.5% still exits 0', (t) => {
  const { home, id } = makeSession(t, [asst('m1', OPUS, { input: 1e6 }), costState(3.99, { [OPUS]: 3.99 })]);
  assert.equal(cli('session', id, '--claude-home', home, '--check-cost').status, 0);
});

test('no cost-state prints the note and exits 0', (t) => {
  const { home, id } = makeSession(t, [asst('m1', OPUS, { input: 1 })]);
  const r = cli('session', id, '--claude-home', home, '--check-cost');
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^cost-check: no cost-state in session$/m);
});

test('id lookup finds the session under any project folder', async (t) => {
  const { home, id, file } = makeSession(t, [asst('m1', OPUS, { input: 3 })], { id: 'abc-123', dir: 'some-dir' });
  const s = await readSession(id, { claudeHome: home });
  assert.equal(s.session, 'abc-123');
  assert.equal(path.resolve(s.file), path.resolve(file));
  assert.equal(s.total.tokens.input, 3);
});

test('id not found throws and the CLI prints session not found with exit 1', async (t) => {
  const home = scratch(t);
  await assert.rejects(readSession('nope', { claudeHome: home }), { message: 'session not found: nope' });
  const r = cli('session', 'nope', '--claude-home', home);
  assert.equal(r.status, 1);
  assert.equal(r.stderr.trim(), 'session not found: nope');
  const missingPath = path.join(home, 'gone.jsonl');
  await assert.rejects(readSession(missingPath), { message: `session not found: ${missingPath}` });
});

test('id with two matches throws listing both files and the CLI exits 1', async (t) => {
  const home = scratch(t);
  const a = makeSession(t, [asst('m1', OPUS, { input: 1 })], { id: 'dup', dir: 'p1', home });
  const b = makeSession(t, [asst('m1', OPUS, { input: 1 })], { id: 'dup', dir: 'p2', home });
  await assert.rejects(readSession('dup', { claudeHome: home }), (e) => {
    assert.match(e.message, /two matches/);
    assert.ok(e.message.includes(a.file) && e.message.includes(b.file));
    return true;
  });
  const r = cli('session', 'dup', '--claude-home', home);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /two matches/);
});

test('config: prices come from the given config file, not from the code', async (t) => {
  const dir = scratch(t);
  const configPath = path.join(dir, 'prices.json');
  fs.writeFileSync(configPath, JSON.stringify({ prices: { [OPUS]: { input: 100, output: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0 } } }));
  const { file } = makeSession(t, [asst('m1', OPUS, { input: 1e6 }), asst('m2', HAIKU, { input: 1e6 })]);
  const s = await readSession(file, { configPath });
  near(s.byModel[OPUS].cost, 100);
  assert.equal(s.byModel[HAIKU].cost, null);
});

test('config: the default file holds prices, auditor roles and score weights', () => {
  const c = loadConfig();
  assert.equal(c.prices[OPUS].input, 4);
  assert.equal(c.prices[HAIKU].long_context.threshold, 100000);
  assert.equal(c.auditor_roles.codex, null);
  assert.equal(c.auditor_roles.verifier, 'finding-verifier');
  assert.deepEqual(c.score, { start: 100, per_confirmed: 15, per_extra_round: 20, per_escaped: 30, floor: 0 });
  assert.ok(c.prices_source.length > 0);
});

test('subagents are read with their meta role and a missing meta gives role unknown', async (t) => {
  const { file } = makeSession(t, [asst('m1', OPUS, { input: 1 })], {
    agents: {
      a1b2: { lines: [asst('s1', 'claude-sonnet-5-5', { input: 1e6 })], meta: JSON.stringify({ agentType: 'validator', description: 'Check things', model: 'claude-sonnet-5-5' }) },
      c3d4: { lines: [asst('s2', 'claude-sonnet-5-5', { input: 1 })] },
      e5f6: { lines: [asst('s3', 'claude-sonnet-5-5', { input: 1 })], meta: '{broken' },
    },
  });
  const s = await readSession(file);
  const by = Object.fromEntries(s.agents.map((a) => [a.id, a]));
  assert.deepEqual(Object.keys(by).sort(), ['a1b2', 'c3d4', 'e5f6', 'main']);
  assert.equal(by.main.role, 'orchestrator');
  assert.equal(by.main.task, 'untagged');
  assert.equal(by.main.round, null);
  assert.equal(by.a1b2.role, 'validator');
  assert.equal(by.a1b2.description, 'Check things');
  assert.deepEqual(by.a1b2.models, ['claude-sonnet-5-5']);
  near(by.a1b2.cost, 2);
  assert.equal(by.c3d4.role, 'unknown');
  assert.equal(by.c3d4.description, '');
  assert.equal(by.e5f6.role, 'unknown');
});

test('json output is the full session object and the default text shows the tables', (t) => {
  const { home, id } = makeSession(t, [asst('m1', OPUS, { input: 1e6 })]);
  const j = JSON.parse(cli('session', id, '--claude-home', home, '--json').stdout);
  assert.equal(j.session, id);
  near(j.total.cost, 4);
  const text = cli('session', id, '--claude-home', home).stdout;
  assert.match(text, /orchestrator/);
  assert.match(text, /claude-opus-5-5/);
});

const sonnetAgent = (description) => ({ lines: [asst(`s-${description.length}`, 'claude-sonnet-5-5', { input: 1 })], meta: JSON.stringify({ agentType: 'worker', description }) });

test('session prints the same', (t) => {
  const { home, id } = makeSession(t, [asst('m1', OPUS, { input: 1 })], {
    agents: { a1: sonnetAgent('first chore'), a2: { lines: [asst('s9', 'claude-sonnet-5-5', { input: 1 })] }, a3: sonnetAgent('[T1/r1] tagged') },
  });
  const text = cli('session', id, '--claude-home', home).stdout;
  assert.ok(text.trimEnd().endsWith('2 subagent runs untagged:\n- first chore\n- (no description)'), text);
  assert.doesNotMatch(cli('session', id, '--claude-home', home, '--json').stdout, /subagent runs untagged/);
});

test('a multi-line description stays on one line', (t) => {
  const { home, id } = makeSession(t, [asst('m1', OPUS, { input: 1 })], { agents: { a1: sonnetAgent('first\n- second') } });
  const text = cli('session', id, '--claude-home', home).stdout;
  assert.ok(text.trimEnd().endsWith('1 subagent runs untagged:\n- first - second'), text);
});

test('a whitespace-only description prints no description', (t) => {
  const { home, id } = makeSession(t, [asst('m1', OPUS, { input: 1 })], { agents: { a1: sonnetAgent(' \n\t ') } });
  const text = cli('session', id, '--claude-home', home).stdout;
  assert.ok(text.trimEnd().endsWith('1 subagent runs untagged:\n- (no description)'), text);
});

test('no warning when all tagged', (t) => {
  const { home, id } = makeSession(t, [asst('m1', OPUS, { input: 1 })], { agents: { a1: sonnetAgent('[T1/r1] build') } });
  assert.doesNotMatch(cli('session', id, '--claude-home', home).stdout, /untagged:/);
});

test('an unknown command exits 1 with a usage line', () => {
  const r = cli('bogus');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /usage/);
});

test('cost-state cutoff: main and subagent responses after the snapshot are split out of the check', async (t) => {
  const { file } = makeSession(t, [
    asst('m1', OPUS, { input: 1e6, ts: '2026-01-01T10:00:00.000Z' }),
    stamp('2026-01-01T11:00:00.000Z'),
    costState(4, { [OPUS]: 4 }),
    JSON.stringify({ type: 'tools-used' }),
    asst('m2', OPUS, { input: 2e6, ts: '2026-01-01T12:00:00.000Z' }),
  ], {
    agents: {
      a1: { lines: [asst('s1', OPUS, { input: 3e6, ts: '2026-01-01T10:30:00.000Z' }), asst('s2', OPUS, { input: 4e6, ts: '2026-01-01T13:00:00.000Z' })], meta: JSON.stringify({ agentType: 'worker', description: 'x' }) },
    },
  });
  const s = await readSession(file);
  near(s.total.cost, 40);
  assert.equal(s.total.responses, 4);
  assert.deepEqual(s.costCheck, [{ model: OPUS, computed: 16, reported: 4, diff_pct: 300, unattributed: -12, after_cost_state: 24 }]);
});

test('cost-state cutoff: the cost-check line shows after_cost_state only when above 0 and stays exit 0 on a live session', (t) => {
  const live = makeSession(t, [
    asst('m1', OPUS, { input: 1e6, ts: '2026-01-01T10:00:00.000Z' }),
    costState(4, { [OPUS]: 4 }),
    asst('m2', OPUS, { input: 1e6, ts: '2026-01-01T12:00:00.000Z' }),
  ]);
  const r = cli('session', live.id, '--claude-home', live.home, '--check-cost');
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^cost-check: claude-opus-5-5 computed 4\.0000 reported 4\.0000 diff 0\.0% unattributed 0\.0000 after_cost_state 4\.0000$/m);
  const done = makeSession(t, [asst('m1', OPUS, { input: 1e6, ts: '2026-01-01T10:00:00.000Z' }), costState(4, { [OPUS]: 4 })]);
  const r2 = cli('session', done.id, '--claude-home', done.home, '--check-cost');
  assert.doesNotMatch(r2.stdout, /after_cost_state/);
});

test('cost-state cutoff: a response after the snapshot is not a cost-state overcount', async (t) => {
  const { file } = makeSession(t, [
    asst('m1', OPUS, { input: 1e6, ts: '2026-01-01T10:00:00.000Z' }),
    costState(4, { [OPUS]: 4 }),
    asst('m2', OPUS, { input: 5e6, ts: '2026-01-01T12:00:00.000Z' }),
  ]);
  const s = await readSession(file);
  assert.equal(s.costCheck[0].after_cost_state, 20);
  near(s.costCheck[0].computed, 4);
  near(s.total.cost, 24);
});

test('U1 task, role, model and agent id named like Object.prototype members do not crash grouping or the overrides lookup', async (t) => {
  const { file } = makeSession(t, [asst('m1', 'constructor', { input: 1 })], {
    agents: {
      a1: { lines: [asst('s1', OPUS, { input: 1e6 })], meta: JSON.stringify({ agentType: 'toString', description: '[constructor] x' }) },
      constructor: { lines: [asst('s2', 'valueOf', { input: 2 })], meta: JSON.stringify({ agentType: 'valueOf', description: '[T1] y' }) },
    },
  });
  const s = await readSession(file);
  assert.equal(s.byTask.constructor.agents, 1);
  assert.equal(s.byRole.toString.agents, 1);
  assert.equal(s.byModel.constructor.agents, 1);
  assert.equal(s.byModel.constructor.cost, null);
  assert.equal(s.byModel.valueOf.agents, 1);
  assert.equal(s.agents.find((a) => a.id === 'constructor').task, 'T1');
  assert.deepEqual(s.unpriced.map((u) => u.model).sort(), ['constructor', 'valueOf']);
});

test('U2 a leading BOM does not hide the first response, the config or the meta', async (t) => {
  const { file } = makeSession(t, ['\uFEFF' + asst('m1', OPUS, { input: 1e6 })], {
    agents: { a1: { lines: ['\uFEFF' + asst('s1', OPUS, { input: 1e6 })], meta: '\uFEFF' + JSON.stringify({ agentType: 'validator', description: '[T3/r2] x' }) } },
  });
  const s = await readSession(file);
  assert.equal(s.skipped_lines, 0);
  assert.equal(s.total.responses, 2);
  near(s.total.cost, 8);
  assert.equal(s.agents[1].role, 'validator');
  assert.equal(s.agents[1].task, 'T3');
  const cfg = path.join(scratch(t), 'config.json');
  fs.writeFileSync(cfg, '\uFEFF' + fs.readFileSync(fileURLToPath(new URL('./config.json', import.meta.url)), 'utf8'));
  assert.equal(loadConfig(cfg).prices[OPUS].input, 4);
});

test('U3 an unpriced model is n/a in the cost-check, never a computed zero or an overcount', async (t) => {
  const mystery = 'claude-mystery-9';
  const { home, id, file } = makeSession(t, [asst('m1', mystery, { input: 1e6 }), costState(8, { [mystery]: 8 })]);
  const s = await readSession(file);
  assert.deepEqual(s.costCheck, [{ model: mystery, computed: null, reported: 8, diff_pct: null, unattributed: null, after_cost_state: 0 }]);
  const r = cli('session', id, '--claude-home', home, '--check-cost');
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^cost-check: claude-mystery-9 computed n\/a reported 8\.0000 diff n\/a unattributed n\/a$/m);
  const none = makeSession(t, [asst('m1', mystery, { input: 1e6 }), costState(0, { [mystery]: 0 })], { id: 'sess-2', home });
  assert.equal(cli('session', none.id, '--claude-home', home, '--check-cost').status, 0);
});

test('U4 speed fast on a model without fast prices is unpriced, not charged the standard price', async (t) => {
  const { file } = makeSession(t, [asst('m1', 'claude-sonnet-5-5', { input: 1e6, speed: 'fast' }), costState(2, { 'claude-sonnet-5-5': 2 })]);
  const s = await readSession(file);
  assert.equal(s.total.cost, null);
  assert.equal(s.total.cost_priced, 0);
  assert.deepEqual(s.unpriced.map((u) => u.model), ['claude-sonnet-5-5']);
  assert.equal(s.costCheck[0].computed, null);
  assert.equal(s.costCheck[0].diff_pct, null);
});

test('U6 a session id with a path part is not found and nothing outside projects is read', async (t) => {
  const home = scratch(t);
  fs.mkdirSync(path.join(home, 'projects', 'proj'), { recursive: true });
  fs.writeFileSync(path.join(home, 'outside.jsonl'), asst('m1', OPUS, { input: 1 }) + '\n');
  for (const id of ['../../outside', 'a/b', 'a\\b', '..']) {
    await assert.rejects(readSession(id, { claudeHome: home }), { message: `session not found: ${id}` });
  }
  const r = cli('session', '../../outside', '--claude-home', home);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /session not found: \.\.\/\.\.\/outside/);
});

test('U8 a meta file that is not an object leaves the role unknown', async (t) => {
  const { file } = makeSession(t, [asst('m1', OPUS, { input: 1 })], {
    agents: { a1: { lines: [asst('s1', OPUS, { input: 1 })], meta: 'null' }, a2: { lines: [asst('s2', OPUS, { input: 1 })], meta: '7' } },
  });
  const s = await readSession(file);
  assert.deepEqual(s.agents.slice(1).map((a) => [a.role, a.task]), [['unknown', 'untagged'], ['unknown', 'untagged']]);
});

test('check-cost prints the full text report and keeps the exit rule', (t) => {
  const { home, id } = makeSession(t, [asst('m1', OPUS, { input: 1e6 }), costState(3.9, { [OPUS]: 3.9 })]);
  const r = cli('session', id, '--claude-home', home, '--check-cost');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^Session sess-1 /);
  assert.match(r.stdout, /^By model$/m);
  assert.match(r.stdout, /^cost-check: /m);
});

test('V4 session: a value option with no value or followed by an option is a usage error', (t) => {
  const { home, id } = makeSession(t, [asst('m1', OPUS, { input: 1 })]);
  for (const args of [[id, '--claude-home', '--json'], [id, '--claude-home'], [id, '--claude-home', '--check-cost']]) {
    const r = cli('session', ...args);
    assert.equal(r.status, 1, args.join(' '));
    assert.match(r.stderr, /^usage:/, args.join(' '));
  }
  assert.equal(cli('session', id, '--claude-home', home).status, 0);
});

// Durations (events are timestamps in seconds after a fixed start; the default cutoff is 300 s).
const START = Date.parse('2026-01-01T10:00:00.000Z');
const at = (sec) => new Date(START + sec * 1000).toISOString();
const events = (prefix, secs) => secs.map((s, i) => asst(`${prefix}${i}`, OPUS, { ts: at(s) }));
const worker = (tag, secs) => ({ lines: events(tag, secs), meta: JSON.stringify({ agentType: 'worker', description: `${tag} work` }) });
const dur = (s, task, round) => s.durations.find((d) => d.task === task && d.round === round);

test('duration: wall, active, waiting (0/60s/10m/11m -> 660/120/540 s)', async (t) => {
  const { file } = makeSession(t, [asst('m0', OPUS, { ts: at(0) })], { agents: { a1: worker('[T1]', [0, 60, 600, 660]) } });
  const s = await readSession(file);
  const a = s.agents.find((x) => x.id === 'a1');
  assert.deepEqual([a.wallMs, a.activeMs, a.waitingMs], [660000, 120000, 540000]);
  assert.deepEqual(dur(s, 'T1', 1), { task: 'T1', round: 1, wallMs: 660000, activeMs: 120000, waitingMs: 540000 });
  assert.equal(s.idleCutoffMs, 300000);
});

test('duration: one event is zero', async (t) => {
  const { file } = makeSession(t, [asst('m0', OPUS, { ts: at(0) })], { agents: { a1: worker('[T1]', [5]) } });
  const s = await readSession(file);
  const a = s.agents.find((x) => x.id === 'a1');
  assert.deepEqual([a.wallMs, a.activeMs, a.waitingMs], [0, 0, 0]);
  assert.deepEqual(dur(s, 'T1', 1), { task: 'T1', round: 1, wallMs: 0, activeMs: 0, waitingMs: 0 });
});

test('duration: no timestamps counted', async (t) => {
  const noTs = { lines: [asst('x1', OPUS, { input: 1 })], meta: JSON.stringify({ agentType: 'worker', description: '[T1] a' }) };
  const { file } = makeSession(t, [asst('m0', OPUS, { ts: at(0) })], { agents: { a1: noTs, a2: worker('[T2]', [0, 10]) } });
  const s = await readSession(file);
  const a = s.agents.find((x) => x.id === 'a1');
  assert.deepEqual([a.wallMs, a.activeMs, a.waitingMs], [null, null, null]);
  assert.equal(s.noTimestamps, 1);
  assert.equal(dur(s, 'T1', 1), undefined);
  assert.equal(dur(s, 'T2', 1).wallMs, 10000);
});

test('duration: events are sorted, so a clock jump does not add time', async (t) => {
  const { file } = makeSession(t, [asst('m0', OPUS, { ts: at(0) })], { agents: { a1: worker('[T1]', [0, 60, 30, 90]) } });
  const a = (await readSession(file)).agents.find((x) => x.id === 'a1');
  assert.deepEqual([a.wallMs, a.activeMs, a.waitingMs], [90000, 90000, 0]);
});

test('duration: agent and task agree on a clock jump', async (t) => {
  const { file } = makeSession(t, [asst('m0', OPUS, { ts: at(0) })], { agents: { a1: worker('[T1]', [0, 60, 30, 90]) } });
  const s = await readSession(file);
  const a = s.agents.find((x) => x.id === 'a1');
  assert.deepEqual([a.wallMs, a.activeMs, a.waitingMs], [90000, 90000, 0]);
  assert.deepEqual(dur(s, 'T1', 1), { task: 'T1', round: 1, wallMs: 90000, activeMs: 90000, waitingMs: 0 });
});

// Only user and assistant lines are activity; every other line type carries a timestamp but is not work.
const other = (type, sec, extra = {}) => JSON.stringify({ type, timestamp: at(sec), ...extra });
const tagged = (lines) => ({ lines, meta: JSON.stringify({ agentType: 'worker', description: '[T1] work' }) });
const idle600 = async (t, lines) => {
  const { file } = makeSession(t, [asst('m0', OPUS, { ts: at(0) })], { agents: { a1: tagged(lines) } });
  const s = await readSession(file);
  const a = s.agents.find((x) => x.id === 'a1');
  assert.deepEqual([a.wallMs, a.activeMs, a.waitingMs], [600000, 0, 600000]);
  assert.deepEqual(dur(s, 'T1', 1), { task: 'T1', round: 1, wallMs: 600000, activeMs: 0, waitingMs: 600000 });
};

test('duration: queue-operation and system lines are not events', async (t) => {
  await idle600(t, [asst('a0', OPUS, { ts: at(0) }), other('queue-operation', 200), other('system', 400, { subtype: 'turn_duration' }), asst('a1', OPUS, { ts: at(600) })]);
});

test('duration: attachment lines are not events', async (t) => {
  await idle600(t, [asst('a0', OPUS, { ts: at(0) }), stamp(at(200)), stamp(at(400)), asst('a1', OPUS, { ts: at(600) })]);
});

test('duration: user lines are events', async (t) => {
  const { file } = makeSession(t, [asst('m0', OPUS, { ts: at(0) })], { agents: { a1: tagged([other('user', 0), asst('a1', OPUS, { ts: at(60) })]) } });
  const a = (await readSession(file)).agents.find((x) => x.id === 'a1');
  assert.deepEqual([a.wallMs, a.activeMs, a.waitingMs], [60000, 60000, 0]);
});

test('duration: cost-state line is not an event', async (t) => {
  const cs = JSON.stringify({ type: 'cost-state', timestamp: at(200), totalCostUSD: 0, modelUsage: {} });
  await idle600(t, [asst('a0', OPUS, { ts: at(0) }), cs, asst('a1', OPUS, { ts: at(600) })]);
});

test('duration: cutoff minus 1 ms is active, plus 1 ms is waiting', async (t) => {
  const mk = (ms) => ({ lines: [asst('a0', OPUS, { ts: at(0) }), asst('a1', OPUS, { ts: new Date(START + ms).toISOString() })], meta: JSON.stringify({ agentType: 'worker', description: '[T1] w' }) });
  const { file } = makeSession(t, [asst('m0', OPUS, { ts: at(0) })], { agents: { a1: mk(299999), a2: { ...mk(300001), meta: JSON.stringify({ agentType: 'worker', description: '[T2] w' }) } } });
  const s = await readSession(file);
  assert.deepEqual([s.agents[1].wallMs, s.agents[1].activeMs, s.agents[1].waitingMs], [299999, 299999, 0]);
  assert.deepEqual([s.agents[2].wallMs, s.agents[2].activeMs, s.agents[2].waitingMs], [300001, 0, 300001]);
});

test('duration: two overlapping agents of the same task are counted once (0-200 s and 50-250 s -> wall 250000)', async (t) => {
  const { file } = makeSession(t, [asst('m0', OPUS, { ts: at(0) })], { agents: { a1: worker('[T1]', [0, 200]), a2: worker('[T1]', [50, 250]) } });
  assert.deepEqual(dur(await readSession(file), 'T1', 1), { task: 'T1', round: 1, wallMs: 250000, activeMs: 250000, waitingMs: 0 });
});

test('duration: 200000 events do not overflow', async (t) => {
  const secs = Array.from({ length: 200000 }, (_, i) => i);
  const { file } = makeSession(t, [asst('m0', OPUS, { ts: at(0) })], { agents: { a1: worker('[T1]', secs) } });
  const s = await readSession(file);
  assert.equal(s.total.responses, 200001);
  assert.deepEqual(dur(s, 'T1', 1), { task: 'T1', round: 1, wallMs: 199999000, activeMs: 199999000, waitingMs: 0 });
});

test('duration: gap equal to cutoff is waiting', async (t) => {
  const { file } = makeSession(t, [asst('m0', OPUS, { ts: at(0) })], { agents: { a1: worker('[T1]', [0, 300]) } });
  const a = (await readSession(file)).agents.find((x) => x.id === 'a1');
  assert.deepEqual([a.wallMs, a.activeMs, a.waitingMs], [300000, 0, 300000]);
});

test('main thread: attributed to the latest started tagged agent (task T2, round 2 -> T2/r2)', async (t) => {
  const { file } = makeSession(t, [asst('m1', OPUS, { ts: at(20) }), asst('m2', OPUS, { ts: at(200) })], {
    agents: { a1: worker('[T1]', [0, 10]), a2: worker('[T2/r2]', [100, 160]) },
  });
  const s = await readSession(file);
  assert.deepEqual(dur(s, 'T2', 2), { task: 'T2', round: 2, wallMs: 100000, activeMs: 100000, waitingMs: 0 });
  assert.equal(dur(s, 'T1', 1).wallMs, 20000);
  assert.equal(dur(s, 'orchestration', null), undefined);
});

test('main thread: response 299 s after the agent ended -> that task and round', async (t) => {
  const { file } = makeSession(t, [asst('m1', OPUS, { ts: at(309) })], { agents: { a1: worker('[T1]', [0, 10]) } });
  const s = await readSession(file);
  assert.deepEqual(dur(s, 'T1', 1), { task: 'T1', round: 1, wallMs: 309000, activeMs: 309000, waitingMs: 0 });
  assert.equal(dur(s, 'orchestration', null), undefined);
});

test('main thread: response exactly 300 s after -> orchestration', async (t) => {
  const { file } = makeSession(t, [asst('m1', OPUS, { ts: at(310) })], { agents: { a1: worker('[T1]', [0, 10]) } });
  const s = await readSession(file);
  assert.equal(dur(s, 'T1', 1).wallMs, 10000);
  assert.deepEqual(dur(s, 'orchestration', null), { task: 'orchestration', round: null, wallMs: 0, activeMs: 0, waitingMs: 0 });
});

test('main thread: overlapping tasks -> started last', async (t) => {
  const { file } = makeSession(t, [asst('m1', OPUS, { ts: at(140) })], {
    agents: { a1: worker('[T1]', [0, 100]), a2: worker('[T2]', [50, 130]) },
  });
  const s = await readSession(file);
  assert.equal(dur(s, 'T2', 1).wallMs, 90000);
  assert.equal(dur(s, 'T1', 1).wallMs, 100000);
  assert.equal(dur(s, 'orchestration', null), undefined);
});

test('main thread: response before any tagged agent -> orchestration', async (t) => {
  const { file } = makeSession(t, [asst('m1', OPUS, { ts: at(5) })], { agents: { a1: worker('[T1]', [100, 110]) } });
  const s = await readSession(file);
  assert.deepEqual(dur(s, 'orchestration', null), { task: 'orchestration', round: null, wallMs: 0, activeMs: 0, waitingMs: 0 });
  assert.equal(dur(s, 'T1', 1).wallMs, 10000);
});

test('main thread: response at exactly the agent start -> orchestration', async (t) => {
  const { file } = makeSession(t, [asst('m1', OPUS, { ts: at(100) })], { agents: { a1: worker('[T1]', [100, 110]) } });
  const s = await readSession(file);
  assert.equal(dur(s, 'T1', 1).wallMs, 10000);
  assert.deepEqual(dur(s, 'orchestration', null), { task: 'orchestration', round: null, wallMs: 0, activeMs: 0, waitingMs: 0 });
});

test('main thread: a running agent beats a later one that ended a cutoff ago', async (t) => {
  const { file } = makeSession(t, [asst('m1', OPUS, { ts: at(500) })], {
    agents: { a1: worker('[T1]', [0, 1000]), a2: worker('[T2]', [100, 200]) },
  });
  const s = await readSession(file);
  assert.equal(dur(s, 'T1', 1).wallMs, 1000000);
  assert.equal(dur(s, 'T2', 1).wallMs, 100000);
  assert.equal(dur(s, 'orchestration', null), undefined);
});

// A tag row whose agent is the session id tags the main thread.
const mainOf = (s) => s.agents.find((a) => a.id === 'main');

test('MT.e overrides for the session id set the main agent task and round (no round -> 1)', async (t) => {
  const { file, id } = makeSession(t, [asst('m1', OPUS, { input: 1e6, ts: at(0) })]);
  const one = await readSession(file, { overrides: { [id]: { task: 'T1' } } });
  assert.deepEqual([mainOf(one).task, mainOf(one).round], ['T1', 1]);
  assert.equal(one.byTaskRound['T1/1'].responses, 1);
  const two = await readSession(file, { overrides: { [id]: { task: 'T1', round: 2 } } });
  assert.deepEqual([mainOf(two).task, mainOf(two).round], ['T1', 2]);
  assert.equal(two.byTaskRound['T1/2'].responses, 1);
});

test('MT.f main-thread time with no tagged subagent goes to the session task, not orchestration', async (t) => {
  const { file, id } = makeSession(t, [asst('m1', OPUS, { ts: at(0) }), asst('m2', OPUS, { ts: at(60) }), asst('m3', OPUS, { ts: at(500) })], {
    agents: { a1: worker('[T1]', [400, 450]) },
  });
  const s = await readSession(file, { overrides: { [id]: { task: 'T1', round: 2 } } });
  assert.deepEqual(dur(s, 'T1', 2), { task: 'T1', round: 2, wallMs: 60000, activeMs: 60000, waitingMs: 0 });
  assert.equal(dur(s, 'orchestration', null), undefined);
  assert.equal(dur(s, 'T1', 1).wallMs, 100000, 'a tagged subagent still wins while it is active');
});

test('MT.g without the override nothing changes; a tag for agent main is ignored', async (t) => {
  const { file, id } = makeSession(t, [asst('m1', OPUS, { ts: at(0) }), asst('m2', OPUS, { ts: at(60) })]);
  const base = await readSession(file);
  assert.deepEqual([mainOf(base).task, mainOf(base).round], ['untagged', null]);
  assert.deepEqual(dur(base, 'orchestration', null), { task: 'orchestration', round: null, wallMs: 60000, activeMs: 60000, waitingMs: 0 });
  assert.deepEqual(await readSession(file, { overrides: { main: { task: 'T1', round: 3 } } }), base);
  assert.deepEqual(await readSession(file, { overrides: { other: { task: 'T1' } } }), base);
  assert.notEqual(id, 'main');
});

test('config: a panel report has no role of its own', () => {
  assert.equal(loadConfig().auditor_roles.panel, null);
});

test('strictMeta: a meta file that cannot be read throws and names it, an absent one does not', async (t) => {
  const { file } = makeSession(t, [asst('m1', OPUS, { input: 1 })], { agents: { a1: { lines: [asst('s1', OPUS, { input: 1 })], meta: '{broken' } } });
  await assert.rejects(readSession(file, { strictMeta: true }), (e) => e.message.startsWith('agent meta unreadable: ') && e.message.includes('agent-a1.meta.json'));
  fs.rmSync(path.join(path.dirname(file), path.basename(file, '.jsonl'), 'subagents', 'agent-a1.meta.json'));
  assert.equal((await readSession(file, { strictMeta: true })).agents[1].role, 'unknown');
});

test('config: the 5.6 models have a price, and no fast price', () => {
  const { prices } = loadConfig();
  const tokens = { input: 1e6, output: 1e6, cache_read: 1e6, cache_write_5m: 1e6, cache_write_1h: 1e6 };
  for (const [model, cost] of [['claude-opus-5-6', 37.2], ['claude-sonnet-5-6', 18.6]]) {
    near(costOf(model, tokens, 'standard', prices), cost);
    assert.equal(costOf(model, tokens, 'fast', prices), null, model);
  }
});

const withEffort = (line, effort) => JSON.stringify({ ...JSON.parse(line), effort });
// One agent line per effort given; undefined is a line that has none.
const effortLines = (...efforts) => efforts.map((e, i) => withEffort(asst(`e${i}`, OPUS, { input: 1 }), e));
async function effortOf(t, ...efforts) {
  const { file } = makeSession(t, [asst('m1', OPUS, { input: 1 })], { agents: { a1: { lines: effortLines(...efforts) } } });
  return (await readSession(file)).agents.find((x) => x.id === 'a1').effort;
}

test('boundary: majority line effort wins', async (t) => {
  assert.equal(await effortOf(t, 'low', 'low', 'low', 'high'), 'low');
  assert.equal(await effortOf(t, 'high', 'low', undefined, undefined, undefined), 'low');
});

test('boundary: effort tie takes the later', async (t) => {
  assert.equal(await effortOf(t, 'low', 'low', 'high', 'high'), 'high');
  assert.equal(await effortOf(t, 'high', 'high', 'low', 'low'), 'low');
  assert.equal(await effortOf(t, 'low', 'high', 'high', 'low'), 'low');
});

test('boundary: agent without effort lines is null', async (t) => {
  assert.equal(await effortOf(t, undefined, undefined), null);
});

test('boundary: named model from meta', (t) => {
  const metas = { a1: { launchedOnNamedModel: true }, a2: { modelNotNamed: true }, a3: { launchedWithDefaults: true }, a4: {} };
  const agents = Object.fromEntries(Object.entries(metas).map(([id, meta]) => [id, { lines: [withEffort(asst(id, OPUS, { input: 1 }), 'high')], meta: JSON.stringify({ agentType: 'worker', ...meta }) }]));
  const { home, id } = makeSession(t, [asst('m1', OPUS, { input: 1 })], { agents });
  const r = cli('session', id, '--claude-home', home, '--json');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).agents.map((a) => [a.id, a.namedModel, a.effort]),
    [['main', null, null], ['a1', true, 'high'], ['a2', false, 'high'], ['a3', false, 'high'], ['a4', null, 'high']]);
});

test('boundary: the effort of a cost-state line counts too', async (t) => {
  const lines = [...effortLines('low'), withEffort(costState(1, {}), 'high')];
  const { file } = makeSession(t, [asst('m1', OPUS, { input: 1 })], { agents: { a1: { lines } } });
  assert.equal((await readSession(file)).agents.find((x) => x.id === 'a1').effort, 'high');
});
