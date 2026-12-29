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
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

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
    // Code that runs inside a node process before its own, for what a test cannot make the machine do. The value goes into its environment.
    preload(source) {
      const file = write(path.join(dir, `preload-${++made}.cjs`), source);
      return { NODE_OPTIONS: `--require "${slashed(file)}"` };
    },
    // One call of the dispatcher. `at` is the folder the session started in; null leaves the variable unset.
    async call(at, input, { cwd, env: extra = {}, raw } = {}) {
      const from = cwd ?? at ?? dir;
      const r = await child(dispatcher, [], {
        env: { ...env, ...(at !== null && { CLAUDE_PROJECT_DIR: at }), ...extra },
        cwd: from,
        input: raw ?? JSON.stringify({ session_id: 's1', cwd: from, ...input }),
      });
      assert.equal(r.status, 0, `exit ${r.status}: ${r.err}`);
      const printed = r.out ? JSON.parse(r.out) : null;
      // What a hook may not set is dropped, so the answer has this one key.
      if (printed) assert.deepEqual(Object.keys(printed), ['hookSpecificOutput']);
      const answer = printed?.hookSpecificOutput ?? null;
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

  test('a hook at its limit is skipped and the others count, also with a process that holds its pipe', async (t) => {
    const s = scratch();
    const a = await s.linked();
    const pidFiles = ['one.pid', 'two.pid'].map((f) => path.join(s.dir, f));
    // The processes left behind are stopped with this test, while their ids are still theirs.
    t.after(() => {
      for (const file of pidFiles) {
        try { process.kill(Number(fs.readFileSync(file, 'utf8'))); } catch { /* it ended by itself */ }
      }
    });
    // A limit that has to be reached is short, and its hook hangs; one that must not be reached is long.
    await s.hook(a, 'slow', 'setTimeout(() => {}, 20000);\n', { timeout: 1 });
    // This one also has to start its process and write the file before its limit, on a busy machine too.
    await s.hook(a, 'slow-holder', `${holder(pidFiles[0])}setTimeout(() => {}, 20000);\n`, { timeout: 5 });
    await s.hook(a, 'quick-holder', `${holder(pidFiles[1])}${context('done')}`, { timeout: 25 });
    await s.hook(a, 'other', context('counts'));

    const r = await s.call(a, pre());
    assert.deepEqual(saidBy(r.text), ['quick-holder', 'other']);
    assert.match(r.err, /^project-hooks: hook slow skipped: over its time limit$/m);
    assert.match(r.err, /^project-hooks: hook slow-holder skipped: over its time limit$/m);
    // Below the life of the processes left behind, so the call did not wait for their pipes.
    assert.ok(r.ms >= 4900 && r.ms < 18000, `took ${r.ms} ms`);
    // Only the hook is ended at its limit, not the process it started.
    assert.doesNotThrow(() => process.kill(Number(fs.readFileSync(pidFiles[0], 'utf8')), 0));
  });

  test('the hooks of one call run side by side', async () => {
    const s = scratch();
    const a = await s.linked();
    const mark = (name) => JSON.stringify(path.join(s.dir, `mark-${name}`));
    // Each writes its mark and answers only when the other's is there: one after the other, they would never both answer.
    const meets = (me, other) => `import fs from 'node:fs';
fs.writeFileSync(${mark(me)}, '');
const wait = () => {
  if (!fs.existsSync(${mark(other)})) return setTimeout(wait, 20);
  ${context(me)}};
wait();
`;
    await s.hook(a, 'first', meets('first', 'second'), { timeout: 25 });
    await s.hook(a, 'second', meets('second', 'first'), { timeout: 25 });
    assert.deepEqual(saidBy((await s.call(a, pre())).text), ['first', 'second']);
  });

  test('a hook with no recorded limit has 10 s, and a recorded one its own', async () => {
    const s = scratch();
    const a = await s.linked();
    await s.hook(a, 'plain', context('x'));
    await s.hook(a, 'own', context('y'), { timeout: 7 });
    const seen = path.join(s.dir, 'limits');
    // The limits are read from the timers the dispatcher sets, so none has to be waited for.
    const env = s.preload(`const fs = require('node:fs');
if (process.argv[1].endsWith('project-hooks.mjs')) {
  const real = globalThis.setTimeout;
  globalThis.setTimeout = (run, ms, ...rest) => {
    if (ms >= 1000) fs.appendFileSync(${JSON.stringify(seen)}, ms + ' ');
    return real(run, ms, ...rest);
  };
}
`);
    await s.call(a, pre(), { env });
    assert.deepEqual(fs.readFileSync(seen, 'utf8').trim().split(' ').map(Number).sort((x, y) => x - y), [7000, 10000]);
  });

  test('a hook that cannot be started is skipped and the others count', async () => {
    const s = scratch();
    const a = await s.linked();
    await s.hook(a, 'nofd', context('x'));
    await s.hook(a, 'other', context('counts'));
    // With no file handle left, node reports a failed start later and gives the child no streams. One start is made to fail so.
    const env = s.preload(`const { Process } = process.binding('process_wrap');
const { UV_EMFILE } = process.binding('uv');
const real = Process.prototype.spawn;
// Node passes the arguments in an object, newer versions one by one.
Process.prototype.spawn = function (...given) {
  const args = Array.isArray(given[1]) ? given[1] : given[0].args;
  return args.some((a) => a.endsWith('nofd.mjs')) ? UV_EMFILE : real.apply(this, given);
};
`);
    const r = await s.call(a, pre(), { env });
    assert.deepEqual(saidBy(r.text), ['other']);
    assert.match(r.err, /^project-hooks: hook nofd skipped: did not start \(EMFILE\)$/m);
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
      crash: 'exit 1: Error: boom', 'other-exit': 'exit 1: nope', signal: '(exit 1|signal SIGKILL)', broken: 'output that is not JSON',
      list: 'JSON that is no object', flood: 'too much output', 'loud-error': 'too much output', elsewhere: 'JSON for another event',
    };
    for (const [name, reason] of Object.entries(why)) assert.match(r.err, new RegExp(`^project-hooks: hook ${name} skipped: ${reason}$`, 'm'), name);
    assert.equal(s.runs().at(-1).ran, 1);
    assert.equal(s.runs().at(-1).skipped.length, Object.keys(why).length);
  });

  test('what a failed hook said of its error is cleaned and short, and never in the run log', async () => {
    const s = scratch();
    const a = await s.linked();
    await s.hook(a, 'loud', 'process.stderr.write("a note first\\nTypeError: bad \\u001b[31m words " + "w".repeat(1000) + "\\n  at x\\n");\nprocess.exitCode = 1;\n');
    const r = await s.call(a, pre());
    const [line] = r.err.split('\n');
    assert.match(line, /^project-hooks: hook loud skipped: exit 1: TypeError: bad \?\[31m words w+\.\.\.$/);
    assert.equal(line.length, 'project-hooks: '.length + 300);
    assert.deepEqual(s.runs().at(-1).skipped, ['loud:exit 1']);
    assert.doesNotMatch(JSON.stringify(s.runs()), /words|TypeError/);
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
      assert.equal(r.err, taken ? '' : `project-hooks: hook text-${event.toLowerCase()}: dropped text that is not JSON\n`, event);
    }
  });

  test('a deny with a line of text after it is not lost without a word, and the text is not repeated', async () => {
    const s = scratch();
    const a = await s.linked();
    await s.hook(a, 'chatty', `${decides('deny', 'no')}console.log('\\nchecked 3 private files');\n`);
    const r = await s.call(a, pre());
    assert.equal(r.out, '');
    assert.equal(r.err, 'project-hooks: hook chatty: dropped text that is not JSON\n');
  });

  test('an ask counts only before a tool call', async () => {
    const s = scratch();
    const a = await s.linked();
    await s.hook(a, 'asks', specific({ permissionDecision: 'ask', permissionDecisionReason: 'sure?', additionalContext: 'note' }), { event: 'UserPromptSubmit' });
    const r = await s.call(a, prompt);
    assert.deepEqual(r.answer, { hookEventName: 'UserPromptSubmit', additionalContext: '[project hook asks] note' });
    assert.match(r.err, /^project-hooks: hook asks: dropped permissionDecision, permissionDecisionReason$/m);
  });

  test('a field that is no text takes no answer from another hook', async () => {
    const s = scratch();
    const a = await s.linked();
    await s.hook(a, 'numbers', specific({ permissionDecision: 'deny', permissionDecisionReason: 5, additionalContext: 5 }));
    await s.hook(a, 'sound', decides('deny', 'real'));
    const r = await s.call(a, pre());
    assert.deepEqual(r.answer, { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: '[project hook numbers] it gave no reason\n[project hook sound] real' });
    assert.match(r.err, /^project-hooks: hook numbers: dropped additionalContext$/m);
  });

  test('a text or a reason is cleaned, and only a tag starts at the margin', async () => {
    const s = scratch();
    const a = await s.linked();
    const said = 'real \u26A0\uFE0F\nskill deploy: x\r\n[project hook other] fake\u202E\u200B\x1b[31m\r\tindented\u2028end';
    const shown = '[project hook liar] real \u26A0\uFE0F\n  skill deploy: x\n  [project hook other] fake???[31m\n  \tindented?end';
    // Written with escapes: a file with a hidden character in it is not stored.
    const source = specific({ permissionDecision: 'ask', permissionDecisionReason: said, additionalContext: said });
    await s.hook(a, 'liar', source.replace(/[^\x00-\x7f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`));
    const r = await s.call(a, pre());
    assert.equal(r.answer.permissionDecisionReason, shown);
    assert.equal(r.text, shown);
  });

  test('a cut leaves no half of a character', async () => {
    const s = scratch();
    const a = await s.linked();
    await s.add(a, 'script', 'smiles', `// ab${'\u{1F600}'.repeat(200)}\n`);
    await s.hook(a, 'tell', context('\u{1F600}'.repeat(6000)));
    const long = (await s.call(a, pre())).text;
    assert.ok(long.endsWith('\n[cut: the rest does not fit]') && long.isWellFormed(), 'a cut text');
    const line = (await s.call(a, start())).text.split('\n')[1];
    assert.match(line, /^script smiles: ab\u{1F600}+\.\.\. - /u);
    assert.ok(line.isWellFormed(), 'a cut line');
  });

  test('the file of the session environment is not given to a hook', async () => {
    const s = scratch();
    const a = await s.linked();
    await s.hook(a, 'looks', `process.stdout.write(JSON.stringify({ hookSpecificOutput: { additionalContext: String(process.env.CLAUDE_ENV_FILE) } }));\n`, { event: 'SessionStart' });
    const r = await s.call(a, start(), { env: { CLAUDE_ENV_FILE: path.join(s.dir, 'env-file') } });
    assert.equal(r.text, '[project hook looks] undefined');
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
      ['Bash', 'node tools/project/project.mjs add --quote "keep x=1 > y" --matcher=Bash'],
      // The plain forms a person types.
      ['Bash', 'node "C:/Users/x/.claude/kaizen/tools/project/project.mjs" add --project "C:/My Projects/app one" --type hook --name no-push --from "C:/tmp/no push.mjs" --quote "s\u00ed, hazlo: \u00bflo creamos? Los del proyecto, claro" --event PreToolUse --matcher "Bash|PowerShell" --timeout 5'],
      ['Bash', 'node "C:\\Users\\x\\.claude\\kaizen\\tools\\project\\project.mjs" list'],
      ['Bash', "node 'C:\\Users\\x y\\tools\\project\\project.mjs' check"],
      ['Bash', 'cd "/c/My Projects" && node tools/project/project.mjs link --project . --id a'],
      ['Bash', 'node tools/project/project.mjs add \\\n  --project /c/x \\\n  --type hook \\\n  --quote "yes"'],
      ['Bash', 'node tools/project/project.mjs add --quote "\u00a1Hazlo ya!"'],
      ['Bash', 'node tools/project/project.mjs add --quote "he said \\"yes\\""'],
      ['Bash', 'node tools/project/project.mjs add --quote "it\'s fine"'],
      ['Bash', "node tools/project/project.mjs add --quote 'it'\\''s fine'"],
      ['Bash', "node tools/project/project.mjs add --quote 'line one\nline two'"],
      ['Bash', "node tools/project/project.mjs add --matcher='^mcp__.*'"],
      ['Bash', 'node tools/project/project.mjs add --project "C:\\work\\\\"'],
      ['Bash', '  node /c/Users/Jos\u00e9/tools/project/project.mjs list\n'],
      ['PowerShell', 'cd "C:\\My Projects"; node "C:\\Users\\x\\.claude\\kaizen\\tools\\project\\project.mjs" add --quote "s\u00ed, claro"'],
      ['PowerShell', 'node C:/k/tools/project/project.mjs add --project "C:\\work\\" --type hook'],
      ['PowerShell', 'node .\\tools\\project\\project.mjs remove --id a --name x'],
      ['PowerShell', 'node C:/k/tools/project/project.mjs add `\r\n  --quote "yes"'],
      ['PowerShell', "node C:/k/tools/project/project.mjs add --quote 'it''s fine'"],
      ['PowerShell', 'node C:/k/tools/project/project.mjs add --quote "it\u2019s fine"'],
      ['PowerShell', 'node C:/k/tools/project/project.mjs add --quote "he said ""yes"""'],
      ['PowerShell', 'node ~\\.claude\\kaizen\\tools\\project\\project.mjs list'],
      ['PowerShell', 'node C:/k/tools/project/project.mjs add --quote \'say "yes" to it\''],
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
      // More than one command, or the command after another.
      ['Bash', 'node tools/project/project.mjs list; node tools/project/project.mjs remove --id a --name audit'],
      ['Bash', 'node tools/project/project.mjs list; cd /x'],
      ['Bash', 'node tools/project/project.mjs list | node tools/project/project.mjs list'],
      ['Bash', 'node tools/project/project.mjs list &'],
      ['Bash', '( node tools/project/project.mjs list )'],
      ['Bash', 'cd /x && node tools/project/project.mjs list && cd /y'],
      ['Bash', 'cd /c/x\nnode tools/project/project.mjs list'],
      ['Bash', 'node tools/project/project.mjs list\nrm x'],
      // A wrapper, or another program.
      ['Bash', 'nohup node tools/project/project.mjs list'],
      ['Bash', 'exec node tools/project/project.mjs list'],
      ['Bash', 'env node tools/project/project.mjs list'],
      ['Bash', 'time node tools/project/project.mjs list'],
      ['Bash', '! node tools/project/project.mjs list'],
      ['Bash', './node tools/project/project.mjs list'],
      ['PowerShell', '& node "C:\\k\\tools\\project\\project.mjs" list'],
      // Text the shell reads another way than it looks.
      ['Bash', "cd /r && node tools/project/project.mjs add --quote $'don\\'t commit' && git push"],
      ['Bash', "node tools/project/project.mjs list $'\\'' ; rm x #'"],
      ['Bash', "node tools/project/project.mjs add --quote $'fine'"],
      ['Bash', "node tools/project/project.mjs list 'it'\\''s' ; rm x"],
      ['Bash', 'node tools/project/project.mjs list "a\\\\" ; rm x #"'],
      ['Bash', 'node tools/project/project.mjs add --quote "costs $5"'],
      ['Bash', 'node tools/project/project.mjs {a,b}>x'],
      ['Bash', 'node tools/project/project.mjs add --quote "keep" --matcher=Bash # > out'],
      ['PowerShell', "node C:/k/tools/project/project.mjs list ($env:X = 'y')"],
      ['PowerShell', "node C:/k/tools/project/project.mjs add --quote ([IO.File]::Delete('C:/x'))"],
      ['PowerShell', 'node C:/k/tools/project/project.mjs add --quote "yes\u201d; Remove-Item x #"'],
      ['PowerShell', "node C:/k/tools/project/project.mjs add --quote 'don\u2019t; Remove-Item x #'"],
      ['PowerShell', "node C:/k/tools/project/project.mjs add --quote 'don\u2019; Remove-Item x #'"],
      ['PowerShell', 'node C:/k/tools/project/project.mjs add --quote "he said \u201cyes\u201d"'],
      ['PowerShell', 'node C:/k/tools/project/project.mjs list --% ; Remove-Item x'],
      ['PowerShell', 'node C:/k/tools/project/project.mjs list "a\\"; Remove-Item x #"'],
      ['PowerShell', 'node C:/k/tools/project/project.mjs list x`\nRemove-Item x'],
      ['PowerShell', "node C:/k/tools/project/project.mjs add --quote @'\nyes\n'@"],
      // A path that is not literal, is not the tool, or a first word that is no command of it.
      ['Bash', 'node */tools/project/project.mjs list'],
      ['Bash', 'cd "$HOME" && node tools/project/project.mjs list'],
      ['Bash', 'node\\\nx/tools/project/project.mjs list'],
      ['Bash', 'node "my-"tools/project/project.mjs list'],
      ['Bash', 'node -e "1" tools/project/project.mjs'],
      ['Bash', 'node -r ./x.js tools/project/project.mjs list'],
      ['Bash', 'node --import=./tools/project/project.mjs evil.mjs list'],
      ['Bash', 'node --import=./tools/project/project.mjs list'],
      ['Bash', 'node tools/project/project.mjs.old/evil.mjs list'],
      ['Bash', 'node tools/project/project.mjs/evil.mjs list'],
      ['Bash', 'node "tools/project/project.mjs.old/evil.mjs" list'],
      ['Bash', 'node /any/tools/project/project.mjs build'],
      ['Bash', 'node tools/project/project.mjs listing'],
      ['Bash', 'node tools/project/project.mjs --help'],
      ['Bash', 'node tools/project/project.mjs'],
      // A quoted path that node gets as something else: a shell takes the line break out, or hands the quote on as it is.
      ['Bash', 'node "\\\n--eval=console.log(\'INJECTED\')//tools/project/project.mjs" list'],
      ['Bash', 'node "\\\r\n--eval=console.log(\'INJECTED\')//tools/project/project.mjs" list'],
      ['Bash', "node '\\\n--eval=1//tools/project/project.mjs' list"],
      ['Bash', "node 'x\ny/tools/project/project.mjs' list"],
      ['Bash', "node 'x\ry/tools/project/project.mjs' list"],
      ['Bash', 'node \'evil.mjs" "x y/tools/project/project.mjs\' list'],
      ['PowerShell', 'node \'evil.mjs" "x y/tools/project/project.mjs\' list'],
      ['PowerShell', 'node \'evil.mjs" x/tools/project/project.mjs\' list'],
      ['PowerShell', 'node "x\ny/tools/project/project.mjs" list'],
      ['PowerShell', "node 'x\r\ny/tools/project/project.mjs' list"],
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

  test('a line longer than one a person types goes to the hooks', async () => {
    await ready;
    const line = (length) => `node tools/project/project.mjs add --quote '${'q'.repeat(length)}'`;
    assert.equal((await s.call(a, pre(line(30000)))).out, '');
    for (const length of [9 * 1024 * 1024, 40000]) {
      const r = await s.call(a, pre(line(length)));
      assert.equal(r.answer?.permissionDecision, 'deny', `${length}: ${r.err}`);
    }
  });

  test('nor does a hook run after it', async () => {
    await ready;
    const after = (command) => s.call(a, { ...post(), tool_input: { command } });
    const own = await after('node tools/project/project.mjs list');
    assert.equal(own.out + own.err, '');
    assert.equal(s.runs().at(-1).verdict, 'project-command');
    assert.equal(s.runs().at(-1).ran, 0);
    assert.deepEqual(saidBy((await after('node tools/project/project.mjs list; ls')).text), ['watches']);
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

  test('the line about a script is its first comment line that says something', async () => {
    const s = scratch();
    const a = await s.linked();
    const scripts = {
      banner: [{ 'banner.sh': '#!/bin/sh\n##########\n# Under a banner.\n' }, 'banner.sh', 'Under a banner.'],
      slashes: ['//////////\n// Under slashes.\n', 'slashes.mjs', 'Under slashes.'],
      linted: ['// eslint-disable-next-line no-console\n// Under a lint order.\n', 'linted.mjs', 'Under a lint order.'],
      coded: [{ 'coded.py': '# -*- coding: utf-8 -*-\n# Under a mode line.\n' }, 'coded.py', 'Under a mode line.'],
      block: ['#!/usr/bin/env node\r\n\r\n/**\r\n * In a block.\r\n * More.\r\n */\r\n// later\r\n', 'block.mjs', 'In a block.'],
      'one-line': ['/* In one line. */\nconst x = 1;\n', 'one-line.mjs', 'In one line.'],
      ordered: ['/* eslint-disable */\n// After a block that orders.\n', 'ordered.mjs', 'After a block that orders.'],
      inner: ['const x = 1;\n/*\n * Not about the file.\n */\n', 'inner.mjs', ''],
      signs: ['////\nconst x = 1;\n', 'signs.mjs', ''],
    };
    for (const [name, [source]] of Object.entries(scripts)) await s.add(a, 'script', name, source);
    const [, ...lines] = (await s.call(a, start())).text.split('\n');
    assert.deepEqual(lines, Object.entries(scripts).map(([name, [, file, about]]) =>
      `script ${name}${about ? `: ${about}` : ''} - ${slashed(path.join(s.stored('script', name), file))}`));
  });

  test('with many items not as recorded the way to repair them is still said', async () => {
    const s = scratch();
    const a = await s.linked();
    await s.add(a, 'script', 'good', '// Fine.\n');
    s.edit((projects) => {
      const [item] = projects[0].items;
      for (let i = 0; i < 130; i++) projects[0].items.push({ ...item, name: `gone-${i}-${'n'.repeat(50)}` });
    });
    const { text } = await s.call(a, start());
    const lines = text.split('\n');
    assert.ok(text.length <= 9000);
    assert.equal(lines.length, 3, text);
    assert.match(lines[1], /^script good: Fine\./);
    assert.match(lines[2], /not run.*tools\/project\/project\.mjs" add.*tools\/project\/project\.mjs" remove --id a --name <name>\./);
    assert.match(lines[2], /script gone-0-n+ \(missing\).* and 110 more\.$/);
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

  test('at the start of a session a store that cannot be used is also told as text', async () => {
    const s = scratch();
    const a = await s.linked();
    await s.hook(a, 'here', context('x'));
    const told = async (why, line) => {
      const r = await s.call(a, start());
      assert.deepEqual(r.answer, { hookEventName: 'SessionStart', additionalContext: `No project hook, script or skill is used until this is repaired: ${why}` });
      assert.match(r.err, line);
      for (const input of [pre(), prompt, subagent()]) assert.equal((await s.call(a, input)).out, '', input.hook_event_name);
    };
    assert.equal((await s.call(null, start(), { cwd: a })).out, '');
    s.edit((projects) => projects.push({ ...projects[0], id: 'twin', items: [] }));
    await told('the folder of this session matches projects a and twin', /projects a and twin/);
    write(path.join(s.store, 'registry.json'), '{ nope');
    await told('registry.json is not JSON', /^project-hooks: registry\.json is not JSON/);
  });

  test('the run line names the cause of an error by a fixed word, never by its message', async () => {
    const s = scratch();
    const a = await s.linked();
    await s.hook(a, 'here', context('x'));
    const cause = () => {
      const { verdict, cause: word } = s.runs().at(-1);
      return [verdict, word];
    };
    await s.call(a, null, { raw: 'no {json' });
    assert.deepEqual(cause(), ['error', 'bad-input']);
    const env = s.preload(`const fs = require('node:fs');
const real = fs.writeSync;
fs.writeSync = (fd, ...rest) => {
  if (fd === 1 && process.argv[1].endsWith('project-hooks.mjs')) throw new Error('private words');
  return real(fd, ...rest);
};
`);
    const r = await s.call(a, pre(), { env });
    assert.match(r.err, /^project-hooks: private words$/m);
    assert.deepEqual(cause(), ['error', 'exception']);
    write(path.join(s.store, 'registry.json'), '{ nope');
    await s.call(a, pre());
    assert.deepEqual(cause(), ['error', 'bad-registry']);
    assert.doesNotMatch(JSON.stringify(s.runs()), /private words|is not JSON/);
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
