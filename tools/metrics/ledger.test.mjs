import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { record, readLedger, parseCodexLog, main } from './ledger.mjs';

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
