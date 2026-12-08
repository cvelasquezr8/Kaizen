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
