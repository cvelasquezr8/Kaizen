import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const guard = fileURLToPath(new URL('./surface-guard.mjs', import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-surface-guard-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const fwd = (p) => p.replace(/\\/g, '/');
const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const readLog = (home) => {
  const file = path.join(home, 'logs', 'guards.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
};

let n = 0;
const folder = (name) => { const d = path.join(root, `${name}-${++n}`); fs.mkdirSync(d, { recursive: true }); return d; };

// One worker editor call. The worker transcript holds the brief as its first line; `form` picks how the hook input points
// at it: a = agent_transcript_path, b = transcript_path named agent-<id>.jsonl, c = the main transcript (default).
// A fresh guard home per call unless one is given, so the log holds only this call's lines.
function call(o = {}) {
  const id = ++n;
  const home = o.home ?? fs.mkdtempSync(path.join(root, 'home-'));
  const session = o.session ?? `s${id}`;
  const agent = o.agent ?? `a${id}`;
  const proj = o.proj ?? fs.mkdtempSync(path.join(root, 'proj-'));
  const form = o.form ?? 'c';
  const main = path.join(proj, `${session}.jsonl`);
  const worker = form === 'a' ? path.join(proj, 'a', 'brief.jsonl')
    : form === 'b' ? path.join(proj, 'b', `agent-${agent}.jsonl`)
      : path.join(proj, session, 'subagents', `agent-${agent}.jsonl`);
  put(main, '');
  if (o.asDir) fs.mkdirSync(worker, { recursive: true });
  else if (o.raw !== undefined) put(worker, o.raw);
  else if (o.brief !== undefined) {
    const content = o.blocks ? [{ type: 'text', text: o.brief }] : o.brief;
    put(worker, `${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'ok' } })}\n`);
  }
  if (o.guards) put(path.join(home, 'guards.json'), JSON.stringify(o.guards));
  if (o.guardsRaw !== undefined) put(path.join(home, 'guards.json'), o.guardsRaw);
  o.setup?.(home);
  const tool = o.tool ?? 'Write';
  const toolInput = o.toolInput ?? (tool === 'Bash' ? { command: 'echo hi' } : tool === 'NotebookEdit' ? { notebook_path: o.file } : { file_path: o.file });
  const input = {
    hook_event_name: 'PreToolUse',
    session_id: session,
    transcript_path: form === 'b' ? worker : main,
    ...(form === 'a' ? { agent_transcript_path: worker } : {}),
    cwd: 'cwd' in o ? o.cwd : root,
    ...('scratch' in o ? { scratchpad_dir: o.scratch } : {}),
    ...(o.noAgent ? {} : { agent_id: agent, agent_type: o.agentType ?? 'worker' }),
    tool_name: tool,
    tool_input: toolInput,
  };
  const t = performance.now();
  const r = spawnSync(process.execPath, [guard], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, KAIZEN_GUARD_HOME: home, ...o.env } });
  const ms = performance.now() - t;
  return { ...r, ms, home, session, log: readLog(home), decision: r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null };
}

// The brief text: a task line, then the lines under test.
const B = (...lines) => ['Task: T1', '', ...lines, ''].join('\n');
const briefWith = (repo, ...surfaces) => B(`Surface root: ${fwd(repo)}`, ...surfaces.map((s) => `Surface: ${s}`));

const ok = (r) => assert.equal(r.status, 0, `exit ${r.status}: ${r.stderr}`);
const silent = (r) => { ok(r); assert.equal(r.stdout, ''); assert.deepEqual(r.log, []); };
const oneLine = (r, rule, verdict) => {
  ok(r);
  assert.equal(r.stdout, '');
  assert.equal(r.log.length, 1, JSON.stringify(r.log));
  assert.equal(r.log[0].guard, 'surface-guard');
  assert.equal(r.log[0].rule, rule);
  assert.equal(r.log[0].verdict, verdict);
  return r.log[0];
};
const wouldDeny = (r) => oneLine(r, 'outside-surface', 'would-deny');
const info = (r, reason) => assert.match(oneLine(r, 'no-surface', 'info').reason, reason);

// ---- S1 scope: only a worker editor call is judged ----

const outsideBrief = (repo) => briefWith(repo, 'in.txt');

test('S1 the main thread is not judged', () => {
  const repo = folder('repo');
  silent(call({ noAgent: true, brief: outsideBrief(repo), file: path.join(repo, 'out.txt') }));
});

test('S1 an Explore agent is not judged', () => {
  const repo = folder('repo');
  silent(call({ agentType: 'Explore', brief: outsideBrief(repo), file: path.join(repo, 'out.txt') }));
});

test('S1 a worker Read call is not judged', () => {
  const repo = folder('repo');
  silent(call({ tool: 'Read', brief: outsideBrief(repo), file: path.join(repo, 'out.txt') }));
});

test('S1 a worker Bash call is not judged', () => {
  const repo = folder('repo');
  silent(call({ tool: 'Bash', brief: outsideBrief(repo), file: path.join(repo, 'out.txt') }));
});

// ---- S2 brief lookup ----

for (const form of ['a', 'b', 'c']) {
  test(`S2 the brief is found in form ${form}`, () => {
    const repo = folder('repo');
    silent(call({ form, brief: outsideBrief(repo), file: path.join(repo, 'in.txt') }));
    wouldDeny(call({ form, brief: outsideBrief(repo), file: path.join(repo, 'out.txt') }));
  });
}

test('S2 a brief written as an array of text blocks is found', () => {
  const repo = folder('repo');
  silent(call({ blocks: true, brief: outsideBrief(repo), file: path.join(repo, 'in.txt') }));
  wouldDeny(call({ blocks: true, brief: outsideBrief(repo), file: path.join(repo, 'out.txt') }));
});

// The brief sits where the id would lead if it were trusted, so only the id check keeps it unread.
for (const agent of ['a/b', 'a\\b', 'x..y']) {
  test(`S2 an agent_id of ${JSON.stringify(agent)} reads nothing: brief not found`, () => {
    const repo = folder('repo');
    info(call({ agent, brief: outsideBrief(repo), file: path.join(repo, 'out.txt') }), /brief not found/);
  });
}

for (const session of ['s/x', 's\\x', '..', 's..x']) {
  test(`S2 a session_id of ${JSON.stringify(session)} reads nothing: brief not found`, () => {
    const repo = folder('repo');
    info(call({ session, brief: outsideBrief(repo), file: path.join(repo, 'out.txt') }), /brief not found/);
  });
}

test('S2 a missing transcript: brief not found', () => {
  const repo = folder('repo');
  info(call({ file: path.join(repo, 'out.txt') }), /brief not found/);
});

test('S2 a first line over 1 MiB: brief not found', () => {
  const repo = folder('repo');
  const row = JSON.stringify({ type: 'user', message: { role: 'user', content: outsideBrief(repo) + 'x'.repeat(1048576) } });
  assert.ok(row.length > 1048576);
  info(call({ raw: `${row}\n`, file: path.join(repo, 'out.txt') }), /brief not found/);
});

// ---- S3 declaration ----

for (const [label, bullet] of [['no bullet', ''], ['a "- " bullet', '- '], ['a "* " bullet', '* ']]) {
  test(`S3 a Surface line with ${label}`, () => {
    const repo = folder('repo');
    const brief = B(`${bullet}Surface: ${fwd(path.join(repo, 'a.txt'))}`);
    silent(call({ brief, file: path.join(repo, 'a.txt') }));
    wouldDeny(call({ brief, file: path.join(repo, 'b.txt') }));
  });
}

test('S3 a bullet also works on the Surface root line', () => {
  const repo = folder('repo');
  const brief = B(`- Surface root: ${fwd(repo)}`, '- Surface: a.txt');
  silent(call({ brief, cwd: root, file: path.join(repo, 'a.txt') }));
  wouldDeny(call({ brief, cwd: root, file: path.join(repo, 'b.txt') }));
});

test('S3 a backticked value with a note after it allows the path alone', () => {
  const repo = folder('repo');
  const brief = B(`Surface root: ${fwd(repo)}`, 'Surface: `a/b.txt` (new)');
  silent(call({ brief, file: path.join(repo, 'a', 'b.txt') }));
  wouldDeny(call({ brief, file: path.join(repo, 'a', 'b.txt (new)') }));
  wouldDeny(call({ brief, file: path.join(repo, 'a', 'c.txt') }));
});

test('S3 an unbackticked value may hold spaces', () => {
  const repo = folder('repo');
  const brief = B(`Surface root: ${fwd(repo)}`, 'Surface: dir with space/f.txt');
  silent(call({ brief, file: path.join(repo, 'dir with space', 'f.txt') }));
  wouldDeny(call({ brief, file: path.join(repo, 'dir with space', 'g.txt') }));
});

test('S3 a value ending in / is a folder', () => {
  const repo = folder('repo');
  const brief = briefWith(repo, 'src/');
  silent(call({ brief, file: path.join(repo, 'src', 'deep', 'x.txt') }));
  wouldDeny(call({ brief, file: path.join(repo, 'other', 'x.txt') }));
});

test('S3 a value ending in a backslash is a folder', () => {
  const repo = folder('repo');
  const brief = briefWith(repo, 'src\\');
  silent(call({ brief, file: path.join(repo, 'src', 'deep', 'x.txt') }));
  wouldDeny(call({ brief, file: path.join(repo, 'other', 'x.txt') }));
});

test('S3 an existing folder written without a trailing slash covers the files under it', () => {
  const repo = folder('repo');
  fs.mkdirSync(path.join(repo, 'src'));
  const brief = briefWith(repo, 'src');
  silent(call({ brief, file: path.join(repo, 'src', 'y', 'z.txt') }));
  wouldDeny(call({ brief, file: path.join(repo, 'other', 'z.txt') }));
});

test('S3 a value that is not an existing folder is exactly one file', () => {
  const repo = folder('repo');
  const brief = briefWith(repo, 'src');
  silent(call({ brief, file: path.join(repo, 'src') }));
  wouldDeny(call({ brief, file: path.join(repo, 'src', 'z.txt') }));
});

test('S3 two Surface root lines: ambiguous Surface root', () => {
  const a = folder('repo');
  const b = folder('repo');
  info(call({ brief: B(`Surface root: ${fwd(a)}`, `Surface root: ${fwd(b)}`, 'Surface: f.txt'), file: path.join(a, 'out.txt') }), /ambiguous Surface root/);
});

test('S3 a relative Surface root: ambiguous Surface root', () => {
  const repo = folder('repo');
  info(call({ brief: B('Surface root: some/relative', 'Surface: f.txt'), file: path.join(repo, 'out.txt') }), /ambiguous Surface root/);
});

test('S3 only a free-text Allowed edit surfaces list: no Surface line in the brief', () => {
  const repo = folder('repo');
  const brief = B('## Allowed edit surfaces', '- hooks/x.mjs (new)', '- hooks/y.mjs');
  info(call({ brief, cwd: repo, file: path.join(repo, 'hooks', 'x.mjs') }), /no Surface line in the brief/);
});

test('S3 Surface lines only inside a fenced block: no Surface line in the brief', () => {
  const repo = folder('repo');
  const brief = B('Template:', '```', `Surface root: ${fwd(repo)}`, 'Surface: x.txt', '```');
  info(call({ brief, file: path.join(repo, 'x.txt') }), /no Surface line in the brief/);
});

test('S3 a fenced Surface line adds nothing next to a real one', () => {
  const repo = folder('repo');
  const brief = B(`Surface root: ${fwd(repo)}`, 'Surface: real.txt', '```', 'Surface: fenced.txt', '```');
  silent(call({ brief, file: path.join(repo, 'real.txt') }));
  wouldDeny(call({ brief, file: path.join(repo, 'fenced.txt') }));
});

test('S3 an indented Surface line is not a declaration: no Surface line in the brief', () => {
  const repo = folder('repo');
  info(call({ brief: B('  Surface: a.txt'), cwd: repo, file: path.join(repo, 'a.txt') }), /no Surface line in the brief/);
});

test('S3 an indented Surface line adds nothing next to a real one', () => {
  const repo = folder('repo');
  const brief = B(`Surface root: ${fwd(repo)}`, 'Surface: real.txt', '  Surface: indented.txt');
  silent(call({ brief, file: path.join(repo, 'real.txt') }));
  wouldDeny(call({ brief, file: path.join(repo, 'indented.txt') }));
});

test('S3 a literal [id] entry allows exactly that file', () => {
  const repo = folder('repo');
  const brief = briefWith(repo, 'app/[id]/page.tsx');
  silent(call({ brief, file: path.join(repo, 'app', '[id]', 'page.tsx') }));
  wouldDeny(call({ brief, file: path.join(repo, 'app', 'i', 'page.tsx') }));
});

test('S3 a Git Bash Surface root form resolves to the drive path', { skip: process.platform !== 'win32' }, () => {
  const repo = folder('repo');
  const bash = `/${repo[0].toLowerCase()}${fwd(repo).slice(2)}`;
  const brief = B(`Surface root: ${bash}`, 'Surface: a.txt');
  silent(call({ brief, cwd: root, file: path.join(repo, 'a.txt') }));
  wouldDeny(call({ brief, cwd: root, file: path.join(repo, 'b.txt') }));
});

// ---- S4 matching ----

test('S4 allow an exact file, deny its sibling', () => {
  const repo = folder('repo');
  const brief = briefWith(repo, 'a.txt');
  silent(call({ brief, file: path.join(repo, 'a.txt') }));
  wouldDeny(call({ brief, file: path.join(repo, 'b.txt') }));
});

test('S4 allow a file below a folder entry', () => {
  const repo = folder('repo');
  silent(call({ brief: briefWith(repo, 'hooks/sg/'), file: path.join(repo, 'hooks', 'sg', 'a', 'b.mjs') }));
});

test('S4 allow an absolute Surface entry with no root while the cwd is elsewhere', () => {
  const repo = folder('repo');
  const brief = B(`Surface: ${fwd(path.join(repo, 'a.txt'))}`);
  silent(call({ brief, cwd: folder('other'), file: path.join(repo, 'a.txt') }));
});

test('S4 allow a relative entry under the root while the cwd is another folder', () => {
  const repo = folder('repo');
  silent(call({ brief: briefWith(repo, 'f.txt'), cwd: folder('other'), file: path.join(repo, 'f.txt') }));
});

test('S4 deny the same relative path in a second folder that is not the root', () => {
  const repo = folder('repo');
  const other = folder('other');
  wouldDeny(call({ brief: briefWith(repo, 'f.txt'), cwd: other, file: path.join(other, 'f.txt') }));
});

test('S4 allow a relative entry against the cwd when there is no root', () => {
  const repo = folder('repo');
  const brief = B('Surface: sub/x.txt');
  silent(call({ brief, cwd: repo, file: path.join(repo, 'sub', 'x.txt') }));
  wouldDeny(call({ brief, cwd: repo, file: path.join(repo, 'sub', 'y.txt') }));
});

test('S4 allow a relative file_path resolved against the cwd', () => {
  const repo = folder('repo');
  fs.mkdirSync(path.join(repo, 'sub'));
  const brief = B(`Surface: ${fwd(path.join(repo, 'sub', 'x.txt'))}`);
  silent(call({ brief, cwd: path.join(repo, 'sub'), file: 'x.txt' }));
  wouldDeny(call({ brief, cwd: path.join(repo, 'sub'), file: 'y.txt' }));
});

test('S4 allow a case difference in the edited path on Windows', { skip: process.platform !== 'win32' }, () => {
  const repo = folder('repo');
  silent(call({ brief: briefWith(repo, 'src/a.txt'), file: path.join(repo.toUpperCase(), 'SRC', 'A.TXT') }));
});

test('S4 allow a file under a declared absolute scratch folder, deny another folder under the temp folder', () => {
  const repo = folder('repo');
  const tmp = folder('tmp');
  const env = { TEMP: tmp, TMP: tmp, TMPDIR: tmp };
  const brief = B(`Surface root: ${fwd(repo)}`, 'Surface: a.txt', `Surface: ${fwd(path.join(tmp, 'mine'))}/`);
  silent(call({ brief, env, file: path.join(tmp, 'mine', 'deep', 'f.txt') }));
  wouldDeny(call({ brief, env, file: path.join(tmp, 'other', 'f.txt') }));
});

test('S4 deny a .. escape out of a folder entry', () => {
  const repo = folder('repo');
  const brief = briefWith(repo, 'a/');
  silent(call({ brief, file: path.join(repo, 'a', 'x.txt') }));
  wouldDeny(call({ brief, file: `${repo}/a/../../x.txt` }));
});

test('S4 deny a prefix look-alike of a folder entry', () => {
  const repo = folder('repo');
  const brief = briefWith(repo, 'hooks/sg/');
  silent(call({ brief, file: path.join(repo, 'hooks', 'sg', 'a.mjs') }));
  wouldDeny(call({ brief, file: path.join(repo, 'hooks', 'sg-x', 'a.mjs') }));
});

test('S4 deny an edit that goes through a junction leading outside the allowed folder', () => {
  const allowed = folder('allowed');
  const outside = folder('outside');
  const brief = B(`Surface: ${fwd(allowed)}/`);
  silent(call({ brief, file: path.join(allowed, 'ok', 'f.txt') }));
  const link = path.join(allowed, 'link');
  fs.symlinkSync(outside, link, 'junction');
  wouldDeny(call({ brief, file: path.join(link, 'f.txt') }));
});

// A link whose target is gone: realpath fails with ENOENT, so the link itself must be read.
function dangling(parent, name, targetParent) {
  const target = path.join(targetParent, `gone-${++n}`);
  fs.mkdirSync(target);
  fs.symlinkSync(target, path.join(parent, name), 'junction');
  fs.rmdirSync(target);
  return path.join(parent, name);
}

test('S4 deny an edit through a dangling junction that pointed outside the allowed folder', () => {
  const allowed = folder('allowed');
  const link = dangling(allowed, 'dang', folder('outside'));
  wouldDeny(call({ brief: B(`Surface: ${fwd(allowed)}/`), file: path.join(link, 'f.txt') }));
});

test('S4 allow an edit through a dangling junction that pointed into another allowed folder', () => {
  const allowed = folder('allowed');
  const other = folder('other');
  const link = dangling(allowed, 'dang', other);
  const brief = B(`Surface: ${fwd(allowed)}/`, `Surface: ${fwd(other)}/`);
  silent(call({ brief, file: path.join(link, 'f.txt') }));
});

test('S4 deny an edit through a chain of links that never ends', () => {
  const allowed = folder('allowed');
  const a = path.join(allowed, 'ja');
  const b = path.join(allowed, 'jb');
  fs.symlinkSync(b, a, 'junction');
  fs.symlinkSync(a, b, 'junction');
  wouldDeny(call({ brief: B(`Surface: ${fwd(allowed)}/`), file: path.join(a, 'f.txt') }));
});

test('S4 deny an edit of a file symlink that leads outside the allowed folder', (t) => {
  const allowed = folder('allowed');
  const outside = folder('outside');
  const brief = B(`Surface: ${fwd(allowed)}/`);
  // the guard must run before the skip decision, so a missing guard fails this test on any machine
  silent(call({ brief, file: path.join(allowed, 'ok.txt') }));
  put(path.join(outside, 'target.txt'), 'x');
  try {
    fs.symlinkSync(path.join(outside, 'target.txt'), path.join(allowed, 'l.txt'), 'file');
  } catch (e) {
    if (e.code === 'EPERM') return t.skip('this account cannot create file symlinks');
    throw e;
  }
  wouldDeny(call({ brief, file: path.join(allowed, 'l.txt') }));
});

test('S4 a Surface entry on a drive that does not exist matches nothing and the others still count', { skip: process.platform !== 'win32' }, () => {
  const repo = folder('repo');
  const missing = [...'ZYXWVUTSRQPONMLKJIHGFEDCBA'].find((c) => !fs.existsSync(`${c}:\\`));
  const brief = B(`Surface root: ${fwd(repo)}`, `Surface: ${missing}:/x/`, 'Surface: allowed/');
  silent(call({ brief, file: path.join(repo, 'allowed', 'f.txt') }));
  wouldDeny(call({ brief, file: path.join(repo, 'elsewhere', 'f.txt') }));
});

for (const tool of ['Write', 'Edit', 'MultiEdit']) {
  test(`S4 a ${tool} call is judged by file_path`, () => {
    const repo = folder('repo');
    const brief = briefWith(repo, 'in.txt');
    silent(call({ tool, brief, file: path.join(repo, 'in.txt') }));
    wouldDeny(call({ tool, brief, file: path.join(repo, 'out.txt') }));
  });
}

test('S4 a NotebookEdit call is judged by notebook_path', () => {
  const repo = folder('repo');
  const brief = briefWith(repo, 'in.ipynb');
  silent(call({ tool: 'NotebookEdit', brief, file: path.join(repo, 'in.ipynb') }));
  wouldDeny(call({ tool: 'NotebookEdit', brief, file: path.join(repo, 'out.ipynb') }));
});

// ---- S5 verdicts and modes ----

const ENFORCE = { guards: { 'surface-guard': { mode: 'enforce' } } };
const SECRET = 'secret-name-xyz.txt';

test('S5 log mode: an outside edit is one would-deny line whose reason holds no path', () => {
  const repo = folder('repo');
  const r = call({ brief: briefWith(repo, 'in.txt'), file: path.join(repo, 'sub', SECRET) });
  const line = wouldDeny(r);
  assert.ok(!line.reason.includes('secret-name'), line.reason);
  assert.ok(!line.reason.includes(path.basename(repo)), line.reason);
});

test('S5 enforce mode: an outside edit is denied with the Surface reason and a Recover line', () => {
  const repo = folder('repo');
  const r = call({ guards: ENFORCE, brief: briefWith(repo, 'in.txt'), file: path.join(repo, 'out.txt') });
  ok(r);
  assert.equal(r.decision?.permissionDecision, 'deny');
  assert.match(r.decision.permissionDecisionReason, /Surface/);
  assert.match(r.decision.permissionDecisionReason, /Recover: \S/);
  assert.deepEqual(r.log.map((l) => [l.guard, l.rule, l.verdict]), [['surface-guard', 'outside-surface', 'deny']]);
});

test('S5 a per-rule enforce entry denies in a log-mode guard', () => {
  const repo = folder('repo');
  const guards = { guards: { 'surface-guard': { mode: 'log', rules: { 'outside-surface': 'enforce' } } } };
  const r = call({ guards, brief: briefWith(repo, 'in.txt'), file: path.join(repo, 'out.txt') });
  ok(r);
  assert.equal(r.decision?.permissionDecision, 'deny');
});

test('S5 an allowlist entry on the file name allows an outside edit and is logged as allow', () => {
  const repo = folder('repo');
  const guards = { ...ENFORCE, allow: [{ guard: 'surface-guard', rule: 'outside-surface', match: 'secret-name-xyz', reason: 'test' }] };
  const r = call({ guards, brief: briefWith(repo, 'in.txt'), file: path.join(repo, SECRET) });
  const line = oneLine(r, 'outside-surface', 'allow');
  assert.equal(line.allowlist, 'test');
});

test('S5 enforce mode: an inside edit leaves no output and no line', () => {
  const repo = folder('repo');
  silent(call({ guards: ENFORCE, brief: briefWith(repo, 'in.txt'), file: path.join(repo, 'in.txt') }));
});

test('S5 enforce mode: a brief with no Surface line is one info line and no output', () => {
  const repo = folder('repo');
  info(call({ guards: ENFORCE, brief: B('## Allowed edit surfaces', '- in.txt'), cwd: repo, file: path.join(repo, 'in.txt') }), /no Surface line in the brief/);
});

// ---- S6 failures and the policies every guard shares ----

test('S6 an unreadable transcript (a folder) is info and never a deny', () => {
  const repo = folder('repo');
  info(call({ asDir: true, file: path.join(repo, 'out.txt') }), /brief not found|could not check/);
});

test('S6 a missing tool_input.file_path: could not check', () => {
  const repo = folder('repo');
  info(call({ toolInput: {}, brief: briefWith(repo, 'in.txt') }), /could not check/);
});

test('S6 a non-string cwd with a relative file_path: could not check', () => {
  const repo = folder('repo');
  const brief = B(`Surface: ${fwd(path.join(repo, 'in.txt'))}`);
  info(call({ cwd: 42, brief, file: 'rel/out.txt' }), /could not check/);
});

test('S6 an internal error inside the rule is info could not check, never a deny', () => {
  const repo = folder('repo');
  const env = { KAIZEN_GUARD_TEST: '1', KAIZEN_SURFACE_GUARD_FAIL: '1' };
  info(call({ env, guards: ENFORCE, brief: briefWith(repo, 'in.txt'), file: path.join(repo, 'out.txt') }), /could not check/);
});

test('S6 a forced failure of the guard exits 1 with a reason and no output', () => {
  const repo = folder('repo');
  const r = call({ env: { KAIZEN_GUARD_FORCE_FAIL: 'surface-guard' }, brief: briefWith(repo, 'in.txt'), file: path.join(repo, 'in.txt') });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.stdout, '');
  assert.ok(/^surface-guard: /.test(r.stderr), r.stderr);
});

test('S6 an invalid guards.json exits 1 with a reason and no output', () => {
  const repo = folder('repo');
  const r = call({ guardsRaw: '{', brief: briefWith(repo, 'in.txt'), file: path.join(repo, 'in.txt') });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.stdout, '');
  assert.ok(/^surface-guard: /.test(r.stderr), r.stderr);
});

const held = (session) => (home) => put(path.join(home, 'state', `guards-${session}.json.lock`), 'held by another hook');

test('S6 a held state lock: an inside edit never waits for it', () => {
  const repo = folder('repo');
  const session = 'lock-inside';
  const r = call({ session, setup: held(session), brief: briefWith(repo, 'in.txt'), file: path.join(repo, 'in.txt') });
  silent(r);
  assert.ok(r.ms < 2500, `took ${r.ms} ms`);
});

test('S6 a held state lock: a no-surface edit is one info line and never waits for it', () => {
  const repo = folder('repo');
  const session = 'lock-info';
  const r = call({ session, setup: held(session), brief: B('## Allowed edit surfaces', '- in.txt'), cwd: repo, file: path.join(repo, 'in.txt') });
  info(r, /no Surface line in the brief/);
  assert.ok(r.ms < 2500, `took ${r.ms} ms`);
});

test('S6 a held state lock: an outside edit is a guard-budget deny before the hook timeout', () => {
  const repo = folder('repo');
  const session = 'lock-outside';
  const r = call({ session, setup: held(session), brief: briefWith(repo, 'in.txt'), file: path.join(repo, 'out.txt') });
  ok(r);
  assert.equal(r.decision?.permissionDecision, 'deny');
  assert.ok(r.log.some((l) => l.guard === 'surface-guard' && l.rule === 'guard-budget'), JSON.stringify(r.log));
  assert.ok(r.ms < 4500, `took ${r.ms} ms`);
});

test('S6 the shared session ceiling: 20 outside edits by 20 workers leave denies 20 and the 21st is would-ask', () => {
  const repo = folder('repo');
  const home = fs.mkdtempSync(path.join(root, 'home-'));
  const proj = fs.mkdtempSync(path.join(root, 'proj-'));
  const session = 'ceiling';
  const brief = briefWith(repo, 'in.txt');
  for (let i = 1; i <= 20; i++) {
    const r = call({ home, proj, session, agent: `w${i}`, brief, file: path.join(repo, `out-${i}.txt`) });
    ok(r);
    assert.equal(r.stdout, '', `call ${i}`);
  }
  const state = JSON.parse(fs.readFileSync(path.join(home, 'state', `guards-${session}.json`), 'utf8'));
  assert.equal(state.denies, 20);
  const r = call({ home, proj, session, agent: 'w21', brief, file: path.join(repo, 'out-21.txt') });
  ok(r);
  assert.equal(r.stdout, '');
  assert.equal(r.log.filter((l) => l.verdict === 'would-deny').length, 20);
  assert.equal(r.log.at(-1).rule, 'outside-surface');
  assert.equal(r.log.at(-1).verdict, 'would-ask');
});

// ---- S7 a test file outside the Surface gets the test-specific reason ----

const GENERIC = 'This edit is outside the Surface lines of your brief.';
const GENERIC_RECOVER = 'stop and report the candidate path to the orchestrator (agents/worker.md, Before writing).';
const TEST_REASON = 'This edit changes a test file outside the Surface lines of your brief; never edit, skip or loosen a test to make it pass.';
const TEST_RECOVER = 'stop and send the exact question to the orchestrator (agents/worker.md, While working).';

test('S7 a *.test.mjs file outside the surface is a would-deny line with the test reason', () => {
  const repo = folder('repo');
  const line = wouldDeny(call({ brief: briefWith(repo, 'in.txt'), file: path.join(repo, 'x.test.mjs') }));
  assert.equal(line.reason, TEST_REASON);
});

for (const name of ['x.spec.ts', 'x_test.go', 'test_x.py', 'x.judge.test.mjs']) {
  test(`S7 ${name} outside the surface gets the test reason`, () => {
    const repo = folder('repo');
    assert.equal(wouldDeny(call({ brief: briefWith(repo, 'in.txt'), file: path.join(repo, name) })).reason, TEST_REASON);
  });
}

for (const dir of ['tests', 'test', '__tests__']) {
  test(`S7 a file under a ${dir} folder outside the surface gets the test reason`, () => {
    const repo = folder('repo');
    assert.equal(wouldDeny(call({ brief: briefWith(repo, 'in.txt'), file: path.join(repo, dir, 'helper.js') })).reason, TEST_REASON);
  });
}

test('S7 enforce mode: a test file outside the surface is denied with the test reason and recover', () => {
  const repo = folder('repo');
  const r = call({ guards: ENFORCE, brief: briefWith(repo, 'in.txt'), file: path.join(repo, 'x.test.mjs') });
  ok(r);
  assert.equal(r.decision?.permissionDecision, 'deny');
  assert.ok(r.decision.permissionDecisionReason.includes(TEST_REASON), r.decision.permissionDecisionReason);
  assert.ok(r.decision.permissionDecisionReason.includes(`Recover: ${TEST_RECOVER}`), r.decision.permissionDecisionReason);
  assert.deepEqual(r.log.map((l) => [l.guard, l.rule, l.verdict]), [['surface-guard', 'outside-surface', 'deny']]);
});

test('S7 an outside non-test file keeps the generic reason and recover', () => {
  const repo = folder('repo');
  assert.equal(wouldDeny(call({ brief: briefWith(repo, 'in.txt'), file: path.join(repo, 'out.mjs') })).reason, GENERIC);
  const r = call({ guards: ENFORCE, brief: briefWith(repo, 'in.txt'), file: path.join(repo, 'out.mjs') });
  assert.ok(r.decision.permissionDecisionReason.includes(GENERIC), r.decision.permissionDecisionReason);
  assert.ok(r.decision.permissionDecisionReason.includes(`Recover: ${GENERIC_RECOVER}`), r.decision.permissionDecisionReason);
});

test('S7 a test file inside the surface gets no finding', () => {
  const repo = folder('repo');
  silent(call({ brief: briefWith(repo, 'x.test.mjs', 'tests/'), file: path.join(repo, 'x.test.mjs') }));
  silent(call({ brief: briefWith(repo, 'x.test.mjs', 'tests/'), file: path.join(repo, 'tests', 'helper.js') }));
});

for (const rel of ['contest.mjs', 'latest/x.mjs', 'attest.test.mjs.bak', 'test.mjs', 'testing/x.mjs']) {
  test(`S7 ${rel} is not a test file: generic reason`, () => {
    const repo = folder('repo');
    assert.equal(wouldDeny(call({ brief: briefWith(repo, 'in.txt'), file: path.join(repo, ...rel.split('/')) })).reason, GENERIC);
  });
}

test('S7 the test reason is fixed text: no path or file name', () => {
  const repo = folder('repo');
  const line = wouldDeny(call({ brief: briefWith(repo, 'in.txt'), file: path.join(repo, 'sub', 'secret-name-xyz.test.mjs') }));
  assert.equal(line.reason, TEST_REASON);
});

test('S7 an allowlist entry on outside-surface still covers a test file', () => {
  const repo = folder('repo');
  const guards = { ...ENFORCE, allow: [{ guard: 'surface-guard', rule: 'outside-surface', match: 'x\\.test\\.mjs', reason: 'test' }] };
  oneLine(call({ guards, brief: briefWith(repo, 'in.txt'), file: path.join(repo, 'x.test.mjs') }), 'outside-surface', 'allow');
});

// The folder rule counts only the folders below the base (the Surface root, else the cwd): an ancestor above it never matters.
const underTests = () => { const repo = path.join(folder('anc'), 'tests', 'repo'); fs.mkdirSync(repo, { recursive: true }); return repo; };

test('S7 a repo under an ancestor folder named tests: an outside non-test edit keeps the generic reason', () => {
  const repo = underTests();
  assert.equal(wouldDeny(call({ brief: briefWith(repo, 'in.txt'), file: path.join(repo, 'out.mjs') })).reason, GENERIC);
});

test('S7 a repo under an ancestor folder named tests: a tests folder below the root still gets the test reason', () => {
  const repo = underTests();
  assert.equal(wouldDeny(call({ brief: briefWith(repo, 'in.txt'), file: path.join(repo, 'tests', 'helper.js') })).reason, TEST_REASON);
});

test('S7 a test file by name outside the base entirely still gets the test reason', () => {
  const repo = folder('repo');
  assert.equal(wouldDeny(call({ brief: briefWith(repo, 'in.txt'), file: path.join(folder('elsewhere'), 'x.test.mjs') })).reason, TEST_REASON);
});

test('S7 a file in a tests folder outside the base gets the generic reason', () => {
  const repo = folder('repo');
  assert.equal(wouldDeny(call({ brief: briefWith(repo, 'in.txt'), file: path.join(folder('elsewhere'), 'tests', 'helper.js') })).reason, GENERIC);
});

test('S7 with no Surface root the cwd is the base for the folder rule', () => {
  const repo = underTests();
  const brief = B('Surface: in.txt');
  assert.equal(wouldDeny(call({ brief, cwd: repo, file: path.join(repo, 'tests', 'helper.js') })).reason, TEST_REASON);
  assert.equal(wouldDeny(call({ brief, cwd: repo, file: path.join(repo, 'out.mjs') })).reason, GENERIC);
});

// ---- S8 the session scratch folder (the hook input's scratchpad_dir) is inside ----

// A repo with one allowed file, and a scratch folder beside it, outside every Surface line.
const session = () => { const repo = folder('repo'); return { repo, scratch: folder('scratch'), brief: briefWith(repo, 'in.txt') }; };
// Two junctions that point at each other: nothing behind them can be resolved.
const loop = () => {
  const dir = folder('loop');
  const a = path.join(dir, 'ja');
  const b = path.join(dir, 'jb');
  fs.symlinkSync(b, a, 'junction');
  fs.symlinkSync(a, b, 'junction');
  return a;
};

test('S8 an existing file and a new file inside the scratch folder get no finding', () => {
  const { scratch, brief } = session();
  put(path.join(scratch, 'old.txt'), 'x');
  silent(call({ brief, scratch, file: path.join(scratch, 'old.txt') }));
  silent(call({ brief, scratch, file: path.join(scratch, 'new.txt') }));
});

test('S8 a new file in new subfolders of the scratch folder gets no finding', () => {
  const { scratch, brief } = session();
  silent(call({ brief, scratch, file: path.join(scratch, 'a', 'b', 'c.txt') }));
});

test('S8 a test file inside the scratch folder gets no finding', () => {
  const { scratch, brief } = session();
  silent(call({ brief, scratch, file: path.join(scratch, 'x.test.mjs') }));
  silent(call({ brief, scratch, file: path.join(scratch, 'tests', 'helper.js') }));
});

test('S8 enforce mode: a file inside the scratch folder leaves no output and no line', () => {
  const { scratch, brief } = session();
  silent(call({ guards: ENFORCE, brief, scratch, file: path.join(scratch, 'f.txt') }));
});

test('S8 a scratch folder given through a junction is judged by its real path', () => {
  const { scratch, brief } = session();
  const link = path.join(folder('alias'), 'scratch');
  fs.symlinkSync(scratch, link, 'junction');
  silent(call({ brief, scratch: link, file: path.join(scratch, 'f.txt') }));
  silent(call({ brief, scratch, file: path.join(link, 'f.txt') }));
});

test('S8 allow a case difference in the scratch folder on Windows', { skip: process.platform !== 'win32' }, () => {
  const { scratch, brief } = session();
  silent(call({ brief, scratch: scratch.toUpperCase(), file: path.join(scratch, 'f.txt') }));
});

test('S8 deny a look-alike sibling of the scratch folder and any other temp folder', () => {
  const { scratch, brief } = session();
  wouldDeny(call({ brief, scratch, file: path.join(`${scratch}-x`, 'f.txt') }));
  wouldDeny(call({ brief, scratch, file: path.join(folder('other'), 'f.txt') }));
});

test('S8 a test file outside the scratch folder keeps the test reason', () => {
  const { repo, scratch, brief } = session();
  assert.equal(wouldDeny(call({ brief, scratch, file: path.join(repo, 'x.test.mjs') })).reason, TEST_REASON);
});

test('S8 deny an edit through a junction that leads out of the scratch folder', () => {
  const { repo, scratch, brief } = session();
  const link = path.join(scratch, 'link');
  fs.symlinkSync(repo, link, 'junction');
  wouldDeny(call({ brief, scratch, file: path.join(link, 'out.txt') }));
});

test('S8 deny an edit through a dangling junction that leads out of the scratch folder', () => {
  const { scratch, brief } = session();
  const link = dangling(scratch, 'dang', folder('outside'));
  wouldDeny(call({ brief, scratch, file: path.join(link, 'f.txt') }));
});

test('S8 deny an edit through a chain of links that never ends inside the scratch folder', () => {
  const { scratch, brief } = session();
  const a = path.join(scratch, 'ja');
  const b = path.join(scratch, 'jb');
  fs.symlinkSync(b, a, 'junction');
  fs.symlinkSync(a, b, 'junction');
  wouldDeny(call({ brief, scratch, file: path.join(a, 'f.txt') }));
});

// Each value below would cover the edited file if it were trusted; the finding stays.
for (const [label, value] of [['missing', undefined], ['empty', ''], ['a number', 42], ['null', null], ['a list', (s) => [s]]]) {
  test(`S8 a scratchpad_dir that is ${label} exempts nothing`, () => {
    const { scratch, brief } = session();
    const given = typeof value === 'function' ? value(scratch) : value;
    wouldDeny(call({ brief, ...(label === 'missing' ? {} : { scratch: given }), file: path.join(scratch, 'f.txt') }));
  });
}

test('S8 a relative scratchpad_dir exempts nothing', () => {
  const { brief } = session();
  const cwd = folder('cwd');
  fs.mkdirSync(path.join(cwd, 'rel'));
  wouldDeny(call({ brief, cwd, scratch: 'rel', file: path.join(cwd, 'rel', 'f.txt') }));
});

test('S8 a scratchpad_dir that does not exist exempts nothing', () => {
  const { brief } = session();
  const gone = path.join(folder('parent'), 'gone');
  wouldDeny(call({ brief, scratch: gone, file: path.join(gone, 'f.txt') }));
});

test('S8 a scratchpad_dir that is a file exempts nothing', () => {
  const { brief } = session();
  const file = path.join(folder('parent'), 'plain.txt');
  put(file, 'x');
  wouldDeny(call({ brief, scratch: file, file: path.join(file, 'f.txt') }));
});

test('S8 a scratchpad_dir that cannot be resolved exempts nothing and changes no other verdict', () => {
  const { repo, brief } = session();
  const scratch = loop();
  wouldDeny(call({ brief, scratch, file: path.join(repo, 'out.txt') }));
  assert.equal(wouldDeny(call({ brief, scratch, file: path.join(repo, 'tests', 'helper.js') })).reason, TEST_REASON);
  silent(call({ brief, scratch, file: path.join(repo, 'in.txt') }));
});

test('S8 a filesystem root as scratchpad_dir exempts nothing', () => {
  const { repo, brief } = session();
  wouldDeny(call({ brief, scratch: path.parse(repo).root, file: path.join(repo, 'out.txt') }));
});

test('S8 a scratch folder that is the cwd or holds it exempts nothing', () => {
  const { scratch, brief } = session();
  const below = path.join(scratch, 'work');
  fs.mkdirSync(below);
  wouldDeny(call({ brief, scratch, cwd: scratch, file: path.join(scratch, 'f.txt') }));
  wouldDeny(call({ brief, scratch, cwd: below, file: path.join(scratch, 'f.txt') }));
});

test('S8 a cwd that reaches into the scratch folder through a junction counts as held', () => {
  const { scratch, brief } = session();
  fs.mkdirSync(path.join(scratch, 'work'));
  const link = path.join(folder('alias'), 'work');
  fs.symlinkSync(path.join(scratch, 'work'), link, 'junction');
  wouldDeny(call({ brief, scratch, cwd: link, file: path.join(scratch, 'f.txt') }));
});

test('S8 a scratch folder that is the Surface root or holds it exempts nothing', () => {
  const scratch = folder('scratch');
  const repo = path.join(scratch, 'repo');
  fs.mkdirSync(repo);
  wouldDeny(call({ brief: briefWith(repo, 'in.txt'), scratch, file: path.join(scratch, 'f.txt') }));
  wouldDeny(call({ brief: briefWith(scratch, 'in.txt'), scratch, file: path.join(scratch, 'f.txt') }));
});

test('S8 a cwd that is not a string leaves the folder unjudged: no exemption', () => {
  const { scratch, brief } = session();
  wouldDeny(call({ brief, scratch, cwd: 42, file: path.join(scratch, 'f.txt') }));
});

test('S8 the info verdicts stay as they are for a file inside the scratch folder', () => {
  const { repo, scratch } = session();
  const file = path.join(scratch, 'f.txt');
  info(call({ scratch, file }), /brief not found/);
  info(call({ scratch, file, brief: B('## Allowed edit surfaces', '- in.txt') }), /no Surface line in the brief/);
  info(call({ scratch, file, brief: B('Surface root: some/relative', 'Surface: f.txt') }), /ambiguous Surface root/);
  info(call({ scratch, toolInput: {}, brief: briefWith(repo, 'in.txt') }), /could not check/);
});

// ---- rules of an edit of the main thread ----

for (const k of ['KAIZEN_ROLE', 'KAIZEN_PANE', 'CLAUDE_CONFIG_DIR']) delete process.env[k]; // a test run inside a worker pane must not turn these rules off

const row = (type, content) => JSON.stringify({ type, message: { role: type, content } });
const typed = (text) => row('user', text);
const say = (text) => row('assistant', [{ type: 'text', text }]);
const called = (file, name = 'Edit') => row('assistant', [{ type: 'tool_use', id: `t${++n}`, name, input: { file_path: file } }]);
const edited = (file, name) => { const use = called(file, name); return [use, row('user', [{ type: 'tool_result', tool_use_id: JSON.parse(use).message.content[0].id, content: 'ok' }])]; };
const repository = () => { const d = folder('git'); fs.mkdirSync(path.join(d, '.git')); return d; };
// Whether a folder above the temp folder holds .git: then no fixture folder of this file is outside a repository.
const tempInRepo = (() => {
  for (let dir = root; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) return true;
    if (path.dirname(dir) === dir) return false;
  }
})();

// Preloaded in a guard process: the clock stands still and jumps CLOCK_JUMP ms once session.held.jsonl has been read.
const clock = path.join(root, 'clock.cjs');
put(clock, `const fs = require('node:fs');
const base = Date.now();
let jump = 0;
Date.now = () => base + jump;
performance.now = () => 0;
const read = fs.readFileSync;
fs.readFileSync = function (file, ...rest) {
  const out = read.call(this, file, ...rest);
  if (typeof file === 'string' && file.endsWith('session.held.jsonl')) jump = Number(process.env.CLOCK_JUMP);
  return out;
};
`);

// Preloaded in a guard process: a file-system call on a path of another host, a pipe or a device, or on a path named
// never-opened, is written to STUB_LOG and answered ENOENT without being made.
const stub = path.join(root, 'stub.cjs');
put(stub, String.raw`const fs = require('node:fs');
const append = fs.appendFileSync;
const held = (p) => typeof p === 'string' && (p.includes('never-opened') || (/^[\\/]{2}/.test(p) && !/^[\\/]{2}wsl(\.localhost|\$)[\\/](?!pipe)/i.test(p)));
const wrap = (of, name) => {
  const real = of[name];
  of[name] = Object.assign(function (p, ...rest) {
    if (!held(p)) return real.call(this, p, ...rest);
    append(process.env.STUB_LOG, name + ' ' + p + '\n');
    if (name === 'existsSync') return false;
    throw Object.assign(new Error('stub'), { code: 'ENOENT' });
  }, real);
};
wrap(fs.realpathSync, 'native');
const { native } = fs.realpathSync;
for (const name of ['realpathSync', 'statSync', 'lstatSync', 'readlinkSync', 'openSync', 'readFileSync', 'existsSync']) wrap(fs, name);
fs.realpathSync.native = native;
`);

// One edit of the main thread. `lines` is what its transcript holds so far; a fresh guard home and session unless given.
function mainEdit({ file, lines = [], session = `m${++n}`, home, transcript, items, scratch, env, extra, script = guard } = {}) {
  home ??= fs.mkdtempSync(path.join(root, 'home-'));
  const main = transcript ?? path.join(folder('proj'), `${session}.jsonl`);
  if (transcript === undefined) put(main, `${lines.flat(Infinity).join('\n')}\n`);
  const input = { hook_event_name: 'PreToolUse', session_id: session, transcript_path: main, cwd: root, tool_name: 'Edit', tool_input: { file_path: file }, ...(scratch ? { scratchpad_dir: scratch } : {}), ...extra };
  const r = spawnSync(process.execPath, [script], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, KAIZEN_ITEMS_ROOT: items ?? path.join(root, 'no-items'), KAIZEN_GUARD_HOME: home, ...env } });
  return { ...r, home, log: readLog(home), decision: r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null };
}
// The decision lines of an edit that was let go.
const lines = (r) => { ok(r); assert.equal(r.stdout, ''); return r.log.map((l) => `${l.rule} ${l.verdict}`); };

test('main thread: an edit in a repository with no lane line, or after Answer, is recorded as lane once per session', () => {
  const repo = repository();
  const file = path.join(repo, 'src', 'a.js');
  const earlier = edited(path.join(repo, 'notes.md'));
  const home = fs.mkdtempSync(path.join(root, 'home-'));
  const first = mainEdit({ home, session: 'once', file, lines: [typed('fix it'), earlier] });
  assert.deepEqual(lines(first), ['lane would-deny']);
  assert.match(first.log[0].reason, /no lane line/);
  assert.equal(first.log[0].guard, 'surface-guard');
  assert.deepEqual(lines(mainEdit({ home, session: 'once', file, lines: [typed('fix it'), earlier] })), ['lane would-deny'], 'no second line');
  const answer = mainEdit({ file, lines: [say('Kaizen: Change'), say('Kaizen: Answer'), earlier] });
  assert.deepEqual(lines(answer), ['lane would-deny']);
  assert.match(answer.log[0].reason, /says Answer/);
});

test('main thread: a Change or Item line, a first edit and an edit older than the lane line are not asked for a lane', () => {
  const repo = repository();
  const file = path.join(repo, 'notes.md');
  const earlier = edited(path.join(repo, 'other.md'));
  for (const [label, held] of [
    ['Change', [say('Kaizen: Change'), earlier]],
    ['Item', [say('Kaizen: Item'), earlier]],
    ['the first edit of the session', [typed('fix it')]],
    ['an earlier edit with no result yet', [called(path.join(repo, 'other.md'))]],
    ['only a read before it', [edited(path.join(repo, 'other.md'), 'Read')]],
    ['the only edit is older than the Answer line', [earlier, say('Kaizen: Answer')]],
  ]) assert.deepEqual(lines(mainEdit({ file, lines: held })), [], label);
});

test('main thread: lane judges a file of a repository or of an item, never another file or one of the scratch folder', () => {
  const items = folder('items');
  const item = path.join(items, '001 - Sample');
  const worktree = folder('tree');
  put(path.join(worktree, '.git'), 'gitdir: elsewhere\n');
  const held = [edited(path.join(item, 'TODO.md'))];
  assert.deepEqual(lines(mainEdit({ items, file: path.join(item, 'notes.md'), lines: held })), ['lane would-deny'], 'an item');
  assert.deepEqual(lines(mainEdit({ file: path.join(worktree, 'deep', 'a.md'), lines: held })), ['lane would-deny'], 'a .git file');
  if (!tempInRepo) assert.deepEqual(lines(mainEdit({ items, file: path.join(folder('plain'), 'notes.md'), lines: held })), [], 'neither');
  const scratch = repository();
  assert.deepEqual(lines(mainEdit({ scratch, file: path.join(scratch, 'x.js'), lines: held })), [], 'scratch');
});

test('main thread: in the Item lane a code edit after an earlier code edit is recorded as main-code once per session', () => {
  const repo = repository();
  const home = fs.mkdtempSync(path.join(root, 'home-'));
  const held = [typed('build it'), say('Kaizen: Item'), edited(path.join(repo, 'src', 'a.js'), 'Write')];
  const file = path.join(repo, 'src', 'b.js');
  const first = mainEdit({ home, session: 'item', file, lines: held });
  assert.deepEqual(lines(first), ['main-code would-deny']);
  assert.match(first.log[0].reason, /worker/);
  assert.deepEqual(lines(mainEdit({ home, session: 'item', file, lines: held })), ['main-code would-deny'], 'no second line');
  const plain = folder('plain');
  if (!tempInRepo) assert.deepEqual(lines(mainEdit({ file: path.join(plain, 'b.mjs'), lines: [say('Kaizen: Item'), edited(path.join(plain, 'a.mjs'))] })), [], 'code outside a repository');
});

test('main thread: main-code is quiet for docs, config, the scratch folder, a first code edit and another lane', () => {
  const repo = repository();
  const scratch = folder('scratch');
  const code = path.join(repo, 'a.js');
  const item = [say('Kaizen: Item'), edited(code)];
  for (const [label, file, held] of [
    ['a board', path.join(repo, 'STATUS.md'), item],
    ['a config file', path.join(repo, 'settings.json'), item],
    ['a scratch file', path.join(scratch, 'probe.js'), item],
    ['the earlier edits were docs', code, [say('Kaizen: Item'), edited(path.join(repo, 'TODO.md'))]],
    ['the earlier edit was in the scratch folder', code, [say('Kaizen: Item'), edited(path.join(scratch, 'probe.js'))]],
    ['the first edit', code, [say('Kaizen: Item')]],
    ['the Change lane', code, [say('Kaizen: Change'), edited(code)]],
  ]) assert.deepEqual(lines(mainEdit({ scratch, file, lines: held })), [], label);
});

test('main thread: a subagent and a worker pane are not judged, and a session launched as a worker is not asked main-code', () => {
  const repo = repository();
  const file = path.join(repo, 'b.js');
  const noLane = [edited(path.join(repo, 'a.js'))];
  const item = [say('Kaizen: Item'), edited(path.join(repo, 'a.js'))];
  for (const held of [noLane, item]) {
    assert.deepEqual(lines(mainEdit({ file, lines: held, extra: { agent_id: 'a1', agent_type: 'general-purpose' } })), [], 'a subagent');
    assert.deepEqual(lines(mainEdit({ file, lines: held, env: { KAIZEN_ROLE: 'worker' } })), [], 'a worker pane');
  }
  const brief = typed('<system-reminder>rules</system-reminder>\nYou are the worker; I am the hub.');
  assert.deepEqual(lines(mainEdit({ file, lines: [brief, item] })), [], 'main-code of a sub chat');
  assert.deepEqual(lines(mainEdit({ file, lines: [brief, noLane] })), [], 'lane of a sub chat');
  assert.deepEqual(lines(mainEdit({ file, lines: [typed('tell me what "You are the worker" means'), item] })), ['main-code would-deny']);
});

test('main thread: a transcript that cannot be read is one info line and the edit goes on', () => {
  const repo = repository();
  for (const transcript of [folder('not-a-file'), path.join(root, 'no-such.jsonl')]) {
    const r = mainEdit({ file: path.join(repo, 'a.js'), transcript });
    assert.deepEqual(lines(r), ['lane info']);
    assert.equal(r.log[0].reason, 'the rules of an edit of the main thread do not judge this one: transcript');
  }
});

test('main thread: an entry that sets a rule to enforce blocks the edit and says what to do', () => {
  const repo = repository();
  const file = path.join(repo, 'b.js');
  const enforced = (rule, held) => {
    const home = fs.mkdtempSync(path.join(root, 'home-'));
    put(path.join(home, 'guards.json'), JSON.stringify({ guards: { 'surface-guard': { mode: 'log', rules: { [rule]: 'enforce' } } } }));
    const r = mainEdit({ home, file, lines: held });
    ok(r);
    assert.equal(r.decision?.permissionDecision, 'deny', rule);
    return r.decision.permissionDecisionReason;
  };
  assert.match(enforced('lane', [edited(path.join(repo, 'a.js'))]), /Recover: say `Kaizen: Change` or `Kaizen: Item` before the edit\./);
  assert.match(enforced('main-code', [say('Kaizen: Item'), edited(path.join(repo, 'a.js'))]), /Recover: brief a worker/);
  assert.match(enforced('lane', [edited(path.join(repo, 'a.js'))]), /in a message before the one that edits/);
});

test('main thread: code outside a repository and an item is not asked by either rule, nor is a folder beside the items root', { skip: tempInRepo }, () => {
  const plain = folder('plain');
  const held = edited(path.join(plain, 'a.js'));
  assert.deepEqual(lines(mainEdit({ file: path.join(plain, 'b.js'), lines: [held] })), [], 'lane');
  assert.deepEqual(lines(mainEdit({ file: path.join(plain, 'b.mjs'), lines: [say('Kaizen: Item'), held] })), [], 'main-code');
  const items = folder('items');
  assert.deepEqual(lines(mainEdit({ items, file: path.join(`${items}-old`, 'b.js'), lines: [held] })), [], 'sibling');
});

test('main thread: main-code asks only in the Item lane, not with no lane or after Answer', () => {
  const repo = repository();
  const held = edited(path.join(repo, 'a.js'));
  for (const said of [[], [say('Kaizen: Answer')]]) assert.deepEqual(lines(mainEdit({ file: path.join(repo, 'b.js'), lines: [said, held] })), ['lane would-deny']);
});

test('main thread: one earlier code edit among docs edits is enough for main-code', () => {
  const repo = repository();
  const [doc, code] = [path.join(repo, 'TODO.md'), path.join(repo, 'a.js')];
  for (const order of [[doc, code], [code, doc]]) assert.deepEqual(lines(mainEdit({ file: code, lines: [say('Kaizen: Item'), order.map((f) => edited(f))] })), ['main-code would-deny']);
});

test('main thread: package.json is code', () => {
  const repo = repository();
  assert.deepEqual(lines(mainEdit({ file: path.join(repo, 'package.json'), lines: [say('Kaizen: Item'), edited(path.join(repo, 'a.js'))] })), ['main-code would-deny']);
});

test('main thread: a notebook is judged by its notebook_path', () => {
  const repo = repository();
  const use = row('assistant', [{ type: 'tool_use', id: 'nb', name: 'NotebookEdit', input: { notebook_path: path.join(repo, 'a.ipynb') } }]);
  const held = [use, row('user', [{ type: 'tool_result', tool_use_id: 'nb', content: 'ok' }])];
  const extra = { tool_name: 'NotebookEdit', tool_input: { notebook_path: path.join(repo, 'b.ipynb') } };
  assert.deepEqual(lines(mainEdit({ lines: held, extra })), ['lane would-deny']);
  assert.deepEqual(lines(mainEdit({ lines: [say('Kaizen: Item'), held], extra })), ['main-code would-deny']);
});

test('main thread: a relative path and a linked folder lead to the repository they are in', () => {
  const repo = repository();
  assert.deepEqual(lines(mainEdit({ lines: [edited('a.js')], extra: { cwd: repo, tool_input: { file_path: 'b.js' } } })), ['lane would-deny'], 'relative');
  const link = path.join(folder('links'), 'l');
  put(path.join(repo, 'src', 'a.js'), '');
  fs.symlinkSync(path.join(repo, 'src'), link, 'junction'); // the folders above the link hold no .git
  assert.deepEqual(lines(mainEdit({ file: path.join(link, 'b.js'), lines: [edited(path.join(repo, 'a.js'))] })), ['lane would-deny'], 'link');
});

test('main thread: another tool, a call with no path and one with no transcript are not judged', () => {
  const repo = repository();
  const file = path.join(repo, 'b.js');
  const held = [edited(path.join(repo, 'a.js'))];
  for (const [label, extra] of [['Read', { tool_name: 'Read' }], ['no path', { tool_input: {} }], ['no transcript', { transcript_path: undefined }]]) {
    assert.deepEqual(lines(mainEdit({ file, lines: held, extra })), [], label);
  }
});

test('main thread: entries copied from another session are not read', () => {
  const repo = repository();
  const file = path.join(repo, 'b.js');
  const alien = (rows) => rows.flat(Infinity).map((l) => JSON.stringify({ ...JSON.parse(l), sessionId: 'another' }));
  assert.deepEqual(lines(mainEdit({ file, lines: alien([edited(path.join(repo, 'a.js'))]) })), []);
  assert.deepEqual(lines(mainEdit({ file, lines: [alien([say('Kaizen: Item')]), edited(path.join(repo, 'a.js'))] })), ['lane would-deny']);
});

test('main thread: a note outside a repository needs no transcript, so an unreadable one says nothing', { skip: tempInRepo }, () => {
  assert.deepEqual(lines(mainEdit({ file: path.join(folder('plain'), 'notes.md'), transcript: root })), []);
});

test('main thread: an allowlist entry matches the real path of the edited file, for each rule', () => {
  const repo = repository();
  for (const [rule, said] of [['lane', []], ['main-code', [say('Kaizen: Item')]]]) {
    const home = fs.mkdtempSync(path.join(root, 'home-'));
    put(path.join(home, 'guards.json'), JSON.stringify({ guards: {}, allow: [{ guard: 'surface-guard', rule, match: 'generated\\.js$', reason: 'made by a tool' }] }));
    assert.deepEqual(lines(mainEdit({ home, file: path.join(repo, 'generated.js'), lines: [said, edited(path.join(repo, 'a.js'))] })), [`${rule} allow`]);
  }
});

test('main thread: a read past its 2 s, or past a second before the budget, is one info line that says time', () => {
  const repo = repository();
  const file = path.join(repo, 'b.js');
  const transcript = path.join(folder('slow'), 'session.held.jsonl');
  put(transcript, `${edited(path.join(repo, 'a.js')).join('\n')}\n`);
  const env = (jump, more = {}) => ({ NODE_OPTIONS: `--require "${fwd(clock)}"`, CLOCK_JUMP: String(jump), ...more });
  assert.deepEqual(lines(mainEdit({ file, transcript, env: env(1000) })), ['lane would-deny'], 'in time');
  for (const [label, held] of [['over 2 s', env(2500)], ['near the budget', env(1950, { KAIZEN_GUARD_TEST: '1', KAIZEN_GUARD_BUDGET_MS: '2900' })]]) {
    const r = mainEdit({ file, transcript, env: held });
    assert.deepEqual(lines(r), ['lane info'], label);
    assert.match(r.log[0].reason, /: time$/, label);
  }
});

test('main thread: an enforce mode of the guard leaves both rules in log', () => {
  const repo = repository();
  for (const [rule, said] of [['lane', []], ['main-code', [say('Kaizen: Item')]]]) {
    const home = fs.mkdtempSync(path.join(root, 'home-'));
    put(path.join(home, 'guards.json'), JSON.stringify({ guards: { 'surface-guard': { mode: 'enforce' } } }));
    assert.deepEqual(lines(mainEdit({ home, file: path.join(repo, 'b.js'), lines: [said, edited(path.join(repo, 'a.js'))] })), [`${rule} would-deny`]);
  }
});

// One edit of the main thread under the stub: `opened` is what the guard tried to open of the paths the stub holds.
const watched = (opts) => {
  const log = path.join(folder('stub'), 'opened.txt');
  const r = mainEdit({ ...opts, env: { NODE_OPTIONS: `--require "${fwd(stub)}"`, STUB_LOG: log } });
  return { r, opened: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '' };
};
const HOST = '\\\\203.0.113.9\\share\\x.js';
const PIPE = '\\\\.\\pipe\\kz-none';

test('main thread: an earlier edit is judged by the text of its path and never opened', { skip: process.platform !== 'win32' }, () => {
  const repo = repository();
  const held = [say('Kaizen: Item'), edited(path.join(repo, 'never-opened.md')), edited(PIPE), edited(HOST)];
  const { r, opened } = watched({ file: path.join(repo, 'b.js'), lines: held });
  assert.equal(opened, '');
  assert.deepEqual(lines(r), ['main-code would-deny']);
});

test('main thread: an edit on another host, a pipe or a device opens nothing and is one info line', { skip: process.platform !== 'win32' }, () => {
  for (const file of [HOST, fwd(HOST), PIPE, '\\\\?\\C:\\x.js']) {
    const { r, opened } = watched({ file, lines: [edited('C:\\a.js')] });
    assert.equal(opened, '', file);
    assert.deepEqual(lines(r), ['lane info'], file);
    assert.match(r.log[0].reason, /: path$/, file);
  }
  const repo = repository();
  const scratch = folder('scratch');
  const away = '\\\\203.0.113.9\\share\\work';
  for (const [label, extra] of [['cwd', { cwd: away, scratchpad_dir: scratch }], ['cwd that is a pipe', { cwd: PIPE, scratchpad_dir: scratch }], ['scratch folder', { scratchpad_dir: away }]]) {
    const { r, opened } = watched({ file: path.join(repo, 'b.js'), lines: [edited(path.join(repo, 'a.js'))], extra });
    assert.equal(opened, '', label);
    assert.deepEqual(lines(r), ['lane info'], label);
    assert.match(r.log[0].reason, /: path$/, label);
  }
});

test('main thread: a transcript on another host or a pipe is not opened', { skip: process.platform !== 'win32' }, () => {
  const file = path.join(repository(), 'a.js');
  for (const transcript of ['\\\\203.0.113.9\\share\\t.jsonl', PIPE]) {
    const { r, opened } = watched({ file, transcript });
    assert.equal(opened, '', transcript);
    assert.deepEqual(lines(r), ['lane info'], transcript);
    assert.match(r.log[0].reason, /: transcript$/, transcript);
  }
});

test('main thread: the items root is not opened for a file of another place', { skip: process.platform !== 'win32' }, () => {
  const { r, opened } = watched({ file: path.join(folder('plain'), 'a.js'), items: '\\\\203.0.113.9\\items' });
  assert.equal(opened, '');
  assert.deepEqual(lines(r), []);
});

test('main thread: when the risk tier cannot be loaded the info line says so', () => {
  const hooks = path.join(folder('no-tools'), 'hooks');
  for (const name of ['lib', 'surface-guard']) fs.cpSync(path.join(path.dirname(guard), '..', name), path.join(hooks, name), { recursive: true });
  const repo = repository();
  const script = path.join(hooks, 'surface-guard', 'surface-guard.mjs');
  const r = mainEdit({ script, file: path.join(repo, 'b.js'), lines: [say('Kaizen: Item'), edited(path.join(repo, 'a.js'))] });
  assert.deepEqual(lines(r), ['lane info']);
  assert.match(r.log[0].reason, /: risk tier$/);
});

test('main thread: an edit of the scratch folder, or one that failed, is no earlier edit', () => {
  const repo = repository();
  const scratch = folder('scratch');
  const file = path.join(repo, 'b.js');
  const use = called(path.join(repo, 'a.js'));
  const failed = [use, row('user', [{ type: 'tool_result', tool_use_id: JSON.parse(use).message.content[0].id, is_error: true, content: 'no' }])];
  for (const held of [edited(path.join(scratch, 'p.js')), failed]) {
    assert.deepEqual(lines(mainEdit({ scratch, file, lines: [held] })), []);
    assert.deepEqual(lines(mainEdit({ scratch, file, lines: [say('Kaizen: Item'), held] })), []);
  }
});

test('main thread: a session whose brief names it a worker is judged by neither rule, and a quoted phrase is no brief', () => {
  const repo = repository();
  const file = path.join(repo, 'b.js');
  const held = edited(path.join(repo, 'a.js'));
  for (const text of ['Task 7. You are the worker; report to the hub.', 'Task: you are a worker session', 'The hub orchestrates; you are a worker sub chat.']) {
    for (const said of [[], [say('Kaizen: Item')]]) assert.deepEqual(lines(mainEdit({ file, lines: [typed(text), said, held] })), [], text);
  }
  assert.deepEqual(lines(mainEdit({ file, lines: [typed('explain `You are a worker` to me'), held] })), ['lane would-deny']);
});
