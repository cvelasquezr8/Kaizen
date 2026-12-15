import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildWeek } from './week.mjs';
import { loadConfig } from './session.mjs';

// Drive paths are built at run time, so no literal drive-letter path sits in the source.
const drive = (letter, sep, ...parts) => `${letter}:${sep}${parts.join(sep)}`;

const FROM = '2026-12-07T20:00:00Z';
const TO = '2026-12-14T20:00:00Z';
const MID = '2026-12-10T12:00:00Z';
const at = (min) => new Date(Date.parse(MID) + min * 60000).toISOString();

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-week-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const meta = (cwd) => JSON.stringify({ timestamp: at(-60), type: 'session_meta', payload: { cwd } });
const turn = (model) => JSON.stringify({ timestamp: at(-30), type: 'turn_context', payload: { model } });
// One token_count event; `t` = [input, cached, output, reasoning, total] of the cumulative counters.
const tc = (ts, t) => JSON.stringify({
  timestamp: ts,
  type: 'event_msg',
  payload: { type: 'token_count', info: { total_token_usage: { input_tokens: t[0], cached_input_tokens: t[1], output_tokens: t[2], reasoning_output_tokens: t[3], total_tokens: t[4] } } },
});
// Writes rollouts (name -> lines) under <home>/sessions/2026/12/10 and returns the home.
function codexHome(t, rollouts, { name = 'codex', mtime = new Date(TO) } = {}) {
  const home = path.join(scratch(t), name);
  for (const [file, lines] of Object.entries(rollouts)) {
    const f = path.join(home, 'sessions', '2026', '12', '10', file);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, lines.join('\n') + '\n');
    fs.utimesSync(f, mtime, mtime);
  }
  return home;
}
// The Claude home has an empty projects folder, so only Codex homes can be reported missing.
const claudeHome = (t) => {
  const home = scratch(t);
  fs.mkdirSync(path.join(home, 'projects'));
  return home;
};
const week = (t, codexHomes, extra = {}) => buildWeek({ from: FROM, to: TO, root: scratch(t), claudeHome: claudeHome(t), codexHomes, ...extra });
const five = (c) => [c.input_tokens, c.cached_input_tokens, c.output_tokens, c.reasoning_output_tokens, c.total];

test('S6.a tokens are the positive deltas of the cumulative counters, a repeated event adds 0', async (t) => {
  const r = await week(t, [codexHome(t, {
    'rollout-a.jsonl': [meta(drive('C', '/', 'x')), tc(at(1), [10, 2, 5, 1, 15]), tc(at(2), [10, 2, 5, 1, 15]), tc(at(3), [30, 4, 12, 3, 42])],
  })]);
  assert.deepEqual(five(r.codex.totals), [30, 4, 12, 3, 42]);
});

test('S6.b events before from add nothing and the first in-window event counts only its delta', async (t) => {
  const r = await week(t, [codexHome(t, {
    'rollout-a.jsonl': [
      meta(drive('C', '/', 'x')), tc('2026-12-07T10:00:00Z', [100, 100, 100, 100, 100]),
      tc('2026-12-08T10:00:00Z', [130, 100, 100, 100, 130]), tc('2026-12-15T10:00:00Z', [999, 999, 999, 999, 999]),
    ],
  })]);
  assert.deepEqual(five(r.codex.totals), [30, 0, 0, 0, 30]);
});

test('S6.c the item comes from the cwd rules, else unassigned', async (t) => {
  const root = scratch(t);
  fs.mkdirSync(path.join(root, '002 - Beta'));
  const configPath = path.join(scratch(t), 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ ...loadConfig(), weekly: { utcOffset: '-05:00', weekStartDay: 1, weekStartHour: 15, cwdItems: { [drive('D', '/', 'Projects', 'Demo')]: '000 - Demo' } } }));
  const r = await week(t, [codexHome(t, {
    'rollout-a.jsonl': [meta(drive('d', '\\', 'projects', 'demo', 'tools')), tc(at(1), [1, 0, 0, 0, 1])],
    'rollout-b.jsonl': [meta(drive('D', '/', 'work', 'items', '002 - Beta', 'x')), tc(at(1), [2, 0, 0, 0, 2])],
    'rollout-c.jsonl': [meta(drive('C', '/', 'home', 'someone')), tc(at(1), [4, 0, 0, 0, 4])],
    'rollout-d.jsonl': [tc(at(1), [8, 0, 0, 0, 8])],
  })], { root, configPath });
  assert.equal(r.codex.byItem['000 - Demo'].total, 1);
  assert.equal(r.codex.byItem['002 - Beta'].total, 2);
  assert.equal(r.codex.byItem.unassigned.total, 12);
  assert.equal(r.byItem['002 - Beta'].codex.total, 2);
  assert.equal(r.byItem['000 - Demo'].responses, 0);
});

test('S6.d the model is the last turn_context, else unknown', async (t) => {
  const r = await week(t, [codexHome(t, {
    'rollout-a.jsonl': [meta(drive('C', '/', 'x')), turn('gpt-first'), turn('gpt-last'), tc(at(1), [5, 0, 0, 0, 5])],
    'rollout-b.jsonl': [meta(drive('C', '/', 'x')), tc(at(1), [3, 0, 0, 0, 3])],
  })]);
  assert.equal(r.codex.byModel['gpt-last'].total, 5);
  assert.equal(r.codex.byModel.unknown.total, 3);
  assert.equal(r.codex.byModel['gpt-first'], undefined);
});

test('S6.e codexHomes replace the defaults, a missing home is listed, a bad line is counted', async (t) => {
  const fake = scratch(t);
  const [oldHome, oldProfile] = [process.env.HOME, process.env.USERPROFILE];
  process.env.HOME = fake;
  process.env.USERPROFILE = fake;
  const restore = (k, v) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  t.after(() => { restore('HOME', oldHome); restore('USERPROFILE', oldProfile); });
  for (const n of ['.codex', '.codex-personal']) {
    const f = path.join(fake, n, 'sessions', 'r.jsonl');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, tc(at(1), [1, 0, 0, 0, 1]) + '\n');
    fs.utimesSync(f, new Date(TO), new Date(TO));
  }
  const defaults = await week(t, undefined);
  assert.deepEqual(Object.keys(defaults.codex.byHome).sort(), ['.codex', '.codex-personal']);
  assert.deepEqual(defaults.sources.missing, []);

  const mine = codexHome(t, { 'rollout-a.jsonl': ['{not json', tc(at(1), [7, 0, 0, 0, 7])] }, { name: 'mine' });
  const gone = path.join(scratch(t), 'gone');
  const r = await week(t, [mine, gone]);
  assert.deepEqual(Object.keys(r.codex.byHome), ['mine']);
  assert.equal(r.codex.totals.total, 7);
  assert.deepEqual(r.sources.missing, [gone]);
  assert.equal(r.sources.unreadable, 1);
  assert.deepEqual(r.sources.codex, { read: 1, skipped: 0 });
});

test('S6.f a counter that goes down adds 0 for that field only', async (t) => {
  const r = await week(t, [codexHome(t, {
    'rollout-a.jsonl': [meta(drive('C', '/', 'x')), tc(at(1), [10, 0, 5, 0, 15]), tc(at(2), [8, 0, 9, 0, 17]), tc(at(3), [12, 0, 9, 0, 21])],
  })]);
  assert.deepEqual(five(r.codex.totals), [14, 0, 9, 0, 21]);
});
