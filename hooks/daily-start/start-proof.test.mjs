import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./start-proof.mjs', import.meta.url));
const hookScript = fileURLToPath(new URL('./daily-start.mjs', import.meta.url));
const scheduleModule = fileURLToPath(new URL('../../checks/schedule.mjs', import.meta.url));

const START = Date.UTC(2030, 4, 15, 12, 0, 0);
const at = (seconds) => new Date(START + seconds * 1000).toISOString();
const LATE = 'Kaizen, late or failed: F63 daily memory backup (never ran), F67 daily doctor (4 days old)';
const COMMAND = 'node "C:/Users/someone/.claude/kaizen/hooks/daily-start/daily-start.mjs"';

function scratch(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-start-proof-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

const logDir = (home, profile) => path.join(home, profile, 'kaizen', 'logs');

// A run line as the hook leaves it.
function ran(home, fields = {}, { profile = '.claude', file = 'runs.jsonl' } = {}) {
  const line = { time: at(0), session: 's-1', component: 'daily-start', toolUseId: null, ms: 200, source: 'startup', lines: 1, started: true, verdict: 'ok', ...fields };
  fs.mkdirSync(logDir(home, profile), { recursive: true });
  fs.appendFileSync(path.join(logDir(home, profile), file), `${JSON.stringify(line)}\n`);
}

// The transcript entry of a SessionStart hook that printed `content`.
const entry = (content = LATE, { top = {}, ...attachment } = {}) => ({
  type: 'attachment', timestamp: at(1), sessionId: 's-1', isSidechain: false, rendered: content,
  attachment: { type: 'hook_success', hookName: 'SessionStart:startup', hookEvent: 'SessionStart', toolUseID: 't-1', content, stdout: `${content}\n`, stderr: '', exitCode: 0, command: COMMAND, durationMs: 200, ...attachment },
  ...top,
});

function transcript(home, entries, { profile = '.claude', session = 's-1', project = 'C--work' } = {}) {
  const dir = path.join(home, profile, 'projects', project);
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, `${session}.jsonl`), entries.map((e) => `${typeof e === 'string' ? e : JSON.stringify(e)}\n`).join(''));
}

function proof(home, id = 'F63', args = ['--expect-late', id, '--home', home]) {
  const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home, KAIZEN_GUARD_HOME: path.join(home, 'guard') }, timeout: 20000 });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

const proven = (r, id = 'F63') => assert.deepEqual(r, { status: 0, out: `START LINE OK ${id}\n`, err: '' });
const notProven = (r, why, id = 'F63') => assert.deepEqual(r, { status: 1, out: `START LINE NOT PROVEN ${id}: ${why}\n`, err: '' });

const NO_START = 'no start of the daily-start hook in the run log';
const SAID_NOTHING = 'the hook printed nothing at the newest start';
const NO_TRANSCRIPT = 'no transcript of that session';
const NO_ENTRY = 'the transcript has no text of this hook at that start';
const NOT_NAMED = 'the text of that start does not name it as late or failed';

test('the newest start named the function: START LINE OK', (t) => {
  const home = scratch(t);
  ran(home);
  transcript(home, ['not json', { type: 'user', message: { content: 'hi' } }, entry()]);
  proven(proof(home));
  proven(proof(home, 'F67'), 'F67');
});

test('the home of the machine is read when --home is not given', (t) => {
  const home = scratch(t);
  ran(home);
  transcript(home, [entry()]);
  proven(proof(home, 'F63', ['--expect-late', 'F63']));
});

test('a start that named another function does not count', (t) => {
  const home = scratch(t);
  ran(home);
  transcript(home, [entry()]);
  notProven(proof(home, 'F68'), NOT_NAMED, 'F68');
});

for (const [kind, text, id] of [
  ['part of a longer id', 'Kaizen, late or failed: F630 other (never ran)', 'F63'],
  ['a finding, not a late function', 'Kaizen, found: F63 daily memory backup: x', 'F63'],
  ['inside the reason of another one', 'Kaizen, late or failed: F68 daily liveness check (F63 broke, F63 again)', 'F63'],
  ['in a name of the found line after the late line', 'Kaizen, late or failed: F68 x (never ran)\nKaizen, found: F67 daily doctor: F63 broken', 'F63'],
]) {
  test(`an id that is ${kind} does not count`, (t) => {
    const home = scratch(t);
    ran(home);
    transcript(home, [entry(text)]);
    notProven(proof(home, id), NOT_NAMED, id);
  });
}

test('a hook that ran and said nothing exits 1, whatever an earlier start of the session said', (t) => {
  const home = scratch(t);
  ran(home, { time: at(-3600), source: 'resume' });
  transcript(home, [entry(LATE, { hookName: 'SessionStart:resume', top: { timestamp: at(-3599) } })]);
  ran(home, { source: 'resume', lines: 0 });
  notProven(proof(home), SAID_NOTHING);
});

test('an entry of an earlier start of the same kind does not count', (t) => {
  const home = scratch(t);
  ran(home);
  transcript(home, [entry(LATE, { top: { timestamp: at(-60) } })]);
  notProven(proof(home), NO_ENTRY);
});

test('a session with no hook run exits 1', (t) => {
  const home = scratch(t);
  transcript(home, [entry()]);
  notProven(proof(home), NO_START);
  ran(home, { component: 'daily' });
  notProven(proof(home), NO_START);
});

for (const [kind, other] of [
  ['a prompt of the user', { type: 'user', timestamp: at(1), sessionId: 's-1', message: { content: LATE } }],
  ['a text of the model', { type: 'assistant', timestamp: at(1), sessionId: 's-1', message: { content: [{ type: 'text', text: LATE }] } }],
  ['a tool result', { type: 'user', timestamp: at(1), sessionId: 's-1', message: { content: [{ type: 'tool_result', content: JSON.stringify(entry()) }] } }],
  ['a request record', { ...entry(), type: 'api-request-blob' }],
  ['a subagent entry', entry(LATE, { top: { isSidechain: true } })],
  ['an entry of another session', entry(LATE, { top: { sessionId: 's-2' } })],
  ['another hook', entry(LATE, { command: 'node "C:/x/hooks/item-context/item-context.mjs"' })],
  ['a hook with no command', entry(LATE, { command: undefined })],
  ['a hook of another event', entry(LATE, { hookEvent: 'UserPromptSubmit' })],
  ['a start of another kind', entry(LATE, { hookName: 'SessionStart:resume' })],
  ['another kind of attachment', entry(LATE, { type: 'hook_non_blocking_error' })],
  ['an entry with no text', entry(LATE, { content: undefined })],
  ['an entry with no time', entry(LATE, { top: { timestamp: undefined } })],
  ['a script in a folder that only ends like hooks', entry(LATE, { command: 'node "C:/other/myhooks/daily-start/daily-start.mjs"' })],
  ['a wrapper that is given the hook as an argument', entry(LATE, { command: 'node "C:/x/wrap.mjs" "C:/u/.claude/kaizen/hooks/daily-start/daily-start.mjs"' })],
  ['a file whose name only starts like the hook', entry(LATE, { command: 'node "C:/u/.claude/kaizen/hooks/daily-start/daily-start.mjs.bak.mjs"' })],
  ['a command that only names the hook', entry(LATE, { command: 'echo node C:/u/.claude/kaizen/hooks/daily-start/daily-start.mjs' })],
]) {
  test(`the line in ${kind} never counts`, (t) => {
    const home = scratch(t);
    ran(home);
    transcript(home, [other]);
    notProven(proof(home), NO_ENTRY);
  });
}

test('a command with backslashes is still this hook', (t) => {
  const home = scratch(t);
  ran(home);
  transcript(home, [entry(LATE, { command: 'node "C:\\Users\\someone\\.claude\\kaizen\\hooks\\daily-start\\daily-start.mjs"' })]);
  proven(proof(home));
});

test('a compaction is not a start: the start before it is the one that counts', (t) => {
  const home = scratch(t);
  ran(home);
  ran(home, { time: at(600), source: 'compact', lines: 0 });
  transcript(home, [entry()]);
  proven(proof(home));
});

test('the newest start of both profiles is the one, with its transcript in its own profile', (t) => {
  const home = scratch(t);
  ran(home);
  transcript(home, [entry()]);
  ran(home, { time: at(60), session: 's-2' }, { profile: '.claude-worker' });
  transcript(home, [entry('Kaizen, late or failed: F68 daily liveness check (never ran)', { top: { sessionId: 's-2', timestamp: at(61) } })], { profile: '.claude-worker', session: 's-2' });
  notProven(proof(home), NOT_NAMED);
  proven(proof(home, 'F68'), 'F68');
});

test('a newest start in a rotated run log is found', (t) => {
  const home = scratch(t);
  ran(home, { time: at(-60), session: 's-0' });
  ran(home, {}, { file: 'runs.1.jsonl' });
  transcript(home, [entry()]);
  proven(proof(home));
});

test('a session with no transcript exits 1', (t) => {
  const home = scratch(t);
  ran(home);
  notProven(proof(home), NO_TRANSCRIPT);
  transcript(home, [entry()], { session: 's-9' });
  notProven(proof(home), NO_TRANSCRIPT);
});

test('a run line whose session is not a file name exits 1', (t) => {
  const home = scratch(t);
  ran(home, { session: '../s-1' });
  transcript(home, [entry()]);
  notProven(proof(home), NO_TRANSCRIPT);
});

test('a run log that cannot be read proves nothing', (t) => {
  const home = scratch(t);
  ran(home);
  transcript(home, [entry()]);
  fs.mkdirSync(path.join(logDir(home, '.claude-worker'), 'runs.jsonl'), { recursive: true });
  notProven(proof(home), 'cannot read the logs (EISDIR)');
});

test('a transcript that cannot be read proves nothing', (t) => {
  const home = scratch(t);
  ran(home);
  fs.mkdirSync(path.join(home, '.claude', 'projects', 'C--work', 's-1.jsonl'), { recursive: true });
  notProven(proof(home), 'cannot read the logs (EISDIR)');
});

test('a projects folder that cannot be listed proves nothing', (t) => {
  const home = scratch(t);
  ran(home);
  fs.writeFileSync(path.join(home, '.claude', 'projects'), 'a file');
  notProven(proof(home), 'cannot read the logs (ENOTDIR)');
});

test('a wrong command line is a usage error', (t) => {
  const home = scratch(t);
  for (const args of [[], ['--expect-late'], ['--expect-late', 'F6x'], ['--expect-late', 'F63', '--home'], ['--expect-late', 'F63', '--other']]) {
    const r = proof(home, 'F63', args);
    assert.equal(r.status, 2, String(args));
    assert.equal(r.out, '');
    assert.equal(r.err, 'usage: node hooks/daily-start/start-proof.mjs --expect-late <id> [--home <dir>]\n');
  }
});

test('the run line and the output of the real hook prove its own start', (t) => {
  const home = scratch(t);
  const checkout = path.join(home, 'checkout');
  fs.mkdirSync(path.join(checkout, 'checks'), { recursive: true });
  fs.copyFileSync(scheduleModule, path.join(checkout, 'checks', 'schedule.mjs'));
  fs.writeFileSync(path.join(checkout, 'checks', 'schedule.json'), JSON.stringify({ F13: { name: 'weekly report', every: 'week', graceHours: 24, kind: 'report', state: 'built' } }));
  const r = spawnSync(process.execPath, [hookScript], {
    input: JSON.stringify({ session_id: 's-1', source: 'startup', hook_event_name: 'SessionStart' }),
    encoding: 'utf8', timeout: 20000,
    env: { ...process.env, HOME: home, USERPROFILE: home, KAIZEN_ROOT: checkout, KAIZEN_GUARD_HOME: path.join(home, '.claude', 'kaizen') },
  });
  assert.equal(r.status, 0, r.stderr);
  transcript(home, [entry(r.stdout.trim(), { top: { timestamp: new Date().toISOString() } })]);
  proven(proof(home, 'F13'), 'F13');
});

test('a command with no quotes, or with node.exe, is still this hook', (t) => {
  for (const command of ['node C:/u/.claude/kaizen/hooks/daily-start/daily-start.mjs', 'node.exe "C:/u/kaizen/hooks/daily-start/daily-start.mjs"']) {
    const home = scratch(t);
    ran(home);
    transcript(home, [entry(LATE, { command })]);
    proven(proof(home));
  }
});

// ---- the entry of this start, and of no other ----

const OTHER = 'Kaizen, late or failed: F68 daily liveness check (never ran)';
const resumed = (content, seconds) => entry(content, { hookName: 'SessionStart:resume', top: { timestamp: at(seconds) } });

test('only the newest entry of the hook counts, whatever its place in the file', (t) => {
  const home = scratch(t);
  ran(home, { time: at(-3), source: 'resume' });
  ran(home, { source: 'resume' });
  transcript(home, [resumed(OTHER, 0.5), resumed(LATE, -2.5)]);
  notProven(proof(home), NOT_NAMED);
  proven(proof(home, 'F68'), 'F68');
});

test('a newest entry with no text is not replaced by an older one', (t) => {
  const home = scratch(t);
  ran(home);
  transcript(home, [entry(LATE, { top: { timestamp: at(0.5) } }), entry(undefined, { content: undefined })]);
  notProven(proof(home), NO_ENTRY);
});

test('an entry older than the run line before it in the session belongs to an earlier start', (t) => {
  for (const [seconds, ok] of [[-2.9, true], [-3.1, false]]) {
    for (const before of ['resume', 'compact']) {
      const home = scratch(t);
      ran(home, { time: at(-3), source: before });
      ran(home, { time: at(-2), session: 's-9' });
      ran(home, { source: 'resume' });
      transcript(home, [resumed(LATE, seconds)]);
      if (ok) proven(proof(home)); else notProven(proof(home), NO_ENTRY);
    }
  }
});

test('an entry up to 5 s older than the start of the hook counts, an older one does not', (t) => {
  for (const [seconds, ok] of [[-6.9, true], [-7.1, false]]) {
    const home = scratch(t);
    ran(home, { ms: 2000 });
    transcript(home, [entry(LATE, { top: { timestamp: at(seconds) } })]);
    if (ok) proven(proof(home)); else notProven(proof(home), NO_ENTRY);
  }
});

// ---- what never counts, with a text that holds what the files are searched for ----

for (const [kind, line] of [
  ['a half-written line that names the hook', '{"time":"2030-05-15T12:00:00.000Z","component":"daily-start","ses'],
  ['a newer line of another component that names this one', JSON.stringify({ time: at(60), session: 's-2', component: 'worker-report', source: 'startup', lines: 1, about: 'daily-start' })],
  ['a line of this hook with no time', JSON.stringify({ session: 's-2', component: 'daily-start', source: 'startup', lines: 1 })],
]) {
  test(`${kind} in the run log does not hide the newest start`, (t) => {
    const home = scratch(t);
    const log = path.join(logDir(home, '.claude'), 'runs.jsonl');
    fs.mkdirSync(logDir(home, '.claude'), { recursive: true });
    fs.writeFileSync(log, `${line}\n`);
    ran(home);
    transcript(home, [entry()]);
    proven(proof(home));
    fs.writeFileSync(log, '');
    ran(home);
    fs.appendFileSync(log, `${line}\n`);
    proven(proof(home));
  });
}

test('an attachment that failed never counts, even when it names hook_success', (t) => {
  const home = scratch(t);
  ran(home);
  transcript(home, [entry(LATE, { type: 'hook_non_blocking_error', stderr: 'hook_success' })]);
  notProven(proof(home), NO_ENTRY);
});

test('a session that is a path never reads a file outside the project folders', (t) => {
  const home = scratch(t);
  ran(home, { session: '../s-1' });
  const projects = path.join(home, '.claude', 'projects');
  fs.mkdirSync(path.join(projects, 'C--work'), { recursive: true });
  // Where the path would lead from the one project folder.
  fs.writeFileSync(path.join(projects, 's-1.jsonl'), `${JSON.stringify(entry(LATE, { top: { sessionId: '../s-1' } }))}\n`);
  notProven(proof(home), NO_TRANSCRIPT);
});

test('a reason of the real hook that looks like the end of an item proves no other function', (t) => {
  const home = scratch(t);
  const checkout = path.join(home, 'checkout');
  fs.mkdirSync(path.join(checkout, 'checks'), { recursive: true });
  fs.copyFileSync(scheduleModule, path.join(checkout, 'checks', 'schedule.mjs'));
  const report = { every: 'week', graceHours: 24, kind: 'report', state: 'built' };
  fs.writeFileSync(path.join(checkout, 'checks', 'schedule.json'), JSON.stringify({ F13: { name: 'weekly report', ...report }, F68: { name: 'daily liveness check', ...report } }));
  const state = path.join(home, '.claude', 'kaizen', 'state', 'schedule');
  fs.mkdirSync(state, { recursive: true });
  const at0 = new Date().toISOString();
  const put = (id, status, summary) => fs.writeFileSync(path.join(state, `${id}.json`), JSON.stringify({ schema: 1, id, at: at0, status, summary, named: [], artifact: null }));
  put('F13', 'failed', 'broke (a), F68 (b)');
  put('F68', 'ok', 'fine');
  const r = spawnSync(process.execPath, [hookScript], {
    input: JSON.stringify({ session_id: 's-1', source: 'startup', hook_event_name: 'SessionStart' }),
    encoding: 'utf8', timeout: 20000,
    env: { ...process.env, HOME: home, USERPROFILE: home, KAIZEN_ROOT: checkout, KAIZEN_GUARD_HOME: path.join(home, '.claude', 'kaizen') },
  });
  assert.equal(r.status, 0, r.stderr);
  transcript(home, [entry(r.stdout.trim(), { top: { timestamp: new Date().toISOString() } })]);
  proven(proof(home, 'F13'), 'F13');
  notProven(proof(home, 'F68'), NOT_NAMED, 'F68');
});

test('an entry later than 60 s after the run line does not count', (t) => {
  for (const [seconds, ok] of [[60, true], [61, false]]) {
    const home = scratch(t);
    ran(home);
    transcript(home, [entry(LATE, { top: { timestamp: at(seconds) } })]);
    if (ok) proven(proof(home)); else notProven(proof(home), NO_ENTRY);
  }
});

test('an entry far later does not hide the one of this start', (t) => {
  const home = scratch(t);
  ran(home);
  transcript(home, [entry(), entry(OTHER, { top: { timestamp: at(3600) } })]);
  proven(proof(home));
  notProven(proof(home, 'F68'), NOT_NAMED, 'F68');
});
