import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { record } from './ledger.mjs';

const metrics = fileURLToPath(new URL('./metrics.mjs', import.meta.url));

const line = (id, model, effort) => JSON.stringify({ type: 'assistant', effort, message: { id, model, usage: { input_tokens: 1, output_tokens: 1 } } });
const worker = (description, effort, model = 'claude-sonnet-5-5') => ({ role: 'worker', description, model, effort });

// An item whose ledger lists one session with the given subagents, plus a plan with the given [task, state, detail] rows.
function fixture(t, agents, rows) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-metrics-cli-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'claude');
  const sub = path.join(home, 'projects', 'proj', 'sess-a', 'subagents');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(home, 'projects', 'proj', 'sess-a.jsonl'), `${line('m1', 'claude-opus-5-5', 'high')}\n`);
  agents.forEach((a, i) => {
    fs.writeFileSync(path.join(sub, `agent-a${i}.jsonl`), `${line(`a${i}`, a.model, a.effort)}\n`);
    fs.writeFileSync(path.join(sub, `agent-a${i}.meta.json`), JSON.stringify({ agentType: a.role, description: a.description }));
  });
  const item = path.join(base, '042 Sample item');
  fs.mkdirSync(item);
  record(item, 'session', { id: 'sess-a' });
  const plan = path.join(base, 'PLAN.md');
  const table = (list) => ['| Task | State | Validator | Expected | Detail | Updated |', '| --- | --- | --- | --- | --- | --- |',
    ...list.map(([task, state, detail]) => `| ${task} | ${state} | \`node --test\` | \`# fail 0\` | ${detail} | 2026-01-01 |`)];
  fs.writeFileSync(plan, ['# Plan', '', '## Tasks', ...table(rows), '', '## Final review', ...table([['A1 Final check', 'pending', 'no setting here']]), ''].join('\r\n'));
  return { base, home, item, plan };
}

const report = ({ item, home }, ...args) => spawnSync(process.execPath, [metrics, 'report', item, '--claude-home', home, ...args], { encoding: 'utf8' });
const written = ({ item }) => fs.readFileSync(path.join(item, 'METRICS-REPORT.md'), 'utf8');
// The lines under `## Worker setting`, without the blank ones.
const settingSection = (md) => /^## Worker setting\n([\s\S]*?)(?=^## )/m.exec(md)?.[1].split('\n').filter(Boolean);

// The exit code, what was printed after the `wrote` line, and the report section, which hold the same lines.
function check(f, status, lines) {
  const r = report(f, '--plan', f.plan);
  assert.equal(r.status, status, r.stderr);
  assert.equal(r.stderr, '');
  assert.deepEqual(r.stdout.split('\n').filter(Boolean), [`wrote ${path.join(f.item, 'METRICS-REPORT.md')}`, ...lines]);
  assert.deepEqual(settingSection(written(f)), lines);
}

test('boundary: all declared settings observed prints setting OK and exits 0', (t) => {
  const f = fixture(t, [worker('[T1/r1] build', 'high'), worker('[T2/r1] build', 'low')], [
    ['T1 Build', 'done', 'S1; worker sonnet/high; risk high'],
    ['**T2** Docs', 'pending', 'S2; worker sonnet/low'],
  ]);
  check(f, 0, ['setting OK 2 tasks']);
});

test('boundary: relaunch declared list accepts both', (t) => {
  const f = fixture(t, [worker('[T1/r1] build', 'low'), worker('[T1/r2] rebuild', 'high')], [
    ['T1 Build', 'done', 'S1; worker sonnet/low -> sonnet/high (worker-failed)'],
  ]);
  check(f, 0, ['setting OK 1 tasks']);
});

test('negative: declared low observed high prints mismatch and exits 1', (t) => {
  const f = fixture(t, [worker('[T1/r1] build', 'low'), worker('[T1/r2] rebuild', 'high'), worker('[T1/r2] rebuild again', 'high')], [
    ['T1 Build', 'done', 'S1; worker sonnet/low'],
  ]);
  check(f, 1, ['setting mismatch T1 r2: declared sonnet/low, observed sonnet/high', 'setting FAIL 1 problems']);
});

test('negative: declared task without worker prints unobserved', (t) => {
  const f = fixture(t, [worker('[T1/r1] build', 'high'), { ...worker('[T2/r1] audit', 'high'), role: 'validator' }], [
    ['T1 Build', 'done', 'S1; worker sonnet/high'],
    ['T2 Docs', 'pending', 'S2; worker sonnet/high'],
  ]);
  check(f, 1, ['setting unobserved T2: no worker agent', 'setting FAIL 1 problems']);
});

test('negative: undeclared task ids are ignored', (t) => {
  const f = fixture(t, [worker('[T1/r1] build', 'high'), worker('[T9/r1] other plan', 'max', 'claude-opus-5-5'), worker('[T3/r1] dropped', 'low'), worker('chore', 'low')], [
    ['T1 Build', 'done', 'S1; worker sonnet/high'],
    ['T3 Gone', 'dropped', 'no longer needed'],
  ]);
  check(f, 0, ['setting OK 1 tasks']);
});

test('negative: a row without a readable worker setting prints undeclared and exits 1', (t) => {
  const f = fixture(t, [worker('[T1/r1] build', 'high'), worker('[T2/r1] build', 'high')], [
    ['T1 Build', 'done', 'S1; worker; risk high'],
    ['T2 Docs', 'pending', 'S2; worker sonnet/ultra'],
  ]);
  check(f, 1, ['setting undeclared T1: no worker setting', 'setting undeclared T2: no worker setting', 'setting FAIL 2 problems']);
});

test('negative: no plan prints no worker setting section', (t) => {
  const f = fixture(t, [worker('[T1/r1] build', 'high')], [['T1 Build', 'done', 'S1; worker sonnet/low']]);
  const r = report(f);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `wrote ${path.join(f.item, 'METRICS-REPORT.md')}\n`);
  assert.doesNotMatch(written(f), /^## Worker setting$|^setting /m);
});

test('negative: a plan that cannot be checked is an error and writes no report', (t) => {
  const f = fixture(t, [worker('[T1/r1] build', 'high')], []);
  const noTable = path.join(f.base, 'NO-TABLE.md');
  fs.writeFileSync(noTable, '# Plan\n\n## Tasks\n- T1: build\n');
  for (const [plan, message] of [[noTable, /^no task table under ## Tasks: /], [path.join(f.base, 'absent.md'), /ENOENT/]]) {
    const r = report(f, '--plan', plan);
    assert.equal(r.status, 1, plan);
    assert.match(r.stderr, message);
    assert.equal(r.stdout, '');
  }
  const usage = report(f, '--plan');
  assert.equal(usage.status, 1);
  assert.match(usage.stderr, /^usage:[\s\S]*report <item-dir>.*\[--plan <plan\.md>\]/);
  assert.equal(fs.existsSync(path.join(f.item, 'METRICS-REPORT.md')), false);
});

test('boundary: ledger sessions that were not found are named before the verdict, which they do not change', (t) => {
  const rows = [['T1 Build', 'done', 'S1; worker sonnet/high']];
  const ok = fixture(t, [worker('[T1/r1] build', 'high')], rows);
  for (const id of ['sess-gone', 'sess-lost']) record(ok.item, 'session', { id });
  check(ok, 0, ['setting not seen: 2 sessions of the ledger were not found', 'setting OK 1 tasks']);
  const bad = fixture(t, [worker('[T1/r1] build', 'low')], rows);
  record(bad.item, 'session', { id: 'sess-gone' });
  check(bad, 1, ['setting mismatch T1 r1: declared sonnet/high, observed sonnet/low', 'setting not seen: 1 sessions of the ledger were not found', 'setting FAIL 1 problems']);
});
