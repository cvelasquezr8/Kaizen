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
  const lines = r.stdout.replace(/\n$/, '').split('\n');
  assert.equal(lines[1], `rule: ${rule}, log: ${logFile(home)}`, r.stdout);
  return { status: r.status, lines: [lines[0], ...lines.slice(2)] };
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
  assert.deepEqual(listed(assertNotReady(home, 0)), [`  ${at(1)}|a b (log line 1) reason: line one line two end`]);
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
    [keyOf(stop(1)), 'wrong', 'ok', 'that case already has a verdict, on line 1 of the verdict file'],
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
  const notARule = 'the rule is not <guard>/<rule>';
  const wrong = [
    [['--help'], 'unknown option (argument 1)'],
    [['ready'], 'unknown option (argument 1)'],
    [['--ready'], 'missing value of --ready'],
    [['--ready', 'surface-guard'], notARule],
    [['--ready', 'a/b/c'], notARule],
    [['--ready', '/b'], notARule],
    [['--ready', 'a/'], notARule],
    [['--ready', RULE, 'extra'], 'unknown option (argument 3)'],
    [['--ready', RULE, '--ready', RULE], 'repeated option --ready'],
    [['--ready', RULE, '--why', 'ok'], 'unknown option --why with --ready'],
    [['--ready', RULE, '--constructor', 'x'], 'unknown option (argument 3)'],
    [['--judge', RULE], 'missing option --case'],
    [full.slice(0, 6), 'missing option --why'],
    [full.slice(0, 7), 'missing value of --why'],
    [[...full.slice(0, 4), ...full.slice(6)], 'missing option --verdict'],
    [[...full, '--verdict', 'wrong'], 'repeated option --verdict'],
    [[...full, '--ready', RULE], 'unknown option --ready with --judge'],
    [['--case', key, '--verdict', 'right', '--why', 'ok'], 'missing option --ready or --judge'],
    [full.map((a) => (a === 'right' ? 'maybe' : a)), 'unknown verdict'],
    [full.map((a) => (a === 'right' ? 'constructor' : a)), 'unknown verdict'],
    // a reason that was not quoted: its pieces become arguments, and none of them is printed back
    [[...full.slice(0, 7), 'saw', 'secretword'], 'unknown option (argument 9)'],
  ];
  const usage = [
    'usage: node guard-report.mjs',
    '       node guard-report.mjs --ready <guard>/<rule>',
    '       node guard-report.mjs --judge <guard>/<rule> --case "<time>|<session>" --verdict right|wrong|not-real --why "<text>"',
    '',
  ].join('\n');
  const home = homeWith(stops(1));
  for (const [args, what] of wrong) {
    const r = cli(home, ...args);
    assert.deepEqual([r.status, r.stdout, r.stderr], [2, '', `guard-report: ${what}\n${usage}`], args.join(' '));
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
  const named = (rule) => `rule: surface-guard/${rule}, log: ${logFile(given)}`;
  assert.equal(r.stdout, `${JSON.stringify([
    { ready: true, count: 10, lines: ['READY 10/10', named('outside-surface')] },
    { ready: false, count: 0, lines: ['NOT READY 0/10', named('constructor'), 'reason: the log has no would-deny of surface-guard/constructor'] },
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

const moduleUrl = JSON.stringify(pathToFileURL(report).href);
const child = (code, home) => spawnSync(process.execPath, ['--input-type=module', '-e', code, home], { encoding: 'utf8', env: { ...process.env, KAIZEN_GUARD_HOME: home } });

test('a case logged and judged while the two files are read cannot give a READY that was never true', () => {
  const log = stops(10);
  const home = homeWith(log, log.slice(0, 9).map((l) => said(l)));
  // right after the first of the two reads, a guard logs a newer case and someone judges the tenth
  const code = `import fs from 'node:fs';
const read = fs.readFileSync;
let reads = 0;
fs.readFileSync = (file, ...rest) => {
  const got = read(file, ...rest);
  if (String(file).endsWith('.jsonl') && ++reads === 1) {
    fs.appendFileSync(${JSON.stringify(logFile(home))}, ${JSON.stringify(`${JSON.stringify(stop(11))}\n`)});
    fs.appendFileSync(${JSON.stringify(verdictFile(home))}, ${JSON.stringify(`${JSON.stringify(said(log[9]))}\n`)});
  }
  return got;
};
const m = await import(${moduleUrl});
const { ready, lines } = m.readiness(process.argv[1], 'surface-guard', 'outside-surface');
console.log(JSON.stringify({ ready, reads, first: lines[0] }));`;
  const r = child(code, home);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { ready: false, reads: 2, first: 'NOT READY 0/10' });
});

const NO_TIME = 'the time of a would-deny of this rule does not parse';

test('a time has at most three decimals: a finer one cannot be ordered', () => {
  const log = stops(10);
  for (const time of ['2026-12-01T10:00:20.5Z', '2026-12-01T10:00:20.50Z', '2026-12-01T10:00:20.500Z']) {
    const newer = stop(20, { time });
    assert.equal(ready(homeWith([...log, newer], [...log, newer].map((l) => said(l, 'right', { time })))).status, 0, time);
  }
  const fine = stop(20, { time: '2026-12-01T10:00:20.0009Z' });
  assertNotReady(homeWith([...log, fine], log.map((l) => said(l))), 10, `log line 11: ${NO_TIME}`);
  assertNotReady(homeWith(log, [...log.slice(1).map((l) => said(l)), said(log[0], 'right', { time: fine.time })]), 9, 'verdict line 10 is damaged: its time does not parse');
  assertNotReady(homeWith(log, [...log.map((l) => said(l)), said(fine)]), 10, 'verdict line 11 is damaged: its case does not parse');
});

test('the day of a time must be a real one, in the log, in a case and in a judgment', () => {
  const log = stops(10);
  const leap = stop(20, { time: '2024-02-29T10:00:00Z' });
  assert.equal(ready(homeWith([leap, ...log.slice(1)], [leap, ...log.slice(1)].map((l) => said(l, 'right', { time: leap.time })))).status, 0);
  for (const time of ['2026-02-30T10:00:00Z', '2025-02-29T10:00:00Z', '2026-04-31T10:00:00Z', '2026-13-01T10:00:00Z', '2026-00-10T10:00:00Z', '2026-12-00T10:00:00Z']) {
    const unreal = stop(20, { time });
    assertNotReady(homeWith([...log, unreal], log.map((l) => said(l))), 10, `log line 11: ${NO_TIME}`);
    assertNotReady(homeWith(log, [...log.map((l) => said(l)), said(log[0], 'right', { time })]), 10, 'verdict line 11 is damaged: its time does not parse');
    assertNotReady(homeWith(log, [...log.map((l) => said(l)), said(unreal)]), 10, 'verdict line 11 is damaged: its case does not parse');
  }
});

const BAD_BYTE = 'holds U+FFFD, a byte that is not UTF-8';

test('a verdict line with a byte that is not UTF-8 is damaged', () => {
  const log = stops(10);
  const home = homeWith(log, log.slice(1).map((l) => said(l)));
  const [head, tail] = JSON.stringify(said(log[0], 'right', { why: 'checked XX here' })).split('XX');
  fs.appendFileSync(verdictFile(home), Buffer.concat([Buffer.from(head), Buffer.from([0xff]), Buffer.from(`${tail}\n`)]));
  assertNotReady(home, 9, `verdict line 10 is damaged: it ${BAD_BYTE}`);
});

test('--judge refuses a reason or a case that holds U+FFFD, with nothing written', () => {
  const marked = stop(2, { session: 's\ufffd' });
  const home = homeWith([stop(1), marked]);
  for (const [key, why, message] of [[keyOf(stop(1)), 'seen \ufffd', `the reason ${BAD_BYTE}`], [keyOf(marked), 'ok', `that case ${BAD_BYTE}`]]) {
    const r = judge(home, key, 'right', why);
    assert.deepEqual([r.status, r.stderr], [2, `guard-report: ${message}\n`]);
    assert.equal(written(home), null);
  }
});

test('a listed case that is not printed as it is logged is marked with its log line', () => {
  const at1 = at(1);
  const sessions = ['a b', 'a\u001bb', ' lead', 'trail ', 'x'.repeat(200), 'b\u202ec'];
  const home = homeWith(sessions.map((session) => stop(1, { session, reason: 'r' })));
  // newest first is the later line first, and only five are listed
  assert.deepEqual(listed(assertNotReady(home, 0)), [
    `  ${at1}|b c (log line 6) reason: r`,
    `  ${at1}|${'x'.repeat(160)} (log line 5) reason: r`,
    `  ${at1}|trail (log line 4) reason: r`,
    `  ${at1}|lead (log line 3) reason: r`,
    `  ${at1}|a b (log line 2) reason: r`,
  ]);
  assert.deepEqual(listed(assertNotReady(homeWith([stop(1, { session: 'a b', reason: 'r' })]), 0)), [`  ${at1}|a b reason: r`]);
  // the marked text copied as it stands names no case, so it cannot judge the wrong one
  assert.equal(judge(home, `${at1}|a b (log line 2)`).status, 2);
});

test('a case named by any verdict line takes no second one, damaged or not', () => {
  const key = keyOf(stop(1));
  const good = said(stop(1), 'wrong');
  const lines = [
    { ...good, why: '' }, { ...good, verdict: 'wrnog' }, { ...good, rule: undefined }, { ...good, guard: undefined, time: 'never' },
    JSON.stringify(good).slice(0, -12),
  ];
  for (const line of lines) {
    const home = homeWith(stops(2), [said(stop(2)), line]);
    const before = written(home);
    const r = judge(home, key);
    assert.deepEqual([r.status, r.stdout, r.stderr], [2, '', 'guard-report: that case already has a verdict, on line 2 of the verdict file\n'], JSON.stringify(line));
    assert.equal(written(home), before);
  }
});

test('a verdict of another rule about a case with the same time and session does not stop a judgment', () => {
  const twin = stop(1, { rule: 'other-rule' });
  const home = homeWith([stop(1), twin], [said(twin)]);
  assert.equal(judge(home, keyOf(stop(1))).status, 0);
});

test('a time or a reason that is no text never crashes: it is a named problem for its rule and nothing for another', () => {
  const log = stops(10);
  const odd = { toString: null };
  const noTime = stop(20, { time: odd });
  const verdicts = log.map((l) => said(l));
  assertNotReady(homeWith([...log, noTime], verdicts), 10, `log line 11: ${NO_TIME}`);
  const others = [stop(21, { rule: 'other-rule', time: odd, reason: odd }), stop(22, { guard: 'other-guard', time: odd })];
  assert.deepEqual(ready(homeWith([...others, ...log], verdicts)), { status: 0, lines: ['READY 10/10'] });
  for (const reason of [odd, 7, undefined]) {
    const newest = stop(30, { reason });
    const home = homeWith([...others, noTime, newest]);
    assert.deepEqual(listed(assertNotReady(home, 0)), [`  ${keyOf(newest)} reason: (no text)`]);
    assert.equal(judge(home, keyOf(newest)).status, 0);
    assert.equal(judge(home, keyOf(stop(20))).status, 2);
  }
});

const inHours = (hours) => new Date(Date.now() + hours * 3600000).toISOString();

test('a would-deny of the rule dated more than a day ahead is a named problem', () => {
  const log = stops(10);
  const verdicts = log.map((l) => said(l));
  const soon = stop(20, { time: inHours(23) });
  assert.equal(ready(homeWith([...log, soon], [...verdicts, said(soon)])).status, 0);
  const far = stop(20, { time: inHours(25) });
  assertNotReady(homeWith([...log, far], [...verdicts, said(far)]), 10, 'log line 11: a would-deny of this rule is dated more than a day ahead');
  assert.equal(ready(homeWith([...log, stop(20, { time: inHours(25), rule: 'other-rule' })], verdicts)).status, 0);
});

const UNSAFE = [...Array.from({ length: 32 }, (_, i) => 0x80 + i), 0x061c, 0x2028, 0x2029, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069].map((c) => String.fromCharCode(c));
const assertSafe = (printed) => assert.deepEqual(UNSAFE.filter((c) => printed.includes(c)).map((c) => c.charCodeAt(0).toString(16)), []);

test('what --ready and --judge print holds no control or direction character', () => {
  const all = UNSAFE.join('x');
  const home = homeWith([stop(1, { session: `s${all}`, reason: `r${all}` }), stop(2, { session: 'p\u009bq' })]);
  const answered = cli(home, '--ready', RULE);
  assert.equal(answered.status, 1);
  assert.match(answered.stdout, /reason: r x/);
  assertSafe(answered.stdout);
  const none = cli(home, '--ready', 'a\u202eb/c\u0085d');
  assert.match(none.stdout, /^rule: a b\/c d, log: /m);
  assert.match(none.stdout, /no would-deny of a b\/c d$/m);
  assertSafe(none.stdout);
  const recorded = judge(home, keyOf(stop(2, { session: 'p\u009bq' })));
  assert.equal(recorded.stdout, `recorded: right ${at(2)}|p q\n`);
  const refused = judge(home, keyOf(stop(1)), 'right', 'ok', 'a\u2028x/b\u2066y');
  assert.match(refused.stderr, /no would-deny of a x\/b y with/);
  assertSafe(refused.stderr);
});

test('long lists are cut: three reasons of a case, twenty line numbers, twenty lines of a kind', () => {
  const five = homeWith([1, 2, 3, 4, 5].map((n) => stop(1, { reason: `r${n}` })));
  assert.deepEqual(listed(assertNotReady(five, 0)), [`  ${keyOf(stop(1))} reason: r1 / r2 / r3 and 2 more`]);
  const log = stops(10);
  const verdicts = log.map((l) => said(l));
  const torn = ready(homeWith([...Array(25).fill('torn {'), ...log], verdicts));
  assert.deepEqual(torn.lines, ['READY 10/10', `damaged log lines: 25 (lines ${Array.from({ length: 20 }, (_, i) => i + 1).join(', ')} and 5 more)`]);
  const bad = assertNotReady(homeWith(log, [...verdicts, ...Array(25).fill('torn {')]), 10, 'and 5 more damaged verdict lines');
  assert.equal(bad.filter((l) => l.includes('is damaged')).length, 20);
  assert.ok(bad.includes('reason: verdict line 30 is damaged: not a JSON object') && !bad.some((l) => l.includes('verdict line 31 ')));
  const unordered = assertNotReady(homeWith([...log, ...Array(25).fill(stop(20, { time: 'never' }))], verdicts), 10, 'and 5 more log lines with a time that does not parse');
  assert.equal(unordered.filter((l) => l.endsWith(NO_TIME)).length, 20);
  const ahead = assertNotReady(homeWith([...log, ...Array(25).fill(stop(20, { time: inHours(25) }))], verdicts), 0, 'and 5 more log lines dated more than a day ahead');
  assert.equal(ahead.filter((l) => l.endsWith('dated more than a day ahead') && l.startsWith('reason: log line ')).length, 20);
});

test('the cut line is the last one, also when an earlier line of the log is damaged', () => {
  const log = stops(10);
  const home = homeWith(['torn {', ...log], log.map((l) => said(l)));
  fs.appendFileSync(logFile(home), '{"time":"2026-12-01T10:5');
  assertNotReady(home, 10, 'the last line of the log is cut (line 12)');
});

test('a whole damaged last line that has its line end is only counted', () => {
  const log = stops(10);
  const home = homeWith([...log, 'torn {'], log.map((l) => said(l)));
  assert.deepEqual(ready(home), { status: 0, lines: ['READY 10/10', 'damaged log lines: 1 (line 11)'] });
});

test('--judge refuses the time of a real case with another session', () => {
  const home = homeWith(stops(2));
  const r = judge(home, `${at(1)}|s2`);
  assert.deepEqual([r.status, r.stderr], [2, 'guard-report: the log has no would-deny of surface-guard/outside-surface with that case\n']);
  assert.equal(written(home), null);
});

test('--judge refuses a token that sits after the part of the reason that is printed', () => {
  const home = homeWith(stops(1));
  const r = judge(home, keyOf(stop(1)), 'right', `${'word '.repeat(40)}${['gh', 'p_', 'a'.repeat(36)].join('')}`);
  assert.deepEqual([r.status, r.stderr], [2, 'guard-report: the reason holds a token (github-token)\n']);
  assert.equal(written(home), null);
});

// root writes a read-only file all the same
test('a verdict that cannot be written exits 2 and says so', { skip: process.getuid?.() === 0 }, () => {
  const home = homeWith(stops(2), [said(stop(1))]);
  const before = written(home);
  fs.chmodSync(verdictFile(home), 0o444);
  try {
    const r = judge(home, keyOf(stop(2)));
    assert.equal(r.status, 2);
    assert.equal(r.stdout, '');
    assert.ok(r.stderr.startsWith(`guard-report: cannot write ${verdictFile(home)}: `), r.stderr);
    assert.equal(written(home), before);
  } finally {
    fs.chmodSync(verdictFile(home), 0o644);
  }
});

test('the command runs when node keeps the path of a junction or a link for the module', () => {
  const dir = fs.mkdtempSync(path.join(root, 'kept-'));
  const real = path.join(dir, 'real');
  const link = path.join(dir, 'link');
  fs.mkdirSync(real);
  for (const name of ['guard-report.mjs', 'guard-core.mjs', 'token-shapes.mjs']) fs.copyFileSync(path.join(path.dirname(report), name), path.join(real, name));
  fs.symlinkSync(real, link, 'junction');
  try {
    const args = ['--preserve-symlinks', '--preserve-symlinks-main', path.join(link, 'guard-report.mjs'), '--ready', RULE];
    const r = spawnSync(process.execPath, args, { encoding: 'utf8', env: { ...process.env, KAIZEN_GUARD_HOME: newHome() } });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stdout, /^NOT READY 0\/10\n/);
  } finally {
    fs.unlinkSync(link);
  }
});
