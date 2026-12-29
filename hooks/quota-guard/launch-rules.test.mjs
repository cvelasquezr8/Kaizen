import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { usageFile } from '../../tools/usage/usage-file.mjs';

const hook = fileURLToPath(new URL('./quota-guard.mjs', import.meta.url));
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-launch-rules-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const ITEM = '123 - Test item';
const AUDITORS = ['validator', 'critic', 'review-validator', 'finding-verifier'];

const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value);
  return file;
};

let cases = 0;
// Its own items root, item folder, guard home and config folder. The usage file holds fresh low readings, so the quota rule
// says nothing; usage: null leaves it out, and the rule then has its note.
function world({ usage = 10, guards } = {}) {
  const dir = path.join(root, `case-${++cases}`);
  const w = { dir, items: path.join(dir, 'items'), guardHome: path.join(dir, 'guard'), config: path.join(dir, 'config') };
  w.item = path.join(w.items, ITEM);
  for (const d of [path.join(w.item, 'metrics'), path.join(w.item, 'audits'), w.guardHome, w.config]) fs.mkdirSync(d, { recursive: true });
  if (usage !== null) {
    const reading = { usedPercent: usage, resetsAt: new Date(Date.now() + 3_600_000).toISOString(), readAt: new Date(Date.now() - 1000).toISOString() };
    write(usageFile(w.config), JSON.stringify({ schema: 1, windows: { five_hour: reading, seven_day: reading } }));
  }
  if (guards) write(path.join(w.guardHome, 'guards.json'), JSON.stringify({ guards: { 'quota-guard': guards } }));
  return w;
}
const enforced = (...rules) => ({ mode: 'log', rules: Object.fromEntries(rules.map((r) => [r, 'enforce'])) });
const inItem = (w, name) => path.join(w.item, name);

const taskRow = (task, wallMs = 5_400_000) => JSON.stringify({
  kind: 'task', time: '2030-01-01T00:00:00.000Z', task, type: 'tool',
  ...(wallMs === null ? {} : { estimate: { activeMs: null, wallMs, tokens: null, costUsd: null } }),
});
const ledger = (w, ...lines) => write(inItem(w, 'metrics/ledger.jsonl'), lines.map((l) => `${l}\n`).join(''));

const table = (...rows) => [
  '## Tasks', '| Task | State | Validator | Detail | Updated |', '| --- | --- | --- | --- | --- |',
  ...rows.map(([task, detail]) => `| ${task} | pending | \`x\` | ${detail} | 2030-01-01 |`),
].join('\r\n');
const board = (w, ...rows) => write(inItem(w, 'STATUS.md'), table(...rows));
const record = (w, name, text) => write(inItem(w, `audits/${name}`), text);
const PACKET = '# Audit packet\r\n- Repo: x\r\n';

// One launch. The brief names the item folder unless a prompt is given.
function launch(w, { type = 'worker', description = '[T1] build it', prompt, session, env = {}, imports = [] } = {}) {
  const logFile = path.join(w.guardHome, 'logs', 'guards.jsonl');
  const lines = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const before = lines().length;
  const input = {
    hook_event_name: 'PreToolUse', session_id: session ?? `s${++cases}`, cwd: w.dir, tool_name: 'Agent',
    tool_input: { description, subagent_type: type, prompt: prompt ?? `Work in ${w.item} now.` },
  };
  const childEnv = { ...process.env, HOME: w.dir, USERPROFILE: w.dir, KAIZEN_GUARD_HOME: w.guardHome, CLAUDE_CONFIG_DIR: w.config, KAIZEN_ITEMS_ROOT: w.items };
  delete childEnv.KAIZEN_GUARD_FORCE_FAIL;
  Object.assign(childEnv, env);
  for (const [k, v] of Object.entries(childEnv)) if (v === undefined) delete childEnv[k];
  const r = spawnSync(process.execPath, [...imports.flatMap((i) => ['--import', i]), hook], { encoding: 'utf8', input: JSON.stringify(input), env: childEnv });
  assert.equal(r.status, 0, r.stderr);
  const log = lines().slice(before);
  // no line may hold a real path
  assert.ok(!JSON.stringify(log).includes(path.basename(root)), `a path in the log: ${JSON.stringify(log)}`);
  // JSON.parse refuses two objects written one after the other: every run answers with one object or with nothing
  return { stdout: r.stdout, out: r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null, log, said: log.map((l) => `${l.rule} ${l.verdict}`) };
}

const quiet = (r, why = '') => assert.deepEqual([r.stdout, r.said], ['', []], why);
const recorded = (r, rule, why = '') => assert.deepEqual([r.stdout, r.said], ['', [`${rule} would-deny`]], why);
const info = (r, rule, why = '') => assert.deepEqual([r.stdout, r.said], ['', [`${rule} info`]], why);
const denied = (r, why = '') => assert.equal(r.out?.permissionDecision, 'deny', why);

// Code that runs in the hook before it loads, to stand in for a disk this machine may not have.
const preload = (code) => `data:text/javascript,${encodeURIComponent(`import fs from 'node:fs'; ${code}`)}`;
// The share //srv.test/share is the folder of the case.
const SHARE = '//srv.test/share';
const shareOf = (w) => preload(`
  const real = (f) => (typeof f === 'string' ? f.replace(/^[\\\\/]{1,2}srv\\.test[\\\\/]share/, () => ${JSON.stringify(w.dir)}) : f);
  for (const name of ['lstatSync', 'openSync', 'readFileSync', 'readdirSync']) { const own = fs[name]; fs[name] = (f, ...rest) => own(real(f), ...rest); }`);
// A file whose path ends in `end` is there and is no regular file, as a pipe or a link is.
const notRegular = (end) => preload(`const own = fs.lstatSync;
  fs.lstatSync = (f, ...rest) => (String(f).endsWith(${JSON.stringify(end)}) ? { isFile: () => false, isDirectory: () => false } : own(f, ...rest));`);
// A call on a file whose path ends in `end` fails as the system says it, with the path in the message.
const failing = (name, end, code = 'EACCES') => preload(`const own = fs.${name};
  fs.${name} = (f, ...rest) => { if (String(f).endsWith(${JSON.stringify(end)})) throw Object.assign(new Error('${code}: not permitted, ' + f), { code: '${code}' }); return own(f, ...rest); };`);

test('task-row: a worker whose task has no row with minutes is recorded and goes on', () => {
  // also in a guard set to block: a new rule records until its own entry switches it
  for (const guards of [undefined, { mode: 'enforce' }]) {
    const w = world({ guards });
    ledger(w, taskRow('OTHER'), taskRow('T1', null), taskRow('T1-a', 0), taskRow('T10'), taskRow('T10-a'), taskRow('XT1'));
    const r = launch(w);
    recorded(r, 'task-row', JSON.stringify(guards));
    assert.match(r.log[0].reason, /\bT1\b/);
    assert.match(r.log[0].reason, /minutes/);
  }
  recorded(launch(world()), 'task-row', 'no ledger at all');
});

test('task-row: a row of the tag, or of a task that starts with it and a hyphen, is enough', () => {
  const w = world();
  ledger(w, taskRow('AB1-T1'), taskRow('FIX7'));
  for (const description of ['[AB1/r1] B2 T9 build', '[AB1-T1] build', '[AB1] build', '[FIX7/r2] fix']) quiet(launch(w, { description }), description);
  recorded(launch(w, { description: '[AB1-T] build' }), 'task-row');
});

test('task-row: the item is the folder of the first path of the brief that is there', () => {
  const w = world();
  ledger(w, taskRow('T1'));
  const other = path.join(w.items, 'items-resolved', '124 - Old work item');
  write(path.join(other, 'metrics', 'ledger.jsonl'), `${taskRow('OTHER')}\n`);
  // a shorter name that begins the same: its ledger lacks the row
  fs.mkdirSync(path.join(w.items, '123 - Test'), { recursive: true });
  const back = w.item.replaceAll('/', '\\');
  const forward = w.item.replaceAll('\\', '/');
  for (const prompt of [`Read \`${back}\\STATUS.md\` first`, `Read ${forward}.`, `${forward}/use1/a plan.md and then ${other}`, `${path.join(w.items, '999 - Gone')} is gone; use ${w.item}`]) {
    quiet(launch(w, { prompt }), prompt);
  }
  recorded(launch(w, { prompt: `Work in \`${other}\`, not in ${w.item}` }), 'task-row', 'the first item named decides');
  recorded(launch(w, { prompt: `Work in ${path.join(w.items, '123 - Test')}/audits` }), 'task-row', 'the folder that is named');
});

test('task-row: only a worker with a task tag is asked, and a rule set to enforce denies with the way out', () => {
  const w = world({ guards: enforced('task-row') });
  for (const type of ['web-researcher', 'Explore', 'general-purpose', undefined]) quiet(launch(w, { type: type ?? null }), `${type}`);
  for (const description of ['build it', 'build [T1]', '[] build']) quiet(launch(w, { description }), description);
  for (const type of AUDITORS) assert.ok(!launch(w, { type }).said.some((s) => s.startsWith('task-row')), type);
  const r = launch(w);
  assert.equal(r.out?.permissionDecision, 'deny', r.stdout);
  assert.match(r.out.permissionDecisionReason, /T1.*Recover: .*ledger\.mjs/);
  // the ledger refuses a second row of a task that has one with no minutes, unless it says it is a late one
  assert.match(r.out.permissionDecisionReason, /backfilled=yes/);
  assert.deepEqual(r.said, ['task-row deny']);
});

// A world where the task has its row in the ledger, so only the rule of the challenge can speak.
function risky(detail, options) {
  const w = world(options);
  ledger(w, taskRow('T1'), taskRow('AB1-T4'), taskRow('AB1'));
  if (detail !== null) board(w, ['T1 Move the rows', detail]);
  return w;
}

test('challenge: a risk item with one of the four words and no record is recorded', () => {
  for (const words of ['irreversible', 'a MIGRATION of rows', 'the Enforce Switch', 'publishing, then more']) {
    const r = launch(risky(`worker; risk high: ${words}; est 9 min`));
    recorded(r, 'challenge', words);
    assert.match(r.log[0].reason, /T1.*missing/);
  }
  for (const detail of ['risk high: a hook of every launch; migration later', 'risk high: many migrations', 'risk normal: publishing', 'irreversible; est 9 min']) {
    quiet(launch(risky(detail)), detail);
  }
});

test('challenge: the last verdict of the record decides', () => {
  const detail = 'risk high: migration';
  const judged = (text) => {
    const w = risky(detail);
    record(w, 'T1-decision-challenge.md', text);
    return launch(w);
  };
  for (const text of ['## Verdict: PROCEED', 'Verdict: REDESIGN\r\n\r\n**Verdict: PROCEED**, cycle 2', 'verdict PROCEED\r\nThe HOLD of cycle 1 is closed.']) quiet(judged(text), text);
  for (const text of ['Verdict: PROCEED\r\nVerdict: HOLD', '## Verdict: REDESIGN', 'PROCEED', '## Verdict\r\nnone yet', '']) {
    const r = judged(text);
    recorded(r, 'challenge', JSON.stringify(text));
    assert.match(r.log[0].reason, /PROCEED/);
  }
});

test('challenge: the record the Detail names stands for the default one', () => {
  for (const named of ['challenge: audits/other.md', '`challenge: audits/other.md`', 'challenge: `audits/other.md`']) {
    const w = risky(`risk high: publishing; ${named}; est 9 min`);
    record(w, 'T1-decision-challenge.md', 'Verdict: PROCEED');
    recorded(launch(w), 'challenge', `${named}: the named record is missing`);
    record(w, 'other.md', 'Verdict: PROCEED');
    quiet(launch(w), named);
  }
});

test('challenge: the row is the one of a plan the brief names, else of the board, by the tag, its last part or a word after it', () => {
  const risk = 'risk high: irreversible';
  const w = risky(null);
  ledger(w, taskRow('AB1-T4'), taskRow('AB1-T7'), taskRow('AB1-T9'));
  const plan = write(inItem(w, 'use1/ab1 b2 plan.md'), table(['T4 Rules of a launch', risk], ['T7 Command cases', 'risk high: a hook']));
  const named = `Read \`${plan}\` in ${w.item}.`;
  recorded(launch(w, { description: '[AB1-T4] build', prompt: named }), 'challenge', 'the last part of the tag, in a named plan');
  quiet(launch(w, { description: '[AB1-T4] build', prompt: `Work in ${w.item}.` }), 'a plan the brief does not name');
  recorded(launch(w, { description: '[AB1/r1] B2 T4: build', prompt: named }), 'challenge', 'a word after the tag');
  recorded(launch(w, { description: '[AB1-T4] B2 T7 build', prompt: named }), 'challenge', 'the tag is tried before the word');

  board(w, ['**T4** Another', 'risk normal'], ['`AB1-T9` whole id', risk], ['T8 Of the board', risk]);
  recorded(launch(w, { description: '[AB1-T4] build', prompt: named }), 'challenge', 'a named plan has the row: the board is not asked');
  recorded(launch(w, { description: '[AB1-T9] build', prompt: named }), 'challenge', 'no named plan has the row: the board');
  quiet(launch(w, { description: '[AB1-T4] T8 build' }), 'a word is not looked for in the board');
  quiet(launch(w, { description: '[AB1-T7] T8 build', prompt: `${named} ${inItem(w, 'STATUS.md')}` }), 'the board named is still no plan');
});

const packet = (w, name = 'audits/T1-packet.md') => write(inItem(w, name), PACKET);
const audit = (w, options) => launch(w, { type: 'validator', description: '[T1] check the diff', ...options });

test('packet: an auditor whose brief names no packet is recorded', () => {
  for (const type of AUDITORS) {
    const r = audit(world(), { type });
    recorded(r, 'packet', type);
    assert.match(r.log[0].reason, /T1/);
  }
  const w = world();
  packet(w);
  write(inItem(w, 'audits/late.md'), `\r\n${PACKET}`);
  write(inItem(w, 'audits/notes.md'), 'notes about the # Audit packet');
  fs.mkdirSync(inItem(w, 'audits/folder.md'));
  for (const named of ['audits/T1-packet.md', inItem(w, 'audits/late.md'), inItem(w, 'audits/notes.md'), inItem(w, 'audits/folder.md'), inItem(w, 'audits/none.md')]) {
    recorded(audit(w, { prompt: `Audit ${named} of ${w.item}` }), 'packet', named);
  }
});

test('packet: a brief that names a packet file by its absolute path is quiet', () => {
  const w = world();
  const file = packet(w, 'audits/T1 packet r2.md');
  const bom = write(inItem(w, 'audits/bom.txt'), `\uFEFF${PACKET}`);
  const bare = write(inItem(w, 'audits/bare'), PACKET);
  const notes = write(inItem(w, 'audits/notes.md'), 'notes');
  const prompts = [
    `Packet: ${file.replaceAll('\\', '/')}.`, `Packet: \`${file.replaceAll('/', '\\')}\``, `Read ${notes} and then ${file} now`,
    `"${bom}"`, `the packet \`${bare}\` is here`,
  ];
  for (const prompt of prompts) quiet(audit(w, { prompt: `${prompt}\r\nItem: ${w.item}` }), prompt);
});

test('packet: a plan judge, a challenger, a worker and a researcher are never asked', () => {
  const w = world();
  ledger(w, taskRow('T1'));
  for (const description of ['[T1] judge the PLAN', '[T1] plan-judge r2', '[T1] Challenge the choice', '[T1] decision challenge']) {
    for (const type of AUDITORS) quiet(audit(w, { type, description }), `${type} ${description}`);
  }
  for (const type of ['worker', 'web-researcher', 'general-purpose']) quiet(launch(w, { type }), type);
  quiet(audit(w, { description: 'check the diff' }), 'no tag');
  for (const description of ['[T1] planning checks', '[T1] challenged rows']) recorded(audit(w, { description }), 'packet', description);
  // the verifier of what a plan judge found has a tag that ends in -judge
  quiet(audit(w, { type: 'finding-verifier', description: "[AB1-judge/r2] Verify the recheck's new findings" }));
  for (const description of ['[T1-judged] check', '[T1] check the T1-judge notes']) recorded(audit(w, { description }), 'packet', description);
});

test('packet: a packet outside the items counts, and a rule set to enforce denies with the way out', () => {
  const w = world({ guards: enforced('packet') });
  const outside = write(path.join(w.dir, 'scratch', 'p.md'), PACKET);
  quiet(audit(w, { prompt: `Item ${w.item}, packet ${outside}` }));
  const r = audit(w);
  assert.equal(r.out?.permissionDecision, 'deny', r.stdout);
  assert.match(r.out.permissionDecisionReason, /T1.*Recover: .*audit-packet\.mjs/);
  assert.deepEqual(r.said, ['packet deny']);
});

test('a challenge is not needed with a reason for none, or with no row of the task', () => {
  quiet(launch(risky('risk high: migration; challenge: none, the rows stay in place; est 9 min')));
  quiet(launch(risky('risk high: migration; `challenge: none, reversible`')));
  for (const none of ['challenge: none', 'challenge: none, ;', 'challenge: none,']) recorded(launch(risky(`risk high: migration; ${none}`)), 'challenge', none);
  quiet(launch(risky(null)), 'no board');
  const w = risky(null);
  board(w, ['T2 Another task', 'risk high: migration']);
  quiet(launch(w), 'no row of the task');
});

test('each finding is recorded once per session and tag', () => {
  const w = world();
  board(w, ['T1 Move', 'risk high: migration'], ['T2 Move', 'risk high: migration']);
  const session = 'one-session';
  assert.deepEqual(launch(w, { session }).said, ['task-row would-deny', 'challenge would-deny']);
  quiet(launch(w, { session }), 'the same tag again');
  assert.deepEqual(launch(w, { session, description: '[T1/r2] again' }).said, []);
  assert.deepEqual(launch(w, { session, description: '[T2] next' }).said, ['task-row would-deny', 'challenge would-deny']);
  recorded(audit(w, { session }), 'packet', 'another rule of the same tag');
  quiet(audit(w, { session, type: 'critic' }));
  assert.deepEqual(launch(w, { session: 'another' }).said, ['task-row would-deny', 'challenge would-deny']);
});

test('a brief that names no item is one info line for a judged agent and nothing for others', () => {
  const w = world({ guards: enforced('task-row', 'challenge') });
  const prompts = ['do it', `Work in ${path.join(w.items, '999 - Gone')}`, `Work in ${w.items}`, `Work in ${path.join(w.dir, 'elsewhere', ITEM)}`, `x${w.item}`];
  for (const prompt of prompts) info(launch(w, { prompt }), 'task-row', prompt);
  for (const value of [undefined, '', path.join(w.dir, 'no-such-root')]) info(launch(w, { env: { KAIZEN_ITEMS_ROOT: value } }), 'task-row', `root ${value}`);
  quiet(launch(w, { type: 'web-researcher', prompt: 'do it' }));
  quiet(launch(w, { description: 'no tag', prompt: 'do it' }));
  const file = write(path.join(w.dir, 'p.md'), PACKET);
  info(audit(w, { prompt: `packet ${file}` }), 'task-row', 'an auditor with its packet');
  assert.deepEqual(audit(w, { prompt: 'do it' }).said, ['task-row info', 'packet would-deny']);
});

test('an unreadable ledger, plan, record or packet is one info line and refuses nobody', () => {
  const guards = enforced('task-row', 'challenge', 'packet');
  const noLedger = world({ guards });
  fs.mkdirSync(inItem(noLedger, 'metrics/ledger.jsonl'));
  info(launch(noLedger), 'task-row', 'a folder where the ledger is');
  const torn = world({ guards });
  ledger(torn, '{"kind":"task","time":"2030-01-01T00:0');
  info(launch(torn), 'task-row', 'a task line cut short');

  const noPlan = world({ guards });
  ledger(noPlan, taskRow('T1'));
  fs.mkdirSync(inItem(noPlan, 'use1/plan.md'), { recursive: true });
  info(launch(noPlan, { prompt: `Read ${inItem(noPlan, 'use1/plan.md')}` }), 'challenge', 'a folder where the plan is');
  const noRecord = risky('risk high: migration', { guards });
  fs.mkdirSync(inItem(noRecord, 'audits/T1-decision-challenge.md'));
  info(launch(noRecord), 'challenge', 'a folder where the record is');

  const locked = world({ guards });
  const file = packet(locked);
  const refuse = `data:text/javascript,${encodeURIComponent(
    `import fs from 'node:fs'; const open = fs.openSync;
     fs.openSync = (f, ...rest) => { if (String(f).endsWith('T1-packet.md')) throw Object.assign(new Error('no'), { code: 'EACCES' }); return open(f, ...rest); };`,
  )}`;
  const r = audit(locked, { prompt: `Audit ${file} of ${locked.item}`, imports: [refuse] });
  info(r, 'packet', 'a packet that cannot be opened');
  assert.match(r.log[0].reason, /EACCES/);
});

test('a launch rule that denies holds back the note of the quota rule', () => {
  const blocking = world({ usage: null, guards: enforced('task-row') });
  const r = launch(blocking);
  assert.equal(r.out?.permissionDecision, 'deny', r.stdout);
  assert.equal(r.out.additionalContext, undefined);

  const logging = world({ usage: null });
  const noted = launch(logging);
  assert.match(noted.out?.additionalContext ?? '', /record\.mjs/);
  assert.equal(noted.out.permissionDecision, undefined);
  assert.deepEqual(noted.said, ['task-row would-deny', 'quota-stop info']);

  // a launch the quota rule stops is recorded by the rules of a launch too
  const full = world({ usage: 99, guards: { mode: 'enforce' } });
  const stopped = launch(full);
  assert.equal(stopped.out?.permissionDecision, 'deny', stopped.stdout);
  assert.match(stopped.out.permissionDecisionReason, /5-hour/);
  assert.deepEqual(stopped.said, ['task-row would-deny', 'quota-stop deny']);
});

test('the item, its plan and its packet are read on a network share', () => {
  const w = risky(null);
  write(inItem(w, 'use1/plan.md'), table(['T1 Move', 'risk high: migration']));
  packet(w);
  const env = { KAIZEN_ITEMS_ROOT: `${SHARE}/items` };
  const imports = [shareOf(w)];
  const item = `${SHARE}/items/${ITEM}`;
  for (const named of [item, item.replaceAll('/', '\\')]) {
    quiet(launch(w, { env, imports, prompt: `Work in ${named}.` }), named);
    recorded(launch(w, { env, imports, prompt: `Work in ${named}.`, description: '[T5] build' }), 'task-row', named);
    recorded(launch(w, { env, imports, prompt: `Read ${named}/use1/plan.md` }), 'challenge', named);
    quiet(audit(w, { env, imports, prompt: `Packet: ${named}/audits/T1-packet.md` }), named);
    recorded(audit(w, { env, imports, prompt: `Audit ${named}` }), 'packet', named);
  }
  write(path.join(w.dir, 'bare'), PACKET);
  quiet(audit(w, { env, imports, prompt: `Read ${SHARE}/bare first, item ${item}` }), 'no extension, ended by a space');
});

test('packet: a path on another host, a pipe or a device is never touched, and the quota rule still answers', () => {
  const w = world({ usage: 99, guards: enforced('quota-stop') });
  const trace = path.join(w.dir, 'touched.txt');
  // no share is reached by this test: a path that starts with two slashes is written down and answered as missing
  const watch = preload(`const own = fs.lstatSync;
    fs.lstatSync = (f, ...rest) => { if (!/^[\\\\/]{2}/.test(String(f))) return own(f, ...rest);
      fs.appendFileSync(${JSON.stringify(trace)}, f + '\\n'); throw Object.assign(new Error('no'), { code: 'ENOENT' }); };`);
  const named = [
    '//./pipe/x.md', '\\\\.\\pipe\\x.md', '\\\\?\\pipe\\x.md', // by the name of a device
    '//localhost/pipe/x.md', '\\\\127.0.0.1\\pipe\\x.md', '\\\\files.example\\share\\p.md', // by the name of a host
  ];
  for (const file of named) {
    denied(audit(w, { prompt: `Item: ${w.item}\r\nLog: ${file}`, imports: [watch] }), file);
    assert.ok(!fs.existsSync(trace), `${file} was touched`);
  }
  // a share whose name holds a space: the words up to the space name another share
  const env = { KAIZEN_ITEMS_ROOT: '//srv.test/my share/items' };
  audit(w, { env, prompt: 'Log: //srv.test/my share/p.md', imports: [watch] });
  const touched = fs.readFileSync(trace, 'utf8').split('\n').filter(Boolean);
  assert.deepEqual(touched.filter((f) => !f.startsWith('//srv.test/my share/')), []);
});

test('a ledger, plan, record or packet that is no regular file is not opened', () => {
  const w = risky('risk high: migration');
  record(w, 'T1-decision-challenge.md', 'Verdict: PROCEED');
  const plan = write(inItem(w, 'use1/plan.md'), table(['T1 Move', 'risk normal']));
  const file = packet(w);
  quiet(launch(w));
  const noLedger = launch(w, { imports: [notRegular('ledger.jsonl')] });
  info(noLedger, 'task-row');
  assert.match(noLedger.log[0].reason, /ENOTFILE/);
  info(launch(w, { imports: [notRegular('T1-decision-challenge.md')] }), 'challenge', 'the record');
  board(w, ['T2 Another', 'risk normal']);
  info(launch(w, { imports: [notRegular('plan.md')], prompt: `Read ${plan}` }), 'challenge', 'the plan');
  recorded(audit(w, { imports: [notRegular('T1-packet.md')], prompt: `Audit ${file}` }), 'packet');
});

test('a file that cannot be read never puts its path in the log, and a readable packet after it counts', () => {
  const w = risky('risk high: migration');
  const file = record(w, 'T1-decision-challenge.md', 'Verdict: PROCEED');
  info(launch(w, { imports: [failing('readFileSync', path.basename(file))] }), 'challenge', 'the record');
  const noRoot = launch(w, { imports: [failing('readdirSync', 'items/')] });
  assert.deepEqual(noRoot.said, ['task-row info', 'challenge info']);
  assert.match(noRoot.log[0].reason, /EACCES/);
  const first = write(inItem(w, 'audits/first.md'), PACKET);
  const imports = [failing('openSync', 'first.md')];
  info(audit(w, { imports, prompt: `Audit ${first}` }), 'packet');
  quiet(audit(w, { imports, prompt: `Audit ${first} and ${packet(w)}` }), 'the packet comes second');
});

test('an unreadable plan or board ends the rule before any other row, in a line with the rule, the tag and the code', () => {
  const w = world({ guards: enforced('challenge') });
  ledger(w, taskRow('AB1-T4'));
  const plan = inItem(w, 'use1/plan.md');
  fs.mkdirSync(plan, { recursive: true });
  const other = write(inItem(w, 'use1/other.md'), table(['T4 Another', 'risk high: migration']));
  board(w, ['T4 Another task', 'risk high: migration']);
  for (const prompt of [`Read ${plan}`, `Read ${plan} and ${other}`]) {
    const r = launch(w, { description: '[AB1-T4] build', prompt });
    info(r, 'challenge', prompt);
    assert.match(r.log[0].reason, /challenge.*AB1-T4.*ENOTFILE/);
  }
  fs.rmSync(inItem(w, 'STATUS.md'));
  fs.mkdirSync(inItem(w, 'STATUS.md'));
  const noBoard = launch(w, { description: '[AB1-T4] build' });
  info(noBoard, 'challenge', 'the board');
  assert.match(noBoard.log[0].reason, /AB1-T4.*ENOTFILE/);
  ledger(w, '{"kind":"task","time":"2030-01-01T00:0');
  assert.match(launch(w).log.map((l) => l.reason).join('\n'), /task-row.*T1.*DAMAGED_LINE/);
});

test('task-row: only a folder with the name of an item is the item', () => {
  const w = world();
  const good = path.join(w.items, '124 - Good');
  write(path.join(good, 'metrics', 'ledger.jsonl'), `${taskRow('T1')}\n`);
  fs.mkdirSync(path.join(w.items, '_tools', 'db'), { recursive: true });
  const loose = write(path.join(w.items, '125 - Loose notes.txt'), 'x');
  for (const before of [path.join(w.items, '_tools', 'db'), loose, `${w.item}s`, `${w.item}-old`]) {
    quiet(launch(w, { prompt: `See ${before} and work in ${good}` }), before);
  }
  quiet(launch(w, { prompt: `Work in ${good}`, env: { KAIZEN_ITEMS_ROOT: `${w.items}${path.sep}` } }), 'a root that ends in a slash');
  if (process.platform === 'win32') quiet(launch(w, { prompt: `Work in ${good.toUpperCase()}` }), 'any case on Windows');
});

test('task-row: a damaged line matters only when it may be the row', () => {
  const w = world();
  ledger(w, '{"kind":"close","time":"2030-01-01T00:0', taskRow('OTHER'));
  recorded(launch(w), 'task-row', 'a line of another kind');
  ledger(w, '<<<<<<< HEAD', taskRow('OTHER'));
  info(launch(w), 'task-row', 'a line that names no kind');
  ledger(w, '<<<<<<< HEAD', taskRow('T1'));
  quiet(launch(w), 'the row is there');
  ledger(w, JSON.stringify({ kind: 'task', time: '2030-01-01T00:00:00.000Z', task: 'T1', type: 'tool', estimate: { activeMs: 60_000, wallMs: null, tokens: null, costUsd: null } }));
  recorded(launch(w), 'task-row', 'an estimate with no wall minutes');
});

test('challenge: the first verdict word of the last verdict line decides, as a whole word in capitals', () => {
  const judged = (text) => {
    const w = risky('Risk High: migration');
    record(w, 'T1-decision-challenge.md', text);
    return launch(w);
  };
  quiet(judged('Verdict: PROCEED, the HOLD of cycle 1 is closed'));
  quiet(judged('Verdict: PROCEED\r\nThis verdict puts no work on hold'), 'a small-letter word is no verdict');
  for (const text of ['Verdict: PROCEED\r\nVerdict: REDESIGN', 'Verdict: HOLD, PROCEED after the fix', 'Verdict: HOLD\r\nThe verdict lets nobody proceed', 'Verdict: PROCEEDING']) {
    recorded(judged(text), 'challenge', text);
  }
});

test('challenge: the marks round an id do not hide it, and a heading takes its verdict from the line below', () => {
  for (const cell of ['T1: Move', 'T1. Move', '\u{1F195} T1 Move', '(T1) Move']) {
    const w = risky(null);
    board(w, [cell, 'risk high: migration']);
    recorded(launch(w), 'challenge', cell);
    record(w, 'T1-decision-challenge.md', '## Verdict\r\n\r\nPROCEED: every claim holds');
    quiet(launch(w), cell);
    record(w, 'T1-decision-challenge.md', 'Verdict: PROCEED\r\n## Verdict\r\nHOLD');
    recorded(launch(w), 'challenge', cell);
    record(w, 'T1-decision-challenge.md', 'The next part gives the verdict\r\nPROCEED is what the plan hopes for');
    recorded(launch(w), 'challenge', 'a line that is no heading');
  }
  // the words of a description are the ones after its tag: the round in the tag is no id
  const w = risky(null);
  const plan = write(inItem(w, 'use1/plan.md'), table(['r1 Round one', 'risk high: migration']));
  quiet(launch(w, { description: '[T1/r1] build', prompt: `Read ${plan}` }));
});

test('challenge: the whole tag comes before its last part, and the record carries the whole tag', () => {
  const w = risky(null);
  ledger(w, taskRow('AB1-T4'), taskRow('AB1-X-T4'));
  board(w, ['T4 Short', 'risk normal'], ['AB1-T4 Whole', 'risk high: migration']);
  recorded(launch(w, { description: '[AB1-T4] build' }), 'challenge');
  board(w, ['X-T4 Middle', 'risk normal'], ['T4 Short', 'risk high: migration']);
  recorded(launch(w, { description: '[AB1-X-T4] build' }), 'challenge', 'the part after the last hyphen');
  record(w, 'T4-decision-challenge.md', 'Verdict: PROCEED');
  recorded(launch(w, { description: '[AB1-T4] build' }), 'challenge', 'the record of another tag');
  record(w, 'AB1-T4-decision-challenge.md', 'Verdict: PROCEED');
  quiet(launch(w, { description: '[AB1-T4] build' }));
});

test('challenge: a named record may hold spaces, and one outside the item counts as missing', () => {
  const spaced = risky('risk high: migration; challenge: `audits/other one.md`');
  record(spaced, 'other one.md', 'Verdict: PROCEED');
  quiet(launch(spaced));
  for (const outside of ['../outside.md', `${SHARE}/outside.md`]) {
    const w = risky(`risk high: migration; challenge: ${outside}`);
    for (const dir of [w.items, w.dir]) write(path.join(dir, 'outside.md'), 'Verdict: PROCEED');
    const r = launch(w, { imports: [shareOf(w)] });
    recorded(r, 'challenge', outside);
    assert.match(r.log[0].reason, /missing/);
  }
});

test('challenge: a plan path runs to its first .md, and neither a longer name nor a way out of the item is a plan of it', () => {
  const w = risky(null);
  const rows = table(['T1 Move', 'risk high: migration']);
  const plan = write(inItem(w, 'use1/plan.md'), rows);
  recorded(launch(w, { prompt: `Read ${plan} and then STATUS.md` }), 'challenge');
  for (const longer of [`${plan}x`, `${plan}.bak`]) quiet(launch(w, { prompt: `Read ${longer}` }), longer);
  write(path.join(w.dir, 'outside.md'), rows);
  quiet(launch(w, { prompt: `Read ${w.item}/../../outside.md` }), 'out of the item');
  // the text after the item folder is searched only so far
  const trace = path.join(w.dir, 'looked.txt');
  const watch = preload(`const own = fs.lstatSync;
    fs.lstatSync = (f, ...rest) => { fs.appendFileSync(${JSON.stringify(trace)}, String(f).length + '\\n'); return own(f, ...rest); };`);
  quiet(launch(w, { prompt: `Read ${w.item}/${'a '.repeat(400)}.md`, imports: [watch] }));
  const longest = Math.max(...fs.readFileSync(trace, 'utf8').split('\n').map(Number));
  assert.ok(longest < w.item.length + 600, `looked at a path of ${longest} characters`);
});

test('each of the three rules records first in a guard set to block, and holds back the note once its own entry blocks', () => {
  const board1 = (w) => { board(w, ['T1 Move', 'risk high: migration']); return w; };
  const set = board1(world({ guards: { mode: 'enforce' } }));
  assert.deepEqual(launch(set).said, ['task-row would-deny', 'challenge would-deny']);
  recorded(audit(set), 'packet');

  const worker = board1(world({ usage: null, guards: enforced('challenge') }));
  ledger(worker, taskRow('T1'));
  const auditor = world({ usage: null, guards: enforced('packet') });
  for (const [r, recover] of [[launch(worker), /T1.*Recover: .*T1-decision-challenge\.md/], [audit(auditor), /Recover: .*audit-packet/]]) {
    denied(r, r.stdout);
    assert.match(r.out.permissionDecisionReason, recover);
    assert.equal(r.out.additionalContext, undefined);
  }
});

test('packet: a packet named by a .md or .txt file the prompt names counts, one step only', () => {
  const w = world();
  const file = packet(w);
  const named = (brief) => audit(w, { prompt: `Item ${w.item}. Read and follow \`${brief}\` (it names the packet).` });
  const own = inItem(w, 'audits/T1 audit brief.md');
  for (const brief of [own, path.join(w.dir, 'scratch', 'brief.txt')]) {
    write(brief, `Audit packet: \`${file}\`\r\n`);
    quiet(named(brief), brief);
  }
  recorded(named(write(inItem(w, 'audits/far.md'), `See \`${own}\`\r\n`)), 'packet', 'two steps away');
  recorded(named(write(inItem(w, 'audits/brief.json'), `\`${file}\``)), 'packet', 'no brief file');
  recorded(named(write(inItem(w, 'audits/long.md'), `${'x\r\n'.repeat(30_000)}\`${file}\``)), 'packet', 'past the first 64 KB');
});

test('packet: a sensitive file is not opened, a longer name is another file, and what cannot be looked at refuses nobody', () => {
  const w = world({ guards: enforced('packet') });
  const file = packet(w);
  const secret = write(path.join(w.dir, '.env'), PACKET);
  denied(audit(w, { prompt: `Never read ${secret}, item ${w.item}`, imports: [failing('openSync', '.env')] }), 'a sensitive file');
  // on Windows the same file has other names with a colon, which no list of sensitive names holds
  denied(audit(w, { prompt: `Never read ${secret}::$DATA, item ${w.item}`, imports: [failing('openSync', '.env::$DATA')] }), 'a stream of it');
  denied(audit(w, { prompt: `Read ${file}.bak` }), 'a longer name');
  info(audit(w, { prompt: `Item ${w.item}, packet ${file}`, imports: [failing('lstatSync', 'T1-packet.md')] }), 'packet', 'no access');
});

test('packet: each path is looked at once, and a prompt with over 200 of them is not judged', () => {
  const w = world({ guards: enforced('packet') });
  const prompt = (name) => [...Array.from({ length: 300 }, (_, i) => `C:/none/${name(i)}.md`), `Item ${w.item}`].join('\n');
  denied(audit(w, { prompt: prompt(() => 'same') }), 'one path, 300 times');
  const many = audit(w, { prompt: prompt((i) => i) });
  info(many, 'packet', '300 paths');
  assert.match(many.log[0].reason, /TOO_MANY_PATHS/);
});

test('packet: repeats count too, so a dense brief file under many names leaves the quota rule to answer', () => {
  const w = world({ usage: 99, guards: { mode: 'enforce' } });
  const trace = path.join(w.dir, 'looked.txt');
  // a path that starts with two slashes is written down and answered as missing: no share is reached
  const watch = preload(`const own = fs.lstatSync;
    fs.lstatSync = (f, ...rest) => { fs.appendFileSync(${JSON.stringify(trace)}, f + '\\n');
      if (/^[\\\\/]{2}/.test(String(f))) throw Object.assign(new Error('no'), { code: 'ENOENT' }); return own(f, ...rest); };`);
  const dense = (start) => start.repeat(Math.ceil(65_536 / start.length));
  const briefs = [
    ['64 KB of one start', dense('C:/.a ')],
    ['of another host, whose parts are searched and never looked at', dense('//srv.test/other/.a ')],
    ['under 5,000 parts a read, over it together', 'C:/a\r\n'.repeat(1000)],
  ];
  for (const [why, text] of briefs) {
    const brief = write(inItem(w, 'audits/dense.md'), text);
    // each name is another part, so under each one the file is read and searched again
    const names = Array.from({ length: 20 }, (_, i) => `\`${path.dirname(brief)}/${'./'.repeat(i)}dense.md\``);
    fs.rmSync(trace, { force: true });
    const r = audit(w, { prompt: `Item ${w.item}\r\n${names.join('\r\n')}`, imports: [watch] });
    denied(r, why);
    assert.match(r.out.permissionDecisionReason, /5-hour/);
    assert.deepEqual(r.said, ['packet info', 'quota-stop deny'], why);
    assert.match(r.log[0].reason, /TOO_MANY_PATHS/);
    // under 200 looks: it is the count of parts that ended the search, not the one of distinct paths
    const looked = fs.readFileSync(trace, 'utf8').split('\n').filter(Boolean).length;
    assert.ok(looked < 200, `${looked} looks`);
  }
});

test('a description that is no text leaves the quota rule to answer', () => {
  const w = world({ usage: 99, guards: enforced('quota-stop') });
  assert.deepEqual(audit(w, { description: { toString: null } }).said, ['quota-stop deny']);
});
