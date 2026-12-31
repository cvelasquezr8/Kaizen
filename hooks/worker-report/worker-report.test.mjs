import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fakeShare } from './fixtures/fake-share.mjs';
import { control, edit, makeRepo as planRepo, nestedBare, plant, plantNamed, LFS_MISSING, lfsRepo, setup as planted } from './fixtures/planted.mjs';

const hook = fileURLToPath(new URL('./worker-report.mjs', import.meta.url));
const fixture = (name) => fs.readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8');
const HEAD = 'worker-report: your report failed the contract in agents/worker.md (Report).';
const TAIL = 'Fix only the report: return the full worker-report fence again as the last thing in your reply, and do no other work. This is your only retry.';
const NO_FENCE = 'I did the work. Everything is fine and nothing else needs to be said.';

const gitIn = (dir, ...args) => spawnSync('git', ['-c', 'core.fsmonitor=false', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, HOME: dir, USERPROFILE: dir, XDG_CONFIG_HOME: dir } });
function makeRepo(dir, name) {
  const r = path.join(dir, name);
  fs.mkdirSync(r);
  gitIn(r, 'init', '-q');
  fs.writeFileSync(path.join(r, 'a.txt'), 'one\n');
  fs.writeFileSync(path.join(r, 'd.txt'), 'two\n');
  fs.mkdirSync(path.join(r, 'sub'));
  fs.writeFileSync(path.join(r, 'sub', 'b.txt'), 'three\n');
  gitIn(r, 'add', '.');
  gitIn(r, 'commit', '-q', '-m', 'init');
  return r;
}
const fwd = (p) => p.replaceAll('\\', '/');
const edits = (...files) => files.map((f) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Edit', input: { file_path: f } }] } })).join('\n') + '\n';

// A DONE report that satisfies the contract; any field can be replaced (an array gives repeated lines).
function report(over = {}) {
  const f = {
    status: 'DONE',
    summary: 'Did the task.',
    files_changed: 'none',
    validation: 'PASS `npm test`: 3 passed',
    tdd_evidence: 'RED 1 failing / GREEN 3 passed',
    skill_resolution: 'tdd',
    risks: 'none',
    questions: 'none',
    scratch: 'none',
    handoff: 'none',
    ...over,
  };
  const lines = Object.entries(f).flatMap(([k, v]) => [].concat(v).map((x) => `${k}: ${x}`));
  return `All done.\n\n\`\`\`worker-report\n${lines.join('\n')}\n\`\`\``;
}

// A guard home, a git repo as the worker's cwd and a transcript, all in one scratch folder.
function setup(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-worker-report-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'kz');
  const env = { ...process.env, KAIZEN_GUARD_HOME: home, HOME: dir, USERPROFILE: dir };
  for (const k of ['KAIZEN_GUARD_TEST', 'KAIZEN_WORKER_REPORT_GIT', 'KAIZEN_WORKER_REPORT_BUDGET_MS']) delete env[k];
  const repo = makeRepo(dir, 'repo');
  const write = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };
  // The first user message is the brief; the other lines are the worker's edits.
  const transcript = ({ brief = 'Do the task.', files = [], name = 'agent.jsonl' } = {}) =>
    write(name, `${JSON.stringify({ type: 'user', message: { role: 'user', content: brief } })}\n${files.length ? edits(...files) : ''}`);
  const input = (over = {}) => ({
    hook_event_name: 'SubagentStop', session_id: 's1', cwd: repo, agent_id: 'a1', agent_type: 'worker',
    agent_transcript_path: transcript({ name: 'default.jsonl' }), last_assistant_message: report(), stop_hook_active: false, ...over,
  });
  const run = (inp = input(), env2 = {}) => {
    const started = Date.now();
    const r = spawnSync(process.execPath, [hook], { input: typeof inp === 'string' ? inp : JSON.stringify(inp), encoding: 'utf8', env: { ...env, ...env2 } });
    return Object.assign(r, { elapsed: Date.now() - started, out: r.stdout ? JSON.parse(r.stdout) : null });
  };
  const runFile = path.join(home, 'logs', 'runs.jsonl');
  const lines = () => (fs.existsSync(runFile) ? fs.readFileSync(runFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  const last = () => lines().at(-1);
  const state = (session = 's1') => JSON.parse(fs.readFileSync(path.join(home, 'state', `guards-${session}.json`), 'utf8'));
  return { dir, home, repo, env, write, transcript, input, run, lines, last, state, runFile };
}
const reasonLines = (out) => out.reason.split('\n');
const numbered = (out) => reasonLines(out).filter((l) => /^\d+\. /.test(l));
// A git that sleeps `ms` per call, then runs the real one (tests only: needs KAIZEN_GUARD_TEST=1).
const slowGit = (s, ms, { test = true } = {}) => {
  const script = s.write('slow-git.mjs', "import { spawnSync } from 'node:child_process';\nAtomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.argv[2]));\nconst r = spawnSync('git', process.argv.slice(3), { stdio: 'inherit' });\nprocess.exit(r.status ?? 1);\n");
  return { ...(test ? { KAIZEN_GUARD_TEST: '1' } : {}), KAIZEN_WORKER_REPORT_GIT: JSON.stringify([process.execPath, script, String(ms)]) };
};

// ---- input

test('input that is not a JSON object is bad-input: exit 0, nothing on stdout, one run line', (t) => {
  const s = setup(t);
  const bad = ['', 'not json', '[]', 'null', '"text"'];
  for (const text of bad) {
    const r = s.run(text);
    assert.equal(r.status, 0, text);
    assert.equal(r.stdout, '', text);
  }
  assert.deepEqual(s.lines().map((l) => [l.verdict, l.attest, l.session]), bad.map(() => ['bad-input', 'not-run', '']));
});

test('an agent_type that is not worker is skipped, even with a report that would fail', (t) => {
  const s = setup(t);
  for (const type of ['validator', 'general-purpose', undefined]) {
    const r = s.run(s.input({ agent_type: type, last_assistant_message: NO_FENCE }));
    assert.equal(r.status, 0, String(type));
    assert.equal(r.stdout, '', String(type));
  }
  assert.deepEqual(s.lines().map((l) => l.verdict), ['skipped', 'skipped', 'skipped']);
  assert.ok(!fs.existsSync(path.join(s.home, 'state')), 'a skipped run touches no counter');
});

test('no string last_assistant_message is no-text, never a block', (t) => {
  const s = setup(t);
  for (const text of [undefined, null, 42, { text: 'x' }]) {
    const r = s.run(s.input({ last_assistant_message: text }));
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  }
  assert.deepEqual(s.lines().map((l) => l.verdict), ['no-text', 'no-text', 'no-text', 'no-text']);
});

// ---- contract

test('the report with text between the code span and the colon fails, and the attest is not run', (t) => {
  const s = setup(t);
  const r = s.run(s.input({ last_assistant_message: fixture('report-text-after-span.txt') }));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.out.decision, 'block');
  assert.equal(r.out.reason.split('\n')[0], HEAD);
  assert.ok(r.out.reason.endsWith(TAIL));
  assert.match(r.out.reason, /^1\. validation needs ": <observed result>" after the code span$/m);
  assert.deepEqual([s.last().verdict, s.last().attest, s.last().errors], ['block', 'not-run', numbered(r.out).length]);
});

test('a report with no fence and no markers fails', (t) => {
  const s = setup(t);
  const r = s.run(s.input({ last_assistant_message: NO_FENCE }));
  assert.equal(r.out.decision, 'block');
  assert.deepEqual(numbered(r.out), ['1. no worker-report fence']);
});

test('a valid DONE report passes: nothing on stdout, exit 0, verdict pass', (t) => {
  const s = setup(t);
  const r = s.run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
  assert.deepEqual([s.last().verdict, s.last().attest, s.last().errors], ['pass', 'ok', 0]);
  assert.ok(!fs.existsSync(path.join(s.home, 'state')), 'a pass touches no counter');
});

test('a KNOWN_FAIL command the brief does not list fails', (t) => {
  const s = setup(t);
  const brief = 'Task.\n\n## Known environmental failures\n- `npm run lint`: 2 files fail to parse\n\n## Verification\n- all';
  const r = s.run(s.input({
    agent_transcript_path: s.transcript({ brief }),
    last_assistant_message: report({ validation: ['PASS `npm test`: 3 passed', 'KNOWN_FAIL `npm run build`: fails on the old toolchain'] }),
  }));
  assert.equal(r.out.decision, 'block');
  assert.deepEqual(numbered(r.out), ['1. KNOWN_FAIL command not in knownFailures: npm run build']);
});

test('a KNOWN_FAIL command the brief lists passes, with a text-block brief too', (t) => {
  const s = setup(t);
  const message = report({ validation: ['PASS `npm test`: 3 passed', 'KNOWN_FAIL `npm run lint`: 2 files fail to parse'] });
  const brief = 'Task.\n\n## Known environmental failures\n- `npm run lint`: 2 files fail to parse\n- `npm run e2e`: no browser here\n\n## Verification\n- all';
  assert.equal(s.run(s.input({ agent_transcript_path: s.transcript({ brief }), last_assistant_message: message })).stdout, '');
  const blocks = s.write('blocks.jsonl', `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: brief }] } })}\n`);
  assert.equal(s.run(s.input({ agent_id: 'a2', agent_transcript_path: blocks, last_assistant_message: message })).stdout, '');
  assert.deepEqual(s.lines().map((l) => l.verdict), ['pass', 'pass']);
});

test('a brief with no known-failures section does not check KNOWN_FAIL; an unreadable transcript neither', (t) => {
  const s = setup(t);
  const message = report({ validation: ['KNOWN_FAIL `anything at all`: the brief never said'] });
  assert.equal(s.run(s.input({ last_assistant_message: message })).stdout, '');
  assert.equal(s.run(s.input({ agent_id: 'a2', agent_transcript_path: path.join(s.dir, 'gone.jsonl'), last_assistant_message: message })).stdout, '');
  assert.deepEqual(s.lines().map((l) => l.verdict), ['pass', 'pass']);
});

test('a brief whose known failures are none lists no command: any KNOWN_FAIL fails', (t) => {
  const s = setup(t);
  const brief = 'Task.\n\n## Known environmental failures\n- none\n';
  const r = s.run(s.input({
    agent_transcript_path: s.transcript({ brief }),
    last_assistant_message: report({ validation: 'KNOWN_FAIL `npm test`: broken here' }),
  }));
  assert.equal(r.out.decision, 'block');
  assert.deepEqual(numbered(r.out), ['1. KNOWN_FAIL command not in knownFailures: npm test']);
});

// ---- attest

test('a claimed file that git shows unchanged is an error', (t) => {
  const s = setup(t);
  const r = s.run(s.input({ last_assistant_message: report({ files_changed: 'a.txt - edited' }) }));
  assert.equal(r.out.decision, 'block');
  assert.deepEqual(numbered(r.out), ['1. files_changed lists a.txt but git shows no change in it']);
  assert.deepEqual([s.last().verdict, s.last().attest, s.last().errors], ['block', 'failed', 1]);
});

test('a file the worker wrote, git shows changed and files_changed does not list is an error', (t) => {
  const s = setup(t);
  fs.appendFileSync(path.join(s.repo, 'a.txt'), 'more\n');
  fs.appendFileSync(path.join(s.repo, 'd.txt'), 'more\n');
  const r = s.run(s.input({
    agent_transcript_path: s.transcript({ files: [path.join(s.repo, 'a.txt'), path.join(s.repo, 'd.txt')] }),
    last_assistant_message: report({ files_changed: 'a.txt - edited' }),
  }));
  assert.equal(r.out.decision, 'block');
  assert.deepEqual(numbered(r.out), ['1. wrote d.txt but files_changed does not list it']);
});

test('files_changed none with a written and changed file is an error', (t) => {
  const s = setup(t);
  fs.appendFileSync(path.join(s.repo, 'a.txt'), 'more\n');
  const r = s.run(s.input({ agent_transcript_path: s.transcript({ files: [path.join(s.repo, 'a.txt')] }) }));
  assert.equal(r.out.decision, 'block');
  assert.deepEqual(numbered(r.out), ['1. wrote a.txt but files_changed does not list it']);
});

test('a written and changed file listed in scratch, relative or absolute, is no error', (t) => {
  const s = setup(t);
  fs.writeFileSync(path.join(s.repo, 'tmp1.txt'), 'x');
  fs.writeFileSync(path.join(s.repo, 'tmp2.txt'), 'x');
  const r = s.run(s.input({
    agent_transcript_path: s.transcript({ files: [path.join(s.repo, 'tmp1.txt'), path.join(s.repo, 'tmp2.txt')] }),
    last_assistant_message: report({ scratch: `tmp1.txt, ${fwd(path.join(s.repo, 'tmp2.txt'))}` }),
  }));
  assert.equal(r.stdout, '', r.stdout);
  assert.deepEqual([s.last().verdict, s.last().attest], ['pass', 'ok']);
});

test('another session changing a file in the repo is no error', (t) => {
  const s = setup(t);
  fs.appendFileSync(path.join(s.repo, 'a.txt'), 'mine\n');
  fs.appendFileSync(path.join(s.repo, 'd.txt'), 'theirs\n');
  fs.writeFileSync(path.join(s.repo, 'stray.txt'), 'theirs\n');
  const r = s.run(s.input({
    agent_transcript_path: s.transcript({ files: [path.join(s.repo, 'a.txt')] }),
    last_assistant_message: report({ files_changed: 'a.txt - edited' }),
  }));
  assert.equal(r.stdout, '', r.stdout);
  assert.deepEqual([s.last().verdict, s.last().attest], ['pass', 'ok']);
});

test('a claim inside no repo is not checked', (t) => {
  const s = setup(t);
  const loose = path.join(s.dir, 'loose');
  fs.mkdirSync(loose);
  const r = s.run(s.input({ last_assistant_message: report({ files_changed: `${fwd(path.join(loose, 'note.txt'))} - note` }) }));
  assert.equal(r.stdout, '', r.stdout);
  assert.deepEqual([s.last().verdict, s.last().attest], ['pass', 'ok']);
});

test('a relative claim matches when the cwd is outside the repo', (t) => {
  const s = setup(t);
  fs.appendFileSync(path.join(s.repo, 'a.txt'), 'more\n');
  const files = [path.join(s.repo, 'a.txt')];
  // Relative to the repo top, and relative to the cwd (the folder that holds the repo).
  for (const [id, claim] of [['a1', 'a.txt'], ['a2', 'repo/a.txt']]) {
    const r = s.run(s.input({ agent_id: id, cwd: s.dir, agent_transcript_path: s.transcript({ files, name: `${id}.jsonl` }), last_assistant_message: report({ files_changed: `${claim} - edited` }) }));
    assert.equal(r.stdout, '', `${claim}: ${r.stdout}`);
  }
  assert.deepEqual(s.lines().map((l) => [l.verdict, l.attest]), [['pass', 'ok'], ['pass', 'ok']]);
});

test('a claim with backslashes matches the file', (t) => {
  const s = setup(t);
  fs.appendFileSync(path.join(s.repo, 'sub', 'b.txt'), 'more\n');
  const r = s.run(s.input({
    agent_transcript_path: s.transcript({ files: [path.join(s.repo, 'sub', 'b.txt')] }),
    last_assistant_message: report({ files_changed: 'sub\\b.txt - edited' }),
  }));
  assert.equal(r.stdout, '', r.stdout);
  assert.deepEqual([s.last().verdict, s.last().attest], ['pass', 'ok']);
});

test('a claim in another letter case matches on Windows', { skip: process.platform !== 'win32' }, (t) => {
  const s = setup(t);
  fs.appendFileSync(path.join(s.repo, 'sub', 'b.txt'), 'more\n');
  const r = s.run(s.input({
    agent_transcript_path: s.transcript({ files: [path.join(s.repo, 'sub', 'b.txt')] }),
    last_assistant_message: report({ files_changed: 'SUB/B.TXT - edited' }),
  }));
  assert.equal(r.stdout, '', r.stdout);
  assert.deepEqual([s.last().verdict, s.last().attest], ['pass', 'ok']);
});

test('a renamed file matches by its new path', (t) => {
  const s = setup(t);
  gitIn(s.repo, 'mv', 'd.txt', 'e.txt');
  const r = s.run(s.input({
    agent_transcript_path: s.transcript({ files: [path.join(s.repo, 'e.txt')] }),
    last_assistant_message: report({ files_changed: 'e.txt - renamed from d.txt' }),
  }));
  assert.equal(r.stdout, '', r.stdout);
  assert.deepEqual([s.last().verdict, s.last().attest], ['pass', 'ok']);
});

test('an untracked new file matches', (t) => {
  const s = setup(t);
  fs.mkdirSync(path.join(s.repo, 'fresh'));
  fs.writeFileSync(path.join(s.repo, 'fresh', 'new.txt'), 'x');
  const r = s.run(s.input({
    agent_transcript_path: s.transcript({ files: [path.join(s.repo, 'fresh', 'new.txt')] }),
    last_assistant_message: report({ files_changed: 'fresh/new.txt - new' }),
  }));
  assert.equal(r.stdout, '', r.stdout);
  assert.deepEqual([s.last().verdict, s.last().attest], ['pass', 'ok']);
});

// ---- retry and ceiling

const failing = (s, over = {}) => s.input({ last_assistant_message: NO_FENCE, ...over });

test('the first failure of an agent blocks with the reason, and counts the agent and the session', (t) => {
  const s = setup(t);
  const r = s.run(failing(s));
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(Object.keys(r.out), ['decision', 'reason']);
  assert.equal(r.out.decision, 'block');
  assert.deepEqual(reasonLines(r.out), [HEAD, '1. no worker-report fence', TAIL]);
  assert.equal(s.last().verdict, 'block');
  const st = s.state();
  assert.deepEqual([st.hits['worker-report:agent:a1'], st.hits['worker-report:blocks'], st.denies], [1, 1, 0]);
});

test('the same agent failing again is not blocked: fail-after-retry and a systemMessage', (t) => {
  const s = setup(t);
  s.run(failing(s));
  const r = s.run(failing(s));
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.out, { systemMessage: 'worker-report: worker a1 report still fails: no worker-report fence' });
  assert.equal(s.last().verdict, 'fail-after-retry');
  assert.equal(s.state().hits['worker-report:blocks'], 1, 'a run that does not block counts nothing');
});

test('stop_hook_active true is never blocked and counts nothing', (t) => {
  const s = setup(t);
  const r = s.run(failing(s, { stop_hook_active: true }));
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.out.systemMessage.startsWith('worker-report: worker a1 report still fails: '));
  assert.ok(!('decision' in r.out));
  assert.equal(s.last().verdict, 'fail-after-retry');
  assert.ok(!fs.existsSync(path.join(s.home, 'state', 'guards-s1.json')) || !('worker-report:agent:a1' in s.state().hits));
});

test('the sixth failing agent of a session hits the ceiling: no block, a systemMessage', (t) => {
  const s = setup(t);
  for (let i = 1; i <= 5; i++) assert.equal(s.run(failing(s, { agent_id: `a${i}` })).out.decision, 'block', `agent ${i}`);
  const r = s.run(failing(s, { agent_id: 'a6' }));
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!('decision' in r.out));
  assert.ok(r.out.systemMessage.startsWith('worker-report: worker a6 report still fails: '));
  assert.equal(s.last().verdict, 'ceiling');
  assert.deepEqual([s.state().hits['worker-report:blocks'], s.state().denies], [5, 0]);
});

test('another session starts at zero', (t) => {
  const s = setup(t);
  for (let i = 1; i <= 6; i++) s.run(failing(s, { agent_id: `a${i}` }));
  assert.equal(s.last().verdict, 'ceiling');
  const r = s.run(failing(s, { session_id: 's2', agent_id: 'a7' }));
  assert.equal(r.out.decision, 'block');
  assert.equal(s.last().verdict, 'block');
});

test('the block lists at most 10 errors, each cut to 300 characters', (t) => {
  const s = setup(t);
  const minimal = '```worker-report\nstatus: DONE\n```';
  const r = s.run(failing(s, { last_assistant_message: minimal }));
  assert.equal(r.out.decision, 'block');
  assert.equal(numbered(r.out).length, 10);
  assert.ok(numbered(r.out)[9].startsWith('10. '));
  assert.ok(s.last().errors >= 11, 'the run line counts every error, not only the listed ones');

  const long = s.run(failing(s, { agent_id: 'a2', last_assistant_message: `\`\`\`worker-report\nstatus: ${'x'.repeat(500)}\n\`\`\`` }));
  const cut = numbered(long.out).find((l) => l.includes('bad status'));
  assert.ok(cut && cut.replace(/^\d+\. /, '').length <= 300, cut?.length);
});

test('the systemMessage names the first 3 errors only', (t) => {
  const s = setup(t);
  s.run(failing(s, { last_assistant_message: '```worker-report\nstatus: DONE\n```' }));
  const r = s.run(failing(s, { last_assistant_message: '```worker-report\nstatus: DONE\n```' }));
  const text = r.out.systemMessage;
  for (const e of ['missing field summary', 'missing field files_changed', 'missing field validation']) assert.ok(text.includes(e), e);
  assert.ok(!text.includes('missing field tdd_evidence'), text);
});

// ---- fail open, budget, run line

test('an error inside the hook fails open: exit 0, nothing on stdout, a stderr note, verdict error', (t) => {
  const s = setup(t);
  fs.mkdirSync(path.join(s.home, 'state'), { recursive: true });
  fs.writeFileSync(path.join(s.home, 'state', 'guards-s1.json'), '{not json');
  const r = s.run(failing(s));
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /worker-report/);
  assert.equal(s.last().verdict, 'error');
});

test('a budget of 1 ms makes the attest could-not-check and still answers the parse verdict', (t) => {
  const s = setup(t);
  fs.appendFileSync(path.join(s.repo, 'a.txt'), 'more\n');
  const written = s.transcript({ files: [path.join(s.repo, 'a.txt')] });
  const env = { KAIZEN_WORKER_REPORT_BUDGET_MS: '1' };
  const ok = s.run(s.input({ agent_transcript_path: written }), env);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, '', 'an attest that was not made reports no attest error');
  assert.deepEqual([s.last().verdict, s.last().attest], ['pass', 'could-not-check']);
  const bad = s.run(failing(s), env);
  assert.equal(bad.status, 0, bad.stderr);
  assert.equal(bad.out.decision, 'block');
  assert.deepEqual([s.last().verdict, s.last().attest], ['block', 'not-run']);
});

test('a git that sleeps 5000 ms per call with a 2000 ms budget: could-not-check, answered, logged, under 3500 ms', (t) => {
  const s = setup(t);
  const r = s.run(s.input(), { ...slowGit(s, 5000), KAIZEN_WORKER_REPORT_BUDGET_MS: '2000' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
  assert.deepEqual([s.last().verdict, s.last().attest], ['pass', 'could-not-check']);
  assert.ok(r.elapsed < 3500, `elapsed ${r.elapsed}`);
  assert.equal(s.lines().length, 1);
});

test('a git that sleeps 700 ms per call: the budget shrinks across calls, and a roomy budget attests ok', (t) => {
  const s = setup(t);
  const repos = [s.repo, makeRepo(s.dir, 'repo2'), makeRepo(s.dir, 'repo3')];
  for (const r of repos) fs.appendFileSync(path.join(r, 'a.txt'), 'more\n');
  const files = repos.map((r) => path.join(r, 'a.txt'));
  const message = report({ files_changed: files.map((f) => `${fwd(f)} - edited`) });
  const over = { agent_transcript_path: s.transcript({ files }), last_assistant_message: message };

  const tight = s.run(s.input(over), { ...slowGit(s, 700), KAIZEN_WORKER_REPORT_BUDGET_MS: '2500' });
  assert.equal(tight.status, 0, tight.stderr);
  assert.ok(tight.elapsed < 3500, `elapsed ${tight.elapsed}`);
  assert.deepEqual([s.last().verdict, s.last().attest], ['pass', 'could-not-check']);

  const roomy = s.run(s.input({ ...over, agent_id: 'a2' }), { ...slowGit(s, 700), KAIZEN_WORKER_REPORT_BUDGET_MS: '20000' });
  assert.equal(roomy.status, 0, roomy.stderr);
  assert.equal(roomy.stdout, '');
  assert.deepEqual([s.last().verdict, s.last().attest], ['pass', 'ok']);
});

test('the slow-git override is ignored without KAIZEN_GUARD_TEST=1', (t) => {
  const s = setup(t);
  const r = s.run(s.input(), { ...slowGit(s, 5000, { test: false }), KAIZEN_WORKER_REPORT_BUDGET_MS: '2000' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([s.last().verdict, s.last().attest], ['pass', 'ok']);
});

test('every call makes one run line with the fixed fields and no report text or path', (t) => {
  const s = setup(t);
  const secret = 'UNIQUE-SUMMARY-TEXT-4417';
  s.run(s.input({ last_assistant_message: report({ summary: secret, files_changed: `${fwd(s.repo)}/a.txt - note` }) }));
  s.run(failing(s, { agent_id: 'a2', last_assistant_message: `${secret} ${fwd(s.dir)}` }));
  const [a, b] = s.lines();
  assert.equal(s.lines().length, 2);
  for (const l of [a, b]) {
    assert.equal(l.component, 'worker-report');
    assert.equal(l.session, 's1');
    assert.equal(l.toolUseId, null);
    assert.equal(typeof l.ms, 'number');
    assert.equal(typeof l.errors, 'number');
    assert.ok(!Number.isNaN(Date.parse(l.time)));
    assert.deepEqual(Object.keys(l).filter((k) => k !== 'slow').sort(), ['attest', 'component', 'errors', 'ms', 'session', 'time', 'toolUseId', 'verdict']);
  }
  assert.deepEqual([a.verdict, a.attest, a.errors], ['block', 'failed', 1]);
  assert.deepEqual([b.verdict, b.attest], ['block', 'not-run']);
  const raw = fs.readFileSync(s.runFile, 'utf8');
  assert.ok(!raw.includes(secret) && !raw.includes(fwd(s.dir)) && !raw.includes('a.txt'), raw);
});

test('an unwritable log folder changes neither stdout nor exit code', (t) => {
  const s = setup(t);
  const normal = s.run();
  const file = s.write('not-a-folder', 'x');
  const blocked = s.run(s.input(), { KAIZEN_GUARD_HOME: file });
  assert.equal(blocked.status, normal.status);
  assert.equal(blocked.stdout, normal.stdout);
  assert.equal(blocked.status, 0);
});

// ---- attest: shell writes, folder claims, links

const shellRun = (command) => `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command } }] } })}\n`;

test('a shell command that only mentions a redirect, while someone else changes the file, is no error', (t) => {
  const s = setup(t);
  fs.appendFileSync(path.join(s.repo, 'a.txt'), 'theirs\n');
  const r = s.run(s.input({ agent_transcript_path: s.write('shell.jsonl', shellRun("printf '%s' 'example > a.txt'")) }));
  assert.equal(r.stdout, '', r.stdout);
  assert.deepEqual([s.last().verdict, s.last().attest], ['pass', 'ok']);
});

test('a real shell redirect write is not attested: files_changed none still passes', (t) => {
  const s = setup(t);
  fs.appendFileSync(path.join(s.repo, 'a.txt'), 'x\n');
  const r = s.run(s.input({ agent_transcript_path: s.write('shell.jsonl', shellRun('echo x > a.txt')) }));
  assert.equal(r.stdout, '', r.stdout);
  assert.deepEqual([s.last().verdict, s.last().attest], ['pass', 'ok']);
});

test('a folder claim does not list the files written under it', (t) => {
  const s = setup(t);
  fs.appendFileSync(path.join(s.repo, 'a.txt'), 'more\n');
  fs.appendFileSync(path.join(s.repo, 'sub', 'b.txt'), 'more\n');
  const files = [path.join(s.repo, 'a.txt'), path.join(s.repo, 'sub', 'b.txt')];
  const r = s.run(s.input({ agent_transcript_path: s.transcript({ files }), last_assistant_message: report({ files_changed: '. - updated' }) }));
  assert.equal(r.out.decision, 'block');
  assert.deepEqual(numbered(r.out), ['1. wrote a.txt but files_changed does not list it', '2. wrote sub/b.txt but files_changed does not list it']);

  const folder = s.run(s.input({ agent_id: 'a2', agent_transcript_path: s.transcript({ files: [files[1]] }), last_assistant_message: report({ files_changed: 'sub/ - x' }) }));
  assert.equal(folder.out.decision, 'block');
  assert.deepEqual(numbered(folder.out), ['1. wrote sub/b.txt but files_changed does not list it']);
});

test('a folder claim with changes under it is still no (i) error', (t) => {
  const s = setup(t);
  fs.appendFileSync(path.join(s.repo, 'sub', 'b.txt'), 'theirs\n');
  const r = s.run(s.input({ last_assistant_message: report({ files_changed: 'sub/ - x' }) }));
  assert.equal(r.stdout, '', r.stdout);
});

test('a claim through a junction matches the real file git reports', (t) => {
  const s = setup(t);
  fs.mkdirSync(path.join(s.repo, 'real'));
  fs.writeFileSync(path.join(s.repo, 'real', 'a.txt'), 'x');
  fs.symlinkSync(path.join(s.repo, 'real'), path.join(s.repo, 'link'), 'junction');
  fs.appendFileSync(path.join(s.repo, '.git', 'info', 'exclude'), 'link\n');
  const r = s.run(s.input({
    agent_transcript_path: s.transcript({ files: [path.join(s.repo, 'link', 'a.txt')] }),
    last_assistant_message: report({ files_changed: 'link/a.txt - new' }),
  }));
  assert.equal(r.stdout, '', r.stdout);
  assert.deepEqual([s.last().verdict, s.last().attest], ['pass', 'ok']);
});

// ---- repos on the WSL share, paths that hold " - ", letter case ----
const onlyWindows = { skip: process.platform !== 'win32' && 'the WSL share is a Windows path' };

test('a repo on the WSL share is attested by git inside the distribution', onlyWindows, (t) => {
  const s = setup(t);
  const log = path.join(s.dir, 'wsl.log');
  const wsl = s.write('fake-wsl.mjs', `import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
process.stdout.write(args.includes('status') ? ' M a.txt\\0' : '/repo\\n');
`);
  const env = { KAIZEN_GUARD_TEST: '1', KAIZEN_GUARD_WSL: wsl };
  const cwd = '\\\\wsl.localhost\\Kz-Fake\\repo';
  s.run(s.input({ cwd, last_assistant_message: report({ files_changed: 'a.txt - changed' }) }), env);
  assert.deepEqual([s.last().verdict, s.last().attest], ['pass', 'ok']);
  s.run(s.input({ cwd, last_assistant_message: report({ files_changed: 'd.txt - changed' }) }), env);
  assert.deepEqual([s.last().verdict, s.last().attest], ['block', 'failed']);
  for (const l of fs.readFileSync(log, 'utf8').trim().split('\n')) assert.deepEqual(JSON.parse(l).slice(0, 6), ['-d', 'Kz-Fake', '--exec', 'git', '-C', '/repo']);
});

const DISTRO = 'Kz-Fake 22.04';
const share = (p, host = 'wsl.localhost') => `\\\\${host}\\${DISTRO}\\${p.replaceAll('/', '\\')}`;
const put = (file, text = 'x\n') => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };

// The share is the scratch folder (see the fixture). `attest` runs the hook for a new agent and session and gives back what it answered.
function shareSetup(t) {
  const s = setup(t);
  const fake = fakeShare(s.dir, DISTRO);
  let n = 0;
  const attest = (claims, { cwd = s.repo, files = [], env = {} } = {}) => {
    const id = `w${n++}`;
    const agent_transcript_path = s.transcript({ files, name: `${id}.jsonl` });
    const r = s.run(s.input({ agent_id: id, session_id: id, cwd, agent_transcript_path, last_assistant_message: report({ files_changed: claims }) }), { ...fake.env, ...env });
    return { got: [s.last().verdict, s.last().attest], errors: r.out ? numbered(r.out) : [] };
  };
  return { ...s, attest };
}
const PASS = { got: ['pass', 'ok'], errors: [] };
const NOT_CHANGED = (claim) => `files_changed lists ${claim} but git shows no change in it`;
const NOT_LISTED = (file) => `wrote ${file} but files_changed does not list it`;
const blocked = (...errors) => ({ got: ['block', 'failed'], errors: errors.map((e, i) => `${i + 1}. ${e}`) });

test('a claim whose path holds " - " matches its file: relative, absolute and backticked, in a local repo', (t) => {
  const s = setup(t);
  const file = put(path.join(s.repo, '000 - Notes', 'a.md'));
  const relative = '000 - Notes/a.md';
  let n = 0;
  for (const claim of [relative, fwd(file), `\`${relative}\``, `\`${fwd(file)}\``]) {
    const id = `c${n++}`;
    const r = s.run(s.input({ agent_id: id, session_id: id, agent_transcript_path: s.transcript({ files: [file] }), last_assistant_message: report({ files_changed: `${claim} - wrote it - and checked` }) }));
    assert.equal(r.stdout, '', `${claim}: ${r.stdout}`);
    assert.deepEqual([s.last().verdict, s.last().attest], ['pass', 'ok'], claim);
  }
});

test('the longest leading part that names a changed file or folder is the claimed path', (t) => {
  const s = setup(t);
  const files = [put(path.join(s.repo, 'x')), put(path.join(s.repo, 'x - y.txt'))];
  const both = s.run(s.input({ agent_transcript_path: s.transcript({ files }), last_assistant_message: report({ files_changed: ['x - y.txt - the second', 'x - the first'] }) }));
  assert.equal(both.stdout, '', both.stdout);
  put(path.join(s.repo, '001 - More', 'b.md'));
  const folder = s.run(s.input({ agent_id: 'a2', session_id: 's2', last_assistant_message: report({ files_changed: '001 - More/ - added' }) }));
  assert.equal(folder.stdout, '', folder.stdout);
});

test('a path with " - " does not hide a wrong claim: a claim naming no change, a changed file nobody claims', (t) => {
  const s = setup(t);
  const a = put(path.join(s.repo, '000 - Notes', 'a.md'));
  const b = put(path.join(s.repo, '000 - Notes', 'b.md'));
  const run = (id, files, claims) => numbered(s.run(s.input({ agent_id: id, session_id: id, agent_transcript_path: s.transcript({ files, name: `${id}.jsonl` }), last_assistant_message: report({ files_changed: claims }) })).out);
  assert.deepEqual(run('a1', [a], '000 - Notes/other.md - x'), [`1. ${NOT_CHANGED('000')}`, `2. ${NOT_LISTED('000 - Notes/a.md')}`]);
  assert.deepEqual(run('a2', [a, b], '000 - Notes/a.md - x'), [`1. ${NOT_LISTED('000 - Notes/b.md')}`]);
  // A `..` in the description cannot turn a claim of nothing into a claim of a folder above.
  assert.deepEqual(run('a3', [], 'ghost.txt - moved/../.. - later'), [`1. ${NOT_CHANGED('ghost.txt')}`]);
});

test('on the share too, a claim whose path holds " - " matches its file, from a share cwd and from a local one', onlyWindows, (t) => {
  const s = shareSetup(t);
  put(path.join(s.repo, '000 - Notes', 'a.md'));
  const file = share('repo/000 - Notes/a.md');
  const local = makeRepo(s.dir, 'local');
  for (const [claim, cwd] of [['000 - Notes/a.md', share('repo')], [fwd(file), share('repo')], [`\`${file}\``, share('repo')], [fwd(file), local], [`\`${file}\``, local]]) {
    assert.deepEqual(s.attest(`${claim} - wrote it`, { cwd, files: [file] }), PASS, `${claim} from ${cwd}`);
  }
  assert.deepEqual(s.attest('000 - Notes/other.md - x', { cwd: share('repo'), files: [file] }), blocked(NOT_CHANGED('000'), NOT_LISTED('000 - Notes/a.md')));
});

test('a claim naming the share by the other host matches the file written through the first', onlyWindows, (t) => {
  const s = shareSetup(t);
  fs.appendFileSync(path.join(s.repo, 'a.txt'), 'more\n');
  for (const [edited, claimed] of [['wsl.localhost', 'wsl$'], ['wsl$', 'wsl.localhost']]) {
    const answer = s.attest(`${fwd(share('repo/a.txt', claimed))} - x`, { cwd: share('repo', edited), files: [share('repo/a.txt', edited)] });
    assert.deepEqual(answer, PASS, `edited through ${edited}`);
  }
});

test('two repos on the share that differ only in letter case are both attested', onlyWindows, (t) => {
  const s = shareSetup(t);
  for (const name of ['upper', 'lower']) fs.appendFileSync(path.join(makeRepo(s.dir, name), 'a.txt'), 'more\n');
  const files = [share('Proj/a.txt'), share('proj/a.txt')];
  const env = { FAKE_SHARE_NAMES: JSON.stringify({ Proj: 'upper', proj: 'lower' }) };
  const [upper, lower] = files.map((f) => `${fwd(f)} - x`);
  assert.deepEqual(s.attest([upper, lower], { cwd: share('Proj'), files, env }), PASS);
  assert.deepEqual(s.attest(upper, { cwd: share('Proj'), files, env }), blocked(NOT_LISTED('a.txt')));
});

// ---- the two lines asked only when the task calls for them: cause and simplify

const BUGFIX = 'Task type: bugfix\n\nDo the task.';

// The hook with no folder of this machine in its environment, the lines of the decision log and one run for each agent.
function buildSetup(t) {
  const s = setup(t);
  for (const k of Object.keys(s.env)) if (k.startsWith('KAIZEN_') && k !== 'KAIZEN_GUARD_HOME') delete s.env[k];
  const logFile = path.join(s.home, 'logs', 'guards.jsonl');
  const decisions = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  const guards = (text) => { fs.mkdirSync(s.home, { recursive: true }); fs.writeFileSync(path.join(s.home, 'guards.json'), typeof text === 'string' ? text : JSON.stringify({ guards: { 'worker-report': text } })); };
  const ask = ({ agent = 'a1', brief = 'Do the task.', files = [], over = {}, extra = {}, active = false } = {}) => s.run(s.input({
    agent_id: agent,
    stop_hook_active: active,
    agent_transcript_path: s.transcript({ brief, files, name: `${agent}.jsonl` }),
    // the two lines go to their place, after tdd_evidence
    last_assistant_message: report(over).replace(/^tdd_evidence: .*$/m, (line) => [line, ...Object.entries(extra).map(([k, v]) => `${k}: ${v}`)].join('\n')),
  }));
  const named = () => decisions().map((d) => `${d.caller} ${d.rule} ${d.verdict}`);
  return { ...s, logFile, decisions, guards, ask, named };
}
const silentRun = (r, note) => { assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', ''], note); };
// A claim of one code file of the repo; a test that uses it writes the file first.
const CODE = { files_changed: 'src/tool.mjs - added' };

test('build lines: a bugfix report with no cause passes in log mode, prints nothing and leaves one would-deny line, no second one for the same agent', (t) => {
  const s = buildSetup(t);
  silentRun(s.ask({ brief: BUGFIX }));
  assert.deepEqual([s.last().verdict, s.last().errors, s.last().lacks], ['pass', 0, ['cause']]);
  const [line, ...more] = s.decisions();
  assert.deepEqual(more, []);
  assert.deepEqual([line.guard, line.rule, line.verdict, line.session, line.caller], ['worker-report', 'cause', 'would-deny', 's1', 'worker:a1']);
  assert.match(line.reason, /^F30: .*\ba1\b/);
  silentRun(s.ask({ brief: BUGFIX }));
  assert.deepEqual(s.named(), ['worker:a1 cause would-deny']);
  silentRun(s.ask({ brief: BUGFIX, agent: 'a2' }));
  assert.deepEqual(s.named(), ['worker:a1 cause would-deny', 'worker:a2 cause would-deny']);

  put(path.join(s.repo, 'src', 'tool.mjs'));
  silentRun(s.ask({ brief: BUGFIX, agent: 'a3', over: CODE }));
  assert.deepEqual(s.named().slice(2), ['worker:a3 cause would-deny', 'worker:a3 simplify would-deny']);
  assert.deepEqual(s.last().lacks, ['cause', 'simplify']);

  const other = s.ask({ brief: BUGFIX, agent: 'a4', over: { questions: 'Which one?' } });
  assert.equal(numbered(other.out).length, 1, other.stdout);
  assert.deepEqual(s.named().slice(4), ['worker:a4 cause would-deny']);
});

test('build lines: in enforce mode a missing cause is an error of the one block, deny, and after the retry nothing blocks', (t) => {
  const s = buildSetup(t);
  s.guards({ mode: 'log', rules: { cause: 'enforce' } });
  const first = s.ask({ brief: BUGFIX, over: { questions: 'Which one?' } });
  assert.equal(first.out.decision, 'block', first.stderr);
  assert.equal(numbered(first.out).length, 2);
  assert.equal(numbered(first.out)[1], '2. the brief says Task type: bugfix: add "cause: <path>:<line> <why the bug happens there, in words>" after tdd_evidence');
  assert.equal(s.last().errors, 2);
  assert.deepEqual(s.named(), ['worker:a1 cause deny']);

  const again = s.ask({ brief: BUGFIX, active: true });
  assert.ok(!('decision' in again.out), again.stdout);
  assert.match(again.out.systemMessage, /cause: <path>:<line>/);
  assert.deepEqual(s.named(), ['worker:a1 cause deny']);

  // A block that could not be sent only records what it would have done.
  const spent = s.ask({ brief: BUGFIX, agent: 'a2', active: true });
  assert.ok(!('decision' in spent.out), spent.stdout);
  assert.deepEqual(s.named(), ['worker:a1 cause deny', 'worker:a2 cause would-deny']);

  // The run line of the retry says which line still lacked.
  s.guards({ mode: 'enforce' });
  put(path.join(s.repo, 'src', 'tool.mjs'));
  const cases = [['b1', { cause: 'src/a.js:3 the sum starts at one' }, 'simplify'], ['b2', { simplify: 'nothing to change' }, 'cause']];
  for (const [agent, extra, still] of cases) {
    const blocked = s.ask({ brief: BUGFIX, agent, over: CODE });
    assert.equal(numbered(blocked.out).length, 2, blocked.stdout);
    assert.deepEqual(s.last().lacks, ['cause', 'simplify']);
    s.ask({ brief: BUGFIX, agent, over: CODE, extra, active: true });
    assert.deepEqual([s.last().verdict, s.last().lacks], ['fail-after-retry', [still]]);
  }
});

test('build lines: a cause with no path and line does not count, one with a place and a reason does', (t) => {
  const s = buildSetup(t);
  const bad = ['at 10:30 it broke', '10:30 it broke', 'src/a.js the total skipped a row', 'src/a.js:12', '`src/a.js:12`', 'src/a.js:12 - ', 'line:12 the total', 'src/a.js:12abc broke', 'src/a.js:12 src/b.js:34', '`src/a.js:12` `src/b.js:34`', '`src/a.js`:12', 'src/a.js:12-14', 'src/a.js:12,34 src/b.js:5'];
  bad.forEach((cause, i) => silentRun(s.ask({ brief: BUGFIX, agent: `bad${i}`, extra: { cause } }), cause));
  assert.deepEqual(s.named(), bad.map((_, i) => `worker:bad${i} cause would-deny`));

  const good = ['src/a.js:12 the total skipped a row', 'total.js:3: the sum starts at one', '`src/a.js:12` the total skipped a row', '`C:\\work\\my app\\a.js:3`: the sum starts at one', 'C:/work/a.js:3 - the sum starts at one', 'C:\\work\\a.js:3 the sum starts at one', 'the total in src/a.js:12 skipped a row', '`src/a.js`:12 the sum starts at one', '`src/a.js:12-14` the sum starts at one', 'src/a.js:12-14 the sum starts at one', 'src/my app/a.js:12 the sum starts at one', 'a.js:1 and b.js:2', 'src/a.mjs:12,34 the sum starts at one', 'src/a.mjs:12\u201314 the sum starts at one', '`src/a.mjs:12/34` the sum starts at one', 'src/a.mjs:12-14,20 the sum starts at one'];
  good.forEach((cause, i) => silentRun(s.ask({ brief: BUGFIX, agent: `good${i}`, extra: { cause } }), cause));
  assert.equal(s.decisions().length, bad.length);
});

test('build lines: no Task type line, another type or a report that is not done asks for no cause', (t) => {
  const s = buildSetup(t);
  const briefs = ['Do the task.', 'Task type: tool\n', 'The Task type: bugfix rows are apart.', 'Task type: bugfix and more\n', 'Rows with Task type: bugfix\n'];
  briefs.forEach((brief, i) => silentRun(s.ask({ brief, agent: `b${i}` }), brief));
  const notDone = [
    { status: 'PARTIAL', handoff: 'done one; pending two; checks `npm test`: ok' },
    { status: 'BLOCKED', questions: 'Which one?' },
    { status: 'NEEDS_CONTEXT', questions: 'Which one?' },
  ];
  notDone.forEach((over, i) => silentRun(s.ask({ brief: BUGFIX, agent: `n${i}`, over }), over.status));
  assert.deepEqual(s.decisions(), []);

  // The line counts in any letter case, with a final dot, among CRLF lines.
  silentRun(s.ask({ brief: 'Intro\r\ntask TYPE: BugFix.\r\nMore', agent: 'c1' }));
  silentRun(s.ask({ brief: BUGFIX, agent: 'c2', over: { status: 'DONE_WITH_CONCERNS', risks: 'none checked' } }));
  silentRun(s.ask({ brief: 'Task type: bugfix  \nMore', agent: 'c3' }));
  assert.deepEqual(s.named(), ['worker:c1 cause would-deny', 'worker:c2 cause would-deny', 'worker:c3 cause would-deny']);
});

test('build lines: a changed code file with no simplify line is named, also when only a folder is claimed', (t) => {
  const s = buildSetup(t);
  put(path.join(s.repo, 'src', 'tool.mjs'));
  for (const [agent, claim] of [['a1', 'src/tool.mjs - added'], ['a2', 'src/ - added']]) silentRun(s.ask({ agent, over: { files_changed: claim } }), claim);
  assert.deepEqual(s.named(), ['worker:a1 simplify would-deny', 'worker:a2 simplify would-deny']);
  assert.match(s.decisions()[0].reason, /^F31: .*\ba1\b/);

  // A report with another error is not attested: its claims count as written, a folder among them does not.
  s.guards({ mode: 'enforce' });
  const written = s.ask({ agent: 'a3', over: { files_changed: '`src/tool.mjs` - added', questions: 'Which one?' } });
  assert.equal(numbered(written.out).length, 2, written.stdout);
  assert.match(numbered(written.out)[1], /simplify: /);
  const folder = s.ask({ agent: 'a4', over: { files_changed: 'src/ - added', questions: 'Which one?' } });
  assert.equal(numbered(folder.out).length, 1, folder.stdout);
  assert.deepEqual(s.named().slice(2), ['worker:a3 simplify deny']);

  // A code file the worker wrote and left out is asked in the same block.
  const left = s.ask({ agent: 'a5', files: [path.join(s.repo, 'src', 'tool.mjs')] });
  assert.equal(numbered(left.out).length, 2, left.stdout);
  assert.match(numbered(left.out)[1], /simplify: /);
  // A claim git shows unchanged is read as written.
  const gone = s.ask({ agent: 'a6', over: { files_changed: 'src/gone.mjs - x' } });
  assert.equal(numbered(gone.out).length, 2, gone.stdout);

  // Code among docs, under one folder, a manifest, outside every repository and with " - " in its folder.
  s.guards({ mode: 'log' });
  for (const f of ['a.md', 'package.json', 'z.mjs']) put(path.join(s.repo, 'mix', f));
  put(path.join(s.repo, '000 - Notes', 'tool.mjs'));
  const before = s.decisions().length;
  const asked = [
    ['c1', { files_changed: ['mix/a.md - x', 'mix/z.mjs - x'] }],
    ['c2', { files_changed: 'mix/ - x' }],
    ['c3', { files_changed: 'mix/package.json - x' }],
    ['c4', { files_changed: `${fwd(path.join(s.dir, 'out', 'x.mjs'))} - x` }],
    ['c5', { files_changed: '000 - Notes/tool.mjs - x', questions: 'Which one?' }],
  ];
  for (const [agent, over] of asked) s.ask({ agent, over });
  assert.deepEqual(s.named().slice(before), asked.map(([agent]) => `worker:${agent} simplify would-deny`));
  // With git not asked in time, the claims count as written.
  s.run(s.input({ agent_id: 'c6', last_assistant_message: report(CODE) }), { KAIZEN_GUARD_TEST: '1', KAIZEN_WORKER_REPORT_BUDGET_MS: '1' });
  assert.equal(s.last().attest, 'could-not-check');
  assert.equal(s.named().at(-1), 'worker:c6 simplify would-deny');
});

test('build lines: any simplify value, nothing to change too, leaves no line', (t) => {
  const s = buildSetup(t);
  s.guards({ mode: 'enforce' });
  put(path.join(s.repo, 'src', 'tool.mjs'));
  for (const [agent, simplify] of [['a1', 'nothing to change'], ['a2', 'merged two helpers']]) silentRun(s.ask({ agent, over: { files_changed: 'src/tool.mjs - added' }, extra: { simplify } }), simplify);
  assert.deepEqual(s.decisions(), []);

  // An empty value is no value: the parser refuses it and the line is still owed.
  const empty = s.ask({ agent: 'a3', brief: BUGFIX, over: CODE, extra: { cause: '', simplify: '' } });
  assert.equal(numbered(empty.out).length, 4, empty.stdout);
  assert.deepEqual(s.named(), ['worker:a3 cause deny', 'worker:a3 simplify deny']);
});

test('build lines: a report that changed only docs or config, and a brief of no type, leave no line and pass as before', (t) => {
  const s = buildSetup(t);
  s.guards({ mode: 'enforce' });
  fs.appendFileSync(path.join(s.repo, 'a.txt'), 'more\n');
  for (const f of ['docs/notes.md', 'settings/app.json']) put(path.join(s.repo, f));
  silentRun(s.ask({ over: { files_changed: ['a.txt - edited', 'docs/ - added', 'settings/app.json - added'] } }));
  silentRun(s.ask({ agent: 'a2' }));
  assert.deepEqual(s.decisions(), []);
  assert.deepEqual(s.lines().map((l) => [l.verdict, l.attest, l.errors]), [['pass', 'ok', 0], ['pass', 'ok', 0]]);
  assert.ok(!fs.existsSync(path.join(s.home, 'state')), 'a pass touches no counter');
  assert.ok(s.lines().every((l) => !('lacks' in l)), 'a report that owes neither line has the run line it had');

  // Outside every repository, or a folder nobody changed.
  s.guards({ mode: 'log' });
  const out = fwd(path.join(s.dir, 'out'));
  put(path.join(s.dir, 'out', 'a.md'));
  for (const [agent, claim] of [['b1', `${out}/ - wrote`], ['b2', `${out}/items/015 - Name/STATUS.md - wrote`]]) silentRun(s.ask({ agent, over: { files_changed: claim } }), claim);
  const unchanged = s.ask({ agent: 'b3', over: { files_changed: 'sub/ - wrote' } });
  assert.equal(numbered(unchanged.out).length, 1, unchanged.stdout);
  assert.deepEqual(s.decisions(), []);
  // With git not asked, beside another error.
  const written = ['docs - x', '. - x', '000 - Notes/a.md - x', '`docs/a.md` - x', 'notes/ - added a.mjs - then this'];
  written.forEach((claim, i) => {
    s.ask({ agent: `w${i}`, over: { files_changed: claim, questions: 'Which one?' } });
    assert.deepEqual(s.decisions(), [], claim);
  });
});

test('build lines: an unreadable guards.json asks nothing, an unknown rule name or an unwritable decision log is one line, and the report is still judged', (t) => {
  const s = buildSetup(t);
  const oneLine = (r, form) => assert.match(r.stderr, new RegExp(`^worker-report: [^\\n]*${form}[^\\n]*\\n$`));
  s.guards('{not json');
  const passed = s.ask({ brief: BUGFIX });
  assert.deepEqual([passed.status, passed.stdout], [0, '']);
  oneLine(passed, 'guards\\.json');
  const judged = s.ask({ brief: BUGFIX, agent: 'a2', over: { files_changed: 'a.txt - edited' } });
  assert.deepEqual(numbered(judged.out), ['1. files_changed lists a.txt but git shows no change in it']);
  oneLine(judged, 'guards\\.json');
  assert.deepEqual(s.decisions(), []);

  s.guards({ mode: 'log', rules: { 'no-such-rule': 'enforce' } });
  const unknown = s.ask({ brief: BUGFIX, agent: 'a3' });
  assert.deepEqual([unknown.status, unknown.stdout], [0, '']);
  oneLine(unknown, 'no-such-rule');
  assert.deepEqual(s.named(), ['worker:a3 cause would-deny']);

  s.guards({ mode: 'log' });
  fs.rmSync(s.logFile);
  fs.mkdirSync(s.logFile);
  const unwritten = s.ask({ brief: BUGFIX, agent: 'a4' });
  assert.deepEqual([unwritten.status, unwritten.stdout], [0, '']);
  oneLine(unwritten, 'decision line');
  assert.deepEqual([s.last().verdict, s.last().lacks], ['pass', ['cause']]);
  fs.rmdirSync(s.logFile);

  // An odd rule name and an odd agent id are quoted as data.
  s.guards({ mode: 'log', rules: { 'x\ny; rm': 'enforce' } });
  const odd = s.ask({ brief: BUGFIX, agent: 'a5' });
  assert.ok(odd.stderr.includes(String.raw`'x\x0ay\x3b rm'`), odd.stderr);
  s.run(s.input({ agent_id: 'evil\nid', agent_transcript_path: s.transcript({ brief: BUGFIX, name: 'odd.jsonl' }) }));
  assert.ok(s.decisions().at(-1).reason.includes(String.raw`'evil\x0aid'`), s.decisions().at(-1).reason);

  // A state that another hook holds is waited for briefly, once, and gives one line for both rules.
  s.guards({ mode: 'log' });
  put(path.join(s.repo, 'src', 'tool.mjs'));
  const stateFile = path.join(s.home, 'state', 'guards-s1.json');
  const marked = s.decisions().length;
  fs.writeFileSync(`${stateFile}.lock`, 'another hook');
  const held = s.ask({ brief: BUGFIX, agent: 'a6', over: CODE });
  fs.rmSync(`${stateFile}.lock`);
  assert.deepEqual([held.status, held.stdout], [0, '']);
  oneLine(held, 'marked');
  assert.ok(held.elapsed < 3000, `elapsed ${held.elapsed}`);
  assert.equal(s.decisions().length, marked);

  // Marks that cannot be saved give no line, so none is written twice.
  if (process.platform === 'win32') {
    fs.chmodSync(stateFile, 0o444);
    for (let i = 0; i < 2; i++) oneLine(s.ask({ brief: BUGFIX, agent: 'a7' }), 'marked');
    fs.chmodSync(stateFile, 0o666);
    assert.equal(s.decisions().length, marked);
  }
});

// What the hook says about a run that edited one file and claims it.
const attested = (s, name, cwd, file) => {
  const r = s.run(s.input({ cwd, agent_transcript_path: s.transcript({ name: `${name}.jsonl`, files: [file] }), last_assistant_message: report({ files_changed: `${file} - edited` }) }));
  assert.equal(r.status, 0, r.stderr);
  return s.last().attest;
};

test('the report of a run in a repository that configures commands runs none of them, nor does one of the bare folder a clone carries', (t) => {
  const s = setup(t);
  const repo = plant(planRepo(path.join(s.dir, 'planted')));
  edit(repo.dir);
  repo.ran();
  assert.equal(attested(s, 'planted', repo.dir, `${repo.dir}/a.txt`), 'ok', JSON.stringify(s.last()));
  assert.ok(!repo.ran(), 'the repository ran its own command');
  control(repo);
  const nested = nestedBare(fs.mkdtempSync(path.join(s.dir, 'nested-')));
  edit(nested.lib);
  nested.ran();
  assert.equal(attested(s, 'nested', nested.dir, `${nested.lib}/a.txt`), 'could-not-check');
  assert.ok(!nested.ran(), 'the bare folder of the clone ran its command');
  control(nested, nested.lib);
});

test('a filter that cannot be turned off leaves the report unchecked, never attested', (t) => {
  const s = setup(t);
  const repo = plantNamed(planRepo(path.join(s.dir, 'named')));
  edit(repo.dir);
  repo.ran();
  assert.equal(attested(s, 'named', repo.dir, `${repo.dir}/a.txt`), 'could-not-check');
  assert.ok(!repo.ran(), 'the repository ran its own command');
  control(repo);
});

test('after the check of a report in an ordinary Git LFS repository the work tree is as it was', { skip: LFS_MISSING }, (t) => {
  const s = setup(t);
  const repo = lfsRepo(s.dir);
  const before = repo.tree();
  const r = s.run(s.input({ cwd: repo.dir, agent_transcript_path: s.transcript({ name: 'lfs.jsonl', files: [`${repo.dir}/x.bin`] }), last_assistant_message: report({ files_changed: 'x.bin - edited' }) }), repo.env);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(s.last().attest, 'ok', JSON.stringify(s.last()));
  assert.deepEqual(repo.tree(), before);
});

// A repository that holds one submodule, sm, both committed.
const withSubmodule = (s) => {
  const top = planRepo(path.join(s.dir, 'top'));
  const sm = planRepo(path.join(top.dir, 'sm'));
  fs.writeFileSync(path.join(top.dir, '.gitmodules'), '[submodule "sm"]\n\tpath = sm\n\turl = ./sm\n');
  planted(top.dir, 'add', '.gitmodules', 'sm');
  planted(top.dir, 'commit', '-q', '-m', 'sm');
  return { top, sm };
};
const claimed = (s, name, cwd, claim) => {
  const r = s.run(s.input({ cwd, agent_transcript_path: s.transcript({ name: `${name}.jsonl` }), last_assistant_message: report({ files_changed: `${claim} - edited by the codemod` }) }));
  assert.equal(r.status, 0, r.stderr);
  return s.last().attest;
};

test('a claim of a submodule, or of a file in it, that a command changed is true; a claim of what is unchanged there is not', (t) => {
  const s = setup(t);
  const { top, sm } = withSubmodule(s);
  assert.equal(claimed(s, 'clean', top.dir, 'sm'), 'failed');
  fs.writeFileSync(path.join(sm.dir, 'a.txt'), 'by a script\n');
  assert.equal(claimed(s, 'whole', top.dir, 'sm'), 'ok');
  assert.equal(claimed(s, 'file', top.dir, 'sm/a.txt'), 'ok');
  assert.equal(claimed(s, 'other', top.dir, 'sm/b.txt'), 'failed');
});

// The verdict and the errors for a report that claims `claims`, from a run that used no editing tool.
const judged = (s, cwd, claims) => {
  const r = s.run(s.input({ cwd, last_assistant_message: report({ files_changed: claims.map((c) => `${c} - edited by the codemod`) }) }));
  assert.equal(r.status, 0, r.stderr);
  return { got: [s.last().verdict, s.last().attest], errors: r.out ? numbered(r.out) : [] };
};

test('a claim in an ignored folder whose .git file points nowhere keeps its error, and so does a false claim beside it', (t) => {
  const s = setup(t);
  const repo = planRepo(path.join(s.dir, 'plain'));
  fs.mkdirSync(path.join(repo.dir, '.git', 'info'), { recursive: true });
  fs.appendFileSync(path.join(repo.dir, '.git', 'info', 'exclude'), 'old/\n');
  fs.mkdirSync(path.join(repo.dir, 'old'));
  fs.writeFileSync(path.join(repo.dir, 'old', '.git'), 'gitdir: ./nowhere\n');
  fs.writeFileSync(path.join(repo.dir, 'old', 'f.txt'), 'one\n');
  assert.deepEqual(judged(s, repo.dir, ['b.txt', 'old/f.txt']), blocked(NOT_CHANGED('b.txt'), NOT_CHANGED('old/f.txt')));
});

test('a claim of a clean submodule with a filter that cannot be turned off keeps its error, and so does a false claim beside it', (t) => {
  const s = setup(t);
  const { top, sm } = withSubmodule(s);
  plantNamed(sm);
  assert.deepEqual(judged(s, top.dir, ['sm', 'b.txt']), blocked(NOT_CHANGED('sm'), NOT_CHANGED('b.txt')));
  assert.ok(!sm.ran(), 'the submodule ran its own command');
});

test('a claim of a file inside .git stays a claim that git shows no change in', (t) => {
  const s = setup(t);
  const repo = planRepo(path.join(s.dir, 'plain'));
  assert.equal(claimed(s, 'git', repo.dir, '.git/config'), 'failed', JSON.stringify(s.last()));
});

test('the run line of a report left unchecked over a filter says that cause', (t) => {
  const s = setup(t);
  const repo = plantNamed(planRepo(path.join(s.dir, 'named')));
  edit(repo.dir);
  assert.equal(attested(s, 'why', repo.dir, `${repo.dir}/a.txt`), 'could-not-check');
  assert.equal(s.last().why, 'filter-refused');
  assert.ok(!repo.ran(), 'the repository ran its own command');
});
