import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const report = fileURLToPath(new URL('./guard-report.mjs', import.meta.url));
const core = pathToFileURL(fileURLToPath(new URL('./guard-core.mjs', import.meta.url))).href;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-guard-report-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const newHome = () => fs.mkdtempSync(path.join(root, 'home-'));
const run = (home) => spawnSync(process.execPath, [report], { encoding: 'utf8', env: { ...process.env, KAIZEN_GUARD_HOME: home } });
const writeLog = (home, lines) => {
  fs.mkdirSync(path.join(home, 'logs'), { recursive: true });
  fs.writeFileSync(path.join(home, 'logs', 'guards.jsonl'), lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
};
let tick = 0;
const entry = (guard, rule, verdict, session, extra = {}) => ({
  time: new Date(Date.UTC(2026, 11, 1, 0, 0, tick++)).toISOString(), session, caller: 'main', guard, rule, verdict, hatch: null, allowlist: null, reason: `${rule} reason`, ...extra,
});

test('counts per guard and rule, distinct sessions, hatch and allowlist uses', () => {
  const home = newHome();
  writeLog(home, [
    entry('danger-guard', 'push', 'would-deny', 's1'),
    entry('danger-guard', 'push', 'would-deny', 's2'),
    entry('danger-guard', 'rm-outside', 'would-deny', 's2'),
    entry('danger-guard', 'push', 'deny', 's2'),
    entry('danger-guard', 'push', 'allow', 's3', { hatch: 'owner said "push it"' }),
    entry('danger-guard', 'rm-outside', 'allow', 's3', { allowlist: 'reviewed' }),
    entry('commit-guard', 'conventional', 'would-deny', 's3'),
    entry('commit-guard', 'conventional', 'info', 's1'),
  ]);
  const r = run(home);
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.split('\n');
  assert.equal(lines.find((l) => /^sessions: /.test(l)), 'sessions: 3', 'the first sessions line is the total');
  const section = (name) => {
    const start = lines.indexOf(`guard ${name}`);
    assert.ok(start >= 0, `section for ${name}`);
    const next = lines.findIndex((l, i) => i > start && l.startsWith('guard '));
    return lines.slice(start, next < 0 ? undefined : next);
  };
  const danger = section('danger-guard');
  assert.ok(danger.includes('  would-deny: 3'));
  assert.ok(danger.includes('  sessions: 3'));
  assert.ok(danger.includes('  hatch uses: 1'));
  assert.ok(danger.includes('  allowlist uses: 1'));
  assert.ok(danger.includes('  rule push: allow 1, deny 1, would-deny 2'));
  assert.ok(danger.includes('  rule rm-outside: allow 1, would-deny 1'));
  const commit = section('commit-guard');
  assert.ok(commit.includes('  would-deny: 1'));
  assert.ok(commit.includes('  sessions: 2'));
  assert.ok(commit.includes('  hatch uses: 0'));
  assert.ok(commit.includes('  rule conventional: info 1, would-deny 1'));
});

test('the last 10 would-deny lines of each guard are listed, oldest first, with no command text', () => {
  const home = newHome();
  const lines = [];
  for (let i = 0; i < 12; i++) lines.push(entry('danger-guard', `rule-${i}`, 'would-deny', `s${i % 2}`, i === 11 ? { command: 'rm -rf /data/secret-folder', reason: 'line one\nline two\tend', tokenClass: 'github-token' } : {}));
  lines.push(entry('commit-guard', 'conventional', 'would-deny', 's0'));
  writeLog(home, lines);
  const out = run(home).stdout;
  assert.ok(!out.includes('secret-folder'), 'no command text');
  assert.ok(!out.includes('rm -rf'));
  const printed = out.split('\n').filter((l) => /^ {4}\d{4}-/.test(l));
  assert.equal(printed.length, 11, '10 for danger-guard, 1 for commit-guard');
  assert.ok(!out.includes('rule=rule-0 ') && !out.includes('rule=rule-1 '), 'the two oldest are cut');
  assert.ok(out.includes('rule=rule-2 '));
  assert.ok(out.indexOf('rule=rule-2 ') < out.indexOf('rule=rule-11 '));
  const last = printed.find((l) => l.includes('rule=rule-11 '));
  assert.match(last, /caller=main session=s1 token=github-token reason: line one line two end$/);
});

test('a missing, empty or unreadable log prints no data and exits 3', () => {
  const missing = run(newHome());
  assert.equal(missing.status, 3);
  assert.match(missing.stdout, /no data/);
  const empty = newHome();
  writeLog(empty, ['']);
  assert.equal(run(empty).status, 3);
  assert.match(run(empty).stdout, /no data/);
  const garbage = newHome();
  writeLog(garbage, ['not json', '[]', '{"guard":1}']);
  const r = run(garbage);
  assert.equal(r.status, 3);
  assert.match(r.stdout, /no data/);
  const dir = newHome();
  fs.mkdirSync(path.join(dir, 'logs', 'guards.jsonl'), { recursive: true }); // a folder where the log should be
  const bad = run(dir);
  assert.equal(bad.status, 3);
  assert.match(bad.stderr, /cannot read/);
});

test('lines that are not log entries are skipped and counted', () => {
  const home = newHome();
  writeLog(home, [entry('danger-guard', 'push', 'would-deny', 's1'), 'torn line {', '{"x":1}']);
  const r = run(home);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /skipped lines: 2/);
  assert.match(r.stdout, /would-deny: 1/);
});

test('it reads the log a real guard wrote', () => {
  const home = newHome();
  const guard = path.join(root, 'real-guard.mjs');
  fs.writeFileSync(guard, `import { runGuard } from ${JSON.stringify(core)};
runGuard({ name: 'real-guard', rules: [{ name: 'bad-thing', check: (c) => String(c.input.tool_input.command).includes('BAD') && { verdict: 'deny', reason: 'bad thing found' } }] });
`);
  for (const session of ['a', 'a', 'b']) {
    const input = JSON.stringify({ session_id: session, tool_name: 'Bash', tool_input: { command: 'echo BAD' } });
    assert.equal(spawnSync(process.execPath, [guard], { input, env: { ...process.env, KAIZEN_GUARD_HOME: home } }).status, 0);
  }
  const r = run(home);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^sessions: 2$/m);
  assert.match(r.stdout, /^guard real-guard$/m);
  assert.match(r.stdout, /^ {2}would-deny: 3$/m);
  assert.match(r.stdout, /^ {2}rule bad-thing: would-deny 3$/m);
  assert.ok(!r.stdout.includes('echo BAD'));
});

// A fixed log with each kind of line the report reads; its plain report is pinned byte for byte.
const pinnedLog = [
  '{"time":"2026-12-01T08:00:00.000Z","session":"s1","caller":"main","guard":"surface-guard","rule":"outside-surface","verdict":"would-deny","hatch":null,"allowlist":null,"reason":"outside the surface"}',
  'torn line {',
  '',
  '{"time":"2026-12-01T08:00:01.000Z","session":"s2","caller":"worker:a1","guard":"commit-guard","rule":"conventional","verdict":"info","hatch":"owner","allowlist":"reviewed","reason":"x"}',
  '{"time":"2026-12-01T08:00:02.000Z","session":"s2","caller":"main","guard":"surface-guard","rule":"outside-surface","verdict":"would-deny","hatch":null,"allowlist":null,"reason":"tab\\there","tokenClass":"github-token"}',
];

test('with no option the output and the exit code are the ones of the plain report, byte for byte', () => {
  const home = newHome();
  writeLog(home, pinnedLog);
  fs.writeFileSync(path.join(home, 'logs', 'guard-verdicts.jsonl'), 'not read by the plain report\n');
  const r = run(home);
  assert.equal(r.status, 0);
  assert.equal(r.stderr, '');
  assert.equal(r.stdout, [
    `log: ${path.join(home, 'logs', 'guards.jsonl')}`,
    'sessions: 2',
    'skipped lines: 1',
    'guard commit-guard',
    '  would-deny: 0',
    '  sessions: 1',
    '  hatch uses: 1',
    '  allowlist uses: 1',
    '  rule conventional: info 1',
    'guard surface-guard',
    '  would-deny: 2',
    '  sessions: 2',
    '  hatch uses: 0',
    '  allowlist uses: 0',
    '  rule outside-surface: would-deny 2',
    '  last would-deny:',
    '    2026-12-01T08:00:00.000Z rule=outside-surface caller=main session=s1 reason: outside the surface',
    '    2026-12-01T08:00:02.000Z rule=outside-surface caller=main session=s2 token=github-token reason: tab here',
    '',
  ].join('\n'));
  const none = run(newHome());
  assert.deepEqual([none.status, none.stdout, none.stderr], [3, 'no data\n', '']);
});

// ---- the readiness count of one rule: --ready, --judge and readiness() ----

const RULE = 'surface-guard/outside-surface';
const at = (second) => new Date(Date.UTC(2026, 11, 1, 10, 0, second)).toISOString();
// The would-deny line of one case of the rule: a higher second is a newer case.
const stop = (second, extra = {}) => ({
  time: at(second), session: `s${second}`, caller: 'main', guard: 'surface-guard', rule: 'outside-surface', verdict: 'would-deny', hatch: null, allowlist: null, reason: `reason ${second}`, ...extra,
});
const keyOf = (line) => `${line.time}|${line.session}`;
const said = (line, verdict = 'right', extra = {}) => ({ time: at(3000), guard: line.guard, rule: line.rule, case: keyOf(line), verdict, why: 'checked in the transcript', ...extra });
const stops = (n, from = 1) => Array.from({ length: n }, (_, i) => stop(from + i));

const logFile = (home) => path.join(home, 'logs', 'guards.jsonl');
const verdictFile = (home) => path.join(home, 'logs', 'guard-verdicts.jsonl');
const asLines = (lines) => lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n';
const homeWith = (log, verdicts) => {
  const home = newHome();
  if (log) writeLog(home, log);
  if (verdicts) {
    fs.mkdirSync(path.join(home, 'logs'), { recursive: true });
    fs.writeFileSync(verdictFile(home), asLines(verdicts));
  }
  return home;
};
const cli = (home, ...args) => spawnSync(process.execPath, [report, ...args], { encoding: 'utf8', env: { ...process.env, KAIZEN_GUARD_HOME: home } });
const ready = (home, rule = RULE) => {
  const r = cli(home, '--ready', rule);
  assert.equal(r.stderr, '', 'nothing on stderr');
  return { status: r.status, lines: r.stdout.replace(/\n$/, '').split('\n') };
};
const assertNotReady = (home, count, ...reasons) => {
  const r = ready(home);
  assert.equal(r.status, 1, r.lines.join('\n'));
  assert.equal(r.lines[0], `NOT READY ${count}/10`);
  for (const reason of reasons) assert.ok(r.lines.includes(`reason: ${reason}`), `lacks "${reason}" in:\n${r.lines.join('\n')}`);
  return r.lines;
};
const listed = (lines) => (lines.includes('cases to judge:') ? lines.slice(lines.indexOf('cases to judge:') + 1).filter((l) => l.startsWith('  ')) : []);

test('10 cases judged right and none wrong is READY, exit 0', () => {
  const log = stops(10);
  assert.deepEqual(ready(homeWith(log, log.map((l) => said(l)))), { status: 0, lines: ['READY 10/10'] });
});

test('9 cases judged right is NOT READY 9/10', () => {
  const log = stops(9);
  const home = homeWith(log, log.map((l) => said(l)));
  assert.deepEqual(ready(home), { status: 1, lines: ['NOT READY 9/10', 'reason: the log has no more cases: 9 judged right'] });
});

test('two lines with the same time and session are one case and need one verdict', () => {
  const log = stops(9);
  const nine = homeWith([...log, log[8]], log.map((l) => said(l)));
  assertNotReady(nine, 9);
  const ten = stops(10);
  assert.deepEqual(ready(homeWith([...ten, ten[0]], ten.map((l) => said(l)))), { status: 0, lines: ['READY 10/10'] });
});

test('one case logged with two reasons is listed once, with both', () => {
  const home = homeWith([stop(1, { reason: 'first reason' }), stop(1, { reason: 'second reason' })]);
  const lines = assertNotReady(home, 0);
  assert.deepEqual(listed(lines), [`  ${keyOf(stop(1))} reason: first reason / second reason`]);
});

test('a wrong stop newer than 10 right ones gives NOT READY 0/10', () => {
  const log = stops(11);
  const home = homeWith(log, [...log.slice(0, 10).map((l) => said(l)), said(log[10], 'wrong')]);
  const lines = assertNotReady(home, 0, `the case ${keyOf(log[10])} was judged wrong`);
  assert.deepEqual(listed(lines), [], 'cases older than a wrong stop cannot count');
});

test('an unjudged newest case gives NOT READY 0/10, and judging the older ones does not help', () => {
  const log = stops(11);
  const home = homeWith(log, log.slice(0, 10).map((l) => said(l)));
  const lines = assertNotReady(home, 0, `the case ${keyOf(log[10])} is not judged`);
  assert.deepEqual(listed(lines), [`  ${keyOf(log[10])} reason: reason 11`]);
});

test('the count stops at 10 right cases, so an older wrong stop does not count', () => {
  const log = stops(11);
  const home = homeWith(log, [said(log[0], 'wrong'), ...log.slice(1).map((l) => said(l))]);
  assert.deepEqual(ready(home), { status: 0, lines: ['READY 10/10'] });
});

test('not-real is stepped over: it does not end the count and is not counted', () => {
  const log = stops(11);
  const through = homeWith(log, log.map((l, i) => said(l, i === 5 ? 'not-real' : 'right')));
  assert.deepEqual(ready(through), { status: 0, lines: ['READY 10/10'] });
  const short = stops(10);
  assertNotReady(homeWith(short, short.map((l, i) => said(l, i === 9 ? 'not-real' : 'right'))), 9);
});

test('cases are ordered by the parsed time, not by their place in the file or the text of the time', () => {
  const log = stops(11);
  const verdicts = log.map((l, i) => said(l, i === 10 ? 'wrong' : 'right'));
  assertNotReady(homeWith([log[10], ...log.slice(0, 10)], verdicts), 0);
  // 12:00:05+02:00 is 10:00:05Z: newer than second 1, older than second 6, although its text sorts after both
  const offset = stop(0, { time: '2026-12-01T12:00:05+02:00', session: 'offset' });
  const rest = [stop(1), ...stops(10, 6)];
  const home = homeWith([...rest, offset], [...rest.map((l) => said(l, l.session === 's1' ? 'wrong' : 'right')), said(offset)]);
  assert.deepEqual(ready(home), { status: 0, lines: ['READY 10/10'] });
  // 08:01:00-02:00 is 10:01:00Z: the newest case, although its text sorts before all the others
  const late = stop(0, { time: '2026-12-01T08:01:00-02:00', session: 'late' });
  const ten = stops(10);
  assertNotReady(homeWith([late, ...ten], [...ten.map((l) => said(l)), said(late, 'wrong')]), 0, `the case ${keyOf(late)} was judged wrong`);
});

test('at the same time the later line in the file is the newer case', () => {
  const older = stops(9);
  const a = stop(20, { session: 'a' });
  const b = stop(20, { session: 'b' });
  const verdicts = [...older.map((l) => said(l)), said(a), said(b, 'wrong')];
  assertNotReady(homeWith([...older, a, b], verdicts), 0);
  assertNotReady(homeWith([...older, b, a], verdicts), 1);
});

test('only the would-deny lines of that guard and that rule are cases', () => {
  const log = stops(10);
  const noise = [
    stop(50, { verdict: 'deny' }), stop(51, { verdict: 'allow' }), stop(52, { verdict: 'info' }),
    stop(53, { rule: 'other-rule' }), stop(54, { guard: 'other-guard' }),
    stop(55, { rule: 'other-rule', time: 'no time' }),
  ];
  assert.deepEqual(ready(homeWith([...log, ...noise], log.map((l) => said(l)))), { status: 0, lines: ['READY 10/10'] });
});

test('a rule with no case at all is NOT READY 0/10 and the log is said to have none', () => {
  for (const [home, rule] of [
    [homeWith(stops(3)), 'surface-guard/no-such-rule'],
    [homeWith(stops(3)), 'constructor/constructor'],
    [homeWith(stops(3)), '__proto__/toString'],
    [newHome(), RULE],
  ]) {
    assert.deepEqual(ready(home, rule), { status: 1, lines: ['NOT READY 0/10', `reason: the log has no would-deny of ${rule}`] });
  }
});

test('a damaged verdict line gives NOT READY whatever the count, and is named by its number', () => {
  const log = stops(10);
  const good = said(log[0]);
  const without = (field) => { const v = { ...good }; delete v[field]; return v; };
  const bad = [
    ['not json', 'not a JSON object'],
    ['null', 'not a JSON object'],
    ['[1]', 'not a JSON object'],
    ...['time', 'guard', 'rule', 'case', 'verdict', 'why'].map((f) => [without(f), `no ${f}`]),
    [{ ...good, why: 5 }, 'no why'],
    [{ ...good, verdict: 'maybe' }, 'unknown verdict'],
    [{ ...good, verdict: 'constructor' }, 'unknown verdict'],
    [{ ...good, why: '' }, 'empty reason'],
    [{ ...good, why: ' \t\n ' }, 'empty reason'],
    [{ ...good, time: 'yesterday' }, 'its time does not parse'],
    [{ ...good, case: 'no separator' }, 'its case does not parse'],
    [{ ...good, case: 'yesterday|s1' }, 'its case does not parse'],
    [{ ...good, case: `${at(900)}|nobody` }, 'its case is not in the log for that guard and rule'],
    [{ ...good, rule: 'other-rule' }, 'its case is not in the log for that guard and rule'],
    [{ ...good, guard: 'other-guard' }, 'its case is not in the log for that guard and rule'],
    [good, 'a second verdict of the same case'],
    [{ ...good, verdict: 'wrong' }, 'a second verdict of the same case'],
  ];
  for (const [line, why] of bad) {
    const home = homeWith(log, [...log.map((l) => said(l)), line]);
    assertNotReady(home, 10, `verdict line 11 is damaged: ${why}`);
  }
});

test('a verdict of another rule, about its own case, changes nothing', () => {
  const log = stops(10);
  const other = stop(40, { guard: 'other-guard', rule: 'other-rule' });
  const home = homeWith([...log, other], [said(other, 'wrong'), ...log.map((l) => said(l))]);
  assert.deepEqual(ready(home), { status: 0, lines: ['READY 10/10'] });
});

test('two verdicts written for one case, as two judgments at one moment would, are NOT READY', () => {
  const log = stops(10);
  const home = homeWith(log, [...log.map((l) => said(l)), said(log[9])]);
  assertNotReady(home, 10, 'verdict line 11 is damaged: a second verdict of the same case');
});

test('a verdict file whose last line is cut is NOT READY', () => {
  const log = stops(10);
  const home = homeWith(log, log.map((l) => said(l)));
  fs.appendFileSync(verdictFile(home), '{"time":"2026-12-01T10:5');
  assertNotReady(home, 10, 'verdict line 11 is damaged: not a JSON object');
});

test('a damaged line of the log is counted and named, and does not change the count', () => {
  const log = stops(10);
  const verdicts = log.map((l) => said(l));
  const one = homeWith([...log.slice(0, 2), 'torn {', ...log.slice(2)], verdicts);
  assert.deepEqual(ready(one), { status: 0, lines: ['READY 10/10', 'damaged log lines: 1 (line 3)'] });
  const two = homeWith(['', '{"x":1}', ...log.slice(0, 3), '[]', ...log.slice(3, 9)], verdicts.slice(0, 9));
  const lines = assertNotReady(two, 9);
  assert.ok(lines.includes('damaged log lines: 2 (lines 2, 6)'), lines.join('\n'));
});

test('a log whose last line is cut is NOT READY', () => {
  const log = stops(10);
  const home = homeWith(log, log.map((l) => said(l)));
  fs.appendFileSync(logFile(home), '{"time":"2026-12-01T10:5');
  const lines = assertNotReady(home, 10, 'the last line of the log is cut (line 11)');
  assert.ok(lines.includes('damaged log lines: 1 (line 11)'));
  // a whole entry that only lacks its line end is not cut
  fs.writeFileSync(logFile(home), asLines(log).slice(0, -1));
  assert.deepEqual(ready(home), { status: 0, lines: ['READY 10/10'] });
});

test('a would-deny of the rule whose time does not parse is named and gives NOT READY', () => {
  const log = stops(10);
  for (const time of ['yesterday', '1', '2026-12-01', '2026-12-01T10:00:00', undefined, 12]) {
    const home = homeWith([...log, stop(20, { time })], log.map((l) => said(l)));
    assertNotReady(home, 10, 'log line 11: the time of a would-deny of this rule does not parse');
  }
});

test('a log or a verdict file that cannot be read is NOT READY with the reason, never READY', () => {
  const log = stops(10);
  const verdictDir = homeWith(log);
  fs.mkdirSync(verdictFile(verdictDir));
  const logDir = newHome();
  fs.mkdirSync(logFile(logDir), { recursive: true });
  for (const [home, file] of [[verdictDir, verdictFile(verdictDir)], [logDir, logFile(logDir)]]) {
    const lines = assertNotReady(home, 0);
    assert.ok(lines[1].startsWith(`reason: cannot read ${file}: `), lines[1]);
    assert.equal(lines.length, 2);
  }
});

test('NOT READY lists at most the next 5 cases to judge, newest first', () => {
  const log = stops(8);
  const lines = assertNotReady(homeWith(log), 0);
  assert.deepEqual(listed(lines), [8, 7, 6, 5, 4].map((n) => `  ${at(n)}|s${n} reason: reason ${n}`));
});

test('the list skips judged cases, and ends at a wrong stop or where 10 right are reached', () => {
  const log = stops(5);
  const wrong = homeWith(log, [said(log[1], 'wrong'), said(log[3])]);
  assert.deepEqual(listed(assertNotReady(wrong, 0)), [5, 3].map((n) => `  ${at(n)}|s${n} reason: reason ${n}`));
  const many = stops(13);
  const full = homeWith(many, many.slice(2, 12).map((l) => said(l)));
  assert.deepEqual(listed(assertNotReady(full, 0)), [`  ${at(13)}|s13 reason: reason 13`]);
});

test('control characters of the log are printed as the plain report prints them', () => {
  const home = homeWith([stop(1, { session: 'a\u001bb', reason: 'line one\nline two\tend\u0007' })]);
  assert.deepEqual(listed(assertNotReady(home, 0)), [`  ${at(1)}|a b reason: line one line two end`]);
});

const judge = (home, key, verdict = 'right', why = 'checked in the transcript', rule = RULE) => cli(home, '--judge', rule, '--case', key, '--verdict', verdict, '--why', why);
const written = (home) => (fs.existsSync(verdictFile(home)) ? fs.readFileSync(verdictFile(home), 'utf8') : null);

test('--judge appends one line with time, guard, rule, case, verdict and why', () => {
  const home = homeWith(stops(2));
  const key = keyOf(stop(2));
  const before = Date.now();
  const r = judge(home, key, 'not-real', 'a probe of the guard');
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, `recorded: not-real ${key}\n`, '']);
  const text = written(home);
  assert.ok(text.endsWith('\n') && text.split('\n').length === 2, 'one line with its end');
  const { time, ...rest } = JSON.parse(text);
  assert.deepEqual(rest, { guard: 'surface-guard', rule: 'outside-surface', case: key, verdict: 'not-real', why: 'a probe of the guard' });
  assert.equal(new Date(time).toISOString(), time);
  assert.ok(Date.parse(time) >= before && Date.parse(time) <= Date.now(), 'the time of the judgment');
});

test('--judge adds the missing line end of the last line first', () => {
  const home = homeWith(stops(2));
  const first = JSON.stringify(said(stop(1)));
  fs.writeFileSync(verdictFile(home), first);
  assert.equal(judge(home, keyOf(stop(2))).status, 0);
  const lines = written(home).split('\n');
  assert.deepEqual([lines.length, lines[0], JSON.parse(lines[1]).case, lines[2]], [3, first, keyOf(stop(2)), '']);
});

test('a listed case can be copied into --case, and 10 judgments make the rule READY', () => {
  const home = homeWith(stops(10));
  for (let i = 0; i < 2; i++) {
    for (const line of listed(ready(home).lines)) assert.equal(judge(home, line.trim().split(' reason: ')[0]).status, 0);
  }
  assert.deepEqual(ready(home), { status: 0, lines: ['READY 10/10'] });
});

test('--judge refuses a case it may not judge and a reason it may not keep, with nothing written', () => {
  const token = ['gh', 'p_', 'a'.repeat(36)].join('');
  const other = stop(3, { rule: 'other-rule' });
  const allowed = stop(4, { verdict: 'allow' });
  const badTime = stop(5, { time: 'yesterday' });
  const log = [stop(1), stop(2), other, allowed, badTime];
  const refusals = [
    [keyOf(stop(9)), 'right', 'ok', 'the log has no would-deny of surface-guard/outside-surface with that case'],
    [keyOf(other), 'right', 'ok', 'the log has no would-deny of surface-guard/outside-surface with that case'],
    [keyOf(allowed), 'right', 'ok', 'the log has no would-deny of surface-guard/outside-surface with that case'],
    [keyOf(badTime), 'right', 'ok', 'the time of that case does not parse'],
    [keyOf(stop(1)), 'wrong', 'ok', 'that case already has a verdict'],
    [keyOf(stop(2)), 'right', '', 'the reason is empty'],
    [keyOf(stop(2)), 'right', ' \t\n\u0007 ', 'the reason is empty'],
    [keyOf(stop(2)), 'right', `saw ${token} there`, 'the reason holds a token (github-token)'],
  ];
  for (const [key, verdict, why, message] of refusals) {
    const home = homeWith(log, [said(stop(1))]);
    const before = written(home);
    const r = judge(home, key, verdict, why);
    assert.deepEqual([r.status, r.stdout, r.stderr], [2, '', `guard-report: ${message}\n`], `${key} ${why}`);
    assert.ok(!r.stderr.includes(token));
    assert.equal(written(home), before);
  }
});

test('--judge refuses when a file cannot be read', () => {
  const verdictDir = homeWith(stops(1));
  fs.mkdirSync(verdictFile(verdictDir));
  const logDir = newHome();
  fs.mkdirSync(logFile(logDir), { recursive: true });
  for (const [home, file] of [[verdictDir, verdictFile(verdictDir)], [logDir, logFile(logDir)]]) {
    const r = judge(home, keyOf(stop(1)));
    assert.equal(r.status, 2);
    assert.ok(r.stderr.startsWith(`guard-report: cannot read ${file}: `), r.stderr);
  }
  assert.ok(!fs.existsSync(verdictFile(logDir)));
});

test('wrong or missing options print the usage and exit 2, with nothing written', () => {
  const key = keyOf(stop(1));
  const full = ['--judge', RULE, '--case', key, '--verdict', 'right', '--why', 'ok'];
  const wrong = [
    ['--help'], ['ready'], ['--ready'], ['--ready', 'surface-guard'], ['--ready', 'a/b/c'], ['--ready', '/b'], ['--ready', 'a/'],
    ['--ready', RULE, 'extra'], ['--ready', RULE, '--ready', RULE], ['--ready', RULE, '--why', 'ok'], ['--ready', RULE, '--constructor', 'x'],
    ['--judge', RULE], full.slice(0, 6), full.slice(0, 7), [...full.slice(0, 4), ...full.slice(6)], [...full, '--verdict', 'wrong'], [...full, '--ready', RULE],
    ['--case', key, '--verdict', 'right', '--why', 'ok'],
    full.map((a) => (a === 'right' ? 'maybe' : a)), full.map((a) => (a === 'right' ? 'constructor' : a)),
  ];
  const usage = [
    'usage: node guard-report.mjs',
    '       node guard-report.mjs --ready <guard>/<rule>',
    '       node guard-report.mjs --judge <guard>/<rule> --case "<time>|<session>" --verdict right|wrong|not-real --why "<text>"',
    '',
  ].join('\n');
  const home = homeWith(stops(1));
  for (const args of wrong) {
    const r = cli(home, ...args);
    assert.deepEqual([r.status, r.stdout, r.stderr], [2, '', usage], args.join(' '));
  }
  assert.equal(written(home), null);
});

test('importing the module prints nothing, does not exit, and readiness reads the home it is given', () => {
  const log = stops(10);
  const given = homeWith(log, log.map((l) => said(l)));
  const code = `const m = await import(${JSON.stringify(pathToFileURL(report).href)});
const a = m.readiness(process.argv[1], 'surface-guard', 'outside-surface');
const b = m.readiness(process.argv[1], 'surface-guard', 'constructor');
console.log(JSON.stringify([a, b]));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code, given], { encoding: 'utf8', env: { ...process.env, KAIZEN_GUARD_HOME: newHome() } });
  assert.equal(r.stderr, '');
  assert.equal(r.status, 0);
  assert.equal(r.stdout, `${JSON.stringify([
    { ready: true, count: 10, lines: ['READY 10/10'] },
    { ready: false, count: 0, lines: ['NOT READY 0/10', 'reason: the log has no would-deny of surface-guard/constructor'] },
  ])}\n`);
});

test('the command also runs when it is started through a junction or a link', () => {
  const dir = fs.mkdtempSync(path.join(root, 'linked-'));
  const real = path.join(dir, 'real');
  const link = path.join(dir, 'link');
  fs.mkdirSync(real);
  for (const name of ['guard-report.mjs', 'guard-core.mjs', 'token-shapes.mjs']) fs.copyFileSync(path.join(path.dirname(report), name), path.join(real, name));
  fs.symlinkSync(real, link, 'junction');
  try {
    const r = spawnSync(process.execPath, [path.join(link, 'guard-report.mjs'), '--ready', RULE], { encoding: 'utf8', env: { ...process.env, KAIZEN_GUARD_HOME: newHome() } });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stdout, /^NOT READY 0\/10\n/);
  } finally {
    fs.unlinkSync(link);
  }
});
