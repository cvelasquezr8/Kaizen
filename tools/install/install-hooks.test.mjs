// Runs the installer against throwaway Kaizen roots and targets; never touches a real profile. Covers guards, hook entries, hook timeouts and matchers, the judge tripwire and the doctor exit codes.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmp, sha, read, write, json, fakeRoot, sharedRoot, profile, cli, stamp, snap, SETTINGS, settingsText, yes, manifestOf, OTHER, commandsOf, makeStep, registerCleanup } from './install-fixture.mjs';

registerCleanup(after);
const step = makeStep((url) => import(url));

// ---- guards ----
const GUARD_MATCHER = {
  'danger-guard': 'Bash|PowerShell',
  'commit-guard': 'Bash|PowerShell',
  'install-gate': 'Bash|PowerShell',
  'codex-guard': 'Bash|PowerShell',
  'publish-guard': 'Bash|PowerShell',
  'sensitive-path-guard': 'Read|Write|Edit|NotebookEdit|Grep|Glob|Bash|PowerShell',
  'surface-guard': 'Write|Edit|MultiEdit|NotebookEdit',
};
const guardScript = (target, name) => `${target}/kaizen/hooks/${name}/${name}.mjs`;
// A search walks folders, on a slow share too, so sensitive-path-guard has twice the hook timeout of the other guards.
const guardTimeout = (name) => (name === 'sensitive-path-guard' ? 30 : 15);

test('install wires each guard with onFailure block, its hook timeout and its matcher, and writes guards.json (log mode, codex-guard and publish-guard enforce)', async () => {
  const root = sharedRoot();
  const { target } = profile();
  write(`${target}/settings.json`, settingsText(SETTINGS));
  const r = await step(root, yes(target), 0);
  assert.equal(r.code, 0, r.out + r.err);
  const s = json(`${target}/settings.json`);
  for (const [name, matcher] of Object.entries(GUARD_MATCHER)) {
    const groups = s.hooks.PreToolUse.filter((g) => g.hooks.some((h) => h.command.includes(`/hooks/${name}/`)));
    assert.equal(groups.length, 1, name);
    assert.deepEqual(groups[0], { matcher, hooks: [{ type: 'command', command: `node "${guardScript(target, name)}"`, timeout: guardTimeout(name), onFailure: 'block' }] }, name);
    assert.ok(manifestOf(target).hooks.some((h) => h.command === groups[0].hooks[0].command), name);
  }
  // guards.json is the shipped default as it is; a guard without an entry runs in log mode.
  const config = json(`${target}/kaizen/guards.json`);
  assert.deepEqual(config, json(`${root}/hooks/guards.default.json`));
  assert.deepEqual(config.allow, []);
  for (const n of Object.keys(GUARD_MATCHER)) assert.equal(config.guards[n]?.mode ?? 'log', n === 'codex-guard' || n === 'publish-guard' ? 'enforce' : 'log', n);
  assert.ok('kaizen/guards.json' in manifestOf(target).files);
  assert.ok(!fs.existsSync(`${target}/kaizen/private-terms.txt`), 'no clone terms file, nothing to copy');
});

test('a guards.json the owner edited is kept on rerun and on uninstall', async () => {
  const root = sharedRoot();
  const { target } = profile();
  assert.equal((await step(root, yes(target), 0)).code, 0);
  const edited = `${JSON.stringify({ guards: { 'danger-guard': { mode: 'enforce' } }, allow: [] }, null, 2)}\n`;
  write(`${target}/kaizen/guards.json`, edited);
  const again = await step(root, yes(target), 5);
  assert.match(again.out, /^keep owner-edited kaizen\/guards\.json$/m);
  assert.equal(read(`${target}/kaizen/guards.json`), edited);
  const r = await step(root, ['--target', target, '--uninstall', '--yes'], 6);
  assert.match(r.out, /^keep owner-edited kaizen\/guards\.json$/m);
  assert.equal(read(`${target}/kaizen/guards.json`), edited);
});

test('the clone private terms file is copied to the guard home, never printed, and uninstall removes it with guards.json and the guard entries', async () => {
  const root = fakeRoot({ doctor: 'real' });
  const { target } = profile();
  write(`${root}/checks/private-terms.local.txt`, '# fake terms\r\nfake-company\r\nfake-person\r\n');
  write(`${target}/settings.json`, settingsText(SETTINGS));
  const r = await step(root, yes(target), 0);
  assert.equal(r.code, 0, r.out + r.err);
  assert.doesNotMatch(r.out + r.err, /fake-company|fake-person/);
  assert.deepEqual(fs.readFileSync(`${target}/kaizen/private-terms.txt`), fs.readFileSync(`${root}/checks/private-terms.local.txt`));
  assert.equal(manifestOf(target).files['kaizen/private-terms.txt'], sha(fs.readFileSync(`${root}/checks/private-terms.local.txt`)));

  const u = await step(root, ['--target', target, '--uninstall', '--yes'], 5);
  assert.equal(u.code, 0, u.out + u.err);
  assert.doesNotMatch(u.out + u.err, /fake-company|fake-person/);
  for (const f of ['kaizen/private-terms.txt', 'kaizen/guards.json', 'kaizen/hooks', 'kaizen/manifest.json']) assert.ok(!fs.existsSync(`${target}/${f}`), f);
  assert.deepEqual(json(`${target}/settings.json`), SETTINGS);
});

test('an installed guard keeps its config, log and state in the folder it was installed into', async () => {
  const root = sharedRoot();
  const project = tmp();
  const target = `${project}/.claude`;
  const fakeHome = tmp();
  assert.equal((await step(root, yes(target), 0)).code, 0);
  const env = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome };
  delete env.KAIZEN_GUARD_HOME;
  const input = JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's1', cwd: project, tool_name: 'Bash', tool_input: { command: 'git reset --hard' } });
  const r = spawnSync(process.execPath, [guardScript(target, 'danger-guard')], { input, env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  // reset-hard is an enforced rule in the shipped guards.json, so the log line says deny.
  assert.match(read(`${target}/kaizen/logs/guards.jsonl`), /"verdict":"deny"/);
  assert.ok(!fs.existsSync(`${fakeHome}/.claude`), 'the user profile is not touched');
});

test('a guards.json that exists and is not in the manifest is kept as it is, and uninstall leaves it', async () => {
  const root = sharedRoot();
  const { target } = profile();
  const mine = `${JSON.stringify({ guards: { 'danger-guard': { mode: 'enforce' } }, allow: [] })}\n`;
  write(`${target}/kaizen/guards.json`, mine);
  const r = await step(root, yes(target), 0);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /^keep existing kaizen\/guards\.json$/m);
  assert.equal(read(`${target}/kaizen/guards.json`), mine);
  assert.ok(!('kaizen/guards.json' in manifestOf(target).files));
  assert.ok(!fs.existsSync(`${target}/kaizen/backups`) || !fs.existsSync(`${target}/kaizen/backups/${stamp(0)}/kaizen/guards.json`));
  assert.equal((await step(root, ['--target', target, '--uninstall', '--yes'], 5)).code, 0);
  assert.equal(read(`${target}/kaizen/guards.json`), mine);
});

// ---- hook entries from a hand-built or unquoted registration ----
const countOf = (s, name) => commandsOf(s).filter((c) => new RegExp(`hooks[\\/]${name}[\\/]${name}\\.mjs`).test(c)).length;

test('a clone entry whose script path is not quoted is replaced like a quoted one, and restored byte for byte', async () => {
  const root = sharedRoot();
  const { target } = profile();
  const bare = { theme: 'dark', hooks: { PreToolUse: [{ matcher: 'Agent|Task|Bash', hooks: [{ type: 'command', command: 'node /srv/clone/hooks/memcheck-hook/memcheck-hook.mjs', timeout: 30 }] }], Stop: [{ hooks: [{ type: 'command', command: 'node.exe ..\\clone\\hooks\\task-close-check\\task-close-check.mjs' }] }] } };
  write(`${target}/settings.json`, settingsText(bare));
  const r = await step(root, yes(target), 0);
  assert.equal(r.code, 0, r.out + r.err);
  const s = json(`${target}/settings.json`);
  assert.equal(countOf(s, 'memcheck-hook'), 1);
  assert.equal(countOf(s, 'task-close-check'), 1);
  assert.ok(commandsOf(s).every((c) => !c.includes('/srv/clone') && !c.includes('..\clone')));
  assert.equal((await step(root, ['--target', target, '--uninstall', '--yes'], 5)).code, 0);
  assert.deepEqual(json(`${target}/settings.json`), bare);
});

// A profile with no earlier manifest whose settings.json already runs the installed guard scripts, with the owner's matcher.
const adopted = (target) => ({
  theme: 'dark',
  hooks: {
    PreToolUse: [
      { matcher: 'Write', hooks: [{ type: 'command', command: `node "${guardScript(target, 'danger-guard')}"`, timeout: 30 }] },
      OTHER,
      { matcher: 'Bash', hooks: [{ type: 'command', command: `node "${guardScript(target, 'commit-guard')}"`, timeout: 9, onFailure: 'continue' }] },
    ],
  },
});

// An install over an earlier one moves only the timeout of a guard entry to the snippet value; other hooks keep theirs.
test('a reinstall moves guard entries to the snippet timeout and prints hook update', async () => {
  const root = sharedRoot();
  const { target } = profile();
  write(`${target}/settings.json`, settingsText(SETTINGS));
  assert.equal((await step(root, yes(target), 0)).code, 0);
  const settingsFile = `${target}/settings.json`;
  const old = json(settingsFile);
  const groupsOf = (s) => s.hooks.PreToolUse.filter((g) => g.hooks.some((h) => h.onFailure === 'block'));
  assert.equal(groupsOf(old).length, Object.keys(GUARD_MATCHER).length);
  for (const g of groupsOf(old)) g.hooks[0].timeout = 5;
  old.hooks.PreToolUse.push({ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo owner', timeout: 7 }] });
  const log = old.hooks.InstructionsLoaded[0].hooks[0];
  log.timeout = 7;
  write(settingsFile, settingsText(old));

  const before = read(settingsFile);
  const plan = await step(root, ['--target', target, '--plan'], 1);
  assert.equal(plan.code, 0, plan.out + plan.err);
  const updates = plan.out.split('\n').filter((l) => l.startsWith('hook update '));
  assert.deepEqual(updates.sort(), Object.keys(GUARD_MATCHER).map((name) => `hook update PreToolUse node "${guardScript(target, name)}" timeout 5 -> ${guardTimeout(name)}`).sort());
  assert.equal(read(settingsFile), before, '--plan writes nothing');

  const applied = await step(root, yes(target), 2);
  assert.equal(applied.code, 0, applied.out + applied.err);
  assert.equal(applied.out.split('\n').filter((l) => l.startsWith('hook update ')).length, Object.keys(GUARD_MATCHER).length);
  const now = json(settingsFile);
  for (const name of Object.keys(GUARD_MATCHER)) {
    const groups = now.hooks.PreToolUse.filter((g) => g.hooks.some((h) => h.command.includes(`/hooks/${name}/`)));
    assert.deepEqual(groups, [{ matcher: GUARD_MATCHER[name], hooks: [{ type: 'command', command: `node "${guardScript(target, name)}"`, timeout: guardTimeout(name), onFailure: 'block' }] }], name);
  }
  assert.deepEqual(now.hooks.PreToolUse.at(-1), { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo owner', timeout: 7 }] });
  assert.equal(now.hooks.InstructionsLoaded[0].hooks[0].timeout, 7);

  const settled = read(settingsFile);
  const again = await step(root, yes(target), 3);
  assert.doesNotMatch(again.out, /^hook update /m);
  assert.equal(read(settingsFile), settled);
});

// ---- advisory hook timeouts (raise only) and matchers (additive) follow the snippet ----
const memcheckGroup = (s) => s.hooks.PreToolUse.find((g) => g.hooks.some((h) => h.command.includes('/hooks/memcheck-hook/')));
const updateLines = (out) => out.split('\n').filter((l) => l.startsWith('hook update '));

async function installed(mutate, fixture) {
  const root = sharedRoot(fixture);
  const { target } = profile();
  write(`${target}/settings.json`, settingsText(SETTINGS));
  assert.equal((await step(root, yes(target), 0)).code, 0);
  const file = `${target}/settings.json`;
  const s = json(file);
  mutate(s, target);
  write(file, settingsText(s));
  return { root, target, file };
}

test('a reinstall raises an advisory hook timeout that is below the snippet and prints hook update', async () => {
  const { root, target, file } = await installed((s) => { memcheckGroup(s).hooks[0].timeout = 30; });
  const command = `node "${guardScript(target, 'memcheck-hook')}"`;
  const plan = await step(root, ['--target', target, '--plan'], 1);
  assert.deepEqual(updateLines(plan.out), [`hook update PreToolUse ${command} timeout 30 -> 600`]);
  const applied = await step(root, yes(target), 2);
  assert.equal(applied.code, 0, applied.out + applied.err);
  assert.equal(memcheckGroup(json(file)).hooks[0].timeout, 600);
  const settled = read(file);
  const again = await step(root, yes(target), 3);
  assert.doesNotMatch(again.out, /^hook update /m);
  assert.equal(read(file), settled);
});

test('a reinstall sets a missing advisory hook timeout and keeps a higher one', async () => {
  const { root, target, file } = await installed((s) => {
    delete memcheckGroup(s).hooks[0].timeout;
    s.hooks.InstructionsLoaded[0].hooks[0].timeout = 99;
  });
  const command = `node "${guardScript(target, 'memcheck-hook')}"`;
  const applied = await step(root, yes(target), 1);
  assert.deepEqual(updateLines(applied.out), [`hook update PreToolUse ${command} timeout none -> 600`]);
  const now = json(file);
  assert.equal(memcheckGroup(now).hooks[0].timeout, 600);
  assert.equal(now.hooks.InstructionsLoaded[0].hooks[0].timeout, 99);
});

test('a hook reinstall adds the snippet matcher alternatives, keeps the owner extras and then changes nothing', async () => {
  const { root, target, file } = await installed((s) => { memcheckGroup(s).matcher = 'Agent|Task|Bash|MyTool'; });
  const command = `node "${guardScript(target, 'memcheck-hook')}"`;
  const plan = await step(root, ['--target', target, '--plan'], 1);
  assert.deepEqual(updateLines(plan.out), [`hook update PreToolUse ${command} matcher Agent|Task|Bash|MyTool -> Agent|Task|Bash|PowerShell|MyTool`]);
  const applied = await step(root, yes(target), 2);
  assert.equal(applied.code, 0, applied.out + applied.err);
  assert.equal(memcheckGroup(json(file)).matcher, 'Agent|Task|Bash|PowerShell|MyTool');
  const settled = read(file);
  const again = await step(root, yes(target), 3);
  assert.doesNotMatch(again.out, /^hook update /m);
  assert.equal(read(file), settled);
});

test('a hook matcher that already covers the snippet alternatives is left alone', async () => {
  const { root, target, file } = await installed((s) => { memcheckGroup(s).matcher = 'PowerShell|Bash|Task|Agent|Extra'; });
  const before = read(file);
  const applied = await step(root, yes(target), 1);
  assert.doesNotMatch(applied.out, /^hook update /m);
  assert.equal(read(file), before);
});

test('a group shared with a non-Kaizen hook keeps its matcher and the plan says so', async () => {
  const { root, target, file } = await installed((s) => {
    const g = memcheckGroup(s);
    g.matcher = 'Agent|Task|Bash';
    g.hooks.push({ type: 'command', command: 'echo owner', timeout: 7 });
  });
  const command = `node "${guardScript(target, 'memcheck-hook')}"`;
  const plan = await step(root, ['--target', target, '--plan'], 1);
  assert.deepEqual(updateLines(plan.out).filter((l) => l.includes(' matcher ')), []);
  assert.match(plan.out, new RegExp(`^hook matcher kept PreToolUse ${command.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: group shared with a non-Kaizen hook$`, 'm'));
  const applied = await step(root, yes(target), 2);
  assert.equal(applied.code, 0, applied.out + applied.err);
  const g = memcheckGroup(json(file));
  assert.equal(g.matcher, 'Agent|Task|Bash');
  assert.deepEqual(g.hooks.at(-1), { type: 'command', command: 'echo owner', timeout: 7 });
});

const kept = (command) => new RegExp(`^hook matcher kept PreToolUse ${command.replace(/[.*+?^${}()|[\]\\]/g, (c) => `\\${c}`)}: not a plain tool list$`, 'm');

test('a hook matcher that is a wildcard, omitted or empty is kept byte for byte and silently', async () => {
  for (const matcher of ['*', '', undefined]) {
    const { root, target, file } = await installed((s) => { const g = memcheckGroup(s); if (matcher === undefined) delete g.matcher; else g.matcher = matcher; });
    const before = read(file);
    const applied = await step(root, yes(target), 1);
    assert.equal(applied.code, 0, applied.out + applied.err);
    assert.doesNotMatch(applied.out, /^hook (update [^\n]* matcher |matcher kept)/m, String(matcher));
    assert.equal(read(file), before, String(matcher));
  }
});

test('a hook matcher with regex syntax or commas is kept byte for byte with a note', async () => {
  for (const matcher of ['(Agent|Task)|Bash', 'Agent,Task,Bash', 'Agent|Task|Bash.*']) {
    const { root, target, file } = await installed((s) => { memcheckGroup(s).matcher = matcher; });
    const command = `node "${guardScript(target, 'memcheck-hook')}"`;
    const before = read(file);
    const applied = await step(root, yes(target), 1);
    assert.equal(applied.code, 0, applied.out + applied.err);
    assert.match(applied.out, kept(command), matcher);
    assert.doesNotMatch(applied.out, /^hook update [^\n]* matcher /m, matcher);
    assert.equal(read(file), before, matcher);
  }
});

test('a hook guard group keeps its exact matcher and its block settings, and still follows the snippet timeout', async () => {
  const isDanger = (x) => x.hooks.some((h) => h.command.includes('/hooks/danger-guard/'));
  const { root, target, file } = await installed((s) => { const g = s.hooks.PreToolUse.find(isDanger); g.matcher = 'Bash'; g.hooks[0].timeout = 90; });
  const applied = await step(root, yes(target), 1);
  assert.match(applied.out, /^hook update PreToolUse [^\n]*danger-guard[^\n]* timeout 90 -> 15$/m);
  assert.match(applied.out, /^hook matcher kept PreToolUse [^\n]*danger-guard[^\n]*: group holds a guard$/m);
  const g = json(file).hooks.PreToolUse.find(isDanger);
  assert.equal(g.matcher, 'Bash');
  assert.equal(g.hooks[0].onFailure, 'block');
  assert.equal(g.hooks[0].timeout, 15);
});

test('a hook group that holds a guard and memcheck-hook is not widened, the doctor passes and the exit code is 0', async () => {
  const isDanger = (x) => x.hooks.some((h) => h.command.includes('/hooks/danger-guard/'));
  const { root, target, file } = await installed((s) => {
    const memcheck = memcheckGroup(s);
    s.hooks.PreToolUse.splice(s.hooks.PreToolUse.indexOf(memcheck), 1);
    memcheck.hooks[0].timeout = 30;
    s.hooks.PreToolUse.find(isDanger).hooks.push(memcheck.hooks[0]);
  }, { doctor: 'real' });
  const applied = await step(root, yes(target), 1);
  assert.equal(applied.code, 0, applied.out + applied.err);
  assert.match(applied.out, /^hook update PreToolUse [^\n]*memcheck-hook[^\n]* timeout 30 -> 600$/m);
  assert.doesNotMatch(applied.out, /^hook update [^\n]* matcher /m);
  const g = json(file).hooks.PreToolUse.find(isDanger);
  assert.equal(g.matcher, 'Bash|PowerShell');
  assert.equal(g.hooks.find((h) => h.command.includes('/hooks/memcheck-hook/')).timeout, 600);
  const settled = read(file);
  assert.equal((await step(root, yes(target), 2)).code, 0);
  assert.equal(read(file), settled);
});

test('a hook command the owner registered on another event does not make its group widenable', async () => {
  const { root, target, file } = await installed((s) => {
    const failure = s.hooks.PostToolUseFailure[0];
    failure.matcher = 'Agent|Task';
    failure.hooks.push({ type: 'command', command: s.hooks.PostToolUse[0].hooks[0].command, asyncRewake: true, timeout: 14400 });
  });
  const before = json(file).hooks.PostToolUseFailure[0];
  const applied = await step(root, yes(target), 1);
  assert.equal(applied.code, 0, applied.out + applied.err);
  assert.match(applied.out, /^hook matcher kept PostToolUseFailure [^\n]*memcheck-release[^\n]*: group shared with a non-Kaizen hook$/m);
  assert.deepEqual(json(file).hooks.PostToolUseFailure[0], before);
});

test('a hook shared group prints no note when nothing would be added, or when its matcher is omitted', async () => {
  for (const matcher of ['PowerShell|Bash|Task|Agent|Extra', undefined]) {
    const { root, target, file } = await installed((s) => {
      const g = memcheckGroup(s);
      if (matcher === undefined) delete g.matcher; else g.matcher = matcher;
      g.hooks.push({ type: 'command', command: 'echo owner', timeout: 7 });
    });
    const before = read(file);
    const applied = await step(root, yes(target), 1);
    assert.doesNotMatch(applied.out, /^hook matcher kept/m, String(matcher));
    assert.equal(read(file), before, String(matcher));
  }
});

test('a non-Kaizen hook is never touched by hook updates', async () => {
  const { root, target, file } = await installed((s) => {
    memcheckGroup(s).hooks[0].timeout = 30;
    s.hooks.PreToolUse.push({ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo owner', timeout: 1 }] });
  });
  const applied = await step(root, yes(target), 1);
  assert.equal(applied.code, 0, applied.out + applied.err);
  assert.deepEqual(json(file).hooks.PreToolUse.at(-1), { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo owner', timeout: 1 }] });
});

test('with no earlier manifest an entry that already runs a wanted command is replaced by the snippet entry and recorded', async () => {
  const root = sharedRoot();
  const { target } = profile();
  const mine = adopted(target);
  write(`${target}/settings.json`, settingsText(mine));
  const r = await step(root, yes(target), 0);
  assert.equal(r.code, 0, r.out + r.err);
  const s = json(`${target}/settings.json`);
  for (const name of ['danger-guard', 'commit-guard']) {
    const groups = s.hooks.PreToolUse.filter((g) => g.hooks.some((h) => h.command.includes(`/hooks/${name}/`)));
    assert.equal(groups.length, 1, name);
    assert.deepEqual(groups[0], { matcher: GUARD_MATCHER[name], hooks: [{ type: 'command', command: `node "${guardScript(target, name)}"`, timeout: 15, onFailure: 'block' }] }, name);
  }
  assert.deepEqual(s.hooks.PreToolUse.find((g) => g.matcher === 'Edit'), OTHER);
  const recorded = manifestOf(target).replaced;
  assert.deepEqual(recorded.map((x) => [x.event, x.at]).sort(), [['PreToolUse', 0], ['PreToolUse', 2]]);
  assert.deepEqual(recorded.find((x) => x.at === 0).group, { matcher: 'Write', hooks: [mine.hooks.PreToolUse[0].hooks[0]] });

  // A rerun with the manifest in place writes nothing.
  const before = snap(target, true);
  const again = await step(root, yes(target), 5);
  assert.doesNotMatch(again.out, /^(write|replace|backup|remove|hook add) /m);
  assert.deepEqual(snap(target, true), before);

  assert.equal((await step(root, ['--target', target, '--uninstall', '--yes'], 6)).code, 0);
  assert.deepEqual(json(`${target}/settings.json`), mine);
});

// ---- judge rules and tripwire ----
const TRIPWIRE = 'judge-tripwire';

test('install wires the tripwire on SubagentStop with a 60 s timeout, no matcher and no onFailure, and creates no judge store', async () => {
  const root = sharedRoot();
  const { home, target } = profile();
  write(`${target}/settings.json`, settingsText(SETTINGS));
  const r = await step(root, yes(target), 0);
  assert.equal(r.code, 0, r.out + r.err);
  const s = json(`${target}/settings.json`);
  assert.deepEqual(s.hooks.SubagentStop, [
    { hooks: [{ type: 'command', command: `node "${guardScript(target, TRIPWIRE)}"`, timeout: 60 }] },
    { matcher: 'worker', hooks: [{ type: 'command', command: `node "${guardScript(target, 'worker-report')}"`, timeout: 60 }] },
  ]);
  assert.ok(manifestOf(target).hooks.some((h) => h.event === 'SubagentStop' && h.command === s.hooks.SubagentStop[0].hooks[0].command));
  assert.ok(!('judge-tripwire' in json(`${target}/kaizen/guards.json`).guards), 'an advisory hook has no mode');
  assert.ok(!('judge' in json(`${target}/kaizen/guards.json`).guards), 'the judge rules have no mode entry: they deny in every mode');
  for (const f of ['.kaizen', '.claude/judge.json', '.claude/kaizen/judge.json', '.claude/kaizen/judge', '.claude/kaizen/runs', '.claude/kaizen/scores']) assert.ok(!fs.existsSync(`${home}/${f}`), f);
});

test('the installed tripwire and install gate run from the installed layout', async () => {
  const root = sharedRoot();
  const project = tmp();
  const target = `${project}/.claude`;
  const store = tmp();
  assert.equal((await step(root, yes(target), 0)).code, 0);
  const env = { ...process.env, KAIZEN_JUDGE_HOME: store };
  delete env.KAIZEN_GUARD_HOME;
  const hook = spawnSync(process.execPath, [guardScript(target, TRIPWIRE)], { input: JSON.stringify({ hook_event_name: 'SubagentStop', session_id: 's1', cwd: project, agent_id: 'a1', agent_type: 'worker', agent_transcript_path: `${project}/missing.jsonl` }), env, encoding: 'utf8' });
  assert.equal(hook.status, 0, hook.stderr);
  assert.equal(json(`${store}/runs/a1.json`).verdict, 'could-not-check');
  const gate = spawnSync(process.execPath, [guardScript(target, 'install-gate')], { input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's1', cwd: project, tool_name: 'Bash', tool_input: { command: 'echo hi' } }), env, encoding: 'utf8' });
  assert.equal(gate.status, 0, gate.stderr);
  assert.equal(gate.stdout, '');
});

test('uninstall removes the tripwire entry and leaves a judge store folder exactly as it was', async () => {
  const root = sharedRoot();
  const { home, target } = profile();
  write(`${home}/.kaizen/judge.json`, '{"root":"0123456789abcdef0123456789abcdef"}');
  write(`${home}/.kaizen/runs/a1.json`, '{"verdict":"clean"}');
  write(`${home}/.kaizen/scores/item.md`, 'score\r\n');
  write(`${target}/settings.json`, settingsText(SETTINGS));
  const before = snap(`${home}/.kaizen`, true);
  assert.equal((await step(root, yes(target), 0)).code, 0);
  assert.deepEqual(snap(`${home}/.kaizen`, true), before);
  const u = await step(root, ['--target', target, '--uninstall', '--yes'], 5);
  assert.equal(u.code, 0, u.out + u.err);
  assert.match(u.out, /^remove hook SubagentStop \* node .*judge-tripwire/m);
  assert.deepEqual(snap(`${home}/.kaizen`, true), before);
  assert.deepEqual(json(`${target}/settings.json`), SETTINGS);
  for (const f of ['kaizen/hooks/judge-tripwire', 'kaizen/tools/judge', 'kaizen/hooks/install-gate']) assert.ok(!fs.existsSync(`${target}/${f}`), f);
});

// ---- doctor exit 4 (only liveness or start-context failed) ----
test('a doctor that exits 4 leaves the install at exit 0 with the doctor lines printed and nothing rolled back', () => {
  const root = fakeRoot();
  write(`${root}/checks/doctor.mjs`, "console.log('BROKEN liveness: stub'); process.exitCode = 4;\n");
  const { target } = profile();
  const r = cli(root, ['--target', target, '--yes']);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /^BROKEN liveness: stub$/m);
  assert.ok(fs.existsSync(`${target}/kaizen/manifest.json`), 'the installed files stay');
});

test('a doctor that exits 1 or 2 still fails the install', () => {
  for (const code of [1, 2]) {
    const root = fakeRoot();
    write(`${root}/checks/doctor.mjs`, `process.exitCode = ${code};\n`);
    assert.equal(cli(root, ['--target', profile().target, '--yes']).code, code);
  }
});

test('a fresh install of a Kaizen clone with no run evidence exits 0 although liveness fails', () => {
  const root = fakeRoot({ doctor: 'real' });
  const git = (...a) => spawnSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { stdio: 'ignore' });
  git('init', '-q'); git('add', '.'); git('commit', '-q', '-m', 'fixture');
  const { target } = profile();
  const r = cli(root, ['--target', target, '--yes']);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /^BROKEN liveness: /m, 'the doctor reports the dormant components');
});
