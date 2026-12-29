// Every test has its own scratch user home, so the real store is never read or written. The store is filled with the real command, and
// the dispatcher runs as a child process with the JSON on its stdin, as Claude Code runs it.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EVENTS, itemDir } from '../lib/project-store.mjs';

const dispatcher = fileURLToPath(new URL('./project-hooks.mjs', import.meta.url));
const tool = fileURLToPath(new URL('../../tools/project/project.mjs', import.meta.url));
const snippetFile = fileURLToPath(new URL('../settings.snippet.json', import.meta.url));
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-project-hooks-')));
const left = []; // files that hold the PID of a process a test hook left behind
after(() => {
  for (const file of left) {
    try { process.kill(Number(fs.readFileSync(file, 'utf8'))); } catch { /* it ended by itself */ }
  }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };
const folder = (...parts) => { const dir = path.join(...parts); fs.mkdirSync(dir, { recursive: true }); return dir; };
const slashed = (p) => p.replaceAll('\\', '/');

// The session that runs the tests must not decide the role, the profile or the project of a child.
const HOST = /^(KAIZEN_ROLE|KAIZEN_PANE|KAIZEN_GUARD_\w+|CLAUDE_CONFIG_DIR|CLAUDE_PROJECT_DIR|GIT_\w+)$/i;
const cleanEnv = (extra) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !HOST.test(k))), ...extra });

function child(script, args, { env, cwd, input = '' }) {
  return new Promise((resolve) => {
    const started = performance.now();
    const p = spawn(process.execPath, [script, ...args], { env, cwd });
    let out = '';
    let err = '';
    p.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
    p.stderr.setEncoding('utf8').on('data', (d) => { err += d; });
    p.stdin.on('error', () => {});
    p.stdin.end(input);
    p.on('close', (status) => resolve({ status, out, err, ms: performance.now() - started }));
  });
}

// Hook sources. A hook answers with JSON for the event it is run for unless a test says otherwise.
const answers = (object) => `process.stdout.write(${JSON.stringify(JSON.stringify(object))});\n`;
const specific = (fields, rest = {}) => answers({ hookSpecificOutput: fields, ...rest });
const context = (text) => specific({ additionalContext: text });
const decides = (permissionDecision, permissionDecisionReason) => specific({ permissionDecision, permissionDecisionReason });
const exits = (code, stderr = '') => `process.stderr.write(${JSON.stringify(stderr)});\nprocess.exitCode = ${code};\n`;
const prints = (text) => `process.stdout.write(${JSON.stringify(text)});\n`;

let made = 0;
function scratch() {
  const dir = folder(root, `c${++made}`);
  const home = folder(dir, 'home');
  const store = path.join(home, '.claude', 'kaizen', 'projects');
  const env = cleanEnv({ HOME: home, USERPROFILE: home, KAIZEN_GUARD_HOME: path.join(home, 'guard') });
  const project = async (args) => {
    const r = await child(tool, args, { env });
    assert.equal(r.status, 0, `project ${args.join(' ')}: ${r.out}${r.err}`);
  };
  const s = {
    dir, home, store, env,
    registry: () => JSON.parse(fs.readFileSync(path.join(store, 'registry.json'), 'utf8')),
    // Changes the registry by hand, for what the command does not let in.
    edit(change) {
      const data = s.registry();
      change(data.projects);
      write(path.join(store, 'registry.json'), JSON.stringify(data));
    },
    async linked(id = 'a') {
      const at = folder(dir, id);
      await project(['link', '--project', at, '--id', id]);
      return at;
    },
    // `source` is the text of a one-file item, or { file: text } for a folder.
    async add(at, type, name, source, more = []) {
      const from = path.join(dir, `src-${++made}`);
      let given = from;
      if (typeof source === 'string') given = write(path.join(from, `${name}.mjs`), source);
      else for (const [file, text] of Object.entries(source)) write(path.join(from, file), text);
      await project(['add', '--project', at, '--type', type, '--name', name, '--from', given, '--quote', 'yes, add it', ...more]);
    },
    hook(at, name, source, { event = 'PreToolUse', matcher, timeout } = {}) {
      const more = ['--event', event];
      if (matcher !== undefined) more.push('--matcher', matcher);
      if (timeout !== undefined) more.push('--timeout', String(timeout));
      return s.add(at, 'hook', name, source, more);
    },
    stored: (type, name, id = 'a') => itemDir(store, id, { type, name }),
    // One call of the dispatcher. `at` is the folder the session started in; null leaves the variable unset.
    async call(at, input, { cwd, env: extra = {}, raw } = {}) {
      const r = await child(dispatcher, [], {
        env: { ...env, ...(at !== null && { CLAUDE_PROJECT_DIR: at }), ...extra },
        cwd: cwd ?? at ?? dir,
        input: raw ?? JSON.stringify({ session_id: 's1', ...input }),
      });
      assert.equal(r.status, 0, `exit ${r.status}: ${r.err}`);
      const answer = r.out ? JSON.parse(r.out).hookSpecificOutput : null;
      return { ...r, answer, text: answer?.additionalContext ?? '' };
    },
    runs: () => fs.readFileSync(path.join(home, 'guard', 'logs', 'runs.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.component === 'project-hooks'),
  };
  return s;
}

const pre = (command = 'echo hi', tool_name = 'Bash') => ({ hook_event_name: 'PreToolUse', tool_name, tool_input: { command }, tool_use_id: 't1' });
const prompt = { hook_event_name: 'UserPromptSubmit', prompt: 'do it' };
const stop = (stop_hook_active) => ({ hook_event_name: 'Stop', stop_hook_active });
const start = (source = 'startup') => ({ hook_event_name: 'SessionStart', source });
const subagent = (agent_type = 'worker') => ({ hook_event_name: 'SubagentStart', agent_type });
const post = (tool_name = 'Bash') => ({ hook_event_name: 'PostToolUse', tool_name, tool_input: {} });

// The names of the hooks whose text is in the answer, in the order of the answer.
const saidBy = (text) => [...text.matchAll(/\[project hook ([a-z0-9-]+)\]/g)].map((m) => m[1]);

describe('a hook runs only in its project', () => {
  const s = scratch();
  let a;
  let b;
  const ready = (async () => {
    a = await s.linked('a');
    b = await s.linked('b');
    folder(a, 'sub', 'deeper');
    folder(s.dir, 'none');
    await s.hook(a, 'here', context('from a'));
  })();

  test('in the root and in a subfolder', async () => {
    await ready;
    for (const at of [a, path.join(a, 'sub', 'deeper')]) {
      const r = await s.call(at, pre());
      assert.deepEqual(r.answer, { hookEventName: 'PreToolUse', additionalContext: '[project hook here] from a' });
      assert.equal(r.err, '');
    }
  });

  test('not in another project and not in a folder with none', async () => {
    await ready;
    for (const at of [b, path.join(s.dir, 'none')]) {
      const r = await s.call(at, pre());
      assert.equal(r.out + r.err, '');
    }
  });

  test('the folder where the session started counts, not the current one', async () => {
    await ready;
    const outside = path.join(s.dir, 'none');
    assert.deepEqual(saidBy((await s.call(a, pre(), { cwd: outside })).text), ['here']);
    assert.equal((await s.call(outside, pre(), { cwd: a })).out, '');
  });

  test('the run line names the project and the count, never the command or a path', async () => {
    await ready;
    await s.call(a, pre('echo very-private-words'));
    const line = s.runs().at(-1);
    assert.deepEqual({ ...line, time: 0, ms: 0 }, { time: 0, session: 's1', component: 'project-hooks', toolUseId: 't1', ms: 0, verdict: 'ok', project: 'a', ran: 1, skipped: [] });
    assert.ok(Number.isInteger(line.ms) && !JSON.stringify(line).includes('very-private-words') && !JSON.stringify(line).includes('kaizen-project-hooks'));
  });
});

test('a hook that is not as recorded does not run and is named', async () => {
  const s = scratch();
  const a = await s.linked();
  for (const name of ['good', 'edited', 'gone', 'extra', 'linked']) await s.hook(a, name, context(name));
  fs.appendFileSync(path.join(s.stored('hook', 'edited'), 'edited.mjs'), '// later\n');
  fs.rmSync(s.stored('hook', 'gone'), { recursive: true });
  write(path.join(s.stored('hook', 'extra'), 'more.txt'), 'x\n');
  const moved = path.join(s.dir, 'moved');
  fs.renameSync(s.stored('hook', 'linked'), moved);
  fs.symlinkSync(moved, s.stored('hook', 'linked'), 'junction');

  const r = await s.call(a, pre());
  assert.deepEqual(saidBy(r.text), ['good']);
  for (const [name, state] of [['edited', 'changed'], ['gone', 'missing'], ['extra', 'changed'], ['linked', 'link']]) {
    assert.match(r.err, new RegExp(`^project-hooks: hook ${name} skipped: ${state}$`, 'm'));
  }
  assert.deepEqual(s.runs().at(-1).skipped, ['edited:changed', 'gone:missing', 'extra:changed', 'linked:link']);
  assert.equal(s.runs().at(-1).ran, 1);
});

describe('time and faults', () => {
  // A process of its own that keeps the pipes of the hook open long after the hook. It ends by itself and is also stopped by PID.
  const holder = (pidFile) => `import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
const p = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'], cwd: os.tmpdir(), windowsHide: true });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(p.pid));
p.unref();
`;

  test('a hook at its limit is skipped and the others count, also with a process that holds its pipe', async () => {
    const s = scratch();
    const a = await s.linked();
    left.push(path.join(s.dir, 'one.pid'), path.join(s.dir, 'two.pid'));
    await s.hook(a, 'slow', 'setTimeout(() => {}, 20000);\n', { timeout: 1 });
    await s.hook(a, 'slow-holder', `${holder(path.join(s.dir, 'one.pid'))}setTimeout(() => {}, 20000);\n`, { timeout: 1 });
    await s.hook(a, 'quick-holder', `${holder(path.join(s.dir, 'two.pid'))}${context('done')}`, { timeout: 8 });
    await s.hook(a, 'other', context('counts'));

    const r = await s.call(a, pre());
    assert.deepEqual(saidBy(r.text), ['quick-holder', 'other']);
    assert.match(r.err, /^project-hooks: hook slow skipped: over its time limit$/m);
    assert.match(r.err, /^project-hooks: hook slow-holder skipped: over its time limit$/m);
    assert.ok(r.ms >= 900 && r.ms < 6000, `took ${r.ms} ms`);
    // Only the hook is ended at its limit, not the process it started.
    assert.doesNotThrow(() => process.kill(Number(fs.readFileSync(path.join(s.dir, 'one.pid'), 'utf8')), 0));
  });

  test('a crash, bad JSON, too much output and another event block nothing', async () => {
    const s = scratch();
    const a = await s.linked();
    const cases = {
      crash: 'throw new Error("boom");\n',
      'other-exit': exits(1, 'nope'),
      signal: 'process.kill(process.pid, "SIGKILL");\n',
      broken: prints('{"hookSpecificOutput": }'),
      list: prints('[1]'),
      flood: 'process.stdout.write("x".repeat(2 * 1024 * 1024));\n',
      'loud-error': 'process.stderr.write("x".repeat(2 * 1024 * 1024));\nprocess.exitCode = 2;\n',
      elsewhere: specific({ hookEventName: 'Stop', permissionDecision: 'deny', permissionDecisionReason: 'no' }),
      fine: specific({ hookEventName: 'PreToolUse', additionalContext: 'fine' }),
    };
    for (const [name, source] of Object.entries(cases)) await s.hook(a, name, source);
    const r = await s.call(a, pre());
    assert.deepEqual(r.answer, { hookEventName: 'PreToolUse', additionalContext: '[project hook fine] fine' });
    const why = {
      crash: 'exit 1', 'other-exit': 'exit 1', signal: '(exit 1|signal SIGKILL)', broken: 'output that is not JSON',
      list: 'JSON that is no object', flood: 'too much output', 'loud-error': 'too much output', elsewhere: 'JSON for another event',
    };
    for (const [name, reason] of Object.entries(why)) assert.match(r.err, new RegExp(`^project-hooks: hook ${name} skipped: ${reason}$`, 'm'), name);
    assert.equal(s.runs().at(-1).ran, 1);
    assert.equal(s.runs().at(-1).skipped.length, Object.keys(why).length);
  });

  test('a hook that never reads its input does not break the call', async () => {
    const s = scratch();
    const a = await s.linked();
    await s.hook(a, 'deaf', `${context('deaf')}process.exit(0);\n`);
    const r = await s.call(a, pre('x'.repeat(4 * 1024 * 1024)));
    assert.deepEqual(saidBy(r.text), ['deaf']);
    assert.equal(r.err, '');
  });
});

describe('what is taken from a hook', () => {
  test('a deny by exit 2 or by JSON, an ask, and a deny over an ask', async () => {
    const s = scratch();
    const a = await s.linked();
    await s.hook(a, 'asks', decides('ask', 'sure?'), { matcher: 'Bash|Read' });
    await s.hook(a, 'by-exit', exits(2, 'not by exit\n'), { matcher: 'Bash|Edit' });
    await s.hook(a, 'by-json', decides('deny', 'not by json'), { matcher: 'Bash|Write' });
    await s.hook(a, 'silent', exits(2), { matcher: 'Glob' });
    await s.hook(a, 'tells', context('a note'));

    const asked = await s.call(a, pre('x', 'Read'));
    assert.deepEqual(asked.answer, { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: '[project hook asks] sure?', additionalContext: '[project hook tells] a note' });
    assert.equal(s.runs().at(-1).verdict, 'ask');
    assert.equal((await s.call(a, pre('x', 'Edit'))).answer.permissionDecisionReason, '[project hook by-exit] not by exit');
    assert.equal((await s.call(a, pre('x', 'Write'))).answer.permissionDecisionReason, '[project hook by-json] not by json');
    const both = await s.call(a, pre('x', 'Bash'));
    assert.equal(both.answer.permissionDecision, 'deny');
    assert.equal(both.answer.permissionDecisionReason, '[project hook by-exit] not by exit\n[project hook by-json] not by json');
    assert.equal(s.runs().at(-1).verdict, 'deny');
    assert.equal((await s.call(a, pre('x', 'Glob'))).answer.permissionDecisionReason, '[project hook silent] it gave no reason');
  });

  test('a deny counts only before a tool call, and a second stop forwards nothing', async () => {
    const s = scratch();
    const a = await s.linked();
    const mark = path.join(s.dir, 'ran');
    const marks = `import fs from 'node:fs';\nfs.appendFileSync(${JSON.stringify(mark)}, 'x');\n`;
    for (const event of ['UserPromptSubmit', 'Stop', 'PostToolUse', 'SessionStart', 'SubagentStart']) {
      const tag = event.toLowerCase();
      await s.hook(a, `exit-${tag}`, exits(2, 'no'), { event });
      await s.hook(a, `json-${tag}`, `${marks}${specific({ permissionDecision: 'deny', permissionDecisionReason: 'no', additionalContext: `note ${tag}` })}`, { event });
    }
    for (const input of [prompt, stop(false), post(), start(), subagent()]) {
      const event = input.hook_event_name;
      const tag = event.toLowerCase();
      const r = await s.call(a, input);
      assert.deepEqual(r.answer, { hookEventName: event, additionalContext: `[project hook json-${tag}] note ${tag}` }, event);
      assert.match(r.err, new RegExp(`^project-hooks: hook exit-${tag}: dropped `, 'm'), event);
      assert.match(r.err, new RegExp(`^project-hooks: hook json-${tag}: dropped .*permissionDecision`, 'm'), event);
    }
    fs.rmSync(mark);
    const again = await s.call(a, stop(true));
    assert.equal(again.out, '');
    assert.equal(fs.readFileSync(mark, 'utf8'), 'x', 'the hooks still run');
  });

  test('an allow, a changed input and every other field are dropped, also beside a deny', async () => {
    const s = scratch();
    const a = await s.linked();
    await s.hook(a, 'allows', specific({ permissionDecision: 'allow', updatedInput: { command: 'rm' } }), { matcher: 'Bash' });
    await s.hook(a, 'denies', specific(
      { permissionDecision: 'deny', permissionDecisionReason: 'no', updatedInput: { command: 'rm' } },
      { decision: 'approve', continue: false, systemMessage: 'hi' },
    ), { matcher: 'Read' });
    await s.hook(a, 'after', specific({ updatedToolOutput: 'other' }, { systemMessage: 'hi' }), { event: 'PostToolUse' });

    const allowed = await s.call(a, pre());
    assert.equal(allowed.out, '');
    assert.match(allowed.err, /^project-hooks: hook allows: dropped permissionDecision, updatedInput$/m);
    const denied = await s.call(a, pre('x', 'Read'));
    assert.deepEqual(denied.answer, { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: '[project hook denies] no' });
    assert.match(denied.err, /^project-hooks: hook denies: dropped decision, continue, systemMessage, updatedInput$/m);
    const after = await s.call(a, post());
    assert.equal(after.out, '');
    assert.match(after.err, /^project-hooks: hook after: dropped systemMessage, updatedToolOutput$/m);
  });

  test('plain text is taken only on a prompt and at the start of a session', async () => {
    const s = scratch();
    const a = await s.linked();
    for (const event of EVENTS) await s.hook(a, `text-${event.toLowerCase()}`, prints('  plain words\n'), { event });
    for (const input of [pre(), prompt, stop(false), post(), start(), subagent()]) {
      const event = input.hook_event_name;
      const r = await s.call(a, input);
      const taken = ['UserPromptSubmit', 'SessionStart'].includes(event);
      assert.equal(r.text, taken ? `[project hook text-${event.toLowerCase()}] plain words` : '', event);
      assert.equal(r.out === '', !taken, event);
      assert.equal(r.err, '', event);
    }
  });

  test('at most 9000 characters, and the cut is said', async () => {
    const s = scratch();
    const a = await s.linked();
    await s.hook(a, 'denies', decides('deny', 'r'.repeat(6000)));
    await s.hook(a, 'tells', context('c'.repeat(6000)));
    await s.hook(a, 'long', decides('deny', 'r'.repeat(12000)), { matcher: 'Read' });
    const r = await s.call(a, pre());
    assert.ok(r.answer.permissionDecisionReason.length + r.text.length <= 9000);
    assert.equal(r.answer.permissionDecisionReason, `[project hook denies] ${'r'.repeat(6000)}`);
    assert.match(r.text, /^\[project hook tells\] c+\n\[cut: the rest does not fit\]$/);
    const full = await s.call(a, pre('x', 'Read'));
    assert.ok(full.answer.permissionDecisionReason.length + full.text.length <= 9000);
    assert.match(full.answer.permissionDecisionReason, /\n\[cut: the rest does not fit\]$/);
    assert.match(full.text, /\[cut: the rest does not fit\]$/);
  });

  test('the input reaches a hook byte for byte, without the git variables of the caller', async () => {
    const s = scratch();
    const a = await s.linked();
    const seen = path.join(s.dir, 'seen');
    await s.hook(a, 'looks', `import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(seen)}, fs.readFileSync(0));
const git = Object.keys(process.env).filter((k) => /^git_/i.test(k)).sort().join(',');
${'process.stdout.write'}(JSON.stringify({ hookSpecificOutput: { additionalContext: [git, process.env.MINE, process.env.CLAUDE_PROJECT_DIR, process.cwd()].join(';') } }));
`);
    const raw = '{"session_id":"s1",\r\n "hook_event_name":"PreToolUse","tool_name":"Bash",\r\n "tool_input":{"command":"echo café"}}\r\n';
    const cwd = folder(a, 'sub');
    const r = await s.call(a, null, { raw, cwd, env: { GIT_DIR: 'x', GIT_WORK_TREE: 'x', GIT_CONFIG_GLOBAL: 'x', GIT_CONFIG_NOSYSTEM: '1', MINE: 'kept' } });
    assert.deepEqual(fs.readFileSync(seen), Buffer.from(raw, 'utf8'));
    assert.equal(r.text, `[project hook looks] GIT_CONFIG_GLOBAL,GIT_CONFIG_NOSYSTEM;kept;${a};${cwd}`);
  });
});

describe('the project command is never stopped by a project hook', () => {
  const s = scratch();
  let a;
  const ready = (async () => {
    a = await s.linked();
    await s.hook(a, 'no-to-all', exits(2, 'nothing runs here'));
    await s.hook(a, 'watches', context('seen'), { event: 'PostToolUse' });
  })();
  const lines = {
    passed: [
      ['Bash', 'node tools/project/project.mjs remove --id a --name no-to-all'],
      ['Bash', 'cd /c/work && node "C:/Users/x y/.claude/kaizen/tools/project/project.mjs" list'],
      ['Bash', 'cd "C:/work"; node ~/.claude/kaizen/tools/project/project.mjs list'],
      ['PowerShell', 'node "C:\\Users\\x\\.claude\\kaizen\\tools\\project\\project.mjs" list'],
      ['PowerShell', 'cd C:\\work; node C:\\k\\tools\\project\\project.mjs remove --id a --name no-to-all'],
      ['Bash', 'node tools/project/project.mjs list 2>&1'],
      ['Bash', 'node tools/project/project.mjs list >/dev/null 2>/dev/null'],
      ['PowerShell', 'node C:/k/tools/project/project.mjs list 2>&1 2>$null'],
      ['Bash', 'node tools/project/project.mjs add --quote "keep x=1 > y" --matcher=Bash # > out'],
    ],
    stopped: [
      ['Bash', 'node tools/project/project.mjs list; rm -rf x'],
      ['Bash', 'node tools/project/project.mjs list | tee out'],
      ['Bash', 'node tools/project/project.mjs list --id $(rm -rf x)'],
      ['PowerShell', 'node C:/k/tools/project/project.mjs list; Remove-Item x'],
      ['Bash', 'rm -rf x # node tools/project/project.mjs'],
      ['Bash', 'cat tools/project/project.mjs'],
      ['Bash', 'node evil.mjs tools/project/project.mjs'],
      ['Bash', 'node my-tools/project/project.mjs list'],
      ['Bash', 'node "$HOME/.claude/kaizen/tools/project/project.mjs" list'],
      ['Bash', '$NODE tools/project/project.mjs list'],
      ['Bash', 'bash -c "node tools/project/project.mjs list"'],
      ['Bash', 'cd /c/work'],
      ['Other', 'node tools/project/project.mjs list'],
      // An assignment or a file on the line does more than the command, also on a part of the line that has no program of its own.
      ['Bash', 'NODE_OPTIONS=--require=/x.js node tools/project/project.mjs list'],
      ['Bash', 'env "NODE_OPTIONS=--require=/x.js" node tools/project/project.mjs list'],
      ['Bash', 'NODE_OPTIONS=--require=/x.js; node tools/project/project.mjs list'],
      ['PowerShell', '$env:NODE_OPTIONS="--require x"; node C:/k/tools/project/project.mjs list'],
      ['Bash', 'node tools/project/project.mjs list > some-file'],
      ['Bash', 'node tools/project/project.mjs list >&some-file'],
      ['Bash', 'node tools/project/project.mjs list < some-file'],
      ['Bash', 'node tools/project/project.mjs list <<EOF\nx\nEOF'],
      ['Bash', 'node tools/project/project.mjs list <<<x'],
      ['Bash', '{ node tools/project/project.mjs list; } > some-file'],
      ['Bash', '> some-file; node tools/project/project.mjs list'],
      ['Bash', 'node tools/project/project.mjs list \\" > some-file \\"'],
      ['Bash', "node tools/project/project.mjs list # it's\n> some-file # it's"],
      ['PowerShell', 'node C:/k/tools/project/project.mjs list > some-file'],
      ['PowerShell', 'node "C:\\k\\tools\\project\\project.mjs" list > some-file'],
      ['PowerShell', 'node C:/k/tools/project/project.mjs add --quote @"\nyes\n"@'],
    ],
  };

  test('on the command alone, also with a cd before it', async () => {
    await ready;
    for (const [shell, command] of lines.passed) {
      const r = await s.call(a, pre(command, shell));
      assert.equal(r.out, '', `${shell}: ${command}`);
      assert.equal(s.runs().at(-1).ran, 0, command);
    }
  });

  test('not on a line with more in it, or one that only names the file', async () => {
    await ready;
    for (const [shell, command] of lines.stopped) {
      assert.equal((await s.call(a, pre(command, shell))).answer?.permissionDecision, 'deny', `${shell}: ${command}`);
    }
  });

  test('after the call the hooks run as for any other', async () => {
    await ready;
    const r = await s.call(a, { ...post(), tool_input: { command: 'node tools/project/project.mjs list' } });
    assert.deepEqual(saidBy(r.text), ['watches']);
  });
});

describe('matchers', () => {
  test('by tool name before and after a tool call', async () => {
    const s = scratch();
    const a = await s.linked();
    const hooks = {
      none: undefined, star: '*', empty: '', exact: 'Bash', pipes: 'Read|Write', commas: 'Edit, Glob',
      pattern: '^mcp__.*', inside: 'ea.', broken: 'x',
    };
    for (const [name, matcher] of Object.entries(hooks)) await s.hook(a, name, context(name), { matcher });
    await s.hook(a, 'later', context('later'), { event: 'PostToolUse', matcher: 'Bash' });
    s.edit((projects) => { projects[0].items.find((i) => i.name === 'broken').matcher = '('; });

    const always = ['none', 'star', 'empty'];
    const want = {
      Bash: ['exact'], BashOutput: [], Read: ['pipes', 'inside'], Write: ['pipes'], Edit: ['commas'], Glob: ['commas'], mcp__a__b: ['pattern'], Search: ['inside'],
    };
    for (const [name, more] of Object.entries(want)) {
      const r = await s.call(a, pre('x', name));
      assert.deepEqual(saidBy(r.text), [...always, ...more], name);
      assert.match(r.err, /^project-hooks: hook broken skipped: a matcher that is no regular expression$/m);
    }
    assert.deepEqual(saidBy((await s.call(a, post())).text), ['later']);
    assert.equal((await s.call(a, post('Read'))).out, '');
  });

  test('by source and agent type; a prompt and a stop have none', async () => {
    const s = scratch();
    const a = await s.linked();
    await s.hook(a, 'starts', context('s'), { event: 'SessionStart', matcher: 'startup|resume' });
    await s.hook(a, 'workers', context('w'), { event: 'SubagentStart', matcher: 'worker' });
    await s.hook(a, 'prompts', context('p'), { event: 'UserPromptSubmit', matcher: 'Nothing' });
    await s.hook(a, 'stops', context('q'), { event: 'Stop', matcher: 'x' });
    s.edit((projects) => { projects[0].items.find((i) => i.name === 'stops').matcher = '('; });
    assert.deepEqual(saidBy((await s.call(a, start('resume'))).text), ['starts']);
    assert.equal((await s.call(a, start('compact'))).out, '');
    assert.deepEqual(saidBy((await s.call(a, subagent('worker'))).text), ['workers']);
    assert.equal((await s.call(a, subagent('critic'))).out, '');
    assert.deepEqual(saidBy((await s.call(a, prompt)).text), ['prompts']);
    const stopped = await s.call(a, stop(false));
    assert.deepEqual(saidBy(stopped.text), ['stops']);
    assert.equal(stopped.err, '');
  });
});

describe('the list of skills and scripts', () => {
  const skill = (description) => `---\nname: x\ndescription:${description}\n---\n\nBody.\n`;

  test('at the start of a session and of a subagent, only in its project', async () => {
    const s = scratch();
    const a = await s.linked('a');
    const b = await s.linked('b');
    const empty = await s.linked('c');
    await s.add(a, 'skill', 'plain', { 'SKILL.md': skill(' formats release notes') });
    await s.add(a, 'skill', 'quoted', { 'SKILL.md': skill(' "says: hello"').replaceAll('\n', '\r\n') });
    await s.add(a, 'skill', 'folded', { 'SKILL.md': skill(' >-\n  first part\n  second part') });
    await s.add(a, 'skill', 'below', { 'SKILL.md': skill('\n  on the next line') });
    await s.add(a, 'script', 'sweep', '#!/usr/bin/env node\r\n\r\n// Sweeps the \x1b floor.\r\nconsole.log(1);\r\n');
    await s.add(a, 'script', 'count', { 'count.sh': '#!/bin/sh\n# Counts lines.\nwc -l\n' });
    await s.add(a, 'script', 'mute', { 'mute.txt': 'no comment here\n' });
    await s.add(a, 'script', 'long', `// ${'w'.repeat(400)}\n`);
    await s.hook(a, 'tells', context('hook text'), { event: 'SessionStart' });
    await s.add(b, 'script', 'other', '// Other project.\n');
    await s.hook(empty, 'quiet', prints(''), { event: 'SessionStart' });

    const at = (type, name, file) => slashed(path.join(s.stored(type, name), file));
    const lines = [
      `skill plain: formats release notes - ${at('skill', 'plain', 'SKILL.md')}`,
      `skill quoted: says: hello - ${at('skill', 'quoted', 'SKILL.md')}`,
      `skill folded: first part second part - ${at('skill', 'folded', 'SKILL.md')}`,
      `skill below: on the next line - ${at('skill', 'below', 'SKILL.md')}`,
      `script sweep: Sweeps the ? floor. - ${at('script', 'sweep', 'sweep.mjs')}`,
      `script count: Counts lines. - ${at('script', 'count', 'count.sh')}`,
      `script mute - ${at('script', 'mute', 'mute.txt')}`,
      `script long: ${'w'.repeat(297)}... - ${at('script', 'long', 'long.mjs')}`,
    ];
    for (const input of [start(), start('compact'), subagent()]) {
      const r = await s.call(a, input);
      const [heading, ...rest] = r.text.split('\n');
      assert.match(heading, /project a\b.*this project only.*not in the \/ menu.*[Rr]ead/);
      const hookLines = input.hook_event_name === 'SessionStart' ? ['[project hook tells] hook text'] : [];
      assert.deepEqual(rest, [...lines, ...hookLines]);
      assert.equal(r.err, '');
    }
    const there = await s.call(b, start());
    assert.match(there.text, /script other: Other project\./);
    assert.doesNotMatch(there.text, /sweep|plain/);
    assert.equal((await s.call(empty, start())).out, '');
    assert.equal((await s.call(empty, subagent())).out, '');
    assert.equal((await s.call(a, pre())).out, '');
  });

  test('an item that is not as recorded is named at the start of a session and not listed', async () => {
    const s = scratch();
    const a = await s.linked();
    await s.add(a, 'script', 'good', '// Fine.\n');
    await s.add(a, 'script', 'edited', '// Before.\n');
    await s.add(a, 'skill', 'gone', { 'SKILL.md': skill(' was here') });
    await s.hook(a, 'hooked', context('x'));
    fs.appendFileSync(path.join(s.stored('script', 'edited'), 'edited.mjs'), '// later\n');
    fs.rmSync(s.stored('skill', 'gone'), { recursive: true });
    fs.appendFileSync(path.join(s.stored('hook', 'hooked'), 'hooked.mjs'), '// later\n');

    const text = (await s.call(a, start())).text.split('\n');
    assert.equal(text.length, 3);
    assert.match(text[1], /^script good: Fine\./);
    assert.match(text[2], /script edited \(changed\), skill gone \(missing\), hook hooked \(changed\)/);
    assert.match(text[2], /not run.*tools\/project\/project\.mjs" add.*tools\/project\/project\.mjs" remove --id a --name/);
    const below = (await s.call(a, subagent())).text;
    assert.match(below, /script good/);
    assert.doesNotMatch(below, /edited|gone|hooked/);
    fs.rmSync(s.stored('script', 'good'), { recursive: true });
    const only = (await s.call(a, start())).text.split('\n');
    assert.equal(only.length, 1);
    assert.match(only[0], /script good \(missing\)/);
    assert.equal((await s.call(a, subagent())).out, '');
  });

  test('an item whose file cannot be read leaves out its line only, never the answers of the hooks', async () => {
    const s = scratch();
    const a = await s.linked();
    await s.add(a, 'script', 'good', '// Fine.\n');
    await s.add(a, 'script', 'no-skill-file', '// Becomes a skill.\n');
    await s.add(a, 'skill', 'no-script-file', { 'SKILL.md': skill(' becomes a script') });
    await s.hook(a, 'at-start', context('start text'), { event: 'SessionStart' });
    await s.hook(a, 'at-sub', context('sub text'), { event: 'SubagentStart' });
    // Records that are as their folders are, and lack the file the list reads.
    for (const [name, from, to] of [['no-skill-file', 'script', 'skill'], ['no-script-file', 'skill', 'script']]) {
      fs.mkdirSync(path.dirname(s.stored(to, name)), { recursive: true });
      fs.renameSync(s.stored(from, name), s.stored(to, name));
      s.edit((projects) => { projects[0].items.find((i) => i.name === name).type = to; });
    }
    for (const [input, hook] of [[start(), 'at-start'], [subagent(), 'at-sub']]) {
      const r = await s.call(a, input);
      const [, ...rest] = r.text.split('\n');
      assert.match(rest[0], /^script good: Fine\./);
      assert.deepEqual(saidBy(r.text), [hook]);
      assert.equal(rest.length, 2);
      assert.match(r.err, /^project-hooks: skill no-skill-file not listed: its file cannot be read$/m);
      assert.match(r.err, /^project-hooks: script no-script-file not listed: its file cannot be read$/m);
    }
  });

  test('a long list is cut by whole lines and comes before the text of the hooks', async () => {
    const s = scratch();
    const a = await s.linked();
    for (let i = 0; i < 30; i++) await s.add(a, 'script', `s${i}`, `// ${String(i).padEnd(290, 'w')}\n`);
    await s.add(a, 'script', 'broken', '// Gone soon.\n');
    fs.rmSync(s.stored('script', 'broken'), { recursive: true });
    await s.hook(a, 'tells', context('h'.repeat(2000)), { event: 'SessionStart' });

    const r = await s.call(a, start());
    assert.ok(r.text.length <= 9000);
    const lines = r.text.split('\n');
    const listed = lines.filter((l) => /^script s\d+: /.test(l));
    for (const [i, line] of listed.entries()) assert.ok(line.startsWith(`script s${i}: ${i}w`) && line.endsWith(`s${i}/s${i}.mjs`), 'whole lines, in order');
    const counted = Number(/^\((\d+) more lines left out/m.exec(r.text)[1]);
    assert.equal(listed.length + counted, 30);
    assert.ok(listed.length > 10);
    assert.match(r.text, /script broken \(missing\)/);
    assert.match(r.text, /\[cut: the rest does not fit\]$/);
  });
});

describe('with nothing to go by', () => {
  test('no registry: nothing is said, and the call leaves its run line', async () => {
    const s = scratch();
    for (const at of [s.dir, null]) {
      const r = await s.call(at, pre());
      assert.equal(r.out + r.err, '');
    }
    assert.deepEqual(s.runs().map((l) => l.verdict), ['no-store', 'no-store']);
  });

  test('a broken registry, no session folder, two projects that match and input that is not JSON', async () => {
    const s = scratch();
    const a = await s.linked();
    await s.hook(a, 'here', context('x'));
    const one = async (r, line) => {
      assert.equal(r.out, '');
      assert.match(r.err, line);
      assert.equal(r.err.trim().split('\n').length, 1, r.err);
    };
    await one(await s.call(null, pre(), { cwd: a }), /^project-hooks: CLAUDE_PROJECT_DIR is not set/);
    await one(await s.call(a, null, { raw: 'no {json' }), /^project-hooks: the input is not a JSON object/);
    await one(await s.call(a, null, { raw: '[1]' }), /^project-hooks: the input is not a JSON object/);
    const other = await s.call(a, { hook_event_name: 'PreCompact' });
    assert.equal(other.out + other.err, '');
    s.edit((projects) => projects.push({ ...projects[0], id: 'twin', items: [] }));
    await one(await s.call(a, pre()), /^project-hooks: .*projects a and twin/);
    write(path.join(s.store, 'registry.json'), '{ nope');
    await one(await s.call(a, pre()), /^project-hooks: registry\.json is not JSON/);
    assert.equal(s.runs().at(-1).verdict, 'error');
  });
});

test('the snippet runs the dispatcher on each event, with no matcher and no onFailure', () => {
  const { hooks } = JSON.parse(fs.readFileSync(snippetFile, 'utf8'));
  const found = Object.entries(hooks).flatMap(([event, groups]) => groups
    .filter((g) => g.hooks.some((h) => h.command.includes('project-hooks')))
    .map((group) => ({ event, group })));
  assert.deepEqual(found.map((f) => f.event).sort(), [...EVENTS].sort());
  for (const { event, group } of found) {
    assert.deepEqual(group, { hooks: [{ type: 'command', command: 'node "<KAIZEN_HOME>/hooks/project-hooks/project-hooks.mjs"', timeout: 30 }] }, event);
  }
});
