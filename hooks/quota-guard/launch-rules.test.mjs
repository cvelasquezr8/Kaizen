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

test('challenge: the row is the one of a plan the brief names, else of the board, by a word after the tag, the tag or its last part', () => {
  const risk = 'risk high: irreversible';
  const w = risky(null);
  ledger(w, taskRow('AB1-T4'), taskRow('AB1-T7'), taskRow('AB1-T9'));
  const plan = write(inItem(w, 'use1/ab1 b2 plan.md'), table(['T4 Rules of a launch', risk], ['T7 Command cases', 'risk high: a hook']));
  const named = `Read \`${plan}\` in ${w.item}.`;
  recorded(launch(w, { description: '[AB1-T4] build', prompt: named }), 'challenge', 'the last part of the tag, in a named plan');
  quiet(launch(w, { description: '[AB1-T4] build', prompt: `Work in ${w.item}.` }), 'a plan the brief does not name');
  recorded(launch(w, { description: '[AB1/r1] B2 T4: build', prompt: named }), 'challenge', 'a word after the tag');
  quiet(launch(w, { description: '[AB1-T4] B2 T7 build', prompt: named }), 'the word is tried before the tag');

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
