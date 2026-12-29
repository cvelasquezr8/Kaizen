import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { record, recordMany, readLedger, parseCodexLog, main, estimateVsActual, actualWallMs, errorPct } from './ledger.mjs';
import { instructionHash } from './instructions.mjs';
import { recordInItem } from '../../hooks/lib/item-ledger.mjs';

const script = fileURLToPath(new URL('./ledger.mjs', import.meta.url));
const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-ledger-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const ledgerFile = (item) => path.join(item, 'metrics', 'ledger.jsonl');
const lines = (item) => fs.readFileSync(ledgerFile(item), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const refused = (fn) => assert.throws(fn, (e) => e.code === 'REFUSED' && !/\n/.test(e.message) && e.message.length > 0);
const codexLog = (extra = []) => ['model: gpt-synth-1', 'workdir: x', 'tokens used', '134,333', 'done', ...extra].join('\n');
const AUDIT = { task: 'T3', round: 1, auditor: 'validator', reported: 4, unique: 3, confirmed: 2, refuted: 1, unproven: 0 };

test('session row is appended with kind, ISO time and id; the folder is created on first record', (t) => {
  const item = scratch(t);
  assert.equal(fs.existsSync(path.join(item, 'metrics')), false);
  const row = record(item, 'session', { id: 'sess-1', note: 'main thread' });
  assert.equal(row.kind, 'session');
  assert.equal(row.id, 'sess-1');
  assert.equal(row.note, 'main thread');
  assert.match(row.time, /^\d{4}-\d\d-\d\dT\d\d[:]\d\d[:]\d\d(\.\d+)?Z$/);
  assert.deepEqual(lines(item), [row]);
});

test('session id and note stay strings even when they look numeric (CLI)', (t) => {
  const item = scratch(t);
  assert.equal(main([item, 'session', 'id=123', 'note=42']), 0);
  const [row] = lines(item);
  assert.equal(row.id, '123');
  assert.equal(row.note, '42');
});

test('tag row stores agent, task and round; CLI integers become numbers', (t) => {
  const item = scratch(t);
  assert.equal(main([item, 'tag', 'agent=a1b2', 'task=T3', 'round=2']), 0);
  const [row] = lines(item);
  assert.equal(row.kind, 'tag');
  assert.equal(row.agent, 'a1b2');
  assert.equal(row.task, 'T3');
  assert.equal(row.round, 2);
});

test('audit row keeps the counts as numbers, auditor as a string, optional found_confirmed', (t) => {
  const item = scratch(t);
  assert.equal(main([item, 'audit', 'task=T3', 'round=1', 'auditor=validator', 'reported=4', 'unique=3', 'confirmed=2', 'refuted=1', 'unproven=0', 'found_confirmed=2']), 0);
  const [row] = lines(item);
  assert.deepEqual({ ...row, time: undefined }, { kind: 'audit', time: undefined, ...AUDIT, found_confirmed: 2 });
  record(item, 'audit', { ...AUDIT, auditor: 'verifier' });
  assert.equal('found_confirmed' in lines(item)[1], false);
});

test('codex row reads the log and stores tokens, model and account next to the log path', (t) => {
  const item = scratch(t);
  const log = path.join(item, 'codex.log');
  fs.writeFileSync(log, codexLog(['CODEX-AUDIT: account=default']));
  const row = record(item, 'codex', { task: 'T3', round: 1, log });
  assert.equal(row.tokens, 134333);
  assert.equal(row.model, 'gpt-synth-1');
  assert.equal(row.account, 'default');
  assert.equal(row.log, log);
  assert.deepEqual(lines(item), [row]);
});

test('codex log with tokens used / 134,333 parses to 134333; last pair, first model, last account', () => {
  assert.deepEqual(parseCodexLog(codexLog(['CODEX-AUDIT: account=default'])), { tokens: 134333, model: 'gpt-synth-1', account: 'default' });
  const multi = ['model: first', 'tokens used', '1,000', 'model: second', 'codex-audit: account=one', 'tokens used', '2000', 'Codex-Audit: account=two'].join('\r\n');
  assert.deepEqual(parseCodexLog(multi), { tokens: 2000, model: 'first', account: 'two' });
  assert.deepEqual(parseCodexLog('nothing here'), { tokens: null, model: null, account: null });
});

test('codex refused when the log is unreadable or has no tokens; nothing is written', (t) => {
  const item = scratch(t);
  const empty = path.join(item, 'empty.log');
  fs.writeFileSync(empty, 'model: x\ntokens used\nmany\n');
  refused(() => record(item, 'codex', { task: 'T3', round: 1, log: path.join(item, 'nope.log') }));
  refused(() => record(item, 'codex', { task: 'T3', round: 1, log: empty }));
  assert.equal(fs.existsSync(ledgerFile(item)), false);
});

test('tdd row stores red and green as yes/no and tests_added as a number', (t) => {
  const item = scratch(t);
  assert.equal(main([item, 'tdd', 'task=T3', 'red=yes', 'green=yes', 'tests_added=12']), 0);
  const [row] = lines(item);
  assert.equal(row.red, 'yes');
  assert.equal(row.green, 'yes');
  assert.equal(row.tests_added, 12);
  refused(() => record(item, 'tdd', { task: 'T3', red: 'maybe', green: 'yes', tests_added: 1 }));
  refused(() => record(item, 'tdd', { task: 'T3', red: 'yes', green: 'no', tests_added: -1 }));
});

test('correction row needs a round of 2 or more', (t) => {
  const item = scratch(t);
  assert.equal(main([item, 'correction', 'task=T3', 'round=2']), 0);
  assert.equal(lines(item)[0].round, 2);
  refused(() => record(item, 'correction', { task: 'T3', round: 1 }));
});

test('escaped row keeps the note as free text', (t) => {
  const item = scratch(t);
  const row = record(item, 'escaped', { task: 'T3', note: 'null id crashed later = bad' });
  assert.equal(row.note, 'null id crashed later = bad');
  assert.equal(main([item, 'escaped', 'task=T3', 'note=a=b c']), 0);
  assert.equal(lines(item)[1].note, 'a=b c');
});

test('unknown kind is refused with exit 2, one stderr line, and no folder', (t) => {
  const item = scratch(t);
  const r = run(item, 'bogus', 'id=1');
  assert.equal(r.status, 2);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr.trimEnd().split(/\r?\n/).length, 1);
  assert.match(r.stderr, /bogus/);
  assert.equal(fs.existsSync(path.join(item, 'metrics')), false);
});

test('no judge kind: hidden scores are refused and never enter the ledger', (t) => {
  const item = scratch(t);
  record(item, 'session', { id: 's1' });
  const before = fs.readFileSync(ledgerFile(item));
  assert.equal(main([item, 'judge', 'task=T3', 'score=80']), 2);
  refused(() => record(item, 'judge', { task: 'T3', score: 80 }));
  assert.deepEqual(fs.readFileSync(ledgerFile(item)), before);
});

test('missing field is refused for every kind, naming the field', (t) => {
  const item = scratch(t);
  const full = {
    session: { id: 's' },
    tag: { agent: 'a1', task: 'T3', round: 1 },
    audit: AUDIT,
    codex: { task: 'T3', round: 1, log: 'x' },
    tdd: { task: 'T3', red: 'yes', green: 'yes', tests_added: 1 },
    correction: { task: 'T3', round: 2 },
    escaped: { task: 'T3', note: 'n' },
  };
  for (const [kind, fields] of Object.entries(full)) {
    for (const key of Object.keys(fields)) {
      const { [key]: _drop, ...rest } = fields;
      assert.throws(() => record(item, kind, rest), (e) => e.code === 'REFUSED' && e.message.includes(key), `${kind} without ${key}`);
    }
  }
  assert.throws(() => record(item, 'session', { id: '' }), (e) => e.code === 'REFUSED' && e.message.includes('id'));
  assert.equal(fs.existsSync(ledgerFile(item)), false);
});

test('unknown field is refused, including the row-owned ones (kind, time, tokens)', (t) => {
  const item = scratch(t);
  refused(() => record(item, 'session', { id: 's', extra: 'x' }));
  refused(() => record(item, 'session', { id: 's', time: '2020-01-01T00:00:00Z' }));
  refused(() => record(item, 'session', { id: 's', kind: 'tag' }));
  const log = path.join(item, 'c.log');
  fs.writeFileSync(log, codexLog());
  refused(() => record(item, 'codex', { task: 'T3', round: 1, log, tokens: 1 }));
  assert.equal(main([item, 'session', 'id=s', '__proto__=x']), 2);
  assert.equal(fs.existsSync(ledgerFile(item)), false);
});

test('bad number is refused: negative, decimal, text, zero round, mixed text', (t) => {
  const item = scratch(t);
  for (const reported of [-1, 1.5, 'abc', '1e3', '', '07x', Number.NaN]) refused(() => record(item, 'audit', { ...AUDIT, reported }));
  for (const round of [0, '0', 'x', 1.5, -2]) refused(() => record(item, 'tag', { agent: 'a1', task: 'T3', round }));
  assert.equal(main([item, 'audit', 'task=T3', 'round=1', 'auditor=v', 'reported=-1', 'unique=0', 'confirmed=0', 'refuted=0', 'unproven=0']), 2);
  assert.equal(fs.existsSync(ledgerFile(item)), false);
});

test('bad task, agent and argument format are refused', (t) => {
  const item = scratch(t);
  for (const task of ['', '-x', '../T3', 'T 3', 'T3/r1', '.T3']) refused(() => record(item, 'escaped', { task, note: 'n' }));
  for (const agent of ['', 'a b', 'a.b', 'a/b']) refused(() => record(item, 'tag', { agent, task: 'T3', round: 1 }));
  record(item, 'escaped', { task: 'T3.a_b-1', note: 'ok' });
  assert.equal(main([item, 'escaped', 'task=T3', 'novalue']), 2);
  assert.equal(main([item, 'escaped', 'task=T3', 'task=T4', 'note=x']), 2);
  assert.equal(lines(item).length, 1);
});

test('record accepts numbers and numeric strings the same way', (t) => {
  const item = scratch(t);
  const a = record(item, 'tag', { agent: 'a1', task: 'T3', round: 2 });
  const b = record(item, 'tag', { agent: 'a1', task: 'T3', round: '2' });
  assert.deepEqual({ ...a, time: 0 }, { ...b, time: 0 });
});

test('every refusal keeps the ledger byte-identical and creates no folder when there was none', (t) => {
  const item = scratch(t);
  const fresh = scratch(t);
  const bad = [['bogus', {}], ['session', {}], ['tag', { agent: 'a', task: 'T', round: 0 }], ['audit', { ...AUDIT, x: 1 }], ['escaped', { task: '!', note: 'n' }]];
  for (const [kind, fields] of bad) refused(() => record(fresh, kind, fields));
  assert.equal(fs.existsSync(path.join(fresh, 'metrics')), false);
  record(item, 'session', { id: 's1' });
  const before = fs.readFileSync(ledgerFile(item));
  for (const [kind, fields] of bad) refused(() => record(item, kind, fields));
  assert.deepEqual(fs.readFileSync(ledgerFile(item)), before);
});

test('records only append: earlier lines are never rewritten', (t) => {
  const item = scratch(t);
  record(item, 'session', { id: 's1' });
  const first = fs.readFileSync(ledgerFile(item), 'utf8');
  record(item, 'session', { id: 's2' });
  const all = fs.readFileSync(ledgerFile(item), 'utf8');
  assert.ok(all.startsWith(first));
  assert.equal(all.split('\n').filter(Boolean).length, 2);
});

test('an append after a ledger without a final newline keeps both rows', (t) => {
  const item = scratch(t);
  const first = record(item, 'session', { id: 's1' });
  fs.writeFileSync(ledgerFile(item), JSON.stringify(first));
  record(item, 'session', { id: 's2' });
  const read = readLedger(item);
  assert.deepEqual(read.errors, []);
  assert.deepEqual(read.rows.map((r) => r.id), ['s1', 's2']);
});

test('readLedger lists a bad line with its number and keeps reading; a missing ledger is empty', (t) => {
  const item = scratch(t);
  assert.deepEqual(readLedger(item), { rows: [], errors: [] });
  record(item, 'session', { id: 's1' });
  const good = fs.readFileSync(ledgerFile(item), 'utf8');
  const junk = ['not json', '{"kind":"judge","time":"2020-01-01T00:00:00Z","score":1}', '{"kind":"tag","time":"2020-01-01T00:00:00Z","agent":"a","task":"T3","round":"x"}', '[1]', ''].join('\n');
  fs.writeFileSync(ledgerFile(item), good + junk + '\n' + good.replace('s1', 's2'));
  record(item, 'codex', { task: 'T3', round: 1, log: (() => { const l = path.join(item, 'c.log'); fs.writeFileSync(l, codexLog()); return l; })() });
  const { rows, errors } = readLedger(item);
  assert.deepEqual(rows.map((r) => r.kind), ['session', 'session', 'codex']);
  assert.deepEqual(errors.map((e) => e.line), [2, 3, 4, 5]);
  assert.ok(errors.every((e) => typeof e.message === 'string' && e.message));
});

test('usage error (too few arguments) exits 2 with one stderr line', (t) => {
  const item = scratch(t);
  assert.equal(main([]), 2);
  assert.equal(main([item]), 2);
  const r = run(item);
  assert.equal(r.status, 2);
  assert.equal(r.stderr.trimEnd().split(/\r?\n/).length, 1);
});

test('CLI run as a script records and exits 0', (t) => {
  const item = scratch(t);
  const r = run(item, 'tag', 'agent=a9', 'task=T4', 'round=1');
  assert.equal(r.status, 0);
  assert.equal(lines(item)[0].agent, 'a9');
});

test('U2 a BOM on the first ledger line does not turn the row into an error', (t) => {
  const item = scratch(t);
  record(item, 'session', { id: 'sess-1' });
  record(item, 'session', { id: 'sess-2' });
  const f = ledgerFile(item);
  fs.writeFileSync(f, '\uFEFF' + fs.readFileSync(f, 'utf8'));
  const r = readLedger(item);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.rows.map((x) => x.id), ['sess-1', 'sess-2']);
});

test('U5 codex tokens go through the integer check: unsafe or huge counts are refused and nothing is written', (t) => {
  const item = scratch(t);
  const bad = [
    ['tokens used', '9007199254740993'].join('\n'),
    ['tokens used', '9'.repeat(400)].join('\n'),
    ['codex-audit: tokens=9007199254740993'].join('\n'),
    ['codex-audit: tokens=' + '9'.repeat(400)].join('\n'),
  ];
  bad.forEach((text, i) => {
    const log = path.join(item, `bad-${i}.log`);
    fs.writeFileSync(log, text);
    refused(() => record(item, 'codex', { task: 'T3', round: 1, log }));
  });
  assert.equal(fs.existsSync(ledgerFile(item)), false);
});

test('U9 the codex-audit tokens line wins over quoted or glued "tokens used" pairs in the echoed message', (t) => {
  const log = [
    'model: gpt-synth-1',
    '## Key Learnings:',
    '',
    '```text',
    'tokens used',
    '9007199254740993',
    '```',
    '2. Unknown costs must remain unavailable.',
    'tokens used',
    '103,132## Verdict: FAIL',
    '',
    '**Reproduce:** Supply:',
    '',
    'tokens used',
    '9007199254740993',
    '',
    'codex-audit: account=default',
    'codex-audit: tokens=103132',
  ].join('\n');
  assert.deepEqual(parseCodexLog(log), { tokens: 103132, model: 'gpt-synth-1', account: 'default' });
  assert.equal(parseCodexLog(log.replace(/\ncodex-audit: tokens=103132$/, '')).tokens, 9007199254740992, 'old logs keep the last-pair rule');
  assert.equal(parseCodexLog('tokens used\n103,132## Verdict: FAIL\n').tokens, 103132);
  assert.equal(parseCodexLog('codex-audit: tokens=5\ncodex-audit: tokens=7\ntokens used\n9\n').tokens, 7);
  assert.equal(parseCodexLog('codex-audit: tokens=many\n').tokens, null);
  const file = path.join(scratch(t), 'codex.log');
  fs.writeFileSync(file, log);
  const item = scratch(t);
  assert.equal(record(item, 'codex', { task: 'T3', round: 1, log: file }).tokens, 103132);
});

const EST = { activeMs: 1000, wallMs: 5000, tokens: 200000, costUsd: 1.5 };

test('task row stores type and estimate', (t) => {
  const item = scratch(t);
  const row = record(item, 'task', { task: 'T1', type: 'bugfix', estimate: EST });
  assert.equal(row.kind, 'task');
  assert.equal(row.type, 'bugfix');
  assert.deepEqual(row.estimate, EST);
  assert.deepEqual(lines(item), [row]);
  assert.equal(main([item, 'task', 'task=T2', 'type=product feature', `estimate=${JSON.stringify({ ...EST, activeMs: null, wallMs: null })}`]), 0);
  assert.equal(lines(item)[1].type, 'product feature');
  assert.deepEqual(lines(item)[1].estimate, { ...EST, activeMs: null, wallMs: null });
  assert.equal(main([item, 'task', 'task=T3', 'type=other']), 0);
  assert.equal('estimate' in lines(item)[2], false);
  const r = run(item, 'task', 'task=T4', 'type=guard/hook');
  assert.equal(r.status, 0);
  for (const type of ['guard/hook', 'tool', 'doc/method', 'migration', 'product feature', 'bugfix', 'other']) {
    assert.equal(main([scratch(t), 'task', 'task=T9', `type=${type}`]), 0, type);
  }
});

test('unknown type refused exit 2 no append', (t) => {
  const item = scratch(t);
  record(item, 'session', { id: 's1' });
  const before = fs.readFileSync(ledgerFile(item));
  for (const type of ['feature', 'Bugfix', '', 'product  feature']) refused(() => record(item, 'task', { task: 'T1', type }));
  refused(() => record(item, 'task', { task: 'T1' }));
  assert.equal(main([item, 'task', 'task=T1', 'type=chore']), 2);
  assert.equal(run(item, 'task', 'task=T1', 'type=chore').status, 2);
  assert.deepEqual(fs.readFileSync(ledgerFile(item)), before);
  assert.equal(record(item, 'task', { task: 'T1', type: 'bugfix' }).type, 'bugfix');
});

test('second task row refused', (t) => {
  const item = scratch(t);
  record(item, 'task', { task: 'T1', type: 'tool' });
  const before = fs.readFileSync(ledgerFile(item));
  refused(() => record(item, 'task', { task: 'T1', type: 'bugfix' }));
  assert.equal(main([item, 'task', 'task=T1', 'type=tool']), 2);
  assert.deepEqual(fs.readFileSync(ledgerFile(item)), before);
  record(item, 'task', { task: 'T2', type: 'tool' });
  assert.equal(lines(item).length, 2);
});

test('second close refused', (t) => {
  const item = scratch(t);
  record(item, 'close', { task: 'T1' });
  const before = fs.readFileSync(ledgerFile(item));
  refused(() => record(item, 'close', { task: 'T1' }));
  assert.equal(main([item, 'close', 'task=T1']), 2);
  assert.deepEqual(fs.readFileSync(ledgerFile(item)), before);
  record(item, 'close', { task: 'T2' });
  record(item, 'task', { task: 'T1', type: 'tool' });
  assert.equal(lines(item).length, 3);
});

test('second session id refused', (t) => {
  const item = scratch(t);
  record(item, 'session', { id: 's1' });
  const before = fs.readFileSync(ledgerFile(item));
  refused(() => record(item, 'session', { id: 's1', note: 'again' }));
  assert.equal(main([item, 'session', 'id=s1']), 2);
  assert.deepEqual(fs.readFileSync(ledgerFile(item)), before);
  record(item, 'session', { id: 's2' });
  assert.equal(lines(item).length, 2);
});

test('backfilled accepted on session/tag/task/close', (t) => {
  const item = scratch(t);
  record(item, 'session', { id: 's1', backfilled: 'yes' });
  record(item, 'tag', { agent: 'a1', task: 'T1', round: 1, backfilled: 'yes' });
  record(item, 'task', { task: 'T1', type: 'tool', backfilled: 'yes' });
  assert.equal(main([item, 'close', 'task=T1', 'backfilled=yes']), 0);
  assert.deepEqual(lines(item).map((r) => r.backfilled), ['yes', 'yes', 'yes', 'yes']);
  const other = scratch(t);
  record(other, 'task', { task: 'T1', type: 'tool' });
  assert.equal('backfilled' in lines(other)[0], false);
  for (const backfilled of ['no', 'true', '', 1]) refused(() => record(other, 'close', { task: 'T1', backfilled }));
  assert.equal(lines(other).length, 1);
});

test('estimate with a missing or negative field refused', (t) => {
  const item = scratch(t);
  const bad = [
    { activeMs: 1, wallMs: 1, tokens: 1 },
    { ...EST, costUsd: -1 },
    { ...EST, tokens: -1 },
    { ...EST, tokens: 'x' },
    { ...EST, costUsd: 'x' },
    { ...EST, wallMs: 'x' },
    { ...EST, activeMs: Infinity },
    { ...EST, extra: 1 },
    [1, 2, 3, 4],
    null,
    {},
  ];
  for (const estimate of bad) refused(() => record(item, 'task', { task: 'T1', type: 'tool', estimate }));
  for (const estimate of ['not json', '[1]', '{"activeMs":1,"wallMs":1,"tokens":1}', '{"activeMs":1,"wallMs":1,"tokens":1,"costUsd":-1}', 'null', '']) {
    assert.equal(main([item, 'task', 'task=T1', 'type=tool', `estimate=${estimate}`]), 2, estimate);
  }
  assert.equal(fs.existsSync(ledgerFile(item)), false);
  assert.deepEqual(record(item, 'task', { task: 'T1', type: 'tool', estimate: JSON.stringify(EST) }).estimate, EST);
});

test('readLedger reads task and close rows', (t) => {
  const item = scratch(t);
  record(item, 'task', { task: 'T1', type: 'bugfix', estimate: EST, backfilled: 'yes' });
  record(item, 'close', { task: 'T1', backfilled: 'yes' });
  record(item, 'session', { id: 's1', backfilled: 'yes' });
  const { rows, errors } = readLedger(item);
  assert.deepEqual(errors, []);
  assert.deepEqual(rows.map((r) => r.kind), ['task', 'close', 'session']);
  assert.deepEqual(rows[0].estimate, EST);
  assert.equal(rows[0].type, 'bugfix');
  assert.equal(rows[1].backfilled, 'yes');
});

const metricsScript = fileURLToPath(new URL('./metrics.mjs', import.meta.url));

test('concurrent duplicate session writes keep one row', async (t) => {
  const dir = scratch(t);
  const barrier = path.join(dir, 'barrier.mjs');
  // Every process spins here until the shared start time, so the writes begin together.
  fs.writeFileSync(barrier, 'while (Date.now() < Number(process.env.START_AT));\n');
  for (let trial = 0; trial < 3; trial++) {
    const item = path.join(dir, 'item' + trial);
    const startAt = String(Date.now() + 1500);
    const codes = await Promise.all(Array.from({ length: 8 }, () => new Promise((resolve) => {
      const p = spawn(process.execPath, ['--import', pathToFileURL(barrier).href, metricsScript, 'record', item, 'session', 'id=s1'], { env: { ...process.env, START_AT: startAt }, stdio: 'ignore' });
      p.on('close', resolve);
    })));
    assert.equal(lines(item).filter((r) => r.kind === 'session' && r.id === 's1').length, 1, 'trial ' + trial);
    assert.deepEqual(codes.slice().sort(), [0, 2, 2, 2, 2, 2, 2, 2], 'trial ' + trial);
    assert.equal(fs.existsSync(path.join(item, 'metrics', 'ledger.lock')), false);
  }
});

test('a stale lock older than 10 s is removed', (t) => {
  const item = scratch(t);
  const lock = path.join(item, 'metrics', 'ledger.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, '');
  const old = new Date(Date.now() - 20000);
  fs.utimesSync(lock, old, old);
  record(item, 'session', { id: 's1' });
  assert.equal(lines(item).length, 1);
  assert.equal(fs.existsSync(lock), false);
});

test('lock left after a refused write is removed (no ledger.lock remains)', (t) => {
  const item = scratch(t);
  record(item, 'session', { id: 's1' });
  refused(() => record(item, 'session', { id: 's1' }));
  assert.equal(fs.existsSync(path.join(item, 'metrics', 'ledger.lock')), false);
});

test('a fresh lock held by someone else refuses the write with exit 2 and is left alone', (t) => {
  const item = scratch(t);
  const lock = path.join(item, 'metrics', 'ledger.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, '');
  const r = run(item, 'session', 'id=s1');
  assert.equal(r.status, 2);
  assert.equal(r.stderr.trim(), 'ledger: ledger is busy, try again');
  assert.equal(fs.existsSync(lock), true);
  assert.equal(fs.existsSync(ledgerFile(item)), false);
});

test('estimate NaN, 1e999 and string numbers refused through the CLI', (t) => {
  const item = scratch(t);
  for (const estimate of ['{"activeMs":NaN,"wallMs":1,"tokens":1,"costUsd":1}', '{"activeMs":1,"wallMs":1,"tokens":1e999,"costUsd":1}', '{"activeMs":1,"wallMs":1,"tokens":1,"costUsd":1e999}', '{"activeMs":"1","wallMs":1,"tokens":1,"costUsd":1}', '{"activeMs":1,"wallMs":1,"tokens":"1","costUsd":"1"}']) {
    assert.equal(main([item, 'task', 'task=T1', 'type=tool', 'estimate=' + estimate]), 2, estimate);
  }
  assert.equal(fs.existsSync(ledgerFile(item)), false);
});

test('estimate tokens must be an integer, costUsd may be decimal', (t) => {
  const item = scratch(t);
  refused(() => record(item, 'task', { task: 'T1', type: 'tool', estimate: { ...EST, tokens: 1.5 } }));
  assert.equal(record(item, 'task', { task: 'T1', type: 'tool', estimate: { ...EST, tokens: 0, costUsd: 0.25 } }).estimate.costUsd, 0.25);
});

test('duplicate tag rows are still accepted', (t) => {
  const item = scratch(t);
  assert.equal(main([item, 'tag', 'agent=a1', 'task=T1', 'round=1']), 0);
  assert.equal(main([item, 'tag', 'agent=a1', 'task=T1', 'round=1']), 0);
  assert.equal(lines(item).length, 2);
});

test('type=product feature works through the CLI', (t) => {
  const item = scratch(t);
  assert.equal(main([item, 'task', 'task=T1', 'type=product feature']), 0);
  assert.equal(lines(item)[0].type, 'product feature');
});

const refusedFinding = (fn) => assert.throws(fn, (e) => e.code === 'REFUSED' && !/unknown kind/.test(e.message));
const FINDING = { task: 'T3', round: 1, id: 'U1', sources: 'validator:V-F1,codex:C-F1', verdict: 'CONFIRMED' };

test('finding row stores its fields as given, with optional outcome and where, and keeps earlier rows on update', (t) => {
  const item = scratch(t);
  const row = record(item, 'finding', { ...FINDING, outcome: 'RESOLVED', where: 'src/a.mjs:10' });
  assert.equal(row.kind, 'finding');
  assert.deepEqual({ ...row, time: undefined }, { kind: 'finding', time: undefined, ...FINDING, outcome: 'RESOLVED', where: 'src/a.mjs:10' });
  record(item, 'finding', { ...FINDING, outcome: 'OPEN' });
  assert.deepEqual(lines(item).map((r) => r.outcome), ['RESOLVED', 'OPEN']);
  assert.equal(readLedger(item).errors.length, 0);
  assert.equal(readLedger(item).rows.length, 2);
});

test('finding row through the CLI turns round into a number and keeps ids and sources as text', (t) => {
  const item = scratch(t);
  assert.equal(main([item, 'finding', 'task=T3', 'round=1', 'id=1', 'sources=validator:2,codex:3', 'verdict=REFUTED', 'outcome=INTENTIONAL']), 0);
  const [row] = lines(item);
  assert.equal(row.round, 1);
  assert.equal(row.id, '1');
  assert.equal(row.sources, 'validator:2,codex:3');
});

test('finding refuses a bad verdict, a bad outcome, a bad id and a round below 1', (t) => {
  const item = scratch(t);
  record(item, 'session', { id: 's1' });
  const before = fs.readFileSync(ledgerFile(item), 'utf8');
  for (const bad of [{ verdict: 'MAYBE' }, { verdict: 'confirmed' }, { outcome: 'FIXED' }, { id: '-U1' }, { id: 'U 1' }, { round: 0 }, { task: 'bad task' }, { where: '' }]) {
    refusedFinding(() => record(item, 'finding', { ...FINDING, ...bad }));
  }
  assert.equal(fs.readFileSync(ledgerFile(item), 'utf8'), before);
});

test('finding refuses a bad source entry, an empty sources list and a space in sources', (t) => {
  const item = scratch(t);
  record(item, 'session', { id: 's1' });
  const before = fs.readFileSync(ledgerFile(item), 'utf8');
  for (const sources of ['', 'validator', 'validator:', ':V-F1', 'validator:V-F1,', ',validator:V-F1', 'validator:V-F1,,codex:C-F1', 'validator: V-F1', 'validator:V-F1, codex:C-F1', 'val idator:V-F1', 'a:b:c', 'validator:-x']) {
    refusedFinding(() => record(item, 'finding', { ...FINDING, sources }));
  }
  assert.equal(fs.readFileSync(ledgerFile(item), 'utf8'), before);
});

test('finding refuses a missing required field', (t) => {
  const item = scratch(t);
  record(item, 'session', { id: 's1' });
  const before = fs.readFileSync(ledgerFile(item), 'utf8');
  for (const k of Object.keys(FINDING)) {
    const { [k]: _gone, ...rest } = FINDING;
    refusedFinding(() => record(item, 'finding', rest));
  }
  refusedFinding(() => record(item, 'finding', { ...FINDING, extra: 'x' }));
  assert.equal(fs.readFileSync(ledgerFile(item), 'utf8'), before);
});

test('finding outcome RESOLVED or OPEN needs verdict CONFIRMED; the other outcomes take any verdict', (t) => {
  const item = scratch(t);
  record(item, 'session', { id: 's1' });
  const before = fs.readFileSync(ledgerFile(item), 'utf8');
  for (const verdict of ['REFUTED', 'UNPROVEN', 'UNVERIFIED']) {
    for (const outcome of ['RESOLVED', 'OPEN']) refusedFinding(() => record(item, 'finding', { ...FINDING, verdict, outcome }));
  }
  assert.equal(fs.readFileSync(ledgerFile(item), 'utf8'), before);
  for (const outcome of ['PARKED', 'INTENTIONAL', 'IRRELEVANT']) record(item, 'finding', { ...FINDING, id: outcome, verdict: 'UNVERIFIED', outcome });
  for (const outcome of ['RESOLVED', 'OPEN', 'PARKED']) record(item, 'finding', { ...FINDING, id: `C-${outcome}`, outcome });
  assert.equal(readLedger(item).errors.length, 0);
  assert.equal(lines(item).length, 7);
});

test('finding sealed: once the task and round has an audit row, a new id or changed sources or verdict is refused', (t) => {
  const item = scratch(t);
  record(item, 'finding', FINDING);
  record(item, 'audit', AUDIT);
  const before = fs.readFileSync(ledgerFile(item), 'utf8');
  refusedFinding(() => record(item, 'finding', { ...FINDING, id: 'U2' }));
  refusedFinding(() => record(item, 'finding', { ...FINDING, sources: 'validator:V-F1' }));
  refusedFinding(() => record(item, 'finding', { ...FINDING, verdict: 'REFUTED' }));
  assert.equal(fs.readFileSync(ledgerFile(item), 'utf8'), before);
  const r = run(item, 'finding', 'task=T3', 'round=1', 'id=U2', 'sources=validator:V-F2', 'verdict=CONFIRMED');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /sealed/);
  assert.equal(fs.readFileSync(ledgerFile(item), 'utf8'), before);
});

test('finding sealed: an update that changes only outcome or where is accepted', (t) => {
  const item = scratch(t);
  record(item, 'finding', FINDING);
  record(item, 'audit', AUDIT);
  record(item, 'finding', { ...FINDING, outcome: 'RESOLVED', where: 'x.mjs:1' });
  record(item, 'finding', { ...FINDING, outcome: 'OPEN' });
  assert.deepEqual(lines(item).filter((r) => r.kind === 'finding').map((r) => r.outcome), [undefined, 'RESOLVED', 'OPEN']);
});

test('finding seal looks only at the same task and round: another round or task stays open to new findings', (t) => {
  const item = scratch(t);
  record(item, 'audit', AUDIT);
  record(item, 'finding', { ...FINDING, round: 2 });
  record(item, 'finding', { ...FINDING, task: 'T2' });
  assert.equal(lines(item).filter((r) => r.kind === 'finding').length, 2);
});

test('finding rows leave the other kinds alone and an unknown kind is still an error', (t) => {
  const item = scratch(t);
  record(item, 'finding', FINDING);
  record(item, 'audit', AUDIT);
  record(item, 'session', { id: 's1' });
  refused(() => record(item, 'findings', FINDING));
  fs.appendFileSync(ledgerFile(item), JSON.stringify({ kind: 'bogus', time: '2026-01-01T00:00:00Z' }) + '\n');
  const { rows, errors } = readLedger(item);
  assert.deepEqual(rows.map((r) => r.kind), ['finding', 'audit', 'session']);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /unknown kind: bogus/);
});

const failReads = (t, file, { after = 0 } = {}) => {
  const orig = fs.readFileSync;
  let seen = 0;
  t.mock.method(fs, 'readFileSync', (f, ...a) => {
    if (String(f) === file && seen++ >= after) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    return orig(f, ...a);
  });
};

test('finding seal refuses a new finding when the ledger cannot be read, ledger unchanged', (t) => {
  const item = scratch(t);
  record(item, 'finding', FINDING);
  record(item, 'audit', AUDIT);
  const before = fs.readFileSync(ledgerFile(item));
  failReads(t, ledgerFile(item));
  assert.throws(() => record(item, 'finding', { ...FINDING, id: 'U2', sources: 'validator:V-F2' }), (e) => e.code === 'REFUSED' && /unreadable/.test(e.message));
  t.mock.restoreAll();
  assert.deepEqual(fs.readFileSync(ledgerFile(item)), before);
});

test('finding readLedger strict mode throws on a read error but not on a missing ledger; the default stays empty', (t) => {
  const item = scratch(t);
  assert.deepEqual(readLedger(item, { strict: true }), { rows: [], errors: [] });
  record(item, 'session', { id: 's1' });
  failReads(t, ledgerFile(item));
  assert.throws(() => readLedger(item, { strict: true }), (e) => e.code === 'UNREADABLE');
  assert.deepEqual(readLedger(item), { rows: [], errors: [] });
});

const LAUNCH = { task: 'T3', round: 1, role: 'worker' };
const QUOTA = { source: 'claude', window: '5h', used: 95, read_at: '2026-12-16T09:00:00Z' };
const ESCALATION = { task: 'T3', event: 'stalled', to: 'hub' };
const refusedRun = (fn) => assert.throws(fn, (e) => e.code === 'REFUSED' && !/unknown kind/.test(e.message));
const unchanged = (item, fn) => {
  const before = fs.readFileSync(ledgerFile(item), 'utf8');
  fn();
  assert.equal(fs.readFileSync(ledgerFile(item), 'utf8'), before);
};

test('launch row stores task, round and role, with optional event, owner and note; the CLI turns round into a number', (t) => {
  const item = scratch(t);
  const row = record(item, 'launch', { ...LAUNCH, event: 'stalled', owner: 'no', note: 'second try' });
  assert.deepEqual({ ...row, time: undefined }, { kind: 'launch', time: undefined, ...LAUNCH, event: 'stalled', owner: 'no', note: 'second try' });
  assert.equal(main([item, 'launch', 'task=T4', 'round=2', 'role=codex']), 0);
  assert.deepEqual({ ...lines(item)[1], time: undefined }, { kind: 'launch', time: undefined, task: 'T4', round: 2, role: 'codex' });
  assert.deepEqual(readLedger(item).errors, []);
});

test('launch refuses a missing role, a role with a space, round 0, an unknown field and a bad owner', (t) => {
  const item = scratch(t);
  record(item, 'session', { id: 's1' });
  unchanged(item, () => {
    refusedRun(() => record(item, 'launch', { task: 'T3', round: 1 }));
    assert.throws(() => record(item, 'launch', { task: 'T3', round: 1 }), /missing field: role/);
    for (const bad of [{ role: 'a b' }, { round: 0 }, { retries: 3 }, { owner: 'maybe' }, { event: 'a b' }, { task: 'bad task' }]) refusedRun(() => record(item, 'launch', { ...LAUNCH, ...bad }));
  });
});

test('launch with event quota-death needs owner=yes and says why; other events and owner=yes need nothing more', (t) => {
  const item = scratch(t);
  record(item, 'session', { id: 's1' });
  unchanged(item, () => {
    for (const owner of [{}, { owner: 'no' }]) {
      assert.throws(() => record(item, 'launch', { ...LAUNCH, event: 'quota-death', ...owner }), (e) => e.code === 'REFUSED' && /owner=yes/.test(e.message) && /owner's request/.test(e.message));
    }
  });
  assert.equal(record(item, 'launch', { ...LAUNCH, event: 'quota-death', owner: 'yes' }).owner, 'yes');
  record(item, 'launch', { ...LAUNCH, event: 'stalled' });
  assert.deepEqual(readLedger(item).errors, []);
});

test('the quota-death rule is checked on read too: a hand-written launch without owner=yes is a ledger problem', (t) => {
  const item = scratch(t);
  fs.mkdirSync(path.dirname(ledgerFile(item)), { recursive: true });
  fs.writeFileSync(ledgerFile(item), JSON.stringify({ kind: 'launch', time: '2026-12-16T09:00:00Z', ...LAUNCH, event: 'quota-death' }) + '\n');
  const { rows, errors } = readLedger(item);
  assert.equal(rows.length, 0);
  assert.match(errors[0].message, /owner=yes/);
});

test('quota row keeps numbers as numbers and unknown as the literal text', (t) => {
  const item = scratch(t);
  const row = record(item, 'quota', { ...QUOTA, resets_at: '2026-12-16T14:00:00+00:00', account: 'second', note: 'from the panel' });
  assert.deepEqual({ ...row, time: undefined }, { kind: 'quota', time: undefined, ...QUOTA, resets_at: '2026-12-16T14:00:00+00:00', account: 'second', note: 'from the panel' });
  assert.equal(main([item, 'quota', 'source=codex', 'window=weekly', 'used=0', 'read_at=2026-12-16T09:00:00-05:00']), 0);
  assert.equal(main([item, 'quota', 'source=codex', 'window=weekly', 'used=unknown', 'read_at=unknown']), 0);
  const [, zero, unknown] = lines(item);
  assert.equal(zero.used, 0);
  assert.equal(zero.read_at, '2026-12-16T09:00:00-05:00');
  assert.equal(unknown.used, 'unknown');
  assert.equal(unknown.read_at, 'unknown');
  assert.equal(record(item, 'quota', { ...QUOTA, used: 100 }).used, 100);
  assert.deepEqual(readLedger(item).errors, []);
});

test('quota refuses a missing or invented used, a bad read_at, a bad window and a bad resets_at', (t) => {
  const item = scratch(t);
  record(item, 'session', { id: 's1' });
  unchanged(item, () => {
    const { used: _u, ...noUsed } = QUOTA;
    const { read_at: _r, ...noRead } = QUOTA;
    assert.throws(() => record(item, 'quota', noUsed), /missing field: used/);
    assert.throws(() => record(item, 'quota', noRead), /missing field: read_at/);
    for (const used of [101, -1, 50.5, 'high', '', '5%', null]) refusedRun(() => record(item, 'quota', { ...QUOTA, used }));
    for (const read_at of ['2026-12-16', 'yesterday', '2026-12-16T09:00:00', '2026-12-16 09:00:00Z', '2026-13-45T09:00:00Z', 'Unknown']) refusedRun(() => record(item, 'quota', { ...QUOTA, read_at }));
    for (const bad of [{ window: 'daily' }, { resets_at: 'soon' }, { resets_at: 'unknown' }, { source: 'a b' }, { extra: 1 }]) refusedRun(() => record(item, 'quota', { ...QUOTA, ...bad }));
  });
});

test('quota read_at more than 60 s ahead of now is refused as future; 30 s ahead and the past are accepted', (t) => {
  const item = scratch(t);
  const ahead = (ms) => new Date(Date.now() + ms).toISOString();
  record(item, 'quota', { ...QUOTA, read_at: ahead(30000) });
  record(item, 'quota', { ...QUOTA, read_at: ahead(-3600000) });
  unchanged(item, () => {
    assert.throws(() => record(item, 'quota', { ...QUOTA, read_at: ahead(90000) }), (e) => e.code === 'REFUSED' && /future/.test(e.message));
  });
});

test('quota values are checked on read: an invented used is a ledger problem, a future read_at is not', (t) => {
  const item = scratch(t);
  fs.mkdirSync(path.dirname(ledgerFile(item)), { recursive: true });
  const row = (extra) => JSON.stringify({ kind: 'quota', time: '2026-12-16T09:00:00Z', source: 'claude', window: '5h', used: 5, read_at: 'unknown', ...extra });
  fs.writeFileSync(ledgerFile(item), [row({ used: 'high' }), row({ used: 101 }), row({ read_at: 'soon' }), row({ read_at: '2999-01-01T00:00:00Z' }), row({ used: 'unknown' })].join('\n') + '\n');
  const { rows, errors } = readLedger(item);
  assert.deepEqual(errors.map((e) => e.line), [1, 2, 3]);
  assert.equal(rows.length, 2);
});

test('escalation row stores task, event and target; to is hub or owner; note is optional', (t) => {
  const item = scratch(t);
  assert.deepEqual({ ...record(item, 'escalation', ESCALATION), time: undefined }, { kind: 'escalation', time: undefined, ...ESCALATION });
  assert.equal(main([item, 'escalation', 'task=T3', 'event=timeout', 'to=owner', 'note=asked']), 0);
  assert.deepEqual({ ...lines(item)[1], time: undefined }, { kind: 'escalation', time: undefined, task: 'T3', event: 'timeout', to: 'owner', note: 'asked' });
  unchanged(item, () => {
    const { event: _e, ...noEvent } = ESCALATION;
    assert.throws(() => record(item, 'escalation', noEvent), /missing field: event/);
    for (const bad of [{ to: 'boss' }, { to: undefined }, { event: 'a b' }, { note: '' }, { extra: 'x' }]) refusedRun(() => record(item, 'escalation', { ...ESCALATION, ...bad }));
  });
});

test('quota refuses a date whose day does not exist, or an hour or minute out of range, in read_at and resets_at', (t) => {
  const item = scratch(t);
  record(item, 'session', { id: 's1' });
  unchanged(item, () => {
    for (const bad of ['2026-02-30T10:00:00Z', '2026-02-29T10:00:00Z', '2026-04-31T10:00:00Z', '2026-12-16T24:00:00Z', '2026-12-16T10:60:00Z', '2026-12-16T10:00:60Z']) {
      assert.throws(() => record(item, 'quota', { ...QUOTA, read_at: bad }), (e) => e.code === 'REFUSED' && /bad time: read_at must be an ISO time with Z or an offset/.test(e.message));
      assert.throws(() => record(item, 'quota', { ...QUOTA, resets_at: bad }), (e) => e.code === 'REFUSED' && /bad time: resets_at must be an ISO time with Z or an offset/.test(e.message));
    }
  });
});

test('quota accepts a real leap day', (t) => {
  const item = scratch(t);
  assert.equal(record(item, 'quota', { ...QUOTA, read_at: '2024-02-29T10:00:00Z', resets_at: '2024-02-29T15:00:00+02:00' }).read_at, '2024-02-29T10:00:00Z');
  assert.deepEqual(readLedger(item).errors, []);
});

test('a hand-written quota row with a day that does not exist is a ledger problem', (t) => {
  const item = scratch(t);
  fs.mkdirSync(path.dirname(ledgerFile(item)), { recursive: true });
  const row = (extra) => JSON.stringify({ kind: 'quota', time: '2026-12-16T09:00:00Z', source: 'claude', window: '5h', used: 5, read_at: '2026-12-16T09:00:00Z', ...extra });
  fs.writeFileSync(ledgerFile(item), [row({ read_at: '2026-02-30T10:00:00Z' }), row({ resets_at: '2026-02-31T00:00:00Z' }), row({})].join('\n') + '\n');
  const { rows, errors } = readLedger(item);
  assert.deepEqual(errors.map((e) => e.line), [1, 2]);
  assert.match(errors[0].message, /bad time/);
  assert.equal(rows.length, 1);
});

test('recordMany refuses a quota read_at in the future and writes nothing; a valid quota row still appends', (t) => {
  const item = scratch(t);
  const future = () => assert.throws(() => recordMany(item, 'quota', () => [QUOTA, { ...QUOTA, read_at: '2999-01-01T00:00:00Z' }]), (e) => e.code === 'REFUSED' && /read_at is in the future/.test(e.message));
  future();
  assert.equal(fs.existsSync(ledgerFile(item)), false);
  record(item, 'session', { id: 's1' });
  unchanged(item, future);
  assert.equal(recordMany(item, 'quota', () => [QUOTA]).length, 1);
  assert.equal(lines(item).filter((r) => r.kind === 'quota').length, 1);
  assert.deepEqual(readLedger(item).errors, []);
});

test('estimate tokens and costUsd may be null; other values and a fifth key stay refused', (t) => {
  const item = scratch(t);
  const minutes = { activeMs: null, wallMs: 4500000, tokens: null, costUsd: null };
  assert.deepEqual(record(item, 'task', { task: 'T1', type: 'tool', estimate: minutes }).estimate, minutes);
  assert.equal(main([item, 'task', 'task=T2', 'type=tool', `estimate=${JSON.stringify(minutes)}`]), 0);
  assert.deepEqual(lines(item)[1].estimate, minutes);
  assert.deepEqual(readLedger(item).errors, []);
  const before = lines(item).length;
  refused(() => record(item, 'task', { task: 'T3', type: 'tool', estimate: { ...minutes, tokens: 'x' } }));
  refused(() => record(item, 'task', { task: 'T3', type: 'tool', estimate: { ...minutes, tokens: 1.5 } }));
  refused(() => record(item, 'task', { task: 'T3', type: 'tool', estimate: { ...minutes, costUsd: -1 } }));
  assert.equal(main([item, 'task', 'task=T3', 'type=tool', 'estimate={"activeMs":null,"wallMs":60000,"tokens":null,"costUsd":null,"minutes":1}']), 2);
  assert.equal(lines(item).length, before);
});

const MIN = 60000;
const T0 = Date.parse('2026-12-10T10:00:00.000Z');
const at = (min) => new Date(T0 + min * MIN).toISOString();
const wall = (min) => ({ activeMs: null, wallMs: min * MIN, tokens: null, costUsd: null });

test('errorPct is exported by the ledger module', () => {
  assert.equal(errorPct(75, 60), -20);
  assert.equal(errorPct(0, 5), null);
});

test('estimateVsActual compares the task row estimate with the time since the earliest other row', () => {
  const rows = [
    { kind: 'session', time: at(-100), id: 's' },
    { kind: 'tag', time: at(0), agent: 'a', task: 'C1', round: 1 },
    { kind: 'task', time: at(10), task: 'C1', type: 'tool', estimate: wall(75) },
    { kind: 'tag', time: at(-90), agent: 'a', task: 'C2', round: 1 },
  ];
  const close = (task, extra = {}) => ({ kind: 'close', time: at(60), task, ...extra });
  assert.equal(estimateVsActual(rows, close('C1')), 'estimate vs actual C1: estimate 75 min wall, actual 60 min wall, error -20%');
  assert.equal(estimateVsActual([...rows, close('C1')], close('C1')), 'estimate vs actual C1: estimate 75 min wall, actual 60 min wall, error -20%');
  assert.equal(estimateVsActual(rows, close('C2')), 'estimate vs actual C2: no estimate, actual 150 min wall');
});

test('estimateVsActual: the task row without a wall estimate reads as no estimate', () => {
  const rows = [{ kind: 'tag', time: at(0), agent: 'a', task: 'C1', round: 1 }, { kind: 'task', time: at(1), task: 'C1', type: 'tool', estimate: { activeMs: 5, wallMs: null, tokens: null, costUsd: null } }];
  assert.equal(estimateVsActual(rows, { kind: 'close', time: at(30), task: 'C1' }), 'estimate vs actual C1: no estimate, actual 30 min wall');
});

test('estimateVsActual: a zero wall estimate is an estimate with no computable error', () => {
  const rows = [{ kind: 'tag', time: at(0), agent: 'a', task: 'Z1', round: 1 }, { kind: 'task', time: at(1), task: 'Z1', type: 'tool', estimate: wall(0) }];
  assert.equal(estimateVsActual(rows, { kind: 'close', time: at(60), task: 'Z1' }), 'estimate vs actual Z1: estimate 0 min wall, actual 60 min wall, error n/a');
});

test('estimateVsActual: backfilled rows start nothing, a backfilled close prints nothing, an uncomputable actual prints nothing', () => {
  const rows = [
    { kind: 'tag', time: at(-500), agent: 'a', task: 'C1', round: 1, backfilled: 'yes' },
    { kind: 'tag', time: at(10), agent: 'a', task: 'C1', round: 1 },
    { kind: 'task', time: at(20), task: 'C1', type: 'tool', estimate: wall(60), backfilled: 'yes' },
  ];
  assert.equal(estimateVsActual(rows, { kind: 'close', time: at(40), task: 'C1' }), 'estimate vs actual C1: estimate 60 min wall, actual 30 min wall, error -50%');
  assert.equal(estimateVsActual(rows, { kind: 'close', time: at(40), task: 'C1', backfilled: 'yes' }), null);
  assert.equal(estimateVsActual(rows, { kind: 'close', time: at(5), task: 'C1' }), null);
  assert.equal(estimateVsActual([], { kind: 'close', time: at(5), task: 'C9' }), null);
});

test('record close prints the comparison after recorded close and always records the close', (t) => {
  const item = scratch(t);
  const ledger = (rows) => { fs.mkdirSync(path.join(item, 'metrics'), { recursive: true }); fs.writeFileSync(ledgerFile(item), rows.map((r) => JSON.stringify(r)).join('\n') + '\n'); };
  const now = Date.now();
  const iso = (min) => new Date(now + min * MIN).toISOString();
  ledger([
    { kind: 'tag', time: iso(-60), agent: 'a', task: 'C1', round: 1 },
    { kind: 'task', time: iso(-50), task: 'C1', type: 'tool', estimate: wall(75) },
    { kind: 'tag', time: iso(60), agent: 'a', task: 'C6', round: 1 },
  ]);
  let r = run(item, 'close', 'task=C1');
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^recorded close\r?\nestimate vs actual C1: estimate 75 min wall, actual 60 min wall, error -20%\r?\n$/);
  r = run(item, 'close', 'task=C2');
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), 'recorded close');
  r = run(item, 'close', 'task=C6');
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), 'recorded close');
  r = run(item, 'close', 'task=C7', 'backfilled=yes');
  assert.equal(r.stdout.trim(), 'recorded close');
  assert.deepEqual(lines(item).filter((x) => x.kind === 'close').map((x) => x.task), ['C1', 'C2', 'C6', 'C7']);
});

test('record close with a zero wall estimate prints error n/a', (t) => {
  const item = scratch(t);
  fs.mkdirSync(path.join(item, 'metrics'), { recursive: true });
  const iso = (min) => new Date(Date.now() + min * MIN).toISOString();
  fs.writeFileSync(ledgerFile(item), [{ kind: 'tag', time: iso(-60), agent: 'a', task: 'Z1', round: 1 }, { kind: 'task', time: iso(-50), task: 'Z1', type: 'tool', estimate: wall(0) }].map((r) => JSON.stringify(r)).join('\n') + '\n');
  const r = run(item, 'close', 'task=Z1');
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^recorded close\r?\nestimate vs actual Z1: estimate 0 min wall, actual 60 min wall, error n\/a\r?\n$/);
});

// Points the hash at temp folders (guard home, Kaizen root) and restores the environment after the test.
// `manifest`: a JSON text, or null for no manifest file at all.
function isolateHash(t, { manifest = JSON.stringify({ files: { 'skills/s/SKILL.md': '0' } }) } = {}) {
  const dir = scratch(t);
  const home = path.join(dir, 'home');
  const root = path.join(dir, 'root');
  fs.mkdirSync(path.join(home, 'kaizen'), { recursive: true });
  fs.mkdirSync(path.join(home, 'skills', 's'), { recursive: true });
  fs.mkdirSync(path.join(root, 'method'), { recursive: true });
  fs.writeFileSync(path.join(home, 'CLAUDE.md'), 'core\n');
  fs.writeFileSync(path.join(home, 'skills', 's', 'SKILL.md'), 'skill\n');
  fs.writeFileSync(path.join(root, 'method', 'one.md'), 'm1\n');
  if (manifest !== null) fs.writeFileSync(path.join(home, 'kaizen', 'manifest.json'), manifest);
  const saved = { KAIZEN_GUARD_HOME: process.env.KAIZEN_GUARD_HOME, KAIZEN_ROOT: process.env.KAIZEN_ROOT };
  process.env.KAIZEN_GUARD_HOME = path.join(home, 'kaizen');
  process.env.KAIZEN_ROOT = root;
  t.after(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  return { home, root };
}
const HEX64 = /^[0-9a-f]{64}$/;

test('instructions: a task row carries the hash', (t) => {
  isolateHash(t);
  const item = scratch(t);
  const row = record(item, 'task', { task: 'T1', type: 'tool' });
  assert.match(row.instructions, HEX64);
  assert.equal(row.instructions, instructionHash());
  assert.deepEqual(lines(item), [row]);
});

test('instructions: a close row carries the hash', (t) => {
  isolateHash(t);
  const item = scratch(t);
  const row = record(item, 'close', { task: 'T1' });
  assert.equal(row.instructions, instructionHash());
  assert.deepEqual(lines(item), [row]);
});

test('instructions: a backfilled row has no hash', (t) => {
  isolateHash(t);
  const item = scratch(t);
  record(item, 'task', { task: 'T1', type: 'tool', backfilled: 'yes' });
  record(item, 'close', { task: 'T1', backfilled: 'yes' });
  const rows = lines(item);
  assert.equal(rows.length, 2);
  for (const r of rows) assert.equal(Object.hasOwn(r, 'instructions'), false);
});

test('instructions: an unknown hash leaves the field out and still records', (t) => {
  isolateHash(t, { manifest: null });
  const item = scratch(t);
  const row = record(item, 'task', { task: 'T1', type: 'tool' });
  assert.equal(Object.hasOwn(row, 'instructions'), false);
  assert.deepEqual(lines(item), [row]);
  assert.deepEqual(readLedger(item).errors, []);
});

test('instructions: an unreadable manifest still records the close', (t) => {
  isolateHash(t, { manifest: '{ not json' });
  const item = scratch(t);
  const row = record(item, 'close', { task: 'T1' });
  assert.equal(row.kind, 'close');
  assert.equal(Object.hasOwn(row, 'instructions'), false);
  assert.equal(lines(item).length, 1);
});

test('instructions: the field is refused as input', (t) => {
  isolateHash(t);
  const item = scratch(t);
  refused(() => record(item, 'task', { task: 'T1', type: 'tool', instructions: 'a'.repeat(64) }));
  refused(() => record(item, 'close', { task: 'T1', instructions: 'a'.repeat(64) }));
  const r = run(item, 'task', 'task=T1', 'type=tool', 'instructions=abc');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /unknown field/);
  assert.equal(fs.existsSync(ledgerFile(item)), false);
});

test('instructions: a stored row with the field reads clean', (t) => {
  const item = scratch(t);
  const hex = 'a1b2c3d4'.repeat(8);
  fs.mkdirSync(path.join(item, 'metrics'), { recursive: true });
  fs.writeFileSync(ledgerFile(item), [{ kind: 'task', task: 'T1', type: 'tool', instructions: hex }, { kind: 'close', task: 'T1', instructions: hex }, { kind: 'task', task: 'T2', type: 'tool' }]
    .map((r) => JSON.stringify({ time: '2026-01-01T00:00:00.000Z', ...r })).join('\n') + '\n');
  const { rows, errors } = readLedger(item);
  assert.deepEqual(errors, []);
  assert.deepEqual(rows.map((r) => r.instructions), [hex, hex, undefined]);
});

test('instructions: a malformed stored value is a ledger problem', (t) => {
  const item = scratch(t);
  fs.mkdirSync(path.join(item, 'metrics'), { recursive: true });
  const bad = ['a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 'g'.repeat(64), '', 5, null];
  fs.writeFileSync(ledgerFile(item), bad.map((instructions, i) => JSON.stringify({ time: '2026-01-01T00:00:00.000Z', kind: 'close', task: `T${i}`, instructions })).join('\n') + '\n');
  const { rows, errors } = readLedger(item);
  assert.deepEqual(rows, []);
  assert.equal(errors.length, bad.length);
});

test('instructions: other kinds never get the field', (t) => {
  isolateHash(t);
  const item = scratch(t);
  const row = record(item, 'audit', AUDIT);
  assert.equal(Object.hasOwn(row, 'instructions'), false);
  record(item, 'session', { id: 's1' });
  const hex = 'a'.repeat(64);
  fs.appendFileSync(ledgerFile(item), [{ kind: 'audit', ...AUDIT, task: 'T9', instructions: hex }, { kind: 'session', id: 's2', instructions: hex }]
    .map((r) => JSON.stringify({ time: '2026-01-01T00:00:00.000Z', ...r })).join('\n') + '\n');
  const { rows, errors } = readLedger(item);
  assert.equal(errors.length, 2);
  assert.deepEqual(rows.map((r) => r.kind), ['audit', 'session']);
});

test('instructions: recordInItem close dedup holds with the field', async (t) => {
  isolateHash(t);
  const item = scratch(t);
  const first = await recordInItem(item, 'close', { task: 'T1' }, 'task');
  assert.match(first.instructions, HEX64);
  assert.equal(await recordInItem(item, 'close', { task: 'T1' }, 'task'), null);
  assert.equal(lines(item).filter((r) => r.kind === 'close').length, 1);
});

const SHA = 'a'.repeat(40);
// A refused row leaves the ledger byte-identical, through the library and through the CLI.
function refusedUnchanged(t, kind, fields, pairs) {
  const item = scratch(t);
  record(item, 'task', { task: 'T0', type: 'tool' });
  const before = fs.readFileSync(ledgerFile(item));
  refused(() => record(item, kind, fields));
  // Refused for the value, not because the field is unknown.
  assert.throws(() => record(item, kind, fields), (e) => !/unknown field/.test(e.message));
  const cli = run(item, kind, ...pairs);
  assert.equal(cli.status, 2);
  assert.doesNotMatch(cli.stderr, /unknown field/);
  assert.deepEqual(fs.readFileSync(ledgerFile(item)), before);
}

test('negative: tier=critical refused, ledger unchanged', (t) => {
  refusedUnchanged(t, 'close', { task: 'T1', tier: 'critical' }, ['task=T1', 'tier=critical']);
  refusedUnchanged(t, 'close', { task: 'T1', tier: 'HIGH' }, ['task=T1', 'tier=HIGH']);
  refusedUnchanged(t, 'close', { task: 'T1', tier: '' }, ['task=T1', 'tier=']);
});

test('negative: risk=low refused, ledger unchanged', (t) => {
  refusedUnchanged(t, 'task', { task: 'T1', type: 'tool', risk: 'low' }, ['task=T1', 'type=tool', 'risk=low']);
  refusedUnchanged(t, 'task', { task: 'T1', type: 'tool', risk: 'medium' }, ['task=T1', 'type=tool', 'risk=medium']);
});

test('negative: short base refused, ledger unchanged', (t) => {
  refusedUnchanged(t, 'task', { task: 'T1', type: 'tool', base: 'abc1234' }, ['task=T1', 'type=tool', 'base=abc1234']);
  refusedUnchanged(t, 'task', { task: 'T1', type: 'tool', base: SHA + 'a' }, ['task=T1', 'type=tool', 'base=' + SHA + 'a']);
  refusedUnchanged(t, 'task', { task: 'T1', type: 'tool', base: 'g'.repeat(40) }, ['task=T1', 'type=tool', 'base=' + 'g'.repeat(40)]);
});

test('boundary: reader accepts a close with tier', (t) => {
  const item = scratch(t);
  record(item, 'task', { task: 'T1', type: 'tool', base: SHA, risk: 'high' });
  for (const [i, tier] of ['low', 'medium', 'high'].entries()) record(item, 'close', { task: 'T' + (i + 1), tier });
  const { rows, errors } = readLedger(item);
  assert.deepEqual(errors, []);
  assert.deepEqual(rows.filter((r) => r.kind === 'task').map((r) => [r.base, r.risk]), [[SHA, 'high']]);
  assert.deepEqual(rows.filter((r) => r.kind === 'close').map((r) => r.tier), ['low', 'medium', 'high']);
  // A ledger written before these fields still reads: no tier, no base, no risk.
  const old = scratch(t);
  record(old, 'task', { task: 'T1', type: 'tool' });
  record(old, 'close', { task: 'T1' });
  assert.deepEqual(readLedger(old).errors, []);
  assert.equal(Object.hasOwn(readLedger(old).rows[1], 'tier'), false);
  // A hand-written bad value is an error line, not a row.
  const bad = scratch(t);
  fs.mkdirSync(path.dirname(ledgerFile(bad)), { recursive: true });
  fs.writeFileSync(ledgerFile(bad), [{ kind: 'close', time: '2026-12-10T10:00:00Z', task: 'T1', tier: 'critical' }, { kind: 'task', time: '2026-12-10T10:00:00Z', task: 'T1', type: 'tool', risk: 'low' }, { kind: 'task', time: '2026-12-10T10:00:00Z', task: 'T2', type: 'tool', base: 'abc' }].map((r) => JSON.stringify(r) + '\n').join(''));
  const r = readLedger(bad);
  assert.equal(r.rows.length, 0);
  assert.deepEqual(r.errors.map((e) => e.line), [1, 2, 3]);
});

test('a row the close hook writes is marked: it reads back, is refused as input and takes no other value', (t) => {
  const item = scratch(t);
  assert.equal(recordMany(item, 'finding', () => [FINDING], { by: 'close' })[0].by, 'close');
  recordMany(item, 'audit', () => [AUDIT], { by: 'close' });
  assert.deepEqual(readLedger(item).errors, []);
  assert.deepEqual(readLedger(item).rows.map((r) => r.by), ['close', 'close']);
  // Without the option nothing is added.
  assert.equal(Object.hasOwn(recordMany(item, 'audit', () => [AUDIT])[0], 'by'), false);
  // The seal is the same for a marked row: only outcome and where may change.
  record(item, 'finding', { ...FINDING, outcome: 'RESOLVED' });
  refusedFinding(() => record(item, 'finding', { ...FINDING, id: 'U2' }));
  unchanged(item, () => {
    refused(() => record(item, 'finding', { ...FINDING, by: 'close' }));
    refused(() => record(item, 'audit', { ...AUDIT, by: 'close' }));
    refused(() => recordMany(item, 'audit', () => [{ ...AUDIT, by: 'close' }]));
  });
  // Another value, or another kind with the field, is a ledger problem.
  fs.appendFileSync(ledgerFile(item), [{ kind: 'audit', ...AUDIT, by: 'hand' }, { kind: 'close', task: 'T3', by: 'close' }]
    .map((r) => `${JSON.stringify({ time: '2026-01-01T00:00:00.000Z', ...r })}\n`).join(''));
  assert.equal(readLedger(item).errors.length, 2);
});

test('wall time: a row the close hook wrote starts no task', () => {
  const written = [{ kind: 'finding', time: at(0), task: 'C1', by: 'close' }, { kind: 'audit', time: at(0), task: 'C1', by: 'close' }];
  const close = { kind: 'close', time: at(1), task: 'C1' };
  assert.equal(actualWallMs(written, close), null);
  assert.equal(estimateVsActual(written, close), null);
  assert.equal(actualWallMs([{ kind: 'tag', time: at(-30), task: 'C1' }, ...written], close), 31 * MIN);
  // A row of the same kind recorded by hand still starts it.
  assert.equal(actualWallMs([{ kind: 'audit', time: at(-9), task: 'C1' }, ...written], close), 10 * MIN);
});

test('a baseline row holds the start and the counts, one per write, and refuses anything else', (t) => {
  const item = scratch(t);
  const fields = { since: '2026-12-20T12:00:00Z', done: { T1: 1, toString: 0 }, open: { T2: 2 }, reopened: { T1: '2026-12-21T00:00:00.000Z' } };
  record(item, 'baseline', fields);
  record(item, 'baseline', { ...fields, since: '2026-12-20T07:00:00-05:00' });
  const { rows, errors } = readLedger(item);
  assert.deepEqual(errors, []);
  assert.deepEqual(rows.map(({ time, ...row }) => row), [{ kind: 'baseline', ...fields }, { kind: 'baseline', ...fields, since: '2026-12-20T07:00:00-05:00' }]);
  const { since, done, open, reopened } = fields;
  unchanged(item, () => {
    const bad = [{ done, open, reopened }, { since, open, reopened }, { since, done, reopened }, { since, done, open }, { ...fields, since: '2026-12-20' },
      { ...fields, done: { T1: -1 } }, { ...fields, done: { T1: 1.5 } }, { ...fields, open: { T1: '1' } }, { ...fields, done: [1] }, { ...fields, done: null },
      { ...fields, reopened: { T1: 1 } }, { ...fields, reopened: { T1: 'yesterday' } }, { ...fields, digest: 'a'.repeat(64) }, { ...fields, task: 'T1' }];
    for (const value of bad) assert.throws(() => record(item, 'baseline', value), (e) => e.code === 'REFUSED', JSON.stringify(value));
  });
  // A line of this kind that does not read back is reported as one.
  fs.appendFileSync(ledgerFile(item), `${JSON.stringify({ kind: 'baseline', time: fields.since, ...fields, done: { T1: -1 } })}\n`);
  assert.deepEqual(readLedger(item).errors.map(({ line, kind }) => ({ line, kind })), [{ line: 3, kind: 'baseline' }]);
});

test('a ledger line that is not JSON still says its kind when the line names one', (t) => {
  const item = scratch(t);
  record(item, 'session', { id: 's1' });
  fs.appendFileSync(ledgerFile(item), '{"kind":"baseline","time":"2026-12-20T12:00:00Z","since":\n{"time":"x", "kind" : "baseline"\n{"kind":"audit","task":\nnot json at all\n{"note":"\\"kind\\":\\"baseline\\""\n');
  assert.deepEqual(readLedger(item).errors.map(({ line, kind }) => [line, kind]), [[2, 'baseline'], [3, 'baseline'], [4, 'audit'], [5, undefined], [6, undefined]]);
});

const NOTE_FORMS = 'bad note: note must be none, kaizen:<file>, project:<file> or dropped:<reason>';
// An item folder and a Kaizen root that holds one lesson; the record check finds lessons under that root.
function lessonScratch(t) {
  const item = scratch(t);
  const root = scratch(t);
  fs.mkdirSync(path.join(root, 'lessons'));
  fs.writeFileSync(path.join(root, 'lessons', 'quoting.md'), 'x');
  fs.writeFileSync(path.join(root, 'outside.md'), 'x');
  fs.writeFileSync(path.join(item, 'notes.md'), 'x');
  const before = process.env.KAIZEN_ROOT;
  process.env.KAIZEN_ROOT = root;
  t.after(() => { if (before === undefined) delete process.env.KAIZEN_ROOT; else process.env.KAIZEN_ROOT = before; });
  return { item, root };
}
const lessonRefused = (item, note, message) => assert.throws(() => record(item, 'lesson', { task: 'T1', note }), (e) => e.code === 'REFUSED' && !/\n/.test(e.message) && e.message === message, JSON.stringify(note));

test('lesson row: each of the four forms is stored', (t) => {
  const { item, root } = lessonScratch(t);
  const elsewhere = path.join(scratch(t), 'elsewhere.md');
  fs.writeFileSync(elsewhere, 'x');
  const notes = ['none', 'kaizen:quoting.md', 'project:notes.md', `project:${elsewhere}`, 'dropped:the fix was a typo'];
  for (const note of notes) record(item, 'lesson', { task: 'T1', note });
  assert.equal(main([item, 'lesson', 'task=T2', 'note=none', 'backfilled=yes']), 0);
  const written = [...notes.map((note) => ({ kind: 'lesson', task: 'T1', note })), { kind: 'lesson', task: 'T2', note: 'none', backfilled: 'yes' }];
  const read = () => readLedger(item).rows.map(({ time, ...row }) => row);
  assert.deepEqual(read(), written);
  // The file is checked when the row is written, not when it is read: a lesson moved later leaves its row standing.
  fs.rmSync(path.join(root, 'lessons'), { recursive: true });
  fs.rmSync(path.join(item, 'notes.md'));
  assert.deepEqual(read(), written);
  assert.deepEqual(readLedger(item).errors, []);
});

test('lesson row: free text is refused', (t) => {
  const { item } = lessonScratch(t);
  for (const note of ['learned to quote paths', 'None', 'none ', 'none: nothing new', 'kaizen quoting.md', 'lesson:quoting.md']) lessonRefused(item, note, NOTE_FORMS);
  assert.equal(fs.existsSync(path.join(item, 'metrics')), false);
});

test('lesson row: an empty reason is refused', (t) => {
  const { item } = lessonScratch(t);
  for (const note of ['dropped:', 'dropped:   ', 'kaizen:', 'project: ']) lessonRefused(item, note, NOTE_FORMS);
  for (const note of ['', undefined]) lessonRefused(item, note, 'missing field: note');
  assert.equal(fs.existsSync(path.join(item, 'metrics')), false);
});

test('lesson row: a missing file is refused', (t) => {
  const { item, root } = lessonScratch(t);
  fs.writeFileSync(path.join(path.dirname(item), `${path.basename(item)}.md`), 'x');
  t.after(() => fs.rmSync(`${item}.md`, { force: true }));
  const cases = [
    'kaizen:absent.md',
    // A folder is not a lesson file.
    'kaizen:.',
    // There, but not under lessons/.
    'kaizen:../outside.md',
    `kaizen:${path.join(root, 'outside.md')}`,
    'project:absent.md',
    `project:${path.join(item, 'absent.md')}`,
    // There, but a relative path may not leave the item folder.
    `project:../${path.basename(item)}.md`,
  ];
  for (const note of cases) lessonRefused(item, note, `no lesson file for note ${note}: name a file under ${note.startsWith('kaizen:') ? 'lessons/ of KAIZEN_ROOT' : 'the item folder, or by its absolute path'}`);
  assert.equal(fs.existsSync(path.join(item, 'metrics')), false);
});

test('lesson row: a file name that begins with two dots is stored, a .. segment still leaves the folder', (t) => {
  const { item, root } = lessonScratch(t);
  // The item folder stands one level down, so that the file above it is in scratch.
  const inner = path.join(item, 'inner');
  fs.mkdirSync(inner);
  for (const file of [path.join(root, 'lessons', '..odd.md'), path.join(inner, '..odd.md'), path.join(root, 'x.md'), path.join(item, 'x.md')]) fs.writeFileSync(file, 'x');
  const notes = ['kaizen:..odd.md', 'project:..odd.md'];
  for (const note of notes) record(inner, 'lesson', { task: 'T1', note });
  lessonRefused(inner, 'kaizen:../x.md', 'no lesson file for note kaizen:../x.md: name a file under lessons/ of KAIZEN_ROOT');
  lessonRefused(inner, 'project:../x.md', 'no lesson file for note project:../x.md: name a file under the item folder, or by its absolute path');
  assert.deepEqual(readLedger(inner).rows.map((row) => row.note), notes);
});

test('lesson row: a refused row leaves the ledger unchanged', (t) => {
  const { item } = lessonScratch(t);
  record(item, 'lesson', { task: 'T1', note: 'none' });
  unchanged(item, () => {
    for (const pairs of [['note=free text'], ['note=dropped:'], ['note=kaizen:absent.md'], ['note=project:absent.md'], [], ['note=none', 'extra=1']]) {
      const r = run(item, 'lesson', 'task=T1', ...pairs);
      assert.equal(r.status, 2, pairs.join(' '));
      assert.match(r.stderr, /^ledger: [^\n]+\n$/, pairs.join(' '));
    }
    assert.throws(() => recordMany(item, 'lesson', () => [{ task: 'T1', note: 'none' }, { task: 'T2', note: 'kaizen:absent.md' }]), (e) => e.code === 'REFUSED');
  });
});

test('owner correction row: it is stored with its note, several per task, and reads back', (t) => {
  const item = scratch(t);
  record(item, 'owner-correction', { task: 'T1', note: 'keep the old header' });
  assert.equal(main([item, 'owner-correction', 'task=T1', 'note=and the old order', 'backfilled=yes']), 0);
  const { rows, errors } = readLedger(item);
  assert.deepEqual(errors, []);
  assert.deepEqual(rows.map(({ time, ...row }) => row), [
    { kind: 'owner-correction', task: 'T1', note: 'keep the old header' },
    { kind: 'owner-correction', task: 'T1', note: 'and the old order', backfilled: 'yes' },
  ]);
});

test('owner correction row: a missing note, a bad task or another field is refused and leaves the ledger unchanged', (t) => {
  const item = scratch(t);
  record(item, 'owner-correction', { task: 'T1', note: 'keep the old header' });
  unchanged(item, () => {
    for (const pairs of [['task=T1'], ['task=T1', 'note='], ['note=x'], ['task=a b', 'note=x'], ['task=T1', 'note=x', 'round=2']]) {
      const r = run(item, 'owner-correction', ...pairs);
      assert.equal(r.status, 2, pairs.join(' '));
      assert.match(r.stderr, /^ledger: [^\n]+\n$/, pairs.join(' '));
    }
  });
});

// A task row without minutes can be completed once, by a backfilled row that has them.
const LATE = { task: 'T1', type: 'tool', estimate: wall(25), backfilled: 'yes' };
const refusedTaskRow = (item, fields) => unchanged(item, () => {
  assert.throws(() => record(item, 'task', fields), (e) => e.code === 'REFUSED' && e.message === 'duplicate task: T1');
});

test('late task row: accepted after a row without minutes, and the comparison reads its estimate', (t) => {
  for (const first of [{}, { estimate: { ...wall(1), wallMs: null } }, { backfilled: 'yes' }]) {
    const item = scratch(t);
    record(item, 'task', { task: 'T1', type: 'tool', ...first });
    record(item, 'task', LATE);
    const { rows, errors } = readLedger(item);
    assert.deepEqual(errors, []);
    assert.deepEqual(rows.map((r) => r.estimate?.wallMs ?? null), [null, 25 * MIN], JSON.stringify(first));
  }
  const rows = [
    { kind: 'tag', time: at(0), agent: 'a', task: 'T1', round: 1 },
    { kind: 'task', time: at(1), task: 'T1', type: 'tool' },
    { kind: 'task', time: at(2), task: 'T1', type: 'tool', estimate: { ...wall(1), wallMs: null } },
    { kind: 'task', time: at(3), ...LATE },
  ];
  assert.equal(estimateVsActual(rows, { kind: 'close', time: at(50), task: 'T1' }), 'estimate vs actual T1: estimate 25 min wall, actual 50 min wall, error 100%');
});

test('late task row: refused after a row that has minutes, 0 included', (t) => {
  for (const minutes of [10, 0]) {
    const item = scratch(t);
    record(item, 'task', { task: 'T1', type: 'tool', estimate: wall(minutes) });
    refusedTaskRow(item, LATE);
  }
});

test('late task row: refused when it is not backfilled', (t) => {
  const item = scratch(t);
  record(item, 'task', { task: 'T1', type: 'tool' });
  const { backfilled, ...live } = LATE;
  refusedTaskRow(item, live);
});

test('late task row: refused without minutes', (t) => {
  const item = scratch(t);
  record(item, 'task', { task: 'T1', type: 'tool' });
  const { estimate, ...bare } = LATE;
  for (const fields of [bare, { ...LATE, estimate: { ...estimate, wallMs: null } }]) refusedTaskRow(item, fields);
});

test('late task row: a third row is refused', (t) => {
  const item = scratch(t);
  record(item, 'task', { task: 'T1', type: 'tool' });
  record(item, 'task', LATE);
  refusedTaskRow(item, LATE);
  assert.equal(lines(item).length, 2);
});

test('late task row: refused when the ledger cannot be read, ledger unchanged', (t) => {
  const item = scratch(t);
  record(item, 'task', { task: 'T1', type: 'tool' });
  record(item, 'task', LATE);
  const before = fs.readFileSync(ledgerFile(item));
  failReads(t, ledgerFile(item));
  const stderr = t.mock.method(console, 'error', () => {});
  const status = main([item, 'task', 'task=T1', 'type=tool', 'backfilled=yes', 'minutes=15']);
  const printed = stderr.mock.calls.map((c) => c.arguments.join(' '));
  t.mock.restoreAll();
  assert.equal(status, 2);
  assert.deepEqual(printed, ['ledger: ledger unreadable: EACCES: permission denied']);
  assert.deepEqual(fs.readFileSync(ledgerFile(item)), before);
});

test('late task row: the first row of an item with no ledger yet is stored', (t) => {
  const item = scratch(t);
  record(item, 'task', { task: 'T1', type: 'tool' });
  assert.deepEqual(lines(item).map((r) => r.task), ['T1']);
});

// The estimate typed by hand: a plain number of minutes, so that no JSON has to pass through the shell.
const cliTask = (item, ...pairs) => spawnSync(process.execPath, [metricsScript, 'record', item, 'task', 'type=tool', ...pairs], { encoding: 'utf8' });

test('task minutes: stored as the wall estimate, the other measures null', (t) => {
  const item = scratch(t);
  for (const [task, minutes, wallMs] of [['T1', '25', 25 * MIN], ['T2', '1.5', 90000]]) {
    const r = cliTask(item, `task=${task}`, `minutes=${minutes}`);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(lines(item).at(-1).estimate, { activeMs: null, wallMs, tokens: null, costUsd: null });
    assert.equal('minutes' in lines(item).at(-1), false);
  }
  assert.equal(record(item, 'task', { task: 'T3', type: 'tool', minutes: 2 }).estimate.wallMs, 2 * MIN);
  assert.deepEqual(readLedger(item).errors, []);
});

test('task minutes: 0 counts, and completes a row without minutes', (t) => {
  const item = scratch(t);
  record(item, 'task', { task: 'T1', type: 'tool' });
  const r = cliTask(item, 'task=T1', 'minutes=0', 'backfilled=yes');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(lines(item)[1].estimate.wallMs, 0);
});

test('task minutes: a negative or non-number value and both forms together are refused, ledger unchanged', (t) => {
  const item = scratch(t);
  record(item, 'task', { task: 'T0', type: 'tool' });
  unchanged(item, () => {
    for (const minutes of ['-1', 'ten', '', ' 25', '0x10', '1e3', 'NaN', 'Infinity', '9'.repeat(400)]) {
      const r = cliTask(item, 'task=T1', `minutes=${minutes}`);
      assert.equal(r.status, 2, minutes);
      assert.equal(r.stderr, 'ledger: bad number: minutes must be a number >= 0\n', minutes);
    }
    for (const minutes of [-1, NaN, Infinity, null]) {
      assert.throws(() => record(item, 'task', { task: 'T1', type: 'tool', minutes }), (e) => e.code === 'REFUSED' && e.message === 'bad number: minutes must be a number >= 0', String(minutes));
    }
    const both = cliTask(item, 'task=T1', 'minutes=25', `estimate=${JSON.stringify(wall(25))}`);
    assert.equal(both.status, 2);
    assert.equal(both.stderr, 'ledger: give minutes= or estimate=, not both\n');
    // Only a task row takes minutes.
    assert.equal(run(item, 'close', 'task=T1', 'minutes=25').stderr, 'ledger: unknown field: minutes\n');
  });
});

const MEASURE = { task: 'T1', wallMs: 1, activeMs: 2, tokens: 3, costUsd: 0.5, validatorTokens: 4, validatorCostUsd: 0.25, codexTokens: null, rounds: 1, reported: 0, confirmed: 0, sessions: 1, missingSessions: 0, doneRows: 1, reasons: { codexTokens: 'Codex did not audit' } };

test('a measure row is appended whole, and more than one per task is kept', async (t) => {
  const { recordMeasure } = await import('./ledger.mjs');
  const item = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-measure-row-')), 'item');
  t.after(() => fs.rmSync(path.dirname(item), { recursive: true, force: true }));
  recordMeasure(item, MEASURE, []);
  recordMeasure(item, { ...MEASURE, doneRows: 2 }, readLedger(item).rows);
  const { rows, errors } = readLedger(item);
  assert.deepEqual(errors, []);
  assert.deepEqual(rows.map(({ kind, time, ...r }) => r), [MEASURE, { ...MEASURE, doneRows: 2 }]);
});

test('a measure row with a null and no reason is refused on write and on read', async (t) => {
  const { recordMeasure } = await import('./ledger.mjs');
  const item = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-measure-row-')), 'item');
  t.after(() => fs.rmSync(path.dirname(item), { recursive: true, force: true }));
  const bad = [{ reasons: {} }, { reasons: { codexTokens: '' } }, { tokens: -1 }, { tokens: 1.5 }, { costUsd: -0.5 }, { wallMs: undefined }, { reasons: undefined }, { extra: 1 }];
  for (const change of bad) assert.throws(() => recordMeasure(item, { ...MEASURE, ...change }), (e) => e.code === 'REFUSED', JSON.stringify(change));
  assert.equal(fs.existsSync(path.join(item, 'metrics', 'ledger.jsonl')), false);
  assert.throws(() => recordMany(item, 'measure', () => [{ task: 'T1' }]), /written by the measure command only/);
  fs.mkdirSync(path.join(item, 'metrics'), { recursive: true });
  fs.writeFileSync(path.join(item, 'metrics', 'ledger.jsonl'), `${JSON.stringify({ kind: 'measure', time: '2026-01-05T10:00:00Z', ...MEASURE, reasons: {} })}\n`);
  const { rows, errors } = readLedger(item);
  assert.deepEqual(rows, []);
  assert.deepEqual(errors, [{ line: 1, message: 'bad value: null codexTokens needs a reason', kind: 'measure' }]);
});

test('a measure row is refused when its task has a row it did not count', async (t) => {
  const { recordMeasure } = await import('./ledger.mjs');
  const item = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-measure-row-')), 'item');
  t.after(() => fs.rmSync(path.dirname(item), { recursive: true, force: true }));
  record(item, 'correction', { task: 'T1', round: 2 });
  const counted = readLedger(item).rows;
  record(item, 'correction', { task: 'T2', round: 2 });
  recordMeasure(item, MEASURE, counted);

  const seen = readLedger(item).rows;
  record(item, 'correction', { task: 'T1', round: 3 });
  const before = fs.readFileSync(path.join(item, 'metrics', 'ledger.jsonl'), 'utf8');
  assert.throws(() => recordMeasure(item, MEASURE, seen), (e) => e.code === 'REFUSED' && e.message === 'the ledger changed while measuring T1: run the command again');
  assert.equal(fs.readFileSync(path.join(item, 'metrics', 'ledger.jsonl'), 'utf8'), before);
});

test('wall time: a measure row starts no task', () => {
  const measure = { kind: 'measure', time: at(-30), task: 'C1' };
  const close = { kind: 'close', time: at(1), task: 'C1' };
  assert.equal(actualWallMs([measure], close), null);
  assert.equal(actualWallMs([measure, { kind: 'audit', time: at(-9), task: 'C1' }], close), 10 * MIN);
});

test('late rows: audit and correction rows take backfilled=yes and no other value', (t) => {
  const item = scratch(t);
  assert.equal(main([item, 'audit', 'task=T3', 'round=1', 'auditor=validator', 'reported=4', 'unique=3', 'confirmed=2', 'refuted=1', 'unproven=0', 'backfilled=yes']), 0);
  assert.equal(main([item, 'correction', 'task=T3', 'round=2', 'backfilled=yes']), 0);
  const { rows, errors } = readLedger(item);
  assert.deepEqual(errors, []);
  assert.deepEqual(rows.map(({ time, ...r }) => r), [
    { kind: 'audit', ...AUDIT, backfilled: 'yes' },
    { kind: 'correction', task: 'T3', round: 2, backfilled: 'yes' },
  ]);
  const before = fs.readFileSync(ledgerFile(item), 'utf8');
  for (const backfilled of ['no', 'true', '', 1]) {
    refused(() => record(item, 'audit', { ...AUDIT, backfilled }));
    refused(() => record(item, 'correction', { task: 'T3', round: 2, backfilled }));
  }
  assert.equal(fs.readFileSync(ledgerFile(item), 'utf8'), before);
});

test('late rows: a backfilled audit or correction row starts no wall time', () => {
  const close = { kind: 'close', time: at(1), task: 'C1' };
  for (const kind of ['audit', 'correction']) {
    const late = { kind, time: at(-30), task: 'C1', backfilled: 'yes' };
    assert.equal(actualWallMs([late], close), null, kind);
    assert.equal(actualWallMs([late, { kind: 'tag', time: at(-9), task: 'C1' }], close), 10 * MIN, kind);
  }
});

test('true end: a caller of record gives a close row its time, through recordInItem too', async (t) => {
  const { ENDED_AT } = await import('./ledger.mjs');
  assert.equal(typeof ENDED_AT, 'symbol');
  const item = scratch(t);
  const time = new Date(Date.now() - 60000).toISOString();
  assert.equal(record(item, 'close', { task: 'T1', [ENDED_AT]: time }).time, time);
  assert.equal((await recordInItem(item, 'close', { task: 'T2', [ENDED_AT]: time }, 'task')).time, time);
  assert.deepEqual(lines(item).map((r) => [r.task, r.time]), [['T1', time], ['T2', time]]);
  assert.deepEqual(readLedger(item).errors, []);
});

test('true end: a given time that is no ISO time or later than now is refused, and only a close row takes one', async (t) => {
  const { ENDED_AT } = await import('./ledger.mjs');
  assert.equal(typeof ENDED_AT, 'symbol');
  const item = scratch(t);
  const past = new Date(Date.now() - 60000).toISOString();
  for (const time of [new Date(Date.now() + 60000).toISOString(), 'yesterday', '2000-02-30T10:00:00Z', '2000-01-01']) {
    refused(() => record(item, 'close', { task: 'T1', [ENDED_AT]: time }));
  }
  refused(() => record(item, 'correction', { task: 'T1', round: 2, [ENDED_AT]: past }));
  assert.equal(fs.existsSync(ledgerFile(item)), false);
});

test('true end: the command line cannot give a close row its time', (t) => {
  const item = scratch(t);
  const r = run(item, 'close', 'task=T1', 'time=2000-01-01T00:00:00Z');
  assert.equal(r.status, 2, r.stderr);
  assert.equal(r.stderr, 'ledger: unknown field: time\n');
  assert.equal(fs.existsSync(ledgerFile(item)), false);
});
