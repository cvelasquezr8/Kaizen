// Runs the installer against throwaway Kaizen roots and targets; never touches a real profile. Covers one regression test per finding.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { S, E, tmp, read, write, json, fakeRoot, sharedRoot, profile, cli, stamp, snap, SETTINGS, settingsText, yes, manifestOf, snippetHooks, tailOf, makeStep, registerCleanup } from './install-fixture.mjs';

registerCleanup(after);
const step = makeStep((url) => import(url));

// ---- correction batch: one regression test per finding ----
const HOOKS_SHAPE = 'settings.json hooks must be an object of arrays, stopped';

test('[F1a] an owner file that is not in the manifest is backed up even when its bytes match Kaizen, and uninstall restores it', async () => {
  const root = sharedRoot();
  const { target } = profile();
  write(`${target}/agents/worker.md`, read(`${root}/agents/worker.md`));
  const r = await step(root, yes(target), 0);
  assert.match(r.out, new RegExp(`^backup agents/worker\\.md -> kaizen/backups/${stamp(0)}/agents/worker\\.md$`, 'm'));
  assert.ok(manifestOf(target).backups.some((b) => b.path === 'agents/worker.md'));
  assert.equal((await step(root, ['--target', target, '--uninstall', '--yes'], 5)).code, 0);
  assert.ok(fs.existsSync(`${target}/agents/worker.md`), 'the owner file is back');
});

test('[F1b] the manifest records every snippet hook command, also one that was already in settings.json', async () => {
  const root = sharedRoot({ doctor: 'real' });
  const { target } = profile();
  const hooks = {};
  for (const h of snippetHooks(target)) (hooks[h.event] ??= []).push(h.group);
  write(`${target}/settings.json`, settingsText({ theme: 'dark', hooks }));
  assert.equal((await step(root, yes(target), 0)).code, 0);
  assert.deepEqual(manifestOf(target).hooks.map((h) => h.command).sort(), snippetHooks(target).map((h) => h.command).sort());
  assert.equal((await step(root, ['--target', target, '--uninstall', '--yes'], 5)).code, 0);
  // The entries were the owner's before the first install, so uninstall gives them back as they were.
  assert.deepEqual(json(`${target}/settings.json`), { theme: 'dark', hooks });
});

test('[F8] uninstall removes every hook entry whose script it removed, also in an owner group, and prints one line per entry', async () => {
  const root = sharedRoot();
  const { target } = profile();
  write(`${target}/settings.json`, settingsText(SETTINGS));
  assert.equal((await step(root, yes(target), 0)).code, 0);
  const pre = snippetHooks(target).find((h) => h.event === 'PreToolUse');
  const s = json(`${target}/settings.json`);
  s.hooks.PreToolUse.push({ matcher: 'Edit', hooks: [{ type: 'command', command: pre.command }] });
  write(`${target}/settings.json`, settingsText(s));
  const r = await step(root, ['--target', target, '--uninstall', '--yes'], 5);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /^remove hook PreToolUse Agent\|Task\|Bash\|PowerShell node /m);
  assert.match(r.out, /^remove hook PreToolUse Edit node /m);
  assert.match(r.out, /^remove hook PostToolUse Agent\|Task node /m);
  assert.match(r.out, /^remove hook Stop \* node /m);
  assert.deepEqual(json(`${target}/settings.json`), SETTINGS);
});

test('[F8] a hook entry whose script is kept because the owner edited it stays in settings.json', async () => {
  const root = sharedRoot();
  const { target } = profile();
  assert.equal((await step(root, yes(target), 0)).code, 0);
  write(`${target}/kaizen/hooks/memcheck-hook/memcheck-hook.mjs`, 'owner script\r\n');
  const r = await step(root, ['--target', target, '--uninstall', '--yes'], 5);
  assert.equal(r.code, 0, r.out + r.err);
  assert.doesNotMatch(r.out, /^remove hook PreToolUse .*memcheck-hook/m);
  assert.match(r.out, /^remove hook Stop /m);
  const s = json(`${target}/settings.json`);
  assert.deepEqual(Object.keys(s.hooks), ['PreToolUse']);
  assert.deepEqual(s.hooks.PreToolUse.flatMap((g) => g.hooks.map((h) => tailOf(h.command))), ['memcheck-hook'], 'the guards left with their scripts');
});

test('[F7] an upgrade removes a recorded hook that left the snippet, and its script when unchanged', async () => {
  const root = fakeRoot();
  const { target } = profile();
  write(`${target}/settings.json`, settingsText(SETTINGS));
  assert.equal((await step(root, yes(target), 0)).code, 0);
  const sn = json(`${root}/hooks/settings.snippet.json`);
  delete sn.hooks.Stop;
  write(`${root}/hooks/settings.snippet.json`, JSON.stringify(sn, null, 2));
  fs.rmSync(`${root}/hooks/task-close-check`, { recursive: true });
  const r = await step(root, yes(target), 5);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /^remove hook Stop \* node /m);
  assert.match(r.out, /^remove kaizen\/hooks\/task-close-check\/task-close-check\.mjs$/m);
  assert.deepEqual(json(`${target}/settings.json`).hooks.Stop, SETTINGS.hooks.Stop);
  assert.ok(!fs.existsSync(`${target}/kaizen/hooks/task-close-check`));
  assert.deepEqual(manifestOf(target).hooks.map((h) => h.event).sort(), ['InstructionsLoaded', 'PostToolUse', 'PostToolUse', 'PostToolUse', 'PostToolUseFailure', 'PreCompact', 'PreToolUse', 'PreToolUse', 'PreToolUse', 'PreToolUse', 'PreToolUse', 'PreToolUse', 'PreToolUse', 'PreToolUse', 'PreToolUse', 'PreToolUse', 'SessionEnd', 'SessionStart', 'SessionStart', 'SubagentStart', 'SubagentStop', 'SubagentStop', 'UserPromptSubmit', 'UserPromptSubmit']);
  assert.ok(fs.existsSync(`${target}/kaizen/backups/${stamp(5)}/settings.json`));
});

test('[F7] a hook that left the snippet stays when its script was edited by the owner', async () => {
  const root = fakeRoot();
  const { target } = profile();
  assert.equal((await step(root, yes(target), 0)).code, 0);
  write(`${target}/kaizen/hooks/task-close-check/task-close-check.mjs`, 'owner script\r\n');
  const sn = json(`${root}/hooks/settings.snippet.json`);
  delete sn.hooks.Stop;
  write(`${root}/hooks/settings.snippet.json`, JSON.stringify(sn, null, 2));
  fs.rmSync(`${root}/hooks/task-close-check`, { recursive: true });
  const r = await step(root, yes(target), 5);
  assert.match(r.out, /^keep owner-edited kaizen\/hooks\/task-close-check\/task-close-check\.mjs$/m);
  assert.doesNotMatch(r.out, /^remove hook .*task-close-check/m);
  assert.equal(json(`${target}/settings.json`).hooks.Stop.length, 1);
  assert.ok(manifestOf(target).hooks.some((h) => h.event === 'Stop'));
});

test('[F2] a link below the target stops install and plan before any write', () => {
  const root = sharedRoot();
  const { home, target } = profile();
  const outside = tmp();
  fs.mkdirSync(target);
  fs.symlinkSync(outside, `${target}/skills`, 'junction');
  const before = snap(home, true);
  for (const args of [['--yes'], ['--plan'], []]) {
    const r = cli(root, ['--target', target, ...args]);
    assert.equal(r.code, 1, r.out + r.err);
    assert.match(r.out, /^skills\/\S+ is a link, stopped$/m);
    assert.deepEqual(snap(home, true), before);
    assert.deepEqual(snap(outside), {});
  }
});

test('[F2] a link under an owned path stops uninstall and a link on the backups stops the restore, with no write', async () => {
  const root = sharedRoot();
  const { home, target } = profile();
  write(`${target}/skills/tdd/SKILL.md`, 'owner tdd\r\n');
  assert.equal((await step(root, yes(target), 0)).code, 0);
  fs.renameSync(`${target}/kaizen/backups`, `${target}/kaizen/backups-real`);
  fs.symlinkSync(`${target}/kaizen/backups-real`, `${target}/kaizen/backups`, 'junction');
  const before = snap(home, true);
  for (const args of [['--uninstall', '--yes'], ['--uninstall', '--plan']]) {
    const r = await step(root, ['--target', target, ...args], 5);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, / is a link, stopped$/m);
    assert.deepEqual(snap(home, true), before);
  }
  fs.rmdirSync(`${target}/kaizen/backups`);
  fs.renameSync(`${target}/kaizen/backups-real`, `${target}/kaizen/backups`);
  fs.renameSync(`${target}/agents`, `${target}/agents-real`);
  fs.symlinkSync(`${target}/agents-real`, `${target}/agents`, 'junction');
  const again = snap(home, true);
  const r = await step(root, ['--target', target, '--uninstall', '--yes'], 6);
  assert.equal(r.code, 1);
  assert.match(r.out, /^agents\/\S+ is a link, stopped$/m);
  assert.deepEqual(snap(home, true), again);
});

test('[F2] the target itself may be a link', async () => {
  const root = sharedRoot();
  const real = tmp();
  const link = `${tmp()}/.claude`;
  fs.symlinkSync(real, link, 'junction');
  const r = await step(root, yes(link), 0);
  assert.equal(r.code, 0, r.out + r.err);
  assert.ok(fs.existsSync(`${real}/CLAUDE.md`));
});

test('[F3][F9] install then uninstall brings CLAUDE.md and settings.json back exactly', async () => {
  const root = sharedRoot();
  const cases = [
    ['no trailing newline', 'mine', undefined, 'mine', { created: false, sep: '\n\n' }],
    ['existing block after blank lines', `notes\n\n${S}\nold\n${E}\n`, undefined, 'notes\n\n', { created: false, sep: '' }],
    ['empty file', '', undefined, '', { created: false, sep: '' }],
    ['crlf file', 'mine\r\n', undefined, 'mine\r\n', { created: false, sep: '\r\n' }],
    ['empty settings object', undefined, '{}\n', undefined, { created: true, sep: '' }],
  ];
  for (const [name, claude, settings, want, core] of cases) {
    const { target } = profile();
    if (claude !== undefined) write(`${target}/CLAUDE.md`, claude);
    if (settings !== undefined) write(`${target}/settings.json`, settings);
    assert.equal((await step(root, yes(target), 0)).code, 0, name);
    assert.deepEqual(manifestOf(target).core, core, name);
    assert.deepEqual(manifestOf(target).settings, { created: settings === undefined }, name);
    assert.equal((await step(root, ['--target', target, '--uninstall', '--yes'], 5)).code, 0, name);
    if (claude !== undefined) assert.equal(fs.readFileSync(`${target}/CLAUDE.md`, 'latin1'), want, name);
    else assert.ok(!fs.existsSync(`${target}/CLAUDE.md`), name);
    if (settings !== undefined) assert.equal(read(`${target}/settings.json`), settings, name);
  }
  // Files the install created are deleted when nothing else is left in them.
  const { target } = profile();
  await step(root, yes(target), 0);
  await step(root, ['--target', target, '--uninstall', '--yes'], 5);
  assert.ok(!fs.existsSync(`${target}/CLAUDE.md`) && !fs.existsSync(`${target}/settings.json`));
});

test('[F4] a path moved by the retire step is not removed again by the obsolete step', async () => {
  const root = fakeRoot();
  const { target } = profile();
  write(`${root}/agents/gentle-ai-explore.md`, 'shipped once\r\n');
  assert.equal((await step(root, yes(target), 0)).code, 0);
  fs.rmSync(`${root}/agents/gentle-ai-explore.md`);
  const r = await step(root, yes(target), 5);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.out.match(/^backup agents\/gentle-ai-explore\.md /gm).length, 1);
  assert.doesNotMatch(r.out, /^remove agents\/gentle-ai-explore\.md$/m);
  assert.ok(!fs.existsSync(`${target}/agents/gentle-ai-explore.md`));
  assert.equal(read(`${target}/kaizen/backups/${stamp(5)}/agents/gentle-ai-explore.md`), 'shipped once\r\n');
});

test('[F5] a second backup of the same path is not restored over the first', async () => {
  const root = sharedRoot();
  const { target } = profile();
  write(`${target}/skills/tdd/SKILL.md`, 'first owner\r\n');
  assert.equal((await step(root, yes(target), 0)).code, 0);
  const m = manifestOf(target);
  const second = `kaizen/backups/${stamp(1)}/skills/tdd/SKILL.md`;
  write(`${target}/${second}`, 'second\r\n');
  m.backups.push({ path: 'skills/tdd/SKILL.md', backup: second });
  write(`${target}/kaizen/manifest.json`, JSON.stringify(m, null, 2));
  const r = await step(root, ['--target', target, '--uninstall', '--yes'], 5);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /^restore skipped, skills\/tdd\/SKILL\.md in use$/m);
  assert.equal(read(`${target}/skills/tdd/SKILL.md`), 'first owner\r\n');
  assert.equal(read(`${target}/${second}`), 'second\r\n');
});

test('[F6] a file whose name only changes case is not removed as obsolete, and a rerun writes nothing', async () => {
  const root = fakeRoot();
  const { home, target } = profile();
  assert.equal((await step(root, yes(target), 0)).code, 0);
  fs.renameSync(`${root}/agents/worker.md`, `${root}/agents/Worker.md`);
  const r = await step(root, yes(target), 5);
  assert.equal(r.code, 0, r.out + r.err);
  assert.doesNotMatch(r.out, /^remove agents\/worker\.md$/m);
  assert.ok(fs.existsSync(`${target}/agents/Worker.md`));
  const keys = Object.keys(manifestOf(target).files);
  assert.ok(keys.includes('agents/Worker.md') && !keys.includes('agents/worker.md'));
  const before = snap(home, true);
  const again = await step(root, yes(target), 9);
  assert.doesNotMatch(again.out, /^(write|replace|backup|remove) /m);
  assert.deepEqual(snap(home, true), before);
});

test('[F10] an empty --target is a usage error', () => {
  const root = sharedRoot();
  for (const args of [['--target', '', '--yes'], ['--target', '', '--plan']]) {
    const r = cli(root, args);
    assert.equal(r.code, 2);
    assert.match(r.err, /^usage: /);
  }
});

test('[F11] a settings.json of the wrong shape stops install and uninstall with exit 1 and no write', async () => {
  const root = sharedRoot();
  const { home, target } = profile();
  assert.equal((await step(root, yes(target), 0)).code, 0);
  for (const bad of ['[]', '"text"', '{"hooks":[]}', '{"hooks":null}', '{"hooks":{"Stop":{}}}', '{"hooks":{"Stop":"x"}}']) {
    write(`${target}/settings.json`, bad);
    const before = snap(home, true);
    for (const args of [['--yes'], ['--plan'], ['--uninstall', '--yes']]) {
      const r = await step(root, ['--target', target, ...args], 5);
      assert.equal(r.code, 1, `${bad} ${args}`);
      assert.equal(r.out.trim(), HOOKS_SHAPE, `${bad} ${args}`);
      assert.deepEqual(snap(home, true), before);
    }
  }
});

test('[F12] a manifest of the wrong shape stops install and uninstall with exit 1 and no write', async () => {
  const root = sharedRoot();
  const { home, target } = profile();
  assert.equal((await step(root, yes(target), 0)).code, 0);
  const good = manifestOf(target);
  const bads = [
    (m) => { m.files = []; }, (m) => { m.files = null; }, (m) => { m.files['agents/worker.md'] = 'not a hash'; }, (m) => { m.files['agents/worker.md'] = 5; },
    (m) => { m.hooks = 'x'; }, (m) => { m.hooks = [{ event: 1, command: 'c' }]; }, (m) => { m.hooks = [{ event: 'Stop' }]; },
    (m) => { m.backups = [{ path: 'a' }]; }, (m) => { m.backups = {}; },
  ];
  for (const mutate of bads) {
    const m = structuredClone(good);
    mutate(m);
    write(`${target}/kaizen/manifest.json`, JSON.stringify(m, null, 2));
    const before = snap(home, true);
    for (const args of [['--yes'], ['--plan'], ['--uninstall', '--yes']]) {
      const r = await step(root, ['--target', target, ...args], 5);
      assert.equal(r.code, 1, `${mutate} ${args}`);
      assert.equal(r.out.trim(), 'manifest is invalid, stopped');
      assert.deepEqual(snap(home, true), before);
    }
  }
});

test('the doctor is skipped when the target is not a .claude folder', () => {
  const root = sharedRoot({ doctor: 'real' });
  const { home } = profile();
  const r = cli(root, ['--target', `${home}/custom`, '--yes']);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /^doctor skipped: target is not a \.claude folder$/m);
  assert.doesNotMatch(r.out, /^OK core: /m);
});
