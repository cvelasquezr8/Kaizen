import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readLedger, record } from './ledger.mjs';

const metrics = fileURLToPath(new URL('./metrics.mjs', import.meta.url));
// Imported inside each test, so that a missing module fails every test on its own.
const measure = async (...args) => (await import('./measure.mjs')).measureTask(...args);

const OPUS = 'claude-opus-5-5';
const SONNET = 'claude-sonnet-5-5';
const MIN = 60000;

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-measure-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A time of the fixture day, long past, so that a transcript written by the test is always newer than every row.
const at = (clock) => `2026-01-05T${clock}:00.000Z`;
let messages = 0;
const reply = (clock, { model = SONNET, input = 0, output = 0, read = 0, write = 0 } = {}) => JSON.stringify({
  type: 'assistant', timestamp: at(clock),
  message: { id: `m${++messages}`, model, usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: read, cache_creation_input_tokens: write } },
});
const said = (clock) => JSON.stringify({ type: 'user', timestamp: at(clock), message: { content: 'go' } });
const agent = (type, description, ...lines) => ({ type, description, lines });

// <home>/projects/proj/<id>.jsonl and its subagent files.
function session(home, id, { main = [said('09:00')], agents = {} } = {}) {
  const proj = path.join(home, 'projects', 'proj');
  const sub = path.join(proj, id, 'subagents');
  fs.mkdirSync(sub, { recursive: true });
  const file = path.join(proj, `${id}.jsonl`);
  fs.writeFileSync(file, main.join('\n') + '\n');
  for (const [name, a] of Object.entries(agents)) {
    fs.writeFileSync(path.join(sub, `agent-${name}.jsonl`), a.lines.join('\n') + '\n');
    fs.writeFileSync(path.join(sub, `agent-${name}.meta.json`), JSON.stringify({ agentType: a.type, description: a.description }));
  }
  return { file, agentFile: (name) => path.join(sub, `agent-${name}.jsonl`) };
}
const written = (file, clock) => fs.utimesSync(file, new Date(at(clock)), new Date(at(clock)));

const row = (kind, clock, fields) => ({ kind, time: at(clock), ...fields });
const taskRow = (clock, extra = {}) => row('task', clock, { task: 'T1', type: 'tool', ...extra });
const sessionRow = (id) => row('session', '08:00', { id });
const audit = (clock, auditor, { round = 1, reported = 0, confirmed = 0 } = {}) => row('audit', clock, { task: 'T1', round, auditor, reported, unique: reported, confirmed, refuted: 0, unproven: 0 });
const codex = (clock, tokens) => row('codex', clock, { task: 'T1', round: 1, log: 'codex.log', tokens });
const closeRow = (clock, extra = {}) => row('close', clock, { task: 'T1', ...extra });

const board = (rows) => ['# Item', '', '| Task | State | Updated |', '| --- | --- | --- |', ...rows.map(([task, state]) => `| ${task} | ${state} | 2026-01-05 |`), ''].join('\r\n');
function item(dir, rows, states = [['T1 Build', 'done']]) {
  const made = path.join(dir, '000 - Fixture');
  fs.mkdirSync(path.join(made, 'metrics'), { recursive: true });
  fs.writeFileSync(path.join(made, 'STATUS.md'), board(states));
  fs.writeFileSync(path.join(made, 'metrics', 'ledger.jsonl'), rows.map((r) => JSON.stringify(r) + '\n').join(''));
  return made;
}
const ledgerText = (dir) => fs.readFileSync(path.join(dir, 'metrics', 'ledger.jsonl'), 'utf8');
function measured(dir) {
  const { rows, errors } = readLedger(dir);
  assert.deepEqual(errors, []);
  const found = rows.filter((r) => r.kind === 'measure');
  assert.equal(found.length, 1);
  const { kind, time, ...fields } = found[0];
  return fields;
}

function cli(dir, home, ...args) {
  const fake = path.join(path.dirname(home), 'no-user');
  return spawnSync(process.execPath, [metrics, 'measure', dir, '--task', 'T1', ...(home ? ['--claude-home', home] : []), ...args], { encoding: 'utf8', env: { ...process.env, HOME: fake, USERPROFILE: fake } });
}
const reasonArgs = (fields, text = 'not measurable') => fields.flatMap((f) => ['--reason', `${f}=${text}`]);
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);
// A refusal writes nothing.
function refused(dir, run, status, message) {
  const before = ledgerText(dir);
  const r = run();
  assert.equal(r.status, status, r.stderr);
  if (message) assert.match(r.stderr, message);
  assert.equal(r.stdout, '');
  assert.equal(ledgerText(dir), before);
  return r.stderr;
}

// One worker and one validator, a task row, an audit row and a close: everything is measured but Codex.
function plain(t, { rows = [], agents, states, main } = {}) {
  const dir = scratch(t);
  const home = path.join(dir, 'home');
  const made = session(home, 'S1', {
    main,
    agents: agents ?? {
      w1: agent('worker', '[T1] build', reply('10:00', { input: 100 }), reply('10:01', { output: 10 })),
      v1: agent('validator', '[T1] audit', reply('10:10', { model: OPUS, input: 50 }), reply('10:12', { model: OPUS, output: 5 })),
    },
  });
  const made2 = item(dir, [taskRow('09:50'), sessionRow('S1'), audit('10:30', 'validator', { reported: 2, confirmed: 1 }), codex('10:31', 40), closeRow('11:00'), ...rows], states);
  return { dir, home, item: made2, ...made };
}

test('every value of a finished task, from a fixture', async (t) => {
  const dir = scratch(t);
  const home = path.join(dir, 'home');
  session(home, 'S1', {
    agents: {
      a1: agent('worker', '[T1] build', reply('10:00', { input: 1000, output: 500 }), reply('10:01', { input: 100, read: 200 })),
      a2: agent('validator', '[T1/r1] audit', reply('10:10', { model: OPUS, input: 100, output: 10 }), reply('10:12', { model: OPUS, input: 100 })),
      a3: agent('worker', '[T1/r2] fix', reply('10:20', { input: 50, write: 10 }), reply('10:21', { output: 40 })),
      a4: agent('worker', '[T9] other', reply('10:40', { input: 999999 })),
    },
  });
  const made = item(dir, [
    taskRow('09:50'), sessionRow('S1'),
    audit('10:13', 'validator', { reported: 3, confirmed: 1 }), audit('10:14', 'verifier', { reported: 3, confirmed: 2 }),
    row('correction', '10:19', { task: 'T1', round: 2 }), audit('10:25', 'recheck', { round: 3, reported: 1 }),
    codex('10:30', 700), codex('10:31', 300), closeRow('11:00'),
  ], [['T1 Build', 'done'], ['T1 again', 'Done'], ['T2 Next', 'pending']]);

  const result = await measure(made, 'T1', { homes: [home] });
  assert.deepEqual(result.ignored, []);
  const { costUsd, validatorCostUsd, ...fields } = measured(made);
  near(costUsd, 0.008745);
  near(validatorCostUsd, 0.001);
  assert.deepEqual(fields, {
    task: 'T1', wallMs: 70 * MIN, activeMs: 4 * MIN, tokens: 2110, validatorTokens: 210, codexTokens: 1000,
    rounds: 3, reported: 3, confirmed: 2, sessions: 1, missingSessions: 0, doneRows: 2, reasons: {},
  });
});

test('a session found only in the second home is counted', async (t) => {
  const fix = plain(t, { rows: [sessionRow('S2')] });
  const second = path.join(fix.dir, 'second');
  session(second, 'S2', { agents: { w2: agent('worker', '[T1] more', reply('10:40', { input: 1000 })) } });

  const r = cli(fix.item, fix.home, '--claude-home', second);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'recorded measure T1\n');
  const got = measured(fix.item);
  assert.deepEqual([got.tokens, got.sessions, got.missingSessions], [1165, 2, 0]);
});

test('the default homes are the user profile and the worker profile', (t) => {
  const fix = plain(t);
  const user = path.join(fix.dir, 'user');
  fs.cpSync(fix.home, path.join(user, '.claude-worker'), { recursive: true });
  fs.mkdirSync(path.join(user, '.claude', 'projects'), { recursive: true });

  const r = spawnSync(process.execPath, [metrics, 'measure', fix.item, '--task', 'T1'], { encoding: 'utf8', env: { ...process.env, HOME: user, USERPROFILE: user } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(measured(fix.item).tokens, 165);
});

test('a main thread is tagged by its session id', async (t) => {
  const fix = plain(t, {
    main: [said('10:40'), reply('10:41', { input: 5000 })],
    rows: [row('tag', '10:45', { agent: 'S1', task: 'T1', round: 2 })],
  });
  await measure(fix.item, 'T1', { homes: [fix.home] });
  const got = measured(fix.item);
  assert.deepEqual([got.tokens, got.validatorTokens, got.rounds], [5165, 55, 2]);
});

test('no tag exits 2, lists the untagged agents with the command and writes nothing', (t) => {
  const fix = plain(t, {
    agents: {
      old: agent('worker', 'before the task', reply('09:00', { input: 1 })),
      u1: agent('worker', 'first run', reply('10:00', { input: 1 })),
      u2: agent('validator', 'second run', reply('10:10', { input: 1 })),
      o1: agent('worker', '[T9] other task', reply('10:20', { input: 1 })),
    },
  });
  written(fix.agentFile('old'), '09:00');
  written(fix.agentFile('u1'), '10:00');
  written(fix.agentFile('u2'), '10:10');

  const err = refused(fix.item, () => cli(fix.item, fix.home, ...reasonArgs(['tokens', 'costUsd', 'validatorTokens', 'validatorCostUsd'])), 2, /^measure: no tagged agent or session for T1$/m);
  const command = (id) => `node '${metrics.split(path.sep).join('/')}' record '${fix.item.split(path.sep).join('/')}' tag agent='${id}' task='T1' 'round=<n>'`;
  assert.ok(err.indexOf(command('u2')) > 0 && err.indexOf(command('u2')) < err.indexOf(command('u1')), err);
  assert.ok(!err.includes("agent='old'") && !err.includes("agent='o1'"), err);
});

test('no tagged validator exits 2 the same way', (t) => {
  const fix = plain(t, {
    agents: {
      w1: agent('worker', '[T1] build', reply('10:00', { input: 100 })),
      u1: agent('validator', 'audit of the build', reply('10:10', { input: 1 })),
    },
  });
  const err = refused(fix.item, () => cli(fix.item, fix.home), 2, /^measure: no tagged validator for T1$/m);
  assert.match(err, /tag agent='u1' task='T1' 'round=<n>'/);
  assert.match(err, /--reason validatorTokens=<text> and --reason validatorCostUsd=<text>/);
  // One of the two reasons leaves the other value unexplained.
  refused(fix.item, () => cli(fix.item, fix.home, ...reasonArgs(['validatorTokens'])), 2, /no tagged validator/);
});

test('the untagged list shows the 20 latest, newest first, and counts the rest', (t) => {
  const agents = Object.fromEntries(Array.from({ length: 23 }, (_, i) => [`u${i}`, agent('worker', `run (${i})`, reply('10:00', { input: 1 }))]));
  const fix = plain(t, { agents });
  for (let i = 0; i < 23; i++) written(fix.agentFile(`u${i}`), `10:${String(i).padStart(2, '0')}`);

  const err = refused(fix.item, () => cli(fix.item, fix.home), 2, /^and 3 more$/m);
  const listed = [...err.matchAll(/tag agent='(u\d+)'/g)].map((m) => m[1]);
  assert.deepEqual(listed, Array.from({ length: 20 }, (_, i) => `u${22 - i}`));
  // A description with a character a shell reads is printed as quoted data.
  assert.match(err, /^- 'run \\x2822\\x29' /m);
});

test('a given reason writes a value that cannot be read as null', async (t) => {
  // The tag names an agent of a session that is gone, while another session is still there.
  const fix = plain(t, {
    agents: { o1: agent('worker', '[T9] other', reply('10:00', { input: 1 })) },
    rows: [sessionRow('S-gone'), row('tag', '10:45', { agent: 'lost', task: 'T1', round: 1 })],
  });
  const r = cli(fix.item, fix.home, ...reasonArgs(['tokens', 'costUsd', 'activeMs', 'validatorTokens', 'validatorCostUsd'], 'the transcript was removed'));
  assert.equal(r.status, 0, r.stderr);
  const got = measured(fix.item);
  assert.deepEqual([got.tokens, got.costUsd, got.activeMs, got.sessions, got.missingSessions], [null, null, null, 1, 1]);
  assert.equal(got.reasons.tokens, 'the transcript was removed');
  assert.deepEqual(Object.keys(got.reasons).sort(), ['activeMs', 'costUsd', 'tokens', 'validatorCostUsd', 'validatorTokens']);
});

test('a null with no reason writes nothing', (t) => {
  const fix = plain(t, { rows: [] });
  const made = item(path.join(fix.dir, 'no-audit'), [taskRow('09:50'), sessionRow('S1'), closeRow('11:00')]);
  refused(made, () => cli(made, fix.home), 2, /^measure: no reason for null reported, confirmed: give --reason <field>=<text> for each$/m);
  refused(made, () => cli(made, fix.home, ...reasonArgs(['reported'])), 2, /no reason for null confirmed:/);
});

test('transcripts that are all gone give the tool own reason', async (t) => {
  const fix = plain(t, { rows: [sessionRow('S2')] });
  fs.rmSync(path.join(fix.home, 'projects'), { recursive: true });
  fs.mkdirSync(path.join(fix.home, 'projects'));

  const r = cli(fix.item, fix.home, '--reason', 'tokens=typed by hand');
  assert.equal(r.status, 0, r.stderr);
  const got = measured(fix.item);
  const gone = 'transcripts gone: 2 of 2';
  assert.deepEqual(got.reasons, { activeMs: gone, tokens: gone, costUsd: gone, validatorTokens: gone, validatorCostUsd: gone });
  assert.deepEqual([got.sessions, got.missingSessions, got.wallMs, got.codexTokens, got.confirmed, got.rounds], [0, 2, 70 * MIN, 40, 1, 1]);
});

test('when some sessions are gone the values cover the ones found', async (t) => {
  const fix = plain(t, { rows: [sessionRow('S2')] });
  await measure(fix.item, 'T1', { homes: [fix.home] });
  const got = measured(fix.item);
  assert.deepEqual([got.tokens, got.sessions, got.missingSessions, got.reasons], [165, 1, 1, {}]);
});

test('real time after a backfilled task row comes from the first agent', async (t) => {
  const fix = plain(t);
  const made = item(path.join(fix.dir, 'late'), [sessionRow('S1'), taskRow('10:50', { backfilled: 'yes' }), audit('10:55', 'validator'), codex('10:56', 1), closeRow('11:00')]);
  await measure(made, 'T1', { homes: [fix.home] });
  assert.equal(measured(made).wallMs, 60 * MIN);

  // With no start at all the tool says so itself.
  const none = item(path.join(fix.dir, 'none'), [audit('10:55', 'validator'), codex('10:56', 1), closeRow('11:00')]);
  await measure(none, 'T1', { homes: [fix.home], reasons: Object.fromEntries(['activeMs', 'tokens', 'costUsd', 'validatorTokens', 'validatorCostUsd'].map((f) => [f, 'no session'])), now: new Date(at('12:00')) }).then(
    () => assert.fail('a task with no tag is refused'),
    (e) => assert.match(e.message, /no tagged agent or session/),
  );
  const tagged = item(path.join(fix.dir, 'tagged'), [row('tag', '10:00', { agent: 'lost', task: 'T1', round: 1 }), audit('10:55', 'validator'), codex('10:56', 1), closeRow('11:00')]);
  await measure(tagged, 'T1', { homes: [fix.home], reasons: Object.fromEntries(['activeMs', 'tokens', 'costUsd', 'validatorTokens', 'validatorCostUsd'].map((f) => [f, 'no session'])) });
  assert.deepEqual([measured(tagged).wallMs, measured(tagged).reasons.wallMs], [null, 'no start recorded']);
});

test('sessions last written before the task row are skipped', async (t) => {
  const fix = plain(t, { rows: [sessionRow('OLD'), sessionRow('LIVE')] });
  const old = session(fix.home, 'OLD', { main: [said('09:00')], agents: { o1: agent('worker', '[T1] earlier', reply('09:10', { input: 7000 })) } });
  written(old.file, '09:30');
  written(old.agentFile('o1'), '09:30');
  // A main thread written long before is still read when one of its subagents was written after the task row.
  const live = session(fix.home, 'LIVE', { agents: { l1: agent('worker', '[T1] later', reply('10:00', { input: 1000 })) } });
  written(live.file, '09:30');

  await measure(fix.item, 'T1', { homes: [fix.home] });
  const got = measured(fix.item);
  assert.deepEqual([got.tokens, got.sessions, got.missingSessions], [1165, 3, 0]);
});

test('an unpriced model gives a null cost with the model as reason', async (t) => {
  const fix = plain(t, {
    agents: {
      w1: agent('worker', '[T1] build', reply('10:00', { model: 'claude-mystery-9', input: 100 })),
      v1: agent('validator', '[T1] audit', reply('10:10', { model: OPUS, input: 50 })),
    },
  });
  await measure(fix.item, 'T1', { homes: [fix.home] });
  const got = measured(fix.item);
  assert.equal(got.costUsd, null);
  assert.deepEqual(got.reasons, { costUsd: 'no price for claude-mystery-9' });
  near(got.validatorCostUsd, 0.0002);
  assert.equal(got.tokens, 150);
});

test('Codex tokens are summed, and without rows Codex did not audit', async (t) => {
  const fix = plain(t, { rows: [codex('10:32', 2)] });
  await measure(fix.item, 'T1', { homes: [fix.home] });
  assert.equal(measured(fix.item).codexTokens, 42);

  const without = item(path.join(fix.dir, 'without'), [taskRow('09:50'), sessionRow('S1'), audit('10:30', 'validator'), closeRow('11:00')]);
  await measure(without, 'T1', { homes: [fix.home] });
  assert.deepEqual([measured(without).codexTokens, measured(without).reasons], [null, { codexTokens: 'Codex did not audit' }]);

  // An audit row by Codex proves that it did audit: the missing count has no cause the tool knows.
  const audited = item(path.join(fix.dir, 'audited'), [taskRow('09:50'), sessionRow('S1'), audit('10:30', 'codex'), closeRow('11:00')]);
  refused(audited, () => cli(audited, fix.home), 2, /no reason for null codexTokens:/);
});

test('record measure is refused', (t) => {
  const fix = plain(t);
  const before = ledgerText(fix.item);
  const r = spawnSync(process.execPath, [metrics, 'record', fix.item, 'measure', 'task=T1'], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.equal(r.stderr, 'ledger: measure rows are written by the measure command only: node metrics.mjs measure <item-dir> --task <id>\n');
  assert.equal(ledgerText(fix.item), before);
});

test('a task with no done row exits 2', (t) => {
  const fix = plain(t, { states: [['T1 Build', 'in progress'], ['T2 Next', 'done']] });
  refused(fix.item, () => cli(fix.item, fix.home), 2, /^measure: no done row for T1 on the board$/m);
});

test('an unreadable board or ledger exits 1 and writes nothing', (t) => {
  const fix = plain(t);
  fs.writeFileSync(path.join(fix.item, 'STATUS.md'), '# no table\r\n');
  refused(fix.item, () => cli(fix.item, fix.home), 1, /^measure: STATUS\.md has no table/);
  fs.rmSync(path.join(fix.item, 'STATUS.md'));
  refused(fix.item, () => cli(fix.item, fix.home), 1, /^measure: .*STATUS\.md/);

  const broken = path.join(fix.dir, 'broken');
  fs.mkdirSync(path.join(broken, 'metrics', 'ledger.jsonl'), { recursive: true });
  fs.writeFileSync(path.join(broken, 'STATUS.md'), board([['T1', 'done']]));
  const r = cli(broken, fix.home);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /^measure: ledger unreadable: /);
  assert.deepEqual(fs.readdirSync(path.join(broken, 'metrics')), ['ledger.jsonl']);
});

test('a tagged critic counts as validator cost', async (t) => {
  const fix = plain(t, {
    agents: {
      w1: agent('worker', '[T1] build', reply('10:00', { input: 100 })),
      c1: agent('critic', '[T1] review', reply('10:10', { model: OPUS, input: 1000 })),
    },
  });
  await measure(fix.item, 'T1', { homes: [fix.home] });
  const got = measured(fix.item);
  assert.equal(got.validatorTokens, 1000);
  near(got.validatorCostUsd, 0.004);
});

test('the two validator reasons lift a missing validator', (t) => {
  const fix = plain(t, { agents: { w1: agent('worker', '[T1] build', reply('10:00', { input: 100 })) } });
  const r = cli(fix.item, fix.home, ...reasonArgs(['validatorTokens', 'validatorCostUsd'], 'the validator ran as its own session'));
  assert.equal(r.status, 0, r.stderr);
  const got = measured(fix.item);
  assert.deepEqual([got.tokens, got.validatorTokens, got.validatorCostUsd], [100, null, null]);
  assert.deepEqual(got.reasons, { validatorTokens: 'the validator ran as its own session', validatorCostUsd: 'the validator ran as its own session' });
});

test('work after an old close row extends real time to its last audit or correction row', async (t) => {
  const fix = plain(t);
  const rows = [taskRow('10:00'), sessionRow('S1'), codex('10:31', 1), closeRow('11:00'), audit('10:30', 'validator')];
  const cases = [
    ['audit', audit('12:00', 'recheck', { round: 2 }), 120],
    ['correction', row('correction', '12:30', { task: 'T1', round: 2 }), 150],
    ['owner', row('owner-correction', '13:00', { task: 'T1', note: 'wrong' }), 180],
  ];
  for (const [name, later, minutes] of cases) {
    const made = item(path.join(fix.dir, name), [...rows, later]);
    await measure(made, 'T1', { homes: [fix.home] });
    assert.equal(measured(made).wallMs, minutes * MIN, name);
  }
  // Without a close row nothing says when the work ended.
  const open = item(path.join(fix.dir, 'open'), [taskRow('10:00'), sessionRow('S1'), audit('10:30', 'validator'), codex('10:31', 1)]);
  refused(open, () => cli(open, fix.home), 2, /^measure: no close row for T1, /m);
});

test('a backfilled correction never moves the end, and a backfilled close gives no real time', async (t) => {
  const fix = plain(t, { rows: [row('owner-correction', '15:00', { task: 'T1', note: 'added later', backfilled: 'yes' })] });
  await measure(fix.item, 'T1', { homes: [fix.home] });
  assert.equal(measured(fix.item).wallMs, 70 * MIN);

  const made = item(path.join(fix.dir, 'late-close'), [taskRow('09:50'), sessionRow('S1'), audit('10:30', 'validator'), codex('10:31', 1), closeRow('11:00', { backfilled: 'yes' })]);
  await measure(made, 'T1', { homes: [fix.home] });
  assert.deepEqual([measured(made).wallMs, measured(made).reasons], [null, { wallMs: 'close row is backfilled' }]);
});

test('a reason on a measured value is not stored, and a bad reason or option writes nothing', (t) => {
  const fix = plain(t);
  for (const args of [
    ['--reason', 'speed=fast'], ['--reason', 'task=x'], ['--reason', 'tokens='], ['--reason', 'tokens=  '], ['--reason', 'tokens'],
    ['--reason', 'tokens=a', '--reason', 'tokens=b'], ['--reason'], ['--task', 'T1'], ['--claude-home'], ['--verbose'], ['other-folder'],
  ]) {
    refused(fix.item, () => cli(fix.item, fix.home, ...args), 2, /^(measure:|usage:)/);
  }
  const r = cli(fix.item, fix.home, '--reason', 'tokens=typed');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, 'measure: --reason tokens not stored: the field has a measured value\n');
  assert.deepEqual([measured(fix.item).tokens, measured(fix.item).reasons], [165, {}]);
});

// The command reads the ledger before its first await, so a row recorded right after the call lands between read and write.
async function measureWhile(t, fix, write) {
  const { main } = await import('./measure.mjs');
  const errors = t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'log', () => {});
  const running = main([fix.item, '--task', 'T1', '--claude-home', fix.home]);
  write();
  return { status: await running, printed: errors.mock.calls.map((c) => c.arguments.join(' ')) };
}

test('a row of the task written while measuring refuses the measure', async (t) => {
  const fix = plain(t);
  let after;
  const { status, printed } = await measureWhile(t, fix, () => {
    record(fix.item, 'correction', { task: 'T1', round: 2 });
    after = ledgerText(fix.item);
  });
  assert.equal(status, 2);
  assert.deepEqual(printed, ['measure: the ledger changed while measuring T1: run the command again']);
  assert.equal(ledgerText(fix.item), after);
});

test('a row of another task written while measuring does not refuse the measure', async (t) => {
  const fix = plain(t);
  const { status, printed } = await measureWhile(t, fix, () => record(fix.item, 'correction', { task: 'T2', round: 2 }));
  assert.equal(status, 0);
  assert.deepEqual(printed, []);
  assert.equal(measured(fix.item).tokens, 165);
});

test('damaged ledger lines are counted in one line and leave the exit code', (t) => {
  const fix = plain(t);
  fs.appendFileSync(path.join(fix.item, 'metrics', 'ledger.jsonl'), 'not json\n{"kind":"audit"\n');
  const warning = 'measure: 2 damaged ledger line(s), not counted\n';
  const ok = cli(fix.item, fix.home);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stderr, warning);
  // A refusal says it too.
  const made = item(path.join(fix.dir, 'no-audit'), [taskRow('09:50'), sessionRow('S1'), closeRow('11:00')]);
  fs.appendFileSync(path.join(made, 'metrics', 'ledger.jsonl'), 'not json\n{\n');
  refused(made, () => cli(made, fix.home), 2, /^measure: 2 damaged ledger line\(s\), not counted\nmeasure: no reason for null reported, confirmed:/);
});

test('a Claude home with no projects folder is a read error, not a transcript that is gone', (t) => {
  const fix = plain(t);
  // Misspelled, the projects folder instead of its parent, and a tilde no shell expanded.
  for (const home of [path.join(fix.dir, 'typo'), path.join(fix.home, 'projects'), '~/.claude']) {
    const err = refused(fix.item, () => cli(fix.item, home), 1);
    assert.equal(err, `measure: no projects folder in the Claude home ${home}\n`);
  }
  // One mistyped home of two: what the other holds would pass for the whole.
  const second = path.join(fix.dir, 'secnod');
  const err = refused(fix.item, () => cli(fix.item, fix.home, '--claude-home', second), 1);
  assert.equal(err, `measure: no projects folder in the Claude home ${second}\n`);
});

test('the default worker home counts only with a projects folder, the user home is always one', (t) => {
  const fix = plain(t);
  const user = path.join(fix.dir, 'user');
  fs.mkdirSync(path.join(user, '.claude-worker'), { recursive: true });
  const run = () => spawnSync(process.execPath, [metrics, 'measure', fix.item, '--task', 'T1'], { encoding: 'utf8', env: { ...process.env, HOME: user, USERPROFILE: user } });

  const err = refused(fix.item, run, 1);
  assert.equal(err, `measure: no projects folder in the Claude home ${path.join(user, '.claude')}\n`);
  fs.cpSync(fix.home, path.join(user, '.claude'), { recursive: true });
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(measured(fix.item).tokens, 165);
});

test('an agent meta file that cannot be read or parsed exits 1 and names the file', (t) => {
  const fix = plain(t);
  const meta = fix.agentFile('w1').replace(/\.jsonl$/, '.meta.json');
  const named = () => assert.ok(refused(fix.item, () => cli(fix.item, fix.home), 1, /^measure: agent meta unreadable: /).includes(meta));
  fs.writeFileSync(meta, '{"agentType":');
  named();
  // A folder in its place cannot be read.
  fs.rmSync(meta);
  fs.mkdirSync(meta);
  named();
  // An absent meta file is an agent with no tag, as before.
  fs.rmdirSync(meta);
  const r = cli(fix.item, fix.home);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(measured(fix.item).tokens, 55);
});

test('a session id is looked for unless it could name another path', async (t) => {
  const paths = ['../proj/S3', '..', 'proj/S3', 'proj\\S3', 'S1:x', 'S\u00003'];
  const fix = plain(t, { rows: [sessionRow('S+2'), ...paths.map(sessionRow)] });
  session(fix.home, 'S+2', { agents: { w2: agent('worker', '[T1] more', reply('10:40', { input: 1000 })) } });
  session(fix.home, 'S3', { agents: { w3: agent('worker', '[T1] unrecorded', reply('10:45', { input: 7000 })) } });

  await measure(fix.item, 'T1', { homes: [fix.home] });
  const got = measured(fix.item);
  assert.deepEqual([got.tokens, got.sessions, got.missingSessions], [1165, 2, paths.length]);
});

test('a transcript recorded under another spelling is counted once', async (t) => {
  // A file system that ignores case finds the one file under both ids; another finds it under one.
  const fix = plain(t, { rows: [sessionRow('s1')] });
  await measure(fix.item, 'T1', { homes: [fix.home] });
  const got = measured(fix.item);
  assert.deepEqual([got.tokens, got.activeMs, got.sessions], [165, 3 * MIN, 1]);
});

test('a tag row of an agent moved to another task while measuring refuses the measure', async (t) => {
  const fix = plain(t);
  let after;
  const { status, printed } = await measureWhile(t, fix, () => {
    record(fix.item, 'tag', { agent: 'w1', task: 'T2', round: 1 });
    after = ledgerText(fix.item);
  });
  assert.equal(status, 2);
  assert.deepEqual(printed, ['measure: the ledger changed while measuring T1: run the command again']);
  assert.equal(ledgerText(fix.item), after);
});

test('a finding Codex raised proves that it audited', (t) => {
  const fix = plain(t);
  const finding = row('finding', '10:30', { task: 'T1', round: 1, id: 'U1', sources: 'validator:F1,codex:F2', verdict: 'CONFIRMED' });
  const made = item(path.join(fix.dir, 'raised'), [taskRow('09:50'), sessionRow('S1'), finding, audit('10:30', 'validator'), closeRow('11:00')]);
  refused(made, () => cli(made, fix.home), 2, /no reason for null codexTokens:/);
});

test('the word for no tag is not a task id', (t) => {
  const fix = plain(t, { states: [['untagged', 'done']], agents: { u1: agent('worker', 'no tag', reply('10:00', { input: 5 })) } });
  const run = () => spawnSync(process.execPath, [metrics, 'measure', fix.item, '--task', 'untagged', '--claude-home', fix.home, ...reasonArgs(['activeMs'])], { encoding: 'utf8' });
  refused(fix.item, run, 2, /^measure: untagged is the word for no tag, not a task id$/m);
});

test('transcript lines that cannot be read are counted in one line and leave the exit code', (t) => {
  const fix = plain(t, {
    main: [said('09:00'), 'not json', ''],
    agents: {
      w1: agent('worker', '[T1] build', reply('10:00', { input: 100 }), '{"type":'),
      v1: agent('validator', '[T1] audit', reply('10:10', { model: OPUS, input: 50 })),
    },
  });
  const r = cli(fix.item, fix.home);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, 'measure: 2 unreadable transcript line(s), not counted\n');
  assert.equal(measured(fix.item).tokens, 150);
});

test('a later tag row of an agent wins', async (t) => {
  const tag = (clock, agentId, task) => row('tag', clock, { agent: agentId, task, round: 1 });
  const fix = plain(t, { rows: [tag('10:40', 'w1', 'T1'), tag('10:41', 'u1', 'T9'), tag('10:45', 'w1', 'T9'), tag('10:46', 'u1', 'T1')], agents: {
    w1: agent('worker', 'moved away', reply('10:00', { input: 100 })),
    u1: agent('worker', 'moved here', reply('10:05', { input: 1000 })),
    v1: agent('validator', '[T1] audit', reply('10:10', { model: OPUS, input: 50 })),
  } });
  await measure(fix.item, 'T1', { homes: [fix.home] });
  assert.equal(measured(fix.item).tokens, 1050);
});

test('two transcripts of one session in one home exit 1', (t) => {
  const fix = plain(t);
  const other = path.join(fix.home, 'projects', 'other');
  fs.mkdirSync(other);
  fs.copyFileSync(fix.file, path.join(other, 'S1.jsonl'));
  refused(fix.item, () => cli(fix.item, fix.home), 1, /^measure: 2 transcripts of session S1: /);
});

test('an item folder name a shell reads prints no command', (t) => {
  const fix = plain(t, { agents: { u1: agent('worker', 'no tag', reply('10:00', { input: 1 })) } });
  const made = item(path.join(fix.dir, "it's"), [taskRow('09:50'), sessionRow('S1'), closeRow('11:00')]);
  const err = refused(made, () => cli(made, fix.home), 2, /: no command is printed, first fix the folder name in /);
  assert.ok(!err.includes('tag agent='), err);
});

test('an agent id the ledger refuses prints no command', (t) => {
  const fix = plain(t, { agents: { 'a.b': agent('worker', 'no tag', reply('10:00', { input: 1 })) } });
  const err = refused(fix.item, () => cli(fix.item, fix.home), 2, /^- no tag \(worker\): no command, the ledger does not accept this id$/m);
  assert.ok(!err.includes("agent='a.b'"), err);
});

test('a tag keyed main does not count', (t) => {
  const fix = plain(t, {
    main: [said('10:40'), reply('10:41', { input: 5000 })],
    agents: { u1: agent('worker', 'no tag', reply('10:00', { input: 1 })) },
    rows: [row('tag', '10:45', { agent: 'main', task: 'T1', round: 1 })],
  });
  refused(fix.item, () => cli(fix.item, fix.home), 2, /^measure: no tagged agent or session for T1$/m);
});

test('a token count that is not a whole number of 0 or more exits 1 and names the session and the agent', (t) => {
  for (const usage of [{ input: '10' }, { output: -5 }, { input: 1.5 }]) {
    const fix = plain(t, { agents: {
      w1: agent('worker', '[T1] build', reply('10:00', usage)),
      v1: agent('validator', '[T1] audit', reply('10:10', { model: OPUS, input: 50 })),
    } });
    refused(fix.item, () => cli(fix.item, fix.home), 1, /^measure: session S1, agent w1: a token count is not a whole number of 0 or more$/m);
  }
});

test('a session row written while measuring refuses the measure', async (t) => {
  const fix = plain(t);
  let after;
  const { status, printed } = await measureWhile(t, fix, () => {
    record(fix.item, 'session', { id: 'S2' });
    after = ledgerText(fix.item);
  });
  assert.equal(status, 2);
  assert.deepEqual(printed, ['measure: the ledger changed while measuring T1: run the command again']);
  assert.equal(ledgerText(fix.item), after);
});

test('the no-price reason names only what the responses of the task lack', async (t) => {
  const fast = JSON.stringify({ type: 'assistant', timestamp: at('10:20'), message: { id: 'fast', model: SONNET, usage: { input_tokens: 1, speed: 'fast' } } });
  const fix = plain(t, { agents: {
    w1: agent('worker', '[T1] build', reply('10:00', { input: 100 }), reply('10:01', { model: 'claude-mystery-9', input: 1 })),
    v1: agent('validator', '[T1] audit', reply('10:10', { model: OPUS, input: 50 })),
    o1: agent('worker', '[T9] other', fast),
  } });
  await measure(fix.item, 'T1', { homes: [fix.home] });
  assert.deepEqual(measured(fix.item).reasons, { costUsd: 'no price for claude-mystery-9' });
});

test('main thread time of no task is not counted for a task named orchestration', async (t) => {
  const dir = scratch(t);
  const home = path.join(dir, 'home');
  session(home, 'S1', {
    main: [reply('12:00', { input: 1 }), reply('12:01', { input: 1 })],
    agents: { v1: agent('validator', '[orchestration] audit', reply('10:00', { input: 1 }), reply('10:02', { input: 1 })) },
  });
  const made = item(dir, [sessionRow('S1'), { ...closeRow('11:00'), task: 'orchestration' }], [['orchestration', 'done']]);
  await measure(made, 'orchestration', { homes: [home], reasons: { reported: 'no audit', confirmed: 'no audit' } });
  assert.equal(measured(made).activeMs, 2 * MIN);
});

test('a BOM counts as one on the first line only, for the start as for the totals', async (t) => {
  const fix = plain(t, { agents: {
    w1: agent('worker', '[T1] build', '\uFEFF' + reply('10:00', { input: 100 }), '\uFEFF' + reply('09:30', { input: 7 })),
    v1: agent('validator', '[T1] audit', reply('10:10', { model: OPUS, input: 50 })),
  } });
  const made = item(path.join(fix.dir, 'late'), [sessionRow('S1'), audit('10:30', 'validator'), closeRow('11:00')]);
  t.mock.method(console, 'error', () => {});
  await measure(made, 'T1', { homes: [fix.home] });
  assert.deepEqual([measured(made).wallMs, measured(made).tokens], [60 * MIN, 150]);
});

test('a transcript that cannot be read is named', (t) => {
  const fix = plain(t);
  // A folder in the place of a transcript opens, and fails only when it is read.
  const broken = path.join(path.dirname(fix.agentFile('w1')), 'agent-x.jsonl');
  fs.mkdirSync(broken);
  const err = refused(fix.item, () => cli(fix.item, fix.home), 1, /^measure: EISDIR/);
  assert.ok(err.includes(broken), err);
});

// An item with no codex row whose audits folder holds the given names; a name ending in a slash is a folder.
function codexWorld(t, files, { id = 'T1', rows = [], name, others = [] } = {}) {
  const dir = scratch(t);
  const home = path.join(dir, 'home');
  session(home, 'S1', {
    agents: {
      w1: agent('worker', `[${id}] build`, reply('10:00', { input: 100 })),
      v1: agent('validator', `[${id}] audit`, reply('10:10', { model: OPUS, input: 50 })),
    },
  });
  const ledger = [taskRow('09:50'), sessionRow('S1'), audit('10:30', 'validator'), closeRow('11:00'), ...rows];
  const made = item(name ? path.join(dir, name) : dir, ledger.map((r) => (r.task === 'T1' ? { ...r, task: id } : r)), [[`${id} Build`, 'done'], ...others]);
  if (files) {
    fs.mkdirSync(path.join(made, 'audits'));
    for (const file of files) {
      if (file.endsWith('/')) fs.mkdirSync(path.join(made, 'audits', file));
      else fs.writeFileSync(path.join(made, 'audits', file), 'model: gpt-synth-1\ntokens used\n1,200\n');
    }
  }
  return { dir, home, item: made };
}
const slashed = (p) => p.split(path.sep).join('/');
const codexCommand = (made, log, id = 'T1') => `node '${slashed(metrics)}' record '${slashed(made)}' codex task='${id}' 'round=<n>' ${log}`;
const logArg = (made, name) => `log='${slashed(made)}/audits/${name}'`;
const printedLines = (err) => err.split(/\r?\n/).filter(Boolean);
const commandsIn = (err) => printedLines(err).filter((line) => line.startsWith('node '));
const NO_CODEX_REASON = /^measure: no reason for null codexTokens: give --reason <field>=<text> for each$/m;

test('late rows: a Codex report with no codex row writes nothing, names the file and prints the record command', (t) => {
  const fix = codexWorld(t, ['T1-codex.md']);
  const err = refused(fix.item, () => cli(fix.item, fix.home), 2, NO_CODEX_REASON);
  assert.ok(err.includes('audits/T1-codex.md'), err);
  assert.deepEqual(commandsIn(err), [codexCommand(fix.item, "'log=<file>'")]);
  assert.ok(printedLines(err).includes('for a report another model wrote, give --reason codexTokens=<text>'), err);
});

test('late rows: each Codex log file is named in a record command of its own', async (t) => {
  const fix = codexWorld(t, ['T1-codex.md', 'T1-codex.log', 'T1-codex-r2.log', 'T1-codex-r2.md']);
  const err = refused(fix.item, () => cli(fix.item, fix.home), 2, NO_CODEX_REASON);
  for (const name of ['T1-codex.md', 'T1-codex.log', 'T1-codex-r2.log', 'T1-codex-r2.md']) assert.ok(err.includes(`audits/${name}`), err);
  assert.deepEqual(commandsIn(err), ['T1-codex-r2.log', 'T1-codex.log'].map((name) => codexCommand(fix.item, logArg(fix.item, name))));

  // With the rows of those commands recorded the count is measured.
  for (const name of ['T1-codex.log', 'T1-codex-r2.log']) record(fix.item, 'codex', { task: 'T1', round: 1, log: path.join(fix.item, 'audits', name) });
  await measure(fix.item, 'T1', { homes: [fix.home] });
  assert.equal(measured(fix.item).codexTokens, 2400);
});

test('late rows: only a file whose name holds the id and codex as exact parts counts', (t) => {
  for (const [id, counted, other] of [
    ['T7', ['T7-codex.md', 'T7-codex.log', 'T7-codex-r2.md'], ['T7a-codex.md', 'T7-x-codex.md', 'T70-codex.md', 'T7-codexa.md', 'T7-codex', 'XT7-codex.md', 'T7-validator.md', 'T7-codex-dir/']],
    ['T1.2', ['T1.2-codex.md'], ['T1x2-codex.md', 'T1-codex.md']],
  ]) {
    for (const name of counted) {
      const fix = codexWorld(t, [name], { id });
      const r = spawnSync(process.execPath, [metrics, 'measure', fix.item, '--task', id, '--claude-home', fix.home], { encoding: 'utf8' });
      assert.equal(r.status, 2, `${name}: ${r.stderr}`);
      assert.ok(r.stderr.includes(`audits/${name}`), r.stderr);
    }
    // T7-x has a row of its own on the board, so its report is not a child report of T7.
    const fix = codexWorld(t, other, { id, others: [['T7-x Next', 'pending']] });
    const r = spawnSync(process.execPath, [metrics, 'measure', fix.item, '--task', id, '--claude-home', fix.home], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${id}: ${r.stderr}`);
    assert.deepEqual(measured(fix.item).reasons, { codexTokens: 'Codex did not audit' });
  }
});

test('late rows: a given reason writes the null for a report another model wrote', (t) => {
  const fix = codexWorld(t, ['T1-codex.md']);
  const r = cli(fix.item, fix.home, '--reason', 'codexTokens=another model wrote the report');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([measured(fix.item).codexTokens, measured(fix.item).reasons], [null, { codexTokens: 'another model wrote the report' }]);
});

test('late rows: an empty or absent audits folder says nothing, one that cannot be read exits 1', (t) => {
  for (const files of [null, []]) {
    const fix = codexWorld(t, files);
    const r = cli(fix.item, fix.home);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(measured(fix.item).reasons, { codexTokens: 'Codex did not audit' });
  }
  const fix = codexWorld(t, null);
  fs.writeFileSync(path.join(fix.item, 'audits'), 'not a folder');
  refused(fix.item, () => cli(fix.item, fix.home), 1, /^measure: ENOTDIR/);
});

test('late rows: with an audit row or a finding by Codex the refusal prints the same record command', (t) => {
  const finding = row('finding', '10:30', { task: 'T1', round: 1, id: 'U1', sources: 'codex:F2', verdict: 'CONFIRMED' });
  for (const rows of [[audit('10:30', 'codex')], [finding]]) {
    const bare = codexWorld(t, null, { rows });
    const err = refused(bare.item, () => cli(bare.item, bare.home), 2, NO_CODEX_REASON);
    assert.deepEqual(commandsIn(err), [codexCommand(bare.item, "'log=<file>'")]);
    assert.ok(!err.includes('another model'), err);

    const logged = codexWorld(t, ['T1-codex.log'], { rows });
    const named = refused(logged.item, () => cli(logged.item, logged.home), 2, NO_CODEX_REASON);
    assert.deepEqual(commandsIn(named), [codexCommand(logged.item, logArg(logged.item, 'T1-codex.log'))]);
  }
});

test('late rows: a folder or file name a shell reads gets no codex command', (t) => {
  const folder = codexWorld(t, ['T1-codex.log'], { name: "it's" });
  const err = refused(folder.item, () => cli(folder.item, folder.home), 2, /^no command is printed, first fix the folder name in '.*it\\x27s/m);
  assert.deepEqual(commandsIn(err), []);

  const file = codexWorld(t, ['T1-codex-$(x).log']);
  const named = refused(file.item, () => cli(file.item, file.home), 2, /^no command is printed, first fix the file name in 'audits\/T1-codex-\\x24\\x28x\\x29\.log', which holds a character a shell reads$/m);
  assert.deepEqual(commandsIn(named), []);
  assert.ok(!named.includes('$('), named);
});

test('late rows: a backfilled audit or correction row never moves the end of the work, and still counts', async (t) => {
  const late = [
    audit('15:00', 'recheck', { round: 2, reported: 3, confirmed: 1 }),
    row('correction', '16:00', { task: 'T1', round: 2 }),
  ].map((r) => ({ ...r, backfilled: 'yes' }));
  const fix = plain(t, { rows: late });
  await measure(fix.item, 'T1', { homes: [fix.home] });
  const got = measured(fix.item);
  assert.deepEqual([got.wallMs, got.rounds, got.reported, got.confirmed], [70 * MIN, 2, 5, 2]);
});

test('late rows: the audit row of a reopened task, written by the printed command, ends its real time', async (t) => {
  const { metricsGaps } = await import('../compliance/compliance.mjs');
  const fix = plain(t);
  // Reopened after the close: the close row stays the first one, so the new audit row says when the work ended.
  const gap = metricsGaps(fix.item, 'T1', { ledger: readLedger(fix.item).rows, tool: metrics, doneRows: 1, reopened: at('12:00') }).find((g) => g.includes(' audit task='));
  const [kind, ...pairs] = gap.slice(gap.indexOf(' audit task=') + 1).replace(/<n>/g, '0').replace(/'/g, '').split(' ');
  const written = record(fix.item, kind, Object.fromEntries(pairs.map((p) => p.split('='))));
  await measure(fix.item, 'T1', { homes: [fix.home] });
  assert.equal(measured(fix.item).wallMs, Date.parse(written.time) - Date.parse(at('09:50')));
});

// Codex files with no codex row, and no tag for the task: none at all, or only a worker's.
test('late rows: a refusal for a missing tag also asks for the codex row the files call for', (t) => {
  const reason = 'for a report another model wrote, give --reason codexTokens=<text>';
  for (const [first, agents] of [
    ['measure: no tagged agent or session for T1', { u1: agent('worker', 'no tag', reply('10:00', { input: 1 })) }],
    ['measure: no tagged validator for T1', { w1: agent('worker', '[T1] build', reply('10:00', { input: 1 })) }],
  ]) {
    const without = plain(t, { agents });
    const rows = [taskRow('09:50'), sessionRow('S1'), audit('10:30', 'validator'), closeRow('11:00')];
    const bare = item(path.join(without.dir, 'bare'), rows);
    const before = printedLines(refused(bare, () => cli(bare, without.home), 2));
    assert.equal(before[0], first);

    const made = item(path.join(without.dir, 'filed'), rows);
    fs.mkdirSync(path.join(made, 'audits'));
    fs.writeFileSync(path.join(made, 'audits', 'T1-codex.log'), 'tokens used\n5\n');
    const lines = printedLines(refused(made, () => cli(made, without.home), 2));
    // The lines of the tag refusal stay as they are, with the codex ones after them.
    const own = lines.slice(0, before.length);
    assert.deepEqual(own, before.map((line) => line.split(slashed(bare)).join(slashed(made))));
    const added = lines.slice(before.length);
    assert.ok(added[0].includes('audits/T1-codex.log'), added.join('\n'));
    assert.deepEqual(added.slice(1), [codexCommand(made, logArg(made, 'T1-codex.log')), reason]);

    // With the codex row there, nothing is added.
    record(made, 'codex', { task: 'T1', round: 1, log: path.join(made, 'audits', 'T1-codex.log') });
    assert.equal(printedLines(refused(made, () => cli(made, without.home), 2)).length, before.length);

    const unreadable = item(path.join(without.dir, 'unreadable'), rows);
    fs.writeFileSync(path.join(unreadable, 'audits'), 'not a folder');
    refused(unreadable, () => cli(unreadable, without.home), 1, /^measure: ENOTDIR/);
  }
});

const NO_CLOSE = /^measure: no close row for T1, /m;
const closeCommand = (made, extra = '') => `node '${slashed(metrics)}' record '${slashed(made)}' close task='T1'${extra}`;
const unclosed = () => [taskRow('09:50'), sessionRow('S1'), audit('10:30', 'validator'), codex('10:31', 1)];

test('true end: measure of a done task with no close row writes nothing and prints both close commands', (t) => {
  const fix = plain(t);
  const made = item(path.join(fix.dir, 'unclosed'), unclosed());
  // A meta file that cannot be parsed is exit 1 once a transcript is read: the close row is looked for before that.
  fs.writeFileSync(fix.agentFile('w1').replace(/\.jsonl$/, '.meta.json'), '{');
  const err = refused(made, () => cli(made, fix.home), 2, NO_CLOSE);
  assert.deepEqual(printedLines(err), [
    'measure: no close row for T1, so nothing says when its work ended: run the first command if it ended now, the second if it ended earlier',
    closeCommand(made),
    closeCommand(made, ' backfilled=yes'),
  ]);
  // The board is judged first.
  const open = item(path.join(fix.dir, 'open'), unclosed(), [['T1 Build', 'pending']]);
  refused(open, () => cli(open, fix.home), 2, /^measure: no done row for T1 on the board$/m);
});

test('true end: each printed close command lets measure run, and only work that ended now gets a real time', async (t) => {
  const fix = plain(t);
  for (const which of [0, 1]) {
    const made = item(path.join(fix.dir, `c${which}`), unclosed());
    const command = commandsIn(refused(made, () => cli(made, fix.home), 2, NO_CLOSE))[which];
    const [kind, ...pairs] = command.split(`'${slashed(made)}' `)[1].replace(/'/g, '').split(' ');
    const close = record(made, kind, Object.fromEntries(pairs.map((p) => p.split('='))));
    await measure(made, 'T1', { homes: [fix.home] });
    const got = measured(made);
    if (which) assert.deepEqual([got.wallMs, got.reasons], [null, { wallMs: 'close row is backfilled' }]);
    else assert.deepEqual([got.wallMs, got.reasons], [Date.parse(close.time) - Date.parse(at('09:50')), {}]);
  }
});

const childCodex = (task, tokens) => ({ ...codex('10:31', tokens), task });
const measureCli = (fix, id) => spawnSync(process.execPath, [metrics, 'measure', fix.item, '--task', id, '--claude-home', fix.home], { encoding: 'utf8' });

test('true end: a Codex report under a child id speaks for the task unless the board has a row for the child', (t) => {
  for (const [id, file, others, speaks] of [
    ['MET2', 'MET2-T18-codex.md', [], true],
    ['MET2', 'MET2-T4r2-codex-r2.md', [['T4r2 Other', 'done']], true],
    ['N49k', 'N49k-p2-codex.md', [['N49k-p2 Next', 'pending']], false],
    ['N49k', 'N49k-p2-codex-r2.md', [['**N49k-p2** Next', 'done']], false],
    ['N49k', 'N49k-p2-codex.md', [], true],
    ['T1', 'T10-codex.md', [], false],
  ]) {
    const fix = codexWorld(t, [file], { id, others });
    const before = ledgerText(fix.item);
    const r = measureCli(fix, id);
    if (speaks) {
      assert.equal(r.status, 2, `${file}: ${r.stderr}`);
      assert.ok(r.stderr.includes(`audits/${file}`), r.stderr);
      assert.equal(ledgerText(fix.item), before);
    } else {
      assert.equal(r.status, 0, `${file}: ${r.stderr}`);
      assert.deepEqual(measured(fix.item).reasons, { codexTokens: 'Codex did not audit' });
    }
  }
});

test('true end: codex rows under a child id count, those of a child with its own board row do not', (t) => {
  const rows = [childCodex('T1-a1', 700), childCodex('T1-b2', 300), childCodex('T1-own', 40), childCodex('T10', 5)];
  const fix = codexWorld(t, ['T1-a1-codex.md'], { rows, others: [['T1-own Next', 'done']] });
  const r = cli(fix.item, fix.home);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([measured(fix.item).codexTokens, measured(fix.item).reasons], [1000, {}]);
});

test('true end: a child belongs to the most specific id the board has', (t) => {
  const others = [['A1-b2 Next', 'done']];
  // A report or a codex row under A1-b2-r2 is of A1-b2, not of A1.
  for (const [files, rows] of [[['A1-b2-r2-codex.md'], []], [null, [childCodex('A1-b2-r2', 300)]]]) {
    const fix = codexWorld(t, files, { id: 'A1', rows, others });
    const r = measureCli(fix, 'A1');
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual([measured(fix.item).codexTokens, measured(fix.item).reasons], [null, { codexTokens: 'Codex did not audit' }]);
  }
  // A1-b2x only starts with the same letters: it is another child of A1.
  const sibling = codexWorld(t, ['A1-b2x-codex.md'], { id: 'A1', others });
  const r = measureCli(sibling, 'A1');
  assert.equal(r.status, 2, r.stderr);
  assert.ok(r.stderr.includes('audits/A1-b2x-codex.md'), r.stderr);
});

test('true end: a Codex audit row or finding under a child id speaks for the task', (t) => {
  const audited = { ...audit('10:30', 'codex'), task: 'T1-a1' };
  const finding = row('finding', '10:30', { task: 'T1-a1', round: 1, id: 'U1', sources: 'codex:F2', verdict: 'CONFIRMED' });
  for (const rows of [[audited], [finding]]) {
    const fix = codexWorld(t, null, { rows });
    const err = refused(fix.item, () => cli(fix.item, fix.home), 2, NO_CODEX_REASON);
    assert.deepEqual(commandsIn(err), [codexCommand(fix.item, "'log=<file>'")]);
    // With a board row of its own, the child's rows speak for it alone.
    const own = codexWorld(t, null, { rows, others: [['T1-a1 Next', 'done']] });
    const r = cli(own.item, own.home);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(measured(own.item).reasons, { codexTokens: 'Codex did not audit' });
  }
});

test('true end: a refusal names at most 20 Codex files and how many more', (t) => {
  const many = (ext, n) => Array.from({ length: n }, (_, i) => `T1-c${String(i).padStart(2, '0')}-codex.${ext}`);
  const fix = codexWorld(t, many('md', 23));
  const err = refused(fix.item, () => cli(fix.item, fix.home), 2, NO_CODEX_REASON);
  assert.ok(printedLines(err).includes(`no codex row for T1; in the item folder: ${many('md', 20).map((n) => `audits/${n}`).join(', ')} and 3 more`), err);
  const logged = codexWorld(t, many('log', 22));
  const named = refused(logged.item, () => cli(logged.item, logged.home), 2, NO_CODEX_REASON);
  assert.deepEqual(commandsIn(named), many('log', 20).map((n) => codexCommand(logged.item, logArg(logged.item, n))));
  assert.ok(printedLines(named).includes('and 2 more log files: record each the same way'), named);
  assert.ok(!named.includes('T1-c20-codex'), named);
});

test('true end: a codex row of a child id written while measuring refuses the measure', async (t) => {
  const fix = plain(t);
  const log = path.join(fix.dir, 'codex.log');
  fs.writeFileSync(log, 'tokens used\n5\n');
  let after;
  const { status, printed } = await measureWhile(t, fix, () => {
    record(fix.item, 'codex', { task: 'T1-a1', round: 1, log });
    after = ledgerText(fix.item);
  });
  assert.equal(status, 2);
  assert.deepEqual(printed, ['measure: the ledger changed while measuring T1: run the command again']);
  assert.equal(ledgerText(fix.item), after);
});

test('true end: a codex row of a child does not hide the unrecorded log of the task itself', (t) => {
  const fix = codexWorld(t, ['T1-codex.log'], { rows: [childCodex('T1-a1', 300)] });
  const err = refused(fix.item, () => cli(fix.item, fix.home), 2);
  assert.ok(err.includes('audits/T1-codex.log'), err);
});

test('true end: only a report whose own id has no codex row is asked for, until its reason is given', (t) => {
  const fix = codexWorld(t, ['T1-a1-codex.md', 'T1-a1-codex.log', 'T1-a2-codex.log'], { rows: [childCodex('T1-a1', 300)] });
  const err = refused(fix.item, () => cli(fix.item, fix.home), 2);
  assert.deepEqual(printedLines(err), [
    'measure: no codex row for T1; in the item folder: audits/T1-a2-codex.log',
    codexCommand(fix.item, logArg(fix.item, 'T1-a2-codex.log')),
    'for a report another model wrote, give --reason codexTokens=<text>',
  ]);
  const r = cli(fix.item, fix.home, '--reason', 'codexTokens=another model wrote it');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(measured(fix.item).codexTokens, 300);
  // With a codex row of its own the task is asked for no file.
  const own = codexWorld(t, ['T1-a2-codex.log'], { rows: [codex('10:31', 5), childCodex('T1-a1', 3)] });
  const recorded = cli(own.item, own.home);
  assert.equal(recorded.status, 0, recorded.stderr);
  assert.equal(measured(own.item).codexTokens, 8);
});

test('true end: a report belongs to the longest board id its name starts with, an id that holds -codex included', (t) => {
  for (const [owner, file] of [['T1-fix-codex-cli', 'T1-fix-codex-cli-codex.md'], ['T1-my-codex-tool2', 'T1-my-codex-tool2-codex-r2.log']]) {
    const fix = codexWorld(t, [file], { others: [[`${owner} Next`, 'done']] });
    const r = cli(fix.item, fix.home);
    assert.equal(r.status, 0, `${file}: ${r.stderr}`);
    assert.deepEqual(measured(fix.item).reasons, { codexTokens: 'Codex did not audit' });
  }
});

test('true end: a child with a dropped board row does not speak for the task', (t) => {
  const fix = codexWorld(t, ['T1-a1-codex.md'], { others: [['T1-a1 Next', 'dropped']] });
  const r = cli(fix.item, fix.home);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(measured(fix.item).reasons, { codexTokens: 'Codex did not audit' });
});

test('true end: audit, finding and correction rows of a child id change no number of the task', async (t) => {
  const own = (r) => ({ ...r, task: 'T1-a1' });
  const fix = plain(t, { rows: [
    own(audit('11:30', 'validator', { round: 7, reported: 9, confirmed: 4 })), own(audit('11:31', 'verifier', { round: 8, reported: 5, confirmed: 5 })),
    own(row('finding', '11:32', { round: 7, id: 'U1', sources: 'validator:F2', verdict: 'CONFIRMED' })), own(row('correction', '11:40', { round: 9 })),
  ] });
  await measure(fix.item, 'T1', { homes: [fix.home] });
  const { reported, confirmed, rounds, wallMs } = measured(fix.item);
  assert.deepEqual({ reported, confirmed, rounds, wallMs }, { reported: 2, confirmed: 1, rounds: 1, wallMs: 70 * MIN });
});

test('true end: a missing close row is named before any Claude home is looked at', (t) => {
  const fix = plain(t);
  const made = item(path.join(fix.dir, 'unclosed'), unclosed());
  const missing = path.join(fix.dir, 'nowhere');
  const err = refused(made, () => cli(made, missing), 2, NO_CLOSE);
  assert.deepEqual(commandsIn(err), [closeCommand(made), closeCommand(made, ' backfilled=yes')]);
  // A closed task still needs its homes.
  refused(fix.item, () => cli(fix.item, missing), 1, /^measure: no projects folder in the Claude home /m);
});

test('true end: on an item with a close gate no close command is printed, the hook writes the row', (t) => {
  const fix = plain(t);
  const made = item(path.join(fix.dir, 'gated'), unclosed());
  fs.writeFileSync(path.join(made, 'metrics', 'close-gate.json'), JSON.stringify({ mode: 'enforce', since: '2026-01-01' }));
  const err = refused(made, () => cli(made, fix.home), 2, NO_CLOSE);
  assert.deepEqual(printedLines(err), [
    'measure: no close row for T1, so nothing says when its work ended: this item has a close gate, so the hook writes the row when the gate refuses nothing; end the turn first, then measure again',
  ]);
});

test('true end: a refusal names at most 20 Codex files in all, the logs first', (t) => {
  const series = (ext, n) => Array.from({ length: n }, (_, i) => `T1-a${String(i).padStart(2, '0')}-codex.${ext}`);
  const reports = series('md', 20);
  const fix = codexWorld(t, [...reports, 'T1-z-codex.log']);
  const err = refused(fix.item, () => cli(fix.item, fix.home), 2, NO_CODEX_REASON);
  assert.deepEqual(printedLines(err).slice(1), [
    `no codex row for T1; in the item folder: ${['T1-z-codex.log', ...reports.slice(0, 19)].map((n) => `audits/${n}`).join(', ')} and 1 more`,
    codexCommand(fix.item, logArg(fix.item, 'T1-z-codex.log')),
    'for a report another model wrote, give --reason codexTokens=<text>',
  ]);
  // Logs left out are counted with the other files left out, once.
  const logs = series('log', 22);
  const mixed = codexWorld(t, [...logs, 'T1-z-codex.md']);
  const named = refused(mixed.item, () => cli(mixed.item, mixed.home), 2, NO_CODEX_REASON);
  assert.deepEqual(commandsIn(named), logs.slice(0, 20).map((n) => codexCommand(mixed.item, logArg(mixed.item, n))));
  assert.deepEqual(printedLines(named).filter((l) => /\band \d+ more\b/.test(l)), ['and 3 more files: record each log among them the same way']);
  assert.ok(!named.includes('T1-z-codex'), named);
});

// A close row can hold an earlier time than the Stop that wrote it, and the finding and audit rows written with it.
test('true end: an audit row the close hook wrote does not move the end of the work', async (t) => {
  const fix = plain(t, { rows: [{ ...audit('15:00', 'recheck', { round: 2 }), by: 'close' }] });
  await measure(fix.item, 'T1', { homes: [fix.home] });
  assert.equal(measured(fix.item).wallMs, 70 * MIN);
});
