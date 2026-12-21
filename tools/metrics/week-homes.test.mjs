import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildWeek, main, WEEK_ARGS } from './week.mjs';

const metrics = fileURLToPath(new URL('./metrics.mjs', import.meta.url));
const FROM = '2026-12-07T20:00:00Z';
const TO = '2026-12-14T20:00:00Z';
const MID = '2026-12-10T12:00:00Z';
const NOW = new Date('2026-12-16T12:00:00-05:00');
const at = (min) => new Date(Date.parse(MID) + min * 60000).toISOString();

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-week-homes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const asst = (id, input, { ts = MID, uuid, content } = {}) => JSON.stringify({ type: 'assistant', timestamp: ts, uuid, message: { id, model: 'claude-opus-5-5', usage: { input_tokens: input }, content } });
const user = (text, { ts = MID, uuid, ...more } = {}) => JSON.stringify({ type: 'user', timestamp: ts, uuid, origin: { kind: 'human' }, message: { content: text }, ...more });

// Writes { '<project>/<file>': lines } under <dir>/projects.
function put(dir, files, mtime = new Date(TO)) {
  for (const [rel, lines] of Object.entries(files)) {
    const f = path.join(dir, 'projects', rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, lines.join('\n') + '\n');
    fs.utimesSync(f, mtime, mtime);
  }
  return dir;
}
// Each home gets its own parent folder, so the parent tells the homes apart.
const home = (t, files, mtime) => put(path.join(scratch(t), '.claude'), files, mtime);
const quiet = async () => ({ counts: { total: 0, live: 0, dormant: 0, broken: 0, unknown: 0, excepted: 0 }, lines: [] });
const week = (t, claudeHome, extra = {}) => buildWeek({ from: FROM, to: TO, root: scratch(t), claudeHome, codexHomes: [], liveness: quiet, kaizenRoot: scratch(t), ...extra });
const report = (out) => JSON.parse(fs.readFileSync(path.join(out, 'WEEKLY-REPORT-2026-12-14.json'), 'utf8'));
const argsFor = (t, out, homes) => ['--from', FROM, '--to', TO, '--root', scratch(t), '--codex-home', scratch(t), '--out', out, ...homes.flatMap((h) => ['--claude-home', h])];

// Runs the real CLI in a child process whose profile folder is `profile`: the default homes come from os.homedir().
function cli(t, profile, homes = []) {
  const out = path.join(scratch(t), 'out');
  const env = { ...process.env, HOME: profile, USERPROFILE: profile, KAIZEN_ROOT: scratch(t) };
  const r = spawnSync(process.execPath, [metrics, 'week', ...argsFor(t, out, homes)], { encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stderr);
  return report(out);
}

test('S1 --claude-home is repeatable and every given home is read', async (t) => {
  const a = home(t, { 'p/a.jsonl': [asst('m1', 1)] });
  const b = home(t, { 'p/b.jsonl': [asst('m2', 2)] });
  const out = path.join(scratch(t), 'out');
  const saved = process.env.KAIZEN_ROOT;
  process.env.KAIZEN_ROOT = scratch(t);
  const printed = [];
  const { log } = console;
  console.log = (...x) => printed.push(x.join(' '));
  try {
    assert.equal(await main(argsFor(t, out, [a, b]), { now: NOW }), 0);
  } finally {
    console.log = log;
    if (saved === undefined) delete process.env.KAIZEN_ROOT; else process.env.KAIZEN_ROOT = saved;
  }
  const r = report(out);
  assert.equal(r.totals.tokens.input, 3);
  assert.deepEqual(r.sources.claude, { read: 2, skipped: 0 });
  assert.deepEqual(r.sources.missing, []);
  assert.ok(WEEK_ARGS.includes('[--claude-home <dir>]... '), WEEK_ARGS);
});

test('S1 the given homes replace the defaults', (t) => {
  const profile = scratch(t);
  put(path.join(profile, '.claude'), { 'p/d.jsonl': [asst('m1', 100)] });
  put(path.join(profile, '.claude-worker'), { 'p/w.jsonl': [asst('m2', 200)] });
  const r = cli(t, profile, [home(t, { 'p/a.jsonl': [asst('m3', 1)] }), home(t, { 'p/b.jsonl': [asst('m4', 2)] })]);
  assert.equal(r.totals.tokens.input, 3);
});

test('S2 by default both ~/.claude and ~/.claude-worker are read', (t) => {
  const profile = scratch(t);
  put(path.join(profile, '.claude'), { 'p/d.jsonl': [asst('m1', 1)] });
  put(path.join(profile, '.claude-worker'), { 'p/w.jsonl': [asst('m2', 2)] });
  const r = cli(t, profile);
  assert.equal(r.totals.tokens.input, 3);
  assert.deepEqual(r.sources.missing, []);
});

test('S2 an absent worker folder is silent', (t) => {
  const profile = scratch(t);
  put(path.join(profile, '.claude'), { 'p/d.jsonl': [asst('m1', 1)] });
  const r = cli(t, profile);
  assert.equal(r.totals.tokens.input, 1);
  assert.deepEqual(r.sources.missing, []);
});

test('S2 a missing ~/.claude is listed and the worker folder is still read', (t) => {
  const profile = scratch(t);
  put(path.join(profile, '.claude-worker'), { 'p/w.jsonl': [asst('m1', 2)] });
  const r = cli(t, profile);
  assert.equal(r.totals.tokens.input, 2);
  assert.deepEqual(r.sources.missing, [path.join(profile, '.claude')]);
});

test('S2 with neither folder only ~/.claude is listed as missing', (t) => {
  const profile = scratch(t);
  const r = cli(t, profile);
  assert.equal(r.totals.responses, 0);
  assert.deepEqual(r.sources.missing, [path.join(profile, '.claude')]);
});

test('S2 a worker folder that exists without a projects folder is listed like any home', (t) => {
  const profile = scratch(t);
  put(path.join(profile, '.claude'), { 'p/d.jsonl': [asst('m1', 1)] });
  fs.mkdirSync(path.join(profile, '.claude-worker'));
  assert.deepEqual(cli(t, profile).sources.missing, [path.join(profile, '.claude-worker')]);
});

test('S3 claudeHome is one path or an array of paths', async (t) => {
  const a = home(t, { 'p/a.jsonl': [asst('m1', 1)] });
  const b = home(t, { 'p/b.jsonl': [asst('m2', 2)] });
  assert.equal((await week(t, a)).totals.tokens.input, 1);
  assert.equal((await week(t, [a])).totals.tokens.input, 1);
  assert.equal((await week(t, [a, b])).totals.tokens.input, 3);
});

test('S4 a transcript copied into a second home adds nothing', async (t) => {
  const files = {
    'p/s.jsonl': [
      user('start', { uuid: 'u1', ts: at(0) }),
      asst('m1', 5, { uuid: 'u2', ts: at(1), content: [{ type: 'tool_use', name: 'AskUserQuestion', id: 'q1' }] }),
      user('[Request interrupted by user]', { uuid: 'u3', ts: at(2) }),
    ],
    'p/s/subagents/agent-x.jsonl': [asst('m2', 7, { uuid: 'u4', ts: at(3) })],
  };
  const a = home(t, files);
  const one = await week(t, a);
  const two = await week(t, [a, home(t, files)]);
  assert.deepEqual([one.totals.responses, one.totals.tokens.input, one.totals.activeMs], [2, 12, 120000]);
  assert.deepEqual(one.owner, { ownerMessages: 2, interrupts: 1, questionsAsked: 1 });
  for (const key of ['totals', 'owner', 'sessions', 'byItem', 'byRole', 'byModel', 'byAccount']) assert.deepEqual(two[key], one[key], key);
});

test('S4 the first given home keeps a shared id, whatever the file names', async (t) => {
  const late = home(t, { 'z/late.jsonl': [asst('m1', 1)] });
  const early = home(t, { 'a/early.jsonl': [asst('m1', 100)] });
  // Both sessions get a row for their activity; the one that keeps the id holds the response.
  const keeper = (r) => r.sessions.filter((s) => s.responses).map((s) => s.id);
  const first = await week(t, [late, early]);
  assert.deepEqual([first.totals.responses, first.totals.tokens.input, keeper(first)], [1, 1, ['late']]);
  const swapped = await week(t, [early, late]);
  assert.deepEqual([swapped.totals.responses, swapped.totals.tokens.input, keeper(swapped)], [1, 100, ['early']]);
});

test('S4 a main transcript in one home and its subagent files in another make one session', async (t) => {
  // The main transcript is older than the window: the fresh subagent file in the other home keeps it in use.
  const a = home(t, { 'p/s.jsonl': [JSON.stringify({ type: 'custom-title', customTitle: 'Split run' })] }, new Date('2026-12-01T00:00:00Z'));
  const b = home(t, { 'p/s/subagents/agent-x.jsonl': [asst('m1', 4)] });
  const r = await week(t, [a, b]);
  assert.equal(r.sessions.length, 1);
  assert.deepEqual([r.sessions[0].id, r.sessions[0].title, r.sessions[0].responses], ['s', 'Split run', 1]);
  assert.deepEqual(r.sources.claude, { read: 2, skipped: 0 });
});

test('S5 the same folder given again is read once', async (t) => {
  // Lines without a message id or uuid cannot be matched, so a second read would count them again.
  const a = home(t, { 'p/s.jsonl': [user('hello'), asst(undefined, 3)] });
  const gone = path.join(scratch(t), 'gone');
  const r = await week(t, [a, `${a}/`, `${a}/.`, gone, `${gone}/`]);
  assert.deepEqual([r.totals.responses, r.totals.tokens.input, r.owner.ownerMessages], [1, 3, 1]);
  assert.deepEqual(r.sources.claude, { read: 1, skipped: 0 });
  assert.deepEqual(r.sources.missing, [gone]);
});

test('S6 each given home with no projects folder is listed and the others are read', async (t) => {
  const empty = scratch(t);
  const gone = path.join(scratch(t), 'gone');
  const r = await week(t, [empty, home(t, { 'p/a.jsonl': [asst('m1', 1)] }), gone]);
  assert.equal(r.totals.tokens.input, 1);
  assert.deepEqual(r.sources.missing, [empty, gone]);
});

test('S7 the liveness scan gets the parent of the first home only', async (t) => {
  const [a, b] = [home(t, {}), home(t, {})];
  const seen = [];
  await week(t, [a, b], { liveness: async (args) => { seen.push(args.home); return quiet(); } });
  assert.deepEqual(seen, [path.dirname(a)]);
});

test('S5 the same folder through a junction, or in another letter case on Windows, is read once', async (t) => {
  const a = home(t, { 'p/s.jsonl': [user('hello'), asst(undefined, 3)] });
  const link = path.join(scratch(t), 'link');
  fs.symlinkSync(a, link, 'junction');
  const r = await week(t, [a, link, ...(process.platform === 'win32' ? [a.toUpperCase()] : [])]);
  assert.deepEqual([r.totals.responses, r.totals.tokens.input, r.owner.ownerMessages], [1, 3, 1]);
  assert.deepEqual(r.sources.claude, { read: 1, skipped: 0 });
});

test('S7 a first home ending in /. still gives the liveness scan its parent folder', async (t) => {
  const a = home(t, {});
  const seen = [];
  await week(t, `${a}/.`, { liveness: async (args) => { seen.push(args.home); return quiet(); } });
  assert.deepEqual(seen, [path.dirname(a)]);
});

test('S4 a transcript copied under another session name adds no active time', async (t) => {
  const lines = [user('start', { uuid: 'u1', ts: at(0) }), asst('m1', 1, { uuid: 'u2', ts: at(1) })];
  const r = await week(t, [home(t, { 'p/s.jsonl': lines }), home(t, { 'p/copy.jsonl': lines })]);
  assert.equal(r.totals.activeMs, 60000);
});

test('S7 a missing first home still gives the liveness scan its parent folder', async (t) => {
  const gone = path.join(scratch(t), '.claude');
  const seen = [];
  await week(t, [gone, home(t, { 'p/a.jsonl': [asst('m1', 1)] })], { liveness: async (args) => { seen.push(args.home); return quiet(); } });
  assert.deepEqual(seen, [path.dirname(gone)]);
});

test('S3 an empty array of homes still builds a report, with the liveness result unknown', async (t) => {
  const r = await week(t, []);
  assert.equal(r.totals.responses, 0);
  assert.ok(r.practice.tools.error, 'practice.tools.error is not set');
});

test('S2 a worker folder that cannot be read is an error, not left out', async (t) => {
  const profile = scratch(t);
  const worker = path.join(profile, '.claude-worker');
  const denied = Object.assign(new Error(`EACCES: permission denied, stat '${worker}'`), { code: 'EACCES' });
  const { statSync } = fs;
  t.mock.method(os, 'homedir', () => profile);
  t.mock.method(fs, 'statSync', (p, ...rest) => { if (p === worker) throw denied; return statSync(p, ...rest); });
  await assert.rejects(week(t, undefined), (e) => e === denied);
});

test('S7 a linked first home keeps its own parent for the liveness scan', async (t) => {
  const link = path.join(scratch(t), '.claude');
  fs.symlinkSync(home(t, { 'p/a.jsonl': [asst('m1', 1)] }), link, 'junction');
  const seen = [];
  await week(t, link, { liveness: async (args) => { seen.push(args.home); return quiet(); } });
  assert.deepEqual(seen, [path.dirname(link)]);
});

test('S4 by default ~/.claude keeps an id that both folders hold', (t) => {
  const profile = scratch(t);
  put(path.join(profile, '.claude'), { 'p/d.jsonl': [asst('m1', 1)] });
  put(path.join(profile, '.claude-worker'), { 'p/w.jsonl': [asst('m1', 100)] });
  const r = cli(t, profile);
  assert.deepEqual([r.totals.responses, r.totals.tokens.input], [1, 1]);
});

test('S4 inside one home the first file in sorted path order keeps a shared id', async (t) => {
  // Sorted path order puts B before a; a case-insensitive folder listing puts them the other way round.
  const r = await week(t, home(t, { 'a/one.jsonl': [asst('m1', 100)], 'B/two.jsonl': [asst('m1', 1)] }));
  assert.deepEqual([r.totals.responses, r.totals.tokens.input], [1, 1]);
});

test('S4 a session resumed in a second home is one session, in either order', async (t) => {
  const start = [user('start', { uuid: 'u1', ts: at(0) }), asst('m1', 1, { uuid: 'u2', ts: at(1) })];
  const a = home(t, { 'p/s.jsonl': start });
  const b = home(t, { 'p/s.jsonl': [...start, user('go on', { uuid: 'u3', ts: at(2) }), asst('m2', 2, { uuid: 'u4', ts: at(3) })] });
  for (const homes of [[a, b], [b, a]]) {
    const r = await week(t, homes);
    assert.deepEqual(r.sessions.map((s) => [s.id, s.responses, s.tokens.input, s.activeMs, s.owner.ownerMessages]), [['s', 2, 3, 180000, 2]]);
    assert.equal(r.totals.activeMs, 180000);
  }
});
