import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { weekWindow, buildWeek, main } from './week.mjs';
import { readSession, loadConfig } from './session.mjs';

const FROM = '2026-12-07T20:00:00Z';
const TO = '2026-12-14T20:00:00Z';
const MID = '2026-12-10T12:00:00Z';
const OPUS = 'claude-opus-5-5';
const HAIKU = 'claude-haiku-5-5';
// Wednesday 12:00 in the default offset (-05:00).
const WED = new Date('2026-12-16T12:00:00-05:00');
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-week-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function asst(id, ts, { model = OPUS, input = 0, output = 0, read = 0, w5 = 0, w1 = 0 } = {}) {
  const usage = { input_tokens: input, output_tokens: output, cache_read_input_tokens: read, cache_creation_input_tokens: w5 + w1, cache_creation: { ephemeral_5m_input_tokens: w5, ephemeral_1h_input_tokens: w1 } };
  return JSON.stringify({ type: 'assistant', timestamp: ts, message: { id, model, usage } });
}
// Writes { '<project>/<file>': lines | text } under <home>/projects and stamps every file with `mtime`.
function claudeHome(t, files, mtime = new Date(TO)) {
  const home = scratch(t);
  for (const [rel, body] of Object.entries(files)) {
    const f = path.join(home, 'projects', rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, Array.isArray(body) ? body.join('\n') + '\n' : body);
    fs.utimesSync(f, mtime, mtime);
  }
  return home;
}
const week = (t, files, extra = {}) => buildWeek({ from: FROM, to: TO, root: scratch(t), claudeHome: claudeHome(t, files), codexHomes: [], ...extra });
// Runs main with console captured; returns the exit code and what was printed.
async function run(argv, now = WED) {
  const out = [];
  const err = [];
  const { log, error } = console;
  console.log = (...a) => out.push(a.join(' '));
  console.error = (...a) => err.push(a.join(' '));
  try { return { code: await main(argv, { now }), out: out.join('\n'), err: err.join('\n') }; } finally { console.log = log; console.error = error; }
}

test('S1.a default window is the last boundary and the seven days before it', () => {
  const w = weekWindow(WED, loadConfig());
  assert.equal(Date.parse(w.from), Date.parse('2026-12-07T15:00:00-05:00'));
  assert.equal(Date.parse(w.to), Date.parse('2026-12-14T15:00:00-05:00'));
});

test('S1.b now exactly on the boundary makes it the end', () => {
  const now = new Date('2026-12-14T15:00:00-05:00');
  const w = weekWindow(now, loadConfig());
  assert.equal(Date.parse(w.to), now.getTime());
  assert.equal(Date.parse(w.from), Date.parse('2026-12-07T15:00:00-05:00'));
});

test('S1.c a response at from counts, one at to does not', async (t) => {
  const r = await week(t, { 'p/s.jsonl': [asst('before', '2026-12-07T19:59:59Z', { input: 1 }), asst('at-from', FROM, { input: 2 }), asst('inside', MID, { input: 4 }), asst('at-to', TO, { input: 8 })] });
  assert.equal(r.totals.responses, 2);
  assert.equal(r.totals.tokens.input, 6);
});

test('S1.d bad window or options exit 1', async (t) => {
  const base = ['--out', path.join(scratch(t), 'out'), '--root', scratch(t), '--claude-home', scratch(t), '--codex-home', scratch(t)];
  const bad = [
    ['--from', TO, '--to', FROM],
    ['--from', FROM, '--to', FROM],
    ['--from', 'not-a-date'],
    ['--to', '2026-13-45T00:00:00Z'],
    ['--from', '2026-12-07'],
    ['--bogus', 'x'],
    ['--split'],
    ['--from', '--to', TO],
  ];
  for (const extra of bad) assert.equal((await run([...base, ...extra])).code, 1, extra.join(' '));
});

test('S1.e a config with another boundary moves the default window', () => {
  const w = weekWindow(WED, { weekly: { utcOffset: '-05:00', weekStartDay: 0, weekStartHour: 9, cwdItems: {} } });
  assert.equal(Date.parse(w.from), Date.parse('2026-12-06T09:00:00-05:00'));
  assert.equal(Date.parse(w.to), Date.parse('2026-12-13T09:00:00-05:00'));
});

test('S1.f every exit-1 case prints the usage on stderr and nothing on stdout', async (t) => {
  const base = ['--out', path.join(scratch(t), 'out'), '--root', scratch(t), '--claude-home', scratch(t), '--codex-home', scratch(t)];
  const bad = [['--from', TO, '--to', FROM], ['--from', 'not-a-date'], ['--bogus', 'x'], ['--split'], ['--from', '--to', TO]];
  for (const extra of bad) {
    const r = await run([...base, ...extra]);
    assert.equal(r.code, 1);
    assert.match(r.err, /usage: node metrics\.mjs week/);
    assert.equal(r.out, '');
  }
});

test('S1.g an impossible calendar date exits 1', async (t) => {
  const base = ['--out', path.join(scratch(t), 'out'), '--root', scratch(t), '--claude-home', scratch(t), '--codex-home', scratch(t)];
  for (const extra of [['--from', '2026-02-30T15:00:00-05:00'], ['--to', '2026-04-31T00:00:00Z'], ['--from', '2026-12-07T25:00:00Z'], ['--to', '2026-12-14T24:00:00Z'], ['--split', '2026-12-10T12:60:00Z']]) {
    const r = await run([...base, ...extra]);
    assert.equal(r.code, 1, extra.join(' '));
    assert.match(r.err, /usage: node metrics\.mjs week/);
    assert.equal(r.out, '');
  }
});

test('S2.a same message id in two files counted once', async (t) => {
  const r = await week(t, {
    'a/one.jsonl': [asst('m1', MID, { input: 10 }), asst('m2', MID, { input: 1 })],
    'b/two.jsonl': [asst('m1', MID, { input: 10 })],
  });
  assert.equal(r.totals.responses, 2);
  assert.equal(r.totals.tokens.input, 11);
});

test('S2.b a file older than from is skipped and counted', async (t) => {
  const home = claudeHome(t, { 'a/old.jsonl': [asst('m1', MID, { input: 100 })] }, new Date('2026-12-01T00:00:00Z'));
  const f = path.join(home, 'projects', 'a', 'new.jsonl');
  fs.writeFileSync(f, asst('m2', MID, { input: 5 }) + '\n');
  fs.utimesSync(f, new Date(TO), new Date(TO));
  const r = await buildWeek({ from: FROM, to: TO, root: scratch(t), claudeHome: home, codexHomes: [] });
  assert.equal(r.totals.tokens.input, 5);
  assert.deepEqual(r.sources.claude, { read: 1, skipped: 1 });
});

test('S2.c synthetic and usage-less lines are ignored', async (t) => {
  const r = await week(t, {
    'a/s.jsonl': [
      asst('syn', MID, { model: '<synthetic>', input: 50 }),
      JSON.stringify({ type: 'assistant', timestamp: MID, message: { id: 'nousage', model: OPUS } }),
      JSON.stringify({ type: 'user', timestamp: MID, message: { content: 'hi' } }),
      asst('real', MID, { input: 3 }),
    ],
  });
  assert.equal(r.totals.responses, 1);
  assert.equal(r.totals.tokens.input, 3);
});

test('S2.d an unpriced model makes the cost of every group holding it null', async (t) => {
  const r = await week(t, { 'a/s.jsonl': [asst('m1', MID, { model: OPUS, input: 1e6 }), asst('m2', MID, { model: 'claude-unpriced-9', input: 1e6 })] });
  assert.equal(r.totals.cost, null);
  assert.equal(r.totals.tokens.input, 2e6);
  near(r.byModel[OPUS].cost, 4);
  assert.equal(r.byModel['claude-unpriced-9'].cost, null);
});

test('S2.e roles are main, the agent type, or unknown', async (t) => {
  const r = await week(t, {
    'a/s1.jsonl': [asst('m1', MID, { input: 1 })],
    'a/s1/subagents/agent-x1.jsonl': [asst('m2', MID, { input: 2 })],
    'a/s1/subagents/agent-x1.meta.json': JSON.stringify({ agentType: 'demo-worker' }),
    'a/s1/subagents/agent-x2.jsonl': [asst('m3', MID, { input: 4 })],
  });
  assert.equal(r.byRole.main.responses, 1);
  assert.equal(r.byRole['demo-worker'].tokens.input, 2);
  assert.equal(r.byRole.unknown.tokens.input, 4);
});

test('S2.f tokens and cost equal readSession for a fixture inside the window', async (t) => {
  const files = {
    'a/s1.jsonl': [asst('m1', MID, { input: 1000, output: 200, read: 300, w5: 40, w1: 5 }), asst('m2', MID, { model: HAIKU, input: 70, output: 8 })],
    'a/s1/subagents/agent-x1.jsonl': [asst('m3', MID, { input: 500, output: 60, w1: 9 })],
  };
  const home = claudeHome(t, files);
  const r = await buildWeek({ from: FROM, to: TO, root: scratch(t), claudeHome: home, codexHomes: [] });
  const s = await readSession(path.join(home, 'projects', 'a', 's1.jsonl'));
  const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);
  assert.equal(r.totals.tokens.total, sum(s.total.tokens));
  for (const f of ['input', 'output', 'cache_read', 'cache_write_5m', 'cache_write_1h']) assert.equal(r.totals.tokens[f], s.total.tokens[f]);
  near(r.totals.cost, s.total.cost);
  assert.equal(r.totals.responses, s.total.responses);
});
