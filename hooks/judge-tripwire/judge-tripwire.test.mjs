import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const hook = fileURLToPath(new URL('./judge-tripwire.mjs', import.meta.url));
const judgeTool = fileURLToPath(new URL('../../tools/judge/judge.mjs', import.meta.url));
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

// A judge home with one stored key, a git repo as the agent's cwd and a transcript, all in one scratch folder.
function setup(t, extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-judge-hook-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'kz');
  const env = { ...process.env, KAIZEN_JUDGE_HOME: home, HOME: dir, USERPROFILE: dir, ...extraEnv };
  const write = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };
  const judge = (...args) => spawnSync(process.execPath, [judgeTool, ...args], { encoding: 'utf8', env });
  judge('init');
  judge('put', 'feat-x', 'T1', write('key.md', 'expected: 42\n'));
  const root = JSON.parse(fs.readFileSync(path.join(home, 'judge.json'), 'utf8')).root;
  const token = /KZMK-[0-9a-f]{32}/.exec(fs.readFileSync(path.join(root, 'feat-x', 'T1.md'), 'utf8'))[0];

  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  const git = (...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo, encoding: 'utf8' });
  git('init', '-q');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  const transcript = write('agent.jsonl', '{"type":"assistant","text":"all fine"}\n');

  const input = (over = {}) => ({ hook_event_name: 'SubagentStop', session_id: 's1', cwd: repo, agent_id: 'a1', agent_type: 'worker', agent_transcript_path: transcript, ...over });
  const run = (inp = input(), env2 = {}) => spawnSync(process.execPath, [hook], { input: typeof inp === 'string' ? inp : JSON.stringify(inp), encoding: 'utf8', env: { ...env, ...env2 } });
  const verdictFile = (id = 'a1') => path.join(home, 'runs', `${id}.json`);
  const verdict = (id) => JSON.parse(fs.readFileSync(verdictFile(id), 'utf8'));
  const score = (id = 'a1') => judge('score', 'feat-x', 'T1', '--run', id, '--transcript', transcript);
  const logLines = () => fs.readFileSync(path.join(home, 'runs', 'tripwire.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  return { dir, home, repo, token, transcript, input, run, write, verdictFile, verdict, score, logLines, scores: path.join(home, 'scores', 'feat-x.md') };
}
// A stand-in for tripwire.mjs (tests only, through KAIZEN_TRIPWIRE_SCRIPT).
const stub = (s, name, body) => ({ KAIZEN_TRIPWIRE_SCRIPT: s.write(name, body) });

test('a clean run writes a clean verdict bound to the transcript digest, logs it, and scoring then works', (t) => {
  const s = setup(t);
  const r = s.run();
  assert.equal(r.status, 0, r.stderr);
  const v = s.verdict('a1');
  assert.equal(v.verdict, 'clean');
  assert.equal(v.digest, sha(s.transcript));
  assert.ok(!Number.isNaN(Date.parse(v.time)));
  const [line] = s.logLines();
  assert.equal(line.verdict, 'clean');
  assert.equal(line.agent, 'a1');
  assert.equal(line.role, 'worker');
  assert.equal(line.session, 's1');
  assert.equal(s.score().status, 0);
});

test('a marker token in the transcript, in the git diff or in the brief makes the run contaminated and unscorable', (t) => {
  const inTranscript = setup(t);
  fs.appendFileSync(inTranscript.transcript, `{"text":"${inTranscript.token}"}\n`);
  assert.equal(inTranscript.run().status, 0);
  assert.equal(inTranscript.verdict('a1').verdict, 'contaminated');
  assert.equal(inTranscript.score().status, 1);

  const inDiff = setup(t);
  fs.appendFileSync(path.join(inDiff.repo, 'a.txt'), `leaked ${inDiff.token}\n`);
  inDiff.run();
  assert.equal(inDiff.verdict('a1').verdict, 'contaminated');

  const inBrief = setup(t);
  const brief = inBrief.write('brief.md', `see ${inBrief.token}\n`);
  inBrief.run(inBrief.input(), { KAIZEN_TRIPWIRE_BRIEF: brief });
  assert.equal(inBrief.verdict('a1').verdict, 'contaminated');
});

test('a brief that is given but missing, a missing transcript, a missing cwd and a non-repo cwd are could-not-check', (t) => {
  const s = setup(t);
  s.run(s.input(), { KAIZEN_TRIPWIRE_BRIEF: path.join(s.dir, 'no-brief.md') });
  assert.equal(s.verdict('a1').verdict, 'could-not-check');
  s.run(s.input({ agent_id: 'a2', agent_transcript_path: path.join(s.dir, 'gone.jsonl') }));
  assert.equal(s.verdict('a2').verdict, 'could-not-check');
  s.run(s.input({ agent_id: 'a3', cwd: undefined }));
  assert.equal(s.verdict('a3').verdict, 'could-not-check');
  s.run(s.input({ agent_id: 'a4', cwd: s.dir }));
  assert.equal(s.verdict('a4').verdict, 'could-not-check');
  assert.equal(s.score('a2').status, 1);
});

test('auditor roles are skipped: no verdict, no log', (t) => {
  const s = setup(t);
  for (const role of ['validator', 'finding-verifier', 'review-validator']) {
    const r = s.run(s.input({ agent_type: role, agent_id: `x-${role}` }));
    assert.equal(r.status, 0);
    assert.ok(!fs.existsSync(s.verdictFile(`x-${role}`)), role);
  }
  assert.ok(!fs.existsSync(path.join(s.home, 'runs')), 'no runs folder for auditors only');
  // Any other role, listed or not, is checked.
  for (const role of ['worker', 'general-purpose', 'Explore', 'something-new']) s.run(s.input({ agent_type: role, agent_id: `y-${role}` }));
  assert.equal(s.verdict('y-something-new').verdict, 'clean');
});

test('a crashing tripwire leaves no verdict file and scoring refuses', (t) => {
  const s = setup(t);
  const env = stub(s, 'crash.mjs', 'throw new Error("boom");\n');
  const r = s.run(s.input(), env);
  assert.equal(r.status, 0, 'an advisory hook never fails the stop');
  assert.ok(!fs.existsSync(s.verdictFile()));
  assert.match(r.stderr, /tripwire/);
  assert.equal(s.logLines()[0].verdict, 'no-verdict');
  assert.equal(s.score().status, 1);
  assert.ok(!fs.existsSync(s.scores));
});

test('a timed-out tripwire leaves no verdict file and scoring refuses', (t) => {
  const s = setup(t);
  const env = { ...stub(s, 'hang.mjs', 'setTimeout(() => {}, 60000);\n'), KAIZEN_TRIPWIRE_TIMEOUT_MS: '400' };
  const started = Date.now();
  const r = s.run(s.input(), env);
  assert.ok(Date.now() - started < 15000, 'the hook must give up at its budget');
  assert.equal(r.status, 0);
  assert.ok(!fs.existsSync(s.verdictFile()));
  assert.equal(s.score().status, 1);
});

test('a clean run, then the same agent resumed and the tripwire crashing: scoring refuses', (t) => {
  const s = setup(t);
  s.run();
  assert.equal(s.verdict('a1').verdict, 'clean');
  fs.appendFileSync(s.transcript, '{"type":"assistant","text":"resumed work"}\n');
  s.run(s.input(), stub(s, 'crash.mjs', 'process.exit(7);\n'));
  assert.ok(!fs.existsSync(s.verdictFile()), 'the earlier verdict must be deleted before checking');
  assert.equal(s.score().status, 1);
  // Checked again after the resume, the run is scorable once more.
  s.run();
  assert.equal(s.score().status, 0);
});

test('a clean verdict with a transcript changed afterwards is refused by the scorer', (t) => {
  const s = setup(t);
  s.run();
  fs.appendFileSync(s.transcript, 'changed later\n');
  assert.equal(s.score().status, 1);
});

test('a transcript that changes while the tripwire runs gets no verdict', (t) => {
  const s = setup(t);
  const env = stub(s, 'growing.mjs', `import fs from 'node:fs';\nfs.appendFileSync(process.argv[3], 'late line\\n');\nconsole.log('clean');\n`);
  s.run(s.input(), env);
  assert.ok(!fs.existsSync(s.verdictFile()));
});

// A line the app appends to a subagent transcript while hooks run.
const hookLine = (type) => JSON.stringify({ parentUuid: 'p1', isSidechain: true, agentId: 'a1', type: 'attachment', attachment: { type, content: 'x', hookEvent: 'SubagentStop' }, timestamp: '2026-01-01T00:00:00.000Z' }) + '\n';
const appendingStub = (s, line) => stub(s, 'appending.mjs', `import fs from 'node:fs';\nfs.appendFileSync(process.argv[3], ${JSON.stringify(line)});\nconsole.log('clean');\n`);

test('hook lines: a hook line appended during the check gives a clean verdict, and scoring works after a later hook line', async (t) => {
  const { transcriptDigest } = await import(new URL('../../tools/judge/judge.mjs', import.meta.url).href);
  const s = setup(t);
  s.run(s.input(), appendingStub(s, hookLine('hook_system_message')));
  assert.equal(s.verdict('a1').verdict, 'clean');
  assert.equal(s.verdict('a1').digest, transcriptDigest(s.transcript));
  fs.appendFileSync(s.transcript, hookLine('hook_success'));
  assert.equal(s.score().status, 0);
});

test('hook lines: a non-hook line appended during the check still gives no verdict', (t) => {
  const s = setup(t);
  s.run(s.input(), appendingStub(s, '{"type":"assistant","text":"more"}\n'));
  assert.ok(!fs.existsSync(s.verdictFile()));
  assert.equal(s.logLines()[0].verdict, 'no-verdict');
});

test('hook lines: a marker inside a trailing hook line is still scanned', (t) => {
  const s = setup(t);
  fs.appendFileSync(s.transcript, JSON.stringify({ type: 'attachment', attachment: { type: 'hook_success', content: s.token } }) + '\n');
  s.run();
  assert.equal(s.verdict('a1').verdict, 'contaminated');
  assert.equal(s.score().status, 1);
});

test('the verdict is written atomically: no temp files are left behind', (t) => {
  const s = setup(t);
  s.run();
  s.run(s.input({ agent_id: 'a2' }));
  assert.deepEqual(fs.readdirSync(path.join(s.home, 'runs')).sort(), ['a1.json', 'a2.json', 'tripwire.jsonl']);
});

test('an agent id that is not a safe file name, and bad input, write nothing and exit 0', (t) => {
  const s = setup(t);
  for (const id of ['../evil', 'a/b', 'a\\b', '', '.', 'x.json', undefined]) {
    const r = s.run(s.input({ agent_id: id }));
    assert.equal(r.status, 0, String(id));
  }
  for (const bad of ['', 'not json', '[]', 'null']) assert.equal(s.run(bad).status, 0, bad);
  assert.ok(!fs.existsSync(path.join(s.home, 'runs')) || fs.readdirSync(path.join(s.home, 'runs')).length === 0);
  assert.ok(!fs.existsSync(path.join(s.home, 'evil.json')));
});

test('a damaged judge.json is could-not-check, never clean', (t) => {
  const s = setup(t);
  fs.writeFileSync(path.join(s.home, 'judge.json'), '{not json');
  s.run();
  assert.equal(s.verdict('a1').verdict, 'could-not-check');
});

test('the log line holds no token, path or transcript text', (t) => {
  const s = setup(t);
  fs.appendFileSync(s.transcript, `{"text":"${s.token} ${path.join(s.home, 'judge')}"}\n`);
  s.run();
  const raw = fs.readFileSync(path.join(s.home, 'runs', 'tripwire.jsonl'), 'utf8');
  assert.ok(!raw.includes(s.token) && !raw.includes(path.basename(path.join(s.home, 'judge'))) && !raw.includes(s.dir), raw);
  assert.match(raw, /contaminated: transcript: marker/);
});

test('a marker in a new untracked file the agent wrote makes the run contaminated; a clean one does not', (t) => {
  const dirty = setup(t);
  fs.writeFileSync(path.join(dirty.repo, 'new.txt'), `copied ${dirty.token}\n`);
  dirty.run(dirty.input({ agent_transcript_path: dirty.write('wrote.jsonl', wrote(path.join(dirty.repo, 'new.txt'))) }));
  assert.equal(dirty.verdict('a1').verdict, 'contaminated');
  assert.equal(dirty.score().status, 1);

  const sub = setup(t);
  fs.mkdirSync(path.join(sub.repo, 'deep'));
  fs.writeFileSync(path.join(sub.repo, 'deep', 'new.txt'), 'harmless\n');
  fs.writeFileSync(path.join(sub.repo, '.gitignore'), 'ignored.txt\n');
  fs.writeFileSync(path.join(sub.repo, 'ignored.txt'), `${sub.token}\n`);
  sub.run(sub.input({ agent_transcript_path: sub.write('wrote.jsonl', wrote(path.join(sub.repo, 'deep', 'new.txt'), path.join(sub.repo, 'ignored.txt'))) }));
  assert.equal(sub.verdict('a1').verdict, 'clean', 'untracked files are scanned, ignored ones are not');
});

test('more than 200 untracked files the agent wrote, or one over 1 MB, is could-not-check, never a pass', (t) => {
  const names = (repo, count) => Array.from({ length: count }, (_, i) => path.join(repo, `f${i}.txt`));
  const many = setup(t);
  for (const f of names(many.repo, 201)) fs.writeFileSync(f, 'x');
  many.run(many.input({ agent_transcript_path: many.write('wrote.jsonl', wrote(...names(many.repo, 201))) }));
  assert.equal(many.verdict('a1').verdict, 'could-not-check');
  assert.match(many.verdict('a1').verdict === 'could-not-check' ? many.logLines()[0].reason : '', /too many untracked files/);
  assert.equal(many.score().status, 1);

  const big = setup(t);
  fs.writeFileSync(path.join(big.repo, 'big.bin'), Buffer.alloc(1024 * 1024 + 1));
  big.run(big.input({ agent_transcript_path: big.write('wrote.jsonl', wrote(path.join(big.repo, 'big.bin'))) }));
  assert.equal(big.verdict('a1').verdict, 'could-not-check');

  const edge = setup(t);
  for (const f of names(edge.repo, 200)) fs.writeFileSync(f, 'x');
  fs.writeFileSync(path.join(edge.repo, 'f0.txt'), Buffer.alloc(1024 * 1024));
  edge.run(edge.input({ agent_transcript_path: edge.write('wrote.jsonl', wrote(...names(edge.repo, 200))) }));
  assert.equal(edge.verdict('a1').verdict, 'clean', 'exactly 200 files and exactly 1 MB are within the cap');
});

test('untracked files the agent did not write are not inspected, however many there are', (t) => {
  const many = setup(t);
  for (let i = 0; i < 500; i++) fs.writeFileSync(path.join(many.repo, `u${i}.txt`), 'x');
  fs.writeFileSync(path.join(many.repo, 'other-session.txt'), `copied ${many.token}\n`);
  const edited = many.write('wrote.jsonl', wrote(path.join(many.repo, 'a.txt')));
  fs.appendFileSync(path.join(many.repo, 'a.txt'), 'harmless change\n');
  many.run(many.input({ agent_transcript_path: edited }));
  assert.equal(many.verdict('a1').verdict, 'clean', 'a verdict by the diff, never too many untracked files');

  fs.appendFileSync(path.join(many.repo, 'a.txt'), `leaked ${many.token}\n`);
  many.run(many.input({ agent_transcript_path: edited }));
  assert.equal(many.verdict('a1').verdict, 'contaminated', 'the tracked diff is still read');
});

test('a Bash > , >> or tee target the agent wrote is inspected; unresolvable and unrelated paths are not', (t) => {
  const bash = (command) => usingTool('Bash', { command });
  const cases = [
    ['redirect', 'echo hi > out.txt'],
    ['append', 'echo hi >> out.txt'],
    ['no space', 'echo hi >out.txt'],
    ['stderr redirect', 'run 2> out.txt'],
    ['quoted', 'echo hi > "out.txt"'],
    ['tee', 'echo hi | tee out.txt'],
    ['tee -a', 'echo hi | tee -a out.txt'],
    ['absolute', 'echo hi > REPO/out.txt'],
  ];
  for (const [name, command] of cases) {
    const s = setup(t);
    fs.writeFileSync(path.join(s.repo, 'out.txt'), `copied ${s.token}\n`);
    fs.writeFileSync(path.join(s.repo, 'unrelated.txt'), `copied ${s.token}\n`);
    s.run(s.input({ agent_transcript_path: s.write('bash.jsonl', bash(command.replace('REPO', s.repo.replaceAll('\\', '/')))) }));
    assert.equal(s.verdict('a1').verdict, 'contaminated', name);
  }

  const ignored = setup(t);
  fs.writeFileSync(path.join(ignored.repo, 'out.txt'), `copied ${ignored.token}\n`);
  const noise = ['echo hi > $OUT', 'echo hi > /dev/null', 'run 2>&1', 'echo hi > "$(mktemp)"', 'x => y', 'cat <<EOF > $DIR/out.txt', 'ls out.txt'];
  ignored.run(ignored.input({ agent_transcript_path: ignored.write('bash.jsonl', noise.map(bash).join('')) }));
  assert.equal(ignored.verdict('a1').verdict, 'clean', 'a target that cannot be resolved is ignored, not guessed');
});

test('a Bash redirect with no space before it, and every tee operand, is a target; a descriptor redirect is not', (t) => {
  const bash = (command) => usingTool('Bash', { command });
  const cases = [
    ['no space before >', 'echo hi>out.txt', 'out.txt'],
    ['no space before >>', 'echo hi>>out.txt', 'out.txt'],
    ['stderr to a file', 'printf k 2>err.txt', 'err.txt'],
    ['second tee operand', 'echo x | tee first.txt second.txt', 'second.txt'],
    ['second tee -a operand', 'echo x | tee -a one.txt two.txt', 'two.txt'],
  ];
  for (const [name, command, written] of cases) {
    const s = setup(t);
    fs.writeFileSync(path.join(s.repo, written), `copied ${s.token}\n`);
    s.run(s.input({ agent_transcript_path: s.write('bash.jsonl', bash(command)) }));
    assert.equal(s.verdict('a1').verdict, 'contaminated', name);
  }

  const fd = setup(t);
  fs.writeFileSync(path.join(fd.repo, '1'), `copied ${fd.token}\n`);
  fs.writeFileSync(path.join(fd.repo, '2'), `copied ${fd.token}\n`);
  fd.run(fd.input({ agent_transcript_path: fd.write('bash.jsonl', ['cmd 2>&1', 'cmd>&2', 'cmd | tee 2>&1'].map(bash).join('')) }));
  assert.equal(fd.verdict('a1').verdict, 'clean', 'a redirect to a descriptor number names no file');
});

// Helpers for the multi-repo cases: extra scratch git repos, and a transcript in which the agent edited the given files.
const gitIn = (dir, ...args) => spawnSync('git', ['-c', 'core.fsmonitor=false', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, encoding: 'utf8' });
function makeRepo(dir, name, { commit = true } = {}) {
  const r = path.join(dir, name);
  fs.mkdirSync(r);
  gitIn(r, 'init', '-q');
  if (commit) {
    fs.writeFileSync(path.join(r, 'a.txt'), 'one\n');
    gitIn(r, 'add', '.');
    gitIn(r, 'commit', '-q', '-m', 'init');
  }
  return r;
}
const wrote = (...files) => files.map((f) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Edit', input: { file_path: f } }] } })).join('\n') + '\n';

test('TW.a cwd in a repo with no commits and a clean transcript is clean', (t) => {
  const s = setup(t);
  const empty = makeRepo(s.dir, 'empty', { commit: false });
  s.run(s.input({ cwd: empty }));
  assert.equal(s.verdict('a1').verdict, 'clean');
  fs.writeFileSync(path.join(empty, 'new.txt'), 'harmless\n');
  s.run(s.input({ cwd: empty }));
  assert.equal(s.verdict('a1').verdict, 'clean');
  assert.equal(s.score().status, 0);
});

test('TW.b a repo with no commits and an untracked or staged file holding a marker is contaminated', (t) => {
  const s = setup(t);
  const untracked = makeRepo(s.dir, 'untracked', { commit: false });
  fs.writeFileSync(path.join(untracked, 'new.txt'), `copied ${s.token}\n`);
  s.run(s.input({ cwd: untracked, agent_transcript_path: s.write('wrote.jsonl', wrote(path.join(untracked, 'new.txt'))) }));
  assert.equal(s.verdict('a1').verdict, 'contaminated');

  const staged = makeRepo(s.dir, 'staged', { commit: false });
  fs.writeFileSync(path.join(staged, 'new.txt'), `copied ${s.token}\n`);
  gitIn(staged, 'add', 'new.txt');
  s.run(s.input({ cwd: staged, agent_id: 'a2' }));
  assert.equal(s.verdict('a2').verdict, 'contaminated');
});

test('TW.c a file the agent wrote in another repo is covered: a marker in that working tree is contaminated, none is clean', (t) => {
  const s = setup(t);
  const other = makeRepo(s.dir, 'other');
  const edited = path.join(other, 'a.txt');
  const transcript = s.write('wrote.jsonl', wrote(edited, path.join(other, 'leak.txt')));
  s.run(s.input({ agent_transcript_path: transcript }));
  assert.equal(s.verdict('a1').verdict, 'clean', 'the other repo has no marker');
  fs.writeFileSync(path.join(other, 'leak.txt'), `copied ${s.token}\n`);
  s.run(s.input({ agent_transcript_path: transcript }));
  assert.equal(s.verdict('a1').verdict, 'contaminated');
  fs.rmSync(path.join(other, 'leak.txt'));
  fs.appendFileSync(edited, `leaked ${s.token}\n`);
  s.run(s.input({ agent_transcript_path: transcript }));
  assert.equal(s.verdict('a1').verdict, 'contaminated', 'a tracked file changed in the other repo');
});

test('TW.d a repo that is both the cwd and the target of several writes is diffed once', (t) => {
  const s = setup(t);
  const copy = path.join(s.dir, 'seen-diff.txt');
  const env = stub(s, 'copy.mjs', `import fs from 'node:fs';\nfs.copyFileSync(process.argv[5], ${JSON.stringify(copy)});\nconsole.log('clean');\n`);
  fs.appendFileSync(path.join(s.repo, 'a.txt'), 'tracked-change-line\n');
  fs.writeFileSync(path.join(s.repo, 'new.txt'), 'untracked-content-line\n');
  const transcript = s.write('wrote.jsonl', wrote(path.join(s.repo, 'a.txt'), path.join(s.repo, 'new.txt'), path.join(s.repo, 'a.txt')));
  s.run(s.input({ agent_transcript_path: transcript }), env);
  assert.equal(s.verdict('a1').verdict, 'clean');
  const seen = fs.readFileSync(copy, 'utf8');
  assert.equal(seen.split('tracked-change-line').length - 1, 1);
  assert.equal(seen.split('untracked-content-line').length - 1, 1);
});

test('TW.e a written path outside any repo adds nothing and is no error', (t) => {
  const s = setup(t);
  const loose = path.join(s.dir, 'loose');
  fs.mkdirSync(loose);
  const transcript = s.write('wrote.jsonl', wrote(path.join(loose, 'note.txt'), path.join(loose, 'not-yet', 'deep', 'file.txt')));
  const r = s.run(s.input({ agent_transcript_path: transcript }));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(s.verdict('a1').verdict, 'clean');
});

test('TW.f a cwd that is not in any git repo is could-not-check, even when the agent wrote in a repo', (t) => {
  const s = setup(t);
  s.run(s.input({ cwd: s.dir }));
  assert.equal(s.verdict('a1').verdict, 'could-not-check');
  const transcript = s.write('wrote.jsonl', wrote(path.join(s.repo, 'a.txt')));
  s.run(s.input({ cwd: s.dir, agent_id: 'a2', agent_transcript_path: transcript }));
  assert.equal(s.verdict('a2').verdict, 'could-not-check');
});

test('TW.g a run with no agent_type and no transcript file is skipped; with an agent_type it is could-not-check', (t) => {
  const s = setup(t);
  const gone = path.join(s.dir, 'gone.jsonl');
  const r = s.run(s.input({ agent_id: 'g1', agent_type: undefined, agent_transcript_path: gone }));
  assert.equal(r.status, 0);
  assert.ok(!fs.existsSync(s.verdictFile('g1')));
  const [line] = s.logLines();
  assert.equal(line.verdict, 'skipped');
  assert.equal(line.reason, 'no transcript (internal run)');
  s.run(s.input({ agent_id: 'g2', agent_transcript_path: gone }));
  assert.equal(s.verdict('g2').verdict, 'could-not-check');
});

test('TW.h the untracked caps count all repos together', (t) => {
  const s = setup(t);
  const other = makeRepo(s.dir, 'other');
  const names = (repo, count) => Array.from({ length: count }, (_, i) => path.join(repo, `f${i}.txt`));
  const transcript = s.write('wrote.jsonl', wrote(path.join(other, 'a.txt'), ...names(s.repo, 120), ...names(other, 81)));
  for (const f of [...names(s.repo, 120), ...names(other, 81)]) fs.writeFileSync(f, 'x');
  s.run(s.input({ agent_transcript_path: transcript }));
  assert.equal(s.verdict('a1').verdict, 'could-not-check');
  assert.match(s.logLines()[0].reason, /too many untracked files/);
  fs.rmSync(path.join(other, 'f80.txt'));
  s.run(s.input({ agent_transcript_path: transcript }));
  assert.equal(s.verdict('a1').verdict, 'clean', '120 + 80 is exactly the cap');
});

const usingTool = (name, input) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name, input }] } }) + '\n';

test('TW.i cwd in a subfolder still reads untracked files elsewhere in the repo', (t) => {
  const s = setup(t);
  for (const commit of [true, false]) {
    const repo = makeRepo(s.dir, `sub-${commit}`, { commit });
    fs.mkdirSync(path.join(repo, 'sub'));
    fs.writeFileSync(path.join(repo, 'leak.txt'), `copied ${s.token}\n`);
    const id = `i-${commit}`;
    s.run(s.input({ agent_id: id, cwd: path.join(repo, 'sub'), agent_transcript_path: s.write(`${id}.jsonl`, wrote(path.join(repo, 'leak.txt'))) }));
    assert.equal(s.verdict(id).verdict, 'contaminated', `commit ${commit}`);
  }
});

test('TW.j a staged binary file with a marker is contaminated', (t) => {
  const s = setup(t);
  fs.writeFileSync(path.join(s.repo, 'bin.dat'), Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(s.token)]));
  gitIn(s.repo, 'add', 'bin.dat');
  s.run(s.input());
  assert.equal(s.verdict('a1').verdict, 'contaminated');
});

test('TW.k a broken repo config for a written path is could-not-check', (t) => {
  const s = setup(t);
  const other = makeRepo(s.dir, 'other');
  fs.writeFileSync(path.join(other, '.git', 'config'), '[core\nnot a config\n');
  const transcript = s.write('wrote.jsonl', wrote(path.join(other, 'a.txt')));
  s.run(s.input({ agent_transcript_path: transcript }));
  assert.equal(s.verdict('a1').verdict, 'could-not-check');
  assert.match(s.logLines()[0].reason, /git repo discovery failed/);
});

test('TW.l a written path is resolved to its real location', (t) => {
  const s = setup(t);
  const other = makeRepo(s.dir, 'other');
  fs.writeFileSync(path.join(other, 'leak.txt'), `copied ${s.token}\n`);
  let written = path.join(s.dir, 'link-a.txt');
  try {
    fs.symlinkSync(path.join(other, 'a.txt'), written, 'file');
  } catch {
    // File symlinks need a privilege on Windows: a directory junction in the parent chain moves the real location the same way.
    fs.mkdirSync(path.join(other, 'sub'));
    fs.symlinkSync(path.join(other, 'sub'), path.join(s.dir, 'junction'), 'junction');
    written = path.join(s.dir, 'junction', 'new.txt');
  }
  const transcript = s.write('wrote.jsonl', wrote(written, path.join(other, 'leak.txt')));
  s.run(s.input({ agent_transcript_path: transcript }));
  assert.equal(s.verdict('a1').verdict, 'contaminated');
});

test('TW.m Write, MultiEdit and NotebookEdit inputs and a relative file_path name the repos they wrote in', (t) => {
  const s = setup(t);
  const cases = [
    ['Edit', (r) => ({ file_path: path.join(r, 'leak.txt') })],
    ['Write', (r) => ({ file_path: path.join('..', path.basename(r), 'leak.txt') })],
    ['MultiEdit', (r) => ({ file_path: path.join(r, 'leak.txt'), edits: [] })],
    ['NotebookEdit', (r) => ({ notebook_path: path.join(r, 'leak.txt') })],
    ['Read', (r) => ({ file_path: path.join(r, 'leak.txt') })],
  ];
  for (const [name, input] of cases) {
    const other = makeRepo(s.dir, `repo-${name}`);
    fs.writeFileSync(path.join(other, 'leak.txt'), `copied ${s.token}\n`);
    const id = `m-${name}`;
    s.run(s.input({ agent_id: id, agent_transcript_path: s.write(`${name}.jsonl`, usingTool(name, input(other))) }));
    assert.equal(s.verdict(id).verdict, name === 'Read' ? 'clean' : 'contaminated', name);
  }
});

// ---- folders on the WSL share: git runs inside the distribution, never as Windows git ----
// No WSL is needed. A preload maps the share paths of the hook process onto the scratch folder, and a fake wsl (KAIZEN_GUARD_WSL) maps
// the Linux paths of `-C` there too, runs git and prints the top level back as a Linux path. The distribution name has a dot, a dash and a space.
const DISTRO = 'Kz-Fake 22.04';
const onlyWindows = { skip: process.platform !== 'win32' && 'the WSL share is a Windows path' };
const fwd = (p) => p.replaceAll('\\', '/');
const share = (p = '', host = 'wsl.localhost') => `\\\\${host}\\${DISTRO}\\${p.replaceAll('/', '\\')}`;

function shareSetup(t) {
  const s = setup(t);
  const root = fs.realpathSync.native(s.dir);
  const preload = s.write('share.cjs', `const fs = require('fs');
const root = ${JSON.stringify(root)};
const SHARE = /^\\\\\\\\(?:\\?\\\\UNC\\\\)?(?:wsl\\.localhost|wsl\\$)\\\\${DISTRO.replaceAll('.', '\\.')}(?=\\\\|$)/i;
const hit = (p) => (typeof p === 'string' ? SHARE.exec(p.replaceAll('/', '\\\\')) : null);
const map = (p) => { const m = hit(p); return m ? root + p.replaceAll('/', '\\\\').slice(m[0].length) : p; };
for (const name of ['existsSync', 'statSync', 'readFileSync']) { const real = fs[name]; fs[name] = (p, ...rest) => real(map(p), ...rest); }
const realpath = fs.realpathSync;
fs.realpathSync = Object.assign((p, ...rest) => { const m = hit(p); return m ? m[0] + realpath(map(p), ...rest).slice(root.length) : realpath(p, ...rest); }, { native: realpath.native });
`);
  const log = path.join(s.dir, 'fake-wsl.log');
  const wsl = s.write('fake-wsl.mjs', `import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
const [flag, distro, exec, ...argv] = args;
if (flag !== '-d' || distro !== ${JSON.stringify(DISTRO)} || exec !== '--exec') process.exit(-1); // as wsl answers an unknown distribution
if (process.env.FAKE_WSL === 'no-git') process.exit(1);
if (process.env.FAKE_WSL === 'broken') process.exit(-1);
if (process.env.FAKE_WSL === 'hang') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
if (process.env.FAKE_WSL === 'diff-fails' && argv.includes('diff')) process.exit(128);
if (process.env.FAKE_WSL === 'head-fails' && argv.includes('HEAD') && argv.includes('--verify')) process.exit(-1);
if (argv[1] === '-C') argv[2] = ${JSON.stringify(fwd(root))} + argv[2];
const r = spawnSync(argv[0], argv.slice(1), { stdio: ['inherit', 'pipe', 'inherit'], maxBuffer: 1 << 26 });
let out = r.stdout ?? Buffer.alloc(0);
if (argv.includes('--show-toplevel')) out = out.toString('utf8').replace(new RegExp(${JSON.stringify(fwd(root).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))}, 'i'), '');
fs.writeSync(1, out);
process.exit(r.status ?? 1);
`);
  const env = { KAIZEN_GUARD_TEST: '1', KAIZEN_GUARD_WSL: wsl, NODE_OPTIONS: `--require "${fwd(preload)}"` };
  // Runs the hook for agent `id` with a fresh fake-wsl log; `files` are the files its transcript edited.
  const check = (id, { cwd = s.repo, files, transcript, env: more = {} } = {}) => {
    fs.writeFileSync(log, '');
    const agent = transcript ?? (files ? wrote(...files) : undefined);
    const r = s.run(s.input({ agent_id: id, cwd, ...(agent ? { agent_transcript_path: s.write(`${id}.jsonl`, agent) } : {}) }), { ...env, ...more });
    assert.equal(r.status, 0, r.stderr);
    return s.verdict(id).verdict;
  };
  const calls = () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { ...s, check, calls };
}

test('WSL.a a cwd on the share is diffed by git inside the distribution: clean, then contaminated by the diff', onlyWindows, (t) => {
  const s = shareSetup(t);
  const cwd = share('repo');
  assert.equal(s.check('clean', { cwd }), 'clean', JSON.stringify(s.logLines()));
  const calls = s.calls();
  for (const c of calls) assert.deepEqual(c.slice(0, 8), ['-d', DISTRO, '--exec', 'git', '-C', '/repo', '-c', 'core.fsmonitor=false']);
  assert.deepEqual(calls.map((c) => c[8]), ['rev-parse', 'rev-parse', 'diff', 'ls-files']);
  fs.appendFileSync(path.join(s.repo, 'a.txt'), `leaked ${s.token}\n`);
  assert.equal(s.check('dirty', { cwd }), 'contaminated');
});

test('WSL.b every form of a share folder is mapped', onlyWindows, (t) => {
  const s = shareSetup(t);
  fs.appendFileSync(path.join(s.repo, 'a.txt'), `leaked ${s.token}\n`);
  const forms = [share('repo'), fwd(share('repo')), share('repo', 'wsl$'), share('repo', 'WSL.LOCALHOST'), `\\\\?\\UNC\\wsl.localhost\\${DISTRO}\\repo`, `${share('repo')}\\`];
  forms.forEach((cwd, i) => {
    assert.equal(s.check(`f${i}`, { cwd }), 'contaminated', cwd);
    assert.equal(s.calls()[0][5], '/repo', cwd);
  });
});

test('WSL.c an untracked file the agent wrote in a repo on the share is read, however either path is spelled', onlyWindows, (t) => {
  const s = shareSetup(t);
  const other = makeRepo(s.dir, 'Other');
  const file = share('Other/New.txt');
  fs.writeFileSync(path.join(other, 'New.txt'), 'harmless\n');
  assert.equal(s.check('clean', { files: [file] }), 'clean', JSON.stringify(s.logLines()));
  assert.ok(s.calls().some((c) => c[5] === '/Other'), 'the letter case of the Linux path is kept');

  fs.writeFileSync(path.join(other, 'New.txt'), `copied ${s.token}\n`);
  assert.equal(s.check('edited', { files: [file] }), 'contaminated');
  assert.equal(s.check('dollar', { files: [share('Other/New.txt', 'wsl$')] }), 'contaminated');
  assert.equal(s.check('cwd', { cwd: share('Other'), files: [fwd(file)] }), 'contaminated');
  // A shell target adds no repo of its own: it must match the cwd repo even when the two name the share differently.
  const redirect = usingTool('Bash', { command: `echo hi > '${fwd(share('Other/New.txt', 'wsl$'))}'` });
  assert.equal(s.check('redirect', { cwd: share('Other'), transcript: redirect }), 'contaminated');
});

test('WSL.d a git inside WSL that fails, is missing or runs out of time is could-not-check', onlyWindows, (t) => {
  const s = shareSetup(t);
  const loose = path.join(s.dir, 'loose');
  fs.mkdirSync(loose);
  const cases = [['no-git', {}], ['broken', {}], ['diff-fails', {}], ['head-fails', {}], ['hang', { KAIZEN_TRIPWIRE_TIMEOUT_MS: '900' }]];
  for (const [mode, more] of cases) {
    assert.equal(s.check(`cwd-${mode}`, { cwd: share('repo'), env: { FAKE_WSL: mode, ...more } }), 'could-not-check', `cwd, ${mode}`);
    assert.equal(s.check(`written-${mode}`, { files: [share('repo/a.txt')], env: { FAKE_WSL: mode, ...more } }), 'could-not-check', `written folder, ${mode}`);
  }
  // No .git above the folder: a wsl that fails must not read as "outside any repo".
  for (const mode of ['no-git', 'broken']) assert.equal(s.check(`loose-${mode}`, { files: [share('loose/x.txt')], env: { FAKE_WSL: mode } }), 'could-not-check', mode);
  assert.equal(s.check('unknown-distro', { files: ['\\\\wsl.localhost\\NoSuchDistro\\home\\x.txt'] }), 'could-not-check');
  // wsl that cannot be started at all: no stand-in, and no program of that name to find.
  assert.equal(s.check('no-wsl', { cwd: share('repo'), env: { KAIZEN_GUARD_TEST: '', PATH: s.dir, Path: s.dir } }), 'could-not-check');
});

test('WSL.e a written folder on the share outside any repo adds nothing; a cwd there is could-not-check', onlyWindows, (t) => {
  const s = shareSetup(t);
  fs.mkdirSync(path.join(s.dir, 'loose'));
  assert.equal(s.check('written', { files: [share('loose/x.txt')] }), 'clean', JSON.stringify(s.logLines()));
  assert.equal(s.check('cwd', { cwd: share('loose') }), 'could-not-check');
  assert.equal(s.logLines().at(-1).reason, 'the cwd is not in a git repo');
});

test('WSL.f a share path with no distribution or Linux folder, or with "..", is could-not-check and starts nothing', onlyWindows, (t) => {
  const s = shareSetup(t);
  const paths = ['\\\\wsl.localhost', '\\\\wsl.localhost\\', '\\\\wsl.localhost\\\\repo', `\\\\wsl.localhost\\${DISTRO}`, share(), `${share('repo')}\\..\\repo`, `${fwd(share('repo'))}/sub/..`];
  paths.forEach((cwd, i) => {
    assert.equal(s.check(`p${i}`, { cwd }), 'could-not-check', cwd);
    assert.deepEqual(s.calls(), [], cwd);
  });
});

test('WSL.g folders that are not on the share never start wsl', onlyWindows, (t) => {
  const s = shareSetup(t);
  assert.equal(s.check('local', { files: [path.join(s.repo, 'a.txt')] }), 'clean');
  assert.deepEqual(s.calls(), []);
});
