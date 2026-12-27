import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { record } from './ledger.mjs';
import { WEEK_ARGS } from './week.mjs';
import { execute } from '../install/install.mjs';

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
  check(f, 1, ['setting undeclared T1: no worker setting', 'setting undeclared T2: unreadable worker setting', 'setting FAIL 2 problems']);
});

test('boundary: an inline row without a setting is left out', (t) => {
  const built = worker('[T1/r1] build', 'high');
  const inline = fixture(t, [built], [['T1 Build', 'done', 'S1; worker sonnet/high'], ['T2 Docs', 'done', 'S2; inline; depends on T1']]);
  check(inline, 0, ['setting OK 1 tasks']);
  // The word inside other prose does not leave a row out, and a row that declares a setting is checked against it.
  const judged = fixture(t, [built], [
    ['T1 Build', 'done', 'S1; worker sonnet/high'],
    ['T2 Docs', 'done', 'S2; edits the inline help'],
    ['T3 Notes', 'done', 'S3; inline; worker sonnet/high'],
  ]);
  check(judged, 1, ['setting undeclared T2: no worker setting', 'setting unobserved T3: no worker agent', 'setting FAIL 2 problems']);
});

test('negative: an item that only starts with inline is judged', (t) => {
  const f = fixture(t, [worker('[T1/r1] build', 'high')], [
    ['T1 Build', 'done', 'S1; worker sonnet/high'],
    ['T2 Docs', 'done', 'S2; worker; inline help text only'],
    ['T3 Notes', 'done', 'S3; inline-help'],
    ['T4 Check', 'done', 'S4; inline (docs) plus a worker for the check'],
    ['T5 Hub', 'done', 'S5; inline (hub)'],
  ]);
  const undeclared = (id) => `setting undeclared ${id}: no worker setting`;
  check(f, 1, [undeclared('T2'), undeclared('T3'), undeclared('T4'), 'setting FAIL 3 problems']);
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

test('negative: workers with no model and agents with no role are counted before the verdict', (t) => {
  const f = fixture(t, ['T1', 'T1', 'T9', 'T1', 'T1'].map((task) => worker(`[${task}/r1] build`, 'high')), [['T1 Build', 'done', 'S1; worker sonnet/high']]);
  const sub = path.join(f.home, 'projects', 'proj', 'sess-a', 'subagents');
  // a1 and a2 never got a response, a3 lost its meta file, a4 is a validator with no response.
  for (const id of ['a1', 'a2', 'a4']) fs.writeFileSync(path.join(sub, `agent-${id}.jsonl`), `${JSON.stringify({ type: 'assistant', effort: 'high' })}\n`);
  fs.rmSync(path.join(sub, 'agent-a3.meta.json'));
  fs.writeFileSync(path.join(sub, 'agent-a4.meta.json'), JSON.stringify({ agentType: 'validator', description: '[T1/r1] audit' }));
  check(f, 0, ['setting not known: 2 agents have no role, tag or model', 'setting OK 1 tasks']);
});

test('negative: a plan with task rows that would not be checked is refused', (t) => {
  const f = fixture(t, [worker('[T1/r1] build', 'high')], []);
  const table = (...rows) => ['| Task | State | Detail |', '| --- | --- | --- |', ...rows];
  const t1 = '| T1 Build | done | S1; worker sonnet/high |';
  const t2 = '| T2 Docs | pending | S2; worker sonnet/low |';
  const write = (...lines) => fs.writeFileSync(f.plan, ['# Plan', '', ...lines, ''].join('\r\n'));
  for (const [message, ...lines] of [
    ['two headings start with ## Tasks', '## Tasks completed earlier', ...table(t1), '', '## Tasks', ...table(t2)],
    ['a second task table under ## Tasks', '## Tasks', ...table(t1), '', '### Phase 2', ...table(t2)],
    ['table rows outside the first table under ## Tasks', '## Tasks', ...table(t1), '', t2],
  ]) {
    write(...lines);
    const r = report(f, '--plan', f.plan);
    assert.deepEqual([r.status, r.stdout, r.stderr], [1, '', `${message}: ${f.plan}\n`], message);
  }
  assert.equal(fs.existsSync(path.join(f.item, 'METRICS-REPORT.md')), false);
  // A longer heading, a table that lists no tasks and an example in a fence hide no task.
  write('## Tasks (as drafted)', ...table(t1), '', '| Risk | Answer |', '| --- | --- |', '| none | none |', '', '```', '## Tasks', t2, '```');
  check(f, 0, ['setting OK 1 tasks']);
});

test('boundary: a model family other than sonnet is compared by its own name', (t) => {
  const f = fixture(t, [worker('[T1/r1] build', 'high', 'claude-opus-5-5'), worker('[T2/r1] build', 'high', 'claude-haiku-5-5')], [
    ['T1 Build', 'done', 'S1; worker opus/high'],
    ['T2 Docs', 'pending', 'S2; worker sonnet/high'],
  ]);
  check(f, 1, ['setting mismatch T2 r1: declared sonnet/high, observed haiku/high', 'setting FAIL 1 problems']);
});

test('boundary: T1 and T10 keep their own agents', (t) => {
  const f = fixture(t, [worker('[T10/r1] build', 'low')], [
    ['T1 Build', 'done', 'S1; worker sonnet/high'],
    ['T10 Docs', 'pending', 'S2; worker sonnet/low'],
  ]);
  check(f, 1, ['setting unobserved T1: no worker agent', 'setting FAIL 1 problems']);
});

// ---- the installed copy ----
// The layout the installer writes, from its own file list, in a scratch profile; made once, on the first use.
let profile;
after(() => profile && fs.rmSync(path.dirname(profile), { recursive: true, force: true }));
function installedMetrics() {
  if (!profile) {
    profile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-metrics-install-')), 'profile');
    const r = execute(['--yes', '--no-tools', '--target', profile]);
    assert.equal(r.code, 0, r.out.join('\n'));
  }
  return path.join(profile, 'kaizen', 'tools', 'metrics', 'metrics.mjs');
}

// Runs one script on each argument list in turn, in one folder that is also its home: no real profile is read.
function session(script, cwd, commands) {
  const env = { ...process.env, HOME: cwd, USERPROFILE: cwd };
  for (const k of ['KAIZEN_ROLE', 'KAIZEN_ROOT', 'KAIZEN_ITEMS_ROOT']) delete env[k];
  const kaizen = path.resolve(path.dirname(script), '..', '..');
  // The folders differ between the two copies, and a command may print them.
  const plain = (text) => [[cwd, '<dir>'], [kaizen, '<kaizen>']].reduce((out, [dir, name]) =>
    [dir, dir.replace(/\\/g, '/'), dir.replace(/\\/g, '\\\\')].reduce((o, d) => o.replaceAll(d, name), out), text);
  return commands.map((args) => {
    const r = spawnSync(process.execPath, [script, ...args], { cwd, env, encoding: 'utf8' });
    return { args: args.join(' '), status: r.status, stdout: plain(r.stdout), stderr: plain(r.stderr) };
  });
}

// An items root with one finished task, and a Claude home with its session, all under relative paths.
function itemsFolder(t) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-metrics-run-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const project = path.join(base, 'claude', 'projects', 'proj');
  const item = path.join(base, 'items', '042 - Sample item');
  fs.mkdirSync(path.join(project, 'sess-a', 'subagents'), { recursive: true });
  fs.mkdirSync(item, { recursive: true });
  const at = (id, model) => `${JSON.stringify({ type: 'assistant', timestamp: '2026-01-01T00:00:00Z', effort: 'high', message: { id, model, usage: { input_tokens: 1, output_tokens: 1 } } })}\n`;
  fs.writeFileSync(path.join(project, 'sess-a.jsonl'), at('m1', 'claude-opus-5-5'));
  ['worker', 'validator'].forEach((role, i) => {
    fs.writeFileSync(path.join(project, 'sess-a', 'subagents', `agent-a${i}.jsonl`), at(`a${i}`, 'claude-sonnet-5-5'));
    fs.writeFileSync(path.join(project, 'sess-a', 'subagents', `agent-a${i}.meta.json`), JSON.stringify({ agentType: role, description: '[T1/r1] build' }));
  });
  fs.writeFileSync(path.join(item, 'STATUS.md'), ['| Task | State | Updated |', '| --- | --- | --- |', '| T1 Build | done | 2026-01-01 |', ''].join('\r\n'));
  fs.writeFileSync(path.join(base, 'tasks.json'), JSON.stringify([{ task: 'T1', type: 'bugfix' }]));
  return base;
}

const ITEM = 'items/042 - Sample item';
const HOME_ARGS = ['--claude-home', 'claude'];

test('the installed copy runs every subcommand but week as the repository does', (t) => {
  const commands = [
    [],
    ['session', 'sess-a', ...HOME_ARGS],
    ['record', ITEM, 'session', 'id=sess-a'],
    ['record', ITEM, 'close', 'task=T1'],
    ['measure', ITEM, '--task', 'T1', ...HOME_ARGS, ...['activeMs', 'reported', 'confirmed'].flatMap((f) => ['--reason', `${f}=not audited`])],
    ['report', ITEM, ...HOME_ARGS],
    ['history', '--root', 'items', ...HOME_ARGS],
    ['estimate', 'tasks.json', '--root', 'items', ...HOME_ARGS],
    ['findings', ITEM],
    ['runs', ITEM],
    ['board-check', ITEM],
    ['baseline', 'items', '--since', '2026-01-02T00:00:00Z'],
  ];
  const repo = session(metrics, itemsFolder(t), commands);
  assert.deepEqual(session(installedMetrics(), itemsFolder(t), commands), repo);
  // Each subcommand did its work, so the two copies agree on more than a refusal.
  assert.deepEqual(repo.filter((r) => r.status !== 0).map((r) => r.args), ['']);
  assert.ok(repo[0].stderr.includes(`\n       ${WEEK_ARGS}\n`), repo[0].stderr);
});

test('negative: week in the installed copy says it runs from the repository only and exits 1', (t) => {
  const base = itemsFolder(t);
  const [bare, full] = session(installedMetrics(), base, [['week'], ['week', '--out', 'out', '--root', 'items', ...HOME_ARGS]]);
  for (const r of [bare, full]) assert.deepEqual([r.status, r.stdout, r.stderr], [1, '', 'week: runs from the Kaizen repository only\n'], r.args);
  assert.ok(!fs.existsSync(path.join(base, 'out')), 'nothing is written');
});

test('week in the repository writes its report', (t) => {
  const base = itemsFolder(t);
  const [r] = session(metrics, base, [['week', '--out', 'out', '--root', 'items', ...HOME_ARGS]]);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.readdirSync(path.join(base, 'out')).some((f) => f.startsWith('WEEKLY-REPORT-')), r.stdout);
});
