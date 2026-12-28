// Tests for checks/liveness-scan.mjs: fixture transcripts in a temp folder, never the real ~/.claude.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scan } from './liveness-scan.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'liveness-scan.mjs');
const SID = 'sess-1';
let root;
let n = 0;
before(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'liveness-scan-')); });
after(() => { fs.rmSync(root, { recursive: true, force: true }); });

const T = (sec) => `2026-12-10T10:00:${String(sec).padStart(2, '0')}.000Z`;
const use = (id, name, input, sec, sessionId = SID) => JSON.stringify({ type: 'assistant', sessionId, timestamp: T(sec), uuid: `u-${id}`, message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
const result = (id, text, sec, { error = false, extra = {}, sessionId = SID } = {}) => JSON.stringify({ type: 'user', sessionId, timestamp: T(sec), uuid: `r-${id}`, ...extra, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text, ...(error ? { is_error: true } : {}) }] } });
const bash = (id, command, sec) => use(id, 'Bash', { command }, sec);
const DENY = 'PreToolUse:Bash hook error: [command hook 3]: blocked by guard';

// Writes one project with the given transcript lines and returns the projects folder.
function fixture(lines, { sub = false, name = `${SID}.jsonl` } = {}) {
  const projects = path.join(root, `p${n++}`);
  const dir = sub ? path.join(projects, 'proj', SID, 'subagents') : path.join(projects, 'proj');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), lines.join('\n') + '\n');
  return projects;
}
// The fixtures sit at fixed dates, so the window is explicit: the default rolling window would drift out of range.
const SINCE = '2026-12-01';
const run = async (lines, opts) => (await scan({ projectsDir: fixture(lines, opts), since: SINCE }));
const ofType = (r, type) => r.events.filter((e) => e.type === type);

test('an executed call is one tool_use event with outcome executed', async () => {
  const r = await run([bash('t1', 'ls', 1), result('t1', 'ok', 2)]);
  assert.deepEqual(r.events, [{ session: SID, time: T(1), type: 'tool_use', name: 'Bash', id: 't1', outcome: 'executed', background: false }]);
  assert.equal(r.files, 1);
});

test('a hook-denied Bash call is still a tool_use event with outcome denied, and never a run', async () => {
  const r = await run([bash('t1', 'node tools/metrics/metrics.mjs report d', 1), result('t1', DENY, 2, { error: true })]);
  assert.deepEqual(r.events.map((e) => [e.type, e.id, e.outcome]), [['tool_use', 't1', 'denied']]);
});

test('a call the harness refused to run (tool_use_error) has outcome invalid: it never reached the guards', async () => {
  const r = await run([bash('t1', 'ls', 1), result('t1', '<tool_use_error>Not run: $null follows a pair of backslashes</tool_use_error>', 2, { error: true })]);
  assert.deepEqual(r.events.map((e) => [e.type, e.outcome]), [['tool_use', 'invalid']]);
});

test('a refused Skill call yields only a tool_use event with outcome invalid', async () => {
  const r = await run([use('t1', 'Skill', { skill: 'discovery' }, 1), result('t1', '<tool_use_error>Unknown skill: discovery</tool_use_error>', 2, { error: true })]);
  assert.deepEqual(r.events.map((e) => [e.type, e.name, e.outcome]), [['tool_use', 'Skill', 'invalid']]);
});

test('a rejected call is a tool_use event with outcome rejected', async () => {
  const r = await run([bash('t1', 'ls', 1), result('t1', "The user doesn't want to proceed with this tool use. The tool use was rejected", 2, { error: true })]);
  assert.deepEqual(r.events.map((e) => [e.type, e.outcome]), [['tool_use', 'rejected']]);
});

test('a hook failure result yields a hook_failure event with the hook number and failed or timed out', async () => {
  const r = await run([
    bash('t1', 'ls', 1), result('t1', 'PreToolUse:Bash hook error: [command hook 5]: failed; blocking because onFailure is "block"', 2, { error: true }),
    bash('t2', 'ls', 3), result('t2', 'PreToolUse:Bash hook error: [command hook 4]: timed out; blocking because onFailure is "block"', 4, { error: true }),
  ]);
  assert.deepEqual(ofType(r, 'hook_failure').map((e) => [e.name, e.id, e.outcome, e.time]), [['5', 't1', 'failed', T(2)], ['4', 't2', 'timed out', T(4)]]);
  assert.deepEqual(ofType(r, 'tool_use').map((e) => e.outcome), ['denied', 'denied']);
});

test('a foreground Agent call is an agent_launch with background false', async () => {
  const r = await run([use('a1', 'Agent', { subagent_type: 'kaizen:worker', prompt: 'SECRET TEXT' }, 1), result('a1', 'done', 2)]);
  assert.deepEqual(ofType(r, 'agent_launch').map((e) => [e.name, e.id, e.background, e.outcome]), [['kaizen:worker', 'a1', false, 'executed']]);
  assert.deepEqual(ofType(r, 'agent').map((e) => [e.name, e.id]), [['worker', 'a1']]);
});

test('an Agent call whose result has status async_launched is an agent_launch with background true', async () => {
  const r = await run([use('a1', 'Agent', { subagent_type: 'worker', run_in_background: true }, 1), result('a1', 'Async agent launched', 2, { extra: { toolUseResult: { isAsync: true, status: 'async_launched' } } })]);
  assert.deepEqual(ofType(r, 'agent_launch').map((e) => [e.name, e.background]), [['worker', true]]);
  assert.equal(ofType(r, 'tool_use')[0].background, false);
});

test('a denied Agent call is a tool_use event only, not a launch', async () => {
  const r = await run([use('a1', 'Agent', { subagent_type: 'worker' }, 1), result('a1', 'PreToolUse:Agent hook error: [command hook 2]: no', 2, { error: true })]);
  assert.deepEqual(r.events.map((e) => [e.type, e.outcome]), [['tool_use', 'denied']]);
});

test('a replayed api-request-blob line and a replayed tool_use are not extra events', async () => {
  const blob = JSON.stringify({ type: 'api-request-blob', timestamp: T(1), payload: bash('t1', 'ls', 1) });
  const r = await run([blob, bash('t1', 'ls', 1), result('t1', 'ok', 2), bash('t1', 'ls', 1), result('t1', 'ok', 2)]);
  assert.equal(ofType(r, 'tool_use').length, 1);
});

test('a call with no result yet is kept with outcome unknown', async () => {
  const r = await run([bash('t1', 'ls', 1)]);
  assert.deepEqual(r.events.map((e) => [e.type, e.outcome]), [['tool_use', 'unknown']]);
});

test('an unreadable projects folder fails the scan', async () => {
  await assert.rejects(scan({ projectsDir: path.join(root, 'missing') }), /ENOENT/);
  const cli = spawnSync(process.execPath, [SCRIPT, '--projects', path.join(root, 'missing')], { encoding: 'utf8' });
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /^SCAN FAIL: /);
});

test('run events: executed Kaizen scripts count, test runs, --help and node -e text do not', async () => {
  const cmds = [
    'cd x && node D:/K/tools/metrics/metrics.mjs record a',
    'node --test tools/judge/judge.test.mjs',
    'node tools/judge/judge.test.mjs',
    'node tools/audit-packet/audit-packet.mjs --help',
    'node -e "require(\'x\'); node tools/judge/judge.mjs"',
    'node "D:/A B/checks/check-core.mjs" | tail -3',
    'node hooks/danger-guard/danger-guard.mjs',
  ];
  const lines = [];
  cmds.forEach((c, i) => lines.push(bash(`t${i}`, c, i + 1), result(`t${i}`, 'ok', i + 1)));
  const r = await run(lines);
  assert.deepEqual(ofType(r, 'run').map((e) => [e.name, e.id, e.outcome]), [['tools/metrics/metrics.mjs', 't0', 'executed'], ['checks/check-core.mjs', 't5', 'executed']]);
  assert.equal(ofType(r, 'tool_use').length, cmds.length);
});

test('skill events: Skill call and /command count; a SKILL.md read and a denied Skill call do not', async () => {
  const cmd = JSON.stringify({ type: 'user', sessionId: SID, timestamp: T(9), uuid: 'p-cmd', message: { role: 'user', content: '<command-name>/kaizen:tdd</command-name>' } });
  const r = await run([
    use('s1', 'Skill', { skill: 'kaizen:discovery' }, 1), result('s1', 'ok', 2),
    use('s2', 'Skill', { skill: 'tdd' }, 3), result('s2', DENY, 4, { error: true }),
    use('s3', 'Read', { file_path: 'D:/Projects/Kaizen/skills/docs/SKILL.md' }, 5), result('s3', 'text', 6),
    cmd,
  ]);
  assert.deepEqual(ofType(r, 'skill').map((e) => [e.name, e.id]), [['discovery', 's1'], ['tdd', 'p-cmd']]);
  assert.equal(ofType(r, 'tool_use').length, 3);
});

test('prompt events carry only session, time and id', async () => {
  const p1 = JSON.stringify({ type: 'user', sessionId: SID, timestamp: T(1), uuid: 'p1', message: { role: 'user', content: 'my private prompt text' } });
  const p2 = JSON.stringify({ type: 'user', sessionId: SID, timestamp: T(2), uuid: 'p2', message: { role: 'user', content: [{ type: 'text', text: 'second prompt' }] } });
  const meta = JSON.stringify({ type: 'user', isMeta: true, sessionId: SID, timestamp: T(3), uuid: 'p3', message: { role: 'user', content: 'injected' } });
  const r = await run([p1, p2, meta, bash('t1', 'ls', 4), result('t1', 'ok', 5)]);
  assert.deepEqual(ofType(r, 'prompt'), [
    { session: SID, time: T(1), type: 'prompt', name: null, id: 'p1', outcome: null, background: false },
    { session: SID, time: T(2), type: 'prompt', name: null, id: 'p2', outcome: null, background: false },
  ]);
  assert.ok(!JSON.stringify(r.events).includes('private prompt'));
});

test('no command text or prompt text is ever emitted', async () => {
  const r = await run([bash('t1', 'node tools/metrics/metrics.mjs report --token hunter2', 1), result('t1', 'ok', 2)]);
  assert.ok(!JSON.stringify(r.events).includes('hunter2'));
});

test('subagent transcripts are scanned, and events before --since are dropped', async () => {
  const lines = [bash('old', 'ls', 1), result('old', 'ok', 2), use('new', 'Bash', { command: 'ls' }, 3, 'sess-2')]
    .map((l) => l.replace('2026-12-10T10:00:01', '2026-12-01T10:00:01').replace('2026-12-10T10:00:02', '2026-12-01T10:00:02'));
  const projectsDir = fixture(lines, { sub: true, name: 'agent-a1.jsonl' });
  const r = await scan({ projectsDir, since: '2026-12-05' });
  assert.deepEqual(r.events.map((e) => [e.id, e.session]), [['new', 'sess-2']]);
  assert.equal(r.files, 1);
});

test('a transcript whose mtime is before --since is not read', async () => {
  const projectsDir = fixture([bash('t1', 'ls', 1), result('t1', 'ok', 2)]);
  const old = new Date('2026-11-01T00:00:00Z');
  fs.utimesSync(path.join(projectsDir, 'proj', `${SID}.jsonl`), old, old);
  const r = await scan({ projectsDir, since: '2026-12-01' });
  assert.deepEqual(r, { files: 0, events: [], malformed: 0, sessions: {} });
});

test('sessions maps each main transcript to its first timestamp, even when it is older than the window; subagents are left out', async () => {
  const early = (l) => l.replace('2026-12-10T10:00:01', '2026-12-01T10:00:01');
  const lines = [JSON.stringify({ type: 'summary', summary: 'no time here' }), early(bash('t1', 'ls', 1)), result('t1', 'ok', 2)];
  const r = await scan({ projectsDir: fixture(lines), since: '2026-12-05' });
  assert.deepEqual(r.sessions, { [SID]: '2026-12-01T10:00:01.000Z' });
  assert.deepEqual(r.events.map((e) => e.id), [], 'the call is before the window, the result alone makes no event');
  const sub = await scan({ projectsDir: fixture([bash('t1', 'ls', 1), result('t1', 'ok', 2)], { sub: true, name: 'agent-a1.jsonl' }), since: SINCE });
  assert.deepEqual(sub.sessions, {});
});

test('the default window is the 7 days before the injected now', async () => {
  const projectsDir = fixture([bash('t1', 'ls', 1), result('t1', 'ok', 2)]); // events at 2026-12-10T10:00Z
  const day = (d) => Date.parse(`2026-12-${d}T10:00:00Z`);
  assert.equal((await scan({ projectsDir, now: day(17) })).events.length, 1); // window starts 12-10T10:00:00Z, before the events
  assert.equal((await scan({ projectsDir, now: day(18) })).events.length, 0); // window starts 12-11T10:00:00Z, after them
});

test('CLI prints the summary line, or the JSON with --json, and exits 0', () => {
  const projectsDir = fixture([bash('t1', 'ls', 1), result('t1', 'ok', 2)]);
  const base = [SCRIPT, '--projects', projectsDir, '--since', '2026-12-01'];
  const a = spawnSync(process.execPath, base, { encoding: 'utf8' });
  assert.equal(a.status, 0);
  assert.equal(a.stdout.trim(), 'SCAN OK: 1 transcript files, 1 events');
  const b = spawnSync(process.execPath, [...base, '--json'], { encoding: 'utf8' });
  assert.equal(b.status, 0);
  assert.equal(JSON.parse(b.stdout).events[0].id, 't1');
});

test('CLI exits 2 on bad usage', () => {
  for (const args of [['--bogus'], ['--since', 'yesterday'], ['--projects']]) {
    const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, /usage/i);
  }
});

test('--self-test passes', () => {
  const r = spawnSync(process.execPath, [SCRIPT, '--self-test'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^SELF-TEST OK: \d+ cases/);
});

// request: a prompt that names a component asks for it. The event keeps the component id only, never the prompt text.
const ask = (uuid, content, sec, extra = {}) => JSON.stringify({ type: 'user', sessionId: SID, timestamp: T(sec), uuid, ...extra, message: { role: 'user', content } });
const REQ = { 'skill:backend-check': 'backend[- ]?(check|review)', 'skill:go-testing': '\\bgo test\\b' };
const runReq = async (lines, requests = REQ) => (await scan({ projectsDir: fixture(lines), since: SINCE, requests }));

test('request: a matching prompt is one event with only session, time, type, name and id', async () => {
  const r = await runReq([ask('p1', 'please do a Backend Review of this', 1), ask('p2', [{ type: 'text', text: 'and run GO TEST' }], 2)]);
  assert.deepEqual(ofType(r, 'request'), [
    { session: SID, time: T(1), type: 'request', name: 'skill:backend-check', id: 'p1' },
    { session: SID, time: T(2), type: 'request', name: 'skill:go-testing', id: 'p2' },
  ]);
  assert.ok(!JSON.stringify(r.events).includes('Backend Review'));
  assert.equal(ofType(r, 'prompt').length, 2);
});

test('request: a subagent transcript prompt emits no request event', async () => {
  // A subagent's first prompt is the orchestrator's brief, not the owner asking.
  const r = await scan({ projectsDir: fixture([ask('p1', 'please do a Backend Review', 1)], { sub: true }), since: SINCE, requests: REQ });
  assert.deepEqual(ofType(r, 'request'), []);
  assert.equal(ofType(r, 'prompt').length, 1);
});

test('request: a prompt that starts with < emits none, nor does a non-matching prompt or a scan without patterns', async () => {
  const lines = [
    ask('p1', '<cross-session-message from="x">backend review</cross-session-message>', 1),
    ask('p2', '  <task-notification>go test</task-notification>', 2),
    ask('p3', 'nothing to see here', 3),
    ask('p4', 'backend review', 4, { isMeta: true }),
  ];
  assert.deepEqual(ofType(await runReq(lines), 'request'), []);
  assert.deepEqual(ofType(await scan({ projectsDir: fixture([ask('p5', 'backend review', 1)]), since: SINCE }), 'request'), []);
});

test('request: a compaction summary that quotes an earlier request emits no request event', async () => {
  const summary = 'This session is being continued from a previous conversation. The user asked: please do a Backend Review';
  const r = await runReq([ask('p1', 'please do a Backend Review', 1), ask('p2', summary, 2, { isCompactSummary: true })]);
  assert.deepEqual(ofType(r, 'request').map((e) => e.id), ['p1']);
});

test('request: each text block is judged alone, so a request after a <system-reminder> block counts', async () => {
  const blocks = [{ type: 'text', text: '<system-reminder>go test</system-reminder>' }, { type: 'text', text: 'please do a Backend Review' }];
  const r = await runReq([ask('p1', blocks, 1), ask('p2', [{ type: 'text', text: '<task-notification>backend review</task-notification>' }], 2)]);
  assert.deepEqual(ofType(r, 'request').map((e) => [e.id, e.name]), [['p1', 'skill:backend-check']]);
});

// The harness's own messages for a call that never ran, and the fixed note it may append to a decline.
const DECLINE = "The user doesn't want to take this action right now. STOP what you are doing and wait for the user to tell you how to proceed.";
const NOTE = "\n\nNote: The user's next message may contain a correction or preference. Pay close attention \u2014 if they explain what went wrong or how they'd prefer you to work, consider saving that to memory for future sessions.";
const SKIPPED = '[Tool call skipped: your task was stopped before this call ran. Run it only if a later message tells you to continue.]';
const outcomeOf = async (content, error = true) => (await run([bash('t1', 'ls', 1), result('t1', content, 2, { error })])).events.map((e) => e.outcome);

test('a declined or a skipped call is rejected when the error result is that message', async () => {
  for (const text of [DECLINE, DECLINE + NOTE, SKIPPED]) {
    assert.deepEqual(await outcomeOf(text), ['rejected'], text);
    assert.deepEqual(await outcomeOf(`Exit code 1\nthe log says: ${text}`), ['executed'], `quoted: ${text}`);
    assert.deepEqual(await outcomeOf(text, false), ['executed'], `not an error: ${text}`);
  }
  assert.deepEqual(await outcomeOf([{ type: 'text', text: `\n  ${SKIPPED}  \n` }]), ['rejected'], 'blocks and outer blanks');
});

test('an error result that only starts like a decline or a skip did run', async () => {
  const [bare, skip] = ["The user doesn't want to take this action right now", '[Tool call skipped: your task was stopped before this call ran'];
  const texts = [`${bare} because validation failed.`, `${skip}] is the fixture under test.`, `${DECLINE} More text.`, `${DECLINE}${NOTE} More text.`, `${DECLINE}\n\nExit code 1`, `${SKIPPED}\nExit code 1`];
  for (const text of texts) assert.deepEqual(await outcomeOf(text), ['executed'], text);
});

// Skill use by reading: a session opens a skill's own SKILL.md with the Read tool.
const read = (id, file_path, sec) => use(id, 'Read', { file_path }, sec);
const skillFile = (name) => `D:/Projects/Kaizen/skills/${name}/SKILL.md`;
const readOk = (id, file, sec) => [read(id, file, sec), result(id, 'text', sec)];
const reads = (r) => ofType(r, 'skill_read').map((e) => [e.name, e.id]);

test('a Read of a skill\'s own SKILL.md is a skill_read event, whatever the copy or the separators', async () => {
  const r = await run([
    ...readOk('a', skillFile('tdd'), 1),
    ...readOk('b', 'C:\\Users\\x\\.claude\\plugins\\cache\\m\\kaizen\\1\\skills\\docs\\SKILL.md', 2),
    ...readOk('c', '/home/x/.claude/skills/discovery/SKILL.md', 3),
  ]);
  assert.deepEqual(reads(r), [['tdd', 'a'], ['docs', 'b'], ['discovery', 'c']]);
  assert.deepEqual(ofType(r, 'skill_read')[0], { session: SID, time: T(1), type: 'skill_read', name: 'tdd', id: 'a', outcome: 'executed', background: false });
  assert.deepEqual(ofType(r, 'skill'), []);
});

test('a failed, denied or unanswered Read, another file and a look-alike path are not a skill_read', async () => {
  const r = await run([
    read('a', skillFile('tdd'), 1), result('a', 'File does not exist.', 2, { error: true }),
    read('b', skillFile('docs'), 3), result('b', DENY, 4, { error: true }),
    read('c', skillFile('discovery'), 5),
    ...readOk('d', 'D:/K/skills/tdd/reference.md', 6),
    ...readOk('e', 'D:/K/docs/tdd/SKILL.md', 7),
    ...readOk('f', 'D:/K/myskills/tdd/SKILL.md', 8),
    use('g', 'Grep', { path: skillFile('tdd') }, 9), result('g', 'ok', 9),
  ]);
  assert.deepEqual(reads(r), []);
});

test('three different skills read count; a fourth makes the transcript maintenance and none counts', async () => {
  const names = ['tdd', 'docs', 'discovery', 'grilling'];
  const lines = (k) => names.slice(0, k).flatMap((name, i) => readOk(name, skillFile(name), i + 1));
  assert.equal(reads(await run(lines(3))).length, 3);
  assert.deepEqual(reads(await run(lines(4))), []);
  const copies = ['D:/K', 'D:/K/wt', 'C:/u/.claude', 'C:/u/.claude-worker'].flatMap((dir, i) => readOk(`c${i}`, `${dir}/skills/tdd/SKILL.md`, i + 1));
  assert.equal(reads(await run(copies)).length, 4, 'one skill read from four copies is one skill');
});

test('a transcript that edits a file under a skill folder is maintenance: its reads do not count, its Skill calls do', async () => {
  const change = (tool, input, text = 'ok', error = false) => run([
    ...readOk('r', skillFile('tdd'), 1),
    use('e', tool, input, 2), result('e', text, 3, { error }),
    use('s', 'Skill', { skill: 'docs' }, 4), result('s', 'ok', 5),
  ]);
  for (const [tool, input] of [['Edit', { file_path: skillFile('grilling') }], ['Write', { file_path: 'D:/K/skills/docs/notes.md' }], ['MultiEdit', { file_path: skillFile('tdd') }], ['NotebookEdit', { notebook_path: 'D:\\K\\skills\\docs\\a.ipynb' }]]) {
    const r = await change(tool, input);
    assert.deepEqual(reads(r), [], tool);
    assert.deepEqual(ofType(r, 'skill').map((e) => e.name), ['docs'], tool);
  }
  assert.deepEqual(reads(await change('Edit', { file_path: skillFile('tdd') }, 'File has not been read yet.', true)), [['tdd', 'r']], 'a failed edit changes nothing');
  assert.deepEqual(reads(await change('Edit', { file_path: 'D:/K/checks/README.md' })), [['tdd', 'r']], 'an edit outside skills');
});

test('maintenance is judged on the whole transcript file, also outside the window, and per file', async () => {
  const edit = [use('e', 'Edit', { file_path: skillFile('docs') }, 1), result('e', 'ok', 2)].map((l) => l.replace('2026-12-10', '2026-12-01'));
  const r = await scan({ projectsDir: fixture([...edit, ...readOk('r', skillFile('tdd'), 3)]), since: '2026-12-05' });
  assert.deepEqual(reads(r), []);
  const projectsDir = fixture(readOk('r', skillFile('tdd'), 3));
  const sub = path.join(projectsDir, 'proj', SID, 'subagents');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, 'agent-a1.jsonl'), `${[use('x', 'Edit', { file_path: skillFile('docs') }, 4), result('x', 'ok', 5)].join('\n')}\n`);
  assert.deepEqual(reads(await scan({ projectsDir, since: SINCE })), [['tdd', 'r']]);
});

// Profiles: with no --projects the default profile and the worker profile are read. A scratch home stands for the user's.
function profileHome(main, worker) {
  const home = path.join(root, `h${n++}`);
  for (const [dir, lines] of [['.claude', main], ['.claude-worker', worker]]) {
    if (!lines) continue;
    const project = path.join(home, dir, 'projects', 'proj');
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, `${SID}.jsonl`), `${lines.join('\n')}\n`);
  }
  return home;
}
const inHome = (home, ...args) => spawnSync(process.execPath, [SCRIPT, '--since', '2026-12-01', ...args], { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home } });
const ONE = [bash('t1', 'ls', 1), result('t1', 'ok', 2)];
const TWO = [bash('t2', 'ls', 3), result('t2', 'ok', 4)];

test('profiles: both are read by default, the summary says so, and worker events carry their profile', () => {
  const home = profileHome(ONE, TWO);
  assert.equal(inHome(home).stdout.trim(), 'SCAN OK: 2 transcript files, 2 events, 2 profiles read');
  assert.deepEqual(JSON.parse(inHome(home, '--json').stdout).events.map((e) => [e.id, e.profile]), [['t1', undefined], ['t2', 1]]);
});

test('profiles: without a worker folder one is read, and a worker folder without transcripts still counts', () => {
  assert.equal(inHome(profileHome(ONE)).stdout.trim(), 'SCAN OK: 1 transcript files, 1 events');
  const home = profileHome(ONE);
  fs.mkdirSync(path.join(home, '.claude-worker'));
  assert.equal(inHome(home).stdout.trim(), 'SCAN OK: 1 transcript files, 1 events, 2 profiles read');
});

test('profiles: a transcript present in both counts once, and one folder given twice is one home', () => {
  assert.equal(inHome(profileHome(ONE, [...ONE, ...TWO])).stdout.trim(), 'SCAN OK: 2 transcript files, 2 events, 2 profiles read');
  const linked = profileHome(ONE);
  fs.symlinkSync(path.join(linked, '.claude'), path.join(linked, '.claude-worker'), 'junction');
  assert.equal(inHome(linked).stdout.trim(), 'SCAN OK: 1 transcript files, 1 events');
});

const json = (home) => JSON.parse(inHome(home, '--json').stdout).events;

test('profiles: two sessions that share a call id are two calls', () => {
  const other = [use('t1', 'Bash', { command: 'ls' }, 1, 'sess-2'), result('t1', 'ok', 2, { sessionId: 'sess-2' })];
  assert.deepEqual(json(profileHome(ONE, other)).map((e) => [e.session, e.id]), [[SID, 't1'], ['sess-2', 't1']]);
});

test('profiles: a copied event without an id counts once; another time or session is another event', () => {
  const prompt = (sec, sessionId = SID) => JSON.stringify({ type: 'user', sessionId, timestamp: T(sec), message: { role: 'user', content: 'hello' } });
  const events = json(profileHome([prompt(1)], [prompt(1), prompt(2), prompt(1, 'sess-2')]));
  assert.deepEqual(events.map((e) => [e.type, e.session, e.time]), [['prompt', SID, T(1)], ['prompt', 'sess-2', T(1)], ['prompt', SID, T(2)]]);
});

test('profiles: every event of a session present in both is marked ambiguous, and no other', () => {
  const alone = (id, sec, sessionId) => [use(id, 'Bash', { command: 'ls' }, sec, sessionId), result(id, 'ok', sec, { sessionId })];
  const events = json(profileHome([...ONE, ...alone('d1', 5, 'sess-d')], [...ONE, ...TWO, ...alone('w1', 6, 'sess-w')]));
  assert.deepEqual(events.map((e) => [e.id, e.ambiguous]), [['t1', true], ['t2', true], ['d1', undefined], ['w1', undefined]]);
});

// A copy of a session inside one profile keeps the session and call ids: it is the same action, not a second one.
function twoFiles(first, second) {
  const projects = fixture(first, { name: 'a.jsonl' });
  fs.writeFileSync(path.join(projects, 'proj', 'b.jsonl'), second.join('\n') + '\n');
  return scan({ projectsDir: projects, since: SINCE });
}

test('two files of one profile with the same call count one trigger, one run and one failure', async () => {
  const failed = 'PreToolUse:Bash hook error: [command hook 5]: failed; blocking because onFailure is "block"';
  const lines = [
    bash('t1', 'node tools/metrics/metrics.mjs report d', 1), result('t1', 'ok', 2),
    bash('t2', 'ls', 3), result('t2', failed, 4, { error: true }),
  ];
  const r = await twoFiles(lines, lines);
  assert.equal(r.files, 2);
  assert.deepEqual(r.events.map((e) => [e.type, e.id]), [['tool_use', 't1'], ['run', 't1'], ['tool_use', 't2'], ['hook_failure', 't2']]);
});

test('two files of one profile that disagree on the outcome of a call keep the one that leaves it a trigger', async () => {
  const open = [bash('t1', 'ls', 1)];
  const rejected = [...open, result('t1', "The user doesn't want to proceed with this tool use. The tool use was rejected", 2, { error: true })];
  for (const [what, a, b] of [['rejected first', rejected, open], ['unanswered first', open, rejected]]) {
    const r = await twoFiles(a, b);
    assert.deepEqual(r.events.map((e) => [e.id, e.outcome]), [['t1', 'unknown']], what);
  }
});
