// Runs the installer against throwaway Kaizen roots and targets; never touches a real profile. Covers the core block functions, the command line, fresh install, upgrade and uninstall.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { coreUpdate, coreStrip } from './install.mjs';
import { layerFor } from './deps.mjs';
import { behindLine } from '../../hooks/daily-start/behind.mjs';
import { REPO, S, E, BAD, tmp, sha, read, write, json, fakeRoot, sharedRoot, profile, cli, stamp, snap, without, ownedFiles, SKILL, SETTINGS, settingsText, makeStep, registerCleanup } from './install-fixture.mjs';

registerCleanup(after);
const step = makeStep((url) => import(url));
// A GIT_ variable of the caller would point the git this process runs at another repository.
for (const k of Object.keys(process.env)) if (/^GIT_/i.test(k)) delete process.env[k];

// ---- coreUpdate / coreStrip (pure) ----
const CORE = 'KAIZEN_ROOT=placeholder\r\nline two\r\n';

test('coreUpdate appends, refreshes, reports up to date and keeps the file line ending', () => {
  const a = coreUpdate('', CORE, '/k');
  assert.deepEqual(a, { status: 'appended', text: `${S}\r\nKAIZEN_ROOT=/k\r\nline two\r\n${E}\r\n`, sep: '' });
  assert.equal(coreUpdate(a.text, CORE, '/k').status, 'up to date');
  const lf = coreUpdate('mine\nmore', CORE, '/k');
  assert.equal(lf.text, `mine\nmore\n\n${S}\nKAIZEN_ROOT=/k\nline two\n${E}\n`);
  const r = coreUpdate(`top\r\n${S}\r\nold\r\n${E}\r\nbottom\r\n`, CORE, '/k');
  assert.deepEqual(r, { status: 'refreshed', text: `top\r\n${S}\r\nKAIZEN_ROOT=/k\r\nline two\r\n${E}\r\nbottom\r\n` });
});

test('coreUpdate rejects any marker layout other than one start line then one end line', () => {
  for (const bad of [`${S}\n${S}\n${E}\n`, `${S}\n`, `${E}\n${S}\n`, `${S}\n${E}\n${S}\n${E}\n`]) {
    assert.deepEqual(coreUpdate(bad, CORE, '/k'), { status: 'invalid', text: bad });
  }
  // A marker inside a longer line is plain text.
  assert.equal(coreUpdate(`see ${S} here\n`, CORE, '/k').status, 'appended');
});

test('coreUpdate is byte transparent for latin1 text and converts the root from utf8', () => {
  const owner = 'caf\xe9\r\n';
  const r = coreUpdate(owner, CORE, '/caf\xe9');
  assert.ok(r.text.startsWith(owner));
  assert.ok(r.text.includes(`KAIZEN_ROOT=${Buffer.from('/caf\xe9', 'utf8').toString('latin1')}`));
});

// The README bash block stays as the manual fallback, so both must produce the same file.
test('coreUpdate matches the README Core block byte for byte', () => {
  const readme = read(`${REPO}/README.md`).replace(/\r\n/g, '\n');
  const open = readme.indexOf('```bash\n', readme.indexOf('### 1. Core')) + 8;
  const block = readme.slice(open, readme.indexOf('\n```', open) + 1);
  const core = fs.readFileSync(`${REPO}/CORE.md`, 'latin1');
  const stale = coreUpdate('top\n', core, '/old').text.replace('line', 'LINE');
  for (const old of ['', 'mine\n', 'mine', 'mine\r\n', 'caf\xe9\n', stale, stale.replace(/\n/g, '\r\n'), `${S}\n${E}\n`]) {
    const dir = tmp();
    const file = `${dir}/CLAUDE.md`;
    fs.writeFileSync(file, Buffer.from(old, 'latin1'));
    spawnSync('bash', ['-c', `KAIZEN_ROOT="${REPO}"\nTARGET="${dir}"\nSTAMP=1\n${block}`], { encoding: 'utf8' });
    assert.deepEqual(fs.readFileSync(file), Buffer.from(coreUpdate(old, core, REPO).text, 'latin1'), JSON.stringify(old));
  }
});

test('coreStrip removes the block and the separator line the append added', () => {
  for (const owner of ['mine\r\n', 'mine', 'a\nb\n\n', '']) {
    const u = coreUpdate(owner, CORE, '/k');
    assert.deepEqual(coreStrip(u.text, u.sep), { status: 'removed', text: owner }, JSON.stringify(owner));
  }
  // Only the recorded separator goes, never a blank line that was the owner's.
  assert.equal(coreStrip(`notes\n\n${S}\nx\n${E}\n`, '').text, 'notes\n\n');
  assert.deepEqual(coreStrip('plain\n'), { status: 'absent', text: 'plain\n' });
  assert.equal(coreStrip(`${S}\n`).status, 'invalid');
});

// ---- command line ----
test('usage errors exit 2 with the usage line on stderr and write nothing', () => {
  const root = sharedRoot();
  const { home, target } = profile();
  for (const args of [['--bogus'], ['--target'], ['--target', '--yes'], ['--plan', '--yes'], ['stray'], ['--target', target, '--yes', '--plan']]) {
    const r = cli(root, args);
    assert.equal(r.code, 2, args.join(' '));
    assert.match(r.err, /^usage: node tools\/install\/install\.mjs/);
  }
  assert.deepEqual(snap(home), {});
});

test('without --yes the plan is printed, nothing is written and the exit code is 2', () => {
  const root = sharedRoot();
  const { home, target } = profile();
  const r = cli(root, ['--target', target]);
  assert.equal(r.code, 2);
  assert.match(r.out, /^core appended$/m);
  assert.match(r.out, /^write skills\/tdd\/SKILL\.md$/m);
  assert.match(r.out, /rerun with --yes to apply\s*$/);
  assert.deepEqual(snap(home), {});
});

test('--plan prints one line per action, writes nothing (no folder either) and exits 0', () => {
  const root = sharedRoot();
  const { home, target } = profile();
  const r = cli(root, ['--target', target, '--plan']);
  assert.equal(r.code, 0, r.err);
  for (const re of [/^core appended$/m, /^write agents\/worker\.md$/m, /^write kaizen\/hooks\/settings\.snippet\.json$/m, /^write kaizen\/tools\/memcheck\/memcheck\.mjs$/m,
    /^hook add PreToolUse node ".*\/\.claude\/kaizen\/hooks\/memcheck-hook\/memcheck-hook\.mjs"$/m, /^hook add Stop /m, /^write kaizen\/manifest\.json$/m]) assert.match(r.out, re);
  assert.doesNotMatch(r.out, /rerun with --yes/);
  assert.deepEqual(snap(home), {});

  // On an existing target too.
  write(`${target}/CLAUDE.md`, 'mine\r\n');
  write(`${target}/settings.json`, settingsText(SETTINGS));
  const before = snap(home, true);
  assert.equal(cli(root, ['--target', target, '--plan']).code, 0);
  assert.deepEqual(snap(home, true), before);
});

// ---- fresh install ----
test('fresh install writes every owned file, the manifest, the core block and the hooks, and keeps owner data', () => {
  const root = sharedRoot({ doctor: 'real' });
  const { home, target } = profile();
  write(`${target}/CLAUDE.md`, 'my notes\r\n');
  write(`${target}/settings.json`, settingsText(SETTINGS));
  write(`${target}/skills/mine/SKILL.md`, SKILL('mine'));

  const r = cli(root, ['--target', target, '--yes']);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /^OK core: /m, 'doctor output is printed');

  const owned = ownedFiles(root);
  for (const [rel, from] of Object.entries(owned)) assert.deepEqual(fs.readFileSync(`${target}/${rel}`), fs.readFileSync(from), rel);

  const m = json(`${target}/kaizen/manifest.json`);
  assert.deepEqual(Object.keys(m).sort(), ['backups', 'core', 'deny', 'env', 'files', 'hooks', 'installedAt', 'settings', 'version']);
  assert.equal(m.version, 'unknown');
  assert.ok(!Number.isNaN(Date.parse(m.installedAt)));
  assert.deepEqual(Object.keys(m.files), Object.keys(owned).sort());
  for (const [rel, h] of Object.entries(m.files)) assert.equal(h, sha(fs.readFileSync(owned[rel])), rel);
  assert.ok(!('CLAUDE.md' in m.files) && !('kaizen/manifest.json' in m.files));

  const claude = read(`${target}/CLAUDE.md`);
  assert.ok(claude.startsWith('my notes\r\n\r\n' + S + '\r\n'));
  assert.ok(claude.includes(`KAIZEN_ROOT=${root}\r\n`));
  assert.ok(claude.endsWith(`${E}\r\n`));

  const settings = json(`${target}/settings.json`);
  assert.equal(settings.theme, 'dark');
  assert.deepEqual(settings.hooks.Stop[0], SETTINGS.hooks.Stop[0]);
  assert.deepEqual(m.hooks.map((h) => h.event).sort(), ['InstructionsLoaded', 'PostToolUse', 'PostToolUse', 'PostToolUse', 'PostToolUseFailure', 'PreCompact', 'PreToolUse', 'PreToolUse', 'PreToolUse', 'PreToolUse', 'PreToolUse', 'PreToolUse', 'PreToolUse', 'PreToolUse', 'PreToolUse', 'PreToolUse', 'SessionEnd', 'SessionStart', 'SessionStart', 'Stop', 'Stop', 'SubagentStart', 'SubagentStop', 'SubagentStop', 'UserPromptSubmit', 'UserPromptSubmit']);
  for (const h of m.hooks) {
    assert.ok(h.command.includes(`${target}/kaizen/hooks/`) && !h.command.includes('<KAIZEN_HOME>'));
    assert.ok(settings.hooks[h.event].some((g) => g.hooks.some((x) => x.command === h.command)));
  }
  assert.equal(settings.hooks.Stop.length, 3);

  // The owner skill is untouched; the old CLAUDE.md and settings.json are backed up.
  assert.equal(read(`${target}/skills/mine/SKILL.md`), SKILL('mine'));
  const [b] = fs.readdirSync(`${target}/kaizen/backups`);
  assert.deepEqual(Object.keys(snap(`${target}/kaizen/backups/${b}`)).filter((k) => !k.endsWith('/')).sort(), ['CLAUDE.md', 'settings.json']);
  assert.equal(read(`${target}/kaizen/backups/${b}/CLAUDE.md`), 'my notes\r\n');
  assert.deepEqual(m.backups, []);
  assert.deepEqual(Object.keys(snap(home)).filter((k) => k.startsWith('.claude') === false), []);
});

test('install into a missing target creates it, with no backups', () => {
  const root = sharedRoot();
  const { target } = profile();
  const r = cli(root, ['--target', target, '--yes']);
  assert.equal(r.code, 0, r.out + r.err);
  assert.ok(!fs.existsSync(`${target}/kaizen/backups`));
  assert.ok(read(`${target}/CLAUDE.md`).startsWith(`${S}\r\n`));
  assert.deepEqual(Object.keys(json(`${target}/settings.json`)), ['hooks', 'env', 'permissions']);
});

test('worker profile target: a folder named .claude-worker gets the whole core, skips the doctor and runs no external tool', () => {
  const root = sharedRoot({ doctor: 'real' });
  const home = tmp();
  const target = `${home}/.claude-worker`;
  const r = cli(root, ['--target', target, '--yes']);
  assert.equal(r.code, 0, r.out + r.err);
  for (const rel of ['CLAUDE.md', 'skills/hub-worker/SKILL.md', 'agents/worker.md', 'kaizen/manifest.json']) assert.ok(fs.existsSync(`${target}/${rel}`), rel);
  assert.ok(read(`${target}/CLAUDE.md`).startsWith(`${S}\r\n`));
  const settings = json(`${target}/settings.json`);
  const m = json(`${target}/kaizen/manifest.json`);
  assert.ok(m.hooks.length > 0, 'the manifest records the hook entries');
  for (const h of m.hooks) {
    assert.ok(h.command.includes(`${target}/kaizen/hooks/`), h.command);
    assert.ok(settings.hooks[h.event].some((g) => g.hooks.some((x) => x.command === h.command)), `settings.json lacks ${h.event} ${h.command}`);
  }
  assert.match(r.out, /^doctor skipped: target is not a \.claude folder$/m);
  assert.doesNotMatch(r.out, /^OK core: /m, 'the doctor did not run');
  assert.doesNotMatch(r.out, /^(present|install|upgrade|configure|verify|unsupported|failed|manual|not attempted|unchecked) /m, 'no external tool line');
  // The external tools layer gets no runner for this target: its gate returns no layer, with or without a test context.
  assert.equal(layerFor(target, {}), null);
  assert.equal(layerFor(target, { NODE_TEST_CONTEXT: 'child-v8' }), null);
  assert.equal(layerFor(path.join(os.homedir(), '.claude-worker'), {}), null, 'the real worker profile folder gets no layer either');
  assert.deepEqual(Object.keys(snap(home)).filter((k) => !k.startsWith('.claude-worker')), [], 'nothing outside the target');
});

test('a settings.json with a byte order mark is read and kept', () => {
  const root = sharedRoot();
  const { target } = profile();
  write(`${target}/settings.json`, String.fromCharCode(0xfeff) + settingsText(SETTINGS));
  const r = cli(root, ['--target', target, '--yes']);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(json(`${target}/settings.json`).theme, 'dark');
});

test('a rerun makes no write at all: tree, bytes and mtimes are identical', async () => {
  const root = sharedRoot();
  const { home, target } = profile();
  write(`${target}/CLAUDE.md`, 'my notes\r\n');
  write(`${target}/settings.json`, settingsText(SETTINGS));
  assert.equal((await step(root, ['--target', target, '--yes'], 0)).code, 0);
  const before = snap(home, true);
  const r = await step(root, ['--target', target, '--yes'], 5);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /^core up to date$/m);
  assert.doesNotMatch(r.out, /^(write|replace|backup|remove) /m);
  assert.deepEqual(snap(home, true), before);
  assert.ok(!fs.existsSync(`${target}/kaizen/backups/${stamp(5)}`));
});

// ---- upgrade ----
test('upgrade replaces changed files, keeps owner-edited ones, drops files Kaizen removed and refreshes the core', async () => {
  const root = fakeRoot({ doctor: 'real' });
  write(`${root}/skills/zz-retired/SKILL.md`, SKILL('zz-retired'));
  const { target } = profile();
  assert.equal((await step(root, ['--target', target, '--yes'], 0)).code, 0);
  const first = json(`${target}/kaizen/manifest.json`);

  // The owner edits two files; Kaizen changes one of them, deletes another and adds a new one.
  write(`${target}/agents/validator.md`, 'owner version\r\n');
  write(`${target}/skills/tdd/SKILL.md`, read(`${target}/skills/tdd/SKILL.md`) + 'owner line\r\n');
  write(`${target}/agents/local-docs-explorer.md`, 'owner edit of a file Kaizen will delete\r\n');
  write(`${root}/skills/tdd/SKILL.md`, read(`${root}/skills/tdd/SKILL.md`) + 'kaizen line\r\n');
  write(`${root}/agents/worker.md`, read(`${root}/agents/worker.md`) + 'kaizen change\r\n');
  fs.rmSync(`${root}/agents/local-docs-explorer.md`);
  fs.rmSync(`${root}/skills/zz-retired`, { recursive: true });
  write(`${root}/agents/new-agent.md`, 'new\r\n');
  write(`${root}/CORE.md`, read(`${root}/CORE.md`) + 'extra core line\r\n');

  const r = await step(root, ['--target', target, '--yes'], 5);
  assert.equal(r.code, 1, 'the doctor reports the kept files as differing from Kaizen');
  assert.match(r.out, /^BROKEN agents: /m);
  for (const re of [/^keep owner-edited agents\/validator\.md$/m, /^keep owner-edited skills\/tdd\/SKILL\.md$/m, /^keep owner-edited agents\/local-docs-explorer\.md$/m,
    /^replace agents\/worker\.md$/m, /^write agents\/new-agent\.md$/m, /^remove skills\/zz-retired\/SKILL\.md$/m, /^core refreshed$/m, /^replace kaizen\/manifest\.json$/m]) assert.match(r.out, re);

  assert.equal(read(`${target}/agents/validator.md`), 'owner version\r\n');
  assert.ok(read(`${target}/skills/tdd/SKILL.md`).endsWith('owner line\r\n'));
  assert.ok(read(`${target}/agents/worker.md`).endsWith('kaizen change\r\n'));
  assert.equal(read(`${target}/agents/new-agent.md`), 'new\r\n');
  assert.ok(!fs.existsSync(`${target}/skills/zz-retired`), 'emptied skill folder is removed');
  assert.ok(read(`${target}/CLAUDE.md`).includes('extra core line'));
  assert.ok(fs.existsSync(`${target}/kaizen/backups/${stamp(5)}/CLAUDE.md`));

  const m = json(`${target}/kaizen/manifest.json`);
  assert.equal(m.files['agents/validator.md'], first.files['agents/validator.md'], 'owner-edited keeps the old hash');
  assert.equal(m.files['agents/worker.md'], sha(fs.readFileSync(`${root}/agents/worker.md`)));
  assert.equal(m.files['agents/new-agent.md'], sha('new\r\n'));
  assert.ok(!('skills/zz-retired/SKILL.md' in m.files) && !('agents/local-docs-explorer.md' in m.files));
  // The next run reports the kept file again and writes nothing else.
  const again = await step(root, ['--target', target, '--yes'], 9);
  assert.match(again.out, /^keep owner-edited agents\/validator\.md$/m);
  assert.doesNotMatch(again.out, /^(write|replace|backup|remove) /m);
});

test('an owner file with the same name as a Kaizen file is backed up before the first write', async () => {
  const root = sharedRoot();
  const { target } = profile();
  write(`${target}/skills/tdd/SKILL.md`, 'owner tdd\r\n');
  const r = await step(root, ['--target', target, '--yes'], 0);
  assert.match(r.out, new RegExp(`^backup skills/tdd/SKILL\\.md -> kaizen/backups/${stamp(0)}/skills/tdd/SKILL\\.md$`, 'm'));
  assert.equal(read(`${target}/kaizen/backups/${stamp(0)}/skills/tdd/SKILL.md`), 'owner tdd\r\n');
  assert.deepEqual(fs.readFileSync(`${target}/skills/tdd/SKILL.md`), fs.readFileSync(`${root}/skills/tdd/SKILL.md`));
  assert.deepEqual(json(`${target}/kaizen/manifest.json`).backups, [{ path: 'skills/tdd/SKILL.md', backup: `kaizen/backups/${stamp(0)}/skills/tdd/SKILL.md` }]);
});

test('a backup that already exists stops the run with exit 1 before any write', async () => {
  const root = sharedRoot();
  const { home, target } = profile();
  write(`${target}/CLAUDE.md`, 'mine\r\n');
  write(`${target}/kaizen/backups/${stamp(0)}/CLAUDE.md`, 'older backup\r\n');
  const before = snap(home, true);
  const r = await step(root, ['--target', target, '--yes'], 0);
  assert.equal(r.code, 1);
  assert.match(r.out, /already exists, stopped/);
  assert.deepEqual(snap(home, true), before);
});

test('bad core markers stop with exit 1 and write nothing, in plan and apply modes', () => {
  const root = sharedRoot();
  const { home, target } = profile();
  write(`${target}/CLAUDE.md`, `${S}\r\nlone start\r\n`);
  write(`${target}/settings.json`, settingsText(SETTINGS));
  const before = snap(home, true);
  for (const args of [['--yes'], ['--plan'], []]) {
    const r = cli(root, ['--target', target, ...args]);
    assert.equal(r.code, 1);
    assert.equal(r.out.trim(), BAD);
    assert.deepEqual(snap(home, true), before);
  }
});

test('an unreadable settings.json or manifest stops with exit 1 and writes nothing', () => {
  const root = sharedRoot();
  const { home, target } = profile();
  write(`${target}/settings.json`, '{ not json');
  const before = snap(home, true);
  assert.equal(cli(root, ['--target', target, '--yes']).code, 1);
  assert.deepEqual(snap(home, true), before);
  write(`${target}/settings.json`, '{}');
  write(`${target}/kaizen/manifest.json`, 'garbage');
  const again = snap(home, true);
  assert.equal(cli(root, ['--target', target, '--yes']).code, 1);
  assert.deepEqual(snap(home, true), again);
});

test('retired agents are moved to the backups and restored by uninstall', async () => {
  const root = sharedRoot();
  const { target } = profile();
  write(`${target}/agents/gentle-ai-explore.md`, 'old explore\r\n');
  write(`${target}/agents/qa-runner-haiku.md`, 'old qa\r\n');
  write(`${target}/agents/mine.md`, 'mine\r\n');
  const r = await step(root, ['--target', target, '--yes'], 0);
  assert.equal(r.code, 0, r.out + r.err);
  assert.ok(!fs.existsSync(`${target}/agents/gentle-ai-explore.md`) && !fs.existsSync(`${target}/agents/qa-runner-haiku.md`));
  assert.equal(read(`${target}/kaizen/backups/${stamp(0)}/agents/gentle-ai-explore.md`), 'old explore\r\n');
  assert.deepEqual(json(`${target}/kaizen/manifest.json`).backups.map((b) => b.path), ['agents/gentle-ai-explore.md', 'agents/qa-runner-haiku.md']);

  assert.equal((await step(root, ['--target', target, '--uninstall', '--yes'], 5)).code, 0);
  assert.equal(read(`${target}/agents/gentle-ai-explore.md`), 'old explore\r\n');
  assert.equal(read(`${target}/agents/qa-runner-haiku.md`), 'old qa\r\n');
  assert.equal(read(`${target}/agents/mine.md`), 'mine\r\n');
  assert.ok(!fs.existsSync(`${target}/agents/worker.md`));
});

// ---- uninstall ----
test('uninstall of a project-scope install leaves the project as before except the backups', async () => {
  const root = sharedRoot({ doctor: 'real' });
  const project = tmp();
  const target = `${project}/.claude`;
  write(`${project}/.kaizen/overrides.md`, 'project overrides\r\n');
  write(`${project}/src/app.js`, 'code\n');
  write(`${target}/CLAUDE.md`, '# mine\r\n');
  write(`${target}/settings.json`, settingsText(SETTINGS));
  write(`${target}/skills/mine/SKILL.md`, SKILL('mine'));
  write(`${target}/skills/tdd/SKILL.md`, 'owner tdd\r\n');
  write(`${target}/agents/gentle-ai-explore.md`, 'old explore\r\n');
  write(`${target}/agents/mine.md`, 'mine\r\n');
  const pre = snap(project);

  assert.equal((await step(root, ['--target', target, '--yes'], 0)).code, 0);
  assert.equal(read(`${project}/.kaizen/overrides.md`), 'project overrides\r\n');
  assert.equal((await step(root, ['--target', target, '--yes'], 2)).code, 0);
  assert.equal(read(`${project}/.kaizen/overrides.md`), 'project overrides\r\n');

  const plan = await step(root, ['--target', target, '--uninstall', '--plan'], 5);
  assert.equal(plan.code, 0, plan.out);
  assert.match(plan.out, /^remove skills\/tdd\/SKILL\.md$/m);
  assert.match(plan.out, /^core removed$/m);
  assert.match(plan.out, /^remove hook Stop \* /m);
  assert.match(plan.out, /^restore kaizen\/backups\/\S+\/skills\/tdd\/SKILL\.md -> skills\/tdd\/SKILL\.md$/m);
  assert.match(plan.out, /^remove kaizen\/manifest\.json$/m);
  const installed = snap(project, true);
  const dry = await step(root, ['--target', target, '--uninstall'], 5);
  assert.equal(dry.code, 2);
  assert.match(dry.out, /rerun with --yes to apply/);
  assert.deepEqual(snap(project, true), installed, 'plan and the missing --yes write nothing');

  const r = await step(root, ['--target', target, '--uninstall', '--yes'], 5);
  assert.equal(r.code, 0, r.out + r.err);

  // What remains: the pre-install tree, plus kaizen/backups/<stamp>/ holding exactly the backups of the install run
  // (CLAUDE.md, settings.json, the replaced owner skill, the retired agent) and of the uninstall run (CLAUDE.md, settings.json).
  const post = snap(project);
  assert.deepEqual(without(post, '.claude/kaizen'), pre);
  assert.deepEqual(Object.keys(post).filter((k) => k.startsWith('.claude/kaizen')).filter((k) => !k.endsWith('/')).sort(), [
    '.claude/kaizen/backups/20260101-000000/CLAUDE.md',
    '.claude/kaizen/backups/20260101-000000/agents/gentle-ai-explore.md',
    '.claude/kaizen/backups/20260101-000000/settings.json',
    '.claude/kaizen/backups/20260101-000000/skills/tdd/SKILL.md',
    '.claude/kaizen/backups/20260101-000005/CLAUDE.md',
    '.claude/kaizen/backups/20260101-000005/settings.json',
  ]);
  assert.ok(!fs.existsSync(`${target}/kaizen/manifest.json`));
});

test('uninstall of an install into an empty target leaves only the uninstall backups', async () => {
  const root = sharedRoot();
  const { target } = profile();
  assert.equal((await step(root, ['--target', target, '--yes'], 0)).code, 0);
  const r = await step(root, ['--target', target, '--uninstall', '--yes'], 5);
  assert.equal(r.code, 0, r.out + r.err);
  // Only the uninstall backups remain: CLAUDE.md and settings.json as the install left them.
  assert.deepEqual(Object.keys(snap(target)).filter((k) => !k.endsWith('/')).sort(), [`kaizen/backups/${stamp(5)}/CLAUDE.md`, `kaizen/backups/${stamp(5)}/settings.json`]);
  assert.ok(!fs.existsSync(`${target}/CLAUDE.md`) && !fs.existsSync(`${target}/settings.json`) && !fs.existsSync(`${target}/skills`) && !fs.existsSync(`${target}/agents`));
});

test('uninstall keeps owner-edited files and reports them, and needs the manifest', async () => {
  const root = sharedRoot();
  const { target } = profile();
  const none = await step(root, ['--target', target, '--uninstall', '--yes'], 0);
  assert.equal(none.code, 1);
  assert.equal(none.out.trim(), `no Kaizen manifest in ${target}, nothing to uninstall`);
  assert.ok(!fs.existsSync(target));

  assert.equal((await step(root, ['--target', target, '--yes'], 0)).code, 0);
  write(`${target}/agents/validator.md`, 'owner version\r\n');
  const r = await step(root, ['--target', target, '--uninstall', '--yes'], 5);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /^keep owner-edited agents\/validator\.md$/m);
  assert.equal(read(`${target}/agents/validator.md`), 'owner version\r\n');
  assert.ok(!fs.existsSync(`${target}/agents/worker.md`));
});

test('uninstall removes only the hooks the manifest recorded and reports a backup whose path is in use', async () => {
  const root = sharedRoot();
  const { target } = profile();
  write(`${target}/skills/tdd/SKILL.md`, 'owner tdd\r\n');
  assert.equal((await step(root, ['--target', target, '--yes'], 0)).code, 0);
  write(`${target}/skills/tdd/SKILL.md`, 'edited after install\r\n');
  const s = json(`${target}/settings.json`);
  s.hooks.Stop.push({ hooks: [{ type: 'command', command: 'echo later' }] });
  write(`${target}/settings.json`, settingsText(s));
  const r = await step(root, ['--target', target, '--uninstall', '--yes'], 5);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /^keep owner-edited skills\/tdd\/SKILL\.md$/m);
  assert.match(r.out, /^restore skipped, skills\/tdd\/SKILL\.md in use$/m);
  assert.equal(read(`${target}/skills/tdd/SKILL.md`), 'edited after install\r\n');
  assert.deepEqual(json(`${target}/settings.json`), { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo later' }] }] } });
});

// ---- git variables of the caller ----
// The environment with no GIT_ variable, and git in one folder under it.
const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
const git = (dir, ...args) => {
  const r = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', `core.hooksPath=${tmp()}`, ...args], { encoding: 'utf8', env: clean });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};

test('GIT_ variables of the caller do not point the install at another repository, and GIT_CONFIG ones stay', () => {
  const repo = (dir, message) => { git(dir, 'init', '-q'); git(dir, 'commit', '-q', '--allow-empty', '-m', message); return git(dir, 'rev-parse', 'HEAD'); };
  const root = fakeRoot();
  const other = tmp();
  const mine = repo(root, 'the clone the installer runs from');
  const theirs = repo(other, 'a made-up other repository');
  // What a session started from a git hook hands down, in the case git itself writes and in another one.
  for (const [dirName, treeName] of [['GIT_DIR', 'GIT_WORK_TREE'], ...(process.platform === 'win32' ? [['Git_Dir', 'git_work_tree']] : [])]) {
    const { target } = profile();
    const env = { ...clean, [dirName]: `${other}/.git`, [treeName]: other, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.abbrev', GIT_CONFIG_VALUE_0: '12' };
    const r = spawnSync(process.execPath, [`${root}/tools/install/install.mjs`, '--target', target, '--no-tools', '--yes'], { encoding: 'utf8', cwd: root, env });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const { version } = json(`${target}/kaizen/manifest.json`);
    assert.ok(!theirs.startsWith(version), `${dirName}: the manifest holds the commit of the other repository`);
    // Twelve characters: the configuration handed down through GIT_CONFIG_* still reached git.
    assert.equal(version, mine.slice(0, 12), dirName);
  }
});

// ---- a copy that is behind ----
test('main moved with a shipped file since the install: --yes runs again, the manifest holds the commit of main and the start line says nothing of the copy', () => {
  const root = fakeRoot();
  const { home, target } = profile();
  const save = () => { git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', 'change'); return git(root, 'rev-parse', '--short', 'main'); };
  const install = () => {
    const r = cli(root, ['--target', target, '--no-tools', '--yes']);
    assert.equal(r.code, 0, r.out + r.err);
    return json(`${target}/kaizen/manifest.json`).version;
  };
  // A limit no loaded machine reaches: the line is also empty when git is too slow.
  const behind = () => behindLine(root, { kaizenHome: `${target}/kaizen`, home, limitMs: 60000, failed: (why) => assert.fail(why) });
  git(root, 'init', '-q', '-b', 'main');
  const old = save();
  assert.equal(install(), old);
  write(`${root}/agents/worker.md`, `${read(`${root}/agents/worker.md`)}kaizen change\r\n`);
  const main = save();
  assert.match(behind(), /^Kaizen, installed copy is 1 commits behind main; /);
  assert.equal(install(), main);
  const hash = sha(fs.readFileSync(`${root}/agents/worker.md`));
  assert.equal(sha(fs.readFileSync(`${target}/agents/worker.md`)), hash);
  assert.equal(json(`${target}/kaizen/manifest.json`).files['agents/worker.md'], hash);
  assert.equal(behind(), null);
});

// ---- a file where a folder is needed ----
test('a file where the plan needs a folder stops it before any write and names both, and uninstall is not blocked', async () => {
  const root = sharedRoot();
  const cases = [
    [(t) => write(`${t}/skills`, 'mine\r\n'), /^skills is a file, so skills\/.+ cannot be written, stopped$/],
    [(t) => { write(`${t}/CLAUDE.md`, 'mine\r\n'); write(`${t}/kaizen/backups`, 'mine\r\n'); }, /^kaizen\/backups is a file, so kaizen\/backups\/\S+ cannot be written, stopped$/],
    [(t) => write(`${t}/kaizen`, 'mine\r\n'), /^kaizen is a file, so kaizen\/.+ cannot be written, stopped$/],
    [(t) => write(t, 'mine\r\n'), /^the target is a file, so .+ cannot be written, stopped$/],
  ];
  for (const [make, message] of cases) {
    const { home, target } = profile();
    make(target);
    const before = snap(home, true);
    for (const mode of [['--yes'], ['--plan'], []]) {
      const r = await step(root, ['--target', target, '--no-tools', ...mode], 0);
      assert.equal(r.code, 1, `${mode}: ${r.out}${r.err}`);
      assert.match(r.out, message);
    }
    assert.deepEqual(snap(home, true), before);
  }

  // A level that cannot be looked at stops the run too: it is not taken for an absent one.
  const unseen = profile();
  const statSync = fs.statSync;
  fs.statSync = (p, ...rest) => {
    if (String(p).replace(/\\/g, '/') === unseen.target) throw Object.assign(new Error('EACCES: injected stat'), { code: 'EACCES' });
    return statSync(p, ...rest);
  };
  try {
    const r = await step(root, ['--target', unseen.target, '--no-tools', '--yes'], 0);
    assert.equal(r.code, 1, r.out + r.err);
    assert.match(r.err, /EACCES: injected stat/);
  } finally { fs.statSync = statSync; }
  assert.deepEqual(snap(unseen.home), {});

  const { target } = profile();
  assert.equal((await step(root, ['--target', target, '--yes'], 0)).code, 0);
  fs.rmSync(`${target}/agents`, { recursive: true });
  write(`${target}/agents`, 'mine\r\n');
  const u = await step(root, ['--target', target, '--uninstall', '--yes'], 5);
  assert.equal(u.code, 0, u.out + u.err);
  assert.equal(read(`${target}/agents`), 'mine\r\n');
});

// ---- the store of the hooks, scripts and skills of one project ----
// A store with a registry of two projects, the files of one item and the empty working folder.
function storeIn(store, registry) {
  const projects = ['alpha', 'beta'].map((id) => ({ id, roots: [path.resolve(tmp(), id)], gitDirs: [], items: [] }));
  write(`${store}/registry.json`, registry ?? JSON.stringify({ version: 1, projects }));
  write(`${store}/alpha/hooks/note/note.mjs`, 'process.exit(0);\r\n');
  fs.mkdirSync(`${store}/.work`);
  return store;
}
const aboutStore = (out) => out.split('\n').filter((l) => l.includes('kaizen/projects'));

test('uninstall keeps the project store, names it with its number of projects and changes no byte; an install says nothing about it', async () => {
  const root = sharedRoot();
  const { target } = profile();
  const run = (second, ...args) => step(root, ['--target', target, '--no-tools', ...args], second);
  assert.equal((await run(0, '--yes')).code, 0);
  const store = storeIn(`${target}/kaizen/projects`);
  const before = snap(store, true);
  for (const r of [await run(1, '--plan'), await run(2, '--yes')]) {
    assert.equal(r.code, 0, r.out + r.err);
    assert.deepEqual(aboutStore(r.out), []);
  }
  for (const [second, mode] of [[3, '--plan'], [4, '--yes']]) {
    const r = await run(second, '--uninstall', mode);
    assert.equal(r.code, 0, r.out + r.err);
    assert.deepEqual(aboutStore(r.out), ['keep kaizen/projects (2 projects)'], mode);
    assert.deepEqual(snap(store, true), before, mode);
  }
  assert.ok(!fs.existsSync(`${target}/kaizen/manifest.json`), 'the uninstall ran');

  const other = profile().target;
  assert.equal((await step(root, ['--target', other, '--no-tools', '--yes'], 0)).code, 0);
  for (const mode of ['--plan', '--yes']) assert.deepEqual(aboutStore((await step(root, ['--target', other, '--no-tools', '--uninstall', mode], 1)).out), [], mode);
});

test('uninstall keeps a store whose registry cannot be read, and one that is a link, without a number it cannot tell', async () => {
  const root = sharedRoot();
  const outside = storeIn(`${tmp()}/elsewhere`);
  const cases = [
    ['not JSON', (at) => storeIn(at, 'not json'), /^keep kaizen\/projects$/],
    ['no registry', (at) => { storeIn(at); fs.rmSync(`${at}/registry.json`); }, /^keep kaizen\/projects$/],
    ['a link', (at) => fs.symlinkSync(outside, at, 'junction'), /^keep kaizen\/projects \(2 projects\)$/],
  ];
  for (const [name, make, line] of cases) {
    const { target } = profile();
    const run = (second, ...args) => step(root, ['--target', target, '--no-tools', ...args], second);
    assert.equal((await run(0, '--yes')).code, 0);
    make(`${target}/kaizen/projects`);
    const before = [snap(`${target}/kaizen/projects`, true), snap(outside, true)];
    const r = await run(1, '--uninstall', '--yes');
    assert.equal(r.code, 0, `${name}: ${r.out}${r.err}`);
    assert.equal(aboutStore(r.out).length, 1, `${name}: ${r.out}`);
    assert.match(aboutStore(r.out)[0], line, name);
    assert.deepEqual([snap(`${target}/kaizen/projects`, true), snap(outside, true)], before, name);
    assert.equal(fs.lstatSync(`${target}/kaizen/projects`).isSymbolicLink(), name === 'a link', name);
  }
});

// The manual uninstall of the README, run as it stands in the file.
function manualUninstall(home) {
  const readme = read(`${REPO}/README.md`).replace(/\r\n/g, '\n');
  const open = readme.indexOf('```bash\n', readme.indexOf('\n## Uninstall\n')) + 8;
  const block = readme.slice(open, readme.indexOf('\n```', open) + 1);
  const r = spawnSync('bash', ['-c', `KAIZEN_ROOT="${REPO}"\nTARGET="${home}/.claude"\n${block}`], { encoding: 'utf8', cwd: home, env: { ...process.env, HOME: home, USERPROFILE: home } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return r.stdout.trimEnd().split('\n').at(-1);
}
const installedBits = (kaizen) => {
  for (const rel of ['manifest.json', 'guards.json', 'hooks/a/a.mjs', 'logs/runs.jsonl', 'backups/1/settings.json']) write(`${kaizen}/${rel}`, '{}\r\n');
};

test('the manual uninstall of the README deletes the kaizen folder but the project store, and says that it stays', () => {
  const home = tmp();
  const kaizen = `${home}/.claude/kaizen`;
  installedBits(kaizen);
  const before = snap(storeIn(`${kaizen}/projects`), true);
  assert.match(manualUninstall(home), /^Kaizen removed from .*kaizen[\\/]projects stays/);
  assert.deepEqual(fs.readdirSync(kaizen), ['projects']);
  assert.deepEqual(snap(`${kaizen}/projects`, true), before);
});

test('the manual uninstall of the README keeps a store whose name is written in another case, where the disk takes the two for one', (t) => {
  const home = tmp();
  const kaizen = `${home}/.claude/kaizen`;
  installedBits(kaizen);
  storeIn(`${kaizen}/moving`);
  fs.renameSync(`${kaizen}/moving`, `${kaizen}/Projects`);
  if (!fs.existsSync(`${kaizen}/projects`)) return t.skip('this disk keeps the two names apart');
  const before = snap(`${kaizen}/Projects`, true);
  assert.match(manualUninstall(home), /kaizen[\\/]projects stays/);
  assert.deepEqual(fs.readdirSync(kaizen), ['Projects']);
  assert.deepEqual(snap(`${kaizen}/Projects`, true), before);
});

test('the manual uninstall of the README deletes the whole kaizen folder when there is no project store', () => {
  const home = tmp();
  installedBits(`${home}/.claude/kaizen`);
  assert.equal(manualUninstall(home), `Kaizen removed from ${home}/.claude`);
  assert.ok(!fs.existsSync(`${home}/.claude/kaizen`));
});

test('the manual uninstall of the README leaves a project store that is a link as it is and does not follow it', () => {
  const home = tmp();
  const kaizen = `${home}/.claude/kaizen`;
  installedBits(kaizen);
  const outside = storeIn(`${tmp()}/elsewhere`);
  const before = snap(outside, true);
  fs.symlinkSync(outside, `${kaizen}/projects`, 'junction');
  assert.match(manualUninstall(home), /kaizen[\\/]projects stays/);
  assert.deepEqual(fs.readdirSync(kaizen), ['projects']);
  assert.ok(fs.lstatSync(`${kaizen}/projects`).isSymbolicLink());
  assert.deepEqual(snap(outside, true), before);
});

test('the manual uninstall of the README removes only the link when the kaizen folder is one, and touches nothing behind it', () => {
  const home = tmp();
  const elsewhere = `${tmp()}/kaizen`;
  installedBits(elsewhere);
  storeIn(`${elsewhere}/projects`);
  const before = snap(elsewhere, true);
  fs.mkdirSync(`${home}/.claude`);
  fs.symlinkSync(elsewhere, `${home}/.claude/kaizen`, 'junction');
  assert.equal(manualUninstall(home), `Kaizen removed from ${home}/.claude`);
  assert.equal(fs.lstatSync(`${home}/.claude/kaizen`, { throwIfNoEntry: false }), undefined);
  assert.deepEqual(snap(elsewhere, true), before);
});
